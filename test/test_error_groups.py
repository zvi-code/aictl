"""A group of failures is named by what the group is, and its detail pages through all of it.

Found in fleet: a row read "Exit code 134 ..." for 1,224 failures, and opened a drawer titled with the
raw key "tool:Bash:Exit code #" that listed exit codes 1, 2, 127, 255 and 200 of the 1,224.
"""

from __future__ import annotations

from types import SimpleNamespace

from aictl.dashboard.artifact_details import error_page
from aictl.dashboard.board_projection import _errors_section, error_label
from aictl.dashboard.projection_utils import MAX_DETAIL_ROWS


def test_a_group_of_exit_codes_is_named_by_how_many_codes_it_holds():
    lines = ["Exit code 1", "Exit code 2", "Exit code 127", "Exit code 255", "Exit code 134", "Exit code 2"]
    assert error_label("tool:Bash:Exit code #", lines) == "Bash: non-zero exit, 5 codes"
    assert error_label("tool:Bash:Exit code #", ["Exit code 1"]) == "Bash: non-zero exit, 1 code"
    assert error_label("tool:Read:File does not exist", ()) == "Read: File does not exist"
    assert error_label("tool:Bash:No such file #", ()) == "Bash: No such file N"
    assert error_label("tool:powershell:", ()) == "powershell: failed with no error text"
    assert error_label("api:error:", ()) == "API error"


def test_the_board_rows_carry_the_group_label():
    failures = [("s1", "", "Bash", "", f"Exit code {code}\nstderr", float(i)) for i, code in enumerate((1, 2, 127, 255, 2))]
    board = SimpleNamespace(failure_rows=failures, scope={"s1"}, f=SimpleNamespace(buckets=1),
                            model_spellings=lambda: [], session_project={})
    rows, _api, _by_project = _errors_section(board)
    assert [(r["key"], r["count"], r["label"]) for r in rows] == [("tool:Bash:Exit code #", 5, "Bash: non-zero exit, 4 codes")]
    assert "variants" not in rows[0]


def test_a_page_is_whole_numbers_within_the_detail_limit():
    assert error_page("", "") == {"offset": 0, "limit": MAX_DETAIL_ROWS}
    assert error_page("400", "50") == {"offset": 400, "limit": 50}
    assert error_page("0", "100000") == {"offset": 0, "limit": MAX_DETAIL_ROWS}
    assert error_page("x", "") is None and error_page("-1", "") is None
