# Pi client

This is a source fork of Pi v1.8.0. Edit the CLI and interactive mode in
`packages/coding-agent/src/`, the model providers in `packages/ai/src/`,
and the terminal UI in `packages/tui/src/`.

This repository owns the shared Pi interface, local tools, task plans, tool-result archives, and client-side telemetry and compaction. Coherence supplies the managed model registry and backend lifecycle. The separate web, archive, and session-search repos supply their existing Pi extensions.

## Layout

| Path | Contents |
| --- | --- |
| `packages/` | Editable Pi workspaces and their upstream tests |
| `integrations/pi/client-manifest.json` | Pinned Pi SDK, extension order, operating prompts, and release inputs |
| `integrations/pi/` | Extensions for the footer and streaming UI, file and shell tools, plans, archive recovery, compaction, and model telemetry |
| `integrations/pi/search-wrappers/` | Source snapshots of the grep2rg and find2fd dependencies |
| `scripts/pi-build-from-source` | Builds a staged SDK from the editable workspaces |
| `scripts/pi-build-manifest` | Checks and records installed SDK build inputs and output |
| `scripts/pi-client-inventory` | Prints the files required for a desktop or Opsec release |
| `scripts/pi-session-history` | Finds and links Pi session files by project |
| `tools/sync_search_wrappers.py` | Refreshes the pinned search-wrapper sources from their owning repositories |
| `tests/` | Offline tests with disposable files, synthetic tool responses, and simulated backends |

## Develop and package

`pi --fork-version` reports the compiled fork label in the same format as the
other forks, `UPSTREAM-forkREBASES.HISTORY_REWRITES.COMMITS-BUILD`. The SDK and
`pi --version` retain the upstream package version. `FORK-BASE` marks the
upstream commit excluded from the first-parent count. `FORK-VERSION` and
`FORK-HISTORY.json` track the upstream version, ports, and history rewrites.
`python3 scripts/fork_version.py source` reads the current identity, and `rebase` or
`history` records a completed event. Each source build reserves a per-commit
build number. The installed manifest and process receipt carry that exact label.

Build and verify a disposable runtime after editing the TypeScript source.

```sh
stage=$(mktemp -d)
scripts/pi-build-from-source --stage "$stage"
scripts/pi-build-manifest --source --apply --runtime "$stage" --patch-root "$PWD"
QWEN_TEST_PI_ROOT="$stage/node_modules/@earendil-works" scripts/verify-pi-client
```

The build takes runtime dependencies and the generated provider catalog from
the pinned package lock. It compiles the Pi workspaces from this checkout. The
client manifest lists the extensions and provider helpers that accompany the SDK.

Coherence's `scripts/install-pi-coding-agent` builds and activates this
runtime for the normal launchers. The installer checks whether the current
workspaces and provider inputs match the installed build before reusing it.
Building and running the offline suite require no inference backend.

### External restart

The desktop command extension exposes a private `request.json.sock` next to
`QWEN_PI_RESTART_REQUEST` while running in a managed interactive session. It only
accepts a bounded, exact-process/session restart, never arbitrary terminal input.
The requester must match Pi's PID, start ticks, session and supervisor content
fingerprint. Busy or queued work is refused. An accepted request saves the draft
through the existing `/restart` handoff, replies, then shuts down gracefully so
the Radiance supervisor can relaunch its child without replacing the pane.
Application Launcher validates the peer credentials and supervisor files before
using this endpoint. Legacy processes without it continue to use full replacement.

```sh
scripts/pi-client-inventory --profile desktop
scripts/pi-client-inventory --profile opsec
```

The inventory returns Pi-owned relative filenames as JSON. Packagers use `--sources` to map release paths to actual source files, including external dependencies. The backend integration adds its production model registry, `backend-lifecycle.json`, and host helpers. The lifecycle file here is a reference fixture for standalone loading and tests.

The Windows command and copy tools use `~/Dev/pi-windows-tools`. Set `PI_WINDOWS_SSH_TOOLS_ROOT` to select a different absolute path when building or testing. Desktop and Opsec releases include the selected transport and its license. Pi owns the tool schemas, output capture, terminal rendering, and archive integration.

Coherence uses this checkout for its Pi builds and tests. On the workstation, it selects the source through its local `.pi-client-source` file or `COHERENCE_PI_CLIENT_ROOT`. Hosted verification uses the exact commit configured by Coherence. Session files and other user state live outside both source repos.

See the [Pi client guide](docs/PI.md) for session controls, timing receipts,
and local tools. The [filesystem search guide](docs/SEARCH_WRAPPERS.md) covers
search filters and bundled engines. See [Task plans](docs/PLAN_MODE.md) and
[Tool-result rehydration](docs/TOOL_REHYDRATION.md) for their contracts.

The inherited Pi workspaces retain the [MIT license](LICENSE). Original
Coherence client additions retain their [Apache 2.0 notice](LICENSE.client).
