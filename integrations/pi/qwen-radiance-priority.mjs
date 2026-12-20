import { chatUrl, isAimgr } from "./qwen-api.mjs";
import { randomBytes } from "node:crypto";
import { radianceBridgeRequest, radianceBridgeUrl } from "./qwen-radiance-bridge.mjs";
import { piBackendFor } from "./pi-backends.mjs";
import { localTelemetryOrigin, nativeChatId, nativeTelemetryOrigin } from "./qwen-native-telemetry.mjs";

export const PRIORITY_ENTRY = "qwen-radiance-priority-v1";
const SCHEDULING_SCHEMA = "urn:qwen-r9700:chat-scheduling:v1";
const nativeLeases = globalThis[Symbol.for("coherence.pi.native-priority-owners")] ??= new WeakMap();
const radianceAnswers = globalThis[Symbol.for("coherence.pi.radiance-answer-owners")] ??= new WeakMap();
const installed = globalThis[Symbol.for("coherence.pi.priority-installations")] ??= new WeakSet();
const supportsRadianceLease = (ctx) => piBackendFor(ctx.model)?.answerPriority === "radiance-lease" &&
  (isAimgr(ctx.model.baseUrl) || Boolean(process.env.QWEN_RADIANCE_CACHE_ABI));
const modelKey = (model) => JSON.stringify([model?.provider, model?.id, model?.api, model?.baseUrl]);
const descriptions = [
  "normal scheduling",
  "take over at a response boundary and keep the GPU through tools until this answer finishes",
  "interrupt a lower-priority chat at the next safe GPU step and keep the GPU until this answer finishes",
];
const nonce = () => randomBytes(16).toString("hex");
const maxPriority = (s) => s.scheduling ? (s.control?.maxPriority ?? 0) : 2;
const availablePriority = (s) => s.priority <= maxPriority(s) ? s.priority : 0;

export function savedPriority(ctx, chatId) {
  const entry = ctx.sessionManager.getEntries().findLast((e) => e.type === "custom" && e.customType === PRIORITY_ENTRY &&
    (chatId === undefined || e.data?.chat_id === chatId));
  return [0, 1, 2].includes(entry?.data?.priority) ? entry.data.priority : 0;
}

export function requestPriority(ctx, model) {
  if (piBackendFor(model)?.answerPriority !== "request-queue" || !ctx.sessionManager?.getEntries) return 0;
  const id = nativeChatId(ctx);
  return id && savedPriority(ctx, id) === 1 ? 1 : 0;
}

// The same managed stream can use a gateway queue or an engine that
// implements the native ownership protocol. Never reuse a different chat's lease.
export function streamScheduling(ctx, model) {
  const owner = nativeLeases.get(ctx.sessionManager);
  const answer = nativeAnswerOwner(ctx, model);
  if (answer && owner.chat.id === nativeChatId(ctx)) {
    if (owner.control.scheduler === "native") {
      return { session_id: "coherence-" + owner.chat.id, coherence_answer: answer };
    }
    return { aimgr_priority: owner.confirmedPriority, aimgr_answer: answer };
  }
  return { aimgr_priority: requestPriority(ctx, model) };
}

export function activeNativePriorityChat(ctx, model) {
  const owner = nativeLeases.get(ctx.sessionManager);
  if (owner?.confirmedPriority > 0 && nativeAnswerOwner(ctx, model)) return owner.chat.id;
}

export function nativeAnswerOwner(ctx, model) {
  const owner = nativeLeases.get(ctx.sessionManager);
  if (owner?.active && owner.confirmedUntil > performance.now() && modelKey(owner.model) === modelKey(model)) {
    return owner.answer;
  }
}

export function radianceRequestOwnership(ctx, chat) {
  const owner = radianceAnswers.get(ctx.sessionManager);
  return { qwen_request_nonce: nonce(),
    qwen_answer: owner?.active && owner.chat.id === chat.id && modelKey(owner.model) === modelKey(ctx.model)
      ? owner.answer : undefined };
}

async function postScheduling(fetcher, url, headers, chat, update) {
  const response = await fetcher(url, { method: "POST", headers, body: JSON.stringify({ ...update, chat_id: chat.id }),
    redirect: "error", signal: AbortSignal.timeout(6500) });
  if (!response.ok) {
    await response.body?.cancel();
    throw Object.assign(new Error(response.status === 409 ? "Another Pi window owns this chat's priority." :
      "Chat scheduling update was rejected."), { status: response.status });
  }
  const result = await response.json();
  if (result?.applied !== true || result.priority !== update.priority)
    throw new Error("Backend did not confirm the priority update");
  return result;
}

function schedulingOrigin(model) {
  return isAimgr(model.baseUrl) || piBackendFor(model)?.answerPriority === "request-queue"
    ? localTelemetryOrigin(model) : nativeTelemetryOrigin(model);
}

async function schedulingControl(ctx, model, chat, fetcher) {
  const origin = schedulingOrigin(model);
  if (!origin || !model.id) return;
  const url = new URL(chatUrl(origin, "scheduling", { model: model.id }));
  try {
    const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
    if (!auth?.ok || schedulingOrigin({ ...model, baseUrl: auth.baseUrl ?? model.baseUrl }) !== origin) return;
    const headers = new Headers(auth.headers);
    if (auth.apiKey) headers.set("Authorization", `Bearer ${auth.apiKey}`);
    const response = await fetcher(url, { headers, redirect: "error", signal: AbortSignal.timeout(1200) });
    if (!response.ok) {
      await response.body?.cancel();
      // Old gateways expose only the write-only route for this adapter.
      // Negotiate before the first write, never replay a failed mutation.
      if ([404, 405].includes(response.status) && isAimgr(origin) && process.env.QWEN_RADIANCE_CACHE_ABI &&
          piBackendFor(model)?.answerPriority === "radiance-lease") {
        return { maxPriority: 2, send: (update) => legacyPriority(model, chat, update, fetcher) };
      }
      return;
    }
    const feature = await response.json();
    if (feature?.schema !== SCHEDULING_SCHEMA || ![1, 2].includes(feature.max_priority) ||
        feature.tool_grace_seconds !== 2 || feature.request_ownership !== true) return;
    const queued = piBackendFor(model)?.answerPriority === "request-queue";
    // Old native endpoints predate the explicit scheduler fields. A stream
    // needs positive identification before sending any ownership metadata.
    const scheduler = feature.scheduler ?? (queued ? undefined : "native");
    if (!["native", "aimgr"].includes(scheduler) ||
        (feature.scheduler !== undefined && (feature.answer_leases !== true ||
          !Number.isSafeInteger(feature.concurrent_requests) || feature.concurrent_requests < 1 ||
          typeof feature.preemption !== "boolean")) ||
        (scheduler === "aimgr" && (!queued || feature.max_priority !== 1 || feature.preemption))) return;
    const maxPriority = feature.preemption === false ? 1 : feature.max_priority;
    headers.set("Content-Type", "application/json");
    return { scheduler, maxPriority, send: (update) => postScheduling(fetcher, url, headers, chat, update) };
  } catch { return; }
}

async function legacyPriority(model, chat, update, fetcher) {
  const base = new URL(model.baseUrl);
  if (base.protocol !== "http:" || base.hostname !== "127.0.0.1" || !/^\/v1\/?$/.test(base.pathname))
    throw new Error("Priority needs the Radiance local API connection");
  const response = await fetcher(new URL(chatUrl(base, "legacyPriority")), {
    method: "POST", headers: { "Content-Type": "application/json" }, redirect: "error",
    body: JSON.stringify({ ...update, chat_id: chat.id, abi: process.env.QWEN_RADIANCE_CACHE_ABI }),
    signal: AbortSignal.timeout(6500),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(typeof result.error === "string" ? result.error : "Backend does not support priority yet");
  if (result?.applied !== true || result.priority !== update.priority) throw new Error("Backend did not confirm the priority update");
  return result;
}

export async function sendPriority(ctx, chat, update, fetcher = fetch) {
  if (radianceBridgeUrl()) {
    const result = await radianceBridgeRequest({ operation: "priority", chat, update }, { timeout: 6500, fetcher });
    if (result?.applied !== true || result.priority !== update.priority) throw new Error("Backend did not confirm the priority update");
    return result;
  }
  if (isAimgr(ctx.model.baseUrl)) {
    const control = await schedulingControl(ctx, ctx.model, chat, fetcher);
    if (!control) throw new Error("Scheduling endpoint unavailable");
    return control.send(update);
  }
  return legacyPriority(ctx.model, chat, update, fetcher);
}

// Installed by the existing cache extension so all launchers load the same
// command, with no prompt additions, fake user turns or separate tool calls.
export default function installPriority(pi, { identity, send = sendPriority,
  supports = supportsRadianceLease, fetcher = fetch, every = setInterval, clear = clearInterval } = {}) {
  if (installed.has(pi)) return;
  installed.add(pi);
  let state, commands = Promise.resolve();
  const notify = (ctx, text, kind = "info") => ctx.ui?.notify?.(text, kind);
  function select(ctx) {
    const kind = piBackendFor(ctx.model)?.answerPriority;
    if (kind === "native-lease" || kind === "request-queue") {
      const id = schedulingOrigin(ctx.model) && nativeChatId(ctx);
      if (id) return { chat: { id }, native: true, scheduling: true };
    } else if (identity && supports(ctx)) {
      return { chat: identity(ctx), scheduling: !radianceBridgeUrl() && isAimgr(ctx.model.baseUrl) };
    }
  }

  function make(ctx, selection) {
    const model = { ...ctx.model };
    const priority = savedPriority(ctx, selection.chat.id);
    return { ctx, model, ...selection, priority, client: nonce(), answer: nonce(),
      sequence: 0, active: false, timer: undefined, queue: Promise.resolve(), pending: 0, warned: false, touched: false };
  }

  function forgetLease(s) {
    if (s.native && nativeLeases.get(s.ctx.sessionManager) === s) nativeLeases.delete(s.ctx.sessionManager);
    if (!s.native && radianceAnswers.get(s.ctx.sessionManager) === s) radianceAnswers.delete(s.ctx.sessionManager);
  }

  function beginAnswer(s) {
    s.active = true;
    s.answer = nonce();
    s.touched = false;
    s.leasePriority = undefined;
    s.client = nonce();
    s.sequence = 0;
    if (!s.native) radianceAnswers.set(s.ctx.sessionManager, s);
  }

  async function confirmScheduling(s, refresh = false) {
    if (!s.scheduling || (s.control && !refresh)) return true;
    const probe = s.probe ??= schedulingControl(s.ctx, s.model, s.chat, fetcher);
    const control = await probe;
    if (s.probe === probe) {
      s.probe = undefined;
      if (control) {
        // A replacement worker has no record of the previous idle client.
        if (!s.active && s.control?.maxPriority === 1 && control.maxPriority === 2) {
          s.client = nonce();
          s.sequence = 0;
        }
        s.control = control;
      }
    }
    return Boolean(s.control);
  }

  function sync(s) {
    s.touched = true;
    const update = { client: s.client, answer: s.answer, sequence: ++s.sequence,
      priority: s.leasePriority ?? availablePriority(s), active: s.active };
    const { ctx, model, chat, control } = s;
    // Preserve start/change/heartbeat/release order even when a control request
    // takes longer than a tool. The backend also rejects stale sequence numbers.
    s.pending++;
    const operation = s.queue.catch(() => {}).then(async () => {
      if (!s.scheduling) return send({ ...ctx, model }, chat, update);
      const sentAt = performance.now();
      const result = await control.send(update);
      if (!s.native) return result;
      if (update.active && s.active && s.answer === update.answer) {
        s.confirmedPriority = update.priority;
        s.confirmedUntil = sentAt + 60_000;
        nativeLeases.set(ctx.sessionManager, s);
      } else forgetLease(s);
      return result;
    });
    s.queue = operation.finally(() => { s.pending--; });
    s.queue.catch(() => {});
    return operation;
  }
  function heartbeat(s) {
    if (s.timer !== undefined || !s.active || (!s.native && !s.touched)) return;
    s.timer = every(() => {
      if (!s.active || s.pending) return;
      sync(s).then(() => { s.warned = false; }).catch(() => {
        if (s.active && !s.warned) {
          s.warned = true;
          notify(s.ctx, "Could not renew scheduling for this answer. Its reservation may expire.", "warning");
        }
      });
    }, 10_000);
    s.timer?.unref?.();
  }
  async function release(s) {
    if (!s) return;
    clear(s.timer); s.timer = undefined;
    const wasActive = s.active;
    s.active = false;
    forgetLease(s);
    if (wasActive && s.touched) {
      try { await sync(s); }
      catch { notify(s.ctx, "Could not confirm the release of this answer’s scheduling reservation.", "warning"); }
    }
    forgetLease(s);
    s.control = undefined;
  }

  async function current(ctx, selection) {
    let s = state;
    if (!s || s.ctx.sessionManager !== ctx.sessionManager || s.chat.id !== selection.chat.id ||
        modelKey(s.model) !== modelKey(ctx.model)) {
      const previous = s;
      state = s = make(ctx, selection);
      await release(previous);
    }
    s.ctx = ctx;
    s.chat = selection.chat; // Compaction advances generation, never answer ownership.
    return s;
  }

  async function start(_event, ctx) {
    const selection = select(ctx);
    if (!selection) return;
    const s = await current(ctx, selection);
    if (s !== state || s.active) return;
    beginAnswer(s);
    if (!s.native && !s.priority) return;
    if (!await confirmScheduling(s) || s !== state || !s.active) return;
    try { await sync(s); }
    catch (error) {
      const conflict = error.status === 409 || error.message === "this chat has an active answer in another Pi window";
      if (conflict && s.active && s === state) {
        s.leasePriority = 0;
        s.sequence = 0; // A denied first acquisition does not register an owner.
        try {
          await sync(s);
          notify(ctx, error.message + " This answer will use normal scheduling.", "warning");
        } catch (fallbackError) {
          notify(ctx, `Could not confirm normal scheduling for this answer. ${fallbackError.message}`, "warning");
        }
      } else notify(ctx, `Answer lease was not confirmed. ${error.message}`, "warning");
    }
    heartbeat(s);
  }
  pi.registerCommand("priority", {
    description: "Show or set the saved priority for this chat",
    handler: (args, ctx) => {
      const operation = commands.catch(() => {}).then(async () => {
        const value = args.trim();
        if (value && !/^[012]$/.test(value)) return notify(ctx, "Usage: /priority [0|1|2]", "warning");
        try {
          const selection = select(ctx);
          if (!selection) return notify(ctx, piBackendFor(ctx.model)?.answerPriority
            ? "Priority is unavailable for this chat. It requires a saved session and scheduling support."
            : "Priority controls are unavailable for the selected model.", "info");
          const s = await current(ctx, selection);
          const refresh = value === "2" && s.control?.maxPriority === 1;
          if (!await confirmScheduling(s, refresh)) return notify(ctx, "The selected backend has no confirmed answer-priority endpoint", "warning");
          if (s !== state) throw new Error("The selected chat or model changed");
          if (Number(value) > maxPriority(s)) return notify(ctx, "Usage for this backend is /priority [0|1]. Running requests cannot be interrupted.", "warning");
          const describe = priority => priority === 1 && s.control?.scheduler === "aimgr"
            ? "prefer this answer in the worker queue, with a short reservation between tool calls"
            : descriptions[priority];
          if (!value) {
            const priority = availablePriority(s);
            const detail = priority === s.priority ? "Equal priorities use normal scheduling." :
              `Saved priority ${s.priority} is unavailable on this backend.`;
            return notify(ctx, `Chat priority: ${priority} — ${describe(priority)}. ${detail}`);
          }
          const previous = s.priority;
          const previousLease = s.leasePriority;
          s.leasePriority = undefined;
          s.priority = Number(value);
          // Commands execute immediately even while Pi is streaming or in a tool.
          if (!s.active && ctx.isIdle?.() === false) beginAnswer(s);
          try { await sync(s); }
          catch (error) {
            s.priority = previous;
            s.leasePriority = previousLease;
            // A timed-out utility may still reach the engine. Order a correction
            // after it; sequence validation prevents late traffic reversing it.
            sync(s).catch(() => {});
            throw error;
          }
          pi.appendEntry(PRIORITY_ENTRY, { priority: s.priority, chat_id: s.chat.id });
          clear(s.timer); s.timer = undefined; heartbeat(s);
          notify(ctx, `Chat priority: ${s.priority} — ${describe(s.priority)}.`);
        } catch (error) {
          notify(ctx, (value ? "Priority change was not confirmed: " : "Could not read chat priority: ") + error.message, "error");
        }
      });
      commands = operation;
      return operation;
    },
  });
  pi.on("agent_start", start);
  // agent_end can be followed by automatic recovery/compaction. agent_settled
  // is the patched Pi boundary after the entire answer and all its tools.
  pi.on("agent_settled", () => release(state));
  pi.on("session_shutdown", () => release(state));
  for (const event of ["session_start", "session_switch"]) pi.on(event, async (_event, ctx) => {
    const previous = state;
    state = undefined;
    await release(previous);
    if (ctx.isIdle?.() === false) await start(_event, ctx);
  });
  pi.on("model_select", async (event, ctx) => {
    if (!state || modelKey(state.model) === modelKey(event.model ?? ctx.model)) return;
    const previous = state;
    state = undefined;
    await release(previous);
  });
}
