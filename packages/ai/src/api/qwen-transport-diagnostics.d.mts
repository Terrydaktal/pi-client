import type { AssistantMessage, AssistantMessageEvent, Context, FetchFunction, ToolCall } from "../types.ts";

export const TRANSPORT_ERROR: unique symbol;

interface Cause {
	name: string;
	parent: number | null;
	code?: string;
	syscall?: string;
	address?: string;
	port?: number;
	errno?: number;
}

interface FailedAttempt {
	attempt: number;
	elapsed_ms: number;
	causes: Cause[];
}

interface TransportFailure extends FailedAttempt {
	schema: "urn:qwen-r9700:transport-error:v1";
	id: string;
	timestamp: number;
	failed_at: number;
	endpoint: string;
	phase: "dns" | "connect" | "headers" | "stream" | "before_headers";
	request_elapsed_ms: number;
	headers_ms: number | null;
	http_status: number | null;
	sdk_error: string;
	previous_attempts: FailedAttempt[];
}

type UsageUpdate = Extract<AssistantMessageEvent, { type: "usage_update" }>;

export function createTransportDiagnostics(options: {
	fetch?: FetchFunction;
	signal?: AbortSignal;
	allowWholePromptToolPrefill?: boolean;
	retryLocalConnect?: boolean;
}): {
	fetch: FetchFunction;
	instrumentProvider(output: AssistantMessage, context: Context): void;
	mark(stage: string): void;
	bindPayload(payload: unknown, options?: { exposeTiming?: boolean }): void;
	trackToolPrefill(payload: unknown): void;
	trackQueryPrefill(payload: unknown): void;
	observeToolPrefill(output: AssistantMessage, chunk: unknown): void;
	observeQueryPrefill(output: AssistantMessage, chunk: unknown): void;
	chunk(choice: unknown, output: AssistantMessage, frame: unknown): void;
	promptProgressUpdate(output: AssistantMessage, chunk: unknown, choice: unknown): UsageUpdate | undefined;
	generatedBlockUsageUpdate(
		output: AssistantMessage,
		chunk: unknown,
		toolBlocksByIndex: ReadonlyMap<number, ToolCall>,
	): UsageUpdate | undefined;
	toolArgumentPreviewUpdate(
		output: AssistantMessage,
		chunk: unknown,
		toolsByIndex: ReadonlyMap<number, ToolCall>,
	): UsageUpdate | undefined;
	clock(): number;
	previewToolArguments(block: ToolCall & { partialArgs?: string }, at: number, length?: number): boolean;
	argumentParse(since: number, final?: boolean, accepted?: boolean): void;
	finishProvider(output: AssistantMessage): void;
	failure(error: unknown): TransportFailure | undefined;
};
