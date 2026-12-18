import { chatUrl } from "./qwen-api.mjs";
import { readFileSync } from "node:fs";

const profiles = globalThis[Symbol.for("coherence.pi.backend-profiles")] ??= new Map();

const lifecycle = process.env.QWEN_PI_BACKEND_LIFECYCLE || new URL("./backend-lifecycle.json", import.meta.url);
const managedProfiles = JSON.parse(readFileSync(lifecycle, "utf8")).backends;

// Registration comes from local Pi extensions. A server response cannot choose
// its own admission, tokenizer endpoint or capabilities.
export function registerPiBackend(profile) {
  if (typeof profile.provider !== "string" || !profile.provider || typeof profile.api !== "string" ||
      typeof profile.capabilities !== "function" || builtIns.has(profile.provider) || profiles.has(profile.provider)) {
    throw new Error(`Invalid or duplicate Pi backend profile for ${profile.provider}`);
  }
  const registered = Object.freeze({ ...profile });
  profiles.set(registered.provider, registered);
  return () => { if (profiles.get(registered.provider) === registered) profiles.delete(registered.provider); };
}

export function piBackendFor(model) {
  const profile = builtIns.get(model?.provider) ?? profiles.get(model?.provider);
  if (!profile || model.api !== profile.api || (profile.baseUrl && profile.baseUrl !== model.baseUrl)) return;
  return profile.capabilities(model);
}

const tokenCount = (value) => Number.isSafeInteger(value) && value >= 0;
const legacyTokenizer = {
  request: (base, prompt) => ({
    url: chatUrl(base, "tokenize"),
    payload: { ...prompt, add_generation_prompt: true, add_special_tokens: false },
  }),
  readCount: (body) => Array.isArray(body?.tokens) && body.tokens.every(tokenCount) ? body.tokens.length : undefined,
};
const nativeTokenizer = {
  request: (base, prompt) => ({ url: chatUrl(base, "preview"), payload: prompt }),
  readCount: (body) => tokenCount(body?.input_tokens) ? body.input_tokens : undefined,
};

function preserveQwenThinking(payload) {
  return { ...payload, chat_template_kwargs: {
    ...payload.chat_template_kwargs, preserve_thinking: true,
    ...(Object.hasOwn(payload.chat_template_kwargs ?? {}, "preserve_reasoning") ? { preserve_reasoning: true } : {}),
  } };
}

export const checkpointModel = "qwen3.8-27b-uncensored-mxfp4-public-snapshot-candidate";
const legacy = Object.freeze({
  managedBackend: "qwen38", telemetry: "radiance-phase-feed", progressLabel: "Qwen",
  managedConnection: "radiance-legacy", managedLabel: managedProfiles.qwen38.label,
  tokenizer: legacyTokenizer, requireSupervisor: true, toolOutputGuidance: true,
});
const checkpoint = Object.freeze({
  ...legacy, compaction: "checkpoint", cachePreview: "legacy-chat-cache",
  preserveThinking: preserveQwenThinking, answerPriority: "radiance-lease", toolAnnouncementRecovery: true,
});
const builtIns = new Map([
  ["qwen-r9700", { api: "openai-completions",
    capabilities: (model) => model.id === checkpointModel ? checkpoint : legacy }],
]);
for (const [name, profile] of Object.entries(managedProfiles)) {
  if (profile.adapter !== "systemd-fleet") continue;
  const capabilities = Object.freeze({
    managedBackend: name, managedConnection: profile.adapter, managedLabel: profile.label,
    contextWindow: profile.contextWindow, managedRelease: profile.release,
    telemetry: "native-stats", compaction: "stock", progressLabel: profile.progressLabel ?? profile.label,
    tokenizer: nativeTokenizer, cachePreview: "native-prefix",
    answerPriority: "native-lease", toolOutputGuidance: true, toolAnnouncementRecovery: true,
    ...(profile.preserveThinking ? { preserveThinking: preserveQwenThinking } : {}),
  });
  builtIns.set(profile.provider, {
    api: "openai-completions", baseUrl: `http://127.0.0.1:${profile.localPort}/v1`,
    capabilities: (model) => model.id === profile.model ? capabilities : undefined,
  });
}
