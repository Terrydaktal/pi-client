import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";

export const SESSION_ID = "01940001-0000-7000-8000-000000000001";
export const PROJECT = "/home/example/projects/recovery-5";
export const CONTROL = "qwen-searchtool-recovery-v1";
export const MAX_RECOVERIES = 2;

export const AUTHORIZED_CHATS = new Map([
  ["01940001-0000-7000-8000-000000000001", {
    name: "searchtool",
    label: "Searchtool",
    project: "/home/example/projects/recovery-5",
    statusKey: "searchtool-recovery",
  }],
  ["01940003-0000-7000-8000-000000000003", {
    name: "money",
    label: "Money",
    project: "/home/example/projects/recovery-3",
    statusKey: "money-recovery",
  }],
  ["01940002-0000-7000-8000-000000000002", {
    name: "money",
    label: "Money",
    project: "/home/example/projects/recovery-3",
    statusKey: "money-recovery",
  }],
  ["01940004-0000-7000-8000-000000000004", {
    name: "moneychat",
    label: "Moneychat",
    project: "/home/example/projects/recovery-4",
    statusKey: "moneychat-recovery",
  }],
]);

export function instructionFor(chat) {
  const name = typeof chat === "string" ? chat : chat?.name ?? "task";
  return `Continue the user's already-authorized ${name} task from its current state. ` +
    "The previous response stopped before delivering a complete tool action or answer. " +
    "Use the existing tool results; do not repeat completed actions. If a tool is needed, " +
    "emit its complete structured call with all required arguments, without another announcement. " +
    "Do not guess missing commands or arguments from a partial call. If the task is complete, " +
    "give the final answer. Do not perform anything awaiting user approval.";
}

export const INSTRUCTION = instructionFor("searchtool");
const PROTOCOL_ERROR = /(?:Qwen|Provider)[^\n]{0,100}(?:tool[- ]call|tool protocol|structured[- ]outcome|JSON[- ]outcome)[^\n]{0,150}(?:incomplete|invalid|violation|rejected|integrity)|Stream ended without finish_reason/i;
const ANNOUNCEMENT = /(?:^|[.!?]\s+)(?:(?:now|next)[,:]?\s+)?(?:i(?:['’]ll| will| am going to)|let me|let['’]s)\s+(?:(?:now|first|then|also)\s+)?(?:read|inspect|check|search|look up|fetch|extract|run|execute|test|edit|write|update|implement|apply|verify|validate|open|build|fix|confirm|query|investigate|construct)\b[^\n]{0,450}[:.]$/i;

export function getAuthorizedChat(ctx) {
  if (ctx?.model?.provider !== "qwen-r9700" || ctx.model.api !== "openai-completions") return undefined;
  const sessionId = ctx?.sessionManager?.getSessionId?.();
  if (!sessionId) return undefined;
  const chat = AUTHORIZED_CHATS.get(sessionId);
  if (!chat) return undefined;
  try {
    const cwd = realpathSync(ctx.cwd);
    const sessionCwd = realpathSync(ctx.sessionManager.getCwd());
    if (cwd === chat.project && sessionCwd === chat.project) {
      return chat;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function inScope(ctx) {
  return Boolean(getAuthorizedChat(ctx));
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
}
function fingerprint(name, input) {
  return createHash("sha256").update(JSON.stringify([name, canonical(input)])).digest("hex");
}

export function recoveryKind(message) {
  if (message?.role !== "assistant" || !Array.isArray(message.content)) return undefined;
  if (message.stopReason === "error" &&
      (/_incomplete_output$/.test(message.rawStopReason ?? "") || PROTOCOL_ERROR.test(message.errorMessage ?? ""))) {
    return "protocol";
  }
  if (message.stopReason !== "stop" || message.content.some(c => c.type === "toolCall") ||
      message.rawStopReason === "qwen_json_outcome_final") return undefined;
  const text = message.content.filter(c => c.type === "text").map(c => c.text).join("\n").trim();
  if (!text) return message.content.some(c => c.type === "thinking" && c.thinking?.trim()) ? "missing-outcome" : undefined;
  // Only inspect a short, unquoted final paragraph. Never promote an example,
  // conditional promise, or approval request into an instruction to act.
  const lines = text.split("\n");
  let fence;
  for (const line of lines) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (marker && !fence) fence = marker[1];
    else if (marker && marker[1][0] === fence?.[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
  }
  if (fence) return undefined;
  const tail = text.split(/\n\s*\n/).at(-1).trim();
  if (/[`]|\b(?:if|unless|after you|once you|approve|approval|permission|would|could|should)\b/i.test(tail)) return undefined;
  return ANNOUNCEMENT.test(tail) ? "announcement" : undefined;
}

export default function installSearchtoolRecovery(pi) {
  let attempts = 0;
  let recovering = false;
  let pending;
  let userQueued = false;
  const completed = new Set();
  const blockedIds = new Set();

  function reset() {
    attempts = 0; recovering = false; pending = undefined; userQueued = false;
    completed.clear(); blockedIds.clear();
  }
  function restore(ctx) {
    reset();
    const chat = getAuthorizedChat(ctx);
    if (!chat) return;
    const calls = new Map();
    for (const entry of ctx.sessionManager.getBranch()) {
      const message = entry.type === "message" ? entry.message : undefined;
      if (message?.role === "user") { reset(); calls.clear(); }
      if (entry.type === "custom_message" && entry.customType === CONTROL) attempts += 1;
      if (message?.role === "assistant") {
        for (const call of message.content ?? []) {
          if (call.type === "toolCall") calls.set(call.id, fingerprint(call.name, call.arguments));
        }
      }
      if (message?.role === "toolResult" && !message.isError && calls.has(message.toolCallId)) {
        completed.add(calls.get(message.toolCallId));
      }
    }
    ctx.ui?.setStatus?.(chat.statusKey, `${chat.label} automatic recovery enabled (max ${MAX_RECOVERIES} per user message)`);
  }
  pi.on("session_start", (_event, ctx) => restore(ctx));
  pi.on("session_switch", (_event, ctx) => restore(ctx));
  pi.on("session_tree", (_event, ctx) => restore(ctx));
  pi.on("input", (event, ctx) => {
    if (inScope(ctx) && event.source !== "extension" && !ctx.isIdle()) userQueued = true;
  });
  pi.on("message_start", (event, ctx) => {
    if (inScope(ctx) && event.message?.role === "user") reset();
  });
  pi.on("message_end", (event, ctx) => {
    const message = event.message;
    const chat = getAuthorizedChat(ctx);
    if (!chat || message?.role !== "assistant" || message.provider !== ctx.model.provider ||
        message.model !== ctx.model.id || message.api !== ctx.model.api) return;
    pending = recoveryKind(message);
    if (recovering) {
      for (const call of message.content ?? []) {
        if (call.type === "toolCall" && completed.has(fingerprint(call.name, call.arguments))) blockedIds.add(call.id);
      }
    }
    if (pending === "protocol") {
      // Avoid Pi's destructive provider-retry path. agent_end queues a NEW
      // continuation instead; the original displayed text remains in history.
      return { message: { ...message,
        content: message.content.filter(c => c.type !== "toolCall"),
        rawStopReason: `${chat.name}_incomplete_output`,
        errorMessage: `${chat.label} structured-output failure; earlier output preserved.`,
      } };
    }
  });
  pi.on("tool_call", (event, ctx) => {
    if (inScope(ctx) && blockedIds.has(event.toolCallId)) {
      return { block: true, reason: "This exact tool call already completed before automatic recovery. Use its existing result; it was not executed again." };
    }
  });
  pi.on("tool_result", (event, ctx) => {
    if (inScope(ctx) && !event.isError) {
      completed.add(fingerprint(event.toolName, event.input));
      recovering = false;
    }
  });
  pi.on("agent_end", (_event, ctx) => {
    const reason = pending;
    pending = undefined;
    const chat = getAuthorizedChat(ctx);
    if (!chat || !reason || userQueued || ctx.signal?.aborted || ctx.hasPendingMessages()) return;
    if (attempts >= MAX_RECOVERIES) {
      recovering = false;
      ctx.ui?.setStatus?.(chat.statusKey, `${chat.label} recovery exhausted; output retained (2 attempts)`);
      ctx.ui?.notify?.(`${chat.label} automatic recovery failed twice. Output retained; stopped to avoid a retry loop.`, "warning");
      return;
    }
    attempts += 1;
    recovering = true;
    ctx.ui?.setStatus?.(chat.statusKey, `${chat.label} continuing automatically (${attempts}/${MAX_RECOVERIES}); output retained`);
    pi.sendMessage({ customType: CONTROL, content: instructionFor(chat), display: false,
      details: { attempt: attempts, reason, sessionId: ctx.sessionManager.getSessionId() } },
    { deliverAs: "followUp", triggerTurn: true });
  });
  pi.on("agent_settled", () => { pending = undefined; recovering = false; });
}
