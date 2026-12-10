from __future__ import annotations

import hashlib
import importlib.machinery
import importlib.util
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import sys
from unittest.mock import patch

from pi_test_support import PiTestCase, ROOT

SCRIPT = ROOT / "scripts/pi-build-manifest"
SOURCE_BUILDER = ROOT / "scripts/pi-build-from-source"
loader = importlib.machinery.SourceFileLoader("pi_build_manifest", str(SCRIPT))
spec = importlib.util.spec_from_loader(loader.name, loader)
manifest = importlib.util.module_from_spec(spec)
sys.path.insert(0, str(SCRIPT.parent))
try:
    loader.exec_module(manifest)
    source_builder = runpy.run_path(str(SOURCE_BUILDER))
finally:
    sys.path.pop(0)

CLIENT_MANIFEST = ROOT / "integrations/pi/client-manifest.json"
CLIENT = json.loads(CLIENT_MANIFEST.read_bytes())
LEGACY_CLIENT = {
    **CLIENT,
    "sdk": {**CLIENT["sdk"], "entryPoint": "dist/cli.js", "patchers": ["footer", "project-history"]},
    "patchHelpers": ["pi-streaming-markdown.mjs"],
}
LEGACY_BYTES = json.dumps(LEGACY_CLIENT).encode()
PATCHERS = LEGACY_CLIENT["sdk"]["patchers"]
PATCH_SOURCES = manifest.patch_sources(LEGACY_CLIENT)


def install_fixture(tmp_path):
    runtime = tmp_path / "runtime"
    patch_root = tmp_path / "source"
    package = runtime / "node_modules/@earendil-works/pi-coding-agent"
    (package / "dist").mkdir(parents=True)
    (package / "package.json").write_text(json.dumps({"name": manifest.PACKAGE, "version": CLIENT["sdk"]["version"],
                                                      "bin": {"pi": "dist/cli.js"}}))
    (package / "dist/cli.js").write_text("export const fixture = true;\n")
    (patch_root / "scripts").mkdir(parents=True)
    (patch_root / "integrations/pi").mkdir(parents=True)
    (patch_root / "integrations/pi/client-manifest.json").write_bytes(LEGACY_BYTES)
    for name in PATCHERS:
        (patch_root / "scripts" / ("patch-pi-" + name)).write_text(
            "import pathlib, sys\n"
            "assert sys.argv[1] == '--check'\n"
            "runtime = pathlib.Path(sys.argv[2])\n"
            "with (runtime / 'checks.log').open('a') as log:\n"
            f"    log.write({name!r} + '\\n')\n")
    for path in PATCH_SOURCES:
        if not path.name.startswith("patch-pi-"):
            (patch_root / path).write_text(f"# synthetic patch source {path.name}\n")
    return runtime, patch_root, package


def run(installation, *arguments):
    runtime, patch_root, _ = installation
    return subprocess.run([sys.executable, str(SCRIPT), *arguments,
                           "--runtime", str(runtime), "--patch-root", str(patch_root)],
                          capture_output=True, text=True, timeout=10)


class PiBuildManifestTests(PiTestCase):
    def test_source_check_rejects_stale_workspace_receipt(self) -> None:
        installation = install_fixture(self.temporary_directory())
        runtime, patch_root, package = installation
        (patch_root / CLIENT_MANIFEST.relative_to(ROOT)).write_bytes(CLIENT_MANIFEST.read_bytes())
        bundled_cli = package / CLIENT["sdk"]["entryPoint"]
        bundled_cli.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(package / "dist/cli.js", bundled_cli)
        (package / "package.json").write_text(json.dumps({"name": manifest.PACKAGE, "version": CLIENT["sdk"]["version"],
                                                          "bin": {"pi": CLIENT["sdk"]["entryPoint"]}}))
        for name in CLIENT["providerHelpers"]:
            (patch_root / "integrations/pi" / name).write_text("export {};\n")
        shutil.copy2(SOURCE_BUILDER, patch_root / "scripts")
        shutil.copy2(ROOT / "scripts/fork_version.py", patch_root / "scripts")
        shutil.copy2(ROOT / "scripts/pi_client_manifest.py", patch_root / "scripts")
        for relative in ("package-lock.json", "integrations/pi/package.json", "integrations/pi/package-lock.json",
                         "integrations/pi/provenance.json"):
            (patch_root / relative).write_text("{}\n")
        source = patch_root / "packages/coding-agent/src/cli.ts"
        source.parent.mkdir(parents=True)
        source.write_text("export const fixture = true;\n")
        for name in ("package.json", "package-lock.json"):
            (runtime / name).write_text("{}\n")
        for name in source_builder["WORKSPACES"].keys() - {"pi-coding-agent"}:
            dependency = package.parent / name
            (dependency / "dist").mkdir(parents=True)
            (dependency / "package.json").write_text("{}\n")
        receipt = {
            "schema": source_builder["SCHEMA"],
            "legacy_patches": False,
            "artifact_fingerprint": source_builder["artifact_fingerprint"](runtime),
            **source_builder["source_identity"](patch_root, CLIENT),
        }
        (runtime / manifest.SOURCE_RECEIPT).write_text(json.dumps(receipt))

        assert run(installation, "--source", "--apply").returncode == 0
        assert run(installation, "--source", "--check").returncode == 0
        source.write_text("export const fixture = false;\n")
        result = run(installation, "--source", "--check")
        assert result.returncode == 2
        assert "workspace_fingerprint" in result.stderr
        assert run(installation, "--check").returncode == 0

    def test_apply_records_exact_fingerprint_and_verified_patch_sources(self) -> None:
        installation = install_fixture(self.temporary_directory())
        runtime, patch_root, package = installation
        assert run(installation, "--apply").returncode == 0
        path = package / "coherence-build.json"
        value = json.loads(path.read_bytes())
        assert value["schema"] == "coherence.pi.installed-build.v1"
        assert value["package"] == manifest.PACKAGE
        assert value["entry_point"] == "dist/cli.js"
        assert value["version"] == CLIENT["sdk"]["version"]
        assert value["patches_verified"] is True
        client = value["client_manifest"]
        assert (package / client["path"]).resolve() == patch_root / manifest.MANIFEST
        assert client["sha256"] == hashlib.sha256(LEGACY_BYTES).hexdigest()
        assert path.stat().st_mode & 0o777 == 0o600
        assert (runtime / "checks.log").read_text().splitlines() == PATCHERS
        assert value["sdk_files"] == [{"path": "pi-coding-agent/dist/cli.js",
                                       "sha256": hashlib.sha256((package / "dist/cli.js").read_bytes()).hexdigest()}]
        entry = value["sdk_files"][0]
        assert value["sdk_fingerprint"] == hashlib.sha256(f'{entry["path"]}\0{entry["sha256"]}\n'.encode()).hexdigest()
        assert len(value["patches"]) == len(PATCH_SOURCES)
        for entry, relative in zip(value["patches"], PATCH_SOURCES):
            actual = patch_root / relative
            assert (package / entry["path"]).resolve() == actual
            assert entry["sha256"] == hashlib.sha256(actual.read_bytes()).hexdigest()
        before = path.read_bytes()
        assert run(installation, "--apply").returncode == 0
        assert path.read_bytes() == before

    def test_fork_version_must_match_source_receipt_without_changing_npm_version(self) -> None:
        runtime, patch_root, package = install_fixture(self.temporary_directory())
        package_file = package / "package.json"
        metadata = json.loads(package_file.read_bytes())
        label = metadata["version"] + "-fork1.4.9-0"
        package_file.write_text(json.dumps({**metadata, "piForkVersion": label}))
        source = runtime / manifest.SOURCE_RECEIPT
        source.write_text(json.dumps({"fork_version": label}))

        value = manifest.build_manifest(runtime, patch_root)
        assert value["version"] == metadata["version"]
        assert value["fork_version"] == label
        source.write_text(json.dumps({"fork_version": label + "0"}))
        with self.assertRaisesRegex(ValueError, "invalid installed Pi fork version"):
            manifest.build_manifest(runtime, patch_root)

    def test_check_is_read_only_and_detects_sdk_or_patcher_changes(self) -> None:
        for source in ['patch-pi-footer', 'pi-streaming-markdown.mjs']:
            with self.subTest(source=source):
                installation = install_fixture(self.temporary_directory())
                runtime, patch_root, package = installation
                assert run(installation, "--apply").returncode == 0
                path = package / "coherence-build.json"
                before = path.read_bytes()
                checks = (runtime / "checks.log").read_bytes()
                assert run(installation, "--check").returncode == 0
                assert (runtime / "checks.log").read_bytes() == checks
                target = package / "dist/cli.js"
                original = target.read_bytes()
                target.write_bytes(original + b"// updated\n")
                assert run(installation, "--check").returncode == 2
                assert path.read_bytes() == before
                target.write_bytes(original)
                assert run(installation, "--check").returncode == 0
                target = patch_root / "scripts" / source
                target.write_text(target.read_text() + "# updated patch source\n")
                assert run(installation, "--check").returncode == 2
                assert path.read_bytes() == before

    def test_failed_patch_check_never_publishes_or_overwrites_manifest(self) -> None:
        installation = install_fixture(self.temporary_directory())
        _, patch_root, package = installation
        assert run(installation, "--apply").returncode == 0
        before = (package / "coherence-build.json").read_bytes()
        (patch_root / "scripts/patch-pi-footer").write_text("raise SystemExit(1)\n")
        assert run(installation, "--apply").returncode == 2
        assert (package / "coherence-build.json").read_bytes() == before

    def test_inventory_allows_internal_npm_alias_but_ignores_generated_or_private_files(self) -> None:
        installation = install_fixture(self.temporary_directory())
        runtime, _, package = installation
        nested = package / "node_modules/@earendil-works/pi-tui/dist"
        nested.mkdir(parents=True)
        (nested / "terminal.js").write_text("export const terminal = 1;\n")
        alias = runtime / "node_modules/@earendil-works/pi-tui"
        alias.symlink_to("pi-coding-agent/node_modules/@earendil-works/pi-tui", target_is_directory=True)
        for name in manifest.SKIP:
            ignored = package / "dist" / name
            ignored.mkdir()
            (ignored / "private.js").write_text("must not be read")
        (package / "dist/not-code.map").write_text("must not be read")
        files, _ = manifest.sdk_inventory(runtime)
        assert [entry["path"] for entry in files] == ["pi-coding-agent/dist/cli.js", "pi-tui/dist/terminal.js"]
        alias.unlink()
        alias.symlink_to(package.parent.parent.parent.parent.parent, target_is_directory=True)
        with self.assertRaisesRegex(ValueError, "outside the runtime"):
            manifest.sdk_inventory(runtime)

    def test_inventory_refuses_escape_links_limits_and_incomplete_cli(self) -> None:
        installation = install_fixture(self.temporary_directory())
        runtime, _, package = installation
        target = package / "dist/extra.js"
        target.symlink_to("cli.js")
        with self.assertRaisesRegex(ValueError, "symlink inside SDK"):
            manifest.sdk_inventory(runtime)
        target.unlink()
        with patch.object(manifest, "MAX_FILES", 0):
            with self.assertRaisesRegex(ValueError, "budget exceeded"):
                manifest.sdk_inventory(runtime)
        with patch.object(manifest, "MAX_DIRECTORIES", 0):
            with self.assertRaisesRegex(ValueError, "directory budget exceeded"):
                manifest.sdk_inventory(runtime)
        with patch.object(manifest, "MAX_BYTES", 1):
            with self.assertRaisesRegex(ValueError, "budget exceeded"):
                manifest.sdk_inventory(runtime)
        (package / "dist/cli.js").unlink()
        with self.assertRaisesRegex(ValueError, "CLI is missing"):
            manifest.sdk_inventory(runtime)

    def test_publication_refuses_symlink_and_shared_writable_package(self) -> None:
        installation = install_fixture(self.temporary_directory())
        _, _, package = installation
        victim = package / "unrelated.txt"
        victim.write_text("unchanged")
        (package / "coherence-build.json").symlink_to(victim)
        assert run(installation, "--apply").returncode == 2
        assert victim.read_text() == "unchanged"
        (package / "coherence-build.json").unlink()
        package.chmod(0o777)
        assert run(installation, "--apply").returncode == 2
        assert not (package / "coherence-build.json").exists()

    def test_patch_change_during_check_does_not_gain_verified_manifest(self) -> None:
        installation = install_fixture(self.temporary_directory())
        _, patch_root, package = installation
        patch = patch_root / "scripts/patch-pi-project-history"
        patch.write_text("from pathlib import Path\np = Path(__file__)\np.write_text(p.read_text() + '# changed\\n')\n")
        result = run(installation, "--apply")
        assert result.returncode == 2
        assert "changed during verification" in result.stderr
        assert not (package / "coherence-build.json").exists()

    def test_utf8_inventory_sort_and_digest_are_cross_language_deterministic(self) -> None:
        installation = install_fixture(self.temporary_directory())
        runtime, _, package = installation
        for name in ["é.js", "Z.js", "a.js"]:
            (package / "dist" / name).write_text("// code\n")
        files, identity = manifest.sdk_inventory(runtime)
        assert [entry["path"] for entry in files] == sorted([entry["path"] for entry in files], key=lambda value: value.encode())
        assert identity == hashlib.sha256(b"".join(entry["path"].encode() + b"\0" + entry["sha256"].encode() + b"\n" for entry in files)).hexdigest()
