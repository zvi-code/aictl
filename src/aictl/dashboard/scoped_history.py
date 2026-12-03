"""Kusto-backed Board routes for a remote node or the whole fleet."""

import json
import logging
import math
import threading
import time
from datetime import datetime, timezone
from types import SimpleNamespace

from ..stores import UnresolvedObservationsError, has_history
from ..stores.base import StoreError
from ..tool_scope import is_selected, normalize_selection, stored_ids_for
from .history_scope import Scope, ScopeError, identity, label, parse_identity
from .projection_utils import MAX_LIST_PAGE
from .projections.history import CALLS_PAGE, HistoryScope, complete_rows, configured_reader, node_scope, scoped_records
from .reused_answers import ReusedAnswers
from .session_evidence import EvidenceInputError, session_evidence

logger = logging.getLogger(__name__)
_aux_locks = {name: threading.Lock() for name in ("machine", "context")}
_aux_cache: dict[str, dict[tuple, tuple[float, bytes]]] = {name: {} for name in _aux_locks}


def _reported_context(history, tools, now, projects: tuple[str, ...] = ()):
    from . import context_projection
    from .queryable_context import inventory_rows, inventory_snapshot, telemetry_rows

    inventory = history.read("files.inventory")
    telemetry = history.read("context.telemetry")
    daily = context_projection._read_context_daily(history, tools, now)
    growth = history.read("context.growth", since=now - context_projection.CONTEXT_GROWTH_S, until=now,
                          growth_points=context_projection.CONTEXT_GROWTH_POINTS, calendar_bins=True)
    try:
        published_rows = history.read("settings.published")
    except (StoreError, KeyError, ValueError):
        published_rows = []
    nodes = {r["node_id"] for rows in (inventory, telemetry, daily, growth, published_rows) for r in rows}
    # Each node's sample is the latest in its calendar bin; at the bin's start, the nodes share one
    # time axis, so a chart draws one line per node, not dots scattered between the others' times.
    width = context_projection.CONTEXT_GROWTH_S / context_projection.CONTEXT_GROWTH_POINTS
    parts = []
    for node in sorted(nodes, key=lambda n: (label(n) == "legacy", label(n))):
        reports = telemetry_rows([r for r in telemetry if r["node_id"] == node])
        for report in reports:
            report["as_of"] = datetime.fromtimestamp(report["ts"], timezone.utc).isoformat(timespec="seconds")
        snapshot = inventory_snapshot(inventory_rows([r for r in inventory if r["node_id"] == node]), reports, reported=True)
        snapshot.agent_memory = [r for r in snapshot.agent_memory if is_selected(r["tool"], tools)]
        node_pub = [r for r in published_rows if r.get("node_id") == node]
        data = context_projection._context_from_snapshot(snapshot, tools, now, True, {
            "daily": context_projection._daily_from_rows([r for r in daily if r["node_id"] == node], now),
            "observed": context_projection.observed_models([r for r in daily if r["node_id"] == node]),
            "growth": [{"ts": math.floor(r["ts"] / width) * width, "mem_tokens": r["mem_tokens"],
                        "memory_entries": r["memory_entries"]} for r in growth if r["node_id"] == node],
        }, global_budget=True, projects=projects, node_id=label(node), published=node_pub)
        parts.append({**data, "node_id": label(node)})
    return {"generated_at": now, "nodes": parts}


def _reported_machine(history, tools, now):
    from .node_views import REPORT_WINDOW_S, _status, report_since

    reports = history.require_reader().read("nodes.reports", {
        **node_scope(history.node), "report_mode": "machine", "limit": 20_000,
        "since": report_since(now, REPORT_WINDOW_S),
    })
    hosts = [
        {"node_id": label(r["node_id"]), "status": _status(r["ts"], now, stale=reports.stale), "ts": r["ts"],
         "host_cpu_percent": r["cpu_percent"], "host_memory_used_mb": r["memory_used_mb"],
         "host_memory_total_mb": r["memory_total_mb"], "live_sessions": r["active_sessions"],
         "active_processes": r["active_processes"] if r["daemon_pid"] else None,
         "daemon_pid": r["daemon_pid"], "files": r["files"], "live_in_rate": r["inbound_bps"],
         "live_out_rate": r["outbound_bps"], "ai_token_rate": r["ai_token_rate"]}
        for r in complete_rows(reports)
    ]
    rows = history.read("runtime.processes", limit=1001, restrict_tools=tools is not None,
                        requested_tools=list(stored_ids_for(tools)) if tools is not None else [])
    procs = [
        {k: r[k] for k in ("session_id", "pid", "tool", "role", "joined_at")} | {"node_id": label(r["node_id"])}
        for r in rows if r["row_type"] == "process"
    ]
    total, = (r["total"] for r in rows if r["row_type"] == "total")
    return {"generated_at": now, "hosts": hosts, "recorded_processes": procs, "recorded_total": total}


def published_settings(history, now):
    """The tool settings each node of *history*'s scope last published (settings_publication.py)."""
    from ..settings_publication import node_settings

    return {"generated_at": now, "nodes": node_settings(history.read("settings.published"), label)}


# The store of a node history request. One object keeps the flows built for these requests,
# keyed by reader and node, so the windows of a long flow do not read the session again.
_REPORTED = SimpleNamespace(_reported_history=True, capture="full", _keeps_text=lambda: True)


# The session finder reads every session's totals: 13 s on a small cluster for one page. Its answer is reused
# (reused_answers.py): fresh for 45 s, then returned at once while one read in the background refreshes it, never
# older than 10 min; the answer says when it was read. Reads of one page wait for the same read.
_FINDER = ReusedAnswers("session-finder")


def reused_search(history, finder, now: float, read, *, clock=None, background=None) -> dict:
    """The finder's answer for *finder*: reused while fresh, else read (in the background when an older answer
    can stand in)."""
    key = (history.reader, history.node, history.qualified, json.dumps(finder.view_params(), sort_keys=True, default=str))
    return _FINDER.answer(key, read, now, clock=clock, background=background)


_BARE_CANDIDATES = 20


def bare_candidates(reader, scope: Scope, raw: str) -> list[dict]:
    """The node-qualified records a bare (not node-qualified) id names in *scope*: the sessions of that id on each
    node, else the sessions that hold a subagent of that id. A link copied from This node, or a session id typed
    into the address, names a session without its node."""
    from .projection_utils import agent_address

    found = reader.read("sessions.lookup", {**node_scope(scope.node), "requested_session": raw, "limit": _BARE_CANDIDATES})
    pairs = {(r["node_id"] or "", r["session_id"]) for r in found.rows if r.get("session_id") == raw}
    if not pairs:
        agents = reader.read("agents.resolve", {**node_scope(scope.node), "requested_agent": raw, "limit": _BARE_CANDIDATES})
        best = min((r["priority"] for r in agents.rows), default=None)
        pairs = {(r["node_id"] or "", agent_address(r["session_id"], raw)) for r in agents.rows if r["priority"] == best}
    # Named nodes by name, untagged (legacy) history last, as the node lists order them.
    ordered = sorted(pairs, key=lambda pair: (pair[0] == "", pair[0], pair[1]))
    return [{"node_id": label(node), "id": identity(node, value)} for node, value in ordered]


def resolve_identity(reader, scope: Scope, value: str) -> tuple[str, str]:
    """(node, id) of a record named node-qualified, or by its bare id when exactly one node of *scope* holds it.
    A bare id no node holds is a 404; one held by several nodes is a 409 that lists them to choose from."""
    if value.startswith("["):
        return parse_identity(value, scope)
    if not 1 <= len(value) <= 384 or any(ord(c) < 32 for c in value):
        raise ScopeError("A valid node-qualified identity is required")
    candidates = bare_candidates(reader, scope, value)
    where = "on this node" if scope.node is not None else "on any node"
    if not candidates:
        raise ScopeError(f"No session or agent {value} is recorded {where}", 404, "not_found", candidates=[])
    if len(candidates) > 1:
        raise ScopeError(f"{value} is recorded on more than one node: choose one", 409, "ambiguous_identity",
                         candidates=candidates)
    return parse_identity(candidates[0]["id"], Scope("fleet"))


def route(db, scope, path, query, params, now, *, reader=None):
    from . import (
        artifact_details,
        board_filters,
        flow_projection,
        insights,
        memory_views,
        node_views,
        projection_utils,
        session_details,
        thinking,
    )
    from .session_record import _reader_search, finder_query

    def one(name):
        values = params.get(name, [""])
        if len(values) != 1 or len(values[0]) > 4096:
            raise ScopeError(f"Invalid {name}")
        return values[0]

    def number(name):
        value = one(name)
        if not value:
            return None
        try:
            result = float(value)
            if math.isfinite(result) and result >= 0:
                return result
        except ValueError:
            pass
        raise ScopeError(f"Invalid {name}")

    def integer(name, default, maximum):
        value = number(name)
        if value is None:
            return default
        if not value.is_integer() or value > maximum:
            raise ScopeError(f"{name} must be an integer between 0 and {maximum}")
        return int(value)

    def position(name):
        """A flow position: older events, read on demand, have negative positions."""
        value = one(name)
        if not value:
            return None
        try:
            result = int(value)
        except ValueError:
            raise ScopeError(f"Invalid {name}") from None
        if abs(result) > 10**9:
            raise ScopeError(f"{name} is out of range")
        return result

    def selected():
        return normalize_selection(p for v in params["tool"] for p in v.split(",")) if "tool" in params else None

    contract = {"kind": scope.kind, "node_id": label(scope.node) if scope.node is not None else None}

    def result(status, body):
        if status == 200:
            body = {**body, "node_scope": contract}
        return status, json.dumps(body).encode()

    endpoint = path.removeprefix("/api/board/") if path.startswith("/api/board/") else path
    if endpoint in {"excerpt", "health", "action"}:
        raise ScopeError("This route is available only on This node", 422, "local_only")
    reader = reader if reader is not None else configured_reader(db)
    if not has_history(reader):
        raise ScopeError("Node history requires a shared Kusto store", 422, "unsupported_scope")

    history = HistoryScope(reader, scope.node, qualified=True)
    try:
        # "all" is the whole stored history, as on This node (board_filters.parse_filters): the period a drawer opened
        # from a view over all history asks for.
        lo, hi = (0.0 if one("since") == "all" else number("since")), number("until")
        if lo is not None and hi is not None and lo >= hi:
            raise ScopeError("since must be earlier than until")
        if endpoint in _aux_locks:
            tools = selected()
            req_projects = tuple(p for p in params.get("project", ()) if p) if endpoint == "context" else ()
            key = (reader, scope, tools, req_projects)
            cache = _aux_cache[endpoint]
            with _aux_locks[endpoint]:
                hit = cache.get(key)
                if hit and time.monotonic() - hit[0] < (300 if endpoint == "context" else 45):
                    return 200, hit[1]
                payload = _reported_context(history, tools, now, projects=req_projects) if endpoint == "context" else _reported_machine(history, tools, now)
                status, body = result(200, payload)
                cache[key] = (time.monotonic(), body)
                if len(cache) > 6:
                    cache.pop(next(iter(cache)))
                return status, body
        if endpoint == "projects":
            from .project_filter import catalog

            return result(200, catalog(history))
        if endpoint == "settings":
            return result(200, published_settings(history, now))
        if endpoint == "agent/resolve":
            value = one("id")
            if value.startswith("["):
                node, raw = parse_identity(value, scope)
                return result(200, {"id": value, "candidates": [{"node_id": label(node), "id": identity(node, raw)}]})
            if not 1 <= len(value) <= 384 or any(ord(c) < 32 for c in value):
                raise ScopeError("Invalid id")
            return result(200, {"id": value, "candidates": bare_candidates(reader, scope, value)})
        if endpoint == "session/records":
            node, raw = resolve_identity(reader, scope, one("session_id"))
            part = one("part")
            if part not in {"events", "processes", "mcp", "calls"}:
                raise ScopeError("Unknown session record type")
            try:
                records = scoped_records(HistoryScope(reader, node), raw, part, until=number("until"), kind=one("kind"),
                                         after=one("after") or None, limit=integer("limit", CALLS_PAGE, MAX_LIST_PAGE) or CALLS_PAGE)
            except ValueError as exc:
                raise ScopeError(str(exc)) from None
            if part == "calls":
                for call in records["calls"]:
                    call["session_id"] = identity(node, raw)
            return result(200, {"node_id": label(node), **records})
        if path in insights.ROUTES:
            return result(*insights.insight(insights.ROUTES[path], board_filters.parse_filters(query, now), now,
                                            history=history))
        if endpoint in {"mcp", "mcp/server", "convergence"}:
            from .board_routes import _pattern_view

            return result(*_pattern_view(path, params, query, now, history))
        if endpoint == "session/convergence":
            from .convergence import session_convergence

            node, raw = resolve_identity(reader, scope, one("session_id"))
            return result(*session_convergence(identity(node, raw), now, history=HistoryScope(reader, node, qualified=True)))
        if endpoint == "investigation":
            # The stored investigation of one session, read on the node that holds it. The node that ran it wrote its
            # rows under its own node id; the ids in the answer are the node's own (the page knows the node).
            from ..investigations import routes as investigation_routes

            node, raw = resolve_identity(reader, scope, one("session_id"))
            asked = {"session_id": raw, "section": one("section")}
            return result(*investigation_routes.read(HistoryScope(reader, node), lambda key: asked.get(key, "")))
        if endpoint == "investigation/rows":
            from ..investigations import routes as investigation_routes

            node, raw = resolve_identity(reader, scope, one("session_id"))
            asked = {**{key: one(key) for key in ("kind", "since", "until", "agent", "tool", "detail", "failed", "after",
                                                   "limit")}, "session_id": raw}
            return result(*investigation_routes.rows(HistoryScope(reader, node), lambda key: asked.get(key, "")))
        if endpoint == "investigations":
            # Every node's stored investigations: their session ids are node-qualified, as the drawer opens them.
            from ..investigations import routes as investigation_routes

            return result(*investigation_routes.listed(history))
        if endpoint in {"tool", "error"}:
            name = one("name" if endpoint == "tool" else "key")
            if not name:
                raise ScopeError("Missing detail identifier")
            filters = board_filters.parse_filters(query, now)
            if abs(filters.until - now) <= 10:
                filters = board_filters._clock_range(filters)
            if endpoint == "tool":
                return result(*artifact_details.tool_detail(db, name, now, filters=filters, history=history,
                                                            detail=artifact_details.requested_detail(params)))
            page = artifact_details.error_page(one("offset"), one("limit"))
            if page is None:
                raise ScopeError("offset and limit must be whole numbers")
            return result(*artifact_details.error_detail(db, name, now, filters=filters, history=history, **page))
        if endpoint == "sessions":
            try:
                finder = finder_query({**params, "limit": [str(integer("limit", 50, 200) or 1)]}, max_limit=200)
            except ValueError as exc:
                raise ScopeError(str(exc)) from exc
            return result(200, reused_search(history, finder, now, lambda: _reader_search(None, history, finder, now=now)))
        if endpoint == "prompt":
            node, raw = resolve_identity(reader, scope, one("session_id"))
            ts = number("ts")
            if ts is None:
                raise ScopeError("Missing ts")
            return result(*artifact_details.prompt_detail(db, ts, identity(node, raw), now,
                                               history=HistoryScope(reader, node, qualified=True)))
        if endpoint == "skill":
            name = one("name")
            if not name:
                raise ScopeError("Missing detail identifier")
            return result(*artifact_details.skill_detail(db, name, now, lo, hi, selected(), history=history))
        if endpoint == "file":
            name = one("path")
            if not name:
                raise ScopeError("Missing detail identifier")
            node = scope.node
            if record := one("record"):
                node, raw_path = parse_identity(record, scope, max_length=4096)
                if raw_path != name:
                    raise ScopeError("The record does not match the requested path")
            elif node is None:
                raise ScopeError("A fleet file detail requires a node-qualified record")
            return result(*artifact_details.file_detail(db, name, now, since=lo, until=hi,
                                             history=HistoryScope(reader, node, qualified=True)))
        if path == "/api/board/thinking/search":
            return result(*thinking.handle(path, one, db, history, now, reported=True, query=query))
        if path in thinking.ROUTES:
            node, raw = resolve_identity(reader, scope, one("session_id"))
            return result(*thinking.handle(path, one, db, HistoryScope(reader, node, qualified=True), now, reported=True,
                                           session=identity(node, raw)))
        if path in memory_views.ROUTES:
            if endpoint.startswith("agent/"):
                node, raw = resolve_identity(reader, scope, one("id"))
                return result(*memory_views.handle(path, one, db, HistoryScope(reader, node, qualified=True), now,
                                                   agent=identity(node, raw)))
            node = scope.node
            if endpoint == "memory/versions" and (record := one("record")):
                node, raw_path = parse_identity(record, scope, max_length=4096)
                if raw_path != one("path"):
                    raise ScopeError("The record does not match the requested path")
            return result(*memory_views.handle(path, one, db, HistoryScope(reader, node, qualified=True), now))
        if endpoint == "agent/offline":
            from .offline_details import offline_details

            node, raw = resolve_identity(reader, scope, one("id"))
            return result(*offline_details(_REPORTED, identity(node, raw), one("part"), history=HistoryScope(reader, node, qualified=True),
                                           now=now, reported=True))
        if endpoint in {"agent", "agent/flow", "agent/transcript", "/api/session-evidence"}:
            is_agent = endpoint.startswith("agent")
            node, raw = resolve_identity(reader, scope, one("id" if is_agent else "session_id"))
            history = HistoryScope(reader, node, qualified=True)
            aid = identity(node, raw)
            detail = endpoint == "agent" and not one("list")
            part = one("part") or None
            # The status in the drawer is the one the agent's board row shows: its node's runtime report, if
            # it reports the session running, over the history.
            status_part = detail and (part is None or "agent" in session_details.DETAIL_PARTS.get(part, ()))
            filters = reports = None
            if detail:
                # The agent's session, its node's report and the board's window are read side by side.
                resolved, filters, reports = session_details.opened_together(
                    history, aid, now, part, (lambda: node_views.runtime_report(reader, node, now)) if status_part else None)
            elif is_agent:
                resolved = projection_utils._resolve_agent(history, aid)
            if is_agent and not history.split(resolved[0])[1]:
                return result(404, {"error": "No such agent"})
            reported = _REPORTED
            if endpoint == "agent" and one("list"):
                try:
                    limit = session_details.list_limit(one("limit"))
                except ValueError as exc:
                    raise ScopeError(str(exc)) from None
                return result(*session_details.detail_page(_REPORTED, aid, one("list"), one("after"), history=history,
                                                           resolved=resolved, now=now, limit=limit))
            if endpoint == "agent":
                session = history.split(resolved[0])[1]
                snapshot = node_views.snapshot_of(reports, session, now, resolved[0]) if status_part else None
                return result(*session_details.agent_detail(reported, aid, snapshot, now=now, history=history,
                                                            resolved=resolved, turns_before=number("before"),
                                                            part=part, filters=filters))
            if endpoint == "agent/flow":
                failed = one("failed")
                if failed not in {"", "0", "1"}:
                    raise ScopeError("failed must be 0 or 1")
                whole = one("whole")
                if whole not in {"", "0", "1"}:
                    raise ScopeError("whole must be 0 or 1")
                load = one("load")
                if load not in {"", "all"}:
                    raise ScopeError("load must be all")
                status, body = flow_projection.agent_flow(
                    reported, aid, lo, hi, now=now, limit=integer("limit", flow_projection.FLOW_DEFAULT_EVENTS, flow_projection.MAX_FLOW_EVENTS),
                    offset=position("offset"), failed=failed == "1", history=history, whole=whole == "1", at=number("at"),
                    load_all=load == "all",
                    **{k: one(k) for k in ("q", "category", "tool_name", "flow_agent", "skill_name", "skill_phase")},
                )
                return result(status, {**body, "node_id": label(node)})
            if endpoint == "agent/transcript":
                return result(*flow_projection.agent_transcript(
                    reported, aid, now=now, turn=number("turn"), brief=one("full") not in {"1", "true", "yes"}, history=history,
                ))
            return result(200, session_evidence(reported, params, history=history))
        return result(404, {"error": "No such route"})
    except EvidenceInputError as exc:
        raise ScopeError(str(exc)) from exc
    except StoreError as exc:
        raise ScopeError(str(exc), 503, "query_failed") from exc
    except (ScopeError, UnresolvedObservationsError, board_filters.BoardRequestError):
        raise
    except Exception as exc:
        logger.exception("Historical dashboard query failed")
        raise ScopeError("Could not read the selected node history", 503, "query_failed") from exc
