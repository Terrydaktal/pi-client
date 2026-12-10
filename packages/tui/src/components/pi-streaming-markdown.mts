import type { Token, Tokens } from "marked";
import type { Markdown } from "./markdown.ts";
import type { RenderChunks } from "../pi-streaming-screen.mts";

// Incremental row cache for Pi's append-only Markdown display.
const ROWS_PER_CHUNK = 128;
const PROSE_START = /^\p{L}/u;
const PROSE_END = /[\p{L}\p{N}\p{M}.,!?;:'")%…‘’“”。，！？：；、]$/u;
const PROSE_BODY = /^[\p{L}\p{N}\p{M} ,.!?;:'"()/%+=–—…‘’“”。，！？：；、-]+$/u;
const PROSE_IN_PROGRESS = /^[\p{L}\p{N}\p{M} ,.!?;:'"()/%+=–—…‘’“”。，！？：；、*-]+$/u;
const CLOSED_BOLD = /(?<= )\*\*[\p{L}\p{N}\p{M}]+(?: +[\p{L}\p{N}\p{M}]+)*\*\*(?= )/gu;
const BARE_URL = /www\.|:\//i;
const LIST_BATCH = 16;
const ITEM_WITH_CONTENT = /^ {0,3}(?:[-+*]|\d{1,9}[.)]) +\S/;

function independentLine(line: string) {
	return PROSE_START.test(line) && PROSE_END.test(line) && !BARE_URL.test(line)
		&& PROSE_BODY.test(line.replace(CLOSED_BOLD, "text"));
}

function unfinishedProse(line: string) {
	return PROSE_START.test(line) && !BARE_URL.test(line) && PROSE_IN_PROGRESS.test(line);
}

class RowChunks {
	chunks: Array<readonly string[]> = [];
	pending: string[] = [];

	append(lines: readonly string[]) {
		for (const line of lines) {
			this.pending.push(line);
			if (this.pending.length === ROWS_PER_CHUNK) {
				this.chunks.push(Object.freeze(this.pending));
				this.pending = [];
			}
		}
	}

	appendChunks(other: RowChunks) {
		if (this.pending.length && other.chunks.length) {
			this.chunks.push(Object.freeze(this.pending));
			this.pending = [];
		}
		for (const rows of other.chunks) {
			this.chunks.push(rows);
		}
		this.append(other.pending);
	}

	view(): RenderChunks {
		return this.pending.length
			? [...this.chunks, Object.freeze(this.pending.slice())]
			: this.chunks.slice();
	}
}

export class StreamingMarkdownRows {
	private width = -1;
	private text?: string;
	private sealed = new RowChunks();
	private offset = 0;
	private canonical = false;
	private prose = new RowChunks();
	private proseOffset = 0;
	private proseRejected = false;
	private list?: { offset: number; start: Tokens.List["start"]; rows: RowChunks };
	private rendered: RenderChunks = [];

	private readonly markdown: Markdown;

	constructor(markdown: Markdown) {
		this.markdown = markdown;
	}

	reset(width: number) {
		this.width = width;
		this.text = undefined;
		this.sealed = new RowChunks();
		this.offset = 0;
		this.canonical = false;
		this.list = undefined;
		this.resetProse();
	}

	resetProse() {
		this.prose = new RowChunks();
		this.proseOffset = this.offset;
		this.proseRejected = false;
	}

	rows(tokens: readonly Token[]) {
		return this.markdown.renderMarkdownTokens(tokens, this.width);
	}

	markdownRows(text: string) {
		return text.trim()
			? this.rows(this.markdown.lexMarkdown(text))
			: [];
	}

	// Lines with no open inline constructs can be wrapped independently. A
	// later Setext underline or other continuation can still change the root
	// paragraph, so keep these rows reversible until a true blank separator.
	renderProse(text: string): RenderChunks | undefined {
		if (this.proseRejected) return undefined;
		const from = this.proseOffset;
		let end = from;
		let blank = false;
		for (let newline = text.indexOf("\n", end); newline !== -1; newline = text.indexOf("\n", end)) {
			const line = text.slice(end, newline);
			if (!line && end > this.offset) {
				blank = true;
				break;
			}
			if (!independentLine(line)) {
				this.resetProse();
				this.proseRejected = true;
				return undefined;
			}
			end = newline + 1;
		}
		const tail = text.slice(end);
		if (!blank && tail && !unfinishedProse(tail)) {
			this.resetProse();
			this.proseRejected = true;
			return undefined;
		}
		if (end > from) {
			this.prose.append(this.markdownRows(text.slice(from, end - 1)));
			this.proseOffset = end;
		}
		if (blank) {
			this.sealed.appendChunks(this.prose);
			// Lex the separator with the following block. Its blank row stays
			// mutable while more consecutive newlines arrive.
			this.offset = end - 1;
			this.resetProse();
			this.proseRejected = true;
			return undefined;
		}
		return [...this.prose.view(), Object.freeze(this.markdownRows(tail))];
	}

	// Keep completed items reversible. A blank line can make the whole list
	// loose, and a later link definition can change even its first item.
	private renderTightList(tokens: readonly Token[], source: string): RenderChunks | undefined {
		const token = tokens[0];
		if (tokens.length !== 1 || token?.type !== "list" || token.loose) return undefined;
		// Marked can replace trailing horizontal whitespace with a newline.
		if (token.raw !== source && token.raw.trimEnd() !== source.trimEnd()) return undefined;
		const list = token as Tokens.List;
		if (!this.list && list.items.length < LIST_BATCH) return undefined;
		const state = this.list ?? { offset: this.offset, start: list.start, rows: new RowChunks() };
		let items = list.items;
		// Keep a real item at the boundary. A partial "-" at EOF might yet
		// become a thematic break and belongs to the ordinary block parser.
		if (items.length >= LIST_BATCH && ITEM_WITH_CONTENT.test(items[items.length - 1].raw)) {
			const prefix = items.slice(0, -1);
			const raw = prefix.map((item) => item.raw).join("");
			if (raw.endsWith("\n") && source.startsWith(raw) && source.startsWith(items[items.length - 1].raw, raw.length)) {
				state.rows.append(this.markdown.renderStreamingList(list, prefix, state.start, this.width));
				state.offset += raw.length;
				if (typeof state.start === "number") state.start += prefix.length;
				this.list = state;
				items = items.slice(-1);
			}
		}
		if (!this.list) return undefined;
		return [...state.rows.view(), Object.freeze(this.markdown.renderStreamingList(list, items, state.start, this.width))];
	}

	renderBlocks(text: string): RenderChunks {
		if (this.list) {
			const tail = text.slice(this.list.offset);
			const tokens = this.markdown.lexMarkdown(tail);
			const rows = !Object.keys(tokens.links).length && this.renderTightList(tokens, tail);
			if (rows) return rows;
			this.list = undefined;
		}
		const remainder = text.slice(this.offset);
		const tokens = this.markdown.lexMarkdown(remainder);
		if (Object.keys(tokens.links).length) {
			// Link definitions can resolve inline references in any earlier
			// block. Use the original whole-document parsing in that case.
			this.reset(this.width);
			this.canonical = true;
			return [Object.freeze(this.markdownRows(text))];
		}
		let cut = 0;
		let blockCount = 0;
		if (tokens.map((token) => token.raw).join("") === remainder) {
			let end = 0;
			tokens.forEach((token, index) => {
				end += token.raw.length;
				const following = tokens[index + 1];
				// A complete first line of a following root block proves a
				// list, table, fence or quote before the separator has ended.
				if (token.type === "space" && /\n[ \t]*\n/.test(token.raw)
					&& following && following.type !== "space"
					&& remainder.indexOf("\n", end) !== -1) {
					cut = end;
					blockCount = index + 1;
				}
			});
		}
		if (blockCount) {
			this.sealed.append(this.rows(tokens.slice(0, blockCount)));
			this.offset += cut;
			this.resetProse();
		}
		const tail = tokens.slice(blockCount);
		return this.renderTightList(tail, text.slice(this.offset)) ?? [Object.freeze(this.rows(tail))];
	}

	render(text: string, width: number): RenderChunks {
		if (width === this.width && text === this.text) return this.rendered;
		if (width !== this.width || this.text !== undefined && text.slice(0, this.text.length) !== this.text) {
			this.reset(width);
		}
		let tail: RenderChunks = [];
		if (!text.trim()) {
			tail = [];
		} else if (this.canonical) {
			tail = [Object.freeze(this.markdownRows(text))];
		} else {
			tail = this.renderProse(text) ?? this.renderBlocks(text);
		}
		this.text = text;
		this.rendered = [...this.sealed.view(), ...tail].filter((lines) => lines.length);
		return this.rendered;
	}
}
