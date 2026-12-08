// Radiance's Linux fd/rg execution. The SDK still supplies the public tool schemas,
// renderers, and output truncation. Other platforms use the stock definitions.
import { spawn } from "node:child_process";
import { accessSync, constants, createReadStream, existsSync, statSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { appendSearchGlobs, displaySearchFilename, rawSearchFilename, resolveSearchPath, ripgrepThreads } from "./qwen-files-only-search.mjs";

const executables = new Map();
const slowFindRoots = new Map();

function executable(path) {
  try { accessSync(path, constants.X_OK); return statSync(path).isFile(); }
  catch { return false; }
}

export function searchExecutable(name, agentDir) {
  const suffix = process.platform === "win32" ? ".exe" : "";
  const managed = join(agentDir, "bin", name + suffix);
  if (executable(managed)) return managed;
  // Relative PATH entries resolve against Pi's process cwd, as in the stock SDK.
  const path = process.env.PATH ?? "/usr/bin:/bin";
  const key = JSON.stringify([name, path, process.cwd()]);
  const cached = executables.get(key);
  if (cached && executable(cached)) return cached;
  const directories = path.split(delimiter);
  for (const candidate of name === "fd" ? ["fd", "fdfind"] : [name]) {
    for (const dir of directories) {
      const file = resolve(dir, candidate + suffix);
      if (executable(file)) {
        if (executables.size >= 16) executables.clear();
        executables.set(key, file);
        return file;
      }
    }
  }
}

function checkAbort(signal) {
  if (signal?.aborted) throw new Error("Operation aborted");
}

// Terminate on the match limit, but wait for exit before resolving. Always drain
// both pipes and propagate search failures unless the result limit stopped us.
function runRecords(program, args, signal, visit, separator = "\n") {
  checkAbort(signal);
  return new Promise((resolveResult, reject) => {
    const child = spawn(program, args, { stdio: ["ignore", "pipe", "pipe"] });
    let pending = "", stderr = "", stopped = false, failure;
    const abort = () => child.kill("SIGKILL");
    signal?.addEventListener("abort", abort, { once: true });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    const record = (value) => {
      if (stopped || failure || signal?.aborted) return;
      try { if (visit(value) === false) { stopped = true; child.kill(); } }
      catch (error) { failure = error; child.kill(); }
    };
    child.stdout.setEncoding(separator === "\0" ? "latin1" : "utf8").on("data", chunk => {
      if (stopped || failure || signal?.aborted) return;
      pending += chunk;
      let start = 0, end;
      while (!stopped && !failure && (end = pending.indexOf(separator, start)) >= 0) {
        record(pending.slice(start, end));
        start = end + 1;
      }
      pending = pending.slice(start);
    });
    child.once("error", error => { failure = error; });
    child.once("close", code => {
      signal?.removeEventListener("abort", abort);
      if (separator === "\n" && pending) record(pending);
      if (signal?.aborted) reject(new Error("Operation aborted"));
      else if (failure) reject(failure);
      else resolveResult({ code, stderr: stderr.trim(), stopped });
    });
  });
}

function result(text, details) {
  return { content: [{ type: "text", text }], details };
}

function limitedOutput(lines, details, notices, sdk) {
  const truncation = sdk.truncateHead(lines.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER });
  if (truncation.truncated) {
    details.truncation = truncation;
    notices.push(`${sdk.formatSize(sdk.DEFAULT_MAX_BYTES)} limit reached`);
  }
  if (details.linesTruncated) notices.push("Some lines truncated to 500 chars. Use read tool to see full lines");
  const suffix = notices.length ? "\n\n[" + notices.join(". ") + "]" : "";
  return result(truncation.content + suffix, Object.keys(details).length ? details : undefined);
}

export async function findPaths(program, params, cwd, signal, sdk) {
  checkAbort(signal);
  const root = resolveSearchPath(params.path, cwd);
  const limit = params.limit ?? 1000;
  const widePattern = ["*", "**", "**/*"].includes(params.pattern) && limit >= 1000;
  const workers = widePattern || slowFindRoots.has(root) ? Math.min(4, availableParallelism()) : 1;
  const args = ["--threads", String(workers), "--glob", "--color=never", "--hidden", "--print0"];
  let ancestor = root;
  while (!existsSync(join(ancestor, ".git"))) {
    const parent = dirname(ancestor);
    if (parent === ancestor) { args.push("--no-require-git"); break; }
    ancestor = parent;
  }
  args.push("--max-results", String(limit));
  let pattern = params.pattern;
  if (pattern.includes("/")) {
    args.push("--full-path");
    if (!pattern.startsWith("/") && !pattern.startsWith("**/")) pattern = "**/" + pattern;
  }
  args.push("--", pattern, root);
  const paths = [];
  const started = performance.now();
  const { code, stderr } = await runRecords(program, args, signal, raw => {
    if (!raw) return;
    const bytes = Buffer.from(raw, "latin1");
    paths.push(isAbsolute(raw) ? rawSearchFilename(root, bytes, true, true) : displaySearchFilename(bytes));
  }, "\0");
  if (code !== 0 && !paths.length) throw new Error(stderr || `fd exited with code ${code}`);
  // A completed, slow single-worker walk is evidence for widening subsequent
  // walks. Capped queries may finish early and say little about total tree size.
  if (workers === 1 && paths.length < limit && performance.now() - started >= 50) {
    if (slowFindRoots.size >= 64) slowFindRoots.delete(slowFindRoots.keys().next().value);
    slowFindRoots.set(root, true);
  }
  if (!paths.length) return result("No files found matching pattern");
  const capped = paths.length >= limit;
  return limitedOutput(paths, capped ? { resultLimitReached: limit } : {},
    capped ? [`${limit} results limit reached. Use limit=${limit * 2} for more, or refine pattern`] : [], sdk);
}

// Ripgrep and read_file count LF line endings. Remove carriage returns from
// displayed content without changing row numbers. Stream only through the
// last requested row and retain the terminal empty row when present.
async function readContext(file, ranges, signal, sdk) {
  const rows = new Map();
  const stream = createReadStream(file, { encoding: "utf8", signal });
  let number = 1, index = 0, pending = "";
  try {
    for await (const chunk of stream) {
      const segments = chunk.replace(/\r/g, "").split("\n");
      const trailingNumber = number + segments.length - 1;
      // Jump over rows outside the requested windows. Each chunk retains at
      // most one unfinished row, capped at the SDK limit plus one code unit.
      for (; index < ranges.length; index++) {
        const { start, end } = ranges[index];
        for (let row = Math.max(number, start); row <= Math.min(end, trailingNumber - 1); row++) {
          const segment = segments[row - number];
          rows.set(row, sdk.truncateLine(row === number ? pending + segment : segment));
        }
        if (end >= trailingNumber) break;
      }
      if (index === ranges.length) return rows;
      if (trailingNumber >= ranges[index].start) {
        const prefix = trailingNumber === number ? pending : "";
        pending = prefix + segments.at(-1).slice(0, 501 - prefix.length);
      } else pending = "";
      number = trailingNumber;
    }
    if (number >= ranges[index].start) rows.set(number, sdk.truncateLine(pending));
    return rows;
  } catch {
    checkAbort(signal);
    return undefined;
  }
}

// Retry with source context for transcoded files or incomplete windows.
async function searchWithContext(program, params, options, signal, sdk) {
  const { root, directory, context, limit } = options;
  const args = ["--threads", ripgrepThreads(directory), "--max-count", String(limit), "--json",
    "--line-number", "--color=never", "--hidden", "--context", String(context)];
  if (params.ignoreCase) args.push("--ignore-case");
  if (params.literal) args.push("--fixed-strings");
  appendSearchGlobs(args, params, root);
  args.push("--", params.pattern, root);

  const matches = [], files = new Map();
  let retry = false, lastWanted;
  const { code, stopped, stderr } = await runRecords(program, args, signal, line => {
    let event;
    try { event = JSON.parse(line); } catch { retry = true; return false; }
    const data = event.data;
    if (event.type === "end" && lastWanted && lastWanted.file === data.path?.text) return false;
    if (event.type !== "context" && event.type !== "match") return;
    const file = data.path?.text, number = data.line_number, text = data.lines?.text;
    if (!file || !Number.isSafeInteger(number) || typeof text !== "string" ||
        /\n[\s\S]/.test(text) || !Number.isSafeInteger(data.absolute_offset)) {
      retry = true; return false;
    }
    if (lastWanted && file !== lastWanted.file) return false;
    let saved = files.get(file);
    if (!saved) { saved = { rows: new Map() }; files.set(file, saved); }
    saved.rows.set(number, sdk.truncateLine(text.replace(/\r/g, "").replace(/\n$/, "")));
    saved.last = { number, end: data.absolute_offset + Buffer.byteLength(text), newline: text.endsWith("\n") };
    if (event.type === "match" && matches.length < limit) {
      matches.push({ file, number });
      if (matches.length === limit) lastWanted = { file, number: number + context };
    }
    if (lastWanted && number >= lastWanted.number) return false;
  });
  if (retry) return;
  if (!stopped && code !== 0 && code !== 1) throw new Error(stderr || `ripgrep exited with code ${code}`);
  if (!matches.length) return result("No matches found");
  const fileRows = new Map();
  for (const [path, saved] of files) {
    checkAbort(signal);
    let file;
    try {
      file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
      const metadata = await file.stat();
      if (!metadata.isFile()) return;
      const head = Buffer.alloc(3);
      const { bytesRead } = await file.read(head, 0, head.length, 0);
      // rg strips UTF-8 BOMs and transcodes UTF-16 BOMs. SDK context uses raw UTF-8.
      if ((bytesRead >= 2 && (head.readUInt16BE(0) === 0xfffe || head.readUInt16BE(0) === 0xfeff)) ||
          (bytesRead === 3 && head.equals(Buffer.from([0xef, 0xbb, 0xbf])))) return;
      if (saved.last.end === metadata.size) {
        saved.lastLine = saved.last.number + Number(saved.last.newline);
        if (saved.last.newline) saved.rows.set(saved.lastLine, sdk.truncateLine(""));
      }
      fileRows.set(path, saved.rows);
    } catch { return; } finally { await file?.close(); }
  }
  for (const { file, number } of matches) {
    const saved = files.get(file);
    const end = Math.min(number + context, saved.lastLine ?? Infinity);
    for (let row = Math.max(1, number - context); row <= end; row++) if (!saved.rows.has(row)) return;
  }
  return formatMatches(matches, fileRows, matches.length === limit, options, sdk);
}

export async function searchContents(program, params, cwd, signal, sdk) {
  checkAbort(signal);
  const root = resolveSearchPath(params.path, cwd);
  let directory;
  try { directory = (await stat(root)).isDirectory(); }
  catch { throw new Error(`Path not found: ${root}`); }
  const context = Math.max(0, params.context ?? 0);
  const limit = Math.max(1, params.limit ?? 100);
  if (context > 0 && (2 * context + 1) * limit <= 8192 && !process.env.RIPGREP_CONFIG_PATH && !/[\r\n]/.test(params.pattern)) {
    const fast = await searchWithContext(program, params, { root, directory, context, limit }, signal, sdk);
    if (fast) return fast;
  }
  // Workers can buffer a file's output until EOF. This per-file ceiling lets
  // rg stop reading as soon as that file could satisfy the global match limit.
  const args = ["--threads", ripgrepThreads(directory), "--max-count", String(limit),
    "--json", "--line-number", "--color=never", "--hidden"];
  if (params.ignoreCase) args.push("--ignore-case");
  if (params.literal) args.push("--fixed-strings");
  appendSearchGlobs(args, params, root);
  args.push("--", params.pattern, root);
  const matches = [], ranges = new Map();
  let count = 0;
  const { code, stopped, stderr } = await runRecords(program, args, signal, line => {
    let event;
    try { event = JSON.parse(line); }
    catch { return; } // The SDK ignores non-event stdout from a configured rg.
    if (event.type !== "match") return;
    count++;
    const { path, line_number: number, lines } = event.data;
    if ((path.text || path.bytes) && typeof number === "number") {
      // Context is recovered from source bytes below. Drop rg's complete long
      // lines here instead of keeping all of them live until the child exits.
      const inline = !context && lines.text !== undefined
        ? sdk.truncateLine(lines.text.replace(/\r/g, "").replace(/\n$/, ""))
        : undefined;
      const nativePath = path.text ?? Buffer.from(path.bytes, "base64");
      const file = path.text ?? `\0${path.bytes}`;
      matches.push({ file, number, inline,
        ...(path.bytes && { label: rawSearchFilename(root, nativePath, directory) }) });
      if (!inline) {
        const range = ranges.get(file) ?? { nativePath, windows: [] };
        const { windows } = range;
        const start = Math.max(1, number - context), end = number + context;
        const last = windows.at(-1);
        if (last && start <= last.end + 1) last.end = Math.max(last.end, end);
        else windows.push({ start, end });
        ranges.set(file, range);
      }
    }
    if (count >= limit) return false;
  });
  if (!stopped && code !== 0 && code !== 1) throw new Error(stderr || `ripgrep exited with code ${code}`);
  if (count === 0) return result("No matches found");
  const fileRows = new Map();
  for (const [file, { nativePath, windows }] of ranges) {
    checkAbort(signal);
    fileRows.set(file, await readContext(nativePath, windows, signal, sdk));
  }
  return formatMatches(matches, fileRows, stopped, { context, limit, root, directory }, sdk);
}

function formatMatches(matches, fileRows, limitReached, { context, limit, root, directory }, sdk) {
  const output = [], details = {}, notices = [];
  const contextFiles = new Map();
  if (context > 0) {
    for (const { file, number } of matches) {
      let group = contextFiles.get(file);
      if (!group) { group = { hits: new Set(), through: 0 }; contextFiles.set(file, group); }
      group.hits.add(number);
    }
  }
  if (limitReached) {
    details.matchLimitReached = limit;
    notices.push(`${limit} matches limit reached. Use limit=${limit * 2} for more, or refine pattern`);
  }
  for (const { file, number, inline, label: rawLabel } of matches) {
    const rel = relative(root, file);
    const inRoot = rel && rel !== ".." && !rel.startsWith(".." + sep);
    const label = rawLabel ?? displaySearchFilename(directory && inRoot ? rel.split(sep).join("/") : basename(file));
    if (inline) {
      if (inline.wasTruncated) details.linesTruncated = true;
      output.push(`${label}:${number}: ${inline.text}`);
    } else {
      const rows = fileRows.get(file);
      if (!rows) {
        output.push(`${label}:${number}: (unable to read file)`);
        continue;
      }
      const group = contextFiles.get(file);
      for (let row = Math.max((group?.through ?? 0) + 1, number - context); row <= number + context; row++) {
        const entry = rows.get(row);
        if (!entry) break;
        if (entry.wasTruncated) details.linesTruncated = true;
        const hit = group ? group.hits.has(row) : row === number;
        output.push(hit ? `${label}:${row}: ${entry.text}` : `${label}-${row}- ${entry.text}`);
        if (group) group.through = row;
      }
    }
  }
  return limitedOutput(output, details, notices, sdk);
}
