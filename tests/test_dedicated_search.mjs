import assert from "node:assert/strict";
import fs from "node:fs";
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { availableParallelism, homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { findPaths, searchContents, searchExecutable } from "../integrations/pi/qwen-dedicated-search.mjs";
import { listDirectory } from "../integrations/pi/qwen-directory-listing.mjs";
import { searchFilenames } from "../integrations/pi/qwen-files-only-search.mjs";

const sdkRoot = process.env.QWEN_TEST_PI_ROOT ?? join(homedir(), ".local/share/qwen-r9700/pi/0.84.2/node_modules/@earendil-works");
const sdkAvailable = fs.existsSync(join(sdkRoot, "pi-coding-agent/dist/core/tools/index.js"));
const linuxSdk = { skip: process.platform !== "linux" || !sdkAvailable };
const sdk = async () => import(pathToFileURL(join(sdkRoot, "pi-coding-agent/dist/core/tools/index.js")));
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "qwen-dedicated-search-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("rg tool preserves Pi output and counts lone carriage returns within LF rows", linuxSdk, async t => {
  const root = await fixture(t), formatting = await sdk();
  const native = formatting.createGrepToolDefinition(root);
  const cases = [
    ["adjacent", "a\nHIT one\nHIT two\nb\n", [0, 1, 2], 100],
    ["disjoint", "HIT one\n" + "unmatched\n".repeat(15000) + "HIT two\n", [0, 1, 3], 2],
    ["lone-cr-outside-window", "unseen\rpiece\n" + "row\n".repeat(100) + "HIT\nafter", [1, 3], 2],
    ["crlf-only", "zero\r\nHIT\r\nbottom\r\n", [1, 3], 1],
    ["only-bom", "\ufeffHIT\ngood\n", [1, 3], 2],
    ["lone-cr-eof", "first\nHIT\r", [1, 3], 2],
    ["last-only", "a\nHIT one\nHIT two\ncontext after matches\n", [1, 3], 1],
    ["cr-bom", "\ufeffline one\rline two\nHIT\r\nlast\r", [0, 1, 2], 3],
    ["bare-cr-at-chunk-end", "a".repeat(65535) + "\r\nHIT\nlast", [1], 1],
    ["invalid-utf8", Buffer.from([72, 73, 84, 255, 10, 122, 10]), [0, 1], 2],
    ["utf16", Buffer.from("\ufeffpre\nHIT\n", "utf16le"), [0, 2], 1],
    ["overlong", ("HIT" + "long".repeat(300) + "\n").repeat(115), [0, 1], 110],
    ["empty", "", [0, 1], 1],
    ["no-terminal-newline", "HIT", [1], 1],
  ];
  for (const [path, contents, contexts, limit] of cases) {
    await writeFile(join(root, path), contents);
    for (const context of contexts) {
      const args = { pattern: "hit", literal: true, ignoreCase: true, path, context, limit };
      if (context && ["adjacent", "overlong"].includes(path)) {
        const result = await searchContents("rg", args, root, undefined, formatting);
        const text = result.content[0].text;
        if (path === "adjacent") {
          const rows = ["adjacent-1- a", "adjacent:2: HIT one", "adjacent:3: HIT two", "adjacent-4- b"];
          assert.equal(text, rows.join("\n"));
        } else {
          const rows = text.split("\n\n[")[0].split("\n");
          assert.ok(rows.length > 90);
          rows.forEach((row, index) => assert.equal(row, `overlong:${index+1}: ${formatting.truncateLine(contents.split("\n")[index]).text}`));
          assert.equal(result.details.truncation.truncated, true);
          assert.equal(result.details.matchLimitReached, limit);
        }
        continue;
      }
      let expected = await native.execute("oracle", args);
      if (context && (path.includes("lone-cr") || path === "cr-bom")) {
        const rows = contents.replace(/^\uFEFF/, "").replace(/\r/g, "").split("\n");
        const match = rows.findIndex(line => line.includes("HIT"));
        const block = rows.slice(Math.max(0, match - context), match + context + 1)
          .map((line, index) => {
            const row = Math.max(0, match - context) + index;
            return row === match ? `${path}:${row + 1}: ${line}` : `${path}-${row + 1}- ${line}`;
          }).join("\n");
        expected = { content: [{ type: "text", text: block }], details: undefined };
        const fallback = { ...args, limit: 10000 }; // Exceed the rg-context window budget.
        assert.deepEqual(await searchContents("rg", fallback, root, undefined, formatting), expected, path + "/fallback");
      }
      assert.deepEqual(await searchContents("rg", args, root, undefined, formatting), expected, path + "/" + context);
    }
  }
  for (const literal of [true, false]) {
    const path = "regex-symbols";
    await writeFile(join(root, path), "before\n[a.b]\naxb\nafter");
    const args = { path, pattern: "[a.b]", literal, context: 1, limit: 8 };
    const actual = await searchContents("rg", args, root, undefined, formatting);
    if (literal) assert.deepEqual(actual, await native.execute("sdk", args));
    else assert.equal(actual.content[0].text, ["before", "[a.b]", "axb", "after"]
      .map((text, i) => `regex-symbols:${i + 1}: ${text}`).join("\n"));
  }
  await assert.rejects(searchContents("rg", { path: ".", pattern: "[" }, root, undefined, formatting), /regex parse error/);
  await assert.rejects(searchContents("rg", { path: "missing", pattern: "x" }, root, undefined, formatting), /Path not found/);
});

test("one early hit with trailing context uses the rg window without rescanning a large file", linuxSdk, async t => {
  const root = await fixture(t), formatting = await sdk();
  const path = join(root, "large.txt");
  await writeFile(path, "needle\nsecond\nthird\n" + "0123456789012345678901234567890\n".repeat(262144));
  const openStream = fs.createReadStream;
  const reads = [];
  const mock = t.mock.method(fs, "createReadStream", (file, options) => {
    const stream = openStream(file, options);
    if (file === path) reads.push(stream);
    return stream;
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const args = { pattern: "needle", path, context: 2, limit: 1 };
  const actual = await searchContents("rg", args, root, undefined, formatting);
  assert.deepEqual(actual, await formatting.createGrepToolDefinition(root).execute("native", args));
  assert.equal(reads.length, 0, "no extra file stream for the matched rows");
});

test("fd and rg choose workers without an extra executable invocation, keep Pi native outputs and handle aborts", linuxSdk, async t => {
  const root = await fixture(t), formatting = await sdk();
  const native = formatting.createFindToolDefinition(root);
  await mkdir(join(root, "src"));
  await mkdir(join(root, ".git"));
  await mkdir(join(root, "bin"));
  await writeFile(join(root, ".gitignore"), "ignored.txt\n");
  await writeFile(join(root, "ignored.txt"), "hit");
  await writeFile(join(root, "src/file.txt"), "hit");
  const binaries = {};
  for (const name of ["fd", "rg"]) {
    const real = searchExecutable(name, join(root, "empty"));
    assert.ok(real);
    // Managed binaries capture argv while the real tool still performs every search.
    const script = '#!/bin/sh\nprintf "%s\\n" "$*" >> "' + root + '/calls"\nexec "' + real + '" "$@"\n';
    await writeFile(join(root, "bin", name), script, { mode: 0o700 });
    binaries[name] = searchExecutable(name, root);
    assert.equal(binaries[name], join(root, "bin", name));
  }
  const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  t.after(() => {
    if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
  });
  const { DefaultResourceLoader } = await import(pathToFileURL(join(sdkRoot, "pi-coding-agent/dist/core/resource-loader.js")));
  const { SettingsManager } = await import(pathToFileURL(join(sdkRoot, "pi-coding-agent/dist/core/settings-manager.js")));
  const loader = new DefaultResourceLoader({ cwd: root, agentDir: root, settingsManager: SettingsManager.inMemory(),
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    additionalExtensionPaths: [fileURLToPath(new URL("../integrations/pi/qwen-tool-names.ts", import.meta.url))] });
  await loader.reload();
  const loaded = loader.getExtensions();
  assert.deepEqual(loaded.errors, []);
  const invoke = (name, args) => loaded.extensions[0].tools.get(name).definition.execute(
    "test", args, undefined, undefined, { cwd: root, model: { provider: "qwen-r9700" } });
  const currentCalls = () => fs.existsSync(join(root, "calls"))
    ? fs.readFileSync(join(root, "calls"), "utf8").trimEnd().split("\n") : [];
  const fdCalls = [];
  for (const pattern of ["src/*.txt", "file.txt", "missing", "src/"]) {
    const args = { pattern, limit: 1 };
    const before = currentCalls().length;
    const found = await invoke("find_files", args);
    fdCalls.push(...currentCalls().slice(before));
    assert.deepEqual(found, await native.execute("native", args));
  }
  const ctl = new AbortController(); ctl.abort();
  await assert.rejects(findPaths(binaries.fd, { pattern: "*" }, root, ctl.signal, formatting), /Operation aborted/);
  await assert.rejects(searchContents(binaries.rg, { pattern: "x" }, root, ctl.signal, formatting), /Operation aborted/);
  const rgOffset = currentCalls().length;
  await invoke("search_file_contents", { pattern: "hit", path: "src/file.txt" });
  await invoke("search_file_contents", { pattern: "hit", path: "src" });
  await invoke("search_file_contents", { pattern: "hit", path: "src", files_only: true });
  const calls = [...fdCalls, ...currentCalls().slice(rgOffset)].map(call => call.replace(/^--no-config /, ""));
  assert.equal(calls.length, 7);
  assert.ok(calls.slice(0, 2).every(c => c.startsWith("--threads 1 ")));
  assert.ok(calls.slice(2, 4).every(c => c.startsWith("--threads ")));
  assert.ok(calls[4].startsWith("--threads 1 "));
  assert.ok(calls.slice(5).every(c => c.startsWith("--threads " + Math.min(4, availableParallelism()) + " ")));
  assert.ok(calls.every(c => !c.includes("--version")));

  const oddNames = [" edge.txt ", "line\nbreak.txt", "tabs\tinside.txt", "日本語.txt"];
  await mkdir(join(root, "odd"));
  for (const name of oddNames) await writeFile(join(root, "odd", name), "");
  const found = await invoke("find_files", { pattern: "*", path: "odd", limit: oddNames.length });
  const listed = found.content[0].text.split("\n").slice(0, oddNames.length);
  assert.deepEqual(listed.sort(), oddNames.map(name => /[\n\t]/.test(name) ? JSON.stringify(name) : name).sort());
  assert.deepEqual((await invoke("list_directory", { path: "odd" })).content[0].text.split("\n").sort(), listed);
  assert.equal(found.details?.resultLimitReached, undefined);
  assert.equal((await invoke("find_files", { pattern: "*", path: "odd", limit: 1 })).details.resultLimitReached, 1);

  await mkdir(join(root, "links"));
  await symlink("missing", join(root, "links", "dangling"));
  assert.equal((await invoke("list_directory", { path: "links" })).content[0].text, "dangling");
  await symlink("../src", join(root, "links", "linked-dir"));
  assert.equal((await invoke("list_directory", { path: "links" })).content[0].text, "dangling\nlinked-dir/");
  await assert.rejects(invoke("list_directory", { path: "links/dangling" }), /Path not found/);

  for (const dir of ["build", "vendor", ".git"]) {
    if (dir !== ".git") await mkdir(join(root, dir));
    await writeFile(join(root, dir, "blocked.txt"), "hit\n");
  }
  await writeFile(join(root, "src/file.md"), "hit\n");
  const globs = ["*.md", "!**/build/**", "!**/vendor/**"];
  for (const context of [0, 1, 100]) {
    const output = await invoke("search_file_contents", { pattern: "hit", glob: "*.txt", globs, context });
    assert.deepEqual(output.content[0].text.split("\n").filter(l => l.includes(":1:")).sort(),
      ["ignored.txt:1: hit", "src/file.md:1: hit", "src/file.txt:1: hit"]);
  }
  const filenames = await invoke("search_file_contents", { pattern: "hit", glob: "*.txt", globs, files_only: true });
  assert.deepEqual(filenames.content[0].text.split("\n").sort(), ["ignored.txt", "src/file.md", "src/file.txt"]);
  const repositoryFiles = await invoke("search_file_contents", { pattern: "hit" });
  assert.doesNotMatch(repositoryFiles.content[0].text, /\.git\/blocked/);
  const gitFiles = await invoke("search_file_contents", { pattern: "hit", path: ".git", files_only: true });
  assert.equal(gitFiles.content[0].text, "blocked.txt");
});


test("SDK and managed large text reads preserve streaming output through changes and fallbacks", linuxSdk, async t => {
  const root = await fixture(t), formatting = await sdk();
  const native = formatting.createReadToolDefinition(root), path = "transcript.txt", file = join(root, path);
  const { detectSupportedImageMimeTypeFromFile } = await import(pathToFileURL(join(sdkRoot, "pi-coding-agent/dist/utils/mime.js")));
  const streaming = formatting.createReadToolDefinition(root, { operations: {
    access: fs.promises.access, readFile: fs.promises.readFile,
    createReadStream: name => fs.createReadStream(name), detectImageMimeType: detectSupportedImageMimeTypeFromFile,
  } });
  const { DefaultResourceLoader } = await import(pathToFileURL(join(sdkRoot, "pi-coding-agent/dist/core/resource-loader.js")));
  const { SettingsManager } = await import(pathToFileURL(join(sdkRoot, "pi-coding-agent/dist/core/settings-manager.js")));
  const loader = new DefaultResourceLoader({ cwd: root, agentDir: root, settingsManager: SettingsManager.inMemory(),
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    additionalExtensionPaths: [fileURLToPath(new URL("../integrations/pi/qwen-tool-names.ts", import.meta.url))] });
  await loader.reload();
  const loaded = loader.getExtensions();
  assert.deepEqual(loaded.errors, []);
  const managed = loaded.extensions[0].tools.get("read_file").definition;
  const managedContext = { cwd: root, getQwenToolSettings: () => ({ autoResizeImages: true }) };
  const good = "✓" + "word ".repeat(12) + "\r\n";
  const base = good.repeat(25000) + "trailing row\n";
  await writeFile(file, base);
  const params = { path, offset: 23002, limit: 50 };
  const oracle = args => streaming.execute("oracle", args);
  const read = (args, signal) => native.execute("sdk", args, signal);
  assert.deepEqual(await read(params), await oracle(params), "first SDK read returns a streaming page");
  assert.deepEqual(await managed.execute("managed", params, undefined, undefined, managedContext), await oracle(params));
  for (const [offset, limit] of [[1,2], [128,2000], [8385,1], [23002,50], [25000,4], [25002,1]]) {
    const args = { path, offset, limit };
    assert.deepEqual(await read(args), await oracle(args));
  }
  const ctl = new AbortController(); ctl.abort();
  await assert.rejects(read(params, ctl.signal), /aborted/);
  for (const args of [{ path }, { path }, { path, offset: 512 }, { path, offset:25001 }, { path, offset:25002 }]) {
    assert.deepEqual(await read(args), await oracle(args), "default and offset-only reads match the native content and counts");
  }
  for (const unusual of [{ offset:0 }, { limit:0 }, { limit:2.5 }, { path:"@"+path }]) {
    const args = { ...params, ...unusual };
    assert.deepEqual(await read(args), await oracle(args));
  }
  await assert.rejects(read({ ...params, offset:99999 }), /Offset 99999 is beyond end of file \(25002 lines total\)/);
  const changed = base.replaceAll("word", "TERM");
  await writeFile(file, changed); // Same size, same path, new contents.
  assert.deepEqual(await read(params), await oracle(params));
  const replacement = join(root, "replacement.txt");
  await writeFile(replacement, Buffer.concat([Buffer.from(changed), Buffer.from([0xff, 0x61, 10])]));
  await fs.promises.rename(replacement, file);
  const last = { path, offset:25002, limit:2 };
  assert.deepEqual(await read(last), await oracle(last));
  const enormous = Buffer.alloc(4 * 1024 * 1024, 0xf0);
  await writeFile(file, Buffer.concat([enormous, Buffer.from("\nlast\n")]));
  const long = { path, offset: 1, limit: 3 };
  assert.deepEqual(await read(long), await oracle(long), "first enormous line stays bounded with native byte metadata");
  for (const args of [{ path }, { path }, { path, offset:2 }]) {
    assert.deepEqual(await read(args), await oracle(args), "omitted limit accounts for UTF-8 replacement bytes");
  }
  assert.deepEqual(await read({ ...long, offset: 2 }), await oracle({ ...long, offset: 2 }));
  await writeFile(file, "a".repeat(formatting.DEFAULT_MAX_BYTES) + "\nend\n" + base);
  const exact = { path, offset: 1, limit: 2 };
  assert.deepEqual(await read(exact), await oracle(exact), "a line ending at the byte cap preserves the truncation reason");
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==", "base64");
  await writeFile(file, Buffer.concat([png, Buffer.alloc(2 * 1024 * 1024)]));
  const expectedImage = await oracle(params);
  assert.match(expectedImage.content[0].text, /Read image file \[image\/png\]/);
  assert.deepEqual(await read(params), expectedImage);
  assert.deepEqual(await managed.execute("managed", params, undefined, undefined, managedContext), expectedImage);
});

test("concurrent SDK pages share a full file scan and can be aborted independently", { ...linuxSdk, timeout: 10000 }, async t => {
  const root = await fixture(t), formatting = await sdk();
  const file = join(root, "large.txt"), alias = join(root, "alias.txt");
  const rows = Array.from({ length: 80000 }, (_, index) => `row ${index} ${"a".repeat(60)}\n`);
  await writeFile(file, rows.join(""));
  await link(file, alias);
  const tool = formatting.createReadToolDefinition(root);
  const initial = Promise.withResolvers(), gate = Promise.withResolvers();
  const read = fs.promises.open;
  const fullScans = [], seeks = [];
  const mock = t.mock.method(fs.promises, "open", async (path, ...args) => {
    const handle = await read(path, ...args);
    if (path === file || path === alias) {
      const readChunk = handle.read.bind(handle);
      handle.read = async (buffer, offset, length, position) => {
        if (length >= 256 * 1024 && position === 0) {
          fullScans.push(path);
          initial.resolve();
          await gate.promise;
        }
        if (length <= 32 * 1024 && position > 0) seeks.push(position);
        return readChunk(buffer, offset, length, position);
      };
    }
    return handle;
  });
  syncBuiltinESMExports();
  t.after(() => { gate.resolve(); mock.mock.restore(); syncBuiltinESMExports(); });

  const first = new AbortController();
  const firstPage = tool.execute("first", { path: file, offset: 1000, limit: 4 }, first.signal);
  const aborted = assert.rejects(firstPage, /Operation aborted/);
  await initial.promise;

  const follower = new AbortController(), joined = Promise.withResolvers();
  const listen = follower.signal.addEventListener.bind(follower.signal);
  let abortListeners = 0;
  t.mock.method(follower.signal, "addEventListener", (event, callback, options) => {
    listen(event, callback, options);
    if (event === "abort" && ++abortListeners === 2) joined.resolve();
  });
  const parallel = tool.execute("follower", { path: alias, offset: 70000, limit: 2 }, follower.signal);
  await joined.promise;
  first.abort();
  await aborted;
  gate.resolve();

  const expected = rows[69999] + rows[70000].trimEnd() + "\n\n[10000 more lines in file. Use offset=70002 to continue.]";
  assert.equal((await parallel).structuredContent, expected);
  assert.deepEqual(fullScans, [file]);
  assert.ok(seeks.length > 0, "the follower seeks from a shared anchor");
  assert.equal((await tool.execute("repeat", { path: file, offset: 70000, limit: 2 })).structuredContent, expected);
  assert.deepEqual(fullScans, [file]);
});

test("directory and search tools preserve invalid UTF-8 filename bytes", linuxSdk, async t => {
  const root = await fixture(t), formatting = await sdk();
  const raw = Buffer.from([0x66, 0xff, 0x2e, 0x74, 0x78, 0x74]);
  await writeFile(Buffer.concat([Buffer.from(root + "/"), raw]), "first line\nneedle\nlast line\n");
  const label = `[filename bytes 0x${raw.toString("hex")}]`;
  const rg = searchExecutable("rg", root), fd = searchExecutable("fd", root);
  assert.ok(rg && fd);
  assert.equal((await listDirectory({}, root, undefined, formatting)).content[0].text, label);
  assert.equal((await findPaths(fd, { pattern: "*.txt" }, root, undefined, formatting)).content[0].text, label);
  assert.equal((await searchFilenames({ pattern: "needle" }, { cwd: root, rgPath: rg })).content[0].text, label);
  const matches = (await searchContents(rg, { pattern: "needle", context: 1 }, root, undefined, formatting)).content[0].text;
  assert.ok(matches.includes(`${label}-1- first line`), matches);
  assert.ok(matches.includes(`${label}:2: needle`), matches);
  assert.ok(matches.includes(`${label}-3- last line`), matches);
});
