# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""Cursor local ``conversations.db`` reader for Kusto Layout 15."""

from __future__ import annotations

import logging
import sqlite3
from pathlib import Path

from ...platforms import cursor_home_dir
from .._common import coerce_ts, open_readonly
from .observer import SchemaObserver
from .sink import INLINE_TEXT_PREVIEW_MAX, V2Sink, build_capabilities

log = logging.getLogger(__name__)

DEFAULT_CURSOR_DB = cursor_home_dir() / "conversations.db"


class CursorSessionReader:
    """Read-only Layout 15 reader for Cursor's ``~/.cursor/conversations.db``."""

    def __init__(self, sink: V2Sink, *, observer: SchemaObserver | None = None) -> None:
        self.sink = sink
        self.observer = observer

    def read_db(
        self,
        db_path: Path,
        *,
        after_id: int = 0,
        cutoff_ts: float = 0.0,
        limit: int = 5_000,
    ) -> tuple[int, int]:
        """Read messages newer than *after_id* into Layout 15 tables.

        Returns ``(messages_ingested, highest_message_id)``.
        """
        if not db_path.is_file():
            return 0, after_id
        conn = open_readonly(db_path, "v2 cursor reader")
        if conn is None:
            return 0, after_id
        try:
            try:
                cur = conn.execute(
                    "SELECT id, conversation_id, role, content, COALESCE(created_at, 0) AS ts "
                    "FROM messages WHERE id > ? ORDER BY id ASC LIMIT ?",
                    (after_id, limit),
                )
                rows = cur.fetchall()
            except sqlite3.OperationalError as exc:
                log.debug("v2 cursor reader: messages read skipped (%s)", exc)
                return 0, after_id
            if not rows:
                return 0, after_id

            conv_ids = sorted({str(r[1]) for r in rows if r[1]})
            convs: dict[str, tuple[str, float | None]] = {}
            if conv_ids:
                try:
                    placeholders = ",".join("?" for _ in conv_ids)
                    ccur = conn.execute(
                        f"SELECT id, workspace_path, COALESCE(created_at, 0) "
                        f"FROM conversations WHERE id IN ({placeholders})",
                        tuple(conv_ids),
                    )
                    for cid, wp, cts in ccur.fetchall():
                        convs[str(cid)] = (str(wp or ""), coerce_ts(cts))
                except sqlite3.OperationalError:
                    pass
        finally:
            conn.close()

        high_id = after_id
        by_conv: dict[str, list[tuple[int, str, str, float | None]]] = {}
        for row_id, conv_id, role, content, raw_ts in rows:
            high_id = max(high_id, int(row_id))
            ts = coerce_ts(raw_ts)
            if cutoff_ts and ts is not None and ts < cutoff_ts:
                continue
            by_conv.setdefault(str(conv_id), []).append(
                (int(row_id), str(role or "user"), str(content or ""), ts)
            )

        ingested = 0
        for conv_id, items in by_conv.items():
            sid = f"cursor:{conv_id}"
            project_path, conv_started = convs.get(conv_id, ("", None))
            timestamps = [t for _, _, _, t in items if t is not None]
            started_at = conv_started or (min(timestamps) if timestamps else None)
            last_at = max(timestamps) if timestamps else started_at

            self.sink.emit(
                "sessions",
                {
                    "session_id": sid,
                    "tool": "cursor",
                    "producer": "cursor",
                    "source": "cursor-conversations",
                    "data_quality": "store_only",
                    "project_path": project_path,
                    "cwd": project_path,
                    "started_at": started_at,
                    "last_activity_at": last_at,
                    "capabilities": build_capabilities(token_accounting="none"),
                    "observed_sources": ["cursor-conversations"],
                },
            )
            for row_id, role, content, ts in items:
                if ts is None:
                    continue
                msg_id = f"cursor:{conv_id}:{row_id}"
                norm_role = "user" if role.lower() in ("user", "human") else "assistant"
                size_bytes = len(content.encode("utf-8", errors="replace"))
                blob_hash = self.sink.store_blob(content, content_kind="cursor_message", ts=ts)
                preview = content[:INLINE_TEXT_PREVIEW_MAX] if self.sink.keep_text else None
                self.sink.emit(
                    "session_messages",
                    {
                        "session_id": sid,
                        "message_key": msg_id,
                        "message_id": msg_id,
                        "ts": ts,
                        "tool": "cursor",
                        "agent_id": "",
                        "role": norm_role,
                        "source": "cursor-conversations",
                        "text": preview,
                        "blob_hash": blob_hash,
                        "text_bytes": size_bytes,
                    },
                )
                ingested += 1
        return ingested, high_id
