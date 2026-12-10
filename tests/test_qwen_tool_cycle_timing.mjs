import assert from "node:assert/strict";
import test from "node:test";
import { createToolCycleTiming, toolCycleLines } from "../integrations/pi/qwen-tool-cycle-timing.mjs";

const symbol = (kind) => Symbol.for("qwen-r9700:tool-cycle-" + kind + ":v1");
const digest = "a".repeat(64);
const privateText = "PRIVATE_ARGUMENT_OR_RESULT";

function fixture() {
  let clock = 1000;
  const records = [];
  const recorder = {
    record: (record) => records.push(JSON.parse(JSON.stringify(record))),
    health: () => ({ written: records.length, pending: 0, dropped: 0, errors: 0 }),
    async flush() {},
    path: "numeric-trace.jsonl",
  };
  const timing = createToolCycleTiming({ now: () => clock, recorder, registeredToolNames: () => ["read_file", "run_remote_windows_command"] });
  return { timing, records, at: (ms) => { clock = 1000 + ms; } };
}

test("the timeline partitions cleanup after Escape from time spent waiting for a tool", () => {
  const { timing, records, at } = fixture();
  timing.agentStart();
  timing.request();
  at(10);
  timing.toolStart({ toolCallId: "tool", toolName: "read_file" });
  at(80);
  timing.toolEnd({ toolCallId: "tool" });
  at(100);
  timing.agentEnd({ [Symbol.for("qwen-r9700:user-stop:v1")]: 1040 });
  at(105);
  timing.finish("agent_settled");
  assert.equal(records[0].clientTimeline.phaseMs.tools, 30);
  assert.equal(records[0].clientTimeline.phaseMs.cancelCleanup, 65);
  assert.equal(records[0].clientTimeline.cycleElapsedMs, 105);
});

test("persists a joined tool cycle with parallel overlap, actual phases and no private contents", () => {
  const { timing, records, at } = fixture();
  timing.agentStart();
  at(5); timing.request();
  at(15); timing.headers();
  at(20); timing.update({ type: "usage_update", partial: { usage: { output: 1 } } });
  at(25); timing.update({ type: "toolcall_start", contentIndex: 1 });
  at(30); timing.update({ type: "toolcall_delta", contentIndex: 1, delta: privateText });
  at(45); timing.update({ type: "toolcall_end", contentIndex: 1, toolCall: { arguments: privateText } });
  const assistant = { role: "assistant", stopReason: "toolUse", content: privateText, [symbol("persist")]: 7,
    usage: { input: 40, output: 30, reasoning: 20, cacheRead: 10 }, [symbol("turn")]: {} };
  at(50); timing.messageEnd(assistant);
  at(55); timing.toolStart({ toolCallId: privateText, toolName: "read_file", args: privateText });
  at(60); timing.toolStart({ toolCallId: "2", toolName: privateText });
  const dispatch = {};
  at(80); timing.toolEnd({ toolCallId: privateText, result: {
    [symbol("tool")]: { executeMs: 9.5, resultHooksMs: 2, totalMs: 26, outcome: "success", arbitrary: privateText },
    [symbol("dispatch")]: dispatch,
    details: { [symbol("archive")]: { writeArchiveMs: 1.5, archivedBytes: 30000, path: privateText } },
    content: [{ type: "text", text: privateText }],
  } });
  dispatch.extensionMs = 1.1;
  dispatch.subscriberMs = 0.3;
  at(100); timing.toolEnd({ toolCallId: "2", isError: true, result: { content: [] } });
  const saved = { role: "toolResult", toolCallId: privateText, [symbol("persist")]: 10 };
  at(105); timing.messageEnd(saved);
  at(120); timing.turnEnd({ message: assistant, toolResults: [saved] });
  assistant[symbol("turn")].elapsedMs = 7;
  at(140); timing.request();
  at(205); timing.update({ type: "text_delta", delta: privateText });
  at(210); timing.messageEnd({ role: "assistant", stopReason: "stop", responseId: privateText, [symbol("provider")]: {
    startedAt: 1138, preparation: { startedAt: 1130, readyAt: 1137, transformMs: 5, convertMs: 2, totalMs: 7 },
    attempts: [{ number: 1, startedMs: 5, headersMs: 22, status: 200, idSha256: digest, header: privateText }],
    points: { conversionStart: 1, conversionEnd: 2, sdkDispatch: 4, firstContent: 66, terminal: 72, raw: privateText },
    responseIdSha256: digest,
  } });
  timing.finish("agent_settled");
  const [first, second] = records;
  assert.deepEqual(first.usage, { input: 40, output: 30, cacheRead: 10 });
  assert.equal(first.cycle_id, second.cycle_id);
  assert.equal(second.previous_response, first.response);
  assert.deepEqual(first.toolBatch, { wallMs: 45, coveredMs: 45, summedMs: 65 });
  assert.deepEqual(first.tools[0].dispatch, { extensionMs: 1.1, subscriberMs: 0.3 });
  assert.equal(first.tools[0].persistenceMs, 10);
  assert.equal(first.tools[0].archive.writeArchiveMs, 1.5);
  assert.equal(first.tools[0].result.textBytes, Buffer.byteLength(privateText));
  assert.equal(first.tools[1].name, "unregistered");
  assert.equal(first.client.firstOutput, 20);
  assert.equal(first.client.firstRenderableOutput, 30);
  assert.deepEqual(first.arguments, [{ index: 1, startedMs: 25, parsedMs: 45 }]);
  assert.equal(second.continuation.totalMs, 105);
  assert.equal(second.continuation.postResultMs, 20);
  assert.equal(second.continuation.beforePreparationMs, 10);
  assert.equal(second.continuation.gateMs, 7);
  assert.equal(second.continuation.unattributedMs, 0);
  assert.equal(second.provider.attempts[0].idSha256, digest);
  assert.doesNotMatch(JSON.stringify(records), /PRIVATE_|"header":|turnGate|toolCallId/i);
  const lines = toolCycleLines(timing.getReport()).join("\n");
  assert.match(lines, /Tool batch ready → next first output · 105\.0 ms/);
  assert.match(lines, /Tool intervals covered.*45\.0 ms/);
  assert.match(lines, /Synchronous subscribers and tool-card preparation · 0\.3 ms/);
  assert.match(lines, /HTTP attempt 1 · 200 · 22\.0 ms/);
  assert.doesNotMatch(lines, /PRIVATE_/);
});

test("seals aborted and missing requests, bounds tools, and never carries a prior session into a continuation", () => {
  const { timing, records, at } = fixture();
  timing.request();
  for (let i = 0; i < 70; i++) timing.toolStart({ toolCallId: i, toolName: "read_file" });
  at(30); timing.messageEnd({ role: "assistant", stopReason: "aborted" });
  timing.reset("session_switch");
  assert.equal(timing.getReport().current, undefined);
  at(50); timing.agentStart();
  at(60); timing.finish("agent_settled");
  assert.equal(records.length, 2);
  assert.equal(records[0].omittedTools, 6);
  assert.equal(records[0].tools.length, 64);
  assert.equal(records[0].outcome, "aborted");
  assert.equal(records[1].outcome, "unobserved");
  assert.equal(records[1].previous_response, null);
  assert.notEqual(records[0].cycle_id, records[1].cycle_id);
  assert.ok(!Object.hasOwn(records[1], "continuation"));
});

test("Windows transport timings retain phase measurements without the remote identity", () => {
  const { timing, records, at } = fixture();
  timing.agentStart();
  timing.request();
  timing.toolStart({ toolCallId: "windows", toolName: "run_remote_windows_command" });
  at(70);
  timing.toolEnd({ toolCallId: "windows", result: { details: { windowsSsh: {
    host: privateText, user: privateText, transport: {
      kind: "staged", encodedCommandChars: 5620, mkdirMs: 11, uploadMs: 19, executionMs: 38, unknown: privateText,
    },
  } } } });
  timing.finish("agent_settled");
  assert.deepEqual(records[0].tools[0].windows, {
    kind: "staged", encodedCommandChars: 5620, mkdirMs: 11, uploadMs: 19, executionMs: 38,
  });
  assert.doesNotMatch(JSON.stringify(records), /PRIVATE_/);
});

test("in-flight provider attempts are visible before headers or message completion", () => {
  const { timing, records, at } = fixture();
  timing.agentStart();
  const provider = { startedAt: 1002, points: { payloadHooksStart: 3 }, attempts: [] };
  at(5); timing.request({ stream: true, [symbol("provider")]: provider });
  at(10); provider.attempts.push({ number: 1, startedMs: 8, idSha256: digest });
  assert.match(toolCycleLines(timing.getReport()).join("\n"), /HTTP attempt 1 · no headers.*backend join/);
  assert.equal(timing.getReport().current.provider.attempts[0].idSha256, digest);
  assert.equal(records.length, 0);
  timing.finish("agent_settled");
  assert.equal(records[0].provider.attempts[0].idSha256, digest);
  assert.equal(records[0].outcome, "unobserved");
});

function assertTimeline(timeline) {
  const { startMs, endMs, intervals, phaseMs, cyclePhaseMs, cycleElapsedMs } = timeline;
  let cursor = startMs;
  const totals = {};
  for (const interval of intervals) {
    assert.equal(interval.startMs, cursor);
    assert.ok(interval.endMs > interval.startMs);
    totals[interval.phase] = Math.round(((totals[interval.phase] ?? 0) + interval.endMs - cursor) * 10) / 10;
    cursor = interval.endMs;
  }
  assert.equal(cursor, endMs);
  for (const [phase, ms] of Object.entries(phaseMs)) assert.equal(totals[phase] ?? 0, ms);
  assert.equal(Math.round(Object.values(cyclePhaseMs).reduce((a, b) => a + b, 0) * 10) / 10, cycleElapsedMs);
}

test("provider-independent cycle partitions submission, serial and parallel tools, compaction and unmeasured gaps", () => {
  const { timing, records, at } = fixture();
  timing.agentStart();
  timing.submitted(1010); // future stamp cannot lengthen the turn
  timing.submitted(988.5);
  at(1); timing.compactionStart(); // before any provider hook
  at(3); timing.compactionEnd();
  at(5); timing.request();
  at(11); timing.headers();
  at(13); timing.update({ type: "text_delta", delta: privateText });
  at(14); timing.messageEnd({ role: "assistant", stopReason: "toolUse" });
  at(16); timing.toolStart({ toolCallId: "a" });
  at(17); timing.toolStart({ toolCallId: "b" });
  at(23); timing.toolEnd({ toolCallId: "a" });
  at(27); timing.toolEnd({ toolCallId: "b" });
  at(30); timing.toolStart({ toolCallId: "c" });
  at(33); timing.toolEnd({ toolCallId: "c" });
  at(36); timing.turnEnd({ message: {}, toolResults: [] });
  at(38); timing.compactionStart();
  at(43); timing.compactionEnd();
  at(44); timing.compactionStart();
  at(50); timing.compactionEnd();
  at(52); timing.request();
  timing.submitted(0); // immutable cycle origin once published
  at(60); timing.update({ type: "text_delta", delta: privateText });
  at(61); timing.update({ type: "text_delta", delta: privateText });
  at(65); timing.messageEnd({ role: "assistant", stopReason: "stop" });
  at(68); timing.agentEnd();
  at(70); timing.finish("agent_settled");
  const [a, b] = records.map(row => row.clientTimeline);
  assertTimeline(a);
  assertTimeline(b);
  assert.equal(a.startMs, -11.5);
  assert.equal(a.endMs, b.startMs);
  assert.equal(b.endMs, 70);
  assert.equal(b.cycleElapsedMs, 81.5);
  assert.equal(b.cyclePhaseMs.submission, 11.5);
  assert.equal(b.cyclePhaseMs.compaction, 13);
  assert.equal(b.cyclePhaseMs.tools, 14);
  assert.equal(b.cyclePhaseMs.afterAgentEnd, 2);
  assert.equal(b.cyclePhaseMs.observedOutput, 1);
  assert.ok(b.cyclePhaseMs.unattributed > 0);
  const lines = toolCycleLines(timing.getReport()).join("\n");
  assert.match(lines, /Client timeline · 81.5 ms/);
  assert.match(lines, /Unattributed client time/);
  assert.doesNotMatch(JSON.stringify(records), /PRIVATE_/);
});

test("aligns retry durations and server evidence without counting server phases on the client clock", () => {
  const { timing, records, at } = fixture();
  timing.agentStart();
  const provider = {
    startedAt: 1009,
    preparation: { startedAt: 1001, readyAt: 1008, transformMs: 2, convertMs: 2, authMs: 2 },
    points: { conversionStart: 1, conversionEnd: 2, payloadHooksStart: 3, payloadHooksEnd: 4, sdkDispatch: 5,
      responseHookStart: 26, responseHookEnd: 27, firstChunk: 28, firstContent: 30, firstOutput: 30, lastOutput: 42,
      streamReadEnd: 45, responseAssemblyEnd: 47, terminal: 48 },
    attempts: [{ number: 1, startedMs: 6, failedMs: 5 }, { number: 2, startedMs: 15, headersMs: 10 }],
    phaseDurations: { prefillMs: 2.4, generationMs: 11, serverSetupMs: 4, restoreSubmitMs: 2, diskFetchMs: 3,
      lastTokenToUsageMs: 4, invalid: privateText, tokenizeMs: privateText, diskReadMs: -1 },
  };
  at(12); timing.request({ [symbol("provider")]: provider });
  at(35); timing.headers();
  at(40); timing.update({ type: "text_delta", delta: privateText });
  at(58); timing.messageEnd({ role: "assistant", stopReason: "stop", [symbol("provider")]: provider });
  at(60); timing.finish("agent_settled");
  const [record] = records;
  assertTimeline(record.clientTimeline);
  const phases = record.clientTimeline.phaseMs;
  assert.equal(phases.transform, 2);
  assert.equal(phases.convert, 2);
  assert.equal(phases.auth, 2);
  assert.equal(phases.httpAttempt, 15);
  assert.equal(phases.retryGap, 4);
  assert.equal(phases.outputFrames, 12);
  assert.equal(phases.streamTail, 3);
  assert.deepEqual(record.provider.serverPhases, { prefillMs: 2.4, generationMs: 11, serverSetupMs: 4,
    restoreSubmitMs: 2, diskFetchMs: 3, lastTokenToUsageMs: 4 });
  assert.match(toolCycleLines(timing.getReport()).join("\n"), /Server timings for this request \(may overlap\)/);
  assert.equal(record.clientTimeline.cycleElapsedMs, 60);
  assert.doesNotMatch(JSON.stringify(record), /PRIVATE_/);
});

test("counts tool spans past the detail cap, includes open intervals at shutdown and drops old state", () => {
  const { timing, records, at } = fixture();
  timing.agentStart(); timing.request();
  for (let i = 0; i < 68; i++) {
    at(1 + i * 2); timing.toolStart({ toolCallId: i });
    if (i < 67) { at(2 + i * 2); timing.toolEnd({ toolCallId: i }); }
  }
  at(140); timing.reset("session_switch");
  assertTimeline(records[0].clientTimeline);
  assert.equal(records[0].clientTimeline.phaseMs.tools, 72);
  assert.equal(records[0].omittedTools, 4);
  at(150); timing.agentStart();
  at(152); timing.compactionStart();
  at(155); timing.reset("shutdown");
  assertTimeline(records[1].clientTimeline);
  assert.deepEqual(records[1].clientTimeline.phaseMs, { unattributed: 2, compaction: 3 });
});

test("large sequential batches retain exact totals within the diagnostic record size limit", () => {
  const { timing, records, at } = fixture();
  timing.agentStart(); timing.request();
  for (let i = 0; i < 750; i++) {
    at(1 + i * 2); timing.toolStart({ toolCallId: i, toolName: "read_file" });
    at(2 + i * 2); timing.toolEnd({ toolCallId: i });
  }
  timing.finish("agent_settled");
  const [record] = records;
  const { intervals, omittedIntervals, phaseMs, cycleElapsedMs } = record.clientTimeline;
  assert.equal(phaseMs.tools, 750);
  assert.equal(phaseMs.unattributed, 750);
  assert.equal(cycleElapsedMs, 1500);
  assert.equal(intervals.length + omittedIntervals, 1500);
  assert.equal(intervals[0].startMs, 0);
  assert.equal(intervals.at(-1).endMs, 1500);
  assert.ok(Buffer.byteLength(JSON.stringify(record)) < 64 * 1024);
  assert.match(toolCycleLines(timing.getReport()).join("\n"), /phase totals include all intervals/);
});
