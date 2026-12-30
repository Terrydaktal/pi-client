import { formatCompactionCacheBreakdown, formatRequestCache } from "./chat-cache-footer.mjs";
import { appendCompactionTiming } from "./qwen-radiance-compaction-progress.mjs";
import { PROMPT_PROGRESS, streamGenerationStats } from "./qwen-transport-diagnostics.mjs";
import { createGenerationMeter, withContinuousUsage, managedStreamPayload } from "./qwen-progress.mjs";
import { formatGenerationStats } from "./qwen-radiance-scheduler-telemetry.mjs";
import { checkpointSummaryWithoutLegacyPlan, sessionEntryProjection } from "./qwen-context-policy.mjs";
import { createNativeCompactionRequest, nativeSessionLabel } from "./qwen-native-telemetry.mjs";
import { readCacheReusePreviewResult } from "./qwen-cache-reuse-preview.mjs";
import { preserveFutureThinking } from "./qwen-radiance-thinking.mjs";
import { activeNativePriorityChat, nativeAnswerOwner } from "./qwen-radiance-priority.mjs";
import { piBackendFor } from "./pi-backends.mjs";
import { compactionVariant, resumeInstruction, validateStockResume } from "./qwen-compaction-handoff.mjs";
import { captureContinuityRecords, renderContinuityRecords } from "./qwen-compaction-records.mjs";

const sessions = globalThis[Symbol.for("coherence.pi.stock-compaction.sessions")] ??= new Map();
const attempts = globalThis[Symbol.for("coherence.pi.stock-compaction.attempts")] ??= new WeakMap();
const contextProjections = globalThis[Symbol.for("coherence.pi.stock-compaction.context")] ??= new WeakMap();
const liveContexts = globalThis[Symbol.for("qwen.radiance.request.context")] ??= new Map();
const sessionKey = (ctx) => ctx?.sessionManager?.getSessionFile?.() ?? ctx?.sessionManager?.getSessionId?.();
const count = (n) => Number.isSafeInteger(n) && n >= 0;
const integer = new Intl.NumberFormat("en-GB");
const elapsed = (ms) => ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` :
  `${Math.floor(ms / 60_000)}m ${Math.floor(ms % 60_000 / 1000)}s`;

export function getStockCompactionProgress(ctx) {
  return sessions.get(sessionKey(ctx));
}

export default function stockCompaction(pi) {
  installStockCompaction(pi);
}

// Avoid prefilling a long chat just to summarize its older, usually much smaller
// portion. A hit on the static system prompt alone is rarely worth a replay.
function reusable(total, cached) {
  return count(total) && total > 0 && count(cached) && cached <= total && cached >= total / 2;
}

function checkpointContinuation(ctx, model, instruction, history, { projectConversation, createRequestTelemetry, fetcher }) {
  const profile = piBackendFor(model);
  if (profile?.compaction !== "stock" || !profile.tokenizer?.request || !profile.tokenizer.readCount ||
      model.id !== ctx.model?.id || model.provider !== ctx.model.provider || model.baseUrl !== ctx.model.baseUrl) return;
  // Reuse needs an exact prompt size and either a prefix preview or an
  // early cache measurement. Disk snapshots and worker names are irrelevant.
  const native = profile.telemetry === "native-stats" && profile.cachePreview === "native-prefix";
  const streamed = profile.telemetry === "usage-stream" && profile.promptProgress === true;
  if (!native && !streamed) return;
  const label = native && nativeSessionLabel(ctx);
  if (native && !label) return;
  const last = history.messages.findLast(message => message.role === "assistant");
  if (!last || last.model !== model.id || last.provider !== model.provider ||
      !history.messages.some(message => message.role === "system")) return;
  const telemetry = native ? createRequestTelemetry(model, activeNativePriorityChat(ctx, model),
    nativeAnswerOwner(ctx, model), ctx.sessionManager, label) : undefined;
  if (native && !telemetry) return;
  const context = projectConversation(ctx, history.messages);
  const status = { fallback: "cache check unavailable" };
  const note = { role: "user", content: [{ type: "text", text: instruction }], timestamp: Date.now() };
  let awaitingCache = !native;
  return {
    context: { ...context, messages: [...context.messages, note] },
    telemetry, status,
    async preparePayload(original, options) {
      const payload = preserveFutureThinking(original, ctx);
      if (payload?.model !== model.id || !payload.stream || !Array.isArray(payload.messages)) {
        throw new Error("Unexpected compaction request");
      }
      // Inspect the provider's actual projection, including thinking and tools.
      // Runtime streams sometimes resolve their own credentials after compact().
      const auth = options.apiKey || options.headers ? options : await ctx.modelRegistry.getApiKeyAndHeaders(model);
      if (auth.ok === false || (auth.baseUrl && auth.baseUrl !== model.baseUrl)) throw new Error("Tokenizer unavailable");
      const headers = { "Content-Type": "application/json", ...(auth.apiKey && { Authorization: `Bearer ${auth.apiKey}` }),
        ...Object.fromEntries(Object.entries(auth.headers ?? {}).filter(([, value]) => value != null)) };
      const { url, payload: body } = profile.tokenizer.request(model.baseUrl, {
        model: payload.model, messages: payload.messages, tools: payload.tools,
        chat_template_kwargs: payload.chat_template_kwargs, ...(label && { session_id: label, tool_choice: "none" }),
      });
      const signal = AbortSignal.any([options.signal, AbortSignal.timeout(15_000)]);
      const response = await fetcher(url, { method: "POST", headers, body: JSON.stringify(body), signal, redirect: "error" });
      const result = await readCacheReusePreviewResult(response);
      signal.throwIfAborted();
      const tokens = profile.tokenizer.readCount(result);
      if (!count(tokens) || !tokens) throw new Error("Missing exact prompt size");
      const room = Math.min(model.contextWindow, profile.contextWindow ?? model.contextWindow) - tokens;
      if (!count(room) || room < 2048) {
        status.fallback = "too little room for the checkpoint";
        throw new Error(status.fallback);
      }
      if (native && !reusable(tokens, result.matched_tokens)) {
        status.fallback = "insufficient cached history";
        throw new Error(status.fallback);
      }
      const prepared = { ...payload, tool_choice: "none" };
      const limit = Object.hasOwn(payload, "max_completion_tokens") ? "max_completion_tokens" : "max_tokens";
      prepared[limit] = Math.min(room, payload[limit] ?? model.maxTokens ?? room);
      const request = native
        ? telemetry.preparePayload(telemetry.supportsContinuousUsage ? withContinuousUsage(prepared) ?? prepared : prepared)
        : managedStreamPayload(prepared, ctx, model);
      if (!request?.return_progress) throw new Error("Compaction progress unavailable");
      status.fallback = "continuation did not yield a usable checkpoint";
      return request;
    },
    cacheMiss(event) {
      // Progress-capable engines report the cache count as prefill starts.
      // Only act on that first sample. Never interrupt a summary already generating.
      if (!awaitingCache) return false;
      const sample = event[PROMPT_PROGRESS];
      if (sample) {
        awaitingCache = false;
        if (reusable(sample.total, sample.cache)) return false;
        status.fallback = "insufficient cached history";
        return true;
      }
      if (event.type === "text_delta" || event.type === "thinking_delta" || event.partial?.usage?.output > 0) {
        awaitingCache = false;
      }
      return false;
    },
  };
}

export function installStockCompaction(pi, { customCompaction, createRequestTelemetry = createNativeCompactionRequest,
  projectConversation, fetcher = fetch,
  variant = compactionVariant(),
  now = () => performance.now(),
  schedule = setInterval, unschedule = clearInterval } = {}) {
  function dispose(ctx) { getStockCompactionProgress(ctx)?.finish(); }

  globalThis[Symbol.for("coherence.pi.branch-summary.project")] = (sessionManager, branch, entries) => {
    const active = sessionManager.buildContextEntries();
    const ids = new Set(active.map(entry => entry.id));
    const project = sessionEntryProjection({ sessionManager }, active, branch);
    return entries.filter(entry => ids.has(entry.id)).map(project).filter(Boolean);
  };

  pi.on("session_before_compact", (event, ctx) => {
    if (event.preparation) {
      contextProjections.set(event.preparation, branch => sessionEntryProjection(ctx, ctx.sessionManager.buildContextEntries(), branch));
    }
    if (customCompaction?.(ctx.model)) return;
    if (event.preparation) {
      const previous = event.branchEntries?.findLast((entry) => entry.type === "compaction");
      if (previous && event.preparation.previousSummary === previous.summary) {
        event.preparation.previousSummary = checkpointSummaryWithoutLegacyPlan(previous);
      }
      if (variant !== "baseline" && piBackendFor(ctx.model)?.compaction === "stock" && ctx.sessionManager.buildContextEntries) {
        event.preparation.checkpoint = (sourceIds, retainedEntryIds, model) => {
          const records = variant === "structured" ? captureContinuityRecords(ctx, { retainedEntryIds }) : undefined;
          const allowed = new Set([...sourceIds, ...(records?.records.flatMap(record => record.sourceEntryIds) ?? [])]);
          const instruction = resumeInstruction({ firstKeptEntryId: event.preparation.firstKeptEntryId,
            focus: event.customInstructions, evidence: records && renderContinuityRecords(records, { maxChars: 3000 }) });
          return {
            instruction,
            ...(projectConversation && { continuation: history =>
              checkpointContinuation(ctx, model, instruction, history, { projectConversation, createRequestTelemetry, fetcher }) }),
            validate: text => validateStockResume(text, allowed),
            ...(records ? { continuity: { records } } : {}),
          };
        };
      }
    }
    const key = sessionKey(ctx);
    if (ctx.mode !== "tui" || key === undefined ||
        typeof event.signal?.addEventListener !== "function" || event.signal.aborted) return;
    dispose(ctx);
    const started = now();
    const previousContext = liveContexts.get(key);
    const leaf = ctx.sessionManager.getLeafId?.();
    let finishHandler, continuationStatus, fallback;
    let phase = "Preparing summary", since = started, requestTelemetry, requestModel, backendProgress, input, cached, output;
    const profile = piBackendFor(ctx.model);
    const streamKey = profile?.telemetry === "usage-stream" ? ctx.model.provider + "-cache-residency" : undefined;
    let lastCache;
    let generation = createGenerationMeter();
    let timer, lastMessage, running = true, requests = 0, hasStreamedOutput = false;

    function currentUI() {
      // An SDK caller can invalidate its extension context while an update is queued.
      try { return ctx.ui; }
      catch { return undefined; }
    }

    function render() {
      if (!running || sessions.get(key) !== controller) return;
      const ui = currentUI();
      if (!ui) { controller.finish(); return; }
      if (streamKey) {
        const cache = formatCompactionCacheBreakdown(controller.getCacheProgress(), ui.theme);
        if (cache !== lastCache) ui.setStatus?.(streamKey, cache);
        lastCache = cache;
      }
      const at = now();
      const lines = [`Compacting context · ${elapsed(at - started)} total`, `  › ${phase} · ${elapsed(at - since)}`];
      if (backendProgress?.cacheLoadStatus) lines.push(`    ${backendProgress.cacheLoadStatus}`);
      if (count(input)) {
        lines.push(`  Input: ${integer.format(input)} tokens` + (count(cached)
          ? ` · ${integer.format(cached)} cached · ${integer.format(input - cached)} uncached` : ""));
      }
      const computed = backendProgress?.computedTokens;
      if (backendProgress?.phase === "prefill" && count(cached) && count(computed) &&
          cached <= computed && computed <= input) {
        lines.push(`    Prefilled ${integer.format(computed - cached)} / ${integer.format(input - cached)} uncached tokens`);
      }
      if (count(output) && output > 0) {
        const recentRate = generation.recentRate(at);
        const averageRate = generation.averageRate();
        const stats = formatGenerationStats({ requestPhase: backendProgress?.generationStats });
        lines.push(`  Summary: ${integer.format(output)} tokens` + [
          recentRate === undefined ? undefined : `${recentRate.toFixed(1)} t/s`,
          averageRate === undefined ? undefined : `${averageRate.toFixed(1)} t/s avg`, stats,
        ].filter(Boolean).map(value => ` · ${value}`).join(""));
      }
      if (fallback) lines.push(`  Summarising older turns · ${fallback}`);
      else if (requests > 1) lines.push(`  Summary request ${requests} · ${event.preparation?.isSplitTurn && !event.preparation?.checkpoint ? "summarising the split turn" : "additional attempt"}`);
      lines.push(finishHandler ? "Esc cancel · Alt+C finish now" : "Esc cancel");
      const message = lines.join("\n");
      if (message !== lastMessage) {
        lastMessage = message;
        ui.setWorkingMessage?.(message);
      }
    }

    function setPhase(next) {
      if (next !== phase) {
        phase = next;
        since = now();
      }
    }

    function observeUsage(usage) {
      if (!usage) return;
      if ([usage.input, usage.cacheRead, usage.cacheWrite].every(count)) {
        const total = usage.input + usage.cacheRead + usage.cacheWrite;
        if (total > 0 && count(total)) {
          input = total;
          cached = usage.cacheRead;
        }
      }
      updateOutput(usage.output);
    }

    function updateOutput(next) {
      if (!count(next) || next <= (output ?? 0)) return;
      output = next;
      generation.observe(next, false, now());
    }

    const controller = {
      get running() { return running; },
      setFinishHandler(handler) { finishHandler = running ? handler : undefined; },
      requestFinish(current) {
        if (!running || !finishHandler || event.signal.aborted || sessions.get(sessionKey(current)) !== controller ||
            current.sessionManager.getLeafId?.() !== leaf || current.model?.id !== requestModel?.id ||
            current.model?.provider !== requestModel?.provider) return;
        const finish = finishHandler;
        finishHandler = undefined;
        finish();
        setPhase("Saving partial checkpoint");
        render();
      },
      begin(model, continuation) {
        requestModel = model;
        fallback = continuationStatus?.fallback;
        continuationStatus = continuation?.status;
        finishHandler = undefined;
        backendProgress = input = cached = output = undefined;
        hasStreamedOutput = false;
        generation = createGenerationMeter();
        requestTelemetry = continuation ? continuation.telemetry :
          createRequestTelemetry(model, activeNativePriorityChat(ctx, model), nativeAnswerOwner(ctx, model), ctx.sessionManager);
        setPhase(continuation ? "Checking conversation cache" : "Submitting summary request");
        render();
      },
      payload(payload) {
        requests++;
        setPhase("Waiting for summary output");
        render();
        if (continuationStatus) return payload;
        const stream = managedStreamPayload(payload, ctx, requestModel);
        if (stream) return stream;
        const continuous = requestTelemetry?.supportsContinuousUsage ? withContinuousUsage(payload) : undefined;
        return requestTelemetry?.preparePayload(continuous ?? payload);
      },
      observeEvent(event) {
        const sample = event?.[PROMPT_PROGRESS];
        if (sample && !hasStreamedOutput) {
          input = sample.total;
          cached = sample.cache;
          backendProgress = { phase: "prefill", computedTokens: sample.processed };
          setPhase("Prefilling summary request");
          render();
          return;
        }
        const usage = event?.partial?.usage;
        if (backendProgress?.phase === "prefill" && !usage?.output && event?.type === "usage_update") return;
        if (count(usage?.output) && usage.output > 0) {
          hasStreamedOutput = true;
          if (!requestTelemetry) backendProgress = { phase: "generate",
            generationStats: streamGenerationStats(event.partial) ?? backendProgress?.generationStats };
        }
        observeUsage(usage);
        if (["thinking_delta", "text_delta"].includes(event?.type) && event.delta) {
          generation.observe(undefined, true, now());
          setPhase("Generating summary");
        }
        render();
      },
      response(message) {
        observeUsage(message?.usage);
        setPhase(["error", "aborted"].includes(message?.stopReason) ? "Waiting for summary retry" : "Saving compacted context");
        render();
      },
      observeRequestStats(stats) {
        if (!running) return;
        const next = requestTelemetry?.readStats(stats);
        if (!next) return;
        backendProgress = next;
        if (count(next.promptTokens) && next.promptTokens > 0) input = next.promptTokens;
        if (count(next.cachedTokens) && next.cachedTokens <= input) cached = next.cachedTokens;
        if (!hasStreamedOutput) updateOutput(next.outputTokens);
        if (phase === "Saving compacted context" || phase === "Waiting for summary retry") return;
        generation.setWaiting(next.waitingForOutput, now());
        if (next.phase === "restore") setPhase("Restoring the summary request’s cached prefix");
        else if (next.phase === "wait") setPhase("Waiting for the GPU");
        else if (next.phase === "prefill") setPhase("Prefilling summary request");
        else if (next.phase === "generate" && output > 0) setPhase("Generating summary");
        render();
      },
      getContextTokens() {
        const total = count(input) ? input + (output ?? 0) : undefined;
        return running && count(total) ? total : undefined;
      },
      getCacheProgress() {
        if (!running || !count(input)) return;
        if (!["prefill", "generate"].includes(backendProgress?.phase)) {
          return { phase: "wait", inputTokens: input };
        }
        const { phase, computedTokens, residency } = backendProgress;
        if (streamKey) {
          return { phase, inputTokens: input, cachedTokens: cached, diskSnapshots: profile.diskSnapshots,
            computedTokens: phase === "generate" ? input : computedTokens,
            resident: profile.activeKv === "cpu" ? "ram" : profile.activeKv === "gpu" ? "gpu" : undefined };
        }
        return { phase, inputTokens: input,
          computedTokens: count(computedTokens) ? Math.min(input, computedTokens) : undefined,
          cachedTokens: cached, resident: residency };
      },
      finish() {
        if (!running) return;
        running = false;
        finishHandler = undefined;
        unschedule(timer);
        event.signal.removeEventListener("abort", abort);
        attempts.delete(event.signal);
        const ownsUI = sessions.get(key) === controller;
        if (ownsUI) sessions.delete(key);
        if (liveContexts.get(key) === controller) {
          if (previousContext) liveContexts.set(key, previousContext);
          else liveContexts.delete(key);
        }
        if (ownsUI) {
          const ui = currentUI();
          if (streamKey) ui?.setStatus?.(streamKey, formatRequestCache(ui.theme, undefined, undefined, false));
          ui?.setWorkingMessage?.();
        }
        return Math.max(0, Math.round(now() - started));
      },
    };
    const abort = () => controller.finish();
    sessions.set(key, controller);
    attempts.set(event.signal, controller);
    liveContexts.set(key, controller);
    event.signal.addEventListener("abort", abort, { once: true });
    timer = schedule(render, 100);
    timer?.unref?.();
    render();
  });

  pi.on("session_compact", (event, ctx) => {
    const elapsedMs = getStockCompactionProgress(ctx)?.finish();
    if (!count(elapsedMs)) return;
    try { appendCompactionTiming(pi, event, ctx, { elapsedMs, transcriptAppended: true }); }
    catch (error) { ctx.ui.notify?.(`Could not save compaction duration: ${error.message}`, "warning"); }
  });
  for (const event of ["session_shutdown", "session_switch", "model_select"]) {
    pi.on(event, (_event, ctx) => dispose(ctx));
  }
}
