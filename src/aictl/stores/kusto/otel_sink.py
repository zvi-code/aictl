# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""OTel sink targeting the unified shared Layout 15 ``OTEL*`` tables.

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
import socket
import threading
import time
from collections import OrderedDict
from collections.abc import Iterable, Mapping
from typing import Any

from . import otel
from .writer import KustoWriter

LINGER_S = 0.2
MAX_PENDING_BYTES = 64 * 1024 * 1024

_DYNAMIC_FIELDS: dict[str, frozenset[str]] = {
    "OTELTraces": frozenset({
        "ResourceAttributes", "TraceAttributes", "Events", "Links",
        "ReportedSkillNames", "ReportedMcpServers", "FinishReasons", "ReportedCustomAgentNames",
        "ReportedContext",
    }),
    "OTELLogs": frozenset({"ResourceAttributes", "LogsAttributes"}),
    "OTELMetrics": frozenset({"ResourceAttributes", "MetricAttributes"}),
}
_REAL_FIELDS = frozenset({
    "DurationMs", "ServerDurationMs", "TimeToFirstChunkMs", "TimeToFirstTokenMs",
    "CopilotCost", "CostUsd", "MetricValue",
})
_HTTP_FIELDS = frozenset({"HttpStatusCode", "StatusCode"})

_CONVERTERS = {
    "logs": otel.convert_logs,
    "metrics": otel.convert_metrics,
    "traces": otel.convert_traces,
}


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
    from .tables import TABLES

    allowed = set(dict(TABLES[table].columns)) - {"node_id"}
    dyn_cols = _DYNAMIC_FIELDS.get(table, frozenset())
    out: dict[str, Any] = {}
    for k, v in row.items():
        if k == "node_id" or k not in allowed:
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
        writer: KustoWriter | Any,
        *,
        drop_unattributed_metrics: bool = True,
        payload_cache_size: int = 50_000,
    ) -> None:
        self.writer = writer
        self.drop_unattributed_metrics = drop_unattributed_metrics
        self._payload_capacity = max(0, payload_cache_size)
        self._payloads: OrderedDict[tuple[str, int], None] = OrderedDict()
        self._payload_lock = threading.Lock()
        self._payload_losses = 0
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
        # This writer owns one node. Only dictionary chunks, never their referencing
        # spans/logs, are shared across HTTP requests (including concurrent requests).
        with self._payload_lock:
            _, before = self._payload_state()
            fresh: dict[tuple[str, int], dict[str, Any]] = {}
            for row in rows:
                key = (row["PayloadId"], row["ChunkNo"])
                if key in self._payloads:
                    self._payloads.move_to_end(key)
                elif key not in fresh:
                    fresh[key] = _normalize_otel_row("OTELPayloads", row)
            if not fresh:
                return 0
            count = self._emit("OTELPayloads", list(fresh.values()))
            no_losses, after = self._payload_state()
            if no_losses and (before is None or after is not None and after - before >= count):
                self._payloads.update(dict.fromkeys(fresh))
                while len(self._payloads) > self._payload_capacity:
                    self._payloads.popitem(last=False)
            return count

    def _payload_state(self) -> tuple[bool, int | None]:
        # append() queues rows; a failed network flush retains them, but queue
        # overflow can silently evict chunks. In that case prefer replay to a dangling reference.
        if not hasattr(self.writer, "health"):
            return True, None
        health = self.writer.health()
        table = health.get("tables", {}).get("OTELPayloads", {})
        losses = table.get("rows_dropped", 0) + table.get("lost_at_exit", 0)
        total = (sum(table.get(k, 0) for k in ("queue_depth", "in_flight", "rows_sent"))
                 if isinstance(self.writer, KustoWriter) else None)
        if losses != self._payload_losses or health.get("status") == "disabled":
            self._payloads.clear()
            self._payload_losses = losses
            return False, total
        return True, total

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


class OtelExportWriter:
    """Convert live OTLP HTTP payloads and route them through ``OtelV2Sink`` into Layout 15."""

    def __init__(self, writer: KustoWriter | Any, node_id: str, *, drop_unattributed_metrics: bool = True) -> None:
        self.writer = writer
        self.node_id = node_id
        self.sink = OtelV2Sink(writer, drop_unattributed_metrics=drop_unattributed_metrics)
        self._lock = threading.Lock()
        self._requests = 0
        self._convert_errors = 0
        self._converted: dict[str, int] = {}

    def ingest(self, signal: str, data: dict[str, Any], *, keep_text: bool, admit_metrics: Any) -> None:
        converted = _CONVERTERS[signal](
            data, received_ns=time.time_ns(), host=socket.gethostname(), node_id=self.node_id, keep_text=keep_text
        )
        malformed = bool(converted.stats.get("bad_records") and not any(converted.rows.values()))
        with self._lock:
            self._requests += 1
            self._convert_errors += int(malformed)
            for name, count in converted.stats.items():
                self._converted[name] = self._converted.get(name, 0) + count
        if malformed:
            raise ValueError("No valid records in the export")
        if signal == "metrics":
            metrics = admit_metrics(
                converted.rows[otel.METRICS],
                series=lambda row: (
                    row["MetricName"], row["MetricType"], row["StartTime"],
                    otel.json_line(row["ResourceAttributes"]), otel.json_line(row["MetricAttributes"]),
                ),
                value=lambda row: row["MetricValue"],
                identity=lambda row: row["RowKey"],
                suppress=lambda row: row["MetricType"] == "Gauge" or row["Temporality"] != "Delta",
            )
            accepted = {row["RowKey"] for row in metrics}
            converted.rows[otel.METRICS] = metrics
            converted.rows[otel.PAYLOADS] = [
                row for row in converted.rows[otel.PAYLOADS] if row["SourceRowKey"] in accepted
            ]
        dispatch = {
            otel.TRACES: self.sink.write_traces,
            otel.PAYLOADS: self.sink.write_payloads,
            otel.LOGS: self.sink.write_logs,
            otel.METRICS: self.sink.write_metrics,
        }
        for table, rows in converted.rows.items():
            if rows and table in dispatch:
                dispatch[table](rows)

    def stats(self) -> dict[str, Any]:
        tables = self.writer.health().get("tables", {})
        raw = {name: tables[name] for name in (otel.LOGS, otel.METRICS, otel.TRACES, otel.PAYLOADS) if name in tables}
        rows = list(raw.values())
        latest_error = max(
            (row for row in rows if row.get("last_error_at")),
            key=lambda row: row["last_error_at"],
            default={},
        )
        pending = sum(row["queue_depth"] + row["in_flight"] for row in rows)
        sent = sum(row["rows_sent"] for row in rows)
        dropped = sum(row["rows_dropped"] for row in rows)
        with self._lock:
            stats = {
                "requests": self._requests,
                "convert_errors": self._convert_errors,
                "converted": dict(self._converted),
            }
        return {
            **stats,
            "pending_rows": pending,
            "pending_bytes": sum(row["queue_bytes"] for row in rows),
            "rows_queued": pending + sent + dropped + sum(row["lost_at_exit"] for row in rows),
            "rows_sent": sent,
            "rows_dropped_queue_full": dropped,
            "rows_dropped_unattributed_metrics": self.sink.dropped_unattributed_metrics,
            "rows_rejected": 0,
            "ingest_requests": sum(row.get("ingest_requests", row.get("requests", 0)) for row in rows),
            "ingest_failures": sum(row.get("ingest_failures", row.get("failures", 0)) for row in rows),
            "bytes_sent": sum(row["bytes_sent"] for row in rows),
            "last_sent_at": max((row["last_sent_at"] for row in rows if row.get("last_sent_at")), default=None),
            "last_error": latest_error.get("last_error"),
            "last_error_at": latest_error.get("last_error_at"),
            "tables": {
                name: {
                    "ingestion": row.get("mode"),
                    "rows_sent": row["rows_sent"],
                    "rows_waiting": row["queue_depth"],
                }
                for name, row in raw.items()
            },
        }
