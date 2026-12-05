# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""Build the board history projection from recorded activity and local runtime evidence."""

from __future__ import annotations

import bisect
import json
import logging
import math
import os
import re
import threading
import time
from collections import defaultdict
from collections.abc import Iterable
from concurrent.futures import Future
from dataclasses import dataclass, replace
from datetime import datetime, timedelta
from pathlib import Path, PureWindowsPath
from typing import Any

from .. import session_lifecycle
from ..data.model_pricing import canonical_model_id, request_cost_usd, resolve_pricing
from ..data.model_vendor import model_vendor
from ..data.provenance import CACHE_NOT_REPORTED, NO_LIST_PRICE
from ..ingesters._common import project_key, project_root
from ..ingesters.session_titles import title_text
from ..tool_scope import is_unattributed, stored_ids_for
from . import subagents
from .analytics import _day_span, _span_outside
from .board_filters import SPARK_POINTS, Filters
from .history_scope import identity, identity_parts
from .history_scope import label as node_label
from .projection_utils import (
    AGENT_SEPARATOR,
    MAX_LIST_ROWS,
    STORED_TITLE_CHARS,
    TITLE_CHARS,
    _as_number,
    _basename,
    _display_folder,
    _is_reported_history,
    _label,
    _ms,
    _names_another_machine,
    _one_line,
    _percentile,
    _proc_field,
    _ratio,
    _session_uuid,
    _short,
    _usd,
    agent_address,
    detail_rows,
    is_server_tool,
    known_mcp_servers,
    mask_secrets,
    mcp_server_of,
)
from .projections.history import (
    HistoryScope,
    capture_mode,
    exact_values,
    node_scope,
    project_usage,
)
from .runtime_health import _self_section
from .shell_program import is_test_run, run_label
from .skill_inventory import _skill_file

logger = logging.getLogger(__name__)


ACTIVE_WINDOW_S = 900.0


MAX_AGENT_ROWS = 200


MAX_PROMPTS = 100


MAX_LOOP_ROWS = 50


MAX_AGENT_IDS = 50


PROMPT_PREVIEW_CHARS = 240


ACTIVE_STATUSES = ("running", "looping", "waiting")


# Idle: the process is alive or the session is recent, but its turn ended and nothing runs.
LIVE_STATUSES = (*ACTIVE_STATUSES, "idle")


_TURN_ENDED_REASONS = ("end_turn", "stop", "stop_sequence")


IDLE_AFTER_S = 120.0


# The agents list groups rows by status, so a row moves only when its group changes.
STATUS_GROUP = {"running": 0, "looping": 0, "waiting": 1, "idle": 1, "ended": 2, "failed": 2}


MAX_TURN_SAMPLE = 500


MEMO_MAX_KEYS = 8


FACTS_TTL_S = 60.0


# The row limit of one read of call rows. Each further page runs the whole query again.
ACTIVITY_PAGE_ROWS = 100_000


DISK_TTL_S = 60.0


MAX_PROMPT_PROJECTS = 50


MAX_PROMPT_DIR_ENTRIES = 200


MAX_PROMPT_DEPTH = 4


MAX_PROMPT_FILES_PER_ROOT = 500


# Folders below a project or a parent folder of it: (folder, file suffix, tool). Copilot reads
# .github/prompts; Claude Code merged its commands into skills but still reads .claude/commands.
PROMPT_DIRS = (
    (".github/prompts", ".prompt.md", "copilot-vscode"),
    (".claude/commands", ".md", "claude-code"),
    (".cursor/commands", ".md", "cursor"),
    (".windsurf/workflows", ".md", "windsurf"),
)


# Folders in the home folder that hold prompt files for every project.
USER_PROMPT_DIRS = (
    (".claude/commands", ".md"),
)


# Which requests fields a tool does not report at all, so that a 0 means unknown.
_NO_CACHE_WRITE = frozenset({"copilot-vscode"})


_NO_TTFT = frozenset({"claude-code"})


# Processes that serve an app or a tool, and are never an agent at work by themselves.
_SUPPORT_PROCESS_TYPES = frozenset({"helper", "mcp-server", "daemon", "app"})


# A process that an agent started, such as an MCP server. It belongs to that agent and is never one.
_STARTED_BY_AGENT_TYPES = frozenset({"child", "browser", "mcp-server"})


_cost_rates: dict[str, Any] = {}


def _rates_for(model: str):
    if model not in _cost_rates:
        _cost_rates[model] = resolve_pricing(model)[1]
    return _cost_rates[model]


def _list_cost(model: str, i: float, o: float, cr: float, cw: float, ts: float) -> tuple[float | None, float | None]:
    """List-price USD and the amount cache reads saved, for summed token classes."""
    pricing = _rates_for(model)
    if pricing is None:
        return None, None
    rates = pricing.at(ts, 0)
    read_rate = rates.input_per_m if rates.cache_read_per_m is None else rates.cache_read_per_m
    return rates.cost_usd(i, o, cr, cw), cr * (rates.input_per_m - read_rate) / 1e6


def _largest_key(values: dict[str, int] | None) -> str | None:
    """The named key with the largest value."""
    named = [(value, key) for key, value in (values or {}).items() if key]
    return max(named)[1] if named else None


def _process_start(pid: int) -> float:
    """When a process began, or zero when that is not known."""
    try:
        import psutil
    except ImportError:
        return 0.0
    try:
        return float(psutil.Process(pid).create_time())
    except (psutil.Error, OSError, ValueError):
        return 0.0


def _earlier_start(first_seen: float, pid: Any) -> float:
    """The monitor first sees a process when it starts itself, so ask when the process began."""
    began = _process_start(pid) if isinstance(pid, int) and pid > 0 else 0.0
    return min(first_seen, began) if began and first_seen else (began or first_seen)


def _cost_of(
    stored: float | None, model: str, i: float, o: float, cr: float, cw: float, ts: float, known: bool | None = True
) -> float | None:
    """The cost stored per call, which knows the cache tier and speed, or else list price.

    *known* False (a view's ``cost_known``): the calls were stored with no cost because none can be
    known, so they have none here either, never a list price of tokens whose split is not reported.
    """
    if known is False:
        return None
    return stored if stored else _list_cost(model, i, o, cr, cw, ts)[0]


def _long_threshold(model: str) -> int:
    pricing = _rates_for(model)
    return pricing.long_threshold if pricing is not None else 0


_COMMAND_TOOL_RE = re.compile(r"(?i)bash|shell|terminal|powershell|exec_?command|run_?command|execute_?command")


# Copilot CLI's tool that creates a file is named just "create".
_EDIT_TOOL_RE = re.compile(r"(?i)edit|write|patch|replace|create_?file|insert|^create$")
# Names the rule above matches that edit no file: Copilot CLI's calls that talk to a background agent
# (write_agent, read_agent, list_agents) or write to a running shell's input (write_bash, write_powershell,
# Codex's write_stdin), and Claude Code's TodoWrite, which writes its to-do list.
_NOT_EDIT_TOOL_RE = re.compile(r"(?i)_agents?$|^write_(?:bash|powershell|stdin)$|^todo_?write$")


_PIPED_TO_FILTER_RE = re.compile(r"\|\s*(?:tail|head|grep|tee|sed|awk|cut|sort|uniq|wc|less|cat)\b")


def is_test_command(target: str | None) -> bool:
    """True when the program the command runs first is a test runner (shell_program.is_test_run).

    The board, the session detail and the UI read a command by the same rule (drawer/shellCommand.ts):
    ``sed ... && pytest`` first runs sed; ``grep pytest log`` and ``cat pytest.ini`` run no runner.
    """
    return is_test_run(target)


def is_command_tool(name: str | None) -> bool:
    return bool(name and _COMMAND_TOOL_RE.search(name)) and not is_server_tool(name)


def is_edit_tool(name: str | None) -> bool:
    return (bool(name and _EDIT_TOOL_RE.search(name)) and not _NOT_EDIT_TOOL_RE.search(name or "")
            and not is_server_tool(name))


def _test_failed(is_error: int, exit_code: int | None) -> bool:
    """A test run passed when is_error is 0 and exit_code is 0 or null."""
    return bool(is_error) or exit_code not in (0, None)


@dataclass(slots=True)
class _Call:
    ts: float
    name: str
    target: str
    is_error: int
    exit_code: int | None
    input: str = ""


def _loop_candidates(failures: Iterable[tuple], failed_tests: Iterable[tuple]) -> set[str]:
    """The sessions whose calls are searched for loops: an agent's call (name and target) failed three times, or three
    of an agent's test runs failed. *failures*: (session, agent, name, target) of each failed call but permission rows;
    *failed_tests*: (session, agent) of each failed test run."""
    repeats: dict[tuple, int] = defaultdict(int)
    for key in failures:
        repeats[key] += 1
    failing: dict[tuple, int] = defaultdict(int)
    for key in failed_tests:
        failing[key] += 1
    return {key[0] for key, n in repeats.items() if n >= 3} | {key[0] for key, n in failing.items() if n >= 3}


def find_loops(calls: list[_Call]) -> list[dict]:
    """Loops in the ordered calls of one agent.

    Three or more repeats in a row of the same failing call and target, or of an
    edit then a failing test run. ``at_end`` says the loop reached the last call.
    """
    last = len(calls) - 1
    found: list[dict] = []
    by_key: dict[tuple[str, float], dict] = {}

    def close(first: int, end: int, repeats: int, pattern: str) -> None:
        if repeats >= 3:
            since_ts = calls[first].ts
            until_ts = calls[end].ts
            at_end = end == last
            key = (pattern, since_ts)
            existing = by_key.get(key)
            if existing is not None:
                existing["repeats"] += repeats
                existing["until_ts"] = max(existing["until_ts"], until_ts)
                existing["at_end"] = existing["at_end"] or at_end
                return
            entry = {
                "pattern": pattern,
                "repeats": repeats,
                "since_ts": since_ts,
                "until_ts": until_ts,
                "at_end": at_end,
            }
            by_key[key] = entry
            found.append(entry)

    def is_test(call: _Call) -> bool:
        return is_command_tool(call.name) and is_test_command(call.target)

    def fails(call: _Call) -> bool:
        return _test_failed(call.is_error, call.exit_code) if is_test(call) else bool(call.is_error)

    # The same failing call and target.
    i = 0
    while i <= last:
        call = calls[i]
        if not fails(call):
            i += 1
            continue
        j = i
        while j < last and fails(calls[j + 1]) and (calls[j + 1].name, calls[j + 1].target, calls[j + 1].input) == (call.name, call.target, call.input):
            j += 1
        close(i, j, j - i + 1, f"{call.name} {_one_line(call.target, 120)} fails".replace("  ", " "))
        i = j + 1

    # An edit, then a failing test run.
    first = None
    repeats = 0
    end = 0
    command = ""
    i = 0
    while i <= last:
        if not is_edit_tool(calls[i].name):
            if repeats:
                close(first, end, repeats, f"edit, then {command} fails")
            first, repeats = None, 0
            i += 1
            continue
        j = i
        while j < last and is_edit_tool(calls[j + 1].name):
            j += 1
        after = calls[j + 1] if j < last else None
        if after is not None and is_test(after) and fails(after):
            first = i if first is None else first
            repeats += 1
            end = j + 1
            command = _one_line(after.target, 120)
            i = j + 2
        else:
            if repeats:
                close(first, end, repeats, f"edit, then {command} fails")
            first, repeats = None, 0
            i = j + 1
    if repeats:
        close(first, end, repeats, f"edit, then {command} fails")
    return found


class _Usage:
    __slots__ = ("calls", "input", "output", "cache_read", "cache_write", "cost", "saved", "errors", "unknown")

    def __init__(self) -> None:
        self.calls = self.input = self.output = self.cache_read = self.cache_write = self.errors = 0
        self.cost: float | None = None
        self.saved: float | None = None
        self.unknown = 0  # tokens of calls whose cost cannot be known (the cost leaves them out)

    def add(self, cell: _Cell) -> None:
        self.calls += cell.n
        self.input += cell.i
        self.output += cell.o
        self.cache_read += cell.cr
        self.cache_write += cell.cw
        self.errors += cell.errs
        if not cell.cost_known:
            self.unknown += cell.i + cell.o + cell.cr + cell.cw
        if cell.cost is not None:
            self.cost = (self.cost or 0.0) + cell.cost
            self.saved = (self.saved or 0.0) + (cell.saved or 0.0)

    @property
    def tokens(self) -> int:
        return self.input + self.output + self.cache_read + self.cache_write

    @property
    def cached_share(self) -> float | None:
        return _ratio(self.cache_read, self.input + self.cache_read + self.cache_write)


@dataclass(slots=True)
class _Cell:
    """One row of the usage cube: requests of an agent and model in one step of the time grid."""

    sid: str
    aid: str
    model: str
    g: int
    tool: str
    project: str
    n: int
    i: int
    o: int
    cr: int
    cw: int
    errs: int
    min_ts: float
    max_ts: float
    last_err_ts: float | None
    timed: int = 0
    longest: float = 0.0
    timed_first: int = 0
    longest_first: float = 0.0
    stored_cost: float = 0.0
    estimated: bool = False
    user: int = 0
    tools_fallback: int = 0
    cost: float | None = None
    saved: float | None = None
    b: int = 0
    s: int = 0
    # The model id as the tool reported and the store keeps it; ``model`` is its canonical id.
    reported: str = ""
    # False: the calls were stored with no cost because none can be known (CACHE_NOT_REPORTED).
    cost_known: bool = True
    node: str = "legacy"


@dataclass(slots=True)
class _ToolAgg:
    """Tool calls of one agent: a row of the aggregate over tool_invocations."""

    n: int = 0
    errs: int = 0
    asked: int = 0
    denied: int = 0
    pending: int = 0
    min_ts: float = 0.0
    max_ts: float = 0.0
    last_err_ts: float | None = None
    tool: str = ""
    project: str = ""


class _ToolsWith:
    """The tools that report one kind of row (a fact of ``board.activity_facts``), as a set to test against.

    *shown(tool)* says whether the board's own rows show that kind for the tool; when they do not, the store's
    facts decide (*facts()*, read once)."""

    def __init__(self, kind: str, facts: Any, shown: Any) -> None:
        self._kind, self._facts, self._shown = kind, facts, shown

    def __contains__(self, tool: object) -> bool:
        return isinstance(tool, str) and (self._shown(tool) or self._kind in self._facts().get(tool, ()))

    def __rand__(self, tools: Iterable[str]) -> set[str]:
        return {tool for tool in tools if tool in self}

    __and__ = __rand__


class _Board:
    """One computation of the board for one set of filters."""

    def __init__(
        self,
        conn: Any,
        filters: Filters,
        now: float,
        snapshot: Any = None,
        only_session: str | None = None,
        facts: dict[str, set[str]] | None = None,
        history: HistoryScope | None = None,
    ) -> None:
        self.conn = conn
        self.f = filters
        self.now = now
        self.snapshot = snapshot
        self.only_session = only_session
        self.history = history or HistoryScope.local(None)
        self.narrowed = filters.narrowed or only_session is not None
        self.b_of = [g * filters.buckets // filters.grid for g in range(filters.grid)]
        self.s_of = [g * SPARK_POINTS // filters.grid for g in range(filters.grid)]
        self.failure_rows: list[tuple] = []
        self.live_sessions: list[dict] = list(getattr(snapshot, "sessions", None) or [])
        self.cells: list[_Cell] = []
        self.tool_agg: dict[tuple[str, str], _ToolAgg] = {}
        self.prompt_agg: dict[tuple[str, str], int] = {}
        self.prompt_rows: list[tuple] = []
        # The main agents' prompts' estimated tokens: (session id, project, tokens, prompts sized by their cut text).
        self.prompt_token_rows: list[tuple[str, str, int, int]] = []
        self.meta: dict[str, dict] = {}
        # Subagents by (session id, agent key): an agent id is unique only within its session.
        self.sub_rows: dict[tuple[str, str], dict] = {}
        self.spawns: list[dict] = []
        self.spawn_of: dict[tuple[str, str], dict] = {}
        self.sub_lifecycle: dict[tuple[str, str], tuple[str, str]] = {}
        self.sub_last_line: dict[tuple[str, str], float | None] = {}
        self.session_tool: dict[str, str] = {}
        self.session_project: dict[str, str] = {}
        self.live_by_sid: dict[str, dict] = {}
        self.placeholders: list[dict] = []
        self.pid_cpu: dict[int, float] = {}
        self.pid_memory: dict[int, float] | None = None
        self.test_rows: list[tuple] = []
        # Pending confirmations, one row per call; every confirmation value, counted per session.
        self.confirm_rows: list[tuple] = []
        self.confirm_counts: list[tuple] = []
        # Set by load(own_loops=True): the confirmation counts are read when first needed (_confirm_counts_of), and
        # the sessions whose call stream (_load_own_loops) shows a confirmation value need none.
        self._lazy_confirm_counts = False
        self._stream_confirms: set[str] = set()
        self.loops: list[dict] = []
        self.status: dict[str, str] = {}
        self.sub_status: dict[tuple[str, str], str] = {}
        self.lifecycle: dict[str, session_lifecycle.SessionStatus] = {}
        self.process_status: dict[str, session_lifecycle.SessionStatus] = {}
        self.scope: set[str] = set()
        self._prefetched: dict[str, list[dict]] = {}
        # Optional reads that failed, by name (``_OPTIONAL_READS``), with the reason. Only an
        # optional board (``load(optional=True)``) lets them fail alone.
        self.optional = False
        self.unread: dict[str, str] = {}
        # How each shown row was named; rows named by several readers at once keep their own entries.
        self.name_meta: dict[tuple[str, str], dict] = {}
        # Set for a board that shows only main agents' rows, which count their subagents by status: it reads the
        # subagents' states (board.agent_states), not what names them (their tasks and spawning calls).
        self.subagent_states_only = False
        self.use_facts(facts or {})

    def use_facts(self, facts: dict[str, set[str]]) -> None:
        """Which tools report tool calls, confirmations and prompts at all: a 0 of such a tool is known, else None."""
        self.facts = facts
        self.tools_with_calls = {tool for tool, kinds in facts.items() if "tool_calls" in kinds}
        self.tools_with_confirms = {tool for tool, kinds in facts.items() if "confirms" in kinds}
        self.tools_with_prompts = {tool for tool, kinds in facts.items() if "prompts" in kinds}

    def use_facts_when_needed(self, facts: Any) -> None:
        """The facts of ``use_facts``, decided by the board's own rows first; *facts()* is called only for a tool they
        do not decide. A tool with a tool call, a confirmation or a prompt in view reports that kind of row at all, so
        a board whose sessions show each kind never reads the store's facts (a read of the whole store)."""
        def asked() -> dict[str, set[str]]:
            if self._facts_read is None:
                self._facts_read = facts()
            return self._facts_read

        self._facts_read: dict[str, set[str]] | None = None
        self.tools_with_calls = _ToolsWith("tool_calls", asked, lambda tool: any(
            a.n > 0 and a.tool == tool for a in self.tool_agg.values()))
        self.tools_with_confirms = _ToolsWith("confirms", asked, lambda tool: any(
            a.asked > 0 and a.tool == tool for a in self.tool_agg.values()) or any(
            # A call of a session's stream with a confirmation value is a call its confirmation counts count.
            self.session_tool.get(sid) == tool for sid in self._stream_confirms) or any(
            calls > 0 and self.session_tool.get(sid) == tool
            for sid, _name, _value, calls, _waits in self._confirm_counts_of()))
        self.tools_with_prompts = _ToolsWith("prompts", asked, lambda tool: any(
            n > 0 and row_tool == tool for _sid, _aid, _b, _s, n, row_tool, _project in self.prompt_rows))

    def _bucket_of(self, ts: float) -> int:
        return max(0, min(self.f.buckets - 1, int((ts - self.f.since) / self.f.bucket_s)))

    def _spark_of(self, ts: float) -> int:
        return max(0, min(SPARK_POINTS - 1, int((ts - self.f.since) / self.f.spark_s)))

    def _history_window(self, view: str, *, grid: bool = False, **params) -> list[dict]:
        keep = params.pop("_prefetch", False)
        key = self._window_key(view, grid, params)
        if not keep and (rows := self._prefetched.pop(key, None)) is not None:
            return rows
        if grid:
            params["grid"] = self.f.grid
        rows = self.history.read(view, sid=self.only_session or "", since=self.f.since, until=self.f.until, **params)
        if keep:
            self._prefetched[key] = rows
        return rows

    def _prefetch(self, reads: list[tuple[str, dict]]) -> None:
        """Read these windows side by side. The loaders then take each result once.

        A read named in ``_OPTIONAL_READS`` may fail alone when the board is *optional*: its
        name and reason go to ``unread`` and the fields that need it are left out.
        """
        _gather(self.conn, [lambda v=view, p=params: self._optional(
            _read_name(v, p), lambda: self._history_window(v, _prefetch=True, **p)) for view, params in reads])

    def _prefetch_counted(self, counted: dict[str, tuple[str, dict]]) -> None:
        """Read the call rows of *counted* kinds ("failures", "pending") that the prefetched call totals count.

        tools.agent_totals counts, in the same window and by the same rules as tools.activity_rows, the failed
        calls (``failures``: no permission row) and the pending ones (``pending``). A kind it counts none of has
        no rows, and is not read."""
        totals = self._prefetched[self._window_key("tools.agent_totals", False, {})]
        reads = []
        for kind, (view, params) in counted.items():
            if any(row[kind] for row in totals):
                reads.append((view, params))
            else:
                self._prefetched[self._window_key(view, False, params)] = []
        if reads:
            self._prefetch(reads)

    @staticmethod
    def _window_key(view: str, grid: bool, params: dict) -> str:
        return json.dumps([view, grid, params], sort_keys=True, default=str)

    def _optional(self, name: str | None, call: Any) -> Any:
        """*call*'s result; a store failure of an optional read is recorded in ``unread`` instead."""
        if not self.optional or name is None:
            return call()
        from ..stores.base import StoreError
        from ..stores.kusto.client import query_memory_error

        try:
            return call()
        except StoreError as exc:
            if query_memory_error(exc):
                raise  # _gather runs it once more, alone
            self.unread[name] = str(exc) or type(exc).__name__
            return None

    def _history_series(self, view: str, **params) -> list[dict]:
        if not self.scope:
            return []
        return self.history.read(view, since=self.f.since, until=self.f.until, grid=self.f.grid,
                                 session_keys=self.history.keys(self.scope), **params)

    # ── Loading ────────────────────────────────────────────────

    # The agent detail's board reads its own fallback rows and no confirmation rows.
    _prefetch_fallback = True
    _reads_confirms = True

    def load(self, counts_only: bool = False, *, charts_only: bool = False, optional: bool = False,
             own_loops: bool = False) -> _Board:
        """Read the window, then apply the filters.

        *counts_only* leaves out the test runs, failures and loops: they change a row's
        status, never its tokens, cost, tool calls or prompts. *charts_only* leaves out
        the confirmation rows, and the loops unless a status filter needs them: no chart
        shows them.

        *own_loops*, for the board of one session (an agent detail, which shows rows, not the
        board's sections): the test runs, failures and confirmation counts are not read. Of them
        the rows use only the loops, which come from the session's call stream (``_load_own_loops``),
        and whether the session's tool asks for confirmations, which its call totals show and the
        confirmation counts decide only when they do not (``_confirm_counts_of``).

        *optional* lets the reads of ``_OPTIONAL_READS`` fail alone (``unread``); the
        fields that need a failed read are named by ``unread_fields``. A status filter
        needs the loops, so with one the loop search stays required.

        The reads that need only the window run side by side first; the session rows,
        which need the ids those reads find, run beside the loop search.
        """
        self.optional = optional
        activity = not counts_only
        loops = activity and (not charts_only or self.f.status != "all")
        confirms = self._reads_confirms and not charts_only
        own_loops = own_loops and self.only_session is not None and not optional
        self._lazy_confirm_counts = own_loops and confirms
        reads: list[tuple[str, dict]] = [
            ("requests.cells", {"grid": True}),
            ("tools.agent_totals", {}),
            ("prompts.series", {"grid": True}),
        ]
        if self._prefetch_fallback:
            reads.append(("usage.sessions", {"without_requests": True}))
        # The failed and the pending calls of one session are read only when its call totals count some.
        counted = {kind: ("tools.activity_rows", {"kind_filter": kind, "limit": ACTIVITY_PAGE_ROWS})
                   for kind in (*(("failures",) if activity and not own_loops else ()),
                                *(("pending",) if confirms else ()))}
        if own_loops:
            if loops:
                reads.append(self._own_loops_read())
        else:
            if activity:
                reads.append(("tools.activity_rows", {"kind_filter": "tests", "limit": ACTIVITY_PAGE_ROWS}))
            if confirms:
                reads.append(("tools.confirm_counts", {}))
        if self.only_session is None or optional:
            reads += counted.values()
            counted = {}
        self._prefetch(reads)
        if counted:
            self._prefetch_counted(counted)
        if activity and not own_loops:
            self._load_tests()
            self._load_failures()
        load_loops = self._load_own_loops if own_loops else lambda: self._optional("loops", self._load_loops)
        _gather(self.conn, [self._load_identity, *([load_loops] if loops else [])])
        if self.f.status != "all" and self.unread.keys() & {"tests", "failures", "loops"}:
            from ..stores.base import StoreError

            # The status filter decides which sessions the whole board shows.
            raise StoreError(next(self.unread[name] for name in ("tests", "failures", "loops") if name in self.unread))
        self._price_cells()
        self._match_live()
        if not charts_only:
            self._load_confirms()
        self._prefetched.clear()
        self._assign_status()
        self._apply_filters()
        self._rollup()
        self._index_pending()
        return self

    def load_base(self, decide_status: Any = None) -> _Board:
        """The part of the board every section of one selection shares: usage, tool totals, prompts and
        session rows of the window, filtered and rolled up. No call row is read here.

        A status filter decides which sessions are in view, so with one *decide_status()* runs before
        the filters: it reads the call rows the statuses need (see ``board_sections``).
        """
        reads = [("requests.cells", {"grid": True}), ("tools.agent_totals", {}), ("prompts.series", {"grid": True})]
        if self._prefetch_fallback:
            reads.append(("usage.sessions", {"without_requests": True}))
        self._prefetch(reads)
        self._load_identity()
        self._price_cells()
        self._match_live()
        self._prefetched.clear()
        self._index_agents()
        if self.f.status != "all":
            decide_status()
        self._apply_filters()
        self._rollup()
        return self

    def _load_identity(self) -> None:
        self._load_cells()
        self._load_fallback_cells()
        self._load_tool_agg()
        self._load_prompt_agg()
        self._load_meta()
        self._resolve_sessions()

    def _load_cells(self) -> None:
        fields = (
            "session_id agent_id model g tool project_path calls input_tokens output_tokens cache_read_tokens "
            "cache_creation_tokens errors first_ts last_ts last_error duration_count max_duration ttft_count max_ttft cost_usd"
        ).split()
        rows = self._history_window("requests.cells", grid=True)
        b_of, s_of = self.b_of, self.s_of
        cells = [_Cell(*(row[k] for k in fields), cost_known=row.get("cost_known") is not False,
                       node=node_label(row.get("node_id", self.history.node))) for row in rows]
        for c in cells:
            c.b, c.s = b_of[c.g], s_of[c.g]
            c.reported, c.model = c.model, canonical_model_id(c.model)
        self.cells = cells

    def _load_fallback_cells(self) -> None:
        self._add_fallback_cells(self._history_window("usage.sessions", without_requests=True))

    def _add_fallback_cells(self, rows: Iterable[dict]) -> None:
        grid_s = (self.f.until - self.f.since) / self.f.grid
        for row in rows:
            for piece in _fallback_pieces(row, self.f.since, self.f.until):
                ts = piece["ts"]
                g = max(0, min(self.f.grid - 1, int((ts - self.f.since) / grid_s)))
                first = True
                for model, usage in piece["models"].items():
                    self.cells.append(
                        _Cell(
                            row["session_id"],
                            "",
                            canonical_model_id(model),
                            g,
                            row["tool"],
                            row["project_path"],
                            usage["requests"],
                            usage["input"],
                            usage["output"],
                            usage["cache_read"],
                            usage["cache_write"],
                            0,
                            row["started_at"] or ts,
                            ts,
                            None,
                            estimated=True,
                            user=row["turn_count"] if first and piece["last"] else 0,
                            tools_fallback=row["tool_call_count"] if first and piece["last"] else 0,
                            b=self.b_of[g],
                            s=self.s_of[g],
                            reported=model,
                            node=node_label(row.get("node_id", self.history.node)),
                        )
                    )
                    first = False

    def _load_tool_agg(self) -> None:
        fields = "calls failures asked denied pending first_ts last_ts last_error tool project_path".split()
        for row in self._history_window("tools.agent_totals"):
            sid, aid = row["session_id"], row["agent_id"]
            self.tool_agg[(sid, _agent_key(sid, aid))] = _ToolAgg(*(row[k] for k in fields))

    def _load_prompt_agg(self) -> None:
        for row in self._history_window("prompts.series", grid=True):
            sid, aid, g, n = (row[k] for k in ("session_id", "agent_id", "g", "prompts"))
            if not aid:
                self.prompt_rows.append((sid, aid, self.b_of[g], self.s_of[g], n, row["tool"], row["project_path"]))
                self.prompt_token_rows.append((sid, row["project_path"], row.get("prompt_tokens") or 0, row.get("cut_prompts") or 0))
            key = (sid, _agent_key(sid, aid))
            self.prompt_agg[key] = self.prompt_agg.get(key, 0) + n

    def _load_meta(self) -> None:
        ids = {c.sid for c in self.cells}
        ids.update(sid for sid, _ in self.tool_agg)
        ids.update(sid for sid, _ in self.prompt_agg)
        ids.discard("")
        if not ids:
            return
        keys = self.history.keys(ids)
        sessions, agents = _gather(self.conn, [
            lambda: self.history.read("board.sessions", session_keys=keys),
            (lambda: self.history.read("board.agent_states", session_keys=keys)) if self.subagent_states_only
            else lambda: self.history.read("board.agents", session_keys=keys),
        ])
        self.meta = {row["session_id"]: row for row in sessions}
        for agent in agents:
            if agent.get("row_kind") == "spawn":
                self.spawns.append(agent)
                continue
            # A long session stays in view, but a subagent that ran outside this time does not.
            last = agent["ended_at"] or (agent["started_at"] if agent["completed"] else None)
            ran_outside = self.only_session is None and (
                (last is not None and last < self.f.since) or (agent["started_at"] or 0.0) > self.f.until
            )
            sid = agent["session_id"]
            if agent["agent_id"] != sid and not ran_outside:
                self.sub_rows[(sid, _agent_key(sid, agent["agent_id"]))] = agent

    def _resolve_sessions(self) -> None:
        """One tool and one project per session; a row with neither takes the session's."""
        tool_seen: dict[str, str] = {}
        project_seen: dict[str, str] = {}
        for c in self.cells:
            if not is_unattributed(c.tool):
                tool_seen.setdefault(c.sid, c.tool)
            if c.project:
                project_seen.setdefault(c.sid, c.project)
        for (sid, _aid), agg in self.tool_agg.items():
            if not is_unattributed(agg.tool):
                tool_seen.setdefault(sid, agg.tool)
            if agg.project:
                project_seen.setdefault(sid, agg.project)
        for sid, _aid, _b, _s, _n, tool, project in self.prompt_rows:
            if not is_unattributed(tool):
                tool_seen.setdefault(sid, tool)
            if project:
                project_seen.setdefault(sid, project)
        for sid in set(tool_seen) | set(project_seen) | set(self.meta):
            meta = self.meta.get(sid) or {}
            meta_tool = meta.get("tool") or ""
            self.session_tool[sid] = meta_tool if not is_unattributed(meta_tool) else tool_seen.get(sid, meta_tool)
            path = meta.get("project_path") or project_seen.get(sid, "")
            # This node's board names a session by its repository, unless projects are chosen: the
            # filter is on the exact folders, and the board then names each session by its own.
            self.session_project[sid] = path if self._exact_projects else project_root(path)
        for c in self.cells:
            self.session_tool.setdefault(c.sid, c.tool)
            self.session_project.setdefault(c.sid, c.project)
            if is_unattributed(c.tool):
                c.tool = self.session_tool[c.sid]
            c.project = (c.project if self._exact_projects else project_root(c.project)) or self.session_project[c.sid]

    def row_project(self, sid: str, project: str | None) -> str:
        """The project a row of *sid* counts for: the project it is filed under, as the cells name theirs
        (the exact folder, or its repository on this node's unfiltered board), else its session's."""
        project = project or ""
        return (project if self._exact_projects else project_root(project)) or self.session_project.get(sid, "")

    @property
    def _exact_projects(self) -> bool:
        return self.history.qualified or bool(self.f.projects)

    def _price_cells(self) -> None:
        tiered: dict[str, int] = {}
        for c in self.cells:
            if not c.cost_known:
                c.cost = c.saved = None  # never priced at read time: the stored data cannot give a price
                continue
            c.cost, c.saved = _list_cost(c.model, c.i, c.o, c.cr, c.cw, c.max_ts)
            if c.stored_cost:
                c.cost = c.stored_cost
                continue
            threshold = _long_threshold(c.model)
            if threshold:
                tiered[c.reported] = threshold
        if tiered:
            self._price_long_requests(tiered)

    def _price_long_requests(self, tiered: dict[str, int]) -> None:
        """A request over a prompt-length tier costs more than its tokens at the base rate."""
        fields = "session_id agent_id model g input_tokens output_tokens cache_read_tokens cache_creation_tokens ts".split()
        rows = self._history_window("requests.long", grid=True, requested_models=sorted(tiered), min_tokens=min(tiered.values()))
        if not rows:
            return
        # The rows carry the stored model id, so the cells are found by the id they were read under.
        cells = {(c.sid, c.aid, c.reported, c.g): c for c in self.cells
                 if not c.estimated and not c.stored_cost and c.cost_known}
        for row in rows:
            sid, aid, model, g, i, o, cr, cw, ts = (row[k] for k in fields)
            if i + cr + cw <= tiered[model]:
                continue
            cell = cells.get((sid, aid, model, g))
            if cell is None or cell.cost is None:
                continue
            base = _rates_for(model).at(cell.max_ts, 0).cost_usd(i, o, cr, cw)
            cell.cost += (request_cost_usd(model, i, o, cr, cw, ts=ts) or base) - base

    def _match_live(self) -> None:
        """Merge each live process session into the stored session it belongs to.

        Process sessions come from the monitor under made-up ids. One that matches a
        stored session adds its CPU, memory and pids to that row and makes it running:
        by id, by a known pid link, or by same tool and project at an overlapping time,
        in which case the newest such session takes it. The rest never count as agents.
        """
        if not self.live_sessions:
            return
        first_seen: dict[str, float] = {}
        last_seen: dict[str, float] = {}

        def seen(sid: str, start: float, end: float) -> None:
            if not sid:
                return
            first_seen[sid] = min(first_seen.get(sid, start), start)
            last_seen[sid] = max(last_seen.get(sid, 0.0), end)

        for c in self.cells:
            seen(c.sid, c.min_ts, c.max_ts)
        for (sid, _aid), agg in self.tool_agg.items():
            seen(sid, agg.min_ts, agg.max_ts)
        by_uuid = {u: sid for sid in last_seen if (u := _session_uuid(sid))}
        pid_owner = self._pid_owners(last_seen)
        keys: dict[str, str] = {}

        def key_of(path: str) -> str:
            if path not in keys:
                keys[path] = project_key(path)
            return keys[path]

        newest_first: dict[tuple[str, str], list[str]] = defaultdict(list)
        for sid in sorted(last_seen, key=last_seen.get, reverse=True):
            project = self.session_project.get(sid, "")
            if project:
                newest_first[(self.session_tool.get(sid, ""), key_of(project))].append(sid)

        kinds = self._process_kinds()
        # started_at is when the monitor first saw the process, not when it began, so
        # a session active just before the monitor started still belongs to it.
        began = {
            id(live): _earlier_start(float(live.get("started_at") or 0.0), live.get("root_pid"))
            for live in self.live_sessions
        }

        def overlaps(sid: str, live: dict) -> bool:
            start = began[id(live)]
            end = float(live.get("last_seen_at") or self.now)
            return last_seen[sid] >= min(start, self.now - ACTIVE_WINDOW_S) and first_seen[sid] <= end

        def known_owner(live: dict) -> str | None:
            native = str(live.get("native_session_id") or "")
            if native:
                # The tool's own file names the session of this process: no guess is needed.
                found = native if native in last_seen else by_uuid.get(_session_uuid(native) or "")
                if found:
                    return found
            live_id = str(live.get("session_id") or "")
            if live_id in last_seen:
                return live_id
            sid = by_uuid.get(_session_uuid(live_id) or "")
            if sid:
                return sid
            for pid in [live.get("root_pid"), *(live.get("pids") or [])]:
                sid = pid_owner.get(pid)
                if sid and overlaps(sid, live):
                    return sid
            return None

        claimed: set[str] = set()

        def owner_by_project(live: dict) -> str | None:
            """The newest session here that has no process yet, or else the newest one."""
            tool = str(live.get("tool") or "")
            fallback = None
            pids = [int(p) for p in live.get("pids") or []]
            if pids and all(kinds.get(pid, "") in _STARTED_BY_AGENT_TYPES for pid in pids):
                return None
            for path in [live.get("project"), *(live.get("workspaces") or [])]:
                if not path:
                    continue
                for tool_id in stored_ids_for([tool]) or [tool]:
                    for sid in newest_first.get((tool_id, key_of(path)), ()):
                        if not overlaps(sid, live):
                            continue
                        if not self._takes_live(sid, tool_id, path):
                            return None
                        if sid not in claimed:
                            return sid
                        fallback = fallback or sid
            return fallback

        unmatched: list[dict] = []
        matches = [(live, known_owner(live)) for live in self.live_sessions]
        claimed.update(sid for _live, sid in matches if sid)
        # The processes that started last go first, as the newest session belongs to the newest.
        for live, known in sorted(matches, key=lambda m: began[id(m[0])], reverse=True):
            # A process bound to a session outside this view must not take another session here.
            sid = known or (None if live.get("native_session_id") else owner_by_project(live))
            if sid is None:
                unmatched.append(live)
                continue
            claimed.add(sid)
            merged = self.live_by_sid.setdefault(
                sid, {"pids": set(), "cpu_percent": None, "started_at": None, "matched_by": "project"})
            if known:
                merged["matched_by"] = "evidence"
            if live.get("reported_running"):
                # A node's runtime report: the session's process runs, its ids are not in the report.
                merged["reported_running"] = True
            if not live.get("ended"):
                merged["pids"].update(int(p) for p in live.get("pids") or [])
                if live.get("native_state") not in (None, "", "unknown"):
                    # What the tool's own session file says this process's session is doing.
                    merged["native_activity"] = live["native_state"]
            elif known and live.get("last_seen_at"):
                # The monitor saw the process exit; the stored end may not be readable yet.
                merged["exited_at"] = max(merged.get("exited_at") or 0.0, float(live["last_seen_at"]))
            if live.get("cpu_percent") is not None:
                merged["cpu_percent"] = round((merged["cpu_percent"] or 0.0) + float(live["cpu_percent"]), 2)
            start = live.get("started_at")
            if start and (merged["started_at"] is None or start < merged["started_at"]):
                merged["started_at"] = start
        if self.only_session is None:
            self._add_placeholders(unmatched)

    def _takes_live(self, sid: str, tool: str, project: str) -> bool:
        """Viewing one session alone: only the tool and project's newest session takes a process."""
        if self.only_session is None:
            return True
        key = project_key(project)
        folded = bool(PureWindowsPath(key).drive)
        node, _ = self.history.split(sid)
        rows = self.history.require_reader().read("requests.live_owner", {
            **node_scope(node), "requested_tool": tool, "project_path_key": key if folded else project,
            "fold_project": folded, "limit": 1,
        }).rows
        return not rows or self.history.identify(rows)[0]["session_id"] == sid

    def _pid_owners(self, sessions: dict[str, float]) -> dict[int, str]:
        pids = {int(p) for live in self.live_sessions for p in live.get("pids") or []}
        pids.update(int(live["root_pid"]) for live in self.live_sessions if live.get("root_pid"))
        owners = {}
        if pids and sessions:
            for row in self.history.read("sessions.pid_owners", pids=sorted(pids), session_keys=self.history.keys(sessions)):
                owners[row["pid"]] = row["session_id"]
        for sid, meta in self.meta.items():
            pid = meta.get("pid")
            if pid in pids and sid in sessions:
                owners[pid] = sid
        return owners

    def _process_kinds(self) -> dict[int, str]:
        kinds: dict[int, str] = {}
        for tool in getattr(self.snapshot, "tools", None) or []:
            for proc in getattr(tool, "processes", None) or []:
                kinds[_proc_field(proc, "pid")] = _proc_field(proc, "process_type") or ""
        return kinds

    def _add_placeholders(self, unmatched: list[dict]) -> None:
        """At most one row per tool and project for a tool process with no session data yet."""
        kinds = self._process_kinds()
        not_agents = _SUPPORT_PROCESS_TYPES | _STARTED_BY_AGENT_TYPES
        groups: dict[tuple[str, str], dict] = {}
        no_project = {"", project_key("/"), project_key(str(Path.home()))}
        for live in unmatched:
            project = str(live.get("project") or "")
            tool = str(live.get("tool") or "")
            pids = [int(p) for p in live.get("pids") or []]
            if not tool or project_key(project) in no_project:
                continue  # a desktop app and its helpers have no project
            # A shell or a helper is not an agent. Only a process that the snapshot knows as the tool is.
            if pids and all(kinds.get(pid, "") in not_agents or (kinds and pid not in kinds) for pid in pids):
                continue
            row = groups.setdefault(
                (tool, project_key(project)),
                {"tool": tool, "project": project, "pids": set(), "cpu_percent": None, "started_at": None},
            )
            row["pids"].update(pids)
            if live.get("cpu_percent") is not None:
                row["cpu_percent"] = round((row["cpu_percent"] or 0.0) + float(live["cpu_percent"]), 2)
            start = live.get("started_at")
            if start and (row["started_at"] is None or start < row["started_at"]):
                row["started_at"] = start
        self.placeholders = sorted(groups.values(), key=lambda g: (g["tool"], g["project"]))

    def _load_tests(self) -> None:
        """Calls that run a test command, with outcome. The prefilter only trims the scan."""
        if "tests" in self.unread:
            return
        fields = "session_id agent_id ts tool_name target is_error exit_code duration_ms".split()
        rows = (tuple(row[k] for k in fields) for row in self._history_window(
            "tools.activity_rows", kind_filter="tests", limit=ACTIVITY_PAGE_ROWS))
        known: dict[tuple[str, str], bool] = {}
        kept = []
        for row in rows:
            key = (row[3], row[4])
            hit = known.get(key)
            if hit is None:
                hit = known[key] = is_command_tool(row[3]) and is_test_command(row[4])
            if hit:
                kept.append(row)
        self.test_rows = kept

    def _load_confirms(self) -> None:
        """The confirmation values counted in the cluster, and the pending calls one by one with their target."""
        self._load_confirm_counts()
        self._load_pending()

    def _confirm_counts_of(self) -> list[tuple]:
        """The confirmation counts; a board that reads them only when needed (``load(own_loops=True)``) reads them
        the first time they are asked for."""
        if self._lazy_confirm_counts:
            self._lazy_confirm_counts = False
            self._load_confirm_counts()
        return self.confirm_counts

    def _load_confirm_counts(self) -> None:
        if self._lazy_confirm_counts:
            return
        if "confirm_counts" not in self.unread:
            self.confirm_counts = [
                (row["session_id"], row["tool_name"], row["confirm"], row["calls"], exact_values(row, "waits", "wait_count"))
                for row in self._history_window("tools.confirm_counts")
            ]

    def _load_pending(self) -> None:
        if "pending" in self.unread:
            return
        fields = "session_id agent_id tool_name target ts confirm confirm_wait_ms".split()
        self.confirm_rows = [
            tuple(row[k] for k in fields) for row in self._history_window(
                "tools.activity_rows", kind_filter="pending", limit=ACTIVITY_PAGE_ROWS)
        ]

    def _load_failures(self) -> None:
        if "failures" in self.unread:
            return
        fields = "session_id agent_id tool_name target result_summary ts".split()
        self.failure_rows = [
            tuple(row[k] for k in fields) for row in self._history_window(
                "tools.activity_rows", kind_filter="failures", limit=ACTIVITY_PAGE_ROWS)
        ]

    def _load_loops(self) -> None:
        if missing := [name for name in ("tests", "failures") if name in self.unread]:
            # The loop candidates come from the test runs and failures; without them the loops are unknown.
            self.unread["loops"] = f"Needs the {' and '.join(missing)} read: {self.unread[missing[0]]}"
            return
        candidates = _loop_candidates(
            ((sid, aid, name, target) for sid, aid, name, target, _summary, _ts in self.failure_rows),
            ((sid, aid) for sid, aid, _ts, _name, _target, is_error, exit_code, _dur in self.test_rows
             if _test_failed(is_error, exit_code)))
        if not candidates:
            return
        self._find_loops(self._history_window("tools.activity_rows", kind_filter="loops", limit=ACTIVITY_PAGE_ROWS,
                                              session_keys=self.history.keys(candidates)))

    def _own_loops_read(self) -> tuple[str, dict]:
        """The call stream of the board's one session, as _load_loops and _load_own_loops read it."""
        return ("tools.activity_rows", {"kind_filter": "loops", "limit": ACTIVITY_PAGE_ROWS,
                                        "session_keys": self.history.keys([self.only_session])})

    def _load_own_loops(self) -> None:
        """The loops of the board's one session, as _load_loops finds them, from its call stream alone.

        The stream (kind ``loops``) holds every failing call of the session but permission rows, with the target
        the failures and the test runs have: the session is a candidate by the same rule, so the test runs and the
        failures need not be read. Only a permission row is not in the stream; aictl writes it with no error and no
        exit code (call_facts._write_confirm), so it is no failed test run. The stream's calls with a confirmation
        value also show that the session's tool reports confirmations (use_facts_when_needed)."""
        rows = self._history_window("tools.activity_rows", kind_filter="loops", limit=ACTIVITY_PAGE_ROWS,
                                    session_keys=self.history.keys([self.only_session]))
        self._stream_confirms = {row["session_id"] for row in rows if row["confirm"]}
        failed = [row for row in rows if _test_failed(row["is_error"], row["exit_code"])]
        candidates = _loop_candidates(
            ((r["session_id"], r["agent_id"], r["tool_name"], r["target"]) for r in failed if r["is_error"] == 1),
            ((r["session_id"], r["agent_id"]) for r in failed
             if is_command_tool(r["tool_name"]) and is_test_command(r["target"])))
        if candidates:
            self._find_loops(rows)

    def _find_loops(self, rows: Iterable[dict]) -> None:
        streams: dict[tuple[str, str], list[_Call]] = defaultdict(list)
        fields = "session_id agent_id ts tool_name target is_error exit_code input_signature".split()
        for row in rows:
            sid, aid, ts, name, target, is_error, exit_code, call_input = (row[k] for k in fields)
            streams[(sid, _agent_key(sid, aid))].append(_Call(ts, name, target or "", is_error, exit_code, call_input or ""))
        for (sid, agent), calls in streams.items():
            for loop in find_loops(calls):
                self.loops.append({**loop, "session_id": sid, "agent_id": agent})
        self.loops.sort(key=lambda loop: loop["since_ts"], reverse=True)

    def _sessions_with_ended_turn(self, last_activity: dict[str, float]) -> set[str]:
        """Sessions quiet for a while whose main agent last finished its turn."""
        quiet = [
            sid for sid, ts in last_activity.items() if IDLE_AFTER_S <= self.now - ts < ACTIVE_WINDOW_S
        ]
        if not quiet:
            return set()
        return {r["session_id"] for r in self.history.read("requests.ended", session_keys=self.history.keys(quiet))}

    def _assign_status(self) -> None:
        self._index_agents()
        self._decide_status()

    def _index_agents(self) -> None:
        """Each session's agents and last activity: what the filters and the statuses start from."""
        self.sub_lifecycle, self.sub_last_line = {}, {}
        last_activity: dict[str, float] = {}
        last_call: dict[tuple[str, str], float] = {}
        last_err: dict[tuple[str, str], float] = {}

        def note(sid: str, agent: str, ts: float, err: float | None) -> None:
            last_activity[sid] = max(last_activity.get(sid, 0.0), ts)
            if ts > last_call.get((sid, agent), 0.0):
                last_call[(sid, agent)] = ts
            if err is not None and err > last_err.get((sid, agent), 0.0):
                last_err[(sid, agent)] = err

        for c in self.cells:
            note(c.sid, _agent_key(c.sid, c.aid), c.max_ts, c.last_err_ts)
        for (sid, agent), agg in self.tool_agg.items():
            note(sid, agent, agg.max_ts, agg.last_err_ts)
        self.last_activity = last_activity
        self._last_call, self._last_err = last_call, last_err
        pending_by_root: dict[str, int] = defaultdict(int)
        agents_by_root: dict[str, set[str]] = defaultdict(set)
        for (sid, agent), agg in self.tool_agg.items():
            pending_by_root[sid] += agg.pending
            agents_by_root[sid].add(agent)
        for c in self.cells:
            agents_by_root[c.sid].add(_agent_key(c.sid, c.aid))
        for sid, agent in self.prompt_agg:
            agents_by_root[sid].add(agent)
        for sid, agent in self.sub_rows:
            agents_by_root[sid].add(agent)
        for sid in self.live_by_sid:
            agents_by_root[sid].add(sid)
        self._pending_by_root = pending_by_root
        self.agents_by_root = agents_by_root

    def _decide_status(self) -> None:
        """Each session's and subagent's status, from its activity, the loops and the turns that ended."""
        last_call, last_err, last_activity = self._last_call, self._last_err, self.last_activity
        pending_by_root, agents_by_root = self._pending_by_root, self.agents_by_root

        def last_failed(sid: str, agents: Iterable[str]) -> bool:
            ends = [(last_call.get((sid, a), 0.0), last_err.get((sid, a), 0.0)) for a in agents]
            when = max((call for call, _ in ends), default=0.0)
            return bool(when) and any(err == when for _, err in ends)

        looping_at_end = {(loop["session_id"], loop["agent_id"]) for loop in self.loops if loop["at_end"]}
        roots_looping = {sid for sid, _ in looping_at_end}

        turn_ended = self._sessions_with_ended_turn(last_activity)
        for sid, agents in agents_by_root.items():
            if not sid:
                continue
            meta = self.meta.get(sid) or {}
            live = self.live_by_sid.get(sid) or {}
            seen = max(last_activity.get(sid, 0.0), float(meta.get("last_activity_at") or 0.0))
            ended_at, end_reason = meta.get("ended_at"), str(meta.get("end_reason") or "")
            if live.get("exited_at") and not session_lifecycle.ended_by_fact(ended_at, end_reason, seen):
                ended_at, end_reason = live["exited_at"], session_lifecycle.PROCESS_EXIT
            decided = dict(
                now=self.now, native_activity=live.get("native_activity"), last_activity=seen, ended_at=ended_at,
                end_reason=end_reason, matched_by=live.get("matched_by", ""), idle_window=ACTIVE_WINDOW_S,
                pending=bool(pending_by_root[sid]), looping=sid in roots_looping, turn_ended=sid in turn_ended,
                failed=last_failed(sid, agents),
            )
            reported = bool(live.get("reported_running")) and not live.get("pids")
            lifecycle = session_lifecycle.session_status(pids=live.get("pids") or (), assume_process=reported, **decided)
            if reported:
                lifecycle = replace(lifecycle, evidence=f"{session_lifecycle.REPORTED_RUNNING}; {lifecycle.evidence}")
            self.lifecycle[sid] = lifecycle
            # The status this history gives once the runtime report shows the session's process.
            self.process_status[sid] = session_lifecycle.session_status(assume_process=True, **decided)
            active = lifecycle.live
            self.status[sid] = lifecycle.status
            for agent in agents:
                if agent == sid:
                    continue
                sub = self.sub_rows.get((sid, agent)) or {}
                agg = self.tool_agg.get((sid, agent))
                # The subagent's own transcript says when it last wrote, not its parent's.
                lines = (sub.get("ended_at"), sub.get("last_call_ts"), last_call.get((sid, agent)), agg.max_ts if agg else None)
                last_line = max((float(ts) for ts in lines if ts), default=None)
                status, words, reason = subagents.subagent_status(
                    now=self.now, parent_live=active, parent_evidence=lifecycle.evidence,
                    parent_end_reason=lifecycle.end_reason, sub=sub, last_line=last_line,
                    pending=bool(agg is not None and agg.pending), looping=(sid, agent) in looping_at_end,
                    failed=last_failed(sid, [agent]), idle_window=ACTIVE_WINDOW_S,
                )
                self.sub_status[(sid, agent)] = status
                self.sub_lifecycle[(sid, agent)] = (words, reason)
                self.sub_last_line[(sid, agent)] = last_line
        self.agents_by_root = agents_by_root

    def _apply_filters(self) -> None:
        f = self.f
        # Facts for the option lists: the time range, before any filter.
        self.all_cells = self.cells
        selected = set(stored_ids_for(f.tools)) if f.tools is not None else None
        model = canonical_model_id(f.model)

        def tool_ok(tool: str) -> bool:
            return selected is None or tool in selected

        cells = [
            c
            for c in self.cells
            if tool_ok(c.tool) and f.matches_project(c.project) and (not f.model or c.model == model)
        ]
        with_cells = {c.sid for c in cells}
        scope: set[str] = set()
        all_cell_sids = {c.sid for c in self.cells}
        for sid in self.agents_by_root:
            if not sid:
                continue
            if sid in with_cells:
                scope.add(sid)
            elif sid in all_cell_sids:
                continue  # its usage was all filtered out
            elif (
                tool_ok(self.session_tool.get(sid, ""))
                and f.matches_project(self.session_project.get(sid, ""))
                and not f.model
            ):
                scope.add(sid)
        if f.status != "all":
            allowed = LIVE_STATUSES if f.status == "active" else (f.status,)
            if f.runtime_statuses is None:
                scope = {sid for sid in scope if self.status.get(sid) in allowed}
            else:
                current = dict(f.runtime_statuses)
                scope = {sid for sid in scope if current.get(sid, current.get(_session_uuid(sid) or "")) in allowed}
        if f.q:
            scope &= self._matching_q(scope)
        self.scope = scope
        self.cells = [c for c in cells if c.sid in scope]
        self.visible_loops = [loop for loop in self.loops if loop["session_id"] in scope]

    def model_spellings(self) -> list[str]:
        """The stored model ids the Model filter stands for, or ``[""]`` with no filter.

        The chosen id and every spelling of its canonical id in the time range. A view that
        filters by one stored id is read once for each, so the filter matches every tool's
        spelling of the model and the query of a model with one spelling stays the same.
        """
        if not self.f.model:
            return [""]
        model = canonical_model_id(self.f.model)
        return sorted({self.f.model, *(c.reported for c in self.all_cells if c.model == model)})

    def _matching_q(self, scope: set[str]) -> set[str]:
        needle = self.f.q.lower()
        hits: set[str] = set()
        models: dict[str, set[str]] = defaultdict(set)
        for c in self.all_cells:
            models[c.sid].update((c.model, c.reported))
        roles: dict[str, list[str]] = defaultdict(list)
        for (sid, agent), sub in self.sub_rows.items():
            roles[sid].extend([agent, sub.get("task") or ""])
        for sid in scope:
            haystack = [sid, self.session_tool.get(sid, ""), self.session_project.get(sid, ""), *models[sid], *roles[sid]]
            if any(needle in (value or "").lower() for value in haystack):
                hits.add(sid)
        if scope:
            hits.update(r["session_id"] for r in self.history.read(
                "board.search_hits", since=self.f.since, until=self.f.until, session_keys=self.history.keys(scope),
                search_text=self.f.q, extended=self.history.qualified,
            ))
        return hits

    # ── Rollups ────────────────────────────────────────────────

    def _rollup(self) -> None:
        n = self.f.buckets
        self.total = _Usage()
        self.by_key: dict[tuple[str, str], _Usage] = defaultdict(_Usage)
        self.by_root: dict[str, _Usage] = defaultdict(_Usage)
        self.by_model: dict[str, _Usage] = defaultdict(_Usage)
        self.by_project: dict[str, _Usage] = defaultdict(_Usage)
        self.by_tool: dict[str, _Usage] = defaultdict(_Usage)
        self.model_agents: dict[str, set[str]] = defaultdict(set)
        self.agent_models: dict[str, set[str]] = defaultdict(set)
        self.agent_model_tokens: dict[str, dict[str, int]] = defaultdict(lambda: defaultdict(int))
        self.model_tools: dict[str, set[str]] = defaultdict(set)
        self.first_ts: dict[tuple[str, str], float] = {}
        self.last_ts: dict[tuple[str, str], float] = {}
        self.activity: dict[tuple[str, str], list[int]] = defaultdict(lambda: [0] * SPARK_POINTS)
        self.bucket = [_Usage() for _ in range(n)]
        self.spark = [_Usage() for _ in range(SPARK_POINTS)]
        self.spark_sessions: list[set[str]] = [set() for _ in range(SPARK_POINTS)]
        self.cost_by_tool: dict[str, list] = defaultdict(lambda: [None] * n)
        self.cost_by_project: dict[str, list] = defaultdict(lambda: [None] * n)
        self.cost_by_model: dict[str, list] = defaultdict(lambda: [None] * n)
        self.estimated: set[str] = set()
        # Tokens with no cost, by model and why: the model has no list price, or the source does not
        # report what a price needs.
        self.unpriced: dict[tuple[str, str], int] = {}
        self._credits_memo: dict | None = None  # _session_credits, read once per board
        self.fallback_user: dict[str, int] = {}
        self.fallback_tools: dict[str, int] = {}
        self.fallback_tool_buckets = [0] * n
        self.fallback_user_buckets = [0] * n

        for c in self.cells:
            agent = _agent_key(c.sid, c.aid)
            key = (c.sid, agent)
            self.by_key[key].add(c)
            self.by_root[c.sid].add(c)
            self.by_model[c.model].add(c)
            self.by_project[c.project].add(c)
            self.by_tool[c.tool].add(c)
            self.bucket[c.b].add(c)
            self.spark[c.s].add(c)
            self.total.add(c)
            self.spark_sessions[c.s].add(c.sid)
            self.model_agents[c.model].add(agent)
            self.model_tools[c.model].add(c.tool)
            self.agent_models[agent].add(c.model)
            self.agent_model_tokens[agent][c.model] += c.i + c.o + c.cr + c.cw
            self.activity[key][c.s] += c.n
            if key not in self.first_ts or c.min_ts < self.first_ts[key]:
                self.first_ts[key] = c.min_ts
            if c.max_ts > self.last_ts.get(key, 0.0):
                self.last_ts[key] = c.max_ts
            if c.cost is None and (c.i or c.o or c.cr or c.cw):
                # No cost that can be known, or no list rate for the model: the cost total leaves these tokens out.
                why = (c.model, NO_LIST_PRICE if c.cost_known else CACHE_NOT_REPORTED)
                self.unpriced[why] = self.unpriced.get(why, 0) + c.i + c.o + c.cr + c.cw
            if c.cost is not None:
                for series, name in (
                    (self.cost_by_tool, c.tool),
                    (self.cost_by_project, c.project),
                    (self.cost_by_model, c.model),
                ):
                    arr = series[name]
                    arr[c.b] = (arr[c.b] or 0.0) + c.cost
            if c.estimated:
                self.estimated.add(c.sid)
                self.fallback_user[c.sid] = self.fallback_user.get(c.sid, 0) + c.user
                self.fallback_tools[c.sid] = self.fallback_tools.get(c.sid, 0) + c.tools_fallback
                self.fallback_user_buckets[c.b] += c.user
                self.fallback_tool_buckets[c.b] += c.tools_fallback

        self.tool_order = [t for t, _ in sorted(self.by_tool.items(), key=lambda kv: (-kv[1].tokens, -kv[1].calls, kv[0]))]

    # ── Per-agent numbers, null when the tool cannot supply them ──

    def _agent_tool_calls(self, sid: str, agent: str | None) -> tuple[int | None, int | None]:
        """Tool calls and failures of one agent, or of the session with subagents when agent is None."""
        if agent is None:
            aggs = [self.tool_agg[(sid, a)] for a in self.agents_by_root.get(sid, ()) if (sid, a) in self.tool_agg]
        else:
            aggs = [self.tool_agg[(sid, agent)]] if (sid, agent) in self.tool_agg else []
        if aggs:
            return sum(a.n for a in aggs), sum(a.errs for a in aggs)
        fallback = self.fallback_tools.get(sid) if agent in (None, sid) else None
        if fallback:
            return fallback, None
        if sid in self.estimated:
            return None, None
        if self.session_tool.get(sid, "") in self.tools_with_calls:
            return 0, 0
        return None, None

    def _agent_confirms(self, sid: str, agent: str | None) -> tuple[int | None, int | None]:
        if self.session_tool.get(sid, "") not in self.tools_with_confirms:
            return None, None
        keys = self.agents_by_root.get(sid, ()) if agent is None else (agent,)
        aggs = [self.tool_agg[(sid, a)] for a in keys if (sid, a) in self.tool_agg]
        return sum(a.asked for a in aggs), sum(a.denied for a in aggs)

    def _agent_user_msgs(self, sid: str, agent: str | None) -> int | None:
        total = self.prompt_agg.get((sid, sid if agent is None else agent), 0)
        if total:
            return total
        fallback = self.fallback_user.get(sid) if agent in (None, sid) else None
        if fallback:
            return fallback
        if sid in self.estimated:
            return None
        return 0 if self.session_tool.get(sid, "") in self.tools_with_prompts else None

    def _titles(self, keys: Iterable[tuple[str, str]], *,
                requested_agent: str | None = None) -> dict[tuple[str, str], str]:
        """First prompt of each agent, or the session's label.

        *requested_agent*: the keys are one agent of each session, this one (its stored id, "" for the main agent):
        only its first prompt is read (prompts.agent_title), not every agent's."""
        keys = list(keys)
        if not keys:
            return {}
        sessions = self.history.keys(sid for sid, _ in keys)
        rows = self.history.read("prompts.titles", session_keys=sessions) if requested_agent is None else \
            self.history.read("prompts.agent_title", session_keys=sessions, requested_agent=requested_agent)
        return self._format_titles(keys, {(r["session_id"], _agent_key(r["session_id"], r["agent_id"])): r["text"] for r in rows})

    def agent_kind(self, sid: str, agent: str) -> str:
        """The kind of a subagent for the role table: an agent type, never its prompt."""
        if not getattr(self, "spawn_of", None):
            subs = {key: row for key, row in self.sub_rows.items() if row.get("row_kind") != "spawn"}
            self.spawn_of = subagents.match_spawns(subs, getattr(self, "spawns", ()))
        return subagents.subagent_kind(self.sub_rows.get((sid, agent)) or {}, self.spawn_of.get((sid, agent)))

    def _format_titles(self, keys: Iterable[tuple[str, str]], firsts: dict[tuple[str, str], str]) -> dict[tuple[str, str], str]:
        """Each row's name. A session keeps its stored title; a subagent is named by its task, never its prompt."""
        sub_rows = getattr(self, "sub_rows", {})
        spawns = getattr(self, "spawns", None) or [r for r in sub_rows.values() if r.get("row_kind") == "spawn"]
        subs = {key: row for key, row in sub_rows.items() if row.get("row_kind") != "spawn"}
        self.spawn_of = subagents.match_spawns(subs, spawns)
        # Another reader may be naming other rows of this board at the same time: each adds its own.
        if not isinstance(getattr(self, "name_meta", None), dict):
            self.name_meta = {}
        titles = {}
        for sid, agent in keys:
            text = firsts.get((sid, agent))
            text = title_text(text) if text else text
            meta = (getattr(self, "meta", {}).get(sid) or {}) if agent == sid else {}
            stored = title_text(meta["title"]) if meta.get("title") else None
            if agent != sid:
                sub = subs.get((sid, agent)) or {}
                titles[(sid, agent)], source = subagents.subagent_name(
                    sub, self.spawn_of.get((sid, agent)), _short(agent), text or sub.get("task"),
                    task_is_prompt=self.session_tool.get(sid, "") == "claude-code")
            elif stored:
                titles[(sid, agent)] = _one_line(stored, STORED_TITLE_CHARS)
                source = meta.get("title_source") or "stored title"
            elif text:
                titles[(sid, agent)] = _one_line(text, TITLE_CHARS)
                source = "first prompt"
            else:
                tool = _label(self.session_tool.get(sid, ""))
                project = _basename(self.session_project.get(sid, ""))
                titles[(sid, agent)] = " · ".join(part for part in (tool, project) if part) or _short(sid)
                source = "tool and project"
            prompt = text or ((subs.get((sid, agent)) or {}).get("task") if agent != sid else None)
            self.name_meta[(sid, agent)] = {"name_source": source, "prompt_line": subagents.prompt_line(prompt)}
        return titles

    def _agent_row(self, sid: str, agent: str, title: str, activity: list[int]) -> dict:
        root = agent == sid
        usage = self.by_root.get(sid) if root else self.by_key.get((sid, agent))
        calls, failures = self._agent_tool_calls(sid, None if root else agent)
        asked, denied = self._agent_confirms(sid, None if root else agent)
        user = self._agent_user_msgs(sid, None if root else agent)
        tool = self.session_tool.get(sid, "")
        # Copilot's credits are recorded per session: a main agent row (which counts its subagents) shows them.
        billed = _billed_usd(self, sid) if root and tool.startswith("copilot") else None
        # No status was decided for this row: say so rather than call it ended.
        status = self.status.get(sid, "unknown") if root else self.sub_status.get((sid, agent), "unknown")
        sub = self.sub_rows.get((sid, agent)) or {}
        spawn = getattr(self, "spawn_of", {}).get((sid, agent)) or {}
        live = self.live_by_sid.get(sid) if root else None
        active = status in LIVE_STATUSES
        keys = self.agents_by_root.get(sid, ()) if root else (agent,)
        started, ended = self._span(sid, agent)
        models = sorted({m for a in keys for m in self.agent_models.get(a, ()) if m})
        pending = self._pending_of(sid, None if root else agent) if active else None
        cache_write: int | None = usage.cache_write if usage else None
        if tool in _NO_CACHE_WRITE and not cache_write:
            cache_write = None
        row = {
            "id": agent,
            "short": _short(agent),
            "title": title,
            "parent_id": None if root else sid,
            "role": "Main agent" if root else subagents.subagent_role(sub, spawn),
            "status": status,
            "tool": tool,
            "project": self.session_project.get(sid, ""),
            "models": models,
            "primary_model": _largest_key(self.agent_model_tokens.get(agent)),
            "msgs": {"user": user, "assistant": (usage.calls or None) if root and sid in self.estimated else usage.calls if usage else None, "tool": calls},
            "input": usage.input if usage else None,
            "output": usage.output if usage else None,
            "cache_read": usage.cache_read if usage else None,
            "cache_write": cache_write,
            "cached_share": usage.cached_share if usage else None,
            **_row_cost(usage, billed),
            # Set when calls of the row have no cost that can be known and no billed amount stands for them.
            "cost_reason": CACHE_NOT_REPORTED if usage and usage.unknown and billed is None else None,
            "tool_calls": calls,
            "failures": failures,
            "confirms_asked": asked,
            "confirms_denied": denied,
            "pending": pending,
            "cpu_percent": None,
            "mem_mb": None,
            "pids": [],
            "started_at": started,
            "ended_at": ended,
            "activity": activity,
            **self._status_evidence(sid, root, sub, active, agent),
            **self._identity_fields(sid, agent, sub, spawn, status, root),
        }
        if root and sid in self.estimated:
            row["estimated"] = True
        if _is_reported_history(self.conn) and (parts := identity_parts(sid)):
            row.update(node_id=node_label(parts[0]), session_id=sid)
        if live is not None:
            pids = sorted(live["pids"])
            row["mem_mb"] = _mem_of(self._pid_memory(), pids)
            # The per-process sample is current; the session figure lags and often reads 0.
            sampled = _mem_of(self.pid_cpu, pids)
            row["cpu_percent"] = sampled if sampled is not None else live["cpu_percent"]
            row["pids"] = pids
        return row

    def _span(self, sid: str, agent: str) -> tuple[float | None, float | None]:
        """When a row started, and when it ended unless it is live: its own record, else its first and last activity."""
        root = agent == sid
        status = self.status.get(sid, "unknown") if root else self.sub_status.get((sid, agent), "unknown")
        meta = self.meta.get(sid) or {}
        sub = self.sub_rows.get((sid, agent)) or {}
        live = self.live_by_sid.get(sid) if root else None
        keys = self.agents_by_root.get(sid, ()) if root else (agent,)
        firsts = [self.first_ts[(sid, a)] for a in keys if (sid, a) in self.first_ts]
        firsts += [self.tool_agg[(sid, a)].min_ts for a in keys if (sid, a) in self.tool_agg]
        known_start = meta.get("started_at") if root else sub.get("started_at")
        started = known_start or (min(firsts) if firsts else None)
        if root and live is not None and not started:
            started = live.get("started_at")
        ended = None
        if status not in LIVE_STATUSES:
            lasts = [self.last_ts.get((sid, a), 0.0) for a in keys]
            lasts += [self.tool_agg[(sid, a)].max_ts for a in keys if (sid, a) in self.tool_agg]
            ended = (meta.get("ended_at") if root else sub.get("ended_at")) or (max(lasts) if lasts else None)
        return started, ended

    def _status_evidence(self, sid: str, root: bool, sub: dict, active: bool, agent: str = "") -> dict:
        """Why the row has its status, in a few words, and the kind of end (empty while live)."""
        if not root:
            key = (sid, agent or _agent_key(sid, sub.get("agent_id")))
            words, reason = getattr(self, "sub_lifecycle", {}).get(key, (None, ""))
            return {"status_evidence": words, "end_reason": reason}
        lifecycle = self.lifecycle.get(sid)
        if lifecycle is None:
            return {"status_evidence": None, "end_reason": "", "status_basis": None, "process_status": None}
        once = getattr(self, "process_status", {}).get(sid)
        return {
            "status_evidence": lifecycle.evidence, "end_reason": lifecycle.end_reason, "status_basis": lifecycle.basis,
            # The status once the runtime report shows this session's process, with its activity words.
            "process_status": {"status": once.status, "activity": once.activity, "basis": once.basis} if once else None,
        }

    def _identity_fields(self, sid: str, agent: str, sub: dict, spawn: dict, status: str, root: bool) -> dict:
        """What the row is: its kind, where its name came from, its type and models, and its subagents."""
        names = getattr(self, "name_meta", {}).get((sid, agent)) or {}
        fields: dict[str, Any] = {
            "kind": "main" if root else "subagent",
            "name_source": names.get("name_source"),
            "prompt_line": names.get("prompt_line"),
        }
        if root:
            meta = self.meta.get(sid) or {}
            seen = [self.last_activity.get(sid), meta.get("last_activity_at")] if hasattr(self, "last_activity") else []
            members = [a for a in self.agents_by_root.get(sid, ()) if a != sid]
            own = self.by_key.get((sid, sid))
            own_calls, own_failures = self._agent_tool_calls(sid, sid) if members else (None, None)
            fields.update(
                last_activity_at=max((float(ts) for ts in seen if ts), default=None),
                now=None,
                subagent_count=len(members),
                subagents_running=sum(1 for a in members if self.sub_status.get((sid, a)) in ACTIVE_STATUSES),
                subagents_live=sum(1 for a in members if self.sub_status.get((sid, a)) in LIVE_STATUSES),
                # The row's usage is the whole session: the main agent and every subagent. These are the main agent alone.
                main_input=own.input if own else None,
                main_output=own.output if own else None,
                main_cost_usd=_usd(own.cost) if own else None,
                main_tool_calls=own_calls,
                main_failures=own_failures,
                includes_subagents=bool(members),
            )
            return fields
        alias = spawn.get("spawn_model") or None
        resolved = sub.get("resolved_model") or sub.get("model") or _largest_key(self.agent_model_tokens.get(agent)) or None
        fields.update(
            agent_type=subagents.subagent_role(sub, spawn),
            model_alias=alias,
            resolved_model=resolved,
            description=spawn.get("description") or sub.get("description") or None,
            spawned_at=spawn.get("started_at"),
            spawned_by=(spawn.get("spawned_by") or sub.get("parent_agent_id") or None),
            last_activity_at=getattr(self, "sub_last_line", {}).get((sid, agent)),
            now=subagents.now_text(sub, status),
        )
        return fields

    def _pid_memory(self) -> dict[int, float]:
        if self.pid_memory is None:
            self.pid_memory = {}
            self.pid_cpu = {}
            for tool in getattr(self.snapshot, "tools", None) or []:
                for proc in getattr(tool, "processes", None) or []:
                    value = _as_number(_proc_field(proc, "mem_mb"))
                    if value is not None:
                        self.pid_memory[_proc_field(proc, "pid")] = value
                    cpu = _as_number(_proc_field(proc, "cpu_pct"))
                    if cpu is not None:
                        self.pid_cpu[_proc_field(proc, "pid")] = cpu
        return self.pid_memory

    def _placeholder_rows(self, room: int) -> list[dict]:
        """Rows for tool processes with no session data. They sort last and count in no total."""
        f = self.f
        if f.model or f.status not in ("all", "active", "running") or room <= 0:
            return []
        selected = set(stored_ids_for(f.tools)) if f.tools is not None else None
        rows = []
        for group in self.placeholders:
            tool, project = group["tool"], group["project"]
            if selected is not None and tool not in selected:
                continue
            if not f.matches_project(project):
                continue
            label = _label(tool)
            if f.q and not any(f.q.lower() in text.lower() for text in (tool, label, project)):
                continue
            pids = sorted(group["pids"])
            row_id = f"live:{tool}:{project}"
            rows.append(
                {
                    "id": row_id,
                    "short": _short(tool),
                    "title": f"{label}, no session data yet",
                    "parent_id": None,
                    "role": None,
                    # A process with no stored line yet: its activity is unknown, not assumed.
                    "status": session_lifecycle.session_status(now=self.now, pids=pids).status,
                    "tool": tool,
                    "project": project,
                    "models": [],
                    "msgs": {"user": None, "assistant": None, "tool": None},
                    "input": None,
                    "output": None,
                    "cache_read": None,
                    "cache_write": None,
                    "cached_share": None,
                    "cost_usd": None,
                    "tool_calls": None,
                    "failures": None,
                    "confirms_asked": None,
                    "confirms_denied": None,
                    "pending": None,
                    "cpu_percent": group["cpu_percent"],
                    "mem_mb": _mem_of(self._pid_memory(), pids),
                    "pids": pids,
                    "started_at": group["started_at"],
                    "ended_at": None,
                    "activity": [0] * SPARK_POINTS,
                    "status_evidence": f"{session_lifecycle.process_words(pids)}; no session record yet" if pids
                    else "no session record yet",
                    "end_reason": "",
                    "placeholder": True,
                }
            )
        return rows[:room]

    def _pending_of(self, sid: str, agent: str | None) -> dict | None:
        agg_rows = self.pending_rows.get(sid, [])
        for row in agg_rows:
            if agent is None or row["agent_key"] == agent:
                return {"name": row["name"], "target": _one_line(row["target"], 300), "since_ts": row["since_ts"]}
        return None

    def _index_pending(self) -> None:
        """Pending confirmations in the filtered sessions, newest first, per session."""
        self.pending_rows: dict[str, list[dict]] = defaultdict(list)
        pending = [row for row in self.confirm_rows if row[5] == "pending" and row[0] in self.scope]
        pending.sort(key=lambda row: row[4], reverse=True)
        for sid, aid, name, target, ts, _confirm, _wait in pending:
            self.pending_rows[sid].append(
                {"agent_key": _agent_key(sid, aid), "name": name, "target": _one_line(target, 300), "since_ts": ts}
            )

    def _start_of(self, sid: str, agent: str) -> float | None:
        """When a session or a subagent started, from its own record, else its first recorded activity."""
        if agent == sid:
            known = (self.meta.get(sid) or {}).get("started_at")
            keys = self.agents_by_root.get(sid, ())
        else:
            known = (self.sub_rows.get((sid, agent)) or {}).get("started_at")
            keys = (agent,)
        if known:
            return float(known)
        firsts = [self.first_ts[(sid, a)] for a in keys if (sid, a) in getattr(self, "first_ts", {})]
        firsts += [self.tool_agg[(sid, a)].min_ts for a in keys if (sid, a) in self.tool_agg]
        if not firsts and agent == sid:
            live = self.live_by_sid.get(sid) or {}
            firsts = [live["started_at"]] if live.get("started_at") else []
        return min(firsts) if firsts else None

    def root_order(self, sid: str) -> tuple[int, float, str]:
        """A session's place in the agents list: status group, newest start first, id. Never the last activity."""
        started = self._start_of(sid, sid)
        return (STATUS_GROUP.get(self.status.get(sid, ""), len(STATUS_GROUP)), -(started or 0.0), sid)

    def agents_cursor(self) -> str | None:
        """Where the next page of session rows starts after the first page (``agents_page``), or None when the
        first page holds every session."""
        roots = sorted(self.scope, key=self.root_order)
        return json.dumps(self.root_order(roots[MAX_AGENT_ROWS - 1])) if len(roots) > MAX_AGENT_ROWS else None

    def agents_page(self, after: str, limit: int = MAX_AGENT_ROWS) -> tuple[list[dict], str | None]:
        """The session rows after *after* in the list's order, and where the page after them starts.

        *after* is the key of the last row read (``agents_cursor``, or the cursor of the page before): a keyset
        page, so a page starts where the reader stopped even when rows before it changed. The rows are sessions
        only; a session's subagents are read when its row opens (the agent detail's ``subagents`` part).
        """
        try:
            group, started, last = json.loads(after)
            mark = (int(group), float(started), str(last))
        except (ValueError, TypeError):
            raise ValueError("after must be a cursor this list gave") from None
        rest = sorted((sid for sid in self.scope if self.root_order(sid) > mark), key=self.root_order)
        page = rest[:max(1, limit)]
        keys = [(sid, sid) for sid in page]
        activity = self._activity_for(keys)
        titles = self._titles(keys)
        rows = [self._agent_row(sid, sid, titles[key], activity[key]) for sid, key in zip(page, keys, strict=True)]
        return rows, (json.dumps(self.root_order(page[-1])) if len(rest) > len(page) else None)

    def _ordered_agent_keys(self) -> list[tuple[str, str]]:
        """Sessions by status group, then newest start first; each session's subagents in spawn order.

        Nothing here reads the last activity time, which changes on every refresh: a row moves only
        when its status group changes. Roots always fit before any subagent.
        """

        roots = sorted(self.scope, key=self.root_order)
        shown = roots[:MAX_AGENT_ROWS]
        room = MAX_AGENT_ROWS - len(shown)
        subs: dict[str, list[str]] = defaultdict(list)
        for sid in shown:
            if room <= 0:
                break
            members = sorted(
                (a for a in self.agents_by_root.get(sid, ()) if a != sid),
                key=lambda a, sid=sid: (self._start_of(sid, a) or math.inf, a),
            )
            subs[sid] = members[:room]
            room -= len(subs[sid])
        keys: list[tuple[str, str]] = []
        for sid in shown:
            keys.append((sid, sid))
            keys.extend((sid, a) for a in subs[sid])
        return keys

    def agents(self) -> list[dict]:
        keys = self._ordered_agent_keys()
        activity = self._activity_for(keys)
        titles = self._titles(keys)
        self.titles = titles
        rows = [self._agent_row(sid, agent, titles[(sid, agent)], activity[(sid, agent)]) for sid, agent in keys]
        return rows + self._placeholder_rows(MAX_AGENT_ROWS - len(rows))

    def _activity_for(self, keys: list[tuple[str, str]]) -> dict[tuple[str, str], list[int]]:
        """Model calls and tool calls per spark bucket for the rows that are shown."""
        result: dict[tuple[str, str], list[int]] = {}
        sids = sorted({sid for sid, _ in keys})
        for sid, agent in keys:
            members = self.agents_by_root.get(sid, ()) if sid == agent else (agent,)
            line = [0] * SPARK_POINTS
            for member in members:
                own = self.activity.get((sid, member))
                if own:
                    line = [x + y for x, y in zip(line, own)]
            result[(sid, agent)] = line
        if not sids:
            return result
        rows = self.history.read(
            "tools.activity", since=self.f.since, until=self.f.until, grid=self.f.grid,
            session_keys=self.history.keys(sids),
        )
        for row in rows:
            sid, aid, s, n = row["session_id"], row["agent_id"], self.s_of[row["g"]], row["calls"]
            agent = _agent_key(sid, aid)
            if (sid, sid) in result:
                result[(sid, sid)][s] += n
            if agent != sid and (sid, agent) in result:
                result[(sid, agent)][s] += n
        return result


def _agent_key(sid: str, aid: str | None) -> str:
    """A row's agent: the session id for the main agent, ``<session>/<agent>`` for a subagent.

    An agent id is unique only within its session (a resumed session copies its subagents), so
    a subagent's row id, route and ``?agent=`` link always carry its session. In a node-qualified
    history both ids are qualified; the address is qualified once, with the session's node.
    """
    if not aid or aid == sid:
        return sid
    session, agent = identity_parts(sid), identity_parts(aid)
    if session and agent:
        return identity(session[0], agent_address(session[1], agent[1]))
    return agent_address(sid, aid)


def _mem_of(memory: dict[int, float], pids: list[int]) -> float | None:
    values = [memory[pid] for pid in pids if pid in memory]
    return round(sum(values), 1) if values else None


def _fallback_rows(history: HistoryScope, since: float, until: float, only_session: str | None = None, *,
                   session_keys: list[str] | None = None) -> list[dict]:
    """Sessions with usage in session_usage and no requests row at all, active in the window.

    A session that spans the window is included: ``_fallback_pieces`` places each
    of its days in the window or leaves it out.
    """
    return history.read("usage.sessions", sid=only_session or "", since=since, until=until, without_requests=True,
                        **({"session_keys": session_keys} if session_keys is not None else {}))


def _fallback_models(row: dict) -> dict[str, dict]:
    """A fallback session's usage per model. The split must add up, or the total is used."""
    total = {
        "requests": row["request_count"],
        "input": row["input_tokens"],
        "output": row["output_tokens"],
        "cache_read": row["cache_read_tokens"],
        "cache_write": row["cache_creation_tokens"],
    }
    try:
        models = json.loads(row["models_json"] or "{}")
    except ValueError:
        models = {}
    split: dict[str, dict] = {}
    if isinstance(models, dict):
        for model, usage in models.items():
            if not isinstance(usage, dict):
                continue
            split[model] = {
                "requests": int(usage.get("requests") or 0),
                "input": int(usage.get("input_tokens") or 0),
                "output": int(usage.get("output_tokens") or 0),
                "cache_read": int(usage.get("cache_read_tokens") or 0),
                "cache_write": int(usage.get("cache_creation_tokens") or 0),
            }
    for name in ("input", "output", "cache_read", "cache_write"):
        if sum(u[name] for u in split.values()) != total[name]:
            return {row["model"] or "unknown": total}
    return split or {row["model"] or "unknown": total}


# GitHub's published rate: "1 AI credit = $0.01 USD" (docs.github.com, Copilot "Models and pricing").
USD_PER_AI_CREDIT = 0.01


def _row_cost(usage: _Usage | None, billed: float | None) -> dict:
    """A row's cost and what it is: ``billed`` (Copilot's credits for the session, at $0.01 each)
    where recorded, else ``estimate`` (list price x tokens). ``list_cost_usd`` keeps the estimate."""
    listed = _usd(usage.cost) if usage else None
    if billed is not None:
        return {"cost_usd": _usd(billed), "cost_basis": "billed", "list_cost_usd": listed}
    return {"cost_usd": listed, "cost_basis": "estimate" if listed is not None else None, "list_cost_usd": listed}


def _row_cost(usage: _Usage | None, billed: float | None) -> dict:
    """A row's cost and what it is: ``billed`` (Copilot's credits for the session, at $0.01 each)
    where recorded, else ``estimate`` (list price x tokens). ``list_cost_usd`` keeps the estimate."""
    listed = _usd(usage.cost) if usage else None
    if billed is not None:
        return {"cost_usd": _usd(billed), "cost_basis": "billed", "list_cost_usd": listed}
    return {"cost_usd": listed, "cost_basis": "estimate" if listed is not None else None, "list_cost_usd": listed}


def _billed_by_project(board: _Board) -> dict[str, tuple[float, float]]:
    """Per project: what Copilot billed for its sessions with credits, and the list-price estimate of
    those sessions' calls, which the billed amount replaces."""
    by_session = _session_credits(board)["by_session"]
    if not by_session:
        return {}
    listed: dict[str, float] = defaultdict(float)
    for c in board.cells:
        if c.sid in by_session and c.cost is not None:
            listed[c.project] += c.cost
    billed: dict[str, float] = defaultdict(float)
    for sid, credits in by_session.items():
        billed[board.session_project.get(sid, "")] += credits * USD_PER_AI_CREDIT
    return {project: (amount, listed.get(project, 0.0)) for project, amount in billed.items()}


def _project_cost(usage: _Usage | None, billed: tuple[float, float] | None) -> dict:
    """A project's cost as the sum of what its sessions show: billed where Copilot recorded credits,
    the list-price estimate otherwise. ``cost_basis`` is billed, estimate or mixed."""
    listed = usage.cost if usage else None
    if billed is None:
        return {"cost_usd": _usd(listed), "cost_basis": "estimate" if listed is not None else None,
                "list_cost_usd": _usd(listed)}
    amount, replaced = billed
    rest = max((listed or 0.0) - replaced, 0.0)
    return {"cost_usd": _usd(amount + rest), "cost_basis": "mixed" if rest >= 0.005 else "billed",
            "list_cost_usd": _usd(listed)}


def _session_credits(board: _Board) -> dict:
    """AI credits per session in view, read once per board: ``by_session``, ``by_tool``,
    ``approximate`` and ``seen`` (a session that bills in credits is in view)."""
    cached = getattr(board, "_credits_memo", None)
    if cached is not None:
        return cached
    f = board.f
    selected = set(stored_ids_for(f.tools)) if f.tools is not None else None
    by_session: dict[str, float] = {}
    by_tool: dict[str, float] = {}
    approximate = False
    seen = False
    # A board of one session (an agent detail) reads that session's usage only.
    one = {"sid": board.only_session} if board.only_session else {}
    for row in board.history.read("usage.sessions", since=f.since, until=f.until, **one):
        u = project_usage(row)
        if not u.get("billing_unit"):
            continue
        if selected is not None and u["tool"] not in selected:
            continue
        if not f.matches_project(u["project_path"]):
            continue
        if (f.status != "all" or f.q) and u["session_id"] not in board.scope:
            continue
        seen = True
        for day, values in u["daily"].items():
            span = _day_span(day, u["started_at"] or 0.0, u["last_activity_at"] or 0.0)
            if _span_outside(span, f.since, f.until):
                continue
            credits = _model_credits(values.get("models") or {}, f.model) if f.model else values.get("billing_amount")
            if credits is None:
                continue
            by_session[u["session_id"]] = by_session.get(u["session_id"], 0.0) + credits
            by_tool[u["tool"]] = by_tool.get(u["tool"], 0.0) + credits
            approximate = approximate or span[0] < f.since or span[1] > f.until
    found = {"by_session": by_session, "by_tool": by_tool, "approximate": approximate, "seen": seen}
    board._credits_memo = found
    return found


def _billed_usd(board: _Board, sid: str) -> float | None:
    """What Copilot billed for a session in view (its credits x USD_PER_AI_CREDIT), or None when none is recorded."""
    credits = _session_credits(board)["by_session"].get(sid)
    return None if credits is None else credits * USD_PER_AI_CREDIT


def _credits_section(board: _Board) -> dict | None:
    """AI credits GitHub Copilot reports for the sessions in view, or None when none is in view.

    Credits are stored per session and local day, as the tool reports them: not
    dollars, and no list price is applied. A day counts when the session was active
    on it inside the window; ``approximate`` is true when the window edge cuts
    through such a day, which is counted whole. ``amount`` is None when a
    session in view has no credits recorded.
    """
    found = _session_credits(board)
    if not found["seen"]:
        return None
    amount = sum(found["by_session"].values()) if found["by_session"] else None
    return {
        "amount": None if amount is None else round(amount, 2),
        "unit": "ai_credits",
        "by_tool": {t: round(v, 2) for t, v in sorted(found["by_tool"].items())},
        "approximate": found["approximate"],
        **_credits_in_usd(board, amount, set(found["by_session"])),
    }


def _credits_in_usd(board: _Board, amount: float | None, credited: set[str]) -> dict:
    """The credits in US dollars at GitHub's published rate, beside the list price of the same sessions.

    ``usd`` is what Copilot recorded for the usage; ``list_usd`` is the list-price
    estimate of the same sessions' requests in the window, which leaves out
    ``list_unpriced_tokens``; ``cost_usd`` is the board's cost with those
    sessions at ``usd`` in place of their list price.
    """
    if amount is None:
        return {"usd": None, "usd_per_credit": USD_PER_AI_CREDIT, "list_usd": None, "list_unpriced_tokens": 0, "cost_usd": None}
    listed: float | None = None
    unpriced = 0
    for c in board.cells:
        if c.sid not in credited:
            continue
        if c.cost is not None:
            listed = (listed or 0.0) + c.cost
        else:
            unpriced += c.i + c.o + c.cr + c.cw
    usd = amount * USD_PER_AI_CREDIT
    return {
        "usd": round(usd, 2),
        "usd_per_credit": USD_PER_AI_CREDIT,
        "list_usd": _usd(listed),
        "list_unpriced_tokens": unpriced,
        "cost_usd": _usd((board.total.cost or 0.0) - (listed or 0.0) + usd),
    }


def _model_credits(models: dict, model: str) -> float | None:
    """Credits of one model in a day's split, over every spelling of its id."""
    wanted = canonical_model_id(model)
    amounts = [u.get("billing_amount") for m, u in models.items() if canonical_model_id(m) == wanted and isinstance(u, dict)]
    known = [a for a in amounts if a is not None]
    return sum(known) if known else None


def _unpriced_section(board: _Board) -> dict:
    """Tokens that carry no cost in the cost figures, per model with the reason: the model has no
    list price, or the source does not report what a price needs (the cost is not known)."""
    total = board.total.tokens
    tokens = sum(board.unpriced.values())
    return {
        "tokens": tokens,
        "share": _ratio(tokens, total),
        "models": [{"model": m, "tokens": t, "reason": why}
                   for (m, why), t in sorted(board.unpriced.items(), key=lambda kv: (-kv[1], kv[0]))],
    }


def _model_usage(usage: dict) -> dict:
    return {
        "requests": int(usage.get("requests") or 0),
        "input": int(usage.get("input_tokens") or 0),
        "output": int(usage.get("output_tokens") or 0),
        "cache_read": int(usage.get("cache_read_tokens") or 0),
        "cache_write": int(usage.get("cache_creation_tokens") or 0),
    }


def _fallback_pieces(row: dict, since: float, until: float) -> list[dict]:
    """A fallback session's usage in the window, one piece per local day it was active.

    Stored totals are for the whole life of the session. ``daily_json`` splits
    them by local day (and by model within a day), so each day lands where the
    session was active on that day: at the middle of its activity that day. A day
    with no activity in the window is left out. When the days do not add up to
    the totals, or there are none, the whole session is one piece at its last
    activity. ``last`` marks the piece that holds the turn and tool counts, which
    are stored for the session only.
    """
    last_ts = row["last_activity_at"]
    whole = [{"ts": last_ts, "models": _fallback_models(row), "last": True}]
    try:
        daily = json.loads(row.get("daily_json") or "{}")
    except ValueError:
        return whole if since <= last_ts <= until else []
    pieces: list[dict] = []
    totals = dict.fromkeys(("input", "output", "cache_read", "cache_write"), 0)
    last_day = datetime.fromtimestamp(last_ts).strftime("%Y-%m-%d")
    for day, values in daily.items() if isinstance(daily, dict) else ():
        try:
            lo = datetime.strptime(day, "%Y-%m-%d")
        except ValueError:
            return whole if since <= last_ts <= until else []
        models = {m: _model_usage(u) for m, u in (values.get("models") or {}).items() if isinstance(u, dict)}
        day_total = _model_usage(values)
        day_total["requests"] = sum(u["requests"] for u in models.values())
        for name in totals:
            totals[name] += day_total[name]
            if sum(u[name] for u in models.values()) != day_total[name]:
                models = {}
        if not models:
            models = {row["model"] or "unknown": day_total}
        start = max(lo.timestamp(), row["started_at"] or 0.0)
        end = min((lo + timedelta(days=1)).timestamp(), last_ts)
        mid = (start + end) / 2 if start <= end else lo.timestamp()
        pieces.append({"ts": mid, "models": models, "last": day == last_day})
    if not pieces or totals != {k: row[v] for k, v in _TOTAL_COLUMNS.items()}:
        return whole if since <= last_ts <= until else []
    if not any(p["last"] for p in pieces):
        pieces[-1]["last"] = True
    return [p for p in pieces if since <= p["ts"] <= until]


_TOTAL_COLUMNS = {"input": "input_tokens", "output": "output_tokens", "cache_read": "cache_read_tokens", "cache_write": "cache_creation_tokens"}


def _latency(board: _Board) -> dict:
    """Keep the original percentile interpolation over grouped values."""
    timed = sum(c.timed for c in board.cells)
    timed_first = sum(c.timed_first for c in board.cells)
    rows = [row for model in board.model_spellings()
            for row in board._history_series("requests.latency", requested_model=model)]
    by_model: dict[str, list[float]] = defaultdict(list)
    by_project: dict[str, list[float]] = defaultdict(list)
    by_bucket: list[list[float]] = [[] for _ in range(board.f.buckets)]
    by_spark: list[list[float]] = [[] for _ in range(SPARK_POINTS)]
    replies: list[float] = []
    firsts: list[float] = []
    project_of = board.session_project
    b_of, s_of = board.b_of, board.s_of

    for row in rows:
        durations = exact_values(row, "durations", "duration_count")
        firsts.extend(exact_values(row, "firsts", "first_count"))
        if durations:
            g = row["g"]
            replies.extend(durations)
            by_model[canonical_model_id(row["model"])].extend(durations)
            by_project[project_of.get(row["session_id"], "")].extend(durations)
            by_bucket[b_of[g]].extend(durations)
            by_spark[s_of[g]].extend(durations)
    for group in (replies, firsts, *by_model.values(), *by_project.values(), *by_bucket, *by_spark):
        group.sort()
    return {
        "replies": replies,
        "firsts": firsts,
        "reply_count": timed,
        "first_count": timed_first,
        "reply_max": max((c.longest or 0.0 for c in board.cells), default=0.0) or None,
        "first_max": max((c.longest_first or 0.0 for c in board.cells), default=0.0) or None,
        "by_model": by_model,
        "by_project": by_project,
        "by_bucket": by_bucket,
        "by_spark": by_spark,
    }


_UNSET: Any = object()


def _latency_row(what: str, values: list[float], count: Any = _UNSET, longest: float | None = None) -> dict:
    """One row of the latency table. Count and maximum are exact when the values are a sample."""
    return {
        "what": what,
        "count": len(values) if count is _UNSET else count,
        "p50_ms": _ms(_percentile(values, 0.50)),
        "p95_ms": _ms(_percentile(values, 0.95)),
        "p99_ms": _ms(_percentile(values, 0.99)),
        "max_ms": _ms(longest if longest is not None else values[-1] if values else None),
    }


def _latency_percentiles(what: str, percentiles: list, count: int, longest: float | None) -> dict:
    """One row of the latency table from percentiles the store computed: [p50, p95, p99]."""
    p50, p95, p99 = (list(percentiles) + [None, None, None])[:3]
    return {"what": what, "count": count, "p50_ms": _ms(p50), "p95_ms": _ms(p95), "p99_ms": _ms(p99),
            "max_ms": _ms(longest if count else None)}


@dataclass
class _Turns:
    count: int
    lengths_ms: list[float]
    longest_ms: float | None
    tokens: dict[tuple[str, float], int | None]
    starts: dict[str, list[float]]


def _turns(board: _Board, skill_rows: list[tuple]) -> _Turns:
    """Main-agent prompts, and the tokens and length of the turns anything on the board shows.

    A turn runs to the next prompt. Tokens are read for the newest prompts and for
    the turns a skill ran in; lengths come from a sample once there are many turns.
    """
    rows = sorted(
        (r["session_id"], r["ts"])
        for r in board.history.read("prompts.page", since=board.f.since, until=board.f.until,
                                    session_keys=board.history.keys(board.scope))
    ) if board.scope else []
    starts: dict[str, list[float]] = defaultdict(list)
    for sid, ts in rows:
        starts[sid].append(ts)
    every = 1 if _is_reported_history(board.conn) else max(1, math.ceil(len(rows) / MAX_TURN_SAMPLE))
    sampled = {rows[i] for i in range(0, len(rows), every)}
    wanted = set(sampled)
    wanted.update(sorted(rows, key=lambda r: r[1], reverse=True)[:MAX_PROMPTS])
    for _name, sid, ts, _agent in skill_rows:
        i = bisect.bisect_right(starts.get(sid, []), ts) - 1
        if i >= 0:
            wanted.add((sid, starts[sid][i]))
    end_of = board.f.until + 1
    triples = []
    for sid, ts in sorted(wanted):
        line = starts[sid]
        i = bisect.bisect_right(line, ts)
        node, raw = board.history.split(sid)
        triples.append((node or "", raw, ts, line[i] if i < len(line) else end_of))
    tokens: dict[tuple[str, float], int | None] = {}
    lengths: list[float] = []
    ends: dict[tuple[str, float], float] = {}
    # One read per spelling of the chosen model: a turn's parts add up, and it ends at its last request.
    for model in board.model_spellings() if triples else ():
        for row in board.history.read("requests.intervals", intervals=triples, requested_model=model):
            key, end = (row["session_id"], row["start_ts"]), row["end_ts"]
            tokens[key] = row["tokens"] if key not in tokens else (tokens[key] or 0) + (row["tokens"] or 0)
            if end is not None:
                ends[key] = max(end, ends.get(key, end))
    for (sid, ts), end in ends.items():
        if (sid, ts) in sampled and end > ts:
            lengths.append((end - ts) * 1000.0)
    lengths.sort()
    return _Turns(len(rows), lengths, None, tokens, starts)


# The (tool, detail) rows the board's tool table reads at most; more are counted as cut (``details_cut``).
MAX_DETAIL_GROUPS = 10_000


def _tool_details(board: _Board) -> list[dict]:
    """The window's calls per tool and detail (tools.details), for the sessions in scope."""
    if not board.scope:
        return []
    return board.history.read("tools.details", since=board.f.since, until=board.f.until,
                              session_keys=board.history.keys(board.scope), limit=MAX_DETAIL_GROUPS + 1)


def _tools_section(board: _Board, details: bool = True) -> dict:
    """The tool table: per tool its calls, failures, speed and trend, and with *details* its calls per detail
    (the program a command ran, the subagent type...: tools.details), which add up to the tool's calls."""
    reads = [lambda: board._history_series("tools.series")]
    if details:
        reads.append(lambda: _tool_details(board))
    rows, detail_list = (*_gather(board.conn, reads), [])[:2]
    by_tool: dict[str, list[dict]] = defaultdict(list)
    for item in detail_list[:MAX_DETAIL_GROUPS]:
        by_tool[item["tool_name"]].append({**item, "kind": item["detail_kind"]})
    fields = "tool_name g calls failures max_duration timed input_bytes input_count output_bytes output_count".split()
    n = board.f.buckets
    calls_bucket = [0] * n
    fail_bucket = [0] * n
    spark_calls = [0] * SPARK_POINTS
    spark_failed = [0] * SPARK_POINTS
    stats: dict[str, dict] = {}
    longest = 0.0
    timed_total = 0
    # The view's percentiles of the timed calls: [p50, p95] per tool, [p50, p95, p99] of all tools.
    percentiles: dict[str, list] = {}
    overall: list = []
    for source in rows:
        name, g, count, errs, slowest, timed, in_sum, in_n, out_sum, out_n = (source[k] for k in fields)
        percentiles[name] = source.get("tool_pct") or []
        overall = source.get("all_pct") or overall
        b, s = board.b_of[g], board.s_of[g]
        row = stats.setdefault(
            name, {"calls": 0, "failed": 0, "max": 0.0, "timed": 0, "trend": [0] * SPARK_POINTS, "in": [0, 0], "out": [0, 0]}
        )
        row["in"][0] += in_sum or 0
        row["in"][1] += in_n
        row["out"][0] += out_sum or 0
        row["out"][1] += out_n
        row["calls"] += count
        row["failed"] += errs
        row["max"] = max(row["max"], slowest or 0.0)
        row["timed"] += timed
        row["trend"][s] += count
        calls_bucket[b] += count
        fail_bucket[b] += errs
        spark_calls[s] += count
        spark_failed[s] += errs
        longest = max(longest, slowest or 0.0)
        timed_total += timed

    out = []
    servers = known_mcp_servers(stats)
    for name, row in sorted(stats.items(), key=lambda kv: (-kv[1]["calls"], kv[0]))[:MAX_LIST_ROWS]:
        p50, p95 = (percentiles.get(name) or [None, None])[:2]
        out.append(
            {
                "name": name,
                "server": is_server_tool(name),
                "calls": row["calls"],
                "failed": row["failed"],
                "fail_rate": _ratio(row["failed"], row["calls"]),
                "p50_ms": _ms(p50),
                "p95_ms": _ms(p95),
                "max_ms": _ms(row["max"]) if row["timed"] else None,
                "mcp_server": mcp_server_of(name, servers),
                "avg_input_bytes": round(row["in"][0] / row["in"][1]) if row["in"][1] else None,
                "avg_output_bytes": round(row["out"][0] / row["out"][1]) if row["out"][1] else None,
                "output_bytes": row["out"][0] if row["out"][1] else None,
                "trend": row["trend"],
                "details": detail_rows(by_tool.get(name)),
            }
        )
    return {
        "rows": out,
        "details_cut": len(detail_list) > MAX_DETAIL_GROUPS,
        "calls_by_name": {name: row["calls"] for name, row in stats.items()},
        "percentiles": overall,
        "timed": timed_total,
        "longest": longest or None,
        "calls_bucket": calls_bucket,
        "fail_bucket": fail_bucket,
        "spark_calls": spark_calls,
        "spark_failed": spark_failed,
    }


def _confirms_section(board: _Board, calls_by_name: dict[str, int] | None = None) -> dict:
    """How each tool call was let through, and how many calls carry no such record.

    ``not_reported`` is the tool calls of the Tool calls table minus the calls with a confirmation
    value, so the parts add up to the calls; a call is missing here when its stored row has an
    empty ``confirm`` (the source that wrote it reported no permission decision).
    """
    counts = {"auto": 0, "approved": 0, "denied": 0, "blocked": 0, "pending": 0}
    by_tool: dict[str, dict[str, int]] = defaultdict(lambda: {"auto": 0, "approved": 0, "denied": 0, "blocked": 0, "pending": 0})
    waits: dict[str, list[float]] = defaultdict(list)
    all_waits: list[float] = []
    # Calls with any confirmation value, pending included, per tool.
    recorded: dict[str, int] = defaultdict(int)
    for sid, name, confirm, calls, call_waits in board.confirm_counts:
        if sid not in board.scope:
            continue
        counts[confirm] = counts.get(confirm, 0) + calls
        recorded[name] += calls
        if confirm in by_tool[name]:
            by_tool[name][confirm] += calls
        # The cluster returns the waits of approved and denied calls only, and only those above zero.
        if call_waits:
            waits[name].extend(call_waits)
            all_waits.extend(call_waits)
    for group in (all_waits, *waits.values()):
        group.sort()
    reported = bool(by_tool) or bool(counts["pending"])
    pending = [
        {"agent_id": row["agent_key"], "name": row["name"], "target": row["target"], "since_ts": row["since_ts"]}
        for rows in board.pending_rows.values()
        for row in rows
    ]
    p95 = _percentile(all_waits, 0.95)
    not_reported = None
    if calls_by_name is not None:
        not_reported = sum(max(0, n - recorded.get(name, 0)) for name, n in calls_by_name.items())
        for name, n in calls_by_name.items():
            if n > recorded.get(name, 0):
                # A tool whose calls carry no confirmation still gets its row.
                by_tool.setdefault(name, {"auto": 0, "approved": 0, "denied": 0, "blocked": 0, "pending": 0})
    return {
        "not_reported": not_reported,
        # Nobody was asked about a call that a rule let through or stopped.
        "asked": counts["approved"] + counts["denied"] + counts["pending"] if reported else None,
        "blocked": counts["blocked"] if reported else None,
        "auto": counts["auto"] if reported else None,
        "approved": counts["approved"] if reported else None,
        "denied": counts["denied"] if reported else None,
        "p95_wait_s": None if p95 is None else round(p95 / 1000, 2),
        "pending": sorted(pending, key=lambda p: p["since_ts"], reverse=True)[:MAX_LIST_ROWS],
        "by_tool": [
            {
                "name": name,
                **row,
                "not_reported": None if calls_by_name is None else max(0, calls_by_name.get(name, 0) - recorded.get(name, 0)),
                "median_wait_s": (
                    None if not waits.get(name) else round(_percentile(waits[name], 0.5) / 1000, 2)
                ),
            }
            for name, row in sorted(by_tool.items(), key=lambda kv: (-sum(kv[1].values()), kv[0]))
        ],
    }


def _error_key_text(text: str | None) -> str:
    """A failure's first line with numbers and quoted values removed, so repeats group."""
    line = mask_secrets(text).strip().splitlines()[0] if (text or "").strip() else ""
    line = re.sub(r"\d+", "#", line)
    return line[:80]


def _tool_error_key(name: str, summary: str | None) -> str:
    return f"tool:{name}:{_error_key_text(summary)}"


_EXIT_CODE = re.compile(r"^exit code #", re.IGNORECASE)
# A group keeps at most this many of its distinct first lines to count them.
ERROR_VARIANTS = 1000


def _error_first_line(summary: str | None) -> str:
    return mask_secrets(summary).strip().splitlines()[0] if (summary or "").strip() else ""


def error_label(key: str, variants: Iterable[str] = ()) -> str:
    """What a group of failures is, in words: "Bash: non-zero exit, 6 codes", never its key.

    *variants*: the distinct first lines of the group's failures. A key stands for the lines that differ only
    in their numbers; an exit code is the number that tells them apart, so the label counts the codes.
    """
    kind, name, text = (key.split(":", 2) + ["", ""])[:3]
    if kind == "api":
        return " ".join(part for part in ("API error" if name in ("", "error") else f"API {name}", text) if part)
    if _EXIT_CODE.match(text):
        codes = {m.group(0) for line in variants if (m := re.search(r"-?\d+", line))}
        counted = f", {len(codes)} {'code' if len(codes) == 1 else 'codes'}" if codes else ""
        return f"{name}: non-zero exit{counted}"
    return f"{name}: {text.replace('#', 'N')}" if text else f"{name}: failed with no error text"


def _api_error_key(error_type: str | None, status: int | None) -> str:
    return f"api:{error_type or 'error'}:{status or ''}"


def _errors_section(board: _Board) -> tuple[list[dict], list[int], dict[str, int]]:
    groups: dict[str, dict] = {}
    known: dict[tuple[str, str | None], str] = {}
    scope = board.scope
    for sid, _aid, name, _target, summary, ts in board.failure_rows:
        if sid not in scope:
            continue
        key = known.get((name, summary))
        if key is None:
            key = known[(name, summary)] = _tool_error_key(name, summary)
        row = groups.get(key)
        if row is None:
            row = groups[key] = {
                "kind": "Tool",
                "count": 0,
                "agents": set(),
                "last_ts": ts,
                "sample": _one_line(summary, 200),
                "variants": set(),
            }
        if len(row["variants"]) < ERROR_VARIANTS:
            row["variants"].add(_error_first_line(summary))
        row["count"] += 1
        row["agents"].add(sid)
        row["last_ts"] = max(row["last_ts"], ts)
    api_bucket = [0] * board.f.buckets
    api_by_project: dict[str, int] = defaultdict(int)
    for source in (row for model in board.model_spellings()
                   for row in board._history_series("requests.error_series", requested_model=model)):
        error_type, status, sid, g, n, ts = (
            source[k] for k in ("error_type", "http_status", "session_id", "g", "calls", "last_ts")
        )
        api_bucket[board.b_of[g]] += n
        api_by_project[board.session_project.get(sid, "")] += n
        key = _api_error_key(error_type, status)
        row = groups.setdefault(
            key,
            {
                "kind": "API",
                "count": 0,
                "agents": set(),
                "last_ts": ts,
                "sample": " ".join(str(p) for p in (error_type, status) if p),
            },
        )
        row["count"] += n
        row["agents"].add(sid)
        row["last_ts"] = max(row["last_ts"], ts)
    rows = [{"key": key, **{k: v for k, v in row.items() if k != "variants"}, "agents": len(row["agents"]),
             "label": error_label(key, row.get("variants", ()))} for key, row in groups.items()]
    rows.sort(key=lambda r: (-r["count"], -r["last_ts"]))
    return rows[:MAX_LIST_ROWS], api_bucket, api_by_project


def _under_folder(path: str, folder: str) -> bool:
    key, root = project_key(path), project_key(folder)
    return bool(root) and (key == root or key.startswith(root.rstrip("/") + "/"))


def file_projects(paths: Iterable[str], projects: Iterable[str], *, resolve: bool = True) -> dict[str, str]:
    """The project of each changed file: the innermost known project that holds its path.

    A known project is a session's project resolved to its repository (an agent's worktree
    belongs to the repository git's common directory names, see ``project_root``), so a file
    in a worktree counts for its repository. A file outside every known project maps to ""
    (shown as outside any project): the session that wrote it does not make it that session's.
    """
    roots = sorted({(project_root(p) if resolve else p) or p for p in projects if p}, key=len, reverse=True)
    return {path: next((root for root in roots if _under_folder(path, root)), "") for path in paths}


def _changes_section(board: _Board) -> tuple[dict, dict[str, tuple[int, int]]]:
    selected = board.narrowed and board.only_session is None
    fields = ("path", "project_path", "added", "removed", "edits", "sessions", "last_ts", "session_id")
    rows = [tuple(r[k] for k in fields) + ((r["node_id"],) if board.history.qualified else ())
            for r in board._history_window("files.changes", restrict_sessions=selected,
                                           session_keys=board.history.keys(board.scope) if selected else [])]
    files = []
    added_any = removed_any = False
    added_total = removed_total = edits_total = 0
    known = [*board.session_project.values(), *(row[1] for row in rows)]
    owner = file_projects((row[0] for row in rows), known, resolve=not board.history.qualified)
    # The Projects table counts a change under the project its row is filed under, the key the project
    # filter keeps (stores/kusto/project_scope.py), so a project's row equals its filtered total.
    by_row_project: dict[str, list[int]] = defaultdict(lambda: [0, 0])
    unfiled: set[str] = set()
    for path, written_from, added, removed, edits, sessions, last_ts, sid, *nodes in rows:
        project = owner[path]
        filed = board.row_project(sid, written_from)
        if not filed:
            unfiled.add(path)
        if added is not None:
            by_row_project[filed][0] += int(added)
        if removed is not None:
            by_row_project[filed][1] += int(removed)
        files.append(
            {
                "path": path,
                "project": project,
                "lines_added": None if added is None else int(added),
                "lines_removed": None if removed is None else int(removed),
                "edits": edits,
                "sessions": sessions,
                "last_ts": last_ts,
                **({"node_id": node_label(nodes[0]), "id": identity(nodes[0], path)} if nodes else {}),
            }
        )
        edits_total += edits
        if added is not None:
            added_any = True
            added_total += int(added)
        if removed is not None:
            removed_any = True
            removed_total += int(removed)
    files.sort(key=lambda f: f["last_ts"], reverse=True)
    return (
        {
            "files": files[:MAX_LIST_ROWS],
            "totals": {
                "files": len(rows),
                "lines_added": added_total if added_any else None,
                "lines_removed": removed_total if removed_any else None,
                "edits": edits_total,
                # Changes filed under no project: the Projects rows plus these make the totals above.
                "outside_projects": {
                    "files": len(unfiled),
                    "lines_added": by_row_project[""][0] if "" in by_row_project else None,
                    "lines_removed": by_row_project[""][1] if "" in by_row_project else None,
                },
            },
        },
        {project: (a, r) for project, (a, r) in by_row_project.items() if project},
    )


# The text one Testing row carries: its label and its newest full command line together.
TEST_ROW_CHARS = 200
TEST_LABEL_CHARS = 80


def _tests_section(board: _Board) -> tuple[list[dict], list[int], list[int], dict[str, list[int]]]:
    passed = [0] * board.f.buckets
    failed = [0] * board.f.buckets
    commands: dict[str, dict] = {}
    labels: dict[str, str] = {}
    by_project: dict[str, list[int]] = defaultdict(lambda: [0, 0])
    for sid, _aid, ts, _name, target, is_error, exit_code, duration in board.test_rows:
        if sid not in board.scope:
            continue
        bad = _test_failed(is_error, exit_code)
        (failed if bad else passed)[board._bucket_of(ts)] += 1
        counts = by_project[board.session_project.get(sid, "")]
        counts[0] += 1
        counts[1] += 0 if bad else 1
        # A row is a runner and its target; runs that differ only in folder or environment are one row.
        label = labels.get(target)
        if label is None:
            label = labels[target] = _one_line(run_label(target), TEST_LABEL_CHARS)
        row = commands.setdefault(label, {"runs": 0, "failed": 0, "durations": [], "last_ts": ts,
                                          "full": target, "lines": set()})
        row["runs"] += 1
        row["failed"] += 1 if bad else 0
        row["lines"].add(target)
        if ts >= row["last_ts"]:
            row["last_ts"], row["full"] = ts, target
        if duration and duration > 0:
            row["durations"].append(duration)
    out = []
    for command, row in commands.items():
        state = "Passing" if not row["failed"] else "Failing" if row["failed"] == row["runs"] else "Flaky"
        out.append(
            {
                "command": command,
                # The newest full command line, within the 200 characters a row carried before.
                "full_command": _one_line(row["full"], TEST_ROW_CHARS - len(command)),
                "command_lines": len(row["lines"]),
                "runs": row["runs"],
                "failed": row["failed"],
                "median_ms": _ms(_percentile(sorted(row["durations"]), 0.5)),
                "state": state,
                "last_ts": row["last_ts"],
            }
        )
    out.sort(key=lambda r: r["last_ts"], reverse=True)
    return out[:MAX_LIST_ROWS], passed, failed, by_project


def _loop_models(board: _Board, loops: list[dict]) -> list[list[dict]]:
    """The requests of each loop's span, per model, in one read for all the loops.

    A read per loop reduced the versions of the whole requests table once per loop.
    """
    spans = []
    for loop in loops:
        sid, agent = loop["session_id"], loop["agent_id"]
        node, raw_sid = board.history.split(sid)
        # A subagent's loop is keyed by its address, "<session>/<agent>"; the store keeps the agent id.
        raw_agent = board.history.split(agent)[1].rpartition(AGENT_SEPARATOR)[2] if agent != sid else ""
        spans.append([node or "", raw_sid, raw_agent, float(loop["since_ts"]), float(loop["until_ts"])])
    by_span: dict[int, list[dict]] = defaultdict(list)
    if spans:
        for row in board.history.read("requests.loop_models", spans=spans):
            by_span[row["span_index"]].append(row)
    return [by_span[i] for i in range(len(spans))]


def _loop_rows(board: _Board) -> list[dict]:
    rows = []
    loops = board.visible_loops[:MAX_LOOP_ROWS]
    keys = [(loop["session_id"], loop["agent_id"]) for loop in loops]
    titles = board._titles(keys) if keys else {}
    models = _loop_models(board, loops)
    fields = "model input_tokens output_tokens cache_read_tokens cache_creation_tokens last_ts cost_usd".split()
    for loop, loop_models in zip(loops, models, strict=True):
        sid, agent = loop["session_id"], loop["agent_id"]
        tokens = None
        cost = None
        for row in loop_models:
            model, i, o, cr, cw, ts, stored = (row[k] for k in fields)
            tokens = (tokens or 0) + i + o + cr + cw
            cell_cost = _cost_of(stored, model, i, o, cr, cw, ts, row.get("cost_known"))
            if cell_cost is not None:
                cost = (cost or 0.0) + cell_cost
        status = board.status.get(sid) if agent == sid else board.sub_status.get((sid, agent))
        rows.append(
            {
                "agent_id": agent,
                "title": titles.get((sid, agent), _short(agent)),
                "status": status,
                "pattern": loop["pattern"],
                "repeats": loop["repeats"],
                "tokens": tokens,
                "cost_usd": _usd(cost),
                "since_ts": loop["since_ts"],
                "at_end": loop["at_end"],
            }
        )
    return rows


def _attention(board: _Board, loops: list[dict], agents: list[dict]) -> list[dict]:
    items = []
    for loop in loops:
        if loop["at_end"] and loop["status"] == "looping":
            items.append(
                {
                    "kind": "loop",
                    "agent_id": loop["agent_id"],
                    "title": loop["title"],
                    "detail": f"{loop['pattern']}, {loop['repeats']} times",
                    "tokens": loop["tokens"],
                    "cost_usd": loop["cost_usd"],
                    "since_ts": loop["since_ts"],
                }
            )
    for agent in agents:
        if agent["status"] == "waiting" and agent["pending"]:
            pending = agent["pending"]
            items.append(
                {
                    "kind": "waiting",
                    "agent_id": agent["id"],
                    "title": agent["title"],
                    "detail": " ".join(part for part in (pending["name"], pending["target"]) if part),
                    "tokens": _tokens_of(agent),
                    "cost_usd": agent["cost_usd"],
                    "since_ts": pending["since_ts"],
                }
            )
    return items


def _reported(value: int, tools: set[str], silent: frozenset[str]) -> int | None:
    """A 0 means unknown when no tool behind it reports this field."""
    return None if not value and tools and tools <= silent else value


def _tokens_of(row: dict) -> int | None:
    values = (row["input"], row["output"], row["cache_read"], row["cache_write"])
    return None if all(v is None for v in values) else sum(v or 0 for v in values)


def _prompts_section(board: _Board, turn_tokens: dict[tuple[str, float], int | None]) -> list[dict]:
    out = []
    historical = _is_reported_history(board.conn)
    native_ids = historical or getattr(board.conn, "_live_projection", False) is True
    if not board.scope:
        return out
    result = board.history.require_reader().read("prompts.page", {
        **node_scope(board.history.node), "since": board.f.since, "until": board.f.until, "preview": True,
        "session_keys": board.history.keys(board.scope), "limit": MAX_PROMPTS,
    })
    for row in board.history.identify(result.rows):
        ts, sid, aid, project, text, prompt_file = (
            row[k] for k in ("ts", "session_id", "agent_id", "project_path", "text", "prompt_file")
        )
        out.append(
            {
                **({"id": identity(row["node_id"], str(row["id"])), "node_id": node_label(row["node_id"])} if historical
                   else {"id": str(row["id"])} if native_ids else {}),
                "ts": ts,
                "session_id": sid,
                "agent_id": _agent_key(sid, aid),
                "project": project or board.session_project.get(sid, ""),
                "text": _one_line(text, PROMPT_PREVIEW_CHARS),
                "prompt_file": prompt_file,
                "tokens": turn_tokens.get((sid, ts)),
            }
        )
    return out


_disk_prompts_memo: dict[tuple[str, ...], tuple[float, tuple[list[tuple[str, str]], list[str]]]] = {}


USER_PROMPT_PROJECT = ""


def _setting_prompt_folders(settings_file: Path, base: Path) -> list[Path]:
    """Folders that chat.promptFilesLocations turns on, relative to ``base`` unless absolute or under ~."""
    from ..hook_removal import jsonc_loads

    try:
        data = jsonc_loads(settings_file.read_text(encoding="utf-8", errors="replace"))
    except (OSError, ValueError):
        return []
    locations = data.get("chat.promptFilesLocations") if isinstance(data, dict) else None
    if not isinstance(locations, dict):
        return []
    folders = []
    for raw, enabled in locations.items():
        if enabled is not True or not isinstance(raw, str) or any(c in raw for c in "*?[{"):
            continue
        path = Path(raw).expanduser()
        folders.append(path if path.is_absolute() else base / path)
    return folders


def _parent_folders(project: Path) -> list[Path]:
    """The project folder, then each parent up to the one with a .git folder (VS Code parent repository discovery).

    A project that holds its own .git folder is the repository root. With no .git folder in any
    parent, the project folder stands alone.
    """
    if (project / ".git").exists():
        return [project]
    chain = [project]
    for parent in project.parents:
        if parent == Path.home() or parent == parent.parent:
            break
        chain.append(parent)
        if (parent / ".git").exists():
            return chain
    return [project]


def _collect_prompt_files(folder: Path, suffix: str, root: Path | None) -> list[str]:
    """Files below ``folder`` with the suffix, relative to ``root``, or absolute when outside it or with no root. Bounded."""
    out: list[str] = []
    stack = [(folder, 0)]
    while stack and len(out) < MAX_PROMPT_FILES_PER_ROOT:
        current, depth = stack.pop()
        try:
            with os.scandir(current) as entries:
                for count, entry in enumerate(entries):
                    if count >= MAX_PROMPT_DIR_ENTRIES:
                        break
                    if entry.is_dir(follow_symlinks=False):
                        if depth < MAX_PROMPT_DEPTH:
                            stack.append((Path(entry.path), depth + 1))
                    elif entry.name.endswith(suffix) and entry.name != "SKILL.md":
                        try:
                            out.append(Path(entry.path).relative_to(root).as_posix() if root else entry.path)
                        except ValueError:
                            out.append(entry.path)
        except OSError:
            continue
    return sorted(out)


def _prompt_files_on_disk(projects: list[str]) -> tuple[list[tuple[str, str]], list[str]]:
    """((project, file), searched folders) for prompt files. Bounded and cached.

    Searched: each project folder and its parents up to the repository root, the folders that
    chat.promptFilesLocations adds (workspace and user settings), the VS Code user prompts
    folders, and the user commands folder. A file under the user folders has the project "".
    """
    from ..platforms import vscode_insiders_user_dir, vscode_user_dir

    key = tuple(sorted(p for p in projects if p))[:MAX_PROMPT_PROJECTS]
    cached = _disk_prompts_memo.get(key)
    if cached and time.monotonic() - cached[0] < DISK_TTL_S:
        return cached[1]
    found: list[tuple[str, str]] = []
    searched: list[str] = []
    seen: set[tuple[str, str]] = set()

    def look(folder: Path, suffix: str, project: str, root: Path | None) -> None:
        marker = (project, str(folder))
        if marker in seen:
            return
        seen.add(marker)
        label = _display_folder(folder)
        if label not in searched:
            searched.append(label)
        for file in _collect_prompt_files(folder, suffix, root):
            found.append((project, file))

    user_trees = [vscode_user_dir(), vscode_insiders_user_dir()]
    user_settings = [tree / "settings.json" for tree in user_trees]
    for tree in user_trees:
        look(tree / "prompts", ".prompt.md", USER_PROMPT_PROJECT, None)
        try:
            profiles = sorted((tree / "profiles").iterdir())[:MAX_PROMPT_DIR_ENTRIES]
        except OSError:
            profiles = []
        for profile in profiles:
            user_settings.append(profile / "settings.json")
            look(profile / "prompts", ".prompt.md", USER_PROMPT_PROJECT, None)
    home = Path.home()
    for folder, suffix in USER_PROMPT_DIRS:
        look(home / folder, suffix, USER_PROMPT_PROJECT, None)
    for settings_file in user_settings:
        for folder in _setting_prompt_folders(settings_file, home):
            look(folder, ".prompt.md", USER_PROMPT_PROJECT, None)
    for project in key:
        if _names_another_machine(project):
            continue
        root = Path(project)
        for base in _parent_folders(root):
            for folder, suffix, _tool in PROMPT_DIRS:
                look(base / folder, suffix, project, root)
        for folder in _setting_prompt_folders(root / ".vscode" / "settings.json", root):
            look(folder, ".prompt.md", project, root)
    _disk_prompts_memo.clear()
    _disk_prompts_memo[key] = (time.monotonic(), (found, searched))
    return found, searched


def _project_prompts(board: _Board, project_ids: list[str]) -> tuple[list[dict], list[str]]:
    reported = board.history.qualified
    restrict = board.narrowed
    rows = board.history.read("prompts.files", since=board.f.since, until=board.f.until,
                              restrict_sessions=restrict, session_keys=board.history.keys(board.scope) if restrict else [],
                              limit=MAX_LIST_ROWS if reported else 20_000, page=reported)
    if reported:
        return [
            {"node_id": node_label(r["node_id"]), "file": r["path"],
             "project": r["project_path"] or board.session_project.get(r["session_id"], ""),
             "uses": r["uses"], "last_ts": r["last_ts"]}
            for r in rows
        ], []
    used: dict[tuple[str, str], dict] = {}
    live = getattr(board.conn, "_live_projection", False) is True
    for r in rows:
        prompt_file, project, sid, n, last_ts = (r[key] for key in ("path", "project_path", "session_id", "uses", "last_ts"))
        project = project or board.session_project.get(sid, "")
        used[(project, _basename(prompt_file))] = {
            "file": prompt_file, "project": project, "uses": n, "last_ts": last_ts,
            **({"_history_file": prompt_file, "_configured_on_disk": False} if live else {}),
        }
    files, searched = _prompt_files_on_disk(project_ids)
    for project, file in files:
        if project == USER_PROMPT_PROJECT:
            continue
        key = (project, _basename(file))
        if key in used:
            used[key]["file"] = file
        else:
            used[key] = {"file": file, "project": project, "uses": 0, "last_ts": None}
        if live:
            used[key]["_configured_on_disk"] = True
    # A user-level file has no project: the projects that used it by name carry its path,
    # and one that no project used is listed once with no use.
    for project, file in files:
        if project != USER_PROMPT_PROJECT:
            continue
        name = _basename(file)
        users = [row for (proj, base), row in used.items() if base == name and row["uses"] and row["file"] == base]
        for row in users:
            row["file"] = file
            if live:
                row["_configured_on_disk"] = True
        if not users and not any(row["file"] == file for row in used.values()):
            used[(project, file)] = {"file": file, "project": project, "uses": 0, "last_ts": None}
        if live:
            for row in used.values():
                if row["file"] == file:
                    row["_configured_on_disk"] = True
    rows = sorted(used.values(), key=lambda r: (-r["uses"], r["project"], r["file"]))
    return rows[:MAX_LIST_ROWS], searched


def _skill_rows(board: _Board) -> list[tuple]:
    if not board.scope:
        return []
    return [
        (r["name"], r["session_id"], r["ts"], r["agent_id"])
        for r in board.history.read("skills.window", since=board.f.since, until=board.f.until,
                                    session_keys=board.history.keys(board.scope))
    ]


def _skills_section(board: _Board, skill_rows: list[tuple], turns: _Turns) -> list[dict]:
    """A skill's tokens are all tokens of the turns it ran in, each turn counted once per skill.

    Skills used in one turn each show that turn, so these figures must not be added up.
    """
    skills: dict[str, dict] = {}
    charged: set[tuple[str, str, float]] = set()
    for name, sid, ts, agent in skill_rows:
        row = skills.setdefault(name, {"name": name, "uses": 0, "tokens": None, "agents": set()})
        row["uses"] += 1
        row["agents"].add((sid, _agent_key(sid, agent)))
        row.setdefault("projects", set()).add(board.session_project.get(sid, ""))
        line = turns.starts.get(sid, [])
        i = bisect.bisect_right(line, ts) - 1
        if i < 0 or (name, sid, line[i]) in charged:
            continue
        charged.add((name, sid, line[i]))
        value = turns.tokens.get((sid, line[i]))
        if value is not None:
            row["tokens"] = (row["tokens"] or 0) + value
    out = [{**row, "agents": len(row["agents"])} for row in skills.values()]
    out = sorted(out, key=lambda r: (-r["uses"], r["name"]))[:MAX_LIST_ROWS]
    return [{**{k: v for k, v in row.items() if k != "projects"},
             **({} if _is_reported_history(board.conn) else _skill_file(row["name"], row["projects"]))} for row in out]


def _in_projects(row: dict, projects: tuple[str, ...]) -> bool:
    """files.inventory's own project rule: the file is filed under the project, or lies in its folder."""
    def fold(path: str, windows: bool) -> str:
        return (path.lower().replace("\\", "/") if windows else path).rstrip("/")

    for project in projects:
        key = project_key(project)
        windows = bool(PureWindowsPath(key).drive)
        if fold(str(row.get("project") or ""), windows) == key or fold(str(row.get("path") or ""), windows).startswith(key + "/"):
            return True
    return False


def _memory_files(board: _Board) -> list[dict]:
    """Every memory and instruction file that exists, each with its category.

    A file counts whenever it exists: the time window does not apply to it (it is not a record of
    one period), the project filter applies in the query before any page is cut, and the read is
    not cut at one page.
    """
    selected = set(stored_ids_for(board.f.tools)) if board.f.tools is not None else None
    fields = ("path", "tool", "scope", "tokens", "last_changed", "category", "mtime")
    # One chosen project is matched in the query; several are matched here by the same rule.
    one = board.f.projects[0] if len(board.f.projects) == 1 else ""
    folded = bool(one and PureWindowsPath(project_key(one)).drive)
    found = board.history.read("files.inventory", inventory_mode="memory", project_path_key=project_key(one),
                               fold_project=folded)
    if len(board.f.projects) > 1:
        found = [r for r in found if _in_projects(r, board.f.projects)]
    rows = [tuple(r[k] for k in fields) + ((r["node_id"],) if board.history.qualified else ()) for r in found]
    rows = [r for r in rows if selected is None or r[1] in selected]
    if not rows:
        return []
    writes: dict[str, tuple] = {}
    paths = sorted({r[0] for r in rows})
    fields = ("path", "added", "removed", "tool", "last_ts")
    write_rows = [tuple(r[k] for k in fields) + ((r["node_id"],) if board.history.qualified else ())
                  for r in board.history.read("files.changes", since=board.f.since, until=board.f.until,
                                              requested_paths=paths)]
    for path, added, removed, tool, ts, *nodes in write_rows:
        writes[identity(nodes[0], path) if nodes else path] = (added, removed, tool, ts)
    # A file counts as read only when a session's own record shows it loaded it (session_loaded_files).
    loaded: dict[str, tuple] = {}
    for r in board.history.read("files.loaded", since=board.f.since, until=board.f.until, requested_paths=paths):
        loaded[identity(r["node_id"], r["path"]) if board.history.qualified else r["path"]] = (
            int(r["sessions"] or 0), sorted(r["tools"] or []), r["last_ts"])
    projects = file_projects(paths, board.session_project.values(), resolve=not board.history.qualified)
    out = []
    for path, tool, scope, tokens, last_changed, category, mtime, *nodes in rows:
        key = identity(nodes[0], path) if nodes else path
        added, removed, changed_by, changed_ts = writes.get(key, (None, None, None, None))
        sessions, loaded_by, loaded_ts = loaded.get(key, (0, [], None))
        out.append(
            {
                "path": path,
                "project": _memory_project(path, scope, projects.get(path, "")),
                "category": category,
                **({"id": key, "node_id": node_label(nodes[0])} if nodes else {}),
                # The tool whose loading rules name the file, not evidence that a session read it.
                "declared_for": tool or None,
                "loaded_sessions": sessions,
                "loaded_by": loaded_by or None,
                "loaded_ts": loaded_ts,
                "scope": scope,
                "tokens": tokens,
                "lines_added": None if added is None else int(added),
                "lines_removed": None if removed is None else int(removed),
                "changed_by": changed_by,
                # A session's write in the time range; the file's own modified time; when aictl last scanned it.
                "changed_ts": changed_ts,
                "modified_ts": mtime or None,
                "scanned_ts": last_changed or None,
            }
        )
    return out


_CLAUDE_PROJECT_STORE = re.compile(r"[/\\]\.claude[/\\]projects[/\\]([^/\\]+)[/\\]")


def _memory_project(path: str, scope: str, project: str) -> str:
    """Which project a memory file is for, so same-named files (MEMORY.md) tell apart.

    Claude Code keeps a project's memory under ~/.claude/projects/<folder>/ and names the folder
    after the project's path; that folder name is shown as stored. Else the known project that
    holds the file, else "(global)" for a file of the global scope.
    """
    found = _CLAUDE_PROJECT_STORE.search(path or "")
    if found:
        return found.group(1)
    if project:
        return project
    return "(global)" if scope == "global" else ""


def _processes(board: _Board) -> list[dict]:
    snapshot = board.snapshot
    if snapshot is None:
        return []
    owner: dict[int, str] = {}
    for sid, live in board.live_by_sid.items():
        for pid in live["pids"]:
            owner[pid] = sid
    placeholder_of = {
        pid: (f"live:{group['tool']}:{group['project']}", f"{_label(group['tool'])}, no session data yet")
        for group in board.placeholders
        for pid in group["pids"]
    }
    selected = set(stored_ids_for(board.f.tools)) if board.f.tools is not None else None
    out = []
    titles = board._titles((sid, sid) for sid in set(owner.values()))
    for tool in getattr(snapshot, "tools", None) or []:
        if getattr(tool, "meta", False):
            continue
        tool_id = getattr(tool, "tool", "")
        if selected is not None and tool_id not in selected:
            continue
        for proc in getattr(tool, "processes", None) or []:
            pid = _proc_field(proc, "pid")
            sid = owner.get(pid)
            placeholder = placeholder_of.get(pid, (None, None))
            if board.narrowed and board.f.status != "all" and sid not in board.scope:
                continue
            if board.f.projects and (sid is None or not board.f.matches_project(board.session_project.get(sid))):
                continue
            out.append(
                {
                    "name": _proc_field(proc, "name"),
                    "pid": pid,
                    "tool": tool_id,
                    "agent_id": sid or placeholder[0],
                    "title": titles.get((sid, sid)) if sid else placeholder[1],
                    "cpu_percent": _as_number(_proc_field(proc, "cpu_pct")),
                    "mem_mb": _as_number(_proc_field(proc, "mem_mb")),
                }
            )
    out.sort(key=lambda p: -(p["cpu_percent"] or 0.0))
    return out[:MAX_LIST_ROWS]


def resource_rows(history: HistoryScope, f: Filters) -> list[dict]:
    """The sampled CPU and memory of the window per tool and bucket: the time and tool filters alone."""
    return history.read(
        "runtime.resources", since=f.since, until=f.until, grid=f.buckets, restrict_tools=f.tools is not None,
        requested_tools=list(stored_ids_for(f.tools)) if f.tools is not None else [],
    )


def _resource_series(board: _Board) -> tuple[dict, dict]:
    """CPU and memory per tool. Only the tool and time filters apply."""
    f = board.f
    rows = resource_rows(board.history, f)
    cpu: dict[str, list] = {}
    mem: dict[str, list] = {}
    for r in rows:
        tool, b, avg_cpu, avg_mem = (r[key] for key in ("tool", "b", "cpu", "mem"))
        cpu.setdefault(tool, [None] * f.buckets)[b] = None if avg_cpu is None else round(avg_cpu, 2)
        mem.setdefault(tool, [None] * f.buckets)[b] = None if avg_mem is None else round(avg_mem, 2)
    order = [t for t in board.tool_order if t in cpu] + sorted(t for t in cpu if t not in board.tool_order)
    return {t: cpu[t] for t in order}, {t: mem[t] for t in order}


_COVERAGE_TOOLS = ("copilot-cli", "copilot-vscode", "copilot-desktop", "copilot365", "claude-code", "codex-cli")


E, H, N, U, S, P, T, L = (
    "Exact",
    "Needs hooks",
    "Not reported",
    "Not checked",
    "Estimate",
    "Partial",
    "Totals only",
    "No line counts",
)


_STATE_WHY = {
    "Exact": "The tool's own records state this.",
    "Needs hooks": "Fills only when hooks or OTel export are on for this tool.",
    "Not reported": "The tool does not report this.",
    "Not checked": "No source for this was verified for this tool.",
    "Estimate": "Computed by aictl from other fields, not reported by the tool.",
    "Partial": "The tool reports this for only some records.",
    "Totals only": "The tool reports a total, not a value per agent.",
    "No line counts": "The tool records that a file changed, without line counts.",
    "No data": "The tool can report this, but the store holds no rows for it yet.",
}


# Row: key, label, the fact that proves data exists, then one state per tool in
# _COVERAGE_TOOLS order. From a survey of what each tool writes on disk or exports.
_COVERAGE_TABLE: tuple[tuple[str, str, str, tuple[str, ...]], ...] = (
    ("agents_running", "Agents running", "sessions", (E, E, E, N, E, E)),
    ("subagents", "Subagents, parent", "subagents", (E, E, E, N, E, E)),
    ("usage_by_model", "Usage by model per agent", "requests", (E, E, E, N, E, E)),
    ("messages", "Message counts", "requests", (E, E, E, N, E, E)),
    ("cost", "Cost", "requests", (S, S, S, N, S, S)),
    ("input", "Input, no cache", "requests", (E, E, E, N, E, E)),
    ("output", "Output", "requests", (E, E, E, N, E, E)),
    ("cache_read", "Cache read", "cache_read", (E, P, E, N, E, E)),
    ("cache_write", "Cache write", "cache_write", (E, N, E, N, E, E)),
    ("project", "Project", "requests", (E, E, E, N, E, E)),
    ("prompt_text", "Prompt text", "prompt_text", (E, E, E, N, H, E)),
    ("prompt_files", "Prompt files, usage", "prompt_files", (U, E, E, N, E, U)),
    ("skills", "Skills used", "skills", (E, S, E, N, H, S)),
    ("confirms", "Confirmations", "confirms", (E, H, E, N, H, U)),
    # Microsoft 365 Copilot runs in the cloud: no process on this machine belongs to it.
    ("cpu", "CPU", "processes", (E, E, E, N, E, E)),
    ("ram", "RAM", "processes", (E, E, E, N, E, E)),
    ("memory_files", "AI memory files", "memory_files", (U, E, U, N, E, E)),
    ("file_changes", "File changes, diffs", "file_lines", (T, E, E, N, H, S)),
    ("test_runs", "Test runs", "tool_calls", (E, E, E, N, H, E)),
    ("tool_calls", "Tool calls by name", "tool_calls", (E, H, E, N, H, E)),
    ("tool_failures", "Tool failures", "tool_calls", (E, E, E, N, H, E)),
    ("api_errors", "API errors, rate limits", "requests", (E, H, E, N, E, E)),
    ("reply_latency", "Response latency", "reply_latency", (E, H, E, N, H, E)),
    ("ttft", "Time to first token", "ttft", (E, H, E, N, N, E)),
    ("tool_duration", "Tool duration", "tool_duration", (E, H, E, N, H, E)),
    ("turn_duration", "Turn, session duration", "prompts", (E, H, E, N, H, E)),
    ("loops", "Loops", "tool_calls", (S, S, S, N, S, S)),
)


_facts_memo: dict[tuple, tuple[float, dict[str, set[str]]]] = {}


_facts_inflight: dict[tuple, Future] = {}


_sources_memo: dict[tuple, tuple[float, list[tuple]]] = {}


_facts_lock = threading.Lock()


# Run independent reads in parallel when the reader has network latency.
PARALLEL_READ_WORKERS = 8


def _latency_bound(conn: Any) -> bool:
    return getattr(conn, "_live_latency_bound", False) is True


def _gather(conn: Any, calls: list) -> list:
    """The results of *calls*, in order; concurrently when each one waits on the cluster."""
    if len(calls) < 2 or not _latency_bound(conn):
        return [call() for call in calls]
    from concurrent.futures import ThreadPoolExecutor

    from ..stores.kusto.client import query_memory_error

    def attempt(call):
        try:
            return call(), None
        except Exception as exc:  # noqa: BLE001 - sorted out below, so the other reads finish
            return None, exc

    with ThreadPoolExecutor(
        max_workers=min(PARALLEL_READ_WORKERS, len(calls)), thread_name_prefix="board-read"
    ) as pool:
        outcomes = list(pool.map(attempt, calls))
    results = []
    for call, (result, error) in zip(calls, outcomes, strict=True):
        if error is None:
            results.append(result)
        elif query_memory_error(error):
            # A small cluster can run out of memory only because the reads ran together:
            # the read that failed runs once more, alone, before the page is refused.
            results.append(call())
        else:
            raise error
    return results


_FAILED = object()


class _StagedReads:
    """Reads that all start together and are collected in stages, so early results can be used first.

    Like ``_gather``: on a cluster the calls run side by side, a read that ran out of
    query memory runs once more alone, and every read has finished when the block ends.
    """

    def __init__(self, conn: Any, calls: list) -> None:
        self._calls = calls
        self._pool: Any = None
        self._futures: list = []
        if len(calls) >= 2 and _latency_bound(conn):
            from concurrent.futures import ThreadPoolExecutor

            self._pool = ThreadPoolExecutor(
                max_workers=min(PARALLEL_READ_WORKERS, len(calls)), thread_name_prefix="board-read"
            )

    def __enter__(self) -> _StagedReads:
        if self._pool is not None:
            def attempt(call):
                try:
                    return call(), None
                except Exception as exc:  # noqa: BLE001 - sorted out in result(), so the other reads finish
                    return None, exc

            self._futures = [self._pool.submit(attempt, call) for call in self._calls]
        return self

    def __exit__(self, *_exc: Any) -> None:
        if self._pool is not None:
            self._pool.shutdown(wait=True)

    def result(self, index: int, errors: dict[int, Exception] | None = None) -> Any:
        """The result of call *index*. With *errors*, a store failure is recorded there and gives ``_FAILED``."""
        from ..stores.base import StoreError
        from ..stores.kusto.client import query_memory_error

        call = self._calls[index]
        try:
            if self._pool is None:
                return call()
            value, error = self._futures[index].result()
            if error is None:
                return value
            if not query_memory_error(error):
                raise error
            return call()
        except StoreError as exc:
            if errors is None:
                raise
            errors[index] = exc
            return _FAILED


# The board fields that need each optional section.
_LATE_FIELDS = {
    "skills_and_turns": ("latency", "prompts", "skills"),
    "changes": ("projects", "changes"),
    "loops": ("attention", "loops"),
}
LATE_FIELDS = tuple(sorted({field for fields in _LATE_FIELDS.values() for field in fields}))


# The reads of the call rows that may fail alone, and the board fields computed from each. A
# dotted name is one key of a field. The loops decide the looping status, so the agents, the
# KPIs (running, idle, loops) and the attention list need them; the projects count tests and loops.
_OPTIONAL_READS = {
    "tests": ("tests", "tests_piped", "series.tests", "projects"),
    "failures": ("errors",),
    "loops": ("loops", "attention", "agents", "kpis", "projects"),
    "pending": ("agents", "confirms", "attention"),
    "confirm_counts": ("confirms",),
}


def _read_name(view: str, params: dict) -> str | None:
    """The ``_OPTIONAL_READS`` name of a prefetched read, or None for a required read."""
    if view == "tools.confirm_counts":
        return "confirm_counts"
    if view == "tools.activity_rows" and params.get("kind_filter") in _OPTIONAL_READS:
        return params["kind_filter"]
    return None


def _unread_fields(unread: dict[str, str]) -> dict[str, str]:
    """The board fields left out because a read they need failed, each with that read's reason."""
    fields: dict[str, str] = {}
    for name in _OPTIONAL_READS:
        if name in unread:
            for field in _OPTIONAL_READS[name]:
                fields.setdefault(field, unread[name])
    return fields


def _without(payload: dict, fields: dict[str, str]) -> dict:
    """*payload* without the named fields; a dotted name removes one key of a field."""
    out = dict(payload)
    for field in fields:
        top, _, key = field.partition(".")
        if key and isinstance(out.get(top), dict):
            out[top] = {k: v for k, v in out[top].items() if k != key}
        elif not key:
            out.pop(top, None)
    return out


def _activity_facts(history: HistoryScope) -> dict[str, set[str]]:
    facts: dict[str, set[str]] = defaultdict(set)
    for row in history.read("board.activity_facts"):
        facts[row["tool"]].add(row["fact"])
    return facts


def _store_facts(memo_key: str, history: HistoryScope) -> dict[str, set[str]]:
    """Per tool, which kinds of rows exist in the store. This changes rarely.

    The read scans the whole store, so a stale answer is returned at once and read
    again in the background. Only the first caller of a key waits; others share its read.
    What a tool reports does not depend on the chosen projects: the read is never restricted to
    them, so a project's row says "not reported" in neither or both of the filtered and unfiltered board.
    """
    from .project_filter import unrestricted

    history = replace(history, reader=unrestricted(history.reader))
    key = (memo_key, history.reader, history.node, history.qualified)
    with _facts_lock:
        cached = _facts_memo.get(key)
        pending = _facts_inflight.get(key)
        if cached is not None:
            if pending is None and time.monotonic() - cached[0] >= FACTS_TTL_S:
                _facts_inflight[key] = Future()
                threading.Thread(target=_refresh_facts_quietly, args=(key, history), daemon=True,
                                 name="board-facts").start()
            return cached[1]
        if pending is None:
            _facts_inflight[key] = Future()
    if pending is not None:
        return pending.result()
    return _refresh_facts(key, history)


def _refresh_facts(key: tuple, history: HistoryScope) -> dict[str, set[str]]:
    with _facts_lock:
        future = _facts_inflight[key]
    try:
        result = dict(_activity_facts(history))
    except BaseException as exc:
        with _facts_lock:
            _facts_inflight.pop(key, None)
        future.set_exception(exc)
        raise
    with _facts_lock:
        _facts_memo[key] = (time.monotonic(), result)
        if len(_facts_memo) > MEMO_MAX_KEYS:
            _facts_memo.pop(next(iter(_facts_memo)))
        _facts_inflight.pop(key, None)
    future.set_result(result)
    return result


def _refresh_facts_quietly(key: tuple, history: HistoryScope) -> None:
    try:
        _refresh_facts(key, history)
    except Exception:  # noqa: BLE001 - the stale facts stay in use
        logger.debug("board facts refresh failed", exc_info=True)


# Tools whose usage aictl reads from session files on disk. With a ``history_days`` limit only
# files changed in that window are read, so older usage that the store does not already hold is missing.
_FILE_HISTORY_TOOLS = ("copilot-vscode", "copilot-cli", "copilot-desktop", "claude-code", "codex-cli")


def coverage_notes(tool_ids: list[str]) -> list[dict]:
    """Limits of the data that the table cannot show in a cell."""
    from ..platforms import load_config

    days = load_config().history_days
    if days <= 0:
        return []
    return [
        {
            "tool": tool,
            "text": f"{_label(tool)}: usage from files older than {days} days is not in the store, unless aictl recorded it earlier. aictl reads session files changed in the last {days} days.",
        }
        for tool in _FILE_HISTORY_TOOLS
        if tool in tool_ids
    ]


def coverage_rows(facts: dict[str, set[str]], tool_ids: list[str]) -> list[dict]:
    """One row per data point: what each tool can report, and whether the store shows it."""
    ids = list(tool_ids) + [t for t in _COVERAGE_TOOLS if t not in tool_ids]
    rows = []
    for key, label, fact, states in _COVERAGE_TABLE:
        cells = {}
        for tool in ids:
            state = states[_COVERAGE_TOOLS.index(tool)] if tool in _COVERAGE_TOOLS else U
            kinds = facts.get(tool, ())
            present = fact in kinds
            if key == "file_changes" and not present and "file_writes" in kinds and state in (E, S, H):
                state = L
            elif state == H and present:
                state = E
            elif state in (E, S, P, T) and not present:
                state = "No data"
            cells[tool] = {"state": state, "why": _STATE_WHY[state]}
        rows.append({"key": key, "label": label, "cells": cells})
    return rows


def _source_rows(history: HistoryScope, memo_key: str) -> list[tuple]:
    key = (memo_key, history.reader, history.node)
    with _facts_lock:
        cached = _sources_memo.get(key)
        if cached and time.monotonic() - cached[0] < FACTS_TTL_S:
            return cached[1]
    rows = [(r["tool"], r["source"], r["last_ts"]) for r in history.read("board.sources")]
    with _facts_lock:
        _sources_memo[key] = (time.monotonic(), rows)
        if len(_sources_memo) > MEMO_MAX_KEYS:
            _sources_memo.pop(next(iter(_sources_memo)))
    return rows


def _sources(source_rows: list[tuple], tool_ids: list[str], selected: set[str] | None, *, reported: bool = False) -> list[dict]:
    rows: dict[str, dict] = {}
    for tool, source, last_ts in source_rows:
        if selected is not None and tool not in selected:
            continue
        row = rows.setdefault(tool, {"tool": tool, "label": _label(tool), "names": set(), "last_data_ts": last_ts})
        if source:
            row["names"].add(source)
        row["last_data_ts"] = max(row["last_data_ts"] or 0, last_ts or 0) or None
    rank = {tool: i for i, tool in enumerate(tool_ids)}
    ordered = sorted(rows.values(), key=lambda r: (rank.get(r["tool"], len(rank)), r["tool"]))
    return [
        {
            "tool": r["tool"],
            "label": r["label"],
            "data_from": ", ".join(sorted(r["names"])) or None,
            "last_data_ts": r["last_data_ts"],
            "locations": [] if reported else _tool_locations(r["tool"]),
        }
        for r in ordered
    ]


def _tool_locations(tool: str) -> list[dict]:
    """The tool's home folders found on this machine, and how each was found."""
    from .. import tool_homes

    family = "copilot" if tool.startswith("copilot") else "claude" if tool.startswith("claude-code") else "codex" if tool.startswith("codex") else ""
    if not family:
        return []
    return [{"path": _display_folder(h.path), "found_by": h.found_by} for h in tool_homes.homes(family)]


def _reported_as(cells: Iterable[_Cell]) -> dict[str, list[dict]]:
    """Each canonical model id's stored spellings, with the tools that reported each one."""
    spellings: dict[str, dict[str, set[str]]] = defaultdict(lambda: defaultdict(set))
    for c in cells:
        spellings[c.model][c.reported or c.model].add(c.tool)
    return {
        model: [{"id": spelling, "tools": sorted(tools - {""})} for spelling, tools in sorted(seen.items())]
        for model, seen in spellings.items()
    }


# The owner's order of tools in the Tool menu and the coverage table; others follow by tokens.
TOOL_PRIORITY = ("copilot-cli", "copilot-desktop", "copilot-vscode", "claude-code")


def _options(board: _Board, stored_tools: Iterable[str] = ()) -> dict:
    """The filter menus, from the time range alone so a filter never hides its own choices.

    The Tool menu also lists every tool with any stored session (``stored_tools``, from
    board.sources) or a live process, with 0 agents when none ran in the time range.
    """
    tool_agents: dict[str, set[str]] = defaultdict(set)
    tool_tokens: dict[str, int] = defaultdict(int)
    project_agents: dict[str, set[str]] = defaultdict(set)
    project_names: dict[str, str] = {}
    model_agents: dict[str, set[str]] = defaultdict(set)

    def project_name(path: str) -> str:
        return project_names.setdefault(project_key(path), path)

    for c in board.all_cells:
        agent = _agent_key(c.sid, c.aid)
        tool_agents[c.tool].add(agent)
        tool_tokens[c.tool] += c.i + c.o + c.cr + c.cw
        project_agents[project_name(c.project)].add(agent)
        model_agents[c.model].add(agent)
    for sid, agents in board.agents_by_root.items():
        if not sid:
            continue
        keys = {sid, *agents}
        tool_agents[board.session_tool.get(sid, "")].update(keys)
        project_agents[project_name(board.session_project.get(sid, ""))].update(keys)
    # A running tool with no session in this time is still a choice in the Tool menu.
    for group in board.placeholders:
        tool_agents[group["tool"]].update(())
    for live in board.live_sessions:
        if live.get("tool") and not live.get("ended"):
            tool_agents[str(live["tool"])].update(())
    for tool in stored_tools:
        if tool and not is_unattributed(tool):
            tool_agents[tool].update(())
    tool_agents.pop("", None)
    project_agents.pop("", None)
    model_agents.pop("", None)

    def ordered(groups: dict[str, set[str]]) -> list[dict]:
        return [{"id": k, "agents": len(v)} for k, v in sorted(groups.items(), key=lambda kv: (-len(kv[1]), kv[0]))]

    rank = {tool: i for i, tool in enumerate(TOOL_PRIORITY)}
    tools = sorted(tool_agents.items(), key=lambda kv: (
        rank.get(kv[0], len(rank)), -tool_tokens.get(kv[0], 0), -len(kv[1]), kv[0]))
    reported = _reported_as(board.all_cells)
    return {
        "tools": [{"id": k, "label": _label(k), "agents": len(v)} for k, v in tools],
        "projects": ordered(project_agents),
        "models": [m | {"reported_as": reported.get(m["id"], [])} for m in ordered(model_agents)],
    }


def _count_agents(board: _Board, sids: Iterable[str]) -> int:
    return sum(1 + sum(1 for a in board.agents_by_root.get(sid, ()) if a != sid) for sid in sids)


def compute_board(
    db: Any,
    filters: Filters,
    snapshot: Any = None,
    now: float | None = None,
    *,
    history: HistoryScope | None = None,
    charts_only: bool = False,
    on_partial: Any = None,
    field_errors: dict[str, str] | None = None,
) -> dict:
    """Project one history window for the live board or a historical read.

    *on_partial(fields, pending)*, when given, receives the board fields that are complete
    before the slower sections finish; *pending* names the fields still to come (``LATE_FIELDS``).
    A field is in *fields* only when every input it is computed from is complete.

    *field_errors*, when given, makes the optional sections of ``_LATE_FIELDS`` optional: a
    store failure in one leaves its fields out of the board and names them here with the
    reason. Without it, any failed read fails the whole board.
    """
    from .project_filter import resolve, scoped

    history = history or HistoryScope.local(db)
    if filters.repos:
        # The live board keeps the chosen repositories: their projects are read again with each board.
        filters = replace(filters, projects=resolve(history, filters.projects, filters.repos), repos=())
    history = scoped(history, filters.projects)
    now = time.time() if now is None else now
    history.require_reader()
    from types import SimpleNamespace

    conn = SimpleNamespace(_reported_history=history.qualified, _live_latency_bound=True,
                           _live_projection=getattr(db, "_live_projection", False) is True)
    memo_key = str(getattr(db, "_path", "memory"))
    facts = _store_facts(memo_key, history)
    board = _Board(conn, filters, now, snapshot, facts=facts, history=history).load(
        charts_only=charts_only, optional=field_errors is not None)
    unread = _unread_fields(board.unread)
    if unread:
        logger.warning("Board reads failed; their fields are left out: %s",
                       mask_secrets("; ".join(f"{k}: {v}" for k, v in board.unread.items()))[:600])
        field_errors.update(unread)

    # The sections read the loaded board and the store; none changes the board, so on a
    # cluster they run side by side. The charts need neither the rows nor the comparison.
    # The early sections come first: the board can be shown from them while the late ones run.
    early = [
        lambda: _latency(board),
        lambda: _tools_section(board, not charts_only),
        lambda: _errors_section(board),
        lambda: _tests_section(board),
        lambda: _resource_series(board),
    ]
    late = {
        "skills_and_turns": lambda: skills_and_turns(board),
        "changes": lambda: _changes_section(board),
        "loops": lambda: _loop_rows(board),
    }
    calls = early if charts_only else [*early, board.agents, *late.values()]
    with _StagedReads(conn, calls) as reads:
        latency, tool_section, errors_section, tests_section, resources = (
            reads.result(i) for i in range(len(early)))
        if charts_only:
            return _without(chart_fields(board, now, latency, tool_section, errors_section, tests_section, resources),
                            unread)
        agents = reads.result(len(early))
        early_fields = _merge(
            usage_part(db, board, now), tools_part(board, tool_section), status_part(board),
            speed_part(board, latency), errors_part(board, errors_section), tests_part(board, tests_section),
            resources_part(db, board, resources), confirms_part(board, tool_section), agents_part(agents),
            files_part(board), project_prompts_part(board), *sources_parts(board, history, facts, memo_key),
        )
        early_fields = _without(early_fields, unread)
        if on_partial is not None:
            on_partial(early_fields, [name for name in LATE_FIELDS if name not in unread])
        failures: dict[int, Exception] | None = None if field_errors is None else {}
        first = len(early) + 1
        results = {name: reads.result(first + i, failures) for i, name in enumerate(late)}
    for i, name in enumerate(late):
        if field_errors is not None and failures and (error := failures.get(first + i)) is not None:
            reason = str(error) or type(error).__name__
            logger.warning("Board section %s failed; its fields are left out: %s", name, mask_secrets(reason)[:600])
            field_errors.update({field: reason for field in _LATE_FIELDS[name] if field not in unread})
    late_parts = []
    if (turns := results["skills_and_turns"]) is not _FAILED:
        late_parts += [prompts_part(board, turns),
                       latency_part(board, latency, tool_section, turns, run_lengths(board, history, agents))]
    if (changes := results["changes"]) is not _FAILED:
        late_parts += [changes_part(changes),
                       projects_part(board, latency, tests_section, errors_section, changes[1])]
    if (loops := results["loops"]) is not _FAILED:
        late_parts += [loops_part(loops), attention_part(board, loops, agents)]
    return _without(_merge(early_fields, *late_parts), unread)


def skills_and_turns(board: _Board) -> tuple[list[tuple], _Turns]:
    rows = _skill_rows(board)
    return rows, _turns(board, rows)


def _merge(*parts: dict) -> dict:
    """One board from parts that each hold some of its fields; a field split by key is joined by key.

    Two parts never hold the same value: that would make which one is shown depend on the order.
    """
    out: dict = {}
    for part in parts:
        for name, value in part.items():
            if name not in out:
                out[name] = value
            elif isinstance(out[name], dict) and isinstance(value, dict):
                out[name] = _merge(out[name], value)
            else:
                raise ValueError(f"Two board parts hold the field {name}")
    return out


# ── The board's parts. Each takes the inputs it is computed from and returns some of the board's
# fields; the single board joins them all, a section (board_sections.py) the ones it answers. ──


@dataclass
class _Prompts:
    bucket: list[int]
    spark: list[int]
    by_project: dict[str, int]
    total: int
    fallback_total: int
    # Estimated tokens of the prompts per project, and how many prompts were sized by their stored, cut text.
    tokens_by_project: dict[str, int]
    cut_by_project: dict[str, int]


def _prompt_counts(board: _Board) -> _Prompts:
    """Prompts per bucket and per project."""
    user_bucket = list(board.fallback_user_buckets)
    user_spark = [0] * SPARK_POINTS
    prompts_by_project: dict[str, int] = defaultdict(int)
    prompt_total = 0
    for sid, _aid, b, s, count, _tool, project in board.prompt_rows:
        if sid in board.scope:
            user_bucket[b] += count
            user_spark[s] += count
            prompts_by_project[board.row_project(sid, project)] += count
            prompt_total += count
    for c in board.cells:
        if c.estimated:
            user_spark[c.s] += c.user
    tokens_by_project: dict[str, int] = defaultdict(int)
    cut_by_project: dict[str, int] = defaultdict(int)
    for sid, project, tokens, cut in board.prompt_token_rows:
        if sid in board.scope:
            tokens_by_project[board.row_project(sid, project)] += tokens
            cut_by_project[board.row_project(sid, project)] += cut
    return _Prompts(user_bucket, user_spark, prompts_by_project, prompt_total, sum(board.fallback_user.values()),
                    tokens_by_project, cut_by_project)


@dataclass
class _Tallies:
    calls_by_project: dict[str, int]
    fails_by_project: dict[str, int]
    roles: dict[str, dict]
    calls_total: int
    failures_total: int
    agents_by_project: dict[str, set[str]]


def _agent_tallies(board: _Board) -> _Tallies:
    """Agents' tool numbers per project and per role."""
    calls_by_project: dict[str, int] = defaultdict(int)
    fails_by_project: dict[str, int] = defaultdict(int)
    role_rows: dict[str, dict] = defaultdict(
        lambda: {"runs": 0, "msgs": 0, "input": 0, "tokens": 0, "cost": None, "calls": 0, "failed": 0}
    )
    calls_total = 0
    failures_total = 0
    agents_by_project: dict[str, set[str]] = defaultdict(set)
    # An agent counts for each project it has rows under: its model calls, its tool calls, its prompts.
    for c in board.cells:
        if c.sid in board.scope:
            agents_by_project[c.project].add(_agent_key(c.sid, c.aid))
    for sid, aid, _b, _s, _n, _tool, project in board.prompt_rows:
        if sid in board.scope:
            agents_by_project[board.row_project(sid, project)].add(_agent_key(sid, aid))
    for sid in board.scope:
        for agent in {sid, *board.agents_by_root.get(sid, ())}:
            agg = board.tool_agg.get((sid, agent))
            # The agent's tool calls count for the project they are filed under, the key the filter keeps.
            project = board.row_project(sid, agg.project if agg else "")
            if agg:
                agents_by_project[project].add(agent)
            own_calls = agg.n if agg else 0
            own_fails = agg.errs if agg else 0
            usage = board.by_key.get((sid, agent))
            kind = "Main agents" if agent == sid else board.agent_kind(sid, agent)
            role = role_rows[kind]
            role["runs"] += 1
            fallback_calls = board.fallback_tools.get(sid, 0) if agent == sid else 0
            fallback_user = board.fallback_user.get(sid, 0) if agent == sid else 0
            role["msgs"] += (usage.calls if usage else 0) + own_calls + fallback_calls + fallback_user
            role["msgs"] += board.prompt_agg.get((sid, agent), 0)
            role["calls"] += own_calls
            role["failed"] += own_fails
            if usage:
                role["tokens"] += usage.tokens
                if usage.cost is not None:
                    role["cost"] = (role["cost"] or 0.0) + usage.cost
            calls_by_project[project] += own_calls
            fails_by_project[project] += own_fails
            calls_total += own_calls + fallback_calls
            failures_total += own_fails
    # A tool that reports only a session's totals: its calls count for the project its usage is filed under.
    for c in board.cells:
        if c.estimated and c.sid in board.scope:
            calls_by_project[c.project] += c.tools_fallback
    return _Tallies(calls_by_project, fails_by_project, role_rows, calls_total, failures_total, agents_by_project)


def _scope_tools(board: _Board) -> set[str]:
    return {board.session_tool.get(sid, "") for sid in board.scope}


@dataclass
class _Known:
    """Which null rule applies to the whole board. Needs the board's facts (``_Board.use_facts``)."""

    calls: bool
    tool_calls: int | None
    failures: int | None
    user: bool


def _known(board: _Board, tallies: _Tallies, prompts: _Prompts) -> _Known:
    scope_tools = _scope_tools(board)
    calls_known = bool(scope_tools & board.tools_with_calls) or bool(tallies.calls_total)
    return _Known(
        calls=calls_known,
        tool_calls=tallies.calls_total if calls_known else None,
        failures=tallies.failures_total if bool(scope_tools & board.tools_with_calls) else None,
        user=bool(scope_tools & board.tools_with_prompts) or bool(prompts.fallback_total),
    )


def _tool_lines(board: _Board, tool_section: dict) -> tuple[list[int], list[int]]:
    """Tool calls per time bucket and per spark point, with the calls of sessions known only by their totals."""
    spark = list(tool_section["spark_calls"])
    for c in board.cells:
        if c.estimated:
            spark[c.s] += c.tools_fallback
    bucket = [calls + extra for calls, extra in zip(tool_section["calls_bucket"], board.fallback_tool_buckets, strict=True)]
    return bucket, spark


def _range_field(board: _Board, now: float) -> dict:
    f, n = board.f, board.f.buckets
    return {
        "since": f.since, "until": f.until, "bucket_s": f.bucket_s,
        "bucket_starts": [f.since + i * f.bucket_s for i in range(n)],
        "partial_bucket": n - 1 if f.until > now and n else None,
    }


def _usage_series(board: _Board) -> dict:
    scope_tools = _scope_tools(board)
    split = _split_series(board)
    cross, split["cross"] = _cross_series(board)
    return {
        "tokens": {
            "cache_read": [u.cache_read for u in board.bucket],
            "input": [u.input for u in board.bucket],
            "cache_write": [_reported(u.cache_write, scope_tools, _NO_CACHE_WRITE) for u in board.bucket],
            "output": [u.output for u in board.bucket],
        },
        "cost": {
            "by_tool": {
                t: [_usd(v) for v in board.cost_by_tool[t]] for t in board.tool_order if t in board.cost_by_tool
            },
            "by_project": {
                p: [_usd(v) for v in values]
                for p, values in sorted(board.cost_by_project.items(), key=lambda kv: -board.by_project[kv[0]].tokens)
            },
            "by_model": {
                m: [_usd(v) for v in values]
                for m, values in sorted(board.cost_by_model.items(), key=lambda kv: -board.by_model[kv[0]].tokens)
            },
        },
        "cached_share": [u.cached_share for u in board.bucket],
        "split": split,
        "cross": cross,
    }


# ── Usage split by model, vendor, project, tool and reporting node ──
#
# The request cells are already summed by the store per session, agent, model and step of the time grid
# (``requests.cells``); each cell knows its model, tool and project. A split sums those cells per group:
# it changes what the usage panels draw, never what the board reads.

SPLIT_DIMENSIONS = ("model", "vendor", "project", "tool", "node")
# The usage table splits by these; a tool's usage is the Tools panel's.
TABLE_DIMENSIONS = ("model", "vendor", "project", "node")
# Groups drawn per chart; the rest are summed into one "Other (n)" series.
SPLIT_TOP = 5
# A group's cache hit rate in a bucket needs this much input of all kinds (input, cache read and cache
# write tokens); with less it is a gap, not a 0 % or 100 % drawn from a request or two.
MIN_CACHE_RATE_INPUT = 10_000
# Model ids named per vendor group and folded group keys named per "Other (n)".
MAX_NAMED = 20


def split_key(dimension: str, cell: _Cell) -> str:
    """The group of *cell* in one usage split."""
    if dimension == "model":
        return cell.model
    if dimension == "vendor":
        return model_vendor(cell.model)
    if dimension == "node":
        return cell.node
    return cell.project if dimension == "project" else cell.tool


class _GroupSeries:
    """One group's request cells summed per time bucket."""

    __slots__ = ("tokens", "requests", "input_all", "cache_read", "cost", "models")

    def __init__(self, n: int) -> None:
        self.tokens = [0] * n
        self.requests = [0] * n
        self.input_all = [0] * n
        self.cache_read = [0] * n
        self.cost: list[float | None] = [None] * n
        self.models: set[str] = set()

    def add(self, c: _Cell) -> None:
        b = c.b
        self.tokens[b] += c.i + c.o + c.cr + c.cw
        self.requests[b] += c.n
        self.input_all[b] += c.i + c.cr + c.cw
        self.cache_read[b] += c.cr
        if c.cost is not None:
            self.cost[b] = (self.cost[b] or 0.0) + c.cost
        self.models.add(c.model)


def _cache_rate(cache_read: int, input_all: int) -> float | None:
    return round(cache_read / input_all, 4) if input_all >= MIN_CACHE_RATE_INPUT else None


def _sum_lists(lists: list[list], n: int) -> list:
    """Bucket sums of several groups' values; a bucket where none has a value stays None."""
    out: list = [None] * n
    for values in lists:
        for i, value in enumerate(values):
            if value is not None:
                out[i] = value if out[i] is None else out[i] + value
    return out


def _split_series(board: _Board) -> dict:
    """Per split, per measure: the top groups by that measure, then one "Other (n)" entry for the rest.

    An entry is ``{"key", "values"}``; the folded entry has ``key`` None, ``other`` (how many groups)
    and ``members`` (their keys). A vendor entry names its ``models``. The entries of a measure add up
    to the board's total of it: tokens to ``kpis.tokens``, cost to ``kpis.cost_usd``, messages to the
    model requests (``series.messages.assistant``). The cache hit rate is cached input over all input
    of the group per bucket, a gap below ``MIN_CACHE_RATE_INPUT``.
    """
    n = board.f.buckets
    groups: dict[str, dict[str, _GroupSeries]] = {dim: {} for dim in SPLIT_DIMENSIONS}
    for c in board.cells:
        for dim in SPLIT_DIMENSIONS:
            key = split_key(dim, c)
            found = groups[dim].get(key)
            if found is None:
                found = groups[dim][key] = _GroupSeries(n)
            found.add(c)

    def entries(dim: str, measure: str) -> list[dict]:
        def total(g: _GroupSeries) -> float:
            values = g.input_all if measure == "cached_share" else getattr(g, measure)
            return sum(v for v in values if v is not None)

        ranked = sorted(((k, g) for k, g in groups[dim].items() if total(g) > 0), key=lambda kv: (-total(kv[1]), kv[0]))
        shown, rest = ranked[:SPLIT_TOP], ranked[SPLIT_TOP:]

        def values(parts: list[_GroupSeries]) -> list:
            if measure == "cached_share":
                cr = _sum_lists([g.cache_read for g in parts], n)
                ia = _sum_lists([g.input_all for g in parts], n)
                return [_cache_rate(cr[i] or 0, ia[i] or 0) for i in range(n)]
            summed = _sum_lists([getattr(g, measure) for g in parts], n)
            if measure == "cost":
                return [_usd(v) for v in summed]
            return [v or 0 for v in summed]

        def named(parts: list[_GroupSeries]) -> dict:
            return {"models": sorted(set().union(*(g.models for g in parts)))[:MAX_NAMED]} if dim == "vendor" else {}

        out = [{"key": k, "values": values([g]), **named([g])} for k, g in shown]
        if rest:
            out.append({"key": None, "other": len(rest), "members": [k for k, _ in rest][:MAX_NAMED],
                        "values": values([g for _, g in rest]), **named([g for _, g in rest])})
        return out

    return {dim: {measure: entries(dim, measure) for measure in ("tokens", "cached_share", "cost", "requests")}
            for dim in SPLIT_DIMENSIONS}


# Rows of series.cross; past it the projects with the fewest tokens are folded into one null project.
MAX_CROSS_ROWS = 4000


def _cross_series(board: _Board) -> tuple[dict, dict]:
    """The original seven-field ``series.cross`` and the node-aware ``series.split.cross``.

    The latter appends an index into ``nodes`` at row[7]. Keep the old table aggregated across
    nodes: two nodes reporting identical coordinates were one row, and still are.
    """
    sums: dict[tuple, list] = {}
    by_node: dict[tuple, list] = {}
    totals: dict[str, dict[str, int]] = {dim: defaultdict(int) for dim in ("model", "project", "tool", "node")}
    for c in board.cells:
        tokens = c.i + c.o + c.cr + c.cw
        key = (c.b, c.model, c.project, c.tool)
        if tokens or c.n or c.cost is not None:
            for table, coordinate in ((sums, key), (by_node, (*key, c.node))):
                row = table.get(coordinate)
                if row is None:
                    table[coordinate] = [tokens, c.n, c.cost]
                else:
                    row[0] += tokens
                    row[1] += c.n
                    if c.cost is not None:
                        row[2] = (row[2] or 0.0) + c.cost
        totals["model"][c.model] += tokens
        totals["project"][c.project] += tokens
        totals["tool"][c.tool] += tokens
        totals["node"][c.node] += tokens
    return _cross_table(sums, totals, False), _cross_table(by_node, totals, True)


def _cross_table(sums: dict[tuple, list], totals: dict[str, dict[str, int]], with_node: bool) -> dict:
    """Rank the index lists and fold the smallest projects independently for each table's row budget."""

    def ranked(dim: str, used: set[str]) -> list[str]:
        return sorted(used, key=lambda k: (-totals[dim][k], k))

    models = ranked("model", {k[1] for k in sums})
    projects = ranked("project", {k[2] for k in sums})
    tools = ranked("tool", {k[3] for k in sums})
    nodes = ranked("node", {k[4] for k in sums}) if with_node else []
    node_i = {v: i for i, v in enumerate(nodes)}
    kept = len(projects)
    if len(sums) > MAX_CROSS_ROWS:
        # Rows if the first k projects are kept: their own rows, plus the folded rest's (bucket, model, tool).
        keys: dict[str, set] = defaultdict(set)
        for b, m, p, *tail in sums:
            keys[p].add((b, m, *tail))
        own = [len(keys[p]) for p in projects]
        folded_rows = [0] * len(projects)
        union: set = set()
        for i in range(len(projects) - 1, -1, -1):
            union |= keys[projects[i]]
            folded_rows[i] = len(union)
        kept, own_rows = 0, 0
        for k in range(1, len(projects)):
            own_rows += own[k - 1]
            if own_rows + folded_rows[k] <= MAX_CROSS_ROWS:
                kept = k
    model_i = {m: i for i, m in enumerate(models)}
    project_i = {p: i for i, p in enumerate(projects[:kept])}
    tool_i = {t: i for i, t in enumerate(tools)}
    folded = len(projects) - kept
    rows: dict[tuple, list] = {}
    for (b, m, p, t, *node), (tokens, requests, cost) in sums.items():
        key = (b, model_i[m], project_i.get(p, kept), tool_i[t], *(node_i[n] for n in node))
        row = rows.get(key)
        if row is None:
            rows[key] = [tokens, requests, cost]
        else:
            row[0] += tokens
            row[1] += requests
            if cost is not None:
                row[2] = (row[2] or 0.0) + cost
    return {
        "models": models,
        "vendors": [model_vendor(m) for m in models],
        "projects": [*projects[:kept], *([None] if folded else [])],
        "tools": tools,
        **({"nodes": nodes} if with_node else {}),
        "rows": [[*key[:4], tokens, requests, _usd(cost), *key[4:]]
                 for key, (tokens, requests, cost) in sorted(rows.items())],
        "folded_projects": folded,
    }


def _usage_by(board: _Board) -> dict:
    """The usage table, one row per model, vendor, project or node, the costliest first.

    Rows past ``MAX_LIST_ROWS`` are summed into one ``Other (n)`` row (``key`` None), so the rows add up
    to the board's totals. ``cost_share`` is the row's part of the priced cost of the board.
    """
    out: dict[str, list[dict]] = {}
    for dim in TABLE_DIMENSIONS:
        cells: dict[str, list[_Cell]] = defaultdict(list)
        usage: dict[str, _Usage] = defaultdict(_Usage)
        for c in board.cells:
            key = split_key(dim, c)
            cells[key].append(c)
            usage[key].add(c)
        ranked = sorted(usage, key=lambda k: (usage[k].cost is None, -(usage[k].cost or 0.0), -usage[k].tokens, k))
        shown, rest = ranked[:MAX_LIST_ROWS], ranked[MAX_LIST_ROWS:]
        out[dim] = [_usage_row(board, dim, k, cells[k]) for k in shown]
        if rest:
            out[dim].append({**_usage_row(board, dim, None, [c for k in rest for c in cells[k]]), "other": len(rest)})
    return out


def _usage_row(board: _Board, dim: str, key: str | None, cells: list[_Cell]) -> dict:
    u = _Usage()
    for c in cells:
        u.add(c)
    return {
        "key": key,
        **({"models": sorted({c.model for c in cells})[:MAX_NAMED]} if dim == "vendor" else {}),
        "agents": len({_agent_key(c.sid, c.aid) for c in cells}),
        "requests": u.calls,
        "input": u.input,
        "cache_read": u.cache_read,
        "cache_write": _reported(u.cache_write, {c.tool for c in cells}, _NO_CACHE_WRITE),
        "cached_share": u.cached_share,
        "output": u.output,
        "tokens": u.tokens,
        "cost_usd": _usd(u.cost),
        "cost_share": _ratio(u.cost, board.total.cost) if u.cost is not None else None,
        "cost_per_request": _usd(u.cost / u.calls) if u.cost is not None and u.calls else None,
        "errors": u.errors,
        "error_share": _ratio(u.errors, u.calls),
    }


def _messages_series(board: _Board, tool_section: dict) -> dict:
    n = board.f.buckets
    prompts = _prompt_counts(board)
    known = _known(board, _agent_tallies(board), prompts)
    tool_bucket, _spark = _tool_lines(board, tool_section)
    return {
        "user": prompts.bucket if known.user else [None] * n,
        "assistant": [u.calls for u in board.bucket],
        "tool": tool_bucket if known.calls else [None] * n,
    }


def _latency_series(latency: dict) -> dict:
    return {
        "p50": [_ms(_percentile(v, 0.50)) for v in latency["by_bucket"]],
        "p95": [_ms(_percentile(v, 0.95)) for v in latency["by_bucket"]],
    }


def chart_fields(board: _Board, now: float, latency: dict, tool_section: dict, errors_section: tuple,
                 tests_section: tuple, resources: tuple) -> dict:
    """The whole-window charts alone: the range and the series."""
    _errors, api_bucket, _api_by_project = errors_section
    _tests, tests_passed, tests_failed, _tests_by_project = tests_section
    cpu, mem = resources
    usage = _usage_series(board)
    series = {
        "tokens": usage["tokens"], "cost": usage["cost"], "messages": _messages_series(board, tool_section),
        "cached_share": usage["cached_share"], "split": usage["split"], "cross": usage["cross"], "latency": _latency_series(latency),
        "failures": {"tool": tool_section["fail_bucket"], "api": api_bucket},
        "tests": {"passed": tests_passed, "failed": tests_failed}, "cpu": cpu, "mem": mem,
    }
    return {"range": _range_field(board, now), "series": series}


def usage_part(db: Any, board: _Board, now: float) -> dict:
    """Usage, cost and the selection: read from the window's request cells and session rows alone."""
    from ..orchestrator import tool_configs_at

    historical = board.history.qualified
    prompts = _prompt_counts(board)
    tallies = _agent_tallies(board)
    kpis = {
        "messages": board.total.calls + prompts.total + prompts.fallback_total + tallies.calls_total,
        "tokens": board.total.tokens,
        "cached_share": board.total.cached_share,
        "cost_usd": _usd(board.total.cost),
        "spark": {
            "running": [len(sessions) for sessions in board.spark_sessions],
            "tokens": [board.spark[i].tokens for i in range(SPARK_POINTS)],
            "cached": [board.spark[i].cached_share for i in range(SPARK_POINTS)],
            "cost": [_usd(board.spark[i].cost) for i in range(SPARK_POINTS)],
        },
    }
    by_role = [
        {
            "kind": kind,
            "runs": role["runs"],
            "msgs": role["msgs"],
            "tokens": role["tokens"],
            "cost_usd": _usd(role["cost"]),
            "fail_rate": _ratio(role["failed"], role["calls"]),
        }
        for kind, role in sorted(tallies.roles.items(), key=lambda kv: (kv[0] != "Main agents", -kv[1]["tokens"], kv[0]))[:MAX_LIST_ROWS]
    ]
    return {
        "generated_at": now,
        # When the settings records last changed: the settings screen reads them again on a new value.
        "settings_at": None if historical else tool_configs_at(),
        "capture_mode": None if historical else capture_mode(db, default="full"),
        "range": _range_field(board, now),
        "series": _usage_series(board),
        "scope": {
            "shown_agents": _count_agents(board, board.scope),
            "shown_sessions": sum(1 for sid in board.scope if sid in board.agents_by_root),
            "all_agents": _count_agents(board, (sid for sid in board.agents_by_root if sid)),
        },
        "kpis": kpis,
        "by_role": by_role,
        "usage_by": _usage_by(board),
        "saved_usd": _usd(board.total.saved),
        "unpriced": _unpriced_section(board),
        "credits": _credits_section(board),
        "prompts_total": sum(n for sid, _, _, _, n, _, _ in board.prompt_rows if not board.narrowed or sid in board.scope),
    }


def tools_part(board: _Board, tool_section: dict) -> dict:
    """Messages and tool calls over time, and the tool table. Needs the board's facts."""
    prompts = _prompt_counts(board)
    known = _known(board, _agent_tallies(board), prompts)
    _bucket, tool_spark = _tool_lines(board, tool_section)
    return {
        "series": {"messages": _messages_series(board, tool_section), "failures": {"tool": tool_section["fail_bucket"]}},
        "kpis": {
            "tool_calls": known.tool_calls,
            "failures": known.failures,
            "fail_rate": _ratio(known.failures, known.tool_calls),
            "spark": {
                "messages": [board.spark[i].calls + prompts.spark[i] + tool_spark[i] for i in range(SPARK_POINTS)],
                "tool_calls": tool_spark,
                "failures": tool_section["spark_failed"],
            },
        },
        "tools": tool_section["rows"],
    }


def status_part(board: _Board) -> dict:
    """What runs now and the loops: needs the statuses (``_Board._decide_status``)."""
    loop_spark = [0] * SPARK_POINTS
    for loop in board.visible_loops:
        loop_spark[board._spark_of(loop["since_ts"])] += 1
    return {"kpis": {
        "running": sum(1 for sid in board.scope if board.status.get(sid) in ACTIVE_STATUSES),
        "idle": sum(1 for sid in board.scope if board.status.get(sid) == "idle"),
        "subagents_running": sum(
            1
            for sid in board.scope
            for agent in board.agents_by_root.get(sid, ())
            if agent != sid and board.sub_status.get((sid, agent)) in ACTIVE_STATUSES
        ),
        "loops": len(board.visible_loops),
        "spark": {"loops": loop_spark},
    }}


def speed_part(board: _Board, latency: dict) -> dict:
    """Reply latency and usage by model."""
    reported = _reported_as(board.cells)
    by_model = [
        {
            "model": model,
            "reported_as": reported.get(model, []),
            "agents": len(board.model_agents[model]),
            "msgs": usage.calls,
            "tokens": usage.tokens,
            "input": usage.input,
            "output": usage.output,
            "cache_read": usage.cache_read,
            "cache_write": _reported(usage.cache_write, board.model_tools[model], _NO_CACHE_WRITE),
            "cached_share": usage.cached_share,
            "cost_usd": _usd(usage.cost),
            "p95_ms": _ms(_percentile(latency["by_model"].get(model, []), 0.95)),
            "agent_ids": sorted(board.model_agents[model])[:MAX_AGENT_IDS],
        }
        for model, usage in sorted(board.by_model.items(), key=lambda kv: (-kv[1].tokens, kv[0]))[:MAX_LIST_ROWS]
    ]
    return {
        "kpis": {
            "p50_ms": _ms(_percentile(latency["replies"], 0.50)),
            "p95_ms": _ms(_percentile(latency["replies"], 0.95)),
            "spark": {"p95": [_ms(_percentile(latency["by_spark"][i], 0.95)) for i in range(SPARK_POINTS)]},
        },
        "series": {"latency": _latency_series(latency)},
        "by_model": by_model,
    }


def errors_part(board: _Board, errors_section: tuple) -> dict:
    errors, api_bucket, _api_by_project = errors_section
    return {"errors": errors, "series": {"failures": {"api": api_bucket}}}


def tests_part(board: _Board, tests_section: tuple) -> dict:
    tests, tests_passed, tests_failed, _tests_by_project = tests_section
    tests_piped = sum(
        1
        for sid, _aid, _ts, _name, target, is_error, exit_code, _duration in board.test_rows
        if sid in board.scope
        and not _test_failed(is_error, exit_code)
        and _PIPED_TO_FILTER_RE.search(target or "")
        and "pipefail" not in (target or "")
    )
    return {"tests": tests, "tests_piped": tests_piped, "series": {"tests": {"passed": tests_passed, "failed": tests_failed}}}


def resources_part(db: Any, board: _Board, resources: tuple) -> dict:
    cpu, mem = resources
    processes = _processes(board)
    return {
        "series": {"cpu": cpu, "mem": mem},
        "processes": processes,
        # Names for tools that have processes but no activity in this range.
        "tool_labels": {tool: _label(tool) for tool in {p["tool"] for p in processes} | set(cpu)},
        "self": None if board.history.qualified else _self_section(db),
    }


def confirms_part(board: _Board, tool_section: dict) -> dict:
    """Needs the confirmation counts and the pending calls (``_Board._load_confirms``, ``_index_pending``)."""
    return {"confirms": _confirms_section(board, tool_section["calls_by_name"])}


def agents_part(agents: list[dict]) -> dict:
    return {"agents": agents}


def files_part(board: _Board) -> dict:
    return {"memory_files": _memory_files(board)}


def _project_ids(board: _Board) -> set[str]:
    """The projects the rows in view are filed under (the key the project filter keeps), and the project of
    a session in view that has no row of its own in the range."""
    ids = set(board.by_project)
    ids.update(board.row_project(sid, agg.project) for (sid, _agent), agg in board.tool_agg.items() if sid in board.scope)
    ids.update(board.row_project(sid, project) for sid, _a, _b, _s, _n, _t, project in board.prompt_rows
               if sid in board.scope)
    with_rows = {c.sid for c in board.cells} | {sid for sid, _agent in board.tool_agg} | {r[0] for r in board.prompt_rows}
    ids.update(board.session_project.get(sid, "") for sid in board.scope - with_rows)
    return ids


def project_prompts_part(board: _Board) -> dict:
    project_prompts, prompts_searched = _project_prompts(board, sorted(_project_ids(board) - {""}))
    return {"project_prompts": project_prompts, "project_prompts_searched": prompts_searched}


def sources_parts(board: _Board, history: HistoryScope, facts: dict, memo_key: str) -> tuple[dict, dict]:
    """The filter menus (``options``), and what each tool reports (``sources``, ``coverage``)."""
    source_rows = _source_rows(history, memo_key)
    options = _options(board, (tool for tool, _source, _ts in source_rows))
    option_tools = [o["id"] for o in options["tools"]]
    selected = set(stored_ids_for(board.f.tools)) if board.f.tools is not None else None
    return {"options": options}, {
        "sources": _sources(source_rows, list(board.tool_order) or option_tools, selected,
                            reported=history.qualified),
        "coverage": {"rows": coverage_rows(facts, option_tools), "notes": coverage_notes([*option_tools, *_COVERAGE_TOOLS])},
    }


def agents_of(board: _Board) -> list[dict]:
    """The agent rows; needs the statuses and the pending calls."""
    return board.agents()


def run_lengths(board: _Board, history: HistoryScope, agents: list[dict] | None) -> list[float]:
    """How long each agent of the selection ran, in ms, sorted. A node or fleet history counts every
    agent in view, the rows shown or not; this node's board the rows it shows."""
    runs = []
    if history.qualified:
        spans = (board._span(sid, aid) for sid in board.scope for aid in board.agents_by_root[sid])
    else:
        spans = ((row["started_at"], row["ended_at"]) for row in agents or [])
    for started, ended in spans:
        if started and ended and ended > started:
            runs.append((ended - started) * 1000.0)
    return sorted(runs)


def latency_part(board: _Board, latency: dict, tool_section: dict, turns: tuple[list[tuple], _Turns],
                 runs: list[float]) -> dict:
    scope_tools = _scope_tools(board)
    _skill_rows_, turn_info = turns
    return {"latency": [
        _latency_row("Model reply", latency["replies"], latency["reply_count"], latency["reply_max"]),
        _latency_row(
            "Time to first token",
            latency["firsts"],
            _reported(latency["first_count"], scope_tools, _NO_TTFT),
            latency["first_max"],
        ),
        _latency_percentiles("Tool call", tool_section["percentiles"], tool_section["timed"], tool_section["longest"]),
        _latency_row("Whole turn", turn_info.lengths_ms, turn_info.count),
        _latency_row("Agent run", runs),
    ]}


def prompts_part(board: _Board, turns: tuple[list[tuple], _Turns]) -> dict:
    skill_rows, turn_info = turns
    return {"prompts": _prompts_section(board, turn_info.tokens), "skills": _skills_section(board, skill_rows, turn_info)}


def changes_part(changes: tuple[dict, dict]) -> dict:
    return {"changes": changes[0]}


def loops_part(loops: list[dict]) -> dict:
    return {"loops": loops}


def attention_part(board: _Board, loops: list[dict], agents: list[dict]) -> dict:
    return {"attention": _attention(board, loops, agents)}


def _prompt_tokens(prompts: _Prompts, project: str, known: bool) -> dict:
    """A project's prompts' estimated tokens (view_functions.prompt_sizes), their mean per prompt, and how many prompts
    were sized by their stored text, cut at 8,000 characters. None where prompts are not known."""
    count, tokens = prompts.by_project.get(project, 0), prompts.tokens_by_project.get(project, 0)
    return {"prompt_tokens": tokens if known else None, "prompt_tokens_mean": tokens / count if known and count else None,
            "cut_prompts": prompts.cut_by_project.get(project, 0) if known else None}


def projects_part(board: _Board, latency: dict, tests_section: tuple, errors_section: tuple,
                  lines_by_project: dict) -> dict:
    """One row per project. Needs the facts, the statuses (loops) and the changed lines."""
    _errors, _api_bucket, api_by_project = errors_section
    tests_by_project = tests_section[3]
    prompts = _prompt_counts(board)
    tallies = _agent_tallies(board)
    known = _known(board, tallies, prompts)
    loops_by_project: dict[str, int] = defaultdict(int)
    for loop in board.visible_loops:
        loops_by_project[board.session_project.get(loop["session_id"], "")] += 1
    billed_by_project = _billed_by_project(board)
    fallback_user: dict[str, int] = defaultdict(int)
    for c in board.cells:
        if c.estimated and c.sid in board.scope:
            fallback_user[c.project] += c.user

    def project_row(project: str, lines: tuple | None) -> dict:
        usage = board.by_project.get(project)
        calls = tallies.calls_by_project.get(project, 0)
        fails = tallies.fails_by_project.get(project, 0)
        test_counts = tests_by_project.get(project)
        project_msgs = (usage.calls if usage else 0) + prompts.by_project.get(project, 0) + calls
        project_msgs += fallback_user.get(project, 0)
        return {
            "project": project,
            "agents": len(tallies.agents_by_project.get(project, ())),
            "prompts": prompts.by_project.get(project, 0) if known.user else None,
            **_prompt_tokens(prompts, project, known.user),
            "msgs": project_msgs,
            "tokens": usage.tokens if usage else 0,
            "cached_share": usage.cached_share if usage else None,
            **_project_cost(usage, billed_by_project.get(project)),
            "tool_calls": calls if known.calls else None,
            "fail_rate": _ratio(fails, calls) if known.failures is not None else None,
            "test_runs": test_counts[0] if test_counts else (0 if known.calls else None),
            "test_passed": test_counts[1] if test_counts else (0 if known.calls else None),
            "lines_added": lines[0] if lines else None,
            "lines_removed": lines[1] if lines else None,
            "api_errors": api_by_project.get(project, 0),
            "loops": loops_by_project.get(project, 0),
            "p95_ms": _ms(_percentile(latency["by_project"].get(project, []), 0.95)),
        }

    rows = sorted(
        (project_row(project, lines_by_project.get(project)) for project in _project_ids(board)),
        key=lambda p: (-p["tokens"], -p["agents"], p["project"]),
    )
    return {"projects": rows[:MAX_LIST_ROWS]}
