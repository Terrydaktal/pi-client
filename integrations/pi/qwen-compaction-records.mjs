import { createHash } from "node:crypto";
import { contextPolicy, taskPlanSourceExclusions } from "./qwen-context-policy.mjs";
import { TASK_PLAN_ENTRY, literalArgv, taskPlanState } from "./qwen-task-plan.mjs";
import { canonicalToolName } from "./qwen-tool-names.mjs";
import { LIVE_ARCHIVE_SCHEMA, shellJobReceipt } from "./qwen-tool-output-condense.mjs";

export const CONTINUITY_RECORDS_VERSION = "qwen-compaction-records-v1";
export const CONTINUITY_RECORDS_CONTEXT = "qwen-compaction-records";
const HEADER = "### Source-linked continuity\n" +
  "Exact user wording is quoted in branch order. Apply requirements within their original scope and follow later corrections where they conflict. " +
  "Historical permissions and scoped action requests apply to their original task. Verify authority for new side effects. " +
  "Tool records describe observed results or missing receipts.\n";
const MAX_CLAUSE = 800;
const MAX_RESULT = 240;
const quotas = { constraint: 24, correction: 8, permission: 4, request: 1, unresolved: 8, result: 8 };
const kinds = Object.keys(quotas);
const latestFirst = new Set(["correction", "permission", "request", "unresolved", "result"]);
const labels = { constraint: "User requirement", correction: "User correction", permission: "Historical user permission",
  request: "User request", unresolved: "Tool call with no recorded result", result: "Observed tool result" };
const correction = /^(?:actually\b|correction\b|clarification\b|update\s*:|to clarify\b|I (?:meant|changed my mind)\b|instead\b|use\b.+\binstead of\b)|\b(?:supersedes?|replaces?|withdraws?|ignore|disregard)\s+(?:the\s+)?(?:(?:prior|earlier|previous)\s+)?(?:(?:source|user|message)\s+)?entry\b/iu;
const permission = /^(?:I (?:approve|authorize|authorise|give (?:you )?permission)\b|you (?:may|have (?:my )?permission)\b|(?:yes,?\s+)?go ahead\b|permission granted\b)/iu;
const gitRequestPrefix = /^(?:(?:please|now|then)\s+)*(?:(?:can|could|would) you\s+|(?:go ahead and|you may)\s+)?(?:git\s+)?/iu;
const constraint = /\b(?:always|never|must|do not|don['’]t|cannot|can['’]t|only|unless|required|make sure)\b|^(?:no\s+(?:new\s+)?\w+|keep|preserve|avoid|retain|leave|ensure|requirement|constraint)\b/iu;
const explicitSupersession = /^(?:(?:correction|update|clarification)\s*[:,]\s*|(?:this|please)\s+)?(?:supersedes?|replaces?|withdraws?|ignore|disregard)\s+(?:the\s+)?(?:(?:prior|earlier|previous)\s+)?(?:(?:source|user|message)\s+)?entry\s+[`"'\[]?([\w:-]+(?:\.[\w:-]+)*)/iu;
const validId = (value) => typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\x00-\x1f\x7f]/u.test(value);
const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const quoted = (value) => JSON.stringify(value).replace(/[<>\u2028\u2029]/gu,
  (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
const clauseCache = new WeakMap();

function requestedGitOperations(clause) {
  const action = clause.replace(gitRequestPrefix, "");
  const explicit = /^(commit|push)\b/iu.exec(action)?.[1]?.toLowerCase();
  if (explicit) {
    const second = /\band\s+(?:git\s+)?(commit|push)\b/iu.exec(action)?.[1]?.toLowerCase();
    return second && second !== explicit ? [explicit, second] : [explicit];
  }
  return /^make\s+(?:(?:all|each) of\s+)?(?:(?:these|the|those)\s+)?commits?\b/iu.test(action) ? ["commit"] : [];
}

function gitOperation(tool, command) {
  if (tool !== "run_shell_command" || typeof command !== "string" || !/^(?:\/usr\/bin\/)?git\s/u.test(command.trimStart())) return undefined;
  try {
    const argv = literalArgv(command);
    let index = 1;
    while (argv[index] === "-C" && argv[index + 1]) index += 2;
    return ["commit", "push"].includes(argv[index]) ? argv[index] : undefined;
  } catch { return undefined; }
}

function checkedBranch(branch) {
  const positions = new Map();
  for (let index = 0; index < branch.length; index++) {
    const entry = branch[index];
    if (!validId(entry?.id) || positions.has(entry.id)) throw new Error("Ambiguous continuity source entry identity");
    positions.set(entry.id, index);
  }
  return positions;
}

function textBlocks(message) {
  if (typeof message.content === "string") return [message.content];
  return (Array.isArray(message.content) ? message.content : [])
    .map((block) => block?.type === "text" && typeof block.text === "string" ? block.text : undefined);
}

function userClauses(message) {
  // Entries are immutable in the live journal. Branch and policy are applied
  // after extraction so a cached clause never bypasses source visibility.
  const cached = clauseCache.get(message);
  if (cached) return cached;
  const clauses = [];
  for (const [blockIndex, block] of textBlocks(message).entries()) {
    if (!block) continue;
    let fence;
    for (const match of block.matchAll(/[^\r\n]+/gu)) {
      const raw = match[0];
      const delimiter = /^\s*(`{3,}|~{3,})/u.exec(raw)?.[1];
      if (delimiter) {
        if (!fence) fence = delimiter;
        else if (delimiter[0] === fence[0] && delimiter.length >= fence.length) fence = undefined;
        continue;
      }
      if (fence || /^\s*>/u.test(raw)) continue;
      const line = raw.trim();
      if (!line) continue;
      const clause = line.replace(/^(?:[-*+] |\d+[.)] |#{1,6} |[*_]{1,2})+/u, "");
      const operations = requestedGitOperations(clause);
      const target = explicitSupersession.exec(clause)?.[1];
      const kind = target || correction.test(clause) ? "correction" : permission.test(clause) || operations.length ? "permission" :
        constraint.test(clause) ? "constraint" : "request";
      clauses.push({ kind, text: line, blockIndex, start: match.index + raw.indexOf(line),
        ...(operations.length ? { operations } : {}),
        ...(target ? { target } : {}) });
    }
  }
  clauseCache.set(message, clauses);
  return clauses;
}

function userRecords(branch, excluded) {
  const records = [], superseded = new Set(), userIds = new Set();
  let latestRequest;
  for (const entry of branch) {
    if (entry.type !== "message" || entry.message?.role !== "user" || excluded.has(entry.id) ||
        entry.message.excludeFromContext === true) continue;
    userIds.add(entry.id);
    latestRequest = undefined;
    for (const { target, ...clause } of userClauses(entry.message)) {
      const record = { ...clause, sourceEntryIds: [entry.id], ...(clause.operations ? { operations: [...clause.operations] } : {}) };
      if (clause.kind === "request") {
        if (!latestRequest && !/^(?:continue|go on|yes|ok(?:ay)?)[.!]?$/iu.test(clause.text)) latestRequest = record;
        continue;
      }
      if (target && target !== entry.id && userIds.has(target)) {
        record.supersedesEntryIds = [target];
        superseded.add(target);
      }
      records.push(record);
    }
  }
  if (latestRequest) records.push(latestRequest);
  const seen = new Set();
  return records.reverse().filter((record) => {
    if (superseded.has(record.sourceEntryIds[0])) return false;
    const key = JSON.stringify([record.kind, record.text]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).reverse();
}

function resultExcerpt(message) {
  const block = textBlocks(message).find((text) => text?.trim());
  if (!block) return undefined;
  if (block.length <= MAX_RESULT) return { text: block };
  let end = Math.floor(MAX_RESULT / 2), start = block.length - end;
  if (/[\uD800-\uDBFF]/u.test(block[end - 1])) end--;
  if (/[\uDC00-\uDFFF]/u.test(block[start])) start++;
  return { text: block.slice(0, end), textTail: block.slice(start), excerpt: true };
}

function resultReceipt(message) {
  const archive = message.details?.qwenToolResultArchive;
  const job = shellJobReceipt(message);
  const exit = message.details?.shellExit;
  return {
    ...(archive?.schema === LIVE_ARCHIVE_SCHEMA && /^[a-f0-9]{64}$/u.test(archive.sha256) &&
      Number.isSafeInteger(archive.bytes) && archive.bytes >= 0 ? { archiveSha256: archive.sha256 } : {}),
    ...(job ? { jobId: job.job_id, jobStatus: job.status, ...(job.exit_code !== null ? { exitCode: job.exit_code } : {}) }
      : exit?.outcome === "exited" && Number.isSafeInteger(exit.code) ? { exitCode: exit.code } : {}),
  };
}

function toolRecords(branch, excluded, { retained = new Set(), evidence = new Set(), userOperations = new Map(), checkPending } = {}) {
  const pending = new Map(), records = [];
  let userEntryId;
  for (const entry of branch) {
    if (entry.type === "message" && entry.message?.role === "user") userEntryId = entry.id;
    if (entry.type !== "message" || excluded.has(entry.id) || entry.message?.excludeFromContext === true) continue;
    const message = entry.message;
    if (message?.role === "assistant" && !["error", "aborted"].includes(message.stopReason) && Array.isArray(message.content)) {
      for (const block of message.content) {
        if (block?.type !== "toolCall" || (checkPending && !checkPending.has(block.id)) || !validId(block.id) || !validId(block.name)) continue;
        const tool = canonicalToolName(block.name);
        if (tool === "manage_task_plan") continue;
        const operation = checkPending ? undefined : gitOperation(tool, block.arguments?.command);
        const sameTurnRequest = operation && userOperations.get(userEntryId)?.has(operation) ? userEntryId : undefined;
        pending.set(block.id, pending.has(block.id) ? null : { tool, entryId: entry.id, operation, sameTurnRequest });
      }
    } else if (message?.role === "toolResult") {
      const call = pending.get(message.toolCallId);
      if (call && call.tool !== canonicalToolName(message.toolName)) continue;
      pending.delete(message.toolCallId);
      if (checkPending || !call || typeof message.isError !== "boolean") continue;
      const sourceEntryIds = [call.sameTurnRequest, call.entryId, entry.id].filter(Boolean);
      const isEvidence = evidence.has(entry.id);
      if (sourceEntryIds.every((id) => retained.has(id))) continue;
      records.push({ kind: "result", sourceEntryIds, tool: call.tool, toolCallId: message.toolCallId, isError: message.isError,
        ...(call.operation ? { operation: call.operation, ...(call.sameTurnRequest ? { sameTurnRequest: call.sameTurnRequest } : {}) } : {}),
        ...resultReceipt(message),
        ...(isEvidence || message.isError || call.operation ? resultExcerpt(message) : {}), ...(isEvidence ? { planEvidence: true } : {}) });
    }
  }
  for (const [toolCallId, call] of pending) if (call) {
    records.push({ kind: "unresolved", sourceEntryIds: [call.entryId], tool: call.tool, toolCallId });
  }
  return records;
}

function planReference(ctx, branch, excluded) {
  const entry = branch.findLast((candidate) => candidate.type === "custom" && candidate.customType === TASK_PLAN_ENTRY);
  if (!entry) return { plan: undefined, evidence: new Set() };
  const { mode, plan } = taskPlanState(ctx, { branch });
  const evidence = new Set((plan?.steps ?? []).flatMap((step) => step.evidence.map((item) => item.entryId))
    .filter((id) => !excluded.has(id)));
  return { plan: { entryId: entry.id, mode, hasPlan: Boolean(plan) }, evidence };
}

function chooseRecords(records, positions) {
  const order = (record) => positions.get(record.sourceEntryIds.at(-1));
  const kept = [], omitted = {};
  for (const kind of kinds) {
    const matches = records.filter((record) => record.kind === kind);
    const bounded = matches.filter((record) => (record.text?.length ?? 0) <= MAX_CLAUSE).sort((a, b) =>
      Number(Boolean(b.planEvidence)) - Number(Boolean(a.planEvidence)) || Number(Boolean(b.sameTurnRequest)) - Number(Boolean(a.sameTurnRequest)) ||
      Number(Boolean(b.isError)) - Number(Boolean(a.isError)) ||
      (latestFirst.has(kind) ? order(b) - order(a) : order(a) - order(b)));
    kept.push(...bounded.slice(0, quotas[kind]));
    if (matches.length > Math.min(quotas[kind], bounded.length)) omitted[kind] = matches.length - Math.min(quotas[kind], bounded.length);
  }
  return { records: kept.sort((a, b) => order(a) - order(b) || (a.start ?? 0) - (b.start ?? 0)), omitted };
}

/** Capture selected branch records from source entries, not previous summary text. */
export function captureContinuityRecords(ctx, { retainedEntryIds = [], branch = ctx.sessionManager.getBranch() } = {}) {
  const positions = checkedBranch(branch);
  const policy = contextPolicy(ctx, branch);
  const excluded = taskPlanSourceExclusions(branch, policy);
  const retained = new Set(retainedEntryIds);
  const { plan, evidence } = planReference(ctx, branch, excluded);
  const users = userRecords(branch, excluded);
  const userOperations = new Map();
  for (const record of users) if (record.operations?.length) {
    const userEntryId = record.sourceEntryIds[0];
    userOperations.set(userEntryId, new Set([...(userOperations.get(userEntryId) ?? []), ...record.operations]));
  }
  const tools = toolRecords(branch, excluded, { retained, evidence, userOperations });
  const archivedUsers = users.filter((record) => !retained.has(record.sourceEntryIds[0]));
  const report = { version: CONTINUITY_RECORDS_VERSION, ...chooseRecords([...archivedUsers, ...tools], positions), ...(plan ? { plan } : {}) };
  return { ...report, digest: digest(report) };
}

function recordRow(record) {
  const sources = quoted(record.sourceEntryIds);
  const supersedes = record.supersedesEntryIds?.length ? `, supersedes ${quoted(record.supersedesEntryIds)}` : "";
  if (!record.tool) {
    const label = record.kind === "permission" && record.operations ? "Historical scoped action request" : labels[record.kind];
    return `- ${label} ${sources}${supersedes} ${quoted(record.text)}\n`;
  }
  const result = record.kind === "result" ? `, status ${record.isError ? "error" : "result received"}` : ", execution status unknown";
  const operation = record.operation ? `, git ${record.operation} invocation` : "";
  const request = record.sameTurnRequest ? `, same user turn as action request ${quoted(record.sameTurnRequest)}` : "";
  const job = record.jobId ? `, job ${quoted(record.jobId)} last observed ${quoted(record.jobStatus)}` : "";
  const exit = Number.isSafeInteger(record.exitCode) ? `, exit ${record.exitCode}` : "";
  const archive = record.archiveSha256 ? `, archive sha256=${quoted(record.archiveSha256)}` : "";
  const output = record.excerpt ? `, output head ${quoted(record.text)}, output tail ${quoted(record.textTail)}`
    : record.text ? `, output ${quoted(record.text)}` : "";
  return `- ${labels[record.kind]} ${sources}, ${quoted(record.tool)}, call ${quoted(record.toolCallId)}${operation}${request}${result}${job}${exit}${archive}${output}\n`;
}

export function renderContinuityRecords(report, { maxChars = 6000, includePlan = true } = {}) {
  if (!Number.isSafeInteger(maxChars) || maxChars < 0 || maxChars > 20000) throw new Error("Invalid continuity character budget");
  if (report?.version !== CONTINUITY_RECORDS_VERSION) return "";
  const rows = new Map(), priorities = ["correction", "constraint", "unresolved", "request", "permission", "result"];
  const omitted = Object.values(report.omitted).reduce((sum, count) => sum + count, 0);
  const notice = (count) => count ? `[${count} additional record(s) omitted. Exact source remains in branch history.]\n` : "";
  const plan = includePlan && report.plan ? `Current task plan source ${quoted(report.plan.entryId)}, mode ${report.plan.mode}. Use the live plan projection for current state.\n` : "";
  const planRow = HEADER.length + plan.length + notice(omitted + report.records.length).length <= maxChars ? plan : "";
  let remaining = maxChars - HEADER.length - planRow.length;
  for (const kind of priorities) {
    const records = report.records.filter((record) => record.kind === kind);
    for (const record of latestFirst.has(kind) ? records.reverse() : records) {
      const row = recordRow(record);
      if (row.length + notice(omitted + report.records.length - rows.size - 1).length > remaining) continue;
      rows.set(record, row);
      remaining -= row.length;
    }
  }
  const footer = notice(omitted + report.records.length - rows.size);
  if (!rows.size && !planRow && (!footer || footer.length > remaining)) return "";
  return HEADER + planRow + report.records.map((record) => rows.get(record) ?? "").join("") + footer;
}

/** Revalidate a saved report against the currently selected branch and exclusions. */
export function continuityContextMessage(entry, branch, policy) {
  const saved = entry?.details?.continuity?.records;
  if (saved?.version !== CONTINUITY_RECORDS_VERSION || !Array.isArray(saved.records) || !saved.omitted ||
      !branch.some((candidate) => candidate?.id === entry.id)) return undefined;
  const { digest: hash, ...report } = saved;
  if (hash !== digest(report)) return undefined;
  const positions = checkedBranch(branch);
  const excluded = taskPlanSourceExclusions(branch, policy);
  const sourceEnd = positions.get(entry.id);
  const byId = new Map(branch.map((candidate) => [candidate.id, candidate]));
  const userSources = new Set(report.records.filter((record) => record && !record.tool).map((record) => record.sourceEntryIds?.[0]));
  const userKey = (record) => JSON.stringify([record.sourceEntryIds[0], record.blockIndex, record.start, record.text]);
  const activeUserRecords = new Set(userSources.size ? userRecords(branch, excluded)
    .filter((record) => userSources.has(record.sourceEntryIds[0])).map(userKey) : []);
  const checkPending = new Set(report.records.filter((record) => record?.kind === "unresolved").map((record) => record.toolCallId));
  const pending = new Map(checkPending.size ? toolRecords(branch, excluded, { checkPending })
    .map((record) => [record.toolCallId, record.sourceEntryIds[0]]) : []);
  const records = report.records.filter((record) => {
    if (!kinds.includes(record?.kind) || !Array.isArray(record.sourceEntryIds) || !record.sourceEntryIds.length ||
        !record.sourceEntryIds.every((id) => positions.get(id) < sourceEnd && !excluded.has(id) &&
          byId.get(id)?.message?.excludeFromContext !== true)) return false;
    if (record.kind === "unresolved") return pending.get(record.toolCallId) === record.sourceEntryIds[0];
    if (record.kind === "result") return byId.get(record.sourceEntryIds.at(-1))?.message?.toolCallId === record.toolCallId;
    return activeUserRecords.has(userKey(record));
  }).map((record) => record.supersedesEntryIds ? { ...record,
    supersedesEntryIds: record.supersedesEntryIds.filter((id) => positions.get(id) < sourceEnd && !excluded.has(id)) } : record);
  const content = renderContinuityRecords({ ...report, records }, { includePlan: false });
  if (!content) return undefined;
  return { customType: CONTINUITY_RECORDS_CONTEXT, content, display: false };
}
