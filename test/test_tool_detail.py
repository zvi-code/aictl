"""The detail of a tool call: one step below its tool name ("Bash › git", "Agent › code-reviewer").

Before, every count of calls was by tool name alone, so the board read "Bash 97,169" or "powershell 812" and said
nothing of what ran. tool_invocations already held the program a command ran, the subagent type, the skill and the
host; nothing grouped by them. tool_detail_cases.json holds the cases the Python rule, the KQL function
``call_detail`` (here, through the replay store) and the UI (ui/test/tool_detail.test.ts) all pass, and the views'
rows per detail must add up to the tool's calls.
"""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import urlencode

import pytest
from kusto_replay import NOW

from aictl.dashboard import artifact_details, board_filters, board_projection, board_routes, session_details
from aictl.dashboard.projections.history import HistoryScope
from aictl.dashboard.shell_program import first_program
from aictl.tool_targets import call_detail, describe_call, program_name

CASES = json.loads((Path(__file__).parent / "tool_detail_cases.json").read_text(encoding="utf-8"))


@pytest.fixture(autouse=True)
def _frozen_clock(monkeypatch):
    import time

    frozen = SimpleNamespace(**(vars(time) | {"time": lambda: NOW}))
    for module in (artifact_details, board_projection, board_routes, session_details):
        monkeypatch.setattr(module, "time", frozen)


@pytest.mark.parametrize("case", CASES["commands"], ids=lambda case: case["command"][:40])
def test_a_command_names_the_program_it_ran(case):
    found = first_program(case["command"])
    assert (found[0] if found else None) == case["program"]
    assert program_name(case["command"]) == case["stored"]
    # What a PowerShell call stores, as a Copilot CLI session on Windows writes it.
    assert describe_call("powershell", {"command": case["command"]}, keep_text=False)["command_name"] == case["stored"]


@pytest.mark.parametrize("case", CASES["calls"], ids=lambda case: case["label"])
def test_a_stored_call_has_the_detail_of_its_kind(case):
    assert call_detail(**case["row"]) == (case["kind"], case["detail"])


@pytest.mark.parametrize("case", CASES["mcp_args"], ids=lambda case: f"{case['tool_name']} {sorted(case['args'])}")
def test_an_mcp_call_stores_what_it_did(case):
    found = describe_call(case["tool_name"], case["args"], keep_text=True)
    assert {key: found[key] for key in ("command_name", "url_host", "target")} == {
        key: case[key] for key in ("command_name", "url_host", "target")}
    row = {key: found[key] for key in ("target_kind", "target", "command_name", "url_host")}
    server, tool = case["tool_name"].split("__")[1:]
    assert call_detail(case["tool_name"], **row, mcp_server=server, mcp_tool=tool)[0] == "mcp"


@pytest.mark.parametrize("case", CASES["sql_args"], ids=lambda case: case["query"][:40])
def test_a_sql_call_stores_its_statement_kind_and_tables(case):
    found = describe_call("sql", {"query": case["query"], "description": "invented"}, keep_text=False)
    assert (found["target_kind"], found["command_name"], found["command_sub"], found["command_chain"]) == (
        "sql", case["kind"], case["tables"], case["chain"])
    # Without text the target is the statement kind only, never the SQL; with text it is the SQL.
    assert found["target"] == case["kind"]
    assert describe_call("sql", {"query": case["query"]}, keep_text=True)["target"] == " ".join(case["query"].split())
    assert call_detail("sql", **{k: found[k] for k in ("target_kind", "target", "command_name", "command_sub")})[0] == "statement"


def _seed_cases(store) -> None:
    for i, case in enumerate(CASES["calls"]):
        store.insert("tool_invocations", ts=NOW - 1000.0 + i, session_id="cases", tool="claude-code",
                     dedup_key=f"case{i}", **case["row"])


def test_the_store_reads_each_call_as_the_python_rule_does(kusto_store):
    _seed_cases(kusto_store)
    rows = HistoryScope.local(kusto_store).read("tools.detail", limit=100, page=True, requested_session="cases")
    found = {round(row["ts"] - (NOW - 1000.0)): (row["detail_kind"], row["detail"]) for row in rows
             if row["row_type"] == "item"}
    assert found == {i: (case["kind"], case["detail"]) for i, case in enumerate(CASES["calls"])}


# Invented calls of one session: programs, a shell call whose command was not recorded, a tool with two kinds.
_CALLS = [
    ("Bash", "command", "git", False), ("Bash", "command", "git", True), ("Bash", "command", "git", False),
    ("Bash", "command", "pytest", True), ("Bash", "command", "npm", False), ("Bash", "other", "", False),
    ("Monitor", "command", "until", False), ("Monitor", "other", "", False),
    ("Agent", "agent", "", False), ("Read", "file", "", False), ("Read", "file", "", True),
]


def _seed_session(store, sid: str = "s1", base: float = NOW - 600.0) -> None:
    for i, (tool, kind, program, failed) in enumerate(_CALLS):
        target = program if kind == "command" else ("code-reviewer" if kind == "agent" else "src/a.py" if kind == "file" else "")
        store.insert("tool_invocations", ts=base + i, session_id=sid, tool="claude-code", tool_name=tool,
                     dedup_key=f"{sid}-{i}", target_kind=kind, target=target, command_name=program, is_error=int(failed),
                     duration_ms=10.0 * (i + 1))


def _adds_up(rows: list[dict]) -> None:
    assert rows
    for row in rows:
        assert row["details"], row["name"]
        assert sum(item["calls"] for item in row["details"]) == row["calls"], row["name"]
        assert sum(item["failed"] for item in row["details"]) == row["failed"], row["name"]


def test_a_sessions_tools_list_their_details_and_these_add_up(kusto_store):
    _seed_session(kusto_store)
    _status, body = session_details.agent_detail(kusto_store, "s1", None, NOW)
    totals = {row["name"]: row for row in body["tool_totals"]}
    _adds_up(list(totals.values()))
    bash = {(item["kind"], item["detail"]): item["calls"] for item in totals["Bash"]["details"]}
    assert bash == {("program", "git"): 3, ("program", "pytest"): 1, ("program", "npm"): 1, ("program", ""): 1}
    assert [(item["kind"], item["detail"]) for item in totals["Monitor"]["details"]] == [("", ""), ("program", "until")]
    assert [(item["kind"], item["detail"]) for item in totals["Read"]["details"]] == [("", "")]
    assert totals["Bash"]["details"][0]["failed"] == 1 and totals["Bash"]["details"][0]["p50_ms"] == 20.0


def test_a_call_that_took_0_ms_is_timed_and_one_with_no_time_is_not(kusto_store):
    """read_agent's median read 3 min of calls whose true median was 1 ms: 13 of 42 calls took 0 ms and the view left
    every 0 out. A call that ended with 0 ms is a duration; a tool that never reports a time (every call 0) and a call
    still open (no result) have none."""
    for i, ms in enumerate((0.0, 0.0, 0.0, 1.0, 180_000.0)):
        kusto_store.insert("tool_invocations", ts=NOW - 600 + i, session_id="t0", tool="copilot-cli", tool_name="read_agent",
                           dedup_key=f"r{i}", duration_ms=ms, output_bytes=40)
    # Still open: no result yet, so its 0 is no duration.
    kusto_store.insert("tool_invocations", ts=NOW - 500, session_id="t0", tool="copilot-cli", tool_name="read_agent",
                       dedup_key="open", duration_ms=0.0)
    for i in range(3):
        kusto_store.insert("tool_invocations", ts=NOW - 400 + i, session_id="t0", tool="copilot-cli", tool_name="untimed",
                           dedup_key=f"u{i}", duration_ms=0.0, output_bytes=10)
    _status, body = session_details.agent_detail(kusto_store, "t0", None, NOW, part="tools")
    totals = {row["name"]: row for row in body["tool_totals"]}
    assert (totals["read_agent"]["calls"], totals["read_agent"]["p50_ms"], totals["read_agent"]["p95_ms"]) == (6, 0.0, 180_000.0)
    assert totals["read_agent"]["total_ms"] == 180_001.0
    assert totals["untimed"]["p50_ms"] is None and totals["untimed"]["total_ms"] is None


def test_the_boards_tool_table_lists_each_tools_details_and_these_add_up(kusto_store):
    _seed_session(kusto_store)
    _seed_session(kusto_store, "s2", NOW - 300.0)
    filters = board_filters.parse_filters(f"since={NOW - 3600}&until={NOW}&buckets=12", NOW)
    tools = board_projection.compute_board(kusto_store, filters, None, NOW)["tools"]
    _adds_up(tools)
    bash = next(row for row in tools if row["name"] == "Bash")
    assert bash["calls"] == 12 and bash["details"][0] == {**bash["details"][0], "kind": "program", "detail": "git", "calls": 6}


@pytest.mark.parametrize("scope", ["", "&scope=fleet"])
def test_the_tools_route_keeps_to_one_detail(kusto_store, scope):
    _seed_session(kusto_store)
    window = f"since={NOW - 3600}&until={NOW}"

    def get(query: str) -> dict:
        status, body = board_routes.handle_get("/api/board/tool", f"{query}&{window}{scope}", kusto_store, kusto_store, NOW)
        assert status == 200, body
        return json.loads(body)

    whole = get(urlencode({"name": "Bash"}))
    git = get(urlencode({"name": "Bash", "detail": "git"}))
    unrecorded = get(urlencode({"name": "Bash", "kind": "program", "detail": ""}))
    assert (whole["total"], git["total"], unrecorded["total"]) == (6, 3, 1)
    assert {call["detail"] for call in git["calls"]} == {"git"} and git["detail"] == "git" and git["kind"] == "*"
    # The tool's details are listed whole beside the chosen one, so it reads among them.
    assert git["details"] == whole["details"] and sum(item["calls"] for item in whole["details"]) == whole["total"]


@pytest.mark.parametrize("case", CASES["chains"], ids=lambda case: case["command"][:40])
def test_a_command_line_is_read_as_a_chain_with_its_main_program_and_subcommand(case):
    from aictl.tool_targets import command_detail

    assert command_detail(case["command"]) == (case["main"], case["sub"], "|".join(case["chain"]))
    assert program_name(case["command"]) == case["main"]
