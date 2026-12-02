"""Publish catalog definitions and component status without store reads."""

import json
import logging
import threading
import time
from pathlib import Path

from .state_file import StateFile
from .stores import writer_or_discard

log = logging.getLogger(__name__)


def load_state(state: StateFile | None) -> dict:
    if state is not None:
        try:
            return state.read()
        except (OSError, ValueError):
            log.warning("Cannot read collection state: %s", state.path, exc_info=True)
    return {}


class CollectionStatus:
    def __init__(self, writer, state: StateFile | None = None) -> None:
        self.writer = writer_or_discard(writer)
        self.state = state
        self.rows = load_state(state)
        self.lock = threading.Lock()
        self.dirty = False

    def save(self) -> None:
        with self.lock:
            if self.state is not None and self.dirty:
                self.state.replace(self.rows)
                self.dirty = False

    def record_data_quality(self, component, status, *, source="", kind="", severity="",
                            message="", detail=None, ts=None) -> None:
        if not component or not status:
            return
        with self.lock:
            key = json.dumps([component, source])
            previous = self.rows.get(key, {})
            now = time.time() if ts is None else ts
            if (ts is None and (status, message) == (previous.get("status"), previous.get("message"))
                    and 0 <= now - previous["updated_at"] < 60):
                return
            prev_ok = previous.get("last_ok_at")
            valid_prev_ok = prev_ok if isinstance(prev_ok, (int, float)) and prev_ok >= 86400.0 else None
            row = dict(
                component=component,
                source=source,
                status=status,
                kind=kind,
                severity=severity,
                message=message,
                detail=detail if isinstance(detail, dict) else {},
                updated_at=now,
                last_ok_at=now if status == "ok" else valid_prev_ok,
                count=previous.get("count", 0) + 1,
            )
            self.writer.upsert("data_quality_status", [row])
            self.rows[key] = row
            self.dirty = True


_CATALOG_FIELDS = ("key", "label", "tab", "section", "explanation", "source_static", "source_type",
                   "unit", "update_freq", "otel_metric", "dynamic_source", "query", "calc")
_CATALOG_CACHE = {}


def _catalog_rows():
    """Load catalog definitions, caching until either source file changes."""
    data = Path(__file__).parent / "data"
    paths = (data / "datapoint-catalog.yaml", data / "datapoint-queries.yaml")
    stamps = []
    for path in paths:
        try:
            stat = path.stat()
            stamps.append((stat.st_mtime_ns, stat.st_size))
        except FileNotFoundError:
            stamps.append(None)
    if stamps[0] is None:
        return ()
    cache_key = tuple(stamps)
    if cache_key in _CATALOG_CACHE:
        return _CATALOG_CACHE[cache_key]

    import yaml

    loader = getattr(yaml, "CSafeLoader", yaml.SafeLoader)
    with paths[0].open(encoding="utf-8") as file:
        catalog = yaml.load(file, Loader=loader) or {}
    queries = {}
    if stamps[1] is not None:
        with paths[1].open(encoding="utf-8") as file:
            queries = yaml.load(file, Loader=loader) or {}
    rows = []
    for key, entry in catalog.items():
        query = queries.get(key, {})
        explanation = entry.get("explanation", "").strip()
        rows.append((key, explanation.split("\n")[0][:120], entry.get("tab", ""), entry.get("section", ""),
                     explanation, entry.get("source", "").strip(), entry.get("source_type", "raw"),
                     entry.get("unit", ""), entry.get("update_freq", ""), entry.get("otel_metric", ""),
                     int(bool(entry.get("dynamic_source"))), query.get("query", "").strip(), query.get("calc", "").strip()))
    _CATALOG_CACHE.clear()
    _CATALOG_CACHE[cache_key] = tuple(rows)
    return _CATALOG_CACHE[cache_key]


class DatapointCatalog:
    """Hash-gated Layout 15 ``datapoint_catalog`` publisher (zero restart duplication)."""

    def __init__(self, writer, state: StateFile | None = None) -> None:
        self.writer = writer_or_discard(writer)
        self.state = state
        self.rows = load_state(state)
        self.last_refresh = -float("inf")
        self.changed = False
        self.written = False
        self._published_hash: str = str(self.rows.get("_catalog_hash") or "")

    def sync(self, builders=None) -> int:
        del builders
        from .stores.kusto.ops import catalog_content_hash

        definitions = _catalog_rows()
        if not definitions:
            return 0
        now = time.time()
        entries = []
        for definition in definitions:
            data = dict(zip(_CATALOG_FIELDS, definition))
            data["dynamic_source"] = bool(data.get("dynamic_source"))
            entries.append(data)
        catalog_hash = catalog_content_hash(entries)
        if catalog_hash == self._published_hash and self.written:
            self.changed = False
            return 0
        out = [{**entry, "catalog_hash": catalog_hash, "updated_at": now} for entry in entries]
        self.writer.append("datapoint_catalog", out)
        self._published_hash = catalog_hash
        self.written = True
        self.changed = True
        self.rows = {"_catalog_hash": catalog_hash, **{entry["key"]: entry for entry in entries}}
        if self.state is not None:
            self.state.replace(self.rows)
        return len(out)

    def refresh(self, snapshot) -> int:
        del snapshot
        now = time.monotonic()
        if now - self.last_refresh < 30:
            return 0
        self.last_refresh = now
        return self.sync()
