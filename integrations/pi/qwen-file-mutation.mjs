// Per-invocation operations for the SDK's write and edit tools. The SDK still
// owns argument handling, edit matching, diff generation and its mutation queue.
import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, link, lstat, mkdir, mkdtemp, open, readlink, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

const metadata = { bigint: true };
const sameVersion = (a, b) => !a || !b ? a === b :
  a.dev === b.dev && a.ino === b.ino && a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs && a.size === b.size;
const stale = path => new Error(`File changed during the operation: ${path}. Read the current file and retry.`);

async function targetName(path, depth = 0) {
  try { return await realpath(path); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  // realpath fails on dangling symlinks. A write through one still creates
  // its referent, and never replaces the user's symlink with a regular file.
  const entry = await lstat(path).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (entry?.isSymbolicLink()) {
    if (depth >= 40) throw new Error(`Too many symbolic links: ${path}`);
    return targetName(resolve(dirname(path), await readlink(path)), depth + 1);
  }
  return join(await realpath(dirname(path)), basename(path));
}

async function snapshot(path) {
  const name = await targetName(path);
  const info = await lstat(name, metadata).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (info && (!info.isFile() || info.nlink !== 1n)) {
    throw new Error(`Atomic file replacement requires a regular file with a single hard link: ${path}`);
  }
  return { name, info };
}

async function unchanged(path, expected) {
  const current = await snapshot(path);
  if (current.name !== expected.name || !sameVersion(current.info, expected.info)) throw stale(path);
}

function runHelper(program, args, signal, fd) {
  return new Promise((resolveResult, reject) => {
    const stdio = ["ignore", "ignore", "pipe"];
    if (fd !== undefined) stdio.push(fd);
    const child = spawn(program, args, { stdio, signal });
    let errorText = "", failure;
    child.stderr.setEncoding("utf8").on("data", chunk => { errorText = (errorText + chunk).slice(-8192); });
    child.once("error", error => { failure = error; });
    child.once("close", code => {
      if (failure) reject(failure);
      else if (code === 0) resolveResult();
      else reject(new Error(errorText.trim() || `File publication helper ${basename(program)} exited with code ${code}`));
    });
  });
}

export function fileMutationOperations(signal) {
  let observed;
  return {
    access: path => access(path, constants.R_OK | constants.W_OK),
    mkdir: path => mkdir(path, { recursive: true }),
    async readFile(path) {
      observed = await snapshot(path);
      const file = await open(observed.name, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        if (!sameVersion(observed.info, await file.stat(metadata))) throw stale(path);
        const bytes = await file.readFile({ signal });
        if (!sameVersion(observed.info, await file.stat(metadata))) throw stale(path);
        return bytes;
      } finally { await file.close(); }
    },
    async writeFile(path, content) {
      signal?.throwIfAborted();
      const expected = observed ?? await snapshot(path);
      if (expected.info) await access(expected.name, constants.W_OK);
      const parent = dirname(expected.name);
      const directory = await mkdtemp(join(parent, ".pi-write-"));
      const staged = join(directory, "content");
      let lock, file;
      try {
        file = await open(staged, "wx", 0o666);
        if (expected.info) {
          // Copy owner, permissions, ACLs and extended attributes before writing:
          // a normal write can clear privilege bits and file capabilities.
          await runHelper("/usr/bin/cp", ["--attributes-only", "--preserve=mode,ownership,xattr", "--", expected.name, staged], signal);
          const copied = await file.stat(metadata);
          if (copied.uid !== expected.info.uid || copied.gid !== expected.info.gid || copied.mode !== expected.info.mode) {
            throw new Error(`Cannot preserve file ownership or permissions: ${path}`);
          }
        }
        await file.writeFile(content, { encoding: "utf8", signal });
        await file.sync();
        await file.close();
        file = undefined;
        // Linux flock is tied to an open file description. The helper locks
        // the inherited descriptor; the parent holds it across check+rename.
        // This serializes final publication across independent Pi processes.
        lock = await open(parent, constants.O_RDONLY | constants.O_DIRECTORY);
        await runHelper("/usr/bin/flock", ["-x", "-w", "5", "3"], signal, lock.fd);
        await unchanged(path, expected);
        signal?.throwIfAborted();
        if (expected.info) await rename(staged, expected.name);
        else await link(staged, expected.name); // Atomic create, never clobber a racing creator.
      } finally {
        try { await file?.close(); }
        finally {
          try { await rm(directory, { recursive: true, force: true }); }
          finally { await lock?.close(); }
        }
      }
    },
  };
}
