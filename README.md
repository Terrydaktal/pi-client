# Pi client

This repository owns the shared Pi interface, local tools, task plans, tool-result archives, and client-side telemetry and compaction. Coherence supplies the managed model registry and backend lifecycle. The separate web, archive, and session-search repos supply their existing Pi extensions.

## Layout

| Path | Contents |
| --- | --- |
| `integrations/pi/client-manifest.json` | Pinned Pi SDK, extension order, operating prompts, and release inputs |
| `integrations/pi/` | Extensions for the footer and streaming UI, file and shell tools, plans, archive recovery, compaction, and model telemetry |
| `integrations/pi/search-wrappers/` | Source snapshots of the grep2rg and find2fd dependencies |
| `scripts/patch-pi-*` | Version-specific patches applied to the pinned SDK |
| `scripts/pi-build-manifest` | Verifies the SDK patches and records the installed build |
| `scripts/pi-client-inventory` | Prints the files required for a desktop or Opsec release |
| `scripts/pi-session-history` | Finds and links Pi session files by project |
| `tools/sync_search_wrappers.py` | Refreshes the pinned search-wrapper sources from their owning repositories |
| `tests/` | Offline tests with disposable files, synthetic tool responses, and simulated backends |

## Develop and package

Run `scripts/verify-pi-client` from the checkout. The SDK-backed tests use the installed patched Pi 0.84.2 SDK. Set `QWEN_TEST_PI_ROOT` to the runtime's `node_modules/@earendil-works` directory to test a different installation.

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
