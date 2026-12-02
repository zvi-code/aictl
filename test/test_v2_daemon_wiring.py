# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""End-to-end strict Layout 15 verification for all W2 daemon, ops, and ingester writers."""

from __future__ import annotations

import json
import sqlite3
import time
from pathlib import Path
from typing import Any

from aictl.collection_status import CollectionStatus, DatapointCatalog
from aictl.dashboard.ingester_runner import V2IngesterRunner
from aictl.dashboard.models import DashboardSnapshot
from aictl.file_inventory import FileInventory
from aictl.index_breakdown import publish as publish_index_breakdown
from aictl.ingesters.v2 import CursorSessionReader, KustoV2Sink
from aictl.investigations import storage as inv_storage
from aictl.node_status import NodeStatus
from aictl.orchestrator import SnapshotPersistence
from aictl.session_evidence import SessionEvidence
from aictl.session_facts import SessionFacts
from aictl.settings_publication import SettingsPublisher, node_settings
from aictl.sink import SampleSink
from aictl.state_file import StateFile
from aictl.stores import Store
from aictl.stores.kusto.writer import KustoWriter


class _RecordingIngester:
    def __init__(self) -> None:
        self.rows: dict[str, list[dict[str, Any]]] = {}

    def ingest(self, table: str, rows: list[dict[str, Any]]) -> None:
        self.rows.setdefault(table, []).extend(rows)

    def ingest_lines(self, table: str, lines: list[str]) -> None:
        self.rows.setdefault(table, []).extend(json.loads(line) for line in lines)


def _strict_writer() -> tuple[KustoWriter, _RecordingIngester]:
    ing = _RecordingIngester()
    # sanitize=False ensures EVERY emitted row strictly conforms to Layout 15 TABLES!
    return KustoWriter(ing, node_id="test-node", sanitize=False), ing


def test_cursor_v2_reader_emits_strict_rows(tmp_path: Path) -> None:
    db = tmp_path / "conversations.db"
    conn = sqlite3.connect(db)
    conn.execute("CREATE TABLE conversations (id TEXT, workspace_path TEXT, created_at REAL)")
    conn.execute("CREATE TABLE messages (id INTEGER PRIMARY KEY, conversation_id TEXT, role TEXT, content TEXT, created_at REAL)")
    now = 1_760_000_000.0
    conn.execute("INSERT INTO conversations VALUES ('c1', '/repo/demo', ?)", (now,))
    conn.execute("INSERT INTO messages VALUES (1, 'c1', 'user', 'Fix the bug', ?)", (now + 1,))
    conn.execute("INSERT INTO messages VALUES (2, 'c1', 'assistant', 'Fixed it.', ?)", (now + 2,))
    conn.commit()
    conn.close()

    writer, ing = _strict_writer()
    sink = KustoV2Sink(writer, keep_text=True)
    count, high = CursorSessionReader(sink).read_db(db)
    writer.flush()

    assert count == 2
    assert high == 2
    assert len(ing.rows["sessions"]) == 1
    assert ing.rows["sessions"][0]["session_id"] == "cursor:c1"
    assert len(ing.rows["session_messages"]) == 2
    assert ing.rows["session_messages"][0]["role"] == "user"


def test_v2_ingester_runner_auto_backfill_and_incremental(tmp_path: Path) -> None:
    writer, ing = _strict_writer()
    cp = tmp_path / "v2_backfill_state.json"
    runner = V2IngesterRunner(
        writer,
        checkpoint_path=cp,
        since_days=1.0,
        tools=frozenset({"cursor"}),
    )
    assert not cp.exists()
    inserted = runner.poll()
    assert inserted == 0
    assert cp.is_file()
    assert runner.last_summary is not None


def test_file_inventory_writes_layout15_workspace_files(tmp_path: Path) -> None:
    writer, ing = _strict_writer()
    sample = tmp_path / "AGENTS.md"
    sample.write_text("# Instructions\nKeep things clean.\n", encoding="utf-8")
    inv = FileInventory(
        writer,
        StateFile(tmp_path / "fi.json"),
        keeps_text=lambda: True,
        sensitive=lambda p: False,
    )
    now = 1_760_000_000.0
    stats = inv.sync(
        [{
            "path": str(sample),
            "tool": "copilot-cli",
            "category": "instructions",
            "scope": "project",
            "mtime": now,
            "size_bytes": sample.stat().st_size,
            "tokens": 12,
            "meta": {"sent_to_llm": "yes"},
            "project_path": str(tmp_path),
        }],
        now=now,
    )
    writer.flush()
    assert stats["added"] == 1
    assert len(ing.rows["workspace_files"]) == 1
    assert len(ing.rows["workspace_file_versions"]) == 1
    assert len(ing.rows["content_blobs"]) == 1


def test_ops_writers_strict_layout15(tmp_path: Path) -> None:
    writer, ing = _strict_writer()
    now = time.time()

    # CollectionStatus -> data_quality_status
    cs = CollectionStatus(writer, StateFile(tmp_path / "cs.json"))
    cs.record_data_quality("ingester:v2", "degraded", kind="ingester", severity="warning", message="1 err", detail={"n": 1}, ts=now)
    cs.record_data_quality("ingester:v2", "ok", kind="ingester", severity="info", message="ok", detail={"n": 0}, ts=now + 1)

    # DatapointCatalog -> hash-gated datapoint_catalog
    cat = DatapointCatalog(writer, StateFile(tmp_path / "cat.json"))
    first_n = cat.sync()
    second_n = cat.sync()
    assert first_n > 0
    assert second_n == 0

    # SettingsPublisher -> tool_config_snapshots
    pub = SettingsPublisher(writer)
    wrote = pub.publish([{"tool": "copilot-cli", "model": "gpt-5", "sections": [], "env_vars": []}], "/repo/demo", now)
    assert wrote is True
    assert pub.publish([{"tool": "copilot-cli", "model": "gpt-5", "sections": [], "env_vars": []}], "/repo/demo", now + 1) is False

    # NodeStatus -> node_heartbeats
    ns = NodeStatus(Store(writer=writer), ingesters=lambda: {}, writer=writer, node_id="test-node")
    assert ns.publish(now, force=True) is True

    # index_breakdown -> index_breakdowns
    publish_index_breakdown(writer, {"node_id": "test-node", "origin": "live", "computed_at": now, "tools": [], "projects": []})

    # SampleSink -> runtime_metrics (drops otel.* duplicates)
    sink = SampleSink(history_store=Store(writer=writer))
    sink.emit_batch([
        ("aictl.discovery.files", 42.0, {"tool": "copilot-cli"}),
        ("otel.gen_ai.tokens", 100.0, {"tool": "claude-code"}),
    ], ts=now)

    # SnapshotPersistence -> system_snapshots, process_snapshots, runtime_events, workspace_file_changes, git_head_moves, live_inflight, session_processes
    persist = SnapshotPersistence(writer=writer, catalog=cat)
    snap = DashboardSnapshot(
        timestamp=now,
        root="/repo/demo",
        tools=[],
        agent_memory=[],
        mcp_detail=[],
        live_monitor={},
        tool_telemetry=[],
        tool_configs=[],
        events=[
            {"ts": now, "tool": "copilot-cli", "kind": "file_modified", "detail": {"path": "src/a.py", "project_path": "/repo/demo", "change": "modified", "session_id": "s1"}},
            {"ts": now, "tool": "copilot-cli", "kind": "git_head", "detail": {"project_path": "/repo/demo", "action": "commit", "old": "aaa", "new": "bbb", "message": "init", "session_id": "s1"}},
            {"ts": now, "tool": "copilot-cli", "kind": "session_start", "detail": {"session_id": "s1", "pid": 12345, "cwd": "/repo/demo"}},
        ],
    )
    persist.persist(snap, [("copilot-cli", 12.5, 250.0, 1000, 0.0)])

    # SessionEvidence -> session_artifacts, session_folders, session_commits
    ev = SessionEvidence(SessionFacts(writer))
    ev.replace_session_artifacts("s1", "copilot-cli", "/tmp/s1", "sig1", [("plan.md", "root", 128, now)], 1, 128)
    ev.publish_commits("s1", "/repo/demo", [{"sha": "abc123", "ts": now, "tool": "copilot-cli", "subject": "feat"}])

    # investigations.storage -> investigations, investigation_sections, investigation_items
    hdr = {"investigation_id": "inv-1", "session_id": "s1", "tool": "copilot-cli", "project_path": "/repo/demo", "status": "done", "started_at": now}
    inv_storage.write_header(writer, hdr)
    inv_storage.write_section(writer, hdr, {"section": "overview", "status": "done", "computed_at": now, "items": 1, "data": {"ok": True}}, [{"kind": "note", "ts": now, "name": "n1", "detail": {}}])

    writer.flush()

    assert len(ing.rows["data_quality_status"]) == 2
    assert len(ing.rows["datapoint_catalog"]) == first_n
    assert len(ing.rows["tool_config_snapshots"]) == 1
    assert node_settings(ing.rows["tool_config_snapshots"])[0]["tool_configs"][0]["tool"] == "copilot-cli"
    assert len(ing.rows["node_heartbeats"]) == 1
    assert len(ing.rows["index_breakdowns"]) == 1
    assert len(ing.rows["runtime_metrics"]) == 1
    assert ing.rows["runtime_metrics"][0]["metric"] == "aictl.discovery.files"
    assert len(ing.rows["system_snapshots"]) == 1
    assert len(ing.rows["process_snapshots"]) == 1
    assert len(ing.rows["runtime_events"]) == 3
    assert len(ing.rows["workspace_file_changes"]) == 1
    assert len(ing.rows["git_head_moves"]) == 1
    assert len(ing.rows["live_inflight"]) == 1
    assert len(ing.rows["session_processes"]) == 1
    assert len(ing.rows["session_artifacts"]) == 1
    assert len(ing.rows["session_folders"]) == 1
    assert len(ing.rows["session_commits"]) == 1
    assert len(ing.rows["investigations"]) == 1
    assert len(ing.rows["investigation_sections"]) == 1
    assert len(ing.rows["investigation_items"]) == 1
