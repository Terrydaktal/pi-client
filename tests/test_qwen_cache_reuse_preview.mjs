import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { createQwen4CachePreview, formatQwen4CachePreview } from "../integrations/pi/qwen4-cache-preview.mjs";
import { CacheResidencyTelemetry } from "../integrations/pi/qwen-cache-residency.mjs";
import { CacheReusePreview, projectCacheReusePreviewRequest, projectionIdentity } from "../integrations/pi/qwen-cache-reuse-preview.mjs";
import { createCacheReuseStatus, prepareCacheReusePreviewRequest,
  setCacheReusePreviewProvider } from "../integrations/pi/qwen-cache-preview-status.mjs";
import { THINKING_PURGE_ENTRY } from "../integrations/pi/qwen-context-policy.mjs";
import { TASK_PLAN_CONTEXT, TASK_PLAN_ENTRY } from "../integrations/pi/qwen-task-plan.mjs";
import { TOOL_OUTPUT_GUIDANCE } from "../integrations/pi/qwen-tool-output-condense.mjs";

const tick = () => new Promise((resolve) => setImmediate(resolve));
const original = { cacheRevision: "cache-a", requestRevision: "prompt-a", request: {} };

test("footer rechecks saved context and cache revisions while ignoring unsent edits", async (t) => {
  const originalBridge = process.env.QWEN_RADIANCE_BRIDGE_URL;
  process.env.QWEN_RADIANCE_BRIDGE_URL = "http://127.0.0.1:18080/qwen-radiance/control";
  setCacheReusePreviewProvider({});
  t.after(() => {
    if (originalBridge === undefined) delete process.env.QWEN_RADIANCE_BRIDGE_URL;
    else process.env.QWEN_RADIANCE_BRIDGE_URL = originalBridge;
    setCacheReusePreviewProvider(undefined);
  });
  const calls = [];
  const render = createCacheReuseStatus({ getThinkingLevel: () => "xhigh" }, () => {}, {
    check: (_pi, request, signal) => new Promise(resolve => calls.push({ request, signal, resolve })),
  });
  const state = { messages: [], tools: [], systemPrompt: "Synthetic system prompt" };
  let idle = true, leaf = "branch-a", editor = "", editorReads = 0;
  const ctx = {
    isIdle: () => idle, ui: { getEditorText: () => { editorReads++; return editor; } },
    sessionManager: { getLeafId: () => leaf },
    getCacheReusePreviewState: () => state,
  };
  const cache = new CacheResidencyTelemetry();
  cache.config = {};
  cache.chat = { id: "a".repeat(64), generation: "b".repeat(64) };
  const observation = { schema: "urn:qwen-r9700:cache-residency:v3", live: false, complete: true,
    chats: [{ chat_id: cache.chat.id, generation: cache.chat.generation, gpu_tokens: 0, ram_tokens: 0,
      disk_tokens: 25, disk_saved_tokens: 25, input_tokens: 26, reuse_revision: null }] };
  let sample = observation;
  cache.readSample = () => sample;
  const theme = { fg: (color, text) => `[${color}]${text}[/${color}]` };
  const footer = () => cache.readBreakdown(26, Date.now(), (...args) => render.read(ctx, ...args), theme);
  const verifying = /Disk \[warning\]25\[\/warning\]\[dim\] · Cold\s+…\[\/dim\]$/;
  assert.match(footer(), verifying, "the first saved count is yellow while waiting for live telemetry");
  observation.live = true;
  for (let poll = 0; poll < 3; poll++) {
    assert.match(footer(), verifying, "a busy backend keeps the saved count and pending display");
    assert.equal(render.read(ctx, null).state, "deferred");
    await tick();
  }
  observation.live = false;
  assert.match(footer(), verifying, "an incoherent sample keeps the saved count yellow");
  sample = undefined;
  assert.match(footer(), /Disk \?\[dim\] · Cold\s+…\[\/dim\]$/, "a missing sample keeps the cold count pending");
  sample = observation;
  observation.live = true;
  assert.equal(calls.length, 0);
  observation.chats[0].reuse_revision = "cache-a";
  assert.match(footer(), verifying, "the check has the same pending display");
  assert.equal(render.read(ctx, "cache-a").state, "checking");
  await tick();
  calls[0].resolve({ matchedTokens: 25, totalTokens: 26 });
  await tick();
  const checked = render.read(ctx, "cache-a");
  assert.equal(checked.matchedTokens, 25);
  assert.match(footer(), /Disk 25 · Cold\s+1$/);
  for (editor of ["a", "ab", "/compact", "", "!pwd"]) {
    assert.equal(render.read(ctx, "cache-a"), checked);
    await tick();
  }
  assert.equal(calls.length, 1);

  leaf = "branch-b";
  assert.equal(render.read(ctx, "cache-a").state, "checking");
  await tick();
  calls[1].resolve({ matchedTokens: 0, totalTokens: 26 });
  await tick();
  editor = "text after a confirmed miss";
  assert.equal(render.read(ctx, "cache-a").state, "cold");
  assert.match(footer(), /Disk 0 · Cold\s+\[error\]26\[\/error\]$/);
  assert.equal(editorReads, 0);
  assert.equal(calls.length, 2);

  assert.equal(render.read(ctx, "cache-b").state, "checking");
  await tick();
  idle = false;
  assert.equal(render.read(ctx, "cache-b"), undefined);
  assert.equal(calls[2].signal.aborted, true);
  calls[2].resolve({ matchedTokens: 25, totalTokens: 26 });
  await tick();
  idle = true;
  assert.equal(render.read(ctx, null).state, "deferred");
  render.reset();
  observation.schema = "urn:qwen-r9700:cache-residency:v2";
  assert.match(footer(), verifying, "an older backend still reports the saved disk count");
});

test("confirmed idle starts immediately and short gaps cannot repeatedly restart an interrupted probe", async (t) => {
  const originalBridge = process.env.QWEN_RADIANCE_BRIDGE_URL;
  process.env.QWEN_RADIANCE_BRIDGE_URL = "http://127.0.0.1:18080/qwen-radiance/control";
  setCacheReusePreviewProvider({});
  t.after(() => {
    if (originalBridge === undefined) delete process.env.QWEN_RADIANCE_BRIDGE_URL;
    else process.env.QWEN_RADIANCE_BRIDGE_URL = originalBridge;
    setCacheReusePreviewProvider(undefined);
  });
  let now = 0;
  const checks = [];
  const changes = [];
  const render = createCacheReuseStatus({ getThinkingLevel: () => "xhigh" }, (state) => changes.push(state.state), {
    now: () => now,
    check: (_pi, request, signal) => new Promise(resolve => checks.push({ request, signal, resolve })),
  });
  const state = { messages: [], tools: [], systemPrompt: "" };
  const ctx = { isIdle: () => true, sessionManager: { getLeafId: () => "branch" },
    getCacheReusePreviewState: () => state };
  assert.equal(render.read(ctx, "idle-before").state, "checking");
  await tick();
  checks[0].resolve({ matchedTokens: 0, totalTokens: 26 });
  await tick();
  assert.equal(render.read(ctx, "idle-before").state, "cold");

  assert.equal(render.read(ctx, null).state, "deferred");
  now += 100;
  assert.equal(render.read(ctx, "first-confirmed-idle").state, "checking");
  await tick();
  assert.equal(checks.length, 2);

  for (const gap of ["between-one-and-two", "between-two-and-three"]) {
    assert.equal(render.read(ctx, null).state, "deferred");
    now += 100;
    assert.equal(render.read(ctx, gap).state, "deferred");
    await tick();
  }
  assert.equal(checks.length, 2);
  assert.ok(checks[1].signal.aborted);
  assert.deepEqual(changes, ["checking", "cold", "unchecked", "checking", "unchecked"]);

  assert.equal(render.read(ctx, "idle-after").state, "deferred");
  now += 150;
  assert.equal(render.read(ctx, "idle-after").state, "checking");
  await tick();
  assert.equal(checks[2].request.waiting.restart_throttle, 150);
  checks[2].resolve({ matchedTokens: 0, totalTokens: 26 });
  await tick();
  assert.equal(render.read(ctx, "idle-after").state, "cold");
  assert.equal(checks.length, 3);
});

test("idle telemetry refreshes check a revision once and preserve backend counts", async () => {
  const changes = [];
  const calls = [];
  const preview = new CacheReusePreview({
    check: async (request, signal, revisions) => {
      calls.push({ request, signal, revisions });
      return { matchedTokens: 37_464, totalTokens: 37_502, diskRestorePending: true };
    },
    onChange: (value) => changes.push(value.state),
  });
  assert.deepEqual(preview.update(original), { state: "checking" });
  await tick();
  const matched = preview.read();
  assert.deepEqual(matched, {
    state: "matched", matchedTokens: 37_464, totalTokens: 37_502, diskRestorePending: true,
  });
  for (let i = 0; i < 20; i++) assert.equal(preview.update(original), matched);
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].request, original.request);
  assert.deepEqual(calls[0].revisions, { cacheRevision: "cache-a", requestRevision: "prompt-a" });
  assert.deepEqual(changes, ["checking", "matched"]);
});

test("cache changes invalidate the result immediately and discard superseded checks", async () => {
  const pending = [];
  const preview = new CacheReusePreview({
    check: (_, signal) => new Promise((resolve) => pending.push({ signal, resolve })),
  });
  preview.update(original);
  await tick();
  pending[0].resolve({ matchedTokens: 5, totalTokens: 14 });
  await tick();
  assert.equal(preview.read().state, "matched");

  assert.deepEqual(preview.update({ ...original, cacheRevision: "cache-b" }), { state: "checking" });
  await tick();
  preview.update(original);
  await tick();
  assert.equal(pending[1].signal.aborted, true);
  pending[2].resolve({ matchedTokens: 0, totalTokens: 14 });
  await tick();
  pending[1].resolve({ matchedTokens: 5, totalTokens: 14 });
  await tick();
  assert.deepEqual(preview.read(), { state: "cold", matchedTokens: 0, totalTokens: 14, diskRestorePending: false });
});

test("unavailable and malformed results settle until inputs or connection change", async () => {
  const counts = [{ matchedTokens: 15, totalTokens: 14 }, { matchedTokens: 0, totalTokens: 0 }, undefined];
  const preview = new CacheReusePreview({
    check: async () => {
      if (!counts.length) throw new Error("temporarily unavailable");
      return counts.shift();
    },
  });
  for (const requestRevision of ["a", "b", "c", "d"]) {
    preview.update({ ...original, requestRevision });
    await tick();
    assert.deepEqual(preview.read(), { state: "unavailable" });
    assert.equal(preview.update({ ...original, requestRevision }).state, "unavailable");
  }
  counts.push({ matchedTokens: 14, totalTokens: 14 });
  preview.reset();
  preview.update({ ...original, requestRevision: "d" });
  await tick();
  assert.equal(preview.read().state, "matched");
});

test("unavailable telemetry aborts the current check and hides old results", async () => {
  let pending;
  const preview = new CacheReusePreview({
    check: (_, signal) => new Promise((resolve) => { pending = { resolve, signal }; }),
  });
  preview.update(original);
  await tick();
  assert.deepEqual(preview.update({ ...original, cacheRevision: undefined }), { state: "unchecked" });
  assert.equal(pending.signal.aborted, true);
  pending.resolve({ matchedTokens: 0, totalTokens: 14 });
  await tick();
  assert.deepEqual(preview.read(), { state: "unchecked" });
});

function projectionFixture(t) {
  const id = "qwen3.8-27b-uncensored-mxfp4-public-snapshot-candidate";
  const model = { id, provider: "qwen-r9700", api: "openai-completions", baseUrl: "http://127.0.0.1:8012/v1" };
  const abi = "a".repeat(64);
  const previousABI = process.env.QWEN_RADIANCE_CACHE_ABI;
  const previousFixed = process.env.QWEN_PI_FIXED_SLOT_RESUME;
  process.env.QWEN_RADIANCE_CACHE_ABI = abi;
  process.env.QWEN_PI_FIXED_SLOT_RESUME = "0";
  t.after(() => {
    if (previousABI === undefined) delete process.env.QWEN_RADIANCE_CACHE_ABI;
    else process.env.QWEN_RADIANCE_CACHE_ABI = previousABI;
    if (previousFixed === undefined) delete process.env.QWEN_PI_FIXED_SLOT_RESUME;
    else process.env.QWEN_PI_FIXED_SLOT_RESUME = previousFixed;
  });
  const assistant = { role: "assistant", content: [
    { type: "thinking", thinking: "old private reasoning" },
    { type: "toolCall", name: "grep", id: "call-a", arguments: { pattern: "exact" } },
  ], timestamp: 10 };
  const tool = { role: "toolResult", toolName: "grep", toolCallId: "call-a",
    content: [{ type: "text", text: "tool result" }], timestamp: 11 };
  const entries = [
    { id: "assistant-1", type: "message", message: assistant },
    { id: "tool-1", type: "message", message: tool },
    { id: "purge", type: "custom", customType: THINKING_PURGE_ENTRY,
      data: { version: 1, entryIds: ["assistant-1"], preserveFutureThinking: true } },
    { id: "plan", type: "custom", customType: TASK_PLAN_ENTRY, data: { version: 1, mode: "plan", plan: null } },
  ];
  const sessionManager = {
    getBranch: () => entries, buildContextEntries: () => entries, getEntries: () => entries,
    getSessionId: () => "synthetic", getSessionFile: () => "/synthetic/session.jsonl",
    getCwd: () => "/synthetic", getSessionName: () => "Synthetic cache reuse",
  };
  const ctx = { model, sessionManager };
  const pi = { getThinkingLevel: () => "xhigh" };
  const state = { messages: [assistant, tool], tools: [{ name: "search_file_contents" }], systemPrompt: "Synthetic system",
    hooks: {
      before_agent_start: ["/extensions/qwen-tool-output-condense.mjs", "/extensions/qwen-task-plan.ts"],
      context: ["/extensions/qwen-radiance-compaction.ts", "/extensions/qwen-tool-names.ts"],
      before_provider_request: ["/extensions/qwen-radiance-compaction.ts", "/extensions/qwen-radiance-cache.mjs"],
    } };
  const captured = [];
  const dependencies = {
    auth: { ok: true, apiKey: "synthetic" },
    convertToLlm: (messages) => messages,
    projectSimpleOpenAICompletions: (requestModel, context, options) => {
      captured.push({ requestModel, context, options });
      return { model: requestModel.id, messages: context.messages, max_tokens: 50,
        chat_template_kwargs: { preserve_reasoning: false } };
    },
  };
  return { model, abi, pi, ctx, state, captured, dependencies };
}

test("projection shares context, tool names, task plan, guidance, thinking, and cache identity", async (t) => {
  const { abi, pi, ctx, state, captured, dependencies } = projectionFixture(t);
  const payload = await prepareCacheReusePreviewRequest(pi, ctx, dependencies, undefined, state);
  assert.deepEqual(payload.messages[0].content, [
    { type: "toolCall", name: "search_file_contents", id: "call-a", arguments: { pattern: "exact" } },
  ]);
  assert.equal(payload.messages[1].toolName, "search_file_contents");
  assert.deepEqual(payload.messages[2].content, [{ type: "text", text: "x" }]);
  assert.equal(payload.messages[3].customType, "qwen-independent-tool-batching-v1");
  assert.match(payload.messages[3].content, /independent.*calls together/);
  assert.equal(payload.messages[4].customType, TASK_PLAN_CONTEXT);
  assert.match(payload.messages[4].content, /READ ONLY/);
  assert.equal(captured[0].context.systemPrompt, `Synthetic system\n\n${TOOL_OUTPUT_GUIDANCE}`);
  assert.equal(captured[0].context.tools, state.tools);
  assert.equal(captured[0].options.reasoning, "xhigh");
  assert.deepEqual(payload.chat_template_kwargs, { preserve_reasoning: true, preserve_thinking: true });
  assert.equal(payload.kv_transfer_params.qwen_snapshot_abi, abi);
  const { id, generation } = payload.kv_transfer_params.qwen_chat;
  assert.equal(payload.cache_salt, `qwen-chat-cache-v1:${id}:${generation}`);
  assert.equal(Object.hasOwn(payload, "max_tokens"), false);
  assert.equal(state.messages[0].content[0].thinking, "old private reasoning");
  assert.equal(state.messages[1].toolName, "grep");
});

test("projection declines unsupported or stale inputs", async (t) => {
  const { pi, ctx, state, dependencies, captured } = projectionFixture(t);
  assert.equal(await prepareCacheReusePreviewRequest(pi, ctx, dependencies), undefined);
  assert.equal(await prepareCacheReusePreviewRequest(pi, ctx, dependencies, AbortSignal.abort(), state), undefined);
  assert.equal(await prepareCacheReusePreviewRequest(pi, ctx, dependencies, undefined,
    { ...state, hooks: { ...state.hooks, context: ["/extensions/unknown.mjs"] } }), undefined);
  assert.equal(captured.length, 0);
});

test("shared projection preserves native thinking without Qwen3 snapshot metadata or budget changes", async (t) => {
  const { pi, ctx, state, dependencies } = projectionFixture(t);
  const native = { ...ctx, model: { ...ctx.model, id: "qwen4-35b-a3b-uncensored", provider: "qwen4-r9700",
    baseUrl: "http://127.0.0.1:18084/v1" } };
  const payload = await projectCacheReusePreviewRequest(pi, native, dependencies, undefined, state);
  assert.deepEqual(payload.chat_template_kwargs, { preserve_reasoning: true, preserve_thinking: true });
  assert.equal(payload.max_tokens, 50);
  assert.equal(payload.kv_transfer_params, undefined);
  assert.equal(payload.cache_salt, undefined);
  assert.equal(await prepareCacheReusePreviewRequest(pi, native, dependencies, undefined, state), undefined);
});

test("cache-only revisions reuse the projected payload and record bounded numeric timings", async (t) => {
  const { pi, ctx, state, captured, dependencies } = projectionFixture(t);
  const originalBridge = process.env.QWEN_RADIANCE_BRIDGE_URL;
  process.env.QWEN_RADIANCE_BRIDGE_URL = "http://127.0.0.1:8012/qwen-radiance/control";
  setCacheReusePreviewProvider(dependencies);
  t.after(() => {
    if (originalBridge === undefined) delete process.env.QWEN_RADIANCE_BRIDGE_URL;
    else process.env.QWEN_RADIANCE_BRIDGE_URL = originalBridge;
    setCacheReusePreviewProvider(undefined);
  });

  let now = 0, leaf = "a", authChecks = 0;
  Object.assign(ctx, {
    isIdle: () => true, getCacheReusePreviewState: () => state,
    modelRegistry: { getApiKeyAndHeaders: async () => { authChecks++; now += 1; return dependencies.auth; } },
  });
  ctx.sessionManager.getLeafId = () => leaf;
  const records = [], bodies = [];
  const render = createCacheReuseStatus(pi, () => {}, {
    now: () => now,
    recorder: { record: record => records.push(record) },
    fetcher: async (_url, { body, headers }) => {
      bodies.push(body);
      const id = headers.get("X-Qwen-Cache-Preview-Id");
      assert.match(id, /^[0-9a-f]{32}$/);
      now += 8;
      return Response.json({
        status: "checked", matched_tokens: 33, total_tokens: 34, preview_id: id, coalesced: true,
        timings_ms: { render_and_tokenize: 4.25, snapshot_inventory: 1.1, total: 5.35,
          invalid_data: "/synthetic/session.jsonl", body: -7, preparation: 500_000 },
      });
    },
  });
  assert.equal(render.read(ctx, null).state, "deferred");
  now += 37;
  assert.equal(render.read(ctx, "disk-a").state, "checking");
  await tick();
  assert.equal(render.read(ctx, "disk-a").matchedTokens, 33);
  assert.equal(render.read(ctx, "disk-b").state, "checking");
  await tick();
  assert.equal(render.read(ctx, "disk-b").matchedTokens, 33);
  assert.equal(captured.length, 1);
  assert.equal(authChecks, 2);
  assert.equal(bodies[1], bodies[0]);
  assert.equal(records[0].projection_reused, false);
  assert.equal(records[1].projection_reused, true);
  assert.equal(records[0].client_ms.idle_revision_wait, 37);
  assert.equal(records[0].client_ms.roundtrip, 8);
  assert.equal(records[0].client_ms.end_to_end, 46);
  assert.deepEqual(records[0].attempts[0].backend_ms, {
    render_and_tokenize: 4.3, snapshot_inventory: 1.1, total: 5.4,
  });
  assert.equal(records[0].attempts[0].backend_preview_id, records[0].preview_id);
  const logged = JSON.stringify(records);
  assert.doesNotMatch(logged, /synthetic|private reasoning|tool result|messages|Authorization/);

  leaf = "b";
  state.systemPrompt = "Different context";
  assert.equal(render.read(ctx, "disk-b").state, "checking");
  await tick();
  assert.equal(captured.length, 2);
  assert.notEqual(bodies[2], bodies[1]);
  assert.equal(records[2].projection_reused, false);
});

test("busy cache previews retry the same revision with backoff and settle at the limit", async (t) => {
  const { pi, ctx, state, captured, dependencies } = projectionFixture(t);
  const previousBridge = process.env.QWEN_RADIANCE_BRIDGE_URL;
  process.env.QWEN_RADIANCE_BRIDGE_URL = "http://127.0.0.1:8012/qwen-radiance/control";
  setCacheReusePreviewProvider(dependencies);
  t.after(() => {
    if (previousBridge === undefined) delete process.env.QWEN_RADIANCE_BRIDGE_URL;
    else process.env.QWEN_RADIANCE_BRIDGE_URL = previousBridge;
    setCacheReusePreviewProvider(undefined);
  });
  let leaf = "a";
  ctx.sessionManager.getLeafId = () => leaf;
  Object.assign(ctx, {
    isIdle: () => true, getCacheReusePreviewState: () => state,
    modelRegistry: { getApiKeyAndHeaders: async () => dependencies.auth },
  });

  const records = [], delays = [], requests = [];
  let reply, pauseRetry;
  const checked = { status: "checked", matched_tokens: 33, total_tokens: 34 };
  const busy = { status: "unchecked", reason: "preview_busy" };
  reply = attempt => attempt <= 3 ? busy : checked;
  const render = createCacheReuseStatus(pi, () => {}, {
    recorder: { record: record => records.push(record) },
    sleep: async (ms, _value, { signal }) => {
      delays.push(ms);
      if (pauseRetry) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    },
    fetcher: async (_url, { body, headers }) => {
      const id = headers.get("X-Qwen-Cache-Preview-Id");
      requests.push({ id, body });
      return Response.json(reply(requests.filter(request => request.id === id).length));
    },
  });

  assert.equal(render.read(ctx, "disk-a").state, "checking");
  await tick();
  assert.equal(render.read(ctx, "disk-a").matchedTokens, 33);
  assert.equal(requests.length, 4, "the fourth attempt resolves the same revision");
  assert.equal(new Set(requests.map(request => request.id)).size, 1);
  assert.equal(new Set(requests.map(request => request.body)).size, 1);
  assert.equal(captured.length, 1, "the projection is reused for each retry");
  assert.equal(records.at(-1).outcome, "checked");

  reply = () => busy;
  delays.length = 0;
  assert.equal(render.read(ctx, "disk-b").state, "checking");
  await tick();
  assert.equal(render.read(ctx, "disk-b").state, "unavailable");
  assert.equal(records.at(-1).outcome, "busy");
  assert.equal(records.at(-1).attempts.length, 6);
  assert.equal(delays.length, 5);
  for (const [index, cap] of [500, 1000, 2000, 3000, 3000].entries()) {
    assert.ok(delays[index] >= cap * 0.8 && delays[index] <= cap, `retry delay ${index}: ${delays[index]}`);
  }
  await tick();
  assert.equal(requests.length, 10, "refreshing the exhausted revision adds no requests");

  leaf = "b";
  reply = () => ({ status: "unchecked", reason: "scheduler_busy" });
  assert.equal(render.read(ctx, "disk-b").state, "checking");
  await tick();
  assert.equal(render.read(ctx, "disk-b").state, "unavailable");
  assert.equal(records.at(-1).attempts.length, 1, "wait for idle telemetry instead of retrying an active scheduler");
  assert.equal(delays.length, 5);
  assert.equal(render.read(ctx, null).state, "deferred");
  reply = () => checked;
  assert.equal(render.read(ctx, "disk-b").state, "checking");
  await tick();
  assert.equal(render.read(ctx, "disk-b").matchedTokens, 33);

  pauseRetry = true;
  reply = () => busy;
  assert.equal(render.read(ctx, "disk-c").state, "checking");
  await tick();
  assert.equal(delays.length, 6);
  const beforeCancel = requests.length;
  assert.equal(render.read(ctx, null).state, "deferred");
  await tick();
  assert.equal(records.at(-1).outcome, "aborted");
  assert.equal(requests.length, beforeCancel, "a lost idle sample cancels a pending retry");
  render.reset();
});

const sdk = process.env.QWEN_TEST_PI_ROOT ?? join(homedir(), ".local/share/qwen-r9700/pi/0.84.2/node_modules/@earendil-works");
const compatModule = join(sdk, "pi-ai/dist/compat.js");
test("reopening after a readiness error uses earlier usage to decide whether to preview", {
  skip: !existsSync(join(sdk, "pi-coding-agent/dist/core/sdk.js")), timeout: 20000,
}, async (t) => {
  const mod = (name) => import(pathToFileURL(join(sdk, "pi-coding-agent/dist/core", name)));
  const [{ createAgentSession }, { SettingsManager }, { SessionManager }, { DefaultResourceLoader }] = await Promise.all([
    mod("sdk.js"), mod("settings-manager.js"), mod("session-manager.js"), mod("resource-loader.js"),
  ]);
  t.mock.method(globalThis, "fetch", () => assert.fail("preview validation must stay local"));
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  const model = { id: "qwen3.8-27b-uncensored-mxfp4-public-snapshot-candidate", name: "Synthetic preview", provider: "qwen-r9700",
    api: "openai-completions", baseUrl: "http://fixture.invalid/v1", input: ["text"], reasoning: true,
    contextWindow: 327952, maxTokens: 32768, cost };
  const modelRuntime = { getModel: () => model, getAvailableSnapshot: () => [model], hasConfiguredAuth: () => true,
    isUsingOAuth: () => false, getAuth: async () => ({ auth: { apiKey: "synthetic" }, env: {} }),
    streamSimple: () => assert.fail("preview validation must not start inference") };
  const reserveTokens = 32768;
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: true, reserveTokens },
    retry: { enabled: false } }, { projectTrusted: true });
  const usage = (input, output) => ({ input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output, cost });
  const assistant = { role: "assistant", api: model.api, provider: model.provider, model: model.id };
  const readiness = "Backend connection unavailable: waiting for the connection worker to verify readiness.";
  const cases = [
    { name: "a readiness error with room for the next prompt", previousTokens: 183501, error: readiness, admitted: true },
    { name: "the pending prompt exceeds the compaction threshold", previousTokens: model.contextWindow - reserveTokens,
      error: readiness, admitted: false },
    { name: "an actual context overflow", previousTokens: 183501, error: "The input exceeds the context window.", admitted: false },
  ];
  for (const { name, previousTokens, error, admitted } of cases) {
    await t.test(name, async (st) => {
      const directory = await mkdtemp(join(tmpdir(), "pi-cache-preview-reopen-"));
      st.after(() => rm(directory, { recursive: true, force: true }));
      const manager = SessionManager.create(directory, join(directory, "sessions"));
      const kept = manager.appendMessage({ role: "user", content: "Initial synthetic prompt.", timestamp: Date.now() - 1 });
      const checkpoint = manager.appendCompaction("Synthetic checkpoint.", kept, 300000);
      const responseTime = Date.parse(manager.getEntry(checkpoint).timestamp) + 1;
      manager.appendMessage({ ...assistant, timestamp: responseTime, stopReason: "stop", usage: usage(previousTokens - 10, 10),
        content: [{ type: "text", text: "Successful synthetic answer." }] });
      manager.appendMessage({ role: "user", content: "Pending synthetic prompt.", timestamp: responseTime + 1 });
      manager.appendMessage({ ...assistant, timestamp: responseTime + 2, stopReason: "error", errorMessage: error, usage: usage(0, 0), content: [] });
      const path = manager.getSessionFile();
      const resourceLoader = new DefaultResourceLoader({ cwd: directory, agentDir: directory, settingsManager,
        noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
        systemPrompt: "Synthetic cache-preview fixture." });
      await resourceLoader.reload();
      const { session } = await createAgentSession({ cwd: directory, agentDir: directory, model, modelRuntime,
        resourceLoader, sessionManager: SessionManager.open(path), settingsManager, tools: [] });
      st.after(() => session.dispose());
      await session.bindExtensions({ mode: "tui" });

      const ctx = session.extensionRunner.createContext();
      const reopened = ctx.getCacheReusePreviewState({}, false);
      assert.equal(reopened.messages.at(-1).errorMessage, error);
      const saved = await readFile(path);
      assert.equal(Boolean(ctx.getCacheReusePreviewState({}, true)), admitted);
      assert.deepEqual(await readFile(path), saved);
    });
  }
});

test("installed provider projection matches real OpenAI-compatible serialization", {
  skip: !existsSync(compatModule),
}, async (t) => {
  const { projectSimpleOpenAICompletions, streamSimpleOpenAICompletions } = await import(pathToFileURL(compatModule));
  if (!projectSimpleOpenAICompletions) {
    t.skip("installed Pi SDK has no cache projection patch");
    return;
  }
  const model = { id: "synthetic-cache-preview", provider: "synthetic", api: "openai-completions",
    baseUrl: "http://fixture.invalid/v1", maxTokens: 4096, contextWindow: 16384, reasoning: true, input: ["text"],
    compat: { thinkingFormat: "qwen-chat-template" } };
  const context = { systemPrompt: "Synthetic instructions", messages: [{ role: "user", content: "Test message", timestamp: 1 }],
    tools: [{ name: "lookup", description: "Lookup test data", parameters: { type: "object", properties: {} } }] };
  let body;
  const options = { apiKey: "synthetic", reasoning: "high", maxRetries: 0,
    fetch: async (_url, request) => {
      body = JSON.parse(request.body);
      return Response.json({ error: { message: "synthetic rejection" } }, { status: 400 });
    } };
  const projected = await projectSimpleOpenAICompletions(model, context, options);
  assert.equal(body, undefined);
  await streamSimpleOpenAICompletions(model, context, options).result();
  assert.deepEqual(body, JSON.parse(JSON.stringify(projected)));
});

test("idle cache preview replays the same tool declarations as generation", {
  skip: !existsSync(join(sdk, "pi-agent-core/dist/agent-loop.js")), timeout: 5000,
}, async (t) => {
  const mod = (path) => import(pathToFileURL(join(sdk, path)));
  const [{ runAgentLoop }, { getCurrentTools, getToolStateChanges },
    { projectSimpleOpenAICompletions, streamSimpleOpenAICompletions }] = await Promise.all([
    mod("pi-agent-core/dist/agent-loop.js"), mod("pi-ai/dist/index.js"), mod("pi-ai/dist/compat.js"),
  ]);
  const model = { id: "qwen4-35b-a3b-uncensored", provider: "qwen4-r9700", api: "openai-completions",
    baseUrl: "http://fixture.invalid/v1", maxTokens: 4096, contextWindow: 16384, reasoning: true, input: ["text"],
    compat: { thinkingFormat: "qwen-chat-template" } };
  const apiKey = "synthetic";
  const assistantRequest = { role: "user", content: [{ type: "text", text: "x" }], timestamp: 3 };
  const systemPrompt = "Synthetic instructions";
  const tool = (name, description = name) => ({ name, description, parameters: { type: "object", properties: {} } });
  const search = tool("search"), archive = tool("archive", "Current archive schema"), plan = tool("plan");
  const saved = [
    { role: "system", content: systemPrompt, timestamp: 1, toolsAdded: [search, tool("archive", "Old schema"), plan] },
    { role: "system", content: "", timestamp: 2, toolsRemoved: [{ name: "archive" }], toolsAdded: [archive] },
  ];
  const cases = [
    { name: "redeclared tool remains in transcript order", messages: saved, tools: [search, archive, plan],
      expected: [search, plan, archive] },
    { name: "pending loadout changes are applied in declaration order", messages: saved,
      tools: [tool("archive", "New schema"), search, tool("lookup")],
      expected: [search, tool("archive", "New schema"), tool("lookup")] },
    { name: "new session declares the active tools", messages: [{ role: "system", content: systemPrompt, timestamp: 1 }],
      tools: [archive, plan], expected: [archive, plan] },
    { name: "disabling every tool leaves no declarations", messages: saved, tools: [], expected: [] },
  ];
  for (const { name, messages, tools, expected } of cases) {
    await t.test(name, async (st) => {
      const pi = { getThinkingLevel: () => "high" };
      const convertToLlm = (messages) => messages;
      const original = structuredClone(messages);
      let ordinary;
      await runAgentLoop([assistantRequest], { messages, tools }, { model, convertToLlm, apiKey }, () => {}, undefined,
        (selected, context, options) => streamSimpleOpenAICompletions(selected, context, {
          ...options, reasoning: "high", maxRetries: 0,
          fetch: async (_url, request) => {
            ordinary = JSON.parse(request.body);
            return Response.json({ error: { message: "synthetic rejection" } }, { status: 400 });
          },
        }));
      assert.ok(ordinary, "generation reaches the simulated provider");
      assert.deepEqual((ordinary.tools ?? []).map(({ function: declaration }) => declaration), expected);

      const state = { messages, tools, systemPrompt, hooks: {} };
      const ctx = {
        model, isIdle: () => true, getCacheReusePreviewState: () => state,
        sessionManager: { getSessionId: () => "synthetic", getLeafId: () => "tip" },
        modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey }) },
      };
      const origin = new URL(model.baseUrl).origin;
      const { promise: checked, resolve } = Promise.withResolvers();
      let projected;
      const preview = createQwen4CachePreview(pi, {
        modelOrigin: () => origin, withSessionLabel: (body) => body,
        provider: { convertToLlm, getCurrentTools, getToolStateChanges, projectSimpleOpenAICompletions },
        onChange: (value) => { if (value.state !== "checking") resolve(value); },
        fetchImpl: async (_url, { body }) => {
          projected = JSON.parse(body);
          const match = JSON.stringify(projected.tools) === JSON.stringify(ordinary.tools) ? 2048 : 0;
          return Response.json({ input_tokens: 2112, matched_tokens: match, memory_matched_tokens: 0,
            vram_tokens: 0, ram_tokens: 0, disk_saved_tokens: match, disk_restore_pending: Boolean(match) });
        },
      });
      st.after(() => preview.reset());
      preview.update(ctx, origin, "synthetic-revision");
      const value = await checked;
      assert.deepEqual(projected.tools, ordinary.tools);
      assert.deepEqual(projected.messages, ordinary.messages);
      assert.equal(formatQwen4CachePreview(value, undefined, 2112), "VRAM 0 · RAM 0 · Disk 2,048 · Cold 64");
      assert.deepEqual(messages, original, "preview does not change the saved declarations");
    });
  }
});

test("aimgr reads only the current session's preview counters without another request", async t => {
  const { createConnection } = await import("node:net");
  const { createHash } = await import("node:crypto");
  const runtime = await mkdtemp(join(tmpdir(), "aimgr-preview-"));
  const saved = { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR };
  t.after(async () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(runtime, { recursive: true, force: true });
  });
  process.env.XDG_RUNTIME_DIR = process.env.PI_CODING_AGENT_DIR = runtime;
  // Each module owns one listener. Earlier tests may have already bound theirs in another runtime directory.
  const { CacheReusePreview: IsolatedPreview } = await import("../integrations/pi/qwen-cache-reuse-preview.mjs?socket-test");
  let checks = 0;
  const preview = new IsolatedPreview({ check: async () => {
    checks++;
    return { matchedTokens: 12, totalTokens: 30, memoryMatchedTokens: 10, vramTokens: 6, ramTokens: 4, diskSavedTokens: 11 };
  } });
  const ctx = { getContextUsage: () => ({ tokens: 25 }), model: { id: "qwen4-test" }, sessionManager: { getSessionId: () => "private" } };
  preview.update({ cacheRevision: JSON.stringify(["boot", "revision-1"]), requestRevision: "2", request: { ctx, secret: "hidden" } });
  await new Promise(resolve => setImmediate(resolve));
  const read = async () => {
    const socket = createConnection(join(runtime, `aimgr-preview-${process.pid}.sock`));
    let reply = "";
    for await (const chunk of socket) reply += chunk;
    return JSON.parse(reply);
  };
  assert.deepEqual(await read(), { session: createHash("sha256").update("private").digest("hex"),
    model: "qwen4-test", revision: "revision-1", context: 25, total: 30, matched: 12, gpu: 6, ram: 4, disk: 11 });
  preview.reset();
  assert.equal(await read(), null);
  assert.equal(checks, 1);
});

test("disk preview receipt stores only fingerprints and counts and rejects stale revisions", async t => {
  const { createHash } = await import("node:crypto");
  const { setTimeout: wait } = await import("node:timers/promises");
  const root = await mkdtemp(join(tmpdir(), "aimgr-proof-"));
  const keys = ["XDG_RUNTIME_DIR", "XDG_CACHE_HOME", "PI_CODING_AGENT_DIR"];
  const original = keys.map(k => process.env[k]);
  t.after(async () => {
    keys.forEach((k, i) => {
      if (original[i] === undefined) delete process.env[k]; else process.env[k] = original[i];
    });
    await rm(root, { recursive: true, force: true });
  });
  for (const k of keys) process.env[k] = root;
  const proc = await readFile("/proc/self/stat", "utf8");
  const ticks = proc.slice(proc.lastIndexOf(")") + 2).split(" ")[19];
  const dir = join(root, "pi/processes");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${process.pid}-${ticks}.json`), JSON.stringify({
    pid: process.pid, running: { sdk_fingerprint: "sdk", extensions_fingerprint: "ext" }, latest: { status: "current" },
  }));
  const file = join(root, "synthetic.jsonl");
  await writeFile(file, "private transcript");
  const ctx = { model: { id: "qwen4-test" }, getContextUsage: () => ({ tokens: 98 }),
    sessionManager: { getSessionId: () => "private-id", getSessionFile: () => file, getLeafId: () => "private-branch" } };
  const state = { tools: [{ name: "private-tool" }], systemPrompt: "private instructions" };
  const projection = projectionIdentity("private body", state, ctx);
  assert.notEqual(projection.tools, projectionIdentity("private body", { ...state, tools: [] }, ctx).tools);
  assert.notEqual(projection.request, projectionIdentity("other", state, ctx).request);
  const preview = new CacheReusePreview({ check: async () => ({
    projection, observedRevision: "r", matchedTokens: 98, diskSavedTokens: 64, totalTokens: 100,
  }) });
  t.after(() => preview.reset());
  const sha = value => createHash("sha256").update(value).digest("hex");
  const path = join(root, "aimgr/kv", "preview-" + sha("qwen4-test:" + sha("private-id")) + ".json");
  preview.update({ cacheRevision: JSON.stringify(["boot","old"]), requestRevision: "1", request: { ctx } });
  await tick();
  assert.equal(existsSync(path), false);
  preview.update({ cacheRevision: JSON.stringify(["boot","r"]), requestRevision: "2", request: { ctx } });
  for (let i=0; i<100 && !existsSync(path); i++) await wait(5);
  const text = await readFile(path, "utf8");
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal(text.includes("private"), false);
  assert.equal(JSON.parse(text).disk, 64);
  assert.equal(JSON.parse(text).projection.request, projection.request);
});
