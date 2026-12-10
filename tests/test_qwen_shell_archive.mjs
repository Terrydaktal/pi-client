import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { ShellOutput } from "../integrations/pi/qwen-shell-output.mjs";
import condense from "../integrations/pi/qwen-tool-output-condense.mjs";
import rehydrate from "../integrations/pi/qwen-tool-turn-rehydrate.mjs";

function archiveFixture(t, snapshot) {
  const root = mkdtempSync(join(tmpdir(), "pi-archive-test-"));
  const previous = process.env.QWEN_PI_TOOL_RESULT_DIR;
  process.env.QWEN_PI_TOOL_RESULT_DIR = root;
  const handlers = new Map();
  condense({ on(name, handler) { handlers.set(name, handler); } });
  let reader;
  rehydrate({ registerTool(tool) { reader = tool; } });
  t.after(async () => {
    await handlers.get("session_shutdown")?.({});
    if (previous === undefined) delete process.env.QWEN_PI_TOOL_RESULT_DIR;
    else process.env.QWEN_PI_TOOL_RESULT_DIR = previous;
    for (const dir of [root, dirname(snapshot.details.fullOutputPath)]) {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  return {
    save: (details, toolName = "run_shell_command") => handlers.get("tool_result")({
      toolName, toolCallId: "fixture", isError: true,
      content: [{ type: "text", text: snapshot.text + "\n\nCommand exited with code 9" }],
      details: { ...details, shellExit: { outcome: "exited", code: 9 } },
    }),
    read: (args) => reader.execute("rehydrate", args),
  };
}

test("large mixed-stream results rehydrate the clean middle from the archive worker and retain the raw log", async (t) => {
  const output = new ShellOutput();
  const filler = "routine output line\n".repeat(9000);
  output.append("stdout", Buffer.from("started\n" + filler + "\x1b[33mobsolete\rneedle in the middle\x00\x1b[0m\n" + filler));
  output.append("stderr", Buffer.from("diagnostic\n"));
  const snapshot = output.finish();
  const fixture = archiveFixture(t, snapshot);
  assert.doesNotMatch(snapshot.text, /needle in the middle/);
  const saved = await fixture.save(snapshot.details);
  assert.equal(saved.details.qwenToolResultArchive.sha256, snapshot.details.qwenShellOutput.sha256);
  assert.match(saved.content[0].text, /Exit status: 9/);
  assert.match(readFileSync(saved.details.qwenShellOutput.rawPath, "utf8"), /obsolete\rneedle/);
  const clean = readFileSync(saved.details.fullOutputPath, "utf8");
  assert.equal(clean, "[stdout]\nstarted\n" + filler + "needle in the middle\n" + filler + "[stderr]\ndiagnostic\n");
  const restored = await fixture.read({ sha256: saved.details.qwenToolResultArchive.sha256, pattern: "needle in the middle", context: 0 });
  assert.match(restored.content[0].text, /9003: needle in the middle/);
  const forged = { ...snapshot.details, qwenShellOutput: { ...snapshot.details.qwenShellOutput, sha256: "0".repeat(64) } };
  const fallback = await fixture.save(forged);
  assert.doesNotMatch(readFileSync(fallback.details.fullOutputPath, "utf8"), /needle in the middle/);
});

test("line-only truncation below the byte budget retains even blank lines by digest", async (t) => {
  const output = new ShellOutput();
  const shortLines = "\n".repeat(2001);
  output.append("stdout", Buffer.from(shortLines));
  const snapshot = output.finish();
  assert.equal(snapshot.details.truncation.truncatedBy, "lines");
  const fixture = archiveFixture(t, snapshot);
  const saved = await fixture.save(snapshot.details);
  assert.equal(readFileSync(saved.details.fullOutputPath, "utf8"), shortLines);
});

test("large results preserve real job state and offsets even when the archive is unavailable", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-archive-unavailable-"));
  const blocked = join(root, "not-a-directory");
  writeFileSync(blocked, "fixture");
  const previous = process.env.QWEN_PI_TOOL_RESULT_DIR;
  const previousLimit = process.env.QWEN_PI_TOOL_RESULT_MAX_BYTES;
  process.env.QWEN_PI_TOOL_RESULT_DIR = blocked;
  process.env.QWEN_PI_TOOL_RESULT_MAX_BYTES = "8192";
  const handlers = new Map();
  condense({ on(name, handler) { handlers.set(name, handler); } });
  t.after(async () => {
    await handlers.get("session_shutdown")?.({});
    if (previous === undefined) delete process.env.QWEN_PI_TOOL_RESULT_DIR;
    else process.env.QWEN_PI_TOOL_RESULT_DIR = previous;
    if (previousLimit === undefined) delete process.env.QWEN_PI_TOOL_RESULT_MAX_BYTES;
    else process.env.QWEN_PI_TOOL_RESULT_MAX_BYTES = previousLimit;
    rmSync(root, { recursive: true, force: true });
  });

  const details = { job_id: "pi-abcdef012345", status: "failed", exit_code: 9,
    stdout_bytes: 19000, stderr_bytes: 14, next_stdout_offset: 16000,
    next_stderr_offset: 14, has_more: true };
  const result = await handlers.get("tool_result")({ toolName: "run_remote_windows_command", toolCallId: "job-receipt",
    isError: false, details, content: [{ type: "text", text: "🧪".repeat(4200) + " last marker" }] });
  const text = result.content[0].text;
  assert.ok(Buffer.byteLength(text) <= 8192);
  assert.deepEqual(JSON.parse(text.split("\n", 1)[0]), details);
  assert.match(text, /Exit status: 9/);
  assert.match(text, /last marker$/);
  assert.equal(result.details.qwenToolResultArchive, undefined);
  assert.equal(result.details.qwenToolResultArchiveUnavailable, true);
});

test("Windows tool results archive the entire authenticated clean transcript and reject unverified sources", async (t) => {
  const output = new ShellOutput();
  const filler = "synthetic row\n".repeat(12000);
  output.append("stdout", Buffer.from(filler + "middle forensic marker\n" + filler));
  output.append("stderr", Buffer.from("synthetic diagnostic\n"));
  const snapshot = output.finish();
  const fixture = archiveFixture(t, snapshot);
  const saved = await fixture.save(snapshot.details, "run_remote_windows_command");
  assert.equal(saved.details.qwenToolResultArchive.sha256, snapshot.details.qwenShellOutput.sha256);
  const restored = await fixture.read({ sha256: saved.details.qwenToolResultArchive.sha256, pattern: "middle forensic marker", context: 0 });
  assert.match(restored.content[0].text, /middle forensic marker/);
  for (const capture of [undefined, { ...snapshot.details.qwenShellOutput, sha256: "0".repeat(64) }]) {
    const fallback = await fixture.save({ ...snapshot.details, qwenShellOutput: capture }, "run_windows_command");
    assert.doesNotMatch(readFileSync(fallback.details.fullOutputPath, "utf8"), /middle forensic marker/);
  }
});
