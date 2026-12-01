"""A session investigation: what its analyzers make of a view's rows, what a re-run recomputes, and its two routes."""

from __future__ import annotations

from typing import Any

import pytest

from aictl.investigations import engine, routes, storage

SID = "session-1"


class Store:
    """The views an investigation reads, answered from rows, and the writer its sections go to."""

    node_id = "node-1"

    def __init__(self) -> None:
        # Stored versions, more than the current rows: each file read again stores its rows again.
        self.versions = {"requests": 9, "tool_invocations": 13, "session_prompts": 2, "file_write_events": 2,
                         "session_commits": 1, "agents": 1, "context_events": 0, "session_turns": 2, "sessions": 1}
        self.written: dict[str, dict[tuple, dict]] = {"investigations": {}, "investigation_sections": {},
                                                      "investigation_items": {}}
        self.reads: list[str] = []
        self.writer = self

    # The writer.
    def upsert(self, table: str, rows: list[dict]) -> None:
        for row in rows:
            key = (row["investigation_id"], row.get("section", ""), row.get("ordinal", -1))
            self.written[table][key] = dict(row)

    # The history scope.
    def read(self, view: str, *, sid: str = "", limit: int = 20_000, page: bool = False, **params: Any) -> list[dict]:
        self.reads.append(view)
        if view == "investigate.inputs":
            rows = [{"table_name": name, "versions": count, "max_v": f"v{count}"} for name, count in self.versions.items()]
            return [*rows, {"table_name": "", "tool": "claude-code", "session_project": "/repo", "newest_ts": 500.0,
                            "main_prompts": 2, "ended_ts": None}]
        if view == "investigate.summary":
            return [{"row_type": "session", "d": {"tool": "claude-code", "model": "m1"}}]
        if view == "investigate.turns":
            return [{"row_type": "turn", "d": turn} for turn in (
                {"turn": 0, "first_ts": 90.0, "last_ts": 95.0, "requests": 1, "calls": 0},
                {"turn": 1, "ts": 100.0, "first_ts": 100.0, "last_ts": 160.0, "requests": 2, "calls": 4, "failures": 1,
                 "cost_usd": 0.5, "commits": 0, "writes": 1},
                {"turn": 2, "ts": 200.0, "first_ts": 200.0, "last_ts": 500.0, "requests": 1, "calls": 2, "failures": 0,
                 "cost_usd": 2.0, "commits": 1, "writes": 1})]
        if view == "investigate.commands":
            return [
                {"row_type": "key", "d": {"tool_name": "Bash", "detail_kind": "program", "detail": "git › commit",
                                          "program": "git", "sub": "commit", "calls": 3, "failed": 1}},
                {"row_type": "key", "d": {"tool_name": "Read", "detail_kind": "", "detail": "", "calls": 3, "failed": 0}},
                {"row_type": "target", "d": {"tool_name": "Bash", "detail_kind": "program", "detail": "git › commit",
                                             "target": "git commit -m x", "calls": 2}},
                {"row_type": "member", "d": {"member": "git commit", "lines": 3, "main_lines": 3, "failed": 1}}]
        if view == "investigate.files":
            return [{"row_type": "file", "d": {"path": "/repo/a.py", "reads": 2, "writes": 2, "repeat_reads": 1,
                                               "lines_added": 10, "lines_removed": 3, "first_write_ts": 120.0}},
                    {"row_type": "file", "d": {"path": "/repo/b.py", "reads": 1, "writes": 0, "first_read_ts": 110.0}},
                    {"row_type": "hour", "d": {"ts": 0.0, "writes": 2, "reads": 3}}]
        if view == "investigate.subagents":
            return [{"row_type": "agent", "d": agent} for agent in (
                {"agent_id": "a2", "label": "plan", "cost_usd": 1.0, "requests": 6, "started_ts": 126.0, "first_ts": 126.0,
                 "last_ts": 200.0, "ended_ts": 190.0, "returned_bytes": 50, "spawn_ts": 120.0, "spawn_ms": 70000},
                {"agent_id": "a1", "label": "explore", "completed": True, "cost_usd": 0.4, "requests": 2, "calls": 3,
                 "writes": 1, "started_ts": 130.0, "spawn_ts": 125.0, "first_ts": 130.0, "last_ts": 230.0,
                 "input_tokens": 100, "output_tokens": 20, "cache_read_tokens": 300, "cache_creation_tokens": 5,
                 "last_write_ts": 210.0, "model": "recorded"},
                {"agent_id": "a3", "label": "check", "cost_usd": 0.1, "requests": 1, "first_ts": 300.0, "last_ts": 310.0,
                 "spawn_ts": 299.0, "spawn_ms": 20, "returned_bytes": 270})]
        if view == "investigate.steps":
            def call(ts, tool, detail, category, *, agent="", failed=False, exit_code=None, confirm=""):
                kind = "program" if tool == "Bash" else ("agent" if tool == "Task" else "")
                return {"row_type": "call", "d": {"ts": ts, "agent_id": agent, "tool_name": tool, "detail_kind": kind,
                                                  "detail": detail, "category": category, "failed": failed,
                                                  "exit_code": exit_code, "confirm": confirm}}
            return [
                # Stored out of time order: the analyzers order them.
                {"row_type": "prompt", "d": {"ts": 200.0, "prompt_id": "pr2", "key": "p2"}},
                {"row_type": "prompt", "d": {"ts": 100.0, "prompt_id": "pr1", "key": "p1"}},
                call(140.0, "Bash", "pytest", "tests", exit_code=0),
                call(105.0, "Bash", "pytest", "tests", failed=True, exit_code=1),
                call(110.0, "Read", "", "reads"), call(112.0, "Read", "", "reads"),
                call(115.0, "Bash", "pytest", "tests", failed=True, exit_code=1),
                call(120.0, "Bash", "git › push", "shell", confirm="blocked"),
                call(125.0, "Task", "Explore", "spawns"), call(126.0, "Task", "Plan", "spawns"),
                call(130.0, "Read", "", "reads", agent="a1"),
                call(150.0, "Edit", "", "edits"),
                call(210.0, "Bash", "git › commit", "shell", exit_code=0),
                call(220.0, "StructuredOutput", "", "other", agent="a1"),
                {"row_type": "write", "d": {"ts": 210.0, "agent_id": "a1", "path": "/repo/a.py", "tool_name": "Write",
                                            "lines_added": 5, "lines_removed": 2}},
                {"row_type": "write", "d": {"ts": 120.0, "agent_id": "", "path": "/repo/a.py", "tool_name": "Edit",
                                            "lines_added": 5, "lines_removed": 1}},
                {"row_type": "model", "d": {"agent_id": "", "model": "m1", "requests": 4, "cost_usd": 2.5}},
                {"row_type": "model", "d": {"agent_id": "a1", "model": "m-small", "requests": 1, "cost_usd": 0.2}},
                {"row_type": "model", "d": {"agent_id": "a1", "model": "m-big", "requests": 3, "cost_usd": 0.2}},
                {"row_type": "model", "d": {"agent_id": "a2", "model": "m-big", "requests": 6, "cost_usd": 1.0}},
                {"row_type": "model", "d": {"agent_id": "a3", "model": "", "requests": 1, "cost_usd": 0.1}}]
        if view == "sessions.commits":
            return [{"sha": "abc123", "ts": 450.0, "subject": "a subject"}]
        if view == "memory.changes":
            return [{"ts": 140.0, "path": "/repo/CLAUDE.md", "mechanism": "edit", "operation": "edit", "agent_id": "",
                     "turn_index": 1, "lines_added": 2, "lines_removed": 1}]
        if view == "investigations.list":
            headers = sorted(self.written["investigations"].values(), key=lambda h: -h["updated_at"])
            wanted = params.get("requested_investigation")
            return [h for h in headers if (not sid or h["session_id"] == sid)
                    and (not wanted or h["investigation_id"] == wanted)][:limit]
        if view == "investigations.sections":
            return sorted((s for s in self.written["investigation_sections"].values()
                           if s["investigation_id"] == params["requested_investigation"]), key=lambda s: s["section"])
        if view == "investigations.items":
            return sorted((i for i in self.written["investigation_items"].values()
                           if i["investigation_id"] == params["requested_investigation"]
                           and i["section"] == params["requested_section"]), key=lambda i: i["ordinal"])
        raise AssertionError(f"unexpected view {view}")


def _sections(result: dict) -> dict[str, dict]:
    return {section["section"]: section for section in result["sections"]}


def test_an_investigation_stores_a_section_per_analyzer_with_its_rows_named():
    store = Store()
    result = engine.run(store, store, SID, keep_text=True)
    sections = _sections(result)
    assert sorted(sections) == ["commands", "commits", "files", "memory", "subagents", "summary", "turns"]
    assert {s["outcome"] for s in sections.values()} == {"computed"}
    assert (result["status"], result["sections_computed"], result["sections_reused"], result["run"]) == ("done", 7, 0, 1)
    # The covered requests and calls are the session's current rows (the turns' totals), never the stored versions:
    # the long session read 69,105 requests and 145,676 calls for its 34,537 and 36,419.
    assert (result["covered_requests"], result["covered_tool_calls"], result["covered_turns"]) == (4, 6, 2)
    # The focus picks name a turn and the value that picked it; turn 0 (before the first prompt) is never one.
    focus = sections["turns"]["data"]["focus"]
    assert focus["costliest"] == {"turn": 2, "value": 2.0, "ts": 200.0}
    assert focus["most_failures"] == {"turn": 1, "value": 1, "ts": 100.0}
    assert focus["most_commits"]["turn"] == 2 and focus["longest"] == {"turn": 2, "value": 300.0, "ts": 200.0}
    assert sections["turns"]["data"]["turns"] == 2 and sections["turns"]["items"] == 3
    # Commands are grouped by the shared call key, tool › program › subcommand, with their most used targets.
    commands = storage.read_items(store, result["investigation_id"], "commands", sections["commands"]["items"])
    assert [item["name"] for item in commands] == ["Bash › git › commit", "Read"]
    assert commands[0]["detail"]["top_targets"][0]["target"] == "git commit -m x"
    assert sections["commands"]["data"]["chain_members"][0]["member"] == "git commit"
    # Files, subagents, commits and memory updates are one named row each.
    files = storage.read_items(store, result["investigation_id"], "files", sections["files"]["items"])
    assert [item["name"] for item in files] == ["/repo/a.py", "/repo/b.py"]
    assert sections["files"]["data"]["written"] == 1 and sections["files"]["data"]["repeat_reads"] == 1
    assert sections["subagents"]["data"]["subagents"] == 3 and sections["commits"]["data"]["commits"] == 1
    memory = storage.read_items(store, result["investigation_id"], "memory", sections["memory"]["items"])
    assert (memory[0]["name"], memory[0]["detail"]["lines_added"], memory[0]["detail"]["turn_index"]) == ("/repo/CLAUDE.md", 2, 1)


def _details(store: Store, result: dict, section: str) -> dict[str, dict]:
    count = _sections(result)[section]["items"]
    return {item["name"]: item["detail"] for item in storage.read_items(store, result["investigation_id"], section, count)}


def test_a_turn_names_its_prompt_its_failed_keys_and_its_step_flow():
    store = Store()
    turns = _details(store, engine.run(store, store, SID, keep_text=True), "turns")
    assert [turns[n]["prompt_id"] for n in ("0", "1", "2")] == [None, "pr1", "pr2"]
    assert [turns[n]["compactions"] for n in ("0", "1", "2")] == [0, 0, 0]
    # pytest failed twice and passed at 140, 25 s after its last failure at 115, with four calls of any key and agent
    # between; git push was refused by a rule and never ran again.
    assert turns["1"]["failures_by_key"] == [
        {"key": "Bash › pytest", "tool_name": "Bash", "detail_kind": "program", "detail": "pytest", "failed": 2,
         "exit_codes": {"1": 2}, "recovered": True, "next_success_s": 25.0, "calls_until_success": 4},
        {"key": "Bash › git › push", "tool_name": "Bash", "detail_kind": "program", "detail": "git › push", "failed": 1,
         "exit_codes": {"blocked": 1}, "recovered": False, "next_success_s": None, "calls_until_success": None}]
    assert turns["2"]["failures_by_key"] == [] and turns["0"]["failures_by_key"] == []
    # The main agent's calls in time order, runs merged; the subagent's read is not a step of the turn.
    assert turns["1"]["steps"] == [
        {"kind": "test", "label": "pytest", "count": 1}, {"kind": "read", "label": "Read", "count": 2},
        {"kind": "test", "label": "pytest", "count": 1}, {"kind": "shell", "label": "git › push", "count": 1},
        {"kind": "subagents", "label": "2 subagents", "count": 2}, {"kind": "test", "label": "pytest", "count": 1},
        {"kind": "edit", "label": "Edit", "count": 1}]
    assert turns["2"]["steps"] == [{"kind": "commit", "label": "git › commit", "count": 1}]
    # Activity in 48 equal parts of the turn: turn 1 runs 100-160 (1.25 s a part), turn 2 200-500 (6.25 s a part).
    one, two = turns["1"]["activity"], turns["2"]["activity"]
    assert (one["start"], one["step_s"], len(one["calls"])) == (100.0, 1.25, engine.ACTIVITY_BUCKETS)
    assert (sum(one["calls"]), sum(one["main"]), sum(one["failed"])) == (10, 9, 3)
    assert [i for i, n in enumerate(one["failed"]) if n] == [4, 12, 16]
    assert (two["commits"][1], two["writes"][1], sum(two["calls"]), sum(two["main"])) == (1, 1, 2, 1)


def test_a_long_step_flow_keeps_its_first_steps_and_one_for_the_rest():
    calls = [{"tool_name": "Read" if i % 2 else "Edit", "category": "reads" if i % 2 else "edits"} for i in range(12)]
    steps = engine._steps(calls)
    assert len(steps) == engine.STEPS_MAX and steps[:2] == [{"kind": "edit", "label": "Edit", "count": 1},
                                                            {"kind": "read", "label": "Read", "count": 1}]
    assert steps[-1] == {"kind": "other", "label": "3 more steps", "count": 3}
    # Past the bound, runs of one kind merge first, named by the label of most of their calls.
    shell = [{"tool_name": "Bash", "detail": program, "category": "shell"} for program in "grep sed grep grep cat".split()]
    calls = [*shell, *calls]
    steps = engine._steps(calls)
    assert steps[0] == {"kind": "shell", "label": "grep", "count": 5}
    assert steps[-1] == {"kind": "other", "label": "4 more steps", "count": 4}
    # Within the bound, every run of one kind and label is a step of its own.
    assert len(engine._steps(shell)) == 4


def test_a_subagent_names_its_turn_model_commit_and_steps_and_the_section_its_spread():
    store = Store()
    result = engine.run(store, store, SID, keep_text=True)
    agents = _details(store, result, "subagents")
    a1, a2, a3 = agents["explore"], agents["plan"], agents["check"]
    assert (a1["parent_turn"], a2["parent_turn"], a3["parent_turn"]) == (1, 1, 2)
    # The model of most of its requests; the recorded one when no request names a model.
    assert (a1["model"], a2["model"], a3.get("model")) == ("m-big", "m-big", None)
    # The run as the tool recorded it (a2: 126 to 190), not its activity's span (to 200) that may hold an idle gap.
    assert (a1["duration_s"], a2["duration_s"], a3["duration_s"]) == (100.0, 64.0, 10.0)
    assert (a1["tokens"], a2["tokens"]) == (425, 0)
    # A StructuredOutput call (a1) or a result returned by the call that ran to the subagent's end (a2) is a structured
    # result; a background launch's acknowledgement (a3's call answered at once) is not.
    assert (a1["structured_result"], a2["structured_result"], a3["structured_result"]) == (True, True, False)
    # The commit at 450 is at or after a1's last write (210) and within an hour of its last call (230).
    assert (a1["in_commit"], a2["in_commit"], a3["in_commit"]) == ("abc123", None, None)
    assert a1["steps"] == [{"kind": "read", "label": "Read", "count": 1},
                           {"kind": "other", "label": "StructuredOutput", "count": 1}]
    data = _sections(result)["subagents"]["data"]
    assert {k: data[k] for k in ("cost_median", "cost_p90", "cost_max", "requests_median", "requests_p90", "requests_max",
                                 "duration_median_s", "duration_p90_s", "duration_max_s", "structured_results",
                                 "max_concurrent")} == {
        "cost_median": 0.4, "cost_p90": 1.0, "cost_max": 1.0, "requests_median": 2.0, "requests_p90": 6.0,
        "requests_max": 6.0, "duration_median_s": 64.0, "duration_p90_s": 100.0, "duration_max_s": 100.0,
        "structured_results": 2, "max_concurrent": 2}
    # Subagents cost 1.5 of the session's 4.0.
    assert data["cost_share"] == pytest.approx(0.375)


class TimedStore(Store):
    """Copilot's rows: each call carries the run time the tool recorded (durationMs, stored as duration_ms), and a
    subagent the run time its subagent.completed event recorded (recorded_ms)."""

    def read(self, view: str, **kwargs: Any) -> list[dict]:
        rows = super().read(view, **kwargs)
        if view == "investigate.steps":
            for row in rows:
                d = row["d"]
                if row["row_type"] == "call" and (d["ts"], d["tool_name"]) == (210.0, "Bash"):
                    d["duration_ms"] = 400_000  # the commit runs 210 to 610, past the turn's last stored event (500)
                if row["row_type"] == "call" and d.get("agent_id") == "a1" and d["ts"] == 220.0:
                    d["duration_ms"] = 30_000  # a1's last call ends at 250, past its last stored event (230)
        if view == "investigate.subagents":
            for row in rows:
                if row["d"]["agent_id"] == "a2":
                    row["d"]["recorded_ms"] = 50_000  # the tool recorded 50 s; its start and end stamps say 64 s
        return rows


def test_a_copilot_turn_and_subagent_last_as_long_as_their_recorded_run_times():
    store = TimedStore()
    result = engine.run(store, store, SID, keep_text=True)
    turns = _details(store, result, "turns")
    # Turn 2 ends when its last call ended (210 + 400 s), not when that call started or the last request was sent.
    assert (turns["2"]["last_ts"], turns["2"]["duration_s"]) == (610.0, 410.0)
    assert turns["2"]["activity"]["step_s"] == pytest.approx(410.0 / engine.ACTIVITY_BUCKETS)
    # A call with no recorded run time ends when it started: turn 1 keeps its stored span.
    assert turns["1"]["duration_s"] == 60.0
    agents = _details(store, result, "subagents")
    # a2: the recorded 50 s from its start, not its start and end stamps (64 s); a1: no recorded end, so its span runs
    # to its last call's recorded end (130 to 250).
    assert (agents["plan"]["duration_s"], agents["plan"]["run_end_ts"]) == (50.0, 176.0)
    assert agents["explore"]["duration_s"] == 120.0


def test_a_file_lists_its_edits_in_time_order_with_their_turns():
    store = Store()
    files = _details(store, engine.run(store, store, SID, keep_text=True), "files")
    assert files["/repo/a.py"]["edits"] == [
        {"ts": 120.0, "tool_name": "Edit", "lines_added": 5, "lines_removed": 1, "agent_id": "", "turn": 1},
        {"ts": 210.0, "tool_name": "Write", "lines_added": 5, "lines_removed": 2, "agent_id": "a1", "turn": 2}]
    assert files["/repo/b.py"]["edits"] == [] and files["/repo/b.py"]["reads_after_compaction"] == 0


def test_a_rerun_recomputes_only_the_sections_whose_rows_changed():
    store = Store()
    first = engine.run(store, store, SID, keep_text=True)
    store.reads.clear()
    again = engine.run(store, store, SID, keep_text=True)
    assert again["investigation_id"] == first["investigation_id"] and again["run"] == 2
    assert (again["sections_reused"], again["sections_computed"]) == (7, 0)
    assert not [view for view in store.reads if view.startswith(("investigate.", "sessions.", "memory.")) and view != "investigate.inputs"]
    # A new commit row: only the sections that read session_commits are computed again.
    store.versions["session_commits"] = 2
    third = _sections(engine.run(store, store, SID, keep_text=True))
    assert {name for name, s in third.items() if s["outcome"] == "computed"} == {"commits", "summary", "turns", "subagents"}
    # Text kept or not is part of what a section read.
    fourth = engine.run(store, store, SID, keep_text=False)
    assert fourth["sections_computed"] == 7
    commits = storage.read_items(store, fourth["investigation_id"], "commits", 1)
    assert commits[0]["detail"]["subject"] == ""


def test_a_failed_analyzer_keeps_the_other_sections(monkeypatch):
    store = Store()

    def broken(history, sid, keep_text):
        raise ValueError("no rows")

    analyzers = tuple(engine.Analyzer(a.name, a.version, a.tables, broken) if a.name == "files" else a for a in engine.ANALYZERS)
    monkeypatch.setattr(engine, "ANALYZERS", analyzers)
    result = engine.run(store, store, SID, keep_text=True)
    assert (result["status"], result["sections_failed"], result["sections_computed"]) == ("failed", 1, 6)
    # Without the turns, the counts of requests and calls are not known: no figure, rather than a count of versions.
    analyzers = tuple(engine.Analyzer(a.name, a.version, a.tables, broken) if a.name == "turns" else a for a in engine.ANALYZERS)
    monkeypatch.setattr(engine, "ANALYZERS", analyzers)
    blind = engine.run(Store(), Store(), SID, keep_text=True)
    assert (blind["covered_requests"], blind["covered_tool_calls"]) == (None, None)
    assert _sections(result)["files"]["error"] == "ValueError: no rows"


def test_a_session_with_no_stored_rows_is_not_investigated():
    store = Store()
    store.versions = dict.fromkeys(store.versions, 0)
    with pytest.raises(LookupError):
        engine.run(store, store, SID, keep_text=True)
    assert not store.written["investigations"]


def test_a_section_over_the_size_bound_fails_loudly():
    with pytest.raises(storage.SectionTooLarge):
        storage.section_row({"investigation_id": "i", "session_id": SID}, {"section": "s", "data": {"x": "y" * 300_000}})


def test_the_routes_start_an_investigation_and_read_it(monkeypatch):
    store = Store()
    monkeypatch.setattr(routes, "store_for", lambda db: store)
    monkeypatch.setattr(routes, "capture_mode", lambda db: "full")
    monkeypatch.setattr(routes, "_RUNS", {})
    assert routes.start(store, store, {})[0] == 400
    assert routes.start(store, store, {"session_id": SID, "mode": "agentic"})[0] == 400
    status, payload = routes.start(store, store, {"session_id": SID}, wait=True)
    assert (status, payload) == (202, {"session_id": SID, "status": "running"})
    params = {"session_id": SID}
    status, body = routes.read(store, lambda key: params.get(key, ""))
    assert status == 200 and body["source"] == "process" and body["investigation"]["status"] == "done"
    # From the store, with one section's rows.
    params = {"id": body["investigation"]["investigation_id"], "section": "turns"}
    status, stored = routes.read(store, lambda key: params.get(key, ""))
    assert status == 200 and stored["source"] == "store" and len(stored["investigation"]["sections"]) == 7
    assert [item["name"] for item in stored["items"]] == ["0", "1", "2"]
    # A second start while one runs is refused.
    routes._RUNS[SID] = {"session_id": SID, "status": "running"}
    assert routes.start(store, store, {"session_id": SID})[0] == 409
    assert routes.read(store, lambda key: "")[0] == 400


def test_a_session_not_investigated_reads_as_no_report(monkeypatch):
    # The dashboard offers to investigate it: an answer, not a failure. An investigation asked for by id is a 404.
    monkeypatch.setattr(routes, "_RUNS", {})
    store = Store()
    assert routes.read(store, {"session_id": SID}.get) == (200, {"investigation": None, "source": "store"})
    assert routes.read(store, {"id": "nope"}.get)[0] == 404


def test_the_read_route_answers_in_the_all_nodes_scope(monkeypatch):
    """The drawer reads the report of a session by its node-qualified id: the views are read on that node."""
    import json

    from aictl.dashboard.history_scope import Scope
    from aictl.dashboard.scoped_history import route
    from aictl.stores.base import ReadResult

    monkeypatch.setattr(routes, "_RUNS", {})
    header = {"investigation_id": "i1", "session_id": SID, "node_id": "host-a", "status": "done", "run": 1}
    section = {"section": "turns", "items": 1, "data": {"turns": 1}}
    item = {"node_id": "host-a", "ordinal": 0, "kind": "turn", "name": "1", "agent_id": "", "detail": {"turn": 1}}

    class Reader:
        def __init__(self):
            self.calls = []

        def read(self, view, params):
            self.calls.append((view, dict(params)))
            rows = {"investigations.list": [header], "investigations.sections": [section], "investigations.items": [item]}
            return ReadResult([dict(row) for row in rows.get(view, [])])

    reader = Reader()
    status, body = route(None, Scope("fleet", None), "/api/board/investigation", "",
                         {"session_id": [f'["host-a","{SID}"]'], "section": ["turns"]}, 100.0, reader=reader)
    data = json.loads(body)
    assert status == 200, data
    assert data["investigation"]["sections"] == [section] and data["items"][0]["name"] == "1"
    view, params = reader.calls[0]
    assert view == "investigations.list" and params["requested_session"] == SID and params["requested_node"] == "host-a"


def test_every_route_the_scoped_dispatcher_answers_passes_the_servers_scope_gate():
    """The server lets a node or fleet read through only for the routes it lists (_SCOPED_BOARD_ROUTES); the scoped
    dispatcher (scoped_history.route) answers its own set. A route answered by the second and missing from the first
    is refused in All nodes scope while its dispatcher test passes: the investigation read was."""
    from aictl.dashboard.history_scope import Scope, ScopeError
    from aictl.dashboard.scoped_history import route
    from aictl.dashboard.web_server import _SCOPED_BOARD_ROUTES, GET_ROUTES
    from aictl.stores.base import ReadResult

    class Empty:
        def read(self, view, params):
            return ReadResult([])

    answered = set()
    for path in GET_ROUTES:
        if not path.startswith("/api/board/") or "{" in path:
            continue
        try:
            status, _body = route(None, Scope("fleet", None), path, "", {}, 100.0, reader=Empty())
        except ScopeError as exc:
            # A route the dispatcher refuses as This node only (the excerpt) is not one it answers.
            status = 404 if exc.payload().get("reason") == "local_only" else exc.status
        except Exception:  # noqa: BLE001 - any other failure means the dispatcher took the route
            status = 500
        if status != 404:
            answered.add(path)
    assert "/api/board/investigation" in answered
    assert answered - _SCOPED_BOARD_ROUTES - {"/api/board/index"} == set()


def test_the_list_route_names_stored_and_running_investigations(monkeypatch):
    store = Store()
    monkeypatch.setattr(routes, "_RUNS", {"other": {"session_id": "other", "status": "running", "sections": []}})
    engine.run(store, store, SID, keep_text=True)
    status, body = routes.listed(store)
    assert status == 200 and [row["session_id"] for row in body["investigations"]] == ["other", SID]
    assert "sections" not in body["investigations"][0]
