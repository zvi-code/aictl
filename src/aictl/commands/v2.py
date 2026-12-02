# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""CLI commands for the Layout 15 Kusto v2 backend (``aictl v2 ...``)."""

from __future__ import annotations

import json
import os
import socket
from pathlib import Path
from typing import Any

import click


def _default_node_id() -> str:
    return socket.gethostname().lower()


def _default_checkpoint_path() -> Path:
    base = Path(os.environ.get("LOCALAPPDATA", str(Path.home() / ".aictl")))
    return base / "aictl" / "v2_backfill_state.json"


def _connect_kusto(cluster: str, database: str, auth: str = "") -> tuple[Any, Any]:
    from azure.kusto.data import KustoClient

    from ..stores.kusto import KustoSettings
    from ..stores.kusto.client import connection_string

    kwargs: dict[str, Any] = {"cluster": cluster, "database": database}
    if auth:
        kwargs["auth"] = auth
    settings = KustoSettings(**kwargs)
    client = KustoClient(connection_string(settings))
    return settings, client


@click.group("v2", help="Layout 15 Kusto v2 backend — ensure, backfill, query, verify, migrate.")
def v2_group() -> None:
    pass


@v2_group.command("ensure", help="Provision or idempotently upgrade a Kusto v2 (Layout 15) database.")
@click.option("--cluster", required=True, help="Kusto cluster URI (e.g. https://<cluster>.kusto.windows.net).")
@click.option("--database", default="aictl_v2", show_default=True, help="Target Kusto v2 database name.")
@click.option("--node-id", default=_default_node_id, show_default="hostname", help="Node identifier to register.")
@click.option("--auth", default="", help="Kusto authentication mode (default: KustoSettings auto).")
def v2_ensure(cluster: str, database: str, node_id: str, auth: str) -> None:
    from ..stores.kusto.v2 import ensure_schema

    _, client = _connect_kusto(cluster, database, auth)
    status = ensure_schema(client, database, node_id=node_id)
    click.echo(json.dumps({
        "database": database,
        "node_id": node_id,
        "verdict": status.verdict,
        "fingerprint": status.fingerprint,
        "streaming_available": status.streaming_available,
        "tables_created": list(status.tables_created),
        "tables_widened": list(status.tables_widened),
        "views_created": list(status.views_created),
        "warning": status.warning,
    }, indent=2))


@v2_group.command("backfill", help="Backfill local disk session corpora (Copilot, VS Code, Claude, Codex) into Kusto v2.")
@click.option("--cluster", default="", help="Kusto cluster URI (omit with --dry-run).")
@click.option("--database", default="aictl_v2", show_default=True, help="Target Kusto v2 database name.")
@click.option("--node-id", default=_default_node_id, show_default="hostname", help="Node identifier.")
@click.option("--auth", default="", help="Kusto authentication mode (default: KustoSettings auto).")
@click.option("--since-days", type=float, default=30.0, show_default=True, help="Only scan sessions modified within N days (0 = all).")
@click.option("--limit", type=int, default=None, help="Maximum sessions per tool.")
@click.option("--tools", default="copilot,vscode,claude,codex", show_default=True, help="Comma-separated tools to backfill.")
@click.option("--no-text", is_flag=True, help="Metadata-only mode (omit message, thinking, and tool I/O text).")
@click.option("--dry-run", is_flag=True, help="Validate locally with MemoryV2Sink without writing to Kusto.")
@click.option("--checkpoint", type=click.Path(path_type=Path), default=None, help="Incremental backfill checkpoint JSON path.")
@click.option("--no-checkpoint", is_flag=True, help="Ignore checkpoint and re-read all matching sessions.")
def v2_backfill(
    cluster: str,
    database: str,
    node_id: str,
    auth: str,
    since_days: float,
    limit: int | None,
    tools: str,
    no_text: bool,
    dry_run: bool,
    checkpoint: Path | None,
    no_checkpoint: bool,
) -> None:
    from ..ingesters.v2 import BackfillOptions, KustoV2Sink, MemoryV2Sink, V2BackfillRunner
    from ..stores.kusto.ingest import StreamingIngester
    from ..stores.kusto.v2 import KustoV2Writer, ensure_schema

    selected_tools = frozenset(t.strip().lower() for t in tools.split(",") if t.strip())
    cp_path = None if no_checkpoint else (checkpoint or _default_checkpoint_path())
    opts = BackfillOptions(
        tools=selected_tools,
        since_days=since_days if since_days > 0 else None,
        limit_per_tool=limit,
        checkpoint_path=cp_path,
    )

    if dry_run:
        mem_sink = MemoryV2Sink(node_id=node_id, keep_text=not no_text, sanitize=True)
        summary = V2BackfillRunner(mem_sink, options=opts).run()
        click.echo(json.dumps({
            "mode": "dry_run",
            "summary": summary.as_dict(),
            "rows_by_table": mem_sink.summary_counts(),
        }, indent=2))
        return

    if not cluster:
        raise click.UsageError("--cluster is required unless --dry-run is set.")

    settings, client = _connect_kusto(cluster, database, auth)
    ensure_schema(client, database, node_id=node_id)
    ingester = StreamingIngester(settings, ingest_client=client)
    writer = KustoV2Writer(ingester, node_id=node_id, sanitize=True, max_rows=50_000, max_bytes=32_000_000)
    sink = KustoV2Sink(writer, keep_text=not no_text, pace_every=500)
    summary = V2BackfillRunner(sink, options=opts).run()
    writer.close()
    health = writer.health()
    sent = {t: h["rows_sent"] for t, h in sorted(health["tables"].items()) if h["rows_sent"] > 0}
    click.echo(json.dumps({
        "mode": "live",
        "database": database,
        "node_id": node_id,
        "summary": summary.as_dict(),
        "rows_sent": sent,
        "total_rows_sent": sum(sent.values()),
    }, indent=2))


@v2_group.command("verify", help="Run automated ground-truth hygiene and MV health checks on Kusto v2.")
@click.option("--cluster", required=True, help="Kusto cluster URI.")
@click.option("--database", default="aictl_v2", show_default=True, help="Target Kusto v2 database.")
@click.option("--auth", default="", help="Kusto authentication mode (default: KustoSettings auto).")
def v2_verify(cluster: str, database: str, auth: str) -> None:
    from ..stores.kusto.v2 import KustoV2Reader

    _, client = _connect_kusto(cluster, database, auth)
    reader = KustoV2Reader(client, database)
    truth = reader.verify_ground_truth()
    mvs = reader.execute_kql(
        ".show materialized-views | project Name, IsEnabled, IsHealthy, MaterializedTo",
        is_mgmt=True,
    )
    click.echo(json.dumps({"ground_truth": truth, "materialized_views": mvs}, indent=2, default=str))


@v2_group.command("query", help="Run a named Kusto v2 analytical view.")
@click.argument("view_name", required=False, default="")
@click.option("--list", "list_views", is_flag=True, help="List all available v2 KQL views.")
@click.option("--cluster", default="", help="Kusto cluster URI.")
@click.option("--database", default="aictl_v2", show_default=True, help="Target Kusto v2 database.")
@click.option("--auth", default="", help="Kusto authentication mode (default: KustoSettings auto).")
@click.option("--days", type=int, default=30, show_default=True, help="Lookback window in days.")
@click.option("--session", "sid", default="", help="Session ID for single-session forensic views.")
@click.option("--limit", "limit_rows", type=int, default=50, show_default=True, help="Row limit.")
def v2_query(
    view_name: str,
    list_views: bool,
    cluster: str,
    database: str,
    auth: str,
    days: int,
    sid: str,
    limit_rows: int,
) -> None:
    from datetime import datetime, timedelta, timezone

    from ..stores.kusto.v2 import QUERIES_V2, KustoV2Reader

    if list_views or not view_name:
        for name, spec in sorted(QUERIES_V2.items()):
            click.echo(f"{name:30s}  {spec.description}")
        return
    if not cluster:
        raise click.UsageError("--cluster is required to execute a view.")
    _, client = _connect_kusto(cluster, database, auth)
    reader = KustoV2Reader(client, database)
    until = datetime.now(timezone.utc)
    since = until - timedelta(days=days)
    spec = QUERIES_V2.get(view_name)
    if spec is None:
        raise click.UsageError(f"Unknown view {view_name!r}. Use --list to see available views.")
    available = {p for p, _ in spec.params}
    params: dict[str, Any] = {}
    if "since" in available:
        params["since"] = since
    if "until" in available:
        params["until"] = until
    if "sid" in available:
        params["sid"] = sid
    if "limit_rows" in available:
        params["limit_rows"] = limit_rows
    rows = reader.query_view(view_name, params)
    click.echo(json.dumps(rows, indent=2, default=str))


@v2_group.command("migrate", help="Selectively migrate non-reconstructible data from Layout 14 DB into Kusto v2.")
@click.option("--cluster", required=True, help="Kusto cluster URI.")
@click.option("--database", default="aictl_v2", show_default=True, help="Destination Kusto v2 database.")
@click.option("--source-database", required=True, help="Read-only Layout 14 source database (e.g. aictl_current).")
@click.option("--steps", default="", help="Comma-separated migration step names (omit for all).")
@click.option("--since-days", type=int, default=None, help="Optional lookback days for time-partitioned tables.")
@click.option("--dry-run", is_flag=True, help="Print generated KQL plan without executing.")
@click.option("--auth", default="", help="Kusto authentication mode (default: KustoSettings auto).")
def v2_migrate(
    cluster: str,
    database: str,
    source_database: str,
    steps: str,
    since_days: int | None,
    dry_run: bool,
    auth: str,
) -> None:
    from ..stores.kusto.v2.migrate import run_migration

    selected = [s.strip() for s in steps.split(",") if s.strip()] or None
    client = None if dry_run else _connect_kusto(cluster, database, auth)[1]
    res = run_migration(
        client,
        database,
        source_database,
        steps=selected,
        since_days=since_days,
        dry_run=dry_run,
    )
    click.echo(json.dumps(res, indent=2, default=str))
