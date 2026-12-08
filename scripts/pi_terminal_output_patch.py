"""Keep interactive input independent of Linux terminal output."""

from pi_precontinuation_patch_types import FilePatch
from pi_streaming_screen_patch import replace


def patch_terminal_output(source: bytes) -> bytes:
    changes = (
        (b"    progressInterval;\n", b"""    progressInterval;
    #asyncOutput = false;
    #outputGeneration = 0;
    #outputFrame;
    #slowOutputUntil = 0;
"""),
        (b"    start(onInput, onResize) {\n", b"""    start(onInput, onResize) {
        this.#outputGeneration++;
        // Node defaults to blocking writes on POSIX TTYs. Use its existing
        // Linux TTY stream so frame writes and mode changes share one FIFO.
        const stdout = process.stdout;
        if (!this.#asyncOutput && process.platform === "linux" && stdout.isTTY && stdout._handle?.setBlocking) {
            stdout._handle.setBlocking(false);
            this.#asyncOutput = true;
        }
"""),
        (b"""        const endTime = Date.now() + maxMs;
        try {
""", b"""        try {
            // Measure the idle window after the keyboard-mode reset is sent.
            await this.waitForOutput();
            lastDataTime = Date.now();
            const endTime = lastDataTime + maxMs;
"""),
        (b"""            process.stdin.setRawMode(this.wasRaw);
        }
    }
    write(data) {
        process.stdout.write(data);
""", b"""            process.stdin.setRawMode(this.wasRaw);
        }
        if (this.#asyncOutput) {
            const generation = ++this.#outputGeneration;
            const restore = () => {
                if (this.#outputGeneration !== generation)
                    return; // The next renderer has already started.
                process.stdout._handle?.setBlocking(true);
                this.#asyncOutput = false;
            };
            const pending = this.flushOutput();
            if (pending) void pending.then(restore);
            else restore();
        }
    }
    outputBackedUp(immediate) {
        const stdout = process.stdout;
        if (!this.#asyncOutput) return false;
        const budget = immediate ? (this.#outputFrame?.bytes ?? 0) + stdout.writableHighWaterMark : 1;
        return stdout.writableLength >= budget;
    }
    markOutputFrame() {
        const pending = this.flushOutput();
        if (pending) {
            // A single large frame may already be in flight. Give input
            // paints their own budget while that frame drains.
            const frame = { bytes: process.stdout.writableLength };
            this.#outputFrame = frame;
            const queuedAt = performance.now();
            void pending.then(() => {
                if (this.#outputFrame === frame) this.#outputFrame = undefined;
                const now = performance.now();
                if (now - queuedAt > 32) this.#slowOutputUntil = now + 1000;
            });
        }
    }
    get outputAppendBudget() {
        if (this.#asyncOutput && performance.now() < this.#slowOutputUntil) return 8192;
    }
    flushOutput() {
        if (this.#asyncOutput && process.stdout.writableLength > 0) {
            // A write callback also fires for queues below the drain threshold.
            return new Promise((resolve) => process.stdout.write("", () => resolve()));
        }
    }
    waitForOutput(stallMs = 2000) {
        const flushed = this.flushOutput();
        if (!flushed) return;
        const stdout = process.stdout;
        let writable = stdout.writableLength;
        let native = stdout._handle?.writeQueueSize ?? 0;
        let changed = performance.now();
        let timer;
        const stalled = new Promise((resolve) => {
            timer = setInterval(() => {
                const nextWritable = stdout.writableLength;
                const nextNative = stdout._handle?.writeQueueSize ?? 0;
                const now = performance.now();
                if (nextWritable < writable || nextNative < native) changed = now;
                writable = nextWritable;
                native = nextNative;
                if (now - changed >= stallMs) resolve(false);
            }, Math.min(100, stallMs));
        });
        return Promise.race([flushed.then(() => true), stalled]).finally(() => clearInterval(timer));
    }
    write(data) {
        process.stdout.write(this.#asyncOutput ? Buffer.from(data) : data);
"""),
    )
    for old, new in changes:
        source = replace(source, old, new)
    return source


def patch_render_backpressure(source: bytes) -> bytes:
    changes = (
        (b"import { RENDER_CHUNKS, renderChunks }", b"import { RENDER_CHUNKS, renderChunks, renderOutputComponent }"),
        (b"            const childLines = child.render(width);",
         b"            const childLines = renderOutputComponent(child, width);"),
        (b"    immediateRenderScheduled = false;\n", b"""    immediateRenderScheduled = false;
    outputRenderWait;
    outputRenderImmediate = false;
    outputDeferredRoot;
    reuseQueuedOutput = false;
    renderingNow = false;
"""),
        (b"""    stop(options = {}) {
        this.stopped = true;
""", b"""    stop(options = {}) {
        // Finish accepted regular-screen output before handing the terminal off.
        if (!this.stopped && this.mode === "regular" && !options.preserveScreen &&
            this.outputDeferredRoot && this.renderRequested) this.renderNow();
        this.stopped = true;
"""),
        (b"""    cancelRenderTimer() {
""", b"""    deferRenderForOutput(immediate) {
        if (!this.terminal.outputBackedUp?.(immediate))
            return false;
        this.outputRenderImmediate ||= immediate;
        const pending = this.outputRenderWait ?? this.terminal.flushOutput();
        if (!pending)
            return false;
        if (!this.outputRenderWait) {
            this.outputRenderWait = pending.then(() => {
                this.outputRenderWait = undefined;
                const immediate = this.outputRenderImmediate;
                this.outputRenderImmediate = false;
                if (this.stopped || !this.renderRequested)
                    return;
                if (immediate) this.requestImmediateRender();
                else this.scheduleRender();
            });
        }
        return true;
    }
    cancelRenderTimer() {
"""),
        (b"""            this.cancelRenderTimer();
            this.renderRequested = false;
""", b"""            this.cancelRenderTimer();
            if (this.deferRenderForOutput(true))
                return;
            this.renderRequested = false;
"""),
        (b"""            this.lastRenderAt = performance.now();
            this.doRender();
        });
    }
    deferRenderForOutput""", b"""            this.lastRenderAt = performance.now();
            this.reuseQueuedOutput = this.terminal.outputBackedUp?.(false) === true;
            try {
                this.doRender();
                if (!this.reuseQueuedOutput) this.terminal.markOutputFrame?.();
            } finally {
                this.reuseQueuedOutput = false;
            }
        });
    }
    deferRenderForOutput"""),
        (b"""        this.lastRenderAt = performance.now();
        this.doRender();
    }
    requestRender""", b"""        this.lastRenderAt = performance.now();
        this.renderingNow = true;
        try {
            this.doRender();
        } finally {
            this.renderingNow = false;
        }
        this.terminal.markOutputFrame?.();
    }
    requestRender"""),
        (b"""            this.renderRequested = false;
            this.lastRenderAt = performance.now();
            this.doRender();
            if (this.renderRequested) {
""", b"""            if (this.deferRenderForOutput(false))
                return;
            this.renderRequested = false;
            this.lastRenderAt = performance.now();
            this.doRender();
            this.terminal.markOutputFrame?.();
            if (this.renderRequested) {
"""),
    )
    for old, new in changes:
        source = replace(source, old, new)
    return source


def patch_editor_frames(source: bytes) -> bytes:
    changes = (
        (b"import { RENDER_CHUNKS, renderChunks, renderOutputComponent }",
         b"import { EDITOR_ONLY_INPUT, RENDER_CHUNKS, renderChunks, renderOutputComponent }"),
        (b"    outputDeferredRoot;\n", b"""    outputDeferredRoot;
    transcriptEditor;
    editorRenderRequested = false;
    reuseEditorOutput = false;
"""),
        (b"    invalidate() {\n        for (const root of this.getMountedRoots())",
         b"""    invalidate() {
        this.editorRenderRequested = false;
        this.previousOutputRoot = undefined;
        for (const root of this.getMountedRoots())"""),
        (b"    renderNow(force = false) {\n", b"    renderNow(force = false) {\n        this.editorRenderRequested = false;\n"),
        (b"    requestRender(force = false) {\n", b"    requestRender(force = false) {\n        this.editorRenderRequested = false;\n"),
        (b"""    requestImmediateRender() {
        this.cancelRenderTimer();
""", b"""    requestImmediateRender(editorOnly = false) {
        // A coalesced update can reuse the transcript only if every request was editor-only.
        this.editorRenderRequested = editorOnly && (!this.renderRequested || this.editorRenderRequested);
        this.cancelRenderTimer();
"""),
        (b"""            this.reuseQueuedOutput = this.terminal.outputBackedUp?.(false) === true;
""", b"""            this.reuseQueuedOutput = this.terminal.outputBackedUp?.(false) === true;
            this.reuseEditorOutput = this.editorRenderRequested && this.focusedComponent === this.transcriptEditor;
            this.editorRenderRequested = false;
"""),
        (b"""                this.reuseQueuedOutput = false;
""", b"""                this.reuseQueuedOutput = false;
                this.reuseEditorOutput = false;
"""),
        (b"                if (immediate) this.requestImmediateRender();",
         b"                if (immediate) this.requestImmediateRender(this.editorRenderRequested);"),
        (b"""            this.focusedComponent.handleInput(data);
            // Keyboard input is latency-sensitive. Avoid the throttled timer path,
            // where even setTimeout(0) can take a full 16 ms tick on Windows.
            this.requestImmediateRender();
""", b"""            const target = this.focusedComponent;
            const effect = target.handleInput(data);
            // Keyboard input is latency-sensitive. Avoid the throttled timer path,
            // where even setTimeout(0) can take a full 16 ms tick on Windows.
            this.requestImmediateRender(target === this.transcriptEditor && effect === EDITOR_ONLY_INPUT);
"""),
    )
    for old, new in changes:
        source = replace(source, old, new)
    return source


def patch_layout_output(source: bytes) -> bytes:
    source = replace(
        source,
        b'import { getLayoutNode } from "./layout-node.js";',
        b'import { getLayoutNode } from "./layout-node.js";\n'
        b'import { renderOutputComponent } from "./pi-streaming-screen.mjs";',
    )
    return replace(
        source, b"        lines = component.render(safeWidth);",
        b"        lines = renderOutputComponent(component, safeWidth);",
    )


def patch_main_output_snapshot(source: bytes) -> bytes:
    source = replace(
        source,
        b"let { lines, chunks, reusedPrefix, sources, cards }",
        b"let { lines, chunks, reusedPrefix, sources, cards, outputRootSnapshot }",
    )
    for indent, count in ((b" " * 12, 3), (b" " * 8, 1)):
        anchor = b"\n" + indent + b"this.previousRenderChunks = chunks;"
        source = replace(source, anchor, anchor + b"\n" + indent + b"this.previousOutputRoot = outputRootSnapshot;", count)
    return source


ALT_OUTPUT_PATCHES = tuple(
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-tui/dist/tui-alt-screen.js",
        preimage_sha256="ba91af10ad497538d730b6aaabb77d43cc0ad8b2e73154c42c17cbfdaadee11e",
        old=old,
        new=new,
    )
    for old, new in (
        (b'import { getScrollbarGeometry,',
         b'import { captureLayoutOutput } from "./pi-streaming-screen.mjs";\n'
         b'import { getScrollbarGeometry,'),
        (b"""        let nextLayout = renderLayoutFrame(root, width, height, () => this.requestRender());
        if (this.refreshSearch(nextLayout)) {
            nextLayout = renderLayoutFrame(root, width, height, () => this.requestRender());
        }
""", b"""        const renderLayout = () => renderLayoutFrame(root, width, height, () => this.requestRender());
        let nextLayout = captureLayoutOutput(this, width, height, renderLayout);
        if (this.refreshSearch(nextLayout)) {
            nextLayout = captureLayoutOutput(this, width, height, renderLayout);
        }
"""),
    )
)


INTERACTIVE_MOUNT = b"    mountInteractiveTui(tui, components) {\n"
LEGACY_OUTPUT_MOUNT = INTERACTIVE_MOUNT + b"        if (process.platform === \"linux\") tui.outputDeferredRoot = this.documentContainer;\n"
TRANSCRIPT_EDITOR_MOUNT = LEGACY_OUTPUT_MOUNT + b"        if (tui.mode === \"regular\") tui.transcriptEditor = this.defaultEditor;\n"


INTERACTIVE_OUTPUT_PATCHES = (
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js",
        preimage_sha256="e4c84f7e3b884533db5a8a6e6b65f34767fb3ade30a2f4213202d99e7ff4d8b6",
        old=INTERACTIVE_MOUNT,
        new=TRANSCRIPT_EDITOR_MOUNT,
        legacy=(LEGACY_OUTPUT_MOUNT,),
    ),
) + tuple(
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js",
        preimage_sha256="e4c84f7e3b884533db5a8a6e6b65f34767fb3ade30a2f4213202d99e7ff4d8b6",
        old=old,
        new=new,
    )
    for old, new in (
        (b'        this.stop("transcript");\n', b'        await this.stop("transcript");\n'),
        (b"            this.stop();\n            process.exit(0);\n",
         b"            const outputDrained = await this.stop();\n"
         b"            process.exit(outputDrained === false ? 1 : 0);\n"),
        (b"        this.stop();\n        await this.runtimeHost.dispose();\n",
         b"        const outputDrained = await this.stop();\n"
         b"        await this.runtimeHost.dispose();\n"
         b"        if (outputDrained === false) process.exit(1);\n"),
        (b"    uncaughtCrash(error) {\n", b"    async uncaughtCrash(error) {\n"),
        (b"""            this.ui.stop();
        }
        catch { }
        console.error""", b"""            this.ui.stop();
            if (await this.ui.terminal.waitForOutput?.() === false) process.exit(1);
        }
        catch { }
        console.error"""),
        (b"    handleCtrlZ() {\n", b"    async handleCtrlZ() {\n"),
        (b"""        process.once("SIGCONT", () => {
            clearInterval(suspendKeepAlive);
            process.removeListener("SIGINT", ignoreSigint);
            this.ui.start();
            this.ui.requestRender(true);
        });
        try {
            // Stop the TUI (restore terminal to normal mode)
            this.ui.stop();
            // Send SIGTSTP""", b"""        const resume = () => {
            clearInterval(suspendKeepAlive);
            process.removeListener("SIGINT", ignoreSigint);
            this.ui.start();
            this.ui.requestRender(true);
        };
        process.once("SIGCONT", resume);
        try {
            // Stop the TUI (restore terminal to normal mode)
            this.ui.stop();
            if (await this.ui.terminal.waitForOutput?.() === false) {
                process.removeListener("SIGCONT", resume);
                resume();
                this.showError("Terminal output stalled. Pi was not suspended.");
                return;
            }
            // Send SIGTSTP"""),
        (b"""        this.ui.stop();
        try {
            const result = await editInExternalEditor""", b"""        this.ui.stop();
        try {
            if (await this.ui.terminal.waitForOutput?.() === false) {
                this.showError("Terminal output stalled. The external editor did not start.");
                return;
            }
            const result = await editInExternalEditor"""),
        (b"""            this.isInitialized = false;
        }
        this.unregisterSignalHandlers();
    }
}""", b"""            this.isInitialized = false;
        }
        const output = this.ui?.terminal.waitForOutput?.();
        if (output) return output.finally(() => this.unregisterSignalHandlers());
        this.unregisterSignalHandlers();
    }
}"""),
    )
)


STARTUP_OUTPUT_PATCHES = (
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/main.js",
        preimage_sha256="c327ce5da8af3d9eb3363dc03ad6e4fa1293c3b7010ba68fad506d2839524a80",
        alternate_preimage_sha256=(
            "5b340ce4b2030da40421d8a7940337f0568a927b0c2c981156733b4e067b9486",
            "c6aa7f068983c9f26f3deea513f11ce763f6e04ade074f05396c2cea2eae4ad5",
        ),
        old=b"            interactiveMode.stop();\n",
        new=b"            if (await interactiveMode.stop() === false) process.exit(1);\n",
        legacy=(b"            await interactiveMode.stop();\n",),
    ),
)
