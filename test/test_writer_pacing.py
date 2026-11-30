"""The session reader paces itself on the history writer's queues, and never sends rows itself.

When the reader sent crowded queues itself (``KustoWriter.pace`` flushed in the caller's thread), the
history read stopped behind the sender's lock and the store calls of every crowded table while the
cluster did not answer: one file stayed part read, at 0 B/min. A refused tool row also left the
reader's error set for good, and every later poll stopped at its start.
"""

from types import SimpleNamespace

import pytest
from azure.kusto.data.exceptions import KustoNetworkError

from aictl.ingesters.call_facts import FactBuffer
from aictl.orchestrator import run_history_loop
from aictl.records import ToolInvocationRow
from aictl.stores.base import StoreError
from aictl.stores.kusto import client as C
from aictl.stores.kusto.writer import KustoWriter


class Unreachable:
    """An ingester whose cluster does not answer."""

    def __init__(self):
        self.attempts = 0

    def ingest_lines(self, table, lines):
        self.attempts += 1
        raise KustoNetworkError("https://cluster.kusto.windows.net") from C.StoreUnreachable("no answer")


def event(n):
    return {"ts": 1_800_000_000.0 + n, "kind": "x", "project": "", "source_key": f"k{n}"}


def sender_pass_while_waiting(writer):
    """Stand in for the history-writer thread: one pass of it each time pace() waits."""
    lock = writer._lock

    def wait(_timeout=None):
        lock.release()
        try:
            writer.flush()
        finally:
            lock.acquire()
        return True

    writer._sent.wait = wait


def test_pace_sends_nothing_from_the_producer_while_a_sender_thread_runs(monkeypatch):
    monkeypatch.setattr(C.time, "sleep", lambda _s: None)
    ingester = Unreachable()
    writer = KustoWriter(ingester, node_id="n1", max_rows=4)
    writer.sender_running = True
    writer.append("events", [event(1), event(2)])  # half the budget
    writer.flush()  # the sender's pass: it fails and keeps the rows
    sent_by_sender = ingester.attempts
    # The session reader paces itself after each tool row: it must not wait on the network itself.
    with pytest.raises(StoreError, match="events"):
        writer.pace(wait=0)
    assert ingester.attempts == sent_by_sender
    assert writer.health()["tables"]["events"]["queue_depth"] == 2


def test_pace_stops_once_the_sender_fails_again(monkeypatch):
    monkeypatch.setattr(C.time, "sleep", lambda _s: None)
    ingester = Unreachable()
    writer = KustoWriter(ingester, node_id="n1", max_rows=4)
    writer.sender_running = True
    writer.append("events", [event(1), event(2)])
    writer.flush()  # failed before the producer came: the next pass may well succeed
    sender_pass_while_waiting(writer)
    with pytest.raises(StoreError, match="events: "):
        writer.pace()
    assert ingester.attempts == 2  # one more pass of the sender, none of the producer


def test_pace_waits_while_the_sender_drains_the_queue(monkeypatch):
    sent = []
    writer = KustoWriter(SimpleNamespace(ingest_lines=lambda table, lines: sent.append(len(lines))),
                         node_id="n1", max_rows=4)
    writer.sender_running = True
    writer.append("events", [event(1), event(2)])
    sender_pass_while_waiting(writer)
    writer.pace()
    assert sent == [2]


def test_pace_says_the_store_does_not_keep_up_when_the_queue_does_not_drain():
    writer = KustoWriter(Unreachable(), node_id="n1", max_rows=4)
    writer.sender_running = True
    writer.append("events", [event(1)])
    writer.pace(wait=0)  # not crowded: no wait
    writer.append("events", [event(2)])
    with pytest.raises(StoreError, match="does not take rows"):
        writer.pace(wait=0)


def test_without_a_sender_thread_pace_still_sends_the_crowded_queue(monkeypatch):
    monkeypatch.setattr(C.time, "sleep", lambda _s: None)
    sent = []
    writer = KustoWriter(SimpleNamespace(ingest_lines=lambda table, lines: sent.append(len(lines))),
                         node_id="n1", max_rows=4)
    writer.append("events", [event(1), event(2)])
    writer.pace()
    assert sent == [2]


def test_the_history_loop_marks_its_writer_as_sent_by_a_thread_of_its_own():
    class Stop:
        def wait(self, _interval):
            assert writer.sender_running is True
            return True

    writer = KustoWriter(Unreachable(), node_id="n1")
    store = SimpleNamespace(session_facts=SimpleNamespace(save=lambda: None),
                            collection_status=SimpleNamespace(save=lambda: None))
    run_history_loop(Stop(), writer, store)
    assert writer.sender_running is False


def test_a_tool_row_refused_by_pacing_does_not_stop_the_reader_for_good():
    class Pacing:
        refuse = True

        def record(self, rows):
            if self.refuse:
                raise StoreError("tool_invocations: no answer")  # the row is queued; pacing refused more
            return len(rows)

    tool_calls = Pacing()
    buffer = FactBuffer(SimpleNamespace(), tool_calls=tool_calls)
    buffer.add_tool(ToolInvocationRow(ts=100, session_id="s", tool_name="Bash"))
    assert buffer.write_error is not None and len(buffer) == 0
    tool_calls.refuse = False
    # TranscriptUsageIngester.poll begins with this when its last poll stopped for a refused row; the
    # reader reads on only once the error is cleared.
    buffer.flush()
    assert buffer.write_error is None
