"""The KQL functions the views share (stores/kusto/view_functions.py): defined once, sent with each view that calls them."""

from __future__ import annotations

import re
from pathlib import Path

import pytest
from test_tombstone_scope import bundle_text

from aictl.stores.kusto import reader as R
from aictl.stores.kusto.current import CURRENT_READ_MARGIN
from aictl.stores.kusto.view_functions import FUNCTIONS, definitions, used, with_functions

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
    assert text.index(FUNCTIONS["current_rows"]) < text.index("let aictl_view0 = ")
