"""Run the analyzers of an investigation against a session's stored rows and store what they found.

One analyzer makes one section. A section stores the watermark of the rows its analyzer read: per input table the
number of stored versions and the newest version (``investigate.inputs``). A re-run reuses a section whose watermark
and analyzer version are unchanged and computes the others again, so an ended, unchanged session costs one read.
Deterministic: store queries only, nothing on the node is run or changed.
"""

from __future__ import annotations

import bisect
import math
import statistics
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
# A turn's failed call keys, a step flow's entries and a file's edits that an item's detail keeps.
FAILURE_KEYS = 6
STEPS_MAX = 10
EDITS_MAX = 100
# The equal parts of a turn its activity is counted in (the turn card's activity chart).
ACTIVITY_BUCKETS = 48
# A commit up to this long after a subagent's last request or call can hold what it wrote (subagent in_commit).
COMMIT_WINDOW_S = 3600.0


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


def _call_key(row: dict[str, Any]) -> str:
    """The shared call key: tool › program › subcommand (the commands analyzer's item name)."""
    return " › ".join(part for part in (row.get("tool_name"), row.get("detail")) if part)


class _Calls:
    """investigate.steps read once: the session's prompts, calls, writes and per-agent models, placed in turns.

    A turn starts at a prompt to the main agent, as investigate.turns counts them: prompts in time and key order, an
    event at a prompt's time is in that prompt's turn, turn 0 is before the first prompt."""

    def __init__(self, history: Any, sid: str) -> None:
        rows = history.read("investigate.steps", sid=sid)
        prompts = sorted(_typed(rows, "prompt"), key=lambda p: (p.get("ts") or 0, p.get("key") or ""))
        self.prompt_ts = [p.get("ts") or 0 for p in prompts]
        self.prompt_ids = [p.get("prompt_id") for p in prompts]
        self.calls = sorted(_typed(rows, "call"), key=lambda c: c.get("ts") or 0)
        self.writes = sorted(_typed(rows, "write"), key=lambda w: w.get("ts") or 0)
        self.models = _typed(rows, "model")

    def turn_of(self, ts: float | None) -> int | None:
        return None if ts is None else bisect.bisect_right(self.prompt_ts, ts)

    def by_turn(self, rows: Rows) -> dict[int, Rows]:
        out: dict[int, Rows] = {}
        for row in rows:
            out.setdefault(self.turn_of(row.get("ts")) or 0, []).append(row)
        return out


_STEP_KINDS = {"tests": "test", "edits": "edit", "reads": "read", "searches": "read", "shell": "shell",
               "spawns": "subagents", "web": "web", "skills": "skill", "mcp": "mcp"}


def _step_of(call: dict[str, Any]) -> tuple[str, str]:
    tool, detail = call.get("tool_name") or "", call.get("detail") or ""
    if tool.lower() == "workflow":
        return "workflow", detail or tool
    kind = _STEP_KINDS.get(call.get("category") or "", "other")
    if kind == "shell" and detail == "git › commit":
        return "commit", detail
    return kind, "" if kind == "subagents" else (detail or tool)


def _merged(steps: Rows, same: Callable[[dict[str, Any], dict[str, Any]], bool]) -> Rows:
    """Consecutive steps that are *same* as one step, labelled by the label of most of its calls."""
    out: Rows = []
    for step in steps:
        if out and same(out[-1], step):
            out[-1]["count"] += step["count"]
            out[-1]["_labels"][step["label"]] = out[-1]["_labels"].get(step["label"], 0) + step["count"]
        else:
            out.append({**step, "_labels": {step["label"]: step["count"]}})
    for step in out:
        labels = step.pop("_labels")
        step["label"] = max(labels, key=lambda label: (labels[label], label == step["label"]))
    return out


def _steps(calls: Rows) -> Rows:
    """The step flow of *calls* in time order: consecutive calls of one kind and label merged into one step. Past
    STEPS_MAX steps, consecutive steps of one kind are merged too (labelled by the label of most of their calls);
    past it still, the first STEPS_MAX - 1 steps and one 'other' step that holds the rest."""
    steps = _merged([{"kind": kind, "label": label, "count": 1} for kind, label in map(_step_of, calls)],
                    lambda a, b: (a["kind"], a["label"]) == (b["kind"], b["label"]))
    if len(steps) > STEPS_MAX:
        steps = _merged(steps, lambda a, b: a["kind"] == b["kind"])
    for step in steps:
        if step["kind"] == "subagents":
            step["label"] = f"{step['count']} subagents"
    if len(steps) > STEPS_MAX:
        rest = steps[STEPS_MAX - 1:]
        steps = [*steps[:STEPS_MAX - 1],
                 {"kind": "other", "label": f"{len(rest)} more steps", "count": sum(s["count"] for s in rest)}]
    return steps


def _call_end(call: dict[str, Any]) -> float | None:
    """When *call* ended: its start plus the run time the tool recorded (Copilot's durationMs, stored as
    duration_ms); its start when none is recorded. A call's ts is when it started, so the last call's start is not
    the end of the work."""
    ts, ms = call.get("ts"), call.get("duration_ms")
    if ts is None:
        return None
    return ts + ms / 1000 if isinstance(ms, (int, float)) and ms > 0 else ts


def _ended(last: float | None, calls: Rows) -> float | None:
    """*last* moved to the end of the last of *calls* to end, as recorded."""
    ends = [end for end in map(_call_end, calls) if end is not None]
    if last is not None:
        ends.append(last)
    return max(ends, default=None)


def _failed(call: dict[str, Any]) -> bool:
    return bool(call.get("failed")) or call.get("confirm") in ("blocked", "denied")


def _failures_by_key(calls: Rows) -> Rows:
    """A turn's failed calls by call key, most failed first. A call refused by a rule or a person (confirm 'blocked'
    or 'denied') is a failure with that as its exit code. Recovery is the next call of the same key in the turn, by
    any agent, that did not fail, after the key's last failure; calls_until_success counts the calls of any key and
    agent between the two."""
    keys: dict[str, dict[str, Any]] = {}
    last: dict[str, int] = {}
    for index, call in enumerate(calls):
        if not _failed(call):
            continue
        name = _call_key(call)
        entry = keys.setdefault(name, {"key": name, "tool_name": call.get("tool_name"), "detail_kind": call.get("detail_kind"),
                                       "detail": call.get("detail"), "failed": 0, "exit_codes": {}})
        entry["failed"] += 1
        last[name] = index
        code = call.get("confirm") if call.get("confirm") in ("blocked", "denied") else call.get("exit_code")
        if code is not None:
            entry["exit_codes"][str(code)] = entry["exit_codes"].get(str(code), 0) + 1
    for name, entry in keys.items():
        failed_at = last[name]
        success = next((i for i in range(failed_at + 1, len(calls))
                        if _call_key(calls[i]) == name and not _failed(calls[i])), None)
        entry["recovered"] = success is not None
        entry["next_success_s"] = (None if success is None
                                   else (calls[success].get("ts") or 0) - (calls[failed_at].get("ts") or 0))
        entry["calls_until_success"] = None if success is None else success - failed_at - 1
    return sorted(keys.values(), key=lambda e: (-e["failed"], e["key"]))[:FAILURE_KEYS]


def _activity(first: float | None, last: float | None, calls: Rows, writes: Rows) -> dict[str, Any] | None:
    """A turn's activity over its time in ACTIVITY_BUCKETS equal parts: per part, the calls of every agent (main of the
    main agent), the failed calls, the file writes and the commits (git › commit calls that did not fail)."""
    if first is None or last is None:
        return None
    step = max(1.0, (last - first) / ACTIVITY_BUCKETS)
    out: dict[str, Any] = {"start": first, "step_s": step,
                           **{name: [0] * ACTIVITY_BUCKETS for name in ("calls", "main", "failed", "writes", "commits")}}

    def at(ts: float | None) -> int | None:
        return None if ts is None else min(ACTIVITY_BUCKETS - 1, max(0, int((ts - first) // step)))

    for call in calls:
        index = at(call.get("ts"))
        if index is None:
            continue
        out["calls"][index] += 1
        out["main"][index] += 0 if call.get("agent_id") else 1
        if _failed(call):
            out["failed"][index] += 1
        elif call.get("detail") == "git › commit":
            out["commits"][index] += 1
    for write in writes:
        index = at(write.get("ts"))
        if index is not None:
            out["writes"][index] += 1
    return out


def _spread(values: list[float]) -> tuple[float | None, float | None, float | None]:
    """Median, 90th percentile by nearest rank (as the commands view's p90_ms) and largest of *values*."""
    if not values:
        return None, None, None
    ordered = sorted(values)
    return statistics.median(ordered), ordered[max(1, math.ceil(0.9 * len(ordered))) - 1], ordered[-1]


def _max_concurrent(spans: list[tuple[float, float]]) -> int:
    """The most spans open at once; a span that ends when another starts does not overlap it."""
    events = sorted([(start, 1) for start, _ in spans] + [(end, -1) for _, end in spans])
    running = peak = 0
    for _ts, step in events:
        running += step
        peak = max(peak, running)
    return peak


def _summary(history: Any, sid: str, keep_text: bool) -> tuple[dict[str, Any], Rows]:
    rows = _typed(history.read("investigate.summary", sid=sid, keep_text=keep_text), "session")
    return (rows[0] if rows else {}), []


def _turns(history: Any, sid: str, keep_text: bool) -> tuple[dict[str, Any], Rows]:
    turns = _typed(history.read("investigate.turns", sid=sid, keep_text=keep_text), "turn")
    placed = _Calls(history, sid)
    calls_by_turn = placed.by_turn(placed.calls)
    writes_by_turn = placed.by_turn(placed.writes)
    for turn in turns:
        number = turn.get("turn") or 0
        turn["prompt_id"] = placed.prompt_ids[number - 1] if 0 < number <= len(placed.prompt_ids) else None
        turn.setdefault("compactions", 0)
        calls = calls_by_turn.get(number, [])
        # The turn runs until its last call ended, as the tool recorded the call's run time, not until it started.
        first = turn.get("first_ts")
        turn["last_ts"] = last = _ended(turn.get("last_ts"), calls)
        turn["duration_s"] = (last - first) if first is not None and last is not None else None
        turn["failures_by_key"] = _failures_by_key(calls)
        turn["steps"] = _steps([c for c in calls if not c.get("agent_id")])
        turn["activity"] = _activity(turn.get("first_ts"), turn.get("last_ts"), calls, writes_by_turn.get(number, []))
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
        items.append({"kind": "command", "ts": key.get("first_ts"), "name": _call_key(key), "detail": key})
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
    placed = _Calls(history, sid)
    edits: dict[str, Rows] = {}
    for write in placed.writes:
        edits.setdefault(write.get("path") or "", []).append(
            {"ts": write.get("ts"), "tool_name": write.get("tool_name"), "lines_added": write.get("lines_added"),
             "lines_removed": write.get("lines_removed"), "agent_id": write.get("agent_id") or "",
             "turn": placed.turn_of(write.get("ts"))})
    for f in files:
        f.setdefault("reads_after_compaction", 0)
        f["edits"] = edits.get(f.get("path") or "", [])[-EDITS_MAX:]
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
    placed = _Calls(history, sid)
    commits = sorted((c for c in history.read("sessions.commits", sid=sid) if c.get("ts") is not None), key=lambda c: c["ts"])
    calls_by_agent: dict[str, Rows] = {}
    for call in placed.calls:
        calls_by_agent.setdefault(call.get("agent_id") or "", []).append(call)
    top_model: dict[str, tuple[int, str]] = {}
    for row in placed.models:
        agent, model, count = row.get("agent_id") or "", row.get("model") or "", int(row.get("requests") or 0)
        if agent and model and (count, model) > top_model.get(agent, (0, "")):
            top_model[agent] = (count, model)
    for a in agents:
        agent_id = a.get("agent_id") or ""
        own = calls_by_agent.get(agent_id, [])
        a["parent_turn"] = placed.turn_of(next((a.get(f) for f in ("spawn_ts", "started_ts", "first_ts")
                                                if a.get(f) is not None), None))
        # model: the model of most of its requests; the agent's recorded model when no request names one.
        if agent_id in top_model:
            a["model"] = top_model[agent_id][1]
        first, last = a.get("first_ts"), _ended(a.get("last_ts"), own)
        # Its run as the tool recorded it: its start and recorded run time (Copilot's durationMs) when there is one,
        # else start to end; its requests' and calls' span (to its last call's recorded end) only when the tool
        # recorded no end: a subagent prompted again after it finished would otherwise count the idle gap as running.
        begun, ended, recorded = a.get("started_ts"), a.get("ended_ts"), a.get("recorded_ms")
        if begun is not None and isinstance(recorded, (int, float)) and recorded > 0:
            a["run"] = (begun, begun + recorded / 1000)
        elif begun is not None and ended is not None and ended >= begun:
            a["run"] = (begun, ended)
        else:
            a["run"] = (first, last)
        a["duration_s"] = (a["run"][1] - a["run"][0]) if None not in a["run"] else None
        a["tokens"] = sum(a.get(f) or 0 for f in ("input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens"))
        # A result came back in the call that started it only when that call ran to the subagent's end; a background
        # launch (Copilot's task in background mode) answers at once with an acknowledgement, not a result.
        spawn_end = (a["spawn_ts"] + (a.get("spawn_ms") or 0) / 1000) if a.get("spawn_ts") is not None else None
        agent_end = ended if ended is not None else last
        returned = bool(a.get("returned_bytes")) and spawn_end is not None and agent_end is not None and spawn_end >= agent_end - 1
        a["structured_result"] = bool(a.get("structured_bytes") or returned
                                      or any(c.get("tool_name") == "StructuredOutput" for c in own))
        # in_commit: the first session commit at or after the subagent's last write and before an hour past its last
        # request or call. A commit's files are not stored, so whether it holds what this subagent wrote is not
        # checked: it is the commit that could hold its writes. None when it wrote nothing or no commit fits.
        wrote = a.get("last_write_ts")
        a["in_commit"] = None if wrote is None or last is None else next(
            (c.get("sha") for c in commits if wrote <= c["ts"] < last + COMMIT_WINDOW_S), None)
        a["steps"] = _steps(own)
    costs = [float(a.get("cost_usd") or 0) for a in agents]
    durations = [float(a["duration_s"]) for a in agents if a.get("duration_s") is not None]
    session_cost = sum(float(row.get("cost_usd") or 0) for row in placed.models)
    spread: dict[str, Any] = {}
    for names, values in ((("cost_median", "cost_p90", "cost_max"), costs),
                          (("requests_median", "requests_p90", "requests_max"), [float(a.get("requests") or 0) for a in agents]),
                          (("duration_median_s", "duration_p90_s", "duration_max_s"), durations)):
        spread.update(zip(names, _spread(values)))
    data = {**spread, "structured_results": sum(1 for a in agents if a["structured_result"]),
            "max_concurrent": _max_concurrent([a["run"] for a in agents if None not in a["run"]]),
            "cost_share": (sum(costs) / session_cost) if session_cost else None,
            "subagents": len(agents), "completed": sum(1 for a in agents if a.get("completed")),
            "cost_usd": sum(a.get("cost_usd") or 0 for a in agents),
            "requests": sum(a.get("requests") or 0 for a in agents), "calls": sum(a.get("calls") or 0 for a in agents),
            "failed": sum(a.get("failed") or 0 for a in agents), "writes": sum(a.get("writes") or 0 for a in agents),
            "costliest": [{f: a.get(f) for f in ("agent_id", "label", "agent_type", "cost_usd", "requests", "calls",
                                                 "writes", "files_written", "failed")} for a in agents[:TOP]]}
    for a in agents:
        a["run_start_ts"], a["run_end_ts"] = a.pop("run")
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
    Analyzer("turns", 5, ("session_prompts", "requests", "tool_invocations", "file_write_events", "session_commits",
                          "context_events", "agents", "session_turns"), _turns),
    Analyzer("commands", 2, ("tool_invocations",), _commands),
    Analyzer("files", 2, ("tool_invocations", "file_write_events", "context_events", "session_prompts", "requests"), _files),
    Analyzer("subagents", 4, ("agents", "requests", "tool_invocations", "file_write_events", "session_prompts",
                              "session_commits", "context_events"), _subagents),
    Analyzer("commits", 2, ("session_commits",), _commits),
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
