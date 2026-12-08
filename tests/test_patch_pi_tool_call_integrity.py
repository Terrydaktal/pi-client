from __future__ import annotations

import hashlib
import os
import re
import runpy
import shutil
import subprocess
from pathlib import Path
from unittest import SkipTest

from pi_test_support import PiTestCase, ROOT, sdk_root, sdk_runtime

PATCHER = ROOT / "scripts" / "patch-pi-tool-call-integrity"
USAGE_PATCHER = ROOT / "scripts" / "patch-pi-streaming-usage"


def load_api() -> dict[str, object]:
    return runpy.run_path(str(PATCHER), run_name="patch_pi_tool_call_integrity_test")


def configure_fixture(api: dict[str, object], root: Path) -> Path:
    relative = "node_modules/example/runtime.js"
    old = b"repair partial JSON\n"
    new = b"require complete JSON\n"
    patch_type = api["FilePatch"]
    patch = patch_type(
        relative_path=relative,
        preimage_sha256=hashlib.sha256(old).hexdigest(),
        old=old,
        new=new,
    )
    api["run"].__globals__["PATCHES"] = (patch,)
    target = root / relative
    target.parent.mkdir(parents=True)
    target.write_bytes(old)
    target.chmod(0o644)
    return target


def stage_tool_packages(tmp_path: Path) -> None:
    packages = sdk_root()
    coding_tools = Path("pi-coding-agent/dist/core/tools")
    harness_tools = Path("pi-agent-core/dist/harness/tools")
    if shutil.which("node") is None or not all((packages / path / "edit-diff.js").exists()
                                              for path in (coding_tools, harness_tools)):
        raise SkipTest("requires the pinned Pi SDK and Node")

    dependencies = tmp_path / "node_modules"
    namespace = dependencies / "@earendil-works"
    namespace.mkdir(parents=True)
    staged_packages = {"pi-coding-agent", "pi-agent-core", "pi-tui"}
    for path in packages.parent.iterdir():
        if path.name != namespace.name:
            (dependencies / path.name).symlink_to(path)
    for path in packages.iterdir():
        target = namespace / path.name
        if path.name in staged_packages:
            shutil.copytree(path, target)
        else:
            target.symlink_to(path)


class PiToolCallIntegrityPatchTests(PiTestCase):
    def test_apply_is_authenticated_and_idempotent(self) -> None:
        tmp_path = self.temporary_directory()
        api = load_api()
        target = configure_fixture(api, tmp_path)

        api["run"](tmp_path, apply=True)
        assert target.read_bytes() == b"require complete JSON\n"
        api["run"](tmp_path, apply=False)
        api["run"](tmp_path, apply=True)

    def test_ordered_same_file_patch_chain_is_authenticated_and_idempotent(self) -> None:
        tmp_path = self.temporary_directory()
        api = load_api()
        relative = "node_modules/example/runtime.js"
        base = b"first old\nsecond old\n"
        first_new = base.replace(b"first old", b"first new")
        patch_type = api["FilePatch"]
        api["run"].__globals__["PATCHES"] = (
            patch_type(
                relative_path=relative,
                preimage_sha256=hashlib.sha256(base).hexdigest(),
                old=b"first old",
                new=b"first new",
            ),
            patch_type(
                relative_path=relative,
                preimage_sha256=hashlib.sha256(first_new).hexdigest(),
                old=b"second old",
                new=b"second new",
            ),
        )
        target = tmp_path / relative
        target.parent.mkdir(parents=True)
        target.write_bytes(base)
        target.chmod(0o644)

        api["run"](tmp_path, apply=True)
        assert target.read_bytes() == b"first new\nsecond new\n"
        api["run"](tmp_path, apply=False)
        api["run"](tmp_path, apply=True)

    def test_file_mutation_tools_preserve_bytes_and_report_committed_writes(self) -> None:
        tmp_path = self.temporary_directory()
        stage_tool_packages(tmp_path)
        api = load_api()
        api["run"].__globals__["PATCHES"] = tuple(
            patch for patch in api["PATCHES"] if Path(patch.relative_path).name in {"edit-diff.js", "edit.js", "write.js"}
        )
        api["run"](tmp_path, apply=True)
        api["run"](tmp_path, apply=False)
        api["run"](tmp_path, apply=True)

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
        stage_tool_packages(tmp_path)
        api = load_api()
        api["run"].__globals__["PATCHES"] = tuple(
            patch for patch in api["PATCHES"] if any(
                pattern in patch.relative_path for pattern in ("/dist/harness/", "/core/tools/bash.d.ts")
            )
        )
        api["run"](tmp_path, apply=True)
        api["run"](tmp_path, apply=False)
        continuation = runpy.run_path(str(ROOT / "scripts" / "patch-pi-precontinuation-compaction"))
        continuation["run"].__globals__["PATCHES"] = tuple(
            patch for patch in continuation["PATCHES"] if patch.relative_path.endswith("/agent-loop.js")
        )
        continuation["run"](tmp_path, apply=True)
        continuation["run"](tmp_path, apply=False)
        renderer = ROOT / "scripts" / "patch-pi-streaming-render"
        for mode in ("--apply", "--check", "--apply"):
            subprocess.run([renderer, mode, tmp_path], check=True)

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

    def test_unknown_runtime_bytes_fail_closed(self) -> None:
        tmp_path = self.temporary_directory()
        api = load_api()
        target = configure_fixture(api, tmp_path)
        target.write_bytes(b"unexpected\n")

        with self.assertRaisesRegex(api["PatchError"], "differs from both pinned patch states"):
            api["run"](tmp_path, apply=True)

    def test_usage_patcher_compatibility_bytes_match_this_patch_exactly(self) -> None:
        integrity_api = load_api()
        usage_api = runpy.run_path(str(USAGE_PATCHER), run_name="patch_pi_usage_compatibility_test")
        patch = integrity_api["PATCHES"][0]

        assert usage_api["TOOL_CALL_INTEGRITY_RELATIVE"] == patch.relative_path
        assert usage_api["TOOL_CALL_INTEGRITY_OLD"] == patch.old
        assert usage_api["TOOL_CALL_INTEGRITY_NEW"] == patch.new
        raw_patch = integrity_api["PATCHES"][1]
        assert raw_patch.relative_path == patch.relative_path
        assert usage_api["TOOL_CALL_RAW_IDS_OLD"] == raw_patch.old
        assert usage_api["TOOL_CALL_RAW_IDS_NEW"] == raw_patch.new
        stream_error_patch = integrity_api["PATCHES"][2]
        assert stream_error_patch.relative_path == patch.relative_path
        assert usage_api["TOOL_CALL_STREAM_ERROR_OLD"] == stream_error_patch.old
        assert usage_api["TOOL_CALL_STREAM_ERROR_NEW"] == stream_error_patch.new
        output_patch = integrity_api["PATCHES"][3]
        assert output_patch.relative_path == patch.relative_path
        assert usage_api["RADIANCE_OUTPUT_OLD"] == output_patch.old
        assert usage_api["RADIANCE_OUTPUT_NEW"] == output_patch.new

    def test_streaming_provider_error_patch_surfaces_bounded_cause(self) -> None:
        api = load_api()
        patch = api["PATCHES"][2]

        assert b"chunk.error !== undefined" in patch.new
        assert b"Provider streaming error" in patch.new
        assert b"slice(0, 1024)" in patch.new
        assert patch.new.count(patch.old) == 1

    def test_optional_raw_token_transport_accepts_standard_null_field(self) -> None:
        api = load_api()
        patch = api["PATCHES"][1]

        assert b"if (choice.token_ids != null)" in patch.new
        assert b"if (choice.token_ids !== undefined)" not in patch.new

    def test_patch_chain_accepts_only_a_terminal_newline_normalization(self) -> None:
        tmp_path = self.temporary_directory()
        api = load_api()
        patch_type = api["FilePatch"]
        relative = "node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js"
        base = b"first old\nsecond old"
        first_new = base.replace(b"first old", b"first new")
        patches = (
            patch_type(
                relative_path=relative,
                preimage_sha256=hashlib.sha256(base).hexdigest(),
                old=b"first old",
                new=b"first new",
            ),
            patch_type(
                relative_path=relative,
                preimage_sha256=hashlib.sha256(first_new).hexdigest(),
                old=b"second old",
                new=b"second new",
            ),
        )
        candidate = b"first new\nsecond new"

        assert api["classify_chain"](candidate, patches) == len(patches)
        assert api["classify_chain"](candidate + b"\n", patches) == len(patches)
        with self.assertRaisesRegex(api["PatchError"], "differs from both pinned patch states"):
            api["classify_chain"](candidate + b"\n\n", patches)

        # A clean install and an upgrade from any accepted state produce the same bytes.
        api["run"].__globals__["PATCHES"] = patches
        target = tmp_path / relative
        target.parent.mkdir(parents=True)
        for initial in (base, first_new + b"\n", candidate + b"\n"):
            target.write_bytes(initial)
            with self.assertRaises(api["PatchError"]):
                api["run"](tmp_path, apply=False)
            assert target.read_bytes() == initial
            api["run"](tmp_path, apply=True)
            assert target.read_bytes() == candidate
            inode = target.stat().st_ino
            api["run"](tmp_path, apply=False)
            api["run"](tmp_path, apply=True)
            assert target.stat().st_ino == inode
        target.write_bytes(candidate + b"\n\n")
        with self.assertRaisesRegex(api["PatchError"], "differs from both pinned patch states"):
            api["run"](tmp_path, apply=True)
        assert target.read_bytes() == candidate + b"\n\n"

    def test_transport_upgrade_and_both_patch_verifiers_on_the_real_adapter(self) -> None:
        tmp_path = self.temporary_directory()
        api = load_api()
        runtime = sdk_runtime()
        relative = api["PATCHES"][0].relative_path
        source = runtime / relative
        if not source.exists():
            raise SkipTest("pinned Pi runtime unavailable")
        patches = tuple(patch for patch in api["PATCHES"] if patch.relative_path == relative)
        api["run"].__globals__["PATCHES"] = patches
        data = source.read_bytes().removesuffix(b"\n")
        applied = api["classify_chain"](data, patches)
        for patch in reversed(patches[:applied]):
            data = data.replace(patch.new, patch.old)
        # Upgrade the previous complete release, then repeat --apply/--check.
        for patch in patches:
            if patch in api["TRANSPORT_PATCHES"]:
                break
            data = data.replace(patch.old, patch.new)
        target = tmp_path / relative
        target.parent.mkdir(parents=True)
        target.write_bytes(data)
        with self.assertRaises(api["PatchError"]):
            api["run"](tmp_path, apply=False)
        api["run"](tmp_path, apply=True)
        api["run"](tmp_path, apply=False)
        api["run"](tmp_path, apply=True)
        assert api["classify_chain"](target.read_bytes(), patches) == len(patches)
        usage = runpy.run_path(str(USAGE_PATCHER))
        assert usage["classify"](target.read_bytes(), usage["PATCHES"][0]) == "patched"
        for filename in ("qwen-transport-diagnostics.mjs", "qwen-prefix-lineage.mjs"):
            helper = target.with_name(filename)
            expected = (ROOT / "integrations/pi" / filename).read_bytes()
            assert helper.read_bytes() == expected
            helper.write_bytes(b"tampered")
            with self.assertRaisesRegex(api["PatchError"], f"helper is absent or outdated: .*{re.escape(filename)}"):
                api["run"](tmp_path, apply=False)
            api["run"](tmp_path, apply=True)
            assert helper.read_bytes() == expected
        target.write_bytes(target.read_bytes().replace(b"transport?.failure(error)", b"transport?.failure(null)"))
        with self.assertRaisesRegex(api["PatchError"], "differs from both pinned patch states"):
            api["run"](tmp_path, apply=True)

    def test_aborted_context_transform_upgrade_is_pinned_and_idempotent(self) -> None:
        tmp_path = self.temporary_directory()
        api = load_api()
        relative = "node_modules/@earendil-works/pi-ai/dist/api/transform-messages.js"
        source = sdk_runtime() / relative
        if not source.exists():
            raise SkipTest("pinned Pi runtime unavailable")
        patches = tuple(patch for patch in api["PATCHES"] if patch.relative_path == relative)
        data = source.read_bytes()
        applied = api["classify_chain"](data, patches)
        for patch in reversed(patches[:applied]):
            data = data.replace(patch.new, patch.old)
        target = tmp_path / relative
        target.parent.mkdir(parents=True)
        target.write_bytes(data)
        api["run"].__globals__["PATCHES"] = patches
        with self.assertRaisesRegex(api["PatchError"], "patch is absent"):
            api["run"](tmp_path, apply=False)
        api["run"](tmp_path, apply=True)
        api["run"](tmp_path, apply=False)
        api["run"](tmp_path, apply=True)
        assert api["classify_chain"](target.read_bytes(), patches) == len(patches)
        target.write_bytes(target.read_bytes() + b"// unrelated change\n")
        with self.assertRaisesRegex(api["PatchError"], "differs from both pinned patch states"):
            api["run"](tmp_path, apply=True)
