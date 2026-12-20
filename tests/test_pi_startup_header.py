"""Verify the version a user sees on a fresh terminal, using the packaged CLI."""

import fcntl
import json
import os
from pathlib import Path
import pty
import select
import struct
import subprocess
import tempfile
import termios
import time
import unittest


class StartupHeader(unittest.TestCase):
    @unittest.skipUnless(os.environ.get("QWEN_TEST_PI_ROOT"), "requires installed Pi")
    def test_header_shows_the_installed_fork_version(self):
        package = Path(os.environ["QWEN_TEST_PI_ROOT"]) / "pi-coding-agent"
        receipt = json.loads((package / "coherence-build.json").read_bytes())
        version = receipt.get("fork_version") or receipt["version"]
        expected = f"v{version}".encode()
        with tempfile.TemporaryDirectory() as home:
            master, slave = pty.openpty()
            self.addCleanup(os.close, master)
            self.addCleanup(os.close, slave)
            fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 42, 115, 0, 0))
            env = {
                "HOME": home, "PI_CODING_AGENT_DIR": str(Path(home) / "agent"),
                "PI_OFFLINE": "1", "PATH": os.environ["PATH"], "TERM": "xterm-256color",
            }
            command = ["node", package / "dist/bundle/cli.js", "--no-session", "--no-extensions", "--no-skills"]
            with subprocess.Popen(command, cwd=home, env=env, stdin=slave, stdout=slave, stderr=slave) as pi:
                try:
                    output = bytearray()
                    deadline = time.monotonic() + 6
                    while expected not in output and time.monotonic() < deadline and pi.poll() is None:
                        if select.select([master], [], [], 0.2)[0]:
                            output.extend(os.read(master, 65536))
                        if b"Pi can explain" in output:
                            break
                    self.assertIn(expected, bytes(output))
                finally:
                    pi.kill()
