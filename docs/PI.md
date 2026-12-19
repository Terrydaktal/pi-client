# Pi client guide

## Session controls

`/exit` cancels active work and closes Pi through the same shutdown path as
`/quit`. With a Coherence launcher, `/restart` opens the latest installed client
in the same terminal and reopens the current chat. Wait for Pi to become idle
first. Use `/restart <draft>` to carry text into the reopened editor.

Use `/history` to browse the saved transcript of the active branch, including
turns before a compaction checkpoint. Use the arrow keys to scroll, Page Up and
Page Down to move between pages, Home and End to jump, Ctrl+O to expand tool
output, and Escape to return to the editor. In regular terminal mode, set
`PI_TRANSCRIPT_HISTORY_LIMITED=1` before launching to open large chats at the
recent transcript. Pi shows **Earlier transcript** when this view omits rows.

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

Managed Qwen backends use a **Resume** checkpoint and carry forward bounded,
source-linked user requirements, corrections and observed tool results. Pi
rebuilds those records and the current task plan for the selected branch. Recent
turns stay available in context. Qwen 3.8 also reuses its cached conversation
prefix when generating the checkpoint and keeps workspace evidence in the
checkpoint receipt. Press Alt+C during Qwen 3.8 compaction to save a partial
draft, which Pi labels as incomplete in subsequent requests.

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

`Message` shows prefill attributed to the user message where the provider
supplies those measurements. `Tool Result` shows execution time and adds the
result's measured prefill after the model continues. `Tool Batch` reports shared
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

Coherence's Radiance launcher disables context discovery. For that launcher,
copy the profile's operating prompt to a user-owned `qwen-operating.local.md`,
append your local device instructions, and pass
`-- --append-system-prompt /absolute/path/to/qwen-operating.local.md` to the
launcher. The local file supplies both the profile guidance and your additions.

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

The client manifest selects separate operating prompts for the
[Desktop profile](../integrations/pi/prompts/qwen-radiance-desktop-operating-prompt.md)
and the [Opsec profile](../integrations/pi/prompts/qwen-radiance-opsec-operating-prompt.md).

From this checkout, use `scripts/pi-build-manifest --check --runtime PATH --patch-root "$PWD"`,
where `PATH` is the installation directory containing `node_modules`. This
compares the recorded hashes with the installed SDK and the configured patch
sources. Add `--verify-patches` to run the patch checks as well. Use `--apply`
in place of `--check` to write the manifest after the patch checks pass.
