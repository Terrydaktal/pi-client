import type { AssistantMessage, Context, FetchFunction } from "../types.ts";

export function createPrefixLineage(options: {
	context: Context;
	sessionId?: string;
	fetch?: FetchFunction;
}): {
	fetch: FetchFunction;
	converted(payload: unknown): void;
	wire(payload: unknown): void;
	responseId(value: unknown): void;
	assembled(output: AssistantMessage, success: boolean): void;
};
