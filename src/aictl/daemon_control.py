# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""Restart the daemon with the arguments it was started with.

``aictl daemon serve`` writes its start record next to the pid file: the effective options and the
aictl environment variables that change what it does. ``aictl daemon restart`` and ``aictl update``
stop the daemon and start it again from that record, in a new process, so the new code runs.

This module imports only the standard library and ``platforms``: ``aictl update`` uses it while
it may install packages, and on Windows a package this process has loaded cannot be replaced.
"""

from __future__ import annotations

import json
import os
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
from collections.abc import Callable, Mapping
from pathlib import Path

RECORD_VERSION = 1
# The environment variables that change what a daemon does. A restart sets exactly these as they
# were at the start and leaves out the ones that were not set. A guard test checks that every AICTL_
# variable the code reads is listed here or in NOT_DAEMON_ENV.
DAEMON_ENV = (
    "AICTL_PORT",
    "AICTL_NODE_ID",
    "AICTL_CAPTURE",
    "AICTL_KUSTO_CLUSTER",
    "AICTL_KUSTO_DATABASE",
    "AICTL_KUSTO_AUTH",
    "AICTL_KUSTO_INGESTION",
    "AICTL_KUSTO_TABLE_INGESTION",
    "AICTL_KUSTO_ARM_RESOURCE_ID",
    "AICTL_KUSTO_LIVE_PROBE_MEMORY_MIB",
    "AICTL_CURSOR_INGESTER",
    "AICTL_REMOTE_UPDATE",
)
# Read by aictl, but not a daemon setting: install, test, hook and child-process plumbing. The index
# URL can hold credentials and is never written to the record.
NOT_DAEMON_ENV = (
    "AICTL_INDEX_URL", "AICTL_DAEMON_PID_FILE", "AICTL_REINSTALL_FROM", "AICTL_PACKAGE_SOURCE", "AICTL_VENV",
    "AICTL_ASSUME_YES", "AICTL_RECORD_KUSTO", "AICTL_PARITY_DB", "AICTL_MODEL", "AICTL_NOTE", "AICTL_TAIL",
    "AICTL_IDENTITY", "AICTL_OWNER_MARKER", "AICTL_ENV_BEGIN", "AICTL_ENV_END", "AICTL_ENV_SOURCE_BLOCK",
    "AICTL_SNAPSHOT__", "AICTL_RESTART_LOG",
    # Not a variable: the offline page's placeholder for the version (http_assets.py).
    "AICTL_VERSION",
)
# How long a stopped daemon may take to let go of its port, and a new one to answer on it.
STOP_WAIT_S = 30.0
START_WAIT_S = 180.0
POLL_S = 0.25


def record_path(pid_file: Path) -> Path:
    """``aictl.pid`` → ``aictl.start.json``, in the same folder."""
    return pid_file.with_name(pid_file.stem + ".start.json")


def daemon_env(environ: Mapping[str, str]) -> dict[str, str]:
    return {name: environ[name] for name in DAEMON_ENV if environ.get(name)}


def write_record(pid_file: Path, args: dict, env: Mapping[str, str], *, mode: str) -> Path:
    path = record_path(pid_file)
    record = {"record_version": RECORD_VERSION, "written_at": time.time(), "mode": mode,
              "args": args, "env": daemon_env(env)}
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(record, indent=2), encoding="utf-8")
    os.replace(tmp, path)
    return path


def read_record(pid_file: Path) -> dict | None:
    try:
        record = json.loads(record_path(pid_file).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return record if isinstance(record, dict) and isinstance(record.get("args"), dict) else None


def serve_argv(args: dict) -> list[str]:
    """The ``aictl daemon serve --daemon`` options that give a daemon these start arguments."""
    raw_roots = [str(r) for r in (args.get("roots") or ()) if r]
    roots = raw_roots or [str(args["root"])]
    argv = ["--daemon"]
    for root in roots:
        argv += ["--root", root]
    argv += ["--port", str(args["port"]), "--host", str(args["host"]),
             "--interval", repr(float(args["interval"])), "--no-open",
             "--monitor" if args.get("monitor") else "--no-monitor"]
    if args.get("headless"):
        argv.append("--headless")
    argv.append("--receiver" if args.get("receiver", True) else "--no-receiver")
    for option in ("capture", "kusto_cluster", "kusto_database", "kusto_ingestion"):
        if args.get(option):
            argv += ["--" + option.replace("_", "-"), str(args[option])]
    for spec in args.get("kusto_table_ingestion") or ():
        argv += ["--kusto-table-ingestion", str(spec)]
    if args.get("remote_update") is not None:
        argv.append("--remote-update" if args["remote_update"] else "--no-remote-update")
    return argv


def aictl_argv(*args: str) -> list[str]:
    """Run aictl in a new interpreter of this environment, so the code on disk now is what runs."""
    return [sys.executable, "-m", "aictl.cli", *args]


CREATE_NEW_PROCESS_GROUP = 0x00000200
CREATE_NO_WINDOW = 0x08000000


def spawn_background(argv: list[str], log_file: Path) -> subprocess.Popen:
    """Start *argv* in the background with its output in *log_file*: its own session (POSIX), no window (Windows).

    Not ``platforms.spawn_detached_windows``: that marks the child as a daemon (AICTL_DAEMON_PID_FILE), which
    would keep the restarted daemon from writing its start record.
    """
    from .platforms import DAEMON_PID_ENV, IS_WINDOWS

    env = {name: value for name, value in os.environ.items() if name != DAEMON_PID_ENV}
    env["PYTHONUTF8"] = "1"
    log_file.parent.mkdir(parents=True, exist_ok=True)
    with open(log_file, "ab") as log:
        if IS_WINDOWS:
            return subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT, env=env,
                                    close_fds=True, creationflags=CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW)
        return subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT, env=env,
                                close_fds=True, start_new_session=True)


def restart_env(record: dict, environ: Mapping[str, str]) -> dict[str, str]:
    env = {name: value for name, value in environ.items() if name not in DAEMON_ENV}
    env.update({name: str(value) for name, value in (record.get("env") or {}).items() if name in DAEMON_ENV})
    return env


def _local(host: str) -> str:
    return "127.0.0.1" if host in ("", "0.0.0.0", "::", "[::]") else host


def port_open(host: str, port: int) -> bool:
    try:
        with socket.create_connection((_local(host), int(port)), timeout=1.0):
            return True
    except OSError:
        return False


def build_of(host: str, port: int) -> dict | None:
    """The build a dashboard on *port* reports (``/api/live/capabilities``), or None when none answers."""
    try:
        with urllib.request.urlopen(f"http://{_local(host)}:{int(port)}/api/live/capabilities", timeout=3) as answer:
            data = json.loads(answer.read().decode("utf-8"))
    except (OSError, ValueError, urllib.error.URLError):
        return None
    build = data.get("build") if isinstance(data, dict) else None
    return build if isinstance(build, dict) else {}


def answers(args: dict, pid_file: Path, expect_commit: str | None) -> bool:
    """Whether the new daemon is up: its dashboard reports the expected commit, or its port or pid shows."""
    if not args.get("headless"):
        build = build_of(args["host"], args["port"])
        if build is None:
            return False
        return expect_commit is None or build.get("commit") in (None, expect_commit)
    if args.get("receiver", True):
        return port_open(args["host"], args["port"])
    return pid_file.is_file()


def running(record: dict, pid_file: Path) -> bool:
    args = record["args"]
    if not args.get("headless") or args.get("receiver", True):
        if port_open(args["host"], args["port"]):
            return True
    return pid_file.is_file()


Runner = Callable[..., subprocess.CompletedProcess]


def stop(record: dict, pid_file: Path, *, run: Runner = subprocess.run, clock=time.monotonic, sleep=time.sleep,
         wait_s: float = STOP_WAIT_S) -> bool:
    """Stop the daemon of *record* with ``aictl daemon serve --stop`` and wait until its port is free."""
    args = record["args"]
    run(aictl_argv("daemon", "serve", "--stop", "--port", str(args["port"])), capture_output=True, text=True,
        env=restart_env(record, os.environ), check=False)
    deadline = clock() + wait_s
    while clock() < deadline:
        free = not port_open(args["host"], args["port"]) if not args.get("headless") or args.get("receiver", True) else True
        if free and not pid_file.is_file():
            return True
        sleep(POLL_S)
    return False


def start(record: dict, *, run: Runner = subprocess.run) -> subprocess.CompletedProcess:
    """Start the daemon of *record*: ``aictl daemon serve --daemon`` starts it in a new interpreter, in its own
    session (POSIX) or with no window (Windows)."""
    return run(aictl_argv("daemon", "serve", *serve_argv(record["args"])), capture_output=True, text=True,
               env=restart_env(record, os.environ), check=False)


def wait_until_up(record: dict, pid_file: Path, expect_commit: str | None, *, clock=time.monotonic, sleep=time.sleep,
                  wait_s: float = START_WAIT_S) -> bool:
    deadline = clock() + wait_s
    while clock() < deadline:
        if answers(record["args"], pid_file, expect_commit):
            return True
        sleep(POLL_S)
    return False


def url_of(args: dict) -> str:
    return f"http://{_local(args['host'])}:{args['port']}"


def restart(record: dict, pid_file: Path, *, expect_commit: str | None = None, echo=print,
            run: Runner = subprocess.run, clock=time.monotonic, sleep=time.sleep,
            stop_wait_s: float = STOP_WAIT_S, start_wait_s: float = START_WAIT_S) -> bool:
    """Stop the daemon of *record*, start it again with the same arguments, and wait until it answers."""
    args = record["args"]
    if not stop(record, pid_file, run=run, clock=clock, sleep=sleep, wait_s=stop_wait_s):
        echo(f"The daemon on port {args['port']} did not stop within {stop_wait_s:.0f} s.")
        return False
    started = start(record, run=run)
    if started.returncode != 0:
        echo((started.stdout or "") + (started.stderr or ""))
        return False
    if not wait_until_up(record, pid_file, expect_commit, clock=clock, sleep=sleep, wait_s=start_wait_s):
        echo(f"The daemon did not answer on port {args['port']} within {start_wait_s:.0f} s.")
        return False
    return True


def record_from_process(pid_file: Path, port: int | None) -> dict | None:
    """The start record of a daemon an older aictl started (it wrote none): from its command line.

    Read with psutil from the process in the pid file, or the aictl process that listens on *port*.
    Its environment is read when the system allows it; otherwise this shell's is used.
    """
    try:
        import psutil
    except ImportError:
        return None
    pids: list[int] = []
    try:
        pids.append(int(pid_file.read_text(encoding="utf-8").strip()))
    except (OSError, ValueError):
        pass
    if port is not None:
        from .platforms import listening_pids

        pids += listening_pids(port)
    for pid in pids:
        try:
            proc = psutil.Process(pid)
            argv = proc.cmdline()
            cwd = proc.cwd()
        except (psutil.Error, OSError):
            continue
        if "serve" not in argv or not any("aictl" in part.lower() for part in argv):
            continue
        try:
            env = daemon_env(proc.environ())
        except (psutil.Error, OSError):
            env = daemon_env(os.environ)
        record = parse_serve_argv(argv[argv.index("serve") + 1:], cwd)
        record["env"] = env
        return record
    return None


def parse_serve_argv(argv: list[str], cwd: str) -> dict:
    """Start arguments from a ``serve`` command line, with the configured defaults for what it leaves out."""
    from .platforms import load_config

    cfg = load_config()
    cli_roots: list[str] = []
    args: dict = {"root": ".", "roots": [], "port": cfg.serve_port, "host": cfg.serve_host, "interval": None,
                  "monitor": None, "headless": False, "receiver": True, "capture": None, "kusto_cluster": None,
                  "kusto_database": None, "kusto_ingestion": None, "kusto_table_ingestion": [], "remote_update": None}
    names = {"--port": "port", "--host": "host", "--interval": "interval",
             "--capture": "capture", "--kusto-cluster": "kusto_cluster", "--kusto-database": "kusto_database",
             "--kusto-ingestion": "kusto_ingestion"}
    flags = {"--monitor": ("monitor", True), "--no-monitor": ("monitor", False), "--headless": ("headless", True),
             "--receiver": ("receiver", True), "--no-receiver": ("receiver", False),
             "--remote-update": ("remote_update", True), "--no-remote-update": ("remote_update", False)}
    i = 0
    while i < len(argv):
        part = argv[i]
        name, _, inline = part.partition("=")
        if name in names or name in ("-r", "--root", "--kusto-table-ingestion"):
            value = inline if inline else (argv[i + 1] if i + 1 < len(argv) else "")
            i += 0 if inline else 1
            if name == "--kusto-table-ingestion":
                args["kusto_table_ingestion"].append(value)
            elif name in ("-r", "--root"):
                if value:
                    cli_roots.append(value)
            else:
                args[names[name]] = value
        elif part in flags:
            key, value = flags[part]
            args[key] = value
        i += 1
    if cli_roots:
        resolved = [str((Path(cwd) / r).expanduser().resolve()) for r in cli_roots]
    else:
        resolved = [str(p) for p in cfg.effective_roots(cwd=Path(cwd))]
    deduped = list(dict.fromkeys(resolved))
    args["root"] = deduped[0]
    args["roots"] = deduped
    args["port"] = int(args["port"])
    if args["interval"] is None:
        args["interval"] = max(cfg.serve_interval, 30.0) if args["headless"] else cfg.serve_interval
    args["interval"] = float(args["interval"])
    if args["monitor"] is None:
        args["monitor"] = False if args["headless"] else cfg.serve_monitor
    return {"record_version": RECORD_VERSION, "mode": "daemon", "args": args, "env": {}}
