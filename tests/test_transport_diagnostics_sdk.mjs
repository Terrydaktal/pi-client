// Exercise the installed adapter and real session persistence with synthetic
// requests only. These tests never contact the model or read existing sessions.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { managedChats } from "../integrations/pi/pi-backends.mjs";
import { TRANSPORT_ERROR } from "../integrations/pi/qwen-transport-diagnostics.mjs";
import { createQueryPrefillRecorder, readResponsePhaseDurations, trackQuerySource } from "../integrations/pi/qwen-response-receipts.mjs";
import { TRANSPORT_ERROR_ENTRY } from "../integrations/pi/qwen-radiance-errors.mjs";

const root = process.env.QWEN_TEST_PI_ROOT ?? join(homedir(), ".local/share/qwen-r9700/pi/0.84.2/node_modules/@earendil-works");
const mod = (path) => import(pathToFileURL(join(root, path)));
const installed = { skip: !existsSync(join(root, "pi-ai/dist/api/openai-completions.js")), timeout: 20000 };
const workspaceClient = { ...installed,
  skip: installed.skip || !existsSync(join(root, "pi-coding-agent/dist/bundle/cli.js")) && "requires the packaged workspace client" };
const model = { id: "qwen3.8-27b-uncensored-mxfp4-public-snapshot-candidate", name: "Synthetic Radiance", provider: "qwen-r9700",
  api: "openai-completions", baseUrl: "http://fixture.invalid/v1", reasoning: true, input: ["text"],
  contextWindow: 253792, maxTokens: 32768, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
const qwen4 = { ...model, id: "qwen4-35b-a3b-uncensored", provider: "qwen4-r9700" };
const context = { messages: [{ role: "user", content: "SYNTHETIC_PRIVATE_REQUEST", timestamp: 1 }], systemPrompt: "Synthetic fixture." };
const fetchTimeout = async () => { throw new TypeError("fetch failed", { cause: Object.assign(new Error("SYNTHETIC_PRIVATE_ERROR"),
  { name: "ConnectTimeoutError", code: "UND_ERR_CONNECT_TIMEOUT" }) }); };

test("installed SDK timeout loses its cause but the provider preserves our safe record", installed, async () => {
  const { stream } = await mod("pi-ai/dist/api/openai-completions.js");
  const message = await stream(model, context, { apiKey: "SYNTHETIC_PRIVATE_KEY", fetch: fetchTimeout, maxRetries: 0 }).result();
  assert.equal(message.stopReason, "error");
  assert.match(message.errorMessage, /Request timed out/);
  assert.equal(message[TRANSPORT_ERROR].phase, "connect");
  assert.equal(message[TRANSPORT_ERROR].causes[1].code, "UND_ERR_CONNECT_TIMEOUT");
  assert.doesNotMatch(JSON.stringify(message[TRANSPORT_ERROR]), /SYNTHETIC_PRIVATE/);
  assert.doesNotMatch(JSON.stringify(message), /UND_ERR_CONNECT_TIMEOUT/);
});

test("real loopback refusal records the Undici socket cause without touching inference", installed, async () => {
  const { stream } = await mod("pi-ai/dist/api/openai-completions.js");
  const server = createServer();
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const port = server.address().port;
  await new Promise((done) => server.close(done));
  const message = await stream({ ...model, baseUrl: `http://127.0.0.1:${port}/v1` }, context,
    { apiKey: "synthetic", maxRetries: 0, timeoutMs: 1000 }).result();
  assert.equal(message.stopReason, "error");
  assert.ok(message[TRANSPORT_ERROR].causes.some((cause) => cause.code === "ECONNREFUSED"));
  assert.equal(message[TRANSPORT_ERROR].phase, "connect");
  assert.equal(message[TRANSPORT_ERROR].headers_ms, null);
});

test("response-stream socket failure preserves partial content and headers timing", installed, async () => {
  const { stream } = await mod("pi-ai/dist/api/openai-completions.js");
  const fetch = async () => new Response(new ReadableStream({ start(controller) {
    controller.enqueue(new TextEncoder().encode('data: {"choices":[{"index":0,"delta":{"content":"Synthetic partial"},"finish_reason":null}]}\n\n'));
    setTimeout(() => controller.error(new TypeError("terminated", { cause: Object.assign(new Error(), { code: "UND_ERR_SOCKET" }) })), 30);
  } }), { headers: { "Content-Type": "text/event-stream" } });
  const message = await stream(model, context, { apiKey: "synthetic", fetch, maxRetries: 0 }).result();
  assert.equal(message.stopReason, "error");
  assert.equal(message.content[0].text, "Synthetic partial");
  assert.equal(message[TRANSPORT_ERROR].phase, "stream");
  assert.equal(message[TRANSPORT_ERROR].http_status, 200);
  assert.ok(message[TRANSPORT_ERROR].headers_ms >= 0);
});

test("provider terminal usage verifies a whole response count for a stopped turn", installed, async () => {
  const { stream } = await mod("pi-ai/dist/api/openai-completions.js");
  const terminalOutput = Symbol.for("qwen-r9700:terminal-output-tokens:v1");
  const id = "chatcmpl-terminal-usage";
  const usage = (completion_tokens) => ({ prompt_tokens: 20, completion_tokens, total_tokens: 20 + completion_tokens });
  const partial = { id, choices: [{ index: 0, delta: { content: "Partial" }, finish_reason: null }], usage: usage(7) };
  const terminal = { id, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] };
  const final = { id, choices: [], usage: usage(11) };
  const cases = [
    { frames: [{ ...terminal, usage: usage(11) }], count: 11 },
    { frames: [terminal, final], count: 11 },
    { frames: [terminal, { ...final, id: "other" }] },
    { frames: [{ ...terminal, id: "other" }, final] },
    { frames: [{ ...terminal, usage: usage(-1) }] },
  ];
  for (const { frames, count } of cases) {
    const sse = [partial, ...frames].map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n";
    const message = await stream(model, context, { apiKey: "synthetic", maxRetries: 0,
      fetch: async () => new Response(sse, { headers: { "Content-Type": "text/event-stream" } }),
    }).result();
    assert.equal(message.stopReason, "stop");
    assert.equal(message[terminalOutput], count);
  }
});

test("a new provider can supply exact block timing through the common adapter", installed, async () => {
  const { stream } = await mod("pi-ai/dist/api/openai-completions.js");
  const id = "chatcmpl-new-provider";
  const frames = [
    { id, choices: [{ index: 0, delta: { content: "Synthetic answer" }, finish_reason: null }] },
    { id, choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      timings: { prompt_n: 7, cache_n: 3, prompt_ms: 21.75, predicted_n: 4, predicted_ms: 151, preempted_ms: 11 } },
    { id, choices: [], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14,
      qwen_generated_blocks: [{ kind: "text", tokens: 3, elapsed_ms: 128.5 }] } },
  ];
  const sse = frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n";
  const message = await stream({ ...model, provider: "new-local-provider" }, context, {
    apiKey: "synthetic", maxRetries: 0,
    fetch: async () => new Response(sse, { headers: { "Content-Type": "text/event-stream" } }),
  }).result();
  assert.equal(message.stopReason, "stop");
  assert.equal(message[Symbol.for("qwen-r9700:terminal-output-tokens:v1")], 4);
  assert.deepEqual(readResponsePhaseDurations(message), { prefillMs: 21.75, generationMs: 140 });
  assert.deepEqual(message[Symbol.for("qwen-r9700:generated-block-tokens:v1")], { text: 3, elapsedMs: { text: 128.5 } });
});

test("installed provider reconnects before submission without duplicating the model request", installed, async (t) => {
  const { stream } = await mod("pi-ai/dist/api/openai-completions.js");
  let received = 0, attempts = 0;
  const ids = [];
  const server = createServer((request, response) => {
    received++;
    assert.equal(request.headers["x-qwen-timing-id"], ids.at(-1));
    request.resume();
    request.on("end", () => {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.end('data: {"choices":[{"index":0,"delta":{"content":"Recovered once"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const fetch = async (...args) => {
    ids.push(new Headers(args[1].headers).get("x-qwen-timing-id"));
    if (++attempts === 1) return fetchTimeout();
    return globalThis.fetch(...args);
  };
  const result = await stream({ ...model, baseUrl: `http://127.0.0.1:${server.address().port}/v1` }, context,
    { apiKey: "synthetic", fetch, maxRetries: 0 }).result();
  assert.equal(result.stopReason, "stop");
  assert.equal(result.content[0].text, "Recovered once");
  assert.equal(received, 1);
  assert.equal(attempts, 2);
  assert.equal(result[TRANSPORT_ERROR], undefined);
  const timing = result[Symbol.for("qwen-r9700:tool-cycle-provider:v1")];
  assert.equal(timing.attemptCount, 2);
  assert.equal(new Set(ids).size, 2);
  for (const [index, id] of ids.entries()) {
    assert.match(id, /^[a-f0-9]{32}$/);
    assert.equal(timing.attempts[index].idSha256, createHash("sha256").update(id).digest("hex"));
  }
  assert.equal(timing.attempts[1].status, 200);
  assert.ok(timing.points.firstContent >= timing.points.responseHookEnd);
  assert.ok(timing.points.terminal >= timing.points.firstContent);
  assert.doesNotMatch(JSON.stringify(result), /attemptCount|firstContent|idSha256/);
});

test("throttled tool previews preserve all raw arguments and reject incomplete JSON", installed, async (t) => {
  const { stream } = await mod("pi-ai/dist/api/openai-completions.js");
  t.mock.method(performance, "now", () => 500);
  const argumentsText = JSON.stringify({ text: "synthetic".repeat(700) });
  for (const complete of [true, false]) {
    const json = complete ? argumentsText : argumentsText.slice(0, -1);
    const fragments = json.match(/.{1,256}/g);
    const frames = fragments.map((part, index) => ({
      id: "chatcmpl-argument-preview",
      choices: [{ index: 0, finish_reason: index === fragments.length - 1 ? "tool_calls" : null,
        delta: { tool_calls: [{ index: 0, id: "fixture-call", type: "function",
          function: { name: "fixture_tool", arguments: part } }] } }],
    }));
    const response = frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n";
    const result = stream(model, context, { apiKey: "synthetic", maxRetries: 0,
      fetch: async () => new Response(response, { headers: { "Content-Type": "text/event-stream" } }) });
    const rawDeltas = [];
    for await (const event of result) {
      if (event.type === "toolcall_delta") rawDeltas.push(event.delta);
    }
    const message = await result.result();
    const parseTiming = message[Symbol.for("qwen-r9700:tool-cycle-provider:v1")].arguments;
    assert.equal(rawDeltas.join(""), json);
    assert.ok(parseTiming.incrementalCount < fragments.length);
    assert.equal(message.stopReason, complete ? "toolUse" : "error");
    if (complete) assert.deepEqual(message.content[0].arguments, JSON.parse(argumentsText));
  }
});

test("buffered tool arguments update the live preview without changing the final call", installed, async () => {
  const { stream } = await mod("pi-ai/dist/api/openai-completions.js");
  const previewKey = Symbol.for("qwen-r9700:tool-argument-previews:v1");
  const name = "manage_task_plan";
  const id = "fixture-composite-call";
  const header = '{"action":"revise"';
  const final = { action: "revise", steps: [{ title: "confirmed step" }] };
  const closed = ',"steps":[{"title":"confirmed step"}]}';
  const partial = '{"action":"revise","steps":[{"title":"draft';
  const provisional = '{"action":"revise","steps":[{"title":"draft only"}]}';

  for (const complete of [true, false]) {
    const responseId = `chatcmpl-buffered-preview-${complete}`;
    const chunk = (delta, completion_tokens, previews, finish_reason = null) => ({
      id: responseId, choices: [{ index: 0, delta, finish_reason }],
      usage: { prompt_tokens: 50, completion_tokens, total_tokens: 50 + completion_tokens,
        ...(previews ? { qwen_tool_argument_previews: previews } : {}) },
    });
    const call = (argumentsText) => ({ tool_calls: [{ index: 0, id, type: "function",
      function: { name, arguments: argumentsText } }] });
    const frames = [
      chunk(call(header), 10),
      chunk({}, 12, [{ index: 0, name: "another_tool", text: "mismatched preview" }]),
      chunk({}, 15, [{ index: 0, name, text: partial }]),
      chunk({}, 19, [{ index: 0, name, text: provisional }]),
      chunk(call(complete ? closed : closed.slice(0, -1)), 23, [{ index: 0, name, text: "" }]),
      chunk({}, 23, undefined, "tool_calls"),
    ];
    const response = frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n";
    const result = stream(model, context, { apiKey: "synthetic", maxRetries: 0,
      fetch: async () => new Response(response, { headers: { "Content-Type": "text/event-stream" } }) });
    const previews = [], rawDeltas = [];
    for await (const event of result) {
      if (event[previewKey]) previews.push(...event[previewKey]);
      if (event.type === "toolcall_delta") rawDeltas.push(event.delta);
    }
    assert.deepEqual(previews, [partial, provisional, ""].map(text => ({ id, name, text })));
    assert.equal(rawDeltas.join(""), header + (complete ? closed : closed.slice(0, -1)));
    const message = await result.result();
    assert.equal(message.stopReason, complete ? "toolUse" : "error");
    assert.doesNotMatch(JSON.stringify(message), /draft only|mismatched preview/);
    if (complete) assert.deepEqual(message.content[0].arguments, final);
  }
});

async function toolPreviewFixture(t) {
  const [{ stream }, { InteractiveMode }, { initTheme }, { SessionManager }, { createEditToolDefinition }] = await Promise.all([
    mod("pi-ai/dist/api/openai-completions.js"),
    mod("pi-coding-agent/dist/modes/interactive/interactive-mode.js"),
    mod("pi-coding-agent/dist/modes/interactive/theme/theme.js"),
    mod("pi-coding-agent/dist/core/session-manager.js"),
    mod("pi-coding-agent/dist/core/tools/edit.js"),
  ]);
  initTheme("dark", false);
  const directory = await mkdtemp(join(tmpdir(), "pi-buffered-edit-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sessions = SessionManager.create(directory, join(directory, "sessions"));
  const cards = [];
  const mode = Object.assign(Object.create(InteractiveMode.prototype), {
    isInitialized: true,
    footer: { invalidate() {} },
    programStatus: { handleEvent() {} },
    ui: { requestRender() {} },
    streamingComponent: { updateContent() {} },
    pendingTools: new Map(),
    chatContainer: { addChild: (card) => cards.push(card) },
    applyToolPrefill() {},
    getRegisteredToolDefinition() {},
    toolCallTiming() {},
  });
  Object.defineProperties(mode, {
    sessionManager: { value: sessions },
    settingsManager: { value: { getShowImages: () => false, getImageWidthCells: () => 80 } },
  });

  return { stream, mode, cards, directory, sessions, createEditToolDefinition };
}

test("native SSE previews consecutive array and object arguments without changing the final call", workspaceClient, async (t) => {
  const { stream, mode, cards } = await toolPreviewFixture(t);
  const name = "manage_task_plan", id = "plan", index = 2;
  const frame = (args, preview, finish_reason = null) => ({
    id: "chatcmpl-plan", choices: [{ index: 0, finish_reason, delta: args === null ? {} :
      { tool_calls: [{ index, id, type: "function", function: { name, arguments: args } }] } }],
    usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20,
      ...(preview && { qwen_tool_argument_previews: [{ index, name, ...preview }] }) },
  });
  const draft = (field, delta, reset = true) => frame(null, { field, delta, reset, format: "json" });
  const frames = [
    frame('{"goal":"example","steps":'),
    draft("steps", '[{"title":"first'),
    draft("steps", ' draft"}]', false),
    frame('["confirmed"],"relevantFileSources":'),
    frame(null, { text: "" }),
    draft("relevantFileSources", '{"file":["draft source'),
    frame('{}}'),
    frame(null, { text: "" }),
    frame(null, null, "tool_calls"),
  ];
  const body = frames.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";
  const response = stream(qwen4, context, { apiKey: "synthetic", maxRetries: 0,
    fetch: async () => new Response(body, { headers: { "Content-Type": "text/event-stream" } }) });
  const rows = [];
  for await (const event of response) {
    if (!("partial" in event)) continue;
    await mode.handleEvent({ type: "message_update", message: event.partial, assistantMessageEvent: event });
    if (event[Symbol.for("qwen-r9700:tool-argument-previews:v1")]) {
      rows.push(stripVTControlCharacters(cards[0].render(160).join("")));
      assert.doesNotMatch(JSON.stringify(event.partial), /draft/);
    }
  }
  assert.match(rows[0], /first/);
  assert.match(rows[1], /first draft/);
  assert.doesNotMatch(rows[2], /draft/);
  assert.match(rows[3], /confirmed.*draft source/);
  assert.doesNotMatch(rows[4], /draft/);
  const result = await response.result();
  assert.deepEqual(result.content.find((c) => c.type === "toolCall").arguments,
    { goal: "example", steps: ["confirmed"], relevantFileSources: {} });
});

test("SSE streams buffered edit code to its announced card and keeps canonical execution and history", workspaceClient, async (t) => {
  const { stream, mode, cards, directory, sessions, createEditToolDefinition } = await toolPreviewFixture(t);
  const index = 7, id = "buffered-edit-call", name = "edit_file";
  const path = "fixture.txt";
  const canonical = { path, edits: [{ oldText: "original", newText: "confirmed\nreplacement" }] };
  const header = '{"path":"fixture.txt"';
  const argumentsText = JSON.stringify(canonical);
  const legacy = { text: String.raw`{"edits":[{"newText":"legacy preview\n\tlegacy tail` };
  const start = { field: "edits", delta: String.raw`[{"oldText":"original","newText":"draft start\n`, reset: true };
  const continuation = {
    field: "edits", reset: false,
    delta: Array.from({ length: 60 }, (_, i) => `draft row ${i}\\n`).join("") +
      "\\tdraft tail\x1b]0;fixture\x07\"}]",
  };
  assert.ok(continuation.delta.length > 512);

  const call = (args) => ({ tool_calls: [{ index, id, type: "function", function: { name, arguments: args } }] });
  const frame = (delta = {}, previews, finish_reason = null) => ({
    id: "chatcmpl-buffered-edit", choices: [{ index: 0, delta, finish_reason }],
    usage: { prompt_tokens: 20, completion_tokens: 20, total_tokens: 40,
      ...(previews ? { qwen_tool_argument_previews: previews } : {}) },
  });
  const preview = (entry) => frame({}, [{ index, name, ...entry }]);
  const frames = [
    preview(start), // Before the tool is announced.
    frame(call(header)),
    preview({ ...start, index: 0 }),
    preview({ ...start, name: "edit" }),
    preview({ ...start, field: "path" }),
    preview(legacy),
    preview(start),
    preview(continuation),
    frame(call(argumentsText.slice(header.length))),
    frame({}, undefined, "tool_calls"),
  ];
  const body = frames.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";
  const response = stream(model, context, { apiKey: "synthetic", maxRetries: 0,
    fetch: async () => new Response(body, { headers: { "Content-Type": "text/event-stream" } }) });
  const previewKey = Symbol.for("qwen-r9700:tool-argument-previews:v1");
  const previews = [], rawDeltas = [], liveRows = [];
  const rows = (card) => card.render(100).map((row) => stripVTControlCharacters(row).trimEnd());
  for await (const event of response) {
    if (!("partial" in event)) continue;
    await mode.handleEvent({ type: "message_update", message: event.partial, assistantMessageEvent: event });
    if (event.type === "toolcall_delta") rawDeltas.push(event.delta);
    if (event[previewKey]) {
      assert.equal(cards.length, 1);
      const card = mode.pendingTools.get(id);
      assert.strictEqual(card, cards[0]);
      assert.doesNotMatch(JSON.stringify(card.args), /draft|legacy preview/);
      previews.push(...event[previewKey]);
      liveRows.push(rows(card));
    }
  }
  assert.deepEqual(previews, [legacy, start, continuation].map((entry) => ({ id, name, ...entry })));
  assert.ok(liveRows[0].includes("    legacy tail"));
  assert.ok(liveRows[1].includes(" draft start"));
  assert.ok(liveRows[2].includes(" draft row 59"));
  assert.ok(liveRows[2].includes("    draft tail\\u001b]0;fixture\\u0007"));
  assert.equal(rawDeltas.join(""), argumentsText);
  assert.doesNotMatch(rows(cards[0]).join("\n"), /draft|legacy preview/);

  const message = await response.result();
  assert.equal(message.stopReason, "toolUse");
  const [toolCall] = message.content;
  assert.deepEqual(toolCall.arguments, canonical);
  assert.equal(message[previewKey], undefined);
  await writeFile(join(directory, path), "original");
  await createEditToolDefinition(directory).execute(toolCall.id, toolCall.arguments);
  assert.equal(await readFile(join(directory, path), "utf8"), canonical.edits[0].newText);
  sessions.appendMessage(context.messages[0]);
  sessions.appendMessage(message);
  const history = await readFile(sessions.getSessionFile(), "utf8");
  assert.match(history, /confirmed/);
  assert.doesNotMatch(history, /draft|legacy preview|qwen_tool_argument_previews/);
});

test("the installed SDK measures a tool batch across two response streams", installed, async () => {
  const { stream } = await mod("pi-ai/dist/api/openai-completions.js");
  const ids = ["fixture-first", "fixture-second"];
  const name = "fixture_tool";
  const clock_id = "3".repeat(32);
  const respond = (frames) => new Response(
    frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n",
    { headers: { "Content-Type": "text/event-stream" } },
  );
  const id = "chatcmpl-tool-calls";
  const tools = ids.map((id, index) => ({ index, id, type: "function", function: { name, arguments: "{}" } }));
  const first = await stream(model, context, { apiKey: "synthetic", maxRetries: 0, fetch: async () => respond([
    { id, choices: [{ index: 0, delta: { tool_calls: tools }, finish_reason: "tool_calls" }] },
    { id, choices: [], usage: { completion_tokens: 10, prompt_tokens: 1000, total_tokens: 1010,
      qwen_tool_batch_start: { clock_id, started_ms: 5000.25, call_count: 2 } } },
  ]) }).result();
  assert.equal(first.stopReason, "toolUse");
  assert.doesNotMatch(JSON.stringify(first), /qwen_tool_batch_start|clockId|startedMs/);
  const messages = [...context.messages, { ...first }, ...ids.map((toolCallId) => ({ role: "toolResult", toolCallId, toolName: name, isError: false,
    content: [{ type: "text", text: "synthetic result" }], timestamp: 3 }))];
  const continuation = async (timing) => stream(model, { ...context, messages }, { apiKey: "synthetic", maxRetries: 0, fetch: async (_url, init) => {
    assert.deepEqual(JSON.parse(init.body).messages.slice(-2).map((m) => m.tool_call_id), ids);
    assert.doesNotMatch(init.body, /clock_id|clockId|startedMs|qwen_tool_batch_start/);
    const id = "chatcmpl-tool-prefill";
    return respond([
      { id, choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] },
      { id, choices: [], usage: { prompt_tokens: 81030, completion_tokens: 1, total_tokens: 81031,
        prompt_tokens_details: { cached_tokens: 1000 }, qwen_tool_prefill: { total_tokens: 80030, prefix_tokens: 80000, shared_tokens: 3,
          tools: [{ tool_call_id: ids[1], tokens: 7 }, { tool_call_id: ids[0], tokens: 20 }], ...timing } } },
    ]);
  } }).result();
  const key = Symbol.for("qwen-r9700:tool-prefill:v1");
  const base = { toolCallIds: ids, tokens: 30, sharedTokens: 3,
    toolTokens: [{ toolCallId: ids[0], tokens: 20 }, { toolCallId: ids[1], tokens: 7 }] };
  const timing = { clock_id, prefill_started_ms: 6830.75, prefill_ms: 2600 };
  const result = await continuation(timing);
  assert.equal(result.stopReason, "stop");
  assert.deepEqual(result[key], { ...base, prefillMs: 2600, prefillScope: "prompt", batchElapsedMs: 1830.5 });
  assert.doesNotMatch(JSON.stringify(result), /qwen_tool_prefill|toolTokens|sharedTokens|batchElapsedMs/);
  for (const stale of [{ ...timing, clock_id: "4".repeat(32) }, { ...timing, prefill_started_ms: 4900 }]) {
    assert.deepEqual((await continuation(stale))[key], { ...base, prefillMs: 2600, prefillScope: "prompt" });
  }
  assert.deepEqual((await continuation())[key], base);

  const imageSidecarModel = { ...model, input: ["text", "image"] };
  const imageMessages = messages.map((msg, index) => index !== messages.length - 1 ? msg : ({
    ...msg, content: [...msg.content, { type: "image", mimeType: "image/png", data: "AA==" }],
  }));
  const imageContinuation = async ({ detail, onPayload, submitted = imageMessages }) => stream(imageSidecarModel,
    { ...context, messages: submitted }, { apiKey: "synthetic", maxRetries: 0, onPayload, fetch: async (_url, init) => {
      const wire = JSON.parse(init.body).messages;
      assert.deepEqual(wire.slice(-3).map((m) => m.role), ["tool", "tool", "user"]);
      assert.deepEqual(wire.at(-1).content.map((part) => part.type), ["text", "image_url"]);
      assert.doesNotMatch(init.body, /clock_id|clockId|startedMs|qwen_tool_batch_start/);
      const id = "chatcmpl-image-tool-prefill";
      const usage = { prompt_tokens: 81130, completion_tokens: 1, total_tokens: 81131,
        prompt_tokens_details: { cached_tokens: 1000 } };
      const prefill = { total_tokens: 80130, prefix_tokens: 80000, shared_tokens: 103,
        tools: [{ tool_call_id: ids[0], tokens: 20 }, { tool_call_id: ids[1], tokens: 7 }], ...timing };
      return respond([
        { id, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
          ...(detail && { usage: { ...usage, completion_tokens: 0, total_tokens: 81130, qwen_tool_prefill: prefill } }) },
        { id, choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] },
        { id, choices: [], usage },
      ]);
    } }).result();
  const withImage = await imageContinuation({ detail: true, onPayload: (payload) => structuredClone(payload) });
  assert.equal(withImage.stopReason, "stop");
  assert.deepEqual(withImage[key], { ...base, tokens: 130, sharedTokens: 103,
    prefillMs: 2600, prefillScope: "prompt", batchElapsedMs: 1830.5 });
  // A legacy worker supplies whole-prompt usage. A user image and a sidecar
  // rewritten by an extension also lack exact attribution to the tool batch.
  assert.equal((await imageContinuation({ detail: false }))[key], undefined);
  const image = { type: "image", mimeType: "image/png", data: "AA==" };
  const submitted = [...messages, { role: "user", timestamp: 4,
    content: [{ type: "text", text: "Attached image(s) from tool result:" }, image] }];
  assert.equal((await imageContinuation({ detail: true, submitted }))[key], undefined);
  assert.equal((await imageContinuation({ detail: true, onPayload: (payload) => {
    payload.messages.at(-1).content[1].image_url.url = "data:image/png;base64,AQ==";
    return payload;
  } }))[key], undefined);
});

test("a queued user message keeps its count and the tool result shows the shared prompt time", installed, async (t) => {
  const { SessionManager } = await mod("pi-coding-agent/dist/core/session-manager.js");
  const { InteractiveMode } = await mod("pi-coding-agent/dist/modes/interactive/interactive-mode.js");
  const { ToolExecutionComponent } = await mod("pi-coding-agent/dist/modes/interactive/components/tool-execution.js");
  const { UserMessageComponent } = await mod("pi-coding-agent/dist/modes/interactive/components/user-message.js");
  const { initTheme } = await mod("pi-coding-agent/dist/modes/interactive/theme/theme.js");
  const { stream } = await mod("pi-ai/dist/api/openai-completions.js");
  initTheme("dark", false);
  const directory = await mkdtemp(join(tmpdir(), "mixed-tool-prefill-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sessionManager = SessionManager.create(directory, join(directory, "sessions"));
  const toolCallId = "fixture-lookup";
  const owner = { role: "assistant", api: qwen4.api, provider: qwen4.provider, model: qwen4.id,
    stopReason: "toolUse", content: [{ type: "toolCall", id: toolCallId, name: "lookup", arguments: {} }], timestamp: 2 };
  const tool = { role: "toolResult", toolCallId, toolName: "lookup", isError: false,
    content: [{ type: "text", text: "Fixture result" }], timestamp: 3 };
  const user = { role: "user", content: "Summarize that result.", timestamp: 4 };
  trackQuerySource(user);
  const messages = [...context.messages, owner, tool, user];
  for (const message of messages) sessionManager.appendMessage(message);

  const toolCard = new ToolExecutionComponent("lookup", toolCallId, {}, {}, undefined,
    { mode: "regular", requestRender() {} }, directory);
  toolCard.updateResult({ ...tool, qwenToolElapsedMs: 6500 });
  const userCard = new UserMessageComponent(user.content);
  const live = { sessionManager, observedToolPrefills: new WeakSet(), toolResultCards: new WeakMap([[tool, toolCard]]),
    userQueryCards: new WeakMap([[user, userCard]]) };
  const saveQuery = createQueryPrefillRecorder({ appendEntry(type, data) {
    sessionManager.appendCustomEntry(type, data);
    InteractiveMode.prototype.applyQueryPrefill.call(live, data);
  } });

  const response = stream(qwen4, { ...context, messages }, { apiKey: "synthetic", maxRetries: 0, fetch: async (_url, init) => {
    const wire = JSON.parse(init.body).messages;
    assert.deepEqual(wire.slice(-3).map(row => row.role), ["assistant", "tool", "user"]);
    const id = "chatcmpl-mixed-tool-prefill";
    const usage = { prompt_tokens: 10330, completion_tokens: 0, total_tokens: 10330,
      prompt_tokens_details: { cached_tokens: 10000 },
      qwen_tool_prefill: { total_tokens: 330, prefix_tokens: 11, suffix_tokens: 17, shared_tokens: 2,
        tools: [{ tool_call_id: toolCallId, tokens: 300 }], prefill_ms: 409 },
      qwen_query_prefill: { messages: [{ message_index: wire.length - 1, tokens: 12 }], prefill_ms: 409 } };
    const frames = [
      { id, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }], usage },
      { id, choices: [{ index: 0, delta: { content: "Done." }, finish_reason: "stop" }] },
    ];
    return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n",
      { headers: { "Content-Type": "text/event-stream" } });
  } });
  for await (const event of response) {
    const message = event.partial ?? event.message;
    InteractiveMode.prototype.applyToolPrefill.call(live, message);
    saveQuery(message, live, user);
  }
  sessionManager.appendMessage(await response.result());
  const visible = (card) => card.render(105).map(row => stripVTControlCharacters(row).trim());
  assert.ok(visible(toolCard).includes("Tool Result 6.5s · 302 tok prefilled in 409ms (prompt)"));
  assert.ok(visible(userCard).includes("Message · 12 tok prefilled"));

  const reopened = SessionManager.open(sessionManager.getSessionFile());
  const entries = reopened.getBranch();
  const savedTool = entries.findLast(entry => entry.type === "message" && entry.message.role === "toolResult");
  const savedUser = entries.findLast(entry => entry.type === "message" && entry.message.role === "user");
  const reopenedCard = new UserMessageComponent(user.content);
  const replay = Object.assign(Object.create(InteractiveMode.prototype), {
    runtimeHost: { session: { sessionManager: reopened } }, chatContainer: { children: [] },
    userQueryCards: new WeakMap([[savedUser.message, reopenedCard]]),
    renderSessionItems(_items, _meta, _options, prefillByResult) {
      assert.equal(prefillByResult.get(savedTool.message)?.prefillMs, 409);
      assert.equal(prefillByResult.get(savedTool.message)?.prefillScope, "prompt");
    },
  });
  replay.renderSessionEntries(reopened.buildContextEntries());
  assert.ok(visible(reopenedCard).includes("Message · 12 tok prefilled"));
});

test("the installed SDK exposes actual query prefill before the first answer text", installed, async () => {
  const { stream } = await mod("pi-ai/dist/api/openai-completions.js");
  const key = Symbol.for("qwen-r9700:query-prefill:v1");
  const timingKey = Symbol.for("qwen-r9700:tool-cycle-provider:v1");
  const fetch = async (_url, init) => {
    const messages = JSON.parse(init.body).messages;
    assert.equal(messages.at(-1).content, context.messages[0].content);
    const id = "chatcmpl-query-prefill";
    const frames = [
      { id, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }], usage: {
        prompt_tokens: 300, completion_tokens: 0, total_tokens: 300,
        prompt_tokens_details: { cached_tokens: 100 },
        qwen_query_prefill: { messages: [{ message_index: messages.length - 1, tokens: 7 }] },
      } },
      { id, choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] },
      { id, choices: [], usage: { prompt_tokens: 300, completion_tokens: 1, total_tokens: 301 } },
    ];
    return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n",
      { headers: { "Content-Type": "text/event-stream" } });
  };
  const remote = { ...model, id: "synthetic", provider: "synthetic" };
  for (const target of [...timingModels.map(m => ({ ...m, baseUrl: "http://127.0.0.1:18080/v1" })), remote]) {
    const response = stream(target, context, { apiKey: "synthetic", fetch, maxRetries: 0,
      onPayload: (payload) => {
        assert.equal(Object.hasOwn({ ...payload }, timingKey), target !== remote, target.provider);
      } });
    let early = false;
    for await (const event of response) {
      if (event.type === "usage_update" && !event.partial.content.length) {
        assert.equal(event.partial[key]?.[0]?.message, context.messages[0], target.provider);
        assert.equal(event.partial[key]?.[0]?.tokens, 7);
        early = true;
      }
      if (event.type === "text_delta") assert.equal(early, true, target.provider);
    }
    assert.equal(early, true, target.provider);
    assert.equal((await response.result())[key]?.[0]?.tokens, 7);
  }
});

test("the installed SDK emits opted-in Qwen4 prompt progress before output", installed, async () => {
  const { stream } = await mod("pi-ai/dist/api/openai-completions.js");
  const key = Symbol.for("qwen-r9700:prompt-progress:v1");
  const header = { id: "chatcmpl-legacy-prefill", object: "chat.completion.chunk", created: 100,
    model: qwen4.id, system_fingerprint: "radiance-2.6.0" };
  const role = { index: 0, delta: { role: "assistant", content: "" }, finish_reason: null };
  const sample = { total: 1024, cache: 512, processed: 640, time_ms: 250 };
  const frames = [
    { ...header, choices: [role] },
    { ...header, choices: [role], prompt_progress: sample },
    { ...header, choices: [role], prompt_progress: { ...sample, cache: 800 } },
    { ...header, choices: [{ index: 0, delta: { content: "Synthetic answer" }, finish_reason: null }] },
    { ...header, choices: [role], prompt_progress: { ...sample, processed: 1024, time_ms: 500 } },
    { ...header, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    { ...header, choices: [], usage: { prompt_tokens: 1024, completion_tokens: 2, total_tokens: 1026 } },
  ];
  const body = frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n";

  for (const optedIn of [true, false]) {
    const response = stream(qwen4, context, {
      apiKey: "synthetic", maxRetries: 0,
      onPayload: optedIn ? (payload) => ({ ...payload, return_progress: true }) : undefined,
      fetch: async (_url, init) => {
        assert.equal(JSON.parse(init.body).return_progress, optedIn ? true : undefined);
        return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
      },
    });
    const events = [];
    for await (const event of response) {
      if (Object.hasOwn(event, key)) {
        assert.equal(event.type, "usage_update");
        assert.equal(Object.hasOwn(event.partial, key), false);
        events.push(event[key]);
      }
      if (event.type === "text_delta") events.push(event.type);
    }
    assert.deepEqual(events, optedIn ? [sample, "text_delta"] : ["text_delta"]);
    const message = await response.result();
    assert.equal(message.stopReason, "stop");
    assert.equal(Object.hasOwn(message, key), false);
    assert.doesNotMatch(JSON.stringify(message), /prompt_progress/);
    assert.equal(message.usage.output, 2);
  }
});

const timingModels = [...managedChats].map(([provider, { id }]) => ({ ...model, provider, id }));
timingModels.push({ ...model, provider: "future-managed", id: "next-engine" });
for (const target of timingModels) {
  test(`Pi updates message and tool receipts while streaming and persists final timings (${target.provider})`,
    installed, (t) => exerciseTimingReceipts(t, target));
}

for (const [provider, profile] of managedChats) {
  if (profile.capabilities.telemetry !== "usage-stream") continue;
  for (const baseUrl of profile.baseUrls) {
    test(`installed stream renders the Qwen4 rate, round and acceptance line (${provider} · ${baseUrl})`,
      installed, t => exerciseStreamStats(t, { ...model, provider, id: profile.id, baseUrl }));
  }
}

async function exerciseStreamStats(t, target) {
  const { stream } = await mod("pi-ai/dist/api/openai-completions.js");
  const { default: progress } = await import("../integrations/pi/qwen-progress.mjs");
  const { streamGenerationStats } = await import("../integrations/pi/qwen-transport-diagnostics.mjs");
  const { default: installMetrics } = await import("../integrations/pi/qwen-response-metrics.mjs");
  const metrics = new Map();
  installMetrics({ on: (key, fn) => metrics.set(key, fn) });
  const listeners = new Map(), working = [];
  const ctx = { mode: "tui", model: target, getContextUsage: () => ({ tokens: 100 }), ui: { setWorkingMessage: text => working.push(text), setStatus() {} } };
  progress({ on: (key, fn) => listeners.set(key, fn), registerCommand() {} },
    { scheduler: { read: () => ({ available: false }) } });
  t.after(() => listeners.get("session_shutdown")({}, ctx));
  const id = "chatcmpl-rounds";
  const { promptProgress, limitations } = managedChats.get(target.provider).capabilities;
  const frames = [1, 2, 3].map(n => ({
    id, choices: [{ index: 0, delta: { content: "a" }, finish_reason: null }],
    usage: { qwen_generated_blocks: [{ kind: "text", tokens: n }], completion_tokens: n, prompt_tokens: 100, total_tokens: 100 + n, prompt_tokens_details: { cached_tokens: 85 } },
  }));
  if (!limitations.speculativeDecoding) {
    const stats = { last_round_ms: 28.375, acceptance_rate_3s: 0.7 };
    if (promptProgress) frames[1].usage.aimgr = {
      schema: "urn:aimgr:chat-usage:v1", request: id, completion_tokens: 2, generated_blocks: frames[1].usage.qwen_generated_blocks, ...stats,
    };
    else frames[1].usage.qwen_generation_stats = stats;
  }
  frames.push({ id, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
  const response = stream(target, context, { apiKey: "synthetic", maxRetries: 0,
    onPayload: payload => listeners.get("before_provider_request")({ payload }, ctx),
    fetch: async (_url, init) => {
      assert.equal(JSON.parse(init.body).stream_options?.continuous_usage_stats, true);
      return new Response(frames.map(row => "data: " + JSON.stringify(row) + "\n\n").join("") + "data: [DONE]\n\n",
        { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  let seen;
  const liveCounts = [];
  metrics.get("message_start")({ message: { role: "assistant" } }, ctx);
  for await (const update of response) {
    if (!update.partial) continue;
    const event = { message: update.partial, assistantMessageEvent: update };
    listeners.get("message_update")(event, ctx);
    metrics.get("message_update")(event, ctx);
    const counts = update[Symbol.for("qwen-r9700:generated-block-tokens:v1")];
    if (counts?.text) {
      liveCounts.push(counts.text);
      assert.match(working.at(-1), /tok/);
    }
    assert.equal(event.message.qwenResponseMetrics, undefined, "only the spinner reports an in-progress answer");
    if (streamGenerationStats(update.partial)?.last_round_ms) seen = working.at(-1);
  }
  assert.equal((await response.result()).stopReason, "stop", (await response.result()).errorMessage);
  assert.deepEqual(liveCounts, [1, 2, 3]);
  const saved = metrics.get("message_end")({ message: await response.result() }, ctx).message;
  assert.deepEqual(saved.qwenResponseMetrics.blocks.map(block => block.tokens), [3]);
  if (limitations.speculativeDecoding) {
    assert.ok(working.some(line => line.includes("tok")));
    assert.ok(working.every(line => !line.includes("acceptance")));
  } else assert.match(seen, /tok • measuring t\/s • round 28\.4 ms • acceptance 70\.0% • first data/);
  assert.doesNotMatch(JSON.stringify(await response.result()), /draft_n|last_round_ms|acceptance_rate_3s/);
}

async function exerciseTimingReceipts(t, target) {
  const { createAgentSession } = await mod("pi-coding-agent/dist/core/sdk.js");
  const { SettingsManager } = await mod("pi-coding-agent/dist/core/settings-manager.js");
  const { SessionManager } = await mod("pi-coding-agent/dist/core/session-manager.js");
  const { DefaultResourceLoader } = await mod("pi-coding-agent/dist/core/resource-loader.js");
  const { InteractiveMode } = await mod("pi-coding-agent/dist/modes/interactive/interactive-mode.js");
  const { AssistantMessageComponent } = await mod("pi-coding-agent/dist/modes/interactive/components/assistant-message.js");
  const { UserMessageComponent } = await mod("pi-coding-agent/dist/modes/interactive/components/user-message.js");
  const { initTheme, getMarkdownTheme } = await mod("pi-coding-agent/dist/modes/interactive/theme/theme.js");
  const { Text, TuiMainScreen } = await mod("pi-tui/dist/index.js");
  const { stream } = await mod("pi-ai/dist/api/openai-completions.js");
  const directory = await mkdtemp(join(tmpdir(), "tool-cycle-sdk-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const extension = join(directory, "trace.mjs");
  const logs = join(directory, "numeric");
  await writeFile(extension, [
    'import install from ' + JSON.stringify(resolve("integrations/pi/qwen-progress.mjs")) + ';',
    'import { createToolCycleTiming } from ' + JSON.stringify(resolve("integrations/pi/qwen-tool-cycle-timing.mjs")) + ';',
    'import { createToolCycleRecorder } from ' + JSON.stringify(resolve("integrations/pi/qwen-tool-cycle-recorder.mjs")) + ';',
    'export default function (pi) {',
    '  const recorder = createToolCycleRecorder({ directory: ' + JSON.stringify(logs) + ' });',
    '  const timing = createToolCycleTiming({ recorder, registeredToolNames: () => ["fixture_tool"] });',
    '  install(pi, { scheduler: { read: () => ({ available: false }) }, cycleTiming: timing });',
    '  pi.registerTool({ name: "fixture_tool", label: "Fixture", description: "Synthetic test tool",',
    '    parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },',
    '    execute: async () => ({ content: [{ type: "text", text: "SYNTHETIC_PRIVATE_TOOL_RESULT" }], details: {} }) });',
    '}',
  ].join("\n"));
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }, { projectTrusted: true });
  const resourceLoader = new DefaultResourceLoader({ cwd: directory, agentDir: directory, settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    additionalExtensionPaths: [resolve("integrations/pi/qwen-response-metrics.mjs"), extension], systemPrompt: "Synthetic tool cycle fixture." });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const localModel = { ...target, baseUrl: "http://127.0.0.1:1/v1" };
  const nonces = [];
  const ids = ["synthetic-tool-call-0", "synthetic-tool-call-1"];
  const clockId = "5".repeat(32);
  const startupTiming = { version: 1, body_to_sink_ms: 2, sink_to_admit_ms: 5,
    admit_to_prompt_ready_ms: 3, sink_to_first_token_ms: 8, disk_wait_ms: 4 };
  const longReasoning = Array.from({ length: 60 }, (_, i) => `SYNTHETIC_PRIVATE_PRE_TOOL_REASONING ${i}.`).join("\n\n");
  const fetch = async (_url, init) => {
    assert.doesNotMatch(init.body, /qwenResponseMetrics|qwen_generated_blocks|qwen-query-prefill|qwen_query_prefill|overheadMs|clockId|clock_id|qwen_tool_batch_start/);
    const wire = JSON.parse(init.body).messages;
    nonces.push(new Headers(init.headers).get("x-qwen-timing-id"));
    const firstRequest = nonces.length === 1;
    if (firstRequest) await delay(20);
    const id = "chatcmpl-synthetic-" + nonces.length;
    const chunk = (delta, finish_reason = null) => ({ id, choices: [{ index: 0, delta, finish_reason }] });
    const call = (index) => ({ index, id: ids[index], type: "function", function: {
      name: "fixture_tool", arguments: '{"query":"SYNTHETIC_PRIVATE_TOOL_ARGUMENT"}',
    } });
    const frames = firstRequest ? [{ ...chunk({ role: "assistant" }), usage: {
      prompt_tokens: 100000, completion_tokens: 0, total_tokens: 100000,
      prompt_tokens_details: { cached_tokens: 99900 },
      qwen_query_prefill: { messages: [{ message_index: wire.length - 1, tokens: 42 }], prefill_ms: 3 },
    } }, { id, choices: [], usage: { prompt_tokens: 100000, completion_tokens: 1, total_tokens: 100001,
      qwen_request_timing: startupTiming } }, chunk({ reasoning_content: longReasoning }),
      { ...chunk({ tool_calls: [call(0)] }), usage: { prompt_tokens: 100000, completion_tokens: 27, total_tokens: 100027,
        qwen_generated_blocks: [{ kind: "reasoning", tokens: 12 }, { kind: "tool", index: 0, tokens: 11 }] } },
      chunk({ tool_calls: [call(1)] }, "tool_calls"),
      { id, choices: [], usage: { prompt_tokens: 100000, completion_tokens: 43, total_tokens: 100043,
        qwen_tool_batch_start: { clock_id: clockId, started_ms: 1500, call_count: 2 },
        qwen_request_timing: { ...startupTiming, last_token_to_final_usage_ms: 2 },
        qwen_generated_blocks: [{ kind: "reasoning", tokens: 12 },
          { kind: "tool", index: 0, tokens: 11, elapsed_ms: 89 }, { kind: "tool", index: 1, tokens: 15, elapsed_ms: 106 }] } }] : [
      { ...chunk({ role: "assistant", content: "" }), usage: {
        prompt_tokens: 100800, completion_tokens: 0, total_tokens: 100800,
        prompt_tokens_details: { cached_tokens: 100000 }, qwen_tool_prefill: {
          total_tokens: 800, prefix_tokens: 200, shared_tokens: 25, prefill_ms: 2599.593,
          clock_id: clockId, prefill_started_ms: 2375,
          tools: [{ tool_call_id: ids[0], tokens: 100 }, { tool_call_id: ids[1], tokens: 475 }] },
      } },
      { ...chunk({ reasoning_content: "SYNTHETIC_PRIVATE_REASONING" }),
        usage: { prompt_tokens: 100800, completion_tokens: 8, total_tokens: 100808,
          qwen_generated_blocks: [{ kind: "reasoning", tokens: 8 }] } },
      { ...chunk({ content: "SYNTHETIC_PRIVATE_ANSWER" }),
        usage: { prompt_tokens: 100800, completion_tokens: 32, total_tokens: 100832,
          qwen_generated_blocks: [{ kind: "reasoning", tokens: 15 }] } },
      ...[12, 18].map(tokens => ({
        ...chunk({ content: "." }),
        usage: { prompt_tokens: 100800, completion_tokens: 32 + tokens, total_tokens: 100832 + tokens,
          qwen_generated_blocks: [{ kind: "reasoning", tokens: 15 }, { kind: "text", tokens }] },
      })),
      { ...chunk({}, "stop"),
        usage: { prompt_tokens: 100800, completion_tokens: 61, total_tokens: 100861,
          qwen_generated_blocks: [{ kind: "reasoning", tokens: 15 }, { kind: "text", tokens: 24 }] } },
    ];
    if (target.provider !== model.provider) {
      // Qwen4 includes cache counts in each usage frame. Keep the legacy
      // fixture sparse so it still checks carry-forward of omitted counts.
      for (const { usage } of frames) {
        if (usage) usage.prompt_tokens_details ??= { cached_tokens: firstRequest ? 99900 : 100000 };
      }
    }
    return new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n",
      { headers: { "Content-Type": "text/event-stream" } });
  };
  const modelRuntime = { getModel: () => localModel, getAvailableSnapshot: () => [localModel], hasConfiguredAuth: () => true,
    isUsingOAuth: () => false, getAuth: async () => ({ auth: { apiKey: "synthetic" }, env: {} }),
    streamSimple: (m, context, options) => stream(m, context, { ...options, apiKey: "synthetic", fetch, maxRetries: 0 }) };
  const sessionManager = SessionManager.create(directory, join(directory, "sessions"));
  const { session } = await createAgentSession({ cwd: directory, agentDir: directory, model: localModel, modelRuntime,
    resourceLoader, sessionManager, settingsManager, tools: ["fixture_tool"] });
  t.after(() => session.dispose());
  await session.bindExtensions({ uiContext: { notify: () => {} } });
  const updatedCards = [];
  const batchSummaries = [];
  const generatedToolCalls = [];
  let cardsAtReasoningStart;
  let batchAtReasoningStart;
  let queryAtFirstReasoningStart;
  let archivedMessageFooter;
  let queryReceiptsAtFirstAssistantEnd;
  const liveBlocks = [];
  let metricsAtAnswerStart;
  let reasoningMetricsWhileAnswerStreams;
  const live = { sessionManager, observedToolPrefills: new WeakSet(), toolResultCards: new WeakMap(),
    userQueryCards: new WeakMap() };
  initTheme("dark", false);
  const writes = [];
  const ui = new TuiMainScreen({ columns: 105, rows: 24, write: (bytes) => writes.push(bytes), hideCursor() {}, showCursor() {} });
  const assistantCard = new AssistantMessageComponent(undefined, false, getMarkdownTheme());
  const prompt = "SYNTHETIC_PRIVATE_PROMPT";
  const messagePrefix = "Message · 42 tok prefilled in 3ms (prompt)";
  session.subscribe((event) => {
    const update = event.assistantMessageEvent;
    if (event.type === "message_start" && event.message.role === "user") {
      const card = new UserMessageComponent(prompt);
      live.userQueryCards.set(event.message, card);
      ui.addChild(card);
      ui.addChild(assistantCard);
      ui.addChild(new Text("Editor", 0, 0));
      ui.renderNow();
    }
    if (event.type === "entry_appended" && event.entry.customType === "qwen-query-prefill-v1") {
      InteractiveMode.prototype.applyQueryPrefill.call(live, event.entry.data);
      ui.renderNow();
    }
    if (update?.type === "thinking_delta" && nonces.length === 1) {
      assistantCard.updateContent(update.partial ?? event.message, true);
      ui.renderNow();
      const archive = ui.previousLines.slice(0, ui.previousViewportTop).map(row => stripVTControlCharacters(row).trim());
      archivedMessageFooter = archive.find(row => row.startsWith(messagePrefix));
    }
    if (update?.type === "toolcall_end") {
      const id = event.message.content[update.contentIndex].id;
      generatedToolCalls.push(event.message.qwenResponseMetrics?.toolCalls?.find(call => call.id === id));
    }
    if (event.type === "message_end" && event.message.role === "toolResult") {
      const id = event.message.toolCallId;
      live.toolResultCards.set(event.message, {
        setPrefilledTokens: (tokens, batchSize, sharedTokens, prefillMs) => {
          assert.equal(prefillMs, undefined, "batch timing belongs to the summary");
          updatedCards.push({ id, tokens, batchSize, sharedTokens });
        },
        setBatchPrefill: (summary) => { if (summary) batchSummaries.push({ id, ...summary }); },
      });
    }
    if (event.type === "message_end" && event.message.role === "assistant" && nonces.length === 1) {
      queryReceiptsAtFirstAssistantEnd = sessionManager.getBranch().filter(entry => entry.customType === "qwen-query-prefill-v1");
    }
    if (event.assistantMessageEvent?.type === "thinking_start") {
      cardsAtReasoningStart = updatedCards.slice();
      batchAtReasoningStart = batchSummaries.slice();
      if (nonces.length === 1) {
        queryAtFirstReasoningStart = sessionManager.getBranch().findLast(entry => entry.customType === "qwen-query-prefill-v1");
      }
    }
    if (event.assistantMessageEvent?.type === "text_start") metricsAtAnswerStart = event.message.qwenResponseMetrics;
    const blockCounts = update?.[Symbol.for("qwen-r9700:generated-block-tokens:v1")];
    if (nonces.length === 2 && blockCounts) {
      assistantCard.updateContent(event.message, true);
      liveBlocks.push({ tokens: blockCounts.text ?? blockCounts.reasoning,
        rows: assistantCard.render(180).map(row => stripVTControlCharacters(row).trim()) });
    }
    if (metricsAtAnswerStart && blockCounts?.reasoning === 15 && blockCounts.text === undefined) {
      reasoningMetricsWhileAnswerStreams = event.message.qwenResponseMetrics?.blocks[0];
    }
    if (event.type === "message_update" || event.type === "message_end") {
      InteractiveMode.prototype.applyToolPrefill.call(live, event.assistantMessageEvent?.partial ?? event.message);
    }
  });
  await session.prompt(prompt);
  await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  assert.equal(session.agent.state.errorMessage, undefined);
  assert.equal(nonces.length, 2);
  const [file] = await readdir(logs);
  const persisted = await readFile(join(logs, file), "utf8");
  const [toolTurn, continuation] = persisted.trim().split("\n").map(JSON.parse);
  assert.equal(toolTurn.outcome, "toolUse");
  assert.equal(toolTurn.tools[0].name, "fixture_tool");
  assert.equal(toolTurn.tools[0].outcome, "success");
  for (const duration of [toolTurn.tools[0].phases.executeMs, toolTurn.tools[0].persistenceMs,
    toolTurn.tools[0].dispatch.extensionMs, toolTurn.continuationGateMs, continuation.provider.preparation.transformMs]) {
    assert.ok(Number.isFinite(duration) && duration >= 0);
  }
  assert.ok(toolTurn.provider.arguments.finalCount > 0);
  assert.equal(continuation.cycle_id, toolTurn.cycle_id);
  assert.equal(continuation.previous_response, toolTurn.response);
  assert.equal(continuation.continuation.firstOutputObserved, true);
  assert.equal(toolTurn.provider.serverPhases.cacheRestoreMs, 4);
  assert.ok(toolTurn.clientTimeline.submissionMs >= 0);
  assert.equal(continuation.clientTimeline.startMs, toolTurn.clientTimeline.endMs);
  const timeline = continuation.clientTimeline;
  assert.ok(Math.abs(Object.values(timeline.cyclePhaseMs).reduce((sum, ms) => sum + ms, 0) - timeline.cycleElapsedMs) < 0.01);
  assert.equal(continuation.provider.attempts[0].idSha256, createHash("sha256").update(nonces[1]).digest("hex"));
  assert.doesNotMatch(persisted, /SYNTHETIC_PRIVATE|synthetic-tool-call|chatcmpl-synthetic/);
  const reopened = SessionManager.open(sessionManager.getSessionFile());
  const entries = reopened.getBranch();
  const toolResults = entries.filter((entry) => entry.type === "message" && entry.message.role === "toolResult");
  const assistant = entries.filter((entry) => entry.type === "message" && entry.message.role === "assistant");
  const user = entries.find((entry) => entry.type === "message" && entry.message.role === "user");
  const queryReceipts = entries.filter(entry => entry.customType === "qwen-query-prefill-v1");
  assert.equal(queryReceipts.length, 2);
  const query = { entryId: user.id, tokens: 42, prefillMs: 3, prefillScope: "prompt" };
  assert.deepEqual(queryReceipts[0].data, { version: 1, queries: [query] });
  const { overheadMs } = queryReceipts[1].data.queries[0];
  assert.deepEqual(queryReceipts[1].data, { version: 1, queries: [{ ...query, overheadMs }] });
  const formattedOverhead = overheadMs < 1000 ? `${Math.round(overheadMs)}ms` : `${(overheadMs / 1000).toFixed(1)}s`;
  assert.equal(archivedMessageFooter, `${messagePrefix} · ${formattedOverhead} overhead`);
  assert.ok(!writes.join("").includes("\x1b[3J"), "the Message timing update must preserve terminal scrollback");
  assert.equal(queryReceipts[1].id, queryAtFirstReasoningStart?.id);
  const { startMs, points, preparation, serverPhases } = toolTurn.provider;
  const elapsedToFirstOutput = startMs + points.firstOutput - preparation.startMs;
  const expectedOverhead = toolTurn.clientTimeline.submissionMs + elapsedToFirstOutput -
    serverPhases.prefillMs - serverPhases.cacheRestoreMs;
  // The diagnostic rounds each boundary to tenths of a millisecond and observes agent_start in a separate extension.
  assert.ok(overheadMs > 0 && Math.abs(overheadMs - expectedOverhead) <= 0.3,
    `message overhead ${overheadMs}ms must match ${expectedOverhead}ms after measured prefill and cache restore`);
  assert.equal(serverPhases.lastTokenToUsageMs, 2, "final accounting still enriches the completed request");
  assert.deepEqual(queryReceipts, queryReceiptsAtFirstAssistantEnd, "the tool continuation leaves the message receipt intact");
  assert.equal(assistant.length, 2);
  assert.deepEqual(assistant[0].message.qwenResponseMetrics.blocks.map(row => row.index), [0]);
  assert.equal(assistant[0].message.qwenResponseMetrics.total, undefined);
  const toolCalls = assistant[0].message.qwenResponseMetrics.toolCalls;
  assert.deepEqual(toolCalls, generatedToolCalls, "tool call generation metrics are available at the live boundary and survive reload");
  assert.deepEqual(toolCalls.map(call => [call.id, call.tokens, call.exact]), [[ids[0], 11, true], [ids[1], 15, true]]);
  assert.ok(toolCalls.every(call => Number.isFinite(call.elapsedMs) && call.elapsedMs >= 0));
  assert.deepEqual(liveBlocks.map(frame => frame.tokens), [8, 15, 12, 18, 24]);
  for (const { tokens, rows } of liveBlocks) {
    assert.ok(!rows.some(row => /^Answer /.test(row)), "a running count must not print an Answer summary");
    assert.equal(rows.filter(row => /^Reasoning /.test(row)).length, tokens === 8 ? 0 : 1);
  }
  assert.equal(metricsAtAnswerStart?.blocks.length, 1);
  assert.equal(metricsAtAnswerStart.blocks[0].index, 0);
  assert.equal(reasoningMetricsWhileAnswerStreams?.tokens, 15);
  assert.equal(reasoningMetricsWhileAnswerStreams?.exact, true);
  assert.equal(assistant[0].message.qwenResponseMetrics.blocks[0].tokens, 12);
  const final = assistant[1].message.qwenResponseMetrics;
  assert.deepEqual(final.blocks.map(row => [row.index, row.tokens, row.exact]), [
    [0, 15, true],
    [1, 24, true],
  ]);
  assert.equal(final.total.tokens, 104);
  assert.equal(final.total.estimated, undefined);
  assert.equal(final.total.prefilledTokens, 642, "saved turn counts 42 query tokens and 600 tool-batch tokens");
  assert.equal(final.total.prefillMs, 2602.593, "wall prefill still covers both complete requests");
  assert.equal(Object.hasOwn(final.total, "messagePrefilledTokens"), false);
  assert.equal(final.total.prefillEstimated, undefined);
  assert.ok(final.total.elapsedMs >= final.blocks[0].elapsedMs + final.blocks[1].elapsedMs);
  assert.deepEqual(toolResults.map(({ message }) => [message.toolCallId, message.isError, message.content]),
    ids.map(id => [id, false, [{ type: "text", text: "SYNTHETIC_PRIVATE_TOOL_RESULT" }]]));
  assert.deepEqual(updatedCards, [
    { id: ids[0], tokens: 100, batchSize: 1, sharedTokens: undefined },
    { id: ids[1], tokens: 475, batchSize: 1, sharedTokens: 25 },
  ]);
  assert.deepEqual(cardsAtReasoningStart, updatedCards);
  const toolsMs = toolResults.at(-1).message.qwenToolBatchExecutionMs;
  assert.ok(Number.isFinite(toolsMs) && toolsMs >= 0);
  assert.equal(assistant[0].message.qwenResponseMetrics.toolWritingMs, 195);
  const summary = { elapsedMs: 2599.593, toolTokens: 600, batchElapsedMs: 875, toolsMs, writingMs: 195 };
  assert.deepEqual(batchSummaries, [{ id: ids[1], ...summary }]);
  assert.deepEqual(batchAtReasoningStart, batchSummaries);
  assert.deepEqual(entries.filter((entry) => entry.qwenToolPrefill).map((entry) => entry.qwenToolPrefill), [
    { toolResultEntryId: toolResults.at(-1).id, tokens: 600, batchSize: 2, sharedTokens: 25,
      prefillMs: summary.elapsedMs, prefillScope: "prompt", batchElapsedMs: 875, toolsMs, writingMs: 195, toolTokens: [
      { toolCallId: ids[0], tokens: 100, toolResultEntryId: toolResults[0].id },
      { toolCallId: ids[1], tokens: 475, toolResultEntryId: toolResults[1].id },
    ] },
  ]);
  assert.doesNotMatch(JSON.stringify(reopened.buildSessionContext().messages), /qwenToolPrefill|toolResultEntryId|overheadMs|clockId|clock_id|startedMs/);
  // Assert actual TUI labels as well as the session metadata. In particular
  // a block with tokens but no exact flag silently loses its count.
  const { ToolExecutionComponent } = await mod("pi-coding-agent/dist/modes/interactive/components/tool-execution.js");
  const rendered = card => card.render(180).map(row => stripVTControlCharacters(row).trim()).join("\n");
  const cards = assistant.map(({ message }) => {
    const card = new AssistantMessageComponent(undefined, false, getMarkdownTheme());
    card.updateContent(message, false);
    return rendered(card);
  });
  assert.match(cards[0], /Reasoning [^\n]+ · 12 tok/);
  assert.match(cards[1], /Reasoning [^\n]+ · 15 tok/);
  assert.equal(cards[1].match(/^Answer /gm)?.length, 1);
  assert.match(cards[1], /Answer [^\n]+ · 24 tok/);
  assert.match(cards[1], /104 generated · 642 prefilled/);
  const reopenedCard = new UserMessageComponent(prompt);
  const replay = Object.assign(Object.create(InteractiveMode.prototype), {
    runtimeHost: { session: { sessionManager: reopened } },
    chatContainer: { children: [] },
    userQueryCards: new WeakMap([[user.message, reopenedCard]]),
    renderSessionItems(_messages, _messageMeta, _options, prefillByResult) {
      const first = prefillByResult.get(toolResults[0].message);
      const last = prefillByResult.get(toolResults[1].message);
      assert.equal(first?.tokens, 100);
      assert.equal(first?.batchPrefill, undefined);
      assert.equal(last?.tokens, 475);
      assert.equal(last?.sharedTokens, 25);
      assert.deepEqual(last?.batchPrefill, summary);
      for (const [i, row] of [first, last].entries()) {
        const card = new ToolExecutionComponent("fixture_tool", ids[i], {}, {}, undefined,
          { mode: "regular", requestRender() {} }, directory);
        card.setCallTiming(toolCalls[i]);
        card.updateResult({ ...toolResults[i].message, qwenToolElapsedMs: 100 });
        card.setPrefilledTokens(row.tokens, row.batchSize, row.sharedTokens, row.prefillMs, row.prefillScope, row.batchMember);
        if (row.batchPrefill) card.setBatchPrefill(row.batchPrefill);
        const lines = rendered(card);
        assert.match(lines, i ? /Tool Call .* · 15 tok/ : /Tool Call .* · 11 tok/);
        assert.match(lines, i ? /Tool Result .* · 500 tok/ : /Tool Result .* · 100 tok/);
        if (i) assert.match(lines, /600 tok prefilled in/);
      }
    },
  });
  replay.renderSessionEntries(reopened.buildContextEntries());
  assert.ok(reopenedCard.render(105).map(row => stripVTControlCharacters(row).trim()).includes(archivedMessageFooter));
}

test("transport report survives session persistence and expands outside model context", installed, async (t) => {
  const { createAgentSession } = await mod("pi-coding-agent/dist/core/sdk.js");
  const { SettingsManager } = await mod("pi-coding-agent/dist/core/settings-manager.js");
  const { SessionManager } = await mod("pi-coding-agent/dist/core/session-manager.js");
  const { DefaultResourceLoader } = await mod("pi-coding-agent/dist/core/resource-loader.js");
  const { CustomEntryComponent } = await mod("pi-coding-agent/dist/modes/interactive/components/custom-entry.js");
  const { initTheme } = await mod("pi-coding-agent/dist/modes/interactive/theme/theme.js");
  const { stream } = await mod("pi-ai/dist/api/openai-completions.js");
  initTheme("dark", false);
  const directory = await mkdtemp(join(tmpdir(), "pi-connection-sdk-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const extension = join(directory, "errors.ts");
  const backendEvidence = { schema: "urn:qwen-r9700:backend-error:v1", status: "unavailable", incident: null,
    backend: { ready: true, running: true }, diagnosis: { kind: "host_restarted",
      summary: "AI host restarted during this request. Boot reported a fatal CPU error on CPU 9.",
      recovery: "Check /backend status, then restart Pi to recreate its connection." } };
  await writeFile(extension, `import { Text } from "@earendil-works/pi-tui";
import { installRadianceErrors } from ${JSON.stringify(resolve("integrations/pi/qwen-radiance-errors.mjs"))};
export default function (pi) { installRadianceErrors(pi, { Text, probe: async () => (${JSON.stringify(backendEvidence)}) }); }
`);
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }, { projectTrusted: true });
  const resourceLoader = new DefaultResourceLoader({ cwd: directory, agentDir: directory, settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    additionalExtensionPaths: [extension], systemPrompt: "Synthetic connection failure fixture." });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const modelRuntime = { getModel: () => model, getAvailableSnapshot: () => [model], hasConfiguredAuth: () => true,
    isUsingOAuth: () => false, getAuth: async () => ({ auth: { apiKey: "synthetic" }, env: {} }),
    streamSimple: (m, context, options) => stream(m, context, { ...options, apiKey: "synthetic", fetch: fetchTimeout, maxRetries: 0 }) };
  const sessionManager = SessionManager.create(directory, join(directory, "sessions"));
  const { session } = await createAgentSession({ cwd: directory, agentDir: directory, model, modelRuntime,
    resourceLoader, sessionManager, settingsManager, tools: [] });
  t.after(() => session.dispose());
  const events = [];
  session.subscribe((event) => events.push(event));
  await session.bindExtensions({ uiContext: { notify: () => {} } });
  await session.prompt("Synthetic request.");
  const saved = (await readFile(sessionManager.getSessionFile(), "utf8")).trim().split("\n").map(JSON.parse);
  const entries = saved.filter((entry) => entry.type === "custom" && entry.customType === TRANSPORT_ERROR_ENTRY);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].data.causes[1].code, "UND_ERR_CONNECT_TIMEOUT");
  assert.doesNotMatch(JSON.stringify(saved), /SYNTHETIC_PRIVATE/);
  const reopened = SessionManager.open(sessionManager.getSessionFile());
  assert.doesNotMatch(JSON.stringify(reopened.buildSessionContext().messages), /UND_ERR_CONNECT_TIMEOUT|transport-error|fixture.invalid|fatal CPU error/);
  const errorIndex = events.findIndex((event) => event.type === "message_end" && event.message.role === "assistant");
  assert.ok(events.findIndex((event) => event.type === "entry_appended") > errorIndex);
  const renderer = resourceLoader.getExtensions().extensions.find((ext) => ext.entryRenderers?.has(TRANSPORT_ERROR_ENTRY)).entryRenderers.get(TRANSPORT_ERROR_ENTRY);
  const component = new CustomEntryComponent(entries[0], renderer);
  assert.match(component.render(100).join("\n"), /ctrl\+o to expand/);
  assert.match(component.render(100).join("\n"), /AI host restarted/);
  assert.match(component.render(100).join("\n"), /restart Pi/);
  component.setExpanded(true);
  assert.match(component.render(100).join("\n"), /Underlying cause chain/);
});

if (process.env.AIMGR_GATE_STREAMS) {
  for (const [provider, entry] of managedChats) {
    if (entry.capabilities.managedConnection !== "aimgr-chat" || entry.worker === "qwen38") continue;
    test("gateway receipts for " + entry.worker, installed, async () => {
      const { stream } = await mod("pi-ai/dist/api/openai-completions.js");
      const target = { ...model, id: entry.id, provider: entry.provider ?? provider, baseUrl: entry.baseUrls[0] };
      const dir = process.env.AIMGR_GATE_STREAMS;
      const relay = join(dir, entry.worker + ".relay.sse");
      const raw = await readFile(process.env.AIMGR_GATE_MODE === "relay"
        ? relay : join(dir, entry.worker + ".sse"), "utf8");
      // The canonical stream must stand on its own in both client configurations.
      const wire = raw.split("\n").map(line => {
        if (!line.startsWith("data: {")) return line;
        const frame = JSON.parse(line.slice(5));
        delete frame.timings;
        for (const key of Object.keys(frame.usage ?? {})) if (key.startsWith("qwen_")) delete frame.usage[key];
        return "data: " + JSON.stringify(frame);
      }).join("\n");
      const { PROMPT_PROGRESS, streamGenerationStats, streamKvCache } = await import("../integrations/pi/qwen-transport-diagnostics.mjs");
      const response = stream(target, context, { apiKey: "synthetic", maxRetries: 0,
        onPayload: payload => ({ ...payload, return_progress: true }),
        fetch: async () => new Response(wire, { headers: { "Content-Type": "text/event-stream" } }),
      });
      const key = Symbol.for("qwen-r9700:generated-block-tokens:v1");
      let receipt, progress, stats, kv;
      for await (const event of response) {
        receipt = event.partial?.[key] ?? receipt;
        progress ??= event[PROMPT_PROGRESS];
        stats ??= streamGenerationStats(event.partial);
        kv ??= streamKvCache(event.partial);
      }
      assert.deepEqual(progress, { total: 10, cache: 0, processed: 6, time_ms: 3 });
      if (entry.capabilities.limitations.speculativeDecoding) assert.equal(stats, undefined);
      else assert.deepEqual(stats, { last_round_ms: 10, acceptance_rate_3s: 0.5 });
      if (wire.includes('"kv_cache"')) assert.deepEqual(kv, { gpu_tokens: 6, ram_tokens: 4 });
      const final = await response.result();
      assert.equal(final.usage.output, 12, final.errorMessage);
      assert.equal(final.content.find(block => block.type === "toolCall")?.arguments?.x, 1);
      assert.deepEqual(receipt, { reasoning: 3, text: 2, tools: [{ id: "t", tokens: 7 }] });
      const capture = join(dir, entry.worker + ".capture.json");
      if (existsSync(capture)) {
        const runs = JSON.parse(await readFile(capture, "utf8"));
        for (const step of ["answer", "warm", "tool", "continuation"]) {
          const raw = await readFile(join(dir, entry.worker + ".candidate." + step +
            (process.env.AIMGR_GATE_MODE === "relay" ? ".relay.sse" : ".sse")), "utf8");
          const rows = raw.split("\n").filter(l => l.startsWith("data:") && l.slice(5).trim() !== "[DONE]")
            .map(l => JSON.parse(l.slice(5)));
          const events = rows.map(r => r.usage?.aimgr).filter(Boolean);
          assert.ok(events.length >= 2, step);
          const reply = stream(target, context, { apiKey: "synthetic", maxRetries: 0,
            onPayload: payload => ({ ...payload, return_progress: true }),
            fetch: async () => new Response(raw, { headers: { "Content-Type": "text/event-stream" } }),
          });
          let counts, prompt, rounds;
          for await (const update of reply) {
            counts = update.partial?.[key] ?? counts;
            prompt ??= update[PROMPT_PROGRESS];
            rounds ??= streamGenerationStats(update.partial);
          }
          const msg = await reply.result();
          assert.ok(!["error", "aborted"].includes(msg.stopReason), step);
          assert.equal(msg.usage.output, runs[step].tokens, step);
          assert.equal(msg.usage.cacheRead, runs[step].cached, step);
          assert.equal(msg.usage.input + msg.usage.cacheRead + msg.usage.cacheWrite, runs[step].prompt, step);
          if (step === "tool") {
            assert.ok(counts?.tools?.[0]?.tokens > 0);
            const call = msg.content.find(block => block.type === "toolCall");
            assert.ok(call?.name === "echo" && call.arguments?.text === "one\ntwo");
          } else {
            assert.ok(counts?.text > 0 && msg.content.some(b => b.type === "text" && b.text.length), step);
          }
          if (step === "answer") {
            assert.ok(prompt?.total > 0);
            if (runs[step].rounds > 0 || !entry.capabilities.limitations.speculativeDecoding) {
              assert.ok(rounds?.last_round_ms > 0);
              assert.ok(rounds.acceptance_rate_3s >= 0 && rounds.acceptance_rate_3s <= 1);
            }
          }
          if (step === "continuation") {
            assert.ok(events.some(e => e.tool_prefill?.tools?.[0]?.tokens > 0 &&
              e.query_prefill?.messages?.[0]?.tokens > 0));
          }
          if (runs[step].reasoning || events.some(e => e.generated_blocks?.some(b => b.kind === "reasoning"))) {
            assert.ok(counts?.reasoning > 0 && msg.content.some(b => b.type === "thinking"));
          }
        }
        await writeFile(join(dir, entry.worker + "." + process.env.AIMGR_GATE_MODE + ".verified"), "ok");
      }
    });
  }
}
