import { contextPolicy, TASK_PLAN_CONTEXT, taskPlanHistoryProjection, taskPlanSourceExclusions } from "./qwen-context-policy.mjs";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { canonicalToolName, toolNamesMatch } from "./qwen-tool-names.mjs";
import { toolResultContextMaxBytes } from "./qwen-tool-output-condense.mjs";

const LEGACY_TOOL_NAME = "qwen_plan";
const TOOL_NAME = canonicalToolName(LEGACY_TOOL_NAME);
const SESSION_SEARCH_TOOL_NAME = canonicalToolName("session_search");
const REHYDRATE_TOOL_NAME = canonicalToolName("qwen_rehydrate_tool_turn");

export const TASK_PLAN_ENTRY = "qwen-task-plan";
export { TASK_PLAN_CONTEXT };
export const TASK_PLAN_VERSION = 1;
export const DEFAULT_PLAN_CONTEXT_CHARS = 3000;
const STATUSES = ["pending", "in_progress", "completed", "blocked"];
const MAX_STEPS = 30;
const PLAN_SECTIONS = ["goal", "steps", "files", "constraints", "notes"];
const STEP_SECTIONS = ["files", "sources", "evidence"];
const MAX_EXPLICIT_SOURCES = 8;
const ID = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,63}$/;
const GENERATED_ID = /^s[1-9][0-9]*$/;
const emptyState = () => ({ version: TASK_PLAN_VERSION, mode: "execute", plan: null });
const clone = (value) => structuredClone(value);
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const own = (value, key) => Object.hasOwn(value, key) ? value[key] : undefined;
function keys(value, allowed, label) {
  if (!object(value) || Object.keys(value).some((key) => !allowed.includes(key))) throw new Error(`Invalid ${label} fields`);
}
function text(value, limit, label) {
  if (typeof value !== "string" || !value.trim() || value.length > limit || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value)) {
    throw new Error(`${label} must be nonempty text of at most ${limit} characters`);
  }
  return value.trim();
}
function list(value, max, mapper, label) {
  if (!Array.isArray(value) || value.length > max) throw new Error(`${label} must be an array of at most ${max} items`);
  return value.map(mapper);
}
function sources(value, available, max = MAX_EXPLICIT_SOURCES, field = "sourceEntryIds") {
  const result = list(value, max, (id) => text(id, 256, "Source entry ID"), "Source entry IDs");
  if (new Set(result).size !== result.length) throw new Error("Duplicate source entry IDs");
  const unknown = available && result.find((id) => !available.has(id));
  if (unknown) {
    throw new Error(`${field}: entry ID ${JSON.stringify(unknown)} is not on the selected session branch. Search with pi_session_search in the current session and use the returned entry ID, or omit optional citations.`);
  }
  return result;
}
function files(value) {
  const result = list(value, 40, (path) => text(path, 512, "Relevant file"), "Relevant files");
  if (new Set(result).size !== result.length) throw new Error("Duplicate relevant files");
  return result;
}
function annotations(value, max, available, label) {
  return list(value, max, (item) => {
    keys(item, ["text", "sourceEntryIds"], label);
    return { text: text(item.text, 400, label),
      sourceEntryIds: sources(item.sourceEntryIds, available, Infinity, `${label}.sourceEntryIds`) };
  }, label);
}
function stepId(value) {
  if (typeof value !== "string" || !ID.test(value)) throw new Error("Step ID must be a stable string identifier of at most 64 characters");
  return value;
}
function validateStep(step, available) {
  keys(step, ["id", "title", "status", "sourceEntryIds", "relevantFiles", "evidence"], "step");
  stepId(step.id);
  if (!STATUSES.includes(step.status)) throw new Error("Invalid step status");
  return { id: step.id, title: text(step.title, 280, "Step title"), status: step.status,
    sourceEntryIds: sources(step.sourceEntryIds, available, Infinity, `steps[${step.id}].sourceEntryIds`), relevantFiles: files(step.relevantFiles),
    evidence: list(step.evidence, 8, (item) => {
      keys(item, ["entryId", "note"], "evidence");
      const [entryId] = sources([item.entryId], available, 1, `steps[${step.id}].evidence.entryId`);
      return { entryId, note: text(item.note, 280, "Evidence note") };
    }, "Evidence") };
}
export function validateTaskPlanState(state, { availableIds } = {}) {
  keys(state, ["version", "mode", "plan"], "plan state");
  if (state.version !== TASK_PLAN_VERSION || !["execute", "plan"].includes(state.mode)) throw new Error("Unsupported saved plan state/version");
  if (state.plan === null) return { version: TASK_PLAN_VERSION, mode: state.mode, plan: null };
  const plan = state.plan;
  keys(plan, ["goal", "goalSourceEntryIds", "steps", "nextStepId", "relevantFiles", "relevantFileSources", "constraints", "notes"], "plan");
  if (!Number.isSafeInteger(plan.nextStepId) || plan.nextStepId < 1) throw new Error("Invalid next step ID counter");
  const relevantFiles = files(plan.relevantFiles);
  if (!object(plan.relevantFileSources) || Object.keys(plan.relevantFileSources).some((path) => !relevantFiles.includes(path))) {
    throw new Error("Invalid relevant file source mapping");
  }
  const relevantFileSources = Object.fromEntries(relevantFiles.map((path) => [path,
    sources(own(plan.relevantFileSources, path) ?? [], availableIds, Infinity, `relevantFileSources[${JSON.stringify(path)}]`)]));
  const steps = list(plan.steps, MAX_STEPS, (step) => validateStep(step, availableIds), "Steps");
  if (!steps.length || new Set(steps.map((step) => step.id)).size !== steps.length) throw new Error("Plan needs at least one step and unique step IDs");
  if (steps.filter((step) => step.status === "in_progress").length > 1) throw new Error("Only one plan step may be in progress");
  return { version: TASK_PLAN_VERSION, mode: state.mode, plan: {
    goal: text(plan.goal, 800, "Goal"), goalSourceEntryIds: sources(plan.goalSourceEntryIds, availableIds, Infinity, "goalSourceEntryIds"), steps, nextStepId: plan.nextStepId,
    relevantFiles, relevantFileSources, constraints: annotations(plan.constraints, 16, availableIds, "Constraint"),
    notes: annotations(plan.notes, 12, availableIds, "Note"),
  } };
}

const isSnapshot = (entry) => entry.type === "custom" && entry.customType === TASK_PLAN_ENTRY;

// Each snapshot is complete. A malformed newest snapshot fails closed, while a
// later valid snapshot supersedes older ones, even when an ancestor is malformed.
export function replayTaskPlan(branchEntries) {
  const snapshot = branchEntries.findLast(isSnapshot);
  return snapshot ? validateTaskPlanState(snapshot.data) : emptyState();
}

export function filterTaskPlanForContext(state, excludedIds = new Set()) {
  const result = clone(state), plan = result.plan;
  if (!plan || !excludedIds.size) return result;
  const visible = (ids) => !(ids ?? []).some((id) => excludedIds.has(id));
  if (!visible(plan.goalSourceEntryIds)) { plan.goal = "[Goal withheld by /context]"; plan.goalSourceEntryIds = []; }
  plan.steps = plan.steps.filter((step) => visible(step.sourceEntryIds)).map((step) => ({ ...step,
    evidence: step.evidence.filter((item) => !excludedIds.has(item.entryId)),
    relevantFiles: step.relevantFiles.filter((path) => visible(own(plan.relevantFileSources, path))),
  }));
  plan.constraints = plan.constraints.filter((item) => visible(item.sourceEntryIds));
  plan.notes = plan.notes.filter((item) => visible(item.sourceEntryIds));
  plan.relevantFiles = plan.relevantFiles.filter((path) => visible(plan.relevantFileSources[path]));
  plan.relevantFileSources = Object.fromEntries(plan.relevantFiles.map((path) => [path, plan.relevantFileSources[path]]));
  return result;
}
function excludedForContext(ctx, branch) {
  if (typeof ctx.sessionManager?.getBranch !== "function") return new Set();
  return taskPlanSourceExclusions(branch, contextPolicy(ctx, branch));
}
const planCache = new WeakMap();
function selectedTaskPlan(manager, branch) {
  if (typeof manager?.getLeafEntry !== "function" || typeof manager.getEntry !== "function") {
    return replayTaskPlan(branch ?? manager?.getBranch?.() ?? []);
  }
  const leaf = manager.getLeafEntry();
  if (branch && branch.at(-1) !== leaf) return replayTaskPlan(branch);
  const cached = planCache.get(manager);
  if (cached && leaf === cached.leaf) return cached.state;

  // Pi keeps entry objects stable until it reloads the journal. Walking parents
  // by identity reuses a cached ancestor after appends and isolates siblings.
  let entry = leaf;
  while (entry && entry !== cached?.leaf && !isSnapshot(entry)) {
    entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined;
  }
  const state = cached && entry === cached.leaf ? cached.state : entry ? validateTaskPlanState(entry.data) : emptyState();
  planCache.set(manager, { leaf, state });
  return state;
}
export function taskPlanState(ctx, { filter = true, branch } = {}) {
  if (filter) branch ??= ctx.sessionManager?.getBranch?.();
  const state = selectedTaskPlan(ctx.sessionManager, branch);
  return filter ? filterTaskPlanForContext(state, excludedForContext(ctx, branch ?? [])) : clone(state);
}

function contextBudget(value) {
  const parsed = Number(value ?? DEFAULT_PLAN_CONTEXT_CHARS);
  return Number.isFinite(parsed) ? Math.max(0, Math.min(12000, Math.floor(parsed))) : DEFAULT_PLAN_CONTEXT_CHARS;
}
const safeText = (value) => value.replace(/[<>\u2028\u2029]/gu, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
const oneLine = (value) => safeText(value.replace(/\s+/g, " "));
function refs(ids) {
  if (!ids?.length) return "";
  const shown = ids.slice(0, MAX_EXPLICIT_SOURCES).map(safeText).join(",");
  const extra = ids.length - MAX_EXPLICIT_SOURCES;
  return ` [source:${shown}${extra > 0 ? `, +${extra} linked entries` : ""}]`;
}
function safeSlice(value, length) {
  let end = Math.max(0, length);
  if (end < value.length && /[\uD800-\uDBFF]/u.test(value[end - 1] ?? "")) end--;
  return value.slice(0, end);
}
function fitText(value, chars, bytes) {
  let low = 0, high = Math.max(0, Math.min(value.length, chars, bytes));
  if (Buffer.byteLength(safeSlice(value, high)) <= bytes) return safeSlice(value, high);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(safeSlice(value, mid)) <= bytes) low = mid;
    else high = mid - 1;
  }
  return safeSlice(value, low);
}

const stepLine = (step) => `${step.id} [${step.status}${step.status === "completed" ? "; model reported" : ""}] ${oneLine(step.title)}${refs(step.sourceEntryIds)}`;
const evidenceLine = ({ entryId, note }, stepId) => `  ${stepId ? `${stepId} ` : ""}Evidence (model cited): ${safeText(entryId)} ${oneLine(note)}`;
const annotationLines = (items, label) => items.map((item) => `${label}: ${oneLine(item.text)}${refs(item.sourceEntryIds)}`);

function planSection(plan, step, section) {
  switch (section) {
    case "goal": return [`Goal: ${oneLine(plan.goal)}${refs(plan.goalSourceEntryIds)}`];
    case "steps": return plan.steps.map((item, index) => `${index + 1}. ${stepLine(item)}`);
    case "files": return step ? step.relevantFiles.map(oneLine) : plan.relevantFiles.map((path) => `${oneLine(path)}${refs(plan.relevantFileSources[path])}`);
    case "constraints": return annotationLines(plan.constraints, "Constraint");
    case "notes": return annotationLines(plan.notes, "Note");
    case "sources": return step.sourceEntryIds.map(safeText);
    case "evidence": return step.evidence.map((item) => evidenceLine(item));
    default: return [stepLine(step), ...step.evidence.map((item) => evidenceLine(item)), ...step.relevantFiles.map((path) => `  File: ${oneLine(path)}`)];
  }
}

function planPage(header, lines, offset, chars, bytes) {
  const body = lines.join("\n");
  if (offset > body.length || (offset && /[\uDC00-\uDFFF]/u.test(body[offset] ?? ""))) {
    return fitText(`${header}[Use the offset from the previous page for this view.]`, chars, bytes);
  }
  const remainder = body.slice(offset) || "[No more entries in this view.]";
  const full = header + remainder;
  if (full.length <= chars && Buffer.byteLength(full) <= bytes) return full;
  const footer = (next) => `\n[More entries. Continue ${TOOL_NAME} show with offset ${next} and the same selectors.]`;
  const reserve = footer(body.length);
  const prefix = fitText(remainder, chars - header.length - reserve.length, bytes - Buffer.byteLength(header + reserve));
  if (!prefix) return fitText("[Plan excerpt budget too small for this page.]", chars, bytes);
  return header + prefix + footer(offset + prefix.length);
}

export function renderTaskPlan(state, { maxChars = DEFAULT_PLAN_CONTEXT_CHARS, maxBytes = Infinity, stepId, stepIndex, section, offset = 0 } = {}) {
  const chars = contextBudget(maxChars);
  const mode = `Plan mode: ${state.mode === "plan" ? "READ ONLY; /plan execute resumes execution" : "execute"}.\n`;
  const plan = state.plan;
  if (!plan) return fitText(`${mode}No active task plan. Use ${TOOL_NAME} create for substantial work.`, chars, maxBytes);
  if (stepId !== undefined || stepIndex !== undefined) {
    const index = stepIndex === undefined ? plan.steps.findIndex((step) => step.id === stepId) : stepIndex - 1;
    const step = plan.steps[index];
    if (!step) return fitText(`${mode}The requested step is unavailable in the current plan.`, chars, maxBytes);
    const header = `${mode}Step ${index + 1} of ${plan.steps.length}${section ? ` (${step.id}, ${section})` : ""}\n`;
    return planPage(header, planSection(plan, step, section), offset, chars, maxBytes);
  }
  if (section) return planPage(`${mode}Plan ${section}\n`, planSection(plan, undefined, section), offset, chars, maxBytes);

  const steps = plan.steps.map((step, index) => ({ step, index }));
  const order = ["in_progress", "blocked", "pending", "completed"];
  steps.sort((a, b) => order.indexOf(a.step.status) - order.indexOf(b.step.status));
  const rows = [{ text: mode.trimEnd() }];
  const budget = Math.min(chars, maxBytes);
  let shortened = false;
  const preview = (text, limit) => {
    if (Buffer.byteLength(text) <= limit) return text;
    shortened = true;
    return `${fitText(text, limit - 1, limit - 3)}…`;
  };
  rows.push({ text: preview(planSection(plan, undefined, "goal")[0], Math.max(70, Math.floor(budget / 5))) });
  const constraints = annotationLines(plan.constraints, "Constraint");
  const constraintBudget = Math.max(35, Math.floor(budget / 5));
  const previewedConstraints = constraints.slice(0, Math.max(1, Math.floor(constraintBudget / 60)));
  shortened ||= previewedConstraints.length < constraints.length;
  for (const text of previewedConstraints) rows.push({ text: preview(text, Math.floor(constraintBudget / previewedConstraints.length)) });
  for (const { step, index } of steps) rows.push({ step: true, text: preview(`${index + 1}. ${stepLine(step)}`, Math.max(90, Math.floor(budget / 5))) });
  if (plan.relevantFiles.length) rows.push({ text: `Relevant files: ${planSection(plan, undefined, "files").join("; ")}` });
  for (const { step } of steps) {
    if (step.relevantFiles.length) rows.push({ text: `  ${step.id} files: ${step.relevantFiles.map(oneLine).join(", ")}` });
    rows.push(...step.evidence.map((item) => ({ text: evidenceLine(item, step.id) })));
  }
  rows.push(...annotationLines(plan.notes, "Note").map((text) => ({ text })));

  const footer = (omitted) => `\n[Plan excerpt truncated; ${omitted} step(s) omitted. Use ${TOOL_NAME} show with section, stepId or stepIndex (1–${plan.steps.length}) for details.]`;
  const full = rows.map(({ text }) => text).join("\n");
  if (!shortened && full.length <= chars && Buffer.byteLength(full) <= maxBytes) return full;
  const reserve = footer(plan.steps.length);
  const prefix = fitText(full, chars - reserve.length, maxBytes - Buffer.byteLength(reserve));
  if (!prefix) return fitText(mode.trimEnd(), chars, maxBytes);
  let remaining = prefix.length;
  let includedSteps = 0;
  for (const row of rows) {
    if (row.text.length > remaining) break;
    if (row.step) includedSteps++;
    remaining -= row.text.length + 1;
  }
  return prefix + footer(plan.steps.length - includedSteps);
}

const PLAN_CONTEXT_PREFACE = "[Persistent task plan; metadata and model-reported progress, not verification. Follow current user instructions.]\n";
export function taskPlanContext(state, { maxChars, maxBytes = toolResultContextMaxBytes() } = {}) {
  const chars = contextBudget(maxChars);
  if (chars <= PLAN_CONTEXT_PREFACE.length) return fitText(PLAN_CONTEXT_PREFACE, chars, maxBytes);
  return PLAN_CONTEXT_PREFACE + renderTaskPlan(state, { maxChars: chars - PLAN_CONTEXT_PREFACE.length,
    maxBytes: maxBytes - Buffer.byteLength(PLAN_CONTEXT_PREFACE) });
}
export function planRelevantPaths(state) {
  if (!state.plan) return [];
  const plan = state.plan, result = new Map();
  for (const path of plan.relevantFiles) result.set(path, new Set(plan.relevantFileSources[path] ?? []));
  for (const step of plan.steps) for (const path of step.relevantFiles) {
    if (!result.has(path)) result.set(path, new Set());
    for (const id of step.sourceEntryIds) result.get(path).add(id);
  }
  return [...result].map(([path, ids]) => ({ path, sourceIds: [...ids] }));
}
function allSourceIds(state) {
  if (!state.plan) return [];
  const p = state.plan;
  return [...new Set([...p.goalSourceEntryIds, ...Object.values(p.relevantFileSources).flat(),
    ...p.constraints.flatMap((item) => item.sourceEntryIds), ...p.notes.flatMap((item) => item.sourceEntryIds),
    ...p.steps.flatMap((step) => [...step.sourceEntryIds, ...step.evidence.map((item) => item.entryId)])])];
}

const stringSchema = (maxLength) => ({ type: "string", minLength: 1, maxLength });
const enumSchema = (values) => ({ type: "string", enum: values });
const objectSchema = (properties, required = []) => ({ type: "object", additionalProperties: false, properties, required });
const sourceSchema = { type: "array", maxItems: MAX_EXPLICIT_SOURCES, uniqueItems: true, items: stringSchema(256) };
const fileSchema = { type: "array", maxItems: 40, uniqueItems: true, items: stringSchema(512) };
const annotationSchema = objectSchema({ text: stringSchema(400), sourceEntryIds: sourceSchema }, ["text"]);
const stepIdSchema = { type: "string", pattern: ID.source };
const stepFields = {
  id: { ...stepIdSchema, description: "An existing stable ID or a custom ID for a new step. Omit for an automatically assigned sN ID." },
  title: stringSchema(280), status: enumSchema(STATUSES), sourceEntryIds: sourceSchema, relevantFiles: fileSchema,
  evidence: { type: "array", maxItems: 8, items: objectSchema({ entryId: stringSchema(256), note: stringSchema(280) }, ["entryId", "note"]) },
};
const stepListSchema = (items, minItems = 0) => ({ type: "array", minItems, maxItems: MAX_STEPS, items });
const mutationFields = {
  goal: stringSchema(800), goalSourceEntryIds: sourceSchema,
  relevantFiles: fileSchema,
  relevantFileSources: { type: "object", additionalProperties: sourceSchema, maxProperties: 40 },
  constraints: { type: "array", maxItems: 16, items: annotationSchema },
  notes: { type: "array", maxItems: 12, items: annotationSchema },
};
const showFields = {
  maxChars: { type: "integer", minimum: 256, maximum: 12000 },
  stepId: stepIdSchema,
  stepIndex: { type: "integer", minimum: 1, maximum: MAX_STEPS },
  section: enumSchema([...new Set([...PLAN_SECTIONS, ...STEP_SECTIONS])]),
  offset: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
};
const actionSchema = (action, properties, required = []) => objectSchema({ action: enumSchema([action]), ...properties }, ["action", ...required]);
const actionSchemas = {
  create: actionSchema("create", { ...mutationFields, steps: stepListSchema(objectSchema(stepFields, ["title"]), 1) }, ["goal", "steps"]),
  update: actionSchema("update", { ...mutationFields, steps: stepListSchema(objectSchema(stepFields, ["id"])) }),
  revise: actionSchema("revise", { ...mutationFields, steps: stepListSchema({
    ...objectSchema(stepFields), anyOf: [{ required: ["id"] }, { required: ["title"] }],
  }, 1) }),
  show: {
    ...actionSchema("show", showFields),
    anyOf: [
      actionSchema("show", { maxChars: showFields.maxChars }),
      actionSchema("show", { maxChars: showFields.maxChars, offset: showFields.offset, section: enumSchema(PLAN_SECTIONS) }, ["section"]),
      ...["stepId", "stepIndex"].map((key) => actionSchema("show", {
        maxChars: showFields.maxChars, offset: showFields.offset, section: enumSchema(STEP_SECTIONS), [key]: showFields[key],
      }, [key])),
    ],
  },
  clear: actionSchema("clear", { maxChars: showFields.maxChars }),
};

// Keep the OpenAI-compatible root object and list all fields for Pi's argument
// normalization. Each branch defines the fields and requirements of its action.
export const TASK_PLAN_PARAMETERS = {
  ...objectSchema({ action: enumSchema(Object.keys(actionSchemas)), ...mutationFields,
    steps: stepListSchema(objectSchema(stepFields)), ...showFields }, ["action"]),
  anyOf: Object.values(actionSchemas),
};

// Pi's generic tool validator coerces scalar types. Check raw IDs before that
// conversion so a numeric ID cannot silently target a step named with digits.
function validateTaskPlanArgumentIds(params) {
  if (params?.stepId !== undefined) stepId(params.stepId);
  if (Array.isArray(params?.steps)) for (const step of params.steps) {
    if (step?.id !== undefined) stepId(step.id);
  }
  return params;
}

const unionSources = (...lists) => [...new Set(lists.flat())];
function linkedSources(explicit, previous, defaults, available, field) {
  if (explicit === undefined) return previous ?? defaults;
  return unionSources(previous ?? [], sources(explicit, available, MAX_EXPLICIT_SOURCES, field));
}

export function applyTaskPlanAction(state, params, branchEntries) {
  const schema = object(params) && typeof params.action === "string" && own(actionSchemas, params.action);
  if (!schema) throw new Error("Invalid plan action");
  keys(params, Object.keys(schema.properties), `${params.action} parameters`);
  validateTaskPlanArgumentIds(params);
  if (params.maxChars !== undefined && (!Number.isInteger(params.maxChars) || params.maxChars < 256 || params.maxChars > 12000)) throw new Error("maxChars must be an integer from 256 to 12000");
  if (params.action === "show") {
    if (params.stepIndex !== undefined && (params.stepId !== undefined || !Number.isInteger(params.stepIndex) ||
        params.stepIndex < 1 || params.stepIndex > MAX_STEPS)) {
      throw new Error(`stepIndex must be an integer from 1 to ${MAX_STEPS} and used without stepId`);
    }
    const selected = params.stepId !== undefined || params.stepIndex !== undefined;
    if (params.section !== undefined && !(selected ? STEP_SECTIONS : PLAN_SECTIONS).includes(params.section)) {
      throw new Error(`section must be one of ${(selected ? STEP_SECTIONS : PLAN_SECTIONS).join(", ")}`);
    }
    if (params.offset !== undefined && (!Number.isSafeInteger(params.offset) || params.offset < 0 || (!selected && params.section === undefined))) {
      throw new Error("offset must be a nonnegative safe integer and requires a section or selected step");
    }
    return clone(state);
  }
  if (params.action === "clear") return { ...state, plan: null };
  if (params.action === "create" && state.plan) throw new Error("An active plan exists; use revise, or clear it before create");
  if (params.action !== "create" && !state.plan) throw new Error("No active plan; create it first");
  const availableIds = new Set(branchEntries.map((entry) => entry.id));
  const latestUser = branchEntries.findLast((entry) => entry.type === "message" && entry.message?.role === "user");
  const defaults = latestUser ? [latestUser.id] : [];
  const next = clone(state);
  if (params.action === "create") next.plan = { goal: undefined, goalSourceEntryIds: undefined,
    steps: [], nextStepId: 1, relevantFiles: [], relevantFileSources: {}, constraints: [], notes: [] };
  const p = next.plan;
  if (params.goal !== undefined || params.goalSourceEntryIds !== undefined) {
    const goal = params.goal === undefined ? p.goal : text(params.goal, 800, "Goal");
    const retained = p.goal === goal || params.action === "update" ? p.goalSourceEntryIds ?? [] : [];
    const cited = params.goalSourceEntryIds === undefined
      ? (p.goal === goal ? [] : defaults)
      : sources(params.goalSourceEntryIds, availableIds, MAX_EXPLICIT_SOURCES, "goalSourceEntryIds");
    p.goalSourceEntryIds = unionSources(retained, cited);
    p.goal = goal;
  }
  if (params.relevantFiles !== undefined || params.relevantFileSources !== undefined) {
    if (params.relevantFiles !== undefined) p.relevantFiles = files(params.relevantFiles);
    const supplied = params.relevantFileSources === undefined ? {} : params.relevantFileSources;
    if (!object(supplied) || Object.keys(supplied).some((path) => !p.relevantFiles.includes(path))) {
      throw new Error("File source mapping must name current relevantFiles");
    }
    p.relevantFileSources = Object.fromEntries(p.relevantFiles.map((path) => [path,
      linkedSources(own(supplied, path), own(p.relevantFileSources, path), defaults, availableIds, `relevantFileSources[${JSON.stringify(path)}]`)]));
  }
  for (const key of ["constraints", "notes"]) if (params[key] !== undefined) {
    const previous = new Map();
    for (const item of p[key]) previous.set(item.text, unionSources(previous.get(item.text) ?? [], item.sourceEntryIds));
    p[key] = list(params[key], key === "constraints" ? 16 : 12, (item) => {
      keys(item, ["text", "sourceEntryIds"], key);
      const content = text(item.text, 400, key);
      return { text: content, sourceEntryIds: linkedSources(item.sourceEntryIds, previous.get(content), defaults, availableIds, `${key}.sourceEntryIds`) };
    }, key);
  }
  if (params.steps !== undefined) {
    const requested = list(params.steps, MAX_STEPS, (step) => {
      keys(step, ["id", "title", "status", "sourceEntryIds", "relevantFiles", "evidence"], "step update");
      return step;
    }, "Steps");
    const existing = new Map(p.steps.map((step) => [step.id, step]));
    const suppliedIds = requested.filter((step) => step.id !== undefined).map((step) => step.id);
    if (new Set(suppliedIds).size !== suppliedIds.length) throw new Error("Duplicate step IDs");
    // Old snapshots can contain explicitly named sN IDs. They remain valid
    // references while present; newly added sN IDs always come from the counter.
    for (const id of suppliedIds) {
      if (!existing.has(id) && GENERATED_ID.test(id)) {
        const reason = Number(id.slice(1)) < p.nextStepId ? "retired" : "reserved for automatic assignment";
        throw new Error(`Step ID ${id} is ${reason}; omit id for a new generated ID`);
      }
    }
    const normalize = (step) => {
      let id = step.id;
      if (params.action === "update" && !existing.has(id)) throw new Error("update needs an existing stable step ID; use revise to add steps");
      if (id === undefined) {
        while (p.nextStepId < Number.MAX_SAFE_INTEGER && existing.has(`s${p.nextStepId}`)) p.nextStepId++;
        if (p.nextStepId === Number.MAX_SAFE_INTEGER) throw new Error("No generated step IDs remain");
        id = `s${p.nextStepId++}`;
      }
      const previous = existing.get(id);
      // The input cap applies to explicit citations. Keep every automatically
      // attached source so older /context exclusions still suppress retained fields.
      const sourceEntryIds = step.sourceEntryIds === undefined
        ? unionSources(previous?.sourceEntryIds ?? [], Object.keys(step).length === 1 && previous ? [] : defaults)
        : linkedSources(step.sourceEntryIds, previous?.sourceEntryIds, defaults, availableIds, `steps[${id}].sourceEntryIds`);
      return { id, title: previous?.title, status: previous?.status ?? "pending",
        relevantFiles: previous?.relevantFiles ?? [], evidence: previous?.evidence ?? [], ...step, id, sourceEntryIds };
    };
    const normalized = requested.map(normalize);
    p.steps = params.action === "update" ? p.steps.map((step) => normalized.find((item) => item.id === step.id) ?? step) : normalized;
  }
  return validateTaskPlanState(next, { availableIds });
}

// Parse one literal command into argv for direct execution of a system binary.
function literalArgv(command) {
  if (typeof command !== "string" || !command.trim() || command.length > 4096 || /[\x00-\x1f\x7f$`\\;|&<>]/.test(command)) {
    throw new Error("Only one literal read command is allowed; shell operators, expansions, escapes and newlines are blocked");
  }
  const args = []; let token = "", started = false, quote = null;
  for (const char of command) {
    if (quote) { if (char === quote) quote = null; else token += char; started = true; continue; }
    if (char === "'" || char === '"') { quote = char; started = true; continue; }
    if (char === " ") { if (started) { args.push(token); token = ""; started = false; } continue; }
    if (!/[a-zA-Z0-9_.,:/@%+=-]/.test(char)) throw new Error("Unquoted shell syntax is blocked; quote literal search text and paths");
    token += char; started = true;
  }
  if (quote) throw new Error("Unclosed quote");
  if (started) args.push(token);
  return args;
}
const READ_OPTIONS = {
  pwd: { flags: ["-L", "-P"], values: [] },
  cat: { flags: ["-n", "-b", "-s", "-E", "-T", "-v", "-A", "--number", "--number-nonblank", "--squeeze-blank"], values: [] },
  ls: { flags: ["-a", "-A", "-l", "-h", "-d", "-R", "-F", "-p", "-1", "--all", "--almost-all", "--directory", "--human-readable"], values: [] },
  head: { flags: ["-q", "-v"], values: ["-n", "--lines", "-c", "--bytes"] },
  tail: { flags: ["-q", "-v"], values: ["-n", "--lines", "-c", "--bytes"] },
  wc: { flags: ["-l", "-w", "-c", "-m", "-L", "--lines", "--words", "--bytes", "--chars", "--max-line-length"], values: [] },
  stat: { flags: ["-L", "-f", "--dereference", "--file-system"], values: ["-c", "--format"] },
  tree: { flags: ["-a", "-d", "-f", "-i", "--dirsfirst"], values: ["-L"] },
  rg: { flags: ["-n", "-i", "-s", "-F", "-w", "-x", "-l", "-L", "-c", "-q", "-u", "--hidden", "--files", "--no-ignore", "--no-heading", "--line-number", "--fixed-strings", "--ignore-case", "--glob-case-insensitive"],
    values: ["-e", "--regexp", "-g", "--glob", "-t", "--type", "-T", "--type-not", "-A", "-B", "-C", "--after-context", "--before-context", "--context", "-m", "--max-count", "--max-columns"] },
  fd: { flags: ["-H", "-I", "-i", "-s", "-a", "-l", "--hidden", "--no-ignore", "--absolute-path", "--full-path", "--fixed-strings"],
    values: ["-t", "--type", "-e", "--extension", "-E", "--exclude", "-d", "--max-depth", "--min-depth", "--base-directory"] },
};
function checkOptions(args, spec) {
  let operands = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (operands || !arg.startsWith("-") || arg === "-") continue;
    if (arg === "--") { operands = true; continue; }
    if (spec.flags.includes(arg)) continue;
    const [flag, inline] = arg.split(/=(.*)/s);
    if (spec.flags.includes(flag) && inline === undefined) continue;
    if (spec.values.includes(flag)) { if (inline === undefined && ++i >= args.length) throw new Error(`Missing value for ${flag}`); continue; }
    // Only bundle explicitly allowed no-value short flags, never interpret an
    // attached value or an unrecognized command option.
    if (/^-[A-Za-z]+$/.test(arg) && [...arg.slice(1)].every((letter) => spec.flags.includes(`-${letter}`))) continue;
    throw new Error(`Option ${arg} is not in the read-only allowlist`);
  }
}
export function validateReadOnlyBash(command) {
  try {
    const [binary, ...args] = literalArgv(command);
    const name = binary.startsWith("/usr/bin/") ? binary.slice(9) : binary;
    if (name.includes("/")) throw new Error("Only named system read commands are allowed");
    let argv;
    if (name === "git") {
      let rest = [...args], directory = [];
      if (rest[0] === "--no-pager") rest.shift();
      if (rest[0] === "-C" && rest[1]) directory = rest.splice(0, 2);
      const subcommand = rest.shift();
      const gitSpecs = {
        "ls-files": { flags: ["--cached", "--stage", "-z"], values: [] },
      };
      // Working-tree status/diff may execute repository clean/process filters;
      // object diffs can also fetch missing objects. Permit index metadata only.
      if (!Object.hasOwn(gitSpecs, subcommand)) throw new Error("Only git ls-files index metadata is allowed in plan mode; status/diff may execute repository helpers");
      checkOptions(rest, gitSpecs[subcommand]);
      argv = ["/usr/bin/git", "--no-pager", "--no-optional-locks", "-c", "core.fsmonitor=false",
        "-c", "core.untrackedCache=false", "-c", "core.pager=cat", ...directory, subcommand, ...rest];
    } else {
      if (!Object.hasOwn(READ_OPTIONS, name)) throw new Error(`Command ${binary} is not in the read-only allowlist`);
      checkOptions(args, READ_OPTIONS[name]);
      argv = [`/usr/bin/${name}`, ...(name === "rg" ? ["--no-config"] : []), ...args];
    }
    return { allowed: true, argv };
  } catch (error) { return { allowed: false, reason: error.message }; }
}

export function validatePlanShell(input) {
  if (process.platform !== "linux") {
    return { allowed: false, reason: "Read-only plan mode requires the Linux shell tool for direct command execution. Use the dedicated read tools." };
  }
  if (input?.job_action === "cancel" && typeof input.job_id === "string") return { allowed: true };
  if (input?.mode === "background" || input?.job_action !== undefined) {
    return { allowed: false, reason: "Read-only plan mode permits cancelling your own existing shell job. Use /plan execute for other job actions." };
  }
  const checked = validateReadOnlyBash(input?.command);
  if (checked.allowed) return checked;
  return { allowed: false, reason: `Read-only plan mode: ${checked.reason}. Use read_file/search_file_contents/find_files/list_directory, or /plan execute to resume execution.` };
}

const READ_TOOLS = new Set(["read", "grep", "find", "ls", "session_search", "qwen_rehydrate_tool_turn", "qwen_plan"].map(canonicalToolName));
const BUILTIN_READ_TOOLS = new Set(["read", "grep", "find", "ls", "bash"]);
const extensionDirectory = dirname(fileURLToPath(import.meta.url));
const legacySearchToolsRoot = () => process.env.QWEN_PI_SEARCH_TOOLS_ROOT;
const sessionSearchPath = () => process.env.QWEN_PI_SESSION_SEARCH_EXTENSION ||
  join(legacySearchToolsRoot() || join(homedir(), "Dev/pi-session-search"), "session-search/index.mjs");
const TRUSTED_EXTENSIONS = {
  [SESSION_SEARCH_TOOL_NAME]: () => [
    join(extensionDirectory, "session-search/index.mjs"),
    sessionSearchPath(),
    ...(legacySearchToolsRoot() ? [join(legacySearchToolsRoot(), "index.ts")] : []),
  ],
  [REHYDRATE_TOOL_NAME]: () => [join(extensionDirectory, "qwen-tool-turn-rehydrate.mjs")],
  [TOOL_NAME]: () => [join(extensionDirectory, "qwen-task-plan.mjs"), join(extensionDirectory, "qwen-task-plan.ts")],
  ...Object.fromEntries([...BUILTIN_READ_TOOLS].map((name) => [canonicalToolName(name), () => [join(extensionDirectory, "qwen-tool-names.ts")]])),
};
export function isTrustedPlanTool(name, info) {
  if (BUILTIN_READ_TOOLS.has(name)) {
    const source = info?.sourceInfo;
    return source?.source === "builtin" && ["builtin:" + name, `<builtin:${name}>`].includes(source.path);
  }
  const canonical = canonicalToolName(name);
  if (!TRUSTED_EXTENSIONS[canonical] || typeof info?.sourceInfo?.path !== "string") return false;
  try {
    const source = realpathSync(info.sourceInfo.path);
    return TRUSTED_EXTENSIONS[canonical]().some((candidate) => {
      try { return source === realpathSync(candidate); } catch { return false; }
    });
  } catch { return false; }
}
const planDigest = (content) => createHash("sha256").update(content).digest("hex");

export function taskPlanStartMessage(ctx, maxChars = contextBudget(process.env.QWEN_PI_PLAN_CONTEXT_MAX_CHARS), {
  branch = ctx.sessionManager.getBranch?.() ?? [], policy = contextPolicy(ctx, branch), active = ctx.sessionManager.buildContextEntries?.() ?? [],
} = {}) {
  const excluded = taskPlanSourceExclusions(branch, policy);
  const project = taskPlanHistoryProjection(branch, policy, excluded);
  const state = filterTaskPlanForContext(taskPlanState(ctx, { filter: false, branch }), excluded);
  const prior = active.findLast((entry) => {
    if (entry.type === "custom_message" && entry.customType === TASK_PLAN_CONTEXT) return project({ role: "custom", ...entry });
    return entry.type === "message" && entry.message?.role === "toolResult" && toolNamesMatch(entry.message.toolName, TOOL_NAME) &&
      !excluded.has(entry.id) && project(entry.message, entry.id) === entry.message;
  });
  if (!prior && !state.plan && state.mode === "execute") return undefined;
  const content = taskPlanContext(state, { maxChars });
  const previousContent = prior?.type === "custom_message" ? prior.content : prior?.message?.content;
  const previousText = Array.isArray(previousContent) && previousContent.length === 1 && previousContent[0].type === "text"
    ? PLAN_CONTEXT_PREFACE + previousContent[0].text : previousContent;
  if (previousText === content) return undefined;
  return { customType: TASK_PLAN_CONTEXT, display: false, content,
    details: { version: TASK_PLAN_VERSION, sourceEntryIds: allSourceIds(state), planDigest: planDigest(content) } };
}

export function planToolGate(state, event) {
  if (state.mode !== "plan") return undefined;
  if (READ_TOOLS.has(canonicalToolName(event.toolName))) return undefined;
  if (event.toolName === "bash") {
    return { block: true, reason: "Read-only plan mode requires run_shell_command for direct execution. The built-in bash uses shell settings. Use run_shell_command or the dedicated read tools." };
  }
  if (toolNamesMatch(event.toolName, "bash")) {
    const checked = validatePlanShell(event.input);
    if (checked.allowed) return undefined;
    return { block: true, reason: checked.reason };
  }
  return { block: true, reason: `Read-only plan mode blocks ${event.toolName}; only known read tools and plan metadata updates are allowed. /plan execute resumes execution.` };
}
export function installTaskPlan(pi, { maxContextChars = process.env.QWEN_PI_PLAN_CONTEXT_MAX_CHARS } = {}) {
  const maxChars = contextBudget(maxContextChars);
  const persist = (state) => pi.appendEntry(TASK_PLAN_ENTRY, state);
  const updateStatus = (ctx, state) => {
    const status = !state ? "plan: recovery required" : state.mode === "plan" ? "plan: read only" : state.plan ? "task plan" : undefined;
    ctx.ui?.setStatus?.("qwen-plan", status);
  };
  const definition = { name: TOOL_NAME, label: "Persistent task plan",
    description: "For substantial multi-step tasks, create or revise a durable plan before implementation and update it as progress, evidence or constraints change. Create requires goal and steps. Update patches existing steps by ID. Revise can replace the ordered steps, and new steps without IDs receive stable IDs. Other supplied arrays replace their field. Completed status is model reported. Cite existing selected-branch entry IDs when available. Show lists the plan with one-based indices in saved order. Use stepId or stepIndex for a step, or section for a specific list. Continue with the offset shown at the end of the page and the same selectors. maxChars sets the excerpt limit. Clear removes the active plan while retaining its mode and history. The user controls execution mode.",
    promptSnippet: "Track substantial tasks in a persistent goal and ordered steps with source-linked constraints and evidence",
    promptGuidelines: [
      `For substantial tasks with multiple steps, create or revise ${TOOL_NAME} before implementation, then update stable step IDs as work advances, evidence is obtained, or constraints change. Simple one-step tasks do not require a plan.`,
      "Maintain one in_progress step; preserve relevantFiles, user constraints and useful source entry IDs. Plan statuses and evidence notes are model-reported claims, never proof that checks passed.",
      "Normal execution proceeds without a mandatory approval flow. In explicitly enabled read-only plan mode, inspect and update plan metadata only; do not mutate files, run tests or call unknown tools. Only the user /plan off or /plan execute command resumes execution.",
      `Recover exact source details with ${SESSION_SEARCH_TOOL_NAME} or ${REHYDRATE_TOOL_NAME}; respect /context exclusions and current user instructions over old plan text.`,
    ], parameters: TASK_PLAN_PARAMETERS, prepareArguments: validateTaskPlanArgumentIds,
    async execute(_id, params, signal, _onUpdate, ctx) {
      if (signal?.aborted) throw new Error("Plan operation cancelled");
      const branch = ctx.sessionManager.getBranch(), before = taskPlanState(ctx, { filter: false, branch });
      const next = applyTaskPlanAction(before, params, branch);
      const visible = filterTaskPlanForContext(next, excludedForContext(ctx, branch));
      const { stepId, stepIndex, section, offset } = params;
      const overview = [stepId, stepIndex, section, offset].every((value) => value === undefined);
      const maxBytes = toolResultContextMaxBytes();
      const rendered = overview && params.maxChars === undefined && maxChars > PLAN_CONTEXT_PREFACE.length
        ? taskPlanContext(visible, { maxChars, maxBytes }).slice(PLAN_CONTEXT_PREFACE.length)
        : renderTaskPlan(visible, { maxChars: params.maxChars ?? maxChars, maxBytes, stepId, stepIndex, section, offset });
      if (!isDeepStrictEqual(before, next)) persist(next);
      updateStatus(ctx, next);
      return { content: [{ type: "text", text: rendered }],
        details: { mode: next.mode, stepIds: visible.plan?.steps.map((step) => step.id) ?? [], modelReported: true,
          sourceEntryIds: allSourceIds(visible), ...(overview ? { planDigest: planDigest(PLAN_CONTEXT_PREFACE + rendered) } : {}) } };
    },
  };
  pi.registerTool(definition);
  pi.registerCommand("plan", { description: "Toggle read-only planning; /plan [show|on|off|execute|clear]. clear keeps the current mode.",
    handler: async (args, ctx) => {
      const action = args.trim().toLowerCase();
      if (!["", "show", "on", "off", "execute", "clear"].includes(action)) { ctx.ui.notify("Usage: /plan [show|on|off|execute|clear]", "warning"); return; }
      let state;
      try { state = taskPlanState(ctx, { filter: action === "show" }); }
      catch {
        if (action !== "clear") { ctx.ui.notify("Saved plan state could not be restored. Use /plan clear to recover in read-only mode.", "warning"); return; }
        state = { ...emptyState(), mode: "plan" };
        persist(state);
        updateStatus(ctx, state);
        ctx.ui.notify("Plan recovered in read-only mode. /plan execute resumes execution.", "info");
        return;
      }
      if (action === "show") { ctx.ui.notify(renderTaskPlan(state, { maxChars: 12000 }), "info"); return; }
      const next = action === "clear" ? { ...state, plan: null } : { ...state,
        mode: action === "on" ? "plan" : ["off", "execute"].includes(action) ? "execute" : state.mode === "plan" ? "execute" : "plan" };
      if (!isDeepStrictEqual(state, next)) persist(next);
      updateStatus(ctx, next);
      ctx.ui.notify(action === "clear" ? `Plan cleared; history retained. Mode: ${next.mode}.` :
        next.mode === "plan" ? "Read-only plan mode enabled. Existing jobs keep running and can be cancelled by their owner. /plan execute resumes execution."
          : "Execution mode enabled.", "info");
    } });
  for (const event of ["session_start", "session_tree", "session_compact"]) pi.on(event, (_event, ctx) => {
    if (event === "session_start") {
      const active = pi.getActiveTools(), tools = active.filter((name) => name !== LEGACY_TOOL_NAME);
      if (!tools.includes(TOOL_NAME)) tools.push(TOOL_NAME);
      if (tools.length !== active.length || tools.some((name, index) => name !== active[index])) pi.setActiveTools(tools);
    }
    let state;
    try { state = taskPlanState(ctx, { filter: false }); } catch { /* /plan clear recovers an invalid snapshot. */ }
    updateStatus(ctx, state);
  });
  pi.on("tool_call", (event, ctx) => {
    try {
      const state = taskPlanState(ctx, { filter: false });
      if (state.mode === "plan" && (READ_TOOLS.has(canonicalToolName(event.toolName)) || toolNamesMatch(event.toolName, "bash")) &&
          !isTrustedPlanTool(event.toolName, pi.getAllTools?.().find((tool) => tool.name === event.toolName))) {
        return { block: true, reason: `Read-only plan mode blocks unverified implementation of ${event.toolName}; a tool name alone does not establish read-only behavior.` };
      }
      return planToolGate(state, event);
    }
    catch { return { block: true, reason: "Saved plan state could not be safely restored; tool execution is blocked. Use /plan clear to recover." }; }
  });
  pi.on("user_bash", (event, ctx) => {
    let output;
    try {
      if (taskPlanState(ctx, { filter: false }).mode !== "plan") return undefined;
      output = "Read-only plan mode blocks ! shell commands. Use /plan execute to resume execution.";
    } catch { output = "Saved plan state could not be safely restored; shell execution is blocked."; }
    // User shell commands have a different SDK API without input rewriting.
    // Reject them explicitly so ! cannot silently bypass read-only planning.
    return { result: { output, exitCode: 1, cancelled: false, truncated: false } };
  });
  pi.on("before_agent_start", (_event, ctx) => {
    const message = taskPlanStartMessage(ctx, maxChars);
    return message ? { message } : undefined;
  });
}

export default installTaskPlan;
