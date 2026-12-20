import assert from "node:assert/strict";
import test from "node:test";
import install, { activeNativePriorityChat, nativeAnswerOwner, radianceRequestOwnership, PRIORITY_ENTRY, savedPriority, sendPriority } from "../integrations/pi/qwen-radiance-priority.mjs";
import { managedChats, registerPiBackend } from "../integrations/pi/pi-backends.mjs";
import { nativeChatId } from "../integrations/pi/qwen-native-telemetry.mjs";
import { getStockCompactionProgress, installStockCompaction } from "../integrations/pi/qwen-stock-compaction.mjs";

function fixture(t, overrides = {}) {
  const env = process.env.QWEN_RADIANCE_CACHE_ABI;
  process.env.QWEN_RADIANCE_CACHE_ABI = "a".repeat(64);
  t.after(() => { if (env === undefined) delete process.env.QWEN_RADIANCE_CACHE_ABI; else process.env.QWEN_RADIANCE_CACHE_ABI = env; });
  const entries = [], commands = new Map(), events = new Map(), sent = [], notices = [], timers = new Map();
  let timerId = 0;
  const ctx = { idle: true, chat: { id: "b".repeat(64), generation: "c".repeat(64) },
    model: { id: "qwen3.8-27b-uncensored-mxfp4-public-snapshot-candidate", provider: "qwen-r9700",
      api: "openai-completions", baseUrl: "http://127.0.0.1:8012/v1" },
    sessionManager: { getEntries: () => entries }, isIdle: () => ctx.idle,
    ui: { notify: (text, kind) => notices.push({ text, kind }) } };
  const pi = { registerCommand: (key, value) => commands.set(key, value),
    on: (key, value) => events.set(key, [...events.get(key) ?? [], value]),
    appendEntry: (customType, data) => entries.push({ type: "custom", customType, data }) };
  install(pi, { identity: (context) => ({ ...context.chat }),
    send: async (_ctx, chat, update) => { sent.push({ chat, ...update }); return { applied: true, priority: update.priority }; },
    every: (cb, ms) => { assert.equal(ms, 10_000); timers.set(++timerId, cb); return timerId; },
    clear: (id) => timers.delete(id), ...overrides });
  const event = async (key, value = {}) => { for (const fn of events.get(key) ?? []) await fn(value, ctx); };
  const command = (value = "") => commands.get("priority").handler(value, ctx);
  t.after(() => event("session_shutdown"));
  return { ctx, pi, entries, sent, notices, timers, event, command };
}

test("default zero has no control requests, heartbeats or prompt/history changes", async (t) => {
  const f = fixture(t);
  await f.event("session_start");
  await f.command();
  assert.match(f.notices.at(-1).text, /Chat priority: 0/);
  await f.event("agent_start");
  await f.event("agent_settled");
  assert.deepEqual(f.sent, []);
  assert.equal(f.timers.size, 0);
  assert.deepEqual(f.entries, []);
});

test("another backend can carry the same answer-priority lifecycle over its own transport", async (t) => {
  const f = fixture(t, { supports: ({ model }) => model.provider === "third-provider" });
  f.ctx.model = { provider: "third-provider", id: "third-model" };
  await f.command("1");
  await f.event("agent_start");
  await f.event("agent_settled");
  assert.deepEqual(f.sent.map(({ priority, active }) => [priority, active]), [[1, false], [1, true], [1, false]]);
});

function nativeFixture(t, { advertised = true, maxPriority = 1, register = true, conflict = false } = {}) {
  const model = { id: "native/example+priority", provider: "native-priority-fixture", api: "openai-completions",
    baseUrl: "http://127.0.0.1:18100/v1" };
  if (register) t.after(registerPiBackend({ provider: model.provider, api: model.api, baseUrl: model.baseUrl,
    capabilities: () => ({ telemetry: "native-stats", compaction: "stock", answerPriority: "native-lease" }) }));
  const requests = [];
  const knownClients = new Set();
  const f = fixture(t, { fetcher: async (url, options) => {
    assert.equal(url.origin, new URL(model.baseUrl).origin);
    assert.equal(url.pathname, "/v1/chat/scheduling");
    assert.equal(url.searchParams.get("model"), model.id);
    assert.equal(options.redirect, "error");
    assert.equal(options.headers.get("Authorization"), "Bearer example-key");
    assert.equal(options.headers.get("X-Test-Header"), "value");
    const update = options.body && JSON.parse(options.body);
    requests.push({ method: options.method ?? "GET", update });
    if (options.method === "POST") {
      assert.ok(update.priority <= maxPriority);
      if (conflict && update.active && update.priority > 0) return new Response(null, { status: 409 });
      if (!knownClients.has(update.client) && update.sequence !== 1) return new Response(null, { status: 400 });
      knownClients.add(update.client);
      return Response.json({ applied: true, priority: update.priority });
    }
    return advertised ? Response.json({ schema: "urn:qwen-r9700:chat-scheduling:v1", max_priority: maxPriority,
      tool_grace_seconds: 2, request_ownership: true })
      : new Response(null, { status: 404 });
  } });
  f.ctx.model = model;
  f.ctx.mode = "tui";
  f.ctx.sessionManager.getSessionFile = () => "/private/native-fixture.jsonl";
  f.ctx.sessionManager.getSessionId = () => "native-fixture";
  f.ctx.modelRegistry = { getApiKeyAndHeaders: async (selected) => {
    assert.deepEqual(selected, model);
    return { ok: true, apiKey: "example-key", headers: { "X-Test-Header": "value" } };
  } };
  return { ...f, model, requests, chatId: nativeChatId(f.ctx), replaceWorker: (maximum) => {
    maxPriority = maximum;
    knownClients.clear();
  } };
}

test("native priority uses authenticated control and scopes stock compaction to the whole answer", async (t) => {
  const f = nativeFixture(t);
  installStockCompaction(f.pi, { schedule: () => 1, unschedule() {} });
  await f.event("session_start");
  await f.command("2");
  assert.deepEqual(f.requests.map(({ method }) => method), ["GET"]);
  assert.match(f.notices.at(-1).text, /\[0\|1\]/);
  assert.equal(f.entries.length, 0);

  await f.command("1");
  assert.deepEqual(f.requests.map(({ method }) => method), ["GET", "POST"]);
  const idle = f.requests.at(-1).update;
  assert.deepEqual(Object.keys(idle).sort(), ["active", "answer", "chat_id", "client", "priority", "sequence"]);
  assert.equal(idle.chat_id, f.chatId);
  assert.equal(idle.active, false);
  assert.equal(savedPriority(f.ctx, f.chatId), 1);

  await f.event("agent_start");
  const active = f.requests.at(-1).update;
  assert.equal(active.active, true);
  assert.notEqual(active.answer, idle.answer);
  const abort = new AbortController();
  await f.event("session_before_compact", { signal: abort.signal });
  const progress = getStockCompactionProgress(f.ctx);
  progress.begin(f.model);
  const summary = progress.payload({ stream: true });
  assert.match(summary.session_id, new RegExp(`^pi-compaction-${f.chatId}-[a-f0-9-]{36}$`));
  assert.equal(summary.coherence_answer, active.answer);
  assert.notEqual(summary.session_id, `coherence-${f.chatId}`);
  abort.abort();

  await f.event("agent_end");
  assert.equal(f.requests.at(-1).update.active, true);
  f.ctx.model = { ...f.model, id: "replacement-model", baseUrl: "http://127.0.0.1:18101/v1" };
  await f.event("model_select", { model: f.ctx.model });
  assert.deepEqual(f.requests.at(-1).update, { ...active, active: false, sequence: active.sequence + 1 });
  assert.equal(activeNativePriorityChat(f.ctx, f.model), undefined);
});

test("native priority two applies to the running answer and is restored for the next answer", async (t) => {
  const f = nativeFixture(t, { maxPriority: 2 });
  f.ctx.idle = false;
  await f.event("agent_start");
  const initial = f.requests.at(-1).update;
  assert.equal(initial.priority, 0);
  await f.command("2");
  assert.deepEqual(f.requests.at(-1).update, { ...initial, priority: 2, sequence: initial.sequence + 1 });
  assert.equal(activeNativePriorityChat(f.ctx, f.model), f.chatId);
  assert.equal(savedPriority(f.ctx, f.chatId), 2);
  for (const tick of f.timers.values()) tick();
  await new Promise(setImmediate);
  assert.equal(f.requests.at(-1).update.priority, 2);
  assert.equal(f.requests.at(-1).update.answer, initial.answer);

  await f.event("agent_settled");
  assert.equal(f.requests.at(-1).update.active, false);
  await f.event("agent_start");
  assert.notEqual(f.requests.at(-1).update.answer, initial.answer);
  assert.equal(f.requests.at(-1).update.priority, 2);
  await f.command("0");
  assert.equal(f.requests.at(-1).update.priority, 0);
  assert.equal(f.requests.at(-1).update.active, true);
});

test("an explicit native priority two request detects a worker upgrade in the same Pi session", async (t) => {
  const f = nativeFixture(t);
  await f.command("1");
  const original = f.requests.at(-1).update;
  await f.command("2");
  assert.deepEqual(f.requests.map(({ method }) => method), ["GET", "POST", "GET"]);
  assert.match(f.notices.at(-1).text, /\[0\|1\]/);
  assert.equal(savedPriority(f.ctx, f.chatId), 1);

  f.replaceWorker(2);
  await f.command("2");
  assert.deepEqual(f.requests.slice(-2).map(({ method }) => method), ["GET", "POST"]);
  const updated = f.requests.at(-1).update;
  assert.equal(updated.priority, 2);
  assert.equal(updated.active, false);
  assert.equal(updated.sequence, 1);
  assert.notEqual(updated.client, original.client);
  assert.equal(savedPriority(f.ctx, f.chatId), 2);

  const beforeAnswer = f.requests.length;
  await f.event("agent_start");
  assert.deepEqual(f.requests.slice(beforeAnswer).map(({ method }) => method), ["POST"]);
  assert.equal(f.requests.at(-1).update.priority, 2);
});

test("a native worker with maximum one preserves a saved two while scheduling at zero", async (t) => {
  const f = nativeFixture(t);
  f.pi.appendEntry(PRIORITY_ENTRY, { chat_id: f.chatId, priority: 2 });
  await f.event("agent_start");
  assert.equal(f.requests.at(-1).update.priority, 0);
  assert.equal(activeNativePriorityChat(f.ctx, f.model), undefined);
  assert.equal(nativeAnswerOwner(f.ctx, f.model), f.requests.at(-1).update.answer);
  await f.command();
  assert.match(f.notices.at(-1).text, /Chat priority: 0/);
  assert.match(f.notices.at(-1).text, /Saved priority 2 is unavailable/);
  assert.equal(savedPriority(f.ctx, f.chatId), 2);
});

test("an old native API leaves saved priority inactive and continues serving ordinary requests", async (t) => {
  const f = nativeFixture(t, { advertised: false });
  f.pi.appendEntry(PRIORITY_ENTRY, { chat_id: f.chatId, priority: 1 });
  await f.event("agent_start");
  await f.event("agent_settled");
  assert.deepEqual(f.requests.map(({ method }) => method), ["GET"]);
  assert.deepEqual(f.notices, []);
  assert.equal(f.timers.size, 0);
  assert.equal(activeNativePriorityChat(f.ctx, f.model), undefined);
  await f.command("0");
  assert.match(f.notices.at(-1).text, /no confirmed answer-priority endpoint/);
  assert.equal(savedPriority(f.ctx, f.chatId), 1);
  assert.deepEqual(f.requests.map(({ method }) => method), ["GET", "GET"]);
});

test("two native windows on the same chat keep independent answer leases", async (t) => {
  const first = nativeFixture(t);
  const second = nativeFixture(t, { register: false, conflict: true });
  for (const f of [first, second]) {
    f.pi.appendEntry(PRIORITY_ENTRY, { chat_id: f.chatId, priority: 1 });
    await f.event("agent_start");
  }
  assert.equal(first.chatId, second.chatId);
  assert.equal(activeNativePriorityChat(first.ctx, first.model), first.chatId);
  assert.equal(activeNativePriorityChat(second.ctx, second.model), undefined);
  assert.notEqual(nativeAnswerOwner(first.ctx, first.model), nativeAnswerOwner(second.ctx, second.model));
  assert.equal(second.requests.at(-1).update.priority, 0);
  assert.equal(second.requests.at(-1).update.active, true);
  assert.equal(second.timers.size, 1);
});

test("priority is saved per chat and owns the whole answer including tools", async (t) => {
  const f = fixture(t);
  await f.command("1");
  assert.equal(f.sent[0].active, false, "idle priority has no GPU reservation");
  assert.deepEqual(f.entries, [{ type: "custom", customType: PRIORITY_ENTRY, data: { priority: 1, chat_id: f.ctx.chat.id } }]);
  await f.event("agent_start");
  const answer = f.sent.at(-1).answer;
  assert.equal(f.sent.at(-1).active, true);
  await f.event("turn_end");
  await f.event("tool_execution_start");
  await f.event("tool_execution_end");
  await f.event("agent_end");
  assert.equal(f.sent.length, 2, "per-tool and recovery boundaries cannot release ownership");
  for (const tick of f.timers.values()) tick();
  await new Promise(setImmediate);
  assert.equal(f.sent.at(-1).answer, answer);
  assert.equal(f.sent.at(-1).active, true);
  await f.event("agent_settled");
  assert.equal(f.sent.at(-1).active, false);
  assert.equal(f.timers.size, 0);
  assert.equal(savedPriority(f.ctx), 1);
  await f.event("agent_start");
  assert.notEqual(f.sent.at(-1).answer, answer);
  assert.equal(f.sent.at(-1).priority, 1);
});

test("priority two command applies while generating and can be removed immediately", async (t) => {
  const f = fixture(t);
  f.ctx.idle = false;
  await f.event("agent_start");
  const inFlight = radianceRequestOwnership(f.ctx, f.ctx.chat);
  await f.command("2");
  assert.equal(f.sent.at(-1).active, true);
  assert.equal(f.sent.at(-1).priority, 2);
  assert.equal(f.sent.at(-1).answer, inFlight.qwen_answer);
  assert.equal(f.timers.size, 1);
  await f.command("0");
  assert.equal(f.sent.at(-1).priority, 0);
  assert.equal(f.timers.size, 1, "keep the running answer valid for a later priority increase");
  assert.equal(savedPriority(f.ctx), 0);
});

test("legacy requests share an answer across tools and compaction, with a new nonce for each request", async (t) => {
  const first = fixture(t);
  const second = fixture(t, { send: async (_ctx, _chat, update) => {
    if (update.active && update.priority) throw new Error("this chat has an active answer in another Pi window");
    return { applied: true, priority: update.priority };
  } });
  for (const f of [first, second]) {
    f.pi.appendEntry(PRIORITY_ENTRY, { chat_id: f.ctx.chat.id, priority: 1 });
    await f.event("agent_start");
  }
  const initial = radianceRequestOwnership(first.ctx, first.ctx.chat);
  await first.event("tool_execution_end");
  first.ctx.chat.generation = "9".repeat(64);
  const continuation = radianceRequestOwnership(first.ctx, first.ctx.chat);
  const competitor = radianceRequestOwnership(second.ctx, second.ctx.chat);
  assert.equal(initial.qwen_answer, first.sent.at(-1).answer);
  assert.equal(continuation.qwen_answer, initial.qwen_answer);
  assert.notEqual(competitor.qwen_answer, initial.qwen_answer);
  assert.equal(new Set([initial, continuation, competitor].map(({ qwen_request_nonce }) => qwen_request_nonce)).size, 3);
  assert.match(second.notices.at(-1).text, /another Pi window/);
  await first.event("agent_settled");
  assert.equal(radianceRequestOwnership(first.ctx, first.ctx.chat).qwen_answer, undefined);
});

test("switching chats releases old ownership and compaction does not change answer identity", async (t) => {
  const f = fixture(t);
  await f.command("1");
  await f.event("agent_start");
  const before = f.sent.at(-1);
  f.ctx.chat.generation = "e".repeat(64);
  await f.command("2");
  assert.equal(f.sent.at(-1).answer, before.answer);
  assert.equal(f.sent.at(-1).chat.id, before.chat.id);
  f.ctx.chat = { id: "f".repeat(64), generation: "e".repeat(64) };
  f.entries.length = 0;
  await f.event("session_switch");
  assert.equal(f.sent.at(-1).chat.id, before.chat.id);
  assert.equal(f.sent.at(-1).active, false);
  await f.command();
  assert.match(f.notices.at(-1).text, /Chat priority: 0/);
});

test("unsupported backend or lost control request is visible and does not persist success", async (t) => {
  const f = fixture(t, { send: async () => { throw new Error("backend unavailable"); } });
  await f.command("2");
  assert.match(f.notices.at(-1).text, /Priority change was not confirmed: backend unavailable/);
  assert.equal(savedPriority(f.ctx), 0);
  assert.equal(f.entries.length, 0);
  for (const invalid of ["-1", "3", "2 extra", "1.0", "true"]) await f.command(invalid);
  assert.match(f.notices.at(-1).text, /Usage:/);
});

test("resume retains the setting, while a fork with copied entries starts at zero", async (t) => {
  const f = fixture(t);
  await f.command("2");
  await f.event("session_start");
  await f.command();
  assert.match(f.notices.at(-1).text, /Chat priority: 2/);
  f.ctx.chat.id = "f".repeat(64);
  await f.event("session_switch");
  await f.command();
  assert.match(f.notices.at(-1).text, /Chat priority: 0/);
});

test("an ambiguous timeout is followed by an ordered correction to the prior setting", async (t) => {
  const sent = [];
  const f = fixture(t, { send: async (_ctx, _chat, update) => {
    sent.push(update);
    if (update.sequence === 1) throw new Error("response timed out after submission");
    return { applied: true, priority: update.priority };
  } });
  await f.command("2");
  await new Promise(setImmediate);
  assert.deepEqual(sent.map((v) => [v.sequence, v.priority]), [[1, 2], [2, 0]]);
  assert.equal(savedPriority(f.ctx), 0);
  assert.match(f.notices.at(-1).text, /not confirmed/);
});

test("overlapping commands persist the setting each request actually confirmed", async (t) => {
  const f = fixture(t);
  await Promise.all([f.command("1"), f.command("2"), f.command("0")]);
  assert.deepEqual(f.sent.map((v) => v.priority), [1, 2, 0]);
  assert.deepEqual(f.entries.map((v) => v.data.priority), [1, 2, 0]);
});

test("a slow heartbeat cannot run after the ordered answer release", async (t) => {
  const sent = [];
  let unblock;
  const f = fixture(t, { send: async (_ctx, _chat, update) => {
    if (update.active && update.sequence === 2) await new Promise((resolve) => { unblock = resolve; });
    sent.push(update);
    return { applied: true, priority: update.priority };
  } });
  await f.command("1");
  await f.event("agent_start");
  for (const tick of f.timers.values()) tick();
  await new Promise(setImmediate);
  const release = f.event("agent_settled");
  await new Promise(setImmediate);
  assert.equal(sent.length, 2);
  unblock(); await release;
  assert.deepEqual(sent.map((v) => [v.sequence, v.active]), [[1, false], [1, true], [2, true], [3, false]]);
});

test("HTTP control uses the selected Pi port and carries no inference contents", async (t) => {
  const f = fixture(t);
  const old = process.env.QWEN_RADIANCE_BRIDGE_URL;
  delete process.env.QWEN_RADIANCE_BRIDGE_URL;
  t.after(() => { if (old === undefined) delete process.env.QWEN_RADIANCE_BRIDGE_URL; else process.env.QWEN_RADIANCE_BRIDGE_URL = old; });
  const update = { client: "d".repeat(32), answer: "e".repeat(32), sequence: 1, priority: 2, active: true };
  let seen;
  await sendPriority(f.ctx, f.ctx.chat, update, async (url, options) => {
    seen = { url: String(url), body: JSON.parse(options.body) };
    return { ok: true, json: async () => ({ applied: true, priority: 2 }) };
  });
  assert.equal(seen.url, "http://127.0.0.1:8012/qwen-radiance/priority");
  assert.deepEqual(seen.body, { ...update, chat_id: f.ctx.chat.id, abi: "a".repeat(64) });
  process.env.QWEN_RADIANCE_BRIDGE_URL = "http://127.0.0.1:18080/qwen-radiance/control";
  await sendPriority(f.ctx, f.ctx.chat, update, async (url, options) => {
    seen = { url: String(url), body: JSON.parse(options.body) };
    return new Response(JSON.stringify({ applied: true, priority: 2 }));
  });
  assert.equal(seen.url, process.env.QWEN_RADIANCE_BRIDGE_URL);
  assert.deepEqual(seen.body, { operation: "priority", chat: f.ctx.chat, update });
});

test("managed Qwen3.8 negotiates the same leases as Qwen4 without a client cache ABI", async (t) => {
  const calls = [];
  const f = fixture(t, { fetcher: async (url, options) => {
    assert.equal(url.pathname, "/v1/chat/scheduling");
    assert.equal(url.searchParams.get("model"), f.ctx.model.id);
    assert.equal(options.redirect, "error");
    if (!options.body) return Response.json({ schema: "urn:qwen-r9700:chat-scheduling:v1",
      max_priority: 2, tool_grace_seconds: 2, request_ownership: true });
    const update = JSON.parse(options.body);
    assert.deepEqual(Object.keys(update).sort(), ["active", "answer", "chat_id", "client", "priority", "sequence"]);
    calls.push(update);
    return Response.json({ applied: true, priority: update.priority });
  } });
  delete process.env.QWEN_RADIANCE_CACHE_ABI;
  f.ctx.model.baseUrl = "http://127.0.0.1:18000/v1";
  f.ctx.modelRegistry = { getApiKeyAndHeaders: async () => ({ ok: true }) };
  await f.command("2");
  await f.event("agent_start");
  assert.equal(radianceRequestOwnership(f.ctx, f.ctx.chat).qwen_answer, calls[1].answer);
  await f.event("agent_settled");
  assert.deepEqual(calls.map(({ active, priority }) => [active, priority]), [[false, 2], [true, 2], [false, 2]]);
  assert.equal(calls[1].chat_id, f.ctx.chat.id);
  assert.equal(calls[1].answer, calls[2].answer);
  assert.equal(f.sent.length, 0);
});

test("a rejected managed scheduling write is never replayed on a compatibility route", async (t) => {
  const f = fixture(t);
  f.ctx.model.baseUrl = "http://127.0.0.1:18000/v1";
  f.ctx.modelRegistry = { getApiKeyAndHeaders: async () => ({ ok: true }) };
  const calls = [];
  const fetcher = async (url, options) => {
    calls.push(url.pathname);
    if (options.body) return new Response(null, { status: 404 });
    return Response.json({ schema: "urn:qwen-r9700:chat-scheduling:v1",
      max_priority: 2, tool_grace_seconds: 2, request_ownership: true });
  };
  await assert.rejects(sendPriority(f.ctx, f.ctx.chat, { priority: 1 }, fetcher), /rejected/);
  assert.deepEqual(calls, ["/v1/chat/scheduling", "/v1/chat/scheduling"]);
});

test("an older gateway can negotiate the previous Qwen3.8 endpoint before writing", async (t) => {
  const f = fixture(t);
  f.ctx.model.baseUrl = "http://127.0.0.1:18000/v1";
  f.ctx.modelRegistry = { getApiKeyAndHeaders: async () => ({ ok: true }) };
  const calls = [];
  await sendPriority(f.ctx, f.ctx.chat, { priority: 1 }, async (url, options) => {
    calls.push([options.method ?? "GET", url.pathname]);
    if (!options.body) return new Response(null, { status: 404 });
    assert.equal(JSON.parse(options.body).abi, "a".repeat(64));
    return Response.json({ applied: true, priority: 1 });
  });
  assert.deepEqual(calls, [["GET", "/v1/chat/scheduling"], ["POST", "/v1/chat/priority"]]);
});

test("reading unsupported priority is informational and sends no scheduling update", async t => {
  const f = fixture(t);
  f.ctx.model = { provider: "glimmer-r9700", id: "muse-glimmer-1.5-30b-abliterated" };
  await f.command();
  assert.equal(f.notices[0].kind, "info");
  assert.match(f.notices[0].text, /unavailable for the selected model/);
  assert.deepEqual(f.sent, []);
});

test("a failed fallback does not promise normal scheduling", async t => {
  const f = fixture(t, { send: async () => { throw Object.assign(new Error("conflict"), { status: 409 }); } });
  f.pi.appendEntry(PRIORITY_ENTRY, { chat_id: f.ctx.chat.id, priority: 1 });
  await f.event("agent_start");
  assert.equal(f.notices.length, 1);
  assert.match(f.notices[0].text, /Could not confirm normal scheduling/);
});

for (const [provider, entry] of managedChats) {
  if (entry.capabilities.answerPriority !== "request-queue") continue;
  test("request priority follows saved chats for " + provider, async t => {
    const { managedStreamPayload } = await import("../integrations/pi/qwen-progress.mjs");
    const updates = [];
    const f = fixture(t, { fetcher: async (url, opts) => {
      assert.equal(url.pathname, "/v1/chat/scheduling");
      assert.equal(url.searchParams.get("model"), entry.id);
      if (!opts.body) return Response.json({ schema: "urn:qwen-r9700:chat-scheduling:v1",
        scheduler: "aimgr", max_priority: 1, concurrent_requests: 1, preemption: false,
        answer_leases: true, tool_grace_seconds: 2, request_ownership: true });
      const update = JSON.parse(opts.body);
      updates.push(update);
      return Response.json({ applied: true, priority: update.priority });
    } });
    f.ctx.modelRegistry = { getApiKeyAndHeaders: async () => ({ ok: true }) };
    const model = f.ctx.model = { provider, id: entry.id,
      api: "openai-completions", baseUrl: entry.baseUrls[0] };
    f.ctx.sessionManager.getSessionFile = () => "/fixture/session.jsonl";
    f.ctx.sessionManager.getSessionId = () => "fixture";
    const stream = () => managedStreamPayload({ stream: true, model: model.id }, f.ctx, model);
    assert.equal(stream().aimgr_priority, 0);
    await f.command("1");
    assert.equal(stream().aimgr_priority, 1);
    await f.event("agent_start");
    await f.command("2");
    assert.match(f.notices.at(-1).text, /cannot be interrupted/);
    assert.equal(stream().aimgr_priority, 1);
    const answer = stream().aimgr_answer;
    assert.match(answer, /^[a-f0-9]{32}$/);
    assert.equal(updates.at(-1).answer, answer);
    await f.event("tool_execution_end");
    assert.equal(stream().aimgr_answer, answer);
    assert.equal(f.timers.size, 1);
    await f.event("agent_settled");
    assert.equal(f.timers.size, 0);
    assert.equal(updates.at(-1).active, false);
    assert.equal(updates.at(-1).answer, answer);
    assert.equal(stream().aimgr_answer, undefined);
    f.ctx.sessionManager.getSessionId = () => "another";
    assert.equal(stream().aimgr_priority, 0);
    assert.deepEqual(f.sent, []);
  });
}

test("managed streams require confirmed preemption before enabling priority two", async t => {
  const { managedStreamPayload } = await import("../integrations/pi/qwen-progress.mjs");
  const model = { id: "fixture+new", provider: "future-scheduler", api: "openai-completions",
    baseUrl: "http://127.0.0.1:18000/v1" };
  t.after(registerPiBackend({ provider: model.provider, api: model.api, baseUrl: model.baseUrl,
    capabilities: () => ({ telemetry: "usage-stream", answerPriority: "request-queue" }) }));
  const feature = { schema: "urn:qwen-r9700:chat-scheduling:v1", max_priority: 2,
    request_ownership: true, answer_leases: true, scheduler: "native",
    preemption: false, tool_grace_seconds: 2, concurrent_requests: 1 };
  const updates = [];
  const f = fixture(t, { fetcher: async (url, opts) => {
    assert.equal(url.searchParams.get("model"), model.id);
    if (!opts.body) return Response.json(feature);
    const update = JSON.parse(opts.body);
    updates.push(update);
    return Response.json({ applied: true, priority: update.priority });
  } });
  f.ctx.model = model;
  f.ctx.modelRegistry = { getApiKeyAndHeaders: async () => ({ ok: true }) };
  f.ctx.sessionManager.getSessionFile = () => "/fixture/session.jsonl";
  f.ctx.sessionManager.getSessionId = () => "fixture";
  await f.command("2");
  assert.equal(updates.length, 0);
  assert.match(f.notices.at(-1).text, /cannot be interrupted/);
  feature.preemption = true;
  await f.command("2");
  await f.event("agent_start");
  const stream = managedStreamPayload({ stream: true, model: model.id }, f.ctx, model);
  assert.equal(updates.at(-1).priority, 2);
  assert.equal(stream.coherence_answer, updates.at(-1).answer);
  assert.equal(stream.session_id, "coherence-" + updates.at(-1).chat_id);
  assert.ok(!("aimgr_priority" in stream));
  await f.event("agent_settled");
  feature.scheduler = "aimgr";
  await f.command("2");
  assert.match(f.notices.at(-1).text, /no confirmed/);
});
