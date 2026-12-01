"""The agents list pages its session rows; a session's subagents are read when its row opens.

Found in fleet: "188 of 4,378 recorded agents (the list holds 200 rows)" and no subagent, the rest reachable only
through the session finder. The first page ends with a cursor; each next page starts after the last row's key
(status group, newest start, id), so the pages hold every session once.
"""

from __future__ import annotations

import pytest

from aictl.dashboard import board_projection
from aictl.dashboard.board_projection import _Board
from aictl.dashboard.session_details import DETAIL_PARTS


def _board(n: int) -> _Board:
    board = _Board.__new__(_Board)
    board.scope = {f"s{i}" for i in range(n)}
    board.status = {f"s{i}": "running" if i < 2 else "ended" for i in range(n)}
    board.meta = {f"s{i}": {"started_at": 1000.0 + i} for i in range(n)}
    board.agents_by_root, board.sub_rows, board.tool_agg, board.live_by_sid = {}, {}, {}, {}
    board._activity_for = lambda keys: {key: [0] for key in keys}
    board._titles = lambda keys: {key: key[0] for key in keys}
    board._agent_row = lambda sid, agent, title, activity: {"id": sid, "title": title}
    return board


def test_the_pages_hold_every_session_once_in_the_lists_order(monkeypatch):
    monkeypatch.setattr(board_projection, "MAX_AGENT_ROWS", 2)
    board = _board(7)
    order = sorted(board.scope, key=board.root_order)
    assert order[:2] == ["s1", "s0"]  # running first, newest start first
    seen, after = order[:2], board.agents_cursor()
    while after:
        rows, after = board.agents_page(after, limit=2)
        seen += [row["id"] for row in rows]
    assert seen == order


def test_a_page_after_the_last_session_is_empty_and_a_foreign_cursor_is_refused(monkeypatch):
    monkeypatch.setattr(board_projection, "MAX_AGENT_ROWS", 10)
    board = _board(3)
    assert board.agents_cursor() is None
    last = max(board.scope, key=board.root_order)
    assert board.agents_page(f'[{board.root_order(last)[0]}, {board.root_order(last)[1]}, "{last}"]') == ([], None)
    with pytest.raises(ValueError):
        board.agents_page("not a cursor")


def test_a_rows_subagents_are_a_detail_part_of_their_own():
    assert DETAIL_PARTS["subagents"] == frozenset({"agent", "subagents"})
