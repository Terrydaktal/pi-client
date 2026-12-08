import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { actionReceipts } from "../integrations/pi/qwen-action-receipts.mjs";

const sdk = process.env.QWEN_TEST_PI_ROOT ?? join(homedir(), ".local/share/qwen-r9700/pi/0.84.2/node_modules/@earendil-works");
const modulePath = name => pathToFileURL(join(sdk, name));
const sessionModule = "pi-coding-agent/dist/core/session-manager.js";
const payload = "SYNTHETIC_EXTERNAL_EFFECT";
const marker = "completed-effect.txt";

async function childFixture(directory) {
  process.env.PI_OFFLINE = "1";
  process.env.PI_CODING_AGENT_DIR = directory;
  globalThis.fetch = () => assert.fail("unexpected network in fixture");
  const { createAgentSession } = await import(modulePath("pi-coding-agent/dist/core/sdk.js"));
  const { DefaultResourceLoader } = await import(modulePath("pi-coding-agent/dist/core/resource-loader.js"));
  const { SettingsManager } = await import(modulePath("pi-coding-agent/dist/core/settings-manager.js"));
  const { SessionManager } = await import(modulePath(sessionModule));
  const { AssistantMessageEventStream } = await import(modulePath("pi-ai/dist/utils/event-stream.js"));
  const model = { id: "action-fixture", name: "Synthetic action test", provider: "fixture", api: "openai-completions",
    baseUrl: "http://fixture.invalid/v1", reasoning: false, input: ["text"], contextWindow: 8192, maxTokens: 1024,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const manager = SessionManager.create(directory, join(directory, "sessions"));
  const settingsManager = SettingsManager.inMemory({ defaultTools: ["write", "edit_file"],
    compaction: { enabled: false }, retry: { enabled: false } }, { projectTrusted: true });
  const resourceLoader = new DefaultResourceLoader({ cwd: directory, agentDir: directory, settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    additionalExtensionPaths: [resolve("integrations/pi/qwen-action-receipts.mjs")] });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  let observed = false, blocked = false, sent = false;
  function ready() {
    if (observed && blocked && !sent) {
      sent = true;
      process.send({ journal: manager.getSessionFile() });
    }
  }
  const customTools = [{
    name: "edit_file", label: "Synthetic blocking edit", description: "Test fixture",
    parameters: { type: "object", properties: {} },
    async execute() {
      await writeFile(join(directory, "sibling-effect.txt"), payload);
      blocked = true;
      ready();
      return new Promise(() => {});
    },
  }];
  let requests = 0;
  const modelRuntime = { getModel: () => model, getAvailableSnapshot: () => [model], hasConfiguredAuth: () => true,
    isUsingOAuth: () => false, getAuth: async () => ({ auth: { apiKey: "fixture" }, env: {} }),
    streamSimple() {
      assert.equal(requests++, 0, "the fixture must stop before another provider call");
      const message = { role: "assistant", api: model.api, model: model.id, provider: model.provider,
        timestamp: Date.now(), usage: { ...model.cost, totalTokens: 0, cost: { ...model.cost, total: 0 } }, stopReason: "toolUse",
        content: [
          { type: "toolCall", id: "finished-write", name: "write", arguments: { path: marker, content: payload } },
          { type: "toolCall", id: "held-edit", name: "edit_file", arguments: {} },
        ] };
      const stream = new AssistantMessageEventStream();
      stream.push({ type: "start", partial: { ...message, content: [] } });
      stream.push({ type: "done", reason: "toolUse", message });
      stream.end();
      return stream;
    },
  };
  const { session } = await createAgentSession({ cwd: directory, agentDir: directory, model, modelRuntime,
    settingsManager, resourceLoader, sessionManager: manager, customTools });
  await session.bindExtensions({ uiContext: { notify() {}, setStatus() {}, setWidget() {} } });
  session.subscribe(event => {
    if (event.type === "tool_execution_end" && event.toolCallId === "finished-write") {
      assert.equal(event.isError, false);
      observed = true;
      ready();
    }
  });
  process.on("message", () => {});
  await session.prompt("Run the synthetic parallel tools.");
}

if (process.argv[2] === "--action-receipts-fixture") {
  await childFixture(process.argv[3]);
} else {
  test("reopen distinguishes an observed tool result from a sibling killed after its effect", {
    skip: !existsSync(modulePath(sessionModule)), timeout: 12_000,
  }, async t => {
    const directory = await mkdtemp(join(tmpdir(), "pi-action-receipt-test-"));
    const child = fork(import.meta.filename, ["--action-receipts-fixture", directory], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
    const exited = once(child, "exit");
    let errors = "";
    child.stderr.on("data", bytes => { errors += bytes; });
    t.after(async () => {
      child.kill("SIGKILL");
      await exited;
      await rm(directory, { recursive: true, force: true });
    });
    const [{ journal }] = await Promise.race([
      once(child, "message", { signal: AbortSignal.timeout(8_000) }),
      exited.then(() => assert.fail(`fixture exited before the parallel batch was ready: ${errors}`)),
    ]);
    assert.equal(await readFile(join(directory, marker), "utf8"), payload);
    assert.equal(await readFile(join(directory, "sibling-effect.txt"), "utf8"), payload);
    child.kill("SIGKILL");
    assert.deepEqual(await exited, [null, "SIGKILL"]);

    const { SessionManager } = await import(modulePath(sessionModule));
    const reopened = SessionManager.open(journal);
    assert.deepEqual(reopened.getEntries().filter(entry => entry.message?.role === "toolResult"), []);
    const attempts = actionReceipts(reopened.getEntries());
    assert.deepEqual(attempts.map(({ tool, outcome }) => [tool, outcome]), [
      ["write_file", "returned"], ["edit_file", "unknown"],
    ]);
    assert.equal(new Set(attempts.map(attempt => attempt.attemptId)).size, 2);
    const receipts = reopened.getEntries().filter(entry => entry.customType === "qwen-action-receipt-v1");
    assert.equal(receipts.length, 3);
    assert.ok(receipts.every(entry => !JSON.stringify(entry.data).includes(payload)));
    const modelContext = JSON.stringify(reopened.buildSessionContext().messages);
    assert.ok(attempts.every(attempt => !modelContext.includes(attempt.attemptId)));
  });
}
