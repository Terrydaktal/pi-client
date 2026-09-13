#!/usr/bin/env node

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

function usage() {
  process.stdout.write(`NAME
    validate-pi-openai-contract.mjs - exercise Pi's Qwen request and reasoning stream offline

SYNOPSIS
    validate-pi-openai-contract.mjs [--runtime PATH] [--config PATH]
    validate-pi-openai-contract.mjs --help

DESCRIPTION
    Loads the installed Pi 0.84.2 OpenAI Chat Completions adapter and the tracked
    qwen-r9700 model configuration. A process-local mock fetch captures requests
    and returns vLLM-shaped SSE deltas containing the field "reasoning". No TCP
    connection or model server is used.

OPTIONS
    --runtime PATH
        Versioned Pi installation prefix. Default:
        $HOME/.local/share/qwen-r9700/pi/0.84.2.

    --config PATH
        Tracked models.json template. Default: integrations/pi/models.json in
        this project.

    -h, --help
        Show this help text and exit.

OPERATION
    Verifies OFF, LOW, MEDIUM, and XHIGH chat-template kwargs, sampling, token
    budgets, tool schema transmission without tool_choice, streamed reasoning
    capture, and replay under the exact field signature returned by vLLM.

EXAMPLES
    scripts/validate-pi-openai-contract.mjs

FILES
    integrations/pi/models.json
    $HOME/.local/share/qwen-r9700/pi/0.84.2/node_modules/@earendil-works/pi-ai

PATHS
    Runtime and configuration paths are read-only. No files are created.

SECURITY NOTES
    The mock transport never accesses the network and uses only the non-secret
    local API-key placeholder.

EXIT STATUS
    0 when every request/stream assertion passes; nonzero on missing files,
    version mismatch, protocol drift, or invalid configuration.

AUTHORS
    Qwen R9700 inference lab maintainers.
`);
}

const scriptPath = fs.realpathSync(process.argv[1]);
const projectRoot = path.resolve(path.dirname(scriptPath), "..");
let runtime = path.join(os.homedir(), ".local", "share", "qwen-r9700", "pi", "0.84.2");
let configPath = path.join(projectRoot, "integrations", "pi", "models.json");

for (let index = 2; index < process.argv.length; index += 1) {
  const option = process.argv[index];
  if (option === "-h" || option === "--help") {
    usage();
    process.exit(0);
  }
  if (option !== "--runtime" && option !== "--config") {
    throw new Error(`unknown option: ${option}`);
  }
  index += 1;
  if (index >= process.argv.length) {
    throw new Error(`${option} requires a value`);
  }
  if (option === "--runtime") runtime = path.resolve(process.argv[index]);
  if (option === "--config") configPath = path.resolve(process.argv[index]);
}

const codingAgentPackage = JSON.parse(
  fs.readFileSync(
    path.join(runtime, "node_modules", "@earendil-works", "pi-coding-agent", "package.json"),
    "utf8",
  ),
);
assert.equal(codingAgentPackage.version, "0.84.2");

const adapterPath = path.join(
  runtime,
  "node_modules",
  "@earendil-works",
  "pi-ai",
  "dist",
  "api",
  "openai-completions.js",
);
const { streamSimple } = await import(pathToFileURL(adapterPath).href);
const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
const providerId = "qwen-r9700";
const provider = config.providers[providerId];
const configuredModel = provider.models[0];
const model = {
  ...configuredModel,
  api: provider.api,
  provider: providerId,
  baseUrl: provider.baseUrl,
  compat: provider.compat,
};

const uncappedRadiance = providerId === "qwen-r9700" && [
  "qwen3.8-27b-uncensored-mxfp4-public-snapshot-candidate",
  "qwen3.8-27b-uncensored-mxfp4-experimental",
].includes(model.id);

const context = {
  systemPrompt: "Offline protocol validation only.",
  messages: [{ role: "user", content: "Read the named file.", timestamp: 1 }],
  tools: [
    {
      name: "read_file",
      description: "Read one file",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
        additionalProperties: false,
      },
    },
  ],
};

const capturedPayloads = [];
const mockFetch = async (_input, init) => {
  assert.equal(init.method, "POST");
  capturedPayloads.push(JSON.parse(init.body));
  const chunks = [
    {
      id: "offline-1",
      object: "chat.completion.chunk",
      created: 1,
      model: model.id,
      choices: [
        { index: 0, delta: { role: "assistant", reasoning: "inspect" }, token_ids: [111] },
      ],
    },
    {
      id: "offline-1",
      object: "chat.completion.chunk",
      created: 1,
      model: model.id,
      choices: [
        { index: 0, delta: { content: "done" }, finish_reason: "stop", token_ids: [222] },
      ],
    },
    {
      id: "offline-1",
      object: "chat.completion.chunk",
      created: 1,
      model: model.id,
      choices: [],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
    },
  ];
  const sse = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
  return new Response(sse, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
};

const expectations = {
  off: { enable: false, effort: undefined, budget: undefined },
  low: { enable: true, effort: "low", budget: 2048 },
  medium: { enable: true, effort: "medium", budget: 8192 },
  xhigh: {
    enable: true,
    effort: "xhigh",
    budget: Math.min(16384, Math.max(0, model.maxTokens - 1024)),
  },
};
const results = {};

for (const [level, expected] of Object.entries(expectations)) {
  const result = await streamSimple(model, context, {
    apiKey: "local",
    fetch: mockFetch,
    maxRetries: 0,
    reasoning: level,
  }).result();
  const payload = capturedPayloads.at(-1);
  if (payload === undefined) {
    throw new Error(`mock fetch was not invoked for ${level}: ${JSON.stringify(result)}`);
  }
  assert.equal(payload.model, model.id);
  assert.equal(payload.max_completion_tokens, uncappedRadiance ? undefined : model.maxTokens);
  assert.equal(payload.max_tokens, undefined);
  assert.equal(payload.temperature, 1.0);
  assert.equal(payload.top_p, 0.95);
  assert.equal(payload.top_k, 20);
  assert.deepEqual(payload.stream_options, { include_usage: true });
  assert.equal(payload.chat_template_kwargs.enable_thinking, expected.enable);
  assert.equal(payload.chat_template_kwargs.preserve_thinking, true);
  assert.equal(payload.chat_template_kwargs.reasoning_effort, expected.effort);
  assert.equal(payload.thinking_token_budget,
    uncappedRadiance || !provider.compat.supportsThinkingTokenBudget ? undefined : expected.budget);
  assert.equal(payload.tool_choice, undefined);
  assert.equal(payload.tools[0].function.name, "read_file");

  const thinking = result.content.find((block) => block.type === "thinking");
  assert.equal(thinking.thinking, "inspect");
  assert.equal(thinking.thinkingSignature, "reasoning");
  assert.deepEqual(result[Symbol.for("qwen-r9700:raw-completion-token-ids:v1")], [111, 222]);
  results[level] = result;
}

const mockProviderErrorFetch = async () => {
  const chunk = {
    error: {
      message: "rolling resume prefix differs before the authenticated boundary",
      type: "GenerationError",
    },
  };
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
};
const providerErrorResult = await streamSimple(model, context, {
  apiKey: "local",
  fetch: mockProviderErrorFetch,
  maxRetries: 0,
  reasoning: "xhigh",
}).result();
assert.equal(providerErrorResult.stopReason, "error");
assert.match(
  providerErrorResult.errorMessage,
  /rolling resume prefix differs before the authenticated boundary/,
);
assert.doesNotMatch(providerErrorResult.errorMessage, /without finish_reason/);

const replayContext = {
  ...context,
  messages: [
    ...context.messages,
    results.xhigh,
    { role: "user", content: "Continue.", timestamp: 2 },
  ],
};
await streamSimple(model, replayContext, {
  apiKey: "local",
  fetch: mockFetch,
  maxRetries: 0,
  reasoning: "xhigh",
}).result();
const replayPayload = capturedPayloads.at(-1);
const replayedAssistant = replayPayload.messages.find((message) => message.role === "assistant");
assert.equal(replayedAssistant.reasoning, "inspect");
assert.equal(replayedAssistant.reasoning_content, undefined);

process.stdout.write(
  `${JSON.stringify(
    {
      piVersion: codingAgentPackage.version,
      model: model.id,
      modes: Object.keys(expectations),
      tools: "sent-without-tool_choice",
      streamedReasoningField: "reasoning",
      replayedReasoningField: "reasoning",
      rawTokenTransport: "ephemeral-symbol",
      providerSseErrors: "surface-original-cause",
      network: "mock-fetch-only",
    },
    null,
    2,
  )}\n`,
);
