# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""Unit tests for the strict Kusto v2 writer (Layout 15)."""

from __future__ import annotations

import json
import logging
from datetime import datetime, timezone

import pytest

from aictl.stores.base import InvalidRowError
from aictl.stores.kusto import client
from aictl.stores.kusto.v2.writer import KustoV2Writer, content_blob_rows


class Sink:
    def __init__(self) -> None:
        self.batches: list[tuple[str, list[str]]] = []
        self.error: Exception | None = None

    def ingest(self, table: str, rows: list[dict]) -> None:
        self.ingest_lines(table, [json.dumps(r) for r in rows])

    def ingest_lines(self, table: str, lines: list[str]) -> None:
        self.batches.append((table, list(lines)))
        if self.error is not None:
            raise self.error


_TS = 1_760_000_000.5  # 2025-10-09 UTC


def _request_row(**overrides):
    row = {
        "session_id": "s1",
        "request_key": "r1",
        "ts": _TS,
        "tool": "copilot-cli",
        "model": "claude-sonnet-4-5",
        "model_raw": "claude-sonnet-4.5",
        "input_tokens": 100,
        "output_tokens": 50,
        "nano_aiu": 1_250_000_000,
        "is_error": False,
        "http_status": None,
        "token_pricing": [{"tokenType": "input", "tokenCount": 100}],
    }
    row.update(overrides)
    return row


def test_append_once_writes_clean_row_without_legacy_or_version_columns():
    sink = Sink()
    writer = KustoV2Writer(sink, node_id="node-a")
    writer.append("requests", [_request_row()])
    writer.flush()
    assert len(sink.batches) == 1
    table, lines = sink.batches[0]
    assert table == "requests"
    row = json.loads(lines[0])
    assert row["node_id"] == "node-a"
    assert row["session_id"] == "s1"
    assert row["request_key"] == "r1"
    assert row["http_status"] is None
    assert row["token_pricing"] == [{"tokenType": "input", "tokenCount": 100}]
    assert row["ts"].endswith("Z") and row["ts"].startswith("2025-")
    assert "rowid" not in row and "_v" not in row and "_deleted" not in row and "project" not in row


def test_mutable_upsert_and_tombstone_stamp_monotonic_versions():
    sink = Sink()
    writer = KustoV2Writer(sink, node_id="node-a")
    writer.upsert("sessions", [{"session_id": "s1", "tool": "copilot-cli", "started_at": _TS}])
    writer.upsert("sessions", [{"session_id": "s1", "tool": "copilot-cli", "started_at": _TS, "task_complete": True}])
    writer.delete("sessions", [{"session_id": "s1"}])
    writer.flush()
    first, second, deleted = map(json.loads, sink.batches[0][1])
    assert first["_v"] < second["_v"] < deleted["_v"]
    assert first["_deleted"] is False
    assert second["_deleted"] is False and second["task_complete"] is True
    assert deleted["_deleted"] is True and deleted["session_id"] == "s1" and deleted["node_id"] == "node-a"
    assert "rowid" not in first and "project" not in first


def test_enforces_append_once_vs_mutable_write_modes():
    writer = KustoV2Writer(Sink(), node_id="node-a")
    with pytest.raises(InvalidRowError, match="append_once"):
        writer.upsert("requests", [_request_row()])
    with pytest.raises(InvalidRowError, match="does not accept tombstones"):
        writer.delete("requests", [{"session_id": "s1", "request_key": "r1"}])
    with pytest.raises(InvalidRowError, match="mutable"):
        writer.append("sessions", [{"session_id": "s1"}])
    with pytest.raises(InvalidRowError, match="does not accept tombstones"):
        writer.delete("workflow_runs", [{"session_id": "s1", "run_id": "r1"}])


@pytest.mark.parametrize(
    ("row", "pattern"),
    [
        # Sentinel anti-patterns rejected
        (_request_row(http_status=0), "http_status"),
        (_request_row(http_status=99), "http_status"),
        (_request_row(http_status=600), "http_status"),
        (_request_row(ts=0.0), "invalid value for datetime"),
        (_request_row(ts="1970-01-01T00:00:00Z"), "invalid value for datetime"),
        (_request_row(ts=1_760_000_000_000), "invalid value for datetime"),  # milliseconds
        # Strict types
        (_request_row(input_tokens=True), "invalid value for long"),
        (_request_row(is_error=1), "invalid value for bool"),
        (_request_row(duration_ms=True), "invalid value for real"),
        (_request_row(duration_ms=float("nan")), "invalid value for real"),
        (_request_row(token_pricing="{not valid json"), "invalid value for dynamic"),
        # Partition & key guards
        (_request_row(ts=None), "requires non-null ts"),
        (_request_row(session_id=""), "requires non-empty session_id"),
        (_request_row(request_key=""), "primary key requires request_key"),
        # Unknown / writer-owned columns
        (_request_row(node_id="spoof"), "writer-owned"),
        (_request_row(project="legacy"), "unknown"),
        (_request_row(rowid=123), "unknown"),
    ],
)
def test_strict_validation_rejects_bad_sentinels_types_and_keys(row, pattern):
    writer = KustoV2Writer(Sink(), node_id="node-a")
    with pytest.raises(InvalidRowError, match=pattern):
        writer.append("requests", [row])


def test_accepts_valid_http_status_json_dynamic_and_empty_allowed_key():
    sink = Sink()
    writer = KustoV2Writer(sink, node_id="node-a")
    writer.append("requests", [_request_row(http_status=429, token_pricing='[{"k":1}]')])
    writer.upsert(
        "session_digests",
        [{"session_id": "s1", "agent_id": "", "kind": "todo_list", "seq": 0, "ts": datetime(2026, 6, 1, tzinfo=timezone.utc)}],
    )
    writer.flush()
    by_table = {tbl: [json.loads(line) for line in lines] for tbl, lines in sink.batches}
    assert by_table["requests"][0]["http_status"] == 429
    assert by_table["requests"][0]["token_pricing"] == [{"k": 1}]
    assert by_table["session_digests"][0]["agent_id"] == ""


def test_content_blob_rows_hashes_and_chunks_deterministically():
    text = "x" * 250_000
    digest, rows = content_blob_rows(text, content_kind="skill", first_seen_at=_TS)
    assert len(digest) == 64
    assert len(rows) == 2
    assert rows[0]["chunk_no"] == 0 and rows[0]["chunk_count"] == 2
    assert rows[1]["chunk_no"] == 1 and rows[1]["chunk_count"] == 2
    assert rows[0]["size_bytes"] == 250_000
    assert rows[0]["content"] + rows[1]["content"] == text
    sink = Sink()
    writer = KustoV2Writer(sink, node_id="node-a")
    writer.append("content_blobs", rows)
    writer.flush()
    assert len(sink.batches[0][1]) == 2


def test_transient_retry_reuses_identical_lines_and_close_reports_lost(monkeypatch, caplog):
    monkeypatch.setattr(client, "RETRY_DELAYS_S", (0,))

    class KustoNetworkError(RuntimeError):
        pass

    class Flaky(Sink):
        def ingest_lines(self, table, lines):
            super().ingest_lines(table, lines)
            if len(self.batches) == 1:
                raise KustoNetworkError("transient")

    sink = Flaky()
    writer = KustoV2Writer(sink, node_id="node-a")
    writer.append("requests", [_request_row()])
    writer.flush()
    assert sink.batches[0] == sink.batches[1]
    assert writer.health()["tables"]["requests"]["rows_sent"] == 1

    sink.error = RuntimeError("permanent")
    writer.append("requests", [_request_row(request_key="r2")])
    with caplog.at_level(logging.INFO):
        writer.close()
    assert writer.health()["tables"]["requests"]["lost_at_exit"] == 1


def test_capture_off_is_noop():
    def rows():
        pytest.fail("capture=False must not consume iterator")
        yield {}

    writer = KustoV2Writer(None, node_id="node-a", capture=False)
    writer.append("requests", rows())
    writer.flush()
    writer.close()


def test_tolerant_sanitize_mode_preserves_unknown_fields_and_coerces_drift():
    sink = Sink()
    writer = KustoV2Writer(sink, node_id="node-a", sanitize=True)
    writer.append(
        "requests",
        [
            {
                "session_id": "s1",
                "request_key": "r-drift",
                "ts": 0.0,  # epoch-0 fallback -> current UTC + _ts_fallback
                "tool": "copilot-cli",
                "http_status": 0,  # sentinel -> null
                "nano_aiu": "11741249710000",  # stringified int64 -> long
                "duration_ms": "123.5",  # numeric string -> real
                "is_error": 0,  # 0/1 int -> bool
                "input_tokens": "not-a-number",  # irreconcilable -> null + ext._coerced
                "brand_new_future_field": {"v": 42},  # unknown -> swept into ext
                "node_id": "ignored-spoof",  # writer-owned -> overwritten safely
            }
        ],
    )
    writer.append(
        "OTELTraces",
        [{"RowKey": "rk1", "StartTime": _TS, "SessionId": "", "SpanName": "unattributed"}],
    )
    writer.flush()
    by_table = {tbl: [json.loads(line) for line in lines] for tbl, lines in sink.batches}
    req = by_table["requests"][0]
    assert req["node_id"] == "node-a"
    assert req["http_status"] is None
    assert req["nano_aiu"] == 11_741_249_710_000
    assert req["duration_ms"] == 123.5
    assert req["is_error"] is False
    assert req["input_tokens"] is None
    assert req["ts"] and not req["ts"].startswith("1970-")
    assert req["ext"]["brand_new_future_field"] == {"v": 42}
    assert req["ext"]["_ts_fallback"] is True
    assert req["ext"]["_coerced"]["input_tokens"] == "not-a-number"
    assert by_table["OTELTraces"][0]["SessionId"] == ""
