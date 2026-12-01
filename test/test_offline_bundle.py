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
from typing import Any
from urllib.parse import parse_qs, urlencode, urlparse

from aictl.dashboard import offline_bundle
from aictl.dashboard.offline_bundle import (MAX_LIST_PAGE, NODES_ROUTE, Contents, Paths, Read, bundle, collect, in_process,
                                           plan, serve)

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
        _url("/api/board/memory/diff", second="h2", absent="first"): {"diff": ""},
        _url("/api/board/agent/offline", id=ENTRY, part="thinking"): {"blocks": []},
        _url("/api/board/agent/offline", id=ENTRY, part="evidence"): {"rows": []},
        _url(flow, id=ENTRY, category="skills", limit=10000): {"turns": []},
        # The Flow context pane's reads.
        _url(agent, id=ENTRY, part="loaded"): {},
        _url("/api/session-mcp-usage", session_id="sid-1"): {"servers": []},
        # What the window reads when it opens.
        _url(agent, id=ENTRY, part="header"): {"agent": {"id": ENTRY}},
        _url(agent, id=ENTRY, part="counts"): {"counts": {}},
        NODES_ROUTE: {"rows": []},
        _url("/api/board/agent/recalls", id=ENTRY): {"recalls": []},
    }
    answer = _answers(payloads)
    params = {"id": [ENTRY], "session_id": ["sid-1"], "layers": ["tools,errors,thinking,evidence,memory"],
              "range": ["since=10&until=20"]}
    lines = list(bundle(answer, params, step=0.01))
    assert lines[0]["bundle"] == 1
    got = {line["url"] for line in lines if "url" in line}
    # Every canned answer is in the bundle: the list read to its end, the Flow windows down to the first event, the
    # head read again, and the memory diff; no drawer (the copy makes them from the rows).
    assert {_key(url) for url in got} == {_key(url) for url in payloads}
    head = _url(flow, id=ENTRY, limit=500)
    assert sum(_key(line["url"]) == _key(head) for line in lines if "url" in line) == 2
    end = lines[-1]
    assert end["end"] and end["missed"] == 0 and end["left_out"] == 0
    assert end["tabs"] == {"errors": True, "evidence": True, "flow": True, "tools": True}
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
    reads = plan(paths, ENTRY, "sid", ["tools", "thinking", "evidence"])
    offline = [read.url for read in reads if "/agent/offline" in read.url]
    assert len(offline) == 2 and all("scope=node" in url and "node_id=host-b" in url and "project=p1" in url
                                      and "repo=r1" in url for url in offline)
    # The tab reads carry the scope but not the project filter, as the window's tab reads do.
    tools = next(read.url for read in reads if "part=tools" in read.url)
    assert "scope=node" in tools and "project=" not in tools


_DRAWER_ROUTES = {"/api/board/tool", "/api/board/skill", "/api/board/file", "/api/board/error", "/api/board/prompt",
                  "/api/board/mcp/server", "/api/board/memory/versions", "/api/board/excerpt"}


def _session(tools: int, distinct_tools: int, files: int):
    """A fake session of *tools* calls over *distinct_tools* tools and *files* files: its tools part, the tool-call list
    page after page, its changes with the file list, failures and its whole flow in windows."""
    agent, flow = "/api/board/agent", "/api/board/agent/flow"
    calls = [{"ts": 1700000000.0 + n, "type": "tool_use", "to": f"tool-{n % distinct_tools}",
              "target": f"/w/f{n % files}.py", "params": json.dumps({"command": f"prog{n % 50} x"}), "turn_index": n // 100}
             for n in range(tools)]
    pages = [calls[at:at + MAX_LIST_PAGE] for at in range(0, max(len(calls), 1), MAX_LIST_PAGE)]

    def answer(url: str):
        parsed = urlparse(url)
        qs = {key: values[0] for key, values in parse_qs(parsed.query).items()}
        body: Any = {}
        if parsed.path == agent and qs.get("list") == "tool_calls":
            index = int(qs["after"])
            body = {"rows": pages[index], "next": str(index + 1) if index + 1 < len(pages) else None}
        elif parsed.path == agent and qs.get("list") == "files":
            body = {"rows": [{"path": f"/w/f{n}.py", "edits": 1} for n in range(files)], "next": None}
        elif parsed.path == agent and qs.get("part") == "tools":
            body = {"tool_calls": calls[:200], "pages": {"tool_calls": "0" if len(pages) > 1 or calls else None}}
        elif parsed.path == agent and qs.get("part") == "changes":
            body = {"files": [], "pages": {"files": "f1", "tests": None}}
        elif parsed.path == flow and "category" not in qs:
            # Every event in one read: the chunked windows are tested on their own.
            body = {"session_id": "sid-1", "turns": calls, "summary": {"offset": 0, "first_offset": 0, "flow_epoch": "e"}}
        elif parsed.path == flow:
            body = {"turns": [{"type": "skill_event", "name": f"skill-{n}", "ts": 1.0} for n in range(40)]}
        answer.asked.append(url)
        return 200, json.dumps(body).encode()

    answer.asked = []
    return answer


def _asked(tools: int, distinct_tools: int, files: int, layers: str) -> list[str]:
    answer = _session(tools, distinct_tools, files)
    lines = list(bundle(answer, {"id": [ENTRY], "session_id": ["sid-1"], "layers": [layers]}, step=0.005))
    assert lines[-1]["end"] and lines[-1]["missed"] == 0
    return answer.asked


def test_the_reads_of_a_copy_do_not_grow_with_the_session():
    """10,000 tool calls over 500 tools and 300 files plan no read per tool, skill or file drawer: the copy makes those
    drawers from the saved rows. The reads are of the same order as for a 10-call session."""
    layers = "flow,thinking,evidence,turns,tools,errors,changes,investigation,timeline"
    big = _asked(10_000, 500, 300, layers)
    small = _asked(10, 5, 3, layers)
    assert not [url for url in big if urlparse(url).path in _DRAWER_ROUTES]
    assert len(big) <= 60
    assert len(big) - len(small) <= 10_000 // MAX_LIST_PAGE + 2


def test_the_default_copy_reads_only_the_sessions_flow():
    """Flow alone (the default): what the window reads when it opens (header, tab counts, node list, recalls), its
    windows, its memory changes, record and context pane, its skill evidence and MCP servers. Nothing of the board, of
    another session, or of a layer not chosen (no memory diff without the memory layer)."""
    asked = _asked(10, 5, 3, "flow")
    paths = {urlparse(url).path for url in asked}
    assert paths == {"/api/board/agent/flow", "/api/board/agent", "/api/session-mcp-usage", "/api/board/nodes",
                     "/api/board/agent/recalls"}
    parts = {parse_qs(urlparse(url).query).get("part", [""])[0] for url in asked if urlparse(url).path == "/api/board/agent"}
    assert parts == {"memory", "record", "loaded", "header", "counts"}
    assert all(parse_qs(urlparse(url).query).get("id", [ENTRY])[0] == ENTRY for url in asked
               if urlparse(url).path.startswith("/api/board/agent"))
    assert [url for url in asked if urlparse(url).path == "/api/board/nodes"] == [NODES_ROUTE]
    assert not any("/api/history" in url for url in asked)


def test_a_layer_adds_only_its_own_reads():
    flow_only = set(_asked(10, 5, 3, "flow"))
    with_tools = set(_asked(10, 5, 3, "flow,tools"))
    added = with_tools - flow_only
    assert added and all(urlparse(url).path == "/api/board/agent" and ("part=tools" in url or "list=tool_calls" in url)
                         for url in added)
    with_thinking = set(_asked(10, 5, 3, "flow,thinking")) - flow_only
    assert [parse_qs(urlparse(url).query)["part"][0] for url in with_thinking] == ["thinking"]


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


def test_an_answer_the_server_gives_on_purpose_is_kept_and_not_counted_as_failed():
    """A 404 (no investigation report) or a 409 (not available in this scope) is what the live page shows: the copy
    keeps it as it is, the tab is read to its end, and nothing is counted as failed. A 5xx is still a failure."""
    answers = {
        "/api/board/investigation?session_id=s": (404, b'{"error": "No report"}'),
        "/api/board/agent?part=native": (409, b'{"error": "Not available in the fleet scope"}'),
        "/api/board/broken?n=1": (503, b'{"error": "store down"}'),
    }
    roots = [Read("/api/board/investigation?session_id=s", then=lambda _: [Read("/api/board/never")], tab="investigation"),
             Read("/api/board/agent?part=native", tab="native"), Read("/api/board/broken?n=1", tab="tools")]
    lines = list(collect(lambda url: answers[url], roots, step=0.01))
    kept = {line["url"]: (line["status"], json.loads(line["body"])) for line in lines if "url" in line}
    assert kept == {"/api/board/investigation?session_id=s": (404, {"error": "No report"}),
                    "/api/board/agent?part=native": (409, {"error": "Not available in the fleet scope"})}
    assert [line["missed"] for line in lines if "missed" in line and not line.get("end")] == ["/api/board/broken?n=1"]
    end = lines[-1]
    assert end["missed"] == 1
    assert end["tabs"] == {"investigation": True, "native": True, "tools": False}
    # Only a 200 names further reads.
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
    serve(handler, f"id={ENTRY}&layers=tools")
    assert handler.status == 200 and handler.headers_sent["Content-Encoding"] == "gzip"
    lines = [json.loads(line) for line in gzip.decompress(handler.wfile.getvalue()).decode().splitlines()]
    assert lines[0]["bundle"] == 1 and lines[-1]["end"]
    assert any("part=tools" in line.get("url", "") for line in lines)

    refused = _Handler(store=None)
    serve(refused, "layers=tools")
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


# ── What the window reads when it opens, and what each Flow detail needs (shared with the page's test) ──────────

WINDOW_KEYS = json.loads((Path(__file__).parent / "offline_window_keys.json").read_text())


def _pairs_key(route: str, query: list) -> tuple:
    return _key(f"{route}?{urlencode([tuple(pair) for pair in query])}")


def _planned(entry: str, scope: str, layers: str, answers: dict | None = None) -> set[tuple]:
    """The keys the bundle reads for *layers*, every read answered from the fixture's answers (else an empty 200)."""
    known = {_key(url): body for url, body in (answers or {}).items()}
    asked: list[str] = []

    def answer(url: str):
        asked.append(url)
        return 200, json.dumps(known.get(_key(url), {})).encode()

    params = {"id": [entry], "session_id": [WINDOW_KEYS["session_id"] if scope == "local" else entry],
              "layers": [layers], "scope": [scope] if scope != "local" else []}
    params = {key: value for key, value in params.items() if value}
    lines = list(bundle(answer, params, step=0.005))
    assert lines[-1]["end"]
    return {_key(url) for url in asked}


def test_the_bundle_plans_every_read_the_window_makes_when_it_opens():
    """test/offline_window_keys.json is shared with ui/test/ui/offline_window_keys.test.ts: the page builds these keys
    with the window's own path builders; here the default copy (Flow) plans each of them, in each scope."""
    for scope, entry in (("local", WINDOW_KEYS["entry"]), ("fleet", WINDOW_KEYS["fleet_entry"])):
        planned = _planned(entry, scope, "flow")
        for read in WINDOW_KEYS["opens"][scope]:
            assert _pairs_key(read["route"], read["query"]) in planned, (scope, read)


def test_the_bundle_plans_what_each_flow_detail_is_answered_from_with_its_layer():
    for case in WINDOW_KEYS["details"]:
        planned = _planned(WINDOW_KEYS["entry"], "local", f"flow,{case['layer']}", WINDOW_KEYS["answers"])
        assert _pairs_key(case["planned"]["route"], case["planned"]["query"]) in planned, case["name"]
        if case["layer"] != "flow":
            # Without its layer the copy does not hold it (the copy then names the layer).
            assert _pairs_key(case["planned"]["route"], case["planned"]["query"]) not in \
                _planned(WINDOW_KEYS["entry"], "local", "flow", WINDOW_KEYS["answers"]), case["name"]


def test_memory_and_rewind_contents_are_their_own_capped_layer():
    """The content reads follow the session: they are read only with the memory layer, at most the cap, and the end
    line counts what the cap left out."""
    changes = [{"before_hash": f"a{n}", "after_hash": f"b{n}", "path": "/m.md"} for n in range(40)]
    points = [{"kind": "rewind_point", "message_id": f"m{n}"} for n in range(10)]

    def answer(url: str):
        parsed = urlparse(url)
        if parsed.path == "/api/board/agent" and "part=memory" in url:
            return 200, json.dumps({"memory_changes": changes, "checkpoints": points}).encode()
        if parsed.path == "/api/board/agent/checkpoint/files":
            return 200, json.dumps({"files": [{"blob_hash": f"{url}-{n}"} for n in range(5)]}).encode()
        return 200, b"{}"

    paths = Paths("local", "", "", "")
    contents = Contents(paths, ENTRY, cap=20)
    roots = plan(paths, ENTRY, "sid", ["memory"], contents)
    lines = list(collect(answer, roots, step=0.005, left_out=lambda: contents.left_out))
    reads = [line["url"] for line in lines if "url" in line and
             urlparse(line["url"]).path in ("/api/board/memory/diff", "/api/board/agent/checkpoint/files")]
    assert len(reads) == 20
    assert lines[-1]["left_out"] == 40 + 10 - 20
    # Without the layer: no content read at all.
    without = [read.url for read in plan(paths, ENTRY, "sid", ["flow"])]
    assert not [url for url in without if "/memory/diff" in url or "/checkpoint/files" in url]


def test_a_timed_out_read_frees_its_slot_at_once():
    """One worker, one read that never answers: the next read starts when the first is abandoned, not when it ends."""
    release = threading.Event()

    def answer(url: str):
        if "hang" in url:
            release.wait(5)
        return 200, b"{}"

    started = time.monotonic()
    try:
        lines = list(collect(answer, [Read("/api/board/hang"), Read("/api/board/ok")], workers=1, timeout=0.1, step=0.01))
    finally:
        release.set()
    assert time.monotonic() - started < 2
    assert [line["url"] for line in lines if "url" in line] == ["/api/board/ok"]
    assert [line["missed"] for line in lines if "missed" in line and not line.get("end")] == ["/api/board/hang"]


def test_reads_that_never_answer_stop_the_bundle_once_every_slot_hangs():
    release = threading.Event()
    try:
        lines = list(collect(lambda url: (release.wait(5), (200, b"{}"))[1], [Read(f"/api/board/x?n={n}") for n in range(6)],
                             workers=2, timeout=0.05, step=0.01, abandoned=2))
    finally:
        release.set()
    assert lines[-1]["end"] and lines[-1]["missed"] == 6


def test_a_failed_shared_flow_read_marks_every_tab_that_depends_on_it():
    """The flow's head is one read for Flow and Timeline: when it fails both are incomplete. A 4xx on a flow window
    leaves the windows before it unread: its tabs are incomplete. A failed header marks every tab."""
    head = "/api/board/agent/flow?id=sess-1&limit=500"
    roots = [Read(head, tab="flow"), Read(head, tab="timeline"), Read("/api/board/agent?part=tools", tab="tools")]
    lines = list(collect(lambda url: (503, b"{}") if url == head else (200, b"{}"), roots, step=0.005))
    assert lines[-1]["tabs"] == {"flow": False, "timeline": False, "tools": True}

    window = Read("/api/board/agent/flow?offset=0", tab="flow", needs_ok=True)
    lines = list(collect(lambda url: (409, b'{"error": "epoch"}'), [window, Read("/api/x", tab="tools")], step=0.005))
    assert lines[-1]["tabs"] == {"flow": False, "tools": True} and lines[-1]["missed"] == 0

    header = Read("/api/board/agent?part=header", tab="flow", shared=True)
    lines = list(collect(lambda url: (500, b"") if "header" in url else (200, b"{}"),
                         [header, Read("/api/x", tab="tools")], step=0.005))
    assert lines[-1]["tabs"] == {"flow": False, "tools": False}


def test_the_bundle_answers_the_node_list_through_the_handler():
    answer = in_process(None, None, nodes=lambda qs: (200, json.dumps({"rows": [], "asked": qs}).encode()))
    status, body = answer(NODES_ROUTE)
    assert status == 200 and json.loads(body)["asked"] == {"view": ["nodes"], "scope": ["fleet"]}
