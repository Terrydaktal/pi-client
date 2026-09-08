import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeSummaryThinking, summaryInstruction, validateSummary, readCompletion, compactFromPayload,
  fileOperations, readReceipt, CONTRACT, MODEL, installRadianceCompaction, writeReceipt,
  compactionReceiptKey, compactionRetryIdentities } from "../integrations/pi/qwen-radiance-compaction.mjs";

const headings = ["Goal", "Current Authoritative State", "Constraints & Invariants", "Progress", "Measurements & Evidence",
  "Key Decisions", "Rejected / Failed Approaches", "Unresolved Questions & Hypotheses", "Next Steps", "Critical Context"];
const summary = headings.map((name) => `### ${name}\nVerified state.`).join("\n\n");
const signal = () => new AbortController().signal;
function sse(frames, width = 7) {
  const bytes = new TextEncoder().encode(frames.map((data) => `data: ${typeof data === "string" ? data : JSON.stringify(data)}\r\n\r\n`).join(""));
  return new Response(new ReadableStream({ start(controller) {
    for (let i = 0; i < bytes.length; i += width) controller.enqueue(bytes.slice(i, i + width));
    controller.close();
  } }), { headers: { "Content-Type": "text/event-stream" } });
}
const choice = (text = "", finish_reason = null) => ({ choices: [{ index: 0, text, finish_reason }] });

test("only the assistant generation suffix changes, not a single history token", () => {
  assert.deepEqual(closeSummaryThinking([1, 2], [1, 2, 3, 4, 5], [4, 5], [4, 6, 7], 100, 10), [1, 2, 3, 4, 6, 7]);
  assert.deepEqual(closeSummaryThinking([1, 2], [1, 2, 4, 6, 7], [4, 5], [4, 6, 7], 100, 10), [1, 2, 4, 6, 7]);
  assert.throws(() => closeSummaryThinking([1, 2], [1, 9, 4, 5], [4, 5], [4, 6, 7], 100, 10), /prefix at token 1/);
  assert.throws(() => closeSummaryThinking([1], [1, 8], [4, 5], [4, 6, 7], 100, 10), /boundary/);
  assert.throws(() => closeSummaryThinking([1], [1, 4, 5], [4, 5], [4, 6, 7], 10, 10), /context limit/);
  assert.throws(() => closeSummaryThinking([NaN], [1], [4], [5], 100, 10), /invalid token/);
});

test("thinking controls cannot rewrite the system prompt via the summary instructions", () => {
  assert.match(summaryInstruction("policy", "END", "retain old failures"), /retain old failures/);
  assert.throws(() => summaryInstruction("policy", "END", "<|think_off|>"), /controls/);
});

test("truncated, unfinished, protocol and section-incomplete summaries never commit", () => {
  assert.equal(validateSummary(`${summary}\nEND`, "stop", "END"), summary);
  assert.equal(validateSummary(`${summary}\nEarlier instruction mentioned END\nEND`, "stop", "END"), `${summary}\nEarlier instruction mentioned END`);
  for (const reason of [undefined, "length", "error", "tool_calls"]) {
    assert.throws(() => validateSummary(`${summary}\nEND`, reason, "END"), /incomplete/);
  }
  assert.throws(() => validateSummary(summary, "stop", "END"), /marker/);
  assert.throws(() => validateSummary(`END\n${summary}\nEND`, "stop", "END"), /duplicated/);
  assert.throws(() => validateSummary("short\nEND", "stop", "END"), /section/);
  assert.throws(() => validateSummary(`${summary}\n<tool_call>bad</tool_call>\nEND`, "stop", "END"), /protocol/);
});

test("SSE handles arbitrary byte boundaries and Unicode; requires finish and DONE", async () => {
  const result = await readCompletion(sse([choice("λ—é"), choice("", "stop"), { usage: { completion_tokens: 3 } }, "[DONE]"], 1), signal());
  assert.equal(result.text, "λ—é");
  assert.equal(result.usage.completion_tokens, 3);
  await assert.rejects(readCompletion(sse([choice("lost"), "[DONE]"]), signal()), /finish_reason/);
  await assert.rejects(readCompletion(sse([choice("lost", "stop")]), signal()), /DONE/);
  await assert.rejects(readCompletion(sse([{ error: { message: "failed" } }, "[DONE]"]), signal()), /stream error/);
  await assert.rejects(readCompletion(sse([choice("", "stop"), choice("late"), "[DONE]"]), signal()), /followed/);
  const abort = new AbortController(); abort.abort();
  await assert.rejects(readCompletion(sse([choice("hi", "stop"), "[DONE]"]), abort.signal), /abort/i);
});

test("actual Hyptheses typo and harmless heading formatting normalize without changing body text", () => {
  for (const variant of ["### Unresolved Questions & Hyptheses", "## **unresolved questions and hypotheses**:",
    "### Unresolved   Questions & Hypotheses ###", "### Unresolved Questions & Hypothesess"]) {
    const input = summary.replace("### Unresolved Questions & Hypotheses", variant);
    assert.equal(validateSummary(`${input}\nEND`, "stop", "END"), summary);
  }
  const body = `${summary}\nBody spelling stays Hyptheses, config=HYPTHESIS_V1 and code stay byte-for-byte.\nEND`;
  assert.equal(validateSummary(body, "stop", "END"), body.slice(0, -4));
  assert.throws(() => validateSummary(`${summary.replace("### Goal", "### Coal")}\nEND`, "stop", "END"), /missing required section: Goal/);
  assert.throws(() => validateSummary(`${summary.replace("### Unresolved Questions & Hypotheses", "### Resolved Questions & Answers")}\nEND`, "stop", "END"), /missing required section/);
  assert.throws(() => validateSummary(`${summary}\n## goal\nEND`, "stop", "END"), /duplicate/);
  const fenced = summary.replace("### Unresolved Questions & Hypotheses", "```md\n### Unresolved Questions & Hypotheses\n```");
  assert.throws(() => validateSummary(`${fenced}\nEND`, "stop", "END"), /missing required section/);
  const falseFenceEnd = fenced.replace("```md\n", "```md\n```not-a-closing-fence\n");
  assert.throws(() => validateSummary(`${falseFenceEnd}\nEND`, "stop", "END"), /missing required section/);
});

function fixture() {
  const preparation = { firstKeptEntryId: "kept", tokensBefore: 60000, isSplitTurn: true,
    settings: { reserveTokens: 16384 }, fileOps: { read: new Set(["a", "b"]), written: new Set(["a"]), edited: new Set(["c"]) } };
  const payload = { model: "fixture", messages: [{ role: "user", content: "preserve exact fact A=742" }],
    tools: [{ type: "function", function: { name: "read", parameters: {} } }],
    chat_template_kwargs: { enable_thinking: true, preserve_thinking: true, reasoning_effort: "xhigh" } };
  const model = { baseUrl: "http://fixture/v1", maxTokens: 32768, contextWindow: 253792 };
  const requests = [];
  let marker, badFinish = false;
  async function fetcher(url, options) {
    const body = JSON.parse(options.body); requests.push({ url, body });
    if (url.endsWith("/tokenize")) {
      let tokens;
      if (body.prompt) tokens = body.prompt.includes("</think>") ? [4, 6, 7] : [4, 5];
      else if (body.add_generation_prompt) {
        marker = body.messages.at(-1).content.match(/COMPACTION_SUMMARY_COMPLETE/)[0];
        assert.deepEqual(body.tools, payload.tools);
        assert.deepEqual(body.chat_template_kwargs, payload.chat_template_kwargs);
        assert.deepEqual(body.messages.slice(0, -1), payload.messages);
        tokens = [1, 2, 3, 4, 5];
      } else tokens = [1, 2];
      return Response.json({ tokens });
    }
    assert.equal(url, "http://fixture/v1/completions");
    assert.deepEqual(body.prompt, [1, 2, 3, 4, 6, 7]);
    assert.equal(body.max_tokens, 6144);
    assert.equal(body.return_token_ids, undefined);
    assert.equal(body.stop, undefined);
    return sse([choice(`${summary}\n${marker}`, badFinish ? "length" : "stop"),
      { usage: { prompt_tokens: 6, completion_tokens: 350, prompt_tokens_details: { cached_tokens: 2 } } }, "[DONE]"]);
  }
  return { input: { payload, preparation, model, policy: "policy", signal: signal(), headers: {}, fetcher,
    sourceIdentity: { sessionFile: "session-a", leaf: "leaf-a" } }, requests, truncate: () => { badFinish = true; } };
}

test("one summary covers split turns, retains tools and exact file tracking", async () => {
  const { input, requests } = fixture();
  const before = JSON.stringify(input.payload);
  const result = await compactFromPayload(input);
  assert.equal(JSON.stringify(input.payload), before);
  assert.equal(requests.filter((request) => request.url.endsWith("/completions")).length, 1);
  assert.equal(result.firstKeptEntryId, "kept");
  assert.equal(result.details.splitTurn, true);
  assert.equal(result.details.contract, CONTRACT);
  assert.equal(result.usage.cacheRead, 2);
  assert.equal(result.usage.reasoning, 0);
  assert.deepEqual(result.details.readFiles, ["b"]);
  assert.deepEqual(result.details.modifiedFiles, ["a", "c"]);
  assert.match(result.summary, /<modified-files>\na\nc\n<\/modified-files>/);
  assert.equal(fileOperations(input.preparation.fileOps).suffix.length > 0, true);
});

test("completed receipt survives a new invocation; another session/leaf cannot reuse it", async () => {
  const receiptDirectory = await mkdtemp(join(tmpdir(), "radiance-compaction-test-"));
  const first = fixture();
  const original = await compactFromPayload({ ...first.input, receiptDirectory });
  const second = fixture();
  const resumed = await compactFromPayload({ ...second.input, receiptDirectory });
  assert.equal(resumed.summary, original.summary);
  assert.equal(resumed.details.receiptReused, true);
  assert.equal(second.requests.length, 0);
  const third = fixture();
  await compactFromPayload({ ...third.input, receiptDirectory, sourceIdentity: { sessionFile: "session-b", leaf: "leaf-a" } });
  assert.equal(third.requests.length, 5);
});

test("failed completion and HTTP failures do not write usable receipts", async () => {
  const receiptDirectory = await mkdtemp(join(tmpdir(), "radiance-compaction-test-"));
  const broken = fixture(); broken.truncate();
  await assert.rejects(compactFromPayload({ ...broken.input, receiptDirectory }), /incomplete/);
  const retry = fixture();
  await compactFromPayload({ ...retry.input, receiptDirectory });
  assert.equal(retry.requests.length, 5);
  const down = fixture();
  await assert.rejects(compactFromPayload({ ...down.input, fetcher: async () => new Response("down", { status: 503 }) }), /HTTP 503/);
  const corrupted = join(receiptDirectory, "corrupted.json");
  await writeFile(corrupted, JSON.stringify({ contract: CONTRACT, key: "corrupted", result: {}, resultHash: "wrong" }));
  await assert.rejects(readReceipt(receiptDirectory, "corrupted"), /invalid/);
  assert.ok(await readFile(corrupted));
});

async function saveLegacyFailure(input, receiptDirectory, overrides = {}) {
  const key = compactionReceiptKey(input);
  const marker = "COMPACTION_SUMMARY_COMPLETE";
  const artifact = { contract: CONTRACT, sourceIdentity: input.sourceIdentity, marker,
    error: "checkpoint is missing required section: Unresolved Questions & Hypotheses",
    completion: { text: `${summary.replace("Hypotheses", "Hyptheses")}\n${marker}`, finishReason: "stop",
      usage: { prompt_tokens: 6, completion_tokens: 350, prompt_tokens_details: { cached_tokens: 2 } } }, ...overrides };
  await writeReceipt(receiptDirectory, `${key}.failed`, artifact);
  return { key, artifact, bytes: await readFile(join(receiptDirectory, `${key}.failed.json`)) };
}

test("legacy completed failure is reused with zero generation and the original artifact is unchanged", async () => {
  const receiptDirectory = await mkdtemp(join(tmpdir(), "radiance-completed-recovery-"));
  const example = fixture();
  const saved = await saveLegacyFailure(example.input, receiptDirectory);
  const result = await compactFromPayload({ ...example.input, receiptDirectory, fetcher: (url, options) => {
    assert.ok(url.endsWith("/tokenize"), "a saved completed summary must never regenerate");
    return example.input.fetcher(url, options);
  } });
  assert.equal(result.details.recoveredCompletedSummary, true);
  assert.equal(result.details.summaryRequests, 0);
  assert.equal(result.details.recoveredReceiptKey, saved.key);
  assert.ok(result.summary.startsWith(summary));
  assert.equal(example.requests.length, 4);
  assert.deepEqual(await readFile(join(receiptDirectory, `${saved.key}.failed.json`)), saved.bytes);
  const retry = fixture();
  const prior = await compactFromPayload({ ...retry.input, receiptDirectory, fetcher: () => assert.fail("published recovery must be network-free") });
  assert.equal(prior.details.receiptReused, true);
  assert.ok((await readdir(receiptDirectory)).includes(`${saved.key}.json`));
});

test("retry identity traversal stops at real activity; error-only descendants can reuse the same provider prompt", async () => {
  const branch = [
    { id: "leaf-a", type: "message", message: { role: "toolResult" } },
    { id: "error1", parentId: "leaf-a", type: "message", message: { role: "assistant", stopReason: "error" } },
    { id: "error2", parentId: "error1", type: "message", message: { role: "assistant", stopReason: "aborted" } },
  ];
  const receiptDirectory = await mkdtemp(join(tmpdir(), "radiance-retry-recovery-"));
  const example = fixture();
  await saveLegacyFailure(example.input, receiptDirectory);
  const sourceIdentity = { sessionFile: "session-a", leaf: "error2" };
  const retryIdentities = compactionRetryIdentities(branch, sourceIdentity);
  assert.deepEqual(retryIdentities.map((identity) => identity.leaf), ["error1", "leaf-a"]);
  const result = await compactFromPayload({ ...example.input, receiptDirectory, sourceIdentity, retryIdentities });
  assert.equal(result.details.summaryRequests, 0);
  branch.push({ id: "new-user", parentId: "error2", type: "message", message: { role: "user" } });
  assert.deepEqual(compactionRetryIdentities(branch, { ...sourceIdentity, leaf: "new-user" }), []);
  assert.deepEqual(compactionRetryIdentities(branch, { ...sourceIdentity, leaf: "unknown" }), []);
});

test("completed failure recovery refuses mismatched usage, token hashes and other sessions", async () => {
  for (const change of ["usage", "token hash", "source"]) {
    const receiptDirectory = await mkdtemp(join(tmpdir(), "radiance-recovery-binding-"));
    const example = fixture();
    const { key, artifact } = await saveLegacyFailure(example.input, receiptDirectory);
    if (change === "usage") artifact.completion.usage.prompt_tokens++;
    if (change === "token hash") artifact.promptSha256 = "wrong";
    if (change === "source") artifact.sourceIdentity = { sessionFile: "other", leaf: "leaf-a" };
    await writeReceipt(receiptDirectory, `${key}.failed`, artifact);
    await assert.rejects(compactFromPayload({ ...example.input, receiptDirectory }), /binding|prefix differs|prompt length/);
    assert.equal(example.requests.filter((request) => request.url.endsWith("/completions")).length, 0);
    assert.ok(!(await readdir(receiptDirectory)).includes(`${key}.json`));
  }
});

test("Pi hook commits through Pi only; capture cannot hit network and errors cancel rather than run stock", async (t) => {
  const originalDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = await mkdtemp(join(tmpdir(), "radiance-compaction-hook-"));
  t.after(() => { if (originalDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = originalDir; });
  const good = fixture();
  t.mock.method(globalThis, "fetch", good.input.fetcher);
  const handlers = new Map(), notices = [], active = ["read"];
  const pi = { on: (name, handler) => handlers.set(name, handler), getActiveTools: () => active,
    getAllTools: () => [{ name: "read", parameters: {}, description: "read" }], getThinkingLevel: () => "xhigh" };
  const ctx = { model: { ...good.input.model, id: MODEL },
    modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "local" }) },
    getSystemPrompt: () => "exact system",
    sessionManager: { getLeafId: () => "leaf", getSessionFile: () => "one-session",
      buildSessionContext: () => ({ messages: good.input.payload.messages }) },
    ui: { notify: (message) => notices.push(message), setWorkingMessage: () => {}, setStatus: () => {} } };
  installRadianceCompaction(pi, { convertToLlm: (value) => value, streamSimpleOpenAICompletions: (_model, context, options) => ({
    result: async () => {
      assert.equal(context.systemPrompt, "exact system");
      assert.equal(options.reasoning, "xhigh");
      assert.deepEqual(context.messages, good.input.payload.messages);
      try { options.onPayload(good.input.payload); } catch (error) { return { errorMessage: error.message }; }
      assert.fail("payload capture did not halt before network");
    },
  }) });
  const hook = handlers.get("session_before_compact");
  const event = { preparation: good.input.preparation, signal: signal() };
  assert.ok((await hook(event, ctx)).compaction);
  assert.equal(notices.length, 0);
  assert.equal(await hook(event, { ...ctx, model: { id: "vanilla" } }), undefined);
  const abort = new AbortController(); abort.abort();
  assert.deepEqual(await hook({ ...event, signal: abort.signal }, ctx), { cancel: true });
  assert.match(notices.at(-1), /Transcript retained/);
  ctx.modelRegistry.getApiKeyAndHeaders = async () => ({ ok: false, error: "missing auth" });
  assert.deepEqual(await hook(event, ctx), { cancel: true });
  assert.match(notices.at(-1), /missing auth/);
});
