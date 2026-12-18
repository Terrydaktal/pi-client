import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { piExtensionUrl } from "./pi-client-paths.mjs";

const { getStockCompactionProgress, installStockCompaction } = await import(piExtensionUrl("qwen-stock-compaction.mjs"));
const { CONTEXT_POLICY_ENTRY, DELETED_BLOCK_ENTRY, THINKING_PURGE_ENTRY } = await import(piExtensionUrl("qwen-context-policy.mjs"));
const { checkpointModel, registerPiBackend } = await import(piExtensionUrl("pi-backends.mjs"));
const { usesCheckpointCompaction } = await import(piExtensionUrl("qwen-radiance-compaction.mjs"));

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

test("stock /compact filters both summary inputs and persists the ordinary result and timing", { skip: !existsSync(compactionPath) }, async (t) => {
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
    extensionFactories: [pi => installStockCompaction(pi, { now: () => clock, schedule: () => 1, unschedule() {} })] });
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
  assistant([{ type: "text", text: "Earlier synthetic result." }]);
  sessionManager.appendMessage(message("user", "Visible prefix of the split turn."));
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
  const modelRuntime = { getModel: () => model, getAvailableSnapshot: () => [model], hasConfiguredAuth: () => true,
    isUsingOAuth: () => false, getAuth: async () => ({ auth: { apiKey: "fixture" }, env: {} }),
    streamSimple: async (_model, context, options) => {
      prompts.push(JSON.stringify(context.messages));
      assert.equal(options.cacheRetention, "none");
      assert.match((await options.onPayload({ stream: true }, model)).session_id, /^pi-compaction-/);
      return { async *[Symbol.asyncIterator]() {
        yield { type: "text_delta", delta: "Synthetic persistent summary." };
        clock = 1_600;
      }, result: async () => ({ ...message("assistant", "Synthetic persistent summary."), stopReason: "stop", usage }) };
    } };
  const { session } = await createAgentSession({ cwd, agentDir: cwd, model, modelRuntime, sessionManager, settingsManager,
    resourceLoader, tools: [] });
  const unsubscribe = session.subscribe(event => events.push(event));
  t.after(() => { unsubscribe(); session.dispose(); });
  await session.bindExtensions({ mode: "tui", uiContext: { setWorkingMessage: value => rows.push(value) } });
  const result = await session.compact();
  assert.equal(prompts.length, 2);
  assert.match(prompts[0], /Earlier synthetic objective/);
  assert.match(prompts[0], /Prior stock summary/);
  assert.match(prompts[0], /Plan output withheld by \/context/);
  assert.match(prompts[1], /Visible prefix of the split turn/);
  assert.match(prompts[1], /Kept prefix block/);
  assert.match(prompts[1], /execution status is unknown/);
  assert.doesNotMatch(prompts[1], /interrupted-read|No result provided/);
  assert.ok(prompts.every(prompt => !prompt.includes("PRIVATE-")));
  assert.deepEqual(result.details.readFiles, ["prior-read-path"]);
  assert.doesNotMatch(result.summary, /PRIVATE-/);
  assert.equal(result.firstKeptEntryId, firstKept);
  assert.match(result.summary, /Synthetic persistent summary/);
  assert.ok(rows.some(row => row?.includes("Generating summary")));
  assert.ok(rows.some(row => row?.includes("Saving compacted context")));
  assert.equal(rows.at(-1), undefined);
  assert.equal(events.filter(event => event.type === "compaction_end").length, 1);
  const entries = SessionManager.open(sessionManager.getSessionFile()).getEntries();
  const compacted = entries.findLast(entry => entry.type === "compaction");
  assert.equal(compacted?.fromHook, false);
  assert.equal(compacted?.summary, result.summary);
  assert.deepEqual(entries.find(entry => entry.customType === "qwen-radiance-compaction-timing-v1")?.data,
    { compactionEntryId: compacted.id, elapsedMs: 1500 });
  assert.match(JSON.stringify(entries.find(entry => entry.id === edited)), /PRIVATE-PURGED-REASONING/);

  sessionManager.appendMessage(message("user", "Another synthetic turn."));
  assistant([{ type: "text", text: "Another retained result. ".repeat(30) }]);
  sessionManager.appendCustomEntry(CONTEXT_POLICY_ENTRY, { version: 0 });
  await assert.rejects(session.compact(), /Invalid saved context selection/);
  assert.equal(prompts.length, 2, "an invalid policy cannot fall through to the provider");
});
