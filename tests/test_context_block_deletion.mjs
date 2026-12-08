import test from "node:test";
import assert from "node:assert/strict";
import { installContextPicker } from "../integrations/pi/qwen-context.mjs";
import { CONTEXT_POLICY_ENTRY, DELETED_BLOCK_ENTRY, RESTORED_BLOCK_ENTRY, assertContextReady, clearContextFailure, contextEntries, contextPolicy,
  effectiveExclusions, filterContext, filteredRequestContext, prepareContextBlockDeletion,
  prepareContextBlockRestoration, projectContextEntry } from "../integrations/pi/qwen-context-policy.mjs";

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

test("successive block deletions preserve history and target the latest remaining visible block", () => {
  const answer = assistant("a", thinking("Plan"), text("Answer, with no tool"));
  const followUp = user("follow-up");
  followUp.message.content = [text("Follow-up"), { type: "image", data: "YQ==", mimeType: "image/png" }];
  const interrupted = assistant("no-visible-output");
  interrupted.message.stopReason = "aborted";
  const branch = [user("u"), answer, followUp, interrupted], original = structuredClone(branch);
  const { ctx, messages } = fixture(branch);
  const preview = prepareContextBlockDeletion(ctx, 1);
  assert.deepEqual(preview.targets, [{ entryId: "follow-up", blockIndex: 0 }]);
  assert.deepEqual(filterContext(messages(), ctx, preview.policy), [original[0].message, answer.message, interrupted.message]);
  assert.equal(contextPolicy(ctx).blocks.size, 0, "preflighting does not persist a deletion");

  branch.push(deletion("follow-up", 0));
  assert.deepEqual(prepareContextBlockDeletion(ctx, 1).targets, [{ entryId: "a", blockIndex: 1 }]);
  branch.push(deletion("a", 1));
  let filtered = filterContext(messages(), ctx);
  assert.deepEqual(filtered[1].content, [thinking("Plan")]);
  assert.deepEqual(filterContext(filtered, ctx), filtered, "projection is idempotent");
  assert.deepEqual(prepareContextBlockDeletion(ctx, 1).targets, [{ entryId: "a", blockIndex: 0 }]);
  branch.push(deletion("a", 0));
  filtered = filterContext(messages(), ctx);
  assert.deepEqual(filtered, [original[0].message, interrupted.message]);
  assert.deepEqual(prepareContextBlockDeletion(ctx, 1).targets, [{ entryId: "u", blockIndex: 0 }]);
  branch.push(deletion("u", 0));
  assert.deepEqual(prepareContextBlockDeletion(ctx, 1).targets, []);
  assert.deepEqual(branch.slice(0, original.length), original);
});

test("delete command rejects invalid counts and marks all remaining blocks when the count is larger", async () => {
  const branch = [user("u"), assistant("a", thinking("Plan"), text("Answer")), deletion("a", 0)];
  const { ctx, messages } = fixture(branch);
  const notices = [];
  ctx.isIdle = () => true;
  ctx.contextFilterErrorsPropagate = true;
  ctx.ui = { notify: (message) => notices.push(message) };
  ctx.sessionManager.buildSessionContext = () => ({ messages: messages() });
  let command;
  installContextPicker({
    registerCommand: (name, { handler }) => { if (name === "delete") command = handler; },
    appendEntry: (type, { entryId, blockIndex }) => {
      assert.equal(type, DELETED_BLOCK_ENTRY);
      branch.push(deletion(entryId, blockIndex));
    },
  }, {});
  for (const args of ["all", "last 0", "last -1", "last 2.5", "last 2 extra", "last 9007199254740992"]) {
    await command(args, ctx);
    assert.match(notices.at(-1), /positive whole number/);
    assert.equal(branch.length, 3);
  }
  await command("last 5", ctx);
  assert.deepEqual(branch.slice(3), [deletion("a", 1), deletion("u", 0)]);
  assert.match(notices.at(-1), /Marked all 2 available blocks/);
  assert.deepEqual(filterContext(messages(), ctx), []);
  await command("last 5", ctx);
  assert.match(notices.at(-1), /no message or block to delete/);
  assert.equal(branch.length, 5);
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

test("restoration follows active deletion order, preserves separate selections and allows re-deleting", () => {
  const call = assistant("a", thinking("Plan"), tool("lookup"));
  const toolResult = result("r", "lookup");
  const prompt = user("u");
  const entries = [call, toolResult, prompt];
  const selection = { type: "custom", customType: CONTEXT_POLICY_ENTRY, data: { version: 1,
    preserveFutureThinking: false, changes: [{ part: "message", entryId: "u", excluded: true }] } };
  const branch = [...entries, deletion("a", 1), deletion("a", 0), restoration("a", 1),
    deletion("u", 0), deletion("a", 1), selection];
  const { ctx, messages } = fixture(branch);
  const first = prepareContextBlockRestoration(ctx, 1);
  assert.deepEqual(first.targets, [{ entryId: "a", blockIndex: 1 }]);
  assert.deepEqual(filterContext(messages(), ctx, first.policy), [
    { ...call.message, content: [tool("lookup")] }, toolResult.message,
  ]);
  assert.deepEqual(filterContext(messages(), ctx), [], "preflight does not save a restoration");

  branch.push(restoration("a", 1));
  const remaining = prepareContextBlockRestoration(ctx, 5);
  assert.deepEqual(remaining.targets, [{ entryId: "u", blockIndex: 0 }, { entryId: "a", blockIndex: 0 }]);
  for (const { entryId, blockIndex } of remaining.targets) branch.push(restoration(entryId, blockIndex));
  assert.deepEqual(filterContext(messages(), ctx), [call.message, toolResult.message]);
  assert.deepEqual(prepareContextBlockRestoration(ctx, 1).targets, []);

  const sibling = fixture([...entries, deletion("a", 1), deletion("a", 0)]);
  assert.deepEqual(prepareContextBlockRestoration(sibling.ctx, 1).targets, [{ entryId: "a", blockIndex: 0 }]);
  branch.push(deletion("a", 1));
  assert.deepEqual(prepareContextBlockRestoration(ctx, 1).targets, [{ entryId: "a", blockIndex: 1 }]);
});

test("restoration rejects a selected tool call if its saved result is missing", async () => {
  const branch = [assistant("a", tool("lookup")), deletion("a", 0)];
  const { ctx, messages } = fixture(branch);
  assert.deepEqual(filterContext(messages(), ctx), []);
  const notices = [];
  ctx.isIdle = () => true;
  ctx.contextFilterErrorsPropagate = true;
  ctx.ui = { notify: (message) => notices.push(message) };
  ctx.sessionManager.buildSessionContext = () => ({ messages: messages() });
  let command;
  const saved = [];
  installContextPicker({
    registerCommand: (name, { handler }) => { if (name === "undelete") command = handler; },
    appendEntry: (...entry) => saved.push(entry),
  }, {});
  await command("last 0", ctx);
  assert.match(notices.at(-1), /Usage: \/undelete last/);
  for (const args of ["last", "all"]) {
    await command(args, ctx);
    assert.match(notices.at(-1), /missing results/);
  }
  assert.deepEqual(saved, []);
  assert.deepEqual(filterContext(messages(), ctx), []);
});

test("undelete all restores only active block deletions, including those before a checkpoint", () => {
  const archived = user("archived"), prompt = user("u"), answer = assistant("a", thinking("Plan"), tool("lookup"));
  const toolResult = result("r", "lookup");
  const selection = { type: "custom", customType: CONTEXT_POLICY_ENTRY, data: { version: 1,
    preserveFutureThinking: false, changes: [{ part: "message", entryId: "u", excluded: true }] } };
  const active = [prompt, answer, toolResult];
  const branch = [archived, ...active, deletion("archived", 0), deletion("a", 1), deletion("a", 0),
    restoration("a", 0), deletion("u", 0), selection];
  const { ctx, messages } = fixture(branch, active);
  const notices = [];
  ctx.isIdle = () => true;
  ctx.contextFilterErrorsPropagate = true;
  ctx.ui = { notify: (message) => notices.push(message) };
  ctx.sessionManager.buildSessionContext = () => ({ messages: messages() });
  let command;
  installContextPicker({
    registerCommand: (name, definition) => { if (name === "undelete") command = definition; },
    appendEntry: (type, { entryId, blockIndex }) => {
      assert.equal(type, RESTORED_BLOCK_ENTRY);
      branch.push(restoration(entryId, blockIndex));
    },
  }, {});
  assert.match(command.description, /\/undelete all/);
  assert.deepEqual(command.getArgumentCompletions("a"), [{ value: "all", label: "all" }]);
  const start = branch.length;
  command.handler("all 2", ctx);
  assert.match(notices.at(-1), /Usage: .*\/undelete all/);
  assert.equal(branch.length, start);
  command.handler("all", ctx);
  assert.deepEqual(branch.slice(start), [restoration("u", 0), restoration("a", 1), restoration("archived", 0)]);
  assert.deepEqual(filterContext(messages(), ctx), [answer.message, toolResult.message]);
  assert.match(notices.at(-2), /Restored all 3 available blocks/);
  assert.match(notices.at(-1), /before the checkpoint/);
  command.handler("all", ctx);
  assert.match(notices.at(-1), /no deleted blocks/);
  assert.equal(branch.length, start + 3);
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

  const compacted = fixture([user("u"), answer], [user("next")]);
  const preview = prepareContextBlockDeletion(compacted.ctx, 1);
  assert.equal(preview.includesCompactedHistory, true);
  assert.deepEqual(filterContext(compacted.messages(), compacted.ctx, preview.policy),
    compacted.messages());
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
