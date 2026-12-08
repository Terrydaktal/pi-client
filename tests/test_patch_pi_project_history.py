from __future__ import annotations

import hashlib
import runpy
import shutil
import subprocess
from pathlib import Path
from unittest import SkipTest

from pi_test_support import PiTestCase, ROOT, sdk_runtime

PATCHER = ROOT / "scripts" / "patch-pi-project-history"


def load_api() -> dict[str, object]:
    return runpy.run_path(str(PATCHER), run_name="patch_pi_project_history_test")


def configure_fixture(api: dict[str, object], root: Path) -> list[Path]:
    patch_type = api["FilePatch"]
    patches = []
    targets = []
    for index, (old, new) in enumerate(
        (
            (b"model-specific history\n", b"project-local history\n"),
            (b"match a UUID\n", b"match last or a UUID\n"),
            (b"path or ID help\n", b"path, ID, or last help\n"),
        )
    ):
        relative = f"node_modules/example/file-{index}.js"
        patches.append(
            patch_type(
                relative_path=relative,
                preimage_sha256=hashlib.sha256(old).hexdigest(),
                old=old,
                new=new,
            )
        )
        target = root / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(old)
        target.chmod(0o644)
        targets.append(target)
    api["run"].__globals__["PATCHES"] = tuple(patches)
    return targets


def real_session_manager_patches():
    history_api = load_api()
    count_api = runpy.run_path(
        str(ROOT / "scripts" / "patch-pi-precontinuation-compaction"),
        run_name="composed_count_patch_test",
    )
    relative = "node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js"
    history = next(patch for patch in history_api["PATCHES"] if patch.relative_path == relative)
    projections = tuple(patch for patch in count_api["PATCHES"] if patch.relative_path == relative)
    installed = sdk_runtime() / relative
    if not installed.is_file():
        raise SkipTest("pinned public Pi SDK is not installed")
    baseline = installed.read_bytes()
    for patch in reversed(projections):
        for known in (patch.new, *patch.legacy):
            if known in baseline:
                baseline = baseline.replace(known, patch.old)
                break
    baseline = baseline.replace(history.new, history.old)
    assert hashlib.sha256(baseline).hexdigest() == history.preimage_sha256
    assert all(history.preimage_sha256 in patch.alternate_preimage_sha256 for patch in projections)
    history_api["run"].__globals__["PATCHES"] = (history,)
    count_api["run"].__globals__["PATCHES"] = projections
    return history_api, count_api, history, projections, baseline


class PiProjectHistoryPatchTests(PiTestCase):
    def test_apply_is_authenticated_and_idempotent(self) -> None:
        tmp_path = self.temporary_directory()
        api = load_api()
        targets = configure_fixture(api, tmp_path)

        api["run"](tmp_path, apply=True)
        assert [target.read_bytes() for target in targets] == [
            b"project-local history\n",
            b"match last or a UUID\n",
            b"path, ID, or last help\n",
        ]
        api["run"](tmp_path, apply=False)
        api["run"](tmp_path, apply=True)

    def test_unknown_runtime_bytes_fail_closed(self) -> None:
        tmp_path = self.temporary_directory()
        api = load_api()
        targets = configure_fixture(api, tmp_path)
        targets[1].write_bytes(b"unexpected\n")

        with self.assertRaisesRegex(api["PatchError"], "differs from both pinned patch states"):
            api["run"](tmp_path, apply=True)

    def test_real_patch_makes_history_model_neutral_and_adds_last(self) -> None:
        api = load_api()
        session_manager, main, help_patch = api["PATCHES"]

        assert b'return join(resolvePath(cwd), ".pi", "sessions")' in session_manager.new
        assert b"mode: 0o700" in session_manager.new
        assert b'sessionArg === "last"' in main.new
        assert b"localSessions[0]" in main.new
        assert b"--session <path|id|last>" in help_patch.new

    def test_real_last_patch_upgrades_existing_sdk_and_only_creates_on_missing_latest(self) -> None:
        tmp_path = self.temporary_directory()
        api = load_api()
        main = next(patch for patch in api["PATCHES"] if patch.relative_path.endswith("/main.js"))
        installed = sdk_runtime() / main.relative_path
        node = shutil.which("node")
        if not installed.is_file() or node is None:
            raise SkipTest("pinned public Pi SDK and Node.js are required")

        old, new = main.followup
        history = api["without_known_compaction_projection"](installed.read_bytes(), main)
        stock = history.replace(new, old).replace(main.new, main.old)
        assert hashlib.sha256(stock).hexdigest() == main.preimage_sha256
        legacy = stock.replace(main.old, main.new)
        target = tmp_path / main.relative_path
        target.parent.mkdir(parents=True)
        api["run"].__globals__["PATCHES"] = (main,)
        for initial in (stock, legacy):
            target.write_bytes(initial)
            api["run"](tmp_path, apply=True)
            api["run"](tmp_path, apply=False)
            assert target.read_bytes() == legacy.replace(old, new)

        source = target.read_text()
        resolver = source[source.index("async function resolveSessionPath("):source.index("/** Prompt user")]
        startup = source[source.index("async function createSessionManager("):source.index("function buildSessionOptions(")]
        script = """
import assert from "node:assert/strict";
const chalk = { red: String };
const console = { error() {} };
const process = { exit(code) { throw Error(`exit ${code}`); } };
let local = [];
const SessionManager = {
    list: async () => local,
    listAll: async () => [],
    create: (cwd, dir) => ({ kind: "new", cwd, dir }),
};
const openSessionOrExit = (path) => ({ kind: "existing", path });
""" + resolver + startup + """
const launch = (options) => createSessionManager(options, "/project", "/project/.pi/sessions");
assert.deepEqual(await launch({ session: "last" }), {
    kind: "new", cwd: "/project", dir: "/project/.pi/sessions",
});
await assert.rejects(launch({ session: "explicit-missing-id" }), /exit 1/);
await assert.rejects(launch({ fork: "last" }), /exit 1/);
local = [{ id: "abc", path: "/project/.pi/sessions/session.jsonl" }];
assert.deepEqual(await launch({ session: "last" }), {
    kind: "existing", path: "/project/.pi/sessions/session.jsonl",
});
"""
        subprocess.run([node, "--input-type=module"], input=script, text=True, check=True)

    def test_real_session_manager_patches_compose_in_both_orders(self) -> None:
        for first_patch in ['count', 'history']:
            for initial_state in (
                'stock',
                'count_only',
                'history_only',
                'both',
                'tail_only',
                'count_tail',
                'history_tail',
                'all',
            ):
                with self.subTest(first_patch=first_patch, initial_state=initial_state):
                    tmp_path = self.temporary_directory()
                    history_api, count_api, history, projections, baseline = real_session_manager_patches()
                    count = next(patch for patch in projections if b"historicalTokens" in patch.new)
                    tail = next(patch for patch in projections if b"emptyRetainedTail" in patch.new)
                    data = baseline
                    if initial_state in {"count_only", "both", "count_tail", "all"}:
                        data = data.replace(count.old, count.new)
                    if initial_state in {"history_only", "both", "history_tail", "all"}:
                        data = data.replace(history.old, history.new)
                    if initial_state in {"tail_only", "count_tail", "history_tail", "all"}:
                        data = data.replace(tail.old, tail.new)
                    target = tmp_path / history.relative_path
                    target.parent.mkdir(parents=True)
                    target.write_bytes(data)
                    target.chmod(0o644)
                    apis = [count_api, history_api] if first_patch == "count" else [history_api, count_api]
                    for api in apis:
                        api["run"](tmp_path, apply=True)
                    final = target.read_bytes()
                    assert count.new in final
                    assert tail.new in final
                    assert history.new in final
                    restored = final.replace(history.new, history.old)
                    for patch in reversed(projections):
                        restored = restored.replace(patch.new, patch.old)
                    assert restored == baseline
                    for api in apis:
                        api["run"](tmp_path, apply=False)
                        api["run"](tmp_path, apply=True)
                    assert target.read_bytes() == final

    def test_composed_real_session_manager_authentication_rejects_unknown_changes(self) -> None:
        for mutation in (
            'outside_both',
            'inside_count',
            'inside_history',
            'duplicated_count',
            'inside_tail',
            'duplicated_tail',
        ):
            with self.subTest(mutation=mutation):
                tmp_path = self.temporary_directory()
                history_api, count_api, history, projections, baseline = real_session_manager_patches()
                count = next(patch for patch in projections if b"historicalTokens" in patch.new)
                tail = next(patch for patch in projections if b"emptyRetainedTail" in patch.new)
                data = baseline.replace(history.old, history.new)
                for patch in projections:
                    data = data.replace(patch.old, patch.new)
                if mutation == "outside_both":
                    data += b"\n// unrecognized unrelated SDK change\n"
                elif mutation == "inside_count":
                    data = data.replace(b"historicalTokens >= 0", b"historicalTokens >= -1")
                elif mutation == "inside_history":
                    data = data.replace(b'mode: 0o700', b'mode: 0o777')
                elif mutation == "duplicated_count":
                    data += count.new
                elif mutation == "inside_tail":
                    data = data.replace(b"emptyRetainedTail === true", b"emptyRetainedTail !== false")
                else:
                    data += tail.new
                target = tmp_path / history.relative_path
                target.parent.mkdir(parents=True)
                target.write_bytes(data)
                target.chmod(0o644)
                for api in [history_api, count_api]:
                    for apply in [False, True]:
                        with self.assertRaisesRegex(api["PatchError"], "differs from both pinned patch states"):
                            api["run"](tmp_path, apply=apply)
                assert target.read_bytes() == data
