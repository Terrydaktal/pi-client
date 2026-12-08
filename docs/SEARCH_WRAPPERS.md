# Pi filesystem search

| Entry point | Behavior |
| --- | --- |
| `search_file_contents` | Searches contents with ripgrep. Set `files_only: true` to return matching filenames once each. |
| `find_files` | Finds paths with fd and stops at the result limit. |
| Model-issued Bash `grep` and `find` for `qwen-r9700` | Use bundled search wrappers. Supported searches use the Rust engines when available. Unsupported options or inputs fall back to GNU grep or find. |

Narrow the directory and use `literal: true` for exact text. Use `context: 0`
and a small `limit` for the first search. Line searches merge overlapping
context windows, retain line numbers, and mark matching lines. `globs` accepts
an ordered array applied after `glob`. Prefix an item with `!` to exclude
matches, for example `["*.ts", "*.tsx", "!**/vendor/**", "!**/build/**"]`.
Set `path` inside `.git` to search repository metadata explicitly.

With `files_only: true`, `limit` counts filenames and defaults to 100. Output is
capped at 1,000 filenames or 50 KiB, with a 20-second deadline. `context` is
ignored. Cancellation, no matches, errors, and truncation have distinct results.
For searches that require `--no-ignore`, use shell `rg` with a narrow path and a
timeout. Pass traversal exclusions to the search itself.

## Bash routing

Pi composes the standalone grep2rg and find2fd Bash functions in
`qwen-shell-search-wrappers.mjs`. Bash expands quotes and globs as usual. Pipes,
loops, and Bash subshells keep the functions. User `!` commands, child scripts,
non-Bash shells, and other providers retain ordinary system executables. Use an
explicit path or `command grep` and `command find` to bypass the functions. Set
`GREP2RG_ACCELERATION=gnu` or `FIND2FD_ACCELERATION=off` to force GNU routing.

## Bundled sources

The [grep2rg](https://github.com/Terrydaktal/grep2rg) and
[find2fd](https://github.com/Terrydaktal/find2fd) repositories own the search
engines. Pi bundles their source snapshots and notices under
`integrations/pi/search-wrappers`. `source-manifest.json` records source hashes
and the upstream base commits.

Refresh or check the snapshots from the `pi-client` checkout. The sync tool
accepts `--grep-root` and `--find-root` for the standalone checkouts.

```sh
python3 tools/sync_search_wrappers.py
python3 tools/sync_search_wrappers.py --check
```

Build the pinned Rust engines with Rust 1.90 or newer.

```sh
node integrations/pi/search-wrappers/grep2rg/tools/build-rust.mjs
node integrations/pi/search-wrappers/find2fd/tools/build-rust.mjs
```
