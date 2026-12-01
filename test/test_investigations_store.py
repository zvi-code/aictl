"""A session investigation run on the Kusto store: the analyzers' views read seeded rows (replayed from recordings of
the real cluster), the sections are written to the investigation tables and read back through the route.

test_investigations_engine.py checks the engine's rules on a stand-in; this file checks that the views it reads give
those rules the right rows: current rows only (a row stored twice counts once), the shared call key, named files.
"""

from __future__ import annotations

from kusto_replay import NOW, FixtureWriter

from aictl.dashboard.projections.history import HistoryScope
from aictl.investigations import engine, routes, storage

SID = "inv-store-1"
V1, V2 = "2026-11-01T00:00:01Z", "2026-11-01T00:00:02Z"


def _seed(store) -> None:
    seed = store.insert
    start = NOW - 1000
    seed("sessions", session_id=SID, tool="claude-code", project_path="/repo", model="m1", started_at=start,
         ended_at=NOW - 10, last_activity_at=NOW - 10, title="seeded")
    for n, ts in enumerate((start + 10, start + 500), 1):
        seed("session_prompts", session_id=SID, tool="claude-code", project_path="/repo", ts=ts, dedup_key=f"p{n}",
             text=f"prompt {n}", prompt_id=f"pr{n}")
    # Three requests; r1 is stored twice (a file read again stores its rows again): one request, two versions.
    for key, ts, cost in (("r1", start + 20, 1.0), ("r2", start + 60, 2.0), ("r3", start + 520, 4.0)):
        seed("requests", session_id=SID, tool="claude-code", project_path="/repo", ts=ts, dedup_key=key, model="m1",
             input_tokens=10, output_tokens=5, cost_usd=cost, source="transcript", _v=V1)
    seed("requests", session_id=SID, tool="claude-code", project_path="/repo", ts=start + 20, dedup_key="r1", model="m1",
         input_tokens=10, output_tokens=5, cost_usd=1.0, source="transcript", _v=V2)
    # The last request of turn 1 failed and carries no tokens: it is no size of the context.
    seed("requests", session_id=SID, tool="claude-code", project_path="/repo", ts=start + 400, dedup_key="r4", model="m1",
         input_tokens=0, output_tokens=0, is_error=True, source="transcript", _v=V1)
    calls = (
        ("c1", start + 25, "Bash", "git", "commit", "git commit|npm test", 0),
        ("c2", start + 30, "Bash", "git", "commit", "git commit", 1),
        ("c3", start + 70, "Bash", "pytest", "", "pytest", 0),
        ("c4", start + 530, "Read", "", "", "", 0),
    )
    for key, ts, tool_name, program, sub, chain, failed in calls:
        seed("tool_invocations", session_id=SID, tool="claude-code", project_path="/repo", ts=ts, dedup_key=key,
             tool_name=tool_name, command_name=program, command_sub=sub, command_chain=chain, is_error=failed,
             target_kind="command" if program else "file", target="/repo/a.py" if not program else f"{program} {sub}".strip(),
             _v=V1)
    seed("file_write_events", session_id=SID, tool="claude-code", project_path="/repo", ts=start + 40, dedup_key="w1",
         path="/repo/a.py", tool_name="Edit", operation="edit", lines_added=3, lines_removed=1)
    seed("session_commits", session_id=SID, sha="abc1234", ts=start + 45, subject="one commit", basis="output")
    # The same commit recorded under a worktree's project too: it is still one commit.
    seed("session_commits", session_id=SID, sha="abc1234", ts=start + 45, subject="one commit", basis="output",
         project="/repo/.claude/worktrees/lane-a")


def test_an_investigation_on_the_store_counts_current_rows_and_names_commands_and_files(kusto_store, monkeypatch):
    # The written rows are inlined into the recorded queries: the id, the clock and the durations are fixed, so the
    # queries are the same at every run.
    import uuid

    monkeypatch.setattr(engine.uuid, "uuid4", lambda: uuid.UUID(int=7))
    monkeypatch.setattr(engine.time, "monotonic", lambda: 0.0)
    clock = iter(range(1, 10_000))
    now = lambda: float(NOW + next(clock))  # noqa: E731
    _seed(kusto_store)
    history = HistoryScope.local(kusto_store)
    writer = FixtureWriter(kusto_store.facts)
    result = engine.run(history, writer, SID, keep_text=True, now=now)
    sections = {section["section"]: section for section in result["sections"]}
    assert result["status"] == "done", {name: s.get("error") for name, s in sections.items() if s.get("error")}
    assert result["sections_computed"] == len(engine.ANALYZERS)
    # Four requests (the failed one too), not five stored versions; four calls; two prompts.
    assert (result["covered_requests"], result["covered_tool_calls"], result["covered_turns"]) == (4, 4, 2)
    turns = sections["turns"]["data"]
    assert turns["totals"]["cost_usd"] == 7.0
    assert turns["focus"]["costliest"]["turn"] == 2
    # Commands by the shared call key: tool › program › subcommand, with their calls and failures.
    commands = storage.read_items(history, result["investigation_id"], "commands", sections["commands"]["items"])
    named = {item["name"]: item["detail"] for item in commands}
    assert named["Bash › git › commit"]["calls"] == 2 and named["Bash › git › commit"]["failed"] == 1
    assert named["Bash › pytest"]["calls"] == 1
    # Each key carries what its calls act on, so a report groups any tool's keys (Copilot's view, create) by it.
    assert named["Bash › pytest"]["target_kind"] == "command" and named["Read"]["target_kind"] == "file"
    # Files are named, with what was written to them.
    files = storage.read_items(history, result["investigation_id"], "files", sections["files"]["items"])
    assert "/repo/a.py" in [item["name"] for item in files]
    assert sections["commits"]["data"]["commits"] == 1
    # investigate.steps places each call and write in its turn: the prompt, the failed keys, the step flow, the edits.
    by_turn = {item["name"]: item["detail"] for item in
               storage.read_items(history, result["investigation_id"], "turns", sections["turns"]["items"])}
    assert (by_turn["1"]["prompt_id"], by_turn["2"]["prompt_id"]) == ("pr1", "pr2")
    assert (by_turn["1"]["ctx_first"], by_turn["1"]["ctx_last"]) == (10, 10)
    assert [(f["key"], f["failed"], f["recovered"]) for f in by_turn["1"]["failures_by_key"]] == [
        ("Bash › git › commit", 1, False)]
    assert by_turn["1"]["steps"] == [{"kind": "commit", "label": "git › commit", "count": 2},
                                     {"kind": "shell", "label": "pytest", "count": 1}]
    edits = {item["name"]: item["detail"]["edits"] for item in files}["/repo/a.py"]
    assert [(e["tool_name"], e["lines_added"], e["lines_removed"], e["turn"]) for e in edits] == [("Edit", 3, 1, 1)]

    # The rows behind a figure: the failed calls of one call key, and the requests of a window (r1 once, not twice).
    start = NOW - 1000
    status, failed = routes.rows(history, {"session_id": SID, "kind": "calls", "tool": "Bash", "detail": "git › commit",
                                           "failed": "1"}.get)
    assert status == 200 and [row["ts"] for row in failed["rows"]] == [start + 30] and failed["next"] is None
    window = {"session_id": SID, "kind": "requests", "since": str(start), "until": str(start + 100), "limit": "1"}
    status, first = routes.rows(history, window.get)
    assert status == 200 and [row["cost_usd"] for row in first["rows"]] == [1.0] and first["next"]
    status, second = routes.rows(history, {**window, "after": first["next"]}.get)
    assert [row["cost_usd"] for row in second["rows"]] == [2.0] and second["next"] is None
    # One kind of call, whatever the tool names it: the shell calls, not the Read.
    status, shell = routes.rows(history, {"session_id": SID, "kind": "calls", "category": "shell"}.get)
    assert status == 200 and [row["ts"] for row in shell["rows"]] == [start + 25, start + 30, start + 70]

    # Read back through the route, as the dashboard does: the stored report, every section reused on a re-run.
    status, body = routes.read(history, {"session_id": SID}.get)
    assert status == 200 and body["investigation"]["covered_requests"] == 4
    again = engine.run(history, writer, SID, keep_text=True, now=now)
    assert (again["run"], again["sections_reused"]) == (2, len(engine.ANALYZERS))
