// Static imports let Pi's extension loader resolve its own exact package aliases.
// Keep the core adapter dependency-injected so its failure paths run in node:test.
import { convertToLlm } from "@earendil-works/pi-coding-agent";
import * as piAi from "@earendil-works/pi-ai";
import * as piCompat from "@earendil-works/pi-ai/compat";
import { Text, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { checkpointRequestContext, installRadianceCompaction, usesCheckpointCompaction } from "./qwen-radiance-compaction.mjs";
import { getStockCompactionProgress, installStockCompaction } from "./qwen-stock-compaction.mjs";
import { installRadianceErrors } from "./qwen-radiance-errors.mjs";
import { installContextFilters } from "./qwen-radiance-thinking.mjs";
import { createManagedPromptCounter, installContextPicker } from "./qwen-context.mjs";
import { installToolListing } from "./qwen-tools.mjs";
import { installRadianceConnection } from "./qwen-radiance-connection.mjs";
import { setCacheReusePreviewProvider } from "./qwen-cache-preview-status.mjs";
import { compactionVariant } from "./qwen-compaction-handoff.mjs";
import { contextPolicy, filterContext } from "./qwen-context-policy.mjs";
import { piBackendFor } from "./pi-backends.mjs";
import { canonicalizeToolMessages } from "./qwen-tool-names.mjs";

export default function radianceCompaction(pi) {
  const { streamSimpleOpenAICompletions } = piCompat;
  const variant = compactionVariant();
  // Existing Pi installs still load the extension while the new SDK is staged.
  const projectSimpleOpenAICompletions = Reflect.get(piCompat, "projectSimpleOpenAICompletions");
  if (typeof projectSimpleOpenAICompletions === "function") {
    setCacheReusePreviewProvider({ convertToLlm, projectSimpleOpenAICompletions,
      getCurrentTools: Reflect.get(piAi, "getCurrentTools"), getToolStateChanges: Reflect.get(piAi, "getToolStateChanges") });
  }
  installRadianceConnection(pi, { streamSimpleOpenAICompletions });
  installToolListing(pi);
  installRadianceErrors(pi, { Text });
  installContextFilters(pi, { Text });
  installContextPicker(pi, { Text, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi, convertToLlm, streamSimpleOpenAICompletions });
  installRadianceCompaction(pi, { convertToLlm, streamSimpleOpenAICompletions, variant,
    finishStock: ctx => getStockCompactionProgress(ctx)?.requestFinish(ctx) });
  installStockCompaction(pi, { customCompaction: usesCheckpointCompaction, variant,
    projectConversation: (ctx, messages) => checkpointRequestContext(ctx, messages, piAi.getCurrentTools(messages)) });
  pi.on("session_compaction_count", async (event, ctx) => {
    if (variant === "baseline" || !piBackendFor(event.model)?.tokenizer) return;
    const candidate = { ...ctx, sessionManager: {
      getBranch: () => event.branchEntries,
      buildContextEntries: () => event.projection.entries.map(({ sourceEntry }) => sourceEntry),
      buildSessionProjection: () => event.projection,
    } };
    const policy = contextPolicy(candidate);
    const messages = canonicalizeToolMessages(filterContext(event.messages, candidate, policy));
    const context = piAi.normalizeContext({ messages: convertToLlm(messages) });
    const signal = AbortSignal.any([event.signal, AbortSignal.timeout(15000)]);
    const count = await createManagedPromptCounter(ctx, { streamSimpleOpenAICompletions }, signal, event.model);
    return { tokens: await count(context, event.thinkingLevel, policy.preserveFutureThinking) };
  });
}
