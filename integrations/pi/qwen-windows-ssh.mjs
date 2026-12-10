import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { ShellOutput } from "./qwen-shell-output.mjs";
import { canonicalToolName, toolNamesMatch } from "./qwen-tool-names.mjs";
import { TOOL_COPY_WINDOWS_FILE, TOOL_RUN_WINDOWS_COMMAND } from "./qwen-windows-ssh-policy.mjs";

const clientRoot = new URL("../../", import.meta.url);
let transportPath = new URL("windows-ssh-transport.mjs", import.meta.url);
// Source-level verification uses the development checkout. Installed profiles always
// use the transport recorded in their release inventory.
if (existsSync(new URL("scripts/pi-client-inventory", clientRoot))) {
  const override = process.env.PI_WINDOWS_SSH_TOOLS_ROOT;
  if (override !== undefined && !isAbsolute(override)) {
    throw new Error("PI_WINDOWS_SSH_TOOLS_ROOT must be an absolute Windows SSH tools checkout path");
  }
  transportPath = pathToFileURL(join(override ?? join(homedir(), "Dev", "pi-windows-tools"), "index.mjs"));
}
export const windowsSshTransport = await import(transportPath);
const {
  DEFAULT_WINDOWS_TIMEOUT_SECONDS,
  DEFAULT_WINDOWS_IDLE_TIMEOUT_SECONDS,
  MAX_AUTO_IDLE_TIMEOUT_SECONDS,
  DEFAULT_WINDOWS_COPY_TIMEOUT_SECONDS,
  MAX_WINDOWS_TIMEOUT_SECONDS,
  DEFAULT_WINDOWS_STAGE_DIR,
  JOB_ACTIONS,
  MAX_JOB_OUTPUT_BYTES,
  MAX_JOB_WAIT_SECONDS,
  closeWindowsSessions,
  normalizeWindowsScpPath,
  resolveTargetConnection,
} = windowsSshTransport;

function toolResult(result) {
  if (!result) return { content: [], details: undefined };
  const content = [{ type: "text", text: result.text }];
  if (result.image) content.push({ type: "image", ...result.image });
  return { content, details: result.details };
}

async function executeWindowsTool(execute, params, { onUpdate, ...options }) {
  try {
    const result = await execute(params, {
      ...options,
      createOutput: () => new ShellOutput(),
      onUpdate: onUpdate ? (progress) => onUpdate(toolResult(progress)) : undefined,
    });
    return toolResult(result);
  } catch (error) {
    if (error instanceof Error && error.resultDetails) error.shellResultDetails ??= error.resultDetails;
    throw error;
  }
}

export function executeWindowsCommand(params, options = {}) {
  return executeWindowsTool(windowsSshTransport.executeWindowsCommand, params, options);
}

export function executeWindowsCopy(params, options = {}) {
  return executeWindowsTool(windowsSshTransport.executeWindowsCopy, params, options);
}

const WINDOWS_TOOLS = new Set([TOOL_RUN_WINDOWS_COMMAND, TOOL_COPY_WINDOWS_FILE]);

function savedWindowsConnections(branch) {
  const calls = new Map();
  const connections = new Map();
  for (const entry of branch) {
    if (entry.type !== "message") continue;
    const { message } = entry;
    if (message.role === "assistant") {
      for (const part of message.content) {
        if (part.type === "toolCall" && WINDOWS_TOOLS.has(canonicalToolName(part.name))) calls.set(part.id, part);
      }
      continue;
    }
    if (message.role !== "toolResult" || !WINDOWS_TOOLS.has(canonicalToolName(message.toolName))) continue;
    const call = calls.get(message.toolCallId);
    calls.delete(message.toolCallId);
    if (!call || !toolNamesMatch(call.name, message.toolName)) continue;

    const ssh = message.details?.windowsSsh;
    const exit = ssh?.sshExit ?? message.details?.shellExit;
    // A remote script can fail after successful SSH authentication.
    const ranRemotely = ssh && exit?.outcome === "exited" && Number.isInteger(exit.code) && exit.code !== 255;
    if (message.isError !== false && !ranRemotely) continue;

    try {
      const { host, user, port } = resolveTargetConnection({
        host: call.arguments?.host,
        user: ssh?.user ?? call.arguments?.user,
        port: ssh?.port ?? call.arguments?.port,
      }, connections);
      if (user !== undefined || port !== undefined) connections.set(host, { user, port });
    } catch { /* Preserve earlier working settings when a saved target is invalid. */ }
  }
  return connections;
}

export function formatWindowsCommandCall(args, theme) {
  const paint = (role, value) => (typeof theme?.fg === "function" ? theme.fg(role, value) : value);
  const bold = (value) => (typeof theme?.bold === "function" ? theme.bold(value) : value);
  const host = typeof args?.host === "string" && args.host.trim() ? args.host.trim() : "...";
  const user = typeof args?.user === "string" && args.user.trim() ? `${args.user.trim()}@` : "";
  const port = Number.isInteger(args?.port) ? `:${args.port}` : "";
  const meta = [];
  if (args?.mode && args.mode !== "headless") meta.push(args.mode);
  if (args?.job_action) meta.push(`${args.job_action} ${args.job_id ?? ""}`.trim());
  if (args?.session) meta.push(args.session_action === "close" ? "close session" : "session");
  if (args?.shell === "pwsh" || args?.shell === "auto") meta.push(args.shell);
  if (typeof args?.cwd === "string" && args.cwd.trim()) meta.push(`cwd=${args.cwd.trim()}`);
  if (typeof args?.timeout === "number") meta.push(`timeout ${args.timeout}s`);
  if (typeof args?.idle_timeout === "number") meta.push(`idle ${args.idle_timeout}s`);
  const suffix = meta.length ? paint("muted", ` (${meta.join(", ")})`) : "";
  const header = paint("toolTitle", bold(`win> ${user}${host}${port}`)) + suffix;
  if (typeof args?.script_file === "string" && args.script_file.trim()) {
    return `${header}\n${paint("toolOutput", `  file: ${args.script_file.trim()}`)}`;
  }
  if (typeof args?.script === "string" && args.script.trim()) {
    const lines = args.script.trim().split(/\r?\n/);
    const maxPreview = 6;
    const shown = lines.slice(0, maxPreview).map((line) => `  ${line}`);
    if (lines.length > maxPreview) shown.push(`  ... (+${lines.length - maxPreview} more lines)`);
    return `${header}\n${paint("toolOutput", shown.join("\n"))}`;
  }
  return header;
}

export function formatWindowsCopyCall(args, theme) {
  const paint = (role, value) => (typeof theme?.fg === "function" ? theme.fg(role, value) : value);
  const bold = (value) => (typeof theme?.bold === "function" ? theme.bold(value) : value);
  const direction = args?.direction === "upload" || args?.direction === "download" ? args.direction : "...";
  const host = typeof args?.host === "string" && args.host.trim() ? args.host.trim() : "...";
  const user = typeof args?.user === "string" && args.user.trim() ? `${args.user.trim()}@` : "";
  const localPath = typeof args?.local_path === "string" ? args.local_path : "...";
  const remotePath = typeof args?.remote_path === "string" ? normalizeWindowsScpPath(args.remote_path) : "...";
  const arrow = direction === "upload"
    ? `${localPath} -> ${user}${host}:${remotePath}`
    : `${user}${host}:${remotePath} -> ${localPath}`;
  const suffix = args?.recursive ? paint("muted", " (recursive)") : "";
  return paint("toolTitle", bold(`win-cp> ${direction} ${arrow}`)) + suffix;
}

export function installWindowsSsh(pi, { Type, Text, ...deps } = {}) {
  if (!Type) throw new Error("installWindowsSsh requires a TypeBox Type builder");

  const hostDefaults = deps.hostDefaults ?? new Map();
  const sessionStore = new Map();
  for (const event of ["session_shutdown", "session_switch"]) {
    pi.on?.(event, () => closeWindowsSessions(sessionStore));
  }
  let restoredSession;
  const executeInSession = (execute) => (_id, params, signal, onUpdate, ctx) => {
    const manager = ctx?.sessionManager;
    const session = manager?.getSessionId?.();
    if (session !== undefined && session !== restoredSession) {
      for (const [host, saved] of savedWindowsConnections(manager.getBranch())) {
        const remembered = hostDefaults.get(host);
        hostDefaults.set(host, { user: remembered?.user ?? saved.user, port: remembered?.port ?? saved.port });
      }
      restoredSession = session;
    }
    return execute(params, { ...deps, hostDefaults, sessionStore, cwd: ctx?.cwd ?? process.cwd(), signal, onUpdate });
  };
  const timeoutField = (description) =>
    Type.Optional(Type.Number({ minimum: 0, maximum: MAX_WINDOWS_TIMEOUT_SECONDS, description }));
  const renderWith = (formatter) => Text
    ? (args, theme, context) => {
      const component = context?.lastComponent ?? new Text("", 0, 0);
      component.setText(formatter(args, theme));
      return component;
    }
    : undefined;

  pi.registerTool({
    name: TOOL_RUN_WINDOWS_COMMAND,
    label: TOOL_RUN_WINDOWS_COMMAND,
    description:
      "Run PowerShell on a remote Windows host over SSH, for example to check services, inspect event logs or run a build. " +
      "Foreground commands return output with separate UTF-8 streams and an exit status. Detached jobs return a job_id for status, output or cancellation. " +
      "Desktop mode runs a script in the logged-in session. Screenshot mode returns a PNG of the active desktop.",
    promptSnippet: "Run PowerShell on a remote Windows host, manage a detached job or inspect its desktop",
    promptGuidelines: [
      `Use ${TOOL_RUN_WINDOWS_COMMAND} for Windows SSH commands. Pass raw PowerShell and filter output with PowerShell cmdlets. Wrapping commands in cmd /c is rejected.`,
      "Foreground scripts reject blind sleeps of 30 seconds or longer. Poll readiness every 2–3 seconds and stop once ready. On timeout, inspect any reported child process or window title before retrying. Bulk-killing cmd.exe or sshd drops SSH. Target only the intended child PID.",
    ],
    parameters: Type.Object({
      host: Type.String({ minLength: 1, description: "Remote Windows host IP, hostname, or Host alias from ~/.ssh/config" }),
      user: Type.Optional(Type.String({ minLength: 1, description: "SSH username (spaces allowed). Omit to use OpenSSH defaults or the last successful user for this host" })),
      port: Type.Optional(Type.Integer({ minimum: 1, maximum: 65535, description: "SSH port. Omit to use OpenSSH defaults or the last successful port for this host" })),
      job_action: Type.Optional(Type.Union(JOB_ACTIONS.map((action) => Type.Literal(action)), { description: "Manage detached jobs on this host. Omit script, script_file, cwd and mode. status, output, wait and cancel require job_id. list enumerates jobs and prune removes eligible terminal jobs." })),
      job_id: Type.Optional(Type.String({ pattern: "^pi-[a-f0-9]{12}$",
        description: "ID returned by a detached launch. Optionally choose one before launching to reuse the same job on retry. Omit for list." })),
      stdout_offset: Type.Optional(Type.Integer({ minimum: 0, description: "Byte cursor from the previous next_stdout_offset (output only)." })),
      stderr_offset: Type.Optional(Type.Integer({ minimum: 0, description: "Byte cursor from the previous next_stderr_offset (output only)." })),
      max_bytes: Type.Optional(Type.Integer({ minimum: 4, maximum: MAX_JOB_OUTPUT_BYTES, description: "Maximum bytes per stream in an output page (default 2048)." })),
      wait_timeout: Type.Optional(Type.Number({ minimum: 0, maximum: MAX_JOB_WAIT_SECONDS, description: "Seconds to await completion for job_action=wait (default 10). Returns the job's current state on expiry." })),
      job_limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, description: "Maximum entries for list or prune. Default 50." })),
      job_offset: Type.Optional(Type.Integer({ minimum: 0, description: "Offset for listing jobs, newest first." })),
      older_than: Type.Optional(Type.Integer({ minimum: 0, description: "Minimum age in seconds for pruning terminal jobs. Default seven days." })),
      script: Type.Optional(Type.String({ minLength: 1, description: "Raw PowerShell to execute. Supply exactly one of script and script_file when starting a command." })),
      script_file: Type.Optional(Type.String({ minLength: 1, description: "Local UTF-8 .ps1 file to execute on Windows. Relative paths resolve from the Pi session's working directory." })),
      cwd: Type.Optional(Type.String({ minLength: 1, description: `Remote Windows working directory (default ${DEFAULT_WINDOWS_STAGE_DIR})` })),
      timeout: timeoutField(`Wall timeout in seconds (default ${DEFAULT_WINDOWS_TIMEOUT_SECONDS}, max ${MAX_WINDOWS_TIMEOUT_SECONDS}, 0 disables)`),
      idle_timeout: timeoutField(`Seconds without stdout or stderr before timing out. Defaults to ${DEFAULT_WINDOWS_IDLE_TIMEOUT_SECONDS}, or min(timeout, ${MAX_AUTO_IDLE_TIMEOUT_SECONDS}) for a positive timeout. Set idle_timeout=0 to disable the idle limit.`),
      session: Type.Optional(Type.Boolean({ description: "Keep a PowerShell runspace for sequential headless calls. It closes after two idle minutes." })),
      session_action: Type.Optional(Type.Literal("close", { description: "Close the runspace for this target. Pass session true without a script." })),
      mode: Type.Optional(Type.Union([Type.Literal("headless"), Type.Literal("desktop"), Type.Literal("background"), Type.Literal("daemon"), Type.Literal("screenshot")], {
        description: "headless runs in the SSH session (default). desktop uses the logged-in desktop. background detaches the script. daemon also tracks native children after the script exits. For screenshot, omit script, script_file and cwd.",
      })),
      shell: Type.Optional(Type.Union([Type.Literal("powershell"), Type.Literal("pwsh"), Type.Literal("auto")], {
        description: "PowerShell on the remote host. Default powershell selects Windows PowerShell. pwsh requires PowerShell 7. auto prefers PowerShell 7 and falls back to Windows PowerShell.",
      })),
    }),
    ...(Text ? { renderCall: renderWith(formatWindowsCommandCall) } : {}),
    execute: executeInSession(executeWindowsCommand),
  });

  pi.registerTool({
    name: TOOL_COPY_WINDOWS_FILE,
    label: TOOL_COPY_WINDOWS_FILE,
    description:
      "Copy text or binary files between the local Linux workspace and a remote Windows host over SCP/SFTP. Supply the direction and a path on each machine. Set recursive for directories. A successful transfer reports the paths, elapsed time and file size when available.",
    promptSnippet: "Upload or download Windows files and directories over SSH",
    promptGuidelines: [
      `Use ${TOOL_COPY_WINDOWS_FILE} to send or retrieve files intact, including logs, scripts and build artifacts. Pass usernames and paths with spaces as ordinary string values.`,
    ],
    parameters: Type.Object({
      host: Type.String({ minLength: 1, description: "Remote Windows host IP, hostname, or Host alias from ~/.ssh/config" }),
      user: Type.Optional(Type.String({ minLength: 1, description: "SSH username (spaces allowed). Omit to use OpenSSH defaults or the last successful user for this host" })),
      port: Type.Optional(Type.Integer({ minimum: 1, maximum: 65535, description: "SSH port. Omit to use OpenSSH defaults or the last successful port for this host" })),
      direction: Type.Union([Type.Literal("upload"), Type.Literal("download")], {
        description: "upload copies local_path to remote_path. download copies remote_path to local_path.",
      }),
      local_path: Type.String({ minLength: 1, description: "Linux path, absolute or relative to the Pi session's working directory, e.g. ./build.log." }),
      remote_path: Type.String({ minLength: 1, description: "Path on the Windows host, e.g. C:/Temp/pi/build.log." }),
      recursive: Type.Optional(Type.Boolean({ description: "Set true to copy a directory and its contents. Defaults to false." })),
      timeout: timeoutField(`Transfer timeout in seconds (default ${DEFAULT_WINDOWS_COPY_TIMEOUT_SECONDS})`),
    }),
    ...(Text ? { renderCall: renderWith(formatWindowsCopyCall) } : {}),
    execute: executeInSession(executeWindowsCopy),
  });
}

export default installWindowsSsh;
