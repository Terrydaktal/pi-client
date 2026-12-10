import { inspect } from "node:util";
import { getCompactionProgress } from "./qwen-radiance-compaction-progress.mjs";
import { requireRadianceConnection } from "./qwen-radiance-connection.mjs";
import { withFutureThinking } from "./qwen-radiance-thinking.mjs";
import { piBackendFor } from "./pi-backends.mjs";
import { CONTEXT_POLICY_ENTRY, DELETED_BLOCK_ENTRY, RESTORED_BLOCK_ENTRY, contextPolicy, clonePolicy, contextRows, changeSelection,
  effectiveExclusions, selectionChanges, filterContext, hasThinking, estimateMessageTokens, clearContextFailure,
  prepareContextBlockDeletion, prepareContextBlockRestoration } from "./qwen-context-policy.mjs";

const CAPTURE = "QWEN_CONTEXT_PREVIEW_BEFORE_NETWORK";
const number = (n) => n.toLocaleString("en-GB");
// Terminal content is untrusted. Snippets stay in the local picker; no snippet,
// message body, arguments or token vector is written to policy metadata/logs.
const plain = (text) => String(text).replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\))/g, "")
  .replace(/[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, "");
const excerpt = (text) => {
  const value = String(text);
  return plain(value.slice(0, 4096)) + (value.length > 4096 ? "…" : "");
};
function snippet(message) {
  if (message.role === "bashExecution") return `!${excerpt(message.command ?? "")}\n${excerpt(message.output ?? "")}`;
  if (typeof message.content === "string") return excerpt(message.content);
  return (message.content ?? []).slice(0, 3).map((block) => {
    if (block?.type === "text") return excerpt(block.text ?? "");
    if (block?.type === "thinking") return `[thinking] ${excerpt(block.thinking ?? "")}`;
    if (block?.type === "toolCall") return `[${excerpt(block.name)}] ${excerpt(inspect(block.arguments ?? {}, {
      depth: 1, maxArrayLength: 8, maxStringLength: 512, customInspect: false, breakLength: Infinity,
    }))}`;
    return block?.type === "image" ? "[image]" : "";
  }).filter(Boolean).join("\n");
}
function rowSnippet(message) {
  if (!Array.isArray(message.content)) return snippet(message);
  const preferred = message.content.find((block) => block?.type === "text" && block.text?.slice(0, 4096).trim()) ??
    message.content.find((block) => block?.type === "toolCall") ?? message.content.find((block) => block?.type === "thinking");
  return preferred ? snippet({ ...message, content: [preferred] }) : snippet(message);
}

export async function previewContextTokens(pi, ctx, policy, dependencies, signal) {
  const { convertToLlm } = dependencies;
  const counter = await createManagedPromptCounter(ctx, dependencies, signal);
  const allTools = new Map(pi.getAllTools().map((tool) => [tool.name, tool]));
  const tools = pi.getActiveTools().map((name) => allTools.get(name));
  if (tools.some((tool) => !tool)) throw new Error("An active tool schema is missing");
  const source = ctx.sessionManager.buildSessionContext().messages;
  const saved = contextPolicy(ctx);
  const count = selected => counter({ systemPrompt: ctx.getSystemPrompt(),
    messages: convertToLlm(filterContext(source, ctx, selected)), tools }, pi.getThinkingLevel(), selected.preserveFutureThinking);
  const before = await count(saved);
  const unchanged = saved.preserveFutureThinking === policy.preserveFutureThinking && !selectionChanges(saved, policy).length;
  const after = unchanged ? before : await count(policy);
  return { before, after, capacity: ctx.model.contextWindow };
}

export async function createManagedPromptCounter(ctx, { streamSimpleOpenAICompletions, fetcher = fetch }, signal, selectedModel = ctx.model) {
  if (!piBackendFor(selectedModel)?.tokenizer) throw new Error("This backend has no exact prompt-count endpoint");
  const auth = await ctx.modelRegistry.getApiKeyAndHeaders(selectedModel);
  if (!auth.ok) throw new Error("Cannot authenticate the tokenizer");
  const model = { ...selectedModel, baseUrl: auth.baseUrl ?? selectedModel.baseUrl };
  const backend = piBackendFor(model);
  const base = model.baseUrl.replace(/\/+$/, "");
  if (!base.endsWith("/v1") || !backend?.tokenizer) {
    throw new Error("Tokenizer connection is not configured");
  }
  if (backend.requireSupervisor) await requireRadianceConnection(model, { signal, fetcher });
  const headers = { "Content-Type": "application/json", ...(auth.apiKey ? { Authorization: `Bearer ${auth.apiKey}` } : {}),
    ...Object.fromEntries(Object.entries(auth.headers ?? {}).filter(([, value]) => value != null)) };
  return async (context, reasoning, preserveThinking) => {
    let payload;
    const capture = await streamSimpleOpenAICompletions(model, context, { ...auth,
      reasoning, maxTokens: 1, signal,
      onPayload: (value) => { payload = value; throw new Error(CAPTURE); },
      fetch: () => { throw new Error("Context preview must not request model generation"); },
    }).result();
    if (!payload || capture.errorMessage !== CAPTURE) throw new Error("Could not prepare the tokenizer prompt");
    payload = withFutureThinking(payload, { model }, preserveThinking === true);
    const prompt = { model: payload.model, messages: payload.messages, tools: payload.tools,
      chat_template_kwargs: payload.chat_template_kwargs };
    const { url, payload: tokenizerPayload } = backend.tokenizer.request(base, prompt);
    const response = await fetcher(url, { method: "POST", headers, signal, redirect: "error",
      body: JSON.stringify(tokenizerPayload) });
    if (!response.ok) throw new Error(`Tokenizer returned HTTP ${response.status}`);
    const tokens = backend.tokenizer.readCount(await response.json());
    if (!Number.isSafeInteger(tokens) || tokens < 0) {
      throw new Error("Tokenizer returned an invalid token count");
    }
    return tokens;
  };
}

export class ContextPicker {
  constructor({ rows, policy, messages, ctx, tui, theme, done, matchesKey, truncateToWidth, preview }) {
    Object.assign(this, { rows, messages, ctx, tui, theme, done, matchesKey, truncateToWidth, preview });
    this.original = clonePolicy(policy);
    this.policy = clonePolicy(policy);
    this.cursor = Math.max(0, rows.length - 1);
    this.selected = new Set();
    this.undo = [];
    this.anchor = undefined;
    this.notice = "Selections affect model context; the saved transcript stays intact.";
    this.previewResult = undefined;
    this.revision = 0;
    this.disposed = false;
    this.counts = new Map(rows.map((row) => [row.id, { all: estimateMessageTokens(row.message),
      noThinking: hasThinking(row.message) ? estimateMessageTokens({ ...row.message,
        content: row.message.content.filter((block) => block?.type !== "thinking") }) : estimateMessageTokens(row.message) }]));
    this.readonlyTokens = Math.max(0, messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0) -
      rows.reduce((sum, row) => sum + this.counts.get(row.id).all, 0));
    this.before = this.estimate(this.original, effectiveExclusions(this.rows, this.original));
  }
  invalidate() {}
  dispose() { this.disposed = true; this.previewAbort?.abort(); }
  redraw() { if (!this.disposed) this.tui.requestRender(); }
  ids() { return this.selected.size ? [...this.selected] : [this.rows[this.cursor]?.id].filter(Boolean); }
  apply(part, excluded) {
    const next = changeSelection(this.rows, this.policy, this.ids(), part, excluded);
    if (selectionChanges(this.policy, next).length) {
      this.undo.push(clonePolicy(this.policy));
      this.policy = next;
      this.revision++;
      this.previewResult = undefined;
    }
    this.notice = part === "message" ? (excluded ? "Exclude from context (tool calls and their results stay together)." : "Restore to context.")
      : (excluded ? "Exclude selected thinking; future thinking is retained." : "Restore selected thinking to context.");
  }
  handleInput(data) {
    const key = (name) => this.matchesKey(data, name);
    if (key("escape") || key("ctrl+c")) { this.done(undefined); return; }
    if (key("up")) this.cursor = Math.max(0, this.cursor - 1);
    else if (key("down")) this.cursor = Math.min(this.rows.length - 1, this.cursor + 1);
    else if (key("pageUp")) this.cursor = Math.max(0, this.cursor - this.pageSize);
    else if (key("pageDown")) this.cursor = Math.min(this.rows.length - 1, this.cursor + this.pageSize);
    else if (key("home")) this.cursor = 0;
    else if (key("end")) this.cursor = Math.max(0, this.rows.length - 1);
    else if (key("space")) {
      const id = this.rows[this.cursor]?.id;
      if (id) { if (this.selected.has(id)) this.selected.delete(id); else this.selected.add(id); }
    } else if (key("t")) {
      const turn = this.rows[this.cursor]?.turn;
      const ids = this.rows.filter((row) => row.turn === turn).map((row) => row.id);
      const selected = ids.every((id) => this.selected.has(id));
      for (const id of ids) { if (selected) this.selected.delete(id); else this.selected.add(id); }
    } else if (key("r")) {
      if (this.anchor === undefined) { this.anchor = this.cursor; this.notice = "Range start set; move to the end and press r again."; }
      else {
        for (let i = Math.min(this.anchor, this.cursor); i <= Math.max(this.anchor, this.cursor); i++) this.selected.add(this.rows[i].id);
        this.anchor = undefined;
        this.notice = "Range selected.";
      }
    } else if (key("o")) {
      for (const row of this.rows.slice(0, this.cursor + 1)) this.selected.add(row.id);
      this.notice = "Selected all messages through the cursor (oldest first).";
    } else if (key("a")) {
      if (this.selected.size === this.rows.length) this.selected.clear();
      else for (const row of this.rows) this.selected.add(row.id);
    } else if (key("c")) { this.selected.clear(); this.anchor = undefined; }
    else if (key("e")) this.apply("message", true);
    else if (key("s")) this.apply("message", false);
    else if (key("h")) this.apply("thinking", true);
    else if (key("shift+h") || data === "H") this.apply("thinking", false);
    else if (key("u")) {
      if (this.undo.length) { this.policy = this.undo.pop(); this.revision++; this.previewResult = undefined; this.notice = "Undid the last pending change."; }
    } else if (key("p")) {
      if (this.previewAbort) return;
      const revision = this.revision, policy = clonePolicy(this.policy);
      const controller = new AbortController();
      this.previewAbort = controller;
      this.notice = "Counting the rendered prompt with the CPU tokenizer…";
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]);
      void this.preview(policy, signal).then((result) => {
        if (revision === this.revision && !this.disposed) {
          this.previewResult = result;
          this.notice = "Counts the saved context, base system prompt, tool schemas and template before per-turn additions.";
        }
      }).catch(() => {
        if (!this.disposed) this.notice = "Exact preview unavailable; selections are unchanged. Message counts are estimates.";
      }).finally(() => { this.previewAbort = undefined; this.redraw(); });
    } else if (key("enter")) { this.done(this.policy); return; }
    this.redraw();
  }
  estimate(policy, excluded) {
    return this.readonlyTokens + this.rows.reduce((sum, row) => sum + (excluded.has(row.id) ? 0 :
      this.counts.get(row.id)[policy.thinking.has(row.id) ? "noThinking" : "all"]), 0);
  }
  render(width) {
    const fit = (value) => this.truncateToWidth(value, Math.max(1, width));
    if (this.statistics?.revision !== this.revision) {
      const excluded = effectiveExclusions(this.rows, this.policy);
      this.statistics = { revision: this.revision, excluded, after: this.estimate(this.policy, excluded),
        pending: selectionChanges(this.original, this.policy).length };
    }
    const { excluded, after, pending } = this.statistics;
    const before = this.before, result = this.previewResult;
    const header = result
      ? `Base prompt: ${number(result.before)} → ${number(result.after)} / ${number(result.capacity)} tok · ${number(result.before - result.after)} freed`
      : `Message estimate: ≈${number(before)} → ≈${number(after)} tok (excludes system prompt, tools and template)`;
    const lines = [this.theme.fg("accent", "/context — choose what the model remembers"), header,
      `${this.selected.size} selected · ${pending} pending changes · ${excluded.size} excluded messages`,
      "↑↓ move · Space select · t turn · r range · o older · a all · c clear selection",
      "e exclude message · s restore message · h exclude thinking · H restore thinking",
      "p exact count · u undo change · Enter save · Esc cancel", ""];
    this.pageSize = Math.max(1, Math.min(12, (this.tui.terminal?.rows ?? 30) - 16));
    const start = Math.max(0, Math.min(this.cursor - Math.floor(this.pageSize / 2), this.rows.length - this.pageSize));
    for (const row of this.rows.slice(start, start + this.pageSize)) {
      const state = excluded.has(row.id) ? "excluded" : this.policy.thinking.has(row.id) ? "no thinking" : "included";
      const label = plain(row.message.role === "toolResult" ? `tool ${row.message.toolName ?? "result"}` : row.message.role);
      const line = `${row.index === this.cursor ? "›" : " "} [${this.selected.has(row.id) ? "x" : " "}] ${row.index + 1}. ${label} · ${state} · ` +
        `≈${number(this.counts.get(row.id).all)} tok · ${rowSnippet(row.message).replace(/\s+/g, " ")}`;
      lines.push(row.index === this.cursor ? this.theme.fg("accent", fit(line)) : fit(line));
    }
    if (!this.rows.length) lines.push("No individual messages remain after the latest checkpoint.");
    const focused = this.rows[this.cursor];
    if (focused) {
      lines.push("", `Message ${this.cursor + 1} · turn ${focused.turn}${hasThinking(focused.message) ? " · contains thinking" : ""}`);
      lines.push(...snippet(focused.message).split("\n").filter(Boolean).slice(0, 3));
    }
    lines.push("", this.notice, "Earlier compacted history is represented by the checkpoint, not individual messages.");
    return lines.map(fit);
  }
}

function canEditContext(ctx, command) {
  if (!ctx.isIdle() || getCompactionProgress(ctx)?.snapshot().state === "running") {
    ctx.ui.notify(`Stop generation or compaction with Escape before ${command}.`, "warning");
    return false;
  }
  if (ctx.contextFilterErrorsPropagate !== true) {
    ctx.ui.notify(`Restart Pi to activate the installed context-safety runtime patch before using ${command}.`, "warning");
    return false;
  }
  return true;
}

function changeBlocks(pi, args, ctx, restore) {
  const command = restore ? "/undelete" : "/delete";
  const input = args.trim();
  const all = restore && input === "all";
  const match = /^last(?:\s+([0-9]+))?$/.exec(input);
  const count = Number(match?.[1] ?? 1);
  if (!all && (!match || !Number.isSafeInteger(count) || count < 1)) {
    const usage = `${command} last [count]${restore ? " or /undelete all" : ""}`;
    ctx.ui.notify(`Usage: ${usage}. Count must be a positive whole number.`, "warning");
    return;
  }
  if (!canEditContext(ctx, `${command} ${all ? "all" : "last"}`)) return;

  const prepare = restore ? prepareContextBlockRestoration : prepareContextBlockDeletion;
  const entryType = restore ? RESTORED_BLOCK_ENTRY : DELETED_BLOCK_ENTRY;
  const completed = restore ? "Restored" : "Marked";
  let changed = 0;
  let planned = count;
  try {
    const { targets, policy, includesCompactedHistory } = prepare(ctx, all ? Infinity : count);
    if (all) planned = targets.length;
    if (!targets.length) {
      const notice = restore ? "There are no deleted blocks to restore." : "There is no message or block to delete.";
      ctx.ui.notify(notice, "info");
      return;
    }
    filterContext(ctx.sessionManager.buildSessionContext().messages, ctx, policy);
    for (const target of targets) {
      pi.appendEntry(entryType, { version: 1, ...target });
      changed++;
    }
    if (all || changed < count) {
      ctx.ui.notify(`${completed} all ${changed} available ${changed === 1 ? "block" : "blocks"}.`, "info");
    }
    if (includesCompactedHistory) {
      const notice = restore ? "Blocks from before the checkpoint stay in saved history. The existing compaction summary still represents that part of the context."
        : "The existing compaction summary may still include marked blocks from before the checkpoint.";
      ctx.ui.notify(notice, "info");
    }
  } catch (error) {
    const action = restore ? "restore" : "delete";
    const outcome = changed ? `${completed} ${changed} of ${planned} blocks before an error` : `Could not ${action} chat blocks`;
    ctx.ui.notify(`${outcome}: ${error.message}`, "error");
  } finally {
    if (changed) clearContextFailure(ctx);
  }
}

export function installContextPicker(pi, dependencies) {
  const { Text } = dependencies;
  if (Text) pi.registerEntryRenderer(CONTEXT_POLICY_ENTRY, (entry, _options, theme) => {
    const changes = entry.data?.changes ?? [];
    const count = (part, excluded) => changes.filter((change) => change.part === part && change.excluded === excluded).length;
    return new Text(theme.fg("dim", `Context updated: ${count("message", true)} messages excluded, ${count("message", false)} restored; ` +
      `${count("thinking", true)} thinking blocks excluded, ${count("thinking", false)} restored.`), 0, 0);
  });
  pi.registerCommand("delete", {
    description: "Use /delete last [count] to exclude recent user messages, reasoning, tool calls, or answers from context and mark them in the chat.",
    handler: (args, ctx) => changeBlocks(pi, args, ctx, false),
  });
  pi.registerCommand("undelete", {
    description: "Use /undelete last [count] to restore recent deletions or /undelete all to restore every deleted block on this chat branch.",
    getArgumentCompletions: (prefix) => ["last", "all"].filter((value) => value.startsWith(prefix))
      .map((value) => ({ value, label: value })),
    handler: (args, ctx) => changeBlocks(pi, args, ctx, true),
  });
  pi.registerCommand("context", {
    description: "Choose messages or thinking to exclude from model context without deleting the transcript. /context undo restores the last change.",
    handler: async (args, ctx) => {
      if (!["", "undo", "status"].includes(args.trim())) { ctx.ui.notify("Usage: /context [undo|status]", "warning"); return; }
      if (!canEditContext(ctx, "/context")) return;
      const before = contextPolicy(ctx), rows = contextRows(ctx);
      if (args.trim() === "status") {
        const activeIds = new Set(rows.map((row) => row.id));
        const excluded = effectiveExclusions(rows, before);
        ctx.ui.notify(`Active context: ${rows.length} messages; ${rows.filter((row) => excluded.has(row.id)).length} excluded; ` +
          `${[...before.thinking].filter((id) => activeIds.has(id)).length} with thinking excluded. Saved transcript retained.`, "info"); return;
      }
      let after, undoOf;
      const leaf = ctx.sessionManager.getLeafId();
      if (args.trim() === "undo") {
        const changes = ctx.sessionManager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === CONTEXT_POLICY_ENTRY);
        const undone = new Set(changes.map((entry) => entry.data.undoOf).filter(Boolean));
        const last = changes.findLast((entry) => !entry.data.undoOf && !undone.has(entry.id));
        if (!last) { ctx.ui.notify("No context selection to undo on this branch.", "info"); return; }
        // Re-evaluate the branch before that entry, then revert only the parts it
        // changed. Later /purge-thinking decisions for other entries stay intact.
        const branch = ctx.sessionManager.getBranch();
        const earlier = contextPolicy({ ...ctx, sessionManager: { getBranch: () => branch.slice(0, branch.findIndex((entry) => entry.id === last.id)),
          buildContextEntries: () => ctx.sessionManager.buildContextEntries() } });
        after = clonePolicy(before);
        for (const change of last.data.changes) {
          const key = change.part === "message" ? "excluded" : "thinking";
          if (earlier[key].has(change.entryId)) after[key].add(change.entryId); else after[key].delete(change.entryId);
        }
        undoOf = last.id;
      } else {
        if (ctx.mode && ctx.mode !== "tui") { ctx.ui.notify("/context needs the interactive terminal. /context status and undo work in other modes.", "warning"); return; }
        after = await ctx.ui.custom((tui, theme, _keybindings, done) => new ContextPicker({ rows, policy: before,
          messages: ctx.sessionManager.buildSessionContext().messages, ctx, tui, theme, done, ...dependencies,
          preview: (policy, signal) => previewContextTokens(pi, ctx, policy, dependencies, signal) }), { overlay: true,
          overlayOptions: { width: "95%", maxHeight: "95%", anchor: "center" } });
        if (!after) return;
      }
      if (!ctx.isIdle() || ctx.sessionManager.getLeafId() !== leaf) {
        ctx.ui.notify("The chat changed while /context was open; selections were not saved.", "warning"); return;
      }
      const changes = selectionChanges(before, after);
      if (!changes.length && !undoOf) { ctx.ui.notify("Context unchanged.", "info"); return; }
      filterContext(ctx.sessionManager.buildSessionContext().messages, ctx, after); // Validate before persisting.
      pi.appendEntry(CONTEXT_POLICY_ENTRY, { version: 1, changes, preserveFutureThinking: after.preserveFutureThinking,
        ...(undoOf ? { undoOf } : {}) });
      clearContextFailure(ctx);
      ctx.ui.notify(`${undoOf ? "Undid the last context selection" : "Saved context selection"}. Transcript retained; the next request may rebuild the changed cache prefix.`, "info");
    },
  });
}
