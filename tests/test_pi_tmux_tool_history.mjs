import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";

const sdk = resolve(process.env.QWEN_TEST_PI_ROOT ??
  join(homedir(), ".local/share/qwen-r9700/pi/0.84.2/node_modules/@earendil-works"));
const load = (name) => import(pathToFileURL(join(sdk, name)));
const body = Array.from({ length: 65 }, (_, i) => `Row-${i} 字 a sentence long enough to wrap after the pane margin and show its Tail-${i}.`);
const prompt = "Fixture editor ready";
const completed = "Tool Result 321ms";
const editPath = "fixture.md";
const editCallComplete = "Tool Call 321ms";
const editText = (label) => [
  `# Heading ${label}`,
  `A \`code ${label}\` sample`,
  `- Item ${label}`,
  `[Link ${label}](https://example.test/)`,
  `**Bold ${label}**`,
  `> Quote ${label}`,
].join("\n");
const edits = Array.from({ length: 6 }, (_, i) => ({
  oldText: editText(`Old-${i}`),
  newText: editText(`New-${i}`),
}));
const videoTool = "youtube_video_info";
const videoCards = Array.from({ length: 10 }, (_, index) => ({
  args: { url: `https://video.example.test/watch?v=Video-${index}-${"fixture-".repeat(34)}Arg-End-${index}` },
  content: [{ type: "text", text: `Video title ${index}\nVideo result ${index}` }],
  elapsed: 210 + Math.floor(index / 2),
  tokens: 120 + index,
  prefill: 50 + index,
}));
const lateVideoCards = [0, 2, 4, 6, 7];

function videoFooter(index, updated = false) {
  const { elapsed, tokens, prefill } = videoCards[index];
  return `Tool Result ${elapsed}ms${updated ? ` · ${tokens} tok prefilled in ${prefill}ms (prompt)` : ""}`;
}

async function runEditPane(ui, history, theme, highlightCode, scenario) {
  const { ToolExecutionComponent } = await load("pi-coding-agent/dist/modes/interactive/components/tool-execution.js");
  const { loadAllHighlightLanguages } = await load("pi-coding-agent/dist/utils/syntax-highlight.js");
  await loadAllHighlightLanguages();
  const pending = theme.getBgAnsi("toolPendingBg");
  const isError = scenario === "edit-immutable-args";
  const outcome = theme.getBgAnsi(isError ? "toolErrorBg" : "toolSuccessBg");
  const fallback = theme.getFgAnsi("mdCodeBlock");
  const markdown = Object.fromEntries(edits.flatMap(({ oldText, newText }) => [oldText, newText])
    .flatMap((value) => highlightCode(value, "markdown").map((line) => [stripVTControlCharacters(line), line])));
  const finishedHeading = `${theme.fg("toolTitle", "edit_file")} ${theme.fg("accent", editPath)}`;
  await writeFile("palette.json", JSON.stringify({ pending, fallback, markdown, finishedHeading, outcome }));

  const args = {};
  const card = new ToolExecutionComponent("edit_file", "fixture", args, {}, undefined, ui, process.cwd());
  history.addChild(card);
  const continued = new Promise((finish) => process.once("SIGUSR2", finish));
  ui.start();
  const streamedEdits = JSON.stringify(edits);
  const split = JSON.stringify(edits.slice(0, 3)).length - 1;
  card.appendArgumentPreview("edits", streamedEdits.slice(0, split), true);
  ui.renderNow();
  card.appendArgumentPreview("edits", streamedEdits.slice(split), false);
  ui.renderNow();
  await continued;

  const resultReady = new Promise((finish) => process.once("SIGUSR2", finish));
  const finalArgs = scenario === "edit-mutable-args" ? args : {};
  Object.assign(finalArgs, { edits, path: editPath });
  card.updateArgs(finalArgs, true, true);
  card.setArgsComplete();
  card.setCallTiming({ elapsedMs: 321 });
  ui.renderNow();
  await resultReady;

  card.updateResult({
    content: [{ type: "text", text: "Fixture edit result" }],
    details: isError ? undefined : { diff: "-1 old fixture line\n+1 new fixture line" },
    isError,
    qwenToolElapsedMs: 321,
  });
  ui.renderNow();
}

async function runVideoPane(ui, history, scenario) {
  const { ToolExecutionComponent } = await load("pi-coding-agent/dist/modes/interactive/components/tool-execution.js");
  const continued = new Promise((finish) => process.once("SIGUSR2", finish));
  const insert = scenario === "late-video-timing-insert";
  ui.start();
  const cards = videoCards.map(({ args, content, elapsed }, index) => {
    const card = new ToolExecutionComponent(videoTool, `video-${index}`, args, {}, undefined, ui, process.cwd());
    history.addChild(card);
    card.setArgsComplete();
    card.updateResult({ content, isError: false, qwenToolElapsedMs: insert && index === 0 ? undefined : elapsed });
    ui.renderNow();
    return card;
  });
  await continued;
  if (insert) {
    const { content, elapsed, tokens, prefill } = videoCards[0];
    cards[0].setPrefilledTokens(tokens, 1, undefined, prefill, "prompt");
    cards[0].updateResult({ content, isError: false, qwenToolElapsedMs: elapsed });
    ui.renderNow();
    return;
  }
  for (const index of lateVideoCards) cards[index].setPrefilledTokens(videoCards[index].tokens);
  ui.renderNow();
  for (const index of lateVideoCards) {
    const { tokens, prefill } = videoCards[index];
    cards[index].setPrefilledTokens(tokens, 1, undefined, prefill, "prompt");
  }
  ui.renderNow();
}

async function runPane(scenario) {
  const isError = scenario === "failure";
  const streamed = scenario === "streamed-success";
  const { TranscriptContainer } = await load("pi-coding-agent/dist/modes/interactive/transcript-layout.js");
  const { ProcessTerminal, Text, TuiMainScreen, getCapabilities, setCapabilities } = await load("pi-tui/dist/index.js");
  const { InteractiveMode } = await load("pi-coding-agent/dist/modes/interactive/interactive-mode.js");
  const { initTheme, theme, highlightCode } = await load("pi-coding-agent/dist/modes/interactive/theme/theme.js");
  const { createWriteToolDefinition } = await load("pi-coding-agent/dist/core/tools/write.js");
  setCapabilities({ ...getCapabilities(), trueColor: true });
  initTheme("dark", false);

  const terminal = new ProcessTerminal();
  const ui = new TuiMainScreen(terminal);
  const history = new TranscriptContainer();
  history.addChild(new Text(Array.from({ length: 27 }, (_, i) => `Earlier transcript row ${i}`).join("\n"), 0, 0,
    (text) => theme.bg("userMessageBg", text)));
  ui.addChild(history);
  ui.addChild(new Text(prompt, 0, 0, (text) => theme.bg("userMessageBg", text)));
  if (scenario.startsWith("edit-")) return runEditPane(ui, history, theme, highlightCode, scenario);
  if (scenario.startsWith("late-video-timing")) return runVideoPane(ui, history, scenario);
  const definition = createWriteToolDefinition(process.cwd());
  const mode = Object.assign(Object.create(InteractiveMode.prototype), {
    isInitialized: true,
    footer: { invalidate() {} },
    programStatus: { handleEvent() {} },
    pendingTools: new Map(),
    completedToolCards: new Map(),
    runtimeHost: { session: {
      settingsManager: { getShowImages: () => false, getImageWidthCells: () => 60 },
      sessionManager: { getCwd: () => process.cwd() },
    } },
    getRegisteredToolDefinition: () => definition,
    maybeShowInstallChangeWarning() {},
    chatContainer: history,
    toolOutputExpanded: true,
    ui,
  });
  const args = streamed
    ? { path: "fixture.py", content: ['text = """', ...body, '"""'].join("\n") }
    : { path: "fixture.txt", content: body.join("\n") };
  if (isError) await mkdir(args.path);
  const signal = new Promise((finish) => process.once("SIGUSR2", finish));
  await writeFile("palette.json", JSON.stringify({
    pending: theme.getBgAnsi("toolPendingBg"),
    finished: theme.getBgAnsi(isError ? "toolErrorBg" : "toolSuccessBg"),
  }));
  ui.start();
  const start = { type: "tool_execution_start", toolName: "write_file", toolCallId: "fixture", args };
  if (streamed) {
    const { ToolExecutionComponent } = await load("pi-coding-agent/dist/modes/interactive/components/tool-execution.js");
    const card = new ToolExecutionComponent("write_file", "fixture", args, {}, definition, ui, process.cwd());
    card.setExpanded(true);
    history.addChild(card);
    mode.pendingTools.set("fixture", card);
  } else {
    await mode.handleEvent(start);
  }
  ui.renderNow();
  await signal;
  if (streamed) await mode.handleEvent(start);
  let result;
  if (isError) {
    await assert.rejects(definition.execute("fixture", args), { code: "EISDIR" });
    result = { content: [{ type: "text", text: "Cannot write the fixture directory as a file." }] };
  } else {
    result = await definition.execute("fixture", args);
  }
  await mode.handleEvent({
    type: "tool_execution_end", toolCallId: "fixture", isError,
    result: { ...result, qwenToolElapsedMs: 321 },
  });
  ui.renderNow();
}

// capture-pane -e carries the previous row's SGR across newlines. Track the
// color per character, including colored spaces at the ends of physical rows.
function colors(output, channel = "background") {
  const background = channel === "background";
  const extended = background ? 48 : 38;
  const reset = background ? 49 : 39;
  const first = background ? 40 : 30;
  const bright = background ? 100 : 90;
  let current;
  return output.replace(/\n$/, "").split("\n").map((row) => {
    const cells = [];
    for (const [chunk, sgr] of row.matchAll(/\x1b\[([\d;]*)m|[^\x1b]+/g)) {
      if (sgr === undefined) {
        for (const char of chunk) cells.push(current);
        continue;
      }
      const params = sgr.split(";").map(Number);
      for (let i = 0; i < params.length; i++) {
        const code = params[i];
        if (code === 0 || code === reset) current = undefined;
        if ((code >= first && code <= first + 7) || (code >= bright && code <= bright + 7)) current = String(code);
        if (code === 38 || code === 48) {
          const size = params[i + 1] === 2 ? 5 : 3;
          if (code === extended) current = params.slice(i, i + size).join(";");
          i += size - 1;
        }
      }
    }
    return cells;
  });
}

async function waitForCapture(capture, marker, check = () => {}) {
  const end = performance.now() + 3000;
  let output;
  do {
    output = capture();
    if (stripVTControlCharacters(output).includes(marker)) {
      try {
        check(output);
        return output;
      } catch (error) {
        if (error.code !== "ERR_ASSERTION") throw error;
      }
    }
    await delay(20);
  } while (performance.now() < end);
  const plain = stripVTControlCharacters(output);
  if (plain.includes(marker)) check(output);
  assert.fail(`Pane did not reach ${marker}. Last rows:\n${plain.split("\n").slice(-25).join("\n")}`);
}

if (process.argv[2] === "--fixture-pane") {
  await runPane(process.argv[3]);
} else {
  const tmuxPath = process.env.QWEN_TEST_TMUX ? resolve(process.env.QWEN_TEST_TMUX) : "tmux";
  test("long tool calls repaint above the viewport in tmux copy mode", { timeout: 25000 }, async (t) => {
    if (!existsSync(join(sdk, "pi-tui/dist/index.js"))) return t.skip("patched Pi SDK is unavailable");
    const version = spawnSync(tmuxPath, ["-V"], { encoding: "utf8" });
    if (version.error?.code === "ENOENT" && !process.env.QWEN_TEST_TMUX) return t.skip("tmux is unavailable");
    assert.equal(version.status, 0, version.error?.message ?? version.stderr);

    const directory = await mkdtemp(join(tmpdir(), "pi-tmux-card-"));
    const config = join(directory, "tmux.conf");
    const socket = join(directory, "sock");
    const env = { PATH: process.env.PATH, HOME: directory, LC_ALL: "C.UTF-8", QWEN_TEST_PI_ROOT: sdk,
      PI_OFFLINE: "1", COLORTERM: "truecolor" };
    if (process.env.QWEN_TEST_TMUX) {
      const bin = join(directory, "bin");
      await mkdir(bin);
      await symlink(tmuxPath, join(bin, "tmux"));
      env.PATH = `${bin}${delimiter}${process.env.PATH}`;
    }
    await writeFile(config, "set -g status off\nset -g default-terminal tmux-256color\nset -g default-shell /bin/sh\nset -g remain-on-exit on\n");
    const base = ["-u", "-S", socket, "-f", config];
    const tmux = (...args) => execFileSync(tmuxPath, [...base, ...args], { env, encoding: "utf8", timeout: 3000 });
    t.after(async () => {
      spawnSync(tmuxPath, [...base, "kill-server"], { env, timeout: 3000 });
      await rm(directory, { recursive: true, force: true });
    });
    tmux("new-session", "-d", "-s", "control");
    if (!/^repaint-pane-history /m.test(tmux("list-commands"))) {
      assert.ok(!process.env.QWEN_TEST_TMUX, "QWEN_TEST_TMUX lacks repaint-pane-history");
      return t.skip("tmux lacks repaint-pane-history");
    }

    async function startPane(scenario) {
      const work = join(directory, scenario);
      await mkdir(work);
      const pane = tmux("new-session", "-d", "-P", "-F", "#{pane_id}", "-s", scenario, "-x", "64", "-y", "12", "-c", work,
        process.execPath, fileURLToPath(import.meta.url), "--fixture-pane", scenario).trim();
      const capture = () => tmux("capture-pane", "-p", "-e", "-N", "-S", "-", "-t", pane);
      const display = (format) => tmux("display-message", "-p", "-t", pane, format).trimEnd();
      const release = () => process.kill(Number(display("#{pane_pid}")), "SIGUSR2");
      return { pane, work, capture, display, release };
    }

    function selectCopyMode(pane, display, content) {
      tmux("copy-mode", "-t", pane);
      const copyKey = (...args) => tmux("send-keys", "-t", pane, "-X", ...args);
      for (let i = 0; i < 3; i++) copyKey("page-up");
      copyKey("top-line");
      copyKey("cursor-down");
      for (let i = 0; i < 7 && !content.test(display("#{copy_cursor_line}")); i++) copyKey("cursor-down");
      copyKey("cursor-right");
      copyKey("cursor-right");
      copyKey("begin-selection");
      copyKey("cursor-right");
      const copyPosition = () => display("#{copy_cursor_x}|#{copy_cursor_y}|#{selection_start_x}|#{selection_start_y}|#{selection_end_x}|#{selection_end_y}|#{copy_cursor_line}");
      assert.equal(display("#{pane_in_mode}|#{selection_present}"), "1|1");
      assert.match(display("#{copy_cursor_line}"), content);
      // -M reads the copy-mode backing grid. Select the rows in the scrolled viewport.
      const copyView = () => {
        const offset = Number(display("#{scroll_position}"));
        assert.ok(offset >= 12);
        return tmux("capture-pane", "-p", "-e", "-M", "-S", String(-offset), "-E", String(11 - offset), "-t", pane);
      };
      return { copyPosition, copyView };
    }

    await t.test("late timings stay within each archived video result", async () => {
      const { pane, capture, display, release } = await startPane("late-video-timing");
      const before = await waitForCapture(capture, prompt, (frame) => {
        assert.equal(stripVTControlCharacters(frame).match(/Tool Result \d+ms/g)?.length, videoCards.length);
      });
      const beforeRows = stripVTControlCharacters(before).split("\n");
      const headings = beforeRows.flatMap((row, index) => row.trim() === videoTool ? [index] : []);
      const bodies = videoCards.map((_, index) => beforeRows.findIndex((row) => row.trim() === `Video result ${index}`));
      const historyTop = Number(display("#{history_size}"));
      assert.equal(headings.length, videoCards.length);
      assert.ok(headings.at(-1) < historyTop && historyTop < bodies.at(-1),
        `the last card must straddle the archive boundary (title ${headings.at(-1)}, boundary ${historyTop}, result ${bodies.at(-1)})`);
      assert.match(beforeRows[historyTop], /fixture-|Arg-End-/, "the viewport must start inside the next tool's arguments");

      const initialFooters = bodies.map((row, index) => {
        const footer = row + 2;
        assert.equal(beforeRows[footer].trim(), videoFooter(index), `result ${index} must have its own footer`);
        return footer;
      });
      assert.ok(lateVideoCards.every((index) => initialFooters[index] > bodies[index] && initialFooters[index] < historyTop),
        "each late timing needs a completed result already in history");
      const { copyPosition, copyView } = selectCopyMode(pane, display, /Video (?:title|result) \d/);
      const reading = copyPosition();
      const offset = display("#{scroll_position}");
      const readingBefore = stripVTControlCharacters(copyView());
      const originalBackground = colors(before);
      const originalForeground = colors(before, "foreground");
      const lateFooterRows = new Map(lateVideoCards.map((index) => [initialFooters[index], index]));
      const readingTop = historyTop - Number(offset);
      const visibleFooters = [...lateFooterRows].filter(([row]) => row >= readingTop && row < readingTop + 12);
      assert.ok(visibleFooters.length, `copy mode at row ${readingTop} must show an archived footer before it is updated`);
      for (const [row, index] of visibleFooters) {
        assert.equal(readingBefore.split("\n")[row - readingTop].trim(), videoFooter(index));
      }

      release();
      await waitForCapture(capture, "tok prefilled", (frame) => {
        const rows = stripVTControlCharacters(frame).split("\n");
        const background = colors(frame);
        const foreground = colors(frame, "foreground");
        for (const [row, index] of lateFooterRows) {
          assert.equal(rows[row]?.trim(), videoFooter(index, true), `archived result ${index} must show its updated timing in place`);
          assert.equal(background[row][0], originalBackground[bodies[index]][0], `result ${index} panel background`);
          assert.deepEqual(background[row], originalBackground[row], `result ${index} footer background`);
          const first = rows[row].indexOf("Tool Result");
          assert.ok(foreground[row].slice(first, first + videoFooter(index, true).length)
            .every((color) => color === originalForeground[row][first]), `result ${index} footer foreground`);
        }
        assert.equal(rows.filter((row) => row.includes("Tool Result")).length, videoCards.length,
          "there must be one timing footer per card and no detached timings");
        assert.equal(rows.length, beforeRows.length);
        for (const [row, text] of beforeRows.entries()) {
          if (lateFooterRows.has(row)) continue;
          assert.equal(rows[row], text, `transcript text changed at row ${row}`);
          assert.deepEqual(background[row], originalBackground[row], `background changed at row ${row}`);
          assert.deepEqual(foreground[row], originalForeground[row], `foreground changed at row ${row}`);
        }
      });
      assert.equal(copyPosition(), reading, "copy-mode cursor and selection must stay on the same text");
      assert.equal(display("#{scroll_position}"), offset, "copy-mode scroll offset changed");
      let readingAfter = stripVTControlCharacters(copyView());
      for (const [row, index] of visibleFooters) {
        assert.equal(readingAfter.split("\n")[row - readingTop].trim(), videoFooter(index, true),
          `the open copy view must show result ${index}'s updated footer`);
      }
      for (const index of lateVideoCards) readingAfter = readingAfter.replace(videoFooter(index, true), videoFooter(index));
      assert.equal(readingAfter, readingBefore, "copy mode must keep its reading position");
    });

    await t.test("the first timing footer appears inside a completed archived result", async () => {
      const { capture, display, release } = await startPane("late-video-timing-insert");
      const before = await waitForCapture(capture, prompt, (frame) => {
        assert.equal(stripVTControlCharacters(frame).match(/Tool Result \d+ms/g)?.length, videoCards.length - 1);
      });
      const beforeRows = stripVTControlCharacters(before).split("\n");
      const body = beforeRows.findIndex((row) => row.trim() === "Video result 0");
      const nextTitle = beforeRows.findIndex((row, index) => index > body && row.trim() === videoTool);
      assert.ok(body >= 0 && body < nextTitle && nextTitle < Number(display("#{history_size}")),
        "the untimed result must have already scrolled into history");
      assert.ok(beforeRows.slice(body + 1, nextTitle).every((row) => !row.trim()), "the result starts without a footer");
      const resultBackground = colors(before)[body][0];
      assert.ok(resultBackground, "the original result must have a panel background");

      release();
      await waitForCapture(capture, videoFooter(0, true), (frame) => {
        const rows = stripVTControlCharacters(frame).split("\n");
        const background = colors(frame);
        assert.equal(rows[body + 2]?.trim(), videoFooter(0, true), "the new footer must appear below the original result");
        assert.ok(background[body + 2].every((cell) => cell === resultBackground), "the footer must use its result background");
        assert.deepEqual(rows.toSpliced(body + 1, 2), beforeRows, "no result, call or transcript rows should move except for footer insertion");
        assert.deepEqual(background.toSpliced(body + 1, 2), colors(before));
        assert.deepEqual(colors(frame, "foreground").toSpliced(body + 1, 2), colors(before, "foreground"));
      });
    });

    for (const scenario of ["success", "failure", "streamed-success"]) {
      await t.test(scenario, async () => {
        const { pane, work, capture, display, release } = await startPane(scenario);
        const before = await waitForCapture(capture, prompt);
        const { pending, finished } = JSON.parse(await readFile(join(work, "palette.json"), "utf8"));
        const pendingBg = pending.slice(2, -1);
        const finishedBg = finished.slice(2, -1);
        assert.notEqual(pendingBg, finishedBg);
        const oldColors = colors(before);
        const pendingRows = oldColors.flatMap((row, index) => row.includes(pendingBg) ? [index] : []);
        const historyTop = Number(display("#{history_size}"));
        const start = pendingRows[0];
        assert.ok(start >= 27 && pendingRows.length >= body.length, "the card must have a long pending region after the transcript");
        assert.ok(start < historyTop && pendingRows.at(-1) >= historyTop, "the pending card must span history and the live viewport");
        const beforeRows = before.split("\n");
        const heading = beforeRows.findIndex((row) => /fixture\.(txt|py)/.test(row));
        const editorRow = beforeRows.findIndex((row) => row.includes(prompt));
        assert.ok(pendingRows.includes(heading) && heading < historyTop, "the heading must already be in tmux history");
        const preview = stripVTControlCharacters(before);
        assert.equal(preview.match(/\bRow-\d+\b/g)?.length, body.length);
        assert.equal(preview.match(/\bTail-\d+\b/g)?.length, body.length);

        const { copyPosition, copyView } = selectCopyMode(pane, display, /(?:Row|Tail)-\d+/);
        const reading = copyPosition();
        const readingBefore = stripVTControlCharacters(copyView());

        release();
        const after = await waitForCapture(capture, completed, (frame) => {
          assert.equal(colors(frame)[start]?.[0], finishedBg, `first archived card row ${start} still has the wrong color`);
        });
        assert.equal(display("#{pane_width}x#{pane_height}"), "64x12");
        assert.equal(copyPosition(), reading, "copy-mode cursor and selection must stay on the same text");
        assert.equal(stripVTControlCharacters(copyView()), readingBefore, "copy mode must keep its reading position");

        const afterRows = after.split("\n");
        assert.deepEqual(afterRows.slice(0, start), beforeRows.slice(0, start), "earlier transcript cells must stay unchanged");
        const newColors = colors(after);
        assert.deepEqual(newColors[afterRows.findIndex((row) => row.includes(prompt))], oldColors[editorRow],
          "the editor colors must stay unchanged");
        const resultBg = newColors[afterRows.findIndex((row) => row.includes(completed))][0];
        // The result panel takes over the call's trailing blank padding row
        // with a darker shade of the same outcome color.
        assert.ok(resultBg && resultBg !== pendingBg, "the result panel must show an outcome color");
        for (const row of pendingRows) {
          const oldText = stripVTControlCharacters(beforeRows[row]).trimEnd();
          const newText = stripVTControlCharacters(afterRows[row]).trimEnd();
          if (row === heading) assert.match(newText, /fixture\.(txt|py)/);
          else assert.equal(newText, oldText, `preview text moved at row ${row}`);
          for (const [index, bg] of oldColors[row].entries()) {
            if (bg === pendingBg) assert.equal(newColors[row][index], row === pendingRows.at(-1) ? resultBg : finishedBg,
              `pending color at row ${row}, character ${index} (${oldText})`);
          }
        }
        assert.ok(colors(copyView()).some((row) => row.includes(finishedBg)), "the open copy view must display the new color");
        if (scenario === "streamed-success") {
          const previewRows = preview.split("\n");
          const earlyLine = previewRows.findIndex((row) => row.includes("Row-2 "));
          const lateLine = previewRows.findIndex((row) => row.includes("Row-56 "));
          assert.ok(lateLine > earlyLine && lateLine < historyTop, "both syntax samples must be in history before completion");
          const foreground = (frame, line) => colors(frame, "foreground")[line][previewRows[line].indexOf("Row-")];
          const stringColor = foreground(before, earlyLine);
          assert.ok(stringColor, "the streaming prefix must highlight the multiline string");
          assert.notEqual(foreground(before, lateLine), stringColor, "the streamed suffix must lack the string context");
          assert.equal(foreground(after, lateLine), stringColor, "completion must refresh syntax highlighting in history");
        }
      });
    }
    for (const scenario of ["edit-mutable-args", "edit-immutable-args"]) {
      await t.test(scenario, async () => {
        const { pane, work, capture, display, release } = await startPane(scenario);
        const before = await waitForCapture(capture, prompt, (frame) => {
          assert.match(stripVTControlCharacters(frame), /> Quote New-5/);
        });
        const { pending, fallback, markdown, finishedHeading, outcome } =
          JSON.parse(await readFile(join(work, "palette.json"), "utf8"));
        const pendingBg = colors(`${pending} `)[0][0];
        const outcomeBg = colors(`${outcome} `)[0][0];
        const fallbackFg = colors(`${fallback} `, "foreground")[0][0];
        assert.ok(pendingBg && fallbackFg, "the fixture requires distinct background and fallback foreground styles");
        const beforeRows = stripVTControlCharacters(before).split("\n");
        const heading = beforeRows.findIndex((row) => row.trim() === "edit_file");
        const historyTop = Number(display("#{history_size}"));
        assert.ok(heading >= 27 && heading < historyTop, "the pathless heading must be in tmux history");
        const beforeForeground = colors(before, "foreground");
        const beforeBackground = colors(before);
        const archivedCode = new Map();
        for (let row = heading; row < historyTop; row++) {
          assert.ok(beforeBackground[row].length && beforeBackground[row].every((cell) => cell === pendingBg),
            `grey background on archived row ${row}`);
          const text = beforeRows[row].trim();
          if (!Object.hasOwn(markdown, text)) continue;
          const start = beforeRows[row].indexOf(text);
          assert.deepEqual(beforeForeground[row].slice(start, start + text.length), Array(text.length).fill(fallbackFg), text);
          archivedCode.set(row, colors(markdown[text], "foreground")[0]);
        }
        assert.ok(archivedCode.size > 50 && archivedCode.size < Object.keys(markdown).length,
          "Markdown content must span tmux history and the viewport");

        const { copyPosition, copyView } = selectCopyMode(pane, display, /(?:Old|New)-\d/);
        const reading = copyPosition();
        const readingBefore = stripVTControlCharacters(copyView());
        release();
        await waitForCapture(capture, editCallComplete, (frame) => {
          const foreground = colors(frame, "foreground");
          const background = colors(frame);
          const rows = stripVTControlCharacters(frame).split("\n");
          assert.equal(rows[heading].trim(), stripVTControlCharacters(finishedHeading), "the archived heading must show the final path");
          const headingStart = rows[heading].indexOf("edit_file");
          const headingColors = colors(finishedHeading, "foreground")[0];
          assert.deepEqual(foreground[heading].slice(headingStart, headingStart + headingColors.length), headingColors);
          assert.deepEqual(rows.slice(0, heading), beforeRows.slice(0, heading));
          for (let row = heading; row < historyTop; row++) {
            assert.deepEqual(background[row], beforeBackground[row], `grey background changed at row ${row}`);
            if (row === heading) continue;
            assert.equal(rows[row], beforeRows[row], `edit content moved at row ${row}`);
            const canonical = archivedCode.get(row);
            if (!canonical) {
              assert.deepEqual(foreground[row], beforeForeground[row], `label or separator changed at row ${row}`);
              continue;
            }
            const start = beforeRows[row].search(/\S/);
            assert.deepEqual(foreground[row].slice(start, start + canonical.length), canonical, beforeRows[row].trim());
          }
        });
        assert.equal(copyPosition(), reading, "copy-mode scrolling, cursor and selection changed");
        const view = copyView();
        assert.equal(stripVTControlCharacters(view), readingBefore, "copy mode must keep its reading position");
        const copyRows = readingBefore.split("\n");
        const copyForeground = colors(view, "foreground");
        assert.ok(copyRows.some((row, i) => {
          const canonical = markdown[row.trim()];
          if (canonical === undefined) return false;
          const expected = colors(canonical, "foreground")[0];
          const start = row.search(/\S/);
          return expected.some((cell) => cell !== fallbackFg) && expected.every((cell, j) => copyForeground[i][start + j] === cell);
        }), "the open copy view must display the Markdown colours");

        release();
        await waitForCapture(capture, completed, (frame) => {
          const rows = stripVTControlCharacters(frame).split("\n");
          const background = colors(frame);
          assert.deepEqual(rows.slice(0, heading), beforeRows.slice(0, heading));
          for (let row = heading; row < historyTop; row++) {
            assert.equal(background[row].length, 64, `repainted edit row ${row} lost its padding`);
            assert.ok(background[row].every((cell) => cell === outcomeBg), `edit row ${row} kept the pending colour`);
          }
          const callRow = rows.findIndex((row) => row.includes(editCallComplete));
          assert.ok(background[callRow].every((cell) => cell === outcomeBg), "the visible call must also show its outcome");
          const receiptRow = rows.findIndex((row) => row.includes(completed));
          const resultBg = background[receiptRow][0];
          assert.ok(resultBg && resultBg !== pendingBg && resultBg !== outcomeBg, "the result needs a separate outcome shade");
          assert.equal(rows[receiptRow + 1].trim(), "");
          assert.deepEqual(background[receiptRow + 1], Array(64).fill(resultBg), "the final blank row belongs to the edit result");
          const bodyRow = rows.findIndex((row) => row.includes(
            scenario === "edit-mutable-args" ? "new fixture line" : "Fixture edit result",
          ));
          assert.equal(background[bodyRow]?.at(-1), resultBg, "the edit output and receipt must share their background");
        });
        assert.equal(copyPosition(), reading, "completion must preserve the selection and copy-mode viewport");
        assert.equal(stripVTControlCharacters(copyView()), readingBefore);
        assert.ok(colors(copyView()).some((row) => row.includes(outcomeBg)), "copy mode must show the completed edit colour");
      });
    }
  });
}
