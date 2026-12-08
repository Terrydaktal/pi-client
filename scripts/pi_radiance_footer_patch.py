"""Radiance telemetry and live context replacements for the pinned Pi footer."""


LIVE_CONTEXT_OLD = b"""        const contextUsage = this.session.getContextUsage();
"""
LIVE_CONTEXT_NEW = b"""        // Compaction has its own stream, outside the ordinary assistant message.
        // Its measured request usage is display-only and scoped to this session.
        const sessionKey = this.session.sessionManager.getSessionFile?.() ??
            this.session.sessionManager.getSessionId?.();
        const compaction = globalThis[Symbol.for("qwen.radiance.compaction.progress")]?.get(sessionKey);
        const compactionTokens = compaction?.getContextTokens?.();
        const modelContextWindow = state.model?.contextWindow;
        const contextUsage = Number.isSafeInteger(compactionTokens) && compactionTokens >= 0 &&
            Number.isSafeInteger(modelContextWindow) && modelContextWindow > 0
            ? { tokens: compactionTokens, contextWindow: modelContextWindow,
                percent: compactionTokens / modelContextWindow * 100 }
            : this.session.getContextUsage();
"""

PREFILL_CONTEXT_OLD = LIVE_CONTEXT_NEW
PREFILL_CONTEXT_NEW = b"""        // Measured live request usage is display-only and scoped to this session.
        // A prompt's size is known before its KV state has finished prefilling.
        const sessionKey = this.session.sessionManager.getSessionFile?.() ??
            this.session.sessionManager.getSessionId?.();
        const compaction = globalThis[Symbol.for("qwen.radiance.compaction.progress")]?.get(sessionKey);
        const compactionTokens = compaction?.getContextTokens?.();
        const requestContext = globalThis[Symbol.for("qwen.radiance.request.context")]?.get(sessionKey);
        const liveTokens = compactionTokens ?? requestContext?.getContextTokens?.();
        const modelContextWindow = state.model?.contextWindow;
        const contextUsage = Number.isSafeInteger(liveTokens) && liveTokens >= 0 &&
            Number.isSafeInteger(modelContextWindow) && modelContextWindow > 0
            ? { tokens: liveTokens, contextWindow: modelContextWindow,
                percent: liveTokens / modelContextWindow * 100 }
            : this.session.getContextUsage();
"""

TELEMETRY_SPACING_REPLACEMENTS = (
    (
        b'sanitizeStatusText(cacheResidencyStatus)',
        b'sanitizeStatusText(cacheResidencyStatus, true)',
    ),
    (
        b'sanitizeStatusText(gpuTemperatureStatus)',
        b'sanitizeStatusText(gpuTemperatureStatus, true)',
    ),
)

INLINE_TEMPERATURE_REPLACEMENTS = (
    (
        b"""        // Build stats line
        const statsParts = [];
""",
        b"""        // Build stats line. The GPU monitor is an inline status: extensions
        // publish it through the ordinary status API while the footer keeps it
        // alongside the counters instead of allocating a permanent extra row.
        const extensionStatuses = this.footerData.getExtensionStatuses();
        const gpuTemperatureStatus = extensionStatuses.get("qwen-gpu-temperature");
        const statsParts = [];
""",
    ),
    (
        b"""        statsParts.push(contextPercentStr);
        if (areExperimentalFeaturesEnabled()) {
""",
        b"""        statsParts.push(contextPercentStr);
        if (typeof gpuTemperatureStatus === "string" && gpuTemperatureStatus.trim().length > 0) {
            statsParts.push(sanitizeStatusText(gpuTemperatureStatus));
        }
        if (areExperimentalFeaturesEnabled()) {
""",
    ),
)

HIDE_INLINE_TEMPERATURE = b"""        // qwen-gpu-temperature was consumed inline above.
        const sortedStatuses = Array.from(extensionStatuses.entries())
            .filter(([key]) => key !== "qwen-gpu-temperature")
"""

RESTORE_USAGE_AFTER_TEMPERATURE = (
    b"""        if (typeof gpuTemperatureStatus === "string" && gpuTemperatureStatus.trim().length > 0) {
            statsParts.push(sanitizeStatusText(gpuTemperatureStatus));
        }
""",
    b"""        if (typeof gpuTemperatureStatus === "string" && gpuTemperatureStatus.trim().length > 0) {
            statsParts.push(sanitizeStatusText(gpuTemperatureStatus));
        }
        statsParts.push(...usageParts);
""",
)

INLINE_CACHE_REPLACEMENTS = (
    (
        b'        const gpuTemperatureStatus = extensionStatuses.get("qwen-gpu-temperature");\n',
        (
            b'        const gpuTemperatureStatus = extensionStatuses.get("qwen-gpu-temperature");\n'
            b'        const cacheResidencyStatus = extensionStatuses.get("qwen-cache-residency");\n'
        ),
    ),
    (
        b"        statsParts.push(contextPercentStr);\n",
        b"""        statsParts.push(contextPercentStr);
        if (typeof cacheResidencyStatus === "string" && cacheResidencyStatus.trim().length > 0) {
            statsParts.push(sanitizeStatusText(cacheResidencyStatus));
        }
""",
    ),
)

HIDE_INLINE_TELEMETRY = b"""            .filter(([key]) => key !== "qwen-gpu-temperature" && key !== "qwen-cache-residency")
"""

CACHE_SEPARATOR_REPLACEMENT = (
    b"            statsParts.push(sanitizeStatusText(cacheResidencyStatus));\n",
    b'            statsParts.push("\xc2\xb7", sanitizeStatusText(cacheResidencyStatus));\n',
)

TELEMETRY_GROUP_SEPARATOR_REPLACEMENTS = (
    (
        b'            statsParts.push("\xc2\xb7", sanitizeStatusText(cacheResidencyStatus));\n',
        b'            statsParts.push("\xe2\x80\xa2", sanitizeStatusText(cacheResidencyStatus));\n',
    ),
    (
        b"            statsParts.push(sanitizeStatusText(gpuTemperatureStatus));\n",
        b'            statsParts.push("\xe2\x80\xa2", sanitizeStatusText(gpuTemperatureStatus));\n',
    ),
)

TELEMETRY_SEPARATOR_REPLACEMENTS = (
    (
        b'            statsParts.push("\xe2\x80\xa2", sanitizeStatusText(cacheResidencyStatus, true));\n',
        b'            statsParts.push("\xc2\xb7", sanitizeStatusText(cacheResidencyStatus, true));\n',
    ),
    (
        b'            statsParts.push("\xe2\x80\xa2", sanitizeStatusText(gpuTemperatureStatus, true));\n',
        b'            statsParts.push("\xc2\xb7", sanitizeStatusText(gpuTemperatureStatus, true));\n',
    ),
)

COLLECT_TELEMETRY_REPLACEMENT = (
    b"""        if (typeof cacheResidencyStatus === \"string\" && cacheResidencyStatus.trim().length > 0) {
            statsParts.push(\"\xc2\xb7\", sanitizeStatusText(cacheResidencyStatus, true));
        }
        if (typeof gpuTemperatureStatus === \"string\" && gpuTemperatureStatus.trim().length > 0) {
            statsParts.push(\"\xc2\xb7\", sanitizeStatusText(gpuTemperatureStatus, true));
        }
""",
    b"""        const radiance = state.model?.provider === \"qwen-r9700\";
        const telemetryParts = [];
        if (typeof cacheResidencyStatus === \"string\" && cacheResidencyStatus.trim().length > 0) {
            telemetryParts.push(sanitizeStatusText(cacheResidencyStatus, true));
        }
        if (typeof gpuTemperatureStatus === \"string\" && gpuTemperatureStatus.trim().length > 0) {
            telemetryParts.push(sanitizeStatusText(gpuTemperatureStatus, true));
        }
        if (!radiance) {
            for (const status of telemetryParts) statsParts.push(\"\xc2\xb7\", status);
        }
""",
)

RADIANCE_TELEMETRY_ROWS = b"""        if (radiance) {
            const telemetry = telemetryParts.map((part) => theme.fg(\"dim\", part)).join(\" \xc2\xb7 \");
            const rows = [[workspace, styledStats].join(\" \xc2\xb7 \"), telemetry, modelParts.join(\" \xc2\xb7 \")];
            return rows.flatMap((row) => wrapTextWithAnsi(row, footerWidth));
        }
"""

RADIANCE_FLOWING_ROWS = b"""        if (radiance) {
            const telemetry = telemetryParts.map((part) => theme.fg(\"dim\", part));
            const prefix = [workspace, styledStats, ...telemetry]
                .filter((part) => part.length > 0).join(\" \xc2\xb7 \") + \" \xc2\xb7\";
            const beforeName = providerTag ? `${prefix} ${theme.fg(\"dim\", sanitizeStatusText(providerTag))}` : prefix;
            const rows = wrapTextWithAnsi(beforeName, footerWidth);
            const last = rows.pop();
            const name = sanitizeStatusText(modelName);
            const remaining = footerWidth - visibleWidth(last) - 1;
            // The model can use the rest of the current row even when its whole name would fit on a new row.
            const head = remaining > 0 && visibleWidth(name) > remaining ? sliceByColumn(name, 0, remaining, true) : \"\";
            if (head) rows.push(`${last} ${theme.fg(\"dim\", head)}`);
            const ending = [theme.fg(\"dim\", name.slice(head.length) + thinkingStatus), ...statuses].join(\" \xc2\xb7 \");
            return rows.concat(wrapTextWithAnsi(head ? ending : `${last} ${ending}`, footerWidth));
        }
"""


SHARED_RADIANCE_FOOTER_REPLACEMENTS = (
    (
        b'        const cacheResidencyStatus = extensionStatuses.get("qwen-cache-residency");\n',
        b'''        const qwen4 = state.model?.provider === "qwen4-r9700";
        const cacheResidencyStatus = extensionStatuses.get(qwen4 ? "qwen4-cache-residency" : "qwen-cache-residency");
''',
    ),
    (
        b'        const radiance = state.model?.provider === "qwen-r9700";\n',
        b'        const radiance = qwen4 || state.model?.provider === "qwen-r9700";\n',
    ),
    (
        b'            .filter(([key]) => key !== "qwen-gpu-temperature" && key !== "qwen-cache-residency")\n',
        b'''            .filter(([key]) => key !== "qwen-gpu-temperature" && key !== "qwen-cache-residency" &&
                key !== "qwen4-cache-residency")
''',
    ),
    (
        b'''            const beforeName = providerTag ? `${prefix} ${theme.fg("dim", sanitizeStatusText(providerTag))}` : prefix;
            const rows = wrapTextWithAnsi(beforeName, footerWidth);
''',
        b'            const rows = wrapTextWithAnsi(prefix, footerWidth);\n',
    ),
)


SHARED_FOOTER_LAYOUT_REPLACEMENTS = (
    (
        b'''        const qwen4 = state.model?.provider === "qwen4-r9700";
        const cacheResidencyStatus = extensionStatuses.get(qwen4 ? "qwen4-cache-residency" : "qwen-cache-residency");
''',
        b'''        const provider = state.model?.provider;
        // Cache status is scoped to its publishing backend, including legacy keys.
        const legacyCacheKey = provider === "qwen-r9700" ? "qwen-cache-residency" :
            provider === "qwen4-r9700" ? "qwen4-cache-residency" : undefined;
        const cacheResidencyStatus = provider ? extensionStatuses.get(`${provider}-cache-residency`) ??
            extensionStatuses.get(legacyCacheKey) : undefined;
''',
    ),
    (
        b'''        const radiance = qwen4 || state.model?.provider === "qwen-r9700";
        const telemetryParts = [];
        if (typeof cacheResidencyStatus === "string" && cacheResidencyStatus.trim().length > 0) {
            telemetryParts.push(sanitizeStatusText(cacheResidencyStatus, true));
        }
        if (typeof gpuTemperatureStatus === "string" && gpuTemperatureStatus.trim().length > 0) {
            telemetryParts.push(sanitizeStatusText(gpuTemperatureStatus, true));
        }
        if (!radiance) {
            for (const status of telemetryParts) statsParts.push("\xc2\xb7", status);
        }
''',
        b'''        const telemetry = [];
        for (const status of [cacheResidencyStatus, gpuTemperatureStatus]) {
            if (typeof status === "string" && status.trim().length > 0) {
                telemetry.push(theme.fg("dim", sanitizeStatusText(status, true)));
            }
        }
''',
    ),
    (
        b'''        const modelName = getModelDisplayId(state.model) || "no-model";
        const providerTag = this.footerData.getAvailableProviderCount() > 1 && state.model
            ? `(${state.model.provider})` : "";
        const model = providerTag ? `${providerTag} ${modelName}` : modelName;
''',
        b'''        const modelName = sanitizeStatusText(getModelDisplayId(state.model) || "no-model");
''',
    ),
    (
        b'''            .filter(([key]) => key !== "qwen-gpu-temperature" && key !== "qwen-cache-residency" &&
                key !== "qwen4-cache-residency")
''',
        b'''            .filter(([key]) => key !== "qwen-gpu-temperature" && !key.endsWith("-cache-residency"))
''',
    ),
    (
        b'''        if (radiance) {
            const telemetry = telemetryParts.map((part) => theme.fg("dim", part));
            const prefix = [workspace, styledStats, ...telemetry]
                .filter((part) => part.length > 0).join(" \xc2\xb7 ") + " \xc2\xb7";
            const rows = wrapTextWithAnsi(prefix, footerWidth);
            const last = rows.pop();
            const name = sanitizeStatusText(modelName);
            const remaining = footerWidth - visibleWidth(last) - 1;
            // The model can use the rest of the current row even when its whole name would fit on a new row.
            const head = remaining > 0 && visibleWidth(name) > remaining ? sliceByColumn(name, 0, remaining, true) : "";
            if (head) rows.push(`${last} ${theme.fg("dim", head)}`);
            const ending = [theme.fg("dim", name.slice(head.length) + thinkingStatus), ...statuses].join(" \xc2\xb7 ");
            return rows.concat(wrapTextWithAnsi(head ? ending : `${last} ${ending}`, footerWidth));
        }
        const modelParts = [theme.fg("dim", sanitizeStatusText(model) + thinkingStatus), ...statuses];
        const footer = [workspace, styledStats, ...modelParts]
            .filter((part) => part.length > 0).join(" \xc2\xb7 ");
        return wrapTextWithAnsi(footer, footerWidth);
''',
        b'''        const prefix = [workspace, styledStats, ...telemetry]
            .filter((part) => part.length > 0).join(" \xc2\xb7 ") + " \xc2\xb7";
        const rows = wrapTextWithAnsi(prefix, footerWidth);
        const last = rows.pop();
        const remaining = footerWidth - visibleWidth(last) - 1;
        // The model can use the rest of the current row even when its whole name would fit on a new row.
        const head = remaining > 0 && visibleWidth(modelName) > remaining ? sliceByColumn(modelName, 0, remaining, true) : "";
        if (head) rows.push(`${last} ${theme.fg("dim", head)}`);
        const ending = [theme.fg("dim", modelName.slice(head.length) + thinkingStatus), ...statuses].join(" \xc2\xb7 ");
        return rows.concat(wrapTextWithAnsi(head ? ending : `${last} ${ending}`, footerWidth));
''',
    ),
)
