# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""Fleet ops, live in-flight, runtime, workspace, and hash-gated catalog publisher for Kusto v2.

Implements the Phase 2 write-amplification and hygiene improvements:
- ``live_inflight`` (2h retention) isolates in-progress turns/tools/subagents from append-once facts.
- ``node_heartbeats`` (7d) and ``index_breakdowns`` (24h) replace 365d ``maintenance_state`` bloat.
- ``datapoint_catalog`` is SHA-256 hash-gated so daemon restarts emit zero duplicate rows.
- ``runtime_metrics`` drops ``otel.*`` duplicates so OTel series are never written twice.
- ``system_snapshots.cpu_per_core`` stores native ``dynamic`` JSON instead of stringified JSON.
"""

from __future__ import annotations

import hashlib
import json
import time
from collections.abc import Iterable, Mapping
from typing import Any

from .tables import TABLES


def catalog_content_hash(entries: Iterable[Mapping[str, Any]]) -> str:
    """Deterministic SHA-256 content hash for ``datapoint_catalog`` entries."""
    normalized = sorted(
        ({str(k): v for k, v in e.items() if k != "updated_at"} for e in entries),
        key=lambda d: str(d.get("key") or ""),
    )
    return hashlib.sha256(
        json.dumps(normalized, sort_keys=True, ensure_ascii=False, default=str).encode("utf-8")
    ).hexdigest()[:32]


class V2OpsPublisher:
    """Typed helper for operational, live in-flight, runtime, and workspace-change v2 tables."""

    def __init__(
        self,
        writer: Any,
        *,
        drop_otel_metric_duplicates: bool = True,
        published_catalog_hashes: set[str] | None = None,
    ) -> None:
        self.writer = writer
        self.drop_otel_metric_duplicates = drop_otel_metric_duplicates
        self._published_catalog_hashes: set[str] = set(published_catalog_hashes or ())
        self.dropped_otel_runtime_metrics: int = 0

    def _write(self, table: str, rows: list[dict[str, Any]]) -> None:
        if not rows:
            return
        spec = TABLES[table]
        if hasattr(self.writer, "upsert") and hasattr(self.writer, "append"):
            if spec.write_mode == "mutable":
                self.writer.upsert(table, rows)
            else:
                self.writer.append(table, rows)
        else:
            self.writer.emit_many(table, rows)

    # ── Hash-gated Datapoint Catalog ──────────────────────────────────────

    def publish_datapoint_catalog(
        self,
        entries: Iterable[Mapping[str, Any]],
        *,
        ts: float | None = None,
    ) -> tuple[str, int]:
        """Publish catalog entries ONCE per content SHA-256 hash. Returns ``(hash, rows_written)``."""
        items = [dict(e) for e in entries]
        if not items:
            return "", 0
        h = catalog_content_hash(items)
        if h in self._published_catalog_hashes:
            return h, 0
        when = ts if ts is not None else time.time()
        rows = [{**item, "catalog_hash": h, "updated_at": item.get("updated_at") or when} for item in items]
        self._write("datapoint_catalog", rows)
        self._published_catalog_hashes.add(h)
        return h, len(rows)

    # ── Live in-flight tracking (2h TTL) ──────────────────────────────────

    def publish_live_inflight(
        self,
        *,
        session_id: str,
        entity_kind: str,
        entity_id: str,
        tool: str,
        status: str = "running",
        agent_id: str | None = None,
        name: str | None = None,
        started_at: float | None = None,
        updated_at: float | None = None,
        detail: Mapping[str, Any] | None = None,
    ) -> None:
        now = updated_at if updated_at is not None else time.time()
        self._write("live_inflight", [{
            "session_id": session_id,
            "entity_kind": entity_kind,
            "entity_id": entity_id,
            "tool": tool,
            "agent_id": agent_id,
            "started_at": started_at if started_at is not None else now,
            "updated_at": now,
            "status": status,
            "name": name,
            "detail": dict(detail) if detail else None,
        }])

    def clear_live_inflight(self, *, session_id: str, entity_kind: str, entity_id: str) -> None:
        if hasattr(self.writer, "delete"):
            self.writer.delete("live_inflight", [{
                "session_id": session_id,
                "entity_kind": entity_kind,
                "entity_id": entity_id,
                "updated_at": time.time(),
            }])
        else:
            self.publish_live_inflight(
                session_id=session_id, entity_kind=entity_kind, entity_id=entity_id,
                tool="", status="completed",
            )

    # ── Fleet heartbeats, index breakdowns, data quality ──────────────────

    def publish_heartbeat(
        self,
        *,
        state: str,
        aictl_version: str,
        status: Mapping[str, Any] | None = None,
        ts: float | None = None,
    ) -> None:
        self._write("node_heartbeats", [{
            "ts": ts if ts is not None else time.time(),
            "state": state,
            "aictl_version": aictl_version,
            "status": dict(status) if status else None,
        }])

    def publish_index_breakdown(
        self,
        *,
        summary: Mapping[str, Any],
        breakdown: Mapping[str, Any] | list[Any],
        ts: float | None = None,
    ) -> None:
        self._write("index_breakdowns", [{
            "ts": ts if ts is not None else time.time(),
            "summary": dict(summary),
            "breakdown": breakdown,
        }])

    def publish_data_quality(
        self,
        *,
        component: str,
        source: str = "",
        kind: str = "ingester",
        status: str = "ok",
        severity: str = "info",
        message: str = "",
        count: int = 1,
        detail: Mapping[str, Any] | None = None,
        ts: float | None = None,
    ) -> None:
        now = ts if ts is not None else time.time()
        self._write("data_quality_status", [{
            "component": component,
            "source": source,
            "kind": kind,
            "status": status,
            "severity": severity,
            "message": message,
            "updated_at": now,
            "last_ok_at": now if status == "ok" else None,
            "count": count,
            "detail": dict(detail) if detail else None,
        }])

    # ── Host / Process / Runtime Metrics ──────────────────────────────────

    def publish_system_snapshot(
        self,
        *,
        cpu_percent: float | None = None,
        cpu_per_core: list[float] | None = None,
        memory_used_mb: float | None = None,
        memory_total_mb: float | None = None,
        host_cpu_percent: float | None = None,
        host_memory_used_mb: float | None = None,
        host_memory_total_mb: float | None = None,
        active_sessions: int | None = None,
        active_processes: int | None = None,
        daemon_pid: int | None = None,
        capture_mode: str | None = None,
        ingestion_mode: str | None = None,
        node_health_counters: Mapping[str, Any] | None = None,
        ts: float | None = None,
        extra: Mapping[str, Any] | None = None,
    ) -> None:
        row: dict[str, Any] = {
            "ts": ts if ts is not None else time.time(),
            "cpu_percent": cpu_percent,
            "cpu_per_core": cpu_per_core,
            "memory_used_mb": memory_used_mb,
            "memory_total_mb": memory_total_mb,
            "host_cpu_percent": host_cpu_percent,
            "host_memory_used_mb": host_memory_used_mb,
            "host_memory_total_mb": host_memory_total_mb,
            "active_sessions": active_sessions,
            "active_processes": active_processes,
            "daemon_pid": daemon_pid,
            "capture_mode": capture_mode,
            "ingestion_mode": ingestion_mode,
            "node_health_counters": dict(node_health_counters) if node_health_counters else None,
        }
        if extra:
            row.update(extra)
        self._write("system_snapshots", [row])

    def publish_runtime_metrics(self, rows: Iterable[Mapping[str, Any]]) -> int:
        kept: list[dict[str, Any]] = []
        for idx, r in enumerate(rows):
            metric = str(r.get("metric") or "")
            if self.drop_otel_metric_duplicates and metric.startswith("otel."):
                self.dropped_otel_runtime_metrics += 1
                continue
            item = dict(r)
            item.setdefault("seq", idx)
            item.setdefault("ts", time.time())
            kept.append(item)
        self._write("runtime_metrics", kept)
        return len(kept)

    # ── Workspace filesystem & git HEAD watcher events ────────────────────

    def publish_workspace_file_change(self, row: Mapping[str, Any]) -> None:
        self._write("workspace_file_changes", [dict(row)])

    def publish_git_head_move(self, row: Mapping[str, Any]) -> None:
        self._write("git_head_moves", [dict(row)])

    def publish_runtime_event(self, row: Mapping[str, Any]) -> None:
        self._write("runtime_events", [dict(row)])

    def publish_workspace_files(self, rows: Iterable[Mapping[str, Any]]) -> None:
        self._write("workspace_files", [dict(r) for r in rows])

    def publish_workspace_file_versions(self, rows: Iterable[Mapping[str, Any]]) -> None:
        self._write("workspace_file_versions", [dict(r) for r in rows])

    def publish_session_loaded_files(self, rows: Iterable[Mapping[str, Any]]) -> None:
        self._write("session_loaded_files", [dict(r) for r in rows])

OpsPublisher = V2OpsPublisher
