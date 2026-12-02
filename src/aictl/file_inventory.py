"""Build Layout 15 workspace file inventory changes from discovery and local restart state."""

from __future__ import annotations

import hashlib
import logging
import time
from collections.abc import Callable, Iterable
from pathlib import Path

from .state_file import StateFile
from .stores.base import Row, Writer
from .stores.kusto.writer import content_blob_rows

log = logging.getLogger(__name__)


class FileInventory:
    def __init__(
        self, writer: Writer, state: StateFile, *, keeps_text: Callable[[], bool],
        sensitive: Callable[[str], bool], max_reads: int = 250, max_bytes: int = 512 * 1024,
    ) -> None:
        self._writer = writer
        self._state = state
        self._keeps_text = keeps_text
        self._sensitive = sensitive
        self._max_reads = max_reads
        self._max_bytes = max_bytes
        try:
            self._known = state.read()
        except (OSError, ValueError):
            log.warning("Cannot read the file inventory manifest %s", state.path, exc_info=True)
            self._known = {}
        self._dirty = False

    def sync(self, rows: Iterable[Row], *, now: float | None = None) -> dict[str, int]:
        now = time.time() if now is None else now
        stats = dict(added=0, updated=0, unchanged=0, removed=0, deferred=0)
        seen = {row["path"]: row for row in rows}
        if not seen:
            return stats
        known = self._known.copy()
        inventory, history, blobs, removed = [], [], [], []
        seen_blobs: set[str] = set()
        reads = 0
        keeps_text = self._keeps_text()
        for path, row in seen.items():
            prev = self._known.get(path, {})
            text = keeps_text and not self._sensitive(path) and row["size_bytes"] <= self._max_bytes
            signature = [row[name] for name in ("tool", "category", "scope", "mtime", "size_bytes", "tokens", "meta")]
            signature.append(text)
            project_path = row.get("project_path", "")
            if prev.get("signature") == signature and prev.get("project_path", "") == project_path:
                stats["unchanged"] += 1
                continue
            digest = content_hash = ""
            lines = 0
            if text:
                if reads >= self._max_reads:
                    stats["deferred"] += 1
                    continue
                reads += 1
                try:
                    with Path(path).open("rb") as file:
                        raw = file.read(self._max_bytes + 1)
                    if len(raw) <= self._max_bytes:
                        content = raw.decode("utf-8", errors="replace")
                        blob_digest, blob_chunk_rows = content_blob_rows(
                            content, content_kind="workspace_file", first_seen_at=now
                        )
                        digest = blob_digest
                        content_hash = hashlib.sha256(content.encode("utf-8")).hexdigest()[:16]
                        lines = content.count("\n") + int(bool(content) and not content.endswith("\n"))
                        if digest != prev.get("blob_hash") and digest not in seen_blobs:
                            seen_blobs.add(digest)
                            blobs.extend(blob_chunk_rows)
                except OSError:
                    pass
            changed = not prev or digest != prev.get("blob_hash") or signature[:6] != prev["signature"][:6]
            version = (digest != prev.get("blob_hash")) if digest else (not prev or signature[3:5] != prev["signature"][3:5])
            first_seen_at = prev.get("first_seen_at") or prev.get("first_seen") or now
            last_changed_at = now if changed else (prev.get("last_changed_at") or prev.get("last_changed") or now)
            state = dict(
                signature=signature,
                blob_hash=digest,
                first_seen_at=first_seen_at,
                last_changed_at=last_changed_at,
                project_path=project_path,
            )
            known[path] = state
            mtime_val = row.get("mtime")
            valid_mtime = mtime_val if isinstance(mtime_val, (int, float)) and mtime_val >= 86400.0 else None
            wf_row = {
                "path": path,
                "project_path": project_path,
                "tool": row["tool"],
                "category": row["category"],
                "scope": row["scope"],
                "blob_hash": digest or None,
                "content_hash": content_hash or None,
                "size_bytes": row["size_bytes"],
                "tokens": row["tokens"],
                "lines": lines,
                "mtime": valid_mtime,
                "first_seen_at": first_seen_at,
                "last_read_at": now if digest else None,
                "last_changed_at": last_changed_at,
                "meta": row.get("meta") if isinstance(row.get("meta"), dict) else {},
            }
            inventory.append(wf_row)
            if version:
                history.append({
                    "path": path,
                    "ts": now,
                    "project_path": project_path,
                    "origin": "file_sync",
                    "mechanism": "scan",
                    "state": "modified" if prev else "added",
                    "blob_hash": digest or None,
                    "content_hash": content_hash or None,
                    "size_bytes": row["size_bytes"],
                    "tokens": row["tokens"],
                    "lines": lines,
                })
            stats["updated" if prev else "added"] += 1
        for path in self._known.keys() - seen.keys():
            del known[path]
            removed.append({"path": path, "last_changed_at": now})
            stats["removed"] += 1
        if blobs:
            self._writer.append("content_blobs", blobs)
        if history:
            self._writer.append("workspace_file_versions", history)
        if inventory:
            self._writer.upsert("workspace_files", inventory)
        if removed:
            self._writer.delete("workspace_files", removed)
        self._dirty |= known != self._known
        self._known = known
        if self._dirty:
            self._state.replace(known)
            self._dirty = False
        return stats


def inventory_row(file, tool: str) -> Row:
    raw_mtime = float(getattr(file, "mtime", 0) or 0)
    return dict(
        path=file.path,
        tool=getattr(file, "tool", "") or tool,
        category=getattr(file, "kind", ""),
        scope=getattr(file, "scope", ""),
        mtime=raw_mtime if raw_mtime >= 86400.0 else None,
        size_bytes=int(getattr(file, "size", 0)),
        tokens=int(getattr(file, "tokens", 0)),
        meta={"sent_to_llm": getattr(file, "sent_to_llm", "")},
        project_path=getattr(file, "project", "") or "",
    )
