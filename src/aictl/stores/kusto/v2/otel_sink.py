# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""OTel v2 sink targeting the unified shared Layout 15 ``OTEL*`` tables.

Fixes two Layout 14 defects:
1. Drops unattributed ``OTELMetrics`` SDK histogram bucket rows (empty ``SessionId``)
   by default so ``OTELMetrics`` does not accumulate millions of unattributed rows.
2. Normalizes ``DurationMs`` to ``real`` and parses JSON-encoded array/object attributes
   (``ReportedSkillNames``, ``ReportedMcpServers``, ``FinishReasons``,
   ``ReportedCustomAgentNames``) into native Kusto ``dynamic`` values.
"""

from __future__ import annotations

import json
import math
from collections.abc import Iterable, Mapping
from typing import Any

from .writer import KustoV2Writer

_DYNAMIC_FIELDS: dict[str, frozenset[str]] = {
    "OTELTraces": frozenset({
        "ResourceAttributes", "TraceAttributes", "Events", "Links",
        "ReportedSkillNames", "ReportedMcpServers", "FinishReasons", "ReportedCustomAgentNames",
    }),
    "OTELLogs": frozenset({"ResourceAttributes", "LogsAttributes"}),
    "OTELMetrics": frozenset({"ResourceAttributes", "MetricAttributes"}),
}
_REAL_FIELDS = frozenset({"DurationMs", "ServerDurationMs", "TimeToFirstChunkMs", "TimeToFirstTokenMs", "CopilotCost", "CostUsd", "MetricValue"})
_HTTP_FIELDS = frozenset({"HttpStatusCode", "StatusCode"})


def _parse_dynamic(val: Any) -> Any:
    if val is None or isinstance(val, (dict, list)):
        return val
    if isinstance(val, str):
        text = val.strip()
        if not text:
            return None
        try:
            return json.loads(text)
        except ValueError:
            return {"_raw_text": text}
    return None


def _normalize_otel_row(table: str, row: Mapping[str, Any]) -> dict[str, Any]:
    dyn_cols = _DYNAMIC_FIELDS.get(table, frozenset())
    out: dict[str, Any] = {}
    for k, v in row.items():
        if k == "node_id":
            continue
        if k in dyn_cols:
            out[k] = _parse_dynamic(v)
        elif k in _REAL_FIELDS:
            if v is None or isinstance(v, bool):
                out[k] = None
            elif isinstance(v, (int, float)) and math.isfinite(float(v)):
                out[k] = float(v)
            else:
                out[k] = None
        elif k in _HTTP_FIELDS:
            if isinstance(v, int) and not isinstance(v, bool) and 100 <= v <= 599:
                out[k] = v
            else:
                out[k] = None
        else:
            out[k] = v
    return out


class OtelV2Sink:
    """Adapter writing normalized OpenTelemetry rows into Layout 15 ``OTEL*`` tables."""

    def __init__(
        self,
        writer: KustoV2Writer | Any,
        *,
        drop_unattributed_metrics: bool = True,
    ) -> None:
        self.writer = writer
        self.drop_unattributed_metrics = drop_unattributed_metrics
        self.written: dict[str, int] = {"OTELTraces": 0, "OTELPayloads": 0, "OTELLogs": 0, "OTELMetrics": 0}
        self.dropped_unattributed_metrics: int = 0

    def _emit(self, table: str, rows: list[dict[str, Any]]) -> int:
        if not rows:
            return 0
        if hasattr(self.writer, "append"):
            self.writer.append(table, rows)
        else:
            self.writer.emit_many(table, rows)
        self.written[table] = self.written.get(table, 0) + len(rows)
        return len(rows)

    def write_traces(self, rows: Iterable[Mapping[str, Any]]) -> int:
        normalized = [_normalize_otel_row("OTELTraces", r) for r in rows]
        return self._emit("OTELTraces", normalized)

    def write_payloads(self, rows: Iterable[Mapping[str, Any]]) -> int:
        normalized = [_normalize_otel_row("OTELPayloads", r) for r in rows]
        return self._emit("OTELPayloads", normalized)

    def write_logs(self, rows: Iterable[Mapping[str, Any]]) -> int:
        normalized = [_normalize_otel_row("OTELLogs", r) for r in rows]
        return self._emit("OTELLogs", normalized)

    def write_metrics(self, rows: Iterable[Mapping[str, Any]]) -> int:
        kept: list[dict[str, Any]] = []
        for r in rows:
            sid = str(r.get("SessionId") or "").strip()
            if self.drop_unattributed_metrics and not sid:
                self.dropped_unattributed_metrics += 1
                continue
            kept.append(_normalize_otel_row("OTELMetrics", r))
        return self._emit("OTELMetrics", kept)
