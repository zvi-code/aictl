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
