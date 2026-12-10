import type { Component } from "../tui.ts";
import {
	type AnsiWrapState,
	applyBackgroundToLine,
	flattenLines,
	visibleWidth,
	wrapAnsiLines,
	wrapTextWithAnsi,
} from "../utils.ts";

/**
 * Text component - displays multi-line text with word wrapping
 */
export class Text implements Component {
	private text: string;
	streamingWrapState?: AnsiWrapState & { paddedRows?: string[] };
	private inputLines?: readonly string[];
	private linesChangedFrom?: number;
	private firstTextLine?: number;
	private paddingX: number; // Left/right padding
	private paddingY: number; // Top/bottom padding
	private customBgFn?: (text: string) => string;

	// Cache for rendered output
	private cachedWidth?: number;
	private cachedLines?: string[];

	constructor(text: string = "", paddingX: number = 1, paddingY: number = 1, customBgFn?: (text: string) => string) {
		this.text = text;
		this.paddingX = paddingX;
		this.paddingY = paddingY;
		this.customBgFn = customBgFn;
	}

	setText(text: string): void {
		// Renderers often set the same text on every update; keep the wrapped lines then.
		if (this.inputLines === undefined && text === this.text) return;
		if (this.inputLines !== undefined) {
			this.inputLines = undefined;
			this.linesChangedFrom = undefined;
			this.clearRenderCache();
		}
		this.text = text;
		this.cachedLines = undefined;
	}

	/**
	 * Supply ANSI logical lines without line endings and the first changed index since the previous update.
	 * An array can be updated in place when the caller supplies that index.
	 */
	setLines(lines: readonly string[], changedFrom = 0): void {
		if (this.inputLines === undefined) {
			this.text = "";
			this.clearRenderCache();
			this.linesChangedFrom = 0;
		} else {
			this.linesChangedFrom = Math.max(0, Math.min(this.linesChangedFrom ?? lines.length, changedFrom));
		}
		this.inputLines = lines;
		this.cachedLines = undefined;
	}

	setCustomBgFn(customBgFn?: (text: string) => string): void {
		this.customBgFn = customBgFn;
		this.clearRenderCache();
	}

	setPaddingX(paddingX: number): void {
		this.paddingX = paddingX;
		this.invalidate();
	}

	invalidate(): void {
		this.clearRenderCache();
	}

	private clearRenderCache(): void {
		if (this.streamingWrapState) this.streamingWrapState = {};
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}

	private hasLineText(lines: readonly string[], changedFrom: number): boolean {
		if (this.firstTextLine !== undefined && this.firstTextLine < changedFrom) return true;
		this.firstTextLine = undefined;
		for (let i = changedFrom; i < lines.length; i++) {
			if (!lines[i].trim()) continue;
			this.firstTextLine = i;
			return true;
		}
		return false;
	}

	render(width: number): readonly string[] {
		// Check cache
		if (this.cachedLines && this.cachedWidth === width) {
			return this.cachedLines;
		}

		// Don't render anything if there's no actual text
		const inputLines = this.inputLines;
		const changedFrom = this.linesChangedFrom ?? inputLines?.length ?? 0;
		this.linesChangedFrom = undefined;
		if (!(inputLines ? this.hasLineText(inputLines, changedFrom) : this.text.trim())) {
			const result: string[] = [];
			if (inputLines) this.streamingWrapState = undefined;
			this.cachedWidth = width;
			this.cachedLines = result;
			return result;
		}

		// Reduce margins when necessary so content and padding fit within the available width.
		const paddingX = Math.min(this.paddingX, Math.max(0, Math.floor((width - 1) / 2)));
		const contentWidth = Math.max(1, width - paddingX * 2);

		// Wrap text (this preserves ANSI codes but does NOT pad)
		if (inputLines) this.streamingWrapState ??= {};
		const state = this.streamingWrapState;
		const wrappedLines = inputLines
			? wrapAnsiLines(inputLines, contentWidth, state, changedFrom, true)
			: wrapTextWithAnsi(this.text.replace(/\t/g, "   "), contentWidth, state);
		// Wrapped rows in the unchanged prefix already have the right padding.
		const previous = this.cachedWidth === width ? state?.paddedRows : undefined;
		const from = previous ? (state?.reusedRows ?? 0) : 0;
		const margin = " ".repeat(paddingX);
		const emptyLines: string[] = [];
		if (this.paddingY > 0) {
			const emptyLine = " ".repeat(width);
			for (let i = 0; i < this.paddingY; i++) {
				emptyLines.push(this.customBgFn ? applyBackgroundToLine(emptyLine, width, this.customBgFn) : emptyLine);
			}
		}
		const result = previous && from ? previous.slice(0, emptyLines.length + from) : emptyLines.slice();
		const flattenedRows = from ? result.length : 0;
		for (let i = from; i < wrappedLines.length; i++) {
			const line = wrappedLines[i];
			// Add margins
			const lineWithMargins = margin + line + margin;

			// Apply background if specified (this also pads to full width)
			if (this.customBgFn) {
				result.push(applyBackgroundToLine(lineWithMargins, width, this.customBgFn));
			} else {
				// No background - just pad to width with spaces
				const visibleLen = visibleWidth(lineWithMargins);
				const paddingNeeded = Math.max(0, width - visibleLen);
				result.push(lineWithMargins + " ".repeat(paddingNeeded));
			}
		}

		result.push(...emptyLines);
		flattenLines(result, flattenedRows);
		if (state) state.paddedRows = result;

		// Update cache
		this.cachedWidth = width;
		this.cachedLines = result;

		return result;
	}
}
