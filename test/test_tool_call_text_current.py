# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""The retained text of a tool call (tool_invocations_text) is read through its current view, by session and
hour, never as the whole table; and a call is written again only when what is stored of it changed.

Before layout 14 a text row had no session or time, so each view that joined it read all ~2.25 M rows (~4.6
versions a call), and each record of a call (its tool_use, its result, its hook and telemetry records) wrote
a version of the call and of its text whether or not anything changed."""

from __future__ import annotations

import re
import time
from pathlib import Path

from aictl.records import ToolInvocationRow
from aictl.stores.kusto.current import CURRENT_TABLES
from aictl.stores.kusto.tables import TABLES
from aictl.stores.testing import MemoryWriter
from aictl.tool_calls import ToolCalls

NOW = time.time()
QUERIES = Path(__file__).resolve().parents[1] / "src" / "aictl" / "stores" / "kusto" / "queries"


def call(event="t1", **kw):
    # One key for every record of the call, as the readers give it (the transcript's and the hook's alike).
    fields = dict(ts=NOW, session_id="s1", tool="claude-code", tool_name="Bash", input={"command": "pytest -q"},
                  source="transcript", source_event_id=event, project_path="/w", dedup_key=f"k-{event}")
    return ToolInvocationRow(**(fields | kw))


def writes(writer, table):
    return [row for op, name, rows in writer.operations if name == table and op == "upsert" for row in rows]


def test_a_text_row_carries_its_calls_session_and_time():
    writer = MemoryWriter()
    ToolCalls(writer, keeps_text=lambda: True).record([call()])
    (stored,) = writes(writer, "tool_invocations")
    (text,) = writes(writer, "tool_invocations_text")
    assert text["session_id"] == stored["session_id"] == "s1"
    assert text["ts"] == stored["ts"] == NOW
    assert {"session_id", "ts"} <= {name for name, _kind in TABLES["tool_invocations_text"].columns}
    assert CURRENT_TABLES["tool_invocations_text"] == "ts"


def test_an_unchanged_call_is_not_written_again():
    writer = MemoryWriter()
    calls = ToolCalls(writer, keeps_text=lambda: True)
    calls.record([call()])
    calls.record([call()])
    assert len(writes(writer, "tool_invocations")) == 1
    assert len(writes(writer, "tool_invocations_text")) == 1


def test_a_call_read_twice_in_one_batch_is_written_once_as_it_ends():
    writer = MemoryWriter()
    ToolCalls(writer, keeps_text=lambda: True).record([
        call(),
        call(duration_ms=1200.0, is_error=1, exit_code=2, result_summary="1 failed", output_bytes=40),
    ])
    (stored,) = writes(writer, "tool_invocations")
    (text,) = writes(writer, "tool_invocations_text")
    assert (stored["duration_ms"], stored["is_error"], stored["exit_code"], stored["output_bytes"]) == (1200.0, 1, 2, 40)
    assert text["result_summary"] == "1 failed"


def test_a_field_that_changes_is_written():
    writer = MemoryWriter()
    calls = ToolCalls(writer, keeps_text=lambda: True)
    calls.record([call()])
    calls.record([call(duration_ms=900.0, is_error=1, result_summary="boom")])
    first, second = writes(writer, "tool_invocations")
    assert not first["duration_ms"] and not first["is_error"]
    assert (second["duration_ms"], second["is_error"]) == (900.0, 1)
    assert [text["result_summary"] for text in writes(writer, "tool_invocations_text")] == ["", "boom"]


def test_a_hook_record_of_a_call_the_transcript_holds_writes_no_new_text():
    writer = MemoryWriter()
    calls = ToolCalls(writer, keeps_text=lambda: True)
    calls.record([call(result_summary="ok")])
    calls.record([call(source="hook", input='{"command":"pytest -q"}', target="pytest")])
    assert len(writes(writer, "tool_invocations_text")) == 1


def test_a_project_change_in_one_batch_deletes_only_what_was_stored():
    writer = MemoryWriter()
    calls = ToolCalls(writer, keeps_text=lambda: True)
    # Written under /w, then moved to /x within one batch: one tombstone of /w, one row under /x.
    calls.record([call()])
    calls.record([call(project_path="/x"), call(project_path="/x", duration_ms=5.0)])
    deletes = [row for op, name, rows in writer.operations if name == "tool_invocations" and op == "delete" for row in rows]
    assert [row["project"] for row in deletes] == ["/w"]
    assert [row["project"] for row in writes(writer, "tool_invocations")] == ["/w", "/x"]
    # Never written before the move: nothing to delete.
    fresh = MemoryWriter()
    ToolCalls(fresh, keeps_text=lambda: True).record([call(event="t2"), call(event="t2", project_path="/y")])
    assert not [op for op, name, _rows in fresh.operations if op == "delete"]


_COMMENT = re.compile(r"//[^\n]*")


def test_no_view_reads_the_text_table_without_a_session_filter():
    """Each read of call text is of the current view, filtered by session before its rows are reduced: the
    whole text table (~2.25 M rows) is never scanned by a view."""
    readers = []
    for path in sorted(QUERIES.glob("*.kql")):
        code = _COMMENT.sub("", path.read_text())
        for match in re.finditer(r"\btool_invocations_text\w*", code):
            assert match.group(0) == "tool_invocations_text_current", f"{path.name} reads {match.group(0)}"
            # The statement from the read to the reduction of its rows filters by session_id.
            rest = code[match.end():]
            end = re.search(r"invoke\s+current_rows", rest)
            assert end, f"{path.name}: the text rows are reduced with current_rows/current_rows_around"
            assert re.search(r"\bsession_id\s*(==|in\b)", rest[: end.start()]), (
                f"{path.name}: the text is read for sessions (where session_id ...) before its rows are reduced")
            readers.append(path.stem)
    assert {"tools.detail", "board.agents", "tools.activity_rows"} <= set(readers)
