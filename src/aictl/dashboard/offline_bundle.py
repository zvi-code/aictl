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
    {"end": true, "planned": n, "done": m, "tabs": {tab: read to its end}, "missed": k}   last

A copy holds one session. Flow is always read, complete; each other layer the reader checked (thinking text, source
evidence, turns, tool calls, failures, changes, the investigation report, the timeline) adds its own bulk reads. The
number of reads does not grow with the session: no read per tool, skill, file, failure, prompt or MCP server (the copy
makes those drawers from the saved rows, src/offline/derive.ts). An older page sends `tabs` instead of `layers`: its
tabs are read with both whole-session parts.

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
from .projection_utils import MAX_LIST_PAGE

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


def plan(paths: Paths, entry: str, session: str, layers: list[str]) -> list[Read]:
    """The reads of a copy of one session's window, for the *layers* the reader chose (src/offline/layers.ts; Flow is
    always one). Their number is bounded by the layers, not by the session: each tab's detail part, each session list
    read to its end MAX_LIST_PAGE rows a read, the Flow windows FLOW_CHUNK events a read, and the whole session's
    thinking or evidence in one read each. No read per tool, skill, file, failure, prompt or MCP server: the copy makes
    those drawers from the saved rows (src/offline/derive.ts). Memory diffs and rewind-point files are read: they carry
    content. Nothing of the board or of another session is read."""
    tabs = [layer for layer in dict.fromkeys(["flow", *layers]) if layer in FLOW_TABS or layer in TAB_PARTS
            or layer in ("investigation", "evidence")]
    agent = lambda values: paths.path("/api/board/agent", {"id": entry, **values})  # noqa: E731
    flow = lambda values: paths.path("/api/board/agent/flow", {"id": entry, **values})  # noqa: E731
    own = Contents(paths, entry)
    known = Session(session)
    reads = [Read(paths.projected(paths.path("/api/board/agent/offline", {"id": entry, "part": part})),
                  tab="evidence" if part == "evidence" else None)
             for part in OFFLINE_PARTS if part in layers]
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
                         tab=tab)]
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
            return Read(agent({"part": "turns", "before": before}), then=follow, tab=tab)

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
                        then=follow, tab=tab)

        return Read(head, then=from_head, tab=tab)

    reads += session_reads("flow")
    for tab in tabs:
        if tab in FLOW_TABS:
            reads.append(flow_reads(tab))
            if tab == "flow":
                # The Flow tab's memory changes, its record (the map's commits) and its context pane's detail.
                reads += [Read(agent({"part": part}), then=own.of_detail, tab=tab) for part in ("memory", "record", "loaded")]
        elif tab in TAB_PARTS:
            part, lists = TAB_PARTS[tab]
            if tab == "procs" and paths.scope == "fleet":
                continue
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


class Contents:
    """The reads that carry content a list row cannot: each memory change's diff, and each rewind point's files and
    their diffs. Few per session; every other drawer is made in the copy from the saved lists."""

    def __init__(self, paths: Paths, entry: str) -> None:
        self.paths = paths
        self.entry = entry

    def _diff(self, first: str, second: str, absent: str | None = None) -> Read:
        url = self.paths.path("/api/board/memory/diff", {"first": first, "second": second, "absent": absent})
        return Read(self.paths.projected(url), drawer=True)

    def of_detail(self, payload: Any) -> list[Read]:
        if not isinstance(payload, dict):
            return []
        found: list[Read] = []
        for change in _records(payload.get("memory_changes")):
            absent = "first" if change.get("before_source") == "absent" else \
                "second" if change.get("after_source") == "absent" else None
            found.append(self._diff(change.get("before_hash") or "", change.get("after_hash") or "", absent))
        for point in _records(payload.get("checkpoints")):
            if point.get("kind") == "rewind_point" and point.get("message_id"):
                found.append(Read(self.paths.projected(self.paths.path(
                    "/api/board/agent/checkpoint/files", {"id": self.entry, "message_id": point["message_id"]})),
                    then=self._checkpoint_files, drawer=True))
        return found

    def _checkpoint_files(self, payload: Any) -> list[Read]:
        rows = (payload.get("files") or []) if isinstance(payload, dict) else []
        return [self._diff(row["blob_hash"], "") for row in rows if isinstance(row, dict) and row.get("blob_hash")]


def _records(value: Any) -> list[dict]:
    return [item for item in value if isinstance(item, dict)] if isinstance(value, list) else []


def failed(status: int) -> bool:
    """An answer that failed, not one the server gave on purpose: none (0), a 5xx, a timeout (408) or a throttle (429).
    A 404 or 409 that says why (no report, not available in this scope) is what the live page shows; the copy keeps it."""
    return status == 0 or status >= 500 or status in (408, 429)


def collect(answer: Answer, roots: list[Read], *, workers: int = READERS, timeout: float = READ_TIMEOUT,
            clock: Callable[[], float] = time.monotonic, step: float = 0.25) -> Iterator[dict]:
    """Read *roots* and every read they name, at most *workers* at once, and yield each answer as it ends. A read that
    raises, fails (see `failed`), or takes longer than *timeout* is left out (yielded as missed), and what it would
    have named is not read; the others go on. Any other answer (a 404 that says there is no report) is kept as it is,
    and only a 200 names further reads."""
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
                if failed(status):
                    missed += 1
                    if read.tab:
                        incomplete.add(read.tab)
                    yield {"missed": read.url, "planned": planned, "done": done}
                    continue
                text = body.decode("utf-8", "replace")
                yield {"url": read.url, "status": status, "body": text, "planned": planned, "done": done}
                if read.then and status == 200:
                    try:
                        named = read.then(json.loads(text))
                    except Exception:  # noqa: BLE001 — an answer of an unexpected shape names nothing more
                        log.exception("Offline bundle could not follow %s", read.url)
                        named = []
                    for following in named:
                        ask(following, read.tab)
        yield {"end": True, "planned": planned, "done": done,
               "tabs": {tab: tab not in incomplete for tab in sorted(tabs)}, "missed": missed}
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
    if "layers" in params:
        layers = [layer for layer in one("layers").split(",") if layer]
    else:
        # An older page names its tabs: they are read with both whole-session parts.
        layers = [tab for tab in one("tabs").split(",") if tab] + list(OFFLINE_PARTS)
    roots = plan(paths, entry, one("session_id"), layers)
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
