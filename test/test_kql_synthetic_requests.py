"""Claude Code's <synthetic> placeholder replies are no model calls: a view that counts requests leaves them out.

The ingester stores the placeholder reply Claude Code writes when an API call failed for good as a failed request
under the model ``<synthetic>`` (call_facts._api_error). It is an error, never a request: counted as one it raised
the request counts of the board, the session list and an investigation's turns and subagents.
"""

from __future__ import annotations

from pathlib import Path

import pytest

QUERIES = Path(__file__).resolve().parents[1] / "src" / "aictl" / "stores" / "kusto" / "queries"
PREFIXES = ("requests.", "sessions.", "board.", "investigate.")

# The views of these groups that read requests_current but count no requests, tokens or cost by model.
KEEPS = {
    "requests.calls.kql": "lists each call, the placeholder as the failed call it stands for",
    "requests.ended.kql": "the finish reason of a session's last main request",
    "requests.errors.kql": "counts errors: a placeholder is one",
    "requests.error_series.kql": "counts errors: a placeholder is one",
    "requests.intervals.kql": "the end and tokens of a span: a placeholder has neither",
    "requests.latency.kql": "timed calls only: a placeholder has no time",
    "requests.live_owner.kql": "which session a live process owns",
    "requests.long.kql": "calls of the models asked for, over a token floor",
    "sessions.convergence.kql": "owned elsewhere (joins tool_invocations_text)",
    "sessions.convergence_turns.kql": "owned elsewhere (joins tool_invocations_text)",
    "sessions.first_activity.kql": "a session's first activity time",
    "sessions.first_activities.kql": "sessions' first activity times",
    "sessions.runs.kql": "token sums: a placeholder has none",
    "board.sources.kql": "the newest time per tool and source",
    "board.activity_facts.kql": "which facts a tool records",
    "investigate.rows.kql": "lists each row, the placeholder as the failed call it stands for",
}


def _readers() -> list[Path]:
    return sorted(p for p in QUERIES.glob("*.kql")
                  if p.name.startswith(PREFIXES) and "requests_current" in p.read_text())


def test_every_request_counting_view_leaves_out_the_synthetic_placeholder():
    missing = [p.name for p in _readers() if "'<synthetic>'" not in p.read_text() and p.name not in KEEPS]
    assert not missing, f"views that count requests and still count <synthetic> placeholders: {missing}"


@pytest.mark.parametrize("name", ["requests.cells.kql", "requests.models.kql", "requests.loop_models.kql",
                                  "requests.records.kql", "sessions.search.kql", "sessions.detail_counts.kql",
                                  "investigate.turns.kql", "investigate.subagents.kql", "investigate.steps.kql",
                                  "investigate.summary.kql"])
def test_the_views_that_count_requests_name_the_placeholder(name):
    assert "model != '<synthetic>'" in (QUERIES / name).read_text()


def test_the_kept_views_still_exist():
    """A view renamed or removed leaves its entry here: the list names only views that read requests."""
    assert not set(KEEPS) - {p.name for p in _readers()}
