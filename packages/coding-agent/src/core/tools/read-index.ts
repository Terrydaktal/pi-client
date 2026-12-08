import { isUtf8 } from "node:buffer";
import { type BigIntStats, constants } from "node:fs";
import { type FileHandle, open, stat } from "node:fs/promises";
import { TextDecoder } from "node:util";
import { detectSupportedImageMimeType, IMAGE_TYPE_SNIFF_BYTES } from "../../utils/mime.ts";
import type { SelectedLines } from "./read.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateHead } from "./truncate.ts";

const MIN_BYTES = 1024 * 1024;
const MAX_BYTES = 1024 * 1024 * 1024;
const SCAN_BYTES = 512 * 1024;
const MAX_ANCHORS = 32768;
const MAX_CACHED_FILES = 8;

interface LineIndex {
	totalLines: number;
	stride: number;
	offsets: Uint32Array;
	endsWithNewline: boolean;
	/** The first line of a suffix whose decoded byte count equals its file size on disk. */
	rawFrom?: number;
}

interface ScannedPage {
	index: LineIndex;
	selection: SelectedLines;
}

interface PendingIndex {
	offset: number;
	limit: number | undefined;
	controller: AbortController;
	promise: Promise<ScannedPage | undefined>;
	waiters: number;
}

const knownIndexes = new Map<string, LineIndex>();
const pendingIndexes = new Map<string, PendingIndex>();

function fileVersion(info: BigIntStats): string {
	return `${info.dev}:${info.ino}:${info.size}:${info.ctimeNs}:${info.mtimeNs}`;
}

async function withStableFile<T>(
	path: string,
	version: string,
	read: (file: FileHandle) => Promise<T | undefined>,
): Promise<T | undefined> {
	// A path that was just a regular file can now refer to a FIFO.
	const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
	try {
		if (fileVersion(await file.stat({ bigint: true })) !== version) return undefined;
		const result = await read(file);
		if (
			result === undefined ||
			fileVersion(await file.stat({ bigint: true })) !== version ||
			fileVersion(await stat(path, { bigint: true })) !== version
		) {
			return undefined;
		}
		return result;
	} finally {
		await file.close();
	}
}

/** Validate UTF-8 without decoding the whole file, carrying up to three bytes between reads. */
class Utf8Check {
	valid = true;
	private tail: Buffer | undefined;

	check(chunk: Buffer, last: boolean) {
		if (!this.valid) return;
		let end = chunk.length;
		if (!last) {
			while (end > 0 && end > chunk.length - 3 && (chunk[end - 1] & 0xc0) === 0x80) end--;
			if (end > 0 && chunk[end - 1] >= 0xc2) end--;
		}
		let start = 0;
		if (this.tail) {
			while (start < end && start < 3 && (chunk[start] & 0xc0) === 0x80) start++;
			this.valid = isUtf8(Buffer.concat([this.tail, chunk.subarray(0, start)]));
		}
		this.valid = this.valid && isUtf8(chunk.subarray(start, end));
		this.tail = end === chunk.length ? undefined : Buffer.from(chunk.subarray(end));
	}
}

/** Read an output page and optionally build the sparse index in the same pass. */
async function scanPage(
	file: FileHandle,
	size: number,
	index: LineIndex | undefined,
	offset: number,
	limit: number | undefined,
	signal: AbortSignal | undefined,
): Promise<ScannedPage | undefined> {
	if (index && offset > index.totalLines) {
		return {
			index,
			selection: { totalFileLines: index.totalLines, truncation: truncateHead(""), firstLineBytes: 0 },
		};
	}
	// Each index holds at most 128 KiB of anchors, even if every byte is a newline.
	const stride = index?.stride ?? Math.max(128, Math.ceil((size + 1) / MAX_ANCHORS));
	const slot = index ? Math.floor((offset - 1) / stride) : 0;
	const offsets = index?.offsets ?? new Uint32Array(1 + Math.floor(size / stride));
	let line = slot * stride + 1;
	let position = offsets[slot];
	let nextAnchor = stride;
	let pageStart = line === offset ? position : undefined;
	let pageEnd = size;
	let firstNewline: number | undefined;
	let endsWithNewline = index?.endsWithNewline ?? false;
	const utf8 = index ? undefined : new Utf8Check();
	// The first pass can use raw counts if UTF-8 validation succeeds. If it fails,
	// the same anchors let us revisit just the bytes needed for the selected page.
	const rawCounts = !index || offset >= (index.rawFrom ?? Infinity);
	const requestedEnd = limit === undefined ? Infinity : offset + limit - 1;
	const scanEnd = limit === undefined && rawCounts ? offset + DEFAULT_MAX_LINES : requestedEnd;
	const buffer = Buffer.allocUnsafe(index ? 32 * 1024 : SCAN_BYTES);
	const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
	let prefix = "";
	let decodedBytes = 0;
	let firstLineBytes = 0;
	let foundFirstLine = false;
	let trailingNewline = false;
	const collect = (text: string) => {
		if (!text) return;
		if (!rawCounts) {
			decodedBytes += Buffer.byteLength(text);
			if (!foundFirstLine) {
				const newline = text.indexOf("\n");
				firstLineBytes += Buffer.byteLength(newline < 0 ? text : text.slice(0, newline));
				foundFirstLine = newline >= 0;
			}
		}
		// Enough decoded text for truncateHead to hit either cap, including multibyte text.
		if (prefix.length <= DEFAULT_MAX_BYTES) prefix += text.slice(0, DEFAULT_MAX_BYTES + 1 - prefix.length);
	};
	let bytesPerLine = 1;
	while (position < size) {
		signal?.throwIfAborted();
		const { bytesRead } = await file.read(buffer, 0, Math.min(size - position, buffer.length), position);
		if (!bytesRead) return undefined;
		const chunk = buffer.subarray(0, bytesRead);
		const last = position + bytesRead === size;
		if (last) endsWithNewline = chunk[bytesRead - 1] === 10;
		if (!index && position === 0 && detectSupportedImageMimeType(chunk.subarray(0, IMAGE_TYPE_SNIFF_BYTES))) {
			return undefined;
		}
		utf8?.check(chunk, last);
		const previousLine = line;
		// A byte loop handles dense rows. Native search skips gaps in longer rows.
		// Latin-1 gives string search byte offsets without decoding UTF-8.
		const dense = bytesPerLine < 24;
		const text = !dense && bytesPerLine < 384 ? chunk.toString("latin1") : undefined;
		let start = line >= offset && line <= scanEnd ? 0 : bytesRead;
		let stop = bytesRead;
		let cursor = 0;
		while (cursor < bytesRead) {
			if (dense) {
				while (cursor < bytesRead && chunk[cursor] !== 10) cursor++;
				if (cursor === bytesRead) break;
			} else {
				cursor = text === undefined ? chunk.indexOf(10, cursor) : text.indexOf("\n", cursor);
				if (cursor === -1) break;
			}
			if (!index && line === nextAnchor) {
				offsets[line / stride] = position + cursor + 1;
				nextAnchor += stride;
			}
			if (line === offset) firstNewline = position + cursor;
			if (line++ === scanEnd) {
				stop = cursor;
				if (limit !== undefined) pageEnd = position + cursor;
				if (index) break;
			}
			if (line === offset) {
				start = cursor + 1;
				pageStart = position + start;
			}
			cursor++;
		}
		bytesPerLine = bytesRead / Math.max(1, line - previousLine);
		if (stop > start) {
			if (!rawCounts || prefix.length <= DEFAULT_MAX_BYTES) {
				collect(decoder.decode(chunk.subarray(start, stop), { stream: true }));
			}
			trailingNewline = chunk[stop - 1] === 10;
		}
		if (index && line > scanEnd) break;
		position += bytesRead;
	}
	collect(decoder.decode());
	let updated = index ?? { totalLines: line, stride, offsets, endsWithNewline };
	if (utf8?.valid) updated.rawFrom = 1;
	if (utf8 && !utf8.valid && offset <= updated.totalLines) {
		return scanPage(file, size, updated, offset, limit, signal);
	}

	const totalFileLines = updated.totalLines;
	const selectedLines = Math.max(0, Math.min(requestedEnd, totalFileLines) - offset + 1);
	if (pageStart !== undefined) {
		if (rawCounts) {
			decodedBytes = pageEnd - pageStart;
			firstLineBytes = (firstNewline ?? size) - pageStart;
			if (limit === undefined) trailingNewline = decodedBytes > 0 && updated.endsWithNewline;
		} else if (limit === undefined && decodedBytes === size - pageStart) {
			updated = { ...updated, rawFrom: Math.min(updated.rawFrom ?? Infinity, offset) };
		}
	}
	// Preserve an extra line for truncateHead if the retained prefix ends at a delimiter.
	if (decodedBytes > Buffer.byteLength(prefix) && prefix.endsWith("\n")) prefix += "x";
	const truncation = {
		...truncateHead(prefix),
		totalLines: decodedBytes === 0 ? 0 : selectedLines - Number(trailingNewline),
		totalBytes: decodedBytes,
	};
	return { index: updated, selection: { totalFileLines, truncation, firstLineBytes } };
}

function rememberIndex(version: string, index: LineIndex) {
	knownIndexes.delete(version);
	if (knownIndexes.size >= MAX_CACHED_FILES) {
		const oldest = knownIndexes.keys().next();
		if (!oldest.done) knownIndexes.delete(oldest.value);
	}
	knownIndexes.set(version, index);
}

async function waitForIndex(version: string, pending: PendingIndex, signal: AbortSignal | undefined) {
	pending.waiters++;
	let onAbort: (() => void) | undefined;
	try {
		const aborted =
			signal &&
			new Promise<never>((_resolve, reject) => {
				onAbort = () => reject(signal.reason);
				signal.addEventListener("abort", onAbort, { once: true });
				if (signal.aborted) onAbort();
			});
		return await (aborted ? Promise.race([pending.promise, aborted]) : pending.promise);
	} finally {
		if (onAbort) signal?.removeEventListener("abort", onAbort);
		// The build owns its descriptor and continues as long as a caller still needs it.
		if (--pending.waiters === 0 && pendingIndexes.get(version) === pending) pending.controller.abort();
	}
}

/** Try the sparse index for local, regular files in a range supported by the fast path. */
export async function readIndexedLines(
	path: string,
	offset: number,
	limit: number | undefined,
	signal: AbortSignal | undefined,
): Promise<SelectedLines | undefined> {
	if (
		!Number.isSafeInteger(offset) ||
		offset < 1 ||
		(limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > DEFAULT_MAX_LINES))
	) {
		return undefined;
	}
	try {
		signal?.throwIfAborted();
		const info = await stat(path, { bigint: true });
		if (!info.isFile() || info.size < MIN_BYTES || info.size > MAX_BYTES) return undefined;
		signal?.throwIfAborted();
		const size = Number(info.size);
		const version = fileVersion(info);
		let index = knownIndexes.get(version);
		if (!index) {
			let pending = pendingIndexes.get(version);
			if (!pending || pending.controller.signal.aborted) {
				const controller = new AbortController();
				const promise = withStableFile(path, version, (file) =>
					scanPage(file, size, undefined, offset, limit, controller.signal),
				)
					.then((page) => {
						if (page && !controller.signal.aborted) rememberIndex(version, page.index);
						return page;
					})
					.finally(() => {
						if (pendingIndexes.get(version)?.controller === controller) pendingIndexes.delete(version);
					});
				pending = { offset, limit, controller, promise, waiters: 0 };
				pendingIndexes.set(version, pending);
			}
			const page = await waitForIndex(version, pending, signal);
			if (!page) return undefined;
			signal?.throwIfAborted();
			if (offset === pending.offset && limit === pending.limit) {
				// Another pathname may have joined a build for the same inode.
				return fileVersion(await stat(path, { bigint: true })) === version ? page.selection : undefined;
			}
			index = page.index;
		}
		const page = await withStableFile(path, version, (file) => scanPage(file, size, index, offset, limit, signal));
		signal?.throwIfAborted();
		if (page) {
			// Concurrent reads can each discover a raw suffix. Keep the earliest start.
			const current = knownIndexes.get(version);
			const rawFrom = Math.min(page.index.rawFrom ?? Infinity, current?.rawFrom ?? Infinity);
			rememberIndex(version, { ...page.index, rawFrom });
		}
		return page?.selection;
	} catch {
		if (signal?.aborted) throw new Error("Operation aborted");
		// Let the ordinary reader handle path changes, unusual file types and read failures.
		return undefined;
	}
}
