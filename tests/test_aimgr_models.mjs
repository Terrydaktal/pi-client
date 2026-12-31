import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { CHAT_STATUS_EVENT, chatStatus, installChatFooter, requireLoadedChat, workerFooter, workerLoaded, readManager } from "../integrations/pi/aimgr-status.mjs";
import installModelSwitch from "../integrations/pi/qwen-model-switch.mjs";
import { managedBackend } from "../integrations/pi/qwen-radiance-connection.mjs";
import { loadChatWorker } from "../integrations/pi/aimgr-models.mjs";

import { backendConnection, connection, managedProfiles } from "../integrations/pi/backend-connection.mjs";
const relay = backendConnection({ access: "chat-only", port: 18080, label: "Fixture relay" });
const desktop = backendConnection();
const muse = { id: "muse-glimmer-1.5-30b-abliterated", provider: "glimmer-r9700" };
const qwen4 = { id: "qwen4-35b-a3b-uncensored", provider: "qwen4-r9700" };
const qwen38 = { id: "qwen3.8-27b-uncensored-mxfp4-public-snapshot-candidate", provider: "qwen-r9700" };

function loader(transport, request) {
  return model => loadChatWorker({ api: "openai-completions", baseUrl: transport.origin + "/v1", ...model }, request, transport);
}

test("desktop /load verifies the requested generic worker", async () => {
  const requests = [];
  const load = loader(desktop, async (url, options) => {
    requests.push([url, options.method, options.body]);
    return Response.json({ code: 0, report: { target: "glimmer" } });
  });
  await load(muse);
  assert.deepEqual(requests, [["http://127.0.0.1:18000/v1/manager/workers/glimmer/load", "POST", "{}"]]);
});

test("relay /load uses only the restricted model endpoint", async () => {
  for (const [model, target] of [[muse, "glimmer"], [qwen38, "qwen38"], [qwen4, "qwen4"]]) {
    const load = loader(relay, async (url, options) => {
      assert.equal(url, "http://127.0.0.1:18080/v1/chat/select");
      assert.deepEqual(JSON.parse(options.body), { model: model.id });
      assert.equal(options.redirect, "error");
      return Response.json({ code: 0, report: { target } });
    });
    await load(model);
  }
});

test("/load rejects busy, unconfirmed and incorrectly routed responses", async () => {
  const rejected = loader(relay, async () => Response.json({ error: "busy" }, { status: 409 }));
  await assert.rejects(rejected(muse), /busy/);
  const wrong = loader(desktop, async () => Response.json({ code: 0, report: { target: "qwen4" } }));
  await assert.rejects(wrong(muse), /not confirmed/);
  const bad = loader(relay, () => assert.fail("no request for an unexpected origin"));
  await assert.rejects(bad({ ...muse, baseUrl: "http://example.invalid" }), /profile/);
});

test("GPU labels reflect confirmed owners and lifecycle changes only", () => {
  const snapshot = { worker_status: {
    qwen4: { state: "offline", device: "gpu" }, whisper: { device: "gpu", state: "ready" },
    glimmer: { device: "gpu", state: "parked" }, clip: { device: "cpu", state: "ready" },
  } };
  assert.equal(workerFooter(snapshot, "qwen4"), "Loaded: Whisper");
  snapshot.worker_status.whisper.state = "offline";
  assert.equal(workerFooter(snapshot, "qwen4"), "Unloaded");
  snapshot.worker_status.qwen4.state = "loading";
  assert.equal(workerFooter(snapshot, "qwen4"), "Loading");
  snapshot.worker_status.qwen4.state = "ready";
  assert.equal(workerFooter(snapshot, "qwen4"), undefined);
  snapshot.draining = ["qwen4"];
  assert.equal(workerFooter(snapshot, "qwen4"), "Draining");
});

test("stale manager samples never identify a GPU owner", async () => {
  const data = { schema: "urn:aimgr:telemetry:v1", observed_at_ms: Date.now() - 15000 };
  assert.equal(await readManager("http://127.0.0.1:18000", async () => Response.json(data)), undefined);
});

test("model load colour follows the selected deployment even on a shared GPU", () => {
  const row = { device: "gpu", state: "idle", model: muse.id };
  const snapshot = { worker_status: { glimmer: row, whisper: { device: "gpu", state: "running" } } };
  const loaded = () => workerLoaded(snapshot, "glimmer", muse.id);
  assert.equal(loaded(), true);
  assert.equal(workerLoaded(snapshot, "glimmer", "another-model"), false);
  assert.equal(workerLoaded(snapshot, "absent", "another-model"), undefined);
  for (const state of ["ready", "running", "generating", "idle"]) {
    row.state = state;
    assert.equal(loaded(), true);
  }
  for (const state of ["inactive", "offline", "stopped", "cold", "parked", "unloaded", "failed"]) {
    row.state = state;
    assert.equal(loaded(), false);
  }
  row.state = "unreachable";
  row.worker_state = "offline";
  assert.equal(loaded(), undefined);
  assert.equal(workerLoaded(undefined, "glimmer", muse.id), undefined);
  assert.equal(workerLoaded({ worker_status: { glimmer: { state: "loading" } } }, "glimmer", muse.id), undefined);
});

test("the send check and footer agree on ambiguous, changing and conflicting manager evidence", async () => {
  const model = { ...muse, baseUrl: connection.origin + "/v1", api: "openai-completions" };
  for (const [row, tone, text, guidance] of [
    [{ state: "ready" }, "dim", undefined],
    [{ state: "generating", waiting: 2 }, "dim", "GPU busy · 2 queued"],
    [{ state: "ready", model: "wrong-model" }, "error", "Loaded: wrong-model", /Run \/load/],
    [{ state: "ready", device: "cpu" }, "error", "Loaded on CPU", /Run \/load/],
    [{ state: "unreachable", worker_state: "offline" }, "warning", "Worker unreachable", /Cannot verify GPU/],
    [{ state: "loading", worker_state: "offline" }, "warning", "Loading", /Wait for the GPU/],
    [{ state: "warming" }, "warning", "Warming up", /Wait for the GPU/],
    [{ state: "ready", device: "auto" }, "warning", "Status unknown", /Cannot verify GPU/],
    [{ state: "offline" }, "error", "Unloaded", /Run \/load/],
  ]) {
    const snapshot = { schema: "urn:aimgr:telemetry:v1", worker_status: { glimmer: { device: "gpu", ...row } } };
    let observed;
    const check = requireLoadedChat(model, undefined, async () => Response.json(snapshot), value => { observed = value; });
    if (guidance) await assert.rejects(check, guidance);
    else await check;
    assert.deepEqual(observed, chatStatus(snapshot, "glimmer", model.id));
    assert.equal(observed.tone, tone);
    assert.equal(observed.text, text);
    assert.equal(observed.ready, !guidance);
  }
  const switchTo = { transition: { glimmer: "loading" }, worker_status: {
    glimmer: { state: "offline" }, qwen4: { state: "draining", device: "gpu" } } };
  assert.equal(workerFooter(switchTo, "glimmer"), "Waiting for GPU");
  switchTo.worker_status.qwen4.state = "unloading";
  assert.equal(workerFooter(switchTo, "glimmer"), "Unloading previous model");
  switchTo.worker_status.glimmer.state = "warming";
  assert.equal(workerFooter(switchTo, "glimmer"), "Warming up");
});

test("brief telemetry gaps keep the footer steady while submission still checks readiness", async t => {
  let tick, now = 100_000, online = true, send, current;
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "setInterval", fn => { tick = fn; return 99; });
  t.mock.method(globalThis, "clearInterval", () => {});
  const model = { ...muse, baseUrl: connection.origin + "/v1", api: "openai-completions" };
  const hooks = new Map();
  const request = async () => {
    if (!online) throw new TypeError("disconnected");
    return Response.json({ schema: "urn:aimgr:telemetry:v1", worker_status: {
      glimmer: { state: "ready", device: "gpu" },
    } });
  };
  installChatFooter({ on: (key, fn) => hooks.set(key, fn),
    events: { on(key, fn) { if (key === CHAT_STATUS_EVENT) send = fn; } } }, request);
  hooks.get("session_start")({}, { mode: "tui", model, ui: { setStatus() {}, setModelStatus(_, value) { current = value; } } });
  t.after(() => hooks.get("session_shutdown")());
  await settle();
  assert.equal(current.tone, "dim");
  online = false;
  await tick();
  assert.equal(current.tone, "dim");
  await assert.rejects(requireLoadedChat(model, undefined, request), /Cannot verify GPU/);
  now += 1501;
  await tick();
  assert.equal(current.tone, "warning");
  assert.equal(current.text, "aimgr unreachable");
  send({ model, transport: "SSH disconnected" });
  assert.equal(current.text, "SSH disconnected");
  send({ model, transport: undefined });
  online = true;
  await tick();
  assert.equal(current.tone, "dim");
  assert.equal(current.text, undefined);
});

test("the Muse footer clears on switch and ignores a late response", async t => {
  const handlers = new Map(), values = [], loaded = [];
  let tick, pending;
  t.mock.method(globalThis, "setInterval", fn => { tick = fn; return 99; });
  t.mock.method(globalThis, "clearInterval", () => {});
  const ctx = { mode: "tui", ui: { setStatus: (_, text) => values.push(text),
    setModelStatus: (model, value) => loaded.push([model.id, value?.tone, value?.text]) },
    model: { ...muse, api: "openai-completions", baseUrl: "http://127.0.0.1:18000/v1" } };
  const response = () => Response.json({ schema: "urn:aimgr:telemetry:v1", worker_status: {
    glimmer: { state: "offline" }, qwen4: { device: "gpu", state: "ready" }
  } });
  const fetcher = t.mock.fn(async () => response());
  installChatFooter({ on: (name, handler) => handlers.set(name, handler) }, fetcher);
  handlers.get("session_start")({}, ctx);
  await settle();
  assert.deepEqual(loaded.at(-1), [muse.id, "error", "Loaded: qwen4-35b-a3b-uncensored"]);
  fetcher.mock.mockImplementation(() => new Promise(resolve => { pending = resolve; }));
  const delayed = tick();
  const oldResponse = pending;
  handlers.get("model_select")({ model: { ...ctx.model, ...qwen4, baseUrl: managedChats.get(qwen4.provider).baseUrls[0] } }, ctx);
  oldResponse(response());
  await delayed;
  assert.deepEqual(values, []);
  assert.deepEqual(loaded.slice(-2), [[muse.id, undefined, undefined], [qwen4.id, "warning", undefined]]);
  pending(response());
  await settle();
  assert.deepEqual(loaded.at(-1), [qwen4.id, "dim", undefined]);
  handlers.get("session_shutdown")();
});

import { readFileSync } from "node:fs";
import { buildChatRegistry, managedChats, piBackendFor, registerPiBackend, verifyManagedChats } from "../integrations/pi/pi-backends.mjs";
import { managedStreamPayload } from "../integrations/pi/qwen-progress.mjs";
import { PROMPT_PROGRESS } from "../integrations/pi/qwen-transport-diagnostics.mjs";

test("all managed chat models inherit the shared Pi behaviour, including future models", t => {
  const read = name => JSON.parse(readFileSync(new URL("../integrations/pi/" + name, import.meta.url)));
  const catalog = read("managed-chats.json");
  const lifecycle = read("backend-lifecycle.json").backends;
  const next = structuredClone(catalog.glimmer);
  next.provider = "fixture-r9700";
  next.preset.models[0].id = "fixture";
  const registry = buildChatRegistry({ ...catalog, another: next }, lifecycle);
  const profile = registry.get(next.provider);
  assert.equal(profile.worker, "another");
  assert.deepEqual(profile.baseUrls, managedChats.get(muse.provider).baseUrls);
  for (const { capabilities } of registry.values()) {
    for (const key of ["answerPriority", "telemetry", "tokenizer", "cachePreview", "compaction",
      "continuousUsage", "toolOutputGuidance", "toolAnnouncementRecovery"]) assert.ok(capabilities[key], key);
  }
  const future = buildChatRegistry({ ...catalog, another: { ...next, engine: "future.engine" } }, lifecycle);
  assert.equal(future.get(next.provider).capabilities.answerPriority, "request-queue");
  assert.throws(() => buildChatRegistry({ ...catalog, another: { ...next, engine: "" } }, lifecycle));
  assert.throws(() => buildChatRegistry({ ...catalog, another: { ...next, diskSnapshots: "false" } }, lifecycle));
  assert.throws(() => buildChatRegistry({ ...catalog, another: { ...next, promptProgress: "false" } }, lifecycle));
  // Bind a model that did not exist when the extension was loaded. Verify
  // the actual status event, including the provider-scoped SDK key.
  managedChats.set(next.provider, profile);
  t.after(() => managedChats.delete(next.provider));
  t.after(registerPiBackend({ provider: next.provider, api: "openai-completions", capabilities: () => profile.capabilities }));
  const handlers = new Map(), statuses = new Map();
  const model = { provider: next.provider, api: "openai-completions", baseUrl: next.preset.baseUrl, id: profile.id };
  installChatFooter({ on: (name, handler) => handlers.set(name, handler) }, async () => Response.json({}));
  handlers.get("session_start")({}, { model, mode: "tui", ui: { setStatus: (key, text) => statuses.set(key, text) } });
  handlers.get("before_provider_request")({ payload: { model: model.id, stream: true } });
  handlers.get("message_update")({ assistantMessageEvent: {
    [PROMPT_PROGRESS]: { total: 26000, processed: 11000, cache: 9000 },
  } });
  assert.equal(profile.capabilities.diskSnapshots, true);
  // A progress event alone cannot establish the size of the persisted prefix.
  assert.equal(statuses.get("fixture-r9700-cache-residency"), "VRAM 11,000 · RAM 0 · Disk ? · Cold 15,000");
  handlers.get("session_shutdown")();
  assert.throws(() => buildChatRegistry({ ...catalog, duplicate: catalog.glimmer }, lifecycle));
  assert.throws(() => verifyManagedChats({}), /Missing or incompatible/);
});

test("gateway streams request prefill, usage and queue priority only on pinned transports", () => {
  const model = { ...muse, api: "openai-completions", baseUrl: managedChats.get(muse.provider).baseUrls[0] };
  const payload = { model: model.id, stream: true };
  assert.equal(managedStreamPayload(payload, {}, model).return_progress, true);
  assert.equal(managedStreamPayload(payload, {}, model).aimgr_priority, 0);
  const untrusted = { ...model, baseUrl: "https://example.com/v1" };
  assert.equal(managedStreamPayload(payload, {}, untrusted), undefined);
  assert.equal(piBackendFor(untrusted), undefined);
  const legacy = piBackendFor({ ...model, ...qwen38 });
  if (legacy.telemetry === "usage-stream") assert.equal(legacy.tokenizer.request(model.baseUrl, {}).payload.count_only, true);
});

import { formatQwen4RequestCache, measureQwen4RequestCache } from "../integrations/pi/qwen4-cache-preview.mjs";
import { formatCacheBreakdown } from "../integrations/pi/qwen-cache-residency.mjs";

for (const [provider, entry] of managedChats) {
  if (entry.capabilities.telemetry !== "usage-stream") continue;
  for (const baseUrl of entry.baseUrls) {
    test("shared cache footer · " + provider + " · " + baseUrl, async t => {
      const handlers = new Map(), values = new Map();
      let refresh, loaded, serving = entry.id;
      t.mock.method(globalThis, "setInterval", fn => { refresh = fn; return 99; });
      t.mock.method(globalThis, "clearInterval", () => {});
      const model = { provider, id: entry.id, api: "openai-completions", baseUrl };
      const theme = { fg: (color, text) => "[" + color + "]" + text };
      const usage = { input: 239, cacheRead: 104942, cacheWrite: 0, output: 717 };
      const message = { role: "assistant", provider, model: model.id, usage };
      const branch = [{ type: "message", message }];
      const ctx = { mode: "tui", ui: { theme, setStatus: (key, text) => values.set(key, text),
        setModelStatus: (selected, value) => { assert.equal(selected.id, entry.id); loaded = value && value.tone === "dim"; } }, model,
        sessionManager: { getBranch: () => branch, getSessionFile: () => "fixture", getSessionId: () => "session" } };
      installChatFooter({ on: (name, handler) => handlers.set(name, handler) }, async (url, options) => {
        if (options?.method === "POST") {
          assert.match(JSON.parse(options.body).session_id, /^coherence-[a-f0-9]{64}$/);
          return Response.json({ input_tokens: 100, matched_tokens: 80, disk_saved_tokens: 75, ram_tokens: 42, vram_tokens: 2 });
        }
        return Response.json({ data: [{ id: serving }] });
      });
      const fire = (name, event) => handlers.get(name)(event, ctx);
      const cache = () => values.get(provider + "-cache-residency");
      const known = entry.capabilities.activeKv === "gpu";
      const cpu = entry.capabilities.activeKv === "cpu";
      const disk = entry.capabilities.diskSnapshots === false ? "0" : "?";
      const tiers = n => "VRAM " + (known ? n : cpu ? "0" : "?") + " · RAM " + (cpu ? n : known ? "0" : "?") + " · Disk " + disk + " · Cold ";
      fire("session_start", {});
      await settle();
      assert.equal(loaded, true);
      assert.equal(cache(), tiers("105,181") + "0 · last measured");
      fire("before_provider_request", { payload: { stream: true, model: model.id } });
      assert.equal(cache(), formatQwen4RequestCache(theme));
      if (entry.capabilities.diskSnapshots) {
        await settle();
        assert.match(cache(), /VRAM 2 · RAM 42 · Disk 75 · Cold\s+20/);
      }
      const sample = processed => fire("message_update", { assistantMessageEvent: {
        [PROMPT_PROGRESS]: { total: 105181, cache: 104942, processed },
      } });
      sample(104942);
      fire("message_update", { assistantMessageEvent: {
        type: "usage_update", partial: { usage: { input: 0, cacheRead: 104942, cacheWrite: 0, output: 0 } },
      } });
      assert.equal(cache(), tiers("104,942") + "\u00a0\u00a0239");
      sample(105050);
      sample(150000);
      assert.equal(cache(), tiers("105,050") + "\u00a0\u00a0131");
      if (provider === muse.provider) {
        const reading = measureQwen4RequestCache({ state: "prefill", prompt: 105181, computed: 105050,
          vram_tokens: 105050, ram_tokens: 0, disk_saved_tokens: entry.capabilities.diskSnapshots ? undefined : 0 });
        assert.equal(cache(), formatQwen4RequestCache(theme, reading));
        assert.equal(cache(), formatCacheBreakdown(reading, undefined, undefined, theme, true));
        fire("message_update", { assistantMessageEvent: { [PROMPT_PROGRESS]: { total: 15000, cache: 0, processed: 0 } } });
        assert.equal(cache(), entry.capabilities.diskSnapshots ? "VRAM 0 · RAM 0 · Disk ? · Cold [warning]15,000" : "VRAM 0 · RAM 0 · Disk 0 · Cold [error]15,000");
      }
      fire("message_update", { assistantMessageEvent: { partial: { usage } } });
      assert.equal(cache(), tiers("105,181") + "\u00a0".repeat(4) + "0");
      fire("message_end", { message });
      assert.equal(cache(), tiers("105,181") + "0 · last measured");
      fire("session_before_compact");
      assert.equal(cache(), "VRAM ? · RAM ? · Disk ? · Cold ?");
      branch.push({ type: "compaction" });
      fire("session_switch", {});
      await settle();
      assert.equal(cache(), "VRAM ? · RAM ? · Disk ? · Cold ?");
      serving = [...managedChats.values()].find(other => other.id !== entry.id).id;
      await refresh();
      assert.equal(loaded, false);
      serving = entry.id;
      await refresh();
      assert.equal(loaded, true);
      fire("session_shutdown");
      assert.equal(loaded, undefined);
      assert.equal(cache(), undefined);
    });
  }
}

for (const [provider, { id, worker, capabilities, label, baseUrls }] of managedChats) {
  test("managed selection and status for " + provider, async () => {
    const model = { id, provider, api: "openai-completions", baseUrl: baseUrls?.[0] ?? connection.origin + "/v1" };
    assert.equal(piBackendFor(model)?.managedBackend, worker);
    const calls = [], notices = [], hooks = new Map(), commands = new Map();
    const target = managedChats.get(provider);
    let owner = [...managedChats.values()].find(other => other.id !== id);
    const ctx = { model, ui: { notify: (message, level) => notices.push([message, level]) } };
    const load = () => { calls.push("load"); owner = target; };
    const previousFetch = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
      calls.push(options.method ?? "GET");
      if (options.method === "POST") {
        assert.equal(url, connection.origin + (connection.management ? "/v1/manager/workers/" + worker + "/load" : "/v1/chat/select"));
        assert.deepEqual(JSON.parse(options.body), connection.management ? {} : { model: id });
        load();
        return Response.json({ code: 0, report: { target: worker } });
      }
      if (!connection.management) {
        assert.equal(url, connection.origin + "/v1/models");
        return Response.json({ data: [{ id: owner.id }] });
      }
      assert.equal(url, connection.origin + "/v1/manager/telemetry?detail=workers");
      return Response.json({ schema: "urn:aimgr:telemetry:v1", worker_status: {
        [worker]: { worker_state: "offline", device: "gpu" },
        [owner.worker]: { worker_state: "ready", device: "gpu" },
      } });
    };
    installModelSwitch({ on: (name, fn) => hooks.set(name, fn), registerCommand: (name, cmd) => commands.set(name, cmd) }, {
      helper: "/mock", launcher: "/mock", background: true, handoff: {}, requestQwen38() {},
      startQwen38: load, readyQwen38: async () => { if (owner !== target) throw Error("offline"); },
      connect: (_, attachOnly) => {
        if (!attachOnly) load();
        return { ready: Promise.resolve(), closed: new Promise(() => {}), release: async () => {} };
      },
      requireQwen38: async () => {}, healthy: async () => true,
    });
    try {
      const backend = managedBackend();
      assert.ok(backend.supports(model));
      assert.equal(await hooks.get("before_model_select")({ model }, ctx), undefined);
      await hooks.get("model_select")({ model }, ctx);
      assert.deepEqual(calls, []);
      await assert.rejects(backend.preparePrompt(model, new AbortController().signal), error => {
        // With no live release metadata, use the selected engine name on either transport.
        const expectedEngine = entry => entry.engineRelease?.deployment ?? entry.engine;
        const lines = error.message.split("\n");
        assert.ok(lines.includes("Required engine: " + expectedEngine(target)), error.message);
        assert.ok(lines.includes("Loaded engine: " + expectedEngine(owner)), error.message);
        for (const expected of [id, owner.id, "/load"]) assert.ok(error.message.includes(expected), error.message);
        return true;
      });
      assert.deepEqual(calls, ["GET"]);
      await commands.get("load").handler("", ctx);
      assert.equal(notices.at(-1)?.[1], "info", JSON.stringify(notices));
      assert.equal(owner, target);
      await backend.preparePrompt(model, new AbortController().signal);
      assert.equal(calls.filter(action => action === "load").length, 1);
    } finally {
      globalThis.fetch = previousFetch;
      await hooks.get("session_shutdown")({ reason: "quit" });
    }
    const status = state => workerFooter({ worker_status: { [worker]: { state, device: "gpu" } } }, worker);
    assert.equal(status("offline"), "Unloaded");
    assert.equal(status("ready"), undefined);
    assert.equal(status("failed"), "Load failed");
  });
}

test("only unavailable engine features with an explicit explanation can be waived", () => {
  const read = file => JSON.parse(readFileSync(new URL("../integrations/pi/" + file, import.meta.url)));
  const catalog = read("managed-chats.json");
  const profiles = managedProfiles;
  const check = patch => buildChatRegistry({ ...catalog, glimmer: { ...catalog.glimmer, ...patch } }, profiles);
  for (const limitations of [null, [], {}, { diskSnapshots: " " }, { ...catalog.glimmer.limitations, compaction: "skip" }]) {
    assert.throws(() => check({ diskSnapshots: false, limitations }), /limitation/);
  }
  assert.throws(() => check({ speculativeDecoding: false }), /limitation/);
  assert.doesNotThrow(() => check({ speculativeDecoding: false,
    limitations: { ...catalog.glimmer.limitations, speculativeDecoding: "No compatible draft model." } }));
});
