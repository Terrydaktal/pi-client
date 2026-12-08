import type { ProviderStreams } from "../types.ts";
import { lazyApi } from "./lazy.ts";

export const openAICompletionsApi = (): ProviderStreams => lazyApi(() => import("./openai-completions.ts"));

export async function projectSimpleOpenAICompletions(
	...args: Parameters<typeof import("./openai-completions.ts").projectSimpleOpenAICompletions>
) {
	const { projectSimpleOpenAICompletions: project } = await import("./openai-completions.ts");
	return project(...args);
}
