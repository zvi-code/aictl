"""The server's bundle of an offline copy (/api/board/agent/bundle): every answer the session window reads, under the
request the window sends, read several at a time, streamed as gzip NDJSON.

Every name and text here is invented for the test.
"""

from __future__ import annotations

import gzip
import io
import json
import threading
import time
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import parse_qs, parse_qsl, urlencode, urlparse

from aictl.dashboard import offline_bundle
from aictl.dashboard.offline_bundle import MAX_LIST_PAGE, Paths, Read, bundle, collect, in_process, plan, serve

ENTRY = "sess-1"


def _answers(payloads: dict[tuple, dict]):
    """A fake in-process read: the answer of a URL by its path and sorted query, 404 for any other."""

    def key(url: str) -> tuple:
        parsed = urlparse(url)
        query = parse_qs(parsed.query, keep_blank_values=True)
        return (parsed.path, tuple(sorted((k, v[0]) for k, v in query.items())))

    known = {key(url): body for url, body in payloads.items()}
    asked: list[str] = []

    def answer(url: str):
        asked.append(url)
        body = known.get(key(url))
        return (200, json.dumps(body).encode()) if body is not None else (404, b'{"error": "No such route"}')

    answer.asked = asked
    return answer


def _url(route: str, **values) -> str:
    from urllib.parse import urlencode

    return f"{route}?{urlencode(values)}"


def test_the_bundle_gives_each_answer_under_the_request_the_session_window_sends():
    agent = "/api/board/agent"
    flow = "/api/board/agent/flow"
    payloads = {
        _url(agent, id=ENTRY, part="tools"): {"pages": {"tool_calls": "c1"}},
        _url(agent, id=ENTRY, list="tool_calls", after="c1", limit=MAX_LIST_PAGE): {"rows": [{"key": "t"}], "next": "c2"},
        _url(agent, id=ENTRY, list="tool_calls", after="c2", limit=MAX_LIST_PAGE): {"rows": [], "next": None},
        _url(agent, id=ENTRY, part="errors"): {"errors": [{"key": "err-1"}], "pages": {}},
        _url(agent, id=ENTRY, part="memory"): {"memory_changes": [
            {"before_hash": "", "after_hash": "h2", "before_source": "absent", "path": "/m.md"}]},
        _url(agent, id=ENTRY, part="record"): {},
        _url(flow, id=ENTRY, limit=500): {"summary": {"offset": 12000, "first_offset": 0, "flow_epoch": "e"},
                                          "turns": [{"type": "user_message", "ts": 1700000000.0}]},
        _url(flow, id=ENTRY, offset=2000, limit=10000, load="all"): {
            "summary": {"offset": 2000, "first_offset": 0, "flow_epoch": "e"}, "turns": []},
        _url(flow, id=ENTRY, offset=-8000, limit=10000): {
            "summary": {"offset": 0, "first_offset": 0, "flow_epoch": "e"}, "turns": []},
        _url("/api/board/prompt", ts=1700000000, session_id="sid-1"): {"prompt": "x"},
        _url("/api/board/memory/diff", second="h2", absent="first"): {"diff": ""},
        _url("/api/board/error", key="err-1", since=10, until=20): {"rows": []},
        _url("/api/board/agent/offline", id=ENTRY, part="thinking"): {"blocks": []},
        _url("/api/board/agent/offline", id=ENTRY, part="evidence"): {"rows": []},
        _url(flow, id=ENTRY, category="skills", limit=10000): {"turns": []},
        # The memory change's file drawer: its edits (with the range) and its versions; the Flow context pane's reads.
        _url("/api/board/file", path="/m.md", since=10, until=20): {"path": "/m.md"},
        _url("/api/board/memory/versions", path="/m.md"): {"versions": []},
        _url(agent, id=ENTRY, part="loaded"): {},
        _url("/api/session-mcp-usage", session_id="sid-1"): {"servers": []},
    }
    answer = _answers(payloads)
    params = {"id": [ENTRY], "session_id": ["sid-1"], "tabs": ["tools,errors,flow"], "range": ["since=10&until=20"]}
    lines = list(bundle(answer, params, step=0.01))
    assert lines[0]["bundle"] == 1
    got = {line["url"] for line in lines if "url" in line}
    # Every canned answer is in the bundle: the list read to its end, the Flow windows down to the first event, the
    # head read again, and the drawers their rows open (the prompt, the memory diff, the failure with the range).
    assert {_key(url) for url in got} == {_key(url) for url in payloads}
    head = _url(flow, id=ENTRY, limit=500)
    assert sum(_key(line["url"]) == _key(head) for line in lines if "url" in line) == 2
    end = lines[-1]
    assert end["end"] and end["missed"] == 0 and end["tabs"] == {"errors": True, "flow": True, "tools": True}
    assert end["done"] == end["planned"]
    # Each body is the route's own JSON text.
    for line in lines:
        if "url" in line:
            json.loads(line["body"])


def _key(url: str) -> tuple:
    parsed = urlparse(url)
    query = parse_qs(parsed.query, keep_blank_values=True)
    return (parsed.path, tuple(sorted((k, tuple(v)) for k, v in query.items())))


def test_a_scoped_window_reads_with_its_scope_and_its_project_filter():
    paths = Paths("node", "host-b", "", "project=p1&repo=r1")
    reads = plan(paths, ENTRY, "sid", ["tools"])
    offline = [read.url for read in reads if "/agent/offline" in read.url]
    assert offline and all("scope=node" in url and "node_id=host-b" in url and "project=p1" in url and "repo=r1" in url
                           for url in offline)
    # The tab reads carry the scope but not the project filter, as the window's tab reads do.
    tools = next(read.url for read in reads if "part=tools" in read.url)
    assert "scope=node" in tools and "project=" not in tools


DRAWER_KEYS = json.loads((Path(__file__).parent / "offline_drawer_keys.json").read_text())
DRAWER_RANGE = "since=1700000000&until=1700086400&buckets=48"
# Parameters that never change an answer (ui/src/offline/urlKey.ts VOLATILE): the page's key leaves them out.
_VOLATILE = {"viewer", "_", "cb", "nocache"}


def _answer_key(url: str) -> tuple:
    """The page's key of an answer (urlKey.ts answerKey): the path and the parameters sorted by name, in order."""
    parsed = urlparse(url)
    pairs = [(k, v) for k, v in parse_qsl(parsed.query, keep_blank_values=True) if k not in _VOLATILE]
    return (parsed.path, tuple(sorted(pairs, key=lambda pair: pair[0])))


def test_the_bundle_reads_each_drawer_once_under_the_key_the_page_reads_it_by():
    """test/offline_drawer_keys.json is shared with ui/test/ui/offline_drawer_keys.test.ts: both sides name the same
    tool, skill, file, MCP server and MCP usage reads for the same answers, each once."""
    answers = {_answer_key(url): body for url, body in DRAWER_KEYS["answers"].items()}
    asked: list[str] = []

    def answer(url: str):
        asked.append(url)
        body = answers.get(_answer_key(url))
        return (200, json.dumps(body).encode()) if body is not None else (404, b'{"error": "No such route"}')

    params = {"id": [DRAWER_KEYS["entry"]], "session_id": [DRAWER_KEYS["session_id"]], "tabs": ["flow"],
              "range": [DRAWER_RANGE]}
    lines = list(bundle(answer, params, step=0.01))
    assert lines[-1]["end"] and lines[-1]["drawers"] == 1
    routes = set(DRAWER_KEYS["routes"])
    drawers = [url for url in asked if urlparse(url).path in routes]
    # One read per distinct drawer, however many rows open it (Bash's git group is opened by two calls and the totals).
    assert len(drawers) == len({_answer_key(url) for url in drawers})
    ranged = parse_qsl(DRAWER_RANGE)

    def expected_url(case: dict) -> str:
        return f"{case['route']}?{urlencode([tuple(pair) for pair in case['query']] + (ranged if case['ranged'] else []))}"

    expected = {_answer_key(expected_url(case)) for case in DRAWER_KEYS["expected"]}
    assert {_answer_key(url) for url in drawers} == expected


def test_a_drawer_of_a_scoped_window_names_its_file_by_record():
    """In a node's or the fleet's scope a file drawer reads the file's record (the node and the path), without the
    range, and no excerpt; the MCP usage is the session's records."""
    paths = Paths("node", "host-b", "since=1&until=2", "")
    drawers = offline_bundle.Drawers(paths, ENTRY, "sid")
    urls = [read.url for read in drawers.file("/w/AGENTS.md", 1)]
    record = json.dumps(["host-b", "/w/AGENTS.md"], separators=(",", ":"))
    assert _answer_key(urls[0]) == _answer_key(_url("/api/board/file", path="/w/AGENTS.md", record=record, scope="node",
                                                    node_id="host-b"))
    assert not any("/api/board/excerpt" in url for url in urls)
    assert any(urlparse(read.url).path == "/api/board/session/records" for read in drawers.context_roots())


def test_reads_run_in_parallel_up_to_the_bound():
    running = 0
    most = 0
    lock = threading.Lock()

    def answer(url: str):
        nonlocal running, most
        with lock:
            running += 1
            most = max(most, running)
        time.sleep(0.05)
        with lock:
            running -= 1
        return 200, b"{}"

    lines = list(collect(answer, [Read(f"/api/board/x?n={n}") for n in range(12)], workers=3, step=0.01))
    assert most == 3
    assert sum("url" in line for line in lines) == 12


def test_a_failed_or_slow_read_is_left_out_and_the_bundle_still_ends():
    release = threading.Event()

    def answer(url: str):
        if "fail" in url:
            raise RuntimeError("store down")
        if "slow" in url:
            release.wait(5)
        return 200, b"{}"

    follow = Read("/api/board/fail?n=1", then=lambda _: [Read("/api/board/never")], tab="tools")
    roots = [follow, Read("/api/board/slow?n=1", tab="flow"), Read("/api/board/ok?n=1", tab="turns")]
    try:
        lines = list(collect(answer, roots, workers=2, timeout=0.2, step=0.02))
    finally:
        release.set()
    missed = {line["missed"] for line in lines if "missed" in line and not line.get("end")}
    assert missed == {"/api/board/fail?n=1", "/api/board/slow?n=1"}
    assert [line["url"] for line in lines if "url" in line] == ["/api/board/ok?n=1"]
    end = lines[-1]
    assert end["end"] and end["missed"] == 2
    assert end["tabs"] == {"flow": False, "tools": False, "turns": True}
    # What a failed read would have named is not read.
    assert all("never" not in line.get("url", "") for line in lines)


class _Handler:
    """Enough of the dashboard's request handler for serve(): it records what is written."""

    def __init__(self, store):
        self._db = store
        self.server = SimpleNamespace(store=store, allowed=SimpleNamespace(is_allowed=lambda _p: False))
        self.wfile = io.BytesIO()
        self.headers_sent: dict[str, str] = {}
        self.status = 0
        self.json = None

    def send_response(self, code, message=None):
        self.status = code

    def send_header(self, key, value):
        self.headers_sent[key] = value

    def end_headers(self):
        pass

    def _json_response(self, body, status=200):
        self.status, self.json = status, body


def test_the_route_streams_gzip_lines_and_a_missing_id_is_refused(monkeypatch):
    monkeypatch.setattr(offline_bundle, "in_process", lambda *_a, **_k: (lambda url: (200, b'{"ok": true}')))
    handler = _Handler(store=None)
    serve(handler, f"id={ENTRY}&tabs=otel")
    assert handler.status == 200 and handler.headers_sent["Content-Encoding"] == "gzip"
    lines = [json.loads(line) for line in gzip.decompress(handler.wfile.getvalue()).decode().splitlines()]
    assert lines[0]["bundle"] == 1 and lines[-1]["end"]
    assert any("part=otel" in line.get("url", "") for line in lines)

    refused = _Handler(store=None)
    serve(refused, "tabs=otel")
    assert refused.status == 400 and refused.json == {"error": "Missing id"}


def test_the_bundle_works_over_a_store_that_is_not_kusto():
    """The bundle reads through the route handlers over the reader interface: a fixture reader (no Kusto) serves it.
    A view the fixture does not have fails its read, which is left out; the bundle still ends."""
    from aictl.stores import Store
    from aictl.stores.testing import FixtureReader, MemoryWriter

    reader = FixtureReader({})
    store = Store(reader=reader, writer=MemoryWriter())
    lines = list(bundle(in_process(store, store), {"id": [ENTRY], "tabs": ["tools,flow"]}, step=0.01))
    assert lines[0]["bundle"] == 1 and lines[-1]["end"]
    assert lines[-1]["done"] == lines[-1]["planned"]


def test_the_bundle_module_knows_no_store():
    source = Path(offline_bundle.__file__).read_text().lower()
    code = source.split('"""', 2)[2]  # past the module doc, which names the Kusto reader as one reader of many
    assert "kusto" not in code and "kql" not in code
