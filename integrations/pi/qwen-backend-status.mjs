import { chatStatus, workerIdentity, workerModelId, workerNames, modelStates, workerStateFor, deviceDeployments, gpuWorkers, expectedInactivity, relayOrigin } from "./aimgr-status.mjs";
import { chatWorker } from "./aimgr-models.mjs";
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
    if (/^(Requests|Scheduler)$/.test(label) && /^0 (queued|paused)$/.test(value)) return "dim";
    if ((label === "Model" || label === "Status") && /^(Inactive|Unloaded|Parked|Draining|Loading|Starting|Stopping|Unloading)$/.test(value)) return "dim";
    if (/^(?:Latest .*failure|Latest recorded request incident|Control issue|Host issues)$/.test(label) || /\b(?:failed|failure|mismatch|error)\b/i.test(value)) return "error";
    if (/\b(?:offline|unloaded|stopped|unknown|unavailable|unreachable|unconfirmed|stale|pending|queued|paused|starting|stopping|waiting)\b|\bnot (?:ready|current|observed|managed)\b/i.test(value)) return "warning";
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

function engineLines(identity) {
  return [
    `Adapter: ${statusLabel(identity.adapter)}`,
    `Engine: ${statusLabel(identity.engine)}`,
    `Upstream engine: ${statusLabel(identity.upstream)}`,
  ];
}

function duration(value) {
  const t = Math.floor(value);
  return (t >= 3600 ? Math.floor(t / 3600) + "h " : "") + (t >= 60 ? Math.floor(t / 60) % 60 + "m " : "") + t % 60 + "s";
}

const gib = value => (value / 2 ** 30).toFixed(2) + " GiB";
const title = text => text[0].toUpperCase() + text.slice(1);
const group = (lines, label, parts) => {
  const values = parts.filter(Boolean);
  if (values.length) lines.push(label + ": " + values.join(" · "));
};
const fresh = (at, now) => integer(at) && at >= now - 5000 && at <= now + 1000;

function weightFormat(value) {
  // Drop a redundant bit width only when the GGUF format carries the same precision.
  return String(value).replace(/^INT(\d+) · (?=I?Q\1(?:_|$))/i, "");
}

function managerStatus(gateway, connection) {
  if (!gateway) return "aimgr · " + (connection ?? "Status unknown");
  if (gateway.listingOnly) return "aimgr · Chat API reachable";
  const uptime = gateway.manager?.uptime_seconds;
  return "aimgr · Online" + (finite(uptime) ? " · " + duration(uptime) + " uptime" : "");
}

function workerMeasurements(lines, row, sample, gateway, now) {
  if (row.stats_mismatch) lines.push("Worker stats: model mismatch");
  const engine = row.stats_mismatch ? {} : sample.engine_metrics ?? {};
  const running = engine.running ?? row.in_flight ?? sample.active;
  const queues = [engine.waiting, row.waiting, sample.queued].filter(integer);
  // A request can wait at either layer and may be counted at both.
  const queued = queues.length ? Math.max(...queues) : undefined;
  const startup = engine.startup_s ?? row.startup_s;
  if (finite(sample.uptime_seconds)) {
    group(lines, "Uptime", [duration(sample.uptime_seconds), finite(startup) && "startup " + seconds(startup)]);
  } else if (finite(startup)) lines.push("Startup: " + seconds(startup));
  group(lines, "Requests", [
    integer(running) && count(running) + " running",
    integer(queued) && count(queued) + " queued",
    integer(engine.preempted) && count(engine.preempted) + " paused",
  ]);
  if (row.device === "cpu") {
    if (integer(row.rss_bytes) && fresh(gateway.observed_at_ms, now) &&
        (gateway.host?.observed_at_ms === undefined || fresh(gateway.host.observed_at_ms, now))) {
      lines.push("Worker RAM (RSS): " + (row.rss_bytes / 2 ** 20).toFixed(1) + " MiB");
    }
  } else {
    const allocated = row.resident_gpu_bytes ?? sample.resident_gpu_bytes;
    if (integer(allocated)) lines.push("VRAM allocated: " + gib(allocated));
  }
  const waits = gateway.scheduler?.queue;
  if (queued && Array.isArray(waits)) {
    for (const item of waits.filter(q => q?.model_id === row.model_id && integer(q.position)).slice(0, 3)) {
      group(lines, "Queue", ["position " + item.position, finite(item.wait_ms) && "waiting " + seconds(item.wait_ms / 1000)]);
    }
  }
  if (row.stage) group(lines, "Loading", [row.stage, finite(row.stage_elapsed_seconds) && seconds(row.stage_elapsed_seconds) + " elapsed"]);
  if (!running && !queued && finite(row.idle_unload_seconds)) lines.push("Idle unload in: " + duration(row.idle_unload_seconds));
  if ((running || (row.device === "gpu" && row.executing_gpu)) && !row.stage) {
    const jobs = Array.isArray(sample.running) ? sample.running.filter(job => job &&
      (job.observed_at_ms === undefined || fresh(job.observed_at_ms, now))) : [];
    // Only show individual measurements when a single running request owns them.
    const job = jobs.length === 1 && running === 1 ? jobs[0] : {};
    const prefill = job.stage === "prefilling";
    const generation = job.stage === "generating" || job.generated_tokens > 0;
    const prefillRate = engine.prefill_tps ?? (!generation && job.prefill_tps);
    const decodeRate = engine.decode_tps ?? (!prefill && job.generation_tps);
    if (prefill && integer(job.prefilled_tokens) && integer(job.prompt_tokens)) {
      const done = job.prefilled_tokens + (integer(job.cached_tokens) ? job.cached_tokens : 0);
      if (done <= job.prompt_tokens) group(lines, "Prefill", [
        count(done) + " / " + count(job.prompt_tokens) + " tokens",
        integer(job.cached_tokens) && count(job.cached_tokens) + " cached",
      ]);
    }
    group(lines, "Throughput", [
      finite(prefillRate) && prefillRate > 0 && "prefill " + prefillRate.toFixed(1) + " tok/s",
      finite(decodeRate) && decodeRate > 0 && "generation " + decodeRate.toFixed(1) + " tok/s",
    ]);
    const acceptance = job.acceptance_rate_3s ?? engine.acceptance_rate_3s;
    const round = job.last_round_ms ?? engine.last_round_ms;
    if (!prefill) group(lines, "Speculation", [
      finite(acceptance) && acceptance <= 1 && (100 * acceptance).toFixed(1) + "% accepted",
      finite(round) && round > 0 && round.toFixed(1) + " ms/round",
    ]);
  }
  // Request prefix hits and maximum-ever token counts do not measure current KV occupancy.
  group(lines, "Worker KV cache", [
    integer(engine.kv_tokens_used) && count(engine.kv_tokens_used) +
      (integer(engine.kv_tokens_max) ? " / " + count(engine.kv_tokens_max) : "") + " tokens",
    integer(engine.kv_bytes_used) && gib(engine.kv_bytes_used) +
      (integer(engine.kv_bytes_total) ? " / " + gib(engine.kv_bytes_total) : ""),
  ]);
}

function workerDiagnostics(deployment, instance, row, sample) {
  if (row.build) deployment.push((row.engine_revision === row.build ? "Build and engine revision: " : "Build: ") + row.build);
  if (row.engine_revision && row.engine_revision !== row.build) deployment.push("Engine revision: " + row.engine_revision);
  if (row.deployment_revision) deployment.push("Package revision: " + row.deployment_revision);
  if (row.model_revision) deployment.push("Model revision: " + row.model_revision);
  group(deployment, "Weights", [row.weights_dir, integer(row.package_bytes) && gib(row.package_bytes) + " registered files"]);
  group(deployment, "Draft settings", [row.draft_label && row.draft !== row.draft_label && row.draft,
    row.draft_type, integer(row.draft_tokens) && row.draft_tokens + " tokens maximum"]);
  group(instance, "Worker", [integer(row.pid) && "service PID " + row.pid, integer(row.port) && "internal port " + row.port]);
  const kv = sample.engine_metrics;
  if (row.kind === "chat" && !row.stats_mismatch && !integer(kv?.kv_tokens_used) && !integer(kv?.kv_bytes_used)) {
    instance.push("Worker KV cache: Current occupancy not reported");
  }
  group(instance, "Model requests", ["requests", "errors", "cancelled", "timeouts", "rejected"]
    .map(key => integer(sample[key]) && count(sample[key]) + (key === "requests" ? " total" : " " + key)));
}

function hardwareDiagnostics(lines, gpu, capacity, now) {
  const current = fresh(gpu.observed_at_ms, now);
  group(lines, "VRAM scheduling", [
    integer(capacity?.headroom_mib) && gib(capacity.headroom_mib * 2 ** 20) + " safety reserve",
    current && integer(capacity?.available_mib) && gib(capacity.available_mib * 2 ** 20) +
      " available" + (capacity.exclusive ? " (exclusive GPU)" : ""),
  ]);
  if (current) {
    group(lines, "GPU clocks", [finite(gpu.gfx_clock_mhz) && "core " + gpu.gfx_clock_mhz + " MHz",
      finite(gpu.memory_clock_mhz) && "memory " + gpu.memory_clock_mhz + " MHz"]);
  }
}

function managerDiagnostics(lines, gateway, now) {
  const gpu = gateway.hardware ?? {};
  const { process: proc, http, inference } = gateway.manager ?? {};
  group(lines, "Manager process", [
    finite(proc?.cpu_percent) && "CPU " + proc.cpu_percent + "%",
    integer(proc?.rss_bytes) && "RAM " + (proc.rss_bytes / 2 ** 20).toFixed(1) + " MiB"]);
  const latency = http?.time_to_headers_ms;
  group(lines, "HTTP", [integer(http?.connections) && http.connections + " connections",
    integer(http?.requests) && count(http.requests) + " requests",
    finite(latency?.p50) && "headers p50 " + latency.p50.toFixed(2) + " ms",
    finite(latency?.p95) && "p95 " + latency.p95.toFixed(2) + " ms"]);
  group(lines, "All inference", ["requests", "errors", "cancelled", "timeouts", "rejected"]
    .map(key => integer(inference?.[key]) && count(inference[key]) + (key === "requests" ? " total" : " " + key)));
  group(lines, "Telemetry", ["snapshot " + age(gateway.observed_at_ms, now),
    integer(gpu.observed_at_ms) && "GPU " + age(gpu.observed_at_ms, now),
    integer(gateway.host?.observed_at_ms) && "host " + age(gateway.host.observed_at_ms, now)]);
}

// Sanitize each field before adding trusted indentation, spacing and theme codes.
function renderSections(sections, theme) {
  return sections.filter(section => section.lines.length).map(({ heading, lines }) => {
    const body = colourStatusLines(lines.map(line => statusLabel(line, 700)), theme);
    const label = theme?.fg?.("accent", heading) ?? heading;
    return (theme?.bold?.(label) ?? label) + "\n" + body.replace(/^/gm, "  ");
  }).join("\n\n");
}

// The public model ID identifies both the deployment and its telemetry.
// A restricted listing can supply only the engine's served model name.
function deploymentSection({ key, row, state, transitioning }, gateway, details, now) {
  const data = gateway.models?.[row.model_id];
  const sample = data && (!data.device || data.device === row.device) &&
    (data.model_id === undefined || data.model_id === row.model_id) ? data : {};
  const model = row.model_id || workerModelId(key, row) || key;
  const busy = sample.active > 0 || sample.engine_metrics?.running > 0 || row.in_flight > 0 || (row.device === "gpu" && row.executing_gpu) || state === "generating";
  const job = Array.isArray(sample.running) && sample.running.length === 1 && sample.running[0];
  const prefilling = job?.stage === "prefilling" && (job.observed_at_ms === undefined || fresh(job.observed_at_ms, now));
  const activity = row.kind === "chat" ? (prefilling ? "Prefilling" : "Generating") :
    row.kind === "transcription" ? "Transcribing" : "Processing";
  const phase = transitioning ? modelStates.get(state) :
    busy ? "Loaded · " + activity : integer(sample.active) || state === "idle" ? "Loaded · Idle" : "Loaded";
  const deployment = [];
  const instance = ["Status: " + (phase ?? "Unknown")];
  if (row.device === "cpu" && !row.deployment && row.kind !== "chat") {
    if (row.adapter) deployment.push("Adapter: " + row.adapter);
    if (details && row.engine_version) deployment.push("Engine version: " + row.engine_version);
  } else if (row.kind === "chat" || row.adapter) {
    deployment.push(...engineLines(workerIdentity(key, row, gateway.listingOnly ? sample.engine_metrics?.version : undefined)));
  }
  deployment.push("Model: " + model);
  if (row.quantisation) deployment.push("Quantisation: " + weightFormat(row.quantisation));
  const drafter = row.draft_label || row.draft;
  if (drafter) {
    deployment.push("Drafter: " + drafter);
    if (row.draft_quantisation) deployment.push("Drafter quantisation: " + weightFormat(row.draft_quantisation));
  }
  if (integer(row.context_tokens)) deployment.push("Context limit: " + count(row.context_tokens) + " tokens");
  if (row.kv_precision) deployment.push("Context quantisation: " + row.kv_precision);
  if (row.device === "gpu" && typeof row.gpu_policy === "string" && row.gpu_policy) deployment.push("GPU policy: " + title(row.gpu_policy));
  workerMeasurements(instance, row, sample, gateway, now);
  if (details) workerDiagnostics(deployment, instance, row, sample);
  return { heading: "Deployment: " + statusLabel(model, 700), lines: [...deployment, ...instance] };
}

function deviceSummary(lines, device, group, unmanaged = 0) {
  if (group.unconfirmed) {
    lines.push(device + " residency: Unconfirmed");
    return;
  }
  lines.push("Scheduler: " + count(group.loaded) + (unmanaged ? " managed" : " loaded") +
    " · " + count(group.loading) + " loading");
  if (!group.deployments.length && !unmanaged) lines.push("Managed models: None loaded on " + device);
}

function appendCPU(lines, host, now) {
  if (host?.cpu_name) lines.push("Device: " + host.cpu_name);
  if (!integer(host?.observed_at_ms)) return;
  if (!fresh(host.observed_at_ms, now)) {
    lines.push("Resources: stale host sample (" + age(host.observed_at_ms, now) + ")");
    return;
  }
  const { total_bytes: total, available_bytes: available } = host.ram ?? {};
  if (integer(total) && total > 0 && integer(available) && available <= total) {
    lines.push("RAM: " + gib(total - available) + " / " + gib(total) + " · " + gib(available) + " available");
  }
  if (finite(host.cpu_percent) && host.cpu_percent <= 100) lines.push("Utilisation: " + host.cpu_percent + "%");
}

export function backendSnapshotDetails(ctx, gateway, endpoint, { details = false, now = Date.now() } = {}) {
  const lines = ["Manager: " + managerStatus(gateway), "Connection: " + endpoint];
  const sections = [{ heading: "Backend", lines }];
  // The manager queue can contain work for either device.
  if (!gateway.listingOnly && integer(gateway.scheduler?.queued)) {
    lines.push("Scheduler: " + count(gateway.scheduler.queued) + " queued");
  }
  const key = chatWorker(ctx.model.id);
  const selected = gateway.worker_status[key] ??
    Object.entries(gateway.worker_status).find(([, row]) => row?.model === ctx.model.id)?.[1];
  const status = chatStatus(gateway, key, ctx.model.id);
  if (status.state === "unreachable") lines.push("Selected worker: Unreachable");
  if (selected && ["unknown", "mismatch", "cpu"].includes(status.state)) lines.push("Selected worker: " + status.text);
  if (status.state === "failed" && !selected?.failure) lines.push("Selected worker: Failed");
  if (selected?.failure) lines.push("Selected worker failure: " + selected.failure);
  if (details) {
    managerDiagnostics(lines, gateway, now);
    const incident = localIncident(ctx);
    if (incident) lines.push("Latest recorded request incident: " + incident.summary + " · " + timestamp(incident.timestamp) + " · /backend-error for details");
  }

  const gpu = deviceDeployments(gateway, "gpu");
  const gpuLines = [];
  // Outside processes hold real VRAM, but have no aimgr queue, lease or model controls.
  const unmanaged = Array.isArray(gateway.unmanaged_gpu) && !gateway.listingOnly
    ? gateway.unmanaged_gpu.filter(row => integer(row?.pid) && row.pid > 0 &&
      integer(row.resident_gpu_bytes) && row.resident_gpu_bytes > 0)
    : [];
  if (!gateway.listingOnly) {
    const hardware = gateway.hardware ?? {};
    if (hardware.name) gpuLines.push("Device: " + hardware.name);
    appendGPU(gpuLines, hardware, now);
    deviceSummary(gpuLines, "GPU", gpu, unmanaged.length);
    if (details) hardwareDiagnostics(gpuLines, hardware, gateway.scheduler?.gpu_capacity, now);
    if (gateway.scheduler?.handover?.reason) gpuLines.push("GPU handover: " + gateway.scheduler.handover.reason);
    if (unmanaged.length) gpuLines.push("Unmanaged GPU processes: " + count(unmanaged.length));
    if (gateway.unmanaged_gpu === null) gpuLines.push("GPU process scan: Unavailable");
    sections.push({ heading: "GPU", lines: gpuLines });
  }
  for (const worker of gpu.deployments) sections.push(deploymentSection(worker, gateway, details, now));
  for (const row of unmanaged) {
    const info = [];
    if (row.model_id) info.push("Model: " + statusLabel(row.model_id));
    else if (row.model_family) info.push("Model family: " + statusLabel(row.model_family));
    if (row.engine) info.push("Engine: " + statusLabel(row.engine));
    info.push("VRAM allocated: " + gib(row.resident_gpu_bytes));
    sections.push({ heading: "Unmanaged GPU process · PID " + row.pid, lines: info });
  }

  if (!gateway.listingOnly) {
    const cpu = deviceDeployments(gateway, "cpu");
    const cpuLines = [];
    appendCPU(cpuLines, gateway.host, now);
    deviceSummary(cpuLines, "CPU", cpu);
    sections.push({ heading: "CPU", lines: cpuLines });
    for (const worker of cpu.deployments) sections.push(deploymentSection(worker, gateway, details, now));
  }
  return renderSections(sections, ctx.ui.theme);
}

function appendGPU(lines, gpu, now) {
  if (!integer(gpu.observed_at_ms)) return;
  if (!fresh(gpu.observed_at_ms, now)) {
    lines.push("Resources: stale GPU sample (" + age(gpu.observed_at_ms, now) + ")");
    return;
  }
  const { vram_total_bytes: total, vram_used_bytes: used } = gpu;
  if (integer(total) && integer(used) && used <= total && total > 0) {
    lines.push("VRAM: " + gib(used) + " / " + gib(total) + " · " + gib(total - used) + " free");
  }
  group(lines, "Utilisation", [
    finite(gpu.utilization_percent) && gpu.utilization_percent <= 100 && gpu.utilization_percent + "%",
    finite(gpu.socket_power_w) && gpu.socket_power_w + " W",
    finite(gpu.fan_percent) && gpu.fan_percent <= 100 && gpu.fan_percent + "% fan",
  ]);
  group(lines, "Temperature", [
    finite(gpu.edge_millicelsius) && Math.round(gpu.edge_millicelsius / 1000) + "°C edge",
    finite(gpu.junction_millicelsius) && Math.round(gpu.junction_millicelsius / 1000) + "°C junction",
    finite(gpu.memory_c) && Math.round(gpu.memory_c) + "°C memory",
  ]);
}

function residentLines(name, row, state, transitioning = false) {
  const gpu = row.device === "gpu";
  const busy = integer(row.in_flight) && (!gpu || row.kind === "chat") ? row.in_flight > 0 :
    (gpu && row.executing_gpu === true) || state === "generating";
  const work = row.kind === "transcription" ? "Transcribing" : row.kind === "chat" ? "Generating" : "Processing";
  const idle = integer(row.in_flight) || (gpu && row.executing_gpu === false) || state === "idle";
  const phase = transitioning ? modelStates.get(state) : busy ? work : idle ? "Idle" : "Loaded";
  const usage = gpu && integer(row.resident_gpu_bytes) && row.resident_gpu_bytes > 0
    ? ` · ${(row.resident_gpu_bytes / 2 ** 30).toFixed(2)} GiB` : "";
  const id = row.model_id || workerModelId(name, row) || workerNames.get(name) || name;
  const lines = row.kind === "chat" || row.deployment ? engineLines(workerIdentity(name, row)) : [];
  lines.push(`${gpu ? "Model" : "CPU model"}: ${statusLabel(id)} · ${phase}${usage}`);
  return lines;
}

function managerLines(profile, modelId, gateway, observed, stats, connection) {
  const selected = profile.managedBackend;
  const current = gateway?.worker_status?.[selected];
  const workerState = chatStatus(gateway, selected, modelId).state;
  let lifecycle = observed ?? workerState;
  if (lifecycle === "ready" && ["ready", "generating"].includes(workerState)) {
    if (integer(current.in_flight)) lifecycle = current.in_flight ? "generating" : "idle";
    else if (workerState === "generating") lifecycle = "generating";
  }
  const lines = ["Backend: " + managerStatus(gateway, connection)];
  const others = gpuWorkers(gateway, selected);
  const otherOnly = others.length > 0 && !["ready", "running", "idle", "generating"].includes(lifecycle);
  if (!otherOnly) {
    lines.push(...engineLines(workerIdentity(selected, current, stats?.version)),
      `Model: ${statusLabel(modelId || profile.managedLabel)} · ${modelStates.get(lifecycle) ?? "Unknown"}`);
  }
  for (const [name, row] of others) lines.push(...residentLines(name, row, workerStateFor(gateway, name)));
  const cards = Array.isArray(stats?.cards) ? stats.cards.map(card => card?.name)
    .filter(name => typeof name === "string" && name.trim()).map(name => statusLabel(name)) : [];
  if (cards.length) lines.push(`GPU: ${cards.join(", ")}`);
  if (gateway && !gateway.listingOnly) {
    for (const { key, row, state, transitioning } of deviceDeployments(gateway, "cpu").deployments) {
      if (key !== selected) lines.push(...residentLines(key, row, state, transitioning));
    }
  }
  if (otherOnly && lifecycle === "failed") lines.push("Selected worker: Failed");
  return { lines, otherOnly };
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
  if (gateway?.listingOnly) return backendSnapshotDetails(ctx, gateway, endpoint);
  const { lines, otherOnly } = managerLines(profile, ctx.model.id, gateway);
  const state = workerStateFor(gateway, worker);
  const connected = gateway ? "Manager reachable" : "Status unavailable";
  lines.push("Connection: " + statusLabel(endpoint) + " · " + connected);
  if (!otherOnly && state === "failed") lines.push("The selected worker failed. Check aimgr status.");
  return colourStatusLines(lines, ctx.ui.theme);
}

export function nativeBackendDetails(ctx, { profile, origin, route, health, stats, telemetry: gateway, controller, now }) {
  const { model } = ctx;
  const worker = profile.managedBackend;
  const resolved = health?.modelState ?? workerFallback(health, gateway, worker);

  const ready = health?.apiAvailable && !health.modelState;
  const matched = ready && stats?.model === model.id;
  const active = matched ? stats.in_flight ?? stats.running ?? gateway?.worker_status?.[worker]?.in_flight : undefined;
  // A restricted listing confirms only the serving model. Attach native counters
  // only when the health check, stats and listing agree about its identity.
  if (gateway?.listingOnly && gpuWorkers(gateway, worker).length) {
    return backendSnapshotDetails(ctx, gateway, route || origin, { now });
  }
  if (gateway?.listingOnly && matched && gateway.worker_status[worker]?.model === model.id) {
    const sample = { model_id: model.id, uptime_seconds: stats.uptime_s, active, engine_metrics: stats };
    const row = { ...gateway.worker_status[worker], model_id: model.id };
    const snapshot = { ...gateway, worker_status: { [worker]: row }, models: { [model.id]: sample } };
    return backendSnapshotDetails(ctx, snapshot, route || origin, { now });
  }
  const activity = integer(active) ? (active ? "generating" : "idle") : "ready";
  const connection = health?.apiAvailable ? "API reachable" :
    health?.httpStatus ? "Status unknown" : "Unreachable";
  const { lines, otherOnly } = managerLines(profile, model.id, gateway, ready ? activity : resolved, matched ? stats : undefined, connection);
  const api = otherOnly ? (gateway.listingOnly ? "Chat API reachable" : "Manager reachable") :
    resolved ? (health?.apiAvailable ? "API reachable" : gateway?.listingOnly ? "Chat API reachable" : "Manager reachable") :
    health?.text?.replace(/^Backend API/, "API") ?? "API not configured";
  const endpoint = route || origin;
  lines.push(`Connection: ${endpoint ? endpoint + " · " : ""}${api}`);
  if (!otherOnly && !ready && !resolved && controller) lines.push(`Lifecycle: ${controller}`);

  // Gateway request counts include control operations. Only model-scoped worker
  // stats describe the inference queue, and only while that worker is ready.
  if (matched) {
    const timing = [];
    if (integer(stats.uptime_s)) {
      const uptime = stats.uptime_s;
      timing.push(`${Math.floor(uptime / 3600)}h ${Math.floor(uptime / 60) % 60}m ${uptime % 60}s`);
    }
    if (finite(stats.startup_s)) timing.push(`startup ${seconds(stats.startup_s)}`);
    if (timing.length) lines.push(`Deployment uptime: ${timing.join(" · ")}`);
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
  if (!otherOnly && ["cold", "parked", "failed"].includes(resolved) && !relayOrigin(origin)) lines.push("Use /load to load the selected model.");
  return colourStatusLines(lines.map(line => statusLabel(line, 700)), ctx.ui.theme);
}

export function backendStatusDetails({ profile, modelId, gateway, route, report, local = {}, lastKnown, error, now = Date.now(), theme } = {}) {
  const lines = [], host = statusLabel(local.host || "ai"), connection = local.connection;
  const current = report && report.host_control?.reachable !== false;
  const stopped = current && report.state === "stopped" && report.running === false;
  const backendUnknown = current && report.running === null;
  const selectedModel = profile?.managedBackend && (modelId || local.expected_model || report?.release?.expected?.model);
  if (profile?.managedBackend) {
    const summary = managerLines(profile, selectedModel, gateway, current && !backendUnknown ? report.state : undefined);
    lines.push(...summary.lines);
    // This controller's release, probes and cache describe only the selected model.
    if (summary.otherOnly) {
      lines.push("Connection: " + statusLabel(route || local.endpoint || host) + " · Manager reachable");
      if (error) lines.push(`Control issue: ${statusLabel(error.message ?? error, 240)}`);
      return colourStatusLines(lines, theme);
    }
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
