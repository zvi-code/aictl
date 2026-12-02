# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""Layout versioning and schema fingerprinting for Kusto (Layout 15+)."""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

from ..base import StoreConfigurationError

LAYOUT_VERSION = 16
COMPATIBLE_SINCE = 15


@dataclass(frozen=True)
class Change:
    version: int
    reason: str
    breaks: bool


CHANGES: tuple[Change, ...] = (
    Change(
        15,
        "Unified Layout 15 Kusto backend: 56 shared physical tables across 7 domains with "
        "composite (UniformRange(ts, 1d), Hash(session_id, 64)) partitioning, immutable natural keys without "
        "mutable project, append-once completed facts paired with a 2h live_inflight table, 20 native Kusto "
        "materialized views (15 entity *_current + 5 aggregate rollups replacing TotalsKeeper), universal "
        "SHA-256 content_blobs, universal ext:dynamic overflow bags and schema_observations drift discovery, "
        "external-signal and workspace-inventory tables (workspace_file_changes, git_head_moves, session_aliases, "
        "workspace_files, workspace_file_versions, session_loaded_files, runtime_events), dual model/model_raw "
        "and separated nano_aiu/billed_cost_usd/estimated_list_usd, multi-tool capability contracts, and strict "
        "null semantics without legacy SQLite columns.",
        breaks=True,
    ),
    Change(
        16,
        "Additive telemetry promotion: requests thinking_dropped_reasons, websocket_fallback_*, "
        "parent_tool_call_id, max_output_tokens; session_turns.slash_command; requests_transport_hourly_mv rollup MV.",
        breaks=False,
    ),
)


def fingerprint() -> str:
    """Deterministic SHA-256 over all tables, columns, keys, partitioning, write modes, and MVs."""
    from .tables import TABLES
    from .views import VIEWS

    spec = {
        "layout_version": LAYOUT_VERSION,
        "tables": {
            name: {
                "columns": [list(c) for c in table.columns],
                "key": list(table.key),
                "domain": table.domain,
                "write_mode": table.write_mode,
                "partition": table.partition,
                "time_column": table.time_column,
                "session_column": table.session_column,
                "tombstone": table.tombstone,
                "retention_class": table.retention_class,
            }
            for name, table in sorted(TABLES.items())
        },
        "views": {
            name: {
                "source_table": view.source_table,
                "kind": view.kind,
                "query": view.query,
                "auto_update_schema": view.auto_update_schema,
                "partition_column": view.partition_column,
                "partition_days": view.partition_days,
            }
            for name, view in sorted(VIEWS.items())
        },
    }
    return hashlib.sha256(json.dumps(spec, sort_keys=True).encode("utf-8")).hexdigest()


@dataclass(frozen=True)
class StoredLayout:
    version: int
    compatible_since: int
    fingerprint: str = ""
    data_epoch: str = ""
    aictl_version: str = ""
    written_at: str = ""
    origin: str = ""

    @property
    def epoch_kept_data(self) -> bool:
        return self.origin in ("migrate", "upgrade")


UNVERSIONED = StoredLayout(0, 0)

NEW = "new"
CURRENT = "current"
UPGRADE = "upgrade"
RESET = "reset"
NEWER = "newer"
COMPATIBLE = frozenset({NEW, CURRENT, UPGRADE})


def breaking_changes(stored_version: int) -> list[Change]:
    return [c for c in CHANGES if stored_version < c.version <= LAYOUT_VERSION and c.breaks]


def assess(stored: StoredLayout | None, *, has_data: bool) -> str:
    if stored is None:
        if not has_data:
            return NEW
        stored = UNVERSIONED
    if stored.compatible_since > LAYOUT_VERSION:
        return NEWER
    if stored.version < COMPATIBLE_SINCE or breaking_changes(stored.version):
        return RESET
    return UPGRADE if stored.version < LAYOUT_VERSION else CURRENT


def describe(stored: StoredLayout | None) -> str:
    if stored is None:
        return "none (no aictl data)"
    return str(stored.version) if stored.version else "0 (no version recorded)"


def changelog_lines(changes: list[Change] | tuple[Change, ...] = CHANGES) -> list[str]:
    lines = []
    for change in changes:
        tag = "breaks compatibility: reset" if change.breaks else "additive"
        lines.append(f"  layout {change.version} ({tag}): {change.reason}")
    return lines


def target_options(cluster: str, database: str) -> str:
    return f" --kusto-cluster {cluster} --kusto-database {database}" if cluster else ""


def message(verdict: str, stored: StoredLayout | None, *, cluster: str, database: str, node: str = "") -> str:
    where = f"{database} on {cluster}" if cluster else database
    found = stored.version if stored is not None else 0
    if verdict == NEWER:
        return (
            f"Kusto database {where} (node {node or '<database>'}) uses layout {found} "
            f"(compatible since {stored.compatible_since if stored else 0}); this aictl supports up to "
            f"layout {LAYOUT_VERSION}. Upgrade aictl."
        )
    target = target_options(cluster, database)
    return (
        f"Database {where} (node {node or '<database>'}) has incompatible layout {found}; "
        f"this aictl requires layout >= {COMPATIBLE_SINCE} (writes layout {LAYOUT_VERSION}). "
        f"Provision a fresh database or run: aictl db reset --all-nodes{target}"
    )


class StoreLayoutError(StoreConfigurationError):
    def __init__(self, verdict: str, stored: StoredLayout | None, *, cluster: str = "", database: str = "",
                 node: str = "") -> None:
        self.verdict = verdict
        self.stored = stored
        self.cluster = cluster
        self.database = database
        self.node = node
        super().__init__(message(verdict, stored, cluster=cluster, database=database, node=node))


class V2LayoutError(StoreLayoutError):
    pass


class LayoutResetRequired(V2LayoutError):
    pass


class LayoutNewerError(V2LayoutError):
    pass


ERRORS: dict[str, type[V2LayoutError]] = {
    RESET: LayoutResetRequired,
    NEWER: LayoutNewerError,
}


def rule_violations(changes: tuple[Change, ...] = CHANGES, *, latest: int = LAYOUT_VERSION,
                    compatible_since: int = COMPATIBLE_SINCE) -> list[str]:
    problems = []
    versions = [c.version for c in changes]
    if not versions or versions != sorted(set(versions)) or versions[-1] != latest:
        problems.append(f"CHANGES must list each version once, in order, ending at LAYOUT_VERSION {latest}")
    breaking = [c.version for c in changes if c.breaks]
    if breaking and compatible_since != max(breaking):
        problems.append(f"COMPATIBLE_SINCE {compatible_since} must be the newest breaking version {max(breaking)}")
    return problems


def summary(verdict: str, stored: StoredLayout | None, epoch: str, warning: str | None = None,
            nodes: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    nodes = nodes or []
    return {
        "version": LAYOUT_VERSION,
        "compatible_since": COMPATIBLE_SINCE,
        "data_epoch": epoch,
        "stored_version": None if stored is None else stored.version,
        "verdict": verdict,
        "warning": warning,
        "nodes": nodes,
        "excluded": sum(1 for node in nodes if not node.get("included")),
        "mode": "shared_v2",
        "legacy_tables": [],
    }


def utc_text(value: object) -> str:
    """A time as ``2026-11-22 21:14:03 UTC``; "unknown" when missing or year <= 1."""
    if isinstance(value, str):
        try:
            value = datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError:
            return "unknown"
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        try:
            value = datetime.fromtimestamp(value, timezone.utc)
        except (OverflowError, OSError, ValueError):
            return "unknown"
    if not isinstance(value, datetime) or value.year <= 1:
        return "unknown"
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
