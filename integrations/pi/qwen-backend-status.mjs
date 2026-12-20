import { workerIdentity, workerNames, modelStates, workerStateFor, gpuWorkers, expectedInactivity, relayOrigin } from "./aimgr-status.mjs";
import { chatUrl } from "./qwen-api.mjs";
import { constants, closeSync, openSync, fstatSync, readSync } from "node:fs";
import { join } from "node:path";
import { readRadianceConnection } from "./qwen-radiance-connection.mjs";
import { radianceChatIdentity } from "./qwen-radiance-identity.mjs";
import { parseCombinedTelemetry, parseSchedulerSample, schedulerStatusForChat } from "./qwen-radiance-scheduler-telemetry.mjs";
import { parseResidencySample, cacheBreakdown } from "./qwen-cache-residency.mjs";
import { parseTemperatureSample } from "./qwen-gpu-temperature.mjs";

const integer = (value) => Number.isSafeInteger(value) && value >= 0;
const finite = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;
const count = (value) => integer(value) ? value.toLocaleString("en-GB") : "unknown";
export const statusLabel = (value, limit = 180) => typeof value === "string" ? value
  .replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g, "")
  .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f]/g, " ")
  .replace(/\s+/g, " ").trim().slice(0, limit) : "unknown";
const seconds = (value) => finite(value) ? `${value.toFixed(1)}s` : "unknown";
const bytes = (value) => integer(value) ? `${(value / 1024 ** 3).toFixed(1)} GiB` : "unknown";
const timestamp = (value) => integer(value) && value <= 8.64e15 ? new Date(value).toISOString() : "unknown";
const age = (at, now) => integer(at) && at <= now + 1000 ? `${seconds(Math.max(0, now - at) / 1000)} old` : "age unknown";

// A command-scoped read reuses the existing recorder's files. It never starts a
// second telemetry monitor, reads message bodies, or changes the active context.
function localJson(path, maxBytes = 2_097_152) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid() || (info.mode & 0o022) || info.size > maxBytes) return;
    const buffer = Buffer.alloc(Math.min(maxBytes + 1, info.size + 1));
    const size = readSync(fd, buffer, 0, buffer.length, 0);
    if (size !== info.size || size > maxBytes) return;
    return JSON.parse(buffer.subarray(0, size).toString("utf8"));
  } catch { return; } finally { if (fd !== undefined) closeSync(fd); }
}

export function readBackendTelemetry(ctx, { env = process.env, now = Date.now(), read = localJson } = {}) {
  const directory = env.QWEN_RADIANCE_GPU_TEMPERATURE_STATE;
  if (!directory?.startsWith("/")) return {};
  const result = {};
  let chat, combined;
  try { chat = radianceChatIdentity(ctx); } catch { /* Unsaved sessions have no cache identity. */ }
  try { combined = parseCombinedTelemetry(JSON.stringify(read(join(directory, "telemetry-v1.json"))), now); } catch { /* Some launchers use the standalone feeds. */ }
  const schedulerCandidates = [combined && { schema: "urn:qwen-r9700:scheduler-telemetry:v2", observed_at_ms: combined.observed_at_ms,
    backend: { scheduler: combined.scheduler, worker: combined.worker } }, read(join(directory, "scheduler-v2.json")), read(join(directory, "scheduler.json"))];
  for (const candidate of schedulerCandidates) {
    try {
      const scheduler = parseSchedulerSample(JSON.stringify(candidate), now);
      result.scheduler = { observed_at_ms: Math.min(candidate.observed_at_ms, Math.floor(scheduler.updated_at * 1000)),
        active: scheduler.requests.filter((row) => row.state === "running").length,
        queued: scheduler.requests.filter((row) => row.state === "queued").length,
        paused: scheduler.requests.filter((row) => row.state === "paused").length,
        ...(chat ? { own: schedulerStatusForChat(scheduler, chat).request ?? null } : {}) };
      break;
    } catch { /* Another authenticated, fresh feed may still be available. */ }
  }
  if (chat) for (const candidate of [combined?.cache, read(join(directory, "cache-residency-v2.json")), read(join(directory, "cache-residency.json"))]) {
    try {
      const sample = parseResidencySample(JSON.stringify(candidate), env.QWEN_RADIANCE_CACHE_ABI, now);
      result.cache = { ...cacheBreakdown(sample, chat, ctx.getContextUsage?.()?.tokens), observed_at_ms: sample.observed_at_ms };
      break;
    } catch { /* Do not promote stale or incompatible cache data. */ }
  }
  for (const candidate of [combined?.temperature, read(join(directory, "sample.json"))]) {
    try { result.temperature = parseTemperatureSample(JSON.stringify(candidate), now); break; } catch { /* Missing temperature does not hide cache/scheduler status. */ }
  }
  return result;
}

async function probeApi(model, fetcher, signal) {
  let url;
  try {
    url = new URL(model?.baseUrl);
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || !['http:', 'https:'].includes(url.protocol) ||
      url.username || url.password || url.search || url.hash || !/^\/v1\/?$/.test(url.pathname)) return { status: "not_probed" };
    const options = { method: "GET", signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(1500)]) : AbortSignal.timeout(1500), redirect: "error" };
    // The shared gateway otherwise defaults to the currently resident worker.
    const query = model.id ? "?" + new URLSearchParams({ model: model.id }) : "";
    const health = await fetcher(chatUrl(url, "health") + query, options);
    await health.body?.cancel();
    if (!health.ok) return { status: "unhealthy", http_status: health.status };
    const response = await fetcher(chatUrl(url, "models") + query, options);
    if (!response.ok || !response.body) return { status: "models_unavailable" };
    const reader = response.body.getReader(), chunks = [];
    let size = 0;
    try {
      while (true) {
        const item = await reader.read();
        if (item.done) break;
        size += item.value.byteLength;
        if (size > 65_536) { await reader.cancel(); return { status: "models_unavailable" }; }
        chunks.push(Buffer.from(item.value));
      }
    } finally { reader.releaseLock(); }
    const models = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return { status: Array.isArray(models?.data) && models.data.length === 1 && models.data[0]?.id === model?.id ? "verified" : "model_mismatch" };
  } catch { signal?.throwIfAborted(); return { status: "unreachable" }; }
}

function localIncident(ctx) {
  try {
    // Only selected-branch custom diagnostic records are considered. No message
    // text or traceback is read or copied into a status display.
    const entries = ctx.sessionManager?.getBranch?.();
    if (!Array.isArray(entries)) return;
    for (const entry of [...entries].reverse()) {
      if (entry.type !== "custom" || !["qwen-radiance-backend-error-v1", "qwen-radiance-transport-error-v1"].includes(entry.customType)) continue;
      const data = entry.data;
      const incident = data?.incident ?? data?.backend_report?.incident;
      if (integer(incident?.timestamp)) return { timestamp: incident.timestamp, summary: statusLabel(incident.summary, 220), source: "backend diagnostic" };
      if (entry.customType === "qwen-radiance-transport-error-v1" && integer(data?.timestamp)) return { timestamp: data.failed_at ?? data.timestamp,
        summary: data.causes?.map((item) => statusLabel(item.code, 40)).filter((item) => item !== "unknown").join(" → ") || "Transport request failed",
        source: "this chat's connection" };
    }
  } catch { /* Missing diagnostic metadata is not itself a failed request. */ }
}

export async function readBackendLocalStatus(ctx, { env = process.env, now = Date.now, readConnection = readRadianceConnection,
  telemetry = readBackendTelemetry, fetcher = fetch } = {}) {
  const clock = typeof now === "function" ? now : () => now;
  let connection, connectionInvalid = false;
  try { connection = await readConnection({ path: env.QWEN_RADIANCE_CONNECTION_STATE, now: clock }); } catch { connectionInvalid = true; }
  const api = connection && connection.state !== "ready" || connectionInvalid ? { status: "offline" } : await probeApi(ctx.model, fetcher, ctx.signal);
  const observed = clock();
  return { observed_at_ms: observed, host: env.QWEN_RADIANCE_CACHE_HOST || "ai", connection, connectionInvalid, api,
    endpoint: ctx.model?.baseUrl, expected_model: ctx.model?.id, telemetry: telemetry(ctx, { env, now: observed }), incident: localIncident(ctx) };
}

function resourcesText(resources) {
  if (!resources) return "Resources: unavailable";
  const gpu = resources.gpu, ram = resources.ram, parts = [];
  if (gpu) {
    const degrees = (value) => integer(value) ? `${(value / 1000).toFixed(1)}°C` : "unknown";
    parts.push(`GPU junction ${degrees(gpu.junction_millicelsius)}, edge ${degrees(gpu.edge_millicelsius)}`);
    if (finite(gpu.utilization_percent)) parts.push(`load ${gpu.utilization_percent}%`);
    if (finite(gpu.fan_percent)) parts.push(`fan ${gpu.fan_percent}%`);
    parts.push(`VRAM ${bytes(gpu.vram_used_bytes)} / ${bytes(gpu.vram_total_bytes)}`);
  }
  if (ram) parts.push(`RAM ${bytes(ram.used_bytes)} / ${bytes(ram.total_bytes)} (${bytes(ram.available_bytes)} available)`);
  return `Resources: ${parts.join(" · ") || "unavailable"}`;
}

function reportLines(report, selectedModel) {
  const lines = [];
  if (finite(report.uptime_seconds)) lines.push(`Uptime: ${seconds(report.uptime_seconds)}`);
  if (report.operation) lines.push(`Lifecycle: ${statusLabel(report.operation.action)} ${statusLabel(report.operation.status)} · ${statusLabel(report.operation.stage, 240)}` +
    (finite(report.operation_elapsed_seconds) ? ` · ${seconds(report.operation_elapsed_seconds)} elapsed` : "") +
    (finite(report.operation_age_seconds) ? ` · updated ${seconds(report.operation_age_seconds)} ago` : ""));
  if (Array.isArray(report.issues) && report.issues.length) lines.push(`Host issues: ${report.issues.slice(0, 6).map((issue) => statusLabel(issue, 80).replaceAll("_", " ")).join(" · ")}`);
  const release = report.release, expected = release?.expected, observed = release?.observed;
  if (!selectedModel) {
    lines.push(`Model: ${observed?.model ? statusLabel(observed.model) : report.ready ? "API ready; model identity unavailable" : "not observed"}` +
      (expected?.model ? ` · expected ${statusLabel(expected.model)}` : ""));
  } else if (observed?.model && observed.model !== selectedModel) {
    lines.push(`Model mismatch: worker reports ${statusLabel(observed.model)}`);
  } else if (report.ready && !observed?.model) {
    lines.push("Worker identity: unavailable");
  }
  const identity = (value) => [value?.image && `image ${statusLabel(value.image, 100)}`,
    (value?.runtime_abi || value?.runtime_abi_prefix) && `runtime ${statusLabel(value.runtime_abi || value.runtime_abi_prefix, 12)}`,
    value?.data_abi && `cache ${statusLabel(value.data_abi, 12)}`].filter(Boolean).join(" · ");
  lines.push(`Release: ${report.pinned === true ? "matches pinned container configuration" : report.pinned === false ? "configuration mismatch" : "verification unavailable"}` +
    (observed ? ` · ${identity(observed) || "identity unavailable"}` : ""));
  if (expected) lines.push(`Expected release: ${identity(expected) || "identity unavailable"}`);
  lines.push(resourcesText(report.resources));
  const scheduler = report.telemetry?.scheduler;
  if (scheduler?.status === "current") lines.push(`Requests: ${count(scheduler.active_requests)} active · ${count(scheduler.queued_requests)} queued` +
    (integer(scheduler.generating_requests) ? ` · ${count(scheduler.generating_requests)} generating` : "") +
    (finite(scheduler.age_seconds) ? ` · sample ${seconds(scheduler.age_seconds)} old` : ""));
  else if (scheduler?.status) lines.push(`Requests: ${statusLabel(scheduler.status)}${finite(scheduler.age_seconds) ? ` · sample ${seconds(scheduler.age_seconds)} old` : ""}`);
  else if (integer(report.active_requests)) lines.push(`Requests: ${count(report.active_requests)} active · ${count(report.queued_requests)} queued`);
  else lines.push("Requests: unavailable");
  return lines;
}

function colourStatusLines(lines, theme) {
  if (typeof theme?.fg !== "function") return lines.join("\n");
  const colour = (role, value) => theme.fg(role, value);
  const severity = (value, label) => {
    if (/^Last (?:known|observed)\b/.test(label) || /^Request incidents$/.test(label)) return "dim";
    if (/^(?:Expected (?:model|release)|Local endpoint)$/.test(label) || /^(?:host|image|runtime|cache|expected) /.test(value)) return "accent";
    if (label === "Requests" && /^0 (queued|paused)$/.test(value)) return "dim";
    if (label === "Model" && /^(Inactive|Unloaded|Parked|Draining|Loading|Starting|Stopping|Unloading)$/.test(value)) return "dim";
    if (/^(?:Latest .*failure|Latest recorded request incident|Control issue|Host issues)$/.test(label) || /\b(?:failed|failure|mismatch|error)\b/i.test(value)) return "error";
    if (/\b(?:offline|unloaded|stopped|unknown|unavailable|unreachable|stale|pending|queued|paused|starting|stopping|waiting)\b|\bnot (?:ready|current|observed|managed)\b/i.test(value)) return "warning";
    if (/\b(?:online|loaded|idle|generating|transcribing|processing|running|ready|reachable|authenticated|verified|complete|matches)\b/i.test(value)) return "success";
    if (/\b(?:old|ago|elapsed|attempt|sample|no successful connection recorded)\b/i.test(value)) return "dim";
    return "accent";
  };
  return lines.map((line) => {
    const colon = line.indexOf(":");
    if (colon === -1) return colour("accent", line);
    const label = line.slice(0, colon), value = line.slice(colon + 1);
    const heading = colour("text", `${label}:`);
    const body = value.split(/( · )/).map((part) => part === " · " ? colour("dim", part) : colour(severity(part.trim(), label), part)).join("");
    return (typeof theme.bold === "function" ? theme.bold(heading) : heading) + body;
  }).join("\n");
}

function managerLines(profile, modelId, gateway, observed, stats, connection) {
  const selected = profile.managedBackend;
  const workers = gateway?.worker_status;
  const current = workers?.[selected];
  const identity = workerIdentity(selected, current, stats?.version);
  const workerState = workerStateFor(gateway, selected);
  let lifecycle = observed ?? workerState;
  if (lifecycle === "ready" && ["ready", "generating"].includes(workerState)) {
    if (integer(current.in_flight)) lifecycle = current.in_flight ? "generating" : "idle";
    else if (workerState === "generating") lifecycle = "generating";
  }
  const owners = [];
  for (const [name, row] of gpuWorkers(gateway, selected)) {
    const state = workerStateFor(gateway, name);
    const busy = row.kind === "chat" && integer(row.in_flight) ? row.in_flight > 0 : row.executing_gpu === true || state === "generating";
    const work = row.kind === "transcription" ? "Transcribing" : row.kind === "chat" ? "Generating" : "Processing";
    const phase = busy ? work : (integer(row.in_flight) || row.executing_gpu === false || state === "idle") ? "Idle" : "Loaded";
    const usage = integer(row.resident_gpu_bytes) && row.resident_gpu_bytes > 0
      ? ` · ${(row.resident_gpu_bytes / 2 ** 30).toFixed(2)} GiB` : "";
    owners.push(`${workerNames.get(name) ?? statusLabel(name)} · ${phase}${usage}`);
  }
  const cards = Array.isArray(stats?.cards) ? stats.cards.map(card => card?.name)
    .filter(name => typeof name === "string" && name.trim()).map(name => statusLabel(name)) : [];
  return [
    `Backend: aimgr · ${gateway ? "Online" : connection ?? "Status unknown"}`,
    `Engine: ${statusLabel(identity.engine)}`,
    ...(identity.deployment ? [`Deployment: ${statusLabel(identity.deployment)}`] : []),
    `Model: ${statusLabel(modelId || profile.managedLabel)} · ${modelStates.get(lifecycle) ?? "Unknown"}`,
    ...(cards.length ? [`GPU: ${cards.join(", ")}`] : []),
    ...(owners.length ? [`GPU ${owners.length > 1 ? "workers" : "owner"}: ${owners.join(" / ")}`] : []),
  ];
}

// Prefer model-scoped health. A manager snapshot can explain an unavailable
// worker, but must never mask transport errors or a model identity mismatch.
export function workerFallback(health, gateway, worker) {
  if (health?.apiAvailable || ![502, 503].includes(health?.httpStatus)) return;
  const state = workerStateFor(gateway, worker);
  if (expectedInactivity(state) || state === "failed") return state;
}

export function chatBackendDetails(ctx, profile, gateway, endpoint) {
  const worker = profile.managedBackend;
  const lines = managerLines(profile, ctx.model.id, gateway);
  const state = workerStateFor(gateway, worker);
  const connected = gateway?.listingOnly ? "Chat API reachable" : gateway ? "Manager reachable" : "Status unavailable";
  lines.push("Connection: " + statusLabel(endpoint) + " · " + connected);
  if (state === "failed") lines.push("The selected worker failed. Check aimgr status.");
  return colourStatusLines(lines, ctx.ui.theme);
}

export function nativeBackendDetails(ctx, { profile, origin, route, health, stats, telemetry: gateway, controller, now }) {
  const { model } = ctx;
  const worker = profile.managedBackend;
  const resolved = health?.modelState ?? workerFallback(health, gateway, worker);

  const ready = health?.apiAvailable && !health.modelState;
  const matched = ready && stats?.model === model.id;
  const active = matched ? stats.in_flight ?? stats.running ?? gateway?.worker_status?.[worker]?.in_flight : undefined;
  const activity = integer(active) ? (active ? "generating" : "idle") : "ready";
  const connection = health?.apiAvailable ? "API reachable" :
    health?.httpStatus ? "Status unknown" : "Unreachable";
  const lines = managerLines(profile, model.id, gateway, ready ? activity : resolved, matched ? stats : undefined, connection);
  const api = resolved ? (health?.apiAvailable ? "API reachable" : gateway?.listingOnly ? "Chat API reachable" : "Manager reachable") :
    health?.text?.replace(/^Backend API/, "API") ?? "API not configured";
  const endpoint = route || origin;
  lines.push(`Connection: ${endpoint ? endpoint + " · " : ""}${api}`);
  if (!ready && !resolved && controller) lines.push(`Lifecycle: ${controller}`);

  // Gateway request counts include control operations. Only model-scoped worker
  // stats describe the inference queue, and only while that worker is ready.
  if (matched) {
    const timing = [];
    if (integer(stats.uptime_s)) {
      const uptime = stats.uptime_s;
      timing.push(`${Math.floor(uptime / 3600)}h ${Math.floor(uptime / 60) % 60}m ${uptime % 60}s`);
    }
    if (finite(stats.startup_s)) timing.push(`startup ${seconds(stats.startup_s)}`);
    if (timing.length) lines.push(`Uptime: ${timing.join(" · ")}`);
    lines.push(`Requests: ${count(stats.running)} running · ${count(stats.waiting)} queued · ${count(stats.preempted)} paused`);
    // Rates can linger after a request ends or round to zero during startup.
    if (activity === "generating" && [stats.prefill_tps, stats.decode_tps].some(value => finite(value) && value.toFixed(1) !== "0.0")) {
      const rate = value => finite(value) ? `${value.toFixed(1)} tok/s` : "unknown";
      lines.push(`Throughput: prefill ${rate(stats.prefill_tps)} · generation ${rate(stats.decode_tps)}`);
    }
    lines.push(`Worker KV cache: ${count(stats.kv_tokens_used)} / ${count(stats.kv_tokens_max)} tokens · ${bytes(stats.kv_bytes_used)} / ${bytes(stats.kv_bytes_total)}`);
  } else if (ready) {
    lines.push(stats?.model && stats.model !== model.id ? "Worker stats: model mismatch" : "Worker stats: unavailable");
  }
  const gpu = gateway?.hardware;
  if (integer(gpu?.observed_at_ms)) {
    const fresh = now - gpu.observed_at_ms <= 5000 && gpu.observed_at_ms <= now + 1000;
    if (!fresh) lines.push(`Resources: stale GPU sample (${age(gpu.observed_at_ms, now)})`);
  }
  const incident = localIncident(ctx);
  if (incident) lines.push(`Latest recorded request incident: ${incident.summary} · ${timestamp(incident.timestamp)} · /backend-error for details`);
  if (["cold", "parked", "failed"].includes(resolved) && !relayOrigin(origin)) lines.push("Use /load to load the selected model.");
  return colourStatusLines(lines.map(line => statusLabel(line, 700)), ctx.ui.theme);
}

export function backendStatusDetails({ profile, modelId, gateway, route, report, local = {}, lastKnown, error, now = Date.now(), theme } = {}) {
  const lines = [], host = statusLabel(local.host || "ai"), connection = local.connection;
  const current = report && report.host_control?.reachable !== false;
  const stopped = current && report.state === "stopped" && report.running === false;
  const backendUnknown = current && report.running === null;
  const selectedModel = profile?.managedBackend && (modelId || local.expected_model || report?.release?.expected?.model);
  if (profile?.managedBackend) {
    lines.push(...managerLines(profile, selectedModel, gateway, current && !backendUnknown ? report.state : undefined));
    if (backendUnknown) lines.push("Model service: host reachable, container inspection unavailable");
    else if (!current) lines.push("Model service: host status unavailable");
  } else lines.push(backendUnknown ? "Backend: unknown (host reachable; container inspection unavailable)" :
    current ? `Backend: ${statusLabel(report.state)}${stopped ? " (confirmed stopped)" : ""}` :
      "Backend: unknown (host status unavailable; a connection failure does not confirm a stopped backend)");
  const localStale = integer(local.observed_at_ms) && now - local.observed_at_ms > 3000;
  const connectionStale = integer(connection?.updated_at_unix_ms) && now - connection.updated_at_unix_ms > 3000;
  const tunnel = connection ? connection.state === "ready" ? `${connectionStale || stopped ? "last authenticated" : "authenticated"}${connectionStale ? ` (${age(connection.updated_at_unix_ms, now)})` : ""}` :
    statusLabel(connection.state) : local.connectionInvalid ? "receipt missing or stale" : "not managed by this launcher";
  const api = { verified: "ready; expected model verified", offline: "offline", unreachable: "unreachable", unhealthy: "not ready",
    model_mismatch: "model mismatch", models_unavailable: "model identity unavailable", not_probed: "not probed" }[local.api?.status] || "unknown";
  if (route && current && !stopped && !localStale && !connectionStale && connection?.state === "ready" && local.api?.status === "verified") {
    lines.push("Connection: " + route + " · API ready");
  } else {
    lines.push(`Connection: host ${host} · control ${current ? "reachable" : "unavailable"} · tunnel ${tunnel} · ` +
      `API ${localStale || stopped ? `last probe ${api} (${age(local.observed_at_ms, now)}; not current)` : api}`);
    if (route) lines.push("Route: " + route);
    else if (local.endpoint) {
      try { const endpoint = new URL(local.endpoint); lines.push(`Local endpoint: ${statusLabel(endpoint.origin)}`); } catch { /* Ignore invalid endpoint metadata. */ }
    }
  }
  if (current) lines.push(...reportLines(report, selectedModel));
  else {
    if (!selectedModel && local.expected_model) lines.push(`Expected model: ${statusLabel(local.expected_model)}`);
    if (lastKnown?.report) lines.push(`Last known host snapshot: ${age(lastKnown.observed_at_ms, now)}; not current`,
      `Last known backend: ${statusLabel(lastKnown.report.state)}`, ...reportLines(lastKnown.report, selectedModel).map((line) => `Last known ${line[0].toLowerCase()}${line.slice(1)}`));
    else lines.push("Host snapshot: none recorded in this Pi process");
    if (report?.resources) lines.push(resourcesText(report.resources));
  }
  const telemetry = local.telemetry || {}, scheduler = telemetry.scheduler;
  if (scheduler) {
    if (!current) lines.push(`Local scheduler: ${count(scheduler.active)} active · ${count(scheduler.queued)} queued · ${count(scheduler.paused)} paused · ${age(scheduler.observed_at_ms, now)}`);
    const fresh = !stopped && integer(scheduler.observed_at_ms) && now - scheduler.observed_at_ms <= 5000 && scheduler.observed_at_ms <= now + 1000;
    lines.push(`This chat: ${stopped ? "no active request (backend confirmed stopped); last scheduler record" : scheduler.own ? `${fresh ? "observed" : "last observed"} ${statusLabel(scheduler.own.state)} request (submitted)` : "no active request observed; prior submission unknown"}` +
      `${scheduler.own?.state === "queued" ? "; exact queue position unavailable" : ""} · scheduler ${age(scheduler.observed_at_ms, now)}`);
  } else lines.push("This chat: request admission unknown (scheduler telemetry unavailable)");
  const cache = telemetry.cache;
  lines.push(cache ? `${stopped ? "Last observed cache (backend stopped; not live)" : "This chat's cache"}: VRAM ${count(cache.gpu)} · RAM ${count(cache.ram)} · disk backup ${count(cache.diskSaved)} · cold ${count(cache.cold)} tokens · ${age(cache.observed_at_ms, now)}` : "This chat's cache: unavailable");
  if (!current && telemetry.temperature) lines.push(`Local hardware sample: ${resourcesText({ gpu: telemetry.temperature }).replace(/^Resources: /, "")} · ${age(telemetry.temperature.observed_at_ms, now)}`);
  if (connection) {
    lines.push(`Reconnect: ${statusLabel(connection.stage)}${integer(connection.connection_attempt) ? ` · attempt ${connection.connection_attempt}` : ""}` +
      (integer(connection.next_retry_at_unix_ms) ? ` · retry in ${seconds(Math.max(0, connection.next_retry_at_unix_ms - now) / 1000)}` : "") +
      (integer(connection.last_ready_at_unix_ms) ? ` · last successful readiness check ${age(connection.last_ready_at_unix_ms, now)}` : " · no successful connection recorded"));
    if (connection.error) lines.push(`Connection issue: ${statusLabel(connection.error, 240)}`);
  } else lines.push("Reconnect: no managed connection worker");
  if (error) lines.push(`Control issue: ${statusLabel(error.message ?? error, 240)}`);
  const incident = local.incident;
  const failure = report?.operation?.status === "failed" ? report.operation : report?.last_failure;
  if (failure) lines.push(`Latest lifecycle failure: ${statusLabel(failure.action)} · ${statusLabel(failure.error || failure.summary, 240)}` +
    (finite(failure.finished_at ?? failure.started_at ?? failure.updated_at) ? ` · ${timestamp(Math.floor((failure.finished_at ?? failure.started_at ?? failure.updated_at) * 1000))}` : ""));
  if (incident) lines.push(`Latest recorded request incident: ${statusLabel(incident.summary, 240)} · ${timestamp(incident.timestamp)} · ${statusLabel(incident.source)} · /backend-error for details`);
  else lines.push("Request incidents: none recorded on this session branch");
  if (stopped) lines.push("Use /load, then retry your request when ready.");
  else if (!current || local.api?.status !== "verified") lines.push("Use /backend status to recheck host control and connection.");
  // Sanitize external fields before applying Pi's trusted theme sequences.
  return colourStatusLines(lines.map((line) => statusLabel(line, 700)), theme);
}
