import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ProcessTerminal } from "@earendil-works/pi-tui";
import { registerRunningBuildTitle } from "./qwen-running-build-title.mjs";

export default function runningBuildTitle(pi: ExtensionAPI): void {
  // Jiti transpiles this entrypoint and resolves the terminal class from the running bundle.
  registerRunningBuildTitle(pi, () => ProcessTerminal);
}
