import type { ToolResultMessage } from "@earendil-works/pi-ai";
import type { SessionProjection } from "../session-manager.ts";
import { estimateTokens } from "./compaction.ts";

/** Advance past whole messages. A retained assistant may own tools, but a tool result cannot start the tail. */
export function getShorterCompactionBoundary(
	projection: SessionProjection,
	tokensToRemove: number,
): string | undefined {
	let removed = 0;
	for (const { sourceEntry, messages } of projection.entries) {
		if (sourceEntry.type === "compaction") continue;
		if (
			removed > 0 &&
			removed >= tokensToRemove &&
			messages.some(({ role }) => role === "user" || role === "assistant")
		) {
			return sourceEntry.id;
		}
		for (const message of messages) {
			if (message.role !== "system") removed += estimateTokens(message) + 4;
		}
	}
}

/** Find complete retained tool groups whose results consume more than the retention budget. */
export function getArchivableToolResultIds(projection: SessionProjection, retentionBudget: number): string[] {
	const archivedIds: string[] = [];
	let calls = new Set<string>();
	let results: { id: string; message: ToolResultMessage }[] = [];
	const finishGroup = () => {
		if (calls.size > 0 || results.length === 0) return;
		const sizes = results.map(({ message }) => estimateTokens(message));
		if (sizes.reduce((total, size) => total + size, 0) <= retentionBudget) return;
		for (const [index, { id }] of results.entries()) {
			// The locator itself should save space, even for a very small retention budget.
			if (sizes[index] > 128) archivedIds.push(id);
		}
	};
	for (const { sourceEntry, messages } of projection.entries) {
		for (const message of messages) {
			if (message.role === "system") continue;
			if (message.role === "toolResult") {
				if (
					calls.delete(message.toolCallId) &&
					sourceEntry.type === "message" &&
					sourceEntry.message === message &&
					/^[A-Za-z0-9_-]{1,64}$/.test(sourceEntry.id) &&
					message.content.every((block) => block.type === "text")
				) {
					results.push({ id: sourceEntry.id, message });
				}
				continue;
			}
			finishGroup();
			results = [];
			calls = new Set();
			if (message.role === "assistant" && message.stopReason !== "aborted" && message.stopReason !== "error") {
				for (const block of message.content) {
					if (block.type === "toolCall") calls.add(block.id);
				}
			}
		}
	}
	finishGroup();
	return archivedIds;
}
