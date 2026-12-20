import { createHash, randomBytes, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

// Shared by the provider adapter and the error renderer. Symbols never enter
// assistant JSON/model context; the renderer persists a separate custom entry.
export const TRANSPORT_ERROR = Symbol.for("qwen-r9700:transport-error:v1");
export const TRANSPORT_SCHEMA = "urn:qwen-r9700:transport-error:v1";
const PROVIDER_TIMING = Symbol.for("qwen-r9700:tool-cycle-provider:v1");
const PREPARE_TIMING = Symbol.for("qwen-r9700:tool-cycle-prepare:v1");
const TOOL_PREFILL = Symbol.for("qwen-r9700:tool-prefill:v1");
const TOOL_BATCH_START = Symbol.for("qwen-r9700:tool-batch-start:v1");
const QUERY_PREFILL = Symbol.for("qwen-r9700:query-prefill:v1");
const GENERATED_BLOCK_TOKENS = Symbol.for("qwen-r9700:generated-block-tokens:v1");
const TOOL_ARGUMENT_PREVIEWS = Symbol.for("qwen-r9700:tool-argument-previews:v1");
export const PROMPT_PROGRESS = Symbol.for("qwen-r9700:prompt-progress:v1");
const MAX_PREVIEW_CHARACTERS = 512;
const MAX_PREVIEW_DELTA = 65536;
const PREVIEW_FIELDS = new Map([
  ["bash", ["command"]], ["run_shell_command", ["command"]],
  ["write", ["content"]], ["write_file", ["content"]],
  ["edit", ["edits", "oldText", "newText"]], ["edit_file", ["edits", "oldText", "newText"]],
]);
const MAX_TOOL_BATCH = 128;
const MAX_TIMING_MS = 86_400_000;
const validDuration = (value) => Number.isFinite(value) && value >= 0 && value <= MAX_TIMING_MS;
const validTokenCount = (value) => Number.isSafeInteger(value) && value >= 0;
const generatedHistoryLabels = {
  no_completed_history: "no completed history",
  overlap: "overlapping requests",
  history_changed: "history changed",
  context_limit: "context limit",
  attribution_crosses_boundary: "prefill attribution crosses the history boundary",
  already_exact: "rendered prefix already exact",
  sampled_prefix_preserved: "sampled prefix preserved",
};

export function generatedHistoryLabel(decision) {
  if (typeof decision === "string" && Object.hasOwn(generatedHistoryLabels, decision)) return generatedHistoryLabels[decision];
}

const MAX_QUERY_BATCH = 128;
const idDigest = (value) => createHash("sha256").update(value).digest("hex");
const MAX_TIMED_ATTEMPTS = 8;
const CODES = new Set([
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET", "UND_ERR_ABORTED", "UND_ERR_DESTROYED", "UND_ERR_CLOSED",
  "ECONNREFUSED", "ECONNRESET", "ECONNABORTED", "ETIMEDOUT", "EPIPE",
  "ENETUNREACH", "EHOSTUNREACH", "ENOTFOUND", "EAI_AGAIN", "ABORT_ERR",
  "ERR_TLS_CERT_ALTNAME_INVALID", "CERT_HAS_EXPIRED", "DEPTH_ZERO_SELF_SIGNED_CERT",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "ERR_SSL_WRONG_VERSION_NUMBER",
]);
const NAMES = new Set([
  "Error", "TypeError", "AggregateError", "AbortError", "TimeoutError",
  "ConnectTimeoutError", "HeadersTimeoutError", "BodyTimeoutError", "SocketError",
  "RequestAbortedError", "APIConnectionTimeoutError", "APIConnectionError", "APIUserAbortError",
]);
const SYSCALLS = new Set(["connect", "read", "write", "getaddrinfo", "getnameinfo"]);
const PHASES = {
  dns: "resolving the server address", connect: "connecting to the server",
  headers: "waiting for response headers", stream: "reading the response stream",
  before_headers: "before response headers arrived",
};
const milliseconds = (value) => Math.round(Math.max(0, value) * 10) / 10;

function codeFrames(stack) {
  if (typeof stack !== "string") return [];
  const frames = [];
  for (const line of stack.slice(0, 16384).split("\n").slice(1)) {
    // Keep V8 code locations, excluding the exception message, URL credentials,
    // request data, eval arguments and arbitrary free-form stack annotations.
    const match = /^\s+at (?:(?:async )?([\w.$<>]+) )?\(?((?:file:\/\/)?\/[^\x00-\x1f():?#]{1,320}\.(?:[cm]?js|tsx?)|node:[\w/._-]{1,160}):(\d+):(\d+)\)?$/.exec(line);
    if (!match) continue;
    const location = match[2];
    if (!location.startsWith("node:") && !location.includes("/node_modules/") && !location.includes("/integrations/pi/")) continue;
    frames.push({ ...(match[1] ? { function: match[1] } : {}), location, line: Number(match[3]), column: Number(match[4]) });
    if (frames.length === 8) break;
  }
  return frames;
}

export function transportCauses(error) {
  const pending = [{ error, parent: null }], seen = new Set(), result = [];
  while (pending.length && result.length < 12) {
    const { error: current, parent } = pending.shift();
    if (!current || typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);
    const node = { parent, name: NAMES.has(current.name) ? current.name : "Error" };
    if (CODES.has(current.code)) node.code = current.code;
    if (Number.isSafeInteger(current.errno)) node.errno = current.errno;
    if (SYSCALLS.has(current.syscall)) node.syscall = current.syscall;
    if (typeof current.address === "string" && isIP(current.address)) node.address = current.address;
    if (Number.isInteger(current.port) && current.port > 0 && current.port <= 65535) node.port = current.port;
    const frames = codeFrames(current.stack);
    if (frames.length) node.frames = frames;
    const index = result.push(node) - 1;
    pending.push({ error: current.cause, parent: index });
    if (Array.isArray(current.errors)) {
      for (const child of current.errors.slice(0, 12)) pending.push({ error: child, parent: index });
    }
  }
  // Deliberately exclude free-form messages, stack text, bodies and headers. Fetch
  // errors can embed the full URL (including credentials) or application data.
  return result;
}

function endpoint(input) {
  try {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (!["http:", "https:"].includes(url.protocol)) return "unavailable";
    const path = ["/v1/chat/completions", "/chat/completions", "/v1/completions"].includes(url.pathname)
      ? url.pathname : "/[path omitted]";
    return url.origin + path;
  } catch { return "unavailable"; }
}

function replayableLocalRequest(input, init) {
  // Stream bodies and Request objects may have been consumed. The SDK supplies
  // a URL and a serialized JSON string, which remains usable after a failed SYN.
  if (!(typeof input === "string" || input instanceof URL) ||
      (init?.body !== undefined && init.body !== null && typeof init.body !== "string")) return false;
  try {
    const url = new URL(input);
    return url.protocol === "http:" && url.hostname === "127.0.0.1" && !url.username && !url.password &&
      ["/v1/chat/completions", "/v1/completions"].includes(url.pathname);
  } catch { return false; }
}

function failedBeforeSend(causes) {
  return causes.some((cause) => cause.code === "UND_ERR_CONNECT_TIMEOUT" ||
    (cause.code === "ECONNREFUSED" && cause.syscall === "connect"));
}

function trailingToolCallIds(messages, end = messages?.length) {
  if (!Array.isArray(messages) || messages[end - 1]?.role !== "tool") return undefined;
  const ids = [];
  for (let i = end - 1; i >= 0 && messages[i]?.role === "tool"; i--) {
    const id = messages[i].tool_call_id;
    if (typeof id !== "string" || id.length === 0 || id.length > 512 || ids.length === MAX_TOOL_BATCH) return undefined;
    ids.push(id);
  }
  if (ids.length && new Set(ids).size === ids.length) return Object.freeze(ids.reverse());
}

function completeTrailingToolCallIds(messages, end) {
  const ids = trailingToolCallIds(messages, end);
  if (!ids) return;
  const owner = messages[end - ids.length - 1];
  const calls = owner?.tool_calls;
  if (owner?.role === "assistant" && Array.isArray(calls) && calls.length === ids.length &&
      ids.every((id, index) => calls[index]?.id === id)) return ids;
}

function trailingUsersStart(messages) {
  let start = messages.length;
  while (messages[start - 1]?.role === "user") start--;
  return start;
}

function trailingToolImageIds(messages, sources, sidecarIndex = messages?.length - 1, sourceEnd = sources?.length) {
  if (!Array.isArray(messages) || !Array.isArray(sources)) return;
  const sidecar = messages[sidecarIndex];
  const parts = sidecar?.content;
  if (sidecar?.role !== "user" || !Array.isArray(parts) || parts.length < 2 ||
      parts[0]?.type !== "text" || parts[0].text !== "Attached image(s) from tool result:") return;
  const ids = completeTrailingToolCallIds(messages, sidecarIndex);
  if (!ids) return;

  // The converter sends one image message for the whole batch. Verify it
  // against the tool results so a real user image cannot claim those counts.
  let image = 1;
  for (let index = 0; index < ids.length; index++) {
    const result = sources[sourceEnd - ids.length + index];
    if (result?.role !== "toolResult" || result.toolCallId !== ids[index] || !Array.isArray(result.content)) return;
    for (const block of result.content) {
      if (block?.type !== "image") continue;
      const part = parts[image++];
      if (part?.type !== "image_url" || part.image_url?.url !== `data:${block.mimeType};base64,${block.data}`) return;
    }
  }
  if (image === parts.length && sources[sourceEnd - ids.length - 1]?.role === "assistant") return ids;
}

function toolBatchStartFromContext(messages) {
  if (!Array.isArray(messages)) return;
  const end = trailingUsersStart(messages);
  let firstResult = end;
  while (messages[firstResult - 1]?.role === "toolResult" && end - firstResult < MAX_TOOL_BATCH) firstResult--;
  const owner = messages[firstResult - 1];
  const batch = owner?.[TOOL_BATCH_START];
  if (owner?.role === "assistant" && Array.isArray(batch?.toolCallIds) &&
      batch.toolCallIds.length === end - firstResult &&
      batch.toolCallIds.every((id, index) => messages[firstResult + index].toolCallId === id)) return batch;
}

const validMonotonicMs = (value) => Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;

function observedToolBatchStart(detail) {
  if (typeof detail?.clock_id !== "string" || !/^[0-9a-f]{32}$/.test(detail.clock_id) ||
      !validMonotonicMs(detail.started_ms) || !Number.isSafeInteger(detail.call_count) ||
      detail.call_count < 2 || detail.call_count > MAX_TOOL_BATCH) return;
  return { clockId: detail.clock_id, startedMs: detail.started_ms, callCount: detail.call_count };
}

function elapsedBeforeToolPrefill(detail, batch, toolCallIds) {
  if (!batch || !validMonotonicMs(detail.prefill_started_ms) || detail.clock_id !== batch.clockId ||
      batch.toolCallIds.length !== toolCallIds.length ||
      !batch.toolCallIds.every((id, index) => id === toolCallIds[index])) return;
  const elapsed = detail.prefill_started_ms - batch.startedMs;
  if (elapsed >= 0 && elapsed <= MAX_TIMING_MS) return elapsed;
}

function plainUserText(message) {
  if (message?.role !== "user") return undefined;
  const { content } = message;
  if (typeof content === "string") return [content];
  if (!Array.isArray(content) || !content.length ||
      !content.every(part => part?.type === "text" && typeof part.text === "string")) return undefined;
  return content.map(part => part.text);
}

function sameTextParts(before, after) {
  return before !== undefined && before.length === after?.length &&
    before.every((part, index) => part === after[index]);
}

function bindUserPrefillSources(messages, sources) {
  if (!Array.isArray(messages) || !Array.isArray(sources)) return;
  const bound = new Map();
  for (let offset = 1; offset <= MAX_QUERY_BATCH; offset++) {
    const wire = messages.at(-offset), message = sources.at(-offset);
    if (wire?.role !== "user" || message?.role !== "user") break;
    const text = plainUserText(wire);
    if (sameTextParts(text, plainUserText(message))) bound.set(wire, { message, text });
  }
  return bound;
}

function prefillTiming(prefillMs, prefillScope) {
  if (!validDuration(prefillMs)) return {};
  return { prefillMs, ...(prefillScope ? { prefillScope } : {}) };
}

function measuredUsage(frame) {
  const event = frame.usage?.aimgr;
  if (event?.schema === "urn:aimgr:chat-usage:v1" && event.request === frame.id &&
      event.completion_tokens === frame.usage?.completion_tokens) return event;
}

function streamRounds(frame) {
  const sample = measuredUsage(frame) ?? frame.usage?.qwen_generation_stats;
  if (sample && validDuration(sample.last_round_ms) && sample.last_round_ms > 0 &&
      Number.isFinite(sample.acceptance_rate_3s) && sample.acceptance_rate_3s >= 0 && sample.acceptance_rate_3s <= 1) {
    return { last_round_ms: sample.last_round_ms, acceptance_rate_3s: sample.acceptance_rate_3s };
  }
}

export function streamKvCache(message) {
  return message?.[PROVIDER_TIMING]?.kvCache;
}

export function streamGenerationStats(message) {
  return message?.[PROVIDER_TIMING]?.generationStats;
}

function observeNativeTimings(phases, native, usage) {
  if (!native) return;
  const { prompt_n, cache_n, prompt_ms, predicted_n, predicted_ms, preempted_ms = 0 } = native;
  if (validDuration(prompt_ms) && validTokenCount(prompt_n) && validTokenCount(cache_n) &&
      (usage?.prompt_tokens === undefined || usage.prompt_tokens === prompt_n + cache_n)) {
    phases.prefillMs = prompt_ms;
  }
  if (validDuration(predicted_ms) && validTokenCount(predicted_n) && predicted_n > 0 &&
      (usage?.completion_tokens === undefined || usage.completion_tokens === predicted_n) &&
      validDuration(preempted_ms) && preempted_ms <= predicted_ms) {
    // Radiance's first-to-last token interval includes time spent out of the batch.
    phases.generationMs = predicted_ms - preempted_ms;
    phases.preemptionMs = preempted_ms;
    delete phases.generationEstimated;
  }
}

function observeServerPhases(phases, receipt) {
  if (receipt?.version !== 1) return;
  const { body_to_sink_ms, sink_to_admit_ms, admit_to_prompt_ready_ms, sink_to_first_token_ms,
    disk_wait_ms } = receipt;
  if (![body_to_sink_ms, sink_to_admit_ms, admit_to_prompt_ready_ms, sink_to_first_token_ms].every(validDuration) ||
      sink_to_admit_ms + admit_to_prompt_ready_ms > sink_to_first_token_ms + 1) return;

  phases.serverSetupMs = body_to_sink_ms;
  phases.admissionMs = sink_to_admit_ms;
  phases.prefillMs = admit_to_prompt_ready_ms;
  if (validDuration(disk_wait_ms) && disk_wait_ms <= sink_to_admit_ms) {
    phases.cacheRestoreMs = disk_wait_ms;
    phases.admissionMs -= disk_wait_ms;
  }
  // These diagnostics are nested in the wall-clock phases above.
  for (const [wire, field] of [
    ["template_render_ms", "templateRenderMs"], ["tokenize_ms", "tokenizeMs"],
    ["history_tokenize_ms", "historyTokenizeMs"],
    ["disk_fetch_ms", "diskFetchMs"], ["disk_read_ms", "diskReadMs"],
    ["disk_verify_ms", "diskVerifyMs"], ["restore_submit_ms", "restoreSubmitMs"],
    ["last_token_to_final_usage_ms", "lastTokenToUsageMs"],
    ["gpu_image_encode_ms", "gpuImageEncodeMs"],
  ]) {
    if (validDuration(receipt[wire])) phases[field] = receipt[wire];
  }
  for (const [wire, field] of [["gpu_image_encoded_items", "gpuImageEncodedItems"],
    ["gpu_image_cache_hit_items", "gpuImageCacheHitItems"]]) {
    if (Number.isSafeInteger(receipt[wire]) && receipt[wire] >= 0) phases[field] = receipt[wire];
  }
  if (generatedHistoryLabel(receipt.generated_history)) {
    phases.generatedHistory = receipt.generated_history;
    delete phases.generatedHistoryTokens;
    if (validTokenCount(receipt.generated_history_tokens)) phases.generatedHistoryTokens = receipt.generated_history_tokens;
  }
}

function toolPrefillBreakdown(detail, toolCallIds, total, trailingUserMessages) {
  const prefix = detail?.prefix_tokens === undefined ? 0 : detail.prefix_tokens;
  const suffix = detail?.suffix_tokens;
  if (detail?.total_tokens !== total || !Number.isSafeInteger(detail.shared_tokens) ||
      !Number.isSafeInteger(prefix) || prefix < 0 || prefix > total ||
      (trailingUserMessages ? !validTokenCount(suffix) || suffix > total - prefix : suffix !== undefined) ||
      detail.shared_tokens < 0 || detail.shared_tokens > total - prefix - (suffix ?? 0) ||
      !Array.isArray(detail.tools) || detail.tools.length !== toolCallIds.length) return;

  const counts = new Map(toolCallIds.map((id) => [id, undefined]));
  const tokens = total - prefix - (suffix ?? 0);
  let remaining = tokens - detail.shared_tokens;
  for (const entry of detail.tools) {
    const id = entry?.tool_call_id;
    if (!counts.has(id) || counts.get(id) !== undefined ||
        !Number.isSafeInteger(entry.tokens) || entry.tokens < 0 || entry.tokens > remaining) return;
    counts.set(id, entry.tokens);
    remaining -= entry.tokens;
  }
  if (remaining !== 0) return;
  const timing = tokens > 0
    ? prefillTiming(detail.prefill_ms, trailingUserMessages || prefix > 0 ? "prompt" : toolCallIds.length > 1 ? "batch" : undefined)
    : {};
  return {
    tokens,
    sharedTokens: detail.shared_tokens,
    toolTokens: Object.freeze(toolCallIds.map((toolCallId) => Object.freeze({ toolCallId, tokens: counts.get(toolCallId) }))),
    ...(trailingUserMessages ? { trailingUserMessages } : {}),
    ...timing,
  };
}

function generatedBlockCounts(blocks, total, toolBlocksByIndex) {
  if (!Array.isArray(blocks) || blocks.length > MAX_TOOL_BATCH + 2 || !Number.isSafeInteger(total) || total < 0) return {};
  const counts = {};
  const seen = new Set(), toolIds = new Set(), tools = [];
  let remaining = total;
  for (const block of blocks) {
    const { kind, index, tokens, elapsed_ms } = block ?? {};
    const tool = kind === "tool";
    if (tool ? (!Number.isSafeInteger(index) || index < 0 || index >= MAX_TOOL_BATCH) :
        (kind !== "reasoning" && kind !== "text")) return {};
    const key = tool ? index : kind;
    if (seen.has(key)) return {};
    seen.add(key);
    if (tokens === null) continue;
    if (!Number.isSafeInteger(tokens) || tokens <= 0 || tokens > remaining) return {};
    remaining -= tokens;
    const elapsedMs = Number.isFinite(elapsed_ms) && elapsed_ms >= 0 && elapsed_ms <= MAX_TIMING_MS
      ? elapsed_ms : undefined;
    if (tool) {
      const call = toolBlocksByIndex?.get(index);
      if (typeof call?.id !== "string" || !call.id || call.id.length > 512) continue;
      if (toolIds.has(call.id)) return {};
      toolIds.add(call.id);
      tools.push(Object.freeze({ id: call.id, tokens, ...(elapsedMs === undefined ? {} : { elapsedMs }) }));
    } else {
      counts[kind] = tokens;
      if (elapsedMs !== undefined) (counts.elapsedMs ??= {})[kind] = elapsedMs;
    }
  }
  if (tools.length) counts.tools = Object.freeze(tools);
  if (counts.elapsedMs) Object.freeze(counts.elapsedMs);
  return counts;
}

function sameGeneratedBlockCounts(previous, current) {
  if (previous?.reasoning !== current.reasoning || previous?.text !== current.text) return false;
  if (previous?.elapsedMs?.reasoning !== current.elapsedMs?.reasoning || previous?.elapsedMs?.text !== current.elapsedMs?.text) return false;
  const before = previous?.tools, after = current.tools;
  return before === after || (before?.length === after?.length &&
    after.every(({ id, tokens, elapsedMs }, index) => before[index].id === id &&
      before[index].tokens === tokens && before[index].elapsedMs === elapsedMs));
}

function previewText(value) {
  if (typeof value !== "string" || value.length > MAX_PREVIEW_CHARACTERS * 2 ||
      Array.from(value).length > MAX_PREVIEW_CHARACTERS) return undefined;
  const safe = value.toWellFormed().replace(
    /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g,
    (character) => "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0"),
  );
  const characters = Array.from(safe);
  return characters.length <= MAX_PREVIEW_CHARACTERS
    ? safe : characters.slice(0, MAX_PREVIEW_CHARACTERS - 1).join("") + "…";
}

export function createTransportDiagnostics({ fetch: customFetch, signal,
  allowWholePromptToolPrefill = true, retryLocalConnect = true,
  now = () => performance.now(), wall = () => Date.now() } = {}) {
  const started = now();
  let attempt, attemptCount = 0, retriedConnect = false;
  const failures = [];
  const toolPreviews = new WeakMap();
  let timing;
  let firstOutputAt, outputTokens = 0, sawFinish = false;
  let toolCallIds, toolImageIds, trailingUserMessages = 0;
  let precedingToolBatch, completedToolBatchStart;
  let sawToolPrefillBreakdown = false, toolPrefillSuffixTokens;
  let sourceMessages, boundUsers, queryMessages, queryStart, queryEnd;
  return {
    instrumentProvider(output, context) {
      sourceMessages = context.messages;
      precedingToolBatch = toolBatchStartFromContext(sourceMessages);
      timing = { startedAt: started, points: {}, phaseDurations: {}, attempts: [], arguments: {
        incrementalCount: 0, incrementalMs: 0, finalCount: 0, finalMs: 0, rejected: 0,
      }, preparation: context[PREPARE_TIMING] };
      Object.defineProperty(output, PROVIDER_TIMING, { value: timing });
      this.mark("lineageContext");
    },
    bindPayload(payload, { exposeTiming = true } = {}) {
      // Payload hooks often spread the object. An enumerable symbol follows
      // that copy while remaining outside JSON and the prompt projection.
      if (timing && exposeTiming) Object.defineProperty(payload, PROVIDER_TIMING, { value: timing, enumerable: true });
      boundUsers = bindUserPrefillSources(payload?.messages, sourceMessages);
    },
    trackToolPrefill(payload) {
      // Use the final provider payload, after prompt filtering and extension hooks.
      const messages = payload?.messages;
      toolImageIds = trailingToolImageIds(messages, sourceMessages);
      toolCallIds = toolImageIds ?? trailingToolCallIds(messages);
      trailingUserMessages = 0;
      if (!toolCallIds && Array.isArray(messages) && messages.at(-1)?.role === "user") {
        const firstUser = trailingUsersStart(messages);
        const userCount = messages.length - firstUser;
        const sourceEnd = Array.isArray(sourceMessages) ? trailingUsersStart(sourceMessages) : undefined;
        if (userCount <= MAX_QUERY_BATCH) {
          if (userCount > 1) toolImageIds = trailingToolImageIds(messages, sourceMessages, firstUser, sourceEnd);
          const actualUserCount = userCount - (toolImageIds ? 1 : 0);
          if (sourceEnd === undefined || sourceMessages.length - sourceEnd === actualUserCount) {
            toolCallIds = toolImageIds ?? completeTrailingToolCallIds(messages, firstUser);
            if (toolCallIds) trailingUserMessages = actualUserCount;
          }
        }
      }
      sourceMessages = undefined;
      sawToolPrefillBreakdown = false;
      toolPrefillSuffixTokens = undefined;
    },
    trackQueryPrefill(payload) {
      const messages = payload?.messages;
      const bound = boundUsers;
      boundUsers = undefined;
      if (!Array.isArray(messages) || !bound?.size) return;
      queryMessages = new Map();
      queryStart = queryEnd = messages.length;
      while (queryEnd - queryStart < MAX_QUERY_BATCH && messages[queryStart - 1]?.role === "user") {
        const wire = messages[--queryStart], source = bound.get(wire);
        if (source && sameTextParts(source.text, plainUserText(wire))) {
          queryMessages.set(queryStart, source.message);
        }
      }
    },
    observeQueryPrefill(output, chunk) {
      const detail = measuredUsage(chunk)?.query_prefill ?? chunk.usage?.qwen_query_prefill;
      const rows = detail?.messages;
      if (!queryMessages?.size || !Array.isArray(rows) || !rows.length || rows.length > MAX_QUERY_BATCH ||
          typeof output.responseId !== "string" || !output.responseId || chunk.id !== output.responseId ||
          Object.hasOwn(output, QUERY_PREFILL) || !Array.isArray(chunk.choices)) return;
      const choice = chunk.choices[0];
      if (chunk.choices.length && (chunk.choices.length !== 1 || choice?.index !== 0 ||
          choice.delta?.role !== "assistant" || choice.finish_reason != null)) return;
      const input = chunk.usage.prompt_tokens, cached = chunk.usage.prompt_tokens_details?.cached_tokens;
      if (!Number.isSafeInteger(input) || input <= 0 || !Number.isSafeInteger(cached) || cached < 0 || cached > input) return;
      const receipts = [], seen = new Set();
      let remaining = input - cached;
      for (const row of rows) {
        const index = row?.message_index, tokens = row?.tokens;
        if (!Number.isSafeInteger(index) || index < queryStart || index >= queryEnd || seen.has(index) ||
            !Number.isSafeInteger(tokens) || tokens < 0 || tokens > remaining) return;
        remaining -= tokens;
        seen.add(index);
        const message = queryMessages.get(index);
        if (message) receipts.push({ message, tokens });
      }
      if (toolPrefillSuffixTokens !== undefined && input - cached - remaining > toolPrefillSuffixTokens) return;
      if (receipts.length) {
        const scope = trailingUserMessages || remaining > 0 ? "prompt" : rows.length > 1 ? "batch" : undefined;
        const promptTiming = prefillTiming(detail.prefill_ms, scope);
        // A template prefix can be the only uncached part of this prompt.
        if (timing && input > cached && promptTiming.prefillMs !== undefined) {
          timing.phaseDurations.prefillMs ??= promptTiming.prefillMs;
        }
        // The same measured interval belongs on the exact tool receipt when the request contains both.
        const toolTimingOwnsPrompt = trailingUserMessages && output[TOOL_PREFILL]?.prefillMs !== undefined;
        const annotated = receipts.map((row) => Object.freeze(row.tokens > 0 && !toolTimingOwnsPrompt
          ? { ...row, ...promptTiming } : row));
        Object.defineProperty(output, QUERY_PREFILL, { value: Object.freeze(annotated) });
      }
    },
    observeToolPrefill(output, chunk) {
      const id = output.responseId;
      if (typeof id !== "string" || id.length === 0 || id.length > 256 ||
          chunk.id !== id || !Array.isArray(chunk.choices)) return;
      const finalUsage = chunk.choices.length === 0;
      const batch = measuredUsage(chunk)?.tool_batch_start ?? chunk.usage?.qwen_tool_batch_start;
      if (finalUsage && batch !== undefined) {
        completedToolBatchStart = observedToolBatchStart(batch);
      }
      if (!toolCallIds || Object.hasOwn(output, TOOL_PREFILL)) return;
      const choice = chunk.choices[0];
      if (!finalUsage && (chunk.choices.length !== 1 || choice?.index !== 0 ||
          choice.delta?.role !== "assistant" || choice.finish_reason != null)) return;
      const detail = measuredUsage(chunk)?.tool_prefill ?? chunk.usage?.qwen_tool_prefill;
      if (detail !== undefined) sawToolPrefillBreakdown = true;
      const input = chunk.usage?.prompt_tokens;
      const cached = chunk.usage?.prompt_tokens_details?.cached_tokens;
      // Pi's normalized usage defaults absent cache details to zero. Only
      // an explicit cache count from the backend proves the split.
      if (!Number.isSafeInteger(input) || input <= 0 || !Number.isSafeInteger(cached) ||
          cached < 0 || cached > input) return;
      const total = input - cached;
      const breakdown = toolPrefillBreakdown(detail, toolCallIds, total, trailingUserMessages);
      // An early role frame is authoritative only with a validated breakdown.
      // Only older responses without a breakdown can fall back to whole-request usage.
      if (!breakdown && (trailingUserMessages || toolImageIds || !allowWholePromptToolPrefill || !finalUsage || sawToolPrefillBreakdown)) return;
      if (timing && breakdown && total > 0 && validDuration(detail.prefill_ms)) {
        timing.phaseDurations.prefillMs ??= detail.prefill_ms;
      }
      if (breakdown && trailingUserMessages) toolPrefillSuffixTokens = detail.suffix_tokens;
      const batchElapsedMs = breakdown?.prefillMs === undefined ? undefined :
        elapsedBeforeToolPrefill(detail, precedingToolBatch, toolCallIds);
      Object.defineProperty(output, TOOL_PREFILL, {
        value: Object.freeze({ toolCallIds, ...(breakdown ?? { tokens: total }),
          ...(batchElapsedMs === undefined ? {} : { batchElapsedMs }) }),
      });
    },
    generatedBlockUsageUpdate(output, chunk, toolBlocksByIndex) {
      const blocks = measuredUsage(chunk)?.generated_blocks ?? chunk.usage?.qwen_generated_blocks;
      if (blocks === undefined || typeof output.responseId !== "string" || !output.responseId ||
          chunk.id !== output.responseId || !Array.isArray(chunk.choices) || chunk.choices.length > 1 ||
          (chunk.choices.length === 1 && chunk.choices[0]?.index !== 0)) return;
      const counts = generatedBlockCounts(blocks, chunk.usage.completion_tokens, toolBlocksByIndex);
      const previous = output[GENERATED_BLOCK_TOKENS];
      if (sameGeneratedBlockCounts(previous, counts)) return;
      const receipt = Object.freeze(counts);
      Object.defineProperty(output, GENERATED_BLOCK_TOKENS, { value: receipt, configurable: true });
      return { type: "usage_update", partial: output, [GENERATED_BLOCK_TOKENS]: receipt };
    },
    promptProgressUpdate(output, chunk, choice) {
      const sample = chunk.prompt_progress;
      if (!sample || firstOutputAt !== undefined || sawFinish ||
          typeof output.responseId !== "string" || !output.responseId || chunk.id !== output.responseId ||
          chunk.choices?.length !== 1 || choice?.index !== 0 || choice.delta?.role !== "assistant" ||
          choice.finish_reason != null) return;
      const { total, cache, processed, time_ms } = sample;
      if (![total, cache, processed].every(validTokenCount) || !total || cache > processed ||
          processed > total || !validDuration(time_ms)) return;
      // Progress is an event on this response only. Keep it out of usage and
      // the assistant message saved to the session.
      return { type: "usage_update", partial: output, [PROMPT_PROGRESS]: { total, cache, processed, time_ms } };
    },
    toolArgumentPreviewUpdate(output, chunk, toolsByIndex) {
      const previews = chunk.usage?.qwen_tool_argument_previews;
      if (!Array.isArray(previews) || previews.length === 0 || previews.length > MAX_TOOL_BATCH ||
          typeof output.responseId !== "string" || !output.responseId || chunk.id !== output.responseId ||
          !Array.isArray(chunk.choices) || chunk.choices.length !== 1 ||
          chunk.choices[0]?.index !== 0 || chunk.choices[0]?.finish_reason != null) return;
      const updates = [];
      const seen = new Set();
      for (const entry of previews) {
        const { index, name } = entry ?? {};
        if (!Number.isSafeInteger(index) || index < 0 || index >= MAX_TOOL_BATCH || seen.has(index)) return;
        seen.add(index);
        const block = toolsByIndex.get(index);
        if (typeof name !== "string" || !name || name !== block?.name ||
            typeof block.id !== "string" || !block.id) continue;
        if (entry.field !== undefined) {
          const { field, delta, reset } = entry;
          // Older servers send raw text only for known fields. Structured
          // fragments are explicitly tagged and handled by the JSON parser.
          const structured = entry.format === "json" && typeof field === "string" &&
            field.length > 0 && field.length <= 1024 && !/[\u0000-\u001f\u007f]/u.test(field);
          if (entry.text === undefined && (structured || (entry.format === undefined && PREVIEW_FIELDS.get(name)?.includes(field))) &&
              typeof delta === "string" && delta.length <= MAX_PREVIEW_DELTA &&
              typeof reset === "boolean" && (reset || delta)) {
            updates.push(Object.freeze({ id: block.id, name, field, delta, reset, ...(structured ? { format: "json" } : {}) }));
          }
        } else {
          const text = previewText(entry.text);
          if (text !== undefined) updates.push(Object.freeze({ id: block.id, name, text }));
        }
      }
      if (!updates.length) return;
      // A preview belongs to this event only. It never modifies the tool-call
      // block, the strict JSON buffer, or the object saved in the transcript.
      return { type: "usage_update", partial: output, [TOOL_ARGUMENT_PREVIEWS]: Object.freeze(updates) };
    },
    mark(stage) {
      if (timing) timing.points[stage] = milliseconds(now() - started);
    },
    chunk(choice, output, frame) {
      if (!timing) return;
      const at = now() - started;
      timing.points.firstChunk ??= milliseconds(at);
      const delta = choice?.delta;
      const content = delta?.content || delta?.reasoning_content || delta?.reasoning || delta?.reasoning_text ||
        delta?.tool_calls?.length;
      if (content) timing.points.firstContent ??= milliseconds(at);
      if (typeof output?.responseId !== "string" || !output.responseId || frame?.id !== output.responseId ||
          !Array.isArray(frame.choices) || frame.choices.length > 1 ||
          (frame.choices.length && choice?.index !== 0)) return;
      const phases = timing.phaseDurations;
      const count = frame.usage?.completion_tokens;
      const usageAdvanced = validTokenCount(count) && count > outputTokens;
      if (usageAdvanced) outputTokens = count;
      // Usage can advance while a tool parser buffers its next visible delta.
      // A final usage report or stream teardown can arrive long after the last token.
      if (!sawFinish && (content || (usageAdvanced && choice?.finish_reason == null))) {
        if (firstOutputAt !== undefined) {
          phases.generationMs = Math.max(0, at - firstOutputAt);
          phases.generationEstimated = true;
        }
        firstOutputAt ??= at;
        timing.points.firstOutput ??= at;
        timing.points.lastOutput = at;
      }
      sawFinish ||= choice?.finish_reason != null;
      const event = measuredUsage(frame);
      if (event?.kv_cache) timing.kvCache = event.kv_cache;
      const stats = streamRounds(frame);
      if (stats) timing.generationStats = stats;
      if (event) {
        if (validDuration(event.prompt_ms)) phases.prefillMs = event.prompt_ms;
        if (validDuration(event.predicted_ms) && event.completion_tokens > 0) {
          phases.generationMs = event.predicted_ms;
          delete phases.generationEstimated;
        }
      } else observeNativeTimings(phases, frame.timings, frame.usage);
      observeServerPhases(phases, frame.usage?.qwen_request_timing);
    },
    clock: now,
    previewToolArguments(block, at, length = block.partialArgs?.length ?? 0) {
      const previous = toolPreviews.get(block);
      if (length > 2048 && previous !== undefined && at - previous < 100) return false;
      toolPreviews.set(block, at);
      return true;
    },
    argumentParse(since, final = false, accepted = true) {
      if (!timing) return;
      const kind = final ? "final" : "incremental";
      timing.arguments[kind + "Count"]++;
      timing.arguments[kind + "Ms"] += Math.max(0, now() - since);
      if (!accepted) timing.arguments.rejected++;
    },
    finishProvider(output) {
      if (!timing) return;
      if (completedToolBatchStart && output.stopReason === "toolUse" && !Object.hasOwn(output, TOOL_BATCH_START)) {
        const ids = output.content.filter(block => block.type === "toolCall").map(block => block.id);
        if (ids.length === completedToolBatchStart.callCount && new Set(ids).size === ids.length &&
            ids.every(id => typeof id === "string" && id.length > 0 && id.length <= 512)) {
          const { clockId, startedMs } = completedToolBatchStart;
          // Pi copies message-end replacements back onto this same object with
          // Object.assign. The property must accept the copy of the frozen receipt.
          Object.defineProperty(output, TOOL_BATCH_START, {
            value: Object.freeze({ clockId, startedMs, toolCallIds: Object.freeze(ids) }),
            enumerable: true,
            writable: true,
          });
        }
      }
      this.mark("terminal");
      if (typeof output.responseId === "string" && output.responseId.length > 0 && output.responseId.length <= 256) {
        timing.responseIdSha256 = idDigest(output.responseId);
      }
    },
    async fetch(input, init) {
      // One recorder per provider request, so concurrent chats and SDK retries
      // cannot borrow another request's exception or last-success timings.
      const reconnectable = replayableLocalRequest(input, init);
      // A timeout on a followed redirect would not prove that the original
      // POST was unsent. The fixed local inference endpoint never redirects.
      const request = reconnectable ? { ...init, redirect: "error" } : init;
      for (;;) {
        signal?.throwIfAborted();
        init?.signal?.throwIfAborted();
        const current = attempt = { number: ++attemptCount, started: now(), timestamp: wall(), endpoint: endpoint(input) };
        let outgoing = request;
        let measured;
        if (timing) {
          measured = { number: current.number, startedMs: milliseconds(current.started - started) };
          if (reconnectable) {
            // The relay/server can join this physical fetch even if no SSE ID
            // arrives. The request body and model inputs are unchanged.
            const nonce = randomBytes(16).toString("hex");
            const headers = new Headers(request.headers);
            headers.set("x-qwen-timing-id", nonce);
            outgoing = { ...request, headers };
            measured.idSha256 = idDigest(nonce);
          }
          timing.attempts.push(measured);
          if (timing.attempts.length > MAX_TIMED_ATTEMPTS) timing.attempts.shift();
          timing.attemptCount = current.number;
        }
        try {
          const response = await (customFetch ?? globalThis.fetch)(input, outgoing);
          current.headers_ms = milliseconds(now() - current.started);
          current.status = response.status;
          if (measured) Object.assign(measured, { headersMs: current.headers_ms, status: current.status });
          return response; // No stream wrapping, body copies, or per-token hooks.
        } catch (error) {
          current.failed_ms = milliseconds(now() - current.started);
          current.causes = transportCauses(error);
          if (measured) {
            measured.failedMs = current.failed_ms;
            measured.failureCode = current.causes.find((cause) => cause.code)?.code;
          }
          failures.push({ attempt: current.number, elapsed_ms: current.failed_ms, causes: current.causes });
          if (failures.length > 4) failures.shift();
          if (!retryLocalConnect || retriedConnect || signal?.aborted || init?.signal?.aborted ||
              !reconnectable || !failedBeforeSend(current.causes)) throw error;
          // One reconnect, before any HTTP request was sent. Header/body
          // timeouts, resets and interrupted generations are never replayed.
          retriedConnect = true;
          await delay(50, undefined, { signal: init?.signal ?? signal });
        }
      }
    },
    failure(error) {
      if (!attempt || signal?.aborted) return undefined;
      const causes = attempt.causes ?? transportCauses(error);
      const codes = causes.map((cause) => cause.code);
      // HTTP/provider/format errors aren't transport failures. A successful
      // retry also must not inherit an earlier failed connection's diagnosis.
      if (!attempt.causes && !codes.some((code) => CODES.has(code)) &&
          !["APIConnectionTimeoutError", "APIConnectionError", "AbortError"].includes(error?.name)) return undefined;
      const phase = codes.some((code) => ["ENOTFOUND", "EAI_AGAIN"].includes(code)) ? "dns" :
        codes.includes("UND_ERR_CONNECT_TIMEOUT") || causes.some((cause) => cause.syscall === "connect") ? "connect" :
        codes.includes("UND_ERR_HEADERS_TIMEOUT") ? "headers" :
        attempt.headers_ms !== undefined ? "stream" : "before_headers";
      return {
        schema: TRANSPORT_SCHEMA, id: randomUUID(), timestamp: attempt.timestamp, failed_at: wall(),
        endpoint: attempt.endpoint, phase, attempt: attempt.number,
        elapsed_ms: attempt.failed_ms ?? milliseconds(now() - attempt.started),
        request_elapsed_ms: milliseconds(now() - started),
        headers_ms: attempt.headers_ms ?? null, http_status: attempt.status ?? null,
        sdk_error: NAMES.has(error?.name) ? error.name : "Error", causes,
        previous_attempts: failures.filter((value) => value.attempt < attempt.number),
      };
    },
  };
}

export function transportDiagnosticLines(report, expanded) {
  const code = report.causes?.map((cause) => cause.code).filter(Boolean).join(" → ") || report.sdk_error;
  const summary = `Connection failure: ${code} · ${(report.elapsed_ms / 1000).toFixed(2)}s · ${PHASES[report.phase] ?? "transport stage unknown"}`;
  if (!expanded) return [`${summary} (ctrl+o to expand)`];
  const lines = [summary, `Endpoint: ${report.endpoint}`, `Request started ${new Date(report.timestamp).toISOString()} · incident ${report.id}`,
    ...(report.failed_at ? [`Connection failed ${new Date(report.failed_at).toISOString()}`] : []),
    `Attempt ${report.attempt} · ${(report.request_elapsed_ms / 1000).toFixed(2)}s since provider request began`,
    report.headers_ms === null ? "No HTTP response headers received; backend admission is unconfirmed." :
      `HTTP ${report.http_status} headers after ${(report.headers_ms / 1000).toFixed(2)}s; failure occurred in the response stream.`,
    `SDK error: ${report.sdk_error}`, "Underlying cause chain:"];
  for (const [index, cause] of (report.causes ?? []).entries()) {
    lines.push(`  ${index}: ${cause.name}${cause.code ? ` [${cause.code}]` : ""}` +
      `${cause.parent === null ? "" : ` · cause of ${cause.parent}`}` +
      `${cause.syscall ? ` · ${cause.syscall}` : ""}${cause.address ? ` · ${cause.address}` : ""}` +
      `${cause.port ? `:${cause.port}` : ""}${cause.errno !== undefined ? ` · errno ${cause.errno}` : ""}`);
    for (const frame of cause.frames ?? []) lines.push(`     at ${frame.function ? frame.function + " " : ""}${frame.location}:${frame.line}:${frame.column}`);
  }
  for (const previous of report.previous_attempts ?? []) {
    lines.push(`Earlier attempt ${previous.attempt}: ${(previous.elapsed_ms / 1000).toFixed(2)}s · ` +
      previous.causes.map((cause) => cause.code ?? cause.name).join(" → "));
  }
  return lines;
}
