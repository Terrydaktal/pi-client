import { beforeEach, describe, expect, it, vi } from "vitest";
import { projectSimpleOpenAICompletions, stream as streamOpenAICompletions } from "../src/api/openai-completions.ts";
import type { AssistantMessage, Context, Model } from "../src/types.ts";
import { isRetryableAssistantError } from "../src/utils/retry.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const mockState = vi.hoisted(() => ({
	chunks: [] as unknown[],
}));

vi.mock("openai", () => {
	class FakeOpenAI {
		chat = {
			completions: {
				create: () => {
					const chunks = mockState.chunks;
					const stream = {
						async *[Symbol.asyncIterator]() {
							for (const chunk of chunks) yield chunk;
						},
					};
					const promise = Promise.resolve(stream) as Promise<typeof stream> & {
						withResponse: () => Promise<{
							data: typeof stream;
							response: { status: number; headers: Headers };
						}>;
					};
					promise.withResponse = async () => ({
						data: stream,
						response: { status: 200, headers: new Headers() },
					});
					return promise;
				},
			},
		};
	}
	return { default: FakeOpenAI };
});

const model: Model<"openai-completions"> = {
	id: "test-model",
	name: "Test Model",
	api: "openai-completions",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4096,
};

const context = normalizeContext({
	messages: [{ role: "user", content: "hello", timestamp: Date.now() }],
});

describe("OpenAI completions raw stop reasons", () => {
	beforeEach(() => {
		mockState.chunks = [];
	});

	it("preserves raw finish reasons for successful stops", async () => {
		mockState.chunks = [{ id: "chatcmpl-1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }];

		const message = await streamOpenAICompletions(model, context, { apiKey: "test" }).result();

		expect(message.stopReason).toBe("stop");
		expect(message.rawStopReason).toBe("stop");
		expect(message.errorMessage).toBeUndefined();
	});

	it("preserves raw finish reasons for provider error stops", async () => {
		mockState.chunks = [{ id: "chatcmpl-2", choices: [{ index: 0, delta: {}, finish_reason: "content_filter" }] }];

		const message = await streamOpenAICompletions(model, context, { apiKey: "test" }).result();

		expect(message.stopReason).toBe("error");
		expect(message.rawStopReason).toBe("content_filter");
		expect(message.errorMessage).toBe("Provider finish_reason: content_filter");
		expect(isRetryableAssistantError(message)).toBe(false);
	});

	// #12206
	it("retries a stream that ends with finish_reason error", async () => {
		mockState.chunks = [{ id: "chatcmpl-3", choices: [{ index: 0, delta: {}, finish_reason: "error" }] }];

		const message = await streamOpenAICompletions(model, context, { apiKey: "test" }).result();

		expect(message.stopReason).toBe("error");
		expect(message.rawStopReason).toBe("error");
		expect(message.errorMessage).toBe("Provider finish_reason: error");
		expect(isRetryableAssistantError(message)).toBe(true);
	});
});

// #12407, #11931
describe("OpenRouter native_finish_reason", () => {
	const openRouterModel: Model<"openai-completions"> = {
		...model,
		id: "google/gemini-4-neon",
		provider: "openrouter",
		baseUrl: "https://openrouter.ai/api/v1",
	};

	beforeEach(() => {
		mockState.chunks = [];
	});

	it("records a native reason hidden behind a successful finish_reason without changing a turn with text", async () => {
		mockState.chunks = [
			{ id: "gen-1", choices: [{ index: 0, delta: { content: "Done." }, finish_reason: null }] },
			{
				id: "gen-1",
				choices: [{ index: 0, delta: {}, finish_reason: "stop", native_finish_reason: "MALFORMED_RESPONSE" }],
			},
		];

		const message = await streamOpenAICompletions(openRouterModel, context, { apiKey: "test" }).result();

		expect(message.stopReason).toBe("stop");
		expect(message.rawStopReason).toBe("stop.MALFORMED_RESPONSE");
		expect(message.errorMessage).toBeUndefined();
	});

	it("retries a stop after reasoning only when the native reason is MALFORMED_RESPONSE", async () => {
		mockState.chunks = [
			{ id: "gen-8", choices: [{ index: 0, delta: { reasoning: "Let me think." }, finish_reason: null }] },
			{
				id: "gen-8",
				choices: [{ index: 0, delta: {}, finish_reason: "stop", native_finish_reason: "MALFORMED_RESPONSE" }],
			},
		];

		const message = await streamOpenAICompletions(openRouterModel, context, { apiKey: "test" }).result();

		expect(message.stopReason).toBe("error");
		expect(message.rawStopReason).toBe("stop.MALFORMED_RESPONSE");
		expect(message.errorMessage).toBe(
			"OpenRouter returned an empty response (native_finish_reason: MALFORMED_RESPONSE)",
		);
		expect(isRetryableAssistantError(message)).toBe(true);
	});

	it("matches MALFORMED_RESPONSE case-insensitively on whitespace-only stops", async () => {
		mockState.chunks = [
			{ id: "gen-9", choices: [{ index: 0, delta: { content: "  " }, finish_reason: null }] },
			{
				id: "gen-9",
				choices: [{ index: 0, delta: {}, finish_reason: "stop", native_finish_reason: "malformed_response" }],
			},
		];

		const message = await streamOpenAICompletions(openRouterModel, context, { apiKey: "test" }).result();

		expect(message.stopReason).toBe("error");
		expect(isRetryableAssistantError(message)).toBe(true);
	});

	it.each(["end_turn", "OTHER", "SAFETY"])(
		"keeps an empty stop with native_finish_reason %s as stop",
		async (nativeReason) => {
			mockState.chunks = [
				{
					id: "gen-10",
					choices: [{ index: 0, delta: {}, finish_reason: "stop", native_finish_reason: nativeReason }],
				},
			];

			const message = await streamOpenAICompletions(openRouterModel, context, { apiKey: "test" }).result();

			expect(message.stopReason).toBe("stop");
			expect(message.rawStopReason).toBe(`stop.${nativeReason}`);
			expect(message.errorMessage).toBeUndefined();
		},
	);

	it("records the native reason of a tool call", async () => {
		mockState.chunks = [
			{
				id: "gen-2",
				choices: [
					{
						index: 0,
						delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "read", arguments: "{}" } }] },
						finish_reason: null,
					},
				],
			},
			// Gemini reports STOP for tool calls; OpenRouter's finish_reason carries the tool call.
			{ id: "gen-2", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls", native_finish_reason: "STOP" }] },
		];

		const message = await streamOpenAICompletions(openRouterModel, context, { apiKey: "test" }).result();

		expect(message.stopReason).toBe("toolUse");
		expect(message.rawStopReason).toBe("tool_calls.STOP");
	});

	it("adds the native reason to an error message and keeps it retryable", async () => {
		mockState.chunks = [
			{
				id: "gen-3",
				choices: [{ index: 0, delta: {}, finish_reason: "error", native_finish_reason: "MALFORMED_FUNCTION_CALL" }],
			},
		];

		const message = await streamOpenAICompletions(openRouterModel, context, { apiKey: "test" }).result();

		expect(message.stopReason).toBe("error");
		expect(message.rawStopReason).toBe("error.MALFORMED_FUNCTION_CALL");
		expect(message.errorMessage).toBe(
			"Provider finish_reason: error (native_finish_reason: MALFORMED_FUNCTION_CALL)",
		);
		expect(isRetryableAssistantError(message)).toBe(true);
	});

	it("keeps the native reason when a trailing chunk repeats finish_reason without it", async () => {
		mockState.chunks = [
			{
				id: "gen-4",
				choices: [{ index: 0, delta: {}, finish_reason: "error", native_finish_reason: "MALFORMED_FUNCTION_CALL" }],
			},
			{ id: "gen-4", choices: [{ index: 0, delta: {}, finish_reason: "error" }] },
		];

		const message = await streamOpenAICompletions(openRouterModel, context, { apiKey: "test" }).result();

		expect(message.rawStopReason).toBe("error.MALFORMED_FUNCTION_CALL");
		expect(message.errorMessage).toBe(
			"Provider finish_reason: error (native_finish_reason: MALFORMED_FUNCTION_CALL)",
		);
	});

	it("does not repeat a native reason equal to finish_reason", async () => {
		mockState.chunks = [
			{ id: "gen-5", choices: [{ index: 0, delta: {}, finish_reason: "stop", native_finish_reason: "stop" }] },
		];

		const message = await streamOpenAICompletions(openRouterModel, context, { apiKey: "test" }).result();

		expect(message.rawStopReason).toBe("stop");
	});

	it("ignores native_finish_reason from providers other than OpenRouter", async () => {
		mockState.chunks = [
			{
				id: "chatcmpl-6",
				choices: [{ index: 0, delta: {}, finish_reason: "stop", native_finish_reason: "MALFORMED_RESPONSE" }],
			},
		];

		const message = await streamOpenAICompletions(model, context, { apiKey: "test" }).result();

		expect(message.rawStopReason).toBe("stop");
	});

	it.each(["tool_calls", "stop"])("rejects truncated structured tool arguments ending with %s", async (reason) => {
		mockState.chunks = [
			{
				id: "chatcmpl-invalid-tool",
				choices: [
					{
						index: 0,
						delta: {
							tool_calls: [
								{
									index: 0,
									id: "call-incomplete",
									type: "function",
									function: { name: "write", arguments: '{"path":"partial' },
								},
							],
						},
						finish_reason: reason,
					},
				],
			},
		];

		const message = await streamOpenAICompletions({ ...model, provider: "qwen-r9700" }, context, {
			apiKey: "test",
		}).result();

		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toContain("before a complete JSON argument object was emitted");
	});

	it("preserves cached prompt accounting across completion-only usage updates", async () => {
		mockState.chunks = [
			{
				id: "chatcmpl-usage",
				choices: [{ index: 0, delta: {}, finish_reason: null }],
				usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 80 }, completion_tokens: 0 },
			},
			{
				id: "chatcmpl-usage",
				choices: [{ index: 0, delta: { content: "done" }, finish_reason: "stop" }],
			},
			{
				id: "chatcmpl-usage",
				choices: [],
				usage: { completion_tokens: 3 },
			},
		];

		const stream = streamOpenAICompletions({ ...model, provider: "qwen-r9700" }, context, { apiKey: "test" });
		const types: string[] = [];
		for await (const event of stream) types.push(event.type);

		expect(types.filter((type) => type === "usage_update")).toHaveLength(2);
		expect((await stream.result()).usage).toMatchObject({ input: 20, cacheRead: 80, output: 3, totalTokens: 103 });
	});

	it("reports only a bounded upstream streaming error", async () => {
		const detail = "failure".repeat(200);
		mockState.chunks = [{ id: "chatcmpl-error", error: { message: detail } }];

		const message = await streamOpenAICompletions({ ...model, provider: "qwen-r9700" }, context, {
			apiKey: "test",
		}).result();

		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toContain(`Provider streaming error: ${detail.slice(0, 1024)}`);
		expect(message.errorMessage).not.toContain(detail.slice(0, 1025));
	});

	it("accepts a null raw token field and keeps later token IDs", async () => {
		mockState.chunks = [
			{ id: "chatcmpl-ids", choices: [{ index: 0, delta: { role: "assistant" }, token_ids: null }] },
			{
				id: "chatcmpl-ids",
				choices: [{ index: 0, delta: { content: "done" }, token_ids: [1, 2], finish_reason: "stop" }],
			},
		];

		const message = await streamOpenAICompletions({ ...model, provider: "qwen-r9700" }, context, {
			apiKey: "test",
		}).result();

		expect(message.stopReason).toBe("stop");
		expect(Reflect.get(message, Symbol.for("qwen-r9700:raw-completion-token-ids:v1"))).toEqual([1, 2]);
	});

	it("projects same-model Radiance interruption reasoning without replaying its unfinished tool", () => {
		const radiance: Model<"openai-completions"> = {
			...model,
			provider: "qwen-r9700",
			id: "qwen3.8-27b-uncensored-mxfp4-public-snapshot-candidate",
			reasoning: true,
		};
		const interrupted: AssistantMessage = {
			role: "assistant",
			api: radiance.api,
			provider: radiance.provider,
			model: radiance.id,
			stopReason: "aborted",
			usage: {
				input: 0,
				output: 0,
				totalTokens: 0,
				cacheRead: 0,
				cacheWrite: 0,
				cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 },
			},
			timestamp: 0,
			content: [
				{ type: "thinking", thinking: "Interrupted reasoning" },
				{ type: "toolCall", id: "never-ran", name: "write", arguments: {} },
			],
		};
		const history: Context = { messages: [...context.messages, interrupted] };

		const same = projectSimpleOpenAICompletions(radiance, history).messages;
		expect(same.at(-1)).toMatchObject({ role: "assistant", reasoning_content: "Interrupted reasoning" });
		expect(same.at(-1)).not.toHaveProperty("tool_calls");
		expect(interrupted.content).toHaveLength(2);
		expect(projectSimpleOpenAICompletions({ ...radiance, id: "other" }, history).messages).toEqual(
			projectSimpleOpenAICompletions({ ...radiance, id: "other" }, context).messages,
		);
	});
});
