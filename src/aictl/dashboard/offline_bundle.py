"""Every answer an offline copy of one session needs, read on the server and streamed to the page that saves it.

The session window reads its data one request at a time, and a copy collected by driving the window read every tab,
list page and Flow window through the page: on a long session that took many minutes. Here the server reads them
itself, with the same handlers the window's routes call, several at a time, and gives each answer under the exact
request (path and query) the window would send, so an offline copy answers the window from them unchanged
(src/offline/shim.ts).

GET /api/board/agent/bundle?id=<agent id>&session_id=<session id>&tabs=<tab,tab,...>
    [&scope=node|fleet&node_id=<node>][&range=<the drawer's range query>][&filters=<the page's project query>]

The answer is gzip NDJSON, one line at a time as the reads end:
    {"bundle": 1, "planned": n}                                 first
    {"url": ..., "status": 200, "body": "<json text>", "planned": n, "done": m}   one per answer
    {"missed": url, "planned": n, "done": m}                    a read that failed or timed out: left out
    {"end": true, "planned": n, "done": m, "tabs": {tab: read to its end}, "missed": k, "drawers": 1}   last

Beside the tabs it reads every drawer their rows open (src/offline/detailReads.ts): each tool call's tool and group of
calls, each skill, file, prompt, failure, memory diff and rewind point, and the Flow context pane's reads, one read per
distinct drawer. "drawers" in the end line says so: the page then reads only the drawers the bundle neither gave nor
tried (an older server's bundle has no "drawers", and the page reads them all).

This format is the UI's contract (src/offline/exporter.ts readBundle), not the store's: a "url" is the request the
window sends (the page normalizes it with answerKey), a "body" the route's JSON text as the route sends it. Lists are
not reshaped (no columnar form): each answer is the route's own.

Nothing here knows the store: every read goes through the route handlers (board_routes.handle_get,
session_routes.local_flow) over the history reader interface (stores/base.py Reader). A reader that can read several
views of one session at once (``read_many``, the Kusto reader today) is used by those handlers through
session_bundle.read_ahead; any other reader is read view by view, and the bundle works the same.
"""

from __future__ import annotations

import json
import logging
import re
import threading
import time
import zlib
from collections import deque
from collections.abc import Callable, Iterator
from concurrent.futures import FIRST_COMPLETED, Future, ThreadPoolExecutor, wait
from dataclasses import dataclass
from typing import Any
from urllib.parse import parse_qs, urlencode, urlparse

from ..stores.base import StoreError
from ..tool_targets import PROGRAM, SHELL_TOOLS, SKILL_NAME
from .projection_utils import MAX_LIST_PAGE
from .shell_program import first_program

log = logging.getLogger(__name__)

BUNDLE_ROUTE = "/api/board/agent/bundle"
# Reads in flight at once, and how long one read may take (s) before it is left out.
READERS = 6
READ_TIMEOUT = 60.0
# The window's page sizes (src/drawer/flowPages.ts, src/offline/exporter.ts).
FLOW_PAGE = 500
FLOW_CHUNK = 10_000
SKILLS_LIMIT = 10_000
# The tabs whose reads are named here, with the detail part each shows and the lists it reads on
# (src/offline/tabReads.ts PARTS).
TAB_PARTS: dict[str, tuple[str, tuple[str, ...]]] = {
    "tools": ("tools", ("tool_calls",)),
    "errors": ("errors", ("errors",)),
    "changes": ("changes", ("files", "tests")),
    "artifacts": ("record", ("artifacts",)),
    "commits": ("record", ()),
    "instructions": ("record", ()),
    "otel": ("otel", ()),
    "turns": ("turns", ()),
}
FLOW_TABS = ("flow", "timeline")
# The end line's "drawers": the bundle reads every drawer detailReads.ts names (tools, skills, files, the Flow context
# pane, prompts, failures, diffs, rewind points); the page reads only those the bundle neither gave nor tried.
DRAWERS = 1
# Routes the page's project filter never names (src/data/filters.ts UNFILTERED).
_UNFILTERED = ("/api/board/projects", "/api/board/nodes", "/api/board/action")

Answer = Callable[[str], tuple[int, bytes]]


@dataclass
class Read:
    """One read: its URL, what it names next once it answered (*then*), the tab it belongs to, and whether it is read
    again when it was read already (the newest answer is the one the copy keeps)."""

    url: str
    then: Callable[[Any], list[Read]] | None = None
    tab: str | None = None
    again: bool = False
    # A drawer's read: it belongs to no tab, and a tab is read to its end without it.
    drawer: bool = False


def js_number(value: Any) -> str:
    """A number as the page writes it into a query (String(n)): 12.0 is "12"."""
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value)


class Paths:
    """The paths the session window reads, built as src/drawer/shared.ts path() and withProjects() build them."""

    def __init__(self, scope: str, node_id: str, range_query: str, filters: str) -> None:
        self.scope = scope or "local"
        self.node_id = node_id
        self.range = parse_qs(range_query, keep_blank_values=True)
        self.filters = parse_qs(filters, keep_blank_values=True)

    def path(self, route: str, values: dict[str, Any], *, ranged: bool = False) -> str:
        params: list[tuple[str, str]] = []
        if ranged:
            params += [(key, value) for key, values_ in self.range.items() for value in values_ if value != ""]
        params += [(key, js_number(value)) for key, value in values.items() if value is not None and value != ""]
        if self.scope != "local":
            params.append(("scope", self.scope))
        if self.scope == "node":
            params.append(("node_id", self.node_id))
        return f"{route}?{urlencode(params)}" if params else route

    def projected(self, url: str) -> str:
        route, _, query = url.partition("?")
        asked = parse_qs(query, keep_blank_values=True)
        if not any(self.filters.get(key) for key in ("project", "repo")) or not route.startswith("/api/board/") \
                or route in _UNFILTERED or "project" in asked or "repo" in asked:
            return url
        extra = [(key, value) for key in ("project", "repo") for value in self.filters.get(key, ())]
        return f"{url}{'&' if query else '?'}{urlencode(extra)}"


def plan(paths: Paths, entry: str, session: str, tabs: list[str]) -> list[Read]:
    """The first reads of a copy of the session window: the whole session's parts, each tab's first read (each names
    the reads that follow it: list pages, older turns, older Flow windows), and the drawers their rows open."""
    agent = lambda values, **kw: paths.path("/api/board/agent", {"id": entry, **values}, **kw)  # noqa: E731
    flow = lambda values: paths.path("/api/board/agent/flow", {"id": entry, **values})  # noqa: E731
    reads = [Read(paths.projected(paths.path("/api/board/agent/offline", {"id": entry, "part": part})))
             for part in ("thinking", "evidence")]
    drawers = Drawers(paths, entry, session)
    reads.append(Read(paths.projected(flow({"category": "skills", "limit": SKILLS_LIMIT})), then=drawers.of_flow))
    reads += drawers.context_roots()

    def detail(payload: Any) -> list[Read]:
        return drawers.of_detail(payload)

    def detail_of(part: str) -> Callable[[Any], list[Read]]:
        return lambda payload: drawers.of_detail(payload, part=part)

    def list_pages(name: str, tab: str) -> Callable[[Any], list[Read]]:
        def next_page(payload: Any) -> list[Read]:
            after = payload.get("next") if isinstance(payload, dict) else None
            if after is None:
                return []
            rows = (lambda page: drawers.of_detail(page, errors_list=True)) if name == "errors" else detail
            return [Read(agent({"list": name, "after": after, "limit": MAX_LIST_PAGE}), then=chain(next_page, rows), tab=tab)]
        return next_page

    def first_part(part: str, lists: tuple[str, ...], tab: str) -> Read:
        def follow(payload: Any) -> list[Read]:
            cursors = (payload.get("pages") or {}) if isinstance(payload, dict) else {}
            found = [read for name in lists if cursors.get(name) is not None
                     for read in list_pages(name, tab)({"next": cursors[name]})]
            if part == "turns":
                found += older_turns(payload, tab)
            return found + drawers.of_detail(payload, part=part)
        return Read(agent({"part": part}), then=follow, tab=tab)

    def older_turns(first: Any, tab: str) -> list[Read]:
        turns = first.get("turns") or []
        whole = (first.get("totals") or {}).get("turns")
        if whole is None:
            whole = ((first.get("agent") or {}).get("msgs") or {}).get("user")
        listed = [len(turns)]
        if whole is None or listed[0] >= whole or not turns:
            return []

        def page(before: Any) -> Read:
            def follow(payload: Any) -> list[Read]:
                rows = (payload.get("turns") or []) if isinstance(payload, dict) else []
                listed[0] += len(rows)
                more = [page(rows[-1].get("ts"))] if rows and listed[0] < whole and rows[-1].get("ts") is not None else []
                return more + drawers.of_detail(payload, part="turns")
            return Read(agent({"part": "turns", "before": before}), then=follow, tab=tab)

        return [page(turns[-1].get("ts"))] if turns[-1].get("ts") is not None else []

    def flow_reads(tab: str) -> Read:
        head = flow({"limit": FLOW_PAGE})

        def window_start(summary: dict) -> int:
            return summary.get("offset") or summary.get("omitted_events") or 0

        def from_head(payload: Any) -> list[Read]:
            summary = payload.get("summary") if isinstance(payload, dict) else None
            found = drawers.of_flow(payload)
            if not summary:
                return found
            epoch = summary.get("flow_epoch") or ""
            start = window_start(summary)
            if not (start > (summary.get("first_offset") or 0) or summary.get("older_events")):
                return found
            return found + [older(start, True, epoch)]

        def older(start: int, load_all: bool, epoch: str) -> Read:
            def follow(payload: Any) -> list[Read]:
                summary = payload.get("summary") if isinstance(payload, dict) else None
                found = drawers.of_flow(payload)
                if not summary or (summary.get("flow_epoch") or "") != epoch:
                    return found
                begun = window_start(summary)
                more = begun > (summary.get("first_offset") or 0) or summary.get("older_events")
                if more and begun < start:
                    return found + [older(begun, False, epoch)]
                # Load all's refresh: the head once more, with the numbers the server gives once it read the session.
                return found + [Read(head, then=drawers.of_flow, tab=tab, again=True)]
            return Read(flow({"offset": start - FLOW_CHUNK, "limit": FLOW_CHUNK, "load": "all" if load_all else None}),
                        then=follow, tab=tab)

        return Read(head, then=from_head, tab=tab)

    for tab in tabs:
        if tab in FLOW_TABS:
            reads.append(flow_reads(tab))
            if tab == "flow":
                reads += [Read(agent({"part": "memory"}), then=detail_of("memory"), tab=tab),
                          Read(agent({"part": "record"}), then=detail_of("record"), tab=tab)]
        elif tab in TAB_PARTS:
            part, lists = TAB_PARTS[tab]
            reads.append(first_part(part, lists, tab))
            if tab == "turns":
                reads.append(Read(agent({"part": "memory"}), then=detail_of("memory"), tab=tab))
    return reads


def chain(*steps: Callable[[Any], list[Read]]) -> Callable[[Any], list[Read]]:
    return lambda payload: [read for step in steps for read in step(payload)]


def _text(value: Any) -> str:
    """A string field as the page reads it (drawer/shared.ts text): anything else is no value."""
    return value if isinstance(value, str) else ""


def _records(value: Any) -> list[dict]:
    return [item for item in value if isinstance(item, dict)] if isinstance(value, list) else []


def command_text(params: Any, target: Any) -> str:
    """The command line of a shell call, as src/drawer/shellCommand.ts commandText reads it."""
    if isinstance(params, str) and params:
        try:
            parsed = json.loads(params)
        except ValueError:
            parsed = None
        if isinstance(parsed, dict):
            for key in ("command", "cmd", "commandLine", "script"):
                value = parsed.get(key)
                if isinstance(value, str) and value.strip():
                    return value
                if isinstance(value, list) and all(isinstance(item, str) for item in value):
                    return " ".join(f"'{item}'" if re.search(r"\s", item) else item for item in value)
    return target if isinstance(target, str) else ""


def tool_key(event: dict) -> str:
    """The tool a call names (src/drawer/flowSteps.ts toolKey): a stored call in `to`, a telemetry one in `name`."""
    return _text(event.get("to")) or _text(event.get("name"))


def skill_of_call(event: dict) -> str:
    """The skill a call of the Skill tool started, from its input (flowSteps.ts skillOfCall); "" for any other call."""
    params = event.get("params")
    if tool_key(event).lower() != "skill" or not isinstance(params, str) or not params:
        return ""
    try:
        found = json.loads(params)
    except ValueError:
        return ""
    if not isinstance(found, dict):
        return ""
    name = found.get("skill") if isinstance(found.get("skill"), str) else \
        found.get("name") if isinstance(found.get("name"), str) else ""
    return name.strip()


def call_group(event: dict) -> tuple[str, str] | None:
    """The group of calls a tool call's drawer opens (flowSteps.ts callGroup): the program a shell call ran first (the
    rule shell_program.first_program shares with the UI's programOf, test/tool_detail_cases.json), or the skill a Skill
    call started."""
    name = tool_key(event)
    if name.lower() in SHELL_TOOLS:
        ran = first_program(command_text(event.get("params"), event.get("target")))
        return (PROGRAM, ran[0]) if ran and ran[0] else None
    skill = skill_of_call(event)
    return (SKILL_NAME, skill) if skill else None


def record_node(entry: str) -> str | None:
    """The node of a record id ('["node", ...]'), as drawer/shared.ts recordNode reads it."""
    if not entry.startswith("["):
        return None
    try:
        value = json.loads(entry)
    except ValueError:
        return None
    return value[0] if isinstance(value, list) and value and isinstance(value[0], str) else None


# The names the Flow context pane reads from the session detail (src/drawer/flowContextModel.ts).
_MCP_TOOL = re.compile(r"^mcp__([^_].*?)__(.+)\Z")
_LISTED_SERVER = re.compile(r"^(.*) \(MCP\)(?:: (\d+) tools)?\Z")
_SKILL_COUNT = re.compile(r"^Skills: (\d+) skills\Z")


class Drawers:
    """The drawers a step, tool call, skill, failure, prompt, memory change, file, rewind point or the Flow context
    pane opens, as src/offline/detailReads.ts names them, each under the very request the drawer sends. One read per
    distinct drawer: ``collect`` reads a URL once."""

    def __init__(self, paths: Paths, entry: str, session: str) -> None:
        self.paths = paths
        self.entry = entry
        self.session = session
        # What the Flow context pane is made of (flowContextModel.ts contextFacts): the session detail it reads
        # (part=loaded), the MCP usage, and the tools the flow's steps called.
        self.loaded: dict | None = None
        self.mcp: dict | None = None
        self.event_tools: dict[str, int] = {}

    def _url(self, route: str, values: dict[str, Any], *, ranged: bool = False) -> Read:
        return Read(self.paths.projected(self.paths.path(route, values, ranged=ranged)), drawer=True)

    def _prompt(self, ts: Any) -> list[Read]:
        if not self.session or not isinstance(ts, (int, float)):
            return []
        return [self._url("/api/board/prompt", {"ts": ts, "session_id": self.session})]

    def _diff(self, first: str, second: str, absent: str | None = None) -> Read:
        return self._url("/api/board/memory/diff", {"first": first, "second": second, "absent": absent})

    def tool(self, name: str, group: tuple[str, str] | None = None) -> list[Read]:
        """A tool's drawer, or one group of its calls (OtherDetail.tsx toolPath: an empty detail is kept)."""
        if not name:
            return []
        url = self.paths.path("/api/board/tool", {"name": name}, ranged=True)
        if group:
            kind, detail = group
            extra = [("detail", detail)] if kind == "*" else [("kind", kind), ("detail", detail)]
            url = f"{url}{'&' if '?' in url else '?'}{urlencode(extra)}"
        return [Read(self.paths.projected(url), drawer=True)]

    def skill(self, name: Any) -> list[Read]:
        return [self._url("/api/board/skill", {"name": name}, ranged=True)] if isinstance(name, str) and name else []

    def file(self, path: Any, line: int | None = None) -> list[Read]:
        """A file's drawer (detailReads.ts fileReads of drawer/shared.ts fileDetail): its edits, its versions (whose
        adjacent pairs' diffs follow) and, on this node, its excerpt."""
        if not isinstance(path, str) or not path:
            return []
        local = self.paths.scope == "local"
        here = (self.paths.node_id or None) if self.paths.scope == "node" else None
        node = None if local else record_node(self.entry) or here
        record = json.dumps([node, path], ensure_ascii=False, separators=(",", ":")) if node else None
        found = [self._url("/api/board/file", {"path": path, "record": record}, ranged=not record)]
        versions = self._url("/api/board/memory/versions", {"path": path, "record": record})
        versions.then = self._versions
        found.append(versions)
        if local and line:
            found.append(self._url("/api/board/excerpt", {"path": path, "line": line}))
        return found

    def _versions(self, payload: Any) -> list[Read]:
        rows = _records(payload.get("versions")) if isinstance(payload, dict) else []
        return [self._diff(_text(before.get("content_hash")), _text(after.get("content_hash")))
                for before, after in zip(rows, rows[1:])]

    def context_roots(self) -> list[Read]:
        """The Flow context pane's own reads: what the session loaded, and its MCP servers once the session is known."""
        loaded = self._url("/api/board/agent", {"id": self.entry, "part": "loaded"})
        loaded.then = self.of_loaded
        return [loaded] + self._mcp_read()

    def _mcp_read(self) -> list[Read]:
        if not self.session:
            return []
        read = self._url("/api/session-mcp-usage", {"session_id": self.session}) if self.paths.scope == "local" else \
            self._url("/api/board/session/records", {"session_id": self.session, "part": "mcp"})
        read.then = self.of_mcp
        return [read]

    def of_loaded(self, payload: Any) -> list[Read]:
        self.loaded = payload if isinstance(payload, dict) else {}
        return self.of_detail(payload, part="loaded") + self._context()

    def of_mcp(self, payload: Any) -> list[Read]:
        self.mcp = payload if isinstance(payload, dict) else {}
        return self._context()

    def _context(self) -> list[Read]:
        """What the context pane opens (detailReads.ts after contextFacts): each loaded file, each MCP server, each
        tool with its groups and each skill. Named again as more of the flow comes in; a URL is read once."""
        detail = self.loaded
        if detail is None:
            return []
        breakdown = (detail.get("context") or {}).get("breakdown") if isinstance(detail.get("context"), dict) else None
        parts = _records(breakdown.get("parts")) if isinstance(breakdown, dict) else []

        def items(*keys: str) -> list[dict]:
            return [item for part in parts if _text(part.get("key")) in keys for item in _records(part.get("items"))]

        found: list[Read] = []
        # Files (flowContextModel.ts filesOf), each opened at its first line.
        source = detail.get("context_files") if isinstance(detail.get("context_files"), dict) else {}
        paths = [_text(row.get("path")) for row in _records(source.get("loaded"))]
        paths += [_text(row.get("path")) for row in _records(source.get("files")) if row.get("loaded") is True]
        paths += [_text(item.get("path")) for item in items("memory_files", "system_prompt")]
        for path in dict.fromkeys(path for path in paths if path):
            found += self.file(path, 1)
        # Tools (contextFacts tools): the detail's totals with their groups, the listed tools, the tools steps called.
        servers: dict[str, None] = {}
        tools: dict[str, str] = {}
        for row in _records(detail.get("tool_totals")):
            name = _text(row.get("name"))
            details = _records(row.get("details")) if isinstance(row.get("details"), list) else None
            groups = None if details is not None and len(details) == 1 and not details[0].get("kind") else details
            tools[name] = _text(row.get("mcp_server"))
            found += self.tool(name)
            for group in groups or []:
                found += self.tool(name, (_text(group.get("kind")), _text(group.get("detail"))))
        for item in items("tools_listed"):
            name = _text(item.get("name"))
            if name and not _LISTED_SERVER.match(name):
                tools.setdefault(name, "")
                found += self.tool(name)
        for name in self.event_tools:
            if name not in tools:
                match = _MCP_TOOL.match(name)
                tools[name] = match.group(1) if match else ""
                found += self.tool(name)
        # Skills (contextFacts skills).
        skills = [_text(row.get("name")) for row in _records(detail.get("skills"))]
        skills += [name for name in (_text(item.get("name")) for item in items("skills")) if not _SKILL_COUNT.match(name)]
        otel = detail.get("otel") if isinstance(detail.get("otel"), dict) else {}
        in_context = otel["in_context"].get("skills") if isinstance(otel.get("in_context"), dict) else None
        skills += [name for name in in_context if isinstance(name, str)] if isinstance(in_context, list) else []
        for name in skills:
            found += self.skill(name)
        # MCP servers (flowContextModel.ts serversOf), each opened with the board's range.
        mcp = self.mcp or {}
        listed = (_LISTED_SERVER.match(_text(item.get("name"))) for item in items("tools_listed"))
        names = [name for name in (mcp.get("configured_servers") or []) if isinstance(name, str)]
        names += [match.group(1) for match in listed if match]
        names += [_text(item.get("name")) for item in items("mcp_instructions")]
        names += [_text(row.get("name")) for row in _records(otel.get("mcp_servers")) if _text(row.get("state"))]
        names += [server for server in tools.values() if server]
        names += [_text(row.get("server_name")) for row in _records(mcp.get("servers"))]
        for name in names:
            if name and name not in servers:
                servers[name] = None
                found.append(self._url("/api/board/mcp/server", {"id": name}, ranged=True))
        return found

    def of_flow(self, payload: Any) -> list[Read]:
        found: list[Read] = []
        if isinstance(payload, dict) and not self.session and isinstance(payload.get("session_id"), str) \
                and payload["session_id"]:
            # The window takes the session id from the flow when it was not given (detailReads.ts).
            self.session = payload["session_id"]
            found += self._mcp_read()
        rows = _records(payload.get("turns")) if isinstance(payload, dict) else []
        added = False
        for event in rows:
            kind = event.get("type")
            if kind == "user_message":
                found += self._prompt(event.get("ts"))
            elif kind == "skill_event":
                found += self.skill(event.get("name"))
            elif kind == "tool_use":
                # What a step opens (StepInspector): the call's tool, its group of calls and its skill.
                name = tool_key(event)
                found += self.tool(name)
                group = call_group(event)
                if group and name:
                    found += self.tool(name, group)
                found += self.skill(skill_of_call(event))
                if name and name not in self.event_tools:
                    self.event_tools[name] = 1
                    added = True
        return found + (self._context() if added else [])

    def of_detail(self, payload: Any, *, part: str = "", errors_list: bool = False) -> list[Read]:
        """What an answer of /api/board/agent opens: *part* the part it is, *errors_list* a page of the failures."""
        if not isinstance(payload, dict):
            return []
        found: list[Read] = []
        for change in _records(payload.get("memory_changes")):
            absent = "first" if change.get("before_source") == "absent" else \
                "second" if change.get("after_source") == "absent" else None
            found.append(self._diff(change.get("before_hash") or "", change.get("after_hash") or "", absent))
            found += self.file(change.get("path"))
        for point in payload.get("checkpoints") or []:
            if point.get("kind") == "rewind_point" and point.get("message_id"):
                found.append(Read(self.paths.projected(self.paths.path(
                    "/api/board/agent/checkpoint/files", {"id": self.entry, "message_id": point["message_id"]})),
                    then=self._checkpoint_files, drawer=True))
        failures = payload.get("rows") if errors_list else payload.get("errors") if part == "errors" else None
        for row in failures or []:
            if isinstance(row, dict) and row.get("key"):
                found.append(self._url("/api/board/error", {"key": row["key"]}, ranged=True))
        for row in (payload.get("turns") or []) if part == "turns" else []:
            if isinstance(row, dict):
                found += self._prompt(row.get("ts"))
        return found

    def _checkpoint_files(self, payload: Any) -> list[Read]:
        rows = (payload.get("files") or []) if isinstance(payload, dict) else []
        return [self._diff(row["blob_hash"], "") for row in rows if isinstance(row, dict) and row.get("blob_hash")]


def collect(answer: Answer, roots: list[Read], *, workers: int = READERS, timeout: float = READ_TIMEOUT,
            clock: Callable[[], float] = time.monotonic, step: float = 0.25) -> Iterator[dict]:
    """Read *roots* and every read they name, at most *workers* at once, and yield each answer as it ends. A read that
    raises, answers other than 200, or takes longer than *timeout* is left out (yielded as missed), and what it would
    have named is not read; the others go on."""
    pool = ThreadPoolExecutor(max_workers=workers, thread_name_prefix="offline-bundle")
    asked: set[str] = set()
    queue: deque[Read] = deque()
    running: dict[Future, Read] = {}
    started: dict[Future, float] = {}
    lock = threading.Lock()
    planned = done = 0
    missed = 0
    incomplete: set[str] = set()
    tabs: set[str] = set()

    def ask(read: Read, tab: str | None) -> None:
        nonlocal planned
        if not read.drawer:
            read.tab = read.tab or tab
        if read.tab:
            tabs.add(read.tab)
        if read.url in asked and not read.again:
            return
        asked.add(read.url)
        planned += 1
        queue.append(read)

    def run(future_box: list[Future], url: str) -> tuple[int, bytes]:
        with lock:
            started[future_box[0]] = clock()
        return answer(url)

    for read in roots:
        ask(read, None)
    try:
        while queue or running:
            while queue and len(running) < workers:
                read = queue.popleft()
                box: list[Future] = []
                with lock:
                    future = pool.submit(run, box, read.url)
                    box.append(future)
                running[future] = read
            finished, _ = wait(list(running), timeout=step, return_when=FIRST_COMPLETED)
            now = clock()
            for future in list(running):
                read = running[future]
                if future not in finished:
                    with lock:
                        begun = started.get(future)
                    if begun is None or now - begun <= timeout:
                        continue
                    # Its thread goes on until the handler returns; the copy says the answer was not saved.
                    future.cancel()
                    status, body = 0, b""
                else:
                    try:
                        status, body = future.result()
                    except Exception:  # noqa: BLE001 — a failed read is left out, the others go on
                        log.exception("Offline bundle read failed: %s", read.url)
                        status, body = 0, b""
                del running[future]
                with lock:
                    started.pop(future, None)
                done += 1
                if status != 200:
                    missed += 1
                    if read.tab:
                        incomplete.add(read.tab)
                    yield {"missed": read.url, "planned": planned, "done": done}
                    continue
                text = body.decode("utf-8")
                yield {"url": read.url, "status": status, "body": text, "planned": planned, "done": done}
                if read.then:
                    try:
                        named = read.then(json.loads(text))
                    except Exception:  # noqa: BLE001 — an answer of an unexpected shape names nothing more
                        log.exception("Offline bundle could not follow %s", read.url)
                        named = []
                    for following in named:
                        ask(following, read.tab)
        yield {"end": True, "planned": planned, "done": done,
               "tabs": {tab: tab not in incomplete for tab in sorted(tabs)}, "missed": missed, "drawers": DRAWERS}
    finally:
        pool.shutdown(wait=False, cancel_futures=True)


def in_process(db: Any, store: Any, is_allowed: Callable[[str], bool] | None = None) -> Answer:
    """Answer a GET of the session window in this process, with the handler its route calls."""
    from .board_routes import BoardRequestError, handle_get
    from .session_routes import local_flow, session_mcp_usage

    def answer(url: str) -> tuple[int, bytes]:
        parsed = urlparse(url)
        qs = parse_qs(parsed.query, keep_blank_values=True)
        scoped = "node_id" in qs or any(v in {"node", "fleet"} for v in qs.get("scope", ()))
        if parsed.path == "/api/session-mcp-usage" and not scoped:
            # The Flow context pane's MCP servers on this node.
            session = (qs.get("session_id") or [""])[0]
            if not session:
                return 400, b'{"error": "Missing session_id"}'
            try:
                return 200, json.dumps(session_mcp_usage(store, session)).encode("utf-8")
            except StoreError as exc:
                return 503, json.dumps({"error": str(exc)}).encode()
        if parsed.path == "/api/board/agent/flow" and not scoped:
            try:
                status, payload = local_flow(db, store, lambda key, default=None: (qs.get(key) or [default])[0])
            except (ValueError, StoreError) as exc:
                return 400 if isinstance(exc, ValueError) else 503, json.dumps({"error": str(exc)}).encode()
            return status, json.dumps(payload).encode("utf-8")
        if parsed.path.startswith("/api/board/"):
            try:
                return handle_get(parsed.path, parsed.query, db, store, is_allowed=is_allowed)
            except BoardRequestError as exc:
                return 400, json.dumps({"error": str(exc)}).encode()
        return 404, b'{"error": "Not in the offline bundle"}'

    return answer


def bundle(answer: Answer, params: dict[str, list[str]], **options: Any) -> Iterator[dict]:
    """The lines of the bundle of the session *params* name (see the module doc)."""

    def one(key: str) -> str:
        return (params.get(key) or [""])[0]

    entry = one("id")
    if not entry:
        raise ValueError("Missing id")
    paths = Paths(one("scope"), one("node_id"), one("range"), one("filters"))
    tabs = [tab for tab in one("tabs").split(",") if tab]
    roots = plan(paths, entry, one("session_id"), tabs)
    yield {"bundle": 1, "planned": len(roots)}
    yield from collect(answer, roots, **options)


def chain_lines(first: dict, rest: Iterator[dict]) -> Iterator[dict]:
    yield first
    yield from rest


def serve(handler: Any, query: str) -> None:
    """Stream the bundle to *handler*'s client as gzip NDJSON, a line flushed as each read ends."""
    params = parse_qs(query, keep_blank_values=True)
    lines = bundle(in_process(handler._db, handler.server.store, handler.server.allowed.is_allowed), params)
    try:
        first = next(lines)
    except ValueError as exc:
        handler._json_response({"error": str(exc)}, status=400)
        return
    handler.send_response(200)
    handler.send_header("Content-Type", "application/x-ndjson")
    handler.send_header("Content-Encoding", "gzip")
    handler.send_header("Cache-Control", "no-store")
    handler.send_header("Connection", "close")
    handler.end_headers()
    handler.close_connection = True
    packer = zlib.compressobj(6, zlib.DEFLATED, 31)
    try:
        for item in chain_lines(first, lines):
            data = packer.compress((json.dumps(item) + "\n").encode("utf-8")) + packer.flush(zlib.Z_SYNC_FLUSH)
            handler.wfile.write(data)
            handler.wfile.flush()
        handler.wfile.write(packer.flush())
    except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
        # The page stopped the save: the reads in flight end on their own, nothing more is read.
        lines.close()
