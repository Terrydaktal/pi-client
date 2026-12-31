import { connection, relayLabel } from "./backend-connection.mjs";
import { chatProfile } from "./aimgr-models.mjs";
import { CHAT_STATUS_EVENT, chatStatus, hasChatStatus, readManager, readChatStatus, relayOrigin, withModelIds } from "./aimgr-status.mjs";
import { chatUrl, isAimgr } from "./qwen-api.mjs";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { isIP } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { radianceBridgeRequest, radianceBridgeUrl } from "./qwen-radiance-bridge.mjs";
import { backendSnapshotDetails, backendStatusDetails, chatBackendDetails, nativeBackendDetails, workerFallback, readBackendLocalStatus, statusLabel } from "./qwen-backend-status.mjs";
import { BACKEND_OPERATION_EVENT, managedBackend } from "./qwen-radiance-connection.mjs";
import { piBackendFor } from "./pi-backends.mjs";
import { localTelemetryOrigin, nativeTelemetryOrigin, readNativeSample } from "./qwen-native-telemetry.mjs";
import { readNativeHealth } from "./qwen-native-health.mjs";

const exec = promisify(execFile);
export const BACKEND_SCHEMA = "urn:coherence:backend-control:v1";
const ACTIONS = new Set(["status", "start", "stop"]);
const STATES = new Set(["stopped", "starting", "stopping", "idle", "generating", "running", "unavailable"]);
const helper = process.env.QWEN_RADIANCE_BACKEND_HELPER ||
  fileURLToPath(new URL("../../client/backend.py", import.meta.url));
export const BACKEND_PROGRESS_KEY = "qwen-radiance-backend-progress";
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

// The host reports coarse lifecycle stages. Display only the current observed
// stage, without inventing loading/compilation progress or completing skipped work.
function progressLine(action, now) {
  const started = now();
  let entered = started, stage = action === "status" ? "Query backend status" : "Contact backend controller";
  return {
    update(report) {
      const observed = action !== "status" && report.operation?.action === action ? report.operation.stage : backendStatusText(report);
      const next = statusLabel(observed, 512);
      if (next !== stage) {
        stage = next;
        entered = now();
      }
    },
    lines() {
      const time = now(), elapsed = Math.max(0, time - started);
      const duration = Math.max(0, time - entered), spinner = SPINNER[Math.floor(elapsed / 100) % SPINNER.length];
      return [`${spinner} Radiance backend ${action}: ${stage} · ${(duration / 1000).toFixed(1)}s in stage · ${(elapsed / 1000).toFixed(1)}s total`];
    },
  };
}

export function validateBackendReport(value) {
  if (value?.schema !== BACKEND_SCHEMA || !STATES.has(value.state) ||
      (value.error !== undefined && (typeof value.error !== "string" || value.error.length > 512))) {
    throw new Error("invalid backend control response");
  }
  if (value.error) throw new Error(value.error);
  const unknown = value.state === "unavailable";
  if (!["ready", "running", "pinned"].every((key) => typeof value[key] === "boolean" || unknown && value[key] === null) ||
      typeof value.busy !== "boolean") {
    throw new Error("invalid backend status");
  }
  const op = value.operation;
  if (op != null && (!/^[a-f0-9]{32}$/.test(op.id ?? "") || !ACTIONS.has(op.action) ||
      !["pending", "complete", "failed"].includes(op.status) || typeof op.stage !== "string" ||
      op.stage.length > 512 || (op.error != null && (typeof op.error !== "string" || op.error.length > 512)))) {
    throw new Error("invalid backend operation status");
  }
  for (const key of ["active_requests", "queued_requests"]) {
    if (value[key] !== undefined && (!Number.isSafeInteger(value[key]) || value[key] < 0)) {
      throw new Error("invalid backend request counts");
    }
  }
  for (const key of ["release", "resources", "telemetry", "host_control"]) {
    if (value[key] !== undefined && value[key] !== null &&
      (typeof value[key] !== "object" || Array.isArray(value[key]))) throw new Error("invalid backend details");
  }
  if (value.host_control && typeof value.host_control.reachable !== "boolean") throw new Error("invalid host control status");
  for (const side of [value.release?.expected, value.release?.observed]) {
    if (side != null && (typeof side !== "object" || Array.isArray(side) ||
      ["container", "model", "image", "runtime_abi", "runtime_abi_prefix", "data_abi"].some((key) =>
        side[key] != null && (typeof side[key] !== "string" || side[key].length > 512)))) throw new Error("invalid release identity");
  }
  if (JSON.stringify(value).length > 65_536) throw new Error("backend report is too large");
  return value;
}

export async function backendCommand(action) {
  if (!ACTIONS.has(action)) throw new Error("usage: /backend [status|start|stop]");
  if (radianceBridgeUrl()) {
    return validateBackendReport(await radianceBridgeRequest({ operation: "backend", action }, { timeout: 20000 }));
  }
  const args = [helper, action, "--host", process.env.QWEN_RADIANCE_CACHE_HOST || "ai"];
  for (const [flag, key] of [["--container", "QWEN_RADIANCE_CONTAINER"],
    ["--cache-root", "QWEN_RADIANCE_CACHE_ROOT"], ["--abi", "QWEN_RADIANCE_CACHE_ABI"]]) {
    if (process.env[key]) args.push(flag, process.env[key]);
  }
  const { stdout } = await exec("python3", args, { timeout: 20000, maxBuffer: 65536 });
  return validateBackendReport(JSON.parse(stdout));
}

export function backendStatusText(report) {
  const details = [];
  if (report.pinned === false) details.push("container differs from the pinned release");
  if (report.ready) details.push("API ready");
  if (report.active_requests !== undefined) details.push(`${report.active_requests} active, ${report.queued_requests ?? 0} queued request(s)`);
  if (report.busy && report.operation) details.push(report.operation.stage);
  else if (report.operation?.status === "failed") details.push(`Last ${report.operation.action} failed: ${report.operation.error}`);
  return statusLabel(`Backend: ${report.state}${details.length ? ` · ${details.join(" · ")}` : ""}`, 700);
}

function notifyReport(ctx, message, kind) {
  if (ctx.mode !== "tui") return ctx.ui.notify(message, kind);
  // Colour the severity label without overriding the report's own styling.
  const label = kind === "warning" ? "Warning: " : kind === "error" ? "Error: " : "";
  const prefix = label && (ctx.ui.theme?.fg?.(kind, label) ?? label);
  return ctx.ui.notify(`${prefix}${message}`, "info");
}

// Query the existing master only on /backend. Its TCP peer and -L destination
// describe different hops. Never infer either from the worker's HTTP port.
export async function readTunnelRoute(origin, { env = process.env, run = exec, read = readFile } = {}) {
  if (origin !== "http://127.0.0.1:18000" || env.QWEN_RADIANCE_LOCAL_PORT !== "18000" ||
      !["ai", "lewis@ai"].includes(env.QWEN_RADIANCE_CACHE_HOST) || env.QWEN_RADIANCE_BRIDGE_URL) return;
  try {
    const socket = join(env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`, "aimgr-tunnel/ssh");
    const { stdout } = await run("/usr/bin/ssh", ["-F", "/dev/null", "-S", socket, "-O", "conninfo", "ai"],
      { timeout: 500, maxBuffer: 8192 });
    const pid = stdout.match(/^Connection information for .* pid (\d+)\r?$/m)?.[1];
    const peer = stdout.match(/^[ \t]*tcp \S+ -> (\S+):(\d+)\r?$/m);
    if (!pid || !peer || !(+peer[2] > 0 && +peer[2] <= 65535)) return;
    const ip = peer[1].replace(/^\[(.*)\]$/, "$1");
    const family = isIP(ip);
    if (!family) return;
    const args = (await read(`/proc/${pid}/cmdline`, "utf8")).split("\0");
    const forward = args.find((arg, i) => args[i - 1] === "-L" && arg.startsWith("127.0.0.1:18000:"));
    const port = forward?.match(/^127\.0\.0\.1:18000:127\.0\.0\.1:(\d+)$/)?.[1];
    if (!(+port > 0 && +port <= 65535)) return;
    const address = family === 6 ? `[${ip}]` : ip;
    return `ssh (localhost:18000) → ai:sshd (${address}:${peer[2]}) → aimgr (localhost:${port})`;
  } catch { /* Missing tunnel metadata must never hide API health. */ }
}

async function nativeStatus(ctx, profile, action, fetchImpl, wall, readRoute) {
  const { model } = ctx;
  const origin = nativeTelemetryOrigin(model);
  const detailed = origin && action === "status";
  const relay = relayOrigin(origin);
  const [health, stats, telemetry, route] = await Promise.all([
    origin && readNativeHealth(origin, model.id, { fetchImpl, timeoutMs: 2000 }),
    detailed && readNativeSample(`${chatUrl(origin, "stats")}?${new URLSearchParams({ model: model.id })}`, fetchImpl),
    detailed && (relay ? readChatStatus(origin, profile.managedBackend, fetchImpl) :
      readManager(origin, fetchImpl).then(data => withModelIds(data, origin, fetchImpl))),
    detailed && (relay ? relayLabel() : readRoute(origin)),
  ]);
  if (ctx.signal?.aborted || ctx.model?.id !== model.id || ctx.model?.baseUrl !== model.baseUrl) return;
  const controller = !health?.apiAvailable && managedBackend()?.nativeStatus?.(model);
  if (action === "start") {
    const text = health?.apiAvailable ? health.text : controller ?? health?.text ?? "Backend API not configured";
    return ctx.ui.notify(`${profile.managedLabel} · ${text}`, health?.modelState === "failed" ? "error" :
      health?.apiAvailable && !["parked", "cold", "closing"].includes(health.modelState) ? "info" : "warning");
  }
  const state = health?.modelState ?? workerFallback(health, telemetry, profile.managedBackend);
  notifyReport(ctx, nativeBackendDetails(ctx, { profile, origin, route, health, stats, telemetry, controller, now: wall() }),
    state === "failed" ? "error" : health?.apiAvailable || state ? "info" : "warning");
}

export default function installBackend(pi, {
  run = backendCommand,
  fetchImpl = fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => performance.now(),
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  wall = Date.now,
  readLocal = readBackendLocalStatus,
  readRoute = readTunnelRoute,
} = {}) {
  let pending;
  let visible;
  let lastKnown;
  function publish(ctx, event) {
    if (hasChatStatus(ctx, ctx.model)) pi.events?.emit?.(CHAT_STATUS_EVENT, { model: ctx.model, ...event });
  }
  function reportLevel(ctx, snapshot, worker) {
    const status = chatStatus(snapshot, worker, ctx.model.id);
    publish(ctx, { status });
    return status.state === "failed" ? "error" : status.tone === "warning" ? "warning" : "info";
  }
  const monitors = new Set();
  const dispose = (monitor) => {
    if (monitor.disposed) return;
    monitor.disposed = true;
    if (monitor.timer !== undefined) clearIntervalFn(monitor.timer);
    monitor.ctx.signal?.removeEventListener?.("abort", monitor.cancel);
    if (pending === monitor && !monitor.failed) pi.events?.emit(BACKEND_OPERATION_EVENT, undefined);
    if (pending === monitor) publish(monitor.ctx, { operation: undefined });
    if (visible === monitor) {
      monitor.ctx.ui.setWidget?.(BACKEND_PROGRESS_KEY, undefined);
      visible = undefined;
    }
  };
  for (const event of ["session_switch", "session_tree", "session_shutdown"]) pi.on?.(event, () => {
    for (const monitor of monitors) dispose(monitor);
    pending = undefined;
  });
  pi.registerCommand("backend", {
    description: "Show GPU and CPU deployments, inspect details, or start or stop the selected backend.",
    getArgumentCompletions: (prefix) => [...ACTIONS, "details"].filter((value) => value.startsWith(prefix))
      .map((value) => ({ value, label: value })),
    handler: async (args, ctx) => {
      const details = args.trim() === "details";
      const action = details ? "status" : args.trim() || "status";
      if (!ACTIONS.has(action)) return ctx.ui.notify("usage: /backend [status|details|start|stop]", "error");
      const profile = piBackendFor(ctx.model);
      const modelId = ctx.model?.id;
      const chat = chatProfile(ctx.model);
      const origin = localTelemetryOrigin(ctx.model);
      // Read a single manager snapshot for all protocols. Older managers and
      // chat-only relays retain their existing, narrower status probes.
      if (action === "status" && profile?.managedBackend && connection.management &&
          origin && isAimgr(origin) && !relayOrigin(origin)) {
        const level = details ? "diagnostics" : "backend";
        const snapshot = await readNativeSample(origin + "/v1/telemetry?detail=" + level, fetchImpl, 4500);
        if (ctx.signal?.aborted || ctx.model?.id !== modelId || localTelemetryOrigin(ctx.model) !== origin) return;
        if (snapshot?.schema === "urn:aimgr:telemetry:v1" && snapshot.worker_status && snapshot.models &&
            Number.isSafeInteger(snapshot.observed_at_ms) && snapshot.observed_at_ms >= wall() - 10000 &&
            snapshot.observed_at_ms <= wall() + 1000) {
          const endpoint = await readRoute(origin) || origin;
          if (ctx.signal?.aborted || ctx.model?.id !== modelId || localTelemetryOrigin(ctx.model) !== origin) return;
          return notifyReport(ctx, backendSnapshotDetails(ctx, snapshot, endpoint, { details, now: wall() }),
            reportLevel(ctx, snapshot, profile.managedBackend));
        }
      }
      if (details && profile?.managedBackend) {
        ctx.ui.notify(relayOrigin(origin) || !connection.management ?
          "Manager diagnostics are unavailable on a chat-only connection. Showing chat status." :
          "Manager diagnostics unavailable. Showing basic status.", "warning");
      }
      if (chat && (!profile || profile.managedConnection === "aimgr-chat" || (relayOrigin(origin) && action !== "status"))) {
        if (action !== "status") {
          const advice = action === "start" ? " Use /load." : "";
          return ctx.ui.notify(`/backend ${action} is unavailable for ${chat.managedLabel} in this session.${advice}`, "warning");
        }
        const [gateway, route] = await Promise.all([
          readChatStatus(origin, chat.managedBackend, fetchImpl).then(data => withModelIds(data, origin, fetchImpl)),
          relayOrigin(origin) ? relayLabel() : origin && readRoute(origin),
        ]);
        if (ctx.signal?.aborted || ctx.model?.id !== modelId || localTelemetryOrigin(ctx.model) !== origin) return;
        return notifyReport(ctx, chatBackendDetails(ctx, chat, gateway, route || origin || "No local endpoint"),
          reportLevel(ctx, gateway, chat.managedBackend));
      }
      if (ctx.model && !profile?.managedBackend) {
        return ctx.ui.notify("This model is not managed by aimgr.", "info");
      }
      if (profile?.managedConnection === "systemd-fleet") {
        const label = profile.managedLabel;
        if (action === "stop") {
          const backend = managedBackend();
          if (!backend?.stopNative) return ctx.ui.notify(`/backend stop is unavailable for ${label}.`, "warning");
          publish(ctx, { operation: "unload" });
          try {
            await backend.stopNative(ctx.model, { signal: ctx.signal });
            if (!ctx.signal?.aborted) ctx.ui.notify(`${label} · Stopped`, "info");
          } catch (error) {
            if (!ctx.signal?.aborted) ctx.ui.notify(`${label} · ${statusLabel(error.stderr?.trim() || error.message, 300)}`, "error");
          } finally {
            publish(ctx, { operation: undefined });
          }
          return;
        }
        if (action === "start") {
          const backend = managedBackend();
          if (!backend?.startNative) return ctx.ui.notify(`${label} startup is unavailable in this Pi session.`, "error");
          publish(ctx, { operation: "load" });
          try {
            await backend.startNative(ctx.model, { signal: ctx.signal });
          } catch (error) {
            if (ctx.signal?.aborted) return;
            const detail = backend.nativeStatus?.(ctx.model) ?? error.message;
            return ctx.ui.notify(`${label} · ${statusLabel(detail, 300)}`, error.reason ? "warning" : "error");
          } finally {
            publish(ctx, { operation: undefined });
          }
          if (ctx.signal?.aborted) return;
        }
        return nativeStatus(ctx, profile, action, fetchImpl, wall, readRoute);
      }
      if (pending && action !== "status") return ctx.ui.notify("A backend operation is already pending. Use /backend status.", "warning");
      const mutation = action !== "status";
      const startingStage = action === "start" ? "Starting backend" : "Stopping backend";
      const monitor = { ctx, disposed: false, timer: undefined };
      monitors.add(monitor);
      if (mutation) pending = monitor;
      const panel = progressLine(action, now);
      const redraw = () => {
        if (!monitor.disposed && visible === monitor) ctx.ui.setWidget?.(BACKEND_PROGRESS_KEY, panel.lines());
      };
      const update = (report) => {
        panel.update(report);
        if (mutation && report.operation?.action === action) {
          if (report.operation.status === "failed") {
            monitor.failed = true;
            pi.events?.emit(BACKEND_OPERATION_EVENT, `Backend ${action} failed`);
            throw new Error(report.operation.error || "backend operation failed");
          }
          if (report.busy) {
            const stage = report.operation.stage;
            pi.events?.emit(BACKEND_OPERATION_EVENT, stage === "Starting operation" ? startingStage : stage);
          }
        }
        redraw();
      };
      monitor.cancel = () => dispose(monitor);
      ctx.signal?.addEventListener?.("abort", monitor.cancel, { once: true });
      if (ctx.signal?.aborted) dispose(monitor);
      // A concurrent /backend status must not replace a running start/stop panel.
      if (!monitor.disposed && !visible && ctx.ui.setWidget) {
        visible = monitor;
        redraw();
        monitor.timer = setIntervalFn(redraw, 100);
        monitor.timer?.unref?.();
      }
      let local, gateway, route;
      try {
        if (monitor.disposed) return;
        if (mutation) {
          publish(ctx, { operation: action === "start" ? "load" : "unload" });
          pi.events?.emit(BACKEND_OPERATION_EVENT, startingStage);
        }
        let report;
        if (mutation) report = validateBackendReport(await run(action));
        else {
          const origin = localTelemetryOrigin(ctx.model);
          const [hostResult, localResult, managerResult, routeResult] = await Promise.allSettled([
            run(action), readLocal(ctx, { now: wall() }),
            profile?.managedBackend && readManager(origin, fetchImpl).then(data => withModelIds(data, origin, fetchImpl)),
            profile?.managedBackend && readRoute(origin),
          ]);
          if (routeResult.status === "fulfilled") route = routeResult.value;
          if (managerResult.status === "fulfilled") gateway = managerResult.value;
          if (localResult.status === "fulfilled") local = localResult.value;
          if (hostResult.status === "rejected") throw hostResult.reason;
          report = validateBackendReport(hostResult.value);
        }
        if (report.host_control?.reachable !== false && typeof report.running === "boolean") lastKnown = { report, observed_at_ms: wall() };
        if (monitor.disposed) return;
        update(report);
        if (!mutation || !report.busy) {
          const kind = report.host_control?.reachable === false ? "error" : report.pinned ? "info" : "warning";
          if (mutation) ctx.ui.notify(backendStatusText(report), kind);
          else notifyReport(ctx, backendStatusDetails({ profile, modelId, gateway, route, report, local, lastKnown, now: wall(), theme: ctx.ui.theme }), kind);
          return;
        }
        const operation = report.operation?.id;
        if (!operation) throw new Error("backend operation identity unavailable");
        const deadline = now() + 16 * 60_000;
        while (now() < deadline) {
          await sleep(1000);
          if (monitor.disposed) return;
          report = validateBackendReport(await run("status"));
          if (monitor.disposed) return;
          if (report.operation?.id !== operation) throw new Error("backend operation changed; use /backend status");
          update(report);
          if (!report.busy) {
            if (report.operation.status !== "complete" || (action === "start" ? !report.ready : report.running)) {
              throw new Error("backend operation interrupted; use /backend status");
            }
            ctx.ui.notify(backendStatusText(report), "info");
            return;
          }
        }
        throw new Error("operation is still pending on the host; use /backend status");
      } catch (error) {
        if (monitor.disposed) return;
        if (mutation) ctx.ui.notify(statusLabel(`Backend ${action} failed: ${error.message}. Check /backend status before retrying.`, 700), "error");
        else notifyReport(ctx, backendStatusDetails({ profile, modelId, gateway, route, local, lastKnown, error, now: wall(), theme: ctx.ui.theme }), "error");
      } finally {
        dispose(monitor);
        monitors.delete(monitor);
        if (pending === monitor) pending = undefined;
      }
    },
  });
}
