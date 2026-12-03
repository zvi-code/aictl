"""Replay, publication and retry behavior of the v2 session and payload writers."""

from __future__ import annotations

import json
import os
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any

import pytest

from aictl.dashboard.ingester_runner import V2IngesterRunner
from aictl.ingesters.v2 import (
    BackfillOptions,
    ClaudeSessionReader,
    CodexSessionReader,
    KustoV2Sink,
    MemoryV2Sink,
    V2BackfillRunner,
    VSCodeSessionReader,
)
from aictl.ingesters.v2 import backfill as bf
from aictl.state_file import sync_data_epoch
from aictl.stores.kusto import otel
from aictl.stores.kusto.otel_sink import OtelExportWriter, OtelV2Sink
from aictl.stores.kusto.tables import TABLES
from aictl.stores.kusto.writer import KustoWriter

TS = 1_790_000_000.0
SID = "11111111-1111-1111-1111-111111111111"
OTHER = "22222222-2222-2222-2222-222222222222"
Row = dict[str, Any]


class Capture:
    def __init__(self) -> None:
        self.rows: dict[str, list[Row]] = defaultdict(list)

    def ingest(self, table: str, rows: list[Row]) -> None:
        self.rows[table].extend(rows)

    def ingest_lines(self, table: str, lines: list[str]) -> None:
        self.rows[table].extend(json.loads(line) for line in lines)


def append_lines(path: Path, *rows: Row) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as file:
        for row in rows:
            file.write(json.dumps(row) + "\n")


def event(kind: str, **data: Any) -> Row:
    return {"type": kind, "timestamp": TS, "data": data}


def test_growing_sessions_sidecar_reread_and_epoch(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    home, restart = tmp_path / "copilot", tmp_path / "state"
    cp = restart / bf.CHECKPOINT_FILENAME
    sync_data_epoch(restart, "one", kept_data=False)
    monkeypatch.setattr(bf, "_default_copilot_home", lambda: home)
    capture = Capture()
    writer = KustoWriter(capture, node_id="test-node")
    runner = V2IngesterRunner(writer, checkpoint_path=cp, tools=frozenset({"copilot"}))
    path = home / "session-state" / SID / "events.jsonl"
    events = [
        event("session.start"),
        event("user.message", content="same prompt"),
        event("session.tool_baseline", tools=["read", "write"]),
    ]
    append_lines(path, *events)
    tracking = path.parent / "rewind-file-snapshots" / "tracking.json"
    tracking.parent.mkdir()
    tracking.write_text(json.dumps({"tracking": {"sample": {"path": "demo.py"}}}), encoding="utf-8")
    assert runner.poll() == 1
    before = {t: len(v) for t, v in capture.rows.items() if TABLES[t].write_mode == "append_once"}
    assert before["session_messages"] == before["content_blobs"] == 1 and before["context_lists"] == 2
    (path.parent / "plan.md").write_text("work in progress", encoding="utf-8")
    assert runner.poll() == 1
    for table, count in before.items():
        if table != "content_blobs":  # a new plan can own a new blob
            assert len(capture.rows[table]) == count, table
    assert len({r["_v"] for r in capture.rows["sessions"]}) == 2

    def thinking(n: int) -> Row:
        return event("assistant.message", apiCallId="shared-call", messageId="shared-message", reasoningBlocks={
            "provider": "openai-responses", "blocks": [{"type": "reasoning", "encrypted_content": "x" * n}],
        })

    append_lines(path, thinking(10), thinking(20), thinking(10),
                 event("tool.execution_start", toolCallId="new", toolName="read_file", arguments={"path": "source.py"}),
                 event("tool.execution_complete", toolCallId="new", success=True))
    append_lines(path.parent.parent / OTHER / path.name, *events)
    runner = V2IngesterRunner(writer, checkpoint_path=cp, tools=frozenset({"copilot"}))
    assert runner.poll() == 2
    blocks = capture.rows["session_thinking"]
    keys = [b["thinking_key"] for b in blocks]
    assert len(keys) == len(set(keys)) == 3
    assert all(not b["request_key"] and b["block_index"] == 0 and b["block_kind"] == "encrypted_only" for b in blocks)
    assert sum(r["source"] == "rewind_tracking" for r in capture.rows["file_events"]) == 1
    assert Counter(r["session_id"] for r in capture.rows["session_messages"]) == {SID: 1, OTHER: 1}
    assert [r["name"] for r in capture.rows["context_lists"]] == ["read", "write"]
    blob_keys = [(r["blob_hash"], r["chunk_no"]) for r in capture.rows["content_blobs"]]
    assert len(set(blob_keys)) == len(blob_keys)

    append_lines(path, event("session.title_changed", title="working"))
    assert runner.poll() == 1
    assert len(blocks) == 3
    request = bf.queue_v2_reread(restart, sessions=[SID])
    assert runner.poll() == 1 and not request.exists()
    assert [b["thinking_key"] for b in blocks] == keys * 2
    assert Counter(r["session_id"] for r in capture.rows["session_messages"]) == {SID: 2, OTHER: 1}
    assert len(capture.rows["context_lists"]) == 2 and len(capture.rows["content_blobs"]) == len(blob_keys)

    sync_data_epoch(restart, "two", kept_data=False)
    assert runner.poll() == 2
    assert len(capture.rows["context_lists"]) == 4 and len(capture.rows["content_blobs"]) == 2 * len(blob_keys)


def test_timestamp_free_active_chat_and_scoped_rereads(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    user, home, state = tmp_path / "vscode", tmp_path / "copilot", tmp_path / "state"
    monkeypatch.setattr(bf, "_default_vscode_user_dir", lambda: user)
    monkeypatch.setattr(bf, "_default_copilot_home", lambda: home)
    path = user / "workspaceStorage" / "ws" / "chatSessions" / "chat.jsonl"
    part = {"kind": "toolInvocationSerialized", "toolId": "test", "toolCallId": "call"}
    append_lines(path, {"kind": 0, "v": {"sessionId": "chat", "requests": [{"requestId": "r", "response": [part]}]}})
    append_lines(home / "session-state" / OTHER / "events.jsonl", event("user.message", content="different tool"))
    capture = Capture()
    runner = V2IngesterRunner(KustoWriter(capture, node_id="test-node"), checkpoint_path=state / bf.CHECKPOINT_FILENAME,
                              tools=frozenset({"vscode", "copilot"}))
    assert runner.poll() == 2
    before = len(capture.rows["session_messages"])
    append_lines(path, {"kind": 1, "k": ["requests", 0, "response", 0, "resultDetails"], "v": {"isError": True}})
    os.utime(path, (TS, TS))
    assert runner.poll() == 1
    assert [r["is_error"] for r in capture.rows["tool_invocations"]] == [False, True]
    assert len(capture.rows["session_messages"]) == before
    bf.queue_v2_reread(state, tools=["vscode"])
    assert runner.poll() == 1
    bf.queue_v2_reread(state, all_files=True)
    assert runner.poll() == 2
    assert [r["is_error"] for r in capture.rows["tool_invocations"]] == [False, True, True, True]
    assert sum(r["session_id"] == OTHER for r in capture.rows["session_messages"]) == 2


def test_changed_content_only_and_failed_flush_retries(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    cp = tmp_path / bf.CHECKPOINT_FILENAME
    opts = BackfillOptions(tools=frozenset(), checkpoint_path=cp)
    capture = Capture()
    base = {"session_id": SID, "tool_call_id": "call", "ts": TS, "ext": {"a": 1, "b": [2, 3]}}
    complete = {**base, "duration_ms": 32, "output_bytes": 100, "is_error": False}

    def batch(*rows: Row) -> V2BackfillRunner:
        sink = KustoV2Sink(KustoWriter(capture, node_id="test-node"))
        runner = V2BackfillRunner(sink, options=opts)
        sink.emit_many("tool_invocations", rows)
        for index in (0, 1, 0):
            sink.emit("session_thinking", {"session_id": SID, "thinking_key": "old-key", "block_index": index, "ts": TS})
        return runner

    failed = batch(base)
    monkeypatch.setattr(failed, "_flush", lambda: (_ for _ in ()).throw(OSError("offline")))
    with pytest.raises(OSError, match="offline"):
        failed.run()
    assert not cp.exists()
    batch(base, base).run()
    batch({**base, "ext": {"b": [2, 3], "a": 1}}, complete, complete).run()
    batch(complete).run()
    assert [r["duration_ms"] for r in capture.rows["tool_invocations"]] == [None, 32]
    assert [r["block_index"] for r in capture.rows["session_thinking"]] == [0, 1]


def test_competing_backfill_cannot_overwrite_flush_receipts(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    opts = BackfillOptions(checkpoint_path=tmp_path / bf.CHECKPOINT_FILENAME, tools=frozenset())
    writer = KustoWriter(Capture(), node_id="test-node")
    first = V2BackfillRunner(KustoV2Sink(writer), options=opts)
    second = V2BackfillRunner(KustoV2Sink(writer), options=opts)

    def competing_flush() -> None:
        with pytest.raises(OSError, match="writer lock"):
            second.run()

    monkeypatch.setattr(first, "_flush", competing_flush)
    assert not first.run().errors
    assert not second.run().errors


def test_silent_writer_loss_does_not_checkpoint_facts(tmp_path: Path) -> None:
    cp = tmp_path / bf.CHECKPOINT_FILENAME
    opts = BackfillOptions(checkpoint_path=cp, tools=frozenset())
    capture = Capture()
    closed = KustoWriter(capture, node_id="test-node")
    closed.close()
    row = {"session_id": SID, "message_key": "lost", "ts": TS}
    sink = KustoV2Sink(closed)
    runner = V2BackfillRunner(sink, options=opts)
    sink.emit("session_messages", row)
    with pytest.raises(OSError, match="did not deliver"):
        runner.run()
    assert not cp.exists()
    sink = KustoV2Sink(KustoWriter(capture, node_id="test-node"))
    runner = V2BackfillRunner(sink, options=opts)
    sink.emit("session_messages", row)
    runner.run()
    assert [r["message_key"] for r in capture.rows["session_messages"]] == ["lost"]


def test_missing_blob_chunk_retries_across_restarts(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from aictl.stores.kusto import writer as writer_module

    monkeypatch.setattr(writer_module, "BLOB_CHUNK_CHARS", 3)
    capture = Capture()
    opts = BackfillOptions(checkpoint_path=tmp_path / bf.CHECKPOINT_FILENAME, tools=frozenset())
    _, chunks = writer_module.content_blob_rows("abcdef", first_seen_at=TS, content_kind="input")
    for batch in (chunks[:1], chunks, list(reversed(chunks))):
        sink = KustoV2Sink(KustoWriter(capture, node_id="test-node"))
        runner = V2BackfillRunner(sink, options=opts)
        sink.emit_many("content_blobs", batch)
        assert not runner.run().errors
    assert [r["chunk_no"] for r in capture.rows["content_blobs"]] == [0, 1]

    # Reusing a production sink for an explicit --no-checkpoint run must detach its automatic ledger.
    runner = V2BackfillRunner(sink, options=BackfillOptions(tools=frozenset()))
    sink.emit_many("content_blobs", chunks)
    runner.run()
    assert [r["chunk_no"] for r in capture.rows["content_blobs"]] == [0, 1, 0, 1]


def test_checkpointless_dictionaries_are_per_run_and_per_chunk(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from aictl.stores.kusto import writer as writer_module

    monkeypatch.setattr(writer_module, "BLOB_CHUNK_CHARS", 3)
    monkeypatch.chdir(tmp_path)
    capture = Capture()
    writer = KustoWriter(capture, node_id="test-node")
    for sink in (MemoryV2Sink(), KustoV2Sink(writer), KustoV2Sink(writer)):
        runner = V2BackfillRunner(sink, options=BackfillOptions(tools=frozenset()))
        assert sink.store_blob("abcdef", content_kind="input", ts=TS) == sink.store_blob(
            "abcdef", content_kind="result", ts=TS + 1
        )
        for name in ("tool", "other", "tool"):
            sink.emit("context_lists", {"list_id": "L", "name": name, "first_seen_at": TS})
        runner.run()
        if isinstance(sink, MemoryV2Sink):
            assert len(sink.rows("context_lists")) == 2 and len(sink.rows("content_blobs")) == 2
    assert [r["chunk_no"] for r in capture.rows["content_blobs"]] == [0, 1, 0, 1]
    assert [r["name"] for r in capture.rows["context_lists"]] == ["tool", "other"] * 2
    assert not list(tmp_path.iterdir())


@pytest.mark.parametrize("source", ["claude", "codex", "vscode"])
def test_distinct_anonymous_thinking_blocks_have_replay_stable_keys(tmp_path: Path, source: str) -> None:
    path = tmp_path / f"{SID}.jsonl"
    if source == "claude":
        entry = {"type": "assistant", "timestamp": TS, "message": {"id": "shared", "model": "claude-opus-4",
                 "usage": {}, "content": [{"type": "redacted_thinking", "data": "opaque"}]}}
        append_lines(path, entry, entry)
    elif source == "codex":
        entry = {"type": "response_item", "timestamp": TS, "payload": {"type": "reasoning", "encrypted_content": "x"}}
        append_lines(path, {"type": "session_meta", "payload": {"id": SID}}, entry, entry)
    else:
        request = {"requestId": "reused", "response": [{"kind": "thinking", "value": ""}]}
        append_lines(path, {"kind": 0, "v": {"sessionId": SID, "creationDate": TS, "requests": [request, request]}})

    def read_keys() -> list[str]:
        sink = MemoryV2Sink()
        if source == "claude":
            ClaudeSessionReader(sink).read_session_file(path)
        elif source == "codex":
            CodexSessionReader(sink).read_rollout_file(path)
        else:
            VSCodeSessionReader(sink).read_chat_session_file(path)
        return [r["thinking_key"] for r in sink.rows("session_thinking")]

    keys = read_keys()
    assert len(keys) == len(set(keys)) == 2 and read_keys() == keys


def test_repeated_otlp_exports_keep_every_reference_and_write_each_chunk_once(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(otel, "SPILL_BYTES", 10)
    monkeypatch.setattr(otel, "CHUNK_BYTES", 20)
    text = "shared payload " * 4
    capture = Capture()
    writer = KustoWriter(capture, node_id="test-node")
    export = OtelExportWriter(writer, "test-node")
    for seq in range(3):
        stamp = str(int(TS * 1e9) + seq)
        log = {"timeUnixNano": stamp, "body": {"stringValue": text}}
        span = {"name": "span", "traceId": "1" * 32, "spanId": f"{seq + 1:016x}", "startTimeUnixNano": stamp,
                "endTimeUnixNano": stamp, "attributes": [{"key": "prompt", "value": {"stringValue": text}}]}
        export.ingest("logs", {"resourceLogs": [{"scopeLogs": [{"logRecords": [log]}]}]}, keep_text=True, admit_metrics=None)
        export.ingest("traces", {"resourceSpans": [{"scopeSpans": [{"spans": [span]}]}]}, keep_text=True, admit_metrics=None)
        writer.flush()
    chunks = sorted(capture.rows[otel.PAYLOADS], key=lambda row: row["ChunkNo"])
    assert [r["ChunkNo"] for r in chunks] == list(range(chunks[0]["ChunkCount"]))
    assert len(chunks) > 1 and "".join(r["Text"] for r in chunks) == text
    pid = chunks[0]["PayloadId"]
    assert [r["TraceAttributes"]["prompt"]["payload_id"] for r in capture.rows[otel.TRACES]] == [pid] * 3
    assert [r["LogsAttributes"]["aictl.body_payload"]["payload_id"] for r in capture.rows[otel.LOGS]] == [pid] * 3


def test_payload_cache_retries_after_rejection_and_eviction(monkeypatch: pytest.MonkeyPatch) -> None:
    capture = Capture()
    writer = KustoWriter(capture, node_id="test-node", max_rows=1)
    sink = OtelV2Sink(writer, payload_cache_size=2)
    row = {"PayloadId": "p", "ChunkNo": 0, "Timestamp": TS}
    with monkeypatch.context() as m:
        m.setattr(writer, "append", lambda *_: (_ for _ in ()).throw(OSError("rejected")))
        with pytest.raises(OSError, match="rejected"):
            sink.write_payloads([row])
    assert sink.write_payloads([row]) == 1
    assert sink.write_payloads([row]) == 0
    assert sink.write_payloads([{**row, "ChunkNo": 1}]) == 1  # drops the first unsent chunk
    writer.flush()
    for idx in (0, 1, 2, 0):  # bounded cache evicts idle chunk 0
        assert sink.write_payloads([{**row, "ChunkNo": idx}]) == 1
        writer.flush()
    assert [r["ChunkNo"] for r in capture.rows[otel.PAYLOADS]] == [1, 0, 1, 2, 0]
