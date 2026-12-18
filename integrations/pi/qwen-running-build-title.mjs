import { createRunningBuildMonitor, strikeAppTitle } from "./qwen-running-build.mjs";
import { windowsTransportPath } from "./qwen-windows-ssh-source.mjs";
import { readdir, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, isAbsolute, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const GUARD = Symbol.for("coherence.pi.running-build-title.v1");
let runningEntrypoint;

function runningEntrypointPath() {
  // A later session switch or reload must keep the executing CLI's identity.
  return runningEntrypoint ??= realpath(process.argv[1]);
}

// Replace only the SDK's trailing cwd basename; keep session names and custom
// extension titles intact. The terminal itself supplies its " - Terminal" suffix.
export function expandTitleCwd(title, cwd, home = homedir()) {
  if (!cwd || !/^(?:π|Pi|pi) - /u.test(title)) return title;
  const directory = resolve(cwd), homeDirectory = resolve(home);
  const name = basename(directory);
  if (!title.endsWith(` - ${name}`)) return title;
  const display = directory === homeDirectory ? "~"
    : directory.startsWith(`${homeDirectory}${sep}`) ? `~${directory.slice(homeDirectory.length)}` : directory;
  return title.slice(0, title.length - name.length) + display;
}

export function extensionInputs(args = process.argv, env = process.env) {
  const roots = [fileURLToPath(import.meta.url)];
  for (let index = 0; index < args.length; index++) {
    if (["--extension", "-e"].includes(args[index]) && args[index + 1]) roots.push(args[++index]);
    else if (args[index].startsWith("--extension=")) roots.push(args[index].slice("--extension=".length));
  }
  // ApplicationLauncher restores every root with --extension. The adapter
  // imports the transport as a library, so only fingerprint it as a dependency.
  const transport = roots.some(path => basename(path) === "qwen-windows-ssh.ts")
    ? windowsTransportPath(env) : undefined;
  return { extensionRoots: roots, extensionDependencies: transport ? [transport] : [] };
}

export function launchProfileFiles(env = process.env) {
  if (env.QWEN_PI_BUILD_PROFILE_FILES) {
    try {
      const files = JSON.parse(env.QWEN_PI_BUILD_PROFILE_FILES);
      if (Array.isArray(files) && files.length && files.every((path) =>
        typeof path === "string" && isAbsolute(path) && !path.includes("\0"))) return files;
    } catch { /* Older launchers still supply a single profile path. */ }
  }
  return env.QWEN_PI_BUILD_PROFILE ? [env.QWEN_PI_BUILD_PROFILE] : [];
}

export function desktopSelection(env = process.env, files = launchProfileFiles(env)) {
  const runtimeRoot = env.QWEN_PI_STAGED_ROOT, clientRoot = env.COHERENCE_PI_CLIENT_ROOT;
  const config = env.QWEN_PI_DESKTOP_CONFIG;
  if (env.QWEN_PI_RUNNING_RELEASE || !isAbsolute(runtimeRoot ?? "") || !isAbsolute(clientRoot ?? "") ||
      env.QWEN_PI_LATEST_LAUNCHER !== resolve(runtimeRoot, "bin/pi")) return;
  if (config !== undefined) return isAbsolute(config) ? { config, runtimeRoot, clientRoot } : undefined;
  // Supervisors already holding a tunnel predate the explicit selector marker.
  if (basename(env.QWEN_PI_BUILD_PROFILE ?? "") !== "pi-remote-qwen-radiance" ||
      !files.includes(resolve(runtimeRoot, "install/desktop/current/profile.json"))) return;
  return { runtimeRoot, clientRoot, legacy: true,
    config: resolve(env.XDG_CONFIG_HOME || resolve(homedir(), ".config"), "qwen-r9700/pi-radiance/client.json") };
}

async function discoveredExtensions() {
  if (process.argv.includes("--no-extensions")) return [];
  const directory = resolve(process.env.PI_CODING_AGENT_DIR ?? `${homedir()}/.pi/agent`, "extensions");
  let entries;
  try { entries = await readdir(directory, { withFileTypes: true }); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
  if (entries.length > 256) throw new Error("Extension directory exceeds identity bound");
  return entries.filter((entry) => !entry.name.startsWith(".") &&
    (entry.isDirectory() || entry.isSymbolicLink() || /\.(?:ts|mjs|cjs|js)$/.test(entry.name)))
    .map((entry) => resolve(directory, entry.name)).sort();
}

// One guard per terminal class, including across /reload and session switches.
// Recapturing the baseline on reload would bless code the process never loaded.
export function installRunningBuildTitle(TerminalClass, {
  monitorOptions = {}, monitorFactory = createRunningBuildMonitor, registerExitHook = true,
} = {}) {
  const prototype = TerminalClass.prototype;
  if (Object.hasOwn(prototype, GUARD)) return prototype[GUARD];
  const original = prototype.setTitle;
  if (typeof original !== "function") throw new Error("Pi terminal has no title setter");
  let terminal, rawTitle, renderedTitle, renderedTerminal, workingDirectory, disposed = false;
  const render = () => {
    if (disposed || !terminal || rawTitle === undefined) return;
    const next = strikeAppTitle(expandTitleCwd(rawTitle, workingDirectory), monitor.outdated, monitor.reloadRequired);
    if (renderedTitle === next && renderedTerminal === terminal) return;
    original.call(terminal, next);
    renderedTitle = next;
    renderedTerminal = terminal;
  };
  const monitor = monitorFactory({ ...extensionInputs(), ...monitorOptions, onChange: render });
  const wrapper = function (title) {
    terminal = this;
    rawTitle = String(title);
    render();
  };
  const onExit = () => monitor.stop();
  const guard = {
    monitor,
    start: () => monitor.start(),
    setCwd(cwd) { workingDirectory = cwd; render(); },
    dispose() {
      if (disposed) return;
      disposed = true;
      monitor.stop();
      if (prototype.setTitle === wrapper) prototype.setTitle = original;
      if (prototype[GUARD] === guard) delete prototype[GUARD];
      process.removeListener("exit", onExit);
    },
  };
  Object.defineProperty(prototype, GUARD, { value: guard, configurable: true });
  prototype.setTitle = wrapper;
  if (registerExitHook) process.once("exit", onExit);
  return guard;
}

export function registerRunningBuildTitle(pi, getTerminalClass) {
  pi.on("session_start", async (_event, ctx) => {
    if (!ctx.hasUI || ctx.mode === "rpc") return;
    const entrypoint = await runningEntrypointPath();
    const terminalClass = await getTerminalClass(entrypoint);
    const profileFiles = launchProfileFiles();
    const guard = installRunningBuildTitle(terminalClass, { monitorOptions: {
      entrypoint, recordBuild: true, extensionRootProvider: discoveredExtensions,
      profileFiles, desktop: desktopSelection(process.env, profileFiles),
    } });
    guard.setCwd(ctx.sessionManager?.getCwd?.() ?? ctx.cwd);
    // Identity I/O never blocks session admission or model generation.
    void guard.start().catch(() => {});
  });
}

export default function runningBuildTitle(pi) {
  // Legacy launchers load the terminal class from the installed unbundled SDK.
  registerRunningBuildTitle(pi, async (entrypoint) => {
    const runtimeRequire = createRequire(pathToFileURL(entrypoint));
    const terminalModule = pathToFileURL(runtimeRequire.resolve("@earendil-works/pi-tui"));
    const { ProcessTerminal } = await import(terminalModule.href);
    return ProcessTerminal;
  });
}
