import { createQueryPrefillRecorder, isAssistantResponse, readGeneratedBlockCounts, readResponsePhaseDurations,
  readRequestTiming, readToolPrefillTokens, readQueryPrefillTokens, trackQuerySource } from "./qwen-response-receipts.mjs";

const key = "qwenResponseMetrics";
const userStop = Symbol.for("qwen-r9700:user-stop:v1");
const userStopWall = Symbol.for("qwen-r9700:user-stop-wall:v1");
const promptStart = Symbol.for("qwen-r9700:prompt-start:v1");
const terminalOutputTokens = Symbol.for("qwen-r9700:terminal-output-tokens:v1");
const positiveTokenCount = (count) => Number.isSafeInteger(count) && count > 0 ? count : undefined;
const blockText = (block) => block?.type === "thinking" ? block.thinking : block?.type === "text" ? block.text : undefined;
const tokenEstimate = (characters) => Math.ceil(characters / 4);
const toolArgumentCharacters = (block) => JSON.stringify(block.arguments)?.length ?? 0;
const isCompleteToolCall = (block) => block?.type === "toolCall" && typeof block.id === "string" && block.id.length > 0 &&
  typeof block.name === "string" && block.name.length > 0 && block.arguments !== null &&
  typeof block.arguments === "object" && !Array.isArray(block.arguments);
const incompleteToolResponse = (reason) => reason === "aborted" || reason === "error" || reason === "length";

function userStopTime(event, received) {
  const endedAt = event[userStop];
  if (!Number.isFinite(endedAt) || endedAt < 0) return;
  const wall = event[userStopWall];
  // Older SDKs only recorded the monotonic Escape instant. Subtract the
  // teardown time from the wall clock observed at event delivery.
  const completedAt = Number.isSafeInteger(wall) && wall >= 0 ? wall
    : received.completedAt - Math.round(received.endedAt - endedAt);
  return { endedAt, completedAt };
}

function observePhaseDurations(response, message) {
  response.request = readRequestTiming(message) ?? response.request;
  const timing = readResponsePhaseDurations(message);
  if (timing?.prefillMs !== undefined) response.prefillMs = timing.prefillMs;
  if (timing?.generationMs !== undefined &&
      (!timing.generationEstimated || response.generationMs === undefined || response.generationEstimated)) {
    response.generationMs = timing.generationMs;
    response.generationEstimated = timing.generationEstimated === true;
  }
}

function requestStartupBreakdown(turn, response, endedAt) {
  const timing = response.request;
  if (!timing) return;
  const { setupAt, fetchAt, firstOutputAt, phases } = timing;
  if (!(setupAt >= turn.startedAt && fetchAt >= setupAt && fetchAt <= endedAt)) return;
  const breakdown = { clientSetupMs: fetchAt - setupAt };
  const prefillMs = response.prefillMs;
  if (firstOutputAt >= fetchAt && firstOutputAt <= endedAt && prefillMs !== undefined) {
    let remaining = firstOutputAt - fetchAt - prefillMs;
    const backendFields = ["serverSetupMs", "admissionMs", "cacheRestoreMs"];
    const backendMs = backendFields.reduce((sum, field) => sum + (phases?.[field] ?? 0), 0);
    if (backendMs <= remaining) {
      for (const field of backendFields) {
        if (phases?.[field] !== undefined) breakdown[field] = phases[field];
      }
      remaining -= backendMs;
    }
    if (remaining >= 0) breakdown.requestOverheadMs = remaining;
  }
  return breakdown;
}

function queryStartupOverhead(turn, request, phases, requireServerTiming) {
  if (request?.requestOverheadMs === undefined || (requireServerTiming && phases?.serverSetupMs === undefined) ||
      (phases?.cacheRestoreMs !== undefined && request.cacheRestoreMs === undefined)) return;
  return (turn.submissionMs ?? 0) + request.clientSetupMs +
    (request.serverSetupMs ?? 0) + (request.admissionMs ?? 0) + request.requestOverheadMs;
}

function addRequestBreakdown(turn, response, endedAt, generationMs, interrupted) {
  const breakdown = requestStartupBreakdown(turn, response, endedAt);
  if (!breakdown) return;
  const { firstOutputAt, lastOutputAt, phases } = response.request;
  if (lastOutputAt >= firstOutputAt && lastOutputAt <= endedAt && generationMs !== undefined) {
    const preemptionMs = phases?.preemptionMs;
    const decodeMs = generationMs + (preemptionMs ?? 0);
    const afterDecodeMs = endedAt - firstOutputAt - decodeMs;
    if (afterDecodeMs >= 0) {
      if (preemptionMs !== undefined) breakdown.preemptionMs = preemptionMs;
      // The first observed frame may reach Pi later than the first sampled
      // token. Keep the portion of the observed tail that fits after decode.
      if (!interrupted) breakdown.responseTailMs = Math.min(endedAt - lastOutputAt, afterDecodeMs);
    }
  }
  for (const [field, value] of Object.entries(breakdown)) {
    turn.requestBreakdown[field] = (turn.requestBreakdown[field] ?? 0) + value;
  }
  return breakdown;
}

function addRequestDurations(turn, response, endedAt, interrupted = false) {
  let generationMs = response?.generationMs;
  let estimated = response?.generationEstimated;
  if (generationMs === undefined || (estimated && response.lastOutputAt > endedAt)) {
    const span = Math.min(response?.lastOutputAt, endedAt) - response?.firstOutputAt;
    generationMs = span > 0 ? span : undefined;
    estimated = generationMs !== undefined;
  }
  // A missing request makes the measured subtotal partial. A turn with no
  // measurement for a phase has no duration for that phase.
  if (generationMs !== undefined) {
    turn.generationMs = (turn.generationMs ?? 0) + generationMs;
    turn.generationEstimated ||= estimated;
  } else turn.generationPartial = true;
  if (response?.prefillMs !== undefined) turn.prefillMs = (turn.prefillMs ?? 0) + response.prefillMs;
  else turn.prefillPartial = true;
  return addRequestBreakdown(turn, response, endedAt, generationMs, interrupted);
}

function toolDuration(runs, startedAt, endedAt, stopped = false) {
  // Runs are appended in start order. Cover only their union and clip teardown
  // that finishes after Escape, including tools still active at that instant.
  let coveredUntil = startedAt, total = 0;
  for (const run of runs) {
    if (run.end === undefined && !stopped) return;
    const end = Math.min(run.end ?? endedAt, endedAt);
    total += Math.max(0, end - Math.max(coveredUntil, run.start));
    coveredUntil = Math.max(coveredUntil, end);
  }
  return total;
}

function finishToolBatch(turn, toolCallId, run, endedAt) {
  const batch = turn.toolBatch;
  if (!batch) return;
  if (run?.end === undefined || batch.ids[batch.results] !== toolCallId) {
    turn.toolBatch = undefined;
    return;
  }
  if (++batch.results < batch.ids.length) return;
  turn.toolBatch = undefined;
  const runs = turn.toolRuns.slice(batch.firstRun);
  if (runs.length === batch.ids.length) return toolDuration(runs, runs[0].start, endedAt);
}

function turnTotal(turn, { endedAt, completedAt }, stopped, tokens, prefillKnown = true) {
  const toolMs = turn.toolTimingIncomplete ? undefined : toolDuration(turn.toolRuns, turn.startedAt, endedAt, stopped);
  const elapsedMs = Math.max(0, endedAt - turn.startedAt);
  const measuredMs = (toolMs ?? 0) + (turn.generationMs ?? 0) + (turn.prefillMs ?? 0);
  const breakdown = {};
  let remaining = elapsedMs - measuredMs;
  const compactionMs = turn.compactions.reduce((sum, { start, end }) =>
    sum + Math.max(0, Math.min(end ?? (stopped ? endedAt : start), endedAt) - start), 0);
  // Conserve actual wall time when a provider's clocks or overlapping lanes
  // cannot be reconciled. Never manufacture a positive remainder.
  for (const [field, value] of Object.entries({ compactionMs, submissionMs: turn.submissionMs, ...turn.requestBreakdown })) {
    if (!(value > 0 && value <= remaining)) continue;
    breakdown[field] = value;
    remaining -= value;
  }
  const wholeCount = turn.prefillRequests > 0 && turn.prefillRequests === turn.exactPrefillRequests;
  const attributed = turn.prefilledTokens === undefined && turn.queryPrefilledTokens === undefined ? undefined
    : (turn.prefilledTokens ?? 0) + (turn.queryPrefilledTokens ?? 0);
  const prefilled = wholeCount ? turn.countedPrefillTokens : prefillKnown ? attributed : undefined;
  return Object.freeze({
    elapsedMs,
    completedAt,
    ...(stopped ? { stopped: true } : {}),
    ...(Number.isSafeInteger(tokens) ? { tokens } : {}),
    ...(!stopped && turn.estimated ? { estimated: true } : {}),
    ...(prefilled !== undefined ? { prefilledTokens: prefilled,
      ...(wholeCount ? { prefillCountScope: "turn" } : turn.prefillEstimated ? { prefillEstimated: true } : {}) } : {}),
    ...(turn.generationMs !== undefined ? { generationMs: turn.generationMs,
      ...(turn.generationPartial ? { generationPartial: true } : {}),
      ...(turn.generationEstimated ? { generationEstimated: true } : {}) } : {}),
    ...(turn.prefillMs !== undefined ? { prefillMs: turn.prefillMs,
      ...(turn.prefillPartial ? { prefillPartial: true } : {}) } : {}),
    ...(toolMs !== undefined ? { toolMs } : {}),
    ...breakdown,
    ...(breakdown.requestOverheadMs !== undefined ? { requestOverheadEstimated: true } : {}),
    ...(breakdown.responseTailMs !== undefined ? { responseTailEstimated: true } : {}),
    ...(remaining >= 0 ? { unattributedMs: remaining,
      ...(turn.generationEstimated ? { unattributedEstimated: true } : {}) } : {}),
  });
}

function recordPrefillCount(turn, message, partial) {
  turn.prefillRequests++;
  for (const usage of [message?.usage, partial?.usage]) {
    if (!usage || ![usage.input, usage.cacheRead, usage.cacheWrite].every((n) => Number.isSafeInteger(n) && n >= 0)) continue;
    const computed = usage.input + usage.cacheWrite;
    if (!Number.isSafeInteger(computed + usage.cacheRead) || computed + usage.cacheRead === 0) continue;
    turn.exactPrefillRequests++;
    turn.countedPrefillTokens += computed;
    break;
  }
  turn.queryPrefilledTokens ??= readQueryPrefillTokens(message, turn.queryMessage) ??
    readQueryPrefillTokens(partial, turn.queryMessage);
}

function blockMetric(state, characters = state.characters) {
  const exact = state.exactTokens !== undefined && characters === state.characters;
  return Object.freeze({
    index: state.index,
    elapsedMs: exact && state.exactElapsedMs !== undefined ? state.exactElapsedMs : Math.max(0, state.lastAt - state.firstAt),
    tokens: exact ? state.exactTokens : tokenEstimate(characters),
    ...(exact ? { exact: true } : {}),
  });
}

function toolCallMetric(id, observedMs, measured) {
  const elapsedMs = measured?.elapsedMs ?? observedMs;
  return Object.freeze({ id, elapsedMs, ...(measured ? { tokens: measured.tokens, exact: true } : {}) });
}

function observeGeneratedBlockCounts(response, counts) {
  if (!counts || response.generatedBlockCounts === counts) return;
  response.generatedBlockCounts = counts;
  response.generatedTools = counts.tools && new Map(counts.tools.map(tool => [tool.id, tool]));
  for (const completed of response.completedTools.values()) {
    const { id, elapsedMs, tokens } = completed.metric;
    const metric = toolCallMetric(id, completed.observedMs, response.generatedTools?.get(id));
    if (tokens === metric.tokens && elapsedMs === metric.elapsedMs) continue;
    completed.metric = metric;
    response.snapshot = undefined;
  }
  // The OpenAI adapter assembles one reasoning and one visible text block.
  // Fall back if a different adapter produces multiple blocks of either kind.
  const occurrences = { reasoning: 0, text: 0 };
  for (const state of response.observed.values()) {
    occurrences[state.type === "thinking" ? "reasoning" : "text"] += 1;
  }
  for (const state of response.observed.values()) {
    const kind = state.type === "thinking" ? "reasoning" : "text";
    const tokens = occurrences[kind] === 1 ? counts[kind] : undefined;
    const elapsedMs = tokens === undefined ? undefined : counts.elapsedMs?.[kind];
    if (state.exactTokens === tokens && state.exactElapsedMs === elapsedMs) continue;
    state.exactTokens = tokens;
    state.exactElapsedMs = elapsedMs;
    const completed = response.completed.get(state.index);
    if (tokens === undefined && completed?.receiptOnly) {
      response.completed.delete(state.index);
    } else {
      response.completed.set(state.index, {
        ...completed, metric: blockMetric(state), receiptOnly: completed?.receiptOnly ?? !completed,
      });
    }
    response.snapshot = undefined;
  }
}

function observeTextBlock(response, update, block, now) {
  const { type, contentIndex: index, delta } = update;
  const text = blockText(block);
  const hasDelta = (type === "text_delta" || type === "thinking_delta") &&
    typeof delta === "string" && delta.length > 0 && typeof text === "string";
  const movesToNext = (hasDelta || type === "text_start" || type === "thinking_start" || type === "toolcall_start") &&
    response.active !== undefined && response.active !== index;
  const endsBlock = type === "text_end" || type === "thinking_end";
  const completeIndex = movesToNext ? response.active : endsBlock ? index : undefined;
  const complete = response.observed.get(completeIndex);
  const completed = response.completed.get(completeIndex);
  if (complete && (!completed || movesToNext || completed.receiptOnly)) {
    response.completed.set(completeIndex, { metric: blockMetric(complete), followedByAnotherBlock: movesToNext });
    response.snapshot = undefined;
  }
  if (completeIndex === response.active) response.active = undefined;
  if (!hasDelta) return;

  // The adapter can resume a provisional block after an interleaved delta.
  // A previous receipt only covers the text delivered before that receipt.
  const at = now();
  let state = response.observed.get(index);
  if (!state) {
    state = { index, type: block.type, firstAt: at, lastAt: at, characters: 0 };
    response.observed.set(index, state);
  }
  state.lastAt = at;
  state.characters += delta.length;
  state.exactTokens = undefined;
  state.exactElapsedMs = undefined;
  if (response.completed.delete(index)) response.snapshot = undefined;
  response.active = index;
}

function messageTokenEstimate(message) {
  let characters = 0;
  for (const block of message.content ?? []) {
    if (block.type === "toolCall") {
      characters += (block.name?.length ?? 0) + toolArgumentCharacters(block);
    } else {
      characters += blockText(block)?.length ?? 0;
    }
  }
  return tokenEstimate(characters);
}

function toolResultTokenEstimate(result) {
  // Match the tool card's text and image size heuristic when usage is absent.
  let characters = 0;
  for (const block of result.content ?? []) {
    if (block.type === "text") characters += block.text?.length ?? 0;
    else if (block.type === "image") characters += 4800;
  }
  return tokenEstimate(characters);
}

function addToolPrefill(turn, tokens, interrupted) {
  const results = turn.pendingToolResults;
  if (!results.length) return;
  if (tokens !== undefined) {
    // The batch total already includes the shared tokens displayed on its last card.
    turn.prefilledTokens = (turn.prefilledTokens ?? 0) + tokens;
  } else {
    if (interrupted) return;
    turn.prefilledTokens = results.reduce((count, result) => count + toolResultTokenEstimate(result), turn.prefilledTokens ?? 0);
    turn.prefillEstimated = true;
  }
  results.length = 0;
}

function observeToolCall(response, update, block, stopReason, now) {
  const { type, contentIndex: index, delta } = update;
  if (type !== "toolcall_start" && type !== "toolcall_delta" && type !== "toolcall_end") return;
  const call = type === "toolcall_end" ? update.toolCall ?? block : block;
  if (call?.type !== "toolCall" || response.completedTools.has(index)) return;
  const hasDelta = type === "toolcall_delta" && typeof delta === "string" && delta.length > 0;
  let state = response.observedTools.get(index);
  const at = !state || hasDelta ? now() : undefined;
  if (!state) {
    state = { firstAt: at, lastAt: at };
    response.observedTools.set(index, state);
  }
  if (hasDelta) state.lastAt = at;
  if (type === "toolcall_end" && !incompleteToolResponse(stopReason) && isCompleteToolCall(call)) {
    // The parser can buffer a call into one frame. Keep the observed timing and
    // use the sampler receipt for the count whenever the call was identified.
    const observedMs = Math.max(0, state.lastAt - state.firstAt);
    const metric = toolCallMetric(call.id, observedMs, response.generatedTools?.get(call.id));
    response.completedTools.set(index, { name: call.name, observedMs, metric });
    response.snapshot = undefined;
  }
}

function finalToolMetrics(response, message) {
  if (!response?.completedTools.size || incompleteToolResponse(message.stopReason)) return [];
  const calls = message.content?.filter(isCompleteToolCall) ?? [];
  const finalIds = new Set(calls.map(({ id }) => id));
  const exactIds = new Set([...response.completedTools.values()].map(({ metric }) => metric.id));
  const metrics = [];
  for (const [index, { name, metric }] of response.completedTools) {
    // Preserve exact ID matches first. If a postprocessor normalized the ID,
    // verify the final call at its original position before rebinding the metric.
    if (finalIds.delete(metric.id)) {
      metrics.push(metric);
      continue;
    }
    const call = message.content?.[index];
    if (isCompleteToolCall(call) && call.name === name && !exactIds.has(call.id) && finalIds.delete(call.id)) {
      metrics.push(Object.freeze({ ...metric, id: call.id }));
    }
  }
  return metrics;
}

function batchWritingMetrics(calls, observed, measured) {
  if (calls.length < 2 || calls.length !== observed.length) return;
  let toolWritingMs = 0, toolWritingEstimated = false;
  for (const { id, elapsedMs } of observed) {
    const sampledMs = measured?.get(id)?.elapsedMs;
    // A buffered tool call can arrive in a single frame. Its observed zero
    // cannot tell us how long the model spent writing it.
    if (sampledMs === undefined && elapsedMs === 0) return;
    toolWritingEstimated ||= sampledMs === undefined;
    toolWritingMs += sampledMs ?? elapsedMs;
  }
  return { toolWritingMs, ...(toolWritingEstimated ? { toolWritingEstimated: true } : {}) };
}

export default function qwenResponseMetrics(pi, { now = () => performance.now(), wallNow = Date.now } = {}) {
  let turn;
  let response;
  let preflightCompaction;
  const saveQueryPrefill = createQueryPrefillRecorder(pi);
  const eventTime = () => ({ endedAt: now(), completedAt: wallNow() });
  const newTurn = () => ({ startedAt: now(), userSeen: false, tokens: 0, estimated: false, verifiedTokens: 0,
    seenMessages: new WeakSet(), seenResponses: new Set(), pendingToolResults: [],
    prefilledTokens: undefined, prefillEstimated: false, prefillRequests: 0, exactPrefillRequests: 0, countedPrefillTokens: 0,
    toolRuns: [], toolsById: new Map(), requestBreakdown: {}, compactions: [] });
  const reset = () => { turn = response = preflightCompaction = undefined; };
  for (const event of ["session_start", "session_switch", "session_shutdown"]) {
    pi.on(event, reset);
  }
  pi.on("agent_settled", () => {
    if (turn?.terminalReason) {
      pi.appendEntry("qwen-turn-terminal", {
        ...turnTotal(turn, eventTime(), false, turn.tokens, !turn.pendingToolResults.length),
        terminalReason: turn.terminalReason,
      });
    }
    reset();
  });

  // Automatic retries and compaction can restart the agent without a new user
  // message. Keep their time and output in the same turn until it settles.
  pi.on("agent_start", () => { turn ??= newTurn(); });
  pi.on("session_before_compact", () => {
    if (!turn) preflightCompaction = { start: now() };
    else if (!turn.activeCompaction) {
      turn.activeCompaction = { start: now() };
      turn.compactions.push(turn.activeCompaction);
    }
  });
  pi.on("session_compact", () => {
    if (!turn) {
      if (preflightCompaction) preflightCompaction.end = now();
      return;
    }
    if (!turn.activeCompaction) return;
    turn.activeCompaction.end = now();
    turn.activeCompaction = undefined;
  });
  pi.on("agent_end", (event) => {
    const stop = userStopTime(event, eventTime());
    if (!stop || (!turn?.seenAssistant && !turn?.userSeen)) return;
    // A stop during a tool can have no aborted assistant message to decorate.
    let tokens = turn.verifiedTokens;
    if (response) {
      recordPrefillCount(turn, undefined, response.lastPartial);
      addRequestDurations(turn, response, stop.endedAt, true);
      addToolPrefill(turn, response.toolPrefillTokens, true);
      tokens = tokens !== undefined && response.reportedOutput !== undefined ? tokens + response.reportedOutput : undefined;
    }
    pi.appendEntry("qwen-turn-stopped", turnTotal(turn, stop, true, tokens,
      !response || !turn.pendingToolResults.length));
    reset();
  });
  pi.on("tool_execution_start", ({ toolCallId }) => {
    if (!turn) return;
    if (!toolCallId || turn.toolsById.has(toolCallId)) {
      turn.toolTimingIncomplete = true;
      turn.toolBatch = undefined;
      return;
    }
    const run = { start: now() };
    turn.toolsById.set(toolCallId, run);
    turn.toolRuns.push(run);
  });
  pi.on("tool_execution_end", ({ toolCallId }) => {
    if (!turn) return;
    const run = turn.toolsById.get(toolCallId);
    if (run) run.end ??= now();
    else {
      turn.toolTimingIncomplete = true;
      turn.toolBatch = undefined;
    }
  });
  pi.on("message_start", ({ message }) => {
    if (message?.role === "user") {
      trackQuerySource(message);
      if (!turn || turn.userSeen || turn.seenAssistant) turn = newTurn();
      const submittedAt = message[promptStart];
      if (Number.isFinite(submittedAt) && submittedAt >= 0 && submittedAt <= turn.startedAt) {
        let submissionMs = turn.startedAt - submittedAt;
        if (preflightCompaction?.start >= submittedAt && preflightCompaction.end <= turn.startedAt) {
          turn.compactions.push(preflightCompaction);
          submissionMs -= preflightCompaction.end - preflightCompaction.start;
        }
        turn.submissionMs = submissionMs;
        turn.startedAt = submittedAt;
      }
      preflightCompaction = undefined;
      turn.userSeen = true;
      turn.queryMessage = message;
      response = undefined;
    } else if (isAssistantResponse(message)) {
      turn ??= newTurn();
      turn.seenAssistant = true;
      response = {
        observed: new Map(), active: undefined, completed: new Map(), snapshot: undefined,
        observedTools: new Map(), completedTools: new Map(),
      };
    }
  });

  pi.on("message_update", ({ message, assistantMessageEvent: update }, ctx) => {
    const partial = update?.partial ?? message;
    if (!response || !isAssistantResponse(message) || !update) return saveQueryPrefill(partial, ctx, turn?.queryMessage);
    response.lastPartial = partial;
    observePhaseDurations(response, partial);
    let overheadMs;
    const phases = response.request?.phases;
    // A complete startup receipt can be applied before the response pushes
    // this prompt into terminal scrollback. An explicit zero disk wait is
    // required when there was no restore, since prefill alone cannot show it.
    if (turn.queryMessage && !response.queryStartupObserved && phases?.serverSetupMs !== undefined &&
        phases.cacheRestoreMs !== undefined && response.request.firstOutputAt !== undefined) {
      overheadMs = queryStartupOverhead(turn, requestStartupBreakdown(turn, response, now()), phases, true);
      response.queryStartupObserved = overheadMs !== undefined;
    }
    saveQueryPrefill(partial, ctx, turn.queryMessage, overheadMs);
    turn.queryPrefilledTokens ??= readQueryPrefillTokens(partial, turn.queryMessage);
    if (turn.pendingToolResults.length && response.toolPrefillTokens === undefined) {
      response.toolPrefillTokens = readToolPrefillTokens(partial, ctx, turn.pendingToolResults);
    }
    const output = positiveTokenCount(partial.usage?.output);
    if (output > (response.reportedOutput ?? 0) || (typeof update.delta === "string" && update.delta.length &&
        (update.type === "text_delta" || update.type === "thinking_delta" || update.type === "toolcall_delta"))) {
      response.lastOutputAt = now();
      response.firstOutputAt ??= response.lastOutputAt;
    }
    if (output !== undefined) response.reportedOutput = Math.max(response.reportedOutput ?? 0, output);
    const { contentIndex: index } = update;
    if (Number.isSafeInteger(index) && index >= 0) {
      const block = message.content?.[index];
      observeToolCall(response, update, block, message.stopReason, now);
      observeTextBlock(response, update, block, now);
    }
    observeGeneratedBlockCounts(response, readGeneratedBlockCounts(update));

    if (response.completed.size || response.completedTools.size) {
      response.snapshot ??= Object.freeze({
        blocks: Object.freeze([...response.completed.values()].map(({ metric }) => metric)),
        ...(response.completedTools.size ? {
          toolCalls: Object.freeze([...response.completedTools.values()].map(({ metric }) => metric)),
        } : {}),
      });
      message[key] = response.snapshot;
    } else if (message[key]) {
      delete message[key];
    }
  });

  pi.on("message_end", ({ message }, ctx) => {
    const received = eventTime();
    if (!turn) return saveQueryPrefill(message, ctx);
    if (turn.seenMessages.has(message)) return;
    if (message?.role === "toolResult" && turn.seenAssistant) {
      const run = turn.toolsById.get(message.toolCallId);
      if (run?.end === undefined) turn.toolTimingIncomplete = true;
      const batchExecutionMs = finishToolBatch(turn, message.toolCallId, run, received.endedAt);
      turn.toolsById.delete(message.toolCallId);
      turn.seenMessages.add(message);
      turn.pendingToolResults.push(message);
      if (batchExecutionMs !== undefined) return { message: { ...message, qwenToolBatchExecutionMs: batchExecutionMs } };
      return;
    }
    if (!isAssistantResponse(message)) return;
    const id = typeof message.responseId === "string" && message.responseId ? message.responseId : undefined;
    if (id && turn.seenResponses.has(id)) return;
    turn.seenMessages.add(message);
    if (id) turn.seenResponses.add(id);

    const stop = message.stopReason === "aborted" ? userStopTime(message, received) : undefined;
    const interrupted = message.stopReason === "aborted" || message.stopReason === "error";
    const timing = response ?? {};
    // A message-end extension can replace the assistant object. The provider
    // also updates its original stream object with the final timing receipt.
    const partial = response?.lastPartial;
    recordPrefillCount(turn, message, partial);
    if (partial && partial !== message) observePhaseDurations(timing, partial);
    observePhaseDurations(timing, message);
    const request = addRequestDurations(turn, timing, (stop ?? received).endedAt, interrupted);
    const overheadMs = queryStartupOverhead(turn, request, timing.request?.phases, interrupted);
    saveQueryPrefill(message, ctx, turn.queryMessage, overheadMs);
    if (partial && partial !== message) saveQueryPrefill(partial, ctx, turn.queryMessage, overheadMs);
    if (turn.pendingToolResults.length) {
      addToolPrefill(turn, readToolPrefillTokens(message, ctx, turn.pendingToolResults) ?? response?.toolPrefillTokens, interrupted);
    }
    const blocks = [];
    for (const state of response?.observed.values() ?? []) {
      const block = message.content?.[state.index];
      const text = blockText(block);
      if (block?.type === state.type && text?.length &&
          (!interrupted || state.exactTokens !== undefined || response.completed.get(state.index)?.followedByAnotherBlock)) {
        blocks.push(blockMetric(state, text.length));
      }
    }
    const output = positiveTokenCount(message.usage?.output);
    const terminalOutput = message[terminalOutputTokens];
    // Stopping closes the stream, so the sampler may only have reported usage
    // through the last frame Pi received. Keep that count for the stopped reply.
    const countedOutput = Number.isSafeInteger(terminalOutput) && terminalOutput >= 0 ? terminalOutput
      : stop ? Math.max(output ?? 0, response?.reportedOutput ?? 0) || undefined
        : undefined;
    if (countedOutput !== undefined && turn.verifiedTokens !== undefined) {
      turn.verifiedTokens += countedOutput;
    } else {
      turn.verifiedTokens = undefined;
    }
    if (output !== undefined) {
      turn.tokens += output;
      // A stopped stream can have reported only a prefix of the output.
      turn.estimated ||= interrupted;
    } else {
      // A rejected or compacted response may be stripped before persistence.
      // Only consult the observed lengths when there is no reported usage.
      let estimate = messageTokenEstimate(message);
      if (interrupted && response) {
        let streamedCharacters = 0;
        for (const state of response.observed.values()) streamedCharacters += state.characters;
        estimate = Math.max(estimate, tokenEstimate(streamedCharacters));
      }
      turn.tokens += estimate;
      turn.estimated ||= estimate > 0;
    }
    const finished = message.stopReason === "stop" &&
      (message.content ?? []).some((block) => block.type === "text" && block.text?.trim()) &&
      !message.content.some((block) => block.type === "toolCall");
    let total;
    if (stop) {
      total = turnTotal(turn, stop, true, turn.verifiedTokens, !turn.pendingToolResults.length);
    } else if (finished) {
      total = turnTotal(turn, received, false, turn.tokens);
    }
    turn.terminalReason = ["error", "length"].includes(message.stopReason) ? message.stopReason : undefined;
    const calls = message.stopReason === "toolUse" ? message.content.filter(isCompleteToolCall) : [];
    const ids = calls.map(call => call.id);
    turn.toolBatch = ids.length > 1 && new Set(ids).size === ids.length
      ? { ids, results: 0, firstRun: turn.toolRuns.length } : undefined;
    const toolCalls = finalToolMetrics(response, message);
    const writing = batchWritingMetrics(calls, toolCalls, response?.generatedTools);
    if (total) reset();
    else response = undefined;
    if (blocks.length || total || toolCalls.length) {
      const metrics = Object.freeze({
        blocks: Object.freeze(blocks),
        ...(total ? { total } : {}),
        ...(toolCalls.length ? { toolCalls: Object.freeze(toolCalls) } : {}),
        ...writing,
      });
      return { message: { ...message, [key]: metrics } };
    }
    if (Object.hasOwn(message, key)) {
      const finalMessage = { ...message };
      delete finalMessage[key];
      return { message: finalMessage };
    }
  });
}
