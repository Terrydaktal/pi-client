import { connection, relayOrigin } from "./backend-connection.mjs";
export { relayOrigin };
import { managedChatFor, managedChats } from "./pi-backends.mjs";
import { chatUrl, isAimgr } from "./qwen-api.mjs";
import { chatProfile, chatWorker } from "./aimgr-models.mjs";

export const workerNames = new Map([
  ...[...managedChats.values()].map(({ worker, label }) => [worker, label]), ["whisper", "Whisper"],
  ["diarise-archive", "Whisper (diary archive)"], ["clip", "CLIP"], ["ocr", "OCR"],
  ["face", "Face"], ["paddle", "PaddleOCR"], ["minilm", "MiniLM"],
]);
export const modelStates = new Map([
  ["ready", "Loaded"], ["generating", "Generating"], ["idle", "Loaded · Idle"], ["running", "Loaded"],
  ["offline", "Unloaded"], ["stopped", "Unloaded"], ["cold", "Unloaded"], ["unloaded", "Unloaded"],
  ["inactive", "Inactive"], ["draining", "Draining"], ["parked", "Parked"], ["warming", "Warming up"], ["starting", "Starting"], ["loading", "Loading"],
  ["closing", "Unloading"], ["unloading", "Unloading"], ["stopping", "Stopping"], ["failed", "Failed"],
]);

const inactive = new Set(["inactive", "offline", "stopped", "cold", "unloaded", "parked"]);
const changing = new Set(["draining", "warming", "starting", "loading", "closing", "unloading", "stopping"]);
const loaded = new Set(["ready", "running", "generating", "idle"]);

export function workerStateFor(gateway, worker) {
  if (Array.isArray(gateway?.draining) && gateway.draining.includes(worker)) return "draining";
  const row = gateway?.worker_status?.[worker];
  const transition = gateway?.transition?.[worker];
  return changing.has(transition) ? transition : row?.worker_state ?? row?.state;
}

export function gpuWorkers(gateway, selected) {
  return Object.entries(gateway?.worker_status ?? {}).filter(([name, row]) =>
    name !== selected && row?.device === "gpu" && loaded.has(workerStateFor(gateway, name)));
}

export function expectedInactivity(state) {
  return inactive.has(state) || changing.has(state);
}

export async function readManager(origin, fetchImpl, timeout = 4500) {
  if (!origin || !connection.management) return;
  const sample = await readNativeSample(origin + "/v1/manager/telemetry?detail=workers", fetchImpl, timeout);
  if (sample?.schema !== "urn:aimgr:telemetry:v1") return;
  // A previously sampled owner must not hide a new connection failure.
  const observed = sample.observed_at_ms;
  if (observed !== undefined && (!Number.isSafeInteger(observed) ||
      observed < Date.now() - 10000 || observed > Date.now() + 1000)) return;
  return sample;
}

// A chat-only connection permits the serving chat's identity, not manager telemetry. An
// unqualified listing never proves the other model was unloaded or stopped.
export async function readChatStatus(origin, selected, fetchImpl) {
  const relay = relayOrigin(origin);
  if (!relay && (!connection.management || !isAimgr(origin))) return;
  if (!relay) {
    const gateway = await readManager(origin, fetchImpl, 1200);
    if (workerStateFor(gateway, selected)) return gateway;
  }
  const listing = await readNativeSample(chatUrl(origin, "models"), fetchImpl, 900);
  if (!Array.isArray(listing?.data) || listing.data.length !== 1) return;
  const worker = chatWorker(listing.data[0]?.id);
  if (!worker) return;
  return { listingOnly: true, worker_status: {
    [selected]: { state: "inactive" }, [worker]: { state: "ready", device: "gpu", kind: "chat" },
  } };
}

const byWorker = new Map([...managedChats.values()].map(entry => [entry.worker, entry]));
const display = value => typeof value === "string" && value.replace(/[\x00-\x1f\x7f-\x9f]/g, "").trim().slice(0, 180);
export function workerIdentity(worker, row, statsVersion) {
  const { engine, engineRelease } = byWorker.get(worker) ?? {};
  const observed = display(row?.engine_version);
  // Old managers provide only a build ID. Chat-only connections can only
  // use the installed catalogue. Never mix revisions from different builds.
  const pinned = engineRelease?.build && (row?.build === engineRelease.build ||
    (!connection.management && !row?.build && !observed)) ? engineRelease : undefined;
  const live = display(row?.deployment);
  const deployment = live || display(pinned?.deployment);
  const revision = live ? row.deployment_revision : pinned?.revision;
  const version = (live && observed) || display(pinned?.engine) || observed;
  const native = display(statsVersion);
  let label = version ? version.replace(/^radiance-(?=\d)/i, "Radiance ") : engine || "Unknown";
  if (native) {
    const measured = "Radiance " + native;
    if (label !== measured) return { engine: measured };
  } else if (engine && (!version || version === engine) && typeof row?.build === "string" && /^[a-f0-9]{40}$/i.test(row.build)) {
    label = engine + " · " + row.build.slice(0, 8);
  }
  const suffix = typeof revision === "string" && /^[a-f0-9]{40}$/i.test(revision) ? " · " + revision.slice(0, 7) : "";
  return { engine: label, deployment: deployment ? deployment + suffix : undefined };
}

export function engineLabel(worker, row) {
  return workerIdentity(worker, row).engine;
}

// An unscoped model listing is the only residency information the relay exposes.
// Never use the saved preference, a stale footer or a list of installed models.
export async function requireLoadedChat(model, signal, fetchImpl = fetch) {
  const entry = managedChatFor(model);
  if (!entry) return;
  if (!chatProfile(model)) throw new Error("The selected model does not match the installed aimgr profile.");
  signal?.throwIfAborted();
  const snapshot = await readChatStatus(connection.origin, entry.worker, fetchImpl);
  signal?.throwIfAborted();
  const state = workerStateFor(snapshot, entry.worker);
  const selected = snapshot?.worker_status?.[entry.worker];
  if (loaded.has(state) && selected?.device === "gpu") return;
  const owners = gpuWorkers(snapshot, entry.worker);
  const empty = !state ? "Unknown" : "None";
  const engines = owners.map(([key, row]) => engineLabel(key, row));
  const models = owners.map(([key, row]) => byWorker.get(key)?.id || display(row.model) || workerNames.get(key) || display(key));
  const instruction = !state ? "Cannot verify GPU status. Check /backend status. Use /load if the selected model is unloaded." :
    changing.has(state) ? "Wait for the GPU transition to finish, then retry." :
      "Run /load to load the selected model onto the GPU, then resend your message.";
  throw new Error([
    "Selected model: " + entry.id + " · " + (modelStates.get(state) ?? "Status unknown"),
    "Required engine: " + engineLabel(entry.worker, selected),
    "Loaded engine: " + (engines.join(", ") || empty),
    "Loaded model: " + (models.join(", ") || empty),
    instruction,
  ].join("\n"));
}

export function workerFooter(gateway, selected) {
  const state = workerStateFor(gateway, selected);
  const name = workerNames.get(selected);
  if (!name) return;
  if (state === "failed") return name + " failed · check /backend status";
  if (changing.has(state)) return name + " · " + modelStates.get(state);
  if (!inactive.has(state)) return;
  const owners = gpuWorkers(gateway, selected).map(([worker]) => workerNames.get(worker)).filter(Boolean);
  const status = state === "parked" ? "parked" : owners.length || state === "inactive" ? "inactive" : "unloaded";
  return name + " " + status + (owners.length ? " · GPU: " + owners.join(", ") : "");
}
