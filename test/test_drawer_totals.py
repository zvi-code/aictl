"""The session drawer's figures of long sessions: whole-session counts past the lists of 200 rows, the Artifacts
folder table of every artifact, conversation items that fit their part, and the Events tab's pages."""

from __future__ import annotations

import json

from aictl.dashboard import session_details, session_record
from aictl.dashboard.projection_utils import MAX_DETAIL_ROWS
from aictl.dashboard.projections.history import EVENT_PAGE_ROWS, HistoryScope, scoped_records
from aictl.stores.base import ReadResult
from aictl.stores.testing import FixtureReader


def _detail(**totals):
    return {
        "turns": [{"ts": float(i)} for i in range(MAX_DETAIL_ROWS)],
        "errors": [{"ts": float(i), "key": "k"} for i in range(MAX_DETAIL_ROWS)],
        "files": [{"path": f"/p/f{i}.py"} for i in range(MAX_DETAIL_ROWS)],
        "memory_changes": [{"path": "/p/f0.py"}, {"path": "/home/u/.claude/CLAUDE.md"}],
        "checkpoints": [],
        "totals": {"turns": 1068, "tool_failures": 377, "request_errors": 17, "changed_files": 513,
                   "lines_added": 56_522, "lines_removed": 6_169} | totals,
    }


def test_tab_numbers_of_a_long_session_are_its_totals_not_the_rows_listed():
    """The tabs said "Changes 200" and "Failures and loops 200" (377 failed tool calls and 17 failed requests) and
    Turns stopped at 200: each list stops at MAX_DETAIL_ROWS, and the numbers counted the list."""
    counts = session_details.detail_counts(_detail())
    assert counts["turns"] == 1068
    assert counts["errors"] == 377 + 17
    # The listed files, and the memory file not among them.
    assert counts["changes"] == 513 + 1


def test_without_totals_the_numbers_count_the_lists():
    detail = _detail()
    del detail["totals"]
    counts = session_details.detail_counts(detail)
    assert counts["turns"] == counts["errors"] == MAX_DETAIL_ROWS
    assert counts["changes"] == MAX_DETAIL_ROWS + 1


def test_a_short_session_counts_its_changed_files_once():
    detail = _detail(changed_files=3)
    detail["files"] = [{"path": "/p/a"}, {"path": "/p/b"}, {"path": "/p/f0.py"}]
    assert session_details.detail_counts(detail)["changes"] == 4


def test_a_subagent_has_no_file_totals_of_its_own():
    rows = [{"turns": 3, "tool_failures": 1, "request_errors": 0, "changed_files": 9, "lines_added": 5, "lines_removed": 2}]
    assert session_details._detail_totals(rows, root=False) == {
        "turns": 3, "tool_failures": 1, "request_errors": 0, "changed_files": None, "lines_added": None, "lines_removed": None}
    assert session_details._detail_totals(rows, root=True)["changed_files"] == 9
    assert session_details._detail_totals([], root=True) is None


def test_the_artifacts_folder_table_is_of_every_artifact_not_the_listed():
    """The folder table was built from the 200 listed of 4,789 artifacts: 2.3 MB shown of 47.7 MB."""
    index = [("s", f"/home/u/.claude/s/{folder}/f{i}.txt", folder, 1000, 1_700_000_000.0 + i)
             for i, folder in enumerate(["tool-results"] * 3000 + ["subagents"] * 1500 + [""] * 200)]
    folder_rows = [("s", 4789, 47_700_000)]
    found = session_record._merge_artifacts(index, folder_rows, [], "/p")
    listed, total, size = session_record._listed_artifacts(*found)
    folders = session_record.artifact_folders(*found)
    assert len(listed) == MAX_DETAIL_ROWS and total == 4789
    by_folder = {group["folder"]: group for group in folders}
    assert by_folder["tool-results"]["count"] == 3000 and by_folder["tool-results"]["bytes"] == 3_000_000
    assert by_folder["subagents"]["count"] == 1500 and by_folder[""]["count"] == 200
    # The files the folder index counts past the rows it holds: one row with the bytes they leave.
    assert by_folder[None] == {"folder": None, "count": 89, "bytes": 47_700_000 - 4_700_000, "first": None, "last": None}
    assert sum(group["count"] for group in folders) == total
    assert sum(group["bytes"] or 0 for group in folders) == size == 47_700_000
    assert folders[0]["folder"] is None or folders[0]["bytes"] >= folders[1]["bytes"]


def test_a_written_file_without_a_recorded_size_is_not_zero_bytes():
    """Artifacts showed 0 B for every file the session wrote, files on disk among them: a write row with no size was
    read as 0. A size the store does not hold is None (the tab says it is not recorded); a recorded 0 stays 0."""
    index = [("s", "/home/u/.claude/s/tool-results/a.txt", "tool-results", 0, 1_700_000_000.0),
             ("s", "/home/u/.claude/s/tool-results/b.txt", "tool-results", None, 1_700_000_001.0)]
    writes = [("s", "/tmp/out.txt", 1, 1_700_000_002.0, 1_700_000_002.0, None),
              ("s", "/tmp/sized.txt", 1, 1_700_000_003.0, 1_700_000_003.0, 120)]
    found = session_record._merge_artifacts(index, [], writes, "/p")
    listed, total, size = session_record._listed_artifacts(*found)
    sizes = {row["path"]: row["size_bytes"] for row in listed}
    assert sizes == {"/home/u/.claude/s/tool-results/a.txt": 0, "/home/u/.claude/s/tool-results/b.txt": None,
                     "/tmp/out.txt": None, "/tmp/sized.txt": 120}
    assert (total, size) == (4, 120)
    folders = {group["folder"]: group["bytes"] for group in session_record.artifact_folders(*found)}
    assert folders == {"tool-results": 0, "": 120}


def test_conversation_items_never_add_up_to_more_than_the_conversation():
    """"Conversation ≈387,771" listed "Replies and tool calls ≈535,837", more than the whole 512,748-token request:
    the items add every step's growth, and the context also shrank between steps."""
    steps = [{"shares": {("Replies and tool calls", ""): 300_000.0, ("Tool results", "Read"): 100_000.0}},
             {"shares": {("Replies and tool calls", ""): 235_837.0}}]
    part, clamped = session_details._conversation_part(124_977, 512_748, steps)
    assert part["tokens"] == 387_771 and not clamped
    assert sum(item["tokens"] for item in part["items"]) <= part["tokens"] + len(part["items"])
    assert 0 < part["scaled"] < 1
    replies = next(item for item in part["items"] if item["name"] == "Replies and tool calls")
    assert replies["tokens"] < part["tokens"]


def test_conversation_items_that_fit_are_not_scaled():
    part, _ = session_details._conversation_part(100, 1100, [{"shares": {("Tool results", "Read"): 600.0}}])
    assert [item["tokens"] for item in part["items"]] == [600] and "scaled" not in part


def _events_reader(page_rows, truncated=False):
    return FixtureReader({
        "events.kinds": [{"kind": "otel:tool_result", "count": 3_000}, {"kind": "otel:api_request", "count": 1_228}],
        "events.page": lambda params: ReadResult(page_rows, truncated=truncated),
    })


def test_an_events_page_keeps_the_sequence_and_counts_every_kind():
    """In fleet scope the Sequence column showed 19-digit numbers that lost their last digits in JavaScript and the
    kind chips counted the 500 rows shown; the tool's own event.sequence was only in the detail."""
    seq = 7_312_345_678_901_234_567
    detail = json.dumps({"event.sequence": 41, "gen_ai.tool.name": "Read"})
    reader = _events_reader([{"ts": 5.0, "kind": "otel:tool_result", "tool": "claude-code", "seq": seq, "detail": detail}],
                            truncated=True)
    body = scoped_records(HistoryScope(reader, "host-a"), "s1", "events", until=9.0, kind="otel:tool_result")
    assert body["total"] == 4_228
    assert body["kinds"] == [{"kind": "otel:tool_result", "count": 3_000}, {"kind": "otel:api_request", "count": 1_228}]
    row, = body["rows"]
    assert row["seq"] == str(seq) and row["sequence"] == "41" and json.loads(row["detail"])["gen_ai.tool.name"] == "Read"
    assert body["more"] is True and body["page_rows"] == EVENT_PAGE_ROWS
    page = next(params for view, params in reader.calls if view == "events.page")
    assert page["until"] == 9.0 and page["requested_kinds"] == ["otel:tool_result"]
    assert page["requested_session"] == "s1" and page["limit"] == EVENT_PAGE_ROWS


def test_the_first_events_page_has_no_bound_and_every_kind():
    reader = _events_reader([])
    body = scoped_records(HistoryScope(reader, "host-a"), "s1", "events")
    page = next(params for view, params in reader.calls if view == "events.page")
    assert "until" not in page and "requested_kinds" not in page and body["more"] is False


def test_the_kql_tab_names_the_cluster_and_node_of_a_session_read_in_all_nodes_scope():
    """In All nodes scope the KQL tab said "Kusto not configured": the scope part read the connection settings from
    the request's stand-in store, which has no reader, not from the reader the scope reads the session with."""
    from types import SimpleNamespace

    from aictl.dashboard.history_scope import identity

    settings = SimpleNamespace(cluster="https://example.kusto.windows.net", database="aictl", node_id="serving-node")
    reader = SimpleNamespace(connection_info=lambda: settings)
    sid = identity("host-a", "s1")
    scope = session_details._session_scope(SimpleNamespace(), sid, HistoryScope(reader, None, qualified=True))
    assert scope["node_id"] == "host-a"
    assert scope["session_kql_url"] and "example.kusto.windows.net" in scope["session_kql_url"]
    assert "host-a" in scope["session_kql_url"] and "s1" in scope["session_kql_url"]
