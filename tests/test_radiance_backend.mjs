import { connection } from "../integrations/pi/backend-connection.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import install, { BACKEND_PROGRESS_KEY, BACKEND_SCHEMA, backendCommand, backendStatusText, readTunnelRoute, validateBackendReport } from "../integrations/pi/qwen-radiance-backend.mjs";
import { BACKEND_OPERATION_EVENT, managedBackendKey } from "../integrations/pi/qwen-radiance-connection.mjs";
import { workerIdentity } from "../integrations/pi/aimgr-status.mjs";
import { readBackendLocalStatus } from "../integrations/pi/qwen-backend-status.mjs";
import { checkpointModel } from "../integrations/pi/pi-backends.mjs";

const status = (changes = {}) => ({ schema: BACKEND_SCHEMA, state: "stopped", ready: false,
  running: false, pinned: true, busy: false, operation: null, ...changes });
const operation = (changes = {}) => ({ id: "a".repeat(32), action: "start", status: "pending", stage: "Loading model", ...changes });

function fixture(run, options = {}) {
  const commands = new Map(), notices = [], sleeps = [], widgets = [], events = new Map(), timers = new Map(), emitted = [];
  let timerId = 0;
  const ctx = { ui: {
    notify: (text, kind) => notices.push({ text, kind }),
    setWidget: (key, value) => widgets.push({ key, value }),
  }, ...options.ctx };
  install({ registerCommand: (key, value) => commands.set(key, value), on: (key, handler) => events.set(key, handler),
    events: { emit: (event, payload) => emitted.push({ event, payload }) } }, {
    run, fetchImpl: options.fetchImpl, readRoute: options.readRoute ?? (async () => undefined), sleep: async (ms) => { sleeps.push(ms); await options.onSleep?.(ms); },
    now: options.now || (() => 0),
    setIntervalFn: (callback, ms) => { const id = ++timerId; timers.set(id, { callback, ms }); return id; },
    clearIntervalFn: (id) => timers.delete(id),
    readLocal: options.readLocal || (async () => ({})), wall: options.wall || (() => 1_000_000),
  });
  return { command: (arg = "") => commands.get("backend").handler(arg, ctx), notices, sleeps, commands,
    widgets, timers, emitted, event: (name) => events.get(name)?.({}, ctx), tick: () => [...timers.values()].forEach(({ callback }) => callback()) };
}

test("bare /backend is status, works when stopped, and never emits a model request", async () => {
  const calls = [];
  const f = fixture(async (action) => { calls.push(action); return status(); });
  await f.command();
  assert.deepEqual(calls, ["status"]);
  assert.match(f.notices[0].text, /^Backend: stopped \(confirmed stopped\)\nConnection:/);
  assert.deepEqual(f.sleeps, []);
  assert.match(f.widgets[0].value[0], /Query backend status/);
  assert.ok(f.widgets.filter(({ value }) => value).every(({ value }) => value.length === 1));
  assert.equal(f.widgets.at(-1).value, undefined);
  assert.equal(f.timers.size, 0);
  assert.deepEqual(f.commands.get("backend").getArgumentCompletions("st").map((v) => v.value), ["status", "start", "stop"]);
});

const nativeModel = { provider: "qwen4-r9700", id: "qwen4-35b-a3b-uncensored", api: "openai-completions",
  baseUrl: "http://127.0.0.1:18084/v1" };

test("/backend start uses the selected fleet controller and reports GPU deferral", async (t) => {
  const model = nativeModel;
  const signal = new AbortController().signal;
  const startNative = t.mock.fn();
  const previous = globalThis[managedBackendKey];
  t.after(() => {
    if (previous === undefined) delete globalThis[managedBackendKey];
    else globalThis[managedBackendKey] = previous;
  });
  const controller = globalThis[managedBackendKey] = { startNative, nativeStatus: () => "API ready" };
  const f = fixture(async () => assert.fail("must not use the legacy controller"), { ctx: { model, signal },
    fetchImpl: async () => Response.json({ model: model.id, status: "ok" }) });
  await f.command("start");
  assert.deepEqual(startNative.mock.calls[0].arguments, [model, { signal }]);
  assert.deepEqual(f.notices.at(-1), { kind: "info", text: "Qwen4 · API ready" });
  controller.stopNative = t.mock.fn();
  await f.command("stop");
  assert.deepEqual(controller.stopNative.mock.calls[0].arguments, [model, { signal }]);
  assert.deepEqual(f.notices.at(-1), { kind: "info", text: "Qwen4 · Stopped" });
  controller.startNative = async () => { throw Object.assign(new Error("GPU busy"), { reason: "gpu-busy" }); };
  controller.nativeStatus = () => "GPU in use · backend offline";
  await f.command("start");
  assert.deepEqual(f.notices.at(-1), { kind: "warning", text: "Qwen4 · GPU in use · backend offline" });
});

test("bare /backend reads only the selected worker and the shared aimgr snapshot", async () => {
  const calls = [], model = nativeModel;
  const ctx = { model };
  const f = fixture(async () => assert.fail("legacy controller"), { ctx, fetchImpl: async (input, options) => {
    const url = new URL(input);
    calls.push([url.origin, url.pathname + (url.pathname === "/v1/manager/telemetry" ? url.search : ""), url.searchParams.get("model"), options.method ?? "GET", options.redirect]);
    if (url.pathname === "/health") return Response.json({ model: model.id, status: "ok" });
    if (url.pathname === "/stats") return Response.json({ model: model.id, version: "2.6.0", cards: [{ name: "AMD Radeon AI PRO R9700" }],
      uptime_s: 3712, startup_s: 21, in_flight: 3, running: 1, waiting: 2, preempted: 0, prefill_tps: 2020, decode_tps: 201.5,
      kv_tokens_used: 4096, kv_tokens_max: 1048576, kv_bytes_used: 0, kv_bytes_total: 2 ** 30,
      requests: [{ session_id: "other-chat" }] });
    return Response.json({ schema: "urn:aimgr:telemetry:v1", workers: { qwen4: { active: 99 } },
      worker_status: { qwen4: { kind: "chat", state: "ready", device: "gpu" } },
      hardware: { observed_at_ms: 999990, junction_millicelsius: 73000, edge_millicelsius: 47000,
        fan_percent: 60, vram_used_bytes: 2 ** 30, vram_total_bytes: 32 * 2 ** 30 } });
  } });
  await f.command();
  assert.deepEqual(calls, ["/health", "/stats", "/v1/manager/telemetry?detail=workers"].map(path =>
    [new URL(model.baseUrl).origin, path, path.startsWith("/v1/manager/telemetry") ? null : model.id, "GET", "error"]));
  const { text, kind } = f.notices[0];
  assert.equal(kind, "info");
  assert.deepEqual(text.split("\n"), [
    "Backend: aimgr · Online",
    "Engine: Radiance 2.6.0",
    `Model: ${model.id} · Generating`,
    "GPU: AMD Radeon AI PRO R9700",
    "Connection: http://127.0.0.1:18084 · API ready",
    "Uptime: 1h 1m 52s · startup 21.0s",
    "Requests: 1 running · 2 queued · 0 paused",
    "Throughput: prefill 2020.0 tok/s · generation 201.5 tok/s",
    "Worker KV cache: 4,096 / 1,048,576 tokens · 0.0 GiB / 1.0 GiB",
  ]);
});

test("idle status drops stale throughput and only shows nonzero rates during inference", async () => {
  const model = nativeModel;
  const stats = { model: model.id, version: "2.6.0", cards: [{ name: "AMD Radeon AI PRO R9700" }],
    uptime_s: 3390, startup_s: 21, in_flight: 0, running: 0, waiting: 0, preempted: 0, prefill_tps: 0, decode_tps: 215,
    kv_tokens_used: 189144, kv_tokens_max: 1048576, kv_bytes_used: 2040109466, kv_bytes_total: 11634188580 };
  const f = fixture(async () => assert.fail(), { ctx: { model }, fetchImpl: async input => {
    const path = new URL(input).pathname;
    if (path === "/health") return Response.json({ model: model.id, status: "ok" });
    if (path === "/stats") return Response.json(stats);
    return managerResponse({ qwen4: { kind: "chat", device: "gpu", state: "ready" } });
  } });
  await f.command();
  const rows = f.notices[0].text.split("\n");
  assert.deepEqual(rows.map(line => line.split(":")[0]), [
    "Backend", "Engine", "Model", "GPU", "Connection", "Uptime", "Requests", "Worker KV cache",
  ]);
  assert.equal(rows[2], `Model: ${model.id} · Loaded · Idle`);
  assert.equal(rows[5], "Uptime: 0h 56m 30s · startup 21.0s");
  assert.equal(rows[7], "Worker KV cache: 189,144 / 1,048,576 tokens · 1.9 GiB / 10.8 GiB");
  assert.doesNotMatch(f.notices[0].text, /Throughput:|GPU owner:|Selected model:/);
  stats.in_flight = 1;
  stats.decode_tps = 0;
  await f.command();
  assert.doesNotMatch(f.notices[1].text, /Throughput:/);
  stats.prefill_tps = 1200;
  await f.command();
  assert.match(f.notices[2].text, /Throughput: prefill 1200\.0 tok\/s · generation 0\.0 tok\/s/);
});

test("native status rejects unrelated stats and stale GPU readings without losing health", async () => {
  const model = nativeModel;
  const f = fixture(async () => assert.fail("legacy controller"), { ctx: { model }, fetchImpl: async input => {
    const path = new URL(input).pathname;
    if (path === "/health") return Response.json({ model: model.id, status: "ok" });
    if (path === "/stats") return Response.json({ model: "different", version: "unrelated" });
    return Response.json({ schema: "urn:aimgr:telemetry:v1", hardware: { observed_at_ms: 500000, fan_percent: 48 } });
  } });
  await f.command("status");
  assert.match(f.notices[0].text, /API ready.*model mismatch.*stale GPU sample/s);
  assert.match(f.notices[0].text, /^Engine: Radiance$/m);
  assert.doesNotMatch(f.notices[0].text, /unrelated|48%|Build:|GPU:/);
});

test("native /backend status distinguishes a stopped model from an unreachable API", async () => {
  const model = nativeModel;
  let fetchHealth = () => Response.json({ model: model.id, status: "cold" }, { status: 503 });
  const f = fixture(async () => assert.fail("must not use the legacy controller"), { ctx: { model },
    fetchImpl: async (url) => {
      if (new URL(url).pathname !== "/health") return new Response(null, { status: 404 });
      assert.equal(url.pathname, "/health");
      assert.equal(url.searchParams.get("model"), model.id);
      return fetchHealth();
    } });
  await f.command("status");
  assert.match(f.notices.at(-1).text, /Model: qwen4-35b-a3b-uncensored · Unloaded/);

  fetchHealth = () => Response.json({ error: "unavailable" }, { status: 503 });
  await f.command("status");
  assert.match(f.notices.at(-1).text, /Model: qwen4-35b-a3b-uncensored · Unknown.*API unavailable .*503/s);

  fetchHealth = () => { throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } }); };
  await f.command("status");
  assert.match(f.notices.at(-1).text, /aimgr · Unreachable.*API connection refused/s);
});

test("aimgr can be reachable with a draining worker and no model API", async () => {
  const f = fixture(async () => assert.fail("legacy controller"), { ctx: { model: nativeModel },
    fetchImpl: async input => new URL(input).pathname === "/v1/manager/telemetry"
      ? Response.json({ schema: "urn:aimgr:telemetry:v1", draining: ["qwen4"] })
      : new Response(null, { status: 503 }) });
  await f.command("status");
  assert.equal(f.notices[0].kind, "info");
  assert.match(f.notices[0].text, /aimgr · Online.*Draining.*Manager reachable/s);
  assert.doesNotMatch(f.notices[0].text, /unloaded|running|API ready|HTTP 503/);
});

const legacyModel = { provider: "qwen-r9700", api: "openai-completions", id: checkpointModel,
  baseUrl: "http://127.0.0.1:18000/v1" };
const managerResponse = worker_status => Response.json({ schema: "urn:aimgr:telemetry:v1", worker_status });

const route = "ssh (localhost:18000) → ai:sshd (192.168.50.30:22) → aimgr (localhost:18000)";
const sharedOrigin = "http://127.0.0.1:18000";
const sharedEnv = { QWEN_RADIANCE_LOCAL_PORT: "18000", QWEN_RADIANCE_CACHE_HOST: "lewis@ai", XDG_RUNTIME_DIR: "/run/user/123" };

test("the SSH server and forwarding destination are read independently from the shared master", async () => {
  const run = async (file, args) => {
    assert.equal(file, "/usr/bin/ssh");
    assert.deepEqual(args, ["-F", "/dev/null", "-S", "/run/user/123/aimgr-tunnel/ssh", "-O", "conninfo", "ai"]);
    return { stdout: "Connection information for desktop pid 456\r\n  tcp 192.168.50.51:43530 -> 192.168.50.30:22\r\n" };
  };
  const read = async file => {
    assert.equal(file, "/proc/456/cmdline");
    return ["ssh", "-NT", "-L", "127.0.0.1:18000:127.0.0.1:18000", "ai"].join("\0");
  };
  const options = { env: sharedEnv, run, read };
  assert.equal(await readTunnelRoute(sharedOrigin, options), route);
  assert.equal(await readTunnelRoute(sharedOrigin, { ...options,
    run: async () => ({ stdout: "Connection information for desktop pid 456\n  tcp [::1]:12345 -> [::1]:2222\n" }),
    read: async file => (await read(file)).replace(":18000:127.0.0.1:18000", ":18000:127.0.0.1:9000") }),
    "ssh (localhost:18000) → ai:sshd ([::1]:2222) → aimgr (localhost:9000)");
  assert.equal(await readTunnelRoute(sharedOrigin, { ...options, read: async () => "ssh" }), undefined);
  assert.equal(await readTunnelRoute(sharedOrigin, { ...options, run: async () => { throw new Error("offline"); } }), undefined);
});

test("unmanaged endpoints and VM bridges never probe the desktop SSH master", async () => {
  const calls = [];
  const run = async () => { calls.push(1); };
  for (const [origin, env] of [[sharedOrigin, {}], ["http://127.0.0.1:18084", sharedEnv],
    [sharedOrigin, { ...sharedEnv, QWEN_RADIANCE_BRIDGE_URL: "bridge" }]]) {
    assert.equal(await readTunnelRoute(origin, { env, run }), undefined);
  }
  assert.deepEqual(calls, []);
});

for (const model of [legacyModel, nativeModel]) {
  test(`/backend shows both SSH and API endpoints for ${model.provider}`, async () => {
    const f = fixture(async () => status({ state: "idle", running: true, ready: true }), {
      ctx: { model }, readRoute: async () => route,
      readLocal: async () => ({ connection: { state: "ready" }, api: { status: "verified" }, endpoint: model.baseUrl }),
      fetchImpl: async input => new URL(input).pathname === "/health"
        ? Response.json({ model: model.id, status: "ok" }) : managerResponse({}),
    });
    await f.command();
    assert.equal(f.notices[0].text.split("\n").find(line => line.startsWith("Connection:")), `Connection: ${route} · API ready`);
    assert.doesNotMatch(f.notices[0].text, /Local endpoint:/);
  });
}

for (const model of [legacyModel, nativeModel]) {
  test(`/backend and /backend status leave outer spacing to the TUI (${model.provider})`, async () => {
    const f = fixture(async () => status(), {
      ctx: { mode: "tui", model },
      fetchImpl: async input => new URL(input).pathname === "/health"
        ? Response.json({ model: model.id, status: "ok" }) : managerResponse({}),
    });
    await f.command();
    await f.command("status");
    assert.equal(f.notices.length, 2);
    assert.deepEqual(f.notices[0], f.notices[1]);
    assert.match(f.notices[0].text, /^Backend: aimgr · Online\n[\s\S]*\S$/);
  });
}

test("backend warnings and errors keep their labels without supplying blank rows", async () => {
  const f = fixture(async () => { throw new Error("unreachable"); }, {
    ctx: { mode: "tui", model: legacyModel }, fetchImpl: async () => managerResponse({}),
  });
  const g = fixture(async () => assert.fail(), {
    ctx: { mode: "tui", model: nativeModel }, fetchImpl: async () => new Response(null, { status: 503 }),
  });
  await f.command();
  await g.command();
  for (const [notice, label] of [[f.notices[0], "Error"], [g.notices[0], "Warning"]]) {
    assert.equal(notice.kind, "info");
    assert.ok(notice.text.startsWith(`${label}: Backend:`));
    assert.match(notice.text, /\S$/);
  }
});

for (const [model, name] of [[legacyModel, "Qwen3.8"], [nativeModel, "Qwen4"]]) {
  test(`${name} reports Whisper independently of the selected chat worker`, async () => {
    const f = fixture(async () => status(), { ctx: { model }, fetchImpl: async input => {
      if (new URL(input).pathname !== "/v1/manager/telemetry") return new Response(null, { status: 503 });
      return managerResponse({
        qwen38: { device: "gpu", state: "offline" }, qwen4: { device: "gpu", state: "offline" },
        whisper: { kind: "transcription", device: "gpu", state: "generating" },
        clip: { device: "cpu", state: "generating" },
      });
    } });
    await f.command("status");
    assert.deepEqual(f.notices.at(-1).text.split("\n").slice(0, 4), [
      "Backend: aimgr · Online", model === legacyModel ? "Engine: Radiance vLLM" : "Engine: Radiance",
      `Model: ${model.id} · Unloaded`, "GPU owner: Whisper · Transcribing",
    ]);
  });
}

test("Qwen3.8 probes its own model on the shared gateway", async () => {
  const urls = [];
  const local = await readBackendLocalStatus({ model: legacyModel }, {
    env: {}, readConnection: async () => undefined, telemetry: () => ({}),
    fetcher: async url => { urls.push(url); return Response.json({ data: [{ id: checkpointModel }] }); },
  });
  assert.equal(local.api.status, "verified");
  assert.deepEqual(urls, ["/v1/chat/health", "/v1/chat/models"].map(path => `http://127.0.0.1:18000${path}?model=${checkpointModel}`));
});

test("Qwen3.8 shows the fork revision only for its verified release", async () => {
  const { qwen38 } = JSON.parse(readFileSync(new URL("../launchers/radiance/client/aimgr-v1.json", import.meta.url)));
  const worker = { state: "offline", build: qwen38.launcher.split("/").at(-2), engine_version: "Radiance vLLM f295b9ef51ad" };
  const model = { ...legacyModel, baseUrl: connection.origin + "/v1" };
  const f = fixture(async () => status(), { ctx: { model }, fetchImpl: async input => {
    if (!connection.management) {
      assert.equal(new URL(input).pathname, "/v1/models");
      return Response.json({ data: [{ id: model.id }] });
    }
    return managerResponse({ qwen38: worker });
  } });
  await f.command();
  assert.deepEqual(f.notices[0].text.split("\n").slice(1, 3), [
    "Engine: Radiance 1.0.16 (vLLM 0.28.0)", "Deployment: qwen3.8-r9700 · cf8582c",
  ]);
  assert.doesNotMatch(f.notices[0].text, /^Build:|disk-preview-/m);
  if (connection.management) {
    worker.build = "different-build";
    await f.command("status");
    assert.equal(f.notices[1].text.split("\n")[1], "Engine: Radiance vLLM f295b9ef51ad");
    assert.doesNotMatch(f.notices[1].text, /Deployment:|cf8582c/);
  }
});

test("Qwen3.8 shows one model ID while retaining mismatched worker diagnostics", async () => {
  const release = { observed: { model: checkpointModel }, expected: { model: checkpointModel } };
  const f = fixture(async () => status({ state: "generating", running: true, ready: true, release }), {
    ctx: { model: legacyModel }, fetchImpl: async () => managerResponse({
      qwen38: { kind: "chat", device: "gpu", state: "generating" },
    }),
  });
  await f.command();
  assert.ok(f.notices[0].text.includes(`Model: ${checkpointModel} · Generating\nConnection:`));
  assert.equal(f.notices[0].text.split(checkpointModel).length, 2);
  assert.doesNotMatch(f.notices[0].text, /GPU owner:|Selected model:/);
  release.observed.model = "different-model";
  await f.command();
  assert.match(f.notices[1].text, /Model mismatch: worker reports different-model/);
});

test("Qwen3.8 retains the loaded idle worker, shared GPU users and legacy diagnostics", async () => {
  const f = fixture(async () => status({ state: "idle", running: true, ready: true }), {
    ctx: { model: legacyModel }, fetchImpl: async () => managerResponse({
      qwen38: { kind: "chat", device: "gpu", state: "ready" },
      clip: { kind: "vision", device: "gpu", state: "generating" },
      whisper: { kind: "transcription", device: "gpu", state: "unloaded" },
    }),
  });
  await f.command();
  assert.ok(f.notices[0].text.includes(`Model: ${legacyModel.id} · Loaded · Idle\nGPU owner: CLIP · Processing\nConnection:`));
  assert.match(f.notices[0].text, /Release: matches pinned/);
});

test("a failed chat probe preserves the live diary worker, and an inactive worker owns nothing", async () => {
  const rows = { qwen38: { state: "offline" },
    "diarise-archive": { kind: "transcription", device: "gpu", state: "generating" } };
  const f = fixture(async () => { throw new Error("control unavailable"); },
    { ctx: { model: legacyModel }, fetchImpl: async () => managerResponse(rows) });
  await f.command();
  assert.match(f.notices.at(-1).text, /GPU owner: Whisper \(diary archive\) · Transcribing/);
  delete rows["diarise-archive"];
  await f.command();
  assert.doesNotMatch(f.notices.at(-1).text, /GPU owner:|Selected model:/);
});

test("start waits for actual readiness, reporting changed host stages", async () => {
  const calls = [], reports = [
    status({ state: "starting", busy: true, operation: operation() }),
    status({ state: "starting", busy: true, running: true, operation: operation({ stage: "Waiting for backend readiness" }) }),
    status({ state: "idle", ready: true, running: true, operation: operation({ status: "complete", stage: "Backend ready" }) }),
  ];
  const f = fixture(async (action) => { calls.push(action); return reports.shift(); });
  await f.command("start");
  assert.deepEqual(calls, ["start", "status", "status"]);
  assert.equal(f.sleeps.length, 2);
  assert.match(f.notices.at(-1).text, /idle.*API ready/);
  const panels = f.widgets.filter(({ value }) => value).map(({ value }) => value.join("\n"));
  assert.ok(panels.some((value) => value.includes("Loading model")));
  assert.ok(panels.some((value) => value.includes("Waiting for backend readiness")));
  assert.ok(panels.some((value) => value.includes("Backend ready")));
  assert.ok(panels.every((value) => !value.includes("Verify pinned release")));
  assert.ok(f.widgets.filter(({ value }) => value).every(({ value }) => value.length === 1));
  assert.equal(f.notices.length, 1);
  assert.equal(f.widgets.at(-1).value, undefined);
  assert.equal(f.timers.size, 0);
});

test("stop waits for snapshot flush and clean shutdown", async () => {
  const reports = [status({ state: "stopping", busy: true, running: true,
    operation: operation({ action: "stop", stage: "Flushing snapshot tails (1/2)" }) }),
  status({ operation: operation({ action: "stop", status: "complete", stage: "Backend stopped" }) })];
  const f = fixture(async () => reports.shift());
  await f.command("stop");
  assert.equal(f.notices.at(-1).text, "Backend: stopped");
  const panels = f.widgets.filter(({ value }) => value).map(({ value }) => value.join("\n"));
  assert.ok(panels.some((value) => value.includes("Flushing snapshot tails (1/2)")));
  assert.ok(panels.every((value) => !value.includes("Wait for active requests")));
  assert.equal(f.notices.length, 1);
  assert.equal(f.timers.size, 0);
});

test("failed flush is an error, never claimed as successful shutdown", async () => {
  const reports = [status({ state: "stopping", busy: true, running: true,
    operation: operation({ action: "stop", stage: "Flushing snapshot tails (1/2)" }) }),
  status({ state: "idle", ready: true, running: true,
    operation: operation({ action: "stop", status: "failed", error: "disk full" }) })];
  const f = fixture(async () => reports.shift());
  await f.command("stop");
  assert.equal(f.notices.at(-1).kind, "error");
  assert.match(f.notices.at(-1).text, /disk full/);
  assert.ok(f.widgets.filter(({ value }) => value).every(({ value }) => !value[0].includes("Backend stopped")));
  assert.ok(f.widgets.some(({ value }) => value?.[0].includes("Flushing snapshot tails (1/2)")));
  assert.deepEqual(f.emitted.map(({ payload }) => payload),
    ["Stopping backend", "Flushing snapshot tails (1/2)", "Backend stop failed"]);
  assert.equal(f.widgets.at(-1).value, undefined);
  assert.equal(f.timers.size, 0);
});

test("reject arbitrary arguments before transport and unknown responses", async () => {
  const f = fixture(async () => { assert.fail("must not execute"); });
  for (const arg of ["restart", "start extra", "stop; echo unsafe"]) await f.command(arg);
  assert.equal(f.notices.length, 3);
  assert.throws(() => validateBackendReport({ ...status(), schema: "other" }));
  assert.throws(() => validateBackendReport(status({ operation: { action: "start" } })));
  assert.throws(() => validateBackendReport(status({ active_requests: -1 })));
});

test("unreachable host remains an error, not a stopped status", async () => {
  const f = fixture(async () => { throw new Error("SSH unavailable"); });
  await f.command();
  assert.match(f.notices.at(-1).text, /SSH unavailable/);
  assert.equal(f.notices.at(-1).kind, "error");
  assert.equal(f.widgets.at(-1).value, undefined);
  assert.equal(f.timers.size, 0);
});

test("start shows the generic phase and a confirmed failure from the first controller response", async () => {
  const f = fixture(async () => status({
    operation: operation({ status: "failed", stage: "Operation failed", error: "model unavailable" }),
  }));
  await f.command("start");
  assert.deepEqual(f.emitted.map(({ payload }) => payload), ["Starting backend", "Backend start failed"]);
  assert.equal(f.notices.at(-1).kind, "error");
  assert.match(f.notices.at(-1).text, /model unavailable/);
});

test("elapsed redraws every 100 ms without another controller query", async () => {
  let resolve, clock = 0;
  const calls = [];
  const f = fixture((action) => { calls.push(action); return new Promise((value) => { resolve = value; }); }, { now: () => clock });
  const command = f.command("start");
  assert.deepEqual([...f.timers.values()].map(({ ms }) => ms), [100]);
  clock = 300;
  f.tick();
  assert.match(f.widgets.at(-1).value[0], /0\.3s total/);
  assert.deepEqual(calls, ["start"]);
  resolve(status({ ready: true, running: true, state: "idle" }));
  await command;
  assert.equal(f.timers.size, 0);
  assert.ok(f.widgets.every(({ key }) => key === BACKEND_PROGRESS_KEY));
});

test("one progress line follows observed start stages and resets only the stage timer", async () => {
  const reports = [
    status({ busy: true, state: "starting", operation: operation({ stage: "Verifying pinned release" }) }),
    status({ busy: true, state: "starting", operation: operation({ stage: "Loading model and preparing GPU" }) }),
    status({ busy: true, running: true, state: "starting", operation: operation({ stage: "Waiting for backend readiness" }) }),
    status({ running: true, ready: true, state: "idle", operation: operation({ status: "complete", stage: "Backend ready" }) }),
  ];
  let clock = 0;
  const f = fixture(async () => reports.shift(), { now: () => clock, onSleep: () => { clock += 1000; } });
  await f.command("start");
  const panels = f.widgets.filter(({ value }) => value);
  assert.ok(panels.every(({ value }) => value.length === 1));
  const lines = panels.map(({ value }) => value[0]);
  assert.ok(lines.some((value) => value.includes("Verifying pinned release · 0.0s in stage · 0.0s total")));
  assert.ok(lines.some((value) => value.includes("Loading model and preparing GPU · 0.0s in stage · 1.0s total")));
  assert.ok(lines.some((value) => value.includes("Waiting for backend readiness · 0.0s in stage · 2.0s total")));
  assert.ok(lines.every((value) => !value.includes("compile") && !value.includes("warmup")));
  assert.equal(f.notices.length, 1);
  assert.deepEqual(f.sleeps, [1000, 1000, 1000]);
  assert.deepEqual(f.emitted, ["Starting backend", "Verifying pinned release", "Loading model and preparing GPU", "Waiting for backend readiness", undefined]
    .map((payload) => ({ event: BACKEND_OPERATION_EVENT, payload })));
});

test("repeated reports keep the current stage timer and normalize host line breaks", async () => {
  const stage = "Loading model\nand preparing GPU";
  const reports = [
    status({ busy: true, operation: operation({ stage }) }),
    status({ busy: true, operation: operation({ stage }) }),
    status({ running: true, ready: true, state: "idle", operation: operation({ status: "complete", stage: "Backend ready" }) }),
  ];
  let clock = 0;
  const f = fixture(async () => reports.shift(), { now: () => clock, onSleep: () => { clock += 1000; } });
  await f.command("start");
  const lines = f.widgets.filter(({ value }) => value).map(({ value }) => value[0]);
  assert.ok(lines.every((line) => !line.includes("\n")));
  assert.ok(lines.some((line) => line.includes("Loading model and preparing GPU · 1.0s in stage · 1.0s total")));
});

test("a changed operation clears the panel and does not observe a replacement's progress", async () => {
  const reports = [status({ busy: true, state: "starting", operation: operation() }),
    status({ busy: true, state: "starting", operation: operation({ id: "b".repeat(32), stage: "Replacement" }) })];
  const f = fixture(async () => reports.shift());
  await f.command("start");
  assert.match(f.notices.at(-1).text, /operation changed/);
  assert.ok(f.widgets.filter(({ value }) => value).every(({ value }) => !value.join("\n").includes("Replacement")));
  assert.equal(f.widgets.at(-1).value, undefined);
  assert.equal(f.timers.size, 0);
});

test("monitor timeout clears its local timer but reports that the host operation may continue", async () => {
  let clock = 0;
  const calls = [];
  const f = fixture(async (action) => { calls.push(action); return status({ busy: true, state: "starting", operation: operation() }); }, {
    now: () => clock, onSleep: () => { clock += 16 * 60_000; },
  });
  await f.command("start");
  assert.match(f.notices.at(-1).text, /still pending on the host/);
  assert.deepEqual(calls, ["start", "status"]);
  assert.equal(f.widgets.at(-1).value, undefined);
  assert.equal(f.timers.size, 0);
});

for (const event of ["session_switch", "session_tree", "session_shutdown"]) {
  test(`${event} clears waiting progress and suppresses stale replies`, async () => {
    let resolve;
    const f = fixture(() => new Promise((value) => { resolve = value; }));
    const command = f.command("start");
    f.event(event);
    assert.equal(f.widgets.at(-1).value, undefined);
    assert.equal(f.timers.size, 0);
    const length = f.widgets.length;
    resolve(status({ busy: true, operation: operation() }));
    await command;
    f.tick();
    assert.equal(f.widgets.length, length);
    assert.equal(f.notices.length, 0);
    assert.deepEqual(f.sleeps, []);
  });
}

test("an aborted monitor clears progress without cancelling or repeating the host operation", async () => {
  const signal = new AbortController();
  let resolve;
  const calls = [];
  const f = fixture((action) => { calls.push(action); return new Promise((value) => { resolve = value; }); }, { ctx: { signal: signal.signal } });
  const command = f.command("stop");
  signal.abort();
  assert.equal(f.widgets.at(-1).value, undefined);
  assert.equal(f.timers.size, 0);
  resolve(status({ busy: true, operation: operation({ action: "stop" }) }));
  await command;
  assert.deepEqual(calls, ["stop"]);
  assert.deepEqual(f.sleeps, []);
  assert.deepEqual(f.notices, []);
});

test("session switch during the poll delay prevents the next controller request", async () => {
  const calls = [];
  let f;
  f = fixture(async (action) => { calls.push(action); return status({ busy: true, operation: operation() }); }, {
    onSleep: () => f.event("session_switch"),
  });
  await f.command("start");
  assert.deepEqual(calls, ["start"]);
  assert.equal(f.widgets.at(-1).value, undefined);
  assert.equal(f.timers.size, 0);
});

test("headless command contexts do not allocate a redraw timer", async () => {
  const notices = [];
  const f = fixture(async () => status(), { ctx: { ui: { notify: (text) => notices.push(text) } } });
  await f.command("status");
  assert.equal(f.widgets.length, 0);
  assert.equal(f.timers.size, 0);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /^Backend: stopped \(confirmed stopped\)/);
});

test("status during a start keeps the start panel and mutation lock", async () => {
  let resolveStart;
  const f = fixture((action) => action === "start" ? new Promise((value) => { resolveStart = value; }) : status());
  const command = f.command("start");
  const length = f.widgets.length;
  await f.command("status");
  assert.equal(f.widgets.length, length);
  await f.command("stop");
  assert.match(f.notices.at(-1).text, /already pending/);
  resolveStart(status({ running: true, ready: true, state: "idle" }));
  await command;
  assert.equal(f.timers.size, 0);
});

test("VM uses only the fixed bridge operation, without a Python helper or SSH", async (t) => {
  const original = process.env.QWEN_RADIANCE_BRIDGE_URL;
  const fetcher = globalThis.fetch;
  process.env.QWEN_RADIANCE_BRIDGE_URL = "http://127.0.0.1:18080/qwen-radiance/control";
  t.after(() => {
    if (original === undefined) delete process.env.QWEN_RADIANCE_BRIDGE_URL;
    else process.env.QWEN_RADIANCE_BRIDGE_URL = original;
    globalThis.fetch = fetcher;
  });
  const sent = [];
  globalThis.fetch = async (url, options) => {
    sent.push({ url, value: JSON.parse(options.body) });
    return new Response(JSON.stringify(status()), { status: 200 });
  };
  assert.equal((await backendCommand("status")).state, "stopped");
  assert.deepEqual(sent[0].value, { operation: "backend", action: "status" });
});

test("status exposes last failure and respects a foreign container", () => {
  assert.match(backendStatusText(status({ operation: operation({ status: "failed", error: "source mismatch" }) })), /Last start failed: source mismatch/);
  assert.match(backendStatusText(status({ state: "unavailable", pinned: false })), /differs from the pinned release/);
});

test("backend lists concurrent GPU batches with their own memory usage", async () => {
  const f = fixture(async () => status(), { ctx: { model: nativeModel }, fetchImpl: async input => {
    if (new URL(input).pathname !== "/v1/manager/telemetry") return new Response(null, { status: 503 });
    return managerResponse({
      qwen4: { device: "gpu", state: "suspended" },
      whisper: { kind: "transcription", device: "gpu", state: "ready", executing_gpu: true, resident_gpu_bytes: 9 * 2 ** 30 },
      clip: { device: "gpu", state: "ready", executing_gpu: true, resident_gpu_bytes: 2 ** 30 },
    });
  } });
  await f.command("status");
  assert.match(f.notices.at(-1).text, /GPU workers: Whisper · Transcribing · 9.00 GiB \/ CLIP · Processing · 1.00 GiB/);
});

test("engine and deployment stay separate across native and future workers", () => {
  const row = { engine_version: "radiance-2.10.1", build: "radiance-2.10.1-f6ff5241ecff35e5" };
  assert.deepEqual(workerIdentity("qwen4", row, "2.10.1"), {
    engine: "Radiance 2.10.1", deployment: "qwen4-r9700 · 836f56c",
  });
  assert.deepEqual(workerIdentity("qwen4", row, "3.0.0"), { engine: "Radiance 3.0.0" });
  assert.deepEqual(workerIdentity("another", {
    build: "new", engine_version: "Other 1", deployment: "experiment", deployment_revision: "b".repeat(40),
  }), { engine: "Other 1", deployment: "experiment · bbbbbbb" });
});

const museModel = { provider: "glimmer-r9700", id: "muse-glimmer-1.5-30b-abliterated",
  api: "openai-completions", baseUrl: "http://127.0.0.1:18000/v1" };

test("Muse shows its engine between backend and model on desktop and relay", async () => {
  let calls = 0;
  const model = { ...museModel, baseUrl: connection.origin + "/v1" };
  let version = "llama.cpp";
  let build = "6e57182938fdf4a0a201d12efadef3534b8bed4d";
  const f = fixture(async () => { calls++; return status(); }, { ctx: { model },
    fetchImpl: async input => {
      if (!connection.management) {
        assert.equal(new URL(input).pathname, "/v1/models");
        return Response.json({ data: [{ id: model.id }] });
      }
      assert.equal(new URL(input).pathname, "/v1/manager/telemetry");
      return managerResponse({ glimmer: { device: "gpu", state: "ready", engine_version: version, build, model_revision: "a".repeat(40) },
        qwen4: { state: "offline", engine_version: "Radiance" } });
    } });
  await f.command();
  assert.deepEqual(f.notices[0].text.split("\n").slice(0, 4), [
    "Backend: aimgr · Online", "Engine: llama.cpp · 6e571829",
    "Deployment: muse-glimmer-1.5-r9700 · 25cac40", `Model: ${model.id} · Loaded`,
  ]);
  assert.doesNotMatch(f.notices[0].text, /Idle|Qwen|Radiance|Warning/);
  if (connection.management) {
    build = "12345678" + "b".repeat(32);
    await f.command();
    assert.equal(f.notices.at(-1).text.split("\n")[1], "Engine: llama.cpp · 12345678");
    assert.doesNotMatch(f.notices.at(-1).text, /Deployment:|25cac40/);
    version = "llama.cpp b1234";
    await f.command();
    assert.equal(f.notices.at(-1).text.split("\n")[1], "Engine: llama.cpp b1234");
  }
  for (const action of ["start", "stop"]) {
    await f.command(action);
    assert.match(f.notices.at(-1).text, /unavailable for Muse Glimmer/);
  }
  assert.equal(calls, 0);
});

if (!connection.management) test("Relay standard chat status uses only its restricted model list", async () => {
  const calls = [];
  const model = { ...legacyModel, provider: "qwen-r9700", baseUrl: "http://127.0.0.1:18080/v1" };
  const f = fixture(async () => assert.fail(), { ctx: { model }, fetchImpl: async url => {
    calls.push(String(url));
    return Response.json({ data: [{ id: museModel.id }] });
  } });
  await f.command();
  assert.deepEqual(calls, ["http://127.0.0.1:18080/v1/models"]);
  assert.equal(f.notices[0].kind, "info");
  assert.match(f.notices[0].text, /Inactive.*GPU owner: Muse Glimmer 1.5 · Loaded.*Fixture relay/s);
  assert.doesNotMatch(f.notices[0].text, /Idle|Unreachable|not ready|HTTP/);
});

test("an offline worker with an online manager is routine, failed loads are errors", async () => {
  let worker = "offline";
  const f = fixture(async () => assert.fail(), { ctx: { model: nativeModel }, fetchImpl: async url =>
    new URL(url).pathname === "/v1/manager/telemetry" ? managerResponse({
      qwen4: { device: "gpu", state: worker }, glimmer: { device: "gpu", state: "ready", kind: "chat" },
    }) : new Response(null, { status: 503 }) });
  await f.command();
  assert.equal(f.notices[0].kind, "info");
  assert.match(f.notices[0].text, /Unloaded.*GPU owner: Muse Glimmer 1.5.*Manager reachable/s);
  assert.doesNotMatch(f.notices[0].text, /503|offline|unreachable|Idle/i);
  worker = "failed";
  await f.command();
  assert.equal(f.notices[1].kind, "error");
  assert.match(f.notices[1].text, /Failed/);
});

test("a working model API alone does not imply aimgr is unreachable", async () => {
  const f = fixture(async () => assert.fail(), { ctx: { model: nativeModel }, fetchImpl: async input => {
    if (new URL(input).pathname === "/health") return Response.json({ model: nativeModel.id, status: "ok" });
    return new Response(null, { status: 403 });
  } });
  await f.command();
  assert.match(f.notices[0].text, /API reachable.*API ready/s);
  assert.doesNotMatch(f.notices[0].text, /Unreachable|Idle/);
});
