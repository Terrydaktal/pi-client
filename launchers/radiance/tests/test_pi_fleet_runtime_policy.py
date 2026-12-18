import json
import subprocess
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from threading import Thread

import pytest

ROOT = Path(__file__).resolve().parents[1]
TOOL = ROOT / "tools/check_pi_fleet_runtime.py"
MODEL = "qwen4-35b-a3b-uncensored"
FLEET = "/admin/fleet"
SCHEDULING = f"/v1/chat/scheduling?model={MODEL}"


@pytest.fixture
def endpoint(tmp_path):
    row = {"id": MODEL, "state": "cold", "park": {"ram": "never"}, "max_num_seqs": 1}
    feature = {"schema": "urn:qwen-r9700:chat-scheduling:v1", "max_priority": 1, "tool_grace_seconds": 2}
    responses = {FLEET: (200, {"models": [row]}), SCHEDULING: (200, feature)}
    seen = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            seen.append((self.command, self.path))
            code, data = responses[self.path]
            body = data if isinstance(data, bytes) else json.dumps(data).encode()
            self.send_response(code)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass

    with HTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01})
        thread.start()

        def run(backend="qwen4"):
            return subprocess.run(
                [sys.executable, str(TOOL), backend, "--base-url", f"http://127.0.0.1:{server.server_port}"],
                cwd=tmp_path, capture_output=True, text=True, timeout=12, check=False,
            )

        try:
            yield run, responses, seen
        finally:
            server.shutdown()
            thread.join()


@pytest.mark.parametrize("max_priority", [1, 2])
def test_cold_model_verified_with_only_fleet_and_capability_reads(endpoint, max_priority):
    run, responses, seen = endpoint
    responses[SCHEDULING][1]["max_priority"] = max_priority
    result = run()
    assert result.returncode == 0, result.stderr
    assert MODEL in result.stdout
    assert seen == [("GET", FLEET), ("GET", SCHEDULING)]


def test_missing_priority_route_is_reported_without_any_fallback_request(endpoint):
    run, responses, seen = endpoint
    responses[SCHEDULING] = (404, {})
    result = run()
    assert result.returncode == 1
    assert "HTTP 404" in result.stderr and SCHEDULING in result.stderr
    assert seen == [("GET", FLEET), ("GET", SCHEDULING)]


@pytest.mark.parametrize(("field", "value", "error"), [
    ("id", "other-model", "one entry"),
    ("ttl_seconds", 60, "idle TTL"),
    ("park", {"ram": "allowed"}, "park mode"),
    ("max_num_seqs", 2, "max_num_seqs"),
    ("max_num_seqs", True, "max_num_seqs"),
])
def test_reported_model_and_effective_fleet_settings_must_match(endpoint, field, value, error):
    run, responses, seen = endpoint
    responses[FLEET][1]["models"][0][field] = value
    result = run()
    assert result.returncode == 1 and error in result.stderr
    assert seen == [("GET", FLEET)]


@pytest.mark.parametrize(("field", "value"), [
    ("schema", "unknown"), ("max_priority", True), ("max_priority", 3), ("tool_grace_seconds", 0),
])
def test_scheduling_response_must_match_pi_discovery(endpoint, field, value):
    run, responses, _ = endpoint
    responses[SCHEDULING][1][field] = value
    result = run()
    assert result.returncode == 1 and "maximum priority of 1 or 2" in result.stderr


def test_oversized_fleet_response_is_rejected(endpoint):
    run, responses, seen = endpoint
    responses[FLEET] = (200, b" " * 65_537)
    result = run()
    assert result.returncode == 1 and "exceeded" in result.stderr
    assert seen == [("GET", FLEET)]


@pytest.mark.parametrize("backend", ["qwen38", "unregistered"])
def test_only_registered_managed_native_backends_are_probed(endpoint, backend):
    run, _, seen = endpoint
    result = run(backend)
    assert result.returncode == 1 and "registered native Pi fleet" in result.stderr
    assert seen == []
