const STATUS_KEY = "qwen-repetition-guard";
const TARGET_API = "openai-completions";
const TARGET_MODEL = "qwen3.8-27b-frozenlock";
const TARGET_PROVIDER = "qwen-r9700";

export const REPETITION_DETECTION = Object.freeze({
	max_pattern_size: 8,
	min_pattern_size: 1,
	min_count: 7,
});

const STOCHASTIC_FALLBACK = Object.freeze({
	temperature: 1,
	top_p: 0.95,
	top_k: 20,
});

const RETRYABLE_REPETITION_ERROR =
	"Qwen repetition guard server error: a periodic suffix was blocked before release; retrying once with stock stochastic sampling";
const TERMINAL_REPETITION_ERROR =
	"Qwen repetition guard stopped the response because repetition recurred during stochastic recovery";

function isRecord(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isTargetContext(ctx) {
	return ctx?.model?.provider === TARGET_PROVIDER && ctx.model.api === TARGET_API;
}

function isTargetPayload(payload) {
	return isRecord(payload) && payload.model === TARGET_MODEL && payload.stream === true;
}

function isGreedy(payload) {
	return payload.temperature === 0 && payload.top_p === 1 && payload.top_k === 1;
}

function isStochastic(payload) {
	return (
		payload.temperature === STOCHASTIC_FALLBACK.temperature &&
		payload.top_p === STOCHASTIC_FALLBACK.top_p &&
		payload.top_k === STOCHASTIC_FALLBACK.top_k
	);
}

function isRepetitionStop(message) {
	return (
		message?.role === "assistant" &&
		message.stopReason === "error" &&
		(message.rawStopReason === "repetition" ||
			message.errorMessage === "Provider finish_reason: repetition")
	);
}

function guardedPayload(payload, useFallback) {
	return {
		...payload,
		...(useFallback ? STOCHASTIC_FALLBACK : {}),
		repetition_detection: { ...REPETITION_DETECTION },
	};
}

function rejectedMessage(message, retryable) {
	return {
		...message,
		content: [],
		stopReason: "error",
		rawStopReason: "repetition",
		errorMessage: retryable ? RETRYABLE_REPETITION_ERROR : TERMINAL_REPETITION_ERROR,
	};
}

export default function qwenRepetitionGuard(pi) {
	let recoveryState = "none";
	let requestMode = "none";

	pi.on("before_provider_request", (event, ctx) => {
		if (!isTargetContext(ctx) || !isTargetPayload(event?.payload)) return undefined;

		const useFallback = recoveryState === "pending" || recoveryState === "active";
		if (useFallback) {
			recoveryState = "active";
			requestMode = "fallback";
			if (ctx.mode === "tui") {
				ctx.ui.setStatus?.(STATUS_KEY, "Qwen repetition blocked; stochastic recovery in progress");
			}
		} else if (isGreedy(event.payload)) {
			requestMode = "greedy";
		} else if (isStochastic(event.payload)) {
			requestMode = "stochastic";
		} else {
			requestMode = "other";
		}

		return guardedPayload(event.payload, useFallback);
	});

	pi.on("message_end", (event, ctx) => {
		const message = event?.message;
		if (message?.role !== "assistant" || message.provider !== TARGET_PROVIDER || message.api !== TARGET_API) {
			return undefined;
		}

		if (isRepetitionStop(message)) {
			const retryable =
				(requestMode === "greedy" || requestMode === "stochastic") &&
				recoveryState === "none";
			recoveryState = retryable ? "pending" : "none";
			requestMode = "none";
			if (ctx.mode === "tui") {
				ctx.ui.setStatus?.(
					STATUS_KEY,
					retryable
						? "Qwen repetition blocked; retrying once with stochastic sampling"
						: "Qwen repetition blocked again; stopped safely",
				);
			}
			return { message: rejectedMessage(message, retryable) };
		}

		if (recoveryState === "active" && message.stopReason !== "error" && message.stopReason !== "aborted") {
			recoveryState = "none";
			requestMode = "none";
			if (ctx.mode === "tui") {
				ctx.ui.setStatus?.(STATUS_KEY, "Qwen repetition recovery succeeded");
			}
		}
		return undefined;
	});

	pi.on("agent_settled", () => {
		// A pending recovery can remain only when Pi auto-retry was disabled or a
		// non-retryable transport failure ended the run. Never carry it into the
		// next user turn.
		recoveryState = "none";
		requestMode = "none";
	});
}
