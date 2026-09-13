import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	closeSync,
	constants,
	lstatSync,
	openSync,
	readFileSync,
	unlinkSync,
	utimesSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { radianceChatIdentity } from "./qwen-radiance-cache.mjs";

const TARGET_PROVIDER = "qwen-r9700";
const SAMPLE_SCHEMA_V1 = "urn:qwen-r9700:scheduler-telemetry:v1";
const SAMPLE_SCHEMA_V2 = "urn:qwen-r9700:scheduler-telemetry:v2";
const SAMPLE_STALE_MS = 5_000;
const SAMPLE_REFRESH_MS = 500;
const HEARTBEAT_MS = 5_000;
const ENSURE_RETRY_MS = 10_000;
const HEX_ID = /^[0-9a-f]{64}$/;
const DEFAULT_HELPER = resolve(
	dirname(fileURLToPath(import.meta.url)),
	"../../scripts/qwen-radiance-scheduler-status",
);

function processStartTicks() {
	const stat = readFileSync("/proc/self/stat", "utf8");
	const commandEnd = stat.lastIndexOf(")");
	if (commandEnd < 0) throw new Error("cannot parse process identity");
	const value = stat.slice(commandEnd + 2).trim().split(/\s+/)[19];
	if (!/^[1-9][0-9]*$/.test(value ?? "")) throw new Error("cannot parse process start time");
	return value;
}

function validateDirectory(path) {
	const details = lstatSync(path);
	if (
		!details.isDirectory() ||
		details.isSymbolicLink() ||
		details.uid !== process.getuid() ||
		(details.mode & 0o777) !== 0o700
	) {
		throw new Error(`unsafe scheduler telemetry directory: ${path}`);
	}
}

function validateSampleFile(path) {
	const details = lstatSync(path);
	if (
		!details.isFile() ||
		details.isSymbolicLink() ||
		details.nlink !== 1 ||
		details.uid !== process.getuid() ||
		(details.mode & 0o022) !== 0 ||
		details.size > 64 * 1024
	) {
		throw new Error("unsafe scheduler telemetry sample");
	}
}

function validCount(value) {
	return Number.isSafeInteger(value) && value >= 0;
}

function hasExactKeys(value, keys) {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const actual = Object.keys(value).sort();
	const expected = [...keys].sort();
	return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

export function parseSchedulerSample(text, now = Date.now()) {
	const sample = JSON.parse(text);
	const legacy = sample?.schema === SAMPLE_SCHEMA_V1;
	const current = sample?.schema === SAMPLE_SCHEMA_V2;
	if (
		(!legacy && !current) ||
		!hasExactKeys(
			sample,
			legacy
				? ["schema", "observed_at_ms", "scheduler"]
				: ["schema", "observed_at_ms", "backend"],
		) ||
		!Number.isSafeInteger(sample.observed_at_ms) ||
		sample.observed_at_ms > now + 1_000 ||
		now - sample.observed_at_ms > SAMPLE_STALE_MS
	) {
		throw new Error("invalid or stale scheduler telemetry sample");
	}
	const backend = legacy ? { scheduler: sample.scheduler, worker: null } : sample.backend;
	if (!hasExactKeys(backend, ["scheduler", "worker"])) {
		throw new Error("invalid scheduler telemetry backend payload");
	}
	const scheduler = backend.scheduler;
	const quantum = scheduler?.quantum_seconds;
	const requests = scheduler?.requests;
	if (
		!hasExactKeys(scheduler, [
			"pid", "updated_at", "quantum_seconds", "switches", "cached_chats",
				"max_cached_chats", "requests",
				...(Object.hasOwn(scheduler ?? {}, "tool_grace") ? ["tool_grace"] : []),
		]) ||
		!Number.isSafeInteger(scheduler?.pid) ||
		scheduler.pid <= 0 ||
		typeof scheduler.updated_at !== "number" ||
		!Number.isFinite(scheduler.updated_at) ||
		typeof quantum !== "number" ||
		!Number.isFinite(quantum) ||
		(quantum !== 0 && quantum < 0.1) ||
		quantum > 120 ||
		!validCount(scheduler.switches) ||
		!validCount(scheduler.cached_chats) ||
		!validCount(scheduler.max_cached_chats) ||
		!Array.isArray(requests) ||
		requests.length > 16 ||
		requests.some(
			(row) =>
				!hasExactKeys(row, [
					"chat_id", "generation", "state", "computed_tokens", "input_tokens",
				]) ||
				!HEX_ID.test(row.chat_id ?? "") ||
				!HEX_ID.test(row.generation ?? "") ||
				!["running", "paused", "queued"].includes(row.state) ||
				!validCount(row.computed_tokens) ||
				!validCount(row.input_tokens),
		)
	) {
		throw new Error("invalid scheduler telemetry payload");
	}
	const grace = scheduler.tool_grace;
	if (grace !== undefined && (
		!hasExactKeys(grace, ["chat_id", "generation", "phase", "remaining_seconds"]) ||
		!HEX_ID.test(grace.chat_id ?? "") || !HEX_ID.test(grace.generation ?? "") ||
		!["tool_grace", "response_outcome"].includes(grace.phase) ||
		typeof grace.remaining_seconds !== "number" || !Number.isFinite(grace.remaining_seconds) ||
		grace.remaining_seconds < 0 || grace.remaining_seconds > 5
	)) throw new Error("invalid tool handover grace telemetry");
	const backendAge = now - scheduler.updated_at * 1_000;
	if (backendAge < -5_000 || backendAge > Math.max(5_000, (quantum || 15) * 2_000)) {
		throw new Error("stale scheduler telemetry payload");
	}
	const worker = backend.worker;
	if (worker !== null) {
		const numeric = [
			"allocated_bytes", "reserved_capacity_bytes", "cached_chats", "switches",
			"last_transfer_bytes", "transferred_bytes", "last_allocation_bytes",
			"allocation_events", "generation_replacements",
		];
		const seconds = [
			"updated_at", "last_transfer_seconds", "transfer_seconds",
			"last_allocation_seconds", "allocation_seconds",
		];
		const identity = (value) => value === null || (
			hasExactKeys(value, ["chat_id", "generation"]) &&
			HEX_ID.test(value.chat_id ?? "") && HEX_ID.test(value.generation ?? "")
		);
		const residency = worker?.residency;
		if (
			!hasExactKeys(worker, [
				"pid", "updated_at", "allocated_bytes", "reserved_capacity_bytes",
				"cached_chats", "switches", "last_transfer_bytes", "last_transfer_seconds",
				"transferred_bytes", "transfer_seconds", "last_allocation_bytes",
				"last_allocation_seconds", "allocation_events", "allocation_seconds",
				"generation_replacements", "last_handover", "residency",
			]) ||
			!Number.isSafeInteger(worker.pid) || worker.pid <= 0 ||
			numeric.some((key) => !validCount(worker[key])) ||
			seconds.some((key) =>
				typeof worker[key] !== "number" || !Number.isFinite(worker[key]) || worker[key] < 0) ||
			typeof worker.last_handover !== "string" || !/^[a-z-]{1,32}$/.test(worker.last_handover) ||
			!hasExactKeys(residency, ["active", "images", "free_buffer_bytes", "staging_buffer_bytes"]) ||
			!identity(residency.active) ||
			!Array.isArray(residency.images) || residency.images.length > 4 ||
			residency.images.some((image) =>
				!hasExactKeys(image, ["chat_id", "generation", "data_bytes", "allocated_bytes"]) ||
				!HEX_ID.test(image.chat_id ?? "") || !HEX_ID.test(image.generation ?? "") ||
				!validCount(image.data_bytes) || !validCount(image.allocated_bytes)) ||
			!validCount(residency.free_buffer_bytes) || !validCount(residency.staging_buffer_bytes)
		) {
			throw new Error("invalid scheduler worker telemetry payload");
		}
	}
	Object.defineProperty(scheduler, "worker", {
		value: worker?.pid === scheduler.pid ? worker : undefined,
		enumerable: false,
	});
	return scheduler;
}

export function schedulerStatusForChat(scheduler, chat) {
	const request = scheduler.requests.find(
		(row) => row.chat_id === chat.id && row.generation === chat.generation,
	);
	const otherRunning = scheduler.requests.find(
		(row) => row.state === "running" && (row.chat_id !== chat.id || row.generation !== chat.generation),
	);
	const matchesChat = (value) => value?.chat_id === chat.id && value?.generation === chat.generation;
	const activeChat = scheduler.worker?.residency.active;
	const ramImage = scheduler.worker?.residency.images.find(matchesChat);
	return {
		available: true,
		request,
		otherRunningChatId: otherRunning?.chat_id,
		otherRunningRequest: otherRunning,
		activeChat,
		cacheResidency: matchesChat(activeChat) ? "gpu" : ramImage ? "ram" : undefined,
		ramCacheBytes: ramImage?.data_bytes,
		workerAvailable: scheduler.worker !== undefined,
		quantumSeconds: scheduler.quantum_seconds,
		policy: scheduler.quantum_seconds === 0 ? "response_boundary" : "time_slice",
		...(scheduler.tool_grace && !matchesChat(scheduler.tool_grace)
			? { toolGrace: scheduler.tool_grace } : {}),
	};
}

export function toolGraceDescription(grace) {
	const owner = `chat ${grace.chat_id.slice(0, 12)}`;
	return grace.phase === "tool_grace"
		? `giving ${owner}'s tool time to finish · ${grace.remaining_seconds.toFixed(1)}s grace remaining`
		: `confirming whether ${owner} finished with a tool call`;
}

function configuration() {
	if (!process.env.QWEN_RADIANCE_CACHE_ABI) return undefined;
	const stateDirectory = process.env.QWEN_RADIANCE_GPU_TEMPERATURE_STATE;
	const helper = process.env.QWEN_RADIANCE_SCHEDULER_HELPER ?? DEFAULT_HELPER;
	const remoteHost = process.env.QWEN_RADIANCE_CACHE_HOST;
	if (
		!stateDirectory?.startsWith("/") ||
		!helper.startsWith("/") ||
		!remoteHost ||
		!/^[A-Za-z0-9_.@:-]{1,255}$/.test(remoteHost)
	) {
		return undefined;
	}
	return { stateDirectory, helper, remoteHost };
}

export class SchedulerTelemetry {
	constructor() {
		this.config = undefined;
		this.markerPath = undefined;
		this.heartbeatTimer = undefined;
        this.chat = undefined;
        this.lastEnsureAt = 0;
        this.lastReadAt = 0;
        this.cached = { available: false, configured: false };
	}

	ensure(now, force = false) {
		if (!this.config || (!force && now - this.lastEnsureAt < ENSURE_RETRY_MS)) return;
		this.lastEnsureAt = now;
		try {
			const child = spawn(
				this.config.helper,
				["ensure", this.config.stateDirectory, this.config.remoteHost],
				{ detached: true, stdio: "ignore" },
			);
			child.unref();
		} catch {
			// A later heartbeat retries without interrupting the model request.
		}
	}

	heartbeat() {
		if (!this.config || !this.markerPath) return;
		const now = Date.now();
		try {
			utimesSync(this.markerPath, now / 1_000, now / 1_000);
			this.ensure(now);
		} catch {
			this.stop();
		}
	}

	start(ctx) {
		this.stop();
		const config = configuration();
		if (!config || ctx.mode !== "tui" || ctx.model?.provider !== TARGET_PROVIDER) return;
		try {
			validateDirectory(config.stateDirectory);
			const clients = join(config.stateDirectory, "clients");
			validateDirectory(clients);
			const random = randomBytes(8).toString("hex");
			const markerPath = join(
				clients,
				`${process.pid}-${processStartTicks()}-${random}.heartbeat`,
			);
			const descriptor = openSync(
				markerPath,
				constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
				0o600,
			);
			closeSync(descriptor);
			this.config = config;
			this.markerPath = markerPath;
			this.bind(ctx);
			this.ensure(Date.now(), true);
			this.heartbeatTimer = setInterval(() => this.heartbeat(), HEARTBEAT_MS);
			this.heartbeatTimer.unref?.();
		} catch {
			this.stop();
		}
	}

    bind(ctx) {
        if (!this.config) {
            this.start(ctx);
            return;
        }
		try {
			this.chat = this.config ? radianceChatIdentity(ctx) : undefined;
		} catch {
			this.chat = undefined;
		}
        this.lastReadAt = 0;
        this.cached = { available: false, configured: true };
	}

	clear() {
        this.chat = undefined;
        this.lastReadAt = 0;
        this.cached = { available: false, configured: this.config !== undefined };
	}

	read(now = Date.now()) {
	        if (!this.config) return { available: false, configured: false };
	        if (!this.chat) return { available: false, configured: true };
			if (now - this.lastReadAt < SAMPLE_REFRESH_MS) return this.cached;
			this.lastReadAt = now;
			for (const name of ["scheduler-v2.json", "scheduler.json"]) {
				try {
					const samplePath = join(this.config.stateDirectory, name);
					validateSampleFile(samplePath);
					const scheduler = parseSchedulerSample(readFileSync(samplePath, "utf8"), now);
					this.cached = schedulerStatusForChat(scheduler, this.chat);
					return this.cached;
				} catch {
					// A running old monitor has only scheduler.json; malformed or stale
					// v2 data likewise falls back to the authenticated legacy sample.
				}
			}
	        this.cached = { available: false, configured: true };
			this.ensure(now);
			return this.cached;
		}

	stop() {
		if (this.heartbeatTimer !== undefined) {
			clearInterval(this.heartbeatTimer);
			this.heartbeatTimer = undefined;
		}
		if (this.markerPath !== undefined) {
			try {
				unlinkSync(this.markerPath);
			} catch (error) {
				if (error?.code !== "ENOENT") {
					// PID/start-time validation independently expires an inaccessible marker.
				}
			}
		}
		this.config = undefined;
		this.markerPath = undefined;
		this.chat = undefined;
		this.lastEnsureAt = 0;
		this.lastReadAt = 0;
        this.cached = { available: false, configured: false };
	}
}

export function createSchedulerTelemetry() {
	return new SchedulerTelemetry();
}
