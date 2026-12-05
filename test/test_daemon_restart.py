"""``aictl daemon serve`` records how it started, and a restart starts it again the same way.

The record is the only memory of a node's start command: every serve option and every AICTL_ variable that
changes the daemon must survive the round trip, or ``aictl update`` restarts a different daemon.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import types
from pathlib import Path

import pytest
from click.testing import CliRunner

from aictl import daemon_control as dc
from aictl.commands import daemon

ALL_OPTIONS = [
    "--root", "{root}", "--port", "18999", "--host", "0.0.0.0", "--interval", "7.5", "--no-monitor",
    "--headless", "--no-receiver", "--capture", "metadata", "--kusto-cluster", "https://c.example.kusto.windows.net",
    "--kusto-database", "aictl_perf_test", "--kusto-ingestion", "queued",
    "--kusto-table-ingestion", "events=inline", "--kusto-table-ingestion", "requests=streaming",
    "--no-remote-update",
]
START_ENV = {
    "AICTL_NODE_ID": "node-a", "AICTL_KUSTO_AUTH": "azcli", "AICTL_CURSOR_INGESTER": "0",
    "AICTL_KUSTO_ARM_RESOURCE_ID": "/subscriptions/x", "AICTL_KUSTO_LIVE_PROBE_MEMORY_MIB": "64", "AICTL_PORT": "18999",
}


@pytest.fixture()
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "config"))
    monkeypatch.setenv("APPDATA", str(tmp_path / "appdata"))
    for name in (*dc.DAEMON_ENV, "AICTL_INDEX_URL", "AICTL_DAEMON_PID_FILE"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(daemon, "_check_store_layout", lambda cfg, interactive: None)
    monkeypatch.setattr(daemon, "kusto_settings", lambda: None)
    return tmp_path


def _serve(argv, env, monkeypatch):
    """Run ``serve --daemon`` with the start mocked; what _start_daemon was given and the environment it saw."""
    seen = {}

    def fake_start(root_dir, host, port, interval, monitor, pid_file, cfg, *, headless=False, receiver=True):
        seen.update(root=root_dir, host=host, port=port, interval=interval, monitor=monitor, headless=headless,
                    receiver=receiver, pid_file=pid_file,
                    env={name: os.environ.get(name) for name in dc.DAEMON_ENV})

    monkeypatch.setattr(daemon, "_start_daemon", fake_start)
    with monkeypatch.context() as m:
        for name, value in env.items():
            m.setenv(name, value)
        result = CliRunner().invoke(daemon.serve, ["--daemon", *argv])
        assert result.exit_code == 0, result.output
    return seen


def test_a_restart_gives_every_option_and_variable_back(home, monkeypatch):
    root = home / "work"
    root.mkdir()
    first = _serve([a.format(root=root) for a in ALL_OPTIONS], START_ENV, monkeypatch)
    record = dc.read_record(first["pid_file"])
    assert record["mode"] == "daemon"
    assert record["env"] == START_ENV

    # Restarted from another folder, in a shell that sets other values: the record wins.
    other_shell = {**{name: "wrong" for name in dc.DAEMON_ENV}, "PATH": os.environ.get("PATH", "")}
    env = dc.restart_env(record, other_shell)
    assert {name: env[name] for name in dc.DAEMON_ENV if name in env} == START_ENV
    argv = dc.serve_argv(record["args"])
    assert argv[0] == "--daemon"
    monkeypatch.chdir(home)
    again = _serve(argv[1:], {name: env[name] for name in dc.DAEMON_ENV if name in env}, monkeypatch)
    assert {k: v for k, v in again.items() if k != "env"} == {k: v for k, v in first.items() if k != "env"}
    assert again["env"] == first["env"]
    assert again["env"]["AICTL_KUSTO_TABLE_INGESTION"] == "events=inline,requests=streaming"
    assert again["env"]["AICTL_REMOTE_UPDATE"] == "0" and again["env"]["AICTL_CAPTURE"] == "metadata"
    assert dc.read_record(first["pid_file"])["args"] == record["args"]


def test_defaults_are_recorded_as_the_effective_values(home, monkeypatch):
    seen = _serve([], {}, monkeypatch)
    args = dc.read_record(seen["pid_file"])["args"]
    assert args["root"] == str(Path(".").resolve())
    assert (args["port"], args["host"], args["interval"], args["monitor"]) == (8484, "127.0.0.1", 5.0, True)
    assert args["remote_update"] is None and "--remote-update" not in dc.serve_argv(args)


def test_the_index_url_is_never_recorded(home, monkeypatch):
    seen = _serve([], {"AICTL_INDEX_URL": "https://user:secret@feed.example/simple"}, monkeypatch)
    text = dc.record_path(seen["pid_file"]).read_text(encoding="utf-8")
    assert "secret" not in text and "feed.example" not in text


def test_a_detached_windows_child_does_not_write_the_record_again(home, monkeypatch):
    pid_file = home / "config" / "aictl" / "aictl.pid"
    monkeypatch.setenv("AICTL_DAEMON_PID_FILE", str(pid_file))
    monkeypatch.setattr("aictl.orchestrator.start_server", lambda *a, **k: None)
    monkeypatch.setattr(os, "_exit", lambda code: None)
    CliRunner().invoke(daemon.serve, ["--port", "18998"])
    assert not dc.record_path(pid_file).exists()


def test_every_aictl_variable_the_code_reads_is_classified():
    """A new AICTL_ setting must say whether a restart keeps it."""
    src = Path(daemon.__file__).resolve().parents[1]
    found = set()
    for path in src.rglob("*.py"):
        found |= set(re.findall(r"\bAICTL_[A-Z0-9_]+", path.read_text(encoding="utf-8")))
    unclassified = found - set(dc.DAEMON_ENV) - set(dc.NOT_DAEMON_ENV)
    assert not unclassified, f"add to DAEMON_ENV or NOT_DAEMON_ENV in daemon_control.py: {sorted(unclassified)}"


class Clock:
    def __init__(self):
        self.now = 0.0

    def __call__(self):
        return self.now

    def sleep(self, seconds):
        self.now += seconds


def _record(tmp_path, **args):
    base = {"root": str(tmp_path), "port": 18997, "host": "127.0.0.1", "interval": 5.0, "monitor": True,
            "headless": False, "receiver": True}
    return {"record_version": 1, "mode": "daemon", "args": {**base, **args}, "env": {"AICTL_NODE_ID": "n"}}


def test_restart_stops_starts_and_waits_for_the_new_commit(tmp_path, monkeypatch):
    calls, clock = [], Clock()
    state = {"open": True, "build": {"commit": "old"}}

    def run(argv, **kw):
        calls.append(argv)
        if "--stop" in argv:
            state["open"] = False
        elif "--daemon" in argv:
            state.update(open=True, build={"commit": "new"})
        assert kw["env"]["AICTL_NODE_ID"] == "n"
        return subprocess.CompletedProcess(argv, 0, "", "")

    monkeypatch.setattr(dc, "port_open", lambda host, port: state["open"])
    monkeypatch.setattr(dc, "build_of", lambda host, port: state["build"] if state["open"] else None)
    ok = dc.restart(_record(tmp_path), tmp_path / "aictl.pid", expect_commit="new", run=run, clock=clock,
                    sleep=clock.sleep)
    assert ok
    assert [c[3:6] for c in calls] == [["daemon", "serve", "--stop"], ["daemon", "serve", "--daemon"]]
    assert calls[1][:3] == dc.aictl_argv()


def test_restart_reports_a_daemon_that_never_answers(tmp_path, monkeypatch):
    clock, said = Clock(), []
    monkeypatch.setattr(dc, "port_open", lambda host, port: False)
    monkeypatch.setattr(dc, "build_of", lambda host, port: None)
    ok = dc.restart(_record(tmp_path), tmp_path / "aictl.pid", run=lambda argv, **kw: subprocess.CompletedProcess(argv, 0),
                    clock=clock, sleep=clock.sleep, echo=said.append, start_wait_s=5)
    assert not ok and "did not answer on port 18997" in said[-1]


def test_on_windows_the_restart_opens_no_console_and_writes_no_batch_file(tmp_path, monkeypatch):
    """The common update on Windows: no new console, nothing to click, aictl.exe left alone."""
    monkeypatch.setattr("aictl.platforms.IS_WINDOWS", True)
    monkeypatch.setattr("tempfile.tempdir", str(tmp_path))
    popen_flags, runs = [], []
    monkeypatch.setattr(subprocess, "Popen", lambda *a, **kw: popen_flags.append(kw.get("creationflags")))
    clock = Clock()
    state = {"open": True}

    def run(argv, **kw):
        runs.append((argv, kw))
        state["open"] = "--daemon" in argv
        return subprocess.CompletedProcess(argv, 0, "", "")

    monkeypatch.setattr(dc, "port_open", lambda host, port: state["open"])
    monkeypatch.setattr(dc, "build_of", lambda host, port: {} if state["open"] else None)
    assert dc.restart(_record(tmp_path), tmp_path / "aictl.pid", run=run, clock=clock, sleep=clock.sleep)
    for argv, kw in runs:
        assert "creationflags" not in kw  # shares this console; no CREATE_NEW_CONSOLE
        assert not any(str(a).endswith((".bat", ".cmd")) or a == "cmd" for a in argv)
    assert popen_flags == []
    assert not list(tmp_path.glob("*.bat"))


def test_a_windows_daemon_start_uses_the_windowless_spawn(tmp_path, monkeypatch):
    """What the restarted ``serve --daemon`` does on Windows: _start_daemon_windows, CREATE_NO_WINDOW."""
    from aictl import platforms as P

    monkeypatch.setattr(daemon, "IS_WINDOWS", True)
    seen = {}
    monkeypatch.setattr(P.subprocess, "Popen", lambda argv, **kw: seen.update(kw) or types.SimpleNamespace(poll=lambda: None))
    pid_file = tmp_path / "aictl.pid"
    pid_file.write_text("1", encoding="utf-8")
    monkeypatch.setattr(daemon, "pid_alive", lambda pid: False)
    monkeypatch.setattr(daemon, "spawn_detached_windows",
                        lambda argv, log, pid: (pid.write_text("2"), P.spawn_detached_windows(argv, log, pid))[1])
    cfg = types.SimpleNamespace(effective_log_file=lambda: tmp_path / "aictl.log", capture="full")
    daemon._start_daemon(".", "127.0.0.1", 18996, 5.0, True, pid_file, cfg)
    assert seen["creationflags"] & 0x08000000 and not seen["creationflags"] & 0x00000010


def test_the_command_line_of_an_older_daemon_gives_its_start_arguments(home):
    record = dc.parse_serve_argv(
        ["--daemon", "--port", "8485", "-r", "proj", "--headless", "--kusto-table-ingestion=events=inline"], str(home))
    args = record["args"]
    assert args["root"] == str((home / "proj").resolve()) and args["port"] == 8485 and args["headless"]
    assert args["interval"] == 30.0 and args["monitor"] is False and args["kusto_table_ingestion"] == ["events=inline"]
    assert json.loads(json.dumps(record)) == record


def test_a_posix_daemon_is_a_new_interpreter_not_a_fork(tmp_path, monkeypatch):
    """A forked child of a process that opened the Kusto client dies at once on macOS, with an empty log."""
    from aictl import platforms as P

    monkeypatch.setattr(daemon, "IS_WINDOWS", False)
    monkeypatch.setattr(os, "fork", lambda: pytest.fail("no fork: the parent has Kusto client threads"))
    seen = {}

    def popen(argv, **kw):
        seen.update(kw, argv=argv)
        kw["env"] and (tmp_path / "aictl.pid").write_text("7", encoding="utf-8")
        return types.SimpleNamespace(poll=lambda: None)

    monkeypatch.setattr(P.subprocess, "Popen", popen)
    cfg = types.SimpleNamespace(effective_log_file=lambda: tmp_path / "aictl.log", capture="full")
    daemon._start_daemon(".", "127.0.0.1", 18995, 5.0, False, tmp_path / "aictl.pid", cfg, headless=True,
                         receiver=False)
    assert seen["start_new_session"] is True and seen["env"]["AICTL_DAEMON_PID_FILE"] == str(tmp_path / "aictl.pid")
    assert seen["argv"][1:5] == ["-m", "aictl.cli", "daemon", "serve"] and "--daemon" not in seen["argv"]
    parsed = daemon.serve.make_context("serve", seen["argv"][5:]).params
    assert (parsed["port"], parsed["headless"], parsed["receiver"], parsed["include_live_monitor"]) == (
        18995, True, False, False)


def test_multiple_roots_survive_serve_record_and_restart_round_trip(home, monkeypatch):
    root_a = home / "oss"
    root_b = home / "projects"
    root_a.mkdir()
    root_b.mkdir()
    first = _serve(["--root", str(root_a), "--root", str(root_b)], {}, monkeypatch)
    record = dc.read_record(first["pid_file"])
    assert record["args"]["root"] == str(root_a.resolve())
    assert record["args"]["roots"] == [str(root_a.resolve()), str(root_b.resolve())]

    argv = dc.serve_argv(record["args"])
    assert argv.count("--root") == 2
    parsed = dc.parse_serve_argv(argv, str(home))
    assert parsed["args"]["roots"] == [str(root_a.resolve()), str(root_b.resolve())]
    again = _serve(argv[1:], {}, monkeypatch)
    assert again["root"] == first["root"]


def test_monitor_roots_config_default_and_cli_override(home, monkeypatch):
    from aictl.platforms import config_path, load_config

    root_a = home / "oss"
    root_b = home / "projects"
    root_cli = home / "explicit"
    for p in (root_a, root_b, root_cli):
        p.mkdir()
    cfg_file = config_path()
    cfg_file.parent.mkdir(parents=True, exist_ok=True)
    cfg_file.write_text(
        f'[monitor]\nroots = ["{root_a.as_posix()}", "{root_b.as_posix()}"]\n',
        encoding="utf-8",
    )
    cfg = load_config()
    assert cfg.effective_roots() == (root_a.resolve(), root_b.resolve())
    assert cfg.effective_roots((str(root_cli),)) == (root_cli.resolve(),)

    seen = _serve([], {}, monkeypatch)
    record = dc.read_record(seen["pid_file"])
    assert record["args"]["roots"] == [str(root_a.resolve()), str(root_b.resolve())]

    cfg_file.write_text('[monitor]\nroots = "not-a-list"\n', encoding="utf-8")
    with pytest.raises(ValueError, match=r"\[monitor\] roots"):
        load_config()
