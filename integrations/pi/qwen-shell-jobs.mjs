import { randomUUID } from "node:crypto";
import { ShellJobOutput } from "./qwen-shell-output.mjs";
import { runShellProcess } from "./qwen-shell-process.mjs";

const MAX_RUNNING = 8;
const MAX_FINISHED = 32;
const DEFAULT_READ_BYTES = 2048;
const MAX_READ_BYTES = 8192;

async function waitUntilSettled(done, seconds, signal) {
  signal?.throwIfAborted();
  if (seconds === 0) return;
  let expire, abort;
  const timer = new Promise((resolve, reject) => {
    expire = setTimeout(resolve, seconds * 1000);
    abort = () => reject(signal.reason);
    signal?.addEventListener("abort", abort, { once: true });
  });
  try { await Promise.race([done, timer]); }
  finally {
    clearTimeout(expire);
    signal?.removeEventListener("abort", abort);
  }
}

export function createShellJobs() {
  const jobs = new Map();
  let closing = false;

  function prune() {
    const finished = [...jobs.values()].filter((job) => job.result && !job.readers);
    for (const job of finished.slice(0, Math.max(0, finished.length - MAX_FINISHED))) {
      job.output.close();
      jobs.delete(job.id);
    }
  }

  function receipt(job, extra = {}, text = "") {
    const { result, controller, output, id } = job;
    const status = result?.outcome === "exited" ? (result.exitCode === 0 ? "completed" : "failed")
      : result?.outcome === "aborted" ? "cancelled"
        : result?.outcome ?? (controller.signal.aborted ? "cancelling" : "running");
    const details = { job_id: id, status, exit_code: result?.exitCode ?? null,
      stdout_bytes: output.size("stdout"), stderr_bytes: output.size("stderr"), ...extra };
    if (result?.error) details.error = result.error;
    return { content: [{ type: "text", text: JSON.stringify(details) + (text ? "\n" + text : "") }], details };
  }

  return {
    start(context, shellPath, params, owner, signal) {
      signal?.throwIfAborted();
      if (closing) throw new Error("Pi is shutting down");
      if ([...jobs.values()].filter((job) => !job.result).length >= MAX_RUNNING) {
        throw new Error(`Pi already has ${MAX_RUNNING} running shell jobs. Wait for or cancel one before starting another.`);
      }
      const job = { id: randomUUID(), owner, output: new ShellJobOutput(), controller: new AbortController(), readers: 0 };
      jobs.set(job.id, job);
      job.done = (async () => {
        let result;
        try {
          result = await runShellProcess(context.command, context.cwd, {
            shellPath, env: context.env, signal: job.controller.signal, timeout: params.timeout,
            idleTimeout: params.idle_timeout, onData: (data, stream) => job.output.append(stream, data),
          });
          job.output.finish();
        } catch (error) {
          result = { outcome: "failed", error: error.message };
        }
        job.result = result;
        prune();
      })();
      return receipt(job);
    },

    async interact(params, owner, signal) {
      signal?.throwIfAborted();
      const job = jobs.get(params.job_id);
      if (!job || job.owner !== owner || closing) throw new Error("Shell job is unknown in this Pi session or its output has expired");
      job.readers++;
      try {
        if (params.job_action === "cancel" && !job.result) job.controller.abort();
        if (params.job_action === "wait" || params.job_action === "cancel") {
          await waitUntilSettled(job.done, params.wait_timeout ?? (params.job_action === "cancel" ? 3 : 10), signal);
        }
        if (params.job_action !== "output") return receipt(job);
        const max = params.max_bytes ?? DEFAULT_READ_BYTES;
        const out = job.output.page("stdout", params.stdout_offset ?? 0, max);
        const err = job.output.page("stderr", params.stderr_offset ?? 0, max);
        return receipt(job, { next_stdout_offset: out.next, next_stderr_offset: err.next,
          has_more: out.more || err.more },
        [out.text && `[stdout]\n${out.text}`, err.text && `[stderr]\n${err.text}`].filter(Boolean).join("\n"));
      } finally {
        job.readers--;
        prune();
      }
    },

    async close() {
      closing = true;
      const remaining = [...jobs.values()];
      for (const job of remaining) if (!job.result) job.controller.abort();
      await Promise.all(remaining.map((job) => job.done));
      for (const job of jobs.values()) job.output.close();
      jobs.clear();
    },
  };
}

export const shellJobMaxReadBytes = MAX_READ_BYTES;
