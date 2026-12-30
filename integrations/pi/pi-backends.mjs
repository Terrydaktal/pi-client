import { connection, managedProfiles } from "./backend-connection.mjs";
import { chatUrl } from "./qwen-api.mjs";
import { readFileSync } from "node:fs";

const profiles = globalThis[Symbol.for("coherence.pi.backend-profiles")] ??= new Map();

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

// Lifecycle records own the pinned Radiance releases. Additional chat workers
// supply a provider preset here and inherit the complete Pi feature set.
const catalog = JSON.parse(readFileSync(new URL("./managed-chats.json", import.meta.url), "utf8"));
export const checkpointModel = catalog.qwen38.model;
const shared = {
  compaction: "stock", toolOutputGuidance: true, toolAnnouncementRecovery: true,
  continuousUsage: true,
};
const measuredTokenizer = {
  request: (base, prompt) => ({
    url: new URL("/v1/chat/tokenize", base).href, payload: { ...prompt, count_only: true },
  }),
  readCount: nativeTokenizer.readCount,
};
const adapters = {
  "systemd-fleet": {
    managedConnection: "systemd-fleet", telemetry: "native-stats", tokenizer: nativeTokenizer,
    cachePreview: "native-prefix", answerPriority: "native-lease",
  },
  "radiance-legacy": {
    managedConnection: "radiance-legacy", telemetry: "radiance-phase-feed", tokenizer: legacyTokenizer,
    compaction: "checkpoint", cachePreview: "legacy-chat-cache", answerPriority: "radiance-lease",
    preserveThinking: preserveQwenThinking, requireSupervisor: true, progressLabel: "Qwen",
  },
  "aimgr-chat": {
    managedConnection: "aimgr-chat", telemetry: "usage-stream", tokenizer: measuredTokenizer,
    cachePreview: "measured-usage", answerPriority: "request-queue",
  },
};

export function buildChatRegistry(entries, lifecycle, transport = connection) {
  const result = new Map();
  const ids = new Set();
  const validName = value => typeof value === "string" && /^[a-z][a-z0-9-]*$/.test(value);
  for (const [worker, row] of Object.entries(entries)) {
    if (row.schema !== undefined && (row.schema !== "urn:aimgr:managed-chat:v1" ||
        row.deployment !== worker || !/^[0-9a-f]{64}$/.test(row.revision))) {
      throw new Error("Invalid deployment receipt for " + worker);
    }
    if (row.providerGroup !== undefined && !validName(row.providerGroup)) throw new Error("Invalid provider group");
    const profile = lifecycle[worker];
    // Early desktop profiles predate both the release and context pins.
    // Recover the limit only for the exact model in the local catalogue.
    const pinned = profile?.adapter === "systemd-fleet" && profile.release === undefined &&
        profile.contextWindow === undefined && profile.model && profile.model === row.model &&
        Number.isSafeInteger(row.contextWindow) && row.contextWindow > 0
      ? { ...profile, contextWindow: row.contextWindow } : profile;
    const preset = row.preset;
    const id = pinned?.model ?? row.model ?? preset?.models?.[0]?.id;
    const provider = pinned?.provider ?? row.provider;
    const label = pinned?.label ?? row.label;
    if (!validName(worker) || !validName(provider) || typeof id !== "string" || !id ||
        ids.has(id) || typeof label !== "string" || !label ||
        (pinned ? pinned.adapter !== row.engine || preset ||
          (pinned.model && row.model && row.model !== pinned.model) ||
          (row.contextWindow !== undefined && row.contextWindow !== pinned.contextWindow) :
          typeof row.engine !== "string" || !/^[a-z][a-z0-9._-]*$/.test(row.engine) ||
          ["radiance-legacy", "systemd-fleet"].includes(row.engine) ||
          preset?.api !== "openai-completions" || preset.models?.length !== 1 ||
          preset.baseUrl !== "http://127.0.0.1:18000/v1" || preset.compat?.supportsUsageInStreaming !== true ||
          !Number.isSafeInteger(preset.models[0].contextWindow) || !Number.isSafeInteger(preset.models[0].maxTokens) ||
          preset.models[0].maxTokens <= 0 || preset.models[0].maxTokens > preset.models[0].contextWindow ||
          preset.apiKey !== "local" || preset.headers || preset.models[0].headers)) {
      throw new Error("Invalid managed chat configuration for " + worker);
    }
    if ((row.promptProgress !== undefined && typeof row.promptProgress !== "boolean") ||
        (row.activeKv !== undefined && !["cpu", "gpu", "unknown"].includes(row.activeKv)) ||
        (row.diskSnapshots !== undefined && typeof row.diskSnapshots !== "boolean")) {
      throw new Error("Invalid managed cache configuration for " + worker);
    }
    // Only engine features can be unavailable. A missing UI, adapter or
    // telemetry implementation must never be excused by a model preset.
    const limitations = row.limitations === undefined ? {} : row.limitations;
    if (!limitations || typeof limitations !== "object" || Array.isArray(limitations) ||
        Object.entries(limitations).some(([key, reason]) =>
          !preset || !["diskSnapshots", "speculativeDecoding"].includes(key) ||
          row[key] !== false || typeof reason !== "string" || !reason.trim()) ||
        (preset && (!row.activeKv || typeof row.diskSnapshots !== "boolean")) ||
        (row.speculativeDecoding !== undefined && typeof row.speculativeDecoding !== "boolean") ||
        ["diskSnapshots", "speculativeDecoding"].some(key => row[key] === false && !Object.hasOwn(limitations, key))) {
      throw new Error("Missing or invalid engine limitation for " + worker);
    }
    ids.add(id);
    // Only the direct legacy worker publishes its independent scheduler feed.
    const adapter = pinned?.chatAdapter ?? (preset ? "aimgr-chat" : row.engine);
    const baseUrls = !transport.management ? [transport.origin + "/v1"] :
      preset ? [preset.baseUrl] : pinned?.localPort ? [`http://127.0.0.1:${pinned.localPort}/v1`] : undefined;
    if (!transport.management && adapter === "radiance-legacy") {
      throw new Error("Chat-only connection requires a stream adapter for " + worker);
    }
    if (result.has(provider) || !Object.hasOwn(adapters, adapter)) throw new Error("Invalid chat adapter for " + worker);
    const capabilities = Object.freeze({
      ...shared, limitations: Object.freeze({ ...limitations }), managedBackend: worker, managedLabel: label, progressLabel: pinned?.progressLabel ?? label,
      contextWindow: pinned?.contextWindow ?? preset?.models[0].contextWindow,
      managedRelease: pinned?.release, ...adapters[adapter],
      ...(pinned?.preserveThinking ? { preserveThinking: preserveQwenThinking } : {}),
      ...(adapter === "aimgr-chat" ? { promptProgress: row.promptProgress ?? true,
        activeKv: row.activeKv, diskSnapshots: row.diskSnapshots } : {}),
    });
    const engine = row.engine === "systemd-fleet" ? "Radiance" :
      row.engine === "radiance-legacy" ? "Radiance vLLM" : row.engine;
    // Old catalogues carry Pi transport names instead of aimgr adapter IDs.
    const engineAdapter = row.engineRelease?.adapter ?? ({
      "radiance-legacy": "radiance-vllm", "systemd-fleet": "radiance-native", openai: "openai-compatible",
    })[row.engine] ?? row.engine;
    result.set(provider, { id, worker, label, engine, engineAdapter, engineRelease: row.engineRelease, baseUrls, capabilities, provider: row.providerGroup ?? provider });
  }
  for (const key of Object.keys(lifecycle)) {
    if (!Object.hasOwn(entries, key)) throw new Error("Missing managed chat configuration for " + key);
  }
  return result;
}
export const managedChats = buildChatRegistry(catalog, managedProfiles);
const builtIns = new Map();
for (const [provider, { id, capabilities, baseUrls }] of managedChats) {
  builtIns.set(provider, { api: "openai-completions", capabilities(model) {
    if (baseUrls && !baseUrls.includes(model.baseUrl)) return;
    if (model.id === id) return capabilities;
    // Older direct Radiance profiles have no snapshot contract.
    if (capabilities.managedConnection === "radiance-legacy") {
      return { managedBackend: capabilities.managedBackend, managedLabel: capabilities.managedLabel,
        managedConnection: "radiance-legacy", telemetry: "radiance-phase-feed", tokenizer: legacyTokenizer,
        progressLabel: "Qwen", toolOutputGuidance: true, requireSupervisor: true };
    }
  } });
}

export function managedChatFor(model) {
  const entry = managedChats.get(model?.provider);
  if (entry) return entry;
  return [...managedChats.values()].find(row => row.provider === model?.provider && row.id === model?.id);
}

export const desktopPresets = Object.create(null);
for (const row of Object.values(catalog)) {
  if (!row.preset) continue;
  const key = row.providerGroup ?? row.provider;
  if (row.providerGroup && managedChats.has(key)) throw new Error("Provider group shadows " + key);
  if (row.providerGroup) {
    builtIns.set(key, { api: "openai-completions", capabilities(model) {
      const entry = managedChatFor(model);
      if (entry?.baseUrls?.includes(model.baseUrl)) return entry.capabilities;
    } });
  }
  const previous = desktopPresets[key];
  if (!previous) desktopPresets[key] = { ...row.preset, name: row.providerGroup ?? row.preset.name, models: [...row.preset.models] };
  else {
    if (JSON.stringify(previous.compat) !== JSON.stringify(row.preset.compat)) throw new Error("Inconsistent provider group");
    previous.models.push(...row.preset.models);
  }
}

// Run against the staged model configuration before publishing either client.
export function verifyManagedChats(providers) {
  for (const [provider, entry] of managedChats) {
    const preset = providers[entry.provider ?? provider];
    const model = preset?.models?.find(value => value.id === entry.id);
    const backend = model && piBackendFor({ ...model, provider: entry.provider ?? provider, api: preset.api, baseUrl: preset.baseUrl });
    if (!backend ||
        (backend.contextWindow && model.contextWindow !== backend.contextWindow) ||
        !backend.compaction || !backend.continuousUsage || !backend.telemetry ||
        !backend.tokenizer?.request || !backend.tokenizer?.readCount || !backend.cachePreview ||
        !backend.answerPriority || !backend.toolOutputGuidance || !backend.toolAnnouncementRecovery ||
        (backend.telemetry === "usage-stream" && preset.compat?.supportsUsageInStreaming === false)) {
      throw new Error("Missing or incompatible managed Pi features for " + provider);
    }
  }
}
