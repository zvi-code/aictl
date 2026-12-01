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
    {"end": true, "planned": n, "done": m, "tabs": {tab: read to its end}, "missed": k}   last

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
    reads.append(Read(paths.projected(flow({"category": "skills", "limit": SKILLS_LIMIT}))))
    drawers = Drawers(paths, entry, session)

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


class Drawers:
    """The drawers a step, failure, prompt, memory change or rewind point opens, as src/offline/detailReads.ts names
    them. Tool, skill, file and Flow context drawers are left to the page: it names them from the answers here and
    reads only those not given."""

    def __init__(self, paths: Paths, entry: str, session: str) -> None:
        self.paths = paths
        self.entry = entry
        self.session = session

    def _url(self, route: str, values: dict[str, Any], *, ranged: bool = False) -> Read:
        return Read(self.paths.projected(self.paths.path(route, values, ranged=ranged)), drawer=True)

    def _prompt(self, ts: Any) -> list[Read]:
        if not self.session or not isinstance(ts, (int, float)):
            return []
        return [self._url("/api/board/prompt", {"ts": ts, "session_id": self.session})]

    def _diff(self, first: str, second: str, absent: str | None = None) -> Read:
        return self._url("/api/board/memory/diff", {"first": first, "second": second, "absent": absent})

    def of_flow(self, payload: Any) -> list[Read]:
        if isinstance(payload, dict) and not self.session and isinstance(payload.get("session_id"), str):
            # The window takes the session id from the flow when it was not given (detailReads.ts).
            self.session = payload["session_id"]
        rows = (payload.get("turns") or []) if isinstance(payload, dict) else []
        return [read for event in rows if isinstance(event, dict) and event.get("type") == "user_message"
                for read in self._prompt(event.get("ts"))]

    def of_detail(self, payload: Any, *, part: str = "", errors_list: bool = False) -> list[Read]:
        """What an answer of /api/board/agent opens: *part* the part it is, *errors_list* a page of the failures."""
        if not isinstance(payload, dict):
            return []
        found: list[Read] = []
        for change in payload.get("memory_changes") or []:
            absent = "first" if change.get("before_source") == "absent" else \
                "second" if change.get("after_source") == "absent" else None
            found.append(self._diff(change.get("before_hash") or "", change.get("after_hash") or "", absent))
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
               "tabs": {tab: tab not in incomplete for tab in sorted(tabs)}, "missed": missed}
    finally:
        pool.shutdown(wait=False, cancel_futures=True)


def in_process(db: Any, store: Any, is_allowed: Callable[[str], bool] | None = None) -> Answer:
    """Answer a GET of the session window in this process, with the handler its route calls."""
    from .board_routes import BoardRequestError, handle_get
    from .session_routes import local_flow

    def answer(url: str) -> tuple[int, bytes]:
        parsed = urlparse(url)
        qs = parse_qs(parsed.query, keep_blank_values=True)
        scoped = "node_id" in qs or any(v in {"node", "fleet"} for v in qs.get("scope", ()))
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
