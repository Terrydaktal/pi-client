"""Session journal durability and compaction publication for the pinned Pi SDK."""

from dataclasses import replace

from pi_precontinuation_patch_types import FilePatch

SESSION_MANAGER = "node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js"
SESSION_MANAGER_PREIMAGE = "bb34e517ffed0abf8fb7782d220d6fe10d3d4dcf4d23aa42cb127c63efffa903"
SESSION_MANAGER_STOCK = "af809d47818a3bf6a10173c167905e013ad7303261919a5a35a8466b801daf2e"

PATCHES = tuple(
    FilePatch(SESSION_MANAGER, SESSION_MANAGER_PREIMAGE, old, new,
              alternate_preimage_sha256=(SESSION_MANAGER_STOCK,))
    for old, new in (
        (br'''import { appendFileSync, closeSync, createReadStream, existsSync, mkdirSync, openSync, readdirSync, readSync, statSync, writeFileSync, } from "fs";
''', br'''import { appendFileSync, closeSync, createReadStream, existsSync, fchmodSync, fstatSync, fsyncSync, ftruncateSync, linkSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync, } from "fs";
import { lockSync } from "proper-lockfile";
'''),
        (br'''import { join, resolve } from "path";
''', br'''import { basename, dirname, join, resolve } from "path";
'''),
        (br'''export const CURRENT_SESSION_VERSION = 3;
''', br'''export const CURRENT_SESSION_VERSION = 3;
const LEAF_SELECTION = "pi-session-leaf-v1";
const journalDelay = new Int32Array(new SharedArrayBuffer(4));
function isLeafSelection(entry) {
    return entry.type === "custom" && entry.customType === LEAF_SELECTION;
}
function journalStamp(file) {
    const stat = statSync(file, { throwIfNoEntry: false, bigint: true });
    return stat && `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}
function withJournalLock(file, operation) {
    // Resolve links before choosing the lock and replacement path.
    const path = existsSync(file) ? realpathSync(file) : join(realpathSync(dirname(file)), basename(file));
    const deadline = performance.now() + 750;
    let release;
    while (!release) {
        try {
            release = lockSync(path, { realpath: false, stale: 30_000 });
        }
        catch (error) {
            if (error.code !== "ELOCKED" || performance.now() >= deadline) throw error;
            Atomics.wait(journalDelay, 0, 0, 10);
        }
    }
    try {
        return operation(path);
    }
    finally {
        release();
    }
}
function atomicJournalWrite(path, entries, replaceExisting = false) {
    const directory = dirname(path);
    const temporary = join(directory, `.${basename(path)}.${randomUUID()}.tmp`);
    const fd = openSync(temporary, "wx", 0o600);
    try {
        try {
            for (const entry of entries) writeFileSync(fd, `${JSON.stringify(entry)}\n`);
            fchmodSync(fd, replaceExisting ? statSync(path).mode & 0o777 : 0o666 & ~process.umask());
            fsyncSync(fd);
        }
        finally {
            closeSync(fd);
        }
        if (replaceExisting) renameSync(temporary, path);
        else linkSync(temporary, path);
        if (process.platform !== "win32") {
            const directoryFd = openSync(directory, "r");
            try { fsyncSync(directoryFd); }
            finally { closeSync(directoryFd); }
        }
    }
    finally {
        if (existsSync(temporary)) unlinkSync(temporary);
    }
}
function repairJournalTail(fd, size) {
    if (size === 0) throw new Error("The session journal became empty");
    const newline = Buffer.allocUnsafe(1);
    if (readSync(fd, newline, 0, 1, size - 1) !== 1) throw new Error("Could not read the session journal tail");
    const terminated = newline[0] === 10;
    let end = size - Number(terminated);
    const pieces = [];
    while (end > 0) {
        const start = Math.max(0, end - SESSION_READ_BUFFER_SIZE);
        const piece = Buffer.allocUnsafe(end - start);
        if (readSync(fd, piece, 0, piece.length, start) !== piece.length) {
            throw new Error("Could not read the last session journal record");
        }
        const boundary = piece.lastIndexOf(10);
        pieces.push(piece.subarray(boundary + 1));
        end = boundary >= 0 ? start + boundary + 1 : start;
        if (boundary >= 0) break;
    }
    let entry;
    try {
        const line = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(pieces.reverse()));
        entry = parseSessionEntryLine(line);
    }
    catch {
        // An interrupted append can end in the middle of a UTF-8 character.
    }
    const valid = entry && typeof entry.type === "string" && typeof entry.id === "string";
    if (!valid) {
        if (end === 0) throw new Error("Invalid session journal header");
        ftruncateSync(fd, end);
        return end;
    }
    if (!terminated) {
        appendFileSync(fd, "\n");
        return size + 1;
    }
    return size;
}
function appendJournalRecord(path, entry, validateTail) {
    const line = `${JSON.stringify(entry)}\n`;
    const fd = openSync(path, "a+");
    try {
        let offset = fstatSync(fd).size;
        if (validateTail) offset = repairJournalTail(fd, offset);
        try {
            appendFileSync(fd, line);
            fsyncSync(fd);
        }
        catch (error) {
            try {
                ftruncateSync(fd, offset);
                fsyncSync(fd);
            }
            catch (rollbackError) {
                throw new AggregateError([error, rollbackError], "Session journal append and rollback failed");
            }
            throw error;
        }
    }
    finally {
        closeSync(fd);
    }
}
'''),
        (br'''    for (const entry of entries) {
        index.set(entry.id, entry);
    }
''', br'''    for (const entry of entries) {
        if (!isLeafSelection(entry)) index.set(entry.id, entry);
    }
'''),
        (br'''    leaf ??= entries[entries.length - 1];
''', br'''    if (!leaf) {
        for (let i = entries.length - 1; i >= 0; i--) {
            const entry = entries[i];
            if (!isLeafSelection(entry)) {
                leaf = entry;
                break;
            }
            if (entry.parentId === null) return [];
            leaf = index.get(entry.parentId);
            if (leaf) break;
        }
    }
'''),
        (br'''    flushed = false;
''', br'''    flushed = false;
    journalVersion;
    journalNeedsTailValidation = false;
    leafRevision = 0;
'''),
        (br'''    _setSessionFile(sessionFile, preloadedFileEntries) {
        this.sessionFile = resolvePath(sessionFile);
        if (existsSync(this.sessionFile)) {
            this.fileEntries = preloadedFileEntries ?? loadEntriesFromFile(this.sessionFile);
            // If file was empty, initialize it with a valid session header. If it was
            // non-empty but did not parse as a pi session, fail without modifying it.
            if (this.fileEntries.length === 0) {
                const explicitPath = this.sessionFile;
                if (statSync(explicitPath).size > 0) {
                    throw new Error(`Session file is not a valid ${APP_NAME} session: ${explicitPath}`);
                }
                this.newSession();
                this.sessionFile = explicitPath;
                this._rewriteFile();
                this.flushed = true;
                return;
            }
            const header = this.fileEntries.find((e) => e.type === "session");
            this.sessionId = header?.id ?? createSessionId();
            if (migrateToCurrentVersion(this.fileEntries)) {
                this._rewriteFile();
            }
            this._buildIndex();
            this.flushed = true;
        }
        else {
            const explicitPath = this.sessionFile;
            this.newSession();
            this.sessionFile = explicitPath; // preserve explicit path from --session flag
        }
    }
''', br'''    _setSessionFile(sessionFile) {
        const file = resolvePath(sessionFile);
        if (!existsSync(file)) {
            this.newSession();
            this.sessionFile = file;
            return;
        }
        withJournalLock(file, path => {
            let entries = loadEntriesFromFile(path);
            if (entries.length === 0) {
                if (statSync(path).size > 0) {
                    throw new Error(`Session file is not a valid ${APP_NAME} session: ${file}`);
                }
                entries = [this._newHeader()];
                atomicJournalWrite(path, entries, true);
            }
            else if (migrateToCurrentVersion(entries)) {
                atomicJournalWrite(path, entries, true);
            }
            this.sessionFile = file;
            this.fileEntries = entries;
            this.sessionId = entries[0].id;
            this._buildIndex();
            this.journalVersion = journalStamp(path);
            this.journalNeedsTailValidation = true;
            this.flushed = true;
            this.leafRevision++;
        });
    }
'''),
        (br'''    newSession(options) {
        if (options?.id !== undefined) {
            assertValidSessionId(options.id);
        }
        this.sessionId = options?.id ?? createSessionId();
        const timestamp = new Date().toISOString();
        const header = {
            type: "session",
            version: CURRENT_SESSION_VERSION,
            id: this.sessionId,
            timestamp,
            cwd: this.cwd,
            parentSession: options?.parentSession,
        };
        this.fileEntries = [header];
        this.byId.clear();
        this.labelsById.clear();
        this.labelTimestampsById.clear();
        this.leafId = null;
        this.flushed = false;
        if (this.persist) {
            const fileTimestamp = timestamp.replace(/[:.]/g, "-");
            this.sessionFile = join(this.getSessionDir(), `${fileTimestamp}_${this.sessionId}.jsonl`);
        }
        return this.sessionFile;
    }
''', br'''    _newHeader(options) {
        if (options?.id !== undefined) {
            assertValidSessionId(options.id);
        }
        return {
            type: "session",
            version: CURRENT_SESSION_VERSION,
            id: options?.id ?? createSessionId(),
            timestamp: new Date().toISOString(),
            cwd: this.cwd,
            parentSession: options?.parentSession,
        };
    }
    newSession(options) {
        const header = this._newHeader(options);
        this.sessionId = header.id;
        this.fileEntries = [header];
        this._buildIndex();
        this.leafRevision++;
        this.flushed = false;
        this.journalVersion = undefined;
        if (this.persist) {
            const fileTimestamp = header.timestamp.replace(/[:.]/g, "-");
            this.sessionFile = join(this.getSessionDir(), `${fileTimestamp}_${this.sessionId}.jsonl`);
        }
        return this.sessionFile;
    }
'''),
        (br'''            if (entry.type === "session")
                continue;
            this.byId.set(entry.id, entry);
''', br'''            if (entry.type === "session")
                continue;
            if (isLeafSelection(entry)) {
                if (entry.parentId === null || this.byId.has(entry.parentId)) this.leafId = entry.parentId;
                continue;
            }
            this.byId.set(entry.id, entry);
'''),
        (br'''    _rewriteFile() {
        if (!this.persist || !this.sessionFile)
            return;
        const fd = openSync(this.sessionFile, "w");
        try {
            for (const entry of this.fileEntries) {
                writeFileSync(fd, `${JSON.stringify(entry)}\n`);
            }
        }
        finally {
            closeSync(fd);
        }
    }
''', br'''    _refreshJournal(path) {
        const stamp = journalStamp(path);
        if (stamp === this.journalVersion) return;
        const entries = loadEntriesFromFile(path);
        if (entries[0]?.id !== this.sessionId || entries[0].version !== CURRENT_SESSION_VERSION) {
            throw new Error("The active session journal was replaced");
        }
        const leaf = this.leafId;
        if (leaf !== null && !entries.some(entry => entry.id === leaf)) {
            throw new Error("The active session journal no longer contains the selected branch");
        }
        this.fileEntries = entries;
        this._buildIndex();
        // Writers keep their own cursor even when a sibling has been selected elsewhere.
        this.leafId = leaf;
        this.journalVersion = stamp;
        this.journalNeedsTailValidation = true;
    }
'''),
        (br'''    _persist(entry) {
        if (!this.persist || !this.sessionFile)
            return;
        const hasAssistant = this.fileEntries.some((e) => e.type === "message" && e.message.role === "assistant");
        if (!hasAssistant) {
            if (this.flushed) {
                appendFileSync(this.sessionFile, `${JSON.stringify(entry)}\n`);
            }
            else {
                // Mark as not flushed so when assistant arrives, all entries get written
                this.flushed = false;
            }
            return;
        }
        if (!this.flushed) {
            const fd = openSync(this.sessionFile, "wx");
            try {
                for (const e of this.fileEntries) {
                    writeFileSync(fd, `${JSON.stringify(e)}\n`);
                }
            }
            finally {
                closeSync(fd);
            }
            this.flushed = true;
        }
        else {
            appendFileSync(this.sessionFile, `${JSON.stringify(entry)}\n`);
        }
    }
    _appendEntry(entry) {
        this.fileEntries.push(entry);
        this.byId.set(entry.id, entry);
        this.leafId = entry.id;
        this._persist(entry);
    }
''', br'''    _persist(entry) {
        if (!this.persist || !this.sessionFile) return;
        // Session setup records are queued until the first acknowledged entry.
        if (!this.flushed && ["model_change", "thinking_level_change"].includes(entry.type)) return;
        withJournalLock(this.sessionFile, path => {
            if (this.flushed) {
                this._refreshJournal(path);
                if (entry.parentId !== null && !this.byId.has(entry.parentId)) {
                    throw new Error("Cannot append to a missing session branch");
                }
                if (this.byId.has(entry.id)) entry.id = generateId(this.byId);
                appendJournalRecord(path, entry, this.journalNeedsTailValidation);
            }
            else {
                atomicJournalWrite(path, [...this.fileEntries, entry]);
                this.flushed = true;
            }
            this.journalVersion = journalStamp(path);
            this.journalNeedsTailValidation = false;
        });
    }
    _appendEntry(entry) {
        this._persist(entry);
        this.fileEntries.push(entry);
        this.byId.set(entry.id, entry);
        this.leafId = entry.id;
        this.leafRevision++;
    }
'''),
        (br'''    getEntry(id) {
        return this.byId.get(id);
    }
''', br'''    getEntry(id) {
        if (!this.byId.has(id)) this._refreshJournalOnRead();
        return this.byId.get(id);
    }
'''),
        (br'''    getEntries() {
        return this.fileEntries.filter((e) => e.type !== "session");
    }
''', br'''    _refreshJournalOnRead() {
        const file = this.sessionFile;
        if (this.flushed && file && journalStamp(file) !== this.journalVersion) {
            withJournalLock(file, path => this._refreshJournal(path));
        }
    }
    getEntries() {
        this._refreshJournalOnRead();
        return this.fileEntries.filter(entry => entry.type !== "session" && !isLeafSelection(entry));
    }
'''),
        (br'''        if (!this.byId.has(branchFromId)) {
            throw new Error(`Entry ${branchFromId} not found`);
        }
        this.leafId = branchFromId;
''', br'''        if (!this.getEntry(branchFromId)) {
            throw new Error(`Entry ${branchFromId} not found`);
        }
        this._selectLeaf(branchFromId);
'''),
        (br'''    resetLeaf() {
        this.leafId = null;
    }
''', br'''    resetLeaf() {
        this._selectLeaf(null);
    }
    _selectLeaf(leaf) {
        if (this.flushed) {
            const entry = {
                type: "custom",
                customType: LEAF_SELECTION,
                id: generateId(this.byId),
                parentId: leaf,
                timestamp: new Date().toISOString(),
            };
            this._persist(entry);
            this.fileEntries.push(entry);
        }
        if (this.leafId !== leaf) this.leafRevision++;
        this.leafId = leaf;
    }
'''),
        (br'''        if (branchFromId !== null && !this.byId.has(branchFromId)) {
            throw new Error(`Entry ${branchFromId} not found`);
        }
        this.leafId = branchFromId;
''', br'''        if (branchFromId !== null && !this.getEntry(branchFromId)) {
            throw new Error(`Entry ${branchFromId} not found`);
        }
'''),
        (br'''            this.fileEntries = [header, ...pathWithoutLabels, ...labelEntries];
            this.sessionId = newSessionId;
            this.sessionFile = newSessionFile;
            this._buildIndex();
            // Only write the file now if it contains an assistant message.
            // Otherwise defer to _persist(), which creates the file on the
            // first assistant response, matching the newSession() contract
            // and avoiding the duplicate-header bug when _persist()'s
            // no-assistant guard later resets flushed to false.
            const hasAssistant = this.fileEntries.some((e) => e.type === "message" && e.message.role === "assistant");
            if (hasAssistant) {
                this._rewriteFile();
                this.flushed = true;
            }
            else {
                this.flushed = false;
            }
''', br'''            const entries = [header, ...pathWithoutLabels, ...labelEntries];
            atomicJournalWrite(newSessionFile, entries);
            this.fileEntries = entries;
            this.sessionId = newSessionId;
            this.sessionFile = newSessionFile;
            this._buildIndex();
            this.leafRevision++;
            this.journalVersion = journalStamp(newSessionFile);
            this.journalNeedsTailValidation = false;
            this.flushed = true;
'''),
        (br'''        writeFileSync(newSessionFile, `${JSON.stringify(newHeader)}\n`, { flag: "wx" });
        // Copy all non-header entries from source
        for (const entry of sourceEntries) {
            if (entry.type !== "session") {
                appendFileSync(newSessionFile, `${JSON.stringify(entry)}\n`);
            }
        }
''', br'''        migrateToCurrentVersion(sourceEntries);
        atomicJournalWrite(newSessionFile, [newHeader, ...sourceEntries.slice(1)]);
'''),
        (br'''    appendCompaction(summary, firstKeptEntryId, tokensBefore, details, fromHook, usage) {
        const entry = {''', br'''    appendCompaction(summary, firstKeptEntryId, tokensBefore, details, fromHook, usage) {
        if (!this.getBranch().some(entry => entry.id === firstKeptEntryId)) {
            throw new Error("Compaction retained boundary is outside the selected branch");
        }
        const entry = {'''),
    )
)


AGENT_SESSION = "node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js"
AGENT_SESSION_PREIMAGE = "dec5883a233163881bb22afbbcdaecb30141efe3d2bcff62348335dc98d6cf8f"

PATCHES += tuple(
    FilePatch(AGENT_SESSION, AGENT_SESSION_PREIMAGE, old, new)
    for old, new in (
        (b'''            const pathEntries = this.sessionManager.getBranch();
            const settings = this.settingsManager.getCompactionSettings();
''', b'''            const sourceRevision = this.sessionManager.leafRevision;
            const pathEntries = this.sessionManager.getBranch();
            const settings = this.settingsManager.getCompactionSettings();
'''),
        (b'''                throw new Error("Compaction cancelled");
            }
            this.sessionManager.appendCompaction(summary, firstKeptEntryId, tokensBefore, details, fromExtension, usage);
            const newEntries = this.sessionManager.getEntries();
''', b'''                throw new Error("Compaction cancelled");
            }
            if (this.sessionManager.leafRevision !== sourceRevision) {
                throw new Error("The session branch changed during compaction");
            }
            const compactionEntryId = this.sessionManager.appendCompaction(summary, firstKeptEntryId, tokensBefore, details, fromExtension, usage);
'''),
        (b'''            // Get the saved compaction entry for the extension event
            const savedCompactionEntry = newEntries.find((e) => e.type === "compaction" && e.summary === summary);
            if (this._extensionRunner && savedCompactionEntry) {
                await this._extensionRunner.emit({
                    type: "session_compact",
                    compactionEntry: savedCompactionEntry,
                    fromExtension,
                    reason: "manual",
''', b'''            const savedCompactionEntry = this.sessionManager.getEntry(compactionEntryId);
            if (this._extensionRunner && savedCompactionEntry) {
                await this._extensionRunner.emit({
                    type: "session_compact",
                    compactionEntry: savedCompactionEntry,
                    fromExtension,
                    reason: "manual",
'''),
        (b'''            // Get the saved compaction entry for the extension event
            const savedCompactionEntry = newEntries.find((e) => e.type === "compaction" && e.summary === summary);
            if (this._extensionRunner && savedCompactionEntry) {
                await this._extensionRunner.emit({
                    type: "session_compact",
                    compactionEntry: savedCompactionEntry,
                    fromExtension,
                    reason,
''', b'''            const savedCompactionEntry = this.sessionManager.getEntry(compactionEntryId);
            if (this._extensionRunner && savedCompactionEntry) {
                await this._extensionRunner.emit({
                    type: "session_compact",
                    compactionEntry: savedCompactionEntry,
                    fromExtension,
                    reason,
'''),
        (b'''            const compactionResult = {
                summary,
''', b'''            const compactionResult = {
                compactionEntryId,
                summary,
'''),
        (b'''            const aborted = message === "Compaction cancelled" || (error instanceof Error && error.name === "AbortError");
            this._compactionAbortController = undefined;
''', b'''            const aborted = message === "Compaction cancelled" || (error instanceof Error && error.name === "AbortError");
            globalThis[Symbol.for("coherence.pi.stock-compaction.attempts")]
                ?.get(this._compactionAbortController?.signal)?.finish();
            this._compactionAbortController = undefined;
'''),
        (b'''        finally {
            this._autoCompactionAbortController = undefined;
        }
''', b'''        finally {
            globalThis[Symbol.for("coherence.pi.stock-compaction.attempts")]
                ?.get(this._autoCompactionAbortController?.signal)?.finish();
            this._autoCompactionAbortController = undefined;
        }
'''),
        (b'''            const result = {
                summary,
                firstKeptEntryId,
''', b'''            const result = {
                compactionEntryId,
                summary,
                firstKeptEntryId,
'''),
        (b'''        const oldLeafId = this.sessionManager.getLeafId();
        // No-op if already at target
''', b'''        const oldLeafId = this.sessionManager.getLeafId();
        const sourceRevision = this.sessionManager.leafRevision;
        // No-op if already at target
'''),
        (b'''        const { entries: entriesToSummarize, commonAncestorId } = collectEntriesForBranchSummary(this.sessionManager, oldLeafId, targetId);
''', b'''        const { entries, commonAncestorId } = collectEntriesForBranchSummary(this.sessionManager, oldLeafId, targetId);
        let entriesToSummarize = entries;
        if (options.summarize && entries.length) {
            const branch = this.sessionManager.getBranch(oldLeafId);
            const project = globalThis[Symbol.for("coherence.pi.branch-summary.project")];
            if (project) {
                entriesToSummarize = project(this.sessionManager, branch, entries);
            }
            else if (branch.some(entry => entry.type === "custom" &&
                ["qwen-context-selection-v1", "qwen-radiance-thinking-purge-v1", "qwen-context-deleted-block-v1",
                    "qwen-context-restored-block-v1"].includes(entry.customType))) {
                throw new Error("Branch summarization requires the session context policy");
            }
        }
'''),
        (b'''            // Switch leaf (with or without summary)
''', b'''            if (this.sessionManager.leafRevision !== sourceRevision) {
                throw new Error("The session branch changed during tree navigation");
            }
            // Switch leaf (with or without summary)
'''),
    )
)


def use_destination_context_estimate(patch):
    old = b'''        // Case 2: Threshold - context is getting large
'''
    if not patch.new.startswith(b"    _getAutoCompactionReason("):
        return patch
    updated = patch.new.replace(old, old + b'''        // Usage from another tokenizer does not describe the destination request.
        if (!sameModel) {
            return shouldCompact(estimateMessagesTokens(this.agent.state.messages), contextWindow, settings)
                ? "threshold" : undefined;
        }
''').replace(
        b'''            contextTokens = estimate.tokens;
''',
        b'''            contextTokens = usageMsg.provider === this.model.provider && usageMsg.model === this.model.id
                ? estimate.tokens : estimateMessagesTokens(messages);
''')
    return replace(patch, new=updated, legacy=(patch.new, *patch.legacy))
