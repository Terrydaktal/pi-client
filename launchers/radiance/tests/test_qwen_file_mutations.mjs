// Exercise the installed Pi SDK with the packaged canonical filesystem tools
// and disposable workspaces. No model, session history or network access.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { appendFile, chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, watch, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { piClientPath } from "./pi-client-paths.mjs";

const sdkRoot = process.env.QWEN_TEST_PI_ROOT ?? join(homedir(), ".local/share/qwen-r9700/pi/0.84.2/node_modules/@earendil-works");
const sdkPath = join(sdkRoot, "pi-coding-agent/dist/core");
const sdkInstalled = process.platform === "linux" && existsSync(join(sdkPath, "tools/index.js"));
const extension = piClientPath("integrations/pi/qwen-tool-names.ts");

async function toolsAt(cwd) {
  const { DefaultResourceLoader } = await import(pathToFileURL(join(sdkPath, "resource-loader.js")));
  const { SettingsManager } = await import(pathToFileURL(join(sdkPath, "settings-manager.js")));
  const loader = new DefaultResourceLoader({ cwd, agentDir: join(cwd, "agent"), settingsManager: SettingsManager.inMemory(),
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    additionalExtensionPaths: [extension] });
  await loader.reload();
  const registry = loader.getExtensions();
  assert.deepEqual(registry.errors, []);
  return (name, params, signal) => registry.extensions[0].tools.get(name).definition.execute("fixture", params, signal, undefined, { cwd });
}

const replacement = (path, from, to) => ({ path, edits: [{ oldText: from, newText: to }] });
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "qwen-file-mutations-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

if (process.argv[2] === "size-limit-child") {
  const root = process.argv[3], invoke = await toolsAt(root);
  process.on("SIGXFSZ", () => {}); // Let EFBIG reach the tool.
  execFileSync("prlimit", ["--pid", String(process.pid), "--fsize=4096:"]);
  for (const tool of ["write_file", "edit_file"]) {
    const path = tool + ".txt";
    await writeFile(join(root, path), "keep-original-marker\n");
    const args = tool === "write_file" ? { path, content: "Z".repeat(8192) } : replacement(path, "marker", "Z".repeat(8192));
    await assert.rejects(invoke(tool, args), /EFBIG|file too large/i);
    assert.equal(await readFile(join(root, path), "utf8"), "keep-original-marker\n");
  }
  assert.deepEqual((await readdir(root)).filter(name => name.startsWith(".pi-write-")), []);
} else {
  test("kernel mid-write failures leave both canonical tool targets intact", { skip: !sdkInstalled }, async t => {
    const root = await fixture(t);
    await promisify(execFile)(process.execPath, [fileURLToPath(import.meta.url), "size-limit-child", root], { timeout: 20000 });
  });

  test("atomic publications retain executable modes, xattrs and symlinks and leave hardlink aliases intact", { skip: !sdkInstalled }, async t => {
    const root = await fixture(t), invoke = await toolsAt(root);
    await mkdir(join(root, "links"));
    await symlink("../actual", join(root, "links", "indirect"));
    const path = "links/indirect";
    await invoke("write_file", { path, content: "first\n" });
    await chmod(join(root, "actual"), 0o750);
    const attr = "user.pi_fixture";
    const python = (action) => execFileSync("python3", ["-c", action, join(root, "actual"), attr], { encoding: "utf8" });
    python("import os,sys; os.setxattr(sys.argv[1],sys.argv[2],b'kept')");
    await invoke("edit_file", replacement(path, "first", "second"));
    await invoke("write_file", { path, content: "third\n" });
    assert.equal(python("import os,sys; print(os.getxattr(sys.argv[1],sys.argv[2]).decode())").trim(), "kept");
    assert.equal((await stat(join(root, "actual"))).mode & 0o777, 0o750);
    assert.ok((await lstat(join(root, path))).isSymbolicLink());
    assert.equal(await readFile(join(root, "actual"), "utf8"), "third\n");
    await link(join(root, "actual"), join(root, "second-name"));
    for (const [tool, args] of [["write_file", { path, content: "bad" }], ["edit_file", replacement(path, "third", "bad")]]) {
      await assert.rejects(invoke(tool, args), /hard link/);
      assert.equal(await readFile(join(root, "second-name"), "utf8"), "third\n");
      assert.equal((await stat(join(root, "actual"))).ino, (await stat(join(root, "second-name"))).ino);
    }
  });

  test("competing writes and cancellation while waiting to publish leave staged changes unapplied", { skip: !sdkInstalled, timeout: 15000 }, async t => {
    const root = await fixture(t), invoke = await toolsAt(root);
    const path = "file.txt", full = join(root, path);
    for (const scenario of ["external-edit", "cancel", "racing-create"]) {
      const create = scenario === "racing-create";
      if (create) await rm(full);
      else await writeFile(full, "old header\n");
      // Hold the real cross-process publication lock. The stage-directory event
      // proves that the SDK has already read the preimage before the other write.
      const holder = spawn("flock", ["-x", root, process.execPath, "-e", 'process.stdout.write("ready"); process.stdin.resume()']);
      const watcher = watch(root, { signal: t.signal });
      const gate = new AbortController();
      try {
        await once(holder.stdout, "data");
        const mutation = create ? invoke("write_file", { path, content: "new" }, gate.signal)
          : invoke("edit_file", replacement(path, "old", "new"), gate.signal);
        const failed = assert.rejects(mutation, scenario === "cancel" ? /abort/i : /changed during/);
        for await (const { filename } of watcher) {
          if (filename?.startsWith(".pi-write-")) break;
        }
        if (scenario === "cancel") gate.abort();
        else await appendFile(full, create ? "other writer" : "independent append\n");
        holder.stdin.end();
        await failed;
        assert.equal(await readFile(full, "utf8"), create ? "other writer" :
          scenario === "cancel" ? "old header\n" : "old header\nindependent append\n");
        assert.deepEqual((await readdir(root)).filter(name => name.startsWith(".pi-write-")), []);
      } finally {
        gate.abort();
        holder.stdin.end();
        await watcher.return();
      }
    }
  });
}
