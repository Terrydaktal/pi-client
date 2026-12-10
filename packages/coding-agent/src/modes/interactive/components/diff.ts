import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import * as Diff from "diff";
import { theme } from "../theme/theme.ts";

/**
 * Parse diff line to extract prefix, line number, and content.
 * Format: "+123 content" or "-123 content" or " 123 content" or "     ..."
 */
function parseDiffLine(line: string): { prefix: string; lineNum: string; content: string } | null {
	const match = line.match(/^([+-\s])(\s*\d*)\s(.*)$/);
	if (!match) return null;
	return { prefix: match[1], lineNum: match[2], content: match[3] };
}

/**
 * Replace tabs with spaces for consistent rendering.
 */
function replaceTabs(text: string): string {
	return text.replace(/\t/g, "   ");
}

function renderIntraLineDiff(oldContent: string, newContent: string): { removedLine: string; addedLine: string } {
	const oldIndent = oldContent.match(/^ */)?.[0] ?? "";
	const newIndent = newContent.match(/^ */)?.[0] ?? "";
	const changes = Diff.diffWordsWithSpace(oldContent.slice(oldIndent.length), newContent.slice(newIndent.length));
	// Adjacent removed and added lines can be complete rewrites. Common
	// spacing alone does not make their words useful to compare in isolation.
	const nonWhitespaceLength = (text: string) => text.replace(/\s/g, "").length;
	const shared = changes.reduce(
		(count, part) => count + (part.added || part.removed ? 0 : nonWhitespaceLength(part.value)),
		0,
	);
	if (shared * 2 < Math.max(nonWhitespaceLength(oldContent), nonWhitespaceLength(newContent))) {
		return { removedLine: oldContent, addedLine: newContent };
	}
	let removedLine = oldIndent;
	let addedLine = newIndent;
	for (const part of changes) {
		if (!part.added) removedLine += part.removed ? theme.inverse(part.value) : part.value;
		if (!part.removed) addedLine += part.added ? theme.inverse(part.value) : part.value;
	}

	return { removedLine, addedLine };
}

interface DiffRow {
	color: "toolDiffContext" | "toolDiffAdded" | "toolDiffRemoved";
	gutter: string;
	content: string;
}

export interface RenderDiffOptions {
	/** File path (unused, kept for API compatibility) */
	filePath?: string;
}

/**
 * Render a diff string with colored lines and intra-line change highlighting.
 * - Context lines: dim/gray
 * - Removed lines: red, with inverse on changed tokens
 * - Added lines: green, with inverse on changed tokens
 */
function getDiffRows(diffText: string): DiffRow[] {
	const lines = diffText.split("\n");
	const result: DiffRow[] = [];

	const addRow = (color: DiffRow["color"], gutter: string, content: string) => result.push({ color, gutter, content });
	let i = 0;
	while (i < lines.length) {
		const line = lines[i];
		const parsed = parseDiffLine(line);

		if (!parsed) {
			addRow("toolDiffContext", "", replaceTabs(line));
			i++;
			continue;
		}

		if (parsed.prefix === "-") {
			// Collect consecutive removed lines
			const removedLines: { lineNum: string; content: string }[] = [];
			while (i < lines.length) {
				const p = parseDiffLine(lines[i]);
				if (!p || p.prefix !== "-") break;
				removedLines.push({ lineNum: p.lineNum, content: p.content });
				i++;
			}

			// Collect consecutive added lines
			const addedLines: { lineNum: string; content: string }[] = [];
			while (i < lines.length) {
				const p = parseDiffLine(lines[i]);
				if (!p || p.prefix !== "+") break;
				addedLines.push({ lineNum: p.lineNum, content: p.content });
				i++;
			}

			// Only do intra-line diffing when there's exactly one removed and one added line
			// (indicating a single line modification). Otherwise, show lines as-is.
			if (removedLines.length === 1 && addedLines.length === 1) {
				const removed = removedLines[0];
				const added = addedLines[0];

				const { removedLine, addedLine } = renderIntraLineDiff(
					replaceTabs(removed.content),
					replaceTabs(added.content),
				);

				addRow("toolDiffRemoved", `-${removed.lineNum} `, removedLine);
				addRow("toolDiffAdded", `+${added.lineNum} `, addedLine);
			} else {
				// Show all removed lines first, then all added lines
				for (const removed of removedLines) {
					addRow("toolDiffRemoved", `-${removed.lineNum} `, replaceTabs(removed.content));
				}
				for (const added of addedLines) {
					addRow("toolDiffAdded", `+${added.lineNum} `, replaceTabs(added.content));
				}
			}
		} else if (parsed.prefix === "+") {
			// Standalone added line
			addRow("toolDiffAdded", `+${parsed.lineNum} `, replaceTabs(parsed.content));
			i++;
		} else {
			// Context line
			addRow("toolDiffContext", ` ${parsed.lineNum} `, replaceTabs(parsed.content));
			i++;
		}
	}

	return result;
}
export function renderDiff(diffText: string, _options: RenderDiffOptions = {}): string {
	return getDiffRows(diffText)
		.map(({ color, gutter, content }) => theme.fg(color, gutter + content))
		.join("\n");
}
function wrapDiffRow({ color, gutter, content }: DiffRow, width: number): string[] {
	const line = gutter + content;
	if (visibleWidth(line) <= width) return [theme.fg(color, line)];

	// Keep wrapped code under its source column and keep the number on its first row.
	const indentation = content.match(/^ */)?.[0] ?? "";
	const prefix = gutter + indentation;
	const kept = Math.min(prefix.length, Math.max(0, width - 2));
	const fragments =
		kept >= gutter.length
			? wrapTextWithAnsi(content.slice(indentation.length), width - kept)
			: wrapTextWithAnsi(line, width);
	const aligned = kept >= gutter.length;
	return fragments.map((fragment, index) => {
		const start = aligned ? (index === 0 ? prefix.slice(0, kept) : " ".repeat(kept)) : "";
		const end = fragment.includes("\x1b[7m") ? "\x1b[27m" : "";
		return theme.fg(color, start + fragment + end);
	});
}
export class DiffText {
	private rows: DiffRow[];
	private paddingX: number;
	private cachedWidth: number | undefined;
	private cachedLines: string[] | undefined;
	constructor(diffText: string, paddingX: number) {
		this.rows = getDiffRows(diffText);
		this.paddingX = paddingX;
	}
	invalidate() {
		this.cachedWidth = undefined;
	}
	render(width: number): string[] {
		if (width < 1) return [];
		if (this.cachedWidth === width && this.cachedLines) return this.cachedLines;
		const padding = width > 2 ? this.paddingX : 0;
		const margin = " ".repeat(padding);
		const lines = this.rows.flatMap((row) => wrapDiffRow(row, width - 2 * padding));
		this.cachedLines = lines.map((line) => margin + truncateToWidth(line, width - padding, "", true));
		this.cachedWidth = width;
		return this.cachedLines;
	}
}
