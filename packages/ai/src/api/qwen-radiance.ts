import type { Api, Model } from "../types.ts";

export function usesExactPromptBudget(model: Pick<Model<Api>, "provider" | "api" | "id">): boolean {
	return (
		model.provider === "qwen-r9700" &&
		model.api === "openai-completions" &&
		(model.id === "qwen3.8-27b-uncensored-mxfp4-public-snapshot-candidate" ||
			model.id === "qwen3.8-27b-uncensored-mxfp4-experimental")
	);
}
