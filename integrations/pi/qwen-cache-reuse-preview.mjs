import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { mkdir, lstat, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { createServer } from "node:net";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { filterContext } from "./qwen-context-policy.mjs";
import { withFutureThinking } from "./qwen-radiance-thinking.mjs";
import { taskPlanStartMessage } from "./qwen-task-plan.mjs";
import { canonicalizeToolMessages } from "./qwen-tool-names.mjs";
import { batchGuidanceMessage, toolOutputGuidedPrompt } from "./qwen-tool-output-condense.mjs";

const contextTransforms = {
  "qwen-radiance-compaction.ts": filterContext,
  "qwen-tool-names.ts": canonicalizeToolMessages,
};
const sharedPayloadTransforms = {
  "qwen-radiance-compaction.ts": withFutureThinking,
};
const hookNames = {
  input: ["qwen-searchtool-recovery.mjs"],
  before_agent_start: ["qwen-tool-output-condense.mjs", "qwen-task-plan.ts"],
  context: Object.keys(contextTransforms),
  before_provider_request: [
    "qwen-progress.mjs", "qwen-gpu-temperature.mjs", "qwen-radiance-compaction.ts",
    "qwen-radiance-cache.mjs", "qwen-latency-audit.mjs", "qwen4-telemetry.ts", "qwen4-telemetry.mjs",
  ],
};
const allowedHooks = Object.fromEntries(Object.entries(hookNames).map(([event, names]) =>
  [event, names.map(name => fileURLToPath(new URL(name, import.meta.url)))]));
const unchecked = Object.freeze({ state: "unchecked" });
const checking = Object.freeze({ state: "checking" });
const unavailable = Object.freeze({ state: "unavailable" });
export const CACHE_PREVIEW_MEDIA_UNAVAILABLE = "cache_preview_media_unavailable";
const unavailableMedia = Object.freeze({ state: "unavailable", reason: CACHE_PREVIEW_MEDIA_UNAVAILABLE });
const revision = (value) => typeof value === "string" && value.length > 0;
const tokenCount = (value) => Number.isSafeInteger(value) && value >= 0;

export function readCacheReusePreviewState(ctx, validate) {
  return ctx.getCacheReusePreviewState?.(allowedHooks, validate);
}

function projectToolDeclarations(state, { getCurrentTools, getToolStateChanges }) {
  if (typeof getCurrentTools !== "function" || typeof getToolStateChanges !== "function") return state.tools;
  // Generation keeps the transcript's tool order and declares only loadout changes.
  const previous = getCurrentTools(state.messages);
  const changes = getToolStateChanges(previous, state.tools);
  if (!changes.toolsAdded.length && !changes.toolsRemoved.length) return previous;
  return getCurrentTools([{ role: "system", toolsAdded: previous }, { role: "system", ...changes }]);
}

/** Project the existing context with a fixed user-message boundary. */
export async function projectCacheReusePreviewRequest(pi, ctx, dependencies, signal, state) {
  const { convertToLlm, projectSimpleOpenAICompletions, auth: suppliedAuth, payloadTransforms } = dependencies;
  if (ctx.model?.api !== "openai-completions" || typeof projectSimpleOpenAICompletions !== "function" || !state?.hooks ||
      !Array.isArray(state.messages) || !Array.isArray(state.tools) ||
      typeof state.systemPrompt !== "string") return undefined;

  const auth = suppliedAuth ?? await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model);
  if (!auth?.ok || signal?.aborted) return undefined;
  const model = { ...ctx.model, baseUrl: auth.baseUrl ?? ctx.model.baseUrl };
  const now = Date.now();
  const appended = [{ role: "user", content: [{ type: "text", text: "x" }], timestamp: now }];
  let systemPrompt = state.systemPrompt;
  for (const path of state.hooks.before_agent_start ?? []) {
    const extension = basename(path);
    if (extension === "qwen-tool-output-condense.mjs") {
      systemPrompt = toolOutputGuidedPrompt(systemPrompt, ctx);
      const guidance = batchGuidanceMessage(ctx);
      if (guidance) appended.push({ role: "custom", ...guidance, timestamp: now });
    }
    if (extension === "qwen-task-plan.ts") {
      const plan = taskPlanStartMessage(ctx);
      if (plan) appended.push({ role: "custom", ...plan, timestamp: now });
    }
  }

  // Apply the validated hooks in the order chosen by this launch profile.
  let messages = structuredClone([...state.messages, ...appended]);
  for (const path of state.hooks.context ?? []) {
    const transform = contextTransforms[basename(path)];
    if (!transform) return undefined;
    messages = transform(messages, ctx);
  }
  const converted = await (state.convertToLlm ?? convertToLlm)(messages);
  if (signal?.aborted) return undefined;
  let payload = await projectSimpleOpenAICompletions(model, {
    systemPrompt, messages: converted.filter(message => message.role !== "system"),
    tools: projectToolDeclarations(state, dependencies),
  }, { ...auth, reasoning: pi.getThinkingLevel(), sessionId: ctx.sessionManager.getSessionId?.() });
  if (!payload || signal?.aborted) return undefined;

  for (const path of state.hooks.before_provider_request ?? []) {
    const hook = basename(path);
    const transform = payloadTransforms?.[hook] ?? sharedPayloadTransforms[hook];
    if (transform) payload = transform(payload, ctx);
  }
  return payload;
}

export async function readCacheReusePreviewResult(response, { includeErrors = false, maxBytes = 4096 } = {}) {
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  try {
    if (!response.ok && !includeErrors) return undefined;
    const chunks = [];
    let size = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) return undefined;
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

// Fingerprint the actual projected request after extension transforms. The
// worker performs the token-prefix lookup. These hashes identify its inputs.
export function projectionIdentity(body, state, ctx) {
  const hash = text => createHash("sha256").update(text).digest("hex");
  return {
    request: hash(body),
    instructions: hash(state.systemPrompt ?? ""),
    tools: hash(JSON.stringify(state.tools ?? [])),
    branch: hash(String(ctx.sessionManager?.getLeafId?.() ?? "")),
  };
}

function transcriptIdentity(ctx) {
  const path = ctx.sessionManager?.getSessionFile?.();
  if (!path) return undefined;
  const st = lstatSync(path, { bigint: true });
  if (!st.isFile()) return undefined;
  return createHash("sha256").update([st.dev, st.ino, st.size, st.ctimeNs].join(":")).digest("hex");
}

// A closed pane has no socket. Leave the last measured disk count and
// input digests for aimgr to bind to a still-current worker revision.
let saveSequence = 0;
async function saveMeasurement(runtime, counters) {
  if (!counters.projection || !counters.transcript || !counters.context ||
      counters.disk == null || counters.revision == null) return;
  const sequence = ++saveSequence;
  const stat = readFileSync("/proc/self/stat", "utf8");
  const ticks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  const record = JSON.parse(readFileSync(join(runtime, "pi/processes", `${process.pid}-${ticks}.json`), "utf8"));
  if (record.latest?.status !== "current" || record.pid !== process.pid) return;
  const directory = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "aimgr/kv");
  await mkdir(directory, { mode: 0o700, recursive: true });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) return;
  const id = createHash("sha256").update(counters.model + ":" + counters.session).digest("hex");
  const path = join(directory, `preview-${id}.json`);
  const tmp = `${path}.${process.pid}.${sequence}`;
  const data = { ...counters, sdk: record.running.sdk_fingerprint, extensions: record.running.extensions_fingerprint };
  try {
    await writeFile(tmp, JSON.stringify(data), { flag: "wx", mode: 0o600 });
    if (sequence === saveSequence && counters === published) await rename(tmp, path);
  } finally {
    await unlink(tmp).catch(() => {});
  }
}

// A local reader can sample the same validated counters as the footer.
// No prompt, session path or request is exposed. There is no input protocol.
let published;
let listening = false;
function publishCounters(ctx, value, cacheRevision, result) {
  const runtime = process.env.XDG_RUNTIME_DIR;
  if (!runtime || !process.env.PI_CODING_AGENT_DIR || !ctx?.model?.id) return;
  try {
    const session = ctx.sessionManager?.getSessionId?.();
    if (!session) return;
    const context = ctx.getContextUsage?.()?.tokens;
    // Native revisions are [boot, revision]. Legacy revisions append connection
    // settings after the digest, which must stay private to this process.
    let revision;
    if (cacheRevision.startsWith("[")) {
      const parts = JSON.parse(cacheRevision);
      if (parts.length === 2) revision = parts[1];
    } else revision = cacheRevision.match(/^([a-f0-9]{64}):/)?.[1];
    // A disk-only restore can use a different checkpoint from the live worker.
    const disk = tokenCount(result?.diskSavedTokens) && result.diskSavedTokens <= value.totalTokens
      ? result.diskSavedTokens : value.diskSavedTokens;
    if (result?.observedRevision != null && result.observedRevision !== revision) return;
    published = {
      ...(tokenCount(revision) || (typeof revision === "string" && revision.length <= 128) ? { revision } : {}),
      ...(tokenCount(context) && context > 0 ? { context } : {}),
      session: createHash("sha256").update(session).digest("hex"),
      model: ctx.model.id, total: value.totalTokens, matched: value.matchedTokens,
      gpu: value.vramTokens, ram: value.ramTokens, disk,
      projection: result?.projection, transcript: transcriptIdentity(ctx),
    };
    if (!listening) {
      const directory = lstatSync(runtime);
      if (!directory.isDirectory() || directory.uid !== process.getuid() || (directory.mode & 0o077)) return;
      const server = createServer(socket => {
        socket.on("error", () => {});
        socket.setTimeout(1000, () => socket.destroy());
        socket.end(JSON.stringify(published ?? null) + "\n");
      });
      server.on("error", () => { listening = false; });
      server.listen(join(runtime, `aimgr-preview-${process.pid}.sock`));
      server.unref();
      listening = true;
      process.once("exit", () => server.close());
    }
    const counters = published;
    void saveMeasurement(runtime, counters).catch(() => {});
    return () => { if (published === counters) published = undefined; };
  } catch { /* Optional local diagnostics must never interrupt the footer. */ }
}

/** Keep one preview for the current request and cache revisions. */
export class CacheReusePreview {
  #current;
  #value = unchecked;
  #check;
  #onChange;
  #retryDelays;
  #lastMatch;
  constructor({ check, onChange = () => {}, retryDelays = [] }) {
    this.#check = check;
    this.#onChange = onChange;
    this.#retryDelays = retryDelays;
  }

  read() {
    return this.#value;
  }

  #publish(value) {
    if (this.#value === value) return;
    this.#value = Object.freeze(value);
    this.#onChange(this.#value);
  }

  #cancel() {
    const current = this.#current;
    this.#current = undefined;
    current?.unpublish?.();
    current?.controller.abort();
    clearTimeout(current?.retryTimer);
  }

  reset({ preserveMatch = false } = {}) {
    this.#cancel();
    if (!preserveMatch) this.#lastMatch = undefined;
    this.#publish(unchecked);
  }

  update({ cacheRevision, requestRevision, request } = {}) {
    if (!revision(cacheRevision) || !revision(requestRevision)) {
      this.reset();
      return this.read();
    }
    if (this.#current?.cacheRevision === cacheRevision && this.#current.requestRevision === requestRevision) {
      return this.read();
    }

    this.#cancel();
    const controller = new AbortController();
    const current = { cacheRevision, requestRevision, controller, attempts: 0 };
    this.#current = current;
    if (this.#lastMatch?.requestRevision !== requestRevision) this.#lastMatch = undefined;
    this.#publish(checking);
    queueMicrotask(() => this.#run(current, request));
    return this.read();
  }

  async #run(current, request) {
    if (this.#current !== current) return;
    const { controller, cacheRevision, requestRevision } = current;
    let result;
    try {
      result = await this.#check(request, controller.signal, { cacheRevision, requestRevision });
    } catch {
      // A failed check leaves the current input revision intact.
    }
    if (this.#current !== current) return;
    const { matchedTokens, totalTokens, memoryMatchedTokens, diskRestorePending,
      vramTokens, ramTokens, diskSavedTokens } = result ?? {};
    if (!tokenCount(matchedTokens) || !tokenCount(totalTokens) || totalTokens === 0 || matchedTokens > totalTokens) {
      if (result?.reason === CACHE_PREVIEW_MEDIA_UNAVAILABLE) this.#publish(unavailableMedia);
      else if (result?.reason === "unsupported") this.#publish({ state: "unavailable", reason: "unsupported" });
      else if (result?.reason === "invalid") this.#publish(unavailable);
      else if (this.#retryDelays.length) {
        this.#publish({ state: "recovering", lastMatch: this.#lastMatch?.value });
        const wait = this.#retryDelays[Math.min(current.attempts++, this.#retryDelays.length - 1)];
        current.retryTimer = setTimeout(() => this.#run(current, request), wait);
        current.retryTimer.unref?.();
      } else this.#publish(unavailable);
      return;
    }
    this.#publish({
      state: matchedTokens === 0 ? "cold" : "matched",
      matchedTokens,
      totalTokens,
      ...(this.#retryDelays.length ? { observedAt: Date.now() } : {}),
      diskRestorePending: matchedTokens !== 0 && diskRestorePending === true,
      ...(tokenCount(memoryMatchedTokens) && memoryMatchedTokens <= matchedTokens ? { memoryMatchedTokens } : {}),
      ...(tokenCount(vramTokens) && vramTokens <= memoryMatchedTokens &&
          tokenCount(ramTokens) && ramTokens === memoryMatchedTokens - vramTokens ? { vramTokens, ramTokens } : {}),
      ...(tokenCount(diskSavedTokens) && diskSavedTokens <= matchedTokens ? { diskSavedTokens } : {}),
    });
    if (this.#current !== current) return;
    current.unpublish = publishCounters(request?.ctx, this.#value, current.cacheRevision, result);
    if (this.#retryDelays.length) this.#lastMatch = { requestRevision, value: this.#value };
  }
}
