import { piBackendFor } from "./pi-backends.mjs";
import { THINKING_PURGE_ENTRY, contextPolicy, filteredRequestContext, assertContextReady } from "./qwen-context-policy.mjs";

export { THINKING_PURGE_ENTRY };

export function withFutureThinking(payload, ctx, preserve = contextPolicy(ctx).preserveFutureThinking) {
  if (!preserve) return payload;
  return piBackendFor(ctx.model)?.preserveThinking?.(payload) ?? payload;
}

export function preserveFutureThinking(payload, ctx) {
  assertContextReady(ctx);
  return withFutureThinking(payload, ctx);
}

export function installContextFilters(pi, { Text } = {}) {
  // Older sessions can still contain saved reasoning exclusions from the retired command.
  if (Text) pi.registerEntryRenderer(THINKING_PURGE_ENTRY, (entry, _options, theme) =>
    new Text(theme.fg("dim", `Thinking purged from ${entry.data?.entryIds?.length ?? 0} earlier messages; future thinking retained.`), 0, 0));
  pi.on("context", (event, ctx) => ({ messages: filteredRequestContext(event.messages, ctx) }));
  pi.on("before_provider_request", (event, ctx) => preserveFutureThinking(event.payload, ctx));
}
