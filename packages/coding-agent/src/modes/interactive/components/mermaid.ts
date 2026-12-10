import { getCapabilities, Marked, type Token } from "@earendil-works/pi-tui";
import { type AnsiTheme, type MermaidArt, render, toAnsi } from "lovely-mermaid";
import type { MarkdownTransformContext, MarkdownTransformer } from "../../../core/extensions/types.ts";
import type { MermaidRenderingMode } from "../../../core/settings-manager.ts";
import type { Theme, ThemeColor } from "../theme/theme.ts";

const markdownParser = new Marked();

type MermaidTheme = Pick<Theme, "fg" | "getFgAnsi">;

interface MermaidTransformerOptions {
	getMode: () => MermaidRenderingMode;
	theme?: MermaidTheme;
}

function isMermaid(token: Token): token is Token & { type: "code"; text: string; lang?: string } {
	return token.type === "code" && token.lang?.trim().split(/\s+/, 1)[0]?.toLowerCase() === "mermaid";
}

function codeSpan(line: string): string {
	// Encode each diagram row as inline code (` ... `) so Markdown preserves its spacing and
	// box-drawing characters. Use a non-breaking space for blank rows because an
	// empty code span has no visible height.
	const content = line || "\u00a0";
	// CommonMark code spans use matching backtick delimiters, so choose one
	// longer than any backtick run in the content (``hel`lo`` -> <code>hel`lo</code>).
	// If the content starts or ends with a backtick, separating it from the
	// delimiter with a space keeps that backtick as content; CommonMark removes
	// the padding when rendering (`` `edge` `` -> <code>`edge`</code>).
	// Mermaid labels can preserve backticks, for example:
	//   `┌──────────────┐    ┌──────────────┐`
	// ```│ plain ` tick ├───▶│ two `` ticks │```
	//   `└──────────────┘    └──────────────┘`
	const longestBacktickRun = Math.max(0, ...Array.from(content.matchAll(/`+/g), (match) => match[0].length));
	const fence = "`".repeat(longestBacktickRun + 1);
	const padding = content.startsWith("`") || content.endsWith("`") ? " " : "";
	return `${fence}${padding}${content}${padding}${fence}`;
}

function themedLines(art: MermaidArt, theme: MermaidTheme): string[] {
	const foreground = (color: ThemeColor) => theme.getFgAnsi(color).slice(2, -1);
	const ansiTheme: AnsiTheme = {
		border: foreground("borderMuted"),
		text: foreground("text"),
		edge: foreground("accent"),
		edgeLabel: foreground("text"),
		title: `1;${foreground("accent")}`,
	};
	const linkLabels = getCapabilities().hyperlinks;
	const displayArt: MermaidArt = {
		...art,
		// Only osc 8 the text, not the whole box.
		styled: art.styled.map((row) =>
			row.map((span) => {
				if (span.href === undefined || (linkLabels && span.role === "text")) return span;
				const unlinked = { ...span };
				delete unlinked.href;
				return unlinked;
			}),
		),
	};
	return toAnsi(displayArt, ansiTheme);
}

/** Create a transformer that replaces top-level Mermaid code blocks with Unicode terminal diagrams. */
export function createMermaidMarkdownTransformer(options: MermaidTransformerOptions): MarkdownTransformer {
	const transform: MarkdownTransformer = (markdown, context) => {
		const mode = options.getMode();
		// Diagrams render in user and assistant text and in model-written summaries, not in thinking or other surfaces.
		if (
			mode === "off" ||
			(context.messageType !== "user" && context.messageType !== "assistant" && context.messageType !== "summary") ||
			(context.isStreaming && mode !== "streaming")
		) {
			return markdown;
		}

		// Diagram detection uses only top-level block types, fence languages and raw
		// source. The Markdown renderer handles inline syntax after this transform.
		const lexer = new markdownParser.Lexer({ ...markdownParser.defaults });
		return lexer
			.blockTokens(markdown.replace(/\r\n?/g, "\n"))
			.map((token) => {
				if (!isMermaid(token)) return token.raw;
				const art = render(token.text);
				if (!art) return token.raw;
				const withWarning = (warning: string) => {
					const styledWarning = options.theme ? options.theme.fg("warning", warning) : warning;
					return `${token.raw}\n${codeSpan(styledWarning)}  \n`;
				};
				// Warnings come first: a diagram with warnings stays unrendered at any width.
				// While streaming, warnings come from unfinished source, so the partial diagram renders.
				if (!context.isStreaming && art.warnings.length > 0) {
					const suffix = art.warnings.length > 1 ? ` (+${art.warnings.length - 1} more)` : "";
					return withWarning(`Mermaid diagram not rendered: ${art.warnings[0]}${suffix}`);
				}
				if (art.width > context.availableWidth) {
					return context.isStreaming
						? token.raw
						: withWarning(
								`Mermaid diagram not rendered: needs ${art.width} columns, ${context.availableWidth} available`,
							);
				}
				const lines = options.theme ? themedLines(art, options.theme) : art.plain;
				// Markdown hard breaks keep every diagram row on its own line.
				return `${lines.map(codeSpan).join("  \n")}\n`;
			})
			.join("");
	};
	builtinModes.set(transform, options.getMode);
	return transform;
}

const builtinModes = new WeakMap<MarkdownTransformer, MermaidTransformerOptions["getMode"]>();

export function streamingMarkdownMode(
	transformers: readonly MarkdownTransformer[],
	source: MarkdownTransformContext["messageType"],
): "plain" | "mermaid" | undefined {
	if (transformers.length === 0) return "plain";
	if (transformers.length !== 1) return undefined;
	const mode = builtinModes.get(transformers[0]);
	if (!mode) return undefined;
	if (source === "assistant-thinking" || mode() !== "streaming") return "plain";
	return "mermaid";
}

type TerminalMarkdownTransform = (text: string, width: number) => string;

export function streamingMermaidTransform(transform: TerminalMarkdownTransform): TerminalMarkdownTransform {
	return (text, width) => {
		// For ordinary paragraphs, headings, flat list items and fences the
		// block lexer returns the input verbatim. Keep the full transform for
		// diagrams and syntax such as reference definitions or indented blocks.
		const ordinary =
			!/[\r\t]|[^\S\n](?=\n|$)|(?:^|\n)(?!$|\n|\p{L}|#{1,6} |[-+*] \p{L}|\d{1,9}[.)] \p{L}|`{3,}|~{3,})/u.test(text);
		return ordinary && !/(?:`{3,}|~{3,})[^\S\n]*mermaid/i.test(text) ? text : transform(text, width);
	};
}
