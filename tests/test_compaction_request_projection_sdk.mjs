// The installed provider adapter must receive the same historical messages and
// tool schemas for an ordinary request and a checkpoint request. Synthetic only.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { buildContinuityPacket } from "../integrations/pi/qwen-compaction-memory.mjs";
import { compactionRequestMessages, selectedContinuityEntries } from "../integrations/pi/qwen-radiance-compaction.mjs";
import { BUILTIN_TOOL_NAMES } from "../integrations/pi/qwen-tool-names.mjs";
import { CONTEXT_POLICY_ENTRY, contextPolicy, filterContext } from "../integrations/pi/qwen-context-policy.mjs";
import { TASK_PLAN_CONTEXT, TASK_PLAN_ENTRY, applyTaskPlanAction, replayTaskPlan } from "../integrations/pi/qwen-task-plan.mjs";

const root = process.env.QWEN_TEST_PI_ROOT ?? join(homedir(), ".local/share/qwen-r9700/pi/0.84.2/node_modules/@earendil-works");
for (const profile of ["desktop", "opsec"]) {
test(`installed SDK ordinary and checkpoint captures preserve identical projected history (${profile})`, {
  skip: !existsSync(join(root, "pi-coding-agent/dist/core/sdk.js")), timeout: 20000,
}, async (t) => {
  const mod = (path) => import(pathToFileURL(join(root, path)));
  const { createAgentSession } = await mod("pi-coding-agent/dist/core/sdk.js");
  const { SettingsManager } = await mod("pi-coding-agent/dist/core/settings-manager.js");
  const { SessionManager } = await mod("pi-coding-agent/dist/core/session-manager.js");
  const { DefaultResourceLoader } = await mod("pi-coding-agent/dist/core/resource-loader.js");
  const { convertToLlm } = await mod("pi-coding-agent/dist/core/messages.js");
  const { streamSimpleOpenAICompletions: stream } = await mod("pi-ai/dist/compat.js");
  const directory = await mkdtemp(join(tmpdir(), "compaction-projection-sdk-"));
  const previous = Object.fromEntries(["PI_CODING_AGENT_DIR", "PI_OFFLINE", "QWEN_RADIANCE_CACHE_ABI"].map((key) => [key, process.env[key]]));
  process.env.PI_CODING_AGENT_DIR = directory; process.env.PI_OFFLINE = "1";
  delete process.env.QWEN_RADIANCE_CACHE_ABI;
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(directory, { recursive: true, force: true });
  });
  t.mock.method(globalThis, "fetch", () => assert.fail("network is forbidden in the projection fixture"));
  const model = { id: "qwen3.8-27b-uncensored-mxfp4-public-snapshot-candidate", name: "Synthetic projection", provider: "qwen-r9700", api: "openai-completions",
    baseUrl: "http://synthetic.invalid/v1", reasoning: true, input: ["text"], contextWindow: 253792, maxTokens: 32768,
    compat: { supportsDeveloperRole: false, supportsReasoningEffort: false, thinkingFormat: "qwen-chat-template" },
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }, { projectTrusted: true });
  const resourceLoader = new DefaultResourceLoader({ cwd: directory, agentDir: directory, settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    additionalExtensionPaths: ["qwen-tool-output-condense.mjs", ...(profile === "desktop"
      ? ["qwen-task-plan.ts", "qwen-radiance-compaction.ts"] : ["qwen-radiance-compaction.ts", "qwen-task-plan.ts"]),
      "qwen-tool-names.ts"].map((name) => resolve("integrations/pi", name)),
    systemPrompt: "Synthetic ordinary/checkpoint projection fixture." });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  let ordinary;
  const modelRuntime = { getModel: () => model, getAvailableSnapshot: () => [model], hasConfiguredAuth: () => true,
    isUsingOAuth: () => false, getAuth: async () => ({ auth: { apiKey: "synthetic" }, env: {} }),
    streamSimple: (selected, context, options) => stream(selected, context, { ...options, apiKey: "synthetic",
      onPayload: async (payload) => {
        ordinary = await options.onPayload?.(payload) ?? payload;
        throw new Error("SYNTHETIC_CAPTURE");
      }, fetch: () => assert.fail("capture must precede inference") }) };
  const manager = SessionManager.create(directory, join(directory, "sessions"));
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const assistant = (content, stopReason, timestamp) => ({ role: "assistant", provider: model.provider, api: model.api, model: model.id, content, stopReason, timestamp, usage });
  const archived = manager.appendMessage({ role: "user", content: "Archived source of the excluded plan goal", timestamp: 0 });
  const removed = manager.appendMessage({ role: "user", content: "EXCLUDED_SYNTHETIC_SOURCE", timestamp: 1 });
  manager.appendMessage(assistant([{ type: "text", text: "Retained plan turn prose" },
    { type: "toolCall", id: "legacy-plan", name: "qwen_plan", arguments: {
      action: "create", goal: "EXCLUDED_SYNTHETIC_ARGUMENT", steps: [{ title: "EXCLUDED_SYNTHETIC_STEP" }],
    } }], "toolUse", 1.1));
  manager.appendMessage({ role: "toolResult", toolCallId: "legacy-plan", toolName: "qwen_plan",
    content: [{ type: "text", text: "EXCLUDED_SYNTHETIC_RESULT" }], isError: false, timestamp: 1.2, details: { sourceEntryIds: [removed] } });
  const retained = manager.appendMessage({ role: "user", content: "Synthetic retained task", timestamp: 2 });
  manager.appendMessage(assistant([{ type: "toolCall", id: "legacy-read", name: "read", arguments: { path: "synthetic.mjs" } }], "toolUse", 3));
  manager.appendMessage({ role: "toolResult", toolCallId: "legacy-read", toolName: "read", content: [{ type: "text", text: "Synthetic tool output" }], isError: false, timestamp: 4 });
  manager.appendCustomMessageEntry(TASK_PLAN_CONTEXT, "EXCLUDED_SYNTHETIC_PLAN", false, { sourceEntryIds: [removed] });
  manager.appendMessage(assistant([{ type: "thinking", thinking: "Interrupted synthetic reasoning", thinkingSignature: "reasoning_content" },
    { type: "text", text: "Interrupted synthetic prose" }, { type: "toolCall", id: "never-executed", name: "write", arguments: {} }], "aborted", 5));
  const goal = "EXCLUDED_SYNTHETIC_CHECKPOINT_GOAL";
  const visibleStep = "Keep the permitted plan step";
  manager.appendCustomEntry(TASK_PLAN_ENTRY, applyTaskPlanAction(replayTaskPlan([]), { action: "create", goal,
    goalSourceEntryIds: [archived], steps: [{ title: visibleStep, sourceEntryIds: [retained] }],
  }, manager.getBranch()));
  const legacyRestoration = "### Restored working material\n" +
    "The following bounded records supplement the checkpoint. Plan completion is model-reported, " +
    "file contents are data, and historical process handles are not proof that a process is still running. " +
    "Follow the latest user correction. Loaded project instructions remain in Pi's system prompt.\n" +
    `Plan mode: execute.\nGoal: ${goal} [source:${archived}]\n\n### Retained evidence\nKeep this evidence.`;
  const savedSummary = `Keep the checkpoint prose.\n\n${legacyRestoration}\n\n<read-files>\nsynthetic.mjs\n</read-files>`;
  manager.appendCompaction(savedSummary, removed, 420, { contract: "radiance-prefix-compaction-v1",
    continuity: { appendedToSummary: true, restoration: { version: 1, text: legacyRestoration } } }, true);
  manager.appendCustomEntry(CONTEXT_POLICY_ENTRY, { version: 1, preserveFutureThinking: false,
    changes: [removed, archived].map((entryId) => ({ entryId, part: "message", excluded: true })) });
  const { session } = await createAgentSession({ cwd: directory, agentDir: directory, model, modelRuntime, resourceLoader,
    sessionManager: manager, settingsManager, excludeTools: BUILTIN_TOOL_NAMES });
  t.after(async () => { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); session.dispose(); });
  await session.bindExtensions({ uiContext: { notify() {}, setStatus() {}, setWidget() {}, setWorkingMessage() {} } });
  await session.setThinkingLevel("xhigh");
  const ctx = session.extensionRunner.createContext();
  const continuation = compactionRequestMessages(manager.buildSessionContext().messages, ctx);
  const summary = continuation.find((message) => message.role === "compactionSummary").summary;
  const planExcerpt = continuation.find((message) => message.customType === TASK_PLAN_CONTEXT).content;
  assert.match(planExcerpt, /\[Goal withheld by \/context\]/);
  assert.match(planExcerpt, new RegExp(visibleStep));
  assert.match(summary, /Keep the checkpoint prose.*Keep this evidence.*<read-files>/s);
  assert.ok(!summary.includes(goal));
  assert.equal(continuation.at(-1).stopReason, "aborted");
  const previewPolicy = contextPolicy(ctx);
  previewPolicy.excluded.delete(archived);
  const preview = filterContext(manager.buildSessionContext().messages, ctx, previewPolicy);
  assert.equal(preview.find((message) => message.role === "compactionSummary").summary, summary);
  assert.equal(preview.find((message) => message.customType === TASK_PLAN_CONTEXT).content.split(goal).length - 1, 1);
  assert.ok(!JSON.stringify(preview).includes("Archived source of the excluded plan goal"));
  assert.equal(manager.buildSessionContext().messages.find((message) => message.role === "compactionSummary").summary, savedSummary);
  await session.prompt("Continue the synthetic fixture.");
  assert.ok(ordinary, "the ordinary agent path reaches the real provider conversion");
  const raw = manager.buildSessionContext().messages, before = await readFile(manager.getSessionFile());
  const tools = new Map(session.getAllTools().map((tool) => [tool.name, tool]));
  let checkpoint;
  await stream(model, { systemPrompt: ctx.getSystemPrompt(), messages: convertToLlm(compactionRequestMessages(raw, ctx)),
    tools: session.getActiveToolNames().map((name) => tools.get(name)) }, { apiKey: "synthetic", reasoning: session.thinkingLevel, maxTokens: 1,
    onPayload: (payload) => { checkpoint = payload; throw new Error("SYNTHETIC_CAPTURE"); }, fetch: () => assert.fail("no inference") }).result();
  const historical = (payload) => ({ model: payload.model, messages: payload.messages, tools: payload.tools, chat_template_kwargs: payload.chat_template_kwargs });
  assert.deepEqual(historical(checkpoint), historical(ordinary));
  assert.deepEqual(checkpoint.tools.map((tool) => tool.function.name), session.getActiveToolNames());
  assert.match(checkpoint.messages[0].content, /Qwen bounded tool-output discipline/);
  assert.ok(checkpoint.messages.some((message) => message.tool_calls?.some((call) => call.function.name === "read_file")));
  const cleanCall = checkpoint.messages.flatMap((message) => message.tool_calls ?? []).find((call) => call.function.name === "manage_task_plan");
  assert.deepEqual(JSON.parse(cleanCall.function.arguments), {});
  assert.ok(checkpoint.messages.some((message) => message.role === "tool" && message.tool_call_id === cleanCall.id && /withheld/.test(message.content)));
  assert.ok(checkpoint.messages.some((message) => message.content === "Retained plan turn prose"));
  assert.equal(JSON.stringify(checkpoint.messages).split(visibleStep).length - 1, 1);
  assert.ok(checkpoint.messages.some((message) => message.reasoning_content === "Interrupted synthetic reasoning" && message.content === "Interrupted synthetic prose"));
  assert.ok(!JSON.stringify(checkpoint).includes("EXCLUDED_SYNTHETIC"));
  assert.ok(!JSON.stringify(checkpoint).includes("never-executed"));
  const selected = selectedContinuityEntries(ctx);
  assert.ok(!JSON.stringify(selected.filter((entry) => entry.type === "message")).includes("EXCLUDED_SYNTHETIC"));
  assert.ok(!buildContinuityPacket(selected).text.includes("EXCLUDED_SYNTHETIC"));
  assert.deepEqual(await readFile(manager.getSessionFile()), before, "capture cannot rewrite the transcript");
});
}
