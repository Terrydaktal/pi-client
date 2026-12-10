import { appendCompactionTiming } from "./qwen-radiance-compaction-progress.mjs";
import { createGenerationMeter, withContinuousUsage } from "./qwen-progress.mjs";
import { formatGenerationStats } from "./qwen-radiance-scheduler-telemetry.mjs";
import { checkpointSummaryWithoutLegacyPlan, sessionEntryProjection } from "./qwen-context-policy.mjs";
import { createNativeCompactionRequest } from "./qwen-native-telemetry.mjs";
import { activeNativePriorityChat, nativeAnswerOwner } from "./qwen-radiance-priority.mjs";
import { piBackendFor } from "./pi-backends.mjs";
import { compactionVariant, resumeInstruction, stockResumeValidation, validateResume } from "./qwen-compaction-handoff.mjs";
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

export function installStockCompaction(pi, { customCompaction, createRequestTelemetry = createNativeCompactionRequest,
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
    if (customCompaction?.(ctx.model)) return;
    if (event.preparation) {
      const previous = event.branchEntries?.findLast((entry) => entry.type === "compaction");
      if (previous && event.preparation.previousSummary === previous.summary) {
        event.preparation.previousSummary = checkpointSummaryWithoutLegacyPlan(previous);
      }
      contextProjections.set(event.preparation, branch => sessionEntryProjection(ctx, ctx.sessionManager.buildContextEntries(), branch));
      if (variant !== "baseline" && piBackendFor(ctx.model)?.compaction === "stock" && ctx.sessionManager.buildContextEntries) {
        event.preparation.checkpoint = (sourceIds, retainedEntryIds, model) => {
          const records = variant === "structured" ? captureContinuityRecords(ctx, { retainedEntryIds }) : undefined;
          const allowed = new Set([...sourceIds, ...(records?.records.flatMap(record => record.sourceEntryIds) ?? [])]);
          const validation = piBackendFor(model)?.managedBackend === "qwen4" ? stockResumeValidation(allowed)
            : { validate: text => validateResume(text, allowed) };
          return {
            instruction: resumeInstruction({ firstKeptEntryId: event.preparation.firstKeptEntryId,
              focus: event.customInstructions, evidence: records && renderContinuityRecords(records, { maxChars: 3000 }) }),
            ...validation,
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
    let phase = "Preparing summary", since = started, requestTelemetry, backendProgress, input, cached, output;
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
      if (requests > 1) lines.push(`  Summary request ${requests}`);
      lines.push("Esc cancel");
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
      begin(model) {
        requests++;
        backendProgress = input = cached = output = undefined;
        hasStreamedOutput = false;
        generation = createGenerationMeter();
        requestTelemetry = createRequestTelemetry(model, activeNativePriorityChat(ctx, model), nativeAnswerOwner(ctx, model), ctx.sessionManager);
        setPhase("Submitting summary request");
        render();
      },
      payload(payload) {
        setPhase("Waiting for summary output");
        render();
        const continuous = requestTelemetry?.supportsContinuousUsage ? withContinuousUsage(payload) : undefined;
        return requestTelemetry?.preparePayload(continuous ?? payload);
      },
      observeEvent(event) {
        const usage = event?.partial?.usage;
        if (count(usage?.output) && usage.output > 0) hasStreamedOutput = true;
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
        return { phase, inputTokens: input,
          computedTokens: count(computedTokens) ? Math.min(input, computedTokens) : undefined,
          cachedTokens: cached, resident: residency };
      },
      finish() {
        if (!running) return;
        running = false;
        unschedule(timer);
        event.signal.removeEventListener("abort", abort);
        attempts.delete(event.signal);
        const ownsUI = sessions.get(key) === controller;
        if (ownsUI) sessions.delete(key);
        if (liveContexts.get(key) === controller) {
          if (previousContext) liveContexts.set(key, previousContext);
          else liveContexts.delete(key);
        }
        if (ownsUI) currentUI()?.setWorkingMessage?.();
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
