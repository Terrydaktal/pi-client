// All chat engines supply counts. Only this module chooses the labels, order,
// colour thresholds, unknown values and stale measurement indicator.
const count = value => Number.isSafeInteger(value) && value >= 0;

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
  // A cache hit does not identify the tier. A miss or an absent disk tier
  // rules out disk reuse for this request.
  const disk = cached === 0 || (progress?.diskSnapshots === false && computed !== undefined) ? 0 : undefined;
  return formatCacheBreakdown({ gpu, ram, disk, diskSaved: disk, cold }, undefined, undefined, theme, true);
}

export function formatRequestCache(theme, current, lastMeasured, working = true) {
  const breakdown = formatCacheBreakdown(current ?? lastMeasured, undefined, undefined, theme, working);
  return !current && lastMeasured ? `${breakdown} · last measured` : breakdown;
}

// Streaming usage measures a prompt, not the reusable prefix of the next
// turn. Progress includes the cache hit. Once decoding starts, every input
// token has been processed, even those that originally needed prefill.
export function measureStreamCache(profile, total, processed) {
  if (!count(total) || !total || !count(processed) || processed > total) return;
  const gpu = profile.activeKv === "gpu" ? processed : profile.activeKv === "cpu" || processed === 0 ? 0 : undefined;
  const ram = profile.activeKv === "cpu" ? processed : gpu === undefined ? undefined : 0;
  const diskSaved = profile.diskSnapshots === false ? 0 : undefined;
  return { gpu, ram, diskSaved, disk: diskSaved, cold: total - processed };
}

export function measureDecodedPrompt(profile, usage, kv) {
  if (!usage || ![usage.input, usage.cacheRead, usage.cacheWrite, usage.output].every(count) || !usage.output) return;
  const total = usage.input + usage.cacheRead + usage.cacheWrite;
  if (kv && typeof kv === "object") {
    const { gpu_tokens: gpu, ram_tokens: ram, disk_tokens: disk } = kv;
    const tiers = [gpu, ram, disk].filter(n => n !== undefined);
    if (tiers.length && tiers.every(n => count(n) && n <= total)) {
      if (gpu === undefined && ram === undefined) {
        return { ...measureStreamCache(profile, total, total), disk, diskSaved: disk };
      }
      return { gpu, ram, disk, diskSaved: disk, cold: 0 };
    }
  }
  return measureStreamCache(profile, total, total);
}
