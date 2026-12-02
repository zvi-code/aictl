# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""Verify OtelExportWriter and OtelV2Sink targeting Layout 15 shared OTEL* tables."""

from __future__ import annotations

import json
import time
from typing import Any

from aictl.stores.kusto.otel_sink import OtelExportWriter, OtelV2Sink
from aictl.stores.kusto.writer import KustoWriter


class _CaptureIngester:
    def __init__(self) -> None:
        self.rows: dict[str, list[dict[str, Any]]] = {}

    def ingest(self, table: str, rows: list[dict[str, Any]]) -> None:
        self.rows.setdefault(table, []).extend(rows)

    def ingest_lines(self, table: str, lines: list[str]) -> None:
        self.rows.setdefault(table, []).extend(json.loads(line) for line in lines)


def test_otel_v2_sink_drops_unattributed_metrics_and_normalizes_dynamic() -> None:
    ing = _CaptureIngester()
    writer = KustoWriter(ing, node_id="test-node", sanitize=False)
    sink = OtelV2Sink(writer, drop_unattributed_metrics=True)
    now = time.time()
    sink.write_metrics([
        {"Timestamp": now, "MetricName": "sdk.hist", "MetricValue": 1.5, "RowKey": "m1", "SessionId": ""},
        {"Timestamp": now, "MetricName": "gen_ai.tokens", "MetricValue": 42, "RowKey": "m2", "SessionId": "s1",
         "ResourceAttributes": '{"service.name":"copilot"}'},
    ])
    sink.write_traces([
        {"StartTime": now, "EndTime": now + 1, "RowKey": "t1", "SessionId": "s1", "DurationMs": 1000,
         "HttpStatusCode": 0, "ReportedSkillNames": '["a","b"]'},
    ])
    writer.flush()
    assert sink.dropped_unattributed_metrics == 1
    assert len(ing.rows["OTELMetrics"]) == 1
    assert ing.rows["OTELMetrics"][0]["ResourceAttributes"] == {"service.name": "copilot"}
    assert len(ing.rows["OTELTraces"]) == 1
    assert ing.rows["OTELTraces"][0]["HttpStatusCode"] is None
    assert ing.rows["OTELTraces"][0]["ReportedSkillNames"] == ["a", "b"]


def test_otel_export_writer_stats_shape() -> None:
    ing = _CaptureIngester()
    writer = KustoWriter(ing, node_id="test-node", sanitize=False)
    exp = OtelExportWriter(writer, "test-node")
    stats = exp.stats()
    assert stats["requests"] == 0
    assert stats["rows_dropped_unattributed_metrics"] == 0
