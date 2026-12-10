/**
 * Presentation for the write tool.
 *
 * Renderers live apart from the implementation so a process that only displays tool output does not
 * load the execution path or its typebox parameter schema. `write.ts` spreads these into its
 * definition, so the tool's public shape is unchanged.
 */

import { Container, Text } from "@earendil-works/pi-tui";
import { keyHint } from "../../../modes/interactive/components/keybinding-hints.ts";
import {
	CodeHighlighter,
	getLanguageFromPath,
	highlightCode,
	type Theme,
} from "../../../modes/interactive/theme/theme.ts";
import type { ToolDefinition, ToolRenderContext } from "../../extensions/types.ts";
import { normalizeDisplayText, renderToolPath, replaceTabs, str } from "../render-utils.ts";

type WriteHighlightCache = {
	rawPath: string | null;
	lang: string | undefined;
	rawContent: string;
	normalizedLines: string[];
	renderedLines: string[];
	visibleLines: number;
};
export const WRITE_CALL_PREVIEW = Symbol.for("pi.coding-agent.writeCallPreview");

class WriteCallRenderComponent extends Text {
	readonly [WRITE_CALL_PREVIEW] = true;
	cache?: WriteHighlightCache;
	readonly highlighter = new CodeHighlighter();
	private readonly preview: string[] = [];
	private previewBodyLength = 0;
	private complete = false;

	constructor() {
		super("", 0, 0);
	}

	override invalidate(): void {
		super.invalidate();
		this.cache = undefined;
	}

	setPreview(
		heading: string,
		lines: readonly string[],
		visibleLines: number,
		theme: Theme,
		context: ToolRenderContext,
		changedFrom?: number,
	): void {
		const bodyLength = context.expanded ? visibleLines : Math.min(10, visibleLines);
		const sharedLength = Math.min(this.previewBodyLength, bodyLength);
		// Final syntax highlighting can change some earlier lines. Keep any common
		// prefix so the finished card doesn't rewrap the whole file.
		if (changedFrom === undefined) {
			changedFrom = 0;
			while (changedFrom < sharedLength && lines[changedFrom] === this.preview[changedFrom + 2]) changedFrom++;
		}
		let dirty = Math.min(sharedLength, changedFrom) + 2;
		if (this.preview[0] !== heading) dirty = 0;
		this.preview[0] = heading;
		this.preview[1] = "";
		for (let index = Math.max(0, dirty - 2); index < bodyLength; index++) {
			this.preview[index + 2] = lines[index];
		}
		this.preview.length = bodyLength + 2;
		this.previewBodyLength = bodyLength;
		if (!bodyLength) this.preview.push("");
		const remaining = visibleLines - bodyLength;
		if (remaining > 0) this.preview.push(writeOmission(theme, remaining, visibleLines));
		this.complete = context.argsComplete;
		this.setLines(this.preview, dirty);
	}

	override render(width: number): readonly string[] {
		const rows = super.render(width);
		if (this.complete) this.streamingWrapState = undefined;
		return rows;
	}
}
const WRITE_PARTIAL_FULL_HIGHLIGHT_LINES = 50;
function renderPreviewLine(line: string, lang: string | undefined, theme: Theme): string {
	return lang ? (highlightCode(line, lang)[0] ?? "") : theme.fg("toolOutput", line);
}
function refreshWriteHighlightPrefix(cache: WriteHighlightCache, highlighter: CodeHighlighter, dirty: number): number {
	const prefixCount = Math.min(WRITE_PARTIAL_FULL_HIGHLIGHT_LINES, cache.normalizedLines.length);
	if (!cache.lang || dirty >= prefixCount) return dirty;
	const prefixSource = cache.normalizedLines.slice(0, prefixCount).join("\n");
	const prefixHighlighted = highlighter.highlight(prefixSource, cache.lang);
	for (let i = 0; i < prefixCount; i++) {
		const line = prefixHighlighted[i] ?? cache.renderedLines[i];
		if (line !== cache.renderedLines[i]) {
			cache.renderedLines[i] = line;
			dirty = Math.min(dirty, i);
		}
	}
	return dirty;
}
function updateWritePreview(
	rawPath: string | null,
	fileContent: string,
	component: WriteCallRenderComponent,
	theme: Theme,
): number {
	const lang = rawPath ? getLanguageFromPath(rawPath) : undefined;
	let cache = component.cache;
	if (!cache || cache.lang !== lang || cache.rawPath !== rawPath || !fileContent.startsWith(cache.rawContent)) {
		cache = { rawPath, lang, rawContent: "", normalizedLines: [""], renderedLines: [], visibleLines: 0 };
		component.cache = cache;
	}
	if (fileContent === cache.rawContent) return cache.renderedLines.length;

	const segments = replaceTabs(normalizeDisplayText(fileContent.slice(cache.rawContent.length))).split("\n");
	cache.rawContent = fileContent;
	const last = cache.normalizedLines.length - 1;
	const firstChanged = segments[0] || last >= cache.renderedLines.length ? 0 : 1;
	segments[0] = cache.normalizedLines[last] + segments[0];
	for (let index = firstChanged; index < segments.length; index++) {
		const line = segments[index];
		cache.normalizedLines[last + index] = line;
		cache.renderedLines[last + index] = renderPreviewLine(line, lang, theme);
	}
	const dirty = refreshWriteHighlightPrefix(cache, component.highlighter, last + firstChanged);
	const visible = lang ? cache.renderedLines : cache.normalizedLines;
	let end = visible.length;
	while (end > dirty && visible[end - 1] === "") end--;
	cache.visibleLines = end > dirty ? end : Math.min(cache.visibleLines, dirty);
	return dirty;
}
function visibleLineCount(lines: readonly string[]): number {
	let end = lines.length;
	while (end > 0 && lines[end - 1] === "") {
		end--;
	}
	return end;
}
function formatWriteCall(
	heading: string,
	rawPath: string | null,
	fileContent: string | null,
	expanded: boolean,
	theme: Theme,
	highlighter: CodeHighlighter,
): string {
	let text = heading;

	if (fileContent === null) {
		text += `\n\n${theme.fg("error", "[invalid content arg - expected string]")}`;
	} else if (fileContent) {
		const lang = rawPath ? getLanguageFromPath(rawPath) : undefined;
		const renderedLines = lang
			? highlighter.highlight(replaceTabs(normalizeDisplayText(fileContent)), lang)
			: normalizeDisplayText(fileContent).split("\n");
		const totalLines = visibleLineCount(renderedLines);
		const maxLines = expanded ? totalLines : Math.min(10, totalLines);
		const displayLines = renderedLines.slice(0, maxLines);
		const remaining = totalLines - maxLines;
		text += `\n\n${displayLines.map((line) => (lang ? line : theme.fg("toolOutput", replaceTabs(line)))).join("\n")}`;
		if (remaining > 0) {
			text += `\n${writeOmission(theme, remaining, totalLines)}`;
		}
	}

	return text;
}
function writeOmission(theme: Theme, remaining: number, total: number): string {
	return `${theme.fg("muted", `... (${remaining} more lines, ${total} total,`)} ${keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
}
function formatWriteResult(
	result: { content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>; isError?: boolean },
	theme: Theme,
): string | undefined {
	if (!result.isError) {
		return undefined;
	}
	const output = result.content
		.filter((c) => c.type === "text")
		.map((c) => c.text || "")
		.join("\n");
	if (!output) {
		return undefined;
	}
	return `\n${theme.fg("error", output)}`;
}

export const writeRenderers: Pick<ToolDefinition<any, any>, "renderCall" | "renderResult"> = {
	renderCall(args, theme, context) {
		const renderArgs = args as { path?: string; file_path?: string; content?: string } | undefined;
		const rawPath = str(renderArgs?.file_path ?? renderArgs?.path);
		const fileContent = str(renderArgs?.content);
		const component =
			(context.lastComponent as WriteCallRenderComponent | undefined) ?? new WriteCallRenderComponent();
		const heading = `${theme.fg("toolTitle", theme.bold("write"))} ${renderToolPath(rawPath, theme, context.cwd)}`;
		if (fileContent && !/[\r\n]/.test(heading)) {
			const lang = context.argsComplete && rawPath ? getLanguageFromPath(rawPath) : undefined;
			if (lang) {
				const lines = component.highlighter.highlight(replaceTabs(normalizeDisplayText(fileContent)), lang);
				component.setPreview(heading, lines, visibleLineCount(lines), theme, context);
			} else {
				const changedFrom = updateWritePreview(rawPath, fileContent, component, theme);
				const cache = component.cache!;
				component.setPreview(heading, cache.renderedLines, cache.visibleLines, theme, context, changedFrom);
			}
		} else {
			component.cache = undefined;
			component.setText(
				formatWriteCall(heading, rawPath, fileContent, context.expanded, theme, component.highlighter),
			);
		}
		if (context.argsComplete) component.cache = undefined;
		return component;
	},
	renderResult(result, _options, theme, context) {
		const output = formatWriteResult({ ...result, isError: context.isError }, theme);
		if (!output) {
			const component = (context.lastComponent as Container | undefined) ?? new Container();
			component.clear();
			return component;
		}
		const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
		text.setText(output);
		return text;
	},
};
