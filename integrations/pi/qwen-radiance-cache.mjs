import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { open } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const MODEL = "qwen3.8-27b-uncensored-mxfp4-public-snapshot-candidate";
const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const program = resolve(dirname(fileURLToPath(import.meta.url)), "../../scripts/qwen-radiance-cache");

export function radianceChatIdentity(ctx) {
  const manager = ctx.sessionManager;
  const sessionFile = manager.getSessionFile();
  if (!sessionFile) throw new Error("Radiance snapshots require a saved Pi session");
  // Use the latest committed compaction in the file, including when navigating
  // an older branch. Tree navigation must not resurrect a retired generation.
  const compaction = manager.getEntries().filter((entry) => entry.type === "compaction").at(-1);
  return { id: digest([resolve(sessionFile), manager.getSessionId()]),
    generation: digest(compaction?.id ?? "initial"),
    title: manager.getSessionName() ?? manager.getCwd(), cwd: manager.getCwd(),
    session_file: resolve(sessionFile) };
}

export function withRadianceChat(payload, ctx) {
  if (ctx.model?.id !== MODEL || !process.env.QWEN_RADIANCE_CACHE_ABI) return payload;
  const chat = radianceChatIdentity(ctx);
  return { ...payload, cache_salt: `qwen-chat-cache-v1:${chat.id}:${chat.generation}`,
    kv_transfer_params: { ...payload.kv_transfer_params, qwen_chat: chat } };
}

async function cacheCommand(args) {
  const options = ["--host", process.env.QWEN_RADIANCE_CACHE_HOST ?? "ai",
    "--cache-root", process.env.QWEN_RADIANCE_CACHE_ROOT ?? "/home/example/.cache/qwen-radiance-public-clean-snapshot-v1"];
  // Inventory includes older ABIs so existing disk usage is not hidden.
  if (args[0] !== "list") options.push("--abi", process.env.QWEN_RADIANCE_CACHE_ABI);
  const { stdout } = await exec(program, [...options, ...args], { timeout: 120000, maxBuffer: 8 * 1024 * 1024 });
  return JSON.parse(stdout);
}

async function flushTranscript(chat) {
  const file = await open(chat.session_file, "r");
  try { await file.sync(); } finally { await file.close(); }
  const directory = await open(dirname(chat.session_file), "r");
  try { await directory.sync(); } finally { await directory.close(); }
}

export default function radianceCache(pi, { run = cacheCommand } = {}) {
  const applies = (ctx) => ctx.model?.id === MODEL && process.env.QWEN_RADIANCE_CACHE_ABI;
  const durableGenerations = new Map();
  pi.on("before_provider_request", async (event, ctx) => {
    const payload = withRadianceChat(event.payload, ctx);
    if (applies(ctx)) {
      const chat = payload.kv_transfer_params.qwen_chat;
      if (durableGenerations.get(chat.id) !== chat.generation) {
        await flushTranscript(chat);
        durableGenerations.set(chat.id, chat.generation);
      }
    }
    return payload;
  });
  pi.on("session_compact", async (event, ctx) => {
    if (!applies(ctx)) return;
    try {
      // Pi has appended the compaction entry. Flush it and its directory before
      // making the old snapshot unavailable, including on abrupt power loss.
      const chat = radianceChatIdentity(ctx);
      await flushTranscript(chat);
      durableGenerations.set(chat.id, chat.generation);
      const result = await run(["compact", "--identity-json", JSON.stringify(chat)]);
      ctx.ui.setStatus("qwen-cache", `Snapshot: freed ${(result.removed_file_bytes / 1024 ** 3).toFixed(2)} GiB after compaction`);
    } catch (error) {
      ctx.ui.notify(`Snapshot cleanup pending: ${error.message}. The next model request retries generation retirement.`, "warning");
    }
  });
  pi.registerCommand("cache", {
    description: "Show Radiance disk snapshot size for each chat",
    handler: async (_args, ctx) => {
      if (!applies(ctx)) return;
      try {
        const reports = await run(["list", "--json"]);
        const lines = reports.flatMap((report) => report.chats.map((chat) =>
          `${chat.id.slice(0, 12)}  ${(chat.file_bytes / 1024 ** 3).toFixed(2)} GiB  ${chat.tokens} tok  ${chat.status}  ${chat.title || chat.cwd}`));
        const legacyBytes = reports.reduce((sum, report) => sum + report.legacy_unassigned_bytes, 0);
        lines.push(`Unassigned legacy cache: ${(legacyBytes / 1024 ** 3).toFixed(2)} GiB (preserved)`);
        ctx.ui.notify(lines.join("\n"), "info");
      } catch (error) { ctx.ui.notify(`Cannot read snapshot usage: ${error.message}`, "error"); }
    },
  });
}
