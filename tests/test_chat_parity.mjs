// Compare the production extensions at their UI boundary with an identical
// request clock. Only the registered display name is removed from each line.
import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { managedChats, piBackendFor } from "../integrations/pi/pi-backends.mjs";
import progress from "../integrations/pi/qwen-progress.mjs";
import native from "../integrations/pi/qwen4-telemetry.mjs";
import metrics from "../integrations/pi/qwen-response-metrics.mjs";
import { PROMPT_PROGRESS } from "../integrations/pi/qwen-transport-diagnostics.mjs";

const timing = Symbol.for("qwen-r9700:tool-cycle-provider:v1");
const counts = Symbol.for("qwen-r9700:generated-block-tokens:v1");
const rounds = { last_round_ms: 25, acceptance_rate_3s: 0.5 };

// An added capability needs an explicit comparison rule. Worker metadata
// may vary. The implementation of each protocol is checked independently
// of the model name and of the gateway's self-reported capabilities.
const common = { continuousUsage: true, toolAnnouncementRecovery: true, toolOutputGuidance: true };
const protocols = {
  "systemd-fleet": { telemetry: "native-stats", answerPriority: "native-lease", cachePreview: "native-prefix", compaction: "stock" },
  "radiance-legacy": { telemetry: "radiance-phase-feed", answerPriority: "radiance-lease", cachePreview: "legacy-chat-cache", compaction: "checkpoint" },
  "aimgr-chat": { telemetry: "usage-stream", answerPriority: "request-queue", cachePreview: "measured-usage", compaction: "stock" },
};
const modelFor = entry => ({ provider: entry.provider, id: entry.id, api: "openai-completions",
  baseUrl: entry.baseUrls?.[0] ?? "http://127.0.0.1:18000/v1" });

test("each registered chat uses a reviewed capability set and resolves its actual provider", () => {
  const metadata = ["managedBackend", "managedLabel", "managedConnection", "progressLabel", "contextWindow",
    "managedRelease", "limitations", "tokenizer", "requireSupervisor", "preserveThinking", "promptProgress", "activeKv", "diskSnapshots"];
  for (const [key, entry] of managedChats) {
    const model = modelFor(entry);
    const profile = piBackendFor(model);
    assert.equal(profile, entry.capabilities, key);
    assert.equal(profile.managedBackend, entry.worker);
    const protocol = protocols[profile.managedConnection];
    assert.ok(protocol, "missing parity contract for " + profile.managedConnection);
    const behavior = Object.fromEntries(Object.entries(profile).filter(([name]) => !metadata.includes(name)));
    assert.deepEqual(behavior, { ...common, ...protocol }, key);
    assert.equal(profile.requireSupervisor === true, profile.telemetry === "radiance-phase-feed");
    assert.equal(profile.tokenizer.readCount({ input_tokens: -1, tokens: [-1] }), undefined);
    assert.equal(profile.tokenizer.readCount({ input_tokens: 3, tokens: [1, 2, 3] }), 3);
    assert.equal(piBackendFor({ ...model, api: "unrecognised" }), undefined);
  }
});

async function replay(t, entry, cache) {
  const { telemetry, progressLabel, limitations } = entry.capabilities;
  const model = modelFor(entry);
  const { provider } = model;
  let now = 1000, working, scheduler = { available: false, configured: false };
  const timers = new Set(), handlers = new Map(), trace = {};
  t.mock.method(performance, "now", () => now);
  t.mock.method(Date, "now", () => 1700000000000 + now);
  t.mock.method(globalThis, "setInterval", fn => { timers.add(fn); return fn; });
  t.mock.method(globalThis, "clearInterval", fn => timers.delete(fn));
  const ctx = { mode: "tui", model, getContextUsage: () => ({ tokens: 2048 }), isIdle: () => false,
    sessionManager: { getSessionId: () => "synthetic", getBranch: () => [] },
    ui: { setStatus() {}, setWorkingMessage: line => { working = line; } } };
  const pi = { registerCommand() {}, appendEntry() {}, on: (name, fn) => handlers.set(name, [...handlers.get(name) ?? [], fn]) };
  const stats = { model: entry.id, continuous_usage_stats: true, requests: [] };
  const fetchImpl = async url => {
    const path = new URL(url).pathname;
    if (path.endsWith("/stats")) return Response.json(stats);
    if (path.endsWith("/sessions")) return Response.json({ sessions: [] });
    throw new Error("unexpected request " + path);
  };
  progress(pi, { scheduler: { read: () => scheduler } });
  native(pi, { fetchImpl, pollMs: 0 });
  metrics(pi);
  function emit(name, event = {}) {
    let result;
    for (const fn of handlers.get(name) ?? []) result = fn(event, ctx) ?? result;
    return result;
  }
  const tick = async () => { for (const fn of timers) fn(); await settle(); };
  function capture(name) {
    assert.ok(working?.startsWith(progressLabel + " "), name + " " + working);
    trace[name] = working.slice(progressLabel.length + 1);
  }
  try {
    emit("session_start");
    await settle();
    emit("agent_start");
    const sent = emit("before_provider_request", { payload: { model: entry.id, stream: true } });
    await settle();
    assert.equal(sent.stream_options.continuous_usage_stats, true);
    const partial = { role: "assistant", provider, content: [], usage: { input: 2048 - cache, cacheRead: cache, cacheWrite: 0, output: 0 } };
    emit("message_start", { message: partial });
    const update = event => emit("message_update", { message: partial, assistantMessageEvent: { partial, ...event } });
    const row = { id: 1, session_id: sent.session_id, request_nonce: sent.coherence_request_nonce, prompt: 2048, cached: cache };
    if (telemetry === "native-stats") stats.requests.push(row);
    emit("after_provider_response");
    capture("open");
    if (entry.capabilities.promptProgress !== false) {
      for (const [elapsed, computed] of [[200, 1024], [700, 1536], [100, 1600]]) {
        now = elapsed === 100 ? 1800 : 1000 + elapsed;
        if (telemetry === "radiance-phase-feed") {
          scheduler = { available: true, phaseObservedAt: Date.now(), requestPhase: { phase: "prefill",
            request_id: "a".repeat(64), input_tokens: 2048, cached_tokens: cache, computed_tokens: computed,
            phase_elapsed_ms: elapsed, timings_ms: { prefill: elapsed } } };
        } else if (telemetry === "native-stats") {
          Object.assign(row, { state: "prefill", computed, output: 0, phase_elapsed_ms: elapsed });
        } else {
          update({ type: "usage_update", [PROMPT_PROGRESS]: { total: 2048, cache, processed: computed, time_ms: elapsed } });
        }
        await tick();
        capture("prefill" + elapsed);
      }
    }
    const statsFields = limitations.speculativeDecoding ? {} : rounds;
    scheduler = { available: true, requestPhase: { phase: "generate", request_id: "a".repeat(64), ...statsFields } };
    Object.assign(row, { state: "decode", computed: 2048, output: 1, round_interval_ms: statsFields.last_round_ms,
      acceptance_rate_3s: statsFields.acceptance_rate_3s });
    partial[timing] = { generationStats: statsFields };
    now = 2000;
    await tick();
    for (const [type, index, output, delta] of [
      ["thinking_delta", 0, 1, "Why"], ["thinking_delta", 0, 51, "?"],
      ["text_delta", 1, 101, "Hello"], ["text_delta", 1, 151, "!"],
    ]) {
      now = 2000 + (output - 1) * 10;
      partial.usage.output = output;
      const key = index === 0 ? "thinking" : "text";
      partial.content[index] ??= { type: key, [key]: "" };
      partial.content[index][key] += delta;
      update({ type, contentIndex: index, delta });
      update({ type: "usage_update", [counts]: index === 0 ? { reasoning: output } : { reasoning: 51, text: output - 51 } });
      capture("output" + output);
      assert.deepEqual(partial.qwenResponseMetrics?.blocks.map(b => b.index) ?? [], index === 0 ? [] : [0]);
    }
    const final = emit("message_end", { message: { ...partial, stopReason: "stop" } }).message;
    assert.deepEqual(final.qwenResponseMetrics.blocks.map(b => [b.tokens, b.elapsedMs]), [[51, 500], [100, 500]]);
    capture("finished");
    emit("tool_execution_start", { toolCallId: "a", toolName: "edit_file" });
    capture("edit");
    emit("tool_execution_end", { toolCallId: "a" });
    capture("continuation");
    // A second request must drop the previous request's measurements. When
    // there is no queue information, a silent connection has the same warning.
    stats.requests = [];
    scheduler = { available: false, configured: false };
    emit("before_provider_request", { payload: { model: entry.id, stream: true } });
    await settle();
    emit("after_provider_response");
    now += 30000;
    await tick();
    capture("silent");
    const tool = { role: "assistant", provider, content: [{ type: "toolCall", name: "edit_file", id: "b" }],
      usage: { output: 2 } };
    emit("message_start", { message: tool });
    emit("message_update", { message: tool, assistantMessageEvent: {
      type: "toolcall_start", contentIndex: 0, partial: tool } });
    capture("arguments");
    emit("agent_end", { messages: [] });
    assert.equal(working, undefined);
    return trace;
  } finally {
    emit("session_shutdown");
    t.mock.restoreAll();
  }
}

test("managed chat spinners agree at each transition for identical measurements", async t => {
  assert.ok(managedChats.size);
  for (const cache of [512, 0]) {
    for (const [provider, entry] of managedChats) {
      const trace = await replay(t, entry, cache);
      const stats = entry.capabilities.limitations.speculativeDecoding ? "" : " • round 25.0 ms • acceptance 50.0%";
      const expected = {
        open: "backend response open · waiting for provider stream (~2.0K ctx) • 0s",
        silent: "response open · no progress reported for 30s · Esc to stop",
        arguments: "generating edit_file arguments: 2 tok • measuring t/s • first data 30s • 30s",
        output1: "reasoning: 1 tok • measuring t/s" + stats + " • first data 1.0s • 1s",
        output51: "reasoning: 51 tok • 100.0 t/s, 100.0 t/s avg" + stats + " • first data 1.0s • 1s",
        output101: "answer: 101 tok • 100.0 t/s, 100.0 t/s avg" + stats + " • first data 1.0s • 2s",
        output151: "answer: 151 tok • 100.0 t/s, 100.0 t/s avg" + stats + " • first data 1.0s • 2s",
        finished: "model response ended • waiting for next step 0s",
        edit: "applying edit 0s • model output ended",
        continuation: "preparing tool continuation • tools finished · 0s",
      };
      if (entry.capabilities.promptProgress !== false) Object.assign(expected, cache ? {
        prefill200: "processing uncached prompt tokens · 0.2s · 512 / 1,536 uncached tok processed · 512 reused • 0s",
        prefill700: "processing uncached prompt tokens · 0.7s · 1,024 / 1,536 uncached tok processed · 512 reused · 1,024 t/s • 0s",
        prefill100: "processing uncached prompt tokens · 0.1s · 1,088 / 1,536 uncached tok processed · 512 reused • 0s",
      } : {
        prefill200: "cold prefill · 1,024 / 2,048 tok · 0.2s",
        prefill700: "cold prefill · 1,536 / 2,048 tok · 1,024 t/s · 0.7s",
        prefill100: "cold prefill · 1,600 / 2,048 tok · 0.1s",
      });
      assert.deepEqual(trace, expected, provider + " with " + cache + " cached tokens");
    }
  }
});

// Change how often the provider sends usage without changing the reply. Capture
// actual ANSI rows as well as metadata so layout and colour drift are visible.
const sdk = process.env.QWEN_TEST_PI_ROOT;
test("managed transcript rows agree across receipt schedules, interruption and replay", { skip: !sdk }, async () => {
  const { pathToFileURL } = await import("node:url");
  const { join } = await import("node:path");
  const { stripVTControlCharacters } = await import("node:util");
  const load = name => import(pathToFileURL(join(sdk, "pi-coding-agent/dist/modes/interactive", name)));
  const { initTheme, getMarkdownTheme } = await load("theme/theme.js");
  const { AssistantMessageComponent } = await load("components/assistant-message.js");
  initTheme("dark", false);
  function render(message, streaming, width) {
    const card = new AssistantMessageComponent(undefined, false, getMarkdownTheme());
    card.updateContent(message, streaming);
    return card.render(width);
  }
  function run(provider, width, stopReason, schedule, model) {
    const handlers = new Map();
    let now = 1000;
    metrics({ on: (event, fn) => handlers.set(event, fn) }, { now: () => now, wallNow: () => 1700000000000 + now });
    const message = { role: "assistant", api: "openai-completions", provider, model, content: [], usage: { output: 0 } };
    handlers.get("agent_start")({}, {});
    handlers.get("message_start")({ message }, {});
    const update = event => handlers.get("message_update")({ message, assistantMessageEvent: { ...event, partial: message } }, {});
    const frames = [];
    const text = rows => rows.map(line => stripVTControlCharacters(line).trim()).join("\n");
    const receipt = value => update({ type: "usage_update", [counts]: value });
    for (const [i, delta, n] of [[0, "Compare", 3], [0, " the two.", 8], [1, "A **long** answer with a wide glyph 界", 24], [1, " and a newline.\nNext line.", 298]]) {
      now += i ? 5500 : 500;
      const key = i ? "text" : "thinking";
      message.content[i] ??= { type: key, [key]: "" };
      message.content[i][key] += delta;
      message.usage.output = i ? 8 + n : n;
      update({ type: key + "_delta", contentIndex: i, delta });
      const sample = i ? { reasoning: 8, text: n } : { reasoning: n };
      if (schedule !== "boundaries") {
        receipt(sample);
        if (schedule === "duplicate") receipt({ ...sample });
        if (schedule === "retracted") receipt(i ? { reasoning: 8 } : {});
      }
      if (n === 8 || (n === 298 && stopReason === "stop")) receipt(sample);
      const live = render(message, true, width);
      assert.doesNotMatch(text(live), /^Answer |^Total /m);
      assert.equal(text(live).match(/^Reasoning /gm)?.length ?? 0, i);
      frames.push(live);
    }
    if (stopReason === "stop") update({ type: "text_end", contentIndex: 1 });
    const final = { ...message, stopReason };
    if (stopReason === "aborted") final[Symbol.for("qwen-r9700:user-stop:v1")] = now;
    if (stopReason === "error") final.errorMessage = "synthetic interruption";
    const saved = handlers.get("message_end")({ message: final }, {}).message;
    const rows = render(saved, false, width);
    assert.deepEqual(render(JSON.parse(JSON.stringify(saved)), false, width), rows);
    assert.equal(text(rows).match(/^Answer /gm)?.length ?? 0, stopReason === "stop" ? 1 : 0,
      provider + " " + schedule + " " + stopReason);
    if (stopReason === "stop") assert.match(text(rows), /^Answer 5\.5s · 298 tok$/m);
    if (stopReason === "aborted") assert.equal(saved.qwenResponseMetrics.total.tokens, 306);
    return [...frames, rows];
  }
  for (const width of [39, 80, 160]) {
    for (const reason of ["stop", "aborted", "error"]) {
      const reference = run("unregistered", width, reason, "boundaries");
      for (const [provider, entry] of managedChats) {
        for (const schedule of ["boundaries", "continuous", "duplicate", "retracted"]) {
          assert.deepEqual(run(entry.provider, width, reason, schedule, entry.id), reference, [provider, reason, width, schedule].join(" "));
        }
      }
    }
  }
});

test("shared checkpoint progress agrees for stream and native measurements", async () => {
  const { getStockCompactionProgress, installStockCompaction } = await import("../integrations/pi/qwen-stock-compaction.mjs");
  const { formatCompactionCacheBreakdown } = await import("../integrations/pi/chat-cache-footer.mjs");
  const native = [...managedChats.values()].find(entry => entry.capabilities.telemetry === "native-stats");
  assert.ok(native);
  function compact(entry, cached, { activeKv, diskSnapshots, limitations, promptProgress }) {
    const model = modelFor(entry);
    let now = 0, line, cache;
    const controller = new AbortController(), hooks = new Map();
    const ctx = { mode: "tui", model, sessionManager: { getSessionId: () => "fixture", getBranch: () => [] },
      ui: { setWorkingMessage: value => { line = value; }, setStatus: (key, value) => { cache = value; } } };
    installStockCompaction({ on: (key, fn) => hooks.set(key, fn) },
      { now: () => now, schedule: () => 1, unschedule() {} });
    hooks.get("session_before_compact")({ signal: controller.signal }, ctx);
    try {
      const progress = getStockCompactionProgress(ctx);
      progress.begin(model);
      const payload = progress.payload({ stream: true, model: model.id });
      const frames = [];
      for (const output of (promptProgress === false ? [20, 120] : [0, 20, 120])) {
        now += 1000;
        const computed = output ? 8000 : 6200;
        const stats = limitations.speculativeDecoding ? {} : rounds;
        if (entry === native) {
          progress.observeRequestStats({ model: model.id, requests: [{
            session_id: payload.session_id, id: 1, state: output ? "decode" : "prefill",
            prompt: 8000, cached, computed, output, round_interval_ms: stats.last_round_ms,
            acceptance_rate_3s: stats.acceptance_rate_3s,
            vram_tokens: activeKv === "gpu" ? computed : 0, ram_tokens: activeKv === "cpu" ? computed : 0,
          }] });
          cache = formatCompactionCacheBreakdown({ ...progress.getCacheProgress(), diskSnapshots });
        } else if (!output) {
          progress.observeEvent({ [PROMPT_PROGRESS]: { total: 8000, cache: cached, processed: computed, time_ms: now } });
        } else {
          progress.observeEvent({ type: "text_delta", delta: "x", partial: {
            usage: { input: 8000 - cached, cacheRead: cached, cacheWrite: 0, output }, [timing]: { generationStats: stats },
          } });
        }
        assert.match(line, output ? /Generating summary/ : /Prefilling summary request/);
        assert.doesNotMatch(line, /Summary request 2/);
        assert.equal(progress.getContextTokens(), 8000 + output);
        assert.ok(cache.includes(cached === 0 || diskSnapshots === false ? "Disk 0 · Cold" : "Disk ? · Cold"));
        frames.push({ line, cache });
      }
      return frames;
    } finally {
      controller.abort();
      assert.equal(line, undefined);
      assert.equal(getStockCompactionProgress(ctx), undefined);
    }
  }
  for (const [provider, entry] of managedChats) {
    const profile = entry.capabilities;
    if (profile.telemetry !== "usage-stream") continue;
    for (const cached of [5000, 0]) {
      assert.deepEqual(compact(entry, cached, profile), compact(native, cached, profile), provider + " cached " + cached);
    }
  }
});
