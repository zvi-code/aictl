# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""Post-processing and historical reconstruction for ``/api/v2/session/process``."""

from __future__ import annotations

import json
from collections import defaultdict, deque
from collections.abc import Mapping
from typing import Any

from ..ingesters.v2.process_tracking import (
    DESCRIPTION_MAX_CHARS,
    MAX_TRANSITIONS,
    TodoProcessTracker,
    normalize_todo_status,
    summarize_todo_items,
)
from ..ingesters.v2.sink import valid_ts
from .projection_utils import mask_secrets

_CONTENT_MAX_CHARS = 32_000


def _parse_json(value: Any) -> Any:
    if isinstance(value, (dict, list)):
        return value
    if isinstance(value, str) and value.strip():
        try:
            return json.loads(value)
        except ValueError:
            return None
    return None


def _mask(text: Any, *, keep_text: bool, limit: int = _CONTENT_MAX_CHARS) -> str | None:
    if not keep_text or text is None:
        return None
    s = str(text).strip()
    if not s:
        return None
    masked = mask_secrets(s)
    return masked[:limit] if len(masked) > limit else masked


def _ts(value: Any) -> float | None:
    if isinstance(value, (int, float)):
        return float(value)
    return valid_ts(value)


def _compute_dag_topology(
    items: list[dict[str, Any]],
    deps: list[list[str]],
) -> list[dict[str, Any]]:
    """Attach ``depends_on``, ``blocks``, and topological ``depth`` to each todo item (cycle-safe)."""
    by_id = {str(it["id"]): idx for idx, it in enumerate(items) if it.get("id")}
    depends_on: dict[str, list[str]] = defaultdict(list)
    blocks: dict[str, list[str]] = defaultdict(list)

    for pair in deps:
        if not isinstance(pair, (list, tuple)) or len(pair) != 2:
            continue
        child, parent = str(pair[0]), str(pair[1])
        if not child or not parent or child == parent:
            continue
        if parent not in depends_on[child]:
            depends_on[child].append(parent)
        if child not in blocks[parent]:
            blocks[parent].append(child)

    # Kahn topological layering over items present in the list.
    indegree: dict[str, int] = {}
    for tid in by_id:
        indegree[tid] = sum(1 for p in depends_on.get(tid, ()) if p in by_id)

    depth: dict[str, int] = {}
    queue: deque[str] = deque(tid for tid in by_id if indegree[tid] == 0)
    while queue:
        cur = queue.popleft()
        parents = [p for p in depends_on.get(cur, ()) if p in by_id]
        depth[cur] = (max((depth.get(p, 0) for p in parents), default=-1) + 1) if parents else 0
        for nxt in blocks.get(cur, ()):
            if nxt not in indegree:
                continue
            indegree[nxt] -= 1
            if indegree[nxt] == 0:
                queue.append(nxt)

    # Any cycle remnants receive max depth + 1 so they still render cleanly.
    fallback_depth = (max(depth.values()) + 1) if depth else 0
    enriched: list[dict[str, Any]] = []
    for it in items:
        tid = str(it.get("id") or "")
        copy = dict(it)
        copy["depends_on"] = depends_on.get(tid, [])
        copy["blocks"] = blocks.get(tid, [])
        copy["depth"] = depth.get(tid, fallback_depth)
        enriched.append(copy)
    return enriched


def build_session_process(rows: list[dict[str, Any]], *, keep_text: bool = True) -> list[dict[str, Any]]:
    """Assemble one structured process document from ``session.process`` KQL union rows."""
    if not rows:
        return []

    summary_row: dict[str, Any] = {}
    digests: list[dict[str, Any]] = []
    objectives_raw: list[dict[str, Any]] = []
    milestones_raw: list[dict[str, Any]] = []
    todo_calls: list[dict[str, Any]] = []

    for row in rows:
        rt = str(row.get("row_type") or "")
        if rt == "summary":
            summary_row = row
        elif rt == "digest":
            digests.append(row)
        elif rt == "objective":
            objectives_raw.append(row)
        elif rt == "milestone":
            milestones_raw.append(row)
        elif rt == "todo_call":
            todo_calls.append(row)

    # 1. Reconstruct transition history + descriptions from recorded todo/sql tool calls.
    tracker = TodoProcessTracker()
    todo_calls.sort(key=lambda r: (_ts(r.get("ts")) or 0.0, str(r.get("tool_call_id") or "")))
    for call in todo_calls:
        if call.get("is_error") is True:
            continue
        tname = str(call.get("tool_name") or "")
        raw_args = _parse_json(call.get("input_blob")) or _parse_json(call.get("input"))
        if not isinstance(raw_args, Mapping):
            # Fallback to target string for sql if tool_io_text expired
            if tname.lower() == "sql" and isinstance(call.get("target"), str):
                raw_args = {"query": call["target"]}
            else:
                continue
        tracker.record_tool_call(
            tname,
            raw_args,
            ts=_ts(call.get("completed_at")) or _ts(call.get("ts")),
            tool_call_id=str(call.get("tool_call_id") or "") or None,
            agent_id=str(call.get("agent_id") or "") or None,
            turn_index=call.get("turn_index") if isinstance(call.get("turn_index"), int) else None,
            keep_text=keep_text,
        )

    # 2. Extract digests (todos, plan, task_complete, checkpoint, recovery_checkpoint, inbox).
    todos_digest: dict[str, Any] | None = None
    plan_doc: dict[str, Any] | None = None
    task_completions: list[dict[str, Any]] = []
    checkpoints: list[dict[str, Any]] = []
    inbox_count = 0

    for d in digests:
        kind = str(d.get("kind") or "")
        if kind == "todos":
            if todos_digest is None or (_ts(d.get("ts")) or 0.0) >= (_ts(todos_digest.get("ts")) or 0.0):
                todos_digest = d
        elif kind == "plan":
            if plan_doc is None or (_ts(d.get("ts")) or 0.0) >= (_ts(plan_doc.get("ts")) or 0.0):
                content = _mask(d.get("content") or d.get("preview"), keep_text=keep_text)
                plan_doc = {
                    "ts": _ts(d.get("ts")),
                    "title": str(d.get("title") or "Session plan"),
                    "size_bytes": d.get("size_bytes"),
                    "preview": _mask(d.get("preview"), keep_text=keep_text, limit=500),
                    "content": content,
                }
        elif kind == "task_complete":
            st_obj = _parse_json(d.get("structured"))
            success = st_obj.get("success") if isinstance(st_obj, Mapping) else None
            task_completions.append({
                "seq": d.get("seq"),
                "ts": _ts(d.get("ts")),
                "agent_id": str(d.get("agent_id") or "") or None,
                "title": str(d.get("title") or "Task complete"),
                "success": success,
                "preview": _mask(d.get("preview"), keep_text=keep_text, limit=500),
                "content": _mask(d.get("content") or d.get("preview"), keep_text=keep_text),
            })
        elif kind in ("checkpoint", "recovery_checkpoint"):
            checkpoints.append({
                "kind": kind,
                "seq": d.get("seq"),
                "ts": _ts(d.get("ts")),
                "agent_id": str(d.get("agent_id") or "") or None,
                "title": _mask(d.get("title"), keep_text=True, limit=200) or kind,
                "size_bytes": d.get("size_bytes"),
                "preview": _mask(d.get("preview"), keep_text=keep_text, limit=500),
                "content": _mask(d.get("content") or d.get("preview"), keep_text=keep_text, limit=12_000),
            })
        elif kind == "inbox":
            st_obj = _parse_json(d.get("structured"))
            if isinstance(st_obj, Mapping) and isinstance(st_obj.get("count"), int):
                inbox_count = max(inbox_count, int(st_obj["count"]))

    task_completions.sort(key=lambda r: (r.get("ts") or 0.0, r.get("seq") or 0))
    checkpoints.sort(key=lambda r: (r.get("ts") or 0.0, r.get("seq") or 0))

    # 3. Merge authoritative todos digest with tracker-reconstructed descriptions, timings, and transitions.
    todos_block: dict[str, Any] | None = None
    digest_struct = _parse_json(todos_digest.get("structured")) if todos_digest else None
    if isinstance(digest_struct, Mapping) and isinstance(digest_struct.get("items"), list):
        raw_items = digest_struct.get("items") or []
        raw_deps = digest_struct.get("deps") if isinstance(digest_struct.get("deps"), list) else []
        deps = [[str(p[0]), str(p[1])] for p in raw_deps if isinstance(p, (list, tuple)) and len(p) == 2]
        if not deps and tracker.deps:
            deps = [[a, b] for a, b in sorted(tracker.deps)]

        merged_items: list[dict[str, Any]] = []
        for raw in raw_items:
            if not isinstance(raw, Mapping):
                continue
            tid = str(raw.get("id") or "")
            if not tid:
                continue
            rec = tracker.items.get(tid) or {}
            status = normalize_todo_status(raw.get("status"))
            desc = _mask(raw.get("description") or rec.get("description"), keep_text=keep_text, limit=DESCRIPTION_MAX_CHARS)
            created_at = _ts(raw.get("created_at")) or _ts(rec.get("created_at"))
            updated_at = _ts(raw.get("updated_at")) or _ts(rec.get("updated_at"))
            started_at = _ts(raw.get("started_at")) or tracker.started_at_by_id.get(tid)
            completed_at = _ts(raw.get("completed_at")) or tracker.completed_at_by_id.get(tid)
            if completed_at is None and status == "done" and updated_at is not None:
                completed_at = updated_at
            active_ms = raw.get("active_ms")
            if active_ms is None and started_at is not None and completed_at is not None and completed_at >= started_at:
                active_ms = round((completed_at - started_at) * 1000.0, 1)
            item: dict[str, Any] = {
                "id": tid,
                "title": _mask(raw.get("title"), keep_text=True, limit=240) or tid,
                "status": status,
                "created_at": created_at,
                "updated_at": updated_at,
                "started_at": started_at,
                "completed_at": completed_at,
                "active_ms": active_ms,
            }
            if desc:
                item["description"] = desc
            merged_items.append(item)

        stored_transitions = digest_struct.get("transitions")
        transitions = (
            stored_transitions
            if isinstance(stored_transitions, list) and stored_transitions
            else tracker.transitions
        )
        # Mask transition summaries safely
        clean_transitions = []
        for tr in transitions[-MAX_TRANSITIONS:]:
            if not isinstance(tr, Mapping):
                continue
            tr_copy = dict(tr)
            if tr_copy.get("summary"):
                tr_copy["summary"] = _mask(tr_copy["summary"], keep_text=True, limit=240) or ""
            clean_transitions.append(tr_copy)

        topo_items = _compute_dag_topology(merged_items, deps)
        summary = summarize_todo_items(topo_items)
        todos_block = {
            **summary,
            "source": str(digest_struct.get("source") or tracker.source or "session.db"),
            "updated_at": _ts(todos_digest.get("ts")) if todos_digest else tracker.last_ts,
            "items": topo_items,
            "deps": deps,
            "transitions": clean_transitions,
        }
    elif tracker.has_data:
        payload = tracker.build_digest_payload(keep_text=keep_text)
        topo_items = _compute_dag_topology(payload["items"], payload["deps"])
        summary = summarize_todo_items(topo_items)
        todos_block = {
            **summary,
            "source": payload["source"],
            "updated_at": tracker.last_ts,
            "items": topo_items,
            "deps": payload["deps"],
            "transitions": payload["transitions"],
        }

    # 4. Autopilot objectives
    objectives: list[dict[str, Any]] = []
    for o in objectives_raw:
        objectives.append({
            "objective_id": o.get("objective_id"),
            "status": str(o.get("status") or "unknown"),
            "autopilot_origin": o.get("autopilot_origin"),
            "turn_count": o.get("turn_count"),
            "continuation_count": o.get("continuation_count"),
            "resume_count": o.get("resume_count"),
            "token_count": o.get("token_count"),
            "credit_count_nano_aiu": o.get("credit_count_nano_aiu"),
            "pause_reason": _mask(o.get("pause_reason"), keep_text=True, limit=300),
            "created_at": _ts(o.get("created_at")),
            "updated_at": _ts(o.get("updated_at")),
            "preview": _mask(o.get("preview"), keep_text=keep_text, limit=500),
            "completion_summary": _mask(o.get("content"), keep_text=keep_text),
        })
    objectives.sort(key=lambda r: (r.get("created_at") or 0.0, r.get("objective_id") or 0))

    # 5. Unified chronological milestones (deduped by tool_call_id so reconstructed + stored don't double).
    milestones: list[dict[str, Any]] = []
    seen_todo_tcids: set[str] = set()
    for m in milestones_raw:
        tcid = str(m.get("tool_call_id") or "")
        etype = str(m.get("event_type") or "")
        mkind = str(m.get("kind") or "")
        if etype == "todo.update" or mkind == "todo":
            if tcid:
                seen_todo_tcids.add(tcid)
            norm_kind = "todo"
        elif etype == "session.plan_changed" or mkind == "plan":
            norm_kind = "plan"
        elif etype == "session.mode_changed":
            norm_kind = "mode"
        elif etype == "session.task_complete":
            norm_kind = "task_complete"
        elif etype == "session.autopilot_objective_changed":
            norm_kind = "objective"
        else:
            norm_kind = mkind or "status"
        milestones.append({
            "ts": _ts(m.get("ts")),
            "kind": norm_kind,
            "event_type": etype,
            "name": _mask(m.get("name"), keep_text=True, limit=240) or etype,
            "status": str(m.get("status") or "") or None,
            "agent_id": str(m.get("agent_id") or "") or None,
            "turn_index": m.get("turn_index"),
            "tool_call_id": tcid or None,
            "preview": _mask(m.get("preview"), keep_text=keep_text, limit=300),
        })

    if todos_block:
        for tr in todos_block.get("transitions") or ():
            tcid = str(tr.get("tool_call_id") or "")
            if tcid and tcid in seen_todo_tcids:
                continue
            milestones.append({
                "ts": _ts(tr.get("ts")),
                "kind": "todo",
                "event_type": f"todo.{tr.get('op') or 'update'}",
                "name": str(tr.get("summary") or "Todo update"),
                "status": tr.get("status"),
                "agent_id": tr.get("agent_id"),
                "turn_index": tr.get("turn_index"),
                "tool_call_id": tcid or None,
                "counts": tr.get("counts"),
                "todo_ids": tr.get("todo_ids"),
                "preview": None,
            })

    milestones.sort(key=lambda r: (r.get("ts") or 0.0, r.get("kind") or ""))

    first = summary_row or (digests[0] if digests else (todo_calls[0] if todo_calls else rows[0]))
    ext_todos = _parse_json(summary_row.get("structured"))
    doc = {
        "node_id": str(first.get("node_id") or ""),
        "session_id": str(first.get("session_id") or ""),
        "tool": str(summary_row.get("tool") or first.get("tool") or ""),
        "title": _mask(summary_row.get("title"), keep_text=True, limit=240) or "",
        "repository": str(summary_row.get("repository") or ""),
        "project_path": str(summary_row.get("project_path") or ""),
        "started_at": _ts(summary_row.get("started_at")),
        "ended_at": _ts(summary_row.get("ended_at")),
        "last_activity_at": _ts(summary_row.get("last_activity_at")),
        "end_reason": str(summary_row.get("end_reason") or "") or None,
        "last_mode": str(summary_row.get("last_mode") or "") or None,
        "task_complete": bool(summary_row.get("task_complete")) or bool(task_completions),
        "todos_total": (
            todos_block["total"]
            if todos_block is not None
            else (summary_row.get("todos_total") if summary_row.get("todos_total") is not None else 0)
        ),
        "todos_completed": (
            todos_block["completed"]
            if todos_block is not None
            else (summary_row.get("todos_completed") if summary_row.get("todos_completed") is not None else 0)
        ),
        "todos_ext": ext_todos if isinstance(ext_todos, Mapping) else None,
        "todos": todos_block,
        "plan": plan_doc,
        "task_completions": task_completions,
        "checkpoints": checkpoints,
        "objectives": objectives,
        "inbox_count": inbox_count,
        "milestones": milestones,
    }
    return [doc]
