import type { TUI } from "@earendil-works/pi-tui";
import { beforeAll, expect, test } from "vitest";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

const tui = { requestRender() {} } as unknown as TUI;

function renderRows(card: ToolExecutionComponent): string[] {
	return card.render(100).map((row) => stripAnsi(row).trimEnd());
}

beforeAll(() => initTheme("dark"));

test.each(["edit", "edit_file"])("streams buffered replacements for %s across split escapes", (name) => {
	const card = new ToolExecutionComponent(name, "draft", { path: "fixture.txt" }, {}, undefined, tui, process.cwd());
	card.appendArgumentPreview("edits", String.raw`[{"oldText":"first\n\tindent","newText":"second\u000`, true);
	const first = renderRows(card);
	expect(first).toEqual(expect.arrayContaining([" Before", " first", "    indent", " After", " second"]));
	expect(first.join("\n")).not.toContain("\\u000");

	card.appendArgumentPreview("edits", String.raw`a\tindent; literal \\n"}]`, false);
	const second = renderRows(card);
	expect(second).toContain("    indent; literal \\n");

	card.appendArgumentPreview("edits", '[{"newText":"rewritten draft', true);
	expect(renderRows(card).filter(Boolean)).toEqual([` ${name} fixture.txt`, " After", " rewritten draft"]);
	card.setArgumentPreview("");
	expect(renderRows(card).filter(Boolean)).toEqual([` ${name} fixture.txt`]);

	card.updateArgs({ path: "fixture.txt", edits: [{ oldText: "first", newText: "committed" }] }, true);
	card.setArgsComplete();
	card.appendArgumentPreview("edits", '[{"newText":"late edit"}]', true);
	const committed = renderRows(card);
	expect(committed).toContain(" committed");
	expect(committed.join("\n")).not.toMatch(/literal|late edit/);
});

test("renders escaped line breaks in a legacy buffered preview", () => {
	const card = new ToolExecutionComponent("edit_file", "legacy", {}, {}, undefined, tui, process.cwd());
	const legacy = String.raw`{\u000a"file_path":"fixture.txt",\u0009"edits":[{"oldText":"original\u000a\tbefore","newText":"draft\r\n\tafter`;
	card.setArgumentPreview(legacy);
	expect(renderRows(card)).toEqual(
		expect.arrayContaining([" edit_file fixture.txt", " original", "    before", " draft", "    after"]),
	);

	card.setArgumentPreview("");
	expect(renderRows(card).filter(Boolean)).toEqual([" edit_file"]);
});

test("keeps a legacy edit preview across unrelated canonical argument deltas", () => {
	const card = new ToolExecutionComponent("edit_file", "path-first", {}, {}, undefined, tui, process.cwd());
	card.setArgumentPreview(String.raw`{"edits":[{"newText":"line one\nsecond line`);
	card.updateArgs({ path: "fixture.txt", edits: [{}] }, true);
	expect(renderRows(card)).toEqual(expect.arrayContaining([" edit_file fixture.txt", " line one", " second line"]));

	card.updateArgs({ path: "fixture.txt", edits: [{ newText: "confirmed text" }] }, true);
	expect(renderRows(card)).toContain(" confirmed text");
	expect(renderRows(card)).not.toContain(" line one");
});

test("renders a serialized single replacement from a saved edit call", () => {
	const card = new ToolExecutionComponent(
		"edit",
		"saved",
		{ file_path: "fixture.txt", edits: JSON.stringify({ oldText: "old\nline", newText: "new\nline" }) },
		{},
		undefined,
		tui,
		process.cwd(),
	);
	card.setArgsComplete();
	expect(renderRows(card).filter(Boolean)).toEqual([
		" edit fixture.txt",
		" Before",
		" old",
		" line",
		" After",
		" new",
		" line",
	]);
});

test("clears an unfinished serialized edit when the arguments finish", () => {
	const args = { path: "fixture.txt", edits: '[{"newText":"unfinished' };
	const card = new ToolExecutionComponent("edit", "unfinished", args, {}, undefined, tui, process.cwd());
	expect(renderRows(card)).toContain(" unfinished");

	card.setArgsComplete();
	expect(renderRows(card).filter(Boolean)).toEqual([" edit fixture.txt"]);
});

test.each(["manage_task_plan", "extension_tool"])(
	"streams structured fields on %s without changing actual args",
	(name) => {
		const args = { goal: "test" };
		const card = new ToolExecutionComponent(name, "call", args, {}, undefined, tui, process.cwd());
		const text = () => renderRows(card).join("\n");
		card.appendArgumentPreview("steps", '[{"title":"first', true, "json");
		expect(text()).toContain('"goal":"test","steps":[{"title":"first');
		card.appendArgumentPreview("steps", '"},{"title":"second', false, "json");
		expect(text()).toContain("second");
		expect(args).toEqual({ goal: "test" });
		card.updateArgs({ ...args, steps: ["confirmed"] }, true);
		card.setArgumentPreview("");
		expect(text()).not.toContain("second");
		card.appendArgumentPreview("filters", '{"names":["abc', true, "json");
		expect(text()).toContain('"steps":["confirmed"],"filters":{"names":["abc');
		card.appendArgumentPreview("steps", "stale", false, "json");
		expect(text()).not.toContain("stale");
		card.updateArgs({ ...args, filters: {} }, true, true);
		card.setArgsComplete();
		card.appendArgumentPreview("filters", '{"late":true}', true, "json");
		expect(text()).not.toMatch(/abc|late|second/);
		expect(text()).toContain('"filters":{}');
	},
);
