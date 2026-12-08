from __future__ import annotations

import os
import shutil
import subprocess
from pathlib import Path
from unittest import SkipTest

from pi_test_support import PiTestCase, sdk_root


def link_sdk(folder: Path) -> None:
    packages = sdk_root().resolve()
    entrypoints = [
        packages / "pi-coding-agent/dist/core/tools/edit.js",
        packages / "pi-agent-core/dist/harness/tools/edit.js",
    ]
    if shutil.which("node") is None or not all(path.is_file() for path in entrypoints):
        raise SkipTest("requires a built Pi SDK and Node")
    (folder / "node_modules").symlink_to(packages.parent, target_is_directory=True)


class PiSdkToolResultsTests(PiTestCase):
    def test_file_mutation_tools_preserve_bytes_and_report_committed_writes(self) -> None:
        tmp_path = self.temporary_directory()
        link_sdk(tmp_path)

        subprocess.run(["node", "--input-type=module", "-"], cwd=tmp_path, check=True, text=True, input=r"""
import assert from "node:assert/strict";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { applyPatch } from "diff";
import { createEditToolDefinition } from "./node_modules/@earendil-works/pi-coding-agent/dist/core/tools/edit.js";
import { applyEditsToNormalizedContent as applyInCodingAgent, computeEditsDiff } from "./node_modules/@earendil-works/pi-coding-agent/dist/core/tools/edit-diff.js";
import { createWriteToolDefinition } from "./node_modules/@earendil-works/pi-coding-agent/dist/core/tools/write.js";
import { applyEditsToNormalizedContent as applyInHarness } from "./node_modules/@earendil-works/pi-agent-core/dist/harness/tools/edit-diff.js";
import { createEditTool } from "./node_modules/@earendil-works/pi-agent-core/dist/harness/tools/edit.js";
import { createWriteTool } from "./node_modules/@earendil-works/pi-agent-core/dist/harness/tools/write.js";
import { NodeExecutionEnv } from "./node_modules/@earendil-works/pi-agent-core/dist/harness/env/nodejs.js";

const path = "fixture.txt";
const edit = (oldText, newText) => ({ oldText, newText });
const original = "Ａ label = “start”  \nrow1\nrow2\nrow3\naccent=e\u0301\n";
const changes = [
    edit('label = "start"', 'label = "done"'),
    edit("row1", "new1"),
    edit("row2", "new2"),
    edit("row3", "new3"),
    edit("accent=e", "accent=a"),
];
const expected = "Ａ label = \"done\"  \nnew1\nnew2\nnew3\naccent=a\u0301\n";

for (const apply of [applyInCodingAgent, applyInHarness]) {
    assert.deepEqual(apply(original, changes, path), { baseContent: original, newContent: expected });
    const variants = 'key = "text"\nkey = “text”\n';
    assert.equal(apply(variants, [edit('key = "text"', "winner")], path).newContent,
        "winner\nkey = “text”\n");
    assert.throws(() => apply("aaa\n", [edit("aa", "X")], path), /Found 2 occurrences/);
    assert.throws(() => apply("“abc”\n‘abc’\n", [edit("ABC", "replacement")], path), /Could not find/);
    assert.throws(() => apply("“abc”\n„abc”\n", [edit('"abc"', "replacement")], path), /Found 2 occurrences/);
    assert.throws(() => apply("ligature: ﬃ", [edit("fi", "X")], path), /Could not find/);
    assert.throws(() => apply("label: “abc”", [
        edit('"abc"', "replacement"), edit("abc", "overlap"),
    ], path), /overlap/);
    assert.equal(apply("test—value\nleft   \nnext”\n", [
        edit("test-value", "first"),
        edit('\nnext"', "\nupdated"),
    ], path).newContent, "first\nleft   \nupdated\n");
    assert.equal(apply("prior “end”   \nnext", [edit('"end"\n', "middle\n")], path).newContent,
        "prior middle\nnext");
    assert.equal(apply("prior “end”   ", [edit('"end"', "middle")], path).newContent,
        "prior middle   ");
    assert.equal(apply("ㄱㅏ “marker”  \n", [edit('"marker"', "changed")], path).newContent,
        "ㄱㅏ changed  \n");
}

const crlfWithBom = (content) => "\uFEFF" + content.replaceAll("\n", "\r\n");
await writeFile(path, crlfWithBom(original));
const tool = createEditToolDefinition(process.cwd());
const apply = (edits) => tool.execute("fixture", { path, edits });
await assert.rejects(apply([...changes.slice(0, 4), edit("new1", "other")]), /Could not find edits\[4\]/);
assert.equal(await readFile(path, "utf8"), crlfWithBom(original));
await apply(changes);
assert.equal(await readFile(path, "utf8"), crlfWithBom(expected));

const env = new NodeExecutionEnv({ cwd: process.cwd() });
for (const editTool of [tool, createEditTool()]) {
    const invoke = (edits) => editTool.execute("fixture", { path, edits }, undefined, undefined, { env });
    const mixed = '\uFEFFleave CRLF\r\nleave LF\nfirst “word”\r\nsecond word\nleave EOF';
    const changed = '\uFEFFleave CRLF\r\nleave LF\nFIRST\r\nSECOND\nleave EOF';
    const edits = [edit('first "word"\nsecond word', 'FIRST\nSECOND')];
    await writeFile(path, mixed);
    const preview = await computeEditsDiff(path, edits, process.cwd());
    const { details } = await invoke(edits);
    assert.deepEqual(await readFile(path), Buffer.from(changed));
    assert.equal(details.diff, preview.diff);
    assert.equal(applyPatch(mixed, details.patch, { autoConvertLineEndings: false }), changed);
    assert.doesNotMatch(details.diff, /^[+-]\d+ leave/m);

    const bad = Buffer.concat([Buffer.from("untouched "), Buffer.from([0xff]), Buffer.from("\nreplace this\n")]);
    await writeFile(path, bad);
    await assert.rejects(invoke([edit("replace this", "new")]), /Expected UTF-8 text/);
    assert.match((await computeEditsDiff(path, [edit("replace this", "new")], process.cwd())).error, /Expected UTF-8 text/);
    assert.deepEqual(await readFile(path), bad);
    await writeFile(path, mixed);
    await assert.rejects(invoke([edit("leave LF", "\ud800")]), /Expected UTF-8 text/);
    assert.deepEqual(await readFile(path), Buffer.from(mixed));
}

for (const mode of ["coding", "harness"]) {
    for (const kind of ["edit", "write"]) {
        await writeFile(path, "old value");
        const controller = new AbortController();
        const content = "ok 😀 é";
        const fixtureEnv = new NodeExecutionEnv({ cwd: process.cwd() });
        const commit = mode === "coding" ? writeFile : fixtureEnv.writeFile.bind(fixtureEnv);
        const writeAndAbort = async (absolutePath, value) => {
            const result = await commit(absolutePath, value);
            controller.abort();
            return result;
        };
        fixtureEnv.writeFile = writeAndAbort;
        const tools = mode === "coding" ? {
            edit: createEditToolDefinition(process.cwd(), { operations: { access, readFile, writeFile: writeAndAbort } }),
            write: createWriteToolDefinition(process.cwd(), {
                operations: { mkdir: (dir) => mkdir(dir, { recursive: true }), writeFile: writeAndAbort },
            }),
        } : { edit: createEditTool(), write: createWriteTool() };
        const params = kind === "edit" ? { path, edits: [edit("old value", content)] } : { path, content };
        const result = await tools[kind].execute("commit", params, controller.signal, undefined, { env: fixtureEnv });
        assert.equal(controller.signal.aborted, true);
        assert.equal(await readFile(path, "utf8"), content);
        if (kind === "write") assert.match(result.content[0].text, /Successfully wrote 10 bytes/);
        await assert.rejects(tools[kind].execute("pre-cancelled", params, controller.signal, undefined, { env: fixtureEnv }), /aborted/i);
        await fixtureEnv.cleanup();
    }
}
await env.cleanup();
""")

    def test_shell_completion_preserves_failure_and_full_output_in_sdk_results(self) -> None:
        tmp_path = self.temporary_directory()
        bash = shutil.which("bash")
        if os.name != "posix" or bash is None or shutil.which("awk") is None:
            raise SkipTest("requires Bash signal handling and awk")
        link_sdk(tmp_path)

        subprocess.run(["node", "--input-type=module", "-", bash], cwd=tmp_path, check=True, text=True, timeout=15, input=r"""
import assert from "node:assert/strict";
import { readFile, unlink } from "node:fs/promises";
import { runAgentLoop } from "./node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js";
import { createBashToolDefinition } from "./node_modules/@earendil-works/pi-coding-agent/dist/core/tools/bash.js";
import { createBashTool } from "./node_modules/@earendil-works/pi-agent-core/dist/harness/tools/bash.js";
import { NodeExecutionEnv } from "./node_modules/@earendil-works/pi-agent-core/dist/harness/env/nodejs.js";

const cwd = process.cwd();
const shellPath = process.argv[2];
const env = new NodeExecutionEnv({ cwd, shellPath });
const coding = createBashToolDefinition(cwd, { shellPath, exposeSessionEnvironment: false });
const harness = createBashTool();
const large = `awk 'BEGIN { for (i=0;i<2300;i++) print "output-"i }'`;

for (const tool of [coding, harness]) {
    const invoke = (args, signal, update) => tool.execute("test", args, signal, update, { env });
    const success = await invoke({ command: "echo 'Command exited with code 99'" });
    assert.deepEqual(success.details.shellExit, { code: 0, outcome: "exited" });
    const failureCases = [
        { args: { command: `${large}; exit 7` }, outcome: "exited", code: 7, status: /Command exited with code 7$/ },
        { args: { command: `${large}; kill -TERM $$` }, outcome: "signaled", code: null, status: /signal SIGTERM$/ },
        { args: { command: `${large}; sleep 30`, timeout: 0.2 }, outcome: "timeout", code: null, status: /Command timed out/ },
        { args: { command: `${large}; sleep 30` }, outcome: "aborted", code: null, status: /Command aborted/ },
    ];
    for (const { args, outcome, code, status } of failureCases) {
        const controller = new AbortController();
        let thrown;
        try {
            await invoke(args, controller.signal, (update) => {
                if (outcome === "aborted" && update.content[0]?.text.includes("output-2299")) controller.abort();
            });
        } catch (error) { thrown = error; }
        assert.match(thrown?.message ?? "", status);
        const { shellExit, fullOutputPath, truncation } = thrown.shellResultDetails;
        assert.equal(shellExit.code, code);
        assert.equal(shellExit.outcome, outcome);
        if (outcome === "signaled") assert.equal(shellExit.signal, "SIGTERM");
        assert.equal(truncation.truncated, true);
        assert.ok(thrown.message.startsWith(truncation.content));
        const output = await readFile(fullOutputPath, "utf8");
        assert.ok(output.startsWith("output-0\n"));
        assert.ok(output.endsWith("output-2299\n"));
        await unlink(fullOutputPath);
    }

    const model = { id: "fixture", api: "openai-completions", provider: "openai", input: ["text"],
        reasoning: false, contextWindow: 16000, maxTokens: 4096, baseUrl: "http://fixture.invalid/v1" };
    const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    let toolResult;
    let calls = 0;
    await runAgentLoop([{ role: "user", content: "Run synthetic tool", timestamp: 0 }],
        { systemPrompt: "fixture", messages: [], tools: [{ ...tool, execute: (_id, args, signal, update) => invoke(args, signal, update) }] },
        { model, convertToLlm: (messages) => messages, afterToolCall: (event) => { toolResult = event; } },
        () => {}, undefined, async () => {
            const first = calls++ === 0;
            const content = first ? [{ type: "toolCall", id: "call", name: tool.name,
                arguments: { command: "echo hello; kill -TERM $$" } }] : [{ type: "text", text: "done" }];
            const message = { role: "assistant", api: model.api, provider: model.provider, model: model.id,
                content, stopReason: first ? "toolUse" : "stop", usage, timestamp: calls };
            return { async *[Symbol.asyncIterator]() { yield { type: "done", message }; }, async result() { return message; } };
        });
    assert.equal(toolResult.isError, true);
    assert.deepEqual(toolResult.result.details.shellExit, { code: null, signal: "SIGTERM", outcome: "signaled" });
}
await env.cleanup();
""")
