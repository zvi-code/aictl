# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""Native Kusto v2 materialized views: 15 entity current-state views and 6 aggregate rollups.

Entity ``*_current`` views apply ``summarize arg_max(_v, *)`` over mutable tables so queries
never scan version history. Aggregate rollup views sit directly over append-once fact tables,
replacing the Layout 14 polling ``TotalsKeeper`` completely.
"""

from __future__ import annotations

import json
from collections.abc import Mapping
from dataclasses import dataclass
from types import MappingProxyType
from typing import Any, Literal

from .client import quote
from .tables import PARTITION_REFERENCE, TABLES, TableV2, retention_timespan

ViewKind = Literal["current", "rollup"]

CURRENT_FOLDER = "aictl/v2/current"
ROLLUP_FOLDER = "aictl/v2/rollups"
VIEWS_QUERY = ".show materialized-views | project Name, SourceTable, IsEnabled, Query"


@dataclass(frozen=True, slots=True)
class MaterializedViewV2:
    name: str
    source_table: str
    kind: ViewKind
    query: str
    folder: str
    auto_update_schema: bool = True
    partition_column: str | None = None
    partition_days: int = 1
    docstring: str = ""

    def partitioning_policy(self) -> dict[str, Any] | None:
        if not self.partition_column:
            return None
        return {
            "PartitionKeys": [
                {
                    "ColumnName": self.partition_column,
                    "Kind": "UniformRange",
                    "Properties": {
                        "Reference": PARTITION_REFERENCE,
                        "RangeSize": f"{self.partition_days}.00:00:00",
                        "OverrideCreationTime": False,
                    },
                }
            ],
            "EffectiveDateTime": PARTITION_REFERENCE,
        }

    def create_command(self, *, backfill: bool = False) -> str:
        options = []
        if backfill:
            options.append("backfill=true")
        if self.auto_update_schema:
            options.append("autoUpdateSchema=true")
        options.append(f"folder={json.dumps(self.folder)}")
        doc = self.docstring or json.dumps(
            {"aictl": "v2 materialized view", "kind": self.kind, "source": self.source_table},
            separators=(",", ":"),
        )
        options.append(f"docString={json.dumps(doc)}")
        return (
            f".create {'async ' if backfill else ''}ifnotexists materialized-view with ({', '.join(options)}) "
            f"{quote(self.name)} on table {quote(self.source_table)}\n"
            f"{{\n{self.query}\n}}"
        )

    def alter_command(self) -> str:
        options = []
        if self.auto_update_schema:
            options.append("autoUpdateSchema=true")
        options.append(f"folder={json.dumps(self.folder)}")
        doc = self.docstring or json.dumps(
            {"aictl": "v2 materialized view", "kind": self.kind, "source": self.source_table},
            separators=(",", ":"),
        )
        options.append(f"docString={json.dumps(doc)}")
        return (
            f".alter materialized-view with ({', '.join(options)}) "
            f"{quote(self.name)} on table {quote(self.source_table)}\n"
            f"{{\n{self.query}\n}}"
        )

    def retention_command(self, tables: Mapping[str, TableV2] = TABLES) -> str:
        period = retention_timespan(tables[self.source_table].retention_period_hours)
        policy = json.dumps({"SoftDeletePeriod": period, "Recoverability": "Enabled"})
        return f".alter materialized-view {quote(self.name)} policy retention {json.dumps(policy)}"

    def partitioning_command(self) -> str | None:
        policy = self.partitioning_policy()
        if policy is None:
            return None
        return f".alter materialized-view {quote(self.name)} policy partitioning {json.dumps(json.dumps(policy))}"


def _current_view(
    source_table: str,
    *,
    hourly: bool = False,
) -> MaterializedViewV2:
    spec = TABLES[source_table]
    if spec.write_mode != "mutable":
        raise ValueError(f"{source_table} is not a mutable table")
    keys = ", ".join(quote(c) for c in spec.key)
    if hourly:
        if not spec.time_column:
            raise ValueError(f"{source_table} requires time_column for hourly current view")
        query = (
            f"{quote(source_table)}\n"
            f"| extend event_hour = bin({quote(spec.time_column)}, 1h)\n"
            f"| summarize arg_max(_v, *) by event_hour, {keys}"
        )
        partition_col = "event_hour"
    else:
        query = f"{quote(source_table)}\n| summarize arg_max(_v, *) by {keys}"
        partition_col = None
    return MaterializedViewV2(
        name=f"{source_table}_current",
        source_table=source_table,
        kind="current",
        query=query,
        folder=CURRENT_FOLDER,
        auto_update_schema=True,
        partition_column=partition_col,
    )


# ── 15 entity *_current MVs ────────────────────────────────────────────────
_CURRENT_SPEC: tuple[tuple[str, bool], ...] = (
    ("sessions", False),
    ("agents", False),
    ("session_turns", True),
    ("workflow_runs", False),
    ("autopilot_objectives", False),
    ("session_artifacts", False),
    ("session_folders", False),
    ("session_context_items", False),
    ("session_digests", False),
    ("workspace_files", False),
    ("session_sources", False),
    ("schema_observations", False),
    ("investigations", False),
    ("investigation_sections", False),
    ("investigation_items", False),
)

# ── Aggregate rollup MVs over append-once fact tables ──────────────────────
# Kusto materialized views require plain column arguments inside sum()/min()/max()
# and count()/countif(); sum() ignores nulls natively.
_ROLLUP_VIEWS: tuple[MaterializedViewV2, ...] = (
    MaterializedViewV2(
        name="requests_transport_hourly_mv",
        source_table="requests",
        kind="rollup",
        folder=ROLLUP_FOLDER,
        auto_update_schema=False,
        partition_column="event_hour",
        partition_days=1,
        query=(
            "requests\n"
            "| summarize\n"
            "    calls = count(),\n"
            "    ws_fallbacks = countif(isnotempty(websocket_fallback_reason)),\n"
            "    ws_fallback_after_ms_sum = sum(websocket_fallback_after_ms),\n"
            "    thinking_dropped_calls = countif(thinking_dropped_blocks > 0),\n"
            "    thinking_dropped_blocks_sum = sum(thinking_dropped_blocks),\n"
            "    ttft_samples = countif(isnotnull(ttft_ms)),\n"
            "    ttft_ms_sum = sum(ttft_ms),\n"
            "    itl_samples = countif(isnotnull(inter_token_latency_ms)),\n"
            "    itl_ms_sum = sum(inter_token_latency_ms)\n"
            "  by event_hour = bin(ts, 1h), node_id, tool, model, effort"
        ),
    ),
    MaterializedViewV2(
        name="session_hourly_rollup_mv",
        source_table="requests",
        kind="rollup",
        folder=ROLLUP_FOLDER,
        auto_update_schema=False,
        partition_column="event_hour",
        partition_days=1,
        query=(
            "requests\n"
            "| summarize\n"
            "    calls = count(),\n"
            "    errors = countif(is_error),\n"
            "    input_tokens = sum(input_tokens),\n"
            "    output_tokens = sum(output_tokens),\n"
            "    cache_read_tokens = sum(cache_read_tokens),\n"
            "    cache_creation_tokens = sum(cache_creation_tokens),\n"
            "    thinking_tokens = sum(thinking_tokens),\n"
            "    nano_aiu = sum(nano_aiu),\n"
            "    estimated_list_usd = sum(estimated_list_usd),\n"
            "    billed_cost_usd = sum(billed_cost_usd),\n"
            "    billed_cost_calls = countif(isnotnull(billed_cost_usd)),\n"
            "    duration_ms_sum = sum(duration_ms),\n"
            "    first_ts = min(ts),\n"
            "    last_ts = max(ts)\n"
            "  by event_hour = bin(ts, 1h), node_id, session_id, agent_id, tool, model, provider_id, effort"
        ),
    ),
    MaterializedViewV2(
        name="session_tools_hourly_mv",
        source_table="tool_invocations",
        kind="rollup",
        folder=ROLLUP_FOLDER,
        auto_update_schema=False,
        partition_column="event_hour",
        partition_days=1,
        query=(
            "tool_invocations\n"
            "| summarize\n"
            "    calls = count(),\n"
            "    errors = countif(is_error),\n"
            "    tests = countif(is_test_run),\n"
            "    test_failures = countif(is_test_run and is_error),\n"
            "    edits = countif(is_edit),\n"
            "    denied = countif(confirm == 'denied'),\n"
            "    blocked = countif(confirm == 'blocked'),\n"
            "    duration_ms_sum = sum(duration_ms),\n"
            "    confirm_wait_ms_sum = sum(confirm_wait_ms),\n"
            "    input_bytes = sum(input_bytes),\n"
            "    output_bytes = sum(output_bytes)\n"
            "  by event_hour = bin(ts, 1h), node_id, session_id, agent_id, tool, tool_name, category, mcp_server, sandboxed"
        ),
    ),
    MaterializedViewV2(
        name="daily_skill_usage_mv",
        source_table="skill_uses",
        kind="rollup",
        folder=ROLLUP_FOLDER,
        auto_update_schema=False,
        partition_column="day",
        partition_days=7,
        query=(
            "skill_uses\n"
            "| summarize\n"
            "    uses = count(),\n"
            "    ref_uses = countif(event_kind == 'invoked_ref')\n"
            "  by day = bin(ts, 1d), node_id, tool, name, trigger, source, plugin_name"
        ),
    ),
    MaterializedViewV2(
        name="daily_fusion_mv",
        source_table="fusion_runs",
        kind="rollup",
        folder=ROLLUP_FOLDER,
        auto_update_schema=False,
        partition_column="day",
        partition_days=7,
        query=(
            "fusion_runs\n"
            "| summarize\n"
            "    runs = count(),\n"
            "    degraded = countif(isnotempty(degraded_reason)),\n"
            "    duration_ms_sum = sum(duration_ms),\n"
            "    nano_aiu = sum(nano_aiu),\n"
            "    requests = sum(request_count)\n"
            "  by day = bin(ts, 1d), node_id, synthetic_model, pattern, policy, primary_model, final_source_model, outcome"
        ),
    ),
    MaterializedViewV2(
        name="daily_hook_health_mv",
        source_table="hook_executions",
        kind="rollup",
        folder=ROLLUP_FOLDER,
        auto_update_schema=False,
        partition_column="day",
        partition_days=7,
        query=(
            "hook_executions\n"
            "| summarize\n"
            "    runs = count(),\n"
            "    failures = countif(not(success)),\n"
            "    duration_ms_sum = sum(duration_ms)\n"
            "  by day = bin(ts, 1d), node_id, tool, hook_type, source"
        ),
    ),
)

VIEWS: Mapping[str, MaterializedViewV2] = MappingProxyType({
    **{v.name: v for v in (_current_view(tbl, hourly=hourly) for tbl, hourly in _CURRENT_SPEC)},
    **{v.name: v for v in _ROLLUP_VIEWS},
})


def drop_command(name: str) -> str:
    return f".drop materialized-view {quote(name)} ifexists"


def owned_view(name: str) -> bool:
    return name in VIEWS
