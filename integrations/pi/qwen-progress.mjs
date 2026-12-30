import { cacheLoadProgress, cacheLoadStatus, createSchedulerTelemetry, toolGraceDescription, requestPhaseStatus, formatGenerationStats, formatPrefillRate, REQUEST_PHASE_LABELS } from "./qwen-radiance-scheduler-telemetry.mjs";
import { createToolCycleTiming, toolCycleLines } from "./qwen-tool-cycle-timing.mjs";
import { piBackendFor } from "./pi-backends.mjs";
import { PROMPT_PROGRESS, streamGenerationStats } from "./qwen-transport-diagnostics.mjs";
import { streamScheduling } from "./qwen-radiance-priority.mjs";
import { nativeTelemetryOrigin } from "./qwen-native-telemetry.mjs";

// The combined telemetry reader is cheap and shared across extensions. Keep
// the spinner cadence aligned with it so round/acceptance values do not sit
// stale behind a slower UI timer.
const TICK_MS = 100;
const MIN_LIVE_RATE_SECONDS = 0.5;
export const OUTPUT_IDLE_MS = 2000;
export const OPEN_RESPONSE = "backend response open · waiting for provider stream";

export function silentResponse(label, now, lastProgressAt) {
	if (lastProgressAt === undefined || now - lastProgressAt < 30_000) return;
	return `${label} response open · no progress reported for ${Math.floor((now - lastProgressAt) / 1000)}s · Esc to stop`;
}
const ROLLING_RATE_MS = 3000;
const STATUS_KEY = "qwen-output-rate";
const isRadiance = (ctx) => piBackendFor(ctx?.model)?.telemetry === "radiance-phase-feed";
const formatTokens = (tokens) => tokens.toLocaleString("en-US");

function formatContextTokens(tokens) {
	if (!Number.isFinite(tokens) || tokens < 0) return undefined;
	if (tokens < 1000) return `${Math.round(tokens)}`;
	if (tokens < 1_000_000) return `${(tokens / 1000).toFixed(1)}K`;
	return `${(tokens / 1_000_000).toFixed(1)}M`;
}

function formatFirstData(milliseconds) {
	const seconds = milliseconds / 1000;
	return seconds < 10 ? `${seconds.toFixed(1)}s` : `${Math.round(seconds)}s`;
}

export function formatGenerationProgress({ phase, outputTokens, recentRate, averageRate, stats, firstDataMs,
	elapsedSeconds, waitingDetail, label = "Qwen" }) {
	const output = outputTokens === undefined ? "exact tokens pending" : `${formatTokens(outputTokens)} tok`;
	const throughput = recentRate === undefined || averageRate === undefined
		? "measuring t/s"
		: `${recentRate.toFixed(1)} t/s, ${averageRate.toFixed(1)} t/s avg`;
	return [`${label} ${phase}: ${output}`, waitingDetail ?? throughput, stats,
		firstDataMs === undefined ? undefined : `first data ${formatFirstData(firstDataMs)}`,
		`${elapsedSeconds}s`].filter(Boolean).join(" • ");
}

export function formatRequestProgress({ phase, contextTokens, elapsedSeconds, label = "Qwen" }) {
	const formattedContext = formatContextTokens(contextTokens);
	const context = formattedContext === undefined ? "" : ` (~${formattedContext} ctx)`;
	return `${label} ${phase}${context} • ${elapsedSeconds}s`;
}

export function samplePrefill(previous, sample) {
	const { prepared, elapsed } = sample;
	// Readmission can retain already computed tokens but reset the phase clock.
	// Measure within one continuous prefill period using backend samples.
	if (!previous || previous.id !== sample.id || previous.prompt !== sample.prompt || previous.cached !== sample.cached ||
			previous.prepared > prepared || previous.elapsed > elapsed) {
		return { ...sample, startPrepared: prepared, startElapsed: elapsed };
	}
	const { startPrepared, startElapsed } = previous;
	const rate = prepared === previous.prepared ? previous.rate
		: formatPrefillRate(prepared - startPrepared, elapsed - startElapsed);
	return { ...sample, startPrepared, startElapsed, rate };
}

export function formatPrefillProgress(observation, { label, elapsedSeconds, rate, diskLoad, submit }) {
	// Suppress the whole-request average until two samples establish the rate
	// for this admission. A restored prefix may predate the current clock.
	const status = requestPhaseStatus(observation, undefined, { diskLoad, prefillRate: rate ?? "" });
	const cached = observation.requestPhase.cached_tokens;
	const detail = Number.isFinite(submit) && submit >= 0 && cached > 0
		? `${status.detail} · cache restore submission ${(submit / 1000).toFixed(1)}s` : status.detail;
	const phase = `${status.phase} · ${detail}`;
	return cached === 0 ? `${label} ${phase}` : formatRequestProgress({ phase, elapsedSeconds, label });
}

export function formatRunningTools(tools, now, label = "Qwen") {
	const descriptions = tools.slice(0, 3).map((tool) =>
		`${["edit", "edit_file"].includes(tool.name) ? "applying edit" : `running ${tool.name}`} ` +
		`${Math.max(0, Math.floor((now - tool.startedAt) / 1000))}s`);
	if (tools.length > 3) descriptions.push(`+${tools.length - 3} more`);
	return `${label} ${descriptions.join(", ")} • model output ended`;
}

export function formatFinishedProgress({ finishedAt, toolsFinishedAt, now, label = "Qwen" }) {
	const waitingSince = toolsFinishedAt ?? finishedAt;
	const seconds = Math.max(0, Math.floor((now - waitingSince) / 1000));
	return toolsFinishedAt !== undefined
		? `${label} preparing tool continuation • tools finished · ${seconds}s`
		: `${label} model response ended • waiting for next step ${seconds}s`;
}

export function createGenerationMeter({ rateFromStream = false } = {}) {
	const samples = [];
	let firstDataAt, lastOutputAt, outputTokens;
	let firstCountAt, firstCount, lastOutputRateAt;
	let pausedAt, excludedWaitMs = 0;

	function rateClock(now) {
		return now - excludedWaitMs - (pausedAt === undefined ? 0 : Math.max(0, now - pausedAt));
	}

	function setWaiting(waiting, now) {
		if (firstDataAt === undefined) return;
		if (waiting) {
			pausedAt ??= now;
		} else if (pausedAt !== undefined) {
			excludedWaitMs += Math.max(0, now - pausedAt);
			pausedAt = undefined;
		}
	}

	function trimSamples(cutoff) {
		// Retain one count at/before the window boundary for interpolation.
		let discard = 0;
		while (discard + 1 < samples.length && samples[discard + 1].at <= cutoff) discard++;
		if (discard) samples.splice(0, discard);
	}

	function observe(tokens, hasDelta, now, { terminal = false } = {}) {
		const advanced = tokens !== undefined && tokens > (outputTokens ?? 0);
		if (tokens !== undefined && (outputTokens === undefined || tokens >= outputTokens)) outputTokens = tokens;
		const active = advanced || hasDelta;
		if (active) {
			// Fresh output can arrive before the scheduler publishes a hand-back.
			setWaiting(false, now);
			lastOutputAt = now;
			if (firstDataAt !== undefined && (advanced || rateFromStream)) lastOutputRateAt = rateClock(now);
		}
		if (firstDataAt === undefined && !terminal && active) firstDataAt = now;
		if (firstDataAt === undefined || (!advanced && !rateFromStream)) return active;

		const at = rateClock(now);
		const sampleTokens = outputTokens ?? 0;
		if (firstCountAt === undefined) {
			firstCount = sampleTokens;
			firstCountAt = lastOutputRateAt = at;
		} else if (!advanced) {
			return active;
		}
		const previous = samples.at(-1);
		if (previous?.at === at) previous.tokens = sampleTokens;
		else samples.push({ at, tokens: sampleTokens });
		trimSamples(at - ROLLING_RATE_MS);
		return active;
	}

	function recentRate(now) {
		if (firstCountAt === undefined || outputTokens === undefined) return undefined;
		const activeNow = rateClock(now);
		const start = Math.max(firstCountAt, activeNow - ROLLING_RATE_MS);
		const seconds = (activeNow - start) / 1000;
		if (seconds < MIN_LIVE_RATE_SECONDS) return undefined;
		trimSamples(start);
		const [before, after] = samples;
		let tokensAtStart = before.tokens;
		if (after && before.at < start) {
			// A cumulative counter only locates output between two reports.
			tokensAtStart += (after.tokens - before.tokens) * (start - before.at) / (after.at - before.at);
		}
		return Math.max(0, outputTokens - tokensAtStart) / seconds;
	}

	function averageRate() {
		if (firstCountAt === undefined || outputTokens === undefined || outputTokens <= firstCount) return undefined;
		const seconds = (lastOutputRateAt - firstCountAt) / 1000;
		return seconds < MIN_LIVE_RATE_SECONDS ? undefined : (outputTokens - firstCount) / seconds;
	}

	return { observe, setWaiting, recentRate, averageRate,
		get firstDataAt() { return firstDataAt; },
		get lastOutputAt() { return lastOutputAt; },
		get outputTokens() { return outputTokens; },
	};
}

function monotonicNow() {
	return typeof globalThis.performance?.now === "function" ? globalThis.performance.now() : Date.now();
}

function samplingValues(value) {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
	const result = {};
	for (const key of ["temperature", "top_p", "top_k"]) {
		if (Object.prototype.hasOwnProperty.call(value, key)) result[key] = value[key];
	}
	return Object.keys(result).length === 0 ? undefined : result;
}

function samplingValue(value) {
	if (value === undefined || value === null) return "not set";
	if (typeof value === "number" && Number.isFinite(value)) return String(value);
	return String(value);
}

function samplingMode(values) {
	if (!values) return "mode unavailable";
	const temperature = Number(values.temperature);
	const topK = Number(values.top_k);
	return temperature === 0 || topK === 1 ? "greedy" : "stochastic";
}

function describeSampling(values) {
	if (!values) return "temperature not observed · top_p not observed · top_k not observed";
	return `temperature ${samplingValue(values.temperature)} · top_p ${samplingValue(values.top_p)} · top_k ${samplingValue(values.top_k)} (${samplingMode(values)})`;
}

function enableContinuousUsage(event, ctx) {
	if (isRadiance(ctx)) return withContinuousUsage(event?.payload);
	if (ctx.mode === "tui") return managedStreamPayload(event?.payload, ctx, ctx.model);
}

export function managedStreamPayload(payload, ctx, model) {
	const profile = piBackendFor(model);
	if (profile?.telemetry !== "usage-stream" || payload?.model !== model.id) return;
	const stream = withContinuousUsage(payload);
	if (!stream) return;
	return { ...stream, ...(profile.promptProgress ? { return_progress: true } : {}),
		...streamScheduling(ctx, model) };
}

export function withContinuousUsage(payload) {
	if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return undefined;
	if (payload.stream !== true) return undefined;

	const current = payload.stream_options;
	if (current !== undefined && (current === null || typeof current !== "object" || Array.isArray(current))) {
		return undefined;
	}

	return {
		...payload,
		stream_options: {
			...(current ?? {}),
			include_usage: true,
			continuous_usage_stats: true,
		},
	};
}

export function reportedOutputTokens(update) {
	const message =
		update?.type === "done"
			? update.message
			: update?.type === "error"
				? update.error
				: update?.partial;
	const output = message?.usage?.output;
	return Number.isSafeInteger(output) && output >= 0 ? output : undefined;
}

export default function qwenProgress(pi, { scheduler = createSchedulerTelemetry(), cycleTiming = createToolCycleTiming({
	registeredToolNames: () => (pi.getAllTools?.() ?? []).map((tool) => tool.name),
}) } = {}) {
	let timer;
	let startedAt = 0;
	let generation = createGenerationMeter({ rateFromStream: true });
	let contextTokens;
	let phase = "preparing request";
	let finishedAt = 0;
	let toolsFinishedAt = 0;
	let argumentsStartedAt = 0;
	let generatingToolName;
	const runningTools = new Map();
	let activeMode;
	let activeUi;
	let progressLabel;
	let streamOnly = false;
	let prefill;
	let providerHeadersReceived = false, lastProgressAt;
	let schedulerSignature;
	let schedulerStateSince = 0;
	let schedulerComputedTokens;
	let schedulerProgressAt = 0;
	let schedulerProgressObserved = false;
	let requestTiming;
	let lastTiming;
	let nextRequestFromToolsAt;
	let activeSampling;
	let lastSampling;
	const requestContexts = globalThis[Symbol.for("qwen.radiance.request.context")] ??= new Map();
	let contextSessionKey, measuredPromptTokens;
	const contextController = { getContextTokens() {
		// Prompt size is known before its KV state has finished prefilling. This
		// display override ends when normal streamed usage can take over.
		return startedAt !== 0 && finishedAt === 0 && generation.firstDataAt === undefined
			? measuredPromptTokens : undefined;
	} };
	function clearRequestContext() {
		if (requestContexts.get(contextSessionKey) === contextController) requestContexts.delete(contextSessionKey);
		contextSessionKey = undefined;
		measuredPromptTokens = undefined;
	}
	function bindRequestContext(ctx) {
		contextSessionKey = ctx.sessionManager?.getSessionFile?.() ?? ctx.sessionManager?.getSessionId?.();
		if (contextSessionKey !== undefined) requestContexts.set(contextSessionKey, contextController);
	}
	function observePromptContext(observation) {
		const row = observation.available ? observation.requestPhase : undefined;
		if (!requestTiming || generation.firstDataAt !== undefined || !row || row.phase === "complete" ||
			row.first_token_ms !== null || !Number.isSafeInteger(row.input_tokens) || row.input_tokens <= 0 ||
			row.request_id === requestTiming.contextBaselineRequestId ||
			row.request_id === requestTiming.ignoreRequestId) return;
		measuredPromptTokens = row.input_tokens;
		contextTokens = measuredPromptTokens;
	}
	const unsubscribe = scheduler.subscribe?.(() => render());

	pi.registerCommand?.("qwen-timing", {
		description: "Show tool, continuation, transport and backend timing evidence",
		handler: async (_args, ctx) => {
			const report = requestTiming ?? lastTiming;
			const cycleLines = toolCycleLines(cycleTiming.getReport());
			if (!report && !cycleLines.length) { ctx.ui.notify("No response timing has been observed in this Pi window yet.", "info"); return; }
			const ms = (value) => value === undefined ? "not observed" : value.toFixed(1) + " ms";
			const lines = report ? [
				"Tool completion → request hook: " + ms(report.toolGapMs),
				"Request hook → HTTP response headers: " + ms(report.headersMs),
				"Request hook → first output: " + ms(report.firstDataMs),
			] : [];
			if (report?.backend) {
				lines.push("Live scheduler sample for this chat · use the backend join ID for exact request attribution");
				for (const [phase, elapsed] of Object.entries(report.backend.timings_ms)) {
					if (phase !== "complete") lines.push(REQUEST_PHASE_LABELS[phase] + ": " + ms(elapsed));
				}
				if (report.backend.first_token_ms !== null) {
					lines.push("Backend admission → first token: " + ms(report.backend.first_token_ms));
				}
			} else lines.push("Detailed backend timings: not observed");
			const diskLoad = report?.snapshotRestore?.load;
			if (diskLoad) {
				const loadStatus = cacheLoadStatus({ requestPhase: { ...diskLoad, cache_load_progress: diskLoad } },
					diskLoad.updated_at_ms);
				if (loadStatus) lines.push(...loadStatus.lines);
			}
			lines.push(...cycleLines, "Escape closes this view.");
			if (ctx.ui.select) await ctx.ui.select("Qwen response timing", lines);
			else ctx.ui.notify(lines.join("\n"), "info");
		},
	});

	pi.registerCommand?.("sampling", {
		description: "Show configured and last observed temperature, top_p and top_k",
		handler: (args, ctx) => {
			if (args.trim()) {
				ctx.ui.notify?.("Usage: /sampling", "warning");
				return;
			}
			const configured = samplingValues(ctx.model?.samplingParams);
			const lines = [`Configured defaults: ${describeSampling(configured)}`];
			if (activeSampling) lines.push(`Current provider request: ${describeSampling(activeSampling)}`);
			else if (lastSampling) lines.push(`Last provider request: ${describeSampling(lastSampling)}`);
			else lines.push("Last provider request: not observed in this Pi process");
			ctx.ui.notify?.(lines.join("\n"), "info");
		},
	});

	function resetSchedulerObservation() {
		schedulerSignature = undefined;
		schedulerStateSince = 0;
		schedulerComputedTokens = undefined;
		schedulerProgressAt = 0;
		schedulerProgressObserved = false;
	}

	function schedulerObservation(now) {
		if (streamOnly) return { available: false, configured: false };
		if (!activeUi) return { available: false };
		let observation;
		try {
			observation = scheduler.read?.(Date.now()) ?? { available: false };
		} catch {
			observation = { available: false };
		}
			if (!observation.available) return observation;
			if (requestTiming?.ignoreRequestId && observation.requestPhase?.request_id === requestTiming.ignoreRequestId) {
				// The coarse scheduler row is for this same finished request too.
				// Keeping it would turn its completed prompt into a claim that the
				// new tool continuation is already generating its first token.
				observation = { ...observation, request: undefined, requestPhase: undefined,
					awaitingNewRequest: true };
			}
			const timing = observation.requestPhase ?? observation.lastRequestTiming;
			if (requestTiming && timing && timing.request_id !== requestTiming.ignoreRequestId) requestTiming.backend = timing;
		const request = observation.request;
		const signature = request
			? `${request.state}:${observation.otherRunningChatId ?? ""}`
			: `absent:${observation.otherRunningChatId ?? ""}`;
		if (signature !== schedulerSignature) {
			schedulerSignature = signature;
			schedulerStateSince = now;
			schedulerComputedTokens = undefined;
			schedulerProgressAt = now;
			schedulerProgressObserved = false;
		}
		if (request !== undefined) {
			if (
				schedulerComputedTokens !== undefined &&
				request.computed_tokens > schedulerComputedTokens
			) {
				schedulerProgressAt = now;
				schedulerProgressObserved = true;
			}
			if (
				schedulerComputedTokens === undefined ||
				request.computed_tokens >= schedulerComputedTokens
			) {
				schedulerComputedTokens = request.computed_tokens;
			}
		}
		return {
			...observation,
			stateSeconds: Math.max(0, Math.floor((now - schedulerStateSince) / 1000)),
			progressSeconds: Math.max(0, Math.floor((now - schedulerProgressAt) / 1000)),
			progressObserved: schedulerProgressObserved,
		};
	}

	function otherChat(observation) {
		return observation.otherRunningChatId
			? `another chat ${observation.otherRunningChatId.slice(0, 12)}`
			: "another chat";
	}

	function syncRateClock(observation, now) {
		if (!observation.available) return;
		const request = observation.request;
		const physicalOtherChat = observation.workerAvailable === true &&
			observation.activeChat != null && observation.cacheResidency !== "gpu";
		const waitingForOtherChat = physicalOtherChat || observation.priorityHold !== undefined || (
			observation.otherRunningChatId !== undefined && request?.state !== "running"
		);
		generation.setWaiting(waitingForOtherChat, now);
	}

	function promptProgress(observation) {
		const request = observation.request;
		if (request.input_tokens <= 0 || request.computed_tokens >= request.input_tokens) return "";
		if (request.computed_tokens === 0) {
			if (observation.cacheResidency === "ram") {
				return " · KV cache parked in RAM; restore follows GPU handover";
			}
			return " · cache lookup/reuse pending after GPU admission";
		}
		const position = `${request.computed_tokens.toLocaleString("en-US")} / ` +
			`${request.input_tokens.toLocaleString("en-US")} tok`;
		return observation.cacheResidency === "ram"
			? ` · KV state through ${position} parked in RAM`
			: ` · prompt/KV state through ${position} preserved`;
	}

	function blockedStatus(observation, beforeFirstToken) {
				const request = observation.request;
				if (observation.requestPhase) {
						return ["gpu_queue", "priority_wait", "priority_preempt", "tool_grace", "handover", "ram_allocation"].includes(observation.requestPhase.phase)
						? requestPhaseStatus(observation) : undefined;
				}
				if (observation.priorityHold && request?.state !== "running") {
					return { phase: "waiting for higher-priority chat", detail: `chat ${observation.priorityHold.chat_id.slice(0, 12)} keeps the GPU through tools until its answer finishes` };
				}
				if (observation.toolGrace && request?.state !== "running") {
				return { phase: "queued for GPU", detail: toolGraceDescription(observation.toolGrace) };
			}
		if (request?.state === "paused") {
				return {
					phase: beforeFirstToken ? "request paused" : "generation paused",
					detail: `${otherChat(observation)} has the GPU · paused ${observation.stateSeconds}s` +
						promptProgress(observation),
			};
		}
			if (request?.state === "queued") {
			const boundary = observation.policy === "response_boundary"
				? "; waiting for its response to finish"
				: "";
				return observation.otherRunningChatId ? {
					phase: "queued for GPU",
					detail: `${otherChat(observation)} has the GPU${boundary} · queued ${observation.stateSeconds}s` + promptProgress(observation),
				} : { phase: "preparing next response", detail: `cache preparation stage not reported by this backend · ${observation.stateSeconds}s` };
		}
		return undefined;
	}

	function firstTokenStatus(observation) {
			const exact = requestPhaseStatus(observation);
			if (exact) return `${observation.requestPhase.phase === "generate" ? "awaiting first model output" : exact.phase} · ${exact.detail}`;
		const blocked = blockedStatus(observation, true);
		if (blocked) return `${blocked.phase} · ${blocked.detail}`;
		if (observation.awaitingNewRequest) {
			return "preparing next response · awaiting new backend request";
		}
		if (!observation.available) {
			return providerHeadersReceived
				? observation.configured === false
					? OPEN_RESPONSE
					: "scheduler telemetry unavailable · backend wait unknown"
				: undefined;
		}
		const request = observation.request;
		if (request?.state === "running") {
			if (request.computed_tokens < request.input_tokens) {
				if (request.computed_tokens === 0) {
					return "GPU active · checking/restoring reusable KV cache; prompt reuse pending";
				}
				return `GPU active · prompt/KV state (restored or prefilled) ` +
					`${request.computed_tokens.toLocaleString("en-US")} / ` +
					`${request.input_tokens.toLocaleString("en-US")} tok`;
			}
			return "GPU active · prompt ready; generating first token";
		}
		if (observation.otherRunningChatId) {
			return `scheduler admission pending · ${otherChat(observation)} has the GPU` +
				(observation.policy === "response_boundary" ? "; waiting for its response to finish" : "");
		}
		return providerHeadersReceived ? "backend response open · scheduler admission pending" : undefined;
	}

	function snapshotRestoreStatus(observation) {
		if (!requestTiming) return undefined;
		const row = observation.available ? observation.requestPhase : undefined;
		if (row && (row.request_id === requestTiming.contextBaselineRequestId ||
			row.request_id === requestTiming.ignoreRequestId)) return undefined;
		let restore = requestTiming.snapshotRestore;
		if (row && restore && (row.request_id !== restore.load.request_id ||
			row.chat_id !== restore.load.chat_id || row.generation !== restore.load.generation)) {
			restore = requestTiming.snapshotRestore = undefined;
		}
		const load = cacheLoadProgress(observation);
		const inCachePhase = row?.phase === "cache_lookup" || row?.phase === "cache_restore";
		// A fresh disk job can start after a handover, including after streaming
		// has already started. A previous job's completed sample cannot reopen it.
		if (load?.workers > 0 && (!restore || (load.job_id > restore.load.job_id &&
			load.updated_at_ms >= restore.load.updated_at_ms && inCachePhase))) {
			if (generation.firstDataAt === undefined || (inCachePhase && load.status === "loading")) {
				restore = requestTiming.snapshotRestore = { load: { ...load }, uploading: false, restored: false };
			}
		}
		if (!restore || restore.done) return undefined;
		if (load?.workers > 0 && load.job_id === restore.load.job_id && load.updated_at_ms >= restore.load.updated_at_ms &&
			restore.load.status === "loading" && load.completed_blocks >= restore.load.completed_blocks &&
			load.completed_bytes >= restore.load.completed_bytes) {
			restore.load = { ...load };
		}
		const observedAt = observation.phaseObservedAt ?? 0;
		const phase = observedAt >= (restore.phaseObservedAt ?? 0) ? row?.phase : undefined;
		if (phase) restore.phaseObservedAt = observedAt;
		const pastRestore = phase === "prefill" || phase === "generate";
		if (phase === "complete" || (phase === "generate" && generation.firstDataAt !== undefined) ||
			(pastRestore && (restore.load.status !== "complete" || row.cached_tokens === 0))) {
			restore.done = true;
			return undefined;
		}
		if (phase === "generate") {
			restore.restored = true;
			restore.promptReady = true;
		} else if (phase === "prefill") {
			restore.restored = true;
			if (row.cached_tokens !== null && row.computed_tokens >= (restore.prefill?.computed_tokens ?? 0)) {
				restore.prefill = { input_tokens: row.input_tokens, cached_tokens: row.cached_tokens,
					computed_tokens: row.computed_tokens, elapsedMs: row.timings_ms?.prefill };
			}
		}
		const prefix = `${progressLabel} snapshot restore · `;
		if (restore.promptReady) return prefix + "2/2 steps · Waiting for first model output";
		if (restore.restored) {
			const prefill = restore.prefill;
			if (!prefill) return prefix + "2/2 steps · Prefill";
			const uncached = Math.max(0, prefill.input_tokens - prefill.cached_tokens);
			const prepared = Math.min(uncached, Math.max(0, prefill.computed_tokens - prefill.cached_tokens));
			const details = [`2/2 steps · Prefill · ${formatTokens(prepared)}/${formatTokens(uncached)} uncached tok`,
				`${formatTokens(prefill.cached_tokens)} reused`, formatPrefillRate(prepared, prefill.elapsedMs)];
			return prefix + details.filter(Boolean).join(" · ");
		}
		if (restore.load.status === "failed") return prefix + "0/2 steps · Disk snapshot load failed";
		if (restore.load.status === "complete") {
			restore.uploading ||= phase === "cache_restore";
			return prefix + "1/2 steps · " + (restore.uploading ? "Restoring to VRAM" : "Waiting to restore to VRAM");
		}
		const blocks = `${formatTokens(restore.load.completed_blocks)}/${formatTokens(restore.load.total_blocks)} blocks`;
		return prefix + `0/2 steps · Loading and verifying disk snapshot · ${blocks}`;
	}

	function idleStatus(observation, idleSeconds) {
			const exact = requestPhaseStatus(observation);
			if (exact && observation.requestPhase.phase !== "generate") return exact;
		const blocked = blockedStatus(observation, false);
		if (blocked) return blocked;
		const subject = argumentsStartedAt !== 0
			? `${generatingToolName ?? "tool"} arguments`
			: "model output";
		if (!observation.available) {
			if (observation.configured !== false) {
				return {
					phase: "scheduler telemetry unavailable",
					detail: `backend wait unknown while awaiting ${subject} · ` +
						`client stream unchanged ${idleSeconds}s`,
				};
			}
			return {
				phase: `waiting for ${subject}`,
				detail: `provider stream unchanged ${idleSeconds}s` + (streamOnly ? "" : " · scheduler telemetry not configured"),
			};
		}
		const request = observation.request;
		if (request?.state === "running") {
			if (request.computed_tokens < request.input_tokens) {
				return {
					phase: "GPU active",
					detail: request.computed_tokens === 0
						? "checking/restoring reusable KV cache; prompt reuse pending"
						: `prompt/KV state (restored or prefilled) ` +
							`${request.computed_tokens.toLocaleString("en-US")} / ` +
							`${request.input_tokens.toLocaleString("en-US")} tok`,
				};
			}
			if (observation.progressObserved && observation.progressSeconds <= 1) {
				return {
					phase: "GPU active",
					detail: `backend token count advancing · next ${subject} stream update pending ` +
						`(${idleSeconds}s since client update)`,
				};
			}
			return {
				phase: "GPU active",
				detail: `backend token count observed unchanged ${observation.progressSeconds}s · ` +
					`client stream unchanged ${idleSeconds}s`,
			};
		}
		return {
			phase: `waiting for ${subject}`,
			detail: observation.otherRunningChatId
				? `this request is no longer scheduled · ${otherChat(observation)} has the GPU · ` +
					`client completion pending ${idleSeconds}s`
				: `this request is no longer scheduled · client completion pending ${idleSeconds}s`,
		};
	}

	function stopTimer() {
		if (timer !== undefined) {
			clearInterval(timer);
			timer = undefined;
		}
	}

	function render() {
		if (!activeUi || startedAt === 0) return;

		const now = monotonicNow();
		const elapsedSeconds = Math.max(0, Math.floor((now - startedAt) / 1000));
		if (runningTools.size > 0) {
			activeUi.setWorkingMessage(formatRunningTools([...runningTools.values()], now, progressLabel));
			return;
		}
		if (finishedAt !== 0) {
			activeUi.setWorkingMessage(formatFinishedProgress({ finishedAt, toolsFinishedAt: toolsFinishedAt || undefined, now,
				label: progressLabel }));
			return;
		}
		const schedulerState = schedulerObservation(now);
		observePromptContext(schedulerState);
		syncRateClock(schedulerState, now);
		const restore = snapshotRestoreStatus(schedulerState);
		if (restore) {
			activeUi.setWorkingMessage(`${restore} \u2022 ${elapsedSeconds}s`);
			return;
		}
		// Output can resume before scheduler telemetry catches up. The old disk
		// job must not reappear through the generic waiting labels during that gap.
		const snapshot = requestTiming?.snapshotRestore;
		const phaseRow = schedulerState.requestPhase;
		const finishedSnapshotPhase = snapshot?.done && phaseRow?.request_id === snapshot.load.request_id &&
			(phaseRow.phase === "cache_lookup" || phaseRow.phase === "cache_restore") &&
			!(phaseRow.cache_load_progress?.job_id > snapshot.load.job_id);
		const waits = finishedSnapshotPhase ? { ...schedulerState, requestPhase: undefined } : schedulerState;
		const { firstDataAt, lastOutputAt } = generation;
		const row = waits.requestPhase;
		if (!streamOnly) {
			prefill = row?.phase === "prefill" && Number.isFinite(row.phase_elapsed_ms) &&
				Number.isSafeInteger(row.cached_tokens) && row.computed_tokens >= row.cached_tokens
				? samplePrefill(prefill, { id: row.request_id, prompt: row.input_tokens, cached: row.cached_tokens,
					prepared: Math.min(row.computed_tokens, row.input_tokens) - row.cached_tokens, elapsed: row.phase_elapsed_ms })
				: undefined;
		}
		if (row?.phase === "prefill" && (firstDataAt === undefined ||
			(row.cached_tokens === 0 && now - lastOutputAt >= OUTPUT_IDLE_MS))) {
			activeUi.setWorkingMessage(formatPrefillProgress(waits, { label: progressLabel, elapsedSeconds, rate: prefill?.rate }));
			return;
		}
		if (firstDataAt !== undefined) {
			const idle = now - lastOutputAt >= OUTPUT_IDLE_MS;
			const blocked = idle || schedulerStateSince > lastOutputAt ? blockedStatus(waits, false) : undefined;
			const idleSeconds = Math.floor((now - lastOutputAt) / 1000);
			const waiting = blocked ?? (idle ? idleStatus(waits, idleSeconds) : undefined);
			// Keep the round and rolling acceptance telemetry visible while a request
			// is briefly classified as waiting (for example during a handover).
			activeUi.setWorkingMessage(formatGenerationProgress({ phase: waiting?.phase ?? phase,
				outputTokens: generation.outputTokens, recentRate: generation.recentRate(now), averageRate: generation.averageRate(),
				stats: formatGenerationStats(streamOnly ? { requestPhase: requestTiming?.generationStats } : schedulerState), firstDataMs: firstDataAt - startedAt,
				elapsedSeconds, waitingDetail: waiting?.detail, label: progressLabel }));
			return;
		}

		if (waits.configured === false && !waits.request && !waits.requestPhase) {
			const warning = silentResponse(progressLabel, now, lastProgressAt);
			if (warning) {
				activeUi.setWorkingMessage(warning);
				return;
			}
		}
		if (streamOnly && prefill) {
			const { prompt, cached, prepared, elapsed, rate } = prefill;
			activeUi.setWorkingMessage(formatPrefillProgress({ requestPhase: { phase: "prefill", input_tokens: prompt,
				computed_tokens: cached + prepared, cached_tokens: cached, phase_elapsed_ms: elapsed } },
				{ label: progressLabel, elapsedSeconds, rate }));
			return;
		}
		const schedulerPhase = firstTokenStatus(waits);
		const request = waits.request;
		const prefilling = waits.requestPhase
			? waits.requestPhase.phase === "prefill"
			: request?.state === "running" && request.computed_tokens < request.input_tokens;
		activeUi.setWorkingMessage(formatRequestProgress({ phase: schedulerPhase ?? phase,
			contextTokens: prefilling ? undefined : contextTokens, elapsedSeconds, label: progressLabel }));
	}

	function begin(ctx) {
		stopTimer();
		clearRequestContext();
		runningTools.clear();
		generation = createGenerationMeter({ rateFromStream: true });
		const mode = ctx.mode;
		if (mode !== "tui") {
			startedAt = 0;
			activeMode = mode;
			activeUi = undefined;
			return;
		}
		// Event contexts become deliberately unusable after a Pi session replacement
		// or shutdown. Retain only the already-resolved UI object and scalar mode; a
		// timer or late lifecycle event must never dereference a stale ctx proxy.
		activeMode = mode;
		// The native stats adapter owns its working message. Keep observing the shared request clock.
		const backend = piBackendFor(ctx.model);
		streamOnly = backend?.telemetry === "usage-stream";
		prefill = undefined;
		progressLabel = backend?.progressLabel ?? "Pi";
		activeUi = nativeTelemetryOrigin(ctx.model) ? undefined : ctx.ui;
		if (activeUi) scheduler.bind?.(ctx);
		startedAt = monotonicNow();
		finishedAt = 0;
		providerHeadersReceived = false;
		lastProgressAt = undefined;
		resetSchedulerObservation();
		toolsFinishedAt = 0;
		argumentsStartedAt = 0;
		generatingToolName = undefined;
		phase = "preparing request";
		contextTokens = ctx.getContextUsage()?.tokens ?? undefined;
		if (!activeUi) return;
		activeUi.setStatus?.(STATUS_KEY, undefined);
		render();
		timer = setInterval(render, TICK_MS);
		timer.unref?.();
	}

	function finish() {
		stopTimer();
		clearRequestContext();
		runningTools.clear();
		generation = createGenerationMeter({ rateFromStream: true });
		scheduler.clear?.();
			resetSchedulerObservation();
		if (requestTiming) lastTiming = requestTiming;
		requestTiming = undefined;
		activeSampling = undefined;
		if (activeMode === "tui") activeUi?.setWorkingMessage();
		startedAt = 0;
		activeMode = undefined;
		activeUi = undefined;
	}

	// Clear the last-response footer left by an earlier extension version and
	// register this Pi window with the singleton scheduler telemetry stream.
	pi.on("session_start", (_event, ctx) => {
		finish();
		cycleTiming.reset("session_start");
		lastTiming = nextRequestFromToolsAt = undefined;
		ctx.ui?.setStatus?.(STATUS_KEY, undefined);
		scheduler.start?.(ctx);
	});
	pi.on("session_switch", (_event, ctx) => {
		finish();
		cycleTiming.reset("session_switch");
		lastTiming = nextRequestFromToolsAt = undefined;
		ctx.ui?.setStatus?.(STATUS_KEY, undefined);
		scheduler.start?.(ctx);
	});
	pi.on("agent_start", (_event, ctx) => {
		cycleTiming.agentStart();
		begin(ctx);
	});
	pi.on("message_start", ({ message }) => {
		if (message?.role === "user") cycleTiming.submitted?.(message[Symbol.for("qwen-r9700:prompt-start:v1")]);
	});

		pi.on("before_provider_request", (event, ctx) => {
				if (event.payload?.stream === true) cycleTiming.request(event.payload);
			const replacementPayload = enableContinuousUsage(event, ctx);
			const observedSampling = samplingValues(replacementPayload ?? event?.payload);
			activeSampling = observedSampling;
			if (observedSampling) lastSampling = observedSampling;
			// One agent turn may contain several independent model requests separated by
		// tool execution.  Restart the rate/TTFT clock for every provider request so
		// tool runtime and the next request's KV restore/prefill are never reported as
		// decode time for the previous response.
			const ignoreRequestId = (requestTiming ?? lastTiming)?.backend?.request_id;
			if (requestTiming) lastTiming = requestTiming;
			// Install the exclusion before begin() performs its initial redraw.
			let contextBaselineRequestId;
			try { contextBaselineRequestId = scheduler.read?.(Date.now())?.requestPhase?.request_id; }
			catch { /* No measured prompt is available until a new phase row arrives. */ }
			requestTiming = { ignoreRequestId, contextBaselineRequestId };
			begin(ctx);
			if (startedAt === 0) { requestTiming = undefined; return replacementPayload; }
			if (activeUi) bindRequestContext(ctx);
			requestTiming.toolGapMs = nextRequestFromToolsAt === undefined ? undefined : startedAt - nextRequestFromToolsAt;
			nextRequestFromToolsAt = undefined;
		contextTokens = ctx.getContextUsage()?.tokens ?? contextTokens;
		phase = "finalizing and sending request";
		render();
		return replacementPayload;
	});

	pi.on("after_provider_response", () => {
		cycleTiming.headers();
		if (startedAt === 0) return;
			providerHeadersReceived = true;
			lastProgressAt = monotonicNow();
			if (requestTiming) requestTiming.headersMs = monotonicNow() - startedAt;
		phase = "backend response open; locating scheduler state";
		render();
	});

	pi.on("message_update", (event) => {
		cycleTiming.update(event.assistantMessageEvent);
		if (startedAt === 0 || finishedAt !== 0) return;
		const update = event.assistantMessageEvent;
		const now = monotonicNow();
		syncRateClock(schedulerObservation(now), now);
		if (streamOnly && update[PROMPT_PROGRESS] && generation.firstDataAt === undefined) {
			lastProgressAt = now;
			const { total, cache, processed, time_ms } = update[PROMPT_PROGRESS];
			prefill = samplePrefill(prefill, { prompt: total, cached: cache, prepared: processed - cache, elapsed: time_ms });
			render();
			return;
		}
		if (streamOnly && requestTiming) {
			requestTiming.generationStats = streamGenerationStats(update.partial) ?? requestTiming.generationStats;
		}
		const outputTokens = reportedOutputTokens(update);
		const terminal = update.type === "done" || update.type === "error";
		const hasDelta = ["thinking_delta", "text_delta", "toolcall_delta"].includes(update.type) &&
			typeof update.delta === "string" && update.delta.length > 0;
		const hadFirstData = generation.firstDataAt !== undefined;
		const active = generation.observe(outputTokens, hasDelta, now, { terminal });
		if (active && requestTiming?.snapshotRestore) requestTiming.snapshotRestore.done = true;
		// Usage can advance before the adapter releases buffered tool-call text.
		// Duplicate counters, empty deltas and lifecycle events are not new output.
		if (!hadFirstData && generation.firstDataAt !== undefined) {
			if (requestTiming) requestTiming.firstDataMs = generation.firstDataAt - startedAt;
			if (argumentsStartedAt === 0) phase = "generating (buffered output)";
		}
		if (update.type === "toolcall_start" || update.type === "toolcall_delta") {
			// Read only the tool name at the event's index, never its arguments.
			if (update.type === "toolcall_start") {
				argumentsStartedAt = monotonicNow();
				generatingToolName = undefined;
			}
			const block = update.partial?.content?.[update.contentIndex];
			const name = block?.type === "toolCall" ? block.name : undefined;
			if (typeof name === "string" && /^[\w.-]{1,80}$/.test(name)) generatingToolName = name;
			argumentsStartedAt ||= monotonicNow();
			phase = `generating ${generatingToolName ?? "tool"} arguments`;
			render();
			return;
		}
		// Pi's patched OpenAI adapter forwards continuous usage chunks even when
		// the provider is buffering an incomplete structured tool call. They carry
		// no content delta, so retain the current phase and refresh only the exact
		// counter/rate.
		if (update.type === "usage_update") {
			render();
			return;
		}
		if (update.type === "done" || update.type === "error") {
			finishedAt = monotonicNow();
			clearRequestContext();
			render();
			return;
		}
		if (update.type !== "thinking_delta" && update.type !== "text_delta") return;
		if (hasDelta) {
			argumentsStartedAt = 0;
			generatingToolName = undefined;
			phase = update.type === "thinking_delta" ? "reasoning" : "answer";
		}
		render();
	});

	pi.on("message_end", (event) => {
		cycleTiming.messageEnd(event.message);
		if (startedAt === 0 || event.message?.role !== "assistant") return;
		clearRequestContext();
		const now = monotonicNow();
		const outputTokens = event.message?.usage?.output;
		const active = generation.observe(Number.isSafeInteger(outputTokens) && outputTokens >= 0 ? outputTokens : undefined,
			false, now, { terminal: true });
		if (active && requestTiming?.snapshotRestore) requestTiming.snapshotRestore.done = true;
		finishedAt ||= now;
		render();
	});

	pi.on("tool_execution_start", (event) => {
		cycleTiming.toolStart(event);
		if (startedAt === 0) return;
		// Track only tool identity and duration, never its arguments or output.
		const name = typeof event.toolName === "string" && /^[\w.-]{1,80}$/.test(event.toolName) ? event.toolName : "tool";
		runningTools.set(event.toolCallId, { name, startedAt: monotonicNow() });
		toolsFinishedAt = 0;
		render();
	});

	pi.on("tool_execution_end", (event) => {
		cycleTiming.toolEnd(event);
		if (startedAt === 0 || !runningTools.delete(event.toolCallId)) return;
			if (runningTools.size === 0) nextRequestFromToolsAt = toolsFinishedAt = monotonicNow();
		render();
	});

	pi.on("turn_end", (event) => {
		cycleTiming.turnEnd(event);
		// Next-turn context preparation follows this event. Keep its one-line
		// wait visible until the provider request, cancellation or agent end.
		if (startedAt !== 0 && toolsFinishedAt !== 0 &&
			event.message?.stopReason === "toolUse" && event.toolResults?.length > 0) {
			render();
			return;
		}
		finish();
	});
	pi.on("agent_end", (event) => { cycleTiming.agentEnd(event); finish(); });
	pi.on("agent_settled", () => {
		cycleTiming.finish("agent_settled");
		nextRequestFromToolsAt = undefined;
		finish();
	});
	pi.on("session_before_compact", () => { cycleTiming.compactionStart(); finish(); });
	pi.on("session_compact", () => cycleTiming.compactionEnd());
	pi.on("session_shutdown", async () => {
			finish();
			unsubscribe?.();
		scheduler.stop?.();
		await cycleTiming.close();
	});
}
