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
