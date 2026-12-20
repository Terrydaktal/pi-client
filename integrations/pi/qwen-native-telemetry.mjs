import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readCacheReusePreviewResult } from "./qwen-cache-reuse-preview.mjs";
import { piBackendFor } from "./pi-backends.mjs";
import { formatCacheLoadStatus } from "./qwen-radiance-scheduler-telemetry.mjs";

const count = value => Number.isSafeInteger(value) && value >= 0;
const number = value => Number.isFinite(value) && value >= 0;
const diskStages = [["disk_read", "read", "Disk read"], ["verification", "verify", "Cache verification"]];
// The compactor and the native telemetry extension can use separate module loaders.
export const nativeTelemetrySessions = globalThis[Symbol.for("coherence.pi.native-telemetry.sessions")] ??= new WeakMap();

export function nativeChatId(ctx) {
  const manager = ctx.sessionManager;
  if (!manager?.getSessionFile?.()) return;
  const id = manager.getSessionId?.();
  if (typeof id === "string" && id.length > 0) return createHash("sha256").update(id).digest("hex");
}

export function nativeSessionLabel(ctx) {
  const chatId = nativeChatId(ctx);
  return chatId && `coherence-${chatId}`;
}

export function nativeTelemetryOrigin(model) {
  if (typeof model?.id !== "string" || !model.id || piBackendFor(model)?.telemetry !== "native-stats") return;
  return localTelemetryOrigin(model);
}

export function localTelemetryOrigin(model) {
  try {
    const url = new URL(model.baseUrl);
    if (url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) &&
        !url.username && !url.password && !url.search && !url.hash && /^\/v1\/?$/.test(url.pathname)) return url.origin;
  } catch { /* The selected model has no local telemetry endpoint. */ }
}

export async function readNativeSample(url, fetchImpl, timeoutMs = 1800) {
  try {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
    if (!response.ok) { await response.body?.cancel(); return; }
    return await readCacheReusePreviewResult(response, { includeErrors: true, maxBytes: 1024 * 1024 });
  } catch { return; }
}

export function nativeCacheLoadStatus(load) {
  if (!load || ![load.completed_blocks, load.total_blocks, load.completed_bytes, load.total_bytes, load.workers].every(count) ||
      load.completed_blocks > load.total_blocks || load.completed_bytes > load.total_bytes || !number(load.elapsed_ms)) return;
  const status = load.status ?? "loading";
  if (!["loading", "complete", "partial", "failed"].includes(status)) return;
  const stages = diskStages.filter(([key]) => number(load[key]?.wall_ms) && number(load[key]?.worker_ms) && count(load[key]?.workers));
  const values = field => Object.fromEntries(stages.map(([key]) => [key, load[key][field]]));
  return formatCacheLoadStatus({ ...load, status, active_stages: values("workers"),
    stage_wall_ms: values("wall_ms"), stage_ms: values("worker_ms") }, { stages, copyingToRam: false });
}

export function createNativeCompactionRequest(model, chatId, answerOwner, sessionManager, sessionLabel) {
  const origin = nativeTelemetryOrigin(model);
  if (!origin) return;
  // A continuation shares the chat cache, so distinguish its stats by request nonce.
  // Standalone summaries still get their own cache namespace.
  const label = sessionLabel ?? `pi-compaction-${chatId ? `${chatId}-` : ""}${randomUUID()}`;
  const nonce = sessionLabel && randomBytes(16).toString("hex");
  let requestId;
  return {
    get supportsContinuousUsage() {
      const state = nativeTelemetrySessions.get(sessionManager);
      return state?.serverStats?.continuous_usage_stats === true && state.origin === origin &&
        state.provider === model.provider && state.modelId === model.id;
    },
    preparePayload(payload) {
      if (payload?.stream === true) return { ...payload, session_id: label,
        ...(nonce && { coherence_request_nonce: nonce, return_progress: true }),
        ...(answerOwner && { coherence_answer: answerOwner }) };
    },
    readStats(stats) {
      if (stats?.model !== model.id || !Array.isArray(stats?.requests)) return;
      const rows = stats.requests.filter(row => row?.session_id === label && (!nonce || row.request_nonce === nonce) && count(row.id) &&
        (requestId === undefined || row.id === requestId));
      if (rows.length !== 1) return;
      const [row] = rows;
      requestId = row.id;
      const waitingForGpu = row.state === "preempted" || row.waiting_for_slot === true;
      const phase = row.restoring === true || row.state === "restoring" ? "restore" : waitingForGpu ? "wait" :
        row.state === "prefill" ? "prefill" : row.state === "decode" ? "generate" : undefined;
      const load = nativeCacheLoadStatus(row.cache_load_progress);
      return {
        phase,
        waitingForOutput: row.restoring === true || waitingForGpu,
        promptTokens: count(row.prompt) && row.prompt > 0 ? row.prompt : undefined,
        cachedTokens: ["prefill", "decode", "done"].includes(row.state) && count(row.cached) ? row.cached : undefined,
        computedTokens: count(row.computed) ? row.computed : undefined,
        outputTokens: count(row.output) ? row.output : undefined,
        residency: row.vram_tokens > 0 && row.ram_tokens === 0 ? "gpu" :
          row.ram_tokens > 0 && row.vram_tokens === 0 ? "ram" : undefined,
        cacheLoadStatus: load && `${load.phase} · ${load.detail}`,
        generationStats: { last_round_ms: row.round_interval_ms, acceptance_rate_3s: row.acceptance_rate_3s },
      };
    },
  };
}
