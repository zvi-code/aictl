# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""Layout versioning and schema fingerprinting for Kusto v2 (Layout 15+)."""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass

from ...base import StoreConfigurationError

LAYOUT_VERSION = 15
COMPATIBLE_SINCE = 15


@dataclass(frozen=True)
class Change:
    version: int
    reason: str
    breaks: bool


CHANGES: tuple[Change, ...] = (
    Change(
        15,
        "Ground-up Kusto v2 backend (aictl_v2): 56 unified shared physical tables across 6 domains with "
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
)


def fingerprint() -> str:
    """Deterministic SHA-256 over all v2 tables, columns, keys, partitioning, write modes, and MVs."""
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


class V2LayoutError(StoreConfigurationError):
    def __init__(self, verdict: str, stored: StoredLayout | None, *, cluster: str = "", database: str = "",
                 node: str = "") -> None:
        self.verdict = verdict
        self.stored = stored
        where = f"{database} on {cluster}" if cluster else database
        found = stored.version if stored is not None else 0
        if verdict == NEWER:
            msg = (
                f"Kusto v2 database {where} (node {node or '<database>'}) uses layout {found} "
                f"(compatible since {stored.compatible_since if stored else 0}); this aictl supports up to "
                f"layout {LAYOUT_VERSION}. Upgrade aictl."
            )
        else:
            msg = (
                f"Database {where} (node {node or '<database>'}) has incompatible layout {found}; "
                f"v2 requires layout >= {COMPATIBLE_SINCE} (writes layout {LAYOUT_VERSION}). "
                "Provision a fresh aictl_v2 database rather than mixing layouts."
            )
        super().__init__(msg)
