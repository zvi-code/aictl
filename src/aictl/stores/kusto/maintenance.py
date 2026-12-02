"""Explicit administration. Collectors and the writer do not run commands."""

import math
import uuid
from datetime import datetime, timezone

from ...state_file import StateFile, TextWatermark, restart_directory, sync_data_epoch
from ..base import StoreError
from . import layout as L
from . import views as V
from .client import KustoClientFactory, Result, kql_literal, quote, retrying
from .tables import TABLES


def store_stats(settings):
    """Return physical extent metadata and query-counted row totals for Layout 15 tables."""
    from .schema import count_tables, is_owned, querying

    client = KustoClientFactory.client(settings)
    command = ".show tables details | project TableName, TotalExtents, TotalRowCount, TotalExtentSize"
    response = retrying(lambda: client.execute_mgmt(settings.database, command), "Read table details")
    details = [row for row in Result.from_response(response).dicts() if is_owned(str(row["TableName"]))]
    present = [str(row["TableName"]) for row in details]
    counts = count_tables(querying(client, settings.database), present)
    rows = [
        {"table": name, "rows": counts[name][0], "earliest_ts": None, "latest_ts": counts[name][1],
         "files_total_bytes": None, "files_total_tokens": None}
        for name in sorted(present)
    ]
    return details, rows


def schema_rows():
    """Yield the canonical Layout 15 table definitions."""
    for name, spec in sorted(TABLES.items()):
        yield {
            "table": name,
            "domain": spec.domain,
            "write_mode": spec.write_mode,
            "key": list(spec.key),
            "version": spec.version,
            "tombstone": spec.tombstone,
            "retention_class": spec.retention_class,
            "retention_hours": spec.retention_period_hours,
            "retention_days": spec.retention_days,
            "ingestion": spec.ingestion,
            "partition": spec.partition,
            "columns": dict(spec.columns),
        }


# Tables holding conversation/content text that may be soft-deleted earlier than numeric history.
TRIM_TIMESTAMPS = {
    "content_blobs": ("first_seen_at", "datetime"),
    "prompts": ("ts", "datetime"),
    "thinking_blocks": ("ts", "datetime"),
    "tool_io_text": ("ts", "datetime"),
    "session_digests": ("ts", "datetime"),
    "memory_snapshots": ("ts", "datetime"),
    "OTELPayloads": ("Timestamp", "datetime"),
}


def trim_text(settings, before: float, *, dry_run: bool) -> list[str]:
    """Soft-delete this node's old text rows in Layout 15 shared tables."""
    if not math.isfinite(before):
        raise ValueError("The trim cutoff must be finite")
    client = KustoClientFactory.client(settings)
    state = check_layout(client, settings.database, settings.node_id)
    if not dry_run:
        directory = restart_state(settings, state.stored)
        TextWatermark(StateFile(directory / "text_trim.json")).advance(before)
    node = kql_literal(settings.node_id, "string")
    instant = kql_literal(datetime.fromtimestamp(before, timezone.utc), "datetime")
    modifier = " with (whatif=true)" if dry_run else ""
    completed = []
    for table, (column, _kind) in sorted(TRIM_TIMESTAMPS.items()):
        if state.have and table not in state.have:
            continue
        age = f"{column} < {instant}"
        command = (
            f".delete table {quote(table)} records{modifier} <| {quote(table)}"
            f" | where node_id == {node} | where {age}"
        )
        retrying(lambda command=command: client.execute_mgmt(settings.database, command), f"Trim {table}")
        mv_name = f"{table}_current"
        if mv_name in V.VIEWS and mv_name in state.views:
            mv_cmd = (
                f".delete materialized-view {quote(mv_name)} records{modifier} <| {quote(mv_name)}"
                f" | where node_id == {node} | where {age}"
            )
            retrying(lambda mv_cmd=mv_cmd: client.execute_mgmt(settings.database, mv_cmd), f"Trim {mv_name}")
        completed.append(table)
    return completed


def check_layout(client, database, node_id=""):
    from .schema import check_layout as check

    return check(client, database, node_id)


def current_layout(client, database, node_id=""):
    """This node's stored layout, read without changing anything; None without aictl data."""
    return check_layout(client, database, node_id).stored


def restart_state(settings, stored):
    """This node's restart directory, after the data epoch check (state_file.sync_data_epoch)."""
    directory = restart_directory(settings.cluster, settings.database, settings.node_id)
    if stored is None:
        return directory
    return sync_data_epoch(directory, stored.data_epoch, kept_data=stored.epoch_kept_data)


def reset_scope(settings, all_nodes: bool = False) -> bool:
    """In Layout 15 shared tables, all_nodes drops tables/MVs; otherwise only target node rows are soft-deleted."""
    del settings
    return bool(all_nodes)


def reset_plan(settings, node: str | None = None, *, all_nodes: bool = False) -> list[tuple[str, int | None]]:
    """The owned tables affected by a reset, with their extent row counts."""
    del node, all_nodes
    from .schema import is_owned

    state = check_layout(KustoClientFactory.client(settings), settings.database, settings.node_id)
    return sorted((name, state.counts.get(name)) for name in state.have if is_owned(name))


def reset_store(settings, tables: list[str] | None = None, *, node: str | None = None, all_nodes: bool = False):
    """Reset either the whole database (drop owned MVs + tables + re-provision) or one node's rows."""
    from . import _configured_modes
    from .schema import (
        ensure_schema,
        is_owned,
        management,
        record_command,
    )

    client = KustoClientFactory.client(settings)
    command = management(client, settings.database)
    target = settings.node_id if node is None else node
    state = check_layout(client, settings.database, settings.node_id)
    names = [name for name, _ in reset_plan(settings, target, all_nodes=all_nodes)] if tables is None else list(tables)
    if unowned := {name for name in names if not is_owned(name)}:
        raise StoreError(f"Refusing to touch tables aictl does not own: {', '.join(sorted(unowned))}")

    if all_nodes:
        # Drop owned materialized views backed by dropped tables first.
        for view_name, row in sorted(state.views.items()):
            if str(row.get("SourceTable")) in set(names) and V.owned_view(view_name):
                command(V.drop_command(view_name), "Database Admin", "Drop materialized views")
        if names:
            command(
                f".drop tables ({', '.join(quote(name) for name in sorted(names))}) ifexists",
                "Database Admin",
                "Drop aictl tables",
            )
        status = ensure_schema(
            client,
            settings.database,
            modes=_configured_modes(settings),
            node_id=settings.node_id,
            cluster=settings.cluster,
            origin="reset",
            reset=True,
        )
        sync_data_epoch(
            restart_directory(settings.cluster, settings.database, settings.node_id),
            status.data_epoch,
            kept_data=False,
        )
        return status

    # Single-node reset on shared Layout 15 tables: soft-delete rows for target node_id.
    node_lit = kql_literal(target, "string")
    for name in sorted(names):
        if name == "schema_version":
            continue
        command(
            f".delete table {quote(name)} records <| {quote(name)} | where node_id == {node_lit}",
            "Database Admin",
            f"Delete rows of node {target} from {name}",
        )
    for view_name, row in sorted(state.views.items()):
        if str(row.get("SourceTable")) in set(names) and V.owned_view(view_name):
            command(
                f".delete materialized-view {quote(view_name)} records <| {quote(view_name)} | where node_id == {node_lit}",
                "Database Admin",
                f"Delete rows of node {target} from {view_name}",
            )
    new_epoch = uuid.uuid4().hex
    command(
        record_command(
            version=L.LAYOUT_VERSION,
            compatible_since=L.COMPATIBLE_SINCE,
            schema_fingerprint=L.fingerprint(),
            epoch=new_epoch,
            node_id=target,
            kind="layout",
            detail="reset",
        ),
        "Database User or Table Ingestor",
        "Record node reset epoch",
    )
    if target == settings.node_id:
        sync_data_epoch(restart_directory(settings.cluster, settings.database, settings.node_id), new_epoch, kept_data=False)
    return L.StoredLayout(
        version=L.LAYOUT_VERSION,
        compatible_since=L.COMPATIBLE_SINCE,
        fingerprint=L.fingerprint(),
        data_epoch=new_epoch,
        origin="reset",
    )


