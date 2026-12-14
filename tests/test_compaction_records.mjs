import test from "node:test";
import assert from "node:assert/strict";
import { captureContinuityRecords, CONTINUITY_RECORDS_CONTEXT, renderContinuityRecords } from "../integrations/pi/qwen-compaction-records.mjs";
import { CONTEXT_POLICY_ENTRY, DELETED_BLOCK_ENTRY, filterContext } from "../integrations/pi/qwen-context-policy.mjs";
import { applyTaskPlanAction, replayTaskPlan, TASK_PLAN_CONTEXT, TASK_PLAN_ENTRY } from "../integrations/pi/qwen-task-plan.mjs";
import { LIVE_ARCHIVE_SCHEMA } from "../integrations/pi/qwen-tool-output-condense.mjs";

const user = (id, content) => ({ type: "message", id, message: { role: "user", content } });
const call = (id, tool, callId) => ({ type: "message", id, message: { role: "assistant", stopReason: "toolUse", content: [
  { type: "thinking", thinking: "Never propagate assistant thinking" }, { type: "toolCall", id: callId, name: tool },
] } });
const result = (id, tool, callId, text, isError) => ({ type: "message", id, message: { role: "toolResult", toolName: tool, toolCallId: callId,
  content: [{ type: "text", text }], isError } });
const compact = (id, report) => ({ type: "compaction", id, summary: `Checkpoint ${id}.`, details: { continuity: { records: report } } });
const context = (branch, active = branch) => ({ sessionManager: { getBranch: () => branch, buildContextEntries: () => active } });
const checkpoint = (entry) => ({ role: "compactionSummary", summary: entry.summary, timestamp: 1 });

test("old exact requirements, new corrections and observed results survive three compacted boundaries", () => {
  const old = user("user-old", [
    { type: "text", text: "Use the regional test fixture.\n- Never touch `/data/live`; preserve its timestamps." },
    { type: "image", data: "image-data-is-not-a-clause" },
  ]);
  const correction = user("user-correction", "Correction: use the east staging environment instead of west.");
  const failed = result("result-error", "run_shell_command", "call-failed", "fixture has no east alias", true);
  const unfinished = call("assistant-pending", "read", "call-pending");
  const branch = [old, ...Array.from({ length: 50 }, (_, i) => user(`noise-${i}`, `Unrelated status ${i}.`)),
    correction, call("assistant-error", "bash", "call-failed"), failed, unfinished];
  for (let i = 1; i <= 3; i++) {
    const retained = user(`retained-${i}`, { 1: "continue", 2: "Continue.", 3: "Go on." }[i]);
    branch.push(retained);
    const report = captureContinuityRecords(context(branch, [retained]), { retainedEntryIds: [retained.id] });
    const text = renderContinuityRecords(report);
    assert.match(text, /Never touch `\/data\/live`; preserve its timestamps\./);
    assert.match(text, /east staging environment instead of west/);
    assert.match(text, /result-error.*fixture has no east alias/);
    assert.match(text, /assistant-pending.*execution status unknown/);
    assert.doesNotMatch(text, /Unrelated status|image-data|assistant thinking/);
    const saved = compact(`compact-${i}`, JSON.parse(JSON.stringify(report)));
    branch.push(saved);
    const projected = filterContext([checkpoint(saved), retained.message], context(branch, [saved, retained]));
    assert.equal(projected[1]?.customType, CONTINUITY_RECORDS_CONTEXT);
    assert.equal(projected[1].content, text);
    assert.equal(projected[2], retained.message);
  }
});

test("the successor revalidates explicit supersession, completed calls and old source exclusions", () => {
  const superseded = user("old-destination", "Always publish to district-12.");
  const excluded = user("omit-user", "Never reveal OMITTED_VALUE.");
  const deleted = user("erase-user", "Keep DELETED_VALUE unchanged.");
  const edited = user("edit-user", "Never reveal EDITED_VALUE.");
  const waiting = call("pending", "read", "pending-call");
  const branch = [superseded, excluded, deleted, edited, waiting];
  const saved = compact("saved", captureContinuityRecords(context(branch)));
  const newer = user("new-destination", "Correction: replace entry `old-destination` with district-45.");
  branch.push(saved, newer, result("now-complete", "read_file", "pending-call", "done", false),
    { type: "custom", id: "omit", customType: CONTEXT_POLICY_ENTRY, data: { version: 1, preserveFutureThinking: false,
      changes: [{ entryId: excluded.id, part: "message", excluded: true }] } },
    { type: "custom", id: "erase", customType: DELETED_BLOCK_ENTRY, data: { version: 1, entryId: deleted.id, blockIndex: 0 } },
    { type: "context_edit", id: "replace", targetId: edited.id, replacement: { content: "Revised input." } });
  const ctx = context(branch, [saved, newer]);
  const messages = [checkpoint(saved), newer.message];
  assert.deepEqual(filterContext(messages, ctx), messages);
  const text = renderContinuityRecords(captureContinuityRecords(ctx));
  assert.match(text, /supersedes \["old-destination"\].*district-45/);
  assert.match(text, /now-complete.*result received/);
  assert.doesNotMatch(text, /district-12|OMITTED_VALUE|DELETED_VALUE|EDITED_VALUE|no recorded result/);

  const sibling = context([saved, newer], [saved, newer]);
  assert.deepEqual(filterContext(messages, sibling), messages, "copied metadata does not bypass branch source membership");
});

test("ambiguous corrections stay in source order and explicit permissions are historical", () => {
  const branch = [user("u1", "Always use a readonly mount."), user("u2", "Actually, the scratch mount needs write access."),
    user("u3", "You may restart this one disposable service."), user("u4", "\n```txt\nNever execute FENCED_TEXT.\n```\n> Never repeat QUOTED_TEXT.\nContinue.")];
  const report = captureContinuityRecords(context(branch));
  const text = renderContinuityRecords(report);
  assert.ok(text.indexOf("readonly mount") < text.indexOf("scratch mount"));
  assert.match(text, /Historical user permission.*one disposable service/);
  assert.doesNotMatch(text, /FENCED_TEXT|QUOTED_TEXT|supersedes/);
  assert.equal(renderContinuityRecords(report, { maxChars: 100 }), "");
  for (let maxChars = 250; maxChars < 700; maxChars++) assert.ok(renderContinuityRecords(report, { maxChars }).length <= maxChars);
});

test("the successor projects one live task plan and ignores stale or altered record copies", () => {
  const request = user("u1", "Always preserve the workflow.");
  const branch = [request];
  const state = applyTaskPlanAction(replayTaskPlan(branch), { action: "create", goal: "Earlier goal", steps: [{ title: "New task" }] }, branch);
  const plan = { type: "custom", id: "plan1", customType: TASK_PLAN_ENTRY, data: state };
  branch.push(plan);
  const report = captureContinuityRecords(context(branch));
  const saved = compact("saved", report);
  const newerPlan = { ...plan, id: "plan2", data: { ...state, plan: { ...state.plan, goal: "Current goal" } } };
  branch.push(saved, newerPlan);
  const ctx = context(branch, [saved]);
  const messages = [checkpoint(saved)];
  const once = filterContext(messages, ctx);
  const twice = filterContext(once, ctx);
  assert.deepEqual(twice, once);
  assert.equal(once.filter((message) => message.customType === CONTINUITY_RECORDS_CONTEXT).length, 1);
  assert.equal(once.filter((message) => message.customType === TASK_PLAN_CONTEXT).length, 1);
  assert.match(once.find((message) => message.customType === TASK_PLAN_CONTEXT).content, /Current goal/);
  assert.doesNotMatch(JSON.stringify(once), /Earlier goal/);
  const altered = structuredClone(saved);
  altered.details.continuity.records.records[0].text = "Always restore TOUCHED_VALUE.";
  assert.doesNotMatch(JSON.stringify(filterContext(messages, context([request, plan, altered, newerPlan], [altered]))), /TOUCHED_VALUE/);
});

test("excluded checkpoint citations suppress dependent text and trigger safe resume wording", () => {
  const visible = user("u1", "Keep the visible detail.");
  const hidden = user("u2", "Always use the hidden destination.");
  const branch = [visible, hidden];
  const saved = { ...compact("saved", captureContinuityRecords(context(branch))), summary: `## Resume
Deliverable: Use the hidden destination [entry u2].
Last observed result: Fixture loaded [entry u1].
Next action: Dispatch to the saved destination.

The visible observation remains usable [entry u1].

This first line depends on the hidden paragraph.
Its source is [entry u2].

A sibling's destination [entry sibling-42].` };
  const omit = { type: "custom", id: "omit", customType: CONTEXT_POLICY_ENTRY, data: { version: 1, preserveFutureThinking: false,
    changes: [{ entryId: hidden.id, part: "message", excluded: true }] } };
  branch.push(saved, omit);
  const ctx = context(branch, [saved]);
  const [projected] = filterContext([checkpoint(saved)], ctx);
  assert.match(projected.summary, /^## Resume\nDeliverable: Consult the latest visible user request and source records\./);
  assert.match(projected.summary, /Last observed result: Fixture loaded \[entry u1\]/);
  assert.match(projected.summary, /Next action: Re-establish the current state from permitted sources/);
  assert.match(projected.summary, /visible observation remains usable/);
  assert.doesNotMatch(projected.summary, /hidden|sibling|Dispatch/);
  assert.match(saved.summary, /Dispatch/, "only outgoing context is projected");
});

test("a local checkpoint revalidates transcript excerpts without a separate source record packet", () => {
  const branch = [user("visible", "Keep the visible detail."), user("hidden", "Keep the private detail.")];
  const saved = { type: "compaction", id: "local", details: { localCheckpoint: true, checkpointComplete: false },
    summary: "Visible excerpt [entry visible].\n\nPrivate excerpt [entry hidden]." };
  const omit = { type: "custom", id: "omit", customType: CONTEXT_POLICY_ENTRY, data: { version: 1, preserveFutureThinking: false,
    changes: [{ entryId: "hidden", part: "message", excluded: true }] } };
  const [projected] = filterContext([checkpoint(saved)], context([...branch, saved, omit], [saved]));
  assert.match(projected.summary, /Partial checkpoint/);
  assert.match(projected.summary, /Visible excerpt/);
  assert.doesNotMatch(projected.summary, /Private excerpt|\[entry hidden\]/);
});

test("a completed checkpoint is reopened for verification if its result is excluded", () => {
  const visible = user("visible", "Validate the fixture.");
  const hidden = result("hidden", "read", "read-1", "Fixture signature verified.", false);
  const branch = [visible, hidden];
  const saved = { ...compact("saved", captureContinuityRecords(context(branch))), summary: `## Resume
Deliverable: Validate the fixture [entry visible].
Last observed result: Fixture signature verified [entry hidden].
Status: Complete` };
  const omit = { type: "custom", id: "policy", customType: CONTEXT_POLICY_ENTRY, data: { version: 1, preserveFutureThinking: false,
    changes: [{ entryId: hidden.id, part: "message", excluded: true }] } };

  const [complete] = filterContext([checkpoint(saved)], context([...branch, saved], [saved]));
  assert.match(complete.summary, /Status: Complete/);
  const [projected] = filterContext([checkpoint(saved)], context([...branch, saved, omit], [saved]));
  assert.match(projected.summary, /Next action: Re-establish the current state from permitted sources/);
  assert.doesNotMatch(projected.summary, /Fixture signature verified|Status: Complete/);
});

test("long failures retain the bounded output tail and structured archive and exit receipt", () => {
  const failed = result("result", "run_shell_command", "shell-call", `OUT_HEAD\n${"output ".repeat(200)}\nOUT_TAIL`, true);
  const sha256 = "a".repeat(64);
  failed.message.details = { shellExit: { outcome: "exited", code: 14 }, qwenToolResultArchive: { schema: LIVE_ARCHIVE_SCHEMA,
    sha256, bytes: 40100, path: "/private/never-render-archive-path" } };
  const branch = [call("assistant", "bash", "shell-call"), failed];
  const report = captureContinuityRecords(context(branch));
  const text = renderContinuityRecords(report);
  assert.match(text, /status error, exit 14, archive sha256="a{64}".*output head "OUT_HEAD.*output tail ".*OUT_TAIL/);
  assert.doesNotMatch(text, /never-render-archive-path/);
  assert.ok(report.records[0].text.length + report.records[0].textTail.length <= 240);
});

test("the outgoing request labels a user-forced partial checkpoint while preserving saved bytes", () => {
  const entry = { type: "compaction", id: "partial", summary: "An unfinished draft...", details: { checkpointComplete: false } };
  const ctx = context([entry]);
  assert.equal(filterContext([checkpoint(entry)], ctx)[0].summary,
    "Partial checkpoint. Confirm the current state from visible evidence before acting.\n\nAn unfinished draft...");
  assert.equal(entry.summary, "An unfinished draft...");
});

test("a Git action shows historical scope and only links a matching invocation from the same user turn", () => {
  const commit = call("commit", "bash", "commit-call");
  commit.message.content.at(-1).arguments = { command: "git -C '/workspace with spaces' commit -m 'record old work'" };
  const receipt = result("commit-result", "run_shell_command", "commit-call", "[main abc1234] record old work", false);
  receipt.message.details = { shellExit: { outcome: "exited", code: 0 } };
  const push = call("push", "bash", "push-call");
  push.message.content.at(-1).arguments = { command: "git push origin main" };
  const branch = [user("commit-request", "Make all of these commits."), commit, receipt,
    user("new-task", "Do not push this work."), push, result("push-result", "bash", "push-call", "denied", true),
    user("next", "Review another task.")];
  const report = captureContinuityRecords(context(branch));
  const text = renderContinuityRecords(report);
  assert.match(text, /Historical scoped action request \["commit-request"\] "Make all of these commits\."/);
  assert.match(text, /git commit invocation, same user turn as action request "commit-request".*exit 0.*abc1234/);
  assert.match(text, /git push invocation, status error/);
  assert.doesNotMatch(text, /permission (?:used|granted)|workspace with spaces/);
  assert.deepEqual(report.records.find((record) => record.toolCallId === "commit-call").sourceEntryIds,
    ["commit-request", "commit", "commit-result"]);
  assert.deepEqual(report.records.find((record) => record.toolCallId === "push-call").sourceEntryIds, ["push", "push-result"]);
});
