"""Build session flow and transcript views."""

from __future__ import annotations

import bisect
import json
import logging
import threading
import time
import uuid
from collections import defaultdict
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from dataclasses import field as dataclass_field
from functools import cached_property, partial
from typing import Any

from ..data.model_pricing import canonical_model_id
from ..stores import reader_feature
from ..utils import estimate_tokens_from_size
from .projection_utils import AGENT_SEPARATOR, _is_reported_history, _one_line, _resolve_agent, _usd, mask_secrets
from .projections.history import (
    HistoryScope,
    capture_mode,
    text_floor,
)
from .session_details import _median

log = logging.getLogger(__name__)

MAX_FLOW_EVENTS = 10_000


FLOW_DEFAULT_EVENTS = 500


FLOW_TARGET_CHARS = 300


FLOW_MATCH_S = 2.0


FLOW_SESSION_MATCH_S = 60.0


FLOW_PREVIEW_CHARS = 200

_THINKING_BLOCKS = 3
_THINKING_PREVIEW_CHARS = 240


ACTION_SUMMARY_CHARS = 200


REPLY_NOT_KEPT = "The reply text is not kept"


# Tables that keep the text of a conversation, both sides, for the tools whose ingesters read it.
_MESSAGE_TABLES = ("copilot_session_messages", "vscode_chat_messages", "cursor_session_messages")


_FLOW_ORDER = {"session_start": 0, "user_message": 1, "subagent": 2, "task_prompt": 2.5, "api_call": 3, "api_response": 4, "tool_use": 5, "error": 6}


_FLOW_MARKERS = frozenset({"session_start", "session_end"})


# Events of the session, not of the turn they follow: a turn ends with its own last event, so the
# time the session sat idle before a shutdown or a resume is not the turn's.
_SESSION_LIFECYCLE = frozenset({*_FLOW_MARKERS, "session_resumed", "session_shutdown"})


def _of_session(event: dict) -> bool:
    return event["type"] in _SESSION_LIFECYCLE or (
        event["type"] == "context_update" and event.get("source") == "session.shutdown")


_EMPTY = (None, "", [], {})


# The store keeps the model calls and tool calls of hooks and OpenTelemetry as rows of its own,
# so a legacy one of these that matches no row is the same call at another time stamp.
_STORE_COUNTED = frozenset({"api_call", "tool_use"})


def _zero_tokens() -> dict:
    return {"input": 0, "output": 0, "cache_read": 0, "cache_creation": 0}


def _store_flow_events(conn: Any | None, sid: str, since: float, until: float, *, keep_text: bool = True,
                       text_floor: float = 0.0, facts: dict[str, list[tuple]] | None = None) -> tuple[list[dict], bool]:
    """Stored events and whether the native transcript supplied message authorship in this range."""
    from .session_flow import _input_preview

    def rows(kind):
        return facts.get(kind, [])

    def one(kind):
        return next(iter(rows(kind)), None)

    session = one("session")
    tool = (session[0] if session else "") or ""
    if not tool:
        row = one("tool")
        tool = row[0] if row else ""
    events: list[dict] = []

    def inside(ts: float | None) -> bool:
        return bool(ts) and since <= ts < until

    if session and inside(session[2]):
        events.append({"ts": session[2], "type": "session_start", "tool": tool, "cwd": session[1] or "", "source": "store"})
    if session and inside(session[3]):
        events.append({"ts": session[3], "type": "session_end", "tool": tool, "source": "store"})

    task_prompts: dict[str, str] = {}
    prompts: list[tuple[float, str]] = []
    for ts, aid, text in rows("prompt"):
        if aid:
            task_prompts.setdefault(aid, mask_secrets(text))
        else:
            prompts.append((ts, mask_secrets(text)))
    if not prompts:
        messages = facts.get("user", [])
        prompts = [(ts, mask_secrets(text)) for ts, text, _model in messages]
    prompt_info: list[dict] = [{} for _ in prompts]
    native_authorship = False
    # The replies the session file holds (role assistant); the rest are the person's and agents' messages.
    replies = [row for row in rows("native") if row[2] == "assistant"]
    native = [row for row in rows("native") if row[2] != "assistant"]
    # The task a subagent received, from its own transcript: (ts, text, step_key, text_status) by agent.
    agent_tasks: dict[str, tuple[float, str, str, str]] = {}
    if native:
        native_authorship = True
        prompts, prompt_info = [], []
        for row in native:
            ts, kind, role, key, turn, status, text = row[:7]
            agent = row[7] if len(row) > 7 else ""
            if kind == "agent_prompt" and role == "user" and agent:
                agent_tasks.setdefault(agent, (ts, text or "", key, status))
                continue
            if kind != "message" or role != "user":
                continue
            prompts.append((ts, text or ""))
            if not keep_text:
                status = "withheld"
            elif not text and status in ("captured", "truncated"):
                status = "expired"
            prompt_info.append({"step_key": key, "turn_id": turn, "text_status": status, "source": "user.message"})
    for (ts, text), info in zip(prompts, prompt_info, strict=True):
        if not keep_text or ts < text_floor:
            text = ""
        message = {
            "ts": ts,
            "type": "user_message",
            "from": "user",
            "to": tool,
            "message": text,
            "preview": text[:FLOW_PREVIEW_CHARS],
            "redacted": not text,
            "tokens": _zero_tokens(),
            "model": "",
            "api_calls": 0,
            "duration_ms": 0,
            "end_ts": ts,
            "source": "store",
            **info,
        }
        if text:
            message["prompt_length"] = len(text)
        events.append(message)

    for row in rows("call"):
        ts, aid, model, i, o, cr, cw, cost, duration, ttft, finish, is_error, error_type, status = row[:14]
        # Columns added after the first fourteen: read only when the view returns them.
        request_bytes, thinking_chars, reasoning_tokens = (*row[14:17], None, None, None)[:3]
        request_key, api_call_id, dropped, reasons, node = (*row[17:22], None, None, None, None, None)[:5]
        call = {
            "ts": ts,
            "type": "api_call",
            "from": tool,
            "to": "api",
            "model": model or "",
            # A count the source did not report stays None: the page says unknown, never 0.
            "tokens": {"input": i, "output": o, "cache_read": cr, "cache_creation": cw},
            "duration_ms": duration,
            "is_error": bool(is_error),
            "source": "store",
            "request_key": request_key or "",
            "thinking_dropped_blocks": dropped,
            "thinking_dropped_reasons": reasons,
            "_flow_node": node,
        }
        for key, value in (("ttft_ms", ttft), ("cost_usd", _usd(cost) if cost else None), ("finish_reason", finish), ("agent_id", aid),
                           ("request_bytes", request_bytes), ("thinking_chars", thinking_chars), ("reasoning_tokens", reasoning_tokens),
                           ("api_call_id", api_call_id)):
            if value not in _EMPTY and value != 0:
                call[key] = value
        if reasoning_tokens is not None:
            call["thinking_tokens"] = reasoning_tokens
        if is_error:
            call["error_type"] = error_type or ""
            if status:
                call["http_status"] = status
        events.append(call)

    for row in rows("use"):
        ts, aid, name, target, raw_input, result, duration, is_error, exit_code, confirm = row[:10]
        input_bytes, output_bytes, confirm_wait, call_id = (*row[10:14], None, None, None, None)[:4]
        category, node = (*row[14:16], "", "")[:2]
        use = {"ts": ts, "type": "tool_use", "from": tool, "to": name or "", "success": not is_error, "duration_ms": duration,
               "source": "store", "_flow_node": node}
        if target:
            use["target"] = _one_line(target, FLOW_TARGET_CHARS)
        try:
            args = json.loads(raw_input) if raw_input else None
        except ValueError:
            args = None
        if isinstance(args, dict) and args:
            masked = {k: mask_secrets(v) if isinstance(v, str) else v for k, v in args.items()}
            use["params"] = json.dumps(masked, ensure_ascii=False)
            use["input_preview"] = _input_preview(masked)
        if result:
            use["result_summary"] = mask_secrets(result)
        for key, value in (("exit_code", exit_code), ("confirm", confirm), ("agent_id", aid),
                           ("input_bytes", input_bytes), ("output_bytes", output_bytes), ("tool_call_id", call_id),
                           ("category", category)):
            if value not in _EMPTY:
                use[key] = value
        if output_bytes is not None:
            # An estimate from the result's size, never a count: the field name says so.
            use["result_tokens_est"] = estimate_tokens_from_size(int(output_bytes))
        if confirm_wait:
            use["confirm_wait_ms"] = confirm_wait
        events.append(use)

    events.extend(_subagent_events(rows("agent"), rows("lifecycle"), rows("step"), tool, inside, task_prompts, agent_tasks,
                                   keep_text=keep_text, text_floor=text_floor))

    for ts, kind, aid, trigger, _took, _call, raw in rows("lifecycle"):
        if kind == "config.session_resume":
            events.append({"ts": ts, "type": "session_resumed", "tool": tool, "source": "session.resume"})
        elif kind == "session_shutdown":
            event = {"ts": ts, "type": "session_shutdown", "tool": tool, "source": "session.shutdown"}
            if trigger:
                event["shutdown_type"] = trigger
            events.append(event)

    compactions = rows("compaction")
    numbered = compactions
    for n, ts, aid, trigger, before, after, took in numbered:
        if not inside(ts):
            continue
        compaction = {"ts": ts, "type": "compaction", "compaction_count": n, "duration_ms": took, "source": "store"}
        if took:
            compaction["end_ts"] = ts + took / 1000
        for key, value in (("trigger", trigger), ("before_tokens", before), ("after_tokens", after), ("agent_id", aid)):
            if value not in _EMPTY:
                compaction[key] = value
        events.append(compaction)

    for ts, kind, name, phase, aid, turn_id, used, capacity, before, after, estimated, source in rows("step"):
        if kind == "agent":
            continue  # read above as the outcome of a subagent; its start and end are the agent rows
        event = {"ts": ts, "type": {"context": "context_update", "skill": "skill_event"}.get(kind, kind),
                 "name": name, "phase": phase, "source": source, "agent_id": aid, "turn_id": turn_id}
        event.update({k: v for k, v in (("context_tokens", used), ("context_limit", capacity),
                                        ("before_tokens", before), ("after_tokens", after), ("estimated", estimated)) if v is not None})
        events.append(event)

    for row in replies:
        ts, _kind, _role, key, turn, status, text = row[:7]
        agent = row[7] if len(row) > 7 else ""
        reply = mask_secrets(text or "") if keep_text and ts >= text_floor else ""
        if not keep_text:
            status = "withheld"
        elif not reply:
            status = "expired"
        event = {"ts": ts, "type": "api_response", "from": "api", "to": tool, "model": "", "response": reply,
                 "response_preview": reply[:FLOW_PREVIEW_CHARS], "text_status": status or "captured",
                 "step_key": key, "turn_id": turn, "source": "assistant.message"}
        if agent:
            event["agent_id"] = agent
        events.append(event)
    for ts, text, agent in rows("outcome"):
        # The agent's own summary of what it achieved: the outcome of the turn it ends.
        summary = mask_secrets(text or "")
        if summary:
            event = {"ts": ts, "type": "task_summary", "from": tool, "to": "user", "summary": summary,
                     "preview": summary[:FLOW_PREVIEW_CHARS], "source": "session.task_complete"}
            if agent:
                event["agent_id"] = agent
            events.append(event)

    # A reply the session file holds is not read a second time from the tool's message store.
    messages = [] if replies else facts.get("assistant", [])
    for ts, text, model in messages:
        reply = mask_secrets(text)
        events.append(
            {
                "ts": ts,
                "type": "api_response",
                "from": "api",
                "to": tool,
                "model": model or "",
                "response": reply,
                "response_preview": reply[:FLOW_PREVIEW_CHARS],
                "source": "store",
            }
        )
    return events, native_authorship


def _drop_reasons(raw: Any) -> list[str] | None:
    if raw is None:
        return None
    # Stores have reported a list of codes, a list of reason objects, and a bag of counts by code.
    items = list(raw) if isinstance(raw, dict) else raw if isinstance(raw, list) else [raw]
    reasons = []
    for item in items:
        if isinstance(item, dict):
            item = item.get("reason") or item.get("code")
        if isinstance(item, str) and item:
            reasons.append(mask_secrets(item))
    return reasons


def _thinking_preview(row: tuple, keep: bool, floor: float) -> dict:
    (ts, key, request, api_id, agent, index, provider, kind, visibility, chars, encrypted, signature,
     title, ms, blob, text) = row[:16]
    shown = keep and ts >= floor and visibility == "visible"
    excerpt = mask_secrets(text)[:_THINKING_PREVIEW_CHARS] if shown else ""
    return {
        "thinking_key": key, "request_key": request, "api_call_id": api_id, "agent_id": agent, "ts": ts,
        "block_index": index, "provider": provider, "block_kind": kind, "visibility_class": visibility,
        "chars": chars, "encrypted_bytes": encrypted, "has_signature": signature, "duration_ms": ms,
        "block_title": mask_secrets(title)[:_THINKING_PREVIEW_CHARS] if shown else "",
        "has_blob": bool(blob), "excerpt": excerpt, "has_more": (chars or 0) > len(excerpt) or bool(blob),
    }


def _attach_flow_evidence(events: list[dict], facts: dict, keep: bool, floor: float) -> None:
    """Attach side records after merging sources, before numbering, filtering or paging."""
    requests, api_ids, tools = {}, {}, {}
    agents: dict[tuple, list[dict]] = defaultdict(list)
    for event in events:  # _merge_flow returns these in timestamp order
        node = event.pop("_flow_node", "") or ""
        if event["type"] == "api_call":
            event.setdefault("thinking_dropped_blocks", None)
            event["thinking_dropped_reasons"] = _drop_reasons(event.get("thinking_dropped_reasons"))
            event.update(thinking_preview=[], thinking_block_count=0)
            if key := event.setdefault("request_key", ""):
                requests[node, key] = event
            if key := event.get("api_call_id"):
                api_ids[node, key] = event
            agents[node, event.get("agent_id") or ""].append(event)
        elif event["type"] == "tool_use":
            event.pop("observed_changes", None)  # Only file_events can establish a change.
            if event.get("tool_call_id") and not event.get("is_error") and event.get("success") not in (False, "false"):
                tools[node, event["tool_call_id"]] = event

    def block_order(row: tuple) -> tuple:
        return (row[5] if row[5] is not None else -1, row[0], row[1])

    # Keep only the first three in block order, but count every matched block.
    for row in facts.get("thinking_preview", ()):
        ts, _, request, api_id, agent = row[:5]
        node = row[16] if len(row) > 16 else ""
        owner = requests.get((node, request)) or api_ids.get((node, api_id))
        if owner is None:
            calls = agents.get((node, agent or ""), [])
            index = bisect.bisect_left(calls, ts, key=lambda e: e["ts"])
            owner = min(calls[max(0, index - 1):index + 1], key=lambda e: abs(e["ts"] - ts), default=None)
            if owner is None or abs(owner["ts"] - ts) > 1:
                continue
        owner["thinking_block_count"] += 1
        blocks = owner["thinking_preview"]
        bisect.insort(blocks, row, key=block_order)
        del blocks[_THINKING_BLOCKS:]

    for calls in agents.values():
        for call in calls:
            if blocks := call["thinking_preview"]:
                call["thinking_preview"] = [_thinking_preview(row, keep, floor) for row in blocks]

    for row in facts.get("file_effect", ()):
        tool_id, action, path, added, removed = row[:5]
        node = row[6] if len(row) > 6 else ""
        tool = tools.get((node, tool_id))
        if tool is not None and action in ("edit", "create", "write", "delete"):
            ts = row[5] if len(row) > 5 else tool["ts"]
            tool.setdefault("observed_changes", []).append({
                "action": action, "path": mask_secrets(path) if keep and ts >= floor else "",
                "lines_added": added, "lines_removed": removed,
            })


_AGENT_OUTCOMES = frozenset({"completed", "failed"})


def _detail(raw: Any) -> dict:
    if isinstance(raw, dict):
        return raw
    try:
        value = json.loads(raw) if raw else {}
    except (TypeError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def _subagent_events(agent_rows: list[tuple], lifecycle: list[tuple], steps: list[tuple], tool: str,
                     inside: Callable[[float | None], bool], task_prompts: dict[str, str],
                     agent_tasks: dict[str, tuple[float, str, str, str]], *, keep_text: bool, text_floor: float) -> list[dict]:
    """The start and end of each subagent.

    A start or end the session file reports (``subagent_start`` / ``subagent_end`` events, Copilot
    CLI) gives the time, the outcome and the reported totals; the agent row gives the rest, and the
    times when the file reports none (Claude Code). The outcome is the file's own word, else the
    transcript step's, else the row's ``completed``."""
    outcomes = {s[4]: s[3] for s in steps if s[1] == "agent" and s[4] and s[3] in _AGENT_OUTCOMES}
    reported: dict[str, dict[str, tuple]] = defaultdict(dict)
    for row in lifecycle:
        ts, kind, aid = row[:3]
        if aid and kind in ("subagent_start", "subagent_end"):
            reported[aid].setdefault(kind, row)
    agents: dict[str, list] = {}
    for row in agent_rows:
        aid, task, model, started, ended, completed = row[:6]
        call_id, description, status = (*row[6:9], "", "", "")[:3]
        agents[aid] = [task, model, started, ended, completed, call_id or "", description or "", status or ""]
    for aid in reported:
        agents.setdefault(aid, ["", "", None, None, 0, "", "", ""])
    out: list[dict] = []
    for aid, (task, model, started, ended, completed, call_id, description, status) in agents.items():
        begin, end = reported[aid].get("subagent_start"), reported[aid].get("subagent_end")
        start_detail = _detail(begin[6]) if begin else {}
        end_detail = _detail(end[6]) if end else {}
        started = begin[0] if begin else started
        ended = end[0] if end else ended
        call_id = call_id or (begin[5] if begin else "") or (end[5] if end else "")
        label = task or start_detail.get("name") or "subagent"
        if inside(started):
            event = {"ts": started, "type": "subagent", "from": tool, "to": label, "agent_id": aid, "source": "store"}
            for key, value in (("model", model or start_detail.get("model")), ("tool_call_id", call_id),
                               ("description", description or start_detail.get("description")),
                               ("agent_type", start_detail.get("type")), ("mode", start_detail.get("mode"))):
                if value:
                    event[key] = value
            if task_prompts.get(aid):
                event["prompt"] = task_prompts[aid]
            out.append(event)
            prompt = _task_prompt(aid, started, agent_tasks.get(aid), task_prompts.get(aid), keep_text=keep_text, text_floor=text_floor)
            if prompt:
                out.append(prompt)
        if inside(ended):
            outcome = (end[3] if end and end[3] in _AGENT_OUTCOMES else None) or outcomes.get(aid) or (
                "completed" if completed else "not reported")
            finish = {"ts": ended, "type": "subagent_end", "from": label, "to": tool, "agent_id": aid,
                      "completed": outcome == "completed", "outcome": outcome, "source": "store"}
            if call_id:
                finish["tool_call_id"] = call_id
            if outcome == "failed":
                finish["is_error"] = True
            if end and end[4] is not None:
                finish["duration_ms"] = end[4]  # as the tool reported it
            elif started and ended >= started:
                finish["duration_ms"] = round((ended - started) * 1000)
            for key, name in (("total_tokens", "reported_total_tokens"), ("tool_calls", "reported_tool_calls"),
                              ("model", "model")):
                if end_detail.get(key) not in (None, ""):
                    finish[name] = end_detail[key]
            if keep_text and isinstance(end_detail.get("error"), str) and end_detail["error"]:
                finish["error_message"] = mask_secrets(end_detail["error"])
            out.append(finish)
    return out


def _task_prompt(aid: str, started: float, native: tuple[float, str, str, str] | None, stored: str | None, *,
                 keep_text: bool, text_floor: float) -> dict | None:
    """The task a subagent received, as the first step of its span: from its own transcript, else from
    the prompt its main agent stored for it. None when neither reports one."""
    if native is None and not stored:
        return None
    ts, text, key, status = native if native is not None else (started, stored or "", "", "captured")
    text = mask_secrets(text)
    length = len(text)
    if not keep_text or ts < text_floor:
        status, text = ("withheld" if not keep_text else "expired"), ""
    elif not text and status in ("captured", "truncated"):
        status = "expired"
    task = {"ts": max(ts, started), "type": "task_prompt", "from": "parent", "to": aid, "agent_id": aid,
            "message": text, "preview": text[:FLOW_PREVIEW_CHARS], "redacted": not text, "text_status": status,
            "source": "user.message" if native is not None else "store"}
    if length:
        task["prompt_length"] = length
    if key:
        task["step_key"] = key
    return task


def _link_spawns(events: list[dict]) -> None:
    """Give a tool call that started a subagent the subagent's id (``spawned_agent_id``), and the
    subagent start the parent call's time (``spawned_by_ts``). The call is the one whose tool call id
    the subagent reports (Copilot's ``toolCallId``, Claude Code's ``parent_tool_use_id``); a subagent
    without that id is linked to no call, whatever the times."""
    calls = {e["tool_call_id"]: e for e in events if e["type"] == "tool_use" and e.get("tool_call_id")}
    for start in (e for e in events if e["type"] == "subagent" and e.get("agent_id") and e.get("tool_call_id")):
        call = calls.get(start["tool_call_id"])
        if call is not None and (call.get("agent_id") or "") != start["agent_id"]:
            call["spawned_agent_id"] = start["agent_id"]
            start["spawned_by_ts"] = call["ts"]


def _legacy_flow_events(legacy: dict) -> tuple[list[dict], str]:
    """The events of a legacy session flow, with the tools of a hook turn as events of their own."""
    source = (legacy.get("summary") or {}).get("source") or "hooks"
    out: list[dict] = []
    for turn in legacy.get("turns") or []:
        event = {**turn, "source": source}
        for tool_use in event.pop("tools", None) or []:
            ts = tool_use.get("ts") or event["ts"]
            if tool_use.get("is_agent"):
                out.append({"ts": ts, "type": "subagent", "to": tool_use.get("agent_type") or "subagent", "prompt": tool_use.get("args_summary") or "", "source": source})
                continue
            use = {"ts": ts, "type": "tool_use", "to": tool_use.get("name") or "tool", "duration_ms": tool_use.get("duration_ms") or 0, "source": source}
            for key in ("input_preview", "result_summary"):
                if tool_use.get(key):
                    use[key] = tool_use[key]
            if tool_use.get("args_summary"):
                use["target"] = tool_use["args_summary"]
            out.append(use)
        out.append(event)
    return out, source


def _match_key(event: dict) -> tuple:
    return (event.get("type"), event.get("to") or "") if event.get("type") == "tool_use" else (event.get("type"),)


def _merge_flow(store: list[dict], legacy: list[dict]) -> list[dict]:
    """Store events with the legacy events added. A legacy event of the same kind within
    FLOW_MATCH_S of a store event is the same event: it fills the fields the store lacks.
    A legacy model call or tool call that matches nothing is added only when the store has
    none of that kind."""
    index: dict[tuple, list[dict]] = defaultdict(list)
    for event in store:
        index[_match_key(event)].append(event)
    for group in index.values():
        group.sort(key=lambda e: e["ts"])
    times = {key: [e["ts"] for e in group] for key, group in index.items()}
    taken: set[int] = set()
    store_kinds = {e["type"] for e in store}
    merged = list(store)
    spawns = {e["tool_call_id"]: e for e in store if e["type"] == "subagent" and e.get("tool_call_id")}
    for event in legacy:
        if event.get("type") == "subagent":
            # One spawn is one event only on an exact shared id, never by time: the telemetry span
            # carries the tool call id of the execute_tool span it ran under.
            best = spawns.get(event.get("tool_call_id") or "")
            if best is None or id(best) in taken:
                if "subagent" in store_kinds:
                    # No id to join on: shown, but the store's own spawns are the ones counted.
                    event = {**event, "counted": False, "unmatched": "no shared tool call id"}
                merged.append(event)
                continue
            taken.add(id(best))
            for field, value in event.items():
                if field not in ("ts", "source") and value not in _EMPTY and best.get(field) in _EMPTY:
                    best[field] = value
            best["source"] = "store+" + str(event.get("source") or "")
            continue
        key = _match_key(event)
        group, ts_list = index.get(key, []), times.get(key, [])
        window = FLOW_SESSION_MATCH_S if event.get("type") in _FLOW_MARKERS else FLOW_MATCH_S
        at = bisect.bisect_left(ts_list, event["ts"])
        best = None
        for j in (at - 1, at):
            if 0 <= j < len(group) and id(group[j]) not in taken and abs(group[j]["ts"] - event["ts"]) <= window:
                if best is None or abs(group[j]["ts"] - event["ts"]) < abs(best["ts"] - event["ts"]):
                    best = group[j]
        if best is None:
            if event.get("type") in _STORE_COUNTED and event.get("type") in store_kinds:
                continue
            if event.get("type") == "api_response" and "api_response" in store_kinds:
                continue  # the session file holds the replies; telemetry's copy of one is not a second reply
            if event.get("type") == "api_response" and "api_call" in store_kinds:
                # The reply half of a model call the store counts already: its text only, never its tokens.
                if not event.get("response"):
                    continue
                event = {**event, "tokens": {}}
            merged.append(event)
            continue
        taken.add(id(best))
        for field, value in event.items():
            if field not in ("ts", "source", "tokens", "api_calls", "duration_ms", "end_ts", "wall_ms") and value not in _EMPTY and best.get(field) in _EMPTY:
                best[field] = value
        if best.get("type") == "user_message" and best.get("message"):
            best["redacted"] = False
            best["preview"] = best.get("preview") or best["message"][:FLOW_PREVIEW_CHARS]
        best["source"] = "store+" + str(event.get("source") or "")
    merged.sort(key=lambda e: (e["ts"], _FLOW_ORDER.get(e.get("type"), 9)))
    return merged


def _event_tokens(event: dict) -> int:
    tokens = event.get("tokens") or {}
    return int(tokens.get("input") or 0) + int(tokens.get("output") or 0)


def _aggregate_flow(events: list[dict]) -> tuple[int, int]:
    """Each prompt takes the model calls up to the next prompt. Each event gets the tokens so
    far in the session and in its turn, and the number of its turn (0 before the first prompt).
    Returns the session total and the largest turn."""
    recount = any(e["type"] == "api_call" for e in events)
    cumulative = turn_tokens = largest = turn = 0
    current: dict | None = None
    for event in events:
        kind = event["type"]
        if kind == "user_message":
            current, turn_tokens = event, 0
            turn += 1
            if recount:
                event.update(tokens=_zero_tokens(), api_calls=0, duration_ms=0, model="", end_ts=event["ts"])
        elif current is not None and not _of_session(event):
            current["end_ts"] = max(current.get("end_ts") or current["ts"], event.get("end_ts") or event["ts"])
            if kind == "api_call" and recount:
                tokens = current["tokens"]
                for key in ("input", "output", "cache_read", "cache_creation"):
                    tokens[key] += int((event.get("tokens") or {}).get(key) or 0)
                current["api_calls"] += 1
                current["duration_ms"] += event.get("duration_ms") or 0
                current["model"] = current["model"] or event.get("model") or ""
        if kind == "api_call":
            cumulative += _event_tokens(event)
            turn_tokens += _event_tokens(event)
            largest = max(largest, turn_tokens)
        event["cum_tokens"] = cumulative
        event["rt_tokens"] = turn_tokens
        event["turn_index"] = turn
    for event in events:
        if event["type"] == "user_message":
            end = event.get("end_ts") or event["ts"]
            event["wall_ms"] = round((end - event["ts"]) * 1000) if end > event["ts"] else event.get("duration_ms") or 0
    return cumulative, largest


def _flow_summary(events: list[dict], source: str, cumulative: int, largest: int) -> dict:
    api = [e for e in events if e["type"] == "api_call"]
    prompts = [e for e in events if e["type"] == "user_message"]
    token_rows = api or prompts
    total_input = sum(int((e.get("tokens") or {}).get("input") or 0) for e in token_rows)
    total_output = sum(int((e.get("tokens") or {}).get("output") or 0) for e in token_rows)
    total_cache = sum(int((e.get("tokens") or {}).get("cache_read") or 0) for e in token_rows)
    total_cache_write = sum(int((e.get("tokens") or {}).get("cache_creation") or 0) for e in token_rows)
    costs = [float(e["cost_usd"]) for e in api if e.get("cost_usd") is not None]
    calls = len(api) or sum(e.get("api_calls") or 0 for e in prompts)
    ttfts = sorted(float(e["ttft_ms"]) for e in api if (e.get("ttft_ms") or 0) > 0)
    count: dict[str, int] = defaultdict(int)
    for event in events:
        count[event["type"]] += 1
    first = events[0]["ts"] if events else 0
    last = max((e.get("end_ts") or e["ts"] for e in events), default=0)
    return {
        "total_turns": count["user_message"],
        "total_api_calls": calls,
        "total_tool_uses": count["tool_use"],
        "total_input_tokens": total_input,
        "total_output_tokens": total_output,
        "total_cache_tokens": total_cache,
        "total_cache_creation_tokens": total_cache_write,
        "total_cost_usd": round(sum(costs), 6) if costs else None,
        "priced_calls": len(costs),
        "total_tokens": total_input + total_output,
        "avg_tokens_per_call": round((total_input + total_output) / calls) if calls else 0,
        "compactions": count["compaction"],
        "duration_s": round(last - first, 1) if first else 0,
        "source": source,
        "event_count": len(events),
        "subagents": sum(1 for e in events if e["type"] == "subagent" and e.get("counted") is not False),
        # The session's own shutdowns and resumes (Copilot CLI): a resumed session ran resumes + 1 times.
        "shutdowns": count["session_shutdown"],
        "resumes": count["session_resumed"],
        "hooks": count["hook"],
        "errors": count["error"] + sum(1 for e in api if e.get("is_error")) + sum(1 for e in events if e["type"] == "tool_use" and e.get("success") is False),
        # The parts of ``errors`` the drawer's other figures name: failed tool calls (the header's Failures) and
        # failed model requests.
        "failed_tool_calls": sum(1 for e in events if e["type"] == "tool_use" and e.get("success") is False),
        "failed_requests": sum(1 for e in api if e.get("is_error")),
        "cumulative_tokens": cumulative,
        "largest_turn_tokens": largest,
        "ttft_ms": _median(ttfts),
        "ttft_calls": len(ttfts),
    }


# A tool call or a reply joins the open model round of its agent; these events close it.
_STEP_JOINS = frozenset({"tool_use", "api_response"})
_STEP_CLOSES = frozenset({"user_message", "compaction", "subagent_end"})


def _number_steps(events: list[dict]) -> int:
    """Number the steps of a flow in place and return how many there are.

    A step is one model round with the tool calls and the reply that follow it from the same
    agent, or one other event: a prompt, a subagent start or end, a compaction, a skill, a hook
    or an error. Each event gets ``step`` (1 is the first step) and each model call
    ``request_n`` (1 is the first request). Numbering runs over the whole flow before filters
    and paging, so a step keeps its number in every window.
    """
    open_round: dict[str, int] = {}
    # A subagent's configuration right after its start (its model) belongs to the start step.
    starting: dict[str, int] = {}
    step = request = 0
    for event in events:
        kind = event["type"]
        agent = event.get("agent_id") or ""
        if kind in _STEP_JOINS and agent in open_round:
            event["step"] = open_round[agent]
            continue
        if kind == "session_command" and agent in starting:
            event["step"] = starting[agent]
            continue
        step += 1
        event["step"] = step
        starting.pop(agent, None)
        if kind == "subagent":
            starting[agent] = step
        if kind == "api_call":
            request += 1
            event["request_n"] = request
            open_round[agent] = step
        elif kind in _STEP_CLOSES:
            open_round.pop(agent, None)
    return step


def _agent_scope(events: list[dict], agent_raw: str, session_raw: str) -> list[dict] | None:
    """The events of one subagent, or None when the id names the main agent or no event carries it."""
    # A subagent is named "<session>/<agent>"; its events carry the agent id alone.
    agent_raw = agent_raw.rpartition(AGENT_SEPARATOR)[2]
    if not agent_raw or agent_raw == session_raw:
        return None
    own = [event for event in events if (event.get("agent_id") or "") == agent_raw]
    return own or None


FLOW_MEMO_S = 120.0


# Session flows kept per store. Each holds the segments read so far, not the whole session.
FLOW_MEMO_ENTRIES = 8


# A session's flow is read in time segments, newest first. A segment starts at a turn and holds
# about FLOW_PAGE_ROWS records; one read returns at most FLOW_READ_ROWS rows (a larger segment
# is read in several pages).
FLOW_PAGE_ROWS = 1500
FLOW_READ_ROWS = 5000


# A page larger than FLOW_CHUNK_ROWS records (one long turn, or the whole rest of a session read at
# once) is cut in time into parts of about that many records, read FLOW_PARALLEL_READS at a time, each
# in one query of at most FLOW_CHUNK_READ rows: a query costs the cluster about the same whatever
# its size, and paging one large read repeats the whole read for each page.
FLOW_CHUNK_ROWS = 15_000
FLOW_CHUNK_READ = 20_000
FLOW_PARALLEL_READS = 2


# page_rows that makes the next page the whole rest of the range (``whole`` reads).
_ALL_ROWS = 1_000_000_000


@dataclass
class _Segment:
    lo: float
    stamp: tuple
    facts: dict[str, list[tuple]]
    legacy: dict
    floor: float
    read: int

    @cached_property
    def first_retained_evidence(self) -> float:
        """A cached page cannot outlive the earliest preview or path it could return."""
        blocks = (r[0] for r in self.facts.get("thinking_preview", ())
                  if r[8] == "visible" and (r[12] or r[15]) and r[0] >= self.floor)
        paths = (r[5] for r in self.facts.get("file_effect", ()) if len(r) > 5 and r[2] and r[5] >= self.floor)
        return min(min(blocks, default=float("inf")), min(paths, default=float("inf")))


@dataclass
class _FlowCache:
    """The segments of one session flow read so far, ascending; the last one is open-ended.

    ``anchor`` is where the first read started: positions and step identities are counted from
    there, so that reading older segments does not change those of the events already shown.
    ``prior`` is what the session holds before the oldest segment ({turns, requests}, from the
    session's start; None while not known): turns and requests are numbered from the session's start
    with it. The segments reach from there to the end of the range, so the session's totals are
    ``prior`` and what they hold.
    """

    segments: list[_Segment] = dataclass_field(default_factory=list)
    older: bool = True
    anchor: float | None = None
    last_turn: float | None = None
    prior: dict | None = None
    epoch: str = dataclass_field(default_factory=lambda: uuid.uuid4().hex[:12])
    version: int = 0
    reads: int = 0
    checked: float = -1e18
    built: tuple | None = None
    # The numbered and filtered events of the built flow, by request shape (agent_flow): windows of one
    # flow slice them instead of numbering every event again. Keyed by version, so never stale.
    shaped: dict = dataclass_field(default_factory=dict)
    lock: threading.Lock = dataclass_field(default_factory=threading.Lock)


def _stamp(value: Any) -> tuple:
    if not isinstance(value, (list, tuple)) or len(value) < 2:
        return (0, "")
    return (int(value[0] or 0), str(value[1] or ""))


def _session_flow(db: Any, agent_id: str, since: float, until: float,
                  legacy_flow: Callable[[str, float, float], dict] | None,
                  history: HistoryScope, *, open_end: bool = False,
                  reuse: bool = False, load_older: bool = False, whole: bool = False,
                  meta: dict | None = None) -> tuple[str, list[dict], str] | None:
    """(session id, merged events, source) of a board agent, or None for an unknown agent.

    The flow is read in segments, newest first (see FLOW_PAGE_ROWS); only the newest one is read
    when a flow opens. ``load_older`` reads the next older segment; ``whole`` reads all the older
    ones at once (in parts, see FLOW_CHUNK_ROWS). Each request checks the segments' stamps (one row)
    and reads again only the segments whose records changed, so a live session reads its newest turn,
    never the whole flow. ``reuse`` skips that check for the windows of one flow. ``meta`` receives
    the anchor (where the first read started), the start of the loaded events, whether older ones
    remain, and the turns and requests of the session before them (``prior``).
    """
    sid, _agent = _resolve_agent(history, agent_id)
    node, raw = history.split(sid)
    # A PID bridge may add events from another session, so it cannot use a session stamp.
    use_memo = legacy_flow is None and ":" not in raw and hasattr(db, "__dict__")
    if not use_memo:
        if meta is not None:
            # The whole range is read: numbered from the session's start when the range starts there.
            meta.update(anchor=since, older=False, epoch="", lo=since, prior=_NONE_BEFORE if since <= 0 else None,
                        version=None, shaped=None)
        return _session_flow_build(db, None, sid, since, until, legacy_flow, history=history)
    # The live stream reads through a proxy of the db that keeps its board keys apart; a flow is not
    # a board: the stream's newest window and the older windows the HTTP route reads must come from
    # one cache, or their epochs and positions differ and no older window can join the newest.
    owner = db._db if getattr(db, "_live_projection", False) else db
    memo = owner.__dict__.setdefault("_reader_flow_memo", {})
    guard = owner.__dict__.setdefault("_reader_flow_guard", threading.Lock())
    keep = capture_mode(db, default="full") == "full"
    scope = (history.reader, node, sid, since, None if open_end else until, keep)
    with guard:
        cache = memo.get(scope)
        if cache is None:
            while len(memo) >= FLOW_MEMO_ENTRIES:
                del memo[min(memo, key=lambda k: memo[k].checked)]
            cache = memo[scope] = _FlowCache()
    # One read at a time for a session: the live loop and the HTTP route ask for the same flow.
    with cache.lock:
        floor = text_floor(db, time.time())
        fresh = bool(cache.segments) and 0 <= time.monotonic() - cache.checked < FLOW_MEMO_S
        legacy_reader = _legacy_reader(db, history)
        if not (reuse and fresh and all(floor <= seg.first_retained_evidence for seg in cache.segments)):
            _refresh_flow(cache, history, sid, since, until, keep, floor, legacy_flow=legacy_reader)
        if whole and cache.older:
            # Everything older at once: one stamp check and the rest of the range read in parts.
            _refresh_flow(cache, history, sid, since, until, keep, floor, legacy_flow=legacy_reader, older=True, rest=True)
        elif load_older and cache.older:
            _refresh_flow(cache, history, sid, since, until, keep, floor, legacy_flow=legacy_reader, older=True)
        if cache.built is None or cache.built[0] != cache.version:
            # With nothing older left, the flow starts where its range does (the session's start).
            lo = cache.segments[0].lo if cache.segments and cache.older else since
            facts, legacy = _merged_parts(cache.segments)
            cache.built = (cache.version, _flow_from_parts(db, sid, lo, until, facts, legacy, keep, floor))
            cache.shaped.clear()
        if meta is not None:
            prior = _NONE_BEFORE if not cache.older and since <= 0 else cache.prior
            meta.update(anchor=cache.anchor if cache.anchor is not None else since, older=cache.older,
                        epoch=cache.epoch, lo=cache.segments[0].lo if cache.segments else since,
                        prior=prior, version=cache.version, shaped=cache.shaped, shaped_lock=cache.lock)
        return cache.built[1]


def _legacy_reader(db: Any, history: HistoryScope) -> Callable[[str, float, float], dict]:
    if _is_reported_history(db) or history.qualified:
        return lambda *_args: {}

    def legacy_flow(session_id: str, lo: float, hi: float) -> dict:
        from .session_flow import reader_session_flow

        return reader_session_flow(history, session_id, lo, hi, limit=FLOW_READ_ROWS - 1)

    return legacy_flow


def _read_segment(history: HistoryScope, sid: str, lo: float, hi: float, keep: bool, floor: float,
                  legacy_flow: Callable[[str, float, float], dict], *, rows: int = FLOW_READ_ROWS) -> tuple[dict, dict]:
    from .projections.history import typed_rows

    # Each read returns at most ``rows`` rows; a larger segment continues in pages.
    facts = typed_rows(history.read("sequence.flow", sid=sid, since=lo, until=hi, keep_text=keep, text_floor=floor,
                                    limit=rows - 1))
    return facts, legacy_flow(sid, lo, hi) or {}


def _read_page(history: HistoryScope, sid: str, lo: float, hi: float, cuts: Any, keep: bool, floor: float,
               legacy_flow: Callable[[str, float, float], dict]) -> tuple[dict, dict]:
    """The records of ``[lo, hi)`` as one read gives them. Cut at ``cuts`` (sequence.flow_counts), a large
    page is read in parts, FLOW_PARALLEL_READS at a time, and the parts joined as one segment."""
    edges = [lo, *sorted({float(cut) for cut in cuts or () if cut is not None and lo < float(cut) < hi}), hi]
    if len(edges) == 2:
        return _read_segment(history, sid, lo, hi, keep, floor, legacy_flow)

    def part(index: int) -> tuple[dict, dict]:
        return _read_segment(history, sid, edges[index], edges[index + 1], keep, floor, legacy_flow, rows=FLOW_CHUNK_READ)

    with ThreadPoolExecutor(FLOW_PARALLEL_READS, thread_name_prefix="flow-part") as pool:
        parts = list(pool.map(part, range(len(edges) - 1)))
    facts, legacies = _merged_parts([_Segment(edges[i], (0, ""), facts, legacy, floor, i)
                                     for i, (facts, legacy) in enumerate(parts)])
    turns = [turn for legacy in legacies for turn in (legacy or {}).get("turns") or []]
    summary = next(((legacy or {}).get("summary") for legacy in legacies if (legacy or {}).get("summary")), None)
    return facts, ({"turns": turns, "summary": summary} if turns or summary else {})


_NONE_BEFORE = {"turns": 0, "requests": 0}


def _flow_counts(history: HistoryScope, sid: str, lo: float, hi: float, *, cut: bool) -> tuple[dict | None, list]:
    """The turns and requests of the session before ``lo`` ({turns, requests}, None when the view does not
    state them) and, with ``cut``, the times that cut ``[lo, hi)`` into parts of about FLOW_CHUNK_ROWS records.

    A failed count is not a failed flow: the flow is read without session-wide numbers (None) and in one part."""
    if lo <= 0 and not cut:
        return _NONE_BEFORE, []
    try:
        row = history.read("sequence.flow_counts", sid=sid, since=lo, until=hi, limit=1,
                           **({"chunk_rows": FLOW_CHUNK_ROWS} if cut else {}))[0]
    except Exception as exc:  # noqa: BLE001 - the flow itself does not depend on the count
        log.warning("Flow counts of a session failed; its turns are shown without numbers: %s: %s", type(exc).__name__, exc)
        return None, []
    known = row.get("turns") is not None and row.get("requests") is not None
    return ({"turns": int(row["turns"]), "requests": int(row["requests"])} if known else None), list(row.get("cuts") or [])


def _refresh_flow(cache: _FlowCache, history: HistoryScope, sid: str, since: float, until: float, keep: bool,
                  floor: float, *, legacy_flow: Callable[[str, float, float], dict], older: bool = False,
                  rest: bool = False) -> None:
    """Check the stamps of the loaded segments and read the changed ones; read the newest segment
    of a new flow, or with ``older`` the next older one (with ``rest`` all of the older range)."""
    bounds = [segment.lo for segment in cache.segments]
    layout = list(bounds)
    # A new turn in the open segment starts a segment of its own: later changes read that turn only.
    if layout and cache.last_turn is not None and cache.last_turn > layout[-1]:
        layout.append(cache.last_turn)
    info = history.read("sequence.flow_bounds", sid=sid, since=since, until=until, segment_bounds=layout,
                        page_rows=_ALL_ROWS if rest else FLOW_PAGE_ROWS, limit=1)[0]
    stamps = {int(row["segment"]): _stamp((row["versions"], row["newest"])) for row in info.get("stamps") or []}
    if len(layout) > len(bounds):
        # The open segment is split only when it has to be read again anyway.
        head, turn = stamps.get(len(bounds) - 1, (0, "")), stamps.get(len(bounds), (0, ""))
        whole = (head[0] + turn[0], max(head[1], turn[1]))
        old = cache.segments[-1]
        if old.stamp == whole and _floor_unchanged(old, old.lo, until, floor):
            layout.pop()
            stamps[len(bounds) - 1] = whole
    segments: list[_Segment] = []
    changed = False
    for index, lo in enumerate(layout):
        hi = layout[index + 1] if index + 1 < len(layout) else until
        stamp = stamps.get(index, (0, ""))
        old = cache.segments[index] if index < len(cache.segments) else None
        same_range = old is not None and old.lo == lo and (index + 1 < len(bounds)) == (index + 1 < len(layout))
        if same_range and old.stamp == stamp and _floor_unchanged(old, lo, hi, floor):
            segments.append(old)
            continue
        facts, legacy = _read_segment(history, sid, lo, hi, keep, floor, legacy_flow)
        cache.reads += 1
        segments.append(_Segment(lo, stamp, facts, legacy, floor, cache.reads))
        changed = True
    if not layout or (older and info.get("older")):
        page_lo = float(info.get("page_lo") if info.get("page_lo") is not None else since)
        hi = layout[0] if layout else until
        stamp = _stamp(info.get("page_stamp"))
        if rest or stamp[0] > FLOW_CHUNK_ROWS:
            # A large page (the rest of the session, or one long turn) is cut where its records are, then read in parts.
            cache.prior, cuts = _flow_counts(history, sid, page_lo, hi, cut=True)
            facts, legacy = _read_page(history, sid, page_lo, hi, cuts, keep, floor, legacy_flow)
        else:
            # What comes before the page is counted while the page is read.
            with ThreadPoolExecutor(1, thread_name_prefix="flow-counts") as pool:
                counted = pool.submit(_flow_counts, history, sid, page_lo, hi, cut=False)
                facts, legacy = _read_segment(history, sid, page_lo, hi, keep, floor, legacy_flow)
                cache.prior = counted.result()[0]
        cache.reads += 1
        segments.insert(0, _Segment(page_lo, stamp, facts, legacy, floor, cache.reads))
        changed = True
        cache.older = page_lo > since
        if cache.anchor is None:
            cache.anchor = page_lo
    else:
        cache.older = bool(info.get("older"))
    cache.last_turn = info.get("last_turn")
    cache.checked = time.monotonic()
    if changed:
        cache.segments = segments
        cache.version += 1


def _floor_unchanged(segment: _Segment, lo: float, hi: float, floor: float) -> bool:
    """Whether the retention floor of texts moved past no record of the segment since it was read."""
    return floor == segment.floor or hi <= segment.floor or lo >= floor


_SINGLETONS = ("session", "tool", "known")


def _merged_parts(segments: list[_Segment]) -> tuple[dict[str, list[tuple]], list[dict]]:
    """The records of all segments as one read of their whole range, and their legacy flows.

    The session's own rows come with every segment and agents with each segment they start or end
    in: the copy read last is the current one."""
    facts: dict[str, list[tuple]] = defaultdict(list)
    agents: dict[Any, tuple[int, tuple]] = {}
    newest = max(segments, key=lambda segment: segment.read) if segments else None
    for segment in segments:
        for kind, rows in segment.facts.items():
            if kind in _SINGLETONS:
                continue
            if kind == "agent":
                for row in rows:
                    if row[0] not in agents or agents[row[0]][0] < segment.read:
                        agents[row[0]] = (segment.read, row)
                continue
            facts[kind].extend(rows)
    if newest is not None:
        for kind in _SINGLETONS:
            if newest.facts.get(kind):
                facts[kind] = list(newest.facts[kind])
            else:
                for segment in segments:
                    if segment.facts.get(kind):
                        facts[kind] = list(segment.facts[kind])
    facts["agent"] = [row for _, row in agents.values()]
    return dict(facts), [segment.legacy for segment in segments]


def _flow_from_parts(db: Any, sid: str, since: float, until: float, facts: dict[str, list[tuple]],
                     legacy_parts: list[dict], keep: bool, floor: float) -> tuple[str, list[dict], str] | None:
    store, native_authorship = _store_flow_events(None, sid, since, until, keep_text=keep, text_floor=floor, facts=facts)
    legacy: list[dict] = []
    legacy_source = ""
    for part in legacy_parts:
        events, source = _legacy_flow_events(part or {})
        legacy.extend(events)
        if events:
            legacy_source = legacy_source or source
    return _finish_flow(sid, store, native_authorship, legacy, legacy_source, facts, keep, floor)


def _session_flow_build(db: Any, conn: Any | None, sid: str, since: float, until: float,
                        legacy_flow: Callable[[str, float, float], dict] | None, *,
                        history: HistoryScope | None = None) -> tuple[str, list[dict], str] | None:
    """The whole flow of a range in one pass: for the flows a segment stamp cannot follow."""
    if _is_reported_history(db) or (history is not None and history.qualified):
        legacy_flow = lambda *_args: {}
    elif legacy_flow is None:
        def legacy_flow(session_id: str, lo: float, hi: float) -> dict:
            from .session_flow import reader_session_flow

            return reader_session_flow(history, session_id, lo, hi)

    keep = capture_mode(db, default="full") == "full"
    floor = text_floor(db, time.time())
    facts = None
    if history is not None:
        from .projections.history import typed_rows

        facts = typed_rows(history.read("sequence.flow", sid=sid, since=since, until=until,
                                        keep_text=keep, text_floor=floor, limit=FLOW_READ_ROWS - 1))
    store, native_authorship = _store_flow_events(conn, sid, since, until, keep_text=keep, text_floor=floor, facts=facts)
    legacy, legacy_source = _legacy_flow_events(legacy_flow(sid, since, until) or {})
    return _finish_flow(sid, store, native_authorship, legacy, legacy_source, facts or {}, keep, floor)


def _finish_flow(sid: str, store: list[dict], native_authorship: bool, legacy: list[dict], legacy_source: str,
                 facts: dict, keep: bool, floor: float) -> tuple[str, list[dict], str] | None:
    if native_authorship:
        legacy = [event for event in legacy if event["type"] != "user_message"]
    known = bool(facts.get("known"))
    if not store and not legacy and not known:
        return None
    source = ("store+" + legacy_source if legacy else "store") if store else (legacy_source if legacy else "store")
    merged = _merge_flow(store, legacy)
    _attach_flow_evidence(merged, facts, keep, floor)
    for ev in merged:
        if ev.get("model"):
            # One spelling per model across the store and telemetry (Copilot writes claude-opus-5.5).
            ev["model"] = canonical_model_id(ev["model"])
        if ev["type"] == "user_message" and (not keep or ev["ts"] < floor):
            ev.update(message="", preview="", redacted=True, text_status="expired" if keep else "withheld")
    return sid, merged, source


def _turn_marks(events: list[dict]) -> list[dict]:
    """Where each turn starts among ``events`` and what it holds, for a scrubber over a long flow."""
    marks: list[dict] = []
    for index, event in enumerate(events):
        turn = event.get("turn_index")
        if turn is None:
            continue
        if not marks or marks[-1]["turn"] != turn:
            marks.append({"turn": turn, "offset": index, "ts": event["ts"], "end_ts": event["ts"], "events": 0,
                          "tokens": 0, "tools": 0, "errors": 0, "subagents": 0, "prompt": ""})
        mark = marks[-1]
        kind = event["type"]
        mark["events"] += 1
        if not _of_session(event):
            mark["end_ts"] = max(mark["end_ts"], event.get("end_ts") or event["ts"])
        mark["tokens"] = max(mark["tokens"], int(event.get("rt_tokens") or 0))
        mark["tools"] += kind == "tool_use"
        mark["subagents"] += kind == "subagent" and event.get("counted") is not False
        mark["errors"] += kind == "error" or bool(event.get("is_error")) or (kind == "tool_use" and event.get("success") is False)
        if kind == "user_message" and not mark["prompt"]:
            mark["prompt"] = _clip(event.get("preview") or event.get("message"), 120)
    return marks


def agent_flow(
    db: Any,
    agent_id: str,
    since: float | None = None,
    until: float | None = None,
    now: float | None = None,
    legacy_flow: Callable[[str, float, float], dict] | None = None,
    limit: int | None = None,
    *,
    q: str = "", category: str = "", tool_name: str = "", flow_agent: str = "", failed: bool = False,
    skill_name: str = "", skill_phase: str = "",
    offset: int | None = None,
    history: HistoryScope | None = None,
    whole: bool = False,
    at: float | None = None,
    load_all: bool = False,
) -> tuple[int, dict]:
    """The session flow of a board agent: ``{turns, summary}`` like ``build_session_flow``.

    Each event carries ``cum_tokens`` (input and output so far in the session), ``rt_tokens``
    (so far in its turn) and ``turn_index``. The summary counts every event in the range and
    marks where each turn starts among the matching events. One window of ``limit`` matching
    events is returned, FLOW_DEFAULT_EVENTS by default and at most MAX_FLOW_EVENTS: the newest
    events, or the events from position ``offset`` (0 is the oldest matching event). A window
    with an offset reads the flow kept for the previous window, so all windows of one flow
    count the same events.

    A subagent id gives the steps of that subagent alone (``flow_scope.kind`` "agent"), so the
    summary counts what the subagent did; ``whole`` gives the whole session of its main agent.
    Events carry ``step`` (the identity of their step in this flow) and, numbered from the session's
    start over the scope before filters, ``turn_index``, ``request_n`` on model calls and ``step_n``
    once the flow is read from the start (see _number_from_start); ``summary.session_turns`` and
    ``session_requests`` count the whole session, loaded or not.

    ``load_all`` reads every older event before answering, in a few large reads (a Load all).

    ``at`` (seconds) names a time to open the flow at: the server reads older segments until one holds it, and
    ``summary.at_offset`` is the position of the model call of that time (within a millisecond), else of the
    first event at or after it, so a window read from that position shows it without walking back window by window.
    """
    now = time.time() if now is None else now
    history = history or HistoryScope.local(db)
    lo, hi = since if since is not None else 0.0, until if until is not None else now + 60.0
    from .flow_filters import select_events, session_kql_url

    meta: dict = {}
    if category == "skills" or skill_name or skill_phase:
        from .flow_skills import skill_events

        sid, _ = _resolve_agent(history, agent_id)
        events = skill_events(db, sid, lo, hi, live_end=until is None, history=history)
        if not events and not _session_flow(db, sid, lo, hi, legacy_flow, history, open_end=until is None):
            return 404, {"error": "No such agent"}
        summary = {"skill_evidence": True, "event_count": len(events)}
        flow_scope = {"kind": "session", "agent_id": agent_id, "session_id": sid, "subagent": False}
    else:
        load_older = False
        while True:
            found = _session_flow(db, agent_id, lo, hi, legacy_flow, history, open_end=until is None,
                                  reuse=offset is not None or at is not None or load_all, load_older=load_older,
                                  whole=load_all, meta=meta)
            if found is None:
                return 404, {"error": "No such agent"}
            sid, records, source = found
            events, summary, flow_scope = _shaped(meta, ("numbered", whole, agent_id), partial(
                _numbered_flow, records, source, agent_id, sid, history, whole=whole, meta=meta, lo=lo))
            summary = dict(summary)
            if (offset is None and at is None) or not meta.get("older"):
                break
            if at is not None:
                # The oldest loaded segment starts at or before the asked time: the event is loaded.
                if meta.get("lo", lo) <= at:
                    break
            else:
                # A window that starts before the loaded events reads the next older segment first.
                base = sum(1 for e in events if e["ts"] < meta["anchor"])
                if int(offset) >= -base:
                    break
            load_older = True
    capture = capture_mode(db, default="full")
    # Positions count from where the flow's first read started (its anchor): reading older segments
    # adds events at negative positions and moves none of the events shown already.
    anchor = meta.get("anchor", lo)
    filters = (q, category, tool_name, flow_agent, failed, skill_name, skill_phase, capture)

    def select() -> tuple:
        matches, scope = select_events(events, q=q, category=category, tool_name=tool_name, flow_agent=flow_agent,
                                       failed=failed, allow_text=capture == "full", skill_name=skill_name,
                                       skill_phase=skill_phase)
        base = sum(1 for e in matches if e["ts"] < anchor)
        marks = _turn_marks(matches)
        for mark in marks:
            mark["offset"] -= base
        return matches, scope, base, marks

    if "skill_evidence" in summary:
        matches, scope, base, marks = select()
    else:
        matches, scope, base, marks = _shaped(meta, ("selected", whole, agent_id, filters), select)
    keep = max(1, min(int(limit or FLOW_DEFAULT_EVENTS), MAX_FLOW_EVENTS))
    start = max(0, len(matches) - keep) if offset is None else max(0, min(int(offset) + base, len(matches)))
    shown = matches[start:start + keep]
    # A subagent's own steps start at its start: once that is loaded, the older segments of the session hold none
    # of its steps, so nothing older is offered.
    older = bool(meta.get("older")) and not (flow_scope.get("kind") == "agent" and summary.get("step_numbers"))
    summary["offset"] = start - base
    summary["first_offset"] = -base
    summary["matched_events"] = len(matches) - base
    summary["shown_events"] = len(shown)
    summary["omitted_events"] = start
    summary["older_events"] = older
    summary["complete"] = not older
    summary["flow_epoch"] = meta.get("epoch", "")
    if at is not None:
        summary["at_offset"] = _position_at(matches, at) - base if matches else None
    summary["turn_marks"] = marks
    settings = reader_feature(HistoryScope.local(db).reader, "connection_info")
    return 200, {"session_id": sid, "turns": shown, "summary": summary, "scope": scope, "flow_scope": flow_scope,
                 "capture_mode": capture,
                 "node_id": settings.node_id if settings else None,
                 "session_kql_url": session_kql_url(settings, sid, since, until)}


_SHAPED_ENTRIES = 6


def _shaped(meta: dict, key: tuple, make: Callable[[], tuple]) -> tuple:
    """``make()`` once per version of a flow and request shape: every window of one flow, and the polls of a
    flow that did not change, slice what was numbered and filtered for the first. The result is shared and
    never changed after it is made. A flow read whole for each request (no version) makes it every time."""
    shaped, version, lock = meta.get("shaped"), meta.get("version"), meta.get("shaped_lock")
    if shaped is None or version is None or lock is None:
        return make()
    full = (version, meta.get("epoch"), _frozen(meta.get("prior")), bool(meta.get("older")), meta.get("anchor"), *key)
    # The dict is the flow's, shared by every request of it (the live stream, polls, older windows): read and
    # change it under the flow's lock; ``make`` runs outside it, so a slow shape does not hold the other requests.
    with lock:
        found = shaped.get(full)
    if found is None:
        found = make()
        with lock:
            while len(shaped) >= _SHAPED_ENTRIES:
                shaped.pop(next(iter(shaped)), None)
            found = shaped.setdefault(full, found)
    return found


def _frozen(counts: dict | None) -> tuple | None:
    return None if counts is None else (counts["turns"], counts["requests"])


def _numbered_flow(records: list[dict], source: str, agent_id: str, sid: str, history: HistoryScope, *, whole: bool,
                   meta: dict, lo: float) -> tuple[list[dict], dict, dict]:
    """The events of the flow's scope with their turns, steps and requests numbered, its summary, and its scope."""
    events = [dict(e) for e in records]  # aggregation annotates events; don't mutate another reader's cached flow
    agent_raw, session_raw = history.split(agent_id)[1], history.split(sid)[1]
    own = None if whole else _agent_scope(events, agent_raw, session_raw)
    flow_scope = {"kind": "agent" if own is not None else "session", "agent_id": agent_id, "session_id": sid,
                  "subagent": bool(agent_raw and agent_raw != session_raw)}
    if own is not None:
        events = own
    _link_spawns(events)
    cumulative, largest = _aggregate_flow(events)
    summary = _flow_summary(events, source, cumulative, largest)
    summary["total_steps"] = _number_steps(events)
    from_start = not meta.get("older") and lo <= 0
    if own is not None:
        # A subagent's prompt is the task its main agent gave it.
        summary["total_turns"] = sum(1 for e in events if e["type"] == "subagent")
        # Its own steps start at its start: with the start loaded, every step of it is.
        from_start = from_start or any(e["type"] == "subagent" for e in events)
        prior, totals = (_NONE_BEFORE if from_start else None), None
    else:
        prior, totals = meta.get("prior"), None
        if prior is not None:
            # The loaded events reach from the oldest one to the end of the range: with what came before them,
            # the session's turns and requests up to that end.
            totals = {"turns": prior["turns"] + sum(1 for e in events if e["type"] == "user_message"),
                      "requests": prior["requests"] + sum(1 for e in events if e["type"] == "api_call")}
    _number_from_start(events, prior=prior, steps_known=from_start)
    _rebase(events, meta.get("anchor", lo))
    summary["step_numbers"] = from_start
    summary["session_turns"] = totals["turns"] if totals else None
    summary["session_requests"] = totals["requests"] if totals else None
    return events, summary, flow_scope


def _position_at(events: list[dict], at: float) -> int:
    """Index of the model call at ``at`` (within a millisecond), else of the first event at or after it, else the last."""
    call = next((i for i, e in enumerate(events) if e["type"] == "api_call" and abs(e["ts"] - at) < 1e-3), None)
    if call is not None:
        return call
    return next((i for i, e in enumerate(events) if e["ts"] >= at), len(events) - 1)


def _rebase(events: list[dict], anchor: float) -> None:
    """Count step identities (``step``) from the anchor: the events before it, read later as older
    segments, get identities of zero and below, and those of the events after it stay as they were,
    so the windows of one flow group their events into the same steps. ``step`` is an identity, not
    a number to show: ``step_n`` is (see _number_from_start)."""
    shift = max((int(e["step"]) for e in events if e["ts"] < anchor and e.get("step") is not None), default=0)
    if shift:
        for event in events:
            if event.get("step") is not None:
                event["step"] -= shift


def _number_from_start(events: list[dict], *, prior: dict | None, steps_known: bool) -> None:
    """Number turns, requests and steps from the session's start (1 is its first prompt, model
    request and step), as numbers to show; never zero or below.

    The events count them from the first event loaded; ``prior`` holds the turns and requests of the
    session before it, so their numbers are exact whatever is loaded. Steps are counted only by
    reading every event before them: ``step_n`` is given when ``steps_known`` (the flow is read from
    the session's start) and left out otherwise, as a request or turn number is without ``prior``.
    Events before the first loaded prompt belong to the turn of the last prompt before them (turn 0
    when the session has none)."""
    for event in events:
        if steps_known and event.get("step") is not None:
            event["step_n"] = event["step"]
        if prior is None:
            event.pop("request_n", None)
            event.pop("turn_index", None)
            continue
        if event.get("request_n") is not None:
            event["request_n"] += prior["requests"]
        if event.get("turn_index") is not None:
            event["turn_index"] += prior["turns"]


def _clip(text: Any, limit: int = ACTION_SUMMARY_CHARS) -> str:
    text = " ".join(str(text or "").split())
    return text[: limit - 1] + "…" if len(text) > limit else text


def _flow_action(event: dict) -> dict | None:
    """One transcript action of a flow event, or None for an event that is not an action."""
    kind = event["type"]
    if kind not in ("api_call", "api_response", "tool_use", "subagent", "error", "hook", "compaction"):
        return None
    name = {
        "api_call": event.get("model"),
        "api_response": event.get("model"),
        "tool_use": event.get("to"),
        "subagent": event.get("to"),
        "error": event.get("error_type"),
        "hook": event.get("hook_name"),
        "compaction": event.get("trigger") or "compaction",
    }[kind]
    action: dict = {"ts": event["ts"], "kind": kind, "name": name or "", "duration_ms": event.get("duration_ms") or 0}
    inputs = {"tool_use": event.get("target") or event.get("input_preview"), "subagent": event.get("prompt")}
    outputs = {
        "tool_use": event.get("result_summary"),
        "api_response": event.get("response_preview"),
        "error": event.get("error_message"),
        "api_call": event.get("error_type") if event.get("is_error") else None,
    }
    if inputs.get(kind):
        action["input_summary"] = _clip(inputs[kind])
    if outputs.get(kind):
        action["output_summary"] = _clip(outputs[kind])
    if kind == "api_call":
        action["tokens"] = dict(event.get("tokens") or _zero_tokens())
        action["success"] = not event.get("is_error")
    if kind == "tool_use" and isinstance(event.get("success"), bool):
        action["success"] = event["success"]
    if event.get("counted") is False:
        action["counted"] = False
    detail = {key: event[key] for key in ("exit_code", "confirm", "agent_id") if event.get(key) not in _EMPTY}
    if kind == "api_response" and event.get("response"):
        detail["response"] = event["response"]
    if detail:
        action["detail"] = detail
    return action


def _transcript_turn(ts: float, prompt: str = "", opened_by_prompt: bool = False) -> dict:
    return {
        "ts": ts,
        "end_ts": ts,
        "prompt": prompt,
        "prompt_preview": prompt[:FLOW_PREVIEW_CHARS],
        "prompt_event": opened_by_prompt,
        "response": "",
        "response_preview": "",
        "model": "",
        "tokens": {**_zero_tokens(), "total": 0},
        "api_calls": 0,
        "duration_ms": 0,
        "wall_ms": 0,
        "reply_ms": None,
        "actions": [],
        "tool_use_count": 0,
        # The agent's own summary of what the turn achieved (Copilot CLI task_complete), "" when none.
        "outcome": "",
    }


def _flow_transcript(events: list[dict]) -> list[dict]:
    """Turns from flow events: each prompt opens a turn, and what follows belongs to it."""
    turns: list[dict] = []
    current: dict | None = None
    for event in events:
        if event["type"] == "user_message":
            current = _transcript_turn(event["ts"], event.get("message") or "", True)
            current["end_ts"] = event.get("end_ts") or event["ts"]
            turns.append(current)
            continue
        if event["type"] == "task_summary":
            if current is None:
                current = _transcript_turn(event["ts"])
                turns.append(current)
            current["outcome"] = (current["outcome"] + "\n\n" + event["summary"]) if current["outcome"] else event["summary"]
            continue
        action = _flow_action(event)
        if action is None:
            continue
        if current is None:
            current = _transcript_turn(event["ts"])
            turns.append(current)
        current["actions"].append(action)
        current["end_ts"] = max(current["end_ts"], event.get("end_ts") or event["ts"])
        if action["kind"] == "api_response" and event.get("response"):
            current["response"] = (current["response"] + "\n\n" + event["response"]) if current["response"] else event["response"]
    for turn in turns:
        _tally_turn(turn)
    return turns


def _tally_turn(turn: dict) -> None:
    """Tokens, model calls, reply time and counts of a turn, from its actions."""
    calls = [a for a in turn["actions"] if a["kind"] == "api_call"]
    tokens = _zero_tokens()
    models: dict[str, int] = defaultdict(int)
    for call in calls:
        for key in tokens:
            tokens[key] += int((call.get("tokens") or {}).get(key) or 0)
        if call.get("name"):
            models[call["name"]] += 1
    if calls:
        turn["tokens"] = {**tokens, "total": tokens["input"] + tokens["output"]}
        turn["api_calls"] = len(calls)
        turn["model"] = max(models, key=models.get) if models else turn.get("model") or ""
    durations = [a["duration_ms"] for a in calls if a.get("duration_ms")]
    turn["duration_ms"] = sum(durations) if durations else turn.get("duration_ms") or 0
    turn["reply_ms"] = sum(durations) if durations else turn.get("reply_ms")
    turn["wall_ms"] = round((turn["end_ts"] - turn["ts"]) * 1000) if turn["end_ts"] > turn["ts"] else turn["duration_ms"]
    turn["tool_use_count"] = sum(1 for a in turn["actions"] if a["kind"] == "tool_use")
    turn["response_preview"] = turn["response"][:FLOW_PREVIEW_CHARS]


def _merge_transcript(turns: list[dict], legacy: dict | None) -> list[dict]:
    """Turns with the live analyzer's turns merged in. A legacy turn whose prompt is within
    FLOW_MATCH_S of a turn's is the same turn: it adds the text and actions the turn lacks."""
    if not legacy or not legacy.get("turns"):
        return turns
    prompted = sorted((t for t in turns if t["prompt_event"]), key=lambda t: t["ts"])
    times = [t["ts"] for t in prompted]
    for other in legacy["turns"]:
        at = bisect.bisect_left(times, other.get("ts") or 0)
        near = [prompted[j] for j in (at - 1, at) if 0 <= j < len(prompted) and abs(prompted[j]["ts"] - (other.get("ts") or 0)) <= FLOW_MATCH_S]
        if not near:
            turn = _transcript_turn(other.get("ts") or 0, other.get("prompt") or "", bool(other.get("prompt")))
            turn.update({k: other[k] for k in ("end_ts", "model", "tokens", "api_calls", "duration_ms", "wall_ms") if other.get(k) not in _EMPTY})
            turn["response"] = other.get("response") or ""
            turn["actions"] = list(other.get("actions") or [])
            turn["tool_use_count"] = sum(1 for a in turn["actions"] if a.get("kind") == "tool_use")
            turn["response_preview"] = turn["response"][:FLOW_PREVIEW_CHARS]
            turns.append(turn)
            continue
        turn = min(near, key=lambda t: abs(t["ts"] - (other.get("ts") or 0)))
        for key in ("prompt", "prompt_preview", "response"):
            if other.get(key) and not turn.get(key):
                turn[key] = other[key]
        for action in other.get("actions") or []:
            same = any(
                a["kind"] == action.get("kind") and a.get("name") == action.get("name") and abs(a["ts"] - (action.get("ts") or 0)) <= FLOW_MATCH_S
                for a in turn["actions"]
            )
            if not same:
                turn["actions"].append(action)
        turn["actions"].sort(key=lambda a: a.get("ts") or 0)
        turn["end_ts"] = max(turn["end_ts"], other.get("end_ts") or 0)
        _tally_turn(turn)
    turns.sort(key=lambda t: t["ts"])
    return turns


def agent_transcript(
    db: Any,
    agent_id: str,
    now: float | None = None,
    legacy_flow: Callable[[str, float, float], dict] | None = None,
    legacy_transcript: Callable[[str], dict | None] | None = None,
    turn: float | None = None,
    brief: bool = True,
    *,
    history: HistoryScope | None = None,
) -> tuple[int, dict]:
    """The transcript of a board agent's session: one turn per prompt, with its reply and actions.

    ``replies_kept`` is False when no reply text is stored for the session; the turns then
    carry the prompts, actions and tokens, and ``reply_note`` says that the text is not kept.

    By default each turn is brief: the first FLOW_PREVIEW_CHARS of its prompt and reply, its
    counts and tokens, no actions, and ``detail`` True when the full turn holds more. ``turn``
    names one turn by its timestamp and returns that turn whole under ``turn``; ``brief=False``
    returns every turn whole.
    """
    now = time.time() if now is None else now
    found = _session_flow(db, agent_id, 0.0, now + 60.0, legacy_flow, history or HistoryScope.local(db), open_end=True,
                          whole=True)
    if found is None:
        return 404, {"error": "No such agent"}
    sid, events, source = found
    cumulative, largest = _aggregate_flow(events)
    flow_summary = _flow_summary(events, source, cumulative, largest)
    live = None
    turns = _merge_transcript(_flow_transcript(events), live)
    replies_kept = any(t["response"] or t.get("outcome") for t in turns)
    actions = [a for t in turns for a in t["actions"]]
    summary = {
        **{k: flow_summary[k] for k in ("total_input_tokens", "total_output_tokens", "total_cache_tokens", "total_tokens", "avg_tokens_per_call", "duration_s", "source")},
        "total_turns": sum(1 for t in turns if t["prompt_event"]),
        "total_api_calls": sum(t["api_calls"] for t in turns),
        "total_tool_uses": sum(t["tool_use_count"] for t in turns),
        "compactions": sum(1 for a in actions if a.get("kind") == "compaction"),
        "errors": sum(1 for a in actions if a.get("kind") == "error" or (a.get("kind") in ("api_call", "tool_use") and a.get("success") is False)),
        "subagents": sum(1 for a in actions if a.get("kind") == "subagent" and a.get("counted") is not False),
        "event_count": len(actions) + sum(1 for t in turns if t["prompt_event"]),
    }
    body = {
        "session_id": sid,
        "summary": summary,
        "capture_mode": capture_mode(db, default="full"),
        "replies_kept": replies_kept,
        "reply_note": None if replies_kept else REPLY_NOT_KEPT,
        "is_live": bool(live and live.get("is_live")),
    }
    if turn is not None:
        match = min(turns, key=lambda t: abs(t["ts"] - turn), default=None)
        if match is None or abs(match["ts"] - turn) > 0.001:
            return 404, {"error": "No such turn"}
        return 200, {**body, "turn": match}
    return 200, {**body, "turns": [_brief_turn(t) for t in turns] if brief else turns}


def _brief_turn(turn: dict) -> dict:
    """A turn without its actions and long texts, and ``detail`` when the whole turn holds more."""
    prompt, response = turn.get("prompt") or "", turn.get("response") or ""
    more = bool(turn.get("actions")) or len(prompt) > FLOW_PREVIEW_CHARS or len(response) > FLOW_PREVIEW_CHARS
    outcome = turn.get("outcome") or ""
    more = more or len(outcome) > FLOW_PREVIEW_CHARS
    return {**turn, "prompt": prompt[:FLOW_PREVIEW_CHARS], "response": response[:FLOW_PREVIEW_CHARS],
            "outcome": outcome[:FLOW_PREVIEW_CHARS], "actions": [], "detail": more}
