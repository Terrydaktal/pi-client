import { stripTerminalSequences, wrapTextWithAnsi } from "./utils.js";
import { isImageLine } from "./terminal-image.js";

export const RENDER_CHUNKS = Symbol.for("pi.tui.renderChunks");
export const EDITOR_ONLY_INPUT = Symbol("editorOnlyInput");
const SCROLLBACK_SOURCE = Symbol.for("pi.tui.scrollbackSource");
const SCROLLBACK_TOOL = Symbol.for("pi.tui.scrollbackTool");
let capture;
let layoutOutput;

function componentRows(component, width) {
  return typeof component[RENDER_CHUNKS] === "function"
    ? component[RENDER_CHUNKS](width)
    : [component.render(width)];
}

export function renderOutputComponent(component, width) {
  if (layoutOutput?.root !== component) return component.render(width);
  let lines = layoutOutput.rows.get(width);
  if (lines) return lines;
  const previous = layoutOutput.reuse?.get(width);
  lines = previous ?? component.render(width).slice();
  layoutOutput.reused ||= Boolean(previous);
  layoutOutput.rows.set(width, lines);
  return lines;
}

export function captureLayoutOutput(tui, width, height, draw) {
  const root = tui.outputDeferredRoot;
  if (!root) return draw();
  const previous = tui.previousLayoutOutput;
  const canReuse = tui.reuseQueuedOutput && !tui.hasOverlayEntries && !tui.activeSearch &&
    !tui.uploadedKittyImages.size && root === previous?.root &&
    width === previous.width && height === previous.height;
  const saved = layoutOutput;
  layoutOutput = { root, width, height, rows: new Map(), reuse: canReuse ? previous.rows : undefined };
  try {
    const result = draw();
    tui.previousLayoutOutput = { root, width, height, rows: layoutOutput.rows };
    if (layoutOutput.reused) tui.requestRender();
    return result;
  } finally {
    layoutOutput = saved;
  }
}

function containsTable(token) {
  if (token.type === "table") return true;
  if (token.type === "list") return token.items.some((item) => item.tokens?.some(containsTable));
  return token.type === "blockquote" && token.tokens?.some(containsTable);
}

function splitsTable(component, text, offset) {
  if (offset <= 0 || offset >= text.length || !text.includes("|")) return false;
  const normalize = (value) => value.replace(/\r\n?/g, "\n").replace(/\t/g, "   ");
  const source = normalize(text);
  const boundary = normalize(text.slice(0, offset)).length;
  const tokens = component.lexMarkdown(text);
  let end = 0;
  for (const token of tokens) {
    const start = source.indexOf(token.raw, end);
    // Some block extensions can normalize their source. If the position is
    // uncertain, keep the entire table together rather than pinning a suffix.
    if (start < 0) return tokens.some(containsTable);
    if (start >= boundary) return false;
    end = start + token.raw.length;
    if (end > boundary) return containsTable(token);
  }
  return false;
}

function canRetainTableWidths(component) {
  return !Object.hasOwn(component, "render") && !Object.hasOwn(component, RENDER_CHUNKS);
}

// Context deletion adds a renderer on the Markdown instance and restoration
// removes it. A reused component can therefore paint the same text differently.
function sameSourceRenderer(previous, component) {
  return previous && previous.render === component.render && previous.renderChunks === component[RENDER_CHUNKS];
}

export function renderChunks(component, width) {
  const frame = capture;
  if (!frame) return componentRows(component, width);
  if (component === frame.outputRoot) return renderOutputRoot(frame, component, width);
  const row = frame.row;
  const source = component[SCROLLBACK_SOURCE];
  const chunks = source ? renderSource(component, width, source, row) : componentRows(component, width);
  frame.row = row + chunks.reduce((total, chunk) => total + chunk.length, 0);
  const tool = component[SCROLLBACK_TOOL]?.();
  if (tool) {
    frame.cards.set(component, { ...tool, chunks, row, end: frame.row });
  } else if (typeof component.setQueryPrefill === "function") {
    const child = component.children?.at(-1);
    // User and skill invocation cards put their exact formatted receipt last.
    const footer = component.queryPrefill && (child?.children?.at(-1) ?? child);
    const message = footer?.text ? stripTerminalSequences(footer.text) : undefined;
    frame.cards.set(component, { message, chunks, row, end: frame.row });
  }
  return chunks;
}

function renderOutputRoot(frame, component, width) {
  const row = frame.row;
  // Reuse only a complete subtree at its previous physical position.
  const saved = frame.reuseOutputRoot;
  if (saved?.component === component && saved.row === row) {
    for (const [key, source] of saved.sources) frame.sources.set(key, source);
    for (const [key, card] of saved.cards) frame.cards.set(key, card);
    frame.row = saved.end;
    frame.outputRootSnapshot = saved;
    frame.reusedOutput = true;
    return saved.chunks;
  }

  const sources = frame.sources;
  const cards = frame.cards;
  frame.sources = new Map();
  frame.cards = new Map();
  try {
    let chunks = componentRows(component, width).map((rows) =>
      Object.isFrozen(rows) ? rows : Object.freeze(rows.slice()));
    const cutoff = findOutputAppendCutoff(frame, component, chunks, row);
    if (cutoff !== undefined) {
      chunks = truncateOutputChunks(chunks, cutoff - row);
      for (const [key, card] of frame.cards) {
        if (card.row >= cutoff) frame.cards.delete(key);
        else if (card.end > cutoff) {
          const visible = truncateOutputChunks(card.chunks, cutoff - card.row);
          frame.cards.set(key, { ...card, end: cutoff, chunks: visible });
        }
      }
      frame.hasPendingAppend = true;
    }
    frame.row = row + chunks.reduce((total, rows) => total + rows.length, 0);
    frame.outputRootSnapshot = { component, chunks, row, end: frame.row, sources: frame.sources, cards: frame.cards };
    for (const [key, source] of frame.sources) sources.set(key, source);
    for (const [key, card] of frame.cards) cards.set(key, card);
    return chunks;
  } finally {
    frame.sources = sources;
    frame.cards = cards;
  }
}

function truncateOutputChunks(chunks, rows) {
  const visible = [];
  for (const chunk of chunks) {
    if (rows <= 0) break;
    visible.push(rows < chunk.length ? Object.freeze(chunk.slice(0, rows)) : chunk);
    rows -= chunk.length;
  }
  return visible;
}

function findOutputAppendCutoff(frame, component, chunks, row) {
  const old = frame.previousOutputRoot;
  const budget = frame.appendBudget;
  // Pace ordinary row appends. Images and streamed Markdown must keep their
  // existing atomic placement and source-based scrollback alignment.
  if (!budget || old?.component !== component || old.row !== row || !old.end || frame.pins) return undefined;
  let bytes = 0;
  for (const chunk of chunks) {
    for (let i = Math.max(0, old.end - row); i < chunk.length; i++) {
      if (isImageLine(chunk[i])) return undefined;
      bytes += Buffer.byteLength(chunk[i]) + 16;
      if (row + i > old.end && bytes > budget) {
        const cutoff = row + i;
        for (const source of frame.sources.values()) {
          const end = source.row + source.chunks.reduce((total, rows) => total + rows.length, 0);
          if (end > cutoff) return undefined;
        }
        return cutoff;
      }
    }
    row += chunk.length;
  }
}

function renderSource(component, width, source, row) {
  const { key, text, streaming } = source;
  const saved = capture.previous?.get(key);
  const previous = sameSourceRenderer(saved, component) ? saved : undefined;
  const requested = capture.pins?.get(key);
  let pinned = requested ? requested.pinned : previous?.pinned;
  let tableWidths = requested ? requested.tableWidths : previous?.tableWidths;
  if (tableWidths && (!text.startsWith(previous.text) || !canRetainTableWidths(component))) tableWidths = undefined;
  // An append can finish a delimiter and turn a previously safe cut into the
  // middle of a table. Discard that pin before building the current frame.
  if (pinned && (!text.startsWith(pinned.text) ||
      (text !== previous?.text && splitsTable(component, text, pinned.text.length)))) pinned = undefined;
  if (!pinned && !tableWidths && !streaming && !previous?.streaming) return componentRows(component, width);

  let chunks, continuation;
  if (pinned) {
    const suffix = text.slice(pinned.text.length);
    if (!suffix.trim()) {
      chunks = pinned.chunks;
    } else {
      if (previous?.component === component && previous.pinned === pinned) {
        continuation = previous.continuation;
      }
      if (continuation) {
        continuation.setStreamingText(suffix);
      } else {
        continuation = new component.constructor(suffix, component.paddingX, component.paddingY,
          component.theme, component.defaultTextStyle, component.options);
      }
      chunks = [...pinned.chunks, ...componentRows(continuation, width)];
    }
  } else if (tableWidths) {
    chunks = [component.renderScrollbackTables(text, width, tableWidths).rows];
  } else {
    chunks = componentRows(component, width);
  }
  capture.sources.set(key, { text, streaming, chunks, pinned, component, continuation, row, width, tableWidths,
    render: component.render, renderChunks: component[RENDER_CHUNKS] });
  return chunks;
}

// A terminal cannot edit archived rows. Freeze the old visual rendering at
// the source offset it actually displayed, then render any new suffix once.
// This avoids trying to align arbitrary Markdown reflow by equal-looking rows.
export function pinScrollbackSources(previous, sources, viewportTop) {
  if (!previous || !sources) return undefined;
  const pins = new Map();
  for (const [key, current] of sources) {
    const old = previous.get(key);
    if (!sameSourceRenderer(old, current.component) || !current.text.startsWith(old.text) ||
        (current.text === old.text && (!old.streaming || current.streaming))) continue;
    const rows = old.chunks.flat();
    const updated = current.chunks.flat();
    if (!rows.length || rows.every((row, i) => row === updated[i])) continue;
    if (splitsTable(current.component, current.text, old.text.length)) {
      if (old.row >= viewportTop || !canRetainTableWidths(current.component)) continue;
      // Reuse the layout of an actually archived header and render incoming
      // rows with the original table context, including alignment and styling.
      const previousLayout = old.component.renderScrollbackTables(old.text, old.width, old.tableWidths);
      const tableWidths = new Map(old.tableWidths);
      for (const [table, { row, widths }] of previousLayout.tables) {
        if (old.row + row < viewportTop && rows[row] === previousLayout.rows[row] && rows[row] !== updated[row]) {
          tableWidths.set(table, widths);
        }
      }
      if (tableWidths.size > (old.tableWidths?.size ?? 0)) pins.set(key, { tableWidths });
    } else {
      pins.set(key, { pinned: { text: old.text, chunks: old.chunks } });
    }
  }
  return pins.size ? pins : undefined;
}

function commonPrefix(chunks, previousChunks, limit) {
  let rows = 0;
  for (let i = 0; rows < limit && i < chunks.length && i < previousChunks.length; i++) {
    const current = chunks[i];
    const previous = previousChunks[i];
    const count = Math.min(current.length, previous.length, limit - rows);
    if (current !== previous) {
      for (let j = 0; j < count; j++) {
        if (current[j] !== previous[j]) return rows + j;
      }
    }
    rows += count;
    if (current.length !== previous.length) break;
  }
  return rows;
}

function receiptRow(card, prefix) {
  let end = card.end;
  for (let i = card.chunks.length - 1; i >= 0; i--) {
    const rows = card.chunks[i];
    end -= rows.length;
    for (let j = rows.length - 1; j >= 0; j--) {
      if (rows[j].includes(prefix) && stripTerminalSequences(rows[j]).trimStart().startsWith(prefix)) return end + j;
    }
  }
  return card.end - 1;
}

const RECEIPTS = {
  message: "Message ·",
  call: "Tool Call ",
  result: "Tool Result ",
  batch: "Tool Batch",
};

function compareCard(old, next, archivedWritePrefixMatches) {
  if (old.kind !== next.kind || old.expanded !== next.expanded) return;
  const receipts = Object.keys(RECEIPTS).filter((key) => old[key] !== next[key] && next[key]);
  if (!old.kind) return receipts.length ? receipts : undefined;
  // Argument identity is typical, but the strictly parsed committed call can
  // replace the last streamed snapshot with an equivalent argument object.
  if (old.args !== next.args && (old.kind === "tool" || old.args?.path !== next.args?.path ||
      old.args?.file_path !== next.args?.file_path ||
      (old.args?.content !== next.args?.content && !archivedWritePrefixMatches()) ||
      old.args?.command !== next.args?.command || old.args?.cwd !== next.args?.cwd ||
      old.args?.timeout !== next.args?.timeout || old.args?.idle_timeout !== next.args?.idle_timeout)) return;
  if (receipts.length || (old.kind !== "tool" && (old.complete !== next.complete || old.pending !== next.pending)) ||
      (old.kind === "shell" && next.pending && next.expanded && old.output !== next.output)) return receipts;
}

// Terminal scrollback owns the rows above its viewport. Preserve their
// original bytes for known card transitions and print the corrected receipts.
// Verify gaps between the cards so an unrelated edit still gets a redraw.
export function planScrollbackUpdate(previous, current, oldLines, newLines, archiveEnd, width) {
  let oldRow = 0;
  let newRow = 0;
  let changed = false;
  const notices = [];
  const sameGap = (count) => {
    for (let i = 0; i < count; i++) {
      const old = oldLines[oldRow + i];
      const next = newLines[newRow + i];
      if (old !== next && (next === undefined || old?.replace(/\x1b\]133;[ABC]\x07/g, "") !==
          next.replace(/\x1b\]133;[ABC]\x07/g, ""))) return false;
    }
    return true;
  };
  for (const [component, old] of previous ?? []) {
    if (old.row >= archiveEnd) break;
    const next = current?.get(component);
    if (!next) continue;
    const receipts = compareCard(old, next, () => {
      // Coalescing can skip the last partial write frame before completion.
      // Preserve the archived prefix if the new body still contains its rows.
      if (old.kind !== "write" || old.complete || old.end <= archiveEnd ||
          typeof old.args?.content !== "string" || typeof next.args?.content !== "string" ||
          !next.args.content.startsWith(old.args.content)) return false;
      for (let i = 0; i < archiveEnd - old.row; i++) {
        const before = oldLines[old.row + i];
        const after = newLines[next.row + i];
        if (before !== after && (before === undefined || after === undefined ||
            stripTerminalSequences(before) !== stripTerminalSequences(after))) {
          return false;
        }
      }
      return true;
    });
    if (!receipts) continue;
    const gap = old.row - oldRow;
    if (gap !== next.row - newRow || !sameGap(gap)) return;
    changed = true;
    for (const key of receipts) {
      const oldReceipt = old[key] ? receiptRow(old, RECEIPTS[key]) : undefined;
      const nextReceipt = receiptRow(next, RECEIPTS[key]);
      if ((oldReceipt ?? old.row + (nextReceipt - next.row)) < archiveEnd) {
        notices.push(...wrapTextWithAnsi(next[key], width));
      }
    }
    if (old.end > archiveEnd) {
      return { start: Math.min(next.end, next.row + archiveEnd - old.row), notices };
    }
    oldRow = old.end;
    newRow = next.end;
  }
  const remainder = archiveEnd - oldRow;
  if (changed && sameGap(remainder)) return { start: newRow + remainder, notices };
}

export function prepareScreenFrame(tui, width, height, pins) {
  if (tui.hasOverlayEntries) {
    return { lines: tui.render(width), chunks: undefined, reusedPrefix: 0, sources: undefined };
  }

  const sameSize = tui.previousWidth === width && tui.previousHeight === height;
  const previous = sameSize ? tui.previousScrollbackSources : undefined;
  const priorCapture = capture;
  const sources = new Map();
  const cards = new Map();
  const frame = {
    previous, pins, sources, cards, row: 0,
    outputRoot: tui.outputDeferredRoot,
    previousOutputRoot: sameSize && tui.previousLines.length ? tui.previousOutputRoot : undefined,
    appendBudget: !tui.renderingNow && !tui.previousKittyImageIds.size ? tui.terminal?.outputAppendBudget : undefined,
    reuseOutputRoot: (tui.reuseEditorOutput || tui.reuseQueuedOutput) &&
      sameSize && tui.previousLines.length && !pins && !tui.previousKittyImageIds.size
      ? tui.previousOutputRoot : undefined,
  };
  let rendered;
  capture = frame;
  try {
    rendered = renderChunks(tui, width);
  } finally {
    capture = priorCapture;
  }
  if ((frame.reusedOutput && !tui.reuseEditorOutput) || frame.hasPendingAppend) tui.requestRender();
  // Only opt in when a component provides immutable, potentially reusable rows.
  // Snapshot any mutable rows so a custom component may safely reuse its array.
  const chunks = rendered.some(Object.isFrozen)
    ? rendered.map((rows) => Object.isFrozen(rows) ? rows : rows.slice())
    : undefined;
  // A late change can shift the logical transcript relative to the physical
  // scrollback. Chunk indexes follow the logical rows in that case.
  const previousLines = tui.previousLogicalLines ?? tui.previousLines;
  let reusedPrefix = 0;
  if (chunks && tui.previousRenderChunks && tui.previousWidth === width &&
      tui.previousHeight === height && tui.previousKittyImageIds.size === 0) {
    const rowCount = chunks.reduce((total, rows) => total + rows.length, 0);
    // Cursor extraction removes a marker in the visible viewport. Keep both
    // the previous and current viewport raw, even if no content changed there.
    const limit = Math.max(0, Math.min(previousLines.length, rowCount) - height);
    reusedPrefix = commonPrefix(chunks, tui.previousRenderChunks, limit);
  }

  const lines = reusedPrefix ? previousLines.slice(0, reusedPrefix) : [];
  let row = 0;
  for (const chunk of rendered) {
    for (let i = Math.max(0, reusedPrefix - row); i < chunk.length; i++) {
      lines.push(chunk[i]);
    }
    row += chunk.length;
  }
  return { lines, chunks, reusedPrefix, sources, cards, outputRootSnapshot: frame.outputRootSnapshot };
}
