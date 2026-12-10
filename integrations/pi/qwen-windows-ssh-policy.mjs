import { toolNamesMatch } from "./qwen-tool-names.mjs";

export const TOOL_RUN_WINDOWS_COMMAND = "run_remote_windows_command";
export const TOOL_COPY_WINDOWS_FILE = "copy_windows_file";

const WINDOWS_SSH_PREFIX = /(?:^|[\s;&|()])(?:\/(?:usr\/)?bin\/)?(?:timeout\s+\S+\s+)?(?:ssh|scp)\b/;
const WINDOWS_SSH_INDICATOR =
  /(?:powershell(?:\.exe)?|pwsh(?:\.exe)?|\bcmd(?:\.exe)?\s+\/[ck]\b|\bschtasks(?:\.exe)?\b|\b(?:ospp|slmgr)\.vbs\b|[A-Za-z]:\\|[A-Za-z]:\/(?:Program\s+Files|Windows|Users|KMS|Temp))/i;

export const WINDOWS_SSH_REDIRECT_REASON =
  `Use ${TOOL_RUN_WINDOWS_COMMAND} or ${TOOL_COPY_WINDOWS_FILE} for remote Windows hosts instead of run_shell_command. ` +
  "They handle PowerShell UTF-8 encoding, quoting, exit codes, timeouts, desktop sessions, and remote cleanup automatically.";

export function isWindowsSshShellCommand(toolName, input) {
  if (!toolNamesMatch(toolName, "bash")) return false;
  const command = input?.command;
  if (typeof command !== "string") return false;
  return WINDOWS_SSH_PREFIX.test(command) && WINDOWS_SSH_INDICATOR.test(command);
}
