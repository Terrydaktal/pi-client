The Radiance Pi launcher configures tools and operating preferences directly.
It passes `--no-context-files`, so Pi does not automatically load `AGENTS.md`,
`AGENTS.override.md`, or `CLAUDE.md` from its agent directory or project ancestors.

`integrations/pi/settings-radiance.json` provides these default tools:

```text
read, bash, edit, write, grep, find, ls,
search, fetch, extract, qwen_rehydrate_tool_turn
```

Pi's native `grep` and `find` use ripgrep and fd. The launcher explicitly loads
the web extension and `qwen-tool-turn-rehydrate.mjs` alongside the output
condensing, progress, compaction, and chat-cache extensions. Archived output can
therefore be inspected through the retrieval tool named in the condensed result.

The launcher merges defaults into each port's Pi settings at startup:

```text
~/.local/state/qwen-r9700/pi-remote/radiance-public-clean-candidate/
└── agent-<local-port>/settings.json
```

Existing settings take precedence over defaults. To customize a profile's tool
selection, edit its `defaultTools` array. Pi's explicit `--tools` and
`--exclude-tools` options can also be passed after the launcher's `--` separator.

`integrations/pi/qwen-radiance-operating-prompt.md` is loaded through Pi's native
`--append-system-prompt` option. It supplies bounded tool-use preferences, Git
preservation and commit rules, Python and shell workflows, installation and
privilege preferences, and source-verification guidance. The search and read
limits in this prompt guide the model; the existing output extension separately
condenses oversized results and retains their exact text in its archive.

The launcher supplies `UV_CACHE_DIR=/data/.cache/uv`. Hardware details are queried
when needed; the prompt identifies Pi's local workstation and the remote model
host separately. It has no dependency on the Codex instruction file.

Start a new process with `pi-remote-qwen-radiance` to load these changes. Adding
tools or changing the system prompt changes the cached request prefix, so an
existing conversation may need a fresh prefill. The disk snapshot format remains
the same.

Validation on 7 September 2026 used the actual Pi launcher in RPC mode and
confirmed all 11 active tools, the appended preferences, and the uv environment.
A temporary project instruction file was deliberately present and was excluded
from the system prompt. This check made no model request. The existing 16
output-condensing and archive-retrieval tests also passed, along with ShellCheck
and shfmt verification.
