import chalk from "chalk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DiffText, renderDiff } from "../src/modes/interactive/components/diff.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

describe("renderDiff", () => {
	const previousChalkLevel = chalk.level;
	beforeAll(() => {
		chalk.level = 1;
		initTheme("dark");
	});
	afterAll(() => {
		chalk.level = previousChalkLevel;
	});

	it.each([
		{
			name: "text is inserted at the start of a line",
			diff: "-83   await commitRecordingChunk({\n+83   const result = await commitRecordingChunk({",
			expected: ["-83   await commitRecordingChunk({", "+83   const result = await commitRecordingChunk({"],
		},
		{
			name: "indented text is replaced",
			diff: "-12     const value = oldValue\n+12     const value = newValue",
			expected: ["-12     const value = oldValue", "+12     const value = newValue"],
		},
	])("preserves indentation when $name", ({ diff, expected }) => {
		const rendered = renderDiff(diff);

		expect(stripAnsi(rendered).split("\n")).toEqual(expected);
	});

	it("does not highlight shared indentation as an insertion", () => {
		const rendered = renderDiff(
			"-83   await commitRecordingChunk({\n+83   const result = await commitRecordingChunk({",
		);
		const inverseInsertion = theme.inverse("const result = ");

		expect(rendered.indexOf("+83   ")).toBeLessThan(rendered.indexOf(inverseInsertion));
		expect(rendered).toContain(inverseInsertion);
	});

	it("uses only diff foreground colors for a rewritten line that wraps", () => {
		const diff = new DiffText(
			"-210 Arrange fresh wildflowers in tightly clustered bouquets.\n" +
				"+237 Record vehicle inspections in chronologically ordered tables.",
			0,
		);

		expect(diff.render(26).map((row) => row.trimEnd())).toEqual([
			theme.fg("toolDiffRemoved", "-210 Arrange fresh"),
			theme.fg("toolDiffRemoved", "     wildflowers in"),
			theme.fg("toolDiffRemoved", "     tightly clustered"),
			theme.fg("toolDiffRemoved", "     bouquets."),
			theme.fg("toolDiffAdded", "+237 Record vehicle"),
			theme.fg("toolDiffAdded", "     inspections in"),
			theme.fg("toolDiffAdded", "     chronologically"),
			theme.fg("toolDiffAdded", "     ordered tables."),
		]);
	});
});
