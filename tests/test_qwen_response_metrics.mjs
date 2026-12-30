import assert from "node:assert/strict";
import test from "node:test";
import installResponseMetrics from "../integrations/pi/qwen-response-metrics.mjs";

const reasoning = (thinking) => ({ type: "thinking", thinking });
const answer = (text) => ({ type: "text", text });
const assistant = (content, usage, stopReason) => ({ role: "assistant", provider: "qwen-r9700",
  api: "openai-completions", content, usage, stopReason });
const blockTokens = Symbol.for("qwen-r9700:generated-block-tokens:v1");
const userStop = Symbol.for("qwen-r9700:user-stop:v1");
const userStopWall = Symbol.for("qwen-r9700:user-stop-wall:v1");
const terminalOutput = Symbol.for("qwen-r9700:terminal-output-tokens:v1");
const providerTiming = Symbol.for("qwen-r9700:tool-cycle-provider:v1");
const promptStart = Symbol.for("qwen-r9700:prompt-start:v1");
const queryPrefill = Symbol.for("qwen-r9700:query-prefill:v1");
const toolPrefill = Symbol.for("qwen-r9700:tool-prefill:v1");
const epoch = (ms) => Date.UTC(2026, 0, 1) + ms;

function scopedToolPrefill(toolCallIds, toolCounts, sharedTokens = 0) {
  return {
    toolCallIds, sharedTokens, tokens: toolCounts.reduce((total, tokens) => total + tokens, sharedTokens),
    toolTokens: toolCallIds.map((toolCallId, index) => ({ toolCallId, tokens: toolCounts[index] })),
  };
}

function resolveToolPrefill(observation) {
  return { ...observation, batchSize: observation.toolCallIds.length };
}

function assertScopedTotal(total, expected) {
  const { prefillCountScope, ...metrics } = total;
  assert.deepEqual(metrics, expected);
  assert.notEqual(prefillCountScope, "turn", "scoped totals must not claim whole-request counts");
}

function fixture(sessionManager, appendEntry = () => {}) {
  const handlers = new Map();
  let now = 0;
  installResponseMetrics({ on: (type, handler) => handlers.set(type, handler), appendEntry },
    { now: () => now, wallNow: () => epoch(now) });
  function emit(type, at, event = {}) {
    now = at;
    return handlers.get(type)?.({ type, ...event }, { sessionManager });
  }
  return { emit, update: (at, type, contentIndex, message, delta, counts) => {
    emit("message_update", at, { message,
      assistantMessageEvent: { type, contentIndex, delta, partial: message, [blockTokens]: counts } });
    return message.qwenResponseMetrics;
  } };
}

test("reasoning closes at the first answer delta and the turn total spans tool continuations", () => {
  const { emit, update } = fixture();
  emit("agent_start", 100);
  emit("message_start", 100, { message: { role: "user" } });
  emit("message_start", 200, { message: assistant([]) });
  const first = assistant([reasoning("Checking"), { type: "toolCall", arguments: { query: "x" } }], { output: 12 }, "toolUse");
  update(220, "thinking_delta", 0, assistant([reasoning("Check")]), "Check");
  update(620, "thinking_delta", 0, assistant([reasoning("Checking")]), "ing");
  assert.deepEqual(update(700, "toolcall_start", 1, first), { blocks: [{ index: 0, elapsedMs: 400, tokens: 2 }] });
  const toolTurn = emit("message_end", 900, { message: first }).message.qwenResponseMetrics;
  assert.equal(toolTurn.total, undefined);

  emit("message_start", 2000, { message: assistant([]) });
  update(2300, "thinking_delta", 0, assistant([reasoning("Ready")]), "Ready");
  update(2800, "thinking_delta", 0, assistant([reasoning("Ready now")]), " now");
  const next = assistant([reasoning("Ready now"), answer("Done")]);
  assert.deepEqual(update(3200, "text_start", 1, next), { blocks: [{ index: 0, elapsedMs: 500, tokens: 3 }] });
  update(3200, "text_delta", 1, next, "Done");
  update(3500, "text_delta", 1, assistant([reasoning("Ready now"), answer("Done!")]), "!");
  const last = assistant([reasoning("Ready now"), answer("Done!")], { output: 19 }, "stop");
  const receipt = emit("message_end", 3700, { message: last }).message.qwenResponseMetrics;
  assert.deepEqual(receipt.blocks, [{ index: 0, elapsedMs: 500, tokens: 3 }, { index: 1, elapsedMs: 300, tokens: 2 }]);
  assert.deepEqual(receipt.total, { completedAt: epoch(3700), elapsedMs: 3600, tokens: 31, generationMs: 1680, generationEstimated: true, toolMs: 0, unattributedMs: 1920, unattributedEstimated: true });
});

test("completed backend boundaries update live block counts and persist exact metrics", () => {
  const { emit, update } = fixture();
  emit("agent_start", 100);
  emit("message_start", 200, { message: assistant([]) });
  update(300, "thinking_delta", 0, assistant([reasoning("Check")]), "Check");
  const mixed = assistant([reasoning("Check now"), answer("Done")], { output: 15 });
  update(400, "text_delta", 1, mixed, "Done");
  update(400, "thinking_delta", 0, mixed, " now");
  assert.deepEqual(mixed.qwenResponseMetrics.blocks.map(block => block.index), [0]);
  const live = update(410, "usage_update", undefined, mixed, undefined, { reasoning: 9 });
  assert.deepEqual(live.blocks.find(({ index }) => index === 0), { index: 0, elapsedMs: 100, tokens: 9, exact: true });
  const final = assistant(mixed.content, { output: 19 }, "stop");
  final.timestamp = epoch(200);
  update(500, "usage_update", undefined, final, undefined, { reasoning: 9, text: 5 });
  const saved = emit("message_end", 510, { message: final }).message;
  assert.deepEqual(JSON.parse(JSON.stringify(saved)).qwenResponseMetrics, {
    blocks: [{ index: 0, elapsedMs: 100, tokens: 9, exact: true }, { index: 1, elapsedMs: 0, tokens: 5, exact: true }],
    total: { completedAt: epoch(510), elapsedMs: 410, tokens: 19, generationMs: 200, generationEstimated: true, toolMs: 0, unattributedMs: 210, unattributedEstimated: true },
  });
});

test("an unlisted provider gets turn timing and accepts measured block counts", () => {
  const { emit, update } = fixture();
  const partial = { ...assistant([answer("Done")]), provider: "new-local-provider" };
  emit("agent_start", 100);
  emit("message_start", 200, { message: partial });
  update(300, "text_delta", 0, partial, "Do");
  update(550, "text_delta", 0, partial, "ne");
  update(600, "usage_update", undefined, partial, undefined, { text: 3, elapsedMs: { text: 180 } });
  const final = { ...partial, usage: { output: 4 }, stopReason: "stop" };
  assert.deepEqual(emit("message_end", 700, { message: final }).message.qwenResponseMetrics, {
    blocks: [{ index: 0, elapsedMs: 180, tokens: 3, exact: true }],
    total: { completedAt: epoch(700), elapsedMs: 600, tokens: 4, generationMs: 250, generationEstimated: true, toolMs: 0, unattributedMs: 350, unattributedEstimated: true },
  });
});

test("withdrawn exact counts fall back and additional deltas cannot inherit an older receipt", () => {
  const { emit, update } = fixture();
  emit("agent_start", 100);
  emit("message_start", 200, { message: assistant([]) });
  const partial = assistant([reasoning("Check")]);
  update(220, "thinking_delta", 0, partial, "Check");
  update(240, "usage_update", undefined, partial, undefined, { reasoning: 7 });
  assert.equal(partial.qwenResponseMetrics, undefined);
  update(250, "usage_update", undefined, partial, undefined, {});
  assert.equal(partial.qwenResponseMetrics, undefined);
  const larger = assistant([reasoning("Check again")], { output: 20 }, "stop");
  update(260, "usage_update", undefined, partial, undefined, { reasoning: 7 });
  update(270, "thinking_delta", 0, larger, " again");
  const saved = emit("message_end", 280, { message: larger }).message;
  assert.deepEqual(saved.qwenResponseMetrics.blocks, [{ index: 0, elapsedMs: 50, tokens: 3 }]);
});

test("missing usage leaves an estimated total and an aborted block does not report a completed turn", () => {
  const { emit, update } = fixture();
  emit("agent_start", 100);
  emit("message_start", 200, { message: assistant([]) });
  const partial = assistant([answer("Partial")]);
  update(300, "text_delta", 0, partial, "Partial");
  const stopped = emit("message_end", 500, { message: { ...partial, stopReason: "aborted" } });
  assert.equal(stopped?.message.qwenResponseMetrics?.total, undefined);

  emit("agent_end", 550);
  emit("agent_settled", 600);
  emit("agent_start", 700);
  emit("message_start", 700, { message: { role: "user" } });
  emit("message_start", 800, { message: assistant([]) });
  const estimated = assistant([answer("Finished")], undefined, "stop");
  update(900, "text_delta", 0, estimated, "Finished");
  assert.deepEqual(emit("message_end", 1000, { message: estimated }).message.qwenResponseMetrics.total,
    { completedAt: epoch(1000), elapsedMs: 300, tokens: 2, estimated: true, toolMs: 0, unattributedMs: 300 });
});

test("Escape saves the full elapsed turn and includes the reported tokens of the interrupted reply", () => {
  const entries = [];
  const { emit, update } = fixture(undefined, (...entry) => entries.push(entry));
  emit("agent_start", 100);
  emit("message_start", 200, { message: assistant([]) });
  const tool = assistant([{ type: "toolCall", id: "search", name: "search", arguments: {} }], { output: 12 }, "toolUse");
  Object.defineProperty(tool, terminalOutput, { value: 12 });
  emit("message_end", 500, { message: tool });
  emit("message_end", 800, { message: { role: "toolResult", toolCallId: "search", content: [answer("Found")] } });
  emit("message_start", 900, { message: assistant([]) });
  const partial = assistant([reasoning("Checking"), answer("I found")], { output: 15 }, "aborted");
  update(1100, "thinking_delta", 0, partial, "Checking");
  update(1200, "text_delta", 1, partial, "I found");
  // Simulate a wall-clock correction after Escape and before the message ends.
  const escapeWall = epoch(61_300);
  Object.defineProperties(partial, { [userStop]: { value: 1300 }, [userStopWall]: { value: escapeWall } });

  const saved = emit("message_end", 1500, { message: partial }).message;
  assert.equal(saved.content, partial.content);
  assert.deepEqual(JSON.parse(JSON.stringify(saved)).qwenResponseMetrics, {
    blocks: [{ index: 0, elapsedMs: 0, tokens: 2 }],
    total: { completedAt: escapeWall, elapsedMs: 1200, stopped: true, tokens: 27, generationMs: 100, generationEstimated: true, generationPartial: true, unattributedMs: 1100, unattributedEstimated: true },
  });
  emit("agent_end", 1600, { [userStop]: 1300 });
  assert.deepEqual(entries, []);
});

test("the stopped total prefers terminal usage and omits incomplete totals from earlier responses", () => {
  for (const verifiedPrior of [true, false]) {
    const { emit } = fixture();
    emit("agent_start", 100);
    emit("message_start", 200, { message: assistant([]) });
    const tool = assistant([{ type: "toolCall", id: "search", name: "search", arguments: {} }], { output: 12 }, "toolUse");
    if (verifiedPrior) Object.defineProperty(tool, terminalOutput, { value: 12 });
    emit("message_end", 300, { message: tool });
    emit("message_start", 400, { message: assistant([]) });
    const stopped = assistant([answer("Done")], { output: 19 }, "aborted");
    Object.defineProperties(stopped, { [userStop]: { value: 500 }, [terminalOutput]: { value: 20 } });

    const { total } = emit("message_end", 600, { message: stopped }).message.qwenResponseMetrics;
    assert.deepEqual(total, { completedAt: epoch(500), elapsedMs: 400, stopped: true, ...(verifiedPrior ? { tokens: 32 } : {}), toolMs: 0, unattributedMs: 400 });
  }
});

test("Escape retains the last measured count even if the aborted message loses usage", () => {
  const { emit, update } = fixture();
  emit("agent_start", 100);
  emit("message_start", 200, { message: assistant([]) });
  const partial = { ...assistant([reasoning("Still thinking")], { output: 18 }), provider: "qwen4-r9700" };
  update(300, "thinking_delta", 0, partial, "Still thinking");
  update(400, "usage_update", undefined, { ...partial, usage: { output: 21 } });
  const stopped = { ...partial, stopReason: "aborted", usage: { output: 0 }, [userStop]: 500 };

  const { total } = emit("message_end", 600, { message: stopped }).message.qwenResponseMetrics;
  assert.deepEqual(total, { completedAt: epoch(500), elapsedMs: 400, stopped: true, tokens: 21, generationMs: 100, generationEstimated: true, toolMs: 0, unattributedMs: 300, unattributedEstimated: true });
});

test("Escape shows elapsed time alone when a partial reply never reported output usage", () => {
  const { emit, update } = fixture();
  emit("agent_start", 100);
  emit("message_start", 200, { message: assistant([]) });
  const stopped = { ...assistant([reasoning("Still thinking")], { output: 0 }, "aborted"), [userStop]: 400 };
  update(300, "thinking_delta", 0, stopped, "Still thinking");

  const { total } = emit("message_end", 500, { message: stopped }).message.qwenResponseMetrics;
  assert.deepEqual(total, { completedAt: epoch(400), elapsedMs: 300, stopped: true, toolMs: 0, unattributedMs: 300 });
});

test("Escape during prefill saves elapsed time before any output", () => {
  const { emit } = fixture();
  emit("agent_start", 100);
  emit("message_start", 200, { message: assistant([]) });
  const stopped = assistant([], { output: 0 }, "aborted");
  Object.defineProperty(stopped, userStop, { value: 300 });

  const { total } = emit("message_end", 400, { message: stopped }).message.qwenResponseMetrics;
  assert.deepEqual(total, { completedAt: epoch(300), elapsedMs: 200, stopped: true, toolMs: 0, unattributedMs: 200 });
});

test("Escape during a tool persists one stopped entry when no assistant response was aborted", () => {
  const entries = [];
  const { emit } = fixture(undefined, (...entry) => entries.push(entry));
  emit("agent_start", 100);
  emit("message_start", 200, { message: assistant([]) });
  const tool = assistant([{ type: "toolCall", id: "search", name: "search", arguments: {} }], { output: 12 }, "toolUse");
  Object.defineProperty(tool, terminalOutput, { value: 12 });
  emit("message_end", 300, { message: tool });
  emit("message_end", 600, { message: { role: "toolResult", toolCallId: "search", content: [answer("Cancelled")] } });
  const escapeWall = epoch(20_500);
  emit("agent_end", 700, { [userStop]: 500, [userStopWall]: escapeWall });
  emit("agent_end", 750, { [userStop]: 500, [userStopWall]: escapeWall });

  assert.deepEqual(entries, [["qwen-turn-stopped", { completedAt: escapeWall, elapsedMs: 400, stopped: true, tokens: 12, unattributedMs: 400 }]]);
});

test("message and turn receipts keep the first exact current-query prefill count", () => {
  const branch = [];
  const prefill = Symbol.for("qwen-r9700:query-prefill:v1");
  const { emit, update } = fixture({ getBranch: () => branch }, (customType, data) => {
    branch.push({ type: "custom", customType, data });
  });
  const addUser = (id, at, active = true) => {
    const message = { role: "user", content: "Repeated message." };
    if (active) emit("message_start", at, { message });
    branch.push({ type: "message", id, message });
    return message;
  };
  const observe = (at, rows) => {
    const partial = assistant([]);
    Object.defineProperty(partial, prefill, { value: rows });
    update(at, "usage_update", undefined, partial);
    return partial;
  };
  const finish = (at) => emit("message_end", at,
    { message: assistant([answer("Done")], { output: 2731 }, "stop") }).message.qwenResponseMetrics.total;

  const earlier = addUser("earlier", 0, false);
  emit("agent_start", 100);
  const first = addUser("first", 100);
  emit("message_start", 200, { message: assistant([]) });
  const partial = observe(300, [{ message: earlier, tokens: 30 }, { message: first, tokens: 4 }]);
  update(320, "usage_update", undefined, partial);
  observe(330, [{ message: first, tokens: 1 }]);
  assertScopedTotal(finish(40_500), { completedAt: epoch(40_500), elapsedMs: 40_400, tokens: 2731, prefilledTokens: 4, toolMs: 0, unattributedMs: 40400 });

  const second = addUser("second", 41_000);
  const third = addUser("third", 41_100);
  emit("message_start", 41_200, { message: assistant([]) });
  observe(41_300, [{ message: second, tokens: 3 }, { message: third, tokens: 2 }]);
  assertScopedTotal(finish(42_100), { completedAt: epoch(42_100), elapsedMs: 1000, tokens: 2731, prefilledTokens: 2, toolMs: 0, unattributedMs: 1000 });

  const cached = addUser("cached", 43_000);
  emit("message_start", 43_100, { message: assistant([]) });
  observe(43_200, [{ message: cached, tokens: 0 }]);
  assertScopedTotal(finish(43_500), { completedAt: epoch(43_500), elapsedMs: 500, tokens: 2731, prefilledTokens: 0, toolMs: 0, unattributedMs: 500 });

  assert.deepEqual(branch.filter(({ type }) => type === "custom"), [
    { type: "custom", customType: "qwen-query-prefill-v1", data: { version: 1,
      queries: [{ entryId: "earlier", tokens: 30 }, { entryId: "first", tokens: 4 }] } },
    { type: "custom", customType: "qwen-query-prefill-v1", data: { version: 1,
      queries: [{ entryId: "second", tokens: 3 }, { entryId: "third", tokens: 2 }] } },
    { type: "custom", customType: "qwen-query-prefill-v1", data: { version: 1,
      queries: [{ entryId: "cached", tokens: 0 }] } },
  ]);
});

test("the initial request adds startup overhead to the active message's exact prefill receipt", () => {
  const older = { role: "user", content: "Earlier message." };
  const user = { role: "user", content: "Latest message.", [promptStart]: 1000 };
  const branch = [
    { type: "message", id: "older", message: older },
    { type: "message", id: "user", message: user },
  ];
  const { emit, update } = fixture({ getBranch: () => branch }, (customType, data) => {
    branch.push({ type: "custom", customType, data });
  });
  emit("message_start", 995, { message: older });
  emit("agent_start", 1003);
  emit("message_start", 1003, { message: user });
  const prefill = [{ message: older, tokens: 0 }, { message: user, tokens: 8, prefillMs: 88, prefillScope: "prompt" }];
  const timing = { startedAt: 1003, attempts: [{ number: 1, startedMs: 30 }], points: {}, phaseDurations: {} };
  const first = assistant([{ type: "toolCall", id: "lookup", name: "lookup", arguments: {} }], { output: 5 }, "toolUse");
  Object.defineProperty(first, queryPrefill, { value: prefill });
  Object.defineProperty(first, providerTiming, { value: timing });
  emit("message_start", 1040, { message: first });
  update(1320, "usage_update", undefined, first);
  assert.deepEqual(branch.at(-1).data.queries, [{ entryId: "older", tokens: 0 },
    { entryId: "user", tokens: 8, prefillMs: 88, prefillScope: "prompt" }]);

  Object.assign(timing.points, { firstOutput: 331, lastOutput: 360 });
  Object.assign(timing.phaseDurations, { prefillMs: 88, serverSetupMs: 129, admissionMs: 10, cacheRestoreMs: 50, generationMs: 29 });
  // An earlier extension can copy the final message without its stream symbols.
  emit("message_end", 1376, { message: { ...first } });
  const staged = branch.at(-1).data.queries;
  assert.deepEqual(staged, [{ entryId: "user", tokens: 8, prefillMs: 88, prefillScope: "prompt", overheadMs: 196 }]);

  emit("tool_execution_start", 1380, { toolCallId: "lookup" });
  emit("tool_execution_end", 1900, { toolCallId: "lookup" });
  emit("message_end", 1910, { message: { role: "toolResult", toolCallId: "lookup", content: [] } });
  const continuation = assistant([answer("Done")], { output: 12 }, "stop");
  continuation[providerTiming] = { startedAt: 1910, attempts: [{ number: 1, startedMs: 30 }],
    points: { firstOutput: 120, lastOutput: 190 }, phaseDurations: { prefillMs: 50, generationMs: 70 } };
  emit("message_start", 1910, { message: continuation });
  emit("message_end", 2110, { message: continuation });
  assert.deepEqual(branch.filter(entry => entry.type === "custom").map(entry => entry.data.queries), [
    [{ entryId: "older", tokens: 0 }, { entryId: "user", tokens: 8, prefillMs: 88, prefillScope: "prompt" }], staged,
  ]);
});

test("turn totals count each verified tool batch once across a retry and preserve zero counts", () => {
  const { emit } = fixture({ getToolPrefillReceipt: resolveToolPrefill });
  const call = (id) => ({ type: "toolCall", id, name: "fetch", arguments: {} });
  const result = (toolCallId) => ({ role: "toolResult", toolCallId,
    content: [{ type: "text", text: "A result" }] });
  const withPrefill = (message, ids, counts) => Object.defineProperty(message,
    toolPrefill, { value: scopedToolPrefill(ids, counts) });
  const finish = (at, message) => emit("message_end", at, { message });
  emit("agent_start", 100);
  const user = { role: "user", content: "Fetch the fixture." };
  emit("message_start", 100, { message: user });
  emit("message_start", 200, { message: assistant([]) });
  const first = assistant([call("first"), call("second")], { output: 5 }, "toolUse");
  first[queryPrefill] = [{ message: user, tokens: 7 }];
  finish(400, first);
  finish(500, result("first"));
  finish(600, result("second"));
  finish(700, withPrefill(assistant([], { output: 0 }, "error"), ["first", "second"], [40, 60]));
  finish(800, withPrefill(assistant([call("third")], { output: 10 }, "toolUse"), ["first", "second"], [40, 60]));
  finish(900, result("third"));
  finish(1000, withPrefill(assistant([call("fourth")], { output: 15 }, "toolUse"), ["third"], [120]));
  finish(1100, result("fourth"));
  const last = withPrefill(assistant([answer("Done")], { output: 20 }, "stop"), ["fourth"], [2]);
  const { total } = finish(1200, last).message.qwenResponseMetrics;
  assertScopedTotal(total, { completedAt: epoch(1200), elapsedMs: 1100, tokens: 50, prefilledTokens: 229, unattributedMs: 1100 });

  emit("agent_start", 1300);
  const cachedUser = { role: "user", content: "Fetch the same result." };
  emit("message_start", 1300, { message: cachedUser });
  emit("message_start", 1400, { message: assistant([]) });
  const cachedCall = assistant([call("cached")], { output: 2 }, "toolUse");
  cachedCall[queryPrefill] = [{ message: cachedUser, tokens: 0 }];
  finish(1500, cachedCall);
  finish(1600, result("cached"));
  const cached = finish(1700, withPrefill(assistant([answer("Done")], { output: 2 }, "stop"), ["cached"], [0]));
  assertScopedTotal(cached.message.qwenResponseMetrics.total, { completedAt: epoch(1700), elapsedMs: 400, tokens: 4, prefilledTokens: 0, unattributedMs: 400 });
});

test("a queued message counts verified tool results sent in the same request", () => {
  for (const verified of [true, false]) {
    const { emit, update } = fixture({ getToolPrefillReceipt: resolveToolPrefill });
    emit("agent_start", 100);
    emit("message_start", 100, { message: { role: "user", content: "Look up the fixture." } });
    const first = assistant([{ type: "toolCall", id: "lookup", name: "lookup", arguments: {} }],
      { output: 8 }, "toolUse");
    emit("message_start", 200, { message: first });
    emit("message_end", 300, { message: first });
    emit("tool_execution_start", 310, { toolCallId: "lookup" });
    emit("tool_execution_end", 790, { toolCallId: "lookup" });
    emit("message_end", 800, { message: { role: "toolResult", toolCallId: "lookup",
      content: [answer("Fixture response text")] } });

    const message = { role: "user", content: "Summarize the result." };
    emit("message_start", 810, { message });
    const final = assistant([answer("Done")], { output: 4 }, "stop");
    final[queryPrefill] = [{ message, tokens: 12 }];
    final[providerTiming] = { phaseDurations: { prefillMs: 409 } };
    if (verified) {
      final[toolPrefill] = { ...scopedToolPrefill(["lookup"], [300], 2), trailingUserMessages: 1 };
    }
    emit("message_start", 820, { message: final });
    update(1250, "usage_update", undefined, final);
    const { total } = emit("message_end", 1500, { message: final }).message.qwenResponseMetrics;
    assert.equal(total.prefilledTokens, verified ? 314 : 12);
    assert.equal(total.prefillMs, 409);
    assert.equal(total.prefillEstimated, undefined);
    assert.equal(total.toolMs, 0, "tool execution finished before the queued turn started");
  }
});

test("completed and stopped turns exclude replayed tokens and preserve full prefill and tool time", () => {
  for (const stopped of [false, true]) {
    const { emit, update } = fixture({ getToolPrefillReceipt: resolveToolPrefill });
    const ids = ["a", "b", "c"];
    emit("agent_start", 100);
    const user = { role: "user", content: "Read the lookup results." };
    const earlier = { ...user };
    emit("message_start", 100, { message: user });
    const first = assistant(ids.map(id => ({ type: "toolCall", id, name: "lookup", arguments: {} })),
      { input: 300, cacheRead: 500, cacheWrite: 2, output: 20 }, "toolUse");
    first.responseId = "first";
    first[queryPrefill] = [{ message: earlier, tokens: 3, prefillMs: 16 }, { message: user, tokens: 8, prefillMs: 16 }];
    first[terminalOutput] = 20;
    first[providerTiming] = { phaseDurations: { generationMs: 80, generationEstimated: true } };
    emit("message_start", 130, { message: first });
    update(430, "usage_update", undefined, first);
    first[providerTiming].phaseDurations = { generationMs: 70 };
    emit("message_end", 500, { message: first });
    emit("message_end", 510, { message: { ...first } });
    emit("tool_execution_start", 550, { toolCallId: "a" });
    emit("tool_execution_start", 650, { toolCallId: "b" });
    emit("tool_execution_end", 900, { toolCallId: "a" });
    emit("tool_execution_end", 1000, { toolCallId: "b" });
    emit("tool_execution_start", 1100, { toolCallId: "c" });
    emit("tool_execution_end", 1200, { toolCallId: "c" });
    const batch = ids.map(toolCallId => emit("message_end", 1220, {
      message: { role: "toolResult", toolCallId, content: [] },
    })?.message.qwenToolBatchExecutionMs);
    assert.deepEqual(batch, [undefined, undefined, 550]);

    const partial = assistant([answer("Done")], { input: 175, cacheRead: 700, cacheWrite: 0, output: 12 });
    emit("message_start", 1300, { message: partial });
    partial[toolPrefill] = { ...scopedToolPrefill(ids, [12, 11, 17], 4), prefillMs: 31 };
    partial[providerTiming] = { phaseDurations: { generationMs: 55 } };
    update(1480, "usage_update", undefined, partial);
    update(1490, "usage_update", undefined, partial);
    // The final object can lose the provider's non-JSON receipts on abort.
    const final = assistant(partial.content, partial.usage, stopped ? "aborted" : "stop");
    if (stopped) final[userStop] = 1500;
    const { total } = emit("message_end", 1520, { message: final }).message.qwenResponseMetrics;
    assertScopedTotal(JSON.parse(JSON.stringify(total)), {
      completedAt: epoch(stopped ? 1500 : 1520), elapsedMs: stopped ? 1400 : 1420, ...(stopped ? { stopped: true } : {}),
      tokens: 32, prefilledTokens: 52, generationMs: 125, prefillMs: 47, toolMs: 550, unattributedMs: stopped ? 678 : 698,
    });
  }
});

test("batch writing time uses sampled durations or a measured stream estimate", () => {
  for (const mode of ["sampled", "streamed", "buffered"]) {
    const { emit, update } = fixture();
    const ids = ["a", "b"];
    const calls = ids.map(id => ({ type: "toolCall", id, name: "lookup", arguments: { id } }));
    const message = assistant(calls, { output: 100 }, "toolUse");
    emit("agent_start", 100);
    emit("message_start", 200, { message });
    update(250, "toolcall_start", 0, message);
    update(400, "toolcall_delta", 0, message, "{}");
    update(410, "toolcall_end", 0, message);
    update(450, "toolcall_start", 1, message);
    update(mode === "buffered" ? 450 : 600, "toolcall_delta", 1, message, "{}");
    update(610, "toolcall_end", 1, message);
    if (mode === "sampled") update(620, "usage_update", undefined, message, undefined, {
      tools: [{ id: "a", tokens: 20, elapsedMs: 90 }, { id: "b", tokens: 30, elapsedMs: 110 }],
    });
    const metrics = emit("message_end", 650, { message }).message.qwenResponseMetrics;
    assert.equal(metrics.toolWritingMs, { sampled: 200, streamed: 300, buffered: undefined }[mode]);
    assert.equal(metrics.toolWritingEstimated, mode === "streamed" ? true : undefined);
  }
});

test("Escape clips overlapping tool intervals at the stop even when cleanup finishes later", () => {
  for (const cleanup of [false, true]) {
    const entries = [];
    const { emit } = fixture(undefined, (...entry) => entries.push(entry));
    emit("agent_start", 100);
    const assistantMessage = assistant([], { output: 8 }, "toolUse");
    assistantMessage[terminalOutput] = 8;
    assistantMessage[providerTiming] = { phaseDurations: { generationMs: 50, prefillMs: 25 } };
    emit("message_start", 200, { message: assistantMessage });
    emit("message_end", 300, { message: assistantMessage });
    emit("tool_execution_start", 400, { toolCallId: "a" });
    emit("tool_execution_start", 450, { toolCallId: "b" });
    emit("tool_execution_end", 550, { toolCallId: "b" });
    if (cleanup) emit("tool_execution_end", 900, { toolCallId: "a" });
    emit("agent_end", 1000, { [userStop]: 600 });
    assert.deepEqual(entries, [["qwen-turn-stopped", {
      completedAt: epoch(600), elapsedMs: 500, stopped: true, tokens: 8, prefillMs: 25, generationMs: 50, toolMs: 200, unattributedMs: 225,
    }]]);
  }
});

test("a missing request marks measured phases partial and an unmatched tool end has no duration", () => {
  const { emit } = fixture();
  emit("agent_start", 100);
  const prior = assistant([], { output: 2 }, "toolUse");
  emit("message_start", 120, { message: prior });
  emit("message_end", 200, { message: prior });
  emit("tool_execution_end", 240, { toolCallId: "missing" });
  const final = assistant([answer("Done")], { output: 5 }, "stop");
  final[providerTiming] = { phaseDurations: { generationMs: 24, prefillMs: 11 } };
  emit("message_start", 270, { message: final });
  assert.deepEqual(emit("message_end", 350, { message: final }).message.qwenResponseMetrics.total,
    { completedAt: epoch(350), elapsedMs: 250, tokens: 7, prefillMs: 11, prefillPartial: true, generationMs: 24, generationPartial: true, unattributedMs: 215 });
});

test("Escape without a final timing preserves the known durations from earlier continuations", () => {
  const { emit } = fixture();
  emit("agent_start", 100);
  for (let i = 0; i < 3; i++) {
    const message = assistant([], { output: 4 }, "toolUse");
    message[terminalOutput] = 4;
    message[providerTiming] = { phaseDurations: { prefillMs: 4, generationMs: 12 } };
    emit("message_start", 120 + 50 * i, { message });
    emit("message_end", 140 + 50 * i, { message });
  }
  const cancelled = assistant([], undefined, "aborted");
  cancelled[userStop] = 300;
  emit("message_start", 275, { message: cancelled });
  const { total } = emit("message_end", 330, { message: cancelled }).message.qwenResponseMetrics;
  assert.deepEqual(total, { completedAt: epoch(300), elapsedMs: 200, stopped: true, toolMs: 0,
    prefillMs: 12, prefillPartial: true, generationMs: 36, generationPartial: true, unattributedMs: 152 });
});

test("the completed receipt reconciles submission, compaction, backend phases and continuation overhead", () => {
  const { emit } = fixture();
  emit("session_before_compact", 50);
  emit("session_compact", 90);
  emit("agent_start", 100);
  emit("message_start", 105, { message: { role: "user", [Symbol.for("qwen-r9700:prompt-start:v1")]: 40 } });
  const first = assistant([], { output: 3 }, "toolUse");
  first[providerTiming] = {
    startedAt: 125, preparation: { startedAt: 120 }, attempts: [{ number: 1, startedMs: 5 }],
    points: { firstOutput: 95, lastOutput: 145 },
    phaseDurations: { prefillMs: 30, generationMs: 45, preemptionMs: 5, serverSetupMs: 10, admissionMs: 12, cacheRestoreMs: 20 },
  };
  emit("message_end", 275, { message: first });
  emit("tool_execution_start", 280, { toolCallId: "work" });
  emit("tool_execution_end", 400, { toolCallId: "work" });
  emit("session_before_compact", 402);
  emit("session_compact", 417);
  const last = assistant([answer("Done")], { output: 5 }, "stop");
  last[providerTiming] = {
    startedAt: 425, preparation: { startedAt: 420 }, attempts: [{ number: 1, startedMs: 5 }],
    points: { firstOutput: 75, lastOutput: 120 },
    phaseDurations: { prefillMs: 25, generationMs: 45 },
  };
  const { total } = emit("message_end", 550, { message: last }).message.qwenResponseMetrics;
  assert.deepEqual(total, {
    completedAt: epoch(550), elapsedMs: 510, tokens: 8, generationMs: 90, prefillMs: 55, toolMs: 120, submissionMs: 20,
    compactionMs: 55, clientSetupMs: 20, serverSetupMs: 10, admissionMs: 12, cacheRestoreMs: 20,
    requestOverheadMs: 63, requestOverheadEstimated: true, preemptionMs: 5, responseTailMs: 10, unattributedMs: 30,
    responseTailEstimated: true,
  });
});

test("stopping an open request without a prefill receipt leaves the wait unattributed", () => {
  const { emit } = fixture();
  emit("agent_start", 100);
  const aborted = assistant([], undefined, "aborted");
  aborted[userStop] = 220;
  aborted[providerTiming] = {
    startedAt: 120, preparation: { startedAt: 110 }, attempts: [{ number: 1, startedMs: 5 }], points: {},
  };
  const { total } = emit("message_end", 300, { message: aborted }).message.qwenResponseMetrics;
  assert.deepEqual(total, {
    completedAt: epoch(220), elapsedMs: 120, stopped: true, toolMs: 0, clientSetupMs: 15, unattributedMs: 105,
  });
});

test("tool call generation keeps separate timing spans across a batch", () => {
  const first = { type: "toolCall", id: "first", name: "find_files", arguments: { pattern: "one" } };
  const second = { type: "toolCall", id: "second", name: "archive_search", arguments: { query: "two" } };
  const a = ['{ "pattern":', ' "one" }'];
  const b = '{"query":"two"}';
  const expected = [
    { id: "first", elapsedMs: 700 },
    { id: "second", elapsedMs: 50 },
  ];

  for (const stopReason of ["toolUse", "length", "aborted", "error"]) {
    const { emit, update } = fixture();
    emit("agent_start", 100);
    emit("message_start", 200, { message: assistant([]) });
    const partial = assistant([first, second]);
    update(300, "toolcall_start", 0, partial);
    update(400, "toolcall_delta", 0, partial, a[0]);
    update(500, "toolcall_start", 1, partial);
    update(550, "toolcall_delta", 1, partial, b);
    assert.equal(partial.qwenResponseMetrics, undefined);
    update(1000, "toolcall_delta", 0, partial, a[1]);
    assert.deepEqual(update(1250, "toolcall_end", 0, partial).toolCalls, expected.slice(0, 1));
    assert.deepEqual(update(1600, "toolcall_end", 1, partial).toolCalls, expected);

    const final = { ...partial, content: [{ ...first, id: "normalized-first" }, second], usage: { output: 34 }, stopReason };
    const receipt = emit("message_end", 1700, { message: final }).message.qwenResponseMetrics;
    assert.deepEqual(receipt?.toolCalls, stopReason === "toolUse"
      ? [{ ...expected[0], id: "normalized-first" }, expected[1]] : undefined, stopReason);
  }
});

test("sampled tool counts appear on receipt and can be withdrawn", () => {
  const { emit, update } = fixture();
  const call = { type: "toolCall", id: "call", name: "lookup", arguments: { query: "test" } };
  const message = assistant([call], { output: 21 }, "toolUse");
  emit("message_start", 100, { message });
  update(150, "toolcall_start", 0, message);
  update(350, "toolcall_delta", 0, message, '{"query":"test"}');
  const original = update(400, "toolcall_end", 0, message).toolCalls[0];
  assert.deepEqual(original, { id: "call", elapsedMs: 200 });
  const counted = update(420, "usage_update", undefined, message, undefined, { tools: [{ id: "call", tokens: 19 }] });
  assert.deepEqual(counted.toolCalls, [{ id: "call", elapsedMs: 200, tokens: 19, exact: true }]);
  const withdrawn = update(430, "usage_update", undefined, message, undefined, {});
  assert.deepEqual(withdrawn.toolCalls, [original]);
  update(440, "usage_update", undefined, message, undefined, { tools: [{ id: "call", tokens: 20, elapsedMs: 310 }] });
  const saved = emit("message_end", 450, { message }).message.qwenResponseMetrics;
  assert.deepEqual(saved.toolCalls, [{ id: "call", elapsedMs: 310, tokens: 20, exact: true }]);
});

test("whole-prompt usage and incomplete attribution cannot supply an exact turn prefill count", () => {
  const scenarios = [
    { name: "whole usage only" },
    { name: "scoped tools without a current user count", toolObservation: scopedToolPrefill(["call"], [5]) },
    { name: "current user with legacy tool usage", queryTokens: 7, toolObservation: { toolCallIds: ["call"], tokens: 30 } },
  ];
  for (const { name, queryTokens, toolObservation } of scenarios) {
    const { emit } = fixture({ getToolPrefillReceipt: resolveToolPrefill });
    emit("agent_start", 100);
    const user = { role: "user", content: "Fixture" };
    emit("message_start", 100, { message: user });
    const first = assistant([{ type: "toolCall", id: "call", name: "read_file", arguments: {} }],
      { input: 200, cacheRead: 2000, cacheWrite: 5, output: 12 }, "toolUse");
    if (queryTokens !== undefined) first[queryPrefill] = [{ message: user, tokens: queryTokens }];
    first[providerTiming] = { phaseDurations: { prefillMs: 16 } };
    emit("message_start", 200, { message: first });
    emit("message_end", 300, { message: first });
    emit("tool_execution_start", 310, { toolCallId: "call" });
    emit("tool_execution_end", 400, { toolCallId: "call" });
    emit("message_end", 410, { message: { role: "toolResult", toolCallId: "call", content: [answer("small")] } });
    const last = assistant([answer("Done")], { input: 30, cacheRead: 2200, cacheWrite: 0, output: 6 }, "stop");
    if (toolObservation) last[toolPrefill] = toolObservation;
    last[providerTiming] = { phaseDurations: { prefillMs: 11 } };
    emit("message_start", 420, { message: last });
    const { total } = emit("message_end", 550, { message: last }).message.qwenResponseMetrics;
    assert.ok(total.prefilledTokens === undefined || total.prefillEstimated, name);
    assert.equal(total.prefillMs, 27, name);
    assert.equal(total.tokens, 18, name);
  }
});

test("limits and provider failures publish terminal receipts when the turn settles", () => {
  for (const terminalReason of ["length", "error"]) {
    const entries = [];
    const { emit } = fixture(undefined, (...entry) => entries.push(entry));
    emit("agent_start", 100);
    const last = assistant([answer("Partial")], { output: 8 }, terminalReason);
    emit("message_start", 300, { message: last });
    emit("message_end", 500, { message: last });
    assert.equal(entries.length, 0);
    emit("agent_settled", 550);
    assert.equal(entries.length, 1);
    assert.equal(entries[0][0], "qwen-turn-terminal");
    assert.equal(entries[0][1].terminalReason, terminalReason);
    assert.equal(entries[0][1].tokens, 8);
  }
});
