import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs, { existsSync, readdirSync } from "node:fs";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

const sdk = process.env.QWEN_TEST_PI_ROOT ?? join(homedir(), ".local/share/qwen-r9700/pi/0.84.2/node_modules/@earendil-works");
const managerPath = join(sdk, "pi-coding-agent/dist/core/session-manager.js");
const managerUrl = pathToFileURL(managerPath).href;
const options = { skip: !existsSync(managerPath), timeout: 8000 };
const message = content => ({ role: "user", content, timestamp: Date.now() });

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "pi-journal-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { SessionManager } = await import(managerUrl);
  const manager = SessionManager.create(directory, directory);
  const first = manager.appendMessage(message("Original synthetic entry"));
  const file = manager.getSessionFile();
  return { directory, SessionManager, manager, first, file };
}

function injectWriteFailure(method, index) {
  const original = fs[method];
  let writes = 0;
  fs[method] = (fd, data, ...args) => {
    if (typeof fd === "number" && typeof data === "string" && ++writes === index) {
      original(fd, data.slice(0, 11), ...args);
      throw new Error("Synthetic journal write failure");
    }
    return original(fd, data, ...args);
  };
  syncBuiltinESMExports();
  return () => {
    fs[method] = original;
    syncBuiltinESMExports();
  };
}

test("torn and unterminated records survive reopen and subsequent appends correctly", options, async t => {
  const { SessionManager, file, first } = await fixture(t);
  await appendFile(file, Buffer.concat([Buffer.from('{"type":"message","content":"'), Buffer.from([0xf0, 0x9f])]));
  const repaired = SessionManager.open(file);
  assert.equal(repaired.getLeafId(), first);
  const second = repaired.appendMessage(message("Write after a torn UTF-8 record"));
  assert.equal(SessionManager.open(file).getEntry(second).parentId, first);

  const complete = await readFile(file);
  await writeFile(file, complete.subarray(0, -1));
  const unterminated = SessionManager.open(file);
  assert.equal(unterminated.getLeafId(), second);
  const third = unterminated.appendMessage(message("Write after an unterminated complete record"));
  const reopened = SessionManager.open(file);
  assert.deepEqual(reopened.getBranch().map(entry => entry.id), [first, second, third]);
  assert.equal((await readFile(file, "utf8")).trim().split("\n").map(JSON.parse).length, 4);
});

test("a failed append leaves both the journal and the in-memory branch unchanged", options, async t => {
  const { SessionManager, file, first } = await fixture(t);
  const manager = SessionManager.open(file);
  const original = await readFile(file);
  const restore = injectWriteFailure("appendFileSync", 1);
  try {
    assert.throws(() => manager.appendMessage(message("Incomplete synthetic entry")), /Synthetic journal write failure/);
  } finally {
    restore();
  }
  assert.equal(manager.getLeafId(), first);
  assert.deepEqual(await readFile(file), original);
  const next = manager.appendMessage(message("Retry after failure"));
  assert.equal(SessionManager.open(file).getEntry(next).parentId, first);
});

test("failure to write a migration or a fork preserves the original and publishes no partial fork", options, async t => {
  const { directory, SessionManager, manager, file, first } = await fixture(t);
  const lines = (await readFile(file, "utf8")).trim().split("\n").map(JSON.parse);
  lines[0].version = 2;
  const legacy = lines.map(line => JSON.stringify(line)).join("\n") + "\n";
  await writeFile(file, legacy);

  let restore = injectWriteFailure("writeFileSync", 2);
  try {
    assert.throws(() => SessionManager.open(file), /Synthetic journal write failure/);
  } finally {
    restore();
  }
  assert.equal(await readFile(file, "utf8"), legacy);
  const migrated = SessionManager.open(file);
  assert.equal(migrated.getHeader().version, 3);
  const files = readdirSync(directory);
  restore = injectWriteFailure("writeFileSync", 2);
  try {
    assert.throws(() => SessionManager.forkFrom(file, directory, directory), /Synthetic journal write failure/);
  } finally {
    restore();
  }
  restore = injectWriteFailure("writeFileSync", 2);
  try {
    assert.throws(() => manager.createBranchedSession(first), /Synthetic journal write failure/);
  } finally {
    restore();
  }
  assert.equal(manager.getSessionFile(), file);
  assert.equal(manager.getLeafId(), first);
  assert.deepEqual(readdirSync(directory), files);
  assert.equal(migrated.getEntry(first).message.content, "Original synthetic entry");
});

function launchSibling(file, content) {
  const program = `
    import { SessionManager } from ${JSON.stringify(managerUrl)};
    const manager = SessionManager.open(process.argv[1]);
    process.stdout.write("ready\\n");
    for await (const chunk of process.stdin) {
      process.stdout.write(manager.appendMessage({ role: "user", content: process.argv[2], timestamp: Date.now() }));
      break;
    }
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", program, file, content]);
  let output = "", stderr = "";
  const ready = new Promise(resolve => child.stdout.on("data", bytes => {
    output += bytes;
    if (output.startsWith("ready\n")) resolve();
  }));
  child.stderr.on("data", bytes => { stderr += bytes; });
  const done = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", code => code ? reject(new Error(stderr)) : resolve(output.slice(6)));
  });
  return { ready, done, release: () => child.stdin.end("append"), stop: () => child.kill() };
}

test("concurrent processes preserve both branches and navigation persists without another message", options, async t => {
  const { manager, SessionManager, file, first } = await fixture(t);
  const a = launchSibling(file, "Concurrent synthetic A");
  const b = launchSibling(file, "Concurrent synthetic B");
  t.after(() => { a.stop(); b.stop(); });
  await Promise.all([a.ready, b.ready]);
  a.release();
  b.release();
  const ids = await Promise.all([a.done, b.done]);
  const entries = manager.getEntries();
  assert.equal(manager.getLeafId(), first);
  assert.deepEqual(entries.filter(entry => ids.includes(entry.id)).map(entry => entry.parentId), [first, first]);
  manager.branch(ids[0]);
  assert.equal(SessionManager.open(file).getLeafId(), ids[0]);
  assert.throws(() => manager.appendCompaction("Wrong branch", ids[1], 100), /outside the selected branch/);
  assert.deepEqual(SessionManager.open(file).getEntries().map(entry => entry.id).sort(), [first, ...ids].sort());
  manager.resetLeaf();
  const reopened = SessionManager.open(file);
  assert.equal(reopened.getLeafId(), null);
  assert.deepEqual(reopened.buildSessionContext().messages, []);
});
