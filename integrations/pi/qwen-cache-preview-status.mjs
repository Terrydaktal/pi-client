import { chatUrl } from "./qwen-api.mjs";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { piBackendFor } from "./pi-backends.mjs";
import { CacheReusePreview, projectCacheReusePreviewRequest, readCacheReusePreviewResult,
  projectionIdentity, readCacheReusePreviewState } from "./qwen-cache-reuse-preview.mjs";
import { radianceBridgeUrl } from "./qwen-radiance-bridge.mjs";
import { withRadianceChat } from "./qwen-radiance-cache.mjs";
import { radianceCachePreviewConnectionRevision, requireRadianceConnection } from "./qwen-radiance-connection.mjs";
import { radianceChatIdentity } from "./qwen-radiance-identity.mjs";
import { createPiDiagnosticRecorder } from "./qwen-tool-cycle-recorder.mjs";

const payloadTransforms = { "qwen-radiance-cache.mjs": withRadianceChat };
const RESTART_INTERVAL_MS = 350;
const RETRY_DELAYS_MS = [0, 500, 1000, 2000, 3000, 3000];
const PREVIEW_TIMEOUT_MS = 12_000;
const BODY_LIMIT = 8 * 1024 * 1024;
const RETRYABLE = new Set(["preview_busy", "cache_transfer_pending"]);
const deferred = Object.freeze({ state: "deferred" });
const BACKEND_STAGES = [
  "body", "validation", "preparation", "journal_open", "render_and_tokenize", "template_render",
  "suffix_tokenize", "continuation_finalize", "prepared_token_validation", "prepared_tokens_reused",
  "journal_revalidate", "scheduler_rpc", "engine_total", "block_hashes", "local_lookup",
  "snapshot_inventory", "offload_lookup", "promotion_capacity", "without_disk_lookup", "local_fallback", "total",
];
const UNCHECKED_REASONS = new Set([...RETRYABLE, "scheduler_busy", "preview_timeout", "unsupported_model",
  "preview_unavailable", "continuation_changed", "cache_state_unavailable", "unsupported_tier",
  "promotion_capacity_unverified", "invalid_cache_boundary"]);
let provider;

export function setCacheReusePreviewProvider(dependencies) {
  provider = dependencies;
}

export async function prepareCacheReusePreviewRequest(pi, ctx, dependencies, signal, state) {
  if (piBackendFor(ctx.model)?.cachePreview !== "legacy-chat-cache" || !process.env.QWEN_RADIANCE_CACHE_ABI ||
      process.env.QWEN_PI_FIXED_SLOT_RESUME === "1") return undefined;
  const payload = await projectCacheReusePreviewRequest(pi, ctx, { ...dependencies, payloadTransforms }, signal, state);
  if (!payload?.kv_transfer_params?.qwen_chat) return undefined;
  // The patched real provider removes fixed output budgets after payload hooks.
  delete payload.max_tokens;
  delete payload.max_completion_tokens;
  delete payload.thinking_token_budget;
  return payload;
}

function projectionParts(pi, ctx, state) {
  return [provider, ctx.sessionManager, ctx.sessionManager.getLeafId(), ctx.model,
    state.messages, state.tools, state.systemPrompt, state.blockImages, state.convertToLlm,
    pi.getThinkingLevel(), process.env.QWEN_RADIANCE_CACHE_ABI, process.env.QWEN_PI_FIXED_SLOT_RESUME,
    process.env.QWEN_PI_PLAN_CONTEXT_MAX_CHARS, ...Object.entries(state.hooks ?? {}).flatMap(([event, files]) => [event, ...files])];
}

function sameProjection(left, right) {
  return left?.length === right.length && left.every((part, index) => part === right[index]);
}

function sameChat(left, right) {
  return left !== undefined && Object.keys(right).every(key => left[key] === right[key]);
}

function rounded(ms) {
  return Math.round(Math.max(0, ms) * 10) / 10;
}

function backendTimings(value) {
  return Object.fromEntries(BACKEND_STAGES.flatMap(key =>
    Number.isFinite(value?.[key]) && value[key] >= 0 && value[key] <= 120_000
      ? [[key, rounded(value[key])]] : []));
}

async function checkCacheReuse(pi, { ctx, bridge, parts, memo, waiting, fetcher, recorder, now, sleep }, signal) {
  const started = now();
  const previewId = randomBytes(16).toString("hex");
  const timings = { ...waiting };
  const attempts = [];
  let outcome = "unavailable", projectionReused = false, bodyBytes = 0, deadline;
  let stageStarted = now(), stage = "local_validation";
  const next = (name) => {
    const at = now();
    timings[stage] = rounded(at - stageStarted);
    stage = name;
    stageStarted = at;
  };
  try {
    const state = readCacheReusePreviewState(ctx, true);
    if (!state || !sameProjection(parts, projectionParts(pi, ctx, state))) return undefined;
    next("auth");
    const auth = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model);
    if (!auth?.ok || signal.aborted) return undefined;
    const model = { ...ctx.model, baseUrl: auth.baseUrl ?? ctx.model.baseUrl };
    const url = new URL(model.baseUrl);
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port ||
        !/^\/v1\/?$/.test(url.pathname) || url.username || url.password || url.search || url.hash) return undefined;
    next("connection");
    if (bridge) {
      if (url.origin !== new URL(bridge).origin) return undefined;
    } else {
      if (!process.env.QWEN_RADIANCE_CONNECTION_STATE) return undefined;
      await requireRadianceConnection(model, { signal, maxWaitMs: 2500 });
    }
    signal.throwIfAborted();

    next("projection");
    let body, chat;
    if (memo.body && memo.url === url.href && sameProjection(memo.parts, parts) &&
        sameChat(memo.chat, radianceChatIdentity(ctx))) {
      ({ body, bodyBytes } = memo);
      projectionReused = true;
    } else {
      const request = await prepareCacheReusePreviewRequest(pi, ctx, { ...provider, auth }, signal, state);
      if (!request || signal.aborted) return undefined;
      next("serialize");
      const { model: modelId, messages, tools, chat_template_kwargs, cache_salt, kv_transfer_params } = request;
      body = JSON.stringify({ model: modelId, messages, tools, chat_template_kwargs, cache_salt, kv_transfer_params });
      bodyBytes = Buffer.byteLength(body);
      if (bodyBytes > BODY_LIMIT) {
        outcome = "body_too_large";
        return undefined;
      }
      chat = kv_transfer_params.qwen_chat;
    }
    next("final_validation");
    const active = readCacheReusePreviewState(ctx, true);
    if (!active || !sameProjection(parts, projectionParts(pi, ctx, active)) || signal.aborted) return undefined;
    if (!projectionReused) Object.assign(memo, { body, bodyBytes, url: url.href, parts, chat,
      projection: projectionIdentity(body, state, ctx) });

    next("wire");
    const headers = new Headers(auth.headers);
    if (auth.apiKey) headers.set("Authorization", `Bearer ${auth.apiKey}`);
    headers.set("Content-Type", "application/json");
    headers.set("X-Qwen-Cache-Preview-Id", previewId);
    deadline = AbortSignal.any([signal, AbortSignal.timeout(PREVIEW_TIMEOUT_MS)]);
    timings.retry_wait = 0;
    for (const wait of RETRY_DELAYS_MS) {
      if (wait) {
        const at = now();
        try {
          // Spread out independent Pi windows after a shared backend restart.
          const staggered = Math.round(wait * (0.8 + 0.2 * Math.random()));
          await sleep(staggered, undefined, { signal: deadline, ref: false });
        } finally {
          timings.retry_wait = rounded(timings.retry_wait + now() - at);
        }
      }
      deadline.throwIfAborted();
      const sentAt = now();
      const attempt = { number: attempts.length + 1 };
      attempts.push(attempt);
      let result;
      try {
        const response = await fetcher(chatUrl(url, "checkReuse"), {
          method: "POST", headers, redirect: "error", signal: deadline, body,
        });
        attempt.http_status = response.status;
        result = await readCacheReusePreviewResult(response);
        deadline.throwIfAborted();
      } finally {
        attempt.roundtrip_ms = rounded(now() - sentAt);
      }
      if (result?.preview_id === previewId) attempt.backend_preview_id = previewId;
      if (typeof result?.coalesced === "boolean") attempt.coalesced = result.coalesced;
      if (UNCHECKED_REASONS.has(result?.reason)) attempt.reason = result.reason;
      const backend = backendTimings(result?.timings_ms);
      if (Object.keys(backend).length) attempt.backend_ms = backend;
      if (result?.status === "checked" && Number.isSafeInteger(result.matched_tokens) && result.matched_tokens >= 0 &&
          Number.isSafeInteger(result.total_tokens) && result.total_tokens > 0 && result.matched_tokens <= result.total_tokens) {
        const current = readCacheReusePreviewState(ctx);
        if (!current || !sameProjection(parts, projectionParts(pi, ctx, current))) {
          outcome = "superseded";
          return undefined;
        }
        outcome = "checked";
        return {
          projection: memo.projection, diskSavedTokens: result.disk_saved_tokens,
          matchedTokens: result.matched_tokens,
          totalTokens: result.total_tokens,
          diskRestorePending: result.disk_restore_pending,
        };
      }
      if (result?.status === "unchecked" && result.reason === "scheduler_busy") {
        // The idle revision changes after scheduler activity. Let telemetry
        // start the next check once it can authenticate idle state again.
        outcome = "scheduler_busy";
        return undefined;
      }
      if (attempt.http_status === 429 || (result?.status === "unchecked" && RETRYABLE.has(result.reason))) {
        outcome = "busy";
        continue;
      }
      outcome = "unchecked";
      return undefined;
    }
    return undefined;
  } catch {
    outcome = signal.aborted ? "aborted" : deadline?.aborted ? "timeout" : "failed";
    return undefined;
  } finally {
    const finished = now();
    timings[stage] = rounded(finished - stageStarted);
    timings.total = rounded(finished - started);
    timings.end_to_end = rounded(timings.total + (waiting.idle_revision_wait ?? 0) + (waiting.restart_throttle ?? 0));
    timings.roundtrip = rounded(attempts.reduce((total, attempt) => total + attempt.roundtrip_ms, 0));
    try {
      recorder.record({ preview_id: previewId, outcome: signal.aborted ? "aborted" : outcome,
        projection_reused: projectionReused, body_bytes: bodyBytes, client_ms: timings, attempts });
    } catch { /* Diagnostics must never affect the footer. */ }
  }
}

export function createCacheReuseStatus(pi, onChange, {
  check = checkCacheReuse, now = () => performance.now(), fetcher = fetch, sleep = delay,
  recorder = createPiDiagnosticRecorder("cache-preview", { maxBytes: 1024 * 1024, maxRecordBytes: 8192 }),
} = {}) {
  let previous, memo = {}, sequence = 0;
  let lastStartedAt = -Infinity, waitingForIdle, idleWaitMs = 0, invalidated = false, throttledAt;
  const preview = new CacheReusePreview({
    check: (request, signal) => {
      lastStartedAt = now();
      return check(pi, request, signal);
    },
    onChange,
  });
  const reset = () => {
    previous = undefined;
    memo = {};
    waitingForIdle = throttledAt = undefined;
    idleWaitMs = 0;
    invalidated = false;
    preview.reset();
  };
  return {
    reset,
    read(ctx, revision, supportsPreview = revision !== undefined) {
      if (!ctx?.isIdle?.()) {
        reset();
        return undefined;
      }
      const canPreview = supportsPreview && provider && typeof ctx.getCacheReusePreviewState === "function";
      let bridge, connection, state, parts;
      try {
        if (provider && revision) {
          bridge = radianceBridgeUrl();
          connection = bridge ?? radianceCachePreviewConnectionRevision();
          if (connection) state = readCacheReusePreviewState(ctx);
          if (state) parts = projectionParts(pi, ctx, state);
        }
      } catch { state = undefined; }
      if (!state) {
        // A missing scheduler or connection revision revokes the match. Retain
        // the projected body for a later revision if the local context is unchanged.
        if (revision && connection) {
          previous = undefined;
          memo = {};
        }
        waitingForIdle ??= now();
        invalidated ||= preview.read().state === "checking";
        throttledAt = undefined;
        preview.reset();
        // A live sample with a null revision cannot authenticate a settled
        // cache view. No reuse check is running while we wait for a revision.
        return canPreview && revision === null ? deferred : preview.read();
      }
      const observed = now();
      if (waitingForIdle !== undefined) {
        idleWaitMs = rounded(observed - waitingForIdle);
        waitingForIdle = undefined;
      }
      if (!sameProjection(previous, parts)) {
        previous = parts;
        memo = {};
        sequence++;
      }
      // A settled idle revision can start immediately. Only repeated probes
      // interrupted by new work are spaced to avoid a burst of speculative renders.
      if (invalidated && observed - lastStartedAt < RESTART_INTERVAL_MS) {
        throttledAt ??= observed;
        return deferred;
      }
      const throttleMs = throttledAt === undefined ? 0 : rounded(observed - throttledAt);
      throttledAt = undefined;
      invalidated = false;
      const waiting = { idle_revision_wait: idleWaitMs, restart_throttle: throttleMs };
      const result = preview.update({
        cacheRevision: revision + ":" + connection, requestRevision: String(sequence),
        request: { ctx, bridge, parts, memo, waiting, fetcher, recorder, now, sleep },
      });
      idleWaitMs = 0;
      return result;
    },
  };
}
