"""Pin edit matching, file mutation, and diff rendering in Pi."""

FILE_IMAGES = (
    (
        "node_modules/@earendil-works/pi-coding-agent/dist/core/tools/edit-diff.js",
        "e5be0b9f44195c329aa9e374122d1e19c931ceeee4c9c8df91518f06410cfaa8",
        "106f9eb3aced8de5bda77000138ecf625986fc93052bd5f3cdabf84fd21fc0dd",
        "8c2184d3f2ae70d3e9feb860a5599839a4fa6297529a53f7927fc8ae20d1c7b1",
        "f2f04150b1da0f4dbe63a857ebb0050c6dcae24950f3c70d6159c6ac707b1dec",
        "67feafa645602adba670034be62c97c1b4744ecaccfc0261442da64c2b5810b8",
    ),
    (
        "node_modules/@earendil-works/pi-agent-core/dist/harness/tools/edit-diff.js",
        "ba1be494ace9e21a181a939efe8a59bcdbb00386fed7cc66166b108fd8d96636",
        "6a7a930fe062f1a077b510f08bc1ba34865e8eb11a03eba4e8397636fb852fe3",
        "08ced56695f40f073203cdb36a7753db5d2d4bdef0d16e94c060911346ccf884",
        "10c99303d294912132bfe021ec3ef1defb3311c3e76ad4d4851c953310928cb1",
        "9e766f9c3deb33ead05ea7726da74cf9f01ca2fc4b2c0e77afa8bf4547517104",
    ),
)

CODING_TOOLS = "node_modules/@earendil-works/pi-coding-agent/dist/core/tools"
HARNESS_TOOLS = "node_modules/@earendil-works/pi-agent-core/dist/harness/tools"
CODING_COMPONENTS = "node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components"

MATCH_FUNCTION_OLD = b"export function applyEditsToNormalizedContent(normalizedContent, edits, path) {\n"
MATCH_FUNCTION_NEW = b"function matchNormalizedEdits(normalizedContent, edits, path) {\n"

MATCH_RETURN_OLD = b"""    const baseContent = normalizedContent;
    const newContent = applyReplacements(baseContent, matchedEdits);
    if (baseContent === newContent) {
        throw getNoChangeError(path, normalizedEdits.length);
    }
    return { baseContent, newContent };
}
"""

MATCH_RETURN_NEW = br"""    return matchedEdits;
}
export function applyEditsToNormalizedContent(baseContent, edits, path) {
    const newContent = applyReplacements(baseContent, matchNormalizedEdits(baseContent, edits, path));
    if (baseContent === newContent) {
        throw getNoChangeError(path, edits.length);
    }
    return { baseContent, newContent };
}

export function prepareFileEdits(bytes, edits, path) {
    let original;
    try {
        original = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    }
    catch (cause) {
        throw new Error(`Could not edit file: ${path}. Expected UTF-8 text.`, { cause });
    }
    if (original.includes("\0")) {
        throw new Error(`Could not edit file: ${path}. Expected UTF-8 text without NUL bytes.`);
    }
    if (edits.some(({ oldText, newText }) => !oldText.isWellFormed() || !newText.isWellFormed() || newText.includes("\0"))) {
        throw new Error(`Could not edit file: ${path}. Expected UTF-8 text without NUL bytes in edits.`);
    }
    const { bom, text } = stripBom(original);
    const endings = [];
    let extra = 0;
    const normalized = text.replace(/\r\n|\r|\n/g, (raw, offset) => {
        endings.push({ position: offset - extra, raw, extra });
        extra += raw.length - 1;
        return "\n";
    });
    const matches = matchNormalizedEdits(normalized, edits, path);
    const pieces = [bom];
    let cursor = 0;
    let endingIndex = 0;
    const rawOffset = (position) => {
        while (endingIndex < endings.length && endings[endingIndex].position < position) {
            endingIndex++;
        }
        const previous = endings[endingIndex - 1];
        return position + (previous ? previous.extra + previous.raw.length - 1 : 0);
    };
    for (const { matchIndex, matchLength, newText } of matches) {
        const start = rawOffset(matchIndex);
        const firstEnding = endingIndex;
        const end = rawOffset(matchIndex + matchLength);
        // Retain the delimiters in the matched span in order. Extra lines use
        // the nearest delimiter from the span, the following line or EOF.
        const fallback = (firstEnding < endingIndex ? endings[endingIndex - 1] :
            endings[firstEnding] ?? endings.at(-1))?.raw ?? "\n";
        let nextEnding = firstEnding;
        const replacement = newText.replace(/\n/g, () => nextEnding < endingIndex ? endings[nextEnding++].raw : fallback);
        pieces.push(text.slice(cursor, start), replacement);
        cursor = end;
    }
    pieces.push(text.slice(cursor));
    const content = pieces.join("");
    if (original === content) {
        throw getNoChangeError(path, edits.length);
    }
    return {
        content,
        ...generateDiffString(normalized, normalizeToLF(content.slice(bom.length))),
        patch: generateUnifiedPatch(path, original, content),
    };
}
"""

PREVIEW_OLD = b"""        const rawContent = await readFile(absolutePath, "utf-8");
        // Strip BOM before matching (LLM won't include invisible BOM in oldText)
        const { text: content } = stripBom(rawContent);
        const normalizedContent = normalizeToLF(content);
        const { baseContent, newContent } = applyEditsToNormalizedContent(normalizedContent, edits, path);
        // Generate the diff
        return generateDiffString(baseContent, newContent);
"""

PREVIEW_NEW = b"""        const { diff, firstChangedLine } = prepareFileEdits(await readFile(absolutePath), edits, path);
        return { diff, firstChangedLine };
"""

CODING_EDIT_IMPORT = (
    (
        b'import { applyEditsToNormalizedContent, computeEditsDiff, detectLineEnding, generateDiffString, '
        b'generateUnifiedPatch, normalizeToLF, restoreLineEndings, stripBom, } from "./edit-diff.js";\n'
    ),
    b'import { computeEditsDiff, prepareFileEdits } from "./edit-diff.js";\n',
)
CODING_EDIT_EXECUTION = (
    b"""                const rawContent = buffer.toString("utf-8");
                throwIfAborted();
                // Strip BOM before matching. The model will not include an invisible BOM in oldText.
                const { bom, text: content } = stripBom(rawContent);
                const originalEnding = detectLineEnding(content);
                const normalizedContent = normalizeToLF(content);
                const { baseContent, newContent } = applyEditsToNormalizedContent(normalizedContent, edits, path);
                throwIfAborted();
                const finalContent = bom + restoreLineEndings(newContent, originalEnding);
                await ops.writeFile(absolutePath, finalContent);
                throwIfAborted();
                const diffResult = generateDiffString(baseContent, newContent);
                const patch = generateUnifiedPatch(path, baseContent, newContent);
""",
    b"""                throwIfAborted();
                const { content, ...details } = prepareFileEdits(buffer, edits, path);
                throwIfAborted();
                await ops.writeFile(absolutePath, content);
""",
)
CODING_EDIT_DETAILS = (
    b"""                    details: { diff: diffResult.diff, patch, firstChangedLine: diffResult.firstChangedLine },
                };
            });
""",
    b"""                    details,
                };
            });
""",
)

CODING_EDIT_DIFF_RENDERER = (
    (b'import { renderDiff } from "../../modes/interactive/components/diff.js";',
     b'import { DiffText } from "../../modes/interactive/components/diff.js";'),
    (b"""function formatEditResult(args, preview, result, theme, isError) {
    const rawPath = str(args?.file_path ?? args?.path);
""",
     b"""function buildEditResult(preview, result, theme, isError) {
"""),
    (b'        return theme.fg("error", errorText);\n',
     b'        return new Text(theme.fg("error", errorText), 1, 0);\n'),
    (b'        return renderDiff(resultDiff, { filePath: rawPath ?? undefined });\n',
     b'        return new DiffText(resultDiff, 1);\n'),
    (b"""    const body = "error" in component.preview ? theme.fg("error", component.preview.error) : renderDiff(component.preview.diff);
    component.addChild(new Spacer(1));
    component.addChild(new Text(body, 0, 0));
""",
     b"""    const body = "error" in component.preview
        ? new Text(theme.fg("error", component.preview.error), 0, 0)
        : new DiffText(component.preview.diff, 0);
    component.addChild(new Spacer(1));
    component.addChild(body);
"""),
    (b"""            const output = formatEditResult(context.args, callComponent?.preview, typedResult, theme, context.isError);
            const component = context.lastComponent ?? new Container();
            component.clear();
            if (!output) {
                return component;
            }
            component.addChild(new Spacer(1));
            component.addChild(new Text(output, 1, 0));
""",
     b"""            const body = buildEditResult(callComponent?.preview, typedResult, theme, context.isError);
            const component = context.lastComponent ?? new Container();
            component.clear();
            if (body) {
                component.addChild(new Spacer(1));
                component.addChild(body);
            }
"""),
)

INTERACTIVE_DIFF_RENDERER = (
    (b'import * as Diff from "diff";\n',
     (b'import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";\n'
      b'import * as Diff from "diff";\n')),
    (br"""/**
 * Compute word-level diff and render with inverse on changed parts.
 * Uses diffWords which groups whitespace with adjacent words for cleaner highlighting.
 * Strips leading whitespace from inverse to avoid highlighting indentation.
 */
function renderIntraLineDiff(oldContent, newContent) {
    const wordDiff = Diff.diffWords(oldContent, newContent);
    let removedLine = "";
    let addedLine = "";
    let isFirstRemoved = true;
    let isFirstAdded = true;
    for (const part of wordDiff) {
        if (part.removed) {
            let value = part.value;
            // Strip leading whitespace from the first removed part
            if (isFirstRemoved) {
                const leadingWs = value.match(/^(\s*)/)?.[1] || "";
                value = value.slice(leadingWs.length);
                removedLine += leadingWs;
                isFirstRemoved = false;
            }
            if (value) {
                removedLine += theme.inverse(value);
            }
        }
        else if (part.added) {
            let value = part.value;
            // Strip leading whitespace from the first added part
            if (isFirstAdded) {
                const leadingWs = value.match(/^(\s*)/)?.[1] || "";
                value = value.slice(leadingWs.length);
                addedLine += leadingWs;
                isFirstAdded = false;
            }
            if (value) {
                addedLine += theme.inverse(value);
            }
        }
        else {
            removedLine += part.value;
            addedLine += part.value;
        }
    }
    return { removedLine, addedLine };
}
""",
     b"""function renderIntraLineDiff(oldContent, newContent) {
    const oldIndent = oldContent.match(/^ */)[0];
    const newIndent = newContent.match(/^ */)[0];
    const changes = Diff.diffWordsWithSpace(oldContent.slice(oldIndent.length), newContent.slice(newIndent.length));
    let removedLine = oldIndent;
    let addedLine = newIndent;
    for (const part of changes) {
        if (!part.added) removedLine += part.removed ? theme.inverse(part.value) : part.value;
        if (!part.removed) addedLine += part.added ? theme.inverse(part.value) : part.value;
    }
    return { removedLine, addedLine };
}
"""),
    (b'export function renderDiff(diffText, _options = {}) {\n',
     b'function getDiffRows(diffText) {\n'),
    (b'    const result = [];\n',
     (b'    const result = [];\n'
      b'    const addRow = (color, gutter, content) => result.push({ color, gutter, content });\n')),
    (b'            result.push(theme.fg("toolDiffContext", line));\n',
     b'            addRow("toolDiffContext", "", replaceTabs(line));\n'),
    (b"""                result.push(theme.fg("toolDiffRemoved", `-${removed.lineNum} ${removedLine}`));
                result.push(theme.fg("toolDiffAdded", `+${added.lineNum} ${addedLine}`));
""",
     b"""                addRow("toolDiffRemoved", `-${removed.lineNum} `, removedLine);
                addRow("toolDiffAdded", `+${added.lineNum} `, addedLine);
"""),
    (b"""                    result.push(theme.fg("toolDiffRemoved", `-${removed.lineNum} ${replaceTabs(removed.content)}`));
                }
                for (const added of addedLines) {
                    result.push(theme.fg("toolDiffAdded", `+${added.lineNum} ${replaceTabs(added.content)}`));
""",
     b"""                    addRow("toolDiffRemoved", `-${removed.lineNum} `, replaceTabs(removed.content));
                }
                for (const added of addedLines) {
                    addRow("toolDiffAdded", `+${added.lineNum} `, replaceTabs(added.content));
"""),
    (b'            result.push(theme.fg("toolDiffAdded", `+${parsed.lineNum} ${replaceTabs(parsed.content)}`));\n',
     b'            addRow("toolDiffAdded", `+${parsed.lineNum} `, replaceTabs(parsed.content));\n'),
    (b'            result.push(theme.fg("toolDiffContext", ` ${parsed.lineNum} ${replaceTabs(parsed.content)}`));\n',
     b'            addRow("toolDiffContext", ` ${parsed.lineNum} `, replaceTabs(parsed.content));\n'),
    (br"""    return result.join("\n");
}
""",
     br"""    return result;
}
export function renderDiff(diffText, _options = {}) {
    return getDiffRows(diffText).map(({ color, gutter, content }) => theme.fg(color, gutter + content)).join("\n");
}
function wrapDiffRow({ color, gutter, content }, width) {
    const line = gutter + content;
    if (visibleWidth(line) <= width) return [theme.fg(color, line)];

    // Keep wrapped code under its source column and keep the number on its first row.
    const indentation = content.match(/^ */)[0];
    const prefix = gutter + indentation;
    const kept = Math.min(prefix.length, Math.max(0, width - 2));
    const fragments = kept >= gutter.length
        ? wrapTextWithAnsi(content.slice(indentation.length), width - kept)
        : wrapTextWithAnsi(line, width);
    const aligned = kept >= gutter.length;
    return fragments.map((fragment, index) => {
        const start = aligned ? (index === 0 ? prefix.slice(0, kept) : " ".repeat(kept)) : "";
        const end = fragment.includes("\x1b[7m") ? "\x1b[27m" : "";
        return theme.fg(color, start + fragment + end);
    });
}
export class DiffText {
    rows;
    paddingX;
    cachedWidth;
    cachedLines;
    constructor(diffText, paddingX) {
        this.rows = getDiffRows(diffText);
        this.paddingX = paddingX;
    }
    invalidate() {
        this.cachedWidth = undefined;
    }
    render(width) {
        if (width < 1) return [];
        if (this.cachedWidth === width) return this.cachedLines;
        const padding = width > 2 ? this.paddingX : 0;
        const margin = " ".repeat(padding);
        const lines = this.rows.flatMap(row => wrapDiffRow(row, width - 2 * padding));
        this.cachedLines = lines.map(line => margin + truncateToWidth(line, width - padding, "", true));
        this.cachedWidth = width;
        return this.cachedLines;
    }
}
"""),
)

HARNESS_EDIT_IMPORT = (
    (
        b'import { applyEditsToNormalizedContent, detectLineEnding, generateDiffString, generateUnifiedPatch, '
        b'normalizeToLF, restoreLineEndings, stripBom, } from "./edit-diff.js";\n'
    ),
    b'import { prepareFileEdits } from "./edit-diff.js";\n',
)
HARNESS_EDIT_EXECUTION = (
    b"""                const readResult = await env.readTextFile(absolutePath, signal);
                if (!readResult.ok)
                    throw editAccessError(path, readResult.error);
                if (signal?.aborted)
                    throw new Error("Operation aborted");
                const { bom, text: content } = stripBom(readResult.value);
                const originalEnding = detectLineEnding(content);
                const normalizedContent = normalizeToLF(content);
                const { baseContent, newContent } = applyEditsToNormalizedContent(normalizedContent, edits, path);
                if (signal?.aborted)
                    throw new Error("Operation aborted");
                const finalContent = bom + restoreLineEndings(newContent, originalEnding);
                const writeResult = await env.writeFile(absolutePath, finalContent, signal);
                if (!writeResult.ok)
                    throw editAccessError(path, writeResult.error);
                if (signal?.aborted)
                    throw new Error("Operation aborted");
                const diffResult = generateDiffString(baseContent, newContent);
""",
    b"""                const readResult = await env.readBinaryFile(absolutePath, signal);
                if (!readResult.ok)
                    throw editAccessError(path, readResult.error);
                if (signal?.aborted)
                    throw new Error("Operation aborted");
                const { content, ...details } = prepareFileEdits(readResult.value, edits, path);
                const writeResult = await env.writeFile(absolutePath, content);
                if (!writeResult.ok)
                    throw editAccessError(path, writeResult.error);
""",
)
HARNESS_EDIT_DETAILS = (
    b"""                    details: {
                        diff: diffResult.diff,
                        patch: generateUnifiedPatch(path, baseContent, newContent),
                        firstChangedLine: diffResult.firstChangedLine,
                    },
""",
    b"""                    details,
""",
)

CODING_WRITE = (
    b"""                await ops.writeFile(absolutePath, content);
                throwIfAborted();
                return {
                    content: [{ type: "text", text: `Successfully wrote ${content.length} bytes to ${path}` }],
""",
    b"""                await ops.writeFile(absolutePath, content);
                return {
                    content: [{ type: "text", text: `Successfully wrote ${Buffer.byteLength(content, "utf8")} bytes to ${path}` }],
""",
)
HARNESS_WRITE = (
    b"""                getOrThrow(await env.writeFile(absolutePath, content, signal));
                if (signal?.aborted)
                    throw new Error("Operation aborted");
                return {
                    content: [{ type: "text", text: `Successfully wrote ${content.length} bytes to ${path}` }],
""",
    b"""                getOrThrow(await env.writeFile(absolutePath, content));
                return {
                    content: [{ type: "text", text: `Successfully wrote ${new TextEncoder().encode(content).length} bytes to ${path}` }],
""",
)

NORMALIZER_OLD = br"""    return (text
        .normalize("NFKC")
        // Strip trailing whitespace per line
        .split("\n")
        .map((line) => line.trimEnd())
        .join("\n")
"""

NORMALIZER_NEW = br"""    return normalizeFuzzyCharacters(text)
        .split("\n")
        .map((line) => line.trimEnd())
        .join("\n");
}
function normalizeFuzzyCharacters(text) {
    return (text
        .normalize("NFKC")
"""

MAPPING_OLD = b"""function countOccurrences(content, oldText) {
    const fuzzyContent = normalizeForFuzzyMatch(content);
    const fuzzyOldText = normalizeForFuzzyMatch(oldText);
    return fuzzyContent.split(fuzzyOldText).length - 1;
}
"""

MAPPING_NEW = b"""function countOccurrences(content, oldText, firstIndex) {
    let occurrences = 1;
    let index = firstIndex;
    while ((index = content.indexOf(oldText, index + 1)) !== -1) {
        occurrences++;
    }
    return occurrences;
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function mapFuzzyColumn(original, normalized, column) {
    const trimmed = original.trimEnd();
    if (column === 0 || trimmed === normalized) return column;
    if (column === normalized.length && normalizeFuzzyCharacters(trimmed) === normalized) return trimmed.length;
    const prefix = normalized.slice(0, column);
    const suffix = normalized.slice(column);
    const prefixLength = prefix.normalize("NFD").length;
    let length = 0;
    for (const { index, segment } of graphemes.segment(trimmed)) {
        // Measure decomposed lengths so compatibility characters that compose
        // across original grapheme boundaries still end at the right offset.
        length += normalizeFuzzyCharacters(segment).normalize("NFD").length;
        if (length < prefixLength) continue;
        const boundary = index + segment.length;
        if (length === prefixLength &&
            normalizeFuzzyCharacters(trimmed.slice(0, boundary)) === prefix &&
            normalizeFuzzyCharacters(trimmed.slice(boundary)).trimEnd() === suffix) {
            return boundary;
        }
        break;
    }
    // An expansion may expose a substring with no boundary in the source.
    return undefined;
}

function mapFuzzyOffset(original, normalized, position, isEnd) {
    const character = isEnd ? position - 1 : position;
    const lineIndex = normalized.lines.findIndex(({ start, end }) => start <= character && character < end);
    const source = original.lines[lineIndex];
    const target = normalized.lines[lineIndex];
    if (!source || !target) return undefined;
    if (normalized.text[character] === "\\n") return isEnd ? source.end : source.end - 1;
    const endsWithNewline = normalized.text[target.end - 1] === "\\n";
    const originalLine = original.text.slice(source.start, endsWithNewline ? source.end - 1 : source.end);
    const normalizedLine = normalized.text.slice(target.start, endsWithNewline ? target.end - 1 : target.end);
    const column = mapFuzzyColumn(originalLine, normalizedLine, position - target.start);
    return column === undefined ? undefined : source.start + column;
}
"""

MATCH_OLD = b""" * then applied in reverse order so offsets remain stable. If any edit needs
 * fuzzy matching, the operation runs in fuzzy-normalized content space and then
 * overlays those line-level changes onto the original content so unchanged line
 * blocks keep their original bytes.
"""

MATCH_NEW = b""" * then applied in reverse order so offsets remain stable. Each edit prefers an
 * exact match. For a fuzzy match, translate the boundaries back to the original
 * content so the rest of the file retains its original text.
"""

VALIDATE_OLD = b"""    const initialMatches = normalizedEdits.map((edit) => fuzzyFindText(normalizedContent, edit.oldText));
    const usedFuzzyMatch = initialMatches.some((match) => match.usedFuzzyMatch);
    const replacementBaseContent = usedFuzzyMatch ? normalizeForFuzzyMatch(normalizedContent) : normalizedContent;
    const matchedEdits = [];
    for (let i = 0; i < normalizedEdits.length; i++) {
        const edit = normalizedEdits[i];
        const matchResult = fuzzyFindText(replacementBaseContent, edit.oldText);
        if (!matchResult.found) {
            throw getNotFoundError(path, i, normalizedEdits.length);
        }
        const occurrences = countOccurrences(replacementBaseContent, edit.oldText);
        if (occurrences > 1) {
            throw getDuplicateError(path, i, normalizedEdits.length, occurrences);
        }
        matchedEdits.push({
            editIndex: i,
            matchIndex: matchResult.index,
            matchLength: matchResult.matchLength,
            newText: edit.newText,
        });
    }
"""

VALIDATE_NEW = b"""    let fuzzyContent;
    let originalView;
    let normalizedView;
    const matchedEdits = [];
    for (let i = 0; i < normalizedEdits.length; i++) {
        const edit = normalizedEdits[i];
        let searchContent = normalizedContent;
        let searchText = edit.oldText;
        let matchIndex = searchContent.indexOf(searchText);
        const isFuzzy = matchIndex === -1;
        if (isFuzzy) {
            fuzzyContent ??= normalizeForFuzzyMatch(normalizedContent);
            searchContent = fuzzyContent;
            searchText = normalizeForFuzzyMatch(searchText);
            matchIndex = searchText ? searchContent.indexOf(searchText) : -1;
        }
        if (matchIndex === -1) {
            throw getNotFoundError(path, i, normalizedEdits.length);
        }
        const occurrences = countOccurrences(searchContent, searchText, matchIndex);
        if (occurrences > 1) {
            throw getDuplicateError(path, i, normalizedEdits.length, occurrences);
        }
        let matchEnd = matchIndex + searchText.length;
        if (isFuzzy) {
            originalView ??= { text: normalizedContent, lines: getLineSpans(normalizedContent) };
            normalizedView ??= { text: fuzzyContent, lines: getLineSpans(fuzzyContent) };
            matchEnd = mapFuzzyOffset(originalView, normalizedView, matchEnd, true);
            matchIndex = mapFuzzyOffset(originalView, normalizedView, matchIndex, false);
            if (matchIndex === undefined || matchEnd === undefined || matchEnd <= matchIndex) {
                throw getNotFoundError(path, i, normalizedEdits.length);
            }
        }
        matchedEdits.push({
            editIndex: i,
            matchIndex,
            matchLength: matchEnd - matchIndex,
            newText: edit.newText,
        });
    }
"""

APPLY_OLD = b"""    const newContent = usedFuzzyMatch
        ? applyReplacementsPreservingUnchangedLines(normalizedContent, replacementBaseContent, matchedEdits)
        : applyReplacements(replacementBaseContent, matchedEdits);
"""

APPLY_NEW = b"""    const newContent = applyReplacements(baseContent, matchedEdits);
"""


def edit_match_patches(file_patch):
    replacements = (
        (NORMALIZER_OLD, NORMALIZER_NEW),
        (MAPPING_OLD, MAPPING_NEW),
        (MATCH_OLD, MATCH_NEW),
        (VALIDATE_OLD, VALIDATE_NEW),
        (APPLY_OLD, APPLY_NEW),
    )
    return tuple(
        file_patch(path, digest, old, new)
        for path, *preimages in FILE_IMAGES
        for digest, (old, new) in zip(preimages, replacements, strict=True)
    )


def file_mutation_patches(file_patch):
    match_function = (MATCH_FUNCTION_OLD, MATCH_FUNCTION_NEW)
    match_return = (MATCH_RETURN_OLD, MATCH_RETURN_NEW)
    preview = (PREVIEW_OLD, PREVIEW_NEW)
    images = (
        (CODING_TOOLS, "edit-diff.js", (
            ("6159fe963398dce219382834af84b51d4248088f879d3d168b996c48563d5090", match_function),
            ("007f6cf951d58b25ca1a6661fc6bdc251123837b6ecf2601e5ca9c57fa2611c0", match_return),
            ("ba240653cbe2e0ceda9192edba79e533e4977867f9be6094033f9c82f7d410f2", preview),
        )),
        (HARNESS_TOOLS, "edit-diff.js", (
            ("245e0e9d7f817ba11744efe62bade8bcce4e5f0bb7de19a3da93ba6a5ae05857", match_function),
            ("08f4be6f7b4149e171d27baba113208f603f581d85b729e50e697f9e1de9bab5", match_return),
        )),
        (CODING_TOOLS, "edit.js", (
            ("d30dbd1385ed506d17833c164c8457f56e2fa2ecb887feb79756f20df027b3b2", CODING_EDIT_IMPORT),
            ("055eccd0964a47f6bff768aaccf7b6b78ba58c5df254939e72354896abff60f1", CODING_EDIT_EXECUTION),
            ("5cd9073f6a416d2f9c98ebe8340b98dbba40076d365bea9b234193f5753a3a87", CODING_EDIT_DETAILS),
        )),
        (HARNESS_TOOLS, "edit.js", (
            ("362dbffb6645d99ae90631773d73dc889a8d8f17f0b19c2d65c7d7908ae00736", HARNESS_EDIT_IMPORT),
            ("2b2e69a812f4801d7df2895ef7185aa98560e9999e58e3ec0f1409660ad2df5d", HARNESS_EDIT_EXECUTION),
            ("af6382e70e367e0c5f32d1d93b29ececca0b484ffdd8e94ce3cba29d7c149d33", HARNESS_EDIT_DETAILS),
        )),
        (CODING_TOOLS, "write.js", (
            ("680fa6cc261c715fcb1b186fc79e77cdf2765fc2885f09766de4372f5e46c6c6", CODING_WRITE),
        )),
        (HARNESS_TOOLS, "write.js", (
            ("758393d77c1e0ace433cbea6ba262af4c1a789a4d23ed2808cd8565a36c94291", HARNESS_WRITE),
        )),
    )
    return tuple(
        file_patch(f"{directory}/{name}", digest, old, new)
        for directory, name, stages in images
        for digest, (old, new) in stages
    )


def edit_render_patches(file_patch):
    images = (
        (f"{CODING_TOOLS}/edit.js", CODING_EDIT_DIFF_RENDERER, (
            "53a7b8ab394d2327f33ae33615848e5e89feef11725d118cfcc3dc02d7184e20",
            "8b9bd410c5f0509bc41ab471e4f3f17b3bdce04bcb2ba03429416089bd4b83a7",
            "fe06ea50b3498cc5e5fdf7f3882cc85bc8febcb293d73c332ab03852adab27df",
            "8ca915956618d5e9bda16e8329b6b1a3e333a527bb005876e1f24422b23e9d36",
            "928b84022f5fc004397141f797967c7498c65b487b0f55103dbac8256dce6dd9",
            "446d4989d53f4daca0c3b216be88d829e09412624ad05f587534475a93e84479",
        )),
        (f"{CODING_COMPONENTS}/diff.js", INTERACTIVE_DIFF_RENDERER, (
            "4d4d8accd933bda88cbbd34440ddfdc1160d8eaebdd42a8033cafba8cadf27a9",
            "ced8c27b384a32b47c820ef3e7a555d27a55043afcf3e8df4f92e2a2e7b86c51",
            "f4d5f12efc46c414506bffc1b6af7dd4c72dc15ad407c62392f0c8b19c4fde5a",
            "aa3aaf23de693b8c9625dc5d302382c4b02e4db7eece9f48828c0b90ace3a1fe",
            "428033a4ae922b0de11b4f55ef1c5cba7d7c9c79ea1ba2b3626b6016946b7e6c",
            "0978f8fd973533093cc0e6d899b4b5045058409202402a55a18a19fc74d0ca66",
            "9c34bbea91968a8927495eb74258a0b35cd7a23564fd421e24664dc9168e0ada",
            "979706a0f49c508211f05cceb4e67c8d79583645f08c1086564c7687b3405e3b",
            "59af9f55fda658d213567cd327cf6b0e276a4c0241c09075ad79eb955533e8a9",
            "619c8e553b643c5e6e895440a52294f34aebd164361cc35a1f2a3c4849914a62",
        )),
    )
    return tuple(
        file_patch(path, digest, old, new)
        for path, changes, preimages in images
        for digest, (old, new) in zip(preimages, changes, strict=True)
    )


EDIT_PLAN_IMPORT = b'import * as Diff from "diff";\n'
EDIT_PLAN_IMPORTS = EDIT_PLAN_IMPORT + b'''import { createHash } from "node:crypto";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
'''
EDIT_PLAN_WORKER = b'''// Large previews and actual execution share a plan only for identical bytes and edits.
const editPlans = new Map();
let editPlanQueue = Promise.resolve();

export async function planFileEdits(bytes, edits, path, signal) {
    if (signal?.aborted) throw new Error("Operation aborted");
    const plan = prepareEditPlan(bytes, edits, path);
    if (!signal) return plan;
    let abort;
    try {
        return await Promise.race([plan, new Promise((_, reject) => {
            abort = () => reject(new Error("Operation aborted"));
            signal.addEventListener("abort", abort, { once: true });
            if (signal.aborted) abort();
        })]);
    }
    finally { signal.removeEventListener("abort", abort); }
}

function prepareEditPlan(bytes, edits, path) {
    const editSize = edits.reduce((size, edit) => size + edit.oldText.length + edit.newText.length, 0);
    if (bytes.byteLength + editSize < 64 * 1024) {
        const editLines = edits.reduce((lines, edit) => lines + (edit.oldText.match(/\\n/g)?.length ?? 0) +
            (edit.newText.match(/\\n/g)?.length ?? 0), 0);
        if (editLines < 512) return prepareFileEdits(bytes, edits, path);
    }
    const options = JSON.stringify([path, edits.map(({ oldText, newText }) => [oldText, newText])]);
    const key = createHash("sha256").update(bytes).digest("hex") + ":" +
        createHash("sha256").update(options).digest("hex");
    const existing = editPlans.get(key);
    if (existing) return existing;
    const plan = editPlanQueue.then(() => new Promise((resolve, reject) => {
        const worker = new Worker(new URL(import.meta.url), {
            execArgv: [], workerData: { piEditPlan: true, bytes, edits, path },
        });
        worker.once("message", ({ value, error }) => error ? reject(new Error(error)) : resolve(value));
        worker.once("error", reject);
        worker.once("exit", (code) => reject(new Error(`Edit planner exited before returning a result (${code})`)));
    }));
    editPlanQueue = plan.then(() => undefined, () => undefined);
    editPlans.set(key, plan);
    if (editPlans.size > 2) editPlans.delete(editPlans.keys().next().value);
    const forget = () => { if (editPlans.get(key) === plan) editPlans.delete(key); };
    void plan.then(() => setTimeout(forget, 5_000).unref(), forget);
    return plan;
}

if (!isMainThread && workerData?.piEditPlan === true) {
    try {
        parentPort.postMessage({ value: prepareFileEdits(workerData.bytes, workerData.edits, workerData.path) });
    }
    catch (error) {
        parentPort.postMessage({ error: error instanceof Error ? error.message : String(error) });
    }
}
'''


def async_edit_plan_patches(file_patch):
    imports = (EDIT_PLAN_IMPORT, EDIT_PLAN_IMPORTS)
    worker = (MATCH_RETURN_NEW, MATCH_RETURN_NEW + b"\n" + EDIT_PLAN_WORKER)
    coding_import = CODING_EDIT_IMPORT[1]
    harness_import = HARNESS_EDIT_IMPORT[1]
    coding = CODING_EDIT_EXECUTION[1]
    harness = HARNESS_EDIT_EXECUTION[1]
    preview_guard = b"                    if (component.previewArgsKey === requestKey) {\n"
    images = (
        (CODING_TOOLS, "edit-diff.js", (
            ("81df134339578abd4a17382bd62c281adfe4082f58e618496c22eebe6d523db4", *imports),
            ("9221a670a0f26675336a24895cd2dcdbd9127534a105fecbc2b4aa5a472e4260", PREVIEW_NEW, PREVIEW_NEW.replace(b"= prepareFileEdits", b"= await planFileEdits")),
            ("f937c418a30ed51e875155f658f73d333b3c12370c5bb8fdf725571c85ace658", *worker),
        )),
        (HARNESS_TOOLS, "edit-diff.js", (
            ("90a6f19f2012adb40839a8bdebc8f49af56b8187c434eb3e0f5582b12859574c", *imports),
            ("d9ddbd97517664e2338146dc682fe8a31d7c1c500f52ace9584607d7a7d999db", *worker),
        )),
        (CODING_TOOLS, "edit.js", (
            ("8a0ef27b61b1d09c9ddb750716f5f8798764f754bdd5c2f9d0bb55436140e253", coding_import, coding_import.replace(b"prepareFileEdits", b"planFileEdits")),
            ("8828d389714bed9a3f4e86220c3cdf3e3f231867e86d7f9a420de350471a6944", coding, coding.replace(
                b"prepareFileEdits(buffer, edits, path)", b"await planFileEdits(buffer, edits, path, signal)")),
            ("2b755da6ffff5caf42c7783a49df52052a823362b1e25606cca4a8b2f1feb82d", preview_guard, preview_guard.replace(b"if (", b"if (component.previewPending && ")),
        )),
        (HARNESS_TOOLS, "edit.js", (
            ("92fafaf9d8d84bc758055c8242696228c37a29ee7ae0413413dae5c48414654c", harness_import, harness_import.replace(b"prepareFileEdits", b"planFileEdits")),
            ("7701e117ddcba0d3bcaba1f2b39884cc8b02fe4375ab19afad2c6d726fe15393", harness, harness.replace(
                b"prepareFileEdits(readResult.value, edits, path)", b"await planFileEdits(readResult.value, edits, path, signal)").replace(
                b"                const writeResult", b"                if (signal?.aborted)\n                    throw new Error(\"Operation aborted\");\n                const writeResult")),
        )),
    )
    return tuple(
        file_patch(f"{directory}/{name}", digest, old, new)
        for directory, name, stages in images
        for digest, old, new in stages
    )
