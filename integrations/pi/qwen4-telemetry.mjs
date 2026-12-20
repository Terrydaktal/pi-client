import { chatUrl, isAimgr } from "./qwen-api.mjs";
import { readChatStatus, workerFooter, relayOrigin } from "./aimgr-status.mjs";
import { randomBytes } from "node:crypto";
import { piBackendFor } from "./pi-backends.mjs";
import { createQwen4CachePreview, formatQwen4CachePreview, formatQwen4RequestCache,
  measureQwen4RequestCache } from "./qwen4-cache-preview.mjs";
import { readCacheReusePreviewState } from "./qwen-cache-reuse-preview.mjs";
import { OUTPUT_IDLE_MS, createGenerationMeter, formatFinishedProgress, formatGenerationProgress, formatRequestProgress,
  formatRunningTools, reportedOutputTokens, withContinuousUsage } from "./qwen-progress.mjs";
import { formatGenerationStats, formatGpuBusy, formatPrefillRate, REQUEST_PHASE_LABELS,
  requestPhaseStatus } from "./qwen-radiance-scheduler-telemetry.mjs";
import { managedBackend, WAITING_FOR_API } from "./qwen-radiance-connection.mjs";
import { formatCompactionCacheBreakdown } from "./qwen-cache-residency.mjs";
import { getStockCompactionProgress } from "./qwen-stock-compaction.mjs";
import { withFutureThinking } from "./qwen-radiance-thinking.mjs";
import { nativeCacheLoadStatus, nativeSessionLabel as sessionLabel, nativeTelemetryOrigin, nativeTelemetrySessions, readNativeSample } from "./qwen-native-telemetry.mjs";
import { readNativeHealth } from "./qwen-native-health.mjs";
import { nativeAnswerOwner } from "./qwen-radiance-priority.mjs";
import { PROMPT_PROGRESS } from "./qwen-transport-diagnostics.mjs";

export { sessionLabel };

const inventoryIntervalMs = 5000;
const responseGraceMs = 30_000;
const requestContexts = globalThis[Symbol.for("qwen.radiance.request.context")] ??= new Map();
const nativeContexts = new Map();
const pollingClients = new WeakMap();
const count = (n) => Number.isSafeInteger(n) && n >= 0;
const number = (n) => Number.isFinite(n) && n >= 0;
const workerBoot = (stats) => stats?.worker_boot ?? stats?.started_at;

function withSessionLabel(payload, ctx) {
  const label = sessionLabel(ctx);
  return label ? { ...payload, session_id: label } : payload;
}

function cacheRevision(stats, inventory, label) {
  const revision = inventory?.cache_revision;
  if (count(revision) || typeof revision === "string" && revision.length > 0 && revision.length <= 128) {
    return JSON.stringify([workerBoot(stats), revision]);
  }
  const rows = label && Array.isArray(inventory?.sessions)
    ? inventory.sessions.filter(row => row?.label === label).map(row =>
      JSON.stringify([row.disk_tokens, row.resume_tokens, row.on_device, row.on_host])).sort()
    : undefined;
  return JSON.stringify([workerBoot(stats), stats?.total_requests, rows]);
}

const workingStates = new Set(["waiting", "restoring", "preempted", "prefill", "decode"]);
const toolGrammarFields = ["model", "tools", "tool_choice", "parallel_tool_calls", "response_format",
  "add_generation_prompt", "reasoning_format", "chat_template_kwargs", "reasoning_effort", "reasoning", "thinking",
  "enable_thinking", "preserve_thinking"];

function activeRequest(stats, nonce, label) {
  if (!nonce || !Array.isArray(stats?.requests)) return;
  const rows = stats.requests.filter((row) => row?.request_nonce === nonce && workingStates.has(row.state) &&
    (label === undefined || row.session_id === label));
  if (rows.length === 1) return rows[0];
}

function waitingForRequest(state, request, now) {
  const { generation, phaseSince } = state;
  if (generation.lastOutputAt !== undefined && phaseSince <= generation.lastOutputAt &&
      now - generation.lastOutputAt < OUTPUT_IDLE_MS) return;
  if (request?.restoring === true || request?.state === "restoring") {
    return { phase: "loading cached context from disk" };
  }
  if (request?.state === "preempted") return { phase: "waiting for GPU", detail: "request preempted · waiting to resume" };
  if (request?.state !== "waiting") return;
  const blocker = /^coherence-([0-9a-f]{12})[0-9a-f]{52}$/.exec(request.blocking_session_id ?? "");
  const owner = blocker ? `chat ${blocker[1]}` : "another chat";
  switch (request.scheduler_phase) {
    case "priority_wait":
      return { phase: REQUEST_PHASE_LABELS.priority_wait.toLowerCase(), detail: `${owner} keeps the GPU through tools until its answer finishes` };
    case "tool_grace":
      return { phase: REQUEST_PHASE_LABELS.tool_grace.toLowerCase(), detail: `giving ${owner}'s tool time to finish` };
    case "response_outcome":
      return { phase: REQUEST_PHASE_LABELS.tool_grace.toLowerCase(), detail: `confirming whether ${owner} finished with a tool call` };
  }
  return request.waiting_for_slot === true ? { phase: "queued for GPU", detail: "running requests occupy all generation slots" }
    : { phase: "preparing next response" };
}

function measurePrefill(previous, request) {
  if (request?.state !== "prefill" || request.restoring === true || request.output > 0 ||
      !count(request.id) || !count(request.prompt) || !count(request.computed) ||
      !count(request.cached) || request.cached > request.computed || request.cached > request.prompt ||
      !number(request.phase_elapsed_ms)) return undefined;
  return samplePrefill(previous, { id: request.id, prompt: request.prompt, cached: request.cached,
    prepared: Math.min(request.prompt, request.computed) - request.cached, elapsed: request.phase_elapsed_ms });
}

function samplePrefill(previous, sample) {
  const { prepared, elapsed } = sample;
  // Readmission can retain already computed tokens but reset the phase clock.
  // Measure within one continuous prefill period using backend samples.
  if (!previous || previous.id !== sample.id || previous.prompt !== sample.prompt || previous.cached !== sample.cached ||
      previous.prepared > prepared || previous.elapsed > elapsed) {
    return { ...sample, startPrepared: prepared, startElapsed: elapsed };
  }
  const { startPrepared, startElapsed } = previous;
  const rate = prepared === previous.prepared ? previous.rate
    : formatPrefillRate(prepared - startPrepared, elapsed - startElapsed);
  return { ...sample, startPrepared, startElapsed, rate };
}

function progress(state, request, now) {
  const { phase, tools, startedAt, finishedAt, toolsFinishedAt, generation, progressLabel: label } = state;
  if (tools.size) return formatRunningTools([...tools.values()], now, label);
  if (finishedAt !== undefined) return formatFinishedProgress({ finishedAt, toolsFinishedAt, now, label });
  const elapsedSeconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  const lastProgressAt = state.streamPrefillAt ?? state.headersAt;
  if (lastProgressAt !== undefined && !request && !state.modelState &&
      generation.firstDataAt === undefined && now - lastProgressAt >= responseGraceMs) {
    return `${label} response open · no progress reported for ${Math.floor((now - lastProgressAt) / 1000)}s · Esc to stop`;
  }
  const waiting = waitingForRequest(state, request, now);
  const load = nativeCacheLoadStatus(request?.cache_load_progress);
  if (waiting?.phase === "loading cached context from disk" && load?.progress.status === "loading") {
    return `${label} ${load.phase} · ${load.detail}`;
  }
  const phaseElapsed = number(request?.phase_elapsed_ms) ? request.phase_elapsed_ms + now - state.requestObservedAt : now - state.phaseSince;
  const countAge = Math.max(0, Math.floor((now - state.nativeOutputAt) / 1000));
  if (generation.firstDataAt !== undefined) {
    // Show the sampled wall interval between completed decode rounds.
    const round = number(request?.round_interval_ms) && request.round_interval_ms > 0 ? request.round_interval_ms : undefined;
    const acceptance = number(request?.acceptance_rate_3s) && request.acceptance_rate_3s <= 1
      ? request.acceptance_rate_3s : undefined;
    const stats = formatGenerationStats({ requestPhase: { last_round_ms: round, acceptance_rate_3s: acceptance } });
    const idleMs = now - generation.lastOutputAt;
    const idleSeconds = Math.floor(idleMs / 1000);
    const subject = state.toolArguments ? phase.replace(/^generating /, "") : "model output";
    const stalled = idleMs < OUTPUT_IDLE_MS ? undefined : !state.serverAvailable || !request
      ? { phase: "scheduler telemetry unavailable", detail: `backend wait unknown while awaiting ${subject} · client stream unchanged ${idleSeconds}s` }
      : request?.state === "decode" ? { phase: "GPU active", detail: countAge <= 1
        ? `backend token count advancing · next ${subject} stream update pending (${idleSeconds}s since client update)`
        : `backend token count observed unchanged ${countAge}s · client stream unchanged ${idleSeconds}s` }
        : { phase: `waiting for ${subject}`, detail: `this request is no longer scheduled · client completion pending ${idleSeconds}s` };
    const blocked = waiting ?? stalled;
    return formatGenerationProgress({ phase: blocked?.phase ?? phase, outputTokens: generation.outputTokens,
      recentRate: generation.recentRate(now), averageRate: generation.averageRate(), stats,
      firstDataMs: generation.firstDataAt - startedAt, elapsedSeconds, waitingDetail: blocked?.detail, label });
  }
  const prefill = request?.state === "prefill" && count(request.prompt) && count(request.computed)
    ? { prompt: request.prompt, computed: request.computed,
      cached: count(request.cached) && request.cached <= request.computed ? request.cached : null,
      elapsed: phaseElapsed, rate: state.prefill?.rate }
    : !request && state.streamPrefill ? { ...state.streamPrefill,
      computed: state.streamPrefill.prepared + state.streamPrefill.cached } : undefined;
  if (prefill) {
    const { prompt, computed, cached, elapsed, rate } = prefill;
    const diskLoad = load?.progress.status === "loading" ? undefined : load;
    const status = requestPhaseStatus({ requestPhase: { phase: "prefill", input_tokens: prompt,
      computed_tokens: computed, cached_tokens: cached,
      phase_elapsed_ms: elapsed } }, undefined, { diskLoad, prefillRate: rate });
    const submit = request?.cache_load_progress?.restore_submit_ms;
    const detail = number(submit) && cached > 0 ? `${status.detail} · cache restore submission ${(submit / 1000).toFixed(1)}s` : status.detail;
    if (cached === 0) return `${label} ${status.phase} · ${detail}`;
    return formatRequestProgress({ phase: `${status.phase} · ${detail}`, elapsedSeconds, label });
  }
  if (waiting?.detail) return `${label} ${waiting.phase} · ${waiting.detail} • ${elapsedSeconds}s`;
  const backendPhase = request?.state === "decode" ? `awaiting first model output · ${(phaseElapsed / 1000).toFixed(1)}s`
    : waiting?.phase ?? (state.modelState === "loading" ? "loading model and preparing GPU" : undefined);
  return formatRequestProgress({ phase: backendPhase ?? phase,
    contextTokens: request?.state === "prefill" ? undefined : state.promptTokens ?? state.contextTokens,
    elapsedSeconds, label });
}

function pollWorker(fetchImpl, key, freshnessMs, getValue, epoch) {
  let worker = pollingClients.get(fetchImpl);
  if (!worker) pollingClients.set(fetchImpl, worker = new Map());
  const now = performance.now();
  const previous = worker.get(key);
  if (previous && previous.epoch === epoch &&
      (previous.completedAt === undefined || now - previous.completedAt < freshnessMs)) return previous.pending;
  const next = { epoch };
  worker.set(key, next);
  next.pending = getValue().finally(() => { next.completedAt = performance.now(); });
  return next.pending;
}

export default function install(pi, { fetchImpl = fetch, pollMs = 250, previewProvider } = {}) {
  let active;

  function canWarmToolGrammar(state) {
    const stats = state.serverStats;
    return state === active && state.ctx.isIdle?.() && !state.agentRunning && !state.phase &&
      !getStockCompactionProgress(state.ctx)?.running && stats?.tool_grammar_warmup === true &&
      !stats.requests?.some?.(row => workingStates.has(row?.state));
  }

  async function warmToolGrammar(state, stats) {
    const project = previewProvider?.projectSimpleOpenAICompletions;
    if (!project || state.grammarWarm || performance.now() < state.grammarWarmRetryAt) return;
    const { ctx } = state;
    const snapshot = () => {
      if (!canWarmToolGrammar(state) || state.serverStart !== workerBoot(stats) || ctx.model !== state.model ||
          ctx.model.compat?.deferredToolsMode === "kimi") return;
      const source = readCacheReusePreviewState(ctx, false);
      if (!Array.isArray(source?.tools) || !source.tools.length) return;
      const reasoning = pi.getThinkingLevel();
      return { source, reasoning, key: JSON.stringify([workerBoot(stats), reasoning, source.tools]) };
    };
    try {
      const current = snapshot();
      if (!current || state.warmedToolGrammar === current.key) return;
      const controller = state.grammarWarm = new AbortController();
      const signal = AbortSignal.any([controller.signal, state.controller.signal, AbortSignal.timeout(12_000)]);
      const auth = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model);
      if (!auth?.ok || signal.aborted || snapshot()?.key !== current.key) return;
      const model = { ...ctx.model, baseUrl: auth.baseUrl ?? ctx.model.baseUrl };
      if (nativeTelemetryOrigin(model) !== state.origin) return;
      // Reuse the real provider's schema serialization with an empty message list.
      let payload = await project(model, { messages: [], tools: current.source.tools },
        { ...auth, reasoning: current.reasoning });
      if (!payload?.tools?.length || payload.model !== model.id || payload.tool_choice === "none" ||
          signal.aborted || snapshot()?.key !== current.key) return;
      if (current.source.hooks?.before_provider_request?.some(path => path.endsWith("/qwen-radiance-compaction.ts"))) {
        payload = withFutureThinking(payload, ctx);
      }
      const body = JSON.stringify(Object.fromEntries(toolGrammarFields.map(field => [field, payload[field]])));
      const headers = new Headers(auth.headers);
      if (auth.apiKey) headers.set("Authorization", `Bearer ${auth.apiKey}`);
      headers.set("Content-Type", "application/json");
      const response = await fetchImpl(chatUrl(state.origin, "warmGrammar"), {
        method: "POST", headers, body, redirect: "error", signal,
      });
      await response.body?.cancel();
      if (response.ok && !signal.aborted) state.warmedToolGrammar = current.key;
      else if (!signal.aborted) state.grammarWarmRetryAt = performance.now() + 10_000;
    } catch {
      if (!state.grammarWarm?.signal.aborted) state.grammarWarmRetryAt = performance.now() + 10_000;
    } finally {
      state.grammarWarm = undefined;
    }
  }

  function clearContext(state) {
    const contexts = nativeContexts.get(state.contextKey);
    if (contexts?.users.delete(state) && !contexts.users.size) {
      nativeContexts.delete(state.contextKey);
      if (requestContexts.get(state.contextKey) === contexts) requestContexts.delete(state.contextKey);
    }
    state.liveContextTokens = undefined;
    state.promptTokens = undefined;
  }

  function registerContext(state) {
    if (state.contextKey === undefined) return;
    let contexts = nativeContexts.get(state.contextKey);
    if (!contexts) {
      const users = new Set();
      contexts = { users, getContextTokens: () => users.size === 1 ? users.values().next().value.liveContextTokens : undefined };
      nativeContexts.set(state.contextKey, contexts);
    }
    contexts.users.add(state);
    requestContexts.set(state.contextKey, contexts);
  }

  function updateContext(state) {
    if (state.promptTokens === undefined) return;
    const total = state.promptTokens + (state.generation.outputTokens ?? 0);
    if (count(total)) state.liveContextTokens = Math.max(state.liveContextTokens ?? 0, total);
  }

  function observeRequest(state, request) {
    const now = performance.now();
    state.prefill = measurePrefill(state.prefill, request);
    if (!request) { state.generation.setWaiting(false, now); return; }
    state.requestObservedAt = now;
    const nativePhase = request.restoring === true ? "restoring" : request.state;
    if (nativePhase !== state.nativePhase) {
      state.nativePhase = nativePhase;
      state.phaseSince = now;
    }
    const waitingForFirstData = state.generation.firstDataAt === undefined;
    if (!state.streamsUsage && count(request.output) && request.output > 0) state.generation.observe(request.output, false, now);
    if (count(request.output) && request.output > state.nativeOutput) {
      state.nativeOutput = request.output;
      state.nativeOutputAt = now;
    }
    if (waitingForFirstData && state.generation.firstDataAt !== undefined && !state.toolArguments) {
      state.phase = "generating (buffered output)";
    }
    state.generation.setWaiting(Boolean(waitingForRequest(state, request, now)), now);
    if (count(request.prompt) && request.prompt > 0) state.promptTokens = request.prompt;
    updateContext(state);
  }

  const ownRequest = (state) => state.requestOpen
    ? activeRequest(state.sample.stats, state.requestNonce, state.label) : undefined;

  function render(state) {
    const { ui, phase } = state;
    const compaction = getStockCompactionProgress(state.ctx);
    const compacting = compaction?.running === true;
    const request = ownRequest(state);
    if (state.preview) {
      let cache;
      if (compacting) {
        cache = formatCompactionCacheBreakdown(compaction.getCacheProgress(), ui.theme);
      } else if (state.agentRunning || phase) {
        const measured = measureQwen4RequestCache(request);
        if (measured) state.lastMeasuredCache = { generation: state.requestGeneration, readings: measured };
        // A finished request can disappear from the worker feed before its tool result returns.
        const previous = state.lastMeasuredCache;
        const lastMeasured = previous && previous.generation !== state.requestGeneration ? previous.readings : undefined;
        cache = formatQwen4RequestCache(ui.theme, measured, lastMeasured);
      } else if (!state.alternateChat && !state.modelState) {
        const preview = !state.cacheRevision && state.serverAvailable !== false && previewProvider &&
          typeof state.ctx.getCacheReusePreviewState === "function" ? { state: "checking" } : state.preview.read();
        if (preview?.state !== "offline" || preview.lastMatch || state.serverAvailable !== false) {
          cache = formatQwen4CachePreview(preview, ui.theme, state.ctx.getContextUsage?.()?.tokens);
        }
      }
      if (cache !== state.footer) {
        state.footer = cache;
        ui.setStatus(state.statusKey, cache);
      }
    }
    const managed = state.managedConnection === "systemd-fleet";
    const managedStatus = managed ? managedBackend()?.nativeStatus?.(state.model, { apiAvailable: state.serverAvailable }) : undefined;
    const backend = state.alternateChat ?? (state.modelState ? state.health.text : undefined) ?? managedStatus ??
      (state.serverAvailable === undefined ? WAITING_FOR_API : !state.serverAvailable
      ? state.health.text
      : !compacting && !state.agentRunning && !phase && state.serverStats?.requests?.some?.(row => row?.state === "decode" && row.session_id !== state.label)
        ? formatGpuBusy(state.serverStats.waiting) : undefined);
    if (backend !== state.backend) {
      state.backend = backend;
      ui.setStatus(state.connectionKey, backend);
    }
    if (compacting || !phase) return;
    const message = progress(state, request, performance.now());
    if (state.working !== message) {
      state.working = message;
      ui.setWorkingMessage(message);
    }
  }

  function stop() {
    if (!active) return;
    const state = active;
    active = undefined;
    if (nativeTelemetrySessions.get(state.sessionManager) === state) nativeTelemetrySessions.delete(state.sessionManager);
    clearContext(state);
    clearInterval(state.timer);
    state.controller.abort();
    state.preview?.reset();
    if (state.footer !== undefined) state.ui.setStatus(state.statusKey, undefined);
    if (state.backend !== undefined) state.ui.setStatus(state.connectionKey, undefined);
    if (state.working) state.ui.setWorkingMessage();
  }

  function refreshPreview(state) {
    if (state.grammarWarm && !canWarmToolGrammar(state)) state.grammarWarm.abort();
    if (state.preview) {
      if (state.agentRunning || state.phase || getStockCompactionProgress(state.ctx)?.running) state.preview.reset();
      else if (state.modelState || state.serverAvailable === false || !state.cacheRevision) {
        state.preview.pause(state.ctx, state.serverAvailable === false);
      } else state.preview.update(state.ctx, state.origin, state.cacheRevision, state.serverStart);
    }
    render(state);
  }

  async function refreshInventory(state, stats, query, urgent) {
    if (state.inventoryLoading || performance.now() < state.inventoryAt) return;
    state.inventoryLoading = true;
    state.inventoryAt = performance.now() + inventoryIntervalMs;
    const url = chatUrl(state.origin, "sessions") + query;
    try {
      const freshness = urgent && !state.requestOpen ? 0 : inventoryIntervalMs;
      const boot = workerBoot(stats);
      const sessions = await pollWorker(fetchImpl, url, freshness, () => readNativeSample(url, fetchImpl), boot);
      if (state !== active || state.serverAvailable !== true || boot !== state.serverStart) return;
      state.sample.sessions = sessions;
      state.cacheRevision = cacheRevision(state.serverStats, sessions, state.label);
      refreshPreview(state);
    } finally {
      state.inventoryLoading = false;
    }
  }

  async function poll(state, urgent = false) {
    if (state.loading) {
      if (urgent) state.refresh = true;
      return;
    }
    if (!urgent && !state.requestOpen && !getStockCompactionProgress(state.ctx)?.running && performance.now() < state.idlePollAt) return;
    state.loading = true;
    const generation = state.requestGeneration;
    const query = `?${new URLSearchParams({ model: state.modelId })}`;
    const statsUrl = chatUrl(state.origin, "stats") + query;
    try {
      const live = state.requestOpen || getStockCompactionProgress(state.ctx)?.running;
      const freshness = urgent ? 0 : live ? pollMs / 2 : inventoryIntervalMs;
      const { stats, health, alternateChat } = await pollWorker(fetchImpl, statsUrl, freshness, async () => {
        const received = await readNativeSample(statsUrl, fetchImpl);
        if (received?.model === state.modelId) return { stats: received };
        // The frontend serves health while the model is unloaded.
        const health = await readNativeHealth(state.origin, state.modelId, { fetchImpl });
        // A stopped Qwen worker can report 503, or 502 through a relay. Only
        // suppress that failure when the gateway confirms a different chat.
        if (!health.apiAvailable && [502, 503].includes(health.httpStatus) &&
            (isAimgr(state.origin) || relayOrigin(state.origin))) {
          const worker = piBackendFor(state.model)?.managedBackend;
          const gateway = worker && await readChatStatus(state.origin, worker, fetchImpl);
          return { health, alternateChat: workerFooter(gateway, worker) };
        }
        return { health };
      });
      if (state !== active) return;
      getStockCompactionProgress(state.ctx)?.observeRequestStats(stats);
      state.serverStats = stats;
      state.sample.stats = generation === state.requestGeneration ? stats : undefined;
      state.health = health;
      state.alternateChat = alternateChat;
      state.modelState = health?.modelState;
      state.serverAvailable = stats !== undefined || health?.apiAvailable === true;
      if (!stats || workerBoot(stats) !== state.serverStart) {
        state.sample.sessions = undefined;
        state.serverStart = workerBoot(stats);
        state.inventoryAt = 0;
      }
      state.idlePollAt = performance.now() + inventoryIntervalMs;
      // Saved disk inventory can arrive independently of the live request samples.
      if (stats && state.preview) void refreshInventory(state, stats, query, urgent);
      if (stats) void warmToolGrammar(state, stats);
      if (generation === state.requestGeneration) {
        if (state.preview && (!state.inventoryLoading || state.sample.sessions)) {
          state.cacheRevision = cacheRevision(stats, state.sample.sessions, state.label);
        }
        observeRequest(state, ownRequest(state));
      }
      refreshPreview(state);
    } finally {
      state.loading = false;
      if (state.refresh && state === active) {
        state.refresh = false;
        void poll(state, true);
      }
    }
  }

  function bind(ctx, selected = ctx.model) {
    const origin = nativeTelemetryOrigin(selected);
    if (ctx.mode !== "tui" || !origin) { stop(); return; }
    const label = sessionLabel(ctx);
    const { id: modelId, provider } = selected;
    const sessionManager = ctx.sessionManager;
    if (active?.label === label && active?.ui === ctx.ui && active?.origin === origin &&
        active.modelId === modelId && active.provider === provider && active.sessionManager === sessionManager) {
      active.ctx = ctx;
      return active;
    }
    stop();
    const { managedConnection, cachePreview, progressLabel = "Pi" } = piBackendFor(selected);
    const state = { ctx, sessionManager, ui: ctx.ui, model: selected, modelId, provider, origin, label, managedConnection, progressLabel,
      statusKey: `${provider}-cache-residency`, connectionKey: `${provider}-backend-connection`,
      controller: new AbortController(), sample: {}, grammarWarmRetryAt: 0,
      generation: createGenerationMeter(), requestGeneration: 0, tools: new Map(), inventoryAt: 0, idlePollAt: 0 };
    state.contextKey = sessionManager.getSessionFile?.() ?? sessionManager.getSessionId?.();
    if (cachePreview === "native-prefix") {
      state.preview = createQwen4CachePreview(pi, { provider: previewProvider, fetchImpl, modelOrigin: nativeTelemetryOrigin,
        withSessionLabel, onChange: () => { if (state === active) render(state); } });
    }
    active = state;
    nativeTelemetrySessions.set(sessionManager, state);
    state.timer = setInterval(() => { refreshPreview(state); void poll(state); }, pollMs);
    state.timer.unref?.();
    refreshPreview(state);
    void poll(state);
    return state;
  }

  for (const name of ["session_start", "session_switch"]) pi.on(name, (_event, ctx) => { bind(ctx); });
  pi.on("model_select", (event, ctx) => { bind(ctx, event.model); });
  pi.on("session_shutdown", stop);
  for (const name of ["session_tree", "session_compact", "thinking_level_select"]) {
    pi.on(name, (_event, ctx) => {
      const state = bind(ctx);
      if (!state) return;
      state.lastMeasuredCache = undefined;
      refreshPreview(state);
    });
  }
  pi.on("session_before_compact", (_event, ctx) => {
    const state = bind(ctx);
    if (!state) return;
    refreshPreview(state);
    void poll(state, true);
  });
  pi.on("agent_start", (_event, ctx) => {
    const state = bind(ctx);
    if (!state) return;
    state.lastMeasuredCache = undefined;
    state.agentRunning = true;
    state.generation = createGenerationMeter();
    state.startedAt = performance.now();
    state.contextTokens = ctx.getContextUsage?.()?.tokens;
    state.phase = "preparing request";
    refreshPreview(state);
  });

  pi.on("before_provider_request", (event, ctx) => {
    const payload = event.payload;
    if (!nativeTelemetryOrigin(ctx.model) || payload?.model !== ctx.model.id || payload.stream !== true) return;
    const state = bind(ctx);
    const nonce = randomBytes(16).toString("hex");
    const continuous = state?.serverStats?.continuous_usage_stats === true ? withContinuousUsage(payload) : undefined;
    if (state) {
      state.requestGeneration++;
      state.requestOpen = true;
      clearContext(state);
      registerContext(state);
      state.streamsUsage = continuous !== undefined;
      state.generation = createGenerationMeter({ rateFromStream: state.streamsUsage });
      state.requestNonce = nonce;
      state.startedAt = performance.now();
      state.phaseSince = state.startedAt;
      state.prefill = undefined;
      state.streamPrefill = state.streamPrefillAt = undefined;
      state.nativeOutput = 0;
      state.nativeOutputAt = state.startedAt;
      state.nativePhase = undefined;
      state.headersAt = undefined;
      state.finishedAt = state.toolsFinishedAt = undefined;
      state.contextTokens = ctx.getContextUsage?.()?.tokens;
      state.sample.stats = undefined;
      state.tools.clear();
      state.toolArguments = false;
      state.phase = "finalizing and sending request";
      refreshPreview(state);
      void poll(state, true);
    }
    const owner = nativeAnswerOwner(ctx, ctx.model);
    return { ...withSessionLabel(continuous ?? payload, ctx), coherence_request_nonce: nonce, return_progress: true,
      ...(owner && { coherence_answer: owner }) };
  });
  pi.on("after_provider_response", () => {
    if (!active?.requestOpen || active.generation.firstDataAt !== undefined) return;
    active.headersAt = performance.now();
    active.phase = "backend response open; awaiting progress";
    render(active);
  });
  const phases = { thinking_delta: "reasoning", text_delta: "answer", toolcall_delta: "generating tool arguments" };
  function finishRequest(state) {
    if (!state.requestOpen) return;
    clearContext(state);
    state.sample.stats = undefined;
    state.requestOpen = false;
    state.finishedAt = performance.now();
    state.requestGeneration++;
    state.phase = "response complete";
    render(state);
  }
  pi.on("message_update", (event) => {
    if (!active?.requestOpen) return;
    const update = event.assistantMessageEvent;
    if (!update) return;
    const terminal = update.type === "done" || update.type === "error";
    if (terminal) { finishRequest(active); return; }
    const promptProgress = update[PROMPT_PROGRESS];
    if (promptProgress) {
      if (active.generation.firstDataAt !== undefined) return;
      const { total, cache, processed, time_ms } = promptProgress;
      active.streamPrefill = samplePrefill(active.streamPrefill,
        { prompt: total, cached: cache, prepared: processed - cache, elapsed: time_ms });
      active.streamPrefillAt = performance.now();
      active.promptTokens = total;
      updateContext(active);
      render(active);
      return;
    }
    const hasDelta = phases[update.type] !== undefined && typeof update.delta === "string" && update.delta.length > 0;
    const hadFirstData = active.generation.firstDataAt !== undefined;
    const output = active.streamsUsage ? reportedOutputTokens(update) : undefined;
    active.generation.observe(output > 0 ? output : undefined, hasDelta, performance.now());
    if (!hadFirstData && active.generation.firstDataAt !== undefined && !active.toolArguments) {
      active.phase = "generating (buffered output)";
    }
    if (output > 0) {
      const usage = update.partial?.usage;
      if (usage && [usage.input, usage.cacheRead, usage.cacheWrite].every(count)) {
        const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
        if (count(prompt) && prompt > 0) active.promptTokens = prompt;
      }
      updateContext(active);
    }
    if (update.type === "toolcall_start" || update.type === "toolcall_delta") {
      active.toolArguments = true;
      const tool = update.partial?.content?.[update.contentIndex];
      const name = tool?.type === "toolCall" && /^[\w.-]{1,80}$/.test(tool.name) ? tool.name : "tool";
      active.phase = `generating ${name} arguments`;
    } else if (hasDelta) {
      active.toolArguments = false;
      active.phase = phases[update.type];
    }
    render(active);
  });
  pi.on("message_end", (event) => {
    if (active && event.message?.role === "assistant") finishRequest(active);
  });
  pi.on("tool_execution_start", (event) => {
    if (!active?.phase) return;
    active.tools.set(event.toolCallId, { name: /^[\w.-]{1,80}$/.test(event.toolName) ? event.toolName : "tool",
      startedAt: performance.now() });
    render(active);
  });
  pi.on("tool_execution_end", (event) => {
    if (!active?.tools.delete(event.toolCallId)) return;
    if (!active.tools.size) active.toolsFinishedAt = performance.now();
    active.phase = "preparing continuation";
    render(active);
  });
  pi.on("agent_end", () => {
    if (!active) return;
    const wasWorking = active.phase !== undefined;
    clearContext(active);
    active.agentRunning = false;
    active.phase = undefined;
    active.requestOpen = false;
    active.lastMeasuredCache = undefined;
    active.finishedAt = active.toolsFinishedAt = active.startedAt = undefined;
    active.requestGeneration++;
    active.working = undefined;
    active.tools.clear();
    if (wasWorking) active.ui.setWorkingMessage();
    active.inventoryAt = 0;
    active.cacheRevision = undefined;
    refreshPreview(active);
    void poll(active, true);
  });
}
