import { existsSync, lstatSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

// Portable bundles and older sealed releases have their own transport. Only a
// desktop profile or development checkout should consult the desktop filesystem.
export function windowsTransportPath(env = process.env) {
  const packaged = fileURLToPath(new URL("windows-ssh-transport.mjs", import.meta.url));
  if (existsSync(packaged)) return packaged;
  if (!existsSync(new URL("../../profile.json", import.meta.url)) &&
      !existsSync(new URL("../../scripts/pi-client-inventory", import.meta.url))) return;
  const checkout = env.PI_WINDOWS_SSH_TOOLS_ROOT ?? join(env.PI_TOOLS_ROOT || join(homedir(), "Dev"), "pi-windows-tools");
  if (!isAbsolute(checkout)) throw new Error("Windows SSH tools checkout must be an absolute path");
  const path = join(checkout, "index.mjs");
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info && env.PI_WINDOWS_SSH_TOOLS_ROOT === undefined && !existsSync(checkout)) return;
  if (!info?.isFile() || info.uid !== process.getuid() || info.nlink !== 1 || (info.mode & 0o022)) {
    throw new Error(`Missing or unsafe Windows SSH transport: ${path}`);
  }
  return path;
}
