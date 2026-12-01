"""Every answer an offline copy of one session needs, read on the server and streamed to the page that saves it.

The session window reads its data one request at a time, and a copy collected by driving the window read every tab,
list page and Flow window through the page: on a long session that took many minutes. Here the server reads them
itself, with the same handlers the window's routes call, several at a time, and gives each answer under the exact
request (path and query) the window would send, so an offline copy answers the window from them unchanged
(src/offline/shim.ts).

GET /api/board/agent/bundle?id=<agent id>&session_id=<session id>&layers=<layer,layer,...>
    [&scope=node|fleet&node_id=<node>][&range=<the drawer's range query>][&filters=<the page's project query>]

The answer is gzip NDJSON, one line at a time as the reads end:
    {"bundle": 1, "planned": n}                                 first
    {"url": ..., "status": 200, "body": "<json text>", "planned": n, "done": m}   one per answer (a 404 or 409 too)
    {"missed": url, "planned": n, "done": m}                    a read that failed or timed out: left out
    {"end": true, "planned": n, "done": m, "tabs": {tab: read to its end}, "missed": k, "left_out": c}   last

A copy holds one session. Flow is always read, complete, with what the session window reads when it opens (its header,
its tab counts, the node list, the bare id's node in a scope, the memory recalls); each other layer the reader checked
(thinking text, source evidence, turns, tool calls, failures, changes, the investigation report, the timeline, the
memory and rewind-point contents) adds its own bulk reads. The number of reads does not grow with the session: no read
per tool, skill, file, failure, prompt or MCP server (the copy makes those drawers from the saved rows,
src/offline/derive.ts). The one layer whose reads follow the session, memory and rewind-point contents, is capped at
CONTENT_READS; `left_out` counts the contents past the cap. An older page sends `tabs` instead of `layers`: its tabs
are read with both whole-session parts.

The reads the window makes when it opens on Flow, and when each Flow hover or step detail is used, are listed in
test/offline_window_keys.json; the server's plan and the page's path builders are both tested against it.

This format is the UI's contract (src/offline/exporter.ts readBundle), not the store's: a "url" is the request the
window sends (the page normalizes it with answerKey), a "body" the route's JSON text as the route sends it. Lists are
not reshaped (no columnar form): each answer is the route's own.

Nothing here knows the store: every read goes through the route handlers (board_routes.handle_get,
session_routes.local_flow) over the history reader interface (stores/base.py Reader). A reader that can read several
views of one session at once (``read_many``, the Kusto reader today) is used by those handlers through
session_bundle.read_ahead; any other reader is read view by view, and the bundle works the same.
"""

from __future__ import annotations

import itertools
import json
import logging
import queue as queues
import threading
import time
import zlib
from collections import deque
from collections.abc import Callable, Iterator
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import parse_qs, urlencode, urlparse

from ..stores.base import StoreError
from .projection_utils import MAX_LIST_PAGE

log = logging.getLogger(__name__)

BUNDLE_ROUTE = "/api/board/agent/bundle"
# Reads in flight at once, and how long one read may take (s) before it is left out. A read past its time is abandoned:
# its slot is free at once, and its thread ends when the handler returns. When ABANDONED reads still run, the store is
# taken as stuck and the reads not started are left out.
READERS = 6
READ_TIMEOUT = 60.0
ABANDONED = READERS
# The most memory diffs and rewind-point file reads one copy makes (the "memory" layer): past it they are left out and
# counted in the end line's `left_out`.
CONTENT_READS = 300
# The window's page sizes (src/drawer/flowPages.ts, src/offline/exporter.ts).
FLOW_PAGE = 500
FLOW_CHUNK = 10_000
SKILLS_LIMIT = 10_000
# The layers that are one tab of the window, with the detail part it shows and the lists it reads on
# (src/offline/layers.ts, src/offline/tabReads.ts PARTS).
TAB_PARTS: dict[str, tuple[str, tuple[str, ...]]] = {
    "tools": ("tools", ("tool_calls",)),
    "errors": ("errors", ("errors",)),
    "changes": ("changes", ("files", "tests")),
    "turns": ("turns", ()),
}
FLOW_TABS = ("flow", "timeline")
# The layer of the memory diffs and rewind points' files: content reads, one per change or file.
CONTENT_LAYER = "memory"
# The node list the page reads when it starts (src/shell/Shell.tsx readNodes): it numbers the nodes.
NODES_ROUTE = "/api/board/nodes?view=nodes&scope=fleet"
# The whole session's bulk parts (session_routes offline_details): every model call's thinking, every step's evidence.
OFFLINE_PARTS = ("thinking", "evidence")
INVESTIGATION_ROUTE = "/api/board/investigation"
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
    # A content read (a diff, a rewind point's files): it belongs to no tab, and a tab is read to its end without it.
    drawer: bool = False
    # Every tab depends on it (the window's header): when it fails, no tab is read to its end.
    shared: bool = False
    # Its tab is read to its end only when it answers 200: a later window or page of a list, or the flow's head, that
    # answers a 4xx leaves what follows it unread.
    needs_ok: bool = False
    # The tabs that depend on it: its own, those of a read of the same URL that was asked again and not read twice,
    # and those of the read that named it.
    tabs: set[str] = field(default_factory=set)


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


def bare_id(entry: str) -> str:
    """The session part of a node and session pair (src/panels/insights/sessionName.ts sessionParts); *entry* else."""
    if entry.startswith("["):
        try:
            parts = json.loads(entry)
        except ValueError:
            return entry
        if isinstance(parts, list) and len(parts) == 2 and all(isinstance(part, str) for part in parts):
            return parts[1]
    return entry


def plan(paths: Paths, entry: str, session: str, layers: list[str], contents: Contents | None = None) -> list[Read]:
    """The reads of a copy of one session's window, for the *layers* the reader chose (src/offline/layers.ts; Flow is
    always one). Their number is bounded by the layers, not by the session: each tab's detail part, each session list
    read to its end MAX_LIST_PAGE rows a read, the Flow windows FLOW_CHUNK events a read, and the whole session's
    thinking or evidence in one read each. No read per tool, skill, file, failure, prompt or MCP server: the copy makes
    those drawers from the saved rows (src/offline/derive.ts). The memory and rewind-point contents are their own layer,
    capped (CONTENT_READS). Nothing of the board or of another session is read."""
    tabs = [layer for layer in dict.fromkeys(["flow", *layers]) if layer in FLOW_TABS or layer in TAB_PARTS
            or layer in ("investigation", "evidence")]
    agent = lambda values: paths.path("/api/board/agent", {"id": entry, **values})  # noqa: E731
    flow = lambda values: paths.path("/api/board/agent/flow", {"id": entry, **values})  # noqa: E731
    own: Contents | NoContents = (contents or Contents(paths, entry)) if CONTENT_LAYER in layers else NoContents()
    known = Session(session)
    reads = [Read(paths.projected(paths.path("/api/board/agent/offline", {"id": entry, "part": part})),
                  tab="evidence" if part == "evidence" else None)
             for part in OFFLINE_PARTS if part in layers]
    # What the window reads when it opens (src/drawer/DrawerView.tsx): its header (every tab shows under it), the
    # numbers on its tabs, and the node list the page numbers the nodes by. Outside This node a link with a bare id
    # first finds the session's node.
    reads += [Read(agent({"part": "header"}), tab="flow", shared=True), Read(agent({"part": "counts"}), tab="flow"),
              Read(NODES_ROUTE, tab="flow")]
    if paths.scope != "local":
        reads.append(Read(paths.path("/api/board/agent/resolve", {"id": bare_id(entry)}), tab="flow"))
    # Flow's memory view: the instruction files the session recalled (src/drawer/MemoryViews.tsx).
    reads.append(Read(paths.path("/api/board/agent/recalls", {"id": entry}), tab="flow"))
    # Flow's skill filters read the session's skill evidence: all of it in one read.
    reads.append(Read(paths.projected(flow({"category": "skills", "limit": SKILLS_LIMIT})), tab="flow"))

    def session_reads(tab: str | None) -> list[Read]:
        """The routes the window reads by session id (shared.tsx sessionPath): read once the id is known."""
        if not known.id:
            return []
        found: list[Read] = []
        if "investigation" in tabs:
            found.append(Read(paths.path(INVESTIGATION_ROUTE, {"session_id": known.id}), then=investigation_turns,
                              tab="investigation"))
        if "flow" in tabs:
            # The Flow context pane's MCP servers.
            found.append(Read(paths.projected(
                paths.path("/api/session-mcp-usage", {"session_id": known.id}) if paths.scope == "local"
                else paths.path("/api/board/session/records", {"session_id": known.id, "part": "mcp"})), tab=tab))
        return found

    def investigation_turns(payload: Any) -> list[Read]:
        report = payload.get("investigation") if isinstance(payload, dict) else None
        if not isinstance(report, dict) or not report.get("sections") or report.get("run") is None:
            return []
        return [Read(paths.path(INVESTIGATION_ROUTE, {"session_id": known.id, "section": "turns", "run": report["run"]}),
                     tab="investigation")]

    def of_flow(payload: Any) -> list[Read]:
        # The window takes the session id from the flow when it was not given.
        if not known.id and isinstance(payload, dict) and isinstance(payload.get("session_id"), str) and payload["session_id"]:
            known.id = payload["session_id"]
            return session_reads("flow")
        return []

    def list_pages(name: str, tab: str) -> Callable[[Any], list[Read]]:
        def next_page(payload: Any) -> list[Read]:
            after = payload.get("next") if isinstance(payload, dict) else None
            if after is None:
                return []
            return [Read(agent({"list": name, "after": after, "limit": MAX_LIST_PAGE}), then=chain(next_page, own.of_detail),
                         tab=tab, needs_ok=True)]
        return next_page

    def first_part(part: str, lists: tuple[str, ...], tab: str) -> Read:
        def follow(payload: Any) -> list[Read]:
            cursors = (payload.get("pages") or {}) if isinstance(payload, dict) else {}
            found = [read for name in lists if cursors.get(name) is not None
                     for read in list_pages(name, tab)({"next": cursors[name]})]
            if part == "turns":
                found += older_turns(payload, tab)
            return found + own.of_detail(payload)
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
                return [page(rows[-1].get("ts"))] if rows and listed[0] < whole and rows[-1].get("ts") is not None else []
            return Read(agent({"part": "turns", "before": before}), then=follow, tab=tab, needs_ok=True)

        return [page(turns[-1].get("ts"))] if turns[-1].get("ts") is not None else []

    def flow_reads(tab: str) -> Read:
        head = flow({"limit": FLOW_PAGE})

        def window_start(summary: dict) -> int:
            return summary.get("offset") or summary.get("omitted_events") or 0

        def from_head(payload: Any) -> list[Read]:
            summary = payload.get("summary") if isinstance(payload, dict) else None
            found = of_flow(payload)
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
                if not summary or (summary.get("flow_epoch") or "") != epoch:
                    return []
                begun = window_start(summary)
                more = begun > (summary.get("first_offset") or 0) or summary.get("older_events")
                if more and begun < start:
                    return [older(begun, False, epoch)]
                # Load all's refresh: the head once more, with the numbers the server gives once it read the session.
                return [Read(head, tab=tab, again=True)]
            return Read(flow({"offset": start - FLOW_CHUNK, "limit": FLOW_CHUNK, "load": "all" if load_all else None}),
                        then=follow, tab=tab, needs_ok=True)

        return Read(head, then=from_head, tab=tab, needs_ok=True)

    reads += session_reads("flow")
    for tab in tabs:
        if tab in FLOW_TABS:
            reads.append(flow_reads(tab))
            if tab == "flow":
                # The Flow tab's memory changes, its record (the map's commits) and its context pane's detail.
                reads += [Read(agent({"part": part}), then=own.of_detail, tab=tab) for part in ("memory", "record", "loaded")]
        elif tab in TAB_PARTS:
            part, lists = TAB_PARTS[tab]
            reads.append(first_part(part, lists, tab))
            if tab == "turns":
                reads.append(Read(agent({"part": "memory"}), then=own.of_detail, tab=tab))
    return reads


def chain(*steps: Callable[[Any], list[Read]]) -> Callable[[Any], list[Read]]:
    return lambda payload: [read for step in steps for read in step(payload)]


class Session:
    """The session id the session routes take: given, or learned from the flow's head."""

    def __init__(self, session: str) -> None:
        self.id = session


class NoContents:
    """A copy without the "memory" layer reads no content: its Flow names that layer where a diff would show."""

    @staticmethod
    def of_detail(_payload: Any) -> list[Read]:
        return []


class Contents:
    """The "memory" layer: the reads that carry content a list row cannot, each memory change's diff and each rewind
    point's files and their diffs. They follow the session, so at most *cap* are read; `left_out` counts the rest. Every
    other drawer is made in the copy from the saved lists."""

    def __init__(self, paths: Paths, entry: str, cap: int = CONTENT_READS) -> None:
        self.paths = paths
        self.entry = entry
        self.cap = cap
        self.named: set[str] = set()
        self.left_out = 0

    def _take(self, read: Read) -> list[Read]:
        if read.url in self.named:
            return []
        if len(self.named) >= self.cap:
            self.left_out += 1
            return []
        self.named.add(read.url)
        return [read]

    def _diff(self, first: str, second: str, absent: str | None = None) -> list[Read]:
        url = self.paths.path("/api/board/memory/diff", {"first": first, "second": second, "absent": absent})
        return self._take(Read(self.paths.projected(url), drawer=True))

    def of_detail(self, payload: Any) -> list[Read]:
        if not isinstance(payload, dict):
            return []
        found: list[Read] = []
        for change in _records(payload.get("memory_changes")):
            absent = "first" if change.get("before_source") == "absent" else \
                "second" if change.get("after_source") == "absent" else None
            found += self._diff(change.get("before_hash") or "", change.get("after_hash") or "", absent)
        for point in _records(payload.get("checkpoints")):
            if point.get("kind") == "rewind_point" and point.get("message_id"):
                found += self._take(Read(self.paths.projected(self.paths.path(
                    "/api/board/agent/checkpoint/files", {"id": self.entry, "message_id": point["message_id"]})),
                    then=self._checkpoint_files, drawer=True))
        return found

    def _checkpoint_files(self, payload: Any) -> list[Read]:
        rows = (payload.get("files") or []) if isinstance(payload, dict) else []
        return [read for row in rows if isinstance(row, dict) and row.get("blob_hash")
                for read in self._diff(row["blob_hash"], "")]


def _records(value: Any) -> list[dict]:
    return [item for item in value if isinstance(item, dict)] if isinstance(value, list) else []


def failed(status: int) -> bool:
    """An answer that failed, not one the server gave on purpose: none (0), a 5xx, a timeout (408) or a throttle (429).
    A 404 or 409 that says why (no report, not available in this scope) is what the live page shows; the copy keeps it."""
    return status == 0 or status >= 500 or status in (408, 429)


def collect(answer: Answer, roots: list[Read], *, workers: int = READERS, timeout: float = READ_TIMEOUT,
            clock: Callable[[], float] = time.monotonic, step: float = 0.25, abandoned: int = ABANDONED,
            left_out: Callable[[], int] = lambda: 0) -> Iterator[dict]:
    """Read *roots* and every read they name, at most *workers* at once, and yield each answer as it ends. A read that
    raises, fails (see `failed`), or takes longer than *timeout* is left out (yielded as missed), and what it would
    have named is not read; the others go on. A read past its time is abandoned: its slot is free at once (its thread
    ends when the handler returns), and when *abandoned* reads still run the reads not started are left out. Any other
    answer (a 404 that says there is no report) is kept as it is, and only a 200 names further reads.

    A tab is read to its end when no read it depends on failed: a read of the same URL asked by another tab counts for
    both, a read named by another counts for the tabs of the one that named it, a shared read (the header) for every
    tab, and a read that needs a 200 (a flow window, a list's next page) fails its tabs on any other answer."""
    asked: dict[str, Read] = {}
    waiting: deque[Read] = deque()
    results: queues.Queue[tuple[int, int, bytes]] = queues.Queue()
    running: dict[int, tuple[Read, float]] = {}
    stuck: set[int] = set()
    returned: set[int] = set()
    lock = threading.Lock()
    ids = itertools.count()
    planned = done = missed = 0
    incomplete: set[str] = set()
    tabs: set[str] = set()
    every_tab = False

    def ask(read: Read, parent: Read | None) -> None:
        nonlocal planned
        if not read.drawer:
            read.tab = read.tab or (parent.tab if parent else None)
            read.tabs |= ({read.tab} if read.tab else set()) | (parent.tabs if parent else set())
        tabs.update(read.tabs)
        known = asked.get(read.url)
        if known is not None and not read.again:
            # Read once: the tabs that asked for it again depend on that one read.
            known.tabs |= read.tabs
            return
        asked[read.url] = read
        planned += 1
        waiting.append(read)

    def work(rid: int, url: str) -> None:
        try:
            status, body = answer(url)
        except Exception:  # noqa: BLE001 — a failed read is left out, the others go on
            log.exception("Offline bundle read failed: %s", url)
            status, body = 0, b""
        with lock:
            returned.add(rid)
            stuck.discard(rid)
        results.put((rid, status, body))

    def fail(read: Read) -> None:
        nonlocal every_tab
        incomplete.update(read.tabs)
        every_tab = every_tab or read.shared

    for read in roots:
        ask(read, None)
    while waiting or running:
        with lock:
            hung = len(stuck)
        while waiting and len(running) < workers and hung < abandoned:
            read = waiting.popleft()
            rid = next(ids)
            running[rid] = (read, clock())
            threading.Thread(target=work, args=(rid, read.url), name="offline-bundle", daemon=True).start()
        if hung >= abandoned:
            # The store answers none of the reads in flight: the reads not started are left out.
            while waiting:
                read = waiting.popleft()
                done += 1
                missed += 1
                fail(read)
                yield {"missed": read.url, "planned": planned, "done": done}
            if not running:
                break
        ended: list[tuple[Read, int, bytes]] = []
        try:
            rid, status, body = results.get(timeout=step)
            if rid in running:
                ended.append((running.pop(rid)[0], status, body))
        except queues.Empty:
            pass
        now = clock()
        for rid, (read, begun) in list(running.items()):
            if now - begun > timeout:
                # Abandoned: its slot is free now; the copy says the answer was not saved.
                del running[rid]
                with lock:
                    if rid not in returned:
                        stuck.add(rid)
                ended.append((read, 0, b""))
        for read, status, body in ended:
            done += 1
            if failed(status):
                missed += 1
                fail(read)
                yield {"missed": read.url, "planned": planned, "done": done}
                continue
            if read.needs_ok and status != 200:
                fail(read)
            text = body.decode("utf-8", "replace")
            yield {"url": read.url, "status": status, "body": text, "planned": planned, "done": done}
            if read.then and status == 200:
                try:
                    named = read.then(json.loads(text))
                except Exception:  # noqa: BLE001 — an answer of an unexpected shape names nothing more
                    log.exception("Offline bundle could not follow %s", read.url)
                    fail(read)
                    named = []
                for following in named:
                    ask(following, read)
    yield {"end": True, "planned": planned, "done": done,
           "tabs": {tab: not every_tab and tab not in incomplete for tab in sorted(tabs)}, "missed": missed,
           "left_out": left_out()}


def in_process(db: Any, store: Any, is_allowed: Callable[[str], bool] | None = None,
               nodes: Callable[[dict[str, list[str]]], tuple[int, bytes]] | None = None) -> Answer:
    """Answer a GET of the session window in this process, with the handler its route calls. *nodes* answers the node
    list (a route of the request handler, not of handle_get)."""
    from .board_routes import BoardRequestError, handle_get
    from .session_routes import local_flow, session_mcp_usage

    def answer(url: str) -> tuple[int, bytes]:
        parsed = urlparse(url)
        qs = parse_qs(parsed.query, keep_blank_values=True)
        if parsed.path == "/api/board/nodes":
            return nodes(qs) if nodes else (404, b'{"error": "Not in the offline bundle"}')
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
    if "layers" in params:
        layers = [layer for layer in one("layers").split(",") if layer]
    else:
        # An older page names its tabs: they are read with both whole-session parts.
        layers = [tab for tab in one("tabs").split(",") if tab] + list(OFFLINE_PARTS)
    contents = Contents(paths, entry)
    roots = plan(paths, entry, one("session_id"), layers, contents)
    yield {"bundle": 1, "planned": len(roots)}
    yield from collect(answer, roots, left_out=lambda: contents.left_out, **options)


def node_list(handler: Any, params: dict[str, list[str]]) -> tuple[int, bytes]:
    """The node list as /api/board/nodes gives it (board_routes BoardRoutes._serve_board_nodes), for *handler*'s
    server."""
    from .node_views import NodeViewError, agent_inventory, node_view
    from .projections.history import configured_reader
    from .runtime_health import _cached_health_data

    try:
        reader = configured_reader(handler.server.store)
        body = node_view(
            handler._db, params, reader=reader, local_health=handler._board_health,
            shared_health=lambda: _cached_health_data(handler._db, time.time(), reader),
            local_inventory=lambda: agent_inventory(getattr(handler.server.store, "live_hub", None), time.time()),
            local_status=handler._node_status,
            can_update=handler._can_request_update,
        )
    except NodeViewError as exc:
        return exc.status, json.dumps({"error": str(exc)}).encode()
    return 200, json.dumps(body).encode("utf-8")


def chain_lines(first: dict, rest: Iterator[dict]) -> Iterator[dict]:
    yield first
    yield from rest


def serve(handler: Any, query: str) -> None:
    """Stream the bundle to *handler*'s client as gzip NDJSON, a line flushed as each read ends."""
    params = parse_qs(query, keep_blank_values=True)
    lines = bundle(in_process(handler._db, handler.server.store, handler.server.allowed.is_allowed,
                              nodes=lambda qs: node_list(handler, qs)), params)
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
