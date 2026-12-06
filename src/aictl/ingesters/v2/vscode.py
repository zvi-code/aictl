# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""VS Code Copilot Chat and Agent Host v2 readers.

Covers all storage layers documented in ``docs/vscode-chat-storage-information-map.md``:
1. ``workspaceStorage/<hash>/chatSessions/<sid>.jsonl`` & ``emptyWindowChatSessions/*.jsonl``
   (full JSON-patch replay: ``promptTokens``, ``completionTokens``, ``promptTokenDetails``,
   ``copilotCredits``, ``result.timings``, ``result.metadata.toolCallRounds``,
   ``thinking.reasoningDurationMs``/``generatedTitle``, ``toolInvocationSerialized``,
   ``hook``, ``textEditGroup``, ``editedFileEvents``, ``workspace.json`` folder resolution).
2. ``workspaceStorage/<hash>/GitHub.copilot-chat/transcripts/<sid>.jsonl`` (via ``CopilotEventsReader``).
3. ``workspaceStorage/<hash>/GitHub.copilot-chat/debug-logs/**/*.jsonl`` and ``models.json``.
4. ``workspaceStorage/<hash>/chatEditingSessions/<sid>/state.json``.
5. ``globalStorage/github.copilot-chat/session-store.db`` (via ``CopilotStoreV2Reader``).
6. ``globalStorage/agent-host.db`` (``sessions_v2``, ``chats_v2``, ``session_chat_state``,
   ``session_aliases`` linking ``ahp-chat://`` <-> ``copilotcli:/<uuid>`` and tool-spawn
   parent lineage) + ``agent-host-config.json``.
7. Workspace & global ``memory-tool/`` config/memory snapshots.
"""

from __future__ import annotations

import hashlib
import json
import logging
import re
import time
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from ...tool_targets import describe_call, split_mcp
from .. import loaded_files
from .._common import decode_file_uri, open_readonly, project_root
from ..session_titles import PROMPT, USER, clean_title
from .copilot import CopilotEventsReader, CopilotStoreV2Reader
from .models import (
    canonicalize_model,
    classify_tool_category,
    cost_quality_for_session,
    detect_test_command,
    estimate_request_cost,
)
from .observer import SchemaObserver, bound_ext_value, stable_key, sweep_keys
from .process_tracking import TodoProcessTracker
from .sink import (
    INLINE_RESULT_PREVIEW_MAX,
    INLINE_TEXT_PREVIEW_MAX,
    INLINE_THINKING_PREVIEW_MAX,
    V2Sink,
    build_capabilities,
    clean_float,
    clean_int,
    clean_str,
    redact_text,
    valid_ts,
)

log = logging.getLogger(__name__)

READER_VERSION = 16

_PROVIDER_URI_RE = re.compile(r"^[a-zA-Z0-9._+-]+:/+(.+)$")

_VSCODE_REQUEST_KNOWN_KEYS = frozenset({
    "requestId", "responseId", "timestamp", "responseTimestamp", "agent", "modelId",
    "modeInfo", "modelConfiguration", "message", "variableData", "contentReferences",
    "codeCitations", "promptTokens", "completionTokens", "promptTokenDetails",
    "copilotCredits", "elapsedMs", "timeSpentWaiting", "modelState", "result",
    "response", "editedFileEvents", "confirmation", "followups", "outputBuffer",
    "isSystemInitiated", "systemInitiatedLabel", "terminalExecutionId",
    "hiddenFromTranscript", "vote", "voteDownReason", "isCanceled", "responseMarkdownInfo",
    "shouldBeRemovedOnSend", "slashCommand",
})


def extract_provider_session_id(uri: str | None) -> tuple[str | None, str | None]:
    """Extract ``(provider, session_id)`` from URIs like ``copilotcli:/<uuid>`` or ``ahp-chat://<id>``."""
    if not isinstance(uri, str) or not uri.strip():
        return None, None
    s = uri.strip()
    if ":/" in s:
        provider, _, rest = s.partition(":/")
        sid = rest.lstrip("/")
        if sid:
            # Strip trailing query/fragment if any
            sid = sid.split("?", 1)[0].split("#", 1)[0]
            return provider.lower(), sid
    return None, s


def read_workspace_folder(workspace_dir: Path) -> str | None:
    """Resolve ``workspaceStorage/<hash>/workspace.json`` to a decoded folder/workspace path."""
    ws_json = workspace_dir / "workspace.json"
    if not ws_json.is_file():
        return None
    try:
        obj = json.loads(ws_json.read_text(encoding="utf-8", errors="replace"))
    except (OSError, ValueError):
        return None
    if not isinstance(obj, Mapping):
        return None
    uri = obj.get("folder") or obj.get("workspace")
    if isinstance(uri, str) and uri:
        return decode_file_uri(uri)
    return None


def _apply_json_patch(state: dict[str, Any], line_obj: Mapping[str, Any]) -> dict[str, Any]:
    """Apply one VS Code ``chatSessions/*.jsonl`` snapshot/patch record onto *state*."""
    kind = line_obj.get("kind")
    val = line_obj.get("v")
    if kind == 0:
        return dict(val) if isinstance(val, Mapping) else state
    path = line_obj.get("k")
    if not isinstance(path, list) or not path:
        return state

    # Navigate to parent container creating intermediate dicts/lists as needed.
    cur: Any = state
    for idx, seg in enumerate(path[:-1]):
        nxt = path[idx + 1]
        if isinstance(seg, int):
            if not isinstance(cur, list):
                return state
            while len(cur) <= seg:
                cur.append([] if isinstance(nxt, int) else {})
            if cur[seg] is None:
                cur[seg] = [] if isinstance(nxt, int) else {}
            cur = cur[seg]
        else:
            key = str(seg)
            if not isinstance(cur, dict):
                return state
            if key not in cur or cur[key] is None:
                cur[key] = [] if isinstance(nxt, int) else {}
            cur = cur[key]

    last = path[-1]
    if kind == 1:
        if isinstance(last, int) and isinstance(cur, list):
            while len(cur) <= last:
                cur.append(None)
            cur[last] = val
        elif isinstance(cur, dict):
            cur[str(last)] = val
    elif kind == 2:
        # Splice/append list `val` at `path`, optionally truncating to index `i`.
        trunc_i = line_obj.get("i")
        if isinstance(last, int) and isinstance(cur, list):
            while len(cur) <= last:
                cur.append([])
            target = cur[last]
            if not isinstance(target, list):
                target = []
                cur[last] = target
        elif isinstance(cur, dict):
            key = str(last)
            target = cur.get(key)
            if not isinstance(target, list):
                target = []
                cur[key] = target
        else:
            return state
        if isinstance(trunc_i, int) and not isinstance(trunc_i, bool) and trunc_i >= 0:
            del target[trunc_i:]
        if isinstance(val, list):
            target.extend(val)
        elif val is not None:
            target.append(val)
    return state


def replay_vscode_chat_jsonl(path: Path) -> dict[str, Any] | None:
    """Replay a VS Code ``chatSessions/<sid>.jsonl`` snapshot + patch log to its full state."""
    if not path.is_file():
        return None
    state: dict[str, Any] = {}
    parsed_any = False
    try:
        with open(path, encoding="utf-8", errors="replace") as fh:
            for raw in fh:
                line = raw.strip()
                if not line:
                    continue
                try:
                    obj = json.loads(line)
                except ValueError:
                    continue
                if isinstance(obj, Mapping):
                    state = _apply_json_patch(state, obj)
                    parsed_any = True
    except OSError as exc:
        log.debug("vscode-v2: cannot read %s: %s", path, exc)
        return None
    return state if parsed_any else None


def _extract_uri_path(obj: Any) -> str | None:
    if isinstance(obj, str) and obj:
        return decode_file_uri(obj) if obj.startswith("file:") else obj
    if isinstance(obj, Mapping):
        for k in ("fsPath", "path", "external"):
            v = obj.get(k)
            if isinstance(v, str) and v:
                return decode_file_uri(v) if v.startswith("file:") else v
    return None


class VSCodeSessionReader:
    """Reads VS Code chat sessions, extension transcripts, debug logs, editing sessions, and memory."""

    def __init__(
        self,
        sink: V2Sink,
        *,
        observer: SchemaObserver | None = None,
        tool: str = "copilot-vscode",
        surface: str = "vscode",
    ) -> None:
        self.sink = sink
        self.observer = observer
        self.tool = tool
        self.surface = surface

    def read_chat_session_file(
        self,
        chat_path: Path,
        *,
        workspace_folder: str | None = None,
        fallback_ts: float | None = None,
    ) -> dict[str, Any] | None:
        """Replay one ``chatSessions/<sid>.jsonl`` (or ``emptyWindowChatSessions/<sid>.jsonl``) into v2 tables."""
        state = replay_vscode_chat_jsonl(chat_path)
        if not state:
            return None
        try:
            st = chat_path.stat()
            file_bytes = st.st_size
            file_mtime = valid_ts(st.st_mtime)
        except OSError:
            file_bytes = None
            file_mtime = None

        raw_sid = clean_str(state.get("sessionId")) or chat_path.stem
        sid = raw_sid
        created_ts = valid_ts(state.get("creationDate")) or fallback_ts or file_mtime
        last_ts = created_ts
        cwd = workspace_folder
        if not cwd and isinstance(state.get("repoData"), Mapping):
            cwd = _extract_uri_path(state["repoData"].get("rootUri"))
        proj = (project_root(cwd) or cwd) if cwd else None

        title = clean_title(state.get("customTitle")) or ""
        title_source = USER if title else ""
        initial_location = clean_str(state.get("initialLocation"))
        responder = clean_str(state.get("responderUsername"))

        requests_list = state.get("requests") if isinstance(state.get("requests"), list) else []
        timeline_seq = 0
        req_count = 0
        turn_count = 0
        tool_count = 0
        error_count = 0
        hook_runs = 0
        hook_failures = 0
        total_in = 0
        total_out = 0
        total_cr = 0
        total_cw = 0
        total_credits = 0.0
        has_credits = False
        has_thinking = False
        has_tool_io = False
        has_permissions = False
        has_hooks = False
        has_file_diffs = False
        has_timings = False
        has_cache_split = False
        has_cache_unreported = False
        priced_reqs = 0
        unpriced_reqs = 0
        est_list_usd = 0.0
        unpriced_models: set[str] = set()
        models_summary: dict[str, dict[str, Any]] = {}
        changed_files: set[str] = set()
        loaded_files_seen: set[tuple[str, str]] = set()
        agents_seen: dict[str, dict[str, Any]] = {}
        initial_model: str | None = None
        initial_model_raw: str | None = None
        final_model: str | None = None
        final_model_raw: str | None = None
        modes: set[str] = set()
        last_mode: str | None = None
        todo_tracker = TodoProcessTracker()

        # Selected model from inputState if present
        input_state = state.get("inputState") if isinstance(state.get("inputState"), Mapping) else {}
        if isinstance(input_state.get("selectedModel"), Mapping):
            sm_id = input_state["selectedModel"].get("identifier") or (
                input_state["selectedModel"].get("metadata", {}).get("id")
                if isinstance(input_state["selectedModel"].get("metadata"), Mapping)
                else None
            )
            c, r = canonicalize_model(sm_id)
            if c:
                initial_model, initial_model_raw = c, r

        for idx, req in enumerate(requests_list):
            if not isinstance(req, Mapping):
                continue
            turn_count += 1
            req_id = clean_str(req.get("requestId")) or f"req-{idx}"
            resp_id = clean_str(req.get("responseId"))
            ts = valid_ts(req.get("timestamp")) or created_ts or file_mtime or time.time()
            resp_ts = valid_ts(req.get("responseTimestamp"))
            model_state = req.get("modelState") if isinstance(req.get("modelState"), Mapping) else {}
            completed_ts = valid_ts(model_state.get("completedAt")) or resp_ts
            if ts:
                created_ts = min(created_ts, ts) if created_ts else ts
                last_ts = max(last_ts, ts) if last_ts else ts
            if completed_ts:
                last_ts = max(last_ts, completed_ts) if last_ts else completed_ts

            mode_info = req.get("modeInfo") if isinstance(req.get("modeInfo"), Mapping) else {}
            mode_name = clean_str(mode_info.get("modeId") or mode_info.get("modeInstructions"))
            if mode_name:
                modes.add(mode_name)
                last_mode = mode_name

            result = req.get("result") if isinstance(req.get("result"), Mapping) else {}
            res_meta = result.get("metadata") if isinstance(result.get("metadata"), Mapping) else {}
            timings = result.get("timings") if isinstance(result.get("timings"), Mapping) else {}
            err_details = result.get("errorDetails") if isinstance(result.get("errorDetails"), Mapping) else {}
            is_err = bool(err_details) or bool(req.get("isCanceled"))

            # Resolve model (prefer resolvedModel > modelId)
            raw_model_val = res_meta.get("resolvedModel") or req.get("modelId")
            canon_model, raw_model = canonicalize_model(raw_model_val)
            if canon_model:
                if initial_model is None:
                    initial_model, initial_model_raw = canon_model, raw_model
                final_model, final_model_raw = canon_model, raw_model

            # Prompt text & attachments/prompt_files
            msg_obj = req.get("message") if isinstance(req.get("message"), Mapping) else {}
            user_text = msg_obj.get("text") if isinstance(msg_obj.get("text"), str) else ""
            if user_text and not title:
                title = clean_title(user_text[:200])
                title_source = PROMPT
            var_data = req.get("variableData") if isinstance(req.get("variableData"), Mapping) else {}
            variables = var_data.get("variables") if isinstance(var_data.get("variables"), list) else []
            attachments: list[dict[str, Any]] = []
            prompt_files: list[str] = []
            for v in variables:
                if not isinstance(v, Mapping):
                    continue
                vpath = _extract_uri_path(v.get("value"))
                attachments.append({
                    "kind": clean_str(v.get("kind")),
                    "name": clean_str(v.get("name")),
                    "path": vpath,
                })
                kind = str(v.get("kind") or "").lower()
                if vpath and (
                    "prompt" in kind or "instruction" in kind
                    or vpath.lower().endswith((".prompt.md", ".instructions.md", "copilot-instructions.md", "agents.md", "claude.md"))
                ):
                    prompt_files.append(vpath)
                    how = "prompt_file" if vpath.lower().endswith(".prompt.md") else loaded_files.INSTRUCTIONS
                    if (vpath, how) not in loaded_files_seen:
                        loaded_files_seen.add((vpath, how))
                        self.sink.emit("session_loaded_files", {
                            "session_id": sid, "path": vpath, "how": how, "ts": ts, "tool": self.tool,
                        })

            u_bytes = len(user_text.encode("utf-8", errors="replace")) if user_text else 0
            u_blob = self.sink.store_blob(user_text, content_kind="user_message", ts=ts) if user_text else None
            self.sink.emit("session_messages", {
                "session_id": sid,
                "message_key": f"vsc-u:{req_id}",
                "ts": ts,
                "tool": self.tool,
                "interaction_id": req_id,
                "turn_index": turn_count,
                "message_id": req_id,
                "role": "user",
                "source": "vscode-chat",
                "text_bytes": u_bytes,
                "text": (redact_text(user_text)[:INLINE_TEXT_PREVIEW_MAX] if (user_text and self.sink.keep_text) else None),
                "blob_hash": u_blob,
                "attachments": attachments or None,
                "prompt_files": prompt_files or None,
            })

            # Prompt token breakdown (promptTokenDetails) -> session_context_items!
            prompt_tokens = clean_int(req.get("promptTokens"))
            if prompt_tokens is None:
                prompt_tokens = clean_int(res_meta.get("promptTokens"))
            completion_tokens = clean_int(req.get("completionTokens"))
            if completion_tokens is None:
                completion_tokens = clean_int(res_meta.get("outputTokens"))

            pt_details = req.get("promptTokenDetails") if isinstance(req.get("promptTokenDetails"), list) else []
            for ptd in pt_details:
                if not isinstance(ptd, Mapping):
                    continue
                cat = clean_str(ptd.get("category")) or "prompt"
                lbl = clean_str(ptd.get("label")) or cat
                pct = clean_float(ptd.get("percentageOfPrompt"))
                est_tok = int(round((prompt_tokens or 0) * (pct / 100.0))) if (prompt_tokens and pct is not None) else None
                self.sink.emit("session_context_items", {
                    "session_id": sid,
                    "agent_id": "",
                    "window_id": "",
                    "kind": f"vscode_{cat.lower().replace(' ', '_')}",
                    "name": lbl[:300],
                    "ts": ts,
                    "tool": self.tool,
                    "tokens": est_tok,
                    "estimated": True,
                    "removed": False,
                })

            # Response parts: markdown, thinking, toolInvocationSerialized, hook, textEditGroup, mcpServersStarting
            response_parts = req.get("response") if isinstance(req.get("response"), list) else []
            md_chunks: list[str] = []
            turn_thinking_chars = 0
            turn_thinking_blocks = 0
            turn_thinking_ms = 0.0
            turn_tools = 0
            turn_errors = 1 if is_err else 0
            turn_files = 0
            thinking_idx = 0

            for part_idx, part in enumerate(response_parts):
                if not isinstance(part, Mapping):
                    continue
                pkind = part.get("kind")
                if pkind is None:
                    val_str = part.get("value")
                    if isinstance(val_str, str) and val_str:
                        md_chunks.append(val_str)
                elif pkind == "thinking":
                    has_thinking = True
                    t_val = part.get("value")
                    t_text = "\n".join(str(x) for x in t_val) if isinstance(t_val, list) else (str(t_val) if isinstance(t_val, str) else "")
                    t_dur = clean_float(part.get("reasoningDurationMs"))
                    t_title = clean_str(part.get("generatedTitle"), max_len=200)
                    t_chars = len(t_text)
                    turn_thinking_chars += t_chars
                    turn_thinking_blocks += 1
                    if t_dur is not None:
                        turn_thinking_ms += t_dur
                    t_blob = self.sink.store_blob(t_text, content_kind="thinking", ts=ts) if t_text else None
                    self.sink.emit("session_thinking", {
                        "session_id": sid,
                        "thinking_key": stable_key(sid, "vscode-chat", idx, req_id, part_idx),
                        "ts": ts,
                        "tool": self.tool,
                        "interaction_id": req_id,
                        "turn_index": turn_count,
                        "request_key": req_id,
                        "message_id": resp_id,
                        "block_index": thinking_idx,
                        "model": canon_model,
                        "model_raw": raw_model,
                        "provider": "vscode-chat",
                        "block_kind": "visible" if t_text else "empty",
                        "chars": t_chars or None,
                        "text": (redact_text(t_text)[:INLINE_THINKING_PREVIEW_MAX] if (t_text and self.sink.keep_text) else None),
                        "blob_hash": t_blob,
                        "duration_ms": t_dur,
                        "title": t_title,
                    })
                    thinking_idx += 1
                elif pkind == "toolInvocationSerialized":
                    tool_count += 1
                    turn_tools += 1
                    tcid = clean_str(part.get("toolCallId")) or f"{req_id}:t:{part_idx}"
                    tool_id = clean_str(part.get("toolId")) or "unknown"
                    src_obj = part.get("source") if isinstance(part.get("source"), Mapping) else {}
                    src_type = clean_str(src_obj.get("type"))
                    src_label = clean_str(src_obj.get("label"))
                    mcp_srv, mcp_tl = split_mcp(
                        tool_id,
                        server=src_label if (src_type and "mcp" in src_type.lower() and src_label) else "",
                    )
                    sub_id = clean_str(part.get("subAgentInvocationId"))
                    if sub_id:
                        ag = agents_seen.setdefault(sub_id, {
                            "session_id": sid, "agent_id": sub_id, "tool": self.tool,
                            "parent_tool_call_id": tcid, "started_at": ts, "ended_at": completed_ts,
                            "status": "completed" if part.get("isComplete") else "unknown",
                            "model": canon_model, "model_raw": raw_model,
                            "tool_call_count": 0, "request_count": 0,
                        })
                        ag["tool_call_count"] += 1

                    # Extract terminal command or structured toolSpecificData
                    tsd = part.get("toolSpecificData") if isinstance(part.get("toolSpecificData"), Mapping) else {}
                    args_map: dict[str, Any] = {}
                    cmd_line = tsd.get("commandLine")
                    if isinstance(cmd_line, Mapping) and isinstance(cmd_line.get("original"), str):
                        args_map["command"] = cmd_line["original"]
                    elif isinstance(cmd_line, str):
                        args_map["command"] = cmd_line
                    if isinstance(tsd.get("todoList"), list):
                        args_map["todoList"] = tsd["todoList"]
                    desc = describe_call(tool_id, args_map, keep_text=self.sink.keep_text, server_hint=mcp_srv)
                    is_test, test_lbl = detect_test_command(args_map.get("command"))

                    # Confirmation metadata -> permission_events
                    conf_obj = part.get("isConfirmed") if isinstance(part.get("isConfirmed"), Mapping) else {}
                    conf_type = conf_obj.get("type")
                    confirm_str: str | None = None
                    if conf_type is not None:
                        has_permissions = True
                        # VS Code ToolConfirmKind: 0=ConfirmationNotNeeded, 1=Denied, 2=LmServicePerToolCountLimit, 3=UserAction, 4=Setting
                        confirm_map = {0: "auto", 1: "denied", 2: "auto", 3: "approved", 4: "approved_setting"}
                        confirm_str = confirm_map.get(conf_type, str(conf_type)) if isinstance(conf_type, int) else str(conf_type)
                        self.sink.emit("permission_events", {
                            "session_id": sid,
                            "request_id": f"vsc-perm:{tcid}",
                            "ts": ts,
                            "tool": self.tool,
                            "agent_id": sub_id,
                            "interaction_id": req_id,
                            "turn_index": turn_count,
                            "tool_call_id": tcid,
                            "kind": src_type or "tool",
                            "decision": confirm_str,
                            "decision_source": clean_str(conf_obj.get("reason")),
                        })

                    res_det = part.get("resultDetails")
                    is_t_err = isinstance(res_det, Mapping) and bool(res_det.get("isError"))
                    if is_t_err:
                        turn_errors += 1
                        error_count += 1
                    self.sink.emit("tool_invocations", {
                        "session_id": sid,
                        "tool_call_id": tcid,
                        "ts": ts,
                        "completed_at": completed_ts,
                        "tool": self.tool,
                        "source": "vscode-chat",
                        "agent_id": sub_id,
                        "interaction_id": req_id,
                        "turn_index": turn_count,
                        "request_key": req_id,
                        "tool_name": tool_id,
                        "tool_title": clean_str(part.get("generatedTitle"), max_len=200),
                        "category": classify_tool_category(tool_id, mcp_srv),
                        "mcp_server": mcp_srv or None,
                        "mcp_tool": mcp_tl or None,
                        "target_kind": desc.get("target_kind") or None,
                        "target": desc.get("target") or None,
                        "command_name": desc.get("command_name") or None,
                        "command_sub": desc.get("command_sub") or None,
                        "command_chain": desc.get("command_chain") or None,
                        "is_error": is_t_err,
                        "is_test_run": is_test,
                        "test_label": test_lbl,
                        "is_edit": classify_tool_category(tool_id, mcp_srv) == "edit",
                        "confirm": confirm_str,
                        "ext": {"source_type": src_type, "source_label": src_label} if (src_type or src_label) else None,
                    })
                    if not is_t_err and args_map:
                        if tr := todo_tracker.record_tool_call(
                            tool_id, args_map, ts=completed_ts or ts, tool_call_id=tcid,
                            agent_id=sub_id, turn_index=turn_count, keep_text=self.sink.keep_text,
                        ):
                            timeline_seq += 1
                            self.sink.emit("session_timeline", {
                                "session_id": sid, "seq": timeline_seq, "ts": completed_ts or ts,
                                "event_type": "todo.update", "kind": "todo", "tool": self.tool,
                                "agent_id": sub_id, "interaction_id": req_id, "turn_index": turn_count,
                                "tool_call_id": tcid, "entity_table": "session_digests", "entity_key": "todos",
                                "name": tr["summary"], "status": tr.get("status"), "preview": tr["summary"],
                            })
                    if self.sink.keep_text and (args_map or res_det):
                        has_tool_io = True
                        r_txt = json.dumps(res_det, ensure_ascii=False, default=str) if res_det else ""
                        self.sink.emit("tool_io_text", {
                            "session_id": sid,
                            "tool_call_id": tcid,
                            "ts": ts,
                            "agent_id": sub_id,
                            "tool_name": tool_id,
                            "input": args_map or None,
                            "result_preview": redact_text(r_txt[:INLINE_RESULT_PREVIEW_MAX]) if r_txt else None,
                        })
                elif pkind == "hook":
                    has_hooks = True
                    hook_runs += 1
                    hid = stable_key(sid, req_id, "hook", part_idx)
                    self.sink.emit("hook_executions", {
                        "session_id": sid,
                        "hook_call_id": hid,
                        "ts": ts,
                        "tool": self.tool,
                        "source": "vscode-chat",
                        "interaction_id": req_id,
                        "turn_index": turn_count,
                        "hook_type": clean_str(part.get("hookType")) or "hook",
                        "success": True,
                    })
                elif pkind == "textEditGroup":
                    fpath = _extract_uri_path(part.get("uri"))
                    if fpath:
                        has_file_diffs = True
                        changed_files.add(fpath)
                        turn_files += 1
                        self.sink.emit("file_events", {
                            "session_id": sid,
                            "file_event_key": stable_key(sid, req_id, "editgrp", part_idx, fpath),
                            "ts": ts,
                            "tool": self.tool,
                            "interaction_id": req_id,
                            "turn_index": turn_count,
                            "tool_name": "textEditGroup",
                            "action": "edit",
                            "path": fpath,
                            "source": "vscode-chat",
                        })
                elif pkind == "mcpServersStarting":
                    srvs = part.get("didStartServerIds")
                    if isinstance(srvs, list) and srvs:
                        self.sink.emit("session_config_events", {
                            "session_id": sid,
                            "event_id": stable_key(sid, req_id, "mcpstart", part_idx),
                            "ts": ts,
                            "tool": self.tool,
                            "interaction_id": req_id,
                            "turn_index": turn_count,
                            "kind": "mcp_servers_starting",
                            "detail": {"servers": srvs},
                        })

            # Also record editedFileEvents on the request
            for ef_idx, ef in enumerate(req.get("editedFileEvents") or ()):
                if not isinstance(ef, Mapping):
                    continue
                fpath = _extract_uri_path(ef.get("uri") or ef.get("path"))
                if fpath:
                    has_file_diffs = True
                    changed_files.add(fpath)
                    turn_files += 1
                    self.sink.emit("file_events", {
                        "session_id": sid,
                        "file_event_key": stable_key(sid, req_id, "editedFile", ef_idx, fpath),
                        "ts": ts,
                        "tool": self.tool,
                        "interaction_id": req_id,
                        "turn_index": turn_count,
                        "action": clean_str(ef.get("eventKind")) or "edit",
                        "path": fpath,
                        "source": "vscode-chat",
                    })

            # Emit assistant message if markdown parts exist
            asst_text = "".join(md_chunks)
            if asst_text:
                a_blob = self.sink.store_blob(asst_text, content_kind="assistant_message", ts=completed_ts or ts)
                self.sink.emit("session_messages", {
                    "session_id": sid,
                    "message_key": f"vsc-a:{resp_id or req_id}",
                    "ts": completed_ts or ts,
                    "tool": self.tool,
                    "interaction_id": req_id,
                    "turn_index": turn_count,
                    "request_key": req_id,
                    "message_id": resp_id,
                    "role": "assistant",
                    "source": "vscode-chat",
                    "text_bytes": len(asst_text.encode("utf-8", errors="replace")),
                    "text": (redact_text(asst_text)[:INLINE_TEXT_PREVIEW_MAX] if self.sink.keep_text else None),
                    "blob_hash": a_blob,
                })

            # Request row: timings, credits, tokens, cache_details_reported
            credits = clean_float(req.get("copilotCredits"))
            if credits is not None:
                has_credits = True
                total_credits += credits
            dur_ms = clean_float(req.get("elapsedMs")) or clean_float(timings.get("totalElapsed"))
            ttft_ms = clean_float(timings.get("firstProgress"))
            if dur_ms is not None or ttft_ms is not None:
                has_timings = True

            # VS Code chatSessions usually report total promptTokens without cache_read breakdown -> cache_details_reported=False!
            cache_read = clean_int(res_meta.get("cacheReadTokens"))
            cache_write = clean_int(res_meta.get("cacheWriteTokens"))
            cache_reported = (cache_read is not None or cache_write is not None)
            if cache_reported:
                has_cache_split = True
            elif prompt_tokens:
                has_cache_unreported = True
            in_tok = max(0, (prompt_tokens or 0) - (cache_read or 0) - (cache_write or 0))
            out_tok = completion_tokens or 0

            est_usd, priced = estimate_request_cost(
                canon_model, in_tok, out_tok, cache_read or 0, cache_write or 0,
                ts=ts, cache_details_reported=cache_reported,
            )
            if priced and est_usd is not None:
                est_list_usd += est_usd
                priced_reqs += 1
            else:
                unpriced_reqs += 1
                if canon_model and cache_reported:
                    unpriced_models.add(canon_model)

            req_count += 1
            total_in += in_tok
            total_out += out_tok
            total_cr += cache_read or 0
            total_cw += cache_write or 0
            if canon_model:
                slot = models_summary.setdefault(canon_model, {
                    "requests": 0, "input_tokens": 0, "output_tokens": 0,
                    "cache_read_tokens": 0, "cache_creation_tokens": 0, "credits": 0.0,
                })
                slot["requests"] += 1
                slot["input_tokens"] += in_tok
                slot["output_tokens"] += out_tok
                slot["cache_read_tokens"] += cache_read or 0
                slot["cache_creation_tokens"] += cache_write or 0
                if credits is not None:
                    slot["credits"] = round(slot["credits"] + credits, 4)

            req_ext = sweep_keys(
                req,
                _VSCODE_REQUEST_KNOWN_KEYS,
                observer=self.observer,
                tool=self.tool,
                source_kind="vscode-chat-session",
                entity_type="request",
                ts=ts,
            )
            if res_meta.get("toolCallRounds"):
                req_ext = {**(req_ext or {}), "tool_call_rounds": len(res_meta["toolCallRounds"])}
            if req.get("timeSpentWaiting") is not None:
                req_ext = {**(req_ext or {}), "time_spent_waiting_ms": clean_float(req.get("timeSpentWaiting"))}
            sc = req.get("slashCommand")
            slash_command = clean_str(sc.get("name") or sc.get("command")) if isinstance(sc, Mapping) else clean_str(sc)
            if isinstance(sc, Mapping) and slash_command is None:
                req_ext = {**(req_ext or {}), "slashCommand": bound_ext_value(sc)}

            self.sink.emit("requests", {
                "session_id": sid,
                "request_key": req_id,
                "ts": ts,
                "tool": self.tool,
                "source": "vscode-chat",
                "interaction_id": req_id,
                "turn_index": turn_count,
                "service_request_id": clean_str(res_meta.get("responseId")) or resp_id,
                "message_id": clean_str(res_meta.get("modelMessageId")) or resp_id,
                "model": canon_model,
                "model_raw": raw_model,
                "requested_model": canonicalize_model(req.get("modelId"))[0],
                "response_model": canonicalize_model(res_meta.get("resolvedModel"))[0],
                "input_tokens": in_tok if prompt_tokens is not None else None,
                "output_tokens": out_tok if completion_tokens is not None else None,
                "cache_read_tokens": cache_read,
                "cache_creation_tokens": cache_write,
                "cache_details_reported": cache_reported,
                "premium_multiplier": credits,
                "estimated_list_usd": est_usd,
                "duration_ms": dur_ms,
                "ttft_ms": ttft_ms,
                "thinking_ms": turn_thinking_ms if turn_thinking_ms > 0 else None,
                "thinking_provider": "vscode-chat" if turn_thinking_blocks else None,
                "thinking_chars": turn_thinking_chars or None,
                "thinking_visible_blocks": turn_thinking_blocks or None,
                "num_tool_calls": turn_tools or None,
                "is_error": is_err,
                "error_type": clean_str(err_details.get("code")) or ("canceled" if req.get("isCanceled") else None),
                "error_message": clean_str(err_details.get("message"), max_len=500),
                "ext": req_ext,
            })

            # Emit session_turns row
            self.sink.emit("session_turns", {
                "session_id": sid,
                "interaction_id": req_id,
                "turn_index": turn_count,
                "tool": self.tool,
                "ts": ts,
                "ended_at": completed_ts,
                "duration_ms": dur_ms,
                "origin": "system" if req.get("isSystemInitiated") else "user",
                "slash_command": slash_command,
                "agent_mode": mode_name,
                "aborted": bool(req.get("isCanceled")),
                "prompt_bytes": u_bytes or None,
                "has_attachments": bool(attachments),
                "attachment_count": len(attachments) or None,
                "own_request_count": 1,
                "tool_call_count": turn_tools,
                "error_count": turn_errors,
                "api_error_count": 1 if err_details else 0,
                "ended_with_api_error": bool(err_details),
                "files_changed": turn_files,
                "input_tokens": in_tok,
                "output_tokens": out_tok,
                "cache_read_tokens": cache_read or 0,
                "cache_creation_tokens": cache_write or 0,
                "thinking_chars": turn_thinking_chars or None,
                "thinking_visible_blocks": turn_thinking_blocks or None,
                "thinking_ms": turn_thinking_ms if turn_thinking_ms > 0 else None,
                "estimated_list_usd": est_usd,
            })

            timeline_seq += 1
            self.sink.emit("session_timeline", {
                "session_id": sid,
                "seq": timeline_seq,
                "ts": ts,
                "event_type": "vscode.chat.request",
                "kind": "turn",
                "tool": self.tool,
                "interaction_id": req_id,
                "turn_index": turn_count,
                "entity_table": "requests",
                "entity_key": req_id,
                "name": canon_model,
                "status": "error" if is_err else "ok",
                "duration_ms": dur_ms,
                "preview": (redact_text(user_text)[:240] if (user_text and self.sink.keep_text) else None),
            })

        # Emit discovered subagents
        for ag in agents_seen.values():
            self.sink.emit("agents", ag)

        todos_total: int | None = None
        todos_completed: int | None = None
        session_ext: dict[str, Any] = {}
        if initial_location:
            session_ext["initial_location"] = initial_location
        if todo_tracker.has_data:
            todo_ts = last_ts or created_ts or file_mtime or time.time()
            if emitted := todo_tracker.emit_digest(self.sink, session_id=sid, tool=self.tool, ts=todo_ts):
                todos_total, todos_completed = emitted
            if ext_todos := todo_tracker.build_session_ext():
                session_ext["todos"] = ext_todos

        token_acct = "exact" if has_cache_split else ("estimate" if (total_in or total_out) else "none")
        cost_quality = cost_quality_for_session(
            priced_requests=priced_reqs,
            unpriced_requests=unpriced_reqs,
            has_billed_usd=False,
            has_credits_only=has_credits,
            has_cache_unreported=has_cache_unreported,
        )
        session_row = {
            "session_id": sid,
            "tool": self.tool,
            "producer": responder or "vscode-chat",
            "client_name": "vscode",
            "source": "vscode-chat",
            "surface": self.surface,
            "data_quality": "exact" if has_cache_split else "partial",
            "quality_reason": None if has_cache_split else "promptTokens without cache split; list USD omitted",
            "cwd": cwd,
            "project_path": proj,
            "title": title or None,
            "title_source": title_source or None,
            "started_at": created_ts,
            "last_activity_at": last_ts,
            "initial_model": initial_model,
            "initial_model_raw": initial_model_raw,
            "final_model": final_model,
            "final_model_raw": final_model_raw,
            "last_mode": last_mode,
            "modes": sorted(modes) or None,
            "events_file_bytes": file_bytes,
            "request_count": req_count,
            "turn_count": turn_count,
            "tool_call_count": tool_count,
            "subagent_count": len(agents_seen),
            "error_count": error_count,
            "hook_runs": hook_runs,
            "hook_failures": hook_failures,
            "input_tokens": total_in,
            "output_tokens": total_out,
            "cache_read_tokens": total_cr,
            "cache_creation_tokens": total_cw,
            "premium_requests": round(total_credits, 4) if has_credits else None,
            "estimated_list_usd": round(est_list_usd, 6) if priced_reqs > 0 else None,
            "cost_quality": cost_quality,
            "unpriced_models": sorted(unpriced_models) or None,
            "files_changed": len(changed_files),
            "todos_total": todos_total,
            "todos_completed": todos_completed,
            "models_summary": models_summary or None,
            "observed_sources": ["vscode-chat-session"],
            "capabilities": build_capabilities(
                token_accounting=token_acct,
                cache_split=has_cache_split,
                thinking_blocks=has_thinking,
                subagent_attribution=bool(agents_seen),
                tool_io=has_tool_io,
                permissions=has_permissions,
                hooks=has_hooks,
                file_diffs=has_file_diffs,
                credits=has_credits,
                timings=has_timings,
                extra={"initial_location": initial_location} if initial_location else None,
            ),
            "ext": session_ext or None,
        }
        self.sink.emit("sessions", session_row)
        self.sink.emit("session_sources", {
            "source_file": str(chat_path),
            "session_id": sid,
            "tool": self.tool,
            "reader_version": READER_VERSION,
            "size_bytes": file_bytes,
            "mtime": file_mtime,
            "bytes_read": file_bytes,
            "status": "ok",
            "indexed_at": time.time(),
            "extracted_features": ["vscode-chat-session"],
        })
        return session_row

    def read_extension_transcript(self, transcript_path: Path, *, workspace_folder: str | None = None) -> dict[str, Any] | None:
        """Read ``GitHub.copilot-chat/transcripts/<sid>.jsonl`` via shared ``CopilotEventsReader``."""
        if not transcript_path.is_file():
            return None
        sid = transcript_path.stem
        reader = CopilotEventsReader(
            sid,
            self.sink,
            tool=self.tool,
            surface=self.surface,
            observer=self.observer,
            source_label="vscode-transcript",
        )
        if workspace_folder:
            reader.cwd = workspace_folder
            reader.project_path = project_root(workspace_folder) or workspace_folder
        n = reader.feed_file(transcript_path)
        if n == 0:
            return None
        return reader.finalize()

    def read_debug_log(self, log_path: Path, *, workspace_folder: str | None = None) -> int:
        """Read a ``GitHub.copilot-chat/debug-logs/**/*.jsonl`` span file. Returns span count."""
        if not log_path.is_file():
            return 0
        count = 0
        try:
            with open(log_path, encoding="utf-8", errors="replace") as fh:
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
                    count += 1
                    sid = clean_str(obj.get("sid")) or log_path.parent.name
                    span_id = clean_str(obj.get("spanId")) or f"{log_path.stem}:{line_no}"
                    stype = clean_str(obj.get("type")) or ""
                    ts = valid_ts(obj.get("ts"))
                    dur = clean_float(obj.get("dur"))
                    attrs = obj.get("attrs") if isinstance(obj.get("attrs"), Mapping) else {}
                    if ts is None:
                        continue
                    if stype == "llm_request":
                        canon, raw_m = canonicalize_model(attrs.get("model"))
                        in_t = clean_int(attrs.get("promptTokens") or attrs.get("inputTokens"))
                        out_t = clean_int(attrs.get("completionTokens") or attrs.get("outputTokens"))
                        cr_t = clean_int(attrs.get("cacheReadTokens") or attrs.get("cachedTokens"))
                        cw_t = clean_int(attrs.get("cacheWriteTokens"))
                        cache_rep = cr_t is not None or cw_t is not None
                        uncached = max(0, (in_t or 0) - (cr_t or 0) - (cw_t or 0)) if in_t is not None else None
                        est, _ = estimate_request_cost(
                            canon, uncached or 0, out_t or 0, cr_t or 0, cw_t or 0,
                            ts=ts, cache_details_reported=cache_rep,
                        )
                        self.sink.emit("requests", {
                            "session_id": sid,
                            "request_key": f"vsc-dbg:{span_id}",
                            "ts": ts,
                            "tool": self.tool,
                            "source": "vscode-debug-log",
                            "model": canon,
                            "model_raw": raw_m,
                            "input_tokens": uncached,
                            "output_tokens": out_t,
                            "cache_read_tokens": cr_t,
                            "cache_creation_tokens": cw_t,
                            "cache_details_reported": cache_rep,
                            "estimated_list_usd": est,
                            "duration_ms": dur,
                            "is_error": clean_str(obj.get("status")) == "error",
                            "ext": bound_ext_value(attrs) if attrs else None,
                        })
                    elif stype == "tool_call":
                        tname = clean_str(attrs.get("toolName") or obj.get("name")) or "unknown"
                        mcp_srv, mcp_tl = split_mcp(tname)
                        self.sink.emit("tool_invocations", {
                            "session_id": sid,
                            "tool_call_id": f"vsc-dbg:{span_id}",
                            "ts": ts,
                            "duration_ms": dur,
                            "tool": self.tool,
                            "source": "vscode-debug-log",
                            "tool_name": tname,
                            "category": classify_tool_category(tname, mcp_srv),
                            "mcp_server": mcp_srv or None,
                            "mcp_tool": mcp_tl or None,
                            "is_error": clean_str(obj.get("status")) == "error",
                        })
                    elif stype == "child_session_ref":
                        child_sid = clean_str(attrs.get("childSessionId") or attrs.get("sessionId"))
                        if child_sid:
                            self.sink.emit("session_aliases", {
                                "alias_type": "vscode_child_session",
                                "alias_id": f"{sid}->{child_sid}",
                                "session_id": child_sid,
                                "tool": self.tool,
                                "first_seen_at": ts,
                                "detail": {"parent_session_id": sid, "span_id": span_id},
                            })
                    elif stype == "session_start":
                        self.sink.emit("session_config_events", {
                            "session_id": sid,
                            "event_id": f"vsc-dbg:{span_id}",
                            "ts": ts,
                            "tool": self.tool,
                            "kind": "vscode.debug.session_start",
                            "detail": bound_ext_value(attrs) if attrs else None,
                        })
        except OSError:
            return 0
        return count

    def read_models_json(self, models_path: Path, *, project_path: str = "") -> bool:
        """Emit hash-deduplicated ``tool_config_snapshots`` from a VS Code ``models.json`` catalog."""
        if not models_path.is_file():
            return False
        try:
            raw = models_path.read_bytes()
            data = json.loads(raw.decode("utf-8", errors="replace"))
        except (OSError, ValueError):
            return False
        if not isinstance(data, list) or not data:
            return False
        summary = [
            {
                "id": m.get("id"), "name": m.get("name"), "vendor": m.get("vendor"),
                "preview": m.get("preview"), "billing": m.get("billing"),
                "picker_category": m.get("model_picker_category"),
            }
            for m in data if isinstance(m, Mapping)
        ]
        cfg_hash = hashlib.sha256(json.dumps(summary, sort_keys=True).encode("utf-8")).hexdigest()[:32]
        st = models_path.stat()
        self.sink.emit("tool_config_snapshots", {
            "tool": self.tool,
            "project_path": project_path,
            "scope": "models_catalog",
            "config_hash": cfg_hash,
            "ts": valid_ts(st.st_mtime) or time.time(),
            "source": str(models_path),
            "entries": summary,
        })
        return True

    def read_editing_session(self, edit_dir: Path) -> int:
        """Read ``chatEditingSessions/<sid>/state.json`` pre-edit file snapshots into ``file_events``."""
        state_path = edit_dir / "state.json"
        if not state_path.is_file():
            return 0
        try:
            st = state_path.stat()
            obj = json.loads(state_path.read_text(encoding="utf-8", errors="replace"))
        except (OSError, ValueError):
            return 0
        if not isinstance(obj, Mapping):
            return 0
        sid = edit_dir.name
        when = valid_ts(st.st_mtime) or time.time()
        init_files = obj.get("initialFileContents") if isinstance(obj.get("initialFileContents"), list) else []
        emitted = 0
        for idx, entry in enumerate(init_files):
            # Format may be [uri_str, hash] or {uri, ...}
            fpath = None
            if isinstance(entry, list) and entry:
                fpath = _extract_uri_path(entry[0])
            elif isinstance(entry, Mapping):
                fpath = _extract_uri_path(entry.get("uri") or entry.get("path"))
            if not fpath:
                continue
            self.sink.emit("file_events", {
                "session_id": sid,
                "file_event_key": stable_key(sid, "editing-init", idx, fpath),
                "ts": when,
                "tool": self.tool,
                "tool_name": "chatEditingSession",
                "action": "editing_snapshot",
                "path": fpath,
                "before_source": "chatEditingSessions",
                "source": "vscode-editing-session",
            })
            emitted += 1
        timeline = obj.get("timeline")
        if emitted or timeline:
            self.sink.emit("session_digests", {
                "session_id": sid,
                "agent_id": "",
                "kind": "editing_session",
                "seq": 0,
                "ts": when,
                "tool": self.tool,
                "title": f"Editing session ({emitted} tracked files)",
                "structured": {
                    "version": obj.get("version"),
                    "initial_files": emitted,
                    "has_timeline": bool(timeline),
                },
            })
        return emitted

    def read_memory_dir(self, mem_dir: Path, *, project_path: str = "", scope: str = "memory") -> int:
        """Inventory ``memory-tool/`` or ``.copilot-memory/`` Markdown files into ``tool_config_snapshots``."""
        if not mem_dir.is_dir():
            return 0
        entries: list[dict[str, Any]] = []
        newest = 0.0
        for p in sorted(mem_dir.rglob("*.md")):
            try:
                st = p.stat()
            except OSError:
                continue
            newest = max(newest, st.st_mtime)
            entries.append({
                "name": str(p.relative_to(mem_dir)).replace("\\", "/"),
                "size_bytes": st.st_size,
                "mtime": valid_ts(st.st_mtime),
            })
        if not entries:
            return 0
        cfg_hash = hashlib.sha256(json.dumps(entries, sort_keys=True).encode("utf-8")).hexdigest()[:32]
        self.sink.emit("tool_config_snapshots", {
            "tool": self.tool,
            "project_path": project_path,
            "scope": scope,
            "config_hash": cfg_hash,
            "ts": valid_ts(newest) or time.time(),
            "source": str(mem_dir),
            "entries": entries,
        })
        return len(entries)

    def read_user_dir(
        self,
        vscode_user_dir: Path,
        *,
        limit_chat_files: int | None = None,
        include_editing_sessions: bool = True,
        include_debug_logs: bool = True,
        include_store_db: bool = True,
        event_backed_sessions: set[str] | frozenset[str] = frozenset(),
    ) -> dict[str, int]:
        """Scan a VS Code ``User/`` directory (``workspaceStorage``, ``globalStorage``, ``emptyWindowChatSessions``)."""
        stats = {
            "chat_sessions": 0, "transcripts": 0, "debug_spans": 0,
            "editing_files": 0, "memory_files": 0, "store_sessions": 0, "agent_host_aliases": 0,
        }
        ws_root = vscode_user_dir / "workspaceStorage"
        if ws_root.is_dir():
            for ws_entry in sorted(ws_root.iterdir()):
                if not ws_entry.is_dir():
                    continue
                ws_folder = read_workspace_folder(ws_entry)
                chat_dir = ws_entry / "chatSessions"
                if chat_dir.is_dir():
                    for cf in sorted(chat_dir.glob("*.jsonl")):
                        if limit_chat_files is not None and stats["chat_sessions"] >= limit_chat_files:
                            break
                        if self.read_chat_session_file(cf, workspace_folder=ws_folder) is not None:
                            stats["chat_sessions"] += 1

                if include_editing_sessions and (ed_root := ws_entry / "chatEditingSessions").is_dir():
                    for ed in sorted(ed_root.iterdir()):
                        if ed.is_dir():
                            stats["editing_files"] += self.read_editing_session(ed)

                ext_dir = ws_entry / "GitHub.copilot-chat"
                if ext_dir.is_dir():
                    tr_dir = ext_dir / "transcripts"
                    if tr_dir.is_dir():
                        for tf in sorted(tr_dir.glob("*.jsonl")):
                            if self.read_extension_transcript(tf, workspace_folder=ws_folder) is not None:
                                stats["transcripts"] += 1
                    if include_debug_logs and (dbg_dir := ext_dir / "debug-logs").is_dir():
                        for df in sorted(dbg_dir.rglob("*.jsonl")):
                            stats["debug_spans"] += self.read_debug_log(df, workspace_folder=ws_folder)
                        for mf in sorted(dbg_dir.rglob("models.json")):
                            self.read_models_json(mf, project_path=ws_folder or "")
                    stats["memory_files"] += self.read_memory_dir(
                        ext_dir / "memory-tool", project_path=ws_folder or "", scope="workspace_memory"
                    )

        # Empty-window chat sessions
        empty_dir = vscode_user_dir / "globalStorage" / "emptyWindowChatSessions"
        if empty_dir.is_dir():
            for cf in sorted(empty_dir.glob("*.jsonl")):
                if limit_chat_files is not None and stats["chat_sessions"] >= limit_chat_files:
                    break
                if self.read_chat_session_file(cf) is not None:
                    stats["chat_sessions"] += 1

        # Global github.copilot-chat extension storage (session-store.db + global memory-tool)
        global_ext = vscode_user_dir / "globalStorage" / "github.copilot-chat"
        if global_ext.is_dir():
            stats["memory_files"] += self.read_memory_dir(global_ext / "memory-tool", scope="global_memory")
            if include_store_db and (sdb := global_ext / "session-store.db").is_file():
                sr = CopilotStoreV2Reader(self.sink, tool=self.tool, surface=self.surface, observer=self.observer)
                res = sr.read_session_store(sdb, event_backed_sessions=event_backed_sessions)
                stats["store_sessions"] += res["sessions"]

        # Agent Host DB + config
        ah_reader = AgentHostReader(self.sink, observer=self.observer)
        ah_stats = ah_reader.read_global_storage(vscode_user_dir / "globalStorage")
        stats["agent_host_aliases"] += ah_stats.get("aliases", 0)
        return stats


class AgentHostReader:
    """Reader for VS Code's ``globalStorage/agent-host.db`` and ``agent-host-config.json``.

    Populates ``session_aliases`` linking ``ahp-chat://...`` chat URIs to underlying
    provider sessions (e.g. ``copilotcli:/<uuid>``) and recording tool-spawned child chat
    lineage from ``chats_v2.origin`` / ``chats_v2.parent_chat``.
    """

    def __init__(self, sink: V2Sink, *, observer: SchemaObserver | None = None) -> None:
        self.sink = sink
        self.observer = observer

    def read_global_storage(self, global_storage_dir: Path) -> dict[str, int]:
        stats = {"aliases": 0, "spawn_links": 0, "config_snapshots": 0}
        db_path = global_storage_dir / "agent-host.db"
        if db_path.is_file():
            db_res = self.read_agent_host_db(db_path)
            stats["aliases"] += db_res["aliases"]
            stats["spawn_links"] += db_res["spawn_links"]

        cfg_path = global_storage_dir / "agent-host-config.json"
        if cfg_path.is_file():
            if self._read_config_json(cfg_path):
                stats["config_snapshots"] += 1
        return stats

    def read_agent_host_db(self, db_path: Path) -> dict[str, int]:
        stats = {"aliases": 0, "spawn_links": 0}
        conn = open_readonly(db_path, "vscode-v2-agent-host")
        if conn is None:
            return stats
        try:
            tables = {
                str(r[0])
                for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
            }
            now = time.time()

            # Build session_uri -> metadata map from sessions_v2 (or legacy sessions)
            sess_table = "sessions_v2" if "sessions_v2" in tables else ("sessions" if "sessions" in tables else None)
            sess_meta: dict[str, dict[str, Any]] = {}
            if sess_table:
                scols = [str(r[1]) for r in conn.execute(f"PRAGMA table_info({sess_table})")]  # noqa: S608
                for row in conn.execute(f"SELECT * FROM {sess_table}"):  # noqa: S608
                    sm = dict(zip(scols, row))
                    suri = clean_str(sm.get("session_uri"))
                    if suri:
                        sess_meta[suri] = sm

            # Read chats_v2 for ahp-chat:// <-> provider session_id aliases + tool-spawn lineage
            if "chats_v2" in tables:
                ccols = [str(r[1]) for r in conn.execute("PRAGMA table_info(chats_v2)")]
                chat_to_sid: dict[str, str] = {}
                chats_rows: list[dict[str, Any]] = []
                for row in conn.execute("SELECT * FROM chats_v2"):
                    cm = dict(zip(ccols, row))
                    chats_rows.append(cm)
                    chat_uri = clean_str(cm.get("chat_uri"))
                    owner_uri = clean_str(cm.get("owner_session_uri"))
                    if chat_uri and owner_uri:
                        _, sid = extract_provider_session_id(owner_uri)
                        if sid:
                            chat_to_sid[chat_uri] = sid

                for cm in chats_rows:
                    chat_uri = clean_str(cm.get("chat_uri"))
                    owner_uri = clean_str(cm.get("owner_session_uri"))
                    if not chat_uri or not owner_uri:
                        continue
                    prov, sid = extract_provider_session_id(owner_uri)
                    if not sid:
                        continue
                    tool_name = "copilot-cli" if prov == "copilotcli" else (f"vscode-{prov}" if prov else "copilot-vscode")
                    sm = sess_meta.get(owner_uri, {})
                    first_seen = (
                        valid_ts(sm.get("start_time"))
                        or valid_ts(sm.get("modified_time"))
                        or now
                    )
                    meta_json = _safe_json(cm.get("metadata"))
                    wdirs = _safe_json(cm.get("working_directories"))
                    self.sink.emit("session_aliases", {
                        "alias_type": "ahp_chat",
                        "alias_id": chat_uri,
                        "session_id": sid,
                        "tool": tool_name,
                        "first_seen_at": first_seen,
                        "detail": {
                            "owner_session_uri": owner_uri,
                            "provider": prov,
                            "registration_source": clean_str(sm.get("registration_source")),
                            "archived": bool(cm.get("archived")) if cm.get("archived") is not None else None,
                            "tombstoned": bool(cm.get("tombstoned")) if cm.get("tombstoned") is not None else None,
                            "working_directories": wdirs if isinstance(wdirs, list) else None,
                            "title_source": clean_str(meta_json.get("titleSource")) if isinstance(meta_json, Mapping) else None,
                        },
                    })
                    stats["aliases"] += 1

                    # Record parent / tool-spawn lineage ONLY when an actual parent_chat or origin.chat exists!
                    parent_chat = clean_str(cm.get("parent_chat"))
                    origin_obj = _safe_json(cm.get("origin"))
                    origin_sess_uri = clean_str(cm.get("origin_session_uri"))
                    origin_chat = clean_str(origin_obj.get("chat")) if isinstance(origin_obj, Mapping) else None
                    origin_tcid = clean_str(origin_obj.get("toolCallId")) if isinstance(origin_obj, Mapping) else None
                    parent_sid = chat_to_sid.get(origin_chat or parent_chat or "")
                    if not parent_sid and origin_sess_uri and origin_sess_uri != owner_uri:
                        parent_sid = extract_provider_session_id(origin_sess_uri)[1]
                    if (parent_chat and parent_chat != chat_uri) or (origin_chat and origin_chat != chat_uri) or (parent_sid and parent_sid != sid):
                        self.sink.emit("session_aliases", {
                            "alias_type": "ahp_spawn_lineage",
                            "alias_id": f"{origin_chat or parent_chat or parent_sid}->{chat_uri}",
                            "session_id": sid,
                            "tool": tool_name,
                            "first_seen_at": first_seen,
                            "detail": {
                                "child_chat_uri": chat_uri,
                                "parent_chat_uri": origin_chat or parent_chat,
                                "parent_session_id": parent_sid,
                                "origin_kind": clean_str(origin_obj.get("kind")) if isinstance(origin_obj, Mapping) else None,
                                "origin_tool_call_id": origin_tcid,
                            },
                        })
                        stats["spawn_links"] += 1
        except Exception as exc:  # noqa: BLE001
            log.debug("vscode-v2: agent-host.db read error: %s", exc)
        finally:
            conn.close()
        return stats

    def _read_config_json(self, cfg_path: Path) -> bool:
        try:
            raw = cfg_path.read_text(encoding="utf-8", errors="replace")
            obj = json.loads(raw)
        except (OSError, ValueError):
            return False
        if not isinstance(obj, Mapping):
            return False
        # Exclude any credential-looking keys before hashing/emitting
        safe_entries = {
            str(k): bound_ext_value(v)
            for k, v in obj.items()
            if not any(tok in str(k).lower() for tok in ("token", "secret", "key", "password", "credential"))
        }
        cfg_hash = hashlib.sha256(json.dumps(safe_entries, sort_keys=True, default=str).encode("utf-8")).hexdigest()[:32]
        st = cfg_path.stat()
        self.sink.emit("tool_config_snapshots", {
            "tool": "vscode-agent-host",
            "project_path": "",
            "scope": "agent_host_config",
            "config_hash": cfg_hash,
            "ts": valid_ts(st.st_mtime) or time.time(),
            "source": str(cfg_path),
            "entries": safe_entries,
        })
        return True


def _safe_json(val: Any) -> Any:
    if isinstance(val, (dict, list)):
        return val
    if isinstance(val, str) and val.strip():
        try:
            return json.loads(val)
        except ValueError:
            return None
    return None
