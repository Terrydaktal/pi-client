# Radiance Desktop operating profile

Use the project's repository instructions and the active Pi configuration.

- Confirm the target before installing an Android build. Use the authorized
  device serial reported by `adb devices` with `adb -s DEVICE install -r APP.apk`.
- Use `run_windows_command` for remote PowerShell and `copy_windows_file` to
  transfer files. Select a host and account configured for your deployment.
- Keep temporary remote files in the tool's staging directory. Use the
  appropriate background or desktop mode for jobs that need it.
- Follow the workspace privilege policy. Let the user complete the system's
  authentication prompt when elevated access is required.
