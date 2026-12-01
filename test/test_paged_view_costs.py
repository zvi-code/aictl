"""What a page of a paged view costs: its own rows, not the whole session's, page after page.

Measured on a session of 36,419 tool calls (docs: wip findings), every 200-row page of ``tools.detail`` cost what the
whole session costs, because the cursor was applied only before ``take``: the session's calls were reduced, joined to
their retained text and counted again for each page. These guards keep the shape that makes a page cheap.
"""

from __future__ import annotations

import re

import pytest

from aictl.stores.kusto import reader as R

_COMMENT = re.compile(r"//[^\n]*")


def _text(view: str) -> str:
    return _COMMENT.sub("", R._view_text(view))


# Paged views whose rows are ordered by time: a page after a cursor reads only the hours on the cursor's side
# (current_rows_around with the bound the cursor gives), before any reduction, join or materialize.
CURSOR_AT_SOURCE = {
    "tools.detail": "read_until",
    "requests.calls": "read_until",
    "requests.errors": "read_until",
    "prompts.page": "read_until",
    "skills.window": "read_since",
    "requests.long": "read_since",
    "investigate.rows": "read_start",
}
# Paged views whose cursor is on rows the view computes (an aggregate per key, a typed report row, a streamed loop
# row), so it cannot reach the source; each is read in pages of up to 20,000 rows, one or two reads.
CURSOR_ON_RESULT = {
    "checkpoints.files": "rows per file path of one checkpoint",
    "checkpoints.session": "a session's checkpoints, one read",
    "files.artifacts": "artifacts aggregated per path",
    "files.changes": "changes aggregated per path (last_ts per path)",
    "files.inventory": "files aggregated per path",
    "index.disk_sessions": "an index snapshot, not time-ordered",
    "index.stored_sessions": "sessions ordered by id",
    "investigate.commands": "an analyzer report, paged by row_key",
    "investigate.files": "an analyzer report, paged by row_key",
    "investigate.steps": "an analyzer report, paged by row_key",
    "investigate.subagents": "an analyzer report, paged by row_key",
    "investigate.summary": "an analyzer report, paged by row_key",
    "investigate.turns": "an analyzer report, paged by row_key",
    "investigations.items": "stored report items, by ordinal",
    "investigations.list": "stored reports, by row_key",
    "investigations.sections": "stored report sections, by name",
    "memory.changes": "a session's memory changes, one read",
    "memory.recalls": "a session's memory recalls, one read",
    "memory.versions": "versions of one path, one read",
    "sequence.context": "typed context rows of a session, one read",
    "sequence.flow": "typed flow rows of a time segment (Flow reads by time window)",
    "sequence.otel": "typed OTel rows of a session, one read",
    "sequence.skills": "typed skill rows of a time segment",
    "sessions.commits": "a session's commits, one read",
    "sessions.config": "a session's settings timeline, one read",
    "skills.detail": "typed rows of one skill",
    "thinking.session": "a session's thinking blocks ordered by the time of the call they join to, for an offline copy",
    "tools.activity_rows": "loop rows are streamed per agent (prev()), so earlier rows decide later ones",
}


def test_every_paged_view_says_where_its_cursor_applies():
    """A new paged view is classified: its cursor bounds the hours it reads, or it says why it cannot."""
    paged = set(R._PAGED_VIEWS)
    assert paged == set(CURSOR_AT_SOURCE) | set(CURSOR_ON_RESULT), sorted(paged ^ (set(CURSOR_AT_SOURCE) | set(CURSOR_ON_RESULT)))
    assert not set(CURSOR_AT_SOURCE) & set(CURSOR_ON_RESULT)


@pytest.mark.parametrize("view", sorted(CURSOR_AT_SOURCE))
def test_a_time_ordered_page_bounds_its_hours_by_the_cursor_before_any_heavy_step(view):
    """The cursor's bound reaches the current view's hours before the view reduces, materializes or joins rows."""
    text, bound = _text(view), CURSOR_AT_SOURCE[view]
    assert re.search(rf"let {bound}\s*=[^;]*\bcursor_(row|ts|at)\b", text), f"{view}: {bound} is not taken from the cursor"
    reads = [m.start() for m in re.finditer(
        rf"invoke current_rows_around\((?:[^()]|\([^()]*\))*\b{bound}\b|{bound}\) or event_hour", text)]
    assert reads, f"{view}: the hours read are not bounded by {bound}"
    heavy = [m.start() for m in re.finditer(r"materialize\(|\bjoin\b|\blookup\b|invoke call_detail|\bsummarize\b", text)]
    assert not heavy or reads[0] < min(heavy), f"{view}: a heavy step comes before the cursor bound"


def test_tools_detail_joins_the_text_and_counts_only_for_the_page():
    """The retained text is read for the page's rows (and the skill reads' candidates); the count row is made on the
    first page only and filtered after its summarize, which gives a row even of no calls."""
    text = _text("tools.detail")
    joins = re.findall(r"join kind=leftouter \(([^)]*)\| invoke retained_of\(\)\)", text)
    assert [j.split("|")[0].strip() for j in joins] == ["calls", "page"]
    assert "query_mode == 'skill_reads'" in joins[0]
    page = text.index("let page = materialize(")
    assert text.index("take row_limit", page) < text.index("invoke retained_of()", page)
    count = re.search(r"\(calls \| where first_page \| summarize[^\n]*\n\s*\| where first_page and", text)
    assert count, "the count row is not made on the first page only"


def test_a_view_reads_the_retained_text_of_chosen_calls_only():
    """tool_invocations_text has no session or time column: reduced whole (summarize by key over every row) it took
    1.5 GB and 7 CPU-seconds a read in board.agents. Every read of it chooses its keys before it reduces them."""
    offenders = []
    for path in sorted((R.files(R.__package__) / "queries").iterdir()):
        if not path.name.endswith(".kql"):
            continue
        text = _COMMENT.sub("", path.read_text(encoding="utf-8"))
        for match in re.finditer(r"\btool_invocations_text\b", text):
            following = text[match.end():]
            reduce = re.search(r"\bsummarize\b", following)
            window = following[: reduce.start()] if reduce else following
            if reduce and "dedup_key in (" not in window:
                offenders.append(path.name)
    assert not offenders, offenders


def test_board_agents_chooses_its_sessions_before_reducing_any_table():
    """board.agents reduced every agent, call and retained text of the store and then kept its sessions' rows."""
    text = _text("board.agents")
    for table in ("agents", "agents_text", "tool_invocations_current"):
        start = re.search(rf"=\s*{table}\b", text).end()
        before = text[start: text.index(";", start)]
        assert "in (session_keys)" in before, table
    assert "session_id in (session_ids)" in text


def test_tests_activity_reads_the_ingest_flag_before_any_text():
    """The test runs of a window are the calls the writer flagged (is_test_run); only unflagged calls of the window
    are searched in the retained text, never the whole text table."""
    text = _text("tools.activity_rows")
    assert "column_ifexists('is_test_run'" in text
    tests = text[text.index("let text_tests"):]
    tests = tests[: tests.index(";")]
    assert "isnull(test_flag)" in tests and "retained(current_calls" in tests


def test_activity_rows_narrows_the_call_text_to_its_keys_before_reducing_it():
    """2026-12-02: each of three reads of the call text reduced the text of every call in the fleet's window and then
    kept its keys; the query ran past the 60 s timeout ("timed out during the query planning phase") on a dev cluster.
    The key filter is the first step of the text read, and every read passes its keys."""
    text = _text("tools.activity_rows")
    body = text[text.index("let retained = (keys:"):]
    body = body[: body.index("};")]
    steps = [line.strip() for line in body.splitlines() if line.strip().startswith("|")]
    assert steps[0] == "| where dedup_key in (keys)", steps
    assert body.index("in (keys)") < body.index("current_rows_around")
    assert "retained()" not in text


@pytest.mark.parametrize("view", ["tools.detail", "requests.calls", "requests.errors", "investigate.rows"])
def test_a_session_read_reads_the_hours_of_the_session_only(view):
    """A read of one session bounds the current view by the session's own hours (session_hours) before reducing."""
    text = _text(view)
    assert "invoke session_hours(all_nodes, requested_node, requested_session)" in text
    assert text.index("invoke session_hours") < text.index("invoke current_rows")


def test_a_read_many_bundle_reads_the_hours_of_its_sessions_only():
    """The shared reads of a drawer's bundle are bounded by the first start of its sessions, with no end bound: a call
    stamped after its session's recorded end must still be read."""
    import inspect

    source = inspect.getsource(R.KustoReader.read_many)
    assert "aictl_first_at" in source and "aictl_last_at" not in source
    assert any("aictl_first_at" in line for line in R._SESSION_LIVES)


# The raw sources of sequence.flow and the bound each takes before its rows are converted, reduced or joined. A 2-hour
# window of a session of 36,419 calls scanned 14 M rows: the window was applied after each whole table was converted.
FLOW_SOURCES = {
    "agents": "session", "context_events": "until", "copilot_session_messages": "window",
    "cursor_session_messages": "window", "events": "session", "session_digests": "session", "session_steps": "window",
    "vscode_chat_messages": "session", "requests_current": "hours", "session_prompts_current": "around",
    "tool_invocations_current": "around",
}


def test_the_flow_bounds_every_source_before_any_heavy_step():
    text = _text("sequence.flow")
    for table, bound in FLOW_SOURCES.items():
        found = list(re.finditer(rf"=\s*{table}\b", text))
        assert found, table
        for match in found:
            definition = text[match.end(): text.index(";", match.end())]
            first_step = re.search(r"\|\s*(extend|summarize|join|project|invoke current_rows\(\))", definition)
            head = definition[: first_step.start()] if first_step else definition
            if bound == "hours":
                assert "invoke session_hours(all_nodes, requested_node, requested_session)" in head \
                    or "invoke current_rows_around(since, until)" in head, (table, head)
            elif bound == "around":
                assert "invoke current_rows_around(since, until)" in definition, table
            else:
                assert "session_id == requested_session" in head and "all_nodes or node_id == requested_node" in head, table
                if bound in ("window", "until"):
                    assert "ts < window_to" in head, table
                if bound == "window":
                    assert "ts >= window_from" in head, table


def test_the_flow_reads_the_calls_of_its_window_in_the_hours_around_it():
    text = _text("sequence.flow")
    calls = text[text.index("let calls = materialize("):]
    assert calls.split("\n", 1)[0].strip().endswith("requests_window_secs")
    window = text[text.index("let requests_window_secs"):]
    assert "invoke current_rows_around(since, until)" in window[: window.index(";")]


def _statement(text: str, start: str) -> str:
    """The text of the statement that starts with *start*, up to its closing ';'."""
    at = text.index(start)
    return text[at: text.index(";", at)]


def test_tools_detail_chooses_the_agent_and_tool_name_before_it_reads_hours_or_reduces():
    """A tool's or an agent's drawer list reduced every call of the session's hours and only then kept the tool's:
    a tombstone carries agent_id and tool_name, so both filters come at the source read."""
    read = _statement(_text("tools.detail"), "let tool_invocations_secs =")
    hours = read.index("invoke session_hours")
    for condition in ("tool_name == requested_tool_name", "agent_id == requested_agent"):
        assert condition in read and read.index(condition) < hours, condition
    calls = _statement(_text("tools.detail"), "let calls = materialize(")
    assert "requested_tool_name" not in calls and "requested_agent" not in calls


def test_tools_detail_reads_the_text_for_the_hours_of_the_calls_it_joins():
    """With no session and no range the text read had only its dedup_key filter, over every hour the store keeps; the
    text rows are read for the hours of the calls whose text is joined (a text row has its call's time)."""
    text = _text("tools.detail")
    body = text[text.index("let retained_of = (keys:(fact_key:string, ts:real))"):]
    body = body[: body.index("};")]
    assert re.search(r"let keys_first = toscalar\(keys \| summarize min\(ts\)\)", body)
    assert re.search(r"let keys_last = toscalar\(keys \| summarize max\(ts\)\)", body)
    assert "invoke current_rows_around(keys_first, keys_last)" in body
    assert "since" not in body and "read_until" not in body
    joins = re.findall(r"\| project fact_key, ts \| invoke retained_of\(\)", text)
    assert len(joins) == 2, "both joins of the text give their calls' times"


def test_board_agents_reads_calls_and_text_for_the_hours_of_its_sessions():
    """board.agents read its sessions' calls and their text in every hour the store keeps; both are read for the
    hours from the first start of the sessions, with no end bound (open where a session's row does not say)."""
    text = _text("board.agents")
    lives = _statement(text, "let lives =")
    assert re.search(r"=\s*sessions\b", lives) and "in (session_keys)" in lives
    assert "min(started_at)" in _statement(text, "let lives_first =")
    # No end bound: a call stamped after its session's recorded end must still be read.
    assert _statement(text, "let lives_last =").strip() == "let lives_last = real(null)"
    for table in ("tool_invocations_current", "tool_invocations_text_current"):
        read = _statement(text, f"= {table}")
        assert "invoke current_rows_around(lives_first, lives_last)" in read, table
        assert not re.search(r"invoke current_rows\(\)", read), table
