# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""End-to-end strict Layout 15 verification for all W2 daemon, ops, and ingester writers."""

from __future__ import annotations

import json
import os
import sqlite3
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from click.testing import CliRunner

from aictl import index_breakdown
from aictl.collection_status import CollectionStatus, DatapointCatalog
from aictl.commands import admin
from aictl.dashboard.ingester_runner import IngesterHandle, V2IngesterRunner
from aictl.dashboard.models import DashboardSnapshot
from aictl.file_inventory import FileInventory
from aictl.index_breakdown import publish as publish_index_breakdown
from aictl.ingesters.v2 import CursorSessionReader, KustoV2Sink
from aictl.ingesters.v2 import backfill as bf
from aictl.investigations import storage as inv_storage
from aictl.node_status import NodeStatus, Tasks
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


@pytest.fixture
def vscode(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    user = tmp_path / "Code"
    monkeypatch.setattr(bf, "_default_vscode_user_dir", lambda: user)
    home = tmp_path / "copilot"
    monkeypatch.setattr(bf, "_default_copilot_home", lambda: home)
    folder = user / "workspaceStorage" / "workspace" / "chatSessions"
    folder.mkdir(parents=True)

    def chat(sid: str) -> Path:
        path = folder / f"{sid}.jsonl"
        path.write_text(json.dumps({"kind": 0, "v": {"sessionId": sid, "requests": []}}), encoding="utf-8")
        return path

    writer, ing = _strict_writer()
    runner = V2IngesterRunner(writer, checkpoint_path=tmp_path / bf.CHECKPOINT_FILENAME, tools=frozenset({"vscode"}))
    return SimpleNamespace(chat=chat, runner=runner, cp=runner.checkpoint_path, ing=ing, home=home, user=user)


def test_v2_inventory_reports_checkpointed_changed_and_waiting_without_writes(vscode):
    good, changed = vscode.chat("complete"), vscode.chat("changed")
    assert vscode.runner.poll() == 2
    with changed.open("a", encoding="utf-8") as file:
        file.write("\n")
    new, old = vscode.chat("new"), vscode.chat("old")
    os.utime(old, (10, 10))
    cp = vscode.cp
    before = cp.read_bytes(), cp.stat().st_mtime_ns
    locations, disk, _ = bf.scan_v2_inventory(vscode.runner._options(), cutoff=20)
    loc = next(row for row in locations if row["files"])
    assert {s: n for s, n in loc["states"].items() if n} == {"complete": 1, "changed": 1, "waiting": 1, "outside_window": 1}
    assert (loc["files"], loc["sessions"], loc["bytes_read"], loc["bytes_skipped"]) == (4, 4, good.stat().st_size, old.stat().st_size)
    assert disk["copilot-vscode"][new.stem].missing_reason() == "not_read"
    assert (cp.read_bytes(), cp.stat().st_mtime_ns) == before
    assert len(vscode.ing.rows["sessions"]) == 2


def test_selective_v2_reread_survives_failed_checkpoint_and_flush(vscode, monkeypatch):
    vscode.chat("chosen")
    vscode.chat("other")
    runner, cp = vscode.runner, vscode.cp
    assert runner.poll() == 2
    saved = json.loads(cp.read_text())
    store = str(vscode.home / "session-store.db")
    saved.update(store_watermarks={store: {"turns": 7}, "other-store": {"messages": 3}}, event_sessions=["kept"])
    cp.write_text(json.dumps(saved), encoding="utf-8")
    request = bf.queue_v2_reread(cp.parent, sessions=["chosen"], copilot_store=True)
    with monkeypatch.context() as m:
        m.setattr(runner.writer, "flush", lambda: (_ for _ in ()).throw(OSError("flush failed")))
        with pytest.raises(OSError, match="flush failed"):
            runner.poll()
    assert request.exists() and json.loads(cp.read_text()) == saved
    with monkeypatch.context() as m:
        m.setattr(bf.V2BackfillRunner, "_save_checkpoint", lambda self: False)
        assert runner.poll() == 1
    assert request.exists() and json.loads(cp.read_text()) == saved
    assert runner.poll() == 1 and not request.exists()
    persisted = json.loads(cp.read_text())
    assert persisted["store_watermarks"] == {"other-store": {"messages": 3}}
    assert persisted["event_sessions"] == ["kept"]
    assert [r["session_id"] for r in vscode.ing.rows["sessions"]].count("other") == 1
    assert runner.poll() == 0


def test_node_status_uses_v2_before_legacy_and_reports_queued_rereads(vscode):
    vscode.chat("pending")
    handle = IngesterHandle("v2-backfill", True, vscode.user, True, vscode.runner)
    handles = {"v2-backfill": handle, "transcript-usage": IngesterHandle("transcript-usage", True, vscode.user, True)}
    status = NodeStatus(SimpleNamespace(restart_dir=vscode.cp.parent), ingesters=lambda: handles, history_days=0,
                        tasks=Tasks(say=lambda _: None), say=lambda _: None, node_id="test-node")
    request = bf.queue_v2_reread(vscode.cp.parent, sessions=["pending"])
    status.check_reread()
    task = status.tasks.get("reread")
    assert task is not None and task.state == "queued"
    status.scan(time.time())
    readers = {r["name"]: r for r in status.record()["readers"]}
    assert readers["v2-backfill"]["state"] == "reading history"
    assert readers["v2-backfill"]["progress"]["waiting"] == 1
    assert readers["transcript-usage"]["progress"] is None
    vscode.runner.poll()
    assert not request.exists()
    status.check_reread()
    task = status.tasks.get("reread")
    assert task is not None and task.state == "done"


def test_db_reread_queues_the_reported_v2_keys(vscode, monkeypatch):
    path = vscode.chat("selected")
    vscode.chat("unchosen")
    vscode.runner.poll()
    monkeypatch.setattr(bf, "_default_claude_home", lambda: vscode.user)
    monkeypatch.setattr(bf, "_default_codex_home", lambda: vscode.user)
    monkeypatch.setattr(admin, "kusto_settings", lambda: SimpleNamespace(cluster="", database="", node_id="test-node"))
    monkeypatch.setattr("aictl.state_file.restart_directory", lambda *_: vscode.cp.parent)
    args = ["reread", "--tool", "copilot-vscode", "--session", "selected"]
    result = CliRunner().invoke(admin.db, [*args, "--dry-run"])
    assert result.exit_code == 0 and "Dry run: 1 file(s)" in result.output
    assert not list(vscode.cp.parent.glob(bf.V2_REREAD_GLOB))
    result = CliRunner().invoke(admin.db, args)
    assert result.exit_code == 0 and "Queued 1 file(s)" in result.output
    request, = vscode.cp.parent.glob(bf.V2_REREAD_GLOB)
    assert json.loads(request.read_text())["keys"] == [f"vsc-chat:{path}"]
    assert vscode.runner.poll() == 1 and not request.exists()


def test_first_v2_poll_completes_the_legacy_compatible_command_request(vscode, monkeypatch):
    from aictl.ingesters.transcript_usage import REREAD_REQUEST_GLOB, TranscriptUsageIngester

    path = vscode.chat("before-startup")
    monkeypatch.setattr(TranscriptUsageIngester, "reread_selection",
                        lambda self, **_: {"copilot-vscode": [(path, path.stat().st_size)]})
    monkeypatch.setattr(admin, "kusto_settings", lambda: SimpleNamespace(cluster="", database="", node_id="test-node"))
    monkeypatch.setattr("aictl.state_file.restart_directory", lambda *_: vscode.cp.parent)
    result = CliRunner().invoke(admin.db, ["reread", "--session", "before-startup"])
    assert result.exit_code == 0 and "Queued 1 file(s)" in result.output
    legacy, = vscode.cp.parent.glob(REREAD_REQUEST_GLOB)
    request, = vscode.cp.parent.glob(bf.V2_REREAD_GLOB)
    assert json.loads(legacy.read_text())["paths"] == [str(path)]
    assert vscode.runner.poll() == 1 and not legacy.exists() and not request.exists()


def test_live_and_offline_index_use_v2_signatures(vscode, monkeypatch):
    vscode.chat("stored")
    vscode.runner.poll()
    vscode.chat("pending")
    restart = vscode.cp.parent
    for name in ("_default_codex_home", "_default_claude_home"):
        monkeypatch.setattr(bf, name, lambda: restart)
    monkeypatch.setattr("aictl.stores.configured_destination", lambda: SimpleNamespace(cluster="", database="", node_id="test-node"))
    monkeypatch.setattr("aictl.state_file.restart_directory", lambda *_: restart)
    monkeypatch.setattr("aictl.tools.memory_inventory_files", lambda: [])
    monkeypatch.setattr(index_breakdown, "homes", lambda **_: [])
    monkeypatch.setattr(index_breakdown, "catalog_candidates", lambda: [])
    monkeypatch.setattr("aictl.tree_walk.repositories", lambda _: [])
    handle = IngesterHandle("v2-backfill", True, vscode.user, True, vscode.runner)
    server = SimpleNamespace(ingesters={"v2-backfill": handle}, store=SimpleNamespace(snapshot=None), root=restart)
    live = index_breakdown.live_breakdown(server, read_store=False)
    offline = index_breakdown.offline_breakdown([], read_store=False)
    assert (live["reader_state"], offline["reader_state"]) == ("running daemon", "saved read positions")
    for body in (live, offline):
        sessions = next(loc for loc in body["locations"] if loc["files"])
        assert sessions["states"]["complete"] == sessions["states"]["waiting"] == 1
        assert next(row for row in body["compare"] if row["tool"] == "copilot-vscode")["on_disk"] == 2
        assert body["settings"]["read_limit_bytes_per_poll"] is None


def test_nested_copilot_change_and_vscode_sibling_selectors(tmp_path):
    sid = "aaaaaaaa-1111-4111-8111-000000000001"
    copilot = tmp_path / "copilot"
    folder = copilot / "session-state" / sid
    scripts = folder / "files" / "scripts"
    scripts.mkdir(parents=True)
    nested = scripts / "notes.txt"
    nested.write_text("before")
    (folder / "workspace.yaml").write_text(f"id: {sid}\nclient_name: desktop")
    user = tmp_path / "Code"
    ws = user / "workspaceStorage" / "ws"
    ext = ws / "GitHub.copilot-chat"
    inputs = {"vsc-chat": ws / "chatSessions" / f"{sid}.jsonl",
              "vsc-edit": ws / "chatEditingSessions" / sid / "state.json",
              "vsc-tr": ext / "transcripts" / f"{sid}.jsonl",
              "vsc-dbg": ext / "debug-logs" / sid / "main.jsonl"}
    for path in inputs.values():
        path.parent.mkdir(parents=True)
        path.write_text("{}")
    cp = tmp_path / bf.CHECKPOINT_FILENAME
    opts = bf.BackfillOptions(checkpoint_path=cp, tools=frozenset({"copilot", "vscode"}), copilot_home=copilot,
                              vscode_user_dir=user)
    sources = bf.select_v2_reread(opts, tools=["copilot-vscode"], sessions=[sid])
    assert {s.key for s in sources} == {f"{kind}:{path}" for kind, path in inputs.items()}
    cli, = bf.select_v2_reread(opts, tools=["copilot-desktop"], sessions=[sid])
    assert cli.key == f"copilot:{folder}"
    cp.write_text(json.dumps({"files": {cli.key: cli.signature}}))
    nested.write_text("after an edit")
    locations, disk, _ = bf.scan_v2_inventory(opts)
    assert next(loc for loc in locations if loc["tool"] == "copilot-desktop")["states"]["changed"] == 2
    assert disk["copilot-desktop"][sid].bytes == nested.stat().st_size + (folder / "workspace.yaml").stat().st_size


def test_compact_oversized_breakdown_is_publishable_without_corrupting_json():
    projects = [{"path": "雪" * 1000} for _ in range(600)]
    node: dict[str, Any] = {"node_id": "test-node", "computed_at": 1_760_000_000.0, "projects": projects,
            "context": [{"listed": ["é" * 300_000]}]}
    text = index_breakdown.compact(node)
    assert len(text.encode("utf-8")) <= index_breakdown.PUBLISHED_MAX_BYTES
    result = json.loads(text)
    assert result["truncated"] and 0 < len(result["projects"]) < len(projects)
    assert len(node["projects"]) == 600
    writer, received = _strict_writer()
    assert publish_index_breakdown(writer, node) == len(text)
    writer.flush()
    assert received.rows["index_breakdowns"][0]["breakdown"] == result
    assert json.loads(index_breakdown.compact({"node_id": "x" * 200}, max_bytes=8)) == {}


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
