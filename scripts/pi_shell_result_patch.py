"""Preserve typed shell completion and its captured output in Pi 0.84.2."""

# Named Linux tools can replace execution while retaining Pi's session environment,
# configured command prefix and search-wrapper spawn hook.
MANAGED_BASH = (
    (b"            const output = new OutputAccumulator({ tempFilePrefix: \"pi-bash\" });\n",
     b"            if (options?.executePrepared) return options.executePrepared(spawnContext, signal, onUpdate);\n"
     b"            const output = new OutputAccumulator({ tempFilePrefix: \"pi-bash\" });\n"),
    (b'    const timeoutSuffix = timeout ? theme.fg("muted", ` (timeout ${timeout}s)`) : "";',
     b'''    const settings = [];
    if (typeof args?.cwd === "string") settings.push(`cwd ${JSON.stringify(args.cwd)}`);
    if (typeof timeout === "number") settings.push(timeout === 0 ? "wall timeout off" : `timeout ${timeout}s`);
    if (typeof args?.idle_timeout === "number") settings.push(args.idle_timeout === 0 ? "idle timeout off" : `idle timeout ${args.idle_timeout}s`);
    const timeoutSuffix = settings.length ? theme.fg("muted", ` (${settings.join(", ")})`) : "";'''),
)

MANAGED_BASH_TYPES = (
    b"    spawnHook?: BashSpawnHook;\n",
    b"    spawnHook?: BashSpawnHook;\n"
    b"    executePrepared?: (context: BashSpawnContext, signal: AbortSignal | undefined, "
    b"onUpdate: Parameters<AgentTool<typeof bashSchema>[\"execute\"]>[3]) "
    b"=> ReturnType<AgentTool<typeof bashSchema>[\"execute\"]>;\n",
)

CODING_BASH = (
    (b"""            let timedOut = false;
            let timeoutHandle;
            const onAbort = () => {
                if (child.pid)
                    killProcessTree(child.pid);
            };
""", b"""            let interruption;
            let timeoutHandle;
            const interrupt = (reason) => {
                interruption ??= reason;
                if (child.pid)
                    killProcessTree(child.pid);
            };
            const onAbort = () => interrupt("aborted");
"""),
    (b"""                    timeoutHandle = setTimeout(() => {
                        timedOut = true;
                        if (child.pid)
                            killProcessTree(child.pid);
                    }, timeoutMs);
""", b"""                    timeoutHandle = setTimeout(() => interrupt(`timeout:${timeout}`), timeoutMs);
"""),
    (b"""                if (signal?.aborted) {
                    throw new Error("aborted");
                }
                if (timedOut) {
                    throw new Error(`timeout:${timeout}`);
                }
                return { exitCode };
""", b"""                const exitSignal = child.signalCode ?? undefined;
                if (interruption) {
                    throw Object.assign(new Error(interruption), { exitCode, exitSignal });
                }
                return { exitCode, exitSignal };
"""),
    (b"""                let exitCode;
                try {
                    const result = await ops.exec(spawnContext.command, spawnContext.cwd, {
""", b"""                let exitCode;
                let exitSignal;
                try {
                    const result = await ops.exec(spawnContext.command, spawnContext.cwd, {
"""),
    (b"""                    exitCode = result.exitCode;
                }
                catch (err) {
                    const snapshot = await finishOutput();
                    const { text } = formatOutput(snapshot, "");
                    if (err instanceof Error && err.message === "aborted") {
                        throw new Error(appendStatus(text, "Command aborted"));
                    }
                    if (err instanceof Error && err.message.startsWith("timeout:")) {
                        const timeoutSecs = err.message.split(":")[1];
                        throw new Error(appendStatus(text, `Command timed out after ${timeoutSecs} seconds`));
                    }
                    throw err;
                }
                const snapshot = await finishOutput();
                const { text: outputText, details } = formatOutput(snapshot);
                if (exitCode !== 0 && exitCode !== null) {
                    throw new Error(appendStatus(outputText, `Command exited with code ${exitCode}`));
                }
                return { content: [{ type: "text", text: outputText }], details };
""", b"""                    ({ exitCode, exitSignal } = result);
                }
                catch (err) {
                    const snapshot = await finishOutput();
                    const { text, details } = formatOutput(snapshot, "");
                    const aborted = err instanceof Error && err.message === "aborted";
                    const timedOut = err instanceof Error && err.message.startsWith("timeout:");
                    if (aborted || timedOut) {
                        const shellExit = { code: err.exitCode ?? null, outcome: aborted ? "aborted" : "timeout" };
                        if (err.exitSignal) shellExit.signal = err.exitSignal;
                        const status = aborted ? "Command aborted" : `Command timed out after ${err.message.split(":")[1]} seconds`;
                        throw Object.assign(new Error(appendStatus(text, status), { cause: err }), {
                            shellResultDetails: { ...details, shellExit },
                        });
                    }
                    throw err;
                }
                const snapshot = await finishOutput();
                const { text: outputText, details } = formatOutput(snapshot);
                const signaled = exitSignal !== undefined || exitCode === null;
                const shellExit = { code: exitCode, outcome: signaled ? "signaled" : "exited" };
                if (exitSignal) shellExit.signal = exitSignal;
                const resultDetails = { ...details, shellExit };
                if (signaled || exitCode !== 0) {
                    const status = signaled ? `Command terminated by signal${exitSignal ? ` ${exitSignal}` : ""}` :
                        `Command exited with code ${exitCode}`;
                    throw Object.assign(new Error(appendStatus(outputText, status)), { shellResultDetails: resultDetails });
                }
                return { content: [{ type: "text", text: outputText }], details: resultDetails };
"""),
)

HARNESS_EXIT = (
    b"""                if (timedOut) {
                    settle(err(new ExecutionError("timeout", `timeout:${options?.timeout}`)));
                    return;
                }
                if (options?.abortSignal?.aborted) {
                    settle(err(new ExecutionError("aborted", "aborted")));
                    return;
                }
                settle(ok({ stdout, stderr, exitCode: code ?? 0 }));
""",
    b"""                const exitSignal = child.signalCode ?? undefined;
                if (interruption) {
                    const message = interruption === "aborted" ? "aborted" : `timeout:${options?.timeout}`;
                    const error = new ExecutionError(interruption, message);
                    settle(err(Object.assign(error, { exitCode: code, exitSignal })));
                    return;
                }
                settle(ok({ stdout, stderr, exitCode: code, exitSignal }));
""",
)
HARNESS_INTERRUPT = (
    b"""            let timedOut = false;
            let callbackError;
            let child;
            let timeoutId;
            const onAbort = () => {
                if (child?.pid) {
                    killProcessTree(child.pid);
                }
            };
""",
    b"""            let interruption;
            let callbackError;
            let child;
            let timeoutId;
            const interrupt = (reason) => {
                interruption ??= reason;
                if (child?.pid) {
                    killProcessTree(child.pid);
                }
            };
            const onAbort = () => interrupt("aborted");
""",
)
HARNESS_TIMEOUT = (
    b"""                    ? setTimeout(() => {
                        timedOut = true;
                        if (child?.pid) {
                            killProcessTree(child.pid);
                        }
                    }, timeoutMs)
""",
    b"""                    ? setTimeout(() => interrupt("timeout"), timeoutMs)
""",
)

HARNESS_CAPTURE = (
    b"""            if (result.error.code === "aborted" || options?.abortSignal?.aborted) {
                return ok({
                    ...progress,
                    exitCode: undefined,
                    cancelled: true,
                    truncated: progress.truncation.truncated,
                });
            }
            if (options?.returnExecutionErrors) {
                return ok({
                    ...progress,
                    exitCode: undefined,
                    cancelled: false,
                    truncated: progress.truncation.truncated,
                    executionError: result.error,
                });
            }
            return err(result.error);
        }
        const cancelled = options?.abortSignal?.aborted ?? false;
        return ok({
            ...progress,
            exitCode: cancelled ? undefined : result.value.exitCode,
            cancelled,
            truncated: progress.truncation.truncated,
        });
""",
    b"""            const cancelled = result.error.code === "aborted";
            if (cancelled || options?.returnExecutionErrors) {
                return ok({
                    ...progress,
                    exitCode: result.error.exitCode,
                    exitSignal: result.error.exitSignal,
                    cancelled,
                    truncated: progress.truncation.truncated,
                    executionError: cancelled ? undefined : result.error,
                });
            }
            return err(result.error);
        }
        return ok({
            ...progress,
            exitCode: result.value.exitCode,
            exitSignal: result.value.exitSignal,
            cancelled: false,
            truncated: progress.truncation.truncated,
        });
""",
)

HARNESS_BASH = (
    b"""                const appendStatus = (status) => `${outputText ? `${outputText}\\n\\n` : ""}${status}`;
                if (capture.cancelled)
                    throw new Error(appendStatus("Command aborted"));
                if (capture.executionError?.code === "timeout") {
                    throw new Error(appendStatus(`Command timed out after ${timeout} seconds`), {
                        cause: capture.executionError,
                    });
                }
                if (capture.executionError)
                    throw capture.executionError;
                if (capture.exitCode !== 0 && capture.exitCode !== undefined) {
                    throw new Error(appendStatus(`Command exited with code ${capture.exitCode}`));
                }
                return { content: [{ type: "text", text: outputText || "(no output)" }], details };
""",
    b"""                const { exitCode, exitSignal, executionError } = capture;
                const timedOut = executionError?.code === "timeout";
                if (executionError && !timedOut) throw executionError;
                const signaled = exitSignal !== undefined || exitCode === null;
                const outcome = capture.cancelled ? "aborted" : timedOut ? "timeout" : signaled ? "signaled" : "exited";
                const shellExit = { code: exitCode ?? null, outcome };
                if (exitSignal) shellExit.signal = exitSignal;
                const resultDetails = { ...details, shellExit };
                let status;
                if (capture.cancelled) status = "Command aborted";
                else if (timedOut) status = `Command timed out after ${timeout} seconds`;
                else if (signaled) status = `Command terminated by signal${exitSignal ? ` ${exitSignal}` : ""}`;
                else if (exitCode !== 0 && exitCode !== undefined) status = `Command exited with code ${exitCode}`;
                if (status) {
                    const text = `${outputText ? `${outputText}\\n\\n` : ""}${status}`;
                    throw Object.assign(new Error(text, { cause: executionError }), { shellResultDetails: resultDetails });
                }
                return { content: [{ type: "text", text: outputText || "(no output)" }], details: resultDetails };
""",
)

AGENT_LOOP_SHELL_ERROR = (
    b"""        return {
            result: createErrorToolResult(error instanceof Error ? error.message : String(error)),
            isError: true,
        };
    }
    finally {
        acceptingUpdates = false;
""",
    b"""        const result = createErrorToolResult(error instanceof Error ? error.message : String(error));
        if (error instanceof Error && error.shellResultDetails) result.details = error.shellResultDetails;
        return { result, isError: true };
    }
    finally {
        acceptingUpdates = false;
""",
)

BASH_DETAILS_TYPES = (
    b"""export interface BashToolDetails {
    truncation?: TruncationResult;
    fullOutputPath?: string;
}
""",
    b"""export interface BashToolDetails {
    truncation?: TruncationResult;
    fullOutputPath?: string;
    shellExit?: {
        code: number | null;
        signal?: string;
        outcome: "exited" | "signaled" | "aborted" | "timeout";
    };
}
""",
)
CODING_BASH_OPERATION_TYPES = (
    b"        exitCode: number | null;\n    }>;",
    b"        exitCode: number | null;\n        exitSignal?: string;\n    }>;",
)
HARNESS_ENV_ERROR_TYPES = (
    b"    code: ExecutionErrorCode;\n    constructor(code: ExecutionErrorCode, message: string, cause?: Error);",
    b"    code: ExecutionErrorCode;\n    exitCode?: number | null;\n    exitSignal?: string;\n"
    b"    constructor(code: ExecutionErrorCode, message: string, cause?: Error);",
)
HARNESS_ENV_RESULT_TYPES = (
    b"        exitCode: number;\n    }, ExecutionError>>;",
    b"        exitCode: number | null;\n        exitSignal?: string;\n    }, ExecutionError>>;",
)
HARNESS_CAPTURE_TYPES = (
    b"    exitCode: number | undefined;\n    cancelled: boolean;",
    b"    exitCode: number | null | undefined;\n    exitSignal?: string;\n    cancelled: boolean;",
)


def shell_result_patches(file_patch):
    core = "node_modules/@earendil-works/pi-agent-core/dist/harness"
    coding = "node_modules/@earendil-works/pi-coding-agent/dist/core/tools"
    images = (
        (f"{coding}/bash.d.ts", (
            ("645228f3e10763b407c8cd536538e5446d7ada18628dc049e1dda21e8a39cf0d", BASH_DETAILS_TYPES),
            ("bc8152bb8826cfbac9e31a53b8b456d7f4b2e519dfe3fde0ff82001a9e8b29f8", CODING_BASH_OPERATION_TYPES),
            ("7a23faea876036841d4302ccbc92404e0b618cccb9172a4cd4fcd9c506a9696b", MANAGED_BASH_TYPES),
        )),
        (f"{core}/env/nodejs.js", (
            ("2a18bbd94898255c09074afe5bcc9f523d33b42a570f05bbe4c239024994d7e2", HARNESS_INTERRUPT),
            ("bd7783da2928d66cb0f02a56d80fc403f6a8183510b7107a550e61000c5a0cc0", HARNESS_TIMEOUT),
            ("c4a7b12b38c120fcb272d323d85b74a39067a1c5c7ea438b6ea9a3d4bf0b02ee", HARNESS_EXIT),
        )),
        (f"{core}/env/nodejs.d.ts", (
            ("7ed624b7341a9435466cdb16c72a2b389b9f5c7fc7fdf73176721ad73a5e3e7f", HARNESS_ENV_RESULT_TYPES),
        )),
        (f"{core}/types.d.ts", (
            ("52761655e5936548788952958b9189a142e4b2d767ce913f1c25afe92dee548c", HARNESS_ENV_ERROR_TYPES),
            ("ecb96b16f724879199850827669bce67e1f4f7fe8e321b318fda58dba3f47137", HARNESS_ENV_RESULT_TYPES),
        )),
        (f"{core}/utils/shell-output.js", (
            ("ecf03c4517e2a4b8a2ddd33f77cc55768941ef432ce575b9f0d8784be0bde661", HARNESS_CAPTURE),
        )),
        (f"{core}/utils/shell-output.d.ts", (
            ("72c2ee446b1347c4cd15b086e9b1b1d3b623c88ab6d932c6f8127b9aff24ab64", HARNESS_CAPTURE_TYPES),
        )),
        (f"{core}/tools/bash.js", (
            ("9aafeaee9a5008d278045a4a3c475764d271b0831e5844cf114c7cc160aa6a56", HARNESS_BASH),
        )),
        (f"{core}/tools/bash.d.ts", (
            ("6a980d20c13955e9df837c24c53cae49e08bee176fb0167a420accac2572f0ea", BASH_DETAILS_TYPES),
        )),
    )
    return tuple(file_patch(path, digest, old, new) for path, stages in images for digest, (old, new) in stages)
