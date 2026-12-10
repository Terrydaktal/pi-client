import { execFile } from "node:child_process";
import { fstatSync, statSync } from "node:fs";
import { stripTerminalSequences } from "./utils.ts";

export type RepaintArchivedRows = (
	width: number,
	before: readonly string[],
	after: readonly string[],
	startFromViewport: () => number | undefined,
) => Promise<boolean>;

export interface TmuxHistoryRepaint {
	readonly available: boolean;
	repaint: RepaintArchivedRows;
}

const command = "repaint-pane-history";
const maxBytes = 8 * 1024 * 1024;
const controls = /[\u0000-\u001f\u007f-\u009f]/u;
const sgr = /\x1b\[[\d;:]*m/g;
const rowMetadata = /\x1b\](?:8;[^\x07\x1b]*|133;[ABC])(?:\x07|\x1b\\)/g;

function encodeRows(before: readonly string[], after: readonly string[]): string | undefined {
	const pairs: string[] = [];
	let bytes = 0;
	for (let i = 0; i < before.length; i++) {
		const old = stripTerminalSequences(before[i]).replace(/ +$/, "");
		const next = after[i].replace(rowMetadata, "");
		if (controls.test(old) || controls.test(next.replace(sgr, ""))) return;
		bytes += Buffer.byteLength(old) + Buffer.byteLength(next) + 2;
		if (bytes > maxBytes) return;
		pairs.push(`${old}\n${next}\n`);
	}
	return pairs.join("");
}

/** Use the actual server and pane receiving stdout, including under nested tmux or a launcher. */
export function createTmuxHistoryRepaint(): TmuxHistoryRepaint | undefined {
	if (!process.stdout.isTTY) return;
	const server = /^(\/.+),([1-9]\d*),\d+$/.exec(process.env.TMUX ?? "");
	const pane = process.env.TMUX_PANE;
	if (!server || !pane || !/^%\d+$/.test(pane)) return;
	const [, socket, pid] = server;
	const tmux = (args: string[], input?: string) =>
		new Promise<string | undefined>((resolve) => {
			const child = execFile(
				"tmux",
				["-N", "-S", socket, ...args],
				{ timeout: 3000, maxBuffer: 4096 },
				(error, stdout) => {
					resolve(error ? undefined : stdout);
				},
			);
			// An old server or a closed pane can reject the request before reading stdin.
			child.stdin?.on("error", () => {});
			child.stdin?.end(input);
		});
	const probe = async () => {
		const response = await tmux([
			"display-message",
			"-p",
			"-t",
			pane,
			"#{pid}\t#{pane_id}\t#{pane_tty}",
			";",
			"list-commands",
			"-F",
			"#{command_list_name}",
			command,
		]);
		const [target, supported] = response?.trimEnd().split("\n") ?? [];
		const [serverPid, paneId, tty] = target?.split("\t") ?? [];
		if (supported !== command || serverPid !== pid || paneId !== pane || !tty?.startsWith("/dev/")) return false;
		try {
			const stdout = fstatSync(process.stdout.fd);
			const device = statSync(tty);
			return device.isCharacterDevice() && device.dev === stdout.dev && device.ino === stdout.ino;
		} catch {
			return false;
		}
	};
	let available = false;
	void probe().then((supported) => {
		available = supported;
	});
	const repaint: RepaintArchivedRows = async (width, before, after, startFromViewport) => {
		if (!before.length || !available) return false;
		const input = encodeRows(before, after);
		const start = startFromViewport();
		if (input === undefined || start === undefined || start >= 0) return false;
		// PTY output and the command arrive on separate sockets. tmux verifies the
		// original rows in a small window around this position before any mutation.
		const result = await tmux(
			[command, "-t", pane, "-w", String(width), "-S", String(start), "-d", "12", "-"],
			input,
		);
		const receipt = /^-\d+ (\d+)\s*$/.exec(result ?? "");
		return Number(receipt?.[1]) === before.length;
	};
	return {
		get available() {
			return available;
		},
		repaint,
	};
}
