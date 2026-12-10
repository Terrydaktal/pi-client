import {
  createReadToolDefinition, createBashToolDefinition, createEditToolDefinition,
  createWriteToolDefinition, createGrepToolDefinition, createFindToolDefinition,
  createLsToolDefinition, getAgentDir, getShellConfig, SettingsManager, DEFAULT_MAX_BYTES, truncateHead, truncateLine, formatSize, type ExtensionAPI, type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { Type } from "typebox";
import { builtinToolDescriptions } from "./pi-builtin-tool-descriptions.ts";
import { activateCanonicalTools, canonicalToolName, canonicalizeToolMessages } from "./qwen-tool-names.mjs";
import { taskPlanState, validatePlanShell } from "./qwen-task-plan.mjs";
import { withSearchWrappers } from "./qwen-shell-search-wrappers.mjs";
import { executeLinuxShell, executeReadOnlyShell } from "./qwen-shell-command.mjs";
import { createShellJobs, shellJobMaxReadBytes } from "./qwen-shell-jobs.mjs";
import { shellSyntaxError, withShellPolicy } from "./qwen-shell-policy.mjs";
import { DEFAULT_TIMEOUT_SECONDS, DEFAULT_IDLE_TIMEOUT_SECONDS, MAX_TIMEOUT_SECONDS } from "./qwen-shell-process.mjs";
import { withFilesOnlySearch } from "./qwen-files-only-search.mjs";
import { fileMutationOperations } from "./qwen-file-mutation.mjs";
import { listDirectory } from "./qwen-directory-listing.mjs";
import { findPaths, searchContents, searchExecutable } from "./qwen-dedicated-search.mjs";

const searchFormatting = { DEFAULT_MAX_BYTES, truncateHead, truncateLine, formatSize };
const globsSchema = Type.Optional(Type.Array(Type.String(), {
  description: "Ordered file globs, e.g. ['*.ts', '*.tsx', '!**/vendor/**', '!**/build/**']. Prefix ! to exclude. Applied after glob.",
}));

type ToolSettings = {
  autoResizeImages: boolean;
  commandPrefix?: string;
  shellPath?: string;
  defaultTools?: string[];
};
function toolSettings(ctx: ExtensionContext & { getQwenToolSettings?: () => ToolSettings | undefined }): ToolSettings {
  const current = ctx.getQwenToolSettings?.();
  if (current) return current;
  // Compatibility with SDKs that do not expose the running session's settings.
  const settings = SettingsManager.create(ctx.cwd, process.env.PI_CODING_AGENT_DIR, { projectTrusted: ctx.isProjectTrusted() });
  return { autoResizeImages: settings.getImageAutoResize(), commandPrefix: settings.getShellCommandPrefix(),
    shellPath: settings.getShellPath(), defaultTools: settings.getDefaultTools() };
}

const namedGuidance = (text: string) => text.replace(/\b(read|bash|edit|write|grep|find|ls)\b/g, canonicalToolName);
const filenameSearch = (definition, cwd: string) => {
  const managedRg = join(getAgentDir(), "bin", process.platform === "win32" ? "rg.exe" : "rg");
  return withFilesOnlySearch(definition, { cwd, rgPath: existsSync(managedRg) ? managedRg : "rg", globsSchema });
};
const searchGuidelines = [
  "Use search_file_contents for repository text searches. Start with a relevant path, literal: true for exact paths/symbols/errors, context: 0 and limit: 50; request context around the relevant matches afterward.",
  "Use find_files for filename discovery. Narrow the directory and glob before widening a search to a whole repository collection.",
  "For matching filenames only, use search_file_contents with files_only: true. Use globs for multiple filters, with ! before each exclusion. For searches that need --no-ignore, use run_shell_command with rg and an explicit timeout (20 seconds initially).",
  "Exclude irrelevant directories before scanning. A downstream grep -v filters results after the files were read; head bounds displayed output, not the cost of finding it. --include='*' excludes nothing. Search relevant build files explicitly when needed.",
];
const shellGuidelines = [
  "Use run_shell_command for builds, tests, version control and other shell operations. Prefer search_file_contents, find_files and list_directory for ordinary repository inspection.",
  "Shell grep and find use the qualified native Rust engines when built; unsupported searches retain GNU behavior. Prefer search_file_contents and find_files for repository inspection, or explicit rg/fd when GNU compatibility is unnecessary.",
  ...searchGuidelines.slice(2),
];
const shellDeadline = (description: string) => Type.Optional(Type.Number({ minimum: 0, maximum: MAX_TIMEOUT_SECONDS, description }));
function linuxShellDefinition(original) {
  return {
    ...original,
    description: "Run a local shell command for builds, tests, version control or other command-line work. Foreground mode waits and returns the output. For a longer command, set mode to background and keep the returned job_id. In a later call in the same chat and Pi process, pass job_id and job_action to check status, page output, wait or cancel. Omit command when acting on a job.",
    parameters: Type.Object({
      command: Type.Optional(original.parameters.properties.command),
      cwd: Type.Optional(Type.String({ minLength: 1, description: "Working directory, absolute or relative to the chat directory" })),
      timeout: shellDeadline(`Wall timeout in seconds (default ${DEFAULT_TIMEOUT_SECONDS}, 0 disables)`),
      idle_timeout: shellDeadline(`Seconds without stdout or stderr before timeout (default ${DEFAULT_IDLE_TIMEOUT_SECONDS}, 0 disables)`),
      mode: Type.Optional(Type.Union([Type.Literal("foreground"), Type.Literal("background")], { description: "Start a command and wait for output (foreground, default) or return a job ID immediately (background)." })),
      job_action: Type.Optional(Type.Union([Type.Literal("status"), Type.Literal("output"), Type.Literal("wait"), Type.Literal("cancel")], { description: "Operation on an existing background job. Supply job_id with every action." })),
      job_id: Type.Optional(Type.String({ format: "uuid", description: "ID returned when this chat started the background command." })),
      stdout_offset: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: "Use next_stdout_offset from the previous output page" })),
      stderr_offset: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: "Use next_stderr_offset from the previous output page" })),
      max_bytes: Type.Optional(Type.Integer({ minimum: 4, maximum: shellJobMaxReadBytes, description: "Maximum bytes per output stream (default 2048)" })),
      wait_timeout: Type.Optional(Type.Number({ minimum: 0, maximum: 60, description: "Wait deadline in seconds, 0 returns immediately" })),
    }, { additionalProperties: false }),
    renderCall(args, theme, context) {
      if (args?.job_action || args?.mode === "background") {
        const title = args.job_action
          ? `Linux job ${args.job_action}${typeof args.job_id === "string" ? ` ${args.job_id}` : ""}`
          : `Background shell${typeof args.command === "string" ? `\n$ ${args.command}` : ""}`;
        return original.renderCall({ command: title, timeout: args.timeout, cwd: args.cwd }, theme, context);
      }
      return original.renderCall(args, theme, context);
    },
  };
}

// Keep the SDK's renderers, session settings and shared file-mutation queue.
// The named Linux shell replaces execution after Pi prepares its spawn context.
export default function namedTools(pi: ExtensionAPI) {
  const shellJobs = createShellJobs();
  pi.on("session_shutdown", () => shellJobs.close());
  const factories = [createReadToolDefinition, createBashToolDefinition, createEditToolDefinition,
    createWriteToolDefinition, createGrepToolDefinition, createFindToolDefinition, createLsToolDefinition];
  for (const createDefinition of factories) {
    const native = createDefinition(process.cwd());
    const original = { ...native, description: builtinToolDescriptions[native.name as keyof typeof builtinToolDescriptions] };
    const linuxShell = original.name === "bash" && process.platform === "linux";
    const definition = linuxShell ? linuxShellDefinition(original) :
      original.name === "grep" ? filenameSearch(original, process.cwd()) : original;
    const guidelines = definition.name === "grep" ? searchGuidelines : definition.name === "bash" ? shellGuidelines : [];
    pi.registerTool({
      ...definition,
      // Keep shell commands and file mutations ordered with surrounding filesystem observations.
      executionMode: ["read", "find", "grep", "ls"].includes(definition.name) ? "parallel" : "sequential",
      name: canonicalToolName(definition.name),
      promptSnippet: definition.name === "bash" ? "Run builds, tests, version-control commands and other shell operations"
        : definition.name === "grep" ? "Find text inside local files and return matching lines or filenames"
        : definition.promptSnippet && namedGuidance(definition.promptSnippet),
      promptGuidelines: [...(definition.promptGuidelines?.map(namedGuidance) ?? []), ...guidelines],
      execute: async (id, params, signal, onUpdate, ctx) => {
        if (definition.name === "ls") return listDirectory(params, ctx.cwd, signal, searchFormatting);
        const find = definition.name === "find";
        const contentSearch = definition.name === "grep" && !params.files_only;
        const hasMultipleGlobs = contentSearch && params.globs?.length > 0;
        if (hasMultipleGlobs || (process.platform === "linux" && (find || contentSearch) &&
            (params.limit === undefined || Number.isSafeInteger(params.limit) && params.limit > 0) &&
            (params.context === undefined || Number.isSafeInteger(params.context)))) {
          const binary = searchExecutable(find ? "fd" : "rg", getAgentDir()) ?? (hasMultipleGlobs ? "rg" : undefined);
          if (binary) return (find ? findPaths : searchContents)(binary, params, ctx.cwd, signal, searchFormatting);
        }
        const planShell = definition.name === "bash" && taskPlanState(ctx, { filter: false }).mode === "plan"
          ? validatePlanShell(params) : undefined;
        if (planShell && !planShell.allowed) throw new Error(planShell.reason);
        if (linuxShell) {
          const owner = ctx.sessionManager?.getSessionId?.() ?? ctx.sessionManager;
          const { job_action, job_id, stdout_offset, stderr_offset, max_bytes, wait_timeout } = params;
          if (job_action) {
            if (!job_id || [params.command, params.cwd, params.mode, params.timeout, params.idle_timeout].some(value => value !== undefined)) {
              throw new Error("Shell job actions require job_id and do not take command, cwd, mode, timeout or idle_timeout");
            }
            if ((job_action !== "output" && [stdout_offset, stderr_offset, max_bytes].some(value => value !== undefined)) ||
                (job_action !== "wait" && wait_timeout !== undefined)) {
              throw new Error("Output offsets and max_bytes apply to output. wait_timeout applies to wait.");
            }
            return shellJobs.interact(params, owner, signal);
          }
          if ([job_id, stdout_offset, stderr_offset, max_bytes, wait_timeout].some(value => value !== undefined)) {
            throw new Error("Shell job fields require job_action");
          }
          if (typeof params.command !== "string" || !params.command.trim()) throw new Error("command is required to run a shell command");
          const directory = params.cwd === undefined ? ctx.cwd : resolve(ctx.cwd, params.cwd);
          if (planShell?.argv) return executeReadOnlyShell(planShell.argv, directory, params, signal, onUpdate);
          // The session applies /settings immediately and reloads external edits on /reload.
          const settings = toolSettings(ctx);
          const shell = getShellConfig(settings.shellPath).shell;
          const invalid = await shellSyntaxError(params.command, shell, signal);
          if (invalid) throw new Error(invalid);
          const tool = createBashToolDefinition(directory, {
            shellPath: shell, commandPrefix: settings.commandPrefix,
            spawnHook: (context) => withSearchWrappers(withShellPolicy({ ...context, cwd: directory }, shell), shell),
            executePrepared: async (context, abort, update) => params.mode === "background"
              ? shellJobs.start(context, shell, params, owner, abort)
              : executeLinuxShell(context, shell, params, abort, update),
          });
          return tool.execute(id, params, signal, onUpdate, ctx);
        }
        const settings = ["read", "bash"].includes(definition.name) ? toolSettings(ctx) : undefined;
        const options = definition.name === "read" ? { autoResizeImages: settings!.autoResizeImages }
          : definition.name === "bash" ? { commandPrefix: settings!.commandPrefix, shellPath: settings!.shellPath,
              spawnHook: (context) => withSearchWrappers(context, settings!.shellPath) }
          : process.platform === "linux" && ["edit", "write"].includes(definition.name)
            ? { operations: fileMutationOperations(signal) } : undefined;
        const native = createDefinition(ctx.cwd, options);
        const delegate = definition.name === "grep" ? filenameSearch(native, ctx.cwd) : native;
        return delegate.execute(id, params, signal, onUpdate, ctx);
      },
    });
  }
  pi.on("session_start", async (_event, ctx) => {
    // Respect explicit CLI tool disabling. Otherwise migrate old native defaults
    // that the launcher has removed from the registry before extension startup.
    const disabledDefaults = process.argv.some((arg) => ["--no-tools", "-nt", "--no-builtin-tools", "-nbt"].includes(arg));
    const defaults = disabledDefaults ? [] : toolSettings(ctx).defaultTools ?? ["read", "bash", "edit", "write"];
    activateCanonicalTools(pi, defaults);
  });
  pi.on("session_switch", async () => activateCanonicalTools(pi));
  pi.on("context", async (event) => {
    const messages = canonicalizeToolMessages(event.messages);
    return messages === event.messages ? undefined : { messages };
  });
}
