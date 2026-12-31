// Run against the exact profile and installed SDK selected for publication.
// The source tests stay on the build host. No session, GPU or credentials needed.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { run } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const script = fileURLToPath(import.meta.url);
const root = dirname(dirname(script));
const read = path => JSON.parse(readFileSync(path, "utf8"));
const [release = root, sdk = process.env.QWEN_TEST_PI_ROOT, mode] = process.argv.slice(2);
const integration = resolve(release, "integrations/pi");
const lifecycle = read(join(integration, "backend-lifecycle.json"));

function verify() {
  if (!sdk) throw new Error("Specify the installed @earendil-works SDK directory");
  const version = read(join(integration, "client-manifest.json")).sdk.version;
  assert.equal(read(join(sdk, "pi-coding-agent/package.json")).version, version, "wrong SDK version");
  const dir = mkdtempSync(join(tmpdir(), "pi-chat-tests-"));
  try {
    mkdirSync(join(dir, "integrations"));
    symlinkSync(integration, join(dir, "integrations/pi"));
    symlinkSync(join(root, "launchers"), join(dir, "launchers"));
    mkdirSync(join(dir, "tests"));
    copyFileSync(join(root, "tests/test_pi_restart_control.py"), join(dir, "tests/test_pi_restart_control.py"));
    // An Opsec overlay rewrites the loopback port and legacy adapter.
    // Replay its real relay profile alongside the unmodified desktop transport.
    const desktop = lifecycle.connection ? read(join(root, "integrations/pi/backend-lifecycle.json")) : lifecycle;
    assert.equal(desktop.connection, undefined);
    const relay = structuredClone(lifecycle);
    if (!relay.connection) {
      relay.connection = { access: "chat-only", port: 18080, label: "Opsec relay" };
      for (const profile of Object.values(relay.backends)) {
        if (profile.adapter === "radiance-legacy") profile.chatAdapter = "aimgr-chat";
      }
    }
    for (const [transport, config] of Object.entries({ desktop, relay })) {
      const path = join(dir, transport + ".json");
      writeFileSync(path, JSON.stringify(config));
      const result = spawnSync(process.execPath, [script, resolve(release), resolve(sdk), transport], {
        cwd: dir, timeout: 90000, stdio: ["ignore", "inherit", "inherit"],
        env: { AIMGR_GATE_STREAMS: process.env.AIMGR_GATE_STREAMS, AIMGR_GATE_MODE: transport, HOME: dir, PATH: process.env.PATH, PI_OFFLINE: "1", UV_OFFLINE: "1",
          PI_CODING_AGENT_DIR: join(dir, transport), QWEN_PI_BACKEND_LIFECYCLE: path,
          QWEN_TEST_PI_ROOT: resolve(sdk), NODE_DISABLE_COLORS: "1" },
      });
      if (result.status !== 0) throw result.error ?? new Error(transport + " chat compatibility failed");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function replay() {
  const { managedChats, verifyManagedChats, desktopPresets } = await import(pathToFileURL(join(integration, "pi-backends.mjs")));
  const relay = mode === "relay";
  const selected = read(process.env.QWEN_PI_BACKEND_LIFECYCLE);
  const source = join(root, "launchers/radiance/integrations/pi");
  const providers = structuredClone(desktopPresets);
  for (const profile of Object.values(selected.backends)) {
    const name = profile.modelFile ?? "models-radiance-public-clean-snapshot.json";
    const folder = resolve(release) === root || (lifecycle.connection && !relay) ? source : integration;
    providers[profile.provider] = read(join(folder, name)).providers[profile.provider];
  }
  if (relay) {
    assert.equal(selected.connection?.port, 18080);
    for (const preset of Object.values(providers)) preset.baseUrl = "http://127.0.0.1:18080/v1";
  }
  for (const [name, entry] of managedChats) {
    const preset = providers[entry.provider ?? name];
    if (preset && entry.baseUrls && !entry.baseUrls.includes(preset.baseUrl)) {
      throw new Error("Pi backend profiles differ for " + name + ". Check the configured API port.");
    }
  }
  verifyManagedChats(providers);
  const plan = new Map();
  function check(file, name) {
    const path = "tests/test_" + file + ".mjs";
    if (!plan.has(path)) {
      copyFileSync(join(root, path), path);
      plan.set(path, new Set());
    }
    plan.get(path).add(name);
  }
  check("task_plan_state", "task plan advertises portable arrays and enforces uniqueness before applying edits");
  check("task_plan_state", "advertised action schemas survive the pinned provider transport and validate in Pi");
  check("chat_parity", "each registered chat uses a reviewed capability set and resolves its actual provider");
  check("chat_parity", "managed chat spinners agree at each transition for identical measurements");
  check("chat_parity", "managed transcript rows agree across receipt schedules, interruption and replay");
  check("chat_parity", "shared checkpoint progress agrees for stream and native measurements");
  check("pi_streaming_render", "all transcript block pairs share one spacing policy in both renderers");
  check("pi_streaming_render", "wrapped totals separate consecutive assistant blocks across streaming, replay and hidden reasoning");
  check("pi_streaming_render", "wrapped provider errors have one clear row between attempts, the retry summary and the next prompt");
  check("radiance_priority", "managed streams require confirmed preemption before enabling priority two");
  check("aimgr_models", "only unavailable engine features with an explicit explanation can be waived");
  check("radiance_backend", "backend status and details use one read-only snapshot and respect chat-only transport");
  check("radiance_backend", "Muse shows its engine between backend and model on desktop and relay");
  check("radiance_backend", "backend shows only the resident model and its engine when another chat model is selected");
  check("radiance_backend", "Qwen3.8 suppresses the configured engine for a conflicting build");
  check("radiance_backend", "engine, upstream engine and adapter stay separate across native and future workers");
  check("qwen_cache_residency", "cache tiers count each token once, in order of fastest available restore");
  check("transport_diagnostics_sdk", "a queued user message keeps its count and the tool result shows the shared prompt time");
  check("transport_diagnostics_sdk", "the installed SDK exposes actual query prefill before the first answer text");
  check("transport_diagnostics_sdk", "Pi updates message and tool receipts while streaming and persists final timings (future-managed)");
  check("qwen_response_metrics", "completed backend boundaries update live block counts and persist exact metrics");
  check("pi_footer", "installed footer uses the same layout and provider-scoped cache readings for every model");
  check("chat_profiles", "installed TUI accepts the exact-session restart and preserves the draft");
  check("pi_client_commands", "external restart is exact-session, idle-only and preserves the unsent editor");
  check("pi_client_commands", "restart anchors the selected older branch without changing model context");
  check("qwen4_telemetry", (relay ? "relay" : "aimgr") + " shows the serving model instead of a Qwen connection and cache failure");
  if (!relay) {
    check("aimgr_models", "the send check and footer agree on ambiguous, changing and conflicting manager evidence");
    check("aimgr_models", "brief telemetry gaps keep the footer steady while submission still checks readiness");
    check("qwen4_telemetry", "working message shows only this chat's native prompt, output and cache reuse");
    check("qwen4_telemetry", "continuous usage drives the same exact counts and decode timing before and between content chunks");
    check("radiance_backend", "a new GPU worker shares the display and suppresses conflicting stats");
    check("radiance_backend", "backend measurements follow the resident model and active stage across engines");
    check("radiance_backend", "native /backend status distinguishes a stopped model from an unreachable API");
    check("qwen4_telemetry", "streamed reasoning keeps its phase until a positive native output count arrives");
    check("qwen_stock_compaction", "Qwen4 compaction pins native progress to the current isolated summary request");
    check("chat_profiles", "both transports register the same providers and models, including new workers");
    check("chat_profiles", "desktop gateway models can open and resume without a Radiance service profile");
    check("aimgr_models", "/load rejects busy, unconfirmed and incorrectly routed responses");
    check("radiance_priority", "native priority uses authenticated control and scopes stock compaction to the whole answer");
    check("radiance_priority", "priority is saved per chat and owns the whole answer including tools");
    check("radiance_connection", "real Pi SDK restores a saved chat offline and gates both normal and custom compaction requests");
    check("radiance_compaction", "Pi hook verifies native compaction and uses the local checkpoint on backend failure");
    check("qwen_progress", "generation telemetry adds the current round and three-second acceptance without polling the GPU");
    check("qwen_stock_compaction", "stock /compact filters its structured checkpoint inputs and persists the result and timing");
  }
  assert.ok(managedChats.size, "No managed chat models");
  const catalog = read(join(integration, "managed-chats.json"));
  for (const [provider, entry] of managedChats) {
    check("aimgr_models", "managed selection and status for " + provider);
    check("pi_footer", "managed model status renders once with consistent colours and ordering for " + provider);
    check("pi_streaming_render", provider + " renders the same block backgrounds, spacing and timings during streaming and replay");
    check("transport_diagnostics_sdk", "Pi updates message and tool receipts while streaming and persists final timings (" + provider + ")");
    if (process.env.AIMGR_GATE_STREAMS && catalog[entry.worker].preset) {
      check("transport_diagnostics_sdk", "gateway receipts for " + entry.worker);
    }
    const engine = catalog[entry.worker].engine;
    const expected = engine === "systemd-fleet" ? "native-stats" :
      engine === "radiance-legacy" && !relay ? "radiance-phase-feed" : "usage-stream";
    assert.equal(entry.capabilities.telemetry, expected, provider + " telemetry");
    // Derive the required replays from the registration, independently of
    // Pi's runtime decision. A standalone checkpoint alone cannot prove reuse.
    if (expected !== "radiance-phase-feed") {
      const progress = catalog[entry.worker].promptProgress !== false;
      for (const scenario of expected === "native-stats" || progress ? ["warm", "cold"] : ["standalone"]) {
        check("qwen_stock_compaction", `managed /compact ${entry.worker} ${scenario} through the installed provider`);
      }
    }
    if (expected === "usage-stream") {
      check("qwen_progress", "live token counts and throughput for " + provider);
      check("radiance_priority", "request priority follows saved chats for " + provider);
      assert.ok(entry.baseUrls?.length, provider);
      for (const url of entry.baseUrls) {
        const key = provider + " · " + url;
        check("aimgr_models", "shared cache footer · " + key);
        check("qwen_stock_compaction", "stock /compact uses a single structured checkpoint for " + provider + " via " + url);
        check("qwen_progress", "Qwen4 generation line from streamed rounds · " + key);
        check("transport_diagnostics_sdk", "installed stream renders the Qwen4 rate, round and acceptance line (" + key + ")");
      }
    }
    for (const [feature, reason] of Object.entries(entry.capabilities.limitations)) {
      console.error(mode, provider, feature, "unavailable —", reason);
    }
  }
  // Require positive results by file and test identity. A missing, renamed,
  // filtered, skipped or TODO test is never a successful qualification.
  const names = [...plan.values()].flatMap(set => [...set]);
  const patterns = names.map(name => new RegExp("^" + name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$"));
  let failed = false;
  for await (const { type, data } of run({ files: [...plan.keys()], concurrency: 4, testNamePatterns: patterns })) {
    if (type === "test:fail" || type === "test:stderr") {
      console.error(data.message ?? data.details?.error ?? data.name);
      if (type === "test:fail") failed = true;
    }
    if (type === "test:pass" && !data.skip && !data.todo && data.nesting === 0) {
      plan.get("tests/" + data.file?.split("/").at(-1))?.delete(data.name);
    }
  }
  const missing = [...plan.values()].flatMap(set => [...set]);
  if (failed || missing.length) throw new Error(mode + " required checks did not pass: " + missing.join(", "));
  console.error(mode, names.length, "checks passed for", [...managedChats.keys()].join(", "));
}

if (mode) {
  assert.ok(["desktop", "relay"].includes(mode) && process.cwd() === process.env.HOME &&
    process.env.QWEN_PI_BACKEND_LIFECYCLE === join(process.cwd(), mode + ".json"));
  await replay();
}
else verify();
