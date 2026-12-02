"""Receive local hook events and OTLP exports over HTTP."""

from __future__ import annotations

import gzip
import hashlib
import json
import logging
import math
import threading
import time
import zlib
from pathlib import Path

from ..memory_changes import claude_write_key, fill_write
from ..records import FileWriteRow, HookCallRow, _dedup_key
from .otel_receiver import (
    _load_otlp_proto,
)

logger = logging.getLogger(__name__)


# Keys the hook handler always sets on the payload; the keys it set only when the
# tool left them out are listed in ``aictl_hook.added`` (format version 1).
_HOOK_ADDED_KEYS = ("event", "aictl_hook", "_aictl_truncated")


def _sane_ts(value: object) -> float | None:
    """*value* as a time stamp when it is a finite positive number, else None."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    ts = float(value)
    return ts if math.isfinite(ts) and ts > 0 else None


def _first_str(data: dict, *keys: str) -> str:
    """The first of *keys* that holds a non-empty string (Claude snake_case, Copilot camelCase)."""
    for key in keys:
        value = data.get(key)
        if isinstance(value, str) and value:
            return value
    return ""


def _int_of(value: object) -> int:
    try:
        return int(value) if not isinstance(value, bool) else 0
    except (TypeError, ValueError):
        return 0


def _hook_decision(stdout: object, exit_code: int | None) -> str:
    """What a wrapped hook told the tool: its JSON decision, else ``block`` for exit 2."""
    parsed: object = None
    if isinstance(stdout, str) and stdout.strip():
        try:
            parsed = json.loads(stdout)
        except ValueError:
            parsed = None
    if isinstance(parsed, dict):
        specific = parsed.get("hookSpecificOutput")
        if isinstance(specific, dict) and isinstance(specific.get("permissionDecision"), str):
            return specific["permissionDecision"]
        if isinstance(parsed.get("decision"), str):
            return parsed["decision"]
        if parsed.get("continue") is False:
            return "stop"
    return "block" if exit_code == 2 else ""


def _hook_call_row(
    data: dict, *, tool: str, event: str, session_id: str, cwd: str, pid: int, received_at: float
) -> HookCallRow:
    """The ``hook_calls`` row of one hook POST: the envelope's fields typed, the tool's payload as it sent it.

    A POST without the v1 envelope (an older wrapper, another client) gets format
    version 0 and a call id derived from its body, so an identical retry is stored once.
    """
    meta = data.get("aictl_hook")
    meta = meta if isinstance(meta, dict) else {}
    version = _int_of(meta.get("v"))
    call_id = meta.get("call_id")
    if not isinstance(call_id, str) or not call_id or len(call_id) > 128:
        canonical = json.dumps(data, sort_keys=True, separators=(",", ":"), default=str)
        call_id = "body:" + hashlib.sha256(canonical.encode("utf-8", "surrogatepass")).hexdigest()[:32]
    ts = _sane_ts(meta.get("ts")) or _sane_ts(data.get("ts")) or received_at
    added = meta.get("added") if isinstance(meta.get("added"), list) else []
    drop = {*_HOOK_ADDED_KEYS, *(k for k in added if isinstance(k, str))}
    payload = {k: v for k, v in data.items() if k not in drop}
    wrapped = meta.get("wrapped")
    row = HookCallRow(
        call_id=call_id,
        ts=ts,
        received_at=received_at,
        format_version=version,
        tool=tool,
        event=event,
        hook_event_name=_first_str(data, "hook_event_name", "hookEventName"),
        source=str(meta.get("source") or data.get("source") or ""),
        session_id=session_id,
        agent_id=_first_str(data, "agent_id", "agentId"),
        project_path=cwd,
        pid=pid,
        hook_pid=_int_of(meta.get("pid")),
        hook_ppid=_int_of(meta.get("ppid")),
        tool_name=_first_str(data, "tool_name", "toolName"),
        tool_use_id=_first_str(data, "tool_use_id", "toolUseId", "toolCallId"),
        permission_mode=_first_str(data, "permission_mode", "permissionMode"),
        payload_bytes=_int_of(meta.get("payload_bytes")),
        truncated=1 if meta.get("truncated") is True or data.get("_aictl_truncated") is True else 0,
        payload=payload,
    )
    if isinstance(wrapped, dict):
        command = wrapped.get("command") if isinstance(wrapped.get("command"), str) else ""
        exit_code = wrapped.get("exit_code")
        exit_code = exit_code if isinstance(exit_code, int) and not isinstance(exit_code, bool) else None
        stdout = wrapped.get("stdout")
        row.wrapped = 1
        row.command = command
        row.command_hash = hashlib.sha256(command.encode("utf-8", "surrogatepass")).hexdigest()[:16]
        row.exit_code = exit_code
        row.duration_ms = float(_sane_ts(wrapped.get("duration_ms")) or 0.0)
        row.overhead_ms = float(_sane_ts(wrapped.get("overhead_ms")) or 0.0)
        row.stdout_bytes = _int_of(wrapped.get("stdout_bytes"))
        row.stderr_bytes = _int_of(wrapped.get("stderr_bytes"))
        row.decision = _hook_decision(stdout, exit_code)
        row.output = stdout if isinstance(stdout, str) else ""
    return row


def _is_claude_hook(data: dict) -> bool:
    """True when the hook payload came from a Claude Code user/project hook."""
    sources: list[str] = []
    src = data.get("source")
    if isinstance(src, str):
        sources.append(src)
    meta = data.get("aictl_hook") or {}
    if isinstance(meta, dict):
        inner = meta.get("source")
        if isinstance(inner, str):
            sources.append(inner)
    return any(s.endswith((".claude-user", ".claude-project")) for s in sources)


def _tool_from_hook_source(data: dict) -> str:
    meta = data.get("aictl_hook") or {}
    source = data.get("source") or (meta.get("source") if isinstance(meta, dict) else "") or ""
    if source.endswith((".claude-user", ".claude-project")):
        return "claude-code"
    if source.endswith((".gemini-user", ".gemini-project")):
        return "gemini-cli"
    if source.endswith((".vscode-user", ".vscode-project", ".copilot-user", ".copilot-project")):
        return _copilot_surface(data) or "copilot-vscode"
    return ""


_COPILOT_SURFACES = frozenset({"copilot-cli", "copilot-desktop", "copilot-vscode"})


def _copilot_surface(data: dict) -> str:
    """Which Copilot surface sent a hook. They share one hook file, so the file's
    location says nothing: read the transcript path, then the calling processes."""
    transcript = str(data.get("transcript_path") or data.get("transcriptPath") or "")
    transcript = transcript.replace("\\", "/").lower()
    if "github.copilot-chat" in transcript or "/workspacestorage/" in transcript:
        return "copilot-vscode"
    pid = data.get("pid")
    return _copilot_surface_of_process(int(pid)) if pid else ""


def _copilot_surface_of_process(pid: int, max_depth: int = 6) -> str:
    """Nearest Copilot surface among a process and its ancestors; "" when unknown."""
    try:
        import psutil

        from ..monitoring.collectors.process import classify_process
        from ..monitoring.session import ProcessInfo

        process = psutil.Process(pid)
        for _ in range(max_depth):
            if process is None:
                break
            with process.oneshot():
                info = ProcessInfo(
                    pid=process.pid,
                    ppid=process.ppid(),
                    name=process.name(),
                    exe=process.exe(),
                    cmdline=tuple(process.cmdline()),
                )
            tool = classify_process(info).tool
            if tool in _COPILOT_SURFACES:
                return tool
            process = process.parent()
    except Exception:  # noqa: BLE001 — attribution is best-effort; never fail a hook
        logger.debug("Could not classify hook process %s", pid, exc_info=True)
    return ""


def _derive_claude_project_hash(cwd: str) -> str | None:
    """Locate the Claude projects/<hash> dir for ``cwd``; return the hash."""
    if not cwd:
        return None
    try:
        from ..memory import _find_project_dir

        p = _find_project_dir(Path(cwd))
        return p.name if p else None
    except Exception:  # noqa: BLE001 — best-effort; never crash hooks
        return None


def _snapshot_worker(evidence, session_id: str, project_hash: str | None, phase: str, ts: float, cwd: str) -> None:
    """Read memory files and hand off a snapshot."""
    try:
        evidence.memory(session_id, project_hash, phase, ts, cwd)
    except Exception as exc:  # noqa: BLE001 — best-effort; never crash hooks
        logger.debug("memory snapshot (%s) failed for %s: %s", phase, session_id, exc)


def _maybe_snapshot_claude_memory(evidence, data: dict, session_id: str, cwd: str, phase: str, ts: float) -> None:
    """Spawn a background thread to snapshot Claude memory for this session.

    No-op unless the hook payload came from a Claude user/project hook.
    """
    if evidence.writer is None or not session_id or not _is_claude_hook(data):
        return
    project_hash = _derive_claude_project_hash(cwd)
    threading.Thread(
        target=_snapshot_worker,
        args=(evidence, session_id, project_hash, phase, ts, cwd),
        daemon=True,
        name=f"mem-snap-{phase}-{session_id[:8]}",
    ).start()


_WRITE_TOOL_OPERATIONS = {
    "Write": "write",
    "Edit": "edit",
    "MultiEdit": "multi_edit",
    "NotebookEdit": "edit",
}
# Gemini CLI's tools that write one file (file_path). aictl reads no Gemini session file, so the hook is the
# only record of these writes.
_GEMINI_WRITE_OPERATIONS = {"write_file": "write", "replace": "edit"}
# The Copilot surfaces whose session-state events.jsonl aictl reads (CopilotFacts). Their reader stores each
# write under copilot-edit|session|call id|path; a hook write is stored under that key, or not at all.
_COPILOT_EVENTS_TOOLS = frozenset({"copilot-cli", "copilot-desktop"})


def _normalise_write_path(raw_path: str, cwd: str) -> str:
    path = Path(raw_path)
    if not path.is_absolute() and cwd:
        path = Path(cwd) / path
    return str(path)


def _hook_call_id(detail: dict) -> str:
    """The tool's own id of the call a hook reports: Claude Code's tool_use_id, Copilot's toolCallId (newer
    runtimes only) in its camelCase or snake_case payload."""
    return str(detail.get("tool_use_id") or detail.get("tool_call_id") or detail.get("toolCallId") or "")


def _write_operation(tool: str, tool_name: str, input_data: dict) -> str:
    """The operation of a call that writes one file, by the tool that reported it; "" for any other call."""
    if tool in _COPILOT_EVENTS_TOOLS:
        from ..ingesters.call_facts import _copilot_write_operation

        return _copilot_write_operation(tool_name, input_data)
    if tool == "copilot-vscode":
        # VS Code's readers key a write by its log span, which a hook does not carry: their row is the one kept.
        return ""
    if tool == "gemini-cli" and tool_name in _GEMINI_WRITE_OPERATIONS:
        return _GEMINI_WRITE_OPERATIONS[tool_name]
    return _WRITE_TOOL_OPERATIONS.get(tool_name, "")


def _hook_line_counts(detail: dict) -> dict:
    """The lines a Copilot write added and removed, from the telemetry of the tool result the hook carries."""
    result = next((detail[k] for k in ("tool_result", "tool_response", "toolResult") if isinstance(detail.get(k), dict)), {})
    telemetry = result.get("toolTelemetry") if isinstance(result.get("toolTelemetry"), dict) else {}
    metrics = telemetry.get("metrics") if isinstance(telemetry.get("metrics"), dict) else {}
    counts = {"lines_added": metrics.get("linesAdded"), "lines_removed": metrics.get("linesRemoved")}
    return {k: v for k, v in counts.items() if type(v) is int}


def _extract_file_write_row(
    *,
    ts: float,
    session_id: str,
    tool: str,
    tool_name: str,
    detail: dict,
    tool_input: object,
) -> FileWriteRow | None:
    """The file write a PostToolUse hook reports, or None.

    One write is one row: the hook's row carries the key the tool's own reader gives the same write (Claude Code
    claude_write_key, Copilot copilot-edit with the call id and the absolute path), so the two merge
    (SessionFacts.file_writes). A Copilot hook without the call id, and a tool whose reader keys its writes by
    what a hook does not carry, give no row: the reader's row is kept, never a second one."""
    input_data = tool_input if isinstance(tool_input, dict) else {}
    if isinstance(tool_input, str):
        # Copilot passes the arguments as JSON text in some versions (toolArgs).
        try:
            parsed = json.loads(tool_input)
        except ValueError:
            parsed = None
        input_data = parsed if isinstance(parsed, dict) else {}
    operation = _write_operation(tool, tool_name, input_data)
    if not operation:
        return None
    raw_path = input_data.get("file_path") or input_data.get("path") or detail.get("file_path") or detail.get("path")
    if not raw_path:
        return None
    cwd = str(detail.get("cwd", ""))
    call_id = _hook_call_id(detail)
    path = _normalise_write_path(str(raw_path), cwd)
    if tool in _COPILOT_EVENTS_TOOLS:
        if not call_id:
            return None
        dedup_key = _dedup_key("copilot-edit", session_id, call_id, path)
        content = input_data.get("file_text") or input_data.get("new_str") or ""
    else:
        # The transcript reports the same edit under this key (D5: one edit, one row).
        dedup_key = claude_write_key(call_id, str(raw_path)) if tool == "claude-code" and call_id else ""
        content = input_data.get("content") or input_data.get("new_string") or input_data.get("text") or ""
    content_hash = ""
    size_bytes = 0
    if isinstance(content, str) and content:
        content_bytes = content.encode("utf-8", errors="replace")
        content_hash = hashlib.sha256(content_bytes).hexdigest()[:16]
        size_bytes = len(content_bytes)
    return fill_write(FileWriteRow(
        ts=ts,
        session_id=session_id,
        tool=tool,
        tool_name=tool_name,
        operation=operation,
        path=path,
        project_path=cwd,
        pid=int(detail.get("pid", 0) or 0),
        source_event_kind="hook:PostToolUse",
        source_event_id=call_id,
        content_hash=content_hash,
        size_bytes=size_bytes,
        detail={"tool_use_id": call_id, "input_keys": sorted(input_data.keys()), **_hook_line_counts(detail)},
        dedup_key=dedup_key,
        # Claude Code names the subagent in the hook input of a subagent's tool call.
        agent_id=str(detail.get("agent_id") or ""),
    ))


class IngestRoutes:
    def _receive_hook(self) -> None:
        """Receive Claude Code hook events via HTTP POST.

        Stores them as history events and forwards to SSE clients.
        Expected body: JSON with at minimum {event, session_id} plus
        event-specific fields from the Claude Code hook system.
        """
        content_length = self._content_length()
        if content_length is None:
            return
        if content_length > 1_000_000:
            self.send_error(413, "Payload too large")
            return
        try:
            body = self.rfile.read(content_length)
            data = json.loads(body)
        except (json.JSONDecodeError, OSError):
            self.send_error(400, "Invalid JSON")
            return

        event_name = data.get("event") or data.get("hook_event_name") or "unknown"
        session_id = data.get("session_id", "")
        cwd = data.get("cwd", "")

        if data.get("_aictl_verify"):
            # `aictl hooks verify` pings every event with a synthetic payload
            # (session_id "aictl-verify"). It only needs the HTTP round-trip;
            # persisting it would create a phantom session in every session
            # list and skew analytics.
            logger.debug("Hook verify ping received: %s", event_name)
            self._json_response_raw(b'{"ok":true,"verify":true}')
            return

        received_at = time.time()
        # Derive tool from explicit field, or session_id pattern "tool:pid:ts",
        # or fall back to "claude-code" (the most common hook source).
        tool = data.get("tool", "") or _tool_from_hook_source(data)
        if not tool and session_id and ":" in session_id:
            tool = session_id.split(":")[0]
        if not tool:
            tool = "claude-code"
        ts = _sane_ts(data.get("ts")) or received_at

        hook_pid = int(data.get("pid", 0) or 0)
        facts = self.server.store.session_facts
        evidence = self.server.store.session_evidence
        writer = getattr(getattr(self.server.store, "history_store", None), "writer", None)
        hook_call = _hook_call_row(
            data, tool=tool, event=event_name, session_id=session_id, cwd=cwd, pid=hook_pid, received_at=received_at
        )
        ts = facts.hook_time(hook_call.call_id, ts)
        eff_sid = session_id or f"hook:{tool}"
        keep_text = bool(facts.keeps_text())

        def _emit_v2_hook() -> None:
            if writer is None:
                return
            output_blob_hash = None
            if keep_text and hook_call.output:
                from ..stores.kusto.writer import content_blob_rows

                output_blob_hash, blob_rows = content_blob_rows(
                    hook_call.output, content_kind="hook_output", first_seen_at=ts
                )
                writer.append("content_blobs", blob_rows)
            writer.append(
                "hook_executions",
                [
                    {
                        "session_id": eff_sid,
                        "hook_call_id": hook_call.call_id,
                        "ts": ts,
                        "duration_ms": hook_call.duration_ms or None,
                        "overhead_ms": hook_call.overhead_ms or None,
                        "tool": tool,
                        "source": hook_call.source or "hook",
                        "agent_id": hook_call.agent_id or "",
                        "tool_call_id": hook_call.tool_use_id or None,
                        "tool_name": hook_call.tool_name or None,
                        "hook_type": event_name,
                        "success": hook_call.exit_code in (None, 0) and event_name != "PostToolUseFailure",
                        "decision": hook_call.decision or None,
                        "exit_code": hook_call.exit_code,
                        "payload_bytes": hook_call.payload_bytes or None,
                        "stdout_bytes": hook_call.stdout_bytes or None,
                        "stderr_bytes": hook_call.stderr_bytes or None,
                        "command_hash": hook_call.command_hash or None,
                        "payload": hook_call.payload if keep_text else None,
                        "output_blob_hash": output_blob_hash,
                    }
                ],
            )

        meta = data.get("aictl_hook")
        if isinstance(meta, dict) and isinstance(meta.get("wrapped"), dict):
            _emit_v2_hook()
            self._json_response_raw(b'{"ok":true}')
            return
        _HOOK_SKIP = {"event", "hook_event_name", "session_id", "tool", "cwd", "ts", "pid"}
        detail = {"session_id": session_id, "cwd": cwd, **{k: v for k, v in data.items() if k not in _HOOK_SKIP}}
        if hook_pid:
            detail["pid"] = hook_pid

        event_record = {"ts": ts, "tool": tool, "kind": f"hook:{event_name}", "detail": detail}
        _emit_v2_hook()
        if writer is not None:
            writer.append(
                "runtime_events",
                [
                    {
                        "source_key": f"hook:{hook_call.call_id}",
                        "ts": ts,
                        "tool": tool,
                        "kind": f"hook:{event_name}",
                        "session_id": eff_sid,
                        "pid": hook_pid or None,
                        "project_path": cwd or None,
                        "seq": 0,
                        "detail": detail if keep_text else {"session_id": session_id, "cwd": cwd},
                    }
                ],
            )
            if event_name in ("Init", "SessionStart"):
                writer.upsert(
                    "live_inflight",
                    [
                        {
                            "session_id": eff_sid,
                            "entity_kind": "session",
                            "entity_id": eff_sid,
                            "tool": tool,
                            "started_at": ts,
                            "updated_at": ts,
                            "status": "running",
                            "name": cwd[:200] if cwd else tool,
                            "detail": {"pid": hook_pid, "source": "hook"},
                        }
                    ],
                )
                if hook_pid > 0:
                    writer.append(
                        "session_processes",
                        [{"session_id": eff_sid, "pid": hook_pid, "joined_at": ts, "tool": tool, "role": "lead"}],
                    )
                _maybe_snapshot_claude_memory(evidence, data, session_id, cwd, "start", ts)
            elif event_name in ("Stop", "SessionEnd"):
                terminal = event_name == "SessionEnd"
                if terminal:
                    writer.delete(
                        "live_inflight",
                        [{"session_id": eff_sid, "entity_kind": "session", "entity_id": eff_sid, "updated_at": ts}],
                    )
                _maybe_snapshot_claude_memory(evidence, data, session_id, cwd, "end", ts)
                started_at = facts.started_at(session_id)
                if evidence.writer is not None and terminal and cwd and started_at:
                    threading.Thread(
                        target=evidence.commits,
                        args=(session_id, cwd, started_at, ts),
                        daemon=True,
                        name=f"git-attr-{session_id[:8]}",
                    ).start()
            if event_name in ("PreToolUse", "PostToolUse", "PostToolUseFailure"):
                tool_name = detail.get("tool_name", "")
                call_id = _hook_call_id(detail) or hook_call.call_id
                if tool_name:
                    if event_name == "PreToolUse":
                        writer.upsert(
                            "live_inflight",
                            [
                                {
                                    "session_id": eff_sid,
                                    "entity_kind": "tool_call",
                                    "entity_id": call_id,
                                    "tool": tool,
                                    "agent_id": hook_call.agent_id or "",
                                    "started_at": ts,
                                    "updated_at": ts,
                                    "status": "running",
                                    "name": tool_name,
                                }
                            ],
                        )
                    else:
                        writer.delete(
                            "live_inflight",
                            [
                                {
                                    "session_id": eff_sid,
                                    "entity_kind": "tool_call",
                                    "entity_id": call_id,
                                    "updated_at": ts,
                                }
                            ],
                        )
                        failed = event_name == "PostToolUseFailure" or bool(detail.get("is_error"))
                        if not failed:
                            file_write = _extract_file_write_row(
                                ts=ts,
                                session_id=eff_sid,
                                tool=tool,
                                tool_name=tool_name,
                                detail=detail,
                                tool_input=detail.get("input", detail.get("tool_input", {})),
                            )
                            if file_write is not None:
                                writer.append(
                                    "file_events",
                                    [
                                        {
                                            "session_id": eff_sid,
                                            "file_event_key": file_write.dedup_key or f"hook-fe:{hook_call.call_id}",
                                            "ts": ts,
                                            "tool": tool,
                                            "agent_id": file_write.agent_id or "",
                                            "tool_call_id": file_write.source_event_id or None,
                                            "tool_name": tool_name,
                                            "action": file_write.operation,
                                            "path": file_write.path,
                                            "mechanism": "hook",
                                            "actor": "agent",
                                            "after_bytes": file_write.size_bytes or None,
                                            "detail": file_write.detail if isinstance(file_write.detail, dict) else None,
                                            "source": "hook:PostToolUse",
                                        }
                                    ],
                                )

        # Feed into entity state tracker
        self.server.entity_tracker.process_event(event_record)

        logger.debug("Hook event received: %s session=%s", event_name, session_id)

        # Respond with success
        self.server.store.request_refresh()
        self._json_response_raw(b'{"ok":true}')

    def _read_chunked_body(self, max_size: int) -> bytes:
        """Read a chunked Transfer-Encoding body."""
        buf = bytearray()
        while True:
            line = self.rfile.readline(65537)
            chunk_size = int(line.strip(), 16)
            if chunk_size == 0:
                self.rfile.readline()  # trailing CRLF
                break
            if len(buf) + chunk_size > max_size:
                raise ValueError("Payload too large")
            buf.extend(self.rfile.read(chunk_size))
            self.rfile.readline()  # CRLF after chunk data
        return bytes(buf)

    def _read_post_otlp(self, signal: str, max_size: int = 2_000_000) -> dict | None:
        """Read OTLP POST body, auto-detecting JSON vs protobuf."""
        transfer_encoding = self.headers.get("Transfer-Encoding", "")
        try:
            if "chunked" in transfer_encoding.lower():
                body = self._read_chunked_body(max_size)
            else:
                # Shared validator: a negative/garbage Content-Length is a 400,
                # not an rfile.read(-N) that blocks until the socket timeout.
                content_length = self._content_length()
                if content_length is None:
                    return None
                if content_length > max_size:
                    self.send_error(413, "Payload too large")
                    return None
                body = self.rfile.read(content_length)
        except ValueError:
            self.send_error(413, "Payload too large")
            return None
        except OSError:
            self.server.otel_receiver.stats.errors += 1
            self.send_error(400, "Read error")
            return None

        # OTLP exporters honour OTEL_EXPORTER_OTLP_COMPRESSION=gzip (often set
        # org-wide); a compressed body used to fail json.loads and be dropped
        # as a 400, or worse decode as an empty protobuf and return 200.
        encoding = self.headers.get("Content-Encoding", "").lower()
        if "gzip" in encoding or "deflate" in encoding:
            try:
                decoder = gzip.decompress if "gzip" in encoding else zlib.decompress
                body = decoder(body)
            except (OSError, EOFError, zlib.error):
                self.server.otel_receiver.stats.errors += 1
                self.send_error(400, "Bad Content-Encoding payload")
                return None
            if len(body) > max_size:
                self.send_error(413, "Payload too large")
                return None

        content_type = self.headers.get("Content-Type", "")

        # ── Protobuf ──
        if "protobuf" in content_type or "grpc" in content_type:
            proto_classes = _load_otlp_proto()
            if not proto_classes:
                logger.error(
                    "OTel protobuf payload received but opentelemetry-proto "
                    "not installed. Run: pip install 'aictl[otel]'",
                )
                self.server.otel_receiver.stats.errors += 1
                self.send_error(
                    415,
                    "Install opentelemetry-proto: pip install 'aictl[otel]'",
                )
                return None
            cls = proto_classes.get(signal)
            if cls is None:
                self.server.otel_receiver.stats.errors += 1
                self.send_error(400, f"Unknown OTLP signal: {signal}")
                return None
            try:
                from google.protobuf.json_format import MessageToDict

                msg = cls()
                msg.ParseFromString(body)
                return MessageToDict(msg)
            except Exception as exc:  # noqa: BLE001 — reject invalid vendor protobuf
                logger.warning("OTel protobuf decode error: %s", exc)
                self.server.otel_receiver.stats.errors += 1
                self.send_error(400, "Protobuf decode error")
                return None

        # ── Try JSON, fall back to protobuf auto-detect ──
        try:
            return json.loads(body)
        except (json.JSONDecodeError, ValueError):
            pass

        # Body wasn't valid JSON — try protobuf before giving up
        proto_classes = _load_otlp_proto()
        cls = proto_classes.get(signal) if proto_classes else None
        if cls is not None:
            try:
                from google.protobuf.json_format import MessageToDict

                msg = cls()
                msg.ParseFromString(body)
                return MessageToDict(msg)
            except Exception as exc:  # noqa: BLE001 — reject invalid vendor protobuf
                logger.debug("Protobuf parse failed: %s", exc)

        logger.warning(
            "OTel: invalid body (Content-Type: %s, %d bytes)",
            content_type,
            len(body),
        )
        self.server.otel_receiver.stats.errors += 1
        self.send_error(400, "Invalid JSON")
        return None

    def _capture_otlp(self, signal: str, data: dict) -> bool:
        """Acknowledge exports accepted by the writer queue."""
        store = self.server.store
        sink = store.history_store.otlp
        if sink is None:
            return True
        try:
            sink.ingest(signal, data, keep_text=store.session_facts.keeps_text(),
                        admit_metrics=self.server.raw_otel_metrics.accept)
        except ValueError:
            logger.exception("Kusto rejected malformed OTel %s data", signal)
            self.send_error(400, "Invalid OTel export")
            return False
        except Exception:
            logger.exception("Kusto did not accept the OTel %s export", signal)
            self.send_error(503, "Kusto ingestion unavailable; retry the export")
            return False
        return True

    def _receive_otel_metrics(self) -> None:
        self._receive_otel("metrics")

    def _receive_otel_logs(self) -> None:
        self._receive_otel("logs")

    def _receive_otel_traces(self) -> None:
        self._receive_otel("traces")

    def _receive_otel(self, signal: str) -> None:
        data = self._read_post_otlp(signal)
        if data is None or not self._capture_otlp(signal, data):
            return
        store = self.server.store
        receiver = self.server.otel_receiver
        writer = getattr(getattr(store, "history_store", None), "writer", None)

        def samples_received(samples):
            sink = store._sink
            if sink is not None:
                sink.emit_otel(samples)

        try:
            if signal == "metrics":
                receiver.ingest_metrics(data, samples_received)
            else:
                if signal == "traces":
                    samples, events = receiver.parse_traces(data)
                    samples_received(samples)
                else:
                    events = receiver.parse_logs(data)
                if writer is not None and events:
                    now = time.time()
                    rt_rows = []
                    for idx, ev in enumerate(events):
                        raw_key = f"otel|{signal}|{ev.tool}|{ev.kind}|{ev.session_id}|{ev.ts:.6f}|{idx}"
                        rt_rows.append({
                            "source_key": "otel:" + hashlib.sha256(raw_key.encode("utf-8", errors="replace")).hexdigest()[:32],
                            "ts": ev.ts or now,
                            "tool": ev.tool or "otel",
                            "kind": ev.kind or f"otel:{signal}",
                            "session_id": ev.session_id or None,
                            "pid": ev.pid or None,
                            "seq": idx,
                            "detail": ev.detail if isinstance(ev.detail, dict) else None,
                        })
                    writer.append("runtime_events", rt_rows)
                links = receiver.take_trace_links()
                if writer is not None and links:
                    now = time.time()
                    alias_rows = [
                        {
                            "alias_type": "otel_trace",
                            "alias_id": f"trace:{trace_id}",
                            "session_id": sid,
                            "tool": "otel",
                            "first_seen_at": now,
                            "detail": {"source": "otlp"},
                        }
                        for trace_id, sid in links
                        if trace_id and sid
                    ]
                    if alias_rows:
                        try:
                            writer.append("session_aliases", alias_rows)
                        except Exception:
                            receiver.restore_trace_links(links)
                            raise
                if signal == "logs" and events:
                    store.request_refresh()
        except Exception:
            logger.exception("Error processing OTel %s", signal)
            self.server.otel_receiver.stats.errors += 1
            self.send_error(503 if writer is not None else 500, "OTel processing failed; retry the export")
            return
        self._json_response_raw(b'{"ok":true}')
