# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""Codex CLI v2 session reader.

Reads:
- ``~/.codex/sessions/**/rollout-*.jsonl`` and compressed ``rollout-*.jsonl.zst``
  (via ``ingesters.zstd_stream.open_stream``)
- Cumulative ``token_count`` deltas (splitting OpenAI's inclusive ``input_tokens`` into
  disjoint uncached ``input_tokens``, ``cache_read_tokens``, and ``cache_creation_tokens``,
  and resetting cleanly if a cumulative counter decreases)
- Tool calls (``function_call`` / ``custom_tool_call`` + ``*_output``), ``apply_patch``
  file edits, reasoning items, user/assistant messages, aborts, and subagent rollouts
- ``~/.codex/session_index.jsonl`` titles and ``~/.codex/state_*.sqlite`` thread fallback rows.
"""

from __future__ import annotations

import json
import logging
import re
import time
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from ...tool_targets import describe_call, split_mcp
from .. import zstd_stream
from .._common import open_readonly, project_root
from ..call_facts import absolute_path, apply_patch_files, byte_size, command_of, stored_input
from ..session_titles import PROMPT, TOOL, USER, clean_title, outranks
from .models import (
    canonicalize_model,
    classify_tool_category,
    cost_quality_for_session,
    detect_test_command,
    estimate_request_cost,
)
from .observer import SchemaObserver, stable_key
from .process_tracking import TodoProcessTracker
from .sink import (
    INLINE_RESULT_PREVIEW_MAX,
    INLINE_TEXT_PREVIEW_MAX,
    INLINE_THINKING_PREVIEW_MAX,
    V2Sink,
    build_capabilities,
    clean_int,
    clean_str,
    redact_text,
    valid_ts,
)

log = logging.getLogger(__name__)

READER_VERSION = 15

_CODEX_ID_RE = re.compile(r"([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})")


def _open_rollout_lines(path: Path) -> list[str]:
    """Read lines from plain ``.jsonl`` or zstd-compressed ``.jsonl.zst``."""
    if path.suffix == ".zst":
        if not zstd_stream.available():
            log.warning("codex-v2: skipping %s (%s)", path.name, zstd_stream.NO_LIBRARY)
            return []
        try:
            with zstd_stream.open_stream(path) as stream:
                return stream.read().decode("utf-8", errors="replace").splitlines()
        except (OSError, zstd_stream.ZstdReadError) as exc:
            log.debug("codex-v2: failed reading zst %s: %s", path, exc)
            return []
    try:
        return path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return []


def read_codex_session_index(codex_home: Path) -> dict[str, tuple[str, str]]:
    """Read ``~/.codex/session_index.jsonl`` mapping ``session_id -> (title, source)``."""
    idx_path = codex_home / "session_index.jsonl"
    titles: dict[str, tuple[str, str]] = {}
    if not idx_path.is_file():
        return titles
    try:
        for raw in idx_path.read_text(encoding="utf-8", errors="replace").splitlines():
            line = raw.strip()
            if not line:
                continue
            try:
                obj = json.loads(line)
            except ValueError:
                continue
            if not isinstance(obj, Mapping):
                continue
            sid = clean_str(obj.get("id") or obj.get("session_id") or obj.get("thread_id"))
            name = clean_title(obj.get("thread_name") or obj.get("title") or obj.get("name"))
            if sid and name:
                titles[sid] = (name, USER if obj.get("user_named") else TOOL)
    except OSError:
        pass
    return titles


class CodexSessionReader:
    """Reads Codex CLI rollout files (``.jsonl`` and ``.jsonl.zst``) and ``state_*.sqlite`` into v2 tables."""

    def __init__(
        self,
        sink: V2Sink,
        *,
        observer: SchemaObserver | None = None,
        tool: str = "codex-cli",
    ) -> None:
        self.sink = sink
        self.observer = observer
        self.tool = tool

    def read_rollout_file(
        self,
        path: Path,
        *,
        indexed_titles: Mapping[str, tuple[str, str]] | None = None,
        fallback_ts: float | None = None,
    ) -> dict[str, Any] | None:
        """Parse one Codex ``rollout-*.jsonl[.zst]`` file into Layout 15 v2 tables."""
        if not path.is_file():
            return None
        try:
            st = path.stat()
            file_bytes = st.st_size
            file_mtime = valid_ts(st.st_mtime)
        except OSError:
            return None

        lines = _open_rollout_lines(path)
        if not lines:
            return None

        m_id = _CODEX_ID_RE.search(path.name)
        rollout_name = path.name.removesuffix(".zst")
        fallback_sid = m_id.group(1) if m_id else path.stem.removesuffix(".jsonl")
        sid = fallback_sid
        agent_id = ""
        is_subagent = False
        cli_version: str | None = None
        cwd: str | None = None
        git_branch: str | None = None
        head_commit: str | None = None
        repository: str | None = None
        started_at: float | None = None
        last_activity_at: float | None = None
        current_model: str | None = None
        current_model_raw: str | None = None
        initial_model: str | None = None
        initial_model_raw: str | None = None
        final_model: str | None = None
        final_model_raw: str | None = None
        initial_effort: str | None = None
        current_effort: str | None = None
        title = ""
        title_source = ""

        prev_totals: dict[str, int] = {}
        request_count = 0
        tasks = 0
        user_msgs = 0
        tool_call_count = 0
        error_count = 0
        abort_count = 0
        total_in = total_out = total_cr = total_cw = total_think = 0
        est_usd_sum = 0.0
        priced_reqs = unpriced_reqs = 0
        unpriced_models: set[str] = set()
        models_summary: dict[str, dict[str, Any]] = {}
        changed_files: set[str] = set()
        lines_added = lines_removed = 0
        has_thinking = False
        has_tool_io = False
        has_file_diffs = False
        pending_tools: dict[str, dict[str, Any]] = {}
        timeline_seq = 0
        current_turn_id = ""
        current_turn_idx = 0
        turns: dict[str, dict[str, Any]] = {}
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

        for line_no, raw in enumerate(lines, start=1):
            line = raw.strip()
            if not line:
                continue
            try:
                obj = json.loads(line)
            except ValueError:
                continue
            if not isinstance(obj, Mapping):
                continue

            ltype = obj.get("type")
            payload = obj.get("payload") if isinstance(obj.get("payload"), Mapping) else {}
            ts = valid_ts(obj.get("timestamp"))
            _touch(ts)
            when = ts or last_activity_at or started_at or fallback_ts or file_mtime or time.time()

            if ltype == "session_meta":
                if s := clean_str(payload.get("session_id") or payload.get("id")):
                    sid = s
                src = payload.get("source")
                if isinstance(src, Mapping) and "subagent" in src:
                    is_subagent = True
                    agent_id = clean_str(payload.get("id")) or fallback_sid
                if p_ts := valid_ts(payload.get("timestamp")):
                    _touch(p_ts)
                if v := clean_str(payload.get("cli_version")):
                    cli_version = v
                if not is_subagent and (v := clean_str(payload.get("cwd"))):
                    cwd = cwd or v
                git_obj = payload.get("git") if isinstance(payload.get("git"), Mapping) else {}
                if v := clean_str(git_obj.get("branch")):
                    git_branch = v
                if v := clean_str(git_obj.get("commit_hash")):
                    head_commit = v
                if v := clean_str(git_obj.get("repository_url")):
                    repository = v
                if m := payload.get("model"):
                    c, r = canonicalize_model(m)
                    if c:
                        current_model, current_model_raw = c, r
                        if initial_model is None:
                            initial_model, initial_model_raw = c, r
                        final_model, final_model_raw = c, r
                continue

            if ltype == "turn_context":
                if m := payload.get("model"):
                    c, r = canonicalize_model(m)
                    if c:
                        current_model, current_model_raw = c, r
                        if initial_model is None:
                            initial_model, initial_model_raw = c, r
                        final_model, final_model_raw = c, r
                if eff := clean_str(payload.get("effort") or payload.get("reasoning_effort")):
                    current_effort = eff
                    initial_effort = initial_effort or eff
                if v := clean_str(payload.get("cwd")):
                    cwd = cwd or v
                continue

            if ltype == "event_msg":
                ev_type = payload.get("type")
                if ev_type == "task_started" and not is_subagent:
                    tasks += 1
                    current_turn_idx = tasks
                    current_turn_id = clean_str(payload.get("turn_id")) or f"codex-turn-{tasks}"
                    turns.setdefault(current_turn_id, {
                        "session_id": sid, "interaction_id": current_turn_id, "turn_index": current_turn_idx,
                        "tool": self.tool, "ts": when, "ended_at": when, "own_request_count": 0,
                        "tool_call_count": 0, "error_count": 0, "files_changed": 0,
                        "input_tokens": 0, "output_tokens": 0, "cache_read_tokens": 0,
                        "cache_creation_tokens": 0, "thinking_tokens": 0, "aborted": False,
                    })
                elif ev_type == "user_message":
                    msg_txt = clean_str(payload.get("message") or payload.get("text")) or ""
                    if not is_subagent:
                        user_msgs += 1
                        if not tasks:
                            current_turn_idx = user_msgs
                            current_turn_id = f"codex-turn-{user_msgs}"
                            turns.setdefault(current_turn_id, {
                                "session_id": sid, "interaction_id": current_turn_id, "turn_index": current_turn_idx,
                                "tool": self.tool, "ts": when, "ended_at": when, "own_request_count": 0,
                                "tool_call_count": 0, "error_count": 0, "files_changed": 0,
                                "input_tokens": 0, "output_tokens": 0, "cache_read_tokens": 0,
                                "cache_creation_tokens": 0, "thinking_tokens": 0, "aborted": False,
                            })
                        if msg_txt and not title:
                            _set_title(msg_txt[:200], PROMPT)
                    if msg_txt:
                        ublob = self.sink.store_blob(msg_txt, content_kind="user_message", ts=when)
                        self.sink.emit("session_messages", {
                            "session_id": sid,
                            "message_key": f"cdx-u:{line_no}",
                            "ts": when,
                            "tool": self.tool,
                            "agent_id": agent_id or None,
                            "interaction_id": current_turn_id or None,
                            "turn_index": current_turn_idx or None,
                            "role": "user",
                            "source": "rollout",
                            "text_bytes": len(msg_txt.encode("utf-8", errors="replace")),
                            "text": (redact_text(msg_txt)[:INLINE_TEXT_PREVIEW_MAX] if self.sink.keep_text else None),
                            "blob_hash": ublob,
                        })
                elif ev_type == "turn_aborted":
                    abort_count += 1
                    if current_turn_id in turns:
                        turns[current_turn_id]["aborted"] = True
                        turns[current_turn_id]["abort_reason"] = clean_str(payload.get("reason")) or "aborted"
                elif ev_type == "agent_reasoning":
                    rtxt = payload.get("text") if isinstance(payload.get("text"), str) else ""
                    if rtxt:
                        has_thinking = True
                        rblob = self.sink.store_blob(rtxt, content_kind="thinking", ts=when)
                        self.sink.emit("session_thinking", {
                            "session_id": sid,
                            "thinking_key": stable_key(sid, "cdx-think", rollout_name, line_no),
                            "ts": when,
                            "tool": self.tool,
                            "agent_id": agent_id or None,
                            "interaction_id": current_turn_id or None,
                            "turn_index": current_turn_idx or None,
                            "block_index": 0,
                            "model": current_model,
                            "model_raw": current_model_raw,
                            "provider": "openai-responses",
                            "block_kind": "summary",
                            "chars": len(rtxt),
                            "text": (redact_text(rtxt)[:INLINE_THINKING_PREVIEW_MAX] if self.sink.keep_text else None),
                            "blob_hash": rblob,
                        })
                elif ev_type == "token_count":
                    info = payload.get("info") if isinstance(payload.get("info"), Mapping) else {}
                    total = info.get("total_token_usage") or payload.get("total_token_usage")
                    if isinstance(total, Mapping):
                        cur = {
                            "input": clean_int(total.get("input_tokens")) or 0,
                            "cached": clean_int(total.get("cached_input_tokens")) or 0,
                            "write": clean_int(total.get("cache_write_input_tokens")) or 0,
                            "output": clean_int(total.get("output_tokens")) or 0,
                            "reasoning": clean_int(total.get("reasoning_output_tokens")) or 0,
                        }
                        if cur == prev_totals:
                            continue  # repeated on rate-limit heartbeats
                        delta = {k: cur[k] - prev_totals.get(k, 0) for k in cur}
                        if any(v < 0 for v in delta.values()):
                            delta = cur  # counter reset -> treat as new baseline
                        prev_totals = cur

                        uncached_in = max(0, delta["input"] - delta["cached"] - delta["write"])
                        d_out = delta["output"]
                        d_cr = delta["cached"]
                        d_cw = delta["write"]
                        d_think = delta["reasoning"]
                        if uncached_in == 0 and d_out == 0 and d_cr == 0 and d_cw == 0:
                            continue

                        request_count += 1
                        est, priced = estimate_request_cost(
                            current_model, uncached_in, d_out, d_cr, d_cw, ts=when, cache_details_reported=True
                        )
                        if priced and est is not None:
                            est_usd_sum += est
                            priced_reqs += 1
                        else:
                            unpriced_reqs += 1
                            if current_model:
                                unpriced_models.add(current_model)
                        total_in += uncached_in
                        total_out += d_out
                        total_cr += d_cr
                        total_cw += d_cw
                        total_think += d_think
                        if current_model:
                            slot = models_summary.setdefault(current_model, {
                                "requests": 0, "input_tokens": 0, "output_tokens": 0,
                                "cache_read_tokens": 0, "cache_creation_tokens": 0, "estimated_list_usd": 0.0,
                            })
                            slot["requests"] += 1
                            slot["input_tokens"] += uncached_in
                            slot["output_tokens"] += d_out
                            slot["cache_read_tokens"] += d_cr
                            slot["cache_creation_tokens"] += d_cw
                            if est is not None:
                                slot["estimated_list_usd"] = round(slot["estimated_list_usd"] + est, 6)

                        if current_turn_id in turns:
                            tr = turns[current_turn_id]
                            tr["own_request_count"] += 1
                            tr["input_tokens"] += uncached_in
                            tr["output_tokens"] += d_out
                            tr["cache_read_tokens"] += d_cr
                            tr["cache_creation_tokens"] += d_cw
                            tr["thinking_tokens"] += d_think
                            tr["ended_at"] = max(tr["ended_at"], when)

                        req_key = f"cdx-req:{line_no}"
                        self.sink.emit("requests", {
                            "session_id": sid,
                            "request_key": req_key,
                            "ts": when,
                            "tool": self.tool,
                            "source": "token_count_delta",
                            "agent_id": agent_id or None,
                            "interaction_id": current_turn_id or None,
                            "turn_index": current_turn_idx or None,
                            "model": current_model,
                            "model_raw": current_model_raw,
                            "provider_id": "openai",
                            "effort": current_effort,
                            "input_tokens": uncached_in,
                            "output_tokens": d_out,
                            "cache_read_tokens": d_cr,
                            "cache_creation_tokens": d_cw,
                            "thinking_tokens": d_think or None,
                            "max_prompt_tokens": clean_int(info.get("model_context_window")),
                            "cache_details_reported": True,
                            "estimated_list_usd": est,
                            "is_error": False,
                        })
                continue

            if ltype == "response_item":
                rtype = payload.get("type")
                if rtype in ("function_call", "custom_tool_call"):
                    cid = clean_str(payload.get("call_id")) or f"cdx-call-{line_no}"
                    tname = clean_str(payload.get("name")) or "unknown"
                    raw_args = payload.get("arguments") or payload.get("input")
                    args_map: dict[str, Any] = {}
                    if isinstance(raw_args, Mapping):
                        args_map = dict(raw_args)
                    elif isinstance(raw_args, str):
                        try:
                            parsed = json.loads(raw_args)
                            if isinstance(parsed, Mapping):
                                args_map = dict(parsed)
                            else:
                                args_map = {"input": raw_args}
                        except ValueError:
                            args_map = {"input": raw_args}
                    pending_tools[cid] = {"ts": when, "tool_name": tname, "args": args_map}
                elif rtype in ("function_call_output", "custom_tool_call_output"):
                    cid = clean_str(payload.get("call_id")) or f"cdx-out-{line_no}"
                    pending = pending_tools.pop(cid, None) or {"ts": when, "tool_name": "unknown", "args": {}}
                    tname = pending["tool_name"]
                    args = pending["args"]
                    out_txt = str(payload.get("output") or "")
                    dur_ms = (when - pending["ts"]) * 1000.0 if when >= pending["ts"] else None
                    mcp_srv, mcp_tl = split_mcp(tname)
                    desc = describe_call(tname, args, keep_text=self.sink.keep_text, server_hint=mcp_srv)
                    is_test, test_lbl = detect_test_command(command_of(args))
                    is_edit = tname == "apply_patch" or classify_tool_category(tname, mcp_srv) == "edit"
                    tool_call_count += 1
                    if current_turn_id in turns:
                        turns[current_turn_id]["tool_call_count"] += 1
                    self.sink.emit("tool_invocations", {
                        "session_id": sid,
                        "tool_call_id": cid,
                        "ts": pending["ts"],
                        "completed_at": when,
                        "duration_ms": dur_ms,
                        "tool": self.tool,
                        "source": "rollout",
                        "agent_id": agent_id or None,
                        "interaction_id": current_turn_id or None,
                        "turn_index": current_turn_idx or None,
                        "tool_name": tname,
                        "category": classify_tool_category(tname, mcp_srv),
                        "mcp_server": mcp_srv or None,
                        "mcp_tool": mcp_tl or None,
                        "target_kind": desc.get("target_kind") or None,
                        "target": desc.get("target") or None,
                        "command_name": desc.get("command_name") or None,
                        "command_sub": desc.get("command_sub") or None,
                        "command_chain": desc.get("command_chain") or None,
                        "input_bytes": byte_size(args),
                        "output_bytes": byte_size(out_txt) if out_txt else None,
                        "is_error": False,
                        "is_test_run": is_test,
                        "test_label": test_lbl,
                        "is_edit": is_edit,
                    })
                    if self.sink.keep_text and (args or out_txt):
                        has_tool_io = True
                        rblob = (
                            self.sink.store_blob(out_txt, content_kind="tool_result", ts=when)
                            if len(out_txt) > INLINE_RESULT_PREVIEW_MAX
                            else None
                        )
                        self.sink.emit("tool_io_text", {
                            "session_id": sid,
                            "tool_call_id": cid,
                            "ts": pending["ts"],
                            "agent_id": agent_id or None,
                            "tool_name": tname,
                            "input": stored_input(args, True) or None,
                            "result_preview": redact_text(out_txt[:INLINE_RESULT_PREVIEW_MAX]) if out_txt else None,
                            "result_blob_hash": rblob,
                        })
                    patch_s = args.get("input") or args.get("patch")
                    if tname == "apply_patch" and isinstance(patch_s, str) and "*** " in patch_s:
                        for fp, la, lr in apply_patch_files(patch_s):
                            full = absolute_path(fp, cwd or "")
                            changed_files.add(full)
                            lines_added += la
                            lines_removed += lr
                            has_file_diffs = True
                            if current_turn_id in turns:
                                turns[current_turn_id]["files_changed"] += 1
                            self.sink.emit("file_events", {
                                "session_id": sid,
                                "file_event_key": stable_key(sid, cid, "patch", full),
                                "ts": when,
                                "tool": self.tool,
                                "agent_id": agent_id or None,
                                "interaction_id": current_turn_id or None,
                                "turn_index": current_turn_idx or None,
                                "tool_call_id": cid,
                                "tool_name": tname,
                                "action": "edit",
                                "path": full,
                                "lines_added": la,
                                "lines_removed": lr,
                                "source": "rollout",
                            })
                    timeline_seq += 1
                    self.sink.emit("session_timeline", {
                        "session_id": sid, "seq": timeline_seq, "ts": when,
                        "event_type": rtype, "kind": "tool", "tool": self.tool,
                        "agent_id": agent_id or None, "tool_call_id": cid,
                        "entity_table": "tool_invocations", "entity_key": cid,
                        "name": tname, "status": "ok", "duration_ms": dur_ms,
                    })
                    if tr := todo_tracker.record_tool_call(
                        tname, args, ts=when, tool_call_id=cid,
                        agent_id=agent_id, turn_index=current_turn_idx or None,
                        keep_text=self.sink.keep_text,
                    ):
                        timeline_seq += 1
                        self.sink.emit("session_timeline", {
                            "session_id": sid, "seq": timeline_seq, "ts": when,
                            "event_type": "todo.update", "kind": "todo", "tool": self.tool,
                            "agent_id": agent_id or None, "tool_call_id": cid,
                            "interaction_id": current_turn_id or None,
                            "turn_index": current_turn_idx or None,
                            "entity_table": "session_digests", "entity_key": "todos",
                            "name": tr["summary"], "status": tr.get("status"),
                            "preview": tr["summary"],
                        })
                elif rtype == "reasoning":
                    summary = payload.get("summary")
                    enc = payload.get("encrypted_content")
                    parts = [
                        str(s.get("text") or "") for s in summary if isinstance(s, Mapping) and s.get("text")
                    ] if isinstance(summary, list) else []
                    txt = "\n".join(parts)
                    if txt or enc:
                        has_thinking = True
                        has_enc = isinstance(enc, str) and bool(enc)
                        bkind = (
                            "summary_with_encrypted" if (txt and has_enc)
                            else "summary" if txt
                            else "encrypted_only"
                        )
                        tblob = self.sink.store_blob(txt, content_kind="thinking", ts=when) if txt else None
                        self.sink.emit("session_thinking", {
                            "session_id": sid,
                            "thinking_key": stable_key(sid, "cdx-resp-think", rollout_name, line_no),
                            "ts": when,
                            "tool": self.tool,
                            "agent_id": agent_id or None,
                            "interaction_id": current_turn_id or None,
                            "turn_index": current_turn_idx or None,
                            "block_index": 0,
                            "model": current_model,
                            "model_raw": current_model_raw,
                            "provider": "openai-responses",
                            "block_kind": bkind,
                            "has_encrypted_content": has_enc,
                            "encrypted_bytes": len(enc.encode("utf-8", errors="replace")) if has_enc and isinstance(enc, str) else None,
                            "chars": len(txt) or None,
                            "text": (redact_text(txt)[:INLINE_THINKING_PREVIEW_MAX] if (txt and self.sink.keep_text) else None),
                            "blob_hash": tblob,
                        })

        if indexed_titles and sid in indexed_titles:
            _set_title(indexed_titles[sid][0], indexed_titles[sid][1])

        for tr in turns.values():
            tr["duration_ms"] = (tr["ended_at"] - tr["ts"]) * 1000.0 if tr["ended_at"] >= tr["ts"] else None
            self.sink.emit("session_turns", tr)

        if is_subagent and agent_id:
            self.sink.emit("agents", {
                "session_id": sid,
                "agent_id": agent_id,
                "tool": self.tool,
                "started_at": started_at,
                "ended_at": last_activity_at,
                "status": "completed",
                "model": final_model,
                "model_raw": final_model_raw,
                "request_count": request_count,
                "tool_call_count": tool_call_count,
                "input_tokens": total_in,
                "output_tokens": total_out,
                "cache_read_tokens": total_cr,
                "cache_creation_tokens": total_cw,
                "thinking_tokens": total_think,
                "estimated_list_usd": round(est_usd_sum, 6) if priced_reqs > 0 else None,
                "observed_at": last_activity_at,
            })

        # Only emit top-level sessions row for root rollouts (subagent rollouts attach to root session_id).
        if is_subagent:
            return None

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
            priced_requests=priced_reqs, unpriced_requests=unpriced_reqs,
            has_billed_usd=False, has_credits_only=False, has_cache_unreported=False,
        )
        session_row = {
            "session_id": sid,
            "tool": self.tool,
            "cli_version": cli_version,
            "source": "rollout",
            "surface": "cli",
            "data_quality": "exact" if request_count > 0 else "partial",
            "cwd": cwd,
            "project_path": proj,
            "repository": repository,
            "git_branch": git_branch,
            "head_commit": head_commit,
            "title": title or None,
            "title_source": title_source or None,
            "started_at": started_at,
            "last_activity_at": last_activity_at,
            "initial_model": initial_model,
            "initial_model_raw": initial_model_raw,
            "final_model": final_model,
            "final_model_raw": final_model_raw,
            "initial_effort": initial_effort,
            "events_file_bytes": file_bytes,
            "request_count": request_count,
            "turn_count": tasks or user_msgs,
            "tool_call_count": tool_call_count,
            "error_count": error_count,
            "abort_count": abort_count,
            "input_tokens": total_in,
            "output_tokens": total_out,
            "cache_read_tokens": total_cr,
            "cache_creation_tokens": total_cw,
            "thinking_tokens": total_think,
            "estimated_list_usd": round(est_usd_sum, 6) if priced_reqs > 0 else None,
            "cost_quality": cost_quality,
            "unpriced_models": sorted(unpriced_models) or None,
            "lines_added": lines_added,
            "lines_removed": lines_removed,
            "files_changed": len(changed_files),
            "todos_total": todos_total,
            "todos_completed": todos_completed,
            "models_summary": models_summary or None,
            "observed_sources": ["codex-rollout"],
            "ext": session_ext or None,
            "capabilities": build_capabilities(
                token_accounting="delta" if request_count > 0 else "none",
                cache_split=request_count > 0,
                thinking_blocks=has_thinking,
                tool_io=has_tool_io,
                file_diffs=has_file_diffs,
            ),
        }
        self.sink.emit("sessions", session_row)
        self.sink.emit("session_sources", {
            "source_file": str(path),
            "session_id": sid,
            "tool": self.tool,
            "reader_version": READER_VERSION,
            "size_bytes": file_bytes,
            "mtime": file_mtime,
            "bytes_read": file_bytes,
            "status": "ok",
            "indexed_at": time.time(),
            "extracted_features": ["codex-rollout"],
        })
        return session_row

    def read_state_db(
        self,
        db_path: Path,
        *,
        rollout_sessions: set[str] | frozenset[str] = frozenset(),
    ) -> int:
        """Read fallback thread metadata from ``~/.codex/state_*.sqlite`` for sessions without rollouts."""
        if not db_path.is_file():
            return 0
        conn = open_readonly(db_path, "codex-v2-state-db")
        if conn is None:
            return 0
        emitted = 0
        try:
            tables = {
                str(r[0])
                for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
            }
            if "threads" not in tables:
                return 0
            cols = [str(r[1]) for r in conn.execute("PRAGMA table_info(threads)")]
            for row in conn.execute("SELECT * FROM threads"):
                tm = dict(zip(cols, row))
                sid = clean_str(tm.get("id") or tm.get("thread_id"))
                if not sid or sid in rollout_sessions:
                    continue
                cwd = clean_str(tm.get("cwd"))
                self.sink.emit("sessions", {
                    "session_id": sid,
                    "tool": self.tool,
                    "source": "state_db",
                    "surface": "cli",
                    "data_quality": "store_only",
                    "cwd": cwd,
                    "project_path": (project_root(cwd) or cwd) if cwd else None,
                    "git_branch": clean_str(tm.get("git_branch") or tm.get("branch")),
                    "head_commit": clean_str(tm.get("git_sha")),
                    "title": clean_title(tm.get("title")) or None,
                    "title_source": TOOL if clean_title(tm.get("title")) else None,
                    "started_at": valid_ts(tm.get("created_at")),
                    "last_activity_at": valid_ts(tm.get("updated_at") or tm.get("created_at")),
                    "observed_sources": ["codex-state-db"],
                    "capabilities": build_capabilities(token_accounting="none"),
                })
                emitted += 1
        except Exception as exc:  # noqa: BLE001
            log.debug("codex-v2: state db read error %s: %s", db_path, exc)
        finally:
            conn.close()
        return emitted

    def read_codex_home(self, codex_home: Path, *, limit: int | None = None) -> list[str]:
        """Scan ``~/.codex/sessions/**/rollout-*.jsonl[.zst]``, ``session_index.jsonl``, and ``state_*.sqlite``."""
        if not codex_home.is_dir():
            return []
        titles = read_codex_session_index(codex_home)
        sids: list[str] = []
        sess_root = codex_home / "sessions"
        if sess_root.is_dir():
            files = sorted(list(sess_root.rglob("rollout-*.jsonl")) + list(sess_root.rglob("rollout-*.jsonl.zst")))
            for rf in files:
                row = self.read_rollout_file(rf, indexed_titles=titles)
                if row is not None:
                    sids.append(row["session_id"])
                    if limit is not None and len(sids) >= limit:
                        break
        seen = set(sids)
        for dbp in sorted(codex_home.glob("state_*.sqlite")):
            self.read_state_db(dbp, rollout_sessions=seen)
        return sids
