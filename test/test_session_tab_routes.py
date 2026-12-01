"""The routes behind the session tabs of the drawer (Integrations, Processes, Source steps, Artifacts)
say what the store holds, say where it came from, and never answer 0 for what is not known."""

from __future__ import annotations

from types import SimpleNamespace

from aictl.dashboard.session_routes import SessionRoutes
from aictl.stores import Store
from aictl.stores.base import ReadResult

SID = "sess-1"


class FakeReader:
    """A reader that answers each view from a dict of rows (a list, or a function of the params) and records the asks."""

    def __init__(self, **views):
        self.views = views
        self.asked: list[tuple[str, dict]] = []

    def capabilities(self):
        return {}

    def health(self):
        return {}

    def read(self, view, params):
        self.asked.append((view, dict(params)))
        rows = self.views.get(view, [])
        answer = rows(params) if callable(rows) else rows
        return answer if isinstance(answer, ReadResult) else ReadResult(answer)


class Handler(SessionRoutes):
    def __init__(self, reader, **query):
        self.server = SimpleNamespace(store=SimpleNamespace(history_store=Store(reader=reader)))
        self.query = {"session_id": SID, **query}
        self.messages: list[tuple[int, dict]] = []

    def _qs_get(self, key, default=None):
        return self.query.get(key, default)

    def _qs_float(self, key, default):
        return float(self.query[key]) if key in self.query else default

    def _qs_float_opt(self, key):
        return float(self.query[key]) if key in self.query else None

    def _json_response(self, payload, status=200):
        self.messages.append((status, payload))

    def send_error(self, status, message=""):
        self.messages.append((status, {"error": message}))


def _call(n, duration):
    return {"node_id": "", "ts": 100.0 + n, "session_id": SID, "model": "m1", "input_tokens": 5, "output_tokens": 2,
            "duration_ms": duration, "is_error": 0, "error_type": None, "http_status": None, "finish_reason": "stop"}


def _stored_requests(*durations):
    """The views of a session's stored requests: its calls (requests.calls) and their totals (requests.records)."""
    timed = [d for d in durations if d]
    return {"requests.calls": [_call(n, d) for n, d in enumerate(durations)],
            "requests.records": [{"row_type": "model", "model": "m1", "calls": len(durations), "errors": 0},
                                 {"row_type": "latency", "times": timed, "timed": len(timed)}]}


def test_a_session_without_otel_events_still_shows_the_requests_the_store_holds_and_names_that_source():
    reader = FakeReader(**_stored_requests(100.0, 300.0))
    handler = Handler(reader, since="0", limit="200")
    handler._serve_api_calls()
    (status, body), = handler.messages
    assert status == 200
    assert body["summary"]["total_calls"] == 2 and body["summary"]["by_model"] == {"m1": 2}
    assert (body["summary"]["avg_latency_ms"], body["summary"]["source"]) == (200.0, "stored requests")
    assert len(body["calls"]) == 2 and body["calls"][0]["status"] == "ok"


def test_requests_without_a_recorded_duration_have_no_latency_not_zero():
    handler = Handler(FakeReader(**_stored_requests(None, None, None)), since="0")
    handler._serve_api_calls()
    summary = handler.messages[0][1]["summary"]
    assert summary["total_calls"] == 3
    assert summary["avg_latency_ms"] is None and summary["p95_latency_ms"] is None


def test_a_session_with_no_events_and_no_requests_has_no_latency_not_zero():
    # The view always answers with its latency row, an empty one when the session has no requests.
    handler = Handler(FakeReader(**{"requests.records": [{"row_type": "latency", "times": [], "timed": 0}]}), since="0")
    handler._serve_api_calls()
    summary = handler.messages[0][1]["summary"]
    assert summary["total_calls"] == 0 and summary["source"] is None
    assert summary["avg_latency_ms"] is None and summary["p95_latency_ms"] is None


def test_the_stored_calls_of_a_long_session_are_read_page_after_page_to_the_end():
    """Integrations listed "200 newest of 34,537 calls" and could not show the rest: the first answer now gives the
    continuation after its last call, and a read with ``after`` gives the next page, never the OTel events again."""
    calls = [_call(-n, 10.0) for n in range(5)]

    def page(params):
        after = params.get("after_row")
        start = int(after.split(",")[0].strip("[")) + 1 if after else 0
        rows = calls[start:start + params["limit"]]
        return ReadResult(rows, truncated=start + len(rows) < len(calls),
                          cursors=tuple(f'[{start + i},"n",1,"k","p"]' for i in range(len(rows))))

    reader = FakeReader(**{"requests.calls": page, "requests.records": _stored_requests()["requests.records"]})
    first = Handler(reader, since="0", limit="2")
    first._serve_api_calls()
    (status, body), = first.messages
    assert status == 200 and len(body["calls"]) == 2 and body["next"] == '[1,"n",1,"k","p"]'
    seen, cursor = [c["ts"] for c in body["calls"]], body["next"]
    while cursor:
        reader.asked.clear()
        handler = Handler(reader, since="0", limit="2", after=cursor)
        handler._serve_api_calls()
        (status, body), = handler.messages
        assert status == 200 and "summary" not in body
        assert [view for view, _ in reader.asked] == ["requests.calls"]
        seen += [c["ts"] for c in body["calls"]]
        cursor = body["next"]
    assert seen == [c["ts"] for c in calls]

    wrong = Handler(reader, since="0", after="not a continuation")
    wrong._serve_api_calls()
    assert wrong.messages[0][0] == 400


def _tool_row(tool_name, calls, failures=0, total_duration=None, last_ts=50.0):
    return {"tool_name": tool_name, "calls": calls, "failures": failures, "total_duration": total_duration, "last_ts": last_ts}


def test_the_mcp_servers_a_session_used_come_from_its_stored_tool_calls_when_no_event_names_one():
    reader = FakeReader(**{"tools.totals": [
        _tool_row("mcp__computer-use__screenshot", 3, 1, 450.0), _tool_row("mcp__computer-use__click", 2, 0, 50.0),
        _tool_row("github/search", 1), _tool_row("Read", 9)]})
    handler = Handler(reader)
    handler._serve_session_mcp_usage()
    (status, body), = handler.messages
    assert status == 200
    servers = {row["server_name"]: row for row in body["servers"]}
    assert set(servers) == {"computer-use", "github"}
    assert (servers["computer-use"]["call_count"], servers["computer-use"]["err_count"],
            servers["computer-use"]["total_duration_ms"]) == (5, 1, 500.0)
    assert body["total_calls"] == 6


def test_a_session_says_how_many_source_steps_it_has_and_of_which_kinds():
    from aictl.dashboard.projections.history import HistoryScope
    from aictl.dashboard.session_evidence import session_evidence

    reader = FakeReader(**{"sequence.evidence_counts": [{"step_kind": "message", "steps": 12, "calls": None},
                                                        {"step_kind": "tool_call", "steps": 4, "calls": 2}]})
    body = session_evidence(None, {"session_id": [SID], "counts": ["1"]}, history=HistoryScope(reader, None))
    assert body["total"] == 16 and body["kinds"] == [{"kind": "message", "steps": 12},
                                                    {"kind": "tool_call", "steps": 4, "calls": 2}]
    assert body["rows"] == []
    assert reader.asked[0][1]["requested_session"] == SID


def test_a_session_without_imported_steps_has_a_total_of_zero():
    from aictl.dashboard.projections.history import HistoryScope
    from aictl.dashboard.session_evidence import session_evidence

    body = session_evidence(None, {"session_id": [SID], "counts": ["1"]}, history=HistoryScope(FakeReader(), None))
    assert body["total"] == 0 and body["kinds"] == []


def test_the_step_count_view_counts_each_current_step_once_by_kind(kusto_tape):
    """The real view, on seeded rows: a step written twice counts once, and another session's steps do not count."""
    from kusto_replay import Facts

    facts = Facts()
    for n, kind, session in ((1, "round", SID), (2, "round", SID), (3, "agent_prompt", SID), (4, "round", "other")):
        facts.insert("session_steps", step_key=f"k{n}", ts=float(n), session_id=session, kind=kind, tool="copilot-cli", source="x")
    facts.insert("session_steps", step_key="k1", ts=1.0, session_id=SID, kind="round", tool="copilot-cli", source="y")
    # A Copilot tool call is two steps, the model's request of it and the tool's start: Source steps said "tool call
    # 10,722" of 5,361 calls. Calls counts each call once.
    for n, (call, source) in enumerate((("c1", "assistant.message"), ("c1", "tool.execution_start"),
                                         ("c2", "assistant.message"), ("c2", "tool.execution_start"), ("c3", "assistant.message"))):
        facts.insert("session_steps", step_key=f"t{n}", ts=10.0 + n, session_id=SID, kind="tool_call", tool="copilot-cli",
                     source=source, tool_call_id=call)
    reader = kusto_tape.reader(facts)
    result = reader.read("sequence.evidence_counts", {"requested_session": SID, "limit": 200})
    assert [(row["step_kind"], row["steps"], row["calls"]) for row in result.rows] == [
        ("tool_call", 5, 3), ("round", 2, None), ("agent_prompt", 1, None)]
