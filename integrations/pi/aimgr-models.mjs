import { connection, selectRequest } from "./backend-connection.mjs";
import { managedChatFor, managedChats, piBackendFor } from "./pi-backends.mjs";

export function chatProfile(model) {
  const entry = managedChatFor(model);
  if (!entry || entry.id !== model.id || model.api !== "openai-completions") return;
  const backend = piBackendFor(model);
  if (backend) return { id: entry.id, ...backend };
}

export function chatWorker(id) {
  return [...managedChats.values()].find(entry => entry.id === id || publicModelId(entry.id) === id)?.worker;
}

// This older profile stores its wire ID in Pi sessions. aimgr's deployment
// catalogue exposes the public ID. Never strip arbitrary model suffixes.
export function publicModelId(id) {
  return id === "qwen3.8-27b-uncensored-mxfp4-public-snapshot-candidate" ? "qwen3.8-27b-uncensored" : id;
}

// Only /load may use the management route or the relay's restricted selector.
export async function loadChatWorker(model, request = fetch, transport = connection) {
  const target = managedChatFor(model);
  const selection = target && selectRequest(target, transport);
  if (!selection || model.id !== target.id || model.baseUrl !== selection.base || model.api !== "openai-completions") {
    throw new Error("The selected model does not match the installed aimgr profile.");
  }
  const { base, path, body } = selection;
  const response = await request(base + path, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(360_000),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok || result?.code !== 0 || result.report?.target !== target.worker) {
    throw new Error(String(result?.error || "Model load was not confirmed").slice(0, 300));
  }
}
