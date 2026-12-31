import { connection } from "../integrations/pi/backend-connection.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import install, { sessionLabel } from "../integrations/pi/qwen4-telemetry.mjs";
import { registerPiBackend } from "../integrations/pi/pi-backends.mjs";
import { getStockCompactionProgress, installStockCompaction } from "../integrations/pi/qwen-stock-compaction.mjs";
import { managedBackendKey, observeBackendGpuSample } from "../integrations/pi/qwen-radiance-connection.mjs";

const id = "qwen4-35b-a3b-uncensored";
const requestContexts = globalThis[Symbol.for("qwen.radiance.request.context")];

function harness(t, session = "saved", model = { id, provider: "qwen4-r9700", api: "openai-completions",
  baseUrl: "http://127.0.0.1:18084/v1" }, stockCompaction = false) {
  const handlers = new Map(), statuses = [], connections = [], messages = [], paths = [], previews = [], entries = [];
  const projection = { thinking: "medium", leaf: "initial", idle: true };
  const state = { messages: [{ role: "user", content: [{ type: "text", text: "synthetic history" }] }],
    tools: [{ name: "read" }], systemPrompt: "synthetic system", hooks: {} };
  const previewPath = "/v1/chat/completions/cache-preview";
  const warmPath = "/v1/chat/completions/warm-tool-grammar";
  const warmups = [];
  const ctx = { mode: "tui", model,
    ui: { setStatus: (key, s) => {
      if (key === `${model.provider}-cache-residency`) statuses.push(s);
      else {
        assert.equal(key, `${model.provider}-backend-connection`);
        connections.push(s);
      }
    }, setWorkingMessage: (s) => messages.push(s) },
    sessionManager: { getSessionFile: () => session ? "/a/private/path" : undefined, getSessionId: () => session,
      getLeafId: () => projection.leaf, getBranch: () => entries },
    modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "fixture" }) },
    isIdle: () => projection.idle,
    getCacheReusePreviewState: (allowedHooks) => {
      assert.ok(allowedHooks.before_provider_request.some(path => path.endsWith("/qwen4-telemetry.ts")));
      return state;
    },
  };
  let next;
  t.mock.method(globalThis, "setInterval", (fn) => { next = fn; return { unref() {} }; });
  t.mock.method(globalThis, "clearInterval", () => { next = undefined; });
  const label = sessionLabel(ctx);
  const submitted = new Map();
  let trackRequest = true;
  const data = {
    "/stats": { model: model.id, requests: [{ id: 1, session_id: label, state: "prefill", prompt: 2048, output: 0, cached: 1000,
      computed: 1800, disk_saved_tokens: 1300 }] },
    "/sessions": { sessions: [{ label, on_device: 12, on_host: 3, resume_tokens: 1200, disk_tokens: 1300 }] },
    [previewPath]: { input_tokens: 2048, matched_tokens: 1800, memory_matched_tokens: 1000,
      disk_restore_pending: true, disk_saved_tokens: 1300 },
  };
  const fetchImpl = async (url, options) => {
    const { origin, pathname, searchParams } = new URL(url);
    paths.push(pathname);
    assert.equal(origin, new URL(model.baseUrl).origin);
    assert.equal(options.redirect, "error");
    if (pathname === previewPath || pathname === warmPath) {
      assert.equal(options.method, "POST");
      assert.equal(options.headers.get("Authorization"), "Bearer fixture");
      const requests = pathname === previewPath ? previews : warmups;
      requests.push({ payload: JSON.parse(options.body), signal: options.signal });
    } else if (pathname === "/v1/manager/telemetry") assert.equal(searchParams.get("detail"), "workers");
    else if (pathname.endsWith("/models")) assert.equal(searchParams.size, 0);
    else assert.equal(searchParams.get("model"), model.id);
    await Promise.resolve();
    const value = data[pathname];
    if (value instanceof Function) return value(options);
    if (!value) return new Response("", { status: 503 });
    if (pathname === "/stats" && Array.isArray(value.requests)) {
      return Response.json({ ...value, requests: value.requests.map(row => ({
        ...row, request_nonce: row.request_nonce ?? submitted.get(row.id),
      })) });
    }
    return new Response(typeof value === "string" ? value : JSON.stringify(value));
  };
  const pi = { on: (name, fn) => handlers.set(name, [...(handlers.get(name) ?? []), fn]),
    getThinkingLevel: () => projection.thinking, appendEntry: (customType, data) => entries.push({ type: "custom", customType, data }) };
  if (stockCompaction) installStockCompaction(pi, { schedule: () => 1, unschedule() {} });
  install(pi, { fetchImpl, pollMs: 0,
    previewProvider: { convertToLlm: (messages) => messages,
      projectSimpleOpenAICompletions: (model, { systemPrompt, messages, tools }, { reasoning }) => ({
        model: model.id, messages: [{ role: "system", content: systemPrompt }, ...messages], tools, stream: true,
        chat_template_kwargs: { reasoning_effort: reasoning },
      }) },
  });
  const emit = (name, event = {}) => {
    const output = handlers.get(name).reduce((value, handler) => handler(event, ctx) ?? value, undefined);
    if (trackRequest && name === "before_provider_request" && output?.coherence_request_nonce) {
      submitted.set(submitted.size + 1, output.coherence_request_nonce);
    }
    return output;
  };
  t.after(() => emit("session_shutdown"));
  const tick = async () => { next?.(); await settle(); };
  return { ctx, label, emit, tick, data, paths, statuses, connections, messages, previewPath, previews, warmPath, warmups,
    state, projection, entries, useExplicitNonces() { trackRequest = false; } };
}

test("a registered native-stats model uses shared chat and stock compaction progress", async (t) => {
  const model = { id: "third/model+draft", provider: "third-example", api: "openai-completions",
    baseUrl: "http://127.0.0.1:18085/v1" };
  t.after(registerPiBackend({ provider: model.provider, api: model.api, baseUrl: model.baseUrl,
    capabilities: () => ({ telemetry: "native-stats", compaction: "stock", cachePreview: "native-prefix", progressLabel: "Third model" }) }));
  const h = harness(t, "third-session", model, true);
  h.emit("session_start");
  await settle();
  assert.ok(h.paths.includes("/stats"));
  assert.ok(h.paths.includes("/sessions"));
  assert.equal(h.previews.at(-1)?.payload.model, model.id);
  assert.equal(h.previews.at(-1)?.payload.session_id, h.label);
  assert.equal(h.emit("before_provider_request", { payload: { model: id, stream: true } }), undefined);
  const payload = { model: model.id, stream: true };
  const { coherence_request_nonce: nonce, ...submitted } = h.emit("before_provider_request", { payload });
  assert.match(nonce, /^[a-f0-9]{32}$/);
  assert.deepEqual(submitted, { ...payload, session_id: h.label, return_progress: true });
  assert.match(h.messages.at(-1), /^Third model finalizing and sending request/);
  await settle();
  assert.match(h.messages.at(-1), /^Third model processing uncached prompt tokens/);
  assert.doesNotMatch(h.messages.at(-1), / ctx\)/);
  h.emit("agent_end");
  await settle();

  h.emit("session_before_compact", { signal: new AbortController().signal });
  const compaction = getStockCompactionProgress(h.ctx);
  compaction.begin(model);
  const summary = compaction.payload(payload);
  assert.match(summary.session_id, /^pi-compaction-/);
  assert.notEqual(summary.session_id, h.label);
  assert.equal(summary.stream_options?.continuous_usage_stats, undefined);
  h.data["/stats"].requests.push({ id: 2, session_id: summary.session_id, state: "decode", prompt: 500,
    computed: 500, cached: 400, output: 25, vram_tokens: 400, ram_tokens: 0 });
  await settle();
  await h.tick();
  assert.match(h.messages.at(-1), /Summary: 25 tokens/);
  assert.equal(compaction.getContextTokens(), 525);
  h.data["/stats"].continuous_usage_stats = true;
  await h.tick();
  const routed = { ...model, id: "third/alternate" };
  compaction.begin(routed);
  const alternate = compaction.payload({ model: routed.id, stream: true });
  assert.match(alternate.session_id, /^pi-compaction-/);
  assert.equal(alternate.stream_options?.continuous_usage_stats, undefined,
    "a summary routed to another model cannot borrow the selected model's capability");
  h.emit("session_compact", { compactionEntry: { id: "summary-receipt", details: {} } });
  assert.equal(h.entries.at(-1)?.data.compactionEntryId, "summary-receipt");
});

test("stock compaction updates the footer from streamed usage between native stats polls", async (t) => {
  const h = harness(t, "streamed-summary", undefined, true);
  const stats = h.data["/stats"];
  stats.continuous_usage_stats = true;
  h.emit("session_start");
  await settle();

  const abort = new AbortController();
  h.emit("session_before_compact", { signal: abort.signal });
  const compaction = getStockCompactionProgress(h.ctx);
  const footer = () => requestContexts.get(h.ctx.sessionManager.getSessionFile())?.getContextTokens();
  compaction.begin(h.ctx.model);
  const payload = { model: id, stream: true, stream_options: { include_usage: false } };
  const summary = compaction.payload(payload);
  assert.deepEqual(summary.stream_options, { include_usage: true, continuous_usage_stats: true });
  assert.notEqual(summary.session_id, h.label);
  const usage = (type, output, delta) => compaction.observeEvent({ type, delta,
    partial: { usage: { input: 1250, cacheRead: 750, cacheWrite: 48, output } } });
  usage("usage_update", 5);
  assert.equal(footer(), 2053);
  usage("thinking_delta", 15, "thinking");
  assert.equal(footer(), 2063);
  stats.requests.push({ id: 7, session_id: summary.session_id, state: "decode", prompt: 2048,
    cached: 750, computed: 2048, output: 31 });
  await h.tick();
  assert.equal(footer(), 2063, "a scheduler sample cannot advance the streamed count");
  usage("text_delta", 24, "summary");
  assert.equal(footer(), 2072);
  usage("usage_update", 31);
  assert.equal(footer(), 2079);

  compaction.begin(h.ctx.model);
  const retry = compaction.payload(payload);
  assert.notEqual(retry.session_id, summary.session_id);
  await h.tick();
  assert.equal(footer(), undefined, "the previous request's stats cannot populate a retry");
  usage("text_delta", 2, "retry");
  assert.equal(footer(), 2050);
  abort.abort();
  assert.equal(footer(), undefined);
});

test("a fleet model can provide native request progress without cache-preview endpoints", async (t) => {
  const model = { id: "stats-only", provider: "stats-only-provider", api: "openai-completions",
    baseUrl: "http://127.0.0.1:18085/v1" };
  t.after(registerPiBackend({ provider: model.provider, api: model.api,
    capabilities: () => ({ telemetry: "native-stats", managedBackend: "stats-only-worker",
      managedConnection: "systemd-fleet", progressLabel: "Stats model" }) }));
  const previous = globalThis[managedBackendKey];
  globalThis[managedBackendKey] = { nativeStatus: (selected) => {
    assert.equal(selected, model);
    return "Waiting for the stats worker";
  } };
  t.after(() => {
    if (previous === undefined) delete globalThis[managedBackendKey];
    else globalThis[managedBackendKey] = previous;
  });
  const h = harness(t, "stats-session", model);
  h.emit("session_start");
  await settle();
  assert.deepEqual(h.paths, ["/stats"]);
  assert.deepEqual(h.statuses, []);
  assert.equal(h.connections.at(-1), "Waiting for the stats worker");

  h.emit("before_provider_request", { payload: { model: model.id, stream: true } });
  await settle();
  assert.match(h.messages.at(-1), /^Stats model processing uncached prompt tokens/);
  assert.deepEqual(h.statuses, []);
});

test("valid cold and unavailable previews keep unrelated inventory out of the counts", async (t) => {
  const h = harness(t);
  h.data["/stats"].requests = [];
  h.data["/sessions"] = { enabled: true, sessions: [{ label: "different-chat", disk_tokens: 4096 }] };
  h.data[h.previewPath] = { input_tokens: 2048, matched_tokens: 0, memory_matched_tokens: 0, disk_restore_pending: false };
  h.emit("session_start");
  assert.equal(h.statuses.at(-1), "VRAM ? · RAM ? · Disk ? · Cold …");
  await settle();
  assert.equal(h.statuses.at(-1), "VRAM 0 · RAM 0 · Disk 0 · Cold 2,048");
  h.data["/sessions"] = undefined;
  h.data[h.previewPath] = { input_tokens: 2048, matched_tokens: 0, memory_matched_tokens: 9 };
  h.emit("before_provider_request", { payload: { model: id, stream: true } });
  await settle();
  h.emit("agent_end");
  await settle();
  assert.equal(h.statuses.at(-1), "VRAM ? · RAM ? · Disk ? · Cold ?");
});

test("idle cache status explains the backend's structured image error and clears it on the next branch", async t => {
  const h = harness(t);
  const unknown = "VRAM ? · RAM ? · Disk ? · Cold ?";
  const code = "cache_preview_media_unavailable";
  h.data[h.previewPath] = () => Response.json({ error: { code, message: "private upstream detail" } }, { status: 400 });
  h.emit("session_start");
  await settle();
  assert.equal(h.statuses.at(-1), unknown + " · Cache preview unavailable for image input");
  for (const response of [
    Response.json({ error: { code: "other", message: code } }, { status: 400 }),
    Response.json({ error: { code, message: "x".repeat(4096) } }, { status: 400 }),
    new Response("invalid image", { status: 400 }),
    Response.json({ error: { code } }),
  ]) {
    h.data[h.previewPath] = () => response;
    h.projection.leaf += "x";
    await h.tick();
    assert.equal(h.statuses.at(-1), unknown);
  }
  h.data[h.previewPath] = { input_tokens: 64, matched_tokens: 0, memory_matched_tokens: 0 };
  h.projection.leaf += "x";
  await h.tick();
  assert.equal(h.statuses.at(-1), "VRAM 0 · RAM 0 · Disk 0 · Cold 64");
});

test("an unloaded model hides unverified cache counts without trying to load it", async (t) => {
  const h = harness(t);
  const readings = [];
  h.ctx.ui.setModelLoaded = (model, loaded) => readings.push([model.id, loaded]);
  let state = "cold";
  h.data["/stats"] = () => new Response("", { status: 409 });
  h.data["/health"] = () => Response.json({ model: id, status: state }, { status: 503 });
  h.emit("session_start");
  assert.equal(h.connections.at(-1), "Waiting for backend API");
  await settle();
  assert.equal(h.connections.at(-1), "Model unloaded");
  assert.deepEqual(readings, [[id, false]]);
  assert.equal(h.statuses.at(-1), undefined);
  assert.deepEqual(h.paths, ["/stats", "/health"]);
  state = "loading";
  h.emit("before_provider_request", { payload: { model: id, stream: true } });
  await settle();
  assert.equal(h.connections.at(-1), "Loading model and preparing GPU");
  assert.deepEqual(readings.at(-1), [id, false]);
  assert.match(h.messages.at(-1), /^Qwen loading model and preparing GPU •/);
});

test("scoped lifecycle health takes priority over a managed connection status", async (t) => {
  let now = 10_000;
  t.mock.method(performance, "now", () => now);
  const previous = globalThis[managedBackendKey];
  globalThis[managedBackendKey] = { nativeStatus: () => "Waiting for backend API" };
  t.after(() => {
    if (previous === undefined) delete globalThis[managedBackendKey];
    else globalThis[managedBackendKey] = previous;
  });
  const h = harness(t);
  h.data["/stats"] = undefined;
  h.data["/health"] = () => Response.json({ model: id, status: "parked" }, { status: 503 });
  h.emit("session_start");
  await settle();
  assert.equal(h.connections.at(-1), "Model parked");

  for (const [state, label] of [["closing", "Model worker stopping"], ["failed", "Model load failed"]]) {
    h.data["/health"] = () => Response.json({ model: id, status: state }, { status: 503 });
    now += 5_000;
    await h.tick();
    assert.equal(h.connections.at(-1), label);
  }
});

test("native health distinguishes HTTP, transport, and wrong-model failures", async (t) => {
  let now = 10_000;
  t.mock.method(performance, "now", () => now);
  const h = harness(t);
  h.data["/stats"] = undefined;
  h.data["/health"] = () => new Response("", { status: 502 });
  h.emit("session_start");
  await settle();
  assert.equal(h.connections.at(-1), "Backend API unavailable (HTTP 502)");

  const rejected = (code) => () => {
    throw new TypeError("fetch failed", { cause: { code } });
  };
  for (const [health, label] of [
    [rejected("ECONNREFUSED"), "Backend API connection refused"],
    [rejected("UND_ERR_SOCKET"), "Backend API connection closed"],
    [() => Response.json({ model: "another-model", status: "cold" }, { status: 503 }),
      "Backend API reports a different model"],
    [() => Response.json({ model: id, status: "cold" }), "Backend API health response invalid"],
  ]) {
    h.data["/health"] = health;
    now += 5_000;
    await h.tick();
    assert.equal(h.connections.at(-1), label);
  }
});

test("VRAM allocation alone cannot explain an unavailable Qwen4 API", async (t) => {
  let now = 10_000;
  t.mock.method(Date, "now", () => now);
  t.after(() => observeBackendGpuSample(undefined));
  observeBackendGpuSample({ observed_at_ms: now, vram_used_bytes: 18 * 1024 ** 3, utilization_percent: 0 });
  const h = harness(t);
  h.data["/stats"] = undefined;
  h.emit("session_start");
  await settle();
  assert.deepEqual(h.paths, ["/stats", "/health"]);
  assert.equal(h.connections.at(-1), "Backend API unavailable (HTTP 503)");
  assert.equal(h.statuses.at(-1), undefined);

  now += 4_001;
  await h.tick();
  assert.equal(h.connections.at(-1), "Backend API unavailable (HTTP 503)");
});

test("an idle preview keeps its last successful readings and age when the backend goes offline", async (t) => {
  let now = 10_000;
  t.mock.method(Date, "now", () => now);
  t.mock.method(performance, "now", () => now);
  const h = harness(t);
  h.data["/stats"].requests = [];
  h.data[h.previewPath] = { input_tokens: 2048, matched_tokens: 1536, memory_matched_tokens: 1024,
    vram_tokens: 768, ram_tokens: 256, disk_saved_tokens: 1536 };
  const cache = "VRAM 768 · RAM 256 · Disk 1,536 · Cold 512";
  h.emit("session_start");
  await settle();
  assert.equal(h.statuses.at(-1), cache);

  h.data["/stats"] = undefined;
  now += 6_000;
  await h.tick();
  assert.equal(h.statuses.at(-1), `${cache} · Cache preview offline · Last successful preview 6s ago`);
  now += 5_000;
  await h.tick();
  assert.equal(h.statuses.at(-1), `${cache} · Cache preview offline · Last successful preview 11s ago`);
  assert.equal(h.previews.length, 1);
});

test("stats timeout leaves a fresh deadline for model health", async (t) => {
  const h = harness(t);
  h.data["/stats"] = (options) => {
    return new Promise((_resolve, reject) => options.signal.addEventListener("abort", () => reject(options.signal.reason)));
  };
  h.data["/health"] = (options) => {
    assert.equal(options.signal.aborted, false);
    return Response.json({ model: id, status: "cold" }, { status: 503 });
  };
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", (ms) => timeout(Math.min(ms, 20)));
  h.emit("session_start");
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(h.connections.at(-1), "Model unloaded");
});

test("an open response can report a lack of progress without stopping a known queue", async (t) => {
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  const h = harness(t);
  h.data["/stats"].requests = [];
  h.emit("session_start");
  h.emit("before_provider_request", { payload: { model: id, stream: true } });
  h.emit("after_provider_response");
  await settle();
  now += 30_000;
  await h.tick();
  assert.match(h.messages.at(-1), /no progress reported for 30s · Esc to stop/);
  h.data["/stats"].requests = [{ id: 1, session_id: h.label, state: "waiting", waiting_for_slot: true }];
  await h.tick();
  assert.match(h.messages.at(-1), /queued for GPU/);
});

test("an idle loaded model warms the projected tool schema once for each change or restart", async (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const h = harness(t);
  const stats = h.data["/stats"];
  Object.assign(stats, { started_at: 1, requests: [], tool_grammar_warmup: true });
  h.data[h.warmPath] = { status: "warmed" };
  h.state.tools = [{ type: "function", function: { name: "inspect", parameters: { type: "object" } } }];
  h.state.messages.push({ role: "user", content: [{ type: "image", data: "private-image-data", mimeType: "image/png" }] });
  h.emit("session_start");
  await settle();
  assert.equal(h.warmups.length, 1);
  assert.deepEqual(h.warmups[0].payload, {
    model: id, tools: h.state.tools, chat_template_kwargs: { reasoning_effort: "medium" },
  });
  assert.deepEqual(h.warmups[0].payload.tools, h.previews[0].payload.tools);
  const poll = async () => { now += 5_000; await h.tick(); };
  await poll();
  assert.equal(h.warmups.length, 1);

  h.state.tools[0].function.parameters.properties = { path: { type: "string" } };
  await poll();
  assert.equal(h.warmups.length, 2);
  assert.deepEqual(h.warmups[1].payload.tools, h.state.tools);

  stats.started_at++;
  await poll();
  assert.equal(h.warmups.length, 3);
  assert.deepEqual(h.warmups[2].payload, h.warmups[1].payload);
});

test("grammar warmup waits for an idle backend and its request is canceled when generation starts", async (t) => {
  let now = 0, finish;
  t.mock.method(performance, "now", () => now);
  const h = harness(t);
  const stats = h.data["/stats"];
  Object.assign(stats, { started_at: 1, tool_grammar_warmup: true });
  h.data[h.warmPath] = () => new Promise(resolve => { finish = resolve; });
  h.emit("session_start");
  await settle();
  assert.equal(h.warmups.length, 0);
  stats.requests = [];
  now += 5_000;
  await h.tick();
  assert.equal(h.warmups.length, 1);
  const [{ signal }] = h.warmups;
  assert.equal(signal.aborted, false);
  h.emit("agent_start");
  assert.equal(signal.aborted, true);
  finish(Response.json({ status: "warmed" }));
  await settle();
});

test("scopes session labels to saved Qwen4 requests and never sends file paths", async (t) => {
  const h = harness(t);
  const payload = { model: id, stream: true, messages: [{ role: "user", content: "fixture" }] };
  h.ctx.mode = "print";
  const result = h.emit("before_provider_request", { payload });
  assert.match(result.session_id, /^coherence-[a-f0-9]{64}$/);
  assert.equal(result.session_id, sessionLabel(h.ctx));
  assert.equal(result.messages, payload.messages);
  assert.equal(payload.session_id, undefined);
  h.ctx.model.provider = "other";
  assert.equal(h.emit("before_provider_request", { payload }), undefined);
  h.ctx.model.provider = "qwen4-r9700";
  h.ctx.sessionManager.getSessionFile = () => undefined;
  assert.equal(h.emit("before_provider_request", { payload }).session_id, undefined);
  assert.deepEqual(h.paths, []);
});

test("a same-chat request never supplies counters for another request nonce", async (t) => {
  const h = harness(t);
  h.useExplicitNonces();
  const other = { ...h.data["/stats"].requests[0], id: 7, prompt: 90_007, request_nonce: "e".repeat(32) };
  h.data["/stats"].requests = [other];
  h.emit("session_start");
  const payload = h.emit("before_provider_request", { payload: { model: id, stream: true } });
  await settle();
  const tokens = () => requestContexts.get(h.ctx.sessionManager.getSessionFile())?.getContextTokens();
  assert.equal(tokens(), undefined);
  h.data["/stats"].requests.push({ ...other, id: 8, request_nonce: payload.coherence_request_nonce,
    prompt: 240, computed: 200, cached: 100 });
  await h.tick();
  assert.equal(tokens(), 240);
});

test("native request waits distinguish tool handover and answer priority", async (t) => {
  const h = harness(t);
  const row = h.data["/stats"].requests[0];
  Object.assign(row, { state: "waiting", waiting_for_slot: true, scheduler_phase: "priority_wait",
    blocking_session_id: `coherence-${"a".repeat(64)}` });
  h.emit("session_start");
  h.emit("before_provider_request", { payload: { model: id, stream: true } });
  await settle();
  assert.match(h.messages.at(-1), /waiting for higher-priority chat · chat a{12} keeps the GPU/);

  row.scheduler_phase = "response_outcome";
  await h.tick();
  assert.match(h.messages.at(-1), /confirming whether chat a{12} finished with a tool call/);

  row.scheduler_phase = "tool_grace";
  await h.tick();
  assert.match(h.messages.at(-1), /waiting for another chat's tool · giving chat a{12}'s tool time to finish/);

  delete row.scheduler_phase;
  await h.tick();
  assert.match(h.messages.at(-1), /queued for GPU · running requests occupy all generation slots/);
});

test("prefill speed uses the current admission's completed tokens and backend clock", async (t) => {
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  const h = harness(t);
  const row = h.data["/stats"].requests[0];
  Object.assign(row, { prompt: 278868, cached: 0, computed: 2000, phase_elapsed_ms: 1000 });
  h.emit("session_start");
  h.emit("before_provider_request", { payload: { model: id, stream: true } });
  await settle();
  assert.equal(h.messages.at(-1), "Qwen cold prefill · 2,000 / 278,868 tok · 1.0s");

  async function sample(changes, advance = 250) {
    now += advance;
    Object.assign(row, changes);
    await h.tick();
    return h.messages.at(-1);
  }
  assert.equal(await sample({ computed: 3800, phase_elapsed_ms: 1200 }),
    "Qwen cold prefill · 3,800 / 278,868 tok · 9,000 t/s · 1.2s");
  assert.equal(await sample({ phase_elapsed_ms: 1400 }, 1000),
    "Qwen cold prefill · 3,800 / 278,868 tok · 9,000 t/s · 1.4s");
  assert.doesNotMatch(await sample({ state: "preempted" }), / t\/s/);
  assert.equal(await sample({ state: "prefill", computed: 4000, phase_elapsed_ms: 100 }, 10_000),
    "Qwen cold prefill · 4,000 / 278,868 tok · 0.1s");
  assert.equal(await sample({ computed: 5000, phase_elapsed_ms: 300 }),
    "Qwen cold prefill · 5,000 / 278,868 tok · 5,000 t/s · 0.3s");
});

test("working message shows only this chat's native prompt, output and cache reuse", async (t) => {
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  const h = harness(t);
  h.emit("session_start");
  await settle();
  assert.equal(h.statuses.at(-1), "VRAM ? · RAM ? · Disk 1,300 · Cold 248");
  h.emit("agent_start");
  h.emit("before_provider_request", { payload: { model: id, stream: true } });
  await settle();
  assert.match(h.statuses.at(-1), /^VRAM \? · RAM \? · Disk 1,300 · Cold\s+248$/);
  assert.match(h.messages.at(-1), /processing uncached prompt tokens · 0.0s · 800 \/ 1,048 uncached tok processed · 1,000 reused/);
  const sessionKey = h.ctx.sessionManager.getSessionFile();
  const liveContext = () => requestContexts.get(sessionKey)?.getContextTokens();
  assert.equal(liveContext(), 2048);
  h.data["/stats"].requests[0].computed = 2024;
  h.data["/stats"].requests.push({ session_id: h.label, state: "done", output: 45678 });
  await h.tick();
  assert.match(h.messages.at(-1), /1,024 \/ 1,048 uncached tok processed · 1,000 reused/);
  now += 250;
  h.data["/stats"].requests = [{ session_id: "other", state: "decode", output: 23456, tps: 900 },
    { id: 1, session_id: h.label, state: "decode", prompt: 2048, output: 12, cached: 1000, computed: 2059,
      vram_tokens: 0, ram_tokens: 2059, disk_saved_tokens: 1300,
      round_interval_ms: 28.375, acceptance_rate_3s: 0.7 }];
  await h.tick();
  assert.match(h.messages.at(-1), /12 tok • measuring t\/s • round 28.4 ms • acceptance 70.0% • first data 0.3s/);
  assert.equal(liveContext(), 2060);
  assert.match(h.statuses.at(-1), /^VRAM 0 · RAM 2,059 · Disk 1,300 · Cold\s+0$/);
  now += 500;
  Object.assign(h.data["/stats"].requests[1], { output: 17, round_interval_ms: 31.125, acceptance_rate_3s: 11 / 15 });
  await h.tick();
  assert.match(h.messages.at(-1), /17 tok • 10.0 t\/s, 10.0 t\/s avg • round 31.1 ms • acceptance 73.3%/);
  assert.equal(liveContext(), 2065);
  h.data["/stats"].requests.push({ ...h.data["/stats"].requests[1], output: 34567 });
  await h.tick();
  assert.doesNotMatch(h.messages.at(-1), /34,567|23,456/);
  assert.equal(liveContext(), 2065);
  h.emit("message_update", { assistantMessageEvent: { type: "thinking_delta", delta: "synthetic" } });
  assert.match(h.messages.at(-1), /^Qwen reasoning: 17 tok/);
  h.emit("message_end", { message: { role: "assistant" } });
  assert.equal(liveContext(), undefined);
  const lastMeasured = /^VRAM 0 · RAM 2,059 · Disk 1,300 · Cold\s+0 · last measured$/;
  assert.match(h.statuses.at(-1), lastMeasured);
  h.emit("tool_execution_start", { toolName: "read", toolCallId: "a" });
  assert.equal(h.messages.at(-1), "Qwen running read 0s • model output ended");
  assert.match(h.statuses.at(-1), lastMeasured);
  h.emit("tool_execution_end", { toolCallId: "a" });
  assert.equal(h.messages.at(-1), "Qwen preparing tool continuation • tools finished · 0s");
  assert.match(h.statuses.at(-1), lastMeasured);
  h.data["/stats"].requests.pop();
  h.emit("before_provider_request", { payload: { model: id, stream: true } });
  await settle();
  assert.equal(liveContext(), undefined);
  assert.match(h.statuses.at(-1), lastMeasured);
  h.data["/stats"].requests.push({ id: 2, session_id: h.label, state: "waiting", prompt: 3000 });
  await h.tick();
  assert.match(h.statuses.at(-1), lastMeasured);
  Object.assign(h.data["/stats"].requests.at(-1), { state: "prefill", output: 0, cached: 2048, computed: 2500,
    vram_tokens: 2500, ram_tokens: 0, disk_saved_tokens: 1400 });
  await h.tick();
  assert.equal(liveContext(), 3000);
  assert.match(h.statuses.at(-1), /^VRAM 2,500 · RAM 0 · Disk 1,400 · Cold\s+500$/);
  h.emit("message_end", { message: { role: "assistant" } });
  assert.match(h.statuses.at(-1), /^VRAM 2,500 · RAM 0 · Disk 1,400 · Cold\s+500 · last measured$/);
  h.emit("agent_end");
  assert.equal(liveContext(), undefined);
  assert.equal(h.messages.at(-1), undefined);
  assert.doesNotMatch(h.statuses.at(-1), /last measured/);
  h.emit("agent_start");
  assert.match(h.statuses.at(-1), /^VRAM \? · RAM \? · Disk \? · Cold\s+\?$/);
});

test("preview uses the projected branch, tools, thinking and request session instead of longest inventory", async (t) => {
  const h = harness(t);
  h.data["/sessions"].sessions = [
    { label: h.label, disk_tokens: 8192, on_device: 0, on_host: 0, resume_tokens: 0 },
    { label: h.label, disk_tokens: 4096, on_device: 0, on_host: 0, resume_tokens: 0 },
    { label: "another-chat", disk_tokens: 32768 },
  ];
  h.emit("session_start");
  await settle();
  assert.equal(h.statuses.at(-1), "VRAM ? · RAM ? · Disk 1,300 · Cold 248");
  const [{ payload }] = h.previews;
  assert.equal(payload.model, id);
  assert.equal(payload.messages[0].content, h.state.systemPrompt);
  assert.deepEqual(payload.messages[1], h.state.messages[0]);
  assert.deepEqual(payload.messages[2].content, [{ type: "text", text: "x" }]);
  assert.deepEqual(payload.tools, h.state.tools);
  assert.equal(payload.chat_template_kwargs.reasoning_effort, "medium");
  assert.equal(h.emit("before_provider_request", { payload }).session_id, payload.session_id);
  assert.equal(payload.session_id, h.label);
  await settle();
  assert.match(h.messages.at(-1), /1,000 reused/);
  assert.doesNotMatch(h.messages.at(-1), /8,192|4,096/);
  h.data["/sessions"].sessions.splice(1, 1);
  h.data[h.previewPath] = { input_tokens: 2200, matched_tokens: 1600, memory_matched_tokens: 1600, disk_saved_tokens: 1500 };
  h.emit("agent_end");
  await settle();
  assert.equal(h.statuses.at(-1), "VRAM ? · RAM ? · Disk 1,500 · Cold 600");
});

test("slow disk inventory does not delay live context counts", async (t) => {
  const h = harness(t);
  let finish;
  h.data["/sessions"] = () => new Promise(resolve => { finish = resolve; });
  h.emit("session_start");
  h.emit("before_provider_request", { payload: { model: id, stream: true } });
  await settle();
  const context = requestContexts.get(h.ctx.sessionManager.getSessionFile());
  assert.equal(context.getContextTokens(), 2048);
  Object.assign(h.data["/stats"].requests[0], { state: "decode", computed: 2048, output: 93 });
  await h.tick();
  assert.equal(context.getContextTokens(), 2141);
  assert.equal(h.paths.filter(path => path === "/sessions").length, 1);
  finish(Response.json({ sessions: [{ label: h.label, disk_tokens: 1300 }] }));
  await settle();
  assert.match(h.statuses.at(-1), /Disk 1,300 · Cold\s+0$/);
});

test("continuous usage drives the same exact counts and decode timing before and between content chunks", async (t) => {
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  const h = harness(t);
  h.data["/stats"].continuous_usage_stats = true;
  h.emit("session_start");
  await settle();
  const payload = h.emit("before_provider_request", { payload: { model: id, stream: true, stream_options: { include_usage: false } } });
  assert.deepEqual(payload.stream_options, { include_usage: true, continuous_usage_stats: true });
  await settle();
  const context = requestContexts.get(h.ctx.sessionManager.getSessionFile());
  const emitUsage = (type, output, delta) => h.emit("message_update", { assistantMessageEvent: { type, delta,
    partial: { usage: { input: 1248, cacheRead: 800, cacheWrite: 0, output } } } });
  now += 250;
  emitUsage("usage_update", 5);
  assert.equal(context.getContextTokens(), 2053);
  assert.match(h.messages.at(-1), /generating \(buffered output\): 5 tok .*first data 0.3s/);
  now += 500;
  emitUsage("thinking_delta", 15, "synthetic");
  assert.match(h.messages.at(-1), /reasoning: 15 tok • 20.0 t\/s, 20.0 t\/s avg/);
  assert.equal(context.getContextTokens(), 2063);
  Object.assign(h.data["/stats"].requests[0], { state: "decode", computed: 2048, output: 24, round_interval_ms: 25, acceptance_rate_3s: 0.5 });
  await h.tick();
  assert.equal(context.getContextTokens(), 2063);
  assert.match(h.messages.at(-1), /round 25.0 ms • acceptance 50.0%/);
  emitUsage("usage_update", 24);
  assert.equal(context.getContextTokens(), 2072);
  h.emit("message_update", { assistantMessageEvent: { type: "done" } });
  assert.equal(context.getContextTokens(), undefined);
});

test("legacy Qwen4 prefill uses the request's stream and ignores same-chat scheduler rows", async (t) => {
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  const h = harness(t);
  h.useExplicitNonces();
  const stats = h.data["/stats"];
  const other = { id: 7, session_id: h.label, state: "prefill", prompt: 90_007, computed: 9000,
    cached: 8000, phase_elapsed_ms: 500 };
  Object.assign(stats, { started_at: 1, continuous_usage_stats: true, requests: [other] });
  h.emit("session_start");
  await settle();

  const payload = h.emit("before_provider_request", { payload: { model: id, stream: true } });
  assert.equal(payload.session_id, h.label);
  assert.equal(payload.return_progress, true);
  h.emit("after_provider_response");
  await settle();
  const liveContext = () => requestContexts.get(h.ctx.sessionManager.getSessionFile())?.getContextTokens();
  assert.equal(liveContext(), undefined);
  assert.doesNotMatch(h.messages.at(-1), /90,007|8,000 reused/);

  const promptProgress = Symbol.for("qwen-r9700:prompt-progress:v1");
  const emitProgress = (processed, time_ms) => h.emit("message_update", { assistantMessageEvent: {
    type: "usage_update", [promptProgress]: { total: 2048, cache: 512, processed, time_ms },
  } });
  now += 200;
  emitProgress(1024, 200);
  assert.match(h.messages.at(-1), /512 \/ 1,536 uncached tok processed · 512 reused/);
  assert.equal(liveContext(), 2048);

  now += 500;
  Object.assign(other, { state: "decode", computed: 90_007, output: 789, round_interval_ms: 42, acceptance_rate_3s: 0.99 });
  await h.tick();
  assert.match(h.messages.at(-1), /512 \/ 1,536 uncached tok processed · 512 reused/);
  assert.equal(liveContext(), 2048);
  emitProgress(1536, 700);
  assert.match(h.messages.at(-1), /1,024 \/ 1,536 uncached tok processed · 512 reused · 1,024 t\/s/);
  assert.equal(liveContext(), 2048);

  now += 100;
  h.emit("message_update", { assistantMessageEvent: { type: "thinking_delta", delta: "synthetic",
    partial: { usage: { input: 1536, cacheRead: 512, cacheWrite: 0, output: 5 } } } });
  emitProgress(2048, 800);
  assert.match(h.messages.at(-1), /^Qwen reasoning: 5 tok/);
  assert.doesNotMatch(h.messages.at(-1), /uncached tok|789|round|acceptance/);
  assert.equal(liveContext(), 2053);
});

test("a changed branch cancels a pending preview and an idle tick reuses the checked result", async (t) => {
  const h = harness(t);
  let finish;
  h.data[h.previewPath] = () => new Promise(resolve => { finish = resolve; });
  h.emit("session_start");
  await settle();
  assert.equal(h.previews.length, 1);
  assert.equal(h.statuses.at(-1), "VRAM ? · RAM ? · Disk ? · Cold …");
  h.projection.leaf = "edited";
  h.projection.thinking = "high";
  h.data[h.previewPath] = { input_tokens: 5500, matched_tokens: 3000, memory_matched_tokens: 0, disk_saved_tokens: 3000 };
  h.emit("session_tree");
  await settle();
  assert.equal(h.previews[0].signal.aborted, true);
  assert.equal(h.previews[1].payload.chat_template_kwargs.reasoning_effort, "high");
  finish(Response.json({ input_tokens: 3400, matched_tokens: 0, memory_matched_tokens: 0 }));
  await h.tick();
  assert.equal(h.previews.length, 2);
  assert.equal(h.statuses.at(-1), "VRAM 0 · RAM 0 · Disk 3,000 · Cold 2,500");
});

test("a backend cache revision refreshes the same idle branch once", async (t) => {
  let now = 10_000;
  t.mock.method(performance, "now", () => now);
  const h = harness(t);
  h.data["/sessions"].cache_revision = "first";
  h.emit("session_start");
  await settle();
  assert.equal(h.previews.length, 1);
  h.data["/sessions"].cache_revision = "second";
  h.data[h.previewPath] = { input_tokens: 2048, matched_tokens: 1800, memory_matched_tokens: 1800, disk_saved_tokens: 1300 };
  now += 5000;
  await h.tick();
  assert.equal(h.previews.length, 2);
  assert.equal(h.statuses.at(-1), "VRAM ? · RAM ? · Disk 1,300 · Cold 248");
  now += 5000;
  await h.tick();
  assert.equal(h.previews.length, 2);
});

test("wrong model and failed polls clear readings; late in-flight polls cannot leak after model changes", async (t) => {
  const h = harness(t);
  h.emit("session_start");
  await settle();
  h.emit("before_provider_request", { payload: { model: id, stream: true } });
  await settle();
  h.data["/stats"].model = "unrelated";
  await h.tick();
  assert.match(h.statuses.at(-1), /^VRAM \? · RAM \? · Disk \? · Cold/);
  assert.match(h.messages.at(-1), /^Qwen finalizing and sending request \(~2\.0K ctx\) • \d+s$/);
  let release;
  const stats = h.data["/stats"];
  h.data["/stats"] = () => new Promise((resolve) => { release = resolve; });
  await h.tick();
  h.emit("model_select", { model: { ...h.ctx.model, provider: "other" } });
  release(Response.json(stats));
  await settle();
  assert.equal(h.statuses.at(-1), undefined);
  assert.equal(h.messages.at(-1), undefined);
});

test("restoring and missing native round measurements never borrow a saved prefix or server average", async (t) => {
  const h = harness(t);
  h.data["/stats"].requests = [{ id: 1, session_id: h.label, state: "waiting", restoring: true, cached: 0 }];
  h.emit("session_start");
  await settle();
  h.emit("before_provider_request", { payload: { model: id, stream: true } });
  await settle();
  assert.match(h.messages.at(-1), /^Qwen loading cached context from disk • \d+s$/);
  h.data["/stats"].requests[0].cache_load_progress = { completed_blocks: 16, total_blocks: 32,
    completed_bytes: 1024 ** 3, total_bytes: 2 * 1024 ** 3, elapsed_ms: 1200, workers: 2,
    disk_read: { wall_ms: 1000, worker_ms: 1500, workers: 1 },
    verification: { wall_ms: 600, worker_ms: 1000, workers: 1 } };
  await h.tick();
  assert.equal(h.messages.at(-1), "Qwen loading cached context from disk · 1.2s wall · read (1 active) + verify (1 active) · 16 / 32 blocks · 1.0 GiB / 2.0 GiB · 2 workers · read 1.0s · verify 0.6s · stages overlap");
  h.data["/stats"].requests = [{ id: 1, session_id: h.label, state: "decode", output: 1, cached: 0 }];
  await h.tick();
  assert.match(h.messages.at(-1), /^Qwen generating \(buffered output\): 1 tok • measuring t\/s • first data /);
  assert.doesNotMatch(h.messages.at(-1), /round|saved|acceptance|1,300/);
  h.ctx.model.baseUrl = "https://example.invalid/v1";
  h.emit("model_select", { model: h.ctx.model });
  assert.equal(h.emit("before_provider_request", { payload: { stream: true, model: id } }), undefined);
  assert.equal(h.statuses.at(-1), undefined);
});

test("streamed reasoning keeps its phase until a positive native output count arrives", async (t) => {
  const h = harness(t);
  h.emit("agent_start");
  assert.match(h.messages.at(-1), /^Qwen preparing request/);
  h.emit("before_provider_request", { payload: { model: id, stream: true } });
  await settle();
  h.emit("message_update", { assistantMessageEvent: { type: "thinking_delta", delta: "synthetic" } });
  assert.match(h.messages.at(-1), /^Qwen reasoning: exact tokens pending • measuring t\/s • first data/);
  h.data["/stats"].requests = [{ id: 1, session_id: h.label, state: "decode", output: 0, cached: 0,
    draft_tokens: 0, accepted_tokens: 0 }];
  await h.tick();
  assert.match(h.messages.at(-1), /^Qwen reasoning: exact tokens pending/);
  assert.doesNotMatch(h.messages.at(-1), /\b0 tok|acceptance/);
  Object.assign(h.data["/stats"].requests[0], { output: 14, round_interval_ms: 12 });
  await h.tick();
  assert.match(h.messages.at(-1), /14 tok • measuring t\/s • round 12\.0 ms/);
  assert.ok(!h.paths.includes("/metrics"));
});

for (const [name, port, prefix, status] of [connection.management ? ["aimgr", 18000, "/v1/chat", 503] : ["relay", 18080, "", 502]]) {
  test(name + " shows the serving model instead of a Qwen connection and cache failure", async t => {
    let now = 10_000;
    t.mock.method(performance, "now", () => now);
    // Production launchers pin the lifecycle profile to the forwarded port.
    const model = { id, provider: "qwen4-" + name, api: "openai-completions",
      baseUrl: "http://127.0.0.1:" + port + "/v1" };
    t.after(registerPiBackend({ ...model, capabilities: () => ({
      telemetry: "native-stats", cachePreview: "native-prefix", managedConnection: "systemd-fleet", managedBackend: "qwen4"
    }) }));
    const h = harness(t, "saved", model);
    const stats = prefix + "/stats", health = prefix + "/health", models = (prefix || "/v1") + "/models";
    const readings = [];
    h.ctx.ui.setModelLoaded = (selected, loaded) => readings.push([selected.id, loaded]);
    h.data[stats] = undefined;
    h.data[health] = () => new Response("", { status });
    const muse = { id: "muse-glimmer-1.5-30b-abliterated" };
    h.data[models] = { data: [muse] };
    h.emit("session_start");
    await settle();
    assert.deepEqual(h.paths, prefix ? [stats, health, "/v1/manager/telemetry", models] : [stats, health, models]);
    assert.equal(h.connections.at(-1), "Loaded: muse-glimmer-1.5-30b-abliterated");
    assert.deepEqual(readings.at(-1), [id, false]);
    assert.equal(h.statuses.at(-1), undefined);
    for (const data of [[{ id }], [muse, { id }], [{ id: "unrecognized" }], []]) {
      h.data[models] = { data };
      now += 5_001;
      await h.tick();
      assert.match(h.connections.at(-1), /Backend API unavailable/);
      assert.deepEqual(readings.at(-1), [id, data.length === 1 && data[0].id === id ? true : undefined]);
      assert.equal(h.statuses.at(-1), undefined);
    }
    h.data[models] = { data: [{ id: "qwen3.8-27b-uncensored-mxfp4-public-snapshot-candidate" }] };
    now += 5_001;
    await h.tick();
    assert.equal(h.connections.at(-1), "Loaded: qwen3.8-27b-uncensored");
    assert.deepEqual(readings.at(-1), [id, false]);
    assert.equal(h.statuses.at(-1), undefined);
    h.data[stats] = { model: id, requests: [] };
    now += 5_001;
    await h.tick();
    assert.equal(h.connections.at(-1), undefined);
    assert.ok(!h.statuses.at(-1)?.includes("offline"));
    assert.deepEqual(readings.at(-1), [id, true]);
    assert.equal(h.paths.filter(path => path === models).length, 6);
  });
}
