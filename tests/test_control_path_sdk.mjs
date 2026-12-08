import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { pathToFileURL } from "node:url";

const sdk = process.env.QWEN_TEST_PI_ROOT;
const installed = { skip: !sdk, timeout: 15000 };
const sdkImport = (file) => import(pathToFileURL(join(sdk, file)));

test("backlogged provider events preserve order and yield to cancellation timers", installed, async () => {
  const { EventStream } = await sdkImport("pi-ai/dist/utils/event-stream.js");
  const stream = new EventStream(value => value === 16383, value => value);
  for (let i = 0; i < 16384; i++) stream.push(i);
  let received = 0, atYield;
  setImmediate(() => { atYield = received; });
  for await (const value of stream) assert.equal(value, received++);
  assert.equal(received, 16384);
  assert.equal(await stream.result(), 16383);
  assert.ok(atYield > 0 && atYield < received);
});

test("exec streams split UTF-8 correctly and a signal is a failed command", installed, async () => {
  const { execCommand } = await sdkImport("pi-coding-agent/dist/core/exec.js");
  const run = script => execCommand(process.execPath, ["-e", script], tmpdir());
  const split = await run(`const bytes = Buffer.from("💡");
    process.stdout.write(bytes.subarray(0, 2)); process.stderr.write(bytes.subarray(0, 2));
    setTimeout(() => { process.stdout.write(bytes.subarray(2)); process.stderr.write(bytes.subarray(2)); }, 100);`);
  assert.deepEqual(split, { code: 0, killed: false, truncated: false, stdout: "💡", stderr: "💡" });
  assert.notEqual((await run('process.kill(process.pid, "SIGTERM")')).code, 0);
});

async function commandFixture(t, extraExtensions = []) {
  const root = await mkdtemp(join(tmpdir(), "pi-control-fixture-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const requests = [];
  const server = createServer(async (incoming, response) => {
    const chunks = [];
    for await (const chunk of incoming) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks));
    const content = input.messages.at(-1)?.content;
    const text = typeof content === "string" ? content : (content ?? []).map(part => part.text ?? "").join("");
    requests.push(text);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    const frame = (delta, finish_reason = null) => response.write(`data: ${JSON.stringify({ id: "fixture", choices: [
      { index: 0, delta, finish_reason },
    ] })}\n\n`);
    if (text === "fixture-dependent-batch") {
      const calls = [
        ["write_file", { path: "fixture.txt", content: "fresh file\n" }],
        ["read_file", { path: "fixture.txt" }],
        ["run_shell_command", { command: "cat fixture.txt" }],
      ].map(([name, args], index) => ({ index, id: `fixture-${index}`, type: "function",
        function: { name, arguments: JSON.stringify(args) } }));
      frame({ role: "assistant", tool_calls: calls }, "tool_calls");
      response.end("data: [DONE]\n\n");
      return;
    }
    if (input.messages.at(-1)?.role === "tool") {
      requests.push(input.messages.filter(message => message.role === "tool").map(message => message.content));
    }
    frame({ role: "assistant", content: "Synthetic answer" });
    if (text.includes("fixture-hold")) return;
    frame({}, "stop");
    response.end("data: [DONE]\n\n");
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const env = { ...process.env, HOME: root, PI_CODING_AGENT_DIR: root, PI_OFFLINE: "1" };
  await writeFile(join(root, "models.json"), JSON.stringify({ providers: { fixture: {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: "openai-completions", apiKey: "synthetic",
    models: [{ id: "test", name: "Test", contextWindow: 32768, maxTokens: 4096, input: ["text"], reasoning: false }],
  } } }));
  await writeFile(join(root, "settings.json"), JSON.stringify({ retry: { enabled: false },
    compaction: { enabled: false, keepRecentTokens: 80 } }));
  const args = [join(sdk, "pi-coding-agent/dist/cli.js"), "--offline", "--no-session", "--no-context-files",
    "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes", "--model", "fixture/test",
    "--extension", resolve("integrations/pi/qwen-tools.mjs"),
    "--extension", resolve("integrations/pi/qwen-client-commands.mjs"),
    ...extraExtensions.flatMap(path => ["--extension", resolve(path)])];
  return { root, requests, args, env };
}

test("print and JSON deliver local commands, omit the stale answer and report unsupported commands", installed, async (t) => {
  const { root, requests, args, env } = await commandFixture(t);
  const run = (...options) => new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [...args, ...options], { cwd: root, env, timeout: 8000 }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stdout, stderr }));
      else resolve({ stdout, stderr });
    });
    child.stdin.end();
  });
  assert.match((await run("-p", "/tools")).stdout, /Loaded tools:/);
  const json = (await run("--mode", "json", "/tools")).stdout.trim().split("\n").map(JSON.parse);
  assert.ok(json.some(event => event.type === "notification" && event.message.startsWith("Loaded tools:")));
  assert.equal(requests.length, 0);
  await assert.rejects(run("-p", "/restart"), error => error.code === 1 && /requires the Pi terminal UI/.test(error.stderr));
  const { stdout } = await run("-p", "fixture-answer", "/tools");
  assert.match(stdout, /Loaded tools:/);
  assert.doesNotMatch(stdout, /Synthetic answer/);
  assert.equal(requests.length, 1);
});

function rpcFixture(t, { root, args, env, requests }) {
  const child = spawn(process.execPath, [...args, "--mode", "rpc"], { cwd: root, env });
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) { child.kill(); await once(child, "close"); } });
  const lines = createInterface({ input: child.stdout, signal: AbortSignal.timeout(6000) })[Symbol.asyncIterator]();
  const events = [];
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  let id = 0;
  const wait = async (match) => {
    for (;;) {
      const line = await lines.next();
      assert.equal(line.done, false, JSON.stringify({ requests, stderr, events }));
      const row = JSON.parse(line.value);
      events.push(row);
      if (match(row)) return row;
    }
  };
  const send = (type, fields = {}) => {
    const current = String(++id);
    child.stdin.write(JSON.stringify({ type, id: current, ...fields }) + "\n");
    return current;
  };
  const rpc = (type, fields) => {
    const id = send(type, fields);
    return wait(row => row.type === "response" && row.id === id);
  };
  return { send, rpc, wait };
}

test("--session last creates project history only when needed and reopens it", installed, async (t) => {
  const fixture = await commandFixture(t);
  fixture.args = fixture.args.filter(arg => arg !== "--no-session");
  delete fixture.env.PI_CODING_AGENT_SESSION_DIR;

  const rejectMissing = (...options) => new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [...fixture.args, "--mode", "rpc", ...options],
      { cwd: fixture.root, env: fixture.env, timeout: 6000 }, (error, stdout, stderr) => {
        if (error) reject(Object.assign(error, { stderr }));
        else resolve(stdout);
      });
    child.stdin.end();
  });
  await assert.rejects(rejectMissing("--fork", "last"), error => error.code === 1 &&
    /No session found matching 'last'/.test(error.stderr));
  await assert.rejects(rejectMissing("--session", "missing-session-id"), error => error.code === 1 &&
    /No session found matching 'missing-session-id'/.test(error.stderr));

  fixture.args.push("--session", "last");
  const first = rpcFixture(t, fixture);
  const { data: initial } = await first.rpc("get_state");
  assert.equal(initial.messageCount, 0);
  assert.equal(dirname(initial.sessionFile), join(await realpath(fixture.root), ".pi", "sessions"));
  assert.equal((await first.rpc("prompt", { message: "fixture-last-to-resume" })).success, true);
  await first.wait(row => row.type === "agent_settled");

  const resumed = rpcFixture(t, fixture);
  const { data: restored } = await resumed.rpc("get_state");
  assert.equal(restored.sessionId, initial.sessionId);
  assert.equal(restored.sessionFile, initial.sessionFile);
  const { data: { messages } } = await resumed.rpc("get_messages");
  assert.equal(restored.messageCount, messages.length);
  assert.deepEqual(messages.map(message => message.role), ["system", "user", "assistant"]);
  assert.match(JSON.stringify(messages[1].content), /fixture-last-to-resume/);
  assert.deepEqual(fixture.requests, ["fixture-last-to-resume"]);
});

test("RPC abort acknowledges both queued drafts without making either request", installed, async (t) => {
  const fixture = await commandFixture(t);
  const { rpc, wait } = rpcFixture(t, fixture);
  assert.equal((await rpc("prompt", { message: "fixture-hold" })).success, true);
  await wait(row => row.type === "message_update" && row.assistantMessageEvent?.type === "text_delta");
  assert.equal((await rpc("steer", { message: "steering draft" })).success, true);
  assert.equal((await rpc("follow_up", { message: "follow-up draft" })).success, true);
  const cancelled = await rpc("abort");
  assert.equal(cancelled.success, true);
  assert.deepEqual(cancelled.data?.queued, { steering: ["steering draft"], followUp: ["follow-up draft"] });
  const { data } = await rpc("get_state");
  assert.equal(data.pendingMessageCount, 0);
  assert.equal(data.isStreaming, false);
  assert.deepEqual(fixture.requests, ["fixture-hold"]);
});

test("RPC abort waits for manual compaction to finish without publishing its summary", installed, async (t) => {
  const { rpc, send, wait } = rpcFixture(t, await commandFixture(t));
  for (let i = 0; i < 3; i++) {
    assert.equal((await rpc("prompt", { message: `Message ${i} `.repeat(60) })).success, true);
    await wait(row => row.type === "agent_settled");
  }
  send("compact", { customInstructions: "fixture-hold" });
  await wait(row => row.type === "compaction_start");
  assert.equal((await rpc("get_state")).data.isCompacting, true);
  assert.equal((await rpc("abort")).success, true);
  assert.equal((await rpc("get_state")).data.isCompacting, false);
  assert.ok((await rpc("get_messages")).data.messages.every(message => message.role !== "compactionSummary"));
});

test("the shared tool registry executes a write before the following read and shell calls", installed, async (t) => {
  const fixture = await commandFixture(t, ["integrations/pi/qwen-tool-names.ts"]);
  const { rpc, wait } = rpcFixture(t, fixture);
  assert.equal((await rpc("prompt", { message: "fixture-dependent-batch" })).success, true);
  await wait(row => row.type === "agent_settled");
  const results = fixture.requests.at(-1);
  assert.equal(results.length, 3);
  assert.match(results[0], /wrote/i);
  assert.match(results[1], /fresh file/);
  assert.match(results[2], /fresh file/);
});

test("a large edit plan yields, reuses the exact preview, and invalidates on changes to the source", installed, async () => {
  const { planFileEdits } = await sdkImport("pi-coding-agent/dist/core/tools/edit-diff.js");
  const from = Array.from({ length: 1300 }, (_, i) => `original fixture row ${i}`).join("\n");
  const to = from.replaceAll("original fixture", "rewritten fixture");
  const source = Buffer.from(`${from}\nlast\n`);
  const edits = [{ oldText: from, newText: to }];
  let finished = false;
  const first = planFileEdits(source, edits, "fixture.txt").then(plan => { finished = true; return plan; });
  const second = planFileEdits(Buffer.from(source), [{ ...edits[0] }], "fixture.txt");
  const ctl = new AbortController();
  const aborted = assert.rejects(planFileEdits(source, edits, "fixture.txt", ctl.signal), /Operation aborted/);
  ctl.abort();
  await aborted;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(finished, false);
  const plan = await first;
  assert.strictEqual(plan, await second);
  assert.equal(plan.content, `${to}\nlast\n`);
  assert.match(plan.patch, /rewritten fixture row 1299/);
  const changed = await planFileEdits(Buffer.from(`${from}\nnew last\n`), edits, "fixture.txt");
  assert.equal(changed.content, `${to}\nnew last\n`);
});
