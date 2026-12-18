"""Verify the shared Pi client inventory, desktop profile, and SDK installer."""

from hashlib import sha256
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

import pytest
from pi_client_paths import pi_client_root


ROOT = Path(__file__).resolve().parents[1]
MANIFEST = Path("integrations/pi/client-manifest.json")
PROFILE_INSTALLER = ROOT / "scripts/install-pi-client-profile"
RADIANCE_BACKEND = "src/qwen_r9700_lab/radiance_backend.py"


@pytest.fixture(scope="module")
def client_root():
    return pi_client_root()


@pytest.fixture(scope="module")
def client_manifest(client_root):
    return json.loads((client_root / MANIFEST).read_bytes())


def write_executable(path, data):
    path.write_text(data)
    path.chmod(0o755)


def inventory(client_root, root, *args):
    script = client_root / "scripts/pi-client-inventory"
    return subprocess.run([sys.executable, str(script), "--root", str(root), *args],
                          capture_output=True, text=True, check=False)


def test_client_root_uses_local_pointer_and_validates_explicit_overrides(tmp_path):
    backend, client = tmp_path / "backend", tmp_path / "shared client"
    other = tmp_path / "other client"
    for root in (backend, client, other):
        path = root / MANIFEST
        path.parent.mkdir(parents=True)
        path.write_text("{}")

    scripts = backend / "scripts"
    scripts.mkdir()
    for name in ("pi-client-source-root", "pi_client_source_root.py"):
        shutil.copy2(ROOT / "scripts" / name, scripts)
    command = [str(scripts / "pi-client-source-root")]
    environment = {key: value for key, value in os.environ.items() if key != "COHERENCE_PI_CLIENT_ROOT"}
    missing = subprocess.run(command, env=environment, capture_output=True, text=True)
    assert missing.returncode == 2 and "COHERENCE_PI_CLIENT_ROOT" in missing.stderr

    pointer = backend / ".pi-client-source"
    pointer.write_text(f"{client}\n")
    assert subprocess.check_output(command, env=environment, text=True).strip() == str(client)
    assert subprocess.check_output(command, env={**environment, "COHERENCE_PI_CLIENT_ROOT": str(other)},
                                   text=True).strip() == str(other)
    internal = subprocess.run(command, env={**environment, "COHERENCE_PI_CLIENT_ROOT": str(backend)},
                              capture_output=True, text=True)
    assert internal.returncode == 2 and "separate checkout" in internal.stderr

    pointer.write_text("relative/path\n")
    invalid = subprocess.run(command, env=environment, capture_output=True, text=True)
    assert invalid.returncode == 2 and "absolute directory" in invalid.stderr


def test_shared_profile_exports_deterministic_bundle_without_models_or_generated_binaries(client_root, client_manifest):
    first = inventory(client_root, client_root)
    assert first.returncode == 0, first.stderr
    paths = json.loads(first.stdout)
    assert paths == sorted(set(paths))
    assert inventory(client_root, client_root).stdout == first.stdout
    assert set(client_manifest["extensions"]) == set(client_manifest["opsecExtensions"])
    assert "scripts/pi_client_manifest.py" in paths
    assert "scripts/pi_client_restart.py" in paths
    assert "integrations/pi/qwen-cache-reuse-preview.mjs" in paths
    assert "integrations/pi/qwen-response-receipts.mjs" in paths
    assert "integrations/pi/qwen4-telemetry.ts" in paths
    assert "integrations/pi/qwen-native-telemetry.mjs" in paths
    assert all(f"integrations/pi/{name}" in paths for name in client_manifest["resources"])
    assert all(f"scripts/patch-pi-{name}" in paths for name in client_manifest["sdk"]["patchers"])
    assert all(f"scripts/{name}" in paths for name in client_manifest["patchHelpers"])
    assert not any("/models" in path or "/rust/target/" in path for path in paths)
    for profile, prompt in client_manifest["operatingPrompts"].items():
        installed = inventory(client_root, client_root, "--profile", profile)
        assert installed.returncode == 0, installed.stderr
        extensions = client_manifest["desktopExtensions"] if profile == "desktop" else []
        assert json.loads(installed.stdout) == sorted([
            *paths, f"integrations/pi/{prompt}",
            *(f"integrations/pi/{name}" for name in extensions),
        ])


def test_inventory_rejects_invalid_relative_paths_and_symlinks(tmp_path, client_root, client_manifest):
    manifest = tmp_path / MANIFEST
    manifest.parent.mkdir(parents=True)
    manifest.write_text(json.dumps({**client_manifest, "resources": ["../../private"]}))
    rejected = inventory(client_root, tmp_path)
    assert rejected.returncode == 2 and "invalid" in rejected.stderr

    for bad_name in ("../desktop.md", client_manifest["operatingPrompts"]["opsec"]):
        prompts = {**client_manifest["operatingPrompts"], "desktop": bad_name}
        manifest.write_text(json.dumps({**client_manifest, "operatingPrompts": prompts}))
        rejected = inventory(client_root, tmp_path, "--profile", "desktop")
        assert rejected.returncode == 2 and "invalid" in rejected.stderr

    manifest.write_text(json.dumps(client_manifest))
    relative = MANIFEST.parent / client_manifest["resources"][-1]
    (tmp_path / relative).symlink_to(client_root / relative)
    rejected = inventory(client_root, tmp_path)
    assert rejected.returncode == 2 and "linked Pi client file" in rejected.stderr


@pytest.mark.parametrize("isolated", [False, True], ids=["managed", "isolated"])
def test_install_runs_manifest_patch_order_before_link_publication(tmp_path, isolated, client_root, client_manifest):
    home = tmp_path / "home"
    home.mkdir()
    install_root, bin_dir = home / ".local/share/qwen-r9700/pi", home / ".local/bin"
    options = []
    if isolated:
        install_root, bin_dir = tmp_path / "installed", tmp_path / "bin"
        options = ["--install-root", str(install_root), "--bin-dir", str(bin_dir)]

    scripts = tmp_path / "backend/scripts"
    fixture_client = tmp_path / "external client"
    client_scripts = fixture_client / "scripts"
    manifests = fixture_client / MANIFEST.parent
    scripts.mkdir(parents=True)
    client_scripts.mkdir(parents=True)
    manifests.mkdir(parents=True)
    for name in ("install-pi-coding-agent", "pi-client-source-root", "pi_client_source_root.py"):
        shutil.copy2(ROOT / "scripts" / name, scripts)
    for name in ("pi-build-manifest", "pi_client_manifest.py"):
        shutil.copy2(client_root / "scripts" / name, client_scripts)
    write_executable(scripts / "install-pi-client-profile", f"""#!{sys.executable}
import argparse
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--install-root", type=Path)
parser.add_argument("--staging", action="store_true")
parser.add_argument("--print-install-root", action="store_true")
args = parser.parse_args()
managed = Path.home() / ".local/share/qwen-r9700/pi"
root = args.install_root or managed
assert args.staging == (root != managed)
if args.print_install_root:
    print(root)
else:
    assert root == Path({str(install_root)!r})
    print(root / "desktop/releases/synthetic")
""")
    for name in (MANIFEST.name, "package.json", "package-lock.json", "provenance.json"):
        shutil.copy2(client_root / MANIFEST.parent / name, manifests)
    pin = {**client_manifest["sdk"], "patchers": ["footer", "project-history"]}
    entry_point = pin.get("entryPoint", "dist/cli.js")
    (manifests / MANIFEST.name).write_text(json.dumps({**client_manifest, "sdk": pin}))
    provenance = manifests / "provenance.json"
    provenance.write_text(json.dumps({**json.loads(provenance.read_text()), "npmGitHead": pin["commit"]}))
    for name in client_manifest["patchHelpers"]:
        (client_scripts / name).write_text("synthetic verifier dependency\n")

    for name in pin["patchers"]:
        write_executable(client_scripts / f"patch-pi-{name}", f"""#!{sys.executable}
from pathlib import Path
import sys
with (Path(sys.argv[2]) / 'patches.log').open('a') as log:
    log.write(sys.argv[1] + ' {name}\\n')
""")

    commands = tmp_path / "commands"
    commands.mkdir()
    write_executable(commands / "git", f"#!/bin/sh\nprintf '%s\\n' '{pin['commit']} refs/tags/{pin['tag']}'\n")
    sdk = tmp_path / "runtime-fixture" / "node_modules" / "@earendil-works"
    for name in pin.get("workspacePackages", ("pi-coding-agent", "pi-ai", "pi-tui", "pi-client", "pi-protocol", "pi-agent-core")):
        package = sdk / name
        (package / "dist").mkdir(parents=True)
        (package / "package.json").write_text(json.dumps({"name": f"@earendil-works/{name}", "version": pin["version"],
                                                          "bin": {"pi": entry_point} if name == "pi-coding-agent" else {}}))
    entry = sdk / "pi-coding-agent" / entry_point
    entry.parent.mkdir(exist_ok=True)
    write_executable(entry, f"#!/bin/sh\nprintf '%s\\n' '{pin['version']}'\n")
    write_executable(commands / "npm", f"""#!{sys.executable}
from pathlib import Path
import shutil
import sys
if sys.argv[1] == "view":
    print({{'version': {pin['version']!r}, 'gitHead': {pin['commit']!r}, 'dist.integrity': {pin['integrity']!r}}}[sys.argv[3]])
elif sys.argv[1] == "ci":
    assert "--ignore-scripts" in sys.argv
    shutil.copytree({str(sdk.parent)!r}, Path(sys.argv[3]) / "node_modules")
else:
    raise SystemExit(1)
""")
    result = subprocess.run([str(scripts / "install-pi-coding-agent"), *options],
                            env={**os.environ, "HOME": str(home), "PATH": f"{commands}:{os.environ['PATH']}",
                                 "COHERENCE_PI_CLIENT_ROOT": str(fixture_client)},
                            capture_output=True, text=True, timeout=15)
    assert result.returncode == 0, result.stderr
    runtime = install_root / pin["version"]
    link = bin_dir / "pi"
    package = runtime / "node_modules" / pin["package"]
    assert link.is_symlink() and link.resolve() == package / entry_point
    check_log = (runtime / "patches.log").read_text().splitlines()
    assert check_log == [f"{mode} {patch}" for mode in ("--apply", "--check", "--check") for patch in pin["patchers"]]
    receipt = json.loads((package / "coherence-build.json").read_bytes())
    assert receipt["patches_verified"]
    assert receipt["sdk_files"][0]["sha256"] == sha256(link.resolve().read_bytes()).hexdigest()


def test_desktop_profile_prints_roots_without_publishing(tmp_path):
    home = tmp_path / "home"
    home.mkdir()
    environment = {**os.environ, "HOME": str(home)}
    managed = home / ".local/share/qwen-r9700/pi"
    isolated = tmp_path / "staged profile"
    command = [str(PROFILE_INSTALLER), "--print-install-root"]
    assert subprocess.check_output(command, env=environment, text=True, timeout=15).splitlines() == [str(managed)]
    assert subprocess.check_output(
        [*command, "--staging", "--install-root", str(isolated)], env=environment, text=True, timeout=15,
    ).splitlines() == [str(isolated)]
    assert not (home / ".local").exists()
    assert not isolated.exists()


@pytest.mark.parametrize("preexisting_sibling", [False, True], ids=["fresh", "existing"])
def test_desktop_profile_rejects_the_managed_parent_before_writing(tmp_path, preexisting_sibling):
    home = tmp_path / "home"
    parent = home / ".local/share/qwen-r9700"
    managed = parent / "pi"
    managed_current = managed / "desktop/current"
    managed_current.parent.mkdir(parents=True)
    managed_current.symlink_to("releases/managed-before")
    sibling_current = parent / "desktop/current"
    if preexisting_sibling:
        sibling_current.parent.mkdir()
        sibling_current.symlink_to("releases/sibling-before")

    for options in ([], ["--refresh-prompt"], ["--staging"]):
        result = subprocess.run(
            [str(PROFILE_INSTALLER), "--install-root", str(parent), *options],
            env={**os.environ, "HOME": str(home)}, capture_output=True, text=True, timeout=15,
        )
        assert result.returncode == 2, result.stdout
        assert str(managed) in result.stderr
        assert not result.stdout
        assert list(managed_current.parent.iterdir()) == [managed_current]
        assert managed_current.readlink() == Path("releases/managed-before")
        if preexisting_sibling:
            assert list(sibling_current.parent.iterdir()) == [sibling_current]
            assert sibling_current.readlink() == Path("releases/sibling-before")
        else:
            assert not sibling_current.parent.exists()


@pytest.mark.parametrize(
    "root_suffix, staging",
    [("sandbox", False), (".local/share/qwen-r9700/pi/desktop", True)],
    ids=["implicit-staging", "overlapping-staging"],
)
def test_desktop_profile_requires_an_explicit_disjoint_staging_root(tmp_path, root_suffix, staging):
    home = tmp_path / "home"
    home.mkdir()
    root = home / root_suffix
    options = ["--staging"] if staging else []
    result = subprocess.run(
        [str(PROFILE_INSTALLER), "--install-root", str(root), *options],
        env={**os.environ, "HOME": str(home)}, capture_output=True, text=True, timeout=15,
    )
    assert result.returncode == 2, result.stdout
    assert not list(home.iterdir())


def test_desktop_profile_copies_shared_files_and_switches_a_stable_link(tmp_path, client_root, client_manifest):
    home = tmp_path / "home"
    dependency = home / "Dev/pi-windows-tools"
    dependency.parent.mkdir(parents=True)
    dependency.symlink_to(os.environ.get("PI_WINDOWS_SSH_TOOLS_ROOT", Path.home() / "Dev/pi-windows-tools"),
                          target_is_directory=True)
    stage = tmp_path / "staged profile"
    environment = {**os.environ, "HOME": str(home)}
    environment.pop("PI_WINDOWS_SSH_TOOLS_ROOT", None)
    command = [str(PROFILE_INSTALLER), "--staging", "--install-root", str(stage)]
    release = Path(subprocess.check_output(command, env=environment, text=True, timeout=15).strip())
    current = stage / "desktop/current"
    assert current.is_symlink() and current.resolve() == release
    assert (release / MANIFEST).read_bytes() == (client_root / MANIFEST).read_bytes()
    prompt = MANIFEST.parent / client_manifest["operatingPrompts"]["desktop"]
    assert (current / prompt).read_bytes() == (client_root / prompt).read_bytes()
    assert not (current / MANIFEST.parent / client_manifest["operatingPrompts"]["opsec"]).exists()
    for name in client_manifest["desktopExtensions"]:
        relative = MANIFEST.parent / name
        assert (current / relative).read_bytes() == (client_root / relative).read_bytes()
    relative = MANIFEST.parent / "models-qwen4-radiance.json"
    assert (current / relative).read_bytes() == (ROOT / relative).read_bytes()
    assert (current / "scripts/qwen-radiance-cache").resolve() == (ROOT / "src").resolve().parent / "scripts/qwen-radiance-cache"
    reported = inventory(client_root, client_root, "--profile", "desktop", "--sources")
    assert reported.returncode == 0, reported.stderr
    sources = json.loads(reported.stdout)
    for name in ("windows-ssh-transport.mjs", "windows-ssh-tools.LICENSE"):
        relative = MANIFEST.parent / name
        source = Path(sources[str(relative)])
        assert not source.is_relative_to(client_root)
        assert (current / relative).read_bytes() == source.read_bytes()
    current_inode = current.lstat().st_ino
    assert subprocess.check_output([*command, "--refresh-client"], env=environment, text=True,
                                   timeout=15).strip() == str(release)
    assert current.lstat().st_ino == current_inode
    assert not (home / ".local").exists()
    verify = [str(PROFILE_INSTALLER), "--verify-profile", str(release)]
    subprocess.run(verify, env=environment, check=True, timeout=15)
    (release / prompt).write_bytes(b"modified installed prompt")
    report = subprocess.run(verify, env=environment, capture_output=True, text=True, timeout=15)
    assert report.returncode == 2 and "differs from the receipt" in report.stderr
    report = subprocess.run(command, env=environment, capture_output=True, text=True, timeout=15)
    assert report.returncode == 2 and "differs from the receipt" in report.stderr
    report = subprocess.run([*command, "--refresh-client"], env=environment,
                            capture_output=True, text=True, timeout=15)
    assert report.returncode == 2 and "differs from the receipt" in report.stderr


@pytest.fixture
def installed_desktop_profile(tmp_path, client_root):
    backend = tmp_path / "coherence"
    lifecycle = MANIFEST.parent / "backend-lifecycle.json"
    profiles = json.loads((ROOT / lifecycle).read_bytes())["backends"]
    for name in (
        PROFILE_INSTALLER.relative_to(ROOT),
        "scripts/pi_client_source_root.py",
        "scripts/pi_model_backend.py",
        "scripts/qwen-radiance-cache",
        "src/qwen_r9700_lab/__init__.py",
        RADIANCE_BACKEND,
        "src/qwen_r9700_lab/radiance_error_report.py",
        lifecycle,
        MANIFEST.parent / "models-radiance-public-clean-snapshot.json",
        *(MANIFEST.parent / row["modelFile"] for row in profiles.values() if "modelFile" in row),
    ):
        destination = backend / name
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(ROOT / name, destination)

    home = tmp_path / "home"
    home.mkdir()
    stage = tmp_path / "installed"
    installer = backend / PROFILE_INSTALLER.relative_to(ROOT)
    command = [str(installer), "--staging", "--install-root", str(stage)]
    environment = {
        **os.environ, "HOME": str(home), "COHERENCE_PI_CLIENT_ROOT": str(client_root),
        "PI_WINDOWS_SSH_TOOLS_ROOT": os.environ.get("PI_WINDOWS_SSH_TOOLS_ROOT", str(Path.home() / "Dev/pi-windows-tools")),
    }
    environment["AIMGR_ROOT"] = str(backend)
    subprocess.check_output(command, env=environment, text=True, timeout=15)
    return command, environment, stage / "desktop/current"


def test_desktop_client_refresh_republishes_updated_host_helper(installed_desktop_profile):
    command, environment, current = installed_desktop_profile
    release = current.resolve(strict=True)
    receipt = release / "profile.json"
    original = receipt.read_bytes()
    source = (release / RADIANCE_BACKEND).readlink()
    with source.open("ab") as target:
        target.write(b"\n# Simulate a host helper update after client installation.\n")

    verify = [command[0], "--verify-profile"]
    for strict_command in ([*verify, str(release)], [*command, "--refresh-prompt"]):
        report = subprocess.run(strict_command, env=environment, capture_output=True, text=True, timeout=15)
        assert report.returncode == 2 and f"host helper differs from the receipt: {RADIANCE_BACKEND}" in report.stderr
    assert current.resolve() == release

    updated = Path(subprocess.check_output([*command, "--refresh-client"], env=environment, text=True,
                                          timeout=15).strip())
    assert updated != release and current.resolve() == updated
    assert receipt.read_bytes() == original
    assert (updated / RADIANCE_BACKEND).readlink() == source
    new_receipt = json.loads((updated / "profile.json").read_bytes())
    assert new_receipt["helper_sha256"][RADIANCE_BACKEND] == sha256(source.read_bytes()).hexdigest()
    assert new_receipt["files"] == json.loads(original)["files"]
    subprocess.run([*verify, str(updated)], env=environment, check=True, timeout=15)


def test_desktop_client_refresh_refuses_an_unmanaged_host_helper(tmp_path, installed_desktop_profile):
    command, environment, current = installed_desktop_profile
    release = current.resolve(strict=True)
    helper = release / RADIANCE_BACKEND
    unmanaged = tmp_path / "unmanaged-radiance-backend.py"
    shutil.copy2(helper, unmanaged)
    helper.unlink()
    helper.symlink_to(unmanaged)
    receipt = release / "profile.json"
    manifest = json.loads(receipt.read_bytes())
    manifest["host_helpers"][RADIANCE_BACKEND] = str(unmanaged)
    new_receipt = (json.dumps(manifest, sort_keys=True, indent=2) + "\n").encode()
    receipt.write_bytes(new_receipt)
    redirected = release.rename(release.with_name(sha256(new_receipt).hexdigest()))
    current.unlink()
    current.symlink_to(Path("releases") / redirected.name)

    report = subprocess.run([*command, "--refresh-client"], env=environment,
                            capture_output=True, text=True, timeout=15)
    assert report.returncode == 2 and "host helpers differ from the managed checkout" in report.stderr
    assert current.resolve() == redirected


def test_desktop_profile_requires_the_selected_windows_transport(tmp_path):
    install_root = tmp_path / "staging"
    environment = {**os.environ, "PI_WINDOWS_SSH_TOOLS_ROOT": str(tmp_path / "missing dependency")}
    result = subprocess.run([str(PROFILE_INSTALLER), "--staging", "--install-root", str(install_root)],
                            env=environment, capture_output=True, text=True, timeout=15)
    assert result.returncode == 2
    assert "Windows SSH tools checkout required" in result.stderr
    assert not (install_root / "desktop/current").exists()
