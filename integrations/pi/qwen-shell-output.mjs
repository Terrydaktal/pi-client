// Keep the terminal-facing representation separate from the exact byte stream.
// A seekable per-channel transcript lets CR replace even a multi-megabyte line.
import { createHash } from "node:crypto";
import { closeSync, ftruncate, ftruncateSync, mkdtempSync, openSync, read, readSync, renameSync, rmSync, writeSync } from "node:fs";
import { open, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const DEFAULT_MAX_BYTES = 50 * 1024;
const DEFAULT_MAX_LINES = 2000;
const MARKER = "[... output truncated ...]";
const TRANSCRIPT_CHUNK_BYTES = 256 * 1024;
const readChunk = promisify(read);
const truncate = promisify(ftruncate);

function writeAll(fd, buffer, position) {
  for (let written = 0; written < buffer.length;) {
    const n = writeSync(fd, buffer, written, buffer.length - written, position + written);
    if (n === 0) throw new Error("Shell output capture could not write its log");
    written += n;
  }
}

// Ordinary output stays in memory. Large output spills to a private, exclusive
// file. The logical length can shrink when a progress line gets overwritten.
class Capture {
  constructor(capacity, pathFor, name) {
    this.memory = Buffer.allocUnsafe(capacity);
    this.pathFor = pathFor;
    this.name = name;
    this.length = 0;
  }

  persist() {
    if (this.fd === undefined) {
      this.path = this.pathFor(this.name);
      this.fd = openSync(this.path, "wx+", 0o600);
      writeAll(this.fd, this.memory.subarray(0, this.length), 0);
      this.memory = undefined;
    }
    return this.path;
  }

  append(bytes) {
    if (this.memory && this.length + bytes.length > this.memory.length) this.persist();
    if (this.memory) bytes.copy(this.memory, this.length);
    else writeAll(this.fd, bytes, this.length);
    this.length += bytes.length;
  }

  read(start = 0, length = this.length - start) {
    if (this.memory) return this.memory.subarray(start, start + length);
    const bytes = Buffer.allocUnsafe(length);
    for (let offset = 0; offset < length;) {
      const n = readSync(this.fd, bytes, offset, length - offset, start + offset);
      if (n === 0) throw new Error("Shell output capture ended prematurely");
      offset += n;
    }
    return bytes;
  }

  close() {
    if (this.fd !== undefined) closeSync(this.fd);
    this.fd = undefined;
    this.memory = undefined;
  }
}

const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;

// ECMA-48 strings (OSC, DCS, SOS, PM, APC), CSI, and ordinary ESC sequences
// can span any number of pipe reads. Never buffer their payload or expose it in
// a partial result. Each pipe has independent decoder and terminal state.
class Channel {
  constructor(capture) {
    this.capture = capture;
    this.decoder = new TextDecoder();
    this.state = "text";
    this.lineStart = 0;
    this.newlines = 0;
    this.afterCR = false;
  }

  get lines() {
    return this.newlines + Number(this.capture.length > this.lineStart);
  }

  printable(text) {
    // Normalize the common CRLF case in bulk before handling progress rewrites.
    for (const [i, part] of text.replaceAll("\r\n", "\n").split("\r").entries()) {
      if (i) this.afterCR = true;
      if (!part) continue;
      if (this.afterCR && part[0] !== "\n") this.capture.length = this.lineStart;
      this.afterCR = false;
      const bytes = Buffer.from(part);
      this.capture.append(bytes);
      const lastLF = bytes.lastIndexOf(10);
      if (lastLF < 0) continue;
      this.lineStart = this.capture.length - bytes.length + lastLF + 1;
      for (let lf = bytes.indexOf(10); lf !== -1; lf = bytes.indexOf(10, lf + 1)) this.newlines++;
    }
  }

  decode(data) {
    const text = data === undefined ? this.decoder.decode() : this.decoder.decode(data, { stream: true });
    let i = 0;
    const visible = [];
    while (i < text.length) {
      if (this.state === "text") {
        CONTROL.lastIndex = i;
        const match = CONTROL.exec(text);
        const stop = match ? match.index : text.length;
        if (stop > i) visible.push(text.slice(i, stop));
        if (!match) break;
        i = stop;
      }
      const char = text[i++];
      const code = char.charCodeAt(0);
      if (this.state === "osc" || this.state === "string") {
        if (code === 0x9c || (this.stringEsc && char === "\\") || (this.state === "osc" && code === 7)) {
          this.state = "text";
        }
        this.stringEsc = code === 27;
      } else if (code === 27) {
        this.state = "esc";
      } else if (code === 0x9b || (this.state === "esc" && char === "[")) {
        this.state = "csi";
      } else if (code === 0x9d || (this.state === "esc" && char === "]")) {
        this.state = "osc";
        this.stringEsc = false;
      } else if ([0x90, 0x98, 0x9e, 0x9f].includes(code) || (this.state === "esc" && "PX^_".includes(char))) {
        this.state = "string";
        this.stringEsc = false;
      } else if (this.state === "csi") {
        if ((code >= 0x40 && code <= 0x7e) || code === 0x18 || code === 0x1a) this.state = "text";
      } else if (this.state === "esc" || this.state === "intermediate") {
        this.state = code >= 0x20 && code <= 0x2f ? "intermediate" : "text";
      }
    }
    if (visible.length) this.printable(visible.join(""));
  }
}

function splitBudget(left, right, budget) {
  if (left + right <= budget) {
    const extra = Math.floor((budget - left - right) / 2);
    return [left + extra, budget - left - extra];
  }
  const half = Math.floor(budget / 2);
  if (left <= half) return [left, budget - left];
  if (right <= budget - half) return [budget - right, right];
  return [half, budget - half];
}

function boundaryText(capture, bytes, lines, head) {
  if (!bytes || !lines) return "";
  const size = Math.min(capture.length, bytes);
  const data = capture.read(head ? 0 : capture.length - size, size);
  let start = 0;
  let end = size;
  if (head) {
    // The byte just outside the selection tells us whether it splits a code point.
    if (size < capture.length && (capture.read(size, 1)[0] & 0xc0) === 0x80) {
      while (end && (data[--end] & 0xc0) === 0x80) { /* skip to lead byte */ }
    }
    for (let i = data.indexOf(10); i >= 0 && i < end; i = data.indexOf(10, i + 1)) {
      if (--lines === 0) { end = i + 1; break; }
    }
  } else {
    while (start < end && (data[start] & 0xc0) === 0x80) start++;
    // A terminal LF belongs to its preceding line.
    for (let i = end - 2; i >= start; i--) {
      if (data[i] === 10 && --lines === 0) { start = i + 1; break; }
    }
  }
  return data.toString("utf8", start, end);
}

function preview(channel, byteLimit, lineLimit) {
  const { capture } = channel;
  if (capture.length <= byteLimit && channel.lines <= lineLimit) return capture.read().toString("utf8");
  const bytes = Math.max(0, byteLimit - Buffer.byteLength(MARKER) - 2);
  // The byte and line budgets are independent. A single overlong line can
  // still show both ends, even when it has no LF.
  const lines = Math.max(0, lineLimit - 1);
  const byBytes = capture.length > bytes;
  const byLines = channel.lines > lines && channel.lines > 1;
  const headBytes = byBytes ? Math.ceil(bytes / 5) : bytes;
  const headLines = byLines ? (lines === 1 ? 0 : Math.ceil(lines / 5)) : Infinity;
  const head = boundaryText(capture, headBytes, headLines, true);
  const tail = boundaryText(capture, byBytes ? bytes - headBytes : bytes, byLines ? lines - headLines : Infinity, false);
  return head + (head && !head.endsWith("\n") ? "\n" : "") + MARKER + (tail ? "\n" + tail : "");
}

export class ShellOutput {
  constructor({ maxBytes = DEFAULT_MAX_BYTES, maxLines = DEFAULT_MAX_LINES, tmpDir = tmpdir() } = {}) {
    for (const limit of [maxBytes, maxLines]) {
      if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("Shell output limits must be positive integers");
    }
    this.maxBytes = maxBytes;
    this.maxLines = maxLines;
    this.tmpDir = resolve(tmpDir);
    const capture = (name) => new Capture(maxBytes, (file) => this.pathFor(file), name);
    this.raw = capture("raw.log");
    this.stdout = new Channel(capture("stdout.part"));
    this.stderr = new Channel(capture("stderr.part"));
  }

  pathFor(name) {
    this.directory ??= mkdtempSync(join(this.tmpDir, "pi-shell-"));
    return join(this.directory, name);
  }

  append(stream, data) {
    if (this.captureError) throw this.captureError;
    if (this.finished) throw new Error("Cannot append after shell capture has finished");
    if (stream !== "stdout" && stream !== "stderr") throw new Error("Unknown shell output stream");
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
    try {
      this.raw.append(bytes);
      this[stream].decode(bytes);
    } catch (error) {
      this.captureError = error;
      throw error;
    }
  }

  layout() {
    const out = this.stdout;
    const err = this.stderr;
    const both = out.capture.length > 0 && err.capture.length > 0;
    const outLabel = both ? "[stdout]\n" : "";
    const separator = both && out.capture.length > out.lineStart ? "\n" : "";
    const errLabel = err.capture.length ? separator + "[stderr]\n" : "";
    return {
      outLabel, errLabel,
      labelBytes: Buffer.byteLength(outLabel + errLabel),
      labelLines: Number(both) + Number(err.capture.length > 0),
    };
  }

  snapshot() {
    if (this.result) return this.result;
    const { outLabel, errLabel, labelBytes, labelLines } = this.layout();
    const [out, err] = [this.stdout, this.stderr];
    const totalBytes = out.capture.length + err.capture.length + labelBytes;
    const totalLines = out.lines + err.lines + labelLines;
    const truncated = totalBytes > this.maxBytes || totalLines > this.maxLines;
    const [outBytes, errBytes] = splitBudget(out.capture.length, err.capture.length, Math.max(0, this.maxBytes - labelBytes));
    // Cutting one long line at both ends adds up to two rendered lines for
    // its marker and tail. Account for those before sharing with the other pipe.
    const [outLines, errLines] = splitBudget(
      out.lines + (out.capture.length > outBytes ? 2 : 0),
      err.lines + (err.capture.length > errBytes ? 2 : 0),
      Math.max(0, this.maxLines - labelLines),
    );
    const outText = preview(out, outBytes, outLines);
    const separator = outLabel && !outText.endsWith("\n") ? "\n" : "";
    const content = outLabel + outText + separator + errLabel.trimStart() + preview(err, errBytes, errLines);
    const details = {};
    if (truncated) {
      details.truncation = {
        content, truncated, truncatedBy: totalBytes > this.maxBytes ? "bytes" : "lines",
        totalBytes, totalLines, outputBytes: Buffer.byteLength(content),
        outputLines: content ? content.split("\n").length - Number(content.endsWith("\n")) : 0,
        lastLinePartial: false, firstLineExceedsLimit: false, maxBytes: this.maxBytes, maxLines: this.maxLines,
      };
    }
    if (truncated || this.raw.path) {
      const rawPath = this.raw.persist();
      details.fullOutputPath = rawPath;
      details.qwenShellOutput = { version: 1, rawPath };
      return { text: content + (content ? "\n\n" : "") + `[Full raw output: ${rawPath}]`, details };
    }
    return { text: content, details };
  }

  saveTranscript() {
    const { outLabel, errLabel } = this.layout();
    const textPath = this.pathFor("transcript.txt");
    const stdout = this.stdout.capture;
    // Most large commands only write stdout. Reuse its private backing file
    // so finalization needs just two on-disk copies (raw and sanitized).
    const reuseStdout = stdout.fd !== undefined && !this.stderr.capture.length;
    let fd;
    if (reuseStdout) {
      ftruncateSync(stdout.fd, stdout.length);
      renameSync(stdout.path, textPath);
      stdout.path = undefined;
    } else fd = openSync(textPath, "wx", 0o600);
    const digest = createHash("sha256");
    let textBytes = 0;
    function emit(bytes) {
      if (fd !== undefined) writeAll(fd, bytes, textBytes);
      digest.update(bytes);
      textBytes += bytes.length;
    }
    try {
      for (const [label, { capture }] of [[outLabel, this.stdout], [errLabel, this.stderr]]) {
        emit(Buffer.from(label));
        for (let offset = 0; offset < capture.length; offset += 64 * 1024) {
          emit(capture.read(offset, Math.min(capture.length - offset, 64 * 1024)));
        }
      }
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    return { textPath, textBytes, sha256: digest.digest("hex") };
  }

  async saveTranscriptAsync() {
    const { outLabel, errLabel } = this.layout();
    const textPath = this.pathFor("transcript.txt");
    const stdout = this.stdout.capture;
    const reuseStdout = stdout.fd !== undefined && !this.stderr.capture.length;
    let file;
    if (reuseStdout) {
      await truncate(stdout.fd, stdout.length);
      await rename(stdout.path, textPath);
      stdout.path = undefined;
    } else file = await open(textPath, "wx", 0o600);

    const digest = createHash("sha256");
    let textBytes = 0;
    async function emit(bytes) {
      if (file) {
        for (let written = 0; written < bytes.length;) {
          const { bytesWritten } = await file.write(bytes, written, bytes.length - written, textBytes + written);
          if (!bytesWritten) throw new Error("Shell output capture could not write its log");
          written += bytesWritten;
        }
      }
      digest.update(bytes);
      textBytes += bytes.length;
    }
    try {
      const buffer = Buffer.allocUnsafe(TRANSCRIPT_CHUNK_BYTES);
      for (const [label, { capture }] of [[outLabel, this.stdout], [errLabel, this.stderr]]) {
        await emit(Buffer.from(label));
        // Only the logical bytes survive carriage-return rewrites. The file
        // may contain a stale suffix until its final length is committed.
        for (let offset = 0; offset < capture.length;) {
          const length = Math.min(capture.length - offset, buffer.length);
          let bytes;
          if (capture.memory) {
            bytes = capture.memory.subarray(offset, offset + length);
          } else {
            const { bytesRead } = await readChunk(capture.fd, buffer, 0, length, offset);
            if (!bytesRead) throw new Error("Shell output capture ended prematurely");
            bytes = buffer.subarray(0, bytesRead);
          }
          await emit(bytes);
          offset += bytes.length;
        }
      }
    } finally {
      await file?.close();
    }
    return { textPath, textBytes, sha256: digest.digest("hex") };
  }

  seal() {
    if (this.captureError) throw this.captureError;
    this.stdout.decode();
    this.stderr.decode();
    return this.snapshot();
  }

  cleanupTargets() {
    for (const capture of [this.raw, this.stdout.capture, this.stderr.capture]) capture.close();
    if (!this.directory) return [];
    if (this.result?.details.fullOutputPath) {
      return [this.stdout.capture.path, this.stderr.capture.path].filter(Boolean);
    }
    return [this.directory];
  }

  finish() {
    if (this.result) return this.result;
    if (this.finalizing) throw new Error("Shell output capture is finalizing asynchronously");
    this.finished = true;
    try {
      const result = this.seal();
      if (result.details.qwenShellOutput) Object.assign(result.details.qwenShellOutput, this.saveTranscript());
      this.result = result;
      return result;
    } catch (error) {
      this.captureError = error;
      throw error;
    } finally {
      for (const path of this.cleanupTargets()) rmSync(path, { recursive: path === this.directory, force: true });
    }
  }

  async finishAsync() {
    if (this.finalizing) return this.finalizing;
    if (this.result) return this.result;
    this.finished = true;
    this.finalizing = (async () => {
      try {
        const result = this.seal();
        if (result.details.qwenShellOutput) Object.assign(result.details.qwenShellOutput, await this.saveTranscriptAsync());
        this.result = result;
        return result;
      } catch (error) {
        this.captureError = error;
        throw error;
      } finally {
        for (const path of this.cleanupTargets()) {
          await rm(path, { recursive: path === this.directory, force: true });
        }
      }
    })();
    return this.finalizing;
  }
}

// A background reader can page completed lines while a process keeps writing.
// The current line can be rewritten by a terminal progress update, so its
// bytes become addressable when it receives a newline or the job finishes.
export class ShellJobOutput {
  constructor() {
    const capture = (name) => new Capture(DEFAULT_MAX_BYTES, (file) => {
      this.directory ??= mkdtempSync(join(tmpdir(), "pi-shell-job-"));
      return join(this.directory, file);
    }, name);
    this.stdout = new Channel(capture("stdout.txt"));
    this.stderr = new Channel(capture("stderr.txt"));
  }

  append(stream, data) { this[stream].decode(data); }

  finish() {
    this.stdout.decode();
    this.stderr.decode();
    this.finished = true;
  }

  size(stream) {
    const channel = this[stream];
    return this.finished ? channel.capture.length : channel.lineStart;
  }

  page(stream, offset, limit) {
    const size = this.size(stream), capture = this[stream].capture;
    if (offset > size) throw new RangeError(`${stream}_offset exceeds the readable output (${size} bytes)`);
    if (offset === size) return { text: "", next: offset, more: false };
    const isContinuation = (byte) => (byte & 0xc0) === 0x80;
    if (isContinuation(capture.read(offset, 1)[0])) {
      throw new RangeError(`${stream}_offset splits a UTF-8 character. Use a returned offset.`);
    }
    let length = Math.min(size - offset, limit);
    const bytes = capture.read(offset, Math.min(size - offset, length + 1));
    while (length < bytes.length && isContinuation(bytes[length])) length--;
    return { text: bytes.subarray(0, length).toString("utf8"), next: offset + length, more: offset + length < size };
  }

  close() {
    this.stdout.capture.close();
    this.stderr.capture.close();
    if (this.directory) rmSync(this.directory, { recursive: true, force: true });
  }
}
