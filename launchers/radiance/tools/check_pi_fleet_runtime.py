"""Verify a running Pi native fleet's residency settings and answer scheduling."""

import argparse
import http.client
import json
import signal
import sys
from contextlib import closing
from urllib.parse import urlencode, urlsplit

from pi_fleet_profile import POLICY, ROOT, fleet_entry, json_mapping

MAX_BYTES = 64 * 1024
SCHEDULING_SCHEMA = "urn:qwen-r9700:chat-scheduling:v1"


def get_json(connection, path):
    connection.request("GET", path)
    response = connection.getresponse()
    if response.status != 200:
        raise ValueError(f"GET {path} returned HTTP {response.status}")
    payload = response.read(MAX_BYTES + 1)
    if len(payload) > MAX_BYTES:
        raise ValueError(f"GET {path} exceeded {MAX_BYTES} bytes")
    data = json.loads(payload)
    if not isinstance(data, dict):
        raise TypeError(f"GET {path} returned an invalid JSON object")
    return data


def verify(profile, base_url, policy):
    origin = urlsplit(base_url)
    if (
        origin.scheme not in ("http", "https")
        or not origin.hostname
        or origin.username is not None
        or origin.path not in ("", "/")
        or origin.query
        or origin.fragment
    ):
        raise ValueError("--base-url must be an HTTP or HTTPS origin")
    connect = (
        http.client.HTTPSConnection
        if origin.scheme == "https"
        else http.client.HTTPConnection
    )
    model = profile["model"]
    with closing(connect(origin.hostname, origin.port, timeout=3)) as connection:
        rows = get_json(connection, "/admin/fleet").get("models")
        if not isinstance(rows, list):
            raise TypeError("/admin/fleet has no models list")
        selected = [
            row for row in rows if isinstance(row, dict) and row.get("id") == model
        ]
        if len(selected) != 1:
            raise ValueError(f"/admin/fleet must contain one entry for {model}")
        row = selected[0]
        # Radiance omits the TTL when expiry is disabled, including while cold.
        ttl = row.get("ttl_seconds", 0)
        if type(ttl) not in (int, float) or ttl != int(policy["ttl"].removesuffix("s")):
            raise ValueError(
                f"{model} does not report the required idle TTL of {policy['ttl']}"
            )
        park = row.get("park")
        if (
            policy["park"] != "unload"
            or not isinstance(park, dict)
            or park.get("ram") != "never"
        ):
            raise ValueError(
                f"{model} does not report the required park mode {policy['park']}"
            )
        slots = row.get("max_num_seqs")
        if type(slots) is not int or slots != policy["max-num-seqs"]:
            raise ValueError(
                f"{model} does not report max_num_seqs={policy['max-num-seqs']}"
            )
        if policy["coherence-chat-scheduling"] is not True:
            raise ValueError("the fleet policy must enable coherence-chat-scheduling")
        feature = get_json(
            connection, "/v1/chat/scheduling?" + urlencode({"model": model})
        )
        if (
            feature.get("schema") != SCHEDULING_SCHEMA
            or type(feature.get("max_priority")) is not int
            or feature["max_priority"] not in (1, 2)
            or type(feature.get("tool_grace_seconds")) is not int
            or feature["tool_grace_seconds"] != 2
        ):
            raise ValueError(
                f"{model} does not advertise a maximum priority of 1 or 2 with a two-second tool grace"
            )


def deadline_expired(_signum, _frame):
    raise TimeoutError("fleet verification exceeded its deadline")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "backend", help="native backend ID from the Pi lifecycle registry"
    )
    parser.add_argument(
        "--base-url", help="fleet origin (defaults to the registered local port)"
    )
    args = parser.parse_args()
    try:
        profile = fleet_entry(ROOT, args.backend)
        policy = json_mapping(ROOT / POLICY)
        base_url = args.base_url or f"http://127.0.0.1:{profile['localPort']}"
        # Bound the entire pair of requests, including DNS and a slowly trickling reply.
        signal.signal(signal.SIGALRM, deadline_expired)
        signal.alarm(8)
        try:
            verify(profile, base_url, policy)
        finally:
            signal.alarm(0)
    except (
        OSError,
        ValueError,
        KeyError,
        TypeError,
        http.client.HTTPException,
    ) as error:
        print(f"Fleet verification failed: {error}", file=sys.stderr)
        return 1
    print(f"Verified native fleet policy for {args.backend} ({profile['model']})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
