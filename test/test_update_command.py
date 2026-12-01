"""``aictl update``: pull, install only what changed, restart the daemon as it was.

The repositories are real (git in tmp_path); the installers and the daemon are not, so a test can say exactly
which installer ran, and that none ran for a code-only change.
"""

from __future__ import annotations

import os
import stat
import subprocess
import sys
from pathlib import Path

import pytest
from click.testing import CliRunner

from aictl import daemon_control as dc
from aictl.commands import update as U

PYPROJECT = """[project]
name = "aictl"
version = "0.4.0"
dependencies = ["click>=8.1"]

[project.optional-dependencies]
all = ["psutil>=5.9"]
test = ["pytest>=7.0"]

[project.scripts]
aictl = "aictl.cli:main"
"""
URL = "https://user:token@feed.example/simple"


def _git(cwd, *args):
    subprocess.run(["git", "-C", str(cwd), *args], check=True, capture_output=True, text=True)


def _commit(repo, name, text, message="change"):
    (repo / name).write_text(text, encoding="utf-8")
    _git(repo, "add", name)
    _git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", message)


@pytest.fixture()
def repos(tmp_path, monkeypatch):
    """An upstream with a checkout of it; returns (upstream work tree, node checkout)."""
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "config"))
    monkeypatch.setenv("APPDATA", str(tmp_path / "appdata"))
    monkeypatch.delenv("AICTL_INDEX_URL", raising=False)
    upstream = tmp_path / "upstream"
    upstream.mkdir()
    _git(upstream, "init", "-q", "-b", "main")
    _commit(upstream, "pyproject.toml", PYPROJECT, "start")
    _commit(upstream, "code.py", "one\n")
    node = tmp_path / "node"
    subprocess.run(["git", "clone", "-q", str(upstream), str(node)], check=True)
    monkeypatch.setattr(U, "source_root", lambda: node)
    return upstream, node


class World:
    """The installers and the daemon, as calls."""

    def __init__(self, monkeypatch, tmp_path, *, editable=True, running=True, comes_up=True):
        self.calls: list[list[str]] = []
        self.restarts: list[str | None] = []
        self.stops = 0
        real_run = subprocess.run

        def run(argv, *args, **kwargs):
            if argv[0] == "git":
                return real_run(argv, *args, **kwargs)
            self.calls.append([str(a) for a in argv])
            self.env = kwargs.get("env")
            return subprocess.CompletedProcess(argv, 0, "", "")

        monkeypatch.setattr(U.subprocess, "run", run)
        monkeypatch.setattr(U, "editable_install", lambda: editable)
        record = {"args": {"root": str(tmp_path), "port": 18990, "host": "127.0.0.1", "interval": 5.0,
                           "monitor": True, "headless": False, "receiver": True}, "env": {}}
        monkeypatch.setattr(U, "find_record", lambda pid_file: record)
        monkeypatch.setattr(dc, "running", lambda record, pid_file: running)
        monkeypatch.setattr(dc, "build_of", lambda host, port: {"commit": "elsewhere"})

        def stop(record, pid_file, **kw):
            self.stops += 1
            self.calls.append(["<stop>"])
            return True

        def restart(record, pid_file, *, expect_commit=None, echo=print, **kw):
            self.restarts.append(expect_commit)
            return comes_up

        monkeypatch.setattr(dc, "stop", stop)
        monkeypatch.setattr(dc, "restart", restart)

    @property
    def installers(self):
        return [c for c in self.calls if any(p in c for p in ("pip", "pipx")) or any("pip" in Path(p).name for p in c[:1])]


def _update(*args):
    return CliRunner().invoke(U.update, list(args))


def test_a_code_only_update_pulls_and_restarts_and_installs_nothing(repos, monkeypatch, tmp_path):
    upstream, node = repos
    _commit(upstream, "code.py", "two\n")
    _commit(upstream, "more.py", "three\n")
    world = World(monkeypatch, tmp_path)
    old = U.head(node)
    result = _update()
    assert result.exit_code == 0, result.output
    new = U.head(node)
    assert new != old and new == U.head(upstream)
    assert f"Updated {old[:9]} → {new[:9]}: 2 commits" in result.output
    assert "nothing to install" in result.output
    assert world.calls == [] and world.installers == []
    assert world.restarts == [new]


def test_local_edits_refuse_and_change_nothing(repos, monkeypatch, tmp_path):
    upstream, node = repos
    _commit(upstream, "code.py", "two\n")
    (node / "code.py").write_text("mine\n", encoding="utf-8")
    world = World(monkeypatch, tmp_path)
    old = U.head(node)
    result = _update()
    assert result.exit_code != 0
    assert "local changes" in result.output and "code.py" in result.output
    assert U.head(node) == old and (node / "code.py").read_text() == "mine\n"
    assert world.restarts == [] and world.calls == []


def test_a_pull_that_is_not_a_fast_forward_refuses_and_changes_nothing(repos, monkeypatch, tmp_path):
    upstream, node = repos
    _commit(upstream, "code.py", "theirs\n")
    _commit(node, "other.py", "mine\n")
    world = World(monkeypatch, tmp_path)
    old = U.head(node)
    result = _update()
    assert result.exit_code != 0 and "did not apply, so nothing changed" in result.output
    assert U.head(node) == old
    assert world.restarts == []


def test_a_dependency_change_installs_only_the_new_requirement_into_this_environment(repos, monkeypatch, tmp_path):
    upstream, node = repos
    _commit(upstream, "pyproject.toml", PYPROJECT.replace('"psutil>=5.9"', '"psutil>=5.9", "rich>=13"'))
    world = World(monkeypatch, tmp_path)
    result = _update("--index-url", URL)
    assert result.exit_code == 0, result.output
    stop, install = world.calls
    assert stop == ["<stop>"], "the daemon stops before the install: on Windows its files are locked"
    assert install == [sys.executable, "-m", "pip", "install", "rich>=13"]
    assert world.env["PIP_INDEX_URL"] == URL and URL not in " ".join(install)
    assert "token" not in result.output and "feed.example" in result.output
    assert world.restarts == [U.head(node)]


def test_an_entry_point_change_falls_back_to_the_reinstall(repos, monkeypatch, tmp_path):
    upstream, node = repos
    _commit(upstream, "pyproject.toml", PYPROJECT.replace('aictl = "aictl.cli:main"', 'aictl = "aictl.cli:run"'))
    world = World(monkeypatch, tmp_path)
    seen = []
    monkeypatch.setattr("aictl.commands.admin.python_install", lambda root, index, after_windows=None: seen.append(root))
    result = _update()
    assert result.exit_code == 0, result.output
    assert seen == [node] and "reinstalling" in result.output


def test_an_install_that_is_not_editable_is_reinstalled_once(repos, monkeypatch, tmp_path):
    upstream, node = repos
    _commit(upstream, "code.py", "two\n")
    World(monkeypatch, tmp_path, editable=False)
    seen = []
    monkeypatch.setattr("aictl.commands.admin.python_install", lambda root, index, after_windows=None: seen.append(root))
    result = _update()
    assert "not installed editable" in result.output and seen == [node]


@pytest.mark.parametrize(("old", "new", "plan"), [
    (PYPROJECT, PYPROJECT.replace('version = "0.4.0"', 'version = "0.5.0"'), ("none", [])),
    (PYPROJECT, PYPROJECT.replace('"pytest>=7.0"', '"pytest>=8.0"'), ("none", [])),
    (PYPROJECT, PYPROJECT.replace('"click>=8.1"', '"click>=8.2"'), ("packages", ["click>=8.2"])),
    (PYPROJECT, PYPROJECT.replace(', "psutil>=5.9"', '').replace('"psutil>=5.9"', ''), ("none", [])),
    (PYPROJECT, PYPROJECT + '\n[tool.setuptools.package-data]\n"aictl" = ["*.kql"]\n', ("reinstall", [])),
    (PYPROJECT, PYPROJECT.replace('[project]', '[build-system]\nrequires = ["setuptools>=70"]\n\n[project]'),
     ("reinstall", [])),
])
def test_install_plan(old, new, plan):
    assert U.install_plan(old, new) == plan


def test_the_daemon_that_does_not_come_up_is_reported_with_the_way_back(repos, monkeypatch, tmp_path):
    upstream, node = repos
    old = U.head(node)
    _commit(upstream, "code.py", "two\n")
    World(monkeypatch, tmp_path, comes_up=False)
    result = _update()
    assert result.exit_code == 1
    assert f'git -C "{node}" reset --keep {old}' in result.output
    assert "Its log:" in result.output


def test_no_daemon_running_means_no_start(repos, monkeypatch, tmp_path):
    upstream, node = repos
    _commit(upstream, "code.py", "two\n")
    world = World(monkeypatch, tmp_path, running=False)
    result = _update()
    assert result.exit_code == 0 and world.restarts == [] and "aictl daemon restart" in result.output


class TestRememberedIndex:
    def test_given_once_it_is_kept_private_and_used_later(self, repos, monkeypatch, tmp_path):
        world = World(monkeypatch, tmp_path)
        assert _update("--index-url", URL).exit_code == 0
        path = U._index_file()
        assert path.read_text(encoding="utf-8").strip() == URL
        if os.name != "nt":
            assert stat.S_IMODE(path.stat().st_mode) == 0o600
        upstream, _ = repos
        _commit(upstream, "pyproject.toml", PYPROJECT.replace('"click>=8.1"', '"click>=8.2"'))
        result = _update()
        assert result.exit_code == 0
        assert world.env["PIP_INDEX_URL"] == URL and "token" not in result.output

    def test_an_empty_value_or_the_flag_forgets_it(self, repos, monkeypatch, tmp_path):
        World(monkeypatch, tmp_path)
        _update("--index-url", URL)
        assert _update("--index-url", "").exit_code == 0
        assert U.remembered_index() is None
        _update("--index-url", URL)
        assert _update("--forget-index-url").exit_code == 0
        assert U.remembered_index() is None

    def test_from_the_environment_it_is_used_but_not_remembered(self, repos, monkeypatch, tmp_path):
        World(monkeypatch, tmp_path)
        monkeypatch.setenv("AICTL_INDEX_URL", URL)
        assert _update().exit_code == 0
        assert U.remembered_index() is None

    def test_reinstall_remembers_it_too(self, monkeypatch, tmp_path):
        from unittest.mock import MagicMock, patch

        from aictl.commands.admin import reinstall

        monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "config"))
        monkeypatch.delenv("AICTL_INDEX_URL", raising=False)
        with (
            patch("aictl.commands.admin._find_project_root", return_value=tmp_path),
            patch("aictl.commands.admin._IS_WINDOWS", False),
            patch("shutil.which", return_value="/usr/bin/pipx"),
            patch("subprocess.run", return_value=MagicMock(returncode=0)) as run,
        ):
            CliRunner().invoke(reinstall, ["--skip-ui", "--index-url", URL])
            CliRunner().invoke(reinstall, ["--skip-ui"])
        envs = [c.kwargs["env"] for c in run.call_args_list if "install" in c.args[0]]
        assert [env["PIP_INDEX_URL"] for env in envs] == [URL, URL]


def test_the_update_command_is_registered():
    from aictl.cli import daemon_group, main

    assert main.get_command(None, "update") is U.update
    assert daemon_group.get_command(None, "restart") is U.restart


class TestUpdateTo:
    """What a node runs for a fleet request: ``aictl update --to <commit> --request <id>``."""

    def _pending(self):
        from aictl import remote_update as R

        R.pending_path().parent.mkdir(parents=True, exist_ok=True)
        R.pending_path().write_text('{"request_id": "r1", "started_at": 1}', encoding="utf-8")
        return R

    def test_it_fast_forwards_restarts_and_records_updated(self, repos, monkeypatch, tmp_path):
        upstream, node = repos
        _commit(upstream, "code.py", "two\n")
        world = World(monkeypatch, tmp_path)
        R = self._pending()
        result = _update("--to", U.head(upstream), "--request", "r1")
        assert result.exit_code == 0, result.output
        assert U.head(node) == U.head(upstream) and world.restarts == [U.head(upstream)] and world.installers == []
        outcome = R._read_json(R.pending_path())["outcome"]
        assert outcome["status"] == "updated" and "1 commit" in outcome["message"]

    def test_a_daemon_that_does_not_come_up_goes_back_and_records_failed(self, repos, monkeypatch, tmp_path):
        upstream, node = repos
        old = U.head(node)
        _commit(upstream, "code.py", "two\n")
        world = World(monkeypatch, tmp_path, comes_up=False)
        R = self._pending()
        result = _update("--to", U.head(upstream), "--request", "r1")
        assert result.exit_code == 1
        assert U.head(node) == old, "the checkout goes back to the code that ran"
        assert world.restarts == [U.head(upstream), old]
        outcome = R._read_json(R.pending_path())["outcome"]
        assert outcome["status"] == "failed" and f"went back to {old[:9]}" in outcome["message"]

    def test_local_edits_refuse_before_anything_changes(self, repos, monkeypatch, tmp_path):
        upstream, node = repos
        old = U.head(node)
        _commit(upstream, "code.py", "two\n")
        (node / "code.py").write_text("mine\n", encoding="utf-8")
        world = World(monkeypatch, tmp_path)
        R = self._pending()
        assert _update("--to", U.head(upstream), "--request", "r1").exit_code == 1
        assert U.head(node) == old and world.restarts == []
        assert R._read_json(R.pending_path())["outcome"]["status"] == "refused"

    def test_detach_starts_the_same_command_in_a_process_of_its_own(self, monkeypatch, tmp_path):
        seen = []
        monkeypatch.setattr(dc, "spawn_background", lambda argv, log: seen.append(argv))
        assert _update("--to", "c" * 40, "--request", "r1", "--detach").exit_code == 0
        assert seen == [dc.aictl_argv("update", "--to", "c" * 40, "--request", "r1")]


class TestFleet:
    STATUS = {
        "rows": [{"node_id": "a", "status": "reported"}, {"node_id": "b", "status": "reported"},
                 {"node_id": "gone", "status": "none"}],
        "updates": {"can_request": True, "error": None, "requests": [{
            "request_id": "r1", "target_commit": "c" * 40, "branch": "main", "requested_by": "a",
            "requested_at": 1.0, "targets": [],
            "results": [{"node_id": "a", "status": "updated", "commit_before": "b", "commit_after": "c",
                         "message": "", "ts": 2.0}]}]},
    }

    def test_a_request_names_the_commit_and_the_nodes(self, monkeypatch):
        calls = []
        monkeypatch.setattr(U, "_call", lambda path, body=None: calls.append((path, body)) or {
            "request_id": "r1", "target_commit": "c" * 40, "branch": "main", "subject": "Fix", "nodes": ["b"]})
        result = _update("--fleet", "--node", "b")
        assert result.exit_code == 0 and calls == [("/api/board/update", {"dry_run": True, "nodes": ["b"]}),
                                                   ("/api/board/update", {"nodes": ["b"], "commit": "c" * 40})]
        assert "Requested ccccccccc (main: Fix) for b: request r1" in result.output

    def test_status_shows_every_targeted_node_and_wait_gives_up_after_the_timeout(self, monkeypatch):
        monkeypatch.setattr(U, "_call", lambda path, body=None: self.STATUS)
        result = _update("--fleet", "--status")
        assert result.exit_code == 0
        assert "a                            updated" in result.output
        assert "b                            waiting" in result.output and "gone" not in result.output
        clock = [0.0]
        monkeypatch.setattr(U, "fleet_status", lambda: self.STATUS)
        with pytest.raises(SystemExit) as stop:
            U.follow("r1", 30, clock=lambda: clock[0], sleep=lambda s: clock.__setitem__(0, clock[0] + s))
        assert stop.value.code == 2

    def test_wait_ends_when_every_node_reports(self, monkeypatch):
        done = {**self.STATUS, "rows": self.STATUS["rows"][:1]}
        monkeypatch.setattr(U, "fleet_status", lambda: done)
        U.follow("r1", 30, clock=lambda: 0.0, sleep=lambda s: pytest.fail("no wait when every node reported"))

    def test_wait_keeps_following_while_this_nodes_dashboard_restarts(self, monkeypatch):
        import click

        answers = iter([click.ClickException("No aictl dashboard answers"), {**self.STATUS, "rows": self.STATUS["rows"][:1]}])

        def status():
            answer = next(answers)
            if isinstance(answer, Exception):
                raise answer
            return answer

        monkeypatch.setattr(U, "fleet_status", status)
        U.follow("r1", 30, clock=lambda: 0.0, sleep=lambda s: None)

    def test_the_other_options_need_fleet(self):
        assert _update("--node", "b").exit_code == 2
