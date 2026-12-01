"""What the tool and skill drawers' own views cost: the rows of the tool or skill asked for, never a whole table.

A tool drawer and a skill drawer opened from a Flow step in All nodes scope took about 20 s each: ``tools.details``
reduced every call of every tool in the window (current_rows_around) before it kept the one tool, and
``skills.detail`` reduced every skill use ever stored before it kept the one skill. These guards keep the choice of
node, tool or skill and sessions ahead of the reduction and of every heavy step.
"""

from __future__ import annotations

import re

import pytest

from aictl.stores.kusto import reader as R

_COMMENT = re.compile(r"//[^\n]*")
_HEAVY = re.compile(r"materialize\(|\bjoin\b|\blookup\b|invoke call_detail|\bsummarize\b|percentiles")


def _text(view: str) -> str:
    return _COMMENT.sub("", R._view_text(view))


def _source(text: str, table: str) -> str:
    """The pipeline of the let that reads *table*, up to the reduction (current_rows / current_rows_around)."""
    start = re.search(rf"=\s*{table}\b", text).end()
    return text[start: text.index("invoke current_rows", start)]


# Each drawer view: the current view it reads and the filters that must come before its reduction.
CHOSEN_FIRST = {
    "tools.details": ("tool_invocations_current", (
        "all_nodes or node_id == requested_node",
        "tool_name == requested_tool_name",
        "session_id in (key_sessions(session_keys))",
    )),
    "skills.detail": ("skill_uses_current", (
        "all_nodes or node_id == requested_node",
        "name == requested_skill",
        "session_id in (key_sessions(session_keys))",
    )),
    "prompts.page": ("session_prompts_current", (
        "all_nodes or node_id == requested_node",
        "session_id in (key_sessions(session_keys))",
    )),
}


@pytest.mark.parametrize("view", sorted(CHOSEN_FIRST))
def test_a_drawer_view_chooses_its_rows_before_it_reduces_the_versions(view):
    table, filters = CHOSEN_FIRST[view]
    text = _text(view)
    source = _source(text, table)
    for wanted in filters:
        assert wanted in source, f"{view}: `{wanted}` is not applied before the versions of {table} are reduced"


@pytest.mark.parametrize("view", sorted(CHOSEN_FIRST))
def test_no_heavy_step_comes_before_the_reduction_of_the_chosen_rows(view):
    table, _filters = CHOSEN_FIRST[view]
    text = _text(view)
    reduction = text.index("invoke current_rows", re.search(rf"=\s*{table}\b", text).end())
    heavy = [m.start() for m in _HEAVY.finditer(text)]
    assert not heavy or reduction < min(heavy), f"{view}: a heavy step comes before its rows are chosen"


def test_tools_details_reads_the_hours_of_the_window_only():
    """The per-detail counts of a tool are of the requested window: the hours read are bounded by it."""
    text = _text("tools.details")
    source_end = text.index("invoke current_rows", re.search(r"=\s*tool_invocations_current\b", text).end())
    assert text.startswith("invoke current_rows_around(since, until)", source_end)


def test_skills_detail_reduces_one_skill_not_the_table():
    """The skill's total is of all its history, so every hour is read; the reduction is of this skill's uses only,
    and the session keys of a 'starts' read choose the sessions before it."""
    text = _text("skills.detail")
    source = _source(text, "skill_uses_current")
    assert "query_mode != 'starts' or session_id in (key_sessions(session_keys))" in source
    # The skill is not chosen again after the reduction: once is enough, and the materialized rows are its own.
    after = text[text.index("invoke current_rows()"):]
    assert "requested_skill" not in after.split("let selected", 1)[0]


def test_a_drawer_view_never_tests_the_whole_session_key_first():
    """strcat(node, session) in (keys) is answered by no index: it is applied only to rows already chosen by
    session_id (key_sessions)."""
    for view in ("tools.details", "prompts.page"):
        text = _text(view)
        whole = text.index("strcat(strlen(node_id), ':', node_id, session_id) in (session_keys)")
        assert text.index("session_id in (key_sessions(session_keys))") < whole, view
