// The shared tunnel and dedicated forwards to aimgr speak its public API.
// Other connections (including direct engine diagnostics) use the engine paths.
const paths = {
  health: ["/v1/chat/health", "/health"],
  models: ["/v1/chat/models", "/v1/models"],
  stats: ["/v1/chat/stats", "/stats"],
  sessions: ["/v1/chat/sessions", "/sessions"],
  tokenize: ["/v1/chat/tokenize", "/tokenize"],
  priority: ["/v1/chat/priority", "/qwen-radiance/priority"],
  prepareCompaction: ["/v1/chat/prepare-compaction", "/qwen/prepare-compaction"],
  completeText: ["/v1/chat/text-completions", "/v1/completions"],
  preview: ["/v1/chat/cache/preview", "/v1/chat/completions/cache-preview"],
  prefetch: ["/v1/chat/cache/prefetch-snapshot", "/v1/chat/completions/prefetch-snapshot"],
  checkReuse: ["/v1/chat/cache/check-reuse", "/qwen/check-cache-reuse"],
  warmGrammar: ["/v1/chat/warm-tool-grammar", "/v1/chat/completions/warm-tool-grammar"],
};

export function chatUrl(base, operation, { model, env = process.env } = {}) {
  const url = new URL(base);
  const managed = url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname) &&
    (url.port === "18000" || (url.port && env.QWEN_AIMGR_PORTS?.split(",").includes(url.port)));
  // An unqualified readiness request may identify a different resident model.
  const query = managed && model ? "?" + new URLSearchParams({ model }) : "";
  return url.origin + paths[operation][managed ? 0 : 1] + query;
}
