import type { Token, Tokens } from "marked";
import type { Markdown, TableWidths } from "./components/markdown.ts";
import type { Terminal } from "./terminal.ts";
import type { Component } from "./tui.ts";
import { stripTerminalSequences } from "./utils.ts";
import { isImageLine } from "./terminal-image.ts";

export const RENDER_CHUNKS = Symbol.for("pi.tui.renderChunks");
export const EDITOR_ONLY_INPUT = Symbol("editorOnlyInput");
export const SCROLLBACK_SOURCE = Symbol.for("pi.tui.scrollbackSource");
export const SCROLLBACK_TOOL = Symbol.for("pi.tui.scrollbackTool");
export type RenderChunks = ReadonlyArray<readonly string[]>;

export type ScrollbackSource = { key: object; text: string; streaming: boolean };
export type ScrollbackReceipt = {
  kind?: "tool" | "shell" | "write";
  args?: Readonly<Record<string, unknown>>;
  editPreviewPath?: string | null;
  expanded?: boolean;
  complete?: boolean;
  pending?: boolean;
  output?: unknown;
  message?: string;
  call?: string;
  result?: string;
  batch?: string;
};

type Renderable = Component & {
  [RENDER_CHUNKS]?(width: number): RenderChunks;
  [SCROLLBACK_SOURCE]?: ScrollbackSource;
  [SCROLLBACK_TOOL]?(): ScrollbackReceipt | undefined;
  setQueryPrefill?: unknown;
  queryPrefill?: unknown;
  children?: Renderable[];
};
type MarkdownSource = Markdown & Renderable;
type FrozenSource = { text: string; chunks: RenderChunks };
type SourcePin = { pinned?: FrozenSource; tableWidths?: TableWidths };
export type ScrollbackPins = Map<object, SourcePin>;
type SourceSnapshot = SourcePin & {
  component: MarkdownSource;
  continuation?: MarkdownSource;
  closedTableBoundary?: boolean;
  text: string;
  streaming: boolean;
  chunks: RenderChunks;
  row: number;
  width: number;
  render: Component["render"];
  renderChunks: Renderable[typeof RENDER_CHUNKS];
};
export type ScrollbackSources = Map<object, SourceSnapshot>;
type CardSnapshot = ScrollbackReceipt & { chunks: RenderChunks; row: number; end: number };
export type ScrollbackCards = Map<Component, CardSnapshot>;
export type OutputRootSnapshot = {
  component: Component;
  chunks: RenderChunks;
  row: number;
  end: number;
  sources: ScrollbackSources;
  cards: ScrollbackCards;
};
export type LayoutOutputSnapshot = { root: Component; width: number; height: number; rows: Map<number, readonly string[]> };
type LayoutCapture = LayoutOutputSnapshot & { reuse?: Map<number, readonly string[]>; reused?: boolean };
type FrameCapture = {
  previous?: ScrollbackSources;
  pins?: ScrollbackPins;
  sources: ScrollbackSources;
  cards: ScrollbackCards;
  row: number;
  outputRoot?: Component;
  previousOutputRoot?: OutputRootSnapshot;
  reuseOutputRoot?: OutputRootSnapshot;
  outputRootSnapshot?: OutputRootSnapshot;
  appendBudget?: number;
  reusedOutput?: boolean;
  hasPendingAppend?: boolean;
};
type RenderScreen = Component & {
  hasOverlayEntries: boolean;
  previousWidth: number;
  previousHeight: number;
  previousScrollbackSources?: ScrollbackSources;
  previousLogicalLines?: string[];
  previousLines: string[];
  previousOutputRoot?: OutputRootSnapshot;
  previousRenderChunks?: RenderChunks;
  previousKittyImageIds: ReadonlySet<number>;
  outputDeferredRoot?: Component;
  renderingNow: boolean;
  reuseQueuedOutput: boolean;
  reuseEditorOutput: boolean;
  terminal: Terminal;
  requestRender(): void;
};
type LayoutCaptureHost = {
  outputDeferredRoot?: Component;
  previousLayoutOutput?: LayoutOutputSnapshot;
  reuseQueuedOutput: boolean;
  canReuseLayoutOutput: boolean;
  requestRender(): void;
};
let capture: FrameCapture | undefined;
let layoutOutput: LayoutCapture | undefined;

function componentRows(component: Renderable, width: number): RenderChunks {
  return typeof component[RENDER_CHUNKS] === "function"
	? component[RENDER_CHUNKS](width)
	: [component.render(width)];
}

export function renderOutputComponent(component: Component, width: number): readonly string[] {
  if (layoutOutput?.root !== component) return component.render(width);
  let lines = layoutOutput.rows.get(width);
  if (lines) return lines;
  const previous = layoutOutput.reuse?.get(width);
  lines = previous ?? component.render(width).slice();
  layoutOutput.reused ||= Boolean(previous);
  layoutOutput.rows.set(width, lines);
  return lines;
}

export function captureLayoutOutput<T>(tui: LayoutCaptureHost, width: number, height: number, draw: () => T): T {
  const root = tui.outputDeferredRoot;
  if (!root) return draw();
  const previous = tui.previousLayoutOutput;
  const canReuse = tui.reuseQueuedOutput && tui.canReuseLayoutOutput && previous && root === previous.root &&
	width === previous.width && height === previous.height;
  const saved = layoutOutput;
  layoutOutput = { root, width, height, rows: new Map(), reuse: canReuse ? previous.rows : undefined };
  try {
	const result = draw();
	tui.previousLayoutOutput = { root, width, height, rows: layoutOutput.rows };
	if (layoutOutput.reused) tui.requestRender();
	return result;
  } finally {
	layoutOutput = saved;
  }
}

function containsTable(token: Token): boolean {
  if (token.type === "table") return true;
  if (token.type === "list") return (token as Tokens.List).items.some((item) => item.tokens?.some(containsTable));
  return token.type === "blockquote" && Boolean((token as Tokens.Blockquote).tokens?.some(containsTable));
}

function tableBoundary(component: Markdown, text: string, offset: number): "open" | "table" | "closed" {
  if (offset <= 0 || offset >= text.length || !text.includes("|")) return "open";
  const normalize = (value: string) => value.replace(/\r\n?/g, "\n").replace(/\t/g, "   ");
  const source = normalize(text);
  const boundary = normalize(text.slice(0, offset)).length;
  const tokens = component.lexMarkdown(text);
  let end = 0;
  let pastBoundary = false;
  for (let i = 0; i < tokens.length; i++) {
	const token = tokens[i];
	if (!pastBoundary) {
	  const start = source.indexOf(token.raw, end);
	  // Some extensions normalize source. Preserve a possible table when
	  // its position cannot be established.
	  if (start < 0) return tokens.some(containsTable) ? "table" : "open";
	  end = start + token.raw.length;
	  if (start < boundary && end <= boundary) continue;
	  if (start < boundary && containsTable(token)) return "table";
	  pastBoundary = true;
	}
	// A blank separator at the root followed by a complete line of the
	// next block closes even a nested list or quote at the pin. A later
	// append can introduce a table only in a subsequent block.
	const following = tokens[i + 1];
	if (token.type === "space" && /\n[ \t]*\n/.test(token.raw) && following &&
		(following.raw.includes("\n") || tokens[i + 2])) return "closed";
  }
  return "open";
}

function canRetainTableWidths(component: Renderable): boolean {
  return !Object.hasOwn(component, "render") && !Object.hasOwn(component, RENDER_CHUNKS);
}

// Context deletion adds a renderer on the Markdown instance and restoration
// removes it. A reused component can therefore paint the same text differently.
function sameSourceRenderer(previous: SourceSnapshot | undefined, component: Renderable): previous is SourceSnapshot {
  return previous !== undefined && previous.render === component.render && previous.renderChunks === component[RENDER_CHUNKS];
}

export const blankRow: readonly string[] = Object.freeze([""]);

// Reserve the row before capturing nested Markdown sources and tool cards.
// A hidden child contributes neither a separator nor a scrollback offset.
export function renderSeparatedChunks(component: Renderable, width: number): RenderChunks {
  const frame = capture;
  if (frame) frame.row++;
  const chunks = renderChunks(component, width);
  if (chunks.some(rows => rows.length)) return [blankRow, ...chunks];
  if (frame) frame.row--;
  return chunks;
}

export function renderChunks(component: Renderable, width: number): RenderChunks {
  const frame = capture;
  if (!frame) return componentRows(component, width);
  if (component === frame.outputRoot) return renderOutputRoot(frame, component, width);
  const row = frame.row;
  const source = component[SCROLLBACK_SOURCE];
  const chunks = source ? renderSource(frame, component as MarkdownSource, width, source, row) : componentRows(component, width);
  frame.row = row + chunks.reduce((total, chunk) => total + chunk.length, 0);
  const tool = component[SCROLLBACK_TOOL]?.();
  if (tool) {
	frame.cards.set(component, { ...tool, chunks, row, end: frame.row });
  } else if (typeof component.setQueryPrefill === "function") {
	const child = component.children?.at(-1);
	// User and skill invocation cards put their exact formatted receipt last.
	const footer = component.queryPrefill ? (child?.children?.at(-1) ?? child) as (Component & { text?: string }) | undefined : undefined;
	const message = footer?.text ? stripTerminalSequences(footer.text) : undefined;
	frame.cards.set(component, { message, chunks, row, end: frame.row });
  }
  return chunks;
}

function renderOutputRoot(frame: FrameCapture, component: Renderable, width: number): RenderChunks {
  const row = frame.row;
  // Reuse only a complete subtree at its previous physical position.
  const saved = frame.reuseOutputRoot;
  if (saved?.component === component && saved.row === row) {
	for (const [key, source] of saved.sources) frame.sources.set(key, source);
	for (const [key, card] of saved.cards) frame.cards.set(key, card);
	frame.row = saved.end;
	frame.outputRootSnapshot = saved;
	frame.reusedOutput = true;
	return saved.chunks;
  }

  const sources = frame.sources;
  const cards = frame.cards;
  frame.sources = new Map();
  frame.cards = new Map();
  try {
	let chunks: RenderChunks = componentRows(component, width).map((rows) =>
	  Object.isFrozen(rows) ? rows : Object.freeze(rows.slice()));
	const cutoff = findOutputAppendCutoff(frame, component, chunks, row);
	if (cutoff !== undefined) {
	  chunks = truncateOutputChunks(chunks, cutoff - row);
	  for (const [key, card] of frame.cards) {
		if (card.row >= cutoff) frame.cards.delete(key);
		else if (card.end > cutoff) {
		  const visible = truncateOutputChunks(card.chunks, cutoff - card.row);
		  frame.cards.set(key, { ...card, end: cutoff, chunks: visible });
		}
	  }
	  frame.hasPendingAppend = true;
	}
	frame.row = row + chunks.reduce((total, rows) => total + rows.length, 0);
	frame.outputRootSnapshot = { component, chunks, row, end: frame.row, sources: frame.sources, cards: frame.cards };
	for (const [key, source] of frame.sources) sources.set(key, source);
	for (const [key, card] of frame.cards) cards.set(key, card);
	return chunks;
  } finally {
	frame.sources = sources;
	frame.cards = cards;
  }
}

function truncateOutputChunks(chunks: RenderChunks, rows: number): RenderChunks {
  const visible = [];
  for (const chunk of chunks) {
	if (rows <= 0) break;
	visible.push(rows < chunk.length ? Object.freeze(chunk.slice(0, rows)) : chunk);
	rows -= chunk.length;
  }
  return visible;
}

function findOutputAppendCutoff(frame: FrameCapture, component: Component, chunks: RenderChunks, row: number): number | undefined {
  const old = frame.previousOutputRoot;
  const budget = frame.appendBudget;
  // Pace ordinary row appends. Images and streamed Markdown must keep their
  // existing atomic placement and source-based scrollback alignment.
  if (!budget || old?.component !== component || old.row !== row || !old.end || frame.pins) return undefined;
  let bytes = 0;
  for (const chunk of chunks) {
	for (let i = Math.max(0, old.end - row); i < chunk.length; i++) {
	  if (isImageLine(chunk[i])) return undefined;
	  bytes += Buffer.byteLength(chunk[i]) + 16;
	  if (row + i > old.end && bytes > budget) {
		const cutoff = row + i;
		for (const source of frame.sources.values()) {
		  const end = source.row + source.chunks.reduce((total, rows) => total + rows.length, 0);
		  if (end > cutoff) return undefined;
		}
		return cutoff;
	  }
	}
	row += chunk.length;
  }
}

function renderSource(frame: FrameCapture, component: MarkdownSource, width: number, source: ScrollbackSource, row: number): RenderChunks {
  const { key, text, streaming } = source;
  const saved = frame.previous?.get(key);
  const previous = sameSourceRenderer(saved, component) ? saved : undefined;
  const requested = frame.pins?.get(key);
  let pinned = requested ? requested.pinned : previous?.pinned;
  let tableWidths = requested ? requested.tableWidths : previous?.tableWidths;
  if (tableWidths && ((previous === undefined || !text.startsWith(previous.text)) || !canRetainTableWidths(component))) tableWidths = undefined;
  // An append can finish a delimiter and turn a previously safe cut into the
  // middle of a table. Discard that pin before building the current frame.
  let closedTableBoundary = false;
  if (pinned) {
	if (previous?.component === component && previous.pinned === pinned &&
		previous.closedTableBoundary && text.startsWith(previous.text)) {
	  closedTableBoundary = true;
	} else if (!text.startsWith(pinned.text)) {
	  pinned = undefined;
	} else if (text !== previous?.text) {
	  const boundary = tableBoundary(component, text, pinned.text.length);
	  if (boundary === "table") pinned = undefined;
	  closedTableBoundary = boundary === "closed";
	}
  }
  if (!pinned && !tableWidths && !streaming && !previous?.streaming) return componentRows(component, width);

  let chunks: RenderChunks;
  let continuation: MarkdownSource | undefined;
  if (pinned) {
	const suffix = text.slice(pinned.text.length);
	if (!suffix.trim()) {
	  chunks = pinned.chunks;
	} else {
	  if (previous?.component === component && previous.pinned === pinned) {
		continuation = previous.continuation;
	  }
	  if (continuation) {
		continuation.setStreamingText(suffix);
	  } else {
		continuation = component.createStreamingContinuation(suffix);
	  }
	  chunks = [...pinned.chunks, ...componentRows(continuation, width)];
	}
  } else if (tableWidths) {
	chunks = [component.renderScrollbackTables(text, width, tableWidths).rows];
  } else {
	chunks = componentRows(component, width);
  }
  frame.sources.set(key, { text, streaming, chunks, pinned, component, continuation, closedTableBoundary, row, width, tableWidths,
	render: component.render, renderChunks: component[RENDER_CHUNKS] });
  return chunks;
}

// A terminal cannot edit archived rows. Freeze the old visual rendering at
// the source offset it actually displayed, then render any new suffix once.
// This avoids trying to align arbitrary Markdown reflow by equal-looking rows.
export function pinScrollbackSources(previous: ScrollbackSources | undefined, sources: ScrollbackSources | undefined, viewportTop: number): ScrollbackPins | undefined {
  if (!previous || !sources) return undefined;
  const pins: ScrollbackPins = new Map();
  for (const [key, current] of sources) {
	const old = previous.get(key);
	if (!sameSourceRenderer(old, current.component) || !current.text.startsWith(old.text) ||
		(current.text === old.text && (!old.streaming || current.streaming))) continue;
	const rows = old.chunks.flat();
	const updated = current.chunks.flat();
	if (!rows.length || rows.every((row, i) => row === updated[i])) continue;
	if (tableBoundary(current.component, current.text, old.text.length) === "table") {
	  if (old.row >= viewportTop || !canRetainTableWidths(current.component)) continue;
	  // Reuse the layout of an actually archived header and render incoming
	  // rows with the original table context, including alignment and styling.
	  const previousLayout = old.component.renderScrollbackTables(old.text, old.width, old.tableWidths);
	  const tableWidths = new Map(old.tableWidths);
	  for (const [table, { row, widths }] of previousLayout.tables) {
		if (old.row + row < viewportTop && rows[row] === previousLayout.rows[row] && rows[row] !== updated[row]) {
		  tableWidths.set(table, widths);
		}
	  }
	  if (tableWidths.size > (old.tableWidths?.size ?? 0)) pins.set(key, { tableWidths });
	} else {
	  pins.set(key, { pinned: { text: old.text, chunks: old.chunks } });
	}
  }
  return pins.size ? pins : undefined;
}

function commonPrefix(chunks: RenderChunks, previousChunks: RenderChunks, limit: number): number {
  let rows = 0;
  for (let i = 0; rows < limit && i < chunks.length && i < previousChunks.length; i++) {
	const current = chunks[i];
	const previous = previousChunks[i];
	const count = Math.min(current.length, previous.length, limit - rows);
	if (current !== previous) {
	  for (let j = 0; j < count; j++) {
		if (current[j] !== previous[j]) return rows + j;
	  }
	}
	rows += count;
	if (current.length !== previous.length) break;
  }
  return rows;
}

function receiptRow(card: CardSnapshot, key: ReceiptKey): number | undefined {
  const label = card[key];
  if (!label) return;
  const prefix = RECEIPTS[key].trimEnd();
  let end = card.end;
  for (let i = card.chunks.length - 1; i >= 0; i--) {
	const rows = card.chunks[i];
	end -= rows.length;
	for (let j = rows.length - 1; j >= 0; j--) {
	  if (!rows[j].includes(prefix)) continue;
	  const line = stripTerminalSequences(rows[j]).trim();
	  if (line.startsWith(prefix) && label.startsWith(line)) return end + j;
	}
  }
}

const RECEIPTS = {
  message: "Message ·",
  call: "Tool Call ",
  result: "Tool Result ",
  batch: "Tool Batch",
} as const;
type ReceiptKey = keyof typeof RECEIPTS;
const receiptKeys = Object.keys(RECEIPTS) as ReceiptKey[];

export type ArchivedCardRange = { before: number; after: number; count: number; editPreview: boolean; receipt: boolean };
type ScrollbackUpdate = { redraw: true } | { redraw?: false; start: number; repaints: ArchivedCardRange[] };

function changedReceipts(old: CardSnapshot, next: CardSnapshot): ReceiptKey[] {
  return receiptKeys.filter((key) => old[key] !== next[key] && next[key]);
}

function archivedReceiptChanged(
  old: CardSnapshot, next: CardSnapshot, receipts: ReceiptKey[],
  oldLines: string[], newLines: string[], archiveEnd: number,
): boolean {
  if (!receipts.length) return false;
  if (old.end <= archiveEnd) return true;
  let couldNotLocate = false;
  for (const key of receipts) {
	const before = receiptRow(old, key);
	const after = receiptRow(next, key);
	if ((before !== undefined && before < archiveEnd) ||
		(after !== undefined && old.row + after - next.row < archiveEnd)) return true;
	couldNotLocate ||= (Boolean(old[key]) && before === undefined) || after === undefined;
  }
  // Very narrow terminals can wrap the label itself. Treat changed archive
  // text as a receipt update when we cannot locate the first physical row.
  if (couldNotLocate) {
	for (let i = 0; i < archiveEnd - old.row; i++) {
	  const before = oldLines[old.row + i];
	  const after = newLines[next.row + i];
	  if (before !== after && (before === undefined || after === undefined ||
		  stripTerminalSequences(before) !== stripTerminalSequences(after))) return true;
	}
  }
  return false;
}

export function sameArchivedEditRow(before: string, after: string, index: number): boolean {
  if (before === after) return true;
  const previous = stripTerminalSequences(before).trimEnd();
  const current = stripTerminalSequences(after).trimEnd();
  if (previous === current) return true;
  // The call box starts with padding, then the heading. A newly discovered
  // path may fill this row, but rows below it must still align.
  const heading = /^ edit(?:_file)?(?: |$)/;
  if (index === 1 && heading.test(previous) && heading.test(current)) return true;
  return /^ (?:Before|After)$/.test(previous) && current === `${previous} 1`;
}

function compareCard(old: CardSnapshot, next: CardSnapshot, archivedWritePrefixMatches: () => boolean): ReceiptKey[] | undefined {
  if (old.kind !== next.kind || old.expanded !== next.expanded) return;
  const receipts = changedReceipts(old, next);
  if (!old.kind) return receipts.length ? receipts : undefined;
  // Argument identity is typical, but the strictly parsed committed call can
  // replace the last streamed snapshot with an equivalent argument object.
  if (old.args !== next.args && (old.kind === "tool" || old.args?.path !== next.args?.path ||
	  old.args?.file_path !== next.args?.file_path ||
	  (old.args?.content !== next.args?.content && !archivedWritePrefixMatches()) ||
	  old.args?.command !== next.args?.command || old.args?.cwd !== next.args?.cwd ||
	  old.args?.timeout !== next.args?.timeout || old.args?.idle_timeout !== next.args?.idle_timeout)) return;
  if (receipts.length || (old.kind !== "tool" && (old.complete !== next.complete || old.pending !== next.pending)) ||
	  (old.kind === "shell" && next.pending && next.expanded && old.output !== next.output)) return receipts;
}

// Terminal scrollback owns the rows above its viewport. Repaint receipts in
// their cards when the original range still fits, or render the canonical frame.
// Verify gaps between the cards so an unrelated edit still gets a redraw.
export function planScrollbackUpdate(
  previous: ScrollbackCards | undefined, current: ScrollbackCards | undefined, oldLines: string[], newLines: string[],
  archiveEnd: number, history: { canRepaint: boolean; physicalLines: string[]; offset: number },
): ScrollbackUpdate | undefined {
  const { canRepaint, physicalLines, offset } = history;
  let oldRow = 0;
  let newRow = 0;
  let changed = false;
  const repaints: ArchivedCardRange[] = [];
  const sameGap = (count: number) => {
	for (let i = 0; i < count; i++) {
	  const old = oldLines[oldRow + i];
	  const next = newLines[newRow + i];
	  if (old !== next && (next === undefined || old?.replace(/\x1b\]133;[ABC]\x07/g, "") !==
		  next.replace(/\x1b\]133;[ABC]\x07/g, ""))) return false;
	}
	return true;
  };
  for (const [component, old] of previous ?? []) {
	if (old.row >= archiveEnd) break;
	const next = current?.get(component);
	if (!next) continue;
	const archivedRows = Math.min(old.end, archiveEnd) - old.row;
	const editFinished = old.editPreviewPath !== undefined && old.expanded === next.expanded &&
	  old.pending === true && next.pending === false;
	const editSettled = editFinished || next.complete === true;
	const editPreview = editFinished || (old.editPreviewPath !== undefined && Boolean(next.editPreviewPath) &&
	  old.expanded === next.expanded && !old.complete &&
	  (old.editPreviewPath !== next.editPreviewPath || editSettled));
	if (editPreview) {
	  // A late path can change syntax and a finished edit replaces the pending
	  // colour. Keep the archive only where its rows align with the new preview.
	  if (next.end - next.row < archivedRows) {
		return editFinished || (editSettled && !canRepaint) ? { redraw: true } : undefined;
	  }
	  for (let i = 0; i < archivedRows; i++) {
		const before = oldLines[old.row + i];
		const after = newLines[next.row + i];
		// A provisional path can already have changed the logical frame. Read the
		// physical archive to catch rows that still carry the pathless preview.
		if (editSettled && !canRepaint && physicalLines[old.row + offset + i] !== after) return { redraw: true };
		if (before === undefined || after === undefined || !sameArchivedEditRow(before, after, i)) {
		  return editFinished ? { redraw: true } : undefined;
		}
	  }
	}
	const receipts = editPreview ? changedReceipts(old, next) : compareCard(old, next, () => {
	  // Coalescing can skip the last partial write frame before completion.
	  // Preserve the archived prefix if the new body still contains its rows.
	  if (old.kind !== "write" || old.complete || old.end <= archiveEnd ||
		  typeof old.args?.content !== "string" || typeof next.args?.content !== "string" ||
		  !next.args.content.startsWith(old.args.content)) return false;
	  for (let i = 0; i < archiveEnd - old.row; i++) {
		const before = oldLines[old.row + i];
		const after = newLines[next.row + i];
		if (before !== after && (before === undefined || after === undefined ||
			stripTerminalSequences(before) !== stripTerminalSequences(after))) {
		  return false;
		}
	  }
	  return true;
	});
	if (!receipts) continue;
	const gap = old.row - oldRow;
	if (gap !== next.row - newRow || !sameGap(gap)) return editFinished ? { redraw: true } : undefined;
	changed = true;
	const receipt = archivedReceiptChanged(old, next, receipts, oldLines, newLines, archiveEnd);
	// A missing footer or one that gained wrapped rows can shift the following
	// cards. A fixed-size history repaint cannot safely make that change.
	const resized = old.end - old.row !== next.end - next.row;
	if ((receipt && (!canRepaint || resized)) || (editFinished && resized && old.end <= archiveEnd)) {
	  return { redraw: true };
	}
	// Path fragments can arrive in separate frames. Repaint once the tool call
	// settles so two requests never race to replace the same archived heading.
	if (receipt || (editPreview && editSettled) ||
		(old.kind === "write" && old.pending && !next.pending && next.output !== undefined)) {
	  const count = Math.min(archivedRows, next.end - next.row);
	  if (count > 0) {
		const previous = repaints.at(-1);
		// Adjacent timing updates can share one command and one unique anchor.
		if (receipt && !editPreview && previous?.receipt && !previous.editPreview &&
			previous.before + previous.count === old.row && previous.after + previous.count === next.row &&
			previous.count + count <= 256) previous.count += count;
		else repaints.push({ before: old.row, after: next.row, count, editPreview, receipt });
	  }
	}
	if (old.end > archiveEnd) {
	  return { start: Math.min(next.end, next.row + archiveEnd - old.row), repaints };
	}
	oldRow = old.end;
	newRow = next.end;
  }
  const remainder = archiveEnd - oldRow;
  if (changed && sameGap(remainder)) return { start: newRow + remainder, repaints };
}

export function prepareScreenFrame(tui: RenderScreen, width: number, height: number, pins?: ScrollbackPins) {
  if (tui.hasOverlayEntries) {
	return { prefixSource: undefined, tail: tui.render(width), chunks: undefined, reusedPrefix: 0, sources: undefined };
  }

  const sameSize = tui.previousWidth === width && tui.previousHeight === height;
  const previous = sameSize ? tui.previousScrollbackSources : undefined;
  const priorCapture = capture;
  const sources: ScrollbackSources = new Map();
  const cards: ScrollbackCards = new Map();
  const frame: FrameCapture = {
	previous, pins, sources, cards, row: 0,
	outputRoot: tui.outputDeferredRoot,
	previousOutputRoot: sameSize && tui.previousLines.length ? tui.previousOutputRoot : undefined,
	appendBudget: !tui.renderingNow && !tui.previousKittyImageIds.size ? tui.terminal?.outputAppendBudget : undefined,
	reuseOutputRoot: (tui.reuseEditorOutput || tui.reuseQueuedOutput) &&
	  sameSize && tui.previousLines.length && !pins && !tui.previousKittyImageIds.size
	  ? tui.previousOutputRoot : undefined,
  };
  let rendered: RenderChunks;
  capture = frame;
  try {
	rendered = renderChunks(tui, width);
  } finally {
	capture = priorCapture;
  }
  if ((frame.reusedOutput && !tui.reuseEditorOutput) || frame.hasPendingAppend) tui.requestRender();
  // Only opt in when a component provides immutable, potentially reusable rows.
  // Snapshot any mutable rows so a custom component may safely reuse its array.
  const chunks = rendered.some(Object.isFrozen)
	? rendered.map((rows) => Object.isFrozen(rows) ? rows : rows.slice())
	: undefined;
  // A late change can shift the logical transcript relative to the physical
  // scrollback. Chunk indexes follow the logical rows in that case.
  const previousLines = tui.previousLogicalLines ?? tui.previousLines;
  let reusedPrefix = 0;
  if (chunks && tui.previousRenderChunks && tui.previousWidth === width &&
	  tui.previousHeight === height && tui.previousKittyImageIds.size === 0) {
	const rowCount = chunks.reduce((total, rows) => total + rows.length, 0);
	// Cursor extraction removes a marker in the visible viewport. Keep both
	// the previous and current viewport raw, even if no content changed there.
	const limit = Math.max(0, Math.min(previousLines.length, rowCount) - height);
	reusedPrefix = commonPrefix(chunks, tui.previousRenderChunks, limit);
  }

  const tail: string[] = [];
  let row = 0;
  for (const chunk of rendered) {
	for (let i = Math.max(0, reusedPrefix - row); i < chunk.length; i++) {
	  tail.push(chunk[i]);
	}
	row += chunk.length;
  }
  return { prefixSource: previousLines, tail, chunks, reusedPrefix, sources, cards, outputRootSnapshot: frame.outputRootSnapshot };
}
