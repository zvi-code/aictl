# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""Claude Code v2 session reader.

Reads ``~/.claude/projects/<slug>/<session>.jsonl``, ``<session>/subagents/*.jsonl``,
and ``workflows/wf_*.json`` into Layout 15 v2 tables with full support for:
- Streamed-block deduplication by ``(message.id, requestId)``
- Disjoint token classes including 5m and 1h cache writes (``cache_creation_1h_tokens``)
- Per-request ``speed`` (fast mode) and ``inference_geo`` pricing
- ``thinking`` and ``redacted_thinking`` blocks
- Tool calls, ``tool_io_text``, ``file_events`` (reads + edits with line diffs + ``agent_id``)
- Context attachments, ``/context`` reports, compactions (``compact_boundary``), stop hooks,
  API errors, rewind checkpoints, titles, PR links, and workflow runs.
"""

from __future__ import annotations

import json
import logging
import re
import time
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from ...tool_targets import describe_call, split_mcp
from .. import context_items, loaded_files
from .._common import project_root
from ..call_facts import (
    _CLAUDE_READ_TOOLS,
    _CLAUDE_WRITE_TOOLS,
    _COMMAND_ARGS,
    _COMMAND_NAME,
    _EXIT_CODE,
    _LEADING_REMINDERS,
    _LOCAL_COMMANDS,
    _NON_PROMPT_PREFIXES,
    absolute_path,
    byte_size,
    command_of,
    edit_line_counts,
    patch_line_counts,
    stored_input,
)
from ..session_titles import PROMPT, claude_title, clean_title, outranks
from .models import (
    canonicalize_model,
    classify_tool_category,
    cost_quality_for_session,
    detect_test_command,
    estimate_request_cost,
    unpack_claude_thinking,
)
from .observer import SchemaObserver, bound_ext_value, stable_key
from .process_tracking import TodoProcessTracker
from .sink import (
    INLINE_RESULT_PREVIEW_MAX,
    INLINE_TEXT_PREVIEW_MAX,
    INLINE_THINKING_PREVIEW_MAX,
    V2Sink,
    build_capabilities,
    clean_float,
    clean_http_status,
    clean_int,
    clean_str,
    redact_text,
    valid_ts,
)

log = logging.getLogger(__name__)

READER_VERSION = 16

_UUID_RE = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")


def _extract_text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(
            str(b.get("text") or "")
            for b in content
            if isinstance(b, Mapping) and b.get("type") == "text"
        )
    return ""


@dataclass
class _ClaudeCallState:
    request_key: str
    ts: float
    agent_id: str
    interaction_id: str | None
    turn_index: int | None
    request_id: str | None
    message_id: str | None
    model: str | None
    model_raw: str | None
    requested_model: str | None
    effort: str | None
    speed: str | None
    inference_geo: str | None
    attribution_mcp_server: str | None
    attribution_skill: str | None
    input_tokens: int = 0
    output_tokens: int = 0
    cache_read_tokens: int = 0
    cache_creation_tokens: int = 0
    cache_creation_1h_tokens: int = 0
    finish_reason: str | None = None
    duration_ms: float | None = None
    thinking_ms: float | None = None
    thinking_chars: int = 0
    thinking_visible_blocks: int = 0
    thinking_encrypted_only_blocks: int = 0
    thinking_has_signature: bool = False
    num_tool_calls: int = 0
    seen_thinking_keys: set[str] = field(default_factory=set)


@dataclass
class _ClaudeTurn:
    interaction_id: str
    turn_index: int
    agent_id: str
    ts: float
    ended_at: float
    prompt_bytes: int = 0
    own_request_count: int = 0
    subagent_request_count: int = 0
    tool_call_count: int = 0
    error_count: int = 0
    api_error_count: int = 0
    ended_with_api_error: bool = False
    files_changed: int = 0
    compactions: int = 0
    input_tokens: int = 0
    output_tokens: int = 0
    cache_read_tokens: int = 0
    cache_creation_tokens: int = 0
    thinking_chars: int = 0
    thinking_visible_blocks: int = 0
    thinking_encrypted_only_blocks: int = 0
    thinking_ms: float = 0.0
    estimated_list_usd: float = 0.0
    has_estimated: bool = False


class ClaudeSessionReader:
    """Reads one Claude Code session transcript (plus subagents and workflow files) into v2 tables."""

    def __init__(
        self,
        sink: V2Sink,
        *,
        observer: SchemaObserver | None = None,
        tool: str = "claude-code",
    ) -> None:
        self.sink = sink
        self.observer = observer
        self.tool = tool

    def read_session_file(
        self,
        main_jsonl: Path,
        *,
        subagent_files: list[Path] | None = None,
        workflows_dir: Path | None = None,
        fallback_ts: float | None = None,
    ) -> dict[str, Any] | None:
        """Parse one Claude Code main transcript (+ optional subagent files) into v2 tables."""
        if not main_jsonl.is_file():
            return None
        sid = main_jsonl.stem
        try:
            st = main_jsonl.stat()
            file_bytes = st.st_size
            file_mtime = valid_ts(st.st_mtime)
        except OSError:
            return None

        # Auto-discover subagents under <project>/<sid>/subagents/*.jsonl when not explicitly passed.
        if subagent_files is None:
            sub_dir = main_jsonl.parent / sid / "subagents"
            subagent_files = sorted(sub_dir.glob("*.jsonl")) if sub_dir.is_dir() else []

        # Session state
        cli_version: str | None = None
        cwd: str | None = None
        git_branch: str | None = None
        resumed_from: str | None = None
        title = ""
        title_source = ""
        started_at: float | None = None
        last_activity_at: float | None = None
        initial_model: str | None = None
        initial_model_raw: str | None = None
        final_model: str | None = None
        final_model_raw: str | None = None
        initial_effort: str | None = None
        last_mode: str | None = None
        modes: set[str] = set()
        permission_modes: set[str] = set()
        pr_refs: set[str] = set()
        changed_files: set[str] = set()
        loaded_files_seen: set[tuple[str, str]] = set()
        observed_sources: set[str] = {"claude-transcript"}
        if subagent_files:
            observed_sources.add("claude-subagents")

        calls: dict[str, _ClaudeCallState] = {}
        error_requests: list[dict[str, Any]] = []
        turns: dict[str, _ClaudeTurn] = {}
        active_turn: dict[str, _ClaudeTurn] = {}
        turn_counter = 0
        pending_tools: dict[str, dict[str, Any]] = {}
        agents: dict[str, dict[str, Any]] = {}
        timeline_seq = 0
        tool_call_count = 0
        compaction_count = 0
        error_count = 0
        hook_runs = 0
        hook_failures = 0
        lines_added = 0
        lines_removed = 0
        has_thinking = False
        has_tool_io = False
        has_hooks = False
        has_compaction = False
        has_file_diffs = False
        file_ev_seq = 0
        todo_tracker = TodoProcessTracker()

        def _touch(ts: float | None) -> None:
            nonlocal started_at, last_activity_at
            if ts is None:
                return
            started_at = min(started_at, ts) if started_at else ts
            last_activity_at = max(last_activity_at, ts) if last_activity_at else ts

        def _set_title(candidate: str, src: str) -> None:
            nonlocal title, title_source
            cleaned = clean_title(candidate)
            if cleaned and outranks(title, title_source, cleaned, src):
                title, title_source = cleaned, src

        def _process_file(path: Path, agent_id: str) -> None:
            nonlocal cli_version, cwd, git_branch, resumed_from, initial_model, initial_model_raw
            nonlocal final_model, final_model_raw, initial_effort, last_mode
            nonlocal turn_counter, timeline_seq, tool_call_count, compaction_count, error_count
            nonlocal hook_runs, hook_failures, lines_added, lines_removed
            nonlocal has_thinking, has_tool_io, has_hooks, has_compaction, has_file_diffs, file_ev_seq

            if agent_id:
                ag = agents.setdefault(agent_id, {
                    "session_id": sid, "agent_id": agent_id, "tool": self.tool,
                    "status": "completed", "request_count": 0, "tool_call_count": 0,
                    "input_tokens": 0, "output_tokens": 0, "cache_read_tokens": 0,
                    "cache_creation_tokens": 0, "estimated_list_usd": 0.0, "_has_est": False,
                })
                meta_path = path.with_suffix(".meta.json")
                if meta_path.is_file():
                    try:
                        meta = json.loads(meta_path.read_text(encoding="utf-8", errors="replace"))
                        if isinstance(meta, Mapping):
                            ag["agent_type"] = clean_str(meta.get("agentType")) or ag.get("agent_type")
                            ag["description"] = clean_str(meta.get("description"), max_len=500) or ag.get("description")
                            ag["cwd"] = clean_str(meta.get("cwd")) or ag.get("cwd")
                            ag["worktree_path"] = clean_str(meta.get("worktreePath")) or ag.get("worktree_path")
                    except (OSError, ValueError):
                        pass

            try:
                fh = open(path, encoding="utf-8", errors="replace")
            except OSError:
                return
            with fh:
                for line_no, raw in enumerate(fh, start=1):
                    line = raw.strip()
                    if not line:
                        continue
                    try:
                        obj = json.loads(line)
                    except ValueError:
                        continue
                    if not isinstance(obj, Mapping):
                        continue

                    line_sid = clean_str(obj.get("sessionId"))
                    if not agent_id and line_sid and line_sid != sid:
                        resumed_from = resumed_from or line_sid
                        continue  # skip replayed earlier-session lines

                    ts = valid_ts(obj.get("timestamp"))
                    _touch(ts)
                    when = ts or last_activity_at or started_at or fallback_ts or file_mtime or time.time()

                    if v := clean_str(obj.get("version")):
                        cli_version = cli_version or v
                    if v := clean_str(obj.get("cwd")):
                        cwd = cwd or v
                    if v := clean_str(obj.get("gitBranch")):
                        git_branch = v

                    ltype = obj.get("type")
                    if not isinstance(ltype, str):
                        continue

                    # Title lines
                    if found_title := claude_title(dict(obj)):
                        _set_title(found_title[0], found_title[1])
                        continue

                    if ltype == "pr-link":
                        if pr := clean_str(obj.get("prUrl") or obj.get("prNumber")):
                            pr_refs.add(str(pr))
                        continue

                    if ltype in ("permission-mode", "mode"):
                        m = clean_str(obj.get("permissionMode") or obj.get("mode"))
                        if m:
                            if ltype == "permission-mode":
                                permission_modes.add(m)
                            else:
                                modes.add(m)
                                last_mode = m
                        self.sink.emit("session_config_events", {
                            "session_id": sid,
                            "event_id": clean_str(obj.get("uuid")) or stable_key(sid, ltype, line_no),
                            "ts": when,
                            "tool": self.tool,
                            "agent_id": agent_id or None,
                            "kind": f"config.{ltype}",
                            "detail": bound_ext_value(obj),
                        })
                        continue

                    if ltype in ("file-history-snapshot", "file-history-delta"):
                        snap = obj.get("snapshot") if isinstance(obj.get("snapshot"), Mapping) else {}
                        self.sink.emit("session_config_events", {
                            "session_id": sid,
                            "event_id": f"rewind:{clean_str(snap.get('messageId') or obj.get('messageId')) or line_no}",
                            "ts": when,
                            "tool": self.tool,
                            "agent_id": agent_id or None,
                            "kind": "rewind_point",
                            "trigger": ltype,
                            "detail": {"files": len(snap.get("trackedFileBackups") or {}) if isinstance(snap.get("trackedFileBackups"), Mapping) else None},
                        })
                        continue

                    if ltype == "attachment":
                        att = obj.get("attachment")
                        if isinstance(att, Mapping):
                            for file_path, how, detail in loaded_files.claude_attachment(dict(att)):
                                if (file_path, how) in loaded_files_seen:
                                    continue
                                loaded_files_seen.add((file_path, how))
                                self.sink.emit("session_loaded_files", {
                                    "session_id": sid, "ts": when, "tool": self.tool, "agent_id": agent_id or None,
                                    "path": file_path, "how": how, "detail": {"type": detail} if detail else None,
                                })
                            for item in context_items.claude_attachment(dict(att)):
                                if item.kind == context_items.RESET:
                                    continue
                                self.sink.emit("session_context_items", {
                                    "session_id": sid,
                                    "agent_id": agent_id,
                                    "window_id": "",
                                    "kind": item.kind,
                                    "name": item.name[:300],
                                    "ts": when,
                                    "tool": self.tool,
                                    "path": item.path or None,
                                    "chars": item.chars,
                                    "tokens": max(0, item.chars // 4),
                                    "estimated": True,
                                    "removed": item.removed,
                                })
                            if att.get("type") == "invoked_skills":
                                for sk in att.get("skills") or ():
                                    sname = clean_str(sk.get("name") if isinstance(sk, Mapping) else sk)
                                    if sname:
                                        self.sink.emit("skill_uses", {
                                            "session_id": sid,
                                            "skill_event_id": stable_key(sid, "ctxskill", line_no, sname),
                                            "ts": when,
                                            "tool": self.tool,
                                            "agent_id": agent_id or None,
                                            "event_kind": "context_load",
                                            "name": sname,
                                            "trigger": "context-load",
                                        })
                        continue

                    if ltype == "system":
                        subtype = obj.get("subtype")
                        if subtype == "compact_boundary":
                            has_compaction = True
                            compaction_count += 1
                            meta = obj.get("compactMetadata") if isinstance(obj.get("compactMetadata"), Mapping) else {}
                            if (t := active_turn.get(agent_id)) is not None:
                                t.compactions += 1
                            self.sink.emit("compactions_and_rollovers", {
                                "session_id": sid,
                                "event_id": clean_str(obj.get("uuid")) or stable_key(sid, "compact", line_no),
                                "ts": when,
                                "tool": self.tool,
                                "agent_id": agent_id or None,
                                "kind": "compaction",
                                "trigger": clean_str(meta.get("trigger")),
                                "success": True,
                                "before_tokens": clean_int(meta.get("preTokens")),
                                "after_tokens": clean_int(meta.get("postTokens")),
                                "duration_ms": clean_float(meta.get("durationMs")),
                            })
                        elif subtype == "local_command":
                            content_s = obj.get("content")
                            if isinstance(content_s, str) and hasattr(context_items, "REPORT_HEADING") and context_items.REPORT_HEADING in content_s:
                                for item in context_items.claude_context_report(content_s):
                                    self.sink.emit("session_context_items", {
                                        "session_id": sid,
                                        "agent_id": agent_id,
                                        "window_id": "",
                                        "kind": item.kind,
                                        "name": item.name[:300],
                                        "ts": when,
                                        "tool": self.tool,
                                        "path": item.path or None,
                                        "chars": item.chars,
                                        "tokens": getattr(item, "tokens", None),
                                        "estimated": False,
                                        "removed": False,
                                    })
                        elif subtype == "stop_hook_summary":
                            has_hooks = True
                            hc = clean_int(obj.get("hookCount")) or 1
                            errs = obj.get("hookErrors") if isinstance(obj.get("hookErrors"), list) else []
                            hook_runs += hc
                            hook_failures += len(errs)
                            self.sink.emit("hook_executions", {
                                "session_id": sid,
                                "hook_call_id": clean_str(obj.get("uuid")) or stable_key(sid, "hook", line_no),
                                "ts": when,
                                "tool": self.tool,
                                "source": "transcript",
                                "agent_id": agent_id or None,
                                "hook_type": "stop_hook_summary",
                                "success": len(errs) == 0,
                                "error_message": (str(errs[0])[:500] if (errs and self.sink.keep_text) else None),
                            })
                        elif subtype == "api_error":
                            error_count += 1
                            err = obj.get("error") if isinstance(obj.get("error"), Mapping) else {}
                            inner = err.get("error") if isinstance(err.get("error"), Mapping) else {}
                            t = active_turn.get(agent_id)
                            if t is not None:
                                t.error_count += 1
                                t.api_error_count += 1
                                t.ended_with_api_error = True
                            error_requests.append({
                                "session_id": sid,
                                "request_key": f"cl-err:{clean_str(obj.get('uuid')) or line_no}",
                                "ts": when,
                                "tool": self.tool,
                                "source": "api_error",
                                "agent_id": agent_id or None,
                                "interaction_id": t.interaction_id if t else None,
                                "turn_index": t.turn_index if t else None,
                                "is_error": True,
                                "http_status": clean_http_status(err.get("status")),
                                "error_type": clean_str(inner.get("type") or err.get("type") or "api_error"),
                                "error_message": clean_str(inner.get("message") or err.get("message"), max_len=500),
                            })
                        continue

                    if ltype == "user":
                        msg = obj.get("message") if isinstance(obj.get("message"), Mapping) else {}
                        content = msg.get("content")

                        # Tool results embedded in user lines
                        if isinstance(content, list):
                            for blk in content:
                                if not isinstance(blk, Mapping) or blk.get("type") != "tool_result":
                                    continue
                                tuid = clean_str(blk.get("tool_use_id"))
                                pending = pending_tools.pop(tuid, None) if tuid else None
                                if pending is None:
                                    continue
                                res_content = blk.get("content")
                                res_text = _extract_text(res_content) if isinstance(res_content, list) else (str(res_content) if res_content is not None else "")
                                is_t_err = bool(blk.get("is_error"))
                                exit_code = None
                                if m_ec := _EXIT_CODE.search(res_text):
                                    exit_code = int(m_ec.group(1))
                                dur_ms = (when - pending["ts"]) * 1000.0 if (pending["ts"] and when >= pending["ts"]) else None
                                tname = pending["tool_name"]
                                args = pending["args"]
                                mcp_srv, mcp_tl = split_mcp(tname, hint=pending.get("mcp_hint") or "")
                                desc = describe_call(tname, args, keep_text=self.sink.keep_text, server_hint=mcp_srv)
                                is_test, test_lbl = detect_test_command(command_of(args))
                                is_edit = tname in _CLAUDE_WRITE_TOOLS
                                tool_call_count += 1
                                if agent_id and agent_id in agents:
                                    agents[agent_id]["tool_call_count"] += 1
                                if (t := turns.get(pending.get("interaction_id") or "")) is not None:
                                    t.tool_call_count += 1
                                    if is_t_err:
                                        t.error_count += 1
                                if is_t_err:
                                    error_count += 1
                                self.sink.emit("tool_invocations", {
                                    "session_id": sid,
                                    "tool_call_id": tuid,
                                    "ts": pending["ts"],
                                    "completed_at": when,
                                    "duration_ms": dur_ms,
                                    "tool": self.tool,
                                    "source": "transcript",
                                    "agent_id": agent_id or None,
                                    "interaction_id": pending.get("interaction_id"),
                                    "turn_index": pending.get("turn_index"),
                                    "request_key": pending.get("request_key"),
                                    "tool_name": tname,
                                    "category": classify_tool_category(tname, mcp_srv),
                                    "mcp_server": mcp_srv or None,
                                    "mcp_tool": mcp_tl or None,
                                    "target_kind": desc.get("target_kind") or None,
                                    "target": desc.get("target") or None,
                                    "command_name": desc.get("command_name") or None,
                                    "command_sub": desc.get("command_sub") or None,
                                    "command_chain": desc.get("command_chain") or None,
                                    "url_host": desc.get("url_host") or None,
                                    "search_path": desc.get("search_path") or None,
                                    "arg_names": sorted(str(k) for k in args.keys()) if args else None,
                                    "read_offset": desc.get("read_offset"),
                                    "read_limit": desc.get("read_limit"),
                                    "input_bytes": byte_size(args),
                                    "output_bytes": byte_size(res_text) if res_text else None,
                                    "is_error": is_t_err,
                                    "exit_code": exit_code,
                                    "is_test_run": is_test,
                                    "test_label": test_lbl,
                                    "is_edit": is_edit,
                                })
                                if self.sink.keep_text and (args or res_text):
                                    has_tool_io = True
                                    r_blob = (
                                        self.sink.store_blob(res_text, content_kind="tool_result", ts=when)
                                        if len(res_text) > INLINE_RESULT_PREVIEW_MAX
                                        else None
                                    )
                                    self.sink.emit("tool_io_text", {
                                        "session_id": sid,
                                        "tool_call_id": tuid,
                                        "ts": pending["ts"],
                                        "agent_id": agent_id or None,
                                        "tool_name": tname,
                                        "input": stored_input(args, True) or None,
                                        "result_preview": redact_text(res_text[:INLINE_RESULT_PREVIEW_MAX]) if res_text else None,
                                        "result_blob_hash": r_blob,
                                    })
                                # File events for Read / Write / Edit / MultiEdit (preserving agent_id!)
                                if not is_t_err:
                                    if tr := todo_tracker.record_tool_call(
                                        tname, args, ts=when, tool_call_id=tuid,
                                        agent_id=agent_id, turn_index=pending.get("turn_index"),
                                        keep_text=self.sink.keep_text,
                                    ):
                                        timeline_seq += 1
                                        self.sink.emit("session_timeline", {
                                            "session_id": sid, "seq": timeline_seq, "ts": when,
                                            "event_type": "todo.update", "kind": "todo", "tool": self.tool,
                                            "agent_id": agent_id or None,
                                            "interaction_id": pending.get("interaction_id"),
                                            "turn_index": pending.get("turn_index"),
                                            "tool_call_id": tuid,
                                            "entity_table": "session_digests", "entity_key": "todos",
                                            "name": tr["summary"], "status": tr.get("status"),
                                            "preview": tr["summary"],
                                        })
                                    fpath = clean_str(args.get("file_path") or args.get("notebook_path") or args.get("path"))
                                    if fpath:
                                        full = absolute_path(fpath, cwd or "")
                                        if tname in _CLAUDE_READ_TOOLS:
                                            file_ev_seq += 1
                                            self.sink.emit("file_events", {
                                                "session_id": sid,
                                                "file_event_key": stable_key(sid, tuid, "read", full),
                                                "ts": when, "tool": self.tool, "agent_id": agent_id or None,
                                                "interaction_id": pending.get("interaction_id"),
                                                "turn_index": pending.get("turn_index"),
                                                "tool_call_id": tuid, "tool_name": tname, "action": "read",
                                                "path": full, "source": "transcript",
                                            })
                                        elif tname in _CLAUDE_WRITE_TOOLS:
                                            la = lr = None
                                            tur = obj.get("toolUseResult")
                                            if isinstance(tur, Mapping) and (pc := patch_line_counts(tur.get("structuredPatch"))):
                                                la, lr = pc
                                            elif isinstance(args.get("old_string"), str) and isinstance(args.get("new_string"), str):
                                                la, lr = edit_line_counts(args["old_string"], args["new_string"])
                                            elif tname == "Write" and isinstance(args.get("content"), str):
                                                la, lr = len(args["content"].splitlines()), 0
                                            changed_files.add(full)
                                            if la is not None:
                                                lines_added += la
                                                has_file_diffs = True
                                            if lr is not None:
                                                lines_removed += lr
                                                has_file_diffs = True
                                            if (t := turns.get(pending.get("interaction_id") or "")) is not None:
                                                t.files_changed += 1
                                            self.sink.emit("file_events", {
                                                "session_id": sid,
                                                "file_event_key": stable_key(sid, tuid, _CLAUDE_WRITE_TOOLS[tname], full),
                                                "ts": when, "tool": self.tool, "agent_id": agent_id or None,
                                                "interaction_id": pending.get("interaction_id"),
                                                "turn_index": pending.get("turn_index"),
                                                "tool_call_id": tuid, "tool_name": tname,
                                                "action": _CLAUDE_WRITE_TOOLS[tname], "path": full,
                                                "lines_added": la, "lines_removed": lr, "source": "transcript",
                                            })

                        # Human prompt (skip toolUseResult / meta / compact summaries)
                        if obj.get("isMeta") or obj.get("isCompactSummary") or "toolUseResult" in obj:
                            continue
                        raw_text = _LEADING_REMINDERS.sub("", _extract_text(content)).strip()
                        if not raw_text or raw_text.startswith(_NON_PROMPT_PREFIXES):
                            continue
                        if cmd_m := _COMMAND_NAME.search(raw_text):
                            cname = cmd_m.group(1).strip()
                            if cname.lstrip("/") in _LOCAL_COMMANDS:
                                continue
                            cargs = _COMMAND_ARGS.search(raw_text)
                            raw_text = f"{cname} {cargs.group(1).strip()}".strip() if cargs else cname
                        if not agent_id:
                            if not title:
                                _set_title(raw_text[:200], PROMPT)
                            turn_counter += 1
                        inter_id = clean_str(obj.get("promptId") or obj.get("uuid")) or f"turn-{turn_counter}"
                        t_idx = turn_counter if not agent_id else (active_turn[""].turn_index if "" in active_turn else turn_counter)
                        t = _ClaudeTurn(
                            interaction_id=inter_id, turn_index=t_idx, agent_id=agent_id,
                            ts=when, ended_at=when, prompt_bytes=len(raw_text.encode("utf-8", errors="replace")),
                        )
                        turns[inter_id] = t
                        active_turn[agent_id] = t
                        ublob = self.sink.store_blob(raw_text, content_kind="user_message", ts=when)
                        self.sink.emit("session_messages", {
                            "session_id": sid,
                            "message_key": f"cl-u:{clean_str(obj.get('uuid')) or line_no}",
                            "ts": when,
                            "tool": self.tool,
                            "agent_id": agent_id or None,
                            "interaction_id": inter_id,
                            "turn_index": t_idx,
                            "role": "user",
                            "source": "transcript",
                            "text_bytes": t.prompt_bytes,
                            "text": (redact_text(raw_text)[:INLINE_TEXT_PREVIEW_MAX] if self.sink.keep_text else None),
                            "blob_hash": ublob,
                        })
                        timeline_seq += 1
                        self.sink.emit("session_timeline", {
                            "session_id": sid, "seq": timeline_seq, "ts": when,
                            "event_type": "user.message", "kind": "message", "tool": self.tool,
                            "agent_id": agent_id or None, "interaction_id": inter_id, "turn_index": t_idx,
                            "preview": (redact_text(raw_text)[:240] if self.sink.keep_text else None),
                        })
                        continue

                    if ltype == "assistant":
                        msg = obj.get("message") if isinstance(obj.get("message"), Mapping) else {}
                        if obj.get("isApiErrorMessage"):
                            error_count += 1
                            t = active_turn.get(agent_id)
                            if t is not None:
                                t.error_count += 1
                                t.api_error_count += 1
                                t.ended_with_api_error = True
                            canon_m, raw_m = canonicalize_model(msg.get("model"))
                            error_requests.append({
                                "session_id": sid,
                                "request_key": f"cl-apierr:{clean_str(obj.get('uuid')) or line_no}",
                                "ts": when,
                                "tool": self.tool,
                                "source": "api_error",
                                "agent_id": agent_id or None,
                                "interaction_id": t.interaction_id if t else None,
                                "turn_index": t.turn_index if t else None,
                                "model": canon_m,
                                "model_raw": raw_m,
                                "is_error": True,
                                "http_status": clean_http_status(obj.get("apiErrorStatus")),
                                "error_type": clean_str(obj.get("error") or "api_error"),
                            })
                            continue

                        msg_id = clean_str(msg.get("id"))
                        req_id = clean_str(obj.get("requestId"))
                        call_key = f"{msg_id or ''}:{req_id or ''}" if (msg_id or req_id) else f"uuid:{obj.get('uuid') or line_no}"
                        canon_m, raw_m = canonicalize_model(msg.get("model"))
                        req_m, _ = canonicalize_model(obj.get("requestedModel"))
                        if canon_m:
                            if initial_model is None:
                                initial_model, initial_model_raw = canon_m, raw_m
                            final_model, final_model_raw = canon_m, raw_m
                        effort = clean_str(obj.get("effort"))
                        if effort and initial_effort is None:
                            initial_effort = effort

                        usage = msg.get("usage") if isinstance(msg.get("usage"), Mapping) else None
                        t = active_turn.get(agent_id)
                        cstate = calls.get(call_key)
                        if usage is not None and canon_m is not None:
                            if cstate is None:
                                cstate = _ClaudeCallState(
                                    request_key=stable_key("cl-call", sid, call_key),
                                    ts=when,
                                    agent_id=agent_id,
                                    interaction_id=t.interaction_id if t else None,
                                    turn_index=t.turn_index if t else None,
                                    request_id=req_id,
                                    message_id=msg_id,
                                    model=canon_m,
                                    model_raw=raw_m,
                                    requested_model=req_m,
                                    effort=effort,
                                    speed=clean_str(obj.get("speed") or usage.get("speed")),
                                    inference_geo=clean_str(obj.get("inferenceGeo") or usage.get("inference_geo")),
                                    attribution_mcp_server=clean_str(obj.get("attributionMcpServer")),
                                    attribution_skill=clean_str(obj.get("attributionSkill")),
                                )
                                calls[call_key] = cstate
                            cc = usage.get("cache_creation") if isinstance(usage.get("cache_creation"), Mapping) else {}
                            cstate.input_tokens = max(cstate.input_tokens, clean_int(usage.get("input_tokens")) or 0)
                            cstate.output_tokens = max(cstate.output_tokens, clean_int(usage.get("output_tokens")) or 0)
                            cstate.cache_read_tokens = max(cstate.cache_read_tokens, clean_int(usage.get("cache_read_input_tokens")) or 0)
                            cstate.cache_creation_tokens = max(cstate.cache_creation_tokens, clean_int(usage.get("cache_creation_input_tokens")) or 0)
                            cstate.cache_creation_1h_tokens = max(cstate.cache_creation_1h_tokens, clean_int(cc.get("ephemeral_1h_input_tokens")) or 0)
                            if sr := clean_str(msg.get("stop_reason")):
                                cstate.finish_reason = sr
                            if (t_ms := clean_float(obj.get("thinkingDurationMs"))) is not None:
                                cstate.thinking_ms = max(cstate.thinking_ms or 0.0, t_ms)

                        # Unpack thinking & redacted_thinking blocks
                        c_blocks = msg.get("content") if isinstance(msg.get("content"), list) else []
                        rs = unpack_claude_thinking(c_blocks)
                        if rs.blocks:
                            has_thinking = True
                            api_bidx = clean_int(obj.get("apiBlockIndex"))
                            for blk in rs.blocks:
                                bidx = api_bidx if (api_bidx is not None and len(c_blocks) == 1) else blk.block_index
                                # A single-block line without an API index starts counting at zero again.
                                # Only an explicitly indexed block can be identified across such lines.
                                if api_bidx is not None and len(c_blocks) == 1 and (msg_id or req_id):
                                    t_key = stable_key(sid, agent_id, call_key, "api", bidx)
                                else:
                                    t_key = stable_key(sid, agent_id, path.name, line_no, bidx)
                                if cstate is not None and t_key in cstate.seen_thinking_keys:
                                    continue
                                if cstate is not None:
                                    cstate.seen_thinking_keys.add(t_key)
                                    cstate.thinking_chars += blk.chars
                                    if blk.block_kind == "visible":
                                        cstate.thinking_visible_blocks += 1
                                    elif blk.block_kind in ("redacted", "encrypted_only"):
                                        cstate.thinking_encrypted_only_blocks += 1
                                    if blk.has_signature:
                                        cstate.thinking_has_signature = True
                                t_blob = self.sink.store_blob(blk.text, content_kind="thinking", ts=when) if blk.text else None
                                self.sink.emit("session_thinking", {
                                    "session_id": sid,
                                    "thinking_key": t_key,
                                    "ts": when,
                                    "tool": self.tool,
                                    "agent_id": agent_id or None,
                                    "interaction_id": t.interaction_id if t else None,
                                    "turn_index": t.turn_index if t else None,
                                    "request_key": cstate.request_key if cstate else None,
                                    "message_id": msg_id,
                                    "block_index": bidx,
                                    "model": canon_m,
                                    "model_raw": raw_m,
                                    "provider": "anthropic-messages",
                                    "block_kind": blk.block_kind,
                                    "has_encrypted_content": blk.has_encrypted_content,
                                    "encrypted_bytes": blk.encrypted_bytes or None,
                                    "has_signature": blk.has_signature,
                                    "chars": blk.chars or None,
                                    "text": (redact_text(blk.text)[:INLINE_THINKING_PREVIEW_MAX] if (blk.text and self.sink.keep_text) else None),
                                    "blob_hash": t_blob,
                                    "duration_ms": clean_float(obj.get("thinkingDurationMs")),
                                })

                        # Tool uses & visible assistant text
                        text_parts: list[str] = []
                        tool_ids: list[str] = []
                        for blk in c_blocks:
                            if not isinstance(blk, Mapping):
                                continue
                            if blk.get("type") == "text" and isinstance(blk.get("text"), str):
                                text_parts.append(blk["text"])
                            elif blk.get("type") == "tool_use":
                                tuid = clean_str(blk.get("id")) or stable_key(sid, line_no, len(tool_ids))
                                tname = clean_str(blk.get("name")) or "unknown"
                                targs = blk.get("input") if isinstance(blk.get("input"), Mapping) else {}
                                tool_ids.append(tuid)
                                if cstate is not None:
                                    cstate.num_tool_calls += 1
                                pending_tools[tuid] = {
                                    "ts": when,
                                    "tool_name": tname,
                                    "args": dict(targs),
                                    "interaction_id": t.interaction_id if t else None,
                                    "turn_index": t.turn_index if t else None,
                                    "request_key": cstate.request_key if cstate else None,
                                    "mcp_hint": clean_str(obj.get("attributionMcpServer")) or "",
                                }
                                if tname == "Skill":
                                    sname = clean_str(targs.get("skill") or targs.get("name")) or "unknown"
                                    self.sink.emit("skill_uses", {
                                        "session_id": sid,
                                        "skill_event_id": f"cl-sk:{tuid}",
                                        "ts": when,
                                        "tool": self.tool,
                                        "agent_id": agent_id or None,
                                        "interaction_id": t.interaction_id if t else None,
                                        "turn_index": t.turn_index if t else None,
                                        "tool_call_id": tuid,
                                        "event_kind": "invoked",
                                        "name": sname,
                                        "trigger": "tool",
                                    })
                        asst_text = "\n".join(text_parts).strip()
                        if asst_text:
                            ablob = self.sink.store_blob(asst_text, content_kind="assistant_message", ts=when)
                            self.sink.emit("session_messages", {
                                "session_id": sid,
                                "message_key": f"cl-a:{clean_str(obj.get('uuid')) or line_no}",
                                "ts": when,
                                "tool": self.tool,
                                "agent_id": agent_id or None,
                                "interaction_id": t.interaction_id if t else None,
                                "turn_index": t.turn_index if t else None,
                                "request_key": cstate.request_key if cstate else None,
                                "message_id": msg_id,
                                "role": "assistant",
                                "source": "transcript",
                                "text_bytes": len(asst_text.encode("utf-8", errors="replace")),
                                "text": (redact_text(asst_text)[:INLINE_TEXT_PREVIEW_MAX] if self.sink.keep_text else None),
                                "blob_hash": ablob,
                                "tool_request_ids": tool_ids or None,
                            })

        # Process main file first, then subagent files
        _process_file(main_jsonl, "")
        for sf in subagent_files:
            aid = sf.stem.removeprefix("agent-")
            _process_file(sf, aid)

        # Read Claude workflows/wf_*.json if provided or discovered
        wf_count = 0
        wf_failed = 0
        if workflows_dir is not None and workflows_dir.is_dir():
            for wf_path in sorted(workflows_dir.glob("wf_*.json")):
                try:
                    wf = json.loads(wf_path.read_text(encoding="utf-8", errors="replace"))
                except (OSError, ValueError):
                    continue
                if not isinstance(wf, Mapping) or clean_str(wf.get("sessionId")) != sid:
                    continue
                observed_sources.add("claude-workflows")
                rid = clean_str(wf.get("id") or wf.get("runId")) or wf_path.stem
                status = clean_str(wf.get("status")) or "unknown"
                wf_count += 1
                if status in ("failed", "error"):
                    wf_failed += 1
                self.sink.emit("workflow_runs", {
                    "session_id": sid,
                    "run_id": rid,
                    "tool": self.tool,
                    "workflow_name": clean_str(wf.get("name")),
                    "status": status,
                    "started_at": valid_ts(wf.get("startedAt") or wf.get("createdAt")),
                    "completed_at": valid_ts(wf.get("completedAt")),
                })

        # Emit deduplicated requests and aggregate totals
        total_in = total_out = total_cr = total_cw = 0
        est_usd_sum = 0.0
        priced_reqs = unpriced_reqs = 0
        unpriced_models: set[str] = set()
        models_summary: dict[str, dict[str, Any]] = {}

        for c in calls.values():
            est, priced = estimate_request_cost(
                c.model, c.input_tokens, c.output_tokens, c.cache_read_tokens,
                c.cache_creation_tokens, c.cache_creation_1h_tokens,
                ts=c.ts, speed=c.speed or "", inference_geo=c.inference_geo or "",
                cache_details_reported=True,
            )
            if priced and est is not None:
                est_usd_sum += est
                priced_reqs += 1
            else:
                unpriced_reqs += 1
                if c.model:
                    unpriced_models.add(c.model)
            total_in += c.input_tokens
            total_out += c.output_tokens
            total_cr += c.cache_read_tokens
            total_cw += c.cache_creation_tokens
            if c.model:
                slot = models_summary.setdefault(c.model, {
                    "requests": 0, "input_tokens": 0, "output_tokens": 0,
                    "cache_read_tokens": 0, "cache_creation_tokens": 0, "estimated_list_usd": 0.0,
                })
                slot["requests"] += 1
                slot["input_tokens"] += c.input_tokens
                slot["output_tokens"] += c.output_tokens
                slot["cache_read_tokens"] += c.cache_read_tokens
                slot["cache_creation_tokens"] += c.cache_creation_tokens
                if est is not None:
                    slot["estimated_list_usd"] = round(slot["estimated_list_usd"] + est, 6)

            if c.agent_id and c.agent_id in agents:
                ag = agents[c.agent_id]
                ag["request_count"] += 1
                ag["input_tokens"] += c.input_tokens
                ag["output_tokens"] += c.output_tokens
                ag["cache_read_tokens"] += c.cache_read_tokens
                ag["cache_creation_tokens"] += c.cache_creation_tokens
                if c.model:
                    ag["model"] = c.model
                    ag["model_raw"] = c.model_raw
                if est is not None:
                    ag["estimated_list_usd"] += est
                    ag["_has_est"] = True
            if c.interaction_id and c.interaction_id in turns:
                t = turns[c.interaction_id]
                if not c.agent_id:
                    t.own_request_count += 1
                else:
                    t.subagent_request_count += 1
                t.input_tokens += c.input_tokens
                t.output_tokens += c.output_tokens
                t.cache_read_tokens += c.cache_read_tokens
                t.cache_creation_tokens += c.cache_creation_tokens
                t.thinking_chars += c.thinking_chars
                t.thinking_visible_blocks += c.thinking_visible_blocks
                t.thinking_encrypted_only_blocks += c.thinking_encrypted_only_blocks
                if c.thinking_ms:
                    t.thinking_ms += c.thinking_ms
                if est is not None:
                    t.estimated_list_usd += est
                    t.has_estimated = True

            self.sink.emit("requests", {
                "session_id": sid,
                "request_key": c.request_key,
                "ts": c.ts,
                "tool": self.tool,
                "source": "transcript",
                "agent_id": c.agent_id or None,
                "interaction_id": c.interaction_id,
                "turn_index": c.turn_index,
                "service_request_id": c.request_id,
                "message_id": c.message_id,
                "model": c.model,
                "model_raw": c.model_raw,
                "requested_model": c.requested_model,
                "provider_id": "anthropic",
                "effort": c.effort,
                "input_tokens": c.input_tokens,
                "output_tokens": c.output_tokens,
                "cache_read_tokens": c.cache_read_tokens,
                "cache_creation_tokens": c.cache_creation_tokens,
                "cache_creation_1h_tokens": c.cache_creation_1h_tokens or None,
                "cache_details_reported": True,
                "estimated_list_usd": est,
                "duration_ms": c.duration_ms,
                "thinking_ms": c.thinking_ms,
                "thinking_provider": "anthropic-messages" if (c.thinking_visible_blocks or c.thinking_encrypted_only_blocks) else None,
                "thinking_chars": c.thinking_chars or None,
                "thinking_visible_blocks": c.thinking_visible_blocks or None,
                "thinking_encrypted_only_blocks": c.thinking_encrypted_only_blocks or None,
                "thinking_has_signature": c.thinking_has_signature or None,
                "num_tool_calls": c.num_tool_calls or None,
                "attribution_mcp_server": c.attribution_mcp_server,
                "attribution_skill": c.attribution_skill,
                "finish_reason": c.finish_reason,
                "is_error": False,
                "speed": c.speed,
                "inference_geo": c.inference_geo,
            })

        for er in error_requests:
            self.sink.emit("requests", er)

        for t in turns.values():
            self.sink.emit("session_turns", {
                "session_id": sid,
                "interaction_id": t.interaction_id,
                "turn_index": t.turn_index,
                "tool": self.tool,
                "agent_id": t.agent_id or None,
                "ts": t.ts,
                "ended_at": t.ended_at,
                "duration_ms": (t.ended_at - t.ts) * 1000.0 if t.ended_at >= t.ts else None,
                "prompt_bytes": t.prompt_bytes or None,
                "own_request_count": t.own_request_count,
                "subagent_request_count": t.subagent_request_count,
                "tool_call_count": t.tool_call_count,
                "error_count": t.error_count,
                "api_error_count": t.api_error_count,
                "ended_with_api_error": t.ended_with_api_error,
                "files_changed": t.files_changed,
                "compactions": t.compactions,
                "input_tokens": t.input_tokens,
                "output_tokens": t.output_tokens,
                "cache_read_tokens": t.cache_read_tokens,
                "cache_creation_tokens": t.cache_creation_tokens,
                "thinking_chars": t.thinking_chars or None,
                "thinking_visible_blocks": t.thinking_visible_blocks or None,
                "thinking_encrypted_only_blocks": t.thinking_encrypted_only_blocks or None,
                "thinking_ms": t.thinking_ms if t.thinking_ms > 0 else None,
                "estimated_list_usd": round(t.estimated_list_usd, 6) if t.has_estimated else None,
            })

        for ag in agents.values():
            has_est = ag.pop("_has_est", False)
            ag["estimated_list_usd"] = round(ag["estimated_list_usd"], 6) if has_est else None
            ag["started_at"] = started_at
            ag["observed_at"] = last_activity_at
            self.sink.emit("agents", ag)

        todos_total: int | None = None
        todos_completed: int | None = None
        session_ext: dict[str, Any] = {}
        if todo_tracker.has_data:
            todo_ts = last_activity_at or started_at or file_mtime or time.time()
            if emitted := todo_tracker.emit_digest(self.sink, session_id=sid, tool=self.tool, ts=todo_ts):
                todos_total, todos_completed = emitted
            if ext_todos := todo_tracker.build_session_ext():
                session_ext["todos"] = ext_todos

        proj = (project_root(cwd) or cwd) if cwd else None
        cost_quality = cost_quality_for_session(
            priced_requests=priced_reqs,
            unpriced_requests=unpriced_reqs,
            has_billed_usd=False,
            has_credits_only=False,
            has_cache_unreported=False,
        )
        session_row = {
            "session_id": sid,
            "tool": self.tool,
            "cli_version": cli_version,
            "source": "transcript",
            "surface": "cli",
            "data_quality": "exact" if calls else "partial",
            "resumed_from": resumed_from,
            "cwd": cwd,
            "project_path": proj,
            "git_branch": git_branch,
            "title": title or None,
            "title_source": title_source or None,
            "started_at": started_at,
            "last_activity_at": last_activity_at,
            "initial_model": initial_model,
            "initial_model_raw": initial_model_raw,
            "final_model": final_model,
            "final_model_raw": final_model_raw,
            "initial_effort": initial_effort,
            "last_mode": last_mode,
            "modes": sorted(modes) or None,
            "permission_modes": sorted(permission_modes) or None,
            "events_file_bytes": file_bytes,
            "request_count": len(calls),
            "turn_count": turn_counter,
            "tool_call_count": tool_call_count,
            "subagent_count": len(agents),
            "workflow_run_count": wf_count,
            "workflow_failed_count": wf_failed,
            "compaction_count": compaction_count,
            "error_count": error_count,
            "hook_runs": hook_runs,
            "hook_failures": hook_failures,
            "input_tokens": total_in,
            "output_tokens": total_out,
            "cache_read_tokens": total_cr,
            "cache_creation_tokens": total_cw,
            "estimated_list_usd": round(est_usd_sum, 6) if priced_reqs > 0 else None,
            "cost_quality": cost_quality,
            "unpriced_models": sorted(unpriced_models) or None,
            "lines_added": lines_added,
            "lines_removed": lines_removed,
            "files_changed": len(changed_files),
            "todos_total": todos_total,
            "todos_completed": todos_completed,
            "pr_refs": sorted(pr_refs) or None,
            "models_summary": models_summary or None,
            "observed_sources": sorted(observed_sources),
            "ext": session_ext or None,
            "capabilities": build_capabilities(
                token_accounting="exact" if calls else "none",
                cache_split=bool(calls),
                thinking_blocks=has_thinking,
                subagent_attribution=bool(agents),
                tool_io=has_tool_io,
                hooks=has_hooks,
                compaction_metrics=has_compaction,
                file_diffs=has_file_diffs,
            ),
        }
        self.sink.emit("sessions", session_row)
        self.sink.emit("session_sources", {
            "source_file": str(main_jsonl),
            "session_id": sid,
            "tool": self.tool,
            "reader_version": READER_VERSION,
            "size_bytes": file_bytes,
            "mtime": file_mtime,
            "bytes_read": file_bytes,
            "status": "ok",
            "indexed_at": time.time(),
            "extracted_features": sorted(observed_sources),
        })
        return session_row

    def read_projects_dir(self, projects_dir: Path, *, limit: int | None = None) -> list[str]:
        """Scan ``~/.claude/projects/<slug>/<uuid>.jsonl`` transcripts."""
        if not projects_dir.is_dir():
            return []
        sids: list[str] = []
        workflows_dir = projects_dir.parent / "workflows"
        for proj in sorted(projects_dir.iterdir()):
            if not proj.is_dir():
                continue
            for jf in sorted(proj.glob("*.jsonl")):
                if not _UUID_RE.match(jf.stem):
                    continue
                row = self.read_session_file(jf, workflows_dir=workflows_dir if workflows_dir.is_dir() else None)
                if row is not None:
                    sids.append(jf.stem)
                    if limit is not None and len(sids) >= limit:
                        return sids
        return sids
