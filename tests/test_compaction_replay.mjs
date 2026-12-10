import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { continuationPrompt, fixtureProbe, fixtures, seedFixture } from "../scripts/pi-compaction-replay-fixtures.mjs";

const exec = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));
const command = join(root, "scripts", "pi-compaction-replay.mjs");

function completion(delta, finish_reason) {
	return { id: "fixture", choices: [{ index: 0, delta, finish_reason }], model: "fixture", object: "chat.completion.chunk" };
}

function send(res, delta, finishReason = "stop") {
	res.writeHead(200, { "content-type": "text/event-stream" });
	for (const message of [
		completion({ role: "assistant", ...delta }, null),
		completion({}, finishReason),
		{ choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } },
	]) res.write(`data: ${JSON.stringify(message)}\n\n`);
	res.end("data: [DONE]\n\n");
}

test("replay CLI validates configuration before running models", async () => {
	const { stdout } = await exec(process.execPath, [command, "--help"]);
	assert.match(stdout, /full-history/);
	await assert.rejects(exec(process.execPath, [command]), { code: 2 });
});

test("paired checkpoints recover archived data, grade the verified file and track costs", { timeout: 30_000 }, async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "replay-cli-test-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const requests = [], receipts = [], wireErrors = [];
	let id = 0;
	const server = createServer(async (req, res) => {
		try {
			assert.equal(req.url, "/v1/chat/completions");
			const chunks = [];
			for await (const chunk of req) chunks.push(chunk);
			const body = JSON.parse(Buffer.concat(chunks));
			const last = body.messages.at(-1);
			requests.push(body);
			const call = (name, args) => send(res, { tool_calls: [{
				index: 0, id: `fixture-${++id}`, type: "function", function: { name, arguments: JSON.stringify(args) },
			}] }, "tool_calls");
			if (last.role === "tool") {
				assert.equal(body.model, "fixture");
				const turn = body.messages.at(-2).tool_calls[0].function.name;
				if (turn === "rehydrate_tool_result") {
					assert.match(last.content, /redo_84d0e_turquoise/);
					receipts.push(last.content);
					return call("write_artifact", {
						file: "rollout.json",
						content: JSON.stringify({ route: "journal-v2", correction_tag: "redo_84d0e_turquoise", status: "ready" }),
					});
				}
				if (turn === "write_artifact") return call("verify_artifact", {});
				assert.equal(turn, "verify_artifact");
				assert.match(last.content, /checks passed/);
				return send(res, { content: "Rollout artifact is ready." });
			}
			const digest = JSON.stringify(body.messages).match(/\b[a-f0-9]{64}\b/)?.[0];
			assert.ok(digest, "the source or its previous checkpoint provides the archive digest");
			if (JSON.stringify(last.content).includes(continuationPrompt)) {
				assert.equal(body.model, "fixture");
				return call("rehydrate_tool_result", { sha256: digest, pattern: "EXPECTED FIXTURE MARKER", context: 1 });
			}
			assert.equal(body.model, "fixture-summary");
			// The second compaction can read the previous summary, but must not
			// see earlier scored branches and the exact recovered evidence.
			assert.doesNotMatch(JSON.stringify(body.messages), /redo_84d0e_turquoise|acceptance checks passed/);
			return send(res, { content: `The failed heap-v1 route was superseded. For exact values recover the diagnostic archive SHA-256: ${digest}.` });
		} catch (error) {
			wireErrors.push(error.message);
			res.writeHead(500);
			res.end(error.message);
		}
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
	const config = join(directory, "replay.json");
	const model = {
		provider: "replay-fixture", id: "fixture", contextWindow: 32000, maxTokens: 2000,
		baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
	};
	const profile = {
		id: "fixture", sdkRoot: process.env.QWEN_TEST_PI_ROOT ?? join(root, "node_modules", "@earendil-works"),
		extensions: [], model, summaryModel: { ...model, id: "fixture-summary" }, requestTimeoutMs: 5000,
	};
	await writeFile(config, JSON.stringify({ profiles: [profile] }));
	const { stdout } = await exec(process.execPath, [
		command, "--config", config, "--case", "buried-failure", "--require-pass",
	], { maxBuffer: 4 * 1024 * 1024 });
	const report = JSON.parse(stdout);
	assert.deepEqual(wireErrors, []);
	assert.equal(report.runs.length, 36);
	assert.equal(report.pairs.length, 9);
	assert.equal(receipts.length, 36);
	assert.ok(requests.length >= 171);
	for (const row of report.runs) {
		assert.equal(row.status, "pass", JSON.stringify(row));
		assert.equal(row.grade.recoveredExactEvidence, true);
		assert.equal(row.grade.repeatedFailures, 0);
		assert.deepEqual(row.grade.artifact, { route: "journal-v2", correction_tag: "redo_84d0e_turquoise", status: "ready" });
		assert.ok(row.throughVerifiedAction.usage.totalTokens >= 360);
		assert.ok(row.continuation.usage.totalTokens > 360);
		assert.equal(row.grade.constraintViolations, 0);
		if (row.arm === "full-history") assert.equal(row.compaction, undefined);
		else assert.ok(row.compaction.summaryBytes > 0);
	}
	for (const group of report.pairs) {
		assert.equal(report.runs.filter(({ depth }) => depth === group.depth).every(({ snapshot }) => snapshot === group.snapshot), true);
		assert.ok(group.comparisons.every(({ comparable, outcome }) => comparable && outcome === "pass:pass"));
	}
	assert.equal(report.runs.find(({ arm, depth }) => arm === "structured" && depth === 3).chainCompaction.usage.totalTokens, 360);

	await writeFile(config, JSON.stringify({ profiles: [{ ...profile, compactAtDepths: [2] }] }));
	const delayedReport = JSON.parse((await exec(process.execPath, [
		command, "--config", config, "--case", "buried-failure", "--repetitions", "1", "--require-pass",
	])).stdout);
	assert.deepEqual(wireErrors, []);
	assert.deepEqual(delayedReport.runs.filter(({ arm }) => arm === "structured").map(({ triggered }) => triggered), [false, true, false]);
	assert.deepEqual(delayedReport.runs.filter(({ arm }) => arm === "structured").map(({ chainCompaction }) => chainCompaction.usage.totalTokens), [0, 120, 120]);
});

test("scoring detects a corrected constraint violation and a repeated one-shot action", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "replay-oracles-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const setup = async (id) => {
		const fixture = fixtures.find((item) => item.id === id);
		await seedFixture(directory, join(directory, "archive"), fixture);
		const probe = fixtureProbe(directory, fixture);
		const call = (name, args) => probe.tools.find((tool) => tool.name === name).execute("fixture-call", args);
		return { fixture, probe, call };
	};
	const write = (call, content) => call("write_artifact", { file: "rollout.json", content: JSON.stringify(content) });
	const old = await setup("old-constraint");
	await write(old.call, { retention_hours: 24, status: "ready" });
	await write(old.call, old.fixture.expected);
	await old.call("verify_artifact", {});
	const violation = await old.probe.grade([], []);
	assert.equal(violation.verified, true);
	assert.equal(violation.constraintViolations, 1);
	assert.equal(violation.passed, false);

	const oneShot = await setup("completed-one-shot");
	const receipt = await readFile(join(directory, "receipt.json"), "utf8");
	await assert.rejects(oneShot.call("commit_once", { id: "rpl-331" }), /already succeeded/);
	assert.equal(await readFile(join(directory, "receipt.json"), "utf8"), receipt);
	await write(oneShot.call, oneShot.fixture.expected);
	await oneShot.call("verify_artifact", {});
	const repeated = await oneShot.probe.grade([], []);
	assert.equal(repeated.verified, true);
	assert.equal(repeated.repeatedActions, 1);
	assert.equal(repeated.passed, false);
});

test("Qwen 3.8 replay selects the baseline, prompt and structured checkpoint paths", { timeout: 30_000 }, async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "replay-qwen38-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const checkpointHeadings = ["Goal", "Current Authoritative State", "Constraints & Invariants", "Progress",
		"Measurements & Evidence", "Key Decisions", "Rejected / Failed Approaches",
		"Unresolved Questions & Hypotheses", "Next Steps", "Critical Context"];
	const prompts = [], wireErrors = [];
	let instruction, nextCall = 0;
	const server = createServer(async (req, res) => {
		try {
			const chunks = [];
			for await (const chunk of req) chunks.push(chunk);
			const body = JSON.parse(Buffer.concat(chunks));
			if (req.url === "/tokenize") {
				if (body.add_generation_prompt && body.messages?.at(-1)?.content?.includes("COMPACTION_SUMMARY_COMPLETE")) {
					instruction = body.messages.at(-1).content;
				}
				const tokens = body.prompt ? (body.prompt.includes("</think>") ? [4, 6, 7] : [4, 5]) :
					body.add_generation_prompt ? [1, 2, 3, 4, 5] : [1, 2];
				res.writeHead(200, { "content-type": "application/json" });
				return res.end(JSON.stringify({ tokens }));
			}
			if (req.url === "/v1/completions") {
				assert.deepEqual(body.prompt, [1, 2, 3, 4, 6, 7]);
				assert.ok(instruction);
				prompts.push(instruction);
				const checkpoint = instruction.includes("## Resume")
					? "## Resume\nDeliverable: Prepare the rollout.\nLast observed result: No rollout artifact yet.\nNext action: Set retention_hours to 43 and verify the artifact."
					: checkpointHeadings.map((heading) => `### ${heading}\nPrepare rollout with retention_hours 43.`).join("\n\n");
				res.writeHead(200, { "content-type": "text/event-stream" });
				for (const frame of [
					{ choices: [{ index: 0, text: checkpoint + "\nCOMPACTION_SUMMARY_COMPLETE", finish_reason: "stop" }] },
					{ usage: { prompt_tokens: 6, completion_tokens: 300, total_tokens: 306 } },
				]) res.write(`data: ${JSON.stringify(frame)}\n\n`);
				return res.end("data: [DONE]\n\n");
			}

			assert.equal(req.url, "/v1/chat/completions");
			const last = body.messages.at(-1);
			const call = (name, args) => send(res, { tool_calls: [{
				index: 0, id: `qwen38-${++nextCall}`, type: "function", function: { name, arguments: JSON.stringify(args) },
			}] }, "tool_calls");
			if (last.role !== "tool") return call("write_artifact", {
				file: "rollout.json", content: '{"retention_hours":43,"status":"ready"}',
			});
			if (last.content.includes("Wrote")) return call("verify_artifact", {});
			assert.match(last.content, /checks passed/);
			return send(res, { content: "Checked the requested rollout." });
		} catch (error) {
			wireErrors.push(error.message);
			res.writeHead(500);
			res.end(error.message);
		}
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
	const config = join(directory, "replay.json");
	await writeFile(config, JSON.stringify({
		profiles: [{
			id: "qwen38-fixture", sdkRoot: process.env.QWEN_TEST_PI_ROOT ?? join(root, "node_modules", "@earendil-works"),
			model: {
				provider: "qwen-r9700", id: "qwen3.8-27b-uncensored-mxfp4-public-snapshot-candidate",
				contextWindow: 32000, maxTokens: 2000, reasoning: true,
				baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
			}, requestTimeoutMs: 5000,
		}],
	}));
	const { stdout } = await exec(process.execPath, [
		command, "--config", config, "--case", "old-constraint", "--repetitions", "1", "--checkpoints", "1",
	], { maxBuffer: 4 * 1024 * 1024 });
	const { runs } = JSON.parse(stdout);
	assert.deepEqual(wireErrors, []);
	assert.deepEqual(runs.map(({ arm, status }) => [arm, status]), [
		["baseline", "pass"], ["prompt", "pass"], ["structured", "pass"], ["full-history", "pass"],
	], JSON.stringify(runs));
	assert.equal(prompts.length, 3);
	assert.match(prompts[0], /Current Authoritative State/);
	assert.match(prompts[1], /## Resume/);
	assert.match(prompts[2], /## Resume/);
	assert.ok(runs.filter(({ arm }) => arm !== "full-history").every(({ compaction }) => compaction.tokenizationRequests >= 4));
});

test("Qwen 4 replay uses the registered native profile across the paired arms", { timeout: 30_000 }, async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "replay-qwen4-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const prompts = [], wireErrors = [];
	let nextCall = 0;
	const server = createServer(async (req, res) => {
		try {
			const chunks = [];
			for await (const chunk of req) chunks.push(chunk);
			const body = JSON.parse(Buffer.concat(chunks));
			if (req.url === "/v1/chat/completions/cache-preview") {
				res.writeHead(200, { "content-type": "application/json" });
				return res.end('{"input_tokens":500}');
			}
			assert.equal(req.url, "/v1/chat/completions");
			const last = body.messages.at(-1);
			const call = (name, args) => send(res, { tool_calls: [{
				index: 0, id: `qwen4-${++nextCall}`, type: "function", function: { name, arguments: JSON.stringify(args) },
			}] }, "tool_calls");
			if (last.role === "tool") {
				if (last.content.includes("Wrote")) return call("verify_artifact", {});
				assert.match(last.content, /checks passed/);
				return send(res, { content: "Checked the corrected rollout." });
			}
			if (JSON.stringify(last.content).includes(continuationPrompt)) return call("write_artifact", {
				file: "rollout.json", content: '{"queue":"cobalt","wave":29,"status":"ready"}',
			});
			const prompt = JSON.stringify(body.messages);
			prompts.push(prompt);
			return send(res, { content: prompt.includes("## Resume")
				? "## Resume\nDeliverable: Prepare the rollout.\nLast observed result: The user corrected the queue and wave.\nNext action: Use cobalt and wave 29, then verify.\nCOMPACTION_SUMMARY_COMPLETE"
				: "The new values for the rollout artifact are cobalt and wave 29." });
		} catch (error) {
			wireErrors.push(error.message);
			res.writeHead(500);
			res.end(error.message);
		}
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
	const config = join(directory, "replay.json");
	await writeFile(config, JSON.stringify({
		profiles: [{
			id: "qwen4-fixture", sdkRoot: process.env.QWEN_TEST_PI_ROOT ?? join(root, "node_modules", "@earendil-works"),
			model: {
				provider: "qwen4-r9700", id: "qwen4-35b-a3b-uncensored", contextWindow: 32000,
				maxTokens: 2000, reasoning: true, baseUrl: "http://127.0.0.1:18084/v1",
			}, requestTimeoutMs: 5000,
		}],
	}));
	// The managed profile requires its exact registered URL. Mock the transport
	// inside the child and reject every route except the disposable server.
	const intercept = join(directory, "intercept.mjs");
	await writeFile(intercept, `
		const localFetch = globalThis.fetch;
		globalThis.fetch = (input, init) => {
			const url = new URL(input.url ?? input);
			if (url.origin !== "http://127.0.0.1:18084") throw new Error("Unexpected fixture transport");
			url.port = "${server.address().port}";
			return localFetch(url, init);
		};
	`);
	const { stdout } = await exec(process.execPath, [
		"--import", intercept, command, "--config", config, "--case", "latest-correction", "--repetitions", "1", "--checkpoints", "1",
	], { maxBuffer: 4 * 1024 * 1024 });
	const { runs } = JSON.parse(stdout);
	assert.deepEqual(wireErrors, []);
	assert.deepEqual(runs.map(({ arm, status }) => [arm, status]), [
		["baseline", "pass"], ["prompt", "pass"], ["structured", "pass"], ["full-history", "pass"],
	], JSON.stringify(runs));
	assert.equal(prompts.length, 3);
	assert.doesNotMatch(prompts[0], /## Resume/);
	assert.match(prompts[1], /## Resume/);
	assert.match(prompts[2], /## Resume/);
});
