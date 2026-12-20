import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";

const root = process.env.QWEN_TEST_PI_ROOT ??
  join(homedir(), ".local/share/qwen-r9700/pi/0.84.2/node_modules/@earendil-works");
const installed = existsSync(join(root, "pi-tui/dist/index.js"));
const renderChunks = Symbol.for("pi.tui.renderChunks");
const createTestMode = (InteractiveMode, options = {}) => Object.assign(Object.create(InteractiveMode.prototype), {
  programStatus: { report() {}, reset() {}, setBlocked() {}, handleEvent() {} },
  entriesRenderedByBoundaryCompaction: new Set(),
  maybeSuggestBugReport() {},
  ...options,
});
const getNotices = () => ({ cacheMisses: false, cacheWarming: false, compactionCosts: false, reasoningDrops: false });
import { managedChats } from "../integrations/pi/pi-backends.mjs";
const transcriptProviders = [...managedChats.keys(), "openai"];
const load = (name) => import(pathToFileURL(join(root, name)));
const layout = installed ? await load("pi-coding-agent/dist/modes/interactive/transcript-layout.js") : {};
const { TranscriptContainer } = layout;
const modules = async () => {
  const { initTheme, getMarkdownTheme, theme } = await load(
    "pi-coding-agent/dist/modes/interactive/theme/theme.js",
  );
  initTheme("dark", false);
  const tui = await load("pi-tui/dist/index.js");
  const { AssistantMessageComponent } = await load(
    "pi-coding-agent/dist/modes/interactive/components/assistant-message.js",
  );
  return { ...tui, markdownTheme: getMarkdownTheme(), theme, AssistantMessageComponent };
};

const line = (index) => "Step " + index + " checks the **input** and records the result in the cache.";
const thinking = (text) => ({ role: "assistant", content: [{ type: "thinking", thinking: text }] });

function terminalCells(row) {
  let foreground, background, strike = false;
  const result = [];
  for (const [chunk, sgr] of row.matchAll(/\x1b\[([\d;:]*)m|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|[^\x1b]+/g)) {
    if (!chunk.startsWith("\x1b")) {
      for (const text of chunk) result.push({ text, foreground, background, strike });
    } else if (sgr === "0" || sgr === "") {
      foreground = background = undefined;
      strike = false;
    } else if (/^(?:3[0-9]|9[0-7])$|^38[;:]/.test(sgr)) foreground = sgr === "39" ? undefined : sgr;
    else if (/^(?:4[0-9]|10[0-7])$|^48[;:]/.test(sgr)) background = sgr === "49" ? undefined : sgr;
    else if (sgr === "9" || sgr === "29") strike = sgr === "9";
  }
  return result;
}

test("startup renders the transcript and trust warning without a compaction count banner", { skip: !installed }, async () => {
  const { InteractiveMode } = await load("pi-coding-agent/dist/modes/interactive/interactive-mode.js");
  const entries = [{ type: "compaction", id: "saved-compaction" }];
  const calls = [];
  const sessionManager = { buildContextEntries: () => entries, getEntries: () => entries, getBranch: () => entries };
  const mode = createTestMode(InteractiveMode, {
    runtimeHost: { session: { sessionManager } },
    renderSessionEntries: (entries, options) => calls.push([entries, options]),
    renderProjectTrustWarningIfNeeded: () => calls.push("trust"),
    showStatus: (status) => calls.push(status),
  });
  mode.renderInitialMessages();
  assert.deepEqual(calls, [[entries, { updateFooter: true, populateHistory: true }], "trust"]);
});

test("direct prompts carry a process-local submit clock through preflight, independent of queued inputs", { skip: !installed }, async () => {
  const { AgentSession } = await load("pi-coding-agent/dist/core/agent-session.js");
  const submit = Symbol.for("qwen-r9700:prompt-start:v1");
  const prompts = [], queued = [];
  let inputAt, compactionAt;
  const session = {
    isStreaming: false, model: { provider: "fixture" }, agent: { state: {} },
    _promptPreflightCount: 0, _pendingNextTurnMessages: [{ role: "custom" }],
    _baseSystemPromptOptions: { selectedTools: [] },
    _preparePrompt: AgentSession.prototype._preparePrompt,
    _queuePrompt: AgentSession.prototype._queuePrompt,
    _validateModelAndAuth: AgentSession.prototype._validateModelAndAuth,
    _assertNoModelSelection() {}, _findLastAssistantMessage: () => ({}),
    _normalizePromptImages: async () => ({ images: [], hints: [] }),
    _preparePromptAndToolLoadout() {},
    _runInputHandlers(text, images) { inputAt = performance.now(); return { text, images }; },
    _checkCompaction() { compactionAt = performance.now(); }, _modelRuntime: { hasConfiguredAuth: () => true },
    _extensionRunner: {
      emitBeforeAgentStart: () => ({ messages: [], systemPromptOptions: { selectedTools: [] } }),
    },
    getActiveToolNames: () => [],
    async _startRun(trigger, _onStarted, startedAt) {
      prompts.push(await AgentSession.prototype._prepareRun.call(this, trigger, startedAt));
    },
    _queueSteer: (...args) => queued.push(args),
    _tryExecuteExtensionCommand: () => true,
  };
  const before = performance.now();
  await AgentSession.prototype.prompt.call(session, "Synthetic submission", { expandPromptTemplates: false });
  const [user, extra] = prompts[0];
  assert.ok(before <= user[submit] && user[submit] <= inputAt && inputAt <= compactionAt);
  assert.equal(Object.getOwnPropertyDescriptor(user, submit).enumerable, false);
  assert.equal(extra[submit], undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(user)), {
    role: "user", content: [{ type: "text", text: "Synthetic submission" }], timestamp: user.timestamp,
  });
  session.isStreaming = true;
  await AgentSession.prototype.prompt.call(session, "Queued text", { expandPromptTemplates: false, streamingBehavior: "steer" });
  await AgentSession.prototype.prompt.call(session, "/handled");
  assert.deepEqual(queued, [["Queued text", undefined]]);
  assert.equal(prompts.length, 1);
});

async function checkResponseCards(provider) {
  const { AssistantMessageComponent, Container, Editor, markdownTheme, theme } = await modules();
  const component = new AssistantMessageComponent(undefined, false, markdownTheme);
  const reasoning = { type: "thinking", thinking: "Checking the fixture." };
  const answer = { type: "text", text: "The fixture passed." };
  const partial = { role: "assistant", provider, content: [reasoning, answer],
    qwenResponseMetrics: { blocks: [{ index: 0, elapsedMs: 1200, tokens: 5 }] } };
  const strip = (rows) => rows.map(row => stripVTControlCharacters(row).trim());
  component.updateContent(partial, true);
  const streaming = component[renderChunks](80);
  const [reasoningBg, answerBg] = theme.getColorMode() === "truecolor"
    ? ["\x1b[48;2;29;24;43m", "\x1b[48;2;0;0;0m"]
    : ["\x1b[48;5;233m", "\x1b[48;5;16m"];
  const assertRows = (rows, expected) => {
    assert.deepEqual(strip(rows), expected.map(([content]) => content));
    for (const [index, [content, background]] of expected.entries()) {
      if (background === undefined) assert.equal(rows[index], "", "the separator sits outside both cards");
      else assert.ok(rows[index].includes(background), `background of row ${index} (${content || "padding"})`);
    }
  };
  const reasoningRows = [
    ["", reasoningBg], ["Checking the fixture.", reasoningBg], ["", reasoningBg],
    ["Reasoning 1.2s", reasoningBg], ["", reasoningBg],
  ];
  const answerRows = [["", answerBg], ["The fixture passed.", answerBg]];
  assertRows(streaming.flat(), [...reasoningRows, ...answerRows, ["", answerBg]]);
  component.updateContent({ ...partial, content: [reasoning, { ...answer, text: `${answer.text} More follows.` }] }, true);
  assert.equal(component[renderChunks](80)[0], streaming[0], "the leading padding chunk survives later streaming updates");

  const final = { ...partial, stopReason: "stop", qwenResponseMetrics: {
    blocks: [{ ...partial.qwenResponseMetrics.blocks[0], tokens: 8, exact: true },
      { index: 1, elapsedMs: 2300, tokens: 6, exact: true }],
    total: { elapsedMs: 102000, tokens: 6273, prefilledTokens: 3398 },
  } };
  component.updateContent(final, false);
  const completed = component[renderChunks](80).flat();
  const completedReasoning = reasoningRows.map(([row, bg]) =>
    [row === "Reasoning 1.2s" ? "Reasoning 1.2s · 8 tok" : row, bg]);
  const totalLabel = "Total 1m 42s (overhead 1m 42s) · 9,671 tok (6,273 generated · 3,398 prefilled)";
  const completedRows = [
    ...completedReasoning, ...answerRows, ["", answerBg], ["Answer 2.3s · 6 tok", answerBg],
    ["", answerBg], [totalLabel, answerBg],
  ];
  const { InteractiveMode } = await load("pi-coding-agent/dist/modes/interactive/interactive-mode.js");
  const { getEditorTheme } = await load("pi-coding-agent/dist/modes/interactive/theme/theme.js");
  const widgets = new Container();
  InteractiveMode.prototype.renderWidgetContainer(widgets, new Map(), true, true);
  const editor = new Editor({ terminal: { rows: 24 } }, getEditorTheme());
  const beforeEditor = strip([...completed, ...widgets.render(80), editor.render(80)[0]]);
  assert.deepEqual(beforeEditor.slice(-3), [totalLabel, "", "─".repeat(80)],
    "the editor supplies the single blank row after Total");
  assertRows(completed, completedRows);
  const { makeMode } = await toolCardFixture();
  const transcript = makeMode(provider);
  transcript.chatContainer.addChild(component);
  transcript.addMessageToChat({ role: "user", content: "Next prompt." });
  const userBg = theme.getBgAnsi("userMessageBg");
  const nextPromptRows = [["", undefined], ["", userBg], ["Next prompt.", userBg], ["", userBg]];
  assertRows(transcript.chatContainer[renderChunks](80).flat().slice(-5), [[totalLabel, answerBg], ...nextPromptRows]);
  const wrapped = component[renderChunks](45).flat();
  const wrappedTotal = strip(wrapped).findIndex(row => row.startsWith("Total "));
  assert.ok(wrappedTotal >= 0 && wrappedTotal < wrapped.length - 1, "the Total spans multiple rows");
  const wrappedBeforeEditor = strip([...wrapped, ...widgets.render(45), editor.render(45)[0]]);
  assert.ok(wrappedBeforeEditor.at(-3));
  assert.deepEqual(wrappedBeforeEditor.slice(-2), ["", "─".repeat(45)]);
  assertRows(transcript.chatContainer[renderChunks](45).flat().slice(wrapped.length), nextPromptRows);
  const reopened = new AssistantMessageComponent(JSON.parse(JSON.stringify(final)), false, markdownTheme);
  assertRows(reopened.render(80), completedRows);
  reopened.setHideThinkingBlock(true);
  assertRows(reopened.render(80), [["", reasoningBg], ["Thinking...", reasoningBg], ...completedRows.slice(2)]);
  const totals = (total) => {
    component.updateContent({ ...final, qwenResponseMetrics: { total } }, false);
    return strip(component.render(300)).find(row => row.startsWith("Total "));
  };
  assert.equal(totals({ elapsedMs: 427_000, tokens: 16_608, prefilledTokens: 15_356 }),
    "Total 7m 7s (overhead 7m 7s) · 31,964 tok (16,608 generated · 15,356 prefilled)");
  assert.equal(totals({ elapsedMs: 6400, tokens: 1234 }), "Total 6.4s (overhead 6.4s) · 1,234 tok generated");
  assert.equal(totals({ elapsedMs: 6400, tokens: 1234, completedAt: Date.UTC(2026, 11, 7, 1, 36, 11, 100) }),
    "Total 6.4s (overhead 6.4s) · 1,234 tok generated · 2026-12-07 01:36:11");
  assert.equal(totals({ elapsedMs: 6400, completedAt: Number.MAX_SAFE_INTEGER }), "Total 6.4s (overhead 6.4s)");
  assert.equal(totals({ elapsedMs: 6400, tokens: 1234, prefilledTokens: 10, prefillEstimated: true }),
    "Total 6.4s (overhead 6.4s) · 1,234 tok generated");
  assert.equal(totals({ elapsedMs: 6400, tokens: 1234, estimated: true, prefilledTokens: 0 }),
    "Total 6.4s (overhead 6.4s) · 0 tok prefilled");
  assert.equal(totals({ elapsedMs: 6400, tokens: 1234, estimated: true, prefilledTokens: 10, prefillEstimated: true }),
    "Total 6.4s (overhead 6.4s)");
  assert.equal(totals({ elapsedMs: 6400 }), "Total 6.4s (overhead 6.4s)");
  assert.equal(totals({ elapsedMs: 6400, generationMs: 2950, prefillMs: 150, toolMs: 3000 }),
    "Total 6.4s (generation 3.0s · prefill 150ms · tools 3.0s · overhead 300ms)");
  assert.equal(totals({ elapsedMs: 999 }), "Total 999ms (overhead 999ms)");
  assert.equal(totals({ elapsedMs: 1000 }), "Total 1.0s (overhead 1.0s)");
  const accounted = { elapsedMs: 1000, generationMs: 115, prefillMs: 120, toolMs: 70,
    submissionMs: 5, clientSetupMs: 15, serverSetupMs: 15, admissionMs: 30, cacheRestoreMs: 35, preemptionMs: 40,
    compactionMs: 45, requestOverheadMs: 50, requestOverheadEstimated: true, responseTailMs: 60,
    responseTailEstimated: true, unattributedMs: 400, unattributedEstimated: true };
  const phases = "generation 115ms · prefill 120ms · tools 70ms · overhead ~575ms · " +
    "cache restore 35ms · preempted 40ms · compaction 45ms";
  assert.equal(totals(accounted), `Total 1.0s (${phases})`);
  const example = { elapsedMs: 25_570, generationMs: 21_651, prefillMs: 590, toolMs: 2252,
    submissionMs: 25, clientSetupMs: 75, serverSetupMs: 407, admissionMs: 66, requestOverheadMs: 408,
    requestOverheadEstimated: true, responseTailMs: 88, responseTailEstimated: true, unattributedMs: 8,
    tokens: 3691, prefilledTokens: 664, completedAt: Date.UTC(2026, 11, 7, 23, 52, 45) };
  const exampleLabel = "25.6s (generation 21.7s · prefill 590ms · tools 2.3s · overhead ~1.1s) · " +
    "4,355 tok (3,691 generated · 664 prefilled) · 2026-12-07 23:52:45";
  assert.equal(totals(example), `Total ${exampleLabel}`);
  assert.equal(totals({ ...example, unattributedMs: undefined }), `Total ${exampleLabel}`);
  const { formatStoppedResponse } = await load("pi-coding-agent/dist/modes/interactive/components/assistant-message.js");
  assert.equal(formatStoppedResponse({ ...accounted, stopped: true }), `Stopped 1.0s (${phases})`);
  assert.equal(formatStoppedResponse({ ...example, stopped: true }), `Stopped ${exampleLabel}`);
  assert.equal(totals({ elapsedMs: 500, clientSetupMs: 45, requestOverheadMs: 55 }),
    "Total 500ms (overhead 500ms)");
  assert.equal(totals({ elapsedMs: 500, generationMs: 300, responseTailMs: 75, responseTailEstimated: true }),
    "Total 500ms (generation 300ms · overhead ~200ms)");
  assert.equal(totals({ elapsedMs: 500, submissionMs: 20, clientSetupMs: -10, serverSetupMs: Infinity,
    requestOverheadMs: 0, requestOverheadEstimated: true }), "Total 500ms (overhead 500ms)");
  assert.equal(totals({ elapsedMs: 500, prefillMs: 500, admissionMs: 0, compactionMs: -1, responseTailMs: Infinity }),
    "Total 500ms (prefill 500ms)");
  assert.equal(totals({ elapsedMs: 100, generationMs: 80, prefillMs: 70 }),
    "Total 100ms (generation 80ms · prefill 70ms · phases exceed total by 50ms)");
  assert.equal(totals({ elapsedMs: 1000, prefillMs: 999.9 }), "Total 1.0s (prefill 1000ms)");
  component.updateContent({ ...final, qwenResponseMetrics: { blocks: [
    { index: 0, elapsedMs: 0, tokens: 8, exact: true },
    { index: 1, elapsedMs: 12.7, tokens: 6, exact: true },
  ] } }, false);
  assert.ok(strip(component.render(80)).includes("Reasoning 0ms · 8 tok"));
  assert.ok(strip(component.render(80)).includes("Answer 13ms · 6 tok"));
  component.updateContent({ ...final, qwenResponseMetrics: { blocks: [{ index: 1, elapsedMs: 2300 }] } }, false);
  assert.ok(strip(component.render(80)).includes("Answer 2.3s"));
}

for (const provider of transcriptProviders) {
  test(`${provider} renders the same block backgrounds, spacing and timings during streaming and replay`,
    { skip: !installed }, () => checkResponseCards(provider));
}

async function checkStoppedResponse(provider) {
  const { AssistantMessageComponent, markdownTheme, theme } = await modules();
  const component = new AssistantMessageComponent(undefined, false, markdownTheme);
  const partial = { type: "text", text: "Partial answer." };
  const reasoning = { type: "thinking", thinking: "Checking the next step." };
  const message = { role: "assistant", provider, stopReason: "aborted",
    errorMessage: "Request was aborted", content: [partial, reasoning],
    qwenResponseMetrics: { total: { elapsedMs: 12_700, stopped: true, tokens: 603 } } };
  const plain = (rows) => rows.map(row => stripVTControlCharacters(row).trim());
  const render = (message, isStreaming = false) => {
    component.updateContent(message, isStreaming);
    return component[renderChunks](80).flat();
  };
  const stopped = "Stopped 12.7s (overhead 12.7s) · 603 tok generated";
  const rows = render(message);
  assert.deepEqual(plain(rows), ["", partial.text, "", "", reasoning.thinking, "", stopped, ""]);
  const stoppedRow = rows.at(-2);
  const amber = theme.getColorMode() === "truecolor" ? "38;2;177;141;85" : "38;5;137";
  assert.ok(terminalCells(stoppedRow).filter(cell => /\S/.test(cell.text))
    .every(cell => cell.foreground === amber));
  assert.equal(terminalCells(rows.at(-1))[0]?.background, terminalCells(stoppedRow)[0]?.background);
  assert.ok(!plain(render(message, true)).some(row => row.startsWith("Stopped ")));

  const total = { elapsedMs: 12_700, stopped: true };
  const withoutTokens = { ...message, qwenResponseMetrics: { total } };
  assert.deepEqual(plain(render({ ...withoutTokens, content: [reasoning] })), ["", reasoning.thinking, "", "Stopped 12.7s (overhead 12.7s)", ""]);
  assert.deepEqual(plain(render({ ...withoutTokens, content: [] })), ["", "Stopped 12.7s (overhead 12.7s)"]);
  const { formatStoppedResponse } = await load("pi-coding-agent/dist/modes/interactive/components/assistant-message.js");
  const measured = { stopped: true, elapsedMs: 227_000, tokens: 1349, prefilledTokens: 200,
    generationMs: 30_900, prefillMs: 1100, toolMs: 195_000, completedAt: Date.UTC(2026, 11, 6, 23, 59, 59, 999) };
  const label = "Stopped 3m 47s (generation 30.9s · prefill 1.1s · tools 3m 15s) · 1,549 tok (1,349 generated · 200 prefilled) · 2026-12-06 23:59:59";
  assert.equal(formatStoppedResponse(measured), label);
  component.updateContent({ ...message, qwenResponseMetrics: { total: measured } }, false);
  const narrow = plain(component.render(36));
  assert.equal(narrow.slice(narrow.findIndex(row => row.startsWith("Stopped "))).filter(Boolean).join(" "), label);
  assert.equal(formatStoppedResponse({ ...total, estimated: true, tokens: 5, prefilledTokens: 0,
    generationMs: 155, generationEstimated: true, prefillMs: -1, toolMs: 0 }),
    "Stopped 12.7s (generation ~155ms · tools 0ms · overhead ~12.5s) · 0 tok prefilled");
  assert.equal(formatStoppedResponse({ ...total, generationMs: 2100, generationEstimated: true,
    generationPartial: true, prefillMs: 1220, prefillPartial: true }),
    "Stopped 12.7s (generation ~2.1s (partial) · prefill ≥1.2s · overhead ~9.4s)");
  assert.equal(formatStoppedResponse({ ...total, generationMs: 2100 }), "Stopped 12.7s (generation 2.1s · overhead 10.6s)");
  assert.equal(formatStoppedResponse({ ...total, prefillMs: 1220, toolMs: 8100 }), "Stopped 12.7s (prefill 1.2s · tools 8.1s · overhead 3.4s)");
  assert.equal(plain(render({ ...message, qwenResponseMetrics: undefined })).at(-1), "Operation aborted");
  assert.equal(plain(render({ ...message, stopReason: "error", errorMessage: "Provider failed." })).at(-1),
    "Error: Provider failed.");
  const compaction = { ...message, api: "openai-completions",
    model: "qwen3.8-27b-uncensored-mxfp4-public-snapshot-candidate",
    errorMessage: "Interrupted for automatic context compaction." };
  const compactionRows = plain(render(compaction));
  if (provider === "qwen-r9700") {
    assert.equal(compactionRows.at(-1), compaction.errorMessage);
    assert.ok(!compactionRows.some(row => row.startsWith("Stopped ")));
  } else {
    assert.equal(compactionRows.at(-2), stopped, "the legacy automatic-compaction marker is provider-specific");
  }
}

for (const provider of transcriptProviders) {
  test(`${provider} styles the stopped receipt after its last visible block`,
    { skip: !installed }, () => checkStoppedResponse(provider));
}

test("legacy block markers restore original prompt, reasoning, answer and tool colours on replay", { skip: !installed }, async (t) => {
  const { Container, markdownTheme, theme, setCapabilities, resetCapabilitiesCache } = await modules();
  setCapabilities({ images: null, trueColor: theme.getColorMode() === "truecolor", hyperlinks: true });
  t.after(resetCapabilitiesCache);
  const { InteractiveMode } = await load("pi-coding-agent/dist/modes/interactive/interactive-mode.js");
  const { ToolExecutionComponent } = await load("pi-coding-agent/dist/modes/interactive/components/tool-execution.js");
  const provider = "qwen-r9700";
  const assistant = (id, content) => ({ type: "message", id, message: {
    role: "assistant", provider, content, stopReason: "stop",
  } });
  const result = (id, toolCallId, text) => ({ type: "message", id, message: {
    role: "toolResult", toolCallId, content: [{ type: "text", text }],
  } });
  const user = (id, content) => ({ type: "message", id, message: { role: "user", content } });
  const call = (id, query) => ({ type: "toolCall", id, name: "archive_search", arguments: { query } });
  const last = user("last", "Deleted prompt with `code` and [a link](https://example.test).");
  const promptText = "Deleted prompt with code and a link.";
  const entries = [
    user("kept-user", "Kept prompt."),
    assistant("earlier", [call("lookup", "Earlier call")]),
    result("earlier-result", "lookup", "Earlier result"),
    assistant("calls", [call("keep", "Kept call"), call("lookup", "Deleted call")]),
    result("kept-result", "keep", "Kept result"),
    result("deleted-result", "lookup", "Deleted result"),
    assistant("answer", [
      { type: "thinking", thinking: "Kept reasoning." },
      { type: "thinking", thinking: "Deleted **reasoning**." },
      { type: "text", text: "Kept answer." },
      { type: "text", text: "Deleted **answer**." },
    ]),
    last,
  ];
  const marker = (entryId, blockIndex) => ({ type: "custom", customType: "qwen-context-deleted-block-v1",
    data: { version: 1, entryId, blockIndex } });
  const markers = [marker("last", 0), marker("calls", 1), marker("answer", 1), marker("answer", 3)];
  const restorations = markers.map((entry) => ({ ...entry, customType: "qwen-context-restored-block-v1" }));
  const original = JSON.stringify(entries);
  const makeMode = (sessionEntries) => createTestMode(InteractiveMode, {
    runtimeHost: { session: { model: { provider }, sessionManager: {
      getCwd: () => process.cwd(), getEntry: (id) => sessionEntries.find(entry => entry.id === id),
    }, settingsManager: { getNotices, getShowImages: () => false,
      getImageWidthCells: () => 60 } } },
    isInitialized: true, chatContainer: new TranscriptContainer(), outputPad: 1,
    pendingTools: new Map(), completedToolCards: new Map(), ui: { requestRender() {} }, footer: { invalidate() {} },
    updatePendingMessagesDisplay() {},
    getMarkdownThemeWithSettings: () => markdownTheme, getMarkdownTransformers: () => [],
    getRegisteredToolDefinition: (name) => ({ name }),
  });
  const redBackground = theme.getColorMode() === "truecolor" ? "48;2;71;22;26" : "48;5;52";
  const renderRows = (mode) => mode.chatContainer[renderChunks](100).flat();
  const baselineFor = (rows, value) => rows.find(row => stripVTControlCharacters(row).includes(value));
  const deletableWords = [promptText, "Deleted reasoning.", "Deleted answer.", "Deleted call", "Deleted result"];
  const assertMarks = (mode, baseline, deletedWords = deletableWords) => {
    const rows = renderRows(mode);
    const keptWords = ["Kept prompt.", "Kept reasoning.", "Kept answer.", "Kept call", "Kept result", "Earlier call", "Earlier result"];
    for (const value of [...deletableWords, ...keptWords]) {
      const matches = rows.filter(row => stripVTControlCharacters(row).includes(value));
      assert.equal(matches.length, 1, value);
      const marked = deletedWords.includes(value);
      const painted = terminalCells(matches[0]);
      assert.deepEqual(painted.map(({ text, foreground }) => ({ text, foreground })),
        terminalCells(baselineFor(baseline, value)).map(({ text, foreground }) => ({ text, foreground })),
        `same text and foreground colours for ${value}`);
      assert.ok(painted.every(cell => (cell.background === redBackground) === marked), `background of ${value}`);
      assert.ok(painted.filter(cell => /\S/.test(cell.text)).every(cell => cell.strike === marked), `strike through ${value}`);
    }
    const userRow = rows.indexOf(baselineFor(rows, promptText));
    assert.ok(rows[userRow].includes("\x1b]8;;https://example.test\x1b\\"), "retains the original hyperlink");
    for (const padding of [rows[userRow - 1], rows[userRow + 1]]) {
      const paddingCells = terminalCells(padding);
      assert.equal(paddingCells.length, 100);
      assert.ok(paddingCells.every(cell => cell.text === " " &&
        (cell.background === redBackground) === deletedWords.includes(promptText) && !cell.strike));
    }
  };
  const live = makeMode(entries);
  live.renderSessionEntries(entries.slice(0, -1));
  await live.handleEvent({ type: "message_start", message: last.message });
  const baseline = renderRows(live);
  assert.ok(new Set(terminalCells(baselineFor(baseline, promptText)).filter(cell => /\S/.test(cell.text))
    .map(cell => cell.foreground)).size > 1, "inline code has a distinct original text colour");
  for (const entry of markers) await live.handleEvent({ type: "entry_appended", entry });
  assertMarks(live, baseline);
  assert.equal(JSON.stringify(entries), original, "rendering never mutates the original messages");

  const reopenedEntries = JSON.parse(JSON.stringify([...entries, ...markers]));
  const reopened = makeMode(reopenedEntries);
  reopened.renderSessionEntries(reopenedEntries);
  assertMarks(reopened, baseline);
  const expandedBaseline = makeMode(entries);
  expandedBaseline.renderSessionEntries(entries);
  for (const mode of [reopened, expandedBaseline]) {
    for (const card of mode.chatContainer.children) {
      if (card instanceof ToolExecutionComponent) card.setExpanded(true);
    }
  }
  assertMarks(reopened, renderRows(expandedBaseline));

  const partialRestorations = restorations.slice(0, -1);
  for (const entry of partialRestorations) {
    await live.handleEvent({ type: "entry_appended", entry });
    await reopened.handleEvent({ type: "entry_appended", entry });
  }
  assertMarks(live, baseline, ["Deleted answer."]);
  assertMarks(reopened, renderRows(expandedBaseline), ["Deleted answer."]);

  const partiallyRestoredEntries = JSON.parse(JSON.stringify([...entries, ...markers, ...partialRestorations]));
  const partiallyRestored = makeMode(partiallyRestoredEntries);
  partiallyRestored.renderSessionEntries(partiallyRestoredEntries);
  assertMarks(partiallyRestored, baseline, ["Deleted answer."]);

  await live.handleEvent({ type: "entry_appended", entry: restorations.at(-1) });
  assert.deepEqual(renderRows(live), baseline, "restoring every block recovers the original rows");
  await live.handleEvent({ type: "entry_appended", entry: markers[0] });
  assertMarks(live, baseline, [promptText]);
  const redeletedEntries = JSON.parse(JSON.stringify([...entries, ...markers, ...restorations, markers[0]]));
  const redeleted = makeMode(redeletedEntries);
  redeleted.renderSessionEntries(redeletedEntries);
  assertMarks(redeleted, baseline, [promptText]);
  assert.equal(JSON.stringify(entries), original, "restoring never mutates the original messages");
});

test("/context styles selected messages and thinking on display and replay independently of legacy block markers", { skip: !installed }, async () => {
  const { Container, markdownTheme, theme } = await modules();
  const { InteractiveMode } = await load("pi-coding-agent/dist/modes/interactive/interactive-mode.js");
  const provider = "qwen-r9700";
  const message = (id, message) => ({ type: "message", id, message });
  const assistant = (id, content) => message(id, { role: "assistant", provider, content, stopReason: "stop" });
  const text = (text) => ({ type: "text", text });
  const prompt = "Selected prompt with code.";
  const rationale = "Tool rationale.";
  const commentary = "Call commentary.";
  const query = "Selected tool call";
  const result = "Selected tool result.";
  const shellCommand = "printf 'Selected shell %s\\n' 'output.'";
  const shellOutput = "Selected shell output.";
  const privateThinking = "Selected thinking only.";
  const answer = "Unselected answer.";
  const earlierQuery = "Earlier tool call";
  const earlierResult = "Earlier tool result.";
  const call = (query) => ({ type: "toolCall", id: "lookup", name: "archive_search", arguments: { query } });
  const entries = [
    message("earlier-prompt", { role: "user", content: "Earlier prompt." }),
    assistant("earlier-use", [call(earlierQuery)]),
    message("earlier-result", { role: "toolResult", toolCallId: "lookup", content: [text(earlierResult)] }),
    message("prompt", { role: "user", content: "Selected prompt with `code`." }),
    assistant("tool-use", [
      { type: "thinking", thinking: rationale }, text(commentary), call(query),
    ]),
    message("tool-result", { role: "toolResult", toolCallId: "lookup", content: [text(result)] }),
    message("shell", { role: "bashExecution", command: shellCommand, output: shellOutput, exitCode: 0 }),
    assistant("answer", [{ type: "thinking", thinking: privateThinking }, text(answer)]),
  ];
  const makeMode = (sessionEntries, renderedEntries = sessionEntries) => {
    const mode = createTestMode(InteractiveMode, {
      runtimeHost: { session: {
        model: { provider }, extensionRunner: { getEntryRenderer() {} },
        sessionManager: {
          getCwd: () => process.cwd(), getEntry: (id) => sessionEntries.find(entry => entry.id === id),
          getEntries: () => sessionEntries, getBranch: () => sessionEntries, buildContextEntries: () => renderedEntries,
        },
        settingsManager: {
          getNotices, getShowImages: () => false, getImageWidthCells: () => 60,
        },
      } },
      isInitialized: true, chatContainer: new TranscriptContainer(), outputPad: 1,
      pendingTools: new Map(), completedToolCards: new Map(), ui: { requestRender() {} }, footer: { invalidate() {} },
      updatePendingMessagesDisplay() {},
      getMarkdownThemeWithSettings: () => markdownTheme, getMarkdownTransformers: () => [],
      getRegisteredToolDefinition: (name) => ({ name }),
    });
    mode.renderSessionEntries([...renderedEntries]);
    return mode;
  };
  const live = makeMode(entries);
  const append = async (customType, data) => {
    const entry = { type: "custom", id: `edit-${entries.length}`, customType, data: { version: 1, ...data } };
    entries.push(entry);
    await live.handleEvent({ type: "entry_appended", entry });
  };
  let preserveFutureThinking = false;
  const select = (entryIds, part, excluded) => {
    preserveFutureThinking ||= part === "thinking";
    return append("qwen-context-selection-v1", {
      changes: entryIds.map(entryId => ({ entryId, part, excluded })), preserveFutureThinking,
    });
  };
  const deleteBlock = (deleted) => append(deleted ? "qwen-context-deleted-block-v1" : "qwen-context-restored-block-v1",
    { entryId: "tool-use", blockIndex: 1 });
  const redBackground = theme.getColorMode() === "truecolor" ? "48;2;71;22;26" : "48;5;52";
  const selected = [prompt, rationale, commentary, query, result, shellCommand, shellOutput];
  const renderRows = (mode) => mode.chatContainer[renderChunks](100).flat();
  const matchingRows = (rows, value) => rows.filter(row => stripVTControlCharacters(row).includes(value));
  const baseline = renderRows(live);
  const assertRows = (rows, values, excluded) => {
    for (const value of values) {
      const matches = matchingRows(rows, value);
      assert.equal(matches.length, 1, `one visible row for ${value}`);
      if (!excluded.includes(value)) {
        assert.deepEqual(matches, matchingRows(baseline, value), `normal row for ${value}`);
        continue;
      }
      const cells = terminalCells(matches[0]);
      const original = terminalCells(matchingRows(baseline, value)[0]);
      const foreground = ({ text, foreground }) => ({ text, foreground });
      assert.deepEqual(cells.map(foreground), original.map(foreground), `original text and foreground for ${value}`);
      assert.ok(cells.every(cell => cell.background === redBackground), `red background for ${value}`);
      assert.ok(cells.filter(cell => /\S/.test(cell.text)).every(cell => cell.strike), `struck text for ${value}`);
    }
  };
  const assertSelection = (excluded) => {
    for (const mode of [live, makeMode(JSON.parse(JSON.stringify(entries)))]) {
      assertRows(renderRows(mode), [...selected, privateThinking, answer, earlierQuery, earlierResult], excluded);
    }
  };
  const messageIds = ["prompt", "tool-use", "tool-result", "shell"];
  await select(messageIds, "message", true);
  await select(["answer"], "thinking", true);
  await deleteBlock(true);
  assertSelection([...selected, privateThinking]);
  const savedBranch = JSON.parse(JSON.stringify(entries));
  const keptSuffix = savedBranch.filter(entry => entry.id === "shell" || entry.id === "answer");
  assertRows(renderRows(makeMode(savedBranch, keptSuffix)), [shellCommand, shellOutput, privateThinking, answer],
    [shellCommand, shellOutput, privateThinking]);
  await deleteBlock(false);
  assertSelection([...selected, privateThinking]);
  await deleteBlock(true);
  await select(messageIds, "message", false);
  assertSelection([commentary, privateThinking]);
  await select(["answer"], "thinking", false);
  assertSelection([commentary]);
  await deleteBlock(false);
  assertSelection([]);
  assert.deepEqual(renderRows(live), baseline);
});

test("exact query prefill appears inside the sent prompt and survives replay", { skip: !installed }, async () => {
  const { Container, markdownTheme, theme } = await modules();
  const { InteractiveMode } = await load("pi-coding-agent/dist/modes/interactive/interactive-mode.js");
  const { SessionManager } = await load("pi-coding-agent/dist/core/session-manager.js");
  const { ExtensionRunner } = await load("pi-coding-agent/dist/core/extensions/runner.js");
  const { default: installResponseMetrics } = await import("../integrations/pi/qwen-response-metrics.mjs");
  const provider = "qwen-r9700";
  const makeMode = (manager) => createTestMode(InteractiveMode, {
    runtimeHost: { session: { model: { provider }, sessionManager: manager, extensionRunner: { getEntryRenderer() {} },
      settingsManager: { getNotices } } },
    isInitialized: true, chatContainer: new TranscriptContainer(), outputPad: 1,
    pendingTools: new Map(), completedToolCards: new Map(), ui: { requestRender() {} }, footer: { invalidate() {} },
    updatePendingMessagesDisplay() {}, getMarkdownThemeWithSettings: () => markdownTheme, getMarkdownTransformers: () => [],
  });
  const plain = (row) => stripVTControlCharacters(row).trim();
  const rowsOf = (mode) => mode.chatContainer[renderChunks](100).flat();
  const user = (content) => ({ role: "user", content });
  const directory = await mkdtemp(join(tmpdir(), "pi-query-prefill-"));
  try {
    const manager = SessionManager.create(directory, join(directory, "sessions"));
    const live = makeMode(manager);
    const handlers = new Map(), edits = [];
    const appendEntry = (type, data) => {
      const id = manager.appendCustomEntry(type, data);
      edits.push(live.handleEvent({ type: "entry_appended", entry: manager.getEntry(id) }));
    };
    installResponseMetrics({ on: (type, handler) => handlers.set(type, handler), appendEntry });
    const previous = user("Repeated query.");
    const current = user(previous.content);
    const skill = '<skill name="fixture" location="/tmp/SKILL.md">\nSkill content.\n</skill>';
    const split = user(`${skill}\n\nSplit prompt.`);
    const standalone = user(skill);
    const queries = [current, split, standalone];
    const userIds = [];
    const emit = (type, event) => handlers.get(type)(event, { sessionManager: manager, model: { provider } });
    for (const message of [previous, ...queries]) {
      emit("message_start", { message });
      await live.handleEvent({ type: "message_start", message });
      userIds.push(manager.appendMessage(message));
    }
    assert.ok(!rowsOf(live).some(row => plain(row).startsWith("Message ·")), "no count before the authoritative receipt");
    const before = manager.buildSessionContext().messages;
    const queryPrefill = Symbol.for("qwen-r9700:query-prefill:v1");
    const usage = (items) => Object.defineProperty({ role: "assistant", provider, content: [] }, queryPrefill, { value: items });
    // A copied message with identical text is not a submitted user entry.
    const unbound = usage([{ message: user(current.content), tokens: 900 }]);
    emit("message_end", { message: unbound });
    const snapshots = await ExtensionRunner.prototype.emitContext.call({ createContext() {}, extensions: [] }, queries);
    assert.notEqual(snapshots[0], current, "Pi isolates extension context from the live messages");
    const rewritten = usage([{ message: { ...snapshots[0], content: "Replacement text." }, tokens: 901 }]);
    emit("message_end", { message: rewritten });
    const counts = [{ tokens: 1348, prefillMs: 1320, prefillScope: "prompt" }, { tokens: 0, prefillMs: 8 }, { tokens: 48 }];
    const partial = usage(snapshots.map((message, index) => ({ message, ...counts[index] })));
    emit("message_update", { message: { role: "assistant", provider, content: [] },
      assistantMessageEvent: { type: "usage_update", partial } });
    const retry = usage([{ message: current, tokens: 1 }]);
    emit("message_end", { message: partial });
    emit("message_end", { message: retry });
    await Promise.all(edits);
    assert.equal(edits.length, 1, "retries and later usage leave the first exact count in place");
    const receipt = manager.getBranch().find(entry => entry.customType === "qwen-query-prefill-v1");
    assert.deepEqual(receipt.data, { version: 1,
      queries: userIds.slice(1).map((entryId, index) => ({ entryId, ...counts[index] })) });
    assert.deepEqual(manager.buildSessionContext().messages, before, "query receipts never enter the model context");

    const initialLabels = ["Message · 1,348 tok prefilled in 1.3s (prompt)", "Message · 0 tok prefilled", "Message · 48 tok prefilled"];
    const assertFooters = (mode, expected) => {
      const rows = rowsOf(mode);
      const labels = rows.map(plain).filter(line => line.startsWith("Message ·"));
      assert.deepEqual(labels, expected);
      for (const [label, prompt] of [[labels[0], current.content], [labels[1], "Split prompt."]]) {
        const index = rows.findIndex(row => plain(row) === label);
        assert.equal(plain(rows[index - 2]), prompt);
        assert.ok(rows[index].includes(theme.getBgAnsi("userMessageBg")));
      }
    };
    assertFooters(live, initialLabels);
    const appendQueryUpdate = (queries) => appendEntry(receipt.customType, { version: 1, queries });
    appendQueryUpdate([
      { entryId: userIds[1], tokens: 1, overheadMs: 42 },
      { entryId: userIds[1], tokens: 1348, overheadMs: -1 },
      { entryId: userIds[2], tokens: 0, overheadMs: Infinity },
      { entryId: userIds[3], tokens: 48, overheadMs: "17" },
    ]);
    await Promise.all(edits);
    assertFooters(live, initialLabels);

    appendQueryUpdate([
      { entryId: userIds[1], tokens: 1348, overheadMs: 88.7 },
      { entryId: userIds[2], tokens: 0, overheadMs: 0 },
      { entryId: userIds[3], tokens: 48, overheadMs: 1250 },
    ]);
    appendQueryUpdate([{ entryId: userIds[1], tokens: 1348, prefillMs: 9, prefillScope: "batch", overheadMs: 10 }]);
    await Promise.all(edits);
    const measuredLabels = initialLabels.map((label, i) => `${label} · ${["89ms", "0ms", "1.3s"][i]} overhead`);
    assertFooters(live, measuredLabels);
    manager.appendMessage({ role: "assistant", provider, stopReason: "stop", content: [{ type: "text", text: "Got it." }] });
    const reopened = SessionManager.open(manager.getSessionFile());
    const replay = makeMode(reopened);
    replay.renderSessionEntries(reopened.buildContextEntries().filter(entry => entry.id !== receipt.id));
    assertFooters(replay, measuredLabels);
    const excludedId = reopened.appendCustomEntry("qwen-context-selection-v1", { version: 1,
      preserveFutureThinking: false, changes: [{ entryId: userIds[1], part: "message", excluded: true }] });
    await replay.handleEvent({ type: "entry_appended", entry: reopened.getEntry(excludedId) });
    const deletedFooter = rowsOf(replay).find(row => plain(row) === measuredLabels[0]);
    assert.match(deletedFooter, /\x1b\[9m/);
    assert.match(deletedFooter, /\x1b\[48;(?:2;71;22;26|5;52)m/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("/tools is separated from a compaction card by one plain row", { skip: !installed }, async () => {
  const { Container, markdownTheme, theme } = await modules();
  const { InteractiveMode } = await load("pi-coding-agent/dist/modes/interactive/interactive-mode.js");
  const { CompactionSummaryMessageComponent } = await load("pi-coding-agent/dist/modes/interactive/components/compaction-summary-message.js");
  const { installToolListing } = await import("../integrations/pi/qwen-tools.mjs");
  const mode = createTestMode(InteractiveMode, { chatContainer: new TranscriptContainer(), ui: { requestRender() {} } });
  const compact = new CompactionSummaryMessageComponent({
    role: "compactionSummary", summary: "Fixture summary", tokensBefore: 316495, elapsedMs: 58100,
  }, markdownTheme);
  mode.chatContainer.addChild(compact);
  let toolList;
  installToolListing({
    registerCommand(_name, command) { toolList = command; },
    getAllTools: () => [{ name: "archive_search", description: "Search archived messages" }],
    getActiveTools: () => ["archive_search"],
  });
  await toolList.handler("", { mode: "tui", ui: {
    theme, notify: (message, type) => mode.showExtensionNotify(message, type),
  } });

  for (const width of [72, 150]) {
    const rows = mode.chatContainer[renderChunks](width).flat();
    const count = compact.render(width).length;
    assert.ok(rows[count - 1].includes(theme.getBgAnsi("customMessageBg")), "card still ends with colored padding");
    assert.ok(!rows[count].includes(theme.getBgAnsi("customMessageBg")), "external gap is uncolored");
    assert.deepEqual(rows.slice(count).map((row) => stripVTControlCharacters(row).trim()), [
      "", "Loaded tools: 1 (1 enabled, 0 disabled)", "", "[enabled] archive_search — Search archived messages",
    ]);
  }
});

test("live and reopened transcripts keep compaction in order with message prefill and answer totals", { skip: !installed }, async (t) => {
  const { Container, markdownTheme, AssistantMessageComponent, theme } = await modules();
  const { InteractiveMode } = await load("pi-coding-agent/dist/modes/interactive/interactive-mode.js");
  const { SessionManager } = await load("pi-coding-agent/dist/core/session-manager.js");
  const provider = "qwen-r9700";
  const directory = await mkdtemp(join(tmpdir(), "pi-replay-totals-"));
  try {
    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2025, 9, 25, 23, 59, 58, 789) });
    const manager = SessionManager.create(directory, join(directory, "sessions"));
    const text = (text) => ({ type: "text", text });
    const user = (content) => manager.appendMessage({ role: "user", content });
    const answer = (response, total) => manager.appendMessage({ role: "assistant", provider, timestamp: Date.UTC(2020, 0, 1),
      stopReason: "stop", content: [text(response)], qwenResponseMetrics: { total } });
    const receive = (...queries) => manager.appendCustomEntry("qwen-query-prefill-v1", {
      version: 1, queries: queries.map(([entryId, tokens, prefillMs]) => ({ entryId, tokens, prefillMs })),
    });
    const makeMode = (sessionManager) => createTestMode(InteractiveMode, {
      runtimeHost: { session: { model: { provider }, sessionManager, extensionRunner: { getEntryRenderer() {} },
        settingsManager: { getNotices, getShowImages: () => false, getImageWidthCells: () => 60,
          getShowTerminalProgress: () => false } } },
      chatContainer: new TranscriptContainer(), isInitialized: true, outputPad: 1, pendingTools: new Map(), completedToolCards: new Map(),
      ui: { requestRender() {} }, footer: { invalidate() {} }, updatePendingMessagesDisplay() {},
      editor: { getText: () => "" }, updateEditorBorderColor() {}, renderProjectTrustWarningIfNeeded() {},
      clearStatusIndicator() {}, async flushCompactionQueue() {},
      getMarkdownThemeWithSettings: () => markdownTheme, getMarkdownTransformers: () => [],
      getRegisteredToolDefinition: (name) => ({ name }),
    });
    const rowsOf = (mode, width = 180) => mode.chatContainer[renderChunks](width).flat();
    const plain = (row) => stripVTControlCharacters(row).trim();
    const checkpointRows = (mode) => rowsOf(mode).map(plain).filter((row) =>
      row === "Retained answer before compaction." || row === "[compaction]" || row.startsWith("Compacted from ") ||
      row === "Answer after compaction.");

    const legacy = user("Prompt with four prefilled tokens.");
    receive([legacy, 4]);
    answer("Legacy answer.", { elapsedMs: 40_400, tokens: 2_731 });
    const late = user("Prompt with a late receipt.");
    answer("Answer before the receipt.", { elapsedMs: 1100, tokens: 5 });
    receive([late, 99]);

    const queued = user("Queued prompt one.");
    const zero = user("Queued prompt two.");
    const receiptId = receive([queued, 7], [zero, 0], [late, 99]);
    const toolCallId = "fixture-lookup";
    const toolUseId = manager.appendMessage({ role: "assistant", provider, stopReason: "toolUse",
      content: [{ type: "toolCall", id: toolCallId, name: "fixture", arguments: {} }] });
    manager.appendMessage({ role: "toolResult", toolCallId, toolName: "fixture", content: [text("Tool result.")], isError: false });
    receive([queued, 123], [zero, 88]);
    const retainedTotal = "Total 7.0s (overhead 7.0s) · 30 tok generated";
    answer("Retained answer before compaction.", { elapsedMs: 7000, tokens: 30 });
    const assertCompactionGap = (mode, width) => {
      const rows = rowsOf(mode, width);
      const total = rows.findIndex(row => plain(row).startsWith(retainedTotal));
      const card = rows.findIndex(row => plain(row) === "[compaction]");
      assert.ok(total >= 0 && total < card - 2);
      assert.equal(rows.slice(total, card - 2).map(plain).join(" "), `${retainedTotal} · 2025-10-25 23:59:58`);
      assert.equal(rows[card - 2], "", "one neutral row separates the total and compaction card");
      assert.equal(plain(rows[card - 1]), "");
      assert.ok(rows[card - 1].includes(theme.getBgAnsi("customMessageBg")), "the card keeps its colored top padding");
    };
    const result = { summary: "Fixture summary.", firstKeptEntryId: toolUseId, tokensBefore: 200, details: { elapsedMs: 43 } };
    const compactionId = manager.appendCompaction(result.summary, result.firstKeptEntryId, result.tokensBefore, result.details);
    const beforeCompletion = await readFile(manager.getSessionFile());
    const live = makeMode(manager);
    await live.handleEvent({ type: "compaction_end", reason: "manual", result });
    const liveCheckpoint = checkpointRows(live);
    assert.deepEqual(liveCheckpoint.slice(0, 2), ["Retained answer before compaction.", "[compaction]"]);
    assert.equal(liveCheckpoint.length, 3, "one completion card appears in the live transcript");
    assert.match(liveCheckpoint[2], /^Compacted from 200 tokens in 43ms /);
    assertCompactionGap(live, 180);
    assertCompactionGap(live, 64);
    assert.deepEqual(await readFile(manager.getSessionFile()), beforeCompletion);
    const beforeReceipt = makeMode(SessionManager.open(manager.getSessionFile()));
    beforeReceipt.renderInitialMessages();
    assert.deepEqual(checkpointRows(beforeReceipt), liveCheckpoint);
    assertCompactionGap(beforeReceipt, 64);

    const timingId = manager.appendCustomEntry("qwen-radiance-compaction-timing-v1", { compactionEntryId: compactionId, elapsedMs: 2200 });
    await live.handleEvent({ type: "entry_appended", entry: manager.getEntry(timingId) });
    assert.match(checkpointRows(live)[2], /^Compacted from 200 tokens in 2\.2s /);
    const compactedAnswerId = answer("Answer after compaction.", { elapsedMs: 2200, tokens: 20, prefilledTokens: 5 });

    receive([user("Prompt with combined saved prefill."), 6]);
    answer("Combined-prefill answer.", { elapsedMs: 3300, tokens: 9, prefilledTokens: 10, messagePrefilledTokens: 6 });
    receive([user("Prompt with message-only saved prefill."), 4]);
    answer("Message-only prefill answer.", { elapsedMs: 1900, tokens: 8, prefilledTokens: 4, messagePrefilledTokens: 4 });
    receive([user("Prompt with estimated tool prefill."), 7]);
    answer("Estimated-prefill answer.", { elapsedMs: 4400, tokens: 8, prefilledTokens: 10, prefillEstimated: true });
    receive([user("Prompt with an estimated generation count."), 3]);
    answer("Estimated-generation answer.", { elapsedMs: 5500, tokens: 12, estimated: true,
      prefilledTokens: 5, messagePrefilledTokens: 3 });
    const call = (id, elapsedMs) => ({ role: "assistant", provider, stopReason: "toolUse",
      content: [{ type: "toolCall", id, name: "fixture", arguments: {} }],
      qwenResponseMetrics: { toolCalls: [{ id, exact: true, tokens: 1, elapsedMs }] } });
    const resultMessage = (id, elapsedMs) => manager.appendMessage({ role: "toolResult", toolCallId: id,
      toolName: "fixture", content: [text("Tool result.")], qwenToolElapsedMs: elapsedMs });
    const toolPrefill = Symbol.for("qwen-r9700:tool-prefill:v1");
    receive([user("Legacy completed turn with independent phase receipts."), 21, 120]);
    manager.appendMessage(call("complete", 35));
    resultMessage("complete", 180);
    manager.appendMessage({ role: "assistant", provider, stopReason: "stop", content: [text("Saved final answer.")],
      qwenResponseMetrics: { blocks: [{ index: 0, elapsedMs: 80, tokens: 8, exact: true }],
        total: { elapsedMs: 900, tokens: 9 } },
      [toolPrefill]: { toolCallIds: ["complete"], tokens: 15, prefillMs: 230 } });
    receive([user("Prompt stopped in a tool."), 17, 125]);
    manager.appendMessage(call("first", 100));
    resultMessage("first", 350);
    manager.appendMessage({ ...call("second", 150), [toolPrefill]: { toolCallIds: ["first"], tokens: 12, prefillMs: 500 } });
    resultMessage("second", 400);
    t.mock.timers.tick(1500);
    const standalone = manager.appendCustomEntry("qwen-turn-stopped", { elapsedMs: 1800, stopped: true, tokens: 26 });
    user("Prompt stopped partway.");
    manager.appendMessage(call("third", 50));
    resultMessage("third", 960);
    const interrupted = manager.appendMessage({ role: "assistant", provider, stopReason: "aborted", errorMessage: "Operation aborted",
      content: [text("A partial answer.")], qwenResponseMetrics: { total: { elapsedMs: 12_700, stopped: true, tokens: 603 } },
      [toolPrefill]: { toolCallIds: ["third"], tokens: 6, prefillMs: 100 } });
    receive([user("Turn with saved request timing."), 12, 150]);
    const savedPhases = { elapsedMs: 700, clientSetupMs: 70, serverSetupMs: 30, admissionMs: 50,
      requestOverheadMs: 30, requestOverheadEstimated: true, unattributedMs: 520,
      completedAt: Date.UTC(2025, 9, 24, 19, 4, 3, 210) };
    const timedAnswer = answer("Response with saved timing.", savedPhases);
    const recomputed = user("Prompt after history replay.");
    receive([late, 2000], [recomputed, 21, 14_600]);
    manager.appendMessage(call("scoped", 35));
    resultMessage("scoped", 180);
    const wholePromptTotal = { elapsedMs: 70_000, tokens: 10_173, prefilledTokens: 134_643,
      prefillCountScope: "turn", generationMs: 51_900, prefillMs: 15_600, toolMs: 1300 };
    const replayedAnswerId = manager.appendMessage({ role: "assistant", provider, stopReason: "stop", content: [text("Cold answer.")],
      qwenResponseMetrics: { total: wholePromptTotal },
      [toolPrefill]: { toolCallIds: ["scoped"], tokens: 4012, sharedTokens: 12,
        toolTokens: [{ toolCallId: "scoped", tokens: 4000 }] } });
    receive([user("Prompt without a verified batch breakdown."), 21, 14_600]);
    manager.appendMessage(call("unscoped", 35));
    resultMessage("unscoped", 180);
    const failed = { ...wholePromptTotal, terminalReason: "error" };
    manager.appendMessage({ role: "assistant", provider, stopReason: "error", content: [],
      [toolPrefill]: { toolCallIds: ["unscoped"], tokens: 134_622 } });
    manager.appendCustomEntry("qwen-turn-terminal", failed);

    t.mock.timers.tick(86_400_000);
    const reopened = SessionManager.open(manager.getSessionFile());
    const saved = await readFile(manager.getSessionFile());
    const modelContext = structuredClone(reopened.buildSessionContext().messages);
    const branch = reopened.getBranch();
    const expected = [
      "Total 40.4s (overhead 40.4s) · 2,731 tok generated",
      "Total 1.1s (overhead 1.1s) · 5 tok generated",
      retainedTotal,
      "Total 2.2s (overhead 2.2s) · 25 tok (20 generated · 5 prefilled)",
      "Total 3.3s (overhead 3.3s) · 19 tok (9 generated · 10 prefilled)",
      "Total 1.9s (overhead 1.9s) · 12 tok (8 generated · 4 prefilled)",
      "Total 4.4s (overhead 4.4s) · 8 tok generated",
      "Total 5.5s (overhead 5.5s) · 5 tok prefilled",
      "Total 900ms (generation ~115ms · prefill 350ms · tools 180ms · overhead ~255ms) · 9 tok generated",
    ].map(label => label + " · 2025-10-25 23:59:58");
    expected.push("Total 700ms (overhead ~700ms) · 2025-10-24 19:04:03");
    expected.push("Total 1m 10s (generation 51.9s · prefill 15.6s · tools 1.3s · overhead 1.2s) · 14,206 tok (10,173 generated · 4,033 prefilled) · 2025-10-26 00:00:00");
    const totals = (mode) => rowsOf(mode).map(plain).filter(row => row.startsWith("Total "));
    const full = makeMode(reopened);
    full.renderSessionEntries(branch);
    assert.deepEqual(totals(full), expected);
    const savedRows = rowsOf(full).map(plain);
    assert.match(savedRows.find(row => row.startsWith("Failed 1m 10s")), /10,173 tok generated$/);
    assert.deepEqual(reopened.getEntry(replayedAnswerId).message.qwenResponseMetrics.total, wholePromptTotal);
    const firstTotal = savedRows.indexOf(expected[0]);
    assert.deepEqual(savedRows.slice(firstTotal, firstTotal + 4), [expected[0], "", "", "Prompt with a late receipt."]);
    assert.equal(rowsOf(full)[firstTotal + 1], "", "the separator remains outside the prompt with a saved receipt");
    assert.match(stripVTControlCharacters(full.chatContainer.render(100).join("\n")), /Message · 4 tok prefilled/);
    const stoppedRows = mode => mode.chatContainer[renderChunks](180).flat().map(plain).filter(row => row.startsWith("Stopped "));
    const expectedStops = [
      "Stopped 1.8s (generation ~250ms · prefill 625ms · tools 750ms · overhead ~175ms) · 26 tok generated · 2025-10-26 00:00:00",
      "Stopped 12.7s (tools 960ms · overhead 11.7s) · 603 tok generated · 2025-10-26 00:00:00",
    ];
    assert.deepEqual(stoppedRows(full), expectedStops);
    assert.deepEqual(reopened.getEntry(timedAnswer).message.qwenResponseMetrics.total, savedPhases);
    assert.deepEqual(reopened.getEntry(standalone).data, { elapsedMs: 1800, stopped: true, tokens: 26 });
    // A standalone stop with a missing output count could have an unrecorded
    // in-flight response. A newer stop can intentionally have only one phase.
    for (const data of [{ elapsedMs: 1800, stopped: true }, { elapsedMs: 1800, stopped: true, tokens: 26, toolMs: 65 },
      { elapsedMs: 1800, stopped: true, tokens: 26, unattributedMs: 1800 }]) {
      const stop = { ...reopened.getEntry(standalone), data };
      const totals = full.collectReplayedTurnTotals(branch.map(entry => entry.id === standalone ? stop : entry));
      assert.deepEqual(totals.get(stop), { ...data, completedAt: Date.parse(stop.timestamp) });
    }
    for (const timestamp of [undefined, "invalid", "2025-10-26T00:00:00"]) {
      const stop = { ...reopened.getEntry(standalone), timestamp };
      assert.equal(full.collectReplayedTurnTotals([stop]).get(stop), undefined);
    }
    const offsetStop = { ...reopened.getEntry(standalone), timestamp: "2025-10-26T01:00:00+01:00" };
    assert.equal(full.collectReplayedTurnTotals([offsetStop]).get(offsetStop).completedAt, Date.UTC(2025, 9, 26));
    assert.ok(full.chatContainer.children.some(child => child instanceof AssistantMessageComponent &&
      child.lastMessage === reopened.getEntry(interrupted).message));
    const retained = reopened.buildContextEntries();
    assert.deepEqual(retained.slice(0, 2).map(({ id }) => id), [compactionId, toolUseId]);
    assert.ok(!retained.some(entry => entry.id === receiptId || entry.id === queued || entry.id === zero));
    const mode = makeMode(reopened);
    mode.renderInitialMessages();
    assert.deepEqual(checkpointRows(mode), [...checkpointRows(live), "Answer after compaction."]);
    assertCompactionGap(mode, 180);
    assert.equal(modelContext[0].role, "compactionSummary");
    assert.deepEqual(reopened.buildSessionContext().messages, modelContext);
    assert.deepEqual(totals(mode), expected.slice(2));
    assert.deepEqual(stoppedRows(mode), expectedStops);
    const originalMessage = reopened.getEntry(compactedAnswerId).message;
    assert.ok(mode.chatContainer.children.some(child => child instanceof AssistantMessageComponent && child.lastMessage === originalMessage));
    assert.deepEqual(originalMessage.qwenResponseMetrics.total, { elapsedMs: 2200, tokens: 20, prefilledTokens: 5 });
    assert.deepEqual(await readFile(manager.getSessionFile()), saved);

    const deletedId = reopened.appendCustomEntry("qwen-context-deleted-block-v1", {
      version: 1, entryId: compactedAnswerId, blockIndex: 0,
    });
    await mode.handleEvent({ type: "entry_appended", entry: reopened.getEntry(deletedId) });
    assert.match(rowsOf(mode).find(row => plain(row) === "Answer after compaction."), /\x1b\[9m/);
    assert.deepEqual(totals(mode), expected.slice(2));
    const reopenedWithDeletion = makeMode(SessionManager.open(manager.getSessionFile()));
    reopenedWithDeletion.renderInitialMessages();
    assert.match(rowsOf(reopenedWithDeletion).find(row => plain(row) === "Answer after compaction."), /\x1b\[9m/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("all transcript block pairs share one spacing policy in both renderers", { skip: !installed }, async () => {
  const { Text } = await modules();
  const kinds = Object.keys(layout.transcriptKinds);
  const ordinary = new Set(["user", "skill", "reasoning", "answer", "toolCall", "toolResult", "bash", "compaction", "branch", "custom"]);
  const notices = new Set(["error", "warning", "status"]);
  const block = (kind) => layout.transcriptBlock(new Text(kind + " with some content that can wrap", 1, 0), kind);
  for (const a of kinds) for (const b of kinds) {
    const chat = new TranscriptContainer();
    const first = block(a), second = block(b);
    chat.addChild(first);
    chat.addChild({ render: () => [], invalidate() {} });
    const gap = !ordinary.has(a) || !ordinary.has(b);
    for (const width of [24, 110]) {
      const before = [...(notices.has(a) ? [""] : []), ...first.render(width)];
      assert.deepEqual(chat.render(width), before, "no space reserved for an invisible child");
      chat.addChild(second);
      const expected = [...before, ...(gap ? [""] : []), ...second.render(width)];
      assert.deepEqual(chat[renderChunks](width).flat(), expected, a + " then " + b);
      const rows = chat.render(width);
      assert.deepEqual(rows, expected, "replay of " + a + " then " + b);
      assert.equal(chat.render(width), rows, "unchanged flattened rows retain identity");
      chat.removeChild(second);
      assert.deepEqual(chat[renderChunks](width).flat(), before);
    }
  }
});

test("wrapped totals separate consecutive assistant blocks across streaming, replay and hidden reasoning", { skip: !installed }, async () => {
  const { makeMode } = await toolCardFixture();
  const provider = "fixture";
  const first = { role: "assistant", provider, stopReason: "stop", content: [{ type: "text", text: "Done." }],
    qwenResponseMetrics: { total: { elapsedMs: 3700, generationMs: 2400, toolMs: 0, prefillMs: 224, tokens: 111, prefilledTokens: 5 } } };
  const second = { role: "assistant", provider, stopReason: "stop", content: [{ type: "thinking", thinking: "Next step." }] };
  for (const width of [37, 160]) {
    const live = makeMode(provider);
    live.addMessageToChat(first);
    const rows = mode => mode.chatContainer[renderChunks](width).flat();
    const before = rows(live);
    const boundary = before.length;
    assert.ok(stripVTControlCharacters(before.at(-1)).trim(), "total ends on a nonempty row");
    await live.handleEvent({ type: "message_start", message: { ...second, content: [] } });
    assert.deepEqual(rows(live), before);
    const component = live.streamingComponent;
    await live.handleEvent({ type: "message_update", message: second, assistantMessageEvent: {
      type: "thinking_delta", contentIndex: 0, partial: second, delta: "Next step.",
    } });
    const check = mode => {
      const lines = rows(mode);
      assert.deepEqual(lines.slice(0, boundary), before);
      assert.equal(lines[boundary], "");
      assert.match(lines[boundary + 1], /\x1b\[48[;:]/, "the reasoning card still has its tinted top row");
      assert.equal(stripVTControlCharacters(lines[boundary + 2]).trim(), "Next step.");
      assert.deepEqual(mode.chatContainer.render(width), lines);
    };
    check(live);
    await live.handleEvent({ type: "message_end", message: second });
    check(live);
    const replay = makeMode(provider);
    replay.renderSessionItems([first, second]);
    check(replay);
    component.setHiddenThinkingLabel("");
    component.setHideThinkingBlock(true);
    assert.deepEqual(rows(live), before, "hiding the only content removes the gap");
    live.addMessageToChat({ ...first, qwenResponseMetrics: undefined });
    assert.equal(rows(live)[boundary], "");
    assert.ok(rows(live)[boundary + 1], "only one gap before the following answer");
  }
});

test("transcript separators keep click targets and cached chunks aligned", { skip: !installed }, () => {
  const chat = new TranscriptContainer();
  const first = Object.freeze(["one"]), second = Object.freeze(["two"]);
  const clicks = [];
  chat.addChild(layout.transcriptBlock({ render: () => first }, "total"));
  chat.addChild({ render: () => [], [renderChunks]: () => [[], []] });
  chat.addChild({ render: () => second, handleMouse: event => { clicks.push(event.y); return { handled: true }; } });
  const chunks = chat[renderChunks](80).filter(part => part.length);
  assert.deepEqual(chunks.flat(), ["one", "", "two"]);
  assert.equal(chunks[0], first);
  assert.equal(chunks[2], second);
  assert.deepEqual(chat.render(80), chunks.flat());
  for (const y of [1, 2]) chat.handleMouse({ y, x: 0, height: 3, width: 80 });
  assert.deepEqual(clicks, [0]);
});

test("legacy notification padding, warnings and failed turn receipts share one separator", { skip: !installed }, async () => {
  const { makeMode } = await toolCardFixture();
  const mode = makeMode("fixture");
  mode.addMessageToChat({ role: "user", content: "First" });
  mode.showExtensionNotify("\n\nReport\n\nParagraph\n", "info");
  mode.showWarning("Check this.");
  mode.showError("Request failed.\n");
  mode.addCustomEntryToChat({ type: "custom", customType: "qwen-turn-terminal", data: {
    elapsedMs: 100, terminalReason: "error",
  } });
  mode.addMessageToChat({ role: "user", content: "Next" });
  const rows = mode.chatContainer[renderChunks](90).flat();
  assert.deepEqual(rows.map(row => stripVTControlCharacters(row).trim()), [
    "", "First", "", "", "Report", "", "Paragraph", "", "Warning: Check this.",
    "", "Error: Request failed.", "", "Failed 100ms (overhead 100ms)", "", "", "Next", "",
  ]);
  assert.deepEqual(mode.chatContainer.render(90), rows);
});

test("wrapped provider errors have one clear row between attempts, the retry summary and the next prompt", { skip: !installed }, async () => {
  const { makeMode, theme } = await toolCardFixture();
  const provider = "fixture";
  const user = { role: "user", content: "Start it" };
  const failure = { role: "assistant", provider, stopReason: "error", content: [],
    errorMessage: '503: {"message":"worker unreachable","retryable":true}' };
  const live = makeMode(provider);
  live.updatePendingMessagesDisplay = () => {};
  await live.handleEvent({ type: "message_start", message: user });
  for (let i = 0; i < 3; i++) {
    await live.handleEvent({ type: "message_start", message: { ...failure, stopReason: "stop" } });
    await live.handleEvent({ type: "message_end", message: { ...failure } });
  }
  const replay = makeMode(provider);
  replay.renderSessionItems([user, ...Array.from({ length: 3 }, () => ({ ...failure }))]);
  await live.handleEvent({ type: "auto_retry_end", success: false, attempt: 2, finalError: "Retry cancelled" });
  for (const mode of [live, replay]) {
    mode.addMessageToChat(user);
    for (const width of [42, 100]) {
      const rows = mode.chatContainer[renderChunks](width).flat();
      assert.deepEqual(rows, mode.chatContainer.render(width));
      const plain = rows.map(row => stripVTControlCharacters(row).trim());
      const errors = plain.flatMap((line, i) => line.startsWith("Error:") ? [i] : []);
      assert.equal(errors.length, mode === live ? 4 : 3);
      const prompt = plain.lastIndexOf(user.content) - 1;
      assert.ok(rows[prompt].includes(theme.getBgAnsi("userMessageBg")));
      const gaps = plain.flatMap((line, i) => !line && !rows[i].includes(theme.getBgAnsi("userMessageBg")) ? [i] : []);
      assert.deepEqual(gaps, [...errors.map(i => i - 1), prompt - 1]);
    }
  }
});

test("the model picker leaves a blank row on both sides of its confirmation", { skip: !installed }, async () => {
  const { makeMode, theme } = await toolCardFixture();
  for (const persist of [false, true]) {
    const mode = makeMode("fixture");
    const model = { provider: "fixture", id: "picked" };
    mode.session.scopedModels = [];
    mode.session.modelRuntime = { getAvailableSnapshot: () => [], getError: () => undefined };
    mode.session.setModel = async () => {};
    mode.settingsManager.getDefaultProvider = mode.settingsManager.getDefaultModel = () => undefined;
    mode.updateAvailableProviderCount = mode.updateEditorBorderColor = mode.maybeWarnAboutAnthropicSubscriptionAuth = () => {};
    let selector;
    mode.showSelector = create => { selector = create(() => {}); };
    mode.showError("Retry failed");
    mode.showModelSelector();
    selector.dispose();
    await (persist ? selector.component.onSelectAsDefaultCallback(model) : selector.component.onSelectCallback(model));
    mode.addMessageToChat({ role: "user", content: "Start it" });
    const rows = mode.chatContainer[renderChunks](80).flat();
    assert.deepEqual(rows.map(row => stripVTControlCharacters(row).trim()), [
      "", "Error: Retry failed", "", persist ? "Default model: fixture/picked" : "Model: picked", "", "", "Start it", "",
    ]);
    assert.ok(rows.at(-3).includes(theme.getBgAnsi("userMessageBg")));
  }
});

test("transcript blocks preserve colored padding and separate prompts after Total", { skip: !installed }, async () => {
  const { Container, markdownTheme, Text, theme } = await modules();
  const { InteractiveMode } = await load("pi-coding-agent/dist/modes/interactive/interactive-mode.js");
  const provider = "qwen-r9700";
  const makeMode = () => createTestMode(InteractiveMode, {
    runtimeHost: { session: { model: { provider }, settingsManager: { getNotices },
      extensionRunner: { getEntryRenderer: () => () => new Text("Backend diagnostic.\nRetry the request.", 1, 0) } } },
    chatContainer: new TranscriptContainer(), isInitialized: true, outputPad: 1, pendingTools: new Map(), completedToolCards: new Map(),
    ui: { requestRender() {} }, footer: { invalidate() {} }, updatePendingMessagesDisplay() {},
    getMarkdownThemeWithSettings: () => markdownTheme, getMarkdownTransformers: () => [],
  });
  const final = { role: "assistant", provider, stopReason: "stop", content: [{ type: "text", text: "Done." }],
    qwenResponseMetrics: { total: { elapsedMs: 1200, tokens: 2 } } };
  const aborted = { role: "assistant", provider, stopReason: "aborted", content: [{ type: "text", text: "Working." }] };
  const stopped = { ...aborted, qwenResponseMetrics: { total: { elapsedMs: 1400, stopped: true } } };
  const failed = { role: "assistant", provider: "qwen4-r9700", stopReason: "error", content: [],
    errorMessage: "Qwen4 is unavailable. Wait for backend readiness, then retry." };
  const diagnostic = { type: "custom", customType: "qwen-radiance-transport-error-v1", data: {} };
  const user = { role: "user", content: "Next prompt." };
  const plain = (row) => stripVTControlCharacters(row).trim();
  const rowsOf = (mode) => mode.chatContainer[renderChunks](80).flat();
  const bareBlank = (row) => plain(row) === "" && !/\x1b\[48[;:]/.test(row);
  const assertPromptPadding = (mode, notice, footerPadding = 0, gapBeforePrompt = false, gapBeforeNotice = false) => {
    const rows = rowsOf(mode);
    const index = rows.findIndex((row) => plain(row) === notice);
    assert.ok(index >= 0, `the previous answer produced ${notice}`);
    const gap = index + 1 + footerPadding;
    const prompt = gap + Number(gapBeforePrompt);
    if (footerPadding) {
      const background = terminalCells(rows[index]).find(cell => cell.text.trim()).background;
      const paddingCells = terminalCells(rows[index + 1]);
      assert.equal(paddingCells.length, 80);
      assert.ok(paddingCells.every(cell => cell.text === " " && cell.background === background),
        `the bottom padding matches the background of ${notice}`);
    }
    assert.deepEqual(rows.slice(prompt, prompt + 2).map(plain), ["", user.content]);
    assert.ok(rows[prompt].includes(theme.getBgAnsi("userMessageBg")), "the prompt supplies its own colored top row");
    const expectedGaps = [];
    if (gapBeforeNotice) expectedGaps.push(index - 1);
    if (gapBeforePrompt) expectedGaps.push(gap);
    assert.deepEqual(rows.flatMap((row, i) => bareBlank(row) ? [i] : []), expectedGaps);
    if (gapBeforePrompt) assert.equal(rows[gap], "", "the gap appears before the colored prompt card");
  };
  for (const [message, notice, padding = 0] of [[final, "Total 1.2s (overhead 1.2s) · 2 tok generated"], [aborted, "Operation aborted"],
    [stopped, "Stopped 1.4s (overhead 1.4s)", 1], [failed, `Error: ${failed.errorMessage}`]]) {
    const live = makeMode();
    await live.handleEvent({ type: "message_start", message: message === failed ? message :
      { ...message, stopReason: "stop", qwenResponseMetrics: undefined } });
    await live.handleEvent({ type: "message_end", message: { ...message } });
    assert.equal(plain(rowsOf(live).at(-1 - padding)), notice);
    await live.handleEvent({ type: "message_start", message: user });
    assertPromptPadding(live, notice, padding, true, message === failed || message === aborted);

    const reopened = makeMode();
    reopened.renderSessionItems(JSON.parse(JSON.stringify([message, user])));
    assertPromptPadding(reopened, notice, padding, true, message === failed || message === aborted);
  }

  const live = makeMode();
  live.showError("Local connection refused.");
  await live.handleEvent({ type: "message_start", message: user });
  assertPromptPadding(live, "Error: Local connection refused.", 0, true, true);

  const diagnosed = makeMode();
  diagnosed.renderSessionItems([failed, diagnostic, user]);
  const diagnosticRows = rowsOf(diagnosed).map(plain);
  assert.deepEqual(diagnosticRows, [
    "", `Error: ${failed.errorMessage}`, "", "Backend diagnostic.", "Retry the request.", "", user.content, "",
  ]);
  assert.ok(rowsOf(diagnosed).at(-3).includes(theme.getBgAnsi("userMessageBg")));

  const reloaded = makeMode();
  reloaded.addMessageToChat(stopped);
  reloaded.showStatus("Reloaded keybindings");
  reloaded.addMessageToChat(user);
  const rows = rowsOf(reloaded);
  const stop = rows.findIndex(row => plain(row) === "Stopped 1.4s (overhead 1.4s)");
  assert.deepEqual(rows.slice(stop + 1, stop + 4).map(plain), ["", "", "Reloaded keybindings"]);
  assert.ok(!bareBlank(rows[stop + 1]), "the stopped card keeps its colored bottom padding");
  assertPromptPadding(reloaded, "Reloaded keybindings", 0, true, true);

  const switched = makeMode();
  switched.findExactModelMatch = async id => ({ id, provider });
  switched.session.setModel = async model => { switched.session.model = model; };
  switched.updateEditorBorderColor = switched.maybeWarnAboutAnthropicSubscriptionAuth = switched.checkDaxnutsEasterEgg = () => {};
  await switched.handleEvent({ type: "message_start", message: { ...aborted, stopReason: "stop" } });
  await switched.handleEvent({ type: "message_end", message: stopped });
  switched.showStatus("Refreshing model catalogs…");
  await switched.handleModelCommand("old-model");
  await switched.handleModelCommand("new-model");
  await switched.handleEvent({ type: "message_start", message: user });
  const switchedRows = rowsOf(switched);
  const notice = switchedRows.findIndex(row => plain(row) === "Model: new-model");
  assert.deepEqual(switchedRows.slice(notice - 3, notice + 4).map(plain),
    ["Stopped 1.4s (overhead 1.4s)", "", "", "Model: new-model", "", "", user.content]);
  assert.deepEqual(switchedRows.filter(bareBlank), [switchedRows[notice - 1], switchedRows[notice + 1]]);
  assert.ok(switchedRows[notice + 2].includes(theme.getBgAnsi("userMessageBg")));

  const withoutTotal = makeMode();
  withoutTotal.renderSessionItems([{ ...final, qwenResponseMetrics: undefined }, user]);
  assertPromptPadding(withoutTotal, "Done.", 1);

  const firstInput = { role: "user", content: "First prompt." };
  const first = makeMode();
  await first.handleEvent({ type: "message_start", message: firstInput });
  assert.ok(!rowsOf(first).some(bareBlank), "the first block needs no separator");
  await first.handleEvent({ type: "message_start", message: user });
  assertPromptPadding(first, firstInput.content, 1);
  const adjacent = makeMode();
  adjacent.renderSessionItems([firstInput, user]);
  assert.deepEqual(rowsOf(adjacent), rowsOf(first));

  const paragraphs = makeMode();
  paragraphs.renderSessionItems([{ ...user, content: "First paragraph.\n\nSecond paragraph." }]);
  const paragraphRows = rowsOf(paragraphs);
  const paragraph = paragraphRows.findIndex((row) => plain(row) === "First paragraph.");
  assert.deepEqual(paragraphRows.slice(paragraph, paragraph + 3).map(plain), ["First paragraph.", "", "Second paragraph."]);
  assert.ok(paragraphRows[paragraph + 1].includes(theme.getBgAnsi("userMessageBg")));

  const skill = { role: "user", content: '<skill name="fixture" location="/tmp/SKILL.md">\nSkill content.\n</skill>\n\nNext prompt.' };
  const expandedInput = makeMode();
  expandedInput.renderSessionItems([firstInput, skill]);
  const skillRows = rowsOf(expandedInput);
  assert.ok(!skillRows.some(bareBlank));
  assert.match(skillRows.map(plain).join("\n"), /First prompt\.[\s\S]*fixture[\s\S]*Next prompt\./);
});

test("direct Termux Mosh scrolls the whole Pi document and keeps its place during output and keyboard resizes", { skip: !installed }, async (t) => {
  const { createInteractiveTui, InteractiveMode } = await load("pi-coding-agent/dist/modes/interactive/interactive-mode.js");
  const { SettingsManager } = await load("pi-coding-agent/dist/core/settings-manager.js");
  const keys = ["MOSH_NATIVE_TERMUX", "TMUX", "STY", "ZELLIJ"];
  const saved = keys.map(key => process.env[key]);
  t.after(() => keys.forEach((key, i) => {
    if (saved[i] === undefined) delete process.env[key];
    else process.env[key] = saved[i];
  }));
  for (const key of keys) delete process.env[key];
  function mode(settings) { return SettingsManager.inMemory(settings).getTuiMode(); }
  assert.equal(mode(), "regular");
  process.env.MOSH_NATIVE_TERMUX = "1";
  for (const key of ["TMUX", "STY", "ZELLIJ"]) {
    process.env[key] = "multiplexer";
    assert.equal(mode(), "regular");
    delete process.env[key];
  }
  assert.equal(mode({ tuiMode: "regular" }), "regular");
  assert.equal(mode({ tuiMode: "fullscreen" }), "fullscreen");
  assert.equal(mode(), "fullscreen");
  const writes = [];
  const terminal = { columns: 72, rows: 24, write: data => writes.push(data) };
  const ui = createInteractiveTui({
    tuiMode: mode(), termuxMoshViewport: SettingsManager.inMemory().usesTermuxMoshViewport(), terminal,
  });
  ui.requestRender = () => {};
  const answer = Array.from({ length: 160 }, (_, i) => `Record ${i}`);
  const editor = { render: () => ["EDITOR"], getText: () => "draft", invalidate() {} };
  const parts = [{ render: () => answer.slice(), invalidate() {} }, editor, { render: () => ["FOOTER"], invalidate() {} }];
  InteractiveMode.prototype.mountInteractiveTui.call({ termuxMoshViewport: true }, ui, parts);
  ui.setFocus(editor);
  ui.beforeTerminalStart();
  const paint = () => {
    ui.renderNow();
    return ui.previousScreen.map(row => stripVTControlCharacters(row).trimEnd());
  };
  assert.deepEqual(paint(), [...answer.slice(-22), "EDITOR", "FOOTER"]);
  assert.match(writes.join(""), /\x1b\[\?1002h/);
  assert.doesNotMatch(writes.join(""), /\x1b\[\?1003h|Record 0\b/);
  assert.equal(ui.handleViewportInput("\x1b[H"), undefined, "Home in a draft belongs to the editor");
  assert.equal(ui.handleViewportInput("\x1b[F"), undefined, "End in a draft belongs to the editor");
  for (const [input, first] of [["\x1b[<64;8;6M", "Record 133"], ["\x1b[5;2~", "Record 111"],
    ["\x1b[6;2~", "Record 133"]]) {
    assert.deepEqual(ui.handleViewportInput(input), { consume: true });
    assert.equal(paint()[0], first);
    assert.ok(!ui.previousScreen.some(row => row.includes("FOOTER")), "the footer scrolls with the transcript");
  }
  answer.push(...Array.from({ length: 40 }, (_, i) => `Stream ${i}`));
  for (const rows of [16, 34, 17, 34, 24]) {
    writes.length = 0;
    terminal.rows = rows;
    assert.equal(paint()[0], "Record 133");
    assert.doesNotMatch(writes.join(""), /\x1b\[3J|Record 0\b/);
  }
  for (const toBottom of ["\x1b[F", "\x1b[<65;8;6M"]) {
    ui.handleViewportInput("\x1b[<64;8;6M");
    paint();
    for (let i = 0; i < 12 && !ui.isFollowingOutput; i++) ui.handleViewportInput(toBottom);
    assert.deepEqual(paint().slice(-3), ["Stream 39", "EDITOR", "FOOTER"]);
    assert.equal(ui.isFollowingOutput, true);
  }
  answer.push("Latest streamed line");
  assert.deepEqual(paint().slice(-3), ["Latest streamed line", "EDITOR", "FOOTER"]);
});

test("only a detached, unobstructed Termux Mosh document advertises a stationary top row", { skip: !installed }, async (t) => {
  const { createInteractiveTui } = await load("pi-coding-agent/dist/modes/interactive/interactive-mode.js");
  const { SettingsManager } = await load("pi-coding-agent/dist/core/settings-manager.js");
  const { Text } = await modules();
  const vars = ["MOSH_NATIVE_TERMUX", "MOSH_VIEWPORT_ANCHOR", "TMUX", "STY", "ZELLIJ"];
  const initial = vars.map(key => process.env[key]);
  t.after(() => vars.forEach((key, i) => {
    if (initial[i] === undefined) delete process.env[key];
    else process.env[key] = initial[i];
  }));
  const mosh = { MOSH_NATIVE_TERMUX: "1", MOSH_VIEWPORT_ANCHOR: "1" };
  for (const [env, chosenMode, capable] of [
    [mosh, undefined, true], [mosh, "fullscreen", false], [mosh, "regular", false],
    [{ ...mosh, TMUX: "nested" }, undefined, false], [{ MOSH_NATIVE_TERMUX: "1" }, undefined, false],
    [{ MOSH_VIEWPORT_ANCHOR: "1" }, "fullscreen", false],
  ]) {
    vars.forEach(key => delete process.env[key]);
    Object.assign(process.env, env);
    const settings = SettingsManager.inMemory(chosenMode ? { tuiMode: chosenMode } : {});
    const writes = [];
    const terminal = { columns: 55, rows: 43, write: data => writes.push(data), hideCursor() {}, showCursor() {} };
    const ui = createInteractiveTui({ tuiMode: settings.getTuiMode(), terminal,
      termuxMoshViewport: settings.usesTermuxMoshViewport() });
    ui.requestRender = () => {};
    ui.addChild(new Text(Array.from({ length: 180 }, (_, i) => `row ${i}`).join("\n"), 0, 0));
    ui.beforeTerminalStart();
    const paint = (anchored) => {
      const since = writes.length;
      ui.renderNow();
      if (capable) assert.ok(writes.slice(since).join("").endsWith(`\x1b[>3;${Number(anchored)}+z\x1b[?2026l`));
    };
    if (capable) assert.match(writes.join(""), /\x1b\[\?1049h\x1b\[>3;0\+z/);
    paint(false);
    if (ui.mode === "fullscreen") {
      ui.scrollBy(-60);
      paint(true);
      const readingTop = ui.previousScreen[0];
      terminal.rows = 23;
      paint(true);
      assert.equal(ui.previousScreen[0], readingTop);
      ui.showOverlay(new Text("Overlay"));
      paint(false);
      ui.hideOverlay();
      paint(true);
      ui.flash("Status");
      paint(false);
      ui.flashes.dispose();
      paint(true);
      ui.handleViewportInput("\x1b[<0;4;6M");
      paint(false);
      ui.handleViewportInput("\x1b[<0;4;6m");
      paint(true);
      ui.scrollToBottom();
      paint(false);
      ui.scrollBy(-5);
      paint(true);
    }
    ui.beforeTerminalStop({ preserveScreen: true });
    if (capable) assert.ok(writes.at(-1).endsWith("\x1b[>3;0+z\x1b[?2026l"));
    else assert.doesNotMatch(writes.join(""), /\x1b\[>3;/);
  }
});

test("Termux Mosh keyboard resizes retain history when the transport supports recall", { skip: !installed }, async () => {
  const { Text, TuiMainScreen } = await modules();
  const keys = ["TERMUX_VERSION", "MOSH_NATIVE_TERMUX", "MOSH_VIEWPORT_RECALL", "TMUX"];
  const saved = keys.map((key) => process.env[key]);
  try {
    for (const [env, replayOnShrink, replayOnGrow] of [
      [{ MOSH_NATIVE_TERMUX: "1" }, false, true],
      [{ MOSH_NATIVE_TERMUX: "1", MOSH_VIEWPORT_RECALL: "1" }, false, false],
      [{ MOSH_NATIVE_TERMUX: "1", MOSH_VIEWPORT_RECALL: "1", TMUX: "socket,123,0" }, true, true],
      [{ MOSH_NATIVE_TERMUX: "1", TMUX: "socket,123,0" }, true, true],
      [{ MOSH_NATIVE_TERMUX: "0" }, true, true],
      [{}, true, true],
      [{ TERMUX_VERSION: "local" }, false, false],
    ]) {
      for (const key of keys) delete process.env[key];
      Object.assign(process.env, env);
      const writes = [];
      const terminal = { columns: 80, rows: 40, write: (data) => writes.push(data), hideCursor() {}, showCursor() {} };
      const ui = new TuiMainScreen(terminal);
      ui.addChild(new Text(Array.from({ length: 150 }, (_, i) => `history-marker-${i}`).join("\n"), 0, 0));
      const editor = new Text("prompt", 0, 0);
      ui.addChild(editor);
      ui.renderNow();
      for (const [cols, rows, replay] of [[80, 32, replayOnShrink], [80, 20, replayOnShrink],
        [80, 40, replayOnGrow], [60, 20, true]]) {
        writes.length = 0;
        terminal.columns = cols;
        terminal.rows = rows;
        editor.setText(`prompt-${cols}x${rows}`);
        ui.renderNow();
        const bytes = writes.join("");
        assert.equal(bytes.includes("\x1b[3J"), replay, JSON.stringify({ env, cols, rows }));
        assert.equal(bytes.includes("history-marker-0"), replay);
        const recall = cols === 80 && rows === 40 && env.MOSH_VIEWPORT_RECALL && !env.TMUX;
        if (recall) {
          assert.ok(bytes.includes("\x1b[>2;20+z"));
          assert.ok(bytes.includes("history-marker-111"));
          assert.ok(!bytes.includes("history-marker-110"));
        } else {
          assert.ok(!bytes.includes("\x1b[>2;"));
        }
        assert.ok(bytes.includes(`prompt-${cols}x${rows}`));
      }
    }
  } finally {
    keys.forEach((key, i) => {
      if (saved[i] === undefined) delete process.env[key];
      else process.env[key] = saved[i];
    });
  }
});

function darkToolResultBackground(theme, isError = false) {
  const background = theme.getBgAnsi(isError ? "toolErrorBg" : "toolSuccessBg");
  const channels = /^\x1b\[48;2;(\d+);(\d+);(\d+)m$/.exec(background)?.slice(1);
  return channels ? `\x1b[48;2;${channels.map(channel => Math.round(Number(channel) * 0.86)).join(";")}m` : background;
}

function toolTimingLine(component, theme, isError) {
  const rows = component.render(100).filter((row) => /^\s*Tool Result \d/m.test(stripVTControlCharacters(row)));
  assert.equal(rows.length, 1, "the card contains exactly one result timing line");
  const [row] = rows;
  const text = stripVTControlCharacters(row);
  assert.match(text, /^ Tool Result \d/, "the timing aligns with the card's content padding");
  const position = text.indexOf("Tool Result ");
  let background;
  for (const match of row.matchAll(/\x1b\[(?:0?|49|48;[0-9;]+)m/g)) {
    if (stripVTControlCharacters(row.slice(0, match.index)).length > position) break;
    background = match[0];
  }
  assert.equal(background, darkToolResultBackground(theme, isError),
    "the timing uses the result section's background");
  return text.trimEnd();
}

function prefillToolRenderer() {
  return load("pi-coding-agent/dist/modes/interactive/components/tool-execution.js");
}

test("buffered arguments supplement the full live tool call display", { skip: !installed }, async (t) => {
  const { Text } = await modules();
  const { ToolExecutionComponent } = await prefillToolRenderer();
  const args = { action: "revise" };
  for (const custom of [false, true]) {
    const definition = { name: "manage_task_plan", ...(custom && {
      renderCall: (value) => new Text("Canonical " + JSON.stringify(value), 0, 0),
    }) };
    const card = new ToolExecutionComponent("manage_task_plan", "plan", args, {}, definition,
      { requestRender() {} }, process.cwd());
    const rendered = () => stripVTControlCharacters(card.render(100).join("\n"));
    const initial = rendered();
    const draft = '{"action":"revise","steps":[{"title":"part';
    card.setArgumentPreview(draft);
    assert.match(initial, /manage_task_plan\s+\{"action":"revise"\}/);
    assert.match(rendered(), /manage_task_plan\s+\{"action":"revise"\}/);
    assert.ok(rendered().includes("Preview " + draft));
    assert.doesNotMatch(rendered(), /Canonical/);
    assert.strictEqual(card.args, args);
    card.setArgumentPreview("");
    assert.equal(rendered(), initial);

    card.setArgumentPreview(draft);
    const final = { action: "revise", steps: [{ title: "Complete" }] };
    card.updateArgs(final, true);
    assert.match(rendered(), /"title":"Complete"/);
    assert.doesNotMatch(rendered(), /Preview/);
    assert.strictEqual(card.args, final);
    card.setArgumentPreview(draft);
    card.setArgsComplete();
    card.setArgumentPreview(draft);
    assert.doesNotMatch(rendered(), /Preview/);
  }
});

async function toolCardFixture() {
  const { Container, markdownTheme, theme } = await modules();
  const { InteractiveMode } = await load("pi-coding-agent/dist/modes/interactive/interactive-mode.js");
  const makeMode = (provider, sessionManager = { getCwd: () => process.cwd() }) => createTestMode(InteractiveMode, {
    runtimeHost: { session: { model: { provider }, sessionManager,
      settingsManager: { getNotices, getShowImages: () => false, getImageWidthCells: () => 60 } } },
    isInitialized: true, chatContainer: new TranscriptContainer(), outputPad: 1,
    pendingTools: new Map(), completedToolCards: new Map(), footer: { invalidate() {} }, ui: { requestRender() {} },
    getMarkdownThemeWithSettings: () => markdownTheme,
    getMarkdownTransformers: () => [], getRegisteredToolDefinition: (name) => ({ name }),
  });
  return { makeMode, theme };
}

async function checkToolCards(provider) {
  const { makeMode, theme } = await toolCardFixture();
  const assistant = (content) => ({ role: "assistant", provider, content, stopReason: "stop" });
  const previous = assistant([{ type: "text", text: "Previous answer." }]);
  const user = { role: "user", content: "Run the fixture." };
  const call = { type: "toolCall", id: "lookup", name: "archive_search", arguments: { query: "fixture" } };
  const lookupStart = assistant([{ type: "thinking", thinking: "Finding the result." },
    { type: "text", text: "I will check the index." }]);
  const lookup = { ...lookupStart, content: [...lookupStart.content, call], stopReason: "toolUse",
    qwenResponseMetrics: { blocks: [{ index: 1, elapsedMs: 1500, tokens: 6 }] } };
  const lookupWithTiming = { ...lookup, qwenResponseMetrics: {
    ...lookup.qwenResponseMetrics, toolCalls: [{ id: call.id, elapsedMs: 700, tokens: 9 }],
  } };
  const result = { role: "toolResult", toolCallId: call.id, qwenToolElapsedMs: 250,
    content: [{ type: "text", text: "Search result" }] };
  const callAgain = { ...call, id: "lookup-again", arguments: { query: "another fixture" } };
  const callLast = { ...call, id: "lookup-last", arguments: { query: "last fixture" } };
  const secondResult = { ...result, toolCallId: callAgain.id };
  const lastResult = { ...result, toolCallId: callLast.id };
  const next = assistant([{ type: "thinking", thinking: "Verifying the result." }, { type: "text", text: "Done." }]);
  const plain = (row) => stripVTControlCharacters(row).trim();
  const isUnpaintedBlank = (row) => !plain(row) && !/\x1b\[48[;:]/.test(row);
  const assertToolJoins = (rows, count) => {
    assert.ok(!rows.some(isUnpaintedBlank));
    const results = rows.flatMap((row, index) => plain(row) === "Tool Result 250ms" ? [index] : []);
    assert.equal(results.length, count + 1);
    for (const index of results.slice(0, -1)) {
      const edges = rows.slice(index + 1, index + 3);
      assert.deepEqual(edges.map(plain), ["", ""], "the tinted edges of adjacent tool cards touch");
      assert.ok(edges[0].includes(darkToolResultBackground(theme)));
      assert.ok(edges[1].includes(theme.getBgAnsi("toolSuccessBg")));
      assert.ok(plain(rows[index + 3]));
    }
  };
  const assertReasoningGap = (rows) => {
    const index = rows.findIndex((row) => plain(row) === "Verifying the result.");
    assert.ok(index > 2);
    const gap = rows.slice(index - 2, index);
    assert.deepEqual(gap.map(plain), ["", ""]);
    assert.deepEqual(gap.map(isUnpaintedBlank), [false, false]);
    assert.ok(gap[0].includes(darkToolResultBackground(theme)));
    assert.equal(plain(rows[index - 3]), "Tool Result 250ms");
  };
  const assertEditGap = (rows) => {
    const labels = rows.map(plain);
    const start = labels.indexOf("Commentary 1.5s");
    const edit = labels.indexOf("edit_file");
    assert.ok(start > 0 && edit > start, labels.join("\n"));
    assert.deepEqual(labels.slice(start + 1, edit), ["", ""]);
  };
  const editCall = { ...call, id: "edit", name: "edit_file", arguments: {} };
  const lookupEdit = { ...lookup, content: [...lookupStart.content, editCall] };

  const reopened = makeMode(provider);
  reopened.renderSessionItems(JSON.parse(JSON.stringify([previous, user, lookupWithTiming, result, next])));
  const restored = reopened.chatContainer[renderChunks](100).flat();
  const restoredText = restored.map(plain).join("\n");
  assert.ok(restored.some((row) => !plain(row)), "existing user and tool padding should still render");
  assert.ok(!restored.some(isUnpaintedBlank));
  assertReasoningGap(restored);
  assert.match(restoredText, /\{"query":"fixture"\}\n\nTool Call 700ms\n\n\nSearch result/);
  assert.match(restoredText, /I will check the index\.\n\nCommentary 1\.5s$/m);
  assert.doesNotMatch(restoredText, /Answer 1\.5s/);

  const batch = makeMode(provider);
  batch.renderSessionItems([previous, user, assistant([...lookup.content, callAgain]), result, secondResult,
    assistant([callLast]), lastResult, next]);
  const batchRows = batch.chatContainer[renderChunks](100).flat();
  assertToolJoins(batchRows, 2);
  assertReasoningGap(batchRows);

  const reopenedEdit = makeMode(provider);
  reopenedEdit.renderSessionItems([lookupEdit]);
  assertEditGap(reopenedEdit.chatContainer[renderChunks](100).flat());

  const live = makeMode(provider);
  live.addMessageToChat(previous);
  live.addMessageToChat(user);
  await live.handleEvent({ type: "message_start", message: lookupStart });
  const beforeCall = live.chatContainer[renderChunks](100).flat().map(plain).join("\n");
  assert.match(beforeCall, /I will check the index\./);
  assert.doesNotMatch(beforeCall, /\b(?:Commentary|Answer) \d/);
  await live.handleEvent({ type: "message_update", message: lookup,
    assistantMessageEvent: { type: "toolcall_start", contentIndex: 2, partial: lookup } });
  const callStarted = live.chatContainer[renderChunks](100).flat().map(plain).join("\n");
  assert.match(callStarted, /I will check the index\.\n\nCommentary 1\.5s$/m);
  assert.doesNotMatch(callStarted, /Answer 1\.5s|Tool Call \d/);
  await live.handleEvent({ type: "message_update", message: lookupWithTiming,
    assistantMessageEvent: { type: "toolcall_end", contentIndex: 2, partial: lookupWithTiming } });
  const callEnded = live.chatContainer[renderChunks](100).flat().map(plain).join("\n");
  assert.match(callEnded, /\{"query":"fixture"\}\n\nTool Call 700ms$/m);
  await live.handleEvent({ type: "tool_execution_end", toolCallId: call.id, result });
  const streaming = live.chatContainer[renderChunks](100).flat();
  assert.ok(!streaming.some(isUnpaintedBlank));
  assert.match(streaming.map(plain).join("\n"), /\{"query":"fixture"\}\n\nTool Call 700ms\n\n\nSearch result/);
  await live.handleEvent({ type: "tool_execution_start", toolName: call.name, toolCallId: callAgain.id, args: callAgain.arguments });
  await live.handleEvent({ type: "tool_execution_end", toolCallId: callAgain.id, result: secondResult });
  const toolOnly = assistant([callLast]);
  await live.handleEvent({ type: "message_start", message: toolOnly });
  await live.handleEvent({ type: "message_update", message: toolOnly,
    assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, partial: toolOnly } });
  await live.handleEvent({ type: "tool_execution_end", toolCallId: callLast.id, result: lastResult });
  assertToolJoins(live.chatContainer[renderChunks](100).flat(), 2);
  await live.handleEvent({ type: "message_start", message: next });
  assertReasoningGap(live.chatContainer[renderChunks](100).flat());

  const liveEdit = makeMode(provider);
  await liveEdit.handleEvent({ type: "message_start", message: lookupStart });
  await liveEdit.handleEvent({ type: "message_update", message: lookupEdit,
    assistantMessageEvent: { type: "toolcall_start", contentIndex: 2, partial: lookupEdit } });
  assertEditGap(liveEdit.chatContainer[renderChunks](100).flat());

  const afterStatus = makeMode(provider);
  afterStatus.addMessageToChat(previous);
  afterStatus.showStatus("Model ready");
  afterStatus.addMessageToChat(user);
  const withStatus = afterStatus.chatContainer[renderChunks](100).flat();
  const statusIndex = withStatus.findIndex((row) => plain(row) === "Model ready");
  const promptIndex = withStatus.findIndex((row) => plain(row) === user.content);
  assert.ok(statusIndex >= 0 && promptIndex > statusIndex);
  const between = withStatus.slice(statusIndex + 1, promptIndex);
  assert.deepEqual(between.map(plain), ["", ""]);
  assert.ok(between[1].includes(theme.getBgAnsi("userMessageBg")));
  assert.deepEqual(withStatus.flatMap((row, i) => isUnpaintedBlank(row) ? [i] : []), [statusIndex - 1, statusIndex + 1]);

}

for (const provider of transcriptProviders) {
  test(`${provider} preserves tinted tool-card padding and call timing during streaming and replay`,
    { skip: !installed }, () => checkToolCards(provider));
}

test("a mixed tool batch shows measured timings before prefill and upgrades the same line on replay", { skip: !installed }, async (t) => {
  const { makeMode, theme } = await toolCardFixture();
  const { TuiMainScreen } = await load("pi-tui/dist/index.js");
  const { SessionManager } = await load("pi-coding-agent/dist/core/session-manager.js");
  const directory = await mkdtemp(join(tmpdir(), "pi-tool-batch-timing-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const manager = SessionManager.create(directory, join(directory, "sessions"));
  const provider = "qwen4-r9700";
  const live = makeMode(provider, manager);
  const writes = [];
  const terminal = { columns: 100, rows: 14, write: data => writes.push(data), hideCursor() {}, showCursor() {} };
  const screen = new TuiMainScreen(terminal);
  screen.addChild(live.chatContainer);
  manager.appendMessage({ role: "user", content: "Run the fixture." });
  live.renderSessionEntries(manager.buildContextEntries());
  const rows = (mode) => mode.chatContainer[renderChunks](100).flat();
  const labels = (mode) => rows(mode).map(row => stripVTControlCharacters(row).trim());
  const batchLines = (mode) => rows(mode).flatMap((row, index, rendered) => {
    const label = stripVTControlCharacters(row).trim();
    if (!label.startsWith("Tool Batch")) return [];
    assert.match(stripVTControlCharacters(rendered[index - 2]).trim(), /^Tool Result /);
    assert.equal(stripVTControlCharacters(rendered[index - 1]).trim(), "");
    for (const coloredRow of [rendered[index - 1], row]) {
      assert.ok(terminalCells(coloredRow).every(cell => cell.background === darkToolResultBackground(theme).slice(2, -1)));
    }
    return [label];
  });
  const reopen = () => {
    const reopened = SessionManager.open(manager.getSessionFile());
    const mode = makeMode(provider, reopened);
    mode.renderSessionEntries(reopened.buildContextEntries());
    return mode;
  };
  const names = ["run_remote_windows_command", "run_windows_command", "copy_windows_file"];
  const args = [{ mode: "screenshot" }, { mode: "background" }, { direction: "download" }];
  const content = names.map((name, index) => ({ type: "toolCall", id: `fixture-${index}`, name, arguments: args[index] }));
  const assistant = { role: "assistant", provider, stopReason: "toolUse", content,
    qwenResponseMetrics: { toolWritingMs: 700, toolWritingEstimated: true } };
  await live.handleEvent({ type: "message_start", message: assistant });
  await live.handleEvent({ type: "message_update", message: assistant });
  await live.handleEvent({ type: "message_end", message: assistant });
  manager.appendMessage(assistant);
  const image = { type: "image", mimeType: "image/png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=" };
  const fallback = "Tool Batch (tools 550ms · call generation ~700ms)";
  for (const [index, call] of content.entries()) {
    const final = index === content.length - 1;
    const result = { role: "toolResult", toolCallId: call.id, toolName: call.name, isError: false,
      content: [{ type: "text", text: `Fixture result ${index}` }, ...(index === 0 ? [image] : [])],
      qwenToolElapsedMs: 250, ...(final ? { qwenToolBatchExecutionMs: 550 } : {}) };
    await live.handleEvent({ type: "tool_execution_end", toolCallId: call.id, result });
    assert.deepEqual(batchLines(live), [], "wait for the measured final message");
    await live.handleEvent({ type: "message_end", message: result });
    assert.deepEqual(batchLines(live), final ? [fallback] : []);
    manager.appendMessage(result);
  }
  assert.deepEqual(batchLines(reopen()), [fallback]);
  assert.ok(labels(live).indexOf(fallback) > labels(live).indexOf("Fixture result 2"));
  assert.deepEqual(labels(live).slice(-4), ["Tool Result 250ms", "", fallback, ""]);
  screen.renderNow();
  const screenRows = () => screen.previousLines.map(row => stripVTControlCharacters(row).trim());
  const batchRow = screenRows().indexOf(fallback);
  assert.ok(batchRow > screen.previousViewportTop);
  const archived = screen.previousLines.slice(0, screen.previousViewportTop);
  assert.ok(archived.length > 0);

  const toolCallIds = content.map(call => call.id);
  const observation = { toolCallIds, tokens: 40, prefillMs: 68, batchElapsedMs: 1300, sharedTokens: 16,
    toolTokens: toolCallIds.map(toolCallId => ({ toolCallId, tokens: 8 })) };
  const continuation = { role: "assistant", provider, stopReason: "stop", content: [],
    [Symbol.for("qwen-r9700:tool-prefill:v1")]: observation };
  await live.handleEvent({ type: "message_update", message: continuation,
    assistantMessageEvent: { type: "usage_update", partial: continuation } });
  const exact = "Tool Batch 1.3s (tools 550ms · call generation ~700ms) · 40 tok prefilled in 68ms";
  assert.deepEqual(batchLines(live), [exact]);
  writes.length = 0;
  screen.renderNow();
  assert.deepEqual(screenRows().filter(row => row.startsWith("Tool Batch")), [exact]);
  const archivedFooter = archived.findIndex(row => stripVTControlCharacters(row).trim() === "Tool Result 250ms");
  assert.ok(archivedFooter >= 0);
  assert.equal(screenRows()[archivedFooter], "Tool Result 250ms · 8 tok");
  assert.deepEqual(screen.previousLines.slice(0, archived.length).filter((_, i) => i !== archivedFooter),
    archived.filter((_, i) => i !== archivedFooter));
  assert.deepEqual(screenRows().filter(row => row.startsWith("Tool Result")),
    ["Tool Result 250ms · 8 tok", "Tool Result 250ms · 8 tok", "Tool Result 250ms · 24 tok"]);
  assert.ok(writes.join("").includes("\x1b[3J"), "the stock terminal needs a redraw to update the original footer");
  await live.handleEvent({ type: "message_end", message: continuation });
  manager.appendMessage(continuation);
  assert.deepEqual(batchLines(live), [exact]);
  assert.deepEqual(batchLines(reopen()), [exact]);
});

test("text tool results after an image show prefill during reasoning and after reopening", { skip: !installed }, async (t) => {
  const { makeMode } = await toolCardFixture();
  const { SessionManager } = await load("pi-coding-agent/dist/core/session-manager.js");
  const { runAgentLoopContinue } = await load("pi-agent-core/dist/agent-loop.js");
  const { stream } = await load("pi-ai/dist/api/openai-completions.js");
  const directory = await mkdtemp(join(tmpdir(), "pi-image-history-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const manager = SessionManager.create(directory, join(directory, "sessions"));
  const provider = "qwen4-r9700";
  const model = { id: "synthetic-qwen4-vision", name: "Synthetic vision", provider, api: "openai-completions",
    baseUrl: "http://fixture.invalid/v1", reasoning: true, input: ["text", "image"], contextWindow: 32768, maxTokens: 1024,
    compat: { supportsUsageInStreaming: true, thinkingFormat: "chat-template" },
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const call = (id, name) => ({ role: "assistant", api: model.api, provider, model: model.id, stopReason: "toolUse",
    content: [{ type: "toolCall", id, name, arguments: {} }] });
  const tool = (toolCallId, toolName, content, qwenToolElapsedMs) =>
    ({ role: "toolResult", toolCallId, toolName, content, qwenToolElapsedMs, isError: false });
  const image = { type: "image", mimeType: "image/png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=" };
  const searchId = "fixture-search";
  const messages = [
    { role: "user", content: "Read the image, then search." },
    call("fixture-image", "read_file"), tool("fixture-image", "read_file", [image], 8),
    call(searchId, "google_ai_search"), tool(searchId, "google_ai_search", [{ type: "text", text: "Synthetic search result." }], 315),
  ];
  for (const message of messages) manager.appendMessage(message);
  const live = makeMode(provider, manager);
  live.renderSessionEntries(manager.buildContextEntries());
  const labels = (mode) => mode.chatContainer[renderChunks](100).flat().map(row => stripVTControlCharacters(row).trim());
  const resultRows = (mode) => labels(mode).filter(label => label.startsWith("Tool Result "));
  assert.deepEqual(resultRows(live), ["Tool Result 8ms", "Tool Result 315ms"]);
  const expected = ["Tool Result 8ms", "Tool Result 315ms · 22 tok prefilled in 67ms (prompt)"];
  const reasoning = "Checking the search result.";
  const fetch = async (_url, init) => {
    const wire = JSON.parse(init.body).messages;
    assert.ok(wire.some(msg => msg.role === "user" && Array.isArray(msg.content) &&
      msg.content.some(part => part.image_url?.url === `data:image/png;base64,${image.data}`)));
    assert.equal(wire.at(-1).tool_call_id, searchId);
    const chunk = (delta, finish_reason = null) => ({ id: "chatcmpl-image-history", choices: [{ index: 0, delta, finish_reason }] });
    const frames = [
      { ...chunk({ role: "assistant", content: null }), usage: { prompt_tokens: 1200, completion_tokens: 0, total_tokens: 1200,
        prompt_tokens_details: { cached_tokens: 1000 }, qwen_tool_prefill: { total_tokens: 200, prefix_tokens: 178,
          shared_tokens: 2, tools: [{ tool_call_id: searchId, tokens: 20 }], prefill_ms: 67 } } },
      chunk({ reasoning_content: reasoning }), chunk({ content: "Done." }, "stop"),
    ];
    return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n",
      { headers: { "Content-Type": "text/event-stream" } });
  };
  let sawReasoning = false;
  await runAgentLoopContinue({ messages }, { model, convertToLlm: messages => messages }, async event => {
    if (!["message_start", "message_update", "message_end"].includes(event.type)) return;
    await live.handleEvent(event);
    if (event.assistantMessageEvent?.type === "thinking_delta") {
      assert.ok(labels(live).includes(reasoning));
      assert.deepEqual(resultRows(live), expected);
      sawReasoning = true;
    }
    if (event.type === "message_end") manager.appendMessage(event.message);
  }, undefined, (model, context, options) => stream(model, context, { ...options, apiKey: "synthetic", fetch, maxRetries: 0 }));
  assert.ok(sawReasoning);
  const reopened = SessionManager.open(manager.getSessionFile());
  const replay = makeMode(provider, reopened);
  replay.renderSessionEntries(reopened.buildContextEntries());
  assert.deepEqual(resultRows(replay), expected);
});

test("default tool cards show partial arguments as they stream", { skip: !installed }, async (t) => {
  const { theme } = await modules();
  const { ToolExecutionComponent } = await prefillToolRenderer();
  const { parseStreamingJson } = await load("pi-ai/dist/utils/json-parse.js");
  const cwd = process.cwd();
  const ui = { requestRender() {} };
  const card = new ToolExecutionComponent("archive_search", "search", {}, {}, { name: "archive_search" }, ui, cwd);
  const rendered = () => stripVTControlCharacters(card.render(100).join("\n"));
  assert.match(rendered(), /archive_search/);
  assert.doesNotMatch(rendered(), /\bquery\b/);

  let json = '{"source":"diary","query":"working';
  card.updateArgs(parseStreamingJson(json));
  assert.match(rendered(), /\bsource\b/);
  assert.match(rendered(), /\bdiary\b/);
  assert.match(rendered(), /\bquery\b/);
  assert.match(rendered(), /working\b/);
  assert.doesNotMatch(rendered(), /working set/);

  json += ' set","include_context":false';
  card.updateArgs(parseStreamingJson(json));
  assert.match(rendered(), /working set/);
  assert.match(rendered(), /\binclude_context\b[^\w]*false\b/);
  assert.doesNotMatch(rendered(), /Tool Call \d/);
  assert.equal(card.executionStarted, false);

  card.updateArgs(JSON.parse(json + ',"max_chars":256}'));
  card.setArgsComplete();
  card.setCallTiming({ elapsedMs: 1500, tokens: 42 });
  assert.match(rendered(), /\} *\n *\n *Tool Call 1\.5s *$/m, "call timing is padded below final arguments");
  assert.match(rendered(), /Tool Call 1\.5s *\n *$/, "a pending call only has its bottom padding");
  card.setCallTiming(undefined);
  assert.doesNotMatch(rendered(), /Tool Call \d/, "a rejected provisional timing can be cleared");
  card.setCallTiming({ elapsedMs: 1500 });
  card.markExecutionStarted();
  card.updateResult({ content: [{ type: "text", text: "Searching" }] }, true);
  assert.match(rendered(), /Tool Call 1\.5s *\n *\n *\n *Searching/, "partial output starts two blank rows after the call timing");
  assert.doesNotMatch(rendered(), /Tool Result \d/);
  card.updateResult({ content: [{ type: "text", text: "Search complete" }], qwenToolElapsedMs: 2500 });
  assert.match(rendered(), /working set/);
  assert.match(rendered(), /\bmax_chars\b[^\w]*256\b/);
  const completedRows = card.render(100);
  const callIndex = completedRows.findIndex((row) => stripVTControlCharacters(row).trimStart().startsWith("Tool Call "));
  assert.ok(callIndex > 0);
  assert.equal(stripVTControlCharacters(completedRows[callIndex - 1]).trim(), "");
  assert.equal(stripVTControlCharacters(completedRows[callIndex + 1]).trim(), "");
  assert.equal(stripVTControlCharacters(completedRows[callIndex + 2]).trim(), "");
  for (const row of completedRows.slice(callIndex - 1, callIndex + 2)) {
    assert.ok(row.startsWith(theme.getBgAnsi("toolSuccessBg")));
  }
  for (const row of completedRows.slice(callIndex + 2)) {
    assert.ok(row.startsWith(darkToolResultBackground(theme)));
  }
  assert.match(stripVTControlCharacters(completedRows.slice(callIndex).join("\n")),
    /Tool Call 1\.5s *\n *\n *\n *Search complete *\n *\n *Tool Result 2\.5s *$/m);

  const unregistered = new ToolExecutionComponent("archive_search", "old-search", { query: "saved" }, {}, undefined, ui, cwd);
  unregistered.updateResult({ content: [{ type: "text", text: "Old result" }] });
  assert.match(stripVTControlCharacters(unregistered.render(100).join("\n")), /\} *\n *\n *Old result/);
  unregistered.setCallTiming({ elapsedMs: 300, tokens: 19 });
  const historicalRows = unregistered.render(100);
  assert.match(stripVTControlCharacters(historicalRows.join("\n")),
    /Tool Call 300ms *\n *\n *\n *Old result/);
  const historicalResultIndex = historicalRows.findIndex((row) => stripVTControlCharacters(row).trim() === "Old result");
  assert.ok(historicalRows[historicalResultIndex - 2].startsWith(theme.getBgAnsi("toolSuccessBg")));
  assert.ok(historicalRows[historicalResultIndex - 1].startsWith(darkToolResultBackground(theme)));
  assert.ok(historicalRows[historicalResultIndex].startsWith(darkToolResultBackground(theme)));
  unregistered.setCallTiming({ elapsedMs: 300, tokens: 1234, exact: true });
  const exactText = stripVTControlCharacters(unregistered.render(100).join("\n"));
  assert.match(exactText, /Tool Call 300ms · 1,234 tok *\n *\n *\n *Old result/);
  assert.doesNotMatch(exactText, /Tool Call 300ms · ~/);

  const read = new ToolExecutionComponent("read", "read", { path: "example.txt" }, {}, undefined, ui, cwd);
  const readOutput = stripVTControlCharacters(read.render(100).join("\n"));
  assert.match(readOutput, /read\s+\{"path":"example\.txt"\}/);
});

test("archive search shows the full streamed and saved arguments while collapsed", { skip: !installed }, async (t) => {
  await modules();
  const { ToolExecutionComponent } = await prefillToolRenderer();
  const { SessionManager } = await load("pi-coding-agent/dist/core/session-manager.js");
  const ui = { requestRender() {} };
  const definition = { name: "archive_search" };
  const control = "\x1b]52;c;fixture\x07\u009d\u202e";
  const args = { query: "fixture ".repeat(100) + "long-query-end", control };
  const name = definition.name;
  const card = new ToolExecutionComponent(name, "search", {}, {}, definition, ui, process.cwd());
  const output = (component) => component.render(160).join("\n");
  card.updateArgs({ query: "fixture ".repeat(100) + "in-progress-end" });
  assert.match(output(card), /in-progress-end/);
  assert.doesNotMatch(output(card), /long-query-end|to expand/);
  card.updateArgs(args, true);
  assert.match(output(card), /long-query-end/);
  card.setExpanded(true);
  assert.match(output(card), /long-query-end/);
  card.setArgsComplete();
  card.setExpanded(false);
  assert.match(output(card), /long-query-end/);
  assert.doesNotMatch(output(card), /to expand/);
  assert.match(stripVTControlCharacters(output(card)), /\\u001b\]52;c;fixture\\u0007\\u009d\\u202e/i);
  assert.doesNotMatch(output(card), /\x1b\]52|\x07|\u009d|\u202e/);

  const directory = await mkdtemp(join(tmpdir(), "pi-tool-preview-session-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const manager = SessionManager.create(directory, join(directory, "sessions"));
  manager.appendMessage({ role: "user", content: "Synthetic archive search" });
  manager.appendMessage({ role: "assistant", stopReason: "toolUse", content: [{
    type: "toolCall", id: "search", name, arguments: args,
  }] });
  manager.appendMessage({ role: "toolResult", toolCallId: "search", toolName: name,
    content: [{ type: "text", text: "Saved result" }] });
  const reopened = SessionManager.open(manager.getSessionFile());
  const [, assistant, result] = reopened.buildSessionContext().messages;
  const [call] = assistant.content;
  const restored = new ToolExecutionComponent(call.name, call.id, call.arguments, {}, definition, ui, directory);
  restored.updateResult(result);
  assert.match(output(restored), /long-query-end/);
  assert.doesNotMatch(output(restored), /to expand/);
  assert.match(stripVTControlCharacters(output(restored)), /\} *\n *\n *Saved result/,
    "saved output starts one blank row after the full call");
});

test("shell calls retain command lines during streaming, completion and session replay", { skip: !installed }, async (t) => {
  await modules();
  const { ToolExecutionComponent } = await prefillToolRenderer();
  const { parseStreamingJson } = await load("pi-ai/dist/utils/json-parse.js");
  const { createBashToolDefinition } = await load("pi-coding-agent/dist/core/tools/bash.js");
  const { SessionManager } = await load("pi-coding-agent/dist/core/session-manager.js");
  const directory = await mkdtemp(join(tmpdir(), "pi-shell-call-session-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const manager = SessionManager.create(directory, join(directory, "sessions"));
  manager.appendMessage({ role: "user", content: "Synthetic shell display fixture" });
  const ui = { requestRender() {} };
  const partial = "for file in *.txt; do\n  printf '%s\\n' \"$fi";
  const args = { command: partial + 'le"\ndone\n# \x1b]52;c;fixture\x07\u009d\u202e', timeout: 20 };
  const result = { content: [{ type: "text", text: "Saved shell output" }] };
  const rows = (card) => card.render(100).map(row => stripVTControlCharacters(row).trimEnd());
  const finalCommand = [
    " $ for file in *.txt; do", "   printf '%s\\n' \"$file\"", " done",
    " # \\u001b]52;c;fixture\\u0007\\u009d\\u202e (timeout 20s)",
  ];
  const checkFinal = (card) => {
    const rendered = rows(card);
    const start = rendered.indexOf(finalCommand[0]);
    assert.deepEqual(rendered.slice(start, start + finalCommand.length), finalCommand);
    assert.doesNotMatch(card.render(100).join("\n"), /\x1b\]52|\x07|\u009d|\u202e|"(?:command|timeout)":/);
    assert.ok(rendered.some(row => row.trim() === result.content[0].text));
  };
  for (const name of ["bash", "run_shell_command"]) {
    const definition = name === "run_shell_command" ? createBashToolDefinition(directory) : undefined;
    const card = new ToolExecutionComponent(name, name, {}, {}, definition, ui, directory);
    const fragment = JSON.stringify({ command: partial }).slice(0, -2);
    card.updateArgs(parseStreamingJson(fragment), true);
    assert.deepEqual(rows(card).filter(Boolean), [" $ for file in *.txt; do", "   printf '%s\\n' \"$fi"]);
    card.updateArgs(args, true);
    card.setArgsComplete();
    card.markExecutionStarted();
    card.updateResult(result);
    checkFinal(card);
    manager.appendMessage({ role: "assistant", stopReason: "toolUse", content: [
      { type: "toolCall", id: name, name, arguments: args },
    ] });
    manager.appendMessage({ role: "toolResult", toolCallId: name, toolName: name, ...result });
  }
  const messages = SessionManager.open(manager.getSessionFile()).buildSessionContext().messages;
  assert.equal(messages.length, 5);
  for (const index of [1, 3]) {
    const [call] = messages[index].content;
    const card = new ToolExecutionComponent(call.name, call.id, call.arguments, {}, undefined, ui, directory);
    card.updateResult(messages[index + 1]);
    checkFinal(card);
  }
});

test("write calls stream and replay the full code with indentation and terminal line wrap", { skip: !installed }, async (t) => {
  const { visibleWidth } = await modules();
  const { ToolExecutionComponent } = await prefillToolRenderer();
  const { parseStreamingJson } = await load("pi-ai/dist/utils/json-parse.js");
  const { createWriteToolDefinition } = await load("pi-coding-agent/dist/core/tools/write.js");
  const { SessionManager } = await load("pi-coding-agent/dist/core/session-manager.js");
  const directory = await mkdtemp(join(tmpdir(), "pi-write-call-session-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const manager = SessionManager.create(directory, join(directory, "sessions"));
  manager.appendMessage({ role: "user", content: "Synthetic write rendering fixture" });
  const ui = { requestRender() {} };
  const path = "fixture.ts";
  const partial = 'export function greet() {\r\n\treturn "hel';
  const longLine = `const sample = "${"wrap".repeat(25)}";`;
  const content = partial + 'lo";\r\n}\r\n\r\n' + longLine + "\r\n// literal \\n stays on one line\r\n" +
    Array.from({ length: 12 }, (_, index) => `// comment ${index + 1}\r\n`).join("") +
    "// end of source \x1b]52;c;fixture\x07\u202e";
  const result = { content: [{ type: "text", text: "Synthetic write failed." }], isError: true };
  const rows = (card, width) => card.render(width).map(row => stripVTControlCharacters(row).trimEnd());
  const checkFinal = (card) => {
    const wide = rows(card, 160);
    const heading = wide.findIndex(row => row.includes(path));
    assert.ok(heading >= 0);
    assert.deepEqual(wide.slice(heading + 2, heading + 7), [
      " export function greet() {", '    return "hello";', " }", "", " " + longLine,
    ]);
    assert.ok(wide.some(row => row.includes("// end of source \\u001b]52;c;fixture\\u0007\\u202e")));
    assert.ok(wide.includes(" // literal \\n stays on one line"));
    assert.ok(wide.some(row => row.trim() === result.content[0].text));
    const narrow = card.render(36);
    assert.ok(narrow.every(row => visibleWidth(row) <= 36));
    assert.ok(narrow.length > wide.length);
    assert.match(rows(card, 36).join("\n"), /comment 12/);
    assert.doesNotMatch(narrow.join("\n"), /\x1b\]52|\x07|\u202e|to expand|"content":/);
  };
  for (const name of ["write", "write_file"]) {
    const definition = name === "write_file" ? createWriteToolDefinition(directory) : undefined;
    const card = new ToolExecutionComponent(name, name, {}, {}, definition, ui, directory);
    const location = name === "write" ? { file_path: path } : { path };
    const fragment = JSON.stringify({ ...location, content: partial }).slice(0, -2);
    card.updateArgs(parseStreamingJson(fragment), true);
    assert.deepEqual(rows(card, 80).filter(Boolean).slice(-2), [" export function greet() {", '    return "hel']);
    const args = { ...location, content };
    card.updateArgs(args, true);
    card.setArgsComplete();
    card.updateResult(result);
    checkFinal(card);
    manager.appendMessage({ role: "assistant", stopReason: "toolUse", content: [
      { type: "toolCall", id: name, name, arguments: args },
    ] });
    manager.appendMessage({ role: "toolResult", toolCallId: name, toolName: name, ...result });
  }
  const messages = SessionManager.open(manager.getSessionFile()).buildSessionContext().messages;
  for (const index of [1, 3]) {
    const [call] = messages[index].content;
    const card = new ToolExecutionComponent(call.name, call.id, call.arguments, {}, undefined, ui, directory);
    card.updateResult(messages[index + 1]);
    checkFinal(card);
  }
});

test("edit calls show full before-and-after code during streaming and replay", { skip: !installed }, async (t) => {
  const { visibleWidth } = await modules();
  const { ToolExecutionComponent } = await prefillToolRenderer();
  const { parseStreamingJson } = await load("pi-ai/dist/utils/json-parse.js");
  const { SessionManager } = await load("pi-coding-agent/dist/core/session-manager.js");
  const { generateDiffString } = await load("pi-coding-agent/dist/core/tools/edit-diff.js");
  const directory = await mkdtemp(join(tmpdir(), "pi-edit-call-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const manager = SessionManager.create(directory, join(directory, "sessions"));
  manager.appendMessage({ role: "user", content: "Synthetic edit call fixture" });
  const ui = { requestRender() {} };
  const path = "fixture.ts";
  const before = 'if (ready) {\r\n\treturn "previous";\r\n}';
  const partial = 'if (ready) {\r\n\treturn "part';
  const after = partial + 'ial";\r\n}\r\n\r\n' + Array.from({ length: 12 }, (_, i) => `// marker ${i + 1}\r\n`).join("") +
    '// literal \\n and a control \x1b]52;c;fixture\x07';
  const args = { path, edits: [{ oldText: before, newText: after }, { oldText: "// remove me", newText: "" }] };
  const result = { content: [{ type: "text", text: "Synthetic result" }], qwenToolElapsedMs: 42,
    details: generateDiffString("const before = 1;\n", "const after = 2;\n") };
  const rows = (card, width = 120) => card.render(width).map(row => stripVTControlCharacters(row).trimEnd());
  const assertFinal = (card, name) => {
    const wide = rows(card);
    assert.ok(wide.includes(` ${name} ${path}`));
    for (const label of ["Before 1", "After 1", "Before 2", "After 2"]) assert.ok(wide.includes(" " + label));
    assert.ok(wide.includes('    return "previous";'));
    assert.ok(wide.includes('    return "partial";'));
    assert.ok(wide.includes(" // marker 12"));
    assert.ok(wide.includes(" (empty)"));
    assert.ok(wide.includes(" // literal \\n and a control \\u001b]52;c;fixture\\u0007"));
    assert.match(wide.join("\n"), /\+1 const after = 2;/);
    assert.ok(wide.includes(" Tool Result 42ms"));
    assert.doesNotMatch(wide.join("\n"), /"oldText":|"newText":|Preview |to expand/);
    const narrow = card.render(31);
    assert.ok(narrow.every(row => visibleWidth(row) <= 31));
    assert.ok(narrow.length > wide.length);
    assert.doesNotMatch(narrow.join("\n"), /\x1b\]52|\x07/);
  };
  for (const name of ["edit_file", "edit"]) {
    const card = new ToolExecutionComponent(name, name, { path }, {}, undefined, ui, directory);
    const raw = JSON.stringify({ edits: [{ oldText: before, newText: partial }] }, null, 2).slice(0, -10);
    const preview = raw.replace(/[\n\r\t]/g, character => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
    card.setArgumentPreview(preview);
    assert.ok(rows(card).includes('    return "part'));
    assert.strictEqual(card.args.edits, undefined, "raw preview stays out of tool arguments");
    card.setArgumentPreview("");
    assert.deepEqual(rows(card).filter(Boolean), [` ${name} ${path}`]);
    const fragment = JSON.stringify({ path, edits: [{ newText: partial }] }).slice(0, -4);
    card.updateArgs(parseStreamingJson(fragment), true);
    assert.ok(rows(card).includes('    return "part'));
    assert.ok(rows(card).includes(" After"));
    card.updateArgs(args, true);
    card.setArgsComplete();
    card.updateResult(result);
    assertFinal(card, name);
    assert.deepEqual(card.args, args);
    manager.appendMessage({ role: "assistant", stopReason: "toolUse", content: [
      { type: "toolCall", id: name, name, arguments: args },
    ] });
    manager.appendMessage({ role: "toolResult", toolCallId: name, toolName: name, ...result });
  }
  const messages = SessionManager.open(manager.getSessionFile()).buildSessionContext().messages;
  for (const index of [1, 3]) {
    const [call] = messages[index].content;
    const replay = new ToolExecutionComponent(call.name, call.id, call.arguments, {}, undefined, ui, directory);
    replay.updateResult(messages[index + 1]);
    assertFinal(replay, call.name);
  }
  const legacy = new ToolExecutionComponent("edit", "legacy", { file_path: path, oldText: "old", newText: "new" },
    {}, undefined, ui, directory);
  assert.deepEqual(rows(legacy).filter(Boolean), [" edit fixture.ts", " Before", " old", " After", " new"]);
});

test("a failed edit result colours its final padding row live and on replay", { skip: !installed }, async () => {
  const { makeMode, theme } = await toolCardFixture();
  const provider = "qwen4-r9700";
  const call = { type: "toolCall", id: "edit", name: "edit_file", arguments: { path: "fixture.txt" } };
  const assistant = { role: "assistant", provider, stopReason: "toolUse", content: [call],
    qwenResponseMetrics: { toolCalls: [{ id: call.id, elapsedMs: 420 }] } };
  const result = { role: "toolResult", toolCallId: call.id, isError: true, qwenToolElapsedMs: 38,
    content: [{ type: "text", text: "Edit source text is absent." }] };
  const next = { ...thinking("Checking the failed edit."), provider, stopReason: "stop" };
  const receipt = { tokens: 4570, batchSize: 1, prefillMs: 759, prefillScope: "prompt" };

  const live = makeMode(provider);
  live.ui.mode = "regular";
  live.maybeShowInstallChangeWarning = () => false;
  await live.handleEvent({ type: "message_start", message: assistant });
  await live.handleEvent({ type: "message_update", message: assistant,
    assistantMessageEvent: { type: "toolcall_end", contentIndex: 0, partial: assistant } });
  await live.handleEvent({ type: "tool_execution_end", toolCallId: call.id, isError: true, result });
  live.completedToolCards.get(call.id).setPrefilledTokens(receipt.tokens, 1, undefined, receipt.prefillMs, receipt.prefillScope);
  await live.handleEvent({ type: "message_start", message: next });

  const replay = makeMode(provider);
  replay.ui.mode = "regular";
  const saved = JSON.parse(JSON.stringify([assistant, result, next]));
  replay.renderSessionItems(saved, undefined, {}, new WeakMap([[saved[1], receipt]]));

  for (const mode of [live, replay]) {
    const rows = mode.chatContainer[renderChunks](80).flat();
    const plain = rows.map(row => stripVTControlCharacters(row).trim());
    const label = "Tool Result 38ms · 4,570 tok prefilled in 759ms (prompt)";
    const timing = plain.indexOf(label);
    const resultLine = plain.indexOf("Edit source text is absent.");
    const callTiming = plain.indexOf("Tool Call 420ms");
    assert.ok(timing > resultLine);
    assert.deepEqual(plain.slice(timing, timing + 4), [label, "", "", "Checking the failed edit."]);
    assert.match(rows[timing + 2], /\x1b\[48[;:]/, "the reasoning card still supplies its own padding");
    assert.match(stripVTControlCharacters(rows[timing]), /^ Tool Result 38ms/);
    const callBackground = theme.getBgAnsi("toolErrorBg").slice(2, -1);
    const resultBackground = darkToolResultBackground(theme, true).slice(2, -1);
    assert.ok(terminalCells(rows[callTiming]).every(cell => cell.background === callBackground));
    for (const index of [resultLine, timing, timing + 1]) {
      const cells = terminalCells(rows[index]);
      assert.equal(cells.length, 80);
      assert.ok(cells.every(cell => cell.background === resultBackground));
    }
    assert.equal(resultLine, callTiming + 3);
  }
});

test("edit diff continuations preserve the numbered gutter, source indentation, and colour", { skip: !installed }, async (t) => {
  const { Container, Text, theme, visibleWidth } = await modules();
  const { ToolExecutionComponent } = await load("pi-coding-agent/dist/modes/interactive/components/tool-execution.js");
  const { createEditToolDefinition } = await load("pi-coding-agent/dist/core/tools/edit.js");
  const { SessionManager } = await load("pi-coding-agent/dist/core/session-manager.js");
  const directory = await mkdtemp(join(tmpdir(), "pi-edit-diff-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const manager = SessionManager.create(directory, join(directory, "sessions"));
  manager.appendMessage({ role: "user", content: "Synthetic edit diff rendering fixture" });
  const path = "fixture.txt";
  const context = "  \tcontext then another context word then more wording";
  const oldText = "\tconst before = " + "古界".repeat(15) + " tailOld";
  const newText = "\t  const after = " + "琥珀".repeat(15) + " tailNew";
  const args = { path, edits: [{ oldText, newText }] };
  const input = Array.from({ length: 10 }, (_, index) => `marker ${index}`).concat(context, oldText, "wrap done", "").join("\n");
  await writeFile(join(directory, path), input);
  const definition = createEditToolDefinition(directory);
  const ui = { requestRender() {} };
  const live = new ToolExecutionComponent("edit_file", "edit", args, {}, definition, ui, directory);
  live.setArgsComplete();
  live.markExecutionStarted();
  const result = { ...await definition.execute("edit", args), qwenToolElapsedMs: 38 };
  live.updateResult(result);
  manager.appendMessage({ role: "assistant", stopReason: "toolUse", content: [
    { type: "toolCall", id: "edit", name: "edit_file", arguments: args },
  ] });
  manager.appendMessage({ role: "toolResult", toolCallId: "edit", toolName: "edit_file", ...result });
  const [, savedCall, savedResult] = SessionManager.open(manager.getSessionFile()).buildSessionContext().messages;
  const replay = new ToolExecutionComponent("edit_file", "edit", savedCall.content[0].arguments, {}, undefined, ui, directory);
  replay.updateResult(savedResult);
  const stockName = new ToolExecutionComponent("edit", "edit", args, {}, undefined, ui, directory);
  stockName.updateResult(result);

  for (const card of [live, replay, stockName]) {
    card.setCallTiming({ elapsedMs: 420 });
    const chat = new Container();
    chat.addChild(card);
    chat.addChild(new Text("Next reasoning block", 0, 0));
    const rowsAt = width => chat.render(width).map(row => stripVTControlCharacters(row).trimEnd());
    const wideRows = rowsAt(160);
    const callTiming = wideRows.indexOf(" Tool Call 420ms");
    const firstDiffRow = wideRows.findIndex((row, index) => index > callTiming && row.trim());
    assert.ok(callTiming > 0);
    assert.equal(firstDiffRow, callTiming + 3, "one call padding row and one plain row precede the diff");
    const wide = chat.render(160);
    assert.ok(terminalCells(wide[callTiming + 1]).some(cell => cell.background !== undefined));
    assert.ok(terminalCells(wide[callTiming + 2]).every(cell => cell.background === undefined));
    const wideStart = wideRows.findIndex(row => row.startsWith("  11 "));
    assert.deepEqual(wideRows.slice(wideStart, wideStart + 4), [
      "  11 " + context.replace("\t", "   "),
      " -12 " + oldText.replace("\t", "   "),
      " +12 " + newText.replace("\t", "   "),
      "  13 wrap done",
    ]);
    const narrow = chat.render(42);
    assert.ok(narrow.every(row => visibleWidth(row) <= 42));
    const rows = rowsAt(42);
    const contextRow = rows.findIndex(row => row.startsWith("  11 "));
    const removedRow = rows.findIndex(row => row.startsWith(" -12 "));
    const addedRow = rows.findIndex(row => row.startsWith(" +12 "));
    const lastDiffRow = rows.indexOf("  13 wrap done");
    for (const [start, end, indentation, token, terminalColour] of [
      [contextRow, removedRow, 10, /word then more wording/, "toolDiffContext"],
      [removedRow, addedRow, 8, /tailOld/, "toolDiffRemoved"],
      [addedRow, lastDiffRow, 10, /tailNew/, "toolDiffAdded"],
    ]) {
      assert.ok(end > start + 1);
      assert.match(rows[end - 1], token);
      for (let index = start + 1; index < end; index++) {
        assert.equal(rows[index].search(/\S/), indentation);
        assert.ok(narrow[index].includes(theme.getFgAnsi(terminalColour)));
      }
    }
    assert.equal(rows.slice(removedRow, addedRow).join("").match(/[古界]/g).length, 30);
    assert.equal(rows.slice(addedRow, lastDiffRow).join("").match(/[琥珀]/g).length, 30);
    const timing = rows.indexOf(" Tool Result 38ms");
    assert.deepEqual(rows.slice(timing, timing + 3), [" Tool Result 38ms", "", "Next reasoning block"]);
    assert.deepEqual(rowsAt(160), wideRows);
  }
});

test("built-in and custom tools show full calls while keeping custom results", { skip: !installed }, async (t) => {
  const { Text } = await modules();
  const { ToolExecutionComponent } = await prefillToolRenderer();
  const cwd = process.cwd();
  const ui = { requestRender() {} };
  const command = "printf %s ".repeat(70) + "long-bash-end";
  const bash = new ToolExecutionComponent("bash", "shell", {}, {}, undefined, ui, cwd);
  const output = (component) => stripVTControlCharacters(component.render(2048).join("\n"));
  bash.updateArgs({ command, timeout: 20 });
  assert.ok(output(bash).includes("$ " + command + " (timeout 20s)"));
  assert.doesNotMatch(output(bash), /to expand/);
  bash.setArgsComplete();
  assert.match(output(bash), /long-bash-end/);
  const shellArgs = { command: "printf 'fixture'\n  printf 'indented'", cwd: "/tmp/audit\u009b[3J", timeout: 20, idle_timeout: 0 };
  const liveShell = new ToolExecutionComponent("run_shell_command", "shell-live", {}, {}, undefined, ui, cwd);
  liveShell.updateArgs(shellArgs);
  const reopenedShell = new ToolExecutionComponent("run_shell_command", "shell-reopen", shellArgs, {}, undefined, ui, cwd);
  reopenedShell.setArgsComplete();
  for (const card of [liveShell, reopenedShell]) {
    assert.match(output(card), /cwd "\/tmp\/audit\\u009b\[3J", timeout 20s, idle timeout off/);
    assert.match(output(card), /\n   printf 'indented'/);
    assert.doesNotMatch(card.render(120).join("\n"), /\u009b/);
  }

  let oldRendererCalls = 0;
  const custom = (name, renderShell) => ({ name, renderShell,
    renderCall() {
      oldRendererCalls++;
      return new Text("Legacy call renderer", 0, 0);
    },
    renderResult(result, options) {
      return new Text(`Custom ${options.expanded ? "expanded" : "collapsed"} result: ${result.content[0].text}`, 0, 0);
    },
  });
  for (const renderShell of [undefined, "self"]) {
    const name = "fixture_tool";
    const definition = custom(name, renderShell);
    const args = { input: "full ".repeat(150) + "long-custom-end", timeout: 20 };
    const card = new ToolExecutionComponent(name, "custom", {}, {}, definition, ui, cwd);
    card.updateArgs(args);
    assert.match(output(card), /fixture_tool\s+\{"input":"full /);
    assert.match(output(card), /long-custom-end","timeout":20\}/);
    assert.doesNotMatch(output(card), /Legacy call renderer|to expand/);
    card.setArgsComplete();
    card.updateResult({ content: [{ type: "text", text: "kept" }] });
    assert.match(output(card), /long-custom-end/);
    assert.match(output(card), /Custom collapsed result: kept/);
    card.setExpanded(true);
    assert.match(output(card), /long-custom-end/);
    assert.match(output(card), /Custom expanded result: kept/);
  }
  assert.equal(oldRendererCalls, 0);

  const { generateDiffString } = await load("pi-coding-agent/dist/core/tools/edit-diff.js");
  const editArgs = { path: "fixture.txt", edits: [{ oldText: "fixture-before", newText: "fixture-after" }] };
  const edit = new ToolExecutionComponent("edit", "edit", editArgs, {}, undefined, ui, cwd);
  edit.setArgsComplete();
  edit.updateResult({ content: [{ type: "text", text: "Edited fixture" }],
    details: generateDiffString("fixture-before\n", "fixture-after\n") });
  assert.match(output(edit), /edit fixture\.txt\s+Before\s+fixture-before\s+After\s+fixture-after/);
  assert.match(output(edit), /^\s*-\d+\s+fixture-before\s*$/m);
  assert.match(output(edit), /^\s*\+\d+\s+fixture-after\s*$/m);

  const winCmd = new ToolExecutionComponent("run_remote_windows_command", "win1", {
    host: "192.0.2.25", user: "fixture operator", mode: "desktop", timeout: 90,
    script: "Write-Output 'line1'\nWrite-Output 'line2'",
  }, {}, undefined, ui, cwd);
  winCmd.setArgsComplete();
  const winCmdOut = output(winCmd);
  assert.match(winCmdOut, /win> fixture operator@192\.0\.2\.25 \(desktop, timeout 90s\)/);
  assert.match(winCmdOut, /Write-Output 'line1'\s*\n\s*Write-Output 'line2'/);
  assert.doesNotMatch(winCmdOut, /\{"host":/);

  const winBg = new ToolExecutionComponent("run_windows_command", "winbg", {
    host: "192.0.2.25", user: "fixture operator", mode: "background", script: "& C:\\KMS\\kms-host.ps1",
  }, {}, undefined, ui, cwd);
  winBg.setArgsComplete();
  assert.match(output(winBg), /win> fixture operator@192\.0\.2\.25 \(background\)/);

  const winCopy = new ToolExecutionComponent("copy_windows_file", "win2", {
    host: "192.0.2.25", user: "fixture operator", direction: "upload",
    local_path: "/tmp/a.ps1", remote_path: "C:\\Temp\\pi\\a.ps1", recursive: true,
  }, {}, undefined, ui, cwd);
  winCopy.setArgsComplete();
  assert.match(output(winCopy), /win-cp> upload \/tmp\/a\.ps1 -> fixture operator@192\.0\.2\.25:C:\/Temp\/pi\/a\.ps1 \(recursive\)/);
});

test("batch prefill uses the final tool result background", { skip: !installed }, async (t) => {
  const { Container, Text, theme } = await modules();
  const { initTheme, loadThemeFromPath, setThemeInstance } = await load("pi-coding-agent/dist/modes/interactive/theme/theme.js");
  setThemeInstance(loadThemeFromPath(join(root, "pi-coding-agent/dist/modes/interactive/theme/dark.json"), "truecolor"));
  t.after(() => initTheme("dark", false));
  const { ToolExecutionComponent } = await prefillToolRenderer();
  const chat = new Container();
  let renders = 0;
  const ui = { requestRender() { renders++; } };
  const tokens = [344, 426, 137, 521, 459];
  const cards = tokens.map((count, index) => {
    const name = `fixture_${index + 1}`;
    const selfRendered = index === tokens.length - 1;
    const definition = selfRendered ? { name, renderShell: "self",
      renderResult: () => new Text("final custom result", 1, 0) } : undefined;
    const card = new ToolExecutionComponent(name, name, {}, {}, definition, ui, process.cwd());
    card.updateResult({ content: [{ type: "text", text: name }], qwenToolElapsedMs: 92 + index });
    card.setPrefilledTokens(count, 1, undefined, undefined, undefined, true);
    chat.addChild(card);
    return card;
  });
  chat.addChild(new Text("Next reasoning block", 0, 0));
  const final = cards.at(-1);
  const observation = { elapsedMs: 2600, toolTokens: 1887, batchElapsedMs: 1700, toolsMs: 550, writingMs: 700 };
  const renderCount = renders;
  assert.equal(final.setBatchPrefill(observation), true);
  assert.equal(final.setBatchPrefill(observation), false);
  assert.equal(final.setBatchPrefill({ ...observation, elapsedMs: -1 }), false);
  assert.equal(final.setBatchPrefill({ ...observation, toolTokens: 1.5 }), false);
  assert.equal(final.setBatchPrefill({ ...observation, batchElapsedMs: -1 }), false);
  assert.equal(final.setBatchPrefill({ ...observation, batchElapsedMs: Infinity }), false);
  assert.equal(renders, renderCount + 1);

  const rows = chat[renderChunks](100).flat();
  const labels = rows.map(row => stripVTControlCharacters(row).trim());
  const summary = "Tool Batch 1.7s (tools 550ms · call generation 700ms) · 1,887 tok prefilled in 2.6s";
  const index = labels.indexOf(summary);
  assert.ok(index > labels.indexOf("final custom result"));
  assert.deepEqual(labels.slice(index - 2, index + 2), ["Tool Result 96ms · 459 tok", "", summary, "Next reasoning block"]);
  assert.deepEqual(labels.filter(row => row.startsWith("Tool Batch")), [summary]);
  assert.deepEqual(labels.filter(row => row.startsWith("Tool Result")), tokens.map((count, i) =>
    `Tool Result ${92 + i}ms · ${count} tok`));
  const success = darkToolResultBackground(theme).slice(2, -1);
  const summaryCells = terminalCells(rows[index]);
  assert.equal(summaryCells.length, 100);
  assert.ok(summaryCells.every(cell => cell.background === success));
  assert.ok(summaryCells.slice(1, 1 + summary.length).every(cell => cell.foreground === theme.getFgAnsi("muted").slice(2, -1)));
  const narrowRows = final.render(32);
  const narrow = narrowRows.map(row => stripVTControlCharacters(row).trim());
  const firstSummaryRow = narrow.findIndex(row => row.startsWith("Tool Batch"));
  const narrowSummary = narrow.slice(firstSummaryRow);
  assert.ok(narrowSummary.length > 1);
  assert.equal(narrowSummary.join(" "), summary);
  assert.ok(narrowRows.slice(firstSummaryRow).every(row => terminalCells(row).every(cell => cell.background === success)));

  const standard = cards[0];
  standard.setBatchPrefill(observation);
  const standardRows = standard.render(100);
  assert.deepEqual(standardRows.slice(-4).map(row => stripVTControlCharacters(row).trim()), ["Tool Result 92ms · 344 tok", "", summary, ""]);
  assert.ok(standardRows.slice(-4).every(row => terminalCells(row).every(cell => cell.background === success)));
  assert.deepEqual(standard.render(100), standardRows);
  standard.setExpanded(true);
  assert.deepEqual(standard.render(100).slice(-4), standardRows.slice(-4));
  standard.updateResult({ content: [{ type: "text", text: "Fixture failure" }], isError: true, qwenToolElapsedMs: 92 });
  const errorCall = theme.getBgAnsi("toolErrorBg").slice(2, -1);
  const errorResult = darkToolResultBackground(theme, true).slice(2, -1);
  const failedRows = standard.render(100);
  assert.notEqual(errorCall, errorResult, "the terminal can display two shades of red");
  assert.ok(terminalCells(failedRows[0]).every(cell => cell.background === errorCall));
  assert.ok(failedRows.slice(-4).every(row => terminalCells(row).every(cell => cell.background === errorResult)));

  for (const [batchElapsedMs, formatted] of [[999, " 999ms"], [1000, " 1.0s"], [undefined, ""]]) {
    assert.equal(final.setBatchPrefill({ elapsedMs: 27, toolTokens: 1887, batchElapsedMs }), true);
    assert.equal(stripVTControlCharacters(final.render(100).at(-1)).trim(),
      `Tool Batch${formatted} · 1,887 tok prefilled in 27ms`);
  }
  for (const [phases, formatted] of [
    [{ toolsMs: 550 }, "tools 550ms"],
    [{ writingMs: 700, writingEstimated: true }, "call generation ~700ms"],
    [{ toolsMs: 0, writingMs: 1000, writingEstimated: true }, "tools 0ms · call generation ~1.0s"],
    [{ toolsMs: -1, writingMs: Infinity, writingEstimated: true }, ""],
  ]) {
    assert.equal(final.setBatchPrefill({ elapsedMs: 27, toolTokens: 1887, batchElapsedMs: 1700, ...phases }), true);
    assert.equal(stripVTControlCharacters(final.render(100).at(-1)).trim(),
      `Tool Batch 1.7s${formatted ? ` (${formatted})` : ""} · 1,887 tok prefilled in 27ms`);
  }
});

test("exact prefill appears on the same tool-card background without changing duration", { skip: !installed }, async (t) => {
  const { theme } = await modules();
  const { ToolExecutionComponent } = await prefillToolRenderer();
  const { createBashToolDefinition } = await load("pi-coding-agent/dist/core/tools/bash.js");
  const cwd = process.cwd(), definition = createBashToolDefinition(cwd);
  const quick = new ToolExecutionComponent("read", "quick", {}, {}, undefined, { requestRender() {} }, cwd);
  quick.setCallTiming({ elapsedMs: 12.7, tokens: 19, exact: true });
  quick.updateResult({ content: [{ type: "text", text: "brief result" }], qwenToolElapsedMs: 28 });
  assert.match(stripVTControlCharacters(quick.render(100).join("\n")), /Tool Call 13ms · 19 tok/);
  assert.equal(toolTimingLine(quick, theme, false), " Tool Result 28ms");
  quick.setPrefilledTokens(41, 1);
  assert.equal(toolTimingLine(quick, theme, false), " Tool Result 28ms · 41 tok prefilled");
  assert.equal(quick.setPrefilledTokens(41, 1, undefined, 24.7), true);
  assert.equal(toolTimingLine(quick, theme, false), " Tool Result 28ms · 41 tok prefilled in 25ms");
  assert.equal(quick.setPrefilledTokens(41, 1, undefined, 24.7), false);
  for (const [name, toolDefinition, isError] of [
    ["read", undefined, false], ["run_shell_command", definition, true], ["fixture", undefined, false],
  ]) {
    let renders = 0;
    const component = new ToolExecutionComponent(name, name, {}, {}, toolDefinition,
      { requestRender() { renders++; } }, cwd);
    component.updateResult({ content: [{ type: "text", text: "brief result" }], isError, qwenToolElapsedMs: 4400 });
    assert.equal(toolTimingLine(component, theme, isError), " Tool Result 4.4s");
    let invalidations = 0;
    const invalidate = component.invalidate.bind(component);
    component.invalidate = () => { invalidations++; invalidate(); };
    assert.equal(component.setPrefilledTokens(600, 1), true);
    assert.equal(invalidations, 1);
    assert.equal(renders, 1);
    for (const expanded of [false, true]) {
      component.setExpanded(expanded);
      assert.equal(toolTimingLine(component, theme, isError), " Tool Result 4.4s · 600 tok prefilled");
    }
    assert.equal(component.setPrefilledTokens(600, 1), false);
    assert.equal(invalidations, 1);
    assert.equal(renders, 1);
    assert.equal(component.setPrefilledTokens(600, 2), true);
    assert.equal(toolTimingLine(component, theme, isError), " Tool Result 4.4s · 600 tok for batch");
    assert.equal(renders, 2);
    for (const [tokens, batch] of [[-1, 1], [1.5, 1], [NaN, 1], [Infinity, 1],
      [Number.MAX_SAFE_INTEGER + 1, 1], ["600", 1], [600, 0], [600, -1], [600, 1.5], [600, Infinity]]) {
      assert.equal(component.setPrefilledTokens(tokens, batch), false);
    }
    assert.equal(invalidations, 2);
    assert.equal(renders, 2);
    assert.equal(toolTimingLine(component, theme, isError), " Tool Result 4.4s · 600 tok for batch");
    assert.equal(component.setPrefilledTokens(0, 1, undefined, 1380, "batch"), true);
    assert.equal(toolTimingLine(component, theme, isError), " Tool Result 4.4s · 0 tok prefilled");
    assert.equal(component.setPrefilledTokens(63, 1, 7, 1380, "batch"), true);
    assert.equal(toolTimingLine(component, theme, isError), " Tool Result 4.4s · 70 tok prefilled in 1.4s (batch)");
    assert.equal(component.setPrefilledTokens(63, 1, 7, 1380, "batch"), false);
    for (const invalid of [-1, 2.5, null, "2"]) {
      assert.equal(component.setPrefilledTokens(63, 1, invalid), false);
    }
    assert.equal(component.setPrefilledTokens(63, 2, 7), false);
    assert.equal(component.setPrefilledTokens(63, 1, 0, -5, "prompt"), true);
    assert.equal(toolTimingLine(component, theme, isError), " Tool Result 4.4s · 63 tok prefilled");
  }
});

test("per-tool counts and batch timings survive reload on the generating branch",
  { skip: !installed }, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "pi-card-receipts-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const { SessionManager } = await load("pi-coding-agent/dist/core/session-manager.js");
    const { InteractiveMode } = await load("pi-coding-agent/dist/modes/interactive/interactive-mode.js");
    const manager = SessionManager.create(directory, join(directory, "sessions"));
    const ids = ["call-a", "call-b"];
    const owner = { role: "assistant", provider: "qwen-r9700", qwenResponseMetrics: {
      toolWritingMs: 700, toolWritingEstimated: true,
    }, content: ids.map(id => ({ type: "toolCall", id, name: "fixture", arguments: {} })) };
    const branch = manager.appendMessage(owner);
    const appendResults = (toolsMs) => ids.map((id, index) => manager.appendMessage({
      role: "toolResult", toolCallId: id, toolName: "fixture", content: [{ type: "text", text: "ok" }],
      ...(index === ids.length - 1 ? { qwenToolBatchExecutionMs: toolsMs } : {}),
    }));
    const otherBranch = appendResults(1200);
    manager.branch(branch);
    const resultIds = appendResults(550);
    manager.appendCustomEntry("diagnostic", {});
    const toolTokens = [{ toolCallId: ids[0], tokens: 0 }, { toolCallId: ids[1], tokens: 42 }];
    const timing = { prefillMs: 1380, prefillScope: "prompt" };
    const batchElapsedMs = 1720;
    const observation = { toolCallIds: ids, tokens: 1042, toolTokens, sharedTokens: 1000, ...timing, batchElapsedMs };
    const usage = { input: 2300, cacheWrite: 50, cacheRead: 7000, output: 42, totalTokens: 9392 };
    const response = { role: "assistant", provider: "qwen-r9700", content: [], usage };
    Object.defineProperty(response, Symbol.for("qwen-r9700:tool-prefill:v1"), { value: observation });
    const aggregate = { toolResultEntryId: resultIds[1], tokens: 1042, batchSize: 2, ...timing };
    const legacyToolReceipt = { ...aggregate, sharedTokens: 1000, toolTokens: toolTokens.map((row, index) => ({
      ...row, toolResultEntryId: resultIds[index],
    })) };
    const phases = { toolsMs: 550, writingMs: 700, writingEstimated: true };
    const toolReceipt = { ...legacyToolReceipt, ...phases };
    const receipt = { ...toolReceipt, batchElapsedMs };
    assert.deepEqual(manager.getToolPrefillReceipt(observation), receipt);
    for (const malformed of [
      { sharedTokens: -1 }, { sharedTokens: 1001 }, { sharedTokens: Number.MAX_SAFE_INTEGER + 1 },
      { toolTokens: [toolTokens[1], toolTokens[0]] }, { toolTokens: [toolTokens[0], toolTokens[0]] },
      { toolTokens: [toolTokens[0]] }, { toolTokens: [toolTokens[0], { ...toolTokens[1], tokens: 1.5 }] },
    ]) assert.deepEqual(manager.getToolPrefillReceipt({ ...observation, ...malformed }), aggregate);
    for (const invalid of [-1, 86_400_001, Infinity, NaN, null, "1720"]) {
      assert.deepEqual(manager.getToolPrefillReceipt({ ...observation, batchElapsedMs: invalid }), toolReceipt);
    }
    for (const boundary of [0, 86_400_000]) {
      assert.deepEqual(manager.getToolPrefillReceipt({ ...observation, batchElapsedMs: boundary }),
        { ...toolReceipt, batchElapsedMs: boundary });
    }
    assert.equal(manager.getToolPrefillReceipt({ ...observation, toolCallIds: [ids[1], ids[0]] }), undefined);
    assert.deepEqual(manager.getToolPrefillReceipt({ ...observation, promptTokens: 2350 }), receipt);
    const prefillOnly = { elapsedMs: 1380, toolTokens: 1042 };
    const batchPrefill = { ...prefillOnly, batchElapsedMs, ...phases };
    const calls = [];
    const live = { sessionManager: manager, observedToolPrefills: new WeakSet(), toolResultCards: new WeakMap() };
    for (const id of [...resultIds, ...otherBranch]) {
      live.toolResultCards.set(manager.getEntry(id).message, {
        setPrefilledTokens: (...args) => calls.push([id, ...args]),
        setBatchPrefill: (summary) => calls.push([id, summary]),
      });
    }
    InteractiveMode.prototype.applyToolPrefill.call(live, response);
    InteractiveMode.prototype.applyToolPrefill.call(live, response);
    assert.deepEqual(calls, [
      [resultIds[0], 0, 1, undefined, undefined, undefined, true],
      [resultIds[1], 42, 1, 1000, undefined, undefined, true],
      [resultIds[1], batchPrefill],
    ]);
    const responseId = manager.appendMessage(response);
    const reopened = SessionManager.open(manager.getSessionFile());
    assert.deepEqual(reopened.getEntry(responseId).qwenToolPrefill, receipt);
    assert.doesNotMatch(JSON.stringify(reopened.buildSessionContext().messages),
      /qwenToolPrefill|toolResultEntryId|sharedTokens|promptTokens|batchElapsedMs/);
    const entries = reopened.buildContextEntries();
    const cards = (history, sessionManager = reopened) => {
      let rendered;
      const mode = createTestMode(InteractiveMode, {
        runtimeHost: { session: { sessionManager } },
        renderSessionItems(_items, _messageMeta, _options, byResult) {
          rendered = resultIds.map(id => byResult.get(sessionManager.getEntry(id).message));
        },
      });
      mode.renderSessionEntries(history);
      return rendered;
    };
    const rows = [
      { toolResultEntryId: resultIds[0], tokens: 0, batchSize: 1, batchMember: true },
      { toolResultEntryId: resultIds[1], tokens: 42, batchSize: 1, sharedTokens: 1000, batchMember: true },
    ];
    const timedRows = [rows[0], { ...rows[1], batchPrefill }];
    const prefillOnlyRows = [rows[0], { ...rows[1], batchPrefill: prefillOnly }];
    assert.deepEqual(cards(entries), timedRows);

    const legacyFile = join(directory, "legacy.jsonl");
    const saved = await readFile(manager.getSessionFile(), "utf8");
    const legacyReceipt = { ...legacyToolReceipt, promptTokens: 2350 };
    const legacyJsonl = saved.split("\n").map(line => {
      const entry = line && JSON.parse(line);
      if (entry?.id === responseId) return JSON.stringify({ ...entry, qwenToolPrefill: legacyReceipt });
      if (entry?.id === branch) delete entry.message.qwenResponseMetrics;
      else if (entry?.id === resultIds[1]) delete entry.message.qwenToolBatchExecutionMs;
      else return line;
      return JSON.stringify(entry);
    }).join("\n");
    await writeFile(legacyFile, legacyJsonl);
    const legacy = SessionManager.open(legacyFile);
    assert.deepEqual(legacy.getEntry(responseId).qwenToolPrefill, legacyReceipt);
    assert.deepEqual(cards(legacy.buildContextEntries(), legacy), prefillOnlyRows);
    assert.equal(await readFile(legacyFile, "utf8"), legacyJsonl);

    const replaceReceipt = (patch) => entries.map(entry => entry.id === responseId
      ? { ...entry, qwenToolPrefill: { ...receipt, ...patch } } : entry);
    assert.deepEqual(cards(replaceReceipt({ prefillMs: undefined, prefillScope: undefined })), rows);
    assert.deepEqual(cards(replaceReceipt({
      toolTokens: undefined, sharedTokens: undefined, prefillMs: undefined, prefillScope: undefined,
    })), [undefined, { toolResultEntryId: resultIds[1], tokens: 1042, batchSize: 2 }]);
    assert.deepEqual(cards(replaceReceipt({ toolTokens: undefined, sharedTokens: undefined })), [
      undefined, { toolResultEntryId: resultIds[1], tokens: 1042, batchSize: 2, batchPrefill: prefillOnly },
    ]);
    assert.deepEqual(cards(replaceReceipt({ batchElapsedMs: 86_400_001 })), [rows[0], {
      ...rows[1], batchPrefill: { ...prefillOnly, ...phases },
    }]);
    assert.deepEqual(cards(replaceReceipt({ toolsMs: 1, writingMs: 2, writingEstimated: false })), timedRows);
    assert.deepEqual(cards(replaceReceipt({ prefillScope: "batch" })), timedRows);
    assert.deepEqual(cards(replaceReceipt({ sharedTokens: 999 })), [undefined, undefined]);
    assert.deepEqual(cards(replaceReceipt({ toolResultEntryId: otherBranch[1] })), [undefined, undefined]);
    assert.deepEqual(cards(replaceReceipt({
      toolTokens: [{ ...receipt.toolTokens[0], toolResultEntryId: otherBranch[0] }, receipt.toolTokens[1]],
    })), [undefined, undefined]);

    manager.appendMessage({ ...owner, content: owner.content.slice(0, 1) });
    const singleResult = manager.appendMessage({
      role: "toolResult", toolCallId: ids[0], toolName: "fixture", content: [{ type: "text", text: "ok" }],
    });
    const singleReceipt = manager.getToolPrefillReceipt({
      toolCallIds: [ids[0]], tokens: 3, toolTokens: [toolTokens[0]], sharedTokens: 3, ...timing, batchElapsedMs,
    });
    assert.deepEqual(singleReceipt, {
      toolResultEntryId: singleResult, tokens: 3, batchSize: 1, ...timing, sharedTokens: 3,
      toolTokens: [{ ...toolTokens[0], toolResultEntryId: singleResult }],
    });
    assert.deepEqual(SessionManager.toolPrefillCards(singleReceipt), [
      { toolResultEntryId: singleResult, tokens: 0, batchSize: 1, ...timing, sharedTokens: 3 },
    ]);
  });

test("prefill receipts without a historical duration do not invent execution time", { skip: !installed }, async (t) => {
  await modules();
  const { ToolExecutionComponent } = await prefillToolRenderer();
  let renders = 0;
  const component = new ToolExecutionComponent("fixture", "old-result", {}, {}, undefined,
    { requestRender() { renders++; } }, process.cwd());
  component.updateResult({ content: [{ type: "text", text: "historical result" }] });
  assert.equal(component.setPrefilledTokens(1200, 3), true);
  const output = stripVTControlCharacters(component.render(100).join("\n"));
  assert.match(output, /Tool Result 1,200 tok for batch/);
  assert.doesNotMatch(output, /\b\d+(?:\.\d+)?s\b|undefined|NaN/);
  assert.equal(renders, 1);
  assert.equal(component.setPrefilledTokens(998, 1, 15), true);
  const sharedOutput = stripVTControlCharacters(component.render(100).join("\n"));
  assert.match(sharedOutput, /Tool Result 1,013 tok prefilled/);
  assert.doesNotMatch(sharedOutput, /\b\d+(?:\.\d+)?s\b|shared tok/);
  component.updateResult({ content: [{ type: "text", text: "historical result" }], qwenToolElapsedMs: 4400 });
  assert.match(stripVTControlCharacters(component.render(100).join("\n")), /Tool Result 4\.4s · 1,013 tok prefilled/);
});

test("completed tool timers stay on the card without estimated counts", { skip: !installed }, async () => {
  const { theme } = await modules();
  const { ToolExecutionComponent } = await load("pi-coding-agent/dist/modes/interactive/components/tool-execution.js");
  const { createBashToolDefinition } = await load("pi-coding-agent/dist/core/tools/bash.js");
  const cwd = process.cwd();
  const ui = { requestRender() {} };
  const bash = createBashToolDefinition(cwd);
  const result = { content: [{ type: "text", text: "brief result" }], details: { archived: "x".repeat(10_000) } };
  const partial = { content: [{ type: "text", text: "raw output\n".repeat(1000) }] };
  for (const [name, definition, isError] of [
    ["bash", undefined, false], ["run_shell_command", bash, true], ["read", undefined, false],
  ]) {
    const tool = new ToolExecutionComponent(name, name, { command: "true", path: "synthetic" }, {}, definition, ui, cwd);
    tool.markExecutionStarted();
    tool.updateResult(partial, true);
    let pending;
    try {
      pending = stripVTControlCharacters(tool.render(100).join("\n"));
    } finally {
      tool.updateResult({ ...result, isError });
    }
    assert.doesNotMatch(pending, /\bTool (?:Call|Result) \d|\b\d+ tok\b/);
    if (name !== "read") assert.match(pending, /Elapsed (?:\d+ms|\d+\.\ds)/);
    for (const expanded of [false, true]) {
      tool.setExpanded(expanded);
      assert.match(toolTimingLine(tool, theme, isError), /^ Tool Result (?:\d+ms|\d+\.\ds)$/);
      assert.doesNotMatch(stripVTControlCharacters(tool.render(100).join("\n")), /^\s*Took /m);
    }
  }
  const restoredError = new ToolExecutionComponent("run_shell_command", "restored-error", { command: "false" }, {}, bash, ui, cwd);
  restoredError.updateResult({ ...result, isError: true, durationMs: 72, qwenToolElapsedMs: 82 });
  restoredError.setPrefilledTokens(379, 1, undefined, 81, "prompt");
  for (const expanded of [false, true]) {
    restoredError.setExpanded(expanded);
    assert.equal(toolTimingLine(restoredError, theme, true), " Tool Result 82ms · 379 tok prefilled in 81ms (prompt)");
    assert.doesNotMatch(stripVTControlCharacters(restoredError.render(100).join("\n")), /^\s*Took /m);
  }
  const restored = new ToolExecutionComponent("read", "restored", { path: "synthetic" }, {}, undefined, ui, cwd);
  restored.updateResult(result);
  assert.doesNotMatch(stripVTControlCharacters(restored.render(100).join("\n")), /\bTool (?:Call|Result) \d/);
});

test("completed tool timers survive a saved session reopening", { skip: !installed }, async (t) => {
  const { theme } = await modules();
  const { runAgentLoop } = await load("pi-agent-core/dist/agent-loop.js");
  const { SessionManager } = await load("pi-coding-agent/dist/core/session-manager.js");
  const { ToolExecutionComponent } = await load("pi-coding-agent/dist/modes/interactive/components/tool-execution.js");
  const { projectSimpleOpenAICompletions } = await load("pi-ai/dist/api/openai-completions.js");
  const directory = await mkdtemp(join(tmpdir(), "pi-tool-timing-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const model = { id: "fixture", api: "openai-completions", provider: "openai", input: ["text"],
    reasoning: false, contextWindow: 16_000, maxTokens: 4096, baseUrl: "http://fixture.invalid/v1" };
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const ui = { requestRender() {} };
  let now = 1000;
  t.mock.method(globalThis.performance, "now", () => now);
  const tools = ["fixture_success", "fixture_error"].map((name) => ({
    name, description: "A synthetic tool", parameters: { type: "object", properties: {} },
    execute: async () => {
      now += 150.4;
      if (name === "fixture_error") throw new Error("Synthetic execution failure");
      return { content: [{ type: "text", text: "Uncondensed result" }], details: {} };
    },
  }));
  const calls = tools.map(({ name }, index) => ({ type: "toolCall", id: `tool-${index}`, name, arguments: {} }));

  for (const toolExecution of ["sequential", "parallel"]) {
    const sessionDirectory = join(directory, toolExecution);
    const manager = SessionManager.create(directory, sessionDirectory);
    const context = { systemPrompt: "Synthetic tool timing", messages: [], tools };
    const cards = new Map();
    const completed = new Map();
    let requests = 0;
    await runAgentLoop([{ role: "user", content: "Run the synthetic tools", timestamp: 1 }], context, {
      model, toolExecution, convertToLlm: (messages) => messages,
      afterToolCall: () => ({ content: [{ type: "text", text: "brief result" }] }),
    }, async (event) => {
      if (event.type === "message_end") manager.appendMessage(event.message);
      if (event.type === "tool_execution_start") {
        const card = new ToolExecutionComponent(event.toolName, event.toolCallId, {}, {}, undefined, ui, directory);
        card.markExecutionStarted();
        cards.set(event.toolCallId, card);
      }
      if (event.type === "tool_execution_end") {
        completed.set(event.toolCallId, event);
        cards.get(event.toolCallId).updateResult({ ...event.result, isError: event.isError });
      }
    }, undefined, async () => {
      const isFirst = requests++ === 0;
      const message = { role: "assistant", api: model.api, provider: model.provider, model: model.id,
        content: isFirst ? calls : [{ type: "text", text: "Finished" }],
        stopReason: isFirst ? "toolUse" : "stop", timestamp: requests + 1, usage };
      return {
        async *[Symbol.asyncIterator]() { yield { type: "done", message }; },
        async result() { return message; },
      };
    });

    const filename = manager.getSessionFile();
    const original = await readFile(filename);
    const reopened = SessionManager.open(filename, sessionDirectory);
    const messages = reopened.buildSessionContext().messages;
    const results = messages.filter((message) => message.role === "toolResult");
    assert.equal(results.length, 2, toolExecution);
    for (const message of results) {
      const { toolCallId, toolName, qwenToolElapsedMs, isError } = message;
      assert.ok(Number.isSafeInteger(qwenToolElapsedMs) && qwenToolElapsedMs > 0, "elapsed time was saved as integer milliseconds");
      if (toolExecution === "sequential") assert.equal(qwenToolElapsedMs, 150, "the recorded interval is rounded");
      assert.equal(qwenToolElapsedMs, completed.get(toolCallId).result.qwenToolElapsedMs);
      assert.equal(isError, toolName === "fixture_error");
      const restored = new ToolExecutionComponent(toolName, toolCallId, {}, {}, undefined, ui, directory);
      restored.updateResult(message);
      const expected = qwenToolElapsedMs < 1000 ? ` Tool Result ${qwenToolElapsedMs}ms` :
        ` Tool Result ${(qwenToolElapsedMs / 1000).toFixed(1)}s`;
      assert.equal(toolTimingLine(restored, theme, isError), expected);
      assert.equal(toolTimingLine(cards.get(toolCallId), theme, isError), expected);
    }
    const withoutTiming = messages.map(({ qwenToolElapsedMs, ...message }) => message);
    const wire = (messages) => JSON.stringify(projectSimpleOpenAICompletions(model, { ...context, messages }, {}));
    assert.equal(wire(messages), wire(withoutTiming), "display timing does not change the provider payload");
    assert.deepEqual(await readFile(filename), original, "reopening and rendering do not write to the transcript");
  }
});

test("streaming Markdown matches Pi's canonical render at syntax transitions", { skip: !installed }, async () => {
  const { Markdown, markdownTheme } = await modules();
  const style = { color: markdownTheme.italic, italic: true };
  const texts = [
    ["A heading on", " two lines\nsecond line", "\n---\n", "\n**after**"],
    ["Stable paragraph.\n\n| a | b |\n", "|---|", "---|\n| x | y |\n", "| p | q |\n", "\nA second paragraph.\n"],
    ["Prose paragraph.\n\n- item one\n", "\n  continued item\n", "  - nested **item**\n", "- second\n", "\nFollow up.\n"],
    ["Opening text.\n\n\`\`\`js\nlet val", "ue = 0;\n\`", "\`", "\`\n", "\nA paragraph.\n"],
    ["See [existing][ref].\n\nText.\n\nAnother paragraph.\n", "\nFourth paragraph.\n\n", "[ref]: https://example.com\n"],
    ["A *long\n", "spanning emphasis*.\n\n", "> quote line\n", "> second line\n\n", "Unicode e\u0301 界 🤝.\n"],
    ["Long\tword with tabs.\r\n\r\nNext text.\r", "\n", "\nNew block.\n"],
    ["An equation with $x^", "2$ and inline code \`x", " + y\`.\n\n", "$$\nx+1\n", "$$\n\nNew paragraph."],
  ];
  for (const parts of texts) {
    const stream = new Markdown("", 1, 0, markdownTheme, style, { streamingAppend: true });
    let text = "";
    for (const part of parts) {
      text += part;
      const baseline = new Markdown(text, 1, 0, markdownTheme, style);
      stream.setStreamingText(text);
      for (const width of [110, 41, 110]) {
        assert.deepEqual(stream[renderChunks](width).flat(), baseline.render(width), JSON.stringify(text));
      }
    }
    stream.setStreamingText("Replacement after compaction.");
    assert.deepEqual(stream.render(110), new Markdown("Replacement after compaction.", 1, 0, markdownTheme, style).render(110));
  }
});

test("one growing long paragraph reuses displayed rows without truncating it", { skip: !installed }, async () => {
  const { Markdown, markdownTheme } = await modules();
  const stream = new Markdown("", 1, 0, markdownTheme, undefined, { streamingAppend: true });
  const text = Array.from({ length: 1400 }, (_, i) => line(i)).join("\n");
  stream.setStreamingText(text);
  const first = stream[renderChunks](110);
  const extended = text + "\n" + line(1400);
  stream.setStreamingText(extended);
  const second = stream[renderChunks](110);
  const unchangedRows = second.filter((rows) => Object.isFrozen(rows) && first.includes(rows))
    .reduce((count, rows) => count + rows.length, 0);
  assert.ok(unchangedRows >= 1272, String(unchangedRows));
  const baseline = new Markdown(extended, 1, 0, markdownTheme);
  assert.deepEqual(second.flat(), baseline.render(110));
  // A new Setext underline may legitimately change the whole open paragraph.
  stream.setStreamingText(extended + "\n---\n");
  baseline.setText(extended + "\n---\n");
  assert.deepEqual(stream.render(110), baseline.render(110));
});

test("assistant streaming stays in normal scrollback with stock terminal output", { skip: !installed }, async () => {
  const { AssistantMessageComponent, Container, Text, TuiMainScreen } = await modules();
  function frame(plain) {
    const writes = [];
    const terminal = { columns: 106, rows: 19, write: (text) => writes.push(text), hideCursor() {}, showCursor() {} };
    const ui = new TuiMainScreen(terminal);
    if (plain) {
      // Use the legacy frame path while preserving its ordinary child output.
      ui.render = (width) => Container.prototype.render.call(ui, width);
    }
    const chat = new Container();
    const assistant = new AssistantMessageComponent();
    const editor = new Text("Editor", 1, 0);
    chat.addChild(assistant);
    ui.addChild(new Text("Synthetic session", 1, 0));
    ui.addChild(chat);
    ui.addChild(editor);
    return { ui, assistant, terminal, writes, editor };
  }
  const incremental = frame(false);
  const baseline = frame(true);
  let text = Array.from({ length: 240 }, (_, index) => line(index)).join("\n");
  const first = thinking(text);
  for (const view of [incremental, baseline]) {
    view.assistant.updateContent(first, true);
    view.ui.renderNow();
  }
  assert.ok(incremental.writes.join("").includes("Step 0 checks"));
  let shared = 0;
  for (let index = 240; index < 246; index++) {
    const prior = incremental.assistant[renderChunks](106);
    text += "\n" + line(index);
    const message = thinking(text);
    for (const view of [incremental, baseline]) {
      view.writes.length = 0;
      view.assistant.updateContent(message, true);
      view.editor.setText("Editor " + index);
      view.ui.renderNow();
    }
    shared += incremental.assistant[renderChunks](106).filter((rows) => prior.includes(rows)).length;
    assert.equal(incremental.assistant.lastMessage, message);
    assert.deepEqual(incremental.ui.previousLines, baseline.ui.previousLines);
    assert.deepEqual(incremental.writes, baseline.writes);
    assert.ok(!incremental.writes.join("").includes("\x1b[3J"));
    assert.ok(!incremental.writes.join("").includes("Step 0 checks"));
    assert.ok(incremental.writes.join("").includes("Step " + index + " checks"));
  }
  assert.ok(shared > 0);
  for (const view of [incremental, baseline]) {
    view.writes.length = 0;
    view.assistant.updateContent(thinking(text), false);
    view.terminal.columns = 81;
    view.ui.renderNow();
    view.assistant.setHideThinkingBlock(true);
    view.ui.renderNow();
    view.assistant.setHideThinkingBlock(false);
    view.ui.renderNow();
  }
  assert.deepEqual(incremental.ui.previousLines, baseline.ui.previousLines);
  assert.deepEqual(incremental.writes, baseline.writes);
});

test("structural Markdown updates preserve written scrollback and refresh the visible answer", { skip: !installed }, async (t) => {
  const { AssistantMessageComponent, Text, TuiMainScreen, markdownTheme, theme, setCapabilities, resetCapabilitiesCache } = await modules();
  setCapabilities({ images: null, trueColor: theme.getColorMode() === "truecolor", hyperlinks: true });
  t.after(resetCapabilitiesCache);
  const writes = [];
  const terminal = { columns: 72, rows: 20, write: (data) => writes.push(data), hideCursor() {}, showCursor() {} };
  const ui = new TuiMainScreen(terminal);
  const assistant = new AssistantMessageComponent(undefined, false, markdownTheme);
  const editor = new Text("Editor", 0, 0);
  ui.addChild(assistant);
  ui.addChild(editor);

  const reference = "long-reference-label-for-testing-reflows-across-rows";
  const paragraphs = Array.from({ length: 80 }, (_, i) => `Paragraph-fixture-${100 + i}.`);
  let text = `Opening [earlier link][${reference}]. Repeat [another link][${reference}].\n\n` +
    paragraphs.join("\n\n") + `\n\nVisible [recent link][${reference}].`;
  const transcript = () => stripVTControlCharacters(ui.previousLines.join("\n")).replace(/\s+/g, " ");
  const render = (streaming = true, force = false) => {
    writes.length = 0;
    const message = { role: "assistant", provider: "qwen-r9700", content: [{ type: "text", text }] };
    if (!streaming) message.qwenResponseMetrics = { total: { elapsedMs: 2500, tokens: 400 } };
    assistant.updateContent(message, streaming);
    ui.renderNow(force);
    assert.equal(assistant.lastMessage.content[0].text, text);
    return writes.join("");
  };
  const verifyParagraphs = () =>
    assert.deepEqual(transcript().match(/Paragraph-fixture-\d{3}\./g), paragraphs);
  const assertNoReplay = (bytes, reason) => {
    assert.ok(!bytes.includes("\x1b[3J"), reason);
    assert.ok(!bytes.includes(paragraphs[0]), "terminal writes must not duplicate committed history");
  };

  render();
  assert.match(transcript(), /\[earlier link\]/);
  assert.match(transcript(), /\[recent link\]/);
  text += "\n\nThis [local link][visible] is still onscreen.";
  assertNoReplay(render(), "a plain append must not clear scrollback");
  assert.match(transcript(), /\[local link\]/);
  text += "\n\n[visible]: https://example.invalid/local";
  assertNoReplay(render(), "a visible-only Markdown change must not clear scrollback");
  assert.match(transcript(), /This local link is still onscreen\./);
  const boundary = ui.previousViewportTop;
  assert.ok(boundary > 100);
  const committed = ui.previousLines.slice(0, boundary);

  text += `\n\n[${reference}]: https://example.invalid/\n\nTail after the definition.`;
  assertNoReplay(render(), "a reflow of an old reference must not clear scrollback");
  assert.deepEqual(ui.previousLines.slice(0, boundary), committed);
  assert.match(transcript(), /recent link/, "the already-streamed tail remains intact");
  assert.match(transcript(), /Tail after the definition\./);
  verifyParagraphs();

  text += "\n\nLast streamed paragraph.";
  assertNoReplay(render(), "a new streamed paragraph still reaches the visible tail");
  assertNoReplay(render(false), "final Markdown and timing must not clear scrollback");
  assert.deepEqual(ui.previousLines.slice(0, boundary), committed);
  assert.match(transcript(), /Last streamed paragraph\./);
  assert.match(transcript(), /Total 2\.5s \(overhead 2\.5s\) · 400 tok generated/);
  verifyParagraphs();

  editor.setText("Next prompt");
  writes.length = 0;
  ui.renderNow();
  assertNoReplay(writes.join(""), "an idle footer or editor update must not replay the old answer");
  assert.match(transcript(), /Next prompt/);
  verifyParagraphs();

  terminal.columns = 90;
  assert.ok(render(false).includes("\x1b[3J"), "a real resize still reflows and redraws the transcript");
  assert.match(transcript(), /Opening earlier link\./);
  verifyParagraphs();
  assert.ok(render(false, true).includes("\x1b[3J"), "an explicit redraw remains available");
  verifyParagraphs();
});

test("delete and restore repaint archived Markdown after a streamed reference changed layout", { skip: !installed }, async t => {
  const { AssistantMessageComponent, Text, TuiMainScreen, markdownTheme } = await modules();
  const { InteractiveMode } = await load("pi-coding-agent/dist/modes/interactive/interactive-mode.js");
  const checkTransition = async (type, initiallyDeleted) => {
    const writes = [];
    const terminal = { columns: 72, rows: 12, write: data => writes.push(data), hideCursor() {}, showCursor() {} };
    const ui = new TuiMainScreen(terminal);
    const assistant = new AssistantMessageComponent(undefined, false, markdownTheme);
    ui.addChild(assistant);
    ui.addChild(new Text("Editor", 0, 0));
    const paragraphs = Array.from({ length: 30 }, (_, i) => `Archive paragraph ${i}.`).join("\n\n");
    const body = `See [the reference][ref].\n\n${paragraphs}`;
    const message = (content) => ({ role: "assistant", provider: "qwen-r9700", content: [{ type, [type]: content }] });
    assistant.updateContent(message(body), true);
    if (initiallyDeleted) assistant.setContextBlockDeleted(0, true);
    ui.renderNow();
    const final = message(`${body}\n\n[ref]: https://example.test\n\nFinal paragraph.`);
    assistant.updateContent(final, true);
    ui.renderNow();
    assistant.updateContent(final, false);
    ui.renderNow();
    assert.ok(ui.previousLines.some(row => stripVTControlCharacters(row).includes("[the reference][ref]")),
      "streaming kept the archived reference as it first appeared");

    const entry = { type: "message", id: "source", message: final };
    const mode = createTestMode(InteractiveMode, {
      runtimeHost: { session: { sessionManager: { getEntry: id => id === entry.id ? entry : undefined } } },
      chatContainer: ui, ui, isInitialized: true, footer: { invalidate() {} },
    });
    for (const deleted of [!initiallyDeleted, initiallyDeleted]) {
      writes.length = 0;
      await mode.handleEvent({ type: "entry_appended", entry: { type: "custom",
        customType: deleted ? "qwen-context-deleted-block-v1" : "qwen-context-restored-block-v1",
        data: { version: 1, entryId: entry.id, blockIndex: 0 },
      } });
      ui.renderNow();
      const painted = writes.join("");
      const rebuilt = new TuiMainScreen(terminal);
      const fresh = new AssistantMessageComponent(final, false, markdownTheme);
      fresh.setContextBlockDeleted(0, deleted);
      rebuilt.addChild(fresh);
      rebuilt.addChild(new Text("Editor", 0, 0));
      rebuilt.renderNow();
      const archiveRow = screen => screen.previousLines.find(row => stripVTControlCharacters(row).includes("Archive paragraph 0."));
      assert.equal(archiveRow(ui), archiveRow(rebuilt), `${type} archive row after ${deleted ? "deletion" : "restoration"}`);
      assert.ok(painted.includes(archiveRow(rebuilt)), "writes the corrected archived row to the terminal");
      assert.deepEqual(ui.previousLines, rebuilt.previousLines);
    }
  };
  await t.test("restore marked reasoning", () => checkTransition("thinking", true));
  await t.test("delete normal answer", () => checkTransition("text", false));
});

test("tool transitions and late timing receipts keep archived terminal rows", { skip: !installed }, async () => {
  const { AssistantMessageComponent, Text, TuiMainScreen, markdownTheme } = await modules();
  const fixture = () => {
    const writes = [];
    const terminal = { columns: 76, rows: 20, write: (data) => writes.push(data), hideCursor() {}, showCursor() {} };
    const ui = new TuiMainScreen(terminal);
    const assistant = new AssistantMessageComponent(undefined, false, markdownTheme);
    ui.addChild(assistant);
    ui.addChild(new Text("Editor", 0, 0));
    const render = (content, qwenResponseMetrics, streaming = true) => {
      writes.length = 0;
      assistant.updateContent({ role: "assistant", provider: "qwen-r9700", content, qwenResponseMetrics }, streaming);
      ui.renderNow();
      return writes.join("");
    };
    return { ui, render };
  };
  const markers = (name) => Array.from({ length: 100 }, (_, index) => `${name}-${100 + index}`);
  const thinking = markers("Reasoning-row");
  const answer = markers("Answer-row");
  const reasoning = { type: "thinking", thinking: thinking.join("\n\n") };
  const text = { type: "text", text: answer.join("\n\n") };
  const call = { type: "toolCall", id: "fixture-read", name: "read", arguments: { path: "fixture" } };
  for (const block of [reasoning, text]) {
    const { ui, render } = fixture();
    render([block]);
    assert.ok(ui.previousViewportTop > 100);
    const archive = ui.previousLines.slice(0, ui.previousViewportTop);
    assert.ok(archive.some(line => line.includes("\x1b]133;A\x07")));
    const bytes = render([block, call]);
    assert.ok(!bytes.includes("\x1b[3J"), "converting streamed text to commentary must not clear scrollback");
    assert.deepEqual(ui.previousLines.slice(0, archive.length), archive);
  }

  const { ui, render } = fixture();
  render([reasoning, text]);
  const top = ui.previousViewportTop;
  const archive = ui.previousLines.slice(0, top);
  const viewport = ui.previousLines.slice(top, top + 4);
  const metrics = { blocks: [{ index: 0, elapsedMs: 1270, tokens: 40, exact: true }] };
  assert.ok(!render([reasoning, text], metrics).includes("\x1b[3J"), "a late timing row above the viewport must preserve history");
  assert.deepEqual(ui.previousLines.slice(top, top + 4), viewport);
  for (const tail of ["First continuation.", "First continuation. Final sentence."]) {
    const bytes = render([reasoning, { ...text, text: `${text.text}\n\n${tail}` }], metrics);
    assert.ok(!bytes.includes("\x1b[3J"));
    assert.deepEqual(ui.previousLines.slice(0, top), archive);
    const transcript = stripVTControlCharacters(ui.previousLines.join("\n"));
    assert.deepEqual(transcript.match(/(?:Reasoning|Answer)-row-\d{3}/g), [...thinking, ...answer]);
    assert.ok(transcript.includes(tail));
  }
  const completed = { ...text, text: `${text.text}\n\nFirst continuation. Final sentence.` };
  assert.ok(!render([reasoning, completed], metrics, false).includes("\x1b[3J"), "the final frame keeps scrollback");
  assert.ok(!render([reasoning, completed], metrics, false).includes("\x1b[3J"), "an idle refresh keeps scrollback");
  const revised = { ...reasoning, thinking: reasoning.thinking.replace("Reasoning-row-100", "Explicit history edit") };
  assert.ok(render([revised, completed], metrics, false).includes("\x1b[3J"), "an idle history edit redraws archived content");
  assert.match(stripVTControlCharacters(ui.previousLines.join("\n")), /Explicit history edit/);
});

test("card completion preserves scrollback and late receipts stay inside their cards on stock terminals", { skip: !installed }, async () => {
  const { TuiMainScreen, Text, markdownTheme } = await modules();
  const { ToolExecutionComponent } = await load("pi-coding-agent/dist/modes/interactive/components/tool-execution.js");
  const { UserMessageComponent } = await load("pi-coding-agent/dist/modes/interactive/components/user-message.js");
  const writes = [];
  const terminal = { columns: 36, rows: 20, write: (data) => writes.push(data), hideCursor() {}, showCursor() {} };
  const ui = new TuiMainScreen(terminal);
  const user = new UserMessageComponent("Earlier prompt", markdownTheme);
  const body = Array.from({ length: 95 }, (_, index) => "const row" + index + " = '字';").join("\n");
  const args = { path: "fixture.ts", content: body };
  const card = new ToolExecutionComponent("write_file", "write", args, {}, undefined, ui, process.cwd());
  ui.addChild(user);
  ui.addChild(card);
  const paint = (redraw = false) => {
    writes.length = 0;
    ui.renderNow();
    assert.equal(writes.join("").includes("\x1b[3J"), redraw);
    return stripVTControlCharacters(writes.join(""));
  };
  paint();
  const top = ui.previousViewportTop;
  assert.ok(top > 50);
  const archived = ui.previousLines.slice(0, top);
  const update = card.updateDisplay;
  let rebuilds = 0;
  card.updateDisplay = function () { rebuilds++; return update.call(this); };
  card.updateArgs(args, true);
  assert.equal(rebuilds, 0);
  card.setArgsComplete();
  card.updateResult({ content: [], qwenToolElapsedMs: 321, isError: false });
  paint();
  assert.deepEqual(ui.previousLines.slice(0, top), archived);
  const chunks = card[renderChunks](36);
  assert.strictEqual(card[renderChunks](36)[0], chunks[0]);

  ui.addChild(new Text(Array.from({ length: 40 }, (_, i) => "Later row " + i).join("\n"), 0, 0));
  paint();
  card.setPrefilledTokens(42, 1, undefined, undefined, undefined, true);
  user.setQueryPrefill({ tokens: 1249, prefillMs: 742, overheadMs: 518, prefillScope: "prompt" });
  const corrected = paint(true);
  assert.match(corrected, /Tool Result 321ms · 42 tok/);
  assert.match(corrected, /518ms overhead/);
  const rows = ui.previousLines.map(row => stripVTControlCharacters(row));
  const receipt = rows.findIndex(row => row.trim() === "Tool Result 321ms · 42 tok");
  assert.equal(rows.filter(row => row.trimStart().startsWith("Tool Result ")).length, 1);
  assert.ok(receipt > rows.findIndex(row => row.includes("const row94")));
  assert.ok(receipt < rows.findIndex(row => row.startsWith("Later row 0")));
  assert.doesNotMatch(paint(), /518ms overhead|Tool Result 321ms · 42 tok/);
  assert.match(stripVTControlCharacters(user.render(106).join("\n")), /518ms overhead/);
});

test("incremental tool wrapping preserves styled Unicode, ANSI state and width changes", { skip: !installed }, async () => {
  const { visibleWidth, wrapTextWithAnsi } = await load("pi-tui/dist/utils.js");
  assert.equal(visibleWidth("\x1b[31mlong ASCII\tpart\x1b[0m"), 17);
  assert.equal(visibleWidth("\x1b]8;;https://example.invalid\x07abc\x1b]8;;\x07"), 3);
  assert.equal(visibleWidth("\x1b[1m漢e\u0301 👩🏽‍💻\x1b[0m"), 6);
  const state = {};
  const base = "\x1b[1;31mASCII text\n\x1b]8;;https://example.invalid\x07字e\u0301 👩🏽‍💻";
  for (const [input, width] of [[base, 7], [base + "\nwide 字字 and \x1b[0m resets", 7],
    [base + "\nreplacement", 7], [base, 15], [base.substring(0, 21), 15], ["", 15], [base, 15]]) {
    assert.deepEqual(wrapTextWithAnsi(input, width, state), wrapTextWithAnsi(input, width));
  }
  assert.ok(state.reusedRows > 0);
});

test("regular editor input reuses the transcript until a render can change it", { skip: !installed }, async () => {
  const { AssistantMessageComponent, Container, Text, TuiMainScreen, markdownTheme } = await modules();
  const { InteractiveMode } = await load("pi-coding-agent/dist/modes/interactive/interactive-mode.js");
  const { CustomEditor } = await load("pi-coding-agent/dist/modes/interactive/components/custom-editor.js");
  const { KeybindingsManager } = await load("pi-coding-agent/dist/core/keybindings.js");
  const { getEditorTheme, initTheme } = await load("pi-coding-agent/dist/modes/interactive/theme/theme.js");
  const { ToolExecutionComponent } = await load("pi-coding-agent/dist/modes/interactive/components/tool-execution.js");
  const writes = [];
  const terminal = { columns: 92, rows: 18, write: bytes => writes.push(bytes), hideCursor() {}, showCursor() {} };
  const ui = new TuiMainScreen(terminal);
  const editor = new CustomEditor(ui, getEditorTheme(), new KeybindingsManager());
  const document = new Container();
  const history = new Text(Array.from({ length: 120 }, (_, i) => `Saved transcript line ${i + 1}.`).join("\n"), 0, 0);
  const assistant = new AssistantMessageComponent(undefined, false, markdownTheme);
  const card = new ToolExecutionComponent("read", "fixture", { path: "example.txt" }, {}, undefined, ui, "/tmp");
  card.updateResult({ content: [{ type: "text", text: "Read receipt fixture" }], qwenToolElapsedMs: 250 });
  document.addChild(history);
  document.addChild(assistant);
  document.addChild(card);
  InteractiveMode.prototype.mountInteractiveTui.call({ documentContainer: document, defaultEditor: editor }, ui, [document, editor]);
  ui.setFocus(editor);

  let transcriptRenders = 0;
  const renderDocument = document[renderChunks].bind(document);
  document[renderChunks] = width => {
    transcriptRenders++;
    return renderDocument(width);
  };
  const plain = () => stripVTControlCharacters(ui.previousLines.join("\n"));
  const nextFrame = () => new Promise(resolve => setImmediate(resolve));
  const type = async (keys, expectedRenders) => {
    const before = transcriptRenders;
    writes.length = 0;
    for (const key of keys) ui.handleTerminalInput(key);
    await nextFrame();
    assert.equal(transcriptRenders - before, expectedRenders);
    assert.equal(ui.renderRequested, false, "clean editor input settles without scheduling a transcript redraw");
    return writes.join("");
  };

  ui.renderNow();
  const archive = ui.previousLines.slice(0, ui.previousViewportTop);
  const paint = await type(["a", "b", "\x1b[D", "\x7f", "c"], 0);
  assert.equal(editor.getText(), "cb");
  assert.match(plain(), /cb/);
  assert.doesNotMatch(paint, /\x1b\[3J|Saved transcript line/);
  assert.deepEqual(ui.previousLines.slice(0, archive.length), archive);

  const updateAssistant = text => assistant.updateContent({ role: "assistant", provider: "qwen-r9700",
    content: [{ type: "text", text }] }, true);
  updateAssistant("New streamed answer.");
  ui.requestRender();
  assert.match(await type(["d"], 1), /New streamed answer/);

  ui.handleTerminalInput("e");
  card.setPrefilledTokens(42);
  ui.requestRender();
  await type(["f"], 1);
  assert.match(plain(), /Tool Result 250ms · 42 tok/);

  const overlay = ui.showOverlay(new Text("Open fixture overlay", 0, 0), { width: 30 });
  ui.renderNow();
  assert.match(plain(), /Open fixture overlay/);
  overlay.hide();
  await type(["g"], 1);
  assert.doesNotMatch(plain(), /Open fixture overlay/);

  terminal.columns = 78;
  await type(["h"], 1);
  terminal.rows = 22;
  await type(["i"], 1);
  initTheme("light", false);
  ui.invalidate();
  await type(["j"], 1);
  assert.match(plain(), /Saved transcript line 1\./);
  assert.match(plain(), /Saved transcript line 120\./);

  editor.onSubmit = () => updateAssistant("Command submission changed the transcript.");
  assert.match(await type(["\r"], 1), /Command submission changed the transcript/);
});

test("differential painting advances over visible rows without sending their existing contents", { skip: !installed }, async () => {
  const { TuiMainScreen, Text } = await modules();
  const writes = [];
  const terminal = { columns: 44, rows: 12, write: data => writes.push(data), hideCursor() {}, showCursor() {} };
  const ui = new TuiMainScreen(terminal);
  const stable = ["An unchanged line", "A second unchanged line"];
  const text = new Text(["Initial header", ...stable, "Initial footer"].join("\n"), 0, 0);
  ui.addChild(text);
  ui.renderNow();
  writes.length = 0;
  text.setText(["New header", ...stable, "New footer"].join("\n"));
  ui.renderNow();
  const paint = writes.join("");
  assert.match(paint, /New header/);
  assert.match(paint, /New footer/);
  for (const line of stable) assert.ok(!paint.includes(line));
  assert.ok(paint.includes("\r\n".repeat(3)));
  assert.deepEqual(ui.previousLines.map(line => stripVTControlCharacters(line).trim()), ["New header", ...stable, "New footer"]);
});

test("an open Markdown block can change syntax without replaying or losing streamed text", { skip: !installed }, async () => {
  const { AssistantMessageComponent, TuiMainScreen, markdownTheme } = await modules();
  const writes = [];
  const terminal = { columns: 72, rows: 20, write: (data) => writes.push(data), hideCursor() {}, showCursor() {} };
  const ui = new TuiMainScreen(terminal);
  const assistant = new AssistantMessageComponent(undefined, false, markdownTheme);
  ui.addChild(assistant);

  const markers = Array.from({ length: 160 }, (_, i) => `Syntax-fixture-${100 + i}`);
  let text = markers.map((marker) => `${marker} belongs to the same paragraph.`).join("\n");
  const render = (streaming = true) => {
    writes.length = 0;
    assistant.updateContent({ role: "assistant", provider: "qwen-r9700", content: [{ type: "text", text }] }, streaming);
    ui.renderNow();
    const transcript = stripVTControlCharacters(ui.previousLines.join("\n")).replace(/\s+/g, " ");
    assert.deepEqual(transcript.match(/Syntax-fixture-\d{3}/g), markers);
    return { transcript, bytes: writes.join("") };
  };

  render();
  const prefix = ui.previousLines.slice(0, ui.previousViewportTop);
  assert.ok(prefix.length > 100);
  // This Setext underline can restyle the entire open paragraph, including
  // rows already in terminal scrollback, leaving no same-style anchor there.
  text += "\n---\n\nNew streamed continuation.";
  let frame = render();
  assert.ok(!frame.bytes.includes("\x1b[3J"));
  assert.ok(!frame.bytes.includes(markers[0]));
  assert.deepEqual(ui.previousLines.slice(0, prefix.length), prefix);
  assert.match(frame.transcript, /New streamed continuation\./);
  text += " This sentence was appended after the syntax change.";
  frame = render(false);
  assert.ok(!frame.bytes.includes("\x1b[3J"));
  assert.match(frame.transcript, /New streamed continuation\. This sentence was appended after the syntax change\./);
  assert.equal(assistant.lastMessage.content[0].text, text);
});

test("a streamed table stays a single rendered table when late cells grow past the viewport", { skip: !installed }, async () => {
  const { AssistantMessageComponent, Text, TuiMainScreen, markdownTheme } = await modules();
  const writes = [];
  const terminal = { columns: 76, rows: 20, write: (data) => writes.push(data), hideCursor() {}, showCursor() {} };
  const ui = new TuiMainScreen(terminal);
  const assistant = new AssistantMessageComponent(undefined, false, markdownTheme);
  ui.addChild(assistant);
  ui.addChild(new Text("Editor", 0, 0));

  const rows = Array.from({ length: 36 }, (_, index) => `| row-${100 + index} | Short archive excerpt. | chat |`);
  let text = "Archive matches\n\n| Date | Excerpt | Context |\n| :--- | :--- | :--- |\n" + rows.join("\n") + "\n";
  const render = (streaming = true) => {
    writes.length = 0;
    assistant.updateContent({ role: "assistant", provider: "qwen-r9700", content: [{ type: "text", text }] }, streaming);
    ui.renderNow();
    return ui.previousLines.map(stripVTControlCharacters);
  };
  const assertTable = (frame, last) => {
    assert.ok(frame.every(row => !row.trimStart().startsWith("|")), "no visible or archived row falls back to Markdown source");
    assert.equal(frame.filter(row => row.trimStart().startsWith("┌")).length, 1, "the table has one header");
    assert.equal(frame.filter(row => row.trimStart().startsWith("└")).length, 1, "the table has one bottom border");
    const renderedRows = frame.filter(row => /row-\d{3}/.test(row));
    assert.ok(renderedRows.every(row => row.trimStart().startsWith("│")), "every streamed row stays inside the table");
    assert.deepEqual(renderedRows.map(row => row.match(/row-\d{3}/)[0]),
      Array.from({ length: last - 99 }, (_, index) => `row-${100 + index}`));
  };

  assertTable(render(), 135);
  assert.ok(ui.previousViewportTop > 20, "the table header has scrolled into terminal history");
  const archived = ui.previousLines.slice(0, ui.previousViewportTop);
  const assertNoReplay = () => {
    const bytes = writes.join("");
    assert.ok(!bytes.includes("\x1b[3J"), "table growth must preserve terminal scrollback");
    assert.ok(!bytes.includes("row-100"), "table growth must leave archived rows in place");
    assert.deepEqual(ui.previousLines.slice(0, archived.length), archived);
  };
  // A later row grows the second and third columns after earlier rows have
  // already been written to the terminal. Keep the width fixed between frames.
  text += "| row-136 | A much longer excerpt gives the table a reason to reallocate column widths";
  assertTable(render(), 136);
  assertNoReplay();
  text += " and wrap the saved archive matches. | a longer context |\n";
  assertTable(render(), 136);
  assertNoReplay();
  text += "| row-137 | The next row follows the same table. | chat |\n\nThe table is complete.";
  assertTable(render(), 137);
  assertNoReplay();
  const completed = render(false);
  assertTable(completed, 137);
  assertNoReplay();
  assert.ok(completed.some(row => row.includes("The table is complete.")));

  terminal.columns = 110;
  const resized = render(false);
  assertTable(resized, 137);
  const header = (frame) => frame.find((row) => row.trimStart().startsWith("┌")).trim();
  assert.notEqual(header(resized), header(completed), "an explicit width change recalculates visible table geometry");
});

test("fullscreen retains its own scroll position through streamed appends and resize", { skip: !installed }, async () => {
  const { ScrollView, TuiAltScreen } = await modules();
  const terminal = { columns: 70, rows: 25, write() {} };
  const ui = new TuiAltScreen(terminal);
  const paragraphs = Array.from({ length: 200 }, (_, i) => `Synthetic fullscreen row ${i}`);
  const view = new ScrollView({ render: () => paragraphs, invalidate() {} }, { follow: "end", primary: true });
  ui.requestRender = () => {};
  ui.altScreenActive = true;
  ui.setLayoutRoot(view);
  ui.renderNow();
  ui.scrollBy(-120);
  const anchor = view.scrollTop;
  assert.equal(anchor, 55);
  assert.equal(ui.isFollowingOutput, false);
  for (let i = 0; i < 5; i++) {
    paragraphs.push(`Streamed row ${i}`);
    ui.renderNow();
    assert.equal(view.scrollTop, anchor);
  }
  terminal.rows = 30;
  ui.renderNow();
  assert.equal(view.scrollTop, anchor);
});

test("visible answer rows remain incremental with Pi's default Mermaid transformer and still match final rendering", { skip: !installed }, async () => {
  const { AssistantMessageComponent, markdownTheme, theme } = await modules();
  const { createMermaidMarkdownTransformer } = await load("pi-coding-agent/dist/modes/interactive/components/mermaid.js");
  let mode = "streaming";
  const mermaid = createMermaidMarkdownTransformer({ getMode: () => mode, theme });
  const custom = (text, context) => mermaid(text, context);
  const view = (transformers) => new AssistantMessageComponent(undefined, false, markdownTheme, "Thinking...", 1, transformers);
  const current = view([mermaid]), reference = view([custom]);
  const source = Array.from({ length: 270 }, (_, i) => line(i)).join("\n\n");
  let text = source;
  const snapshot = (text) => ({ role: "assistant", content: [{ type: "text", text }] });
  const frame = (streaming = true, width = 88) => {
    const message = snapshot(text);
    current.updateContent(message, streaming);
    reference.updateContent(message, streaming);
    const chunks = current[renderChunks](width);
    assert.deepEqual(chunks.flat(), reference[renderChunks](width).flat());
    return chunks;
  };
  const first = frame();
  text += "\n\nOne more paragraph.";
  assert.ok(frame().some((rows) => first.includes(rows) && rows.length >= 128));
  // Retain the original Mermaid transform for actual diagrams, unusual Markdown
  // and narrower terminal widths, including a switch out of streamed diagrams.
  text += "\n\nA list\n\n- initial\n- data\n\n~~~MeRmAiD\ngraph TD\n A-->B\n~~~";
  frame();
  frame(true, 18);
  text += "\n\nUse a [reference][x].\n\n[x]: https://example.com\n\n[x]: https://example.org";
  frame();
  mode = "final";
  frame();
  frame(false);
  text = "Replacement\r\n\r\n\tfirst. ";
  frame();

  const customView = view([(text, context) => context.isStreaming ? "custom preview" : "custom final"]);
  customView.updateContent(snapshot("Initial"), true);
  assert.match(stripVTControlCharacters(customView.render(80).join("")), /custom preview/);
  customView.updateContent(snapshot("Initial"), false);
  assert.match(stripVTControlCharacters(customView.render(80).join("")), /custom final/);
});

test("usage-only frames retain footer and exact prefill updates without rebuilding either tool card", { skip: !installed }, async () => {
  const { InteractiveMode } = await load("pi-coding-agent/dist/modes/interactive/interactive-mode.js");
  const names = ["first", "second"], seen = [], bodies = [], prefills = [], timings = [], previews = [], commits = [];
  let renders = 0;
  const mode = createTestMode(InteractiveMode);
  Object.assign(mode, { isInitialized: true, pendingTools: new Map(names.map((id) => [id, {
    toolName: "read_file",
    updateArgs: (args, committed) => {
      seen.push([id, args]);
      if (committed) commits.push(id);
    },
    setArgumentPreview: (text) => previews.push([id, text]),
    setCallTiming: (timing) => timings.push([id, timing]),
  }])), footer: { invalidate() {} }, ui: { requestRender() { renders++; } },
    streamingComponent: { updateContent: (msg) => bodies.push(msg) },
    applyToolPrefill: (msg) => prefills.push(msg),
  });
  const content = names.map((id) => ({ type: "toolCall", id, name: "read_file", arguments: { path: id } }));
  const timing = { id: names[0], elapsedMs: 700, tokens: 9 };
  const msg = { role: "assistant", provider: "qwen-r9700", content, qwenResponseMetrics: { toolCalls: [timing] } };
  const submit = (type, contentIndex) => mode.handleEvent({ type: "message_update", message: msg,
    assistantMessageEvent: { type, contentIndex, partial: msg } });
  await submit("usage_update");
  assert.equal(mode.streamingMessage, msg);
  assert.deepEqual(prefills, [msg]);
  assert.equal(renders, 1);
  assert.equal(bodies.length, 0);
  assert.deepEqual(seen, []);
  assert.deepEqual(timings, []);
  await submit("toolcall_delta", 1);
  await submit("toolcall_end", 0);
  assert.deepEqual(seen, [["second", content[1].arguments], ["first", content[0].arguments]]);
  assert.deepEqual(timings, [["first", timing]]);
  assert.equal(bodies.length, 0);
  msg.content.push({ type: "text", text: "continued" });
  await submit("text_delta", 2);
  assert.equal(bodies.length, 1);
  assert.equal(seen.length, 2);
  await mode.handleEvent({ type: "message_update", message: msg, assistantMessageEvent: {
    type: "usage_update", partial: msg, [Symbol.for("qwen-r9700:generated-block-tokens:v1")]: { text: 1 },
  } });
  assert.equal(bodies.length, 2, "a generated block count redraws the assistant immediately");
  assert.equal(seen.length, 2, "generated block counts do not rebuild tool cards");
  await mode.handleEvent({ type: "message_update", message: msg, assistantMessageEvent: {
    type: "usage_update", partial: msg,
    [Symbol.for("qwen-r9700:tool-argument-previews:v1")]: [
      { id: "second", name: "read_file", text: '{"path":"draft' },
      { id: "first", name: "wrong_tool", text: "ignored" },
      { id: "missing", name: "read_file", text: "ignored" },
    ],
  } });
  assert.deepEqual(previews, [["second", '{"path":"draft']]);
  assert.equal(seen.length, 2, "previews do not substitute the canonical argument object");
  assert.equal(bodies.length, 2, "previews do not rebuild the assistant body");
  await mode.handleEvent({ type: "message_update", message: msg, assistantMessageEvent: {
    type: "toolcall_delta", contentIndex: 1, partial: msg, delta: '"path":"complete"}',
  } });
  assert.deepEqual(commits, ["first", "second"], "real deltas clear previews on the exact affected card");
});

test("final tool events fill in a card whose provider buffered the arguments", { skip: !installed }, async () => {
  const { InteractiveMode } = await load("pi-coding-agent/dist/modes/interactive/interactive-mode.js");
  const { ToolExecutionComponent } = await prefillToolRenderer();
  const mode = createTestMode(InteractiveMode);
  const id = "buffered-write", path = "buffered.txt";
  const ui = { requestRender() {} };
  const card = new ToolExecutionComponent("write_file", id, { path }, {}, undefined, ui, process.cwd());
  const body = () => card.render(80).map(row => stripVTControlCharacters(row).trimEnd()).join("\n");
  Object.assign(mode, {
    isInitialized: true, ui, pendingTools: new Map([[id, card]]),
    applyToolPrefill() {}, maybeShowThinkingDropNotice() {}, maybeShowCacheMissNotice() {},
    streamingComponent: { updateContent() {} }, footer: { invalidate() {} },
  });
  assert.doesNotMatch(body(), /final first line/);
  const args = { path, content: "final first line\r\n\tfinal second line" };
  await mode.handleEvent({ type: "message_end", message: { role: "assistant", stopReason: "toolUse",
    content: [{ type: "toolCall", name: "write_file", id, arguments: args }] } });
  assert.match(body(), /final first line\n {4}final second line/);

  const executionArgs = { path, content: "executed first line\n\texecuted second line" };
  await mode.handleEvent({ type: "tool_execution_start", toolCallId: id, toolName: "write_file", args: executionArgs });
  assert.match(body(), /executed first line\n {4}executed second line/);
  assert.doesNotMatch(body(), /final first line/);
});
