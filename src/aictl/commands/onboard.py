# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""Single-command machine onboarding: config, hooks/OTel, Kusto DB + schema, and daemon launch."""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path
from typing import Any

import click

from ..kusto import AUTH_MODES, KustoSettings, engine_url
from ..platforms import (
    IS_WINDOWS,
    config_path,
    load_config,
    update_config_settings,
)
from ..stores.base import StoreError
from ..stores.kusto import layout as L
from ..stores.kusto.client import KustoClientFactory
from ..stores.kusto.provisioning import ensure_database
from ..stores.kusto.schema import ensure_schema
from ..utils import WriteGuard
from .integrations import EXIT_NEEDS_YOU, NEEDS_YOU, _default_port, _report_needs_you, enable_all_integrations


def _normalize_roots(root_dirs: tuple[str, ...]) -> list[str]:
    out: list[str] = []
    seen: set[str] = set()
    for raw in root_dirs:
        if not raw.strip():
            continue
        p = Path(raw).expanduser().resolve()
        text = str(p).replace("\\", "/") if IS_WINDOWS else str(p)
        key = os.path.normcase(text)
        if key not in seen:
            seen.add(key)
            out.append(text)
    return out


def _start_daemon_process(
    *,
    port: int,
    headless: bool,
    kusto_cluster: str | None,
    kusto_database: str | None,
    roots: list[str],
) -> tuple[bool, str]:
    """Start (or restart) ``aictl daemon serve --daemon`` using the current Python/aictl executable."""
    # Stop any existing aictl daemon on this port so re-running onboard is cleanly idempotent.
    subprocess.run(
        [sys.executable, "-m", "aictl", "daemon", "serve", "--stop", "--port", str(port)],
        capture_output=True, text=True, timeout=30, check=False,
    )
    cmd = [sys.executable, "-m", "aictl", "daemon", "serve", "--daemon", "--port", str(port)]
    if headless:
        cmd.append("--headless")
    if kusto_cluster:
        cmd.extend(["--kusto-cluster", kusto_cluster])
    if kusto_database:
        cmd.extend(["--kusto-database", kusto_database])
    for r in roots:
        cmd.extend(["--root", r])
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=60, check=False)
    except (OSError, subprocess.SubprocessError) as exc:
        return False, str(exc)
    output = (proc.stdout or "") + (proc.stderr or "")
    return proc.returncode == 0, output.strip()


@click.command("onboard")
@click.option(
    "--kusto-cluster",
    default=None,
    help="Kusto cluster URL (engine or ingest- URL, or http://localhost:8080 for emulator).",
)
@click.option(
    "--kusto-database",
    default=None,
    help="Kusto database name (defaults to configured database or 'aictl').",
)
@click.option(
    "--kusto-auth",
    type=click.Choice(AUTH_MODES),
    default=None,
    help="Kusto auth mode (auto uses azcli on remote clusters and none on localhost).",
)
@click.option(
    "--kusto-ingestion",
    type=click.Choice(["auto", "queued", "streaming", "inline"]),
    default=None,
    help="Default Kusto ingestion mode (default: auto).",
)
@click.option(
    "-r", "--root", "root_dirs", multiple=True,
    help="Workspace root directory to persist in [monitor] roots (repeatable).",
)
@click.option("--resource-group", default=None, help="Azure resource group (optional hint for ADX DB auto-creation).")
@click.option("--subscription", default=None, help="Azure subscription ID/name (optional hint for ADX DB auto-creation).")
@click.option("--location", default=None, help="Azure region (optional hint for ADX DB auto-creation).")
@click.option("--emulator-persist", default=None, help="Container mount path (e.g. /kustodata/dbs) for persistent emulator DBs.")
@click.option("--fabric-workspace-id", default=None, help="Fabric workspace GUID for automatic Fabric KQL DB creation.")
@click.option("--fabric-eventhouse-id", default=None, help="Parent Fabric Eventhouse item GUID (optional).")
@click.option(
    "--create-db/--no-create-db",
    default=True,
    help="Create the Kusto database automatically using the cluster's supported method if it does not exist yet.",
)
@click.option(
    "--enable/--no-enable",
    "enable_integrations",
    default=True,
    help="Enable hooks, OpenTelemetry, and VS Code agent integrations (default: on).",
)
@click.option(
    "--start/--no-start",
    "start_daemon",
    default=True,
    help="Start the background aictl daemon after onboarding (default: on).",
)
@click.option("--headless", is_flag=True, help="Start daemon in headless reporting-only mode (no browser/UI).")
@click.option("--port", type=int, default=None, help="Port for hooks, OTel, and dashboard (default: 8484).")
@click.option("--capture", type=click.Choice(["full", "metadata", "off"]), default=None, help="Stored content capture mode.")
@click.option("--dry-run", is_flag=True, help="Preview all actions without modifying config, integrations, Kusto, or processes.")
@click.option("--force", is_flag=True, help="Overwrite corrupted tool settings.json files during integration setup.")
@click.option("--replace-disabled", is_flag=True, help="Re-register Copilot hooks even if previously disabled by rename.")
def onboard(
    kusto_cluster: str | None,
    kusto_database: str | None,
    kusto_auth: str | None,
    kusto_ingestion: str | None,
    root_dirs: tuple[str, ...],
    resource_group: str | None,
    subscription: str | None,
    location: str | None,
    emulator_persist: str | None,
    fabric_workspace_id: str | None,
    fabric_eventhouse_id: str | None,
    create_db: bool,
    enable_integrations: bool,
    start_daemon: bool,
    headless: bool,
    port: int | None,
    capture: str | None,
    dry_run: bool,
    force: bool,
    replace_disabled: bool,
) -> None:
    """Onboard this machine to aictl in one command.

    \b
    1. Saves Kusto cluster/database, workspace roots, and port in config.toml.
    2. Enables hooks (Claude, Gemini, VS Code Copilot), OpenTelemetry, and VS Code settings.
    3. Verifies the Kusto database - creating it via the right method (emulator, ADX ARM, or
       Fabric API) if it does not exist yet - and provisions Layout 16 tables & materialized views.
    4. Starts the background aictl daemon.

    \b
    Examples:
        aictl onboard --kusto-cluster https://mycluster.westeurope.kusto.windows.net --kusto-database aictl_v2
        aictl onboard --kusto-cluster https://mycluster.westeurope.kusto.windows.net --kusto-database aictl_alice -r C:\\Projects
        aictl onboard --kusto-cluster http://localhost:8080 --kusto-database aictl
        aictl onboard --kusto-cluster https://mycluster.westeurope.kusto.windows.net --dry-run
    """
    cfg = load_config()
    eff_port = port if port is not None else (cfg.serve_port or _default_port())
    eff_cluster = (kusto_cluster or os.environ.get("AICTL_KUSTO_CLUSTER") or cfg.kusto_cluster or "").strip()
    eff_database = (kusto_database or os.environ.get("AICTL_KUSTO_DATABASE") or cfg.kusto_database or "aictl").strip()
    eff_auth = kusto_auth or cfg.kusto_auth or "auto"
    eff_ingestion = kusto_ingestion or cfg.kusto_ingestion or "auto"
    norm_roots = _normalize_roots(root_dirs)

    settings: KustoSettings | None = None
    if eff_cluster:
        try:
            settings = KustoSettings.from_values(
                eff_cluster,
                eff_database,
                eff_auth,
                ingestion=eff_ingestion,
                table_ingestion=cfg.kusto_table_ingestion,
            )
        except ValueError as exc:
            raise click.ClickException(str(exc)) from exc

    if dry_run:
        click.secho("Dry run - nothing will be written or started.\n", fg="yellow")

    # ── Step 1: Persist config.toml ───────────────────────────────────────
    click.secho("1. Configuration", bold=True)
    updates: dict[tuple[str, str], Any] = {}
    if settings is not None:
        updates[("storage", "kusto_cluster")] = engine_url(settings.cluster)
        updates[("storage", "kusto_database")] = settings.database
        if kusto_auth is not None:
            updates[("storage", "kusto_auth")] = settings.auth
        if kusto_ingestion is not None:
            updates[("storage", "kusto_ingestion")] = settings.ingestion
    if capture is not None:
        updates[("storage", "capture")] = capture
    if norm_roots:
        updates[("monitor", "roots")] = norm_roots
    if port is not None:
        updates[("serve", "port")] = eff_port

    cfg_file = config_path()
    if updates:
        if dry_run:
            click.echo(f"  Would update {cfg_file}:")
            for (sec, key), val in updates.items():
                click.echo(f"    [{sec}] {key} = {val!r}")
        else:
            update_config_settings(updates, cfg_file)
            click.echo(f"  Saved {cfg_file}")
            for (sec, key), val in updates.items():
                click.echo(f"    [{sec}] {key} = {val!r}")
    else:
        click.echo(f"  Config unchanged ({cfg_file}); pass --kusto-cluster to store a Kusto destination.")

    # ── Step 2: Hooks, OpenTelemetry & VS Code integrations ───────────────
    click.echo()
    click.secho("2. Integrations (hooks, OpenTelemetry, VS Code)", bold=True)
    integration_failures: list[str] = []
    needs_you = False
    if not enable_integrations:
        click.echo("  Skipped (--no-enable).")
    elif dry_run:
        click.echo(f"  Would enable user-scope hooks, OTel env vars, and VS Code agent settings -> http://localhost:{eff_port}")
    else:
        WriteGuard.install("onboard")
        actions = enable_all_integrations("user", eff_port, force=force, replace_disabled=replace_disabled)
        integration_failures = [a for a in actions if "FAILED" in a]
        for action in actions:
            if not action.startswith(NEEDS_YOU):
                click.echo(f"  {action}")
        needs_you = _report_needs_you(actions)

    # ── Step 3: Kusto database check / auto-creation + Layout 16 schema ───
    click.echo()
    click.secho("3. Kusto store & schema", bold=True)
    store_ready = True
    if settings is None:
        click.echo("  No Kusto cluster configured (live runtime mode only; pass --kusto-cluster to enable history).")
    else:
        db_res = ensure_database(
            settings,
            create_if_missing=create_db,
            resource_group=resource_group,
            subscription=subscription,
            location=location,
            emulator_persist=emulator_persist,
            fabric_workspace_id=fabric_workspace_id,
            fabric_eventhouse_id=fabric_eventhouse_id,
            dry_run=dry_run,
        )
        click.echo(f"  Cluster:  {settings.cluster} ({db_res.cluster_kind})")
        click.echo(f"  Database: {settings.database} - {db_res.message}")
        if db_res.admin_assigned:
            click.echo("  Access:   Database Admin assigned to signed-in user.")

        if db_res.status in ("permission_required", "manual_required", "failed"):
            store_ready = False
            if db_res.owner_commands:
                click.echo()
                click.secho("  Action needed (cluster owner / Azure CLI):", fg="yellow", bold=True)
                for cmd_line in db_res.owner_commands:
                    click.echo(f"    {cmd_line}")
        elif not dry_run:
            try:
                client = KustoClientFactory.client(settings)
                schema_status = ensure_schema(
                    client,
                    settings.database,
                    node_id=settings.node_id,
                    cluster=settings.cluster,
                )
                extra = []
                if schema_status.tables_created:
                    extra.append(f"+{len(schema_status.tables_created)} tables")
                if schema_status.views_created:
                    extra.append(f"+{len(schema_status.views_created)} views")
                detail = f", {', '.join(extra)}" if extra else ""
                click.secho(
                    f"  Schema:   ready (layout {L.LAYOUT_VERSION}, data epoch {schema_status.data_epoch}{detail})",
                    fg="green",
                )
                if schema_status.warning:
                    click.secho(f"  Warning:  {schema_status.warning}", fg="yellow")
            except StoreError as exc:
                store_ready = False
                click.secho(f"  Schema provisioning failed: {exc}", fg="red", err=True)
        else:
            click.echo(f"  Schema:   would verify/provision Layout 16 tables and materialized views on '{settings.database}'.")

    # ── Step 4: Start background daemon ───────────────────────────────────
    click.echo()
    click.secho("4. Daemon", bold=True)
    daemon_ok = True
    if not start_daemon:
        click.echo("  Skipped (--no-start). Start anytime with: aictl daemon serve")
    elif not store_ready and settings is not None:
        daemon_ok = False
        click.secho("  Not started because the Kusto database is not ready yet. Re-run `aictl onboard` once ready.", fg="yellow")
    elif dry_run:
        mode = "headless reporting node" if headless else f"dashboard at http://127.0.0.1:{eff_port}"
        click.echo(f"  Would start background daemon ({mode}).")
    else:
        ok, out = _start_daemon_process(
            port=eff_port,
            headless=headless,
            kusto_cluster=settings.cluster if settings else None,
            kusto_database=settings.database if settings else None,
            roots=norm_roots,
        )
        daemon_ok = ok
        if out:
            for line in out.splitlines():
                click.echo(f"  {line}")
        if not ok:
            click.secho("  Daemon failed to start cleanly; run `aictl daemon serve` to inspect logs.", fg="red", err=True)

    # ── Summary ───────────────────────────────────────────────────────────
    click.echo()
    if dry_run:
        click.secho("Dry run complete.", fg="yellow", bold=True)
        return

    if not store_ready or not daemon_ok or integration_failures:
        raise SystemExit(1)

    click.secho("Onboarding complete.", fg="green", bold=True)
    if not headless:
        click.echo(f"  Dashboard: http://127.0.0.1:{eff_port}")
    click.echo("  Restart open AI tools / reload VS Code and open a new terminal so OTel env vars take effect.")
    if needs_you:
        raise SystemExit(EXIT_NEEDS_YOU)
