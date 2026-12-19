import test from "node:test";
import assert from "node:assert/strict";

import { piExtensionUrl } from "./pi-client-paths.mjs";

const { THINKING_PURGE_ENTRY, installContextFilters, preserveFutureThinking } = await import(piExtensionUrl("qwen-radiance-thinking.mjs"));
const { contextPolicy, filteredRequestContext } = await import(piExtensionUrl("qwen-context-policy.mjs"));

const MODEL = "qwen3.8-27b-uncensored-mxfp4-public-snapshot-candidate";
const assistant = (id, thought, content = [], timestamp = 10) => ({ id, type: "message", message: {
  role: "assistant", api: "openai-completions", provider: "qwen-r9700", model: MODEL, timestamp,
  content: [{ type: "thinking", thinking: thought, thinkingSignature: "reasoning" }, ...content], stopReason: "stop",
} });
const marker = (id, entryIds) => ({ id, type: "custom", customType: THINKING_PURGE_ENTRY,
  data: { version: 1, entryIds, preserveFutureThinking: true } });
const text = (value) => ({ type: "text", text: value });

function fixture(entries) {
  let branch = entries, context = entries;
  const handlers = new Map();
  const ctx = { model: { id: MODEL, provider: "qwen-r9700", api: "openai-completions" },
    sessionManager: { getBranch: () => branch, buildContextEntries: () => context,
      getSessionFile: () => undefined, getSessionId: () => "synthetic-thinking-policy" } };
  installContextFilters({ on: (name, fn) => handlers.set(name, fn) });
  return { ctx, handlers,
    branch: () => branch, select: (nextBranch, nextContext = nextBranch) => { branch = nextBranch; context = nextContext; },
    messages: () => context.filter((e) => e.type === "message").map((e) => structuredClone(e.message)) };
}

test("legacy thinking exclusions preserve tools, prose, future reasoning and saved messages", () => {
  const old = assistant("old", "old reasoning", [text("Prose including literal <think> tags."),
    { type: "toolCall", id: "call-a", name: "edit", arguments: { oldText: "old", newText: "new" } }]);
  const tool = { type: "message", id: "tool", message: { role: "toolResult", toolCallId: "call-a", toolName: "edit",
    content: [text("Tool result")], timestamp: 11 } };
  const entries = [{ type: "message", id: "user", message: { role: "user", content: "Request", timestamp: 9 } }, old, tool];
  const originals = structuredClone(entries);
  entries.push(marker("legacy", ["old"]));
  const f = fixture(entries);
  entries.push(assistant("future", "new reasoning", [text("New answer")], 5)); // Clock went backwards.
  const result = f.handlers.get("context")({ messages: f.messages() }, f.ctx).messages;
  assert.deepEqual(result[0], originals[0].message);
  assert.deepEqual(result[1].content, originals[1].message.content.slice(1));
  assert.deepEqual(result[2], originals[2].message);
  assert.equal(result[3].content[0].thinking, "new reasoning");
  assert.deepEqual(entries.slice(0, 3), originals);
});

test("identical timestamp/content on either side of cutoff are distinguished and filtering is idempotent", () => {
  const old = assistant("old", "repeated reasoning"), future = assistant("future", "repeated reasoning");
  const f = fixture([old, marker("purge", ["old"]), future]);
  const first = filteredRequestContext(f.messages(), f.ctx);
  assert.deepEqual(first[0].content, []);
  assert.equal(first[1].content[0].thinking, "repeated reasoning");
  assert.deepEqual(filteredRequestContext(first, f.ctx), first);
});

test("compaction uses only retained entries for matching and keeps a purge outside the retained tail", () => {
  const old = assistant("old", "same"), kept = assistant("kept", "same"), fresh = assistant("fresh", "future");
  const purge = marker("purge", ["old", "kept"]);
  const compaction = { type: "compaction", id: "compact", summary: "Existing checkpoint", firstKeptEntryId: "kept" };
  const f = fixture([old, purge, kept, compaction, fresh]);
  f.select(f.branch(), [compaction, kept, fresh]);
  const result = filteredRequestContext(f.messages(), f.ctx);
  assert.deepEqual(result[0].content, []);
  assert.equal(result[1].content[0].thinking, "future");
  // If only the future duplicate survives compaction, it must not match the
  // earlier, summarized entry just because content and timestamps coincide.
  f.select(f.branch(), [compaction, fresh]);
  assert.equal(filteredRequestContext(f.messages(), f.ctx)[0].content[0].thinking, "future");
});

test("legacy exclusions accumulate on the selected branch", () => {
  const old = assistant("old", "first");
  const f = fixture([old]);
  const original = f.messages();
  assert.deepEqual(filteredRequestContext(original, f.ctx), original);
  f.branch().push(marker("first", ["old"]));
  f.branch().push(assistant("future", "second"));
  assert.equal(filteredRequestContext(f.messages(), f.ctx)[1].content[0].thinking, "second");
  f.branch().push(marker("second", ["future"]));
  assert.ok(filteredRequestContext(f.messages(), f.ctx).every((m) => m.content.length === 0));
  f.select([old]);
  assert.deepEqual(filteredRequestContext(original, f.ctx), original);
  assert.equal(contextPolicy(f.ctx).preserveFutureThinking, false);
  f.select([]);
  assert.equal(contextPolicy(f.ctx).preserveFutureThinking, false);
});

test("per-chat template override retains future thinking even when globally disabled, without enabling fresh thinking", () => {
  const f = fixture([]);
  const payload = { chat_template_kwargs: { enable_thinking: false, preserve_thinking: false, preserve_reasoning: false }, messages: [] };
  assert.strictEqual(preserveFutureThinking(payload, f.ctx), payload);
  f.select([marker("legacy", [])]);
  const result = preserveFutureThinking(payload, f.ctx);
  assert.deepEqual(result.chat_template_kwargs, { enable_thinking: false, preserve_thinking: true, preserve_reasoning: true });
  assert.equal(payload.chat_template_kwargs.preserve_thinking, false);
  assert.equal(payload.chat_template_kwargs.preserve_reasoning, false);
  f.ctx.model.id = "different-model";
  assert.strictEqual(preserveFutureThinking(payload, f.ctx), payload);
});

test("thinking exclusions survive switching providers and Qwen4 preserves new reasoning", () => {
  const f = fixture([assistant("old", "excluded reasoning", [text("Answer")])]);
  f.branch().push(marker("legacy", ["old"]));
  const payload = { messages: [] };
  f.ctx.model = { id: "qwen4-35b-a3b-uncensored", provider: "qwen4-r9700", api: "openai-completions",
    baseUrl: "http://127.0.0.1:18084/v1" };
  assert.deepEqual(filteredRequestContext(f.messages(), f.ctx)[0].content, [text("Answer")]);
  assert.equal(preserveFutureThinking(payload, f.ctx).chat_template_kwargs.preserve_thinking, true);
  f.ctx.model = { id: "new-model", provider: "unlisted" };
  assert.deepEqual(filteredRequestContext(f.messages(), f.ctx)[0].content, [text("Answer")]);
  assert.equal(preserveFutureThinking(payload, f.ctx), payload);
});

test("saved malformed state and unsupported runtimes reject the provider request instead of restoring old thinking", () => {
  const f = fixture([{ ...marker("bad", ["old"]), data: { version: 1, entryIds: null } }]);
  assert.throws(() => f.handlers.get("before_provider_request")({ payload: {} }, f.ctx), /Invalid saved thinking purge/);
  f.select([marker("valid", ["old"])]);
  delete f.ctx.sessionManager.buildContextEntries;
  assert.throws(() => f.handlers.get("before_provider_request")({ payload: {} }, f.ctx), /patched Pi/);
});
