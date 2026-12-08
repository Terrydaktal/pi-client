import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, readdirSync } from "node:fs";
import { access, stat } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

export const DEFAULT_TIMEOUT_SECONDS = 120;
export const DEFAULT_IDLE_TIMEOUT_SECONDS = 60;
export const MAX_TIMEOUT_SECONDS = 2_147_483_647 / 1000;
const TERM_GRACE_MS = 1000;
const PIPE_DRAIN_MS = 100; // Matches Pi's post-exit idle grace for inherited pipes.
const TAG = "PI_EXEC_ID";
const envDefaults = {
  PAGER: "cat", GIT_PAGER: "cat", SYSTEMD_PAGER: "cat", MANPAGER: "cat",
  GIT_TERMINAL_PROMPT: "0", PYTHONUNBUFFERED: "1", NO_COLOR: "1",
};

function timeoutMs(seconds, name) {
  if (!Number.isFinite(seconds) || seconds < 0 || seconds > MAX_TIMEOUT_SECONDS) {
    throw new RangeError(`${name} must be a finite number from 0 to ${MAX_TIMEOUT_SECONDS} seconds`);
  }
  return seconds * 1000;
}

function processRecord(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "ascii");
    // comm can contain spaces, newlines, and closing parentheses.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return { pid, state: fields[0], parent: Number(fields[1]), group: Number(fields[2]), start: Number(fields[19]) };
  } catch { return undefined; } // Exited or inaccessible.
}

function hasInvocationTag(pid, tag) {
  let fd;
  try {
    fd = openSync(`/proc/${pid}/environ`, "r");
    if (fstatSync(fd).uid !== process.geteuid()) return false;
    const environment = readFileSync(fd);
    const index = environment.indexOf(tag);
    return index === 0 || (index > 0 && environment[index - 1] === 0);
  } catch { return false; }
  finally { if (fd !== undefined) closeSync(fd); }
}

function sendSignal(pid, signal) {
  try { process.kill(pid, signal); } catch { /* Already gone or inaccessible. */ }
}

// Take the snapshot before signaling parents. Tags identify reparented setsid
// children, and ancestry includes children that started with a clean environment.
// Rescan at escalation in case a TERM handler forked more children.
function signalInvocation(invocation, signal) {
  const { child, start, tag, known } = invocation;
  let pids;
  try { pids = readdirSync("/proc"); } catch { pids = []; }
  const owned = [];
  const children = new Map();
  for (const entry of pids) {
    if (!/^\d+$/.test(entry)) continue;
    const record = processRecord(Number(entry));
    if (!record || record.state === "Z" || record.state === "X" || record.start < start) continue;
    let siblings = children.get(record.parent);
    if (!siblings) children.set(record.parent, siblings = []);
    siblings.push(record);
    if (known.get(record.pid) === record.start || hasInvocationTag(record.pid, tag)) owned.push(record);
  }
  const seen = new Set();
  for (const record of owned) {
    if (seen.has(record.pid)) continue;
    seen.add(record.pid);
    known.set(record.pid, record.start);
    for (const descendant of children.get(record.pid) ?? []) {
      if (descendant.start >= record.start) owned.push(descendant);
    }
  }
  // A live ChildProcess or an identified group member ties the numerical PGID
  // to this invocation even when the original shell has already exited.
  if (signal === undefined) return seen.size > 0;
  if ((child.exitCode === null && child.signalCode === null) || owned.some((p) => p.group === child.pid)) {
    sendSignal(-child.pid, signal);
  }
  for (const pid of seen) {
    const current = processRecord(pid);
    if (current && current.start === known.get(pid) && current.group !== child.pid) sendSignal(pid, signal);
  }
}

// Pi exits explicitly on terminal loss, SIGHUP and SIGTERM. Its synchronous
// exit path cannot await a TERM grace period.
const running = new Set();
function killOnExit() {
  for (const invocation of running) signalInvocation(invocation, "SIGKILL");
}

export function runShellProcess(command, cwd, { shellPath = "/bin/bash", env = process.env, ...options } = {}) {
  return runProcess(shellPath, ["-c", command], cwd, { env, ...options });
}

export function runArgvProcess([executable, ...argv], cwd, options) {
  return runProcess(executable, argv, cwd, options);
}

async function runProcess(executable, argv, cwd, {
  env, signal, onData,
  timeout = DEFAULT_TIMEOUT_SECONDS, idleTimeout = DEFAULT_IDLE_TIMEOUT_SECONDS,
} = {}) {
  const wallMs = timeoutMs(timeout, "timeout");
  const idleMs = timeoutMs(idleTimeout, "idle_timeout");
  const preAborted = { exitCode: null, outcome: "aborted" };
  if (signal?.aborted) return preAborted;
  const directory = await stat(cwd).catch((error) => {
    if (["ENOENT", "ENOTDIR"].includes(error.code)) {
      throw new Error(`Working directory does not exist: ${cwd}\nCannot execute bash commands.`, { cause: error });
    }
    throw error;
  });
  if (!directory.isDirectory()) throw new Error(`Working directory is not a directory: ${cwd}`);
  try { await access(cwd, constants.X_OK); } catch (cause) {
    throw new Error(`Working directory is inaccessible: ${cwd}`, { cause });
  }
  if (signal?.aborted) return preAborted;
  const token = randomUUID();
  const environment = { ...env, [TAG]: token };
  for (const [name, value] of Object.entries(envDefaults)) environment[name] ??= value;
  const child = spawn(executable, argv, {
    cwd, detached: true, stdio: ["ignore", "pipe", "pipe"], env: environment,
  });
  const start = child.pid ? processRecord(child.pid)?.start : undefined;
  const invocation = { child, start, tag: Buffer.from(`${TAG}=${token}\0`), known: new Map([[child.pid, start]]) };
  if (child.pid) {
    if (!running.size) process.once("exit", killOnExit);
    running.add(invocation);
  }

  let finish;
  const finished = new Promise((resolve) => { finish = resolve; });
  const closed = new Promise((resolve) => child.once("close", resolve));
  let error, interruption, stopping, wallTimer, idleTimer, drainTimer;
  let exited = false;
  const stop = (reason) => {
    if (interruption || !child.pid) return;
    interruption = reason;
    clearTimeout(wallTimer);
    clearTimeout(idleTimer);
    stopping = (async () => {
      signalInvocation(invocation, "SIGTERM");
      const deadline = performance.now() + TERM_GRACE_MS;
      const didClose = await Promise.race([closed.then(() => true), delay(TERM_GRACE_MS, false, { ref: false })]);
      if (didClose && !signalInvocation(invocation)) {
        finish();
        return;
      }
      const remaining = deadline - performance.now();
      if (remaining > 0) await delay(remaining);
      signalInvocation(invocation, "SIGKILL");
      // A pipe inherited by an inaccessible process or an uninterruptible
      // task must not hold the tool call open indefinitely after escalation.
      await Promise.race([closed, delay(PIPE_DRAIN_MS, undefined, { ref: false })]);
      finish();
    })();
  };
  const onAbort = () => stop("aborted");
  const fail = (cause) => {
    error ??= cause;
    if (child.pid) stop("error");
    else finish();
  };
  const drainAfterExit = () => {
    clearTimeout(drainTimer);
    drainTimer = setTimeout(finish, PIPE_DRAIN_MS);
  };
  const receive = (stream) => (chunk) => {
    idleTimer?.refresh();
    if (exited) drainAfterExit();
    try { onData?.(chunk, stream); } catch (cause) { fail(cause); }
  };
  try {
    child.once("error", fail);
    child.once("exit", () => { exited = true; drainAfterExit(); });
    child.once("close", finish);
    for (const stream of ["stdout", "stderr"]) {
      child[stream].on("data", receive(stream));
      child[stream].once("error", fail);
    }
    if (wallMs) wallTimer = setTimeout(() => stop("timeout"), wallMs);
    if (idleMs) idleTimer = setTimeout(() => stop("idle_timeout"), idleMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    await finished;
    if (stopping) await stopping;
    if (error) throw error;
    const exitSignal = child.signalCode;
    return {
      exitCode: child.exitCode, ...(exitSignal ? { exitSignal } : {}),
      outcome: interruption ?? (exitSignal ? "signaled" : "exited"),
    };
  } finally {
    clearTimeout(wallTimer);
    clearTimeout(idleTimer);
    clearTimeout(drainTimer);
    signal?.removeEventListener("abort", onAbort);
    child.stdout.destroy();
    child.stderr.destroy();
    child.unref();
    running.delete(invocation);
    if (!running.size) process.removeListener("exit", killOnExit);
  }
}
