import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	Container,
	getCapabilities,
	setCapabilities,
	type Terminal,
	Text,
	type TUI,
	TuiMainScreen,
} from "@earendil-works/pi-tui";
import chalk from "chalk";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { createEditTool, createEditToolDefinition } from "../src/core/tools/edit.ts";
import { computeEditsDiff, type Edit } from "../src/core/tools/edit-diff.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";

class FakeTerminal implements Terminal {
	columns = 80;
	rows = 24;
	kittyProtocolActive = true;
	writes: string[] = [];

	start(): void {}
	stop(): void {}
	async drainInput(): Promise<void> {}
	write(data: string): void {
		this.writes.push(data);
	}
	moveBy(_lines: number): void {}
	hideCursor(): void {}
	showCursor(): void {}
	clearLine(): void {}
	clearFromCursor(): void {}
	clearScreen(): void {}
	setTitle(_title: string): void {}
	setProgress(_active: boolean): void {}
	setProgramStatus(): void {}

	get fullClearCount(): number {
		return this.writes.filter((write) => write.includes("\x1b[2J\x1b[H\x1b[3J")).length;
	}
}

async function waitForRender(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 0));
}

async function waitForRenderedText(
	getRender: () => string,
	expectedText: string,
	onRetry?: () => void,
	timeoutMs = 2000,
): Promise<string> {
	const deadline = Date.now() + timeoutMs;
	let lastRender = "";
	while (Date.now() < deadline) {
		onRetry?.();
		await waitForRender();
		lastRender = getRender();
		if (lastRender.includes(expectedText)) {
			return lastRender;
		}
	}
	throw new Error(`Timed out waiting for render to include "${expectedText}". Last render:\n${lastRender}`);
}

function createLargeEdits(lines: string[]): Edit[] {
	const targets = [50, 150, 250, 350, 450, 550, 650, 750, 850, 950];
	return targets.map((lineNumber) => ({
		oldText: `${lines[lineNumber - 1]}\n${lines[lineNumber]}\n${lines[lineNumber + 1]}`,
		newText: `${lines[lineNumber - 1]}\n${lines[lineNumber]} changed\n${lines[lineNumber + 1]}`,
	}));
}

describe("edit tool TUI rendering", () => {
	const tempDirs: string[] = [];
	const previousChalkLevel = chalk.level;

	beforeAll(() => {
		chalk.level = 1;
		const capabilities = getCapabilities();
		setCapabilities({ ...capabilities, trueColor: true });
		initTheme("dark");
		setCapabilities(capabilities);
	});
	afterAll(() => {
		chalk.level = previousChalkLevel;
	});

	afterEach(async () => {
		await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
	});

	it.each([
		{ outcome: "success", isError: false },
		{ outcome: "failure", isError: true },
	])("recolors the edit preview across the scrollback boundary on $outcome", async ({ isError }) => {
		const terminal = new VirtualTerminal(42, 7);
		const tui = new TuiMainScreen(terminal);
		const newText = Array.from(
			{ length: 18 },
			(_, i) => `Line-${i} with a sample paragraph that wraps across the terminal width.`,
		).join("\n");
		const card = new ToolExecutionComponent(
			"edit_file",
			"edit-preview-colors",
			{ path: "fixture.md", edits: [{ oldText: "Original text", newText }] },
			{},
			undefined,
			tui,
			process.cwd(),
		);
		tui.addChild(card);
		tui.addChild(new Text("Prompt", 0, 0));
		card.setArgsComplete();
		card.setCallTiming({ elapsedMs: 242 });
		tui.renderNow();
		await terminal.flush();

		const readPreview = () =>
			terminal.getScrollBuffer().flatMap((line, row) => {
				const text = line.trim();
				if (!text.startsWith("Line-") && !text.startsWith("wraps across")) return [];
				const cell = terminal.getScrollBufferCell(row, 1);
				return [{ row, text, foreground: cell?.getFgColor(), background: cell?.getBgColor() }];
			});
		const pending = readPreview();
		expect(pending).toHaveLength(36);
		const viewportTop = terminal.getScrollBuffer().length - terminal.rows;
		expect(pending.find(({ row }) => row === viewportTop - 1)?.text).toMatch(/^Line-/);
		expect(pending.find(({ row }) => row === viewportTop)?.text).toMatch(/^wraps across/);
		const redraws = tui.fullRedraws;

		card.updateResult({
			content: [{ type: "text", text: isError ? "Original text was not found" : "Updated the fixture" }],
			details: isError ? undefined : { diff: "-1 The value is old\n+1 The value is new" },
			qwenToolElapsedMs: 310,
			isError,
		});
		tui.renderNow();
		await terminal.flush();

		const settled = readPreview();
		const callBackground = settled[0]?.background;
		expect(card.render(terminal.columns)[0]).toContain(theme.getBgAnsi(isError ? "toolErrorBg" : "toolSuccessBg"));
		expect(callBackground).not.toBe(pending[0]?.background);
		expect(settled).toEqual(pending.map((row) => ({ ...row, background: callBackground })));
		const resultRows = terminal.getScrollBuffer();
		const receiptRow = resultRows.findIndex((line) => line.trim() === "Tool Result 310ms");
		expect(receiptRow).toBeGreaterThan(pending.at(-1)?.row ?? 0);
		const receiptCell = terminal.getScrollBufferCell(receiptRow, 1);
		const resultBackground = receiptCell?.getBgColor();
		expect(receiptCell?.isBgDefault()).toBe(false);
		expect(resultBackground).not.toBe(callBackground);
		const resultText = isError ? "Original text was not found" : "+1 The value is new";
		const resultRow = resultRows.findIndex((line) => line.trim() === resultText);
		expect(resultRow).toBeGreaterThan(pending.at(-1)?.row ?? 0);
			expect(resultRows[receiptRow + 1].trim()).toBe("");
			for (const row of [resultRow, receiptRow, receiptRow + 1]) {
			expect(terminal.getScrollBufferCell(row, 0)?.getBgColor()).toBe(resultBackground);
			expect(terminal.getScrollBufferCell(row, terminal.columns - 1)?.getBgColor()).toBe(resultBackground);
		}
		if (!isError) {
			const changedColumn = resultRows[resultRow].indexOf("new");
			expect(changedColumn).toBeGreaterThan(0);
			expect(terminal.getScrollBufferCell(resultRow, changedColumn)?.isInverse()).toBeTruthy();
		}
		expect(tui.fullRedraws).toBe(redraws + 1);

		card.setPrefilledTokens(32, 1, undefined, 62, "prompt");
		tui.renderNow();
		await terminal.flush();

		const rows = terminal.getScrollBuffer();
		const promptRow = rows.findIndex((line) => line.trim() === "Prompt");
		expect(rows.slice(receiptRow, promptRow).map((line) => line.trim())).toEqual([
			"Tool Result 310ms · 32 tok prefilled in",
			"62ms (prompt)",
			"",
		]);
		for (const row of [receiptRow, receiptRow + 1]) {
			expect(terminal.getScrollBufferCell(row, 1)?.getBgColor()).toBe(resultBackground);
			expect(terminal.getScrollBufferCell(row, terminal.columns - 1)?.getBgColor()).toBe(resultBackground);
		}
		expect(tui.fullRedraws).toBe(redraws + 1);
		expect(readPreview()).toEqual(settled);
	});

	it.each(["same frame", "separate frame"])(
		"corrects the archived pathless edit once without history repaint when the path arrives in the %s",
		async (arrival) => {
			const terminal = new VirtualTerminal(80, 8);
			const tui = new TuiMainScreen(terminal);
			const keywordLine = "const archived = 42;";
			const args: { path?: string; edits: Edit[] } = {
				edits: [
					{
						oldText: "const archived = 0;",
						newText: [keywordLine, ...Array.from({ length: 28 }, (_, i) => `// Preview line ${i}`)].join("\n"),
					},
				],
			};
			const card = new ToolExecutionComponent(
				"edit_file",
				"late-edit-path",
				args,
				{},
				undefined,
				tui,
				process.cwd(),
			);
			tui.addChild(new Text("Earlier output", 0, 0));
			tui.addChild(card);
			tui.addChild(new Text("Prompt", 0, 0));
			const archivedKeywordColor = () => {
				const rows = terminal.getScrollBuffer();
				const row = rows.findIndex((line) => line.trim() === keywordLine);
				expect(row).toBeGreaterThanOrEqual(0);
				expect(row).toBeLessThan(rows.length - terminal.rows);
				return terminal.getScrollBufferCell(row, rows[row].indexOf(keywordLine))?.getFgColor();
			};
			tui.renderNow();
			await terminal.flush();
			expect(terminal.getScrollBuffer().some((line) => line.trim() === "edit_file")).toBe(true);
			const pathlessColor = archivedKeywordColor();
			expect(pathlessColor).toBeDefined();
			const redraws = tui.fullRedraws;

			if (arrival === "separate frame") {
				card.updateArgs({ ...args, path: "fixture.ts" });
				tui.renderNow();
				await terminal.flush();
				expect(tui.fullRedraws).toBe(redraws);
				expect(archivedKeywordColor()).toBe(pathlessColor);
			} else {
				args.path = "fixture.ts";
				card.updateArgs(args, true, true);
			}
			card.setArgsComplete();
			card.setCallTiming({ elapsedMs: 242 });
			tui.renderNow();
			await terminal.flush();

			const settled = terminal.getScrollBuffer().map((line) => line.trim());
			expect(settled.filter((line) => line === "edit_file fixture.ts")).toHaveLength(1);
			expect(settled).not.toContain("edit_file");
			expect(settled).toContain("Earlier output");
			expect(settled).toContain("Tool Call 242ms");
			expect(archivedKeywordColor()).not.toBe(pathlessColor);
			expect(tui.fullRedraws).toBe(redraws + 1);
		},
	);

	it("renders the large diff without a full redraw when the edit card fits in the viewport", async () => {
		const dir = await mkdtemp(join(tmpdir(), "pi-edit-redraw-"));
		tempDirs.push(dir);
		const filePath = join(dir, "large-edit.txt");
		await writeFile(
			filePath,
			`${Array.from({ length: 1000 }, (_, i) => `line ${i}`).join("\n")}
`,
			"utf8",
		);
		const lines = (await readFile(filePath, "utf8")).trimEnd().split("\n");
		const edits = createLargeEdits(lines);
		const diff = await computeEditsDiff(filePath, edits, process.cwd());
		if ("error" in diff) {
			throw new Error(diff.error);
		}

		const terminal = new FakeTerminal();
		terminal.rows = 512;
		const tui: TUI = new TuiMainScreen(terminal);
		const root = new Container();
		for (let i = 0; i < 200; i++) {
			root.addChild(new Text(`history ${i}`, 0, 0));
		}

		const component = new ToolExecutionComponent(
			"edit",
			"tool-call-1",
			{ path: filePath, edits },
			{},
			createEditToolDefinition(process.cwd()),
			tui,
			process.cwd(),
		);
		root.addChild(component);
		tui.addChild(root);
		tui.start();
		await waitForRender();

		component.setArgsComplete();
		tui.requestRender();
		await waitForRender();
		await waitForRender();

		const callOnlyRender = await waitForRenderedText(
			() => component.render(80).join("\n"),
			"line 50 changed",
			() => tui.requestRender(true),
		);
		expect(callOnlyRender).toContain("edit");
		expect(callOnlyRender).toContain("line 950 changed");

		const redrawsBeforeResult = tui.fullRedraws;
		const clearsBeforeResult = terminal.fullClearCount;
		component.updateResult(
			{
				content: [{ type: "text", text: `Successfully replaced ${edits.length} block(s) in ${filePath}.` }],
				details: JSON.parse(JSON.stringify(diff)),
				isError: false,
			},
			false,
		);
		tui.requestRender();
		await waitForRender();

		expect(tui.fullRedraws).toBe(redrawsBeforeResult);
		expect(terminal.fullClearCount).toBe(clearsBeforeResult);

		const settledRender = component.render(80).join("\n");
		expect(settledRender).toContain("line 50 changed");
		expect(settledRender).toContain("line 950 changed");
		expect(settledRender).not.toContain("Successfully replaced");
	});

	it("reconstructs the boxed preview from a settled result without argsComplete", async () => {
		const dir = await mkdtemp(join(tmpdir(), "pi-edit-replay-"));
		tempDirs.push(dir);
		const filePath = join(dir, "replay-edit.txt");
		await writeFile(
			filePath,
			`${Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n")}
`,
			"utf8",
		);
		const lines = (await readFile(filePath, "utf8")).trimEnd().split("\n");
		const edits = createLargeEdits(lines).slice(0, 2);
		const diff = await computeEditsDiff(filePath, edits, process.cwd());
		if ("error" in diff) {
			throw new Error(diff.error);
		}
		await rm(filePath, { force: true });

		const terminal = new FakeTerminal();
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new ToolExecutionComponent(
			"edit",
			"tool-call-replay",
			{ path: filePath, edits },
			{},
			createEditToolDefinition(process.cwd()),
			tui,
			process.cwd(),
		);
		tui.addChild(component);
		tui.start();
		await waitForRender();

		component.updateResult(
			{
				content: [{ type: "text", text: `Successfully replaced ${edits.length} block(s) in ${filePath}.` }],
				details: JSON.parse(JSON.stringify(diff)),
				isError: false,
			},
			false,
		);
		await waitForRender();
		await waitForRender();

		const rendered = component.render(80).join("\n");
		expect(rendered).toContain("line 50 changed");
		expect(rendered).toContain("line 150 changed");
	});

	it("shows the proposed edit and displays an execution error when it cannot apply", async () => {
		const dir = await mkdtemp(join(tmpdir(), "pi-edit-preflight-"));
		tempDirs.push(dir);
		const filePath = join(dir, "missing-edit.txt");
		await writeFile(filePath, "line 0\nline 1\n", "utf8");

		const terminal = new FakeTerminal();
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new ToolExecutionComponent(
			"edit",
			"tool-call-2",
			{ path: filePath, edits: [{ oldText: "does not exist", newText: "replacement" }] },
			{},
			createEditToolDefinition(process.cwd()),
			tui,
			process.cwd(),
		);
		tui.addChild(component);
		tui.start();
		await waitForRender();

		component.setArgsComplete();
		tui.requestRender();
		await waitForRender();
		await waitForRender();

		const proposed = component.render(80).join("\n");
		expect(proposed).toContain("Before");
		expect(proposed).toContain("does not exist");
		expect(proposed).toContain("After");
		expect(proposed).toContain("replacement");

		const args = { path: filePath, edits: [{ oldText: "does not exist", newText: "replacement" }] };
		const edit = createEditTool(process.cwd());
		let executionError: unknown;
		try {
			await edit.execute("tool-call-2", args);
		} catch (error) {
			executionError = error;
		}
		expect(executionError).toBeInstanceOf(Error);
		component.updateResult(
			{
				content: [{ type: "text", text: (executionError as Error).message }],
				details: undefined,
				isError: true,
			},
			false,
		);
		const rendered = await waitForRenderedText(
			() => component.render(80).join("\n"),
			"Could not find",
			() => tui.requestRender(true),
		);
		expect(rendered).not.toContain("+1 ");
		expect(rendered).not.toContain("-1 ");
	});
});
