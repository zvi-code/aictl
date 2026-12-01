"""Skills used: Agents counts each agent once, however often it used the skill.

The review read "Agents" equal to "Uses" on every row (142/142/142) and took it for a count of uses. On the real
store each of those uses was by another agent: 142 uses in 142 sessions, or 318 uses by 318 subagents of 23
sessions. This test pins that a repeat by one agent is one agent.
"""

from __future__ import annotations

from types import SimpleNamespace

from aictl.dashboard.board_projection import _skills_section, _Turns


def test_an_agent_that_uses_a_skill_twice_counts_once():
    board = SimpleNamespace(session_project={}, conn=SimpleNamespace(_reported_history=True))
    turns = _Turns(count=0, lengths_ms=[], longest_ms=None, tokens={}, starts={})
    rows = [("review", "s1", 1.0, ""), ("review", "s1", 2.0, ""), ("review", "s1", 3.0, "a1"), ("review", "s2", 4.0, "")]
    (row,) = _skills_section(board, rows, turns)
    assert (row["uses"], row["agents"]) == (4, 3)
