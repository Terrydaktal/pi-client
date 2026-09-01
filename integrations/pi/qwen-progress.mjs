const TICK_MS = 1000;
const MIN_LIVE_RATE_SECONDS = 0.5;
const STATUS_KEY = "qwen-output-rate";
const TARGET_API = "openai-completions";
const TARGET_PROVIDER = "qwen-r9700";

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

function monotonicNow() {
	return typeof globalThis.performance?.now === "function" ? globalThis.performance.now() : Date.now();
}

function enableContinuousUsage(event, ctx) {
	if (ctx?.model?.provider !== TARGET_PROVIDER || ctx.model.api !== TARGET_API) return undefined;

	const payload = event?.payload;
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

function reportedOutputTokens(update) {
	const message =
		update?.type === "done"
			? update.message
			: update?.type === "error"
				? update.error
				: update?.partial;
	const output = message?.usage?.output;
	return Number.isSafeInteger(output) && output >= 0 ? output : undefined;
}

export default function qwenProgress(pi) {
	let timer;
	let startedAt = 0;
	let firstDataAt = 0;
	let contextTokens;
	let phase = "preparing request";
	let exactOutputTokens;
	let firstDataOutputTokens;
	let finishedAt = 0;
	let activeContext;

	function postFirstRate(now, minimumSeconds = MIN_LIVE_RATE_SECONDS) {
		if (
			firstDataAt === 0 ||
			exactOutputTokens === undefined ||
			firstDataOutputTokens === undefined ||
			exactOutputTokens <= firstDataOutputTokens
		) {
			return undefined;
		}
		const elapsedSeconds = (Math.max(now, firstDataAt) - firstDataAt) / 1000;
		if (elapsedSeconds <= 0 || elapsedSeconds < minimumSeconds) return undefined;
		return (exactOutputTokens - firstDataOutputTokens) / elapsedSeconds;
	}

	function publishFinalRate(ctx) {
		if (ctx.mode !== "tui" || firstDataAt === 0 || exactOutputTokens === undefined) return;
		const rate = postFirstRate(finishedAt || monotonicNow(), 0);
		const rateText = rate === undefined ? "short response" : `${rate.toFixed(1)} tok/s post-first`;
		const firstData = formatFirstData(firstDataAt - startedAt);
		ctx.ui.setStatus?.(
			STATUS_KEY,
			`Qwen ${rateText} \u2022 ${exactOutputTokens.toLocaleString("en-US")} output tok \u2022 first data ${firstData}`,
		);
	}

	function stopTimer() {
		if (timer !== undefined) {
			clearInterval(timer);
			timer = undefined;
		}
	}

	function render(ctx) {
		if (ctx.mode !== "tui" || startedAt === 0) return;

		const now = monotonicNow();
		const elapsedSeconds = Math.max(0, Math.floor((now - startedAt) / 1000));
		if (firstDataAt !== 0) {
			const firstData = formatFirstData(firstDataAt - startedAt);
			const rate = postFirstRate(now);
			const output =
				exactOutputTokens === undefined
					? "exact tokens pending"
					: `${exactOutputTokens.toLocaleString("en-US")} tok`;
			const rateText =
				rate === undefined ? "measuring exact post-first t/s" : `${rate.toFixed(1)} tok/s post-first`;
			ctx.ui.setWorkingMessage(
				`Qwen ${phase}: ${output} \u2022 ${rateText} ` +
					`\u2022 first data ${firstData} \u2022 ${elapsedSeconds}s`,
			);
			return;
		}

		const formattedContext = formatContextTokens(contextTokens);
		const context = formattedContext === undefined ? "" : ` (~${formattedContext} ctx)`;
		ctx.ui.setWorkingMessage(`Qwen ${phase}${context} \u2022 ${elapsedSeconds}s`);
	}

	function begin(ctx) {
		stopTimer();
		if (ctx.mode !== "tui") {
			startedAt = 0;
			activeContext = undefined;
			return;
		}
		activeContext = ctx;
		startedAt = monotonicNow();
		firstDataAt = 0;
		exactOutputTokens = undefined;
		firstDataOutputTokens = undefined;
		finishedAt = 0;
		phase = "preparing request";
		contextTokens = ctx.getContextUsage()?.tokens ?? undefined;
		ctx.ui.setStatus?.(STATUS_KEY, undefined);
		render(ctx);
		timer = setInterval(() => render(activeContext), TICK_MS);
		timer.unref?.();
	}

	function finish(ctx) {
		stopTimer();
		startedAt = 0;
		activeContext = undefined;
		if (ctx.mode === "tui") ctx.ui.setWorkingMessage();
	}

	pi.on("agent_start", (_event, ctx) => begin(ctx));

	pi.on("before_provider_request", (event, ctx) => {
		const replacementPayload = enableContinuousUsage(event, ctx);
		// One agent turn may contain several independent model requests separated by
		// tool execution.  Restart the rate/TTFT clock for every provider request so
		// tool runtime and the next request's KV restore/prefill are never reported as
		// decode time for the previous response.
		begin(ctx);
		if (startedAt === 0) return replacementPayload;
		contextTokens = ctx.getContextUsage()?.tokens ?? contextTokens;
		phase = "KV lookup/prefill";
		render(ctx);
		return replacementPayload;
	});

	pi.on("after_provider_response", (_event, ctx) => {
		if (startedAt === 0) return;
		// OpenAI streaming response headers can arrive before vLLM has finished
		// prefill, so do not imply that the first model token already exists.
		phase = "KV lookup/prefill (accepted)";
		render(ctx);
	});

	pi.on("message_update", (event, ctx) => {
		if (startedAt === 0) return;
		const update = event.assistantMessageEvent;
		const outputTokens = reportedOutputTokens(update);
		if (outputTokens !== undefined && (exactOutputTokens === undefined || outputTokens >= exactOutputTokens)) {
			exactOutputTokens = outputTokens;
		}
		if (update.type === "done" || update.type === "error") {
			finishedAt = monotonicNow();
			publishFinalRate(ctx);
			return;
		}
		if (
			update.type !== "thinking_delta" &&
			update.type !== "text_delta" &&
			update.type !== "toolcall_delta"
		) {
			return;
		}

		if (firstDataAt === 0) {
			firstDataAt = monotonicNow();
			firstDataOutputTokens = exactOutputTokens ?? 0;
		}
		phase =
			update.type === "thinking_delta"
				? "reasoning"
				: update.type === "toolcall_delta"
					? "tool call"
					: "answer";
		render(ctx);
	});

	pi.on("message_end", (event, ctx) => {
		if (startedAt === 0 || event.message?.role !== "assistant") return;
		const outputTokens = event.message?.usage?.output;
		if (
			Number.isSafeInteger(outputTokens) &&
			outputTokens >= 0 &&
			(exactOutputTokens === undefined || outputTokens >= exactOutputTokens)
		) {
			exactOutputTokens = outputTokens;
		}
		finishedAt = monotonicNow();
		publishFinalRate(ctx);
	});

	pi.on("turn_end", (_event, ctx) => finish(ctx));
	pi.on("agent_end", (_event, ctx) => finish(ctx));
	pi.on("agent_settled", (_event, ctx) => finish(ctx));
	pi.on("session_shutdown", (_event, ctx) => finish(ctx));
}
