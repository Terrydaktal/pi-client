import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promisify } from "node:util";

const execute = promisify(execFile);

// Only Pi knows when a turn has finished. An empty editor is not proof of idle.
export function editorKeys(ctx, token, detach) {
  const { ui } = ctx;
  function clearDraft() {
    ui.setEditorText("");
    // Consumed input bypasses the editor's redraw. Clearing our unused
    // footer slot schedules a render without adding visible status text.
    ui.setStatus("tmux-viewer-keys", undefined);
  }
  const ctrl = token && "\x1b[200~agent-ctrl:" + token + ":";
  const enter = token && "\x1b[200~agent-enter:" + token + ":";
  return (data) => {
    // VTE can encode Ctrl+Shift+C as ETX outside tmux. Never treat an
    // arbitrary paste or a different pane's control frame as an interrupt.
    const submit = enter && data.startsWith(enter);
    const prefix = submit ? enter : ctrl;
    const match = prefix && data.startsWith(prefix)
      ? /^([1-9]\d*:[1-9]\d*)\x1b\[201~$/.exec(data.slice(prefix.length))
      : null;
    if (submit && match) {
      // Use the viewer who submitted the command, not the last active client.
      const command = ui.getEditorText().trim();
      if (command !== "/quit" && command !== "/exit") return { data: "\r" };
      clearDraft();
      detach(match[1]);
      return { consume: true };
    }
    if (!match && data !== "\x1b[99;6u" && data !== "\x03") return;
    if (!ctx.isIdle()) {
      ctx.abort();
      return { consume: true };
    }
    if (!token || data === "\x03") return;
    if (match && ui.getEditorText() === "") detach(match[1]);
    else clearDraft();
    return { consume: true };
  };
}

export function registerViewerKeys(ctx) {
  const { ui } = ctx;
  const pane = process.env.TMUX_PANE;
  const socket = process.env.TMUX?.match(/^(.*),\d+,\d+$/)?.[1];
  if (!ui.onTerminalInput) return;
  if (!socket || !/^%\d+$/.test(pane ?? "")) return ui.onTerminalInput(editorKeys(ctx));
  const token = "pi-" + randomBytes(16).toString("hex");
  const tmux = (...args) => execute("tmux", ["-N", "-S", socket, ...args], { timeout: 2000 });
  const detach = async (viewer) => {
    const { stdout } = await tmux("list-clients", "-F", "#{client_pid}:#{client_created}:#{pane_id}:#{client_tty}");
    const prefix = viewer + ":" + pane + ":";
    const tty = stdout.split("\n").find((line) => line.startsWith(prefix))?.slice(prefix.length);
    if (!tty?.startsWith("/dev/")) throw new Error("Viewer is no longer attached to this pane");
    await tmux("detach-client", "-t", tty);
  };
  const off = ui.onTerminalInput(editorKeys(ctx, token, (viewer) => {
    detach(viewer).catch(() => ui.notify("Could not detach the requesting tmux viewer.", "warning"));
  }));
  const ready = tmux("set-option", "-p", "-t", pane, "@agent-control", token, ";",
    "set-option", "-p", "-t", pane, "@agent-submit", token).catch(() => {
    off();
    ui.notify("Could not enable contextual tmux shortcuts.", "warning");
  });
  return async () => {
    off();
    await ready;
    // A newer Pi may have already registered in this pane.
    await tmux("if-shell", "-F", "-t", pane, "#{==:#{@agent-control}," + token + "}",
      "set-option -pu -t " + pane + " @agent-submit ; set-option -pu -t " + pane + " @agent-control").catch(() => {});
  };
}
