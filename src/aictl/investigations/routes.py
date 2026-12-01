"""The HTTP routes of session investigations: start one (this machine only) and read one.

An investigation runs on a background thread, one per session at a time. A read prefers the result this process
holds over the store, because rows written to the store are readable a few seconds later.
"""

from __future__ import annotations

import threading
import time
from typing import Any

from ..dashboard.projections.history import capture_mode
from ..stores import store_for
from . import engine, storage

START = "/api/board/investigations/start"
READ = "/api/board/investigation"
LIST = "/api/board/investigations"
ROWS = "/api/board/investigation/rows"
# The rows a hover card or a list shows at a time.
ROWS_PAGE, ROWS_MAX = 50, 200
# The newest investigations a list shows, newest first.
LIST_LIMIT = 200

_LOCK = threading.Lock()
# Per session: the state of its newest run in this process (running, or its result).
_RUNS: dict[str, dict[str, Any]] = {}


def _work(history: Any, writer: Any, session_id: str, keep_text: bool) -> None:
    def progress(state: dict[str, Any]) -> None:
        with _LOCK:
            _RUNS[session_id] = state

    try:
        result = engine.run(history, writer, session_id, keep_text=keep_text, on_progress=progress)
    except Exception as exc:  # noqa: BLE001 - the failure is the run's state, read by the next GET
        result = {"session_id": session_id, "status": "failed", "error": f"{type(exc).__name__}: {exc}"[:500],
                  "sections": [], "updated_at": time.time()}
    with _LOCK:
        _RUNS[session_id] = result


def start(db: Any, history: Any, data: dict[str, Any], *, wait: bool = False) -> tuple[int, dict[str, Any]]:
    """Start the deterministic investigation of ``data['session_id']``; 409 while one of that session runs."""
    session_id = str(data.get("session_id") or "")
    if not session_id:
        return 400, {"error": "Missing session_id"}
    if str(data.get("mode") or "deterministic") != "deterministic":
        return 400, {"error": "Only the deterministic mode is available"}
    writer = store_for(db).writer
    if writer is None:
        return 503, {"error": "No history store is configured"}
    with _LOCK:
        if _RUNS.get(session_id, {}).get("status") == "running":
            return 409, {"error": "An investigation of this session is running", "session_id": session_id}
        _RUNS[session_id] = {"session_id": session_id, "status": "running", "sections": [], "started_at": time.time()}
    keep_text = capture_mode(db) == "full"
    thread = threading.Thread(target=_work, args=(history, writer, session_id, keep_text), daemon=True,
                              name="aictl-investigation")
    thread.start()
    if wait:
        thread.join()
    return 202, {"session_id": session_id, "status": "running"}


def listed(history: Any) -> tuple[int, dict[str, Any]]:
    """The stored investigations, newest first, with those running in this process that have none stored yet."""
    rows = history.read("investigations.list", limit=LIST_LIMIT, page=True)
    stored = {row.get("session_id") for row in rows}
    with _LOCK:
        running = [{k: v for k, v in run.items() if k != "sections"} for sid, run in _RUNS.items()
                   if run.get("status") == "running" and sid not in stored]
    return 200, {"investigations": running + rows, "limit": LIST_LIMIT}


def _at(value: str, name: str) -> str:
    """An epoch time in seconds as the ISO text the views take; '' when not given."""
    if not value:
        return ""
    try:
        seconds = float(value)
    except ValueError:
        raise ValueError(f"{name} must be a time in seconds") from None
    from datetime import datetime, timezone

    return datetime.fromtimestamp(seconds, timezone.utc).isoformat()


def rows(history: Any, one: Any) -> tuple[int, dict[str, Any]]:
    """The rows behind one figure: the session's requests or tool calls of a window (``since``, ``until``), of the
    main agent (``agent=main``) or one subagent, of one call key (``tool``, ``detail``), only failed ones
    (``failed=1``); oldest first, a page at a time (``after``, ``limit``)."""
    asked = one

    def one(key: str) -> str:  # a parameter not given is '' whatever the caller's lookup answers
        return asked(key) or ""

    session_id, kind = one("session_id"), one("kind")
    if not session_id:
        return 400, {"error": "Missing session_id"}
    if kind not in {"requests", "calls"}:
        return 400, {"error": "kind must be requests or calls"}
    try:
        since, until = _at(one("since"), "since"), _at(one("until"), "until")
        limit = int(one("limit") or ROWS_PAGE)
    except ValueError as exc:
        return 400, {"error": str(exc)}
    if not 1 <= limit <= ROWS_MAX:
        return 400, {"error": f"limit must be 1 to {ROWS_MAX}"}
    agent = one("agent")
    page, cursors, more = history.read_page(
        "investigate.rows", sid=session_id, limit=limit, after=one("after") or None, row_kind=kind, from_at=since,
        to_at=until, agent_scope="main" if agent == "main" else "agent" if agent else "",
        requested_agent="" if agent == "main" else agent, key_tool=one("tool"), key_detail=one("detail"), key_category=one("category"),
        failed_only="1" if one("failed") == "1" else "")
    return 200, {"rows": page, "next": cursors[-1] if more and cursors else None}


def read(history: Any, one: Any) -> tuple[int, dict[str, Any]]:
    """One investigation by ``id`` or the newest of ``session_id``; ``section`` adds that section's list rows."""
    investigation_id, session_id, section = one("id"), one("session_id"), one("section")
    if not investigation_id and not session_id:
        return 400, {"error": "Missing id or session_id"}
    with _LOCK:
        held = _RUNS.get(session_id) if session_id else next(
            (run for run in _RUNS.values() if run.get("investigation_id") == investigation_id), None)
    if held is not None and (held.get("status") == "running" or not section):
        return 200, {"investigation": held, "source": "process"}
    header = storage.read_header(history, investigation_id) if investigation_id else storage.read_latest(history, session_id)
    if header is None:
        if held is not None:
            return 200, {"investigation": held, "source": "process"}
        # A session not investigated yet is an answer, not a failure: the dashboard offers to investigate it.
        return (404, {"error": "No such investigation"}) if investigation_id else (200, {"investigation": None, "source": "store"})
    sections = storage.read_sections(history, header["investigation_id"])
    payload: dict[str, Any] = {"investigation": {**header, "sections": sections}, "source": "store"}
    if section:
        found = next((s for s in sections if s.get("section") == section), None)
        if found is None:
            return 404, {"error": f"No section {section}"}
        payload["items"] = storage.read_items(history, header["investigation_id"], section, int(found.get("items") or 0))
    return 200, payload
