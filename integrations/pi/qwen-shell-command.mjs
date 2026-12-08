import { emptyPipelineDiagnostic } from "./qwen-shell-policy.mjs";
import { ShellOutput } from "./qwen-shell-output.mjs";
import { DEFAULT_TIMEOUT_SECONDS, DEFAULT_IDLE_TIMEOUT_SECONDS, runArgvProcess, runShellProcess } from "./qwen-shell-process.mjs";

const readOnlyEnvironment = {
  PATH: "/usr/bin:/bin",
  LC_ALL: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_NO_LAZY_FETCH: "1",
};

// Pi supplies the prepared command, environment and cwd after applying the
// user's /settings and session metadata. The result uses its native error ABI.
export function executeLinuxShell(context, shellPath, params, signal, onUpdate) {
  const run = (options) => runShellProcess(context.command, context.cwd, { shellPath, env: context.env, ...options });
  return executeWithShellOutput(run, params, signal, onUpdate, () => emptyPipelineDiagnostic(params.command, context, shellPath));
}

export function executeReadOnlyShell(argv, cwd, params, signal, onUpdate) {
  const run = (options) => runArgvProcess(argv, cwd, { env: readOnlyEnvironment, ...options });
  return executeWithShellOutput(run, params, signal, onUpdate);
}

async function executeWithShellOutput(run, params, signal, onUpdate, emptyDiagnostic) {
  const output = new ShellOutput();
  const cancel = new AbortController();
  const executionSignal = signal ? AbortSignal.any([signal, cancel.signal]) : cancel.signal;
  let timer, lastUpdate = -Infinity, updateError;
  function publish() {
    timer = undefined;
    lastUpdate = performance.now();
    try {
      const { text, details } = output.snapshot();
      onUpdate({ content: [{ type: "text", text }], details });
    } catch (error) {
      updateError = error;
      cancel.abort();
    }
  }
  function receive(data, stream) {
    output.append(stream, data);
    if (!onUpdate || timer || updateError) return;
    const remaining = 100 - (performance.now() - lastUpdate);
    if (remaining <= 0) publish();
    else timer = setTimeout(publish, remaining);
  }
  const timeout = params.timeout ?? DEFAULT_TIMEOUT_SECONDS;
  const idleTimeout = params.idle_timeout ?? DEFAULT_IDLE_TIMEOUT_SECONDS;
  let result, snapshot;
  try {
    onUpdate?.({ content: [], details: undefined });
    result = await run({ signal: executionSignal, timeout, idleTimeout, onData: receive });
  } finally {
    clearTimeout(timer);
    snapshot = await output.finishAsync();
  }
  if (updateError) throw updateError;
  const { exitCode: code, exitSignal, outcome } = result;
  const shellExit = { code, outcome: outcome === "idle_timeout" ? "timeout" : outcome };
  if (exitSignal) shellExit.signal = exitSignal;
  if (outcome === "idle_timeout" || outcome === "timeout") shellExit.timeoutKind = outcome === "idle_timeout" ? "idle" : "wall";
  const details = { ...snapshot.details, shellExit };
  if (outcome === "exited" && code === 0) {
    const text = snapshot.text || emptyDiagnostic?.() || "(no output)";
    return { content: [{ type: "text", text }], details };
  }
  const statuses = {
    aborted: "Command aborted",
    timeout: `Command timed out after ${timeout} seconds`,
    idle_timeout: `Command timed out after ${idleTimeout} seconds without output`,
    signaled: `Command terminated by signal ${exitSignal}`,
    exited: `Command exited with code ${code}`,
  };
  const body = snapshot.text || (outcome === "exited" || outcome === "signaled" ? "(no output)" : "");
  const text = [body, statuses[outcome]].filter(Boolean).join("\n\n");
  throw Object.assign(new Error(text), { shellResultDetails: details });
}
