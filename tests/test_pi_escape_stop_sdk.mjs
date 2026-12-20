// Pi's real editor, session, renderer, and provider adapter with synthetic SSE.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";

const root = process.env.QWEN_TEST_PI_ROOT ??
  join(homedir(), ".local/share/qwen-r9700/pi/0.84.2/node_modules/@earendil-works");
const installed = { skip: !existsSync(join(root, "pi-coding-agent/dist/core/sdk.js")), timeout: 15000 };
const load = (path) => import(pathToFileURL(join(root, path)));
const model = {
  id: "qwen3.8-27b-uncensored-mxfp4-public-snapshot-candidate", name: "Synthetic Radiance", provider: "qwen-r9700",
  api: "openai-completions", baseUrl: "http://fixture.invalid/v1", reasoning: true, input: ["text"],
  contextWindow: 253792, maxTokens: 8192, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const responseMetrics = fileURLToPath(new URL("../integrations/pi/qwen-response-metrics.mjs", import.meta.url));
const contextExtension = fileURLToPath(new URL("../integrations/pi/qwen-radiance-compaction.ts", import.meta.url));
const partialText = "This synthetic answer is still streaming.";
const toolCallId = "synthetic-wait-call";

function chunk(delta, finishReason = null) {
  return { id: "chatcmpl-synthetic-stop", choices: [{ index: 0, delta, finish_reason: finishReason }] };
}

function queryPrefill(body, tokens) {
  return {
    ...chunk({ role: "assistant" }),
    usage: {
      prompt_tokens: 21, completion_tokens: 0, total_tokens: 21,
      prompt_tokens_details: { cached_tokens: 8 },
      qwen_query_prefill: { messages: [{ message_index: body.messages.length - 1, tokens }], prefill_ms: 3 },
    },
  };
}

function sse(frames, signal) {
  const body = frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("");
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(body));
      if (signal) {
        signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
      } else {
        controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
        controller.close();
      }
    },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
}

async function fixture(t, respond, customTools = [], selectedModel = model, compaction = { enabled: false }, extensionPaths = []) {
  const { createAgentSession } = await load("pi-coding-agent/dist/core/sdk.js");
  const { DefaultResourceLoader } = await load("pi-coding-agent/dist/core/resource-loader.js");
  const { SettingsManager } = await load("pi-coding-agent/dist/core/settings-manager.js");
  const { SessionManager } = await load("pi-coding-agent/dist/core/session-manager.js");
  const { InteractiveMode } = await load("pi-coding-agent/dist/modes/interactive/interactive-mode.js");
  const { KeybindingsManager } = await load("pi-coding-agent/dist/core/keybindings.js");
  const { CustomEditor } = await load("pi-coding-agent/dist/modes/interactive/components/custom-editor.js");
  const { getEditorTheme, getMarkdownTheme, initTheme } = await load("pi-coding-agent/dist/modes/interactive/theme/theme.js");
  const { TranscriptContainer } = await load("pi-coding-agent/dist/modes/interactive/transcript-layout.js");
  const { Container, TuiMainScreen } = await load("pi-tui/dist/index.js");
  const { stream } = await load("pi-ai/dist/api/openai-completions.js");
  initTheme("dark", false);

  const directory = await mkdtemp(join(tmpdir(), "pi-escape-stop-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const settingsManager = SettingsManager.inMemory({
    compaction, retry: { enabled: false }, showCacheMissNotices: false,
  }, { projectTrusted: true });
  const requests = [];
  let dispatches = 0;
  const fetch = async (url, options) => {
    assert.equal(String(url), "http://fixture.invalid/v1/chat/completions");
    requests.push(JSON.parse(options.body));
    return respond(requests.length, options.signal, requests.at(-1));
  };
  const modelRuntime = {
    getModel: () => selectedModel, getAvailableSnapshot: () => [selectedModel], hasConfiguredAuth: () => true, isUsingOAuth: () => false,
    getAuth: async () => ({ auth: { apiKey: "synthetic" }, env: {} }),
    streamSimple(selected, context, options) {
      dispatches++;
      return stream(selected, context, { ...options, apiKey: "synthetic", fetch, maxRetries: 0 });
    },
  };
  const errors = [];
  async function createSession(sessionManager) {
    const resourceLoader = new DefaultResourceLoader({
      cwd: directory, agentDir: directory, settingsManager, noExtensions: true, noSkills: true,
      noPromptTemplates: true, noThemes: true, noContextFiles: true, additionalExtensionPaths: [responseMetrics, ...extensionPaths],
      systemPrompt: "Synthetic Escape test fixture.",
    });
    await resourceLoader.reload();
    assert.deepEqual(resourceLoader.getExtensions().errors, []);
    const { session } = await createAgentSession({
      cwd: directory, agentDir: directory, model: selectedModel, modelRuntime, resourceLoader, sessionManager, settingsManager,
      tools: customTools.map(({ name }) => name), customTools,
    });
    t.after(() => session.dispose());
    await session.bindExtensions({ mode: "tui", onError: (error) => errors.push(error) });
    return session;
  }
  const sessionManager = SessionManager.create(directory, join(directory, "sessions"));
  const session = await createSession(sessionManager);

  function createMode(activeSession) {
    const terminal = { columns: 100, rows: 24, write() {}, hideCursor() {}, showCursor() {}, stop() {} };
    const ui = new TuiMainScreen(terminal, false);
    const editor = new CustomEditor(ui, getEditorTheme(), new KeybindingsManager());
    const mode = Object.assign(Object.create(InteractiveMode.prototype), {
      isInitialized: true, options: { tuiMode: "regular" }, runtimeHost: { session: activeSession },
      ui, editor, defaultEditor: editor, footer: { invalidate() {} },
      pendingBashComponents: [], entriesRenderedByBoundaryCompaction: new Set(),
      programStatus: { report() {}, reset() {}, setBlocked() {}, handleEvent() {} },
      chatContainer: new TranscriptContainer(), statusContainer: new Container(), pendingMessagesContainer: new Container(),
      pendingTools: new Map(), completedToolCards: new Map(), toolResultCards: new WeakMap(),
      observedToolPrefills: new WeakSet(), compactionQueuedMessages: [], outputPad: 1, isBashMode: false,
      getMarkdownThemeWithSettings: getMarkdownTheme, getMarkdownTransformers: () => [],
    });
    mode.setupKeyHandlers();
    ui.setFocus(editor);
    return mode;
  }

  const mode = createMode(session);
  const unsubscribe = session.subscribe((event) => { void mode.handleEvent(event).catch((error) => errors.push(error)); });
  t.after(() => {
    unsubscribe();
    mode.ui.stop({ preserveScreen: true });
  });
  return {
    session, editor: mode.editor, requests,
    dispatchCount: () => dispatches,
    escape: () => mode.ui.handleTerminalInput("\x1b"),
    liveRows: () => rows(mode),
    resume: () => createSession(SessionManager.open(sessionManager.getSessionFile())),
    reopen() {
      assert.deepEqual(errors, []);
      const reopened = SessionManager.open(sessionManager.getSessionFile());
      const replay = createMode({ sessionManager: reopened, settingsManager, model,
        modelRuntime, extensionRunner: session.extensionRunner, getToolDefinition: (name) => session.getToolDefinition(name) });
      try {
        replay.renderSessionEntries(reopened.buildContextEntries());
        return { reopened, replayedRows: rows(replay) };
      } finally {
        replay.ui.stop({ preserveScreen: true });
      }
    },
  };
}

const rows = (mode) => mode.chatContainer.render(180).map((row) => stripVTControlCharacters(row).trim());
const stopRows = (output) => output.filter((row) => row.startsWith("Stopped "));
const assistantMessages = (reopened) => reopened.getBranch()
  .filter((entry) => entry.type === "message" && entry.message.role === "assistant")
  .map((entry) => entry.message);

const stoppedAt = Date.UTC(2025, 3, 6, 0, 5, 9, 321);
function pressEscapeAtRecordedTime(t, escape) {
  // Teardown and replay see the real clock as soon as the key handler returns.
  const clock = t.mock.method(Date, "now", () => stoppedAt);
  try {
    escape();
  } finally {
    clock.mock.restore();
  }
}

test("Total includes native generation and prefill across a tool continuation", installed, async t => {
  const native = { ...model, id: "qwen4-35b-a3b-uncensored", provider: "qwen4-r9700" };
  const tool = {
    name: "fixture_read", label: "Read", description: "Return a fixed value.",
    parameters: { type: "object", properties: {} },
    execute: async () => ({ content: [{ type: "text", text: "Fixture value." }], details: {} }),
  };
  const call = { index: 0, id: "fixture-read", type: "function", function: { name: tool.name, arguments: "{}" } };
  const { session, liveRows, reopen } = await fixture(t, async request => {
    await new Promise(resolve => setTimeout(resolve, 10));
    const delta = request === 1 ? { tool_calls: [call] } : { content: "Done." };
    return sse([{ ...chunk(delta), id: `fixture-${request}` }, {
      ...chunk({}, request === 1 ? "tool_calls" : "stop"), id: `fixture-${request}`,
      timings: { predicted_ms: 3, predicted_n: 2, prompt_ms: 2, prompt_n: 7, cache_n: 0, preempted_ms: 0 },
      usage: { completion_tokens: 2, prompt_tokens: 7, total_tokens: 9 },
    }]);
  }, [tool], native);
  const submittedAt = Date.now();
  await session.prompt("Read the fixture.");
  const settledAt = Date.now();
  const { reopened, replayedRows } = reopen();
  const total = assistantMessages(reopened).at(-1).qwenResponseMetrics.total;
  assert.ok(total.completedAt >= submittedAt && total.completedAt <= settledAt);
  assert.equal(total.generationMs, 6);
  assert.equal(total.prefillMs, 4);
  assert.ok(Number.isFinite(total.toolMs) && total.toolMs >= 0);
  const utc = new Date(total.completedAt).toISOString().slice(0, 19).replace("T", " ");
  for (const rendered of [liveRows(), replayedRows]) {
    assert.ok(rendered.find(row => row.startsWith("Total "))?.endsWith(" · " + utc));
    assert.match(rendered.join(" "), /generation 6ms · prefill 4ms · tools [\d.]+m?s/);
  }
});

function nextVisibleText(session) {
  const seen = Promise.withResolvers();
  const unsubscribe = session.subscribe((event) => {
    if (event.type !== "message_update" || event.assistantMessageEvent?.type !== "text_delta") return;
    unsubscribe();
    seen.resolve();
  });
  return seen.promise;
}

test("Escape preserves partial prose and queued drafts, and the stop row survives reopening", installed, async (t) => {
  const harness = await fixture(t, (_request, signal, body) => sse([queryPrefill(body, 4), {
    ...chunk({ content: partialText }), usage: { prompt_tokens: 21, completion_tokens: 6, total_tokens: 27 },
  }], signal));
  const { session, editor, requests, escape, liveRows, reopen } = harness;
  const visible = nextVisibleText(session);
  const prompt = session.prompt("Synthetic request stopped by Escape.");
  await visible;
  assert.ok(liveRows().includes(partialText));
  editor.setText("Existing draft");
  await session.prompt("Queued follow-up", { streamingBehavior: "followUp" });
  pressEscapeAtRecordedTime(t, escape);
  await prompt;

  assert.equal(editor.getText(), "Queued follow-up\n\nExisting draft");
  assert.equal(requests.length, 1);
  const { reopened, replayedRows } = reopen();
  const [saved] = assistantMessages(reopened);
  assert.equal(saved.stopReason, "aborted");
  assert.ok(saved.content.some((block) => block.type === "text" && block.text === partialText));
  const total = saved.qwenResponseMetrics.total;
  assert.equal(total.stopped, true);
  assert.equal(total.completedAt, stoppedAt);
  assert.ok(Number.isFinite(total.elapsedMs) && total.elapsedMs >= 0);
  assert.equal(total.tokens, 6);
  assert.equal(total.prefilledTokens, 4);
  assert.equal(total.prefillMs, 3);
  const receipt = stopRows(liveRows());
  assert.equal(receipt.length, 1);
  assert.match(receipt[0], /\) · 10 tok \(6 generated · 4 prefilled\) · 2025-04-06 00:05:09$/);
  assert.match(receipt[0], /tools 0ms/);
  assert.equal(liveRows().includes("Operation aborted"), false);
  assert.deepEqual(stopRows(replayedRows), receipt);
  assert.ok(replayedRows.includes(partialText));

  // Neither an idle Escape nor the following programmatic cancellation owns a stop receipt.
  escape();
  const nextVisible = nextVisibleText(session);
  const nextPrompt = session.prompt("Synthetic request cancelled by the SDK.");
  await nextVisible;
  await Promise.all([session.abort(), nextPrompt]);
  const followup = reopen();
  const [, cancelled] = assistantMessages(followup.reopened);
  assert.equal(cancelled.stopReason, "aborted");
  assert.equal(cancelled.qwenResponseMetrics?.total?.stopped, undefined);
  assert.deepEqual(stopRows(followup.replayedRows), receipt);
});

test("Escape preserves Qwen4's sampled output during reasoning without attributing whole-prompt usage", installed, async (t) => {
  const native = { ...model, id: "qwen4-35b-a3b-uncensored", provider: "qwen4-r9700" };
  const harness = await fixture(t, (_request, signal) => sse([
    chunk({ reasoning_content: "Still thinking about the synthetic prompt." }),
    { id: "chatcmpl-synthetic-stop", choices: [], usage: { prompt_tokens: 21, completion_tokens: 17, total_tokens: 38 } },
  ], signal), [], native);
  const { session, escape, liveRows, reopen } = harness;
  const sampled = Promise.withResolvers();
  const unsubscribe = session.subscribe((event) => {
    if (event.type === "message_update" && event.assistantMessageEvent?.type === "usage_update" &&
        event.message.usage?.output === 17) sampled.resolve();
  });
  const prompt = session.prompt("Synthetic reasoning stopped by Escape.");
  await sampled.promise;
  unsubscribe();
  pressEscapeAtRecordedTime(t, escape);
  await prompt;
  const { reopened, replayedRows } = reopen();
  const [saved] = assistantMessages(reopened);
  assert.ok(saved.content.some((block) => block.type === "thinking" && block.thinking.includes("Still thinking")));
  assert.equal(saved.qwenResponseMetrics.total.tokens, 17);
  assert.equal(saved.qwenResponseMetrics.total.prefilledTokens, undefined);
  const receipt = stopRows(liveRows());
  assert.equal(receipt.length, 1);
  assert.match(receipt[0], /\) · 17 tok generated · 2025-04-06 00:05:09$/);
  assert.match(receipt[0], /tools 0ms/);
  assert.deepEqual(stopRows(replayedRows), receipt);
});

test("Escape during a tool gives one stopped turn row without starting another request", installed, async (t) => {
  const started = Promise.withResolvers();
  const call = { index: 0, id: toolCallId, type: "function", function: { name: "fixture_wait", arguments: "{}" } };
  const wait = {
    name: "fixture_wait", label: "Fixture wait", description: "Wait until the editor cancels this synthetic tool.",
    parameters: { type: "object", properties: {} },
    execute: (_id, _args, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      started.resolve(signal);
    }),
  };
  const { session, requests, dispatchCount, escape, liveRows, reopen } = await fixture(t, (request, _signal, body) => {
    if (request > 1) return sse([chunk({ content: "Unexpected continuation." }, "stop")]);
    return sse([
      queryPrefill(body, 5),
      chunk({ tool_calls: [call] }),
      { ...chunk({}, "tool_calls"), usage: { prompt_tokens: 21, completion_tokens: 7, total_tokens: 28 } },
    ]);
  }, [wait]);
  const prompt = session.prompt("Synthetic request stopped during a tool.");
  const signal = await started.promise;
  assert.equal(session.agent.state.streamingMessage, undefined);
  pressEscapeAtRecordedTime(t, escape);
  await prompt;

  assert.equal(signal.aborted, true);
  assert.equal(dispatchCount(), 1);
  assert.equal(requests.length, 1);
  const { reopened, replayedRows } = reopen();
  const stopEntry = reopened.getBranch().find(entry => entry.type === "custom" && entry.customType === "qwen-turn-stopped");
  assert.equal(stopEntry.data.completedAt, stoppedAt);
  assert.equal(stopEntry.data.prefilledTokens, 5);
  assert.equal(stopEntry.data.prefillMs, 3);
  const [toolRequest] = assistantMessages(reopened);
  assert.equal(toolRequest.stopReason, "toolUse");
  assert.ok(reopened.buildSessionContext().messages.some((message) =>
    message.role === "toolResult" && message.toolCallId === toolCallId && message.isError));
  assert.equal(assistantMessages(reopened).length, 1);
  const live = liveRows();
  const receipt = stopRows(live);
  assert.equal(receipt.length, 1);
  assert.match(receipt[0], /\) · 12 tok \(7 generated · 5 prefilled\) · 2025-04-06 00:05:09$/);
  assert.match(receipt[0], /tools [\d.]+m?s/);
  assert.deepEqual(stopRows(replayedRows), receipt);
  for (const rows of [live, replayedRows]) {
    const index = rows.indexOf(receipt[0]);
    assert.deepEqual(rows.slice(index - 1), ["", receipt[0]], "the editor supplies the final gap");
  }
  assert.doesNotMatch(JSON.stringify(reopened.buildSessionContext().messages), /qwen-turn-stopped/);
});

test("a reopened session can continue after Escape leaves a sequential tool batch incomplete", installed, async (t) => {
  const firstStarted = Promise.withResolvers();
  const secondCallId = "synthetic-unexecuted-call";
  let secondRuns = 0;
  const first = {
    name: "fixture_wait", label: "Fixture wait", description: "Wait for synthetic editor cancellation.",
    executionMode: "sequential", parameters: { type: "object", properties: {} },
    execute: (_id, _args, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      firstStarted.resolve();
    }),
  };
  const second = {
    name: "fixture_second", label: "Fixture second", description: "Run after the first synthetic tool.",
    parameters: { type: "object", properties: {} },
    execute: async () => {
      secondRuns++;
      return { content: [{ type: "text", text: "Unexpected second result." }] };
    },
  };
  const calls = [[toolCallId, first.name], [secondCallId, second.name]].map(([id, name], index) =>
    ({ index, id, type: "function", function: { name, arguments: "{}" } }));
  const { session, requests, escape, reopen, resume } = await fixture(t, (request) => {
    if (request === 1) return sse([chunk({ content: "Starting the fixture tools." }), chunk({ tool_calls: calls }),
      { ...chunk({}, "tool_calls"), usage: { prompt_tokens: 21, completion_tokens: 7, total_tokens: 28 } }]);
    assert.equal(request, 2);
    return sse([chunk({ content: "Continued the synthetic task." }, "stop")]);
  }, [first, second], model, { enabled: false }, [contextExtension]);
  session.sessionManager.appendCustomEntry("qwen-context-selection-v1", { version: 1, changes: [], preserveFutureThinking: false });
  const pending = session.prompt("Run the synthetic tool sequence.");
  await firstStarted.promise;
  escape();
  await pending;
  assert.equal(secondRuns, 0);
  assert.equal(requests.length, 1);

  const { reopened } = reopen();
  const [savedAssistant] = assistantMessages(reopened);
  assert.equal(savedAssistant.stopReason, "toolUse");
  assert.deepEqual(savedAssistant.content.filter((block) => block.type === "toolCall").map((call) => call.id), [toolCallId, secondCallId]);
  const savedResults = reopened.buildSessionContext().messages.filter((message) => message.role === "toolResult");
  assert.deepEqual(savedResults.map((result) => result.toolCallId), [toolCallId]);
  assert.equal(savedResults[0].isError, true);

  const resumed = await resume();
  await resumed.prompt("Continue the synthetic task.");
  assert.equal(requests.length, 2, resumed.messages.at(-1).errorMessage);
  assert.equal(resumed.messages.at(-1).stopReason, "stop");
  const wireMessages = requests[1].messages;
  assert.deepEqual(wireMessages.flatMap((message) => message.tool_calls ?? []).map((call) => call.id), [toolCallId]);
  const wireResults = wireMessages.filter((message) => message.role === "tool");
  assert.deepEqual(wireResults.map((result) => [result.tool_call_id, result.content]), [[toolCallId, savedResults[0].content[0].text]]);
  assert.match(JSON.stringify(wireMessages), /Starting the fixture tools/);
  assert.doesNotMatch(JSON.stringify(wireMessages), /synthetic-unexecuted-call|No result provided|Unexpected second result/);
  assert.deepEqual(assistantMessages(resumed.sessionManager)[0], savedAssistant);
  assert.equal(secondRuns, 0);
});

test("Escape during native tool-boundary compaction cancels the summary and its agent loop", installed, async (t) => {
  const native = { ...model, id: "native-compaction-fixture", provider: "native-fixture", contextWindow: 16_384 };
  const summaryStarted = Promise.withResolvers();
  const tool = {
    name: "fixture_tool", label: "Fixture tool", description: "Return synthetic text.", parameters: { type: "object", properties: {} },
    execute: async () => ({ content: [{ type: "text", text: "Tool finished." }] }),
  };
  const call = { index: 0, id: toolCallId, type: "function", function: { name: tool.name, arguments: "{}" } };
  const { session, editor, escape, requests, reopen } = await fixture(t, (request, signal) => {
    if (request === 1) return sse([chunk({ content: "Earlier synthetic response." }, "stop")]);
    if (request === 2) return sse([
      chunk({ tool_calls: [call] }),
      { ...chunk({}, "tool_calls"), usage: { prompt_tokens: 5_000, completion_tokens: 7, total_tokens: 5_007 } },
    ]);
    assert.equal(request, 3, "cancelled compaction must not continue the tool loop");
    summaryStarted.resolve({ signal });
    return sse([chunk({ content: "Unfinished synthetic summary." })], signal);
  }, [tool], native, { enabled: true, reserveTokens: 12_384, keepRecentTokens: 16 });

  await session.prompt("Earlier synthetic request with context to summarize.");
  const pending = session.prompt("Run the synthetic tool.");
  const { signal: summarySignal } = await summaryStarted.promise;
  const loopSignal = session.agent.signal;
  assert.ok(loopSignal && !loopSignal.aborted);
  assert.notEqual(summarySignal, loopSignal);
  editor.setText("Draft to keep after cancelled compaction");
  escape();
  await pending;

  assert.equal(summarySignal.aborted, true);
  assert.equal(loopSignal.aborted, true);
  assert.equal(requests.length, 3);
  assert.equal(editor.getText(), "Draft to keep after cancelled compaction");
  assert.equal(reopen().reopened.getEntries().some(entry => entry.type === "compaction"), false);
});
