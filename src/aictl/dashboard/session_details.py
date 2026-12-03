"""Build agent details and session-level projections."""

from __future__ import annotations

import bisect
import hashlib
import json
import re
import threading
import time
from collections import defaultdict
from collections.abc import Iterable
from concurrent.futures import Future
from dataclasses import replace
from types import SimpleNamespace
from typing import Any

from ..data.provenance import CACHE_NOT_REPORTED
from ..records import _session_uuid as _raw_session_uuid
from ..utils import estimate_tokens_from_size
from .board_filters import SPARK_POINTS, _detail_filters
from .board_projection import (
    ACTIVITY_PAGE_ROWS,
    _agent_key,
    _api_error_key,
    _Board,
    _cost_of,
    _fallback_models,
    _fallback_rows,
    _gather,
    _list_cost,
    _StagedReads,
    _store_facts,
    _test_failed,
    _tool_error_key,
)
from .history_scope import identity, identity_parts
from .projection_utils import (
    AGENT_SEPARATOR,
    MAX_DETAIL_ROWS,
    MAX_LIST_PAGE,
    MAX_LIST_ROWS,
    _as_number,
    _basename,
    _json_list,
    _ms,
    _num_or_none,
    _one_line,
    _parse_detail,
    _ratio,
    _resolve_agent,
    _session_row,
    _session_uuid,
    _short,
    _usd,
    detail_rows,
    known_mcp_servers,
    mask_secrets,
    mcp_server_of,
)
from .projections.history import (
    HistoryScope,
    capture_mode,
    node_scope,
    session_events,
)
from .session_bundle import read_ahead

# Lets the detail's board and its own reads run side by side, as the board does; no other flag is set.
_CLUSTER_READS = SimpleNamespace(_live_latency_bound=True)


def live_pids_of(store: Any, snapshot: Any, agent_id: str, now: float | None = None,
                 *, history: HistoryScope | None = None) -> list[int]:
    """The processes of a board agent, for Stop. A subagent has none of its own."""
    if not getattr(snapshot, "sessions", None):
        return []
    now = time.time() if now is None else now
    history = history or HistoryScope.local(store)
    only_session = None
    placeholder = agent_id.startswith("live:")
    if not placeholder:
        sid, agent = _resolve_agent(history, agent_id)
        if agent != sid:
            return []
        only_session = sid
    board = _Board(None, _detail_filters(now), now, snapshot, only_session=only_session, history=history)
    board._load_identity()
    board._match_live()
    if placeholder:
        for group in board.placeholders:
            if f"live:{group['tool']}:{group['project']}" == agent_id:
                return sorted(group["pids"])
        return []
    return sorted((board.live_by_sid.get(only_session) or {}).get("pids", ()))


# One open of the drawer asks for its header, its counts and the tab it shows in requests of their own, side by side,
# and each part that shows the session's board needs the session's first activity: measured on a long session in All
# nodes scope, sessions.first_activity was read six times per open. The parts of one open share one read: a read
# started for a session on the same reader serves the requests that ask within VISIT_S seconds of its start (those
# that ask while it runs wait for it). A failed read is not kept. Past VISIT_S the next open reads it again, so a
# first activity that moved earlier (rows of an older hour that arrived late) shows on the next open.
VISIT_S = 15.0
_first_reads: dict[tuple, tuple[float, Any, Future]] = {}
_first_lock = threading.Lock()


def _first_activity(history: HistoryScope, sid: str) -> float | None:
    """The session's first activity (sessions.first_activity), read once for the parts of one drawer open."""
    key = (id(history.reader), history.node, history.qualified, sid)
    with _first_lock:
        at = time.monotonic()
        for old in [k for k, (started, _r, _f) in _first_reads.items() if at - started > VISIT_S]:
            del _first_reads[old]
        hit = _first_reads.get(key)
        # The entry holds its reader: its id names no other reader while the entry lives.
        owner = hit is None or hit[1] is not history.reader
        if owner:
            future: Future = Future()
            _first_reads[key] = (at, history.reader, future)
        else:
            future = hit[2]
    if owner:
        try:
            future.set_result(history.read("sessions.first_activity", sid=sid, limit=1)[0]["first_ts"])
        except BaseException as exc:
            with _first_lock:
                if _first_reads.get(key, (0, None, None))[2] is future:
                    del _first_reads[key]
            future.set_exception(exc)
            raise
    return future.result()


def _session_filters(history: HistoryScope, sid: str, now: float) -> Any:
    """The window of one session's board: its whole life, from its first activity (read once per open)."""
    first = _first_activity(history, sid)
    filters = _detail_filters(now)
    if first and first < filters.until:
        filters = replace(filters, since=first)
    return filters


def opened_together(history: HistoryScope, agent_id: str, now: float, part: str | None,
                    report: Any = None) -> tuple[tuple[str, str], Any, Any]:
    """The reads an open of the detail *part* makes before the detail, side by side rather than one after the
    other: the agent's session (``_resolve_agent``), *report()* when given (its node's runtime report) and, for a
    part that shows the session's board, the board's window (``_session_filters``) of the session the id names:
    a main agent is named by its session's id, a subagent by "<session>/<agent>". Each waits on the cluster, and
    one after the other they were half of the time of a part. Returns (resolved, filters, report's answer); the
    filters are None when the part shows no board, the read failed or the agent is of another session (the
    detail then reads them itself)."""
    need = DETAIL_FIELDS if part is None else DETAIL_PARTS.get(part, frozenset())
    node, raw = history.split(agent_id)
    session, _, _agent = raw.rpartition(AGENT_SEPARATOR)
    named = (identity(node or "", session) if history.qualified else session) if session else agent_id

    def window() -> Any:
        from ..stores.base import StoreError

        try:
            return _session_filters(history, named, now)
        except StoreError:
            return None

    resolved, filters, answer = _gather(_CLUSTER_READS, [
        lambda: _resolve_agent(history, agent_id),
        window if need & _BOARD_FIELDS else (lambda: None),
        report or (lambda: None),
    ])
    return resolved, filters if resolved[0] == named else None, answer


def _session_board(db: Any, conn: Any, sid: str, snapshot: Any, now: float,
                   history: HistoryScope, counts_only: bool = False, *, filters: Any = None,
                   facts_history: HistoryScope | None = None, subagent_states_only: bool = False) -> _Board:
    """The board of one session over its whole life, as the agent detail reads it.

    *facts_history*: the scope the store's facts are read and kept for (by default *history*).
    *subagent_states_only*: only the main agent's row is shown (``_Board.subagent_states_only``)."""
    filters = filters or _session_filters(history, sid, now)
    board = _Board(conn, filters, now, snapshot, only_session=sid, history=history)
    board.subagent_states_only = subagent_states_only
    # The store's facts are a read of the whole store: only a session whose own rows do not show a kind needs them.
    board.use_facts_when_needed(lambda: _store_facts(str(getattr(db, "_path", "memory")), facts_history or history))
    # The detail shows rows, not the board's sections: the loops come from the session's call stream alone.
    return board.load(counts_only=counts_only, own_loops=True)


# The fields of the agent detail, and the parts the drawer reads: its header, and each tab the fields it shows, when
# it opens. A tab then waits only for its own reads, not for every tab's. Without a part the detail holds every field
# (the live drawer and the older callers).
DETAIL_FIELDS = frozenset({
    "agent", "subagents", "process", "loop", "by_model", "skills", "context", "turns", "tool_totals", "tool_calls",
    "files", "tests", "test_totals", "errors", "git", "runs", "resources", "otel", "sources", "record", "memory_changes",
    "checkpoints", "config_timeline", "totals", "session_scope", "artifacts_count",
})
DETAIL_PARTS: dict[str, frozenset[str]] = {
    "header": frozenset({"agent", "loop"}),
    # The numbers on the tabs, as detail_counts gives them: the drawer reads them beside the tab it opens. The turns
    # and failures are counted by the whole-session totals (sessions.detail_counts), never by reading their lists:
    # three 200-row lists were read only to be counted. The changed files are listed, to count a memory file once.
    "counts": frozenset({"checkpoints", "record", "files", "memory_changes", "totals"}),
    # And the whole-session totals: the turns and failures it lists stop at 200 rows, and its Outputs card counts files.
    # Its Outputs card counts the artifacts and commits as their tabs do, without the record's lists.
    "overview": frozenset({"agent", "artifacts_count", "by_model", "context", "errors", "git", "loop", "otel", "process",
                           "runs", "skills", "sources", "subagents", "totals", "turns"}),
    "turns": frozenset({"turns", "totals"}),
    # A session's subagent rows, read when its row in the agents list opens.
    "subagents": frozenset({"agent", "subagents"}),
    "tools": frozenset({"agent", "tool_calls", "tool_totals"}),
    "context": frozenset({"checkpoints", "context", "otel", "tool_calls"}),
    "errors": frozenset({"agent", "errors", "loop", "tool_totals", "totals"}),
    "changes": frozenset({"files", "memory_changes", "tests", "test_totals", "totals", "artifacts",
                          "artifacts_total", "artifacts_bytes", "artifacts_folders", "session_folder", "custom_db_tables"}),
    # The memory and instruction file changes alone: Flow and Turns mark the step and turn that made each.
    "memory": frozenset({"memory_changes"}),
    # And the context: Instructions shows what each file took of the last request (the same read as the record's).
    "record": frozenset({"record", "files", "git", "context"}),
    "otel": frozenset({"otel", "sources"}),
    # Flow's side pane of what the session loaded: instruction files, tools, skills, models and MCP servers.
    "loaded": frozenset({"agent", "by_model", "context", "otel", "record", "skills", "tool_totals"}),
    "integrations": frozenset({"by_model", "resources", "tool_totals", "record"}),
    "processes": frozenset({"agent", "process", "resources"}),
    "team": frozenset({"agent", "sources", "subagents"}),
    # The session's id, node and Kusto link alone, with no store read: the KQL tab builds its query from them.
    "scope": frozenset({"session_scope"}),
}
# The fields that need the session's board: the agent's row and its subagents' rows, its loops and live monitor.
_BOARD_FIELDS = frozenset({"agent", "subagents", "process", "loop", "resources", "runs"})
# The fields that name or show other agents of the session: their rows, and the agent that made each call.
_OTHER_AGENT_FIELDS = frozenset({"subagents", "tool_calls"})


def _own_row_only(need: frozenset[str]) -> bool:
    """True when the fields *need* show the agent's own row and no other agent of its session. Its board then reads
    one title (the agent's) and, for a main agent, its subagents' states only: the row counts them by status. A
    session of 700 subagents otherwise ships every subagent's first prompt and spawning call to name rows not shown."""
    return not need & _OTHER_AGENT_FIELDS


def _reads_ahead(history: HistoryScope, sid: str, bare: str, root: bool, requested_agent: str,
                 filters: Any, need: frozenset[str] = DETAIL_FIELDS) -> list[tuple[str, dict]]:
    """The store reads one agent detail makes for the fields *need*, as ``HistoryScope.params`` gives them, to be
    read in one query.

    Each must be the read the code below makes with the same parameters, or it is read again on its own:
    test_one_open_reads_each_view_it_shows_once counts the queries of one open. A read the code makes only
    for some sessions is not here (each part costs the cluster whether it is used or not): the pending
    confirmations (only when the counts show one), the confirmation counts (only when the call totals do not
    show that the session's tool asks for confirmations), the ended turns (only for a quiet session) and the
    usage of a session without request rows (only when no request shows a model). Such a session reads them
    on their own."""
    node, raw = history.split(sid)
    own_row = _own_row_only(need)
    window = {"sid": sid, "since": filters.since, "until": filters.until} if filters else {}
    own = {"session_keys": history.keys([sid])}
    detail = {"sid": sid, "requested_agent": requested_agent}
    board = ("board",)
    tagged: list[tuple[tuple[str, ...], str, dict]] = [
        (("tool_calls",), "tools.detail", history.params(limit=MAX_DETAIL_ROWS + 1, **detail)),
        (("tests", "test_totals"), "tools.detail",
         history.params(limit=MAX_DETAIL_ROWS + 1, query_mode="tests", real_calls=False, **detail)),
        (("errors",), "tools.detail", history.params(limit=MAX_DETAIL_ROWS, query_mode="errors", **detail)),
        (("by_model",), "requests.models", history.params(**detail)),
        (("turns",), "prompts.turns", history.params(limit=MAX_DETAIL_ROWS, **detail)),
        (("totals",), "sessions.detail_counts", history.params(limit=1, **detail)),
        (("context", "record"), "sequence.context", history.params(sid=sid, requested_agent=requested_agent)),
        (("tool_totals", "otel", "sources"), "tools.totals", history.params(**detail)),
        (("errors",), "requests.errors", history.params(limit=MAX_DETAIL_ROWS, **detail)),
        (("git", "runs", "record", "artifacts_count"), "sessions.lookup",
         history.params(sid=sid, session_fragment=_raw_session_uuid(raw) or "", limit=1)),
        (("skills",), "skills.agents", history.params(sid=sid, requested_agent="" if root else history.split(bare)[1])),
        (("memory_changes",), "memory.changes", history.params(**detail)),
        (("checkpoints",), "checkpoints.session", history.params(sid=sid)),
        (("config_timeline",), "sessions.config", history.params(sid=sid)),
        # The session's board (_Board.load and the reads after it).
        *(((board, "requests.cells", history.params(grid=filters.grid, **window)),
          (board, "tools.agent_totals", history.params(**window)),
          (board, "prompts.series", history.params(grid=filters.grid, **window)),
          (board, "usage.sessions", history.params(without_requests=True, **window)),
          (board, "usage.sessions", history.params(**window)),
          # The session's call stream, which its loops come from (_Board._load_own_loops).
          (board, "tools.activity_rows", history.params(kind_filter="loops", limit=ACTIVITY_PAGE_ROWS, **own, **window)),
          (board, "board.sessions", history.params(**own)),
          (board, "board.agent_states" if own_row and root else "board.agents", history.params(**own)),
          (board, "tools.activity", history.params(since=filters.since, until=filters.until, grid=filters.grid, **own)),
          (board, "prompts.agent_title", history.params(requested_agent=requested_agent, **own)) if own_row
          else (board, "prompts.titles", history.params(**own))) if filters else ()),
        # The commits of a session stored under its own id (_agent_git, session_commits).
        (("git",), "sessions.commit_counts", history.params(**own)),
        (("git",), "sessions.commits", history.params(sid=sid)),
    ]
    if root:
        tagged += [
            (("otel", "sources", "resources"), "sequence.otel", history.params(sid=sid)),
            (("files",), "files.changes", history.params(sid=sid, limit=MAX_DETAIL_ROWS)),
            (("resources",), "events.lm_usage", history.params(sid=sid, limit=2000, raw_session=history.qualified)),
        ]
    wanted = need | ({"board"} if need & _BOARD_FIELDS else set())
    return [(view, params) for tags, view, params in tagged if wanted.intersection(tags)]


def session_numbers(db: Any, sid: str, now: float | None = None, *, history: HistoryScope | None = None) -> dict | None:
    """Tokens, cost, tool calls and prompts of a main agent, the same as its agent detail.

    Read in the session's own read scope, so rows of a session that are in two stores
    (a move that is not done) are all counted. None when the board has no such session.
    """
    now = time.time() if now is None else now
    history = history or HistoryScope.local(db)
    board = _session_board(db, _CLUSTER_READS, sid, None, now, history, counts_only=True)
    if sid not in board.scope:
        return None
    row = board._agent_row(sid, sid, "", [0] * SPARK_POINTS)
    parts = [row.get(k) for k in ("input", "output", "cache_read", "cache_write")]
    return {
        "tokens": sum(int(v or 0) for v in parts) if any(v is not None for v in parts) else None,
        "cost_usd": row["cost_usd"],
        "tool_calls": row["tool_calls"],
        "prompts": (row.get("msgs") or {}).get("user"),
    }


def agent_detail(db: Any, agent_id: str, snapshot: Any = None, now: float | None = None,
                 *, history: HistoryScope | None = None, resolved: tuple[str, str] | None = None,
                 part: str | None = None, turns_before: float | None = None,
                 filters: Any = None) -> tuple[int, dict]:
    """*resolved*: what ``_resolve_agent(history, agent_id)`` returned, when the caller already read it.
    *filters*: what ``_session_filters(history, session, now)`` returned for the agent's session, when the caller
    already read it (beside the resolution: ``board_window_ahead``).

    *part*: a name of DETAIL_PARTS; the detail then holds only that part's fields and makes only their reads.
    *turns_before*: the start of a turn; ``turns`` is then the page of at most MAX_DETAIL_ROWS turns before it
    (the Turns tab reads a long session's older turns page by page)."""
    if part is not None and part not in DETAIL_PARTS:
        return 400, {"error": f"Unknown detail part: {part}"}
    need = DETAIL_FIELDS if part is None else DETAIL_PARTS[part]
    wants = need.__contains__
    now = time.time() if now is None else now
    history = history or HistoryScope.local(db)
    conn = None
    sid, bare = resolved or _resolve_agent(history, agent_id)
    if part == "scope":
        return 200, {"session_scope": _session_scope(db, sid, history)}
    # The board keys a subagent by its address, "<session>/<agent>"; the store reads take the agent id.
    agent = _agent_key(sid, bare)
    root = agent == sid
    requested_agent = "" if root else history.split(bare)[1]
    detail_scope = {"sid": sid, "requested_agent": requested_agent}
    from .projections.history import typed_rows

    # The board covers the session's whole life: only a part that shows a board field reads its first activity.
    uses_board = bool(need & _BOARD_FIELDS)
    own_row = _own_row_only(need)
    filters = (filters or _session_filters(history, sid, now)) if uses_board else None
    base = history
    # The reads below are of this session only: they are read ahead in one query, and the reads of *history*
    # answer from it. A read it does not hold (a page past the first, a read of another session) reads the store.
    history = read_ahead(history, _reads_ahead(history, sid, bare, root, requested_agent, filters, need))
    none = lambda: None  # noqa: E731
    otel_needed = need & {"otel", "sources", "resources"}
    # None of these reads needs another's result, so they start while the session's board loads; a cluster
    # (when nothing was read ahead) runs them side by side.
    with _StagedReads(_CLUSTER_READS, [
        (lambda: typed_rows(history.read("sequence.otel", sid=sid)) if root else {}) if otel_needed else dict,
        # One row more than the list: the count row comes first.
        (lambda: history.read_page("tools.detail", limit=MAX_DETAIL_ROWS + 1, **detail_scope))
        if wants("tool_calls") else _no_page,
        (lambda: _agent_models(history, sid, requested_agent, root, now)) if wants("by_model") else list,
        (lambda: _agent_turns(history, sid, requested_agent, before=turns_before)) if wants("turns") else list,
        # The newest test runs, after the count row of every run and the failed ones.
        (lambda: history.read_page("tools.detail", limit=MAX_DETAIL_ROWS + 1, query_mode="tests", real_calls=False,
                                   **detail_scope))
        if need & {"tests", "test_totals"} else _no_page,
        (lambda: typed_rows(history.read("sequence.context", sid=sid, requested_agent=requested_agent)))
        if need & {"context", "record"} else dict,
        (lambda: history.read_page("tools.detail", limit=MAX_DETAIL_ROWS, query_mode="errors", **detail_scope))
        if wants("errors") else _no_page,
        # The call list is capped, so the figures per tool come from all calls.
        (lambda: _tool_totals(history.read("tools.totals", **detail_scope)))
        if need & {"tool_totals", "otel", "sources"} else list,
        (lambda: history.read_page("files.changes", sid=sid, limit=MAX_DETAIL_ROWS) if root else _no_page())
        if wants("files") else _no_page,
        (lambda: _lm_by_extension(history, sid) if root else None) if wants("resources") else none,
        (lambda: history.read_page("requests.errors", limit=MAX_DETAIL_ROWS, **detail_scope))
        if wants("errors") else _no_page,
        (lambda: _session_row(history, sid)) if need & {"git", "runs", "record", "artifacts_count"} else dict,
        (lambda: _agent_skills(history, sid, bare, root)) if wants("skills") else list,
        (lambda: history.read("memory.changes", sid=sid, requested_agent=requested_agent))
        if wants("memory_changes") else list,
        (lambda: history.read("checkpoints.session", sid=sid)) if wants("checkpoints") else list,
        (lambda: history.read("sessions.config", sid=sid)) if wants("config_timeline") else list,
        (lambda: history.read("sessions.detail_counts", limit=1, page=True, **detail_scope)) if wants("totals") else list,
    ]) as reads:
        board, titles, activity = None, {}, {}
        if uses_board:
            board = _session_board(db, _CLUSTER_READS, sid, snapshot, now, history, filters=filters, facts_history=base,
                                   subagent_states_only=own_row and root)
            if sid not in board.scope:
                return 404, {"error": "No such agent"}
            keys = [(sid, a) for a in {sid, *board.agents_by_root.get(sid, ())}]
            # Only the agent's own row is shown: only its title and its line are made.
            keys = [key for key in keys if key == (sid, agent)] if own_row else keys
            activity, titles = _gather(_CLUSTER_READS, [
                lambda: board._activity_for(keys),
                lambda: board._titles(keys, requested_agent=requested_agent if own_row else None)])
        (otel_facts, call_page, by_model, turns, test_page, context_facts, tool_failures, tool_totals, file_page,
         lm_by_extension, request_failures, session, skills, memory_rows, checkpoint_rows, config_rows, total_rows) = (
            reads.result(i) for i in range(17))
    # Without the board, a part that needs the session's project for its record reads it from the session row.
    row = (board._agent_row(sid, agent, titles.get((sid, agent), _short(agent)), activity.get((sid, agent), [0] * SPARK_POINTS))
           if board is not None else {"id": agent, "project": None})
    subagents = [
        board._agent_row(sid, a, titles[(sid, a)], activity[(sid, a)])
        for a in sorted(board.agents_by_root.get(sid, ()))
        if a != sid and root
    ] if board is not None and wants("subagents") else []
    if root and wants("artifacts") and not wants("record"):
        # files.changes already joined this session's project. Only a session without that row needs a lookup.
        project = next((r["project_path"] for r in file_page[0] if r.get("project_path")), None)
        session = {"session_id": sid, "project_path": project} if project else _session_row(history, sid)
    if board is None and (wants("record") or (root and wants("artifacts"))) and not (session or {}).get("project_path"):
        # The session row has no project: the board row of the agent knows it.
        board = _session_board(db, _CLUSTER_READS, sid, snapshot, now, base,
                               filters=_session_filters(base, sid, now), facts_history=base)
        row = board._agent_row(sid, agent, _short(agent), [0] * SPARK_POINTS)
    git, runs, record = _gather(_CLUSTER_READS, [
        (lambda: _agent_git(history, session, sid)) if wants("git") else none,
        (lambda: _agent_runs(history, session, sid, row, now) if root else []) if wants("runs") else list,
        (lambda: _agent_record(db, conn, session, sid, row, root, history, context_facts=context_facts,
                               artifacts_only=not wants("record"))) if need & {"record", "artifacts"} else dict,
    ])

    live = board.live_by_sid.get(sid) if root and board is not None else None
    process = None if board is None else {
        "cpu_percent": row["cpu_percent"],
        "mem_mb": row["mem_mb"],
        "pids": row["pids"],
        "started_at": row["started_at"],
    }
    if live is None and process is not None:
        process["cpu_percent"] = process["mem_mb"] = None

    def call_agent(raw_agent: str | None) -> tuple[str, str | None]:
        """The address of the agent that made a call, and its name (the title of its row on the board)."""
        key = _agent_key(sid, raw_agent)
        return key, "Main agent" if key == sid else titles.get((sid, key))

    tool_calls = [_tool_call(r, call_agent) for r in call_page[0] if r["row_type"] == "item"]
    files = [_changed_file(r) for r in file_page[0]]
    tests = [_test_run(r) for r in test_page[0] if r["row_type"] == "item"]
    test_totals = _test_totals(test_page[0])
    errors, errors_next = _failures_page({"tool": tool_failures, "request": request_failures}, {})
    otel = _agent_otel(conn, sid, root, [t.get("mcp_server") or t["name"] for t in tool_totals], facts=otel_facts) \
        if otel_needed else None
    own_loops = [loop for loop in board.loops if loop["agent_id"] == agent or (root and loop["session_id"] == sid)] \
        if board is not None else []
    loop = None
    if own_loops:
        newest = own_loops[0]
        loop = {
            "pattern": newest["pattern"],
            "repeats": newest["repeats"],
            "since_ts": newest["since_ts"],
            "at_end": newest["at_end"],
            "tokens": newest.get("tokens"),
            "cost_usd": newest.get("cost_usd"),
        }
    keep_text = not history.qualified and capture_mode(db, default="full") == "full"
    makers: dict[str, Any] = {
        "memory_changes": lambda: [_memory_change(r) for r in memory_rows],
        "config_timeline": lambda: [
            _config_entry(r) for r in config_rows
            if root or (history.split(r["agent_id"])[1] if r.get("agent_id") else "") == requested_agent],
        "checkpoints": lambda: [
            _checkpoint(r, keep_text) for r in checkpoint_rows
            if root or (history.split(r["agent_id"])[1] if r.get("agent_id") else "") == requested_agent],
        "agent": lambda: row,
        "by_model": lambda: by_model,
        "subagents": lambda: subagents,
        "process": lambda: process,
        "skills": lambda: skills,
        "context": lambda: _agent_context(conn, sid, bare, root, facts=context_facts, raw_agent=requested_agent,
                                          raw_sid=history.split(sid)[1], keep_text=keep_text),
        "turns": lambda: turns,
        "tool_totals": lambda: tool_totals,
        "tool_calls": lambda: tool_calls,
        "files": lambda: files,
        "tests": lambda: tests,
        "test_totals": lambda: test_totals,
        "loop": lambda: loop,
        "errors": lambda: errors,
        "git": lambda: git,
        "runs": lambda: runs,
        "resources": lambda: _agent_resources(db, conn, board, sid, row, root, now, otel_facts=otel_facts,
                                              lm_by_extension=lm_by_extension),
        "otel": lambda: otel,
        "sources": lambda: _agent_sources(conn, sid, otel, facts=otel_facts) if root else None,
        "totals": lambda: _detail_totals(total_rows, root),
        "session_scope": lambda: _session_scope(db, sid, history),
        "artifacts_count": lambda: None if not root else record["artifacts_total"] if "artifacts_total" in record
        else _artifacts_count(history, session, sid, row),
    }
    out = {name: make() for name, make in makers.items() if name in need}
    out.update(record)
    if part == "counts":
        return 200, {"counts": detail_counts(out)}
    # The continuation of each list that stops at MAX_DETAIL_ROWS rows (None when it is whole): detail_page reads on.
    pages = {"tool_calls": _last_cursor(call_page) if "tool_calls" in out else _ABSENT,
             "files": _last_cursor(file_page) if "files" in out else _ABSENT,
             "tests": _last_cursor(test_page) if "tests" in out else _ABSENT,
             "errors": errors_next if "errors" in out else _ABSENT,
             "artifacts": record.get("pages", {}).get("artifacts") if "artifacts" in out else _ABSENT}
    out.pop("pages", None)
    shown = {name: cursor for name, cursor in pages.items() if cursor is not _ABSENT}
    return 200, {**out, "pages": shown} if shown else out


_ABSENT = object()


def _no_page() -> tuple[list[dict], tuple[str | None, ...], bool]:
    """The page of a list the detail does not read: no rows and nothing after them."""
    return [], (), False


def _last_cursor(page: tuple[list[dict], tuple[str | None, ...], bool]) -> str | None:
    """The continuation after a page's last row, when more rows follow it."""
    _rows, cursors, more = page
    return cursors[-1] if more and cursors else None


def _tool_call(row: dict, call_agent: Any) -> dict:
    """One call of the Tool calls list; *call_agent*: the address and the name of the agent that made a call."""
    address, name = call_agent(row.get("agent_id"))
    return {"ts": row["ts"], "name": row["tool_name"], "target": _one_line(row["target"], 300),
            "duration_ms": row["duration_ms"] or None, "failed": bool(row["is_error"]), "confirm": row["confirm"] or None,
            "input_bytes": row["input_bytes"], "output_bytes": row["output_bytes"], "agent_id": address, "agent": name}


def _test_run(row: dict) -> dict:
    """One run of the Test runs list: a call the writer flagged as a test run (tool_calls.panel_flags)."""
    return {"ts": row["ts"], "command": _one_line(row["target"], 200), "tool_call_id": row.get("tool_call_id"),
            "passed": not _test_failed(row["is_error"], row["exit_code"]), "duration_ms": row["duration_ms"] or None}


def _test_totals(rows: list[dict]) -> dict | None:
    """Every test run of the agent, passed and failed, from the count row of the read; None when it was not read."""
    count = next((r for r in rows if r.get("row_type") == "count"), None)
    if count is None:
        return None
    runs, failed = int(count.get("total") or 0), int(count.get("failed_total") or 0)
    return {"runs": runs, "passed": runs - failed, "failed": failed}


def _changed_file(row: dict) -> dict:
    return {"path": row["path"], "lines_added": _maybe_int(row["added"]), "lines_removed": _maybe_int(row["removed"]),
            "edits": row["edits"]}


# The lists of the detail that stop at MAX_DETAIL_ROWS rows and that detail_page reads on, page by page.
PAGED_LISTS = ("tool_calls", "files", "tests", "errors", "artifacts")
# The sources of the Failures list, each read newest first: failed tool calls and failed model requests.
_FAILURE_VIEWS = {"tool": "tools.detail", "request": "requests.errors"}


def _failure(row: dict, source: str) -> dict:
    if source == "tool":
        summary = row["result_summary"]
        return {"ts": row["ts"], "key": _tool_error_key(row["tool_name"], summary), "detail": _one_line(summary, 500),
                # What the failed call ran or delegated to ("Bash › git"), so a kind of failure reads by program.
                "group": {"kind": row.get("detail_kind") or "", "detail": row.get("detail") or ""}}
    error_type, status = row["error_type"], row["http_status"]
    return {"ts": row["ts"], "key": _api_error_key(error_type, status),
            "detail": " ".join(str(p) for p in (error_type, status) if p)}


def _failures_page(pages: dict[str, tuple[list[dict], tuple[str | None, ...], bool]],
                   starts: dict[str, str], limit: int | None = None) -> tuple[list[dict], str | None]:
    """The newest *limit* (default MAX_DETAIL_ROWS) failures of the sources' pages, newest first, and the continuation of the list:
    for each source with rows left, the continuation after its last row kept ("" for its start). None when every
    source is done.

    *starts*: the continuation each page was read after (none for a first page). A source's rows past the cut are
    read again by the next page, so a list of pages holds every failure newer than its oldest row: a tool failure
    is not missing between two request failures that are listed."""
    entries = sorted(
        ((row["ts"] is None, -(row["ts"] or 0.0), order, i, source, row)
         for order, (source, (rows, _cursors, _more)) in enumerate(pages.items())
         for i, row in enumerate(rows)),
        key=lambda entry: entry[:4])
    kept = entries[:MAX_DETAIL_ROWS if limit is None else limit]
    state: dict[str, str] = {}
    for source, (rows, cursors, more) in pages.items():
        count = sum(1 for entry in kept if entry[4] == source)
        if count < len(rows) or more:
            at = count - 1
            cursor = starts.get(source, "") if at < 0 else cursors[at] if at < len(cursors) else None
            if cursor is not None:
                state[source] = cursor
    return [_failure(entry[5], entry[4]) for entry in kept], json.dumps(state, sort_keys=True) if state else None


def _cursor(text: str, size: int) -> str:
    """*text* when it is a continuation of *size* values that a paged view gave, else ValueError."""
    try:
        values = json.loads(text)
    except ValueError:
        values = None
    if not isinstance(values, list) or len(values) != size:
        raise ValueError("Invalid continuation")
    return text


def _failure_starts(text: str) -> dict[str, str]:
    try:
        state = json.loads(text)
    except ValueError:
        state = None
    if not isinstance(state, dict) or not state or not set(state) <= set(_FAILURE_VIEWS):
        raise ValueError("Invalid continuation")
    sizes = {"tool": 6, "request": 5}
    return {source: _cursor(cursor, sizes[source]) if cursor else "" for source, cursor in state.items()}


def list_limit(value: str | None) -> int:
    """The rows a continuation reads: MAX_DETAIL_ROWS when not asked, else 1 to MAX_LIST_PAGE (ValueError otherwise)."""
    if not value:
        return MAX_DETAIL_ROWS
    try:
        limit = int(value)
    except ValueError:
        limit = 0
    if not 1 <= limit <= MAX_LIST_PAGE:
        raise ValueError(f"limit must be an integer from 1 to {MAX_LIST_PAGE}")
    return limit


def detail_page(db: Any, agent_id: str, name: str, after: str, *, history: HistoryScope | None = None,
                resolved: tuple[str, str] | None = None, snapshot: Any = None, now: float | None = None,
                limit: int | None = None) -> tuple[int, dict]:
    """The next page of the detail's list *name* (one of PAGED_LISTS) after the continuation *after* that the
    detail's ``pages`` or an earlier page gave: ``{"rows", "next"}``, the rows as the detail lists them and the
    continuation after them (None at the end of the list). *limit*: the rows of the page, at most MAX_LIST_PAGE: "Read
    all" reads a long list in a few reads, where pages of MAX_DETAIL_ROWS cost a read of the session each."""
    if name not in PAGED_LISTS:
        return 400, {"error": f"Unknown list: {name}"}
    if not after:
        return 400, {"error": "Missing after"}
    limit = MAX_DETAIL_ROWS if limit is None else limit
    if not 1 <= limit <= MAX_LIST_PAGE:
        return 400, {"error": f"limit must be an integer from 1 to {MAX_LIST_PAGE}"}
    history = history or HistoryScope.local(db)
    sid, bare = resolved or _resolve_agent(history, agent_id)
    root = _agent_key(sid, bare) == sid
    try:
        if name == "errors":
            starts = _failure_starts(after)
            scope = {"sid": sid, "requested_agent": "" if root else history.split(bare)[1]}
            pages = {source: history.read_page(_FAILURE_VIEWS[source], limit=limit, after=starts[source] or None,
                                               **({"query_mode": "errors"} if source == "tool" else {}), **scope)
                     for source in _FAILURE_VIEWS if source in starts}
            rows, following = _failures_page(pages, starts, limit)
            return 200, {"rows": rows, "next": following}
        if name == "tool_calls":
            # A page names the main agent; the drawer names a subagent from the rows it already lists.
            def call_agent(raw: str | None) -> tuple[str, str | None]:
                key = _agent_key(sid, raw)
                return key, "Main agent" if key == sid else None

            page = history.read_page("tools.detail", limit=limit, after=_cursor(after, 6), sid=sid,
                                     requested_agent="" if root else history.split(bare)[1])
            return 200, {"rows": [_tool_call(r, call_agent) for r in page[0] if r["row_type"] == "item"],
                         "next": _last_cursor(page)}
        if name == "tests":
            page = history.read_page("tools.detail", limit=limit, after=_cursor(after, 6), sid=sid,
                                     query_mode="tests", real_calls=False,
                                     requested_agent="" if root else history.split(bare)[1])
            return 200, {"rows": [_test_run(r) for r in page[0] if r["row_type"] == "item"], "next": _last_cursor(page)}
        if not root:
            # A subagent lists no files or artifacts: its session's are on the main agent's detail.
            return 200, {"rows": [], "next": None}
        if name == "files":
            page = history.read_page("files.changes", sid=sid, limit=limit, after=_cursor(after, 3))
            return 200, {"rows": [_changed_file(r) for r in page[0]], "next": _last_cursor(page)}
        from .session_record import artifacts_after

        session = _session_row(history, sid)
        project = str(session.get("project_path") or "")
        if not project:
            # As the detail's record: the board row of the session knows a project its session row does not.
            now = time.time() if now is None else now
            board = _session_board(db, _CLUSTER_READS, sid, snapshot, now, history)
            project = str(board._agent_row(sid, sid, _short(sid), [0] * SPARK_POINTS).get("project") or "") \
                if sid in board.scope else ""
        rows, following = artifacts_after(session, sid, project, after, history=history, limit=limit)
        return 200, {"rows": rows, "next": following}
    except ValueError as exc:
        return 400, {"error": str(exc)}


def _detail_totals(rows: list[dict], root: bool) -> dict | None:
    """The whole-session counts of the detail's capped lists (sessions.detail_counts); None when not read.

    The file figures are the session's: a subagent's detail lists no files, so it has none."""
    if not rows:
        return None
    row = rows[0]
    out = {name: row.get(name) for name in ("turns", "tool_failures", "request_errors")}
    files = {name: row.get(name) for name in ("changed_files", "lines_added", "lines_removed")}
    return out | (files if root else dict.fromkeys(files))


def _session_scope(db: Any, sid: str, history: HistoryScope | None = None) -> dict:
    """The session as the KQL tab names it: its id (on This node the stored id, else the pair ["node","session"]),
    the node that recorded it, and the Kusto link of its steps, as the session flow gives them.

    The cluster is the one *history* reads: in a node or All nodes scope the detail's *db* is a stand-in with no
    reader, and the tab said "Kusto not configured" for a session read from Kusto."""
    from ..stores import reader_feature
    from .flow_filters import session_kql_url

    reader = history.reader if history is not None and history.reader is not None else HistoryScope.local(db).reader
    settings = reader_feature(reader, "connection_info")
    parts = identity_parts(sid)
    node = parts[0] if parts else settings.node_id if settings else None
    return {"session_id": sid, "node_id": node, "session_kql_url": session_kql_url(settings, sid, None, None)}


def detail_counts(detail: dict) -> dict[str, int]:
    """The number each tab of the drawer shows, of the fields the detail holds (DrawerView's detailCounts).

    The lists stop at MAX_DETAIL_ROWS rows: a count comes from the whole-session ``totals`` when the detail holds
    them, else from the list. Failures counts the failed tool calls and the failed model requests it lists, and
    leaves out the loop, which the header has. A count whose fields the detail does not hold is left out."""
    totals = detail.get("totals") or {}
    failures = (None if totals.get("tool_failures") is None or totals.get("request_errors") is None
                else totals["tool_failures"] + totals["request_errors"])
    counts: dict[str, int | None] = {
        "context": len(detail["checkpoints"]) if "checkpoints" in detail else None,
        "turns": totals["turns"] if totals.get("turns") is not None
        else len(detail["turns"]) if "turns" in detail else None,
        "errors": failures if failures is not None else len(detail["errors"]) if "errors" in detail else None,
        "artifacts": detail.get("artifacts_total"),
        "commits": len(detail["commits"]) if detail.get("commits") is not None else None,
    }
    loaded = {row.get("path") for row in (detail.get("context_files") or {}).get("loaded") or []
              if isinstance(row.get("path"), str) and row.get("path")}
    counts["instructions"] = len(loaded) or None
    if "files" in detail and "memory_changes" in detail:
        listed = {row["path"] for row in detail["files"]}
        memory = {row["path"] for row in detail["memory_changes"]}
        changed = totals.get("changed_files")
        # A memory file the session edited is in both lists: it counts once. Past the listed files, a memory file
        # not among them counts as one more (it may be among the files not listed).
        counts["changes"] = (len(listed | memory) if changed is None or changed <= len(listed)
                             else changed + len(memory - listed))
    return {name: n for name, n in counts.items() if n is not None}

_MEMORY_CHANGE_FIELDS = (
    "ts", "path", "mechanism", "operation", "tool_name", "agent_id", "actor", "prompt_id", "turn_index",
    "lines_added", "lines_removed", "before_hash", "after_hash", "before_bytes", "after_bytes", "before_source",
    "after_source",
)
_CHECKPOINT_FIELDS = (
    "ts", "kind", "agent_id", "trigger", "checkpoint_no", "message_id", "files_count", "lines_added", "lines_removed",
    "before_tokens", "after_tokens", "dropped_messages", "dropped_tokens", "cumulative_dropped_tokens",
    "preserved_messages", "path", "tool_call_id", "prompt_id", "turn_index",
)


def _memory_change(row: dict) -> dict:
    """One memory or instruction file change as the store has it; "" and None stay "not known"."""
    return {name: row.get(name) for name in _MEMORY_CHANGE_FIELDS} | {"tool_call_id": row.get("source_event_id") or ""}


_CONFIG_FIELDS = (
    "ts", "kind", "agent_id", "tool", "source", "setting", "previous_value", "new_value", "previous_effort",
    "new_effort", "turn_index", "prompt_id",
)


def _config_entry(row: dict) -> dict:
    """One setting or change of the session's configuration timeline, with its fields as reported."""
    try:
        detail = json.loads(row.get("detail") or "{}")
    except ValueError:
        detail = {}
    return {name: row.get(name) for name in _CONFIG_FIELDS} | {"detail": detail if isinstance(detail, dict) else {}}


def _checkpoint(row: dict, keep_text: bool) -> dict:
    """One checkpoint with what it captured and its summary. The summary's text only while text is kept;
    a long one is a preview, and ``summary.hash`` names its whole text (memory.diff reads blobs by hash)."""
    try:
        detail = json.loads(row.get("detail") or "{}")
    except ValueError:
        detail = {}
    summary = None
    if row.get("summary_kind") and row.get("summary_seq") is not None:
        summary = {"kind": row["summary_kind"], "seq": row["summary_seq"], "title": row.get("summary_title") or "",
                   "text": (row.get("summary") or "") if keep_text else None,
                   "hash": row.get("summary_hash") or "", "bytes": row.get("summary_bytes")}
    return {name: row.get(name) for name in _CHECKPOINT_FIELDS} | {"detail": detail, "summary": summary}


def _agent_models(history: HistoryScope, sid: str, requested_agent: str, root: bool, now: float) -> list[dict]:
    """Calls, tokens and cost per model. A main agent without request rows uses its fallback usage, as estimates."""
    by_model: list[dict] = []
    seen: dict[str, dict] = {}
    for model_row in history.read("requests.models", sid=sid, requested_agent=requested_agent):
        model, n, i, o, cr, cw, ts, stored, known = (
            model_row[k] for k in ("model", "calls", "input_tokens", "output_tokens", "cache_read_tokens",
                                   "cache_creation_tokens", "last_ts", "cost_usd", "cost_known")
        )
        cost = _cost_of(stored, model, i, o, cr, cw, ts, known)
        row = seen.get(model)
        if row is None:
            row = seen[model] = {"model": model, "msgs": 0, "tokens": 0, "input": 0, "output": 0, "cache_read": 0,
                                 "cache_write": 0, "cached_share": None, "cost_usd": None}
            by_model.append(row)
        for key, value in (("msgs", n), ("tokens", i + o + cr + cw), ("input", i), ("output", o),
                           ("cache_read", cr), ("cache_write", cw)):
            row[key] += value
        row["cached_share"] = _ratio(row["cache_read"], row["input"] + row["cache_read"] + row["cache_write"])
        if known is False:
            # The model's calls with no cost that can be known: its cost is not known, never a part shown as all.
            row["cost_usd"], row["cost_reason"] = None, CACHE_NOT_REPORTED
        elif "cost_reason" not in row:
            row["cost_usd"] = _usd((row["cost_usd"] or 0.0) + cost) if cost is not None else row["cost_usd"]
    if not by_model and root:
        for fallback in _fallback_rows(history, 0.0, now + 60.0, sid):
            for model, usage in _fallback_models(fallback).items():
                cost, _ = _list_cost(
                    model, usage["input"], usage["output"], usage["cache_read"], usage["cache_write"], fallback["last_activity_at"]
                )
                by_model.append(
                    {
                        "model": model,
                        "msgs": usage["requests"],
                        "tokens": usage["input"] + usage["output"] + usage["cache_read"] + usage["cache_write"],
                        "input": usage["input"],
                        "output": usage["output"],
                        "cache_read": usage["cache_read"],
                        "cache_write": usage["cache_write"],
                        "cached_share": _ratio(usage["cache_read"], usage["input"] + usage["cache_read"] + usage["cache_write"]),
                        "cost_usd": _usd(cost),
                        "estimated": True,
                    }
                )
    return by_model


def _agent_record(db: Any, conn: Any, session: dict, sid: str, row: dict, root: bool,
                  history: HistoryScope, *, context_facts=None, artifacts_only: bool = False) -> dict:
    """Artifacts and commits of a main agent's session. A subagent shares its session's, so it has none here.

    Both have ``context_files``: a subagent's ``loaded`` holds the files it loaded itself, else its main agent's.
    """
    from .session_record import artifact_section, empty_artifacts, empty_record, record_section

    project = str(session.get("project_path") or row.get("project") or "")
    if artifacts_only:
        return artifact_section(session, sid, project, history=history) if root else empty_artifacts()
    agent = "" if root else str(row.get("id") or "")
    # A subagent's row id is its address, "<session>/<agent>"; the store keeps the agent id.
    raw_agent = history.split(agent)[1].rpartition(AGENT_SEPARATOR)[2] if agent else ""
    loaded = _loaded_files(conn, history.split(sid)[1], raw_agent,
                           facts=context_facts)
    from .queryable_context import session_context_files

    context_files = session_context_files(project, loaded, session.get("tool") or "", history=history)
    if not root:
        return {**empty_record(), "context_files": context_files}
    return {**record_section(db, session, sid, project, history=history), "context_files": context_files}


OTEL_MCP_ROWS = 200


# Copilot counts AI credits in nano AIU: 1e9 of them make one credit, as in its session file.
NANO_PER_CREDIT = 1e9


# A chat span whose session-file call is not found by its tokens matches a call of the
# same model and output that ended this close to the span's end.
OTEL_MATCH_S = 5.0


def _signal(rows: list[tuple[float, dict]]) -> dict:
    return {"count": len(rows), "last_ts": max((ts for ts, _d in rows), default=None)}


def _otel_calls(conn: Any, sid: str, chats: list[tuple[float, dict]], *, facts=None) -> list[dict]:
    """Each chat span of the session, with the OTel-only values, matched to its session-file call."""
    from ..ingesters.call_facts import copilot_call_key

    stored = facts.get("call", [])
    by_key = {key: (ts, model, out) for key, ts, model, out in stored if key}
    taken: set[float] = set()
    seen: set[str] = set()
    occurrence: dict[tuple, int] = defaultdict(int)
    calls = []
    for ts, d in chats:
        ident = str(d.get("otel.span_id") or d.get("gen_ai.response.id") or "")
        if ident and ident in seen:
            continue
        seen.add(ident)
        tokens = tuple(int(_num_or_none(d.get(k)) or 0) for k in (
            "gen_ai.usage.input_tokens", "gen_ai.usage.output_tokens",
            "gen_ai.usage.cache_read.input_tokens", "gen_ai.usage.cache_write.input_tokens"))
        n = occurrence[tokens]
        occurrence[tokens] += 1
        model = str(d.get("gen_ai.response.model") or d.get("gen_ai.request.model") or "")
        end = ts + (_num_or_none(d.get("duration_ms")) or 0) / 1000.0
        hit = by_key.get(copilot_call_key(sid, tokens, n))
        if hit is None:
            near = [r for r in stored if r[2] == model and r[3] == tokens[1] and abs(r[1] - end) <= OTEL_MATCH_S and r[1] not in taken]
            hit = (near[0][1], near[0][2], near[0][3]) if near else None
        ttft = _num_or_none(d.get("gen_ai.response.time_to_first_chunk"))
        nano = _num_or_none(d.get("github.copilot.nano_aiu"))
        call: dict = {
            "ts": ts,
            "end_ts": end,
            "model": model,
            "turn_id": str(d.get("github.copilot.turn_id") or ""),
            "initiator": str(d.get("github.copilot.initiator") or ""),
            "cost": _num_or_none(d.get("github.copilot.cost")),
            "nano_aiu": nano,
            "ai_credits": round(nano / NANO_PER_CREDIT, 6) if nano is not None else None,
            "ttft_ms": round(ttft * 1000, 1) if ttft is not None else None,
            "server_ms": _num_or_none(d.get("github.copilot.server_duration")),
            "duration_ms": _num_or_none(d.get("duration_ms")),
            "matched": hit is not None,
            "request_ts": hit[0] if hit else None,
        }
        if hit is not None:
            taken.add(hit[0])
        else:
            # Not in the session file: the span's own tokens, which no total of the board adds.
            call["tokens"] = dict(zip(("input", "output", "cache_read", "cache_write"), tokens))
        calls.append(call)
    return calls


def _agent_otel(conn: Any, sid: str, root: bool, mcp_names: Iterable[str] = (), *, facts=None) -> dict | None:
    """What OpenTelemetry sent for the session: counts per signal, and the values only OTel has.

    None for a subagent: the spans name the session, not an agent of it.
    """
    if not root:
        return None
    spans: list[tuple[float, dict]] = []
    span_events: list[tuple[float, dict]] = []
    logs: list[tuple[float, dict]] = []
    by_kind: dict[str, list[tuple[float, dict]]] = defaultdict(list)
    signals = facts.get("signal", [])
    for ts, kind, raw in signals:
        d = _parse_detail(raw)
        row = (ts, d)
        (spans if "span.name" in d else span_events if "parent_span" in d else logs).append(row)
        by_kind[kind[5:]].append(row)
    if not spans and not span_events and not logs:
        return None
    chats = [r for r in spans if str(r[1].get("gen_ai.operation.name") or "") == "chat" or str(r[1].get("span.name") or "").startswith("chat ")]
    calls = _otel_calls(conn, sid, chats, facts=facts)
    usage = by_kind.get("github.copilot.session.usage_info") or []
    context = None
    if usage:
        ts, d = usage[-1]
        current, limit = _num_or_none(d.get("github.copilot.current_tokens")), _num_or_none(d.get("github.copilot.token_limit"))
        context = {
            "ts": ts,
            "current": int(current) if current is not None else None,
            "limit": int(limit) if limit is not None else None,
            "share": _ratio(current, limit) if current is not None and limit else None,
            "messages": _maybe_int(_num_or_none(d.get("github.copilot.messages_length"))),
            "reports": len(usage),
        }
    agents = [r for r in spans if str(r[1].get("gen_ai.operation.name") or "") == "invoke_agent"]
    in_context = None
    if agents:
        ts, d = agents[-1]
        in_context = {
            "ts": ts,
            "turns": len(agents),
            "skills": _json_list(d.get("github.copilot.context.skills")),
            "custom_agents": _json_list(d.get("github.copilot.context.custom_agent_names")),
            "mcp_servers": _json_list(d.get("github.copilot.context.mcp_server_names")),
            "agent_type": str(d.get("github.copilot.agent.type") or ""),
        }
    # Copilot names an MCP server by the SHA-256 of its name; a name the session used is shown.
    # Copilot CLI calls a server's tool "<server>-<tool>", so each leading part of a tool name is tried.
    candidates: set[str] = set()
    for n in mcp_names:
        candidates.update(n[:i] for i, ch in enumerate(n) if ch in "-_/")
        candidates.add(n)
    names = {hashlib.sha256(n.encode("utf-8")).hexdigest(): n for n in candidates if n}
    lifecycle = []
    servers: dict[str, dict] = {}
    for ts, d in (by_kind.get("github.copilot.mcp.server.lifecycle") or [])[-OTEL_MCP_ROWS:]:
        h = str(d.get("github.copilot.mcp.server.name_hash") or "")
        entry = {"ts": ts, "state": str(d.get("github.copilot.mcp.server.state") or ""), "hash": h,
                 "name": names.get(h), "source": str(d.get("github.copilot.mcp.server.source") or "")}
        lifecycle.append(entry)
        servers[h] = entry
    if in_context:
        in_context["mcp_servers"] = [{"hash": h, "name": names.get(h), "state": (servers.get(h) or {}).get("state")} for h in in_context["mcp_servers"]]
    priced = [c for c in calls if c["nano_aiu"] is not None]
    return {
        "spans": _signal(spans),
        "span_events": _signal(span_events),
        "logs": _signal(logs),
        # Copilot CLI's metrics carry no session id: they are the process's, not this session's.
        "metrics": None,
        "calls": calls[:MAX_DETAIL_ROWS],
        "totals": {
            "calls": len(calls),
            "matched": sum(1 for c in calls if c["matched"]),
            "nano_aiu": sum(c["nano_aiu"] for c in priced) if priced else None,
            "ai_credits": round(sum(c["nano_aiu"] for c in priced) / NANO_PER_CREDIT, 6) if priced else None,
            "cost": sum(c["cost"] or 0 for c in calls) if any(c["cost"] is not None for c in calls) else None,
        },
        "context": context,
        "in_context": in_context,
        "mcp_lifecycle": lifecycle,
        "mcp_servers": list(servers.values()),
    }


def _agent_sources(conn: Any, sid: str, otel: dict | None, *, facts=None) -> dict:
    """How many records of the session came from each source: its session file, OTel, hooks."""
    one = facts["source"][0]
    hooks, hook_ts = facts["hooks"][0]
    otel = otel or {}
    span = otel.get("spans") or {"count": 0, "last_ts": None}
    return {
        "session_file": sum(int(v or 0) for v in one),
        "otel_spans": span["count"],
        "otel_span_events": (otel.get("span_events") or {}).get("count", 0),
        "otel_last_ts": max((x for x in (span["last_ts"], (otel.get("span_events") or {}).get("last_ts"), (otel.get("logs") or {}).get("last_ts")) if x), default=None),
        "hooks": int(hooks or 0),
        "hooks_last_ts": hook_ts,
    }


def _loaded_files(conn: Any, sid: str, agent: str = "", *, facts=None) -> list[dict]:
    """The files the session's own record shows it loaded, oldest first. See ingesters/loaded_files.

    For a subagent (*agent* set): its own rows, else the main agent's (rows without an agent).
    """
    rows = facts.get("loaded", [])
    if agent:
        own = [r for r in rows if r[4] == agent]
        rows = own or [r for r in rows if not r[4] or r[4] == sid]
    return [
        {"path": path, "name": _basename(path), "how": how, "detail": detail or "", "ts": ts or 0.0}
        for path, how, detail, ts, _a in rows[:MAX_LIST_ROWS]
    ]


def _session_context_files(folder: str, loaded: list[dict] | None = None) -> dict:
    """Instruction and config files that can affect a session working in *folder* (see tree_walk).

    ``loaded`` lists the files the session did load, inside the git root or not; a file of
    ``files`` that is among them has ``loaded: true``.
    """
    from ..tree_walk import files_for_folder

    found = files_for_folder(folder) if folder else {"git_root": None, "files": [], "read": False}
    loaded = loaded or []
    loaded_paths = {e["path"] for e in loaded}
    files = []
    for p in found["files"][:MAX_LIST_ROWS]:
        entry: dict = {"path": p, "name": _basename(p)}
        if p in loaded_paths:
            entry["loaded"] = True
        files.append(entry)
    return {
        "git_root": found["git_root"],
        "read": found["read"],
        "files": files,
        "total": len(found["files"]),
        "loaded": loaded,
    }


RUN_HISTORY_DAYS = 30


MAX_RUN_ROWS = 200


def _artifacts_count(history: HistoryScope, session: dict, sid: str, row: dict) -> int:
    """The session's artifacts, counted as its Artifacts tab counts them (session_record's rule), without listing them."""
    from .session_record import _artifact_sids, artifact_counts

    session = session or {}
    project = str(session.get("project_path") or row.get("project") or "")
    return artifact_counts({sid: (_artifact_sids(sid, session), project)}, history=history)[sid]


def _agent_git(history: HistoryScope, session: dict, sid: str) -> dict:
    """Branch and commit the session started on, and the commits attributed to it so far."""
    sid_stored = session.get("session_id") or sid
    counts = history.read("sessions.commit_counts", session_keys=history.keys((sid_stored,)))
    return {
        "branch": session.get("git_branch") or None,
        "commit": session.get("git_commit") or None,
        "commits_in_session": sum(row["count"] for row in counts),
    }


def _median(values: list[float]) -> float | None:
    ordered = sorted(values)
    if not ordered:
        return None
    mid = len(ordered) // 2
    return ordered[mid] if len(ordered) % 2 else (ordered[mid - 1] + ordered[mid]) / 2


def _agent_runs(history: HistoryScope, session: dict, sid: str, row: dict, now: float) -> list[dict]:
    """Ended runs of the same tool in the same project over the last 30 days, newest first.

    Each run has its duration, tokens (input and output) and changed files as a ratio to the
    median of the other runs in the list. A ratio is null when that median is zero or unknown.
    """
    from .session_details import _one_row_per_session

    tool = session.get("tool") or row.get("tool") or ""
    project = session.get("project_path") or row.get("project") or ""
    if not tool or not project:
        return []
    since = now - RUN_HISTORY_DAYS * 86400.0
    # A run counts when it ended in the window. Starts are read further back so a long run is not lost.
    node, _ = history.split(sid)
    result = history.require_reader().read("sessions.runs", {
        **node_scope(node), "since": since - RUN_HISTORY_DAYS * 86400.0, "until": since,
        "requested_tool": tool, "requested_path": project, "limit": 5000,
    })
    rows = _one_row_per_session(history.identify(result.rows))
    own = {sid, session.get("session_id") or sid}
    runs = []
    for r in rows:
        ended = float(r.get("ended_at") or 0)
        started = float(r.get("started_at") or 0)
        runs.append(
            {
                "session_id": r.get("session_id", ""),
                "started_at": started or None,
                "ended_at": ended,
                "duration_s": round(ended - started, 1) if started else None,
                "tokens": int(r.get("input_tokens") or 0) + int(r.get("output_tokens") or 0),
                "file_churn": int(r.get("files_modified") or 0),
                "cost_usd": _usd(r.get("cost_usd")),
                "current": r.get("session_id") in own,
            }
        )
    runs.sort(key=lambda r: r["ended_at"], reverse=True)
    runs = runs[:MAX_RUN_ROWS]
    others = [r for r in runs if not r["current"]]
    # A run with no tokens recorded (a process seen with no model request) is not a run that used none: it is left out
    # of the tokens median, or the median of a project's runs reads low.
    medians = {
        key: _median([float(r[key]) for r in others if r[key] is not None and (key != "tokens" or r[key] > 0)])
        for key in ("duration_s", "tokens", "file_churn")
    }
    for r in runs:
        for key, out in (("duration_s", "duration_ratio"), ("tokens", "tokens_ratio"), ("file_churn", "churn_ratio")):
            med = medians[key]
            r[out] = round(r[key] / med, 3) if r[key] is not None and med else None
    return runs


def _live_matches(board: _Board, sid: str) -> list[dict]:
    """The monitor's live sessions that belong to a board session: the same processes or the same UUID."""
    pids = set((board.live_by_sid.get(sid) or {}).get("pids", ()))
    uuid = _session_uuid(sid)
    out = []
    for live in board.live_sessions:
        live_id = str(live.get("session_id") or "")
        same_pids = pids & {int(p) for p in live.get("pids") or []}
        if live_id == sid or (uuid and _session_uuid(live_id) == uuid) or same_pids:
            out.append(live)
    return out


def _flat_tree(nodes: list[dict], depth: int, out: list[dict]) -> None:
    for node in nodes:
        out.append(
            {
                "pid": node.get("pid"),
                "ppid": node.get("ppid"),
                "name": node.get("name") or "",
                "role": node.get("role") or None,
                "cpu_percent": _as_number(node.get("cpu_pct")),
                "mem_mb": _as_number(node.get("mem_mb")),
                "depth": depth,
            }
        )
        _flat_tree(node.get("children") or [], depth + 1, out)


def _rate_limit(conn: Any, sid: str, *, facts=None) -> dict | None:
    """The newest rate-limit report that the tool sent for this session, or None."""
    row = next(iter(facts.get("rate", [])), None)
    if not row:
        return None
    try:
        limits = (json.loads(row[1] or "{}") or {}).get("rate_limits")
    except (TypeError, ValueError):
        return None
    if not isinstance(limits, dict) or not limits:
        return None
    windows = []
    for name, value in limits.items():
        if not isinstance(value, dict):
            continue
        used = _as_number(value.get("used_pct", value.get("used_percentage")))
        windows.append({"window": str(name), "used_pct": used, "resets_at": value.get("resets_at") or None})
    return {"ts": row[0], "windows": windows} if windows else None


def _lm_by_extension(history: HistoryScope, sid: str) -> list[dict] | None:
    """VS Code language-model tokens by extension, or None when the session has no such record."""
    from ..analysis.lm_usage import lm_usage

    node, raw = history.split(sid)
    usage = lm_usage(session_events(history.require_reader(), raw, node_scope(node), raw_session=history.qualified,
                                    view="events.lm_usage"))
    rows = [
        {
            "extension": ext,
            "input_tokens": stats.get("input_tokens", 0),
            "output_tokens": stats.get("output_tokens", 0),
            "total_tokens": stats.get("total_tokens", 0),
            "calls": stats.get("calls", 0),
            "models": stats.get("models", []),
        }
        for ext, stats in (usage.get("by_extension") or {}).items()
    ]
    rows.sort(key=lambda r: (-r["total_tokens"], r["extension"]))
    return rows or None


def _agent_resources(
    db: Any, conn: Any, board: _Board, sid: str, row: dict, root: bool, now: float, *, otel_facts=None,
    lm_by_extension: list[dict] | None = None,
) -> dict:
    """Network, state writes, peak CPU and processes from the live monitor, plus rates from the store.

    The monitor values are null when the agent has no live process: aictl keeps them only while it runs.
    """
    started = row.get("started_at")
    calls = row.get("tool_calls")
    minutes = ((row.get("ended_at") or now) - started) / 60.0 if started else 0.0
    per_min = round(calls / max(minutes, 1.0), 2) if calls is not None and minutes > 0 else None
    out: dict = {
        "bytes_in": None,
        "bytes_out": None,
        "state_writes": None,
        "cpu_peak": None,
        "tool_calls_per_min": per_min,
        "rate_limit": None,
        "lm_by_extension": None,
        "process_tree": [],
        "subprocesses": [],
    }
    if not root:
        return out
    out["rate_limit"] = _rate_limit(conn, sid, facts=otel_facts)
    out["lm_by_extension"] = lm_by_extension
    live = _live_matches(board, sid) if sid in board.live_by_sid else []
    if not live:
        return out
    out["bytes_in"] = sum(int(x.get("inbound_bytes") or 0) for x in live)
    out["bytes_out"] = sum(int(x.get("outbound_bytes") or 0) for x in live)
    out["state_writes"] = sum(int(x.get("state_bytes_written") or 0) for x in live)
    peaks = [float(x["peak_cpu_percent"]) for x in live if x.get("peak_cpu_percent") is not None]
    out["cpu_peak"] = round(max(peaks), 2) if peaks else None
    tree: list[dict] = []
    for x in live:
        _flat_tree(x.get("process_tree") or [], 0, tree)
    out["process_tree"] = tree[:MAX_DETAIL_ROWS]
    counts: dict[str, int] = defaultdict(int)
    for x in live:
        for name, n in (x.get("subprocess_count") or {}).items():
            counts[str(name)] += int(n or 0)
    out["subprocesses"] = [{"name": n, "count": c} for n, c in sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))]
    return out


def _maybe_int(value: Any) -> int | None:
    return None if value is None else int(value)


def _agent_skills(history: HistoryScope, sid: str, agent: str, root: bool) -> list[dict]:
    """The skills that one agent used. A main agent's list also holds its subagents' uses."""
    rows = history.read("skills.agents", sid=sid, requested_agent="" if root else history.split(agent)[1])
    return [
        row | {"started_by": ",".join(row["started_by"]) or None} for row in rows
    ]


_CONTEXT_POINTS = 200


def _agent_context(conn: Any, sid: str, agent: str, root: bool, *,
                   facts=None, raw_agent=None, raw_sid=None, keep_text: bool = True) -> dict | None:
    """Context size per model call of one agent: input, cache read and cache write together.

    A subagent has its own context, so a main agent's figure leaves its subagents out. A drop
    of more than half means that the tool made the context smaller, as compaction does.
    A value that the tool did not report is None. A split belongs to the whole session, so
    only its main agent has one. A main agent's record also has by_agent: the same figures
    (calls, first, last, peak) for the main agent and for each subagent of the session.
    """
    selected = "" if root else (raw_agent or agent)
    # The store sends one summary row per agent, the shown agent's curve and its calls since its last compaction.
    summaries = {row[0]: row for row in facts.get("calls", [])}
    own = summaries.get(selected)
    if own is None:
        return None
    (_a, calls, first, last, peak, drops, tool_tokens, limit, body_last, body_peak, available, last_ts, last_tool,
     last_model, last_tool_tokens) = own
    points = sorted(facts.get("series", []))
    step = points[0][2] if points else 1
    events = [r[1:] for r in facts.get("compaction", []) if r[0] == selected]
    split = None
    if root:
        split = next(iter(reversed(facts.get("split", []))), None)
    by_agent = None
    if root:
        parts = identity_parts(sid)
        by_agent = [
            # address: how a link opens that agent, with its session (an agent id alone is not unique).
            {"agent_id": a, "address": _agent_key(sid, identity(parts[0], a) if parts and a else a),
             "calls": row[1], "first": row[2], "last": row[3], "peak": row[4]}
            for a, row in sorted(summaries.items())
        ]
    result = {
        "tool_tokens": tool_tokens,
        "prompt_limit": limit,
        "limit_share": last / limit if limit else None,
        "request_bytes_last": body_last,
        "request_bytes_peak": body_peak,
        "available_tools": available,
        "compactions": [
            {
                "ts": ts,
                "tool": tool,
                "trigger": trigger or None,
                "before": before,
                "after": after,
                "freed": before - after if before is not None and after is not None else None,
                "duration_ms": took,
            }
            for ts, tool, trigger, before, after, took in events
        ],
        "split": dict(zip(("ts", "current", "system", "conversation", "tools"), split)) if split else None,
        "calls": calls,
        "first": first,
        "last": last,
        "peak": peak,
        "drops": drops,
        # The highest context of each run of `step` calls: a sample of every step-th call could miss the peak and
        # the fall of a compaction. `series_step` lets the chart name the calls a point stands for.
        "series": [size for _point, size, _step in points],
        "series_step": step,
    }
    if by_agent is not None:
        result["by_agent"] = by_agent
    breakdown = _context_breakdown(
        conn, raw_sid or sid, raw_agent or agent, root, facts=facts,
        tool=str(last_tool or ""), at_ts=float(last_ts or 0.0), total=last,
        limit=limit, tool_tokens=last_tool_tokens, split=result["split"], model=str(last_model or ""),
        keep_text=keep_text,
    )
    if breakdown is not None:
        result["breakdown"] = breakdown
    return result


# Context parts: key -> label. See ingesters/context_items for what each kind holds.
_CLAUDE_PARTS = {
    "memory_file": ("memory_files", "Memory files"),
    "skills": ("skills", "Skills"),
    "mcp_instructions": ("mcp_instructions", "MCP instructions"),
    "custom_agents": ("custom_agents", "Custom agents"),
    "tools_listed": ("tools_listed", "Deferred tools"),
}


_COPILOT_SECTION_KINDS = ("instruction_file", "skills", "custom_agents", "system_prompt_other")


_CLAUDE_REST = "System prompt and tool definitions (not itemized)"


_COPILOT_REST = "Conversation (not itemized)"


def _context_item_rows(conn: Any, sid: str, agent: str, root: bool, at_ts: float, *, facts=None) -> list[tuple]:
    """(kind, name, path, tokens) of the items in an agent's context at *at_ts*.

    The newest record of each item counts, unless the tool removed it, or a reset of
    its kind (or of all kinds: a compaction, a new system prompt) came after it.
    A subagent has only its own rows; a main agent the rows without an agent.
    """
    agents = ("", sid) if root else (agent,)
    rows = ([r[1:-1] for r in facts.get("item", []) if r[0] in agents and (r[6] or 0) <= at_ts])
    resets: dict[str, float] = {}
    for kind, name, _p, _t, _r, ts in rows:
        if kind == "reset":
            resets[name] = max(resets.get(name, 0.0), ts or 0.0)
    everything = resets.get("*", 0.0)
    return [
        (kind, name, path or "", int(tokens or 0))
        for kind, name, path, tokens, removed, ts in rows
        if kind != "reset" and not removed and (ts or 0.0) >= max(everything, resets.get(kind, 0.0))
    ]


def _part(key: str, label: str, tokens: int | None, estimated: bool, items: list[dict]) -> dict:
    items = sorted(items, key=lambda i: (-(i["tokens"] or 0), i["name"]))
    return {"key": key, "label": label, "tokens": tokens, "estimated": estimated, "items": items[:MAX_LIST_ROWS], "count": len(items)}


def _read_item_file(path: str) -> str:
    from pathlib import Path

    from ..records import _is_sensitive_path

    p = Path(path) if path else None
    if p is None or not p.is_absolute() or p.suffix.lower() not in {".md", ".mdc"} or _is_sensitive_path(str(p)):
        return ""
    try:
        if p.is_symlink() or not p.is_file() or p.stat().st_size > 500_000:
            return ""
        with p.open(encoding="utf-8", errors="replace") as fh:
            return fh.read(32_768)
    except OSError:
        return ""


def _item(name: str, path: str, tokens: int, texts: dict[str, str] | None = None, *, keep_text: bool = True) -> dict:
    label = _basename(path) if path else name
    row: dict[str, Any] = {"name": label, "path": path or None, "tokens": tokens, "estimated": True}
    raw = ((texts or {}).get(path or name) or (texts or {}).get(label) or _read_item_file(path)) if keep_text else ""
    if raw:
        masked = mask_secrets(raw[:32_768]).strip()
        if masked:
            row["detail"] = _one_line(masked, 120)
            row["text"] = masked
    return row


def _tool_groups(rows: list[tuple]) -> list[dict]:
    """Listed tool names grouped by their MCP server (``mcp__<server>__x``); other names one by one."""
    groups: dict[str, list[int]] = {}
    for _k, name, _p, tokens in rows:
        server = mcp_server_of(name)
        groups.setdefault(f"{server} (MCP)" if server else name, []).append(tokens)
    return [
        {"name": f"{g}: {len(v)} tools" if len(v) > 1 else g, "path": None, "tokens": sum(v), "estimated": True}
        for g, v in groups.items()
    ]


def _segment_calls(conn: Any, sid: str, agent: str, root: bool, at_ts: float, *, facts=None) -> list[tuple[float, int, int]]:
    """(ts, context size, output tokens) of the calls since the agent's last compaction up to *at_ts*."""
    calls = [
        (float(ts or 0.0), int(size), int(out or 0))
        for ts, size, out in ([(r[6], r[1], r[9]) for r in facts.get("call", [])
                               if r[0] == ("" if root else agent) and r[6] <= at_ts])
        if size
    ]
    cut = (max((r[1] for r in facts.get("compaction", []) if r[0] == ("" if root else agent) and r[1] <= at_ts),
               default=None))
    if cut is not None:
        after = [c for c in calls if c[0] > cut]
        calls = after or calls[-1:]
    return calls


# A reply is weighed by its output tokens, which also count thinking and tool call input.
_TOOL_RESULTS, _REPLIES, _PROMPTS = "Tool results", "Replies and tool calls", "User prompts"


def _call_steps(conn: Any, sid: str, agent: str, root: bool, calls: list[tuple[float, int, int]], *, facts=None) -> list[dict]:
    """The growth of the context from each call to the next, given to what came between them.

    A step's growth (call k minus call k-1, measured; below zero counts 0) is shared, in
    proportion to their sizes, among the tool results of the tools called after call k-1,
    the prompts sent after it and the reply of call k-1 (its output tokens). Each tool
    result and prompt belongs to the first call after it.
    """
    if len(calls) < 2:
        return []
    lo, hi = calls[0][0], calls[-1][0]
    agents = ("", sid) if root else (agent,)
    tools = ([r[1:] for r in facts.get("tool", []) if r[0] in agents and lo <= r[1] < hi])
    prompts = ([r[1:] for r in facts.get("prompt", []) if r[0] in agents and lo <= r[1] < hi])
    stamps = [c[0] for c in calls]
    by_call: dict[int, list[tuple[str, str, float]]] = defaultdict(list)
    for ts, name, size in tools:
        by_call[bisect.bisect_right(stamps, ts)].append((_TOOL_RESULTS, str(name or "?"), estimate_tokens_from_size(size or 0)))
    for ts, size in prompts:
        by_call[bisect.bisect_right(stamps, ts)].append((_PROMPTS, "", estimate_tokens_from_size(size or 0)))
    steps = []
    for k in range(1, len(calls)):
        grew = max(0, calls[k][1] - calls[k - 1][1])
        parts = [*by_call.get(k, []), (_REPLIES, "", float(calls[k - 1][2]))]
        weight = sum(w for _k, _n, w in parts)
        if weight <= 0:
            parts = [p for p in parts if p[0] != _REPLIES] or parts
            parts, weight = [(a, b, 1.0) for a, b, _w in parts], float(len(parts))
        shares: dict[tuple[str, str], float] = defaultdict(float)
        for kind, name, w in parts:
            shares[(kind, name)] += grew * w / weight
        top = max(shares.items(), key=lambda kv: kv[1])[0]
        steps.append({"ts": calls[k][0], "tokens": grew, "kind": top[0], "name": top[1] or None, "shares": shares})
    return steps


def _conversation_part(fixed: int, last: int, steps: list[dict]) -> tuple[dict, bool]:
    """The measured conversation: last call minus the first of the segment, with its items by call delta.

    The items add up the growth of every step, but the context also shrinks between steps (a tool result cleared, a
    turn's thinking dropped): items that add up to more than the conversation are scaled down to it, so a part of
    the last request never holds more than the request (``scaled`` says by how much)."""
    tokens = last - fixed
    clamped = tokens < 0
    totals: dict[tuple[str, str], float] = defaultdict(float)
    for step in steps:
        for key, value in step["shares"].items():
            totals[key] += value
    grown = sum(totals.values())
    scale = max(0, tokens) / grown if grown > max(0, tokens) else 1.0
    items = [
        # The step totals are measured; their share among the items is by size, so the items are estimates.
        {"name": f"{kind}: {name}" if name else kind, "path": None, "tokens": round(v * scale), "estimated": True,
         "basis": "call delta"}
        for (kind, name), v in totals.items()
        if round(v * scale) > 0
    ]
    part = _part("conversation", "Conversation", max(0, tokens), False, items)
    if scale < 1.0:
        part["scaled"] = round(scale, 4)
    return part, clamped


def _heaviest(steps: list[dict]) -> list[dict]:
    top = sorted(steps, key=lambda s: -s["tokens"])[:5]
    return [{"ts": s["ts"], "tokens": s["tokens"], "kind": s["kind"], "name": s["name"]} for s in top if s["tokens"] > 0]


def _context_report(conn: Any, sid: str, agent: str, root: bool, *, facts=None) -> dict | None:
    """The latest ``/context`` report of the agent: Claude Code's own count, by category and item."""
    agents = ("", sid) if root else (agent,)
    items = [r for r in facts.get("item", []) if r[0] in agents]
    head = (next(((r[6], r[3], r[4], r[7]) for r in reversed(items) if r[1] == "report"), None))
    if head is None:
        return None
    ts, model, total, limit = head
    rows = ([r[1:5] for r in items if r[1] in ("report_category", "report_item") and r[6] == ts])
    sections: dict[str, list[dict]] = defaultdict(list)
    for kind, name, detail, tokens in rows:
        if kind == "report_item":
            section, _sep, item = name.partition("|")
            sections[section.lower()].append({"name": item, "detail": detail or None, "tokens": tokens})
    parts = []
    for kind, name, _d, tokens in rows:
        if kind != "report_category":
            continue
        # A category's table, when the report has one: "MCP tools" -> "### MCP Tools".
        items = sorted(sections.get(name.lower(), []), key=lambda i: -i["tokens"])[:MAX_LIST_ROWS]
        parts.append({"key": re.sub(r"[^a-z0-9]+", "_", name.lower()).strip("_"), "label": name, "tokens": tokens, "items": items})
    parts.sort(key=lambda p: -p["tokens"])
    return {"ts": ts, "model": model or None, "total": total or None, "limit": limit or None, "parts": parts, "source": "claude /context"}


def _context_breakdown(
    conn: Any,
    sid: str,
    agent: str,
    root: bool,
    *,
    tool: str,
    at_ts: float,
    total: int,
    limit: int | None,
    tool_tokens: int | None,
    split: dict | None,
    model: str = "",
    facts=None,
    keep_text: bool = True,
) -> dict | None:
    """What fills an agent's context at its last model call, by part and item, as /context shows it.

    Claude Code: the calls since the last compaction are a segment. Its first call is ``fixed``
    (system prompt, tools, attachments, first prompt); the conversation is the last call minus
    it, measured, with items by call delta. The attachment parts inside ``fixed`` are size
    estimates (utils.estimate_tokens_from_size), scaled down when they add up to more than ``fixed``; ``rest`` is what they leave
    of it. Copilot CLI: the measured split at shutdown, else the system prompt estimate and the
    measured tool definitions. ``clamped`` says that a figure was below zero and is shown as 0.
    ``heaviest`` holds the five calls that grew the context most. ``reported`` is the latest
    ``/context`` report of Claude Code, when the session has one. None when nothing is known.
    """
    rows = _context_item_rows(conn, sid, agent, root, at_ts, facts=facts)
    calls = _segment_calls(conn, sid, agent, root, at_ts, facts=facts) if total else []
    steps = _call_steps(conn, sid, agent, root, calls, facts=facts)
    parts: list[dict] = []
    fixed: int | None = None
    clamped = False
    rest_tokens: int | None = None
    copilot = tool.startswith("copilot") or any(r[0] in ("instruction_file", "system_prompt_other") for r in rows)
    reported = None if copilot else _context_report(conn, sid, agent, root, facts=facts)
    if copilot:
        from ..ingesters.context_items import copilot_system_prompt_texts

        texts = copilot_system_prompt_texts(sid) if keep_text else {}
        if not root:
            split = None
        items = [_item(name, path, tokens, texts, keep_text=keep_text) for kind, name, path, tokens in rows if kind in _COPILOT_SECTION_KINDS and kind != "skills"]
        skills = [r[3] for r in rows if r[0] == "skills"]
        if skills:
            skill_item: dict[str, Any] = {"name": f"Skills: {len(skills)} skills", "path": None, "tokens": sum(skills), "estimated": True}
            if skill_text := texts.get("available_skills"):
                masked = mask_secrets(skill_text[:32_768]).strip()
                if masked:
                    skill_item["detail"] = _one_line(masked, 120)
                    skill_item["text"] = masked
            items.append(skill_item)
        if not items and split is None:
            return None
        if split is not None:
            parts.append(_part("system_prompt", "System prompt", split.get("system"), False, items))
            parts.append(_part("tool_definitions", "Tool definitions", split.get("tools"), False, []))
            parts.append(_part("conversation", "Conversation", split.get("conversation"), False, []))
            rest_label = "Not itemized"
        else:
            parts.append(_part("system_prompt", "System prompt", sum(i["tokens"] for i in items), True, items))
            parts.append(_part("tool_definitions", "Tool definitions", tool_tokens, False, []))
            rest_label = _COPILOT_REST
        known = [p["tokens"] for p in parts]
        if total and all(t is not None for t in known):
            rest_tokens = total - sum(known)
            if rest_tokens < 0:
                rest_tokens, clamped = 0, True
        if calls:
            fixed = calls[0][1]
    elif tool.startswith("claude") or rows:
        if not calls:
            return None
        fixed = calls[0][1]
        by_kind: dict[str, list[tuple]] = {}
        for r in rows:
            if r[0] in _CLAUDE_PARTS:
                by_kind.setdefault(r[0], []).append(r)
        estimate = sum(r[3] for kind_rows in by_kind.values() for r in kind_rows)
        scale = fixed / estimate if estimate > fixed else 1.0
        for kind, kind_rows in by_kind.items():
            key, label = _CLAUDE_PARTS[kind]
            scaled = [(k, n, p, round(t * scale)) for k, n, p, t in kind_rows]
            items = _tool_groups(scaled) if kind == "tools_listed" else [_item(n, p, t, keep_text=keep_text) for _k, n, p, t in scaled]
            part = _part(key, label, sum(r[3] for r in scaled), True, items)
            if scale < 1.0:
                part["scaled"] = round(scale, 4)
            parts.append(part)
        rest_tokens = max(0, fixed - sum(p["tokens"] for p in parts))
        conversation, clamped = _conversation_part(fixed, total, steps)
        parts.append(conversation)
        rest_label = _CLAUDE_REST
        if limit is None and reported and reported["limit"] and (not model or reported["model"] in (None, model)):
            limit = reported["limit"]
    else:
        return None
    parts.sort(key=lambda p: -(p["tokens"] or 0))
    out = {
        "at_ts": at_ts or None,
        "total": total or None,
        "limit": limit or None,
        "fixed": fixed,
        "parts": parts,
        "rest": {"key": "rest", "label": rest_label, "tokens": rest_tokens, "clamped": clamped},
        "heaviest": _heaviest(steps),
    }
    if reported is not None:
        out["reported"] = reported
    return out


def _tool_totals(rows: Iterable[dict]) -> list[dict]:
    """Per tool: calls, failures, run time (total, median, p95, max) and input and output size.

    A call with no recorded time or size does not count toward that figure.
    """
    rows = list(rows)
    servers = known_mcp_servers(t["tool_name"] for t in rows)
    out = []
    for t in rows:
        name = t["tool_name"]
        timed = t["timed"]
        ni, no = t["input_count"], t["output_count"]
        out.append({
            "name": name,
            "mcp_server": mcp_server_of(name, servers),
            "calls": t["calls"],
            "failed": t["failures"],
            "total_ms": _ms(t["timed_duration"]) if timed else None,
            "p50_ms": _ms(t["p50_duration"]) if timed else None,
            "p95_ms": _ms(t["p95_duration"]) if timed else None,
            "max_ms": _ms(t["max_duration"]) if timed else None,
            "input_bytes": t["input_bytes"] if ni else None,
            "output_bytes": t["output_bytes"] if no else None,
            "avg_input_bytes": round(t["input_bytes"] / ni) if ni else None,
            "avg_output_bytes": round(t["output_bytes"] / no) if no else None,
            "max_output_bytes": t["max_output_bytes"] if no else None,
            "details": detail_rows(t.get("details")),
        })
    out.sort(key=lambda t: (-t["calls"], t["name"]))
    return out


def _agent_turns(history: HistoryScope, sid: str, requested_agent: str, *, before: float | None = None) -> list[dict]:
    """One row per prompt, or per model call for a session with no stored prompt: the newest MAX_DETAIL_ROWS, or
    those before the turn that started at *before*."""
    return [
        {
            "ts": row["ts"], "text": mask_secrets(row["text"]), "tools": row["tools"],
            "model": row["model"] if row["calls"] else None,
            "input": row["input_tokens"], "output": row["output_tokens"],
            "cache_read": row["cache_read_tokens"], "cache_write": row["cache_creation_tokens"],
            "cost_usd": _usd(row["cost_usd"]), "subagent_calls": row["subagent_calls"], "reply_ms": row["reply_ms"] or None,
        }
        for row in history.read("prompts.turns", sid=sid, requested_agent=requested_agent, limit=MAX_DETAIL_ROWS, page=True,
                                **({"before_ts": before} if before is not None else {}))
    ]


def _one_row_per_session(rows: list[dict]) -> list[dict]:
    """Drop extra rows for a session recorded under several ids (in place order).

    A hook row and a correlator ``tool:pid:<uuid>`` row share a UUID, so both
    resolve to one transcript and would each report its full totals. The first
    row stays (a live row keeps its live fields) and takes the transcript's
    numbers if another row has them.
    """
    from ..records import _USAGE_PROFILE_KEYS, _session_uuid

    kept: dict[str, dict] = {}
    out: list[dict] = []
    for row in rows:
        uuid = _session_uuid(row.get("session_id", ""))
        if uuid is None:
            out.append(row)
            continue
        first = kept.get(uuid)
        if first is None:
            kept[uuid] = row
            out.append(row)
        elif row.get("tokens_source") == "transcript" and first.get("tokens_source") != "transcript":
            first.update({k: row[k] for k in _USAGE_PROFILE_KEYS if k in row})
    return out
