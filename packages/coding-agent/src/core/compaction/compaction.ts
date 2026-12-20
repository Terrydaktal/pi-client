/**
 * Context compaction for long sessions.
 *
 * Pure functions for compaction logic. The session manager handles I/O,
 * and after compaction the session is reloaded.
 */

import type { AgentMessage, StreamFn, ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
	contentText,
	getCurrentSystemMessage,
	normalizeContext,
	type RetryCallbacks,
	type RetryPolicy,
	retryAssistantCall,
	uuidv7,
} from "@earendil-works/pi-ai";
import type {
	AssistantMessage,
	AssistantMessageEvent,
	Context,
	Model,
	SimpleStreamOptions,
	SystemMessage,
	TranscriptContext,
	Usage,
} from "@earendil-works/pi-ai/compat";
import { completeSimple, streamSimple } from "@earendil-works/pi-ai/compat";
import { convertToLlm } from "../messages.ts";
import {
	buildSessionProjection,
	type CompactionEntry,
	type ProjectedSessionEntry,
	type SessionEntry,
	type SessionProjection,
	sessionEntryToContextMessages,
} from "../session-manager.ts";
import { sliceHead, sliceTail } from "../tools/truncate.ts";
import { combineUsage } from "../usage-totals.ts";
import {
	computeFileLists,
	createFileOps,
	extractFileOpsFromMessage,
	type FileOperations,
	formatFileOperations,
	SUMMARIZATION_SYSTEM_PROMPT,
	serializeConversation,
} from "./utils.ts";

// ============================================================================
// File Operation Tracking
// ============================================================================

/** Details stored in CompactionEntry.details for file tracking */
export interface CompactionDetails {
	readFiles: string[];
	modifiedFiles: string[];
	/** A local or user-finished checkpoint makes no completion claim. */
	checkpointComplete?: false;
	localCheckpoint?: true;
	forcedCheckpoint?: true;
}

/**
 * Extract file operations from messages and previous compaction entries.
 */
function extractFileOperations(
	messages: AgentMessage[],
	entries: SessionEntry[],
	prevCompactionIndex: number,
): FileOperations {
	const fileOps = createFileOps();

	// Collect from previous compaction's details (if pi-generated)
	if (prevCompactionIndex >= 0) {
		const prevCompaction = entries[prevCompactionIndex] as CompactionEntry;
		if (!prevCompaction.fromHook && prevCompaction.details) {
			// fromHook field kept for session file compatibility
			const details = prevCompaction.details as CompactionDetails;
			if (Array.isArray(details.readFiles)) {
				for (const f of details.readFiles) fileOps.read.add(f);
			}
			if (Array.isArray(details.modifiedFiles)) {
				for (const f of details.modifiedFiles) fileOps.edited.add(f);
			}
		}
	}

	// Extract from tool calls in messages
	for (const msg of messages) {
		extractFileOpsFromMessage(msg, fileOps);
	}

	return fileOps;
}

// ============================================================================
// Message Extraction
// ============================================================================

/**
 * Extract AgentMessage from an entry if it produces one.
 * Returns undefined for entries that don't contribute to LLM context.
 */
function getMessagesFromProjectedEntryForCompaction(entry: ProjectedSessionEntry): AgentMessage[] {
	if (entry.sourceEntry.type === "compaction") return [];
	// System messages are prompt state, not conversation; the compaction entry carries their replay.
	return entry.messages.filter((message) => message.role !== "system");
}

/** Result from compact() - SessionManager adds uuid/parentUuid when saving */
export interface CompactionResult<T = unknown> {
	compactionEntryId?: string;
	/** No older history was available, so no checkpoint was written. */
	noOp?: true;
	summary: string;
	firstKeptEntryId: string;
	tokensBefore: number;
	estimatedTokensAfter?: number;
	/** Usage from the LLM call(s) that generated this summary, if available */
	usage?: Usage;
	/** Extension-specific data (e.g., ArtifactIndex, version markers for structured compaction) */
	details?: T;
}

// ============================================================================
// Types
// ============================================================================

export interface CompactionSettings {
	enabled: boolean;
	reserveTokens: number;
	keepRecentTokens: number;
}

export const DEFAULT_COMPACTION_SETTINGS: CompactionSettings = {
	enabled: true,
	reserveTokens: 16384,
	keepRecentTokens: 20000,
};

// ============================================================================
// Token calculation
// ============================================================================

/**
 * Calculate total context tokens from usage.
 * Uses the native totalTokens field when available, falls back to computing from components.
 */
export function calculateContextTokens(usage: Usage): number {
	return usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
}

/**
 * Get usage from an assistant message if available.
 * Skips aborted, error, and all-zero usage messages as they don't have valid usage data.
 */
function getAssistantUsage(msg: AgentMessage): Usage | undefined {
	if (msg.role === "assistant" && "usage" in msg) {
		const assistantMsg = msg as AssistantMessage;
		if (
			assistantMsg.stopReason !== "aborted" &&
			assistantMsg.stopReason !== "error" &&
			assistantMsg.usage &&
			calculateContextTokens(assistantMsg.usage) > 0
		) {
			return assistantMsg.usage;
		}
	}
	return undefined;
}

/**
 * Find the last valid assistant message usage from session entries.
 */
export function getLastAssistantUsage(entries: SessionEntry[]): Usage | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type === "message") {
			const usage = getAssistantUsage(entry.message);
			if (usage) return usage;
		}
	}
	return undefined;
}

export interface ContextUsageEstimate {
	tokens: number;
	usageTokens: number;
	trailingTokens: number;
	lastUsageIndex: number | null;
}

function getLastAssistantUsageInfo(messages: AgentMessage[]): { usage: Usage; index: number } | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const usage = getAssistantUsage(messages[i]);
		if (usage) return { usage, index: i };
	}
	return undefined;
}

/**
 * Estimate context tokens from messages, using the last assistant usage when available.
 * If there are messages after the last usage, estimate their tokens with estimateTokens.
 */
export function estimateContextTokens(messages: AgentMessage[]): ContextUsageEstimate {
	const usageInfo = getLastAssistantUsageInfo(messages);

	if (!usageInfo) {
		let estimated = 0;
		for (const message of messages) {
			estimated += estimateTokens(message);
		}
		return {
			tokens: estimated,
			usageTokens: 0,
			trailingTokens: estimated,
			lastUsageIndex: null,
		};
	}

	const usageTokens = calculateContextTokens(usageInfo.usage);
	let trailingTokens = 0;
	for (let i = usageInfo.index + 1; i < messages.length; i++) {
		trailingTokens += estimateTokens(messages[i]);
	}

	return {
		tokens: usageTokens + trailingTokens,
		usageTokens,
		trailingTokens,
		lastUsageIndex: usageInfo.index,
	};
}

/** Estimate projected context without trusting usage captured before a later edit or compaction. */
export function estimateProjectedContextTokens(
	projection: SessionProjection,
	branchEntries: SessionEntry[],
): ContextUsageEstimate {
	const estimate = estimateContextTokens(projection.messages);
	if (estimate.lastUsageIndex !== null) {
		let projectedMessageIndex = 0;
		let usageEntryId: string | undefined;
		for (const entry of projection.entries) {
			const nextMessageIndex = projectedMessageIndex + entry.messages.length;
			if (estimate.lastUsageIndex < nextMessageIndex) {
				usageEntryId = entry.sourceEntry.id;
				break;
			}
			projectedMessageIndex = nextMessageIndex;
		}

		const usageEntryIndex = usageEntryId ? branchEntries.findIndex((entry) => entry.id === usageEntryId) : -1;
		let latestInvalidatingEntryIndex = -1;
		for (let i = branchEntries.length - 1; i >= 0; i--) {
			const entry = branchEntries[i];
			if (entry.type === "context_edit" || entry.type === "compaction") {
				latestInvalidatingEntryIndex = i;
				break;
			}
		}
		if (usageEntryIndex > latestInvalidatingEntryIndex) return estimate;
	}

	const currentSystem = getCurrentSystemMessage(projection.messages);
	let tokens = currentSystem ? estimateTokens(currentSystem) : 0;
	for (const message of projection.messages) {
		if (message.role !== "system") tokens += estimateTokens(message);
	}
	return { tokens, usageTokens: 0, trailingTokens: tokens, lastUsageIndex: null };
}

/**
 * Check if compaction should trigger based on context usage.
 */
export function shouldCompact(contextTokens: number, contextWindow: number, settings: CompactionSettings): boolean {
	if (!settings.enabled) return false;
	return contextTokens > contextWindow - settings.reserveTokens;
}

// ============================================================================
// Cut point detection
// ============================================================================

const ESTIMATED_IMAGE_CHARS = 4800;

function estimateTextAndImageContentChars(content: string | Array<{ type: string; text?: string }>): number {
	if (typeof content === "string") {
		return content.length;
	}

	let chars = 0;
	for (const block of content) {
		if (block.type === "text" && block.text) {
			chars += block.text.length;
		} else if (block.type === "image") {
			chars += ESTIMATED_IMAGE_CHARS;
		}
	}
	return chars;
}

/**
 * Estimate token count for a message using chars/4 heuristic.
 * This is conservative (overestimates tokens).
 */
export function estimateTokens(message: AgentMessage): number {
	let chars = 0;

	switch (message.role) {
		case "system": {
			const system = message as SystemMessage;
			chars = estimateTextAndImageContentChars(system.content);
			if (system.sections) {
				for (const section of Object.values(system.sections)) {
					if (section) chars += section.length;
				}
			}
			if (system.toolsAdded) chars += JSON.stringify(system.toolsAdded).length;
			return Math.ceil(chars / 4);
		}
		case "user": {
			chars = estimateTextAndImageContentChars(
				(message as { content: string | Array<{ type: string; text?: string }> }).content,
			);
			return Math.ceil(chars / 4);
		}
		case "assistant": {
			const assistant = message as AssistantMessage;
			for (const block of assistant.content) {
				if (block.type === "text") {
					chars += block.text.length;
				} else if (block.type === "thinking") {
					chars += block.thinking.length;
				} else if (block.type === "toolCall") {
					chars += block.name.length + JSON.stringify(block.arguments).length;
				}
			}
			return Math.ceil(chars / 4);
		}
		case "custom":
		case "toolResult": {
			chars = estimateTextAndImageContentChars(message.content);
			return Math.ceil(chars / 4);
		}
		case "bashExecution": {
			// !! output is excluded from the LLM context (see convertToLlm)
			if (message.excludeFromContext) return 0;
			chars = message.command.length + message.output.length;
			return Math.ceil(chars / 4);
		}
		case "branchSummary":
		case "compactionSummary": {
			chars = message.summary.length;
			return Math.ceil(chars / 4);
		}
	}

	return 0;
}

function isCutPointMessage(message: AgentMessage): boolean {
	switch (message.role) {
		case "user":
		case "assistant":
		case "bashExecution":
		case "custom":
		case "branchSummary":
		case "compactionSummary":
			return true;
		case "toolResult":
			return false;
	}
	return false;
}

function isTurnStartMessage(message: AgentMessage): boolean {
	switch (message.role) {
		case "user":
		case "bashExecution":
		case "custom":
		case "branchSummary":
		case "compactionSummary":
			return true;
		case "assistant":
		case "toolResult":
			return false;
	}
	return false;
}

function isTurnStartEntry(entry: SessionEntry): boolean {
	if (entry.type === "compaction") {
		return false;
	}
	return sessionEntryToContextMessages(entry).some(isTurnStartMessage);
}

/**
 * Find valid cut points: indices of context-visible user-like or assistant messages.
 * Never cut at tool results (they must follow their tool call).
 * When we cut at an assistant message with tool calls, its tool results follow it
 * and will be kept.
 */
function findValidCutPoints(entries: SessionEntry[], startIndex: number, endIndex: number): number[] {
	const cutPoints: number[] = [];
	for (let i = startIndex; i < endIndex; i++) {
		const entry = entries[i];
		if (entry.type === "compaction") {
			continue;
		}
		if (sessionEntryToContextMessages(entry).some(isCutPointMessage)) {
			cutPoints.push(i);
		}
	}
	return cutPoints;
}

/**
 * Find the context-visible user-role message that starts the turn containing the given entry index.
 * Returns -1 if no turn start found before the index.
 */
export function findTurnStartIndex(entries: SessionEntry[], entryIndex: number, startIndex: number): number {
	for (let i = entryIndex; i >= startIndex; i--) {
		if (isTurnStartEntry(entries[i])) {
			return i;
		}
	}
	return -1;
}

export interface CutPointResult {
	/** Index of first entry to keep */
	firstKeptEntryIndex: number;
	/** Index of user message that starts the turn being split, or -1 if not splitting */
	turnStartIndex: number;
	/** Whether this cut splits a turn (cut point is not a user message) */
	isSplitTurn: boolean;
}

/**
 * Find the cut point in session entries that keeps approximately `keepRecentTokens`.
 *
 * Algorithm: Walk backwards from newest, accumulating estimated message sizes.
 * Stop when we've accumulated >= keepRecentTokens. Cut at that point.
 *
 * Can cut at user OR assistant messages (never tool results). When cutting at an
 * assistant message with tool calls, its tool results come after and will be kept.
 *
 * Returns CutPointResult with:
 * - firstKeptEntryIndex: the entry index to start keeping from
 * - turnStartIndex: if cutting mid-turn, the user message that started that turn
 * - isSplitTurn: whether we're cutting in the middle of a turn
 *
 * Only considers entries between `startIndex` and `endIndex` (exclusive).
 */
export function findCutPoint(
	entries: SessionEntry[],
	startIndex: number,
	endIndex: number,
	keepRecentTokens: number,
): CutPointResult {
	const cutPoints = findValidCutPoints(entries, startIndex, endIndex);

	if (cutPoints.length === 0) {
		return { firstKeptEntryIndex: startIndex, turnStartIndex: -1, isSplitTurn: false };
	}

	// Walk backwards from newest, accumulating estimated message sizes
	let accumulatedTokens = 0;
	let cutIndex = cutPoints[0]; // Default: keep from first message (not header)

	for (let i = endIndex - 1; i >= startIndex; i--) {
		const entry = entries[i];
		const messageTokens = sessionEntryToContextMessages(entry).reduce(
			(sum, message) => sum + estimateTokens(message),
			0,
		);
		if (messageTokens === 0) continue;
		accumulatedTokens += messageTokens;

		// Check if we've exceeded the budget
		if (accumulatedTokens >= keepRecentTokens) {
			// Prefer the closest valid cut point at or after this entry. If trailing
			// tool results exceed the budget by themselves, keep their preceding
			// assistant tool call instead of falling back to the first message.
			cutIndex = cutPoints.find((candidate) => candidate >= i) ?? cutPoints[cutPoints.length - 1];
			break;
		}
	}

	// Scan backwards from cutIndex to include adjacent metadata entries that do not affect context.
	while (cutIndex > startIndex) {
		const prevEntry = entries[cutIndex - 1];
		// Stop at compaction boundaries or context-visible entries.
		if (prevEntry.type === "compaction" || sessionEntryToContextMessages(prevEntry).length > 0) {
			break;
		}
		cutIndex--;
	}

	// Determine if this is a split turn
	const cutEntry = entries[cutIndex];
	const startsTurn = isTurnStartEntry(cutEntry);
	const turnStartIndex = startsTurn ? -1 : findTurnStartIndex(entries, cutIndex, startIndex);

	return {
		firstKeptEntryIndex: cutIndex,
		turnStartIndex,
		isSplitTurn: !startsTurn && turnStartIndex !== -1,
	};
}

// ============================================================================
// Summarization
// ============================================================================

const SUMMARIZATION_PROMPT = `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work.

Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

const UPDATE_SUMMARIZATION_INSTRUCTIONS = `Update the existing structured summary with new information. RULES:
- PRESERVE all existing information from the previous summary
- ADD new progress, decisions, and context from the new messages
- UPDATE the Progress section: move items from "In Progress" to "Done" when completed
- UPDATE "Next Steps" based on what was accomplished
- PRESERVE exact file paths, function names, and error messages
- If something is no longer relevant, you may remove it

Use this EXACT format:

## Goal
[Preserve existing goals, add new ones if the task expanded]

## Constraints & Preferences
- [Preserve existing, add new ones discovered]

## Progress
### Done
- [x] [Include previously done items AND newly completed items]

### In Progress
- [ ] [Current work - update based on progress]

### Blocked
- [Current blockers - remove if resolved]

## Key Decisions
- **[Decision]**: [Brief rationale] (preserve all previous, add new)

## Next Steps
1. [Update based on current state]

## Critical Context
- [Preserve important context, add new if needed]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

const UPDATE_SUMMARIZATION_PROMPT = `The messages above are NEW conversation messages to incorporate into the existing summary provided in <previous-summary> tags.

${UPDATE_SUMMARIZATION_INSTRUCTIONS}`;

/**
 * Returns an error message when a summarization response cannot safely be persisted.
 * A length stop contains partial text and must not become a session checkpoint.
 */
export function getSummarizationFailure(response: AssistantMessage, label: string): string | undefined {
	if (response.stopReason === "error") {
		return `${label} failed: ${response.errorMessage || "Unknown error"}`;
	}
	if (response.stopReason === "length") {
		return `${label} failed: generation hit the token cap and the summary is incomplete`;
	}
	if (response.stopReason === "aborted") {
		return `${label} was aborted`;
	}
	return undefined;
}

function createSummarizationOptions(
	model: Model<any>,
	apiKey: string | undefined,
	headers: Record<string, string> | undefined,
	env: Record<string, string> | undefined,
	signal: AbortSignal | undefined,
	thinkingLevel: ThinkingLevel | undefined,
	sessionId: string | undefined,
): SimpleStreamOptions {
	const options: SimpleStreamOptions = { signal, apiKey, headers, env, sessionId };
	if (model.reasoning && thinkingLevel && thinkingLevel !== "off") {
		options.reasoning = thinkingLevel;
	}
	return options;
}

const stockCompactionAttempts = Symbol.for("coherence.pi.stock-compaction.attempts");

interface CheckpointContinuation {
	context: Context;
	preparePayload(payload: unknown, options: SimpleStreamOptions): Promise<unknown>;
	cacheMiss(event: AssistantMessageEvent): boolean;
}

interface CheckpointAttempt {
	continuation?: CheckpointContinuation;
	partial?: boolean;
}

interface StockCompactionProgress {
	begin(model: Model<any>, continuation?: CheckpointContinuation): void;
	setFinishHandler?(finish?: () => void): void;
	payload(payload: unknown): unknown;
	observeEvent(event: AssistantMessageEvent): void;
	response(message: AssistantMessage): void;
	finish(): void;
}

export function getStockCompactionProgress(signal?: AbortSignal): StockCompactionProgress | undefined {
	if (!signal) return undefined;
	const attempts = (
		globalThis as typeof globalThis & {
			[stockCompactionAttempts]?: WeakMap<AbortSignal, StockCompactionProgress>;
		}
	)[stockCompactionAttempts];
	return attempts?.get(signal);
}

/**
 * Standalone summaries use the configured retry policy. A conversation continuation
 * gets one attempt, then the caller can fall back to the standalone prompt.
 */
export async function completeSummarization(
	model: Model<any>,
	context: TranscriptContext,
	options: SimpleStreamOptions,
	streamFn?: StreamFn,
	retry?: RetryPolicy,
	callbacks?: RetryCallbacks,
	attempt?: CheckpointAttempt,
): Promise<AssistantMessage> {
	const continuation = attempt?.continuation;
	// Only a continuation uses the conversation's cache and original tool schemas.
	const requestOptions: SimpleStreamOptions = {
		...options,
		cacheRetention: continuation ? "short" : "none",
		...(continuation ? { toolChoice: "none" as const } : {}),
		sessionId: options.sessionId ?? uuidv7(),
	};
	// The signal is shared only with this stock compaction attempt. Branch summaries and ordinary
	// requests use their usual stream unchanged.
	const progress = getStockCompactionProgress(requestOptions.signal);
	const produce = async () => {
		if (!progress && !continuation)
			return streamFn
				? (await streamFn(model, context, requestOptions)).result()
				: completeSimple(model, context, requestOptions);
		progress?.begin(model, continuation);
		// A cache miss or Alt+C stops just this stream. Esc cancels the entire transaction.
		const child = new AbortController();
		const signal = options.signal ? AbortSignal.any([options.signal, child.signal]) : child.signal;
		const trackedOptions: SimpleStreamOptions = {
			...requestOptions,
			signal,
			onPayload: async (payload, currentModel) => {
				const replacement = await requestOptions.onPayload?.(payload, currentModel);
				const prepared = continuation
					? await continuation.preparePayload(replacement ?? payload, trackedOptions)
					: replacement;
				return progress?.payload(prepared ?? payload) ?? prepared;
			},
		};
		const stream = await (streamFn ?? streamSimple)(model, context, trackedOptions);
		let visible = "";
		let partial: AssistantMessage | undefined;
		let saved: AssistantMessage | undefined;
		let toolCall = false;
		function finish() {
			if (!partial || toolCall || signal.aborted) return;
			saved = { ...partial, content: [{ type: "text", text: visible }], stopReason: "stop" };
			child.abort();
		}
		try {
			if (stream[Symbol.asyncIterator]) {
				for await (const event of stream) {
					if (signal.aborted) break;
					if (continuation?.cacheMiss(event)) {
						child.abort();
						break;
					}
					if (attempt && progress?.setFinishHandler) {
						if (event.type === "toolcall_start" || event.type === "done" || event.type === "error") {
							toolCall ||= event.type === "toolcall_start";
							progress.setFinishHandler();
						} else if (event.type === "text_delta" && !toolCall) {
							visible += event.delta;
							if (partial) partial = event.partial;
							else if (/\S/.test(event.delta)) {
								partial = event.partial;
								progress.setFinishHandler(finish);
							}
						}
					}
					progress?.observeEvent(event);
				}
			}
			const result = await stream.result();
			if (!child.signal.aborted) {
				options.signal?.throwIfAborted();
				progress?.response(result);
				return result;
			}
		} catch (error) {
			if (!child.signal.aborted) throw error;
		} finally {
			progress?.setFinishHandler?.();
		}
		options.signal?.throwIfAborted();
		if (!saved || !attempt) throw new Error("Conversation prefix unavailable for compaction");
		attempt.partial = true;
		progress?.response(saved);
		return saved;
	};
	// Retry a failed continuation with the smaller standalone prompt, never another full replay.
	if (continuation) return produce();
	return retryAssistantCall(produce, retry, requestOptions.signal, callbacks);
}

/**
 * Generate a summary of the conversation using the LLM.
 * If previousSummary is provided, uses the update prompt to merge.
 */
export async function generateSummary(
	currentMessages: AgentMessage[],
	model: Model<any>,
	// Unused. Kept for existing callers; summaries use the model's output limit (#9512).
	_reserveTokens: number | undefined,
	apiKey: string | undefined,
	headers?: Record<string, string>,
	signal?: AbortSignal,
	customInstructions?: string,
	previousSummary?: string,
	thinkingLevel?: ThinkingLevel,
	streamFn?: StreamFn,
	env?: Record<string, string>,
	retry?: RetryPolicy,
	callbacks?: RetryCallbacks,
	sessionId?: string,
): Promise<string> {
	return (
		await generateSummaryWithUsage(
			currentMessages,
			model,
			_reserveTokens,
			apiKey,
			headers,
			signal,
			customInstructions,
			previousSummary,
			thinkingLevel,
			streamFn,
			env,
			retry,
			callbacks,
			sessionId,
		)
	).text;
}

/** Build the provider context for a standalone summary request. */
function buildSummarizationContext(promptText: string): TranscriptContext {
	return normalizeContext({
		systemPrompt: SUMMARIZATION_SYSTEM_PROMPT,
		messages: [
			{
				role: "user",
				content: [{ type: "text", text: promptText }],
				timestamp: Date.now(),
			},
		],
	});
}

/** Generate or update a conversation summary and return its provider usage. */
export async function generateSummaryWithUsage(
	currentMessages: AgentMessage[],
	model: Model<any>,
	// Unused. Kept for existing callers; summaries use the model's output limit (#9512).
	_reserveTokens: number | undefined,
	apiKey: string | undefined,
	headers?: Record<string, string>,
	signal?: AbortSignal,
	customInstructions?: string,
	previousSummary?: string,
	thinkingLevel?: ThinkingLevel,
	streamFn?: StreamFn,
	env?: Record<string, string>,
	retry?: RetryPolicy,
	callbacks?: RetryCallbacks,
	sessionId?: string,
): Promise<{ text: string; usage: Usage }> {
	// Use update prompt if we have a previous summary, otherwise initial prompt
	let basePrompt = previousSummary ? UPDATE_SUMMARIZATION_PROMPT : SUMMARIZATION_PROMPT;
	if (customInstructions) {
		basePrompt = `${basePrompt}\n\nAdditional focus: ${customInstructions}`;
	}

	// Serialize conversation to text so model doesn't try to continue it
	// Convert to LLM messages first (handles custom types like bashExecution, custom, etc.)
	const llmMessages = convertToLlm(currentMessages);
	const conversationText = serializeConversation(llmMessages);

	// Build the prompt with conversation wrapped in tags
	let promptText = `<conversation>\n${conversationText}\n</conversation>\n\n`;
	if (previousSummary) {
		promptText += `<previous-summary>\n${previousSummary}\n</previous-summary>\n\n`;
	}
	promptText += basePrompt;

	const completionOptions = createSummarizationOptions(model, apiKey, headers, env, signal, thinkingLevel, sessionId);

	const response = await completeSummarization(
		model,
		buildSummarizationContext(promptText),
		completionOptions,
		streamFn,
		retry,
		callbacks,
	);

	const failure = getSummarizationFailure(response, "Summarization");
	if (failure) {
		throw new Error(failure);
	}
	if (response.content.some((block) => block.type === "toolCall")) {
		throw new Error("Summarization attempted to call a tool");
	}

	const textContent = contentText(response.content);
	if (!textContent.trim()) throw new Error("Summarization returned an empty checkpoint");

	return { text: textContent, usage: response.usage };
}

// ============================================================================
// Compaction Preparation (for extensions)
// ============================================================================

export interface CompactionPreparation {
	/** UUID of first entry to keep */
	firstKeptEntryId: string;
	/** Messages that will be summarized and discarded */
	messagesToSummarize: AgentMessage[];
	/** Messages that will be turned into turn prefix summary (if splitting) */
	turnPrefixMessages: AgentMessage[];
	/** Whether this is a split turn (cut point in middle of turn) */
	isSplitTurn: boolean;
	tokensBefore: number;
	/** Summary from previous compaction, for iterative update */
	previousSummary?: string;
	/** File operations extracted from messagesToSummarize */
	fileOps: FileOperations;
	/** Compaction settions from settings.jsonl	*/
	settings: CompactionSettings;
	/** Use a bounded local checkpoint without calling the provider. */
	localOnly?: boolean;
	/** Recover a failed provider summary with a bounded local checkpoint. */
	allowLocalFallback?: boolean;
	/** Lazily obtain the provider-facing conversation, without queued input. */
	getContinuationContext?: () => Promise<TranscriptContext>;
	/** Optional managed checkpoint contract. Invoked inside the compaction transaction. */
	checkpoint?: (
		sourceIds: readonly string[],
		retainedEntryIds: readonly string[],
		model: Model<any>,
	) => {
		instruction: string;
		validate: (summary: string) => string;
		continuation?: (context: TranscriptContext) => CheckpointContinuation | undefined;
		repair?: (
			summary: string,
			error: unknown,
			latestTaskState: string,
		) => { instruction: string; apply: (text: string) => string } | undefined;
		continuity?: unknown;
	};
}

function isProjectedTurnStart(entry: ProjectedSessionEntry): boolean {
	if (entry.sourceEntry.type === "compaction") return false;
	return entry.messages.some(isTurnStartMessage);
}

function findProjectedTurnStartIndex(entries: ProjectedSessionEntry[], entryIndex: number, startIndex: number): number {
	for (let i = entryIndex; i >= startIndex; i--) {
		if (isProjectedTurnStart(entries[i])) return i;
	}
	return -1;
}

function findProjectedCutPoint(
	entries: ProjectedSessionEntry[],
	startIndex: number,
	endIndex: number,
	keepRecentTokens: number,
): CutPointResult {
	const cutPoints: number[] = [];
	for (let i = startIndex; i < endIndex; i++) {
		const entry = entries[i];
		if (entry.sourceEntry.type !== "compaction" && entry.messages.some(isCutPointMessage)) cutPoints.push(i);
	}
	if (cutPoints.length === 0) {
		return { firstKeptEntryIndex: startIndex, turnStartIndex: -1, isSplitTurn: false };
	}

	let accumulatedTokens = 0;
	let exceededBudget = false;
	let cutIndex = cutPoints[0];
	for (let i = endIndex - 1; i >= startIndex; i--) {
		const messageTokens = entries[i].messages.reduce((sum, message) => sum + estimateTokens(message), 0);
		if (messageTokens === 0) continue;
		accumulatedTokens += messageTokens;
		if (accumulatedTokens >= keepRecentTokens) {
			exceededBudget = true;
			cutIndex = cutPoints.find((candidate) => candidate >= i) ?? cutPoints[cutPoints.length - 1];
			break;
		}
	}

	// A recovery attempt and its omission edits are context-invisible after the last
	// visible input. Advance only for a closed suffix containing an omitted assistant
	// attempt; arbitrary metadata must not move the cut past unsent input.
	const suffix = entries.slice(cutIndex + 1, endIndex);
	const isIntrinsicallyVisible = (entry: ProjectedSessionEntry): boolean =>
		entry.sourceEntry.type !== "context_edit" && sessionEntryToContextMessages(entry.sourceEntry).length > 0;
	const isOmitted = (entry: ProjectedSessionEntry): boolean =>
		isIntrinsicallyVisible(entry) && entry.messages.length === 0;
	const omittedSuffixIds = new Set(suffix.filter(isOmitted).map((entry) => entry.sourceEntry.id));
	const hasExternalReplacement = suffix.some(
		(entry) =>
			entry.sourceEntry.type === "context_edit" &&
			entry.sourceEntry.replacement !== null &&
			!omittedSuffixIds.has(entry.sourceEntry.targetId),
	);
	const isRecoveryOmissionSuffix =
		exceededBudget &&
		!hasExternalReplacement &&
		suffix.some(
			(entry) =>
				entry.sourceEntry.type === "message" && entry.sourceEntry.message.role === "assistant" && isOmitted(entry),
		) &&
		suffix.every(
			(entry) => entry.sourceEntry.type !== "compaction" && (!isIntrinsicallyVisible(entry) || isOmitted(entry)),
		);
	if (isRecoveryOmissionSuffix) cutIndex++;

	while (cutIndex > startIndex) {
		const previous = entries[cutIndex - 1];
		if (previous.sourceEntry.type === "compaction" || previous.messages.length > 0) break;
		cutIndex--;
	}
	const startsTurn = isProjectedTurnStart(entries[cutIndex]);
	const turnStartIndex = startsTurn ? -1 : findProjectedTurnStartIndex(entries, cutIndex, startIndex);
	return {
		firstKeptEntryIndex: cutIndex,
		turnStartIndex,
		isSplitTurn: !startsTurn && turnStartIndex !== -1,
	};
}

const compactionSources = new WeakMap<
	CompactionPreparation,
	{
		pathEntries: SessionEntry[];
		prevCompactionIndex: number;
		entries: SessionEntry[];
		history: ProjectedSessionEntry[];
		prefix: ProjectedSessionEntry[];
		retained: ProjectedSessionEntry[];
	}
>();
const contextPolicyEntries = new Set([
	"qwen-context-selection-v1",
	"qwen-radiance-thinking-purge-v1",
	"qwen-context-deleted-block-v1",
	"qwen-context-restored-block-v1",
]);

export function containsContextPolicyEntries(entries: SessionEntry[]): boolean {
	return entries.some((entry) => entry.type === "custom" && contextPolicyEntries.has(entry.customType));
}

const contextPolicyProjections = Symbol.for("coherence.pi.stock-compaction.context");
type ContextProjectionFactory = (
	entries: SessionEntry[],
) => ((entry: SessionEntry) => SessionEntry | undefined) | undefined;

export function prepareCompaction(
	pathEntries: SessionEntry[],
	settings: CompactionSettings,
): CompactionPreparation | undefined {
	if (pathEntries.length > 0 && pathEntries[pathEntries.length - 1].type === "compaction") {
		return undefined;
	}

	const projection = buildSessionProjection(pathEntries);
	const projectedEntries = projection.entries;
	const sourceEntries = projectedEntries.map((entry) => entry.sourceEntry);
	// The newest compaction is projected first. Older compaction entries can still
	// occur in its retained raw range, but their projected contribution is empty.
	const prevCompactionIndex = projectedEntries.findIndex(
		(entry) => entry.sourceEntry.type === "compaction" && entry.messages.length > 0,
	);

	let previousSummary: string | undefined;
	let boundaryStart = 0;
	if (prevCompactionIndex >= 0) {
		previousSummary = (projectedEntries[prevCompactionIndex].sourceEntry as CompactionEntry).summary;
		// The canonical projection has already selected the previous compaction's retained tail.
		boundaryStart = prevCompactionIndex + 1;
	}
	const boundaryEnd = projectedEntries.length;
	const tokensBefore = estimateProjectedContextTokens(projection, pathEntries).tokens;
	const cutPoint = findProjectedCutPoint(projectedEntries, boundaryStart, boundaryEnd, settings.keepRecentTokens);

	const firstKeptEntry = projectedEntries[cutPoint.firstKeptEntryIndex]?.sourceEntry;
	if (!firstKeptEntry?.id) return undefined;
	const firstKeptEntryId = firstKeptEntry.id;
	const historyEnd = cutPoint.isSplitTurn ? cutPoint.turnStartIndex : cutPoint.firstKeptEntryIndex;

	const messagesToSummarize = projectedEntries
		.slice(boundaryStart, historyEnd)
		.flatMap(getMessagesFromProjectedEntryForCompaction);
	const turnPrefixMessages = cutPoint.isSplitTurn
		? projectedEntries
				.slice(cutPoint.turnStartIndex, cutPoint.firstKeptEntryIndex)
				.flatMap(getMessagesFromProjectedEntryForCompaction)
		: [];

	if (messagesToSummarize.length === 0 && turnPrefixMessages.length === 0) return undefined;

	// Extract file operations from edited model-visible messages and the previous compaction.
	const fileOps = extractFileOperations(messagesToSummarize, sourceEntries, prevCompactionIndex);

	// Also extract file ops from turn prefix if splitting
	if (cutPoint.isSplitTurn) {
		for (const msg of turnPrefixMessages) {
			extractFileOpsFromMessage(msg, fileOps);
		}
	}

	const preparation = {
		firstKeptEntryId,
		messagesToSummarize,
		turnPrefixMessages,
		isSplitTurn: cutPoint.isSplitTurn,
		tokensBefore,
		previousSummary,
		fileOps,
		settings,
	};
	compactionSources.set(preparation, {
		pathEntries,
		prevCompactionIndex,
		entries: sourceEntries,
		history: projectedEntries.slice(boundaryStart, historyEnd),
		prefix: cutPoint.isSplitTurn ? projectedEntries.slice(cutPoint.turnStartIndex, cutPoint.firstKeptEntryIndex) : [],
		retained: projectedEntries.slice(cutPoint.firstKeptEntryIndex),
	});
	return preparation;
}

// ============================================================================
// Main compaction function
// ============================================================================

const TURN_PREFIX_SUMMARIZATION_PROMPT = `The messages above are earlier context from an ongoing conversation. Later messages are stored separately and do not need to be reconstructed.

Create a concise checkpoint of the user's request and the progress shown above. This checkpoint will be placed before the later messages so the conversation can continue with the necessary context.

## Original Request
[What did the user ask for?]

## Progress So Far
- [Key decisions and work completed in these messages]

## Context Needed to Continue
- [Information from these messages needed to understand the later work]

Only summarize information explicitly present above. Do not infer or recreate later messages.`;

function getCheckpointText(response: AssistantMessage, label: string): string {
	if (response.stopReason !== "stop") {
		throw new Error(getSummarizationFailure(response, label) ?? `${label} stopped with ${response.stopReason}`);
	}
	if (response.content.some((block) => block.type === "toolCall")) {
		throw new Error(`${label} attempted to call a tool`);
	}
	return contentText(response.content);
}

function getLatestCheckpointTaskState(messages: AgentMessage[]): string {
	const latest = new Map<"user" | "assistant", string>();
	for (let i = messages.length - 1; i >= 0 && latest.size < 2; i--) {
		const message = messages[i];
		if ((message.role !== "user" && message.role !== "assistant") || latest.has(message.role)) continue;
		const text = contentText(message.content).trim();
		if (text) {
			const excerpt =
				text.length <= 1200 ? text : `${sliceHead(text, 600)}\n[Middle omitted]\n${sliceTail(text, 600)}`;
			const role = message.role === "user" ? "User" : "Assistant";
			latest.set(message.role, `[${role}] ${excerpt}`);
		}
	}
	return [...latest.values()].reverse().join("\n\n");
}

function makeLocalCheckpoint(
	messages: AgentMessage[],
	sourceIds: ReadonlyMap<AgentMessage, string>,
	previousSummary?: string,
): string {
	const sections = [
		"## Local checkpoint",
		"Earlier conversation remains in the session history. Use the retained messages and source records to confirm the current state.",
	];
	const quote = (text: string) =>
		text
			.replaceAll("<", "&lt;")
			.split(/\r?\n/)
			.map((line) => `> ${line}`)
			.join("\n");
	const prior = previousSummary?.trim();
	if (prior) {
		const limit = 1800;
		const boundary = prior.lastIndexOf("\n\n", limit);
		const excerpt = prior.length <= limit ? prior : sliceHead(prior, boundary > 0 ? boundary : limit);
		sections.push(
			`Previous checkpoint\n${quote(excerpt)}${excerpt.length < prior.length ? "\n[Excerpt shortened]" : ""}`,
		);
	}

	const latest = new Map<string, string>();
	for (let index = messages.length - 1; index >= 0 && latest.size < 3; index--) {
		const message = messages[index];
		const { role } = message;
		if ((role !== "user" && role !== "assistant" && role !== "toolResult") || latest.has(role)) continue;
		const text = contentText(message.content).trim();
		if (!text) continue;
		const label = role === "user" ? "User" : role === "assistant" ? "Assistant" : "Tool result";
		const entryId = sourceIds.get(message);
		const excerpt =
			text.length <= 800 ? text : `${sliceHead(text, 400)}\n[Excerpt shortened]\n${sliceTail(text, 400)}`;
		latest.set(role, `${label} excerpt${entryId ? ` [entry ${entryId}]` : ""}\n${quote(excerpt)}`);
	}
	sections.push(...Array.from(latest.values()).reverse());
	return sections.join("\n\n");
}

/**
 * Generate summaries for compaction using prepared data.
 * Returns CompactionResult - SessionManager adds uuid/parentUuid when saving.
 *
 * @param preparation - Pre-calculated preparation from prepareCompaction()
 * @param customInstructions - Optional custom focus for the summary
 * @param sessionId - Optional routing session ID forwarded without enabling prompt caching
 */
export async function compact(
	preparation: CompactionPreparation,
	model: Model<any> | undefined,
	apiKey: string | undefined,
	headers?: Record<string, string>,
	customInstructions?: string,
	signal?: AbortSignal,
	thinkingLevel?: ThinkingLevel,
	streamFn?: StreamFn,
	env?: Record<string, string>,
	retry?: RetryPolicy,
	callbacks?: RetryCallbacks,
	sessionId?: string,
): Promise<CompactionResult> {
	const source = compactionSources.get(preparation);
	const allowLocalFallback = !model || preparation.localOnly || preparation.allowLocalFallback;
	const trackSources = Boolean(preparation.checkpoint || allowLocalFallback);
	const projectedSources = new Map<AgentMessage, string>();
	const track = (entryId: string, messages: AgentMessage[]): AgentMessage[] => {
		if (trackSources) for (const message of messages) projectedSources.set(message, entryId);
		return messages;
	};
	let projectEntry: ReturnType<ContextProjectionFactory>;
	const projectMessages = (entry: ProjectedSessionEntry): AgentMessage[] => {
		const messages = getMessagesFromProjectedEntryForCompaction(entry);
		if (!projectEntry || !messages.length) return messages;
		const source = entry.sourceEntry;
		const effective =
			source.type === "message" ? { ...source, message: messages[0] as typeof source.message } : source;
		const projected = projectEntry(effective);
		if (!projected) return [];
		return projected === effective ? messages : sessionEntryToContextMessages(projected);
	};
	if (source && containsContextPolicyEntries(source.pathEntries)) {
		const projections = (
			globalThis as typeof globalThis & {
				[contextPolicyProjections]?: WeakMap<CompactionPreparation, ContextProjectionFactory>;
			}
		)[contextPolicyProjections];
		const factory = projections?.get(preparation);
		if (!factory) throw new Error("Compaction requires the session context policy before sending a summary");
		// Run inside stock compaction so policy errors cannot be swallowed by an extension hook.
		projectEntry = factory(source.pathEntries);
		if (projectEntry) {
			const projectAndTrack = (entry: ProjectedSessionEntry) => track(entry.sourceEntry.id, projectMessages(entry));
			const messagesToSummarize = source.history.flatMap(projectAndTrack);
			const turnPrefixMessages = source.prefix.flatMap(projectAndTrack);
			if (!allowLocalFallback && !messagesToSummarize.length && !turnPrefixMessages.length) {
				throw new Error("Nothing to summarize after applying the session context policy");
			}
			const fileOps = extractFileOperations(messagesToSummarize, source.entries, source.prevCompactionIndex);
			for (const message of turnPrefixMessages) extractFileOpsFromMessage(message, fileOps);
			const previous = source.entries[source.prevCompactionIndex];
			const projectedPrevious = previous?.type === "compaction" ? projectEntry(previous) : undefined;
			const previousSummary =
				previous?.type === "compaction"
					? projectedPrevious?.type === "compaction"
						? projectedPrevious.summary
						: undefined
					: preparation.previousSummary;
			preparation = { ...preparation, messagesToSummarize, turnPrefixMessages, previousSummary, fileOps };
		}
	}
	if (source && trackSources && !projectedSources.size) {
		for (const entry of [...source.history, ...source.prefix]) {
			track(entry.sourceEntry.id, getMessagesFromProjectedEntryForCompaction(entry));
		}
	}
	const {
		firstKeptEntryId,
		messagesToSummarize,
		turnPrefixMessages,
		isSplitTurn,
		tokensBefore,
		previousSummary,
		fileOps,
	} = preparation;

	const inputMessages = [...messagesToSummarize, ...turnPrefixMessages];
	const keptIndex = source?.entries.findIndex((entry) => entry.id === firstKeptEntryId) ?? -1;
	const keptIds = keptIndex >= 0 ? source!.entries.slice(keptIndex).map(({ id }) => id) : [firstKeptEntryId];
	let continuity: unknown;
	let summary: string | undefined;
	let summaryUsage: Usage | undefined;
	let forcedCheckpoint = false;

	async function generate(model: Model<any>): Promise<void> {
		const checkpoint = preparation.checkpoint?.([...new Set(projectedSources.values())], keptIds, model);
		if (checkpoint) {
			continuity = checkpoint.continuity;
			const options = createSummarizationOptions(model, apiKey, headers, env, signal, thinkingLevel, sessionId);
			const attempt: CheckpointAttempt = {};
			// Keep the prefix intact. Only serialize the older turns if reuse is unavailable.
			try {
				if (checkpoint.continuation && preparation.getContinuationContext) {
					attempt.continuation = checkpoint.continuation(await preparation.getContinuationContext());
					signal?.throwIfAborted();
				}
				if (attempt.continuation) {
					const response = await completeSummarization(
						model,
						normalizeContext(attempt.continuation.context),
						options,
						streamFn,
						undefined,
						undefined,
						attempt,
					);
					signal?.throwIfAborted();
					const text = checkpoint.validate(getCheckpointText(response, "Checkpoint continuation"));
					if (text.trim()) {
						summary = text;
						summaryUsage = response.usage;
						forcedCheckpoint = !!attempt.partial;
						return;
					}
				}
			} catch (error) {
				signal?.throwIfAborted();
				if (attempt.partial) throw error;
			}
			if (attempt.partial) throw new Error("No usable checkpoint text yet");
			attempt.continuation = undefined;
			const history = inputMessages
				.map((message) => serializeConversation(convertToLlm([message]), projectedSources.get(message)))
				.filter(Boolean)
				.join("\n\n");
			const prompt = `${checkpoint.instruction}\n\n${JSON.stringify({ previousSummary, conversation: history })}`;
			const response = await completeSummarization(
				model,
				buildSummarizationContext(prompt),
				options,
				streamFn,
				retry,
				callbacks,
				attempt,
			);
			signal?.throwIfAborted();
			summaryUsage = response.usage;
			forcedCheckpoint = !!attempt.partial;
			const draft = getCheckpointText(response, "Checkpoint generation");
			try {
				summary = checkpoint.validate(draft);
			} catch (error) {
				if (!checkpoint.repair || forcedCheckpoint) throw error;
				const retained = source?.retained.flatMap((entry) => {
					const original = entry.sourceEntry;
					return original.type === "message" &&
						(original.message.role === "user" || original.message.role === "assistant")
						? projectMessages(entry)
						: [];
				});
				const repair = checkpoint.repair(
					draft,
					error,
					getLatestCheckpointTaskState(inputMessages.concat(retained ?? [])),
				);
				if (!repair) throw error;
				signal?.throwIfAborted();
				const repaired = await completeSummarization(
					model,
					buildSummarizationContext(repair.instruction),
					{ ...options, maxTokens: Math.min(model.maxTokens, 384), reasoning: undefined, toolChoice: "none" },
					streamFn,
				);
				signal?.throwIfAborted();
				summary = checkpoint.validate(repair.apply(getCheckpointText(repaired, "Checkpoint repair")));
				summaryUsage = combineUsage(response.usage, repaired.usage);
			}
		} else if (isSplitTurn && turnPrefixMessages.length > 0) {
			let historyText = previousSummary ?? "No prior history.";
			let historyUsage: Usage | undefined;
			if (messagesToSummarize.length > 0) {
				const historyResult = await generateSummaryWithUsage(
					messagesToSummarize,
					model,
					undefined,
					apiKey,
					headers,
					signal,
					customInstructions,
					previousSummary,
					thinkingLevel,
					streamFn,
					env,
					retry,
					callbacks,
					sessionId,
				);
				historyText = historyResult.text;
				historyUsage = historyResult.usage;
				summaryUsage = historyUsage;
			}
			const turnPrefixResult = await generateTurnPrefixSummary(
				turnPrefixMessages,
				model,
				apiKey,
				headers,
				env,
				signal,
				thinkingLevel,
				streamFn,
				retry,
				callbacks,
				sessionId,
				customInstructions,
			);
			// Merge into single summary
			summary = `${historyText}\n\n---\n\n**Turn Context (split turn):**\n\n${turnPrefixResult.text}`;
			summaryUsage = historyUsage ? combineUsage(historyUsage, turnPrefixResult.usage) : turnPrefixResult.usage;
		} else {
			// Just generate history summary
			const result = await generateSummaryWithUsage(
				messagesToSummarize,
				model,
				undefined,
				apiKey,
				headers,
				signal,
				customInstructions,
				previousSummary,
				thinkingLevel,
				streamFn,
				env,
				retry,
				callbacks,
				sessionId,
			);
			summary = result.text;
			summaryUsage = result.usage;
		}
	}

	signal?.throwIfAborted();
	if (model && !preparation.localOnly && (!allowLocalFallback || inputMessages.length > 0)) {
		try {
			await generate(model);
		} catch (error) {
			signal?.throwIfAborted();
			if (!allowLocalFallback) throw error;
		}
	}
	signal?.throwIfAborted();
	const localCheckpoint = allowLocalFallback && !summary?.trim();
	if (localCheckpoint) summary = makeLocalCheckpoint(inputMessages, projectedSources, previousSummary);
	if (summary === undefined) throw new Error("Compaction produced no checkpoint");

	// Compute file lists and append to summary
	const { readFiles, modifiedFiles } = computeFileLists(fileOps);
	summary += formatFileOperations(readFiles, modifiedFiles);

	if (!firstKeptEntryId) {
		throw new Error("First kept entry has no UUID - session may need migration");
	}

	return {
		summary,
		firstKeptEntryId,
		tokensBefore,
		usage: summaryUsage,
		details: {
			readFiles,
			modifiedFiles,
			...(continuity ? { continuity } : {}),
			...(forcedCheckpoint && !localCheckpoint ? { checkpointComplete: false, forcedCheckpoint: true } : {}),
			...(localCheckpoint ? { checkpointComplete: false, localCheckpoint: true } : {}),
		} as CompactionDetails,
	};
}

/**
 * Generate a summary for a turn prefix (when splitting a turn).
 */
async function generateTurnPrefixSummary(
	messages: AgentMessage[],
	model: Model<any>,
	apiKey: string | undefined,
	headers?: Record<string, string>,
	env?: Record<string, string>,
	signal?: AbortSignal,
	thinkingLevel?: ThinkingLevel,
	streamFn?: StreamFn,
	retry?: RetryPolicy,
	callbacks?: RetryCallbacks,
	sessionId?: string,
	customInstructions?: string,
): Promise<{ text: string; usage: Usage }> {
	const llmMessages = convertToLlm(messages);
	const conversationText = serializeConversation(llmMessages);
	let promptText = `# Conversation\n${conversationText}\n\n# Instructions\n${TURN_PREFIX_SUMMARIZATION_PROMPT}`;
	if (customInstructions) {
		promptText = `${promptText}\n\nAdditional focus: ${customInstructions}`;
	}

	const response = await completeSummarization(
		model,
		buildSummarizationContext(promptText),
		createSummarizationOptions(model, apiKey, headers, env, signal, thinkingLevel, sessionId),
		streamFn,
		retry,
		callbacks,
	);

	const failure = getSummarizationFailure(response, "Turn prefix summarization");
	if (failure) {
		throw new Error(failure);
	}
	if (response.content.some((block) => block.type === "toolCall")) {
		throw new Error("Turn prefix summarization attempted to call a tool");
	}

	const text = contentText(response.content);
	if (!text.trim()) throw new Error("Turn prefix summarization returned an empty checkpoint");
	return { text, usage: response.usage };
}
