import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const resolver = fileURLToPath(new URL("../scripts/pi-client-source-root", import.meta.url));
const root = execFileSync(resolver, { encoding: "utf8" }).replace(/\n$/, "");

export function piClientPath(...parts) {
  return join(root, ...parts);
}

export function piExtensionUrl(name) {
  return pathToFileURL(piClientPath("integrations/pi", name));
}
