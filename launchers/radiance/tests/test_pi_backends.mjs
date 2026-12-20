import assert from "node:assert/strict";
import test from "node:test";
import { piExtensionUrl } from "./pi-client-paths.mjs";

const { checkpointModel, piBackendFor, registerPiBackend } = await import(piExtensionUrl("pi-backends.mjs"));
const { previewContextTokens } = await import(piExtensionUrl("qwen-context.mjs"));
const { contextPolicy } = await import(piExtensionUrl("qwen-context-policy.mjs"));

const api = "openai-completions";

test("managed features require the configured provider and endpoint", () => {
  assert.equal(piBackendFor({ id: checkpointModel, provider: "other", api }), undefined);
  assert.equal(piBackendFor({ id: checkpointModel, provider: "qwen-r9700", api }).compaction, "checkpoint");
  const native = { id: "qwen4-35b-a3b-uncensored", provider: "qwen4-r9700", api, baseUrl: "http://127.0.0.1:18084/v1" };
  assert.equal(piBackendFor(native).telemetry, "native-stats");
  assert.equal(piBackendFor({ ...native, baseUrl: "http://127.0.0.1:8012/v1" }), undefined);
  assert.throws(() => registerPiBackend({ provider: native.provider, api, capabilities: () => ({}) }), /duplicate/);
});

test("a third provider uses the shared context picker with its own tokenizer contract", async (t) => {
  const provider = "fixture-provider";
  const model = { id: "fixture-model", provider, api, baseUrl: "http://127.0.0.1:18090/v1", contextWindow: 32000 };
  t.after(registerPiBackend({ provider, api, baseUrl: model.baseUrl, capabilities: () => ({
    tokenizer: {
      request: (base, prompt) => ({ url: base + "/measure-prompt", payload: prompt }),
      readCount: ({ input_count }) => input_count,
    },
  }) }));
  const pi = { getAllTools: () => [], getActiveTools: () => [], getThinkingLevel: () => "off" };
  const ctx = {
    model, getSystemPrompt: () => "Synthetic system prompt",
    modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true }) },
    sessionManager: { getBranch: () => [], buildSessionContext: () => ({ messages: [] }) },
  };
  const requests = [];
  const dependencies = {
    convertToLlm: (messages) => messages,
    streamSimpleOpenAICompletions: (selected, context, options) => ({
      async result() {
        try { options.onPayload({ model: selected.id, messages: context.messages, tools: context.tools }); }
        catch (error) { return { errorMessage: error.message }; }
        assert.fail("prompt projection must stop before generation");
      },
    }),
    async fetcher(url, options) {
      requests.push({ url, payload: JSON.parse(options.body) });
      return Response.json({ input_count: 123 });
    },
  };
  const policy = contextPolicy(ctx);
  assert.deepEqual(await previewContextTokens(pi, ctx, policy, dependencies), { before: 123, after: 123, capacity: 32000 });
  assert.deepEqual(requests, [{
    url: model.baseUrl + "/measure-prompt", payload: { model: model.id, messages: [], tools: [] },
  }]);
  ctx.modelRegistry.getApiKeyAndHeaders = async () => ({ ok: true, baseUrl: "http://127.0.0.1:8012/v1" });
  await assert.rejects(previewContextTokens(pi, ctx, policy, dependencies), /Tokenizer connection is not configured/);
  assert.equal(requests.length, 1);
});
