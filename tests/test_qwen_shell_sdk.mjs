import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const sdk = process.env.QWEN_TEST_PI_ROOT ?? join(homedir(), ".local/share/qwen-r9700/pi/0.84.2/node_modules/@earendil-works");
const imported = (path) => import(pathToFileURL(join(sdk, path)));
const textOf = (result) => result.content.map((part) => part.text).join("");

test("installed Linux Pi runs the packaged run_shell_command through its tool registry", {
  skip: process.platform !== "linux" || !existsSync(join(sdk, "pi-coding-agent/dist/core/sdk.js")), timeout: 30000,
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "qwen-shell-sdk-"));
  const cwd = join(dir, "workspace"), subdir = join(cwd, "directory with spaces"), agentDir = join(dir, "agent");
  await Promise.all([mkdir(subdir, { recursive: true }), mkdir(agentDir)]);
  const overrides = { PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", TMPDIR: dir, GIT_PAGER: "fixture-pager" };
  const previous = Object.fromEntries(Object.keys(overrides).map((name) => [name, process.env[name]]));
  Object.assign(process.env, overrides);
  t.after(async () => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    await rm(dir, { recursive: true, force: true });
  });
  t.mock.method(globalThis, "fetch", () => assert.fail("unexpected network request in offline shell fixture"));
  const { createAgentSession } = await imported("pi-coding-agent/dist/core/sdk.js");
  const { SettingsManager } = await imported("pi-coding-agent/dist/core/settings-manager.js");
  const { DefaultResourceLoader } = await imported("pi-coding-agent/dist/core/resource-loader.js");
  const { SessionManager } = await imported("pi-coding-agent/dist/core/session-manager.js");
  const { validateToolArguments } = await imported("pi-ai/dist/utils/validation.js");
  const settingsManager = SettingsManager.inMemory({
    defaultTools: ["bash"], shellPath: "/bin/bash", shellCommandPrefix: "export TEST_SETTING=from-session",
    compaction: { enabled: false }, retry: { enabled: false },
  }, { projectTrusted: true });
  const naming = process.env.QWEN_TEST_PI_NAMING ?? resolve(sdk, "../../../desktop/current/integrations/pi/qwen-tool-names.ts");
  assert.ok(existsSync(naming), "installed desktop release includes its naming extension");
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true,
    noThemes: true, noContextFiles: true, additionalExtensionPaths: [naming],
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const model = { id: "shell-fixture", name: "Shell fixture", provider: "qwen-r9700", api: "openai-completions",
    baseUrl: "http://fixture.invalid/v1", reasoning: false, input: ["text"], contextWindow: 32768, maxTokens: 8192,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const modelRuntime = { getModel: () => model, getAvailableSnapshot: () => [model], hasConfiguredAuth: () => true,
    isUsingOAuth: () => false, getAuth: async () => ({ auth: { apiKey: "fixture" }, env: {} }),
    streamSimple: () => assert.fail("unexpected inference in offline shell fixture") };
  const manager = SessionManager.inMemory(cwd);
  const { session } = await createAgentSession({ cwd, agentDir, settingsManager, resourceLoader, model, modelRuntime,
    excludeTools: ["read", "bash", "edit", "write", "grep", "find", "ls"], sessionManager: manager });
  t.after(async () => {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
  });
  await session.bindExtensions({ uiContext: { notify() {}, setWidget() {}, setStatus() {}, setWorkingMessage() {} } });
  const tool = session.agent.state.tools.find((candidate) => candidate.name === "run_shell_command");
  assert.ok(tool, "canonical shell tool is active");
  let callId = 0;
  const invoke = (args, signal, update) => {
    const validated = validateToolArguments(tool, { name: tool.name, arguments: args });
    return tool.execute(`shell-fixture-${++callId}`, validated, signal, update);
  };

  await t.test("schema, per-call cwd, settings, session environment and clean stdout", async () => {
    assert.ok(tool.parameters.properties.job_action);
    await assert.rejects(invoke({}), /command is required/);
    for (const name of ["idle_timeout", "timeout"]) assert.throws(() => invoke({ command: "true", [name]: -1 }));
    const result = await invoke({ cwd: "directory with spaces", idle_timeout: 0, timeout: 0,
      command: 'printf "%s\\n" "$PWD" "$TEST_SETTING" "$PI_SESSION_ID" "$GIT_PAGER"' });
    assert.equal(textOf(result), [subdir, "from-session", manager.getSessionId(), "fixture-pager", ""].join("\n"));
    assert.deepEqual(result.details.shellExit, { code: 0, outcome: "exited" });
    assert.equal(textOf(await invoke({ command: "pwd" })), `${cwd}\n`);
    assert.equal(textOf(await invoke({ command: "pwd", cwd: subdir })), `${subdir}\n`);
    await assert.rejects(invoke({ command: "true", cwd: "missing" }), /Working directory/);
    settingsManager.setShellCommandPrefix("export TEST_SETTING=updated");
    assert.equal(textOf(await invoke({ command: 'printf "%s" "$TEST_SETTING"' })), "updated");
  });

  await t.test("background jobs leave Pi free, page sanitized output and support waiting or cancelling", async () => {
    const { details: started } = await invoke({
      mode: "background",
      command: "printf '😀x\\n'; printf '\\033[31mwarn\\033[0m\\n' >&2; while [[ ! -e release ]]; do sleep 0.03; done; printf 'end'",
    });
    const job_id = started.job_id;
    assert.equal(started.status, "running");
    assert.equal((await invoke({ job_action: "wait", job_id, wait_timeout: 0 })).details.status, "running");
    let status = started;
    for (let attempt = 0; attempt < 100 && status.stderr_bytes === 0; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      status = (await invoke({ job_action: "status", job_id })).details;
    }
    assert.equal(status.stderr_bytes, 5);
    const first = await invoke({ job_action: "output", job_id, max_bytes: 4 });
    assert.match(textOf(first), /\[stdout\]\n😀\n\[stderr\]\nwarn$/);
    assert.deepEqual([first.details.next_stdout_offset, first.details.next_stderr_offset], [4, 4]);
    await invoke({ command: "touch release" });
    const settled = await invoke({ job_action: "wait", job_id, wait_timeout: 3 });
    assert.equal(settled.details.status, "completed");
    assert.equal(settled.details.exit_code, 0);
    const next = await invoke({ job_action: "output", job_id, stdout_offset: 4, stderr_offset: 4 });
    assert.match(textOf(next), /\[stdout\]\nx\nend/);
    assert.equal(next.details.has_more, false);
    const failed = await invoke({ mode: "background", command: "exit 7" });
    assert.equal((await invoke({ job_action: "wait", job_id: failed.details.job_id })).details.exit_code, 7);
    const running = await invoke({ mode: "background", command: "exec sleep 60" });
    assert.equal((await invoke({ job_action: "cancel", job_id: running.details.job_id })).details.status, "cancelled");
  });

  await t.test("managed preflight prevents partial execution and pipeline failure reaches shellExit", async () => {
    await assert.rejects(invoke({ command: 'touch marker\ncat <<EOF\nmissing terminator' }), /syntax warning|heredoc/);
    assert.equal(existsSync(join(cwd, "marker")), false);
    await assert.rejects(invoke({ command: 'bash -c "exit 7" | tail -n 4' }), (error) => {
      assert.match(error.message, /Pipeline stage 1 exited with code 7/);
      assert.deepEqual(error.shellResultDetails.shellExit, { code: 7, outcome: "exited" });
      return true;
    });
    assert.equal(textOf(await invoke({ command: "yes | head -n 1" })), "y\n");
  });

  await t.test("streaming previews and final errors retain stderr, partial output and interruption kind", async () => {
    const timeoutFailure = (kind) => (error) => {
      assert.match(error.message, /\[stderr\]\npartial receipt[\s\S]*Command timed out/);
      assert.equal(error.shellResultDetails.shellExit.outcome, "timeout");
      assert.equal(error.shellResultDetails.shellExit.timeoutKind, kind);
      return true;
    };
    const command = "printf 'partial receipt\\n' >&2; exec sleep 8";
    const controller = new AbortController();
    const updates = [];
    const aborted = invoke({ command }, controller.signal, (result) => {
      updates.push(textOf(result));
      if (textOf(result).includes("partial receipt")) controller.abort();
    });
    await Promise.all([
      assert.rejects(aborted, (error) => {
        assert.match(error.message, /partial receipt[\s\S]*Command aborted/);
        assert.equal(error.shellResultDetails.shellExit.outcome, "aborted");
        return true;
      }),
      assert.rejects(invoke({ command, timeout: 0.3, idle_timeout: 0 }), timeoutFailure("wall")),
      assert.rejects(invoke({ command, timeout: 0, idle_timeout: 0.3 }), timeoutFailure("idle")),
    ]);
    assert.ok(updates.some((text) => text.includes("[stderr]\npartial receipt")));
  });

  await t.test("overflow delivers a clean bounded preview and readable private full logs", async () => {
    const result = await invoke({ command: [
      "printf '\\033[31mBEGIN\\033[0m\\n'",
      "printf '%060000d' 0",
      "printf '\\nEND\\n'",
      "printf 'wait\\rready\\n' >&2",
    ].join("\n") });
    assert.match(textOf(result), /\[stdout\]\nBEGIN[\s\S]*truncated[\s\S]*END\n\[stderr\]\nready/);
    assert.doesNotMatch(textOf(result), /\x1b|wait\r/);
    const { fullOutputPath, qwenShellOutput, truncation } = result.details;
    assert.equal(truncation.truncated, true);
    assert.equal(fullOutputPath, qwenShellOutput.rawPath);
    const raw = await readFile(fullOutputPath);
    assert.ok(raw.includes(Buffer.from("\x1b[31mBEGIN\x1b[0m")));
    assert.ok(raw.includes(Buffer.from("wait\rready")));
    assert.equal((await stat(fullOutputPath)).mode & 0o777, 0o600);
    assert.equal(await readFile(qwenShellOutput.textPath, "utf8"),
      "[stdout]\nBEGIN\n" + "0".repeat(60000) + "\nEND\n[stderr]\nready\n");
  });
});
