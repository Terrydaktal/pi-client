import { spawn, spawnSync } from "node:child_process";
import { basename } from "node:path";
import { piBackendFor } from "./pi-backends.mjs";

function usesBash(shellPath) {
    return !shellPath || /^bash(?:\.exe)?$/.test(basename(shellPath));
}

const bashSyntaxArgs = ["--noprofile", "--norc", "-n"];
const bashSyntaxEnvironment = { LANG: "C", LC_ALL: "C", PATH: "/usr/bin:/bin" };

function syntaxProblem(status, stderr) {
    if (status !== 0) return "bash command has incomplete or invalid shell syntax";
    if (stderr.trim()) return "bash command produced a syntax warning, such as an unfinished heredoc";
}

export function validateBashSyntax(command, executable = "/bin/bash") {
    if (typeof command !== "string") return "bash command was not a string";
    if (command.includes("\0")) return "bash command contained a NUL byte";
    const result = spawnSync(executable, bashSyntaxArgs, {
        input: command,
        encoding: "utf8",
        env: bashSyntaxEnvironment,
        timeout: 2000,
        maxBuffer: 64 * 1024,
        stdio: ["pipe", "ignore", "pipe"],
    });
    if (result.error !== undefined) {
        return result.error.code === "ETIMEDOUT"
            ? "bash syntax validation timed out"
            : "bash syntax validation could not run";
    }
    return syntaxProblem(result.status, result.stderr ?? "");
}

export async function shellSyntaxError(command, executable, signal) {
    if (!usesBash(executable)) return;
    signal?.throwIfAborted();
    if (command.includes("\0")) return "bash command contained a NUL byte";
    const deadline = AbortSignal.timeout(2000);
    const linked = signal ? AbortSignal.any([signal, deadline]) : deadline;
    return new Promise((resolve, reject) => {
        const child = spawn(executable || "/bin/bash", bashSyntaxArgs, {
            env: bashSyntaxEnvironment, signal: linked,
            stdio: ["pipe", "ignore", "pipe"],
        });
        // Bash can close its input as soon as it detects invalid syntax.
        child.stdin.on("error", () => {});
        child.stdin.end(command);
        let stderr = "", failed = false;
        child.stderr.setEncoding("utf8").on("data", chunk => {
            if (stderr.length < 8192) stderr += chunk.slice(0, 8192 - stderr.length);
        });
        child.on("error", () => { failed = true; });
        child.on("close", code => {
            if (signal?.aborted) reject(signal.reason);
            else if (deadline.aborted) resolve("bash syntax validation timed out");
            else if (failed) resolve("bash syntax validation could not run");
            else resolve(syntaxProblem(code, stderr));
        });
    });
}

export function managedShellSyntaxError(command, model, shellPath) {
    if (usesBash(shellPath) && piBackendFor(model)?.managedBackend) {
        return validateBashSyntax(command, shellPath || "/bin/bash");
    }
}

// Recognize ordinary command lines conservatively. Bash still parses and runs
// the exact input. Nested shell programs, heredocs and traps own their status.
function commandShape(command) {
    // Heredoc bodies can contain arbitrary non-shell text, including unmatched
    // quotes. Only examine the trailing physical command in such scripts.
    if (command.includes("<<")) command = command.trimEnd().split("\n").at(-1);
    return maskShellWords(command);
}

function maskShellWords(command) {
    return command.replace(
        /\\\n|\\[\s\S]|'[^']*'|"(?:\\[\s\S]|[^"\\])*"|(^|[;&|\s])#[^\n]*/g,
        (part, beforeComment) => {
            if (beforeComment !== undefined) return beforeComment;
            if (part === "\\\n") return "";
            // Keep simple quoted command names and durations recognizable.
            if (/^(['"])[\w./-]+\1$/.test(part)) return part.slice(1, -1);
            return "@";
        },
    );
}

const sleepUnitSeconds = { s: 1, m: 60, h: 3600, d: 86400 };
const longSleep = /(?:^|[;\n]|&&|\|\|)\s*(?:(?:do|then|if|while|until)\s+)?(?:command\s+)?(?:\/(?:usr\/)?bin\/)?sleep\s+(\d+(?:\.\d+)?)([smhd]?)\s*(?=$|[;\n]|&&|\|\|)/g;
const sleepWarning = "Pi: This foreground sleep holds the shell tool open. For readiness checks, use a short, timeout-bounded status probe.\n";

function withPipelineStatus(command, shape) {
    if (/\b(?:pipefail|PIPESTATUS|trap)\b/.test(shape)) return command;
    // The heredoc fast path discards preceding lines. Respect an explicit
    // trap or pipefail setting on those lines, including configured prefixes.
    if (command.includes("<<") && /^\s*(?:trap\s|set\s+[^\n]*\bpipefail\b)/m.test(command)) return command;
    const tail = shape.trimEnd().replace(/;$/, "").replace(/\|[ \t]*\n\s*/g, "|")
        .split(/;|\n|&&/).at(-1).trim();
    if (/\|\||<<|[`!]|(?<![|>])&/.test(tail)) return command;
    const stages = tail.split(/\|&?/);
    if (stages.length < 2 || stages.some((stage) => !stage.trim())) return command;
    const lastHead = stages.findLastIndex((stage) => /^\s*(?:command\s+)?(?:\/(?:usr\/)?bin\/)?head(?:\s|$)/.test(stage));

    // Capture both values in one expansion; any intervening command replaces
    // PIPESTATUS. No global pipefail/errexit option or trap changes user logic.
    // The vector-length check leaves short-circuited lists and compound commands
    // to Bash. Keep SIGPIPE only when a later head did not close the pipe early.
    return command + `\n(
        set -- "$?" "\${PIPESTATUS[@]}"
        (( $1 == 0 && $# == ${stages.length + 1} )) || exit "$1"
        shift
        pi_stage=0 pi_failure=0
        for pi_status do
            pi_stage=$((pi_stage + 1))
            if (( pi_status && !(pi_status == 141 && pi_stage <= ${lastHead}) )); then
                builtin printf 'Pipeline stage %d exited with code %d\\n' "$pi_stage" "$pi_status" >&2
                pi_failure=$pi_status
            fi
        done
        exit "$pi_failure"
    )`;
}

const checkedFinalPipeline = Symbol.for("coherence.pi.checked-final-pipeline");

export function withShellPolicy(context, shellPath) {
    if (!usesBash(shellPath)) return context;
    const shape = commandShape(context.command);
    let command = withPipelineStatus(context.command, shape);
    const checked = command !== context.command;
    for (const [, value, unit] of shape.matchAll(longSleep)) {
        if (Number(value) * sleepUnitSeconds[unit || "s"] >= 30) {
            command = `builtin printf '%s' '${sleepWarning}' >&2\n${command}`;
            break;
        }
    }
    return command === context.command ? context : { ...context, command, [checkedFinalPipeline]: checked };
}

// Discard literal heredoc data before checking for shell operators. Stop at
// unfamiliar delimiters: data from a document cannot establish a pipeline.
function shapeWithoutDocuments(command) {
    if (!command.includes("<<")) return maskShellWords(command);
    const body = [], documents = [];
    for (const line of command.split("\n")) {
        if (documents.length) {
            const { delimiter, stripTabs } = documents[0];
            if ((stripTabs ? line.replace(/^\t+/, "") : line) === delimiter) documents.shift();
            continue;
        }
        body.push(line);
        for (const match of maskShellWords(line).matchAll(/(?<!<)<<(?!<)(-?)[ \t]*([\w./-]+)?/g)) {
            if (!match[2]) return maskShellWords(body.join("\n"));
            documents.push({ delimiter: match[2], stripTabs: match[1] === "-" });
        }
    }
    return maskShellWords(body.join("\n"));
}

export function emptyPipelineDiagnostic(command, context, shellPath) {
    if (typeof command !== "string" || !command.includes("|") || !usesBash(shellPath)) return;
    // The prepared context includes SDK prefixes and the search wrappers.
    // Only the user's input can establish that a pipeline merits this note.
    const shape = shapeWithoutDocuments(command)
        .replace(/\(\([^()]*\)\)|\[\[[^\]]*\]\]/g, "@")
        .replace(/(\bin|;;)\s*[\w./*?-]+(?:\s*\|\s*[\w./*?-]+)+\s*\)/g, "$1 @)")
        .trimEnd().replace(/;$/, "")
        .replace(/\|[ \t]*\n\s*/g, "|");
    const statements = shape.split(/\|\||&&|[;\n]/);
    if (context[checkedFinalPipeline]) statements.pop();
    if (statements.some((statement) => /(?<![>|])\|(?!\|)/.test(statement))) {
        return "(no output)\nShell exited 0. If output was expected, check the upstream stage statuses.";
    }
}
