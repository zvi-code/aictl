"""What an offline copy of a session needs that the session window reads one step at a time.

Flow reads a model call's thinking text when the call is shown, and a step's source evidence when it is opened: one
store read each. An offline copy holds them all, so it reads them here for the whole session in a few large reads, in
the shape of the routes they answer (/api/board/thinking, /api/session-evidence); the copy answers each step's read
from these rows (src/offline/derive.ts in the UI).

GET /api/board/agent/offline?id=<agent id>&part=thinking|evidence
"""

from __future__ import annotations

import time
from concurrent.futures import ThreadPoolExecutor
from typing import Any

from .projection_utils import _resolve_agent
from .projections.history import HistoryScope

PARTS = ("thinking", "evidence")
# Bulk evidence pages read at once.
_EVIDENCE_READERS = 4


def _thinking(db: Any, history: HistoryScope, sid: str, now: float, reported: bool) -> dict:
    from .thinking import _block, _text_policy

    keep, floor = _text_policy(db, reported, now)
    rows = history.read("thinking.session", sid=sid, keep_text=keep, text_floor=floor)
    # Each block as /api/board/thinking gives it, with the model call it belongs to.
    blocks = [_block(row, keep, floor) | {"call_ts": row["call_ts"], "call_agent": row.get("call_agent") or ""}
              for row in rows]
    return {"part": "thinking", "session_id": sid, "blocks": blocks}


def _evidence(db: Any, history: HistoryScope, sid: str) -> dict:
    from .session_evidence import BULK_ROWS, session_evidence, session_step_counts

    total = session_step_counts(history, sid)["total"]

    def page(offset: int) -> dict:
        return session_evidence(db, {"session_id": [sid], "offset": [str(offset)], "limit": [str(BULK_ROWS)]},
                                history=history, bulk=True)

    # The pages the counts know of, side by side; then on while the last one was full (steps the counts miss).
    offsets = list(range(0, max(total, 1), BULK_ROWS))
    with ThreadPoolExecutor(max_workers=_EVIDENCE_READERS) as pool:
        pages = list(pool.map(page, offsets))
    following = offsets[-1] + BULK_ROWS
    while pages[-1]["has_more"]:
        pages.append(page(following))
        following += BULK_ROWS
    rows = [row for answer in pages for row in answer["rows"]]
    return {"part": "evidence", "session_id": sid, "rows": rows}


def offline_details(db: Any, agent_id: str, part: str, *, history: HistoryScope | None = None,
                    now: float | None = None, reported: bool = False) -> tuple[int, dict]:
    """The *part* of an offline copy of the session of *agent_id*: every thinking block with its call, or every
    source step with its text. *reported*: a node history read, whose text this node shows as stored."""
    if part not in PARTS:
        return 400, {"error": f"part must be one of {', '.join(PARTS)}"}
    if not agent_id:
        return 400, {"error": "Missing id"}
    history = history or HistoryScope.local(db)
    now = time.time() if now is None else now
    sid, _ = _resolve_agent(history, agent_id)
    if not history.split(sid)[1]:
        return 404, {"error": "No such agent"}
    if part == "thinking":
        return 200, _thinking(db, history, sid, now, reported)
    return 200, _evidence(db, history, sid)
