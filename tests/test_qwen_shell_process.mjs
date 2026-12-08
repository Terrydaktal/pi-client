import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  DEFAULT_IDLE_TIMEOUT_SECONDS, DEFAULT_TIMEOUT_SECONDS, MAX_TIMEOUT_SECONDS, runShellProcess,
} from "../integrations/pi/qwen-shell-process.mjs";

const cwd = process.cwd();
const linuxTest = (name, fn) => test(name, { skip: process.platform !== "linux", timeout: 10000 }, fn);

async function pidRunning(pid) {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, "ascii");
    return !["Z", "X"].includes(stat[stat.lastIndexOf(")") + 2]);
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

async function checkStopped(pid) {
  assert.ok(Number.isSafeInteger(pid) && pid > 1);
  for (let i = 0; i < 30 && await pidRunning(pid); i++) await delay(10);
  assert.equal(await pidRunning(pid), false, `pid ${pid} survived cancellation`);
}

linuxTest("noninteractive defaults, inherited GUI, closed stdin, stream attribution and exit status", async () => {
  const chunks = { stdout: [], stderr: [] };
  const result = await runShellProcess([
    'printf "%s\\n" "$PAGER" "$GIT_PAGER" "$SYSTEMD_PAGER" "$MANPAGER" "$GIT_TERMINAL_PROMPT" "$PYTHONUNBUFFERED" "$NO_COLOR" "$DISPLAY" "$WAYLAND_DISPLAY"',
    'if read -r line; then exit 1; fi',
    'printf err >&2',
    'exit 27',
  ].join("\n"), cwd, {
    env: { DISPLAY: ":7", WAYLAND_DISPLAY: "wayland-7" },
    onData(chunk, stream) { assert.ok(Buffer.isBuffer(chunk)); chunks[stream].push(chunk); },
  });
  assert.deepEqual(result, { exitCode: 27, outcome: "exited" });
  assert.equal(Buffer.concat(chunks.stdout).toString(), "cat\ncat\ncat\ncat\n0\n1\n1\n:7\nwayland-7\n");
  assert.equal(Buffer.concat(chunks.stderr).toString(), "err");
  let text = "";
  await runShellProcess('printf "%s/%s/%s" "$PAGER" "$NO_COLOR" "$GIT_TERMINAL_PROMPT"', cwd, {
    env: { PAGER: "less", NO_COLOR: "", GIT_TERMINAL_PROMPT: "1" }, onData: (chunk) => { text += chunk; },
  });
  assert.equal(text, "less//1");
});

linuxTest("validates timers, cwd and executable, returns pre-spawn cancellation and real signals", async () => {
  assert.equal(DEFAULT_TIMEOUT_SECONDS, 120);
  assert.equal(DEFAULT_IDLE_TIMEOUT_SECONDS, 60);
  for (const name of ["timeout", "idleTimeout"]) {
    for (const bad of [-1, NaN, Infinity, MAX_TIMEOUT_SECONDS + 1, "1"]) {
      await assert.rejects(runShellProcess("true", cwd, { [name]: bad }), /finite number/);
    }
  }
  await assert.rejects(runShellProcess("true", "/dev/null/missing"), /Working directory does not exist/);
  await assert.rejects(runShellProcess("true", "/dev/null"), /not a directory/);
  await assert.rejects(runShellProcess("true", cwd, { shellPath: "/dev/null/missing" }), /ENOTDIR|ENOENT/);
  assert.deepEqual(await runShellProcess("false", cwd, { signal: AbortSignal.abort() }), { outcome: "aborted", exitCode: null });
  assert.deepEqual(await runShellProcess("kill -USR1 $$", cwd, { timeout: 0, idleTimeout: 0 }), {
    outcome: "signaled", exitCode: null, exitSignal: "SIGUSR1",
  });
});

linuxTest("either stream extends the idle deadline and only wall time limits a busy writer", async () => {
  let text = "";
  const keepAlive = 'for fd in 1 2 2 1 1 2; do sleep 0.06; printf x >&"$fd"; done';
  assert.equal((await runShellProcess(keepAlive, cwd, {
    timeout: 0, idleTimeout: 0.16, onData: (chunk) => { text += chunk; },
  })).outcome, "exited");
  assert.equal(text, "xxxxxx");
  const result = await runShellProcess('while :; do printf . >&2; sleep 0.04; done', cwd, {
    timeout: 0.35, idleTimeout: 0.2,
  });
  assert.equal(result.outcome, "timeout");
});

linuxTest("idle timeout fires even after both output pipes have closed", async () => {
  assert.equal((await runShellProcess("exec >&- 2>&-; exec sleep 5", cwd, { timeout: 0, idleTimeout: 0.2 })).outcome, "idle_timeout");
});

linuxTest("cancelling one concurrent invocation preserves the other invocation's children", async () => {
  const controller = new AbortController();
  const { promise: started, resolve: ready } = Promise.withResolvers();
  const first = runShellProcess('printf "%s" "$PI_EXEC_ID"; exec sleep 8', cwd, {
    signal: controller.signal, onData: (chunk) => ready(chunk.toString()),
  });
  const firstId = await Promise.race([started, first]);
  let secondId = "";
  const second = runShellProcess(`setsid --wait bash -c 'printf "%s" "$PI_EXEC_ID"; sleep 1.4; printf done'`, cwd, {
    onData: (chunk) => { secondId += chunk; controller.abort(); },
  });
  assert.deepEqual((await Promise.all([first, second])).map((result) => result.outcome), ["aborted", "exited"]);
  assert.match(secondId, /done$/);
  assert.ok(firstId && firstId !== secondId.slice(0, -4));
});

linuxTest("TERM output is preserved and group and setsid survivors are killed, including one with closed pipes", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-shell-children-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const controller = new AbortController();
  let text = "";
  const script = [
    `on_term() {
      setsid bash -c 'trap "" TERM; echo "$BASHPID" > late; exec sleep 8' </dev/null >/dev/null 2>&1 &
      printf "flushed on TERM\\n" >&2; exit 42
    }`,
    "trap on_term TERM",
    `(trap "" TERM; echo "$BASHPID" > group; exec sleep 8) &`,
    `(setsid bash -c 'trap "" TERM; echo "$BASHPID" > escaped; exec sleep 8' </dev/null >/dev/null 2>&1 &)`,
    'while [[ ! -s group || ! -s escaped ]]; do sleep 0.02; done',
    'echo ready; wait',
  ].join("\n");
  const result = await runShellProcess(script, dir, {
    signal: controller.signal, timeout: 3, idleTimeout: 0,
    onData: (chunk) => { text += chunk; if (text.includes("ready")) controller.abort(); },
  });
  assert.equal(result.outcome, "aborted");
  assert.equal(result.exitCode, 42);
  assert.match(text, /flushed on TERM/);
  for (const name of ["group", "escaped", "late"]) await checkStopped(Number(await readFile(join(dir, name), "ascii")));
});

linuxTest("shell exit drains an active descendant's output and releases a quiet background pipe", async () => {
  let output = "";
  await runShellProcess("(for i in 1 2 3 4 5; do printf x; sleep 0.045; done) &", cwd, {
    onData: (chunk) => { output += chunk; },
  });
  assert.equal(output, "xxxxx");
  const result = await runShellProcess("sleep 0.9 &", cwd, { timeout: 0.5 });
  assert.equal(result.outcome, "exited");
});

linuxTest("Pi process exit cleans the running group and a detached session", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-shell-shutdown-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const moduleUrl = new URL("../integrations/pi/qwen-shell-process.mjs", import.meta.url).href;
  const script = `import {runShellProcess} from ${JSON.stringify(moduleUrl)};
    await runShellProcess("echo $$ > shell; setsid bash -c 'echo $$ > escaped; exec sleep 8' & while [[ ! -s escaped ]]; do sleep 0.02; done; echo ready; wait", process.cwd(), {
      onData() { process.exit(7); }
    });`;
  const host = spawn(process.execPath, ["--input-type=module", "-e", script], { cwd: dir, stdio: "ignore" });
  assert.deepEqual(await once(host, "close"), [7, null]);
  for (const name of ["shell", "escaped"]) await checkStopped(Number(await readFile(join(dir, name), "ascii")));
});
