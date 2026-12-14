import test from "node:test";
import assert from "node:assert/strict";
import { createTransportDiagnostics, transportCauses, transportDiagnosticLines } from "../integrations/pi/qwen-transport-diagnostics.mjs";
import { readRequestTiming, readResponsePhaseDurations } from "../integrations/pi/qwen-response-receipts.mjs";
import { createToolCycleTiming, toolCycleLines } from "../integrations/pi/qwen-tool-cycle-timing.mjs";

test("response timings exclude queue and stream teardown and prefer the matching native sample", () => {
  let clock = 0;
  const provider = createTransportDiagnostics({ now: () => clock });
  const output = { responseId: "response" };
  provider.instrumentProvider(output, { messages: [] });
  const send = (at, frame) => {
    clock = at;
    provider.chunk(frame.choices[0], output, { id: output.responseId, ...frame });
  };
  send(800, { choices: [{ index: 0, delta: { role: "assistant" } }] });
  send(820, { choices: [], usage: { completion_tokens: 2 } });
  send(847, { choices: [{ index: 0, delta: { tool_calls: [{}] } }] });
  send(892, { choices: [], usage: { completion_tokens: 10 } });
  send(1000, { choices: [], usage: { completion_tokens: 10 } });
  send(1100, { choices: [{ index: 0, finish_reason: "tool_calls" }] });
  const timings = { prompt_n: 4, cache_n: 12, prompt_ms: 100, predicted_n: 11, predicted_ms: 80, preempted_ms: 10 };
  send(1150, { choices: [], timings: { ...timings, prompt_ms: -1, preempted_ms: 85 } });
  send(1160, { id: "other", choices: [], timings });
  send(1170, { choices: [{ index: 1 }], timings });
  send(1180, { choices: [], timings, usage: { completion_tokens: 10, prompt_tokens: 20 } });
  assert.deepEqual(readResponsePhaseDurations(output), { generationMs: 72, generationEstimated: true });
  send(1400, { choices: [], usage: { prompt_tokens: 16, completion_tokens: 11 }, timings });
  assert.deepEqual(readResponsePhaseDurations(output), { generationMs: 70, prefillMs: 100 });
  assert.equal(JSON.stringify(output), '{"responseId":"response"}');
});

test("one generated token can have an exact zero decode interval", () => {
  const provider = createTransportDiagnostics();
  const output = { responseId: "single" };
  provider.instrumentProvider(output, { messages: [] });
  const choice = { index: 0, finish_reason: "stop" };
  provider.chunk(choice, output, { id: "single", choices: [choice],
    timings: { prompt_n: 1, cache_n: 0, prompt_ms: 37.4, predicted_n: 1, predicted_ms: 0 } });
  assert.deepEqual(readResponsePhaseDurations(output), { generationMs: 0, prefillMs: 37.4 });
});

test("request timing reports nested disk I/O separately and rejects impossible phase boundaries", () => {
  const provider = createTransportDiagnostics();
  const output = { responseId: "native" };
  provider.instrumentProvider(output, { messages: [] });
  const write = (receipt, id = "native") => provider.chunk(undefined, output,
    { id, choices: [], usage: { qwen_request_timing: receipt } });
  const receipt = {
    version: 1, body_to_sink_ms: 80, sink_to_admit_ms: 660, admit_to_prompt_ready_ms: 50,
    sink_to_first_token_ms: 713, disk_wait_ms: 620, disk_fetch_ms: 610, template_render_ms: 10, tokenize_ms: 50,
    gpu_image_encode_ms: 31, gpu_image_encoded_items: 1, gpu_image_cache_hit_items: 2,
  };
  write(receipt, "different request");
  write({ ...receipt, sink_to_first_token_ms: 500 });
  assert.deepEqual(readRequestTiming(output).phases, {});
  write(receipt);
  assert.deepEqual(readRequestTiming(output).phases, {
    prefillMs: 50, serverSetupMs: 80, admissionMs: 40, cacheRestoreMs: 620,
    diskFetchMs: 610, templateRenderMs: 10, tokenizeMs: 50,
    gpuImageEncodeMs: 31, gpuImageEncodedItems: 1, gpuImageCacheHitItems: 2,
  });
});

test("generated history diagnostics report only allowlisted decisions and valid counts for the same response", () => {
  const records = [];
  const recorder = { record: (record) => records.push(record), path: "timing.jsonl",
    health: () => ({ written: records.length, pending: 0, dropped: 0, errors: 0 }) };
  const timing = createToolCycleTiming({ now: () => 0, recorder });
  const responseTimings = { version: 1, body_to_sink_ms: 3, sink_to_admit_ms: 2,
    admit_to_prompt_ready_ms: 4, sink_to_first_token_ms: 6 };
  const run = (receipt, id = "actual-response") => {
    const provider = createTransportDiagnostics({ now: () => 0 });
    const output = { role: "assistant", stopReason: "stop", responseId: "actual-response" };
    provider.instrumentProvider(output, { messages: [] });
    provider.chunk(undefined, output, { id, choices: [], usage: { qwen_request_timing: { ...responseTimings, ...receipt } } });
    timing.request();
    timing.messageEnd(output);
    timing.finish("agent_settled");
    return { output, phases: records.at(-1).provider.serverPhases, lines: toolCycleLines(timing.getReport()).join("\n") };
  };
  const accepted = { generated_history: "sampled_prefix_preserved", generated_history_tokens: 1234,
    generated_history_raw: "PRIVATE_HISTORY" };
  const { output, phases, lines } = run(accepted);
  assert.equal(phases.generatedHistory, "sampled_prefix_preserved");
  assert.equal(phases.generatedHistoryTokens, 1234);
  assert.match(lines, /Generated history · sampled prefix preserved · 1,234 tokens/);
  assert.doesNotMatch(JSON.stringify(output), /generated_history|sampled_prefix_preserved/);
  assert.doesNotMatch(JSON.stringify(records) + lines, /PRIVATE_HISTORY/);

  for (const invalid of ["PRIVATE_HISTORY", "constructor", ["sampled_prefix_preserved"]]) {
    const result = run({ ...accepted, generated_history: invalid });
    assert.equal(result.phases.generatedHistory, undefined);
    assert.equal(result.phases.generatedHistoryTokens, undefined);
    assert.doesNotMatch(result.lines, /Generated history|PRIVATE_HISTORY/);
  }
  for (const invalid of [-1, 0.5, "1234", Number.MAX_SAFE_INTEGER + 1]) {
    const result = run({ ...accepted, generated_history_tokens: invalid });
    assert.equal(result.phases.generatedHistory, "sampled_prefix_preserved");
    assert.equal(result.phases.generatedHistoryTokens, undefined);
    assert.match(result.lines, /Generated history · sampled prefix preserved\n/);
  }
  assert.equal(run({ generated_history: "no_completed_history", generated_history_tokens: 0 }).phases.generatedHistoryTokens, 0);
  assert.doesNotMatch(run(accepted, "different-response").lines, /Generated history/);
  assert.doesNotMatch(run({ ...accepted, version: 2 }).lines, /Generated history/);
});

test("whole-prompt time survives when only the unattributed prefix was prefilled", () => {
  const query = { role: "user", content: "question" };
  const tool = { role: "tool", tool_call_id: "call" };
  for (const messages of [[query], [tool]]) {
    const capture = createTransportDiagnostics();
    const output = { responseId: "prefix" };
    capture.instrumentProvider(output, { messages });
    capture.bindPayload({ messages });
    const usage = { prompt_tokens: 18, prompt_tokens_details: { cached_tokens: 10 } };
    if (messages[0] === query) {
      capture.trackQueryPrefill({ messages });
      usage.qwen_query_prefill = { messages: [{ message_index: 0, tokens: 0 }], prefill_ms: 6 };
      capture.observeQueryPrefill(output, { id: "prefix", choices: [], usage });
    } else {
      capture.trackToolPrefill({ messages });
      usage.qwen_tool_prefill = { prefix_tokens: 8, total_tokens: 8, shared_tokens: 0,
        tools: [{ tool_call_id: "call", tokens: 0 }], prefill_ms: 6 };
      capture.observeToolPrefill(output, { id: "prefix", choices: [], usage });
    }
    assert.deepEqual(readResponsePhaseDurations(output), { prefillMs: 6 });
  }
});

test("query prefill receipts bind to the submitted users after payload hooks", () => {
  const key = Symbol.for("qwen-r9700:query-prefill:v1");
  const capture = createTransportDiagnostics();
  const output = { responseId: "response-one" };
  const older = { role: "user", content: "earlier question" };
  const first = { role: "user", content: "same question" };
  const second = { role: "user", content: [{ type: "text", text: "same question" }] };
  const rewritten = { role: "user", content: "modified by a hook" };
  const answer = { role: "assistant", content: "previous answer" };
  const wire = [older, answer, first, second, rewritten].map(message => structuredClone(message));
  capture.instrumentProvider(output, { messages: [older, answer, first, second, rewritten] });
  capture.bindPayload({ messages: wire });
  wire[4].content = "replacement";
  capture.trackQueryPrefill({ messages: [{ role: "system", content: "system" }, ...wire] });
  const rows = [{ message_index: 3, tokens: 0 }, { message_index: 4, tokens: 9 }, { message_index: 5, tokens: 3 }];
  const frame = (messages, extra = {}) => ({ id: output.responseId,
    choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
    usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 80 }, qwen_query_prefill: { messages, prefill_ms: 145.5 } },
    ...extra });
  for (const invalid of [
    frame(rows, { id: "wrong-response" }),
    frame(rows, { choices: [{ index: 0, delta: { content: "text" } }] }),
    frame([{ message_index: 1, tokens: 1 }]),
    frame([{ message_index: 6, tokens: 1 }]),
    frame([rows[0], rows[0]]),
    frame([{ message_index: 4, tokens: 21 }]),
    frame([rows[0], { message_index: 4, tokens: -1 }]),
    frame([rows[0], { message_index: 4, tokens: 1.5 }]),
    frame(rows, { usage: { ...frame(rows).usage, prompt_tokens_details: undefined } }),
  ]) {
    capture.observeQueryPrefill(output, invalid);
    assert.equal(output[key], undefined);
  }
  capture.observeQueryPrefill(output, frame(rows));
  assert.deepEqual(output[key].map(receipt => receipt.tokens), [0, 9]);
  assert.equal(output[key][0].message, first);
  assert.equal(output[key][1].message, second);
  assert.equal(output[key][0].prefillMs, undefined);
  assert.equal(output[key][1].prefillMs, 145.5);
  assert.equal(output[key][1].prefillScope, "prompt");
  assert.deepEqual(readResponsePhaseDurations(output), { prefillMs: 145.5 });
  capture.observeQueryPrefill(output, frame([{ message_index: 4, tokens: 1 }], { choices: [] }));
  assert.deepEqual(output[key].map(receipt => receipt.tokens), [0, 9]);
  assert.doesNotMatch(JSON.stringify(output), /question|query.prefill/);
});

test("large tool argument previews are bounded independently for each tool", () => {
  const capture = createTransportDiagnostics();
  const first = { partialArgs: "a".repeat(2049) };
  const second = { partialArgs: first.partialArgs };
  assert.equal(capture.previewToolArguments(first, 1), true);
  assert.equal(capture.previewToolArguments(first, 99), false);
  assert.equal(capture.previewToolArguments(second, 99), true);
  assert.equal(capture.previewToolArguments(first, 101), true);
  assert.equal(capture.previewToolArguments({ partialArgs: "short" }, 102), true);
});

test("buffered argument previews are bounded, safe and scoped to announced calls", () => {
  const capture = createTransportDiagnostics();
  const key = Symbol.for("qwen-r9700:tool-argument-previews:v1");
  const output = { responseId: "response", content: [] };
  const block = { name: "manage_task_plan", id: "trusted-id", arguments: { action: "revise" } };
  const indexes = new Map([[1, block]]);
  const preview = (entries, override = {}) => capture.toolArgumentPreviewUpdate(output, {
    id: "response", choices: [{ index: 0, delta: {}, finish_reason: null }],
    usage: { qwen_tool_argument_previews: entries }, ...override,
  }, indexes);
  const entry = { index: 1, name: block.name,
    text: 'draft\u001b]0;title\u0007\n\u009b\u202e' };
  const receipt = preview([entry]);
  assert.equal(receipt.type, "usage_update");
  assert.deepEqual(receipt[key], [{ id: block.id, name: block.name, text: "draft\\u001b]0;title\\u0007\\u000a\\u009b\\u202e" }]);
  assert.ok(Object.isFrozen(receipt[key]) && Object.isFrozen(receipt[key][0]));
  assert.deepEqual(block.arguments, { action: "revise" });
  assert.equal(JSON.stringify(receipt), JSON.stringify({ type: "usage_update", partial: output }));
  assert.equal(preview([{ ...entry, text: "" }])[key][0].text, "");
  assert.equal(preview([{ ...entry, index: 0 }]), undefined);
  assert.equal(preview([{ ...entry, name: "bash" }]), undefined);
  assert.equal(preview([entry, entry]), undefined, "ambiguous duplicate indices are rejected");
  assert.equal(preview([entry], { id: "other-response" }), undefined);
  assert.equal(preview([entry], { choices: [] }), undefined);
  assert.equal(preview([entry], { choices: [{ index: 1 }] }), undefined);
  assert.equal(preview([entry], { choices: [{ index: 0, finish_reason: "tool_calls" }] }), undefined);
  assert.equal(preview([{ ...entry, text: "æ".repeat(513) }]), undefined);
  const bounded = preview([{ ...entry, text: "🙂".repeat(512) }])[key][0].text;
  assert.equal(Array.from(bounded).length, 512);
  const expanded = preview([{ ...entry, text: "\n".repeat(512) }])[key][0].text;
  assert.equal(expanded.length, 512);
  assert.ok(expanded.endsWith("…"));
  assert.doesNotMatch(expanded, /[\u0000-\u001f]/);
});

test("generated tool counts map stream indexes to calls and reject ambiguous or inflated receipts", () => {
  const capture = createTransportDiagnostics();
  const key = Symbol.for("qwen-r9700:generated-block-tokens:v1");
  const output = { responseId: "response" };
  const indexes = new Map([[0, { id: "first" }], [2, { id: "third" }]]);
  const usage = (blocks, total = 40, id = "response") => capture.generatedBlockUsageUpdate(output, {
    id, choices: [], usage: { qwen_generated_blocks: blocks, completion_tokens: total },
  }, indexes);
  const reasoning = { kind: "reasoning", tokens: 9 };
  const first = { kind: "tool", index: 0, tokens: 11 };
  const third = { kind: "tool", index: 2, tokens: 13 };
  const blocks = [reasoning, first, third];
  assert.equal(usage(blocks, 40, "another-response"), undefined);
  assert.deepEqual(usage(blocks)[key], { reasoning: 9, tools: [{ id: "first", tokens: 11 }, { id: "third", tokens: 13 }] });
  assert.equal(usage(structuredClone(blocks)), undefined, "final repeat does not emit a duplicate update");
  assert.deepEqual(usage([...blocks, first])[key], {}, "duplicate stream index withdraws the receipt");
  assert.equal(usage(blocks, 32), undefined, "the sum exceeds generated usage");
  assert.deepEqual(usage([reasoning, { ...first, index: 1 }, { ...third, tokens: null }])[key], { reasoning: 9 });
});

const timeout = () => Object.assign(new Error("private URL, authorization or request content"),
  { name: "ConnectTimeoutError", code: "UND_ERR_CONNECT_TIMEOUT" });
const sdkTimeout = () => Object.assign(new Error("Request timed out."), { name: "APIConnectionTimeoutError" });

test("retains the cause the SDK discards, timing the fetch rather than prompt preparation", async () => {
  let clock = 0;
  const original = new TypeError("fetch failed", { cause: timeout() });
  const capture = createTransportDiagnostics({ now: () => clock, wall: () => 1234,
    fetch: async () => { clock += 10559; throw original; } });
  clock = 400;
  await assert.rejects(capture.fetch("http://user:secret@127.0.0.1:18080/v1/chat/completions?key=secret", {}), (e) => e === original);
  const report = capture.failure(sdkTimeout());
  assert.equal(report.phase, "connect");
  assert.equal(report.elapsed_ms, 10559);
  assert.equal(report.request_elapsed_ms, 10959);
  assert.equal(report.timestamp, 1234);
  assert.equal(report.headers_ms, null);
  assert.equal(report.endpoint, "http://127.0.0.1:18080/v1/chat/completions");
  assert.deepEqual(report.causes.map((cause) => cause.code), [undefined, "UND_ERR_CONNECT_TIMEOUT"]);
  const expanded = transportDiagnosticLines(report, true).join("\n");
  assert.match(expanded, /10.56s.*connecting/);
  assert.match(expanded, /No HTTP response headers received/);
  assert.doesNotMatch(JSON.stringify(report) + expanded, /private|authorization|secret|key=/);
});

test("raw exception fields are bounded and allowlisted, including aggregate causes and cycles", () => {
  const error = Object.assign(new Error("SECRET"), { code: "SECRET", name: "SECRET", syscall: "SECRET",
    address: "SECRET", port: "SECRET", errno: "SECRET", headers: { auth: "SECRET" }, stack: "SECRET" });
  error.cause = error;
  const root = new AggregateError([error, Object.assign(new Error("SECRET"),
    { code: "ECONNREFUSED", syscall: "connect", address: "127.0.0.1", port: 18080, errno: -111 })], "SECRET");
  const causes = transportCauses(root);
  assert.equal(causes.length, 3);
  assert.equal(causes[2].parent, 0);
  assert.equal(causes[2].code, "ECONNREFUSED");
  assert.doesNotMatch(JSON.stringify(causes), /SECRET/);
  assert.equal(transportCauses(new AggregateError(Array.from({ length: 100 }, timeout))).length, 12);
});

test("expanded diagnostics retain safe code locations without exception text or eval data", () => {
  const error = Object.assign(new Error("PRIVATE_REQUEST"), { code: "UND_ERR_SOCKET", stack:
    "TypeError: PRIVATE_REQUEST\n" +
    "    at fetch (node:internal/deps/undici/undici:12501:13)\n" +
    "    at async stream (/opt/pi/node_modules/provider/adapter.js:17:4)\n" +
    "    at eval (PRIVATE_REQUEST)\n" +
    "    at secret (https://user:PRIVATE_KEY@host/file.js:1:2)\n" });
  const causes = transportCauses(error);
  assert.equal(causes[0].frames.length, 2);
  const text = transportDiagnosticLines({ elapsed_ms: 10, request_elapsed_ms: 10,
    timestamp: 1, endpoint: "http://127.0.0.1:8013/v1/chat/completions", phase: "stream",
    attempt: 1, headers_ms: 1, http_status: 200, sdk_error: "TypeError", causes }, true).join("\n");
  assert.match(text, /undici:12501:13/);
  assert.match(text, /adapter.js:17:4/);
  assert.doesNotMatch(JSON.stringify(causes) + text, /PRIVATE|user:/);
});

test("retains streaming failure timings without wrapping or reading the response body", async () => {
  let clock = 0;
  const response = new Response("synthetic stream");
  const capture = createTransportDiagnostics({ now: () => clock, fetch: async () => { clock = 125; return response; } });
  assert.equal(await capture.fetch("http://127.0.0.1/v1/chat/completions", {}), response);
  assert.equal(response.bodyUsed, false);
  clock = 4000;
  const report = capture.failure(new TypeError("terminated", { cause: Object.assign(new Error(), { code: "UND_ERR_BODY_TIMEOUT" }) }));
  assert.equal(report.phase, "stream");
  assert.equal(report.headers_ms, 125);
  assert.equal(report.elapsed_ms, 4000);
  assert.equal(report.http_status, 200);
});

test("an SDK abort before headers is not misreported as a proved connect timeout", async () => {
  const capture = createTransportDiagnostics({ fetch: async () => { throw new DOMException("aborted", "AbortError"); } });
  await assert.rejects(capture.fetch("http://127.0.0.1/v1/chat/completions", {}));
  assert.equal(capture.failure(sdkTimeout()).phase, "before_headers");
});

test("cancellation and nontransport HTTP/parser errors do not become connection incidents", async () => {
  const controller = new AbortController();
  const capture = createTransportDiagnostics({ signal: controller.signal, fetch: async () => { throw timeout(); } });
  await assert.rejects(capture.fetch("http://127.0.0.1", {}));
  controller.abort();
  assert.equal(capture.failure(sdkTimeout()), undefined);
  const success = createTransportDiagnostics({ fetch: async () => new Response("{}", { status: 400 }) });
  assert.equal(success.failure(new Error("prompt capture intentionally stopped")), undefined);
  await success.fetch("http://127.0.0.1", {});
  assert.equal(success.failure(new Error("HTTP 400")), undefined);
  assert.equal(success.failure(new Error("Stream ended without finish_reason")), undefined);
});

test("retry and concurrent request records stay separate", async () => {
  let attempts = 0;
  const a = createTransportDiagnostics({ fetch: async () => { if (++attempts < 3) throw timeout(); return new Response(""); } });
  const b = createTransportDiagnostics({ fetch: async () => { throw Object.assign(new Error(), { code: "ECONNRESET" }); } });
  await Promise.all([assert.rejects(a.fetch("http://127.0.0.1:8012", {})), assert.rejects(b.fetch("http://127.0.0.1:8013", {}))]);
  await assert.rejects(a.fetch("http://127.0.0.1:8012", {}));
  const report = a.failure(sdkTimeout());
  assert.equal(report.attempt, 2);
  assert.equal(report.previous_attempts.length, 1);
  assert.equal(b.failure(sdkTimeout()).causes[0].code, "ECONNRESET");
  assert.notEqual(report.id, b.failure(sdkTimeout()).id);
  await a.fetch("http://127.0.0.1:8012", {});
  assert.equal(a.failure(new Error("HTTP/format error after recovery")), undefined);
});

const local = "http://127.0.0.1:18080/v1/chat/completions";

test("prefill uses explicit usage from the matching tool continuation", () => {
  const capture = createTransportDiagnostics();
  const key = Symbol.for("qwen-r9700:tool-prefill:v1");
  const output = { responseId: "chatcmpl-continuation" };
  const tool = { role: "tool", tool_call_id: "call-one" };
  const usage = { prompt_tokens: 100600, prompt_tokens_details: { cached_tokens: 100000 } };
  capture.trackToolPrefill({ messages: [tool, { role: "user", content: "new request" }] });
  capture.observeToolPrefill(output, { id: output.responseId, choices: [], usage });
  assert.equal(output[key], undefined);

  capture.trackToolPrefill({ messages: [tool, { ...tool, tool_call_id: "call-two" }] });
  capture.observeToolPrefill(output, { id: output.responseId, choices: [], usage: { prompt_tokens: 100600 } });
  capture.observeToolPrefill(output, { id: "other-response", choices: [], usage });
  capture.observeToolPrefill(output, { id: output.responseId, choices: [{ delta: {} }], usage });
  assert.equal(output[key], undefined);
  capture.observeToolPrefill(output, { id: output.responseId, choices: [], usage });
  assert.deepEqual(output[key], { tokens: 600, toolCallIds: ["call-one", "call-two"] });
  assert.equal(JSON.stringify(output), '{"responseId":"chatcmpl-continuation"}');

  const cold = { responseId: "cold" };
  capture.trackToolPrefill({ messages: [tool] });
  capture.observeToolPrefill(cold, { id: cold.responseId, choices: [],
    usage: { prompt_tokens: 100600, prompt_tokens_details: { cached_tokens: 0 } } });
  assert.equal(cold[key].tokens, 100600);
});

test("mixed tool and queued-user prefill attributes counts to both and shares timing once", () => {
  const toolKey = Symbol.for("qwen-r9700:tool-prefill:v1");
  const queryKey = Symbol.for("qwen-r9700:query-prefill:v1");
  const timingKey = Symbol.for("qwen-r9700:tool-cycle-provider:v1");
  const user = { role: "user", content: "Queued synthetic request" };
  const messages = [
    { role: "assistant", tool_calls: [{ id: "call-one" }] },
    { role: "tool", tool_call_id: "call-one", content: "Synthetic result" },
    user,
  ];
  const detail = { total_tokens: 60, prefix_tokens: 3, suffix_tokens: 18, shared_tokens: 4,
    tools: [{ tool_call_id: "call-one", tokens: 35 }], prefill_ms: 409 };
  const observe = (wire = messages, toolDetail = detail, uncached = 60, queryTokens = 12) => {
    const capture = createTransportDiagnostics();
    const output = { responseId: "mixed" };
    capture.instrumentProvider(output, { messages: [{ role: "assistant" }, { role: "toolResult" }, user] });
    const payload = { messages: wire };
    capture.bindPayload(payload);
    capture.trackToolPrefill(payload);
    capture.trackQueryPrefill(payload);
    const frame = { id: output.responseId, choices: [], usage: {
      prompt_tokens: 1000 + uncached, prompt_tokens_details: { cached_tokens: 1000 },
      qwen_tool_prefill: toolDetail,
      qwen_query_prefill: { messages: [{ message_index: wire.length - 1, tokens: queryTokens }], prefill_ms: 409 },
    } };
    capture.observeToolPrefill(output, frame);
    capture.observeQueryPrefill(output, frame);
    return output;
  };

  const exact = observe();
  assert.deepEqual(exact[toolKey], { toolCallIds: ["call-one"], tokens: 39, sharedTokens: 4,
    toolTokens: [{ toolCallId: "call-one", tokens: 35 }], trailingUserMessages: 1, prefillMs: 409, prefillScope: "prompt" });
  assert.deepEqual(exact[queryKey], [{ message: user, tokens: 12 }]);
  assert.equal(exact[timingKey].phaseDurations.prefillMs, 409);
  const oversizedQuery = observe(messages, detail, 60, 19);
  assert.deepEqual(oversizedQuery[toolKey], exact[toolKey]);
  assert.equal(oversizedQuery[queryKey], undefined);

  for (const invalid of [null, { ...detail, suffix_tokens: undefined }, { ...detail, suffix_tokens: -1 },
    { ...detail, suffix_tokens: 19 }, { ...detail, tools: [{ tool_call_id: "earlier-call", tokens: 35 }] }]) {
    const legacy = observe(messages, invalid);
    assert.equal(legacy[toolKey], undefined);
    assert.deepEqual(legacy[queryKey], [{ message: user, tokens: 12, prefillMs: 409, prefillScope: "prompt" }]);
  }

  const unmatchedOwner = observe([{ role: "assistant", tool_calls: [{ id: "earlier-call" }] }, ...messages.slice(1)]);
  assert.equal(unmatchedOwner[toolKey], undefined);
  const cached = observe(messages, { total_tokens: 0, suffix_tokens: 0, shared_tokens: 0,
    tools: [{ tool_call_id: "call-one", tokens: 0 }] }, 0, 0);
  assert.deepEqual(cached[toolKey], { toolCallIds: ["call-one"], tokens: 0, sharedTokens: 0,
    toolTokens: [{ toolCallId: "call-one", tokens: 0 }], trailingUserMessages: 1 });
});

test("mixed tool prefill requires provenance for a tool image sidecar before queued messages", () => {
  const key = Symbol.for("qwen-r9700:tool-prefill:v1");
  const users = [{ role: "user", content: "First queued request" }, { role: "user", content: "Second queued request" }];
  const owner = { role: "assistant", tool_calls: [{ id: "call-one" }] };
  const image = { type: "image", mimeType: "image/png", data: "YQ==" };
  const result = { role: "toolResult", toolCallId: "call-one", content: [image] };
  const observe = (data) => {
    const capture = createTransportDiagnostics();
    const output = { responseId: "mixed-images" };
    capture.instrumentProvider(output, { messages: [{ role: "assistant" }, result, ...users] });
    const sidecar = { role: "user", content: [{ type: "text", text: "Attached image(s) from tool result:" },
      { type: "image_url", image_url: { url: `data:image/png;base64,${data}` } }] };
    capture.trackToolPrefill({ messages: [owner, { role: "tool", tool_call_id: "call-one" }, sidecar, ...users] });
    capture.observeToolPrefill(output, { id: output.responseId, choices: [], usage: {
      prompt_tokens: 1050, prompt_tokens_details: { cached_tokens: 1000 },
      qwen_tool_prefill: { total_tokens: 50, suffix_tokens: 20, shared_tokens: 25,
        tools: [{ tool_call_id: "call-one", tokens: 5 }], prefill_ms: 409 },
    } });
    return output[key];
  };
  assert.deepEqual(observe(image.data), { toolCallIds: ["call-one"], tokens: 30, sharedTokens: 25,
    toolTokens: [{ toolCallId: "call-one", tokens: 5 }], trailingUserMessages: 2, prefillMs: 409, prefillScope: "prompt" });
  assert.equal(observe("Yg=="), undefined);
});

test("exact tool prefill is scoped to the wire batch and conserved against final usage", () => {
  const key = Symbol.for("qwen-r9700:tool-prefill:v1");
  const ids = ["call-B", "__proto__"];
  const tool = (id, tokens) => ({ tool_call_id: id, tokens });
  const detail = { total_tokens: 9, shared_tokens: 2, tools: [tool(ids[1], 0), tool(ids[0], 7)] };
  function capture(detail, total = 9) {
    const provider = createTransportDiagnostics();
    provider.trackToolPrefill({ messages: ids.map((id) => ({ role: "tool", tool_call_id: id })) });
    const output = { responseId: "synthetic-prefill" };
    provider.observeToolPrefill(output, { id: output.responseId, choices: [], usage: {
      prompt_tokens: 1000 + total, prompt_tokens_details: { cached_tokens: 1000 }, qwen_tool_prefill: detail,
    } });
    assert.equal(JSON.stringify(output), '{"responseId":"synthetic-prefill"}');
    return output[key];
  }
  const receipt = capture(detail);
  assert.deepEqual(receipt, { toolCallIds: ids, tokens: 9, sharedTokens: 2, toolTokens: [
    { toolCallId: ids[0], tokens: 7 }, { toolCallId: ids[1], tokens: 0 },
  ] });
  assert.ok(Object.isFrozen(receipt.toolTokens) && receipt.toolTokens.every(Object.isFrozen));
  assert.deepEqual(capture({ ...detail, prefill_ms: 44.25 }), { ...receipt, prefillMs: 44.25, prefillScope: "batch" });
  assert.deepEqual(capture({ ...detail, total_tokens: 80009, prefix_tokens: 80000, prefill_ms: 1400 }, 80009),
    { ...receipt, prefillMs: 1400, prefillScope: "prompt" });
  for (const prefill_ms of [-1, "44.25", Infinity, null, 86_400_001]) {
    assert.deepEqual(capture({ ...detail, prefill_ms }), receipt);
  }
  assert.deepEqual(capture({ total_tokens: 0, shared_tokens: 0, tools: ids.map((id) => tool(id, 0)) }, 0).toolTokens,
    ids.map((toolCallId) => ({ toolCallId, tokens: 0 })));
  assert.deepEqual(capture({ ...detail, total_tokens: 80009, prefix_tokens: 80000 }, 80009), receipt);
  assert.deepEqual(capture({ total_tokens: 9, prefix_tokens: 9, shared_tokens: 0, tools: ids.map((id) => tool(id, 0)) }),
    { toolCallIds: ids, tokens: 0, sharedTokens: 0, toolTokens: ids.map((toolCallId) => ({ toolCallId, tokens: 0 })) });
  assert.deepEqual(capture(undefined), { toolCallIds: ids, tokens: 9 });
  for (const invalid of [null, {}, { ...detail, total_tokens: 8 }, { ...detail, shared_tokens: -1 },
    { ...detail, shared_tokens: 10 }, { ...detail, shared_tokens: "2" }, { ...detail, tools: [] },
    { ...detail, tools: [null, tool(ids[1], 7)] }, { ...detail, tools: [tool("another-call", 7), tool(ids[1], 0)] },
    { ...detail, tools: [tool(ids[0], 0), tool(ids[0], 7)] },
    ...[null, -1, 1, 1.5, 9, 10, "0", Number.MAX_SAFE_INTEGER + 1].map((prefix_tokens) => ({ ...detail, prefix_tokens })),
    ...[-1, 6, 7.5, "7", Number.MAX_SAFE_INTEGER + 1].map((n) => ({ ...detail, tools: [tool(ids[0], n), tool(ids[1], 0)] })),
  ]) {
    assert.equal(capture(invalid), undefined);
  }
});

test("a provider without per-tool measurements cannot report the whole prompt as tool prefill", () => {
  const capture = createTransportDiagnostics({ allowWholePromptToolPrefill: false });
  const key = Symbol.for("qwen-r9700:tool-prefill:v1");
  const output = { responseId: "ordinary-usage-only" };
  capture.trackToolPrefill({ messages: [{ role: "tool", tool_call_id: "call" }] });
  const usage = { prompt_tokens: 1006, prompt_tokens_details: { cached_tokens: 0 } };
  capture.observeToolPrefill(output, { id: output.responseId, choices: [], usage });
  assert.equal(output[key], undefined);
  capture.observeToolPrefill(output, { id: output.responseId, choices: [], usage: {
    ...usage, qwen_tool_prefill: { total_tokens: 1006, prefix_tokens: 1000, shared_tokens: 1,
      tools: [{ tool_call_id: "call", tokens: 5 }], prefill_ms: 42 },
  } });
  assert.deepEqual(output[key], { toolCallIds: ["call"], tokens: 6, sharedTokens: 1,
    toolTokens: [{ toolCallId: "call", tokens: 5 }], prefillMs: 42, prefillScope: "prompt" });
});

test("tool batch finalization preserves a receipt on repeated calls and protected messages", () => {
  const key = Symbol.for("qwen-r9700:tool-batch-start:v1");
  const clockId = "c".repeat(32);
  const ids = ["first", "second"];
  const existing = Object.freeze({ clockId, startedMs: 100, toolCallIds: Object.freeze(ids) });
  for (const protectedReceipt of [false, true]) {
    const capture = createTransportDiagnostics();
    const output = { responseId: "batch", stopReason: "toolUse", content: ids.map(id => ({ type: "toolCall", id })) };
    capture.instrumentProvider(output, { messages: [] });
    if (protectedReceipt) Object.defineProperty(output, key, { value: existing, enumerable: true });
    capture.observeToolPrefill(output, { id: output.responseId, choices: [], usage: {
      qwen_tool_batch_start: { clock_id: clockId, started_ms: 150, call_count: ids.length },
    } });
    capture.finishProvider(output);
    const receipt = output[key];
    if (protectedReceipt) assert.equal(receipt, existing);
    else assert.deepEqual(receipt, { clockId, startedMs: 150, toolCallIds: ids });
    capture.finishProvider(output);
    assert.equal(output[key], receipt);
    assert.ok(Object.isFrozen(receipt) && Object.isFrozen(receipt.toolCallIds));
  }
});

test("early tool prefill requires an authoritative breakdown on the matching assistant role frame", () => {
  const key = Symbol.for("qwen-r9700:tool-prefill:v1");
  const output = { responseId: "chatcmpl-tool-continuation" };
  const capture = createTransportDiagnostics();
  capture.trackToolPrefill({ messages: [{ role: "tool", tool_call_id: "call-one" }] });
  const usage = { prompt_tokens: 106, prompt_tokens_details: { cached_tokens: 0 } };
  const choices = [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }];
  const breakdown = { total_tokens: 106, prefix_tokens: 100, shared_tokens: 1, prefill_ms: 2600, tools: [{ tool_call_id: "call-one", tokens: 5 }] };
  const early = { id: output.responseId, choices, usage: { ...usage, qwen_tool_prefill: breakdown } };
  for (const frame of [
    { ...early, usage },
    { ...early, id: "different-response" },
    { ...early, choices: [{ index: 0, delta: { content: "ordinary text" } }] },
    { ...early, choices: [{ ...choices[0], finish_reason: "stop" }] },
    { ...early, usage: { prompt_tokens: 106, qwen_tool_prefill: breakdown } },
    { ...early, usage: { ...usage, qwen_tool_prefill: { ...breakdown, shared_tokens: 2 } } },
    { ...early, usage: { ...usage, qwen_tool_prefill: { ...breakdown, prefix_tokens: 0 } } },
  ]) {
    capture.observeToolPrefill(output, frame);
    assert.equal(output[key], undefined);
  }
  capture.observeToolPrefill(output, { ...early, choices: [], usage });
  assert.equal(output[key], undefined);
  capture.observeToolPrefill(output, early);
  const receipt = output[key];
  assert.deepEqual(receipt, { toolCallIds: ["call-one"], tokens: 6, sharedTokens: 1,
    toolTokens: [{ toolCallId: "call-one", tokens: 5 }], prefillMs: 2600, prefillScope: "prompt" });
  capture.observeToolPrefill(output, { ...early, choices: [], usage });
  assert.equal(output[key], receipt);
});

test("one failed local handshake retries the same JSON before submission", async () => {
  const attempts = [];
  const response = new Response("synthetic stream");
  const capture = createTransportDiagnostics({ fetch: async (input, init) => {
    attempts.push([input, init]);
    if (attempts.length === 1) throw new TypeError("fetch failed", { cause: timeout() });
    return response;
  } });
  const init = { method: "POST", body: '{"fixture":true}' };
  assert.equal(await capture.fetch(local, init), response);
  assert.deepEqual(attempts, [[local, { ...init, redirect: "error" }], [local, { ...init, redirect: "error" }]]);
  assert.equal(response.bodyUsed, false);
  assert.equal(capture.failure(new Error("later format failure")), undefined);
});

test("repeated connect timeout stops after two attempts and keeps both diagnostics", async () => {
  let attempts = 0;
  const capture = createTransportDiagnostics({ fetch: async () => { attempts++; throw timeout(); } });
  await assert.rejects(capture.fetch(local, { method: "POST", body: "{}" }));
  assert.equal(attempts, 2);
  const report = capture.failure(sdkTimeout());
  assert.equal(report.attempt, 2);
  assert.equal(report.previous_attempts.length, 1);
  assert.equal(report.phase, "connect");
});

test("failures after possible submission are never replayed", async () => {
  for (const code of ["ECONNRESET", "EPIPE", "ETIMEDOUT", "UND_ERR_SOCKET", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]) {
    let attempts = 0;
    const capture = createTransportDiagnostics({ fetch: async () => {
      attempts++; throw Object.assign(new Error(), { code });
    } });
    await assert.rejects(capture.fetch(local, { method: "POST", body: "{}" }));
    assert.equal(attempts, 1, code);
  }
});

test("remote endpoints, credentials and consumed or streaming bodies do not get retried", async () => {
  for (const [input, init] of [
    ["https://remote.invalid/v1/chat/completions", { body: "{}" }],
    ["http://secret@127.0.0.1/v1/chat/completions", { body: "{}" }],
    [new Request(local, { method: "POST", body: "{}" }), undefined],
    [local, { body: new ReadableStream() }],
  ]) {
    let attempts = 0;
    const capture = createTransportDiagnostics({ fetch: async () => { attempts++; throw timeout(); } });
    await assert.rejects(capture.fetch(input, init));
    assert.equal(attempts, 1);
  }
});

test("cancellation during reconnect backoff prevents another connection", async () => {
  const controller = new AbortController();
  let attempts = 0;
  const capture = createTransportDiagnostics({ signal: controller.signal, fetch: async () => {
    attempts++;
    setTimeout(() => controller.abort(), 5);
    throw timeout();
  } });
  await assert.rejects(capture.fetch(local, { body: "{}", signal: controller.signal }), { name: "AbortError" });
  assert.equal(attempts, 1);
  assert.equal(capture.failure(sdkTimeout()), undefined);
});
