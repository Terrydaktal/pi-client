import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";

const TARGET_PROVIDER = "qwen-r9700";
const TARGET_API = "openai-completions";
const TARGET_MODEL = "qwen3.8-27b-frozenlock";
const ENABLE_ENV = "QWEN_PI_FIXED_SLOT_RESUME";
const SESSION_ENV = "QWEN_PI_FIXED_SLOT_SESSION_ID";
const BRANCH_ENV = "QWEN_PI_FIXED_SLOT_BRANCH";
const MANIFEST_ENV = "QWEN_PI_FIXED_SLOT_MANIFEST_SHA256";
const MODE_ENV = "QWEN_PI_FIXED_SLOT_MODE";
const SNAPSHOT_TOKENS_ENV = "QWEN_PI_FIXED_SLOT_SNAPSHOT_TOKENS";
const BOOTSTRAP_BASE_URL_ENV = "QWEN_PI_FIXED_SLOT_BOOTSTRAP_BASE_URL";
const BOOTSTRAP_OUTPUT_ENV = "QWEN_PI_FIXED_SLOT_BOOTSTRAP_OUTPUT";
const PREFIX_SHA256_ENV = "QWEN_PI_FIXED_SLOT_PREFIX_SHA256";
const TOKEN_DIGEST_DOMAIN = Buffer.from("qwen-r9700-token-ids-u32be-v1\0", "utf8");

function isRecord(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isIdentifier(value) {
	return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
}

function isSha256(value) {
	return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function loadContract() {
	if (process.env[ENABLE_ENV] !== "1") return undefined;
	const sessionId = process.env[SESSION_ENV];
	const branch = process.env[BRANCH_ENV];
	const manifest = process.env[MANIFEST_ENV];
	const mode = process.env[MODE_ENV] ?? "resume";
	const prefixSha256 = process.env[PREFIX_SHA256_ENV];
	const snapshotTokens = Number(process.env[SNAPSHOT_TOKENS_ENV] ?? "60298");
	if (!isIdentifier(sessionId)) throw new Error(`${SESSION_ENV} is missing or invalid`);
	if (!isIdentifier(branch)) throw new Error(`${BRANCH_ENV} is missing or invalid`);
	if (mode !== "resume" && mode !== "capture" && mode !== "resume_checkpoint") {
		throw new Error(`${MODE_ENV} must be exactly resume, resume_checkpoint, or capture`);
	}
	if (!Number.isSafeInteger(snapshotTokens) || snapshotTokens < 60_298 || snapshotTokens > 253_792) {
		throw new Error(`${SNAPSHOT_TOKENS_ENV} is missing or invalid`);
	}
	if (mode === "resume" && !isSha256(manifest)) {
		throw new Error(`${MANIFEST_ENV} is missing or invalid`);
	}
	if ((mode === "resume" || mode === "resume_checkpoint") && !isSha256(prefixSha256)) {
		throw new Error(`${PREFIX_SHA256_ENV} is missing or invalid`);
	}
	if ((mode === "capture" || mode === "resume_checkpoint") && manifest !== undefined && manifest !== "") {
		throw new Error(`${MANIFEST_ENV} must be absent in capture mode`);
	}
	if (mode === "capture" && prefixSha256 !== undefined && prefixSha256 !== "") {
		throw new Error(`${PREFIX_SHA256_ENV} must be absent in capture mode`);
	}
	return Object.freeze({
		mode,
		prefixSha256,
		snapshotTokens,
		qwen_250k_cache: Object.freeze({
			branch,
			checkpoint_tokens: null,
			manifest_sha256: mode === "capture" || mode === "resume_checkpoint" ? null : manifest,
			mode,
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

function sameContract(value, expected) {
	const cache = value?.qwen_250k_cache;
	return (
		isRecord(value) &&
		Object.keys(value).length === 1 &&
		isRecord(cache) &&
		Object.keys(cache).length === 5 &&
		cache.branch === expected.branch &&
		cache.checkpoint_tokens === expected.checkpoint_tokens &&
		cache.manifest_sha256 === expected.manifest_sha256 &&
		cache.mode === expected.mode &&
		cache.session_id === expected.session_id
	);
}

function tokenDigest(tokens) {
	const hash = createHash("sha256");
	hash.update(TOKEN_DIGEST_DOMAIN);
	const length = Buffer.allocUnsafe(8);
	length.writeBigUInt64BE(BigInt(tokens.length));
	hash.update(length);
	const encoded = Buffer.allocUnsafe(tokens.length * 4);
	for (let index = 0; index < tokens.length; index += 1) {
		const token = tokens[index];
		if (!Number.isInteger(token) || token < 0 || token > 0xffffffff) {
			throw new Error("tokenizer returned an invalid token ID");
		}
		encoded.writeUInt32BE(token, index * 4);
	}
	hash.update(encoded);
	return hash.digest("hex");
}

async function postJson(url, body, headers = {}) {
	const response = await fetch(url, {
		body: JSON.stringify(body),
		headers: { "content-type": "application/json", ...headers },
		method: "POST",
	});
	const text = await response.text();
	if (!response.ok) {
		throw new Error(`snapshot bootstrap POST ${url} failed with HTTP ${response.status}`);
	}
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new Error(`snapshot bootstrap POST ${url} returned invalid JSON`);
	}
	return parsed;
}

function tokenizePayload(payload) {
	const result = { model: payload.model, messages: payload.messages };
	for (const key of [
		"add_generation_prompt",
		"add_special_tokens",
		"chat_template",
		"chat_template_kwargs",
		"continue_final_message",
		"tools",
	]) {
		if (payload[key] !== undefined) result[key] = payload[key];
	}
	return result;
}

function scrubbedAbortPayload(payload) {
	return {
		max_tokens: 1,
		messages: [{ content: ".", role: "user" }],
		model: payload.model,
		stream: false,
		temperature: 0,
		top_p: 1,
	};
}

function stopProviderRequest(ctx, payload, error) {
	if (error !== undefined) {
		const message = error instanceof Error ? error.message : String(error);
		process.stderr.write(`pi-remote-qwen: ${message}\n`);
	}
	ctx.abort();
	ctx.shutdown();
	return scrubbedAbortPayload(payload);
}

async function validateResumePrefix(payload, contract) {
	const baseUrl = process.env[BOOTSTRAP_BASE_URL_ENV];
	if (typeof baseUrl !== "string" || !/^http:\/\/127\.0\.0\.1:\d+$/.test(baseUrl)) {
		throw new Error(`${BOOTSTRAP_BASE_URL_ENV} is missing or invalid`);
	}
	const tokenized = await postJson(`${baseUrl}/tokenize`, tokenizePayload(payload));
	if (!Array.isArray(tokenized.tokens) || tokenized.tokens.length < contract.snapshotTokens) {
		throw new Error(
			`snapshot resume prompt has ${tokenized.tokens?.length ?? "unknown"} tokens; ` +
				`need at least ${contract.snapshotTokens}`,
		);
	}
	const observed = tokenDigest(tokenized.tokens.slice(0, contract.snapshotTokens));
	if (observed !== contract.prefixSha256) {
		throw new Error(
			`snapshot resume prefix digest differs: observed=${observed} ` +
				`expected=${contract.prefixSha256} prompt_tokens=${tokenized.tokens.length}; ` +
				"refusing a cold fallback",
		);
	}
	return tokenized.tokens;
}

async function bootstrapSnapshot(payload, contract) {
	const baseUrl = process.env[BOOTSTRAP_BASE_URL_ENV];
	const output = process.env[BOOTSTRAP_OUTPUT_ENV];
	if (typeof baseUrl !== "string" || !/^http:\/\/127\.0\.0\.1:\d+$/.test(baseUrl)) {
		throw new Error(`${BOOTSTRAP_BASE_URL_ENV} is missing or invalid`);
	}
	if (typeof output !== "string" || !output.startsWith("/")) {
		throw new Error(`${BOOTSTRAP_OUTPUT_ENV} is missing or invalid`);
	}
	const tokenized = await postJson(`${baseUrl}/tokenize`, tokenizePayload(payload));
	if (!Array.isArray(tokenized.tokens) || tokenized.tokens.length < contract.snapshotTokens) {
		throw new Error(
			`snapshot bootstrap prompt has ${tokenized.tokens?.length ?? "unknown"} tokens; ` +
				`need at least ${contract.snapshotTokens}`,
		);
	}
	const prefix = tokenized.tokens.slice(0, contract.snapshotTokens);
	const requestId = `pi-snapshot-${contract.qwen_250k_cache.session_id}`;
	const captured = await postJson(
		`${baseUrl}/v1/completions`,
		{
			kv_transfer_params: { qwen_250k_cache: contract.qwen_250k_cache },
			max_tokens: 1,
			model: payload.model,
			prompt: prefix,
			stream: false,
			temperature: 0,
			top_p: 1,
		},
		{ "x-request-id": requestId },
	);
	if (captured?.usage?.prompt_tokens !== contract.snapshotTokens) {
		throw new Error("snapshot bootstrap completion did not consume the exact snapshot prefix");
	}
	writeFileSync(
		output,
		`${JSON.stringify(
			{
				branch: contract.qwen_250k_cache.branch,
				prefix_token_ids_sha256: tokenDigest(prefix),
				prompt_tokens: tokenized.tokens.length,
				schema: "urn:qwen-r9700:pi-fixed-slot-bootstrap:v1",
				session_id: contract.qwen_250k_cache.session_id,
				snapshot_tokens: contract.snapshotTokens,
			},
			null,
			2,
		)}\n`,
		{ encoding: "utf8", flag: "wx", mode: 0o600 },
	);
}

export default function qwenFixedSlotResume(pi) {
	const contract = loadContract();
	let bootstrapPromise;
	pi.on("before_provider_request", async (event, ctx) => {
		const payload = event?.payload;
		if (contract === undefined || !isTarget(ctx, payload)) return undefined;
		if (contract.mode === "capture") {
			bootstrapPromise ??= bootstrapSnapshot(payload, contract);
			try {
				await bootstrapPromise;
				return stopProviderRequest(ctx, payload);
			} catch (error) {
				return stopProviderRequest(ctx, payload, error);
			}
		}
		let tokenIds;
		try {
			// Revalidate every outgoing request. A branch edit can change tokens
			// before the fixed boundary after an earlier request has succeeded.
			tokenIds = await validateResumePrefix(payload, contract);
		} catch (error) {
			return stopProviderRequest(ctx, payload, error);
		}
		const requestContract =
			contract.mode === "resume_checkpoint"
				? { ...contract.qwen_250k_cache, checkpoint_tokens: tokenIds.length }
				: contract.qwen_250k_cache;
		if (payload.kv_transfer_params !== undefined) {
			const existing = payload.kv_transfer_params;
			if (!sameContract(existing, requestContract)) {
				return stopProviderRequest(
					ctx,
					payload,
					new Error("fixed-slot resume request already contains a different kv_transfer_params contract"),
				);
			}
			return payload;
		}
		return {
			...payload,
			kv_transfer_params: { qwen_250k_cache: requestContract },
		};
	});
}
