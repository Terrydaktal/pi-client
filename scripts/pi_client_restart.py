"""Private session and unsent editor handoff between managed Pi processes."""

import json
import os
import stat
import tempfile
from contextlib import suppress
from pathlib import Path
from typing import NamedTuple

REQUEST_ENV = "QWEN_PI_RESTART_REQUEST"
RESTORE_ENV = "QWEN_PI_RESTART_RESTORE"


class RestartRequest(NamedTuple):
    session: str
    draft: str
    model: tuple[str, str] | None = None
    api_key_provider: str | None = None


def _read_handoff(path):
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(descriptor, encoding="utf-8") as stream:
            info = os.fstat(stream.fileno())
            if (
                not stat.S_ISREG(info.st_mode)
                or stat.S_IMODE(info.st_mode) != 0o600
                or info.st_uid != os.geteuid()
                or info.st_nlink != 1
            ):
                return None
            data = json.load(stream)
    except (OSError, ValueError, RecursionError):
        return None

    if not isinstance(data, dict) or not {"session", "draft"} <= data.keys() <= {
        "session", "draft", "model", "api_key_provider",
    }:
        return None
    session, draft = data["session"], data["draft"]
    if not isinstance(session, str) or "\0" in session or not Path(session).is_absolute():
        return None
    if not isinstance(draft, str):
        return None
    model = None
    if "model" in data:
        selection = data["model"]
        if not isinstance(selection, dict) or selection.keys() != {"provider", "id"}:
            return None
        model = selection["provider"], selection["id"]
        if any(not isinstance(value, str) or not value.strip() or "\0" in value for value in model):
            return None
    api_key_provider = data.get("api_key_provider")
    if "api_key_provider" in data and (model is None or not isinstance(api_key_provider, str) or not api_key_provider):
        return None
    return RestartRequest(session, draft, model, api_key_provider)


class RestartHandoff:
    def __init__(self, directory):
        # The launcher owns directory and removes it after the Pi processes exit.
        private = Path(tempfile.mkdtemp(prefix="pi-restart-", dir=Path(directory).resolve()))
        self.request = private / "request.json"
        self.restore = private / "restore.json"

    def environment(self, env):
        environment = dict(env)
        environment.pop(RESTORE_ENV, None)
        environment[REQUEST_ENV] = str(self.request)
        if self.restore.exists():
            environment[RESTORE_ENV] = str(self.restore)
        return environment

    def take(self, returncode):
        handoff = _read_handoff(self.request) if returncode == 0 else None
        if handoff is not None:
            try:
                saved = Path(handoff.session).is_file()
            except OSError:
                saved = False
            if saved:
                self.request.replace(self.restore)
                return handoff

        # A request belongs to the Pi process that just exited.
        with suppress(OSError):
            self.request.unlink(missing_ok=True)
        return None

    def preserve_draft(self):
        handoff = _read_handoff(self.restore)
        if handoff is None or not handoff.draft:
            return None

        # Keep the recovery file after the launcher's TemporaryDirectory exits.
        directory = Path(tempfile.mkdtemp(prefix="pi-restart-recovery-"))
        path = directory / "draft.txt"
        try:
            with path.open("xb") as stream:
                os.fchmod(stream.fileno(), 0o600)
                stream.write(handoff.draft.encode("utf-8"))
        except (OSError, UnicodeError):
            path.unlink(missing_ok=True)
            directory.rmdir()
            raise
        return path


# Pi CLI parsing in dist/cli/args.js. An unknown long option may
# belong to an extension and consumes a value only when it is not a flag or file.
_VALUES = {
    "--mode", "--provider", "--model", "--api-key", "--system-prompt",
    "--append-system-prompt", "--name", "-n", "--session", "--session-id", "--fork",
    "--session-dir", "--models", "--tools", "-t", "--exclude-tools", "-xt", "--thinking",
    "--export", "--extension", "-e", "--skill", "--prompt-template", "--theme",
    "--agent-dir", "--tui-mode", "--use-theme",
}
_SWITCHES = {
    "--help", "-h", "--version", "-v", "--fork-version", "--continue", "-c", "--resume", "-r", "--no-session",
    "--no-tools", "-nt", "--no-builtin-tools", "-nbt", "--no-extensions", "-ne",
    "--no-skills", "-ns", "--no-prompt-templates", "-np", "--no-themes",
    "--no-context-files", "-nc", "--verbose", "--approve", "-a", "--no-approve", "-na",
    "--offline", "--no-mcp", "--print", "-p",
}
_SESSION_SETUP = {
    "--session", "--session-id", "--fork", "--continue", "-c", "--resume", "-r",
    "--no-session", "--name", "-n",
}
_PRINT = {"--print", "-p"}
_OTHER_MODES = {"--help", "-h", "--version", "-v", "--fork-version", "--list-models"} | _PRINT
_COMMANDS = {"config", "auth", "install", "uninstall", "remove", "update", "list"}


def pi_options(args):
    index = 0
    while index < len(args):
        option = args[index]
        index += 1
        if not option.startswith("-"):
            continue

        value = None
        if index < len(args):
            next_arg = args[index]
            plain_arg = not next_arg.startswith(("-", "@"))
            if (
                option in _VALUES
                or (option in {"--use-theme", "--tui-mode"} and not next_arg.startswith("-"))
                or (option in _PRINT and (plain_arg or next_arg.startswith("---")))
                or (option.startswith("--") and option not in _SWITCHES and "=" not in option and plain_arg)
            ):
                value = next_arg
                index += 1
        yield option, value


def interactive_args(args):
    """Whether Pi can use its interactive mode when both streams have a TTY."""
    if args and args[0] in _COMMANDS:
        return False

    mode = export = None
    for option, value in pi_options(args):
        if option in _OTHER_MODES:
            return False
        if option == "--mode" and value in {"json", "rpc", "text"}:
            mode = value
        if option == "--export" and value is not None:
            export = value
    return not export and mode not in {"json", "rpc"}


def restart_args(args, session, model=None, api_key_provider=None, *, include_model=True):
    """Resume an exact session while retaining the Pi launch configuration."""
    result = []
    for option, value in pi_options(args):
        name = option.partition("=")[0]
        if name in _SESSION_SETUP or option in _OTHER_MODES | {"--", "--export"}:
            continue
        if model and name in {"--provider", "--model"}:
            continue
        # Pi applies --api-key to the resolved provider. Never retarget a runtime key on restart.
        if model and name == "--api-key" and model[0] != api_key_provider:
            continue
        if value is None and option in _VALUES | {"--use-theme", "--tui-mode"}:
            # A trailing missing value could swallow the --session we append.
            continue
        result.append(option)
        if value is not None:
            result.append(value)
    if model and include_model:
        provider, model_id = model
        # Pi strips an explicit provider prefix once, so a literal ID can include it too.
        result.extend(["--provider", provider, "--model", f"{provider}/{model_id}"])
    return [*result, "--session", session]
