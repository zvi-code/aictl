"""Reconcile tool call observations before handing complete rows to the store."""

from __future__ import annotations

import hashlib
import json
import threading
import time
from collections import OrderedDict, defaultdict
from collections.abc import Callable, Iterable
from dataclasses import replace
from typing import TYPE_CHECKING

from .records import COPILOT_STORE_SOURCE
from .stores import writer_or_discard
from .stores.base import Row, Writer
from .tool_targets import describe_call, split_mcp

# Sources that are the tool's own record of its calls: they win over hooks and telemetry.
_OWN_RECORD = frozenset({"transcript", COPILOT_STORE_SOURCE})
# The fields of a ToolInvocationRow that say what the call acted on (``target_id`` is column ``target``).
_TARGET_FIELDS = ("target_kind", "target_id", "target_chars", "target_truncated", "command_name", "url_host",
                  "search_path", "arg_names", "read_offset", "read_limit", "agent_label",
                  "command_sub", "command_chain")

if TYPE_CHECKING:
    from .records import ToolInvocationRow


def panel_flags(tool_name: str, command: str, target: str, is_error: int, exit_code: int | None) -> Row:
    """What the board's Testing, Errors and Loops panels read of a call, by the board's own rules
    (board_projection): whether it runs tests (*command* is the whole command line) and the label of the
    run (from the stored *target*), whether it failed (a test run by its exit code too), whether it edits."""
    from .dashboard.board_projection import (
        TEST_LABEL_CHARS,
        _test_failed,
        is_command_tool,
        is_edit_tool,
        is_test_command,
    )
    from .dashboard.projection_utils import _one_line
    from .dashboard.shell_program import run_label

    test = is_command_tool(tool_name) and is_test_command(command)
    return {"is_test_run": test, "test_label": _one_line(run_label(target), TEST_LABEL_CHARS) if test and target else "",
            "failed": _test_failed(is_error, exit_code) if test else bool(is_error), "is_edit": is_edit_tool(tool_name)}


def call_key(*parts: str) -> str:
    return hashlib.sha256("".join(parts).encode("utf-8", errors="replace")).hexdigest()[:16]


def _key(row: ToolInvocationRow) -> str:
    if row.dedup_key and row.source != "otel":
        return row.dedup_key
    if row.source_event_id:
        # Claude Code names a call by its tool_use id in its transcript, its hooks and its OTel tool_result
        # log alike: the three records of one call are one row. An OTel row keyed apart from the transcript's
        # stayed beside it as a second call (with no agent and no project) whenever the transcript did not
        # cover it while the OTel row was still held here, and counted every such call twice.
        if row.source in ("hook", "otel") and row.tool == "claude-code":
            return call_key("claude-tool", row.source_event_id)
        return call_key(row.session_id, row.tool_name, row.source_event_id, row.source)
    if row.source_ts > 0:
        return call_key(row.session_id, str(int(row.source_ts * 1000)), row.tool_name)
    return call_key(row.session_id, row.tool_name, json.dumps(row.input, sort_keys=True, default=str),
                    str(row.is_error), row.source)


class ToolCalls:
    def __init__(self, writer: Writer | None, *, keeps_text: Callable[[], bool], limit: int = 20_000,
                 text_floor: Callable[[], float] = lambda: 0.0) -> None:
        self._writer = writer_or_discard(writer)
        self._keeps_text = keeps_text
        # Tool content (arguments, edit text, result excerpt) older than its retention is not written.
        self._text_floor = text_floor
        self._limit = limit
        self._lock = threading.Lock()
        self._calls: OrderedDict[str, tuple[Row, Row]] = OrderedDict()
        self._sessions: dict[str, set[str]] = defaultdict(set)
        self._coverage: OrderedDict[str, float] = OrderedDict()
        self._pending: OrderedDict[tuple[str, str, str, str], tuple[float, ToolInvocationRow]] = OrderedDict()
        # While record() takes a batch: per call key changed in it, its newest row and text and the row and text
        # the store holds (empty when none). A call read twice in one batch (its tool_use, then its result) is
        # written once, as it stands at the end of the batch, and only when it differs from what is stored.
        self._unsaved: dict[str, tuple[Row, Row, Row, Row]] | None = None

    def record(self, rows: Iterable[ToolInvocationRow]) -> int:
        count = 0
        transcript = False
        with self._lock:
            self._unsaved = {}
            try:
                for row in rows:
                    transcript = transcript or row.source in _OWN_RECORD
                    count += self._record(row)
            finally:
                self._flush()
        if transcript and count:
            pace = getattr(self._writer, "pace", None)
            if callable(pace):
                pace()
        return count

    def _record(self, row: ToolInvocationRow) -> int:
        key = _key(row)
        previous, prev_text = self._calls.get(key, ({}, {}))
        sid = row.session_id
        transcript = row.source in _OWN_RECORD
        if (not transcript and previous.get("source") not in _OWN_RECORD
                and row.ts <= self._coverage.get(sid, -1)):
            return 0
        project = row.project_path or previous.get("project", "")
        metadata = dict(
            project=project, dedup_key=key, ts=previous.get("ts", row.ts),
            session_id=sid, tool=row.tool, tool_name=row.tool_name, source=row.source,
            is_error=max(row.is_error, previous.get("is_error", 0)),
        )
        for field in ("project_path", "source_event_id", "agent_id", "confirm", "duration_ms",
                      "confirm_wait_ms", "pid", "prompt_id", "request_key", "error_summary"):
            metadata[field] = getattr(row, field) or previous.get(field, getattr(row, field))
        for field in ("exit_code", "input_bytes", "output_bytes", "turn_index", "interrupted"):
            value = getattr(row, field)
            metadata[field] = value if value is not None else previous.get(field)
        # What the call acted on, kept a year: from the reader, else from the name and arguments.
        found = {name: getattr(row, name) for name in _TARGET_FIELDS}
        found["target"] = found.pop("target_id")
        if not row.target_kind:
            found = describe_call(row.tool_name, row.input, keep_text=self._keeps_text())
        server, tool = (row.mcp_server, row.mcp_tool) if row.mcp_server else split_mcp(row.tool_name)
        found.update(mcp_server=server, mcp_tool=tool)
        for field, value in found.items():
            metadata[field] = value if value not in ("", None) else previous.get(field, value)
        if metadata["confirm"] == "pending" and previous.get("confirm") in ("auto", "approved", "denied"):
            metadata["confirm"] = previous["confirm"]
        if previous.get("source") in _OWN_RECORD and not transcript:
            for field in ("tool", "source", "confirm", "confirm_wait_ms", "agent_id", "project_path",
                          "duration_ms", "exit_code", "input_bytes", "output_bytes", "turn_index", "prompt_id",
                          "request_key", "error_summary", "interrupted", "mcp_server", "mcp_tool",
                          *(name if name != "target_id" else "target" for name in _TARGET_FIELDS)):
                if previous.get(field) not in (None, ""):
                    metadata[field] = previous[field]
            metadata["source"] = previous["source"]
            metadata["project"] = project = metadata["project_path"]
        # The whole command where the reader had it: the stored target is cut, and a cut line
        # can name a test runner its whole line does not run first.
        command = row.command_text or row.target or (found.get("target") if self._keeps_text() else "") or ""
        if not command and row.input:
            command = describe_call(row.tool_name, row.input, keep_text=True).get("target") or ""
        metadata.update(panel_flags(metadata["tool_name"], command or metadata.get("target") or "",
                                    metadata.get("target") or "", metadata["is_error"], metadata.get("exit_code")))
        if previous.get("is_test_run") and not metadata["is_test_run"] and not command:
            # A later record without the command (a completion) keeps what the first one read.
            metadata.update(is_test_run=True, test_label=previous.get("test_label", ""))
            metadata["failed"] = bool(metadata["is_error"]) or metadata.get("exit_code") not in (0, None)
        if previous and project != previous["project"]:
            self._delete(previous)
        text = {}
        if (self._keeps_text() and row.ts >= self._text_floor() and prev_text and not transcript
                and previous.get("source") in _OWN_RECORD):
            # The tool's own record of the call holds its text: a hook or telemetry record of the same call
            # (its arguments serialized another way, its target cut otherwise) does not write it again and only
            # gives a result the own record has none of. Before, each such record wrote a version of the text
            # that the next own record wrote back: ~4.6 versions of the text per call.
            text = prev_text | self._key_fields(metadata) | {
                "result_summary": prev_text.get("result_summary") or row.result_summary or ""}
        elif self._keeps_text() and row.ts >= self._text_floor():
            text = self._key_fields(metadata) | {
                "input": (row.input if isinstance(row.input, str) else json.dumps(row.input, default=str))
                if row.input else prev_text.get("input", "{}"),
                "result_summary": row.result_summary or prev_text.get("result_summary", ""),
                "target": row.target or prev_text.get("target", ""),
            }
        self._save(metadata, text, previous, prev_text)
        if transcript and sid and row.ts > self._coverage.get(sid, -1):
            self._coverage[sid] = row.ts
            self._coverage.move_to_end(sid)
            if len(self._coverage) > self._limit:
                self._coverage.popitem(last=False)
            for other_key in self._sessions.get(sid, set()).copy():
                other, _ = self._calls[other_key]
                if other["source"] in ("hook", "otel") and other["ts"] <= row.ts:
                    self._delete(other)
                    if self._unsaved is not None:
                        self._unsaved.pop(other_key, None)
                    self._forget(other_key, sid)
        return 1

    def hook(self, row: ToolInvocationRow, *, start: bool) -> Row | str:
        """Pair hook start and completion. Return the input for file edit extraction."""
        identity = row.session_id, row.tool, row.tool_name, row.source_event_id
        with self._lock:
            now = time.monotonic()
            while self._pending and next(iter(self._pending.values()))[0] <= now - 600:
                self._pending.popitem(last=False)
            if row.source_event_id:
                if start:
                    self._pending[identity] = now, row
                    self._pending.move_to_end(identity)
                    if len(self._pending) > self._limit:
                        self._pending.popitem(last=False)
                elif pending := self._pending.pop(identity, None):
                    pre = pending[1]
                    row = replace(row, ts=pre.ts, duration_ms=max(0.0, (row.ts - pre.ts) * 1000),
                                  input=pre.input or row.input)
            self._record(row)
            return row.input

    @staticmethod
    def _key_fields(row: Row) -> Row:
        """The key of a call's text row, and the session and time of its call: the views read the text of a
        session's calls through tool_invocations_text_current, which keys it by the hour of ts."""
        return {"project": row["project"], "dedup_key": row["dedup_key"], "session_id": row["session_id"],
                "ts": row["ts"]}

    def _forget(self, key: str, sid: str) -> None:
        self._calls.pop(key)
        self._sessions[sid].discard(key)
        if not self._sessions[sid]:
            del self._sessions[sid]

    def _stored(self, key: str, row: Row, text: Row) -> tuple[Row, Row]:
        """The row and text of call *key* the store holds: *row* and *text* (the cache's) unless a batch holds
        newer ones it has not written yet."""
        unsaved = self._unsaved.get(key) if self._unsaved is not None else None
        return (unsaved[2], unsaved[3]) if unsaved else (row, text)

    def _delete(self, row: Row) -> None:
        """Delete the stored version of call *row* (its key at its project). A call no batch has written yet is
        not in the store: nothing to delete."""
        key = row["dedup_key"]
        stored, stored_text = self._stored(key, row, {})
        if self._unsaved is not None and key in self._unsaved:
            newest, text, _row, _text = self._unsaved[key]
            self._unsaved[key] = newest, text, {}, stored_text
        if stored:
            self._writer.delete("tool_invocations", [stored])

    def _save(self, row: Row, text: Row, previous: Row, prev_text: Row) -> None:
        key = row["dedup_key"]
        if self._unsaved is not None:
            stored, stored_text = self._stored(key, previous, prev_text)
            self._unsaved[key] = row, text, stored, stored_text
        else:
            self._write(row, text, previous, prev_text)
        self._calls[key] = row, text
        self._calls.move_to_end(key)
        self._sessions[row["session_id"]].add(key)
        if len(self._calls) > self._limit:
            old_key, (old, _) = next(iter(self._calls.items()))
            self._forget(old_key, old["session_id"])

    def _write(self, row: Row, text: Row, stored: Row, stored_text: Row) -> None:
        """Write a call's row and text where they differ from the stored ones: an unchanged call is no new
        version (a version per record of a call made ~6 versions of each call and ~4.6 of its text)."""
        if row != stored:
            self._writer.upsert("tool_invocations", [row])
        if text and text != stored_text:
            self._writer.upsert("tool_invocations_text", [text])

    def _flush(self) -> None:
        unsaved, self._unsaved = self._unsaved or {}, None
        rows = [row for row, _text, stored, _stored_text in unsaved.values() if row != stored]
        texts = [text for _row, text, _stored, stored_text in unsaved.values() if text and text != stored_text]
        if rows:
            self._writer.upsert("tool_invocations", rows)
        if texts:
            self._writer.upsert("tool_invocations_text", texts)

    def expire(self, before: float) -> None:
        with self._lock:
            for row, text in list(self._calls.values()):
                if row["confirm"] == "pending" and row["ts"] < before:
                    self._save(row | {"confirm": ""}, text, row, text)

    def attribute(self, sessions: list[str], tool: str) -> None:
        with self._lock:
            for sid in sessions:
                for key in self._sessions.get(sid, ()):
                    row, text = self._calls[key]
                    self._save(row | {"tool": tool}, text, row, text)

