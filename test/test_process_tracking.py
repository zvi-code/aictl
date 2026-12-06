# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""Tests for WAL-safe SQLite reading, cross-tool todo/status tracking, and /api/v2/*/process routes."""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path
from typing import Any
from unittest.mock import Mock

from aictl.dashboard.process_view import build_session_process
from aictl.dashboard.v2_routes import V2_ROUTE_MAP, handle_v2_get
from aictl.ingesters._common import open_readonly_snapshot
from aictl.ingesters.v2 import (
    ClaudeSessionReader,
    CodexSessionReader,
    CopilotSessionReader,
    MemoryV2Sink,
    VSCodeSessionReader,
)
from aictl.ingesters.v2.backfill import _mtime
from aictl.ingesters.v2.process_tracking import parse_sql_todo_call, parse_tool_todo_call
from aictl.stores.kusto.v2.queries import QUERIES_V2


def _write_jsonl(path: Path, records: list[dict[str, Any]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("\n".join(json.dumps(r) for r in records) + "\n", encoding="utf-8")


def test_open_readonly_snapshot_reads_uncommitted_wal_without_touching_source(tmp_path: Path) -> None:
    db_path = tmp_path / "session.db"
    writer = sqlite3.connect(str(db_path))
    writer.execute("PRAGMA journal_mode=WAL")
    writer.execute("PRAGMA wal_autocheckpoint=0")
    writer.execute(
        "CREATE TABLE todos (id TEXT PRIMARY KEY, title TEXT, description TEXT, status TEXT, created_at TEXT, updated_at TEXT)"
    )
    writer.commit()
    # Keep a read lock open on a second connection so SQLite cannot checkpoint WAL back to main DB
    writer.execute(
        "INSERT INTO todos VALUES ('t1', 'Live WAL task', 'Only in WAL frame', 'in_progress', '2026-12-06T10:00:00Z', '2026-12-06T10:01:00Z')"
    )
    writer.commit()

    wal_path = Path(f"{db_path}-wal")
    assert wal_path.is_file() and wal_path.stat().st_size > 0
    before_files = sorted(p.name for p in tmp_path.iterdir())

    try:
        with open_readonly_snapshot(db_path, "test-wal") as conn:
            assert conn is not None
            rows = conn.execute("SELECT id, title, description, status FROM todos").fetchall()
        assert rows == [("t1", "Live WAL task", "Only in WAL frame", "in_progress")]
        # Source directory untouched (no extra files left behind)
        assert sorted(p.name for p in tmp_path.iterdir()) == before_files
    finally:
        writer.close()


def test_parse_sql_todo_call_handles_multi_row_insert_deps_and_updates() -> None:
    sql_insert = """
INSERT INTO todos (id, title, description, status) VALUES
  ('p2-inspect-users-repo', 'Inspecting local repo', 'Check git status/branch in C:\\\\Kusto', 'in_progress'),
  ('p2-stage-tools', 'Staging tools', 'Stage self-contained tools under users/zvi', 'pending'),
  ('p2-dogfood-verify', 'Dogfooding staged tools', 'Run offline checks', 'pending');
INSERT INTO todo_deps (todo_id, depends_on) VALUES
  ('p2-stage-tools', 'p2-inspect-users-repo'),
  ('p2-dogfood-verify', 'p2-stage-tools');
"""
    parsed = parse_sql_todo_call(sql_insert)
    assert parsed is not None
    assert parsed["op"] == "mixed"
    assert [a["id"] for a in parsed["added"]] == ["p2-inspect-users-repo", "p2-stage-tools", "p2-dogfood-verify"]
    assert parsed["added"][0]["description"] == "Check git status/branch in C:\\\\Kusto"
    assert parsed["added"][0]["status"] == "in_progress"
    assert parsed["deps_added"] == [
        ["p2-stage-tools", "p2-inspect-users-repo"],
        ["p2-dogfood-verify", "p2-stage-tools"],
    ]
    assert "+3 todos" in parsed["summary"] and "+2 deps" in parsed["summary"]

    upd = parse_sql_todo_call(
        "UPDATE todos SET status = 'done', updated_at = datetime('now') WHERE id IN ('p2-inspect-users-repo', 'p2-stage-tools');"
    )
    assert upd is not None
    assert upd["op"] == "update"
    assert upd["status"] == "done"
    assert upd["todo_ids"] == ["p2-inspect-users-repo", "p2-stage-tools"]
    assert "2 todos -> done" in upd["summary"]

    # Read-only SELECT queries are ignored
    assert parse_sql_todo_call("SELECT * FROM todos WHERE status = 'pending'") is None


def test_copilot_session_preserves_descriptions_transitions_and_wal(tmp_path: Path) -> None:
    sid = "11111111-2222-3333-4444-555555555555"
    sdir = tmp_path / sid
    sdir.mkdir()
    _write_jsonl(
        sdir / "events.jsonl",
        [
            {"type": "session.start", "timestamp": "2026-12-06T10:00:00Z", "data": {"sessionId": sid}},
            {
                "type": "tool.execution_start",
                "timestamp": "2026-12-06T10:00:05Z",
                "data": {
                    "toolCallId": "tc-1",
                    "toolName": "sql",
                    "arguments": {
                        "query": "INSERT INTO todos (id, title, description, status) VALUES ('step-1', 'Step One', 'Initial scope', 'in_progress'), ('step-2', 'Step Two', 'Depends on 1', 'pending'); INSERT INTO todo_deps VALUES ('step-2', 'step-1');",
                    },
                },
            },
            {
                "type": "tool.execution_complete",
                "timestamp": "2026-12-06T10:00:06Z",
                "data": {"toolCallId": "tc-1", "toolName": "sql", "success": True, "result": {"content": "Executed 2 statement(s)"}},
            },
            {
                "type": "tool.execution_start",
                "timestamp": "2026-12-06T10:01:06Z",
                "data": {
                    "toolCallId": "tc-2",
                    "toolName": "sql",
                    "arguments": {"query": "UPDATE todos SET status = 'done' WHERE id = 'step-1'; UPDATE todos SET status = 'blocked' WHERE id = 'step-2';"},
                },
            },
            {
                "type": "tool.execution_complete",
                "timestamp": "2026-12-06T10:01:06Z",
                "data": {"toolCallId": "tc-2", "toolName": "sql", "success": True, "result": {"content": "Executed 2 statement(s)"}},
            },
            {
                "type": "session.plan_changed",
                "timestamp": "2026-12-06T10:01:10Z",
                "data": {"operation": "update"},
            },
        ],
    )

    # Create WAL-backed session.db with rich descriptions
    db_path = sdir / "session.db"
    conn = sqlite3.connect(str(db_path))
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("CREATE TABLE todos (id TEXT PRIMARY KEY, title TEXT, description TEXT, status TEXT, created_at TEXT, updated_at TEXT)")
    conn.execute("CREATE TABLE todo_deps (todo_id TEXT, depends_on TEXT)")
    conn.execute("INSERT INTO todos VALUES ('step-1', 'Step One', 'Verified baseline', 'done', '2026-12-06T10:00:06Z', '2026-12-06T10:01:06Z')")
    conn.execute("INSERT INTO todos VALUES ('step-2', 'Step Two', 'Waiting on NuGet auth', 'blocked', '2026-12-06T10:00:06Z', '2026-12-06T10:01:06Z')")
    conn.execute("INSERT INTO todo_deps VALUES ('step-2', 'step-1')")
    conn.commit()

    try:
        # _mtime must observe session.db / WAL updates
        assert _mtime("copilot", sdir) >= db_path.stat().st_mtime

        sink = MemoryV2Sink(keep_text=True)
        CopilotSessionReader(sink).read_session_dir(sdir)

        digests = [r for r in sink.rows("session_digests") if r["kind"] == "todos"]
        assert len(digests) == 1
        st = digests[0]["structured"]
        assert (st["total"], st["completed"], st["blocked"], st["in_progress"]) == (2, 1, 1, 0)
        assert st["by_status"] == {"done": 1, "blocked": 1}
        assert st["deps"] == [["step-2", "step-1"]]
        by_id = {it["id"]: it for it in st["items"]}
        assert by_id["step-2"]["description"] == "Waiting on NuGet auth"
        assert by_id["step-1"]["active_ms"] == 60_000.0
        assert len(st["transitions"]) == 2
        assert "[!] Step Two" in (digests[0]["preview"] or "")

        sess = sink.rows("sessions")[0]
        assert (sess["todos_total"], sess["todos_completed"]) == (2, 1)
        assert sess["ext"]["todos"]["blocked"] == 1
        assert sess["ext"]["todos"]["blocked_title"] == "Step Two"

        timeline_kinds = {r["kind"] for r in sink.rows("session_timeline")}
        assert "todo" in timeline_kinds
        assert "plan" in timeline_kinds

        # Metadata-only mode omits description and preview
        meta_sink = MemoryV2Sink(keep_text=False)
        CopilotSessionReader(meta_sink).read_session_dir(sdir)
        meta_digest = [r for r in meta_sink.rows("session_digests") if r["kind"] == "todos"][0]
        assert meta_digest["preview"] is None
        assert all("description" not in it for it in meta_digest["structured"]["items"])
    finally:
        conn.close()


def test_cross_tool_todos_claude_codex_and_vscode(tmp_path: Path) -> None:
    # 1. Claude Code TodoWrite + TaskCreate + TaskUpdate
    cl_file = tmp_path / "aaaaaaaa-1111-2222-3333-444444444444.jsonl"
    _write_jsonl(
        cl_file,
        [
            {
                "type": "assistant",
                "timestamp": "2026-12-06T11:00:00Z",
                "sessionId": "aaaaaaaa-1111-2222-3333-444444444444",
                "message": {
                    "id": "m1",
                    "model": "claude-sonnet-4-5",
                    "content": [
                        {
                            "type": "tool_use",
                            "id": "tu-1",
                            "name": "TodoWrite",
                            "input": {
                                "todos": [
                                    {"id": "c1", "content": "Read tests", "status": "completed"},
                                    {"id": "c2", "content": "Patch bug", "status": "in_progress"},
                                ]
                            },
                        }
                    ],
                },
            },
            {
                "type": "user",
                "timestamp": "2026-12-06T11:00:01Z",
                "sessionId": "aaaaaaaa-1111-2222-3333-444444444444",
                "message": {"content": [{"type": "tool_result", "tool_use_id": "tu-1", "content": "ok"}]},
            },
        ],
    )
    cl_sink = MemoryV2Sink()
    ClaudeSessionReader(cl_sink).read_session_file(cl_file)
    cl_sess = cl_sink.rows("sessions")[0]
    assert (cl_sess["todos_total"], cl_sess["todos_completed"]) == (2, 1)
    assert cl_sess["ext"]["todos"]["current_title"] == "Patch bug"

    # 2. Codex CLI update_plan
    cdx_file = tmp_path / "rollout-2026-12-06-bbbbbbbb-1111-2222-3333-444444444444.jsonl"
    _write_jsonl(
        cdx_file,
        [
            {"type": "session_meta", "timestamp": "2026-12-06T12:00:00Z", "payload": {"id": "bbbbbbbb-1111-2222-3333-444444444444"}},
            {
                "type": "response_item",
                "timestamp": "2026-12-06T12:00:01Z",
                "payload": {
                    "type": "function_call",
                    "call_id": "cdx-1",
                    "name": "update_plan",
                    "arguments": json.dumps({"plan": [{"step": "Inspect parser", "status": "completed"}, {"step": "Run pytest", "status": "in_progress"}]}),
                },
            },
            {"type": "response_item", "timestamp": "2026-12-06T12:00:02Z", "payload": {"type": "function_call_output", "call_id": "cdx-1", "output": "Plan updated"}},
        ],
    )
    cdx_sink = MemoryV2Sink()
    CodexSessionReader(cdx_sink).read_rollout_file(cdx_file)
    cdx_sess = cdx_sink.rows("sessions")[0]
    assert (cdx_sess["todos_total"], cdx_sess["todos_completed"]) == (2, 1)

    # 3. VS Code manage_todo_list
    vsc_file = tmp_path / "cccccccc-1111-2222-3333-444444444444.jsonl"
    _write_jsonl(
        vsc_file,
        [
            {
                "kind": 0,
                "v": {
                    "sessionId": "cccccccc-1111-2222-3333-444444444444",
                    "creationDate": 1796550000000,
                    "requests": [
                        {
                            "requestId": "req-1",
                            "timestamp": 1796550001000,
                            "message": {"text": "Implement feature"},
                            "response": [
                                {
                                    "kind": "toolInvocationSerialized",
                                    "toolCallId": "vtc-1",
                                    "toolId": "manage_todo_list",
                                    "toolSpecificData": {
                                        "todoList": [
                                            {"id": "v1", "title": "Add model", "status": "completed"},
                                            {"id": "v2", "title": "Add UI", "status": "not-started"},
                                        ]
                                    },
                                }
                            ],
                        }
                    ],
                },
            }
        ],
    )
    vsc_sink = MemoryV2Sink()
    VSCodeSessionReader(vsc_sink).read_chat_session_file(vsc_file)
    vsc_sess = vsc_sink.rows("sessions")[0]
    assert (vsc_sess["todos_total"], vsc_sess["todos_completed"]) == (2, 1)

    # 4. Copilot legacy update_todo markdown parser
    md_parsed = parse_tool_todo_call("update_todo", {"todos": "- [x] Done step\n- [ ] BLOCKED: Clean clone needed\n- [ ] Next step"})
    assert md_parsed is not None
    assert [i["status"] for i in md_parsed["items"]] == ["done", "blocked", "pending"]


def test_session_process_reconstructs_historical_descriptions_and_dag() -> None:
    # Historical session.db digest lacked descriptions & transitions, but sql tool_io_text has them.
    raw_rows = [
        {
            "row_type": "summary",
            "node_id": "node-a",
            "session_id": "sess-hist",
            "tool": "copilot-cli",
            "title": "Historical session",
            "repository": "zvi-code/aictl",
            "todos_total": 2,
            "todos_completed": 1,
            "task_complete": True,
        },
        {
            "row_type": "digest",
            "node_id": "node-a",
            "session_id": "sess-hist",
            "kind": "todos",
            "seq": 0,
            "ts": 1020.0,
            "title": "Todos (1/2 done)",
            "structured": {
                "total": 2,
                "completed": 1,
                "items": [
                    {"id": "a", "title": "First", "status": "done", "created_at": "2026-12-06T10:00:00Z", "updated_at": "2026-12-06T10:01:00Z"},
                    {"id": "b", "title": "Second", "status": "blocked", "created_at": "2026-12-06T10:00:00Z", "updated_at": "2026-12-06T10:02:00Z"},
                ],
                "deps": [["b", "a"]],
            },
        },
        {
            "row_type": "todo_call",
            "node_id": "node-a",
            "session_id": "sess-hist",
            "ts": 1000.0,
            "completed_at": 1001.0,
            "tool_call_id": "tc-1",
            "tool_name": "sql",
            "is_error": False,
            "input": {
                "query": "INSERT INTO todos (id, title, description, status) VALUES ('a', 'First', 'Backfilled desc A', 'in_progress'), ('b', 'Second', 'Blocked by env var', 'pending');",
            },
        },
        {
            "row_type": "todo_call",
            "node_id": "node-a",
            "session_id": "sess-hist",
            "ts": 1061.0,
            "completed_at": 1061.0,
            "tool_call_id": "tc-2",
            "tool_name": "sql",
            "is_error": False,
            "input": {"query": "UPDATE todos SET status = 'done' WHERE id = 'a'; UPDATE todos SET status = 'blocked' WHERE id = 'b';"},
        },
    ]

    docs = build_session_process(raw_rows, keep_text=True)
    assert len(docs) == 1
    doc = docs[0]
    todos = doc["todos"]
    by_id = {it["id"]: it for it in todos["items"]}
    assert by_id["a"]["description"] == "Backfilled desc A"
    assert by_id["a"]["depth"] == 0
    assert by_id["a"]["blocks"] == ["b"]
    assert by_id["a"]["active_ms"] == 60_000.0
    assert by_id["b"]["description"] == "Blocked by env var"
    assert by_id["b"]["depth"] == 1
    assert by_id["b"]["depends_on"] == ["a"]
    assert len(todos["transitions"]) == 2
    assert len(doc["milestones"]) == 2

    # Route contract checks
    assert V2_ROUTE_MAP["/api/v2/session/process"] == "session.process"
    assert V2_ROUTE_MAP["/api/v2/insights/process"] == "analytics.process"
    assert "session.process" in QUERIES_V2 and "analytics.process" in QUERIES_V2

    reader = Mock()
    reader.query_view.return_value = raw_rows
    status, body = handle_v2_get("/api/v2/session/process", "session_id=sess-hist", reader)
    assert status == 200
    payload = json.loads(body)
    assert payload["view"] == "session.process"
    assert payload["count"] == 1
    assert payload["rows"][0]["todos"]["blocked"] == 1
    assert handle_v2_get("/api/v2/session/process", "", reader)[0] == 400
