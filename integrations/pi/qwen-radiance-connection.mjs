import { CHAT_STATUS_EVENT, hasChatStatus, readManager, workerFooter, workerLoaded } from "./aimgr-status.mjs";
import { isAimgr, chatUrl } from "./qwen-api.mjs";
import { constants } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { BACKEND_GPU_STATUS_EVENT } from "./qwen-radiance-scheduler-telemetry.mjs";

export const CONNECTION_SCHEMA = "coherence.pi.backend-connection.v1";
export const CONNECTION_STATUS_KEY = "qwen-backend-connection";
export const BACKEND_OPERATION_EVENT = "qwen-backend-operation-stage";
const MAX_STATE_BYTES = 8192;
const MAX_STATE_AGE_MS = 3000;
const GPU_SAMPLE_MAX_AGE_MS = 4000;
const GPU_STARTUP_LIMIT_BYTES = 2 * 1024 ** 3;
export const WAITING_FOR_API = "Waiting for backend API";
const OFFLINE = "Backend offline. Check /backend status or use /load, then retry. Your saved chat remains available.";
const STAGE_LABELS = new Map([
  ["Starting backend", "Starting backend"],
  ["Switching to Qwen3.8", "Switching to Qwen3.8"],
  ["Stopping backend", "Stopping backend"],
  ["Backend start failed", "Backend start failed"],
  ["Backend stop failed", "Backend stop failed"],
  ["Authenticate deployed backend", "Verifying backend release"],
  ["Verifying pinned release", "Verifying backend release"],
  ["Check backend readiness", WAITING_FOR_API],
  ["Waiting for backend readiness", WAITING_FOR_API],
  ["Connect local SSH tunnel", "Opening SSH tunnel"],
  ["Warm backend kernels", "Warming GPU kernels"],
  ["Warming backend", "Warming GPU kernels"],
  ["Loading model and preparing GPU", "Loading model and preparing GPU"],
  ["Waiting for active requests to finish before flushing caches", "Waiting for active requests"],
  ["Graceful shutdown; draining cache writes", "Draining cache writes"],
]);
const FAILURE_LABELS = new Map([
  ["health_failed", "Backend health check failed"],
  ["host_unreachable", "Backend host unreachable"],
  ["backend_stopped", "Backend stopped"],
  ["backend_start_failed", "Backend start failed"],
  ["other_model_active", "Another model is active · use /load"],
  ["backend_stop_failed", "Backend stop failed"],
  ["release_mismatch", "Backend release mismatch"],
  ["lane_mismatch", "Backend configuration mismatch"],
  ["authentication_failed", "SSH authentication failed"],
  ["tunnel_failed", "SSH tunnel failed"],
  ["warmup_failed", "Backend warmup failed"],
]);

function backendStageLabel(stage) {
  const flush = typeof stage === "string" && /^Flushing snapshot tails \(([1-9]\d*\/[1-9]\d*)\)$/.exec(stage);
  return flush ? `Flushing snapshots (${flush[1]})` : STAGE_LABELS.get(stage);
}

let hardwareSample;

export function observeBackendGpuSample(sample) {
  hardwareSample = sample;
}

function recentGpuSample(now) {
  return hardwareSample?.observed_at_ms <= now + 1000 &&
    now - hardwareSample.observed_at_ms <= GPU_SAMPLE_MAX_AGE_MS ? hardwareSample : undefined;
}

function gpuInUse(sample) {
  return sample && (sample.vram_used_bytes >= GPU_STARTUP_LIMIT_BYTES || sample.utilization_percent >= 10);
}

export function recentGpuInUse(now = Date.now()) {
  return Boolean(gpuInUse(recentGpuSample(now)));
}

export function formatUnavailableStatus(record, now = Date.now(), useHardware = true) {
  const sample = useHardware ? recentGpuSample(now) : undefined;
  const inUse = gpuInUse(sample);
  const failure = record?.failure_kind;
  const activity = sample?.utilization_percent >= 10 ? "GPU in use" : "VRAM occupied";
  let status = FAILURE_LABELS.get(failure) ?? (inUse ? activity + " · backend unavailable" : "Backend unavailable");
  if (failure === "gpu_busy") {
    if (inUse) status = "Startup deferred · " + activity;
    else if (Number.isSafeInteger(sample?.vram_used_bytes)) status = "Startup deferred · VRAM now below startup limit";
    else status = "Startup deferred · GPU was busy";
  }
  const retryAt = record?.next_retry_at_unix_ms;
  return Number.isSafeInteger(retryAt) && retryAt > now
    ? `${status} · retry in ${Math.ceil((retryAt - now) / 1000)}s`
    : status;
}

const statePath = () => process.env.QWEN_RADIANCE_CONNECTION_STATE;
export const managedBackendKey = Symbol.for("coherence.pi.managed-backend");
export const managedBackend = () => globalThis[managedBackendKey];
let cachePreviewConnection;
let cachePreviewConnectionRevision = 0;

export function radianceCachePreviewConnectionRevision() {
  return cachePreviewConnection?.state === "ready" ? String(cachePreviewConnectionRevision) : undefined;
}

function observeCachePreviewConnection(record) {
  if (record?.state !== cachePreviewConnection?.state ||
      (record && cachePreviewConnection && !sameSupervisor(record, cachePreviewConnection))) {
    cachePreviewConnectionRevision++;
  }
  cachePreviewConnection = record;
}
const unavailable = (reason, detail, retryable = false) => Object.assign(
  new Error(`Backend connection unavailable: ${detail}. Check /backend status, then retry. Your saved chat remains available.`),
  { code: "QWEN_BACKEND_CONNECTION_UNAVAILABLE", reason, retryable },
);
const offline = () => Object.assign(new Error(OFFLINE), { code: "QWEN_BACKEND_OFFLINE", reason: "backend_stopped", retryable: false });
const invalid = (reason = "unsafe_receipt", detail = "supervisor status could not be authenticated") => unavailable(reason, detail);
const label = (value) => typeof value === "string" && value.length <= 160 && !/[\u0000-\u001f\u007f]/.test(value);

// The launcher publishes only connection metadata. Never read a transcript or
// accept a state left behind by a different process after a supervisor exits.
export async function readRadianceConnection({ path = statePath(), now = Date.now, openFn = open } = {}) {
  if (!path) return undefined;
  if (!isAbsolute(path)) throw invalid();
  let file;
  try {
    file = await openFn(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await file.stat();
    if (!info.isFile()) throw invalid("receipt_type", "supervisor status is not a regular file");
    if (info.uid !== process.getuid()) throw invalid("receipt_owner", "supervisor status has the wrong owner");
    if ((info.mode & 0o7777) !== 0o600) throw invalid("receipt_permissions", "supervisor status permissions are not private");
    if (info.nlink === 0) {
      // The publisher atomically renames a fresh receipt over this pathname.
      // A descriptor opened just before that rename still holds the valid old
      // inode, now unlinked. Reopen the current receipt rather than trusting the
      // retired inode or treating normal publication as an authentication fault.
      throw unavailable("receipt_replaced", "supervisor status was replaced while being read", true);
    }
    if (info.nlink !== 1) throw invalid("receipt_hardlink", "supervisor status has unexpected hard links");
    if (info.size < 1 || info.size > MAX_STATE_BYTES) throw invalid("receipt_size", "supervisor status has an invalid size");
    const bytes = Buffer.alloc(MAX_STATE_BYTES + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== info.size || bytesRead > MAX_STATE_BYTES) throw invalid("receipt_changed", "supervisor status changed while being read");
    const record = JSON.parse(bytes.subarray(0, bytesRead).toString("utf8"));
    if (record?.schema !== CONNECTION_SCHEMA || !["offline", "checking", "ready"].includes(record.state) ||
      !Number.isInteger(record.local_port) || record.local_port < 1 || record.local_port > 65535 ||
      !Number.isSafeInteger(record.supervisor_pid) || record.supervisor_pid < 2 ||
      !/^[1-9][0-9]*$/.test(record.supervisor_start_ticks ?? "") ||
      !Number.isSafeInteger(record.updated_at_unix_ms) || !label(record.stage) ||
      (record.error !== undefined && !label(record.error))) throw invalid("receipt_schema", "supervisor status fields are invalid");
    const processStat = await readFile(`/proc/${record.supervisor_pid}/stat`, "utf8");
    const fields = processStat.slice(processStat.lastIndexOf(")") + 2).trim().split(/\s+/);
    if (["Z", "X"].includes(fields[0]) || fields[19] !== record.supervisor_start_ticks) {
      throw invalid("supervisor_identity", "supervisor process identity does not match its status");
    }
    // File I/O may wait in Node's worker pool. Validate against the clock after
    // the asynchronous reads, rather than a timestamp captured before them.
    const observedNow = typeof now === "function" ? now() : now;
    if (record.updated_at_unix_ms - observedNow > 1000) throw invalid("receipt_future", "supervisor heartbeat is dated in the future");
    if (observedNow - record.updated_at_unix_ms > MAX_STATE_AGE_MS) {
      throw unavailable("receipt_stale", "supervisor heartbeat is stale", true);
    }
    return record;
  } catch (error) {
    if (typeof error?.code === "string" && error.code.startsWith("QWEN_BACKEND_")) throw error;
    if (!file && ["ENOENT", "EAGAIN", "EINTR", "EBUSY"].includes(error?.code)) {
      throw unavailable("receipt_missing", "supervisor status is temporarily unavailable", true);
    }
    if (error instanceof SyntaxError) throw invalid("receipt_json", "supervisor status is not valid JSON");
    if (file && error?.code === "ENOENT") throw invalid("supervisor_identity", "supervisor process no longer exists");
    throw invalid();
  } finally {
    await file?.close();
  }
}

async function boundedModels(response) {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw unavailable("models_unavailable", "model identity probe failed", response.status >= 500 || response.status === 429);
  }
  const reader = response.body.getReader();
  let length = 0;
  const chunks = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 65536) {
        await reader.cancel();
        throw unavailable("model_mismatch", "model identity response exceeded its size limit");
      }
      chunks.push(Buffer.from(value));
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally {
    reader.releaseLock();
  }
}

const sleep = (ms, signal) => delay(ms, undefined, { signal });
const sameSupervisor = (left, right) => left.local_port === right.local_port && left.supervisor_pid === right.supervisor_pid &&
  left.supervisor_start_ticks === right.supervisor_start_ticks;

function requireReady(record) {
  if (record.state === "ready") return;
  if (record.state === "offline" && record.failure_kind === "backend_stopped") throw offline();
  if (record.state === "offline" && record.failure_kind === "other_model_active") {
    throw unavailable("other_model_active", "another model is active on the GPU");
  }
  if (record.state === "offline" && record.failure_kind === "backend_start_failed") {
    throw unavailable("backend_start_failed", "backend startup failed");
  }
  if (record.state === "checking" || record.failure_kind === "health_failed") {
    throw unavailable("readiness_pending", "waiting for the connection worker to verify readiness", true);
  }
  throw unavailable("connection_not_ready", "the connection worker has not authenticated a ready backend");
}

export async function requireRadianceConnection(model, { signal, fetcher = fetch, path = statePath(), now = Date.now,
  maxWaitMs = 6000, retryDelayMs = 150, sleepFn = sleep, readConnection = readRadianceConnection,
  waitForStartup = false, waitForHandover = false } = {}) {
  signal?.throwIfAborted();
  if (!path) return;
  const budget = AbortSignal.timeout(Math.max(1, Math.ceil(maxWaitMs)));
  const waitSignal = signal ? AbortSignal.any([signal, budget]) : budget;
  const deadline = now() + maxWaitMs;
  let identity, lastError;
  while (true) {
    signal?.throwIfAborted();
    if (budget.aborted) throw lastError ?? unavailable("probe_failed", "readiness check timed out");
    let stage = "receipt";
    try {
      const record = await readConnection({ path, now });
      if (identity && !sameSupervisor(identity, record)) throw unavailable("supervisor_changed", "connection ownership changed during readiness checks");
      identity ??= record;
      const url = new URL(model.baseUrl);
      if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || Number(url.port) !== record.local_port ||
        !/^\/v1\/?$/.test(url.pathname) || url.username || url.password || url.search || url.hash || !model.id) {
        throw unavailable("mismatched_endpoint", "model endpoint does not match the authenticated local tunnel");
      }
      if (waitForStartup && record.state === "offline" && !record.failure_kind) {
        throw unavailable("readiness_pending", "waiting for backend startup", true);
      }
      if (waitForHandover && record.failure_kind === "other_model_active") {
        throw unavailable("readiness_pending", "waiting for the supervisor to attach after handover", true);
      }
      requireReady(record);
      const requestSignal = AbortSignal.any([waitSignal, AbortSignal.timeout(2000)]);
      const options = { method: "GET", signal: requestSignal, redirect: "error" };
      stage = "models";
      const verificationHeader = "x-qwen-verify-readiness";
      const modelsResponse = await fetcher(chatUrl(url, "models", { model: model.id }), {
        ...options, headers: { [verificationHeader]: "1" },
      });
      const readinessVerified = modelsResponse.headers.get(verificationHeader) === "1";
      const models = await boundedModels(modelsResponse);
      if (!Array.isArray(models?.data) || models.data.length !== 1 || models.data[0]?.id !== model.id) {
        throw unavailable("model_mismatch", "the expected backend model was not returned");
      }
      const observedWindow = models.data[0].max_model_len;
      if (observedWindow != null && Number.isSafeInteger(model.contextWindow) && observedWindow !== model.contextWindow) {
        throw unavailable("model_context_mismatch", "the backend context window changed; reopen Pi to load the pinned model profile");
      }
      if (!readinessVerified) {
        stage = "health";
        const response = await fetcher(chatUrl(url, "health", { model: model.id }), options);
        await response.body?.cancel();
        if (!response.ok) throw unavailable("api_unhealthy", `health probe returned HTTP ${response.status}`, response.status >= 500 || response.status === 429);
      }
      // A stop or supervisor replacement during probes invalidates admission.
      stage = "receipt";
      const current = await readConnection({ path, now });
      if (!sameSupervisor(record, current)) throw unavailable("supervisor_changed", "connection ownership changed during readiness checks");
      requireReady(current);
      signal?.throwIfAborted();
      return;
    } catch (error) {
      signal?.throwIfAborted();
      const failure = typeof error?.code === "string" && error.code.startsWith("QWEN_BACKEND_") ? error :
        unavailable(stage === "models" && error instanceof SyntaxError ? "model_mismatch" : "probe_failed",
          `${stage} check ${error?.name === "TimeoutError" ? "timed out" : "failed"}`,
          stage !== "receipt" && !(error instanceof SyntaxError));
      lastError = failure;
      const remaining = deadline - now();
      if (!failure.retryable || budget.aborted || remaining <= 0) throw failure;
      try { await sleepFn(Math.min(retryDelayMs, remaining), waitSignal); }
      catch { signal?.throwIfAborted(); throw failure; }
    }
  }
}

export function guardRadianceStream(streamSimple, gate = requireRadianceConnection) {
  return (model, context, options = {}) => streamSimple(model, context, {
    ...options,
    onPayload: async (payload, selected) => {
      await gate(model, { signal: options.signal, fetcher: options.fetch ?? fetch });
      return options.onPayload ? options.onPayload(payload, selected) : payload;
    },
  });
}

export function installRadianceConnection(pi, { streamSimpleOpenAICompletions,
  read = readRadianceConnection, setIntervalFn = setInterval, clearIntervalFn = clearInterval, now = Date.now } = {}) {
  const managed = Boolean(statePath());
  if (!managed && !pi.events?.on) return;
  if (managed) pi.registerProvider("qwen-r9700", { api: "openai-completions", streamSimple: guardRadianceStream(streamSimpleOpenAICompletions) });
  const services = JSON.parse(process.env.QWEN_PI_SERVICE_PROFILES ?? "{}");
  for (const { provider } of Object.values(services)) {
    pi.registerProvider(provider, { api: "openai-completions", streamSimple: guardRadianceStream(
      streamSimpleOpenAICompletions, (model, options) => {
        const backend = managedBackend();
        if (!backend) throw new Error("The managed backend is unavailable");
        return backend.requireNative(model, options);
      },
    ) });
  }
  let timer, revision = 0, lastReadyAt, ctx, boundModel, operationStage, gpuStatus, lastStatus;
  let connectionStatus = managed ? WAITING_FOR_API : undefined;
  let sharedStatus = false, transport;
  const show = () => {
    if (sharedStatus) return;
    const value = operationStage ?? connectionStatus ?? gpuStatus;
    if (ctx && value !== lastStatus) {
      ctx.ui?.setStatus?.(CONNECTION_STATUS_KEY, value);
      lastStatus = value;
    }
  };
  pi.events?.on(BACKEND_OPERATION_EVENT, (stage) => {
    operationStage = backendStageLabel(stage);
    show();
  });
  pi.events?.on(BACKEND_GPU_STATUS_EVENT, (value) => {
    gpuStatus = value;
    if (sharedStatus) pi.events?.emit?.(CHAT_STATUS_EVENT, { model: boundModel, activity: value });
    show();
  });
  const stop = () => {
    revision++;
    if (!sharedStatus && boundModel) ctx?.ui?.setModelLoaded?.(boundModel, undefined);
    sharedStatus = false;
    transport = undefined;
    boundModel = undefined;
    if (managed) observeCachePreviewConnection(undefined);
    if (timer !== undefined) clearIntervalFn(timer);
    timer = undefined;
    ctx = undefined;
  };
  const start = (event, context) => {
    const model = event?.model ?? context.model;
    if (model && model.provider !== "qwen-r9700") {
      ctx?.ui?.setStatus?.(CONNECTION_STATUS_KEY, undefined);
      lastStatus = undefined;
      stop();
      return;
    }
    stop();
    ctx = context;
    sharedStatus = hasChatStatus(ctx, model);
    show();
    if (!managed) return;
    boundModel = model;
    const active = revision;
    let workerStatus, resident, nextStatusCheck = 0;
    let inFlight = false;
    const refresh = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        let record;
        try { record = await read(); } catch { /* Unknown status is not evidence of a stopped backend. */ }
        if (active !== revision) return;
        const observedAt = now();
        if (!record && lastReadyAt !== undefined && observedAt - lastReadyAt < 1500) return;
        observeCachePreviewConnection(record);
        if (sharedStatus) {
          const reason = record?.failure_kind;
          const next = reason === "tunnel_failed" || reason === "authentication_failed" ? "SSH disconnected" :
            reason === "host_unreachable" ? "Host unreachable" : undefined;
          if (transport !== next) {
            transport = next;
            pi.events?.emit?.(CHAT_STATUS_EVENT, { model, transport });
          }
          return;
        }
        const verifiedAt = record?.last_ready_at_unix_ms;
        if (Number.isSafeInteger(verifiedAt) && verifiedAt > 0 && verifiedAt <= observedAt) {
          lastReadyAt = Math.max(lastReadyAt ?? 0, verifiedAt);
        } else if (record?.state === "ready") {
          lastReadyAt = observedAt;
        }
        if (record?.state === "ready") {
          resident = true;
          workerStatus = undefined;
          nextStatusCheck = 0;
          if (connectionStatus !== undefined && operationStage === "Backend start failed") operationStage = undefined;
          connectionStatus = undefined;
        } else if (record?.state === "checking") {
          resident = undefined;
          nextStatusCheck = 0;
          connectionStatus = backendStageLabel(record.stage) ?? WAITING_FOR_API;
        } else {
          if (record?.failure_kind === "backend_stopped" && operationStage === "Backend stop failed") operationStage = undefined;
          const stopped = ["backend_stopped", "other_model_active"].includes(record?.failure_kind);
          // A worker displaced after authentication can leave a healthy
          // tunnel behind. Only aimgr can disambiguate that health failure.
          const checkWorker = stopped || ["gpu_busy", "health_failed"].includes(record?.failure_kind);
          if (checkWorker && isAimgr(model?.baseUrl)) {
            if (observedAt >= nextStatusCheck) {
              const gateway = await readManager(new URL(model.baseUrl).origin, fetch, 1000);
              if (active !== revision) return;
              workerStatus = workerFooter(gateway, "qwen38");
              resident = workerLoaded(gateway, "qwen38", model.id) ?? (stopped ? false : undefined);
              nextStatusCheck = observedAt + 5000;
            }
          } else {
            resident = stopped ? false : undefined;
            workerStatus = undefined;
            nextStatusCheck = 0;
          }
          connectionStatus = workerStatus ?? formatUnavailableStatus(record, observedAt);
        }
        if (model) ctx.ui?.setModelLoaded?.(model, resident);
        show();
      } finally { inFlight = false; }
    };
    void refresh();
    timer = setIntervalFn(() => { void refresh(); }, 500);
    timer?.unref?.();
  };
  pi.on("session_start", start);
  pi.on("session_switch", start);
  pi.on("model_select", start);
  pi.on("session_shutdown", stop);
}
