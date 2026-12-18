# Pi on Radiance

This directory owns the desktop launcher and profile installation. The launcher uses Pi's existing client manifest, extensions and lifecycle profile in this repository.

```text
client/              Versioned aimgr control requests, release pins and diagnostics
scripts/             Launch, restart, session selection and connection supervision
integrations/pi/     Model and provider configuration
llm/shared/          Pi scheduling policy
tools/               Profile rendering, configuration checks and promotion checks
tests/               Launcher, transport and client regression tests
docs/                Pi operating and integration notes
```

## Setup

From this directory, run the following commands on a Linux desktop with Python 3, Node.js, npm, jq and OpenSSH. The SDK build installs its npm dependencies. The dry run and profile build require neither an SSH session nor a sibling checkout.

```sh
scripts/pi-remote-qwen-radiance --dry-run
scripts/install-pi-coding-agent
python3 tests/test_standalone_client.py
```

To stage a private build, pass `--install-root /absolute/stage/install --bin-dir /absolute/stage/bin` to the installer. Set `QWEN_PI_STAGED_ROOT=/absolute/stage` when launching it.

Run `scripts/pi-remote-qwen-radiance` from the project to open Pi. A managed chat needs the configured AI host, its SSH tunnel and a compatible aimgr release. Other Pi providers use their own model settings.

The launcher reads [six optional tool checkouts](../../README.md#optional-desktop-tools)
directly from `~/Dev` or `PI_TOOLS_ROOT`. To override just the Windows transport,
set `PI_WINDOWS_SSH_TOOLS_ROOT` to the absolute path of the `pi-windows-tools`
checkout. An explicit extension path must exist. Run `/restart` after a change
and check `/tools` to confirm what loaded.

## Client interface

- [Chat routes](../../integrations/pi/qwen-api.mjs) select aimgr v1 on the shared tunnel and on dedicated forwards to aimgr. The standard completion stream carries tool requests and responses.
- [Control requests](client/aimgr_client.py) carry the `urn:aimgr:control:v1` schema. The [standalone HTTP client](client/worker_http.py) checks the manager’s health endpoint for worker controls and uses the shared SSH tunnel for `/model` and `/backend` operations under `/v1/manager/workers`. The manager verifies release pins before switching or unloading. A busy worker can refuse a stop.
- SSH authenticates the tunnel. The HTTP endpoints accept commands from any process that can reach either loopback listener. Keep both ends bound to `127.0.0.1`.
- Older installations and dedicated connections keep the existing SSH command path. Qwen4 `/backend stop` requires the shared tunnel and a manager with worker controls. A failed HTTP request is never repeated over SSH. Check `/backend status` after an interrupted switch.
- [Telemetry](scripts/pi_aimgr_telemetry.py) consumes `urn:aimgr:telemetry:v1` events through an authenticated shared tunnel. The two footer consumers share one monitor lock.
- The Qwen3.8 cache helper checks the digest of the installed remote cache module before invoking it. Startup warmup uses the deployed host controller. The error probe runs over SSH. These compatibility operations still need SSH access to the model host.

The installer copies the six files in `client/` into a content-addressed desktop profile. A client refresh replaces old helper links while preserving prior profiles for pinned restarts. Sessions and user configuration stay outside the checkout.

## Release development

The release maintainer runs `python3 registry.py --sync-client` in aimgr after qualifying new engine pins. This updates the lifecycle profile, the exported `client/aimgr-v1.json` and the matching launcher checksums. Commit the matching files together when publishing a client release.

For engine development, optional workspace links created by aimgr's `tools/link_workspace.py` support direct worker probes, source preflight and `python3 tools/pi_fleet_profile.py check`. The latter compares engine configuration with Pi's fleet policy. Historical integration tests also use the archive created by `--legacy`.
