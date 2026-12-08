import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { ShellOutput } from "../integrations/pi/qwen-shell-output.mjs";

function fixture(t, limits = {}) {
  const tmpDir = mkdtempSync(join(tmpdir(), "qwen-shell-output-test-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  return { output: new ShellOutput({ ...limits, tmpDir }), tmpDir };
}

test("stdout stays plain JSON and ordinary output creates no file", (t) => {
  const { output, tmpDir } = fixture(t);
  output.append("stdout", Buffer.from('{"ok":true}\n'));
  assert.deepEqual(output.finish(), { text: '{"ok":true}\n', details: {} });
  assert.deepEqual(readdirSync(tmpDir), []);
  assert.equal(output.finish(), output.snapshot());
  assert.throws(() => output.append("stdout", "late"), /finished/);
});

test("terminal state, UTF-8 and CRLF survive byte splits independently on each pipe", (t) => {
  const { output } = fixture(t);
  const stdout = Buffer.from("a\0\x01雪\t\x1b[34mblue\x1b[0m\x1b]8;;secret title\x07link\x1b]8;;\x1b\\\x1b(B\nold\rreplace\r\nline");
  const stderr = Buffer.from("p\r90%\r100%\r\n\x1bPsecret payload\x1b\\warning\x7f\x1b[3");
  for (let i = 0; i < Math.max(stdout.length, stderr.length); i++) {
    if (i < stdout.length) output.append("stdout", stdout.subarray(i, i + 1));
    if (i < stderr.length) output.append("stderr", stderr.subarray(i, i + 1));
    const partial = output.snapshot().text;
    assert.doesNotMatch(partial, /[\x00-\x08\x0b-\x1f\x7f]|secret|title|payload|�/);
  }
  assert.equal(output.finish().text, "[stdout]\na雪\tbluelink\nreplace\nline\n[stderr]\n100%\nwarning");
});

test("streaming progress retains the last frame, strips incomplete OSC and preserves blank lines", (t) => {
  const { output } = fixture(t);
  output.append("stderr", "1%\r");
  assert.equal(output.snapshot().text, "[stderr]\n1%");
  output.append("stderr", "2%\r");
  assert.equal(output.snapshot().text, "[stderr]\n2%");
  output.append("stderr", "\n\nnext\r\n\u009b33mOK\u009b0m\u009dignored");
  assert.equal(output.finish().text, "[stderr]\n2%\n\nnext\nOK");
});

test("mixed overflow keeps labelled head and tail, and exact private raw and normalized files", (t) => {
  const { output } = fixture(t, { maxBytes: 256 });
  const parts = [
    ["stdout", Buffer.from("OUT-HEAD\0" + "a".repeat(900))],
    ["stderr", Buffer.from("ERR-HEAD\x1b[32m" + "b".repeat(650))],
    ["stdout", Buffer.from("OUT-TAIL\nprogress\rcomplete\n")],
    ["stderr", Buffer.from("\x1b[0mERR-TAIL")],
  ];
  for (const [stream, bytes] of parts) output.append(stream, bytes);
  const partial = output.snapshot();
  assert.equal(partial.details.qwenShellOutput.textPath, undefined);
  const { details, text } = output.finish();
  const { rawPath, textPath, textBytes, sha256 } = details.qwenShellOutput;
  const expected = "[stdout]\nOUT-HEAD" + "a".repeat(900) + "OUT-TAIL\ncomplete\n[stderr]\nERR-HEAD" + "b".repeat(650) + "ERR-TAIL";
  assert.equal(readFileSync(textPath, "utf8"), expected);
  assert.equal(textBytes, Buffer.byteLength(expected));
  assert.equal(sha256, createHash("sha256").update(expected).digest("hex"));
  assert.deepEqual(readFileSync(rawPath), Buffer.concat(parts.map(([, bytes]) => bytes)));
  assert.equal(details.fullOutputPath, rawPath);
  assert.equal(statSync(rawPath).mode & 0o777, 0o600);
  assert.equal(statSync(textPath).mode & 0o777, 0o600);
  assert.equal(statSync(dirname(rawPath)).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(dirname(rawPath)).sort(), ["raw.log", "transcript.txt"]);
  assert.match(text, /\[stdout\]\nOUT-HEAD.*truncated.*OUT-TAIL\ncomplete\n\[stderr\]\nERR-HEAD.*truncated.*ERR-TAIL/s);
  assert.ok(text.endsWith(`[Full raw output: ${rawPath}]`));
  const { truncation } = details;
  assert.equal(truncation.totalBytes, textBytes);
  assert.equal(truncation.outputBytes, Buffer.byteLength(truncation.content));
  assert.ok(truncation.outputBytes <= 256);
  assert.ok(text.startsWith(truncation.content));
});

test("a byte-limited line shows an approximately 20/80 split without breaking UTF-8", (t) => {
  const { output } = fixture(t, { maxBytes: 1024 });
  output.append("stdout", "界".repeat(800) + "🦕".repeat(800));
  const { content } = output.finish().details.truncation;
  const [head, tail] = content.split("\n[... output truncated ...]\n");
  assert.match(head, /^界+$/u);
  assert.match(tail, /^🦕+$/u);
  assert.ok(Buffer.byteLength(head) >= 195 && Buffer.byteLength(head) < 205);
  assert.ok(Buffer.byteLength(tail) >= 790 && Buffer.byteLength(tail) < 805);
});

test("line overflow spools original bytes even below the byte limit", (t) => {
  const { output } = fixture(t, { maxBytes: 1024, maxLines: 10 });
  const lines = Array.from({ length: 21 }, (_, i) => `row ${i}\n`).join("");
  output.append("stdout", lines);
  const { details } = output.finish();
  assert.equal(details.truncation.truncatedBy, "lines");
  assert.equal(details.truncation.totalLines, 21);
  assert.equal(details.truncation.outputLines, 10);
  assert.match(details.truncation.content, /^row 0\nrow 1\n\[.*truncated.*\]\nrow 14\n/);
  assert.match(details.truncation.content, /row 20\n$/);
  assert.equal(readFileSync(details.fullOutputPath, "utf8"), lines);
});

test("large overwritten output can shrink to a short, complete transcript", (t) => {
  const { output } = fixture(t, { maxBytes: 120 });
  output.append("stdout", Buffer.from([0, 0xff, 7]));
  output.append("stdout", "x".repeat(200_000));
  output.append("stdout", "\rfinal\r\n");
  const { details, text } = output.finish();
  assert.equal(details.truncation, undefined);
  assert.equal(readFileSync(details.qwenShellOutput.textPath, "utf8"), "final\n");
  assert.equal(statSync(details.fullOutputPath).size, 200_011);
  assert.match(text, /^final\n/);
});

test("short stderr keeps its full error when stdout exceeds both limits", (t) => {
  const { output } = fixture(t, { maxBytes: 650, maxLines: 30 });
  output.append("stdout", "start\n" + "content\n".repeat(1000) + "end");
  output.append("stderr", "warning\nreason");
  const { text } = output.finish();
  assert.match(text, /^\[stdout\]\nstart\n/);
  assert.match(text, /end\n\[stderr\]\nwarning\nreason/);
});

test("a byte-limited stdout line and line-limited stderr share one aggregate budget", (t) => {
  const { output } = fixture(t, { maxBytes: 1024, maxLines: 20 });
  output.append("stdout", "header" + "X".repeat(3000) + "footer");
  output.append("stderr", "p\n".repeat(1500));
  const { truncation } = output.finish().details;
  assert.ok(truncation.outputBytes <= 1024);
  assert.ok(truncation.outputLines <= 20);
  assert.match(truncation.content, /header.*footer\n\[stderr\]/s);
});

test("per-stream decoders preserve an invalid final sequence as one replacement character", (t) => {
  const { output } = fixture(t);
  output.append("stdout", Buffer.from([0xe2, 0x82]));
  output.append("stderr", "error");
  assert.equal(output.finish().text, "[stdout]\n�\n[stderr]\nerror");
});

test("a transcript write failure closes capture files and removes the incomplete result", (t) => {
  const { output, tmpDir } = fixture(t, { maxBytes: 128 });
  output.append("stdout", "x".repeat(256));
  const path = output.snapshot().details.fullOutputPath;
  mkdirSync(join(dirname(path), "transcript.txt"));
  assert.throws(() => output.finish(), /EISDIR/);
  assert.deepEqual(readdirSync(tmpDir), []);
});

test("asynchronous finalization seals rewritten stdout and mixed captures without changing their bytes", async (t) => {
  for (const captureStderr of [false, true]) {
    const { output } = fixture(t, { maxBytes: 256 });
    const before = "prefix\n".repeat(48_000);
    const old = "old progress text".repeat(27_000);
    const after = "\rnew progress\n";
    output.append("stdout", before + old + after);
    if (captureStderr) output.append("stderr", "error 🚦");
    const result = output.finishAsync();
    assert.throws(() => output.append("stdout", "late bytes"), /capture has finished/);
    const { details } = await result;
    assert.strictEqual(await output.finishAsync(), await result);
    const { rawPath, textPath, textBytes, sha256 } = details.qwenShellOutput;
    const expected = (captureStderr ? "[stdout]\n" : "") + before + "new progress\n" +
      (captureStderr ? "[stderr]\nerror 🚦" : "");
    assert.equal(readFileSync(textPath, "utf8"), expected);
    assert.equal(readFileSync(rawPath, "utf8"), before + old + after + (captureStderr ? "error 🚦" : ""));
    assert.equal(textBytes, Buffer.byteLength(expected));
    assert.equal(sha256, createHash("sha256").update(expected).digest("hex"));
    assert.deepEqual(readdirSync(dirname(rawPath)).sort(), ["raw.log", "transcript.txt"]);
  }
});

test("async transcript publication failure removes partial captures", async (t) => {
  const { output, tmpDir } = fixture(t, { maxBytes: 128 });
  output.append("stdout", "x".repeat(256));
  const path = output.snapshot().details.fullOutputPath;
  mkdirSync(join(dirname(path), "transcript.txt"));
  await assert.rejects(output.finishAsync(), /EISDIR/);
  assert.deepEqual(readdirSync(tmpDir), []);
});
