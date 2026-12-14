import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
	contentText,
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemPrompt,
	getCurrentTools,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, expect, it } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createHarness, type Harness } from "./harness.ts";

const harnesses: Harness[] = [];
const directories: string[] = [];
afterEach(() => {
	while (harnesses.length) harnesses.pop()?.cleanup();
	while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true });
});

const settings = { compaction: { keepRecentTokens: 1, reserveTokens: 1000 } };
const models = [{ id: "faux-1", contextWindow: 4000, maxTokens: 1000 }];
const archiveTool: AgentTool = {
	name: "pi_session_search",
	label: "Session search",
	description: "Retrieve saved transcript entries",
	parameters: Type.Object({ around_entry_id: Type.String() }),
	execute: async () => ({ content: [], details: {} }),
};

function seedHistory(harness: Harness): string {
	const oldest = harness.sessionManager.appendMessage({ role: "user", content: "old request", timestamp: 1 });
	harness.sessionManager.appendMessage({ role: "user", content: "recent request", timestamp: 2 });
	harness.session.agent.state.messages = harness.sessionManager.buildSessionProjection().messages;
	return oldest;
}

it("rejects an oversized proposed checkpoint without publishing it", async () => {
	const observed: string[] = [];
	const harness = await createHarness({
		models,
		settings,
		tools: [archiveTool],
		initialActiveToolNames: [archiveTool.name],
		extensionFactories: [
			(pi) => {
				pi.on("session_before_compact", ({ preparation }) => ({
					compaction: {
						summary: "candidate checkpoint",
						firstKeptEntryId: preparation.firstKeptEntryId,
						tokensBefore: preparation.tokensBefore,
					},
				}));
				pi.on("session_compaction_count", ({ branchEntries, context, messages, projection }, ctx) => {
					expect(branchEntries.at(-1)).toMatchObject({ type: "compaction", summary: "candidate checkpoint" });
					expect(projection.entries[0].sourceEntry.id).toBe(branchEntries.at(-1)?.id);
					expect(ctx.sessionManager.getBranch().at(-1)?.type).toBe("message");
					expect(getCurrentTools(context.messages).map((tool) => tool.name)).toContain(archiveTool.name);
					expect(getCurrentSystemPrompt(context.messages)).toBeTruthy();
					observed.push(
						...messages.flatMap((message) =>
							message.role === "user" || message.role === "custom" ? [contentText(message.content)] : [],
						),
					);
					return { tokens: 3001 };
				});
			},
		],
	});
	harnesses.push(harness);
	seedHistory(harness);
	await harness.session.sendCustomMessage(
		{ customType: "pending", display: false, content: "pending input" },
		{ deliverAs: "nextTurn" },
	);
	const branch = harness.sessionManager.getBranch();
	const leaf = harness.sessionManager.getLeafId();
	await expect(harness.session.compact()).rejects.toThrow(/3001 tokens.*3000-token prompt budget/);
	expect(observed).toContain("pending input");
	expect(harness.sessionManager.getBranch()).toEqual(branch);
	expect(harness.sessionManager.getLeafId()).toBe(leaf);
	expect(harness.eventsOfType("compaction_end").at(-1)?.result).toBeUndefined();
});

it("publishes a paired archive locator only after the shortened automatic successor fits", async () => {
	const directory = mkdtempSync(join(tmpdir(), "pi-compaction-fit-"));
	directories.push(directory);
	const sessionManager = SessionManager.create(directory, directory);
	const toolCall = fauxToolCall("long_tool", {});
	const raw = "original tool payload ".repeat(1000);
	const measured: string[] = [];
	let retainedBoundary = "";
	const harness = await createHarness({
		models,
		settings,
		sessionManager,
		tools: [archiveTool],
		initialActiveToolNames: [archiveTool.name],
		extensionFactories: [
			(pi) => {
				pi.on("session_before_compact", ({ preparation }) => ({
					compaction: {
						summary: "candidate checkpoint",
						firstKeptEntryId: retainedBoundary,
						tokensBefore: preparation.tokensBefore,
					},
				}));
				pi.on("session_compaction_count", ({ context }) => {
					const result = context.messages.find((message) => message.role === "toolResult");
					const output = result ? contentText(result.content) : "";
					measured.push(output);
					expect(result?.toolCallId).toBe(toolCall.id);
					expect(
						context.messages.some(
							(message) =>
								message.role === "assistant" &&
								message.content.some((block) => block.type === "toolCall" && block.id === toolCall.id),
						),
					).toBe(true);
					return { tokens: output === raw ? 4000 : 2000 };
				});
			},
		],
	});
	harnesses.push(harness);
	seedHistory(harness);
	retainedBoundary = sessionManager.appendMessage({
		...fauxAssistantMessage(toolCall, { stopReason: "toolUse", timestamp: 3 }),
		api: harness.getModel().api,
		provider: harness.getModel().provider,
		model: harness.getModel().id,
	});
	const resultId = sessionManager.appendMessage({
		role: "toolResult",
		toolCallId: toolCall.id,
		toolName: toolCall.name,
		content: [{ type: "text", text: raw }],
		isError: false,
		timestamp: 4,
	});
	const auto = harness.session as unknown as {
		_runAutoCompaction(reason: "threshold", willRetry: boolean): Promise<boolean>;
	};
	await expect(auto._runAutoCompaction("threshold", false)).resolves.toBe(false);
	const saved = harness.eventsOfType("compaction_end").at(-1)?.result;
	expect(saved?.compactionEntryId).toBe(sessionManager.getLeafId());
	expect(measured[0]).toBe(raw);
	expect(measured[1]).toContain(`around_entry_id="${resultId}"`);
	expect(measured[1].length).toBeLessThan(200);
	const reopened = SessionManager.open(sessionManager.getSessionFile()!);
	expect(reopened.getEntry(resultId)).toMatchObject({ message: { content: [{ text: raw }] } });
	expect(reopened.buildSessionProjection().messages).toContainEqual(
		expect.objectContaining({
			role: "toolResult",
			toolCallId: toolCall.id,
			content: [{ type: "text", text: measured[1] }],
		}),
	);
});

it("fits a built-in checkpoint even when the latest raw message is too large", async () => {
	const directory = mkdtempSync(join(tmpdir(), "pi-compaction-large-tail-"));
	directories.push(directory);
	const sessionManager = SessionManager.create(directory, directory);
	const retained = "oversized newest message ".repeat(1000);
	const observed: boolean[] = [];
	const harness = await createHarness({
		models,
		settings,
		sessionManager,
		extensionFactories: [
			(pi) => {
				pi.on("session_compaction_count", ({ messages }) => {
					const hasRawTail = messages.some((message) => message.role === "user" && message.content === retained);
					observed.push(hasRawTail);
					return { tokens: hasRawTail ? 6000 : 2500 };
				});
			},
		],
	});
	harnesses.push(harness);
	sessionManager.appendMessage({ role: "user", content: "Original request", timestamp: 1 });
	const retainedId = sessionManager.appendMessage({ role: "user", content: retained, timestamp: 2 });
	harness.session.agent.state.messages = sessionManager.buildSessionProjection().messages;
	harness.setResponses([fauxAssistantMessage("A synthetic checkpoint.")]);

	const result = await harness.session.compact();
	expect(observed).toEqual([true, false]);
	expect(result).toMatchObject({ firstKeptEntryId: result.compactionEntryId, details: { checkpointComplete: false } });
	expect(result.summary).toContain(`[entry ${retainedId}]`);
	const reopened = SessionManager.open(sessionManager.getSessionFile()!);
	expect(reopened.getEntries().filter((entry) => entry.type === "compaction")).toHaveLength(1);
	expect(reopened.getEntry(retainedId)).toMatchObject({ message: { content: retained } });
	expect(reopened.buildSessionProjection().messages).not.toContainEqual(
		expect.objectContaining({ content: retained }),
	);
});

it("uses the estimated built-in successor size when the tokenizer is unavailable", async () => {
	const harness = await createHarness({
		models,
		settings,
		extensionFactories: [
			(pi) => {
				pi.on("session_compaction_count", () => {
					throw new Error("Synthetic tokenizer offline");
				});
			},
		],
	});
	harnesses.push(harness);
	seedHistory(harness);
	harness.setResponses([fauxAssistantMessage("A synthetic checkpoint.")]);

	await expect(harness.session.compact()).resolves.toMatchObject({ summary: "A synthetic checkpoint." });
	expect(harness.eventsOfType("compaction_end").at(-1)).not.toHaveProperty("successorBlocked");
});

it("saves a built-in checkpoint and suppresses automatic retry when pending input cannot fit", async () => {
	const pending = "A synthetic oversized pending request";
	const harness = await createHarness({
		models,
		settings,
		extensionFactories: [
			(pi) => {
				pi.on("session_compaction_count", ({ messages }) => {
					expect(messages.some((message) => message.role === "user" && message.content === pending)).toBe(true);
					return { tokens: 5000 };
				});
			},
		],
	});
	harnesses.push(harness);
	seedHistory(harness);
	harness.setResponses([fauxAssistantMessage("A synthetic checkpoint.")]);
	const auto = harness.session as unknown as {
		_runAutoCompaction(
			reason: "overflow",
			willRetry: boolean,
			streamAttempt: undefined,
			successor: { nextInput: [{ role: "user"; content: string; timestamp: number }] },
		): Promise<boolean>;
	};
	await expect(
		auto._runAutoCompaction("overflow", true, undefined, {
			nextInput: [{ role: "user", content: pending, timestamp: 3 }],
		}),
	).resolves.toBe(false);
	expect(harness.eventsOfType("compaction_end").at(-1)).toMatchObject({
		result: { compactionEntryId: harness.sessionManager.getLeafId() },
		aborted: false,
		willRetry: false,
		successorBlocked: true,
	});
});
