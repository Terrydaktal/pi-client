"""No engine, manager, other extension checkout, active session or live SSH required."""

import hashlib
import json
import os
import shutil
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1]
SCRIPTS = ROOT / "scripts"


class StandaloneClient(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.home = Path(directory.name)
        self.env = {
            "HOME": directory.name, "XDG_RUNTIME_DIR": directory.name, "PATH": directory.name + ":" + os.environ["PATH"],
            "PYTHONDONTWRITEBYTECODE": "1", "PI_OFFLINE": "1",
            "AIMGR_ROOT": str(self.home / "absent"),
        }
        self.ssh = self.home / "ssh"
        self.ssh.write_text("#!/bin/sh\nexit 99\n")
        self.ssh.chmod(0o700)

    def command(self, *args):
        return subprocess.check_output(args, env=self.env, cwd=self.home, text=True, timeout=15).strip()

    def test_optional_windows_tools(self):
        install = [SCRIPTS / "install-pi-client-profile", "--staging", "--install-root", self.home / "stage"]
        bare = Path(self.command(*install))
        transport = Path("integrations/pi/windows-ssh-transport.mjs")
        licence = transport.with_name("windows-ssh-tools.LICENSE")
        for name in (transport, licence):
            self.assertFalse((bare / name).exists())
        inventory = ROOT.parents[1] / "scripts/pi-client-inventory"
        for profile in ("desktop", "portable"):
            files = json.loads(self.command(inventory, "--profile", profile, "--sources"))
            self.assertNotIn(str(transport), files)
            self.assertNotIn(str(licence), files)
        dry_run = self.command(SCRIPTS / "pi-remote-qwen-radiance", "--dry-run")
        self.assertNotIn("run_remote_windows_command", dry_run)
        self.assertNotIn("copy_windows_file", dry_run)
        probe = """
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
const root = pathToFileURL(process.argv[1] + '/');
const extension = await import(new URL("qwen-windows-ssh.mjs", root));
const title = await import(new URL("qwen-running-build-title.mjs", root));
const {extensionRoots, extensionDependencies} = title.extensionInputs(["--extension", process.argv[1] + "/qwen-windows-ssh.ts"]);
assert.equal(title.extensionInputs([]).extensionDependencies.length, 0);
assert.equal(extensionRoots.length, 2);
if (extension.windowsSshTransport) {
  assert.deepEqual(extensionDependencies, [process.argv[2]]);
  console.log(extension.windowsSshTransport.fixture);
} else {
  assert.equal(extensionDependencies.length, 0);
  extension.installWindowsSsh({registerTool() { assert.fail("unexpected tool"); }});
}
"""
        checkout = self.home / "Dev/pi-windows-tools"
        def loaded():
            return self.command("node", "--input-type=module", "-e", probe,
                                bare / "integrations/pi", checkout / "index.mjs")
        self.assertEqual(loaded(), "")
        checkout.mkdir(parents=True)
        for revision in ("first", "second"):
            (checkout / "index.mjs").write_text(f"export const fixture = '{revision}';")
            self.assertEqual(loaded(), revision)
        self.assertEqual(Path(self.command(*install, "--refresh-client")), bare)
        dry_run = self.command(SCRIPTS / "pi-remote-qwen-radiance", "--dry-run")
        self.assertIn("run_remote_windows_command", dry_run)
        self.assertIn("copy_windows_file", dry_run)
        checkout.rename(self.home / "removed")
        self.assertEqual(loaded(), "")
        self.command(install[0], "--verify-profile", bare)

    def test_standalone(self):
        profiles = json.loads(self.command(sys.executable, SCRIPTS / "pi_model_backend.py", "profiles"))
        self.assertIn("qwen4", profiles["backends"])
        self.assertIn("runtime ABI:", self.command(SCRIPTS / "pi-remote-qwen-radiance", "--dry-run"))
        install = [SCRIPTS / "install-pi-client-profile", "--staging", "--install-root", self.home / "stage"]
        profile = Path(self.command(*install))
        self.command(install[0], "--verify-profile", profile)
        self.assertEqual(str(profile), self.command(*install, "--refresh-client"))
        receipt = json.loads((profile / "profile.json").read_bytes())
        self.assertEqual(receipt["host_helpers"], {})
        self.assertFalse(any(path.is_symlink() for path in profile.rglob("*")))
        for name in ("cache", "aimgr_client.py", "aimgr-v1.json", "error_report.py", "backend.py", "worker_http.py"):
            self.assertIn("client/" + name, receipt["files"])

        self.ssh.write_text("""#!/usr/bin/env python3
import json, sys
assert sys.argv[-2:] == ['~/.local/bin/aimgr', 'request']
message = json.load(sys.stdin)
assert message['schema'] == 'urn:aimgr:control:v1'
assert message['action'] == 'legacy' and message['operation'] == 'status'
assert len(message['contract']) == len(message['profiles']) == 64
print(json.dumps(dict(schema='urn:coherence:backend-control:v1', state='idle')))
""")
        status = json.loads(self.command(sys.executable, profile / "client/backend.py", "status"))
        self.assertEqual(status["state"], "idle")

    def test_refresh_replaces_legacy_links_even_after_checkout_removal(self):
        install = [SCRIPTS / "install-pi-client-profile", "--staging", "--install-root", self.home / "stage"]
        profile = Path(self.command(*install))
        receipt = json.loads((profile / "profile.json").read_bytes())
        for path in (profile / "client").iterdir():
            del receipt["files"][str(path.relative_to(profile))]
            path.unlink()
        for name in ("scripts/qwen-radiance-cache", "src/qwen_r9700_lab/radiance_backend.py",
                     "src/qwen_r9700_lab/radiance_error_report.py"):
            missing = self.home / "deleted-checkout" / name
            receipt["host_helpers"][name] = str(missing)
            receipt["helper_sha256"][name] = "0" * 64
            (profile / name).parent.mkdir(parents=True, exist_ok=True)
            (profile / name).symlink_to(missing)
        raw = json.dumps(receipt, sort_keys=True).encode()
        (profile / "profile.json").write_bytes(raw)
        old = profile.rename(profile.with_name(hashlib.sha256(raw).hexdigest()))
        current = old.parents[1] / "current"
        current.unlink()
        current.symlink_to(Path("releases") / old.name)
        refreshed = self.command(*install, "--refresh-client")
        self.assertEqual(refreshed, str(profile))
        self.command(install[0], "--verify-profile", refreshed)
        self.assertTrue((old / "scripts/qwen-radiance-cache").is_symlink())

    def test_cache_sends_identity_as_data_and_checks_remote_pin(self):
        folder = self.home / "client"
        shutil.copytree(ROOT / "client", folder)
        module = self.home / "fixture.py"
        module.write_text("import json,sys\nprint(json.dumps(sys.argv[1:]))\n")
        manifest = folder / "aimgr-v1.json"
        data = json.loads(manifest.read_bytes())
        data["qwen38"]["cache_module"] = str(module)
        data["qwen38"]["files"][str(module)] = hashlib.sha256(module.read_bytes()).hexdigest()
        manifest.write_text(json.dumps(data))
        identity = json.dumps({"id": "a 'quoted' ID with $ and spaces"})
        argv = [folder / "cache", "--host", "local", "--abi", data["qwen38"]["data_abi"],
                "flush", "--identity-json", identity]
        self.assertEqual(json.loads(self.command(*argv))[-1], identity)
        module.write_text("raise AssertionError('unverified file executed')")
        rejection = subprocess.run(argv, capture_output=True, text=True, env=self.env, timeout=5)
        self.assertNotEqual(rejection.returncode, 0)
        self.assertIn("unexpected snapshot client release", rejection.stderr)


if __name__ == "__main__":
    unittest.main()
