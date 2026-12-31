# Pi client guide

## Session controls

On the configured desktop, run `pi` in the project directory to reattach
or resume its latest chat. See the [desktop launcher guide](../launchers/radiance/docs/PI.md#start-or-resume-a-workspace)
for defaults, session selection and the standalone command.

Type `/` to see available commands. Pi rejects an unknown slash command
locally. To start a message with an absolute path, put some text before it,
for example `Read /tmp/report.txt`.

Use `/restart` while idle to reopen the exact chat with the current installed
build and its selected model. The launcher rereads the operating prompt and
extension selection. Use `/restart <draft>` to carry extra text into the editor.
`/reload` refreshes resources inside the running process. It cannot replace
the SDK. Reattaching a terminal also keeps the existing process.

In a compatible shared tmux pane, submitting `/quit` or `/exit` detaches just
that viewer, even during an active turn. Other viewers and the running Pi
session stay connected. Without a registered viewer, the normal commands
close Pi and cancel active work. Neither action unloads the GPU worker.

With the registered tmux viewer shortcut, Ctrl+Shift+C interrupts an active
turn first. While idle it clears the current draft. With an empty editor it
detaches the requesting viewer. Terminal key mappings outside tmux can differ.

Use `/history` to browse the saved transcript of the active branch, including
turns before a compaction checkpoint. Use the arrow keys to scroll, Page Up and
Page Down to move between pages, Home and End to jump, Ctrl+O to expand tool
output, and Escape to return to the editor. In regular terminal mode, set
`PI_TRANSCRIPT_HISTORY_LIMITED=1` before launching to open large chats at the
recent transcript. Pi shows **Earlier transcript** when this view omits rows.

## Select a model and load it

| Action | Effect on this chat | Effect on the GPU |
| --- | --- | --- |
| Open Pi or use `/new` | Prefer the resident model or select the configured default unless pinned | Attach only, even if the GPU is free |
| Open a saved chat | Restore the branch's model when available | Attach only |
| `/model` | Save a different selection | No change |
| `/backend` or `/backend status` | Inspect the connection, CPU and GPU deployments, and independent GPU processes | Read only |
| `/load` while idle | Request the selected model and check readiness | Can hand the shared GPU over from another worker |
| Send a message | Check the selected worker before generation | No automatic handover |

The footer shows the chat's selected model, thinking level, optional execution
mode and at most one backend message, in that order. A saved plan stays silent.
`Read-only` and `Plan recovery required` indicate restrictions on execution.

| Selected model colour | Meaning | Example after the thinking level |
| --- | --- | --- |
| Normal | Ready on the GPU | Empty when idle, or `GPU busy · 2 queued` for another chat |
| Yellow | Loading, unloading, draining, or readiness unconfirmed | `Warming up`, `Worker unreachable`, `Status unknown` |
| Red | Unloaded, parked, failed or a different model is serving | `Unloaded`, `Load failed`, `Loaded: muse-glimmer-1.5-30b-abliterated` |

The colour applies only to the model name, including when it wraps. Other
GPU deployments can coexist with a ready model. The spinner reports this
chat's own progress. Use `/backend` for placement and `/backend details`
for diagnostics. A brief missed reading gets a second check before the
footer changes. Sending always checks fresh data. Chat-only connections
can only report the information available through the relay.

For example, if a saved chat selects Qwen4 while Muse Glimmer occupies the
GPU, opening it keeps both choices intact and shows Qwen4 in red. On submission Pi reports the
selected model, required engine and any confirmed loaded engine and model.
The blocked draft stays available. Run `/load`, wait for confirmation and
send it again. Loading never submits the draft. If the status is unknown,
check the connection with `/backend status` before retrying.

**Backend** identifies aimgr and its reachability. **Engine** identifies the
inference software and version or build. **Deployment** identifies the
packaged worker and revision when known. **Model** shows the selected weights
and their state. The owner of the GPU can be a different worker. Details such
as uptime, request counts and worker KV capacity depend on the available feed.

On a full aimgr connection, `/backend` and `/backend details` show the shared
request queue once under **Backend**. **GPU** and **CPU** each show the
number of loaded and loading models, followed by their deployments.
CPU utilisation and RAM describe the machine running aimgr. Worker RAM
is the resident size of the service's main process. Shared pages may count
towards several workers. Older managers can omit these measurements.
The manager process figures in `/backend details` cover only aimgr itself.

Both reports list unmanaged
GPU processes separately with their PID and allocated VRAM. They show the
engine and model family when recognised. A family name alone does not identify
the exact weights. The scheduler counts only managed workers. Chat-only
connections cannot report processes running elsewhere on the GPU.

Desktop Radiance profiles also support `/backend start` and `/backend stop`
where lifecycle control is available. Generic aimgr chat profiles and the
restricted Opsec relay use `/backend` for inspection and `/load` for selection
on the GPU. There is no general `/unload` command in Pi.

Use `/priority` to inspect the saved setting. Level 0 uses normal scheduling.
Level 1 requests precedence at the next admission opportunity. Level 2 can
interrupt a lower-priority response only if the scheduler reports support.
Priority does not load a model or change the GPU owner.

## Read the cache and generation display

The footer shows **VRAM**, **RAM**, **Disk** and **Cold** in tokens. Disk
coverage can overlap memory. Cold is the portion that needs fresh prefill
for the measured prompt. A last measured value describes the previous
request, while a preview checks the current context. Changing the model,
prompt, tool definitions or context can invalidate a previous match.
Glimmer keeps active KV in GPU memory and has no durable snapshot store.
The GiB figures describe the whole GPU.

During prefill, progress shows processed and cached tokens when reported.
During generation, the rate is in tokens per second. Speculative workers can
also report the last verification round in milliseconds and the fraction of
draft tokens accepted over three seconds. Missing measurements remain unknown.

## Choose what stays in context

Run `/context` while the chat is idle to exclude or restore individual messages,
whole turns, ranges of messages, or earlier reasoning. Pi saves the selection on
the active branch and keeps the original messages in the transcript. Use
`/context status` to inspect active exclusions and `/context undo` to revert the
latest context selection change.

The **Block** column distinguishes **Reasoning**, **Answer**, **Tool call** and
**Tool output**. Both sides of a tool exchange show the tool name. Move with
`↑` and `↓` to preview one block at a time. Rows with the same message number
share a selection. `Space` selects a message, `e` excludes it and `s` restores it.
Tool calls and their outputs stay together. Use `h` or `H` to exclude or restore
only the reasoning in selected messages. Press `?` for all shortcuts.

Press `a` to select every message in the active context, including those off
screen. Press `a` again or `c` to clear the selection. To exclude all current
reasoning from any row, press `a`, then `h` and Enter. Future reasoning stays in
context. Use `/context status` to check exclusions.

Press `b` to replace the selection with every block of the highlighted type
in the active context, including rows off screen. For example, highlight
**Reasoning**, press `b`, then `e` and Enter to exclude all current reasoning
while keeping answers and tool calls. Use `s` to restore reasoning. Other
types follow the whole-message and tool-pair rules above. Repeat `b` on the
same type or press `c` to clear the selection.

Existing block exclusions from older versions remain in effect independently
of picker selections. A checkpoint written before an exclusion may still
contain information from that block.

### Compaction and recovery

Use `/compact` to summarize older context. The original messages remain in the
saved transcript, and the checkpoint and recent messages become the active
context. Use `/history` to read the earlier transcript. A saved checkpoint is
available when the chat reopens.

The default structured checkpoint carries forward bounded, source-linked
requirements, corrections and observed tool results. Pi rebuilds the current
branch's task plan and retains recent messages. A local recovery checkpoint
can preserve continuity if the summary is unusable.

The request path depends on engine capabilities. Pi can append the checkpoint
instruction to the selected conversation, preserve the system prompt and tool
definitions and disable tool calls. Qwen4 previews the prefix match. Glimmer
reports it as prefill starts. If less than half the prompt is reusable or fewer
than 2,048 output tokens remain, Pi can summarise the older turns separately.
A second request can therefore be a fallback within the same compaction.
Direct Qwen3.8 uses its authenticated token continuation and snapshot checks.
[Checkpoint details](../launchers/radiance/docs/COMPACTION_MEMORY.md)

The input counter includes cached tokens. Check **uncached** to see how much
prefill the summary needs. The first turn after compaction can still need prefill
because the checkpoint has replaced earlier messages. Once summary text arrives,
press Alt+C to save the draft as an incomplete checkpoint or Esc to cancel.

Pi checks the projected request against the context budget before saving the
checkpoint. Pi may replace an oversized retained tool result with a reference
to its original session entry. Use its entry ID with `pi_session_search`.
Condensed tool output with a SHA-256
archive reference remains available through `rehydrate_tool_result`.
[Task plans](PLAN_MODE.md) · [Tool-result recovery](TOOL_REHYDRATION.md)

`PI_COMPACTION_VARIANT=baseline` selects the earlier summary path for replay.
`PI_COMPACTION_VARIANT=prompt` selects the Resume prompt and
`PI_COMPACTION_VARIANT=structured` selects the default source-linked checkpoint.
[Continuation replay](COMPACTION_REPLAY.md)

## Tools and timing receipts

`/tools` lists the live tool registry and shows which tools are enabled.
`/action-receipts` shows recent file and command attempts and their observed
results. Pi records an observed outcome as soon as the tool returns, including
when other calls in the same batch are still running. An attempt without an
observed outcome appears as unknown when the chat reopens.

`Reasoning`, `Commentary`, `Answer` and `Tool Call` show their own elapsed
time and generated token count when available. `Message` shows prefill
attributed to the user message where available. `Tool Result` shows execution
time and adds the result's measured prefill after the model continues.
`Tool Batch` reports shared
prefill once across the batch. Expand tool results with Ctrl+O.

`Total` and `Stopped` show elapsed time and the UTC completion or stop timestamp.
The prefilled token count covers the submitted message and its tool results
when exact attribution is available. Prefill time covers the entire request,
including any recomputed history. The breakdown also includes measured
generation, tool time, and overhead. Overlapping calls count once toward elapsed
tool time. A tilde marks estimates. Reopening a chat restores saved receipts. Use `/qwen-timing` to
inspect the request and tool timeline, including cleanup after Escape. `Stopped`
ends at the time Pi accepted the stop.

In print and JSON modes, `/tools`, `/context status`, `/plan show`, and
`/qwen-timing` can run as single local commands. Print mode emits text and JSON
mode emits a `notification` event. In RPC mode, `abort` waits for an active manual
compaction to stop and returns any unsubmitted steering and follow-up drafts in
`data.queued`.

## Run shell commands on Linux

`run_shell_command` uses Pi's configured shell, command prefix and session
environment. It defaults to **120 seconds total** and **60 seconds without
output**. Bytes on either stdout or stderr reset the idle timer. Set `timeout`
and `idle_timeout` in seconds independently. Zero disables the selected timer.
`cwd` accepts an absolute directory or a path relative to the chat directory.

```json
{"command":"make","cwd":"build","timeout":900,"idle_timeout":300}
```

For background work, set `mode` to `background` and keep the returned `job_id`.
Use `job_action` with `status`, `output`, `wait`, or `cancel`. For output pages,
pass the returned `next_stdout_offset` and `next_stderr_offset` as the next
`stdout_offset` and `stderr_offset`. Live output exposes completed lines. A
final partial line becomes available when the job ends. Linux jobs belong to
the current chat and Pi process and stop when the process exits or reloads.

The command tool labels stderr and removes terminal controls and overwritten
progress frames from the preview. Use `rehydrate_tool_result` for archived
output from long commands. [Tool-result rehydration](TOOL_REHYDRATION.md)

## Read and edit local files

On Linux, `read_file` indexes text files from 1 MiB to 1 GiB for paged reads.
`list_directory` quotes names with control characters and marks directories,
including symlinks to directories, with a trailing slash.

`write_file` and `edit_file` stage regular-file changes next to the destination
on Linux. They follow symlinks, preserve file permissions and extended
attributes, and require write access to the destination directory. They reject
regular files with multiple hard links. Pi serializes publication with other
Pi processes and checks the file version before replacement. External writers
can still race with the final replacement.

Use the [filesystem search guide](SEARCH_WRAPPERS.md) for filename and content
searches.

## Local configuration

With Pi's context discovery enabled, put device and machine-specific context
in `~/.pi/agent/AGENTS.md` or under `PI_CODING_AGENT_DIR` if set. For example,
supply the ADB serial or wireless `HOST:PORT` your Android workflow uses.

The Radiance desktop launcher disables automatic context file discovery.
Set `operatingPrompt` in `~/.config/qwen-r9700/pi-radiance/client.json` to the
absolute path of your complete local operating file. This replaces the bundled
desktop instructions for all models. A missing or empty selection stops startup.
If the setting is absent, Pi uses the bundled default. For a single launch
without a configured file, put `--append-system-prompt /absolute/path/to/file.md`
first after `--`. Additional prompt arguments keep their order.

For example, the desktop can use
`~/.config/qwen-r9700/pi-radiance/qwen-operating.local.md`. Expand the home
directory to an absolute path in the existing `client.json` and preserve its
`clientRoot` and `runtimeRoot` entries. Keep the configuration file private,
owned by your user and readable only by that user (for example mode `0600`).

Use `--dry-run` to check which file is selected. Ctrl+O shows the full paths
in the startup listing. Use `/restart` to load changes in an open session.

### Desktop release retention

Run `launchers/radiance/scripts/install-pi-desktop` to build a release under
`~/.local/share/pi-client/releases/<fork-version>/` with its own `bin/pi` and
`install/`. The installer checks the version against the installed package
and build records, refuses to replace an existing version and prints the new
directory. Building alone leaves the selected release unchanged.

To activate a build, set `runtimeRoot` in `client.json` to the absolute directory
printed by the installer. Normal startup and `/restart` record that selection
in `~/.local/share/pi-client/history.json` and update the relative `current` and
`previous` links beside it. The launcher requires a direct path in the config.
To roll back, use the output of `readlink -f ~/.local/share/pi-client/previous`
as `runtimeRoot` and restart Pi. The first selection has no previous build.

The launcher uses selection order to decide which releases to keep.
It keeps the selected build, the previously selected build and any builds still
in use. A build that has never been selected stays untouched. The active build
also keeps its current desktop profile, the newest other profile and profiles
referenced by running sessions.

During migration, `legacy` in the history lists the old release names that
can retire once their sessions exit. The launcher checks process identities,
startup receipts and pinned paths before invoking `~/.local/bin/trash`.
Missing evidence or a failed Trash command defers cleanup. Pinned launches,
explicit staging overrides and dry runs do not trigger cleanup.

### Desktop state and diagnostics

Pi keeps its desktop state under `~/.local/state/pi-client/`. The launcher
and ApplicationLauncher share the same `desktop/port-locks/` and
`desktop/agent-<port>/` directories. Each agent holds its settings, model
catalogue, lifecycle file, activity records and compaction receipts.
`desktop/node-compile-cache/` is shared by the local sessions. Project chat
transcripts remain in each project's `.pi/sessions/`.

The workstation migration preserved older session files and compaction data
under `recovery/`. This directory and the [tool-result archive](TOOL_REHYDRATION.md)
are outside log retention. Keep the old agent path available to pre-migration
processes until their last restart. The launcher checks for those processes
before moving the tool archive and retiring the temporary link.

On normal desktop startup and `/restart`, the launcher keeps the eight newest
inactive traces per kind for up to 14 days in `diagnostics/`. This covers
prefix lineage, cache previews and tool cycles. A rotated file stays with
its trace. The same limits apply to inactive tunnel logs in `desktop/`.
Live process IDs and leased tunnel ports are protected. Cleanup uses
`~/.local/bin/trash` and defers on failure. Pinned launches and local
information requests skip maintenance.

### Windows tools

The Windows command and copy tools accept a `Host` alias from `~/.ssh/config`.
Set `HostName`, `User`, `Port`, and `IdentityFile` there, then pass the alias as
`host`. OpenSSH applies those settings when Pi omits user and port. Explicit
tool arguments and previously successful user or port values for that host can
override the corresponding OpenSSH defaults.

Radiance announcement recovery works without configuration. To enable broader
structured-output recovery for selected sessions, copy
[`qwen-recovery.example.json`](../integrations/pi/qwen-recovery.example.json)
to `~/.pi/agent/qwen-recovery.local.json`, or to the same filename under
`PI_CODING_AGENT_DIR`. To use a different file, set `PI_QWEN_RECOVERY_CONFIG` to
its absolute path. Replace the example `sessionId` and absolute `project` with
your own values. You can set the optional `name`, `label`, and `statusKey` for
each session. Restart Pi or run `/reload` while idle to apply changes.

## Maintain the client

The [desktop prompt](../integrations/pi/prompts/qwen-radiance-desktop-operating-prompt.md)
is the fallback for an unconfigured desktop. `scripts/pi-client-inventory --profile portable`
lists the portable client files. The external launcher supplies the operating
prompt, local connection profile and extra tools. Pi Opsec's wrapper owns
`vm/guest/prompts/qwen-radiance-opsec-operating-prompt.md` in the Opsec
repository. Use `/restart` to load the verified guest release. The portable
inventory does not copy the desktop's private prompt or machine settings.
See the [installation and verification steps](../README.md#develop-and-package).

From this checkout, use `scripts/pi-build-manifest --source --check --runtime PATH --patch-root "$PWD"`,
where `PATH` is the installation directory containing `node_modules`. This
checks the installed SDK and build inputs against this checkout. The fork
source version includes the commit count. A new commit can therefore make
a previous build fail the source check even when only documentation changed.
Build a new stage for the current revision. The `--apply` option writes the
manifest after verification and cannot upgrade an older SDK.
