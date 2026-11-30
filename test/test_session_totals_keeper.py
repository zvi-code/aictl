"""The node keeps its session totals: the totals of the changed hours first, its watermark after them.

A reader trusts the stored totals of a node up to its watermark. Written in the other order, or in one batch the
writer may split, a reader could take the new watermark while the totals it covers are still on their way, and
show the old totals of an hour as current.
"""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from aictl.stores.base import StoreError
from aictl.stores.kusto.session_totals import TABLE, VIEW, WATERMARK, TotalsKeeper


class _Reader:
    def __init__(self, rows, truncated=False):
        self.rows, self.truncated, self.asked = rows, truncated, []

    def read(self, view, params):
        self.asked.append((view, dict(params)))
        return SimpleNamespace(rows=self.rows, truncated=self.truncated)


class _Writer:
    node_id = "node-a"

    def __init__(self):
        self.calls = []

    def upsert(self, table, rows):
        self.calls.append(("upsert", table, [row["fact"] for row in rows]))

    def flush(self):
        self.calls.append(("flush",))


def _row(fact):
    return {"fact": fact, "session_id": "" if fact == WATERMARK else "s1"}


def test_the_totals_are_written_and_flushed_before_the_watermark():
    reader = _Reader([_row(WATERMARK), _row("requests"), _row("hour"), _row("tools")])
    writer = _Writer()
    assert TotalsKeeper(reader, writer).keep_once() == 3
    assert reader.asked == [(VIEW, {"requested_node": "node-a", "limit": 400_000})]
    assert writer.calls == [("upsert", TABLE, ["requests", "hour", "tools"]), ("flush",),
                            ("upsert", TABLE, [WATERMARK]), ("flush",)]


def test_a_run_with_nothing_changed_writes_nothing():
    writer = _Writer()
    assert TotalsKeeper(_Reader([]), writer).keep_once() == 0
    assert writer.calls == []


def test_a_cut_answer_writes_nothing():
    writer = _Writer()
    with pytest.raises(StoreError):
        TotalsKeeper(_Reader([_row("requests"), _row(WATERMARK)], truncated=True), writer).keep_once()
    assert writer.calls == []


def test_the_keeper_reads_the_node_of_the_store_writer():
    # The daemon starts the keeper with the store's own writer; a writer without a public node_id left the keeper
    # unstarted, with no error, while the fake writer above had one.
    from aictl.stores.kusto.writer import KustoWriter

    reader = _Reader([])
    TotalsKeeper(reader, KustoWriter(None, node_id="node-b", capture=False)).keep_once()
    assert reader.asked == [(VIEW, {"requested_node": "node-b", "limit": 400_000})]
