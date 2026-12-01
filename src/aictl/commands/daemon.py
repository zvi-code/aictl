# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""CLI commands: serve + monitor + dashboard — daemon commands."""

from __future__ import annotations

import asyncio
import json
import logging
import os
import sys
from pathlib import Path

import click

from ..cli_context import removed_db_option
from ..kusto import (
    INGESTION_ENV,
    TABLE_INGESTION_ENV,
    kusto_settings,
    parse_table_ingestion,
)
from ..monitoring.config import MonitorConfig
from ..monitoring.runtime import MonitorRuntime
from ..orchestrator import start_server
from ..platforms import (
    DAEMON_PID_ENV,
    IS_WINDOWS,
    REMOTE_UPDATE_ENV,
    cursor_home_dir,
    is_aictl_process,
    listening_pids,
    load_config,
    pid_alive,
    spawn_detached_windows,
    terminate_pid,
)

# Seconds between machine snapshots on a reporting node, unless --interval or the config asks for more.
REPORTING_INTERVAL_S = 30.0

# ─── serve ───────────────────────────────────────────────────────────────────


@click.command()
@click.option("-r", "--root", "root_dir", default=".", help="Root directory")
@click.option("--port", type=int, default=None, help="Port to listen on")
@click.option("--host", default=None, help="Host to bind to")
@click.option("--interval", type=float, default=None, help="Refresh interval in seconds")
@click.option("--open/--no-open", "open_browser", default=None, help="Open browser automatically")
@click.option(
    "--monitor/--no-monitor", "include_live_monitor", default=None, help="Enable live runtime monitoring overlay"
)
@click.option("--daemon/--no-daemon", "daemon_mode", default=False, help="Run as background daemon")
@click.option(
    "--headless",
    is_flag=True,
    help="Reporting node: collect and write to the store only; no web UI, no live stream, no 1-second monitor",
)
@click.option(
    "--receiver/--no-receiver",
    default=True,
    help="With --headless: take hook events and OpenTelemetry on the port and store them (default on)",
)
@removed_db_option
@click.option("--kusto-cluster", default=None, help="Serve from this Kusto cluster (URL; http://localhost:8080 for the emulator)")
@click.option("--kusto-database", default=None, help="The Kusto database (default aictl)")
@click.option(
    "--kusto-ingestion",
    type=click.Choice(["auto", "queued", "streaming", "inline"]),
    default=None,
    help="Default ingestion mode (auto: queued on a cluster with inline state tables; inline on the emulator)",
)
@click.option(
    "--kusto-table-ingestion",
    multiple=True,
    metavar="TABLE=MODE",
    help="Override ingestion for a table (queued, streaming or inline); repeat for more tables",
)
@click.option("--stop", is_flag=True, help="Stop a running daemon")
@click.option("--status", "show_status", is_flag=True, help="Show daemon status")
@click.option(
    "--capture",
    type=click.Choice(["full", "metadata", "off"]),
    default=None,
    help="What to store: full (bounded text), metadata (no text), off (memory only, no files)",
)
@click.option(
    "--remote-update/--no-remote-update",
    default=None,
    help="Take update requests from the dashboard or 'aictl update --fleet' (default on; [serve] remote_update)",
)
def serve(
    root_dir,
    port,
    host,
    interval,
    open_browser,
    include_live_monitor,
    kusto_cluster,
    kusto_database,
    kusto_ingestion,
    kusto_table_ingestion,
    daemon_mode,
    headless,
    receiver,
    stop,
    show_status,
    capture,
    remote_update,
):
    """Start a live web dashboard with REST + SSE API.

    With ``--headless`` this machine is a reporting node: it reads session
    files and a machine snapshot and writes them to the store, and starts
    nothing that only a local dashboard reads. The snapshot is taken every
    30 seconds while a tool works and every 3 minutes otherwise, and the
    1-second monitor is off unless ``--monitor`` is given. The port takes
    hook events and OpenTelemetry only (``--no-receiver`` closes it). View the data from
    any machine that runs the dashboard against the same store.
    """
    # Before the options below change it: the environment a restart gives the daemon again.
    start_env = dict(os.environ)
    if remote_update is not None:
        os.environ[REMOTE_UPDATE_ENV] = "1" if remote_update else "0"
    if capture:
        os.environ["AICTL_CAPTURE"] = capture
    # The cluster reaches the daemon process (and every store opened in it) the same way.
    if kusto_cluster:
        os.environ["AICTL_KUSTO_CLUSTER"] = kusto_cluster
    if kusto_database:
        os.environ["AICTL_KUSTO_DATABASE"] = kusto_database
    if kusto_ingestion:
        os.environ[INGESTION_ENV] = kusto_ingestion
    if kusto_table_ingestion:
        try:
            overrides = parse_table_ingestion(os.environ.get(TABLE_INGESTION_ENV, ""))
            overrides.update(parse_table_ingestion(",".join(kusto_table_ingestion)))
        except ValueError as exc:
            raise click.BadParameter(str(exc), param_hint="--kusto-table-ingestion") from exc
        os.environ[TABLE_INGESTION_ENV] = ",".join(f"{table}={mode}" for table, mode in overrides.items())
    try:
        cfg = load_config()
        kusto_settings()
    except ValueError as exc:
        raise click.UsageError(str(exc)) from exc

    # Apply config file defaults, CLI overrides take precedence
    port = port if port is not None else cfg.serve_port
    host = host if host is not None else cfg.serve_host
    if interval is None:
        # A reporting node has no viewer to keep current: session files are read on their
        # own schedule, and the machine snapshot is taken less often.
        interval = max(cfg.serve_interval, REPORTING_INTERVAL_S) if headless else cfg.serve_interval
    open_browser = open_browser if open_browser is not None else cfg.serve_open_browser
    if include_live_monitor is None:
        # The one-second process, network and file sampling is for a live view; a
        # reporting node runs it only when --monitor asks for it.
        include_live_monitor = False if headless else cfg.serve_monitor

    # Warn if AICTL_PORT is set but doesn't match the effective port
    env_port = _env_port()
    if env_port is not None and port != env_port:
        click.secho(
            f"Warning: AICTL_PORT={env_port} but serving on port {port}. OTel tools will send to port {env_port}.",
            fg="yellow",
            err=True,
        )

    pid_file = cfg.effective_pid_file()

    if show_status:
        _show_daemon_status(pid_file, host, port)
        return

    if stop:
        _stop_daemon(pid_file, port)
        return

    # Before anything starts: an incompatible stored layout is migrated or reset only on an
    # explicit yes here, or by the command the message names.
    _check_store_layout(cfg, interactive=not headless and sys.stdin is not None and sys.stdin.isatty())

    if not os.environ.get(DAEMON_PID_ENV):
        # A daemon started on Windows runs this again, detached: its parent wrote the record.
        _write_start_record(
            pid_file, start_env, daemon_mode=daemon_mode, root_dir=root_dir, port=port, host=host,
            interval=interval, monitor=include_live_monitor, headless=headless, receiver=receiver, capture=capture,
            kusto_cluster=kusto_cluster, kusto_database=kusto_database, kusto_ingestion=kusto_ingestion,
            kusto_table_ingestion=kusto_table_ingestion, remote_update=remote_update,
        )

    if daemon_mode:
        _start_daemon(
            root_dir,
            host,
            port,
            interval,
            include_live_monitor,
            pid_file,
            cfg,
            headless=headless,
            receiver=receiver,
        )
        return

    # Foreground mode
    root = Path(root_dir).resolve()
    own_pid_file = os.environ.pop(DAEMON_PID_ENV, "")
    if own_pid_file:
        Path(own_pid_file).write_text(str(os.getpid()), encoding="utf-8")
    from ..state_file import RestartStateError
    from ..stores.kusto.layout import StoreLayoutError

    try:
        if headless:
            from ..orchestrator import start_collector

            start_collector(
                root,
                interval=interval,
                include_live_monitor=include_live_monitor,
                receive_at=(host, port) if receiver else None,
            )
        else:
            start_server(
                root,
                host=host,
                port=port,
                interval=interval,
                open_browser=open_browser,
                include_live_monitor=include_live_monitor,
            )
    except (StoreLayoutError, RestartStateError) as exc:
        raise click.ClickException(str(exc)) from exc
    # Don't join live monitor workers after a clean shutdown. Startup failures
    # must propagate to the caller, not exit successfully from a finally block.
    os._exit(0)


def _write_start_record(pid_file: Path, start_env, *, daemon_mode, root_dir, port, host, interval, monitor,
                        headless, receiver, capture, kusto_cluster, kusto_database, kusto_ingestion,
                        kusto_table_ingestion, remote_update) -> None:
    """What ``aictl daemon restart`` and ``aictl update`` start again: the effective options and the environment."""
    from ..daemon_control import write_record

    args = {
        "root": str(Path(root_dir).resolve()), "port": port, "host": host, "interval": interval,
        "monitor": bool(monitor), "headless": bool(headless), "receiver": bool(receiver), "capture": capture,
        "kusto_cluster": kusto_cluster, "kusto_database": kusto_database, "kusto_ingestion": kusto_ingestion,
        "kusto_table_ingestion": list(kusto_table_ingestion or ()), "remote_update": remote_update,
    }
    try:
        write_record(pid_file, args, start_env, mode="daemon" if daemon_mode else "foreground")
    except OSError as exc:
        click.secho(f"Warning: the start record was not written ({exc}); 'aictl daemon restart' cannot use it.",
                    fg="yellow", err=True)


def _check_store_layout(cfg, *, interactive: bool, echo=click.echo, confirm=click.confirm) -> None:
    """Stop before serving on a stored layout this aictl must not write to, or ask what to do.

    Interactive (a terminal, not --headless): offer the reset and continue after it. Not
    interactive, or the answer is no: exit non-zero with the message and the command to run.
    Data written by a newer aictl is never deleted from here.
    """
    settings = kusto_settings()
    if settings is None or cfg.capture == "off":
        return
    from ..stores.base import StoreError
    from ..stores.kusto import layout as L
    from ..stores.kusto.client import KustoClientFactory
    from ..stores.kusto.schema import SHARED, check_layout
    from .admin import confirm_and_reset

    try:
        state = check_layout(KustoClientFactory.client(settings), settings.database, settings.node_id)
    except StoreError as exc:
        logging.getLogger(__name__).debug("Layout check before start failed: %s", exc)
        return  # opening the store reports it
    verdict = state.verdict
    if verdict in L.COMPATIBLE:
        return
    text = str(state.error(settings.cluster, settings.database))
    if not interactive or verdict == L.NEWER:
        raise click.ClickException(text)
    echo(text, err=True)
    try:
        if confirm_and_reset(settings, yes=False, echo=lambda line: echo(line, err=True),
                             confirm=lambda text, **kw: confirm(text, err=True, **kw)):
            return
    except StoreError as exc:
        raise click.ClickException(str(exc)) from exc
    raise click.ClickException("Not reset. The stored data was left as it is. Run: aictl db reset"
                               + ("" if state.mode == SHARED else f" --node {settings.node_id}")
                               + L.target_options(settings.cluster, settings.database))


def _env_port() -> int | None:
    """Parse the AICTL_PORT env var; None when unset or not an integer.

    Mirrors the guard in ``integrations._default_port``: a bad value
    (e.g. ``AICTL_PORT=none``) must never crash ``aictl serve``.
    """
    raw = os.environ.get("AICTL_PORT", "")
    if not raw:
        return None
    try:
        return int(raw)
    except ValueError:
        return None


def _start_daemon(
    root_dir, host, port, interval, include_live_monitor, pid_file, cfg, *, headless=False,
    receiver=True,
):
    """Fork to background and run the server (or headless collector)."""

    # Kill existing daemon on the same port before starting
    if pid_file.is_file():
        try:
            old_pid = int(pid_file.read_text(encoding="utf-8").strip())
            if pid_alive(old_pid) and is_aictl_process(old_pid):
                click.echo(f"  killing old daemon (PID {old_pid})")
                terminate_pid(old_pid)
                # Wait briefly for clean shutdown
                import time

                for _ in range(50):
                    if not pid_alive(old_pid):
                        break
                    time.sleep(0.1)
        except (OSError, ValueError):
            pass
        pid_file.unlink(missing_ok=True)

    log_file = cfg.effective_log_file()
    pid_file.parent.mkdir(parents=True, exist_ok=True)
    log_file.parent.mkdir(parents=True, exist_ok=True)

    if IS_WINDOWS:
        _start_daemon_windows(
            root_dir, host, port, interval, include_live_monitor, pid_file, log_file,
            headless=headless, receiver=receiver,
        )
        return

    # Double-fork to detach from terminal
    pid = os.fork()
    if pid > 0:
        # Parent — wait briefly to confirm child started
        click.echo(f"  aictl daemon starting (PID {pid})")
        if headless:
            click.echo("  reporting node (no web UI) — view from a machine that runs the dashboard")
        else:
            click.echo(f"  dashboard at http://{host}:{port}")
        click.echo(f"  log: {log_file}")
        click.echo(f"  pid: {pid_file}")
        click.echo("  stop: aictl serve --stop")
        return

    # Child — detach
    os.setsid()
    pid2 = os.fork()
    if pid2 > 0:
        os._exit(0)

    # Grandchild — daemon process
    sys.stdin.close()
    # capture=off keeps nothing on disk, including the daemon's log.
    log_fd = open(os.devnull if cfg.capture == "off" else log_file, "a", encoding="utf-8")
    os.dup2(log_fd.fileno(), sys.stdout.fileno())
    os.dup2(log_fd.fileno(), sys.stderr.fileno())

    # Write PID
    pid_file.write_text(str(os.getpid()), encoding="utf-8")

    # Run server (or headless collector)
    try:
        root = Path(root_dir).resolve()
        if headless:
            from ..orchestrator import start_collector

            start_collector(
                root,
                interval=interval,
                include_live_monitor=include_live_monitor,
                receive_at=(host, port) if receiver else None,
            )
        else:
            from ..orchestrator import start_server

            start_server(
                root,
                host=host,
                port=port,
                interval=interval,
                open_browser=False,
                include_live_monitor=include_live_monitor,
            )
    finally:
        pid_file.unlink(missing_ok=True)


def _start_daemon_windows(
    root_dir, host, port, interval, include_live_monitor, pid_file, log_file, *, headless=False,
    receiver=True,
):
    """Windows has no fork: start ``aictl daemon serve`` again as a background process."""
    import time

    argv = [sys.executable, "-m", "aictl.cli", "daemon", "serve", "--root", str(Path(root_dir).resolve())]
    argv += ["--port", str(port), "--host", host, "--interval", str(interval), "--no-open"]
    argv.append("--monitor" if include_live_monitor else "--no-monitor")
    if headless:
        argv.append("--headless")
        if not receiver:
            argv.append("--no-receiver")
    proc = spawn_detached_windows(argv, log_file, pid_file)
    for _ in range(100):
        if pid_file.is_file() or proc.poll() is not None:
            break
        time.sleep(0.1)
    if not pid_file.is_file():
        raise click.ClickException(f"aictl daemon did not start; see {log_file}")
    click.echo(f"  aictl daemon starting (PID {pid_file.read_text(encoding='utf-8').strip()})")
    if headless:
        click.echo("  reporting node (no web UI) — view from a machine that runs the dashboard")
    else:
        click.echo(f"  dashboard at http://{host}:{port}")
    click.echo(f"  log: {log_file}")
    click.echo(f"  pid: {pid_file}")
    click.echo("  stop: aictl daemon serve --stop")


def _port_servers(port: int | None) -> list[int]:
    """aictl processes that listen on *port*. A server in the foreground has no PID file."""
    if port is None:
        return []
    return [pid for pid in listening_pids(port) if pid != os.getpid() and is_aictl_process(pid)]


def _stop_daemon(pid_file: Path, port: int | None = None):
    """Stop the daemon in the PID file and any aictl server that listens on *port*."""
    stopped: list[int] = []
    if pid_file.is_file():
        try:
            pid = int(pid_file.read_text(encoding="utf-8").strip())
        except ValueError:
            click.echo("Invalid PID file.")
        else:
            if pid_alive(pid) and is_aictl_process(pid) and terminate_pid(pid):
                stopped.append(pid)
            else:
                click.echo("Daemon not running (stale PID file removed).")
        pid_file.unlink(missing_ok=True)
    elif port is None:
        click.echo("No daemon running (no PID file).")
    for pid in _port_servers(port):
        if pid not in stopped and terminate_pid(pid):
            stopped.append(pid)
    for pid in stopped:
        click.echo(f"Stopped daemon (PID {pid}).")
    if not stopped and port is not None:
        click.echo(f"No aictl server is running on port {port}.")


def _show_daemon_status(pid_file: Path, host: str, port: int):
    """Show whether a daemon or a server in the foreground is running."""
    running = None
    if pid_file.is_file():
        try:
            pid = int(pid_file.read_text(encoding="utf-8").strip())
        except ValueError:
            click.echo("Invalid PID file.")
            return
        if pid_alive(pid) and is_aictl_process(pid):
            running = pid
        else:
            click.echo("Daemon not running (stale PID file).")
            pid_file.unlink(missing_ok=True)
    if running is not None:
        click.secho(f"Daemon running (PID {running})", fg="green")
        click.echo(f"  dashboard: http://{host}:{port}")
        click.echo(f"  pid file:  {pid_file}")
        return
    found = _port_servers(port)
    if found:
        click.secho(f"Server running in the foreground (PID {found[0]})", fg="green")
        click.echo(f"  dashboard: http://{host}:{port}")
    elif not pid_file.exists():
        click.echo("No daemon running.")


# ─── monitor ─────────────────────────────────────────────────────────────────


@click.group()
def monitor():
    """Passive live observability for AI tool usage."""


@monitor.command("live")
@click.option("-r", "--root", "root_dir", default=".", help="Workspace root")
@click.option("--interval", type=float, default=1.0, help="Refresh interval in seconds")
@click.option("--duration", type=float, default=None, help="Optional total runtime in seconds")
@click.option("--once", is_flag=True, help="Capture briefly and print a single snapshot")
@click.option("--json", "as_json", is_flag=True, help="Emit JSON snapshots instead of text")
@click.option("--no-files", is_flag=True, help="Disable filesystem activity monitoring")
@click.option("--no-telemetry", is_flag=True, help="Disable structured telemetry scanning")
@click.option("--debug-network", is_flag=True, help="Log nettop samples and PID resolution for debugging")
def live(root_dir, interval, duration, once, as_json, no_files, no_telemetry, debug_network):
    """Run the live monitor."""

    if debug_network:
        logging.basicConfig(level=logging.INFO, format="%(name)s: %(message)s")

    config = MonitorConfig.for_root(
        Path(root_dir).resolve(),
        sample_interval=interval,
        refresh_interval=interval,
        process_interval=interval,
        network_interval=interval,
        telemetry_interval=max(interval * 5, 5.0),
        filesystem_enabled=not no_files,
        telemetry_enabled=not no_telemetry,
        json_output=as_json,
        once=once,
        duration_seconds=duration,
        debug_network=debug_network,
    )
    runtime = MonitorRuntime(config)
    try:
        raise SystemExit(asyncio.run(runtime.run_live()))
    except KeyboardInterrupt:
        raise SystemExit(130)


@monitor.command("doctor")
@click.option("-r", "--root", "root_dir", default=".", help="Workspace root")
@click.option("--json", "as_json", is_flag=True, help="Emit JSON instead of human output")
@click.option("--sample-seconds", type=float, default=2.0, help="How long to warm up collectors")
def doctor(root_dir, as_json, sample_seconds):
    """Show platform adapters, paths, and a short sample snapshot."""

    config = MonitorConfig.for_root(
        Path(root_dir).resolve(),
        sample_interval=1.0,
        refresh_interval=1.0,
        process_interval=1.0,
        network_interval=1.0,
        telemetry_interval=5.0,
        json_output=as_json,
        once=True,
    )
    runtime = MonitorRuntime(config)
    snapshot = asyncio.run(runtime.snapshot_after(max(sample_seconds, 1.0)))
    payload = {
        "platform": snapshot.platform,
        "workspace_paths": snapshot.workspace_paths,
        "state_paths": snapshot.state_paths,
        "collectors": runtime.collector_plan().names,
        "diagnostics": snapshot.diagnostics,
        "tools": snapshot.tools,
        "ingesters": _ingesters_status(),
    }

    if as_json:
        click.echo(json.dumps(payload, indent=2))
        return

    click.echo(f"Platform: {payload['platform']}")
    click.echo(f"Workspace: {', '.join(payload['workspace_paths'])}")
    click.echo("Collectors:")
    for collector_name in payload["collectors"]:
        click.echo(f"  {collector_name}")
    click.echo("State paths:")
    for state_path in payload["state_paths"]:
        click.echo(f"  {state_path}")
    click.echo("")
    click.echo("Diagnostics:")
    if not payload["diagnostics"]:
        click.echo("  (no collector status yet)")
    else:
        for name, diagnostic in payload["diagnostics"].items():
            click.echo(
                f"  {name}: {diagnostic.get('status', 'unknown')} [{diagnostic.get('mode', 'unknown')}]"
                f" - {diagnostic.get('detail', '')}"
            )
    if payload["tools"]:
        click.echo("")
        click.echo("Detected tools:")
        for tool in payload["tools"]:
            click.echo(f"  {tool['label']}: {tool['pid_count']} pid(s), confidence {tool['confidence']:.2f}")

    ingesters = payload.get("ingesters") or []
    if ingesters:
        click.echo("")
        click.echo("Ingesters:")
        for entry in ingesters:
            status = entry.get("status", "unknown")
            detail = entry.get("detail", "")
            click.echo(f"  {entry['name']}: {status} — {detail}")


def _ingesters_status() -> list[dict[str, str]]:
    """Return a brief health entry for each optional per-tool ingester.

    Reports the Cursor ``conversations.db`` ingester (Slice 3.3) and
    the Copilot CLI ``session-store.db`` ingester (Slice 3.2). Extend
    this list as other ingesters land.
    """
    entries: list[dict[str, str]] = []

    cursor_db = cursor_home_dir() / "conversations.db"
    if cursor_db.exists():
        cursor_status = "available"
        cursor_detail = f"source present at {cursor_db}"
    else:
        cursor_status = "idle"
        cursor_detail = f"no source at {cursor_db}"
    entries.append(
        {
            "name": "cursor:conversations",
            "status": cursor_status,
            "detail": cursor_detail,
        }
    )

    from ..dashboard.ingester_runner import ingester_status_for_doctor

    for entry in ingester_status_for_doctor():
        last_ts = entry.get("last_poll_ts") or 0.0
        if entry.get("enabled") and last_ts:
            status = "available"
            detail = (
                f"source present at {entry['source_path']};"
                f" last poll {last_ts:.0f} ("
                f"{entry.get('rows_ingested_total', 0)} rows ingested)"
            )
        elif entry.get("enabled"):
            status = "available"
            detail = f"source present at {entry['source_path']}; awaiting first poll"
        else:
            status = "idle"
            detail = f"no source at {entry['source_path']}"
        entries.append(
            {
                "name": f"copilot:{entry['name']}",
                "status": status,
                "detail": detail,
            }
        )

    return entries


# ─── dashboard ───────────────────────────────────────────────────────────────


@click.command()
@click.option("-r", "--root", "root_dir", default=".", help="Root directory")
@click.option("--interval", type=float, default=5.0, help="Refresh interval in seconds (default: 5)")
@click.option(
    "--monitor/--no-monitor", "include_live_monitor", default=True, help="Enable live runtime monitoring overlay"
)
@click.option("--port", type=int, default=None, help="Port of running aictl serve (auto-detect if not set)")
@click.option("--host", default=None, help="Host of running aictl serve")
def dashboard(root_dir, interval, include_live_monitor, port, host):
    """Launch a live terminal dashboard showing AI tool resources.

    Automatically connects to a running 'aictl serve' instance for
    richer data (stored history, persistent sessions, events).
    Falls back to standalone collection if no server is running.
    """
    cfg = load_config()
    root = Path(root_dir).resolve()

    server_host = host or cfg.serve_host
    server_port = port or cfg.serve_port

    try:
        from ..dashboard.tui import run_dashboard
    except ImportError:
        click.secho(
            "The dashboard requires the 'textual' package.\nInstall it with:  pip install textual",
            fg="red",
        )
        raise SystemExit(1)

    run_dashboard(
        root,
        interval=interval,
        include_live_monitor=include_live_monitor,
        server_host=server_host,
        server_port=server_port,
    )
