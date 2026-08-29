const TARGET_PROVIDER = "qwen-r9700";
const TARGET_API = "openai-completions";
const TARGET_MODEL = "qwen3.8-27b-frozenlock";
const ENABLE_ENV = "QWEN_PI_FIXED_SLOT_RESUME";
const SESSION_ENV = "QWEN_PI_FIXED_SLOT_SESSION_ID";
const BRANCH_ENV = "QWEN_PI_FIXED_SLOT_BRANCH";
const MANIFEST_ENV = "QWEN_PI_FIXED_SLOT_MANIFEST_SHA256";

function isRecord(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isIdentifier(value) {
	return typeof value === "string" && value.length >= 1 && value.length <= 128 && !/\s/.test(value);
}

function isSha256(value) {
	return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function loadContract() {
	if (process.env[ENABLE_ENV] !== "1") return undefined;
	const sessionId = process.env[SESSION_ENV];
	const branch = process.env[BRANCH_ENV];
	const manifest = process.env[MANIFEST_ENV];
	if (!isIdentifier(sessionId)) throw new Error(`${SESSION_ENV} is missing or invalid`);
	if (!isIdentifier(branch)) throw new Error(`${BRANCH_ENV} is missing or invalid`);
	if (!isSha256(manifest)) throw new Error(`${MANIFEST_ENV} is missing or invalid`);
	return Object.freeze({
		qwen_250k_cache: Object.freeze({
			branch,
			manifest_sha256: manifest,
			mode: "resume",
			session_id: sessionId,
		}),
	});
}

function isTarget(ctx, payload) {
	return (
		ctx?.model?.provider === TARGET_PROVIDER &&
		ctx.model.api === TARGET_API &&
		isRecord(payload) &&
		payload.model === TARGET_MODEL
	);
}

function sameContract(value, contract) {
	const cache = value?.qwen_250k_cache;
	return (
		isRecord(value) &&
		Object.keys(value).length === 1 &&
		isRecord(cache) &&
		Object.keys(cache).length === 4 &&
		cache.branch === contract.qwen_250k_cache.branch &&
		cache.manifest_sha256 === contract.qwen_250k_cache.manifest_sha256 &&
		cache.mode === "resume" &&
		cache.session_id === contract.qwen_250k_cache.session_id
	);
}

export default function qwenFixedSlotResume(pi) {
	const contract = loadContract();
	pi.on("before_provider_request", (event, ctx) => {
		const payload = event?.payload;
		if (contract === undefined || !isTarget(ctx, payload)) return undefined;
		if (payload.kv_transfer_params !== undefined) {
			const existing = payload.kv_transfer_params;
			if (!sameContract(existing, contract)) {
				throw new Error("fixed-slot resume request already contains a different kv_transfer_params contract");
			}
			return payload;
		}
		return { ...payload, kv_transfer_params: contract };
	});
}
