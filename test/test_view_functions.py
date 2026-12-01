"""The KQL functions the views share (stores/kusto/view_functions.py): defined once, sent with each view that calls them."""

from __future__ import annotations

import re
from pathlib import Path

import pytest
from test_tombstone_scope import bundle_text

from aictl.stores.kusto import reader as R
from aictl.stores.kusto.current import CURRENT_READ_MARGIN
from aictl.stores.kusto.view_functions import (
    FUNCTIONS,
    REDUCE_ONCE,
    REDUCED,
    definitions,
    reduce_once,
    used,
    with_functions,
)

QUERIES = Path(__file__).resolve().parent.parent / "src" / "aictl" / "stores" / "kusto" / "queries"
VIEWS = sorted(path.stem for path in QUERIES.glob("*.kql"))


def _defined(text: str) -> list[str]:
    return re.findall(rf"\blet ({'|'.join(FUNCTIONS)}) = \(", text)


def test_a_view_gets_the_functions_it_calls_and_those_they_call_after_its_declaration():
    view = "declare query_parameters(since:real, until:real);\n// rows\nrequests_current | invoke current_rows_around(since, until)"
    text = with_functions(view)
    assert used(view) == ["current_rows", "current_rows_around"]
    assert text == ("declare query_parameters(since:real, until:real);\n" + FUNCTIONS["current_rows"] + "\n"
                    + FUNCTIONS["current_rows_around"] + "\n// rows\nrequests_current | invoke current_rows_around(since, until)")
    assert with_functions(text.replace(definitions(view), "").replace("\n\n", "\n")) == text
    # A name in a comment or a string is no call, and a text that calls nothing is sent as it is.
    quiet = "declare query_parameters(x:long);\n// invoke current_rows()\nprint 'current_rows()'"
    assert used(quiet) == [] and with_functions(quiet) == quiet


def test_the_hours_around_a_range_are_the_read_margin_either_side():
    around = FUNCTIONS["current_rows_around"]
    assert f"1h) - {CURRENT_READ_MARGIN}\n" in around and f"32503680000.0)) + {CURRENT_READ_MARGIN}\n" in around


@pytest.mark.parametrize("view", VIEWS)
def test_each_view_is_sent_with_one_definition_of_each_function_it_calls(view):
    source = (QUERIES / f"{view}.kql").read_text()
    assert _defined(source) == [], f"{view} defines a shared function: call it, view_functions.py defines it"
    names = used(source)
    assert _defined(R._query(view)) == names
    if names and source.lstrip().startswith("declare"):
        scope = (True, True, False, False)
        restricted = R._restricted(view, scope)
        assert _defined(restricted) == names
        # At the top, before the function that runs the view on the chosen rows.
        assert restricted.index(FUNCTIONS[names[-1]]) < restricted.index("let aictl_project_view")


def test_the_reduction_of_the_current_rows_is_written_once():
    # Statements the reader adds to a view (session_scope.py, project_scope.py) read current views as views do.
    source = Path(R.__file__).parent
    written = [path.name for path in sorted(source.rglob("*.py")) if "copies=count()" in path.read_text()]
    assert written == ["view_functions.py"]
    restricted = R._restricted("requests.cells", (True, False, True, False))
    assert "invoke current_rows_around(since, until)" in restricted.split("let aictl_project_view")[1]
    assert _defined(restricted) == ["current_rows", "current_rows_around"]


def test_reads_read_together_define_each_function_once():
    from aictl.dashboard.board_filters import _detail_filters
    from aictl.dashboard.history_scope import identity
    from aictl.dashboard.projections.history import HistoryScope
    from aictl.dashboard.session_details import _reads_ahead

    history = HistoryScope(object(), "n1", qualified=True)
    sid = identity("n1", "s1")
    parts = _reads_ahead(history, sid, sid, True, "", _detail_filters(1.8e9))
    assert sum(bool(used(R._view_text(view))) for view, _ in parts) > 1
    text = bundle_text(parts)
    assert _defined(text) == used(text)
    # The bundle reduces each current view of its sessions once; the views' own reductions take its rows as they are.
    assert text.index(reduce_once()) < text.index("let aictl_requests_current = ") < text.index("let aictl_view0 = ")
    assert text.index(REDUCED["current_rows"]) < text.index("let aictl_view0 = ")


# The views that still reduce, by its key again, rows that current_rows reduced: current_rows leaves one row per key
# and no tombstone, so a second `arg_max(_v, *)` by the key is a pass over every row that changes none.
# sessions.first_activity (read by each part of the drawer that shows the session's board) took a quarter of its
# cluster time for it on a 36,000-call session. prompts.turns keeps its own: measured on that session, the turns
# take 25 % more cluster time without it (Kusto plans their numbering over the reduced rows more cheaply).
REDUCED_AGAIN = {"board.search_hits", "insights.problem_sessions", "prompts.detail", "prompts.turns",
                 "sessions.first_activities"}


def test_rows_current_rows_reduced_are_not_reduced_again_by_their_key():
    comment = re.compile(r"//[^\n]*")
    found = {path.stem for path in QUERIES.glob("*.kql")
             if "invoke current_rows" in (code := comment.sub("", path.read_text()))
             and re.search(r"arg_max\(_v, \*\) by [^\n|]*fact_key", code)}
    assert found == REDUCED_AGAIN


def _shared_reads(text: str) -> dict[str, str]:
    return dict(re.findall(r"^let (aictl_\w+_current) = materialize\((.*)\);$", text, re.M))


def test_a_bundle_of_three_views_that_reduce_reduces_each_current_view_once():
    """A view reduces the versions of a current view itself (current_rows). Read together, three such views of one
    session reduced the same rows three times; the bundle reduces them once, where it reads them, and the views'
    reductions (REDUCED) only keep the hours they ask for. One or two such views reduce as they are written: once
    pays from three (reader._REDUCE_ONCE_FROM, measured on a 36,000-call session)."""
    from aictl.dashboard.board_filters import _detail_filters
    from aictl.dashboard.history_scope import identity
    from aictl.dashboard.projections.history import HistoryScope
    from aictl.dashboard.session_details import DETAIL_PARTS, _reads_ahead

    history = HistoryScope(object(), "n1", qualified=True)
    sid = identity("n1", "s1")
    many = bundle_text(_reads_ahead(history, sid, sid, True, "", _detail_filters(1.8e9), DETAIL_PARTS["header"]))
    shared = _shared_reads(many)
    assert shared and all(source.endswith(f"| invoke {REDUCE_ONCE}()") for source in shared.values())
    assert FUNCTIONS["current_rows"] not in many and REDUCED["current_rows_around"] in many
    few = bundle_text(_reads_ahead(history, sid, sid, True, "", None, DETAIL_PARTS["turns"]))
    assert _shared_reads(few) and not any(REDUCE_ONCE in source for source in _shared_reads(few).values())
    assert FUNCTIONS["current_rows"] in few and REDUCE_ONCE not in few


def test_a_bundle_that_reads_a_current_view_of_its_own_keeps_the_reductions():
    """A part whose view the bundle does not read through its shared reads (it reads more than its sessions) reads a
    current view of its own: the reductions must then stay as written, or that view would read every version."""
    from aictl.dashboard.history_scope import identity
    from aictl.dashboard.projections.history import HistoryScope

    history = HistoryScope(object(), "n1", qualified=True)
    sid = identity("n1", "s1")
    parts = [(view, history.params(sid=sid, limit=10)) for view in ("prompts.turns", "sessions.detail_counts")]
    parts.append(("sessions.first_activity", history.params(sid=sid, limit=1)))
    text = bundle_text(parts)
    # sessions.first_activity reads its session's current views through no shared read.
    assert re.search(r"(?<![\w.])requests_current\s*\|\s*where session_id == requested_session", text)
    assert REDUCE_ONCE not in text and FUNCTIONS["current_rows"] in text
