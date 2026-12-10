import { createHash, randomBytes } from "node:crypto";
import { createToolCycleRecorder } from "./qwen-tool-cycle-recorder.mjs";
import { toolNamesMatch } from "./qwen-tool-names.mjs";
import { generatedHistoryLabel } from "./qwen-transport-diagnostics.mjs";
import { TOOL_RUN_WINDOWS_COMMAND } from "./qwen-windows-ssh-policy.mjs";

const PROVIDER = Symbol.for("qwen-r9700:tool-cycle-provider:v1");
const TOOL = Symbol.for("qwen-r9700:tool-cycle-tool:v1");
const ARCHIVE = Symbol.for("qwen-r9700:tool-cycle-archive:v1");
const PERSIST = Symbol.for("qwen-r9700:tool-cycle-persist:v1");
const TURN = Symbol.for("qwen-r9700:tool-cycle-turn:v1");
const DISPATCH = Symbol.for("qwen-r9700:tool-cycle-dispatch:v1");
const USER_STOP = Symbol.for("qwen-r9700:user-stop:v1");
const LIMIT = 64;
const INTERVAL_DETAIL_LIMIT = 192;
const DIGEST = /^[0-9a-f]{64}$/;
const OUTCOMES = new Set(["stop", "toolUse", "length", "error", "aborted"]);
const TOOL_OUTCOMES = new Set(["success", "error", "blocked", "aborted", "invalid", "missing", "truncated"]);
const PROVIDER_POINTS = ["lineageContext", "conversionStart", "conversionEnd", "payloadHooksStart", "payloadHooksEnd",
  "wireObservationStart", "sdkDispatch", "responseHookStart", "responseHookEnd", "firstChunk", "firstContent",
  "firstOutput", "lastOutput", "streamReadEnd", "responseAssemblyEnd", "terminal"];
const SERVER_PHASES = ["serverSetupMs", "admissionMs", "cacheRestoreMs", "prefillMs", "generationMs", "preemptionMs",
  "templateRenderMs", "tokenizeMs", "historyTokenizeMs", "diskFetchMs", "diskReadMs", "diskVerifyMs",
  "lastTokenToUsageMs", "restoreSubmitMs", "gpuImageEncodeMs"];
const VISION_COUNTS = { gpuImageEncodedItems: "Images encoded", gpuImageCacheHitItems: "Image encoder cache hits" };
const TOOL_PHASES = ["prepareMs", "validationMs", "beforeHookMs", "dispatchWaitMs", "executeMs", "updatesDrainMs",
  "resultHooksMs", "totalMs"];
const finite = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
const ms = (value) => finite(value) ? Math.round(value * 10) / 10 : undefined;
const numeric = (value, keys) => Object.fromEntries(keys.filter((key) => finite(value?.[key])).map((key) => [key, ms(value[key])]));
const from = (end, start) => finite(end) && finite(start) ? ms(end - start) : undefined;
const digest = (value) => typeof value === "string" && DIGEST.test(value) ? value : undefined;

function providerRecord(value, epoch) {
  if (!value || !finite(value.startedAt)) return undefined;
  const serverPhases = numeric(value.phaseDurations, SERVER_PHASES);
  for (const key of Object.keys(VISION_COUNTS)) {
    const count = value.phaseDurations?.[key];
    if (Number.isSafeInteger(count) && count >= 0) serverPhases[key] = count;
  }
  const decision = value.phaseDurations?.generatedHistory;
  if (generatedHistoryLabel(decision)) {
    serverPhases.generatedHistory = decision;
    const count = value.phaseDurations.generatedHistoryTokens;
    if (Number.isSafeInteger(count) && count >= 0) serverPhases.generatedHistoryTokens = count;
  }
  // The transport can estimate generation from client SSE arrival times. Those
  // observations are on the client timeline, outside the native server fields.
  if (value.phaseDurations?.generationEstimated === true) delete serverPhases.generationMs;
  return {
    startMs: from(value.startedAt, epoch),
    points: numeric(value.points, PROVIDER_POINTS),
    serverPhases,
    preparation: { ...numeric(value.preparation, ["transformMs", "convertMs", "authMs", "totalMs"]),
      startMs: from(value.preparation?.startedAt, epoch), readyMs: from(value.preparation?.readyAt, epoch) },
    arguments: numeric(value.arguments, ["incrementalCount", "incrementalMs", "finalCount", "finalMs", "rejected"]),
    attempts: Array.isArray(value.attempts) ? value.attempts.slice(-8).map((attempt) => ({
      ...numeric(attempt, ["number", "startedMs", "headersMs", "failedMs", "status"]),
      idSha256: digest(attempt.idSha256),
      failureCode: typeof attempt.failureCode === "string" && attempt.failureCode.length <= 40 &&
        /^(?:UND_ERR_[A-Z_]+|E[A-Z_]+|ABORT_ERR)$/.test(attempt.failureCode)
        ? attempt.failureCode : undefined,
    })) : [],
    attemptCount: ms(value.attemptCount),
    responseIdSha256: digest(value.responseIdSha256),
  };
}

function intervalUnion(intervals) {
  let end = 0, total = 0;
  for (const [left, right] of intervals.sort(([a], [b]) => a - b)) {
    total += Math.max(0, right - Math.max(left, end));
    end = Math.max(end, right);
  }
  return ms(total);
}

// Ordered from a broad observed window to its more specific children. All
// boundaries are on Pi's monotonic clock. Server durations have no endpoint
// on that clock and live separately on the request record.
const phaseLabels = {
  submission: "User submission to agent start",
  unattributed: "Unattributed client time",
  requestToMessage: "Request hook to assistant message",
  requestToOutput: "Request hook to first output",
  requestToHeaders: "Request hook to response headers",
  headersToOutput: "Headers to first output",
  outputToMessage: "First output to assistant message",
  observedOutput: "First to last observed Pi output",
  assistantToTools: "Assistant message to first tool",
  resultsToTurnEnd: "Last tool end to turn end",
  continuationWait: "Turn end to next observed request boundary",
  assistantToAgentEnd: "Terminal assistant message to agent end",
  afterAgentEnd: "Agent end to next boundary",
  preparation: "Agent context preparation",
  transform: "Context transform",
  convert: "Model message conversion",
  auth: "Provider authentication",
  providerSetup: "Provider setup before dispatch",
  payload: "Provider payload construction",
  payloadHooks: "Payload extension hooks",
  serialization: "SDK dispatch to physical fetch",
  httpAttempt: "HTTP attempt to headers or failure",
  retryGap: "Between HTTP attempts",
  headersToChunk: "Response headers to first parsed chunk",
  responseHooks: "Response header hooks",
  chunkToContent: "First parsed chunk to first content",
  stream: "First content to end of stream",
  outputFrames: "First to last provider output frame",
  streamTail: "Last provider output to end of stream",
  assembly: "Response assembly",
  providerFinish: "Provider finalization",
  messageDelivery: "Provider terminal to assistant message",
  compaction: "Compaction",
  tools: "Tool execution intervals",
  cancelCleanup: "Cleanup after Escape",
};
const phaseNames = Object.keys(phaseLabels);

function buildClientTimeline(record, cycle, endMs, predecessor) {
  const startMs = cycle.timelineEnd;
  endMs = Math.max(startMs, endMs);
  const changes = new Map([[startMs, []], [endMs, []]]);
  function add(phase, left, right) {
    if (!finite(left) || !finite(right)) return;
    left = Math.max(startMs, ms(left));
    right = Math.min(endMs, ms(right));
    if (right <= left) return;
    for (const [at, delta] of [[left, 1], [right, -1]]) {
      if (!changes.has(at)) changes.set(at, []);
      changes.get(at).push([phaseNames.indexOf(phase), delta]);
    }
  }

  const { client, provider } = record;
  add("requestToMessage", client.payloadHook, client.assistantReady);
  add("requestToOutput", client.payloadHook, client.firstOutput);
  add("requestToHeaders", client.payloadHook, client.headersHook);
  add("headersToOutput", client.headersHook, client.firstOutput);
  add("outputToMessage", client.firstOutput, client.assistantReady);
  add("observedOutput", client.firstOutput, client.lastOutput);
  add("assistantToTools", client.assistantReady, record.tools[0]?.startedMs);
  add("resultsToTurnEnd", client.resultsReady, client.turnEnd);
  if (predecessor) add("continuationWait", predecessor.client.turnEnd, provider?.preparation?.startMs ?? client.payloadHook);
  if (record.boundary === "next_request") add("continuationWait", client.turnEnd, endMs);
  if (!record.tools.length) add("assistantToAgentEnd", client.assistantReady, client.agentEnd);
  add("afterAgentEnd", client.agentEnd, client.nextAgentStart ?? endMs);

  if (provider) {
    const prep = provider.preparation;
    add("preparation", prep.startMs, prep.readyMs);
    const convertedAt = prep.startMs + prep.transformMs;
    add("transform", prep.startMs, Math.min(convertedAt, prep.readyMs));
    add("convert", convertedAt, Math.min(convertedAt + prep.convertMs, prep.readyMs));
    add("auth", Math.max(prep.startMs, prep.readyMs - prep.authMs), prep.readyMs);

    const point = (key) => provider.startMs + provider.points[key];
    add("providerSetup", provider.startMs, point("sdkDispatch"));
    add("payload", point("conversionStart"), point("conversionEnd"));
    add("payloadHooks", point("payloadHooksStart"), point("payloadHooksEnd"));
    const first = provider.attempts[0];
    if (first?.number === 1) add("serialization", point("sdkDispatch"), provider.startMs + first.startedMs);
    let previousEnd, previousNumber;
    for (const attempt of provider.attempts) {
      const begin = provider.startMs + attempt.startedMs;
      const end = begin + (attempt.headersMs ?? attempt.failedMs);
      if (attempt.number === previousNumber + 1) add("retryGap", previousEnd, begin);
      add("httpAttempt", begin, end);
      previousEnd = end;
      previousNumber = attempt.number;
    }
    const lastAttempt = provider.attempts.at(-1);
    if (finite(lastAttempt?.headersMs)) add("headersToChunk", previousEnd, point("firstChunk"));
    add("responseHooks", point("responseHookStart"), point("responseHookEnd"));
    add("chunkToContent", point("firstChunk"), point("firstContent"));
    add("stream", point("firstContent"), point("streamReadEnd"));
    add("outputFrames", point("firstOutput"), point("lastOutput"));
    add("streamTail", point("lastOutput"), point("streamReadEnd"));
    add("assembly", point("streamReadEnd"), point("responseAssemblyEnd"));
    add("providerFinish", point("responseAssemblyEnd"), point("terminal"));
    add("messageDelivery", point("terminal"), client.assistantReady);
  }
  for (const [left, right] of cycle.compactions) add("compaction", left, right ?? endMs);
  for (const [left, right] of cycle.toolWindows) add("tools", left, right ?? endMs);
  add("cancelCleanup", cycle.stoppedMs, endMs);

  const intervals = [], phaseMs = {}, counts = phaseNames.map(() => 0);
  let last = startMs;
  for (const [at, updates] of [...changes].sort(([a], [b]) => a - b)) {
    if (at > last) {
      const phase = phaseNames[counts.findLastIndex((count) => count > 0)] ?? "unattributed";
      if (intervals.at(-1)?.phase === phase) intervals.at(-1).endMs = at;
      else intervals.push({ phase, startMs: last, endMs: at });
      phaseMs[phase] = ms((phaseMs[phase] ?? 0) + at - last);
    }
    for (const [index, delta] of updates) counts[index] += delta;
    last = at;
  }
  let firstMs = startMs;
  if (cycle.submissionMs !== undefined && !Object.hasOwn(cycle.phaseMs, "submission")) {
    firstMs = -cycle.submissionMs || 0;
    if (firstMs < 0) intervals.unshift({ phase: "submission", startMs: firstMs, endMs: 0 });
    phaseMs.submission = cycle.submissionMs;
  }
  const cyclePhaseMs = { ...cycle.phaseMs };
  for (const [phase, value] of Object.entries(phaseMs)) cyclePhaseMs[phase] = ms((cyclePhaseMs[phase] ?? 0) + value);
  // Keep exact phase accounting for arbitrarily long batches while bounding
  // detail in a single diagnostic row. Both sides of the omitted span remain.
  const omittedIntervals = Math.max(0, intervals.length - INTERVAL_DETAIL_LIMIT);
  if (omittedIntervals) intervals.splice(INTERVAL_DETAIL_LIMIT / 2, omittedIntervals);
  return { version: 1, origin: cycle.origin, submissionMs: cycle.submissionMs, ...(omittedIntervals ? { omittedIntervals } : {}),
    startMs: firstMs, endMs, intervals, phaseMs, cyclePhaseMs, cycleElapsedMs: ms(endMs + (cycle.submissionMs ?? 0)) };
}

function newCycle(start, origin) {
  return { id: randomBytes(16).toString("hex"), start, origin, sequence: 0,
    timelineEnd: 0, phaseMs: {}, toolWindows: [], runningTools: new Set(), compactions: [] };
}

function resultSize(content) {
  let textBytes = 0, images = 0;
  for (const block of Array.isArray(content) ? content : []) {
    if (block?.type === "text" && typeof block.text === "string") textBytes += Buffer.byteLength(block.text);
    if (block?.type === "image") images++;
  }
  return { textBytes, images };
}

export function createToolCycleTiming({ now = () => performance.now(), recorder = createToolCycleRecorder(),
  registeredToolNames = () => [] } = {}) {
  let cycle, active, previous, last, lastPredecessor;
  let tools = new Map(), calls = new Map(), lastOutputTokens = 0;
  const elapsed = () => from(now(), cycle.start);
  const mark = (key) => { if (active) active.client[key] ??= elapsed(); };
  const lookupName = (name) => typeof name === "string" && /^[a-zA-Z0-9_.-]{1,80}$/.test(name) &&
    registeredToolNames().includes(name) ? name : "unregistered";

  function beginResponse() {
    lastOutputTokens = 0;
    cycle ??= newCycle(now(), "first_request");
    active = { kind: "response", cycle_id: cycle.id, response: ++cycle.sequence,
      previous_response: previous?.response ?? null, client: {},
      tools: [], arguments: [], omittedTools: 0, omittedArguments: 0 };
  }

  function snapshot(record, predecessor, endMs = elapsed()) {
    if (!record) return undefined;
    const { turnGate, providerLive, liveResponseDigest, ...fields } = record;
    const provider = record.provider ?? providerRecord(providerLive, cycle.start);
    const copy = { ...fields, continuationGateMs: ms(turnGate?.elapsedMs),
      provider: provider && { ...provider, responseIdSha256: provider.responseIdSha256 ?? liveResponseDigest },
      client: { ...record.client }, tools: record.tools.map(({ dispatch, ...tool }) => ({
        ...tool, dispatch: dispatch && numeric(dispatch, ["extensionMs", "subscriberMs"]),
      })),
      arguments: record.arguments.map((call) => ({ ...call })) };
    const toolSpans = copy.tools.filter((tool) => finite(tool.readyMs) && finite(tool.startedMs) && tool.readyMs >= tool.startedMs);
    if (toolSpans.length) {
      copy.toolBatch = { wallMs: ms(Math.max(...toolSpans.map((t) => t.readyMs)) - Math.min(...toolSpans.map((t) => t.startedMs))),
        coveredMs: intervalUnion(toolSpans.map((t) => [t.startedMs, t.readyMs])),
        summedMs: ms(toolSpans.reduce((total, t) => total + t.readyMs - t.startedMs, 0)) };
    }
    if (predecessor?.tools.length) {
      const end = predecessor.client.resultsReady;
      if (finite(end)) {
        const provider = copy.provider;
        const prepStart = provider?.preparation?.startMs;
        const prepReady = provider?.preparation?.readyMs;
        const fetchStarted = provider?.attempts[0]?.number === 1
          ? provider.startMs + provider.attempts[0].startedMs : undefined;
        const first = copy.client.firstOutput;
        const limit = first ?? copy.client.terminal;
        const boundaries = [end, predecessor.client.turnEnd, prepStart, prepReady, provider?.startMs, fetchStarted, limit];
        const intervals = [];
        if (finite(limit)) for (let i = 1; i < boundaries.length; i++) {
          const [left, right] = [boundaries[i - 1], boundaries[i]];
          if (finite(left) && finite(right) && left >= end && right <= limit && right >= left) intervals.push([left, right]);
        }
        copy.continuation = {
          fromResponse: predecessor.response,
          totalMs: from(limit, end),
          firstOutputObserved: finite(first),
          postResultMs: from(predecessor.client.turnEnd, end),
          beforePreparationMs: from(prepStart, predecessor.client.turnEnd),
          providerToFetchMs: from(fetchStarted, provider?.startMs),
          fetchToBoundaryMs: from(limit, fetchStarted),
          unattributedMs: from(from(limit, end), intervalUnion(intervals)),
          compactionMs: from(predecessor.client.compactionEnd, predecessor.client.compactionStart),
          gateMs: ms(predecessor.continuationGateMs),
        };
      }
    }
    copy.clientTimeline = buildClientTimeline(copy, cycle, endMs, predecessor);
    return copy;
  }

  function seal(boundary, nextStart) {
    if (!active) return;
    mark("terminal");
    active.boundary = boundary;
    active.outcome ??= "unobserved";
    const client = active.client;
    // The next payload hook may fire after context preparation for that request
    // has finished. Assign that preparation to the incoming response. When the
    // provider lacks timestamps, the previous turn-end is the observed handoff.
    const handoff = client.turnEnd ?? client.resultsReady ?? client.assistantReady;
    const endMs = boundary === "next_request"
      ? Math.min(client.terminal, Math.max(handoff ?? 0, nextStart ?? handoff ?? client.terminal))
      : client.terminal;
    const record = snapshot(active, previous, endMs);
    cycle.timelineEnd = record.clientTimeline.endMs;
    cycle.phaseMs = { ...record.clientTimeline.cyclePhaseMs };
    cycle.toolWindows = cycle.toolWindows.filter(([, end]) => end === undefined || end > cycle.timelineEnd);
    cycle.compactions = cycle.compactions.filter(([, end]) => end === undefined || end > cycle.timelineEnd);
    recorder.record(record);
    lastPredecessor = previous;
    last = record;
    previous = record;
    active = undefined;
    tools.clear();
    calls.clear();
  }

  return {
    agentStart() {
      cycle ??= newCycle(now(), "agent_start");
      if (active) mark("nextAgentStart");
    },
    submitted(at) {
      if (cycle?.origin === "agent_start" && !previous && cycle.submissionMs === undefined && finite(at) && at <= cycle.start) {
        cycle.submissionMs = from(cycle.start, at);
      }
    },
    request(payload) {
      const provider = payload?.[PROVIDER];
      const nextStart = from(provider?.preparation?.startedAt, cycle?.start) ?? from(provider?.startedAt, cycle?.start);
      seal("next_request", nextStart);
      beginResponse();
      active.providerLive = payload?.[PROVIDER];
      mark("payloadHook");
    },
    headers() { mark("headersHook"); },
    update(event) {
      if (!active) return;
      const type = event?.type;
      const id = event?.partial?.responseId;
      if (!active.liveResponseDigest && typeof id === "string" && id.length > 0 && id.length <= 256) {
        active.liveResponseDigest = createHash("sha256").update(id).digest("hex");
      }
      const output = event?.partial?.usage?.output;
      if (type !== "done" && type !== "error" && Number.isSafeInteger(output) && output > lastOutputTokens) {
        lastOutputTokens = output;
        mark("firstOutput");
        active.client.lastOutput = elapsed();
      }
      if (["thinking_delta", "text_delta", "toolcall_delta"].includes(type) && typeof event.delta === "string" && event.delta.length) {
        mark("firstOutput");
        mark("firstRenderableOutput");
        active.client.lastOutput = elapsed();
      }
      if (!["toolcall_start", "toolcall_end"].includes(type) || !Number.isSafeInteger(event.contentIndex)) return;
      let call = calls.get(event.contentIndex);
      if (!call && active.arguments.length < LIMIT) {
        call = { index: event.contentIndex };
        active.arguments.push(call);
        calls.set(event.contentIndex, call);
      }
      if (!call) { if (type === "toolcall_start") active.omittedArguments++; return; }
      call[type === "toolcall_start" ? "startedMs" : "parsedMs"] ??= elapsed();
    },
    messageEnd(message) {
      if (!active && cycle && message?.role === "assistant" && message[PROVIDER]) beginResponse();
      if (!active) return;
      if (message?.role === "assistant") {
        mark("assistantReady");
        active.outcome = OUTCOMES.has(message.stopReason) ? message.stopReason : "unobserved";
        active.provider = providerRecord(message[PROVIDER], cycle.start);
        active.usage = numeric(message.usage, ["input", "output", "cacheRead"]);
      }
      if (message?.role === "toolResult") {
        const tool = tools.get(message.toolCallId);
        if (tool) tool.messageHookMs ??= elapsed();
        mark("firstResultMessage");
        active.client.lastResultMessage = elapsed();
      }
    },
    toolStart(event) {
      if (!active || cycle.runningTools.has(event.toolCallId)) return;
      if (!cycle.runningTools.size) cycle.toolWindows.push([elapsed()]);
      cycle.runningTools.add(event.toolCallId);
      if (tools.has(event.toolCallId)) return;
      if (active.tools.length >= LIMIT) { active.omittedTools++; return; }
      const tool = { ordinal: active.tools.length + 1, name: lookupName(event.toolName), startedMs: elapsed() };
      tools.set(event.toolCallId, tool);
      active.tools.push(tool);
    },
    toolEnd(event) {
      if (!active) return;
      if (cycle.runningTools.delete(event.toolCallId) && !cycle.runningTools.size) cycle.toolWindows.at(-1)[1] = elapsed();
      const tool = tools.get(event.toolCallId);
      if (tool && tool.readyMs === undefined) {
        const phases = event.result?.[TOOL];
        const archive = event.result?.details?.[ARCHIVE];
        const transport = event.result?.details?.windowsSsh?.transport;
        const windows = toolNamesMatch(tool.name, TOOL_RUN_WINDOWS_COMMAND) &&
          (transport?.kind === "inline" || transport?.kind === "staged") ?
          { kind: transport.kind, ...numeric(transport, ["encodedCommandChars", "mkdirMs", "uploadMs", "executionMs", "cleanupMs"]) } :
          undefined;
        Object.assign(tool, { readyMs: elapsed(), result: resultSize(event.result?.content), phases: numeric(phases, TOOL_PHASES),
          outcome: TOOL_OUTCOMES.has(phases?.outcome) ? phases.outcome : event.isError ? "error" : "success",
          dispatch: event.result?.[DISPATCH], windows,
          archive: archive && numeric(archive, ["readFullResultMs", "inspectMs", "writeArchiveMs", "summaryMs", "archivedBytes"]) });
      }
      active.client.resultsReady = elapsed();
    },
    turnEnd(event) {
      if (!active) return;
      mark("turnEnd");
      active.assistantPersistenceMs = ms(event.message?.[PERSIST]);
      for (const message of event.toolResults ?? []) {
        const tool = tools.get(message.toolCallId);
        if (tool) tool.persistenceMs = ms(message[PERSIST]);
      }
      // The gate can run after this callback. Read only its process-local
      // timing cell when publishing the record, never retain the message.
      active.turnGate = event.message?.[TURN];
    },
    compactionStart() {
      if (cycle && (!cycle.compactions.length || cycle.compactions.at(-1).length === 2)) cycle.compactions.push([elapsed()]);
      mark("compactionStart");
    },
    compactionEnd() {
      const window = cycle?.compactions.at(-1);
      if (window?.length === 1) window.push(elapsed());
      mark("compactionEnd");
    },
    agentEnd(event) {
      if (!active && cycle) beginResponse();
      if (cycle) cycle.stoppedMs ??= from(event?.[USER_STOP], cycle.start);
      mark("agentEnd");
    },
    finish(boundary) {
      if (!active && cycle && cycle.sequence === 0) beginResponse();
      seal(boundary);
      cycle = previous = undefined;
    },
    getReport() {
      return { current: active ? snapshot(active, previous) : last, previous: active ? previous : lastPredecessor,
        path: recorder.path, health: recorder.health() };
    },
    async close() { this.finish("shutdown"); await recorder.flush(); },
    reset(boundary) { this.finish(boundary); last = lastPredecessor = undefined; },
  };
}

const duration = (value) => finite(value) ? value.toFixed(1) + " ms" : "not observed";

export function toolCycleLines({ current, previous, path, health }) {
  if (!current) return [];
  const lines = ["Tool-cycle trace " + current.cycle_id.slice(0, 12) + " · response " + current.response];
  const write = (label, value) => { if (finite(value)) lines.push(label + " · " + duration(value)); };
  const batch = (current.tools.length ? current : previous);
  if (batch?.tools.length) {
    write("Assistant ready → tool dispatch", from(batch.tools[0].startedMs, batch.client.assistantReady));
    write("Tool batch wall time", batch.toolBatch?.wallMs);
    write("Tool intervals covered (parallel overlap counted once)", batch.toolBatch?.coveredMs);
    for (const tool of batch.tools) {
      lines.push("Tool " + tool.ordinal + " · " + tool.name + " · " + (tool.outcome ?? "in progress") + " · " +
        duration(tool.phases?.totalMs ?? from(tool.readyMs, tool.startedMs)));
      for (const [key, label] of Object.entries({ prepareMs: "Preparation", validationMs: "Argument validation",
        beforeHookMs: "Tool policy hooks", dispatchWaitMs: "Dispatch wait", executeMs: "Execution",
        updatesDrainMs: "Progress update drain", resultHooksMs: "Result hooks and normalization" })) write("  " + label, tool.phases?.[key]);
      write("  Archive write and verification", tool.archive?.writeArchiveMs);
      write("  Full result load", tool.archive?.readFullResultMs);
      write("  Result inspection", tool.archive?.inspectMs);
      write("  Condensed summary assembly", tool.archive?.summaryMs);
      if (tool.windows) {
        lines.push("  Windows SSH · " + tool.windows.kind);
        write("    Remote directory preparation", tool.windows.mkdirMs);
        write("    Script upload", tool.windows.uploadMs);
        write("    Remote command", tool.windows.executionMs);
        write("    Remote cleanup", tool.windows.cleanupMs);
      }
      write("  End-event extension hooks", tool.dispatch?.extensionMs);
      write("  Synchronous subscribers and tool-card preparation", tool.dispatch?.subscriberMs);
      write("  Session persistence", tool.persistenceMs);
      if (tool.result) lines.push("  Result · " + tool.result.textBytes.toLocaleString("en-GB") + " text bytes · " + tool.result.images + " images");
    }
  }
  const { continuation, provider, client } = current;
  write("Tool batch ready → next first output", continuation?.firstOutputObserved ? continuation.totalMs : undefined);
  write("Result publication and turn bookkeeping", continuation?.postResultMs);
  write("Turn end → context preparation", continuation?.beforePreparationMs);
  write("Compaction (within continuation wait)", continuation?.compactionMs);
  write("Continuation gate (within continuation wait)", continuation?.gateMs);
  write("Provider start → first HTTP attempt", continuation?.providerToFetchMs);
  write("First HTTP attempt → client boundary (including retries)", continuation?.fetchToBoundaryMs);
  write("Tool-to-output time lacking a client boundary", continuation?.unattributedMs);
  if (continuation && !continuation.firstOutputObserved && finite(continuation.totalMs)) {
    write("Tool batch ready → boundary without output", continuation.totalMs);
  }
  if (provider) {
    const p = provider.points;
    write("Context transform", provider.preparation.transformMs);
    write("Agent messages → model messages", provider.preparation.convertMs);
    write("Provider authentication resolution", provider.preparation.authMs);
    write("Context ready → provider adapter", from(provider.startMs, provider.preparation.readyMs));
    write("Initial prompt lineage observation", p.lineageContext);
    write("Provider payload construction", from(p.conversionEnd, p.conversionStart));
    write("Converted prompt lineage observation", from(p.payloadHooksStart, p.conversionEnd));
    write("Payload extension hooks", from(p.payloadHooksEnd, p.payloadHooksStart));
    write("SDK input lineage observation", from(p.sdkDispatch, p.wireObservationStart));
    write("SDK request serialization and wire observation", from(provider.attempts[0]?.startedMs, p.sdkDispatch));
    for (const attempt of provider.attempts) {
      const identity = attempt.idSha256 ? " · backend join " + attempt.idSha256 : "";
      lines.push("HTTP attempt " + attempt.number + " · " + (attempt.status ?? attempt.failureCode ?? "no headers") +
        " · " + duration(attempt.headersMs ?? attempt.failedMs) + identity);
    }
    write("Response header hooks", from(p.responseHookEnd, p.responseHookStart));
    write("Provider start → first parsed SSE chunk", p.firstChunk);
    write("Provider start → first SSE content", p.firstContent);
    write("Provider start → Pi first renderable output", from(client.firstRenderableOutput, provider.startMs));
    write("Stream complete → response assembled", from(p.responseAssemblyEnd, p.streamReadEnd));
    write("Assistant message persistence", current.assistantPersistenceMs);
    write("Incremental tool argument parsing", provider.arguments.incrementalMs);
    write("Final tool argument parsing", provider.arguments.finalMs);
    if (finite(provider.arguments.rejected) && provider.arguments.rejected) lines.push("Rejected tool argument blocks · " + provider.arguments.rejected);
    if (provider.responseIdSha256) lines.push("Backend response join · " + provider.responseIdSha256);
  } else lines.push("Native provider timings · not observed yet");
  for (const call of (current.arguments.length ? current : previous)?.arguments ?? []) {
    write("Tool arguments stream window (block " + call.index + ")", from(call.parsedMs, call.startedMs));
  }
  if (current.clientTimeline) {
    lines.push("Client timeline · " + duration(current.clientTimeline.cycleElapsedMs));
    for (const phase of phaseNames) write("  " + phaseLabels[phase], current.clientTimeline.cyclePhaseMs[phase]);
    if (current.clientTimeline.omittedIntervals) {
      lines.push("Interval detail limit · " + current.clientTimeline.omittedIntervals + " intervals omitted · phase totals include all intervals");
    }
  }
  if (provider?.serverPhases && Object.keys(provider.serverPhases).length) {
    lines.push("Server timings for this request (may overlap)");
    for (const key of SERVER_PHASES) write("  " + key.replace(/Ms$/, "").replace(/[A-Z]/g, (c) => " " + c.toLowerCase()), provider.serverPhases[key]);
    for (const [key, label] of Object.entries(VISION_COUNTS)) {
      if (Number.isSafeInteger(provider.serverPhases[key])) lines.push("  " + label + " · " + provider.serverPhases[key]);
    }
    const history = generatedHistoryLabel(provider.serverPhases.generatedHistory);
    if (history) {
      const count = provider.serverPhases.generatedHistoryTokens;
      const tokens = Number.isSafeInteger(count) && count >= 0 ? ` · ${count.toLocaleString("en-GB")} tokens` : "";
      lines.push("  Generated history · " + history + tokens);
    }
  }
  lines.push("Response outcome · " + (current.outcome ?? "in progress"));
  if (current.omittedTools || current.omittedArguments) lines.push("Trace limit reached · additional tools or argument blocks omitted");
  lines.push("Recorder · " + health.written + " written · " + health.pending + " pending · " + health.dropped +
    " dropped · " + health.errors + " errors");
  lines.push(path);
  return lines;
}
