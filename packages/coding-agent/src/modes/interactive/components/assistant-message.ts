import type { AssistantMessage, ResponseBlockMetrics, ResponseTurnMetrics } from "@earendil-works/pi-ai";
import {
	type Component,
	Container,
	Markdown,
	type MarkdownTheme,
	RENDER_CHUNKS,
	type RenderChunks,
	SCROLLBACK_SOURCE,
	Text,
} from "@earendil-works/pi-tui";
import type { MarkdownTransformer } from "../../../core/extensions/types.ts";
import { getMarkdownTheme, type ThemeBg, theme } from "../theme/theme.ts";
import { separateResponseBlocks, type TranscriptKind, transcriptBlock } from "../transcript-layout.ts";
import { createMarkdownTransform } from "./markdown-transform.ts";

import { streamingMarkdownMode, streamingMermaidTransform } from "./mermaid.ts";

const OSC133_ZONE_START = "\x1b]133;A\x07";
const OSC133_ZONE_END = "\x1b]133;B\x07";
const OSC133_ZONE_FINAL = "\x1b]133;C\x07";

type Background = (text: string) => string;

const deletedContextStyle = Symbol("pi.deletedContextStyle");
function deletedContextBackground() {
	const light = softenResponseBackground(theme.getBgAnsi("userMessageBg"), 0, 16, 255);
	if (theme.getColorMode() === "truecolor") {
		return light === "\x1b[48;2;255;255;255m" ? "\x1b[48;2;255;214;217m" : "\x1b[48;2;71;22;26m";
	}
	return light === "\x1b[48;5;255m" ? "\x1b[48;5;224m" : "\x1b[48;5;52m";
}
type ContextStyledComponent = Component & {
	[deletedContextStyle]?: { reasons: Set<string | object>; restore(): void };
};

export function markDeletedContext(
	component: ContextStyledComponent,
	deleted = true,
	reason: string | object = "block",
): void {
	const style = component[deletedContextStyle];
	if (!deleted) {
		if (style?.reasons.delete(reason) && style.reasons.size === 0) style.restore();
		return;
	}
	if (style) {
		style.reasons.add(reason);
		return;
	}
	const styleRows = (rows: readonly string[]) => {
		const background = deletedContextBackground();
		return rows.map((line) => {
			if (!line || line.includes("\x1b_G") || line.includes("\x1b]1337;File=")) return line;
			// Reapply the background after embedded ANSI styles, preserving
			// foreground colors, hyperlinks, and unstruck padding.
			const styled = line.replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))|[^\x1b]+/g, (span) =>
				span.startsWith("\x1b")
					? span
					: background + span.replace(/\S(?:.*\S)?/u, (text) => `\x1b[9m${text}\x1b[29m`),
			);
			return `${styled}\x1b[49m`;
		});
	};
	const restore =
		component instanceof Markdown && component.canStreamRows()
			? decorateRenderMethod<typeof RENDER_CHUNKS, RenderChunks>(component, RENDER_CHUNKS, (rows) =>
					rows.map(styleRows),
				)
			: decorateRenderMethod(component, "render", styleRows);
	component[deletedContextStyle] = {
		reasons: new Set([reason]),
		restore() {
			restore();
			delete component[deletedContextStyle];
		},
	};
}
function decorateRenderMethod<Key extends PropertyKey, Rows>(
	component: Record<Key, (width: number) => Rows>,
	method: Key,
	decorate: (rows: Rows) => Rows,
): () => void {
	const render = component[method];
	const ownMethod = Object.hasOwn(component, method);
	component[method] = (width) => decorate(render.call(component, width));
	return () => {
		if (ownMethod) component[method] = render;
		else Reflect.deleteProperty(component, method);
	};
}

function softenResponseBackground(ansi: string, strength: number, darkIndex: number, lightIndex: number): string {
	const rgb = /^\x1b\[48;2;(\d+);(\d+);(\d+)m$/.exec(ansi);
	if (rgb) {
		const [r, g, b] = rgb.slice(1).map(Number);
		const base = 0.2126 * r + 0.7152 * g + 0.0722 * b >= 128 ? 255 : 0;
		const blend = (channel: number) => Math.round(base + (channel - base) * strength);
		return `\x1b[48;2;${blend(r)};${blend(g)};${blend(b)}m`;
	}
	const indexed = /^\x1b\[48;5;(\d+)m$/.exec(ansi);
	if (!indexed || Number(indexed[1]) < 16) return ansi;
	const index = Number(indexed[1]);
	const cube = [0, 95, 135, 175, 215, 255];
	const offset = index - 16;
	const light =
		index >= 232
			? index >= 244
			: 0.2126 * cube[Math.floor(offset / 36)] +
					0.7152 * cube[Math.floor(offset / 6) % 6] +
					0.0722 * cube[offset % 6] >=
				128;
	return `\x1b[48;5;${light ? lightIndex : darkIndex}m`;
}
function responseBackground(color: ThemeBg, strength: number, darkIndex: number, lightIndex: number): Background {
	let source: string | undefined;
	let background = "";
	return (text) => {
		const ansi = theme.getBgAnsi(color);
		if (ansi !== source) {
			source = ansi;
			background = softenResponseBackground(ansi, strength, darkIndex, lightIndex);
		}
		return `${background}${text}\x1b[49m`;
	};
}
const answerBackground: Background = (text) => {
	const color = theme.getColorMode() === "truecolor" ? "\x1b[48;2;0;0;0m" : "\x1b[48;5;16m";
	return `${color}${text}\x1b[49m`;
};
const thinkingBackground = responseBackground("customMessageBg", 0.5, 233, 254);
function responsePadding(background: Background): Component {
	let width: number | undefined;
	let paint: string | undefined;
	let rows: string[] = [];
	return {
		render(columns) {
			const color = background("");
			if (columns !== width || color !== paint) {
				width = columns;
				paint = color;
				rows = [background(" ".repeat(columns))];
				Object.freeze(rows);
			}
			return rows;
		},
		invalidate() {},
	};
}
// Separate padding rows keep the Markdown's incremental rendering enabled.
const answerPadding = responsePadding(answerBackground);
const thinkingPadding = responsePadding(thinkingBackground);
const deletedPadding = responsePadding((text) => `${deletedContextBackground() + text}\x1b[49m`);
function validResponseMetrics(metrics: ResponseBlockMetrics | undefined): metrics is ResponseBlockMetrics {
	return metrics !== undefined && Number.isFinite(metrics.elapsedMs) && metrics.elapsedMs >= 0;
}
function validResponseTokenCount(tokens: unknown): tokens is number {
	return typeof tokens === "number" && Number.isSafeInteger(tokens) && tokens >= 0;
}
function formatResponseElapsed(elapsedMs: number): string {
	return elapsedMs < 1000
		? `${Math.round(elapsedMs)}ms`
		: elapsedMs < 60000
			? `${(elapsedMs / 1000).toFixed(1)}s`
			: `${Math.floor(elapsedMs / 60000)}m ${Math.floor((elapsedMs % 60000) / 1000)}s`;
}
function formatTurnSummary(kind: string, metrics: ResponseTurnMetrics): string {
	const parts = [`${kind} ${formatResponseElapsed(metrics.elapsedMs)}`];
	const generated = !metrics.estimated && validResponseTokenCount(metrics.tokens) ? metrics.tokens : undefined;
	const prefilled =
		metrics.prefillCountScope !== "turn" &&
		!metrics.prefillEstimated &&
		validResponseTokenCount(metrics.prefilledTokens)
			? metrics.prefilledTokens
			: undefined;
	if (generated !== undefined && prefilled !== undefined && validResponseTokenCount(generated + prefilled)) {
		const combined = generated + prefilled;
		parts.push(
			`${combined.toLocaleString("en-GB")} tok (${generated.toLocaleString("en-GB")} generated · ${prefilled.toLocaleString("en-GB")} prefilled)`,
		);
	} else {
		if (generated !== undefined) parts.push(`${generated.toLocaleString("en-GB")} tok generated`);
		if (prefilled !== undefined) parts.push(`${prefilled.toLocaleString("en-GB")} tok prefilled`);
	}
	const phases: string[] = [];
	let accountedMs = 0;
	function addPhase(name: string, ms: number | undefined, estimated?: boolean, partial?: boolean): void {
		if (ms === undefined || !Number.isFinite(ms) || ms < 0) return;
		accountedMs += ms;
		const prefix = estimated ? "~" : partial ? "≥" : "";
		const suffix = estimated && partial ? " (partial)" : "";
		phases.push(`${name} ${prefix}${formatResponseElapsed(ms)}${suffix}`);
	}
	addPhase("generation", metrics.generationMs, metrics.generationEstimated, metrics.generationPartial);
	addPhase("prefill", metrics.prefillMs, false, metrics.prefillPartial);
	addPhase("tools", metrics.toolMs);
	const additionalPhases = [
		["cache restore", metrics.cacheRestoreMs],
		["preempted", metrics.preemptionMs],
		["compaction", metrics.compactionMs],
	] as const;
	const positiveTime = (ms: number | undefined) => (ms !== undefined && Number.isFinite(ms) && ms > 0 ? ms : 0);
	const measuredOverhead = [
		metrics.submissionMs,
		metrics.clientSetupMs,
		metrics.serverSetupMs,
		metrics.admissionMs,
		metrics.requestOverheadMs,
		metrics.responseTailMs,
	].reduce<number>((sum, ms) => sum + positiveTime(ms), 0);
	const additionalMs = additionalPhases.reduce((sum, [, ms]) => sum + positiveTime(ms), 0);
	// Older receipts lack a saved remainder. Subtract delivery and the other
	// measured phases before assigning the remainder to overhead.
	const savedOther =
		metrics.unattributedMs !== undefined && Number.isFinite(metrics.unattributedMs) && metrics.unattributedMs >= 0;
	const other = positiveTime(
		savedOther ? metrics.unattributedMs : metrics.elapsedMs - accountedMs - measuredOverhead - additionalMs,
	);
	const overhead = measuredOverhead + other;
	const overheadEstimated =
		(positiveTime(metrics.requestOverheadMs) > 0 && metrics.requestOverheadEstimated) ||
		(positiveTime(metrics.responseTailMs) > 0 && metrics.responseTailEstimated) ||
		(other > 0 && (savedOther ? metrics.unattributedEstimated : metrics.generationEstimated));
	if (Math.round(overhead) > 0) addPhase("overhead", overhead, overheadEstimated);
	for (const [name, ms] of additionalPhases) {
		if (positiveTime(ms) > 0) addPhase(name, ms);
	}
	const excess = accountedMs - metrics.elapsedMs;
	if (Number.isFinite(excess) && Math.round(excess) > 0) {
		phases.push(`phases exceed total by ${formatResponseElapsed(excess)}`);
	}
	if (phases.length) parts[0] += ` (${phases.join(" · ")})`;
	if (metrics.completedAt !== undefined && Number.isSafeInteger(metrics.completedAt)) {
		const iso = new Date(metrics.completedAt).toJSON();
		if (iso) parts.push(iso.slice(0, -5).replace("T", " "));
	}
	return parts.join(" · ");
}
export function formatStoppedResponse(receipt: unknown): string | undefined {
	const total = receipt as ResponseTurnMetrics | undefined;
	if (!total || !validResponseMetrics(total)) return undefined;
	if (total.stopped === true || total.terminalReason === "aborted") return formatTurnSummary("Stopped", total);
	if (total.terminalReason === "length") return formatTurnSummary("Limit reached", total);
	if (total.terminalReason === "error") return formatTurnSummary("Failed", total);
}
export function styleStoppedResponse(label: string, background = answerBackground): string {
	const base = theme.getBgAnsi(background === thinkingBackground ? "toolPendingBg" : "customMessageBg");
	const light = softenResponseBackground(base, 0, 16, 255);
	const color =
		theme.getColorMode() === "truecolor"
			? light === "\x1b[48;2;255;255;255m"
				? "38;2;135;98;40"
				: "38;2;177;141;85"
			: light === "\x1b[48;5;255m"
				? "38;5;94"
				: "38;5;137";
	return `\x1b[${color}m${label}\x1b[39m`;
}
function isStreamCompactionInterruption(
	message: AssistantMessage,
): message is AssistantMessage & { errorMessage: string } {
	return (
		message.stopReason === "aborted" &&
		message.provider === "qwen-r9700" &&
		message.api === "openai-completions" &&
		message.model === "qwen3.8-27b-uncensored-mxfp4-public-snapshot-candidate" &&
		message.errorMessage === "Interrupted for automatic context compaction."
	);
}
/**
 * A Markdown block of the last update. The next update reuses it at the same position for the same kind of content, so
 * a streamed answer keeps the blocks it already rendered, also once the stream ends.
 */
interface MarkdownSlot {
	kind: "text" | "thinking";
	markdown: Markdown;
}

/**
 * Component that renders a complete assistant message
 */
export class AssistantMessageComponent extends Container {
	private contentContainer: Container;
	private hideThinkingBlock: boolean;
	private markdownTheme: MarkdownTheme;
	private hiddenThinkingLabel: string;
	private outputPad: number;
	private markdownTransformers: readonly MarkdownTransformer[];
	lastMessage?: AssistantMessage;
	private hasToolCalls = false;
	private isStreaming = false;
	private pendingContent?: AssistantMessage;
	private messageId?: string;
	private timestamp?: string;
	private thinkingVisibilityOverrides = new Map<number, boolean>();
	private markdownSlots: MarkdownSlot[] = [];
	private zoneLines?: { source: readonly string[]; lines: string[] };

	private thinkingMarkdown = new Map<number, Markdown>();
	private thinkingFirstChunks = new WeakMap<readonly string[], string[]>();
	private firstBlock: TranscriptKind = "answer";
	transcriptEnd: TranscriptKind = "answer";

	get transcriptStart(): TranscriptKind {
		this.flushPendingContent();
		return this.firstBlock;
	}

	private markBlock(kind: TranscriptKind): void {
		if (!this.contentContainer.children.length) this.firstBlock = kind;
		this.transcriptEnd = kind;
	}

	private addNotice(message: string, kind: "error" | "status" = "error"): void {
		this.markBlock(kind);
		this.contentContainer.separateChildren = separateResponseBlocks;
		this.contentContainer.addChild(transcriptBlock(new Text(message, this.outputPad, 0), kind));
	}
	private declare replayedTurnTotal: ResponseTurnMetrics | undefined;
	private declare contextMessageExcluded: boolean | undefined;
	private declare contextThinkingExcluded: boolean | undefined;
	private declare contextDeletedBlocks: Set<number> | undefined;
	private declare scrollbackSourceKeys: Map<string, object> | undefined;
	private declare streamingTextBlocks: Map<number, Markdown> | undefined;
	private declare streamingTextMode: "plain" | "mermaid" | undefined;
	private declare streamingPadding: number | undefined;

	constructor(
		message?: AssistantMessage,
		hideThinkingBlock = false,
		markdownTheme = getMarkdownTheme(),
		hiddenThinkingLabel = "Thinking...",
		outputPad = 1,
		markdownTransformers: readonly MarkdownTransformer[] = [],
		messageId?: string,
		timestamp?: string,
		replayedTurnTotal?: ResponseTurnMetrics,
	) {
		super();

		this.replayedTurnTotal = replayedTurnTotal;
		this.hideThinkingBlock = hideThinkingBlock;
		this.markdownTheme = markdownTheme;
		this.hiddenThinkingLabel = hiddenThinkingLabel;
		this.outputPad = outputPad;
		this.markdownTransformers = markdownTransformers;
		this.messageId = messageId;
		this.timestamp = timestamp;

		// Container for text/thinking content
		this.contentContainer = new Container();
		this.addChild(this.contentContainer);

		if (message) {
			this.updateContent(message);
		}
	}

	override invalidate(): void {
		super.invalidate();
		if (this.lastMessage) {
			this.updateContent(this.lastMessage);
		}
	}

	setHideThinkingBlock(hide: boolean): void {
		this.hideThinkingBlock = hide;
		this.thinkingVisibilityOverrides.clear();
		if (this.lastMessage) {
			this.updateContent(this.lastMessage);
		}
	}

	setHiddenThinkingLabel(label: string): void {
		this.hiddenThinkingLabel = label;
		if (this.lastMessage) {
			this.updateContent(this.lastMessage);
		}
	}

	setOutputPad(padding: number): void {
		this.outputPad = padding;
		// Markdown takes its padding at construction.
		this.markdownSlots = [];
		if (this.lastMessage) {
			this.updateContent(this.lastMessage);
		}
	}

	setContextSelection(part: "message" | "thinking", excluded: boolean): void {
		const field = part === "message" ? "contextMessageExcluded" : "contextThinkingExcluded";
		if (excluded === (this[field] === true)) return;
		this[field] = excluded;
		if (this.lastMessage) this.updateContent(this.lastMessage);
	}
	isContextBlockExcluded(index: number, type: "text" | "thinking" | "toolCall"): boolean {
		return (
			this.contextMessageExcluded === true ||
			this.contextDeletedBlocks?.has(index) === true ||
			(type === "thinking" && this.contextThinkingExcluded === true)
		);
	}
	setContextBlockDeleted(index: number, deleted: boolean): void {
		if (deleted === (this.contextDeletedBlocks?.has(index) === true)) return;
		this.contextDeletedBlocks ??= new Set();
		if (deleted) this.contextDeletedBlocks.add(index);
		else this.contextDeletedBlocks.delete(index);
		if (this.lastMessage) this.updateContent(this.lastMessage);
	}
	private markScrollbackSource(
		component: Markdown & { [SCROLLBACK_SOURCE]?: { key: object; text: string; streaming: boolean } },
		block: string,
		text: string,
		streaming: boolean,
	): void {
		if (!streaming && !this.scrollbackSourceKeys) return;
		this.scrollbackSourceKeys ??= new Map();
		let key = this.scrollbackSourceKeys.get(block);
		if (!key) {
			key = {};
			this.scrollbackSourceKeys.set(block, key);
		}
		component[SCROLLBACK_SOURCE] = { key, text, streaming };
	}
	private addResponseMetrics(
		metrics: ResponseTurnMetrics | undefined,
		background: Background,
		kind: string,
		deleted = false,
	): Text | undefined {
		if (!validResponseMetrics(metrics)) return;
		const stopped = kind === "Stopped";
		const reasoning = background === thinkingBackground;
		let label = `${kind} ${formatResponseElapsed(metrics.elapsedMs)}`;
		if (kind === "Total" || stopped) {
			label = formatTurnSummary(kind, metrics);
		} else if (!stopped && metrics.exact === true && validResponseTokenCount(metrics.tokens)) {
			label += ` · ${metrics.tokens.toLocaleString("en-GB")} tok`;
		}
		this.contentContainer.addChild(deleted ? deletedPadding : reasoning ? thinkingPadding : answerPadding);
		const color = stopped ? styleStoppedResponse(label, background) : theme.fg("muted", label);
		const footer = new Text(color, this.outputPad, 0, background);
		if (deleted) markDeletedContext(footer);
		this.contentContainer.addChild(footer);
		return footer;
	}
	override render(width: number): readonly string[] {
		this.flushPendingContent();
		const lines = super.render(width);
		if (this.hasToolCalls || lines.length === 0) {
			return lines;
		}

		// Container output is shared across frames; copy it once per change instead of mutating it.
		if (this.zoneLines?.source !== lines) {
			const zoned = [...lines];
			zoned[0] = OSC133_ZONE_START + zoned[0];
			zoned[zoned.length - 1] = OSC133_ZONE_END + OSC133_ZONE_FINAL + zoned[zoned.length - 1];
			this.zoneLines = { source: lines, lines: zoned };
		}
		return this.zoneLines.lines;
	}

	override [RENDER_CHUNKS](width: number): readonly (readonly string[])[] {
		this.flushPendingContent();
		const renderChunks = this.contentContainer[RENDER_CHUNKS];
		if (!renderChunks) return [this.render(width)];
		const chunks = renderChunks.call(this.contentContainer, width).filter((rows) => rows.length > 0);
		if (this.hasToolCalls || chunks.length === 0) return chunks;
		if (chunks.length === 1) {
			const rows = chunks[0].slice();
			rows[0] = OSC133_ZONE_START + rows[0];
			rows[rows.length - 1] = OSC133_ZONE_END + OSC133_ZONE_FINAL + rows[rows.length - 1];
			return [rows];
		}
		// A completed prefix retains its identity through the OSC 133 decoration.
		// The final marker belongs to the changing tail.
		const first = chunks[0];
		let decorated = this.thinkingFirstChunks.get(first);
		if (!decorated) {
			const rows = first.slice();
			rows[0] = OSC133_ZONE_START + rows[0];
			decorated = rows;
			Object.freeze(decorated);
			if (Object.isFrozen(first)) this.thinkingFirstChunks.set(first, decorated);
		}
		chunks[0] = decorated;
		const last = chunks[chunks.length - 1].slice();
		last[last.length - 1] = OSC133_ZONE_END + OSC133_ZONE_FINAL + last[last.length - 1];
		chunks[chunks.length - 1] = last;
		return chunks;
	}
	updateContent(message: AssistantMessage, isStreaming = this.isStreaming): void {
		this.lastMessage = message;
		this.isStreaming = isStreaming;
		// Each partial contains the whole message. A terminal frame only needs the latest one.
		this.pendingContent = isStreaming ? message : undefined;
		if (!isStreaming) this.rebuildContent(message);
	}

	private flushPendingContent(): void {
		if (!this.pendingContent) return;
		const message = this.pendingContent;
		this.pendingContent = undefined;
		this.rebuildContent(message);
	}

	private rebuildContent(message: AssistantMessage): void {
		const isStreaming = this.isStreaming;
		const previousThinking = this.thinkingMarkdown;
		this.thinkingMarkdown = new Map();
		const answerBg = answerBackground;
		const thinkingBg = thinkingBackground;
		const responseMetrics = message.qwenResponseMetrics;
		const hasToolCalls = message.content.some((block) => block.type === "toolCall");
		const total = isStreaming ? undefined : (this.replayedTurnTotal ?? responseMetrics?.total);
		const stopped =
			total?.stopped === true &&
			validResponseMetrics(total) &&
			message.stopReason === "aborted" &&
			!isStreamCompactionInterruption(message);
		let lastStoppedBlock = -1;
		let lastAnswer = -1;
		if (stopped || (total?.stopped !== true && validResponseMetrics(total))) {
			for (let index = message.content.length - 1; index >= 0; index--) {
				const block = message.content[index];
				if (block.type === "text" && block.text.trim()) {
					if (stopped) lastStoppedBlock = index;
					else lastAnswer = index;
					break;
				}
				if (stopped && block.type === "thinking" && block.thinking.trim()) {
					lastStoppedBlock = index;
					break;
				}
			}
		}
		const blockMetrics = new Map<number, ResponseBlockMetrics>();
		if (Array.isArray(responseMetrics?.blocks)) {
			for (const block of responseMetrics.blocks) {
				if (
					Number.isSafeInteger(block?.index) &&
					block.index >= 0 &&
					block.index < message.content.length &&
					validResponseMetrics(block)
				) {
					blockMetrics.set(block.index, block);
				}
			}
		}
		const textMode = isStreaming ? streamingMarkdownMode(this.markdownTransformers, "assistant") : undefined;
		const canReusePadding = this.streamingPadding === this.outputPad;
		const previousText =
			canReusePadding && this.streamingTextMode === textMode ? this.streamingTextBlocks : undefined;
		this.streamingTextMode = textMode;
		this.streamingPadding = this.outputPad;
		this.streamingTextBlocks = textMode === undefined ? undefined : new Map();
		// Clear content container
		this.contentContainer.clear();
		this.contentContainer.separateChildren = undefined;
		this.firstBlock = this.transcriptEnd = "answer";
		const previousSlots = this.markdownSlots;
		this.markdownSlots = [];
		const markdownBlock = (kind: MarkdownSlot["kind"], text: string, create: () => Markdown): Markdown => {
			const slot = previousSlots[this.markdownSlots.length];
			const markdown = slot?.kind === kind ? slot.markdown : create();
			markdown.setText(text);
			this.markdownSlots.push({ kind, markdown });
			return markdown;
		};

		// The response cards supply their own tinted padding.

		// Render content in order
		let thinkingRunIndex = 0;
		for (let i = 0; i < message.content.length; i++) {
			const content = message.content[i];
			if (content.type === "text" && content.text.trim()) {
				this.markBlock("answer");
				// Set paddingY=0 to avoid extra spacing before tool executions
				const text = content.text.trim();
				let component = previousText?.get(i);
				if (this.streamingTextBlocks && component) {
					component.setStreamingText(text);
				} else {
					const transform = createMarkdownTransform(
						"assistant",
						() => this.isStreaming,
						this.markdownTransformers,
						this.messageId,
						this.timestamp,
					);
					const options =
						textMode === undefined
							? { transform }
							: {
									streamingAppend: true,
									streamMode: textMode,
									streamingTransform:
										textMode === "mermaid" && transform ? streamingMermaidTransform(transform) : undefined,
								};
					const style = answerBg ? { bgColor: answerBg } : undefined;
					const create = () => new Markdown(text, this.outputPad, 0, this.markdownTheme, style, options);
					component = textMode === undefined ? markdownBlock("text", text, create) : create();
				}
				this.streamingTextBlocks?.set(i, component);
				this.markScrollbackSource(component, `answer:${i}`, text, isStreaming);
				const deleted = this.isContextBlockExcluded(i, "text");
				markDeletedContext(component, deleted);
				this.contentContainer.addChild(deleted ? deletedPadding : answerPadding);
				this.contentContainer.addChild(component);
				this.addResponseMetrics(blockMetrics.get(i), answerBg, hasToolCalls ? "Commentary" : "Answer", deleted);
				if (i === lastAnswer) {
					if (this.addResponseMetrics(total, answerBg, "Total")) this.transcriptEnd = "total";
				} else if (i !== lastStoppedBlock) this.contentContainer.addChild(deleted ? deletedPadding : answerPadding);
			} else if (content.type === "thinking") {
				const thinkingStart = i;
				const deleted = this.isContextBlockExcluded(thinkingStart, "thinking");
				const thinkingBlocks: string[] = [];
				const thinkingMetrics: (ResponseBlockMetrics | undefined)[] = [];
				for (; i < message.content.length; i++) {
					const thinkingContent = message.content[i];
					if (thinkingContent.type !== "thinking" || deleted !== this.isContextBlockExcluded(i, "thinking")) {
						break;
					}
					const thinking = thinkingContent.thinking.trim();
					if (thinking) {
						thinkingBlocks.push(thinking);
						thinkingMetrics.push(blockMetrics.get(i));
					}
				}
				i--;

				if (thinkingBlocks.length === 0) {
					continue;
				}

				const runIndex = thinkingRunIndex++;
				const hidden = this.thinkingVisibilityOverrides.get(runIndex) ?? this.hideThinkingBlock;
				if (hidden && !this.hiddenThinkingLabel.trim()) continue;

				this.markBlock("reasoning");
				this.contentContainer.addChild(deleted ? deletedPadding : thinkingPadding);

				if (hidden) {
					// Show one static label for each run of thinking blocks when hidden.
					const placeholder = new Text(
						theme.italic(theme.fg("thinkingText", this.hiddenThinkingLabel)),
						this.outputPad,
						0,
						thinkingBg,
					);
					if (deleted) markDeletedContext(placeholder);
					this.contentContainer.addChild(placeholder);
				} else {
					const text = thinkingBlocks.join("\n\n");
					const incremental = streamingMarkdownMode(this.markdownTransformers, "assistant-thinking") !== undefined;
					let component = canReusePadding ? previousThinking.get(thinkingStart) : undefined;
					if (component && component.canStreamRows() === incremental) {
						if (incremental) component.setStreamingText(text);
						// Custom transforms see every displayed update, but unchanged transformed
						// blocks can retain their Markdown tokenization and styled rows.
						else component.setText(text);
					} else {
						component = new Markdown(
							text,
							this.outputPad,
							0,
							this.markdownTheme,
							{
								color: (text) => theme.fg("thinkingText", text),
								italic: true,
								bgColor: thinkingBg,
							},
							incremental
								? {
										streamingAppend: true,
									}
								: {
										transform: createMarkdownTransform(
											"assistant-thinking",
											() => this.isStreaming,
											this.markdownTransformers,
											this.messageId,
											this.timestamp,
										),
									},
						);
					}
					this.thinkingMarkdown.set(thinkingStart, component);
					this.markScrollbackSource(component, `thinking:${thinkingStart}`, text, isStreaming);
					markDeletedContext(component, deleted);
					this.contentContainer.addChild(component);
				}
				if (thinkingMetrics.every((item): item is ResponseBlockMetrics => Boolean(item))) {
					const elapsedMs = thinkingMetrics.reduce((sum, item) => sum + item.elapsedMs, 0);
					const exact = thinkingMetrics.every(
						(item) => item.exact === true && validResponseTokenCount(item.tokens),
					);
					const tokens = exact ? thinkingMetrics.reduce((sum, item) => sum + (item.tokens ?? 0), 0) : undefined;
					this.addResponseMetrics({ elapsedMs, tokens, exact }, thinkingBg, "Reasoning", deleted);
				}
				if (!stopped || i < lastStoppedBlock)
					this.contentContainer.addChild(deleted ? deletedPadding : thinkingPadding);
			}
		}

		// Show incomplete or failed response notices after the rendered blocks.
		// For aborted/error tool calls, tool execution components show the error.
		// Length stops can happen before a tool call is complete, so surface them here too.
		this.hasToolCalls = hasToolCalls;
		if (message.stopReason === "length") {
			this.addNotice(theme.fg("error", "Response was truncated before completion."));
		} else if (isStreamCompactionInterruption(message)) {
			this.addNotice(theme.fg("dim", message.errorMessage), "status");
		} else if (stopped) {
			const background = message.content[lastStoppedBlock]?.type === "thinking" ? thinkingBg : answerBg;
			this.markBlock("stopped");
			this.addResponseMetrics(total, background, "Stopped");
			if (lastStoppedBlock >= 0) {
				this.contentContainer.addChild(background === thinkingBg ? thinkingPadding : answerPadding);
			}
		} else if (!hasToolCalls) {
			if (message.stopReason === "aborted") {
				const abortMessage =
					message.errorMessage && message.errorMessage !== "Request was aborted"
						? message.errorMessage
						: "Operation aborted";
				this.addNotice(theme.fg("error", abortMessage.trimEnd()));
			} else if (message.stopReason === "error") {
				const errorMsg = message.errorMessage?.trimEnd() || "Unknown error";
				this.addNotice(theme.fg("error", `Error: ${errorMsg}`));
			}
		}
	}
}
