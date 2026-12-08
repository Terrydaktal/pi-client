"""Radiance prefill receipt presentation for Pi tool-result cards."""


UPGRADE_TOOL_PREFILL = (
    (
        b"    completionTiming;\n",
        b"    completionTiming;\n    completionSeconds;\n    prefilledTokens;\n    prefilledBatchSize;\n",
    ),
    (
        b"""        if (!isPartial && elapsedMs !== undefined && !this.completionTiming) {
            const seconds = (elapsedMs / 1000).toFixed(1);
            // This is the final result after extension transformations, independent of the preview.
            const tokens = estimateTokens({ role: "toolResult", content: result.content ?? [] });
            this.completionTiming = `Took ${seconds}s (~${tokens.toLocaleString("en-GB")} tok)`;
        }
""",
        b"""        if (!isPartial && elapsedMs !== undefined && this.completionSeconds === undefined) {
            this.completionSeconds = (elapsedMs / 1000).toFixed(1);
            // This estimate is replaced only by the next request's observed prefill receipt.
            const tokens = estimateTokens({ role: "toolResult", content: result.content ?? [] });
            this.completionTiming = this.prefilledTokens === undefined
                ? `Took ${this.completionSeconds}s (~${tokens.toLocaleString("en-GB")} tok)`
                : this.prefilledCompletionTiming();
        }
""",
    ),
    (
        b"    maybeConvertImagesForKitty() {\n",
        b"""    setPrefilledTokens(tokens, batchSize = 1) {
        if (!Number.isSafeInteger(tokens) || tokens < 0 || !Number.isSafeInteger(batchSize) || batchSize < 1) {
            return false;
        }
        if (this.prefilledTokens === tokens && this.prefilledBatchSize === batchSize) {
            return false;
        }
        this.prefilledTokens = tokens;
        this.prefilledBatchSize = batchSize;
        this.completionTiming = this.prefilledCompletionTiming();
        this.invalidate();
        this.ui.requestRender();
        return true;
    }
    prefilledCompletionTiming() {
        const detail = `${this.prefilledTokens.toLocaleString("en-GB")} tok prefilled${this.prefilledBatchSize > 1 ? " for batch" : ""}`;
        return this.completionSeconds === undefined ? detail : `Took ${this.completionSeconds}s (${detail})`;
    }
    maybeConvertImagesForKitty() {
""",
    ),
)

UPGRADE_TOOL_PREFILL_BREAKDOWN = (
    (b"    prefilledBatchSize;\n", b"    prefilledBatchSize;\n    sharedPrefilledTokens;\n"),
    (b"    setPrefilledTokens(tokens, batchSize = 1) {",
     b"    setPrefilledTokens(tokens, batchSize = 1, sharedTokens) {"),
    (b"|| batchSize < 1) {",
     b"""|| batchSize < 1 ||
            (sharedTokens !== undefined && (batchSize !== 1 || !Number.isSafeInteger(sharedTokens) || sharedTokens < 0))) {"""),
    (b"this.prefilledBatchSize === batchSize) {",
     b"this.prefilledBatchSize === batchSize && this.sharedPrefilledTokens === sharedTokens) {"),
    (b"        this.prefilledBatchSize = batchSize;\n",
     b"        this.prefilledBatchSize = batchSize;\n        this.sharedPrefilledTokens = sharedTokens;\n"),
    (b'        const detail = `${this.prefilledTokens.toLocaleString("en-GB")} tok prefilled${this.prefilledBatchSize > 1 ? " for batch" : ""}`;',
     b"""        const shared = this.sharedPrefilledTokens === undefined ? "" : ` + ${this.sharedPrefilledTokens.toLocaleString("en-GB")} shared tok`;
        const detail = `${this.prefilledTokens.toLocaleString("en-GB")} tok prefilled${this.prefilledBatchSize > 1 ? " for batch" : ""}${shared}`;"""),
)

SHOW_TOTAL_PREFILLED_TOKENS = (
    (b"""        const shared = this.sharedPrefilledTokens === undefined ? "" : ` + ${this.sharedPrefilledTokens.toLocaleString("en-GB")} shared tok`;
        const detail = `${this.prefilledTokens.toLocaleString("en-GB")} tok prefilled${this.prefilledBatchSize > 1 ? " for batch" : ""}${shared}`;""",
     b"""        const total = this.prefilledTokens + (this.sharedPrefilledTokens ?? 0);
        const detail = `${total.toLocaleString("en-GB")} tok prefilled${this.prefilledBatchSize > 1 ? " for batch" : ""}`;"""),
)

PREFILL_TOOL_TIMING_LABEL = (
    b'undefined ? detail : `Took ${this.completionSeconds}s (${detail})`',
    b'undefined ? detail : `Tool ${this.completionSeconds}s (${detail})`',
)

PREFILL_TOOL_RESULT_LABEL = (
    b'        return this.completionSeconds === undefined ? detail : `Tool ${this.completionSeconds}s (${detail})`;\n',
    b'''        const duration = this.completionSeconds === undefined ? "" : ` ${this.completionSeconds}s`;
        return `Tool Result${duration} (${detail})`;
''',
)

PREFILL_TIMING_SEPARATOR = (
    b'''        const duration = this.completionSeconds === undefined ? "" : ` ${this.completionSeconds}s`;
        return `Tool Result${duration} (${detail})`;
''',
    b'''        const duration = this.completionSeconds === undefined ? "" : `${this.completionSeconds}s \xc2\xb7 `;
        return `Tool Result ${duration}${detail}`;
''',
)

REMOVE_TOOL_RESULT_ESTIMATE = (
    b'''            // This estimate is replaced only by the next request's observed prefill receipt.
            const tokens = estimateTokens({ role: "toolResult", content: result.content ?? [] });
            this.completionTiming = this.prefilledTokens === undefined
                ? `Tool Result ${this.completionSeconds}s \xc2\xb7 ~${tokens.toLocaleString("en-GB")} tok`
''',
    b'''            this.completionTiming = this.prefilledTokens === undefined
                ? `Tool Result ${this.completionSeconds}s`
''',
)

FORMAT_PREFILL_TOOL_DURATION = (
    (b'''        if (!isPartial && elapsedMs !== undefined && this.completionSeconds === undefined) {
            this.completionSeconds = (elapsedMs / 1000).toFixed(1);
            this.completionTiming = this.prefilledTokens === undefined
                ? `Tool Result ${this.completionSeconds}s`
''',
     b'''        if (!isPartial && elapsedMs !== undefined && this.completionDuration === undefined) {
            this.completionDuration = formatToolElapsed(elapsedMs);
            this.completionTiming = this.prefilledTokens === undefined
                ? `Tool Result ${this.completionDuration}`
'''),
    (b'        const duration = this.completionSeconds === undefined ? "" : `${this.completionSeconds}s \xc2\xb7 `;\n',
     b'        const duration = this.completionDuration === undefined ? "" : `${this.completionDuration} \xc2\xb7 `;\n'),
)

FORMAT_TOOL_PREFILL_ELAPSED = (
    (b"    sharedPrefilledTokens;\n", b"    sharedPrefilledTokens;\n    prefillMs;\n    prefillScope;\n"),
    (b"    setPrefilledTokens(tokens, batchSize = 1, sharedTokens) {",
     b"    setPrefilledTokens(tokens, batchSize = 1, sharedTokens, prefillMs, prefillScope) {"),
    (b"        if (this.prefilledTokens === tokens && this.prefilledBatchSize === batchSize && this.sharedPrefilledTokens === sharedTokens) {",
     b'''        if (tokens + (sharedTokens ?? 0) === 0 || !Number.isFinite(prefillMs) || prefillMs < 0) {
            prefillMs = undefined;
        }
        if (prefillMs === undefined || (prefillScope !== "prompt" && prefillScope !== "batch")) {
            prefillScope = undefined;
        }
        if (this.prefilledTokens === tokens && this.prefilledBatchSize === batchSize &&
            this.sharedPrefilledTokens === sharedTokens && this.prefillMs === prefillMs && this.prefillScope === prefillScope) {'''),
    (b"        this.sharedPrefilledTokens = sharedTokens;\n",
     b"        this.sharedPrefilledTokens = sharedTokens;\n        this.prefillMs = prefillMs;\n        this.prefillScope = prefillScope;\n"),
    (b'        const detail = `${total.toLocaleString("en-GB")} tok prefilled${this.prefilledBatchSize > 1 ? " for batch" : ""}`;',
     b'''        const batch = this.prefilledBatchSize > 1;
        const scope = this.prefillScope && !(batch && this.prefillScope === "batch") ? ` (${this.prefillScope})` : "";
        const prefill = this.prefillMs === undefined ? "" : ` in ${formatToolElapsed(this.prefillMs)}${scope}`;
        const detail = `${total.toLocaleString("en-GB")} tok prefilled${batch ? " for batch" : ""}${prefill}`;'''),
)

RENDER_BATCH_PREFILL = (
    (b'Image, Spacer, Text } from "@earendil-works/pi-tui";',
     b'Image, Spacer, Text, wrapTextWithAnsi } from "@earendil-works/pi-tui";'),
    (b"    prefillScope;\n", b"    prefillScope;\n    batchPrefillLabel;\n"),
    (b"    prefilledCompletionTiming() {\n",
     b'''    setBatchPrefill(observation) {
        const { elapsedMs, toolTokens, promptTokens } = observation ?? {};
        if (!Number.isFinite(elapsedMs) || elapsedMs < 0 || !Number.isSafeInteger(toolTokens) || toolTokens < 0 ||
            (promptTokens !== undefined && (!Number.isSafeInteger(promptTokens) || promptTokens < toolTokens))) {
            return false;
        }
        const tools = toolTokens.toLocaleString("en-GB");
        const detail = promptTokens === undefined
            ? `${tools} tok from tool results`
            : `${promptTokens.toLocaleString("en-GB")} tok (${tools} tool results \xc2\xb7 ${(promptTokens - toolTokens).toLocaleString("en-GB")} earlier context)`;
        const label = `Prompt prefill ${formatToolElapsed(elapsedMs)} \xc2\xb7 ${detail}`;
        if (this.batchPrefillLabel === label) return false;
        this.batchPrefillLabel = label;
        this.ui.requestRender();
        return true;
    }
    prefilledCompletionTiming() {
'''),
    (b'''        if (this.hasRendererDefinition() && this.getRenderShell() === "self") {
            const lines = ["", ...this.contentBox.render(width), ...this.selfRenderContainer.render(width)];
''',
     b'''        let lines;
        if (this.hasRendererDefinition() && this.getRenderShell() === "self") {
            lines = ["", ...this.contentBox.render(width), ...this.selfRenderContainer.render(width)];
'''),
    (b'''            return lines;
        }
        return super.render(width);
    }
    updateDisplay() {
''',
     b'''        } else {
            lines = super.render(width);
        }
        if (this.batchPrefillLabel && width > 1) {
            for (const line of wrapTextWithAnsi(this.batchPrefillLabel, width - 1)) {
                lines.push(" " + theme.fg("muted", line));
            }
        }
        return lines;
    }
    updateDisplay() {
'''),
)

SHOW_BATCH_TOOL_RESULT_TOKENS = (
    (b'''        const { elapsedMs, toolTokens, promptTokens } = observation ?? {};
        if (!Number.isFinite(elapsedMs) || elapsedMs < 0 || !Number.isSafeInteger(toolTokens) || toolTokens < 0 ||
            (promptTokens !== undefined && (!Number.isSafeInteger(promptTokens) || promptTokens < toolTokens))) {
            return false;
        }
        const tools = toolTokens.toLocaleString("en-GB");
        const detail = promptTokens === undefined
            ? `${tools} tok from tool results`
            : `${promptTokens.toLocaleString("en-GB")} tok (${tools} tool results \xc2\xb7 ${(promptTokens - toolTokens).toLocaleString("en-GB")} earlier context)`;
        const label = `Prompt prefill ${formatToolElapsed(elapsedMs)} \xc2\xb7 ${detail}`;
''',
     b'''        const { elapsedMs, toolTokens } = observation ?? {};
        if (!Number.isFinite(elapsedMs) || elapsedMs < 0 || !Number.isSafeInteger(toolTokens) || toolTokens < 0) {
            return false;
        }
        const label = `Tool Batch ${formatToolElapsed(elapsedMs)} \xc2\xb7 ${toolTokens.toLocaleString("en-GB")} tool-result tok`;
'''),
)

PAD_TOOL_BATCH = (
    (b'''        if (this.batchPrefillLabel && width > 1) {
            for (const line of wrapTextWithAnsi(this.batchPrefillLabel, width - 1)) {
                lines.push(" " + theme.fg("muted", line));
            }
        }
''',
     b'''        if (this.batchPrefillLabel && width > 1) {
            lines.push("");
            for (const line of wrapTextWithAnsi(this.batchPrefillLabel, width - 1)) {
                lines.push(" " + theme.fg("muted", line));
            }
            lines.push("");
        }
'''),
)

LABEL_BATCH_TOOL_PREFILL = (
    (b"    batchPrefillLabel;\n", b"    batchPrefillLabel;\n    prefilledBatchMember = false;\n"),
    (b"    setPrefilledTokens(tokens, batchSize = 1, sharedTokens, prefillMs, prefillScope) {",
     b"    setPrefilledTokens(tokens, batchSize = 1, sharedTokens, prefillMs, prefillScope, batchMember = false) {"),
    (b"this.prefillMs === prefillMs && this.prefillScope === prefillScope) {",
     b"this.prefillMs === prefillMs && this.prefillScope === prefillScope && this.prefilledBatchMember === batchMember) {"),
    (b"        this.prefillScope = prefillScope;\n",
     b"        this.prefillScope = prefillScope;\n        this.prefilledBatchMember = batchMember;\n"),
    (b'        const detail = `${total.toLocaleString("en-GB")} tok prefilled${batch ? " for batch" : ""}${prefill}`;',
     b'''        const detail = `${total.toLocaleString("en-GB")} tok${this.prefilledBatchMember ? "" : batch ? " for batch" : " prefilled"}${prefill}`;'''),
    (b"${toolTokens.toLocaleString(\"en-GB\")} tool-result tok`;",
     b"${toolTokens.toLocaleString(\"en-GB\")} tok prefilled`;"),
    *PAD_TOOL_BATCH,
)

FORMAT_BATCH_TOOL_PREFILL = (
    (b'''        const label = `Tool Batch ${formatToolElapsed(elapsedMs)} \xc2\xb7 ${toolTokens.toLocaleString("en-GB")} tok prefilled`;
''',
     b'''        const label = `Tool Batch \xc2\xb7 ${toolTokens.toLocaleString("en-GB")} tok prefilled in ${formatToolElapsed(elapsedMs)}`;
'''),
)

SHOW_BATCH_TOOL_ELAPSED = (
    (b'''        const { elapsedMs, toolTokens } = observation ?? {};
        if (!Number.isFinite(elapsedMs) || elapsedMs < 0 || !Number.isSafeInteger(toolTokens) || toolTokens < 0) {
            return false;
        }
        const label = `Tool Batch \xc2\xb7 ${toolTokens.toLocaleString("en-GB")} tok prefilled in ${formatToolElapsed(elapsedMs)}`;
''',
     b'''        const { elapsedMs, toolTokens, batchElapsedMs } = observation ?? {};
        if (!Number.isFinite(elapsedMs) || elapsedMs < 0 || !Number.isSafeInteger(toolTokens) || toolTokens < 0 ||
            (batchElapsedMs !== undefined && (!Number.isFinite(batchElapsedMs) || batchElapsedMs < 0))) {
            return false;
        }
        const batchDuration = batchElapsedMs === undefined ? "" : ` ${formatToolElapsed(batchElapsedMs)}`;
        const label = `Tool Batch${batchDuration} \xc2\xb7 ${toolTokens.toLocaleString("en-GB")} tok prefilled in ${formatToolElapsed(elapsedMs)}`;
'''),
)

SHOW_BATCH_TOOL_BREAKDOWN = (
    (b'''        const { elapsedMs, toolTokens, batchElapsedMs } = observation ?? {};
''',
     b'''        const { elapsedMs, toolTokens, batchElapsedMs, toolsMs, writingMs, writingEstimated } = observation ?? {};
'''),
    (b'''        const label = `Tool Batch${batchDuration} \xc2\xb7 ${toolTokens.toLocaleString("en-GB")} tok prefilled in ${formatToolElapsed(elapsedMs)}`;
''',
     b'''        const phases = [];
        if (Number.isFinite(toolsMs) && toolsMs >= 0) phases.push(`tools ${formatToolElapsed(toolsMs)}`);
        if (Number.isFinite(writingMs) && writingMs >= 0) {
            phases.push(`writing calls ${writingEstimated === true ? "~" : ""}${formatToolElapsed(writingMs)}`);
        }
        const breakdown = phases.length ? ` (${phases.join(" \xc2\xb7 ")})` : "";
        const label = `Tool Batch${batchDuration}${breakdown} \xc2\xb7 ${toolTokens.toLocaleString("en-GB")} tok prefilled in ${formatToolElapsed(elapsedMs)}`;
'''),
)

SHOW_COMPLETED_TOOL_BATCH = (
    (b"    batchPrefillLabel;\n", b"    batchTiming;\n    batchPrefill;\n    batchPrefillLabel;\n"),
    (b'''    setBatchPrefill(observation) {
        const { elapsedMs, toolTokens, batchElapsedMs, toolsMs, writingMs, writingEstimated } = observation ?? {};
''',
     b'''    setBatchTiming(timing) {
        this.batchTiming = timing;
        return this.updateBatchLabel();
    }
    setBatchPrefill(observation) {
        const { elapsedMs, toolTokens, batchElapsedMs } = observation ?? {};
'''),
    (b'''        const batchDuration = batchElapsedMs === undefined ? "" : ` ${formatToolElapsed(batchElapsedMs)}`;
        const phases = [];
''',
     b'''        this.batchPrefill = observation;
        return this.updateBatchLabel();
    }
    updateBatchLabel() {
        const { elapsedMs, toolTokens, batchElapsedMs, toolsMs, writingMs, writingEstimated } = {
            ...this.batchTiming, ...this.batchPrefill,
        };
        const batchDuration = batchElapsedMs === undefined ? "" : ` ${formatToolElapsed(batchElapsedMs)}`;
        const phases = [];
'''),
    (b'''        const label = `Tool Batch${batchDuration}${breakdown} \xc2\xb7 ${toolTokens.toLocaleString("en-GB")} tok prefilled in ${formatToolElapsed(elapsedMs)}`;
''',
     b'''        const prefill = this.batchPrefill ? ` \xc2\xb7 ${toolTokens.toLocaleString("en-GB")} tok prefilled in ${formatToolElapsed(elapsedMs)}` : "";
        const label = breakdown || prefill ? `Tool Batch${batchDuration}${breakdown}${prefill}` : undefined;
'''),
)
