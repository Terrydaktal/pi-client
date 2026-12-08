"""Browse the saved transcript and support an opt-in recent view on reopen."""

from dataclasses import replace

from pi_precontinuation_patch_types import FilePatch

CODING = "node_modules/@earendil-works/pi-coding-agent/dist/"
INTERACTIVE = CODING + "modes/interactive/interactive-mode.js"
INTERACTIVE_SOURCE = "e4c84f7e3b884533db5a8a6e6b65f34767fb3ade30a2f4213202d99e7ff4d8b6"

ORDER = b'''        // The model receives the summary first. The transcript marks where
        // the checkpoint actually completed, after its retained messages.
        const checkpoint = entries[0];
        const beforeCheckpoint = checkpoint?.type === "compaction" && checkpoint.parentId
            ? entries.findIndex((entry) => entry.id === checkpoint.parentId) : -1;
        const displayEntries = beforeCheckpoint > 0
            ? [...entries.slice(1, beforeCheckpoint + 1), checkpoint, ...entries.slice(beforeCheckpoint + 1)]
            : entries;
'''

HISTORY_HELPERS = r'''// When enabled, large regular-screen reopens paint a bounded tail. The
// history overlay can page through the complete saved transcript.
const FULL_TRANSCRIPT_BYTES = 256 * 1024;
const FULL_TRANSCRIPT_ENTRIES = 320;
const RECENT_TRANSCRIPT_BYTES = 48 * 1024;
const RECENT_TRANSCRIPT_ENTRIES = 48;
const HISTORY_PAGE_BYTES = 128 * 1024;
const HISTORY_PAGE_ENTRIES = 96;

function transcriptOrder(entries) {
    const checkpoint = entries[0];
    const beforeCheckpoint = checkpoint?.type === "compaction" && checkpoint.parentId
        ? entries.findIndex((entry) => entry.id === checkpoint.parentId) : -1;
    return beforeCheckpoint > 0
        ? [...entries.slice(1, beforeCheckpoint + 1), checkpoint, ...entries.slice(beforeCheckpoint + 1)]
        : entries;
}

function transcriptWeight(value, remaining, depth = 0) {
    if (typeof value === "string") {
        if (value.length >= remaining) return remaining;
        // Even an empty rendered row carries terminal styling and a reset.
        let size = Buffer.byteLength(value), newline = -1;
        while (size < remaining && (newline = value.indexOf("\n", newline + 1)) >= 0) size += 12;
        return Math.min(remaining, size);
    }
    if (!value || typeof value !== "object") return Math.min(remaining, 8);
    if (depth === 12) return remaining;
    let size = 1;
    for (const key in value) {
        if (!Object.hasOwn(value, key)) continue;
        size += key.length + 1;
        if (size >= remaining) return remaining;
        size += transcriptWeight(value[key], remaining - size, depth + 1);
        if (size >= remaining) return remaining;
    }
    return size;
}

function startsTranscriptGroup(entry) {
    // Journal metadata and custom annotations may sit between a call and its
    // result. Only an ordinary conversation message can start a new group.
    return entry.type === "message" && entry.message?.role !== "toolResult" && entry.message?.role !== "custom";
}

function firstTranscriptEntry(entries, end, byteLimit, entryLimit, allowLargeGroup = false) {
    let cursor = end, budget = byteLimit + 1;
    while (cursor > 0) {
        let start = cursor - 1;
        // A tool result stays with the assistant call that supplies its card.
        while (start > 0 && !startsTranscriptGroup(entries[start])) start--;
        let left = budget;
        for (let i = start; i < cursor && left > 0; i++) left -= transcriptWeight(entries[i], left);
        if (left <= 0 || end - start > entryLimit) return allowLargeGroup && cursor === end ? start : cursor;
        cursor = start;
        budget = left;
    }
    return 0;
}

function endOfTranscriptPage(entries, start) {
    let end = start, budget = HISTORY_PAGE_BYTES + 1;
    while (end < entries.length) {
        let next = end + 1;
        while (next < entries.length && !startsTranscriptGroup(entries[next])) next++;
        for (let i = end; i < next && budget > 0; i++) budget -= transcriptWeight(entries[i], budget);
        if (budget <= 0 || next - start > HISTORY_PAGE_ENTRIES) return end > start ? end : next;
        end = next;
    }
    return end;
}

class TranscriptHistoryOverlay {
    constructor(mode, entries) {
        this.mode = mode;
        this.entries = entries;
        const recent = mode.transcriptRecentEntryId === undefined ? -1
            : entries.findIndex(entry => entry.id === mode.transcriptRecentEntryId);
        this.end = recent > 0 ? recent : entries.length;
        this.expanded = mode.toolOutputExpanded;
        this.offset = Infinity;
    }
    invalidate() { this.renderedWidth = undefined; }
    open(end, offset, start) {
        this.end = end;
        this.offset = offset;
        this.pageStart = start;
        this.view = undefined;
        this.invalidate();
    }
    render(width) {
        if (!this.view) {
            this.start = this.pageStart ?? firstTranscriptEntry(this.entries, this.end, HISTORY_PAGE_BYTES, HISTORY_PAGE_ENTRIES, true);
            // Reuse the normal card renderers, with private per-page maps so a
            // background tool or receipt still updates the live transcript.
            this.view = Object.assign(Object.create(this.mode), {
                chatContainer: new Container(), pendingTools: new Map(), completedToolCards: new Map(),
                toolOutputExpanded: this.expanded,
            });
            this.view.renderSessionEntries(this.entries.slice(this.start, this.end), {
                transcriptReference: this.entries,
            });
        }
        if (this.renderedWidth !== width) {
            this.rows = this.view.chatContainer.render(width).map(line => line.replace(/\x1b\]133;[ABC]\x07/g, ""));
            this.renderedWidth = width;
        }
        const height = Math.max(1, this.mode.ui.terminal.rows - 3);
        this.limit = Math.max(0, this.rows.length - height);
        this.offset = Math.min(this.limit, this.offset);
        this.step = height;
        const fit = text => TuiLayouts.truncateToWidth(text, width);
        const headline = theme.fg("accent", `Transcript ${this.start + 1}–${this.end} of ${this.entries.length}`);
        const keys = theme.fg("dim", "↑↓ scroll · PgUp/PgDn page · Home/End · Ctrl+O tools · Esc close");
        return [fit(headline), ...this.rows.slice(this.offset, this.offset + height), fit(keys)];
    }
    handleInput(data) {
        const key = name => matchesKey(data, name);
        if (key("escape") || key("ctrl+c")) { this.handle.hide(); return; }
        // The opening frame may be waiting for the terminal to drain.
        if (!this.view) return;
        if (key("up") || key("pageUp")) {
            if (this.offset > 0) this.offset = Math.max(0, this.offset - (key("up") ? 1 : this.step));
            else if (this.start > 0) this.open(this.start, Infinity);
        } else if (key("down") || key("pageDown")) {
            if (this.offset < this.limit) this.offset = Math.min(this.limit, this.offset + (key("down") ? 1 : this.step));
            else if (this.end < this.entries.length) this.open(endOfTranscriptPage(this.entries, this.end), 0, this.end);
        } else if (key("home")) this.open(endOfTranscriptPage(this.entries, 0), 0, 0);
        else if (key("end")) this.open(this.entries.length, Infinity);
        else if (key("ctrl+o")) {
            this.expanded = !this.expanded;
            this.open(this.end, this.offset, this.pageStart);
        } else return;
        this.mode.ui.requestRender();
    }
}

'''.encode()

# Boundary arrays keep the render-only replay and its full branch references
# distinct. The branch and model context always retain all saved entries.
RECENT_TRANSCRIPT_VIEW = '''        const transcript = options.transcriptReference ?? transcriptOrder(entries);
        let displayEntries = options.transcriptReference ? entries : transcript;
        if (!options.transcriptReference && this.ui?.mode === "regular" &&
            (options.populateHistory || this.transcriptHistoryLimited)) {
            const overflow = firstTranscriptEntry(transcript, transcript.length, FULL_TRANSCRIPT_BYTES, FULL_TRANSCRIPT_ENTRIES);
            const start = overflow ? firstTranscriptEntry(transcript, transcript.length, RECENT_TRANSCRIPT_BYTES, RECENT_TRANSCRIPT_ENTRIES) : 0;
            this.transcriptHistoryLimited = start > 0;
            this.transcriptRecentEntryId = start ? transcript[start]?.id : undefined;
            if (start) {
                if (options.populateHistory) {
                    for (let i = 0; i < start; i++) {
                        const message = transcript[i].message;
                        if (message?.role === "user") {
                            const text = this.getUserMessageText(message);
                            if (text) this.editor.addToHistory?.(text);
                        }
                    }
                }
                this.chatContainer.addChild(new Text(theme.fg("dim", "Earlier transcript · /history"), 1, 0));
                displayEntries = transcript.slice(start);
            }
        }
'''.encode()
OLD_HISTORY_HELPERS = HISTORY_HELPERS.replace(
    b"// When enabled, large regular-screen reopens paint a bounded tail. The\n"
    b"// history overlay can page through the complete saved transcript.\n",
    b"// Keep the common small-session view unchanged. For larger saves the regular\n"
    b"// terminal paints a bounded tail and opens older rows in a local overlay.\n",
)


PATCHES = (
    FilePatch(CODING + "core/slash-commands.js", "9c0ec9e616b5577d80ef98632c40ca0332ac6125868e1a981307efc12d29d3a6",
              b'    { name: "tree", description: "Navigate session tree (switch branches)" },\n',
              b'    { name: "history", description: "Browse saved transcript pages" },\n'
              b'    { name: "tree", description: "Navigate session tree (switch branches)" },\n'),
    FilePatch(INTERACTIVE, INTERACTIVE_SOURCE, b"function isCustomSessionEntry(item) {\n",
              HISTORY_HELPERS + b"function isCustomSessionEntry(item) {\n",
              legacy=(OLD_HISTORY_HELPERS + b"function isCustomSessionEntry(item) {\n",)),
    FilePatch(INTERACTIVE, INTERACTIVE_SOURCE, b'            if (text === "/tree") {\n',
              b'''            if (text === "/history") {
                this.editor.setText("");
                this.openTranscriptHistory();
                return;
            }
            if (text === "/tree") {
'''),
    FilePatch(INTERACTIVE, INTERACTIVE_SOURCE, ORDER, RECENT_TRANSCRIPT_VIEW),
    FilePatch(INTERACTIVE, INTERACTIVE_SOURCE,
              b'''            const receipt = entry.qwenToolPrefill;
            if (entry.type === "message" && entry.message.role === "assistant" &&
''',
              b'''            return messages;
        });
        for (const entry of transcript) {
            const receipt = entry.qwenToolPrefill;
            if (entry.type === "message" && entry.message.role === "assistant" &&
'''),
    FilePatch(INTERACTIVE, INTERACTIVE_SOURCE,
              b'''                    if (!Array.isArray(receipt.toolTokens) || receipt.toolTokens.length !== receipt.batchSize) return messages;
                    verified = this.sessionManager.getToolPrefillReceipt({
''',
              b'''                    if (!Array.isArray(receipt.toolTokens) || receipt.toolTokens.length !== receipt.batchSize) continue;
                    if (!receipt.toolTokens.some(row => toolResults.has(row?.toolResultEntryId))) continue;
                    verified = this.sessionManager.getToolPrefillReceipt({
'''),
    FilePatch(INTERACTIVE, INTERACTIVE_SOURCE,
              b'''                            row.toolResultEntryId !== receipt.toolTokens[index].toolResultEntryId)) return messages;
''',
              b'''                            row.toolResultEntryId !== receipt.toolTokens[index].toolResultEntryId)) continue;
'''),
    FilePatch(INTERACTIVE, INTERACTIVE_SOURCE,
              b'''            return messages;
        });
        this.renderSessionItems(items, options, prefillByResult);
''',
              b'''        }
        this.renderSessionItems(items, options, prefillByResult);
'''),
    FilePatch(INTERACTIVE, INTERACTIVE_SOURCE,
              b'''            if (entry.type === "custom" && entry.customType === "qwen-query-prefill-v1") this.applyQueryPrefill(entry.data);
''',
              b'''            if (entry.type === "custom" && entry.customType === "qwen-query-prefill-v1") this.applyQueryPrefill(entry.data);
            if (entry.type === "custom" && ["qwen-context-deleted-block-v1", "qwen-context-restored-block-v1",
                "qwen-radiance-compaction-timing-v1"].includes(entry.customType)) this.addCustomEntryToChat(entry, true);
'''),
    FilePatch(INTERACTIVE, INTERACTIVE_SOURCE, b"    renderInitialMessages() {\n",
              b'''    openTranscriptHistory() {
        const entries = this.sessionManager.getBranch();
        if (!entries.length) {
            this.showStatus("No saved transcript yet");
            return;
        }
        const overlay = new TranscriptHistoryOverlay(this, entries);
        overlay.handle = this.ui.showOverlay(overlay, { width: "100%", maxHeight: "100%", anchor: "center" });
    }
    renderInitialMessages() {
'''),
)


def integrate(patches):
    # Reuse the existing authenticated statement when touching the same replay
    # block. Its previous complete version remains an upgradeable image.
    result = list(patches)
    for change in PATCHES:
        owners = [index for index, patch in enumerate(result)
                  if patch.relative_path == change.relative_path and change.old in patch.new]
        if not owners:
            result.append(change)
            continue
        if len(owners) != 1:
            raise ValueError(f"Ambiguous transcript patch anchor: {change.old.splitlines()[0]!r}")
        index = owners[0]
        prior = result[index]
        result[index] = replace(prior, new=prior.new.replace(change.old, change.new), legacy=(prior.new, *prior.legacy))
    opt_in_view = RECENT_TRANSCRIPT_VIEW.replace(
        b"        if (!options.transcriptReference && this.ui?.mode === \"regular\" &&\n",
        b'        if (process.env.PI_TRANSCRIPT_HISTORY_LIMITED === "1" &&\n'
        b'            !options.transcriptReference && this.ui?.mode === "regular" &&\n',
    )
    for index, patch in enumerate(result):
        if patch.relative_path == INTERACTIVE and RECENT_TRANSCRIPT_VIEW in patch.new:
            result[index] = replace(patch, new=patch.new.replace(RECENT_TRANSCRIPT_VIEW, opt_in_view),
                                    legacy=(patch.new, *patch.legacy))
    return tuple(result)
