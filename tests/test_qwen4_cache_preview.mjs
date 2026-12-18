import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as settle, setTimeout as delay } from "node:timers/promises";
import { createQwen4CachePreview, formatQwen4CachePreview, formatQwen4RequestCache,
  measureQwen4RequestCache } from "../integrations/pi/qwen4-cache-preview.mjs";
import { CacheReusePreview } from "../integrations/pi/qwen-cache-reuse-preview.mjs";

const theme = { fg: (color, text) => `[${color}]${text}[/${color}]` };

test("the preview state retains a complete native split and rejects inconsistent counts", async () => {
  const request = { totalTokens: 128, matchedTokens: 96, memoryMatchedTokens: 80,
    vramTokens: 48, ramTokens: 32, diskSavedTokens: 88, diskRestorePending: true };
  const preview = new CacheReusePreview({ check: (value) => value });
  preview.update({ cacheRevision: "one", requestRevision: "one", request });
  await settle();
  assert.deepEqual(preview.read(), { state: "matched", ...request });
  preview.update({ cacheRevision: "two", requestRevision: "one", request: { ...request, ramTokens: 81, diskSavedTokens: 97 } });
  await settle();
  assert.equal(preview.read().state, "matched");
  assert.equal(preview.read().vramTokens, undefined);
  assert.equal(preview.read().ramTokens, undefined);
  assert.equal(preview.read().diskSavedTokens, undefined);
});

test("a transient native preview failure retries the same revision using its existing projection", async () => {
  const origin = "http://127.0.0.1:18084";
  const state = { messages: [], tools: [], systemPrompt: "", hooks: {} };
  const ctx = {
    isIdle: () => true, model: { api: "openai-completions", baseUrl: origin + "/v1" },
    getCacheReusePreviewState: () => state,
    sessionManager: { getSessionId: () => "synthetic", getLeafId: () => "root" },
    modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true }) },
  };
  const calls = [];
  let projections = 0;
  const preview = createQwen4CachePreview({ getThinkingLevel: () => "medium" }, {
    retryDelays: [10], modelOrigin: () => origin, withSessionLabel: payload => payload,
    provider: { convertToLlm: messages => messages, projectSimpleOpenAICompletions: () => (++projections, {}) },
    fetchImpl: async (_url, { body }) => {
      calls.push(body);
      if (calls.length === 1) throw new Error("transient connection failure");
      return Response.json({ input_tokens: 128, matched_tokens: 96, memory_matched_tokens: 80 });
    },
  });
  preview.update(ctx, origin, "unchanged");
  await settle();
  assert.equal(preview.read().state, "recovering");
  await delay(25);
  assert.equal(preview.read().matchedTokens, 96);
  assert.equal(projections, 1);
  assert.deepEqual(calls, ["{}", "{}"]);
});

test("failed retries and an outage retain the success time only for the same branch", async (t) => {
  const observedAt = Date.UTC(2026, 11, 14, 8);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: observedAt });
  const origin = "http://127.0.0.1:18084";
  const state = { messages: [], tools: [], systemPrompt: "", hooks: {} };
  let leaf = "root";
  let available = true;
  let attempts = 0;
  const ctx = {
    isIdle: () => true, model: { api: "openai-completions", baseUrl: origin + "/v1" },
    getCacheReusePreviewState: () => state,
    sessionManager: { getSessionId: () => "synthetic", getLeafId: () => leaf },
    modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true }) },
  };
  const preview = createQwen4CachePreview({ getThinkingLevel: () => "medium" }, {
    retryDelays: [500], modelOrigin: () => origin, withSessionLabel: payload => payload,
    provider: { convertToLlm: messages => messages, projectSimpleOpenAICompletions: () => ({}) },
    fetchImpl: async () => {
      attempts++;
      if (!available) return new Response("", { status: 503 });
      return Response.json({ input_tokens: 128, matched_tokens: 96, memory_matched_tokens: 80,
        vram_tokens: 48, ram_tokens: 32, disk_saved_tokens: 88 });
    },
  });
  t.after(() => preview.reset());

  preview.update(ctx, origin, "initial");
  await settle();
  assert.equal(preview.read().observedAt, observedAt);

  available = false;
  t.mock.timers.tick(34_358_000);
  preview.update(ctx, origin, "changed cache");
  await settle();
  assert.equal(preview.read().state, "recovering");
  t.mock.timers.tick(500);
  await settle();
  assert.equal(attempts, 3);
  assert.equal(preview.read().lastMatch.observedAt, observedAt);
  assert.equal(formatQwen4CachePreview(preview.read()),
    "VRAM 48 · RAM 32 · Disk 88 · Cold 32 · Cache preview recovering · Last successful preview 9h 32m ago");

  preview.pause(ctx, true);
  assert.equal(formatQwen4CachePreview(preview.read()),
    "VRAM 48 · RAM 32 · Disk 88 · Cold 32 · Cache preview offline · Last successful preview 9h 32m ago");

  leaf = "other branch";
  preview.pause(ctx, true);
  assert.equal(formatQwen4CachePreview(preview.read()), "Cache preview offline");
  preview.update(ctx, origin, "changed cache");
  await settle();
  assert.equal(formatQwen4CachePreview(preview.read()), "VRAM ? · RAM ? · Disk ? · Cold ? · Cache preview recovering");

  available = true;
  t.mock.timers.tick(500);
  await settle();
  assert.equal(preview.read().state, "matched");
  assert.equal(preview.read().observedAt, Date.now());
});

test("native preview accepts a compact response and cancels an oversized body", async () => {
  const origin = "http://127.0.0.1:18084";
  const data = JSON.stringify({ input_tokens: 128, matched_tokens: 96, memory_matched_tokens: 80 });
  let canceled = false;
  const encoder = new TextEncoder();
  const oversized = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(data));
      controller.enqueue(encoder.encode(" ".repeat(4096)));
    },
    cancel() { canceled = true; },
  });
  const responses = [new Response(data), new Response(oversized)];
  const state = { messages: [], tools: [], systemPrompt: "", hooks: {} };
  const ctx = {
    isIdle: () => true, model: { api: "openai-completions", baseUrl: origin + "/v1" },
    getCacheReusePreviewState: () => state,
    sessionManager: { getSessionId: () => "synthetic", getLeafId: () => "root" },
    modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true }) },
  };
  const preview = createQwen4CachePreview({ getThinkingLevel: () => "medium" }, {
    modelOrigin: () => origin, withSessionLabel: (payload) => payload,
    provider: { convertToLlm: (messages) => messages, projectSimpleOpenAICompletions: () => ({}) },
    fetchImpl: async () => responses.shift(),
  });
  preview.update(ctx, origin, "first", 1);
  await settle();
  assert.equal(preview.read().matchedTokens, 96);
  preview.update(ctx, origin, "second");
  await settle();
  assert.equal(preview.read().state, "unavailable");
  assert.equal(canceled, true);
});

test("opening a native preview sends one snapshot hint with only the model and session ID", async (t) => {
  const origin = "http://127.0.0.1:18084", label = "coherence-" + "a".repeat(64);
  const state = { messages: [], tools: [], systemPrompt: "private context", hooks: {} };
  const ctx = {
    isIdle: () => true, model: { id: "model", api: "openai-completions", baseUrl: origin + "/v1" },
    getCacheReusePreviewState: () => state,
    sessionManager: { getSessionId: () => "saved", getLeafId: () => "last" },
    modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "local" }) },
  };
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  const requests = [];
  const preview = createQwen4CachePreview({ getThinkingLevel: () => "medium" }, {
    modelOrigin: () => origin, withSessionLabel: (payload) => ({ ...payload, session_id: label }),
    provider: { convertToLlm: (messages) => messages, projectSimpleOpenAICompletions: () => ({}) },
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      if (url.endsWith("/prefetch-snapshot")) return Response.json({ scheduled: requests.length > 1 });
      return Response.json({ input_tokens: 128, matched_tokens: 96, memory_matched_tokens: 80 });
    },
  });
  preview.update(ctx, origin, "first", 1);
  await settle();
  preview.update(ctx, origin, "second", 1);
  await settle();
  const hints = requests.filter(({ url }) => url.endsWith("/prefetch-snapshot"));
  assert.equal(hints.length, 1);
  assert.deepEqual(JSON.parse(hints[0].options.body), { model: "model", session_id: label });
  assert.equal(hints[0].options.headers.get("Authorization"), "Bearer local");
  clock += 5100;
  preview.update(ctx, origin, "after busy engine", 1);
  await settle();
  clock += 5100;
  preview.update(ctx, origin, "already scheduled", 1);
  await settle();
  assert.equal(requests.filter(({ url }) => url.endsWith("/prefetch-snapshot")).length, 2);
  preview.reset();
  preview.update(ctx, origin, "new boot", 2);
  await settle();
  assert.equal(requests.filter(({ url }) => url.endsWith("/prefetch-snapshot")).length, 3);
});

test("idle Qwen4 previews use the shared Cold colors and verified disk coverage", () => {
  const format = (preview, contextTokens) => formatQwen4CachePreview(preview, theme, contextTokens);
  for (const state of ["unchecked", "checking", "deferred"]) {
    assert.equal(format({ state }), "VRAM ? · RAM ? · Disk ?[dim] · Cold …[/dim]");
  }
  assert.equal(format({ state: "unavailable" }), "VRAM ? · RAM ? · Disk ? · Cold ?");
  assert.equal(format({ state: "cold", totalTokens: 32_040, matchedTokens: 0, memoryMatchedTokens: 0 }, 32_000),
    "VRAM 0 · RAM 0 · Disk 0 · Cold [error]32,000[/error]");

  const match = { state: "matched", totalTokens: 32_040, matchedTokens: 22_000, memoryMatchedTokens: 22_000 };
  assert.equal(format(match, 32_000), "VRAM ? · RAM ? · Disk ? · Cold 10,000");
  assert.equal(format(match, 32_001), "VRAM ? · RAM ? · Disk ? · Cold [warning]10,001[/warning]");
  assert.equal(format(match, 0), "VRAM ? · RAM ? · Disk ? · Cold [warning]10,040[/warning]");
  const measured = { ...match, vramTokens: 16_000, ramTokens: 6_000, diskSavedTokens: 19_000 };
  assert.equal(format(measured, 32_000), "VRAM 16,000 · RAM 6,000 · Disk 19,000 · Cold 10,000");
  assert.equal(format({ ...measured, ramTokens: 7_000 }, 32_000), "VRAM ? · RAM ? · Disk 19,000 · Cold 10,000");
  assert.equal(format({ ...match, diskRestorePending: true, memoryMatchedTokens: 0 }, 32_000),
    "VRAM [warning]0[/warning][dim] · RAM 0 · Disk ? · Cold 10,000[/dim]");
  assert.equal(format({ ...match, diskRestorePending: true, memoryMatchedTokens: 0, matchedTokens: 110_592,
    diskSavedTokens: 110_592, totalTokens: 113_000 }, 112_000),
    "VRAM [warning]0[/warning][dim] · RAM 0 · Disk 110,592 · Cold 1,408[/dim]");
});

test("the idle native preview formats the age of valid successes at readable scales", () => {
  const now = Date.UTC(2026, 11, 14, 18);
  const matched = { state: "matched", totalTokens: 128, matchedTokens: 96, memoryMatchedTokens: 80 };
  const format = (observedAt) => formatQwen4CachePreview({ state: "offline", lastMatch: { ...matched, observedAt } },
    undefined, undefined, now);
  const offline = "VRAM ? · RAM ? · Disk ? · Cold 32 · Cache preview offline";

  for (const [seconds, age] of [[0, "0s"], [59, "59s"], [60, "1m"], [3600, "1h"],
    [34_358, "9h 32m"], [86_400, "1d"], [183_600, "2d 3h"]]) {
    assert.equal(format(now - seconds * 1000), `${offline} · Last successful preview ${age} ago`);
  }
  for (const invalid of [undefined, NaN, Infinity, "yesterday", -1, now + 1]) {
    assert.equal(format(invalid), offline);
  }
});

test("working Qwen4 footer follows this request's confirmed progress", () => {
  const format = (request) => formatQwen4RequestCache(theme, measureQwen4RequestCache(request));
  const prefill = { state: "prefill", prompt: 32_000, computed: 0, cached: 0, disk_saved_tokens: 24_000 };
  assert.equal(format(prefill), "VRAM 0 · RAM 0 · Disk 24,000 · Cold [warning]32,000[/warning]");
  assert.equal(format({ ...prefill, disk_saved_tokens: 0 }), "VRAM 0 · RAM 0 · Disk 0 · Cold [error]32,000[/error]");
  assert.equal(format({ ...prefill, disk_saved_tokens: undefined }), "VRAM 0 · RAM 0 · Disk ? · Cold [warning]32,000[/warning]");
  assert.equal(format({ ...prefill, computed: 21_999, cached: 12_000 }),
    "VRAM ? · RAM ? · Disk 24,000 · Cold [warning]10,001[/warning]");
  assert.equal(format({ ...prefill, computed: 21_999, cached: 12_000, vram_tokens: 21_999, ram_tokens: 0 }),
    "VRAM 21,999 · RAM 0 · Disk 24,000 · Cold [warning]10,001[/warning]");
  assert.equal(format({ ...prefill, computed: 31_000 }), "VRAM ? · RAM ? · Disk 24,000 · Cold 1,000");
  assert.equal(format({ state: "decode", output: 6 }), "VRAM ? · RAM ? · Disk ? · Cold \u00a0\u00a0\u00a0\u00a00");
  assert.equal(format({ ...prefill, state: "decode", output: 6, computed: 32_005, vram_tokens: 0, ram_tokens: 32_005 }),
    "VRAM 0 · RAM 32,005 · Disk 24,000 · Cold \u00a0\u00a0\u00a0\u00a00");
  for (const request of [{ ...prefill, state: "waiting" }, { ...prefill, state: "preempted" },
    { ...prefill, restoring: true }, { ...prefill, computed: 32_001 }]) {
    assert.equal(format(request), "VRAM ? · RAM ? · Disk 24,000 · Cold \u00a0\u00a0\u00a0\u00a0?");
  }
  assert.equal(format(), "VRAM ? · RAM ? · Disk ? · Cold \u00a0\u00a0\u00a0\u00a0?");
});
