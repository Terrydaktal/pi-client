import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { displaySearchFilename, resolveSearchPath } from "./qwen-files-only-search.mjs";

export async function listDirectory({ path, limit = 500 }, cwd, signal, sdk) {
  const root = resolveSearchPath(path, cwd);
  signal?.throwIfAborted();
  let entries;
  try { entries = await readdir(root, { withFileTypes: true, ...(process.platform === "linux" && { encoding: "buffer" }) }); }
  catch (error) {
    if (error.code === "ENOENT") throw new Error(`Path not found: ${root}`);
    if (error.code === "ENOTDIR") throw new Error(`Not a directory: ${root}`);
    throw new Error(`Cannot read directory: ${error.message}`, { cause: error });
  }
  const ordered = entries.map(entry => ({ entry, key: entry.name.toString().toLowerCase() }))
    .sort((a, b) => a.key.localeCompare(b.key));
  const prefix = Buffer.from(root.endsWith("/") ? root : root + "/");
  const slash = Buffer.from("/");
  const results = [];
  let capped = false;
  for (const { entry } of ordered) {
    signal?.throwIfAborted();
    if (results.length >= limit) { capped = true; break; }
    let directory = entry.isDirectory();
    if (entry.isSymbolicLink()) {
      const name = Buffer.isBuffer(entry.name) ? Buffer.concat([prefix, entry.name])
        : join(root, entry.name);
      try { directory = (await stat(name)).isDirectory(); }
      catch (error) {
        // Dangling and looping links still appear as entries.
        if (!["ENOENT", "ENOTDIR", "ELOOP"].includes(error.code)) continue;
      }
    }
    const name = !directory ? entry.name : Buffer.isBuffer(entry.name) ? Buffer.concat([entry.name, slash]) : entry.name + "/";
    results.push(displaySearchFilename(name));
  }
  signal?.throwIfAborted();
  if (!results.length) return { content: [{ type: "text", text: "(empty directory)" }], details: undefined };
  const truncation = sdk.truncateHead(results.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER });
  const details = {}, notices = [];
  if (capped) {
    details.entryLimitReached = limit;
    notices.push(`${limit} entries limit reached. Use limit=${limit * 2} for more`);
  }
  if (truncation.truncated) {
    details.truncation = truncation;
    notices.push(`${sdk.formatSize(sdk.DEFAULT_MAX_BYTES)} limit reached`);
  }
  const suffix = notices.length ? `\n\n[${notices.join(". ")}]` : "";
  return { content: [{ type: "text", text: truncation.content + suffix }], details: notices.length ? details : undefined };
}
