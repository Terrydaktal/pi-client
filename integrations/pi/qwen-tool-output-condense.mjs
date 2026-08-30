import { randomUUID } from "node:crypto";
import { createReadStream, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const TARGET_PROVIDER = "qwen-r9700";
const MAX_CONTEXT_BYTES_ENV = "QWEN_PI_TOOL_RESULT_MAX_BYTES";
const OUTPUT_DIR_ENV = "QWEN_PI_TOOL_RESULT_DIR";
const FIXED_SLOT_RESUME_ENV = "QWEN_PI_FIXED_SLOT_RESUME";
const DEFAULT_OUTPUT_DIR = join(
	process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"),
	"qwen-r9700",
	"pi-tool-results",
);
const ERROR_PATTERN =
	/\b(error|errors|warning|warnings|warn|failed|failure|fatal|exception|traceback|panic|segmentation fault|denied|timeout|timed out)\b/i;
const MAX_HEAD_LINES = 4;
const MAX_TAIL_LINES = 6;
const MAX_MATCH_LINES = 8;
const MAX_LINE_CHARACTERS = 120;
const GUIDANCE_MARKER = "Qwen bounded tool-output discipline:";

export const DEFAULT_MAX_CONTEXT_BYTES = 3600;
export const TOOL_OUTPUT_GUIDANCE = `${GUIDANCE_MARKER}
- Keep command output small at its source. Prefer rg with a narrow pattern and path, jq projections or selected keys, sed -n with a focused line range, and focused tests.
- Do not dump whole files, recursive trees, unbounded searches, complete logs, or full test suites when a targeted query answers the question.
- For potentially large commands, obtain counts first and request bounded head/tail or matched error lines. Use a saved full-output path only for focused follow-up reads.
- Tool results over the context budget are condensed automatically. Treat their retained full-output path as the authoritative result.`;

function monotonicNow() {
	return typeof globalThis.performance?.now === "function" ? globalThis.performance.now() : Date.now();
}

function configuredMaxBytes() {
	const parsed = Number(process.env[MAX_CONTEXT_BYTES_ENV] ?? DEFAULT_MAX_CONTEXT_BYTES);
	return Number.isSafeInteger(parsed) && parsed >= 1024 && parsed <= 16_384
		? parsed
		: DEFAULT_MAX_CONTEXT_BYTES;
}

function outputDirectory() {
	const configured = process.env[OUTPUT_DIR_ENV];
	return typeof configured === "string" && configured.startsWith("/") ? configured : DEFAULT_OUTPUT_DIR;
}

function isOwnedRegularFile(path) {
	if (typeof path !== "string" || !path.startsWith("/")) return false;
	try {
		const stat = lstatSync(path);
		return stat.isFile() && (typeof process.getuid !== "function" || stat.uid === process.getuid());
	} catch {
		return false;
	}
}

function ensureOutputDirectory() {
	const directory = outputDirectory();
	mkdirSync(directory, { mode: 0o700, recursive: true });
	const stat = lstatSync(directory);
	if (!stat.isDirectory() || (typeof process.getuid === "function" && stat.uid !== process.getuid())) {
		throw new Error(`tool-result output directory is not an owned directory: ${directory}`);
	}
	return directory;
}

function retainText(text, toolName, toolCallId) {
	const safeTool = String(toolName ?? "tool").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 40) || "tool";
	const safeCall = String(toolCallId ?? "call").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64) || "call";
	const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
	const path = join(ensureOutputDirectory(), `${timestamp}-${safeTool}-${safeCall}-${randomUUID()}.log`);
	writeFileSync(path, text, { encoding: "utf8", flag: "wx", mode: 0o600 });
	return path;
}

function clampLine(line) {
	const clean = String(line).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
	return clean.length <= MAX_LINE_CHARACTERS
		? clean
		: `${clean.slice(0, MAX_LINE_CHARACTERS - 14)}... [trimmed]`;
}

function addTail(tail, entry) {
	tail.push(entry);
	if (tail.length > MAX_TAIL_LINES) tail.shift();
}

export function inspectText(text) {
	const lines = text.length === 0 ? [] : text.split("\n");
	if (text.endsWith("\n")) lines.pop();
	const head = [];
	const tail = [];
	const matches = [];
	for (let index = 0; index < lines.length; index += 1) {
		const entry = { line: index + 1, text: clampLine(lines[index]) };
		if (head.length < MAX_HEAD_LINES) head.push(entry);
		addTail(tail, entry);
		if (matches.length < MAX_MATCH_LINES && ERROR_PATTERN.test(lines[index])) matches.push(entry);
	}
	return {
		bytes: Buffer.byteLength(text, "utf8"),
		head,
		lines: lines.length,
		matches,
		tail,
	};
}

async function inspectFile(path) {
	const stat = lstatSync(path);
	if (!stat.isFile()) throw new Error(`tool-result output is not a regular file: ${path}`);
	const head = [];
	const tail = [];
	const matches = [];
	let lines = 0;
	const input = createReadStream(path, { encoding: "utf8" });
	const reader = createInterface({ crlfDelay: Infinity, input });
	for await (const line of reader) {
		lines += 1;
		const entry = { line: lines, text: clampLine(line) };
		if (head.length < MAX_HEAD_LINES) head.push(entry);
		addTail(tail, entry);
		if (matches.length < MAX_MATCH_LINES && ERROR_PATTERN.test(line)) matches.push(entry);
	}
	return { bytes: stat.size, head, lines, matches, tail };
}

function formatBytes(bytes) {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function statusFor(event, text) {
	if (event.toolName !== "bash") return event.isError ? "error" : "success";
	const exited = text.match(/Command exited with code\s+(-?\d+)/i);
	if (exited) return exited[1];
	if (/Command (aborted|timed out)/i.test(text)) return "cancelled";
	return event.isError ? "error" : "0";
}

function formatEntries(entries) {
	return entries.length === 0 ? ["(none)"] : entries.map((entry) => `${entry.line}: ${entry.text}`);
}

function truncateUtf8(text, maxBytes) {
	const encoded = Buffer.from(text, "utf8");
	if (encoded.length <= maxBytes) return text;
	const suffix = "\n...[summary trimmed]";
	let end = Math.max(0, maxBytes - Buffer.byteLength(suffix, "utf8"));
	while (end > 0 && (encoded[end] & 0xc0) === 0x80) end -= 1;
	return `${encoded.subarray(0, end).toString("utf8").trimEnd()}${suffix}`;
}

export function buildCondensedSummary({ durationMs, fullOutputPath, inspection, status, toolName }, maxBytes) {
	const duration = Number.isFinite(durationMs) ? `${(durationMs / 1000).toFixed(2)} s` : "unavailable";
	const sections = [
		`[${toolName} output condensed for model context]`,
		`Exit status: ${status}`,
		`Duration: ${duration}`,
		`Original size: ${inspection.lines} lines / ${inspection.bytes} bytes (${formatBytes(inspection.bytes)})`,
		`Full output: ${fullOutputPath}`,
		"",
		"Matched errors/warnings:",
		...formatEntries(inspection.matches),
		"",
		"Head:",
		...formatEntries(inspection.head),
		"",
		"Tail:",
		...formatEntries(inspection.tail),
	];
	return truncateUtf8(sections.join("\n"), maxBytes);
}

function textContent(content) {
	if (!Array.isArray(content) || content.some((block) => block?.type !== "text")) return undefined;
	return content.map((block) => String(block.text ?? "")).join("\n");
}

export default function qwenToolOutputCondense(pi) {
	const started = new Map();

    pi.on("before_agent_start", (event, ctx) => {
        // An authenticated fixed-slot snapshot binds the complete rendered
        // prompt prefix.  Adding guidance at session startup would change that
        // prefix before the resume extension can validate it.  Condensation is
        // still safe because it affects only new tool results after the cached
        // boundary.
        if (
            process.env[FIXED_SLOT_RESUME_ENV] === "1" ||
            ctx?.model?.provider !== TARGET_PROVIDER ||
            event.systemPrompt.includes(GUIDANCE_MARKER)
        ) {
            return undefined;
        }
        return { systemPrompt: `${event.systemPrompt}\n\n${TOOL_OUTPUT_GUIDANCE}` };
    });

	pi.on("tool_execution_start", (event) => {
		started.set(event.toolCallId, monotonicNow());
	});

	pi.on("tool_result", async (event) => {
		const startedAt = started.get(event.toolCallId);
		started.delete(event.toolCallId);
		const contentText = textContent(event.content);
		if (contentText === undefined) return undefined;

		try {
			const maxBytes = configuredMaxBytes();
			const existingPath = event.details?.fullOutputPath;
			let fullOutputPath;
			let inspection;
			if (isOwnedRegularFile(existingPath)) {
				inspection = await inspectFile(existingPath);
				fullOutputPath = existingPath;
			} else {
				inspection = inspectText(contentText);
			}
			if (inspection.bytes <= maxBytes) return undefined;
			fullOutputPath ??= retainText(contentText, event.toolName, event.toolCallId);
			const summary = buildCondensedSummary(
				{
					durationMs: startedAt === undefined ? undefined : Math.max(0, monotonicNow() - startedAt),
					fullOutputPath,
					inspection,
					status: statusFor(event, contentText),
					toolName: event.toolName,
				},
				maxBytes,
			);
			const details =
				event.toolName === "bash"
					? { ...(event.details ?? {}), fullOutputPath }
					: event.details;
			return { content: [{ type: "text", text: summary }], details };
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			process.stderr.write(`pi-remote-qwen: tool-result condensation failed open: ${message}\n`);
			return undefined;
		}
	});

	pi.on("agent_settled", () => started.clear());
	pi.on("session_shutdown", () => started.clear());
}
