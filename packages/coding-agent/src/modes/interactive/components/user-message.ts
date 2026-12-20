import type { UserMessage } from "@earendil-works/pi-ai";
import { Box, Container, Markdown, type MarkdownTheme, Spacer, Text } from "@earendil-works/pi-tui";
import type { MarkdownTransformer } from "../../../core/extensions/types.ts";
import { getMarkdownTheme, theme } from "../theme/theme.ts";
import { createMarkdownTransform } from "./markdown-transform.ts";

const OSC133_ZONE_START = "\x1b]133;A\x07";
const OSC133_ZONE_END = "\x1b]133;B\x07";
const OSC133_ZONE_FINAL = "\x1b]133;C\x07";

export interface QueryPrefillReceipt {
	tokens: number;
	prefillMs?: number;
	prefillScope?: "prompt" | "batch";
	overheadMs?: number;
}

function fmtDuration(ms: number): string {
	return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function isQueryDuration(ms: unknown): ms is number {
	return typeof ms === "number" && Number.isFinite(ms) && ms >= 0;
}

export function mergeQueryPrefill(
	current: QueryPrefillReceipt | undefined,
	row: QueryPrefillReceipt,
): QueryPrefillReceipt {
	const { tokens } = row;
	if (current && current.tokens !== tokens) return current;
	const prefillMs = current?.prefillMs ?? (isQueryDuration(row.prefillMs) ? row.prefillMs : undefined);
	const prefillScope =
		current?.prefillScope ??
		(row.prefillMs === prefillMs &&
		prefillMs !== undefined &&
		(row.prefillScope === "prompt" || row.prefillScope === "batch")
			? row.prefillScope
			: undefined);
	const overheadMs = current?.overheadMs ?? (isQueryDuration(row.overheadMs) ? row.overheadMs : undefined);
	if (
		current &&
		prefillMs === current.prefillMs &&
		prefillScope === current.prefillScope &&
		overheadMs === current.overheadMs
	) {
		return current;
	}
	return { tokens, prefillMs, prefillScope, overheadMs };
}

export function addQueryPrefillFooter(
	box: Box,
	{ tokens, prefillMs, prefillScope, overheadMs }: QueryPrefillReceipt,
): void {
	let timing = "";
	if (tokens > 0 && isQueryDuration(prefillMs)) {
		const scope = prefillScope ? ` (${prefillScope})` : "";
		timing = ` in ${fmtDuration(prefillMs)}${scope}`;
	}
	const overhead = isQueryDuration(overheadMs) ? ` · ${fmtDuration(overheadMs)} overhead` : "";
	box.addChild(new Spacer(1));
	box.addChild(
		new Text(
			theme.fg("muted", `Message · ${tokens.toLocaleString("en-US")} tok prefilled${timing}${overhead}`),
			0,
			0,
		),
	);
}

/**
 * Component that renders a user message
 */
export class UserMessageComponent extends Container {
	readonly transcriptStart = "user";
	declare userMessageSource: UserMessage | undefined;
	private text: string;
	private markdownTheme: MarkdownTheme;
	private outputPad: number;
	private markdownTransformers: readonly MarkdownTransformer[];
	private messageId?: string;
	private timestamp?: string;
	private zoneLines?: { source: readonly string[]; lines: string[] };
	private declare queryPrefill: QueryPrefillReceipt | undefined;

	constructor(
		text: string,
		markdownTheme: MarkdownTheme = getMarkdownTheme(),
		outputPad = 1,
		markdownTransformers: readonly MarkdownTransformer[] = [],
		messageId?: string,
		timestamp?: string,
	) {
		super();
		this.text = text;
		this.markdownTheme = markdownTheme;
		this.outputPad = outputPad;
		this.markdownTransformers = markdownTransformers;
		this.messageId = messageId;
		this.timestamp = timestamp;
		this.rebuild();
	}

	setOutputPad(padding: number): void {
		this.outputPad = padding;
		this.rebuild();
	}

	setQueryPrefill(row: QueryPrefillReceipt): void {
		const receipt = mergeQueryPrefill(this.queryPrefill, row);
		if (receipt === this.queryPrefill) return;
		this.queryPrefill = receipt;
		this.rebuild();
	}

	private rebuild(): void {
		this.clear();
		const background = (content: string) => theme.bg("userMessageBg", content);
		const contentBox = this.queryPrefill ? new Box(this.outputPad, 1, background) : undefined;
		const markdown = new Markdown(
			this.text,
			contentBox ? 0 : this.outputPad,
			contentBox ? 0 : 1,
			this.markdownTheme,
			{
				color: (content: string) => theme.fg("userMessageText", content),
				bgColor: contentBox ? undefined : background,
			},
			{
				preserveOrderedListMarkers: true,
				preserveBackslashEscapes: true,
				transform: createMarkdownTransform(
					"user",
					() => false,
					this.markdownTransformers,
					this.messageId,
					this.timestamp,
				),
			},
		);
		if (contentBox && this.queryPrefill) {
			contentBox.addChild(markdown);
			addQueryPrefillFooter(contentBox, this.queryPrefill);
			this.addChild(contentBox);
		} else {
			this.addChild(markdown);
		}
	}

	override render(width: number): readonly string[] {
		const lines = super.render(width);
		if (lines.length === 0) {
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
}
