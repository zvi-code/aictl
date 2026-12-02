# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""Provision and inspect a Kusto Layout 15 database cleanly and idempotently.

``ensure_schema`` creates all 56 unified shared physical tables, applies composite
partitioning policies, retention policies, and streaming policies, creates all 20 native
materialized views (15 entity ``*_current`` + 5 aggregate rollups), installs the
``aictl_nodes()`` helper function, and records the database and node layout rows in
``schema_version``.
"""

from __future__ import annotations

import json
import logging
import time
import uuid
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any

from ..base import StoreConfigurationError, StoreError, StorePermissionError
from . import layout as L
from .client import Result, kql_literal, quote, retrying
from .tables import TABLES, IngestionMode, TableV2
from .views import VIEWS, VIEWS_QUERY, MaterializedViewV2

log = logging.getLogger(__name__)

LAYOUT_TABLE = "schema_version"
_SCHEMA_QUERY = ".show database schema | project TableName, ColumnName, ColumnType"
_POLICY_QUERY = (
    ".show tables details | project TableName, TotalRowCount, TotalExtents, TotalExtentSize, "
    "RetentionPolicy, StreamingIngestionPolicy, Folder, DocString"
)
_PARTITION_POLICY_QUERY = ".show table * policy partitioning"
_FUNCTIONS_QUERY = ".show functions | project Name, Body"
_LAYOUT_COLUMNS = (
    "node_id", "version", "compatible_since", "fingerprint", "aictl_version",
    "data_epoch", "written_at", "kind", "step", "detail",
)
LAYOUT_QUERY = f"{quote(LAYOUT_TABLE)} | project {', '.join(quote(c) for c in _LAYOUT_COLUMNS)} | take 100000"

_TYPES = {
    "System.Int32": "int",
    "System.Int64": "long",
    "System.Double": "real",
    "System.String": "string",
    "System.DateTime": "datetime",
    "System.Boolean": "bool",
    "System.SByte": "bool",
    "System.Object": "dynamic",
    "System.TimeSpan": "timespan",
    "System.Guid": "guid",
}

Command = Callable[[str, str, str], Any]
Query = Callable[[str, str], Result]


def logical_tables() -> frozenset[str]:
    return frozenset(TABLES)


def owned_tables() -> frozenset[str]:
    return frozenset(TABLES)


def is_owned(name: str) -> bool:
    return name in TABLES


def _denied(exc: Exception) -> bool:
    status = getattr(getattr(exc, "http_response", None), "status_code", None)
    if status in (401, 403):
        return True
    message = str(exc).casefold()
    return any(s in message for s in ("forbidden", "unauthorized", "not authorized", "insufficient permission"))


def management(client: Any, database: str) -> Command:
    def command(text: str, permission: str, operation: str) -> Any:
        try:
            return retrying(lambda: client.execute_mgmt(database, text), operation)
        except Exception as exc:  # noqa: BLE001
            if _denied(exc):
                raise StorePermissionError(permission, operation) from exc
            raise StoreConfigurationError(f"{operation} failed: {exc}") from exc

    return command


def querying(client: Any, database: str) -> Query:
    def query(text: str, operation: str) -> Result:
        try:
            return Result.from_response(retrying(lambda: client.execute_query(database, text), operation))
        except Exception as exc:  # noqa: BLE001
            if _denied(exc):
                raise StorePermissionError("Database Viewer", operation) from exc
            raise StoreConfigurationError(f"{operation} failed: {exc}") from exc

    return query


def clear_streaming_schema_cache(command: Callable[[str], Result]) -> None:
    failed: list[dict[str, Any]] = []
    for _ in range(3):
        try:
            rows = command(".clear database cache streamingingestion schema").dicts()
        except Exception as exc:  # noqa: BLE001
            log.warning("Kusto streaming schema cache was not cleared: %s", str(exc)[:300])
            return
        failed = [row for row in rows if str(row.get("Status", "Succeeded")) != "Succeeded"]
        if not failed:
            return
    log.warning("Kusto streaming schema cache was not cleared on %d node(s)", len(failed))


def count_query(names: Iterable[str]) -> str:
    legs = ", ".join(
        f"(table({json.dumps(name)}) | summarize n=count(), newest=max(ingestion_time()) | extend t={json.dumps(name)})"
        for name in sorted(names)
    )
    return f"union {legs}"


def count_tables(query: Query, names: Iterable[str]) -> dict[str, tuple[int, float | None]]:
    names = sorted(names)
    if not names:
        return {}
    result = query(count_query(names), "Count rows of Kusto tables").dicts()
    found = {str(row["t"]): (int(row.get("n") or 0), row.get("newest")) for row in result}
    return {name: found.get(name, (0, None)) for name in names}


def _policy(value: Any) -> dict[str, Any]:
    if isinstance(value, str):
        value = json.loads(value) if value and value != "null" else {}
    return value if isinstance(value, dict) else {}


def _aictl_version() -> str:
    from importlib.metadata import PackageNotFoundError, version

    try:
        return version("aictl")
    except PackageNotFoundError:
        return "unknown"


def _when(row: dict[str, Any]) -> tuple[int, float, str]:
    value = row.get("written_at")
    if isinstance(value, datetime):
        return (0, value.timestamp(), "")
    return (0, float(value), "") if isinstance(value, (int, float)) else (1, 0.0, str(value or ""))


def _iso(value: Any) -> str:
    if isinstance(value, datetime):
        return value.isoformat(timespec="seconds")
    if isinstance(value, (int, float)):
        return datetime.fromtimestamp(value, timezone.utc).isoformat(timespec="seconds")
    return str(value or "")


@dataclass(frozen=True)
class SchemaStatus:
    streaming_available: bool
    warning: str | None = None
    verdict: str = L.NEW
    data_epoch: str = ""
    fingerprint: str = ""
    tables_created: tuple[str, ...] = ()
    tables_widened: tuple[str, ...] = ()
    views_created: tuple[str, ...] = ()
    layout: dict[str, Any] | None = None
    epoch_kept_data: bool = False


SchemaStatusV2 = SchemaStatus


@dataclass(frozen=True)
class LayoutState:
    have: dict[str, dict[str, str]]
    details: dict[str, dict[str, Any]]
    views: dict[str, dict[str, Any]]
    functions: dict[str, str]
    rows: list[dict[str, Any]] = field(default_factory=list)
    database_layout: L.StoredLayout | None = None
    node_layout: L.StoredLayout | None = None
    has_data: bool = False
    node_id: str = ""

    @property
    def stored(self) -> L.StoredLayout | None:
        return self.node_layout or self.database_layout

    @property
    def counts(self) -> dict[str, int | None]:
        return {
            name: None if row.get("TotalRowCount") is None else int(row["TotalRowCount"])
            for name, row in self.details.items()
        }

    @property
    def verdict(self) -> str:
        if self.database_layout is not None:
            db_verdict = L.assess(self.database_layout, has_data=True)
            if db_verdict not in L.COMPATIBLE:
                return db_verdict
        if self.node_layout is not None:
            return L.assess(self.node_layout, has_data=self.has_data)
        if self.database_layout is not None:
            return L.NEW
        return L.assess(None, has_data=self.has_data)

    def error(self, cluster: str, database: str) -> L.V2LayoutError:
        verdict = self.verdict
        cls = L.ERRORS.get(verdict, L.V2LayoutError)
        return cls(verdict, self.database_layout or self.node_layout, cluster=cluster, database=database, node=self.node_id)

    def node_list(self) -> list[dict[str, Any]]:
        latest: dict[str, dict[str, Any]] = {}
        for row in self.rows:
            if row.get("kind") != "layout" or row.get("step"):
                continue
            nid = str(row.get("node_id") or "")
            if not nid:
                continue
            prev = latest.get(nid)
            if prev is None or _when(row) >= _when(prev):
                latest[nid] = row
        out: list[dict[str, Any]] = []
        for nid, row in sorted(latest.items()):
            ver = int(row["version"]) if row.get("version") is not None else None
            compat = int(row.get("compatible_since") or 0)
            ok = ver is not None and ver >= L.COMPATIBLE_SINCE and compat <= L.LAYOUT_VERSION
            out.append({
                "node_id": nid,
                "node_key": nid,
                "version": ver,
                "compatible_since": compat,
                "data_epoch": str(row.get("data_epoch") or "") or None,
                "aictl_version": str(row.get("aictl_version") or ""),
                "written_at": _iso(row.get("written_at")),
                "tables": len(self.have.keys() & TABLES.keys()),
                "included": ok,
                "reason": "" if ok else f"incompatible layout {ver}",
            })
        return out

    def summary(self, verdict: str | None = None, warning: str | None = None) -> dict[str, Any]:
        stored = self.stored
        epoch = stored.data_epoch if stored else ""
        return {
            **L.summary(verdict or self.verdict, stored, epoch, warning, self.node_list()),
            "epoch_kept_data": bool(stored and stored.epoch_kept_data),
        }


LayoutStateV2 = LayoutState


def _extract_layout(rows: list[dict[str, Any]], *, kind: str, node_id: str | None = None) -> L.StoredLayout | None:
    matched = [
        r for r in rows
        if r.get("kind") == kind
        and r.get("version") is not None
        and (node_id is None or str(r.get("node_id") or "") == node_id)
    ]
    if not matched:
        return None
    top = max(matched, key=lambda r: (int(r["version"]), _when(r)))
    return L.StoredLayout(
        version=int(top["version"]),
        compatible_since=int(top.get("compatible_since") or 0),
        fingerprint=str(top.get("fingerprint") or ""),
        data_epoch=str(top.get("data_epoch") or ""),
        aictl_version=str(top.get("aictl_version") or ""),
        written_at=_iso(top.get("written_at")),
        origin=str(top.get("detail") or ""),
    )


def inspect(command: Command, query: Query, node_id: str = "") -> LayoutState:
    have: dict[str, dict[str, str]] = {}
    resp = command(_SCHEMA_QUERY, "Database Viewer", "Read database schema")
    for name, column, kind in Result.from_response(resp).rows:
        if name and column:
            have.setdefault(str(name), {})[str(column)] = _TYPES.get(str(kind), str(kind))

    details: dict[str, dict[str, Any]] = {}
    if have:
        resp = command(_POLICY_QUERY, "Database Viewer", "Read table policies")
        details = {str(r["TableName"]): r for r in Result.from_response(resp).dicts() if r.get("TableName")}
        part_resp = command(_PARTITION_POLICY_QUERY, "Database Viewer", "Read table partitioning policies")
        for row in Result.from_response(part_resp).dicts():
            entity = str(row.get("EntityName") or "")
            if not entity:
                continue
            tname = entity.rsplit(".", 1)[-1].strip("[]'")
            if tname in details:
                details[tname]["PartitioningPolicy"] = row.get("Policy")

    resp = command(VIEWS_QUERY, "Database Viewer", "Read materialized views")
    views = {str(r["Name"]): r for r in Result.from_response(resp).dicts() if r.get("Name")}

    resp = command(_FUNCTIONS_QUERY, "Database Viewer", "Read stored functions")
    functions = {str(r["Name"]): str(r.get("Body") or "") for r in Result.from_response(resp).dicts() if r.get("Name")}

    rows: list[dict[str, Any]] = []
    schema_cols = have.get(LAYOUT_TABLE, {}).keys()
    if {"kind", "version", "compatible_since", "data_epoch"} <= schema_cols:
        select_cols = [c for c in _LAYOUT_COLUMNS if c in schema_cols]
        q = f"{quote(LAYOUT_TABLE)} | project {', '.join(quote(c) for c in select_cols)} | take 100000"
        rows = query(q, "Read schema_version registry").dicts()

    db_layout = _extract_layout(rows, kind="database")
    if db_layout is None and any("__" in name for name in have):
        db_layout = L.StoredLayout(version=14, compatible_since=7, origin="legacy_node_tables")

    node_layout = _extract_layout(rows, kind="layout", node_id=node_id) if node_id else None
    has_data = bool(have) and any(
        int(details.get(name, {}).get("TotalRowCount") or 0) > 0 for name in have if name != LAYOUT_TABLE
    )
    if not has_data and any(name in TABLES for name in have) and db_layout is None:
        has_data = any(
            col in have.get(name, {}) and have[name][col] != kind
            for name, spec in TABLES.items()
            for col, kind in spec.columns
        )

    return LayoutState(
        have=have,
        details=details,
        views=views,
        functions=functions,
        rows=rows,
        database_layout=db_layout,
        node_layout=node_layout,
        has_data=has_data,
        node_id=node_id,
    )


def check_layout(client: Any, database: str, node_id: str = "") -> LayoutState:
    return inspect(management(client, database), querying(client, database), node_id)


def record_command(
    *,
    version: int,
    compatible_since: int,
    schema_fingerprint: str,
    epoch: str,
    node_id: str,
    kind: str,
    step: str = "",
    detail: str = "",
) -> str:
    values = {
        "node_id": kql_literal(node_id, "string"),
        "version": f"long({int(version)})",
        "compatible_since": f"long({int(compatible_since)})",
        "fingerprint": kql_literal(schema_fingerprint, "string"),
        "aictl_version": kql_literal(_aictl_version(), "string"),
        "data_epoch": kql_literal(epoch, "string"),
        "written_at": "now()",
        "kind": kql_literal(kind, "string"),
        "step": kql_literal(step, "string"),
        "detail": kql_literal(detail, "string"),
    }
    if values.keys() != dict(TABLES[LAYOUT_TABLE].columns).keys():
        raise StoreConfigurationError("schema_version columns disagree with record_command")
    table = quote(LAYOUT_TABLE)
    printed = ", ".join(f"{quote(name)}={value}" for name, value in values.items())
    return f".set-or-append {table} <| {table} | take 0 | union (print {printed})"


def _table_docstring(name: str, spec: TableV2) -> str:
    return json.dumps(
        {
            "aictl": "v2 table",
            "table": name,
            "domain": spec.domain,
            "write_mode": spec.write_mode,
            "retention_class": spec.retention_class,
        },
        separators=(",", ":"),
    )


def _registry_function_command() -> str:
    body = (
        "{ table('schema_version') | where kind == 'layout' and isempty(step)"
        " | summarize arg_max(written_at, version, compatible_since, fingerprint, data_epoch, aictl_version) by node_id }"
    )
    return (
        '.create-or-alter function with (folder = "aictl/v2", docstring = '
        '"aictl v2: latest layout row per reporting node") aictl_nodes() '
        f"{body}"
    )


def _partition_matches(existing: dict[str, Any], desired: dict[str, Any]) -> bool:
    have_keys = existing.get("PartitionKeys") or []
    want_keys = desired.get("PartitionKeys") or []
    if len(have_keys) != len(want_keys):
        return False
    for have, want in zip(have_keys, want_keys):
        if have.get("ColumnName") != want.get("ColumnName") or have.get("Kind") != want.get("Kind"):
            return False
        hp, wp = have.get("Properties") or {}, want.get("Properties") or {}
        if want["Kind"] == "UniformRange":
            if hp.get("RangeSize") != wp.get("RangeSize"):
                return False
        elif want["Kind"] == "Hash":
            if hp.get("MaxPartitionCount") != wp.get("MaxPartitionCount") or hp.get("Function") != wp.get("Function"):
                return False
    return True


def retention_commands(tables: Mapping[str, TableV2], details: Mapping[str, dict[str, Any]]) -> list[str]:
    by_period: dict[str, list[str]] = {}
    for name, spec in tables.items():
        if _policy(details.get(name, {}).get("RetentionPolicy")).get("SoftDeletePeriod") != spec.retention_timespan:
            by_period.setdefault(spec.retention_timespan, []).append(name)
    commands: list[str] = []
    for period, names in sorted(by_period.items()):
        policy = json.dumps({"SoftDeletePeriod": period, "Recoverability": "Enabled"})
        listed = ", ".join(quote(n) for n in sorted(names))
        commands.append(f".alter tables ({listed}) policy retention {json.dumps(policy)}")
    return commands


def partitioning_commands(tables: Mapping[str, TableV2], details: Mapping[str, dict[str, Any]]) -> list[str]:
    commands: list[str] = []
    for name, spec in sorted(tables.items()):
        desired = spec.partitioning_policy()
        if desired is None:
            continue
        existing = _policy(details.get(name, {}).get("PartitioningPolicy"))
        if not _partition_matches(existing, desired):
            commands.append(f".alter table {quote(name)} policy partitioning {json.dumps(json.dumps(desired))}")
    return commands


def ensure_schema(
    client: Any,
    database: str,
    *,
    tables: Mapping[str, TableV2] = TABLES,
    views: Mapping[str, MaterializedViewV2] = VIEWS,
    modes: Mapping[str, IngestionMode] | None = None,
    node_id: str = "",
    cluster: str = "",
    origin: str = "new",
    reset: bool = False,
) -> SchemaStatus:
    """Provision or verify a Kusto Layout 15 database idempotently."""
    command, query = management(client, database), querying(client, database)
    state = inspect(command, query, node_id)

    verdict = state.verdict
    if verdict not in L.COMPATIBLE:
        raise state.error(cluster, database)

    for name, spec in sorted(tables.items()):
        existing = state.have.get(name, {})
        for col, kind in spec.columns:
            if col in existing and existing[col] != kind:
                raise StoreConfigurationError(f"{name}.{col} has Kusto type {existing[col]}; expected {kind}")

    created: list[str] = []
    widened: list[str] = []
    by_folder: dict[str, list[tuple[str, TableV2]]] = {}
    for name, spec in sorted(tables.items()):
        existing_cols = state.have.get(name, {})
        if not set(dict(spec.columns)) <= existing_cols.keys():
            by_folder.setdefault(spec.folder, []).append((name, spec))
            if name in state.have:
                widened.append(name)
            else:
                created.append(name)

    for folder, items in sorted(by_folder.items()):
        ddl = ", ".join(
            f"{quote(name)}(" + ", ".join(f"{quote(c)}:{t}" for c, t in spec.columns) + ")"
            for name, spec in items
        )
        command(
            f".create-merge tables {ddl} with (folder = {json.dumps(folder)})",
            "Database User (create) or Table Admin (alter)",
            f"Create or widen tables in {folder}",
        )
    for name in created:
        command(
            f".alter table {quote(name)} docstring {json.dumps(_table_docstring(name, tables[name]))}",
            "Table Admin",
            f"Set docstring for {name}",
        )

    for text in partitioning_commands(tables, state.details):
        command(text, "Database Admin or Table Admin", "Set table partitioning policy")

    retained_tables: set[str] = set()
    for text in retention_commands(tables, state.details):
        for name in tables:
            if quote(name) in text:
                retained_tables.add(name)
        command(text, "Table Admin or Database Admin", "Set table retention policy")

    streamed = {
        name for name, spec in tables.items()
        if (modes.get(name, spec.ingestion) if modes is not None else spec.ingestion) == "streaming"
    }
    streaming = bool(streamed)
    warning: str | None = None
    if streaming and not all(
        _policy(state.details.get(name, {}).get("StreamingIngestionPolicy")).get("IsEnabled") is True
        for name in streamed
    ):
        try:
            result = command(
                f".show database {quote(database)} policy streamingingestion",
                "Database Viewer",
                "Read database streaming ingestion policy",
            )
            rows = Result.from_response(result).dicts()
            if not any(_policy(row.get("Policy")).get("IsEnabled") is True for row in rows):
                command(
                    f".alter database {quote(database)} policy streamingingestion enable",
                    "Database Admin",
                    "Enable database streaming ingestion policy",
                )
            else:
                for name in sorted(streamed & state.details.keys()):
                    if _policy(state.details[name].get("StreamingIngestionPolicy")).get("IsEnabled") is False:
                        command(
                            f".alter table {quote(name)} policy streamingingestion enable",
                            "Table Admin",
                            f"Enable streaming ingestion for {name}",
                        )
        except StoreConfigurationError as exc:
            streaming = False
            warning = f"{exc}; using queued ingestion"
            log.warning("%s", warning)

    if (created or widened) and streaming:
        clear_streaming_schema_cache(
            lambda text: Result.from_response(command(text, "Database Ingestor", "Clear streaming schema cache"))
        )

    views_created: list[str] = []
    widened_set = set(widened)
    created_set = set(created)
    for name, view in sorted(views.items()):
        if view.source_table not in tables:
            continue
        existing_view = state.views.get(name)
        if existing_view is not None:
            if view.source_table in widened_set and view.auto_update_schema:
                command(
                    view.alter_command(),
                    "Materialized View Admin or Database Admin",
                    f"Alter materialized view {name} after source table widened",
                )
            if str(existing_view.get("IsEnabled")).lower() in ("false", "0"):
                command(
                    f".enable materialized-view {quote(name)}",
                    "Materialized View Admin or Database Admin",
                    f"Enable materialized view {name}",
                )
            if view.source_table in retained_tables:
                command(
                    view.retention_command(tables),
                    "Database Admin",
                    f"Sync retention policy for materialized view {name}",
                )
            continue
        has_rows = (
            view.source_table not in created_set
            and int(state.details.get(view.source_table, {}).get("TotalRowCount") or 0) > 0
        )
        try:
            command(
                view.create_command(backfill=has_rows),
                "Database Admin",
                f"Create materialized view {name}",
            )
            if has_rows:
                # `.create async ifnotexists materialized-view` creates the entity asynchronously.
                deadline = time.monotonic() + 30.0
                while time.monotonic() < deadline:
                    check = Result.from_response(
                        command(
                            f".show materialized-views | where Name == {kql_literal(name, 'string')} | project Name",
                            "Database Viewer",
                            f"Wait for async materialized view {name}",
                        )
                    ).dicts()
                    if check:
                        break
                    time.sleep(1.0)
            if part_cmd := view.partitioning_command():
                command(part_cmd, "Database Admin", f"Set partitioning policy for materialized view {name}")
            command(view.retention_command(tables), "Database Admin", f"Set retention policy for materialized view {name}")
            views_created.append(name)
        except StorePermissionError:
            raise
        except StoreError as exc:
            log.warning("Could not create materialized view %s: %s", name, exc)

    reg_cmd = _registry_function_command()
    reg_body = reg_cmd[reg_cmd.index("{"):].strip()
    if " ".join(state.functions.get("aictl_nodes", "").split()) != " ".join(reg_body.split()):
        command(reg_cmd, "Database User (create) or Function Admin", "Create or alter aictl_nodes function")

    fp = L.fingerprint()
    epoch = (
        uuid.uuid4().hex
        if reset
        else (
            (state.database_layout.data_epoch if state.database_layout and state.database_layout.data_epoch else "")
            or (state.node_layout.data_epoch if state.node_layout and state.node_layout.data_epoch else "")
            or uuid.uuid4().hex
        )
    )
    if state.database_layout is None or state.database_layout.fingerprint != fp or reset:
        command(
            record_command(
                version=L.LAYOUT_VERSION,
                compatible_since=L.COMPATIBLE_SINCE,
                schema_fingerprint=fp,
                epoch=epoch,
                node_id="",
                kind="database",
                detail="v2 shared tables",
            ),
            "Database User or Table Ingestor",
            "Record database layout",
        )
    if node_id and (
        reset
        or state.node_layout is None
        or state.node_layout.version < L.LAYOUT_VERSION
        or state.node_layout.fingerprint != fp
    ):
        command(
            record_command(
                version=L.LAYOUT_VERSION,
                compatible_since=L.COMPATIBLE_SINCE,
                schema_fingerprint=fp,
                epoch=epoch,
                node_id=node_id,
                kind="layout",
                detail=origin if (state.node_layout is None or reset) else "upgrade",
            ),
            "Database User or Table Ingestor",
            "Record node layout",
        )

    kept = not reset and bool(state.stored and state.stored.epoch_kept_data)
    layout_summary = {
        **L.summary(verdict, state.stored, epoch, warning, state.node_list()),
        "epoch_kept_data": kept,
    }
    return SchemaStatus(
        streaming_available=streaming,
        warning=warning,
        verdict=verdict,
        data_epoch=epoch,
        fingerprint=fp,
        tables_created=tuple(created),
        tables_widened=tuple(widened),
        views_created=tuple(views_created),
        layout=layout_summary,
        epoch_kept_data=kept,
    )
