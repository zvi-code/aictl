"""The Insights screen: what the stored agent history shows, one finding per card.

Each card reads one Kusto view for the board's period and returns its figures, the sessions to open
first, when the view ran and the KQL it ran. Cards are separate routes, so one slow or failed card
does not hold up another. A figure the source does not report is None, never 0.
"""

from __future__ import annotations

import json
import time
from collections.abc import Callable
from typing import Any

from ..data.model_pricing import canonical_model_id
from ..ingesters._common import project_key
from ..stores.kusto.session_scope import MODELS_PARAMETER, SESSIONS_PARAMETER, TOOLS_PARAMETER
from ..stores.kusto.session_scope import PARAMETERS as SCOPE_PARAMETERS
from ..tool_scope import stored_ids_for
from . import insights_flows, insights_work
from .board_filters import Filters
from .panel_kql import query_block
from .project_filter import resolve, scoped
from .projection_utils import _label
from .projections.history import HistoryScope, node_scope
from .reused_answers import ReusedAnswers

ROW_LIMIT = 1000
CARDS = {
    "pause": "insights.pause_tax",
    "carry": "insights.context_carry",
    "subagents": "insights.subagents",
    "failures": "insights.after_failure",
    "rereads": "insights.rereads",
    "time": "insights.time_split",
    "context": "insights.context_weight",
    "orientation": "insights.orientation",
    "fixed": "insights.fixed_context",
    "problems": "insights.problem_sessions",
    "autonomy": "insights.work_per_instruction",
    "verified": "insights.verified_commits",
    "models": "insights.model_report",
    **insights_work.CARDS,
    "flows": "insights.flows",
    "skills": "insights.skills",
    "mcp": "insights.mcp",
    "kql": "insights.kql",
}
ROUTES = {f"/api/board/insights/{card}": card for card in CARDS}
BUCKETS = ("under_1m", "1_5m", "5_60m", "over_60m")
LONG_PAUSE = ("5_60m", "over_60m")
# The causes of a long pause, in the order insights.pause_tax tests them (the first that holds is the cause).
PAUSE_CAUSES = ("tool_running", "other_agent_working", "person_asked", "new_prompt", "tool_short_or_untimed", "nothing_recorded")
# The causes where the agent itself was busy, and those where it waited for the person.
AGENT_BUSY = ("tool_running", "other_agent_working")
PERSON_WAIT = ("person_asked", "new_prompt")
OUTCOMES = ("identical_failed", "identical_succeeded", "changed_failed", "changed_succeeded", "other_tool")
SHOWN_TOOL_NAMES = 10
CONTEXT_BUCKETS = ("under_50k", "50_100k", "100_200k", "200_500k", "over_500k")
HEAVY_CONTEXT = ("200_500k", "over_500k")
# The kinds of a session's fixed context (ingesters/context_items.py), in the order the card stacks them.
FIXED_KINDS = ("instruction_file", "memory_file", "system_prompt_other", "skills", "mcp_instructions", "custom_agents",
               "tools_listed")
# The problem signals of insights.problem_sessions, in the order the card lists them.
SIGNALS = ("compaction", "failure_streak", "failed_delegation", "api_error", "open_todos", "hook_failure")
# The runs of failed calls, as insights.after_failure and insights.problem_sessions both define them (each view
# carries this text as it is; test_insights checks it).
# The counts of insights.verified_commits, one row per tool; the view leaves a count null where the tool does not
# record it (no command text: commits; no recorded result: failed; no exit code of 0: passed).
VERIFIED_COUNTS = ("commits", "passed", "unreported", "failed", "changed_after", "never_tested", "no_change", "unknown_change",
                   "not_recorded", "by_subagent", "own_unseen", "commit_sessions", "top_session_commits", "edit_sessions",
                   "untested_sessions", "commands", "commands_with_text", "test_runs", "test_results", "remote_commits",
                   "edits_no_file", "sessions_no_text", "sessions_edits_unrecorded")
# The tools whose rows record an exit code of 0, so a pass can be reported (PassTools in insights.verified_commits).
VERIFIED_PASS_TOOLS = ("copilot-cli", "copilot-desktop")
# The runs of failed calls, as insights.after_failure and insights.problem_sessions both define them (each view
# carries this text as it is; test_insights checks it).
FAILURE_RUNS_KQL = """let failure_runs = (calls:(node_id:string, session_id:string, agent_id:string, ts:real, fact_key:string, failed:bool)) {
    // A run: consecutive calls of one session and agent, in time order, that all failed. Each call gets its run's id.
    calls
    | sort by node_id asc, session_id asc, agent_id asc, ts asc, fact_key asc
    | extend restart=row_number() == 1 or prev(node_id) != node_id or prev(session_id) != session_id
        or prev(agent_id) != agent_id or not(failed) or not(prev(failed))
    | extend run=row_cumsum(tolong(restart))
};
let failure_streaks = (ordered:(run:long, failed:bool, tool:string, node_id:string, session_id:string)) {
    // A failure streak: a run of 3 or more failed calls.
    ordered
    | where failed
    | summarize calls=count(), tool=take_any(tool), node_id=take_any(node_id), session_id=take_any(session_id) by run
    | where calls >= 3
};
"""


# ── Repositories: one order and one colour each for the whole screen, and the split of a card's bars ──
# insights.repo_rank ranks the repositories of the period by the list-price cost of their requests. Every card answer
# carries the first REPO_COLOURS of them as repo_order (the screen gives each one a colour of its own: REPO_COLOURS in
# ui/src/panels/insights/repoSplit.ts must not be smaller, a UI test compares them) and the rest summed as repo_others. A card's view splits its bars by the same ranking (the <repository rank> block it carries) in
# rows of row_type 'repo_split' with the columns tool, split_key (the bar within the card: a tool name, a program,
# ...; '' when the bar is the tool itself), repo (a ranked root; '' is every other repository, summed) and the bar's
# measures under the names the bar's own row uses. Its shape calls attach_repos() on each bar. To split one more card:
# add those rows to its view, add the card to REPO_SPLIT_CARDS, take repo_order in its shape and call attach_repos.
REPO_COLOURS = 8
# The cards whose shape takes repo_order as a second argument: shape(rows, repo_order).
REPO_SPLIT_CARDS = frozenset({"carry", "time", "pause", "subagents", "failures", "problems", "flows", "autonomy", "verified",
                              "durations", "changes", "skills", "mcp", "kql", "models"})


def repo_order(history: HistoryScope, params: dict) -> dict:
    """The repositories of the period in rank order (root, name, cost, requests, sessions) and every other one summed.

    Read through the reader's cache, so the cards of one screen make one query. A failed read gives no order: every
    segment is then "other repositories", and the bars stay whole."""
    try:
        scope = {name: params[name] for name in SCOPE_PARAMETERS if name in params}
        rows = history.read("insights.repo_rank", limit=ROW_LIMIT, since=params["since"], until=params["until"], **scope)
    except Exception:  # noqa: BLE001 - the cards still show their bars without a colour per repository
        return {"repo_order": [], "repo_others": None}
    ranked = sorted(_of(rows, "repo"), key=lambda row: _n(row.get("rank")))[:REPO_COLOURS]
    other = next(iter(_of(rows, "other")), None)
    return {
        "repo_order": [{"repo": row.get("repo"), "name": row.get("name") or _project_name(row.get("repo")),
                        "cost_usd": _n(row.get("cost_usd")), "requests": _int(row.get("requests")),
                        "sessions": _int(row.get("sessions"))} for row in ranked if row.get("repo")],
        "repo_others": {"repos": _int(other.get("repos")), "cost_usd": _n(other.get("cost_usd")),
                        "requests": _int(other.get("requests")), "sessions": _int(other.get("sessions"))} if other else None,
    }


# ── Session names: what a session is about, on every session row of a card answer ──
# A card's view gives a session by its id only. After the card is shaped, every row of the answer that carries a
# session_id (the sessions list, a top session, a finding's session, ...) gets the session's stored title, git_branch
# and, when the row has none, project_path: one read of insights.session_names for the ids the answer holds.
SESSION_NAME_FIELDS = ("title", "git_branch")


def _session_rows(value: Any) -> list[dict]:
    """Every dict inside *value* (dicts and lists, any depth) that carries a session_id."""
    found: list[dict] = []
    if isinstance(value, dict):
        if isinstance(value.get("session_id"), str) and value["session_id"]:
            found.append(value)
        for item in value.values():
            found.extend(_session_rows(item))
    elif isinstance(value, list):
        for item in value:
            found.extend(_session_rows(item))
    return found


def _session_key(history: HistoryScope, row: dict) -> str | None:
    """The stored key of a row's session (strlen(node_id):node_id session_id), as the views' session_keys hold it."""
    if history.qualified:
        try:
            node, raw = history.split(row["session_id"])
        except Exception:  # noqa: BLE001 - an id of another node, or not a pair: the row gets no name
            return None
    else:
        node, raw = row.get("node_id") if row.get("node_id") is not None else history.node, row["session_id"]
    node = node or ""
    return f"{len(node)}:{node}{raw}"


def session_names(history: HistoryScope, shape: dict) -> dict:
    """Put on every session row of *shape* whose session is stored its title and git_branch (None when not stored), and
    project_path when the row has none; a row whose session has no stored row stays as it is. One read for the whole
    answer; none when the answer holds no session. A failed read leaves the rows as they are: the card still answers."""
    rows = _session_rows(shape)
    keys = {key for row in rows if (key := _session_key(history, row))}
    if not keys:
        return shape
    try:
        found = history.read("insights.session_names", session_keys=sorted(keys), limit=len(keys))
    except Exception:  # noqa: BLE001 - the rows stay without names; the card's figures are unaffected
        return shape
    by_node = {(str(item.get("node_id") or ""), item.get("session_id")): item for item in found}
    # A row with no node_id is matched by its id alone, when only one node has that id.
    by_id: dict[Any, dict | None] = {}
    for item in found:
        by_id[item.get("session_id")] = None if item.get("session_id") in by_id else item
    for row in rows:
        node = row.get("node_id")
        item = by_node.get((str(node or ""), row["session_id"])) if node is not None else by_id.get(row["session_id"])
        if item is None:  # no stored session row: the row stays as the card gave it
            continue
        for field in SESSION_NAME_FIELDS:
            row[field] = item.get(field) or None
        if not row.get("project_path") and item.get("project_path"):
            row["project_path"] = item["project_path"]
    return shape


def repo_splits(rows: list[dict]) -> dict[tuple[str, str], list[dict]]:
    """A card's repo_split rows by bar: (tool, split_key) -> its rows, one per repository ('' for every other one)."""
    found: dict[tuple[str, str], list[dict]] = {}
    for row in _of(rows, "repo_split"):
        found.setdefault((str(row.get("tool") or ""), str(row.get("split_key") or "")), []).append(row)
    return found


def repo_totals(rows: list[dict], measures: tuple[str, ...]) -> dict[str, dict[str, float]]:
    """Per repository, the sum of each measure over split rows that cover the whole (the bars per tool, say)."""
    totals: dict[str, dict[str, float]] = {}
    for row in rows:
        mine = totals.setdefault(str(row.get("repo") or ""), dict.fromkeys(measures, 0.0))
        for measure in measures:
            mine[measure] += _n(row.get(measure))
    return totals


def attach_repos(bar: dict, rows: list[dict], measures: tuple[str, ...], order: list[dict],
                 totals: dict[str, dict[str, float]] | None = None) -> dict:
    """Put on *bar* its segments per repository: ``repos`` = [{repo, name, <measure>: value, share: {measure: share of
    this bar}, of_repo: {measure: share of the repository's own total, or None}}], in repo_order order with every other
    repository last (repo '', name None). The segments of a measure sum to the bar's own value of it; a measure the
    bar does not report (None) is None in every segment. A bar with no measure reported has no segments.

    Only an additive measure (a count, a sum) may be split; a median or a percentile is not (the bar stays whole)."""
    ranked = [str(item["repo"]) for item in order]
    names = {str(item["repo"]): item.get("name") for item in order}
    sums: dict[str, dict[str, float]] = {}
    for row in rows:
        repo = str(row.get("repo") or "")
        # A root the view ranked but the screen's order does not hold (the two were read at different times) is "other".
        key = repo if repo in names else ""
        mine = sums.setdefault(key, dict.fromkeys(measures, 0.0))
        for measure in measures:
            mine[measure] += _n(row.get(measure))
    reported = [measure for measure in measures if bar.get(measure) is not None]
    whole = {measure: sum(values[measure] for values in sums.values()) for measure in reported}
    segments = []
    for repo in [*ranked, ""]:
        values = sums.get(repo)
        if not reported or values is None or not any(values[measure] for measure in reported):
            continue
        own = (totals or {}).get(repo)
        segments.append({
            "repo": repo, "name": names.get(repo),
            **{measure: values[measure] if measure in reported else None for measure in measures},
            "share": {measure: _ratio(values[measure], whole[measure]) if measure in reported else None for measure in measures},
            "of_repo": {measure: _ratio(values[measure], own[measure]) if measure in reported and own else None
                        for measure in measures},
        })
    bar["repos"] = segments
    return bar


def _n(value: Any) -> float:
    return float(value) if isinstance(value, (int, float)) and not isinstance(value, bool) else 0.0


def _int(value: Any) -> int:
    return int(_n(value))


def _cost(value: Any) -> float | None:
    return float(value) if isinstance(value, (int, float)) and not isinstance(value, bool) else None


def _ratio(part: float, whole: float) -> float | None:
    return part / whole if whole else None


def _of(rows: list[dict], kind: str) -> list[dict]:
    return [row for row in rows if row.get("row_type") == kind]


def _sessions(rows: list[dict], fields: tuple[str, ...]) -> list[dict]:
    return [{"session_id": row.get("session_id"), "node_id": row.get("node_id"), "tool": row.get("tool"),
             **{field: row.get(field) for field in fields}} for row in _of(rows, "session") if row.get("session_id")]


PAUSE_MEASURES = ("requests", "priced", "cost_usd")


def pause_tax(rows: list[dict], order: list[dict] | None = None) -> dict:
    """Per tool and pause bucket: requests, cache-hit share of input and cost; the tax of pauses over 5 minutes.

    Split by repository: each bucket cell, each tool's long pauses (measured cost and estimate, ``long_pause``), each
    project row, each cause row per tool and each cause_tool row. The average per bucket is not additive: not split."""
    reported = {row.get("tool"): _n(row.get("cache_creation_tokens")) > 0 for row in _of(rows, "tool")}
    cells = {(row.get("tool"), row.get("bucket")): row for row in _of(rows, "bucket")}
    tools = []
    for tool in sorted(reported):
        buckets = []
        for bucket in BUCKETS:
            row = cells.get((tool, bucket), {})
            requests = _int(row.get("requests"))
            priced = _int(row.get("priced"))
            cost = _cost(row.get("cost_usd")) if priced else None
            sent = _n(row.get("input_tokens")) + _n(row.get("cache_read_tokens")) + _n(row.get("cache_creation_tokens"))
            buckets.append({
                "bucket": bucket, "requests": requests, "priced": priced,
                "cache_hit_share": _ratio(_n(row.get("cache_read_tokens")), sent) if reported[tool] else None,
                "avg_cost_usd": cost / priced if cost is not None else None, "cost_usd": cost,
            })
        tools.append({"tool": tool, "cache_reported": reported[tool], "buckets": buckets})
    long_requests, long_cost, baseline, counted = 0, 0.0, 0.0, []
    for tool in tools:
        if not tool["cache_reported"]:
            continue
        quick = tool["buckets"][0]["avg_cost_usd"]
        late = [cell for cell in tool["buckets"] if cell["bucket"] in LONG_PAUSE and cell["cost_usd"] is not None]
        if quick is None or not late:
            continue
        counted.append(tool["tool"])
        priced = sum(cell["priced"] for cell in late)
        long_requests += priced
        long_cost += sum(cell["cost_usd"] for cell in late)
        baseline += priced * quick
    quick_avg = {tool["tool"]: tool["buckets"][0]["avg_cost_usd"] for tool in tools if tool["tool"] in counted}
    projects = []
    for row in _of(rows, "project"):
        priced, quick = _int(row.get("priced")), quick_avg.get(row.get("tool"))
        cost = _cost(row.get("cost_usd")) if priced else None
        projects.append({"project": row.get("project_name") or None, "tool": row.get("tool"), "requests": _int(row.get("requests")),
                         "sessions": _int(row.get("reached")), "cost_usd": cost,
                         "extra_usd": cost - priced * quick if cost is not None and quick is not None else None,
                         "_key": (str(row.get("tool") or ""), f"project:{row.get('project_name') or ''}")})
    projects.sort(key=lambda row: -_n(row["extra_usd"]))
    causes, overall = _pause_causes(_of(rows, "cause"), counted)
    cause_tools = [{
        "_key": (str(row.get("tool") or ""), f"call:{row.get('tool_name') or ''}:{row.get('program') or ''}"),
        "tool": row.get("tool"), "tool_name": row.get("tool_name") or None, "program": row.get("program") or None,
        "program_kind": row.get("program_kind") or "", "requests": _int(row.get("requests")), "cost_usd": _cost(row.get("cost_usd")) if _int(row.get("priced")) else None,
        "p50_call_s": _cost(row.get("p50_call_s")), "max_call_s": _cost(row.get("max_call_s")),
    } for row in _of(rows, "cause_tool")]
    cause_tools.sort(key=lambda row: (-row["requests"], -_n(row["cost_usd"])))
    _pause_repos(rows, tools, projects, causes, cause_tools, quick_avg, order or [])
    return {
        "tools": tools, "projects": projects, "causes": causes, "cause_tools": cause_tools,
        "ttl_gaps": [{"tool": row["tool"], "bucket": row["bucket"], "ttl": row["program"],
                      "cache_ttl_seconds": int(row["program"][:-1]) if row["program"] != "unknown" else None,
                      "state": row["cause"], "requests": _int(row.get("requests"))} for row in _of(rows, "ttl")],
        "summary": {
            "causes": overall, "cause": _cause_lead(overall),
            "sessions": _int(next(iter(_of(rows, "reach")), {}).get("reached")),
            "tools": counted, "requests": long_requests, "cost_usd": long_cost if counted else None,
            "baseline_usd": baseline if counted else None, "extra_usd": long_cost - baseline if counted else None,
            "not_reported": [tool["tool"] for tool in tools if not tool["cache_reported"]],
            "unpriced_requests": _unpriced([cell for tool in tools if tool["cache_reported"]
                                            for cell in tool["buckets"] if cell["bucket"] in LONG_PAUSE]),
        },
        "sessions": sorted(_sessions(rows, ("requests", "cost_usd")),
                           key=lambda row: (-_n(row["cost_usd"]), -_n(row["requests"]))),
    }


def _pause_repos(rows: list[dict], tools: list[dict], projects: list[dict], causes: list[dict], cause_tools: list[dict],
                 quick_avg: dict, order: list[dict]) -> None:
    """Put the segments per repository on the bars of the Pause tax card (see pause_tax)."""
    splits = repo_splits(rows)
    buckets = {key: found for key, found in splits.items() if key[1].startswith("bucket:")}
    # The buckets cover every request after a pause: a repository's own total is the sum of its bucket segments.
    totals = repo_totals([row for found in buckets.values() for row in found], PAUSE_MEASURES)
    for tool in tools:
        name = str(tool["tool"] or "")
        for cell in tool["buckets"]:
            attach_repos(cell, buckets.get((name, f"bucket:{cell['bucket']}"), []), PAUSE_MEASURES, order, totals)
        # After a pause of 5 minutes or more: measured cost and the estimate at the under-1-minute average, per repository.
        late = [cell for cell in tool["buckets"] if cell["bucket"] in LONG_PAUSE]
        priced = sum(cell["priced"] for cell in late)
        quick = tool["buckets"][0]["avg_cost_usd"]
        costs = [cell["cost_usd"] for cell in late if cell["cost_usd"] is not None]
        tool["long_pause"] = attach_repos(
            {"requests": sum(cell["requests"] for cell in late), "priced": priced, "cost_usd": sum(costs) if costs else None,
             "estimate_usd": priced * quick if quick is not None else None},
            [{**row, "estimate_usd": _int(row.get("priced")) * quick if quick is not None else None}
             for bucket in LONG_PAUSE for row in buckets.get((name, f"bucket:{bucket}"), [])],
            (*PAUSE_MEASURES, "estimate_usd"), order)
    for project in projects:
        quick = quick_avg.get(project["tool"])
        attach_repos(project, [{"repo": row.get("repo"), "requests": row.get("requests"), "sessions": row.get("reached"),
                                "cost_usd": row.get("cost_usd"),
                                "extra_usd": _n(row.get("cost_usd")) - _int(row.get("priced")) * quick if quick is not None else None}
                               for row in splits.get(project.pop("_key"), [])],
                     ("requests", "sessions", "cost_usd", "extra_usd"), order)
    found_causes = [row for key, found in splits.items() if key[1].startswith("cause:") for row in found]
    cause_totals = repo_totals(found_causes, PAUSE_MEASURES)
    for cause in causes:
        attach_repos(cause, splits.get((str(cause["tool"] or ""), f"cause:{cause['cause']}"), []), PAUSE_MEASURES, order,
                     cause_totals)
    for row in cause_tools:
        attach_repos(row, splits.get(row.pop("_key"), []), ("requests", "cost_usd"), order)


def _pause_causes(rows: list[dict], counted: list[str]) -> tuple[list[dict], list[dict]]:
    """The long pauses by cause: per tool (each with its share of the tool's long-pause cost and its rows per pause
    bucket), and over the tools the card's finding counts (each with its share of their long-pause cost)."""
    def cell(group: list[dict]) -> dict:
        priced = sum(_int(row.get("priced")) for row in group)
        return {"requests": sum(_int(row.get("requests")) for row in group), "priced": priced,
                "cost_usd": sum(_n(row.get("cost_usd")) for row in group) if priced else None}

    order = {cause: i for i, cause in enumerate(PAUSE_CAUSES)}
    per_tool = []
    for tool in sorted({row.get("tool") for row in rows}, key=str):
        mine = [row for row in rows if row.get("tool") == tool]
        total = sum(_n(row.get("cost_usd")) for row in mine)
        for cause in sorted({row.get("cause") for row in mine}, key=lambda cause: order.get(cause, len(order))):
            group = [row for row in mine if row.get("cause") == cause]
            figures = cell(group)
            per_tool.append({"tool": tool, "cause": cause, **figures, "share": _ratio(_n(figures["cost_usd"]), total),
                             "buckets": [{"bucket": row.get("bucket"), "requests": _int(row.get("requests")),
                                          "sessions": _int(row.get("reached")),
                                          "cost_usd": _cost(row.get("cost_usd")) if _int(row.get("priced")) else None}
                                         for row in sorted(group, key=lambda row: BUCKETS.index(row["bucket"])
                                                           if row.get("bucket") in BUCKETS else len(BUCKETS))]})
    chosen = [row for row in rows if row.get("tool") in counted]
    total = sum(_n(row.get("cost_usd")) for row in chosen)
    overall = []
    for cause in PAUSE_CAUSES:
        group = [row for row in chosen if row.get("cause") == cause]
        if group:
            figures = cell(group)
            overall.append({"cause": cause, **figures, "share": _ratio(_n(figures["cost_usd"]), total)})
    return per_tool, overall


def _cause_lead(overall: list[dict]) -> dict | None:
    """The largest cause of the long-pause cost, and the parts of that cost when the agent was busy and when it waited
    for the person; none without a priced long pause."""
    priced = [row for row in overall if row["cost_usd"]]
    if not priced:
        return None
    total = sum(row["cost_usd"] for row in priced)
    top = max(priced, key=lambda row: (row["cost_usd"], -PAUSE_CAUSES.index(row["cause"])))
    busy = sum(row["cost_usd"] for row in priced if row["cause"] in AGENT_BUSY)
    person = sum(row["cost_usd"] for row in priced if row["cause"] in PERSON_WAIT)
    return {"top": top["cause"], "top_usd": top["cost_usd"], "top_share": top["cost_usd"] / total, "cost_usd": total,
            "busy_usd": busy, "busy_share": busy / total, "person_usd": person, "person_share": person / total}


def _unpriced(cells: list[dict]) -> int:
    """Requests a cost total leaves out: their model had no list price when they were stored, or they were
    stored with no cost because none can be known (data.provenance.CACHE_NOT_REPORTED)."""
    return sum(cell["requests"] - cell["priced"] for cell in cells)


CARRY_MEASURES = ("output_bytes", "carried_bytes")


def context_carry(rows: list[dict], order: list[dict] | None = None) -> dict:
    """Per tool name: calls, result bytes, later requests and bytes carried (an upper bound); each bar per tool name
    and per tool split by repository."""
    names = sorted(_of(rows, "tool_name"), key=lambda row: -_n(row.get("carried_bytes")))
    tool_names = [{
        "tool": row.get("tool"), "tool_name": row.get("tool_name"), "calls": _int(row.get("calls")),
        "output_bytes": _int(row.get("output_bytes")), "carried_bytes": _n(row.get("carried_bytes")),
        "avg_later_requests": _ratio(_n(row.get("later_requests")), _n(row.get("calls"))),
    } for row in names[:SHOWN_TOOL_NAMES]]
    tools = [{
        "tool": row.get("tool"), "calls": _int(row.get("calls")), "reported": _int(row.get("reported")),
        "output_bytes": _int(row.get("output_bytes")) if _int(row.get("reported")) else None,
        "carried_bytes": _n(row.get("carried_bytes")) if _int(row.get("reported")) else None,
    } for row in sorted(_of(rows, "tool"), key=lambda row: -_n(row.get("carried_bytes")))]
    splits = repo_splits(rows)
    # The bars per tool cover every call with a size: each repository's own total is the sum of its segments there.
    totals = repo_totals([row for (_tool, key), found in splits.items() if not key for row in found], CARRY_MEASURES)
    for row in tool_names:
        attach_repos(row, splits.get((str(row["tool"] or ""), str(row["tool_name"] or "")), []), CARRY_MEASURES,
                     order or [], totals)
    for row in tools:
        attach_repos(row, splits.get((str(row["tool"] or ""), ""), []), CARRY_MEASURES, order or [], totals)
    produced = sum(_n(tool["output_bytes"]) for tool in tools)
    carried = sum(_n(tool["carried_bytes"]) for tool in tools)
    top = tool_names[0] if tool_names else None
    return {
        "tool_names": tool_names, "tools": tools,
        "summary": {
            "output_bytes": produced if any(tool["reported"] for tool in tools) else None,
            "carried_bytes": carried if any(tool["reported"] for tool in tools) else None,
            "top": top, "not_reported": [tool["tool"] for tool in tools if not tool["reported"]],
        },
        "sessions": sorted(_sessions(rows, ("calls", "output_bytes", "carried_bytes")),
                           key=lambda row: -_n(row["carried_bytes"])),
    }


SUBAGENT_MEASURES = ("requests", "priced", "cost_usd")


def subagents(rows: list[dict], order: list[dict] | None = None) -> dict:
    """Per tool: requests and cost of the main agent against subagents, and how many subagents ran.

    Split by repository: each tool's main and subagents sides (subagents also by number of subagents), and each
    session's subagent cost (one segment: the repository of the session)."""
    split: dict[str, dict] = {}
    for row in _of(rows, "split"):
        side = "subagents" if row.get("subagent") else "main"
        priced = _int(row.get("priced"))
        split.setdefault(row.get("tool"), {})[side] = {
            "requests": _int(row.get("requests")), "priced": priced,
            "cost_usd": _cost(row.get("cost_usd")) if priced else None,
            **({"agents": _int(row.get("agents"))} if side == "subagents" else {}),
        }
    empty = {"requests": 0, "priced": 0, "cost_usd": None}
    tools = []
    for tool, sides in sorted(split.items()):
        main, sub = sides.get("main", dict(empty)), sides.get("subagents", {**empty, "agents": 0})
        both = _n(main["cost_usd"]) + _n(sub["cost_usd"])
        priced = main["cost_usd"] is not None or sub["cost_usd"] is not None
        tools.append({"tool": tool, "main": main, "subagents": sub,
                      "subagent_share": _ratio(_n(sub["cost_usd"]), both) if priced else None})
    tools.sort(key=lambda tool: -(_n(tool["main"]["cost_usd"]) + _n(tool["subagents"]["cost_usd"])))
    main_cost = sum(_n(tool["main"]["cost_usd"]) for tool in tools)
    sub_cost = sum(_n(tool["subagents"]["cost_usd"]) for tool in tools)
    priced = any(tool["subagent_share"] is not None for tool in tools)
    splits = repo_splits(rows)
    totals = repo_totals([row for (_tool, key), found in splits.items() if key in ("main", "subagents") for row in found],
                         (*SUBAGENT_MEASURES, "agents"))
    for tool in tools:
        attach_repos(tool["main"], splits.get((str(tool["tool"] or ""), "main"), []), SUBAGENT_MEASURES, order or [], totals)
        attach_repos(tool["subagents"], splits.get((str(tool["tool"] or ""), "subagents"), []), (*SUBAGENT_MEASURES, "agents"),
                     order or [], totals)
    sessions = []
    for row in _sessions(rows, ("requests", "cost_usd", "main_cost", "agents", "repo")):
        repo = row.pop("repo")
        sessions.append(attach_repos(row, [{"repo": repo, "requests": row["requests"], "cost_usd": row["cost_usd"],
                                            "agents": row["agents"]}], ("requests", "cost_usd", "agents"), order or []))
    projects = sorted(({"project": row.get("project_name") or None, "requests": _int(row.get("requests")),
                        "agents": _int(row.get("agents")), "sessions": _int(row.get("sessions")),
                        "cost_usd": _cost(row.get("cost_usd")) if _int(row.get("priced")) else None}
                       for row in _of(rows, "project")), key=lambda row: -_n(row["cost_usd"]))
    return {
        "tools": tools, "projects": projects,
        "summary": {
            "sessions": _int(next(iter(_of(rows, "reach")), {}).get("sessions")),
            "main_cost_usd": main_cost if priced else None, "subagent_cost_usd": sub_cost if priced else None,
            "subagent_share": _ratio(sub_cost, main_cost + sub_cost) if priced else None,
            "subagents": sum(tool["subagents"]["agents"] for tool in tools),
            "subagent_requests": sum(tool["subagents"]["requests"] for tool in tools),
            "unpriced_requests": _unpriced([tool[side] for tool in tools for side in ("main", "subagents")]),
        },
        "sessions": sorted(sessions, key=lambda row: (-_n(row["cost_usd"]), -_n(row["requests"]))),
    }


FAILURE_MEASURES = ("calls", "failures", "last_failures", "streaks", "streak_calls", *OUTCOMES)


def after_failure(rows: list[dict], order: list[dict] | None = None) -> dict:
    """Per tool: what the next call after a failed call is, and runs of three or more failed calls.

    Each tool's figures are split by repository in ``repos``: every segment has calls, failures, last failures, runs
    (streaks) and their calls, and each next-call outcome. The longest run is not additive: not split."""
    outcomes: dict[str, dict[str, int]] = {}
    for row in _of(rows, "outcome"):
        if row.get("outcome") in OUTCOMES:
            outcomes.setdefault(row.get("tool"), dict.fromkeys(OUTCOMES, 0))[row["outcome"]] = _int(row.get("calls"))
    streaks = {row.get("tool"): row for row in _of(rows, "streaks")}
    tools = []
    for row in _of(rows, "tool"):
        tool = row.get("tool")
        failures = _int(row.get("failures"))
        if not failures:
            continue
        found = streaks.get(tool, {})
        tools.append({
            "tool": tool, "calls": _int(row.get("calls")), "failures": failures,
            "last_failures": _int(row.get("last_failures")), "outcomes": outcomes.get(tool, dict.fromkeys(OUTCOMES, 0)),
            "streaks": _int(found.get("streaks")), "streak_calls": _int(found.get("streak_calls")),
            "longest": _int(found.get("longest")) or None,
        })
    tools.sort(key=lambda tool: -tool["failures"])
    splits = repo_splits(rows)
    totals = repo_totals([row for (_tool, key), found in splits.items() if not key for row in found], FAILURE_MEASURES)
    for tool in tools:
        tool["repos"] = attach_repos({**tool, **tool["outcomes"]}, splits.get((str(tool["tool"] or ""), ""), []),
                                     FAILURE_MEASURES, order or [], totals)["repos"]
    longest = max((tool["longest"] or 0 for tool in tools), default=0)
    return {
        "tools": tools,
        "summary": {
            "failures": sum(tool["failures"] for tool in tools),
            "followed": sum(sum(tool["outcomes"].values()) for tool in tools),
            **{name: sum(tool["outcomes"][name] for tool in tools) for name in OUTCOMES},
            "streaks": sum(tool["streaks"] for tool in tools), "streak_calls": sum(tool["streak_calls"] for tool in tools),
            "longest": longest or None,
        },
        "sessions": sorted(_sessions(rows, ("longest", "streaks", "streak_calls")),
                           key=lambda row: (-_n(row["longest"]), -_n(row["streak_calls"]))),
    }


REREAD_MEASURES = ("reads", "repeat_reads", "files", "files_5plus", "repeat_bytes")


def rereads(rows: list[dict], order: list[dict] | None = None) -> dict:
    """Per tool: reads of a file the same session and agent already read, files read 5 times or more, bytes again.

    Each tool's reads, reads again, files, files read 5 times or more and bytes again are split by repository; the
    most reads of one file (a maximum) is not."""
    coverage = {row.get("tool"): row for row in _of(rows, "coverage")}
    tools = []
    for row in _of(rows, "tool"):
        reads, again = _int(row.get("reads")), _int(row.get("repeat_reads"))
        tools.append({
            "tool": row.get("tool"), "reads": reads, "repeat_reads": again, "repeat_share": _ratio(again, reads),
            "files": _int(row.get("files")), "files_5plus": _int(row.get("files_5plus")), "most_reads": _int(row.get("most_reads")),
            "repeat_bytes": _n(row.get("repeat_bytes")) if _int(row.get("sized")) else None,
            "unmatched": _int(coverage.get(row.get("tool"), {}).get("unmatched")),
        })
    tools.sort(key=lambda tool: -tool["repeat_reads"])
    splits = [row for (_tool, key), found in repo_splits(rows).items() if not key for row in found]
    totals = repo_totals(splits, REREAD_MEASURES)
    for tool in tools:
        attach_repos(tool, [row for row in splits if row.get("tool") == tool["tool"]], REREAD_MEASURES, order or [], totals)
    reads = sum(tool["reads"] for tool in tools)
    again = sum(tool["repeat_reads"] for tool in tools)
    sized = [tool["repeat_bytes"] for tool in tools if tool["repeat_bytes"] is not None]
    return {
        "tools": tools,
        "summary": {
            "reads": reads, "repeat_reads": again, "repeat_share": _ratio(again, reads),
            "files_5plus": sum(tool["files_5plus"] for tool in tools),
            "repeat_bytes": sum(sized) if sized else None, "unmatched": sum(tool["unmatched"] for tool in tools),
        },
        "sessions": sorted(_sessions(rows, ("repeat_reads", "reads", "files_5plus", "most_reads")),
                           key=lambda row: -_n(row["repeat_reads"])),
        # The files read again the most, every session and agent: their path names them and opens their detail.
        "files": sorted(({"path": row.get("path"), "tool": row.get("tool"), "node_id": row.get("node_id"), "nodes": _int(row.get("nodes")),
                          "reads": _int(row.get("reads")), "repeat_reads": _int(row.get("repeat_reads")),
                          "sessions": _int(row.get("sessions"))} for row in _of(rows, "file") if row.get("path")),
                        key=lambda row: (-row["repeat_reads"], str(row["path"]))),
    }


def _timed(value: Any, timed: int) -> float | None:
    return _n(value) if timed else None


TIME_MEASURES = ("time_ms", "model_ms", "tool_ms")


def time_split(rows: list[dict], order: list[dict] | None = None) -> dict:
    """Per tool: summed request time (of which thinking) and summed tool-call time; per program: calls and time.

    Each tool's summed time (time_ms = model + tool calls) and each program row's summed time are split by repository;
    the tool's split by kind (thinking, rest of the request, tool calls) stays on its own bar.

    A row with no duration, or one over 24 hours (a recording error), is not summed and is counted apart. A tool
    that records reasoning tokens gets them with the output tokens of the same requests: Copilot records no
    thinking time, so this is what it reports about thinking. The share is stated only where reasoning tokens are
    part of the output tokens (never more than them).
    """
    model = {row.get("tool"): row for row in _of(rows, "model")}
    calls = {row.get("tool"): row for row in _of(rows, "calls")}
    tools = []
    for tool in sorted(set(model) | set(calls)):
        m, c = model.get(tool, {}), calls.get(tool, {})
        requests, timed, reported = _int(m.get("requests")), _int(m.get("timed")), _int(m.get("thinking_reported"))
        made, called = _int(c.get("calls")), _int(c.get("timed"))
        reasoned = _int(m.get("reasoning_reported"))
        reasoning, reasoned_output = _n(m.get("reasoning_tokens")), _n(m.get("reasoning_output_tokens"))
        tools.append({
            "tool": tool, "requests": requests, "untimed_requests": requests - timed - _int(m.get("overlong")),
            "overlong_requests": _int(m.get("overlong")),
            "model_ms": _timed(m.get("duration_ms"), timed), "thinking_ms": _timed(m.get("thinking_ms"), reported),
            "calls": made, "untimed_calls": made - called - _int(c.get("overlong")), "overlong_calls": _int(c.get("overlong")),
            "overlong_ms": _n(m.get("overlong_ms")) + _n(c.get("overlong_ms")),
            "tool_ms": _timed(c.get("duration_ms"), called),
            "reasoning_requests": reasoned, "reasoning_tokens": int(reasoning) if reasoned else None,
            "reasoning_output_tokens": int(reasoned_output) if reasoned else None,
            "reasoning_share": _ratio(reasoning, reasoned_output) if reasoned and reasoning <= reasoned_output else None,
        })
    tools.sort(key=lambda tool: -(_n(tool["model_ms"]) + _n(tool["tool_ms"])))
    programs = [{
        "group": row.get("group"), "program": row.get("program") or None, "calls": _int(row.get("calls")),
        "untimed": _int(row.get("calls")) - _int(row.get("timed")) - _int(row.get("overlong")),
        "overlong": _int(row.get("overlong")),
        "duration_ms": _timed(row.get("duration_ms"), _int(row.get("timed"))),
        "p50_ms": _cost(row.get("p50_ms")), "p95_ms": _cost(row.get("p95_ms")),
        "failure_share": _ratio(_n(row.get("failures")), _n(row.get("calls"))),
    } for row in _of(rows, "program")]
    programs.sort(key=lambda row: (-_n(row["duration_ms"]), row["group"] or "", row["program"] or ""))
    splits = repo_splits(rows)
    tool_split = [{**row, "time_ms": _n(row.get("model_ms")) + _n(row.get("tool_ms"))}
                  for (_tool, key), found in splits.items() if not key for row in found]
    totals = repo_totals(tool_split, TIME_MEASURES)
    for tool in tools:
        timed = [value for value in (tool["model_ms"], tool["tool_ms"]) if value is not None]
        tool["time_ms"] = sum(timed) if timed else None
        attach_repos(tool, [row for row in tool_split if row.get("tool") == tool["tool"]], TIME_MEASURES, order or [], totals)
    for row in programs:
        # Only the programs shown are split, so a repository's own total of program time is not known.
        attach_repos(row, splits.get(("", f"{row['group']}:{row['program'] or ''}"), []), ("duration_ms",), order or [])
    named = [row for row in programs if row["group"] == "program"]
    model_ms = [tool["model_ms"] for tool in tools if tool["model_ms"] is not None]
    thinking = [tool["thinking_ms"] for tool in tools if tool["thinking_ms"] is not None]
    tool_ms = [tool["tool_ms"] for tool in tools if tool["tool_ms"] is not None]
    return {
        "tools": tools, "programs": programs,
        "summary": {
            "model_ms": sum(model_ms) if model_ms else None, "thinking_ms": sum(thinking) if thinking else None,
            "tool_ms": sum(tool_ms) if tool_ms else None,
            "thinking_reported": [tool["tool"] for tool in tools if tool["thinking_ms"] is not None],
            "untimed_requests": sum(tool["untimed_requests"] for tool in tools),
            "untimed_calls": sum(tool["untimed_calls"] for tool in tools),
            "overlong": sum(tool["overlong_requests"] + tool["overlong_calls"] for tool in tools),
            "overlong_ms": sum(tool["overlong_ms"] for tool in tools),
            "top_program": named[0] if named else None,
        },
        "sessions": sorted(_sessions(rows, ("tool_ms", "calls", "model_ms", "requests")), key=lambda row: -_n(row["tool_ms"])),
    }


CONTEXT_MEASURES = ("requests", "cost_usd")


def _renamed(rows: list[dict], names: dict[str, str]) -> list[dict]:
    """Split rows with their measures under the names a bar uses (requests -> reported, say)."""
    return [{**row, **{new: row.get(old) for old, new in names.items()}} for row in rows]


def context_weight(rows: list[dict], order: list[dict] | None = None) -> dict:
    """Per tool and context bucket: requests and cost; per tool: median and 90th percentile context, and small steps.

    Each bucket cell (requests, cost_usd), each tool's whole bar (reported, cost_usd: the sum of its cells) and each
    tool's small steps (small_requests, small_cost_usd) are split by repository; the percentiles are not (a median does
    not add up)."""
    cells = {(row.get("tool"), row.get("bucket")): row for row in _of(rows, "bucket")}
    tools = []
    for row in sorted(_of(rows, "tool"), key=lambda row: str(row.get("tool") or "")):
        tool, reported = row.get("tool"), _int(row.get("reported"))
        found = [cells.get((tool, bucket), {}) for bucket in CONTEXT_BUCKETS]
        priced = [cell for cell in found if _int(cell.get("priced"))]
        cost = sum(_n(cell.get("cost_usd")) for cell in priced) if priced else None
        buckets = [{
            "bucket": bucket, "requests": _int(cell.get("requests")), "priced": _int(cell.get("priced")),
            "cost_usd": _cost(cell.get("cost_usd")) if _int(cell.get("priced")) else None,
            "request_share": _ratio(_n(cell.get("requests")), reported) if reported else None,
            "cost_share": _ratio(_n(cell.get("cost_usd")), cost) if cost is not None else None,
        } for bucket, cell in zip(CONTEXT_BUCKETS, found)]
        heavy = [cell for cell in buckets if cell["bucket"] in HEAVY_CONTEXT]
        small, small_priced = _int(row.get("small")), _int(row.get("small_priced"))
        tools.append({
            "tool": tool, "requests": _int(row.get("requests")), "reported": reported,
            "p50_context": _cost(row.get("p50_context")) if reported else None,
            "p90_context": _cost(row.get("p90_context")) if reported else None,
            "cost_usd": cost, "buckets": buckets,
            "heavy_requests": sum(cell["requests"] for cell in heavy), "heavy_sessions": _int(row.get("heavy_sessions")),
            "heavy_cost_usd": sum(_n(cell["cost_usd"]) for cell in heavy) if cost is not None else None,
            "small_requests": small if reported else None,
            "small_cost_usd": None if not reported or cost is None or (small and not small_priced) else _n(row.get("small_cost")),
        })
    tools.sort(key=lambda tool: (-_n(tool["cost_usd"]), -tool["requests"]))
    splits = repo_splits(rows)
    # The bucket cells cover every request with token counts: a repository's own total is the sum of its cells.
    cell_rows = [row for (_tool, key), found in splits.items() if key.startswith("bucket:") for row in found]
    totals = repo_totals(cell_rows, CONTEXT_MEASURES)
    as_tool, as_small = {"requests": "reported"}, {"requests": "small_requests", "cost_usd": "small_cost_usd"}
    for tool in tools:
        name = str(tool["tool"] or "")
        for cell in tool["buckets"]:
            attach_repos(cell, splits.get((name, f"bucket:{cell['bucket']}"), []), CONTEXT_MEASURES, order or [], totals)
        attach_repos(tool, _renamed([row for row in cell_rows if str(row.get("tool") or "") == name], as_tool),
                     ("reported", "cost_usd"), order or [], {repo: {"reported": own["requests"], "cost_usd": own["cost_usd"]}
                                                            for repo, own in totals.items()})
        tool["small_repos"] = attach_repos({"small_requests": tool["small_requests"], "small_cost_usd": tool["small_cost_usd"]},
                                           _renamed(splits.get((name, "small"), []), as_small), ("small_requests", "small_cost_usd"),
                                           order or [], {repo: {"small_requests": own["requests"], "small_cost_usd": own["cost_usd"]}
                                                         for repo, own in totals.items()})["repos"]
    counted = [tool for tool in tools if tool["reported"]]
    priced = [tool for tool in counted if tool["cost_usd"] is not None]
    reported = sum(tool["reported"] for tool in counted)
    heavy = sum(tool["heavy_requests"] for tool in counted)
    cost = sum(tool["cost_usd"] for tool in priced) if priced else None
    heavy_cost = sum(_n(tool["heavy_cost_usd"]) for tool in priced) if priced else None
    small_costs = [tool["small_cost_usd"] for tool in counted if tool["small_cost_usd"] is not None]
    projects = sorted(({"project": row.get("project_name") or None, "requests": _int(row.get("requests")),
                        "sessions": _int(row.get("sessions")),
                        "cost_usd": _cost(row.get("cost_usd")) if _int(row.get("priced")) else None}
                       for row in _of(rows, "project")), key=lambda row: -_n(row["cost_usd"]))
    return {
        "tools": tools, "projects": projects,
        "summary": {
            "reported": reported, "heavy_requests": heavy, "heavy_share": _ratio(heavy, reported),
            "heavy_sessions": sum(tool["heavy_sessions"] for tool in counted),
            "cost_usd": cost, "heavy_cost_usd": heavy_cost,
            "heavy_cost_share": _ratio(heavy_cost, cost) if cost is not None and heavy_cost is not None else None,
            "small_requests": sum(_int(tool["small_requests"]) for tool in counted) if counted else None,
            "small_cost_usd": sum(small_costs) if small_costs else None,
            "not_reported": [tool["tool"] for tool in tools if not tool["reported"]],
            "unpriced_requests": _unpriced([cell for tool in counted for cell in tool["buckets"]]),
        },
        "sessions": sorted(_sessions(rows, ("requests", "cost_usd")), key=lambda row: (-_n(row["cost_usd"]), -_n(row["requests"]))),
    }


ORIENTATION_MEASURES = ("sessions", "edited", "never", "never_requests", "never_cost_usd")


def orientation(rows: list[dict], order: list[dict] | None = None) -> dict:
    """Per project: sessions that edit, median main-agent requests and cost before the first edit; per tool: the rest.

    Each tool's bar (sessions, with an edit, with none, and their requests and cost) is split by repository; the
    per-project medians are not (a median does not add up)."""
    projects = [{
        "project_path": row.get("project_path"), "sessions": _int(row.get("sessions")),
        "tools": sorted(str(tool) for tool in (row.get("tools") or []) if tool),
        "p50_requests": _cost(row.get("p50_requests")),
        "p50_cost_usd": _cost(row.get("p50_cost")) if _int(row.get("priced")) else None,
    } for row in _of(rows, "project")]
    projects.sort(key=lambda row: (-row["sessions"], str(row["project_path"])))
    tools = []
    for row in _of(rows, "tool"):
        edited, never, never_requests = _int(row.get("edited")), _int(row.get("never")), _int(row.get("never_requests"))
        tools.append({
            "tool": row.get("tool"), "sessions": _int(row.get("sessions")), "edited": edited,
            "no_project": _int(row.get("no_project")),
            "p50_requests": _cost(row.get("p50_requests")) if edited else None,
            "never": never, "never_requests": never_requests,
            "never_unpriced": never_requests - _int(row.get("never_priced")),
            "never_cost_usd": _n(row.get("never_cost")) if _int(row.get("never_priced")) or not never_requests else None,
        })
    tools.sort(key=lambda tool: -tool["sessions"])
    splits = _renamed([row for (_tool, key), found in repo_splits(rows).items() if not key for row in found],
                      {"never_cost": "never_cost_usd"})
    totals = repo_totals(splits, ORIENTATION_MEASURES)
    for tool in tools:
        attach_repos(tool, [row for row in splits if row.get("tool") == tool["tool"]], ORIENTATION_MEASURES, order or [], totals)
    never_costs =[tool["never_cost_usd"] for tool in tools if tool["never"] and tool["never_cost_usd"] is not None]
    sessions = []
    for row in _sessions(rows, ("requests", "before_priced", "before_cost")):
        priced = _int(row.pop("before_priced"))
        sessions.append({**row, "before_cost": _n(row["before_cost"]) if priced else None})
    sessions.sort(key=lambda row: (-_n(row["before_cost"]), -_n(row["requests"])))
    never_projects = sorted(({"project": _project_name(row.get("project_path")), "sessions": _int(row.get("sessions")),
                              "cost_usd": _cost(row.get("never_cost")) if _int(row.get("never_priced")) else None}
                             for row in _of(rows, "never_project")), key=lambda row: -_n(row["cost_usd"]))
    return {
        "projects": projects, "tools": tools, "never_projects": never_projects,
        "summary": {
            "sessions": sum(tool["sessions"] for tool in tools), "edited": sum(tool["edited"] for tool in tools),
            "projects": len(projects), "never": sum(tool["never"] for tool in tools),
            "never_cost_usd": sum(never_costs) if never_costs else None,
            "no_project": sum(tool["no_project"] for tool in tools),
            "unpriced_requests": sum(tool["never_unpriced"] for tool in tools if tool["never"]),
        },
        "sessions": sessions,
    }


def _average_part(rows: list[dict], sessions: int) -> list[dict]:
    """Split rows with avg_tokens = the repository's tokens over all the bar's sessions: the repository's part of the
    average, so the parts of a bar sum to the bar's average."""
    return [{**row, "avg_tokens": _n(row.get("sum_tokens")) / sessions if sessions else None} for row in rows]


def fixed_context(rows: list[dict], order: list[dict] | None = None) -> dict:
    """Per tool: the fixed context of its sessions by kind; the skills listed against those used; the heaviest files.

    A kind no session of a tool reports is not reported (None), and so is the skill listing of a tool that has uses only.

    Split by repository: each tool's bar and each kind on it (sessions; avg_tokens, where a repository's part is its
    tokens over all the tool's sessions, so the parts sum to the average). A repository's own total (of_repo) is not
    given: the averages of different tools do not add up. The medians are not split, and neither are the skill listing,
    the skills and the files (their split costs more cluster time than the rest of the view).
    """
    kinds = {(row.get("tool"), row.get("kind")): row for row in _of(rows, "kind")}
    tools = []
    for row in _of(rows, "tool"):
        tool, sessions = row.get("tool"), _int(row.get("sessions"))
        cells = []
        for kind in FIXED_KINDS:
            cell = kinds.get((tool, kind), {})
            found = _int(cell.get("sessions"))
            cells.append({
                "kind": kind, "reported": bool(found), "sessions": found or None,
                "session_share": _ratio(found, sessions) if found else None,
                "p50_tokens": _cost(cell.get("p50_tokens")) if found else None,
                "avg_tokens": _ratio(_n(cell.get("sum_tokens")), sessions) if found else None,
                "p50_items": _cost(cell.get("p50_items")) if found else None,
                "estimated": bool(_int(cell.get("estimated"))),
            })
        tools.append({
            "tool": tool, "sessions": sessions, "p50_tokens": _cost(row.get("p50_tokens")),
            "p90_tokens": _cost(row.get("p90_tokens")), "avg_tokens": _ratio(_n(row.get("sum_tokens")), sessions),
            "p50_skills": _cost(row.get("p50_skills")), "estimated": bool(_int(row.get("estimated"))), "kinds": cells,
        })
    tools.sort(key=lambda tool: (-_n(tool["p50_tokens"]), str(tool["tool"])))
    listings = {row.get("tool"): row for row in _of(rows, "skills")}
    uses = {row.get("tool"): row for row in _of(rows, "uses")}
    skills = []
    for tool in sorted(set(listings) | set(uses), key=str):
        listing, used = listings.get(tool), uses.get(tool, {})
        skills.append({
            "tool": tool, "listed": _int(listing.get("listed")) if listing else None,
            "used": _int(listing.get("used")) if listing else None,
            "listing_tokens": _n(listing.get("sum_tokens")) if listing else None,
            "unused_tokens": _n(listing.get("unused_tokens")) if listing else None,
            "uses": _int(used.get("uses")), "skills_used": _int(used.get("used")),
            "triggers": sorted(str(trigger) for trigger in (used.get("triggers") or []) if trigger),
        })
    skills.sort(key=lambda row: (-_n(row["listing_tokens"]), -row["uses"]))
    top_skills = sorted(({"tool": row.get("tool"), "name": row.get("name"), "sessions": _int(row.get("sessions")),
                          "tokens": _n(row.get("sum_tokens")), "uses": _int(row.get("uses"))} for row in _of(rows, "skill")),
                        key=lambda row: (-row["tokens"], str(row["name"])))
    # A file is one path (its name, its whole path for the detail, and whether the store recorded it as an instruction or a
    # memory file).
    files = sorted(({"tool": row.get("tool"), "file": row.get("file"), "path": row.get("file_path") or None,
                     "kind": row.get("file_kind") or None, "sessions": _int(row.get("sessions")),
                     "loads": _int(row.get("loads")), "avg_tokens": _cost(row.get("avg_tokens")),
                     "max_tokens": _cost(row.get("max_tokens")), "tokens": _n(row.get("sum_tokens"))}
                    for row in _of(rows, "file")), key=lambda row: (-row["tokens"], str(row["file"]), str(row["path"] or "")))
    splits = repo_splits(rows)
    for tool in tools:
        name = str(tool["tool"] or "")
        attach_repos(tool, _average_part(splits.get((name, ""), []), tool["sessions"]), ("sessions", "avg_tokens"), order or [])
        for cell in tool["kinds"]:
            attach_repos(cell, _average_part(splits.get((name, f"kind:{cell['kind']}"), []), tool["sessions"]),
                         ("sessions", "avg_tokens"), order or [])
    listed = [row for row in skills if row["listed"] is not None]
    count = sum(row["listed"] for row in listed)
    never = sum(row["listed"] - row["used"] for row in listed)
    heaviest = tools[0] if tools and tools[0]["p50_tokens"] is not None else None
    return {
        "tools": tools, "skills": skills, "top_skills": top_skills, "files": files,
        "summary": {
            "sessions": sum(tool["sessions"] for tool in tools),
            "heaviest": {"tool": heaviest["tool"], "p50_tokens": heaviest["p50_tokens"]} if heaviest else None,
            "listed": count if listed else None, "never_used": never if listed else None,
            "never_used_share": _ratio(never, count) if listed else None,
            "listing_tokens": sum(_n(row["listing_tokens"]) for row in listed) if listed else None,
            "unused_tokens": sum(_n(row["unused_tokens"]) for row in listed) if listed else None,
            "listing_not_reported": [row["tool"] for row in skills if row["listed"] is None],
        },
        "sessions": sorted(_sessions(rows, ("tokens", "skills")), key=lambda row: -_n(row["tokens"])),
    }


# The context cards whose bars are split by repository (their shapes take repo_order as a second argument).
REPO_SPLIT_CARDS = REPO_SPLIT_CARDS | {"context", "orientation", "fixed", "rereads"}


def _project_name(path: Any) -> str | None:
    """The last folder of a project path, as the views name a project (extract of the last path part)."""
    parts = [part for part in str(path or "").replace("\\", "/").split("/") if part]
    return parts[-1] if parts else None


def _priced(row: dict) -> float | None:
    """The list-price cost of a row's sessions: 0 for no session, None when sessions exist but none is priced."""
    if not _int(row.get("sessions")):
        return 0.0
    return _cost(row.get("cost_usd")) if _int(row.get("priced")) else None


PROBLEM_MEASURES = ("sessions", "flagged", "multi", "cost_usd", "flagged_cost_usd")


def problem_sessions(rows: list[dict], order: list[dict] | None = None) -> dict:
    """Per signal and tool: sessions flagged, their share of the tool's sessions and their cost; pairs; projects.

    A signal a tool's source cannot show is not reported (None) for that tool, and the tool is left out of its share.
    Split by repository: each tool's sessions (flagged, multi, cost), each tool's sessions per signal and each pair.
    The grid per project is not split: a project is the last folder of the session's path, itself a split of the sessions.
    """
    cells = {(row.get("tool"), row.get("signal")): row for row in _of(rows, "signal")}
    tools = []
    for row in _of(rows, "tool"):
        tool, sessions = row.get("tool"), _int(row.get("sessions"))
        signals = []
        for signal in SIGNALS:
            cell = cells.get((tool, signal))
            signals.append({
                "signal": signal, "reported": cell is not None,
                "sessions": _int(cell.get("sessions")) if cell else None,
                "share": _ratio(_int(cell.get("sessions")), sessions) if cell else None,
                "cost_usd": _priced(cell) if cell else None,
            })
        reports = any(cell["reported"] for cell in signals)
        tools.append({
            "tool": tool, "sessions": sessions, "reports": reports,
            "flagged": _int(row.get("flagged")) if reports else None, "multi": _int(row.get("multi")) if reports else None,
            "flagged_cost_usd": _priced({"sessions": row.get("flagged"), "priced": row.get("priced"),
                                         "cost_usd": row.get("cost_usd")}) if reports else None,
            "cost_usd": _cost(row.get("all_cost_usd")) if _int(row.get("all_priced")) else None, "signals": signals,
        })
    tools.sort(key=lambda tool: (-tool["sessions"], str(tool["tool"])))
    splits = repo_splits(rows)
    whole = {key: [{"repo": row.get("repo"), "sessions": row.get("sessions"), "flagged": row.get("flagged"),
                    "multi": row.get("multi"), "cost_usd": row.get("all_cost_usd"), "flagged_cost_usd": row.get("cost_usd")}
                   for row in found] for key, found in splits.items() if not key[1]}
    totals = repo_totals([row for found in whole.values() for row in found], PROBLEM_MEASURES)
    for tool in tools:
        attach_repos(tool, whole.get((str(tool["tool"] or ""), ""), []), PROBLEM_MEASURES, order or [], totals)
        for cell in tool["signals"]:
            attach_repos(cell, splits.get((str(tool["tool"] or ""), f"signal:{cell['signal']}"), []), ("sessions", "cost_usd"),
                         order or [])
    counted = [tool for tool in tools if tool["reports"]]
    totals = []
    for i, signal in enumerate(SIGNALS):
        found = [tool for tool in counted if tool["signals"][i]["reported"]]
        flagged = sum(_int(tool["signals"][i]["sessions"]) for tool in found)
        of = sum(tool["sessions"] for tool in found)
        totals.append({"signal": signal, "tools": [tool["tool"] for tool in found], "sessions": flagged if found else None,
                       "share": _ratio(flagged, of) if found else None})
    pairs = sorted((attach_repos({"signals": [row.get("signal"), row.get("other")], "sessions": _int(row.get("sessions")),
                                  "cost_usd": _priced(row)},
                                 splits.get(("", f"pair:{row.get('signal')}+{row.get('other')}"), []), ("sessions", "cost_usd"),
                                 order or []) for row in _of(rows, "pair")),
                   key=lambda row: (-row["sessions"], row["signals"]))
    # The card's primary split: the five projects whose flagged sessions cost the most, each with its sessions per signal.
    cells = {(row.get("project_name"), row.get("signal")): row for row in _of(rows, "project_signal")}
    projects = sorted(({"project": row.get("project_name"), "sessions": _int(row.get("sessions")),
                        "all_sessions": _int(row.get("all_sessions")),
                        "tools": sorted(str(tool) for tool in (row.get("tools") or []) if tool), "cost_usd": _priced(row),
                        "signals": {signal: _int(cells.get((row.get("project_name"), signal), {}).get("sessions"))
                                    for signal in SIGNALS}}
                       for row in _of(rows, "project")), key=lambda row: (-_n(row["cost_usd"]), -row["sessions"], str(row["project"])))
    sessions = []
    for row in _sessions(rows, ("signals", "names", "project_name", "priced", "cost_usd")):
        priced = _int(row.pop("priced"))
        sessions.append({**row, "signals": _int(row["signals"]), "names": [name for name in SIGNALS if name in (row["names"] or [])],
                         "cost_usd": _cost(row["cost_usd"]) if priced else None})
    sessions.sort(key=lambda row: (-row["signals"], -_n(row["cost_usd"])))
    flagged = sum(_int(tool["flagged"]) for tool in counted)
    of = sum(tool["sessions"] for tool in counted)
    costs = [tool["flagged_cost_usd"] for tool in counted if tool["flagged_cost_usd"] is not None]
    every = [tool["cost_usd"] for tool in tools if tool["cost_usd"] is not None]
    # Every other flagged session (other projects and sessions with no project), summed.
    other = {"sessions": flagged - sum(row["sessions"] for row in projects),
             "cost_usd": sum(costs) - sum(_n(row["cost_usd"]) for row in projects) if costs else None,
             "signals": {total["signal"]: _int(total["sessions"]) - sum(row["signals"][total["signal"]] for row in projects)
                         for total in totals if total["sessions"] is not None}}
    top = next(iter(_of(rows, "top_session")), None)
    top_session = {"session_id": top.get("session_id"), "node_id": top.get("node_id"), "tool": top.get("tool"),
                   "project": top.get("project_name") or None, "signals": _int(top.get("signals")),
                   "cost_usd": _cost(top.get("cost_usd"))} if top and top.get("session_id") and _int(top.get("priced")) else None
    return {
        "tools": tools, "signals": totals, "pairs": pairs, "projects": projects, "other_projects": other, "top_session": top_session,
        "summary": {
            # The list-price cost of every session with a request or a tool call in the period: the period's total.
            "cost_usd": sum(every) if every else None,
            "sessions": of, "flagged": flagged, "flagged_share": _ratio(flagged, of),
            "multi": sum(_int(tool["multi"]) for tool in counted), "flagged_cost_usd": sum(costs) if costs else None,
            "not_reporting": [tool["tool"] for tool in tools if not tool["reports"]],
        },
        "sessions": sessions,
    }


# The coverage counts of insights.work_per_instruction: why a tool's sessions are not all in its figures.
AUTONOMY_COVERAGE = ("active", "prompted", "scripted", "store_only", "start_unread", "no_calls", "unread",
                     "unread_sessions")


def _chain_figures(row: dict, sessions: int, multi: int) -> dict:
    """The longest-chain figures of a tool or bin row: None for a group with no session in it, never 0."""
    return {
        "p50_longest": _cost(row.get("p50_longest")) if sessions else None,
        "p90_longest": _cost(row.get("p90_longest")) if sessions else None,
        "mean_longest": _cost(row.get("mean_longest")) if sessions else None,
        "p50_multi": _cost(row.get("p50_multi")) if multi else None,
        "p90_multi": _cost(row.get("p90_multi")) if multi else None,
    }


def _wait_figures(row: dict) -> dict:
    """The wait figures of a tool or bin row. The view leaves the median and the long count null when too few of the
    turns a person answered have a measured wait; they stay None here."""
    waits, wait = _int(row.get("waits")), _cost(row.get("p50_wait_s"))
    over = _int(row.get("over_5m")) if wait is not None else None
    return {
        "turns_answered": _int(row.get("turns_answered")), "waits": waits, "queued": _int(row.get("queued")),
        "p50_wait_s": wait, "over_5m": over, "over_5m_share": _ratio(over, waits) if over is not None else None,
    }


def reported_totals(bars: list[tuple[dict, list[dict]]], measures: tuple[str, ...]) -> dict[str, dict[str, float]]:
    """Per repository, the sum of each measure over the split rows of the bars that report it: (bar, its rows) pairs
    that together cover the whole (every tool, say). A bar whose measure is None adds nothing to that measure."""
    totals: dict[str, dict[str, float]] = {}
    for bar, found in bars:
        for row in found:
            mine = totals.setdefault(str(row.get("repo") or ""), dict.fromkeys(measures, 0.0))
            for measure in measures:
                if bar.get(measure) is not None:
                    mine[measure] += _n(row.get(measure))
    return totals


AUTONOMY_SPLIT = ("waits", "over_5m")


def work_per_instruction(rows: list[dict], order: list[dict] | None = None) -> dict:
    """Per tool and time bin: the longest run of main-agent tool calls between two turns of a person, and how long the
    person took to answer after the agent stopped.

    A tool that records no prompts is not reported, and a figure with no session behind it is None, never 0. Each
    tool's answered waits and those over 5 minutes are split by repository (``repos``); the longest run is a median
    and is not split.
    """
    figures = {row.get("tool"): row for row in _of(rows, "tool")}
    coverage = {row.get("tool"): row for row in _of(rows, "coverage")}
    tools = []
    for tool in sorted(set(figures) | set(coverage), key=str):
        row, cover = figures.get(tool, {}), coverage.get(tool, {})
        sessions, multi = _int(row.get("sessions")), _int(row.get("multi_sessions"))
        tools.append({
            "tool": tool, "reported": bool(_int(cover.get("prompted")) or sessions),
            **{name: _int(cover.get(name)) for name in AUTONOMY_COVERAGE},
            "sessions": sessions, "instructions": _int(row.get("instructions")), "calls": _int(row.get("calls")),
            "delegated": _int(row.get("delegated")), "one_instruction": _int(row.get("one_instruction")),
            "multi_sessions": multi, **_chain_figures(row, sessions, multi),
            "mean_multi": _cost(row.get("mean_multi")) if multi else None,
            **_wait_figures(row), "resumed": _int(row.get("resumed")), "no_stop": _int(row.get("no_stop")),
        })
    tools.sort(key=lambda tool: (not tool["reported"], -tool["multi_sessions"], -tool["sessions"], str(tool["tool"])))
    splits = repo_splits(rows)
    waits = [(tool, splits.get((str(tool["tool"] or ""), "waits"), [])) for tool in tools]
    totals = reported_totals(waits, AUTONOMY_SPLIT)
    for tool, found in waits:
        attach_repos(tool, found, AUTONOMY_SPLIT, order or [], totals)
    bins = []
    for row in _of(rows, "bin"):
        sessions, multi = _int(row.get("sessions")), _int(row.get("multi_sessions"))
        bins.append({"tool": row.get("tool"), "bin_ts": _cost(row.get("bin_ts")), "sessions": sessions,
                     "multi_sessions": multi, **_chain_figures(row, sessions, multi), **_wait_figures(row)})
    bins.sort(key=lambda row: (str(row["tool"]), _n(row["bin_ts"])))
    meta = next(iter(_of(rows, "meta")), {})
    measured = [tool for tool in tools if tool["sessions"]]
    sessions = []
    for row in _sessions(rows, ("longest", "instructions", "calls", "delegated", "waits", "queued", "p50_wait_s", "first_ts")):
        instructions, waits = _int(row["instructions"]), _int(row["waits"])
        sessions.append({**row, "longest": _int(row["longest"]), "instructions": instructions, "calls": _int(row["calls"]),
                         "delegated": _int(row["delegated"]), "waits": waits, "queued": _int(row["queued"]),
                         "p50_wait_s": _cost(row["p50_wait_s"]) if waits else None, "first_ts": _cost(row["first_ts"]),
                         "single": instructions < 2})
    sessions.sort(key=lambda row: (-row["longest"], -row["calls"]))
    return {
        "tools": tools, "bins": bins,
        "bin_unit": meta.get("bin_unit") or None, "prompts_from": _cost(meta.get("prompts_from")),
        "summary": {
            # The tool the card leads with: the one with the most sessions of two or more instructions.
            "lead": measured[0]["tool"] if measured else None,
            "sessions": sum(tool["sessions"] for tool in tools),
            "multi_sessions": sum(tool["multi_sessions"] for tool in tools),
            "one_instruction": sum(tool["one_instruction"] for tool in tools),
            "not_reported": [tool["tool"] for tool in tools if not tool["reported"]],
        },
        "sessions": sessions,
    }


def _count(value: Any) -> int | None:
    return int(value) if isinstance(value, (int, float)) and not isinstance(value, bool) else None


def _total(values: list[int | None]) -> int | None:
    """The sum of the counts that are reported; None when none is."""
    found = [value for value in values if value is not None]
    return sum(found) if found else None


VERIFIED_SPLIT = ("commits", "passed", "unreported", "failed", "changed_after", "never_tested", "no_change", "unknown_change",
                  "not_recorded")
VERIFIED_SESSION_SPLIT = ("edit_sessions", "untested_sessions")


def verified_commits(rows: list[dict], order: list[dict] | None = None) -> dict:
    """Per tool: agent commits split by whether a test run saw their source changes; sessions that changed source untested.

    A commit is classified when the tool records the session's edits and its deciding change names a file. A tool's
    share of commits no test run saw (changed after the last test, or never tested) is over its classified commits, and
    only when at least half of its commits are classified: otherwise the tool is "not classified" and its commits are
    counted as unchecked. A tool that keeps no command text reports no commits (None), and a tool with no recorded exit
    code of 0 reports no passes; pass_tool says whether the tool can record one at all.

    Each tool's commit bar is split by repository (``repos``, every class count of it) and so is its bar of sessions that
    changed source files (``session_repos``: edit_sessions and untested_sessions).
    """
    tools = []
    for row in _of(rows, "tool"):
        tool = {"tool": row.get("tool"), **{name: _count(row.get(name)) for name in VERIFIED_COUNTS}}
        commits = tool["commits"]
        classified = None if commits is None else commits - _int(tool["not_recorded"]) - _int(tool["unknown_change"])
        checked = bool(classified) and _int(classified) * 2 >= _int(commits)
        unseen = None if commits is None else _int(tool["changed_after"]) + _int(tool["never_tested"])
        tool.update(classified=classified, unseen=unseen, checked=checked, pass_tool=tool["tool"] in VERIFIED_PASS_TOOLS,
                    unseen_share=_ratio(_n(unseen), _n(classified)) if checked else None,
                    own_unseen_share=_ratio(_n(tool["own_unseen"]), _n(classified)) if checked and tool["own_unseen"] is not None
                    else None,
                    unchecked=None if commits is None else commits - (_int(classified) if checked else 0))
        tools.append(tool)
    tools.sort(key=lambda tool: (-_n(tool["commits"]), str(tool["tool"])))
    splits = repo_splits(rows)
    commit_bars = [(tool, splits.get((str(tool["tool"] or ""), "commits"), [])) for tool in tools]
    session_bars = [(tool, splits.get((str(tool["tool"] or ""), "sessions"), [])) for tool in tools]
    commit_totals = reported_totals(commit_bars, VERIFIED_SPLIT)
    session_totals = reported_totals(session_bars, VERIFIED_SESSION_SPLIT)
    for (tool, found), (_tool, sessions_found) in zip(commit_bars, session_bars):
        attach_repos(tool, found, VERIFIED_SPLIT, order or [], commit_totals)
        tool["session_repos"] = attach_repos({measure: tool[measure] for measure in VERIFIED_SESSION_SPLIT}, sessions_found,
                                             VERIFIED_SESSION_SPLIT, order or [], session_totals)["repos"]
    counted = [tool for tool in tools if tool["commits"] is not None]
    pooled = [tool for tool in counted if tool["checked"]]
    classified = sum(_int(tool["classified"]) for tool in pooled)
    unseen = sum(_int(tool["unseen"]) for tool in pooled)
    own = _total([tool["own_unseen"] for tool in pooled])
    reporting = [tool for tool in counted if tool["untested_sessions"] is not None]
    sessions = []
    for row in _sessions(rows, ("commits", "untested", "never_tested", "own_unseen", "by_subagent", "last_commit")):
        sessions.append({**{key: value for key, value in row.items() if key != "untested"}, "unseen": _count(row["untested"])})
    sessions.sort(key=lambda row: (-_n(row["unseen"]), -_n(row["commits"])))
    return {
        "tools": tools,
        "summary": {
            "commits": _total([tool["commits"] for tool in tools]), "classified": classified if counted else None,
            "unseen": unseen if pooled else None, "unseen_share": _ratio(unseen, classified) if classified else None,
            "own_unseen": own, "own_unseen_share": _ratio(_n(own), classified) if classified and own is not None else None,
            "changed_after": sum(_int(tool["changed_after"]) for tool in pooled) if pooled else None,
            "never_tested": sum(_int(tool["never_tested"]) for tool in pooled) if pooled else None,
            "no_change": sum(_int(tool["no_change"]) for tool in pooled) if pooled else None,
            "failed": _total([tool["failed"] for tool in counted]), "passed": _total([tool["passed"] for tool in counted]),
            "unchecked": sum(_int(tool["unchecked"]) for tool in counted) if counted else None,
            "edit_sessions": sum(_int(tool["edit_sessions"]) for tool in reporting) if reporting else None,
            "untested_sessions": sum(_int(tool["untested_sessions"]) for tool in reporting) if reporting else None,
            "remote_commits": _total([tool["remote_commits"] for tool in tools]),
            "sessions_no_text": _total([tool["sessions_no_text"] for tool in tools]),
            "checked_tools": [tool["tool"] for tool in pooled],
            "not_reported": [tool["tool"] for tool in tools if tool["commits"] is None],
            "not_classified": [tool["tool"] for tool in counted if tool["commits"] and not tool["checked"]],
            "one_session": [tool["tool"] for tool in counted
                            if tool["commits"] and _n(tool["top_session_commits"]) * 2 > tool["commits"]],
        },
        "sessions": sessions,
    }


# The model report's thresholds: a failure share needs this many calls in this many sessions, a per-request
# figure this many requests, and a share of unknown shell outcomes this large makes the share a lower bound.
RATE_CALLS = 100
RATE_SESSIONS = 3
PER_REQUEST = 20
UNKNOWN_FLOOR = 0.05


def _per(total: Any, of: int) -> float | None:
    """A sum per counted request, when enough requests are counted to state one."""
    return _n(total) / of if of >= PER_REQUEST and isinstance(total, (int, float)) and not isinstance(total, bool) else None


def _calls(row: dict) -> dict:
    """The tool calls of a model or effort row: None throughout when the tool recorded none for it."""
    calls = row.get("calls")
    if calls is None:
        return {"calls": None, "failures": None, "refused": None, "exit_unknown": None, "call_sessions": None,
                "failure_share": None, "at_least": False}
    calls, failures, unknown = _int(calls), _int(row.get("failures")), _int(row.get("exit_unknown"))
    shown = calls >= RATE_CALLS and _int(row.get("call_sessions")) >= RATE_SESSIONS
    return {"calls": calls, "failures": failures, "refused": _int(row.get("refused")), "exit_unknown": unknown,
            "call_sessions": _int(row.get("call_sessions")), "failure_share": failures / calls if shown else None,
            "at_least": bool(shown and unknown / calls >= UNKNOWN_FLOOR)}


def _figures(row: dict) -> dict:
    """The per-request figures of a model or effort row; each is None when its source reports too little."""
    requests, priced = _int(row.get("requests")), _int(row.get("priced"))
    split, thinking, reasoning = _int(row.get("cache_reported")), _int(row.get("thinking_reported")), _int(row.get("reasoning_reported"))
    # Copilot in VS Code never reports cache writes: they count only over the requests of tools that do.
    write = _int(row.get("cache_write_reported"))
    return {
        "requests": requests, "sessions": _int(row.get("sessions")), "priced": priced,
        "cost_usd": _cost(row.get("cost_usd")) if priced else None,
        "cost_per_request": _per(row.get("cost_usd"), priced),
        "cache_reported": split, "cache_write_reported": write,
        "input_per_request": _per(row.get("input_tokens"), split),
        "cache_write_per_request": _per(row.get("cache_creation_tokens"), write),
        "cache_read_per_request": _per(row.get("cache_read_tokens"), split),
        # The view sums output tokens over every request, not only those that report the cache split.
        "output_per_request": _per(row.get("output_tokens"), requests),
        "unsplit_prompt_per_request": _per(row.get("unsplit_prompt_tokens"), requests - split),
        "thinking_reported": thinking,
        "p50_thinking_ms": _cost(row.get("p50_thinking_ms")) if thinking >= PER_REQUEST else None,
        "reasoning_reported": reasoning, "reasoning_per_request": _per(row.get("reasoning_tokens"), reasoning),
        "first_ts": _cost(row.get("first_ts")), "last_ts": _cost(row.get("last_ts")),
        **_calls(row),
    }


# The bars of a model, each with the sum it is made of and the count it is divided by: (bar, sum, count). A segment is
# the repository's part of the bar, its sum over the model's whole count, so the segments sum to the bar.
MODEL_PARTS = (
    ("requests", "requests", None),
    ("cost_per_request", "cost_usd", "priced"),
    ("failure_share", "failures", "calls"),
    ("input_per_request", "input_tokens", "cache_reported"),
    ("cache_write_per_request", "cache_creation_tokens", "cache_write_reported"),
    ("cache_read_per_request", "cache_read_tokens", "cache_reported"),
    ("unsplit_prompt_per_request", "unsplit_prompt_tokens", None),
    ("output_per_request", "output_tokens", "requests"),
)
MODEL_MEASURES = tuple(bar for bar, _sum, _count in MODEL_PARTS)


def _model_segments(model: dict, rows: list[dict]) -> list[dict]:
    """The model's split rows as parts of its bars (MODEL_PARTS); the requests without the cache split divide the
    whole prompt."""
    counts = {count: _n(model.get(count)) for _bar, _sum, count in MODEL_PARTS if count}
    counts["unsplit"] = _n(model.get("requests")) - _n(model.get("cache_reported"))
    parts = []
    for row in rows:
        part = {"repo": row.get("repo")}
        for bar, total, count in MODEL_PARTS:
            whole = counts["unsplit"] if bar == "unsplit_prompt_per_request" else counts[count] if count else 1.0
            part[bar] = _n(row.get(total)) / whole if whole else 0.0
        parts.append(part)
    return parts


def model_report(rows: list[dict], order: list[dict] | None = None) -> dict:
    """Per tool and model: requests, cost per priced request, tokens per request, thinking or reasoning, effort, and
    the failure share of the tool calls its requests asked for. Real work, not a controlled comparison.

    A figure a tool does not record is None; a failure share needs RATE_CALLS calls in RATE_SESSIONS sessions and is
    a lower bound ("at least") when UNKNOWN_FLOOR or more of the calls are shell commands with no known outcome.

    Each model's bars (MODEL_MEASURES) are split by repository (``repos``, see attach_repos): requests, and the part of
    each per-request figure and of the failure share that the repository's requests and calls make. Medians of thinking
    time and the figures per effort are not split.
    """
    efforts: dict[tuple, list[dict]] = {}
    for row in _of(rows, "effort"):
        efforts.setdefault((row.get("tool"), row.get("model")), []).append({"effort": row.get("effort"), **_figures(row)})
    failing: dict[tuple, list[dict]] = {}
    for row in _of(rows, "failing"):
        failing.setdefault((row.get("tool"), row.get("model")), []).append(
            {"tool_name": row.get("tool_name"), "kind": row.get("detail_kind") or "", "detail": row.get("detail") or "",
             "failures": _int(row.get("failures"))})
    models: dict[str, list[dict]] = {}
    for row in _of(rows, "model"):
        key = (row.get("tool"), row.get("model"))
        figures = _figures(row)
        names = sorted(failing.get(key, []), key=lambda item: (-item["failures"], str(item["tool_name"]), item["detail"]))
        models.setdefault(str(row.get("tool")), []).append({
            "tool": row.get("tool"), "model": row.get("model"), **figures,
            "recorded_sessions": _int(row.get("recorded_sessions")),
            "helper": figures["calls"] == 0 and figures["requests"] <= 2 * max(figures["sessions"], 1),
            "failing": [{**item, "share": _ratio(item["failures"], _n(figures["failures"]))} for item in names[:3]],
            "efforts": sorted(efforts.get(key, []), key=lambda item: (-item["requests"], str(item["effort"]))),
        })
    tools = []
    for row in _of(rows, "tool"):
        tool = str(row.get("tool"))
        requests, recorded = _int(row.get("requests")), row.get("calls") is not None
        tools.append({
            "tool": tool, "requests": requests, "sessions": _int(row.get("sessions")),
            "no_model": _int(row.get("no_model")), "priced": _int(row.get("priced")),
            "cache_reported": _int(row.get("cache_reported")), "cache_write_reported": _int(row.get("cache_write_reported")),
            "effort_reported": _int(row.get("effort_reported")),
            "thinking_reported": _int(row.get("thinking_reported")), "reasoning_reported": _int(row.get("reasoning_reported")),
            "recorded_sessions": _int(row.get("recorded_sessions")), "recorded_calls": _int(row.get("recorded_calls")),
            "calls": _int(row.get("calls")) if recorded else None, "failures": _int(row.get("failures")) if recorded else None,
            "refused": _int(row.get("refused")) if recorded else None,
            "exit_unknown": _int(row.get("exit_unknown")) if recorded else None,
            "unattributed": _int(row.get("unattributed")) if recorded else None,
            "call_sessions": _int(row.get("call_sessions")), "call_only_sessions": _int(row.get("call_only_sessions")),
            "store_calls": _int(row.get("store_calls")), "store_sessions": _int(row.get("store_sessions")),
            "unsplit_calls": _int(row.get("unsplit_calls")), "unsplit_sessions": _int(row.get("unsplit_sessions")),
            "models": sorted(models.pop(tool, []), key=lambda item: (-item["requests"], str(item["model"]))),
        })
    # A model row whose tool row is missing (the row limit) still shows, under a tool with no totals of its own.
    for tool, rest in models.items():
        tools.append({"tool": tool, "requests": sum(item["requests"] for item in rest), "models": rest})
    tools.sort(key=lambda item: (-_n(item.get("requests")), str(item["tool"])))
    splits = repo_splits(rows)
    # The models of every tool cover every request with a model: a repository's own total of requests is their sum.
    totals = repo_totals([row for found in splits.values() for row in found], MODEL_MEASURES)
    for tool in tools:
        for model in tool["models"]:
            mine = splits.get((str(model["tool"] or ""), str(model["model"] or "")), [])
            attach_repos(model, _model_segments(model, mine), MODEL_MEASURES, order or [], totals)
    not_reported = {
        "cost": [tool["tool"] for tool in tools if "priced" in tool and not tool["priced"]],
        "token_split": [tool["tool"] for tool in tools if "cache_reported" in tool and not tool["cache_reported"]],
        "cache_write": [tool["tool"] for tool in tools
                        if tool.get("cache_reported") and "cache_write_reported" in tool and not tool["cache_write_reported"]],
        "thinking": [tool["tool"] for tool in tools if "thinking_reported" in tool and not tool["thinking_reported"]],
        "reasoning": [tool["tool"] for tool in tools if "reasoning_reported" in tool and not tool["reasoning_reported"]],
        "effort": [tool["tool"] for tool in tools if "effort_reported" in tool and not tool["effort_reported"]],
        "model": [tool["tool"] for tool in tools if tool.get("requests") and tool.get("no_model") == tool["requests"]],
        "calls": [tool["tool"] for tool in tools if "calls" in tool and tool["calls"] is None],
    }
    sessions = []
    for row in _sessions(rows, ("model", "models", "requests", "priced", "cost_usd", "calls", "failures", "refused")):
        priced = _int(row.pop("priced"))
        sessions.append({**row, "model": row["model"] or None, "models": _int(row["models"]), "requests": _int(row["requests"]),
                         "calls": _int(row["calls"]), "failures": _int(row["failures"]), "refused": _int(row["refused"]),
                         "cost_usd": _cost(row["cost_usd"]) if priced else None})
    sessions.sort(key=lambda row: (str(row["tool"]), -row["failures"], -row["calls"]))
    return {"tools": tools, "summary": {"lead": _model_lead(tools), "not_reported": not_reported}, "sessions": sessions}


def _model_lead(tools: list[dict]) -> dict | None:
    """The busiest tool with a model of PER_REQUEST priced requests: its dearest and cheapest such models by cost per
    priced request, or the one; with none priced anywhere, the busiest tool's requests. A helper model (a title or
    summary model: few requests per session, no tool call) is not compared."""
    for tool in tools:
        priced = sorted((model for model in tool["models"] if model["cost_per_request"] is not None and not model["helper"]),
                        key=lambda model: -model["cost_per_request"])
        if priced:
            high, low = priced[0], priced[-1]
            return {"kind": "ratio" if len(priced) > 1 else "cost", "tool": tool["tool"], "high": high, "low": low,
                    "ratio": high["cost_per_request"] / low["cost_per_request"] if len(priced) > 1 else None}
    busiest = tools[0] if tools and tools[0].get("requests") else None
    return {"kind": "requests", "tool": busiest["tool"], "requests": busiest["requests"]} if busiest else None


SHAPES: dict[str, Callable[..., dict]] = {
    "pause": pause_tax, "carry": context_carry, "subagents": subagents, "failures": after_failure, "rereads": rereads,
    "time": time_split, "context": context_weight, "orientation": orientation, "fixed": fixed_context,
    "problems": problem_sessions,
    "autonomy": work_per_instruction,
    "verified": verified_commits,
    "models": model_report,
    **insights_work.SHAPES,
    "flows": insights_flows.flows,
    "skills": insights_flows.skills,
    "mcp": insights_flows.mcp,
    "kql": insights_flows.kql,
}
# Each view is named literally where it is read, so the history paging guard can check that it is bounded.
READS: dict[str, Callable[[HistoryScope, dict], list[dict]]] = {
    "pause": lambda history, params: history.read("insights.pause_tax", limit=ROW_LIMIT, **params),
    "carry": lambda history, params: history.read("insights.context_carry", limit=ROW_LIMIT, **params),
    "subagents": lambda history, params: history.read("insights.subagents", limit=ROW_LIMIT, **params),
    "failures": lambda history, params: history.read("insights.after_failure", limit=ROW_LIMIT, **params),
    "rereads": lambda history, params: history.read("insights.rereads", limit=ROW_LIMIT, **params),
    "time": lambda history, params: history.read("insights.time_split", limit=ROW_LIMIT, **params),
    "context": lambda history, params: history.read("insights.context_weight", limit=ROW_LIMIT, **params),
    "orientation": lambda history, params: history.read("insights.orientation", limit=ROW_LIMIT, **params),
    "fixed": lambda history, params: history.read("insights.fixed_context", limit=ROW_LIMIT, **params),
    "problems": lambda history, params: history.read("insights.problem_sessions", limit=ROW_LIMIT, **params),
    "autonomy": lambda history, params: history.read("insights.work_per_instruction", limit=ROW_LIMIT, **params),
    "verified": lambda history, params: history.read("insights.verified_commits", limit=ROW_LIMIT, **params),
    "models": lambda history, params: history.read("insights.model_report", limit=ROW_LIMIT, **params),
    **insights_work.READS,
    "flows": lambda history, params: history.read("insights.flows", limit=ROW_LIMIT, **params),
    "skills": lambda history, params: history.read("insights.skills", limit=ROW_LIMIT, **params),
    "mcp": lambda history, params: history.read("insights.mcp", limit=ROW_LIMIT, **params),
    "kql": lambda history, params: history.read("insights.kql", limit=ROW_LIMIT, **params),
}


# The most session ids passed to a card's view (the reader's largest page); past it the view computes them itself.
SCOPE_SESSIONS = 20_000


def session_scope(filters: Filters) -> dict:
    """The sessions the page's coding tool and model filters choose, as the reader takes them: the sessions of the
    chosen tools (none chosen: no session), and the sessions that made a request with the chosen model in the period."""
    params: dict = {}
    if filters.tools is not None:
        params[TOOLS_PARAMETER] = stored_ids_for(filters.tools)
    if filters.model and filters.model != "all":
        params[MODELS_PARAMETER] = [canonical_model_id(filters.model)]
    return params


def chosen_sessions(history: HistoryScope, params: dict, scope: dict) -> dict:
    """The reader parameters that narrow a card to the sessions *scope* chooses.

    Their ids, read first by queries of their own (cached, so the cards of one screen share them) and passed to the
    card's view. When the ids are too many to pass, *scope* itself: the view then computes them, at a higher cost.
    """
    if not scope:
        return {}
    reader = history.require_reader()
    node = node_scope(history.node)
    chosen: set[tuple[str, str]] | None = None
    if TOOLS_PARAMETER in scope:
        chosen = set()
        if scope[TOOLS_PARAMETER]:
            found = reader.read("insights.tool_sessions", {**node, "requested_tools": scope[TOOLS_PARAMETER], "limit": SCOPE_SESSIONS})
            if found.truncated:
                return scope
            chosen = {(row["node_id"], row["session_id"]) for row in found.rows}
    if MODELS_PARAMETER in scope and chosen != set():
        found = reader.read("insights.model_sessions", {**node, "since": params["since"], "until": params["until"],
                                                         "requested_models": scope[MODELS_PARAMETER], "limit": SCOPE_SESSIONS})
        if found.truncated:
            return scope
        by_model = {(row["node_id"], row["session_id"]) for row in found.rows}
        chosen = by_model if chosen is None else chosen & by_model
    return {SESSIONS_PARAMETER: [f"{len(n)}:{n}{s}" for n, s in sorted(chosen or ())]}


# Each card's answer reads months of rows (15 to 90 s under load): it is reused per card and parameters
# (reused_answers.py), fresh for 45 s, then returned at once while one read in the background refreshes it, and never
# older than 10 min. The answer's generated_at says when it was read.
ANSWERS = ReusedAnswers("insights")


def insight(card: str, filters: Filters, now: float | None = None, *, history: HistoryScope,
            answers: ReusedAnswers | None = None) -> tuple[int, dict]:
    """One card: its figures for the board's period, the sessions to open, and the KQL that produced them."""
    if card not in CARDS:
        return 404, {"error": "No such insight"}
    now = time.time() if now is None else now
    projects = tuple(sorted({project_key(p) for p in resolve(history, filters.projects, filters.repos)}))
    history = scoped(history, projects)
    # The work cards take the page's coding tool and model filters in their own views; every other card is read for
    # the sessions the two filters choose (stores/kusto/session_scope.py), and its repository order with it.
    own = insights_work.PARAMS.get(card)
    scope = {} if own else session_scope(filters)
    params = {"since": filters.since, "until": filters.until, **(own(filters) if own else {})}
    key = (history.reader, history.node, history.qualified, projects, card,
           json.dumps({**params, **scope}, sort_keys=True, default=str))
    return 200, (answers or ANSWERS).answer(key, lambda: _answer(card, filters, now, history, params, scope), now)


def _answer(card: str, filters: Filters, now: float, history: HistoryScope, params: dict, scope: dict) -> dict:
    view = CARDS[card]
    # Work cards filter their own facts, but their separate repository ranking needs the same cohort.
    cohort = chosen_sessions(history, params, scope if card not in insights_work.PARAMS else session_scope(filters))
    narrowed = {**params, **cohort} if card not in insights_work.PARAMS else params
    rows = READS[card](history, narrowed)
    meta = next(iter(_of(rows, "meta")), {})
    node = {} if history.node is None else {"all_nodes": False, "requested_node": history.node}
    repos = repo_order(history, {**params, **cohort})
    shape = SHAPES[card](rows, repos["repo_order"]) if card in REPO_SPLIT_CARDS else SHAPES[card](rows)
    shape = session_names(history, shape)
    return {
        "card": card, "view": view, **repos,
        "range": {"since": filters.since, "until": filters.until},
        "data_range": {"first_ts": meta.get("first_ts"), "last_ts": meta.get("last_ts")},
        "computed_at": _cost(meta.get("computed_at")) or now,
        **shape,
        # The cards name a tool as the board does; the board's own labels are not loaded on this screen.
        "tool_labels": {tool: _label(tool) for tool in sorted({str(row.get("tool") or "") for row in rows} - {""})},
        # The shown text computes the chosen sessions itself: one query that gives the same rows (session_scope.py).
        "query": query_block(history, view, {**params, **scope, **node, "limit": ROW_LIMIT}),
    }
