"""A node's start never waits on a backfill that cannot place its rows.

On 2026-12-01 two of three nodes stopped reporting after the update to layout 14: each start built its new
tool_invocations_text current view with a backfill over millions of text rows that have no ts (so they fall in no
hour of the view) and waited up to an hour for it, writing nothing meanwhile.
"""

from aictl.stores.kusto import current as C
from aictl.stores.kusto import schema as S
from aictl.stores.kusto.tables import TABLES


def _creates(created: set[str]) -> dict[str, str]:
    commands: list[str] = []

    def command(text, *_args, **_kwargs):
        commands.append(text)
        # An async create answers with its operation; the wait would read it. A synchronous one answers nothing.
        return {"Tables": [{"Columns": [{"ColumnName": "OperationId"}], "Rows": [["op-1"]]}]}

    state = S.LayoutState(have={}, details={}, counts={}, stored=None, has_data=True, node_id="node-a")
    names = ("tool_invocations", "tool_invocations_text")
    waited: list[str] = []
    original = S._wait_for_operation
    S._wait_for_operation = lambda _command, _rows, what, _wait_s: waited.append(what)
    try:
        S.ensure_current_views(command, state, "node-a", {name: TABLES[name] for name in names},
                               created=created, retained=set())
    finally:
        S._wait_for_operation = original
    by_table = {name: next(text for text in commands if text.startswith(".create")
                           and f"on table" in text and name in text.split("on table", 1)[1].split("\n", 1)[0]
                           and (name != "tool_invocations" or "_text" not in text.split("on table", 1)[1].split("\n", 1)[0]))
                for name in names}
    by_table["waited"] = ",".join(waited)
    return by_table


def test_the_text_view_is_built_without_a_backfill_and_the_start_does_not_wait_for_it():
    made = _creates(created=set())
    assert "backfill=true" not in made["tool_invocations_text"]
    assert not made["tool_invocations_text"].startswith(".create async")
    assert "tool_invocations_text" not in made["waited"]


def test_a_view_whose_rows_can_be_placed_is_still_backfilled():
    made = _creates(created=set())
    assert "backfill=true" in made["tool_invocations"]
    assert made["waited"]


def test_every_no_backfill_view_is_a_current_table():
    assert C.NO_BACKFILL <= set(C.CURRENT_TABLES)
