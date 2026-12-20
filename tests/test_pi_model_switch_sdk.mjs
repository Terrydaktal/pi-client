import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import installModelSwitch from "../integrations/pi/qwen-model-switch.mjs";

const root = process.env.QWEN_TEST_PI_ROOT ??
  join(homedir(), ".local/share/qwen-r9700/pi/0.84.2/node_modules/@earendil-works");
const sessionSource = join(root, "pi-coding-agent/dist/core/agent-session.js");
const patchInstalled = existsSync(sessionSource) && readFileSync(sessionSource, "utf8").includes("emitBeforeModelSelect");
const load = (name) => import(pathToFileURL(join(root, name)));

const sdkSource = join(root, "pi-coding-agent/dist/core/sdk.js");
const newSessionInstalled = existsSync(sdkSource) && readFileSync(sdkSource, "utf8").includes("newSessionModel");

test("native /new records the resident or fallback model before session start and retains GPU ownership", {
  skip: !process.env.QWEN_TEST_PI_ROOT && !newSessionInstalled, timeout: 15000,
}, async (t) => {
  assert.ok(newSessionInstalled);
  const { createAgentSessionRuntime, createAgentSessionServices, createAgentSessionFromServices } =
    await load("pi-coding-agent/dist/core/agent-session-runtime.js");
  const { SettingsManager } = await load("pi-coding-agent/dist/core/settings-manager.js");
  const { SessionManager } = await load("pi-coding-agent/dist/core/session-manager.js");
  const { InteractiveMode } = await load("pi-coding-agent/dist/modes/interactive/interactive-mode.js");
  const { initTheme } = await load("pi-coding-agent/dist/modes/interactive/theme/theme.js");
  initTheme("dark", false);
  const cwd = await mkdtemp(join(tmpdir(), "pi-new-model-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const legacy = { provider: "qwen-r9700", id: "qwen3.8", name: "legacy", api: "openai-completions",
    reasoning: true, input: ["text"], contextWindow: 8192, maxTokens: 1024 };
  const native = { ...legacy, provider: "qwen4-r9700", id: "qwen4-35b-a3b-uncensored", baseUrl: "http://127.0.0.1:18084/v1" };
  const settingsManager = SettingsManager.inMemory({ defaultProvider: legacy.provider, defaultModel: legacy.id });
  const models = [legacy, native];
  const modelRuntime = { getModel: (provider, id) => models.find((model) => model.provider === provider && model.id === id),
    refresh: async () => ({ errors: new Map() }), checkAuth: async () => true, getError: () => undefined,
    settleCredentialWrites: async () => {} };
  const calls = [];
  const handoff = {};
  let report;
  const extension = (pi) => installModelSwitch(pi, {
    launcher: "/mock/launcher", helper: "/mock/helper", handoff, newSessionAuto: true,
    legacyModel: `${legacy.provider}/${legacy.id}`, available: { qwen4: { provider: native.provider, modelId: native.id } },
    probeResident: async () => report, healthy: async () => true,
    requestQwen38: () => calls.push(["attach legacy supervisor"]),
    connect(_launcher, attachOnly, startIfIdle) {
      calls.push(["connect", attachOnly, startIfIdle]);
      const closed = Promise.withResolvers();
      return { ready: Promise.resolve(), closed: closed.promise, release: async (options) => {
        calls.push(["release", options?.keepBackend]); closed.resolve();
      } };
    },
  });
  const runtimeHost = await createAgentSessionRuntime(async (options) => {
    const services = await createAgentSessionServices({ ...options, modelRuntime, settingsManager,
      resourceLoaderOptions: { noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
        noContextFiles: true, extensionFactories: [extension] } });
    const created = await createAgentSessionFromServices({ ...options, services, model: legacy, tools: [] });
    return { ...created, services, diagnostics: services.diagnostics };
  }, { cwd, agentDir: cwd, sessionManager: SessionManager.inMemory(cwd) });
  t.after(() => runtimeHost.dispose());
  const bind = (session) => session.bindExtensions({ mode: "tui", onError: (error) => assert.fail(error.error) });
  runtimeHost.setRebindSession(bind);
  await bind(runtimeHost.session);
  const editor = { setText() {} };
  const mode = Object.assign(Object.create(InteractiveMode.prototype), {
    runtimeHost, editor, defaultEditor: editor, ui: { requestRender() {} }, chatContainer: { addChild() {} },
    clearStatusIndicator() {}, handleFatalRuntimeError(_message, error) { throw error; },
  });
  mode.setupEditorSubmitHandler();
  for (const [observation, expected] of [[{ backend: null, configured_backend: "qwen38" }, native],
    [{ backend: "qwen4" }, native], [{ backend: "qwen38" }, legacy]]) {
    report = observation;
    await editor.onSubmit("/new");
    assert.equal(runtimeHost.session.model, expected);
    assert.deepEqual(runtimeHost.session.sessionManager.getEntries().filter((e) => e.type === "model_change")
      .map((e) => [e.provider, e.modelId]), [[expected.provider, expected.id]]);
  }
  assert.deepEqual(calls, [["connect", false, true], ["release", true], ["attach legacy supervisor"]]);
  assert.equal(settingsManager.getDefaultModel(), legacy.id);

  // The runtime factory still supplies its original legacy CLI model on /resume.
  const saved = SessionManager.create(cwd, cwd);
  saved.appendModelChange(native.provider, native.id);
  saved.appendThinkingLevelChange("off");
  saved.appendMessage({ role: "user", content: "Saved prompt", timestamp: 1 });
  saved.appendMessage({ role: "assistant", provider: native.provider, model: native.id, api: native.api,
    content: [{ type: "text", text: "Saved response" }], stopReason: "stop", timestamp: 2 });
  const journal = saved.getSessionFile();
  const before = readFileSync(journal);
  calls.length = 0;
  await runtimeHost.switchSession(journal);
  assert.equal(runtimeHost.session.model, native);
  assert.deepEqual(calls, [["connect", true, false]]);
  assert.deepEqual(readFileSync(journal), before);
});

test("Pi model commands commit after backend readiness, with no competing request", {
  skip: !process.env.QWEN_TEST_PI_ROOT && !patchInstalled, timeout: 15000,
}, async (t) => {
  assert.ok(patchInstalled, "test runtime must have the model selection patch installed");
  const { createAgentSession } = await load("pi-coding-agent/dist/core/sdk.js");
  const { SettingsManager } = await load("pi-coding-agent/dist/core/settings-manager.js");
  const { SessionManager } = await load("pi-coding-agent/dist/core/session-manager.js");
  const { DefaultResourceLoader } = await load("pi-coding-agent/dist/core/resource-loader.js");
  const { InteractiveMode } = await load("pi-coding-agent/dist/modes/interactive/interactive-mode.js");
  const { initTheme } = await load("pi-coding-agent/dist/modes/interactive/theme/theme.js");
  const { streamSimple } = await load("pi-ai/dist/api/openai-completions.js");
  initTheme("dark", false);

  const directory = await mkdtemp(join(tmpdir(), "pi-model-switch-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const first = {
    id: "fixture-first", name: "First", provider: "fixture", api: "openai-completions",
    baseUrl: "http://fixture.invalid/v1", reasoning: true, input: ["text"], contextWindow: 8192, maxTokens: 1024,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const second = { ...first, id: "fixture-second", name: "Second", reasoning: false };
  const settingsManager = SettingsManager.inMemory({
    defaultProvider: first.provider, defaultModel: first.id, defaultThinkingLevel: "high",
    compaction: { enabled: false }, retry: { enabled: false },
  }, { projectTrusted: true });
  const manager = SessionManager.create(directory, join(directory, "sessions"));
  const before = [];
  const committed = [];
  let activate = () => undefined;
  let preparePrompt = () => undefined;
  const resourceLoader = new DefaultResourceLoader({
    cwd: directory, agentDir: directory, settingsManager, noExtensions: true, noSkills: true,
    noPromptTemplates: true, noThemes: true, noContextFiles: true,
    extensionFactories: [(pi) => {
      pi.on("before_model_select", async ({ model, previousModel, source }, ctx) => {
        before.push([model.id, previousModel.id, source]);
        assert.equal(ctx.model.id, previousModel.id);
        return activate(model);
      });
      pi.on("model_select", ({ model }, ctx) => {
        assert.equal(ctx.model.id, model.id);
        committed.push(model.id);
      });
      pi.on("before_agent_start", async () => { await preparePrompt(); });
    }],
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const requests = [];
  let sendResponse = async () => {};
  const response = async (url, options) => {
    assert.equal(String(url), "http://fixture.invalid/v1/chat/completions");
    requests.push(JSON.parse(options.body).model);
    await sendResponse();
    const frames = [
      { choices: [{ index: 0, delta: { content: "Synthetic response" }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    ];
    return new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n", {
      headers: { "Content-Type": "text/event-stream" },
    });
  };
  const modelRuntime = {
    getModel: (_provider, id) => [first, second].find((model) => model.id === id),
    getAvailableSnapshot: () => [first, second], refresh: async () => ({ errors: new Map() }),
    getError: () => undefined, hasConfiguredAuth: () => true, checkAuth: async () => true,
    isUsingOAuth: () => false, getAuth: async () => ({ auth: { apiKey: "fixture" }, env: {} }),
    streamSimple: (model, context, options) => streamSimple(model, context, { ...options, apiKey: "fixture", fetch: response }),
  };
  const { session } = await createAgentSession({
    cwd: directory, agentDir: directory, model: first, modelRuntime, settingsManager, resourceLoader, sessionManager: manager,
    tools: [], customTools: [], thinkingLevel: "high",
  });
  t.after(() => session.dispose());
  const errors = [];
  const statuses = [];
  await session.bindExtensions({ mode: "tui", onError: (error) => errors.push(error.error) });

  let picker;
  let pickerDone;
  let editorText;
  const editor = { setText: (value) => { editorText = value; } };
  const mode = Object.assign(Object.create(InteractiveMode.prototype), {
    runtimeHost: { session }, editor, defaultEditor: editor, ui: { requestRender() {} }, footer: { invalidate() {} },
    showSelector: (factory) => {
      pickerDone = Promise.withResolvers();
      picker = factory(pickerDone.resolve).component;
    },
    showError: (error) => errors.push(error), showStatus: (status) => statuses.push(status),
    updateEditorBorderColor() {}, checkDaxnutsEasterEgg() {}, maybeWarnAboutAnthropicSubscriptionAuth() {},
  });
  mode.setupEditorSubmitHandler();
  const modelEntries = () => manager.getEntries().filter((entry) => entry.type === "model_change").map((entry) => entry.modelId);
  const initialEntries = modelEntries();

  // Native /model without an argument still uses the Pi selector, but the picker
  // cannot save defaults or issue another selection while activation is pending.
  const pickerEntered = Promise.withResolvers();
  const pickerActivation = Promise.withResolvers();
  activate = () => { pickerEntered.resolve(); return pickerActivation.promise; };
  await editor.onSubmit("/model");
  picker.handleSelect(second);
  await pickerEntered.promise;
  picker.handleSelect(first);
  picker.handleInput("\x1b");
  assert.equal(session.model.id, first.id);
  assert.equal(session.thinkingLevel, "high");
  assert.equal(settingsManager.getDefaultModel(), first.id);
  assert.deepEqual(modelEntries(), initialEntries);
  assert.deepEqual(committed, []);
  await editor.onSubmit("draft while the model loads");
  assert.equal(editorText, "draft while the model loads");
  await assert.rejects(session.prompt("racing request"), /Wait for model selection/);
  await assert.rejects(session.compact(), /Wait for model selection/);
  await assert.rejects(session.sendCustomMessage({ customType: "test", content: "trigger" }, { triggerTurn: true }), /Wait for model selection/);
  assert.deepEqual(requests, []);
  pickerActivation.resolve({ error: "fixture backend declined the model" });
  await pickerDone.promise;
  assert.deepEqual(errors, ["fixture backend declined the model"]);
  assert.deepEqual(before, [[second.id, first.id, "set"]]);
  assert.deepEqual(modelEntries(), initialEntries);

  // Exact /model argument uses the same gate and only now writes both defaults
  // and the session log, with thinking settings reclamped after commit.
  activate = () => undefined;
  await editor.onSubmit(`/model ${second.id}`);
  assert.equal(session.model.id, second.id);
  assert.equal(settingsManager.getDefaultModel(), second.id);
  assert.equal(session.thinkingLevel, "off");
  assert.deepEqual(modelEntries(), [...initialEntries, second.id]);
  assert.deepEqual(committed, [second.id]);
  assert.equal(statuses.at(-1), `Model: ${second.id}`);

  activate = () => { throw new Error("fixture cycle launch failed"); };
  await mode.cycleModel("forward");
  assert.equal(errors.at(-1), "fixture cycle launch failed");
  assert.equal(session.model.id, second.id);
  assert.equal(settingsManager.getDefaultModel(), second.id);
  assert.deepEqual(modelEntries(), [...initialEntries, second.id]);
  assert.deepEqual(before.at(-1), [first.id, second.id, "cycle"]);

  // Switching during asynchronous prompt preflight or a provider response is
  // rejected before touching the backend or redirecting either request.
  const promptEntered = Promise.withResolvers();
  const promptContinue = Promise.withResolvers();
  const responseEntered = Promise.withResolvers();
  const responseContinue = Promise.withResolvers();
  preparePrompt = () => { promptEntered.resolve(); return promptContinue.promise; };
  sendResponse = () => { responseEntered.resolve(); return responseContinue.promise; };
  const attempts = before.length;
  const prompt = session.prompt("synthetic prompt");
  await promptEntered.promise;
  await assert.rejects(session.setModel(first), /Wait for the current request/);
  promptContinue.resolve();
  await responseEntered.promise;
  await assert.rejects(session.cycleModel(), /Wait for the current request/);
  assert.equal(before.length, attempts);
  responseContinue.resolve();
  await prompt;
  assert.deepEqual(requests, [second.id]);

  activate = () => undefined;
  await mode.cycleModel("backward");
  assert.equal(session.model.id, first.id);
  assert.equal(settingsManager.getDefaultModel(), first.id);
  assert.deepEqual(modelEntries(), [...initialEntries, second.id, first.id]);
  assert.deepEqual(committed, [second.id, first.id]);

  const reopened = SessionManager.open(manager.getSessionFile());
  assert.equal(reopened.buildSessionContext().model.modelId, first.id);
  assert.deepEqual(reopened.getEntries().filter((entry) => entry.type === "model_change").map((entry) => entry.modelId), modelEntries());

  // Reselecting the same ID can still recover its backend. Scoped cycling also
  // uses the hook while preserving Pi's explicit scoped thinking preference.
  await editor.onSubmit(`/model ${first.id}`);
  assert.deepEqual(before.at(-1), [first.id, first.id, "set"]);
  assert.deepEqual(committed, [second.id, first.id]);
  session.setScopedModels([{ model: first, thinkingLevel: "low" }, { model: second }]);
  await session.cycleModel();
  const scoped = await session.cycleModel();
  assert.equal(scoped.model.id, first.id);
  assert.equal(scoped.thinkingLevel, "low");
  assert.equal(scoped.isScoped, true);
  assert.deepEqual(before.at(-1), [first.id, second.id, "cycle"]);
});
