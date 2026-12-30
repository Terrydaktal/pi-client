# Desktop Pi launcher for aimgr

This directory installs the patched Pi SDK and desktop profile, restores
workspace sessions and supervises the connection to aimgr. The historical
Radiance script names also serve managed models such as Muse Glimmer.
See the [session guide](docs/PI.md) and [model controls](../../docs/PI.md#select-a-model-and-load-it).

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

On a desktop with a separate staged runtime selected in `client.json`, the public
`pi` command links to `scripts/pi-remote-qwen-radiance`. The private runtime keeps
its own `bin/pi` SDK entry point. Give the installer its own `--bin-dir` when
updating that runtime. The short command expands to
`pi-remote-qwen-radiance --no-install --thinking xhigh --session last`.
The long name keeps its explicit launch options. A managed chat needs the configured AI host, its SSH tunnel and a compatible aimgr release. Other Pi providers use their own model settings.

The launcher reads [six optional tool checkouts](../../README.md#optional-desktop-tools)
directly from `~/Dev` or `PI_TOOLS_ROOT`. To override just the Windows transport,
set `PI_WINDOWS_SSH_TOOLS_ROOT` to the absolute path of the `pi-windows-tools`
checkout. An explicit extension path must exist. Run `/restart` after a change
and check `/tools` to confirm what loaded.

## Client interface

- [Chat routes](../../integrations/pi/qwen-api.mjs) select aimgr v1 on the shared tunnel and on dedicated forwards to aimgr. The standard completion stream carries tool requests and responses.
- `/model` updates the chat selection locally. `/load` asks for the selected worker and checks the result. Desktop controls use the [aimgr client](client/aimgr_client.py), [worker HTTP client](client/worker_http.py) and [chat loader](../../integrations/pi/aimgr-models.mjs). A busy worker can refuse a handover.
- Generic desktop workers use `POST /v1/manager/workers/<worker>/load`. A chat-only profile uses `POST /v1/chat/select` on its restricted relay. This profile has no general start or stop access.
- SSH authenticates the tunnel. The HTTP endpoints accept commands from any process that can reach either loopback listener. Keep both ends bound to `127.0.0.1`.
- Older installations and dedicated connections keep the existing SSH command path. Qwen4 `/backend stop` requires the shared tunnel and a manager with worker controls. A failed HTTP request is never repeated over SSH. Check `/backend status` after an interrupted switch.
- [Telemetry](scripts/pi_aimgr_telemetry.py) consumes `urn:aimgr:telemetry:v1` events through an authenticated shared tunnel. The two footer consumers share one monitor lock.
- The Qwen3.8 cache helper checks the digest of the installed remote cache module before invoking it. Startup warmup uses the deployed host controller. The error probe runs over SSH. These compatibility operations still need SSH access to the model host.

The installer copies the six files in `client/` into a content-addressed desktop profile. A client refresh replaces old helper links while preserving prior profiles for pinned restarts. Sessions and user configuration stay outside the checkout.

## Release development

The [client manifest](../../integrations/pi/client-manifest.json) pins the SDK
and shared extension order. The [lifecycle profile](../../integrations/pi/backend-lifecycle.json)
and [managed chat catalogue](../../integrations/pi/managed-chats.json) describe
the bundled workers. The installer uses `~/.config/aimgr/managed-chats.json`
when present. Check this override when a locally installed model differs from
the bundled list.

The [release check](../../scripts/verify-chat-compatibility.mjs) exercises
the staged extensions with the installed SDK on desktop and simulated relay
connections. A failed required case stops promotion. SDK-free exports defer
the check until the SDK is installed. Use the [build instructions](../../README.md#develop-and-package)
to run the checks separately. Live model performance and engine counters
require independent verification on the target hardware.
