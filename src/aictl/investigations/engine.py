"""Run the analyzers of an investigation against a session's stored rows and store what they found.

One analyzer makes one section. A section stores the watermark of the rows its analyzer read: per input table the
number of stored versions and the newest version (``investigate.inputs``). A re-run reuses a section whose watermark
and analyzer version are unchanged and computes the others again, so an ended, unchanged session costs one read.
Deterministic: store queries only, nothing on the node is run or changed.
"""

from __future__ import annotations

import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from ..stores.kusto.schema import _aictl_version
from . import storage

__version__ = _aictl_version()
Rows = list[dict[str, Any]]
# The rows of a list a section keeps in its figures; the whole list is in investigation_items.
TOP = 20


@dataclass(frozen=True)
class Analyzer:
    name: str
    version: int
    tables: tuple[str, ...]
    compute: Callable[[Any, str, bool], tuple[dict[str, Any], Rows]]


def _typed(rows: Rows, row_type: str) -> Rows:
    return [row.get("d") or {} for row in rows if row.get("row_type") == row_type]


def _pick(turns: Rows, field: str) -> dict[str, Any] | None:
    """The turn with the largest *field*, with that value; None when no turn has one."""
    best = max(turns, key=lambda t: (t.get(field) or 0, -(t.get("turn") or 0)), default=None)
    if best is None or not best.get(field):
        return None
    return {"turn": best.get("turn"), "value": best.get(field), "ts": best.get("ts")}


def _summary(history: Any, sid: str, keep_text: bool) -> tuple[dict[str, Any], Rows]:
    rows = _typed(history.read("investigate.summary", sid=sid, keep_text=keep_text), "session")
    return (rows[0] if rows else {}), []


def _turns(history: Any, sid: str, keep_text: bool) -> tuple[dict[str, Any], Rows]:
    turns = _typed(history.read("investigate.turns", sid=sid, keep_text=keep_text), "turn")
    for turn in turns:
        first, last = turn.get("first_ts"), turn.get("last_ts")
        turn["duration_s"] = (last - first) if first is not None and last is not None else None
    asked = [t for t in turns if (t.get("turn") or 0) > 0]
    focus = {"costliest": _pick(asked, "cost_usd"), "most_commits": _pick(asked, "commits"),
             "most_failures": _pick(asked, "failures"), "longest": _pick(asked, "duration_s"),
             "most_requests": _pick(asked, "requests"), "most_tool_calls": _pick(asked, "calls"),
             "largest_context": _pick(asked, "ctx_peak"), "most_subagents": _pick(asked, "spawns"),
             "most_writes": _pick(asked, "writes")}
    data = {"turns": len(asked), "before_first_prompt": len(turns) - len(asked), "focus": focus,
            "totals": {field: sum(t.get(field) or 0 for t in turns)
                       for field in ("requests", "calls", "failures", "writes", "commits", "cost_usd", "spawns")}}
    items = [{"kind": "turn", "ts": t.get("ts") or t.get("first_ts"), "name": str(t.get("turn")), "detail": t}
             for t in turns]
    return data, items


def _commands(history: Any, sid: str, keep_text: bool) -> tuple[dict[str, Any], Rows]:
    rows = history.read("investigate.commands", sid=sid)
    keys, targets, members = _typed(rows, "key"), _typed(rows, "target"), _typed(rows, "member")
    by_key: dict[tuple[Any, ...], Rows] = {}
    for target in targets:
        by_key.setdefault((target.get("tool_name"), target.get("detail_kind"), target.get("detail")), []).append(target)
    items = []
    for key in keys:
        key["top_targets"] = by_key.get((key.get("tool_name"), key.get("detail_kind"), key.get("detail")), [])
        name = " › ".join(part for part in (key.get("tool_name"), key.get("detail")) if part)
        items.append({"kind": "command", "ts": key.get("first_ts"), "name": name, "detail": key})
    data = {"keys": len(keys), "calls": sum(k.get("calls") or 0 for k in keys),
            "failed": sum(k.get("failed") or 0 for k in keys),
            "top": [{f: k.get(f) for f in ("tool_name", "detail_kind", "detail", "program", "sub", "calls", "failed",
                                           "duration_ms", "p50_ms", "p90_ms", "exit_codes", "targets")}
                    for k in keys[:TOP]],
            "chain_members": members[:TOP], "chain_members_total": len(members)}
    return data, items


def _files(history: Any, sid: str, keep_text: bool) -> tuple[dict[str, Any], Rows]:
    rows = history.read("investigate.files", sid=sid)
    files, hours = _typed(rows, "file"), _typed(rows, "hour")
    data = {"files": len(files), "read": sum(1 for f in files if f.get("reads")),
            "written": sum(1 for f in files if f.get("writes")),
            "reads": sum(f.get("reads") or 0 for f in files), "writes": sum(f.get("writes") or 0 for f in files),
            "repeat_reads": sum(f.get("repeat_reads") or 0 for f in files),
            "lines_added": sum(f.get("lines_added") or 0 for f in files),
            "lines_removed": sum(f.get("lines_removed") or 0 for f in files),
            "most_written": [{f: row.get(f) for f in ("path", "writes", "write_agents", "lines_added", "lines_removed", "reads")}
                             for row in files[:TOP] if row.get("writes")],
            "most_read": [{f: row.get(f) for f in ("path", "reads", "read_agents", "repeat_reads", "read_bytes")}
                          for row in sorted(files, key=lambda f: -(f.get("reads") or 0))[:TOP] if row.get("reads")],
            "hours": hours}
    items = [{"kind": "file", "ts": f.get("first_write_ts") or f.get("first_read_ts"), "name": f.get("path", ""), "detail": f}
             for f in files]
    return data, items


def _subagents(history: Any, sid: str, keep_text: bool) -> tuple[dict[str, Any], Rows]:
    agents = _typed(history.read("investigate.subagents", sid=sid, keep_text=keep_text), "agent")
    data = {"subagents": len(agents), "completed": sum(1 for a in agents if a.get("completed")),
            "cost_usd": sum(a.get("cost_usd") or 0 for a in agents),
            "requests": sum(a.get("requests") or 0 for a in agents), "calls": sum(a.get("calls") or 0 for a in agents),
            "failed": sum(a.get("failed") or 0 for a in agents), "writes": sum(a.get("writes") or 0 for a in agents),
            "costliest": [{f: a.get(f) for f in ("agent_id", "label", "agent_type", "cost_usd", "requests", "calls",
                                                 "writes", "files_written", "failed")} for a in agents[:TOP]]}
    items = [{"kind": "subagent", "ts": a.get("started_ts") or a.get("first_ts"), "name": a.get("label") or a.get("agent_id", ""),
              "agent_id": a.get("agent_id", ""), "detail": a} for a in agents]
    return data, items


def _commits(history: Any, sid: str, keep_text: bool) -> tuple[dict[str, Any], Rows]:
    commits = history.read("sessions.commits", sid=sid)
    items = [{"kind": "commit", "ts": c.get("ts"), "name": c.get("sha", ""),
              "detail": {"sha": c.get("sha"), "subject": c.get("subject") if keep_text else ""}} for c in commits]
    times = [c["ts"] for c in commits if c.get("ts") is not None]
    return {"commits": len(commits), "first_ts": min(times, default=None), "last_ts": max(times, default=None)}, items


_MEMORY_FIELDS = ("path", "mechanism", "operation", "tool_name", "agent_id", "actor", "turn_index", "prompt_id",
                  "lines_added", "lines_removed", "before_bytes", "after_bytes")


def _memory(history: Any, sid: str, keep_text: bool) -> tuple[dict[str, Any], Rows]:
    changes = history.read("memory.changes", sid=sid)
    items = [{"kind": "memory", "ts": c.get("ts"), "name": c.get("path", ""), "agent_id": c.get("agent_id") or "",
              "detail": {f: c.get(f) for f in _MEMORY_FIELDS}} for c in changes]
    data = {"updates": len(changes), "files": len({c.get("path") for c in changes}),
            "lines_added": sum(c.get("lines_added") or 0 for c in changes),
            "lines_removed": sum(c.get("lines_removed") or 0 for c in changes)}
    return data, items


ANALYZERS: tuple[Analyzer, ...] = (
    Analyzer("summary", 1, ("sessions", "requests", "tool_invocations", "session_prompts", "agents", "file_write_events",
                            "session_commits"), _summary),
    Analyzer("turns", 1, ("session_prompts", "requests", "tool_invocations", "file_write_events", "session_commits",
                          "context_events", "agents", "session_turns"), _turns),
    Analyzer("commands", 1, ("tool_invocations",), _commands),
    Analyzer("files", 1, ("tool_invocations", "file_write_events", "context_events"), _files),
    Analyzer("subagents", 1, ("agents", "requests", "tool_invocations", "file_write_events", "session_prompts"), _subagents),
    Analyzer("commits", 1, ("session_commits",), _commits),
    Analyzer("memory", 1, ("file_write_events",), _memory),
)


def watermark(analyzer: Analyzer, inputs: dict[str, dict[str, Any]], keep_text: bool) -> dict[str, Any]:
    """What *analyzer* read: per input table its stored versions and newest version, and whether text is kept."""
    return {"keep_text": keep_text,
            "tables": {table: [int(inputs.get(table, {}).get("versions") or 0), str(inputs.get(table, {}).get("max_v") or "")]
                       for table in analyzer.tables}}


def run(history: Any, writer: Any, session_id: str, *, keep_text: bool, now: Callable[[], float] = time.time,
        on_progress: Callable[[dict[str, Any]], None] | None = None) -> dict[str, Any]:
    """Investigate one session: compute the sections whose rows changed, reuse the others, store and return all."""
    rows = history.read("investigate.inputs", sid=session_id)
    inputs = {row.get("table_name") or "": row for row in rows}
    session = inputs.get("", {})
    if not any(int(row.get("versions") or 0) for name, row in inputs.items() if name):
        raise LookupError(f"No stored rows of session {session_id}")
    previous = storage.read_latest(history, session_id)
    stored = {s["section"]: s for s in storage.read_sections(history, previous["investigation_id"])} if previous else {}
    started = now()
    header: dict[str, Any] = {
        "investigation_id": previous["investigation_id"] if previous else uuid.uuid4().hex,
        "session_id": session_id, "tool": session.get("tool") or "",
        "project_path": session.get("session_project") or session.get("project_path") or "",
        "mode": "deterministic", "model": "", "status": "running", "run": int((previous or {}).get("run") or 0) + 1,
        "started_at": started, "updated_at": started, "finished_at": None,
        "covered_through": session.get("newest_ts"), "session_ended": session.get("ended_ts") is not None,
        "sections_total": len(ANALYZERS), "sections_computed": 0, "sections_extended": 0, "sections_reused": 0,
        "sections_failed": 0, "text_kept": keep_text, "aictl_version": __version__, "error": "", "detail": {},
    }
    storage.write_header(writer, header)
    sections: list[dict[str, Any]] = []
    for analyzer in ANALYZERS:
        mark = watermark(analyzer, inputs, keep_text)
        old = stored.get(analyzer.name)
        if (old and old.get("status") == "ok" and int(old.get("analyzer_version") or 0) == analyzer.version
                and old.get("watermark") == mark):
            sections.append({**old, "outcome": "reused"})
            header["sections_reused"] += 1
            continue
        began = time.monotonic()
        section: dict[str, Any] = {
            "section": analyzer.name, "kind": "store", "analyzer_version": analyzer.version, "aictl_version": __version__,
            "run": header["run"], "covered_through": session.get("newest_ts"), "watermark": mark,
        }
        items: Rows = []
        try:
            data, items = analyzer.compute(history, session_id, keep_text)
            section.update(status="ok", outcome="computed", data=data, items=len(items), error="")
            header["sections_computed"] += 1
        except Exception as exc:  # noqa: BLE001 - one failed analyzer must not lose the other sections
            section.update(status="failed", outcome="failed", data={}, items=0, error=f"{type(exc).__name__}: {exc}"[:500])
            items = []
            header["sections_failed"] += 1
        section.update(computed_at=now(), duration_ms=(time.monotonic() - began) * 1000)
        storage.write_section(writer, header, section, items)
        sections.append(section)
        if on_progress is not None:
            on_progress({**header, "sections": sections})
    by_name = {s["section"]: s for s in sections}
    summary, turns = by_name.get("summary", {}).get("data") or {}, by_name.get("turns", {}).get("data") or {}
    # The requests and tool calls the investigation covers are the session's current rows, as the turns counted them;
    # the inputs' versions count every stored version of a row (a file read again stores it again), so they are the
    # watermark, never a count. Without the turns section the counts are not known.
    totals = turns.get("totals") or {}
    finished = now()
    header.update(status="done" if not header["sections_failed"] else "failed", updated_at=finished, finished_at=finished,
                  covered_requests=totals.get("requests"), covered_tool_calls=totals.get("calls"),
                  covered_turns=int(turns.get("turns") or session.get("main_prompts") or 0),
                  detail={"duration_s": finished - started, "session": {k: summary.get(k) for k in ("tool", "model")}})
    storage.write_header(writer, header)
    return {**header, "sections": sections}
