import { chatUrl } from "./qwen-api.mjs";
import { readCacheReusePreviewResult } from "./qwen-cache-reuse-preview.mjs";

const modelStatus = new Map([["cold", "Model unloaded"], ["parked", "Model parked"],
  ["loading", "Loading model and preparing GPU"], ["closing", "Model worker stopping"], ["failed", "Model load failed"]]);
const connectionFailure = new Map([
  ["ECONNREFUSED", "Backend API connection refused"],
  ["ECONNRESET", "Backend API connection reset"],
  ["UND_ERR_SOCKET", "Backend API connection closed"],
  ["UND_ERR_CONNECT_TIMEOUT", "Backend API timed out"],
]);

/** Only the selected model's frontend can confirm its lifecycle state. */
export async function readNativeHealth(origin, modelId, { fetchImpl = fetch, timeoutMs = 1800 } = {}) {
  const url = new URL(chatUrl(origin, "health"));
  url.searchParams.set("model", modelId);
  let response;
  try {
    response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
  } catch (error) {
    const text = error?.name === "TimeoutError" ? "Backend API timed out"
      : connectionFailure.get(error?.cause?.code ?? error?.code) ?? "Backend API unreachable";
    return { apiAvailable: false, text };
  }
  if (!response.ok && response.status !== 503) {
    await response.body?.cancel().catch(() => {});
    return { apiAvailable: false, httpStatus: response.status, text: `Backend API unavailable (HTTP ${response.status})` };
  }
  const health = await readCacheReusePreviewResult(response, { includeErrors: true }).catch(() => undefined);
  if (typeof health?.model === "string" && health.model !== modelId) {
    return { apiAvailable: false, modelMismatch: true, text: "Backend API reports a different model" };
  }
  if (health?.model === modelId) {
    if (response.ok && health.status === "ok") return { apiAvailable: true, text: "API ready" };
    const text = response.status === 503 && modelStatus.get(health.status);
    if (text) return { apiAvailable: true, modelState: health.status, text };
  }
  return { apiAvailable: false, httpStatus: response.status, text: response.ok ? "Backend API health response invalid"
    : `Backend API unavailable (HTTP ${response.status})` };
}
