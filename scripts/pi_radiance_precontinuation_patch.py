"""Radiance stream compaction, tool-cycle telemetry, and prefill receipt patches."""


from dataclasses import replace

from pi_precontinuation_patch_types import FilePatch, sha256
from pi_precontinuation_presentation_patch import (
    ASSISTANT_RENDERER,
    ASSISTANT_RENDERER_PREIMAGE,
    INTERACTIVE_RENDERER,
    USER_CARD_SOURCE_PATCHES,
    render_deleted_context_entries,
    style_context_selections,
)

CACHE_REUSE_PREVIEW_STATE = b"""            getContextUsage: () => this.getContextUsage(),
            getCacheReusePreviewState: (validate) => {
                if (!this.isIdle || this.isCompacting || this.isBashRunning ||
                    this._pendingBashMessages.length || this._pendingNextTurnMessages.length ||
                    this.pendingMessageCount || this._retryAttempt) return undefined;
                if (validate) {
                    const settings = this.settingsManager.getCompactionSettings();
                    const assistant = this._findLastAssistantMessage();
                    const compaction = settings.enabled && assistant
                        ? getLatestCompactionEntry(this.sessionManager.getBranch()) : undefined;
                    if (settings.enabled && assistant &&
                        (!compaction || assistant.timestamp > new Date(compaction.timestamp).getTime())) {
                        const used = assistant.usage ? calculateContextTokens(assistant.usage) : 0;
                        if (!used || ["error", "length"].includes(assistant.stopReason) ||
                            shouldCompact(used, this.model?.contextWindow ?? 0, settings) ||
                            isContextOverflow(assistant, this.model?.contextWindow ?? 0)) return undefined;
                    }
                }
                return {
                    messages: this.agent.state.messages,
                    tools: this.agent.state.tools,
                    systemPrompt: this._baseSystemPrompt,
                    blockImages: this.settingsManager.getBlockImages(),
                    convertToLlm: this.agent.convertToLlm,
                };
            },
"""


CACHE_REUSE_PREVIEW_PATCHES = (
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/runner.js",
        preimage_sha256="b39d59b8f86693b9aca15f13e14f367fce9a0ad8ed7ce9ad17950906f226951d",
        old=b"""        this.getContextUsageFn = contextActions.getContextUsage;
""",
        new=b"""        this.getContextUsageFn = contextActions.getContextUsage;
        this.getCacheReusePreviewStateFn = contextActions.getCacheReusePreviewState;
""",
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/runner.js",
        preimage_sha256="b39d59b8f86693b9aca15f13e14f367fce9a0ad8ed7ce9ad17950906f226951d",
        old=b"""            getContextUsage: () => {
                runner.assertActive();
                return runner.getContextUsageFn();
            },
""",
        new=b"""            getContextUsage: () => {
                runner.assertActive();
                return runner.getContextUsageFn();
            },
            getCacheReusePreviewState: (allowedHooks, validate) => {
                runner.assertActive();
                const hooks = {};
                for (const event of ["input", "before_agent_start", "context", "before_provider_request"]) {
                    hooks[event] = runner.extensions.flatMap(extension =>
                        extension.handlers.get(event)?.length ? [extension.path] : []);
                    const allowed = allowedHooks?.[event] ?? [];
                    if (hooks[event].some(path => !allowed.includes(path))) return undefined;
                }
                const state = runner.getCacheReusePreviewStateFn?.(validate);
                return state && { ...state, hooks };
            },
""",
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js",
        preimage_sha256="dec5883a233163881bb22afbbcdaecb30141efe3d2bcff62348335dc98d6cf8f",
        old=b"""            getContextUsage: () => this.getContextUsage(),
""",
        new=CACHE_REUSE_PREVIEW_STATE.replace(
            b"""                if (validate) {
                    const settings = this.settingsManager.getCompactionSettings();
                    const assistant = this._findLastAssistantMessage();
                    const compaction = settings.enabled && assistant
                        ? getLatestCompactionEntry(this.sessionManager.getBranch()) : undefined;
                    if (settings.enabled && assistant &&
                        (!compaction || assistant.timestamp > new Date(compaction.timestamp).getTime())) {
                        const used = assistant.usage ? calculateContextTokens(assistant.usage) : 0;
                        if (!used || ["error", "length"].includes(assistant.stopReason) ||
                            shouldCompact(used, this.model?.contextWindow ?? 0, settings) ||
                            isContextOverflow(assistant, this.model?.contextWindow ?? 0)) return undefined;
                    }
                }
""",
            b"""                if (validate && this._getAutoCompactionReason(this._findLastAssistantMessage())) return undefined;
""",
        ),
        legacy=(CACHE_REUSE_PREVIEW_STATE,),
    ),
)


COMPACTION_HISTORY_PATCHES = (
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js",
        preimage_sha256="bb34e517ffed0abf8fb7782d220d6fe10d3d4dcf4d23aa42cb127c63efffa903",
        # The host has the earlier project-local session-directory patch. The
        # Opsec guest keeps Pi's default encoded-cwd directory; authenticate both
        # complete public SDK baselines without changing either directory policy.
        alternate_preimage_sha256=("af809d47818a3bf6a10173c167905e013ad7303261919a5a35a8466b801daf2e",),
        old=b"""        return [createCompactionSummaryMessage(entry.summary, entry.tokensBefore, entry.timestamp)];
""",
        new=b"""        // Old Radiance entries saved a stale pre-filter usage estimate. Project
        // their recorded selected-history tokenizer count without rewriting JSONL.
        const historicalTokens = entry.details?.contract === "radiance-prefix-compaction-v1"
            ? entry.details.historicalTokens
            : undefined;
        const tokensBefore = Number.isSafeInteger(historicalTokens) && historicalTokens >= 0
            ? historicalTokens
            : entry.tokensBefore;
        return [createCompactionSummaryMessage(entry.summary, tokensBefore, entry.timestamp)];
""",
    ),
)


COMPACTION_TIMING_RECEIPT_PATCHES = (
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js",
        preimage_sha256="e4c84f7e3b884533db5a8a6e6b65f34767fb3ade30a2f4213202d99e7ff4d8b6",
        old=b"""    addCustomEntryToChat(entry) {
        const renderer = this.session.extensionRunner.getEntryRenderer(entry.customType);
        if (!renderer) {
            return;
        }
        const component = new CustomEntryComponent(entry, renderer);
        component.setExpanded(this.toolOutputExpanded);
        if (!component.hasContent()) {
            return;
        }
        if (this.streamingComponent) {
            const streamingIndex = this.chatContainer.children.indexOf(this.streamingComponent);
            if (streamingIndex >= 0) {
                this.chatContainer.children.splice(streamingIndex, 0, component);
                return;
            }
        }
        this.chatContainer.addChild(component);
    }
""",
        new=b"""    addCustomEntryToChat(entry) {
        if (entry.customType === "qwen-radiance-compaction-timing-v1") {
            const timing = entry.data;
            if (timing && typeof timing.compactionEntryId === "string" &&
                Number.isSafeInteger(timing.elapsedMs) && timing.elapsedMs >= 0) {
                for (let index = this.chatContainer.children.length - 1; index >= 0; index--) {
                    const component = this.chatContainer.children[index];
                    if (component instanceof CompactionSummaryMessageComponent) {
                        component.setElapsedMs(timing.elapsedMs);
                        break;
                    }
                }
            }
            return;
        }
        const renderer = this.session.extensionRunner.getEntryRenderer(entry.customType);
        if (!renderer) {
            return;
        }
        const component = new CustomEntryComponent(entry, renderer);
        component.setExpanded(this.toolOutputExpanded);
        if (!component.hasContent()) {
            return;
        }
        if (this.streamingComponent) {
            const streamingIndex = this.chatContainer.children.indexOf(this.streamingComponent);
            if (streamingIndex >= 0) {
                this.chatContainer.children.splice(streamingIndex, 0, component);
                return;
            }
        }
        this.chatContainer.addChild(component);
    }
""",
        legacy=(b"""    addCustomEntryToChat(entry) {
        if (entry.customType === "qwen-radiance-compaction-timing-v1") {
            const timing = entry.data;
            if (timing && entry.parentId === timing.compactionEntryId &&
                Number.isSafeInteger(timing.elapsedMs) && timing.elapsedMs >= 0) {
                for (let index = this.chatContainer.children.length - 1; index >= 0; index--) {
                    const component = this.chatContainer.children[index];
                    if (component instanceof CompactionSummaryMessageComponent) {
                        component.setElapsedMs(timing.elapsedMs);
                        break;
                    }
                }
            }
            return;
        }
        const renderer = this.session.extensionRunner.getEntryRenderer(entry.customType);
        if (!renderer) {
            return;
        }
        const component = new CustomEntryComponent(entry, renderer);
        component.setExpanded(this.toolOutputExpanded);
        if (!component.hasContent()) {
            return;
        }
        if (this.streamingComponent) {
            const streamingIndex = this.chatContainer.children.indexOf(this.streamingComponent);
            if (streamingIndex >= 0) {
                this.chatContainer.children.splice(streamingIndex, 0, component);
                return;
            }
        }
        this.chatContainer.addChild(component);
    }
""",),
    ),
)


STREAM_COMPACTION_TRANSCRIPT_PATCHES = (
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js",
        preimage_sha256="dec5883a233163881bb22afbbcdaecb30141efe3d2bcff62348335dc98d6cf8f",
        old=b'import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";\n',
        new=b'import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";\n',
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js",
        preimage_sha256="bb34e517ffed0abf8fb7782d220d6fe10d3d4dcf4d23aa42cb127c63efffa903",
        alternate_preimage_sha256=("af809d47818a3bf6a10173c167905e013ad7303261919a5a35a8466b801daf2e",),
        old=b"""    const contextEntries = [compaction];
    let foundFirstKept = false;
""",
        new=b"""    const contextEntries = [compaction];
    // One oversized interrupted turn remains whole in JSONL but cannot be a
    // bounded recent tail. The Radiance checkpoint explicitly records this
    // empty-tail projection; reloading follows the same committed boundary.
    if (compaction.details?.contract === "radiance-prefix-compaction-v1" &&
        compaction.details?.streamCompaction?.contract === "radiance-stream-compaction-v1" &&
        compaction.details.streamCompaction.emptyRetainedTail === true) {
        contextEntries.push(...path.slice(compactionIdx + 1));
        return contextEntries;
    }
    let foundFirstKept = false;
""",
    ),
)


# The session owns the decision and durable commit; agent-core owns stream
# cancellation and the otherwise forbidden continuation from an assistant.
# Keep both sides byte-authenticated against the complete pinned SDK sources.
STREAM_COMPACTION_GATE_PATCHES = (
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js",
        preimage_sha256="dec5883a233163881bb22afbbcdaecb30141efe3d2bcff62348335dc98d6cf8f",
        old=b"""    // Track last assistant message for auto-compaction check
    _lastAssistantMessage = undefined;
""",
        new=b"""    // Track last assistant message for auto-compaction check
    _lastAssistantMessage = undefined;
    _streamCompactionStream = undefined;
    _streamCompactionAttempt = undefined;
    _streamCompactionResume = false;
    _streamCompactionCancelledRun = false;
    _syncStreamCompactionTranscript() {
        const sessionFile = this.sessionManager.getSessionFile();
        if (!sessionFile) throw new Error("Automatic stream compaction requires a persistent session transcript");
        const file = openSync(sessionFile, "r");
        try { fsyncSync(file); } finally { closeSync(file); }
        const directory = openSync(dirname(sessionFile), "r");
        try { fsyncSync(directory); } finally { closeSync(directory); }
    }
    _cancelStreamCompaction() {
        const attempt = this._streamCompactionAttempt;
        if (!attempt) return;
        attempt.cancelled = true;
        this._streamCompactionCancelledRun = true;
        this._streamCompactionResume = false;
        this._autoCompactionAbortController?.abort();
    }
    _canContinueStreamCompaction(attempt) {
        const model = this.model;
        return !attempt.cancelled && this.settingsManager.getCompactionSettings().enabled &&
            model?.provider === attempt.provider && model?.id === attempt.model &&
            model?.api === attempt.api && this.sessionManager.getSessionId() === attempt.sessionId;
    }
    _observeStreamCompaction(event) {
        const message = event.message;
        if (event.type === "message_start" && message?.role === "assistant") {
            this._streamCompactionStream = {
                signal: this.agent.signal, timestamp: message.timestamp,
                provider: message.provider, model: message.model, api: message.api,
                compactionId: getLatestCompactionEntry(this.sessionManager.getBranch())?.id,
                sessionId: this.sessionManager.getSessionId(), promptTokens: undefined, outputTokens: -1,
            };
            return;
        }
        const stream = this._streamCompactionStream;
        if (!stream || stream.signal !== this.agent.signal || message?.role !== "assistant" ||
            message.timestamp !== stream.timestamp || message.provider !== stream.provider ||
            message.model !== stream.model || message.api !== stream.api) return;
        if (event.type === "message_end") {
            const attempt = this._streamCompactionAttempt;
            if (attempt?.stream === stream) {
                // A natural stop that wins the final-token race has completed the
                // task. Compact it, but do not produce a second answer. A tool
                // draft that races cancellation must remain unexecuted.
                attempt.completed = message.stopReason === "stop" &&
                    !message.content.some((block) => block.type === "toolCall");
                if (!attempt.completed && message.stopReason !== "error") {
                    message.stopReason = "aborted";
                    message.errorMessage = "Interrupted for automatic context compaction.";
                }
                attempt.finalMessage = message;
            }
            this._streamCompactionStream = undefined;
            return;
        }
        if (event.type !== "message_update" || this._streamCompactionAttempt || stream.signal?.aborted) return;
        const model = this.model;
        const settings = this.settingsManager.getCompactionSettings();
        if (!settings.enabled || model?.provider !== "qwen-r9700" || model?.api !== "openai-completions" ||
            model?.id !== "qwen3.8-27b-uncensored-mxfp4-public-snapshot-candidate" ||
            model.provider !== stream.provider || model.id !== stream.model || model.api !== stream.api ||
            this.sessionManager.getSessionId() !== stream.sessionId ||
            getLatestCompactionEntry(this.sessionManager.getBranch())?.id !== stream.compactionId) return;
        const usage = message.usage;
        if (![usage?.input, usage?.output, usage?.cacheRead, usage?.cacheWrite].every(
            (value) => Number.isSafeInteger(value) && value >= 0,
        )) return;
        const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
        const tokens = promptTokens + usage.output;
        if (promptTokens <= 0 || !Number.isSafeInteger(tokens) ||
            (usage.totalTokens !== undefined && usage.totalTokens !== 0 && usage.totalTokens !== tokens) ||
            (stream.promptTokens !== undefined && stream.promptTokens !== promptTokens) ||
            usage.output < stream.outputTokens) return;
        stream.promptTokens = promptTokens;
        stream.outputTokens = usage.output;
        const window = model.contextWindow;
        const reserve = settings.reserveTokens;
        if (!Number.isSafeInteger(window) || window <= 0 ||
            !Number.isSafeInteger(reserve) || reserve < 0 || reserve >= window) return;
        const threshold = Math.min(240000, window - reserve);
        if (tokens < threshold) return;
        this._streamCompactionAttempt = {
            stream, provider: stream.provider, model: stream.model, api: stream.api,
            sessionId: stream.sessionId, compactionId: stream.compactionId,
            tokens, threshold, cancelled: false, persistedMessage: undefined,
        };
        // Never await session.abort()/waitForIdle() inside the awaited agent
        // listener. The provider unwinds, message_end persists, and finishRun()
        // shuts the stream down before _handlePostAgentRun starts compaction.
        this.agent.abort();
    }
""",
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js",
        preimage_sha256="dec5883a233163881bb22afbbcdaecb30141efe3d2bcff62348335dc98d6cf8f",
        old=b"""    _handleAgentEvent = async (event) => {
        // When a user message starts, check if it's from either queue and remove it BEFORE emitting
""",
        new=b"""    _handleAgentEvent = async (event) => {
        this._observeStreamCompaction(event);
        // When a user message starts, check if it's from either queue and remove it BEFORE emitting
""",
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js",
        preimage_sha256="dec5883a233163881bb22afbbcdaecb30141efe3d2bcff62348335dc98d6cf8f",
        old=b"""                this.sessionManager.appendMessage(event.message);
            }
            // Other message types (bashExecution, compactionSummary, branchSummary) are persisted elsewhere
""",
        new=b"""                const recordPersistence = this.model?.provider === "qwen-r9700" &&
                    (event.message.role === "assistant" || event.message.role === "toolResult");
                const persistStartedAt = recordPersistence ? performance.now() : undefined;
                this.sessionManager.appendMessage(event.message);
                if (persistStartedAt !== undefined) {
                    const elapsedMs = performance.now() - persistStartedAt;
                    const key = Symbol.for("qwen-r9700:tool-cycle-persist:v1");
                    if (Object.isExtensible(event.message) && !Object.hasOwn(event.message, key)) {
                        Object.defineProperty(event.message, key, { value: elapsedMs });
                    }
                }
                const attempt = this._streamCompactionAttempt;
                if (attempt?.finalMessage === event.message) attempt.persistedMessage = event.message;
            }
            // Other message types (bashExecution, compactionSummary, branchSummary) are persisted elsewhere
""",
        legacy=(b"""                this.sessionManager.appendMessage(event.message);
                const attempt = this._streamCompactionAttempt;
                if (attempt?.finalMessage === event.message) attempt.persistedMessage = event.message;
            }
            // Other message types (bashExecution, compactionSummary, branchSummary) are persisted elsewhere
""",),
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js",
        preimage_sha256="dec5883a233163881bb22afbbcdaecb30141efe3d2bcff62348335dc98d6cf8f",
        old=b"""    async _runAgentPrompt(messages) {
        this._isAgentRunActive = true;
        try {
            await this.agent.prompt(messages);
            while (await this._handlePostAgentRun()) {
                await this.agent.continue();
            }
""",
        new=b"""    async _runAgentPrompt(messages) {
        this._isAgentRunActive = true;
        this._streamCompactionCancelledRun = false;
        try {
            await this.agent.prompt(messages);
            while (await this._handlePostAgentRun()) {
                const resumeInterruptedAfterCompaction = this._streamCompactionResume;
                const pendingStreamCompaction = this._streamCompactionAttempt;
                this._streamCompactionResume = false;
                this._streamCompactionAttempt = undefined;
                if (this._streamCompactionCancelledRun ||
                    (pendingStreamCompaction && !this._canContinueStreamCompaction(pendingStreamCompaction))) break;
                await this.agent.continue({ resumeInterruptedAfterCompaction });
            }
""",
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js",
        preimage_sha256="dec5883a233163881bb22afbbcdaecb30141efe3d2bcff62348335dc98d6cf8f",
        old=b"""    async _handlePostAgentRun() {
        const msg = this._lastAssistantMessage;
        this._lastAssistantMessage = undefined;
        if (!msg) {
""",
        new=b"""    async _handlePostAgentRun() {
        const msg = this._lastAssistantMessage;
        this._lastAssistantMessage = undefined;
        const attempt = this._streamCompactionAttempt;
        if (attempt) {
            let continuationReady = false;
            try {
                if (this.agent.state.isStreaming || !attempt.persistedMessage ||
                    attempt.persistedMessage !== msg || msg.stopReason === "error" ||
                    !this._canContinueStreamCompaction(attempt) ||
                    getLatestCompactionEntry(this.sessionManager.getBranch())?.id !== attempt.compactionId) return false;
                const willRetry = !attempt.completed;
                const continued = await this._runAutoCompaction("threshold", willRetry, attempt);
                const committed = getLatestCompactionEntry(this.sessionManager.getBranch())?.id;
                if (!continued || !committed || committed === attempt.compactionId ||
                    !this._canContinueStreamCompaction(attempt)) return false;
                this._streamCompactionResume = willRetry;
                continuationReady = true;
                return true;
            }
            finally {
                // Keep cancellation reachable until the awaiting prompt loop
                // actually starts continuation, including its microtask gap.
                if (!continuationReady) this._streamCompactionAttempt = undefined;
            }
        }
        if (this._streamCompactionCancelledRun) return false;
        if (!msg) {
""",
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js",
        preimage_sha256="dec5883a233163881bb22afbbcdaecb30141efe3d2bcff62348335dc98d6cf8f",
        old=b"""    async abort() {
        this.abortRetry();
""",
        new=b"""    async abort() {
        this._cancelStreamCompaction();
        this.abortRetry();
""",
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js",
        preimage_sha256="dec5883a233163881bb22afbbcdaecb30141efe3d2bcff62348335dc98d6cf8f",
        old=b"""    async _emitModelSelect(nextModel, previousModel, source) {
        if (modelsAreEqual(previousModel, nextModel))
""",
        new=b"""    async _emitModelSelect(nextModel, previousModel, source) {
        if (!modelsAreEqual(previousModel, nextModel)) this._cancelStreamCompaction();
        if (modelsAreEqual(previousModel, nextModel))
""",
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js",
        preimage_sha256="dec5883a233163881bb22afbbcdaecb30141efe3d2bcff62348335dc98d6cf8f",
        old=b"""    abortCompaction() {
        this._compactionAbortController?.abort();
""",
        new=b"""    abortCompaction() {
        this._cancelStreamCompaction();
        this._compactionAbortController?.abort();
""",
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js",
        preimage_sha256="dec5883a233163881bb22afbbcdaecb30141efe3d2bcff62348335dc98d6cf8f",
        old=b"""    async _runAutoCompaction(reason, willRetry) {
""",
        new=b"""    async _runAutoCompaction(reason, willRetry, streamAttempt) {
""",
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js",
        preimage_sha256="dec5883a233163881bb22afbbcdaecb30141efe3d2bcff62348335dc98d6cf8f",
        old=b"""            const { model: requestModel, apiKey, headers, env } = await this._getSummarizationRequestAuth(this.model);
            const pathEntries = this.sessionManager.getBranch();
            const preparation = prepareCompaction(pathEntries, settings);
""",
        new=b"""            if (streamAttempt) this._syncStreamCompactionTranscript();
            const { model: requestModel, apiKey, headers, env } = await this._getSummarizationRequestAuth(this.model);
            const sourceRevision = this.sessionManager.leafRevision;
            const pathEntries = this.sessionManager.getBranch();
            const preparation = prepareCompaction(pathEntries, settings);
""",
        legacy=(b"""            if (streamAttempt) this._syncStreamCompactionTranscript();
            const { model: requestModel, apiKey, headers, env } = await this._getSummarizationRequestAuth(this.model);
            const pathEntries = this.sessionManager.getBranch();
            const preparation = prepareCompaction(pathEntries, settings);
""",),
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js",
        preimage_sha256="dec5883a233163881bb22afbbcdaecb30141efe3d2bcff62348335dc98d6cf8f",
        old=b"""                    willRetry: false,
                });
                return false;
            }
            this.sessionManager.appendCompaction(summary, firstKeptEntryId, tokensBefore, details, fromExtension, usage);
            const newEntries = this.sessionManager.getEntries();
""",
        new=b"""                    willRetry: false,
                });
                return false;
            }
            if (this.sessionManager.leafRevision !== sourceRevision) {
                throw new Error("The session branch changed during compaction");
            }
            const compactionEntryId = this.sessionManager.appendCompaction(summary, firstKeptEntryId, tokensBefore, details, fromExtension, usage);
            // A streamed-task restart requires the checkpoint itself and its
            // directory entry to be durable before context replacement/cleanup.
            if (streamAttempt) this._syncStreamCompactionTranscript();
""",
        legacy=(b"""                    willRetry: false,
                });
                return false;
            }
            this.sessionManager.appendCompaction(summary, firstKeptEntryId, tokensBefore, details, fromExtension, usage);
            // A streamed-task restart requires the checkpoint itself and its
            // directory entry to be durable before context replacement/cleanup.
            if (streamAttempt) this._syncStreamCompactionTranscript();
            const newEntries = this.sessionManager.getEntries();
""",),
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js",
        preimage_sha256="dec5883a233163881bb22afbbcdaecb30141efe3d2bcff62348335dc98d6cf8f",
        old=b"""            this._emit({ type: "compaction_start", reason });
            this._autoCompactionAbortController = new AbortController();
            started = true;
""",
        new=b"""            if (streamAttempt && !this._canContinueStreamCompaction(streamAttempt)) return false;
            // Install cancellation before notifying the UI. Escape from a
            // compaction_start listener must cancel this very attempt.
            this._autoCompactionAbortController = new AbortController();
            started = true;
            this._emit({ type: "compaction_start", reason });
""",
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js",
        preimage_sha256="dec5883a233163881bb22afbbcdaecb30141efe3d2bcff62348335dc98d6cf8f",
        old=b"""                    customInstructions: undefined,
                    reason,
                    willRetry,
                    signal: this._autoCompactionAbortController.signal,
""",
        new=b"""                    customInstructions: undefined,
                    reason,
                    willRetry,
                    ...(streamAttempt ? { streamCompaction: {
                        contract: "radiance-stream-compaction-v1",
                        tokens: streamAttempt.tokens, threshold: streamAttempt.threshold,
                        interruptedMessageTimestamp: streamAttempt.persistedMessage.timestamp,
                        completed: streamAttempt.completed,
                    } } : {}),
                    signal: this._autoCompactionAbortController.signal,
""",
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js",
        preimage_sha256="dec5883a233163881bb22afbbcdaecb30141efe3d2bcff62348335dc98d6cf8f",
        old=b"""            if (this._autoCompactionAbortController.signal.aborted) {
""",
        new=b"""            if (this._autoCompactionAbortController.signal.aborted ||
                (streamAttempt && !this._canContinueStreamCompaction(streamAttempt))) {
""",
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js",
        preimage_sha256="dec5883a233163881bb22afbbcdaecb30141efe3d2bcff62348335dc98d6cf8f",
        old=b"""            if (willRetry) {
                const messages = this.agent.state.messages;
""",
        new=b"""            if (streamAttempt) {
                if (!this._canContinueStreamCompaction(streamAttempt)) return false;
                // The committed context retains the interrupted assistant. Its
                // private marker permits one explicit continuation from it;
                // no user prompt, tool result, or successful stop is fabricated.
                const last = this.agent.state.messages.at(-1);
                if (willRetry && last?.role === "assistant") {
                    if (last.stopReason !== "aborted" || last.provider !== streamAttempt.provider ||
                        last.model !== streamAttempt.model || last.api !== streamAttempt.api ||
                        last.timestamp !== streamAttempt.persistedMessage.timestamp) return false;
                    last[Symbol.for("qwen-r9700:stream-compaction-interruption:v1")] = true;
                }
                return willRetry || this.agent.hasQueuedMessages();
            }
            if (willRetry) {
                const messages = this.agent.state.messages;
""",
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js",
        preimage_sha256="dec5883a233163881bb22afbbcdaecb30141efe3d2bcff62348335dc98d6cf8f",
        old=b"""    setAutoCompactionEnabled(enabled) {
        this.settingsManager.setCompactionEnabled(enabled);
""",
        new=b"""    setAutoCompactionEnabled(enabled) {
        if (!enabled) this._cancelStreamCompaction();
        this.settingsManager.setCompactionEnabled(enabled);
""",
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-agent-core/dist/agent.js",
        preimage_sha256="d84351e451b9fef40fe2532c446aca90d26a4be9038b2d77d3d45dd6eab21d41",
        old=b"""    async continue() {
""",
        new=b"""    async continue(options = {}) {
""",
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-agent-core/dist/agent.js",
        preimage_sha256="d84351e451b9fef40fe2532c446aca90d26a4be9038b2d77d3d45dd6eab21d41",
        old=b"""        if (lastMessage.role === "assistant") {
            const queuedSteering = this.steeringQueue.drain();
""",
        new=b"""        const resumeInterruptedAfterCompaction = options.resumeInterruptedAfterCompaction === true &&
            lastMessage.role === "assistant" && lastMessage.stopReason === "aborted" &&
            lastMessage[Symbol.for("qwen-r9700:stream-compaction-interruption:v1")] === true &&
            this._state.model.provider === "qwen-r9700" && this._state.model.api === "openai-completions" &&
            this._state.model.id === "qwen3.8-27b-uncensored-mxfp4-public-snapshot-candidate" &&
            lastMessage.provider === this._state.model.provider && lastMessage.model === this._state.model.id &&
            lastMessage.api === this._state.model.api;
        if (resumeInterruptedAfterCompaction) {
            // Consume the capability before starting another run. Ordinary
            // continue() retains its assistant-tail rejection and queue policy.
            delete lastMessage[Symbol.for("qwen-r9700:stream-compaction-interruption:v1")];
            await this.runContinuation({ resumeInterruptedAfterCompaction: lastMessage });
            return;
        }
        if (lastMessage.role === "assistant") {
            const queuedSteering = this.steeringQueue.drain();
""",
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-agent-core/dist/agent.js",
        preimage_sha256="d84351e451b9fef40fe2532c446aca90d26a4be9038b2d77d3d45dd6eab21d41",
        old=b"""    async runContinuation() {
        await this.runWithLifecycle(async (signal) => {
            await runAgentLoopContinue(this.createContextSnapshot(), this.createLoopConfig(), (event) => this.processEvents(event), signal, this.streamFunction);
""",
        new=b"""    async runContinuation(options = {}) {
        await this.runWithLifecycle(async (signal) => {
            await runAgentLoopContinue(this.createContextSnapshot(), this.createLoopConfig(options), (event) => this.processEvents(event), signal, this.streamFunction);
""",
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-agent-core/dist/agent.js",
        preimage_sha256="d84351e451b9fef40fe2532c446aca90d26a4be9038b2d77d3d45dd6eab21d41",
        old=b"""            model: this._state.model,
            reasoning: this._state.thinkingLevel === "off" ? undefined : this._state.thinkingLevel,
""",
        new=b"""            model: this._state.model,
            resumeInterruptedAfterCompaction: options.resumeInterruptedAfterCompaction,
            reasoning: this._state.thinkingLevel === "off" ? undefined : this._state.thinkingLevel,
""",
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js",
        preimage_sha256="3726c6ce2328a18723f1d47db59c387fbad4115ddc413cddedc7d858cd314215",
        old=b"""export async function runAgentLoopContinue(context, config, emit, signal, streamFn) {
    if (context.messages.length === 0) {
        throw new Error("Cannot continue: no messages in context");
    }
    if (context.messages[context.messages.length - 1].role === "assistant") {
        throw new Error("Cannot continue from message role: assistant");
    }
""",
        new=b"""export async function runAgentLoopContinue(context, config, emit, signal, streamFn) {
    if (context.messages.length === 0) {
        throw new Error("Cannot continue: no messages in context");
    }
    const lastMessage = context.messages[context.messages.length - 1];
    const interrupted = config.resumeInterruptedAfterCompaction;
    const resumeInterruptedAfterCompaction = interrupted === lastMessage && lastMessage.role === "assistant" &&
        lastMessage.stopReason === "aborted" && config.model.provider === "qwen-r9700" &&
        config.model.api === "openai-completions" &&
        config.model.id === "qwen3.8-27b-uncensored-mxfp4-public-snapshot-candidate" &&
        lastMessage.provider === config.model.provider && lastMessage.model === config.model.id &&
        lastMessage.api === config.model.api;
    if (lastMessage.role === "assistant" && !resumeInterruptedAfterCompaction) {
        throw new Error("Cannot continue from message role: assistant");
    }
""",
    ),
)


def with_window_relative_stream_limit(patch: FilePatch) -> FilePatch:
    old = b"        const threshold = Math.min(240000, window - reserve);\n"
    if old not in patch.new:
        return patch
    # Maintain the existing 240K ceiling on 253,792-token and smaller lanes.
    # Larger contexts retain the same 13,792-token checkpoint reserve.
    new = b"        const threshold = Math.min(window - reserve, Math.max(240000, window - 13792));\n"
    previous = patch.new.replace(old, new)
    # Only walk ancestry on a leaf change or when a measured update could
    # actually interrupt this stream. Keep recording monotonic usage below the threshold.
    ancestry = b"getLatestCompactionEntry(this.sessionManager.getBranch())?.id !== stream.compactionId"
    current = previous.replace(
        b"sessionId: this.sessionManager.getSessionId(), promptTokens: undefined, outputTokens: -1,",
        b"sessionId: this.sessionManager.getSessionId(), leafId: this.sessionManager.getLeafId(),\n"
        b"                sameCompaction: true, promptTokens: undefined, outputTokens: -1,",
    ).replace(
        b"this.sessionManager.getSessionId() !== stream.sessionId ||\n            " + ancestry,
        b"this.sessionManager.getSessionId() !== stream.sessionId",
    ).replace(b"        const usage = message.usage;", b"""        const leafId = this.sessionManager.getLeafId();
        if (leafId !== stream.leafId) {
            stream.sameCompaction = getLatestCompactionEntry(this.sessionManager.getBranch())?.id === stream.compactionId;
            stream.leafId = leafId;
        }
        if (!stream.sameCompaction) return;
        const usage = message.usage;""").replace(
        b"if (tokens < threshold) return;", b"if (tokens < threshold || " + ancestry + b") return;",
    )
    return replace(patch, new=current, legacy=(*patch.legacy, previous, patch.new))


STREAM_COMPACTION_GATE_PATCHES = tuple(with_window_relative_stream_limit(patch) for patch in STREAM_COMPACTION_GATE_PATCHES)


TOOL_CYCLE_DISPATCH_PATCHES = tuple(
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js",
        preimage_sha256="dec5883a233163881bb22afbbcdaecb30141efe3d2bcff62348335dc98d6cf8f",
        old=old,
        new=new,
    )
    for old, new in (
        (b"    async prompt(text, options) {\n",
         b"    async prompt(text, options) {\n        const promptStartedAt = performance.now();\n"),
        (
            b'''            messages.push({
                role: "user",
                content: userContent,
                timestamp: Date.now(),
            });
''',
            b'''            const userMessage = { role: "user", content: userContent, timestamp: Date.now() };
            Object.defineProperty(userMessage, Symbol.for("qwen-r9700:prompt-start:v1"), { value: promptStartedAt });
            messages.push(userMessage);
''',
        ),
        (
            b"        // Emit to extensions first\n        await this._emitExtensionEvent(event);\n",
            b"""        let toolCycleDispatch;
        if (event.type === "tool_execution_end" && this.model?.provider === "qwen-r9700" &&
            Object.isExtensible(event.result)) {
            const key = Symbol.for("qwen-r9700:tool-cycle-dispatch:v1");
            if (!Object.hasOwn(event.result, key)) {
                toolCycleDispatch = { extensionMs: undefined, subscriberMs: undefined };
                Object.defineProperty(event.result, key, { value: toolCycleDispatch });
            }
        }
        // Emit to extensions first
        const extensionStartedAt = toolCycleDispatch ? performance.now() : undefined;
        await this._emitExtensionEvent(event);
        if (extensionStartedAt !== undefined) {
            toolCycleDispatch.extensionMs = performance.now() - extensionStartedAt;
        }
""",
        ),
        (
            b"""        if (!internalGuardRetry) {
            this._emit(event.type === "agent_end" ? { ...event, willRetry: this._willRetryAfterAgentEnd(event) } : event);
        }
""",
            b"""        if (!internalGuardRetry) {
            const subscriberStartedAt = toolCycleDispatch ? performance.now() : undefined;
            this._emit(event.type === "agent_end" ? { ...event, willRetry: this._willRetryAfterAgentEnd(event) } : event);
            if (subscriberStartedAt !== undefined) {
                toolCycleDispatch.subscriberMs = performance.now() - subscriberStartedAt;
            }
        }
""",
        ),
    )
)


TOOL_END = b"""    await emit({
        type: "tool_execution_end",
        toolCallId: finalized.toolCall.id,
        toolName: finalized.toolCall.name,
"""
AGENT_LOOP = "node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js"
AGENT_LOOP_PREIMAGE = "3726c6ce2328a18723f1d47db59c387fbad4115ddc413cddedc7d858cd314215"
TIMED_TOOL_END = (
    b"async function emitToolExecutionEnd(finalized, emit, startedAt) {\n"
    b"    finalized.elapsedMs = Math.round(performance.now() - startedAt);\n"
    + TOOL_END + b"        result: { ...finalized.result, qwenToolElapsedMs: finalized.elapsedMs },\n"
)


TOOL_CYCLE_PATCHES = (
    FilePatch(
        relative_path=AGENT_LOOP,
        preimage_sha256=AGENT_LOOP_PREIMAGE,
        old=b"async function emitToolExecutionEnd(finalized, emit) {\n" + TOOL_END + b"        result: finalized.result,\n",
        new=b"""async function emitToolExecutionEnd(finalized, emit, startedAt) {
    const totalMs = performance.now() - startedAt;
    finalized.elapsedMs = Math.round(totalMs);
    const result = { ...finalized.result, qwenToolElapsedMs: finalized.elapsedMs };
    const phases = finalized.toolCycle;
    Object.defineProperty(result, Symbol.for("qwen-r9700:tool-cycle-tool:v1"), {
        value: Object.freeze({ ...phases, totalMs, outcome: phases?.outcome ?? (finalized.isError ? "error" : "success") }),
    });
""" + TOOL_END + b"        result,\n",
        legacy=(TIMED_TOOL_END,),
    ),
)

TOOL_CYCLE_PATCHES += tuple(
    FilePatch(relative_path=AGENT_LOOP, preimage_sha256=AGENT_LOOP_PREIMAGE, old=old, new=new)
    for old, new in (
        (
            b'            await emit({ type: "turn_end", message, toolResults });\n',
            b"""            let gateTiming;
            if (message.provider === "qwen-r9700" && toolResults.length && Object.isExtensible(message)) {
                const key = Symbol.for("qwen-r9700:tool-cycle-turn:v1");
                if (!Object.hasOwn(message, key)) {
                    gateTiming = { elapsedMs: undefined };
                    Object.defineProperty(message, key, { value: gateTiming });
                }
            }
            await emit({ type: "turn_end", message, toolResults });
""",
        ),
        (
            b"            const nextTurnSnapshot = await config.prepareNextTurn?.(nextTurnContext);\n",
            b"""            const gateStartedAt = gateTiming ? performance.now() : undefined;
            const nextTurnSnapshot = await config.prepareNextTurn?.(nextTurnContext);
""",
        ),
        (
            b"""            if (await config.shouldStopAfterTurn?.({
                message,
                toolResults,
                context: currentContext,
                newMessages,
            })) {
""",
            b"""            const stopAfterTurn = await config.shouldStopAfterTurn?.({
                message,
                toolResults,
                context: currentContext,
                newMessages,
            });
            if (gateStartedAt !== undefined) {
                gateTiming.elapsedMs = performance.now() - gateStartedAt;
            }
            if (stopAfterTurn) {
""",
        ),
        (
            b"    // Apply context transform if configured (AgentMessage[]",
            (b"    const contextStartedAt = performance.now();\n"
            b"    // Apply context transform if configured (AgentMessage[]"),
        ),
        (
            b"    const llmMessages = await config.convertToLlm(messages);\n",
            (b"    const conversionStartedAt = performance.now();\n"
            b"    const llmMessages = await config.convertToLlm(messages);\n"
            b"    const conversionEndedAt = performance.now();\n"),
        ),
        (
            b"    const resolvedApiKey = (config.getApiKey ? await config.getApiKey(config.model.provider) : undefined) || config.apiKey;\n",
            (b"    const authStartedAt = performance.now();\n"
            b"    const resolvedApiKey = (config.getApiKey ? await config.getApiKey(config.model.provider) : undefined) || config.apiKey;\n"),
        ),
        (
            b"    const response = await streamFunction(config.model, llmContext, {\n",
            b"""    const contextReadyAt = performance.now();
    Object.defineProperty(llmContext, Symbol.for("qwen-r9700:tool-cycle-prepare:v1"), {
        value: Object.freeze({
            transformMs: conversionStartedAt - contextStartedAt,
            convertMs: conversionEndedAt - conversionStartedAt,
            authMs: contextReadyAt - authStartedAt,
            totalMs: contextReadyAt - contextStartedAt,
            startedAt: contextStartedAt,
            readyAt: contextReadyAt,
        }),
    });
    const response = await streamFunction(config.model, llmContext, {
""",
        ),
        (
            b'            result: createErrorToolResult(`Tool call "${toolCall.name}" was not executed:',
            (b'            toolCycle: { outcome: "truncated" },\n'
            b'            result: createErrorToolResult(`Tool call "${toolCall.name}" was not executed:'),
        ),
        *(
            (
                declaration + b"                toolCall,\n                result: preparation.result,\n",
                declaration + b"                toolCall,\n                toolCycle: preparation.toolCycle,\n"
                b"                result: preparation.result,\n",
            )
            for declaration in (b"            finalized = {\n", b"            const finalized = {\n")
        ),
        (
            b"""async function prepareToolCall(currentContext, assistantMessage, toolCall, config, signal) {
    const tool = currentContext.tools?.find((t) => t.name === toolCall.name);
    if (!tool) {
        return {
            kind: "immediate",
            result: createErrorToolResult(`Tool ${toolCall.name} not found`),
            isError: true,
        };
    }
    try {
        const preparedToolCall = prepareToolCallArguments(tool, toolCall);
        const validatedArgs = validateToolArguments(tool, preparedToolCall);
        if (config.beforeToolCall) {
            const beforeResult = await config.beforeToolCall({
                assistantMessage,
                toolCall,
                args: validatedArgs,
                context: currentContext,
            }, signal);
            if (signal?.aborted) {
                return {
                    kind: "immediate",
                    result: createErrorToolResult("Operation aborted"),
                    isError: true,
                };
            }
            if (beforeResult?.block) {
                const result = createErrorToolResult(beforeResult.reason || "Tool execution was blocked");
                if (beforeResult.terminate === true) {
                    result.terminate = true;
                }
                return {
                    kind: "immediate",
                    result,
                    isError: true,
                };
            }
        }
        if (signal?.aborted) {
            return {
                kind: "immediate",
                result: createErrorToolResult("Operation aborted"),
                isError: true,
            };
        }
        return {
            kind: "prepared",
            toolCall,
            tool,
            args: validatedArgs,
        };
    }
    catch (error) {
        return {
            kind: "immediate",
            result: createErrorToolResult(error instanceof Error ? error.message : String(error)),
            isError: true,
        };
    }
}
""",
            b"""async function prepareToolCall(currentContext, assistantMessage, toolCall, config, signal) {
    const startedAt = performance.now();
    const toolCycle = {};
    function finish(preparation, outcome) {
        const readyAt = performance.now();
        toolCycle.prepareMs = readyAt - startedAt;
        if (outcome) toolCycle.outcome = outcome;
        return { ...preparation, toolCycle, readyAt };
    }
    const tool = currentContext.tools?.find((t) => t.name === toolCall.name);
    if (!tool) {
        return finish({
            kind: "immediate",
            result: createErrorToolResult(`Tool ${toolCall.name} not found`),
            isError: true,
        }, "missing");
    }
    let failure = "invalid";
    try {
        const validatingAt = performance.now();
        let validatedArgs;
        try {
            const preparedToolCall = prepareToolCallArguments(tool, toolCall);
            validatedArgs = validateToolArguments(tool, preparedToolCall);
        }
        finally {
            toolCycle.validationMs = performance.now() - validatingAt;
        }
        failure = "error";
        if (config.beforeToolCall) {
            const beforeHookAt = performance.now();
            let beforeResult;
            try {
                beforeResult = await config.beforeToolCall({
                    assistantMessage,
                    toolCall,
                    args: validatedArgs,
                    context: currentContext,
                }, signal);
            }
            finally {
                toolCycle.beforeHookMs = performance.now() - beforeHookAt;
            }
            if (signal?.aborted) {
                return finish({
                    kind: "immediate",
                    result: createErrorToolResult("Operation aborted"),
                    isError: true,
                }, "aborted");
            }
            if (beforeResult?.block) {
                const result = createErrorToolResult(beforeResult.reason || "Tool execution was blocked");
                if (beforeResult.terminate === true) {
                    result.terminate = true;
                }
                return finish({
                    kind: "immediate",
                    result,
                    isError: true,
                }, "blocked");
            }
        }
        if (signal?.aborted) {
            return finish({
                kind: "immediate",
                result: createErrorToolResult("Operation aborted"),
                isError: true,
            }, "aborted");
        }
        return finish({
            kind: "prepared",
            toolCall,
            tool,
            args: validatedArgs,
        });
    }
    catch (error) {
        return finish({
            kind: "immediate",
            result: createErrorToolResult(error instanceof Error ? error.message : String(error)),
            isError: true,
        }, signal?.aborted ? "aborted" : failure);
    }
}
""",
        ),
        (
            b"""    let acceptingUpdates = true;
    try {
        const result = await prepared.tool.execute""",
            b"""    let acceptingUpdates = true;
    const executeStartedAt = performance.now();
    const phases = prepared.toolCycle;
    phases.dispatchWaitMs = executeStartedAt - prepared.readyAt;
    const drainUpdates = async () => {
        acceptingUpdates = false;
        const drainStartedAt = performance.now();
        phases.executeMs ??= drainStartedAt - executeStartedAt;
        try {
            await Promise.all(updateEvents);
        }
        finally {
            phases.updatesDrainMs ??= performance.now() - drainStartedAt;
        }
    };
    try {
        const result = await prepared.tool.execute""",
        ),
        (
            b"""        acceptingUpdates = false;
        await Promise.all(updateEvents);
        return { result, isError: false };
    }
    catch (error) {
        acceptingUpdates = false;
        await Promise.all(updateEvents);
""",
            b"""        await drainUpdates();
        return { result, isError: false };
    }
    catch (error) {
        await drainUpdates();
""",
        ),
        (
            b"""    if (config.afterToolCall) {
        try {
""",
            b"""    if (config.afterToolCall) {
        const resultHooksStartedAt = performance.now();
        try {
""",
        ),
        (
            b"""            isError = true;
        }
    }
    return {
        toolCall: prepared.toolCall,
""",
            b"""            isError = true;
        }
        finally {
            prepared.toolCycle.resultHooksMs = performance.now() - resultHooksStartedAt;
        }
    }
    prepared.toolCycle.outcome = signal?.aborted ? "aborted" : isError ? "error" : "success";
    return {
        toolCall: prepared.toolCall,
        toolCycle: prepared.toolCycle,
""",
        ),
    )
)


TOOL_PREFILL_PATCHES = (
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js",
        preimage_sha256="bb34e517ffed0abf8fb7782d220d6fe10d3d4dcf4d23aa42cb127c63efffa903",
        alternate_preimage_sha256=("af809d47818a3bf6a10173c167905e013ad7303261919a5a35a8466b801daf2e",),
        old=b"""    appendMessage(message) {
        const entry = {
            type: "message",
            id: generateId(this.byId),
            parentId: this.leafId,
            timestamp: new Date().toISOString(),
            message,
        };
""",
        new=b"""    appendMessage(message) {
        const observation = message.role === "assistant" && message.provider === "qwen-r9700"
            ? message[Symbol.for("qwen-r9700:tool-prefill:v1")] : undefined;
        const receipt = observation ? this.getToolPrefillReceipt(observation) : undefined;
        const entry = {
            type: "message",
            id: generateId(this.byId),
            parentId: this.leafId,
            timestamp: new Date().toISOString(),
            message,
            ...(receipt ? { qwenToolPrefill: receipt } : {}),
        };
""",
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js",
        preimage_sha256="bb34e517ffed0abf8fb7782d220d6fe10d3d4dcf4d23aa42cb127c63efffa903",
        alternate_preimage_sha256=("af809d47818a3bf6a10173c167905e013ad7303261919a5a35a8466b801daf2e",),
        old=b"    /** Append a thinking level change as child of current leaf, then advance leaf. Returns entry id. */\n",
        new=b"""    /** Resolve the complete most recent tool batch in this selected branch. */
    getToolPrefillReceipt(observation) {
        const ids = observation?.toolCallIds;
        const tokens = observation?.tokens;
        if (!Array.isArray(ids) || ids.length < 1 || ids.length > 128 ||
            !ids.every(id => typeof id === "string" && id.length > 0 && id.length <= 512) ||
            new Set(ids).size !== ids.length || !Number.isSafeInteger(tokens) || tokens < 0) {
            return undefined;
        }
        let entry = this.getLeafEntry();
        let remaining = 512;
        function previous(manager) {
            while (entry && remaining-- > 0) {
                const candidate = entry;
                entry = candidate.parentId ? manager.getEntry(candidate.parentId) : undefined;
                if (sessionEntryToContextMessages(candidate).length > 0) return candidate;
            }
            return undefined;
        }
        let toolResultEntryId;
        for (let index = ids.length - 1; index >= 0; index--) {
            const result = previous(this);
            if (result?.type !== "message" || result.message?.role !== "toolResult" ||
                result.message.toolCallId !== ids[index]) return undefined;
            toolResultEntryId ??= result.id;
        }
        const owner = previous(this);
        if (owner?.type !== "message" || owner.message?.role !== "assistant" ||
            !Array.isArray(owner.message.content)) return undefined;
        const calls = owner.message.content.filter(block => block?.type === "toolCall");
        if (calls.length !== ids.length || calls.some((call, index) => call.id !== ids[index])) return undefined;
        return { toolResultEntryId, tokens, batchSize: ids.length };
    }
    /** Append a thinking level change as child of current leaf, then advance leaf. Returns entry id. */
""",
    ),
)

TOOL_PREFILL_PATCHES += tuple(
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js",
        preimage_sha256="e4c84f7e3b884533db5a8a6e6b65f34767fb3ade30a2f4213202d99e7ff4d8b6",
        old=old,
        new=new,
    )
    for old, new in (
        (
            b"    pendingTools = new Map();\n",
            b"""    pendingTools = new Map();
    completedToolCards = new Map();
    toolResultCards = new WeakMap();
    observedToolPrefills = new WeakSet();
""",
        ),
        (
            b"""            case "agent_start":
                this.pendingTools.clear();
""",
            b"""            case "agent_start":
                this.pendingTools.clear();
                this.completedToolCards.clear();
""",
        ),
        (
            b"""            case "message_update":
                if (this.streamingComponent && event.message.role === "assistant") {
""",
            b"""            case "message_update":
                this.applyToolPrefill(event.assistantMessageEvent?.partial);
                if (this.streamingComponent && event.message.role === "assistant") {
""",
        ),
        (
            b"""            case "message_end":
                if (event.message.role === "user")
""",
            b"""            case "message_end":
                if (event.message.role === "toolResult") {
                    const card = this.completedToolCards.get(event.message.toolCallId);
                    this.completedToolCards.delete(event.message.toolCallId);
                    if (card) this.toolResultCards.set(event.message, card);
                }
                this.applyToolPrefill(event.message);
                if (event.message.role === "user")
""",
        ),
        (
            b"""                    component.updateResult({ ...event.result, isError: event.isError });
                    this.pendingTools.delete(event.toolCallId);
""",
            b"""                    component.updateResult({ ...event.result, isError: event.isError });
                    this.completedToolCards.set(event.toolCallId, component);
                    this.pendingTools.delete(event.toolCallId);
""",
        ),
        (
            b"""                this.pendingTools.clear();
                this.ui.requestRender();
                break;
            case "agent_settled":
""",
            b"""                this.pendingTools.clear();
                this.completedToolCards.clear();
                this.ui.requestRender();
                break;
            case "agent_settled":
""",
        ),
        (
            b"""    renderSessionItems(items, options = {}) {
        this.pendingTools.clear();
""",
            b"""    applyToolPrefill(message) {
        if (message?.role !== "assistant" || message.provider !== "qwen-r9700") return;
        const observation = message[Symbol.for("qwen-r9700:tool-prefill:v1")];
        if (!observation || typeof observation !== "object" || this.observedToolPrefills.has(observation)) return;
        this.observedToolPrefills.add(observation);
        const receipt = this.sessionManager.getToolPrefillReceipt(observation);
        if (!receipt) return;
        const target = this.sessionManager.getEntry(receipt.toolResultEntryId)?.message;
        const card = this.toolResultCards.get(target);
        card?.setPrefilledTokens?.(receipt.tokens, receipt.batchSize);
    }
    renderSessionItems(items, options = {}, prefillByResult) {
        this.pendingTools.clear();
        this.completedToolCards.clear();
        this.toolResultCards = new WeakMap();
        this.observedToolPrefills = new WeakSet();
""",
        ),
        (
            b"""                    component.updateResult(message);
                    renderedPendingTools.delete(message.toolCallId);
""",
            b"""                    component.updateResult(message);
                    this.toolResultCards.set(message, component);
                    const receipt = prefillByResult?.get(message);
                    if (receipt) component.setPrefilledTokens?.(receipt.tokens, receipt.batchSize);
                    renderedPendingTools.delete(message.toolCallId);
""",
        ),
        (
            b"""    renderSessionEntries(entries, options = {}) {
        const items = entries.flatMap((entry) => {
            if (entry.type === "custom") {
                return [entry];
            }
            return sessionEntryToContextMessages(entry);
        });
        this.renderSessionItems(items, options);
    }
""",
            b"""    renderSessionEntries(entries, options = {}) {
        const toolResults = new Map();
        const prefillByResult = new WeakMap();
        const items = entries.flatMap((entry) => {
            if (entry.type === "custom") return [entry];
            const messages = sessionEntryToContextMessages(entry);
            if (entry.type === "message" && entry.message.role === "toolResult" && messages[0]) {
                toolResults.set(entry.id, messages[0]);
            }
            const receipt = entry.qwenToolPrefill;
            if (entry.type === "message" && entry.message.role === "assistant" &&
                entry.message.provider === "qwen-r9700" && receipt &&
                Number.isSafeInteger(receipt.tokens) && receipt.tokens >= 0 &&
                Number.isSafeInteger(receipt.batchSize) && receipt.batchSize > 0 && receipt.batchSize <= 128) {
                const target = toolResults.get(receipt.toolResultEntryId);
                if (target && !prefillByResult.has(target)) prefillByResult.set(target, receipt);
            }
            return messages;
        });
        this.renderSessionItems(items, options, prefillByResult);
    }
""",
        ),
    )
)


# Keep the previous aggregate-only patch byte-for-byte as an accepted upgrade
# input. Each replacement still authenticates against the full stock SDK file.
def add_tool_prefill_breakdown(patch: FilePatch) -> FilePatch:
    if b"    getToolPrefillReceipt(observation) {" in patch.new:
        changes = (
            (b"getToolPrefillReceipt(observation) {", b"getToolPrefillReceipt(observation, parentId = this.leafId) {"),
            (b"let entry = this.getLeafEntry();", b"let entry = parentId ? this.getEntry(parentId) : undefined;"),
            (b"let toolResultEntryId;", b"const results = new Array(ids.length);"),
            (b"toolResultEntryId ??= result.id;", b"results[index] = result.id;"),
            (b"        return { toolResultEntryId, tokens, batchSize: ids.length };",
             b"""        const receipt = { toolResultEntryId: results.at(-1), tokens, batchSize: ids.length };
        const { toolTokens, sharedTokens } = observation;
        if (!Array.isArray(toolTokens) || toolTokens.length !== ids.length ||
            !Number.isSafeInteger(sharedTokens) || sharedTokens < 0 || sharedTokens > tokens) return receipt;
        let left = tokens - sharedTokens;
        const rows = [];
        for (let index = 0; index < ids.length; index++) {
            const row = toolTokens[index];
            if (row?.toolCallId !== ids[index] || !Number.isSafeInteger(row.tokens) ||
                row.tokens < 0 || row.tokens > left) return receipt;
            left -= row.tokens;
            rows.push({ toolCallId: ids[index], toolResultEntryId: results[index], tokens: row.tokens });
        }
        return left === 0 ? { ...receipt, toolTokens: rows, sharedTokens } : receipt;
    }
    static toolPrefillCards(receipt) {
        if (!receipt.toolTokens) return [receipt];
        return receipt.toolTokens.map((row, index) => ({
            toolResultEntryId: row.toolResultEntryId, tokens: row.tokens, batchSize: 1,
            ...(index === receipt.toolTokens.length - 1 ? { sharedTokens: receipt.sharedTokens } : {}),
        }));"""),
        )
    elif b"    applyToolPrefill(message) {" in patch.new:
        changes = (
            (b"""        const target = this.sessionManager.getEntry(receipt.toolResultEntryId)?.message;
        const card = this.toolResultCards.get(target);
        card?.setPrefilledTokens?.(receipt.tokens, receipt.batchSize);""",
             b"""        for (const row of SessionManager.toolPrefillCards(receipt)) {
            const target = this.sessionManager.getEntry(row.toolResultEntryId)?.message;
            this.toolResultCards.get(target)?.setPrefilledTokens?.(row.tokens, row.batchSize, row.sharedTokens);
        }"""),
        )
    elif b"if (receipt) component.setPrefilledTokens?." in patch.new:
        changes = (
            (b"component.setPrefilledTokens?.(receipt.tokens, receipt.batchSize);",
             b"component.setPrefilledTokens?.(receipt.tokens, receipt.batchSize, receipt.sharedTokens);"),
        )
    elif b"const prefillByResult = new WeakMap();" in patch.new:
        changes = (
            (b"""                const target = toolResults.get(receipt.toolResultEntryId);
                if (target && !prefillByResult.has(target)) prefillByResult.set(target, receipt);""",
             b"""                let verified = receipt;
                if (receipt.toolTokens !== undefined || receipt.sharedTokens !== undefined) {
                    // Bind persisted counts to the original consecutive tool batch on this branch.
                    // Never follow arbitrary result entry IDs supplied by session data.
                    if (!Array.isArray(receipt.toolTokens) || receipt.toolTokens.length !== receipt.batchSize) return messages;
                    verified = this.sessionManager.getToolPrefillReceipt({
                        ...receipt, toolCallIds: receipt.toolTokens.map(row => row?.toolCallId),
                    }, entry.parentId);
                    if (!verified?.toolTokens || verified.toolResultEntryId !== receipt.toolResultEntryId ||
                        verified.toolTokens.some((row, index) =>
                            row.toolResultEntryId !== receipt.toolTokens[index].toolResultEntryId)) return messages;
                }
                for (const row of SessionManager.toolPrefillCards(verified)) {
                    const target = toolResults.get(row.toolResultEntryId);
                    if (target && !prefillByResult.has(target)) prefillByResult.set(target, row);
                }"""),
        )
    else:
        return patch
    new = patch.new
    for old, replacement in changes:
        if new.count(old) != 1:
            raise ValueError("ambiguous per-tool prefill patch")
        new = new.replace(old, replacement)
    return replace(patch, new=new, legacy=(*patch.legacy, patch.new))


INTERACTIVE_STREAM_RENDER = b"""                    this.streamingMessage = event.message;
                    const update = event.message.provider === "qwen-r9700" ? event.assistantMessageEvent : undefined;
                    if (update?.type === "usage_update") {
                        this.ui.requestRender(); // Refresh the footer without rebuilding message or tool components.
                        break;
                    }
                    if (update?.type !== "toolcall_delta" && update?.type !== "toolcall_end") {
                        this.streamingComponent.updateContent(this.streamingMessage, true);
                    }
                    const index = update?.contentIndex;
                    const changed = Number.isSafeInteger(index) && index >= 0 && index < this.streamingMessage.content.length
                        ? [this.streamingMessage.content[index]] : this.streamingMessage.content;
                    for (const content of changed) {
                        if (content.type === "toolCall") {
"""
INTERACTIVE_STREAM_RENDER_WITH_COUNTS = INTERACTIVE_STREAM_RENDER.replace(
    b"                        this.ui.requestRender(); // Refresh the footer without rebuilding message or tool components.\n",
    b"""                        if (update[Symbol.for("qwen-r9700:generated-block-tokens:v1")]) {
                            this.streamingComponent.updateContent(this.streamingMessage, true);
                        }
                        this.ui.requestRender();
""",
)
STREAM_USAGE_PATCHES = (
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js",
        preimage_sha256="e4c84f7e3b884533db5a8a6e6b65f34767fb3ade30a2f4213202d99e7ff4d8b6",
        old=b"""                    this.streamingMessage = event.message;
                    this.streamingComponent.updateContent(this.streamingMessage, true);
                    for (const content of this.streamingMessage.content) {
                        if (content.type === "toolCall") {
""",
        new=INTERACTIVE_STREAM_RENDER_WITH_COUNTS.replace(
            b"                    if (update?.type === \"usage_update\") {\n",
            b"""                    if (update?.type === "usage_update") {
                        for (const preview of update[Symbol.for("qwen-r9700:tool-argument-previews:v1")] ?? []) {
                            const tool = this.pendingTools.get(preview.id);
                            if (tool?.toolName === preview.name) tool.setArgumentPreview(preview.text);
                        }
""",
        ),
        legacy=(INTERACTIVE_STREAM_RENDER, INTERACTIVE_STREAM_RENDER_WITH_COUNTS),
    ),
)


def render_query_prefill(patch: FilePatch) -> FilePatch:
    updated = patch.new
    for old, new in (
        (b"    addCustomEntryToChat(entry, replaying = false) {\n",
         b'''    applyQueryPrefill(data) {
        if (data?.version !== 1 || !Array.isArray(data.queries) || data.queries.length > 128) return;
        for (const row of data.queries) {
            if (typeof row?.entryId !== "string" || !Number.isSafeInteger(row.tokens) || row.tokens < 0) continue;
            const target = this.sessionManager.getEntry(row.entryId);
            if (target?.type === "message" && target.message.role === "user") {
                this.userQueryCards?.get(target.message)?.setQueryTokens(row.tokens);
            }
        }
    }
    addCustomEntryToChat(entry, replaying = false) {
        if (entry.customType === "qwen-query-prefill-v1") {
            if (!replaying) this.applyQueryPrefill(entry.data);
            return;
        }
'''),
        (b"                        component.userMessageSource = message;\n",
         b'''                        component.userMessageSource = message;
                        // An expanded skill and its user text share one query.
                        (this.userQueryCards ??= new WeakMap()).set(message, component);
'''),
        (b"        this.toolResultCards = new WeakMap();\n",
         b'''        this.toolResultCards = new WeakMap();
        this.userQueryCards = new WeakMap();
'''),
        (b"        for (const entry of this.sessionManager.getBranch?.() ?? entries) {\n",
         b'''        for (const entry of this.sessionManager.getBranch?.() ?? entries) {
            if (entry.type === "custom" && entry.customType === "qwen-query-prefill-v1") this.applyQueryPrefill(entry.data);
'''),
    ):
        updated = updated.replace(old, new)
    if updated == patch.new:
        return patch
    return replace(patch, new=updated, legacy=(patch.new, *patch.legacy))


QUERY_PREFILL_PROVENANCE_PATCHES = (
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/runner.js",
        preimage_sha256="b39d59b8f86693b9aca15f13e14f367fce9a0ad8ed7ce9ad17950906f226951d",
        old=b'''        let currentMessages = structuredClone(messages);
        for (const ext of this.extensions) {
''',
        new=b'''        let currentMessages = structuredClone(messages);
        // The structured clone omits symbols. Preserve the private receipts
        // needed by the provider after context handlers have run.
        const querySource = Symbol.for("qwen-r9700:query-source:v1");
        const toolBatchStart = Symbol.for("qwen-r9700:tool-batch-start:v1");
        for (let index = 0; index < messages.length; index++) {
            const message = messages[index];
            if (message?.role === "user" && typeof message[querySource] === "symbol") {
                Object.defineProperty(currentMessages[index], querySource, { value: message[querySource], enumerable: true });
            } else if (message?.role === "assistant" && message.provider === "qwen-r9700" && message[toolBatchStart]) {
                // The provider froze both the receipt and its tool-call IDs.
                currentMessages[index][toolBatchStart] = message[toolBatchStart];
            }
        }
        for (const ext of this.extensions) {
''',
        legacy=(b'''        let currentMessages = structuredClone(messages);
        // Preserve opaque Qwen user provenance across context isolation.
        // The marker survives object spreads and stays out of JSON.
        const querySource = Symbol.for("qwen-r9700:query-source:v1");
        for (let index = 0; index < messages.length; index++) {
            const message = messages[index];
            if (message?.role === "user" && typeof message[querySource] === "symbol") {
                Object.defineProperty(currentMessages[index], querySource, { value: message[querySource], enumerable: true });
            }
        }
        for (const ext of this.extensions) {
''',),
    ),
)


def exclude_message_prefill_from_total(patch: FilePatch) -> FilePatch:
    updated = patch.new.replace(
        b'''            const prefilled = !metrics.prefillEstimated && validResponseTokenCount(metrics.prefilledTokens)
                ? metrics.prefilledTokens : undefined;
''',
        b'''            let prefilled = !metrics.prefillEstimated && validResponseTokenCount(metrics.prefilledTokens)
                ? metrics.prefilledTokens : undefined;
            // Briefly, saved totals included prompt prefill in the aggregate.
            const messagePrefill = metrics.messagePrefilledTokens;
            if (messagePrefill !== undefined) {
                prefilled = validResponseTokenCount(messagePrefill) && prefilled > messagePrefill
                    ? prefilled - messagePrefill : undefined;
            }
''',
    )
    if updated == patch.new:
        return patch
    return replace(patch, new=updated, legacy=(patch.new, *patch.legacy))


def render_prefill_elapsed(patch: FilePatch) -> FilePatch:
    updated = patch.new
    for old, new in (
        (b"        const { toolTokens, sharedTokens } = observation;\n",
         b'''        const { toolTokens, sharedTokens, prefillMs, prefillScope } = observation;
        if (Number.isFinite(prefillMs) && prefillMs >= 0) {
            receipt.prefillMs = prefillMs;
            if (prefillScope === "prompt" || prefillScope === "batch") receipt.prefillScope = prefillScope;
        }
'''),
        (b"            ...(index === receipt.toolTokens.length - 1 ? { sharedTokens: receipt.sharedTokens } : {}),\n",
         b'''            ...(index === receipt.toolTokens.length - 1 ? { sharedTokens: receipt.sharedTokens } : {}),
            ...(receipt.prefillMs === undefined ? {} : { prefillMs: receipt.prefillMs }),
            ...(receipt.prefillScope === undefined ? {} : { prefillScope: receipt.prefillScope }),
'''),
        (b"setPrefilledTokens?.(row.tokens, row.batchSize, row.sharedTokens);",
         b"setPrefilledTokens?.(row.tokens, row.batchSize, row.sharedTokens, row.prefillMs, row.prefillScope);"),
        (b"setPrefilledTokens?.(receipt.tokens, receipt.batchSize, receipt.sharedTokens);",
         b"setPrefilledTokens?.(receipt.tokens, receipt.batchSize, receipt.sharedTokens, receipt.prefillMs, receipt.prefillScope);"),
        (b"setQueryTokens(row.tokens);", b"setQueryTokens(row.tokens, row.prefillMs, row.prefillScope);"),
    ):
        updated = updated.replace(old, new)
    if updated == patch.new:
        return patch
    return replace(patch, new=updated, legacy=(patch.new, *patch.legacy))


def render_query_overhead(patch: FilePatch) -> FilePatch:
    updated = patch.new.replace(b"setQueryTokens(row.tokens, row.prefillMs, row.prefillScope);", b"setQueryPrefill(row);")
    return replace(patch, new=updated, legacy=(patch.new, *patch.legacy)) if updated != patch.new else patch


def render_tool_batch_prefill(patch: FilePatch) -> FilePatch:
    updated = patch.new
    for old, new in (
        (b'''    static toolPrefillCards(receipt) {
        if (!receipt.toolTokens) return [receipt];
        return receipt.toolTokens.map((row, index) => ({
            toolResultEntryId: row.toolResultEntryId, tokens: row.tokens, batchSize: 1,
            ...(index === receipt.toolTokens.length - 1 ? { sharedTokens: receipt.sharedTokens } : {}),
            ...(receipt.prefillMs === undefined ? {} : { prefillMs: receipt.prefillMs }),
            ...(receipt.prefillScope === undefined ? {} : { prefillScope: receipt.prefillScope }),
        }));''',
         b'''    static toolPrefillCards(receipt) {
        const { toolResultEntryId, tokens, batchSize, toolTokens, sharedTokens, prefillMs, prefillScope } = receipt;
        const rows = toolTokens ? toolTokens.map((row, index) => ({
            toolResultEntryId: row.toolResultEntryId, tokens: row.tokens, batchSize: 1,
            ...(index === toolTokens.length - 1 ? { sharedTokens } : {}),
        })) : [{ toolResultEntryId, tokens, batchSize }];
        if (batchSize === 1) {
            if (prefillMs !== undefined) rows[0].prefillMs = prefillMs;
            if (prefillScope !== undefined) rows[0].prefillScope = prefillScope;
        } else if (Number.isFinite(prefillMs) && prefillMs >= 0 && tokens > 0) {
            rows.at(-1).batchPrefill = { elapsedMs: prefillMs, toolTokens: tokens };
        }
        return rows;'''),
        (b"            this.toolResultCards.get(target)?.setPrefilledTokens?.(row.tokens, row.batchSize, row.sharedTokens, row.prefillMs, row.prefillScope);",
         b'''            const card = this.toolResultCards.get(target);
            card?.setPrefilledTokens?.(row.tokens, row.batchSize, row.sharedTokens, row.prefillMs, row.prefillScope);
            if (row.batchPrefill) card?.setBatchPrefill?.(row.batchPrefill);'''),
        (b"                    if (receipt) component.setPrefilledTokens?.(receipt.tokens, receipt.batchSize, receipt.sharedTokens, receipt.prefillMs, receipt.prefillScope);",
         b'''                    if (receipt) {
                        component.setPrefilledTokens?.(receipt.tokens, receipt.batchSize, receipt.sharedTokens, receipt.prefillMs, receipt.prefillScope);
                        if (receipt.batchPrefill) component.setBatchPrefill?.(receipt.batchPrefill);
                    }'''),
    ):
        updated = updated.replace(old, new)
    # Recognize the released variant that stored and reconstructed full-prompt counts.
    legacy = updated
    for old, new in (
        (b"        const { toolTokens, sharedTokens, prefillMs, prefillScope } = observation;\n",
         b'''        const { toolTokens, sharedTokens, prefillMs, prefillScope, promptTokens } = observation;
        if (ids.length > 1 && Number.isSafeInteger(promptTokens) && promptTokens >= tokens) {
            receipt.promptTokens = promptTokens;
        }
'''),
        (b"    static toolPrefillCards(receipt) {", b"    static toolPrefillCards(receipt, replayedAssistant) {"),
        (b"            rows.at(-1).batchPrefill = { elapsedMs: prefillMs, toolTokens: tokens };",
         b'''            let { promptTokens } = receipt;
            // Older sessions kept the attribution scope and the final normalized usage.
            if (replayedAssistant && promptTokens === undefined) {
                if (prefillScope === "batch") {
                    promptTokens = tokens;
                } else if (prefillScope === "prompt") {
                    const { input, cacheWrite, cacheRead, output, totalTokens } = replayedAssistant.usage ?? {};
                    if ([input, cacheWrite, cacheRead, output, totalTokens].every(count => Number.isSafeInteger(count) && count >= 0) &&
                        cacheRead > 0 && totalTokens === input + cacheWrite + cacheRead + output && input + cacheWrite > tokens) {
                        promptTokens = input + cacheWrite;
                    }
                }
            }
            rows.at(-1).batchPrefill = {
                elapsedMs: prefillMs,
                toolTokens: tokens,
                ...(Number.isSafeInteger(promptTokens) && promptTokens >= tokens ? { promptTokens } : {}),
            };'''),
        (b"                for (const row of SessionManager.toolPrefillCards(verified)) {",
         b"                for (const row of SessionManager.toolPrefillCards(verified, entry.message)) {"),
    ):
        legacy = legacy.replace(old, new)
    previous = tuple(variant for variant in (legacy, patch.new) if variant != updated)
    if not previous:
        return patch
    return replace(patch, new=updated, legacy=(*previous, *patch.legacy))


def label_tool_batch_prefill(patch: FilePatch) -> FilePatch:
    updated = patch.new.replace(
        b"toolResultEntryId: row.toolResultEntryId, tokens: row.tokens, batchSize: 1,\n",
        b"toolResultEntryId: row.toolResultEntryId, tokens: row.tokens, batchSize: 1,\n"
        b"            ...(batchSize > 1 ? { batchMember: true } : {}),\n",
    ).replace(
        b"(row.tokens, row.batchSize, row.sharedTokens, row.prefillMs, row.prefillScope);",
        b"(row.tokens, row.batchSize, row.sharedTokens, row.prefillMs, row.prefillScope, row.batchMember);",
    ).replace(
        b"(receipt.tokens, receipt.batchSize, receipt.sharedTokens, receipt.prefillMs, receipt.prefillScope);",
        b"(receipt.tokens, receipt.batchSize, receipt.sharedTokens, receipt.prefillMs, receipt.prefillScope, receipt.batchMember);",
    )
    if updated == patch.new:
        return patch
    return replace(patch, new=updated, legacy=(patch.new, *patch.legacy))


def persist_tool_batch_elapsed(patch: FilePatch) -> FilePatch:
    updated = patch.new.replace(
        b"        return left === 0 ? { ...receipt, toolTokens: rows, sharedTokens } : receipt;",
        b'''        if (left !== 0) return receipt;
        const { batchElapsedMs } = observation;
        if (ids.length > 1 && Number.isFinite(batchElapsedMs) && batchElapsedMs >= 0 && batchElapsedMs <= 86_400_000) {
            receipt.batchElapsedMs = batchElapsedMs;
        }
        return { ...receipt, toolTokens: rows, sharedTokens };''',
    ).replace(
        b"            rows.at(-1).batchPrefill = { elapsedMs: prefillMs, toolTokens: tokens };",
        b'''            const { batchElapsedMs } = receipt;
            rows.at(-1).batchPrefill = {
                elapsedMs: prefillMs,
                toolTokens: tokens,
                ...(toolTokens && batchElapsedMs !== undefined ? { batchElapsedMs } : {}),
            };''',
    )
    if updated == patch.new:
        return patch
    return replace(patch, new=updated, legacy=(patch.new, *patch.legacy))


def render_tool_batch_breakdown(patch: FilePatch) -> FilePatch:
    updated = patch.new.replace(
        b"        return { ...receipt, toolTokens: rows, sharedTokens };",
        b'''        if (ids.length > 1) {
            const lastResult = this.getEntry(results.at(-1))?.message;
            const { toolWritingMs, toolWritingEstimated } = owner.message.qwenResponseMetrics ?? {};
            const validMs = (ms) => Number.isFinite(ms) && ms >= 0 && ms <= 86_400_000;
            if (validMs(lastResult?.qwenToolBatchExecutionMs)) receipt.toolsMs = lastResult.qwenToolBatchExecutionMs;
            if (validMs(toolWritingMs)) {
                receipt.writingMs = toolWritingMs;
                if (toolWritingEstimated === true) receipt.writingEstimated = true;
            }
        }
        return { ...receipt, toolTokens: rows, sharedTokens };''',
    ).replace(
        b"            const { batchElapsedMs } = receipt;\n",
        b"            const { batchElapsedMs, toolsMs, writingMs, writingEstimated } = receipt;\n",
    ).replace(
        b"                ...(toolTokens && batchElapsedMs !== undefined ? { batchElapsedMs } : {}),\n",
        b'''                ...(toolTokens && batchElapsedMs !== undefined ? { batchElapsedMs } : {}),
                ...(toolTokens && toolsMs !== undefined ? { toolsMs } : {}),
                ...(toolTokens && writingMs !== undefined ? { writingMs, ...(writingEstimated ? { writingEstimated } : {}) } : {}),
''',
    )
    if updated == patch.new:
        return patch
    return replace(patch, new=updated, legacy=(patch.new, *patch.legacy))


def render_completed_tool_batch(patch: FilePatch) -> FilePatch:
    updated = patch.new
    for old, new in (
        (b'''    /** Resolve the complete most recent tool batch in this selected branch. */
    getToolPrefillReceipt''',
         b'''    /** Resolve timings when the last tool result has finished, before continuation prefill. */
    getToolBatchTiming(message, parentId = this.leafId) {
        const toolsMs = message.qwenToolBatchExecutionMs;
        if (!Number.isFinite(toolsMs) || toolsMs < 0 || toolsMs > 86_400_000) return;
        const batch = this.getToolResultBatch(parentId, message);
        if (batch?.results.length > 1) return SessionManager.toolBatchTimings(batch.owner.message, message);
    }
    getToolResultBatch(parentId, lastResult) {
        let entry = parentId ? this.getEntry(parentId) : undefined;
        const results = lastResult ? [{ message: lastResult }] : [];
        for (let remaining = 512; entry && remaining > 0; remaining--) {
            const candidate = entry;
            entry = candidate.parentId ? this.getEntry(candidate.parentId) : undefined;
            if (!sessionEntryToContextMessages(candidate).length) continue;
            if (candidate.type !== "message") return;
            if (candidate.message.role === "toolResult") {
                if (results.length === 128) return;
                results.push(candidate);
                continue;
            }
            if (candidate.message.role !== "assistant" || !Array.isArray(candidate.message.content)) return;
            const calls = candidate.message.content.filter(block => block?.type === "toolCall");
            results.reverse();
            if (calls.length !== results.length || calls.some((call, index) => call.id !== results[index].message.toolCallId)) return;
            return { owner: candidate, results };
        }
    }
    static toolBatchTimings(owner, result) {
        const { qwenToolBatchExecutionMs: toolsMs } = result;
        const { toolWritingMs: writingMs, toolWritingEstimated: writingEstimated } = owner.qwenResponseMetrics ?? {};
        const validMs = (ms) => Number.isFinite(ms) && ms >= 0 && ms <= 86_400_000;
        return {
            ...(validMs(toolsMs) ? { toolsMs } : {}),
            ...(validMs(writingMs) ? { writingMs, ...(writingEstimated === true ? { writingEstimated: true } : {}) } : {}),
        };
    }
    /** Resolve prefill receipts against the complete preceding tool batch in this branch. */
    getToolPrefillReceipt'''),
        (b'''        let entry = parentId ? this.getEntry(parentId) : undefined;
        let remaining = 512;
        function previous(manager) {
            while (entry && remaining-- > 0) {
                const candidate = entry;
                entry = candidate.parentId ? manager.getEntry(candidate.parentId) : undefined;
                if (sessionEntryToContextMessages(candidate).length > 0) return candidate;
            }
            return undefined;
        }
        const results = new Array(ids.length);
        for (let index = ids.length - 1; index >= 0; index--) {
            const result = previous(this);
            if (result?.type !== "message" || result.message?.role !== "toolResult" ||
                result.message.toolCallId !== ids[index]) return undefined;
            results[index] = result.id;
        }
        const owner = previous(this);
        if (owner?.type !== "message" || owner.message?.role !== "assistant" ||
            !Array.isArray(owner.message.content)) return undefined;
        const calls = owner.message.content.filter(block => block?.type === "toolCall");
        if (calls.length !== ids.length || calls.some((call, index) => call.id !== ids[index])) return undefined;
        const receipt = { toolResultEntryId: results.at(-1), tokens, batchSize: ids.length };''',
         b'''        const batch = this.getToolResultBatch(parentId);
        if (batch?.results.length !== ids.length || batch.results.some((result, index) => result.message.toolCallId !== ids[index])) return;
        const results = batch.results.map(result => result.id);
        const receipt = { toolResultEntryId: results.at(-1), tokens, batchSize: ids.length };'''),
        (b'''        if (ids.length > 1) {
            const lastResult = this.getEntry(results.at(-1))?.message;
            const { toolWritingMs, toolWritingEstimated } = owner.message.qwenResponseMetrics ?? {};
            const validMs = (ms) => Number.isFinite(ms) && ms >= 0 && ms <= 86_400_000;
            if (validMs(lastResult?.qwenToolBatchExecutionMs)) receipt.toolsMs = lastResult.qwenToolBatchExecutionMs;
            if (validMs(toolWritingMs)) {
                receipt.writingMs = toolWritingMs;
                if (toolWritingEstimated === true) receipt.writingEstimated = true;
            }
        }''',
         b'''        if (ids.length > 1) {
            Object.assign(receipt, SessionManager.toolBatchTimings(batch.owner.message, batch.results.at(-1).message));
        }'''),
        (b'''                    if (card) this.toolResultCards.set(event.message, card);''',
         b'''                    if (card) {
                        this.toolResultCards.set(event.message, card);
                        const timing = this.sessionManager.getToolBatchTiming?.(event.message);
                        if (timing) card.setBatchTiming(timing);
                    }'''),
        (b'''    renderSessionItems(items, options = {}, prefillByResult) {''',
         b'''    renderSessionItems(items, options = {}, prefillByResult, batchTimingByResult) {'''),
        (b'''                    const receipt = prefillByResult?.get(message);''',
         b'''                    const timing = batchTimingByResult?.get(message);
                    if (timing) component.setBatchTiming(timing);
                    const receipt = prefillByResult?.get(message);'''),
        (b'''        const prefillByResult = new WeakMap();''',
         b'''        const prefillByResult = new WeakMap();
        const batchTimingByResult = new WeakMap();'''),
        (b'''                toolResults.set(entry.id, messages[0]);''',
         b'''                toolResults.set(entry.id, messages[0]);
                const timing = this.sessionManager.getToolBatchTiming?.(entry.message, entry.parentId);
                if (timing) batchTimingByResult.set(messages[0], timing);'''),
        (b'''        this.renderSessionItems(items, options, prefillByResult);''',
         b'''        this.renderSessionItems(items, options, prefillByResult, batchTimingByResult);'''),
    ):
        updated = updated.replace(old, new)
    if updated == patch.new:
        return patch
    return replace(patch, new=updated, legacy=(patch.new, *patch.legacy))


# The custom-entry handler also accepts context deletion and query prefill receipts.
for transform in (render_deleted_context_entries, render_query_prefill, render_prefill_elapsed):
    COMPACTION_TIMING_RECEIPT_PATCHES = tuple(transform(patch) for patch in COMPACTION_TIMING_RECEIPT_PATCHES)

# Interactive replay restores selection styling before applying prefill receipts.
for transform in (
    add_tool_prefill_breakdown, style_context_selections, render_query_prefill, render_prefill_elapsed,
    render_tool_batch_prefill, label_tool_batch_prefill, persist_tool_batch_elapsed, render_tool_batch_breakdown,
):
    TOOL_PREFILL_PATCHES = tuple(transform(patch) for patch in TOOL_PREFILL_PATCHES)

QUERY_CARD_SOURCE_PATCHES = tuple(render_query_prefill(patch) for patch in USER_CARD_SOURCE_PATCHES)

# Older turn totals lack phase timings, and Escape receipts omitted tool prefill.
# Recover measurements on the selected branch without changing session data.
REPLAY_TURN_TOTALS = b'''    collectReplayedTurnTotals(branch) {
        const totals = new WeakMap();
        let start;
        for (const [index, entry] of branch.entries()) {
            const message = entry.type === "message" ? entry.message : undefined;
            if (message?.role === "user") start = index;
            const standalone = entry.type === "custom" && entry.customType === "qwen-turn-stopped";
            const total = standalone ? entry.data : message?.qwenResponseMetrics?.total;
            const stopped = total?.stopped === true && (standalone || message?.stopReason === "aborted");
            const completed = !total?.stopped && message?.stopReason === "stop";
            if (start !== undefined && total && (stopped || completed) &&
                !["generationMs", "prefillMs", "toolMs"].some(key => Object.hasOwn(total, key)) &&
                !(stopped && Object.hasOwn(total, "prefilledTokens"))) {
                const recovered = this.recoverTurnPhases(branch.slice(start, index + 1), total);
                if (recovered) totals.set(standalone ? entry : message, recovered);
            }
            if (total || standalone || entry.type === "compaction" || entry.type === "branch_summary" ||
                (message?.role === "assistant" && message.stopReason === "stop")) start = undefined;
        }
        return totals;
    }
    recoverTurnPhases(entries, total) {
        let prefilledTokens, prefillMs, generationMs = 0, toolMs = 0;
        let requests = 0, batches = 0, calls = [], results = [];
        const validMs = ms => Number.isFinite(ms) && ms >= 0 && ms <= total.elapsedMs;
        // Every result must match its call on this branch. Parallel tool timers
        // omit their start offsets, so their wall time cannot be reconstructed.
        const finishTools = () => {
            if (!calls.length && !results.length) return;
            batches++;
            const ms = results[0]?.message.qwenToolElapsedMs;
            if (calls.length === 1 && results.length === 1 && calls[0] === results[0].message.toolCallId &&
                validMs(ms)) toolMs += ms;
            else toolMs = NaN;
        };
        for (const entry of entries) {
            if (entry.type === "custom" && entry.customType === "qwen-query-prefill-v1" && requests === 0 &&
                prefillMs === undefined && entry.data?.version === 1 && Array.isArray(entry.data.queries)) {
                const query = entry.data.queries.find(row => row?.entryId === entries[0].id &&
                    Number.isSafeInteger(row.tokens) && row.tokens >= 0);
                if (query) prefillMs = validMs(query.prefillMs) ? query.prefillMs : NaN;
            }
            if (entry.type !== "message") continue;
            const message = entry.message;
            if (message.role === "toolResult") results.push(entry);
            if (message.role !== "assistant") continue;
            if (requests++) {
                const receipt = entry.qwenToolPrefill;
                const verified = receipt && this.sessionManager.getToolPrefillReceipt({
                    ...receipt, toolCallIds: calls,
                }, entry.parentId);
                const bound = verified && calls.length === results.length && verified.batchSize === receipt.batchSize &&
                    verified.toolResultEntryId === receipt.toolResultEntryId &&
                    verified.toolResultEntryId === results.at(-1)?.id &&
                    (receipt.toolTokens === undefined && receipt.sharedTokens === undefined ||
                        verified.toolTokens?.every((row, i) => row.toolResultEntryId === receipt.toolTokens[i]?.toolResultEntryId));
                prefilledTokens = bound ? (prefilledTokens ?? 0) + verified.tokens : NaN;
                prefillMs = bound && validMs(verified.prefillMs) ? prefillMs + verified.prefillMs : NaN;
            }
            finishTools();
            results = [];
            if (!Array.isArray(message.content)) return;
            calls = message.content.filter(block => block?.type === "toolCall").map(block => block.id);
            const metrics = message.qwenResponseMetrics;
            // Block durations omit generation between visible blocks. Report
            // their sum as approximate only with a complete, unambiguous set.
            if (!message.content.length || calls.length > 1) generationMs = NaN;
            for (const [index, block] of message.content.entries()) {
                const rows = block?.type === "toolCall" ? metrics?.toolCalls : metrics?.blocks;
                const measured = Array.isArray(rows) && rows.find(row => block?.type === "toolCall"
                    ? row?.id === block.id : row?.index === index);
                generationMs += measured?.exact === true && validMs(measured.elapsedMs) ? measured.elapsedMs : NaN;
            }
            // An aborted response never executes its unfinished tool calls.
            if (message.stopReason === "aborted") calls = [];
        }
        finishTools();
        const recovered = {};
        if (total.stopped && Number.isSafeInteger(prefilledTokens)) recovered.prefilledTokens = prefilledTokens;
        if (requests && validMs(prefillMs)) recovered.prefillMs = prefillMs;
        if (requests && validMs(generationMs)) Object.assign(recovered, { generationMs, generationEstimated: true });
        if (batches && validMs(toolMs)) recovered.toolMs = toolMs;
        return Object.keys(recovered).length ? { ...total, ...recovered } : undefined;
    }
'''
_RENDER_PENDING = b"        const renderedPendingTools = new Map();\n"
_ASSISTANT_COMPONENT = b"const assistantComponent = new AssistantMessageComponent(message, this.hideThinkingBlock, this.getMarkdownThemeWithSettings(), this.hiddenThinkingLabel, this.outputPad, this.getMarkdownTransformers());"
_ASSISTANT_CONSTRUCTOR = b'outputPad = 1, markdownTransformers = []) {\n        super();\n'
_SESSION_RENDER_DOC = b"    /**\n     * Render session entries to chat."
_PRIOR_REPLAY_TURN = REPLAY_TURN_TOTALS + _SESSION_RENDER_DOC
# A legacy standalone stop without a generated count may have an in-flight
# request that never appended an assistant entry. Keep that uncertainty.
_REPLAY_TURN = _PRIOR_REPLAY_TURN.replace(
    b"total && (stopped || completed) &&",
    b"total && (stopped || completed) &&\n                (!standalone || Number.isSafeInteger(total.tokens)) &&",
).replace(b"if (requests++) {", b"if (requests > 0) {").replace(
    b"            finishTools();", b"            requests++;\n            finishTools();"
)
_ACCOUNTED_REPLAY_TURN = _REPLAY_TURN.replace(
    b'!["generationMs", "prefillMs", "toolMs"].some(key => Object.hasOwn(total, key))',
    b'''!["generationMs", "prefillMs", "toolMs", "submissionMs", "clientSetupMs", "serverSetupMs", "admissionMs",
                    "cacheRestoreMs", "preemptionMs", "compactionMs", "requestOverheadMs", "responseTailMs",
                    "unattributedMs"].some(key => Object.hasOwn(total, key))''',
)
_DATED_REPLAY_TURN = _ACCOUNTED_REPLAY_TURN.replace(
    b"            if (start !== undefined && total && (stopped || completed) &&",
    b"            let replayed;\n            if (start !== undefined && total && (stopped || completed) &&",
).replace(
    b'''                const recovered = this.recoverTurnPhases(branch.slice(start, index + 1), total);
                if (recovered) totals.set(standalone ? entry : message, recovered);
            }
''',
    rb'''                replayed = this.recoverTurnPhases(branch.slice(start, index + 1), total);
            }
            // Older terminal receipts only have the time Pi appended the entry.
            if (total && (stopped || completed) && total.completedAt === undefined && typeof entry.timestamp === "string" &&
                /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(entry.timestamp)) {
                const completedAt = Date.parse(entry.timestamp);
                if (Number.isFinite(completedAt)) replayed = { ...(replayed ?? total), completedAt };
            }
            if (replayed) totals.set(standalone ? entry : message, replayed);
''',
)
TOOL_PREFILL_PATCHES += (
    FilePatch(ASSISTANT_RENDERER, ASSISTANT_RENDERER_PREIMAGE, _ASSISTANT_CONSTRUCTOR,
              _ASSISTANT_CONSTRUCTOR.replace(b"= [])", b"= [], replayedTurnTotal)") +
              b"        this.replayedTurnTotal = replayedTurnTotal;\n"),
    *(FilePatch(INTERACTIVE_RENDERER, "e4c84f7e3b884533db5a8a6e6b65f34767fb3ade30a2f4213202d99e7ff4d8b6", old, new, legacy=tuple(legacy))
      for old, new, *legacy in (
          (_SESSION_RENDER_DOC, _DATED_REPLAY_TURN, _ACCOUNTED_REPLAY_TURN, _REPLAY_TURN, _PRIOR_REPLAY_TURN),
          (_RENDER_PENDING, b"        this.replayedTurnTotals = this.collectReplayedTurnTotals(this.sessionManager?.getBranch?.() ?? []);\n" + _RENDER_PENDING),
          (_ASSISTANT_COMPONENT, _ASSISTANT_COMPONENT.replace(b"Transformers());", b"Transformers(), this.replayedTurnTotals?.get(message));")),
      )),
)


def share_response_receipts(patch: FilePatch) -> FilePatch:
    """Use the measured receipt and assistant role as the rendering contract."""
    updated = patch.new
    for old, new in (
        (b'''const recordPersistence = this.model?.provider === "qwen-r9700" &&
                    (event.message.role === "assistant" || event.message.role === "toolResult");''',
         b'''const recordPersistence = event.message.role === "assistant" || event.message.role === "toolResult";'''),
        (b'''event.type === "tool_execution_end" && this.model?.provider === "qwen-r9700" &&
            Object.isExtensible(event.result)''',
         b'''event.type === "tool_execution_end" && Object.isExtensible(event.result)'''),
        (b'''message.provider === "qwen-r9700" && toolResults.length && Object.isExtensible(message)''',
         b'''toolResults.length && Object.isExtensible(message)'''),
        (b'''const observation = message.role === "assistant" && message.provider === "qwen-r9700"''',
         b'''const observation = message.role === "assistant"'''),
        (b'''if (message?.role !== "assistant" || message.provider !== "qwen-r9700") return;''',
         b'''if (message?.role !== "assistant") return;'''),
        (b'''entry.message.provider === "qwen-r9700" && receipt &&''', b'''receipt &&'''),
        (b'''const update = event.message.provider === "qwen-r9700" ? event.assistantMessageEvent : undefined;''',
         b'''const update = event.assistantMessageEvent;'''),
        (b'''message?.role === "assistant" && message.provider === "qwen-r9700" && message[toolBatchStart]''',
         b'''message?.role === "assistant" && message[toolBatchStart]'''),
        (b'''    abortFromEditor() {
        const signal = this.agent.signal;
        if (this.model?.provider === "qwen-r9700" && signal && !signal.aborted) {''',
         b'''    abortFromEditor() {
        const signal = this.agent.signal;
        if (signal && !signal.aborted) {'''),
    ):
        updated = updated.replace(old, new)
    return replace(patch, new=updated, legacy=(patch.new, *patch.legacy)) if updated != patch.new else patch


def remove_retired_prefill_backfill(data: bytes, relative_path: str) -> bytes:
    """Undo the retired renderer only on its exact released bytes."""
    if (
        relative_path == ASSISTANT_RENDERER
        and sha256(data) == "8e11599db0272531cc14f7837712c946abddb0bc5e8856a688aa55c157342370"
    ):
        return data.replace(
            b", replayedResponseTotal) {\n        super();\n        this.replayedResponseTotal = replayedResponseTotal;\n",
            b") {\n        super();\n",
        ).replace(b"this.replayedResponseTotal ?? responseMetrics?.total", b"responseMetrics?.total")
    if (
        relative_path != "node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js"
        or sha256(data) != "568958eb7070ae0b066c6121583a27bd62035c99fe33621733ce8190619cdef9"
    ):
        return data
    start = data.index(b"    *queryPrefillRows(data) {\n")
    end = data.index(b"            const target = this.sessionManager.getEntry(row.entryId);\n", start)
    data = data[:start] + b'''    applyQueryPrefill(data) {
        if (data?.version !== 1 || !Array.isArray(data.queries) || data.queries.length > 128) return;
        for (const row of data.queries) {
            if (typeof row?.entryId !== "string" || !Number.isSafeInteger(row.tokens) || row.tokens < 0) continue;
''' + data[end:]
    start = data.index(b"    collectReplayResponseTotals(branch) {\n")
    end = data.index(b"    renderSessionItems(items, options = {}, prefillByResult, responseTotals) {\n", start)
    data = data[:start] + data[end:]
    for old, new in (
        (b"this.getMarkdownTransformers(), options?.replayedResponseTotal);", b"this.getMarkdownTransformers());"),
        (b"    renderSessionItems(items, options = {}, prefillByResult, responseTotals) {\n",
         b"    renderSessionItems(items, options = {}, prefillByResult) {\n"),
        (b'''                const replayedResponseTotal = responseTotals?.get(message);
                this.addMessageToChat(message, replayedResponseTotal && { replayedResponseTotal });
''', b"                this.addMessageToChat(message);\n"),
        (b'''        const branch = this.sessionManager.getBranch?.() ?? entries;
        this.renderSessionItems(items, options, prefillByResult, this.collectReplayResponseTotals(branch));
''', b"        this.renderSessionItems(items, options, prefillByResult);\n"),
        (b'''        const selections = { message: new Map(), thinking: new Map() };
        for (const entry of branch) {
''', b'''        const selections = { message: new Map(), thinking: new Map() };
        for (const entry of this.sessionManager.getBranch?.() ?? entries) {
'''),
    ):
        data = data.replace(old, new)
    return data
