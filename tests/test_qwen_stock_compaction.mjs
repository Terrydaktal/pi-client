import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { getStockCompactionProgress, installStockCompaction } from "../integrations/pi/qwen-stock-compaction.mjs";
import { CONTEXT_POLICY_ENTRY, DELETED_BLOCK_ENTRY, THINKING_PURGE_ENTRY } from "../integrations/pi/qwen-context-policy.mjs";
import { checkpointModel, registerPiBackend } from "../integrations/pi/pi-backends.mjs";
import { usesCheckpointCompaction } from "../integrations/pi/qwen-radiance-compaction.mjs";

const signals = () => globalThis[Symbol.for("coherence.pi.stock-compaction.attempts")];
const provider = "qwen4-r9700";
const nativeModel = "qwen4-35b-a3b-uncensored";
const qwen4 = { provider, id: nativeModel, api: "openai-completions", baseUrl: "http://127.0.0.1:18084/v1" };
const generic = { provider: "other", id: "example", api: "openai-completions" };

function harness(t, model, customCompaction) {
  const hooks = new Map(), rows = [], receipts = [], clock = { now: 100 }, abort = new AbortController();
  const ctx = { model, mode: "tui", sessionManager: { getSessionId: () => t.name, getBranch: () => [] },
    ui: { setWorkingMessage: message => rows.push(message) } };
  installStockCompaction({ on: (name, handler) => hooks.set(name, handler),
    appendEntry: (type, data) => receipts.push({ type, data }) },
  { customCompaction, now: () => clock.now, schedule: () => 1, unschedule() {} });
  const emit = (name, event) => hooks.get(name)?.(event, ctx);
  emit("session_before_compact", { signal: abort.signal });
  t.after(() => abort.abort());
  return { ctx, rows, receipts, clock, abort, emit };
}

test("all stock providers show measured compaction timings and persist the normal summary receipt", (t) => {
  const h = harness(t, generic);
  const progress = getStockCompactionProgress(h.ctx);
  assert.equal(signals().get(h.abort.signal), progress);
  assert.match(h.rows.at(-1), /Preparing summary/);
  progress.begin(generic);
  assert.equal(progress.payload({ stream: true }), undefined);
  assert.match(h.rows.at(-1), /Waiting for summary output/);
  progress.observeEvent({ type: "text_delta", delta: "fixture" });
  assert.match(h.rows.at(-1), /Generating summary/);
  assert.doesNotMatch(h.rows.at(-1), /Summary: \d+ tokens/);
  h.clock.now = 1_425;
  progress.response({ stopReason: "stop", usage: { input: 740, cacheRead: 30, cacheWrite: 0, output: 80 } });
  assert.match(h.rows.at(-1), /Input: 770 tokens · 30 cached · 740 uncached/);
  assert.match(h.rows.at(-1), /Summary: 80 tokens/);
  assert.equal(progress.getContextTokens(), 850);
  const entry = { id: "compaction", details: {} };
  h.emit("session_compact", { compactionEntry: entry });
  assert.equal(getStockCompactionProgress(h.ctx), undefined);
  assert.equal(h.rows.at(-1), undefined);
  assert.deepEqual(h.receipts, [{ type: "qwen-radiance-compaction-timing-v1",
    data: { compactionEntryId: "compaction", elapsedMs: 1325 } }]);
  assert.equal(entry.details.elapsedMs, 1325);
});

test("Qwen4 compaction pins native progress to the current isolated summary request", (t) => {
  const h = harness(t, qwen4);
  const progress = getStockCompactionProgress(h.ctx);
  progress.begin(qwen4);
  const { session_id: label } = progress.payload({ stream: true });
  assert.match(label, /^pi-compaction-[a-f0-9-]+$/);
  const stats = (...requests) => ({ model: nativeModel, requests });
  const waiting = { session_id: label, id: 7, state: "waiting", prompt: 1600 };
  progress.observeRequestStats(stats({ ...waiting, session_id: "ordinary-chat", state: "decode", output: 90 }));
  assert.doesNotMatch(h.rows.at(-1), /1,600|90 tokens/);
  progress.observeRequestStats(stats({ ...waiting, restoring: true, cache_load_progress: {
    completed_blocks: 4, total_blocks: 8, completed_bytes: 4096, total_bytes: 8192, workers: 1,
    elapsed_ms: 120, disk_read: { wall_ms: 100, worker_ms: 100, workers: 1 },
  } }));
  assert.match(h.rows.at(-1), /Restoring the summary request/);
  assert.match(h.rows.at(-1), /4 \/ 8 blocks/);
  progress.observeRequestStats(stats({ ...waiting, state: "prefill", computed: 1000, cached: 600, vram_tokens: 1000, ram_tokens: 0 }));
  assert.match(h.rows.at(-1), /Prefilled 400 \/ 1,000 uncached tokens/);
  assert.deepEqual(progress.getCacheProgress(), { phase: "prefill", inputTokens: 1600, computedTokens: 1000,
    cachedTokens: 600, resident: "gpu" });
  progress.observeRequestStats(stats({ ...waiting, id: 8, state: "decode", output: 255 }));
  assert.doesNotMatch(h.rows.at(-1), /255 tokens/);
  progress.begin(qwen4);
  const fresh = progress.payload({ stream: true }).session_id;
  assert.notEqual(fresh, label);
  progress.observeRequestStats(stats({ ...waiting, state: "decode", output: 1000 }));
  assert.doesNotMatch(h.rows.at(-1), /1,000 tokens/);
  h.abort.abort();
  assert.equal(getStockCompactionProgress(h.ctx), undefined);
  assert.equal(h.rows.at(-1), undefined);
  assert.deepEqual(h.receipts, []);
});

test("stock compaction uses capabilities even when another provider shares the legacy model ID", (t) => {
  const model = { ...generic, id: checkpointModel, baseUrl: "http://127.0.0.1:18085/v1" };
  t.after(registerPiBackend({ provider: model.provider, api: model.api,
    capabilities: () => ({ telemetry: "native-stats", compaction: "stock" }) }));
  assert.ok(usesCheckpointCompaction({ ...model, provider: "qwen-r9700" }));
  const h = harness(t, model, usesCheckpointCompaction);
  const progress = getStockCompactionProgress(h.ctx);
  progress.begin(model);
  const { session_id: label } = progress.payload({ stream: true });
  const request = { id: 1, session_id: label, state: "decode", prompt: 10, cached: 2, output: 3 };
  progress.observeRequestStats({ model: nativeModel, requests: [request] });
  assert.equal(progress.getContextTokens(), undefined);
  progress.observeRequestStats({ model: model.id, requests: [request] });
  assert.equal(progress.getContextTokens(), 13);
  assert.match(h.rows.at(-1), /Summary: 3 tokens/);
});

const sdkRoot = process.env.QWEN_TEST_PI_ROOT ?? join(homedir(), ".local/share/qwen-r9700/pi/0.84.2/node_modules/@earendil-works");
const compactionPath = join(sdkRoot, "pi-coding-agent/dist/core/compaction/compaction.js");
test("stock SDK compaction observes its own stream and preserves the provider result", { skip: !existsSync(compactionPath) }, async (t) => {
  const h = harness(t, qwen4);
  const { completeSummarization } = await import(pathToFileURL(compactionPath));
  const message = { role: "assistant", content: [{ type: "text", text: "Synthetic summary" }], stopReason: "stop",
    usage: { input: 13, cacheRead: 0, cacheWrite: 0, output: 2 } };
  const summarize = async (_model, _context, options) => {
    assert.equal(options.cacheRetention, "none");
    const body = await options.onPayload({ stream: true }, qwen4);
    assert.match(body.session_id, /^pi-compaction-/);
    return { async *[Symbol.asyncIterator]() { yield { type: "text_delta", delta: "Synthetic" }; },
      result: async () => message };
  };
  const result = await completeSummarization(qwen4, { messages: [] }, { signal: h.abort.signal }, summarize);
  assert.equal(result, message);
  assert.ok(h.rows.some(row => row?.includes("Generating summary")));
  assert.match(h.rows.at(-1), /Saving compacted context/);
});

for (const scenario of [
  { variant: "baseline" },
  { variant: "structured", legacyMarker: true },
  { title: "accepts a freeform checkpoint after a clean stop in one request", layout: "freeform" },
  { title: "keeps a displaced but usable action without issuing a repair request", layout: "displaced" },
  { title: "keeps useful observations when the model omits its next action", layout: "observations" },
  { title: "removes an unknown citation and saves the model's prose", invalidCitation: true },
  { title: "escapes protocol markers and saves the model's prose", layout: "protocol" },
  { title: "saves a local checkpoint when the response is empty", layout: "empty", localFallback: true },
  { title: "saves a local checkpoint after a length stop", initialFailure: "length", localFallback: true },
  { title: "saves a local checkpoint after a failed provider response", initialFailure: "error", localFallback: true },
  { title: "saves a local checkpoint after a thrown transport error", initialFailure: "throw", localFallback: true },
  { title: "preserves the session when a checkpoint is cancelled", initialFailure: "cancelled",
    failure: /AbortError|aborted/i },
  { title: "saves a local checkpoint when the model only emits a tool call", initialFailure: "tool-call", localFallback: true },
  { title: "projects context exclusions before using a local-only checkpoint", localOnly: true, localFallback: true },
]) {
const { variant = "structured", layout, legacyMarker, initialFailure, invalidCitation, failure, localFallback, localOnly } = scenario;
const title = scenario.title ?? `filters its ${variant} checkpoint inputs and persists the result and timing`;
test(`stock /compact ${title}`, {
  skip: !existsSync(variant === "structured" ? join(sdkRoot, "pi-coding-agent/dist/core/compaction/successor.js") : compactionPath),
}, async (t) => {
  const core = name => import(pathToFileURL(join(sdkRoot, `pi-coding-agent/dist/core/${name}.js`)));
  const [{ createAgentSession }, { SettingsManager }, { SessionManager }, { DefaultResourceLoader }] =
    await Promise.all([core("sdk"), core("settings-manager"), core("session-manager"), core("resource-loader")]);
  const cwd = await mkdtemp(join(tmpdir(), "pi-stock-compaction-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousOffline = process.env.PI_OFFLINE;
  process.env.PI_CODING_AGENT_DIR = cwd;
  process.env.PI_OFFLINE = "1";
  t.after(async () => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (previousOffline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = previousOffline;
    await rm(cwd, { recursive: true, force: true });
  });
  let clock = 100;
  const rows = [], events = [], prompts = [];
  const model = { ...qwen4, name: "Synthetic Qwen4", reasoning: false, input: ["text"], contextWindow: 32768,
    maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: true, reserveTokens: 4096, keepRecentTokens: 64 },
    retry: { enabled: false } }, { projectTrusted: true });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir: cwd, settingsManager, noExtensions: true, noSkills: true,
    noPromptTemplates: true, noThemes: true, noContextFiles: true, systemPrompt: "Synthetic stock compaction fixture.",
    extensionFactories: [pi => {
      installStockCompaction(pi, { variant, customCompaction: () => localOnly === true,
        now: () => clock, schedule: () => 1, unschedule() {} });
      if (localOnly) pi.on("session_before_compact", ({ preparation }) => { preparation.localOnly = true; });
    }] });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const sessionManager = SessionManager.create(cwd, join(cwd, "sessions"));
  const usage = { input: 600, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 700,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const message = (role, text) => ({ role, content: [{ type: "text", text }], timestamp: Date.now() });
  const assistant = (content, stopReason = "stop") => sessionManager.appendMessage({ ...message("assistant", ""), content,
    api: model.api, provider: model.provider, model: model.id, stopReason, usage });
  const priorKept = sessionManager.appendMessage(message("user", "Earlier synthetic objective."));
  sessionManager.appendCompaction("Prior stock summary.", priorKept, 800, { readFiles: ["prior-read-path"] }, false);
  const hiddenMessage = sessionManager.appendMessage(message("user", "PRIVATE-HISTORY-MESSAGE"));
  assistant([{ type: "toolCall", id: "private-plan", name: "qwen_plan",
    arguments: { action: "create", goal: "PRIVATE-PLAN-ARGUMENT" } }], "toolUse");
  sessionManager.appendMessage({ ...message("toolResult", "PRIVATE-PLAN-RESULT"), toolCallId: "private-plan", toolName: "qwen_plan",
    isError: false, details: { sourceEntryIds: [hiddenMessage] } });
  sessionManager.appendCustomMessageEntry("qwen-task-plan-context", "PRIVATE-PLAN-CONTEXT", false, { sourceEntryIds: [hiddenMessage] });
  let diagnosticEntryId;
  if (variant === "structured") {
    assistant([{ type: "toolCall", id: "fixture-failure", name: "bash", arguments: { command: "fixture" } }], "toolUse");
    diagnosticEntryId = sessionManager.appendMessage({ ...message("toolResult", `${"A".repeat(4000)}\nDEEP_DIAGNOSTIC=73`),
      toolCallId: "fixture-failure", toolName: "bash", isError: true });
  }
  assistant([{ type: "text", text: "Earlier synthetic result." }]);
  const visibleUser = sessionManager.appendMessage(message("user", "Visible prefix of the split turn."));
  const edited = assistant([{ type: "text", text: "Kept prefix block." }, { type: "text", text: "PRIVATE-ANSWER-BLOCK" },
    { type: "thinking", thinking: "PRIVATE-PURGED-REASONING" },
    { type: "toolCall", id: "deleted-read", name: "read", arguments: { path: "PRIVATE-READ-PATH" } },
    { type: "toolCall", id: "interrupted-read", name: "read", arguments: { path: "PRIVATE-UNRECORDED-PATH" } }], "toolUse");
  sessionManager.appendMessage({ ...message("toolResult", "PRIVATE-TOOL-RESULT"), toolCallId: "deleted-read", toolName: "read", isError: false });
  const firstKept = assistant([{ type: "text", text: "Retained recent turn. ".repeat(30) }]);
  sessionManager.appendCustomEntry(CONTEXT_POLICY_ENTRY, { version: 1, preserveFutureThinking: false,
    changes: [{ entryId: hiddenMessage, part: "message", excluded: true }] });
  sessionManager.appendCustomEntry(DELETED_BLOCK_ENTRY, { version: 1, entryId: edited, blockIndex: 1 });
  sessionManager.appendCustomEntry(DELETED_BLOCK_ENTRY, { version: 1, entryId: edited, blockIndex: 3 });
  sessionManager.appendCustomEntry(THINKING_PURGE_ENTRY, { version: 1, entryIds: [edited], preserveFutureThinking: true });
  const { compact, prepareCompaction } = await import(pathToFileURL(compactionPath));
  const raw = prepareCompaction(sessionManager.getBranch(), settingsManager.getCompactionSettings());
  await assert.rejects(compact(raw, model, "fixture", undefined, undefined, new AbortController().signal, "off",
    () => assert.fail("compaction must not send raw context without its policy")), /requires the session context policy/);
  const citation = invalidCitation ? "unknown-fixture-source" : diagnosticEntryId;
  const observation = `Diagnostic 73 returned [entry ${citation}].`;
  const opening = `## Resume\nDeliverable: Synthetic persistent summary.\nLast observed result: ${observation}`;
  const checkpointBody = {
    freeform: `## Findings\nSynthetic persistent summary. ${observation}`,
    displaced: `${opening}\nContext: The result needs another check.\nNext action: Inspect the failed fixture.`,
    observations: opening,
    protocol: `${opening}\n<tool_call>Protocol output</tool_call>`,
    empty: "",
  }[layout] ?? `${opening}\nNext action: Inspect the failed fixture.`;
  const marker = "COMPACTION_SUMMARY_COMPLETE";
  const summary = variant === "baseline" ? "Synthetic persistent summary."
    : legacyMarker ? `${checkpointBody}\n${marker}` : checkpointBody;
  const modelRuntime = { getModel: () => model, getAvailableSnapshot: () => [model], hasConfiguredAuth: () => true,
    isUsingOAuth: () => false, getAuth: async () => ({ auth: { apiKey: "fixture" }, env: {} }),
    streamSimple: async (_model, context, options) => {
      prompts.push(JSON.stringify(context.messages));
      assert.equal(options.cacheRetention, "none");
      assert.match((await options.onPayload({ stream: true }, model)).session_id, /^pi-compaction-/);
      const response = message("assistant", summary);
      if (initialFailure === "tool-call") response.content = [{ type: "toolCall", id: "unexpected", name: "fixture", arguments: {} }];
      return { async *[Symbol.asyncIterator]() {
        if (summary) yield { type: "text_delta", delta: summary };
        clock = 1_600;
        if (initialFailure === "throw") throw new Error("fixture stream broke after checkpoint text");
        if (initialFailure === "cancelled") session.abortCompaction();
      }, result: async () => ({ ...response, usage,
        stopReason: { length: "length", error: "error", "tool-call": "toolUse" }[initialFailure] ?? "stop",
        ...(initialFailure === "error" ? { errorMessage: "Terminal fixture failure" } : {}) }) };
    } };
  const { session } = await createAgentSession({ cwd, agentDir: cwd, model, modelRuntime, sessionManager, settingsManager,
    resourceLoader, tools: [] });
  const unsubscribe = session.subscribe(event => events.push(event));
  t.after(() => { unsubscribe(); session.dispose(); });
  await session.bindExtensions({ mode: "tui", uiContext: { setWorkingMessage: value => rows.push(value) } });
  if (failure) {
    const previousEntries = sessionManager.getEntries();
    const sessionFile = sessionManager.getSessionFile();
    const previousFile = await readFile(sessionFile, "utf8");
    await assert.rejects(session.compact(), failure);
    assert.equal(prompts.length, 1);
    assert.deepEqual(sessionManager.getEntries(), previousEntries);
    assert.equal(await readFile(sessionFile, "utf8"), previousFile);
    assert.equal(events.find(event => event.type === "compaction_end")?.aborted, initialFailure === "cancelled");
    return;
  }
  const result = await session.compact();
  const checkpointRequestCount = localOnly ? 0 : variant === "baseline" ? 2 : 1;
  assert.equal(prompts.length, checkpointRequestCount);
  if (!localOnly) {
    assert.match(prompts[0], /Earlier synthetic objective/);
    assert.match(prompts[0], /Prior stock summary/);
    assert.match(prompts[0], /Plan output withheld by \/context/);
    const prefix = prompts.at(-1);
    assert.match(prefix, /Visible prefix of the split turn/);
    assert.match(prefix, /Kept prefix block/);
    assert.match(prefix, /execution status is unknown/);
    assert.doesNotMatch(prefix, /interrupted-read|No result provided/);
    if (variant === "structured") {
      assert.match(prefix, /DEEP_DIAGNOSTIC=73/);
      assert.match(prefix, new RegExp(firstKept));
      assert.match(prefix, /outline as guidance/);
      assert.doesNotMatch(prefix, /COMPACTION_SUMMARY_COMPLETE/);
      assert.ok(result.details.continuity.records);
    }
  }
  if (localFallback) {
    assert.match(result.summary, /^## Local checkpoint/);
    assert.match(result.summary, /Previous checkpoint\n> Prior stock summary/);
    assert.ok(result.summary.includes(`User excerpt [entry ${visibleUser}]\n> Visible prefix of the split turn.`));
    assert.match(result.summary, /Kept prefix block/);
    assert.doesNotMatch(result.summary, /Retained recent turn|Terminal fixture failure|Synthetic persistent summary/);
    assert.equal(result.details.localCheckpoint, true);
    assert.equal(result.details.checkpointComplete, false);
  } else {
    assert.match(result.summary, /Synthetic persistent summary/);
    assert.doesNotMatch(result.summary, /COMPACTION_SUMMARY_COMPLETE|unknown-fixture-source/);
    if (invalidCitation) assert.match(result.summary, /Last observed result: Diagnostic 73 returned\./);
    else if (layout === "protocol") assert.match(result.summary, /&lt;tool_call>Protocol output&lt;\/tool_call>/);
    else if (variant === "structured") assert.ok(result.summary.startsWith(`${checkpointBody}\n\n`));
    assert.equal(result.details.localCheckpoint, undefined);
  }
  if (localOnly || initialFailure === "throw") assert.equal(result.usage, undefined);
  else if (variant === "structured") assert.equal(result.usage.totalTokens, usage.totalTokens);
  assert.ok(prompts.every(prompt => !prompt.includes("PRIVATE-")));
  assert.deepEqual(result.details.readFiles, ["prior-read-path"]);
  assert.doesNotMatch(result.summary, /PRIVATE-/);
  assert.equal(result.firstKeptEntryId, firstKept);
  if (!localOnly) {
    if (layout !== "empty") assert.ok(rows.some(row => row?.includes("Generating summary")));
    if (initialFailure !== "throw" && initialFailure !== "error") assert.ok(rows.some(row => row?.includes("Saving compacted context")));
    assert.equal(rows.at(-1), undefined);
  }
  assert.equal(events.filter(event => event.type === "compaction_end").length, 1);
  const entries = SessionManager.open(sessionManager.getSessionFile()).getEntries();
  const compacted = entries.findLast(entry => entry.type === "compaction");
  assert.equal(compacted?.fromHook, false);
  assert.equal(compacted?.summary, result.summary);
  assert.deepEqual(compacted.usage, result.usage);
  if (!localOnly) assert.deepEqual(entries.find(entry => entry.customType === "qwen-radiance-compaction-timing-v1")?.data,
    { compactionEntryId: compacted.id, elapsedMs: 1500 });
  assert.match(JSON.stringify(entries.find(entry => entry.id === edited)), /PRIVATE-PURGED-REASONING/);

  sessionManager.appendMessage(message("user", "Another synthetic turn."));
  assistant([{ type: "text", text: "Another retained result. ".repeat(30) }]);
  sessionManager.appendCustomEntry(CONTEXT_POLICY_ENTRY, { version: 0 });
  await assert.rejects(session.compact(), /Invalid saved context selection/);
  assert.equal(prompts.length, checkpointRequestCount, "an invalid policy cannot fall through to the provider");
});
}
