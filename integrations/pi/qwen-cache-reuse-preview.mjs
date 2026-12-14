import { basename } from "node:path";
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
    if (this.#retryDelays.length) this.#lastMatch = { requestRevision, value: this.#value };
  }
}
