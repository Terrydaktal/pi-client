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
