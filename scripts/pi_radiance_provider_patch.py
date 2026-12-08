"""Pi adapter transforms for Radiance requests, observations and cache reuse."""

from dataclasses import dataclass


@dataclass(frozen=True)
class FilePatch:
    relative_path: str
    preimage_sha256: str
    old: bytes
    new: bytes


OPENAI_COMPLETIONS = "node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js"


RAW_TOKEN_IDS_PATCH = FilePatch(
    relative_path=OPENAI_COMPLETIONS,
    # Raw token IDs stay on a Symbol so extensions can inspect them without
    # serializing them in session JSON.
    preimage_sha256="5018a2afe129146c01b28b000a8af9d50b2e89108f23336410605be9ac6d067b",
    old=b"""                    continue;
                }
                // Fallback: some providers (e.g., Moonshot) return usage
""",
    new=(
        b"""                    continue;
                }
                if (choice.token_ids != null) {
                    if (
                        !Array.isArray(choice.token_ids) ||
"""
        b"                        !choice.token_ids.every((token) => "
        b"Number.isSafeInteger(token) && token >= 0)\n"
        b"""                    ) {
                        throw new Error("Provider returned malformed raw completion token IDs");
                    }
                    const rawTokenIdsKey = Symbol.for("qwen-r9700:raw-completion-token-ids:v1");
                    output[rawTokenIdsKey] ??= [];
                    output[rawTokenIdsKey].push(...choice.token_ids);
                }
                // Fallback: some providers (e.g., Moonshot) return usage
"""
    ),
)


OUTPUT_POLICY_PATCH = FilePatch(
    relative_path=OPENAI_COMPLETIONS,
    preimage_sha256="b551e9b55e51916cbc0598b2c4420cd2b41ea456bc603644f0db29ba737bd340",
    old=b"""            if (nextParams !== undefined) {
                params = nextParams;
            }
            const requestOptions = {
""",
    new=b"""            if (nextParams !== undefined) {
                params = nextParams;
            }
            if (model.provider === "qwen-r9700" && [
                "qwen3.8-27b-uncensored-mxfp4-public-snapshot-candidate",
                "qwen3.8-27b-uncensored-mxfp4-experimental",
            ].includes(model.id)) {
                // Radiance derives output space from the exact tokenized prompt.
                // Apply after payload hooks so ordinary/tool continuations and
                // native summaries cannot reintroduce fixed or estimated caps.
                params = { ...params };
                delete params.max_tokens;
                delete params.max_completion_tokens;
                delete params.thinking_token_budget;
            }
            const requestOptions = {
""",
)


# Capture fetch errors before the SDK can discard their cause.
FETCH_DIAGNOSTIC_PATCHES = (
    FilePatch(
        relative_path=OPENAI_COMPLETIONS,
        preimage_sha256="61da67f40360bbedd785f1bf1ec8280bf9a09d60791835bb387c30268ff0873f",
        old=b'import OpenAI from "openai";\n',
        new=b'import OpenAI from "openai";\nimport { createTransportDiagnostics, TRANSPORT_ERROR } from "./qwen-transport-diagnostics.mjs";\n',
    ),
    FilePatch(
        relative_path=OPENAI_COMPLETIONS,
        preimage_sha256="911eacd1d3949153bdea0f050f55f08f1bdfe66bc5821c0bef24e1cead7d8ff7",
        old=b'        try {\n            const apiKey = getClientApiKey(',
        new=b'        const transport = model.provider === "qwen-r9700"\n            ? createTransportDiagnostics({ fetch: options?.fetch, signal: options?.signal }) : undefined;\n        try {\n            const apiKey = getClientApiKey(',
    ),
    FilePatch(
        relative_path=OPENAI_COMPLETIONS,
        preimage_sha256="23be192f390af56854c03209a597eddd23f9b54249334733c691d7fe3c3fe16f",
        old=b'const client = createClient(model, context, apiKey, options?.headers, options?.fetch, cacheSessionId, compat);',
        new=b'const client = createClient(model, context, apiKey, options?.headers, transport?.fetch ?? options?.fetch, cacheSessionId, compat);',
    ),
    FilePatch(
        relative_path=OPENAI_COMPLETIONS,
        preimage_sha256="9834daf75868e671bc75cc1e641fd9c574e4224c8b84bf215466287d2855284a",
        old=b'            output.errorMessage = formatProviderError(normalizeProviderError(error));\n',
        new=b'            output.errorMessage = formatProviderError(normalizeProviderError(error));\n            const transportFailure = transport?.failure(error);\n            if (transportFailure) output[TRANSPORT_ERROR] = transportFailure;\n',
    ),
)


# Record request conversion, wire payload and assembled output for lineage.
LINEAGE_PATCHES = (
    FilePatch(
        relative_path=OPENAI_COMPLETIONS,
        preimage_sha256='bc3c689ca705d161abe7f445c976a1bd0be33d19d3edda60b554a99a4b097273',
        old=b'import { createTransportDiagnostics, TRANSPORT_ERROR } from "./qwen-transport-diagnostics.mjs";\n',
        new=b'import { createTransportDiagnostics, TRANSPORT_ERROR } from "./qwen-transport-diagnostics.mjs";\nimport { createPrefixLineage } from "./qwen-prefix-lineage.mjs";\n',
    ),
    FilePatch(
        relative_path=OPENAI_COMPLETIONS,
        preimage_sha256='fd2c64e7d825241ec31a9cee364e73ed18e70a8b1d57b4b63bb2d4ef5f115413',
        old=b'        const transport = model.provider === "qwen-r9700"\n            ? createTransportDiagnostics({ fetch: options?.fetch, signal: options?.signal }) : undefined;\n',
        new=b'        const transport = model.provider === "qwen-r9700"\n            ? createTransportDiagnostics({ fetch: options?.fetch, signal: options?.signal }) : undefined;\n        const prefixLineage = model.provider === "qwen-r9700"\n            ? createPrefixLineage({ context, sessionId: options?.sessionId, fetch: transport?.fetch ?? options?.fetch }) : undefined;\n',
    ),
    FilePatch(
        relative_path=OPENAI_COMPLETIONS,
        preimage_sha256='fcec9df175122a5c867cb85b0200117733b246165a64d8a2470171cdebbfbecf',
        old=b'const client = createClient(model, context, apiKey, options?.headers, transport?.fetch ?? options?.fetch, cacheSessionId, compat);',
        new=b'const client = createClient(model, context, apiKey, options?.headers, prefixLineage?.fetch ?? transport?.fetch ?? options?.fetch, cacheSessionId, compat);',
    ),
    FilePatch(
        relative_path=OPENAI_COMPLETIONS,
        preimage_sha256='f328bcb7d42007b837d1374d8b3aa64a6e558bf1b8619b696a4aadf1f3e18d48',
        old=b'            let params = buildParams(model, context, options, compat, cacheRetention, grammarToolInputProperties);\n',
        new=b'            let params = buildParams(model, context, options, compat, cacheRetention, grammarToolInputProperties);\n            prefixLineage?.converted(params);\n',
    ),
    FilePatch(
        relative_path=OPENAI_COMPLETIONS,
        preimage_sha256='7cdc1fe0c27771b4931b1881ffdcd64524c38540a511dd64ff306cd68bc572a8',
        old=b'            const { data: openaiStream, response } = await retryProviderRequest(',
        new=b'            prefixLineage?.wire(params);\n            const { data: openaiStream, response } = await retryProviderRequest(',
    ),
    FilePatch(
        relative_path=OPENAI_COMPLETIONS,
        preimage_sha256='cbf8fa0464316a94e531dcaea80448d1be5332619ef3687b5c90c7b3bc889223',
        old=b'                const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;\n',
        new=b'                prefixLineage?.responseId(chunk.id);\n                const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;\n',
    ),
    FilePatch(
        relative_path=OPENAI_COMPLETIONS,
        preimage_sha256='3c546d21ebc5cab65374085980bf76c6cdf13c2940f249e68120739f6383329c',
        old=b'            stream.push({ type: "done", reason: output.stopReason, message: output });\n',
        new=b'            prefixLineage?.assembled(output, true);\n            stream.push({ type: "done", reason: output.stopReason, message: output });\n',
    ),
    FilePatch(
        relative_path=OPENAI_COMPLETIONS,
        preimage_sha256='b73c46ec4a90868fb7080956d6ac93b115a9ae336e82282552c055b4d30f157b',
        old=b'            stream.push({ type: "error", reason: output.stopReason, error: output });\n',
        new=b'            prefixLineage?.assembled(output, false);\n            stream.push({ type: "error", reason: output.stopReason, error: output });\n',
    ),
)


# Preserve useful interrupted Qwen output in request history without promoting
# aborted attempts to successful turns or replaying tool calls that never ran.
ABORTED_CONTEXT_PATCHES = (
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-ai/dist/api/transform-messages.js",
        preimage_sha256="e51975857b2fefa7e9cc108850ddab5a2fd1753a399f3cde00d76cd700ce6d10",
        old=b"""            // Skip errored/aborted assistant messages entirely.
            // These are incomplete turns that shouldn't be replayed:
            // - May have partial content (reasoning without message, incomplete tool calls)
            // - Replaying them can cause API errors (e.g., OpenAI "reasoning without following item")
            // - The model should retry from the last valid state
            const assistantMsg = msg;
            if (assistantMsg.stopReason === "error" || assistantMsg.stopReason === "aborted") {
                continue;
            }
            // Track tool calls from this assistant message
            const toolCalls = assistantMsg.content.filter((b) => b.type === "toolCall");
""",
        new=b"""            // Same-model Qwen interruptions retain useful reasoning and prose.
            // Errors and other providers keep the normal discard policy.
            const assistantMsg = msg;
            const retainInterrupted = assistantMsg.stopReason === "aborted" &&
                model.provider === "qwen-r9700" && model.api === "openai-completions" && [
                    "qwen3.8-27b-uncensored-mxfp4-public-snapshot-candidate",
                    "qwen3.8-27b-uncensored-mxfp4-experimental",
                ].includes(model.id) && assistantMsg.provider === model.provider &&
                assistantMsg.model === model.id && assistantMsg.api === model.api;
            if (assistantMsg.stopReason === "error" ||
                (assistantMsg.stopReason === "aborted" && !retainInterrupted)) {
                continue;
            }
            // A request-only copy retains prose/reasoning while leaving the
            // saved abort status intact. Unexecuted tools are never replayed.
            const retained = retainInterrupted ? {
                ...assistantMsg,
                content: assistantMsg.content.flatMap((block) => {
                    if (block.type === "text" && typeof block.text === "string" && block.text.trim()) return [block];
                    if (block.type === "thinking" && !block.redacted &&
                        typeof block.thinking === "string" && block.thinking.trim()) {
                        return [{ ...block, thinkingSignature: "reasoning_content" }];
                    }
                    return [];
                }),
            } : msg;
            if (retainInterrupted && retained.content.length === 0) continue;
            // Track tool calls from this assistant message
            const toolCalls = retained.content.filter((b) => b.type === "toolCall");
""",
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-ai/dist/api/transform-messages.js",
        preimage_sha256="54a33eb76eecbdd83239b6a4f0dab71153df65574ff5266abc47027ef6da8f9f",
        old=b"""            result.push(msg);
        }
        else if (msg.role === "toolResult") {
""",
        new=b"""            result.push(retained);
        }
        else if (msg.role === "toolResult") {
""",
    ),
    FilePatch(
        relative_path=OPENAI_COMPLETIONS,
        preimage_sha256="ce44c329e709e1eab50794c1314a6c72a4466f71fbdbc465badc63e47a1cb6f3",
        old=b"""            if (!hasContent && !assistantMsg.tool_calls) {
                continue;
            }
""",
        new=b"""            const hasInterruptedReasoning = msg.stopReason === "aborted" &&
                model.provider === "qwen-r9700" && [
                    "qwen3.8-27b-uncensored-mxfp4-public-snapshot-candidate",
                    "qwen3.8-27b-uncensored-mxfp4-experimental",
                ].includes(model.id) && typeof assistantMsg.reasoning_content === "string" &&
                assistantMsg.reasoning_content.trim().length > 0;
            if (!hasContent && !assistantMsg.tool_calls && !hasInterruptedReasoning) {
                continue;
            }
""",
    ),
)


# Export the existing provider serialization for the idle cache check without
# constructing a client, executing hooks, or registering a request timeline.
CACHE_REUSE_PROJECTION_PATCHES = (
    FilePatch(
        relative_path=OPENAI_COMPLETIONS,
        preimage_sha256="918c795038a571d4e0d8f99fa0bf4e3d6fab289ec28514ce431e00917de70a5f",
        old=b"""export const streamSimple = (model, context, options) => {
    getClientApiKey(model.provider, options?.apiKey, options?.headers);
    const base = buildBaseOptions(model, context, options, options?.apiKey);
    const clampedReasoning = options?.reasoning ? clampThinkingLevel(model, options.reasoning) : undefined;
    const reasoningEffort = clampedReasoning === "off" ? undefined : clampedReasoning;
    const toolChoice = options?.toolChoice;
    return stream(model, context, {
        ...base,
        reasoningEffort,
        toolChoice,
        thinkingBudgets: options?.thinkingBudgets,
    });
};
""",
        new=b"""function simpleOpenAICompletionsOptions(model, context, options) {
    const base = buildBaseOptions(model, context, options, options?.apiKey);
    const clampedReasoning = options?.reasoning ? clampThinkingLevel(model, options.reasoning) : undefined;
    const reasoningEffort = clampedReasoning === "off" ? undefined : clampedReasoning;
    const toolChoice = options?.toolChoice;
    return {
        ...base,
        reasoningEffort,
        toolChoice,
        thinkingBudgets: options?.thinkingBudgets,
    };
}
export const streamSimple = (model, context, options) => {
    getClientApiKey(model.provider, options?.apiKey, options?.headers);
    return stream(model, context, simpleOpenAICompletionsOptions(model, context, options));
};
export const projectSimpleOpenAICompletions = (model, context, options) =>
    buildParams(model, context, simpleOpenAICompletionsOptions(model, context, options));
""",
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-ai/dist/api/openai-completions.lazy.js",
        preimage_sha256="a3d37d272ed600ddae2a9b05884e1c11c65487c1d8aa30d0b19ba571ffc7ea76",
        old=b'export const openAICompletionsApi = () => lazyApi(() => import("./openai-completions.js"));\n',
        new=b"""export const openAICompletionsApi = () => lazyApi(() => import("./openai-completions.js"));
export async function projectSimpleOpenAICompletions(model, context, options) {
    const { projectSimpleOpenAICompletions: project } = await import("./openai-completions.js");
    return project(model, context, options);
}
""",
    ),
)


# Observe the provider's actual work without changing the request payload.
TOOL_CYCLE_PROVIDER_PATCHES = (
    FilePatch(
        relative_path=OPENAI_COMPLETIONS,
        preimage_sha256="b14790bf4f3784f743f429090639d9f4071fce3509266af2b9da1bc4e2bcd663",
        old=b'        try {\n            const apiKey = getClientApiKey(',
        new=b"""        transport?.instrumentProvider(output, context);
        try {
            const apiKey = getClientApiKey(""",
    ),
    FilePatch(
        relative_path=OPENAI_COMPLETIONS,
        preimage_sha256="0d4130dcef76c3b01b6161b9688dca9f0dd477d27e88d538cdb175824db639c2",
        old=b'            let params = buildParams(',
        new=b'            transport?.mark("conversionStart");\n            let params = buildParams(',
    ),
    FilePatch(
        relative_path=OPENAI_COMPLETIONS,
        preimage_sha256="126fc9f941b1a0ad59ca1b4b425c73048ffd7f15941aa338354053f3916e511e",
        old=b'            prefixLineage?.converted(params);\n',
        new=b"""            transport?.mark("conversionEnd");
            prefixLineage?.converted(params);
            transport?.mark("payloadHooksStart");
""",
    ),
    FilePatch(
        relative_path=OPENAI_COMPLETIONS,
        preimage_sha256="af2b6d935a488db991d2501b2bc5fed2a3c444e2109b9d82fbe7e6a15371dcb6",
        old=b'            const nextParams = await options?.onPayload?.(params, model);\n',
        new=b"""            const nextParams = await options?.onPayload?.(params, model);
            transport?.mark("payloadHooksEnd");
""",
    ),
    FilePatch(
        relative_path=OPENAI_COMPLETIONS,
        preimage_sha256="c8b7d0b7aea98e186453a9c2046c64d6bbf27010b1e9bc449e366d1a31a8129c",
        old=b'            prefixLineage?.wire(params);\n',
        new=b"""            transport?.mark("wireObservationStart");
            prefixLineage?.wire(params);
            transport?.mark("sdkDispatch");
""",
    ),
    FilePatch(
        relative_path=OPENAI_COMPLETIONS,
        preimage_sha256="59cbe5540c75007786284ec9601a92ed38d3facab350b5706f3edd1370eafc9a",
        old=b'            await options?.onResponse?.({ status: response.status, headers: headersToRecord(response.headers) }, model);\n',
        new=b"""            transport?.mark("responseHookStart");
            await options?.onResponse?.({ status: response.status, headers: headersToRecord(response.headers) }, model);
            transport?.mark("responseHookEnd");
""",
    ),
    FilePatch(
        relative_path=OPENAI_COMPLETIONS,
        preimage_sha256="300580e6adcb7cfe8f39306c1e79ee4dcd1afc5f18dfe0961907d7ca7c9d0b91",
        old=b"""                prefixLineage?.responseId(chunk.id);
                const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
""",
        new=b"""                prefixLineage?.responseId(chunk.id);
                const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
                transport?.chunk(choice);
""",
    ),
    FilePatch(
        relative_path=OPENAI_COMPLETIONS,
        preimage_sha256="332f94c466d26ba820af76c38666c5e8b8ec038200fa2f5436f3106871757380",
        old=b"""                            if (toolCall.function?.arguments) {
                                delta = toolCall.function.arguments;
                                block.partialArgs = (block.partialArgs ?? "") + toolCall.function.arguments;
                                block.arguments = parseStreamingJson(block.partialArgs);
                            }
                            else if (toolCall.custom?.input) {
                                const nextInput = getCustomToolCallInput(block) + toolCall.custom.input;
                                delta = appendCustomToolCallInput(block, nextInput, false) ?? "";
                            }
""",
        new=b"""                            if (toolCall.function?.arguments || toolCall.custom?.input) {
                                const parseStartedAt = transport?.clock();
                                try {
                                    if (toolCall.function?.arguments) {
                                        delta = toolCall.function.arguments;
                                        block.partialArgs = (block.partialArgs ?? "") + toolCall.function.arguments;
                                        block.arguments = parseStreamingJson(block.partialArgs);
                                    }
                                    else {
                                        const nextInput = getCustomToolCallInput(block) + toolCall.custom.input;
                                        delta = appendCustomToolCallInput(block, nextInput, false) ?? "";
                                    }
                                }
                                finally {
                                    transport?.argumentParse(parseStartedAt);
                                }
                            }
""",
    ),
    FilePatch(
        relative_path=OPENAI_COMPLETIONS,
        preimage_sha256="b043a77a4da51e94bd048ab23918a83d23d9c172263f5bf0b0e41ceab377dd01",
        old=b"""            for (const block of blocks) {
                finishBlock(block);
            }
""",
        new=b"""            transport?.mark("streamReadEnd");
            for (const block of blocks) {
                const parseStartedAt = block.type === "toolCall" ? transport?.clock() : undefined;
                let accepted = false;
                try {
                    finishBlock(block);
                    accepted = true;
                }
                finally {
                    if (parseStartedAt !== undefined) transport.argumentParse(parseStartedAt, true, accepted);
                }
            }
            transport?.mark("responseAssemblyEnd");
""",
    ),
    FilePatch(
        relative_path=OPENAI_COMPLETIONS,
        preimage_sha256="4da0d8fef7ea48f55c77816e660cc235fd422a091cb296f9de20c052cac03a71",
        old=b'            prefixLineage?.assembled(output, true);\n',
        new=b"""            prefixLineage?.assembled(output, true);
            transport?.finishProvider(output);
""",
    ),
    FilePatch(
        relative_path=OPENAI_COMPLETIONS,
        preimage_sha256="65182a424cf3b4d9b8fd633d79530878446cd96a20b2a7b70106f131e48204af",
        old=b'            prefixLineage?.assembled(output, false);\n',
        new=b"""            prefixLineage?.assembled(output, false);
            transport?.finishProvider(output);
""",
    ),
    FilePatch(
        relative_path=OPENAI_COMPLETIONS,
        preimage_sha256="cf9c7f266aede99f92610b44fafa43f04f3cf3803c0e8bc59e47d416a936f609",
        old=b'            transport?.mark("payloadHooksStart");\n',
        new=b'            transport?.mark("payloadHooksStart");\n            transport?.bindPayload(params);\n',
    ),
    FilePatch(
        relative_path=OPENAI_COMPLETIONS,
        preimage_sha256="1fae4a93e83e090a918351e7a0ebcf6d0568421dc5c9b998a0e0c6d225308746",
        old=b'            transport?.mark("sdkDispatch");\n',
        new=b'            transport?.trackToolPrefill(params);\n            transport?.mark("sdkDispatch");\n',
    ),
    FilePatch(
        relative_path=OPENAI_COMPLETIONS,
        preimage_sha256="d9e926d73c807e97680f07325e09f4d5716808404738dcaae4a73bf769ae01cc",
        old=b'                prefixLineage?.responseId(chunk.id);\n',
        new=b'                transport?.observeToolPrefill(output, chunk);\n                prefixLineage?.responseId(chunk.id);\n',
    ),
)


TOOL_ARGUMENT_PREVIEW = FilePatch(
    relative_path=OPENAI_COMPLETIONS,
    preimage_sha256="aebac0d3f58f89f69a75ccf65a584ae6d442e5be226bd8e46b129a6f9b9b75ed",
    old=b"""                                const parseStartedAt = transport?.clock();
                                try {
                                    if (toolCall.function?.arguments) {
                                        delta = toolCall.function.arguments;
                                        block.partialArgs = (block.partialArgs ?? "") + toolCall.function.arguments;
                                        block.arguments = parseStreamingJson(block.partialArgs);
                                    }
""",
    new=b"""                                let parseStartedAt = transport?.clock();
                                try {
                                    if (toolCall.function?.arguments) {
                                        delta = toolCall.function.arguments;
                                        block.partialArgs = (block.partialArgs ?? "") + toolCall.function.arguments;
                                        // Keep every raw delta and validate the complete arguments in finishBlock.
                                        if (!transport || transport.previewToolArguments(block, parseStartedAt)) {
                                            block.arguments = parseStreamingJson(block.partialArgs);
                                        } else {
                                            parseStartedAt = undefined;
                                        }
                                    }
""",
)
TOOL_ARGUMENT_PREVIEW_TIMING = FilePatch(
    relative_path=OPENAI_COMPLETIONS,
    preimage_sha256="be5be17066db59baef5160d6472a3cb1c93a14d4392fdd00aca1c0fd9de2d5aa",
    old=b"""                                    transport?.argumentParse(parseStartedAt);
""",
    new=b"""                                    if (parseStartedAt !== undefined) transport.argumentParse(parseStartedAt);
""",
)


# Publish generated block counts after processing the matching content deltas.
GENERATED_BLOCK_PATCHES = (
    FilePatch(
        relative_path=OPENAI_COMPLETIONS,
        preimage_sha256="62b9d63b030744de1c14b9edadc4014dec4194076092a64863be3f3f5f30cccb",
        old=b"""                    if (chunk.usage) {
                        stream.push({ type: "usage_update", partial: output });
                    }
                    continue;
""",
        new=b"""                    if (chunk.usage) {
                        stream.push(transport?.generatedBlockUsageUpdate?.(output, chunk) ??
                            { type: "usage_update", partial: output });
                    }
                    continue;
""",
    ),
    FilePatch(
        relative_path=OPENAI_COMPLETIONS,
        preimage_sha256="4e42e92c8775a4efe54b4fe5277dbbcc4412b836dfee16bc9c5c2f0d3865302a",
        old=b"""                }
            }
            transport?.mark("streamReadEnd");
""",
        new=b"""                }
                const blockUsageUpdate = transport?.generatedBlockUsageUpdate?.(output, chunk);
                if (blockUsageUpdate) stream.push(blockUsageUpdate);
            }
            transport?.mark("streamReadEnd");
""",
    ),
)


BUFFERED_ARGUMENT_DISPLAY = FilePatch(
    relative_path=OPENAI_COMPLETIONS,
    preimage_sha256="6975a27462f7d92664f2b10584b0b5f3b6623f6d7230ba880b89be17b012bf35",
    old=b"""                const blockUsageUpdate = transport?.generatedBlockUsageUpdate?.(output, chunk);
                if (blockUsageUpdate) stream.push(blockUsageUpdate);
""",
    new=b"""                const blockUsageUpdate = transport?.generatedBlockUsageUpdate?.(output, chunk);
                if (blockUsageUpdate) stream.push(blockUsageUpdate);
                const toolPreview = transport?.toolArgumentPreviewUpdate?.(output, chunk, toolCallBlocksByIndex);
                if (toolPreview) stream.push(toolPreview);
""",
)


GENERATED_TOOL_BLOCK_PATCHES = (
    FilePatch(
        relative_path=OPENAI_COMPLETIONS,
        preimage_sha256="12d3cd24aa13a0a9c876013c57546fff53ac03909f5f4f5477379dd206fe85a1",
        old=b'stream.push(transport?.generatedBlockUsageUpdate?.(output, chunk) ??',
        new=b'stream.push(transport?.generatedBlockUsageUpdate?.(output, chunk, toolCallBlocksByIndex) ??',
    ),
    FilePatch(
        relative_path=OPENAI_COMPLETIONS,
        preimage_sha256="e5bc565c60cb1a51c49f2829c8b7f08c0f40981b78b34b20942a8da7b85fbf1c",
        old=b'const blockUsageUpdate = transport?.generatedBlockUsageUpdate?.(output, chunk);',
        new=b'const blockUsageUpdate = transport?.generatedBlockUsageUpdate?.(output, chunk, toolCallBlocksByIndex);',
    ),
)


QUERY_PREFILL_PATCHES = (
    FilePatch(
        relative_path=OPENAI_COMPLETIONS,
        preimage_sha256="db0ecf36cde4a56628c28cfd393c64b5f1d51a04d7a637a7d9ce8ac2d1ae752f",
        old=b"            transport?.trackToolPrefill(params);\n",
        new=b"            transport?.trackToolPrefill(params);\n            transport?.trackQueryPrefill(params);\n",
    ),
    FilePatch(
        relative_path=OPENAI_COMPLETIONS,
        preimage_sha256="06bca1676a411cec2ac36a0766a3ec145279bda0d567f7573b655bdf69fb3a49",
        old=b"                transport?.observeToolPrefill(output, chunk);\n",
        new=b"                transport?.observeToolPrefill(output, chunk);\n                transport?.observeQueryPrefill(output, chunk);\n",
    ),
)


# Only terminal usage counts can account for all tokens on a stopped stream.
TERMINAL_OUTPUT_TOKENS = FilePatch(
    relative_path=OPENAI_COMPLETIONS,
    preimage_sha256="b5dd00d3dd5d24943831c554db1f6e5989086867cd388dabb774eff8a8bc4af9",
    old=b"                transport?.chunk(choice);\n",
    new=b"""                transport?.chunk(choice);
                if (model.provider === "qwen-r9700" && typeof chunk.id === "string" && chunk.id &&
                    chunk.id === output.responseId && Array.isArray(chunk.choices)) {
                    const terminalOutputTokens = Symbol.for("qwen-r9700:terminal-output-tokens:v1");
                    const terminalChoice = chunk.choices.length === 1 && choice?.index === 0 &&
                        ["stop", "length", "tool_calls"].includes(choice.finish_reason);
                    const finalUsage = chunk.choices.length === 0 && Object.hasOwn(output, terminalOutputTokens);
                    const count = chunk.usage?.completion_tokens;
                    const validCount = Number.isSafeInteger(count) && count >= 0;
                    if (terminalChoice || (finalUsage && validCount)) {
                        // Keep the matching terminal choice even if usage comes in the next frame.
                        Object.defineProperty(output, terminalOutputTokens, {
                            value: validCount ? count : undefined, configurable: true,
                        });
                    }
                }
""",
)


# Preserve cancellation during Qwen request setup. An unrelated provider
# failure can arrive while the signal is cancelled, so use the original
# reason object (or its direct wrapper) rather than comparing error text.
REQUEST_SETUP_CANCELLATION_PATCHES = (
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-ai/dist/api/lazy.js",
        preimage_sha256="4b8083fd71cbbe2ed01be00fc6ae9bc67f84aa7bf50ef815f7863e156a3e003c",
        old=b"""export function lazyStream(model, setup) {
    const outer = new AssistantMessageEventStream();
    setup()
        .then((inner) => forwardStream(outer, inner))
        .catch((error) => {
        const message = createSetupErrorMessage(model, error);
        outer.push({ type: "error", reason: "error", error: message });
        outer.end(message);
    });
""",
        new=b"""export function lazyStream(model, setup, signal) {
    const outer = new AssistantMessageEventStream();
    setup()
        .then((inner) => forwardStream(outer, inner))
        .catch((error) => {
        const message = createSetupErrorMessage(model, error);
        if (signal?.aborted && (error === signal.reason || error?.cause === signal.reason)) {
            message.stopReason = "aborted";
            message.errorMessage = "Operation aborted";
        }
        outer.push({ type: "error", reason: message.stopReason, error: message });
        outer.end(message);
    });
""",
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/core/model-runtime.js",
        preimage_sha256="f1d32af458229981db68d587df88d10bce7317f4e4916cd0f04b803d7b64f091",
        old=b"""    streamSimple(model, context, options) {
        return lazyStream(model, async () => {
            const prepared = await this.prepareRequest(model, options);
            return prepared.provider.streamSimple(prepared.model, context, prepared.options);
        });
    }
""",
        new=b"""    streamSimple(model, context, options) {
        return lazyStream(model, async () => {
            const prepared = await this.prepareRequest(model, options);
            return prepared.provider.streamSimple(prepared.model, context, prepared.options);
        }, model.provider === "qwen-r9700" ? options?.signal : undefined);
    }
""",
    ),
    FilePatch(
        relative_path="node_modules/@earendil-works/pi-coding-agent/dist/core/provider-composer.js",
        preimage_sha256="0aa496b035f94f82d09f779e60e30c26e4391b0c5c5f2b1a314c134874b2b174",
        old=b"""            ? api.streamSimple(model, context, options)
            : api.stream(model, context, options);
    });
    const provider = {
""",
        new=b"""            ? api.streamSimple(model, context, options)
            : api.stream(model, context, options);
    }, model.provider === "qwen-r9700" ? options?.signal : undefined);
    const provider = {
""",
    ),
)


RESPONSE_MEASUREMENT_PATCHES = (
    FilePatch(
        relative_path=OPENAI_COMPLETIONS,
        preimage_sha256="0aa52dc73d7dd09f40f3c8c949cd4dbcc55792f443a42b468c385b22bb601bbf",
        old=b'''        const transport = model.provider === "qwen-r9700"
            ? createTransportDiagnostics({ fetch: options?.fetch, signal: options?.signal }) : undefined;
''',
        new=b'''        const transport = createTransportDiagnostics({ fetch: options?.fetch, signal: options?.signal,
            allowWholePromptToolPrefill: model.provider === "qwen-r9700",
            retryLocalConnect: model.provider === "qwen-r9700" });
''',
    ),
    FilePatch(
        relative_path=OPENAI_COMPLETIONS,
        preimage_sha256="a27a042c1238c31ed6ef48d079d865eb23522d63025ab8e0e859609e8fcdd4d2",
        old=b'''                if (model.provider === "qwen-r9700" && typeof chunk.id === "string" && chunk.id &&
''',
        new=b'''                if (typeof chunk.id === "string" && chunk.id &&
''',
    ),
    FilePatch(
        relative_path=OPENAI_COMPLETIONS,
        preimage_sha256="2da04513646fddc324bc7495047af49afa6bb6a6095fded01d151c69499086ba",
        old=b"                transport?.chunk(choice);\n",
        new=b"                transport?.chunk(choice, output, chunk);\n",
    ),
)

SPARSE_USAGE_PATCHES = (
    FilePatch(OPENAI_COMPLETIONS, "789808cdb55dd1b1cff75f6a00c8609b70b5fe179222d73bf3e97c60191a563c",
              b"parseChunkUsage(chunk.usage, model);", b"parseChunkUsage(chunk.usage, model, output.usage);"),
    FilePatch(OPENAI_COMPLETIONS, "65f42115ae506f52919ff98bd825a60368e7be44143b03961908450baff313d3",
              b"parseChunkUsage(choice.usage, model);", b"parseChunkUsage(choice.usage, model, output.usage);"),
    FilePatch(OPENAI_COMPLETIONS, "48f7253933b70f03256ab558d03443edd51eb0cc6f894e19d020a70271bd33ec",
              b'''function parseChunkUsage(rawUsage, model) {
    const promptTokens = rawUsage.prompt_tokens || 0;
    const cacheReadTokens = rawUsage.prompt_tokens_details?.cached_tokens ?? rawUsage.prompt_cache_hit_tokens ?? 0;
    const cacheWriteTokens = rawUsage.prompt_tokens_details?.cache_write_tokens || 0;
''',
              b'''function parseChunkUsage(rawUsage, model, previous) {
    const previousPrompt = previous.input + previous.cacheRead + previous.cacheWrite;
    const promptTokens = rawUsage.prompt_tokens ?? previousPrompt;
    const samePrompt = promptTokens === previousPrompt;
    const cacheReadTokens = rawUsage.prompt_tokens_details?.cached_tokens ?? rawUsage.prompt_cache_hit_tokens ??
        (samePrompt ? previous.cacheRead : 0);
    const cacheWriteTokens = rawUsage.prompt_tokens_details?.cache_write_tokens ?? (samePrompt ? previous.cacheWrite : 0);
'''),
)

# Every adapter preimage authenticates the transforms in this order.
PROVIDER_HOOK_PATCHES = (
    *FETCH_DIAGNOSTIC_PATCHES,
    *LINEAGE_PATCHES,
    *ABORTED_CONTEXT_PATCHES,
    *CACHE_REUSE_PROJECTION_PATCHES,
    *TOOL_CYCLE_PROVIDER_PATCHES,
    TOOL_ARGUMENT_PREVIEW,
    TOOL_ARGUMENT_PREVIEW_TIMING,
    *GENERATED_BLOCK_PATCHES,
    BUFFERED_ARGUMENT_DISPLAY,
    *GENERATED_TOOL_BLOCK_PATCHES,
    *QUERY_PREFILL_PATCHES,
    TERMINAL_OUTPUT_TOKENS,
    *REQUEST_SETUP_CANCELLATION_PATCHES,
    *RESPONSE_MEASUREMENT_PATCHES,
    *SPARSE_USAGE_PATCHES,
    FilePatch(
        relative_path=OPENAI_COMPLETIONS,
        preimage_sha256="344889f92433b30e2f4e3dd3fbed1baf2398e692f371dea6835070827ad12264",
        old=b"                transport?.chunk(choice, output, chunk);\n",
        new=b"""                transport?.chunk(choice, output, chunk);
                if (params.return_progress === true && chunk.prompt_progress) {
                    const progressUpdate = transport?.promptProgressUpdate(output, chunk, choice);
                    if (progressUpdate) stream.push(progressUpdate);
                }
""",
    ),
)

# The usage verifier reverses just these later edits to the completions adapter.
TRANSPORT_PATCHES = tuple(
    patch for patch in PROVIDER_HOOK_PATCHES if patch.relative_path == OPENAI_COMPLETIONS
)

RUNTIME_HELPERS = (
    (FETCH_DIAGNOSTIC_PATCHES[0], "qwen-transport-diagnostics.mjs", "transport diagnostic"),
    (LINEAGE_PATCHES[0], "qwen-prefix-lineage.mjs", "prefix lineage"),
)
