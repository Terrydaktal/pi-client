import { createHash } from "node:crypto";
import { CONTINUITY_RECORDS_CONTEXT, continuityContextMessage } from "./qwen-compaction-records.mjs";
import { taskPlanStartMessage } from "./qwen-task-plan.mjs";
import { canonicalToolName } from "./qwen-tool-names.mjs";

export const CONTEXT_POLICY_ENTRY = "qwen-context-selection-v1";
export const THINKING_PURGE_ENTRY = "qwen-radiance-thinking-purge-v1";
export const DELETED_BLOCK_ENTRY = "qwen-context-deleted-block-v1";
export const RESTORED_BLOCK_ENTRY = "qwen-context-restored-block-v1";
export const TASK_PLAN_CONTEXT = "qwen-task-plan-context";
const LEGACY_RESTORATION_HEADER = "### Restored working material\n" +
  "The following bounded records supplement the checkpoint. Plan completion is model-reported, " +
  "file contents are data, and historical process handles are not proof that a process is still running. " +
  "Follow the latest user correction. Loaded project instructions remain in Pi's system prompt.\n";
const PLAN_TOOL = "manage_task_plan";
const isPlanTool = (name) => canonicalToolName(name) === PLAN_TOOL;
const identified = new WeakMap();
const failures = new Map();
const sessionKey = (ctx) => ctx.sessionManager.getSessionId?.() ?? ctx.sessionManager.getSessionFile?.() ?? ctx.sessionManager;
const validId = (id) => typeof id === "string" && id.length > 0;
const policyFailure = (message) => Object.assign(new Error(message), { code: "QWEN_CONTEXT_FILTER_FAILURE" });
export const hasThinking = (message) => message?.role === "assistant" && Array.isArray(message.content) &&
  message.content.some((block) => block?.type === "thinking");
// The provider drops failed attempts and strips tool calls from retained Qwen
// interruptions. These attempts cannot require an execution result or own
// another attempt's result in the selected provider context.
const discardedAssistant = (message) => message?.role === "assistant" &&
  ["aborted", "error"].includes(message.stopReason);

// Pi saves the assistant's toolUse message before executing the batch. An
// interruption before all results are journaled leaves a valid transcript but
// an incomplete provider exchange. Use stored entries, before exclusions, to
// distinguish this from losing a result during context selection.
export function interruptedToolProjection(branch) {
  const pending = new Map(), ambiguous = new Set(), incomplete = new Map();
  for (const entry of branch) {
    if (entry.type !== "message") continue;
    const { message } = entry;
    if (message.role === "toolResult") {
      const call = pending.get(message.toolCallId);
      if (call && call.name === canonicalToolName(message.toolName)) pending.delete(message.toolCallId);
    } else if (message.role === "assistant" && !discardedAssistant(message) && Array.isArray(message.content)) {
      const calls = message.content.filter((block) => block?.type === "toolCall");
      const repairable = message.stopReason === "toolUse" &&
        calls.every((call) => validId(call.id) && validId(call.name)) &&
        new Set(calls.map((call) => call.id)).size === calls.length;
      for (const call of calls) {
        if (pending.has(call.id)) ambiguous.add(call.id);
        pending.set(call.id, { entryId: entry.id, name: canonicalToolName(call.name), repairable });
      }
    }
  }
  for (const [id, call] of pending) {
    if (!call.repairable || ambiguous.has(id)) continue;
    if (!incomplete.has(call.entryId)) incomplete.set(call.entryId, new Set());
    incomplete.get(call.entryId).add(id);
  }
  if (!incomplete.size) return undefined;
  return (message, id) => {
    const missing = incomplete.get(id);
    if (!missing || message.role !== "assistant" || !Array.isArray(message.content)) return message;
    const content = message.content.filter((block) => block?.type !== "toolCall" || !missing.has(block.id));
    if (content.length === message.content.length) return message;
    content.push({ type: "text", text: "[Interrupted tool batch. Some calls have no recorded result and their execution status is unknown.]" });
    if (content.some((block) => block?.type === "toolCall")) return { ...message, content };
    return { ...message, content, stopReason: "stop", rawStopReason: undefined };
  };
}

function isDeletableBlock(message, blockIndex) {
  const { role, content } = message ?? {};
  if (role === "user" && blockIndex === 0) {
    return typeof content === "string" ? content.trim() !== "" : Array.isArray(content) &&
      content.some((part) => part?.type === "text" && typeof part.text === "string" && part.text.trim());
  }
  if (role !== "assistant" || !Array.isArray(content)) return false;
  const block = content[blockIndex];
  return (block?.type === "text" && typeof block.text === "string" && block.text.trim() !== "") ||
    (block?.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim() !== "") ||
    (block?.type === "toolCall" && validId(block.id));
}

function addDeletedBlock(blocks, entryId, blockIndex) {
  if (!blocks.has(entryId)) blocks.set(entryId, new Set());
  blocks.get(entryId).add(blockIndex);
}

function removeDeletedBlock(blocks, entryId, blockIndex) {
  const indexes = blocks.get(entryId);
  if (!indexes?.delete(blockIndex)) return false;
  if (!indexes.size) blocks.delete(entryId);
  return true;
}

function readDeletedBlocks(branch) {
  const entries = new Map(), blocks = new Map();
  let indexed = 0;
  for (let index = 0; index < branch.length; index++) {
    const entry = branch[index];
    const restoring = entry.customType === RESTORED_BLOCK_ENTRY;
    if (entry.type !== "custom" || (!restoring && entry.customType !== DELETED_BLOCK_ENTRY)) continue;
    // Most branches have no deletions. Index ancestors only once the first
    // marker needs validation, and only through the last marker encountered.
    for (; indexed < index; indexed++) {
      const ancestor = branch[indexed];
      if (ancestor.type === "message") entries.set(ancestor.id, ancestor);
    }
    const data = entry.data;
    if (data?.version !== 1 || !validId(data.entryId) || !Number.isSafeInteger(data.blockIndex) ||
        data.blockIndex < 0 || !isDeletableBlock(entries.get(data.entryId)?.message, data.blockIndex)) {
      const edit = restoring ? "restoration" : "deletion";
      throw new Error(`Invalid saved block ${edit}; request blocked to protect excluded context`);
    }
    if (restoring) {
      if (!removeDeletedBlock(blocks, data.entryId, data.blockIndex)) {
        throw new Error("Invalid saved block restoration with no matching deletion; request blocked");
      }
    } else {
      addDeletedBlock(blocks, data.entryId, data.blockIndex);
    }
  }
  return blocks;
}

export function prepareContextBlockDeletion(ctx, count) {
  const branch = ctx.sessionManager.getBranch();
  const policy = contextPolicy(ctx, branch), targets = [];
  for (let i = branch.length - 1; i >= 0 && targets.length < count; i--) {
    const entry = branch[i];
    if (entry.type !== "message" || !validId(entry.id)) continue;
    const { role, content } = entry.message ?? {};
    let blockCount = 0;
    if (role === "user") blockCount = 1;
    else if (role === "assistant" && Array.isArray(content)) blockCount = content.length;
    for (let blockIndex = blockCount - 1; blockIndex >= 0 && targets.length < count; blockIndex--) {
      if (!policy.blocks.get(entry.id)?.has(blockIndex) && isDeletableBlock(entry.message, blockIndex)) {
        targets.push({ entryId: entry.id, blockIndex });
        addDeletedBlock(policy.blocks, entry.id, blockIndex);
      }
    }
  }
  return blockEditResult(ctx, targets, policy);
}

export function prepareContextBlockRestoration(ctx, count) {
  const branch = ctx.sessionManager.getBranch();
  const policy = contextPolicy(ctx, branch), targets = [];
  for (let i = branch.length - 1; i >= 0 && policy.blocks.size && targets.length < count; i--) {
    const entry = branch[i];
    if (entry.type !== "custom" || entry.customType !== DELETED_BLOCK_ENTRY) continue;
    const { entryId, blockIndex } = entry.data;
    if (removeDeletedBlock(policy.blocks, entryId, blockIndex)) targets.push({ entryId, blockIndex });
  }
  return blockEditResult(ctx, targets, policy);
}

function blockEditResult(ctx, targets, policy) {
  if (!targets.length) return { targets, policy, includesCompactedHistory: false };
  // Validate the complete projected request even when all deletions were undone.
  policy.active = true;
  const activeIds = new Set(contextEntries(ctx).map(({ id }) => id));
  return { targets, policy, includesCompactedHistory: targets.some(({ entryId }) => !activeIds.has(entryId)) };
}

export function contextPolicy(ctx, branch = ctx.sessionManager.getBranch()) {
  const excluded = new Set(), thinking = new Set();
  const blocks = readDeletedBlocks(branch);
  let active = blocks.size > 0, preserveFutureThinking = false;
  for (const entry of branch) {
    if (entry.type !== "custom") continue;
    if (entry.customType === THINKING_PURGE_ENTRY) {
      const data = entry.data;
      if (data?.version !== 1 || data.preserveFutureThinking !== true || !Array.isArray(data.entryIds) ||
          !data.entryIds.every(validId)) throw new Error("Invalid saved thinking purge; refusing to restore excluded thinking");
      active = preserveFutureThinking = true;
      for (const id of data.entryIds) thinking.add(id);
    } else if (entry.customType === CONTEXT_POLICY_ENTRY) {
      const data = entry.data;
      if (data?.version !== 1 || !Array.isArray(data.changes) || typeof data.preserveFutureThinking !== "boolean" ||
          (data.undoOf !== undefined && !validId(data.undoOf)) ||
          !data.changes.every((change) => validId(change?.entryId) &&
            ["message", "thinking"].includes(change.part) && typeof change.excluded === "boolean")) {
        throw new Error("Invalid saved context selection; request blocked to protect excluded context");
      }
      active = true;
      preserveFutureThinking ||= data.preserveFutureThinking;
      for (const change of data.changes) {
        const target = change.part === "message" ? excluded : thinking;
        if (change.excluded) target.add(change.entryId); else target.delete(change.entryId);
      }
    }
  }
  if (active && typeof ctx.sessionManager.buildContextEntries !== "function") {
    throw new Error("Context selection needs the patched Pi session-context API");
  }
  return { active, excluded, thinking, blocks, preserveFutureThinking };
}

export function clonePolicy(policy) {
  return { ...policy, excluded: new Set(policy.excluded), thinking: new Set(policy.thinking),
    blocks: new Map([...(policy.blocks ?? [])].map(([id, indexes]) => [id, new Set(indexes)])) };
}

// A decision always names a session entry, never a timestamp or matching text.
// Pi clones context messages; occurrence queues recover the entry IDs. Omitting
// thinking from the key also recognizes an already-purged assistant message.
function messageKey(message) {
  return createHash("sha256").update(JSON.stringify([
    message.role, message.timestamp, message.api, message.provider, message.model,
    message.stopReason, message.toolCallId, canonicalToolName(message.toolName),
    message.command, message.output, message.exitCode, message.excludeFromContext,
    Array.isArray(message.content) ? message.content.filter((block) => block?.type !== "thinking")
      .map((block) => block?.type === "toolCall" ? { ...block, name: canonicalToolName(block.name) } : block) : message.content,
  ])).digest("hex");
}
const messageIdentity = (message) => JSON.stringify([message.role, message.timestamp, message.api,
  message.provider, message.model, message.stopReason, message.toolCallId, canonicalToolName(message.toolName)]);

export function contextEntries(ctx, projection) {
  if (typeof ctx.sessionManager.buildContextEntries !== "function") {
    throw new Error("Context selection needs the patched Pi session-context API");
  }
  // Match a request's archived or edited tool result against its model-visible content.
  // Keep original assistant blocks for the picker and block exclusion indices.
  const source = projection ? projection.entries.map(({ sourceEntry, messages }) =>
    sourceEntry.type === "message" && messages[0]?.role === "toolResult" && messages[0] !== sourceEntry.message
      ? { ...sourceEntry, message: messages[0] } : sourceEntry) : ctx.sessionManager.buildContextEntries();
  const entries = source.filter((entry) => entry.type === "message");
  if (entries.some((entry) => !entry.message || typeof entry.message.role !== "string")) {
    throw new Error("Invalid message metadata; context retained");
  }
  return entries;
}

// All calls in one assistant message and their results form one exclusion unit.
// Scope reused call IDs to their most recent preceding assistant, rather than
// grouping unrelated turns by tool name or globally by call ID.
export function toolDependencies(entries) {
  const groups = new Map(), owners = new Map(), orphans = new Set();
  for (const entry of entries) {
    if (!validId(entry.id)) throw new Error("Cannot identify context messages; context retained");
    const message = entry.message;
    if (discardedAssistant(message)) continue;
    if (message?.role === "assistant") {
      const calls = Array.isArray(message.content) ? message.content.filter((b) => b?.type === "toolCall") : [];
      if (!calls.length) continue;
      const group = new Set([entry.id]);
      const callIds = new Set();
      for (const call of calls) {
        if (!validId(call.id) || callIds.has(call.id)) throw new Error("Ambiguous tool-call identity; context retained");
        callIds.add(call.id);
        owners.set(call.id, group);
      }
      groups.set(entry.id, group);
    } else if (message?.role === "toolResult") {
      const group = owners.get(message.toolCallId);
      if (!group) { orphans.add(entry.id); continue; }
      group.add(entry.id);
      groups.set(entry.id, group);
    }
  }
  return { groups, orphans };
}

export function effectiveExclusions(entries, policy) {
  const result = new Set(policy.excluded);
  for (const group of new Set(toolDependencies(entries).groups.values())) {
    if ([...group].some((id) => result.has(id))) for (const id of group) result.add(id);
  }
  applyDeletedMessageExclusions(entries, policy, result);
  return result;
}

export function taskPlanSourceExclusions(branch, policy) {
  const excluded = policy.excluded.size || policy.blocks.size
    ? effectiveExclusions(branch.filter((entry) => entry.type === "message"), policy) : new Set();
  // A plan cites entire entries, so any excluded block can affect its text.
  for (const id of policy.blocks.keys()) excluded.add(id);
  for (const entry of branch) if (entry.type === "context_edit") excluded.add(entry.targetId);
  return excluded;
}

function sourceIsExcluded(ids, excluded) {
  return Array.isArray(ids) && ids.some((id) => excluded.has(id));
}

function planArgumentsReference(args, excluded) {
  if (!args || typeof args !== "object") return false;
  if (sourceIsExcluded(args.goalSourceEntryIds, excluded)) return true;
  if (Object.values(args.relevantFileSources ?? {}).some((ids) => sourceIsExcluded(ids, excluded))) return true;
  for (const list of [args.steps, args.constraints, args.notes]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (sourceIsExcluded(item?.sourceEntryIds, excluded) || (Array.isArray(item?.evidence) &&
          item.evidence.some((evidence) => excluded.has(evidence?.entryId)))) return true;
    }
  }
  return false;
}

export function taskPlanHistoryProjection(branch, policy, excluded = taskPlanSourceExclusions(branch, policy)) {
  if (!excluded.size) return (message) => message;
  const withheldCalls = new Map(), withheldResults = new Set(), pending = new Map();
  function withholdCall(entryId, callId) {
    if (!withheldCalls.has(entryId)) withheldCalls.set(entryId, new Set());
    withheldCalls.get(entryId).add(callId);
  }
  let userId;
  for (const entry of branch) {
    if (entry.type !== "message") continue;
    const { message } = entry;
    if (message.role === "user") userId = entry.id;
    if (message.role === "assistant" && Array.isArray(message.content)) {
      for (const call of message.content) {
        if (call?.type !== "toolCall" || !isPlanTool(call.name)) continue;
        const mutatesPlan = !["show", "clear"].includes(call.arguments?.action);
        const withheld = planArgumentsReference(call.arguments, excluded) || (mutatesPlan && excluded.has(userId));
        if (withheld) withholdCall(entry.id, call.id);
        if (!discardedAssistant(message)) pending.set(call.id, { entryId: entry.id, withheld });
      }
    } else if (message.role === "toolResult") {
      const prior = pending.get(message.toolCallId);
      pending.delete(message.toolCallId);
      if (!isPlanTool(message.toolName)) continue;
      const sources = message.details?.sourceEntryIds;
      if (prior?.withheld || sourceIsExcluded(sources, excluded) || !Array.isArray(sources)) {
        withheldResults.add(entry.id);
        if (prior) withholdCall(prior.entryId, message.toolCallId);
      }
    }
  }
  return (message, id) => {
    if (message.role === "custom" && message.customType === TASK_PLAN_CONTEXT &&
        sourceIsExcluded(message.details?.sourceEntryIds, excluded)) return undefined;
    if (message.role === "toolResult" && withheldResults.has(id)) {
      return { ...message, content: [{ type: "text", text: `[Plan output withheld by /context; ${PLAN_TOOL} show displays permitted current state.]` }],
        details: { withheld: true } };
    }
    const callIds = withheldCalls.get(id);
    if (message.role === "assistant" && callIds && Array.isArray(message.content)) {
      return { ...message, content: message.content.map((block) => block?.type === "toolCall" && callIds.has(block.id)
        ? { type: block.type, id: block.id, name: block.name, arguments: {} } : block) };
    }
    return message;
  };
}

function applyDeletedMessageExclusions(entries, policy, excluded) {
  if (!policy.blocks?.size) return;
  const owners = new Map();
  for (const { id, message } of entries) {
    if (message.role === "user" && policy.blocks.get(id)?.has(0)) {
      excluded.add(id);
    } else if (message.role === "assistant" && !discardedAssistant(message) && Array.isArray(message.content)) {
      const deleted = policy.blocks.get(id);
      for (const [index, block] of message.content.entries()) {
        if (block?.type === "toolCall") owners.set(block.id, deleted?.has(index) === true);
      }
    } else if (message.role === "toolResult") {
      if (owners.get(message.toolCallId)) excluded.add(id);
      owners.delete(message.toolCallId);
    }
  }
}

function retainedBlockIndexes(entry, policy, originalIndexes) {
  return originalIndexes.filter((index, position) => !policy.blocks?.get(entry.id)?.has(index) &&
    !(policy.thinking.has(entry.id) && entry.message.content[position]?.type === "thinking"));
}

export function projectContextEntry(entry, policy, projectPlan = (message) => message, projectInterrupted) {
  let message = entry.message;
  if (message.role === "assistant" && Array.isArray(message.content) && (policy.blocks?.has(entry.id) || policy.thinking.has(entry.id))) {
    const indexes = message.content.map((_, index) => index);
    message = projectedAssistantMessage(entry, policy, indexes, retainedBlockIndexes(entry, policy, indexes));
  }
  if (message) message = projectPlan(message, entry.id);
  if (message && projectInterrupted) message = projectInterrupted(message, entry.id);
  if (message) return message === entry.message ? entry : { ...entry, message };
}

export function sessionEntryProjection(ctx, activeEntries, branch = ctx.sessionManager.getBranch()) {
  const policy = contextPolicy(ctx, branch);
  const messages = activeEntries.filter(entry => entry.type === "message");
  const available = new Set(messages.map(entry => entry.id));
  if (available.size !== messages.length) throw new Error("Ambiguous session entry IDs in context projection");
  const excluded = effectiveExclusions(messages, policy);
  const projectPlan = taskPlanHistoryProjection(branch, policy);
  const projectInterrupted = interruptedToolProjection(branch);
  return entry => {
    if (entry.type === "custom_message") return projectPlan({ role: "custom", ...entry }) ? entry : undefined;
    if (entry.type === "compaction") {
      const summary = checkpointSummaryForContext(entry, branch, policy);
      return summary === entry.summary ? entry : { ...entry, summary };
    }
    if (entry.type !== "message") return entry;
    if (!available.has(entry.id) || excluded.has(entry.id) || entry.message?.excludeFromContext === true ||
        entry.message?.stopReason === "error") return undefined;
    return projectContextEntry(entry, policy, projectPlan, projectInterrupted);
  };
}

function projectedAssistantMessage(entry, policy, indexes, retained) {
  if (!retained.length && policy.blocks?.has(entry.id)) return undefined;
  if (retained.length === indexes.length) return entry.message;
  const selected = new Set(retained);
  return { ...entry.message, content: entry.message.content.filter((_, i) => selected.has(indexes[i])) };
}

function originalBlockIndexes(original, content) {
  if (!Array.isArray(original) || !Array.isArray(content)) {
    throw new Error("Cannot safely identify the deleted block in a changed message; request blocked");
  }
  const indexes = original.map((_, index) => index);
  if (content.length === original.length && content.every((block, index) =>
    block?.type === original[index]?.type && (block?.type !== "thinking" ||
      JSON.stringify(block) === JSON.stringify(original[index])))) return indexes;
  // Pi or another context filter can omit thinking in an otherwise identical message.
  // A partially changed thinking layout cannot be associated safely by index.
  const withoutThinking = indexes.filter((index) => original[index]?.type !== "thinking");
  if (content.length === withoutThinking.length && content.every((block, index) =>
    block?.type === original[withoutThinking[index]]?.type)) return withoutThinking;
  throw new Error("Cannot safely identify the deleted block in a changed message; request blocked");
}

export function changeSelection(entries, policy, ids, part, excluded) {
  const next = clonePolicy(policy), available = new Map(entries.map((entry) => [entry.id, entry]));
  const dependencies = toolDependencies(entries);
  for (const id of ids) {
    const entry = available.get(id);
    if (!entry) throw new Error("The selected message is no longer in the active context");
    if (part === "thinking") {
      if (!hasThinking(entry.message)) continue;
      if (excluded) next.thinking.add(id); else next.thinking.delete(id);
      next.preserveFutureThinking = true;
    } else if (part === "message") {
      for (const member of dependencies.groups.get(id) ?? [id]) {
        if (excluded) next.excluded.add(member); else next.excluded.delete(member);
      }
    } else throw new Error("Unknown context selection action");
  }
  next.active = true;
  return next;
}

export function selectionChanges(before, after) {
  const changes = [];
  for (const [part, key] of [["message", "excluded"], ["thinking", "thinking"]]) {
    for (const id of new Set([...before[key], ...after[key]])) {
      if (before[key].has(id) !== after[key].has(id)) {
        changes.push({ entryId: id, part, excluded: after[key].has(id) });
      }
    }
  }
  return changes;
}

export function checkpointSummaryWithoutLegacyPlan(entry) {
  const summary = entry.summary;
  const continuity = entry.details?.continuity;
  const restoration = continuity?.restoration;
  if (continuity?.appendedToSummary !== true || restoration?.version !== 1 || typeof restoration.text !== "string" ||
      !restoration.text.startsWith(`${LEGACY_RESTORATION_HEADER}Plan mode: `)) return summary;

  // Replace the exact stored appendix. The preceding checkpoint prose is free-form.
  const appendix = `\n\n${restoration.text}`;
  const start = summary.lastIndexOf(appendix);
  if (start === -1) return summary;
  const end = restoration.text.indexOf("\n\n", LEGACY_RESTORATION_HEADER.length);
  const remaining = end === -1 ? "" : restoration.text.slice(end + 2);
  return `${summary.slice(0, start)}\n\n${LEGACY_RESTORATION_HEADER}${remaining}${summary.slice(start + appendix.length)}`;
}

const resumeFallbacks = ["Deliverable: Consult the latest visible user request and source records.",
  "Last observed result: The cited result is unavailable in the selected context.",
  "Next action: Re-establish the current state from permitted sources before acting."];

/** Withhold prose dependent on a no-longer-visible structured checkpoint source. */
export function checkpointSummaryForContext(entry, branch, policy) {
  const summary = checkpointSummaryWithoutLegacyPlan(entry);
  const local = entry.details?.localCheckpoint === true;
  const label = entry.details?.checkpointComplete === false
    ? "Partial checkpoint. Confirm the current state from visible evidence before acting.\n\n" : "";
  if (!(local || entry.details?.continuity?.records) || !summary.includes("[entry")) return label + summary;
  const excluded = taskPlanSourceExclusions(branch, policy);
  const visible = new Set();
  const boundary = branch.findIndex((source) => source.id === entry.id);
  for (let index = 0; index < boundary; index++) {
    const source = branch[index];
    if (!excluded.has(source.id) && source.message?.excludeFromContext !== true && source.message?.stopReason !== "error") {
      visible.add(source.id);
    }
  }
  const withheld = (text) => [...text.matchAll(/\[entry\s+([\w.-]+)\]/g)].some(([, id]) => !visible.has(id));
  if (!withheld(summary)) return label + summary;

  const lines = summary.split(/\r?\n/);
  let resumeEnd = 0;
  if (/^#{1,3}\s+Resume\s*$/iu.test(lines[0])) {
    const fields = [];
    for (let index = 1; index < lines.length && fields.length < resumeFallbacks.length; index++) {
      if (lines[index].trim()) fields.push(index);
    }
    if (fields.length === resumeFallbacks.length) {
      const invalid = fields.map((index) => withheld(lines[index]));
      for (const [index, line] of fields.entries()) {
        if (invalid[index] || (index === fields.length - 1 && invalid.some(Boolean))) lines[line] = resumeFallbacks[index];
      }
      resumeEnd = fields.at(-1) + 1;
    }
  }
  const resume = lines.slice(0, resumeEnd).join("\n");
  const remaining = lines.slice(resumeEnd).join("\n").split(/\n[\t ]*\n/).filter((paragraph) => !withheld(paragraph)).join("\n\n");
  return label + ([resume, remaining.trim()].filter(Boolean).join("\n\n") || "Resume from the latest visible user request and source records.");
}

function projectCheckpointContext(messages, ctx, branch, policy) {
  if (messages.some((message) => message.role === "custom" && message.customType === CONTINUITY_RECORDS_CONTEXT)) {
    messages = messages.filter((message) => message.role !== "custom" || message.customType !== CONTINUITY_RECORDS_CONTEXT);
  }
  const index = messages.findIndex((message) => message.role === "compactionSummary");
  if (index === -1) return messages;
  const entry = branch.findLast((entry) => entry.type === "compaction");
  const continuity = entry?.details?.continuity;
  const message = messages[index];
  if (!(continuity?.restoration || continuity?.records || entry?.details?.checkpointComplete === false) ||
      (message.summary !== entry.summary && identified.get(message)?.id !== entry.id)) return messages;

  const summary = checkpointSummaryForContext(entry, branch, policy);
  let projected = messages;
  if (summary !== message.summary) {
    const checkpoint = { ...message, summary };
    identified.set(checkpoint, { id: entry.id });
    projected = messages.with(index, checkpoint);
  }
  const records = continuityContextMessage(entry, branch, policy);
  if (records) {
    // Keep user corrections in the retained tail later than historical records.
    projected = [...projected.slice(0, index + 1), { role: "custom", ...records, timestamp: message.timestamp },
      ...projected.slice(index + 1)];
  }
  // Immediate continuation after auto-compaction can bypass before_agent_start.
  // Recover from the live branch if the retained context has no current excerpt.
  const plan = taskPlanStartMessage(ctx, undefined, { branch, policy });
  if (!plan?.content || projected.findLast((candidate) => candidate.role === "custom" &&
      candidate.customType === TASK_PLAN_CONTEXT)?.content === plan.content) return projected;

  // Keep the checkpoint prefix stable and leave a trailing assistant turn or
  // tool call batch intact. Pi converts custom context into a user-role message.
  let insert = projected.length;
  while (projected[insert - 1]?.role === "toolResult") insert--;
  if (projected[insert - 1]?.role === "assistant") insert--;
  const context = { role: "custom", ...plan, timestamp: projected[insert - 1]?.timestamp ?? message.timestamp };
  return [...projected.slice(0, insert), context, ...projected.slice(insert)];
}

export function filterContext(messages, ctx, override) {
  const branch = ctx.sessionManager.getBranch();
  const policy = override ?? contextPolicy(ctx, branch);
  const projectInterrupted = interruptedToolProjection(branch);
  if (!policy.active && !projectInterrupted) return projectCheckpointContext(messages, ctx, branch, policy);
  const projectPlan = taskPlanHistoryProjection(branch, policy);
  const entries = contextEntries(ctx, ctx.sessionManager.buildSessionProjection?.());
  const excluded = effectiveExclusions(entries, policy), queues = new Map(), selectedIdentities = new Set();
  const available = new Map(entries.map((entry) => [entry.id, entry]));
  const roles = new Set(entries.map((entry) => entry.message.role));
  for (const entry of entries) {
    const key = messageKey(entry.message);
    if (!queues.has(key)) queues.set(key, []);
    queues.get(key).push(entry.id);
    if (excluded.has(entry.id) || policy.thinking.has(entry.id) || policy.blocks?.has(entry.id)) {
      selectedIdentities.add(messageIdentity(entry.message));
    }
  }
  const offsets = new Map(), result = [];
  for (const message of messages) {
    if (message.role === "custom") {
      const output = projectPlan(message);
      if (output) result.push(output);
      continue;
    }
    if (!roles.has(message.role) && message.role !== "toolResult") { result.push(message); continue; }
    const key = messageKey(message), offset = offsets.get(key) ?? 0;
    offsets.set(key, offset + 1);
    const known = identified.get(message);
    const id = available.has(known?.id) ? known.id : queues.get(key)?.[offset];
    if (!id) {
      if (message.role === "toolResult") {
        throw new Error("Unrecorded tool result in selected context; request blocked instead of inventing a result");
      }
      if (selectedIdentities.has(messageIdentity(message))) {
        throw new Error("Cannot safely associate a changed selected message with its entry; request blocked");
      }
      result.push(message); continue; // New, not-yet-saved input is never implicitly excluded.
    }
    if (excluded.has(id)) continue;
    let output = message, blockIndexes;
    if (policy.blocks?.has(id)) {
      const indexes = known?.id === id && known.blockIndexes && known.blockIndexes.length === message.content?.length
        ? known.blockIndexes : originalBlockIndexes(available.get(id).message.content, message.content);
      blockIndexes = retainedBlockIndexes({ id, message }, policy, indexes);
      output = projectedAssistantMessage({ id, message }, policy, indexes, blockIndexes);
      if (!output) continue;
    } else if (policy.thinking.has(id) && hasThinking(message)) {
      output = { ...message, content: message.content.filter((block) => block?.type !== "thinking") };
    }
    output = projectPlan(output, id);
    if (projectInterrupted) {
      const repaired = projectInterrupted(output, id);
      if (blockIndexes && repaired !== output) {
        blockIndexes = repaired.content.map((block) => blockIndexes[output.content.indexOf(block)]);
      }
      output = repaired;
    }
    identified.set(output, { id, blockIndexes });
    result.push(output);
  }
  assertToolPairs(result);
  return projectCheckpointContext(result, ctx, branch, policy);
}

function assertToolPairs(messages) {
  const pending = new Set();
  for (const message of messages) {
    if (discardedAssistant(message)) continue;
    if (message.role === "assistant") {
      for (const block of Array.isArray(message.content) ? message.content : []) {
        if (block?.type === "toolCall") {
          if (pending.has(block.id)) throw new Error("Ambiguous unfinished tool calls in selected context; request blocked");
          pending.add(block.id);
        }
      }
    } else if (message.role === "toolResult") {
      if (!pending.has(message.toolCallId)) throw new Error("Context selection would leave an orphan tool result; request blocked");
      pending.delete(message.toolCallId);
    }
  }
  if (pending.size) throw new Error("Context selection would retain a tool call with missing results; exclude the whole message instead");
}

// Pi catches context-hook errors and otherwise continues with the old messages.
// Remember a failure and reject in before_provider_request, where errors propagate.
export function filteredRequestContext(messages, ctx) {
  const key = sessionKey(ctx);
  try {
    const result = filterContext(messages, ctx);
    failures.delete(key);
    return result;
  } catch (error) {
    failures.set(key, error.message);
    throw policyFailure(error.message);
  }
}

export function assertContextReady(ctx) {
  try { contextPolicy(ctx); } // Validate saved metadata even if the context hook did not run.
  catch (error) { throw policyFailure(error.message); }
  if (failures.has(sessionKey(ctx))) throw policyFailure(failures.get(sessionKey(ctx)));
}

export function clearContextFailure(ctx) { failures.delete(sessionKey(ctx)); }

export function contextRows(ctx) {
  let turn = 0;
  return contextEntries(ctx).map((entry, index) => {
    if (entry.message?.role === "user") turn++;
    return { ...entry, index, turn };
  });
}

export function blockCharacters(block) {
  if (block?.type === "text") return (block.text ?? "").length;
  if (block?.type === "thinking") return (block.thinking ?? "").length;
  if (block?.type === "toolCall") return (block.name ?? "").length + JSON.stringify(block.arguments ?? {}).length;
  return block?.type === "image" ? 4800 : 0;
}

export const estimateTokensFromChars = (chars) => Math.ceil(chars / 4) + 8;

export function estimateMessageTokens(message) {
  if (message.role === "bashExecution") return estimateTokensFromChars((message.command ?? "").length + (message.output ?? "").length);
  if (typeof message.summary === "string") return estimateTokensFromChars(message.summary.length);
  if (typeof message.content === "string") return estimateTokensFromChars(message.content.length);
  return estimateTokensFromChars((message.content ?? []).reduce((sum, block) => sum + blockCharacters(block), 0));
}
