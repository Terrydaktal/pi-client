import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { piBackendFor } from "./pi-backends.mjs";
import { SchedulerTelemetry } from "./qwen-radiance-scheduler-telemetry.mjs";

const SCHEMA = "urn:qwen-r9700:cache-residency:v2";
const PREVIEW_SCHEMA = "urn:qwen-r9700:cache-residency:v3";
const LEGACY_SCHEMA = "urn:qwen-r9700:cache-residency:v1";
const HEX = /^[0-9a-f]{64}$/;
const count = (value) => Number.isSafeInteger(value) && value >= 0;
const exactKeys = (value, keys) => value && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

export function parseResidencySample(text, abi, now = Date.now()) {
  const sample = JSON.parse(text);
  const hasPreview = sample?.schema === PREVIEW_SCHEMA;
  const fields = ["gpu_tokens", "ram_tokens", "disk_tokens", "input_tokens",
    ...(sample?.schema !== LEGACY_SCHEMA ? ["disk_saved_tokens"] : [])];
  const revisionKeys = hasPreview ? ["reuse_revision"] : [];
  const validRevision = (value) => value === null || (typeof value === "string" && HEX.test(value));
  if (!exactKeys(sample, ["schema", "observed_at_ms", "abi", "live", "complete", "chats", ...revisionKeys]) ||
      ![PREVIEW_SCHEMA, SCHEMA, LEGACY_SCHEMA].includes(sample.schema) || sample.abi !== abi || !HEX.test(sample.abi) ||
      (hasPreview && !validRevision(sample.reuse_revision)) ||
      !count(sample.observed_at_ms) || now - sample.observed_at_ms > 5_000 || sample.observed_at_ms > now + 1_000 ||
      typeof sample.live !== "boolean" || typeof sample.complete !== "boolean" ||
      !Array.isArray(sample.chats) || sample.chats.length > 272 ||
      sample.chats.some(row => !exactKeys(row, ["chat_id", "generation", ...fields, ...revisionKeys]) ||
        !HEX.test(row.chat_id) || !HEX.test(row.generation) ||
        (hasPreview && !validRevision(row.reuse_revision)) ||
        fields.some(key => row[key] !== null && !count(row[key]))) ||
      new Set(sample.chats.map(row => `${row.chat_id}:${row.generation}`)).size !== sample.chats.length) {
    throw new Error("invalid or stale cache residency sample");
  }
  return sample;
}

export function cacheReuseRevision(sample, chat) {
  if (!sample?.live || sample.schema !== PREVIEW_SCHEMA || !chat) return undefined;
  const row = sample.chats.find(value => value.chat_id === chat.id && value.generation === chat.generation);
  return row ? row.reuse_revision : sample.reuse_revision;
}

export function cacheBreakdown(sample, chat, contextTokens) {
  const row = sample.chats.find(value => value.chat_id === chat.id && value.generation === chat.generation);
  const absent = sample.complete && sample.live;
  const gpuPrefix = sample.live ? (row ? row.gpu_tokens : absent ? 0 : null) : null;
  const ramPrefix = sample.live ? (row ? row.ram_tokens : absent ? 0 : null) : null;
  const diskPrefix = row ? row.disk_tokens : sample.complete ? 0 : null;
  // A request's tokenizer count is more recent than Pi's last completed usage.
  const total = count(contextTokens) || count(row?.input_tokens)
    ? Math.max(count(contextTokens) ? contextTokens : 0, row?.input_tokens ?? 0,
      count(row?.input_tokens) ? gpuPrefix ?? 0 : 0, count(row?.input_tokens) ? ramPrefix ?? 0 : 0)
    : null;
  const clamp = value => value === null ? null : total === null ? value : Math.min(value, total);
  const gpu = clamp(gpuPrefix);
  const ram = gpu === null ? null : total !== null && gpu >= total ? 0 :
    ramPrefix === null ? null : Math.max(0, clamp(ramPrefix) - gpu);
  const memory = gpu === null || ram === null ? null : gpu + ram;
  const disk = memory === null ? null : total !== null && memory >= total ? 0 :
    diskPrefix === null ? null : Math.max(0, clamp(diskPrefix) - memory);
  const knownPrefix = Math.max(gpuPrefix ?? 0, ramPrefix ?? 0, diskPrefix ?? 0);
  const cold = total === null ? null : knownPrefix >= total ? 0 :
    memory === null || disk === null ? null : total - memory - disk;
  // The four tiers partition estimated restore coverage. The verified disk
  // snapshot overlaps them and may trail a RAM-only tail or the latest output.
  // Legacy disk_tokens can include that tail, so it cannot stand in for backup.
  const diskSaved = sample.schema !== LEGACY_SCHEMA
    ? row ? row.disk_saved_tokens : sample.complete ? 0 : null
    : null;
  return { gpu, ram, disk, cold, diskSaved };
}

export function formatCacheBreakdown(value, preview, contextTokens, theme, working = false) {
  const number = (value, placeholder = "?") => count(value) ? value.toLocaleString("en-GB") : placeholder;
  // While working, keep room for 9,999 with its comma. Nonbreaking padding
  // survives status sanitization and stays attached to the count on wrapping.
  const coldCount = (tokens, fullyCold, placeholder) => {
    const text = number(tokens, placeholder);
    const padding = working ? "\u00a0".repeat(Math.max(0, 5 - text.length)) : "";
    const color = fullyCold && tokens > 0 ? "error" : tokens > 10_000 ? "warning" : undefined;
    return padding + (color ? theme?.fg(color, text) ?? text : text);
  };
  const fullMiss = tokens => `VRAM 0 · RAM 0 · Disk 0 · Cold ${coldCount(tokens, true)}`;
  const vram = number(value?.gpu);
  const disk = number(value?.diskSaved);
  const storageLabel = ` · RAM ${number(value?.ram)} · Disk `;
  const tiers = `VRAM ${vram}${storageLabel}${disk}`;
  if (preview?.state === "matched" || preview?.state === "cold") {
    // Prefer the current context count over counting the probe's suffix.
    const total = count(contextTokens) && contextTokens > 0
      ? Math.min(contextTokens, preview.totalTokens) : preview.totalTokens;
    if (preview.state === "cold") {
      return fullMiss(total);
    }
    const cold = ` · Cold ${coldCount(Math.max(0, total - preview.matchedTokens))}`;
    if (preview.diskRestorePending) {
      const remainder = storageLabel + disk + cold;
      return `VRAM ${theme?.fg("warning", vram) ?? vram}${theme?.fg("dim", remainder) ?? remainder}`;
    }
    return tiers + cold;
  }
  if (preview?.state === "unavailable") {
    return `${tiers} · Cold ${coldCount(undefined)}`;
  }
  if (preview) {
    // Connection, scheduler and preview updates can arrive separately. Keep one
    // pending display until the saved prefix has an exact reuse result.
    const pendingDisk = value?.diskSaved > 0 ? theme?.fg("warning", disk) ?? disk : disk;
    const pendingCold = ` · Cold ${coldCount(undefined, false, "…")}`;
    return `VRAM ${vram}${storageLabel}${pendingDisk}${theme?.fg("dim", pendingCold) ?? pendingCold}`;
  }
  if (value?.cold > 0 && value.gpu === 0 && value.ram === 0 && value.disk === 0) {
    return fullMiss(value.cold);
  }
  return `${tiers} · Cold ${coldCount(value?.cold)}`;
}

export function formatCompactionCacheBreakdown(progress, theme) {
  const { phase, inputTokens, computedTokens, cachedTokens, resident } = progress ?? {};
  const computed = count(inputTokens) && count(computedTokens) && computedTokens <= inputTokens
    ? computedTokens : undefined;
  const cached = count(inputTokens) && count(cachedTokens) && cachedTokens <= inputTokens ? cachedTokens : undefined;
  // Admission can report zero computed before cache lookup has confirmed a hit or miss.
  const cold = phase === "generate" && computed === inputTokens && computed !== undefined ? 0
    : computed !== undefined && cached !== undefined ? inputTokens - Math.max(computed, cached) : undefined;
  const gpu = resident === "gpu" ? computed : resident === "ram" || computed === 0 ? 0 : undefined;
  const ram = resident === "ram" ? computed : resident === "gpu" || computed === 0 ? 0 : undefined;
  // The saved transcript's disk count may cover a different prompt. Only a
  // confirmed cache miss establishes that none of this request was reused.
  const disk = cached === 0 ? 0 : undefined;
  return formatCacheBreakdown({ gpu, ram, disk, diskSaved: disk, cold }, undefined, undefined, theme, true);
}

export function usesLegacyCacheResidency(model) {
  const backend = piBackendFor(model);
  return backend?.telemetry === "radiance-phase-feed" && backend.cachePreview === "legacy-chat-cache";
}

export class CacheResidencyTelemetry extends SchedulerTelemetry {
  constructor() {
    super({ includeDetailedPhases: false });
  }

  supportsModel(model) {
    return usesLegacyCacheResidency(model);
  }

	readSample(now = Date.now()) {
		if (!this.config || !this.chat) return undefined;
		const combined = this.readCombinedSnapshot(now);
		if (combined?.cache !== null && combined?.cache !== undefined) {
			try {
				const sample = parseResidencySample(JSON.stringify(combined.cache), process.env.QWEN_RADIANCE_CACHE_ABI, now);
				return sample;
			} catch {
				// Keep the separately authenticated v2/legacy files as a compatibility fallback.
			}
		}
	for (const name of ["cache-residency-v3.json", "cache-residency-v2.json", "cache-residency.json"]) {
      try {
        const path = join(this.config.stateDirectory, name);
        const details = lstatSync(path);
        if (!details.isFile() || details.isSymbolicLink() || details.nlink !== 1 ||
            details.uid !== process.getuid() || (details.mode & 0o022) ||
            details.size > (name === "cache-residency-v3.json" ? 131_072 : 65_536)) {
          throw new Error("unsafe cache residency sample");
        }
        const sample = parseResidencySample(readFileSync(path, "utf8"), process.env.QWEN_RADIANCE_CACHE_ABI, now);
        return sample;
      } catch {
        // An already running older monitor still provides residency, but cannot
        // authenticate durable coverage. Use it without inventing a backup count.
      }
    }
    this.ensure(now);
    return undefined;
  }

  readBreakdown(contextTokens, now = Date.now(), preview, theme, working = false) {
    if (!this.config || !this.chat) {
      preview?.(undefined);
      return undefined;
    }
    const sample = this.readSample(now);
    return formatCacheBreakdown(sample && cacheBreakdown(sample, this.chat, contextTokens),
      preview?.(cacheReuseRevision(sample, this.chat), sample?.schema === PREVIEW_SCHEMA), contextTokens, theme, working);
  }
}
