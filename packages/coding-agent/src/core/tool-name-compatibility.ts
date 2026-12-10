/** Resolve a retired tool name in settings and saved loadouts. */
export function canonicalToolSelection(name: string): string {
	return name.replace(/^([+-]?)run_windows_command$/, "$1run_remote_windows_command");
}
