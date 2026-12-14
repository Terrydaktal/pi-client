import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import install, { formatTemperatureStatus,
	parseTemperatureSample, } from "../integrations/pi/qwen-gpu-temperature.mjs";
import { formatCacheBreakdown } from "../integrations/pi/qwen-cache-residency.mjs";
import { BACKEND_GPU_STATUS_EVENT } from "../integrations/pi/qwen-radiance-scheduler-telemetry.mjs";
import { checkpointModel, registerPiBackend } from "../integrations/pi/pi-backends.mjs";


const schema = "urn:qwen-r9700:gpu-temperature:v2";
const foreground = {
	dim: "\x1b[38;5;241m",
	warning: "\x1b[38;5;226m",
	error: "\x1b[38;5;167m",
};
const orange = "\x1b[38;5;208m";
const theme = { fg(color, text) { return `${this.getFgAnsi(color)}${text}\x1b[39m`; }, getFgAnsi(color) {
	assert.ok(Object.hasOwn(foreground, color), `unknown theme color ${color}`);
	return foreground[color];
} };

test("temperature samples are validated and formatted with both AMD sensors", () => {
	const now = Date.now();
	const sample = parseTemperatureSample(JSON.stringify({
		schema,
		observed_at_ms: now,
		edge_millicelsius: 34_500,
		junction_millicelsius: 36_000,
		fan_percent: 25,
	}), now);
	assert.equal(formatTemperatureStatus(sample), "36°C · 34°C · 25% fan");
	assert.throws(() => parseTemperatureSample(JSON.stringify({ ...sample, observed_at_ms: now - 20_000 }), now),
		/stale/);
	assert.equal(parseTemperatureSample(JSON.stringify({ ...sample, observed_at_ms: now + 1_000 }), now).observed_at_ms,
		now + 1_000);
	assert.throws(() => parseTemperatureSample(JSON.stringify({ ...sample, observed_at_ms: now + 1_001 }), now), /invalid/);
	assert.throws(() => parseTemperatureSample(JSON.stringify({ ...sample, fan_percent: 101 }), now), /invalid/);
	const legacy = parseTemperatureSample(JSON.stringify({
		...sample,
		schema: "urn:qwen-r9700:gpu-temperature:v1",
		fan_percent: undefined,
	}), now);
	assert.equal(formatTemperatureStatus(legacy), "36°C · 34°C");
});

test("Memory used/total GiB is shown after the fan without a repeated label and invalid pairs are rejected", () => {
	const now = Date.now();
	const sample = {
		schema: "urn:qwen-r9700:gpu-temperature:v3", observed_at_ms: now,
		edge_millicelsius: 56_000, junction_millicelsius: 99_000, fan_percent: 80,
		vram_used_bytes: 28.5 * 1024 ** 3, vram_total_bytes: 32 * 1024 ** 3,
	};
	assert.equal(formatTemperatureStatus(parseTemperatureSample(JSON.stringify(sample), now)),
		"99°C · 56°C · 80% fan · 28.5 / 32.0 GiB");
	assert.equal(formatTemperatureStatus(parseTemperatureSample(JSON.stringify({ ...sample, utilization_percent: 67 }), now)),
		"99°C · 56°C · 80% fan · 28.5 / 32.0 GiB");
	for (const utilization_percent of [-1, 101, 12.5, "20"]) {
		assert.throws(() => parseTemperatureSample(JSON.stringify({ ...sample, utilization_percent }), now), /invalid/);
	}
	assert.equal(formatTemperatureStatus(parseTemperatureSample(JSON.stringify({ ...sample,
		vram_used_bytes: 0 }), now)), "99°C · 56°C · 80% fan · 0.0 / 32.0 GiB");
	assert.equal(formatTemperatureStatus(parseTemperatureSample(JSON.stringify({ ...sample,
		vram_used_bytes: null, vram_total_bytes: null }), now)), "99°C · 56°C · 80% fan");
	for (const pair of [
		{ vram_used_bytes: -1 }, { vram_used_bytes: 33 * 1024 ** 3 },
		{ vram_total_bytes: 0 }, { vram_total_bytes: null }, { vram_used_bytes: null },
		{ vram_used_bytes: "100" }, { vram_used_bytes: 0.5 },
		{ vram_used_bytes: Number.MAX_SAFE_INTEGER + 1 },
	]) assert.throws(() => parseTemperatureSample(JSON.stringify({ ...sample, ...pair }), now), /invalid/);
});

test("only the junction temperature reserves width while Pi is working", () => {
	const sample = { junction_millicelsius: 91_000, edge_millicelsius: 41_000, fan_percent: 29,
		vram_used_bytes: Math.round(31.8 * 1024 ** 3), vram_total_bytes: Math.round(31.9 * 1024 ** 3) };
	assert.equal(formatTemperatureStatus(sample), "91°C · 41°C · 29% fan · 31.8 / 31.9 GiB");
	assert.equal(formatTemperatureStatus(sample, undefined, true), "\u00a091°C · 41°C · 29% fan · 31.8 / 31.9 GiB");
	assert.equal(formatTemperatureStatus({ ...sample, junction_millicelsius: 100_000,
		edge_millicelsius: 8_999 }, undefined, true), "100°C · 8°C · 29% fan · 31.8 / 31.9 GiB");
	assert.equal(formatTemperatureStatus({ ...sample, fan_percent: 9,
		vram_used_bytes: Math.round(9.9 * 1024 ** 3) }, undefined, true), "\u00a091°C · 41°C · 9% fan · 9.9 / 31.9 GiB");
});

test("each temperature uses its measured threshold and restores the dim foreground", () => {
	const sample = { junction_millicelsius: 90_000, edge_millicelsius: 90_000,
		fan_percent: 89, vram_used_bytes: 28.5 * 1024 ** 3, vram_total_bytes: 32 * 1024 ** 3 };
	const otherReadings = " · 89% fan · 28.5 / 32.0 GiB";
	for (const [value, text, color] of [
		[99_999, "99°C", ""],
		[100_000, "100°C", foreground.warning],
		[100_001, "100°C", foreground.warning],
		[104_999, "104°C", foreground.warning],
		[105_000, "105°C", orange],
		[105_001, "105°C", orange],
		[109_999, "109°C", orange],
		[110_000, "110°C", foreground.error],
		[110_001, "110°C", foreground.error],
	]) {
		const reading = color ? `${color}${text}${foreground.dim}` : text;
		const junctionReading = color ? reading : `\u00a0${reading}`;
		assert.equal(formatTemperatureStatus({ ...sample, junction_millicelsius: value }, theme, true),
			`${junctionReading} · 90°C${otherReadings}`, `junction at ${value} m°C`);
		assert.equal(formatTemperatureStatus({ ...sample, edge_millicelsius: value }, theme),
			`90°C · ${reading}${otherReadings}`, `edge at ${value} m°C`);
	}
	assert.equal(formatTemperatureStatus({ ...sample, junction_millicelsius: 110_000, edge_millicelsius: 106_000 }),
		`110°C · 106°C${otherReadings}`);
	assert.equal(formatTemperatureStatus({ ...sample, junction_millicelsius: 100_000, edge_millicelsius: 105_000 }, theme),
		`${foreground.warning}100°C${foreground.dim} · ${orange}105°C${foreground.dim}${otherReadings}`);
});

function temperatureState(t) {
	const root = mkdtempSync(join(tmpdir(), "qwen-gpu-temperature-extension-"));
	const state = join(root, "state");
	const clients = join(state, "clients");
	mkdirSync(clients, { recursive: true, mode: 0o700 });
	chmodSync(root, 0o700);
	chmodSync(state, 0o700);
	chmodSync(clients, 0o700);
	const helper = join(root, "helper");
	writeFileSync(helper, "#!/usr/bin/env bash\nexit 0\n", { mode: 0o700 });
	const sample = {
		schema: "urn:qwen-r9700:gpu-temperature:v3",
		observed_at_ms: Date.now(),
		edge_millicelsius: 35_000,
		junction_millicelsius: 40_000,
		fan_percent: 31,
		vram_used_bytes: 28.5 * 1024 ** 3, vram_total_bytes: 32 * 1024 ** 3,
	};
	writeFileSync(join(state, "sample.json"), JSON.stringify(sample), { mode: 0o600 });

	const previous = {
		state: process.env.QWEN_RADIANCE_GPU_TEMPERATURE_STATE,
		helper: process.env.QWEN_RADIANCE_GPU_TEMPERATURE_HELPER,
		host: process.env.QWEN_RADIANCE_CACHE_HOST,
	};
	process.env.QWEN_RADIANCE_GPU_TEMPERATURE_STATE = state;
	process.env.QWEN_RADIANCE_GPU_TEMPERATURE_HELPER = helper;
	process.env.QWEN_RADIANCE_CACHE_HOST = "pi-user@backend.example.invalid";
	t.after(() => {
		for (const [name, value] of Object.entries(previous)) {
			const key = name === "state" ? "QWEN_RADIANCE_GPU_TEMPERATURE_STATE" :
				name === "helper" ? "QWEN_RADIANCE_GPU_TEMPERATURE_HELPER" : "QWEN_RADIANCE_CACHE_HOST";
			if (value === undefined) delete process.env[key]; else process.env[key] = value;
		}
		rmSync(root, { recursive: true, force: true });
	});
	return { state, clients, sample };
}

test("extension reads GPU samples at 4 Hz and keeps one tmpfs client heartbeat", (t) => {
	const { state, clients, sample } = temperatureState(t);

	const handlers = new Map();
	const statuses = [];
	const gpuStatuses = [];
	let now = Date.now();
	t.mock.method(Date, "now", () => now);
	const intervals = new Map();
	t.mock.method(globalThis, "setInterval", (callback, milliseconds) => {
		const timer = { milliseconds, unref() {} };
		intervals.set(milliseconds, { callback, timer });
		return timer;
	});
	t.mock.method(globalThis, "clearInterval", (timer) => intervals.delete(timer?.milliseconds));
	const combined = { ...sample, observed_at_ms: sample.observed_at_ms - 1, junction_millicelsius: 41_000 };
	const coverage = { gpu: 66_000, ram: 0, disk: 0, diskSaved: 0, cold: 160 };
	let idle = true;
	let gpuBusy = "GPU busy · 1 queued";
	let bound = 0, reads = 0;
	install({
		on(name, handler) { handlers.set(name, handler); },
		events: { emit(name, value) {
			assert.equal(name, BACKEND_GPU_STATUS_EVENT);
			gpuStatuses.push(value);
		} },
	}, { residency: {
		start() {}, stop() {}, bind() { bound++; },
		read: () => ({ gpuBusy }),
		readCombinedSnapshot: () => ({ temperature: combined, scheduler: { requests: [{ state: "running", chat_id: "another-chat" }] } }),
		readBreakdown(tokens, _now, _preview, theme, working) {
			reads++;
			assert.equal(tokens, 66_160);
			return formatCacheBreakdown(coverage, undefined, tokens, theme, working);
		},
	} });
	const ctx = {
		mode: "tui",
		model: { provider: "qwen-r9700", id: checkpointModel, api: "openai-completions" },
		sessionManager: { getSessionFile: () => "/synthetic-compaction.jsonl" },
		getContextUsage: () => ({ tokens: 66_160 }),
		isIdle: () => idle,
		ui: { theme, setStatus(key, value) { statuses.push([key, value]); } },
	};
	const latest = (key) => statuses.findLast(([name]) => name === key)?.[1];
	const firstTemperature = "40°C · 35°C · 31% fan · 28.5 / 32.0 GiB";
	const firstCoverage = "VRAM 66,000 · RAM 0 · Disk 0 · Cold 160";
	handlers.get("session_start")({}, ctx);
	assert.equal(latest("qwen-gpu-temperature"), firstTemperature);
	assert.equal(latest("qwen-cache-residency"), firstCoverage, "another chat generating does not keep this footer padded");
	assert.equal(gpuStatuses.at(-1), "GPU busy · 1 queued");
	assert.deepEqual([...intervals.keys()], [100, 250]);
	const refreshCallback = intervals.get(100).callback;
	const sensorCallback = intervals.get(250).callback;
	const markers = readdirSync(clients);
	assert.equal(markers.length, 1);
	const heartbeat = join(clients, markers[0]);
	const firstHeartbeat = statSync(heartbeat).mtimeMs;
	idle = false;
	refreshCallback();
	assert.equal(gpuStatuses.at(-1), undefined);
	assert.equal(latest("qwen-gpu-temperature"), `\u00a0${firstTemperature}`);
	assert.equal(latest("qwen-cache-residency"), "VRAM 66,000 · RAM 0 · Disk 0 · Cold \u00a0\u00a0160");
	idle = true;
	refreshCallback();
	assert.equal(gpuStatuses.at(-1), "GPU busy · 1 queued");
	assert.equal(latest("qwen-gpu-temperature"), firstTemperature);
	assert.equal(latest("qwen-cache-residency"), firstCoverage);
	const registry = globalThis[Symbol.for("qwen.radiance.compaction.progress")];
	const session = ctx.sessionManager.getSessionFile();
	const other = "/other-compaction.jsonl";
	t.after(() => { registry.delete(session); registry.delete(other); });
	let checkpoint = { phase: "submit", inputTokens: 237_851 };
	const progress = { running: true, getCacheProgress: () => checkpoint };
	registry.set(other, progress);
	const priorReads = reads;
	refreshCallback();
	assert.equal(reads, priorReads + 1, "another session's checkpoint does not replace normal cache status");
	assert.equal(latest("qwen-gpu-temperature"), firstTemperature);
	registry.set(session, progress);
	refreshCallback();
	assert.equal(gpuStatuses.at(-1), undefined, "a compaction in this chat hides the GPU label");
	assert.equal(latest("qwen-cache-residency"), "VRAM ? · RAM ? · Disk ? · Cold \u00a0\u00a0\u00a0\u00a0?");
	assert.equal(latest("qwen-gpu-temperature"), `\u00a0${firstTemperature}`);
	checkpoint = { ...checkpoint, phase: "prefill", computedTokens: 69_216, cachedTokens: 0, resident: "gpu" };
	refreshCallback();
	assert.deepEqual(statuses.at(-1), ["qwen-cache-residency",
		`VRAM 69,216 · RAM 0 · Disk 0 · Cold ${theme.fg("warning", "168,635")}`]);
	assert.equal(reads, priorReads + 1, "checkpoint display skips the normal residency and idle reuse preview");
	registry.delete(session);
	handlers.get("session_compact")({}, ctx);
	assert.equal(bound, 1, "compaction rebinds residency to the new generation");
	assert.equal(latest("qwen-cache-residency"), firstCoverage);
	refreshCallback();
	assert.equal(latest("qwen-gpu-temperature"), firstTemperature);
	Object.assign(coverage, { gpu: 0, ram: 66_000 });
	const ramCoverage = "VRAM 0 · RAM 66,000 · Disk 0 · Cold 160";
	writeFileSync(join(state, "sample.json"), JSON.stringify({
		schema: "urn:qwen-r9700:gpu-temperature:v3", observed_at_ms: now, edge_millicelsius: 101_000,
		junction_millicelsius: 106_000, fan_percent: 32,
		vram_used_bytes: 29 * 1024 ** 3, vram_total_bytes: 32 * 1024 ** 3,
	}));
	now += 200;
	refreshCallback();
	assert.equal(latest("qwen-cache-residency"), ramCoverage);
	assert.equal(latest("qwen-gpu-temperature"), firstTemperature);
	assert.equal(statSync(heartbeat).mtimeMs, firstHeartbeat);
	now += 50;
	sensorCallback();
	assert.equal(latest("qwen-gpu-temperature"),
		`${orange}106°C${foreground.dim} · ${foreground.warning}101°C${foreground.dim} · 32% fan · 29.0 / 32.0 GiB`);
	assert.ok(statSync(heartbeat).mtimeMs > firstHeartbeat);
	gpuBusy = "GPU busy · 2 queued";
	refreshCallback();
	assert.equal(gpuStatuses.at(-1), gpuBusy);
	handlers.get("before_provider_request")({}, ctx);
	assert.equal(gpuStatuses.at(-1), undefined);
	refreshCallback();
	gpuBusy = undefined;
	refreshCallback();
	assert.equal(gpuStatuses.at(-1), undefined, "expired telemetry clears the GPU label");
	gpuBusy = "GPU busy";
	refreshCallback();
	assert.equal(gpuStatuses.at(-1), gpuBusy);
	handlers.get("session_shutdown")();
	assert.equal(gpuStatuses.at(-1), undefined);
	assert.equal(readdirSync(clients).length, 0);
	assert.equal(intervals.size, 0);
	assert.deepEqual(statuses.at(-1), ["qwen-gpu-temperature", undefined]);
});

test("the GPU footer binds cache residency to a compatible model after switching", (t) => {
	const { state, clients, sample } = temperatureState(t);
	const handlers = new Map(), statuses = new Map();
	const gpuStatuses = [];
	const combined = { ...sample, observed_at_ms: sample.observed_at_ms + 1, junction_millicelsius: 42_000 };
	const breakdown = "VRAM 66,000 · RAM 0 · Disk 0 · Cold 160";
	const residency = {
		start: t.mock.fn(), stop: t.mock.fn(), bind: t.mock.fn(),
		read: t.mock.fn(() => ({ gpuBusy: "GPU busy" })),
		readCombinedSnapshot: t.mock.fn(() => ({ temperature: combined })),
		readBreakdown: t.mock.fn(() => breakdown),
	};
	install({
		on(name, handler) { handlers.set(name, handler); },
		events: { emit(name, value) {
			assert.equal(name, BACKEND_GPU_STATUS_EVENT);
			gpuStatuses.push(value);
		} },
	}, { residency });
	const ctx = (model, mode = "tui") => ({
		mode, model, isIdle: () => true,
		ui: { setStatus(key, value) { statuses.set(key, value); } },
	});
	const api = "openai-completions";
	const model = { provider: "compatible-legacy-cache", id: "cache-model", api };
	t.after(registerPiBackend({ provider: model.provider, api, capabilities: (selected) => selected.id === model.id
		? { telemetry: "radiance-phase-feed", cachePreview: "legacy-chat-cache" } : { telemetry: "radiance-phase-feed" } }));
	const qwen4Model = { provider: "qwen4-r9700", id: "qwen4-35b-a3b-uncensored", api, baseUrl: "http://127.0.0.1:18084/v1" };
	const qwen4 = ctx(qwen4Model), compatible = ctx(model), withoutCache = ctx({ ...model, id: "stateless-model" });
	const select = (context) => handlers.get("model_select")({ model: context.model }, context);
	const gpu = () => statuses.get("qwen-gpu-temperature");
	const cache = () => statuses.get(`${model.provider}-cache-residency`);
	const residencyCalls = () => Object.values(residency).map(method => method.mock.callCount());
	t.after(() => handlers.get("session_shutdown")());

	handlers.get("session_start")({}, qwen4);
	assert.equal(gpu(), formatTemperatureStatus(sample));
	assert.equal(readdirSync(clients).length, 1);
	assert.deepEqual(residencyCalls(), [0, 0, 0, 0, 0, 0]);

	select(compatible);
	assert.equal(gpu(), formatTemperatureStatus(combined));
	assert.equal(cache(), breakdown);
	assert.equal(gpuStatuses.at(-1), "GPU busy");
	assert.equal(readdirSync(clients).length, 1);
	assert.equal(residency.start.mock.callCount(), 1);

	select(withoutCache);
	assert.equal(gpu(), formatTemperatureStatus(sample));
	assert.equal(cache(), undefined);
	assert.equal(gpuStatuses.at(-1), undefined);
	assert.equal(readdirSync(clients).length, 1);
	assert.equal(residency.stop.mock.callCount(), 1);
	const afterSwitch = residencyCalls();
	for (const event of ["session_compact", "session_tree", "before_provider_request"]) {
		handlers.get(event)({}, qwen4);
		handlers.get(event)({}, compatible);
		handlers.get(event)({}, withoutCache);
	}
	assert.deepEqual(residencyCalls(), afterSwitch);

	writeFileSync(join(state, "sample.json"), "invalid");
	select(compatible);
	assert.equal(gpu(), formatTemperatureStatus(combined));
	assert.equal(cache(), breakdown);
	assert.equal(residency.start.mock.callCount(), 2);
	writeFileSync(join(state, "sample.json"), JSON.stringify(sample));
	select(ctx({ provider: "unrelated", id: checkpointModel, api }));
	assert.equal(gpu(), formatTemperatureStatus(sample));
	assert.equal(cache(), undefined);
	assert.equal(gpuStatuses.at(-1), undefined);
	assert.equal(readdirSync(clients).length, 1);
	handlers.get("session_switch")({}, ctx(qwen4Model, "rpc"));
	assert.equal(gpu(), undefined);
	assert.equal(readdirSync(clients).length, 0);
});
