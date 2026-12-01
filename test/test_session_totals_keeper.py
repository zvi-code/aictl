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

    def __init__(self, drop=0):
        self.calls = []
        self.drop = drop
        self.dropped = 0

    def upsert(self, table, rows):
        rows = list(rows)
        self.calls.append(("upsert", table, [row["fact"] for row in rows]))
        if table == TABLE and self.drop:
            self.dropped += self.drop

    def pace(self):
        self.calls.append(("pace",))

    def flush(self):
        self.calls.append(("flush",))

    def health(self):
        return {"tables": {TABLE: {"rows_dropped": self.dropped, "queue_depth": 0, "last_error": None}}}


def _row(fact):
    return {"fact": fact, "session_id": "" if fact == WATERMARK else "s1"}


def test_the_totals_are_written_and_flushed_before_the_watermark():
    reader = _Reader([_row(WATERMARK), _row("requests"), _row("hour"), _row("tools")])
    writer = _Writer()
    assert TotalsKeeper(reader, writer).keep_once() == 3
    assert reader.asked == [(VIEW, {"requested_node": "node-a", "limit": 400_000})]
    assert writer.calls == [("upsert", TABLE, ["requests", "hour", "tools"]), ("pace",), ("flush",),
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


def test_a_first_run_is_written_in_chunks_the_writer_can_hold():
    # The writer keeps 10,000 rows per table and drops the oldest beyond: a node's first run of about 50,000 rows
    # lost 38,000 of them when it was handed over at once.
    reader = _Reader([_row("requests")] * 4_500 + [_row(WATERMARK)])
    writer = _Writer()
    assert TotalsKeeper(reader, writer).keep_once() == 4_500
    upserts = [len(call[2]) for call in writer.calls if call[0] == "upsert"]
    assert upserts == [2_000, 2_000, 500, 1]
    assert [call[0] for call in writer.calls[:6]] == ["upsert", "pace", "upsert", "pace", "upsert", "pace"]


def test_no_watermark_when_a_totals_row_was_dropped():
    writer = _Writer(drop=1)
    with pytest.raises(StoreError, match="the watermark stays"):
        TotalsKeeper(_Reader([_row("requests"), _row(WATERMARK)]), writer).keep_once()
    assert all(WATERMARK not in call[2] for call in writer.calls if call[0] == "upsert")
