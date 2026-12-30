import { createHash, randomUUID } from "node:crypto";
import {
    chmodSync,
    closeSync,
    constants,
    existsSync,
    fstatSync,
    fsyncSync,
    linkSync,
    lstatSync,
    mkdirSync,
    openSync,
    readFileSync,
    readdirSync,
    realpathSync,
    unlinkSync,
    writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { parentPort, Worker, workerData } from "node:worker_threads";
import { canonicalToolName, toolNamesMatch } from "./qwen-tool-names.mjs";
import { piBackendFor } from "./pi-backends.mjs";
import {
    TOOL_COPY_WINDOWS_FILE,
    TOOL_RUN_WINDOWS_COMMAND,
    WINDOWS_SSH_REDIRECT_REASON,
    isWindowsSshShellCommand,
} from "./qwen-windows-ssh-policy.mjs";

const MAX_CONTEXT_BYTES_ENV = "QWEN_PI_TOOL_RESULT_MAX_BYTES";
const OUTPUT_DIR_ENV = "QWEN_PI_TOOL_RESULT_DIR";
const FIXED_SLOT_RESUME_ENV = "QWEN_PI_FIXED_SLOT_RESUME";
export const LIVE_ARCHIVE_SCHEMA = "qwen-pi-live-tool-result-v1";
const REHYDRATE_TOOL_NAME = canonicalToolName("qwen_rehydrate_tool_turn");
// The launcher moves this directory once the last pre-migration Pi exits.
function defaultOutputDirectory() {
    const state = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
    const old = join(state, "qwen-r9700/pi-tool-results");
    return existsSync(old) ? old : join(state, "pi-client/pi-tool-results");
}
const ERROR_PATTERN =
    /\b(error|errors|warning|warnings|warn|failed|failure|fatal|exception|traceback|panic|segmentation fault|denied|timeout|timed out)\b/i;
const MULTILINE_ERROR_START_PATTERN =
    /\b(?:traceback \(most recent call last\):?|exception in thread\b|fatal python error\b|panic:|stack trace:)/i;
const TEST_PATTERN =
    /\b(pytest|unittest|passed|failed|failure|skipped|xfailed|xpassed|ruff|shellcheck|shfmt|cargo test|ctest)\b/i;
const COMPILER_PATTERN =
    /(?:^|\s)(?:[^\s:]+:\d+(?::\d+)?:\s*)?(?:fatal\s+)?(?:error|warning|note):|undefined reference|linker command failed/i;
const BENCHMARK_PATTERN =
    /\b(?:\d+(?:\.\d+)?\s*(?:ms|s|us|µs|ns|t\/s|tok(?:en)?s?\/s|MB\/s|GB\/s)|latency|throughput|elapsed|median|p\d{2}|speedup)\b/i;
const DIFF_PATTERN = /^(?:diff --git|index [0-9a-f]+\.\.[0-9a-f]+|@@ |--- |\+\+\+ |[+-](?![+-]))/;
const JSON_PATTERN = /^\s*(?:[{}\[\]]|"[^"\n]+"\s*:)/;
const SIGNAL_PATTERNS = {
    benchmarks: BENCHMARK_PATTERN,
    compiler: COMPILER_PATTERN,
    diffs: DIFF_PATTERN,
    json: JSON_PATTERN,
    tables: null,
    tests: TEST_PATTERN,
};
const MAX_LINE_CHARACTERS = 180;
const MAX_SIGNAL_SCAN_CHARACTERS = 16 * 1024;
const BACKGROUND_ARCHIVE_BYTES = 256 * 1024;
const GUIDANCE_MARKER = "Qwen bounded tool-output discipline:";
const BATCH_GUIDANCE = "qwen-independent-tool-batching-v1";

// Keep ordinary, decision-relevant tool results inline. The former 1.5 KiB
// budget archived small source excerpts and immediately forced extra model
// turns to retrieve them again. Results beyond this budget are still published
// to the authenticated content-addressed archive before the bounded view is
// returned to the model, so condensation never discards evidence.
export const DEFAULT_MAX_CONTEXT_BYTES = 8 * 1024;
export const TOOL_OUTPUT_GUIDANCE = `${GUIDANCE_MARKER}
- Bound read-only inspection output at its source. Prefer search_file_contents with a narrow path, literal: true for exact text, context: 0 and limit: 50. Use find_files for filename discovery, jq projections or selected keys, focused line ranges, and focused tests.
- For advanced shell searches use rg -l -F when only filenames are needed, repeated -g flags to exclude irrelevant directories before scanning, and an explicit timeout. Piping recursive grep through grep -v and head bounds displayed results but does not prune traversal. Include relevant ignored build files explicitly when the task requires them.
- Do not dump whole files, recursive trees, unbounded searches, complete logs, or full test suites when a targeted query answers the question.
- For read-only queries, obtain counts first and request bounded sections or matched diagnostic blocks.
- For mutating commands, remote commands, builds and tests, keep stderr and exit status visible. Avoid piping their output through strings, grep, head or tail, redirecting diagnostics to /dev/null, or masking failures with || true. Let the tool retain large logs, then inspect them with ${REHYDRATE_TOOL_NAME}.
- Use run_shell_command mode:background for a job you intend to monitor or cancel. Foreground exit status is the shell's status; shell jobs started with & may outlive it. For readiness, use a short, timeout-bounded status probe.
- Oversized tool results are retained as immutable SHA-256-addressed archives. Use ${REHYDRATE_TOOL_NAME} with a literal pattern or tight start_line/end_line range for exact follow-up evidence; a digest-only call returns only a small preview.`;

const UNBOUNDED_ROOT_FIND_PATTERN =
    /(?:^|[\n;&|()])\s*(?:command\s+)?(?:\/(?:usr\/)?bin\/)?find\s+(?:\/|'\/'|"\/")(?=\s|$)/;
const UNBOUNDED_ROOT_FIND_REASON =
    "Refusing an unbounded find / scan. Search a known bounded root such as the working directory or the relevant package/state directory, and narrow by name or pattern.";

export function isUnboundedRootFind(toolName, input) {
    if (!toolNamesMatch(toolName, "bash") || typeof input?.command !== "string") return false;
    const command = input.command.replace(
        /\\[^\n]|'[^']*'|"(?:\\[\s\S]|[^"\\])*"/g,
        value => ["/", "find", "/bin/find", "/usr/bin/find"].includes(value.slice(1, -1))
            ? value.slice(1, -1) : "@",
    );
    return UNBOUNDED_ROOT_FIND_PATTERN.test(command);
}

function monotonicNow() {
    return typeof globalThis.performance?.now === "function" ? globalThis.performance.now() : Date.now();
}

function sha256(data) {
    return createHash("sha256").update(data).digest("hex");
}

export function toolResultContextMaxBytes() {
    const parsed = Number(process.env[MAX_CONTEXT_BYTES_ENV] ?? DEFAULT_MAX_CONTEXT_BYTES);
    return Number.isSafeInteger(parsed) && parsed >= 1024 && parsed <= 16_384
        ? parsed
        : DEFAULT_MAX_CONTEXT_BYTES;
}

function outputDirectory(configured = defaultOutputDirectory()) {
    if (typeof configured !== "string" || !isAbsolute(configured)) {
        throw new Error(`${OUTPUT_DIR_ENV} must name an absolute archive root`);
    }
    return resolve(configured);
}

function ensureDirectory(path) {
    mkdirSync(path, { mode: 0o700, recursive: true });
    const stat = lstatSync(path);
    if (
        !stat.isDirectory() ||
        stat.isSymbolicLink() ||
        (typeof process.getuid === "function" && stat.uid !== process.getuid()) ||
        (stat.mode & 0o777) !== 0o700 ||
        realpathSync(path) !== path
    ) {
        throw new Error(`tool-result archive directory is not an owned mode-0700 directory: ${path}`);
    }
}

function isShellResult(name) {
    return toolNamesMatch(name, "bash") || toolNamesMatch(name, TOOL_RUN_WINDOWS_COMMAND);
}

function retainedShellText(event, inlineText) {
    const { fullOutputPath, truncation, qwenShellOutput: capture } = event.details ?? {};
    const path = capture ? capture.textPath : fullOutputPath;
    if (
        !isShellResult(event.toolName) ||
        (toolNamesMatch(event.toolName, TOOL_RUN_WINDOWS_COMMAND) && !capture) ||
        truncation?.truncated !== true ||
        typeof path !== "string" ||
        !isAbsolute(path) ||
        !Number.isSafeInteger(truncation.totalBytes) ||
        !Number.isSafeInteger(truncation.outputBytes) ||
        truncation.outputBytes < 0 ||
        (capture ? truncation.totalBytes < 0 : truncation.totalBytes <= truncation.outputBytes) ||
        typeof truncation.content !== "string" ||
        Buffer.byteLength(truncation.content, "utf8") !== truncation.outputBytes ||
        !inlineText.startsWith(truncation.content)
    ) {
        return inlineText;
    }
    let descriptor;
    try {
        if (capture) {
            // Only the sanitized sibling of this invocation's raw log can
            // become the searchable transcript. Never archive raw terminal bytes.
            const directory = dirname(path);
            if (capture.version !== 1 || capture.rawPath !== fullOutputPath ||
                fullOutputPath !== join(directory, "raw.log") || path !== join(directory, "transcript.txt") ||
                dirname(directory) !== resolve(tmpdir()) || !/^pi-shell-[A-Za-z0-9]{6}$/.test(basename(directory)) ||
                capture.textBytes !== truncation.totalBytes || !/^[a-f0-9]{64}$/.test(capture.sha256)) return inlineText;
            const raw = lstatSync(fullOutputPath);
            if (!raw.isFile() || raw.nlink !== 1 || raw.uid !== process.getuid() || (raw.mode & 0o077) !== 0) return inlineText;
            const parent = lstatSync(directory);
            if (!parent.isDirectory() || parent.uid !== process.getuid() || (parent.mode & 0o777) !== 0o700) return inlineText;
        }
        const before = lstatSync(path);
        if (
            !before.isFile() ||
            before.isSymbolicLink() ||
            (typeof process.getuid === "function" && before.uid !== process.getuid()) ||
            (before.mode & 0o002) !== 0 ||
            (capture && (before.size !== capture.textBytes || before.nlink !== 1 || (before.mode & 0o077) !== 0)) ||
            realpathSync(path) !== path
        ) {
            return inlineText;
        }
        descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
        const opened = fstatSync(descriptor);
        if (before.dev !== opened.dev || before.ino !== opened.ino) return inlineText;
        // Pi measures decoded UTF-8 bytes and the visible tail. Match both
        // before accepting another file as this tool's complete output.
        const data = readFileSync(descriptor);
        const text = capture ? data.toString("utf8") : new TextDecoder().decode(data);
        const after = fstatSync(descriptor);
        const current = lstatSync(path);
        if (
            before.dev !== current.dev ||
            before.ino !== current.ino ||
            before.size !== after.size ||
            before.mtimeMs !== after.mtimeMs ||
            before.ctimeMs !== after.ctimeMs ||
            Buffer.byteLength(text, "utf8") !== truncation.totalBytes ||
            (capture ? sha256(data) !== capture.sha256 :
                !(text.endsWith(truncation.content) || text.endsWith("\n") && text.slice(0, -1).endsWith(truncation.content)))
        ) {
            return inlineText;
        }
        return text;
    } catch {
        return inlineText;
    } finally {
        if (descriptor !== undefined) closeSync(descriptor);
    }
}

function fsyncDirectory(path) {
    const descriptor = openSync(path, "r");
    try {
        fsyncSync(descriptor);
    } finally {
        closeSync(descriptor);
    }
}

function authenticateArchive(path, digest, bytes) {
    const stat = lstatSync(path);
    if (
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        stat.nlink !== 1 ||
        (typeof process.getuid === "function" && stat.uid !== process.getuid()) ||
        (stat.mode & 0o777) !== 0o400 ||
        stat.size !== bytes
    ) {
        throw new Error(`tool-result archive protected identity differs: ${path}`);
    }
    const observed = sha256(readFileSync(path));
    if (observed !== digest) throw new Error(`tool-result archive SHA-256 mismatch: ${path}`);
}

function recoverInterruptedArchive(path, digest, bytes, prefixDirectory) {
    const before = lstatSync(path);
    if (
        !before.isFile() ||
        before.isSymbolicLink() ||
        before.nlink !== 2 ||
        (typeof process.getuid === "function" && before.uid !== process.getuid()) ||
        (before.mode & 0o777) !== 0o400 ||
        before.size !== bytes
    ) {
        throw new Error(`tool-result archive protected identity differs: ${path}`);
    }
    const data = readFileSync(path);
    const afterRead = lstatSync(path);
    if (afterRead.nlink === 1) {
        authenticateArchive(path, digest, bytes);
        return;
    }
    if (
        before.dev !== afterRead.dev ||
        before.ino !== afterRead.ino ||
        before.size !== afterRead.size ||
        afterRead.nlink !== 2 ||
        sha256(data) !== digest
    ) {
        throw new Error(`interrupted tool-result archive changed while it was authenticated: ${path}`);
    }

    const temporaryPattern = new RegExp(
        `^\\.${digest}\\.[1-9][0-9]*\\.[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\\.tmp$`,
    );
    const candidates = [];
    for (const entry of readdirSync(prefixDirectory, { withFileTypes: true })) {
        if (!entry.isFile() || !temporaryPattern.test(entry.name)) continue;
        const candidate = join(prefixDirectory, entry.name);
        const metadata = lstatSync(candidate);
        if (metadata.dev === before.dev && metadata.ino === before.ino) candidates.push(candidate);
    }
    if (candidates.length === 0) {
        // The original publisher may have removed its temporary link between
        // our directory scan and this check.
        authenticateArchive(path, digest, bytes);
        return;
    }
    if (candidates.length !== 1) {
        throw new Error(`interrupted tool-result archive has ambiguous temporary links: ${path}`);
    }
    try {
        unlinkSync(candidates[0]);
    } catch (error) {
        if (error?.code !== "ENOENT") throw error;
    }
    fsyncDirectory(prefixDirectory);
    authenticateArchive(path, digest, bytes);
}

function retainText(text, root) {
    const data = Buffer.from(text, "utf8");
    const digest = sha256(data);
    const algorithmDirectory = join(root, "sha256");
    const prefixDirectory = join(algorithmDirectory, digest.slice(0, 2));
    ensureDirectory(root);
    ensureDirectory(algorithmDirectory);
    ensureDirectory(prefixDirectory);
    const path = join(prefixDirectory, `${digest}.txt`);
    try {
        authenticateArchive(path, digest, data.length);
        return { bytes: data.length, path, sha256: digest };
    } catch (error) {
        if (error?.code !== "ENOENT") {
            recoverInterruptedArchive(path, digest, data.length, prefixDirectory);
            return { bytes: data.length, path, sha256: digest };
        }
    }

    const temporary = join(prefixDirectory, `.${digest}.${process.pid}.${randomUUID()}.tmp`);
    let created = false;
    try {
        const descriptor = openSync(temporary, "wx", 0o400);
        created = true;
        try {
            writeFileSync(descriptor, data);
            fsyncSync(descriptor);
        } finally {
            closeSync(descriptor);
        }
        try {
            linkSync(temporary, path);
        } catch (error) {
            if (error?.code !== "EEXIST") throw error;
        }
    } finally {
        if (created) {
            try {
                unlinkSync(temporary);
            } catch (error) {
                if (error?.code !== "ENOENT") throw error;
            }
            fsyncDirectory(prefixDirectory);
        }
    }
    chmodSync(path, 0o400);
    authenticateArchive(path, digest, data.length);
    return { bytes: data.length, path, sha256: digest };
}

function clampLine(line) {
    const source = String(line);
    const wasTrimmed = source.length > MAX_LINE_CHARACTERS;
    let end = MAX_LINE_CHARACTERS - 14;
    if (source.charCodeAt(end - 1) >= 0xd800 && source.charCodeAt(end - 1) <= 0xdbff) end -= 1;
    const clean = cleanLine(wasTrimmed ? source.slice(0, end) : source);
    return wasTrimmed ? `${clean}... [trimmed]` : clean;
}

function cleanLine(line) {
    return String(line).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
}

function textLines(text) {
    const lines = text.length === 0 ? [] : text.split("\n");
    if (text.endsWith("\n")) lines.pop();
    return lines;
}

function isTableLine(line, fieldSeparator) {
    const trimmed = line.trim();
    if (trimmed.startsWith("|") && trimmed.endsWith("|")) return true;

    fieldSeparator.lastIndex = 0;
    return fieldSeparator.test(trimmed) && fieldSeparator.test(trimmed);
}

function errorBlocks(lines) {
    const blocks = [];
    let index = 0;
    while (index < lines.length) {
        if (!ERROR_PATTERN.test(lines[index])) {
            index += 1;
            continue;
        }
        const multiline = MULTILINE_ERROR_START_PATTERN.test(lines[index]);
        let start = index;
        while (start > 0 && lines[start - 1].trim() !== "" && index - start < 2) start -= 1;
        let end = index;
        // Tracebacks are indivisible through the next paragraph boundary.  A
        // standalone warning/error keeps bounded surrounding context instead of
        // swallowing an entire newline-delimited command result with no blanks.
        while (
            end + 1 < lines.length &&
            lines[end + 1].trim() !== "" &&
            (multiline || end - index < 2)
        ) {
            end += 1;
        }
        if (blocks.length > 0 && start <= blocks.at(-1).end + 1) {
            blocks.at(-1).end = Math.max(blocks.at(-1).end, end);
        } else if (blocks.length < 8) {
            blocks.push({ start, end });
        } else {
            break;
        }
        index = end + 1;
    }
    return blocks.map(({ start, end }) => ({
        end: end + 1,
        lines: lines.slice(start, end + 1).map((line, offset) => ({
            line: start + offset + 1,
            // Error blocks are atomic evidence.  Keep every line byte-for-byte
            // apart from unsafe controls; fitErrorBlocks either includes the
            // complete block or emits only its authenticated archive locator.
            text: cleanLine(line),
        })),
        start: start + 1,
    }));
}

export function inspectText(text, bytes = Buffer.byteLength(text, "utf8")) {
    const lines = textLines(text);
    const signals = Object.fromEntries(Object.keys(SIGNAL_PATTERNS).map((name) => [name, []]));
    const collectors = Object.entries(SIGNAL_PATTERNS).map(([name, pattern]) => ({
        pattern,
        entries: signals[name],
    }));
    // Trimmed input has no leading or trailing separator. A whitespace run is
    // one separator even when it mixes spaces, tabs and Unicode whitespace.
    const fieldSeparator = /\s{2,}/g;
    const head = [];
    const tail = [];
    for (const [index, line] of lines.entries()) {
        let entry;
        const bounded = line.slice(0, MAX_SIGNAL_SCAN_CHARACTERS);
        for (const collector of collectors) {
            if (collector.entries.length >= 24) continue;
            if (collector.pattern ? collector.pattern.test(bounded) : isTableLine(bounded, fieldSeparator)) {
                entry ??= { line: index + 1, text: clampLine(line) };
                collector.entries.push(entry);
            }
        }
        if (index < 12 || index >= lines.length - 16) {
            entry ??= { line: index + 1, text: clampLine(line) };
            if (index < 12) head.push(entry);
            if (index >= lines.length - 16) tail.push(entry);
        }
    }
    return {
        bytes,
        errorBlocks: errorBlocks(lines),
        head,
        lines: lines.length,
        signals,
        tail,
    };
}

function statusFor(event, text) {
    if (!isShellResult(event.toolName)) return event.isError ? "error" : "success";
    const job = shellJobReceipt(event);
    if (job) return Number.isInteger(job.exit_code) ? String(job.exit_code) : job.status;
    if (!event.isError) return "0";
    const exit = event.details?.shellExit;
    if (exit?.outcome === "aborted") return "cancelled";
    if (exit?.outcome === "timeout") return exit.timeoutKind === "idle" ? "timed out without output" : "timed out";
    if (exit?.outcome === "signaled") return exit.signal ?? "signaled";
    if (exit?.outcome === "exited" && Number.isInteger(exit.code)) return String(exit.code);
    // Older SDKs only expose their error footer. Ordinary stdout cannot supply status.
    const footer = text.trimEnd().split("\n").at(-1);
    const exited = /^Command exited with code (-?\d+)$/.exec(footer);
    if (exited) return exited[1];
    if (footer === "Command aborted") return "cancelled";
    if (/^Command timed out after \d+(?:\.\d+)? seconds$/.test(footer)) return "timed out";
    return "error";
}

export function shellJobReceipt(event) {
    if (!isShellResult(event.toolName)) return;
    const job = event.details;
    if (!/^(?:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|pi-[a-f0-9]{12})$/i.test(job?.job_id ?? "") ||
        !["starting", "running", "cancelling", "completed", "failed", "cancelled", "timeout", "idle_timeout",
            "signaled", "lost", "existing", "unknown", "not_launched"].includes(job.status)) return;
    const result = {
        job_id: job.job_id,
        status: job.status,
        exit_code: Number.isSafeInteger(job.exit_code) ? job.exit_code : null,
    };
    for (const key of ["stdout_bytes", "stderr_bytes", "next_stdout_offset", "next_stderr_offset"]) {
        if (Number.isSafeInteger(job[key]) && job[key] >= 0) result[key] = job[key];
    }
    if (typeof job.has_more === "boolean") result.has_more = job.has_more;
    return result;
}

function unavailableSummary(event, text, maxBytes) {
    const job = shellJobReceipt(event);
    const header = [
        job && JSON.stringify(job),
        `[${String(event.toolName).slice(0, 64)} output clipped because its archive could not be saved]`,
        `Exit status: ${statusFor(event, text)}`,
    ].filter(Boolean).join("\n") + "\n\n";
    const body = Buffer.from(text);
    const remaining = maxBytes - Buffer.byteLength(header);
    let start = Math.max(0, body.length - Math.max(0, remaining));
    while (start < body.length && (body[start] & 0xc0) === 0x80) start++;
    return header + body.subarray(start).toString("utf8");
}

function encodedBytes(value) {
    return Buffer.byteLength(value, "utf8");
}

function fitEntries(title, entries, budget, fromEnd = false) {
    if (budget < encodedBytes(`${title}:\n(none)`)) return "";
    const chosen = [];
    const candidates = fromEnd ? [...entries].reverse() : entries;
    for (const entry of candidates) {
        const candidate = fromEnd ? [entry, ...chosen] : [...chosen, entry];
        const rendered = `${title}:\n${candidate.map((item) => `${item.line}: ${item.text}`).join("\n")}`;
        if (encodedBytes(rendered) > budget) {
            if (fromEnd && chosen.length === 0) {
                const prefix = `${title}:\n${entry.line}: [trimmed; exact line in archive] `;
                const available = budget - encodedBytes(prefix);
                if (available > 0) {
                    const data = Buffer.from(entry.text, "utf8");
                    let start = Math.max(0, data.length - available);
                    while (start < data.length && (data[start] & 0xc0) === 0x80) start += 1;
                    return `${prefix}${data.subarray(start).toString("utf8")}`;
                }
            }
            break;
        }
        chosen.splice(0, chosen.length, ...candidate);
    }
    return chosen.length === 0 ? `${title}:\n(none)` : `${title}:\n${chosen.map((entry) => `${entry.line}: ${entry.text}`).join("\n")}`;
}

function fitErrorBlocks(blocks, budget) {
    const title = "Complete error/traceback blocks";
    if (blocks.length === 0 || budget <= 0) return "";
    const renderedBlocks = [];
    for (const block of blocks) {
        const rendered = block.lines.map((entry) => `${entry.line}: ${entry.text}`).join("\n");
        const candidate = `${title}:\n${[...renderedBlocks, rendered].join("\n---\n")}`;
        if (encodedBytes(candidate) > budget) {
            if (renderedBlocks.length === 0) {
                const locator = `${title}:\n(lines ${block.start}-${block.end} retained whole in authenticated archive)`;
                return encodedBytes(locator) <= budget ? locator : "";
            }
            break;
        }
        renderedBlocks.push(rendered);
    }
    return `${title}:\n${renderedBlocks.join("\n---\n")}`;
}

function prioritizedSignals(signals, blocks) {
    const result = [];
    const seen = new Set();
    for (const [label, entries] of Object.entries(signals)) {
        for (const entry of entries) {
            if (blocks.some((block) => entry.line >= block.start && entry.line <= block.end)) continue;
            const key = `${entry.line}:${entry.text}`;
            if (seen.has(key)) continue;
            seen.add(key);
            result.push({ ...entry, text: `[${label}] ${entry.text}` });
        }
    }
    return result.sort((left, right) => left.line - right.line);
}

export function buildCondensedSummary(
    { archive, durationMs, inspection, status, toolName, job },
    maxBytes,
) {
    const duration = Number.isFinite(durationMs) ? `${(durationMs / 1000).toFixed(2)} s` : "unavailable";
    const metadata = [
        ...(job ? [JSON.stringify(job)] : []),
        `[${toolName} output condensed for model context]`,
        `Exit status: ${status} · ${inspection.lines} lines / ${inspection.bytes} bytes · ${duration}`,
        `For omitted lines use ${REHYDRATE_TOOL_NAME}(sha256="${archive.sha256}").`,
    ].join("\n");
    const separatorBytes = encodedBytes("\n\n") * 4;
    const remaining = maxBytes - encodedBytes(metadata) - separatorBytes;
    if (remaining < 220) {
        throw new Error(`configured condensation budget is too small for authenticated metadata and tail: ${maxBytes}`);
    }

    // Budgets are explicit and sum exactly to the available bytes.  Tail owns a
    // hard floor large enough for the final, clamped line; every other section
    // divides only what remains and therefore cannot crowd the tail out.
    const tailBudget = Math.max(220, Math.floor(remaining * 0.24));
    const nonTailBudget = remaining - tailBudget;
    const errorBudget = Math.floor(nonTailBudget * 0.5);
    const signalBudget = Math.floor(nonTailBudget * 0.3);
    const headBudget = nonTailBudget - errorBudget - signalBudget;
    const sections = [
        fitErrorBlocks(inspection.errorBlocks, errorBudget),
        fitEntries(
            "Tool-aware signals",
            prioritizedSignals(inspection.signals, inspection.errorBlocks),
            signalBudget,
        ),
        fitEntries("Head", inspection.head, headBudget),
        fitEntries("Tail (guaranteed)", inspection.tail, tailBudget, true),
    ].filter(Boolean);
    const summary = [metadata, ...sections].join("\n\n");
    if (encodedBytes(summary) > maxBytes) {
        throw new Error(`sectional condensation exceeded its exact byte budget: ${encodedBytes(summary)} > ${maxBytes}`);
    }
    if (!summary.includes("Tail (guaranteed):\n") || inspection.tail.length > 0 && !summary.includes(`${inspection.tail.at(-1).line}:`)) {
        throw new Error("sectional condensation failed to preserve the final output line");
    }
    return summary;
}

function textContent(content) {
    if (!Array.isArray(content) || content.some((block) => block?.type !== "text")) return undefined;
    return content.map((block) => String(block.text ?? "")).join("\n");
}

function condenseResult({ event, contentText, startedAt, maxBytes, archiveRoot }) {
    const readStartedAt = monotonicNow();
    const exactText = retainedShellText(event, contentText);
    const bytes = Buffer.byteLength(exactText, "utf8");
    if (bytes <= maxBytes && !(event.details?.qwenShellOutput && exactText !== contentText)) return undefined;
    const inspectStartedAt = monotonicNow();
    const inspection = inspectText(exactText, bytes);
    const archiveStartedAt = monotonicNow();
    const archive = retainText(exactText, outputDirectory(archiveRoot));
    const summaryStartedAt = monotonicNow();
    const summary = buildCondensedSummary({
        archive,
        durationMs: startedAt === undefined ? undefined : Math.max(0, summaryStartedAt - startedAt),
        inspection,
        status: statusFor(event, contentText),
        toolName: event.toolName,
        job: shellJobReceipt(event),
    }, maxBytes);
    return { archive, summary, timing: {
        readFullResultMs: inspectStartedAt - readStartedAt,
        inspectMs: archiveStartedAt - inspectStartedAt,
        writeArchiveMs: summaryStartedAt - archiveStartedAt,
        summaryMs: monotonicNow() - summaryStartedAt,
        archivedBytes: archive.bytes,
    } };
}

if (workerData?.qwenToolArchive === true && parentPort) {
    parentPort.on("message", ({ id, request }) => {
        try {
            parentPort.postMessage({ id, result: condenseResult(request) });
        } catch (error) {
            parentPort.postMessage({ id, error: String(error?.message ?? error) });
        }
    });
}

function archiveWorker() {
    let worker;
    let nextId = 0;
    let closing = false;
    const pending = new Map();
    const settleIdle = () => {
        if (!worker || pending.size) return;
        if (closing) {
            const current = worker;
            worker = undefined;
            void current.terminate();
        } else worker.unref();
    };
    const ensureWorker = () => {
        closing = false;
        if (!worker) {
            const modulePath = import.meta.url;
            const current = new Worker(modulePath.startsWith("file:") ? new URL(modulePath) : modulePath, {
                execArgv: [], workerData: { qwenToolArchive: true },
            });
            worker = current;
            const retire = (error) => {
                if (worker !== current) return;
                worker = undefined;
                for (const job of pending.values()) job.reject(error);
                pending.clear();
            };
            current.on("error", retire);
            current.on("exit", (code) => retire(new Error(`tool archive worker exited (${code})`)));
            current.on("message", ({ id, result, error }) => {
                const job = pending.get(id);
                if (!job || worker !== current) return;
                pending.delete(id);
                if (error === undefined) job.resolve(result);
                else job.reject(new Error(error));
                settleIdle();
            });
            current.unref();
        }
        return worker;
    };
    const run = (request) => new Promise((resolve, reject) => {
        const current = ensureWorker();
        const id = ++nextId;
        current.ref();
        pending.set(id, { resolve, reject });
        try {
            current.postMessage({ id, request });
        } catch (error) {
            pending.delete(id);
            settleIdle();
            reject(error);
        }
    });
    return {
        run,
        warm() {
            try { ensureWorker(); } catch { /* Retry construction if a result requires it. */ }
        },
        close() { closing = true; settleIdle(); },
    };
}

export function usesToolOutputGuidance(ctx) {
    return process.env[FIXED_SLOT_RESUME_ENV] !== "1" && Boolean(piBackendFor(ctx?.model)?.toolOutputGuidance);
}

export function toolOutputGuidedPrompt(systemPrompt, ctx) {
    if (!usesToolOutputGuidance(ctx) || systemPrompt.includes(GUIDANCE_MARKER)) return systemPrompt;
    return `${systemPrompt}\n\n${TOOL_OUTPUT_GUIDANCE}`;
}

export function batchGuidanceMessage(ctx) {
    if (!piBackendFor(ctx?.model)?.toolOutputGuidance || process.env[FIXED_SLOT_RESUME_ENV] === "1") return;
    const entries = ctx.sessionManager?.buildContextEntries?.();
    if (!entries || entries.some((entry) => entry.type === "custom_message" && entry.customType === BATCH_GUIDANCE)) return;
    // Appending alongside the next request preserves the existing system prefix.
    return {
        customType: BATCH_GUIDANCE, display: false,
        content: "Tool-use guidance for the user's task above: send independent read_file, search_file_contents, find_files, or list_directory calls together in one response. Wait for dependent results and preserve the required order of operations with side effects.",
    };
}

export default function qwenToolOutputCondense(pi) {
    const condenseInBackground = archiveWorker();
    const started = new Map();

    pi.on("before_agent_start", (event, ctx) => {
        const systemPrompt = toolOutputGuidedPrompt(event.systemPrompt, ctx);
        const message = batchGuidanceMessage(ctx);
        if (systemPrompt === event.systemPrompt && !message) return;
        return { ...(systemPrompt === event.systemPrompt ? {} : { systemPrompt }), ...(message ? { message } : {}) };
    });

    pi.on("tool_execution_start", (event) => {
        started.set(event.toolCallId, monotonicNow());
    });

    pi.on("tool_execution_update", (event) => {
        if (isShellResult(event.toolName) &&
            event.partialResult?.details?.truncation?.totalBytes >= BACKGROUND_ARCHIVE_BYTES) {
            condenseInBackground.warm();
        }
    });

    pi.on("tool_call", (event) => {
        if (isUnboundedRootFind(event.toolName, event.input)) {
            return { block: true, reason: UNBOUNDED_ROOT_FIND_REASON };
        }
        if (isWindowsSshShellCommand(event.toolName, event.input)) {
            const active = typeof pi.getActiveTools === "function" ? pi.getActiveTools() : null;
            if (!active || active.some((name) => toolNamesMatch(name, TOOL_RUN_WINDOWS_COMMAND) || name === TOOL_COPY_WINDOWS_FILE)) {
                return { block: true, reason: WINDOWS_SSH_REDIRECT_REASON };
            }
        }
        return undefined;
    });

    pi.on("tool_result", async (event) => {
        const startedAt = started.get(event.toolCallId);
        started.delete(event.toolCallId);
        // Rehydration has already authenticated and bounded the authoritative
        // archive. Re-condensing its output creates a second digest, obscures
        // the original archive identity, and can send the model into a
        // recursive rehydrate/condense loop.
        if (toolNamesMatch(event.toolName, REHYDRATE_TOOL_NAME)) return undefined;
        const contentText = textContent(event.content);
        if (contentText === undefined) return undefined;

        const maxBytes = toolResultContextMaxBytes();
        try {
            const { fullOutputPath, truncation, shellExit, qwenShellOutput } = event.details ?? {};
            const request = {
                event: { toolName: event.toolName, isError: event.isError,
                    details: { fullOutputPath, truncation, shellExit, qwenShellOutput, ...shellJobReceipt(event) } },
                contentText, startedAt, maxBytes, archiveRoot: process.env[OUTPUT_DIR_ENV],
            };
            const large = Buffer.byteLength(contentText, "utf8") >= BACKGROUND_ARCHIVE_BYTES ||
                (isShellResult(event.toolName) && truncation?.truncated === true &&
                    truncation.totalBytes >= BACKGROUND_ARCHIVE_BYTES);
            const result = large ? await condenseInBackground.run(request) : condenseResult(request);
            if (!result) return undefined;
            const { archive, summary, timing } = result;
            const details = {
                ...(event.details ?? {}),
                fullOutputPath: archive.path,
                qwenToolResultArchive: {
                    bytes: archive.bytes,
                    path: archive.path,
                    schema: LIVE_ARCHIVE_SCHEMA,
                    semanticSummary: null,
                    sha256: archive.sha256,
                },
            };
            Object.defineProperty(details, Symbol.for("qwen-r9700:tool-cycle-archive:v1"), {
                value: Object.freeze(timing),
            });
            return { content: [{ type: "text", text: summary }], details };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            process.stderr.write(`pi-remote-qwen: tool-result archive unavailable: ${message}\n`);
            if (Buffer.byteLength(contentText, "utf8") > maxBytes) {
                return { content: [{ type: "text", text: unavailableSummary(event, contentText, maxBytes) }],
                    details: { ...event.details, qwenToolResultArchiveUnavailable: true } };
            }
            return undefined;
        }
    });

    pi.on("agent_settled", () => started.clear());
    pi.on("session_shutdown", () => {
        started.clear();
        condenseInBackground.close();
    });
}
