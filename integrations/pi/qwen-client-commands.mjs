import { closeSync, constants, fchmodSync, fstatSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { getCompactionProgress } from "./qwen-radiance-compaction-progress.mjs";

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
  let startupProvider;
  pi.registerCommand("exit", {
    description: "Quit Pi (alias for /quit)",
    handler(_args, ctx) {
      ctx.abort();
      ctx.shutdown();
    },
  });

  pi.registerCommand("restart", {
    description: "Restart Pi in this chat with the latest installed client",
    handler(args, ctx) {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("/restart requires the Pi terminal UI.", "error");
        return;
      }
      const editor = ctx.ui.getEditorText();
      const draft = [args, editor].filter(Boolean).join("\n\n");
      const reject = (message) => {
        if (args) ctx.ui.setEditorText(draft);
        ctx.ui.notify(message, "warning");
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
      ctx.shutdown();
    },
  });

  pi.on("session_start", (event, ctx) => {
    if (event.reason !== "startup" || ctx.mode !== "tui") return;
    startupProvider = ctx.model?.provider;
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
}
