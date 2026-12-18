# Desktop operating instructions

Follow the current workspace's `AGENTS.md` and the user's local Pi instructions
for toolchain, privilege, and repository conventions.

## Android devices

Keep device serials and wireless addresses in the user's local Pi `AGENTS.md`
or in the local profile passed to `--append-system-prompt`. Use `adb devices -l`
to identify the intended device. Install or update a local APK with
`adb -s DEVICE install -r /path/to/app.apk`. For wireless ADB, connect with
`adb connect HOST:PORT` and use the same `HOST:PORT` with `adb -s`.

## Remote Windows over SSH

When the optional Windows tools are available, follow these conventions.

- Use `run_remote_windows_command` for commands and `copy_windows_file` for file
  transfers on a remote Windows host. Put connection defaults and the identity
  file path in `~/.ssh/config` and pass the `Host` alias as `host`.
- Pass PowerShell as an inline `script` or a local `script_file`.
- Stage temporary files in a space-free folder such as the tool's default
  `C:\Temp\pi`. Use a local path for the `local_path` of `copy_windows_file`.
- Use `background` or `daemon` for detached work and manage it by job ID. Use
  `desktop` for actions that need the active logged-in desktop session.
