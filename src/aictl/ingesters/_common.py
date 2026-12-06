"""Shared infrastructure for the per-tool ingesters.

The cursor/copilot/vscode ingesters each grew private copies of the same
three helpers (read-only SQLite open, data-quality recording, timestamp
coercion). This module is their one home; the per-ingester identity
(log prefix, ``ingester:<id>`` component, source path) rides in as
arguments.
"""

from __future__ import annotations

import contextlib
import functools
import logging
import re
import shutil
import sys
import tempfile
from collections.abc import Iterator
from datetime import datetime
from pathlib import Path
from typing import TYPE_CHECKING, Any
from urllib.parse import unquote, urlsplit

if TYPE_CHECKING:
    import sqlite3

log = logging.getLogger(__name__)
SQLITE_UNAVAILABLE = "unavailable: Python sqlite3 module missing"


def open_readonly(db_path: Path, log_prefix: str) -> sqlite3.Connection | None:
    """Open another tool's SQLite file without writing anything beside it.

    ``mode=ro`` alone still updates the WAL index in ``-shm``, so the connection
    is ``immutable``. It therefore sees the main file only: rows still in the
    WAL appear after that tool's next checkpoint. A read that races a checkpoint
    raises ``sqlite3.Error``, which pollers treat as "try again next poll".
    Returns ``None`` when the file is missing or unreadable.
    """
    if not db_path.exists():
        return None
    import sqlite3

    try:
        return sqlite3.connect(f"{db_path.resolve().as_uri()}?mode=ro&immutable=1", uri=True, timeout=1.0)
    except sqlite3.Error as exc:
        log.warning("%s: failed to open %s read-only: %s", log_prefix, db_path, exc)
        return None


@contextlib.contextmanager
def open_readonly_snapshot(db_path: Path, log_prefix: str) -> Iterator[sqlite3.Connection | None]:
    """Read another tool's SQLite file including uncommitted ``-wal`` frames without writing beside it.

    When a non-empty ``<db_path>-wal`` exists, copies ``db`` + ``-wal`` (+ ``-shm`` if present)
    into an isolated temp directory so SQLite replays the WAL locally without touching or
    locking the live directory. Falls back to zero-copy ``open_readonly`` when no WAL is active.
    """
    if not db_path.exists():
        yield None
        return

    wal_path = Path(f"{db_path}-wal")
    use_snapshot = False
    try:
        use_snapshot = wal_path.is_file() and wal_path.stat().st_size > 0
    except OSError:
        use_snapshot = False

    if not use_snapshot:
        conn = open_readonly(db_path, log_prefix)
        try:
            yield conn
        finally:
            if conn is not None:
                conn.close()
        return

    import sqlite3

    tmp_dir: str | None = None
    conn: sqlite3.Connection | None = None
    try:
        tmp_dir = tempfile.mkdtemp(prefix="aictl-sqlite-")
        dst = Path(tmp_dir) / db_path.name
        shutil.copy2(db_path, dst)
        shutil.copy2(wal_path, Path(f"{dst}-wal"))
        shm_path = Path(f"{db_path}-shm")
        if shm_path.is_file():
            try:
                shutil.copy2(shm_path, Path(f"{dst}-shm"))
            except OSError:
                pass
        conn = sqlite3.connect(str(dst), timeout=1.0)
    except (OSError, sqlite3.Error) as exc:
        log.debug("%s: WAL snapshot fallback to immutable open for %s: %s", log_prefix, db_path, exc)
        if conn is not None:
            conn.close()
            conn = None
        if tmp_dir is not None:
            shutil.rmtree(tmp_dir, ignore_errors=True)
            tmp_dir = None
        conn = open_readonly(db_path, log_prefix)

    try:
        yield conn
    finally:
        if conn is not None:
            conn.close()
        if tmp_dir is not None:
            shutil.rmtree(tmp_dir, ignore_errors=True)


def record_quality(
    store: Any,
    ingester_id: str,
    source: Any,
    status: str,
    *,
    severity: str = "",
    message: str = "",
    detail: dict | None = None,
) -> None:
    """Record a data-quality event under ``ingester:<ingester_id>`` when the
    store supports it (in-memory test stores may not)."""
    if hasattr(store, "record_data_quality"):
        try:
            store.record_data_quality(
                f"ingester:{ingester_id}",
                status,
                kind="ingester",
                severity=severity,
                message=message,
                source=str(source),
                detail=detail,
            )
        except Exception as exc:  # noqa: BLE001 - health reporting must not stop ingestion
            log.warning("Cannot record health of %s: %s", ingester_id, exc)


def decode_file_uri(value: str) -> str:
    """``file:///c%3A/Users/me/proj`` -> ``c:/Users/me/proj``; other text is unchanged."""
    if not value.lower().startswith("file:"):
        return value
    path = unquote(urlsplit(value).path)
    # /c:/x -> c:/x; a POSIX path keeps its leading slash.
    return path[1:] if len(path) > 2 and path[0] == "/" and path[2] == ":" else path


_WINDOWS_DRIVE = re.compile(r"^[a-zA-Z]:[\\/]")


def project_key(path: str | None) -> str:
    """Comparison key under which spellings of one project compare equal.

    Windows paths are case-insensitive and may use either separator, or arrive
    as ``file:`` URIs, so they fold; POSIX paths stay case-sensitive.
    """
    if not path:
        return ""
    p = decode_file_uri(path.strip())
    if _WINDOWS_DRIVE.match(p) or p.startswith("\\\\"):
        p = p.replace("\\", "/").lower()
    return p.rstrip("/") or p


_AGENT_WORKTREE = re.compile(r"[/\\\\](?:\.claude[/\\\\]worktrees|\.worktrees)[/\\\\][^/\\\\]+[/\\\\]?$")


_MAX_PROJECT_DEPTH = 16


@functools.lru_cache(maxsize=4096)
def _git_root(path: str) -> str:
    """The repository that holds a folder, or an empty string. A home folder is never a project root."""
    folder = Path(path)
    if not folder.is_absolute():
        return ""
    home = Path.home()
    for candidate in [folder, *list(folder.parents)[:_MAX_PROJECT_DEPTH]]:
        if candidate == home or candidate in home.parents:
            return ""
        marker = candidate / ".git"
        try:
            if marker.is_dir():
                return str(candidate)
            if marker.is_file():
                # A linked worktree points at <repository>/.git/worktrees/<name>.
                text = marker.read_text(encoding="utf-8", errors="replace")
                main = re.match(r"gitdir:\s*(.+?)[/\\]\.git[/\\]worktrees[/\\]", text)
                return main.group(1) if main else str(candidate)
        except OSError:
            return ""
    return ""


def project_root(path: str | None) -> str:
    """The project of a working folder: the repository that holds it, or the folder itself.

    An agent's worktree belongs to the project that holds it, also after it is deleted.
    """
    folder = _AGENT_WORKTREE.sub("", path or "")
    return (_git_root(folder) or folder) if folder else ""


_ISO_Z_NATIVE = sys.version_info >= (3, 11)


def coerce_ts(raw: Any) -> float:
    """Best-effort conversion of a source timestamp to epoch seconds.

    Accepts epoch numbers (values above ~1e12 are treated as milliseconds),
    numeric strings, and ISO-8601 strings; anything else -> 0.0.
    """
    if raw is None or raw == "":
        return 0.0
    if isinstance(raw, (int, float)):
        v = float(raw)
        return v / 1000.0 if v > 1e12 else v
    if isinstance(raw, str):
        # Fast-path ISO-8601 strings ("YYYY-MM-DD...") to avoid raising ValueError in float(raw).
        if len(raw) >= 10 and raw[4] == "-":
            try:
                iso = raw if (_ISO_Z_NATIVE or not raw.endswith("Z")) else raw[:-1] + "+00:00"
                return datetime.fromisoformat(iso).timestamp()
            except ValueError:
                try:
                    return datetime.fromisoformat(raw.replace("Z", "+00:00")).timestamp()
                except ValueError:
                    pass
        try:
            v = float(raw)
            return v / 1000.0 if v > 1e12 else v
        except ValueError:
            pass
        try:
            return datetime.fromisoformat(raw.replace("Z", "+00:00")).timestamp()
        except ValueError:
            return 0.0
    return 0.0


# Stop reasons that end a Claude reply: the model is done and calls no tool.
_CLAUDE_FINAL_STOPS = frozenset({"end_turn", "stop_sequence"})


def claude_line_finishes(obj: dict) -> bool | None:
    """Whether a Claude Code agent is finished after this line of its transcript.

    True for a final reply: an assistant line with a terminal stop reason and no tool call.
    False for any other assistant or user line: the agent is still working, or works again.
    None for a line that says nothing about it (titles, attachments, system lines).
    """
    kind = obj.get("type")
    if kind not in ("assistant", "user"):
        return None
    if kind == "user":
        return False
    msg = obj.get("message") if isinstance(obj.get("message"), dict) else {}
    content = msg.get("content") if isinstance(msg.get("content"), list) else []
    if any(isinstance(b, dict) and b.get("type") == "tool_use" for b in content):
        return False
    return msg.get("stop_reason") in _CLAUDE_FINAL_STOPS
