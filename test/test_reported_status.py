"""A session its node reports running reads the same status in its board row and in its drawer.

In node and fleet scope the board's agent rows take a session's status from its node's runtime
report (runtimeAgents.ts overlayAgents). The agent detail read only the history, so a row said
"idle · 6:00:22" while its drawer said "ended (inferred) · 29 min". The agent detail now applies
the same report (node_views.runtime_snapshot), deciding with session_lifecycle.session_status.
"""

from __future__ import annotations

import json
from types import SimpleNamespace

from aictl import session_lifecycle
from aictl.dashboard import node_views
from aictl.dashboard.board_projection import _Board, _Cell

SID = "0b9e4c1a-2d3f-4e5a-8b6c-7d8e9f0a1b2c"
NOW = 1_800_000_000.0
LAST = NOW - 2 * 3600  # the last line is older than the idle window


def _board(live_sessions: list[dict]) -> _Board:
    board = _Board.__new__(_Board)
    board.now = NOW
    board.only_session = SID
    board.snapshot = SimpleNamespace(tools=[], sessions=live_sessions)
    board.live_sessions = live_sessions
    board.cells = [_Cell(SID, "", "m", 0, "claude-code", "/p", 1, 1, 1, 0, 0, 0, LAST - 1800, LAST, None)]
    board.tool_agg, board.prompt_agg, board.loops, board.sub_rows, board.spawns = {}, {}, [], {}, []
    board.live_by_sid = {}
    board.meta = {SID: {"started_at": LAST - 1800, "last_activity_at": LAST, "ended_at": LAST, "end_reason": "idle"}}
    board.status, board.sub_status, board.lifecycle, board.process_status = {}, {}, {}, {}
    board.session_tool, board.session_project = {SID: "claude-code"}, {SID: "/p"}
    board.history = SimpleNamespace(read=lambda *_a, **_k: [], keys=lambda ids: sorted(ids))
    board.first_ts, board.last_ts = {}, {}
    board._match_live()
    board._assign_status()
    return board


def _report(running: bool, native: str = "idle") -> SimpleNamespace:
    agents = {"captured_at": NOW - 10, "total": 1, "rows": [{
        "session_id": SID, "native_session_id": SID, "tool": "claude-code", "status": native,
        "running": running, "native_activity": native, "started_at": LAST - 1800}]}
    sample = {"at": NOW - 10, "pid": 7, "store": {}, "runtime": {"agents": agents}}
    row = {"node_id": "n1", "ts": NOW - 10, "daemon_pid": 7, "counter_sample": json.dumps(sample)}
    return SimpleNamespace(read=lambda view, params: SimpleNamespace(rows=[row] if view == "nodes.reports" else []))


def test_without_a_report_the_history_infers_the_end():
    board = _board([])
    assert board.status[SID] == "ended"
    assert board.lifecycle[SID].inferred


def test_a_session_its_node_reports_running_reads_the_reported_status_with_its_evidence():
    snapshot = node_views.runtime_snapshot(_report(True), "n1", SID, NOW)
    board = _board(snapshot.sessions)
    assert board.status[SID] == "idle"
    # The words the board row gives the same report (runtimeAgents.ts): one status, its own evidence.
    assert board.lifecycle[SID].evidence == f"{session_lifecycle.REPORTED_RUNNING}; session file reports idle"
    assert board.lifecycle[SID].end_reason == ""
    # A live row has no end: its duration is its first to its last activity, as the row's and the drawer's.
    started, ended = board._span(SID, SID)
    assert (started, ended) == (LAST - 1800, None)


def test_no_fresh_report_or_a_report_of_no_process_leaves_the_history_to_decide():
    assert node_views.runtime_snapshot(_report(False), "n1", SID, NOW) is None
    assert node_views.runtime_snapshot(_report(True), "n1", "another-session", NOW) is None
    assert node_views.runtime_snapshot(_report(True), "n1", SID, NOW + 3600) is None
