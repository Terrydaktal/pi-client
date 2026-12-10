import { readFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
	continuationPrompt, fixtureProbe, fixtures, fixtureStage, fixtureSystem, seedFixture, sha256,
} from "./pi-compaction-replay-fixtures.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const arms = ["baseline", "prompt", "structured", "full-history"];
const defaultExtension = "integrations/pi/qwen-radiance-compaction.ts";
const extensionRecovery = "integrations/pi/qwen-tool-turn-rehydrate.mjs";
const help = `NAME
  pi-compaction-replay — evaluate model actions after Pi compaction

SYNOPSIS
  node scripts/pi-compaction-replay.mjs --config FILE [--profile ID] [--case ID]
      [--repetitions N] [--checkpoints N] [--require-pass]

DESCRIPTION
  Replay identical synthetic histories in the baseline, prompt-only, structured
  and full-history arms using a fixed model profile in each comparison.

OPTIONS
  --config FILE     JSON file defining explicit inference-only test profiles.
  --profile ID      Select a profile. This option can be repeated.
  --case ID         Select a fixture. This option can be repeated.
  --repetitions N   Repetitions per fixture and profile (default 3).
  --checkpoints N   Sequential compact-and-continue probes (default 3).
  --require-pass    Exit 1 if any scored structured continuation fails.
  --help            Show this message.

OPERATION
  Run manual compaction through the Pi SDK, then probe each checkpoint from an
  independent branch. A probe's edits and messages never feed the next checkpoint.
  The JSON report on stdout contains per-run grading, usage and paired results.

EXAMPLES
  node scripts/pi-compaction-replay.mjs --config /tmp/replay.json --case buried-failure

FILES
  scripts/pi-compaction-replay-fixtures.mjs defines the source data and acceptance checks.

PATHS
  SDK and source directories in the config are relative to the config's directory.

SECURITY NOTES
  Use authorized inference endpoints. The runner creates disposable local
  sessions and supplies only synthetic data and fixture tools.

EXIT STATUS
  0 replay completed, 1 execution or required-pass failure, 2 invalid invocation.

AUTHORS
  Pi client contributors
`;

function positive(value, name, maximum) {
	const count = Number(value);
	if (!Number.isInteger(count) || count < 1 || count > maximum) throw new Error(`${name} must be between 1 and ${maximum}`);
	return count;
}

function inferenceProfile(model, keyEnv, id) {
	if (!id || !model?.id || !model.provider || !model.baseUrl || (model.api && model.api !== "openai-completions")) {
		throw new Error("Each profile needs an id and an OpenAI completion model with id, provider and baseUrl");
	}
	const endpoint = new URL(model.baseUrl);
	if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
		throw new Error(`Invalid inference URL for profile ${id}`);
	}
	const contextWindow = positive(model.contextWindow, "contextWindow", 10_000_000);
	const maxTokens = positive(model.maxTokens, "maxTokens", contextWindow);
	const apiKey = keyEnv ? process.env[keyEnv] : undefined;
	if (keyEnv && !apiKey) throw new Error(`Missing environment variable ${keyEnv}`);
	return {
		endpoint, apiKey: apiKey ?? "fixture",
		model: {
			name: model.id, api: "openai-completions", reasoning: false, input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, ...model,
			contextWindow, maxTokens, baseUrl: endpoint.href.replace(/\/$/, ""),
		},
	};
}

function modelProfile(profile, configDir, checkpoints) {
	const successor = inferenceProfile(profile.model, profile.apiKeyEnv, profile.id);
	const summary = profile.summaryModel ? inferenceProfile(profile.summaryModel, profile.summaryApiKeyEnv, profile.id) : successor;
	const choices = Object.fromEntries(arms.map((arm) => {
		const variant = profile.arms?.[arm] ?? {};
		const sourceRoot = resolve(configDir, variant.sourceRoot ?? profile.sourceRoot ?? root);
		const extensions = variant.extensions ?? profile.extensions ?? [defaultExtension];
		return [arm, {
			sdkRoot: resolve(configDir, variant.sdkRoot ?? profile.sdkRoot ?? join(root, "node_modules", "@earendil-works")),
			extensionPaths: [...new Set([...extensions.map((file) => resolve(sourceRoot, file)), join(root, extensionRecovery)])],
			instructions: variant.instructions,
		}];
	}));
	if (profile.compactAtDepths !== undefined && !Array.isArray(profile.compactAtDepths)) throw new Error("compactAtDepths must be an array");
	const compactAtDepths = (profile.compactAtDepths ?? Array.from({ length: checkpoints }, (_, depth) => depth + 1))
		.map((value) => positive(value, "compactAtDepths entry", checkpoints));
	return {
		...profile, successor, summary, choices, compactAtDepths,
		requestTimeoutMs: positive(profile.requestTimeoutMs ?? 180000, "requestTimeoutMs", 900000),
		keepRecentTokens: positive(profile.keepRecentTokens ?? 400, "keepRecentTokens", summary.model.contextWindow),
		backgroundBatches: positive(profile.backgroundBatches ?? 4, "backgroundBatches", 1000),
	};
}

async function withEnv(changes, run) {
	const previous = Object.fromEntries(Object.keys(changes).map((key) => [key, process.env[key]]));
	const apply = (values) => {
		for (const [key, value] of Object.entries(values)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	};
	apply(changes);
	try { return await run(); }
	finally { apply(previous); }
}

function usageRecord(usage) {
	if (!usage || !(usage.totalTokens > 0)) return null;
	const { input, output, cacheRead, cacheWrite, totalTokens, cost } = usage;
	return { input, output, cacheRead, cacheWrite, totalTokens, cost: cost?.total ?? null };
}

function sumUsage(usage) {
	if (usage.some((record) => !record)) return null;
	const total = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 };
	for (const record of usage) {
		for (const key of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"]) total[key] += record[key];
		total.cost = total.cost === null || record.cost === null ? null : total.cost + record.cost;
	}
	return total;
}

function allowance(endpoints, requests) {
	const fetcher = globalThis.fetch;
	const routes = new Map();
	for (const endpoint of endpoints) {
		const apiPath = endpoint.pathname.replace(/\/$/, "");
		const prefix = endpoint.origin + apiPath;
		const tokenizer = endpoint.origin + apiPath.slice(0, apiPath.lastIndexOf("/")) + "/tokenize";
		for (const url of [`${prefix}/chat/completions`, `${prefix}/completions`, `${prefix}/models`]) routes.set(url, "inference");
		for (const url of [`${prefix}/chat/completions/cache-preview`, tokenizer]) routes.set(url, "tokenization");
	}
	return async (input, init) => {
		const url = new URL(input.url ?? input);
		const type = routes.get(url.origin + url.pathname);
		if (!type || url.username || url.password) {
			throw new Error(`Replay blocked an unexpected request to ${url.host}${url.pathname}`);
		}
		requests.push(type);
		return fetcher(input, { ...init, redirect: "error" });
	};
}

async function replayArm({ parent, profile, fixture, trial, arm, checkpoints }) {
	const choice = profile.choices[arm];
	const directory = await mkdtemp(join(parent, `${profile.id}-${fixture.id}-${arm}-`));
	const cwd = join(directory, "workspace");
	const agentDir = join(directory, "agent");
	const archiveDir = join(directory, "archive");
	const sessionDir = join(directory, "sessions");
	await Promise.all([mkdir(cwd), mkdir(agentDir), mkdir(sessionDir)]);
	return withEnv({
		PI_OFFLINE: "1", PI_CODING_AGENT_DIR: agentDir,
		PI_COMPACTION_VARIANT: arm === "full-history" ? "baseline" : arm,
		QWEN_PI_TOOL_RESULT_DIR: archiveDir, QWEN_PI_TOOL_TURN_ARCHIVE_ROOT: undefined,
		QWEN_RADIANCE_CACHE_ABI: undefined, QWEN_RADIANCE_CONNECTION_STATE: undefined,
		QWEN_PI_BACKEND_LIFECYCLE: undefined, QWEN_PI_SERVICE_PROFILES: undefined,
		QWEN_PI_FIXED_SLOT_RESUME: undefined, RADIANCE_COMPACTION_CAPTURE_BEFORE_NETWORK: undefined,
	}, async () => {
		const defaultFetch = globalThis.fetch;
		const requests = [];
		globalThis.fetch = allowance([profile.successor.endpoint, profile.summary.endpoint], requests);
		try {
			return await runProbes({
				cwd, agentDir, archiveDir, sessionDir, choice, profile, fixture, trial, arm, checkpoints, requests,
			});
		} finally {
			globalThis.fetch = defaultFetch;
		}
	});
}

function transportRecord(requests) {
	return { httpRequests: requests.length, tokenizationRequests: requests.filter((type) => type === "tokenization").length };
}

async function runProbes({ cwd, agentDir, archiveDir, sessionDir, choice, profile, fixture, trial, arm, checkpoints, requests }) {
	const { successor, summary } = profile;
	const { model } = successor;
	const fromSdk = (file) => import(pathToFileURL(join(choice.sdkRoot, file)));
	const [
		{ createAgentSession }, { SessionManager }, { SettingsManager }, { DefaultResourceLoader }, { streamSimpleOpenAICompletions },
	] = await Promise.all([
		fromSdk("pi-coding-agent/dist/core/sdk.js"), fromSdk("pi-coding-agent/dist/core/session-manager.js"),
		fromSdk("pi-coding-agent/dist/core/settings-manager.js"), fromSdk("pi-coding-agent/dist/core/resource-loader.js"),
		fromSdk("pi-ai/dist/compat.js"),
	]);
	let sessionManager = SessionManager.create(cwd, sessionDir);
	const settingsManager = SettingsManager.inMemory({
		compaction: { enabled: false, keepRecentTokens: profile.keepRecentTokens, reserveTokens: summary.model.maxTokens },
		retry: { enabled: false },
	}, { projectTrusted: true });
	const rows = [], history = [], compactionUsage = [];
	let compactionTime = 0;
	let stoppedCompacting = false;
	let previousAnchor;
	for (let depth = 1; depth <= checkpoints; depth++) {
		const stage = fixtureStage(fixture, depth, model, profile.backgroundBatches);
		history.push(...stage);
		const triggered = arm !== "full-history" && profile.compactAtDepths.includes(depth);
		const row = { profile: profile.id, fixture: fixture.id, trial, arm, depth, triggered, snapshot: sha256(JSON.stringify(history)) };
		rows.push(row);
		if (stoppedCompacting) {
			row.status = "blocked-by-previous-compaction";
			continue;
		}
		if (previousAnchor) {
			sessionManager = SessionManager.open(sessionManager.getSessionFile(), sessionDir, cwd);
			sessionManager.branch(previousAnchor);
		}
		stage.forEach((message) => sessionManager.appendMessage(message));
		await seedFixture(cwd, archiveDir, fixture);
		const probe = fixtureProbe(cwd, fixture);
		const phase = { value: triggered ? "compaction" : "continuation", requests: 0 };
		const credentials = () => phase.value === "compaction" ? summary.apiKey : successor.apiKey;
		const modelRuntime = {
			getModel: (provider, id) => [model, summary.model].find((candidate) => candidate.provider === provider && candidate.id === id),
			getAvailableSnapshot: () => [model, summary.model], hasConfiguredAuth: () => true,
			isUsingOAuth: () => false,
			getAuth: async () => ({ auth: { apiKey: credentials() }, env: {} }),
			streamSimple: (selected, context, options = {}) => {
				phase.requests++;
				if (phase.value === "continuation" && phase.requests > 12) throw new Error("Replay continuation exceeded 12 model requests");
				return streamSimpleOpenAICompletions(selected, context, {
					...options, apiKey: credentials(), fetch: globalThis.fetch,
					signal: AbortSignal.any([options.signal, AbortSignal.timeout(profile.requestTimeoutMs)].filter(Boolean)),
					...(phase.value === "continuation" ? { temperature: profile.temperature ?? 0 } : {}),
				});
			},
		};
		const resourceLoader = new DefaultResourceLoader({
			cwd, agentDir, settingsManager, noExtensions: true, noSkills: true,
			noPromptTemplates: true, noThemes: true, noContextFiles: true,
			additionalExtensionPaths: choice.extensionPaths, systemPrompt: fixtureSystem,
		});
		await resourceLoader.reload();
		const errors = resourceLoader.getExtensions().errors;
		if (errors.length) throw new Error(errors.map(({ path, error }) => `${path}: ${error}`).join("\n"));
		const notices = [];
		const openSession = async (selected, thinkingLevel) => {
			const { session } = await createAgentSession({
				cwd, agentDir, settingsManager, sessionManager, resourceLoader, modelRuntime, model: selected,
				thinkingLevel: thinkingLevel ?? "off",
				noTools: "all", tools: [...probe.tools.map(({ name }) => name), "rehydrate_tool_result"],
				customTools: probe.tools,
			});
			await session.bindExtensions({ uiContext: { notify: (value) => notices.push(value) } });
			return session;
		};
		const summaryThinking = profile.summaryThinking ?? profile.thinking;
		let session = await openSession(triggered ? summary.model : model, triggered ? summaryThinking : profile.thinking);
		try {
			// Native checkpoint streams bypass modelRuntime. Give both compaction
			// and continuation a deadline, including when the provider never sends usage.
			const stageStart = performance.now();
			const requestStart = requests.length;
			if (triggered) {
				try {
					const result = await withDeadline(profile, () => session.abort(), () => session.compact(choice.instructions));
					const wallMs = Math.round(performance.now() - stageStart);
					const usage = usageRecord(result.usage);
					row.compaction = {
						wallMs, usage, requests: result.details?.summaryRequests ?? phase.requests,
						tokensBefore: result.tokensBefore, summaryBytes: Buffer.byteLength(result.summary),
						...transportRecord(requests.slice(requestStart)),
					};
					compactionUsage.push(usage);
					compactionTime += wallMs;
				} catch (error) {
					row.status = "compaction-error";
					row.error = error.message;
					row.compaction = { wallMs: Math.round(performance.now() - stageStart), ...transportRecord(requests.slice(requestStart)) };
					row.notices = notices;
					stoppedCompacting = true;
					continue;
				}
			}

			const anchor = sessionManager.getLeafId();
			previousAnchor = anchor;
			try {
				phase.value = "continuation";
				phase.requests = 0;
				if (triggered && (summary !== successor || summaryThinking !== profile.thinking)) {
					session.dispose();
					session = await openSession(model, profile.thinking);
				}
				const promptStarted = performance.now();
				const promptRequestStart = requests.length;
				await withDeadline(profile, () => session.abort(), () => session.prompt(continuationPrompt));
				const assistantError = sessionManager.getBranch().at(-1)?.message;
				const branch = sessionManager.getBranch();
				const entries = branch.slice(branch.findIndex(({ id }) => id === anchor) + 1);
				const continuationMessages = entries.filter((entry) => entry.type === "message").map((entry) => entry.message);
				row.grade = await probe.grade(continuationMessages, entries);
				const usageOf = (messages) => sumUsage(messages.filter((message) => message.role === "assistant").map((message) => usageRecord(message.usage)));
				const verificationIndex = row.grade.verifyCallId
					? continuationMessages.findIndex((message) => message.role === "toolResult" && message.toolCallId === row.grade.verifyCallId) : -1;
				row.continuation = {
					wallMs: Math.round(performance.now() - promptStarted), requests: phase.requests,
					usage: usageOf(continuationMessages),
					...transportRecord(requests.slice(promptRequestStart)),
				};
				row.chainCompaction = { wallMs: compactionTime, usage: sumUsage(compactionUsage) };
				if (row.grade.passed && verificationIndex >= 0 && probe.verifiedAt !== undefined) {
					const actionMs = Math.round(probe.verifiedAt - promptStarted);
					const actionUsage = usageOf(continuationMessages.slice(0, verificationIndex));
					row.throughVerifiedAction = {
						wallMs: (row.compaction?.wallMs ?? 0) + actionMs,
						usage: sumUsage([...(row.compaction ? [row.compaction.usage] : []), actionUsage]),
						chainWallMs: compactionTime + actionMs,
						chainUsage: sumUsage([...compactionUsage, actionUsage]),
					};
				}
				row.status = row.grade.passed ? "pass" : "fail";
				if (assistantError?.role === "assistant" && ["error", "aborted"].includes(assistantError.stopReason)) {
					row.status = classifyError(arm, assistantError.errorMessage);
					row.error = assistantError.errorMessage ?? assistantError.stopReason;
				}
			} catch (error) {
				row.status = classifyError(arm, error.message);
				row.error = error.message;
			} finally {
				sessionManager.branch(anchor);
			}
		} finally {
			session.dispose();
			if (notices.length) row.notices = notices;
		}
	}
	return rows;
}

async function withDeadline(profile, cancel, run) {
	const timer = setTimeout(() => { void cancel(); }, profile.requestTimeoutMs);
	try { return await run(); }
	finally { clearTimeout(timer); }
}

function classifyError(arm, message = "") {
	const overflow = /context.length|context.window|too many tokens|maximum context|prompt is too long|input length.+exceeds/i.test(message);
	return arm === "full-history" && overflow ? "full-history-too-large" : "continuation-error";
}

function pairedResults(rows) {
	const groups = new Map();
	for (const row of rows) {
		const key = JSON.stringify([row.profile, row.fixture, row.depth, row.trial]);
		if (!groups.has(key)) groups.set(key, {});
		groups.get(key)[row.arm] = row;
	}
	const difference = (candidate, reference) => candidate == null || reference == null ? null : candidate - reference;
	return [...groups.values()].map((group) => {
		const { profile, fixture, depth, trial, snapshot } = Object.values(group)[0];
		const comparisons = [];
		for (const [candidate, reference] of [["prompt", "baseline"], ["structured", "prompt"], ["structured", "baseline"], ["structured", "full-history"]]) {
			const left = group[candidate], right = group[reference];
			const comparable = [left?.status, right?.status].every((status) => ["pass", "fail"].includes(status));
			comparisons.push({
				candidate, reference, comparable,
				outcome: comparable ? `${left.status}:${right.status}` : null,
				constraintViolationsDelta: difference(left?.grade?.constraintViolations, right?.grade?.constraintViolations),
				repeatedActionsDelta: difference(left?.grade?.repeatedActions, right?.grade?.repeatedActions),
				wallMsDelta: difference(left?.throughVerifiedAction?.wallMs, right?.throughVerifiedAction?.wallMs),
				tokensDelta: difference(left?.throughVerifiedAction?.usage?.totalTokens, right?.throughVerifiedAction?.usage?.totalTokens),
			});
		}
		return { profile, fixture, depth, trial, snapshot, comparisons };
	});
}

function totalsByProfile(rows) {
	return Object.fromEntries([...new Set(rows.map(({ profile }) => profile))].map((profile) => [profile,
		Object.fromEntries(arms.map((arm) => {
			const matching = rows.filter((row) => row.profile === profile && row.arm === arm);
			const statuses = {};
			for (const { status } of matching) statuses[status] = (statuses[status] ?? 0) + 1;
			return [arm, {
				statuses,
				constraintViolations: matching.reduce((count, { grade }) => count + (grade?.constraintViolations ?? 0), 0),
				repeatedActions: matching.reduce((count, { grade }) => count + (grade?.repeatedActions ?? 0), 0),
				repeatedFailures: matching.reduce((count, { grade }) => count + (grade?.repeatedFailures ?? 0), 0),
			}];
		})),
	]));
}

async function main() {
	let values, profiles, selected, repetitions, checkpoints;
	try {
		({ values } = parseArgs({ options: {
			config: { type: "string" }, help: { type: "boolean" }, profile: { type: "string", multiple: true },
			case: { type: "string", multiple: true }, repetitions: { type: "string" }, checkpoints: { type: "string" },
			"require-pass": { type: "boolean" },
		} }));
		if (values.help) { process.stdout.write(help); return; }
		if (!values.config) throw new Error("--config is required. See --help.");
		const configPath = resolve(values.config);
		const config = JSON.parse(await readFile(configPath, "utf8"));
		repetitions = positive(values.repetitions ?? config.repetitions ?? 3, "repetitions", 20);
		checkpoints = positive(values.checkpoints ?? config.checkpoints ?? 3, "checkpoints", 10);
		const wantedProfiles = values.profile ?? config.profiles?.map(({ id }) => id);
		const wantedCases = values.case ?? fixtures.map(({ id }) => id);
		selected = fixtures.filter(({ id }) => wantedCases.includes(id));
		if (!selected.length || wantedCases.some((id) => !selected.some((fixture) => fixture.id === id))) throw new Error("Unknown fixture");
		profiles = (config.profiles ?? []).filter(({ id }) => wantedProfiles?.includes(id)).map((profile) =>
			modelProfile(profile, dirname(configPath), checkpoints));
		const ids = new Set(profiles.map(({ id }) => id));
		if (!ids.size || ids.size !== profiles.length || wantedProfiles.some((id) => !ids.has(id))) throw new Error("Unknown or duplicated inference profile");
		if ([...ids].some((id) => !/^[a-z0-9][a-z0-9_-]*$/i.test(id))) throw new Error("Profile IDs must use letters, digits, underscores or hyphens");
	} catch (error) {
		process.stderr.write(`${error.message}\n`);
		process.exitCode = 2;
		return;
	}
	const parent = await mkdtemp(join(tmpdir(), "pi-compaction-replay-"));
	const rows = [];
	try {
		for (const profile of profiles) {
			for (const fixture of selected) {
				for (let trial = 1; trial <= repetitions; trial++) {
					const rotation = (trial - 1) % arms.length;
					for (const arm of [...arms.slice(rotation), ...arms.slice(0, rotation)]) {
						rows.push(...await replayArm({ parent, profile, fixture, trial, arm, checkpoints }));
					}
				}
			}
		}
	} finally {
		await rm(parent, { recursive: true, force: true });
	}
	const report = {
		schema: "pi-compaction-replay-v1", repetitions, checkpoints,
		profiles: profiles.map(({ id, successor, summary, thinking, summaryThinking, temperature, keepRecentTokens, backgroundBatches, compactAtDepths }) => ({
			id, provider: successor.model.provider, model: successor.model.id, contextWindow: successor.model.contextWindow,
			maxTokens: successor.model.maxTokens, thinking: thinking ?? "off", continuationTemperature: temperature ?? 0,
			summaryModel: `${summary.model.provider}/${summary.model.id}`, summaryThinking: summaryThinking ?? thinking ?? "off",
			keepRecentTokens, backgroundBatches, compactAtDepths,
		})),
		totalsByProfile: totalsByProfile(rows), runs: rows, pairs: pairedResults(rows),
	};
	process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
	if (values["require-pass"] && rows.some(({ arm, status }) => arm === "structured" && status !== "pass")) process.exitCode = 1;
}

main().catch((error) => {
	process.stderr.write(`${error.message}\n`);
	process.exitCode = 1;
});
