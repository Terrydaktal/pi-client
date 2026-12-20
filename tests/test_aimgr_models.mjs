import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { workerFooter, readManager } from "../integrations/pi/aimgr-status.mjs";
import installModelSwitch from "../integrations/pi/qwen-model-switch.mjs";
import { managedBackend } from "../integrations/pi/qwen-radiance-connection.mjs";
import { loadChatWorker } from "../integrations/pi/aimgr-models.mjs";

import { backendConnection, connection, managedProfiles } from "../integrations/pi/backend-connection.mjs";
const relay = backendConnection({ access: "chat-only", port: 18080, label: "Fixture relay" });
const desktop = backendConnection();
const muse = { id: "muse-glimmer-1.5-30b-abliterated", provider: "glimmer-r9700" };
const qwen4 = { id: "qwen4-35b-a3b-uncensored", provider: "qwen4-r9700" };
const qwen38 = { id: "qwen3.8-27b-uncensored-mxfp4-public-snapshot-candidate", provider: "qwen-r9700" };

function loader(transport, request) {
  return model => loadChatWorker({ api: "openai-completions", baseUrl: transport.origin + "/v1", ...model }, request, transport);
}

test("desktop /load verifies the requested generic worker", async () => {
  const requests = [];
  const load = loader(desktop, async (url, options) => {
    requests.push([url, options.method, options.body]);
    return Response.json({ code: 0, report: { target: "glimmer" } });
  });
  await load(muse);
  assert.deepEqual(requests, [["http://127.0.0.1:18000/v1/manager/workers/glimmer/load", "POST", "{}"]]);
});

test("relay /load uses only the restricted model endpoint", async () => {
  for (const [model, target] of [[muse, "glimmer"], [qwen38, "qwen38"], [qwen4, "qwen4"]]) {
    const load = loader(relay, async (url, options) => {
      assert.equal(url, "http://127.0.0.1:18080/v1/chat/select");
      assert.deepEqual(JSON.parse(options.body), { model: model.id });
      assert.equal(options.redirect, "error");
      return Response.json({ code: 0, report: { target } });
    });
    await load(model);
  }
});

test("/load rejects busy, unconfirmed and incorrectly routed responses", async () => {
  const rejected = loader(relay, async () => Response.json({ error: "busy" }, { status: 409 }));
  await assert.rejects(rejected(muse), /busy/);
  const wrong = loader(desktop, async () => Response.json({ code: 0, report: { target: "qwen4" } }));
  await assert.rejects(wrong(muse), /not confirmed/);
  const bad = loader(relay, () => assert.fail("no request for an unexpected origin"));
  await assert.rejects(bad({ ...muse, baseUrl: "http://example.invalid" }), /profile/);
});

test("GPU labels reflect confirmed owners and lifecycle changes only", () => {
  const snapshot = { worker_status: {
    qwen4: { state: "offline" }, whisper: { device: "gpu", state: "ready" },
    glimmer: { device: "gpu", state: "parked" }, clip: { device: "cpu", state: "ready" },
  } };
  assert.equal(workerFooter(snapshot, "qwen4"), "Qwen4 inactive · GPU: Whisper");
  snapshot.worker_status.whisper.state = "offline";
  assert.equal(workerFooter(snapshot, "qwen4"), "Qwen4 unloaded");
  snapshot.worker_status.qwen4.state = "loading";
  assert.equal(workerFooter(snapshot, "qwen4"), "Qwen4 · Loading");
  snapshot.worker_status.qwen4.state = "ready";
  assert.equal(workerFooter(snapshot, "qwen4"), undefined);
  snapshot.draining = ["qwen4"];
  assert.equal(workerFooter(snapshot, "qwen4"), "Qwen4 · Draining");
});

test("stale manager samples never identify a GPU owner", async () => {
  const data = { schema: "urn:aimgr:telemetry:v1", observed_at_ms: Date.now() - 15000 };
  assert.equal(await readManager("http://127.0.0.1:18000", async () => Response.json(data)), undefined);
});
