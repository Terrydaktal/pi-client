// Only the installed launch profile selects a transport. Model metadata and
// network responses cannot grant manager access or redirect a request.
import { readFileSync } from "node:fs";

const source = process.env.QWEN_PI_BACKEND_LIFECYCLE || new URL("./backend-lifecycle.json", import.meta.url);
const lifecycle = JSON.parse(readFileSync(source, "utf8"));
export const managedProfiles = lifecycle.backends;

export function backendConnection(profile) {
  if (profile === undefined) {
    return Object.freeze({ origin: "http://127.0.0.1:18000", management: true, selection: "worker", label: "aimgr" });
  }
  const port = profile?.port;
  if (profile?.access !== "chat-only" || !Number.isInteger(port) || port < 1 || port > 65535 ||
      !/^[a-zA-Z0-9 ._-]{1,48}$/.test(profile.label ?? "") || typeof profile.label !== "string") {
    throw new Error("Invalid local chat connection profile");
  }
  return Object.freeze({ origin: "http://127.0.0.1:" + port, management: false, selection: "chat", label: profile.label });
}

export const connection = backendConnection(lifecycle.connection);
export const relayOrigin = origin => !connection.management && origin === connection.origin;
export const relayLabel = () => connection.label + " (" + connection.origin + ")";

export function selectRequest(target, transport = connection) {
  const chat = transport.selection === "chat";
  if (!chat && target.capabilities.managedConnection !== "aimgr-chat") return;
  return {
    base: transport.origin + "/v1",
    path: chat ? "/chat/select" : "/manager/workers/" + target.worker + "/load",
    body: chat ? { model: target.id } : {},
  };
}
