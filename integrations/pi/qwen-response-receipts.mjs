/** Translate verified Radiance response observations for the Pi session. */
const toolPrefill = Symbol.for("qwen-r9700:tool-prefill:v1");
const queryPrefill = Symbol.for("qwen-r9700:query-prefill:v1");
const querySource = Symbol.for("qwen-r9700:query-source:v1");
const queryPrefillEntry = "qwen-query-prefill-v1";
const generatedBlockTokens = Symbol.for("qwen-r9700:generated-block-tokens:v1");
const providerTiming = Symbol.for("qwen-r9700:tool-cycle-provider:v1");
export const isAssistantResponse = (message) => message?.role === "assistant";

export function readRequestTiming(message) {
  const timing = message?.[providerTiming];
  const started = timing?.startedAt;
  if (!Number.isFinite(started)) return;
  const attempt = timing.attempts?.find((entry) => entry.number === 1);
  const point = (offset) => Number.isFinite(offset) && offset >= 0 ? started + offset : undefined;
  return {
    setupAt: timing.preparation?.startedAt ?? started,
    fetchAt: point(attempt?.startedMs),
    firstOutputAt: point(timing.points?.firstOutput),
    lastOutputAt: point(timing.points?.lastOutput),
    phases: timing.phaseDurations,
  };
}

const querySourceKey = (message) => typeof message?.[querySource] === "symbol" ? message[querySource] : message;

export function readQueryPrefillTokens(output, current) {
  if (!current || !Array.isArray(output?.[queryPrefill])) return;
  const matching = output[queryPrefill].filter((row) => row?.message?.role === "user" &&
    querySourceKey(row.message) === querySourceKey(current));
  if (matching.length !== 1 || !sameQueryContent(current.content, matching[0].message.content)) return;
  const { tokens } = matching[0];
  if (Number.isSafeInteger(tokens) && tokens >= 0) return tokens;
}

function sameQueryContent(before, after) {
  if (typeof before === "string") return before === after;
  return Array.isArray(before) && Array.isArray(after) && before.length === after.length &&
    before.every((part, index) => part?.type === "text" && typeof part.text === "string" &&
      after[index]?.type === "text" && part.text === after[index].text);
}

function queryPrefillReceipts(observation, branch, sourceKey) {
  const counts = new Map();
  for (const row of observation) {
    if (row?.message?.role !== "user" || !Number.isSafeInteger(row.tokens) || row.tokens < 0) return { queries: [] };
    const source = querySourceKey(row.message);
    if (counts.has(source)) return { queries: [] };
    counts.set(source, row);
  }
  const recorded = new Set(), queries = [];
  let current;
  // Resolve opaque provenance across Pi's isolated context clone. Text alone
  // never identifies a submitted message, and rewritten content has no count.
  for (let i = branch.length - 1; i >= 0 && counts.size > 0; i--) {
    const entry = branch[i];
    if (entry.type === "custom" && entry.customType === queryPrefillEntry && entry.data?.version === 1 &&
        Array.isArray(entry.data.queries)) {
      for (const row of entry.data.queries) {
        if (typeof row?.entryId === "string" && Number.isSafeInteger(row.tokens) && row.tokens >= 0) recorded.add(row.entryId);
      }
    } else if (entry.type === "message" && entry.message.role === "user") {
      const source = querySourceKey(entry.message);
      const row = counts.get(source);
      if (!row) continue;
      if (!recorded.has(entry.id) && (row.message === entry.message || sameQueryContent(entry.message.content, row.message.content))) {
        const receipt = { entryId: entry.id, tokens: row.tokens };
        if (Number.isFinite(row.prefillMs) && row.prefillMs >= 0) {
          receipt.prefillMs = row.prefillMs;
          if (row.prefillScope === "prompt" || row.prefillScope === "batch") receipt.prefillScope = row.prefillScope;
        }
        queries.push(receipt);
        if (source === sourceKey) current = receipt;
      }
      counts.delete(source);
    }
  }
  return { queries: queries.reverse(), current };
}

export function createQueryPrefillRecorder(pi) {
  const observedQueries = new WeakMap();
  return (output, ctx, currentQuery, overheadMs) => {
    if (!isAssistantResponse(output)) return;
    const observation = output[queryPrefill];
    if (!Array.isArray(observation) || observation.length === 0 || observation.length > 128) return;
    if (observedQueries.has(observation)) {
      const saved = observedQueries.get(observation);
      if (saved && overheadMs !== undefined && saved.source === querySourceKey(currentQuery)) {
        // Keep the first exact prefill count. Only the same request can add its startup time.
        pi.appendEntry(queryPrefillEntry, { version: 1, queries: [{ ...saved.receipt, overheadMs }] });
        observedQueries.set(observation, undefined);
      }
      return;
    }
    const branch = ctx?.sessionManager?.getBranch?.();
    if (!Array.isArray(branch)) return;
    const source = querySourceKey(currentQuery);
    const { queries, current } = queryPrefillReceipts(observation, branch, source);
    if (current && overheadMs !== undefined) current.overheadMs = overheadMs;
    observedQueries.set(observation, current && overheadMs === undefined ? { source, receipt: current } : undefined);
    if (!queries.length) return;
    pi.appendEntry(queryPrefillEntry, { version: 1, queries });
  };
}

export function trackQuerySource(message) {
  if (Object.isExtensible(message) && !Object.hasOwn(message, querySource)) {
    Object.defineProperty(message, querySource, { value: Symbol() });
  }
}

export function readToolPrefillTokens(message, ctx, results) {
  const observation = message[toolPrefill];
  const receipt = observation ? ctx?.sessionManager?.getToolPrefillReceipt?.(observation) : undefined;
  // Older providers can supply a receipt from whole-prompt usage alone.
  // Only a verified per-tool breakdown separates the batch from replayed history.
  if (Array.isArray(receipt?.toolTokens) && receipt.batchSize === results.length &&
      observation.toolCallIds.every((id, index) => id === results[index].toolCallId)) {
    return receipt.tokens;
  }
}

export function readGeneratedBlockCounts(update) {
  return update[generatedBlockTokens];
}

export function readResponsePhaseDurations(message) {
  const phases = message?.[providerTiming]?.phaseDurations;
  // Each query row can repeat the same whole-prompt interval. A multi-call
  // tool receipt also measures the whole batch in one provider request.
  const prefillMs = phases?.prefillMs ?? message?.[toolPrefill]?.prefillMs ??
    message?.[queryPrefill]?.find?.(row => row?.prefillMs !== undefined)?.prefillMs;
  const generationMs = phases?.generationMs;
  return {
    ...(Number.isFinite(prefillMs) && prefillMs >= 0 ? { prefillMs } : {}),
    ...(Number.isFinite(generationMs) && generationMs >= 0 ? { generationMs,
      ...(phases.generationEstimated ? { generationEstimated: true } : {}) } : {}),
  };
}
