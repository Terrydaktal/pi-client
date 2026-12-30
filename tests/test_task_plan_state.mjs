import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  TASK_PLAN_ENTRY, TASK_PLAN_PARAMETERS, applyTaskPlanAction, filterTaskPlanForContext, installTaskPlan,
  replayTaskPlan, taskPlanState, validateTaskPlanState,
} from "../integrations/pi/qwen-task-plan.mjs";

const user = (id, parentId = null) => ({ type: "message", id, parentId, message: { role: "user", content: id } });
const snapshot = (id, data, parentId = null) => ({ type: "custom", customType: TASK_PLAN_ENTRY, id, parentId, data });
const original = user("original");
const followup = user("followup", original.id);
const initial = () => replayTaskPlan([]);
const create = (changes = {}) => applyTaskPlanAction(initial(), {
  action: "create", goal: "Original goal", constraints: [{ text: "Keep records" }], notes: [{ text: "Read the README" }],
  relevantFiles: ["README.md"], steps: [{ title: "Read original records", relevantFiles: ["README.md"] }, { title: "Summarize" }],
  ...changes,
}, [original]);

test("task plan advertises portable arrays and enforces uniqueness before applying edits", () => {
  assert.doesNotMatch(JSON.stringify(TASK_PLAN_PARAMETERS), /"uniqueItems":/);
  const ids = [original.id, original.id];
  const files = ["README.md", "README.md"];
  for (const changes of [
    { goalSourceEntryIds: ids }, { relevantFileSources: { "README.md": ids } },
    { constraints: [{ text: "Keep", sourceEntryIds: ids }] },
    { notes: [{ text: "Check", sourceEntryIds: ids }] },
    { steps: [{ title: "Read", sourceEntryIds: ids }] },
  ]) assert.throws(() => create(changes), /Duplicate source entry IDs/);
  assert.throws(() => create({ relevantFiles: files }), /Duplicate relevant files/);
  assert.throws(() => create({ steps: [{ title: "Read", relevantFiles: files }] }), /Duplicate relevant files/);
});

test("restated plan content keeps its source across updates and explicit new citations", () => {
  const before = create();
  const after = applyTaskPlanAction(before, {
    action: "update", goal: " Original goal ",
    constraints: [{ text: "Keep records", sourceEntryIds: [followup.id] }, { text: "New constraint" }],
    notes: [{ text: "Read the README", sourceEntryIds: [] }],
    relevantFiles: ["README.md"], relevantFileSources: { "README.md": [followup.id] },
    steps: [{ id: "s1", status: "completed", sourceEntryIds: [followup.id] }],
  }, [original, followup]);
  assert.deepEqual(after.plan.goalSourceEntryIds, [original.id]);
  assert.deepEqual(after.plan.constraints.map(({ sourceEntryIds }) => sourceEntryIds), [[original.id, followup.id], [followup.id]]);
  assert.deepEqual(after.plan.notes[0].sourceEntryIds, [original.id]);
  assert.deepEqual(after.plan.relevantFileSources["README.md"], [original.id, followup.id]);
  assert.deepEqual(after.plan.steps[0].sourceEntryIds, [original.id, followup.id]);
  const visible = filterTaskPlanForContext(after, new Set([original.id]));
  assert.equal(visible.plan.goal, "[Goal withheld by /context]");
  assert.deepEqual(visible.plan.constraints.map(({ text }) => text), ["New constraint"]);
  assert.deepEqual(visible.plan.notes, []);
  assert.deepEqual(visible.plan.relevantFiles, []);
  assert.deepEqual(visible.plan.steps, []);
  const expanded = applyTaskPlanAction(after, { action: "update", goal: "Original goal with additional detail" }, [original, followup]);
  assert.deepEqual(expanded.plan.goalSourceEntryIds, [original.id, followup.id]);
  assert.equal(filterTaskPlanForContext(expanded, new Set([original.id])).plan.goal, "[Goal withheld by /context]");
  const replaced = applyTaskPlanAction(after, { action: "revise", goal: "New goal", notes: [{ text: "New note" }] }, [original, followup]);
  assert.deepEqual(replaced.plan.goalSourceEntryIds, [followup.id]);
  assert.deepEqual(replaced.plan.notes[0].sourceEntryIds, [followup.id]);
});

test("saved and requested IDs must be strings and retired generated IDs stay retired after replay", () => {
  const before = create();
  const malformed = structuredClone(before);
  malformed.plan.steps[0].id = ["s1"];
  assert.throws(() => validateTaskPlanState(malformed), /Step ID/);
  for (const id of [0, 1, ["s1"], ""]) {
    assert.throws(() => create({ steps: [{ id, title: "Invalid ID" }] }), /Step ID/);
  }
  assert.throws(() => create({ steps: [{ id: "s99", title: "Reserved ID" }] }), /reserved/);
  const legacy = structuredClone(before);
  legacy.plan.steps[0].id = "s99";
  assert.equal(applyTaskPlanAction(replayTaskPlan([snapshot("legacy", legacy)]), {
    action: "update", steps: [{ id: "s99", status: "completed" }],
  }, [original]).plan.steps[0].status, "completed");
  const after = applyTaskPlanAction(before, { action: "revise", steps: [{ id: "s2" }] }, [original]);
  const restored = replayTaskPlan([original, snapshot("after", after, original.id)]);
  assert.throws(() => applyTaskPlanAction(restored, { action: "revise", steps: [{ id: "s1", title: "Unrelated task" }] }, [original]), /retired/);
  const next = applyTaskPlanAction(restored, { action: "revise", steps: [{ id: "s2" }, { id: "review", title: "Review" }, { title: "New automatic ID" }] }, [original]);
  assert.deepEqual(next.plan.steps.map(({ id }) => id), ["s2", "review", "s3"]);
});

test("only the newest selected snapshot controls restore, including a valid clear after damaged history", () => {
  const bad = snapshot("bad", { version: 999, mode: "execute", plan: null }, original.id);
  const planMode = { ...create(), mode: "plan" };
  const good = snapshot("good", planMode, bad.id);
  const clear = snapshot("clear", { ...planMode, plan: null }, good.id);
  assert.throws(() => replayTaskPlan([original, bad]), /Unsupported/);
  assert.deepEqual(replayTaskPlan([original, bad, good]), planMode);
  assert.deepEqual(replayTaskPlan([original, bad, good, clear]), clear.data);
  assert.throws(() => replayTaskPlan([original, good, bad]), /Unsupported/);
});

test("unfiltered state reads cache their selected ancestry and isolate callers from cached data", () => {
  const saved = snapshot("saved", { ...create(), mode: "plan" }, original.id);
  const appended = user("appended", saved.id);
  const sibling = user("sibling", original.id);
  const damaged = snapshot("damaged", null, appended.id);
  const entries = new Map([original, saved, appended, sibling, damaged].map((entry) => [entry.id, entry]));
  let leaf = saved;
  const reads = [];
  const ctx = { sessionManager: { getLeafEntry: () => leaf, getEntry(id) { reads.push(id); return entries.get(id); } } };
  const getState = () => taskPlanState(ctx, { filter: false });
  const first = getState();
  first.mode = "execute";
  first.plan.steps.length = 0;
  assert.deepEqual(getState(), saved.data);
  leaf = appended;
  assert.deepEqual(getState(), saved.data);
  assert.deepEqual(reads, [saved.id]);
  leaf = sibling;
  assert.deepEqual(getState(), initial());
  leaf = damaged;
  assert.throws(getState, /Invalid plan state/);
  leaf = appended;
  assert.deepEqual(getState(), saved.data);
});

const sdkRoot = process.env.QWEN_TEST_PI_ROOT ?? join(homedir(), ".local/share/qwen-r9700/pi/0.84.2/node_modules/@earendil-works");
test("advertised action schemas survive the pinned provider transport and validate in Pi", {
  skip: !existsSync(join(sdkRoot, "pi-ai/dist/utils/validation.js")),
}, async () => {
  const mod = (path) => import(pathToFileURL(join(sdkRoot, path)));
  const [{ stream }, { validateToolArguments }, { normalizeContext }] = await Promise.all([
    mod("pi-ai/dist/api/openai-completions.js"), mod("pi-ai/dist/utils/validation.js"),
    mod("pi-ai/dist/utils/transcript.js"),
  ]);
  let definition;
  installTaskPlan({ registerTool(tool) { definition = tool; }, registerCommand() {}, on() {} });
  const model = { id: "plan-fixture", name: "Plan fixture", provider: "fixture", api: "openai-completions",
    baseUrl: "http://fixture.invalid/v1", reasoning: false, input: ["text"], contextWindow: 32768, maxTokens: 10,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  let advertised;
  await stream(model, normalizeContext({ messages: [{ role: "user", content: "Plan fixture", timestamp: 1 }], tools: [definition] }), {
    apiKey: "synthetic",
    onPayload: (payload) => {
      advertised = JSON.parse(JSON.stringify(payload.tools[0].function));
      throw new Error("Stop after serializing the synthetic request");
    },
    fetch: () => assert.fail("The fixture must stop before inference"),
  }).result();
  assert.equal(advertised.name, definition.name);
  assert.deepEqual(advertised.parameters, definition.parameters);
  const validate = (args) => validateToolArguments(advertised, { name: advertised.name, arguments: definition.prepareArguments(args) });
  for (const args of [
    { action: "create", goal: "Goal", steps: [{ title: "Inspect" }] },
    { action: "update", steps: [{ id: "s1", status: "completed" }] },
    { action: "revise", steps: [{ id: "s1" }, { title: "New step" }] },
    { action: "show", section: "constraints", offset: 0 },
    { action: "show", stepId: "s1", section: "evidence", offset: 0 },
    { action: "show", stepIndex: 1, offset: 0 },
    { action: "clear", maxChars: 256 },
  ]) assert.deepEqual(validate(args), args);
  for (const args of [
    { action: "create", steps: [{ title: "Inspect" }] }, { action: "create", goal: "Goal", steps: [] },
    { action: "create", goal: "Goal", steps: [{ id: "inspect" }] },
    { action: "update", steps: [{ title: "Inspect" }] }, { action: "revise", steps: [{ status: "pending" }] },
    { action: "show", stepId: "s1", stepIndex: 1 }, { action: "show", section: "evidence" },
    { action: "show", offset: 0 }, { action: "clear", steps: [] },
  ]) assert.throws(() => validate(args), /Validation failed/, JSON.stringify(args));
  assert.throws(() => validate({ action: "update", steps: [{ id: 1, title: "Invalid" }] }), /Step ID/);
});
