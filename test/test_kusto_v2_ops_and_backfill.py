# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""Unit tests for Phase 2: OtelV2Sink, V2OpsPublisher, and V2BackfillRunner."""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path

from aictl.ingesters.v2 import BackfillOptions, MemoryV2Sink, V2BackfillRunner
from aictl.stores.kusto.v2 import OtelV2Sink, V2OpsPublisher

TS = 1_794_736_800.0


def test_otel_v2_sink_drops_unattributed_metrics_and_normalizes_types() -> None:
    sink = MemoryV2Sink(sanitize=False)
    otel = OtelV2Sink(sink)

    written_t = otel.write_traces([
        {
            "TraceID": "t1",
            "SpanID": "s1",
            "StartTime": TS,
            "DurationMs": 125,  # int -> real
            "SessionId": "sess-1",
            "RowKey": "rk-1",
            "HttpStatusCode": 0,  # sentinel -> None
            "ReportedSkillNames": '["skill-a", "skill-b"]',  # string -> dynamic list
            "FinishReasons": '["stop"]',
        }
    ])
    assert written_t == 1
    tr = sink.rows("OTELTraces")[0]
    assert isinstance(tr["DurationMs"], float) and tr["DurationMs"] == 125.0
    assert tr["HttpStatusCode"] is None
    assert tr["ReportedSkillNames"] == ["skill-a", "skill-b"]
    assert tr["FinishReasons"] == ["stop"]

    written_m = otel.write_metrics([
        {"Timestamp": TS, "MetricName": "http.bucket", "MetricValue": 1.0, "SessionId": "", "RowKey": "m1"},
        {"Timestamp": TS, "MetricName": "gen_ai.tokens", "MetricValue": 42.0, "SessionId": "sess-1", "RowKey": "m2"},
    ])
    assert written_m == 1
    assert otel.dropped_unattributed_metrics == 1
    assert len(sink.rows("OTELMetrics")) == 1
    assert sink.rows("OTELMetrics")[0]["RowKey"] == "m2"


def test_ops_publisher_hash_gates_catalog_and_filters_otel_runtime_metrics() -> None:
    sink = MemoryV2Sink(sanitize=False)
    ops = V2OpsPublisher(sink)

    entries = [
        {"key": "sessions.count", "label": "Sessions", "tab": "overview", "section": "kpis"},
        {"key": "tokens.total", "label": "Total Tokens", "tab": "overview", "section": "kpis"},
    ]
    h1, n1 = ops.publish_datapoint_catalog(entries, ts=TS)
    h2, n2 = ops.publish_datapoint_catalog(entries, ts=TS + 60)
    assert h1 == h2 and n1 == 2 and n2 == 0  # Zero duplicate writes on restart!
    assert len(sink.rows("datapoint_catalog")) == 2

    # Filters otel.* out of runtime_metrics
    written = ops.publish_runtime_metrics([
        {"metric": "otel.gen_ai.duration", "value": 100.0, "ts": TS},
        {"metric": "daemon.poll_ms", "value": 12.5, "ts": TS},
    ])
    assert written == 1
    assert ops.dropped_otel_runtime_metrics == 1

    ops.publish_live_inflight(session_id="s1", entity_kind="turn", entity_id="t1", tool="copilot-cli", started_at=TS, updated_at=TS)
    ops.publish_heartbeat(state="healthy", aictl_version="0.9.0", status={"ok": True}, ts=TS)
    ops.publish_index_breakdown(summary={"tables": 52}, breakdown={"requests": 10}, ts=TS)
    ops.publish_system_snapshot(cpu_percent=12.5, cpu_per_core=[10.0, 15.0], memory_used_mb=512.0, memory_total_mb=16384.0, ts=TS)
    ops.publish_workspace_file_change({"change_id": "c1", "ts": TS, "repo": "demo", "path": "a.py", "change": "modified"})
    ops.publish_git_head_move({"move_id": "m1", "ts": TS, "repo": "demo", "action": "commit", "new_sha": "abc1234"})

    assert len(sink.rows("live_inflight")) == 1
    assert len(sink.rows("node_heartbeats")) == 1
    assert len(sink.rows("index_breakdowns")) == 1
    assert sink.rows("system_snapshots")[0]["cpu_per_core"] == [10.0, 15.0]
    assert len(sink.rows("workspace_file_changes")) == 1
    assert len(sink.rows("git_head_moves")) == 1


def test_v2_backfill_runner_idempotent_with_checkpoint(tmp_path: Path) -> None:
    # Build minimal synthetic homes for Copilot + VS Code + Claude + Codex
    cop_home = tmp_path / ".copilot"
    sid_c = "11111111-1111-1111-1111-111111111111"
    sdir = cop_home / "session-state" / sid_c
    sdir.mkdir(parents=True)
    (sdir / "workspace.yaml").write_text(f"id: {sid_c}\ncwd: /repo/a\nname: Demo\nuser_named: true\n", encoding="utf-8")
    (sdir / "events.jsonl").write_text(
        json.dumps({"type": "session.start", "id": "e1", "timestamp": "2026-11-15T10:00:00Z", "data": {"selectedModel": "gpt-5.4"}}) + "\n",
        encoding="utf-8",
    )

    vsc_home = tmp_path / "Code" / "User"
    (vsc_home / "workspaceStorage" / "w1" / "chatSessions").mkdir(parents=True)
    (vsc_home / "workspaceStorage" / "w1" / "chatSessions" / "v1.jsonl").write_text(
        json.dumps({"kind": 0, "v": {"sessionId": "v1", "creationDate": 1794736800000, "requests": []}}) + "\n",
        encoding="utf-8",
    )
    (vsc_home / "globalStorage").mkdir(parents=True)
    conn = sqlite3.connect(vsc_home / "globalStorage" / "agent-host.db")
    conn.executescript("""
        CREATE TABLE sessions_v2 (session_uri TEXT PRIMARY KEY, provider TEXT, registration_source TEXT, start_time INTEGER, modified_time INTEGER);
        CREATE TABLE chats_v2 (chat_uri TEXT PRIMARY KEY, owner_session_uri TEXT, parent_chat TEXT, origin TEXT, origin_session_uri TEXT, working_directories TEXT, metadata TEXT, archived INTEGER, tombstoned INTEGER);
        INSERT INTO sessions_v2 VALUES ('copilotcli:/11111111-1111-1111-1111-111111111111', 'copilotcli', 'discovery', 1794736800000, 1794736800000);
        INSERT INTO chats_v2 VALUES ('ahp-chat://c1', 'copilotcli:/11111111-1111-1111-1111-111111111111', NULL, NULL, 'copilotcli:/11111111-1111-1111-1111-111111111111', '[]', '{}', 0, 0);
    """)
    conn.close()

    cp = tmp_path / "v2_backfill_state.json"
    opts = BackfillOptions(
        checkpoint_path=cp,
        copilot_home=cop_home,
        vscode_user_dir=vsc_home,
        claude_home=tmp_path / ".claude",
        codex_home=tmp_path / ".codex",
    )

    sink1 = MemoryV2Sink(sanitize=False)
    s1 = V2BackfillRunner(sink1, options=opts).run()
    assert s1.copilot_sessions == 1
    assert s1.vscode_chat_sessions == 1
    assert s1.agent_host_aliases == 1
    assert s1.agent_host_spawn_links == 0  # self-origin NOT counted as spawn link!
    assert s1.errors == []

    # Second run with same checkpoint skips all unchanged files cleanly!
    sink2 = MemoryV2Sink(sanitize=False)
    s2 = V2BackfillRunner(sink2, options=opts).run()
    assert s2.copilot_sessions == 0 and s2.copilot_skipped == 1
    assert s2.vscode_chat_sessions == 0 and s2.vscode_skipped == 1
    assert s2.agent_host_aliases == 0
    assert sink2.summary_counts() == {}
