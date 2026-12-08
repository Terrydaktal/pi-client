import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify, stripVTControlCharacters } from "node:util";

const sdkRoot = process.env.QWEN_TEST_PI_ROOT ?? join(homedir(), ".local/share/qwen-r9700/pi/0.84.2/node_modules/@earendil-works");
const dist = join(sdkRoot, "pi-coding-agent/dist");
const execute = promisify(execFile);

test("Pi version metadata skips the session bootstrap", {
  skip: process.platform === "win32" || !existsSync(join(dist, "cli.js")),
}, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-version-sdk-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const agent = join(cwd, "not-created");
  const { stdout, stderr } = await execute(process.execPath, [join(dist, "cli.js"), "--version"], {
    cwd,
    env: { ...process.env, HOME: cwd, PI_CODING_AGENT_DIR: agent, NODE_DEBUG: "esm" },
    timeout: 3000,
  });
  assert.match(stdout, /^\d+\.\d+\.\d+\n$/);
  assert.doesNotMatch(stderr, /\/dist\/(?:main|core\/http-dispatcher)\.js/);
  assert.equal(existsSync(agent), false);
});

test("Pi loads Babel only for transformed extensions and defers less common language grammars", {
  skip: !existsSync(join(dist, "core/extensions/loader.js")),
}, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-startup-sdk-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const previousCache = process.env.JITI_FS_CACHE;
  process.env.JITI_FS_CACHE = "0";
  t.after(() => {
    if (previousCache === undefined) delete process.env.JITI_FS_CACHE;
    else process.env.JITI_FS_CACHE = previousCache;
  });

  const require = createRequire(join(dist, "index.js"));
  const babelPath = join(dirname(require.resolve("jiti/package.json")), "dist/babel.cjs");
  const highlighterPath = require.resolve("highlight.js/lib/index.js");
  const { loadExtensions } = await import(pathToFileURL(join(dist, "core/extensions/loader.js")));
  const { highlightCode, initTheme } = await import(pathToFileURL(join(dist, "modes/interactive/theme/theme.js")));
  initTheme("dark", false);
  assert.equal(require.cache[babelPath], undefined);
  assert.deepEqual(highlightCode("Plain text").map(stripVTControlCharacters), ["Plain text"]);
  assert.equal(require.cache[highlighterPath], undefined);

  const native = fileURLToPath(new URL("../integrations/pi/qwen-searchtool-recovery.mjs", import.meta.url));
  const loadedNative = await loadExtensions([native], cwd);
  assert.deepEqual(loadedNative.errors, []);
  assert.equal(loadedNative.extensions[0].handlers.get("session_start").length, 1);
  assert.equal(require.cache[babelPath], undefined);
  assert.equal(require.cache[highlighterPath], undefined);

  const typescript = join(cwd, "transform-fixture.ts");
  await writeFile(typescript, `
import { Type } from "@sinclair/typebox";
enum Name { Tool = "synthetic_tool" }
export default (pi) => pi.registerTool({ name: Name.Tool, parameters: Type.Object({}) });
`);
  const loadedTypescript = await loadExtensions([typescript], cwd);
  assert.deepEqual(loadedTypescript.errors, []);
  assert.equal(loadedTypescript.extensions[0].tools.has("synthetic_tool"), true);
  assert.ok(require.cache[babelPath], "a TypeScript enum requires the Babel fallback");
  assert.equal(require.cache[highlighterPath], undefined);

  const code = "let value = '<π>';";
  const [highlighted] = highlightCode(code, "js");
  assert.equal(require.cache[highlighterPath], undefined);
  assert.notEqual(highlighted, code);
  assert.equal(stripVTControlCharacters(highlighted), code);
  assert.deepEqual(highlightCode(code, "js"), [highlighted]);
  const { loadAllHighlightLanguages } = await import(pathToFileURL(join(dist, "utils/syntax-highlight.js")));
  await loadAllHighlightLanguages();
  assert.ok(require.cache[highlighterPath]);
});
