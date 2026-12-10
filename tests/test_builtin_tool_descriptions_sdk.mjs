import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const sdk = join(process.env.QWEN_TEST_PI_ROOT ?? join(homedir(), ".local/share/qwen-r9700/pi/0.84.2/node_modules/@earendil-works"),
  "pi-coding-agent/dist/index.js");
const extension = fileURLToPath(new URL("../integrations/pi/pi-builtin-tool-descriptions.ts", import.meta.url));
const nativeNames = new Set(["read", "bash", "edit", "write", "grep", "find", "ls"]);

test("plain Pi changes only native tool descriptions on the provider request", {
  skip: !existsSync(sdk),
}, async t => {
  const { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } = await import(pathToFileURL(sdk));
  const cwd = await mkdtemp(join(tmpdir(), "pi-builtin-tools-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  t.mock.method(globalThis, "fetch", () => assert.fail("unexpected network request"));
  const model = { id: "fixture", name: "Fixture", provider: "fixture", api: "openai-completions",
    baseUrl: "http://fixture.invalid/v1", reasoning: false, input: ["text"], contextWindow: 8192, maxTokens: 512,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const customRead = { name: "read", label: "Custom read", description: "Provided by the SDK caller.",
    parameters: { type: "object", properties: {} }, execute: () => assert.fail("unexpected read") };
  for (const options of [{}, { noTools: "builtin" }, { noTools: "all" }, { tools: ["bash", "ls"], excludeTools: ["ls"] },
    { customTools: [customRead] }]) {
    const settingsManager = SettingsManager.inMemory({ shellPath: "/bin/bash", shellCommandPrefix: "export DESCRIPTION_FIXTURE=active" });
    const resourceLoader = new DefaultResourceLoader({ cwd, agentDir: cwd, settingsManager, noExtensions: true,
      noContextFiles: true, noThemes: true, noSkills: true, noPromptTemplates: true, additionalExtensionPaths: [extension] });
    await resourceLoader.reload();
    assert.deepEqual(resourceLoader.getExtensions().errors, []);
    const { session } = await createAgentSession({ cwd, agentDir: cwd, sessionManager: SessionManager.inMemory(cwd),
      settingsManager, resourceLoader, model, ...options });
    try {
      const before = session.getAllTools();
      const active = session.getActiveToolNames();
      const executors = session.agent.state.tools.map(tool => tool.execute);
      await session.bindExtensions({ uiContext: { notify() {} } });
      assert.deepEqual(session.getAllTools(), before);
      assert.deepEqual(session.getActiveToolNames(), active);
      assert.deepEqual(session.agent.state.tools.map(tool => tool.execute), executors);
      const customized = { tools: [{ type: "function", function: { name: "read", description: "Read a simulated workspace." } }] };
      assert.equal(await session.extensionRunner.emitBeforeProviderRequest(customized), customized);
      const functions = before.map(({ name, description, parameters }) => ({ name, description, parameters, strict: false }));
      const groups = [
        { tools: functions.map(fn => ({ type: "function", function: fn })) }, // OpenAI Chat, Mistral
        { tools: functions.map(fn => ({ type: "function", ...fn })) }, // OpenAI Responses
        { tools: functions.map(({ name, description, parameters }) => ({ name: name === "read" ? "Read" : name, description, input_schema: parameters })) },
        { config: { tools: [{ functionDeclarations: functions }] } }, // Gemini, Vertex
        { toolConfig: { tools: functions.map(fn => ({ toolSpec: fn })) } }, // Bedrock
      ];
      for (const payload of groups) {
        const prior = structuredClone(payload);
        const actual = await session.extensionRunner.emitBeforeProviderRequest(payload);
        assert.deepEqual(payload, prior, "the hook must leave caller-owned objects intact");
        // Replace just the expected descriptions in an independent copy and compare every field.
        const expected = structuredClone(payload);
        const leaves = request => request.config?.tools[0].functionDeclarations ?? request.toolConfig?.tools.map(group => group.toolSpec) ??
          request.tools.map(group => group.function ?? group);
        leaves(expected).forEach((leaf, i) => {
          if (!active.includes(before[i].name) || before[i].sourceInfo.source !== "builtin" || !nativeNames.has(before[i].name)) return;
          const description = leaves(actual)[i].description;
          assert.notEqual(description, before[i].description);
          leaf.description = description;
        });
        assert.deepEqual(actual, expected);
      }
      const bash = session.agent.state.tools.find(tool => tool.name === "bash");
      if (bash) {
        const result = await bash.execute("settings", { command: 'printf %s "$DESCRIPTION_FIXTURE"' });
        assert.equal(result.content[0].text, "active");
      }
    } finally {
      session.dispose();
    }
  }
});
