"""Corrections for queue, cancellation, and command handling in the pinned SDK."""

from dataclasses import replace

from pi_precontinuation_patch_types import FilePatch

CODING = "node_modules/@earendil-works/pi-coding-agent/dist/"
EVENT_STREAM = "node_modules/@earendil-works/pi-ai/dist/utils/event-stream.js"
RPC = CODING + "modes/rpc/rpc-mode.js"
PRINT = CODING + "modes/print-mode.js"
INTERACTIVE = CODING + "modes/interactive/interactive-mode.js"
EXEC = CODING + "core/exec.js"


def show_terminal_receipts(patch: FilePatch) -> FilePatch:
    new = patch.new.replace(
        b'if (entry.customType === "qwen-turn-stopped") {',
        b'if (["qwen-turn-stopped", "qwen-turn-terminal"].includes(entry.customType)) {',
    ).replace(
        b'''    if (total?.stopped !== true || !validResponseMetrics(total)) return undefined;
    return formatTurnSummary("Stopped", total);
''',
        b'''    if (!validResponseMetrics(total)) return undefined;
    if (total.stopped === true || total.terminalReason === "aborted") return formatTurnSummary("Stopped", total);
    if (total.terminalReason === "length") return formatTurnSummary("Limit reached", total);
    if (total.terminalReason === "error") return formatTurnSummary("Failed", total);
''',
    )
    return replace(patch, new=new, legacy=(patch.new, *patch.legacy)) if new != patch.new else patch


PATCHES = (
    FilePatch(
        EVENT_STREAM,
        "44a2498660ca61efa952ad6a3f10cc0491883411bd2b4572c9a392ec4e9553ec",
        b"""    queue = [];
""",
        b"""    queue = [];
    queueOffset = 0;
""",
    ),
    FilePatch(
        EVENT_STREAM,
        "44a2498660ca61efa952ad6a3f10cc0491883411bd2b4572c9a392ec4e9553ec",
        b"""    async *[Symbol.asyncIterator]() {
        while (true) {
            if (this.queue.length > 0) {
                yield this.queue.shift();
""",
        b"""    async *[Symbol.asyncIterator]() {
        let consumed = 0;
        while (true) {
            if (this.queueOffset < this.queue.length) {
                const value = this.queue[this.queueOffset];
                this.queue[this.queueOffset++] = undefined;
                if (this.queueOffset === this.queue.length) {
                    this.queue.length = 0;
                    this.queueOffset = 0;
                }
                else if (this.queueOffset >= 4096 && this.queueOffset * 2 >= this.queue.length) {
                    this.queue = this.queue.slice(this.queueOffset);
                    this.queueOffset = 0;
                }
                // Let terminal input and cancellation run during a large burst.
                if (++consumed % 256 === 0) await new Promise((resolve) => setImmediate(resolve));
                yield value;
""",
    ),
    FilePatch(
        RPC,
        "b8056af06447a3b89b680519bae1ce1d9063a266d827c3ca92f2dcd57c5ffd2b",
        b"""    let session = runtimeHost.session;
    let unsubscribe;
""",
        b"""    let session = runtimeHost.session;
    let manualCompaction;
    let unsubscribe;
""",
    ),
    FilePatch(
        RPC,
        "b8056af06447a3b89b680519bae1ce1d9063a266d827c3ca92f2dcd57c5ffd2b",
        b"""            case "abort": {
                await session.abort();
                return success(id, "abort");
            }
""",
        b"""            case "abort": {
                const queued = session.clearQueue();
                const compaction = manualCompaction;
                if (session.isCompacting) session.abortCompactionFromEditor();
                else session.abortFromEditor();
                await Promise.all([session.abort(), compaction?.catch(() => {})]);
                return success(id, "abort", queued.steering.length || queued.followUp.length ? { queued } : undefined);
            }
""",
    ),
    FilePatch(
        RPC,
        "b8056af06447a3b89b680519bae1ce1d9063a266d827c3ca92f2dcd57c5ffd2b",
        b"""            case "compact": {
                const result = await session.compact(command.customInstructions);
                return success(id, "compact", result);
            }
""",
        b"""            case "compact": {
                if (manualCompaction) return error(id, "compact", "Compaction is already running");
                const pending = session.compact(command.customInstructions);
                manualCompaction = pending;
                try {
                    return success(id, "compact", await pending);
                }
                finally {
                    if (manualCompaction === pending) manualCompaction = undefined;
                }
            }
""",
    ),
    FilePatch(
        INTERACTIVE,
        "e4c84f7e3b884533db5a8a6e6b65f34767fb3ade30a2f4213202d99e7ff4d8b6",
        b"""    async handleFollowUp() {
        const text = (this.editor.getExpandedText?.() ?? this.editor.getText()).trim();
        if (!text)
            return;
""",
        b"""    async handleFollowUp() {
        const text = (this.editor.getExpandedText?.() ?? this.editor.getText()).trim();
        if (!text)
            return;
        const command = text.split(/\\s/, 1)[0];
        if (BUILTIN_SLASH_COMMANDS.some(({ name }) => command === "/" + name) && this.editor.onSubmit) {
            await this.editor.onSubmit(text);
            return;
        }
""",
    ),
    FilePatch(
        EXEC,
        "6aed92abe5273445a9bddcd92d4178264d0a23890b54b175a0efc73b20cdf53f",
        b"""        let timeoutId;
        const killProcess = () => {
            if (!killed) {
                killed = true;
                proc.kill("SIGTERM");
                // Force kill after 5 seconds if SIGTERM doesn't work
                setTimeout(() => {
                    if (!proc.killed) {
                        proc.kill("SIGKILL");
                    }
                }, 5000);
            }
        };
""",
        b"""        let timeoutId, killTimeout;
        const killProcess = () => {
            if (killed || proc.exitCode !== null || proc.signalCode !== null) return;
            killed = true;
            proc.kill("SIGTERM");
            killTimeout = setTimeout(() => {
                if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
            }, 5000);
            killTimeout.unref();
        };
""",
    ),
    FilePatch(
        EXEC,
        "6aed92abe5273445a9bddcd92d4178264d0a23890b54b175a0efc73b20cdf53f",
        b"""        proc.stdout?.on("data", (data) => {
            stdout += data.toString();
        });
        proc.stderr?.on("data", (data) => {
            stderr += data.toString();
        });
""",
        b"""        proc.stdout?.setEncoding("utf8").on("data", (data) => {
            stdout += data;
        });
        proc.stderr?.setEncoding("utf8").on("data", (data) => {
            stderr += data;
        });
""",
    ),
    FilePatch(
        EXEC,
        "6aed92abe5273445a9bddcd92d4178264d0a23890b54b175a0efc73b20cdf53f",
        b"""            resolve({ stdout, stderr, code: code ?? 0, killed });
""",
        b"""            clearTimeout(killTimeout);
            resolve({ stdout, stderr, code: killed ? 1 : (code ?? 1), killed });
""",
    ),
    FilePatch(
        EXEC,
        "6aed92abe5273445a9bddcd92d4178264d0a23890b54b175a0efc73b20cdf53f",
        b"""            resolve({ stdout, stderr, code: 1, killed });
""",
        b"""            clearTimeout(killTimeout);
            resolve({ stdout, stderr, code: 1, killed });
""",
    ),
    FilePatch(
        PRINT,
        "f2eb170b9620c1d37e68b788ff71257a4402a23e7f3999575feee8e5d9e13b3f",
        b"""    let exitCode = 0;
    let session = runtimeHost.session;
""",
        b"""    let exitCode = 0;
    let notifications = 0;
    let showAssistant = true;
    let session = runtimeHost.session;
""",
    ),
    FilePatch(
        PRINT,
        "f2eb170b9620c1d37e68b788ff71257a4402a23e7f3999575feee8e5d9e13b3f",
        b"""        await session.bindExtensions({
            mode: mode === "json" ? "json" : "print",
""",
        b"""        const uiContext = Object.create(session.extensionRunner.getUIContext());
        uiContext.notify = (message, level = "info") => {
            notifications++;
            if (level === "error") exitCode = 1;
            if (mode === "json") writeRawStdout(`${JSON.stringify({ type: "notification", level, message })}\\n`);
            else if (level === "info") writeRawStdout(`${message}\\n`);
            else console.error(message);
        };
        await session.bindExtensions({
            uiContext,
            mode: mode === "json" ? "json" : "print",
""",
    ),
    FilePatch(
        PRINT,
        "f2eb170b9620c1d37e68b788ff71257a4402a23e7f3999575feee8e5d9e13b3f",
        b"""        if (initialMessage) {
            await session.prompt(initialMessage, { images: initialImages });
        }
        for (const message of messages) {
            await session.prompt(message);
        }
        if (mode === "text") {
""",
        b"""        const prompt = async (message, options) => {
            const previous = session.state.messages.at(-1);
            const priorNotifications = notifications;
            await session.prompt(message, options);
            showAssistant = session.state.messages.at(-1) !== previous || notifications === priorNotifications;
        };
        if (initialMessage) {
            await prompt(initialMessage, { images: initialImages });
        }
        for (const message of messages) {
            await prompt(message);
        }
        if (mode === "text" && showAssistant) {
""",
    ),
)
