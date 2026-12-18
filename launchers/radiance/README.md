# Pi on Radiance

This directory owns the desktop launcher and profile installation. The launcher uses Pi's existing client manifest, extensions and lifecycle profile in this repository.

```text
scripts/             Launch, restart, session selection and connection supervision
integrations/pi/     Model and provider configuration
llm/shared/          Pi scheduling policy
tools/               Profile rendering, configuration checks and promotion checks
tests/               Launcher, transport and client regression tests
docs/                Pi operating and integration notes
```

## Setup

Keep `aimgr`, `qwen3.8-r9700` and `qwen4-r9700` side by side. Put Pi beside them or in `~/repos/pi-client`. Set `COHERENCE_PI_CLIENT_ROOT` for another client location. Run `python3 tools/link_workspace.py` from aimgr. It connects Pi to the model configurations, cache probe and telemetry helpers. Run the same command with `--check` to verify these paths.

Run `python3 tools/pi_fleet_profile.py check` from this directory. The checker compares the native model settings and generated configuration with the committed Pi policy. Run `scripts/pi-remote-qwen-radiance` from the project where you want to open Pi. It selects the saved session and starts the installed client. aimgr controls the GPU and worker lifecycle.

The installer checks source ownership and existing profile receipts. The archived launch paths continue to work in a workspace created with `--legacy`.
