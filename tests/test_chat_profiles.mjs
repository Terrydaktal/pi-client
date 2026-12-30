import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { backendConnection } from "../integrations/pi/backend-connection.mjs";
import { buildChatRegistry, desktopPresets, managedChats } from "../integrations/pi/pi-backends.mjs";

const data = name => JSON.parse(readFileSync(new URL("../integrations/pi/" + name, import.meta.url)));
const catalog = data("managed-chats.json");
const lifecycle = process.env.QWEN_PI_BACKEND_LIFECYCLE
  ? JSON.parse(readFileSync(process.env.QWEN_PI_BACKEND_LIFECYCLE, "utf8")) : data("backend-lifecycle.json");
const restricted = { access: "chat-only", label: "Fixture relay", port: 18080 };
const profiles = structuredClone(lifecycle.backends);
for (const worker of Object.values(profiles)) {
  if (worker.adapter === "radiance-legacy") worker.chatAdapter = "aimgr-chat";
}

test("older desktop profiles inherit only a matching model's missing context limit", () => {
  const old = structuredClone(lifecycle.backends);
  delete old.qwen4.release;
  delete old.qwen4.contextWindow;
  const read = () => buildChatRegistry(catalog, old, backendConnection());
  assert.equal(read().get(old.qwen4.provider).capabilities.contextWindow, catalog.qwen4.contextWindow);
  assert.equal(old.qwen4.contextWindow, undefined);
  old.qwen4.contextWindow = catalog.qwen4.contextWindow + 1;
  assert.throws(read, /Invalid managed chat configuration/);
  delete old.qwen4.contextWindow;
  old.qwen4.model = "another-model";
  assert.throws(read, /Invalid managed chat configuration/);
});

test("both transports register the same providers and models, including new workers", () => {
  const next = structuredClone(catalog.glimmer);
  next.provider = "another-provider";
  next.engine = "future.engine";
  next.preset.models[0].id = "new-id";
  const models = { ...catalog, another: next };
  const direct = buildChatRegistry(models, lifecycle.backends, backendConnection());
  const relay = buildChatRegistry(models, profiles, backendConnection(restricted));
  assert.deepEqual([...relay.keys()], [...direct.keys()]);
  assert.equal(relay.size, managedChats.size + 1);
  for (const [provider, entry] of direct) {
    const remote = relay.get(provider);
    assert.equal(remote.id, entry.id);
    assert.deepEqual(remote.baseUrls, ["http://127.0.0.1:18080/v1"]);
    for (const key of ["managedBackend", "managedLabel", "contextWindow", "continuousUsage",
      "toolOutputGuidance", "toolAnnouncementRecovery"]) {
      assert.equal(remote.capabilities[key], entry.capabilities[key], provider + " " + key);
    }
    for (const key of ["answerPriority", "telemetry", "cachePreview", "compaction", "tokenizer"]) {
      assert.ok(remote.capabilities[key], provider + " " + key);
    }
  }
  for (const port of [0, "18080", 65536]) assert.throws(() => backendConnection({ ...restricted, port }));
  assert.throws(() => backendConnection({ ...restricted, access: "admin" }));
  assert.throws(() => buildChatRegistry(models, lifecycle.backends, backendConnection(restricted)));
});

test("desktop gateway models can open and resume without a Radiance service profile",
  { skip: !process.env.QWEN_TEST_PI_ROOT }, t => {
    const dir = mkdtempSync(join(tmpdir(), "pi-gateway-start-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: desktopPresets }));
    const clientProfile = fileURLToPath(new URL("../", import.meta.url));
    const cli = join(process.env.QWEN_TEST_PI_ROOT, "pi-coding-agent/dist/bundle/cli.js");
    const script = join(clientProfile, "launchers/radiance/scripts/pi-session-launch-model.mjs");
    for (const [provider, preset] of Object.entries(desktopPresets)) {
      const modelId = preset.models[0].id;
      const session = join(dir, "session.jsonl");
      writeFileSync(session, [
        { type: "session", version: 3, id: "test", cwd: dir },
        { type: "model_change", id: "a", parentId: null, provider, modelId },
      ].map(row => JSON.stringify(row)).join("\n") + "\n");
      for (const options of [{ "--model": provider + "/" + modelId }, { "--session": session }]) {
        const result = spawnSync(process.execPath, [script], {
          cwd: dir, encoding: "utf8", input: JSON.stringify({ cli, clientProfile, options }),
          env: { ...process.env, PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1" },
        });
        assert.equal(result.status, 0, result.stderr);
        const launch = JSON.parse(result.stdout);
        assert.equal(launch.backend, "other", provider);
        assert.equal(launch.unavailableSavedModel, false);
        if (options["--session"]) assert.deepEqual(launch.savedModel, { provider, modelId });
      }
    }
  });

test("chat-only launch replays the same rendered-card, status, cache, rate and compaction tests", t => {
  const dir = mkdtempSync(join(tmpdir(), "pi-launch-contract-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "lifecycle.json");
  writeFileSync(path, JSON.stringify({ ...lifecycle, connection: restricted, backends: profiles }));
  const env = { ...process.env, QWEN_PI_BACKEND_LIFECYCLE: path, NODE_DISABLE_COLORS: "1" };
  delete env.FORCE_COLOR;
  delete env.NODE_TEST_CONTEXT;
  const pattern = ["Relay standard chat status", "relay shows the serving model", "shared cache footer",
    "Qwen4 generation line", "uses a single structured checkpoint", "Pi updates message and tool receipts",
    "installed stream renders", "gateway streams request"].join("|");
  const child = spawnSync(process.execPath, ["--test", "--test-reporter=spec", "--test-name-pattern=" + pattern,
    ...["radiance_backend", "qwen4_telemetry", "aimgr_models", "qwen_progress", "qwen_stock_compaction",
      "transport_diagnostics_sdk"].map(name => "tests/test_" + name + ".mjs")],
    { cwd: new URL("../", import.meta.url), env, encoding: "utf8", timeout: 60000 });
  const report = child.stdout + child.stderr;
  assert.equal(child.status, 0, report);
  assert.match(report, /✔ Relay standard chat status/);
  assert.match(report, /✔ relay shows the serving model/);
  const relay = buildChatRegistry(catalog, profiles, backendConnection(restricted));
  for (const [provider, entry] of relay) {
    if (env.QWEN_TEST_PI_ROOT) {
      assert.ok(report.includes("✔ Pi updates message and tool receipts while streaming and persists final timings (" + provider + ")"), report);
    }
    if (entry.capabilities.telemetry === "usage-stream") {
      assert.ok(report.includes("✔ shared cache footer · " + provider), report);
      assert.ok(report.includes("✔ Qwen4 generation line from streamed rounds · " + provider), report);
      if (env.QWEN_TEST_PI_ROOT) {
        assert.ok(report.includes("✔ stock /compact uses a single structured checkpoint for " + provider), report);
        assert.ok(report.includes("✔ installed stream renders the Qwen4 rate, round and acceptance line (" + provider + " · " + entry.baseUrls[0] + ")"), report);
      }
    }
  }
});

test("installed TUI accepts the exact-session restart and preserves the draft",
  { skip: !process.env.QWEN_TEST_PI_ROOT }, () => {
    const entry = join(process.env.QWEN_TEST_PI_ROOT, "pi-coding-agent/dist/bundle/cli.js");
    const result = spawnSync("python3", ["-IB", "-m", "unittest", "discover", "-s", "tests",
      "-p", "test_pi_restart_control.py"], {
      cwd: new URL("../", import.meta.url), encoding: "utf8", timeout: 25000,
      env: { ...process.env, PI_RESTART_CONTROL_TEST_ENTRY: entry },
    });
    const report = result.stdout + result.stderr;
    assert.equal(result.status, 0, report);
    assert.match(report, /Ran 1 test in .*\s+OK\s*$/);
  });
