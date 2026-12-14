import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { connect } from "node:net";
import clientCommands from "../integrations/pi/qwen-client-commands.mjs";
import { clearCompactionProgress, startCompactionProgress } from "../integrations/pi/qwen-radiance-compaction-progress.mjs";

const sdkRoot = process.env.QWEN_TEST_PI_ROOT ?? join(homedir(), ".local/share/qwen-r9700/pi/0.84.2/node_modules/@earendil-works");
const { SessionManager } = await import(pathToFileURL(join(sdkRoot, "pi-coding-agent/dist/core/session-manager.js")));

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "pi-client-restart-"));
  const request = join(directory, "request.json");
  const restore = join(directory, "restore.json");
  const env = { QWEN_PI_BUILD_PROFILE_FILES: process.env.QWEN_PI_BUILD_PROFILE_FILES,
    QWEN_PI_RESTART_REQUEST: process.env.QWEN_PI_RESTART_REQUEST,
    QWEN_PI_RESTART_RESTORE: process.env.QWEN_PI_RESTART_RESTORE };
  process.env.QWEN_PI_RESTART_REQUEST = request;
  delete process.env.QWEN_PI_RESTART_RESTORE;
  delete process.env.QWEN_PI_BUILD_PROFILE_FILES;
  t.after(() => {
    handlers.get("session_shutdown")?.();
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(directory, { recursive: true, force: true });
  });
  const state = { editor: "", idle: true, pending: false };
  const notices = [], actions = [], commands = new Map(), handlers = new Map();
  const ctx = {
    mode: "tui",
    sessionManager: SessionManager.create(directory, directory),
    ui: {
      getEditorText: () => state.editor,
      setEditorText: (text) => { state.editor = text; },
      notify: (message) => notices.push(message),
    },
    isIdle: () => state.idle,
    hasPendingMessages: () => state.pending,
    abort: () => actions.push("abort"),
    shutdown: () => actions.push("shutdown"),
  };
  clientCommands({ registerCommand: (name, command) => commands.set(name, command),
    on: (name, handler) => handlers.set(name, handler),
    appendEntry: (name) => ctx.sessionManager.appendCustomEntry(name) });
  return { request, restore, state, ctx, notices, actions,
    restart: (args = "") => commands.get("restart").handler(args, ctx),
    exit: () => commands.get("exit").handler("", ctx),
    startup: (reason = "startup") => handlers.get("session_start")({ reason }, ctx) };
}

test("restart saves an unsaved chat with its original id, entries and private draft", (t) => {
  const f = fixture(t);
  const manager = f.ctx.sessionManager;
  manager.appendModelChange("qwen-r9700", "qwen3.8");
  manager.appendThinkingLevelChange("low");
  f.ctx.model = { provider: "qwen-r9700", id: "qwen3.8" };
  f.startup();
  f.ctx.model = { provider: "qwen4-r9700", id: "qwen4-35b-a3b-uncensored", apiKey: "private" };
  const session = manager.getSessionFile();
  const before = [manager.getHeader(), ...manager.getEntries()];
  assert.equal(existsSync(session), false);
  f.state.editor = "Draft with Unicode β\nsecond line\n";
  f.restart();
  assert.deepEqual(f.actions, ["shutdown"]);
  for (const file of [f.request, session]) assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(f.request, "utf8")), {
    session, draft: f.state.editor, model: { provider: f.ctx.model.provider, id: f.ctx.model.id }, api_key_provider: "qwen-r9700",
  });
  assert.equal(readFileSync(session, "utf8"), `${before.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
  assert.equal(SessionManager.open(session).getSessionId(), manager.getSessionId());
});

function exchange(path, value) {
  return new Promise((resolve, reject) => {
    const socket = connect(path);
    let bytes = "";
    socket.setTimeout(2000, () => socket.destroy(new Error("restart control timed out")));
    socket.on("error", reject);
    socket.on("connect", () => socket.end(`${JSON.stringify(value)}\n`));
    socket.on("data", (chunk) => { bytes += chunk; });
    socket.on("end", () => { try { resolve(JSON.parse(bytes)); } catch (error) { reject(error); } });
  });
}

test("external restart is exact-session, idle-only and preserves the unsent editor", async (t) => {
  const f = fixture(t);
  const profile = `${f.request}.py`;
  writeFileSync(profile, "# supervisor fixture", { mode: 0o600 });
  process.env.QWEN_PI_BUILD_PROFILE_FILES = JSON.stringify([profile]);
  f.startup();
  const path = `${f.request}.sock`;
  // Listening and chmod complete asynchronously, before the first client connects.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const identity = await exchange(path, { action: "probe" });
  assert.equal(identity.pid, process.pid);
  assert.equal(identity.session, f.ctx.sessionManager.getSessionFile());
  assert.match(identity.supervisor_fingerprint, /^[a-f0-9]{64}$/);
  for (const wrong of [{ pid: 1 }, { start_ticks: "0" }, { session: "/other" }, { supervisor_fingerprint: "0" }]) {
    assert.equal((await exchange(path, { ...identity, ...wrong, action: "restart" })).ok, false);
  }
  f.state.idle = false;
  assert.equal((await exchange(path, { ...identity, action: "restart" })).ok, false);
  assert.deepEqual(f.actions, []);
  f.state.idle = true;
  f.state.editor = "Unsent draft\nsecond line";
  assert.equal((await exchange(path, { ...identity, action: "restart" })).ok, true);
  assert.deepEqual(f.actions, ["shutdown"]);
  assert.equal(JSON.parse(readFileSync(f.request, "utf8")).draft, f.state.editor);
});

test("restart anchors the selected older branch without changing model context", (t) => {
  const f = fixture(t);
  const manager = f.ctx.sessionManager;
  manager.appendMessage({ role: "user", content: [{ type: "text", text: "Initial message" }], timestamp: 1 });
  const selected = manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "Selected answer" }], timestamp: 2 });
  manager.appendMessage({ role: "user", content: [{ type: "text", text: "Later question" }], timestamp: 3 });
  manager.branch(selected);
  const context = manager.buildSessionContext();
  f.restart("Another question\nA second line");
  assert.deepEqual(f.actions, ["shutdown"]);
  const reopened = SessionManager.open(manager.getSessionFile());
  assert.equal(reopened.getLeafEntry().parentId, selected);
  assert.equal(reopened.getEntries().length, 4);
  assert.deepEqual(reopened.buildSessionContext(), context);
  assert.equal(JSON.parse(readFileSync(f.request, "utf8")).draft, "Another question\nA second line");
});

test("restart leaves active work and draft in Pi and keeps /exit behavior", (t) => {
  const f = fixture(t);
  f.state.idle = false;
  f.restart("Draft while busy");
  assert.equal(f.state.editor, "Draft while busy");
  assert.match(f.notices.pop(), /finish/);
  f.state.idle = true;
  f.state.pending = true;
  f.restart();
  assert.match(f.notices.pop(), /finish/);
  f.state.pending = false;
  startCompactionProgress(f.ctx, { scheduler: {} });
  t.after(() => clearCompactionProgress(f.ctx));
  f.restart();
  assert.match(f.notices.pop(), /finish/);
  assert.deepEqual(f.actions, []);
  assert.equal(existsSync(f.request), false);
  f.exit();
  assert.deepEqual(f.actions, ["abort", "shutdown"]);
});

test("restart never overwrites a request file or starts shutdown if writing fails", (t) => {
  const f = fixture(t);
  writeFileSync(f.restore, "original", { mode: 0o600 });
  symlinkSync(f.restore, f.request);
  f.restart("Recoverable draft");
  assert.equal(f.state.editor, "Recoverable draft");
  assert.equal(readFileSync(f.restore, "utf8"), "original");
  assert.deepEqual(f.actions, []);
  assert.equal(existsSync(f.ctx.sessionManager.getSessionFile()), false);
});

test("interactive startup restores a draft once, only for its matching session", (t) => {
  const f = fixture(t);
  const session = f.ctx.sessionManager.getSessionFile();
  const draft = "Restored draft\nnext line";
  process.env.QWEN_PI_RESTART_RESTORE = f.restore;
  writeFileSync(f.restore, JSON.stringify({ session: `${session}.other`, draft }), { mode: 0o600 });
  f.startup("reload");
  assert.equal(process.env.QWEN_PI_RESTART_RESTORE, f.restore);
  f.startup();
  assert.match(f.notices.pop(), /different chat/);
  assert.equal(f.state.editor, "");
  assert.equal(existsSync(f.restore), true);
  assert.equal(process.env.QWEN_PI_RESTART_RESTORE, undefined);

  writeFileSync(f.restore, JSON.stringify({ session, draft }));
  process.env.QWEN_PI_RESTART_RESTORE = f.restore;
  f.startup();
  assert.equal(f.state.editor, draft);
  assert.equal(existsSync(f.restore), false);
  f.state.editor = "New draft";
  f.startup();
  assert.equal(f.state.editor, "New draft");
});
