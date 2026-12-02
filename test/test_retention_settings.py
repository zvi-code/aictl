# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""Layout 15 retention classes, parsing, validation, and MV retention synchronization."""

from __future__ import annotations

import json

import pytest

from aictl.stores.kusto import retention as kusto_retention
from aictl.stores.kusto.client import Result
from aictl.stores.kusto.tables import (
    RETENTION_CLASSES,
    TABLE_RETENTION_CLASS,
    TABLES,
    format_period,
    parse_period,
    tables_with_retention,
    validate_retention,
)


def test_every_table_has_exactly_one_retention_class() -> None:
    assert TABLE_RETENTION_CLASS.keys() == TABLES.keys()
    assert set(TABLE_RETENTION_CLASS.values()) == set(RETENTION_CLASSES)
    assert TABLES["live_inflight"].retention_literal == "2h"
    assert TABLES["index_breakdowns"].retention_literal == "24h"
    assert TABLES["node_heartbeats"].retention_literal == "7d"
    assert TABLES["requests"].retention_literal == "365d"


def test_periods_and_validation() -> None:
    assert [parse_period(v) for v in ("2h", "24h", "36H", "7d", " 365d ", 2)] == [2, 24, 36, 168, 8760, 48]
    assert format_period(2) == "2h" and format_period(24) == "24h" and format_period(48) == "2d" and format_period(8760) == "365d"
    for bad in ("0h", "3651d", "1w", "1.5d", 1.5, True, "", None):
        with pytest.raises(ValueError):
            parse_period(bad)
    assert validate_retention({"thinking": "30d", "ephemeral_2h": "4h", "history_days": 180}) == {
        "thinking": 720,
        "ephemeral_2h": 4,
        "history": 4320,
    }
    with pytest.raises(ValueError, match="unknown v2 retention class"):
        validate_retention({"bogus": "3d"})


def test_tables_with_retention_and_mv_apply() -> None:
    shorter = tables_with_retention({"thinking": 30 * 24, "runtime": 7 * 24})
    assert shorter["session_thinking"].retention_days == 30
    assert shorter["OTELTraces"].retention_days == 7
    assert shorter["requests"].retention_days == 365

    details = Result(
        ("TableName", "RetentionPolicy", "TotalExtentSize", "DocString"),
        ("string", "string", "long", "string"),
        [
            ("requests", json.dumps({"SoftDeletePeriod": "365.00:00:00"}), 1000, ""),
            ("sessions", json.dumps({"SoftDeletePeriod": "365.00:00:00"}), 500, ""),
        ],
    )
    sent: list[str] = []

    def mgmt(cmd: str) -> Result:
        sent.append(cmd)
        return details

    change, lower = kusto_retention.plan("history", 180 * 24, mgmt)
    assert change == ["requests", "sessions"]
    assert lower == ["requests", "sessions"]
    applied = kusto_retention.apply(["requests", "sessions"], 180 * 24, mgmt)
    assert any("table ['requests']" in c and "180d" in c for c in applied)
    assert any("materialized-view ['session_hourly_rollup_mv']" in c and "180d" in c for c in applied)
    assert any("materialized-view ['sessions_current']" in c and "180d" in c for c in applied)
