import { readCacheReusePreviewResult } from "./qwen-cache-reuse-preview.mjs";
import { connection, relayOrigin } from "./backend-connection.mjs";
export { relayOrigin };
import { formatRequestCache, measureDecodedPrompt, measureStreamCache } from "./chat-cache-footer.mjs";
import { PROMPT_PROGRESS, streamKvCache } from "./qwen-transport-diagnostics.mjs";
import { managedChatFor, managedChats } from "./pi-backends.mjs";
import { chatUrl, isAimgr } from "./qwen-api.mjs";
import { localTelemetryOrigin, nativeSessionLabel, readNativeSample } from "./qwen-native-telemetry.mjs";
import { chatProfile, chatWorker, publicModelId } from "./aimgr-models.mjs";

export const workerNames = new Map([
  ...[...managedChats.values()].map(({ worker, label }) => [worker, label]), ["whisper", "Whisper"],
  ["diarise-archive", "Whisper (diary archive)"], ["clip", "CLIP"], ["ocr", "OCR"],
  ["face", "Face"], ["paddle", "PaddleOCR"], ["minilm", "MiniLM"],
]);
export const modelStates = new Map([
  ["ready", "Loaded"], ["generating", "Generating"], ["idle", "Loaded · Idle"], ["running", "Loaded"],
  ["offline", "Unloaded"], ["stopped", "Unloaded"], ["cold", "Unloaded"], ["unloaded", "Unloaded"],
  ["inactive", "Inactive"], ["draining", "Draining"], ["parked", "Parked"], ["warming", "Warming up"], ["starting", "Starting"], ["loading", "Loading"],
  ["closing", "Unloading"], ["unloading", "Unloading"], ["stopping", "Stopping"], ["failed", "Failed"],
]);

const inactive = new Set(["inactive", "offline", "stopped", "cold", "unloaded", "parked", "suspended"]);
const changing = new Set(["draining", "warming", "starting", "loading", "closing", "unloading", "stopping"]);
const loaded = new Set(["ready", "running", "generating", "idle"]);

export function workerStateFor(gateway, worker) {
  if (Array.isArray(gateway?.draining) && gateway.draining.includes(worker)) return "draining";
  const row = gateway?.worker_status?.[worker];
  const transition = gateway?.transition?.[worker];
  if (transition === "loading" && row?.state === "warming") return "warming";
  if (changing.has(transition)) return transition;
  if (row?.state === "unreachable" || row?.state === "failed" || changing.has(row?.state)) return row.state;
  return row?.worker_state ?? row?.state;
}

// A busy GPU can hold several workers. Only the selected worker's state
// or a confirmed serving model can tell us to colour its name.
export function modelLoaded(state) {
  if (loaded.has(state)) return true;
  if (inactive.has(state) || ["failed", "starting", "loading", "warming"].includes(state)) return false;
}

export const CHAT_STATUS_EVENT = "pi-chat-status";
export function hasChatStatus(ctx, model) {
  return ctx.mode === "tui" && !!ctx.ui?.setModelStatus && !!chatProfile(model) && !!localTelemetryOrigin(model);
}

// Decide whether this exact chat can send using a single, fresh observation.
// Presentation, admission and /backend all use this decision. Hardware load
// alone says nothing about *which* model is available on a shared GPU.
export function chatStatus(gateway, worker, modelId = byWorker.get(worker)?.id) {
  const row = gateway?.worker_status?.[worker];
  const state = workerStateFor(gateway, worker);
  const waiting = (text, phase = state) => ({ state: phase, ready: false, tone: "warning", text });
  const stopped = (text, phase = state) => ({ state: phase, ready: false, tone: "error", text });
  if (changing.has(state)) {
    if (state === "warming") return waiting("Warming up");
    if (state === "loading" || state === "starting") {
      const others = Object.entries(gateway.worker_status ?? {}).filter(([key, info]) =>
        key !== worker && info?.device === "gpu");
      if (others.some(([key]) => ["closing", "stopping", "unloading"].includes(workerStateFor(gateway, key)))) {
        return waiting("Unloading previous model");
      }
      if (others.some(([key]) => workerStateFor(gateway, key) === "draining")) return waiting("Waiting for GPU");
      return waiting("Loading");
    }
    return waiting(state === "draining" ? "Draining" : "Unloading");
  }
  if (state === "unreachable") return waiting("Worker unreachable");
  if (state === "failed") return stopped("Load failed");
  if (state === "parked" || state === "suspended") return stopped("Parked", "parked");
  if (inactive.has(state)) {
    const owners = gpuWorkers(gateway, worker);
    const chats = owners.filter(([name, info]) => info.kind === "chat" || byWorker.has(name));
    const ids = (chats.length ? chats : owners).map(([name, info]) => publicModelId(workerModelId(name, info)) || workerNames.get(name))
      .filter(Boolean);
    return stopped(ids.length ? "Loaded: " + ids.join(", ") : "Unloaded", "unloaded");
  }
  if (!loaded.has(state)) return waiting("Status unknown", "unknown");
  const actual = workerModelId(worker, row);
  if (actual && modelId && publicModelId(actual) !== publicModelId(modelId)) {
    return stopped("Loaded: " + publicModelId(actual), "mismatch");
  }
  if (row?.device !== "gpu") return row?.device === "cpu" ? stopped("Loaded on CPU", "cpu") : waiting("Status unknown", "unknown");
  const stats = gateway?.workers?.[worker] ?? gateway?.models?.[publicModelId(actual)];
  const busy = state === "generating" || row.executing_gpu === true || row.in_flight > 0 || stats?.active > 0;
  const queue = row.waiting ?? stats?.queued;
  const suffix = Number.isSafeInteger(queue) && queue > 0 ? " · " + queue + " queued" : "";
  return { state, ready: true, tone: "dim", text: busy ? "GPU busy" + suffix : undefined };
}

export function workerLoaded(gateway, worker, modelId) {
  const status = chatStatus(gateway, worker, modelId);
  return status.tone === "warning" ? undefined : status.ready;
}

export function gpuWorkers(gateway, selected) {
  return Object.entries(gateway?.worker_status ?? {}).filter(([name, row]) =>
    name !== selected && row?.device === "gpu" && loaded.has(workerStateFor(gateway, name)));
}

// Only the reported device establishes placement. A configured "auto" worker
// can run on either device and an unreachable worker may have lost its label.
export function deviceDeployments(gateway, device) {
  const residents = [], transitions = [];
  let unconfirmed = false, loading = 0;
  for (const [key, row] of Object.entries(gateway?.worker_status ?? {})) {
    const state = workerStateFor(gateway, key);
    const placed = row?.device === "cpu" || row?.device === "gpu";
    if (row?.state === "unreachable" || state === "unreachable") {
      if (row?.device === device || !placed) unconfirmed = true;
      continue;
    }
    if (!placed && (loaded.has(state) || changing.has(state))) unconfirmed = true;
    if (row?.device !== device) continue;
    if (loaded.has(state)) residents.push({ key, row, state });
    if (changing.has(state)) {
      transitions.push({ key, row, state, transitioning: true });
      if (["warming", "loading", "starting"].includes(state)) loading++;
    }
  }
  return { deployments: [...residents, ...transitions], loaded: residents.length, loading, unconfirmed };
}

export function expectedInactivity(state) {
  return inactive.has(state) || changing.has(state);
}

export async function readManager(origin, fetchImpl, timeout = 4500) {
  if (!origin || !connection.management) return;
  const sample = await readNativeSample(origin + "/v1/manager/telemetry?detail=workers", fetchImpl, timeout);
  if (sample?.schema !== "urn:aimgr:telemetry:v1") return;
  // A previously sampled owner must not hide a new connection failure.
  const observed = sample.observed_at_ms;
  if (observed !== undefined && (!Number.isSafeInteger(observed) ||
      observed < Date.now() - 10000 || observed > Date.now() + 1000)) return;
  return sample;
}

// A chat-only connection permits the serving chat's identity, not manager telemetry. An
// unqualified listing never proves the other model was unloaded or stopped.
export async function readChatStatus(origin, selected, fetchImpl) {
  const relay = relayOrigin(origin);
  if (!relay && (!connection.management || !isAimgr(origin))) return;
  if (!relay) {
    const gateway = await readManager(origin, fetchImpl, 1200);
    const lifecycle = workerStateFor(gateway, selected);
    if (lifecycle) {
      // The compact manager feed intentionally omits weight IDs. Only resolve
      // a non-chat GPU occupant when its name is needed for an unloaded chat.
      const owners = inactive.has(lifecycle) && gpuWorkers(gateway, selected);
      if (owners?.length && !owners.some(([key]) => byWorker.has(key))) {
        return withModelIds(gateway, origin, fetchImpl, "gpu");
      }
      return gateway;
    }
  }
  const listing = await readNativeSample(chatUrl(origin, "models"), fetchImpl, 900);
  if (!Array.isArray(listing?.data) || listing.data.length !== 1) return;
  const worker = chatWorker(listing.data[0]?.id);
  if (!worker) return;
  return { listingOnly: true, worker_status: {
    [selected]: { state: "inactive" }, [worker]: { state: "ready", device: "gpu", kind: "chat", model: listing.data[0].id },
  } };
}

const byWorker = new Map([...managedChats.values()].map(entry => [entry.worker, entry]));
const display = value => typeof value === "string" && value.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "").trim().slice(0, 180);
export function workerModelId(worker, row) {
  return display(row?.model_id) || display(row?.model) || byWorker.get(worker)?.id;
}

// Resolve missing IDs only for confirmed residents outside Pi's chat
// catalogue. A weights listing alone says nothing about what is loaded.
export async function withModelIds(snapshot, origin, fetchImpl, device) {
  if (!snapshot || snapshot.listingOnly || !origin || !connection.management || relayOrigin(origin)) return snapshot;
  const missing = Object.entries(snapshot.worker_status ?? {}).filter(([key, row]) =>
    (row?.device === "gpu" || row?.device === "cpu") && (!device || row.device === device) && loaded.has(workerStateFor(snapshot, key)) &&
    !row.model_id && !workerModelId(key, row));
  if (!missing.length) return snapshot;
  const inventory = await readNativeSample(origin + "/v1/manager/models?view=weights", fetchImpl, 900);
  const rows = { ...snapshot.worker_status };
  for (const [key, row] of missing) {
    const matches = Object.entries(inventory?.models ?? {}).filter(([, model]) =>
      Array.isArray(model?.workers) && model.workers.some(worker => worker?.id === key));
    if (matches.length === 1) rows[key] = { ...row, model: matches[0][0] };
  }
  return { ...snapshot, worker_status: rows };
}

export function workerIdentity(worker, row, statsVersion) {
  const { engine: fallback, engineRelease, engineAdapter } = byWorker.get(worker) ?? {};
  const observed = display(row?.engine_version);
  const adapter = display(row?.adapter) || display(engineAdapter) || "Unknown";
  // The relay only provides a model ID. Use its installed release, but never
  // attach catalogue details to a conflicting live build or native version.
  const live = display(row?.deployment);
  const pinned = engineRelease?.build && (row?.build === engineRelease.build ||
    (!connection.management && !row?.build && !observed)) ? engineRelease : undefined;
  const version = (live && observed) || display(pinned?.engine) || observed;
  const upstream = version ? version.replace(/^radiance-(?=\d)/i, "Radiance ") : fallback || "Unknown";
  const native = display(statsVersion);
  if (native && upstream !== "Radiance " + native) {
    return { engine: "Unknown", upstream: "Radiance " + native, adapter };
  }
  const configured = !row?.build && !observed && !native ? engineRelease : undefined;
  const engine = live || display((pinned ?? configured)?.deployment) || "Unknown";
  return { engine, upstream, adapter };
}

export function engineLabel(worker, row) {
  const identity = workerIdentity(worker, row);
  return identity.engine === "Unknown" ? identity.upstream : identity.engine;
}

// An HTTP error proves we reached an endpoint. A malformed snapshot or
// ambiguous model list cannot establish either a disconnection or a load.
async function observeChat(worker, modelId, fetchImpl) {
  let connected = false;
  const snapshot = await readChatStatus(connection.origin, worker, async (...args) => {
    const response = await fetchImpl(...args);
    connected = true;
    return response;
  });
  const status = chatStatus(snapshot, worker, modelId);
  if (!connected && !snapshot) status.text = connection.management ? "aimgr unreachable" : "Relay unreachable";
  return { status, snapshot };
}

// Always take a fresh observation for submission, even during the footer's
// brief grace period. A saved preference never proves a worker is running.
export async function requireLoadedChat(model, signal, fetchImpl = fetch, observe) {
  const entry = managedChatFor(model);
  if (!entry) return;
  if (!chatProfile(model)) throw new Error("The selected model does not match the installed aimgr profile.");
  signal?.throwIfAborted();
  const { status, snapshot } = await observeChat(entry.worker, model.id, fetchImpl);
  signal?.throwIfAborted();
  observe?.(status);
  const { state, ready, text } = status;
  const selected = snapshot?.worker_status?.[entry.worker];
  if (ready) return;
  const owners = gpuWorkers(snapshot, state === "mismatch" ? undefined : entry.worker);
  const uncertain = state === "unknown" || state === "unreachable";
  const empty = uncertain ? "Unknown" : "None";
  const engines = owners.map(([key, row]) => engineLabel(key, row));
  const models = owners.map(([key, row]) => workerModelId(key, row) || workerNames.get(key) || display(key));
  const instruction = uncertain ? "Cannot verify GPU status. Check /backend status, then retry." :
    changing.has(state) ? "Wait for the GPU transition to finish, then retry." :
      "Run /load to load the selected model onto the GPU, then resend your message.";
  throw new Error([
    "Selected model: " + entry.id + " · " + (modelStates.get(state) ?? (state === "mismatch" ? "Unloaded" : text)),
    "Required engine: " + engineLabel(entry.worker, selected),
    "Loaded engine: " + (engines.join(", ") || empty),
    "Loaded model: " + (models.join(", ") || empty),
    instruction,
  ].join("\n"));
}

export function workerFooter(gateway, selected) {
  if (!gateway) return;
  return chatStatus(gateway, selected).text;
}

// Each session has a single owner for the coloured name and trailing status.
// Engine extensions contribute activity and transport evidence, never extra
// messages. A new selection invalidates every outstanding observation.
function watchStatus(ctx, model, worker, fetchImpl, onStatus) {
  const ui = ctx.ui;
  let disposed = false, revision = 0, pending = false, retry, operation, transport, activity;
  let working = ctx.isIdle?.() === false, current, lostAt;
  const waiting = text => ({ tone: "warning", text });
  function render() {
    let value = current ?? waiting();
    if (operation === "unload") value = waiting("Unloading");
    else if (operation === "load" && !changing.has(value.state)) {
      value = waiting(value.text?.startsWith("Loaded: ") ? "Waiting for GPU" : "Loading");
    } else if (transport && (value.ready || value.state === "unknown")) value = waiting(transport);
    else if (value.ready) value = { tone: "dim", text: working ? undefined : activity || value.text };
    ui.setModelStatus?.(model, value);
  }
  function schedule(ms) {
    clearTimeout(retry);
    retry = setTimeout(refresh, ms);
    retry.unref?.();
  }
  function accept(status, authoritative = false) {
    clearTimeout(retry);
    const uncertain = status.state === "unknown" || status.state === "unreachable";
    if (uncertain && current && !authoritative) {
      lostAt ??= Date.now();
      const grace = 1500 - (Date.now() - lostAt);
      if (grace > 0) { schedule(grace); return; }
    }
    lostAt = undefined;
    current = status;
    if (!status.ready) activity = undefined;
    onStatus(status);
    render();
    if (operation || changing.has(status.state)) schedule(750);
  }
  async function refresh() {
    if (disposed || pending) return;
    pending = true;
    const started = revision;
    try {
      const { status } = await observeChat(worker, model.id, fetchImpl);
      if (disposed || revision !== started) return;
      accept(status);
    } finally {
      pending = false;
      if (!disposed && started !== revision && (!current || operation)) void refresh();
    }
  }
  function update(event) {
    if (disposed || !event || (event.model && (event.model.id !== model.id || event.model.provider !== model.provider))) return;
    if ("working" in event) {
      working = event.working;
      activity = undefined;
      if (!working && current?.ready) {
        current = { ...current, text: undefined };
        void refresh();
      }
    }
    if ("activity" in event) activity = event.activity;
    if ("transport" in event) transport = event.transport;
    if ("operation" in event) {
      operation = event.operation;
      revision++;
      clearTimeout(retry);
      if (operation) schedule(300);
      else {
        current = undefined;
        activity = undefined;
        void refresh();
      }
    }
    if (event.status) {
      revision++;
      accept(event.status, true);
    } else render();
  }
  const timer = setInterval(refresh, 5000);
  timer.unref?.();
  render();
  void refresh();
  return { update, stop() {
    disposed = true;
    clearInterval(timer);
    clearTimeout(retry);
    ui.setModelStatus?.(model, undefined);
  } };
}

export function installChatFooter(pi, fetchImpl = fetch) {
  let stop, meter, monitor;
  pi.events?.on?.(CHAT_STATUS_EVENT, event => monitor?.update(event));
  pi.on("agent_start", () => monitor?.update({ working: true }));
  pi.on("agent_end", () => monitor?.update({ working: false }));
  const resetCache = () => meter?.clear();
  pi.on("before_provider_request", ({ payload }) => meter?.begin(payload));
  pi.on("message_update", ({ assistantMessageEvent: update }) => {
    if (!meter?.open) return;
    const sample = update?.[PROMPT_PROGRESS];
    if (sample) meter.progress(sample);
    // A prefill frame can also emit usage for only the processed portion.
    // Retain the full prompt measurement until generation begins.
    else if (update?.partial?.usage?.output > 0) meter.usage(update.partial.usage, false, streamKvCache(update.partial));
  });
  pi.on("message_end", ({ message }) => {
    if (!meter?.open || message?.role !== "assistant") return;
    meter.usage(message.usage, true, streamKvCache(message));
    meter.open = false;
  });
  pi.on("session_before_compact", resetCache);
  pi.on("session_compact", resetCache);
  function bind(event, ctx) {
    stop?.();
    stop = undefined;
    const model = event?.model ?? ctx.model;
    const profile = chatProfile(model);
    if (ctx.mode !== "tui" || !profile) return;
    const origin = localTelemetryOrigin(model);
    if (!origin || (!connection.management && !relayOrigin(origin))) return;
    let disposed = false, lastCache, onStatus;
    const cacheKey = model.provider + "-cache-residency";
    const ui = ctx.ui;
    monitor = watchStatus(ctx, model, profile.managedBackend, fetchImpl, status => onStatus?.(status));
    stop = () => {
      disposed = true;
      monitor.stop();
      monitor = undefined;
      if (meter) setCache(undefined);
      meter = undefined;
    };
    // Only stream-based models need this cache meter. Other adapters retain
    // their own measured KV counters, separate from model readiness.
    if (profile.managedConnection !== "aimgr-chat") return;
    const setCache = text => {
      if (text !== lastCache) ui.setStatus(cacheKey, text);
      lastCache = text;
    };
    const unknown = formatRequestCache(ui.theme, undefined, undefined, false);
    meter = {
      open: false,
      clear() { this.sequence = (this.sequence ?? 0) + 1; this.open = false; setCache(unknown); },
      begin(payload) {
        this.progressSeen = false;
        this.diskPrefix = undefined;
        this.sequence = (this.sequence ?? 0) + 1;
        this.decoded = undefined;
        this.open = payload?.model === model.id && payload.stream === true;
        setCache(this.open ? formatRequestCache(ui.theme) : unknown);
        if (!this.open || !profile.diskSnapshots) return;
        const session_id = nativeSessionLabel(ctx);
        if (!session_id) return;
        const { messages, tools, chat_template_kwargs } = payload;
        const sequence = this.sequence;
        const preview = { model: model.id, messages, tools, chat_template_kwargs, session_id };
        void fetchImpl(chatUrl(origin, "preview"), {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify(preview), signal: AbortSignal.timeout(1800), redirect: "error",
        }).then(response => readCacheReusePreviewResult(response)).then(value => {
          if (disposed || !this.open || this.sequence !== sequence || this.progressSeen || this.decoded || !value) return;
          const { input_tokens: total, matched_tokens: matched, disk_saved_tokens: diskSaved,
            vram_tokens: gpu, ram_tokens: ram } = value;
          if (matched === null && Number.isSafeInteger(total) && total > 0 && total <= profile.contextWindow &&
              Number.isSafeInteger(diskSaved) && diskSaved >= 0 && diskSaved <= total &&
              value.disk_prefix_tokens === diskSaved) {
            // A recognised disk prefix cannot tell us what's already resident.
            this.diskPrefix = { total, diskSaved };
            setCache(formatRequestCache(ui.theme, { diskSaved }));
            return;
          }
          if (![total, matched, diskSaved, gpu, ram].every(n => Number.isSafeInteger(n) && n >= 0) ||
              total > profile.contextWindow || matched > total || gpu + ram > matched || diskSaved > total) return;
          setCache(formatRequestCache(ui.theme, { gpu, ram, diskSaved, disk: matched - gpu - ram, cold: total - matched }));
        }).catch(() => {});
        return { ...payload, session_id };
      },
      progress({ cache, processed, total }) {
        if (this.decoded || !Number.isSafeInteger(cache) || cache < 0 || cache > processed) return;
        const reading = measureStreamCache(profile, total, processed);
        if (reading && this.diskPrefix?.total === total) reading.diskSaved = this.diskPrefix.diskSaved;
        if (reading) { this.progressSeen = true; setCache(formatRequestCache(ui.theme, reading)); }
      },
      usage(usage, done, kv) {
        const reading = measureDecodedPrompt(profile, usage, kv);
        if (!done && reading && reading.diskSaved === undefined &&
            this.diskPrefix?.total === usage.input + usage.cacheRead + usage.cacheWrite) {
          reading.diskSaved = this.diskPrefix.diskSaved;
        }
        if (done) setCache(formatRequestCache(ui.theme, undefined, reading, false));
        // Most decode events repeat exactly the same input count.
        else if (reading && (!this.decoded || this.decoded.gpu !== reading.gpu || this.decoded.ram !== reading.ram || this.decoded.disk !== reading.disk)) {
          this.decoded = reading;
          setCache(formatRequestCache(ui.theme, reading));
        }
      },
    };
    // Restore only a measured result from this branch, never an assumed cache hit.
    const branch = ctx.sessionManager?.getBranch?.();
    const recent = branch?.findLast(row => row.type === "compaction" ||
      (row.type === "message" && row.message?.role === "assistant"))?.message;
    const recentUsage = recent?.provider === model.provider && recent.model === model.id ? recent.usage : undefined;
    let first = true;
    onStatus = status => {
      if (!meter.open) {
        if (!status.ready) setCache(undefined);
        else if (first && lastCache === undefined) meter.usage(recentUsage, true);
        else if (lastCache === undefined) setCache(unknown);
      }
      first = false;
    };
  }
  for (const event of ["session_start", "session_switch", "model_select"]) pi.on(event, bind);
  pi.on("session_shutdown", () => { stop?.(); stop = undefined; });
}
