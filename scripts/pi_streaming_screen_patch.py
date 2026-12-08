"""Patch Pi 0.84.2's main-screen renderer to reuse unchanged row prefixes."""


def replace(source: bytes, old: bytes, new: bytes, count: int = 1) -> bytes:
    if source.count(old) != count:
        raise ValueError(f"Unexpected Pi TUI patch anchor: {old.splitlines()[0]!r}")
    return source.replace(old, new)


def patch_tui(source: bytes) -> bytes:
    source = replace(
        source,
        b'/** Type guard to check if a component implements Focusable */',
        b'''import { RENDER_CHUNKS, renderChunks } from "./pi-streaming-screen.mjs";
/** Type guard to check if a component implements Focusable */''',
    )
    source = replace(
        source,
        b'''    render(width) {
        const lines = [];
        for (const child of this.children) {''',
        b'''    [RENDER_CHUNKS](width) {
        // A subclass or instance can define its own render semantics.
        if (this.render !== Container.prototype.render)
            return [this.render(width)];
        const chunks = [];
        for (const child of this.children) {
            for (const rows of renderChunks(child, width)) {
                chunks.push(rows);
            }
        }
        return chunks;
    }
    render(width) {
        const lines = [];
        for (const child of this.children) {''',
    )
    return replace(
        source,
        b'''    applyLineResets(lines) {
        const reset = SEGMENT_RESET;
        for (let i = 0; i < lines.length; i++) {''',
        b'''    applyLineResets(lines, fromRow = 0) {
        const reset = SEGMENT_RESET;
        for (let i = fromRow; i < lines.length; i++) {''',
    )


def patch_mosh_grow(source: bytes) -> bytes:
    source = replace(source, b'function isTermuxSession() {', b'''function supportsMoshRecall() {
    return process.env.MOSH_VIEWPORT_RECALL === "1" &&
        process.env.MOSH_NATIVE_TERMUX === "1" && !process.env.TMUX;
}
function isTermuxSession() {''')
    source = replace(source, b'    beforeTerminalStop(options) {', br'''    beforeTerminalStop(options) {
        if (supportsMoshRecall()) this.terminal.write("\x1b[>0+z");''')
    source = replace(source, b'const fullRender = (clear) => {', b'const fullRender = (clear, recall = 0) => {')
    source = replace(source, b'            if (clear) {\n                buffer += this.deleteKittyImages',
        br'''            const top = recall ? Math.max(0, newLines.length - height) : 0;
            if (supportsMoshRecall()) buffer += "\x1b[>1+z";
            if (recall) {
                buffer += `\x1b[>2;${recall}+z\x1b[H\x1b[2J`;
            } else if (clear) {
                buffer += this.deleteKittyImages''')
    source = replace(source, b'''            for (let i = 0; i < newLines.length; i++) {
                if (i > 0)''', b'''            for (let i = top; i < newLines.length; i++) {
                if (i > top)''')
    return replace(source, b'        if (heightChanged && !isTermuxSession() && !moshKeyboardShrink) {',
        b'''        if (heightChanged && height > this.previousHeight && supportsMoshRecall() &&
            !this.previousKittyImageIds.size && !newKittyImageIds.size) {
            const top = Math.max(0, newLines.length - height);
            const recall = this.previousViewportTop - top;
            if (recall > 0 && recall <= height - this.previousHeight && recall <= 10000 &&
                newLines.length >= height && newLines.slice(0, top).every((line, i) => line === this.previousLines[i])) {
                fullRender(true, recall);
                return;
            }
        }
        if (heightChanged && !isTermuxSession() && !moshKeyboardShrink) {''')


def patch_mosh_keyboard(source: bytes) -> bytes:
    return patch_mosh_grow(replace(
        source,
        b"        if (heightChanged && !isTermuxSession()) {",
        b'''        // A direct Termux Mosh client archives the displaced rows on shrink.
        // On growth the remote framebuffer adds empty rows, so still redraw.
        const moshKeyboardShrink = height < this.previousHeight &&
            process.env.MOSH_NATIVE_TERMUX === "1" && !process.env.TMUX;
        if (heightChanged && !isTermuxSession() && !moshKeyboardShrink) {''',
    ))


def patch_main_screen(source: bytes) -> bytes:
    source = patch_mosh_keyboard(source)
    source = replace(
        source,
        b'import { TuiBase } from "./tui.js";',
        b'''import { TuiBase } from "./tui.js";
import { prepareScreenFrame } from "./pi-streaming-screen.mjs";''',
    )
    source = replace(
        source,
        b'    previousLines = [];',
        b'''    previousLines = [];
    previousRenderChunks;''',
    )
    for method in (b"restoreRenderState(state)", b"resetRenderState()"):
        source = replace(
            source,
            b"    " + method + b" {",
            b"    " + method + b" {\n        this.previousRenderChunks = undefined;",
        )
    source = replace(
        source,
        b'''    collectKittyImageIds(lines) {
        const ids = new Set();
        for (const line of lines) {
            for (const id of extractKittyImageIds(line)) {''',
        b'''    collectKittyImageIds(lines, fromRow = 0) {
        const ids = new Set();
        for (let i = fromRow; i < lines.length; i++) {
            for (const id of extractKittyImageIds(lines[i])) {''',
    )
    source = replace(
        source,
        b'''        // Render all components to get new lines
        let newLines = this.render(width);''',
        b'''        const { lines, chunks, reusedPrefix } = prepareScreenFrame(this, width, height);
        let newLines = lines;''',
    )
    source = replace(
        source,
        b"        newLines = this.applyLineResets(newLines);",
        b'''        newLines = this.applyLineResets(newLines, reusedPrefix);
        // A reused prefix is admitted only when the old frame had no Kitty IDs.
        const newKittyImageIds = this.collectKittyImageIds(newLines, reusedPrefix);''',
    )
    source = replace(
        source,
        b"this.previousKittyImageIds = this.collectKittyImageIds(newLines);",
        b"this.previousKittyImageIds = newKittyImageIds;",
        count=3,
    )
    for indent, count in ((b" " * 12, 2), (b" " * 8, 1)):
        old = b"\n" + indent + b"this.previousLines = newLines;"
        source = replace(
            source,
            old,
            old + b"\n" + indent + b"this.previousRenderChunks = chunks;",
            count=count,
        )
    source = replace(
        source,
        b"        for (let i = 0; i < maxLines; i++) {",
        b"        for (let i = reusedPrefix; i < maxLines; i++) {",
    )
    source = replace(
        source,
        b'''        if (firstChanged !== -1) {
            const expandedRange = this.expandChangedRangeForKittyImages''',
        b'''        if (firstChanged !== -1 && (this.previousKittyImageIds.size || newKittyImageIds.size)) {
            const expandedRange = this.expandChangedRangeForKittyImages''',
    )
    return keep_archived_cards(preserve_live_scrollback(patch_pinned_scrollback(replace(
        source,
        b'''        if (firstChanged === -1) {
            this.positionHardwareCursor''',
        b'''        if (firstChanged === -1) {
            this.previousRenderChunks = chunks;
            this.positionHardwareCursor''',
    ))))


def patch_pinned_scrollback(source: bytes) -> bytes:
    source = replace(
        source,
        b'import { prepareScreenFrame } from "./pi-streaming-screen.mjs";',
        b'import { pinScrollbackSources, prepareScreenFrame } from "./pi-streaming-screen.mjs";',
    )
    source = replace(
        source,
        b"    previousRenderChunks;\n",
        b"    previousRenderChunks;\n    previousScrollbackSources;\n",
    )
    source = replace(
        source,
        b"        this.previousRenderChunks = undefined;\n",
        b"        this.previousRenderChunks = undefined;\n        this.previousScrollbackSources = undefined;\n",
        count=2,
    )
    source = replace(source, b"    doRender() {", b"    doRender(scrollbackPins) {")
    source = replace(
        source,
        b"        const { lines, chunks, reusedPrefix } = prepareScreenFrame(this, width, height);",
        b"""        const { lines, chunks, reusedPrefix, sources } = prepareScreenFrame(this, width, height, scrollbackPins);""",
    )
    for indent, count in ((b" " * 12, 3), (b" " * 8, 1)):
        anchor = b"\n" + indent + b"this.previousRenderChunks = chunks;"
        source = replace(
            source, anchor, anchor + b"\n" + indent + b"this.previousScrollbackSources = sources;", count=count,
        )
    source = replace(
        source,
        b"        // Find first and last changed lines\n",
        b"""        const preserveScrollback = () => {
            if (scrollbackPins || widthChanged || heightChanged || this.previousKittyImageIds.size || newKittyImageIds.size)
                return false;
            const pins = pinScrollbackSources(this.previousScrollbackSources, sources);
            if (!pins) return false;
            this.doRender(pins);
            return true;
        };
        // Find first and last changed lines
""",
    )
    for anchor in (
        b"                if (targetRow < prevViewportTop) {\n",
        b"                if (extraLines > height) {\n",
        b"        if (firstChanged < prevViewportTop) {\n",
    ):
        indent = anchor[: len(anchor) - len(anchor.lstrip())]
        source = replace(source, anchor, anchor + indent + b"    if (preserveScrollback()) return;\n")
    return source


def preserve_live_scrollback(source: bytes) -> bytes:
    changes = (
        (b"/** TUI implementation that renders into the terminal's main screen and scrollback. */",
         br'''const SHELL_MARK = "\x1b]133;";
const withoutShellMarks = (line) => line.replace(/\x1b\]133;[ABC]\x07/g, "");

function hasStreamingRows(sources) {
    for (const source of sources?.values() ?? []) if (source.streaming) return true;
    return false;
}

function sameArchivedRows(previous, current, count) {
    if (!previous || count < 0 || count > Math.min(previous.length, current.length)) return false;
    for (let i = 0; i < count; i++) {
        if (previous[i] !== current[i] && withoutShellMarks(previous[i]) !== withoutShellMarks(current[i])) return false;
    }
    return true;
}

// Find the old viewport by several consecutive visible rows. If the match
// is ambiguous, keep the regular redraw path rather than skipping content.
function findViewportStart(previous, current, top, expected, height) {
    const anchor = previous.slice(top, top + Math.min(height, 4)).map(withoutShellMarks);
    if (anchor.length < 2 || new Set(anchor).size < 2) return undefined;
    const matchesAt = (index) => anchor.every((line, offset) => line === withoutShellMarks(current[index + offset]));
    if (expected >= 0 && expected + anchor.length <= current.length && matchesAt(expected)) return expected;
    const end = Math.min(current.length - anchor.length, expected + 2 * height);
    let match;
    for (let i = Math.max(0, expected - 2 * height); i <= end; i++) {
        if (!matchesAt(i)) continue;
        if (match !== undefined) return undefined;
        match = i;
    }
    return match;
}

/** TUI implementation that renders into the terminal's main screen and scrollback. */'''),
        (b"    previousScrollbackSources;\n", b"    previousScrollbackSources;\n    scrollbackRowOffset;\n    previousLogicalLines;\n"),
        (b"            previousViewportTop: this.previousViewportTop,\n",
         b'''            previousViewportTop: this.previousViewportTop,
            scrollbackRowOffset: this.scrollbackRowOffset,
            previousLogicalLines: this.previousLogicalLines,
'''),
        (b"        this.previousViewportTop = state.previousViewportTop;\n",
         b'''        this.previousViewportTop = state.previousViewportTop;
        this.scrollbackRowOffset = state.scrollbackRowOffset;
        this.previousLogicalLines = state.previousLogicalLines;
'''),
        (b"        this.previousViewportTop = 0;\n",
         b'''        this.previousViewportTop = 0;
        this.scrollbackRowOffset = undefined;
        this.previousLogicalLines = undefined;
'''),
        (b"    doRender(scrollbackPins) {\n", b"    doRender(scrollbackPins, archiveStart) {\n"),
        (b"        const { lines, chunks, reusedPrefix, sources } = prepareScreenFrame(this, width, height, scrollbackPins);\n",
         b"        let { lines, chunks, reusedPrefix, sources } = prepareScreenFrame(this, width, height, scrollbackPins);\n"),
        (b"        const cursorPos = this.extractCursorPosition(newLines, height);\n",
         b"        let cursorPos = this.extractCursorPosition(newLines, height);\n"),
        (b"        const newKittyImageIds = this.collectKittyImageIds(newLines, reusedPrefix);\n",
         b'''        const newKittyImageIds = this.collectKittyImageIds(newLines, reusedPrefix);
        const previousOffset = this.scrollbackRowOffset;
        const isStreaming = () => hasStreamingRows(sources) || hasStreamingRows(this.previousScrollbackSources);
        const canKeepArchive = !widthChanged && !heightChanged && prevViewportTop > 0 &&
            prevViewportTop <= this.previousLines.length && !this.previousKittyImageIds.size && !newKittyImageIds.size;
        if (archiveStart !== undefined || previousOffset !== undefined) {
            const expected = prevViewportTop - (previousOffset ?? 0);
            const keep = canKeepArchive && (archiveStart !== undefined || isStreaming() ||
                sameArchivedRows(this.previousLogicalLines, newLines, expected));
            const start = keep ? archiveStart ?? findViewportStart(this.previousLines, newLines, prevViewportTop, expected, height) ?? expected : -1;
            if (start >= 0 && start < newLines.length) {
                // The terminal owns these archived rows. Keep their exact
                // bytes and write the newly aligned suffix to the live screen.
                const offset = prevViewportTop - start;
                this.previousLogicalLines = newLines;
                newLines = this.previousLines.slice(0, prevViewportTop).concat(newLines.slice(start));
                reusedPrefix = prevViewportTop;
                if (cursorPos) cursorPos = cursorPos.row < start ? null : { ...cursorPos, row: cursorPos.row + offset };
                this.scrollbackRowOffset = offset;
            } else {
                this.scrollbackRowOffset = undefined;
                this.previousLogicalLines = undefined;
            }
        }
'''),
        (b"            this.fullRedrawCount += 1;\n",
         b'''            this.fullRedrawCount += 1;
            this.scrollbackRowOffset = undefined;
            this.previousLogicalLines = undefined;
'''),
        (b"        if (this.getClearOnShrink() && newLines.length < this.maxLinesRendered && !this.hasOverlayEntries) {\n",
         b"        if (this.scrollbackRowOffset === undefined && this.getClearOnShrink() && newLines.length < this.maxLinesRendered && !this.hasOverlayEntries) {\n"),
        (b"            const pins = pinScrollbackSources(this.previousScrollbackSources, sources);\n",
         b"            const pins = pinScrollbackSources(this.previousScrollbackSources, sources, prevViewportTop - (previousOffset ?? 0));\n"),
        (b'''            if (oldLine !== newLine) {
                if (firstChanged === -1) {''',
         b'''            if (oldLine !== newLine) {
                // A streamed answer can become commentary when it calls a
                // tool. Its archived prompt markers are invisible and cannot
                // be changed in place.
                if (i < prevViewportTop && (oldLine.includes(SHELL_MARK) || newLine.includes(SHELL_MARK)) &&
                    withoutShellMarks(oldLine) === withoutShellMarks(newLine)) {
                    newLines[i] = oldLine;
                    continue;
                }
                if (firstChanged === -1) {'''),
        (b'''        if (firstChanged < prevViewportTop) {
            if (preserveScrollback()) return;
''',
         b'''        if (firstChanged < prevViewportTop) {
            if (preserveScrollback()) return;
            if (canKeepArchive && archiveStart === undefined && isStreaming()) {
                const start = findViewportStart(this.previousLines, newLines, prevViewportTop, prevViewportTop, height);
                if (start !== undefined) {
                    this.doRender(scrollbackPins, start);
                    return;
                }
            }
'''),
    )
    for old, new in changes:
        source = replace(source, old, new)
    return source


def keep_archived_cards(source: bytes) -> bytes:
    source = replace(
        source,
        b'import { pinScrollbackSources, prepareScreenFrame } from "./pi-streaming-screen.mjs";',
        b'import { pinScrollbackSources, planScrollbackUpdate, prepareScreenFrame } from "./pi-streaming-screen.mjs";',
    )
    source = replace(source, b"    previousScrollbackSources;\n", b"    previousScrollbackSources;\n    previousArchiveCards;\n")
    source = replace(
        source,
        b"        this.previousScrollbackSources = undefined;\n",
        b"        this.previousScrollbackSources = undefined;\n        this.previousArchiveCards = undefined;\n",
        count=2,
    )
    for indent, count in ((b" " * 12, 3), (b" " * 8, 1)):
        anchor = b"\n" + indent + b"this.previousScrollbackSources = sources;"
        source = replace(
            source, anchor, anchor + b"\n" + indent + b"this.previousArchiveCards = cards;", count=count,
        )
    source = replace(
        source, b"let { lines, chunks, reusedPrefix, sources }", b"let { lines, chunks, reusedPrefix, sources, cards }",
    )
    source = replace(
        source,
        b"""        if (archiveStart !== undefined || previousOffset !== undefined) {
            const expected = prevViewportTop - (previousOffset ?? 0);
            const keep = canKeepArchive && (archiveStart !== undefined || isStreaming() ||
                sameArchivedRows(this.previousLogicalLines, newLines, expected));
            const start = keep ? archiveStart ?? findViewportStart(this.previousLines, newLines, prevViewportTop, expected, height) ?? expected : -1;
            if (start >= 0 && start < newLines.length) {
""",
        b"""        const expected = prevViewportTop - (previousOffset ?? 0);
        const archiveUpdate = canKeepArchive && cards && planScrollbackUpdate(
            this.previousArchiveCards, cards, this.previousLogicalLines ?? this.previousLines, newLines, expected, width);
        if (archiveUpdate || archiveStart !== undefined || previousOffset !== undefined) {
            const keep = canKeepArchive && (archiveUpdate || archiveStart !== undefined || isStreaming() ||
                sameArchivedRows(this.previousLogicalLines, newLines, expected));
            const start = keep ? archiveUpdate?.start ?? archiveStart ??
                findViewportStart(this.previousLines, newLines, prevViewportTop, expected, height) ?? expected : -1;
            if (start >= 0 && start < newLines.length) {
""",
    )
    source = replace(
        source,
        b"""                const offset = prevViewportTop - start;
                this.previousLogicalLines = newLines;
                newLines = this.previousLines.slice(0, prevViewportTop).concat(newLines.slice(start));
""",
        b"""                const notices = this.applyLineResets(archiveUpdate?.notices ?? []);
                // Place the correction immediately after the archived region.
                // Give it enough following rows to become terminal history in
                // this frame, even when the corrected card shrank slightly.
                const from = notices.length ? Math.min(start, Math.max(0, newLines.length - height)) : start;
                const offset = prevViewportTop + notices.length - from;
                this.previousLogicalLines = newLines;
                newLines = this.previousLines.slice(0, prevViewportTop).concat(notices, newLines.slice(from));
""",
    )
    source = replace(source, b"cursorPos.row < start ?", b"cursorPos.row < from ?")
    return replace(
        source,
        br"""        for (let i = firstChanged; i <= renderEnd; i++) {
            if (i > firstChanged)
                buffer += "\r\n";
            const line = newLines[i];
""",
        br"""        // Preserve rows that are already on the physical screen. Keep
        // advancing with CR/LF so appending new rows still scrolls normally.
        const sparsePaint = !heightChanged && !this.previousKittyImageIds.size && !newKittyImageIds.size;
        let paintedRow = firstChanged;
        for (let i = firstChanged; i <= renderEnd; i++) {
            const line = newLines[i];
            if (sparsePaint && i > firstChanged && i < renderEnd && i <= prevViewportBottom &&
                line === this.previousLines[i] && !isImageLine(line)) continue;
            if (i > firstChanged)
                buffer += sparsePaint ? "\r\n".repeat(i - paintedRow) : "\r\n";
            paintedRow = i;
""",
    )
