import { requireLoadedChat } from "./aimgr-status.mjs";
import { chatProfile, loadChatWorker } from "./aimgr-models.mjs";
import { connection } from "./backend-connection.mjs";
import { chatUrl } from "./qwen-api.mjs";
import { execFile, spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { managedChatFor, managedChats, piBackendFor } from "./pi-backends.mjs";
import { readCacheReusePreviewResult } from "./qwen-cache-reuse-preview.mjs";
import { managedBackendKey, recentGpuInUse, requireRadianceConnection } from "./qwen-radiance-connection.mjs";

const exec = promisify(execFile);
const connectionReady = "COHERENCE_QWEN4_CONNECTION_READY";
const connectionState = "COHERENCE_QWEN4_CONNECTION_STATE ";
const statusKey = "qwen-model-switch";
const handoffKey = Symbol.for("coherence.qwen4.connection-handoff");

const replacesSession = (reason) => reason === "new" || reason === "resume" || reason === "fork" || reason === "reload";
const keepBackend = { keepBackend: true };

function takeHandoff(handoff) {
  const pending = handoff.pending;
  if (!pending) return;
  handoff.pending = undefined;
  clearTimeout(pending.timer);
  return pending.connection;
}

function retainConnection(handoff, connection, timeoutMs, releaseOptions) {
  const pending = { connection };
  pending.timer = setTimeout(() => {
    if (handoff.pending !== pending) return;
    handoff.pending = undefined;
    handoff.draining = Promise.resolve(handoff.draining).then(() => connection.release(releaseOptions)).catch(() => {});
  }, timeoutMs);
  pending.timer.unref?.();
  handoff.pending = pending;
}

// Generic aimgr workers have no Radiance supervisor.
const backend = (model) => {
  const profile = piBackendFor(model);
  return profile?.managedConnection === "aimgr-chat" ? undefined : profile?.managedBackend;
};
const service = (model) => piBackendFor(model)?.managedConnection === "systemd-fleet";
const label = (model) => piBackendFor(model)?.managedLabel ?? model.name ?? model.id;
const otherModelActive = (error) => typeof error.reason === "string" && error.reason.endsWith("-active");

function errorText(error) {
  const detail = error?.stderr?.trim() || error?.message || String(error);
  return detail.split("\n").slice(-3).join(" · ").replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 700);
}

function connectService(launcher, reuseExisting, startIfIdle, onState, model, connectionSocket) {
  let reader, writer, peer, closed;
  let diagnostics = "", output = "", released = false, busyReason, socketExit;
  if (connectionSocket) {
    const socket = createConnection(connectionSocket);
    reader = writer = peer = socket;
    closed = new Promise((resolve) => socket.once("close", () => resolve()));
    socket.write(`${JSON.stringify({ backend: backend(model), reuseExisting, startIfIdle: !reuseExisting && startIfIdle })}\n`);
  } else {
    const args = ["--backend-profile", backend(model), "--backend-connection"];
    if (reuseExisting) args.push("--reuse-existing");
    else if (startIfIdle) args.push("--start-if-idle");
    const child = spawn(launcher, args, { stdio: ["pipe", "pipe", "pipe"] });
    reader = child.stdout;
    writer = child.stdin;
    peer = child;
    closed = new Promise((resolve) => child.once("close", resolve));
    writer.on("error", () => {}); // The launcher may exit before Pi closes its pipe.
    child.stderr.setEncoding("utf8").on("data", (data) => { diagnostics = (diagnostics + data).slice(-4096); });
  }
  const ready = new Promise((resolve, reject) => {
    peer.once("error", reject);
    reader.setEncoding("utf8").on("data", (data) => {
      const lines = (output + data).split("\n");
      output = lines.pop().slice(-4096);
      for (const line of lines) {
        if (line === connectionReady) resolve();
        if (!line.startsWith(connectionState)) continue;
        try {
          const state = JSON.parse(line.slice(connectionState.length));
          if (state.state === "busy") busyReason = state.reason;
          if (state.state === "starting") onState(state.reason);
          if (connectionSocket && state.state === "exit" && Number.isInteger(state.code)) socketExit = state;
        } catch { /* A malformed status is never readiness or permission to switch. */ }
      }
    });
    void closed.then((childCode) => {
      const code = connectionSocket ? socketExit?.code ?? (busyReason ? 75 : undefined) : childCode;
      const detail = typeof socketExit?.detail === "string" ? socketExit.detail.trim() : diagnostics.trim();
      const outcome = code ?? (connectionSocket ? "EOF" : "signal");
      reject(Object.assign(new Error(detail || `${label(model)} connection exited (${outcome})`), {
        reason: code === 75 ? socketExit?.reason ?? busyReason : undefined,
      }));
    });
  });
  return {
    ready,
    closed,
    async release(options) {
      if (!released) {
        released = true;
        if (!writer.destroyed) writer.end(options?.keepBackend ? "keep-backend\n" : undefined);
      }
      await closed;
    },
  };
}

function awaitStartup(promise, signal) {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

async function serviceHealthy(signal, model) {
  try {
    const options = () => {
      const timeout = AbortSignal.timeout(2000);
      return { signal: signal ? AbortSignal.any([signal, timeout]) : timeout, redirect: "error" };
    };
    const expectedContext = piBackendFor(model)?.contextWindow ?? model.contextWindow;
    const url = new URL(chatUrl(model.baseUrl, "health", { model: model.id }));
    const [health, models] = await Promise.all([
      fetch(url, options()), fetch(chatUrl(model.baseUrl, "models", { model: model.id }), options()),
    ]);
    const scopedHealth = health.status === 503 && url.searchParams.has("model");
    const cold = scopedHealth ? await readCacheReusePreviewResult(health, { includeErrors: true }) : undefined;
    if (!scopedHealth) await health.body?.cancel();
    if (!models.ok) {
      await models.body?.cancel();
      return false;
    }
    const data = (await readCacheReusePreviewResult(models, { maxBytes: 65536 }))?.data;
    if (!Array.isArray(data) || data.length !== 1 || data[0]?.id !== model.id ||
        !(expectedContext > 0) || data[0].max_model_len !== expectedContext ||
        (model.contextWindow !== undefined && model.contextWindow !== expectedContext)) return false;
    if (health.ok) return true;
    if (health.status !== 503) return false;
    let readiness = cold;
    if (!scopedHealth) {
      url.searchParams.set("model", model.id);
      const scoped = await fetch(url, options());
      if (scoped.status !== 503) {
        await scoped.body?.cancel();
        return scoped.ok;
      }
      readiness = await readCacheReusePreviewResult(scoped, { includeErrors: true });
    }
    if (readiness?.model === model.id && (readiness.status === "cold" || readiness.status === "parked")) return "cold";
    return false;
  } catch { return false; }
}

async function waitForQwen38(model, maxWaitMs = 30_000) {
  const until = performance.now() + maxWaitMs;
  do {
    try {
      await requireRadianceConnection(model, { maxWaitMs: 1500 });
      return;
    } catch (error) {
      if (performance.now() >= until) throw error;
    }
    await delay(300);
  } while (true);
}

export default function installModelSwitch(pi, {
  launcher = process.env.QWEN_PI_SERVICE_LAUNCHER ?? process.env.QWEN_PI_QWEN4_LAUNCHER,
  connectionSocket = process.env.QWEN_PI_NATIVE_CONNECTION_SOCKET,
  helper = process.env.QWEN_PI_MODEL_BACKEND,
  restarting = Boolean(process.env.QWEN_PI_RESTART_RESTORE),
  restoring = restarting || process.env.QWEN_PI_RESTORE_SESSION === "1",
  startupBackend = process.env.QWEN_PI_STARTUP_BACKEND,
  available = process.env.QWEN_PI_SERVICE_PROFILES && JSON.parse(process.env.QWEN_PI_SERVICE_PROFILES),
  startupFromResident = process.env.QWEN_PI_STARTUP_FROM_RESIDENT === "1",
  startupIfIdle = process.env.QWEN_PI_STARTUP_IF_IDLE === "1",
  preferredWorker = process.env.AIMGR_DEFAULT_WORKER,
  newSessionAuto = process.env.QWEN_PI_NEW_SESSION_AUTO === "1",
  legacyModel = process.env.QWEN_PI_LEGACY_MODEL,
  probeResident = async (signal) => {
    const { stdout } = await exec("/usr/bin/python3", [helper, "current", "--host",
      process.env.QWEN_RADIANCE_CACHE_HOST ?? "ai", "--timeout", "1.2"], { signal, timeout: 1500, maxBuffer: 65536 });
    return JSON.parse(stdout);
  },
  reuseExisting = process.env.QWEN_PI_REUSE_EXISTING === "1",
  background = process.env.QWEN_PI_BACKGROUND_BACKEND === "1",
  handoff,
  handoffTimeoutMs = 30_000,
  requestQwen38 = () => {
    const request = process.env.QWEN_PI_QWEN38_REQUEST;
    if (request) writeFileSync(request, "", { flag: "a", mode: 0o600 });
  },
  connect = (...args) => connectService(...args, connectionSocket),
  checkLoaded = requireLoadedChat,
  loadWorker = loadChatWorker,
  healthy = serviceHealthy,
  requireQwen38 = requireRadianceConnection,
  readyQwen38 = waitForQwen38,
  unloadService = (name, signal) => exec("/usr/bin/python3", [helper, name, "--unload", "--host",
    process.env.QWEN_RADIANCE_CACHE_HOST ?? "ai"], { signal, timeout: 180000, maxBuffer: 65536 }),
  startQwen38 = () => exec("/usr/bin/python3", [helper, "qwen38", "--host", "ai"], {
    maxBuffer: 65536,
  }),
} = {}) {
  if (connection.management && (!(connectionSocket || launcher) || !helper)) return;
  // Pi reloads extension modules when the session changes. The connector belongs to the process.
  handoff ??= globalThis[handoffKey] ??= {};
  let current;
  let connecting;
  let shuttingDown = false;
  let starting, stopping = false;
  let status;
  let pendingPrompt;
  let automaticModel = startupIfIdle;
  let shutdownRelease;

  const supportsService = (model) => service(model) && (!available || Object.hasOwn(available, backend(model)));

  async function readResident(signal) {
    try { return await probeResident(signal); }
    catch { signal?.throwIfAborted(); }
  }

  async function newSessionModel(runtime) {
    if (!newSessionAuto) return;
    const report = await readResident();
    const candidate = report?.backend;
    if (candidate === "qwen38" && legacyModel) {
      const model = runtime.getModel(...legacyModel.split("/"));
      if (backend(model) === candidate) return model;
    }
    if (typeof candidate === "string" && available && Object.hasOwn(available, candidate)) {
      const profile = available[candidate];
      if (!report.model || (report.model.provider === profile.provider && report.model.modelId === profile.modelId)) {
        const model = runtime.getModel(profile.provider, profile.modelId);
        if (backend(model) === candidate) return model;
      }
    }
    for (const [provider, entry] of managedChats) {
      if (entry.worker !== candidate || entry.capabilities.managedConnection !== "aimgr-chat") continue;
      const model = runtime.getModel(entry.provider ?? provider, entry.id);
      if (piBackendFor(model)?.managedBackend === candidate && (!report.model || report.model.modelId === entry.id)) return model;
    }
    if (preferredWorker) {
      for (const [provider, entry] of managedChats) {
        if (entry.worker !== preferredWorker) continue;
        const model = runtime.getModel(entry.provider ?? provider, entry.id);
        if (piBackendFor(model)?.managedBackend === preferredWorker) return model;
      }
      throw new Error("The preferred chat worker is unavailable on this launcher.");
    }
    const fallback = available?.qwen4;
    const model = fallback && runtime.getModel(fallback.provider, fallback.modelId);
    if (backend(model) !== "qwen4") throw new Error("The default Qwen4 model is unavailable on this launcher.");
    return model;
  }

  function setStatus(model, text, failure) {
    status = { backend: backend(model), text, failure };
  }

  function nativeStatus(model, { apiAvailable = false } = {}) {
    if (model && status?.backend !== backend(model)) return undefined;
    if (apiAvailable && status?.failure) return undefined;
    if (status?.failure === "gpu-busy") {
      return recentGpuInUse() ? "Startup deferred · GPU in use" : "Startup deferred · GPU was busy";
    }
    return status?.text;
  }

  function detach() {
    const old = current;
    current = undefined;
    return old;
  }

  async function release(options) {
    await detach()?.release(options);
  }

  function own(lease) {
    current = lease;
    void lease.closed.then(() => { if (current === lease) detach(); });
  }

  function requireServiceProfile(model) {
    if (!supportsService(model)) throw new Error(`${label(model)} is unavailable on this launcher`);
  }

  async function openService(model, attachOnly, startIfIdle, signal) {
    requireServiceProfile(model);
    const existing = current;
    if (existing?.backend === backend(model)) {
      if (await healthy(signal, model) === true && current === existing && !shuttingDown) return;
      signal?.throwIfAborted();
      if (current === existing) await release(keepBackend);
    }
    signal?.throwIfAborted();
    if (shuttingDown) throw new Error("Pi is closing");
    if (background) setStatus(model, attachOnly ? "Waiting for backend API" : "Starting backend");
    const connection = connect(launcher, attachOnly, startIfIdle, (stage) => {
      if (stage === "connecting") setStatus(model, "Opening SSH tunnel");
      if (stage === "checking-gpu") setStatus(model, "Checking GPU availability");
      if (stage === "waiting-for-api") setStatus(model, "Waiting for backend API");
    }, model);
    const lease = {
      backend: backend(model), closed: connection.closed, release: (options) => connection.release(options),
    };
    connecting = lease;
    try {
      await connection.ready;
      if (shuttingDown) throw new Error("Pi is closing");
      const previous = current;
      own(lease);
      setStatus(model, undefined);
      await previous?.release(keepBackend);
    } catch (error) {
      await lease.release(shutdownRelease);
      throw error;
    } finally {
      if (connecting === lease) connecting = undefined;
    }
  }

  async function activateService(model, attachOnly = false, startIfIdle = false, signal) {
    if (stopping) throw new Error("Backend unload in progress");
    while (starting) {
      const existing = starting;
      const same = existing.backend === backend(model);
      try {
        await awaitStartup(existing.promise, signal);
        if (same) return;
      } catch (error) {
        signal?.throwIfAborted();
        const retryAfterAttach = !attachOnly && existing.attachOnly;
        if (same && !retryAfterAttach && (attachOnly || startIfIdle || !existing.startIfIdle || !otherModelActive(error))) throw error;
      }
    }
    signal?.throwIfAborted();
    const attempt = { backend: backend(model), startIfIdle, attachOnly };
    attempt.promise = openService(model, attachOnly, startIfIdle, signal).catch((error) => {
      const text = otherModelActive(error) ? "Another model is active · use /load"
        : error.reason === "operation-in-progress" || error.reason === "backend-transition" ? "Backend operation in progress"
          : attachOnly ? undefined : "Backend start failed";
      setStatus(model, text, error.reason || "connection-failed");
      throw error;
    }).finally(() => {
      if (starting === attempt) starting = undefined;
    });
    starting = attempt;
    await awaitStartup(attempt.promise, signal);
  }

  async function requireNative(model, { signal } = {}) {
    requireServiceProfile(model);
    const lease = current;
    const target = backend(model);
    const readiness = lease?.backend === target && await healthy(signal, model);
    if (readiness === "cold") throw new Error(`${model.id} is unloaded. Run /load, then retry.`);
    if (!readiness || current !== lease || shuttingDown) {
      signal?.throwIfAborted();
      throw new Error(`${label(model)} is unavailable. Wait for backend readiness, then retry.`);
    }
    signal?.throwIfAborted();
  }

  async function preparePrompt(model, cancelled) {
    if (shuttingDown) throw new Error("Pi is closing");
    const pending = new AbortController();
    const signal = AbortSignal.any([cancelled, pending.signal]);
    pendingPrompt = pending;
    try {
      await checkLoaded(model, signal);
      signal.throwIfAborted();
      if (!connection.management) return;
      // Readiness can change between the status probe and attaching. Never
      // allow the attach to start a worker or reclaim another model's GPU.
      if (service(model)) {
        await activateService(model, true, false, signal);
        setStatus(model, undefined);
      } else if (piBackendFor(model)?.managedConnection === "radiance-legacy") {
        requestQwen38();
        await requireQwen38(model, { signal, maxWaitMs: 6000, waitForHandover: true });
      }
      signal.throwIfAborted();
    } catch (error) {
      if (signal.aborted && !shuttingDown) {
        const transition = starting?.backend === backend(model) ? starting.promise : undefined;
        if (transition) {
          setStatus(model, "Prompt cancelled · backend connection still in progress");
          const show = (text, failure) => {
            if (!shuttingDown && !pendingPrompt && status?.backend === backend(model)) setStatus(model, text, failure);
          };
          void transition.then(() => show("Backend ready · cancelled prompt discarded"),
            () => show(`${nativeStatus(model) ?? "Backend connection failed"} · cancelled prompt discarded`, status?.failure));
        }
      }
      throw error;
    } finally {
      if (pendingPrompt === pending) pendingPrompt = undefined;
    }
  }

  async function stopNative(model, { signal } = {}) {
    requireServiceProfile(model);
    signal?.throwIfAborted();
    if (starting || stopping || pendingPrompt) throw new Error("Backend operation in progress");
    stopping = true;
    try {
      const name = backend(model);
      await unloadService(name, signal);
      if (current?.backend === name) await release(keepBackend);
      setStatus(model, "Backend stopped", "offline");
    } finally {
      stopping = false;
    }
  }

  const controls = {
    supports: (model) => (!connection.management || background) && Boolean(managedChatFor(model) || backend(model)),
    preparePrompt, requireNative, newSessionModel,
    nativeStatus, stopNative,
    startNative: (model, { signal } = {}) => activateService(model, false, true, signal),
  };
  globalThis[managedBackendKey] = controls;

  let loading = false;
  pi.registerCommand?.("load", {
    description: "Load this chat’s selected model onto the GPU.",
    handler: async (args, ctx) => {
      if (args.trim()) return ctx.ui.notify("Usage: /load", "error");
      const model = ctx.model;
      if (!chatProfile(model) && !backend(model)) return ctx.ui.notify("Select a managed model with /model first.", "warning");
      if (loading || stopping || pendingPrompt || ctx.isIdle?.() === false) {
        return ctx.ui.notify("Wait for the current operation to finish before loading a model.", "warning");
      }
      loading = true;
      ctx.ui.setStatus?.(statusKey, `Loading ${model.id}`);
      try {
        if (shuttingDown) throw new Error("Pi is closing");
        if (!connection.management || !backend(model)) {
          await loadWorker(model);
        } else if (service(model)) {
          await activateService(model);
        } else {
          requestQwen38();
          try { await readyQwen38(model, 0); }
          catch {
            await startQwen38();
            await readyQwen38(model);
          }
        }
        if (shuttingDown) return;
        try {
          await checkLoaded(model, ctx.signal);
          ctx.ui.notify(`Loaded ${model.id} on the GPU.`, "info");
        } catch (error) {
          ctx.ui.notify(`Load requested for ${model.id}. Check /backend status for readiness.\n${error.message}`, "warning");
        }
      } catch (error) {
        if (!shuttingDown) ctx.ui.notify(`${label(model)} load failed. ${errorText(error)}`, "error");
      } finally {
        loading = false;
        if (!shuttingDown) ctx.ui.setStatus?.(statusKey, undefined);
      }
    },
  });

  // Keep the SDK's selection lock while a request is in flight. Selecting a
  // model must never invoke a lifecycle operation or wait for the GPU.
  pi.on("before_model_select", () => {
    if (loading || stopping || pendingPrompt) return { error: "Wait for the current operation before changing models." };
  });
  pi.on("model_select", async ({ model }) => {
    pendingPrompt?.abort();
    automaticModel = false;
    if (current && current.backend !== backend(model)) await release(keepBackend);
  });
  if (!connection.management) {
    pi.on("session_shutdown", () => {
      shuttingDown = true;
      pendingPrompt?.abort();
      if (globalThis[managedBackendKey] === controls) delete globalThis[managedBackendKey];
    });
    return;
  }
  pi.on("session_start", async ({ reason }, ctx) => {
    if (process.env.QWEN_PI_LOCAL_REPORT_ONLY === "1") return;
    const replacing = replacesSession(reason);
    const model = ctx.model;
    if (reason === "new") automaticModel = newSessionAuto;
    else if (reason === "reload") automaticModel = handoff.automaticModel ?? automaticModel;
    else if (reason !== "startup") automaticModel = false;
    if (!replacing && (reason !== "startup" || !(startupBackend === backend(model) || restarting || background))) return;
    // Opening an existing chat and submitting prompts are attach-only.
    const attachOnly = reuseExisting || (reason === "startup" ? restoring : reason !== "new");
    const previous = replacing ? takeHandoff(handoff) : undefined;
    if (!supportsService(model)) {
      await previous?.release(keepBackend);
      if (reason === "new" && automaticModel && backend(model) === "qwen38") requestQwen38();
      return;
    }
    if (previous?.backend === backend(model)) own(previous);
    else await previous?.release(keepBackend);
    if (background) {
      setStatus(model, attachOnly ? "Waiting for backend API" : "Starting backend");
      void Promise.resolve(handoff.draining).then(() => activateService(model, attachOnly, !attachOnly)).then(() => {
        setStatus(model, undefined);
      }, () => {});
      return;
    }
    ctx.ui?.setStatus?.(statusKey, `Connecting to ${label(model)}`);
    try {
      await handoff.draining;
      await activateService(model, attachOnly, (reason === "new" || automaticModel || startupFromResident) && !attachOnly);
    } catch (error) {
      if (!shuttingDown) ctx.ui?.notify?.(`${label(model)} connection failed. ${errorText(error)}`, "error");
    } finally {
      if (!shuttingDown) ctx.ui?.setStatus?.(statusKey, undefined);
    }
  });
  pi.on("session_shutdown", async ({ reason } = {}) => {
    shuttingDown = true;
    if (reason === "reload") handoff.automaticModel = automaticModel;
    if (replacesSession(reason)) shutdownRelease = keepBackend;
    pendingPrompt?.abort();
    if (globalThis[managedBackendKey] === controls) delete globalThis[managedBackendKey];
    const abandoned = takeHandoff(handoff);
    // Restart also shuts down the SDK with reason "quit".
    const readyRelease = reason === "quit" ? keepBackend : shutdownRelease;
    if (replacesSession(reason) && current) {
      retainConnection(handoff, detach(), handoffTimeoutMs, shutdownRelease);
    } else {
      await Promise.all([release(readyRelease), handoff.draining]);
    }
    await Promise.all([connecting?.release(shutdownRelease), abandoned?.release(readyRelease)]);
  });
}
