import test from "node:test";
import assert from "node:assert/strict";
import { installContextPicker } from "../integrations/pi/qwen-context.mjs";
import { CONTEXT_POLICY_ENTRY, DELETED_BLOCK_ENTRY, RESTORED_BLOCK_ENTRY, assertContextReady, clearContextFailure, contextEntries, contextPolicy,
  effectiveExclusions, filterContext, filteredRequestContext, projectContextEntry } from "../integrations/pi/qwen-context-policy.mjs";

const text = (text) => ({ type: "text", text });
const thinking = (thinking) => ({ type: "thinking", thinking });
const tool = (id) => ({ type: "toolCall", id, name: "lookup", arguments: {} });
const user = (id) => ({ id, type: "message", message: { role: "user", timestamp: 1, content: "Synthetic request" } });
const assistant = (id, ...content) => ({ id, type: "message", message: { role: "assistant", timestamp: 2,
  stopReason: "stop", content } });
const result = (id, toolCallId) => ({ id, type: "message", message: { role: "toolResult", timestamp: 3,
  toolCallId, toolName: "lookup", content: [text(`Result for ${id}`)] } });
const deletion = (entryId, blockIndex) => ({ id: `delete-${entryId}-${blockIndex}`, type: "custom",
  customType: DELETED_BLOCK_ENTRY, data: { version: 1, entryId, blockIndex } });
const restoration = (entryId, blockIndex) => ({ id: `restore-${entryId}-${blockIndex}`, type: "custom",
  customType: RESTORED_BLOCK_ENTRY, data: { version: 1, entryId, blockIndex } });

function fixture(branch, active = branch) {
  const ctx = { sessionManager: { getBranch: () => branch, buildContextEntries: () => active } };
  const messages = () => active.filter((entry) => entry.type === "message").map((entry) => structuredClone(entry.message));
  return { ctx, messages };
}

test("the context extension only registers the context command", () => {
  const commands = [];
  installContextPicker({ registerCommand: name => commands.push(name) }, {});
  assert.deepEqual(commands, ["context"]);
});

test("legacy block exclusions preserve the transcript and apply in order", () => {
  const answer = assistant("a", thinking("Plan"), text("Answer, with no tool"));
  const followUp = user("follow-up");
  followUp.message.content = [text("Follow-up"), { type: "image", data: "YQ==", mimeType: "image/png" }];
  const interrupted = assistant("no-visible-output");
  interrupted.message.stopReason = "aborted";
  const branch = [user("u"), answer, followUp, interrupted], original = structuredClone(branch);
  const { ctx, messages } = fixture(branch);
  branch.push(deletion("follow-up", 0));
  assert.deepEqual(filterContext(messages(), ctx), [original[0].message, answer.message, interrupted.message]);
  branch.push(deletion("a", 1));
  let filtered = filterContext(messages(), ctx);
  assert.deepEqual(filtered[1].content, [thinking("Plan")]);
  assert.deepEqual(filterContext(filtered, ctx), filtered, "projection is idempotent");
  branch.push(deletion("a", 0));
  filtered = filterContext(messages(), ctx);
  assert.deepEqual(filtered, [original[0].message, interrupted.message]);
  branch.push(deletion("u", 0));
  assert.deepEqual(filterContext(messages(), ctx), [interrupted.message]);
  assert.deepEqual(branch.slice(0, original.length), original);
});

test("a deleted tool call loses only its own result when siblings and later reused IDs are present", () => {
  const first = assistant("a", thinking("Plan"), text("Commentary"), tool("same-id"), tool("parallel"));
  const later = assistant("b", tool("same-id"), text("Another block"));
  const branch = [first, result("first", "same-id"), result("parallel-result", "parallel"),
    later, result("second", "same-id"), deletion("a", 2)];
  const { ctx, messages } = fixture(branch);
  const entries = contextEntries(ctx), policy = contextPolicy(ctx);
  assert.deepEqual([...effectiveExclusions(entries, policy)], ["first"]);
  assert.deepEqual(projectContextEntry(first, policy).message.content,
    [thinking("Plan"), text("Commentary"), tool("parallel")]);
  const filtered = filterContext(messages(), ctx);
  assert.deepEqual(filtered, [{ ...first.message, content: [thinking("Plan"), text("Commentary"), tool("parallel")] },
    branch[2].message, later.message, branch[4].message]);
  assert.deepEqual(filterContext(filtered, ctx), filtered);
});

test("legacy restorations respect branch order and separate picker selections", () => {
  const call = assistant("a", thinking("Plan"), tool("lookup"));
  const toolResult = result("r", "lookup");
  const prompt = user("u");
  const entries = [call, toolResult, prompt];
  const selection = { type: "custom", customType: CONTEXT_POLICY_ENTRY, data: { version: 1,
    preserveFutureThinking: false, changes: [{ part: "message", entryId: "u", excluded: true }] } };
  const branch = [...entries, deletion("a", 1), deletion("a", 0), restoration("a", 1),
    deletion("u", 0), deletion("a", 1), selection];
  const { ctx, messages } = fixture(branch);
  assert.deepEqual(filterContext(messages(), ctx), []);
  branch.push(restoration("a", 1));
  assert.deepEqual(filterContext(messages(), ctx), [
    { ...call.message, content: [tool("lookup")] }, toolResult.message,
  ]);
  branch.push(restoration("u", 0), restoration("a", 0));
  assert.deepEqual(filterContext(messages(), ctx), [call.message, toolResult.message]);
  branch.push(deletion("a", 1));
  assert.deepEqual(filterContext(messages(), ctx), [{ ...call.message, content: [thinking("Plan")] }]);
});

test("a legacy restoration still respects active context validation for orphaned calls", () => {
  const selection = { type: "custom", customType: CONTEXT_POLICY_ENTRY, data: { version: 1,
    preserveFutureThinking: false, changes: [{ part: "message", entryId: "u", excluded: true }] } };
  const branch = [user("u"), selection, assistant("a", tool("lookup")), deletion("a", 0)];
  const { ctx, messages } = fixture(branch);
  assert.deepEqual(filterContext(messages(), ctx), []);
  branch.push(restoration("a", 0));
  assert.throws(() => filterContext(messages(), ctx), /missing results/);
});

test("saved block deletions apply to the selected branch and safely handle omitted thinking", () => {
  const answer = assistant("a", thinking("Plan"), text("Keep"), thinking("Detail"), text("Remove"));
  const mark = deletion("a", 3);
  const { ctx, messages } = fixture([user("u"), answer, mark]);
  const request = messages();
  request[1].content = request[1].content.filter((block) => block.type !== "thinking");
  assert.deepEqual(filterContext(request, ctx)[1].content, [text("Keep")]);
  const sibling = fixture([user("u"), answer]);
  assert.deepEqual(filterContext(sibling.messages(), sibling.ctx)[1].content, answer.message.content);

  const compacted = fixture([user("u"), answer, mark], [user("next")]);
  assert.deepEqual(filterContext(compacted.messages(), compacted.ctx), compacted.messages());
});

test("unknown block indexes or ambiguous transformed blocks block provider requests", () => {
  const answer = assistant("a", thinking("Plan"), text("Answer"), thinking("Review"));
  const f = fixture([answer, deletion("a", 1)]);
  const request = f.messages();
  request[0].content.shift();
  assert.throws(() => filteredRequestContext(request, f.ctx), /cannot safely identify/i);
  assert.throws(() => assertContextReady(f.ctx), (error) => error.code === "QWEN_CONTEXT_FILTER_FAILURE");
  clearContextFailure(f.ctx);
  assert.doesNotThrow(() => assertContextReady(f.ctx));
  const malformed = fixture([answer, deletion("a", 3)]);
  assert.throws(() => assertContextReady(malformed.ctx), /invalid saved block deletion/i);
  const malformedUser = fixture([user("u"), deletion("u", 1)]);
  assert.throws(() => assertContextReady(malformedUser.ctx), /invalid saved block deletion/i);
  const malformedRestore = fixture([answer, deletion("a", 1), restoration("a", 0)]);
  assert.throws(() => assertContextReady(malformedRestore.ctx), /restoration with no matching deletion/i);
});
