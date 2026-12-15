import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promisify } from "node:util";

const execute = promisify(execFile);

// Only Pi knows whether a draft exists. Only a tagged Ctrl+Shift+C
// identifies a viewer that can safely be detached.
export function editorKeys(ui, token, detach) {
  function clearDraft() {
    ui.setEditorText("");
    // Consumed input bypasses the editor's redraw. Clearing our unused
    // footer slot schedules a render without adding visible status text.
    ui.setStatus("tmux-viewer-keys", undefined);
  }
  const prefix = "\x1b[200~agent-ctrl:" + token + ":";
  return (data) => {
    if (data === "\x1b[99;6u") {
      clearDraft();
      return { consume: true };
    }
    if (!data.startsWith(prefix)) return;
    const match = /^([1-9]\d*:[1-9]\d*)\x1b\[201~$/.exec(data.slice(prefix.length));
    if (!match) return;
    if (ui.getEditorText() === "") detach(match[1]);
    else clearDraft();
    return { consume: true };
  };
}

export function registerViewerKeys(ui) {
  const pane = process.env.TMUX_PANE;
  const socket = process.env.TMUX?.match(/^(.*),\d+,\d+$/)?.[1];
  if (!socket || !/^%\d+$/.test(pane ?? "") || !ui.onTerminalInput) return;
  const token = "pi-" + randomBytes(16).toString("hex");
  const tmux = (...args) => execute("tmux", ["-N", "-S", socket, ...args], { timeout: 2000 });
  const detach = async (viewer) => {
    const { stdout } = await tmux("list-clients", "-F", "#{client_pid}:#{client_created}:#{pane_id}:#{client_tty}");
    const prefix = viewer + ":" + pane + ":";
    const tty = stdout.split("\n").find((line) => line.startsWith(prefix))?.slice(prefix.length);
    if (!tty?.startsWith("/dev/")) return;
    await tmux("detach-client", "-t", tty);
  };
  const off = ui.onTerminalInput(editorKeys(ui, token, (viewer) => {
    detach(viewer).catch(() => ui.notify("Could not detach the requesting tmux viewer.", "warning"));
  }));
  const ready = tmux("set-option", "-p", "-t", pane, "@agent-control", token).catch(() => {
    off();
    ui.notify("Could not enable contextual tmux shortcuts.", "warning");
  });
  return async () => {
    off();
    await ready;
    // A newer Pi may have already registered in this pane.
    await tmux("if-shell", "-F", "-t", pane, "#{==:#{@agent-control}," + token + "}",
      "set-option -pu -t " + pane + " @agent-control").catch(() => {});
  };
}
