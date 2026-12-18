import { chatUrl } from "./qwen-api.mjs";
import { CACHE_PREVIEW_MEDIA_UNAVAILABLE, CacheReusePreview, projectCacheReusePreviewRequest, readCacheReusePreviewResult,
  projectionIdentity, readCacheReusePreviewState } from "./qwen-cache-reuse-preview.mjs";
import { formatCacheBreakdown } from "./qwen-cache-residency.mjs";

const RETRY_DELAYS_MS = [500, 1000, 2000, 5000, 15000];
const count = (n) => Number.isSafeInteger(n) && n >= 0;

function cacheTiers(vram, ram, total) {
  if (count(total) && count(vram) && vram <= total && count(ram) && ram === total - vram) return { gpu: vram, ram };
  if (total === 0) return { gpu: 0, ram: 0 };
  return {};
}

export function measureQwen4RequestCache(request) {
  if (!request) return undefined;
  const { prompt, disk_saved_tokens } = request;
  const diskSaved = count(prompt) && count(disk_saved_tokens) && disk_saved_tokens <= prompt ? disk_saved_tokens : undefined;
  const diskOnly = diskSaved === undefined ? undefined : { diskSaved };
  if (request.restoring === true) return diskOnly;
  if (request.state === "decode") {
    return { ...cacheTiers(request.vram_tokens, request.ram_tokens, request.computed), diskSaved, cold: 0 };
  }
  if (request.state !== "prefill") return diskOnly;

  const { computed } = request;
  if (!count(prompt) || prompt === 0 || !count(computed) || computed > prompt) return diskOnly;
  const cold = prompt - computed;
  return {
    ...cacheTiers(request.vram_tokens, request.ram_tokens, computed),
    disk: computed === 0 ? diskSaved : undefined,
    diskSaved, cold,
  };
}

export function formatQwen4RequestCache(theme, current, lastMeasured) {
  const breakdown = formatCacheBreakdown(current ?? lastMeasured, undefined, undefined, theme, true);
  return !current && lastMeasured ? `${breakdown} · last measured` : breakdown;
}

function formatPreviewAge(observedAt, now) {
  if (!count(observedAt) || !count(now) || observedAt > now) return undefined;
  const seconds = Math.floor((now - observedAt) / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  if (hours < 24) return remainingMinutes ? `${hours}h ${remainingMinutes}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remainingHours = hours % 24;
  return remainingHours ? `${days}d ${remainingHours}h` : `${days}d`;
}

export function formatQwen4CachePreview(preview, theme, contextTokens, now = Date.now()) {
  if (preview?.state === "recovering" || preview?.state === "offline") {
    const last = preview.lastMatch;
    if (preview.state === "offline" && !last) return "Cache preview offline";
    const age = formatPreviewAge(last?.observedAt, now);
    const lastSuccess = age ? ` · Last successful preview ${age} ago` : "";
    const status = preview.state === "offline" ? "Cache preview offline" : "Cache preview recovering";
    return `${formatQwen4CachePreview(last, theme, contextTokens, now)} · ${status}${lastSuccess}`;
  }
  const { memoryMatchedTokens, vramTokens, ramTokens, diskSavedTokens } = preview ?? {};
  const value = {
    ...cacheTiers(vramTokens, ramTokens, memoryMatchedTokens),
    diskSaved: diskSavedTokens,
  };
  const breakdown = formatCacheBreakdown(value, preview, contextTokens, theme);
  if (preview?.reason === "unsupported") return `${breakdown} · Cache preview unsupported`;
  return preview?.state === "unavailable" && preview.reason === CACHE_PREVIEW_MEDIA_UNAVAILABLE
    ? `${breakdown} · Cache preview unavailable for image input` : breakdown;
}

function sameParts(left, right) {
  return left?.length === right?.length && left?.every((part, index) => part === right[index]);
}

export function createQwen4CachePreview(pi, {
  provider, fetchImpl, onChange, modelOrigin, withSessionLabel, retryDelays = RETRY_DELAYS_MS,
}) {
  let prior, sequence = 0;
  let prefetch, projected, lastMatch, offline = false;

  function snapshot(ctx, validate = true) {
    try {
      if (!provider || !ctx?.isIdle?.() || !modelOrigin(ctx.model)) return {};
      const state = readCacheReusePreviewState(ctx, validate);
      if (!state) return {};
      const parts = [ctx.sessionManager, ctx.sessionManager.getSessionId(), ctx.sessionManager.getLeafId(), ctx.model,
        pi.getThinkingLevel(),
        state.messages, state.tools, state.systemPrompt, state.blockImages, state.convertToLlm,
        ...Object.entries(state.hooks).flatMap(([event, paths]) => [event, ...paths])];
      return { state, parts };
    } catch { return {}; }
  }

  const preview = new CacheReusePreview({ onChange: (value) => {
    if (value.state === "matched" || value.state === "cold") lastMatch = value;
    onChange?.(value);
  }, retryDelays, check: async ({ ctx, origin, parts, workerBoot }, signal) => {
    const current = snapshot(ctx);
    if (!current.parts || !sameParts(parts, current.parts)) return;
    const auth = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model);
    if (!auth?.ok || signal.aborted || modelOrigin({ ...ctx.model, baseUrl: auth.baseUrl ?? ctx.model.baseUrl }) !== origin) return;
    const headers = new Headers(auth.headers);
    if (auth.apiKey) headers.set("Authorization", `Bearer ${auth.apiKey}`);
    headers.set("Content-Type", "application/json");
    const hint = withSessionLabel({ model: ctx.model.id }, ctx);
    const hintKey = JSON.stringify([origin, workerBoot, hint.model, hint.session_id]);
    if (workerBoot != null && hint.model && /^coherence-[a-f0-9]{64}$/.test(hint.session_id ?? "") &&
        (prefetch?.key !== hintKey || prefetch.retryAt <= Date.now())) {
      const attempt = prefetch = { key: hintKey, retryAt: Infinity };
      // A restored worker can use the opaque label without receiving any chat content.
      void (async () => {
        try {
          const response = await fetchImpl(chatUrl(origin, "prefetch"), {
            method: "POST", headers, body: JSON.stringify(hint), redirect: "error",
            signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]),
          });
          // A busy engine can acknowledge the hint without queuing any reads.
          // Retry on a later idle preview, never poll from a background timer.
          if (response.ok) {
            const result = await response.json();
            if (result?.scheduled === false) attempt.retryAt = Date.now() + 5000;
          } else {
            if (response.status === 503 || response.status === 429) attempt.retryAt = Date.now() + 5000;
            await response.body?.cancel();
          }
        } catch { attempt.retryAt = Date.now() + 5000; }
      })();
    }
    // Only reuse a request body when all of its projection inputs are unchanged.
    if (projected?.origin !== origin || !sameParts(parts, projected?.parts)) {
      const request = await projectCacheReusePreviewRequest(pi, ctx, { ...provider, auth }, signal, current.state);
      if (!request || signal.aborted || !sameParts(parts, snapshot(ctx).parts)) return;
      const body = JSON.stringify(withSessionLabel(request, ctx));
      projected = { origin, parts, body, projection: projectionIdentity(body, current.state, ctx) };
    }
    const { body, projection } = projected;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
    const response = await fetchImpl(chatUrl(origin, "preview"), {
      method: "POST", headers, body, redirect: "error", signal: deadline,
    });
    if (!response.ok) {
      const errorBody = await readCacheReusePreviewResult(response, { includeErrors: true }).catch(() => undefined);
      deadline.throwIfAborted();
      if (!sameParts(parts, snapshot(ctx).parts)) return;
      if (errorBody?.error?.code === CACHE_PREVIEW_MEDIA_UNAVAILABLE) return { reason: CACHE_PREVIEW_MEDIA_UNAVAILABLE };
      if ([404, 405, 501].includes(response.status)) return { reason: "unsupported" };
      return response.status >= 500 || response.status === 429 ? undefined : { reason: "invalid" };
    }
    const result = await readCacheReusePreviewResult(response).catch(() => undefined);
    deadline.throwIfAborted();
    if (!result) return { reason: "invalid" };
    const { input_tokens, matched_tokens, memory_matched_tokens, disk_restore_pending,
      vram_tokens, ram_tokens, disk_saved_tokens } = result;
    if (!sameParts(parts, snapshot(ctx).parts)) return;
    if (!count(input_tokens) || !count(matched_tokens) || matched_tokens >= input_tokens ||
        !count(memory_matched_tokens) || memory_matched_tokens > matched_tokens) return { reason: "invalid" };
    return { totalTokens: input_tokens, matchedTokens: matched_tokens, memoryMatchedTokens: memory_matched_tokens,
      diskRestorePending: disk_restore_pending, vramTokens: vram_tokens, ramTokens: ram_tokens,
      diskSavedTokens: disk_saved_tokens, projection, observedRevision: result.cache_revision };
  } });

  return {
    read: () => offline ? { state: "offline", lastMatch } : preview.read(),
    pause(ctx, unavailable) {
      offline = unavailable;
      if (!sameParts(prior, snapshot(ctx, false).parts)) lastMatch = undefined;
      preview.reset({ preserveMatch: true });
    },
    update(ctx, origin, cacheRevision, workerBoot) {
      offline = false;
      const { parts } = snapshot(ctx, false);
      if (!parts) { preview.reset(); return; }
      if (!sameParts(prior, parts)) {
        prior = parts;
        lastMatch = undefined;
        sequence++;
      }
      preview.update({ cacheRevision, requestRevision: String(sequence), request: { ctx, origin, parts, workerBoot } });
    },
    reset() { prior = projected = lastMatch = undefined; offline = false; preview.reset(); },
  };
}
