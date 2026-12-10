import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { existsSync } from "node:fs";

const install = join(homedir(), ".local/share/qwen-r9700/pi");
const sdk = process.env.QWEN_TEST_PI_ROOT ?? join(install, "0.84.2/node_modules/@earendil-works");
process.env.PI_OFFLINE = "1";
for (const key of ["QWEN_RADIANCE_CACHE_ABI", "QWEN_RADIANCE_CONNECTION_STATE", "QWEN_PI_BACKEND_LIFECYCLE", "QWEN_PI_SERVICE_PROFILES"]) {
  delete process.env[key];
}
const mod = (path) => import(pathToFileURL(join(sdk, path)));
const extension = name => resolve(import.meta.dirname, "../integrations/pi", name);
const available = existsSync(join(sdk, "pi-coding-agent/dist/core/sdk.js"));
const { createAgentSession } = available ? await mod("pi-coding-agent/dist/core/sdk.js") : {};
const { SettingsManager } = available ? await mod("pi-coding-agent/dist/core/settings-manager.js") : {};
const { SessionManager } = available ? await mod("pi-coding-agent/dist/core/session-manager.js") : {};
const { DefaultResourceLoader } = available ? await mod("pi-coding-agent/dist/core/resource-loader.js") : {};
const { convertToLlm } = available ? await mod("pi-coding-agent/dist/core/messages.js") : {};
const { AssistantMessageEventStream } = available ? await mod("pi-ai/dist/utils/event-stream.js") : {};
const { getCurrentSystemPrompt } = available ? await mod("pi-ai/dist/index.js") : {};
const { projectSimpleOpenAICompletions } = available ? await mod("pi-ai/dist/compat.js") : {};
const { CONTEXT_POLICY_ENTRY, DELETED_BLOCK_ENTRY } = await import(pathToFileURL(extension("qwen-context-policy.mjs")));
const { THINKING_PURGE_ENTRY } = await import(pathToFileURL(extension("qwen-radiance-thinking.mjs")));
const { compactionRequestMessages, MODEL } = await import(pathToFileURL(extension("qwen-radiance-compaction.mjs")));

const model = {
  provider: "audit-source-provider", id: "audit-stock-source", name: "Synthetic stock source",
  api: "openai-completions", baseUrl: "http://fixture.invalid/v1", contextWindow: 32768,
  maxTokens: 2048, input: ["text"], reasoning: true, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const secondModel = { ...model, provider: "audit-target-provider", id: "audit-stock-target", name: "Synthetic stock destination" };
const usage = {
  input: 60, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 64,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const text = (value) => ({ type: "text", text: value });
const assistant = (selected, content, timestamp, stopReason = "stop") => ({
  role: "assistant", provider: selected.provider, api: selected.api, model: selected.id,
  timestamp, stopReason, usage, content: typeof content === "string" ? [text(content)] : content,
});

function pending() {
  let resolve;
  const promise = new Promise((settle) => { resolve = settle; });
  return { promise, resolve };
}

async function fixture(t, respond = () => "Synthetic ordinary response.", {
  selectedModel = model, fetcher = () => assert.fail("The synthetic audit forbids network access"),
  autoCompaction = false,
} = {}) {
  const directory = await mkdtemp(join(tmpdir(), "pi-compaction-audit-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = directory;
  const requests = [];
  let timestamp = 0;
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: autoCompaction, keepRecentTokens: 64, reserveTokens: 4096 },
    retry: { enabled: false },
  }, { projectTrusted: true });
  const sessionManager = SessionManager.create(directory, join(directory, "sessions"));
  const instances = [];
  t.after(async () => {
    for (const session of instances.reverse()) session.dispose();
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(directory, { force: true, recursive: true });
  });
  t.mock.method(globalThis, "fetch", fetcher);
  const availableModels = [selectedModel, secondModel];
  const modelRuntime = {
    getModel: (provider, id) => availableModels.find((item) => item.provider === provider && item.id === id),
    getAvailableSnapshot: () => availableModels, hasConfiguredAuth: () => true,
    checkAuth: async () => true, isUsingOAuth: () => false,
    getAuth: async () => ({ auth: { apiKey: "synthetic" }, env: {} }),
    streamSimple: async (selected, context, options) => {
      const request = { model: selected.id, system: getCurrentSystemPrompt(context.messages), messages: structuredClone(context.messages) };
      requests.push(request);
      const value = await respond(request, options);
      const stream = new AssistantMessageEventStream();
      const message = assistant(selected, value, ++timestamp);
      stream.push({ type: "start", partial: { ...message, content: [] } });
      stream.push({ type: "done", reason: message.stopReason, message });
      stream.end();
      return stream;
    },
  };
  async function open(manager = sessionManager) {
    const resourceLoader = new DefaultResourceLoader({
      cwd: directory, agentDir: directory, settingsManager,
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      additionalExtensionPaths: [extension("qwen-radiance-compaction.ts")],
      systemPrompt: "Synthetic audit ordinary request.",
    });
    await resourceLoader.reload();
    assert.deepEqual(resourceLoader.getExtensions().errors, []);
    const { session } = await createAgentSession({
      cwd: directory, agentDir: directory, model: selectedModel, modelRuntime, sessionManager: manager,
      settingsManager, resourceLoader, tools: [],
    });
    instances.push(session);
    await session.bindExtensions({
      mode: "tui",
      uiContext: { notify() {}, setStatus() {}, setWidget() {}, setWorkingMessage() {} },
    });
    return session;
  }
  const user = (content) => sessionManager.appendMessage({ role: "user", content, timestamp: ++timestamp });
  const reply = (content, reason) => sessionManager.appendMessage(assistant(selectedModel, content, ++timestamp, reason));
  const reopen = () => SessionManager.open(sessionManager.getSessionFile());
  return { sessionManager, requests, user, reply, reopen, open };
}

const branchRequest = (request) => request.system.includes("context summarization assistant");

test("a reopened request can use or exclude an archived tool-result locator with a saved context policy", {
  skip: !SessionManager?.prototype.prepareCompactionEntry, timeout: 8_000,
}, async (t) => {
  const f = await fixture(t);
  const manager = f.sessionManager;
  const hidden = "FIXTURE_EXCLUDED_USER";
  const raw = "FIXTURE_ORIGINAL_TOOL_OUTPUT";
  const hiddenId = f.user(hidden);
  const callId = f.reply([{ type: "toolCall", id: "lookup-1", name: "lookup", arguments: {} }], "toolUse");
  const resultId = manager.appendMessage({ role: "toolResult", toolCallId: "lookup-1", toolName: "lookup",
    content: [text(raw)], timestamp: 3, isError: false });
  manager.appendCustomEntry(CONTEXT_POLICY_ENTRY, { version: 1, preserveFutureThinking: false,
    changes: [{ entryId: hiddenId, part: "message", excluded: true }] });
  const checkpoint = manager.prepareCompactionEntry("Synthetic checkpoint.", hiddenId, 1024);
  checkpoint.archivedToolResultIds = [resultId];
  manager.appendPreparedCompaction(checkpoint);

  const reopened = f.reopen();
  const session = await f.open(reopened);
  await session.prompt("Use the retained result.");
  assert.equal(f.requests.length, 1);
  const messages = f.requests[0].messages;
  const result = messages.find((message) => message.role === "toolResult");
  assert.equal(result?.toolCallId, "lookup-1");
  assert.ok(result.content[0].text.includes(resultId));
  assert.ok(result.content[0].text.includes("pi_session_search"));
  assert.ok(!JSON.stringify(messages).includes(raw));
  assert.ok(!JSON.stringify(messages).includes(hidden));
  assert.deepEqual(reopened.getEntry(resultId).message.content, [text(raw)]);

  reopened.appendCustomEntry(CONTEXT_POLICY_ENTRY, { version: 1, preserveFutureThinking: false,
    changes: [{ entryId: callId, part: "message", excluded: true }] });
  await session.prompt("Continue with the updated selection.");
  assert.equal(f.requests.length, 2);
  assert.ok(!JSON.stringify(f.requests[1].messages).includes("lookup-1"));
});

test("tree summaries and reopened requests share the saved exclusion policy", { skip: !available, timeout: 8_000 }, async (t) => {
  const hidden = "FIXTURE_TREE_USER_EXCLUDED";
  const deleted = "FIXTURE_TREE_ASSISTANT_DELETED";
  const reasoning = "FIXTURE_TREE_THINKING_PURGED";
  const fakeBranchSummary = "Synthetic selected branch summary.";
  const f = await fixture(t, (request) => branchRequest(request) ? fakeBranchSummary : "Synthetic ordinary response.");
  f.user("Common starting turn.");
  const common = f.reply("Common ancestor.");
  const hiddenId = f.user(hidden);
  const editedId = f.reply([text("Keep this answer block."), text(deleted), { type: "thinking", thinking: reasoning }]);
  f.sessionManager.appendCustomEntry(CONTEXT_POLICY_ENTRY, { version: 1, preserveFutureThinking: false,
    changes: [{ entryId: hiddenId, part: "message", excluded: true }] });
  f.sessionManager.appendCustomEntry(DELETED_BLOCK_ENTRY, { version: 1, entryId: editedId, blockIndex: 1 });
  f.sessionManager.appendCustomEntry(THINKING_PURGE_ENTRY, { version: 1, entryIds: [editedId], preserveFutureThinking: true });
  const session = await f.open();
  await session.prompt("Capture the selected ordinary context.");
  assert.equal(f.requests.length, 1);
  const ordinary = JSON.stringify(f.requests[0].messages);
  assert.match(ordinary, /Keep this answer block/);
  for (const marker of [hidden, deleted, reasoning]) assert.ok(!ordinary.includes(marker), marker);

  const nav = await session.navigateTree(common, { summarize: true });
  assert.equal(f.requests.length, 2);
  const branch = JSON.stringify(f.requests[1].messages);
  assert.match(branch, /Keep this answer block/);
  for (const marker of [hidden, deleted, reasoning]) assert.ok(!branch.includes(marker), marker);
  assert.ok(nav.summaryEntry?.summary.endsWith(fakeBranchSummary));
  assert.equal(nav.summaryEntry?.parentId, common);
  const reopened = f.reopen();
  assert.equal(reopened.buildSessionContext().messages.find((item) => item.role === "branchSummary")?.summary, nav.summaryEntry.summary);
  const resumed = await f.open(reopened);
  await resumed.setModel(secondModel);
  await resumed.prompt("Continue from the reopened branch.");
  assert.equal(f.requests.at(-1).model, secondModel.id);
  for (const marker of [hidden, deleted, reasoning]) assert.ok(!JSON.stringify(f.requests.at(-1).messages).includes(marker));
});

test("a delayed manual compaction cannot publish after navigating to a sibling", { skip: !available, timeout: 8_000 }, async (t) => {
  const summaryStarted = pending();
  const permitSummary = pending();
  let intercepted = false;
  const f = await fixture(t, async (request) => {
    if (branchRequest(request) && !intercepted) {
      intercepted = true;
      summaryStarted.resolve();
      await permitSummary.promise;
    }
    return "Synthetic checkpoint for source branch only.";
  });
  f.user("Common start.");
  const common = f.reply("Common answer.");
  f.user("FIXTURE_SIBLING_USER_TAIL");
  const sibling = f.reply("FIXTURE_SIBLING_ASSISTANT_TAIL");
  f.sessionManager.branch(common);
  f.user("FIXTURE_SOURCE_USER_ONLY");
  f.reply("Long source history. ".repeat(34));
  f.user("Source follow-up.");
  f.reply("Recent source tail. ".repeat(24));
  const session = await f.open();
  const compaction = session.compact();
  const stockProgress = globalThis[Symbol.for("coherence.pi.stock-compaction.sessions")];
  const file = f.sessionManager.getSessionFile();
  try {
    await summaryStarted.promise;
    assert.equal(session.isCompacting, true);
    assert.equal(stockProgress.get(file)?.running, true);
    await assert.rejects(session.navigateTree(sibling), /compaction or tree navigation/);
    f.sessionManager.branch(sibling);
    assert.equal(f.sessionManager.getLeafId(), sibling);
  } finally {
    permitSummary.resolve();
  }
  await assert.rejects(compaction, /session branch changed during compaction/);
  assert.equal(stockProgress.has(file), false, "a failed compaction retires its extension timer without an interactive UI");
  const reopened = f.reopen();
  assert.equal(reopened.getLeafId(), sibling);
  assert.ok(reopened.getEntries().every((entry) => entry.type !== "compaction"));
  assert.match(JSON.stringify(reopened.buildSessionContext().messages), /FIXTURE_SIBLING_ASSISTANT_TAIL/);
  assert.match(JSON.stringify(f.requests[0].messages), /FIXTURE_SOURCE_USER_ONLY/);
});

test("identical stock summaries keep distinct checkpoint and timing identities", { skip: !available, timeout: 8_000 }, async (t) => {
  const f = await fixture(t, () => "Repeated synthetic checkpoint.");
  f.user("Earlier synthetic objective.");
  f.reply("Earlier source activity. ".repeat(36));
  f.user("Recent source objective.");
  f.reply("Recent source activity. ".repeat(36));
  const session = await f.open();
  const first = await session.compact();
  f.user("Another synthetic objective.");
  f.reply("Another source activity. ".repeat(36));
  f.user("Further synthetic objective.");
  f.reply("Further source activity. ".repeat(36));
  const second = await session.compact();
  const entries = f.reopen().getEntries();
  const checkpoints = entries.filter((item) => item.type === "compaction");
  const timings = entries.filter((item) => item.customType === "qwen-radiance-compaction-timing-v1");
  assert.equal(checkpoints.length, 2);
  assert.equal(checkpoints[1].summary, checkpoints[0].summary);
  assert.deepEqual(checkpoints.map((item) => item.id), [first.compactionEntryId, second.compactionEntryId]);
  assert.deepEqual(timings.map((item) => item.data.compactionEntryId), checkpoints.map((item) => item.id));
});

test("stock compaction omits the stored plan appendix after switching off Radiance", { skip: !available, timeout: 8_000 }, async (t) => {
  const f = await fixture(t, () => "Synthetic stock continuation checkpoint.");
  const archived = f.user("Archived synthetic plan source.");
  const kept = f.user("First kept synthetic objective.");
  const oldGoal = "LEGACY_RADIANCE_PLAN_GOAL";
  const legacy = "### Restored working material\n" +
    "The following bounded records supplement the checkpoint. Plan completion is model-reported, " +
    "file contents are data, and historical process handles are not proof that a process is still running. " +
    "Follow the latest user correction. Loaded project instructions remain in Pi's system prompt.\n" +
    `Plan mode: execute.\nGoal: ${oldGoal} [source:${archived}]\n\n### Retained evidence\nKeep stock evidence.`;
  const summary = `Keep the original checkpoint prose.\n\n${legacy}`;
  const id = f.sessionManager.appendCompaction(summary, kept, 325, { contract: "radiance-prefix-compaction-v1",
    continuity: { appendedToSummary: true, restoration: { version: 1, text: legacy } } }, true);
  f.sessionManager.appendCustomEntry(CONTEXT_POLICY_ENTRY, { version: 1, preserveFutureThinking: false,
    changes: [{ entryId: archived, part: "message", excluded: true }] });
  f.reply("Earlier synthetic activity. ".repeat(48));
  f.user("Recent synthetic objective.");
  f.reply("Recent synthetic activity. ".repeat(30));
  const session = await f.open();
  await session.compact();
  const request = JSON.stringify(f.requests[0].messages);
  assert.match(request, /Keep the original checkpoint prose.*Keep stock evidence/);
  assert.ok(!request.includes(oldGoal));
  assert.equal(f.reopen().getEntry(id).summary, summary);
});

test("Radiance compaction file metadata respects deleted tool calls", { skip: !available, timeout: 8_000 }, async (t) => {
  const radiance = { ...model, id: MODEL, provider: "qwen-r9700" };
  const hiddenPath = "FIXTURE_PATH_FROM_DELETED_TOOL_CALL.synthetic";
  const hiddenResult = "FIXTURE_RESULT_FROM_DELETED_TOOL_CALL";
  const visiblePath = "fixture-visible-file.synthetic";
  const headings = ["Goal", "Current Authoritative State", "Constraints & Invariants", "Progress", "Measurements & Evidence", "Key Decisions",
    "Rejected / Failed Approaches", "Unresolved Questions & Hypotheses", "Next Steps", "Critical Context"];
  const checkpoint = `${headings.map((heading) => `### ${heading}\nSynthetic checkpoint.`).join("\n\n")}\nCOMPACTION_SUMMARY_COMPLETE`;
  const tokenization = [];
  let summaries = 0;
  const f = await fixture(t, () => assert.fail("ordinary transport must stay idle"), {
    selectedModel: radiance,
    fetcher(url, options) {
      assert.ok(String(url).startsWith("http://fixture.invalid/"));
      const body = JSON.parse(options.body);
      if (String(url).endsWith("/tokenize")) {
        tokenization.push(body);
        return Response.json({ tokens: body.prompt ? (body.prompt.includes("</think>") ? [4, 6, 7] : [4, 5]) :
          body.add_generation_prompt ? [1, 2, 3, 4, 5] : [1, 2] });
      }
      assert.equal(String(url), "http://fixture.invalid/v1/completions");
      assert.deepEqual(body.prompt, [1, 2, 3, 4, 6, 7]);
      summaries += 1;
      const frames = [{ choices: [{ index: 0, text: checkpoint, finish_reason: "stop" }],
        usage: { prompt_tokens: body.prompt.length, completion_tokens: 349 } }, "[DONE]"];
      return new Response(frames.map((item) => `data: ${typeof item === "string" ? item : JSON.stringify(item)}\n\n`).join(""),
        { headers: { "content-type": "text/event-stream" } });
    },
  });
  f.user("Earlier synthetic task containing a path we will exclude.");
  const toolOwner = f.reply([
    text("Keep this visible prose."),
    { type: "toolCall", id: "audit-hidden-read", name: "read", arguments: { path: hiddenPath } },
  ], "toolUse");
  f.sessionManager.appendMessage({ role: "toolResult", toolCallId: "audit-hidden-read", toolName: "read",
    content: [text(hiddenResult)], isError: false, timestamp: 3 });
  f.reply([{ type: "toolCall", id: "fixture-visible-read", name: "read", arguments: { path: visiblePath } }], "toolUse");
  f.sessionManager.appendMessage({ role: "toolResult", toolCallId: "fixture-visible-read", toolName: "read",
    content: [text("A visible file result.")], isError: false, timestamp: 5 });
  f.reply("Long earlier synthetic activity. ".repeat(36));
  f.user("Newest synthetic objective.");
  f.reply("Recent synthetic activity. ".repeat(36));
  f.sessionManager.appendCustomEntry(DELETED_BLOCK_ENTRY, { version: 1, entryId: toolOwner, blockIndex: 1 });
  const session = await f.open();
  const result = await session.compact();
  assert.equal(tokenization.length, 4);
  assert.equal(summaries, 1);
  assert.ok(tokenization.every((capture) => !JSON.stringify(capture).includes(hiddenPath)));
  assert.ok(tokenization.every((capture) => !JSON.stringify(capture).includes(hiddenResult)));
  assert.ok(!result.details.continuity.restoration.text.includes(hiddenPath));
  assert.ok(!result.details.readFiles.includes(hiddenPath));
  assert.ok(result.details.readFiles.includes(visiblePath));
  assert.ok(!result.summary.includes(hiddenPath));
  const reopened = f.reopen();
  assert.ok(!reopened.buildSessionContext().messages.find((entry) => entry.role === "compactionSummary")?.summary.includes(hiddenPath));
  const projected = await projectSimpleOpenAICompletions(radiance, {
    messages: convertToLlm(compactionRequestMessages(reopened.buildSessionContext().messages, { sessionManager: reopened, model: radiance })),
  }, { apiKey: "synthetic", reasoning: "high", maxTokens: 128 });
  assert.ok(!JSON.stringify(projected.messages).includes(hiddenPath));
});

test("automatic compaction uses the destination estimate after changing models", { skip: !available, timeout: 8_000 }, async (t) => {
  const f = await fixture(t, () => assert.fail("model transport must stay idle"), { selectedModel: secondModel, autoCompaction: true });
  f.user("A short synthetic question.");
  const oldReply = { ...assistant(model, "A short answer.", 2), usage: { ...usage, input: 30_000, totalTokens: 30_004 } };
  f.sessionManager.appendMessage(oldReply);
  const session = await f.open();
  assert.equal(session._getAutoCompactionReason(oldReply), undefined);
  assert.equal(session._getAutoCompactionReason({ ...oldReply, model: secondModel.id, provider: secondModel.provider }), "threshold");
});
