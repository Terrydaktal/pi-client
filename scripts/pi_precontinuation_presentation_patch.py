"""Pi status, editor, markdown, and chat card rendering changes."""


from dataclasses import replace

from pi_precontinuation_patch_types import FilePatch

ASSISTANT_RENDERER = "node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/assistant-message.js"
ASSISTANT_RENDERER_PREIMAGE = "9214a98070719bca4d4162510c95627d61dda8850fe22071905a63a477f575a8"
INTERACTIVE_RENDERER = "node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js"


# Termux resets its native scroll offset when new output arrives or the IME
# resizes the view. Keep the ordinary Pi document inside one remote viewport.
TERMUX_MOSH_VIEWPORT_PATCHES = (
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/core/settings-manager.js",
        preimage_sha256="c6e42331bcced8f2ab06c01e78ce77229773c44d7c0fa501fc497b4eb51c6c52",
        old=b'''    getTuiMode() {
        return this.settings.tuiMode === "fullscreen" ? "fullscreen" : "regular";
''',
        new=b'''    usesTermuxMoshViewport() {
        return this.settings.tuiMode === undefined && process.env.MOSH_NATIVE_TERMUX === "1" &&
            !process.env.TMUX && !process.env.STY && !process.env.ZELLIJ;
    }
    getTuiMode() {
        return this.settings.tuiMode === "fullscreen" || this.usesTermuxMoshViewport() ? "fullscreen" : "regular";
''',
    ),
    *(FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js",
        preimage_sha256="e4c84f7e3b884533db5a8a6e6b65f34767fb3ade30a2f4213202d99e7ff4d8b6",
        old=old, new=new,
    ) for old, new in (
        (b"        const tuiMode = options.tuiMode ?? this.settingsManager.getTuiMode();",
         b'''        const tuiMode = options.tuiMode ?? this.settingsManager.getTuiMode();
        this.termuxMoshViewport = options.tuiMode === undefined && this.settingsManager.usesTermuxMoshViewport();'''),
        (b'''        if (TuiLayouts.isViewportTUI(tui)) {
            if (!this.fullscreenLayoutRoot)''',
         b'''        // The implicit scroll view includes the editor and footer, like the regular Pi document.
        if (TuiLayouts.isViewportTUI(tui) && !this.termuxMoshViewport) {
            if (!this.fullscreenLayoutRoot)'''),
        (b"        this.mountInteractiveTui(nextUi, components);",
         b'''        this.termuxMoshViewport = false;
        this.mountInteractiveTui(nextUi, components);'''),
        (b'''        this.renderer = createInteractiveTui({
            tuiMode,''',
         b'''        this.renderer = createInteractiveTui({
            tuiMode,
            termuxMoshViewport: this.termuxMoshViewport,'''),
        (b'''        return new TuiAltScreen(terminal, options.showHardwareCursor, options.logDirectory, {''',
         b'''        return new TuiAltScreen(terminal, options.showHardwareCursor, options.logDirectory, {
            termuxMoshViewport: options.termuxMoshViewport,'''),
    )),
    *(FilePatch(
        relative_path="node_modules/@earendil-works/pi-tui/dist/tui-alt-screen.js",
        preimage_sha256="ba91af10ad497538d730b6aaabb77d43cc0ad8b2e73154c42c17cbfdaadee11e",
        old=old, new=new,
    ) for old, new in (
        (b'import { isKeyRelease } from "./keys.js";', b'import { isKeyRelease, matchesKey } from "./keys.js";'),
        (b'        this.wheelScrollLines = Math.max(1, Math.floor(options.wheelScrollLines ?? 1));',
         b'''        this.termuxMosh = process.env.MOSH_NATIVE_TERMUX === "1" &&
            !process.env.TMUX && !process.env.STY && !process.env.ZELLIJ;
        this.wheelScrollLines = Math.max(1, Math.floor(options.wheelScrollLines ?? (this.termuxMosh ? 5 : 1)));'''),
        (b"        const mouseSequence = process.env.TMUX !== undefined ||",
         b'''        // Mosh forwards one mouse mode. Termux handles 1002, but ignores 1003.
        const mouseSequence = this.termuxMosh || process.env.TMUX !== undefined ||'''),
        (b'''        if (keybindings.matches(data, "tui.altScreen.pageUp")) {''',
         b'''        if (this.termuxMosh) {
            const page = matchesKey(data, "shift+pageUp") ? -1 : matchesKey(data, "shift+pageDown") ? 1 : 0;
            if (page) {
                if (!isRelease) this.scrollBy(page * Math.max(1, this.getPrimaryScrollView().viewportHeight - 2));
                return { consume: true };
            }
            // At the live prompt, Home and End still edit a nonempty draft.
            if (this.isFollowingOutput && (matchesKey(data, "home") || matchesKey(data, "end")) &&
                this.focusedComponent?.getText?.()) return undefined;
        }
        if (keybindings.matches(data, "tui.altScreen.pageUp")) {'''),
        (b"        this.mouseEnabled = options.mouse ?? true;",
         b'''        this.mouseEnabled = options.mouse ?? true;
        this.reportMoshReadingAnchor = this.termuxMosh && options.termuxMoshViewport === true &&
            process.env.MOSH_VIEWPORT_ANCHOR === "1";'''),
        (b'${ENTER_ALT_SCREEN}${DISABLE_AUTOWRAP}', br'${ENTER_ALT_SCREEN}${this.reportMoshReadingAnchor ? "\x1b[>3;0+z" : ""}${DISABLE_AUTOWRAP}'),
        (b'${ENABLE_AUTOWRAP}${END_SYNCHRONIZED_OUTPUT}', br'${ENABLE_AUTOWRAP}${this.reportMoshReadingAnchor ? "\x1b[>3;0+z" : ""}${END_SYNCHRONIZED_OUTPUT}'),
        (b"        buffer += END_SYNCHRONIZED_OUTPUT;",
         br'''        if (this.reportMoshReadingAnchor) {
            // In this mode every row belongs to one scroll view. A height-only shrink
            // keeps its top row while detached. Fixed overlays and gestures can move it.
            const anchored = !this.layoutRoot && !this.implicitScrollView.isFollowingEnd &&
                !this.hasOverlayEntries && !this.activeSearch && !this.flashes.entries.length &&
                !this.scrollbarDrag && !this.selectionPressActive && !this.getSelectionBounds() &&
                !screen.some(isImageLine);
            buffer += anchored ? "\x1b[>3;1+z" : "\x1b[>3;0+z";
        }
        buffer += END_SYNCHRONIZED_OUTPUT;'''),
    )),
)


RETRY_STATUS_PATCHES = (
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/status-indicator.js",
        preimage_sha256="17ab1d377df099d69f4a4404b8a36dc1f060d0f73dd21a9f258c8ab465e1a21b",
        old=b"""        const retryMessage = (seconds) => `Retrying (${attempt}/${maxAttempts}) in ${seconds}s... (${keyText("app.interrupt")} to cancel)`;
""",
        new=b"""        const retryMessage = (seconds) =>
            `Retrying (${attempt}/${maxAttempts}) in ${seconds}s... (${keyText("app.interrupt")} to cancel)`;
""",
        legacy=(b"""        const retryMessage = (seconds) => [
            `Retrying (${attempt}/${maxAttempts}) in ${seconds}s... (${keyText("app.interrupt")} to cancel)`,
            `   \\u203a Retry backoff: ${seconds}s remaining`,
            "   \\u00b7 Send next request: waiting",
            "   \\u00b7 Scheduler admission: if needed",
            "   \\u00b7 Check reusable context: waiting",
            "   \\u00b7 Find and load cached context: if needed",
            "   \\u00b7 Prompt prefill: if needed",
            "   \\u00b7 Await first model output: waiting",
        ].join("\\n");
""",),
    ),
)


WORKING_AND_COMPACTION_STATUS_PATCHES = (
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js",
        preimage_sha256="e4c84f7e3b884533db5a8a6e6b65f34767fb3ade30a2f4213202d99e7ff4d8b6",
        old=b"""            setWorkingMessage: (message) => {
                this.workingMessage = message;
                if (this.activeStatusIndicator?.kind === "working") {
                    this.activeStatusIndicator.setMessage(message ?? this.defaultWorkingMessage);
                }
            },
""",
        new=b"""            setWorkingMessage: (message) => {
                this.workingMessage = message;
                if (this.activeStatusIndicator?.kind === "working") {
                    this.activeStatusIndicator.setMessage(message ?? this.defaultWorkingMessage);
                }
                else if (this.activeStatusIndicator?.kind === "compaction" && message !== undefined) {
                    // Extension compaction progress belongs to the existing
                    // spinner. compaction_end owns disposal and Escape cleanup;
                    // clearing the override must not stop an ongoing compaction.
                    this.activeStatusIndicator.setMessage(message);
                }
                else if (this.activeStatusIndicator === undefined && message !== undefined &&
                    this.workingVisible && this.session.isStreaming) {
                    // A compaction can end between provider requests in one tool
                    // loop. That continuation has no new agent_start event, so
                    // restore the ordinary working indicator when progress resumes.
                    this.showStatusIndicator(new WorkingStatusIndicator(this.ui, message, this.workingIndicatorOptions));
                }
            },
""",
        legacy=(b"""            setWorkingMessage: (message) => {
                this.workingMessage = message;
                if (this.activeStatusIndicator?.kind === "working") {
                    this.activeStatusIndicator.setMessage(message ?? this.defaultWorkingMessage);
                }
                else if (this.activeStatusIndicator?.kind === "compaction" && message !== undefined) {
                    // Extension compaction progress belongs to the existing
                    // spinner. compaction_end owns disposal and Escape cleanup;
                    // clearing the override must not stop an ongoing compaction.
                    this.activeStatusIndicator.setMessage(message);
                }
            },
""",),
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js",
        preimage_sha256="e4c84f7e3b884533db5a8a6e6b65f34767fb3ade30a2f4213202d99e7ff4d8b6",
        old=b"""                else if (event.result) {
                    this.chatContainer.clear();
                    this.rebuildChatFromMessages();
                    this.addMessageToChat(createCompactionSummaryMessage(event.result.summary, event.result.tokensBefore, new Date().toISOString()));
                    this.footer.invalidate();
                }
""",
        new=b"""                else if (event.result) {
                    this.rebuildChatFromMessages();
                    this.footer.invalidate();
                }
""",
        legacy=(b"""                else if (event.result) {
                    this.chatContainer.clear();
                    this.rebuildChatFromMessages();
                    const message = createCompactionSummaryMessage(event.result.summary, event.result.tokensBefore, new Date().toISOString());
                    const elapsedMs = event.result.details?.elapsedMs;
                    if (Number.isSafeInteger(elapsedMs) && elapsedMs >= 0) {
                        message.elapsedMs = elapsedMs;
                    }
                    this.addMessageToChat(message);
                    this.footer.invalidate();
                }
""",),
    ),
)


COMPACTION_TRANSCRIPT_PATCHES = tuple(
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js",
        preimage_sha256="e4c84f7e3b884533db5a8a6e6b65f34767fb3ade30a2f4213202d99e7ff4d8b6",
        old=old,
        new=new,
    )
    for old, new in (
        (b'''import { KeybindingsManager } from "../../core/keybindings.js";
import { createCompactionSummaryMessage } from "../../core/messages.js";
import { defaultModelPerProvider, findExactModelReferenceMatch, resolveModelScopeFromModels, } from "../../core/model-resolver.js";
''', b'''import { KeybindingsManager } from "../../core/keybindings.js";
import { defaultModelPerProvider, findExactModelReferenceMatch, resolveModelScopeFromModels, } from "../../core/model-resolver.js";
'''),
        (b'''                const component = new CompactionSummaryMessageComponent(message, this.getMarkdownThemeWithSettings());
                component.setExpanded(this.toolOutputExpanded);
''', b'''                const component = new CompactionSummaryMessageComponent(message, this.getMarkdownThemeWithSettings());
                component.compactionEntryId = message.compactionEntryId;
                component.setExpanded(this.toolOutputExpanded);
'''),
    )
)


def render_compaction_at_checkpoint(patch: FilePatch) -> FilePatch:
    updated = patch.new.replace(
        b'''        const items = entries.flatMap((entry) => {
            if (entry.type === "custom") return [entry];
            const messages = sessionEntryToContextMessages(entry);
''',
        b'''        // The model receives the summary first. The transcript marks where
        // the checkpoint actually completed, after its retained messages.
        const checkpoint = entries[0];
        const beforeCheckpoint = checkpoint?.type === "compaction" && checkpoint.parentId
            ? entries.findIndex((entry) => entry.id === checkpoint.parentId) : -1;
        const displayEntries = beforeCheckpoint > 0
            ? [...entries.slice(1, beforeCheckpoint + 1), checkpoint, ...entries.slice(beforeCheckpoint + 1)]
            : entries;
        const items = displayEntries.flatMap((entry) => {
            if (entry.type === "custom") return [entry];
            const messages = sessionEntryToContextMessages(entry);
            if (entry.type === "compaction") {
                messages[0].compactionEntryId = entry.id;
                messages[0].elapsedMs = entry.details?.elapsedMs;
            }
''',
    ).replace(
        b"                    if (component instanceof CompactionSummaryMessageComponent) {\n",
        b"""                    if (component instanceof CompactionSummaryMessageComponent &&
                        component.compactionEntryId === timing.compactionEntryId) {
""",
    )
    return replace(patch, new=updated, legacy=(patch.new, *patch.legacy)) if updated != patch.new else patch


def show_milliseconds_in_chat(patch: FilePatch) -> FilePatch:
    updated = patch.new.replace(
        b'''        const elapsed = metrics.elapsedMs < 60000
            ? `${(metrics.elapsedMs / 1000).toFixed(1)}s`
''',
        b'''        const elapsed = metrics.elapsedMs < 1000
            ? `${Math.round(metrics.elapsedMs)}ms`
            : metrics.elapsedMs < 60000
                ? `${(metrics.elapsedMs / 1000).toFixed(1)}s`
''',
    ).replace(
        b'''            : `${Math.floor(metrics.elapsedMs / 60000)}m ${Math.floor(metrics.elapsedMs % 60000 / 1000)}s`;
''',
        b'''                : `${Math.floor(metrics.elapsedMs / 60000)}m ${Math.floor(metrics.elapsedMs % 60000 / 1000)}s`;
''',
    ).replace(
        b'''            ? elapsedMs < 60000
                ? `${(elapsedMs / 1000).toFixed(1)}s`
                : `${Math.floor(elapsedMs / 60000)}m ${Math.floor((elapsedMs % 60000) / 1000)}s`
''',
        b'''            ? elapsedMs < 1000
                ? `${elapsedMs}ms`
                : elapsedMs < 60000
                    ? `${(elapsedMs / 1000).toFixed(1)}s`
                    : `${Math.floor(elapsedMs / 60000)}m ${Math.floor((elapsedMs % 60000) / 1000)}s`
''',
    )
    if updated == patch.new:
        return patch
    return replace(patch, new=updated, legacy=(patch.new, *patch.legacy))


COMPACTION_EDITOR_AND_SUMMARY_PATCHES = (
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js",
        preimage_sha256="e4c84f7e3b884533db5a8a6e6b65f34767fb3ade30a2f4213202d99e7ff4d8b6",
        old=b"""            case "compaction_end": {
                if (this.settingsManager.getShowTerminalProgress()) {
""",
        new=b"""            case "compaction_end": {
                this.protectCompactionDraft();
                const key = this.sessionManager?.getSessionFile?.() ?? this.sessionManager?.getSessionId?.();
                globalThis[Symbol.for("coherence.pi.stock-compaction.sessions")]?.get(key)?.finish();
                if (this.settingsManager.getShowTerminalProgress()) {
""",
        legacy=(b"""            case "compaction_end": {
                this.protectCompactionDraft();
                if (this.settingsManager.getShowTerminalProgress()) {
""",),
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js",
        preimage_sha256="e4c84f7e3b884533db5a8a6e6b65f34767fb3ade30a2f4213202d99e7ff4d8b6",
        old=b"""    // UI helpers
    // =========================================================================
    clearEditor() {
        this.editor.setText("");
        this.ui.requestRender();
    }
""",
        new=b"""    // UI helpers
    // =========================================================================
    protectCompactionDraft() {
        this.releaseCompactionDraftGuard?.();
        const editor = this.editor;
        if (!editor?.getText() || !this.ui.addInputListener) {
            return;
        }
        // Keep the current editor itself, including its cursor, undo history and
        // paste buffers. Completion redraws and deferred cleanup may not clear
        // unsent input, including when typing continues after compaction. Clears
        // during keyboard handling remain intentional; async completion callbacks
        // run after that scope closes. Emptying the draft releases protection.
        // Nothing is copied to session history, diagnostics or the filesystem.
        const ownSetText = Object.getOwnPropertyDescriptor(editor, "setText");
        const setText = editor.setText;
        let handlingInput = false;
        let active = true;
        const guardedSetText = function (text) {
            if (text === "" && this.getText() !== "" && !handlingInput) {
                return;
            }
            return setText.call(this, text);
        };
        editor.setText = guardedSetText;
        let unsubscribe;
        const release = () => {
            if (!active) return;
            active = false;
            unsubscribe?.();
            if (editor.setText === guardedSetText) {
                if (ownSetText) Object.defineProperty(editor, "setText", ownSetText);
                else delete editor.setText;
            }
            if (this.releaseCompactionDraftGuard === release) {
                this.releaseCompactionDraftGuard = undefined;
            }
        };
        this.releaseCompactionDraftGuard = release;
        unsubscribe = this.ui.addInputListener(() => {
            handlingInput = true;
            queueMicrotask(() => {
                handlingInput = false;
                if (active && editor.getText() === "") release();
            });
        });
    }
    clearEditor() {
        this.editor.setText("");
        this.ui.requestRender();
    }
""",
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js",
        preimage_sha256="e4c84f7e3b884533db5a8a6e6b65f34767fb3ade30a2f4213202d99e7ff4d8b6",
        old=b"""    resetExtensionUI() {
        if (this.extensionSelector) {
""",
        new=b"""    resetExtensionUI() {
        this.releaseCompactionDraftGuard?.();
        if (this.extensionSelector) {
""",
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js",
        preimage_sha256="e4c84f7e3b884533db5a8a6e6b65f34767fb3ade30a2f4213202d99e7ff4d8b6",
        old=b"""    setCustomEditorComponent(factory) {
        this.editorComponentFactory = factory;
""",
        new=b"""    setCustomEditorComponent(factory) {
        this.releaseCompactionDraftGuard?.();
        this.editorComponentFactory = factory;
""",
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js",
        preimage_sha256="e4c84f7e3b884533db5a8a6e6b65f34767fb3ade30a2f4213202d99e7ff4d8b6",
        old=b"""    async handleOpenExternalEditor() {
        const editorCmd = this.settingsManager.getExternalEditorCommand();
""",
        new=b"""    async handleOpenExternalEditor() {
        this.releaseCompactionDraftGuard?.();
        const editorCmd = this.settingsManager.getExternalEditorCommand();
""",
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js",
        preimage_sha256="e4c84f7e3b884533db5a8a6e6b65f34767fb3ade30a2f4213202d99e7ff4d8b6",
        old=b"""    stop(fullscreenExitOutput = this.settingsManager.getFullscreenExitOutput()) {
        this.disposeActiveSelector();
""",
        new=b"""    stop(fullscreenExitOutput = this.settingsManager.getFullscreenExitOutput()) {
        this.releaseCompactionDraftGuard?.();
        this.disposeActiveSelector();
""",
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/compaction-summary-message.js",
        preimage_sha256="87d366e0c6864cb969e9059ff437ebc7d103b0ab5b3f6ce8b9ec7249e99fd19a",
        old=b"""    updateDisplay() {
        this.clear();
        const tokenStr = this.message.tokensBefore.toLocaleString();
        const label = theme.fg("customMessageLabel", `\\x1b[1m[compaction]\\x1b[22m`);
        this.addChild(new Text(label, 0, 0));
        this.addChild(new Spacer(1));
        if (this.expanded) {
            const header = `**Compacted from ${tokenStr} tokens**\\n\\n`;
            this.addChild(new Markdown(header + this.message.summary, 0, 0, this.markdownTheme, {
                color: (text) => theme.fg("customMessageText", text),
            }));
        }
        else {
            this.addChild(new Text(theme.fg("customMessageText", `Compacted from ${tokenStr} tokens (`) +
                theme.fg("dim", keyText("app.tools.expand")) +
                theme.fg("customMessageText", " to expand)"), 0, 0));
        }
    }
""",
        new=b"""    setElapsedMs(elapsedMs) {
        if (!Number.isSafeInteger(elapsedMs) || elapsedMs < 0) {
            return;
        }
        this.message.elapsedMs = elapsedMs;
        this.updateDisplay();
    }
    updateDisplay() {
        this.clear();
        const tokenStr = this.message.tokensBefore.toLocaleString();
        const elapsedMs = this.message.elapsedMs;
        const elapsed = Number.isSafeInteger(elapsedMs) && elapsedMs >= 0
            ? elapsedMs < 60000
                ? `${(elapsedMs / 1000).toFixed(1)}s`
                : `${Math.floor(elapsedMs / 60000)}m ${Math.floor((elapsedMs % 60000) / 1000)}s`
            : undefined;
        const timing = elapsed ? ` in ${elapsed}` : "";
        const label = theme.fg("customMessageLabel", `\\x1b[1m[compaction]\\x1b[22m`);
        this.addChild(new Text(label, 0, 0));
        this.addChild(new Spacer(1));
        if (this.expanded) {
            const header = `**Compacted from ${tokenStr} tokens${timing}**\\n\\n`;
            this.addChild(new Markdown(header + this.message.summary, 0, 0, this.markdownTheme, {
                color: (text) => theme.fg("customMessageText", text),
            }));
        }
        else {
            this.addChild(new Text(theme.fg("customMessageText", `Compacted from ${tokenStr} tokens${timing} (`) +
                theme.fg("dim", keyText("app.tools.expand")) +
                theme.fg("customMessageText", " to expand)"), 0, 0));
        }
    }
""",
    ),
)
COMPACTION_EDITOR_AND_SUMMARY_PATCHES = tuple(
    show_milliseconds_in_chat(patch) for patch in COMPACTION_EDITOR_AND_SUMMARY_PATCHES
)


INTERRUPTED_STREAM_PRESENTATION_PATCHES = (
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/assistant-message.js",
        preimage_sha256="9214a98070719bca4d4162510c95627d61dda8850fe22071905a63a477f575a8",
        old=b"""        else if (!hasToolCalls) {
            if (message.stopReason === "aborted") {
""",
        new=b"""        else if (message.stopReason === "aborted" && message.provider === "qwen-r9700" &&
            message.api === "openai-completions" &&
            message.model === "qwen3.8-27b-uncensored-mxfp4-public-snapshot-candidate" &&
            message.errorMessage === "Interrupted for automatic context compaction.") {
            this.contentContainer.addChild(new Spacer(1));
            this.contentContainer.addChild(new Text(theme.fg("dim", message.errorMessage), this.outputPad, 0));
        }
        else if (!hasToolCalls) {
            if (message.stopReason === "aborted") {
""",
    ),
)


def allow_builtin_thinking_cache(patch: FilePatch) -> FilePatch:
    old = b"const incremental = this.markdownTransformers.length === 0;"
    if old not in patch.new:
        return patch
    new = b'const incremental = streamingMarkdownMode(this.markdownTransformers, "assistant-thinking") !== undefined;'
    return replace(patch, new=patch.new.replace(old, new), legacy=(*patch.legacy, patch.new))


ASSISTANT_STREAMING_PATCHES = (
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/assistant-message.js",
        preimage_sha256="9214a98070719bca4d4162510c95627d61dda8850fe22071905a63a477f575a8",
        old=b"""    isStreaming = false;
    constructor(message,""",
        new=b"""    isStreaming = false;
    thinkingMarkdown = new Map();
    thinkingFirstChunks = new WeakMap();
    constructor(message,""",
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/assistant-message.js",
        preimage_sha256="9214a98070719bca4d4162510c95627d61dda8850fe22071905a63a477f575a8",
        old=b"""    updateContent(message, isStreaming = this.isStreaming) {
        this.lastMessage = message;
        this.isStreaming = isStreaming;
""",
        new=b"""    [Symbol.for("pi.tui.renderChunks")](width) {
        const renderChunks = this.contentContainer[Symbol.for("pi.tui.renderChunks")];
        if (!renderChunks) return [this.render(width)];
        const chunks = renderChunks.call(this.contentContainer, width).filter((rows) => rows.length > 0);
        if (this.hasToolCalls || chunks.length === 0) return chunks;
        if (chunks.length === 1) {
            const rows = chunks[0].slice();
            rows[0] = OSC133_ZONE_START + rows[0];
            rows[rows.length - 1] = OSC133_ZONE_END + OSC133_ZONE_FINAL + rows[rows.length - 1];
            return [rows];
        }
        // A completed prefix retains its identity through the OSC 133 decoration.
        // The final marker belongs to the changing tail.
        const first = chunks[0];
        let decorated = this.thinkingFirstChunks.get(first);
        if (!decorated) {
            const rows = first.slice();
            rows[0] = OSC133_ZONE_START + rows[0];
            decorated = Object.freeze(rows);
            if (Object.isFrozen(first)) this.thinkingFirstChunks.set(first, decorated);
        }
        chunks[0] = decorated;
        const last = chunks[chunks.length - 1].slice();
        last[last.length - 1] = OSC133_ZONE_END + OSC133_ZONE_FINAL + last[last.length - 1];
        chunks[chunks.length - 1] = last;
        return chunks;
    }
    updateContent(message, isStreaming = this.isStreaming) {
        this.lastMessage = message;
        this.isStreaming = isStreaming;
        const previousThinking = this.thinkingMarkdown;
        this.thinkingMarkdown = new Map();
""",
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/assistant-message.js",
        preimage_sha256="9214a98070719bca4d4162510c95627d61dda8850fe22071905a63a477f575a8",
        old=b"""            else if (content.type === "thinking") {
                const thinkingBlocks = [];
""",
        new=b"""            else if (content.type === "thinking") {
                const thinkingStart = i;
                const thinkingBlocks = [];
""",
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/assistant-message.js",
        preimage_sha256="9214a98070719bca4d4162510c95627d61dda8850fe22071905a63a477f575a8",
        old=b"""                    // Render each run of thinking blocks as one Markdown section.
                    this.contentContainer.addChild(new Markdown(thinkingBlocks.join("\\n\\n"), this.outputPad, 0, this.markdownTheme, {
                        color: (text) => theme.fg("thinkingText", text),
                        italic: true,
                    }, {
                        transform: createMarkdownTransform("assistant-thinking", this.isStreaming, this.markdownTransformers),
                    }));
""",
        new=b"""                    const text = thinkingBlocks.join("\\n\\n");
                    const incremental = this.markdownTransformers.length === 0;
                    let component = incremental ? previousThinking.get(thinkingStart) : undefined;
                    if (component?.paddingX === this.outputPad && component.setStreamingText) {
                        component.setStreamingText(text);
                    } else {
                        component = new Markdown(text, this.outputPad, 0, this.markdownTheme, {
                            color: (text) => theme.fg("thinkingText", text),
                            italic: true,
                        }, incremental ? {
                            streamingAppend: true,
                        } : {
                            transform: createMarkdownTransform("assistant-thinking", this.isStreaming, this.markdownTransformers),
                        });
                    }
                    if (incremental) this.thinkingMarkdown.set(thinkingStart, component);
                    this.contentContainer.addChild(component);
""",
    ),
)


MERMAID = "node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/mermaid.js"
MERMAID_PATCHES = (
    FilePatch(
        relative_path=MERMAID,
        preimage_sha256="da9ebc988b4fbda381f886acda210e4efeb0a894701fe630e1cbd7f0b5bd8bb7",
        old=b"""export function createMermaidMarkdownTransformer(options) {
    return (markdown, context) => {
""",
        new=b"""export function createMermaidMarkdownTransformer(options) {
    const transform = (markdown, context) => {
""",
    ),
    FilePatch(
        relative_path=MERMAID,
        preimage_sha256="da9ebc988b4fbda381f886acda210e4efeb0a894701fe630e1cbd7f0b5bd8bb7",
        old=b"""            .join("");
    };
}
""",
        new=br"""            .join("");
    };
    builtinModes.set(transform, options.getMode);
    return transform;
}
const builtinModes = new WeakMap();
export function streamingMarkdownMode(transformers, source) {
    if (transformers.length === 0) return "plain";
    if (transformers.length !== 1 || !builtinModes.has(transformers[0])) return undefined;
    if (source === "assistant-thinking" || builtinModes.get(transformers[0])() !== "streaming") return "plain";
    return "mermaid";
}
export function streamingMermaidTransform(transform) {
    return (text, width) => {
        // Marked reassembles the raw paragraphs, ATX headings and blank separators
        // byte-for-byte for this subset. Other syntax runs the exact transformer.
        const plain = !/[\r\t]|(?:^|\n)(?!$|\n|\p{L}|#{1,6} )/u.test(text);
        return plain ? text : transform(text, width);
    };
}
""",
    ),
)


ASSISTANT_MARKDOWN_PATCHES = tuple(
    FilePatch(relative_path=ASSISTANT_RENDERER,
              preimage_sha256=ASSISTANT_RENDERER_PREIMAGE,
              old=old, new=new)
    for old, new in (
        (b'import { createMarkdownTransform } from "./markdown-transform.js";\n',
         (b'import { createMarkdownTransform } from "./markdown-transform.js";\n'
         b'import { streamingMarkdownMode, streamingMermaidTransform } from "./mermaid.js";\n')),
        (b"        // Clear content container\n",
         b"""        const previousText = this.streamingTextBlocks;
        const textMode = isStreaming ? streamingMarkdownMode(this.markdownTransformers, "assistant") : undefined;
        this.streamingTextBlocks = textMode === undefined ? undefined : new Map();
        // Clear content container
"""),
        (b"""                this.contentContainer.addChild(new Markdown(content.text.trim(), this.outputPad, 0, this.markdownTheme, undefined, {
                    transform: createMarkdownTransform("assistant", this.isStreaming, this.markdownTransformers),
                }));
""",
         b"""                const text = content.text.trim();
                let component = previousText?.get(i);
                if (this.streamingTextBlocks && component?.paddingX === this.outputPad && component.options.streamMode === textMode) {
                    component.setStreamingText(text);
                } else {
                    const transform = createMarkdownTransform("assistant", this.isStreaming, this.markdownTransformers);
                    const options = textMode === undefined ? { transform } : {
                        streamingAppend: true, streamMode: textMode,
                        streamingTransform: textMode === "mermaid" ? streamingMermaidTransform(transform) : undefined,
                    };
                    component = new Markdown(text, this.outputPad, 0, this.markdownTheme, undefined, options);
                }
                this.streamingTextBlocks?.set(i, component);
                this.contentContainer.addChild(component);
"""),
    )
)


def add_response_block_rendering(patch: FilePatch) -> FilePatch:
    if patch.relative_path != ASSISTANT_RENDERER:
        return patch
    updated = patch.new
    for old, new in (
        (b"        this.thinkingMarkdown = new Map();\n",
         b"""        this.thinkingMarkdown = new Map();
        const radiance = message.provider === "qwen-r9700";
        const answerBg = radiance ? answerBackground : undefined;
        const thinkingBg = radiance ? thinkingBackground : undefined;
        const responseMetrics = radiance ? message.qwenResponseMetrics : undefined;
        const blockMetrics = new Map();
        if (Array.isArray(responseMetrics?.blocks)) {
            for (const block of responseMetrics.blocks) {
                if (Number.isSafeInteger(block?.index) && block.index >= 0 &&
                    block.index < message.content.length && validResponseMetrics(block)) {
                    blockMetrics.set(block.index, block);
                }
            }
        }
"""),
        (b"                            italic: true,\n",
         b"                            italic: true,\n                            bgColor: thinkingBg,\n"),
        (b"                    component = new Markdown(text, this.outputPad, 0, this.markdownTheme, undefined, options);\n",
         b"""                    const style = answerBg ? { bgColor: answerBg } : undefined;
                    component = new Markdown(text, this.outputPad, 0, this.markdownTheme, style, options);
"""),
        (b"                this.streamingTextBlocks?.set(i, component);\n                this.contentContainer.addChild(component);\n",
         b"""                this.streamingTextBlocks?.set(i, component);
                this.contentContainer.addChild(component);
                this.addResponseMetrics(blockMetrics.get(i), answerBg);
"""),
        (b"                const thinkingBlocks = [];\n",
         b"""                const thinkingBlocks = [];
                const thinkingMetrics = [];
"""),
    ):
        if old in updated:
            updated = updated.replace(old, new)
    if updated == patch.new:
        return patch
    return replace(patch, new=updated, legacy=(patch.new, *patch.legacy))


def join_response_blocks(patch: FilePatch) -> FilePatch:
    if patch.relative_path != ASSISTANT_RENDERER:
        return patch
    updated = patch.new.replace(b"        if (total) this.contentContainer.addChild(new Spacer(1));\n", b"")
    updated = updated.replace(
        b"this.addResponseMetrics(responseMetrics?.total, undefined, true);",
        b"this.addResponseMetrics(responseMetrics?.total, answerBg, true);",
    )
    if updated == patch.new:
        return patch
    return replace(patch, new=updated, legacy=(patch.new, *patch.legacy))


def pad_response_blocks(patch: FilePatch) -> FilePatch:
    if patch.relative_path != ASSISTANT_RENDERER:
        return patch
    updated = patch.new
    for old, new in (
        (b'const thinkingBackground = responseBackground("toolPendingBg", 0.35, 232, 255);\n',
         b'''const thinkingBackground = responseBackground("toolPendingBg", 0.35, 232, 255);
function responsePadding(background) {
    let width, paint, rows;
    return {
        render(columns) {
            const color = background("");
            if (columns !== width || color !== paint) {
                width = columns;
                paint = color;
                rows = Object.freeze([background(" ".repeat(columns))]);
            }
            return rows;
        },
    };
}
// Separate padding rows keep the Markdown's incremental rendering enabled.
const answerPadding = responsePadding(answerBackground);
const thinkingPadding = responsePadding(thinkingBackground);
'''),
        (b'        this.contentContainer.addChild(new Text(theme.fg("muted", label), this.outputPad, 0, background));\n',
         b'''        this.contentContainer.addChild(background === thinkingBackground ? thinkingPadding : answerPadding);
        this.contentContainer.addChild(new Text(theme.fg("muted", label), this.outputPad, 0, background));
'''),
        (b"        const responseMetrics = radiance ? message.qwenResponseMetrics : undefined;\n",
         b"""        const responseMetrics = radiance ? message.qwenResponseMetrics : undefined;
        const total = isStreaming ? undefined : responseMetrics?.total;
        const lastAnswer = validResponseMetrics(total)
            ? message.content.findLastIndex((block) => block.type === "text" && block.text.trim()) : -1;
"""),
        (b"""                this.streamingTextBlocks?.set(i, component);
                this.contentContainer.addChild(component);
                this.addResponseMetrics(blockMetrics.get(i), answerBg);
""",
         b"""                this.streamingTextBlocks?.set(i, component);
                if (radiance) this.contentContainer.addChild(answerPadding);
                this.contentContainer.addChild(component);
                this.addResponseMetrics(blockMetrics.get(i), answerBg);
                if (i === lastAnswer) this.addResponseMetrics(total, answerBg, true);
                if (radiance) this.contentContainer.addChild(answerPadding);
"""),
        (b"                if (hasVisibleContentAfter) {\n",
         b"""                if (radiance) this.contentContainer.addChild(thinkingPadding);
                if (hasVisibleContentAfter) {
"""),
        (b"""        if (!isStreaming && hasVisibleContent) this.addResponseMetrics(responseMetrics?.total, answerBg, true);
        // Check if incomplete/failed - show after partial content.
""",
         b"        // Show incomplete or failed response notices after the rendered blocks.\n"),
    ):
        updated = updated.replace(old, new)
    if updated == patch.new:
        return patch
    return replace(patch, new=updated, legacy=(patch.new, *patch.legacy))


def swap_response_backgrounds(patch: FilePatch) -> FilePatch:
    answer = b'const answerBackground = responseBackground("customMessageBg", 0.5, 233, 254);'
    thinking = b'const thinkingBackground = responseBackground("toolPendingBg", 0.35, 232, 255);'
    if patch.relative_path != ASSISTANT_RENDERER or thinking not in patch.new:
        return patch
    black = br'''(text) => {
    const color = theme.getColorMode() === "truecolor" ? "\x1b[48;2;0;0;0m" : "\x1b[48;5;16m";
    return `${color}${text}\x1b[49m`;
};'''
    previous = patch.new.replace(thinking, b"const thinkingBackground = " + black)
    updated = patch.new.replace(answer, b"const answerBackground = " + black).replace(
        thinking, answer.replace(b"answerBackground", b"thinkingBackground", 1)
    )
    return replace(patch, new=updated, legacy=(previous, patch.new, *patch.legacy))


def label_response_timing(patch: FilePatch) -> FilePatch:
    old = b'''        const label = `${total ? "Total" : "Took"} ${elapsed} (${units})`;
        this.contentContainer.addChild(background === thinkingBackground ? thinkingPadding : answerPadding);
'''
    if patch.relative_path != ASSISTANT_RENDERER or old not in patch.new:
        return patch
    new = b'''        const reasoning = background === thinkingBackground;
        const kind = total ? "Total" : reasoning ? "Reasoning" : "Answer";
        const label = `${kind} ${elapsed} (${units})`;
        this.contentContainer.addChild(reasoning ? thinkingPadding : answerPadding);
'''
    return replace(patch, new=patch.new.replace(old, new), legacy=(patch.new, *patch.legacy))


def label_commentary(patch: FilePatch) -> FilePatch:
    if patch.relative_path != ASSISTANT_RENDERER:
        return patch
    updated = patch.new
    for old, new in (
        (b"    addResponseMetrics(metrics, background, total = false) {\n",
         b"    addResponseMetrics(metrics, background, kind) {\n"),
        (b'''        const units = `${!total || metrics.estimated ? "~" : ""}${tokens} tok`;
        const reasoning = background === thinkingBackground;
        const kind = total ? "Total" : reasoning ? "Reasoning" : "Answer";
''',
         b'''        const units = `${kind !== "Total" || metrics.estimated ? "~" : ""}${tokens} tok`;
        const reasoning = background === thinkingBackground;
'''),
        (b"        const total = isStreaming ? undefined : responseMetrics?.total;\n",
         b'''        const hasToolCalls = message.content.some((block) => block.type === "toolCall");
        const total = isStreaming ? undefined : responseMetrics?.total;
'''),
        (b"""                this.addResponseMetrics(blockMetrics.get(i), answerBg);
                if (i === lastAnswer) this.addResponseMetrics(total, answerBg, true);
""",
         b'''                this.addResponseMetrics(blockMetrics.get(i), answerBg, hasToolCalls ? "Commentary" : "Answer");
                if (i === lastAnswer) this.addResponseMetrics(total, answerBg, "Total");
'''),
        (b"                    this.addResponseMetrics({ elapsedMs, tokens }, thinkingBg);\n",
         b'                    this.addResponseMetrics({ elapsedMs, tokens }, thinkingBg, "Reasoning");\n'),
    ):
        updated = updated.replace(old, new)
    if updated == patch.new:
        return patch
    return replace(patch, new=updated, legacy=(patch.new, *patch.legacy))


def label_turn_totals(patch: FilePatch) -> FilePatch:
    old = b'        const label = `${kind} ${elapsed} (${units})`;\n'
    if patch.relative_path != ASSISTANT_RENDERER or old not in patch.new:
        return patch
    new = """        let counts = units;
        if (kind === "Total") {
            counts += " generated";
            if (Number.isSafeInteger(metrics.prefilledTokens) && metrics.prefilledTokens >= 0) {
                const prefilled = metrics.prefilledTokens.toLocaleString("en-GB");
                counts += ` · ${metrics.prefillEstimated ? "~" : ""}${prefilled} tok prefilled`;
            }
        }
        const label = `${kind} ${elapsed} (${counts})`;
""".encode()
    return replace(patch, new=patch.new.replace(old, new), legacy=(patch.new, *patch.legacy))


def render_exact_response_counts(patch: FilePatch) -> FilePatch:
    if patch.relative_path != ASSISTANT_RENDERER:
        return patch
    updated = patch.new.replace(
        b'        const units = `${kind !== "Total" || metrics.estimated ? "~" : ""}${tokens} tok`;\n',
        b'''        const estimated = kind === "Total" ? metrics.estimated : metrics.exact !== true;
        const units = `${estimated ? "~" : ""}${tokens} tok`;
''',
    ).replace(
        b'                    this.addResponseMetrics({ elapsedMs, tokens }, thinkingBg, "Reasoning");\n',
        b'''                    const exact = thinkingMetrics.every((item) => item.exact === true);
                    this.addResponseMetrics({ elapsedMs, tokens, exact }, thinkingBg, "Reasoning");
''',
    )
    if updated == patch.new:
        return patch
    return replace(patch, new=updated, legacy=(patch.new, *patch.legacy))


def trim_finished_turn_padding(patch: FilePatch) -> FilePatch:
    old = b'''                if (i === lastAnswer) this.addResponseMetrics(total, answerBg, "Total");
                if (radiance) this.contentContainer.addChild(answerPadding);
'''
    if patch.relative_path != ASSISTANT_RENDERER or old not in patch.new:
        return patch
    new = b'''                if (i === lastAnswer) {
                    // The next message or the editor already supplies its own padding.
                    this.addResponseMetrics(total, answerBg, "Total");
                } else if (radiance) this.contentContainer.addChild(answerPadding);
'''
    return replace(patch, new=patch.new.replace(old, new), legacy=(patch.new, *patch.legacy))


def mark_streaming_scrollback_sources(patch: FilePatch) -> FilePatch:
    if patch.relative_path != ASSISTANT_RENDERER:
        return patch
    updated = patch.new
    for old, new in (
        (b"    addResponseMetrics(metrics, background, kind) {\n",
         b'''    markScrollbackSource(component, block, text, streaming) {
        if (!streaming && !this.scrollbackSourceKeys) return;
        this.scrollbackSourceKeys ??= new Map();
        let key = this.scrollbackSourceKeys.get(block);
        if (!key) {
            key = {};
            this.scrollbackSourceKeys.set(block, key);
        }
        component[Symbol.for("pi.tui.scrollbackSource")] = { key, text, streaming };
    }
    addResponseMetrics(metrics, background, kind) {
'''),
        (b"                this.streamingTextBlocks?.set(i, component);\n",
         b'''                this.streamingTextBlocks?.set(i, component);
                this.markScrollbackSource(component, `answer:${i}`, text, isStreaming);
'''),
        (b"                    if (incremental) this.thinkingMarkdown.set(thinkingStart, component);\n",
         b'''                    if (incremental) this.thinkingMarkdown.set(thinkingStart, component);
                    this.markScrollbackSource(component, `thinking:${thinkingStart}`, text, isStreaming);
'''),
    ):
        updated = updated.replace(old, new)
    if updated == patch.new:
        return patch
    return replace(patch, new=updated, legacy=(patch.new, *patch.legacy))


def format_combined_turn_total(patch: FilePatch) -> FilePatch:
    old = """        let counts = units;
        if (kind === "Total") {
            counts += " generated";
            if (Number.isSafeInteger(metrics.prefilledTokens) && metrics.prefilledTokens >= 0) {
                const prefilled = metrics.prefilledTokens.toLocaleString("en-GB");
                counts += ` · ${metrics.prefillEstimated ? "~" : ""}${prefilled} tok prefilled`;
            }
        }
        const label = `${kind} ${elapsed} (${counts})`;
""".encode()
    if patch.relative_path != ASSISTANT_RENDERER or old not in patch.new:
        return patch
    new = """        let label = `${kind} ${elapsed} · ${units}`;
        if (kind === "Total") {
            const prefilled = metrics.prefilledTokens;
            const combined = Number.isSafeInteger(prefilled) && prefilled >= 0 ? metrics.tokens + prefilled : undefined;
            if (Number.isSafeInteger(combined)) {
                const total = `${metrics.estimated || metrics.prefillEstimated ? "~" : ""}${combined.toLocaleString("en-GB")}`;
                const generated = `${estimated ? "~" : ""}${tokens}`;
                const prefillCount = `${metrics.prefillEstimated ? "~" : ""}${prefilled.toLocaleString("en-GB")}`;
                label = `Total ${elapsed} · ${total} tok (${generated} generated · ${prefillCount} prefilled)`;
            } else {
                label = `Total ${elapsed} · ${units} generated`;
            }
        }
""".encode()
    previous = new.replace("${elapsed} · ${units}`".encode(), b"${elapsed} (${units})`", 1)
    # The formatting can already be installed without scrollback tracking.
    formatted_legacy = tuple(variant.replace(old, new) for variant in patch.legacy if old in variant)
    return replace(patch, new=patch.new.replace(old, new),
                   legacy=(patch.new.replace(old, previous), patch.new, *formatted_legacy, *patch.legacy))


ASSISTANT_METRIC_PATCHES = tuple(
    FilePatch(relative_path=ASSISTANT_RENDERER, preimage_sha256=ASSISTANT_RENDERER_PREIMAGE,
              old=old, new=new, legacy=tuple(legacy))
    for old, new, *legacy in (
        (b'const OSC133_ZONE_FINAL = "\\x1b]133;C\\x07";\n',
         br'''const OSC133_ZONE_FINAL = "\x1b]133;C\x07";
function softenResponseBackground(ansi, strength, darkIndex, lightIndex) {
    const rgb = /^\x1b\[48;2;(\d+);(\d+);(\d+)m$/.exec(ansi);
    if (rgb) {
        const [r, g, b] = rgb.slice(1).map(Number);
        const base = (0.2126 * r + 0.7152 * g + 0.0722 * b) >= 128 ? 255 : 0;
        const blend = (channel) => Math.round(base + (channel - base) * strength);
        return `\x1b[48;2;${blend(r)};${blend(g)};${blend(b)}m`;
    }
    const indexed = /^\x1b\[48;5;(\d+)m$/.exec(ansi);
    if (!indexed || Number(indexed[1]) < 16) return ansi;
    const index = Number(indexed[1]);
    const cube = [0, 95, 135, 175, 215, 255];
    const offset = index - 16;
    const light = index >= 232
        ? index >= 244
        : (0.2126 * cube[Math.floor(offset / 36)] + 0.7152 * cube[Math.floor(offset / 6) % 6] + 0.0722 * cube[offset % 6]) >= 128;
    return `\x1b[48;5;${light ? lightIndex : darkIndex}m`;
}
function responseBackground(color, strength, darkIndex, lightIndex) {
    let source;
    let background;
    return (text) => {
        const ansi = theme.getBgAnsi(color);
        if (ansi !== source) {
            source = ansi;
            background = softenResponseBackground(ansi, strength, darkIndex, lightIndex);
        }
        return `${background}${text}\x1b[49m`;
    };
}
const answerBackground = responseBackground("customMessageBg", 0.5, 233, 254);
const thinkingBackground = responseBackground("toolPendingBg", 0.35, 232, 255);
function validResponseMetrics(metrics) {
    return Number.isFinite(metrics?.elapsedMs) && metrics.elapsedMs >= 0 &&
        Number.isSafeInteger(metrics.tokens) && metrics.tokens >= 0;
}
''',
         b'''const OSC133_ZONE_FINAL = "\\x1b]133;C\\x07";
const answerBackground = (text) => theme.bg("customMessageBg", text);
const thinkingBackground = (text) => theme.bg("toolPendingBg", text);
function validResponseMetrics(metrics) {
    return Number.isFinite(metrics?.elapsedMs) && metrics.elapsedMs >= 0 &&
        Number.isSafeInteger(metrics.tokens) && metrics.tokens >= 0;
}
'''),
        (b"    render(width) {\n",
         b"""    addResponseMetrics(metrics, background, total = false) {
        if (!validResponseMetrics(metrics)) return;
        const elapsed = metrics.elapsedMs < 60000
            ? `${(metrics.elapsedMs / 1000).toFixed(1)}s`
            : `${Math.floor(metrics.elapsedMs / 60000)}m ${Math.floor(metrics.elapsedMs % 60000 / 1000)}s`;
        const tokens = metrics.tokens.toLocaleString("en-GB");
        const units = `${!total || metrics.estimated ? "~" : ""}${tokens} tok`;
        const label = `${total ? "Total" : "Took"} ${elapsed} (${units})`;
        if (total) this.contentContainer.addChild(new Spacer(1));
        this.contentContainer.addChild(new Text(theme.fg("muted", label), this.outputPad, 0, background));
    }
    render(width) {
"""),
        (b"                        thinkingBlocks.push(thinking);\n",
         b"""                        thinkingBlocks.push(thinking);
                        thinkingMetrics.push(blockMetrics.get(i));
"""),
        (b'                    this.contentContainer.addChild(new Text(theme.italic(theme.fg("thinkingText", this.hiddenThinkingLabel)), this.outputPad, 0));\n',
         b'                    this.contentContainer.addChild(new Text(theme.italic(theme.fg("thinkingText", this.hiddenThinkingLabel)), this.outputPad, 0, thinkingBg));\n'),
        (b"                if (hasVisibleContentAfter) {\n",
         b"""                if (thinkingMetrics.every(Boolean)) {
                    const elapsedMs = thinkingMetrics.reduce((sum, item) => sum + item.elapsedMs, 0);
                    const tokens = thinkingMetrics.reduce((sum, item) => sum + item.tokens, 0);
                    this.addResponseMetrics({ elapsedMs, tokens }, thinkingBg);
                }
                if (hasVisibleContentAfter) {
"""),
        (b"        // Check if incomplete/failed - show after partial content.\n",
         b"""        if (!isStreaming && hasVisibleContent) this.addResponseMetrics(responseMetrics?.total, undefined, true);
        // Check if incomplete/failed - show after partial content.
"""),
    )
)


ASSISTANT_SPACING_PATCHES = tuple(
    FilePatch(relative_path=ASSISTANT_RENDERER, preimage_sha256=ASSISTANT_RENDERER_PREIMAGE,
              old=old, new=new)
    for old, new in (
        (b"    invalidate() {\n",
         b'''    get endsWithTurnTotal() {
        const message = this.lastMessage;
        return !this.isStreaming && !this.hasToolCalls && message?.provider === "qwen-r9700" &&
            message.stopReason === "stop" && validResponseMetrics(message.qwenResponseMetrics?.total) &&
            message.content.findLast((block) => (block.type === "text" && block.text.trim()) ||
                (block.type === "thinking" && block.thinking.trim()))?.type === "text";
    }
    invalidate() {
'''),
        (b"        if (hasVisibleContent) {\n            this.contentContainer.addChild(new Spacer(1));\n",
         b"        if (hasVisibleContent && !radiance) {\n            this.contentContainer.addChild(new Spacer(1));\n"),
        (b"                const hasVisibleContentAfter = message.content\n",
         b"                const hasVisibleContentAfter = !radiance && message.content\n"),
        (b"                if (this.hideThinkingBlock) {\n",
         b"""                if (radiance) this.contentContainer.addChild(thinkingPadding);
                if (this.hideThinkingBlock) {
"""),
        (b'''        // Length stops can happen before a tool call is complete, so surface them here too.
        const hasToolCalls = message.content.some((c) => c.type === "toolCall");
        this.hasToolCalls = hasToolCalls;
''',
         b'''        // Length stops can happen before a tool call is complete, so surface them here too.
        this.hasToolCalls = hasToolCalls;
'''),
    )
)


def render_deleted_context_blocks(patch: FilePatch) -> FilePatch:
    updated = patch.new
    if patch.relative_path == ASSISTANT_RENDERER:
        for old, new in (
            (b"function softenResponseBackground(ansi, strength, darkIndex, lightIndex) {\n",
             br'''const deletedContextStyle = Symbol("pi.deletedContextStyle");
export function markDeletedContext(component) {
    if (component[deletedContextStyle]) return;
    component[deletedContextStyle] = true;
    const styleRows = (rows) => {
        const style = `${theme.getFgAnsi("error")}\x1b[9m`;
        return rows.map(line => {
            if (line.includes("\x1b_G") || line.includes("\x1b]1337;File=")) return line;
            // Keep padding, background colors and OSC hyperlinks. Apply the
            // deletion style to each text span after any embedded ANSI reset.
            return line.replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))|[^\x1b]+/g, span =>
                span.startsWith("\x1b") ? span : span.replace(/\S(?:.*\S)?/u, text => `${style}${text}\x1b[29;39m`));
        });
    };
    if (component instanceof Markdown && component.canStreamRows()) {
        const renderChunks = Symbol.for("pi.tui.renderChunks");
        const render = component[renderChunks].bind(component);
        component[renderChunks] = width => render(width).map(styleRows);
    } else {
        const render = component.render.bind(component);
        component.render = width => styleRows(render(width));
    }
}
function softenResponseBackground(ansi, strength, darkIndex, lightIndex) {
'''),
            (b"    markScrollbackSource(component, block, text, streaming) {\n",
             b'''    markContextDeleted(index) {
        this.contextDeletedBlocks ??= new Set();
        if (this.contextDeletedBlocks.has(index)) return;
        this.contextDeletedBlocks.add(index);
        this.updateContent(this.lastMessage);
    }
    markScrollbackSource(component, block, text, streaming) {
'''),
            (b"                const thinkingStart = i;\n",
             b'''                const thinkingStart = i;
                const deleted = this.contextDeletedBlocks?.has(thinkingStart) === true;
'''),
            (b"                this.markScrollbackSource(component, `answer:${i}`, text, isStreaming);\n",
             b'''                this.markScrollbackSource(component, `answer:${i}`, text, isStreaming);
                if (this.contextDeletedBlocks?.has(i)) markDeletedContext(component);
'''),
            (b"                    this.markScrollbackSource(component, `thinking:${thinkingStart}`, text, isStreaming);\n",
             b'''                    this.markScrollbackSource(component, `thinking:${thinkingStart}`, text, isStreaming);
                    if (deleted) markDeletedContext(component);
'''),
            (b'''                    this.contentContainer.addChild(new Text(theme.italic(theme.fg("thinkingText", this.hiddenThinkingLabel)), this.outputPad, 0, thinkingBg));
''',
             b'''                    const placeholder = new Text(theme.italic(theme.fg("thinkingText", this.hiddenThinkingLabel)), this.outputPad, 0, thinkingBg);
                    if (deleted) markDeletedContext(placeholder);
                    this.contentContainer.addChild(placeholder);
'''),
        ):
            updated = updated.replace(old, new)
    elif patch.old.startswith(b"    addCustomEntryToChat(entry) {\n"):
        updated = updated.replace(
            b"    addCustomEntryToChat(entry) {\n",
            b'''    addCustomEntryToChat(entry) {
        if (entry.customType === "qwen-context-deleted-block-v1") {
            const marker = entry.data;
            if (marker?.version !== 1 || typeof marker.entryId !== "string" ||
                !Number.isSafeInteger(marker.blockIndex) || marker.blockIndex < 0) return;
            const target = this.sessionManager.getEntry(marker.entryId);
            if (target?.type !== "message" || target.message.role !== "assistant") return;
            const block = target.message.content[marker.blockIndex];
            const children = this.chatContainer.children;
            const index = children.findLastIndex(component =>
                component instanceof AssistantMessageComponent && component.lastMessage === target.message);
            if (index < 0) return;
            if (block?.type === "text" || block?.type === "thinking") {
                children[index].markContextDeleted(marker.blockIndex);
            } else if (block?.type === "toolCall") {
                for (let i = index + 1; i < children.length; i++) {
                    const card = children[i];
                    if (card instanceof AssistantMessageComponent) break;
                    if (card instanceof ToolExecutionComponent && card.toolCallId === block.id) {
                        markDeletedContext(card);
                        break;
                    }
                }
            }
            return;
        }
''',
        )
    if updated == patch.new:
        return patch
    return replace(patch, new=updated, legacy=(patch.new, *patch.legacy))


DELETED_CONTEXT_PATCHES = (
    FilePatch(
        relative_path=ASSISTANT_RENDERER,
        preimage_sha256=ASSISTANT_RENDERER_PREIMAGE,
        old=b'''                    if (thinkingContent.type !== "thinking") {
''',
        new=b'''                    if (thinkingContent.type !== "thinking" ||
                        deleted !== (this.contextDeletedBlocks?.has(i) === true)) {
''',
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js",
        preimage_sha256="e4c84f7e3b884533db5a8a6e6b65f34767fb3ade30a2f4213202d99e7ff4d8b6",
        old=b'import { AssistantMessageComponent } from "./components/assistant-message.js";\n',
        new=b'import { AssistantMessageComponent, markDeletedContext } from "./components/assistant-message.js";\n',
    ),
)


def highlight_deleted_context_background(patch: FilePatch) -> FilePatch:
    updated = patch.new
    if patch.relative_path == ASSISTANT_RENDERER:
        for old, new in (
            (br'''export function markDeletedContext(component) {
    if (component[deletedContextStyle]) return;
    component[deletedContextStyle] = true;
    const styleRows = (rows) => {
        const style = `${theme.getFgAnsi("error")}\x1b[9m`;
        return rows.map(line => {
            if (line.includes("\x1b_G") || line.includes("\x1b]1337;File=")) return line;
            // Keep padding, background colors and OSC hyperlinks. Apply the
            // deletion style to each text span after any embedded ANSI reset.
            return line.replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))|[^\x1b]+/g, span =>
                span.startsWith("\x1b") ? span : span.replace(/\S(?:.*\S)?/u, text => `${style}${text}\x1b[29;39m`));
        });
    };
''',
             br'''function deletedContextBackground() {
    const light = softenResponseBackground(theme.getBgAnsi("userMessageBg"), 0, 16, 255);
    if (theme.getColorMode() === "truecolor") {
        return light === "\x1b[48;2;255;255;255m" ? "\x1b[48;2;255;214;217m" : "\x1b[48;2;71;22;26m";
    }
    return light === "\x1b[48;5;255m" ? "\x1b[48;5;224m" : "\x1b[48;5;52m";
}
export function markDeletedContext(component) {
    if (component[deletedContextStyle]) return;
    component[deletedContextStyle] = true;
    const styleRows = (rows) => {
        const background = deletedContextBackground();
        return rows.map(line => {
            if (!line || line.includes("\x1b_G") || line.includes("\x1b]1337;File=")) return line;
            // Reapply the background after embedded ANSI styles, preserving
            // foreground colors, hyperlinks, and unstruck padding.
            const styled = line.replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))|[^\x1b]+/g, span =>
                span.startsWith("\x1b") ? span : background + span.replace(/\S(?:.*\S)?/u, text => `\x1b[9m${text}\x1b[29m`));
            return styled + "\x1b[49m";
        });
    };
'''),
            (b"const thinkingPadding = responsePadding(thinkingBackground);\n",
             br'''const thinkingPadding = responsePadding(thinkingBackground);
const deletedPadding = responsePadding(text => deletedContextBackground() + text + "\x1b[49m");
'''),
            (b"    addResponseMetrics(metrics, background, kind) {\n",
             b"    addResponseMetrics(metrics, background, kind, deleted = false) {\n"),
            (b'''        this.contentContainer.addChild(reasoning ? thinkingPadding : answerPadding);
        this.contentContainer.addChild(new Text(theme.fg("muted", label), this.outputPad, 0, background));
''',
             b'''        this.contentContainer.addChild(deleted ? deletedPadding : reasoning ? thinkingPadding : answerPadding);
        const footer = new Text(theme.fg("muted", label), this.outputPad, 0, background);
        if (deleted) markDeletedContext(footer);
        this.contentContainer.addChild(footer);
'''),
            (b'''                if (this.contextDeletedBlocks?.has(i)) markDeletedContext(component);
                if (radiance) this.contentContainer.addChild(answerPadding);
''',
             b'''                const deleted = this.contextDeletedBlocks?.has(i) === true;
                if (deleted) markDeletedContext(component);
                if (radiance) this.contentContainer.addChild(deleted ? deletedPadding : answerPadding);
'''),
            (b'                this.addResponseMetrics(blockMetrics.get(i), answerBg, hasToolCalls ? "Commentary" : "Answer");\n',
             b'                this.addResponseMetrics(blockMetrics.get(i), answerBg, hasToolCalls ? "Commentary" : "Answer", deleted);\n'),
            (b"                } else if (radiance) this.contentContainer.addChild(answerPadding);\n",
             b"                } else if (radiance) this.contentContainer.addChild(deleted ? deletedPadding : answerPadding);\n"),
            (b'                    this.addResponseMetrics({ elapsedMs, tokens, exact }, thinkingBg, "Reasoning");\n',
             b'                    this.addResponseMetrics({ elapsedMs, tokens, exact }, thinkingBg, "Reasoning", deleted);\n'),
            (b"                if (radiance) this.contentContainer.addChild(thinkingPadding);\n",
             b"                if (radiance) this.contentContainer.addChild(deleted ? deletedPadding : thinkingPadding);\n"),
        ):
            updated = updated.replace(old, new)
    elif patch.old.startswith(b"    addCustomEntryToChat(entry) {\n"):
        updated = updated.replace(
            b'''            if (target?.type !== "message" || target.message.role !== "assistant") return;
            const block = target.message.content[marker.blockIndex];
            const children = this.chatContainer.children;
''',
            b'''            if (target?.type !== "message") return;
            const children = this.chatContainer.children;
            if (target.message.role === "user" && marker.blockIndex === 0) {
                for (const component of children) {
                    if (component.userMessageSource === target.message) markDeletedContext(component);
                }
                return;
            }
            if (target.message.role !== "assistant") return;
            const block = target.message.content[marker.blockIndex];
''',
        )
    if updated == patch.new:
        return patch
    return replace(patch, new=updated, legacy=(patch.new, *patch.legacy))


def hide_inexact_response_tokens(patch: FilePatch) -> FilePatch:
    if patch.relative_path != ASSISTANT_RENDERER:
        return patch
    updated = patch.new
    for old, new in (
        (b'''function validResponseMetrics(metrics) {
    return Number.isFinite(metrics?.elapsedMs) && metrics.elapsedMs >= 0 &&
        Number.isSafeInteger(metrics.tokens) && metrics.tokens >= 0;
}
''',
         b'''function validResponseMetrics(metrics) {
    return Number.isFinite(metrics?.elapsedMs) && metrics.elapsedMs >= 0;
}
function validResponseTokenCount(tokens) {
    return Number.isSafeInteger(tokens) && tokens >= 0;
}
'''),
        ('''        const tokens = metrics.tokens.toLocaleString("en-GB");
        const estimated = kind === "Total" ? metrics.estimated : metrics.exact !== true;
        const units = `${estimated ? "~" : ""}${tokens} tok`;
        const reasoning = background === thinkingBackground;
        let label = `${kind} ${elapsed} · ${units}`;
        if (kind === "Total") {
            const prefilled = metrics.prefilledTokens;
            const combined = Number.isSafeInteger(prefilled) && prefilled >= 0 ? metrics.tokens + prefilled : undefined;
            if (Number.isSafeInteger(combined)) {
                const total = `${metrics.estimated || metrics.prefillEstimated ? "~" : ""}${combined.toLocaleString("en-GB")}`;
                const generated = `${estimated ? "~" : ""}${tokens}`;
                const prefillCount = `${metrics.prefillEstimated ? "~" : ""}${prefilled.toLocaleString("en-GB")}`;
                label = `Total ${elapsed} · ${total} tok (${generated} generated · ${prefillCount} prefilled)`;
            } else {
                label = `Total ${elapsed} · ${units} generated`;
            }
        }
'''.encode(),
         '''        const reasoning = background === thinkingBackground;
        let label = `${kind} ${elapsed}`;
        if (kind === "Total") {
            const generated = !metrics.estimated && validResponseTokenCount(metrics.tokens) ? metrics.tokens : undefined;
            const prefilled = !metrics.prefillEstimated && validResponseTokenCount(metrics.prefilledTokens)
                ? metrics.prefilledTokens : undefined;
            const combined = generated + prefilled;
            if (validResponseTokenCount(combined)) {
                label += ` · ${combined.toLocaleString("en-GB")} tok (${generated.toLocaleString("en-GB")} generated · ${prefilled.toLocaleString("en-GB")} prefilled)`;
            } else {
                if (generated !== undefined) label += ` · ${generated.toLocaleString("en-GB")} tok generated`;
                if (prefilled !== undefined) label += ` · ${prefilled.toLocaleString("en-GB")} tok prefilled`;
            }
        } else if (metrics.exact === true && validResponseTokenCount(metrics.tokens)) {
            label += ` · ${metrics.tokens.toLocaleString("en-GB")} tok`;
        }
'''.encode()),
        (b'''                    const tokens = thinkingMetrics.reduce((sum, item) => sum + item.tokens, 0);
                    const exact = thinkingMetrics.every((item) => item.exact === true);
''',
         b'''                    const exact = thinkingMetrics.every((item) => item.exact === true && validResponseTokenCount(item.tokens));
                    const tokens = exact ? thinkingMetrics.reduce((sum, item) => sum + item.tokens, 0) : undefined;
'''),
    ):
        updated = updated.replace(old, new)
    if updated == patch.new:
        return patch
    return replace(patch, new=updated, legacy=(patch.new, *patch.legacy))


def allow_restoring_deleted_context(patch: FilePatch) -> FilePatch:
    updated = patch.new
    if patch.relative_path == ASSISTANT_RENDERER:
        for old, new in (
            (b'''export function markDeletedContext(component) {
    if (component[deletedContextStyle]) return;
    component[deletedContextStyle] = true;
''',
             b'''export function markDeletedContext(component, deleted = true) {
    if (!deleted) {
        component[deletedContextStyle]?.();
        return;
    }
    if (component[deletedContextStyle]) return;
'''),
            (b'''    if (component instanceof Markdown && component.canStreamRows()) {
        const renderChunks = Symbol.for("pi.tui.renderChunks");
        const render = component[renderChunks].bind(component);
        component[renderChunks] = width => render(width).map(styleRows);
    } else {
        const render = component.render.bind(component);
        component.render = width => styleRows(render(width));
    }
''',
             b'''    const method = component instanceof Markdown && component.canStreamRows()
        ? Symbol.for("pi.tui.renderChunks") : "render";
    const render = component[method];
    const ownMethod = Object.hasOwn(component, method);
    component[method] = width => {
        const rows = render.call(component, width);
        return method === "render" ? styleRows(rows) : rows.map(styleRows);
    };
    component[deletedContextStyle] = () => {
        if (ownMethod) component[method] = render;
        else delete component[method];
        delete component[deletedContextStyle];
    };
'''),
            (b'''    markContextDeleted(index) {
        this.contextDeletedBlocks ??= new Set();
        if (this.contextDeletedBlocks.has(index)) return;
        this.contextDeletedBlocks.add(index);
''',
             b'''    setContextBlockDeleted(index, deleted) {
        if (deleted === (this.contextDeletedBlocks?.has(index) === true)) return;
        this.contextDeletedBlocks ??= new Set();
        if (deleted) this.contextDeletedBlocks.add(index);
        else this.contextDeletedBlocks.delete(index);
'''),
        ):
            updated = updated.replace(old, new)
    elif patch.old.startswith(b"    addCustomEntryToChat(entry) {\n"):
        for old, new in (
            (b'''        if (entry.customType === "qwen-context-deleted-block-v1") {
            const marker = entry.data;
''',
             b'''        const deleted = entry.customType === "qwen-context-deleted-block-v1";
        if (deleted || entry.customType === "qwen-context-restored-block-v1") {
            const marker = entry.data;
'''),
            (b"if (component.userMessageSource === target.message) markDeletedContext(component);",
             b"if (component.userMessageSource === target.message) markDeletedContext(component, deleted);"),
            (b"children[index].markContextDeleted(marker.blockIndex);",
             b"children[index].setContextBlockDeleted(marker.blockIndex, deleted);"),
            (b"markDeletedContext(card);", b"markDeletedContext(card, deleted);"),
        ):
            updated = updated.replace(old, new)
    if updated == patch.new:
        return patch
    return replace(patch, new=updated, legacy=(patch.new, *patch.legacy))


def style_context_selections(patch: FilePatch) -> FilePatch:
    updated = patch.new
    if patch.relative_path == ASSISTANT_RENDERER:
        updated = updated.replace(
            b'''export function markDeletedContext(component, deleted = true) {
    if (!deleted) {
        component[deletedContextStyle]?.();
        return;
    }
    if (component[deletedContextStyle]) return;
''',
            b'''export function markDeletedContext(component, deleted = true, reason = "block") {
    const style = component[deletedContextStyle];
    if (!deleted) {
        if (style?.reasons.delete(reason) && style.reasons.size === 0) style.restore();
        return;
    }
    if (style) {
        style.reasons.add(reason);
        return;
    }
''',
        ).replace(
            b'''    component[deletedContextStyle] = () => {
        if (ownMethod) component[method] = render;
        else delete component[method];
        delete component[deletedContextStyle];
    };
''',
            b'''    component[deletedContextStyle] = {
        reasons: new Set([reason]),
        restore() {
            if (ownMethod) component[method] = render;
            else delete component[method];
            delete component[deletedContextStyle];
        },
    };
''',
        ).replace(
            b"    setContextBlockDeleted(index, deleted) {\n",
            b'''    setContextSelection(part, excluded) {
        const field = part === "message" ? "contextMessageExcluded" : "contextThinkingExcluded";
        if (excluded === (this[field] === true)) return;
        this[field] = excluded;
        this.updateContent(this.lastMessage);
    }
    isContextBlockExcluded(index, type) {
        return this.contextMessageExcluded === true || this.contextDeletedBlocks?.has(index) === true ||
            (type === "thinking" && this.contextThinkingExcluded === true);
    }
    setContextBlockDeleted(index, deleted) {
''',
        ).replace(
            b"const deleted = this.contextDeletedBlocks?.has(thinkingStart) === true;",
            b'const deleted = this.isContextBlockExcluded(thinkingStart, "thinking");',
        ).replace(
            b"const deleted = this.contextDeletedBlocks?.has(i) === true;",
            b'const deleted = this.isContextBlockExcluded(i, "text");',
        ).replace(
            b"deleted !== (this.contextDeletedBlocks?.has(i) === true)",
            b'deleted !== this.isContextBlockExcluded(i, "thinking")',
        ).replace(
            b"if (deleted) markDeletedContext(component);",
            b"markDeletedContext(component, deleted);",
        )
    elif patch.old.startswith(b"    addCustomEntryToChat(entry) {\n"):
        updated = updated.replace(
            b"    addCustomEntryToChat(entry) {\n",
            b'''    contextSelectionChanges(entry) {
        if (entry.type !== "custom" || entry.customType !== "qwen-context-selection-v1") return [];
        const data = entry.data;
        const validId = id => typeof id === "string" && id.length > 0;
        if (data?.version !== 1 || !Array.isArray(data.changes) || typeof data.preserveFutureThinking !== "boolean" ||
            (data.undoOf !== undefined && !validId(data.undoOf)) ||
            !data.changes.every(change => validId(change?.entryId) &&
                (change.part === "message" || change.part === "thinking") && typeof change.excluded === "boolean")) return [];
        return data.changes;
    }
    applyContextSelections(changes) {
        const children = this.chatContainer.children;
        for (const { entryId, part, excluded } of changes) {
            const target = this.sessionManager.getEntry(entryId);
            if (target?.type !== "message") continue;
            const message = target.message;
            // Each message supplies its own reason. A tool card can also
            // have a block deletion or a selection on its paired result.
            if (message.role === "assistant") {
                const index = children.findLastIndex(component =>
                    component instanceof AssistantMessageComponent && component.lastMessage === message);
                if (index < 0) continue;
                children[index].setContextSelection(part, excluded);
                if (part === "thinking") continue;
                const callIds = new Set(message.content.filter(block => block.type === "toolCall").map(block => block.id));
                for (let i = index + 1; callIds.size > 0 && i < children.length; i++) {
                    const card = children[i];
                    if (card instanceof AssistantMessageComponent) break;
                    if (card instanceof ToolExecutionComponent && callIds.delete(card.toolCallId)) {
                        markDeletedContext(card, excluded, message);
                    }
                }
            } else if (part === "message" && message.role === "toolResult") {
                const card = this.toolResultCards.get(message);
                if (card) markDeletedContext(card, excluded, message);
            } else if (part === "message") {
                for (const component of children) {
                    if (component.userMessageSource === message || component.contextMessageSource === message) {
                        markDeletedContext(component, excluded, message);
                    }
                }
            }
        }
    }
    addCustomEntryToChat(entry, replaying = false) {
        if (!replaying) this.applyContextSelections(this.contextSelectionChanges(entry));
''',
        )
    elif b"        this.renderSessionItems(items, options, prefillByResult);\n" in updated:
        updated = updated.replace(
            b"        this.renderSessionItems(items, options, prefillByResult);\n",
            b'''        this.renderSessionItems(items, options, prefillByResult);
        // Compaction can omit the entry that saved a selection. Resolve the
        // final decisions on the active branch, after all cards are present.
        const selections = { message: new Map(), thinking: new Map() };
        for (const entry of this.sessionManager.getBranch?.() ?? entries) {
            for (const change of this.contextSelectionChanges(entry)) {
                const selected = selections[change.part];
                if (change.excluded) selected.set(change.entryId, change);
                else selected.delete(change.entryId);
            }
        }
        if (selections.message.size) this.applyContextSelections(selections.message.values());
        if (selections.thinking.size) this.applyContextSelections(selections.thinking.values());
''',
        )
    if updated == patch.new:
        return patch
    return replace(patch, new=updated, legacy=(patch.new, *patch.legacy))


def render_deleted_context_entries(patch: FilePatch) -> FilePatch:
    """Project deletion and restoration receipts onto the existing chat cards."""
    for transform in (
        render_deleted_context_blocks,
        highlight_deleted_context_background,
        allow_restoring_deleted_context,
        style_context_selections,
    ):
        patch = transform(patch)
    return patch


STOCK_COMPACTION_PROGRESS_PATCHES = (
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/core/compaction/compaction.js",
        preimage_sha256="fcb12f1eb4d38578978e1a8e3e382a3fccfd5e0ccf87bc86979a9a8d9c145c7b",
        old=b'''    const produce = async () => streamFn
        ? (await streamFn(model, context, requestOptions)).result()
        : completeSimple(model, context, requestOptions);
''',
        new=b'''    // The signal is shared only with this stock compaction attempt. Branch summaries and ordinary
    // requests use their usual stream unchanged.
    const progress = globalThis[Symbol.for("coherence.pi.stock-compaction.attempts")]?.get(requestOptions.signal);
    const produce = async () => {
        if (!progress) return streamFn ? (await streamFn(model, context, requestOptions)).result()
            : completeSimple(model, context, requestOptions);
        progress.begin(model);
        const trackedOptions = { ...requestOptions, onPayload: async (payload, currentModel) => {
            const replacement = await requestOptions.onPayload?.(payload, currentModel);
            return progress.payload(replacement ?? payload) ?? replacement;
        } };
        let result;
        if (streamFn) {
            const stream = await streamFn(model, context, trackedOptions);
            if (stream[Symbol.asyncIterator]) {
                for await (const event of stream) progress.observeEvent(event);
            }
            result = await stream.result();
        } else {
            result = await completeSimple(model, context, trackedOptions);
        }
        progress.response(result);
        return result;
    };
''',
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/core/compaction/compaction.js",
        preimage_sha256="fcb12f1eb4d38578978e1a8e3e382a3fccfd5e0ccf87bc86979a9a8d9c145c7b",
        old=b'''export function prepareCompaction(pathEntries, settings) {
''',
        new=b'''const compactionSources = new WeakMap();
const contextPolicyEntries = new Set(["qwen-context-selection-v1", "qwen-radiance-thinking-purge-v1",
    "qwen-context-deleted-block-v1", "qwen-context-restored-block-v1"]);
export function prepareCompaction(pathEntries, settings) {
''',
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/core/compaction/compaction.js",
        preimage_sha256="fcb12f1eb4d38578978e1a8e3e382a3fccfd5e0ccf87bc86979a9a8d9c145c7b",
        old=b'''    return {
        firstKeptEntryId,
        messagesToSummarize,
        turnPrefixMessages,
        isSplitTurn: cutPoint.isSplitTurn,
        tokensBefore,
        previousSummary,
        fileOps,
        settings,
    };
''',
        new=b'''    const preparation = {
        firstKeptEntryId,
        messagesToSummarize,
        turnPrefixMessages,
        isSplitTurn: cutPoint.isSplitTurn,
        tokensBefore,
        previousSummary,
        fileOps,
        settings,
    };
    compactionSources.set(preparation, { pathEntries, prevCompactionIndex,
        history: pathEntries.slice(boundaryStart, historyEnd),
        prefix: cutPoint.isSplitTurn ? pathEntries.slice(cutPoint.turnStartIndex, cutPoint.firstKeptEntryIndex) : [] });
    return preparation;
''',
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/core/compaction/compaction.js",
        preimage_sha256="fcb12f1eb4d38578978e1a8e3e382a3fccfd5e0ccf87bc86979a9a8d9c145c7b",
        old=b'''    const { firstKeptEntryId, messagesToSummarize, turnPrefixMessages, isSplitTurn, tokensBefore, previousSummary, fileOps, settings, } = preparation;
''',
        new=b'''    const source = compactionSources.get(preparation);
    const hasContextPolicy = source?.pathEntries.some(entry => entry.type === "custom" && contextPolicyEntries.has(entry.customType));
    let projectedContext = false;
    if (hasContextPolicy) {
        const factory = globalThis[Symbol.for("coherence.pi.stock-compaction.context")]?.get(preparation);
        if (!factory) throw new Error("Compaction requires the session context policy before sending a summary");
        // Run inside stock compaction so policy errors cannot be swallowed by an extension hook.
        const projectEntry = factory(source.pathEntries);
        if (projectEntry) {
            const projectMessages = (entries) => entries.flatMap(entry => {
                const projected = projectEntry(entry);
                const message = projected && getMessageFromEntryForCompaction(projected);
                return message ? [message] : [];
            });
            const messagesToSummarize = projectMessages(source.history);
            const turnPrefixMessages = projectMessages(source.prefix);
            if (!messagesToSummarize.length && !turnPrefixMessages.length) {
                throw new Error("Nothing to summarize after applying the session context policy");
            }
            const fileOps = extractFileOperations(messagesToSummarize, source.pathEntries, source.prevCompactionIndex);
            for (const message of turnPrefixMessages) extractFileOpsFromMessage(message, fileOps);
            preparation = { ...preparation, messagesToSummarize, turnPrefixMessages, fileOps };
            projectedContext = true;
        }
    }
    const { firstKeptEntryId, messagesToSummarize, turnPrefixMessages, isSplitTurn, tokensBefore, previousSummary, fileOps, settings, } = preparation;
''',
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/core/compaction/compaction.js",
        preimage_sha256="fcb12f1eb4d38578978e1a8e3e382a3fccfd5e0ccf87bc86979a9a8d9c145c7b",
        old=b'''        let historyText = "No prior history.";
''',
        new=b'''        let historyText = (projectedContext && previousSummary) || "No prior history.";
''',
    ),
)


def render_stopped_responses(patch: FilePatch) -> FilePatch:
    if patch.relative_path != ASSISTANT_RENDERER:
        return patch
    updated = patch.new
    for old, new in (
        (b'''function validResponseTokenCount(tokens) {
    return Number.isSafeInteger(tokens) && tokens >= 0;
}
''',
         br'''function validResponseTokenCount(tokens) {
    return Number.isSafeInteger(tokens) && tokens >= 0;
}
function formatResponseElapsed(elapsedMs) {
    return elapsedMs < 1000
        ? `${Math.round(elapsedMs)}ms`
        : elapsedMs < 60000
            ? `${(elapsedMs / 1000).toFixed(1)}s`
            : `${Math.floor(elapsedMs / 60000)}m ${Math.floor(elapsedMs % 60000 / 1000)}s`;
}
export function formatStoppedResponse(total) {
    if (total?.stopped !== true || !validResponseMetrics(total)) return undefined;
    const elapsed = formatResponseElapsed(total.elapsedMs);
    const tokens = !total.estimated && validResponseTokenCount(total.tokens) ? total.tokens : undefined;
    return tokens === undefined ? `Stopped ${elapsed}` : `Stopped ${elapsed} \u00b7 ${tokens.toLocaleString("en-GB")} tok generated`;
}
export function styleStoppedResponse(label, background = answerBackground) {
    const base = theme.getBgAnsi(background === thinkingBackground ? "toolPendingBg" : "customMessageBg");
    const light = softenResponseBackground(base, 0, 16, 255);
    const color = theme.getColorMode() === "truecolor"
        ? (light === "\x1b[48;2;255;255;255m" ? "38;2;135;98;40" : "38;2;177;141;85")
        : (light === "\x1b[48;5;255m" ? "38;5;94" : "38;5;137");
    return `\x1b[${color}m${label}\x1b[39m`;
}
function isStreamCompactionInterruption(message) {
    return message.stopReason === "aborted" && message.provider === "qwen-r9700" &&
        message.api === "openai-completions" &&
        message.model === "qwen3.8-27b-uncensored-mxfp4-public-snapshot-candidate" &&
        message.errorMessage === "Interrupted for automatic context compaction.";
}
'''),
        (b'''        const elapsed = metrics.elapsedMs < 1000
            ? `${Math.round(metrics.elapsedMs)}ms`
            : metrics.elapsedMs < 60000
                ? `${(metrics.elapsedMs / 1000).toFixed(1)}s`
                : `${Math.floor(metrics.elapsedMs / 60000)}m ${Math.floor(metrics.elapsedMs % 60000 / 1000)}s`;
        const reasoning = background === thinkingBackground;
        let label = `${kind} ${elapsed}`;
''',
         b'''        const stopped = kind === "Stopped";
        const reasoning = background === thinkingBackground;
        let label = stopped ? formatStoppedResponse(metrics) : `${kind} ${formatResponseElapsed(metrics.elapsedMs)}`;
        if (label === undefined) return;
'''),
        (b'        } else if (metrics.exact === true && validResponseTokenCount(metrics.tokens)) {\n',
         b'        } else if (!stopped && metrics.exact === true && validResponseTokenCount(metrics.tokens)) {\n'),
        (b'        const footer = new Text(theme.fg("muted", label), this.outputPad, 0, background);\n',
         b'''        const color = stopped ? styleStoppedResponse(label, background) : theme.fg("muted", label);
        const footer = new Text(color, this.outputPad, 0, background);
'''),
        (b'''        const total = isStreaming ? undefined : responseMetrics?.total;
        const lastAnswer = validResponseMetrics(total)
''',
         b'''        const total = isStreaming ? undefined : responseMetrics?.total;
        const stopped = total?.stopped === true && validResponseMetrics(total) &&
            message.stopReason === "aborted" && !isStreamCompactionInterruption(message);
        const lastStoppedBlock = stopped ? message.content.findLastIndex((block) =>
            (block.type === "text" && block.text.trim()) || (block.type === "thinking" && block.thinking.trim())) : -1;
        const lastAnswer = total?.stopped !== true && validResponseMetrics(total)
'''),
        (b"                } else if (radiance) this.contentContainer.addChild(deleted ? deletedPadding : answerPadding);\n",
         b"                } else if (radiance && i !== lastStoppedBlock) this.contentContainer.addChild(deleted ? deletedPadding : answerPadding);\n"),
        (b'''                if (radiance) this.contentContainer.addChild(deleted ? deletedPadding : thinkingPadding);
                if (hasVisibleContentAfter) {
''',
         b'''                if (radiance && (!stopped || i < lastStoppedBlock)) this.contentContainer.addChild(deleted ? deletedPadding : thinkingPadding);
                if (hasVisibleContentAfter) {
'''),
        (b'''        else if (message.stopReason === "aborted" && message.provider === "qwen-r9700" &&
            message.api === "openai-completions" &&
            message.model === "qwen3.8-27b-uncensored-mxfp4-public-snapshot-candidate" &&
            message.errorMessage === "Interrupted for automatic context compaction.") {
            this.contentContainer.addChild(new Spacer(1));
            this.contentContainer.addChild(new Text(theme.fg("dim", message.errorMessage), this.outputPad, 0));
        }
''',
         b'''        else if (isStreamCompactionInterruption(message)) {
            this.contentContainer.addChild(new Spacer(1));
            this.contentContainer.addChild(new Text(theme.fg("dim", message.errorMessage), this.outputPad, 0));
        }
        else if (stopped) {
            const background = message.content[lastStoppedBlock]?.type === "thinking" ? thinkingBg : answerBg;
            this.addResponseMetrics(total, background, "Stopped");
        }
'''),
    ):
        updated = updated.replace(old, new)
    if updated == patch.new:
        return patch
    return replace(patch, new=updated, legacy=(patch.new, *patch.legacy))


def share_radiance_transcript(patch: FilePatch) -> FilePatch:
    """Use the transcript card layout for all providers."""
    prefix = suffix = b""
    if patch.relative_path == ASSISTANT_RENDERER:
        if patch.old.startswith(b"        if (hasVisibleContent) {\n"):
            prefix = b'        const hasVisibleContent = message.content.some((c) => (c.type === "text" && c.text.trim()) || (c.type === "thinking" && c.thinking.trim()));\n'
            suffix = b"        }\n"
        elif patch.old == b"                const hasVisibleContentAfter = message.content\n":
            prefix = (b"                // Add spacing only when another visible assistant content block follows.\n"
                      b"                // This avoids a superfluous blank line before separately-rendered tool execution blocks.\n")
            suffix = (b"                    .slice(i + 1)\n"
                      b'                    .some((c) => (c.type === "text" && c.text.trim()) || (c.type === "thinking" && c.thinking.trim()));\n')
        elif patch.old == b"                if (hasVisibleContentAfter) {\n":
            suffix = b"                    this.contentContainer.addChild(new Spacer(1));\n                }\n"
        replacements = (
            (b'''        const radiance = message.provider === "qwen-r9700";
        const answerBg = radiance ? answerBackground : undefined;
        const thinkingBg = radiance ? thinkingBackground : undefined;
        const responseMetrics = radiance ? message.qwenResponseMetrics : undefined;
''', b'''        const answerBg = answerBackground;
        const thinkingBg = thinkingBackground;
        const responseMetrics = message.qwenResponseMetrics;
'''),
            (b'!this.hasToolCalls && message?.provider === "qwen-r9700" &&\n            message.stopReason === "stop"',
             b'!this.hasToolCalls && message?.stopReason === "stop"'),
            (prefix + b"        if (hasVisibleContent && !radiance) {\n            this.contentContainer.addChild(new Spacer(1));\n" + suffix,
             b"        // The response cards supply their own tinted padding.\n"),
            (prefix + b"                const hasVisibleContentAfter = !radiance && message.content\n" + suffix,
             b"                // The thinking card supplies its own separator.\n"),
            (b"                if (hasVisibleContentAfter) {\n                    this.contentContainer.addChild(new Spacer(1));\n                }\n", b""),
            (b"if (radiance) this.contentContainer", b"this.contentContainer"),
            (b"else if (radiance && i !== lastStoppedBlock)", b"else if (i !== lastStoppedBlock)"),
            (b"if (radiance && (!stopped || i < lastStoppedBlock))", b"if (!stopped || i < lastStoppedBlock)"),
        )
    elif patch.relative_path == INTERACTIVE_RENDERER:
        replacements = (
            ((b'(!previous.isStreaming && previous.lastMessage?.stopReason === "aborted"))) ||\n'
              b'                        this.session.model?.provider !== "qwen-r9700"))'),
             b'(!previous.isStreaming && previous.lastMessage?.stopReason === "aborted")))))'),
            (b'    useCompactToolSpacing(provider) {\n        if (provider !== "qwen-r9700") return false;\n',
             b"    useCompactToolSpacing() {\n"),
            (b"this.useCompactToolSpacing(event.message.provider)", b"this.useCompactToolSpacing()"),
            (b"this.useCompactToolSpacing(this.session.model?.provider)", b"this.useCompactToolSpacing()"),
            (b"this.useCompactToolSpacing(message.provider)", b"this.useCompactToolSpacing()"),
            (b'''                    if (this.streamingMessage.provider === "qwen-r9700") {
                        for (const [id, component] of this.pendingTools) {
                            component.setCallTiming(this.toolCallTiming(this.streamingMessage, id));
                        }
                    }
''', b'''                    for (const [id, component] of this.pendingTools) {
                        component.setCallTiming(this.toolCallTiming(this.streamingMessage, id));
                    }
'''),
            (b'const toolCalls = message.provider === "qwen-r9700" ? message.qwenResponseMetrics?.toolCalls : undefined;',
             b"const toolCalls = message.qwenResponseMetrics?.toolCalls;"),
            (b'                        this.streamingMessage.provider === "qwen-r9700" &&\n', b""),
            (b'message.stopReason === "aborted" && message.provider === "qwen-r9700" &&\n                                formatStoppedResponse',
             b'message.stopReason === "aborted" &&\n                                formatStoppedResponse'),
        )
    else:
        return patch
    updated = prefix + patch.new + suffix
    for old, new in replacements:
        updated = updated.replace(old, new)
    if updated == prefix + patch.new + suffix:
        return patch
    return replace(patch, old=prefix + patch.old + suffix, new=updated,
                   legacy=tuple(prefix + variant + suffix for variant in (patch.new, *patch.legacy)))


def render_turn_breakdown(patch: FilePatch) -> FilePatch:
    if patch.relative_path == INTERACTIVE_RENDERER:
        updated = patch.new.replace(
            b"const label = formatStoppedResponse(entry.data);",
            b"const label = formatStoppedResponse(replaying ? this.replayedTurnTotals?.get(entry) ?? entry.data : entry.data);",
        )
        return replace(patch, new=updated, legacy=(patch.new, *patch.legacy)) if updated != patch.new else patch
    if patch.relative_path != ASSISTANT_RENDERER:
        return patch
    updated = patch.new.replace(
        b"const total = isStreaming ? undefined : responseMetrics?.total;",
        b"const total = isStreaming ? undefined : this.replayedTurnTotal ?? responseMetrics?.total;",
    )
    stop_start = b"export function formatStoppedResponse(total) {"
    stop_end = b"export function styleStoppedResponse("
    if stop_start in updated:
        start = updated.index(stop_start)
        end = updated.index(stop_end, start)
        updated = updated[:start] + '''function formatTurnSummary(kind, metrics) {
    const parts = [`${kind} ${formatResponseElapsed(metrics.elapsedMs)}`];
    const generated = !metrics.estimated && validResponseTokenCount(metrics.tokens) ? metrics.tokens : undefined;
    let prefilled = !metrics.prefillEstimated && validResponseTokenCount(metrics.prefilledTokens)
        ? metrics.prefilledTokens : undefined;
    // Some older totals also included the user message, which has its own token receipt.
    if (metrics.messagePrefilledTokens !== undefined) {
        prefilled = validResponseTokenCount(metrics.messagePrefilledTokens) && prefilled > metrics.messagePrefilledTokens
            ? prefilled - metrics.messagePrefilledTokens : undefined;
    }
    const combined = generated + prefilled;
    if (validResponseTokenCount(combined)) {
        parts.push(`${combined.toLocaleString("en-GB")} tok (${generated.toLocaleString("en-GB")} generated · ${prefilled.toLocaleString("en-GB")} prefilled)`);
    } else {
        if (generated !== undefined) parts.push(`${generated.toLocaleString("en-GB")} tok generated`);
        if (prefilled !== undefined) parts.push(`${prefilled.toLocaleString("en-GB")} tok prefilled`);
    }
    for (const [name, ms, estimated, partial] of [
        ["generation", metrics.generationMs, metrics.generationEstimated, metrics.generationPartial],
        ["prefill", metrics.prefillMs, false, metrics.prefillPartial],
        ["tools", metrics.toolMs],
    ]) {
        if (Number.isFinite(ms) && ms >= 0) {
            const prefix = estimated ? "~" : partial ? "≥" : "";
            const suffix = estimated && partial ? " (partial)" : "";
            parts.push(`${name} ${prefix}${formatResponseElapsed(ms)}${suffix}`);
        }
    }
    return parts.join(" · ");
}
export function formatStoppedResponse(total) {
    if (total?.stopped !== true || !validResponseMetrics(total)) return undefined;
    return formatTurnSummary("Stopped", total);
}
'''.encode() + updated[end:]
    old_start = b'        let label = stopped ? formatStoppedResponse(metrics)'
    old_end = b'        } else if (!stopped && metrics.exact === true'
    if old_start in updated:
        start = updated.index(old_start)
        end = updated.index(old_end, start)
        updated = updated[:start] + b'''        let label = `${kind} ${formatResponseElapsed(metrics.elapsedMs)}`;
        if (kind === "Total" || stopped) {
            label = formatTurnSummary(kind, metrics);
''' + updated[end:]
    if updated == patch.new:
        return patch
    previous = updated
    legacy = (patch.new, *patch.legacy)
    summary = updated.find(b"function formatTurnSummary(kind, metrics) {")
    if summary >= 0:
        start = updated.index(b"    for (const [name, ms, estimated, partial] of [", summary)
        end = updated.index(b"    return parts.join(", start)
        updated = updated[:start] + '''    function phaseTime(name, ms, estimated, partial) {
        if (!Number.isFinite(ms) || ms < 0) return undefined;
        const prefix = estimated ? "~" : partial ? "≥" : "";
        const suffix = estimated && partial ? " (partial)" : "";
        return `${name} ${prefix}${formatResponseElapsed(ms)}${suffix}`;
    }
    const prefill = phaseTime("prefill", metrics.prefillMs, false, metrics.prefillPartial);
    const tools = phaseTime("tools", metrics.toolMs);
    const generation = phaseTime("generation", metrics.generationMs, metrics.generationEstimated, metrics.generationPartial);
    if (kind === "Stopped") {
        const phases = [generation, prefill, tools].filter(Boolean).join(" · ");
        if (phases) parts[0] += ` (${phases})`;
    } else {
        parts.push(...[generation, prefill, tools].filter(Boolean));
    }
'''.encode() + updated[end:]
        stopped_order = b"const phases = [generation, prefill, tools]"
        legacy = (
            updated.replace(stopped_order, b"const phases = [prefill, generation, tools]"),
            updated.replace(stopped_order, b"const phases = [prefill, tools, generation]"),
            previous, *legacy,
        )
        legacy = (updated, *legacy)
        start = updated.index(b"    function phaseTime(", summary)
        end = updated.index(b"    return parts.join(", start)
        updated = updated[:start] + '''    const phases = [];
    let accountedMs = 0;
    function addPhase(name, ms, estimated, partial) {
        if (!Number.isFinite(ms) || ms < 0) return;
        accountedMs += ms;
        const prefix = estimated ? "~" : partial ? "≥" : "";
        const suffix = estimated && partial ? " (partial)" : "";
        phases.push(`${name} ${prefix}${formatResponseElapsed(ms)}${suffix}`);
    }
    addPhase("generation", metrics.generationMs, metrics.generationEstimated, metrics.generationPartial);
    addPhase("prefill", metrics.prefillMs, false, metrics.prefillPartial);
    addPhase("tools", metrics.toolMs);
    for (const [name, ms, estimated] of [
        ["submit", metrics.submissionMs],
        ["setup", metrics.clientSetupMs],
        ["server setup", metrics.serverSetupMs],
        ["admission", metrics.admissionMs],
        ["cache restore", metrics.cacheRestoreMs],
        ["preempted", metrics.preemptionMs],
        ["compaction", metrics.compactionMs],
        ["request overhead", metrics.requestOverheadMs, metrics.requestOverheadEstimated],
        ["response delivery", metrics.responseTailMs, metrics.responseTailEstimated],
    ]) {
        if (ms > 0) addPhase(name, ms, estimated);
    }
    // Older sessions stored the elapsed clock and whichever measurements
    // were available. Their difference identifies no particular activity.
    const savedOther = Number.isFinite(metrics.unattributedMs) && metrics.unattributedMs >= 0;
    const other = savedOther ? metrics.unattributedMs : metrics.elapsedMs - accountedMs;
    if (Math.round(other) > 0) {
        addPhase("other", other, savedOther ? metrics.unattributedEstimated : metrics.generationEstimated);
    }
    const excess = accountedMs - metrics.elapsedMs;
    if (Number.isFinite(excess) && Math.round(excess) > 0) {
        phases.push(`phases exceed total by ${formatResponseElapsed(excess)}`);
    }
    if (kind === "Stopped") {
        if (phases.length) parts[0] += ` (${phases.join(" · ")})`;
    } else {
        parts.push(...phases);
    }
'''.encode() + updated[end:]
        legacy = (updated, *legacy)
        end = updated.index(b"    return parts.join(", summary)
        updated = updated[:end] + b'''    if (Number.isSafeInteger(metrics.completedAt)) {
        const iso = new Date(metrics.completedAt).toJSON();
        if (iso) parts.push(iso.slice(0, -5).replace("T", " ") + " UTC");
    }
''' + updated[end:]
        # The previous installed formatter displayed a UTC suffix.
        legacy = (updated, *legacy)
        updated = updated.replace(
            b'parts.push(iso.slice(0, -5).replace("T", " ") + " UTC");',
            b'parts.push(iso.slice(0, -5).replace("T", " "));',
            1,
        )
        legacy = (updated, *legacy)
        start = updated.index(b"    for (const [name, ms, estimated] of [", summary)
        end = updated.index(b"    // Older sessions stored", start)
        updated = updated[:start] + b'''    const requestOverhead = Number.isFinite(metrics.requestOverheadMs) && metrics.requestOverheadMs > 0
        ? metrics.requestOverheadMs : 0;
    const overhead = [metrics.submissionMs, metrics.clientSetupMs, metrics.serverSetupMs, metrics.admissionMs]
        .filter(ms => Number.isFinite(ms) && ms > 0)
        .reduce((sum, ms) => sum + ms, requestOverhead);
    for (const [name, ms, estimated] of [
        ["overhead", overhead, requestOverhead > 0 && metrics.requestOverheadEstimated],
        ["cache restore", metrics.cacheRestoreMs],
        ["preempted", metrics.preemptionMs],
        ["compaction", metrics.compactionMs],
        ["response delivery", metrics.responseTailMs, metrics.responseTailEstimated],
    ]) {
        if (ms > 0) addPhase(name, ms, estimated);
    }
''' + updated[end:]
    return replace(patch, new=updated, legacy=legacy)


def compact_turn_breakdown(patch: FilePatch) -> FilePatch:
    if patch.relative_path != ASSISTANT_RENDERER or b"function formatTurnSummary(" not in patch.new:
        return patch
    start = patch.new.index(b"    const requestOverhead =")
    end = patch.new.index(b"    const excess =", start)
    updated = patch.new[:start] + b'''    const additionalPhases = [
        ["cache restore", metrics.cacheRestoreMs],
        ["preempted", metrics.preemptionMs],
        ["compaction", metrics.compactionMs],
    ];
    const positiveTime = ms => Number.isFinite(ms) && ms > 0 ? ms : 0;
    const measuredOverhead = [metrics.submissionMs, metrics.clientSetupMs, metrics.serverSetupMs,
        metrics.admissionMs, metrics.requestOverheadMs, metrics.responseTailMs]
        .reduce((sum, ms) => sum + positiveTime(ms), 0);
    const additionalMs = additionalPhases.reduce((sum, [, ms]) => sum + positiveTime(ms), 0);
    // Older receipts lack a saved remainder. Subtract delivery and the other
    // measured phases before assigning the remainder to overhead.
    const savedOther = Number.isFinite(metrics.unattributedMs) && metrics.unattributedMs >= 0;
    const other = positiveTime(savedOther ? metrics.unattributedMs :
        metrics.elapsedMs - accountedMs - measuredOverhead - additionalMs);
    const overhead = measuredOverhead + other;
    const overheadEstimated = (positiveTime(metrics.requestOverheadMs) > 0 && metrics.requestOverheadEstimated) ||
        (positiveTime(metrics.responseTailMs) > 0 && metrics.responseTailEstimated) ||
        (other > 0 && (savedOther ? metrics.unattributedEstimated : metrics.generationEstimated));
    if (Math.round(overhead) > 0) addPhase("overhead", overhead, overheadEstimated);
    for (const [name, ms] of additionalPhases) {
        if (positiveTime(ms) > 0) addPhase(name, ms);
    }
''' + patch.new[end:]
    updated = updated.replace(
        b'''    if (kind === "Stopped") {
        if (phases.length) parts[0] += ` (${phases.join(" \xc2\xb7 ")})`;
    } else {
        parts.push(...phases);
    }
''',
        b'''    if (phases.length) parts[0] += ` (${phases.join(" \xc2\xb7 ")})`;
''',
        1,
    )
    return replace(patch, new=updated, legacy=(patch.new, *patch.legacy))


def space_transcript_notices(patch: FilePatch) -> FilePatch:
    if patch.relative_path == INTERACTIVE_RENDERER:
        old = b'''                    if (previous && (previous === this.lastStatusText || skillBlock || previous.isStoppedResponseFooter ||
                        (previous instanceof AssistantMessageComponent && (previous.endsWithTurnTotal ||
                            (!previous.isStreaming && previous.lastMessage?.stopReason === "aborted"))))) {
'''
        new = b'''                    const precedingNotice = previous instanceof AssistantMessageComponent && !previous.isStreaming &&
                        (["aborted", "length"].includes(previous.lastMessage?.stopReason) ||
                            (!previous.hasToolCalls && previous.lastMessage?.stopReason === "error"));
                    if (previous && (previous === this.lastStatusText || skillBlock || previous.isStoppedResponseFooter ||
                        previous.isTranscriptError || previous instanceof CustomEntryComponent ||
                        precedingNotice || (previous instanceof AssistantMessageComponent && previous.endsWithTurnTotal))) {
'''
    elif patch.relative_path == ASSISTANT_RENDERER:
        old = b'            this.addResponseMetrics(total, background, "Stopped");\n'
        new = old + b'''            if (lastStoppedBlock >= 0) {
                this.contentContainer.addChild(background === thinkingBg ? thinkingPadding : answerPadding);
            }
'''
    else:
        return patch
    updated = patch.new.replace(old, new)
    return replace(patch, new=updated, legacy=(patch.new, *patch.legacy)) if updated != patch.new else patch


# Preserve the sequence that authored the intermediate upgrade variants.
ASSISTANT_STREAMING_PATCHES = tuple(
    add_response_block_rendering(allow_builtin_thinking_cache(patch))
    for patch in ASSISTANT_STREAMING_PATCHES
)
ASSISTANT_RESPONSE_PATCHES = tuple(add_response_block_rendering(patch) for patch in ASSISTANT_MARKDOWN_PATCHES)
ASSISTANT_RESPONSE_PATCHES += ASSISTANT_METRIC_PATCHES
for transform in (
    join_response_blocks,
    pad_response_blocks,
    swap_response_backgrounds,
    label_response_timing,
    label_commentary,
    label_turn_totals,
    render_exact_response_counts,
    trim_finished_turn_padding,
    mark_streaming_scrollback_sources,
    format_combined_turn_total,
):
    ASSISTANT_STREAMING_PATCHES = tuple(transform(patch) for patch in ASSISTANT_STREAMING_PATCHES)
    ASSISTANT_RESPONSE_PATCHES = tuple(transform(patch) for patch in ASSISTANT_RESPONSE_PATCHES)
ASSISTANT_RESPONSE_PATCHES += ASSISTANT_SPACING_PATCHES
for transform in (
    render_deleted_context_blocks,
    highlight_deleted_context_background,
    hide_inexact_response_tokens,
    allow_restoring_deleted_context,
    style_context_selections,
    show_milliseconds_in_chat,
):
    ASSISTANT_STREAMING_PATCHES = tuple(transform(patch) for patch in ASSISTANT_STREAMING_PATCHES)
    ASSISTANT_RESPONSE_PATCHES = tuple(transform(patch) for patch in ASSISTANT_RESPONSE_PATCHES)
ASSISTANT_STREAMING_PATCHES = tuple(render_stopped_responses(patch) for patch in ASSISTANT_STREAMING_PATCHES)
INTERRUPTED_STREAM_PRESENTATION_PATCHES = tuple(
    render_stopped_responses(patch) for patch in INTERRUPTED_STREAM_PRESENTATION_PATCHES
)
DELETED_CONTEXT_PATCHES = tuple(style_context_selections(patch) for patch in DELETED_CONTEXT_PATCHES)


TOOL_AND_USER_CARD_PATCHES = tuple(
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js",
        preimage_sha256="e4c84f7e3b884533db5a8a6e6b65f34767fb3ade30a2f4213202d99e7ff4d8b6",
        old=old, new=new, legacy=tuple(legacy),
    )
    for old, new, *legacy in (
        (b"""                                const component = new ToolExecutionComponent(content.name, content.id, content.arguments, {
                                    showImages: this.settingsManager.getShowImages(),
""",
         b"""                                const component = new ToolExecutionComponent(content.name, content.id, content.arguments, {
                                    compactSpacing: this.useCompactToolSpacing(event.message.provider),
                                    showImages: this.settingsManager.getShowImages(),
""",
         b"""                                const component = new ToolExecutionComponent(content.name, content.id, content.arguments, {
                                    compactSpacing: event.message.provider === "qwen-r9700",
                                    showImages: this.settingsManager.getShowImages(),
"""),
        (b"""                    component = new ToolExecutionComponent(event.toolName, event.toolCallId, event.args, {
                        showImages: this.settingsManager.getShowImages(),
""",
         b"""                    component = new ToolExecutionComponent(event.toolName, event.toolCallId, event.args, {
                        compactSpacing: this.useCompactToolSpacing(this.session.model?.provider),
                        showImages: this.settingsManager.getShowImages(),
""",
         b"""                    component = new ToolExecutionComponent(event.toolName, event.toolCallId, event.args, {
                        compactSpacing: this.session.model?.provider === "qwen-r9700",
                        showImages: this.settingsManager.getShowImages(),
"""),
        (b"""    showError(errorMessage) {
        this.chatContainer.addChild(new Spacer(1));
        this.chatContainer.addChild(new Text(theme.fg("error", `Error: ${errorMessage}`), this.outputPad, 0));
""",
         b"""    showError(errorMessage) {
        const notice = new Text(theme.fg("error", `Error: ${errorMessage}`), this.outputPad, 0);
        notice.isTranscriptError = true;
        this.chatContainer.addChild(new Spacer(1));
        this.chatContainer.addChild(notice);
"""),
        (b"""                        const component = new ToolExecutionComponent(content.name, content.id, content.arguments, {
                            showImages: this.settingsManager.getShowImages(),
""",
         b"""                        const component = new ToolExecutionComponent(content.name, content.id, content.arguments, {
                            compactSpacing: this.useCompactToolSpacing(message.provider),
                            showImages: this.settingsManager.getShowImages(),
""",
         b"""                        const component = new ToolExecutionComponent(content.name, content.id, content.arguments, {
                            compactSpacing: message.provider === "qwen-r9700",
                            showImages: this.settingsManager.getShowImages(),
"""),
        (b"""                if (textContent) {
                    if (this.chatContainer.children.length > 0) {
                        this.chatContainer.addChild(new Spacer(1));
                    }
                    const skillBlock = parseSkillBlock(textContent);
""",
         b"""                if (textContent) {
                    const skillBlock = parseSkillBlock(textContent);
                    const previous = this.chatContainer.children.at(-1);
                    if (previous && (previous === this.lastStatusText || skillBlock || previous.isStoppedResponseFooter ||
                        (previous instanceof AssistantMessageComponent && (previous.endsWithTurnTotal ||
                            (!previous.isStreaming && previous.lastMessage?.stopReason === "aborted"))) ||
                        this.session.model?.provider !== "qwen-r9700")) {
                        this.chatContainer.addChild(new Spacer(1));
                    }
""",
         b"""                if (textContent) {
                    const skillBlock = parseSkillBlock(textContent);
                    const previous = this.chatContainer.children.at(-1);
                    if (previous && (previous === this.lastStatusText || skillBlock ||
                        (previous instanceof AssistantMessageComponent && (previous.endsWithTurnTotal ||
                            (!previous.isStreaming && previous.lastMessage?.stopReason === "aborted"))) ||
                        this.session.model?.provider !== "qwen-r9700")) {
                        this.chatContainer.addChild(new Spacer(1));
                    }
""",
         b"""                if (textContent) {
                    const skillBlock = parseSkillBlock(textContent);
                    const previous = this.chatContainer.children.at(-1);
                    if (previous && (previous === this.lastStatusText || skillBlock ||
                        (previous instanceof AssistantMessageComponent && previous.endsWithTurnTotal) ||
                        this.session.model?.provider !== "qwen-r9700")) {
                        this.chatContainer.addChild(new Spacer(1));
                    }
""",
         b"""                if (textContent) {
                    const skillBlock = parseSkillBlock(textContent);
                    const previous = this.chatContainer.children.at(-1);
                    if (previous && (previous === this.lastStatusText || skillBlock ||
                        this.session.model?.provider !== "qwen-r9700")) {
                        this.chatContainer.addChild(new Spacer(1));
                    }
""",
         b"""                if (textContent) {
                    const skillBlock = parseSkillBlock(textContent);
                    if (this.chatContainer.children.length > 0 &&
                        (skillBlock || this.session.model?.provider !== "qwen-r9700")) {
                        this.chatContainer.addChild(new Spacer(1));
                    }
"""),
        (b"    addMessageToChat(message, options) {\n",
         b"""    useCompactToolSpacing(provider) {
        if (provider !== "qwen-r9700") return false;
        // An assistant message containing only tool calls has no visible rows.
        const previous = this.chatContainer.children.findLast((child) =>
            !(child instanceof AssistantMessageComponent && child.contentContainer.children.length === 0));
        return !(previous instanceof ToolExecutionComponent);
    }
    addMessageToChat(message, options) {
"""),
    )
)


TOOL_TRANSCRIPT_BOUNDARY_PATCHES = tuple(
    FilePatch(INTERACTIVE_RENDERER, "e4c84f7e3b884533db5a8a6e6b65f34767fb3ade30a2f4213202d99e7ff4d8b6", old, new)
    for old, new in (
        (b"                    this.chatContainer.addChild(this.streamingComponent);\n",
         b"                    this.appendAssistantCard(this.streamingComponent);\n"),
        (b"                this.chatContainer.addChild(assistantComponent);\n",
         b"                this.appendAssistantCard(assistantComponent);\n"),
        (b"            this.chatContainer.addChild(this.streamingComponent);\n        }\n        this.showStatus(`Thinking blocks:",
         b"            this.appendAssistantCard(this.streamingComponent);\n        }\n        this.showStatus(`Thinking blocks:"),
        (b"                    this.chatContainer.removeChild(this.streamingComponent);\n",
         b"""                    const toolCard = this.streamingComponent.precedingToolCard;
                    if (toolCard?.followingAssistant === this.streamingComponent) toolCard.followingAssistant = undefined;
                    this.chatContainer.removeChild(this.streamingComponent);
"""),
        (b"    toggleThinkingBlockVisibility() {\n",
         b"""    appendAssistantCard(component) {
        const previous = this.chatContainer.children.findLast((child) =>
            !(child instanceof AssistantMessageComponent && child.contentContainer.children.length === 0));
        if (previous instanceof ToolExecutionComponent) {
            previous.followingAssistant = component;
            component.precedingToolCard = previous;
        }
        this.chatContainer.addChild(component);
    }
    toggleThinkingBlockVisibility() {
"""),
    )
)


TOOL_CALL_CARD_PATCHES = tuple(
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js",
        preimage_sha256="e4c84f7e3b884533db5a8a6e6b65f34767fb3ade30a2f4213202d99e7ff4d8b6",
        old=old, new=new, legacy=tuple(legacy),
    )
    for old, new, *legacy in (
        (b"""                                    component.updateArgs(content.arguments);
                                }
                            }
""",
         b"""                                    const committed = update?.type === "toolcall_end" ||
                                        (update?.type === "toolcall_delta" && Boolean(update.delta));
                                    component.updateArgs(content.arguments, committed);
                                }
                            }
                            if (update?.type === "toolcall_end") {
                                this.pendingTools.get(content.id)?.setCallTiming(this.toolCallTiming(event.message, content.id));
                            }
""",
         b"""                                    component.updateArgs(content.arguments);
                                }
                            }
                            if (update?.type === "toolcall_end") {
                                this.pendingTools.get(content.id)?.setCallTiming(this.toolCallTiming(event.message, content.id));
                            }
"""),
        (b"                    this.streamingComponent.updateContent(this.streamingMessage, false);\n",
         b"""                    if (this.streamingMessage.provider === "qwen-r9700") {
                        for (const [id, component] of this.pendingTools) {
                            component.setCallTiming(this.toolCallTiming(this.streamingMessage, id));
                        }
                    }
                    this.streamingComponent.updateContent(this.streamingMessage, false);
"""),
        (b"""                        this.chatContainer.addChild(component);
                        if (message.stopReason === "aborted" || message.stopReason === "error") {
""",
         b"""                        this.chatContainer.addChild(component);
                        component.setCallTiming(this.toolCallTiming(message, content.id));
                        if (message.stopReason === "aborted" || message.stopReason === "error") {
"""),
        (b"    /** Extract text content from a user message */\n",
         b"""    toolCallTiming(message, id) {
        const toolCalls = message.provider === "qwen-r9700" ? message.qwenResponseMetrics?.toolCalls : undefined;
        return Array.isArray(toolCalls) ? toolCalls.find((call) => call?.id === id) : undefined;
    }
    /** Extract text content from a user message */
"""),
    )
)


PROJECT_TRUST_WARNING_PATCHES = tuple(
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js",
        preimage_sha256="e4c84f7e3b884533db5a8a6e6b65f34767fb3ade30a2f4213202d99e7ff4d8b6",
        old=old, new=new, legacy=tuple(legacy),
    )
    for old, new, *legacy in (
        (b"""        this.renderProjectTrustWarningIfNeeded();
        // Show compaction info if session was compacted
        const allEntries = this.sessionManager.getEntries();
        const compactionCount = allEntries.filter((e) => e.type === "compaction").length;
        if (compactionCount > 0) {
            const times = compactionCount === 1 ? "1 time" : `${compactionCount} times`;
            this.showStatus(`Session compacted ${times}`);
        }
    }
    renderProjectTrustWarningIfNeeded() {
""",
         b"""        this.renderProjectTrustWarningIfNeeded();
    }
    renderProjectTrustWarningIfNeeded() {
"""),
    )
)


CONTEXT_CARD_SOURCE_PATCHES = (
    *(
        FilePatch(
            relative_path="node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js",
            preimage_sha256="e4c84f7e3b884533db5a8a6e6b65f34767fb3ade30a2f4213202d99e7ff4d8b6",
            old=old,
            new=new,
        )
        for old, new in (
            (b"                this.addCustomEntryToChat(item);\n",
             b"                this.addCustomEntryToChat(item, true);\n"),
            (b"                const component = new BashExecutionComponent(message.command, this.ui, message.excludeFromContext);\n",
             b'''                const component = new BashExecutionComponent(message.command, this.ui, message.excludeFromContext);
                component.contextMessageSource = message;
'''),
            (b"                    const component = new CustomMessageComponent(message, renderer, this.getMarkdownThemeWithSettings(), this.outputPad);\n",
             b'''                    const component = new CustomMessageComponent(message, renderer, this.getMarkdownThemeWithSettings(), this.outputPad);
                    component.contextMessageSource = message;
'''),
            (b"            this.session.recordBashResult(command, result, { excludeFromContext });\n",
             b'''            this.bashComponent.contextMessageSource = this.session.recordBashResult(command, result, { excludeFromContext });
'''),
            (b'''        const isDeferred = this.session.isStreaming;
        this.bashComponent = new BashExecutionComponent(command, this.ui, excludeFromContext);
''',
             b'''        const isDeferred = this.session.isStreaming;
        const component = new BashExecutionComponent(command, this.ui, excludeFromContext);
        this.bashComponent = component;
'''),
            (b"            }, { excludeFromContext, operations: eventResult?.operations });\n",
             b'''            }, { excludeFromContext, operations: eventResult?.operations,
                onMessage: message => { component.contextMessageSource = message; },
            });
'''),
        )
    ),
)


USER_CARD_SOURCE_PATCHES = (
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js",
        preimage_sha256="e4c84f7e3b884533db5a8a6e6b65f34767fb3ade30a2f4213202d99e7ff4d8b6",
        old=b'''                    if (skillBlock) {
                        // Render skill block (collapsible)
                        const component = new SkillInvocationMessageComponent(skillBlock, this.getMarkdownThemeWithSettings());
                        component.setExpanded(this.toolOutputExpanded);
                        this.chatContainer.addChild(component);
                        // Render user message separately if present
                        if (skillBlock.userMessage) {
                            this.chatContainer.addChild(new Spacer(1));
                            const userComponent = new UserMessageComponent(skillBlock.userMessage, this.getMarkdownThemeWithSettings(), this.outputPad, this.getMarkdownTransformers());
                            this.chatContainer.addChild(userComponent);
                        }
                    }
                    else {
                        const userComponent = new UserMessageComponent(textContent, this.getMarkdownThemeWithSettings(), this.outputPad, this.getMarkdownTransformers());
                        this.chatContainer.addChild(userComponent);
                    }
''',
        new=b'''                    const addUserMessageComponent = (component) => {
                        component.userMessageSource = message;
                        this.chatContainer.addChild(component);
                    };
                    if (skillBlock) {
                        // Render skill block (collapsible)
                        const component = new SkillInvocationMessageComponent(skillBlock, this.getMarkdownThemeWithSettings());
                        component.setExpanded(this.toolOutputExpanded);
                        addUserMessageComponent(component);
                        // Render user message separately if present
                        if (skillBlock.userMessage) {
                            this.chatContainer.addChild(new Spacer(1));
                            addUserMessageComponent(new UserMessageComponent(skillBlock.userMessage, this.getMarkdownThemeWithSettings(), this.outputPad, this.getMarkdownTransformers()));
                        }
                    }
                    else {
                        addUserMessageComponent(new UserMessageComponent(textContent, this.getMarkdownThemeWithSettings(), this.outputPad, this.getMarkdownTransformers()));
                    }
''',
    ),
)


MODEL_DISPLAY_PATCHES = (
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/model-search.js",
        preimage_sha256="5fbe3c08cc30c21fe38bfb3a86bb790b020b8c4a2fec8e14e57419560f790a92",
        old=b"export function getModelSearchText(item) {\n",
        new=b"""export function getModelDisplayId(model, fallback = model?.id) {
    // Keep the underlying ID for requests, saved sessions and cache reuse.
    if (model?.provider === "qwen-r9700" && model.id === "qwen3.8-27b-uncensored-mxfp4-public-snapshot-candidate") {
        return "qwen3.8-27b-uncensored-mxfp4";
    }
    return fallback;
}
export function getModelSearchText(item) {
""",
    ),
    *(
        FilePatch(
            relative_path="node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/model-selector.js",
            preimage_sha256="3873621f7d703df6d5771c20da7f07978d4cb4235ea413cc2b035785e8dea4e8",
            old=old,
            new=new,
        )
        for old, new in (
            (b'import { getModelSelectorSearchText } from "../model-search.js";\n',
             b'import { getModelDisplayId, getModelSelectorSearchText } from "../model-search.js";\n'),
            (b'                const modelText = `${item.id}`;\n',
             b'                const modelText = getModelDisplayId(item.model);\n'),
            (b'                const modelText = `  ${item.id}`;\n',
             b'                const modelText = `  ${getModelDisplayId(item.model)}`;\n'),
            (b'`  Model Name: ${selected.model.name}`',
             b'`  Model Name: ${getModelDisplayId(selected.model, selected.model.name)}`'),
        )
    ),
    *(
        FilePatch(
            relative_path="node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js",
            preimage_sha256="e4c84f7e3b884533db5a8a6e6b65f34767fb3ade30a2f4213202d99e7ff4d8b6",
            old=old,
            new=new,
            legacy=legacy,
        )
        for old, new, legacy in (
            (b'import { ModelSelectorComponent } from "./components/model-selector.js";\n',
             (b'import { ModelSelectorComponent } from "./components/model-selector.js";\n'
             b'import { getModelDisplayId } from "./model-search.js";\n'), ()),
            (b'    showStatus(message) {\n',
             (b'    showStatus(message, padded = false) {\n'
              b'        if (padded) message = `\\n${message}\\n`;\n'), ()),
            (b'\n                this.showStatus(`Model: ${model.id}`);\n',
             b'\n                this.showStatus(`Model: ${getModelDisplayId(model)}`, true);\n',
             (b'\n                this.showStatus(`Model: ${getModelDisplayId(model)}`);\n',)),
            (b'\n                    this.showStatus(`Model: ${model.id}`);\n',
             b'\n                    this.showStatus(`Model: ${getModelDisplayId(model)}`, true);\n',
             (b'\n                    this.showStatus(`Model: ${getModelDisplayId(model)}`);\n',)),
            (b'this.showStatus(`Switched to ${result.model.name || result.model.id}${thinkingStr}`);',
             b'this.showStatus(`Switched to ${result.model.name || result.model.id}${thinkingStr}`, true);', ()),
        )
    ),
)


def show_prefill_time_on_user_cards(patch: FilePatch) -> FilePatch:
    updated = patch.new
    for old, new in (
        ('''export function addQueryPrefillFooter(box, tokens) {
    box.addChild(new Spacer(1));
    box.addChild(new Text(theme.fg("muted", `Message · ${tokens.toLocaleString("en-US")} tok prefilled`), 0, 0));
}'''.encode(),
         '''export function addQueryPrefillFooter(box, tokens, prefillMs, prefillScope) {
    let timing = "";
    if (tokens > 0 && Number.isFinite(prefillMs) && prefillMs >= 0) {
        const elapsed = prefillMs < 1000 ? `${Math.round(prefillMs)}ms` : `${(prefillMs / 1000).toFixed(1)}s`;
        const scope = prefillScope === "prompt" || prefillScope === "batch" ? ` (${prefillScope})` : "";
        timing = ` in ${elapsed}${scope}`;
    }
    box.addChild(new Spacer(1));
    box.addChild(new Text(theme.fg("muted", `Message · ${tokens.toLocaleString("en-US")} tok prefilled${timing}`), 0, 0));
}'''.encode()),
        (b"    setQueryTokens(tokens) {", b"    setQueryTokens(tokens, prefillMs, prefillScope) {"),
        (b"        this.queryTokens = tokens;\n",
         b"        this.queryTokens = tokens;\n        this.queryPrefillMs = prefillMs;\n        this.queryPrefillScope = prefillScope;\n"),
        (b"addQueryPrefillFooter(this.contentBox, tokens);", b"addQueryPrefillFooter(this.contentBox, tokens, prefillMs, prefillScope);"),
        (b"addQueryPrefillFooter(this, tokens);", b"addQueryPrefillFooter(this, tokens, prefillMs, prefillScope);"),
        (b"addQueryPrefillFooter(contentBox, this.queryTokens);",
         b"addQueryPrefillFooter(contentBox, this.queryTokens, this.queryPrefillMs, this.queryPrefillScope);"),
        (b"addQueryPrefillFooter(this, this.queryTokens);",
         b"addQueryPrefillFooter(this, this.queryTokens, this.queryPrefillMs, this.queryPrefillScope);"),
    ):
        updated = updated.replace(old, new)
    if updated == patch.new:
        return patch
    return replace(patch, new=updated, legacy=(patch.new, *patch.legacy))


def show_query_overhead_on_user_cards(patch: FilePatch) -> FilePatch:
    updated = patch.new
    footer = b"export function addQueryPrefillFooter(box, tokens, prefillMs, prefillScope) {\n"
    if footer in updated:
        start = updated.index(footer)
        end = updated.index(b"/**\n", start)
        updated = updated[:start] + '''function fmtDuration(ms) {
    return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}
function isQueryDuration(ms) {
    return Number.isFinite(ms) && ms >= 0;
}
export function mergeQueryPrefill(current, row) {
    const { tokens } = row;
    if (current && current.tokens !== tokens) return current;
    const prefillMs = current?.prefillMs ?? (isQueryDuration(row.prefillMs) ? row.prefillMs : undefined);
    const prefillScope = current?.prefillScope ?? (row.prefillMs === prefillMs && prefillMs !== undefined &&
        (row.prefillScope === "prompt" || row.prefillScope === "batch") ? row.prefillScope : undefined);
    const overheadMs = current?.overheadMs ?? (isQueryDuration(row.overheadMs) ? row.overheadMs : undefined);
    if (current && prefillMs === current.prefillMs && prefillScope === current.prefillScope && overheadMs === current.overheadMs) {
        return current;
    }
    return { tokens, prefillMs, prefillScope, overheadMs };
}
export function addQueryPrefillFooter(box, { tokens, prefillMs, prefillScope, overheadMs }) {
    let timing = "";
    if (tokens > 0 && isQueryDuration(prefillMs)) {
        const scope = prefillScope ? ` (${prefillScope})` : "";
        timing = ` in ${fmtDuration(prefillMs)}${scope}`;
    }
    const overhead = isQueryDuration(overheadMs) ? ` · ${fmtDuration(overheadMs)} overhead` : "";
    box.addChild(new Spacer(1));
    box.addChild(new Text(theme.fg("muted", `Message · ${tokens.toLocaleString("en-US")} tok prefilled${timing}${overhead}`), 0, 0));
}
'''.encode() + updated[end:]
    for box, refresh in ((b"this.contentBox", b"rebuild"), (b"this", b"updateDisplay")):
        updated = updated.replace(b'''    setQueryTokens(tokens, prefillMs, prefillScope) {
        if (this.queryTokens !== undefined) return;
        this.queryTokens = tokens;
        this.queryPrefillMs = prefillMs;
        this.queryPrefillScope = prefillScope;
        addQueryPrefillFooter(''' + box + b''', tokens, prefillMs, prefillScope);
    }
''', b'''    setQueryPrefill(row) {
        const receipt = mergeQueryPrefill(this.queryPrefill, row);
        if (receipt === this.queryPrefill) return;
        this.queryPrefill = receipt;
        this.''' + refresh + b'''();
    }
''')
    for old, new in (
        (b'import { addQueryPrefillFooter }', b'import { addQueryPrefillFooter, mergeQueryPrefill }'),
        (b'''        if (this.queryTokens !== undefined) addQueryPrefillFooter(contentBox, this.queryTokens, this.queryPrefillMs, this.queryPrefillScope);
        this.contentBox = contentBox;
''', b"        if (this.queryPrefill) addQueryPrefillFooter(contentBox, this.queryPrefill);\n"),
        (b"        if (this.queryTokens !== undefined) addQueryPrefillFooter(this, this.queryTokens, this.queryPrefillMs, this.queryPrefillScope);",
         b"        if (this.queryPrefill) addQueryPrefillFooter(this, this.queryPrefill);"),
    ):
        updated = updated.replace(old, new)
    return replace(patch, new=updated, legacy=(patch.new, *patch.legacy)) if updated != patch.new else patch


USER_PREFILL_CARD_PATCHES = (
    *(
        FilePatch(
            relative_path="node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/user-message.js",
            preimage_sha256="398a34b8a979daea5614be4cbbe6ff66e7eca97e9fd855508791dcddce994bc8",
            old=old,
            new=new,
            legacy=(new.replace("Message ·".encode(), "Query ·".encode()),)
            if b"function addQueryPrefillFooter" in new else (),
        )
        for old, new in (
            (b'import { Box, Container, Markdown } from "@earendil-works/pi-tui";\n',
             b'import { Box, Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";\n'),
            (b"/**\n * Component that renders a user message\n",
             '''export function addQueryPrefillFooter(box, tokens) {
    box.addChild(new Spacer(1));
    box.addChild(new Text(theme.fg("muted", `Message · ${tokens.toLocaleString("en-US")} tok prefilled`), 0, 0));
}
/**
 * Component that renders a user message
'''.encode()),
            (b"    rebuild() {\n",
             b'''    setQueryTokens(tokens) {
        if (this.queryTokens !== undefined) return;
        this.queryTokens = tokens;
        addQueryPrefillFooter(this.contentBox, tokens);
    }
    rebuild() {
'''),
            (b"        this.addChild(contentBox);\n",
             b'''        if (this.queryTokens !== undefined) addQueryPrefillFooter(contentBox, this.queryTokens);
        this.contentBox = contentBox;
        this.addChild(contentBox);
'''),
        )
    ),
    *(
        FilePatch(
            relative_path="node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/skill-invocation-message.js",
            preimage_sha256="0359e635205e39e88ecd5803694c7224dce9cf455751817d98811b91ca9f5145",
            old=old,
            new=new,
        )
        for old, new in (
            (b'import { keyText } from "./keybinding-hints.js";\n',
             b'''import { keyText } from "./keybinding-hints.js";
import { addQueryPrefillFooter } from "./user-message.js";
'''),
            (b"    updateDisplay() {\n",
             b'''    setQueryTokens(tokens) {
        if (this.queryTokens !== undefined) return;
        this.queryTokens = tokens;
        addQueryPrefillFooter(this, tokens);
    }
    updateDisplay() {
'''),
            (b'''            this.addChild(new Text(line, 0, 0));
        }
    }
''',
             b'''            this.addChild(new Text(line, 0, 0));
        }
        if (this.queryTokens !== undefined) addQueryPrefillFooter(this, this.queryTokens);
    }
'''),
        )
    ),
)
USER_PREFILL_CARD_PATCHES = tuple(
    show_query_overhead_on_user_cards(show_prefill_time_on_user_cards(patch)) for patch in USER_PREFILL_CARD_PATCHES
)


def remove_transcript_separators(patch: FilePatch) -> FilePatch:
    updated = patch.new
    if patch.relative_path == INTERACTIVE_RENDERER:
        if patch in TOOL_TRANSCRIPT_BOUNDARY_PATCHES or updated.startswith(b"    useCompactToolSpacing() {\n"):
            updated = patch.old
        elif updated.startswith(b"    showError(errorMessage) {\n"):
            updated = b'''    showError(errorMessage) {
        this.chatContainer.addChild(new Text(theme.fg("error", `Error: ${errorMessage}`), this.outputPad, 0));
'''
        elif b"const precedingNotice = previous instanceof AssistantMessageComponent" in updated:
            updated = b'''                if (textContent) {
                    const skillInvocation = parseSkillBlock(textContent);
'''
        else:
            updated = b"".join(line for line in updated.splitlines(keepends=True) if line.strip() not in {
                b"compactSpacing: this.useCompactToolSpacing(),",
                b"footer.isStoppedResponseFooter = true;",
                b"this.chatContainer.addChild(new Spacer(1));",
            })
            if b"const addUserMessageComponent =" in updated:
                updated = updated.replace(b"skillBlock", b"skillInvocation")
    elif patch.relative_path == ASSISTANT_RENDERER:
        if updated.startswith(b"    get endsWithTurnTotal() {\n"):
            updated = patch.old
        else:
            updated = updated.replace(b"            this.contentContainer.addChild(new Spacer(1));\n", b"")
            updated = updated.replace(
                b"                    // The next message or the editor already supplies its own padding.\n"
                b'                    this.addResponseMetrics(total, answerBg, "Total");\n',
                b'                    this.addResponseMetrics(total, answerBg, "Total");\n'
                b"                    this.contentContainer.addChild(answerPadding);\n",
            )
    return replace(patch, new=updated, legacy=(patch.new, *patch.legacy)) if updated != patch.new else patch


def without_spacer(path: str, preimage: str, old: bytes) -> FilePatch:
    new = b"".join(line for line in old.splitlines(keepends=True) if b"addChild(new Spacer(1))" not in line)
    return FilePatch(path, preimage, old, new)


TRANSCRIPT_SPACER_PATCHES = (
    *(without_spacer(INTERACTIVE_RENDERER, "e4c84f7e3b884533db5a8a6e6b65f34767fb3ade30a2f4213202d99e7ff4d8b6", old)
      for old in (
          b'''                    else {
                        this.chatContainer.addChild(new Spacer(1));
                        this.chatContainer.addChild(new Text(theme.fg("error", event.errorMessage), 1, 0));
''',
          b'''            case "compactionSummary": {
                this.chatContainer.addChild(new Spacer(1));
                const component = new CompactionSummaryMessageComponent''',
          b'''            case "branchSummary": {
                this.chatContainer.addChild(new Spacer(1));
                const component = new BranchSummaryMessageComponent''',
          b'''        const text = theme.fg("warning", `${label}: ${reBilled}`);
        this.chatContainer.addChild(new Spacer(1));
        this.chatContainer.addChild(new Text(text, 1, 0));
''',
          b'''    showWarning(warningMessage) {
        this.chatContainer.addChild(new Spacer(1));
        this.chatContainer.addChild(new Text(theme.fg("warning", `Warning: ${warningMessage}`), 1, 0));
''',
          b'''        const note = release.note?.trim();
        this.chatContainer.addChild(new Spacer(1));
        this.chatContainer.addChild(new DynamicBorder''',
          b'''        const packageLines = packages.map((pkg) => `- ${pkg}`).join("\\n");
        this.chatContainer.addChild(new Spacer(1));
        this.chatContainer.addChild(new DynamicBorder''',
          b'''                    };
                    this.chatContainer.addChild(new Spacer(1));
                    this.showStatusIndicator(new BranchSummaryStatusIndicator(this.ui));
''',
          b'''            if (currentName) {
                this.chatContainer.addChild(new Spacer(1));
                this.chatContainer.addChild(new Text(theme.fg("dim", `Session name: ${currentName}`), 1, 0));
''',
          b'''        }
        this.chatContainer.addChild(new Spacer(1));
        this.chatContainer.addChild(new Text(theme.fg("dim", `Session name set: ${sessionName ?? name}`), 1, 0));
''',
          b'''        }
        this.chatContainer.addChild(new Spacer(1));
        this.chatContainer.addChild(new Text(info, 1, 0));
''',
          b'''            : "No changelog entries found.";
        this.chatContainer.addChild(new Spacer(1));
        this.chatContainer.addChild(new DynamicBorder());
''',
          b'''        }
        this.chatContainer.addChild(new Spacer(1));
        this.chatContainer.addChild(new DynamicBorder());
        this.chatContainer.addChild(new Text(theme.bold(theme.fg("accent", "Keyboard Shortcuts")), 1, 0));
''',
          '''            }
            this.chatContainer.addChild(new Spacer(1));
            this.chatContainer.addChild(new Text(`${theme.fg("accent", "✓ New session started")}`, 1, 1));
'''.encode(),
          '''        fs.writeFileSync(debugLogPath, debugData);
        this.chatContainer.addChild(new Spacer(1));
        this.chatContainer.addChild(new Text(`${theme.fg("accent", "✓ Debug log written")}\\n${theme.fg("muted", debugLogPath)}`, 1, 1));
'''.encode(),
          b'''    handleArminSaysHi() {
        this.chatContainer.addChild(new Spacer(1));
        this.chatContainer.addChild(new ArminComponent(this.ui));
''',
          b'''    handleDementedDelves() {
        this.chatContainer.addChild(new Spacer(1));
        this.chatContainer.addChild(new EarendilAnnouncementComponent());
''',
          b'''    handleDaxnuts() {
        this.chatContainer.addChild(new Spacer(1));
        this.chatContainer.addChild(new DaxnutsComponent(this.ui));
''',
      )),
    *(without_spacer(ASSISTANT_RENDERER, ASSISTANT_RENDERER_PREIMAGE, old) for old in (
        b'''        if (message.stopReason === "length") {
            this.contentContainer.addChild(new Spacer(1));
            this.contentContainer.addChild(new Text(theme.fg("error", "Response was truncated before completion."), this.outputPad, 0));
''',
        b'''                    : "Operation aborted";
                this.contentContainer.addChild(new Spacer(1));
                this.contentContainer.addChild(new Text(theme.fg("error", abortMessage), this.outputPad, 0));
''',
        b'''                const errorMsg = message.errorMessage || "Unknown error";
                this.contentContainer.addChild(new Spacer(1));
                this.contentContainer.addChild(new Text(theme.fg("error", `Error: ${errorMsg}`), this.outputPad, 0));
''',
    )),
    *(FilePatch(INTERACTIVE_RENDERER, "e4c84f7e3b884533db5a8a6e6b65f34767fb3ade30a2f4213202d99e7ff4d8b6", old, new)
      for old, new in (
          (b'''            return;
        }
        if (this.chatContainer.children.length > 0) {
            this.chatContainer.addChild(new Spacer(1));
        }
        this.chatContainer.addChild(new DynamicBorder());
        if (this.settingsManager.getCollapseChangelog()) {
''', b'''            return;
        }
        this.chatContainer.addChild(new DynamicBorder());
        if (this.settingsManager.getCollapseChangelog()) {
'''),
          (b'''            return;
        }
        if (this.chatContainer.children.length > 0) {
            this.chatContainer.addChild(new Spacer(1));
        }
        this.chatContainer.addChild(new Text(theme.fg("warning", `This project is not trusted.''',
           b'''            return;
        }
        this.chatContainer.addChild(new Text(theme.fg("warning", `This project is not trusted.'''),
          (b'''    // Status line tracking (for mutating immediately-sequential status updates)
    lastStatusSpacer = undefined;
    lastStatusText = undefined;
    managedToolStatusStarted = false;
    // Streaming message tracking
''', b'''    // Status line tracking (for mutating immediately-sequential status updates)
    lastStatusText = undefined;
    // Streaming message tracking
'''),
          (b'''    showManagedToolStatus(status) {
        if (!this.managedToolStatusStarted) {
            this.chatContainer.addChild(new Spacer(1));
            this.managedToolStatusStarted = true;
        }
        const message = status.type === "warning" ? `Warning: ${status.message}` : status.message;
        const color = status.type === "warning" ? "warning" : "dim";
        this.chatContainer.addChild(new Text(theme.fg(color, message), 1, 0));
        this.lastStatusSpacer = undefined;
        this.lastStatusText = undefined;
''', b'''    showManagedToolStatus(status) {
        const message = status.type === "warning" ? `Warning: ${status.message}` : status.message;
        const color = status.type === "warning" ? "warning" : "dim";
        this.chatContainer.addChild(new Text(theme.fg(color, message), 1, 0));
        this.lastStatusText = undefined;
'''),
          (b'''        const children = this.chatContainer.children;
        const last = children.length > 0 ? children[children.length - 1] : undefined;
        const secondLast = children.length > 1 ? children[children.length - 2] : undefined;
        if (last && secondLast && last === this.lastStatusText && secondLast === this.lastStatusSpacer) {
            this.lastStatusText.setText(theme.fg("dim", message));
            this.ui.requestRender();
            return;
        }
        const spacer = new Spacer(1);
        const text = new Text(theme.fg("dim", message), 1, 0);
        this.chatContainer.addChild(spacer);
        this.chatContainer.addChild(text);
        this.lastStatusSpacer = spacer;
        this.lastStatusText = text;
''', b'''        const last = this.chatContainer.children.at(-1);
        if (last && last === this.lastStatusText) {
            last.setText(theme.fg("dim", message));
            this.ui.requestRender();
            return;
        }
        const text = new Text(theme.fg("dim", message), 1, 0);
        this.chatContainer.addChild(text);
        this.lastStatusText = text;
'''),
      )),
    *(FilePatch(
        "node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/bash-execution.js",
        "605b02b0108c767aa2ee2125cc97eb33806fe421b2dc53c8a7d5b231f4a6f558", old, new,
    ) for old, new in (
        (b'import { Container, Loader, Spacer, Text } from "@earendil-works/pi-tui";\n',
         b'import { Container, Loader, Text } from "@earendil-works/pi-tui";\n'),
        (b'''        const borderColor = (str) => theme.fg(colorKey, str);
        // Add spacer
        this.addChild(new Spacer(1));
        // Top border
''', b'''        const borderColor = (str) => theme.fg(colorKey, str);
        // Top border
'''),
    )),
    without_spacer(
        "node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/custom-message.js",
        "848f981da26ab064b16d07be3e88fc2dcb86f5c290f6048ca3a5bc1765530973",
        b'''        this.outputPad = outputPad;
        this.addChild(new Spacer(1));
        // Create box with purple background (used for default rendering)
''',
    ),
    *(FilePatch(
        "node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/custom-entry.js",
        "b7fa09b49d1ac9e12f6d86fd030f91e221fbd05cd749188644aa5d04495eb38b", old, new,
    ) for old, new in (
        (b'import { Box, Container, Spacer, Text } from "@earendil-works/pi-tui";\n',
         b'import { Box, Container, Text } from "@earendil-works/pi-tui";\n'),
        (b'''        this.customComponent = component;
        this.addChild(new Spacer(1));
        this.addChild(component);
''', b'''        this.customComponent = component;
        this.addChild(component);
'''),
    )),
)
