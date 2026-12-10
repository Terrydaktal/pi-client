import { randomUUID } from "node:crypto";
import { canonicalToolName } from "./qwen-tool-names.mjs";
import { TOOL_RUN_WINDOWS_COMMAND } from "./qwen-windows-ssh-policy.mjs";

const RECEIPT = "qwen-action-receipt-v1";
const TOOL_CYCLE = Symbol.for("qwen-r9700:tool-cycle-tool:v1");
const tracked = new Set(["write_file", "edit_file", "run_shell_command", TOOL_RUN_WINDOWS_COMMAND, "copy_windows_file"]);
const outcomes = new Set(["returned", "error", "blocked", "interrupted"]);
const attemptIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function actionReceipts(entries) {
  const attempts = new Map();
  for (const entry of entries) {
    if (entry.type !== "custom" || entry.customType !== RECEIPT) continue;
    const data = entry.data;
    if (typeof data?.attemptId !== "string" || !attemptIdPattern.test(data.attemptId)) continue;
    const tool = canonicalToolName(data.tool);
    if (data.phase === "prepared" && tracked.has(tool) && !attempts.has(data.attemptId)) {
      attempts.set(data.attemptId, { attemptId: data.attemptId, tool, outcome: "unknown" });
    } else if (data.phase === "observed" && outcomes.has(data.outcome)) {
      const attempt = attempts.get(data.attemptId);
      if (attempt?.outcome === "unknown") attempt.outcome = data.outcome;
    }
  }
  return [...attempts.values()];
}

export default function installActionReceipts(pi) {
  const pending = new Map();
  const key = (event, ctx) => JSON.stringify([ctx.sessionManager.getSessionFile(), event.toolName, event.toolCallId]);
  const read = ctx => actionReceipts(ctx.sessionManager.getEntries());
  function append(data, ctx) {
    try {
      pi.appendEntry(RECEIPT, data);
      return true;
    } catch {
      ctx.ui.notify("Could not save the tool attempt receipt. The action outcome may need independent verification.", "warning");
      return false;
    }
  }

  pi.on("tool_call", (event, ctx) => {
    const tool = canonicalToolName(event.toolName);
    if (!tracked.has(tool) || !ctx.sessionManager.getSessionFile()) return;
    if ((tool === "run_shell_command" || tool === TOOL_RUN_WINDOWS_COMMAND) &&
        event.input?.job_action && event.input.job_action !== "cancel") return;
    const call = key(event, ctx);
    const attemptId = randomUUID();
    if (!append({ phase: "prepared", attemptId, tool }, ctx)) return;

    // A reused call ID cannot safely identify either of two concurrent attempts.
    pending.set(call, pending.has(call) ? undefined : attemptId);
  });
  pi.on("tool_execution_end", (event, ctx) => {
    const call = key(event, ctx);
    const attemptId = pending.get(call);
    if (!attemptId) return;
    pending.delete(call);
    const phase = event.result?.[TOOL_CYCLE]?.outcome;
    const outcome = phase === "blocked" ? "blocked" : phase === "aborted" ? "interrupted" :
      event.isError || phase === "error" ? "error" : "returned";
    append({ phase: "observed", attemptId, outcome }, ctx);
  });
  for (const event of ["agent_settled", "session_switch", "session_shutdown"]) {
    pi.on(event, () => pending.clear());
  }
  pi.on("session_start", (_event, ctx) => {
    const unresolved = read(ctx).filter(attempt => attempt.outcome === "unknown").length;
    if (unresolved && ctx.hasUI) {
      ctx.ui.notify(`${unresolved} tool attempt(s) have no observed result. Use /action-receipts to review them.`, "warning");
    }
  });
  pi.registerCommand("action-receipts", {
    description: "Show local tool attempts and observed results",
    handler(_args, ctx) {
      const attempts = read(ctx);
      const recent = attempts.slice(-20).map(({ attemptId, tool, outcome }) => `${tool}  ${outcome}  ${attemptId}`);
      const summary = attempts.length > recent.length ? `Showing the most recent ${recent.length} of ${attempts.length} attempts.\n` : "";
      ctx.ui.notify(recent.length
        ? `${summary}${recent.join("\n")}\nReceipts record Pi's observations. Verify external state before repeating an action.`
        : "No tool attempts recorded for this session.", "info");
    },
  });
}
