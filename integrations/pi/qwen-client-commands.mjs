import { chmodSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute } from "node:path";
import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { getCompactionProgress } from "./qwen-radiance-compaction-progress.mjs";
import { installChatFooter } from "./aimgr-status.mjs";
import { registerViewerKeys } from "./qwen-viewer-keys.mjs";

function writePrivateFile(path, content) {
  const fd = openSync(path, "wx", 0o600);
  try {
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, content);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    rmSync(path, { force: true });
    throw error;
  }
}

function readRestartDraft(path) {
  if (!isAbsolute(path)) throw new Error("Invalid restart draft path");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600) {
      throw new Error("Restart draft file is not private");
    }
    const record = JSON.parse(readFileSync(fd, "utf8"));
    if (typeof record?.session !== "string" || typeof record.draft !== "string") {
      throw new Error("Invalid restart draft");
    }
    return record;
  } finally {
    closeSync(fd);
  }
}

export default function clientCommands(pi) {
  installChatFooter(pi);
  let removeViewerKeys;
  pi.on("session_shutdown", () => removeViewerKeys?.());
  let startupProvider;
  let control;
  let currentContext;
  pi.registerCommand("exit", {
    description: "Quit Pi (alias for /quit)",
    handler(_args, ctx) {
      ctx.abort();
      ctx.shutdown();
    },
  });

  function restart(args, ctx, shutdown = () => ctx.shutdown()) {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("/restart requires the Pi terminal UI.", "error");
        return;
      }
      const editor = ctx.ui.getEditorText();
      const draft = [args, editor].filter(Boolean).join("\n\n");
      const reject = (message) => {
        if (args) ctx.ui.setEditorText(draft);
        ctx.ui.notify(message, "warning");
        return false;
      };
      const request = process.env.QWEN_PI_RESTART_REQUEST;
      if (!request || !isAbsolute(request)) {
        return reject("/restart requires a Coherence Pi launcher.");
      }
      if (!ctx.isIdle() || ctx.hasPendingMessages() || getCompactionProgress(ctx)?.snapshot().state === "running") {
        return reject("Wait for Pi to finish before using /restart.");
      }
      const manager = ctx.sessionManager;
      const session = manager.getSessionFile();
      if (!session || !isAbsolute(session)) {
        return reject("/restart requires a file-backed chat.");
      }

      try {
        const stat = statSync(session, { throwIfNoEntry: false });
        const entries = manager.getEntries();
        if ((stat && !stat.isFile()) || (!stat && entries.some((entry) =>
          entry.type === "message" && entry.message.role === "assistant"))) {
          return reject("Could not find the current chat file. Pi is still open.");
        }

        const { provider, id } = ctx.model ?? {};
        const model = typeof provider === "string" && provider && typeof id === "string" && id
          ? { provider, id } : undefined;
        writePrivateFile(request, JSON.stringify({ session, draft, model, api_key_provider: model && startupProvider }));
        try {
          // Pi reopens at the last entry. Anchor an older selected branch without changing its model context.
          if (manager.getLeafId() !== (entries.at(-1)?.id ?? null)) pi.appendEntry("qwen-client-restart");
          // Pi normally delays writing the session file until the first assistant response.
          if (!stat) {
            const lines = [manager.getHeader(), ...manager.getEntries()].map((entry) => JSON.stringify(entry));
            writePrivateFile(session, `${lines.join("\n")}\n`);
          }
        } catch (error) {
          rmSync(request, { force: true });
          throw error;
        }
      } catch {
        return reject("Could not save the Pi restart request. Pi is still open.");
      }
      shutdown();
      return true;
  }
  pi.registerCommand("restart", {
    description: "Restart Pi in this chat with the latest installed client",
    handler: restart,
  });

  pi.on("session_start", (event, ctx) => {
    if (ctx.mode === "tui") removeViewerKeys = registerViewerKeys(ctx);
    currentContext = ctx;
    if (event.reason !== "startup" || ctx.mode !== "tui") return;
    startupProvider = ctx.model?.provider;
    control?.close();
    control = startRestartControl(() => currentContext, (shutdown) => restart("", currentContext, shutdown));
    const path = process.env.QWEN_PI_RESTART_RESTORE;
    if (!path) return;
    delete process.env.QWEN_PI_RESTART_RESTORE;
    try {
      const { session, draft, model } = readRestartDraft(path);
      if (session !== ctx.sessionManager.getSessionFile()) {
        ctx.ui.notify("Pi opened a different chat. The restart draft is still saved.", "warning");
        return;
      }
      if (draft) {
        const editor = ctx.ui.getEditorText();
        ctx.ui.setEditorText([draft, editor].filter(Boolean).join("\n\n"));
      }
      if (model && (model.provider !== ctx.model?.provider || model.id !== ctx.model?.id)) {
        ctx.ui.notify("The model selected before restart is unavailable.", "warning");
      }
      rmSync(path);
    } catch {
      ctx.ui.notify("Could not recover the Pi restart draft.", "warning");
    }
  });
  pi.on("session_shutdown", () => control?.close());
}

// No PTY input injection: only an exact-session, idle, draft-preserving restart.
export function startRestartControl(context, restart) {
  let server, path;
  try {
    const request = process.env.QWEN_PI_RESTART_REQUEST;
    const files = JSON.parse(process.env.QWEN_PI_BUILD_PROFILE_FILES ?? "null");
    if (!request || !isAbsolute(request) || !Array.isArray(files) || !files.length || files.length > 64) return;
    const directory = lstatSync(dirname(request));
    if (!directory.isDirectory() || directory.uid !== process.getuid() || (directory.mode & 0o077)) return;
    const hash = createHash("sha256");
    for (const file of files) {
      if (typeof file !== "string" || !isAbsolute(file)) return;
      // The supervisor deliberately reselects the desktop profile on /restart.
      if (basename(file) === "profile.json") continue;
      const info = lstatSync(file);
      if (!info.isFile() || info.size > 4 * 1024 * 1024 || info.uid !== process.getuid() || (info.mode & 0o022)) return;
      hash.update(file).update("\0").update(createHash("sha256").update(readFileSync(file)).digest());
    }
    const fingerprint = hash.digest("hex");
    const start = readFileSync(`/proc/${process.pid}/stat`, "utf8").split(") ").at(-1).split(" ")[19];
    path = `${request}.sock`;
    server = createServer((socket) => {
      let bytes = "";
      socket.setEncoding("utf8").setTimeout(1500, () => socket.destroy());
      socket.on("error", () => {});
      socket.on("data", (chunk) => {
        bytes += chunk;
        if (Buffer.byteLength(bytes) > 4096) return socket.destroy();
        if (!bytes.includes("\n")) return;
        socket.removeAllListeners("data");
        try {
          const command = JSON.parse(bytes);
          const ctx = context();
          const identity = { schema: "coherence.pi.restart.v1", pid: process.pid, start_ticks: start,
            session: ctx.sessionManager.getSessionFile(), supervisor_fingerprint: fingerprint };
          if (command.action === "probe") return socket.end(`${JSON.stringify(identity)}\n`);
          if (command.action !== "restart" || Object.keys(identity).some((key) => command[key] !== identity[key])) {
            return socket.end(`${JSON.stringify({ ok: false, message: "Pi restart identity changed" })}\n`);
          }
          let shutdown;
          const ok = restart(() => { shutdown = () => ctx.shutdown(); });
          socket.end(`${JSON.stringify({ ok, message: ok ? "Restart requested" : "Pi is busy or cannot save its restart" })}\n`,
            () => shutdown?.());
        } catch {
          socket.end(`${JSON.stringify({ ok: false, message: "Invalid Pi restart request" })}\n`);
        }
      });
    });
    server.on("error", () => {});
    server.listen(path, () => chmodSync(path, 0o600));
    server.unref();
    return { close() { server.close(); } };
  } catch {
    server?.close();
  }
}
