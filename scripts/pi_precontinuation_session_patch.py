"""Provider-independent Pi session, context safety, and tool lifecycle changes."""


from dataclasses import replace

from pi_precontinuation_patch_types import FilePatch

RADIANCE_EDITOR_INTERRUPTION_PATCHES = tuple(
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js",
        preimage_sha256="dec5883a233163881bb22afbbcdaecb30141efe3d2bcff62348335dc98d6cf8f",
        old=old,
        new=new,
    )
    for old, new in (
        (b"""    async _emitAgentSettled() {
        this._isAgentRunActive = false;
""", b"""    _editorInterrupt;
    abortFromEditor() {
        const signal = this.agent.signal;
        if (this.model?.provider === "qwen-r9700" && signal && !signal.aborted) {
            this._editorInterrupt = { stoppedAt: performance.now() };
        }
        this.agent.abort();
    }
    abortCompactionFromEditor() {
        const signal = this.agent.signal;
        if (this.model?.provider === "qwen-r9700" && signal && !signal.aborted) {
            // A tool-boundary compaction runs inside the enclosing agent loop.
            this._editorInterrupt = { compactionCancelled: true };
            this.agent.abort();
        }
        this.abortCompaction();
    }
    async _emitAgentSettled() {
        this._editorInterrupt = undefined;
        this._isAgentRunActive = false;
"""),
        (b"""            await this._extensionRunner.emit({ type: "agent_end", messages: event.messages });
""", b"""            await this._extensionRunner.emit({
                type: "agent_end", messages: event.messages,
                [Symbol.for("qwen-r9700:user-stop:v1")]: this._editorInterrupt?.stoppedAt,
            });
"""),
        (b"""        else if (event.type === "message_end") {
            const extensionEvent = {
                type: "message_end",
""", b"""        else if (event.type === "message_end") {
            const stoppedAt = this._editorInterrupt?.stoppedAt;
            if (stoppedAt !== undefined && event.message.role === "assistant" &&
                event.message.stopReason === "aborted") {
                event.message[Symbol.for("qwen-r9700:user-stop:v1")] = stoppedAt;
            }
            const extensionEvent = {
                type: "message_end",
"""),
    )
)


def share_editor_compaction_cancellation(patch: FilePatch) -> FilePatch:
    old = b'''    abortCompactionFromEditor() {
        const signal = this.agent.signal;
        if (this.model?.provider === "qwen-r9700" && signal && !signal.aborted) {
'''
    new = b'''    abortCompactionFromEditor() {
        const signal = this.agent.signal;
        if (signal && !signal.aborted) {
'''
    updated = patch.new.replace(old, new)
    return replace(patch, new=updated, legacy=(patch.new, *patch.legacy)) if updated != patch.new else patch


def timestamp_editor_stops(patch: FilePatch) -> FilePatch:
    """Carry the Escape wall clock through stream and tool cancellation."""
    if not patch.relative_path.endswith("/core/agent-session.js"):
        return patch
    updated = patch.new.replace(
        b"this._editorInterrupt = { stoppedAt: performance.now() };",
        b"this._editorInterrupt = { stoppedAt: performance.now(), stoppedAtWall: Date.now() };",
    ).replace(
        b'                [Symbol.for("qwen-r9700:user-stop:v1")]: this._editorInterrupt?.stoppedAt,\n',
        b'''                [Symbol.for("qwen-r9700:user-stop:v1")]: this._editorInterrupt?.stoppedAt,
                [Symbol.for("qwen-r9700:user-stop-wall:v1")]: this._editorInterrupt?.stoppedAtWall,
''',
    ).replace(
        b'                event.message[Symbol.for("qwen-r9700:user-stop:v1")] = stoppedAt;\n',
        b'''                event.message[Symbol.for("qwen-r9700:user-stop:v1")] = stoppedAt;
                event.message[Symbol.for("qwen-r9700:user-stop-wall:v1")] = this._editorInterrupt.stoppedAtWall;
''',
    )
    return replace(patch, new=updated, legacy=(patch.new, *patch.legacy)) if updated != patch.new else patch


def respect_editor_interruption(patch: FilePatch) -> FilePatch:
    if not patch.relative_path.endswith("/core/agent-session.js"):
        return patch
    updated = patch.new
    for old, new in (
        (b"""        this.agent.prepareNextTurnWithContext = async (turn, signal) => {
            const previousSnapshot = await previousPrepareNextTurnWithContext?.(turn, signal);
""", b"""        const previousShouldStopAfterTurn = this.agent.shouldStopAfterTurn;
        this.agent.shouldStopAfterTurn = async (turn, signal) =>
            Boolean(this._editorInterrupt) || await previousShouldStopAfterTurn?.(turn, signal);
        this.agent.prepareNextTurnWithContext = async (turn, signal) => {
            if (this._editorInterrupt) return undefined;
            const previousSnapshot = await previousPrepareNextTurnWithContext?.(turn, signal);
            if (this._editorInterrupt) return undefined;
"""),
        (b"""                    await this._runAutoCompaction("threshold", false);
                    const afterCompactionId""", b"""                    await this._runAutoCompaction("threshold", false);
                    if (this._editorInterrupt) return undefined;
                    const afterCompactionId"""),
        (b"""        if (this._streamCompactionCancelledRun) return false;
        if (!msg) {
""", b"""        if (this._editorInterrupt || this._streamCompactionCancelledRun) return false;
        if (!msg) {
"""),
        (b"""            if (streamAttempt && !this._canContinueStreamCompaction(streamAttempt)) return false;
            // Install cancellation before notifying the UI.""", b"""            if (this._editorInterrupt || (streamAttempt && !this._canContinueStreamCompaction(streamAttempt))) return false;
            // Install cancellation before notifying the UI."""),
    ):
        updated = updated.replace(old, new)
    if updated == patch.new:
        return patch
    return replace(patch, new=updated, legacy=(patch.new, *patch.legacy))

AUTO_COMPACTION_PATCHES = (
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js",
        preimage_sha256="dec5883a233163881bb22afbbcdaecb30141efe3d2bcff62348335dc98d6cf8f",
        old=b"""    async _checkCompaction(assistantMessage, skipAbortedCheck = true) {
        const settings = this.settingsManager.getCompactionSettings();
        if (!settings.enabled)
            return false;
        // Skip if message was aborted (user cancelled) - unless skipAbortedCheck is false
        if (skipAbortedCheck && assistantMessage.stopReason === "aborted")
            return false;
        const contextWindow = this.model?.contextWindow ?? 0;
        // Skip overflow check if the message came from a different model.
        // This handles the case where user switched from a smaller-context model (e.g. opus)
        // to a larger-context model (e.g. codex) - the overflow error from the old model
        // shouldn't trigger compaction for the new model.
        const sameModel = this.model && assistantMessage.provider === this.model.provider && assistantMessage.model === this.model.id;
        // Skip compaction checks if this assistant message is older than the latest
        // compaction boundary. This prevents a stale pre-compaction usage/error
        // from retriggering compaction on the first prompt after compaction.
        const compactionEntry = getLatestCompactionEntry(this.sessionManager.getBranch());
        const assistantIsFromBeforeCompaction = compactionEntry !== null && assistantMessage.timestamp <= new Date(compactionEntry.timestamp).getTime();
        if (assistantIsFromBeforeCompaction) {
            return false;
        }
        // Case 1: Recoverable failure. Explicit/silent context overflow still uses context metadata.
        // A length stop is recoverable when output ended below the model's original desired limit,
        // independent of the configured context size or any context-clamped provider request limit.
        // A successful response over the configured window should compact but must not retry: the
        // assistant answer already completed and agent.continue() cannot continue from an assistant.
        const recoverableLength = sameModel && isRecoverableLength(assistantMessage, this.model?.maxTokens ?? 0);
        if (sameModel && (isContextOverflow(assistantMessage, contextWindow) || recoverableLength)) {
            const willRetry = assistantMessage.stopReason !== "stop";
            if (!willRetry) {
                return await this._runAutoCompaction("overflow", false);
            }
            if (this._overflowRecoveryAttempted) {
                this._emit({
                    type: "compaction_end",
                    reason: "overflow",
                    result: undefined,
                    aborted: false,
                    willRetry: false,
                    errorMessage: "Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model.",
                });
                return false;
            }
            this._overflowRecoveryAttempted = true;
            // Remove the failed or truncated message from agent state. It remains in session history,
            // but must not be included in the compact-and-retry context.
            const messages = this.agent.state.messages;
            if (messages.length > 0 && messages[messages.length - 1].role === "assistant") {
                this.agent.state.messages = messages.slice(0, -1);
            }
            return await this._runAutoCompaction("overflow", willRetry);
        }
        // Case 2: Threshold - context is getting large
        // For error messages or all-zero usage messages, estimate from the last valid response.
        // This ensures sessions that hit persistent API errors (e.g. 529) or malformed zero-usage
        // responses can still compact and do not reset context accounting.
        let contextTokens;
        const directContextTokens = assistantMessage.usage ? calculateContextTokens(assistantMessage.usage) : 0;
        if (assistantMessage.stopReason === "error" || directContextTokens === 0) {
            const messages = this.agent.state.messages;
            const estimate = estimateContextTokens(messages);
            if (estimate.lastUsageIndex === null)
                return false; // No usage data at all
            // Verify the usage source is post-compaction. Kept pre-compaction messages
            // have stale usage reflecting the old (larger) context and would falsely
            // trigger compaction right after one just finished.
            const usageMsg = messages[estimate.lastUsageIndex];
            if (compactionEntry &&
                usageMsg.role === "assistant" &&
                usageMsg.timestamp <= new Date(compactionEntry.timestamp).getTime()) {
                return false;
            }
            contextTokens = estimate.tokens;
        }
        else {
            contextTokens = directContextTokens;
        }
        if (shouldCompact(contextTokens, contextWindow, settings)) {
            return await this._runAutoCompaction("threshold", false);
        }
        return false;
    }
""",
        new=b"""    _getAutoCompactionReason(assistantMessage) {
        const settings = this.settingsManager.getCompactionSettings();
        if (!settings.enabled || !assistantMessage)
            return undefined;
        const contextWindow = this.model?.contextWindow ?? 0;
        // Skip overflow check if the message came from a different model.
        // This handles the case where user switched from a smaller-context model (e.g. opus)
        // to a larger-context model (e.g. codex) - the overflow error from the old model
        // shouldn't trigger compaction for the new model.
        const sameModel = this.model && assistantMessage.provider === this.model.provider && assistantMessage.model === this.model.id;
        // Skip compaction checks if this assistant message is older than the latest
        // compaction boundary. This prevents a stale pre-compaction usage/error
        // from retriggering compaction on the first prompt after compaction.
        const compactionEntry = getLatestCompactionEntry(this.sessionManager.getBranch());
        const assistantIsFromBeforeCompaction = compactionEntry !== null && assistantMessage.timestamp <= new Date(compactionEntry.timestamp).getTime();
        if (assistantIsFromBeforeCompaction) {
            return undefined;
        }
        // Case 1: Recoverable failure. Explicit/silent context overflow still uses context metadata.
        // A length stop is recoverable when output ended below the model's original desired limit,
        // independent of the configured context size or any context-clamped provider request limit.
        // A successful response over the configured window should compact but must not retry: the
        // assistant answer already completed and agent.continue() cannot continue from an assistant.
        const recoverableLength = sameModel && isRecoverableLength(assistantMessage, this.model?.maxTokens ?? 0);
        if (sameModel && (isContextOverflow(assistantMessage, contextWindow) || recoverableLength)) {
            return "overflow";
        }
        // Case 2: Threshold - context is getting large
        // For error messages or all-zero usage messages, estimate from the last valid response.
        // This ensures sessions that hit persistent API errors (e.g. 529) or malformed zero-usage
        // responses can still compact and do not reset context accounting.
        let contextTokens;
        const directContextTokens = assistantMessage.usage ? calculateContextTokens(assistantMessage.usage) : 0;
        if (assistantMessage.stopReason === "error" || directContextTokens === 0) {
            const messages = this.agent.state.messages;
            const estimate = estimateContextTokens(messages);
            if (estimate.lastUsageIndex === null)
                return undefined; // No usage data at all
            // Verify the usage source is post-compaction. Kept pre-compaction messages
            // have stale usage reflecting the old (larger) context and would falsely
            // trigger compaction right after one just finished.
            const usageMsg = messages[estimate.lastUsageIndex];
            if (compactionEntry &&
                usageMsg.role === "assistant" &&
                usageMsg.timestamp <= new Date(compactionEntry.timestamp).getTime()) {
                return undefined;
            }
            contextTokens = estimate.tokens;
        }
        else {
            contextTokens = directContextTokens;
        }
        return shouldCompact(contextTokens, contextWindow, settings) ? "threshold" : undefined;
    }
    async _checkCompaction(assistantMessage, skipAbortedCheck = true) {
        if (skipAbortedCheck && assistantMessage.stopReason === "aborted")
            return false;
        const reason = this._getAutoCompactionReason(assistantMessage);
        if (reason === "overflow") {
            const willRetry = assistantMessage.stopReason !== "stop";
            if (!willRetry) {
                return await this._runAutoCompaction("overflow", false);
            }
            if (this._overflowRecoveryAttempted) {
                this._emit({
                    type: "compaction_end",
                    reason: "overflow",
                    result: undefined,
                    aborted: false,
                    willRetry: false,
                    errorMessage: "Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model.",
                });
                return false;
            }
            this._overflowRecoveryAttempted = true;
            // Remove the failed or truncated message from agent state. It remains in session history,
            // but must not be included in the compact-and-retry context.
            const messages = this.agent.state.messages;
            if (messages.length > 0 && messages[messages.length - 1].role === "assistant") {
                this.agent.state.messages = messages.slice(0, -1);
            }
            return await this._runAutoCompaction("overflow", willRetry);
        }
        return reason === "threshold" ? await this._runAutoCompaction(reason, false) : false;
    }
""",
    ),
)


CONTEXT_AND_TOOL_CONTINUATION_PATCHES = (
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/runner.js",
        preimage_sha256="b39d59b8f86693b9aca15f13e14f367fce9a0ad8ed7ce9ad17950906f226951d",
        old=b"""                        event: "before_provider_request",
                        error: message,
                        stack,
                    });
                }
            }
        }
        return currentPayload;
    }
    async emitBeforeProviderHeaders(headers) {
""",
        new=b"""                        event: "before_provider_request",
                        error: message,
                        stack,
                    });
                    // Exclusion filters must fail closed. Continuing here would
                    // silently send context the user explicitly excluded.
                    if (err?.code === "QWEN_CONTEXT_FILTER_FAILURE") throw err;
                }
            }
        }
        return currentPayload;
    }
    async emitBeforeProviderHeaders(headers) {
""",
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/runner.js",
        preimage_sha256="b39d59b8f86693b9aca15f13e14f367fce9a0ad8ed7ce9ad17950906f226951d",
        old=b"""            get mode() {
                runner.assertActive();
                return runner.mode;
            },
            get hasUI() {
""",
        new=b"""            get mode() {
                runner.assertActive();
                return runner.mode;
            },
            contextFilterErrorsPropagate: true,
            get hasUI() {
""",
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js",
        preimage_sha256="dec5883a233163881bb22afbbcdaecb30141efe3d2bcff62348335dc98d6cf8f",
        old=b"""    _installAgentNextTurnRefresh() {
        const previousPrepareNextTurnWithContext = this.agent.prepareNextTurnWithContext ??
            (this.agent.prepareNextTurn
                ? async (_turn, signal) => await this.agent.prepareNextTurn?.(signal)
                : undefined);
        this.agent.prepareNextTurnWithContext = async (turn, signal) => {
            const previousSnapshot = await previousPrepareNextTurnWithContext?.(turn, signal);
            const previousContext = previousSnapshot?.context ?? turn.context;
            return {
                ...previousSnapshot,
                context: {
                    ...previousContext,
                    systemPrompt: this._systemPromptOverride ?? this._baseSystemPrompt,
                    tools: this.agent.state.tools.slice(),
                },
                model: this.agent.state.model,
                thinkingLevel: this.agent.state.thinkingLevel,
            };
        };
    }
""",
        new=b"""    _installAgentNextTurnRefresh() {
        const previousPrepareNextTurnWithContext = this.agent.prepareNextTurnWithContext ??
            (this.agent.prepareNextTurn
                ? async (_turn, signal) => await this.agent.prepareNextTurn?.(signal)
                : undefined);
        this.agent.prepareNextTurnWithContext = async (turn, signal) => {
            const previousSnapshot = await previousPrepareNextTurnWithContext?.(turn, signal);
            let previousContext = previousSnapshot?.context ?? turn.context;
            // agent-core owns the multi-tool loop, so agent_end is too late to
            // prevent a continuation from crossing the context limit. Account
            // for the newly appended tool result at the final safe boundary
            // before the next provider request.
            if (turn.message.stopReason === "toolUse" && turn.toolResults.length > 0) {
                const settings = this.settingsManager.getCompactionSettings();
                const contextWindow = this.model?.contextWindow ?? 0;
                const measuredTokens = turn.message.usage
                    ? calculateContextTokens(turn.message.usage)
                    : 0;
                const projectedTokens = measuredTokens > 0
                    ? measuredTokens + estimateMessagesTokens(turn.toolResults)
                    : estimateMessagesTokens(turn.context.messages);
                if (settings.enabled && shouldCompact(projectedTokens, contextWindow, settings)) {
                    const beforeCompactionId = getLatestCompactionEntry(this.sessionManager.getBranch())?.id;
                    await this._runAutoCompaction("threshold", false);
                    const afterCompactionId = getLatestCompactionEntry(this.sessionManager.getBranch())?.id;
                    if (!afterCompactionId || afterCompactionId === beforeCompactionId) {
                        throw new Error("Automatic compaction was required before a tool continuation but did not commit");
                    }
                    const sessionContext = this.sessionManager.buildSessionContext();
                    this.agent.state.messages = sessionContext.messages;
                    previousContext = {
                        ...previousContext,
                        messages: sessionContext.messages,
                    };
                }
            }
            return {
                ...previousSnapshot,
                context: {
                    ...previousContext,
                    systemPrompt: this._systemPromptOverride ?? this._baseSystemPrompt,
                    tools: this.agent.state.tools.slice(),
                },
                model: this.agent.state.model,
                thinkingLevel: this.agent.state.thinkingLevel,
            };
        };
    }
""",
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js",
        preimage_sha256="dec5883a233163881bb22afbbcdaecb30141efe3d2bcff62348335dc98d6cf8f",
        old=b"""        // After compaction, the last assistant usage reflects pre-compaction context size.
        // We can only trust usage from an assistant that responded after the latest compaction.
        // If no such assistant exists, context token count is unknown until the next LLM response.
""",
        new=b"""        // The active stream belongs to this agent and is cleared at run/session boundaries.
        // Its fresh provider usage is usable before message_end persists the answer.
        // Require measured prompt usage; zero/output-only partials must not revive
        // a stale pre-compaction count or replace an unknown count with an estimate.
        const streaming = this.agent.state.streamingMessage;
        const usage = streaming?.usage;
        if (this.agent.state.isStreaming && streaming?.role === "assistant" &&
            streaming.provider === model.provider && streaming.model === model.id &&
            streaming.stopReason !== "aborted" && streaming.stopReason !== "error" &&
            [usage?.input, usage?.output, usage?.cacheRead, usage?.cacheWrite].every(
                (value) => Number.isSafeInteger(value) && value >= 0,
            )) {
            const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
            const tokens = promptTokens + usage.output;
            if (promptTokens > 0 && Number.isSafeInteger(tokens) &&
                (usage.totalTokens === undefined || usage.totalTokens === 0 || usage.totalTokens === tokens)) {
                return { tokens, contextWindow, percent: (tokens / contextWindow) * 100 };
            }
        }
        // Persisted usage must still come from after the latest compaction.
        // Until fresh prompt usage arrives, keep the context count unknown.
""",
    ),
)


# Keep the live timer and the saved result tied to the same execution. In
# parallel batches message events are emitted in call order, after all tools
# finish, so their timestamps cannot measure the individual tool durations.
TOOL_EXECUTION_TIMING_PATCHES = tuple(
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js",
        preimage_sha256="3726c6ce2328a18723f1d47db59c387fbad4115ddc413cddedc7d858cd314215",
        old=old,
        new=new,
    )
    for old, new in (
        *(
            (start, start + b"        const startedAt = performance.now();\n")
            for start in (
                (b"async function failToolCallsFromTruncatedMessage(toolCalls, emit) {\n"
                b"    const messages = [];\n    for (const toolCall of toolCalls) {\n"),
                (b"    const finalizedCalls = [];\n"
                b"    const messages = [];\n    for (const toolCall of toolCalls) {\n"),
                b"    const finalizedCalls = [];\n    for (const toolCall of toolCalls) {\n",
            )
        ),
        *(
            (end, end.replace(b"(finalized, emit)", b"(finalized, emit, startedAt)"))
            for end in (
                b"        };\n        await emitToolExecutionEnd(finalized, emit);\n        const toolResultMessage",
                b"        }\n        await emitToolExecutionEnd(finalized, emit);\n        const toolResultMessage",
                b"await emitToolExecutionEnd(finalized, emit);\n            finalizedCalls.push",
                b"await emitToolExecutionEnd(finalized, emit);\n            return finalized;",
            )
        ),
        (
            b"        details: finalized.result.details,\n",
            (b"        details: finalized.result.details,\n"
            b"        qwenToolElapsedMs: finalized.elapsedMs,\n"),
        ),
    )
)


EXTENSION_TOOL_SETTINGS_PATCHES = (
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js",
        preimage_sha256="dec5883a233163881bb22afbbcdaecb30141efe3d2bcff62348335dc98d6cf8f",
        old=b"    _bindExtensionCore(runner) {\n",
        new=b"""    _bindExtensionCore(runner) {
        runner.getQwenToolSettingsFn = () => ({
            autoResizeImages: this.settingsManager.getImageAutoResize(),
            commandPrefix: this.settingsManager.getShellCommandPrefix(),
            shellPath: this.settingsManager.getShellPath(),
            defaultTools: this.settingsManager.getDefaultTools(),
        });
""",
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/runner.js",
        preimage_sha256="b39d59b8f86693b9aca15f13e14f367fce9a0ad8ed7ce9ad17950906f226951d",
        old=b"""            get cwd() {
                runner.assertActive();
                return runner.cwd;
            },
""",
        new=b"""            get cwd() {
                runner.assertActive();
                return runner.cwd;
            },
            getQwenToolSettings: () => {
                runner.assertActive();
                return runner.getQwenToolSettingsFn?.();
            },
""",
    ),
)


BASH_RESULT_SOURCE_PATCHES = (
    *(
        FilePatch(
            relative_path="node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js",
            preimage_sha256="dec5883a233163881bb22afbbcdaecb30141efe3d2bcff62348335dc98d6cf8f",
            old=old,
            new=new,
        )
        for old, new in (
            (b"            this.recordBashResult(command, result, options);\n",
             b'''            const message = this.recordBashResult(command, result, options);
            options?.onMessage?.(message);
'''),
            (b'''            this.sessionManager.appendMessage(bashMessage);
        }
    }
    /**
     * Cancel running bash command.
''',
             b'''            this.sessionManager.appendMessage(bashMessage);
        }
        return bashMessage;
    }
    /**
     * Cancel running bash command.
'''),
        )
    ),
)
