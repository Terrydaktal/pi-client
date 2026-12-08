"""Patch the pinned Pi TUI Markdown component to retain append-only rows."""


def _replace(source: bytes, old: bytes, new: bytes) -> bytes:
    if source.count(old) != 1:
        raise ValueError("Pi Markdown source does not match the pinned renderer")
    return source.replace(old, new, 1)


def patch_markdown(source: bytes) -> bytes:
    """Keep Pi's original lexer, token styling and line wrapping on both paths."""
    source = _replace(
        source,
        b'const markdownParser = new Marked();',
        b'''const markdownParser = new Marked();
const renderChunks = Symbol.for("pi.tui.renderChunks");''',
    )
    source = b'import { StreamingMarkdownRows } from "./pi-streaming-markdown.mjs";\n' + source
    source = _replace(
        source,
        b'''    cachedLines;
    constructor''',
        b'''    cachedLines;
    streamingRows;
    standardChunks;
    constructor''',
    )
    source = _replace(
        source,
        b'''    invalidate() {
        this.cachedText = undefined;
        this.cachedWidth = undefined;
        this.cachedLines = undefined;
    }
    render(width) {
        // Check cache''',
        b'''    // Appends are checked when rendered, so replacing or truncating the
    // source also works. setText() explicitly invalidates both caches.
    setStreamingText(text) {
        this.text = text;
    }
    invalidate() {
        this.cachedText = undefined;
        this.cachedWidth = undefined;
        this.cachedLines = undefined;
        this.streamingRows = undefined;
        this.standardChunks = undefined;
        this.defaultStylePrefix = undefined;
    }
    canStreamRows() {
        return this.options.streamingAppend === true && !this.options.transform && this.paddingY === 0;
    }
    [renderChunks](width) {
        if (!this.canStreamRows()) {
            const lines = this.render(width);
            if (this.standardChunks?.lines !== lines) {
                this.standardChunks = { lines, chunks: [Object.freeze(lines.slice())] };
            }
            return this.standardChunks.chunks;
        }
        this.streamingRows ??= new StreamingMarkdownRows(this);
        return this.streamingRows.render(this.text, width);
    }
    render(width) {
        if (this.canStreamRows()) {
            return this[renderChunks](width).flat();
        }
        // Check cache''',
    )
    source = _replace(
        source,
        b'''        // Replace tabs with 3 spaces for consistent rendering
        const normalizedText = text.replace(/\\t/g, "   ");
        // Parse markdown to HTML-like tokens
        const tokens = markdownParser.lexer(normalizedText);
        trimPartialClosingFences(tokens);
        // Convert tokens to styled terminal output''',
        b'''        const result = this.renderMarkdownTokens(this.lexMarkdown(text), width);
        this.cachedText = this.text;
        this.cachedWidth = width;
        this.cachedLines = result;
        return result;
    }
    lexMarkdown(text) {
        const tokens = markdownParser.lexer(text.replace(/\\t/g, "   "));
        trimPartialClosingFences(tokens);
        return tokens;
    }
    renderMarkdownTokens(tokens, width) {
        const contentWidth = Math.max(1, width - this.paddingX * 2);
        // Convert tokens to styled terminal output''',
    )
    source = _replace(
        source,
        b'''        // Combine top padding, content, and bottom padding
        const result = emptyLines.concat(contentLines, emptyLines);
        // Update cache
        this.cachedText = this.text;
        this.cachedWidth = width;
        this.cachedLines = result;
        return result.length > 0 ? result : [""];''',
        b'''        // Combine top padding, content, and bottom padding
        const result = emptyLines.concat(contentLines, emptyLines);
        return result.length > 0 ? result : [""];''',
    )

    return patch_scrollback_table_widths(patch_streaming_transform(source))


def patch_streaming_transform(source: bytes) -> bytes:
    """Preserve width-dependent Mermaid output while caching its rendered rows."""
    return _replace(
        source,
        b"""        return this.streamingRows.render(this.text, width);""",
        b"""        if (!this.options.streamingTransform) return this.streamingRows.render(this.text, width);
        if (this.cachedText !== this.text || this.cachedWidth !== width) {
            const availableWidth = Math.max(1, width - this.paddingX * 2);
            this.transformedStreamingText = this.options.streamingTransform(this.text, availableWidth);
            this.cachedText = this.text;
            this.cachedWidth = width;
        }
        return this.streamingRows.render(this.transformedStreamingText, width);""",
    )


def patch_scrollback_table_widths(source: bytes) -> bytes:
    """Allow the main screen to retain widths from an archived table header."""
    source = _replace(
        source,
        b"        this.standardChunks = undefined;\n",
        b"        this.standardChunks = undefined;\n        this.scrollbackTableRender = undefined;\n",
    )
    source = _replace(
        source,
        b"    renderMarkdownTokens(tokens, width) {",
        b'''    renderScrollbackTables(text, width, columnWidths) {
        const previous = this.scrollbackTableRender;
        if (previous?.text === text && previous.width === width && previous.columnWidths === columnWidths) {
            return previous;
        }
        const contentWidth = Math.max(1, width - this.paddingX * 2);
        const transform = this.canStreamRows() ? this.options.streamingTransform : this.options.transform;
        const tokens = this.lexMarkdown(transform?.(text, contentWidth) ?? text);
        const tables = new Map();
        const rows = Object.freeze(this.renderMarkdownTokens(tokens, width, { columnWidths, tables }));
        this.scrollbackTableRender = { text, width, columnWidths, tables, rows };
        return this.scrollbackTableRender;
    }
    renderMarkdownTokens(tokens, width, scrollbackTables) {''',
    )
    source = _replace(
        source,
        b"        const renderedLines = [];\n        for (let i = 0; i < tokens.length; i++) {",
        b'''        const renderedLines = [];
        const tableStarts = scrollbackTables && new Map();
        for (let i = 0; i < tokens.length; i++) {''',
    )
    source = _replace(
        source,
        b"            const tokenLines = this.renderToken(token, contentWidth, nextToken?.type);",
        br'''            let tokenLines;
            if (scrollbackTables && token.type === "table") {
                const key = `${i}:${token.raw.split("\n", 2).join("\n")}`;
                const layout = { widths: scrollbackTables.columnWidths?.get(key) };
                tokenLines = this.renderTable(token, contentWidth, nextToken?.type, undefined, layout);
                if (layout.widths) {
                    scrollbackTables.tables.set(key, layout);
                    tableStarts.set(renderedLines.length, layout);
                }
            } else {
                tokenLines = this.renderToken(token, contentWidth, nextToken?.type);
            }''',
    )
    source = _replace(
        source,
        b"        for (const line of renderedLines) {\n",
        b'''        for (let index = 0; index < renderedLines.length; index++) {
            const line = renderedLines[index];
            const layout = tableStarts?.get(index);
            if (layout) layout.row = this.paddingY + wrappedLines.length;
''',
    )
    source = _replace(
        source,
        b"    renderTable(token, availableWidth, nextTokenType, styleContext) {",
        b"    renderTable(token, availableWidth, nextTokenType, styleContext, scrollbackLayout) {",
    )
    return _replace(
        source,
        b"        // Render top border\n",
        b'''        if (scrollbackLayout) {
            const retained = scrollbackLayout.widths;
            if (retained?.length === numCols && retained.reduce((total, width) => total + width, 0) <= availableForCells) {
                columnWidths = retained;
            }
            scrollbackLayout.widths = columnWidths;
        }
        // Render top border
''',
    )
