# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""Schema drift observer and ext-field sweeper for v2 ingestion.

Tracks observed JSON keys, value types, and unknown keys per ``(tool, cli_version,
source_kind, entity_type)`` so upstream tool schema changes are captured immediately in
``schema_observations`` and preserved losslessly in table ``ext:dynamic`` columns.
"""

from __future__ import annotations

import hashlib
import time
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from typing import Any

_MAX_EXT_KEYS = 64
_MAX_EXT_STR_LEN = 1000
_MAX_EXT_LIST_LEN = 32
_MAX_EXT_DEPTH = 3


def json_value_type(value: Any) -> str:
    """Coarse JSON type label for ``schema_observations.key_types``."""
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "bool"
    if isinstance(value, int):
        return "int"
    if isinstance(value, float):
        return "float"
    if isinstance(value, str):
        return "string"
    if isinstance(value, list):
        return "array"
    if isinstance(value, dict):
        return "object"
    return type(value).__name__


def bound_ext_value(value: Any, *, depth: int = 0) -> Any:
    """Keep swept unknown values JSON-safe and reasonably bounded for ``ext:dynamic``."""
    if value is None or isinstance(value, (bool, int, float)):
        return value
    if isinstance(value, str):
        return value if len(value) <= _MAX_EXT_STR_LEN else value[:_MAX_EXT_STR_LEN] + "...[truncated]"
    if depth >= _MAX_EXT_DEPTH:
        return str(value)[:200]
    if isinstance(value, list):
        return [bound_ext_value(v, depth=depth + 1) for v in value[:_MAX_EXT_LIST_LEN]]
    if isinstance(value, Mapping):
        out: dict[str, Any] = {}
        for idx, (k, v) in enumerate(value.items()):
            if idx >= _MAX_EXT_KEYS:
                break
            out[str(k)] = bound_ext_value(v, depth=depth + 1)
        return out
    return str(value)[:200]


@dataclass(slots=True)
class _ObsState:
    observed_keys: set[str] = field(default_factory=set)
    unknown_keys: set[str] = field(default_factory=set)
    key_types: dict[str, set[str]] = field(default_factory=dict)
    sample_count: int = 0
    first_seen_at: float = 0.0
    last_seen_at: float = 0.0


class SchemaObserver:
    """In-memory aggregator emitting ``schema_observations`` rows for upstream drift detection."""

    def __init__(self) -> None:
        self._entries: dict[tuple[str, str, str, str], _ObsState] = {}

    def observe(
        self,
        *,
        tool: str,
        cli_version: str = "",
        source_kind: str,
        entity_type: str,
        payload: Mapping[str, Any],
        known_keys: frozenset[str] | set[str] = frozenset(),
        ts: float | None = None,
    ) -> dict[str, Any]:
        """Record keys/types from *payload* and return bounded unknown keys for ``ext``."""
        now = ts if (ts and ts > 86_400.0) else time.time()
        key = (tool, cli_version or "", source_kind, entity_type)
        state = self._entries.get(key)
        if state is None:
            state = _ObsState(first_seen_at=now, last_seen_at=now)
            self._entries[key] = state
        else:
            state.first_seen_at = min(state.first_seen_at, now)
            state.last_seen_at = max(state.last_seen_at, now)
        state.sample_count += 1

        extras: dict[str, Any] = {}
        for k, v in payload.items():
            sk = str(k)
            state.observed_keys.add(sk)
            state.key_types.setdefault(sk, set()).add(json_value_type(v))
            if known_keys and sk not in known_keys:
                state.unknown_keys.add(sk)
                if v is not None and len(extras) < _MAX_EXT_KEYS:
                    extras[sk] = bound_ext_value(v)
        return extras

    def observe_unmapped_entity(
        self,
        *,
        tool: str,
        cli_version: str = "",
        source_kind: str,
        entity_type: str,
        payload: Mapping[str, Any],
        ts: float | None = None,
    ) -> dict[str, Any]:
        """Record an entirely unmapped event/record type where all keys are unknown."""
        now = ts if (ts and ts > 86_400.0) else time.time()
        key = (tool, cli_version or "", source_kind, entity_type)
        state = self._entries.get(key)
        if state is None:
            state = _ObsState(first_seen_at=now, last_seen_at=now)
            self._entries[key] = state
        else:
            state.first_seen_at = min(state.first_seen_at, now)
            state.last_seen_at = max(state.last_seen_at, now)
        state.sample_count += 1

        detail: dict[str, Any] = {}
        for k, v in payload.items():
            sk = str(k)
            state.observed_keys.add(sk)
            state.unknown_keys.add(sk)
            state.key_types.setdefault(sk, set()).add(json_value_type(v))
            if v is not None and len(detail) < _MAX_EXT_KEYS:
                detail[sk] = bound_ext_value(v)
        return detail

    def rows(self) -> list[dict[str, Any]]:
        """Render current observations as ``schema_observations`` table rows."""
        out: list[dict[str, Any]] = []
        for (tool, cli_version, source_kind, entity_type), state in sorted(self._entries.items()):
            out.append({
                "tool": tool,
                "cli_version": cli_version,
                "source_kind": source_kind,
                "entity_type": entity_type,
                "observed_keys": sorted(state.observed_keys),
                "unknown_keys": sorted(state.unknown_keys),
                "key_types": {k: sorted(v) for k, v in sorted(state.key_types.items())},
                "sample_count": state.sample_count,
                "first_seen_at": state.first_seen_at,
                "last_seen_at": state.last_seen_at,
            })
        return out

    def flush_to(self, sink: Any) -> int:
        """Emit all accumulated ``schema_observations`` rows to *sink* and return count."""
        obs_rows = self.rows()
        if obs_rows:
            sink.emit_many("schema_observations", obs_rows)
        return len(obs_rows)

    def clear(self) -> None:
        self._entries.clear()


def stable_key(*parts: Any, length: int = 24) -> str:
    """Deterministic short SHA-256 hex key when an upstream record lacks a native ID."""
    joined = "\x1f".join("" if p is None else str(p) for p in parts)
    return hashlib.sha256(joined.encode("utf-8", errors="replace")).hexdigest()[:length]


def merge_ext(*parts: Mapping[str, Any] | None) -> dict[str, Any] | None:
    """Merge non-empty dicts for an ``ext:dynamic`` column, or return ``None`` if empty."""
    merged: dict[str, Any] = {}
    for part in parts:
        if isinstance(part, Mapping):
            for k, v in part.items():
                if v is not None:
                    merged[str(k)] = v
    return merged or None


def sweep_keys(
    payload: Mapping[str, Any],
    known_keys: Iterable[str],
    *,
    observer: SchemaObserver | None = None,
    tool: str = "",
    cli_version: str = "",
    source_kind: str = "",
    entity_type: str = "",
    ts: float | None = None,
) -> dict[str, Any] | None:
    """Sweep unknown keys from *payload* and optionally report to *observer*."""
    known = frozenset(known_keys)
    if observer is not None and tool and source_kind and entity_type:
        extras = observer.observe(
            tool=tool,
            cli_version=cli_version,
            source_kind=source_kind,
            entity_type=entity_type,
            payload=payload,
            known_keys=known,
            ts=ts,
        )
        return extras or None
    extras = {
        str(k): bound_ext_value(v)
        for k, v in payload.items()
        if str(k) not in known and v is not None
    }
    return extras or None
