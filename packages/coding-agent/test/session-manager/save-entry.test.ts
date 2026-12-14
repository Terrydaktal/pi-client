import { describe, expect, it } from "vitest";
import { type CustomEntry, SessionManager } from "../../src/core/session-manager.ts";
import { assistantMsg, userMsg } from "../utilities.ts";

describe("SessionManager.saveCustomEntry", () => {
	it("saves custom entries and includes them in tree traversal", () => {
		const session = SessionManager.inMemory();

		// Save a message
		const msgId = session.appendMessage({ role: "user", content: "hello", timestamp: 1 });

		// Save a custom entry
		const customId = session.appendCustomEntry("my_data", { foo: "bar" });

		// Save another message
		const msg2Id = session.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "hi" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "test",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 2,
		});

		// Custom entry should be in entries
		const entries = session.getEntries();
		expect(entries).toHaveLength(3);

		const customEntry = entries.find((e) => e.type === "custom") as CustomEntry;
		expect(customEntry).toBeDefined();
		expect(customEntry.customType).toBe("my_data");
		expect(customEntry.data).toEqual({ foo: "bar" });
		expect(customEntry.id).toBe(customId);
		expect(customEntry.parentId).toBe(msgId);

		// Tree structure should be correct
		const path = session.getBranch();
		expect(path).toHaveLength(3);
		expect(path[0].id).toBe(msgId);
		expect(path[1].id).toBe(customId);
		expect(path[2].id).toBe(msg2Id);

		// buildSessionContext should work (custom entries skipped in messages)
		const ctx = session.buildSessionContext();
		expect(ctx.messages).toHaveLength(2); // only message entries
	});
});

it("binds exact mixed prefill to the tool batch before the queued user messages", () => {
	const session = SessionManager.inMemory();
	const toolCallId = "fixture-call";
	session.appendMessage({
		...assistantMsg(""),
		content: [{ type: "toolCall", id: toolCallId, name: "fixture", arguments: {} }],
		stopReason: "toolUse",
	});
	const resultId = session.appendMessage({
		role: "toolResult",
		toolCallId,
		toolName: "fixture",
		content: [{ type: "text", text: "Synthetic result" }],
		isError: false,
		timestamp: 1,
	});
	const aggregate = { toolCallIds: [toolCallId], tokens: 25 };
	expect(session.getToolPrefillReceipt(aggregate)).toMatchObject({ toolResultEntryId: resultId });
	session.appendMessage(userMsg("First steering message"));
	session.appendCustomEntry("display-only", {});
	const steeringId = session.appendMessage(userMsg("Second steering message"));
	const mixed = { ...aggregate, trailingUserMessages: 2, sharedTokens: 5, toolTokens: [{ toolCallId, tokens: 20 }] };
	const expected = {
		toolResultEntryId: resultId,
		tokens: 25,
		batchSize: 1,
		trailingUserMessages: 2,
		sharedTokens: 5,
		toolTokens: [{ toolCallId, toolResultEntryId: resultId, tokens: 20 }],
	};
	expect(session.getToolPrefillReceipt(mixed)).toEqual(expected);
	expect(session.getToolPrefillReceipt(aggregate)).toBeUndefined();
	expect(session.getToolPrefillReceipt({ ...aggregate, trailingUserMessages: 2 })).toBeUndefined();
	expect(session.getToolPrefillReceipt({ ...mixed, trailingUserMessages: 1 })).toBeUndefined();
	expect(session.getToolPrefillReceipt({ ...mixed, trailingUserMessages: 3 })).toBeUndefined();
	expect(session.getToolPrefillReceipt({ ...mixed, tokens: 26 })).toBeUndefined();

	const reply = assistantMsg("Synthetic reply");
	Object.defineProperty(reply, Symbol.for("qwen-r9700:tool-prefill:v1"), { value: mixed });
	const replyId = session.appendMessage(reply);
	expect(session.getEntry(replyId)).toMatchObject({ parentId: steeringId, qwenToolPrefill: expected });
	expect(session.getToolPrefillReceipt(mixed, steeringId)).toEqual(expected);
});
