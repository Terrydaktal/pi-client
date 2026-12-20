import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import installModelSwitch from "../integrations/pi/qwen-model-switch.mjs";
import { registerPiBackend } from "../integrations/pi/pi-backends.mjs";
import { managedBackend, observeBackendGpuSample } from "../integrations/pi/qwen-radiance-connection.mjs";

const qwen38 = { provider: "qwen-r9700", id: "qwen3.8", api: "openai-completions" };
const qwen4 = { provider: "qwen4-r9700", id: "qwen4-35b-a3b-uncensored", api: "openai-completions", baseUrl: "http://127.0.0.1:18084/v1" };

function fixture(overrides = {}) {
  const handlers = new Map();
  const calls = [];
  const ctx = { mode: "tui", ui: {
    setStatus: (key, value) => calls.push([key, value]),
    notify: (message, level) => calls.push([level, message]),
  } };
  installModelSwitch({ registerCommand: (name, cmd) => handlers.set(name, cmd.handler), on: (event, handler) => handlers.set(event, handler) }, {
    launcher: "/mock/launcher", helper: "/mock/helper", restarting: true, restoring: false, handoff: {},
    connect: () => {
      calls.push("open Qwen4");
      let close;
      const closed = new Promise((resolve) => { close = resolve; });
      return { ready: Promise.resolve(), closed, release: async () => { calls.push("close Qwen4"); close(); } };
    },
    checkLoaded: async () => {}, healthy: async () => true,
    readyQwen38: async (_model, budget) => { if (budget === 0) throw new Error("offline"); calls.push("Qwen3.8 ready"); },
    startQwen38: async () => calls.push("start Qwen3.8"),
    ...overrides,
  });
  return { calls, load: model => handlers.get("load")("", { ...ctx, model }),
    select: (model, previousModel) => handlers.get("model_select")({ model, previousModel }, ctx),
    startup: (model, reason = "startup") => handlers.get("session_start")({ reason }, { ...ctx, model }),
    shutdown: (reason = "quit") => handlers.get("session_shutdown")({ reason }),
    backend: managedBackend(),
  };
}

function deferredLease() {
  const ready = Promise.withResolvers();
  const closed = Promise.withResolvers();
  return { ...ready, ready: ready.promise, closed: closed.promise, release: async () => closed.resolve(0) };
}

test("explicit native start retries an attach-only launch under the GPU admission guard", async (t) => {
  const attempts = [];
  const attach = deferredLease();
  const busy = Object.assign(new Error("GPU memory in use"), { reason: "gpu-busy" });
  const pi = fixture({ background: true, reuseExisting: true, connect(_launcher, attachOnly, startIfIdle) {
    attempts.push({ attachOnly, startIfIdle });
    if (attachOnly) return attach;
    const lease = deferredLease();
    if (attempts.length === 2) lease.reject(busy);
    else lease.resolve();
    return lease;
  } });
  t.after(pi.shutdown);
  t.after(() => observeBackendGpuSample(undefined));
  await pi.startup(qwen4);
  await delay(0);
  const start = pi.backend.startNative(qwen4);
  attach.reject(new Error("backend offline"));
  await assert.rejects(start, busy);
  observeBackendGpuSample({ observed_at_ms: Date.now(), vram_used_bytes: 5 * 1024 ** 3, utilization_percent: 0 });
  assert.equal(pi.backend.nativeStatus(qwen4), "Startup deferred · GPU in use");
  observeBackendGpuSample({ observed_at_ms: Date.now(), vram_used_bytes: 1024 ** 2, utilization_percent: 0 });
  assert.equal(pi.backend.nativeStatus(qwen4), "Startup deferred · GPU was busy");
  assert.equal(pi.backend.nativeStatus(qwen4, { apiAvailable: true }), undefined);
  await pi.backend.startNative(qwen4);
  assert.equal(pi.backend.nativeStatus(qwen4), undefined);
  assert.deepEqual(attempts, [
    { attachOnly: true, startIfIdle: false },
    { attachOnly: false, startIfIdle: true },
    { attachOnly: false, startIfIdle: true },
  ]);
});

test("interactive Qwen4 opens immediately and a prompt joins the idle startup lease", async () => {
  const lease = deferredLease();
  const attempts = [];
  const pi = fixture({ background: true, connect(_launcher, attachOnly, startIfIdle) {
    attempts.push({ attachOnly, startIfIdle });
    return lease;
  } });
  try {
    await pi.startup(qwen4);
    await delay(0);
    assert.deepEqual(attempts, [{ attachOnly: false, startIfIdle: true }]);
    const prompt = pi.backend.preparePrompt(qwen4, new AbortController().signal);
    assert.equal(pi.backend.nativeStatus(), "Starting backend");
    lease.resolve();
    await prompt;
    assert.equal(attempts.length, 1);
    assert.equal(pi.backend.nativeStatus(), undefined);
    await pi.backend.requireNative(qwen4);
  } finally { await pi.shutdown(); }
});

test("Escape cancels a pending Qwen4 prompt before busy startup can trigger handover", async () => {
  const lease = deferredLease();
  const attempts = [];
  const pi = fixture({ background: true, connect(launcher, attachOnly, startIfIdle) {
    attempts.push([launcher, attachOnly, startIfIdle]);
    return lease;
  } });
  try {
    await pi.startup(qwen4);
    const cancel = new AbortController();
    const prompt = pi.backend.preparePrompt(qwen4, cancel.signal);
    cancel.abort();
    await assert.rejects(prompt, { name: "AbortError" });
    lease.reject(Object.assign(new Error("busy"), { reason: "qwen38-active" }));
    await delay(0);
    assert.equal(attempts.length, 1);
    assert.match(pi.backend.nativeStatus(), /^Another model is active/);
    assert.equal(pi.backend.nativeStatus(qwen4, { apiAvailable: true }), undefined);
  } finally { await pi.shutdown(); }
});

test("a refused startup cannot become a handover until /load", async t => {
  const attempts = [];
  const busy = Object.assign(new Error("Qwen3.8 owns the GPU"), { reason: "qwen38-active" });
  const pi = fixture({ background: true, startupIfIdle: true, connect(_launcher, attachOnly, startIfIdle) {
    attempts.push([attachOnly, startIfIdle]);
    const lease = deferredLease();
    if (startIfIdle || attachOnly) lease.reject(busy);
    else lease.resolve();
    return lease;
  } });
  t.after(pi.shutdown);
  await pi.startup(qwen4);
  await delay(0);
  await pi.select(qwen4, qwen4);
  assert.deepEqual(attempts, [[false, true]]);
  await assert.rejects(pi.backend.preparePrompt(qwen4, new AbortController().signal), busy);
  assert.deepEqual(attempts.at(-1), [true, false]);
  assert.match(pi.backend.nativeStatus(), /use \/load/);
  await pi.load(qwen4);
  assert.deepEqual(attempts.at(-1), [false, false]);
});

test("an automatic Qwen3.8 choice cannot hand over after GPU ownership changes", async (t) => {
  const pi = fixture({ newSessionAuto: true, background: true, requireQwen38: async () => {
    throw Object.assign(new Error("busy"), { reason: "other_model_active" });
  } });
  t.after(pi.shutdown);
  await pi.startup(qwen38, "new");
  await assert.rejects(pi.backend.preparePrompt(qwen38, new AbortController().signal), /busy/);
  assert.deepEqual(pi.calls, []);
});

test("new chat validates residency against the local models and retains explicit launch pins", async () => {
  const nativeProfile = { provider: qwen4.provider, modelId: qwen4.id };
  const runtime = { getModel: (provider, id) => [qwen38, qwen4].find((m) => m.provider === provider && m.id === id) };
  let report, probes = 0;
  const options = { available: { qwen4: nativeProfile }, legacyModel: `${qwen38.provider}/${qwen38.id}`,
    probeResident: async () => { probes++; if (report instanceof Error) throw report; return report; } };
  const pinned = fixture({ ...options, newSessionAuto: false });
  assert.equal(await pinned.backend.newSessionModel(runtime), undefined);
  assert.equal(probes, 0);
  await pinned.shutdown();
  const pi = fixture({ ...options, newSessionAuto: true });
  try {
    for (report of [new Error("timeout"), { backend: "unrecognized" }, { backend: "qwen4", model: { modelId: "unexpected" } }]) {
      assert.equal(await pi.backend.newSessionModel(runtime), qwen4);
    }
    assert.equal(probes, 3);
  } finally { await pi.shutdown(); }
});

for (const reuseExisting of [false, true]) {
  test(`Qwen3.8 prompts never start workers (reuseExisting=${reuseExisting})`, async t => {
    const pi = fixture({ background: true, reuseExisting, requireQwen38: async () => {
      throw Object.assign(new Error("busy"), { reason: "other_model_active" });
    } });
    t.after(pi.shutdown);
    await assert.rejects(pi.backend.preparePrompt(qwen38, new AbortController().signal), /busy/);
    assert.deepEqual(pi.calls, []);
  });
}

test("selection leaves the GPU alone until /load authenticates the requested worker", async t => {
  const pi = fixture();
  t.after(pi.shutdown);
  await pi.select(qwen4, qwen38);
  await pi.select(qwen4, qwen4);
  assert.deepEqual(pi.calls, []);
  await pi.load(qwen4);
  await pi.select(qwen38, qwen4);
  assert.deepEqual(pi.calls.filter(call => typeof call === "string"), ["open Qwen4", "close Qwen4"]);
  await pi.load(qwen38);
  assert.deepEqual(pi.calls.filter(call => typeof call === "string"),
    ["open Qwen4", "close Qwen4", "start Qwen3.8", "Qwen3.8 ready"]);
});

for (const [action, expected] of [["quit", "keep-backend\n"], ["model switch", "keep-backend\n"]]) {
  test(`a ready native connector receives the correct release on ${action}`, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "pi-model-release-"));
    const launcher = join(directory, "connector.mjs");
    const receipt = join(directory, "release.txt");
    t.after(() => rm(directory, { recursive: true, force: true }));
    await writeFile(launcher, `#!${process.execPath}
import { writeFileSync } from "node:fs";
process.stdout.write("COHERENCE_QWEN4_CONNECTION_READY\\n");
process.stdin.setEncoding("utf8");
let input = "";
for await (const chunk of process.stdin) input += chunk;
writeFileSync(${JSON.stringify(receipt)}, input);
`, { mode: 0o700 });
    const pi = fixture({ launcher, background: false, reuseExisting: false, connect: undefined, requestQwen38() {} });

    await pi.startup(qwen4);
    if (action === "quit") await pi.shutdown();
    else {
      const error = await pi.select(qwen38, qwen4);
      await pi.shutdown();
      assert.equal(error, undefined);
    }
    assert.equal(await readFile(receipt, "utf8"), expected);
  });
}

async function nativeConnectionServer(t, handleConnection) {
  const directory = await mkdtemp(join(tmpdir(), "pi-model-socket-"));
  const path = join(directory, "native.sock");
  const clients = new Set();
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    clients.add(socket);
    socket.once("close", () => clients.delete(socket));
    handleConnection(socket);
  });
  t.after(async () => {
    for (const socket of clients) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  server.listen(path);
  await once(server, "listening");
  return path;
}

for (const [action, reuseExisting, expected] of [["quit", false, "keep-backend\n"], ["model switch", true, "keep-backend\n"]]) {
  test(`the supervisor socket holds a native lease until ${action}`, { timeout: 5_000 }, async (t) => {
    const receipt = Promise.withResolvers();
    const connectionSocket = await nativeConnectionServer(t, (socket) => {
      let input = "";
      let notified = false;
      socket.setEncoding("utf8").on("data", (chunk) => {
        input += chunk;
        if (notified || !input.includes("\n")) return;
        notified = true;
        socket.write("COHERENCE_QWEN4_CONNECTION_STATE {\"state\":\"starting\",\"reason\":\"waiting-for-api\"}\n");
        socket.write("COHERENCE_QWEN4_CONNECTION_READY\n");
      });
      socket.once("end", () => receipt.resolve({ socket, input }));
    });
    const pi = fixture({ launcher: null, connect: undefined, connectionSocket, reuseExisting,
      background: false, startupFromResident: true, requestQwen38() {} });
    await pi.startup(qwen4);
    await pi.backend.requireNative(qwen4);

    let finished = false;
    const release = (action === "quit" ? pi.shutdown() : pi.select(qwen38, qwen4)).then((result) => {
      finished = true;
      return result;
    });
    const { socket, input } = await receipt.promise;
    const [request, ...commands] = input.split("\n");
    assert.deepEqual(JSON.parse(request), { backend: "qwen4", reuseExisting, startIfIdle: !reuseExisting });
    assert.equal(commands.join("\n"), expected);
    assert.equal(finished, false);
    socket.end("COHERENCE_QWEN4_CONNECTION_STATE {\"state\":\"exit\",\"code\":0}\n");
    assert.equal(await release, undefined);
    if (action === "model switch") await pi.shutdown();
  });
}

for (const [terminal, busy, expected] of [
  [undefined, true, { message: /connection exited \(75\)/, reason: "qwen38-active" }],
  [{ code: 75, detail: "GPU memory in use", reason: "gpu-busy" }, false, { message: "GPU memory in use", reason: "gpu-busy" }],
  [{ code: 1, detail: "GPU probe failed" }, true, { message: "GPU probe failed", reason: undefined }],
]) {
  test(`the supervisor socket reports ${terminal ? `exit code ${terminal.code}` : "busy status on EOF"}`,
    { timeout: 5_000 }, async (t) => {
      const connectionSocket = await nativeConnectionServer(t, (socket) => {
        socket.once("data", () => {
          if (busy) socket.write("COHERENCE_QWEN4_CONNECTION_STATE {\"state\":\"busy\",\"reason\":\"qwen38-active\"}\n");
          socket.end(terminal && `COHERENCE_QWEN4_CONNECTION_STATE ${JSON.stringify({ state: "exit", ...terminal })}\n`);
        });
      });
      const pi = fixture({ connect: undefined, connectionSocket });
      t.after(pi.shutdown);
      await assert.rejects(pi.backend.startNative(qwen4), expected);
    });
}

test("a missing supervisor socket reports a transport error", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-model-socket-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const connectionSocket = join(directory, "native.sock");
  const pi = fixture({ connect: undefined, connectionSocket });
  t.after(pi.shutdown);
  await assert.rejects(pi.backend.startNative(qwen4), { code: "ENOENT", syscall: "connect" });
});

test("quit releases an in-progress connection even when readiness arrives during shutdown", async () => {
  const lease = deferredLease();
  const connecting = Promise.withResolvers();
  const releases = [];
  const pi = fixture({ background: false, reuseExisting: false, connect() {
    connecting.resolve();
    return { ...lease, async release(options) {
      releases.push(options);
      await lease.release();
    } };
  } });
  const startup = pi.startup(qwen4);
  await connecting.promise;

  const shutdown = pi.shutdown();
  lease.resolve();
  await Promise.all([startup, shutdown]);

  assert.ok(releases.length > 0);
  assert.ok(releases.every((options) => !options?.keepBackend));
});

test("a third managed service can switch through the same readiness and handover path", async (t) => {
  const third = { ...qwen4, provider: "test-r9700", id: "test-model", baseUrl: "http://127.0.0.1:18085/v1" };
  t.after(registerPiBackend({
    provider: third.provider, api: third.api, baseUrl: third.baseUrl,
    capabilities: (model) => model.id === third.id ? {
      managedBackend: "test-model", managedConnection: "systemd-fleet", managedLabel: "Test model",
    } : undefined,
  }));
  const first = deferredLease();
  const second = deferredLease();
  const connections = [];
  let closeFirst = 0;
  const pi = fixture({
    background: true,
    connect(_launcher, _attachOnly, _startIfIdle, _status, model) {
      connections.push(model.id);
      return model === third ? second : { ...first, release: async () => { closeFirst++; await first.release(); } };
    },
  });
  t.after(pi.shutdown);
  first.resolve();
  await pi.load(qwen4);
  const switching = pi.load(third);
  assert.deepEqual(connections, [qwen4.id, third.id]);
  assert.equal(closeFirst, 0);
  await pi.backend.requireNative(qwen4);
  await assert.rejects(pi.backend.requireNative(third), /unavailable/);
  second.resolve();
  assert.equal(await switching, undefined);
  assert.equal(closeFirst, 1);
  await pi.backend.requireNative(third);
});

test("an authenticated fleet connection still blocks a cold model", async (t) => {
  let healthModel = qwen4.id;
  let healthStatus = "cold";
  let contextWindow = 1_048_576;
  t.mock.method(globalThis, "fetch", async (ref) => {
    const url = new URL(ref);
    if (url.pathname === "/v1/models") return Response.json({ data: [{ id: qwen4.id, max_model_len: contextWindow }] });
    assert.equal(url.pathname, "/health");
    if (!url.searchParams.has("model")) return new Response("", { status: 503 });
    assert.equal(url.searchParams.get("model"), qwen4.id);
    return Response.json({ model: healthModel, status: healthStatus }, { status: 503 });
  });
  const pi = fixture({ healthy: undefined, background: true });
  t.after(pi.shutdown);
  await pi.load(qwen4);
  await assert.rejects(pi.backend.requireNative(qwen4), /Run \/load/);
  contextWindow = 8_192;
  await assert.rejects(pi.backend.requireNative(qwen4), /unavailable/);
  contextWindow = 1_048_576;
  healthModel = "another-model";
  await assert.rejects(pi.backend.requireNative(qwen4), /unavailable/);
  healthModel = qwen4.id;
  healthStatus = "failed";
  await assert.rejects(pi.backend.requireNative(qwen4), /unavailable/);
});

test("a cold API cannot be woken by either model selection or sending", async t => {
  const pi = fixture({ healthy: async () => "cold", startupIfIdle: true });
  t.after(pi.shutdown);
  await pi.startup(qwen4);
  await assert.rejects(pi.backend.requireNative(qwen4), /Run \/load/);
  await pi.select(qwen4, qwen4);
  await assert.rejects(pi.backend.requireNative(qwen4), /Run \/load/);
});

test("a refused /load reports the error and leaves selection independent", async t => {
  const pi = fixture({ startQwen38: async () => { throw new Error("Qwen4 has an active request"); } });
  t.after(pi.shutdown);
  await pi.select(qwen38, qwen4);
  assert.deepEqual(pi.calls, []);
  await pi.load(qwen38);
  assert.ok(pi.calls.some(([level, text]) => level === "error" && text.includes("Qwen4 has an active request")));
});

test("a failed Qwen4 load reports the startup failure", async t => {
  const pi = fixture({ connect: () => ({ ready: Promise.reject(new Error("listener in use")), closed: Promise.resolve(1), release: async () => {} }) });
  t.after(pi.shutdown);
  await pi.load(qwen4);
  assert.ok(pi.calls.some(([level, text]) => level === "error" && text.includes("listener in use")));
});

for (const reason of ["startup", "resume", "reload", "fork"]) {
  for (const background of [true, false]) {
    test(`${reason} only attaches to a saved worker (background=${background})`, async (t) => {
      const attempts = [];
      const pi = fixture({ background, restoring: reason === "startup", startupBackend: "qwen4",
        connect(_launcher, attachOnly, startIfIdle) {
          attempts.push({ attachOnly, startIfIdle });
          return { ready: Promise.resolve(), closed: new Promise(() => {}), release: async () => {} };
        },
      });
      t.after(() => pi.shutdown());
      await pi.startup(qwen4, reason);
      await delay(0);
      assert.deepEqual(attempts, [{ attachOnly: true, startIfIdle: false }]);
    });
  }
}

test("a failed attachment cannot upgrade a pending prompt to a load request", async (t) => {
  const passive = deferredLease(), requested = deferredLease(), attempts = [];
  const pi = fixture({ background: true, restoring: true, connect(_launcher, attachOnly, startIfIdle) {
    attempts.push([attachOnly, startIfIdle]);
    return attachOnly ? passive : requested;
  } });
  t.after(() => pi.shutdown());
  await pi.startup(qwen4);
  await delay(0);
  assert.deepEqual(attempts, [[true, false]]);
  const prompt = pi.backend.preparePrompt(qwen4, new AbortController().signal);
  passive.reject(new Error("Offline"));
  await assert.rejects(prompt, /Offline/);
  assert.deepEqual(attempts, [[true, false]]);
});

test("resuming a different chat releases the connection without restoring an older GPU owner", async () => {
  const handoff = {}, releases = [];
  const previous = fixture({ handoff, connect: () => ({
    ready: Promise.resolve(), closed: new Promise(() => {}), release: async options => releases.push(options),
  }) });
  await previous.startup(qwen4);
  await previous.shutdown("resume");
  const next = fixture({ handoff });
  await next.startup(qwen38, "resume");
  assert.deepEqual(releases, [{ keepBackend: true }]);
  assert.deepEqual(next.calls, []);
  await next.shutdown();
});

test("a restarted Pi reacquires its Qwen4 connection without starting Qwen3.8", async () => {
  const { calls, startup, shutdown } = fixture();
  await startup(qwen38);
  await startup(qwen38, "reload");
  assert.deepEqual(calls, []);
  await startup(qwen4);
  await shutdown();
  assert.deepEqual(calls.filter((call) => typeof call === "string"), ["open Qwen4", "close Qwen4"]);
});

test("a failed Qwen4 reconnection is surfaced without starting Qwen3.8", async () => {
  const { calls, startup } = fixture({
    connect: () => ({ ready: Promise.reject(new Error("listener in use")), closed: Promise.resolve(1), release: async () => {} }),
  });
  await startup(qwen4);
  assert.deepEqual(calls.filter((call) => typeof call === "string"), []);
  assert.ok(calls.some(([level, detail]) => level === "error" && detail.includes("listener in use")));
});

test("an ordinary startup keeps the existing backend behavior", async () => {
  const { calls, startup } = fixture({ restarting: false });
  await startup(qwen4);
  assert.deepEqual(calls, []);
});

test("noninteractive startup onto a discovered Qwen4 resident cannot replace another model", async () => {
  const attempts = [];
  const lease = deferredLease();
  const pi = fixture({ startupBackend: "qwen4", startupFromResident: true, background: false,
    connect(_launcher, attachOnly, startIfIdle) {
      attempts.push([attachOnly, startIfIdle]);
      return lease;
    },
  });
  try {
    lease.reject(Object.assign(new Error("busy"), { reason: "qwen38-active" }));
    await pi.startup(qwen4);
    assert.deepEqual(attempts, [[false, true]]);
    assert.ok(pi.calls.some(([level, detail]) => level === "error" && detail.includes("busy")));
  } finally { await pi.shutdown(); }
});

test("a saved Qwen4 chat can appear offline after an attach-only startup", async () => {
  const attempts = [];
  const { calls, startup } = fixture({ restarting: false, startupBackend: "qwen4", reuseExisting: true,
    connect(launcher, reuseExisting) {
      attempts.push([launcher, reuseExisting]);
      return { ready: Promise.reject(new Error("Qwen4 is offline")), closed: Promise.resolve(1), release: async () => {} };
    },
  });
  await startup(qwen4);
  assert.deepEqual(attempts, [["/mock/launcher", true]]);
  assert.ok(calls.some(([level, detail]) => level === "error" && detail.includes("Qwen4 is offline")));
  assert.deepEqual(calls.filter((call) => typeof call === "string"), []);
});

for (const reason of ["resume", "reload"]) {
  test(`${reason} transfers the ready native lease without reopening it`, async () => {
    const handoff = {};
    const previous = fixture({ handoff });
    await previous.startup(qwen4);
    await previous.shutdown(reason);
    assert.deepEqual(previous.calls.filter((call) => typeof call === "string"), ["open Qwen4"]);

    const next = fixture({ handoff, restarting: false, reuseExisting: true });
    await next.startup(qwen4, reason);
    assert.deepEqual(next.calls.filter((call) => typeof call === "string"), []);
    assert.equal(handoff.pending, undefined);

    await next.shutdown();
    assert.deepEqual(previous.calls.filter((call) => typeof call === "string"), ["open Qwen4", "close Qwen4"]);
  });
}

test("resuming another provider releases the outgoing native lease", async () => {
  const handoff = {};
  const previous = fixture({ handoff });
  await previous.startup(qwen4);
  await previous.shutdown("resume");

  const next = fixture({ handoff, restarting: false });
  await next.startup({ provider: "other" }, "resume");

  assert.deepEqual(previous.calls.filter((call) => typeof call === "string"), ["open Qwen4", "close Qwen4"]);
  assert.deepEqual(next.calls, []);
  assert.equal(handoff.pending, undefined);
});

test("resuming without a healthy lease respects attach-only mode", async () => {
  const attempts = [];
  const next = fixture({ restarting: false, reuseExisting: true,
    connect(launcher, reuseExisting) {
      attempts.push([launcher, reuseExisting]);
      return { ready: Promise.reject(new Error("Qwen4 is offline")), closed: Promise.resolve(1), release: async () => {} };
    },
  });
  await next.startup(qwen4, "resume");
  assert.deepEqual(attempts, [["/mock/launcher", true]]);
  assert.ok(next.calls.some(([level, detail]) => level === "error" && detail.includes("Qwen4 is offline")));
});

test("an abandoned resume releases its lease after the handoff expires", async () => {
  const handoff = {};
  const previous = fixture({ handoff, handoffTimeoutMs: 10 });
  await previous.startup(qwen4);
  await previous.shutdown("resume");
  assert.ok(handoff.pending);

  await delay(25);
  await handoff.draining;

  assert.equal(handoff.pending, undefined);
  assert.deepEqual(previous.calls.filter((call) => typeof call === "string"), ["open Qwen4", "close Qwen4"]);
});

test("a stale health result cannot release the transferred lease", async () => {
  const handoff = {};
  const healthStarted = Promise.withResolvers();
  const healthResult = Promise.withResolvers();
  const previous = fixture({ handoff, healthy: () => {
    healthStarted.resolve();
    return healthResult.promise;
  } });
  await previous.startup(qwen4);
  const staleSelection = previous.load(qwen4);
  await healthStarted.promise;
  await previous.shutdown("resume");

  const next = fixture({ handoff, restarting: false });
  await next.startup(qwen4, "resume");
  healthResult.resolve(false);

  await staleSelection;
  assert.deepEqual(previous.calls.filter((call) => typeof call === "string"), ["open Qwen4"]);
  await next.shutdown();
  assert.deepEqual(previous.calls.filter((call) => typeof call === "string"), ["open Qwen4", "close Qwen4"]);
});

test("aimgr checks a parked Qwen4 with one scoped health request", async (t) => {
  const prior = process.env.QWEN_AIMGR_PORTS;
  process.env.QWEN_AIMGR_PORTS = "18084";
  t.after(() => {
    if (prior === undefined) delete process.env.QWEN_AIMGR_PORTS;
    else process.env.QWEN_AIMGR_PORTS = prior;
  });
  const paths = [];
  t.mock.method(globalThis, "fetch", async (ref) => {
    const url = new URL(ref);
    paths.push(url.pathname);
    assert.equal(url.searchParams.get("model"), qwen4.id);
    if (url.pathname === "/v1/chat/models") return Response.json({ data: [{ id: qwen4.id, max_model_len: 1_048_576 }] });
    return Response.json({ model: qwen4.id, status: "parked" }, { status: 503 });
  });
  const pi = fixture({ healthy: undefined, background: true });
  t.after(pi.shutdown);
  await pi.load(qwen4);
  await assert.rejects(pi.backend.requireNative(qwen4), /Run \/load/);
  assert.deepEqual(paths, ["/v1/chat/health", "/v1/chat/models"]);
});

test("native stop releases only after the manager accepts the unload", async () => {
  let busy = true;
  const pi = fixture({ unloadService: async (name) => {
    assert.equal(name, "qwen4");
    if (busy) throw new Error("busy");
  } });
  await pi.backend.startNative(qwen4);
  await assert.rejects(pi.backend.stopNative(qwen4), /busy/);
  assert.deepEqual(pi.calls, ["open Qwen4"]);
  busy = false;
  await pi.backend.stopNative(qwen4);
  assert.deepEqual(pi.calls, ["open Qwen4", "close Qwen4"]);
  assert.equal(pi.backend.nativeStatus(qwen4), "Backend stopped");
  await pi.shutdown();
});
