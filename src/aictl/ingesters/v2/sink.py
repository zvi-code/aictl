# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""Unified v2 ingestion sink, capability/provenance builders, and in-memory test/validation sink.

All v2 tool readers (Copilot CLI, VS Code, Agent Host, Claude Code, Codex CLI) emit rows
through ``V2Sink`` so that:
- ``append_once`` vs ``mutable`` dispatch is enforced automatically via ``TABLES[name].write_mode``.
- ``content_blobs`` are SHA-256 deduplicated and chunked via ``content_blob_rows``.
- Secret redaction is applied when ``keep_text=True``; text bodies are omitted when ``keep_text=False``.
- Timestamps are strictly ``float | None`` (never epoch-0 sentinels).
"""

from __future__ import annotations

import json
import math
import time
from collections import defaultdict
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from typing import Any, Protocol

from ...context_audit import _redact
from ...stores.kusto.v2.tables import TABLES, TableV2
from ...stores.kusto.v2.writer import (
    _EPOCH_MAX,
    _EPOCH_MIN,
    KustoV2Writer,
    _stored_value,
    _valid_column,
    content_blob_rows,
    sanitize_row,
)
from .._common import coerce_ts

# Default inline preview size before content is referenced via content_blobs.
INLINE_TEXT_PREVIEW_MAX = 4000
INLINE_THINKING_PREVIEW_MAX = 4000
INLINE_RESULT_PREVIEW_MAX = 500


def valid_ts(raw: Any) -> float | None:
    """Parse *raw* into valid Unix epoch seconds (``> 1970-01-02`` and ``<= 2200``), or ``None``."""
    ts = coerce_ts(raw)
    if not math.isfinite(ts) or ts < _EPOCH_MIN or ts > _EPOCH_MAX:
        return None
    return ts


def clean_int(value: Any) -> int | None:
    """Return an integer when *value* is a finite non-bool int/float (or numeric string), else ``None``."""
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float) and math.isfinite(value):
        return int(value)
    if isinstance(value, str):
        text = value.strip()
        if text and (text.isdigit() or (text[0] in "+-" and text[1:].isdigit())):
            return int(text)
    return None


def clean_float(value: Any) -> float | None:
    """Return a finite float when *value* is numeric (not bool), else ``None``."""
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        f = float(value)
        return f if math.isfinite(f) else None
    if isinstance(value, str):
        try:
            f = float(value.strip())
        except ValueError:
            return None
        return f if math.isfinite(f) else None
    return None


def clean_http_status(value: Any) -> int | None:
    """Valid HTTP status code (100..599), or ``None`` (never emits sentinel ``0``)."""
    code = clean_int(value)
    return code if (code is not None and 100 <= code <= 599) else None


def clean_str(value: Any, *, max_len: int | None = None) -> str | None:
    """Strip string value; return ``None`` if empty or not string-like."""
    if not isinstance(value, str):
        return None
    s = value.strip()
    if not s:
        return None
    return s[:max_len] if (max_len is not None and len(s) > max_len) else s


def redact_text(text: str) -> str:
    """Redact credentials/tokens from *text* before storing in text or blob columns."""
    return _redact(text)


def build_capabilities(
    *,
    token_accounting: str = "none",
    cache_split: bool = False,
    thinking_blocks: bool = False,
    subagent_attribution: bool = False,
    tool_io: bool = False,
    permissions: bool = False,
    hooks: bool = False,
    compaction_metrics: bool = False,
    file_diffs: bool = False,
    credits: bool = False,
    timings: bool = False,
    extra: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Uniform ``sessions.capabilities`` telemetry matrix across all tools/surfaces."""
    caps: dict[str, Any] = {
        "token_accounting": token_accounting,  # exact | delta | estimate | shutdown_only | none
        "cache_split": cache_split,
        "thinking_blocks": thinking_blocks,
        "subagent_attribution": subagent_attribution,
        "tool_io": tool_io,
        "permissions": permissions,
        "hooks": hooks,
        "compaction_metrics": compaction_metrics,
        "file_diffs": file_diffs,
        "credits": credits,
        "timings": timings,
    }
    if extra:
        caps.update(extra)
    return caps


class V2Sink(Protocol):
    """Target interface for all v2 ingesters."""

    keep_text: bool

    def emit(self, table: str, row: dict[str, Any]) -> None: ...

    def emit_many(self, table: str, rows: Iterable[dict[str, Any]]) -> None: ...

    def store_blob(self, content: str, *, content_kind: str, ts: float | None, force: bool = False) -> str | None: ...


class KustoV2Sink:
    """Production v2 sink dispatching to ``KustoV2Writer`` with SHA-256 blob deduplication."""

    def __init__(
        self,
        writer: KustoV2Writer,
        *,
        keep_text: bool = True,
        max_blob_chars: int = 2_000_000,
        pace_every: int = 500,
    ) -> None:
        self.writer = writer
        self.keep_text = keep_text
        self.max_blob_chars = max_blob_chars
        self._pace_every = max(1, pace_every)
        self._since_pace = 0
        self._seen_blobs: set[str] = set()
        self.counts: dict[str, int] = defaultdict(int)

    def _maybe_pace(self, n: int) -> None:
        self._since_pace += n
        if self._since_pace >= self._pace_every:
            self._since_pace = 0
            self.writer.pace()

    def emit(self, table: str, row: dict[str, Any]) -> None:
        spec = TABLES[table]
        if spec.write_mode == "mutable":
            self.writer.upsert(table, [row])
        else:
            self.writer.append(table, [row])
        self.counts[table] += 1
        self._maybe_pace(1)

    def emit_many(self, table: str, rows: Iterable[dict[str, Any]]) -> None:
        batch = list(rows)
        if not batch:
            return
        spec = TABLES[table]
        if spec.write_mode == "mutable":
            self.writer.upsert(table, batch)
        else:
            self.writer.append(table, batch)
        self.counts[table] += len(batch)
        self._maybe_pace(len(batch))

    def store_blob(
        self,
        content: str,
        *,
        content_kind: str,
        ts: float | None,
        force: bool = False,
    ) -> str | None:
        """Redact, hash, deduplicate, and chunk *content* into ``content_blobs``."""
        if not content:
            return None
        if not self.keep_text and not force:
            return None
        redacted = redact_text(content[: self.max_blob_chars])
        when = ts if (ts and ts >= _EPOCH_MIN) else time.time()
        digest, blob_rows = content_blob_rows(redacted, content_kind=content_kind, first_seen_at=when)
        if digest not in self._seen_blobs:
            self._seen_blobs.add(digest)
            self.emit_many("content_blobs", blob_rows)
        return digest


@dataclass
class MemoryV2Sink:
    """In-memory validating v2 sink for tests and read-only local smoke checks.

    Validates every emitted row against the exact ``TABLES`` contract (using ``sanitize_row``
    when ``sanitize=True`` and strict type/key/partition enforcement matching ``KustoV2Writer``).
    """

    node_id: str = "test-node"
    keep_text: bool = True
    sanitize: bool = True
    max_blob_chars: int = 2_000_000
    tables: dict[str, list[dict[str, Any]]] = field(default_factory=lambda: defaultdict(list))
    _seen_blobs: set[str] = field(default_factory=set)

    def emit(self, table: str, row: dict[str, Any]) -> None:
        spec = TABLES[table]
        encoded = self._validate_and_normalize(table, spec, row)
        self.tables[table].append(encoded)

    def emit_many(self, table: str, rows: Iterable[dict[str, Any]]) -> None:
        for row in rows:
            self.emit(table, row)

    def store_blob(
        self,
        content: str,
        *,
        content_kind: str,
        ts: float | None,
        force: bool = False,
    ) -> str | None:
        if not content:
            return None
        if not self.keep_text and not force:
            return None
        redacted = redact_text(content[: self.max_blob_chars])
        when = ts if (ts and ts >= _EPOCH_MIN) else time.time()
        digest, blob_rows = content_blob_rows(redacted, content_kind=content_kind, first_seen_at=when)
        if digest not in self._seen_blobs:
            self._seen_blobs.add(digest)
            self.emit_many("content_blobs", blob_rows)
        return digest

    def _validate_and_normalize(self, name: str, spec: TableV2, row: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(row, dict):
            raise ValueError(f"{name}: expected dict row")
        data = sanitize_row(spec, row) if self.sanitize else dict(row)
        columns = dict(spec.columns)
        owned = {"node_id"}
        if spec.version:
            owned.add(spec.version)
        if spec.tombstone:
            owned.add(spec.tombstone)
        allowed = set(columns) - owned
        if unknown := data.keys() - allowed:
            raise ValueError(f"{name}: unknown or writer-owned columns: {sorted(unknown)}")
        if spec.partition in ("time", "session_time") and spec.time_column:
            if data.get(spec.time_column) is None:
                raise ValueError(f"{name}: partitioned table requires non-null {spec.time_column}")
        if spec.partition == "session_time" and spec.session_column and spec.session_column not in spec.empty_key_ok:
            if not data.get(spec.session_column):
                raise ValueError(f"{name}: session_time table requires non-empty {spec.session_column}")
        for col in spec.key:
            if col == "node_id":
                continue
            val = data.get(col)
            if val is None or (val == "" and col not in spec.empty_key_ok):
                raise ValueError(f"{name}: primary key requires {col}")
        for col, val in data.items():
            if not _valid_column(col, val, columns[col]):
                raise ValueError(f"{name}.{col} invalid for {columns[col]}: {val!r}")
        record: dict[str, Any] = dict.fromkeys(columns)
        record.update({col: _stored_value(val, columns[col]) for col, val in data.items()})
        record["node_id"] = self.node_id
        json.dumps(record, ensure_ascii=False, allow_nan=False)
        return record

    def rows(self, table: str) -> list[dict[str, Any]]:
        return self.tables.get(table, [])

    def latest_by_key(self, table: str) -> dict[tuple[Any, ...], dict[str, Any]]:
        """Deduplicate mutable rows by natural primary key (last write wins)."""
        spec = TABLES[table]
        out: dict[tuple[Any, ...], dict[str, Any]] = {}
        for r in self.tables.get(table, []):
            k = tuple(r.get(col) for col in spec.key)
            out[k] = r
        return out

    def summary_counts(self) -> dict[str, int]:
        return {k: len(v) for k, v in sorted(self.tables.items()) if v}
