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

const shortcuts = [
  ["↑ ↓", "Move between messages"], ["PgUp PgDn", "Move one page"], ["Home End", "First or last message"],
  ["Space", "Toggle whole message"], ["t", "Toggle the current turn"], ["r", "Mark start and end of range"],
  ["o", "Select through this message"], ["a", "Toggle all"], ["c", "Clear selection"],
  ["e", "Exclude selection"], ["s", "Restore selection"], ["h", "Exclude reasoning"], ["H", "Restore reasoning"],
  ["p", "Count the full base prompt"], ["u", "Undo last edit"], ["Enter", "Save"], ["Esc", "Cancel"],
];

export class ContextPicker {
  constructor({ rows, policy, messages, ctx, tui, theme, done, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi, preview }) {
    Object.assign(this, { rows, messages, ctx, tui, theme, done, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi, preview });
    this.original = clonePolicy(policy);
    this.policy = clonePolicy(policy);
    this.cursor = Math.max(0, rows.length - 1);
    this.selected = new Set();
    this.undo = [];
    this.anchor = undefined;
    this.helpOffset = undefined;
    this.notice = "";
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
    this.notice = part === "message" ? (excluded ? "Tool calls and their results stay together." : "Message restored to context.")
      : (excluded ? "Future reasoning stays in context." : "Reasoning restored to context.");
  }
  handleInput(data) {
    const key = (name) => this.matchesKey(data, name);
    if (key("?") || key("shift+/") || (this.helpOffset !== undefined && key("escape"))) {
      this.helpOffset = this.helpOffset === undefined ? 0 : undefined;
      this.redraw();
      return;
    }
    if (this.helpOffset !== undefined && !key("ctrl+c")) {
      if (key("down")) this.helpOffset++;
      if (key("up")) this.helpOffset--;
      if (key("pageDown")) this.helpOffset += this.pageSize;
      if (key("pageUp")) this.helpOffset -= this.pageSize;
      this.redraw();
      return;
    }
    if (key("escape") || key("ctrl+c")) { this.done(undefined); return; }
    this.notice = "";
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
          this.notice = "Base prompt includes system instructions, tools and template.";
        }
      }).catch(() => {
        if (!this.disposed) this.notice = "Exact count unavailable. Showing message estimates.";
      }).finally(() => { this.previewAbort = undefined; this.redraw(); });
    } else if (key("enter")) { this.done(this.policy); return; }
    this.redraw();
  }
  estimate(policy, excluded) {
    return this.readonlyTokens + this.rows.reduce((sum, row) => sum + (excluded.has(row.id) ? 0 :
      this.counts.get(row.id)[policy.thinking.has(row.id) ? "noThinking" : "all"]), 0);
  }
  render(width) {
    if (this.statistics?.revision !== this.revision) {
      const excluded = effectiveExclusions(this.rows, this.policy);
      this.statistics = { revision: this.revision, excluded, after: this.estimate(this.policy, excluded),
        pending: selectionChanges(this.original, this.policy).length };
    }
    const { excluded, after, pending } = this.statistics;
    const height = Math.max(1, this.tui.terminal?.rows ?? 30);
    const framed = width >= 32 && height >= 10;
    const size = Math.max(1, width - (framed ? 4 : 0));
    const fg = (color, text) => this.theme.fg(color, text);
    const muted = text => fg("muted", text);
    const accent = text => fg("accent", text);
    const measure = this.visibleWidth ?? (text => text.length);
    const fit = (text, columns = size) => this.truncateToWidth(text, columns, "…", true);
    const lines = [];
    const line = (text, focused = false) => {
      const body = fit(text);
      // Truncation resets all colours before the ellipsis, including the row background.
      const fill = focused && this.theme.bg
        ? this.theme.bg("selectedBg", body.replaceAll("\x1b[0m", "\x1b[0m" + (this.theme.getBgAnsi?.("selectedBg") ?? "")))
        : body;
      lines.push(framed ? fg("borderMuted", "│") + " " + fill + " " + fg("borderMuted", "│") : fill);
    };
    const rule = (label = "", left = "├", right = "┤") => {
      const content = label ? " " + this.truncateToWidth(label, width - 6, "…") + " " : "";
      lines.push(fg("borderMuted", left + "─") + accent(content) +
        fg("borderMuted", "─".repeat(width - measure(content) - 3) + right));
    };
    const pair = (left, right) => {
      const gap = size - measure(left) - measure(right);
      return gap >= 1 ? left + " ".repeat(gap) + right : left;
    };
    const finish = () => {
      if (framed) rule("", "╰", "╯");
      return lines;
    };

    if (this.helpOffset !== undefined) {
      if (framed) rule("Keyboard shortcuts", "╭", "╮");
      const help = shortcuts.map(([keys, action]) => accent(keys.padEnd(11)) + action);
      help.push("", muted("Paired tool calls and results stay together."),
        muted("Earlier compacted history stays in its checkpoint."));
      this.pageSize = Math.max(1, height - lines.length - Number(framed) - 1);
      this.helpOffset = Math.max(0, Math.min(this.helpOffset, help.length - this.pageSize));
      for (let i = 0; i < this.pageSize; i++) line(help[this.helpOffset + i] ?? "");
      if (height > 1) line(accent("Esc") + " Back" + (help.length > this.pageSize ? "   ↑↓ Scroll" : ""));
      return finish();
    }

    const result = this.previewResult;
    const before = result?.before ?? this.before, total = result?.after ?? after;
    const change = before !== total ? number(before) + " → " : "";
    const delta = before === total ? "" : "  " + (before > total
      ? fg("success", `−${number(before - total)}`) : fg("warning", `+${number(total - before)}`));
    const summary = result
      ? `Base prompt: ${number(before)} → ${number(total)} / ${number(result.capacity)} tok`
      : `≈${change}${number(total)} ${size >= 58 && !change ? "message tokens" : "tok"}`;
    const selectedCount = this.selected.size;
    const stats = [
      selectedCount && accent(`${selectedCount} selected`),
      excluded.size && muted(`${excluded.size} excluded`),
      pending && fg("warning", `${pending} pending`),
    ].filter(Boolean).join(muted(" · "));
    const position = `${this.rows.length ? this.cursor + 1 : 0} / ${this.rows.length} messages`;
    if (framed) rule("/context", "╭", "╮");
    if (height >= 4) {
      const compact = `${result ? "Base " : "≈"}${number(total)} tok`;
      const label = [summary + delta, summary, compact + delta, compact].find(item =>
        measure(item) + measure(stats) + 1 <= size);
      if (label) line(pair(label, stats || muted(position)));
      else {
        line(measure(summary) <= size ? summary : compact);
        if (stats && height >= 8) line(stats);
      }
    }
    const wide = size >= 48;
    const numberWidth = Math.max(3, String(this.rows.length).length);
    const columns = (id, type, tokens, body) => (wide ? muted(id.padStart(numberWidth)) + "  " : "") +
      type + "  " + (size >= 38 ? tokens + "  " : "") + body;
    if (height >= 10) {
      if (framed) rule();
      line("    " + columns("Msg", muted("Role       "), muted("≈ Tokens"), muted("Message")));
    }
    const footerRows = height >= 3 ? (height >= 12 ? 2 : 1) : 0;
    const available = height - lines.length - footerRows - (framed ? 2 : 0);
    const previewRows = height >= 15 && framed && this.rows.length
      ? Math.max(Math.min(6, Math.floor(height / 6)), available - this.rows.length - 1) : 0;
    this.pageSize = Math.max(1, available - (previewRows ? previewRows + 1 : 0));
    const start = Math.max(0, Math.min(this.cursor - Math.floor(this.pageSize / 2), this.rows.length - this.pageSize));
    for (let i = start; i < start + this.pageSize; i++) {
      const item = this.rows[i];
      if (!item) { line(i === 0 ? muted("No messages after the latest checkpoint.") : ""); continue; }
      const row = item;
      const type = plain(row.message.role);
      const color = type === "assistant" ? "text" : type === "user" ? "accent" : "muted";
      const tokens = this.counts.get(row.id)[this.policy.thinking.has(row.id) ? "noThinking" : "all"];
      const { id } = row;
      const focused = i === this.cursor;
      const hidden = excluded.has(id);
      const selected = this.selected.has(id);
      const marker = (focused ? accent("› ") : "  ") +
        (selected ? fg("success", "✓ ") : this.anchor === i ? accent("◆ ") : "  ");
      const body = rowSnippet(row.message).replace(/\s+/g, " ").trim();
      line(marker + columns(String(row.index + 1), fg(hidden ? "muted" : color, fit(type, 11)),
        muted(number(tokens).padStart(8)), hidden ? fg("error", "Excluded  ") + muted(body) : this.policy.thinking.has(id) ? muted("Reasoning excluded  ") + body : body), focused);
    }

    const focused = this.rows[this.cursor];
    if (previewRows) {
      rule(`Preview · Turn ${focused.turn} · ${plain(focused.message.role)}`);
      const content = snippet(focused.message).replace(/\t/g, "    ").trim();
      const wrapped = this.wrapTextWithAnsi?.(content, size) ?? content.split("\n");
      for (let i = 0; i < previewRows; i++) {
        const more = i === previewRows - 1 && wrapped.length > previewRows;
        line(more ? this.truncateToWidth(wrapped[i], size - 1, "") + "…" : wrapped[i] ?? "");
      }
    }
    if (framed) rule();
    const hint = (key, label) => accent(key) + " " + label;
    if (footerRows === 2) {
      const notice = this.previewAbort ? "Counting the base prompt…" : this.notice;
      const hints = [hint("Space", "Select"),
        hint("e", "Exclude msg"),
        hint("s", "Restore"), hint("u", "Undo"), hint("p", "Exact count"), hint("↑↓", "Move")];
      while (hints.length && measure(hints.join("  ")) > size) hints.pop();
      line(notice ? muted(notice) : hints.join("  "));
    }
    if (footerRows) {
      const actions = size < 31 ? "? Keys  Enter Save  Esc" :
        [hint("?", "Keys"), hint("Enter", "Save"), hint("Esc", "Cancel")].join("   ");
      line(pair(actions, muted("Transcript unchanged")));
    }
    return finish();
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
          overlayOptions: { width: "100%", maxHeight: "100%", anchor: "center" } });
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
