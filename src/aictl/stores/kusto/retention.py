"""How long the Kusto store keeps each class of Layout 15 shared table and materialized view.

The hours per class come from ``[storage.retention]``; the class of each table from
``tables.TABLE_RETENTION_CLASS``. Kusto deletes rows older than a table's soft-delete
period by their ingestion time, so lowering a period removes data and cannot be undone.
"""

from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import datetime

from .client import Result, quote
from .health_metadata import _retention_days
from .tables import TABLE_RETENTION_CLASS, format_period, tables_with_retention
from .views import VIEWS

POLICY_QUERY = ".show tables details | project TableName, RetentionPolicy, TotalExtentSize, DocString"

Command = Callable[[str], Result]


@dataclass(frozen=True)
class TableRetention:
    table: str
    retention_class: str
    configured_hours: int
    cluster_hours: float | None
    extent_bytes: int = 0
    logical: str = ""
    node_key: str | None = None

    @property
    def differs(self) -> bool:
        return self.cluster_hours is not None and round(self.cluster_hours, 3) != self.configured_hours


@dataclass(frozen=True)
class Removal:
    table: str
    rows: int
    oldest: datetime | None


def _details(mgmt: Command) -> dict[str, dict]:
    return {str(row["TableName"]): row for row in mgmt(POLICY_QUERY).dicts()}


def _hours(policy: object) -> float | None:
    days = _retention_days(policy)
    return None if days is None else round(days * 24, 3)


def cluster_policies(mgmt: Command) -> dict[str, float | None]:
    """The soft-delete period, in hours, of every table on the cluster."""
    return {name: _hours(row.get("RetentionPolicy")) for name, row in _details(mgmt).items()}


def status(hours_by_class: Mapping[str, int], mgmt: Command) -> list[TableRetention]:
    """Every Layout 15 shared table: class, configured period, cluster period, sealed size."""
    tables = tables_with_retention(hours_by_class)
    details = _details(mgmt)
    out: list[TableRetention] = []
    for name, spec in sorted(tables.items()):
        row = details.get(name)
        out.append(
            TableRetention(
                name,
                TABLE_RETENTION_CLASS[name],
                spec.retention_period_hours,
                _hours(row.get("RetentionPolicy")) if row else None,
                int(row.get("TotalExtentSize") or 0) if row else 0,
                logical=name,
                node_key=None,
            )
        )
    return out


def alter_command(table: str, hours: int) -> str:
    return f".alter-merge table {quote(table)} policy retention softdelete = {format_period(hours)}"


def alter_mv_command(view_name: str, hours: int) -> str:
    return f".alter-merge materialized-view {quote(view_name)} policy retention softdelete = {format_period(hours)}"


def count_command(table: str, hours: int) -> str:
    return (
        f"{quote(table)} | where ingestion_time() < ago({format_period(hours)})"
        " | summarize rows = count(), oldest = min(ingestion_time())"
    )


def plan(
    cls: str,
    hours: int,
    mgmt: Command,
    node_key: str | None = None,
    all_nodes: bool = False,
) -> tuple[list[str], list[str]]:
    """Return ``(tables_changing, tables_shortened)`` for retention class *cls*."""
    del node_key, all_nodes
    details = _details(mgmt)
    names = [name for name in sorted(details) if TABLE_RETENTION_CLASS.get(name) == cls]
    on_cluster = {name: _hours(details[name].get("RetentionPolicy")) for name in names}
    change = [name for name in names if on_cluster[name] != hours]
    lower = [name for name in change if on_cluster[name] is not None and hours < on_cluster[name]]
    return change, lower


def removals(tables: list[str], hours: int, query: Command) -> list[Removal]:
    out = []
    for name in tables:
        rows = query(count_command(name, hours)).dicts()
        row = rows[0] if rows else {}
        out.append(Removal(name, int(row.get("rows") or 0), row.get("oldest")))
    return out


def apply(tables: list[str], hours: int, mgmt: Command) -> list[str]:
    commands = [alter_command(name, hours) for name in tables]
    changed_set = set(tables)
    for view_name, view in sorted(VIEWS.items()):
        if view.source_table in changed_set:
            commands.append(alter_mv_command(view_name, hours))
    for text in commands:
        mgmt(text)
    return commands
