"""The KQL functions the Layout 15 views share (stores/kusto/view_functions.py)."""

from __future__ import annotations

import re
from pathlib import Path

import pytest

from aictl.stores.kusto import reader as R
from aictl.stores.kusto.view_functions import (
    FUNCTIONS,
    definitions,
    used,
    with_functions,
)

QUERIES = Path(__file__).resolve().parent.parent / "src" / "aictl" / "stores" / "kusto" / "queries"
VIEWS = sorted(path.stem for path in QUERIES.glob("*.kql"))


def _defined(text: str) -> list[str]:
    return re.findall(rf"\blet ({'|'.join(FUNCTIONS)}) = \(", text)


def test_a_view_gets_the_functions_it_calls_after_its_declaration():
    view = "declare query_parameters(since:real, until:real);\n// rows\nrequests | invoke rows_around(since, until)"
    text = with_functions(view)
    assert used(view) == ["rows_around"]
    assert text == (
        "declare query_parameters(since:real, until:real);\n"
        + FUNCTIONS["rows_around"]
        + "\n// rows\nrequests | invoke rows_around(since, until)"
    )
    assert with_functions(text.replace(definitions(view), "").replace("\n\n", "\n")) == text
    quiet = "declare query_parameters(x:long);\n// invoke rows_around()\nprint 'rows_around()'"
    assert used(quiet) == [] and with_functions(quiet) == quiet


@pytest.mark.parametrize("view", VIEWS)
def test_each_view_is_sent_with_one_definition_of_each_function_it_calls(view):
    source = (QUERIES / f"{view}.kql").read_text(encoding="utf-8")
    assert _defined(source) == [], f"{view} defines a shared function: call it, view_functions.py defines it"
    names = used(source)
    assert _defined(R._query(view)) == names
    if names and source.lstrip().startswith("declare"):
        scope = (True, True, False, False)
        restricted = R._restricted(view, scope)
        assert _defined(restricted) == names
        assert restricted.index(FUNCTIONS[names[-1]]) < restricted.index("let aictl_project_view")
