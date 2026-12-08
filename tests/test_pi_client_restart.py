"""Exercise the private Pi restart protocol and command-line filtering."""

import importlib.util
import json
import os
import stat
import tempfile
from unittest.mock import patch

from pi_test_support import PiTestCase, ROOT


SOURCE = ROOT / "scripts/pi_client_restart.py"
spec = importlib.util.spec_from_file_location("pi_client_restart", SOURCE)
restart = importlib.util.module_from_spec(spec)
spec.loader.exec_module(restart)


def write_request(path, session, draft):
    path.write_text(json.dumps({"session": str(session), "draft": draft}), encoding="utf-8")
    path.chmod(0o600)


class PiClientRestartTests(PiTestCase):
    def test_clean_exit_promotes_request_and_passes_restore_once(self) -> None:
        tmp_path = self.temporary_directory()
        transfer = restart.RestartHandoff(tmp_path)
        base = {restart.REQUEST_ENV: "/inherited/request", restart.RESTORE_ENV: "/inherited/restore", "PI_OFFLINE": "1"}
        assert transfer.environment(base) == {restart.REQUEST_ENV: str(transfer.request), "PI_OFFLINE": "1"}
        assert base[restart.RESTORE_ENV] == "/inherited/restore"
        assert transfer.request.is_absolute()
        assert stat.S_IMODE(transfer.request.parent.stat().st_mode) == 0o700
        assert transfer.take(0) is None

        session = tmp_path / "chat with spaces.jsonl"
        session.touch()
        draft = "  unsent π\n🙂 \n"
        write_request(transfer.request, session, draft)
        assert transfer.take(0) == restart.RestartRequest(str(session), draft)
        assert not transfer.request.exists()
        assert transfer.environment(base)[restart.RESTORE_ENV] == str(transfer.restore)
        assert stat.S_IMODE(transfer.restore.stat().st_mode) == 0o600
        assert json.loads(transfer.restore.read_bytes()) == {"session": str(session), "draft": draft}

        transfer.restore.unlink()
        assert restart.RESTORE_ENV not in transfer.environment(base)
        assert transfer.preserve_draft() is None
        write_request(transfer.request, session, "")
        assert transfer.take(0) == restart.RestartRequest(str(session), "")
        assert transfer.preserve_draft() is None

    def test_unclean_exit_discards_request(self) -> None:
        for returncode in [1, -15]:
            with self.subTest(returncode=returncode):
                tmp_path = self.temporary_directory()
                transfer = restart.RestartHandoff(tmp_path)
                session = tmp_path / "current.jsonl"
                session.touch()
                write_request(transfer.request, session, "unsent")
                assert transfer.take(returncode) is None
                assert not transfer.request.exists()
                assert not transfer.restore.exists()

    def test_does_not_accept_invalid_request(self) -> None:
        for invalid in (
            'mode',
            'symlink',
            'hardlink',
            'fifo',
            'json',
            'relative',
            'directory',
            'missing',
            'draft',
        ):
            with self.subTest(invalid=invalid):
                tmp_path = self.temporary_directory()
                transfer = restart.RestartHandoff(tmp_path)
                session = tmp_path / "chat.jsonl"
                session.touch()
                path = transfer.request
                target = tmp_path / "unrelated.json"
                write_request(target, session, "continued draft")

                if invalid == "mode":
                    write_request(path, session, "unsent")
                    path.chmod(0o644)
                elif invalid == "symlink":
                    path.symlink_to(target)
                elif invalid == "hardlink":
                    path.hardlink_to(target)
                elif invalid == "fifo":
                    os.mkfifo(path, 0o600)
                elif invalid == "json":
                    path.write_text("{", encoding="utf-8")
                    path.chmod(0o600)
                else:
                    bad_session = {"relative": "relative.jsonl", "directory": tmp_path, "missing": tmp_path / "missing.jsonl"}
                    write_request(path, bad_session.get(invalid, session), 123 if invalid == "draft" else "unsent")

                assert transfer.take(0) is None
                assert not transfer.restore.exists()
                assert json.loads(target.read_bytes())["draft"] == "continued draft"

    def test_failed_restore_keeps_a_private_recovery_file(self) -> None:
        tmp_path = self.temporary_directory()
        with patch.object(tempfile, "tempdir", str(tmp_path)), tempfile.TemporaryDirectory() as launch_directory:
            transfer = restart.RestartHandoff(launch_directory)
            session = tmp_path / "chat.jsonl"
            session.touch()
            draft = "  typed π\n🙂\n"
            write_request(transfer.request, session, draft)
            assert transfer.take(0) == restart.RestartRequest(str(session), draft)
            session.unlink()
            recovered = transfer.preserve_draft()

        assert recovered.read_bytes() == draft.encode("utf-8")
        assert stat.S_IMODE(recovered.stat().st_mode) == 0o600
        assert stat.S_IMODE(recovered.parent.stat().st_mode) == 0o700

    def test_restart_replaces_selectors_without_replaying_initial_input(self) -> None:
        session = "/saved/Pi chat.jsonl"
        launch_options = [
            "--provider", "radiance", "--model", "qwen", "--extension", "one.mjs", "-e", "two.mjs",
            "--system-prompt", "--continue", "--append-system-prompt", "@retained.md",
            "--session-dir", "/saved/dir", "--thinking", "high", "--offline", "--no-tools",
            "--custom-boolean", "--custom-value", "configuration", "--color=blue",
        ]
        original = [
            "initial prompt", "@initial file.txt", *launch_options,
            "--session", "last", "--session=old.jsonl", "--session-id", "old-id", "--no-session",
            "--fork", "old-source", "--resume", "-r", "--continue", "-c", "-n", "old name",
            "--", "initial trailing prompt", "@ignored.txt", "--append-system-prompt",
        ]
        assert restart.restart_args(original, session) == [*launch_options, "--session", session]

    def test_restart_replaces_original_model_with_current_selection(self) -> None:
        for model in [('qwen4-r9700', 'qwen4-35b-a3b-uncensored'), ('custom', 'custom/model')]:
            with self.subTest(model=model):
                tmp_path = self.temporary_directory()
                transfer = restart.RestartHandoff(tmp_path)
                session = tmp_path / "chat.jsonl"
                session.touch()
                draft = "unsent"
                transfer.request.write_text(json.dumps({
                    "session": str(session), "draft": draft, "model": {"provider": model[0], "id": model[1]},
                }), encoding="utf-8")
                transfer.request.chmod(0o600)

                result = transfer.take(0)
                assert result == restart.RestartRequest(str(session), draft, model)
                assert restart.restart_args([
                    "--provider=old", "--model", "old", "--extension", "tools.mjs", "initial prompt",
                ], result.session, result.model) == [
                    "--extension", "tools.mjs", "--provider", model[0], "--model", f"{model[0]}/{model[1]}", "--session", str(session),
                ]

    def test_restart_only_replays_a_cli_api_key_for_its_startup_provider(self) -> None:
        tmp_path = self.temporary_directory()
        transfer = restart.RestartHandoff(tmp_path)
        session = tmp_path / "chat.jsonl"
        session.touch()
        transfer.request.write_text(json.dumps({
            "session": str(session), "draft": "", "model": {"provider": "new", "id": "selected"},
            "api_key_provider": "original",
        }), encoding="utf-8")
        transfer.request.chmod(0o600)

        result = transfer.take(0)
        assert result.api_key_provider == "original"
        original = ["--api-key", "fixture-only"]
        args = restart.restart_args(original, result.session, result.model, result.api_key_provider)
        assert args == ["--provider", "new", "--model", "new/selected", "--session", str(session)]
        same_provider = restart.restart_args(original, result.session, ("original", "other-model"), result.api_key_provider)
        assert same_provider[:2] == original
        assert "--api-key" not in restart.restart_args(args, result.session, ("original", "other-model"), "new")

    def test_interactive_args_matches_pi_tty_mode(self) -> None:
        for args, interactive in (
            ([], True),
            (['--mode', 'text', 'initial prompt'], True),
            (['--mode', 'json', '--mode', 'text'], True),
            (['--mode', 'json', '--mode', 'unknown'], False),
            (['--append-system-prompt', '--print'], True),
            (['--session', 'old.jsonl', '--mode', 'rpc'], False),
            (['-p', 'initial prompt'], False),
            (['--export', 'old.jsonl'], False),
            (['-v'], False),
            (['--list-models', 'qwen'], False),
            (['auth', 'check', '--provider', 'radiance'], False),
        ):
            with self.subTest(args=args, interactive=interactive):
                assert restart.interactive_args(args) is interactive
