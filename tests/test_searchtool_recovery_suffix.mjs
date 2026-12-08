import assert from "node:assert/strict";
import test from "node:test";
import installRecovery, { CONTROL, RADIANCE_MODEL } from "../integrations/pi/qwen-searchtool-recovery.mjs";

test("recovery restores only the active turn on start, switch and tree navigation", () => {
  const model = { id: RADIANCE_MODEL, provider: "qwen-r9700", api: "openai-completions" };
  const assistant = (content, stopReason = "stop") => ({ role: "assistant", provider: model.provider,
    api: model.api, model: model.id, stopReason, content });
  const call = (id, key) => ({ type: "toolCall", id, name: "lookup_number", arguments: { key } });
  const entries = new Map();
  const addEntry = (id, parentId, properties) => entries.set(id, { id, parentId, ...properties });
  const addMessage = (id, parentId, message) => addEntry(id, parentId, { type: "message", message });
  const addAttempt = (id, parentId) => addEntry(id, parentId, { type: "custom_message", customType: CONTROL });
  const results = (id, parentId, toolCallId, isError) => addMessage(id, parentId, { role: "toolResult", toolCallId, isError });
  addMessage("user", "old-history", { role: "user" });
  addMessage("calls", "user", assistant([call("success", "done"), call("failure", "repeat")], "toolUse"));
  results("result", "calls", "success", false);
  results("error", "result", "failure", true);
  addAttempt("attempt-one", "error");
  addAttempt("sibling-attempt-two", "attempt-one");
  addMessage("fresh-user", "attempt-one", { role: "user" });

  let leaf = "attempt-one";
  const visited = [];
  const handlers = new Map();
  const sent = [];
  installRecovery({ on: (event, fn) => handlers.set(event, fn), sendMessage: (message) => sent.push(message) });
  const ctx = { model, hasPendingMessages: () => false, sessionManager: {
    getSessionId: () => "synthetic-session",
    getLeafEntry: () => entries.get(leaf),
    getEntry: (id) => {
      assert.notEqual(id, "old-history");
      visited.push(id);
      return entries.get(id);
    },
    getBranch: () => assert.fail("the SDK supports bounded parent traversal"),
  } };
  const emit = (event, payload = {}) => handlers.get(event)(payload, ctx);
  const omittedCall = assistant([{ type: "text", text: "I'll look up the next result:" }]);
  const recover = () => {
    emit("message_end", { message: omittedCall });
    emit("agent_end", { messages: [omittedCall] });
  };

  emit("session_start");
  assert.deepEqual(visited, ["error", "result", "calls", "user"]);
  recover();
  assert.equal(sent[0].details.attempt, 2);
  const retryCalls = [call("duplicate-success", "done"), call("retry-failure", "repeat")];
  emit("message_end", { message: assistant(retryCalls, "toolUse") });
  assert.equal(emit("tool_call", { toolCallId: "duplicate-success" }).block, true);
  assert.equal(emit("tool_call", { toolCallId: "retry-failure" }), undefined);

  leaf = "sibling-attempt-two";
  emit("session_tree");
  recover();
  assert.equal(sent.length, 1);

  leaf = "fresh-user";
  emit("session_switch");
  recover();
  assert.equal(sent[1].details.attempt, 1);
  emit("message_end", { message: assistant(retryCalls, "toolUse") });
  assert.equal(emit("tool_call", { toolCallId: "duplicate-success" }), undefined);
});
