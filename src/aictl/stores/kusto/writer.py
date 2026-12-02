# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""Strict, bounded writer for Kusto v2 tables (Layout 15+).

Differences from Layout 14's ``KustoWriter``:
- Zero legacy SQLite columns (no ``rowid``, no duplicate hash ``id``, no unused ``_deleted``).
- Enforces table ``write_mode``: ``append_once`` tables reject ``upsert()`` and ``delete()``;
  ``mutable`` tables stamp ``_v`` and ``_deleted`` (where configured).
- Rejects sentinel anti-patterns at write time: epoch-0 timestamps (``<= 1970-01-02``),
  ``http_status == 0`` or outside ``100..599``, booleans passed for ``long``/``real``, and
  malformed JSON strings in ``dynamic`` columns.
- Keys never include mutable ``project``; ``node_id`` is always populated by the writer.
"""

from __future__ import annotations

import hashlib
import json
import logging
import math
import threading
import time
from collections import deque
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any

from ..base import InvalidRowError, Row, StoreError
from .client import next_version, retrying, schema_cache_behind
from .ingest import RowIngester, json_line
from .tables import TABLES, IngestionMode, TableV2

log = logging.getLogger(__name__)

_BATCH_BYTES = 900_000
_BATCH_ROWS = 1000
PACE_WAIT_S = 60.0
BLOB_CHUNK_CHARS = 200_000

# Reject epoch-0 sentinels (<= 1970-01-02) and millisecond unit bugs (> year 2200).
_EPOCH_MIN = 86_400.0
_EPOCH_MAX = 7_258_118_400.0
_HTTP_STATUS_COLUMNS = frozenset({"http_status", "HttpStatusCode", "StatusCode"})


@dataclass(frozen=True)
class _Pending:
    line: str
    size: int


@dataclass
class _Queue:
    rows: deque[_Pending] = field(default_factory=deque)
    size: int = 0
    in_flight: int = 0
    sent: int = 0
    dropped: int = 0
    lost: int = 0
    error: str | None = None
    requests: int = 0
    failures: int = 0
    bytes_sent: int = 0
    last_sent_at: float | None = None
    last_error_at: float | None = None


def epoch_datetime(seconds: float) -> str:
    """Convert Unix epoch seconds to an ISO-8601 UTC string with microsecond precision."""
    us = round(seconds * 1_000_000)
    stamp = datetime.fromtimestamp(us // 1_000_000, tz=timezone.utc).replace(microsecond=us % 1_000_000, tzinfo=None)
    return stamp.isoformat(timespec="microseconds") + "Z"


def _valid_datetime(value: Any) -> bool:
    if isinstance(value, datetime):
        ts = (value if value.tzinfo else value.replace(tzinfo=timezone.utc)).timestamp()
        return _EPOCH_MIN <= ts <= _EPOCH_MAX
    if isinstance(value, str):
        try:
            parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError:
            return False
        ts = (parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)).timestamp()
        return _EPOCH_MIN <= ts <= _EPOCH_MAX
    if type(value) in (int, float) and math.isfinite(value):
        return _EPOCH_MIN <= float(value) <= _EPOCH_MAX
    return False


def _valid_column(column: str, value: Any, kind: str) -> bool:
    if value is None:
        return True
    if kind == "string":
        return isinstance(value, str)
    if kind == "bool":
        return isinstance(value, bool)
    if kind == "long":
        if type(value) is not int or not (-(2**63) <= value < 2**63):
            return False
        if column in _HTTP_STATUS_COLUMNS and not (100 <= value <= 599):
            return False
        return True
    if kind == "real":
        return type(value) in (float, int) and math.isfinite(value)
    if kind == "datetime":
        return _valid_datetime(value)
    if kind == "dynamic":
        if isinstance(value, (dict, list)):
            return True
        if isinstance(value, str):
            try:
                json.loads(value)
            except ValueError:
                return False
            return True
        return False
    return False


def _stored_value(value: Any, kind: str) -> Any:
    if value is None:
        return None
    if kind == "datetime":
        if type(value) in (int, float):
            return epoch_datetime(float(value))
        if isinstance(value, datetime):
            if value.tzinfo is not None:
                value = value.astimezone(timezone.utc).replace(tzinfo=None)
            return value.isoformat(timespec="microseconds") + "Z"
        return value
    if kind == "dynamic" and isinstance(value, str):
        return json.loads(value)
    return value


def _coerce_value(column: str, value: Any, kind: str) -> tuple[bool, Any]:
    """Attempt safe type/sentinel coercion for tolerant ingestion. Returns ``(ok, coerced)``."""
    if value is None:
        return True, None
    if _valid_column(column, value, kind):
        return True, value
    if kind == "long":
        if column in _HTTP_STATUS_COLUMNS:
            # 0 is a common "unreported" sentinel from older tools; treat as null.
            if value == 0 or value == "0":
                return True, None
            if isinstance(value, str) and value.strip().isdigit():
                parsed = int(value.strip())
                return (True, parsed) if 100 <= parsed <= 599 else (False, None)
            return False, None
        if isinstance(value, str):
            text = value.strip()
            if text and (text.isdigit() or (text[0] in "+-" and text[1:].isdigit())):
                parsed = int(text)
                if -(2**63) <= parsed < 2**63:
                    return True, parsed
        if type(value) is float and math.isfinite(value) and value.is_integer():
            parsed = int(value)
            if -(2**63) <= parsed < 2**63:
                return True, parsed
        return False, None
    if kind == "real":
        if isinstance(value, str):
            try:
                parsed_f = float(value.strip())
            except ValueError:
                return False, None
            return (True, parsed_f) if math.isfinite(parsed_f) else (False, None)
        return False, None
    if kind == "bool":
        if type(value) is int and value in (0, 1):
            return True, bool(value)
        if isinstance(value, str) and value.strip().lower() in ("true", "false"):
            return True, value.strip().lower() == "true"
        return False, None
    if kind == "datetime":
        if type(value) in (int, float) and math.isfinite(value):
            num = float(value)
            if num == 0.0:
                return True, None
            if 1e11 <= num <= _EPOCH_MAX * 1000.0:
                sec = num / 1000.0
                if _EPOCH_MIN <= sec <= _EPOCH_MAX:
                    return True, sec
        return False, None
    if kind == "string":
        if isinstance(value, (dict, list)):
            return True, json.dumps(value, ensure_ascii=False, default=str)
        return True, str(value)
    if kind == "dynamic":
        if isinstance(value, str):
            return True, {"_raw_text": value}
        return True, {"_raw": str(value)}
    return False, None


def sanitize_row(spec: TableV2, row: Row, *, fallback_ts: float | None = None) -> dict[str, Any]:
    """Tolerantly normalize *row* to *spec* without dropping rows on drift or unknown fields.

    Unknown keys are swept into ``ext`` (when the table defines ``ext:dynamic``), sentinels such
    as ``http_status == 0`` or epoch-0 timestamps normalize to ``None``, stringified numbers are
    parsed, and irreconcilable non-key mismatches become ``None`` with originals recorded in
    ``ext._coerced``.
    """
    columns = dict(spec.columns)
    owned = {"node_id"}
    if spec.version:
        owned.add(spec.version)
    if spec.tombstone:
        owned.add(spec.tombstone)
    has_ext = "ext" in columns and columns["ext"] == "dynamic"
    ext: dict[str, Any] = {}
    if has_ext and isinstance(row.get("ext"), dict):
        ext = dict(row["ext"])
    coerced_notes: dict[str, Any] = {}
    cleaned: dict[str, Any] = {}

    for col, val in row.items():
        if col in owned:
            continue
        if col not in columns:
            if has_ext and val is not None:
                ext.setdefault(str(col), val)
            continue
        if col == "ext" and has_ext:
            if isinstance(val, dict):
                ext.update(val)
            elif val is not None:
                coerced_notes["ext"] = str(val)[:500]
            continue
        ok, new_val = _coerce_value(col, val, columns[col])
        if ok:
            cleaned[col] = new_val
        else:
            cleaned[col] = None
            coerced_notes[col] = val if isinstance(val, (int, float, bool, str)) else str(val)[:500]

    # Ensure partitioned tables always have a valid time_column without failing on missing/epoch-0 ts.
    if spec.partition in ("time", "session_time") and spec.time_column:
        if cleaned.get(spec.time_column) is None:
            cleaned[spec.time_column] = fallback_ts if fallback_ts is not None else time.time()
            if has_ext:
                ext["_ts_fallback"] = True
    if spec.partition == "session_time" and spec.session_column and spec.session_column in spec.empty_key_ok:
        cleaned.setdefault(spec.session_column, "")
    if has_ext:
        if coerced_notes:
            prev = ext.get("_coerced") if isinstance(ext.get("_coerced"), dict) else {}
            ext["_coerced"] = {**prev, **coerced_notes}
        if ext:
            cleaned["ext"] = ext
    return cleaned


def content_blob_rows(content: str, *, content_kind: str, first_seen_at: float | datetime) -> tuple[str, list[dict[str, Any]]]:
    """Compute SHA-256 ``blob_hash`` and chunked ``content_blobs`` rows for *content*."""
    raw = content.encode("utf-8", errors="replace")
    digest = hashlib.sha256(raw).hexdigest()
    chunks = [content[i : i + BLOB_CHUNK_CHARS] for i in range(0, len(content), BLOB_CHUNK_CHARS)] or [""]
    rows = [
        {
            "blob_hash": digest,
            "chunk_no": idx,
            "chunk_count": len(chunks),
            "content_kind": content_kind,
            "size_bytes": len(raw),
            "content": chunk,
            "first_seen_at": first_seen_at,
        }
        for idx, chunk in enumerate(chunks)
    ]
    return digest, rows


class KustoV2Writer:
    """Bounded, schema-strict writer targeting Kusto v2 shared tables."""

    def __init__(
        self,
        ingester: RowIngester | None,
        *,
        node_id: str,
        capture: bool = True,
        tables: Mapping[str, TableV2] = TABLES,
        max_rows: int = 10_000,
        max_bytes: int = 8_000_000,
        modes: Mapping[str, IngestionMode] | None = None,
        schema_warning: str | None = None,
        sanitize: bool = False,
    ) -> None:
        if max_rows < 1 or max_bytes < 1:
            raise ValueError("Queue row and byte limits must be positive")
        if capture and ingester is None:
            raise ValueError("Capture requires an ingester")
        self._ingester = ingester
        self._node_id = node_id
        self._capture = capture
        self._tables = tables
        self._max_rows = max_rows
        self._max_bytes = max_bytes
        self._modes = {name: spec.ingestion for name, spec in tables.items()}
        if modes is not None:
            self._modes.update(modes)
        self._warning = schema_warning
        self._sanitize = sanitize
        self._queues: dict[str, _Queue] = {}
        self._closed = False
        self._lock = threading.Lock()
        self._sent = threading.Condition(self._lock)
        self._batches_sent = 0
        self.sender_running = False
        self._flush_lock = threading.Lock()

    @property
    def node_id(self) -> str:
        return self._node_id

    def append(self, table: str, rows: Iterable[Row]) -> None:
        """Append immutable rows to an ``append_once`` table."""
        spec = self._require_table(table)
        if spec.write_mode != "append_once":
            raise InvalidRowError(f"{table} is mutable; use upsert() instead of append()")
        self._enqueue(table, spec, rows, delete=False)

    def upsert(self, table: str, rows: Iterable[Row]) -> None:
        """Write complete versions to a ``mutable`` table (stamps ``_v``)."""
        spec = self._require_table(table)
        if spec.write_mode != "mutable":
            raise InvalidRowError(f"{table} is append_once; use append() instead of upsert()")
        self._enqueue(table, spec, rows, delete=False)

    def delete(self, table: str, keys: Iterable[Row]) -> None:
        """Write tombstones to a ``mutable`` table that defines a tombstone column."""
        spec = self._require_table(table)
        if not spec.tombstone:
            raise InvalidRowError(f"{table} does not accept tombstones")
        self._enqueue(table, spec, keys, delete=True)

    def _require_table(self, name: str) -> TableV2:
        spec = self._tables.get(name)
        if spec is None:
            raise InvalidRowError(f"Unknown v2 table {name!r}")
        return spec

    def _enqueue(self, name: str, spec: TableV2, rows: Iterable[Row], *, delete: bool) -> None:
        if not self._capture:
            return
        owned = {"node_id"}
        if spec.version:
            owned.add(spec.version)
        if spec.tombstone:
            owned.add(spec.tombstone)
        columns = dict(spec.columns)
        allowed = set(columns) - owned
        for row in rows:
            with self._lock:
                if self._closed:
                    return
                line = self._encode(name, spec, row, columns, allowed, delete=delete)
                item = _Pending(line, len(line) + 1)
                queue = self._queues.setdefault(name, _Queue())
                if item.size > min(self._max_bytes, _BATCH_BYTES):
                    queue.dropped += 1
                    continue
                queue.rows.append(item)
                queue.size += item.size
                self._fit(queue)

    def _encode(
        self,
        name: str,
        spec: TableV2,
        row: Row,
        columns: dict[str, str],
        allowed: set[str],
        *,
        delete: bool,
    ) -> str:
        if not isinstance(row, dict):
            raise InvalidRowError(f"{name} expects row dictionaries")
        if self._sanitize and not delete:
            row = sanitize_row(spec, row)
        if unknown := row.keys() - allowed:
            raise InvalidRowError(f"{name}: unknown or writer-owned columns: {', '.join(sorted(map(str, unknown)))}")
        # Partitioned tables always require their time_column (and session_column unless explicitly empty-allowed).
        if spec.partition in ("time", "session_time") and spec.time_column:
            if row.get(spec.time_column) is None:
                raise InvalidRowError(f"{name}: partitioned table requires non-null {spec.time_column}")
        if spec.partition == "session_time" and spec.session_column and spec.session_column not in spec.empty_key_ok:
            if not row.get(spec.session_column):
                raise InvalidRowError(f"{name}: session_time partitioned table requires non-empty {spec.session_column}")
        # Check natural primary key columns.
        for col in spec.key:
            if col == "node_id":
                continue
            val = row.get(col)
            if val is None or (val == "" and col not in spec.empty_key_ok):
                raise InvalidRowError(f"{name}: primary key requires {col}")
        # Strict type and domain validation.
        for col, val in row.items():
            try:
                ok = _valid_column(col, val, columns[col])
            except OverflowError:
                ok = False
            if not ok:
                raise InvalidRowError(f"{name}.{col} invalid value for {columns[col]}: {val!r}")
        record: dict[str, Any] = dict.fromkeys(columns)
        record.update({col: _stored_value(val, columns[col]) for col, val in row.items()})
        record["node_id"] = self._node_id
        if spec.version:
            record[spec.version] = next_version()
        if spec.tombstone:
            record[spec.tombstone] = delete
        try:
            return json_line(record)
        except (TypeError, ValueError, OverflowError, RecursionError) as exc:
            raise InvalidRowError(f"{name}: row is not JSON serializable") from exc

    def _fit(self, queue: _Queue) -> None:
        while len(queue.rows) > self._max_rows or queue.size > self._max_bytes:
            queue.size -= queue.rows.popleft().size
            queue.dropped += 1

    def _crowded(self, queue: _Queue) -> bool:
        return len(queue.rows) * 2 >= self._max_rows or queue.size * 2 >= self._max_bytes

    def pace(self, wait: float = PACE_WAIT_S) -> None:
        if not self._capture or self._ingester is None:
            return
        if not self.sender_running:
            with self._lock:
                crowded = any(self._crowded(q) for q in self._queues.values())
            if crowded:
                self.flush()
            with self._lock:
                for q in self._queues.values():
                    if self._crowded(q) and q.error:
                        raise StoreError(q.error)
            return
        deadline = time.monotonic() + wait
        with self._sent:
            failures = {name: q.failures for name, q in self._queues.items()}
            while True:
                crowded = [(name, q) for name, q in self._queues.items() if self._crowded(q)]
                if not crowded:
                    return
                for name, q in crowded:
                    if q.error and q.failures != failures.get(name, 0):
                        raise StoreError(f"{name}: {q.error}")
                left = deadline - time.monotonic()
                if left <= 0:
                    raise StoreError(
                        "v2 store backpressure timeout: "
                        + ", ".join(f"{name} ({q.error})" if q.error else name for name, q in crowded)
                    )
                batches = self._batches_sent
                self._sent.wait(left)
                if self._batches_sent != batches:
                    deadline = time.monotonic() + wait

    def flush(self) -> None:
        ingester = self._ingester
        if not self._capture or ingester is None:
            return
        with self._flush_lock:
            with self._lock:
                tails = [(name, q.rows[-1]) for name, q in self._queues.items() if q.rows]
            for name, tail in tails:
                self._flush_table(name, tail, ingester)

    def _flush_table(self, name: str, tail: _Pending, ingester: RowIngester) -> None:
        queue = self._queues[name]
        while True:
            batch: list[_Pending] = []
            size = 0
            with self._lock:
                if not any(item is tail for item in queue.rows):
                    return
                while queue.rows and len(batch) < _BATCH_ROWS and size + queue.rows[0].size <= _BATCH_BYTES:
                    item = queue.rows.popleft()
                    batch.append(item)
                    size += item.size
                    if item is tail:
                        break
                queue.size -= size
                queue.in_flight = len(batch)
            try:
                retrying(
                    lambda b=batch: ingester.ingest_lines(name, [item.line for item in b]),
                    f"v2 ingest into {name}",
                    also=schema_cache_behind,
                )
            except Exception as exc:  # noqa: BLE001
                with self._sent:
                    queue.in_flight = 0
                    queue.failures += 1
                    queue.error = str(exc)
                    queue.last_error_at = time.time()
                    for item in reversed(batch):
                        queue.rows.appendleft(item)
                        queue.size += item.size
                    self._fit(queue)
                    self._sent.notify_all()
                return
            with self._sent:
                queue.in_flight = 0
                queue.requests += 1
                queue.sent += len(batch)
                queue.bytes_sent += size
                queue.error = None
                queue.last_sent_at = time.time()
                self._batches_sent += 1
                self._sent.notify_all()
            if batch[-1] is tail:
                return

    def close(self) -> None:
        if not self._capture:
            return
        self.flush()
        with self._lock:
            if self._closed:
                return
            self._closed = True
            lost = 0
            for q in self._queues.values():
                if q.rows:
                    q.lost += len(q.rows)
                    lost += len(q.rows)
                    q.rows.clear()
                    q.size = 0
        if lost:
            log.info("KustoV2Writer closed with lost_at_exit=%d", lost)

    def health(self) -> dict[str, Any]:
        with self._lock:
            has_error = any(q.error for q in self._queues.values())
            status = "disabled" if not self._capture else "degraded" if has_error else "ok"
            return {
                "status": status,
                "node_id": self._node_id,
                "capture": self._capture,
                "warning": self._warning,
                "tables": {
                    name: {
                        "mode": self._modes.get(name),
                        "queue_depth": len(q.rows),
                        "queue_bytes": q.size,
                        "in_flight": q.in_flight,
                        "rows_sent": q.sent,
                        "bytes_sent": q.bytes_sent,
                        "rows_dropped": q.dropped,
                        "lost_at_exit": q.lost,
                        "requests": q.requests,
                        "failures": q.failures,
                        "ingest_requests": q.requests,
                        "ingest_failures": q.failures,
                        "last_error": q.error,
                        "last_sent_at": q.last_sent_at,
                        "last_error_at": q.last_error_at,
                    }
                    for name, q in sorted(self._queues.items())
                },
            }

KustoWriter = KustoV2Writer
