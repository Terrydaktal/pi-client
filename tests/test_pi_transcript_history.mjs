import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";

const sdk = process.env.QWEN_TEST_PI_ROOT;
const load = path => import(pathToFileURL(join(sdk, path)));
const plain = rows => stripVTControlCharacters(rows.join("\n"));

test("regular reopen keeps full history by default and supports a recent view and paging", { skip: !sdk }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-transcript-history-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const previousLimit = process.env.PI_TRANSCRIPT_HISTORY_LIMITED;
  delete process.env.PI_TRANSCRIPT_HISTORY_LIMITED;
  t.after(() => {
    if (previousLimit === undefined) delete process.env.PI_TRANSCRIPT_HISTORY_LIMITED;
    else process.env.PI_TRANSCRIPT_HISTORY_LIMITED = previousLimit;
  });
  const [
    { SessionManager }, { InteractiveMode }, { TranscriptContainer }, { getMarkdownTheme, initTheme },
  ] = await Promise.all([
    load("pi-coding-agent/dist/core/session-manager.js"),
    load("pi-coding-agent/dist/modes/interactive/interactive-mode.js"),
    load("pi-coding-agent/dist/modes/interactive/transcript-layout.js"),
    load("pi-coding-agent/dist/modes/interactive/theme/theme.js"),
  ]);
  initTheme("dark", false);
  const author = SessionManager.create(root, root);
  let originalUser, originalResult, latestUser;
  const resultIds = [];
  const timestamp = 1796644800000;
  for (let i = 0; i < 10; i++) {
    const request = author.appendMessage({ role: "user", content: `Synthetic question ${i}`, timestamp });
    latestUser = request;
    author.appendMessage({ role: "assistant", stopReason: "toolUse", timestamp, content: [{
      type: "toolCall", name: "run_shell_command", id: `call-${i}`, arguments: { command: "# archive fixture\n".repeat(i === 4 ? 8500 : 3000) },
    }] });
    author.appendThinkingLevelChange("high");
    const result = author.appendMessage({ role: "toolResult", toolCallId: `call-${i}`, toolName: "run_shell_command",
      isError: false, qwenToolElapsedMs: 120, content: [{ type: "text", text: `Synthetic result ${i}` }], timestamp });
    resultIds.push(result);
    author.appendMessage({ role: "assistant", stopReason: "stop", timestamp, content: [{ type: "text", text: `Synthetic answer ${i}` }] });
    if (!i) { originalUser = request; originalResult = result; }
  }
  author.appendCustomEntry("qwen-query-prefill-v1", { version: 1, queries: [{
    entryId: originalUser, tokens: 9, prefillMs: 50, prefillScope: "prompt", overheadMs: 12,
  }] });
  author.appendCustomEntry("qwen-context-deleted-block-v1", { version: 1, entryId: originalUser, blockIndex: 0 });
  const path = author.getSessionFile();
  const before = await readFile(path);
  const manager = SessionManager.open(path);

  let activeOverlay, dismissed = false;
  const inputHistory = [];
  const ui = { mode: "regular", terminal: { rows: 24 }, requestRender() {},
    showOverlay(overlay) { activeOverlay = overlay; return { hide() { dismissed = true; } }; } };
  const mode = Object.assign(Object.create(InteractiveMode.prototype), {
    runtimeHost: { session: { settingsManager: { getNotices: () => ({ cacheMisses: false, cacheWarming: false, compactionCosts: false, reasoningDrops: false }),
      getImageWidthCells: () => 60, getShowImages: () => false }, sessionManager: manager, model: {},
    extensionRunner: { getEntryRenderer() {} } } },
    isInitialized: true, chatContainer: new TranscriptContainer(), pendingTools: new Map(), completedToolCards: new Map(),
    ui, outputPad: 1, footer: { invalidate() {} }, updateEditorBorderColor() {},
    getMarkdownThemeWithSettings: getMarkdownTheme, getMarkdownTransformers: () => [],
    getRegisteredToolDefinition: name => ({ name }), editor: { addToHistory: text => inputHistory.push(text) },
  });

  const entries = manager.buildContextEntries();
  const questions = Array.from({ length: 10 }, (_, i) => `Synthetic question ${i}`);
  mode.renderSessionEntries(entries, { updateFooter: true, populateHistory: true });
  assert.equal(mode.transcriptHistoryLimited, undefined);
  assert.ok(resultIds.every(id => mode.toolResultCards.has(manager.getEntry(id).message)));
  assert.deepEqual(inputHistory, questions);

  process.env.PI_TRANSCRIPT_HISTORY_LIMITED = "1";
  mode.chatContainer.clear();
  inputHistory.length = 0;
  mode.renderSessionEntries(entries, { updateFooter: true, populateHistory: true });
  const recent = plain(mode.chatContainer.render(106));
  assert.match(recent, /Earlier transcript · \/history/);
  assert.match(recent, /Synthetic answer 9/);
  assert.doesNotMatch(recent, /Synthetic question 0|archive fixture/);
  assert.deepEqual(inputHistory, questions);
  const liveCards = mode.toolResultCards;

  mode.openTranscriptHistory();
  activeOverlay.render(106);
  activeOverlay.handleInput("\x1b[H");
  assert.match(plain(activeOverlay.render(106)), /Synthetic question 0/);
  const firstPage = plain(activeOverlay.view.chatContainer.render(106));
  assert.match(firstPage, /Message · 9 tok prefilled in 50ms \(prompt\) · 12ms overhead/);
  assert.match(activeOverlay.view.chatContainer.render(106).join("\n"), /\x1b\[(?:48;5;52|48;2;71;22;26)m/);
  assert.ok(activeOverlay.view.toolResultCards.has(manager.getEntry(originalResult).message));

  const ranges = [];
  const results = [];
  while (true) {
    activeOverlay.offset = Infinity;
    activeOverlay.render(106);
    ranges.push([activeOverlay.start, activeOverlay.end]);
    results.push(...resultIds.filter(id => activeOverlay.view.toolResultCards.has(manager.getEntry(id).message)));
    if (activeOverlay.end === activeOverlay.entries.length) break;
    activeOverlay.handleInput("\x1b[6~");
    assert.ok(ranges.length < 20, "Page Down progresses across the saved transcript");
  }
  for (let i = 1; i < ranges.length; i++) assert.equal(ranges[i - 1][1], ranges[i][0]);
  assert.equal(ranges[0][0], 0);
  assert.deepEqual(results, resultIds);
  assert.match(plain(activeOverlay.render(72)), /Synthetic answer 9/);
  activeOverlay.handleInput("\x1b");
  assert.equal(dismissed, true);
  assert.equal(mode.toolResultCards, liveCards);
  assert.deepEqual(await readFile(path), before);

  manager.appendCompaction("Synthetic compaction checkpoint", latestUser, 5000);
  assert.ok(!manager.buildContextEntries().some(entry => entry.id === originalUser));
  mode.openTranscriptHistory();
  activeOverlay.render(106);
  activeOverlay.handleInput("\x1b[H");
  assert.match(plain(activeOverlay.render(106)), /Synthetic question 0/);
});
