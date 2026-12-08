// Stream bounded pages from large text files and retain sparse newline offsets.
// The SDK still handles possible images and paths outside this fast path.
import { isUtf8 } from "node:buffer";
import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";

const MIN_BYTES = 1024 * 1024;
const MAX_BYTES = 1024 * 1024 * 1024;
const READ_BYTES = 256 * 1024;
const MAX_ANCHORS = 32768;
const entries = new Map();

function sameFile(left, right) {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size &&
    left.ctimeNs === right.ctimeNs && left.mtimeNs === right.mtimeNs;
}

function possibleImage(buffer, bytesRead) {
  return bytesRead < 4 ||
    buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff ||
    buffer.readUInt32BE(0) === 0x89504e47 ||
    /^(?:GIF|RIFF|BM)/.test(buffer.toString("latin1", 0, 4));
}

async function scanPage(file, size, index, offset, limit, signal, maxBytes) {
  // Even a file made entirely of newline bytes uses at most 128 KiB of anchors.
  const stride = index?.stride ?? Math.max(128, Math.ceil((size + 1) / MAX_ANCHORS));
  const slot = index ? Math.floor((offset - 1) / stride) : 0;
  const offsets = index?.offsets ?? new Uint32Array(1 + Math.floor(size / stride));
  let line = slot * stride + 1, position = offsets[slot];
  let pageStart = line === offset ? position : undefined;
  let endsLF = index?.endsLF;
  let validUtf8 = !index && limit !== undefined;
  let incompleteUtf8;
  // A suffix whose UTF-8 decoded length equalled its raw length can use file
  // offsets for later default-page byte counts. Malformed sequences may expand
  // to U+FFFD and need the streaming count instead.
  const knownSuffix = limit === undefined && offset >= (index?.rawFrom ?? Infinity);
  const end = limit !== undefined ? offset + limit - 1 : knownSuffix ? offset + 2000 : Infinity;
  const buffer = Buffer.allocUnsafe(index ? 32 * 1024 : READ_BYTES);
  const decoder = new StringDecoder("utf8");
  let prefix = "", totalBytes = 0, firstLineBytes = 0, foundFirstLine = false, trailingNewline = false;
  const collect = (text) => {
    if (!text) return;
    totalBytes += Buffer.byteLength(text);
    if (!foundFirstLine) {
      const newline = text.indexOf("\n");
      firstLineBytes += Buffer.byteLength(newline < 0 ? text : text.slice(0, newline));
      foundFirstLine = newline >= 0;
    }
    // A prefix of this many code units forces the same output cap even for
    // multibyte text. The complete line and byte counts are tracked separately.
    if (prefix.length <= maxBytes) prefix += text.slice(0, maxBytes + 1 - prefix.length);
    trailingNewline = text.endsWith("\n");
  };

  while (position < size) {
    signal?.throwIfAborted();
    const { bytesRead } = await file.read(buffer, 0, Math.min(size - position, buffer.length), position);
    if (!bytesRead) return;
    if (position + bytesRead === size) endsLF = buffer[bytesRead - 1] === 10;
    if (!index && position === 0 && possibleImage(buffer, bytesRead)) return;
    if (validUtf8) {
      const chunk = buffer.subarray(0, bytesRead);
      let end = bytesRead;
      if (position + bytesRead < size) {
        // Keep a possible lead byte and its continuations for the next chunk.
        while (end > 0 && end > bytesRead - 3 && (chunk[end - 1] & 0xc0) === 0x80) end--;
        if (end > 0 && chunk[end - 1] >= 0xc2) end--;
      }
      const body = chunk.subarray(0, end);
      if (incompleteUtf8) {
        let split = 0;
        while (split < body.length && split < 3 && (body[split] & 0xc0) === 0x80) split++;
        validUtf8 = isUtf8(Buffer.concat([incompleteUtf8, body.subarray(0, split)])) && isUtf8(body.subarray(split));
      } else {
        validUtf8 = isUtf8(body);
      }
      incompleteUtf8 = end < bytesRead ? Buffer.from(chunk.subarray(end)) : undefined;
    }
    let start = line >= offset && line <= end ? 0 : bytesRead, stop = bytesRead;
    for (let i = 0; i < bytesRead; i++) {
      if (buffer[i] !== 10) continue;
      if (!index && line % stride === 0) offsets[line / stride] = position + i + 1;
      if (line++ === end) {
        stop = i;
        if (index) break;
      }
      if (line === offset) { start = i + 1; pageStart = position + start; }
    }
    if (stop > start) collect(decoder.write(buffer.subarray(start, stop)));
    if (index && line > end) break;
    position += bytesRead;
  }
  collect(decoder.end());
  let updated = index ?? { total: line, stride, offsets, endsLF };
  if (validUtf8 && !incompleteUtf8) updated.rawFrom = 1;
  if (limit === undefined && pageStart !== undefined) {
    if (knownSuffix) {
      totalBytes = size - pageStart;
      trailingNewline = totalBytes > 0 && endsLF;
    } else if (totalBytes === size - pageStart) {
      updated = { ...updated, rawFrom: Math.min(updated.rawFrom ?? Infinity, offset) };
    }
  }
  return { index: updated, prefix, totalBytes, firstLineBytes, trailingNewline };
}

function formatPage(page, path, offset, limit, sdk) {
  const { prefix, totalBytes, firstLineBytes, trailingNewline } = page;
  const total = page.index.total;
  if (offset > total) throw new Error(`Offset ${offset} is beyond end of file (${total} lines total)`);
  const end = limit === undefined ? total : Math.min(offset + limit - 1, total);
  // If the prefix ends exactly at a delimiter and more content follows, keep
  // truncateHead from treating that delimiter as the end of the selected page.
  const truncatedPrefix = totalBytes > Buffer.byteLength(prefix) && prefix.endsWith("\n") ? prefix + "x" : prefix;
  const truncation = sdk.truncateHead(truncatedPrefix);
  if (!truncation.truncated) {
    const more = end < total ? `\n\n[${total - end} more lines in file. Use offset=${end + 1} to continue.]` : "";
    const text = truncation.content + more;
    return { content: [{ type: "text", text }], details: undefined, structuredContent: text };
  }

  truncation.totalBytes = totalBytes;
  truncation.totalLines = end - offset + 1 - Number(trailingNewline);
  const last = offset + truncation.outputLines - 1;
  const maxSize = sdk.formatSize(sdk.DEFAULT_MAX_BYTES);
  let text;
  if (truncation.firstLineExceedsLimit) {
    text = `[Line ${offset} is ${sdk.formatSize(firstLineBytes)}, exceeds ${maxSize} limit. Use bash: sed -n '${offset}p' ${path} | head -c ${sdk.DEFAULT_MAX_BYTES}]`;
  } else {
    const cap = truncation.truncatedBy === "bytes" ? ` (${maxSize} limit)` : "";
    text = `${truncation.content}\n\n[Showing lines ${offset}-${last} of ${total}${cap}. Use offset=${last + 1} to continue.]`;
  }
  return { content: [{ type: "text", text }], details: { truncation }, structuredContent: text };
}

export async function readIndexedTextPage(params, cwd, signal, sdk) {
  const { path, offset = 1, limit } = params;
  if (typeof path !== "string" || !path || /^[@~]|^file:|[\u00a0\u2000-\u200a\u202f\u205f\u3000]/u.test(path) ||
      !Number.isSafeInteger(offset) || offset < 1 ||
      (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 2000))) return;
  const name = resolve(cwd, path);
  let file, page;
  try {
    signal?.throwIfAborted();
    const info = await stat(name, { bigint: true });
    if (!info.isFile() || info.size < MIN_BYTES || info.size > MAX_BYTES) return;
    const cached = entries.get(name);
    const index = cached && sameFile(cached.info, info) ? cached.index : undefined;
    if (index && offset > index.total) page = { index };
    else {
      file = await open(name, constants.O_RDONLY | constants.O_NONBLOCK);
      if (!sameFile(await file.stat({ bigint: true }), info)) return;
      page = await scanPage(file, Number(info.size), index, offset, limit, signal, sdk.DEFAULT_MAX_BYTES);
      if (!page || !sameFile(await file.stat({ bigint: true }), info) || !sameFile(await stat(name, { bigint: true }), info)) return;
    }
    signal?.throwIfAborted();
    entries.delete(name);
    if (entries.size >= 8) entries.delete(entries.keys().next().value);
    entries.set(name, { info, index: page.index });
  } catch {
    if (signal?.aborted) throw new Error("Operation aborted");
    return; // Native path resolution and unusual file failures keep SDK behavior.
  } finally { await file?.close(); }
  return formatPage(page, path, offset, limit, sdk);
}
