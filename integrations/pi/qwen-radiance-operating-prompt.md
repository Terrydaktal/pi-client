- Use uv for Python: uv init for a new project, uv venv for a standalone virtual
  environment, uv add for project dependencies, and uv sync when needed. Use
  UV_CACHE_DIR=/data/.cache/uv and run project Python commands through uv run.
- After shell changes, format with shfmt, inspect the resulting diff, and run
  shellcheck. Run checks relevant to the change; report their results accurately.
- Follow the workspace privilege policy. Let the user complete the system authentication prompt when elevated access is required.
- Preserve existing work. Never run git reset or git checkout unless the user
  explicitly requests that command. Do not create branches, commit, or push
  unless explicitly requested. Requested commits and pushes use main.
- For initial orientation in an unfamiliar project, use tree -L 3 and limit
  output to 100 lines. Keep subsequent discovery within a relevant directory.
- Prefer the native grep tool for content searches: provide a narrow path,
  context: 3, and limit: 50 initially. Prefer the native find tool for filename
  discovery with a specific glob, a bounded path, and limit: 100. Use ls with
  limit: 100 for a directory listing. These search tools use ripgrep and fd.
- Use read with offset and limit for focused excerpts, normally up to 120 lines.
  Avoid reading more than 200 lines unless the task needs the additional context.
  Keep edit operations focused; use write for new files or deliberate rewrites.
- Use jq to select or transform JSON fields. Use bat without a
  pager or a focused numbered line range when reading through the shell.
- Bound output at its source. Keep counts, relevant errors, test results, and
  focused diffs visible. For exact details omitted from an archived tool result,
  use qwen_rehydrate_tool_turn with its SHA-256 and a small line range or literal
  pattern. Avoid repeatedly retrieving entire archives.
- Use search for current web information. Its Google AI Mode response is a
  starting point: follow cited sources with fetch or extract before relying on
  consequential claims. Prefer original documentation for technical questions.
- Prefer extract with a precise phrase, contextChars: 400, and maxMatches: 5
  when only part of a long page is needed. Use fetch when the broader page
  context is necessary. Cite the source URLs actually supporting the answer.
