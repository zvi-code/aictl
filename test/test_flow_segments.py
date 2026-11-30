"""A session flow is read in segments: newest first, older ones on demand, only changed ones again.

The views are modelled in Python (rows by time window, stamps per segment), so the reads the flow
issues can be counted and their limits checked.
"""

from __future__ import annotations

import pytest

from aictl.dashboard import flow_projection
from aictl.dashboard.projections.history import HistoryScope
from aictl.stores import Store
from aictl.stores.testing import FixtureReader

T = 1_795_000_000.0
SID = "long-s"


class Session:
    """The records of one session: (ts, row) with a version each, and the reads made of them."""

    def __init__(self, turns: int, calls_per_turn: int = 3):
        self.version = 0
        self.records: list[dict] = []
        self.reads: list[tuple[str, dict]] = []
        self.add({"row_type": "session", "values": ["claude-code", "/p", T, None]}, None, key="session")
        self.add({"row_type": "known", "values": [True]}, None, key="known")
        for turn in range(turns):
            self.turn(T + 100 * turn + 1, calls_per_turn)

    def add(self, row: dict, ts: float | None, *, key: str) -> None:
        self.version += 1
        self.records = [r for r in self.records if r["key"] != key]
        self.records.append({"key": key, "ts": ts, "v": self.version, "row": row})

    def turn(self, at: float, calls: int) -> None:
        self.add({"row_type": "prompt", "values": [at, "", f"prompt {at}"]}, at, key=f"p{at}")
        for i in range(calls):
            ts = at + 1 + i
            self.add({"row_type": "call", "values": [ts, "", "m", 10, 2, 0, 0, 0.0, 100.0, 50.0, "stop", 0, "", None]},
                     ts, key=f"c{ts}")
            self.add({"row_type": "use", "values": [ts + 0.5, "", "Bash", f"run {ts}", "", "", 5.0, 0, 0, "auto"]},
                     ts + 0.5, key=f"u{ts}")

    def flow(self, params: dict) -> list[dict]:
        self.reads.append(("sequence.flow", dict(params)))
        lo, hi = params["since"], params["until"]
        return [r["row"] for r in self.records if r["ts"] is None or lo <= r["ts"] < hi]

    def bounds(self, params: dict) -> list[dict]:
        self.reads.append(("sequence.flow_bounds", dict(params)))
        since, until, layout = params["since"], params["until"], list(params.get("segment_bounds") or [])
        before = layout[0] if layout else until
        versions = [(until if r["key"] == "session" or r["ts"] is None else r["ts"], r["v"]) for r in self.records]
        stamps = []
        for index, lo in enumerate(layout):
            hi = layout[index + 1] if index + 1 < len(layout) else float("inf")
            inside = [v for ts, v in versions if lo <= ts < hi]
            if inside:
                stamps.append({"segment": index, "versions": len(inside), "newest": str(max(inside))})
        records = sorted((ts for ts, _ in versions if since <= ts < before), reverse=True)
        starts = [r["ts"] for r in self.records if r["row"]["row_type"] == "prompt" and since < r["ts"] < before]
        rows = params["page_rows"]
        cutoff = records[rows - 1] if len(records) >= rows else None
        start = max((s for s in starts if cutoff is not None and s <= cutoff), default=None)
        page_lo = since if cutoff is None or start is None else start
        page = [v for ts, v in versions if page_lo <= ts and (ts < before or not layout)]
        last = max((r["ts"] for r in self.records if r["row"]["row_type"] == "prompt" and since < r["ts"] < until),
                   default=None)
        return [{"stamps": stamps, "page_lo": page_lo, "page_stamp": [len(page), str(max(page, default=""))],
                 "older": bool(records), "last_turn": last}]

    def counts(self, params: dict) -> list[dict]:
        self.reads.append(("sequence.flow_counts", dict(params)))
        since, until, chunk = params["since"], params["until"], params.get("chunk_rows") or 0
        kinds = [r["row"]["row_type"] for r in self.records if r["ts"] is not None and r["ts"] < since]
        ascending = sorted(r["ts"] for r in self.records if r["ts"] is not None and since < r["ts"] < until)
        cuts = [ascending[n - 1] for n in range(chunk, len(ascending) + 1, chunk)] if chunk else []
        return [{"turns": kinds.count("prompt"), "requests": kinds.count("call"), "cuts": cuts}]

    def event_log(self, params: dict) -> list[dict]:
        self.reads.append(("sequence.event_log", dict(params)))
        return []

    def store(self) -> Store:
        return Store(reader=FixtureReader({
            "agents.resolve": [],
            "sequence.flow": self.flow,
            "sequence.flow_bounds": self.bounds,
            "sequence.flow_counts": self.counts,
            "sequence.event_log": self.event_log,
            "sequence.pid_sessions": [],
        }))

    def flow_reads(self) -> list[dict]:
        return [params for view, params in self.reads if view == "sequence.flow"]


@pytest.fixture(autouse=True)
def small_pages(monkeypatch):
    # Four records a page: a session of a few turns is read in several segments.
    monkeypatch.setattr(flow_projection, "FLOW_PAGE_ROWS", 4)


def test_a_flow_opens_with_its_newest_segment_and_no_read_returns_more_than_the_limit():
    session = Session(turns=20)
    db = session.store()
    status, body = flow_projection.agent_flow(db, SID, now=T + 10_000)
    assert status == 200
    reads = session.flow_reads()
    assert len(reads) == 1 and reads[0]["since"] > T  # the newest turn only, not the session
    assert all(params["limit"] < flow_projection.FLOW_READ_ROWS for view, params in session.reads
               if view in ("sequence.flow", "sequence.event_log"))
    summary = body["summary"]
    assert summary["older_events"] and not summary["complete"] and summary["first_offset"] == 0
    assert [e["type"] for e in body["turns"]][0] == "user_message"


def test_older_segments_load_on_demand_and_keep_the_positions_of_events_already_shown():
    session = Session(turns=20)
    db = session.store()
    _, newest = flow_projection.agent_flow(db, SID, now=T + 10_000)
    shown = {(e["ts"], e["type"]): e["step"] for e in newest["turns"]}
    _, older = flow_projection.agent_flow(db, SID, now=T + 10_000, offset=newest["summary"]["first_offset"] - 5,
                                         limit=5)
    assert older["summary"]["first_offset"] < newest["summary"]["first_offset"]
    assert older["summary"]["flow_epoch"] == newest["summary"]["flow_epoch"]
    assert all(e["ts"] < min(ts for ts, _ in shown) for e in older["turns"])
    _, again = flow_projection.agent_flow(db, SID, now=T + 10_000, offset=0, limit=500)
    assert {(e["ts"], e["type"]): e["step"] for e in again["turns"]} == shown


def test_the_live_stream_and_the_http_route_read_one_flow_cache():
    # The stream's newest window and the HTTP route's older windows must share one epoch and anchor,
    # or the page can never join an older window to the window it has.
    from aictl.dashboard.live.projection import _ProjectionDB

    session = Session(turns=20)
    db = session.store()
    live = _ProjectionDB(db, "epoch-1")
    history = HistoryScope.local(db)
    _, newest = flow_projection.agent_flow(live, SID, now=T + 10_000, limit=500, history=history)
    _, older = flow_projection.agent_flow(db, SID, now=T + 10_000, offset=newest["summary"]["first_offset"] - 5, limit=5,
                                         history=history)
    assert older["summary"]["flow_epoch"] == newest["summary"]["flow_epoch"] != ""
    assert older["summary"]["first_offset"] < newest["summary"]["first_offset"]
    assert older["summary"]["matched_events"] >= newest["summary"]["matched_events"]


def test_all_segments_read_give_the_events_of_one_whole_read_in_the_same_order():
    session = Session(turns=12)
    db = session.store()
    history = HistoryScope.local(db)
    flow_projection.agent_flow(db, SID, now=T + 10_000)
    _, paged, _ = flow_projection._session_flow(db, SID, 0.0, T + 10_060, None, history, open_end=True, whole=True)
    _, whole, _ = flow_projection._session_flow_build(db, None, SID, 0.0, T + 10_060, None, history=history)
    key = lambda e: (e["ts"], e["type"], e.get("to"), e.get("message"))  # noqa: E731
    assert [key(e) for e in paged] == [key(e) for e in whole]
    assert len(paged) == 12 * 7 + 1  # and the session start


def test_a_live_update_reads_only_the_segment_that_changed():
    session = Session(turns=12)
    db = session.store()
    flow_projection.agent_flow(db, SID, now=T + 10_000)
    flow_projection.agent_flow(db, SID, now=T + 10_000, offset=-10_000, limit=500)  # every segment read
    session.reads.clear()
    _, same = flow_projection.agent_flow(db, SID, now=T + 10_000)
    assert session.flow_reads() == []  # unchanged stamps: nothing is read again
    session.turn(T + 5000, calls=2)
    _, grown = flow_projection.agent_flow(db, SID, now=T + 10_000)
    reads = session.flow_reads()
    assert reads and all(params["since"] >= T + 1101 for params in reads)  # the newest turns, not the session
    assert grown["turns"][-1]["ts"] > same["turns"][-1]["ts"]
    assert grown["summary"]["flow_epoch"] == same["summary"]["flow_epoch"]


def test_a_flow_opened_at_a_model_call_reads_down_to_it_and_states_its_position():
    # A thinking search result opens the flow at its call: one read with `at` reads the older segments down to the
    # call's time and states its position, and a window from that position holds the call (no walk window by window).
    session = Session(turns=20)
    db = session.store()
    _, newest = flow_projection.agent_flow(db, SID, now=T + 10_000)
    call = T + 100 * 2 + 3  # a model call of the third turn, far older than the newest segment
    assert all(e["ts"] > call for e in newest["turns"])
    _, located = flow_projection.agent_flow(db, SID, now=T + 10_000, at=call, limit=1)
    summary = located["summary"]
    assert summary["flow_epoch"] == newest["summary"]["flow_epoch"]
    position = summary["at_offset"]
    assert position is not None and position >= summary["first_offset"] and position < 0
    _, window = flow_projection.agent_flow(db, SID, now=T + 10_000, offset=position, limit=1)
    [event] = window["turns"]
    assert (event["type"], event["ts"]) == ("api_call", call)
    # A time between events names the first event at or after it.
    _, between = flow_projection.agent_flow(db, SID, now=T + 10_000, at=call + 0.25, limit=1)
    _, after = flow_projection.agent_flow(db, SID, now=T + 10_000, offset=between["summary"]["at_offset"], limit=1)
    assert after["turns"][0]["ts"] >= call + 0.25


def _all_windows(db, newest: dict, *, limit: int = 7) -> list[dict]:
    """Every event of the flow, window by window down from the newest, as the page reads them (Load older)."""
    events = list(newest["turns"])
    oldest = newest["summary"]["offset"]
    while True:
        _, older = flow_projection.agent_flow(db, SID, now=T + 10_000, offset=oldest - limit, limit=limit)
        summary = older["summary"]
        assert summary["flow_epoch"] == newest["summary"]["flow_epoch"]
        if summary["offset"] >= oldest:
            return events
        events = older["turns"][:oldest - summary["offset"]] + events
        oldest = summary["offset"]


def test_turns_and_requests_count_from_the_sessions_start_in_every_window():
    # The flow is read newest first; numbers counted from the first read gave the older turns
    # "Turn -22" and requests of zero and below. Each window states the session's own numbers.
    session = Session(turns=20)
    db = session.store()
    _, newest = flow_projection.agent_flow(db, SID, now=T + 10_000, limit=7)
    assert newest["summary"]["older_events"]
    prompts = [e for e in newest["turns"] if e["type"] == "user_message"]
    assert [e["turn_index"] for e in prompts] == [20]  # the newest prompt is the session's 20th
    assert [e["request_n"] for e in newest["turns"] if e["type"] == "api_call"] == [58, 59, 60]
    assert newest["summary"]["session_turns"] == 20 and newest["summary"]["session_requests"] == 60
    events = _all_windows(db, newest)
    assert [e["turn_index"] for e in events if e["type"] == "user_message"] == list(range(1, 21))
    assert [e["request_n"] for e in events if e["type"] == "api_call"] == list(range(1, 61))
    assert all(e["turn_index"] >= 1 for e in events if e["type"] != "session_start")


def test_step_numbers_are_given_once_the_flow_is_read_from_the_start_and_never_below_one():
    session = Session(turns=20)
    db = session.store()
    _, newest = flow_projection.agent_flow(db, SID, now=T + 10_000, limit=500)
    # Steps are counted only by reading every step before them: not given while older ones are unread.
    assert not newest["summary"]["step_numbers"]
    assert all("step_n" not in e for e in newest["turns"])
    identities = {(e["ts"], e["type"]): e["step"] for e in newest["turns"]}
    _, whole = flow_projection.agent_flow(db, SID, now=T + 10_000, offset=-10_000, limit=500, load_all=True)
    summary = whole["summary"]
    assert summary["complete"] and summary["step_numbers"]
    numbers = [e["step_n"] for e in whole["turns"]]
    assert numbers[0] == 1 and numbers == sorted(numbers) and numbers[-1] == summary["total_steps"]
    # The steps' identities in this flow did not move: windows read earlier still join the new ones.
    _, again = flow_projection.agent_flow(db, SID, now=T + 10_000, limit=500)
    assert {(e["ts"], e["type"]): e["step"] for e in again["turns"] if (e["ts"], e["type"]) in identities} == identities
    assert all(e["step_n"] >= 1 for e in again["turns"])


def test_load_all_reads_the_rest_of_the_session_at_once_in_parts(monkeypatch):
    # Load all read one segment at a time, each with its own stamp check and pages of the segment's
    # whole read: minutes for a long session. It now reads the rest in a few parts after one check.
    monkeypatch.setattr(flow_projection, "FLOW_CHUNK_ROWS", 30)
    session = Session(turns=40)
    db = session.store()
    flow_projection.agent_flow(db, SID, now=T + 10_000)
    session.reads.clear()
    _, whole = flow_projection.agent_flow(db, SID, now=T + 10_000, offset=-100_000, limit=5000, load_all=True)
    bounds = [params for view, params in session.reads if view == "sequence.flow_bounds"]
    counts = [params for view, params in session.reads if view == "sequence.flow_counts"]
    reads = session.flow_reads()
    assert len(bounds) == 1 and len(counts) == 1 and counts[0]["chunk_rows"] == 30
    records = 40 * 7
    assert 2 <= len(reads) <= records // 30 + 2  # parts of about FLOW_CHUNK_ROWS records, not one per turn
    assert all(params["limit"] == flow_projection.FLOW_CHUNK_READ - 1 for params in reads)
    assert whole["summary"]["complete"] and not whole["summary"]["older_events"]
    history = HistoryScope.local(db)
    _, read_once, _ = flow_projection._session_flow_build(db, None, SID, 0.0, T + 10_060, None, history=history)
    key = lambda e: (e["ts"], e["type"], e.get("to"), e.get("message"))  # noqa: E731
    assert [key(e) for e in whole["turns"]] == [key(e) for e in read_once]


def test_windows_of_one_flow_number_its_events_once(monkeypatch):
    # Each window numbered and filtered every event of the flow again: a Load all of 70 000 events in
    # windows of 5 000 spent seconds per window before sending any.
    session = Session(turns=12)
    db = session.store()
    made = []
    numbered = flow_projection._numbered_flow
    monkeypatch.setattr(flow_projection, "_numbered_flow", lambda *a, **k: made.append(1) or numbered(*a, **k))
    flow_projection.agent_flow(db, SID, now=T + 10_000, offset=-10_000, limit=5, load_all=True)
    for offset in range(-80, 0, 5):
        flow_projection.agent_flow(db, SID, now=T + 10_000, offset=offset, limit=5)
    assert len(made) == 1
    session.turn(T + 5000, calls=2)  # the session changed: numbered again, with the new turn
    _, grown = flow_projection.agent_flow(db, SID, now=T + 10_000)
    assert len(made) == 2 and grown["turns"][-1]["ts"] > T + 5000


def test_a_failed_count_leaves_the_flow_readable_without_turn_numbers(monkeypatch, caplog):
    # The count of what lies before the loaded events ran beside the page read and re-raised its failure:
    # a timed-out count made the whole flow fail to open. The flow opens; its turns carry no number.
    session = Session(turns=20)
    db = session.store()

    def failing(params):
        session.reads.append(("sequence.flow_counts", dict(params)))
        raise TimeoutError("count timed out")

    monkeypatch.setattr(session, "counts", failing)
    db = session.store()
    status, newest = flow_projection.agent_flow(db, SID, now=T + 10_000, limit=7)
    assert status == 200 and newest["turns"]
    assert all("turn_index" not in e for e in newest["turns"])
    assert newest["summary"]["session_turns"] is None
    assert "Flow counts of a session failed" in caplog.text
    # Load all still reads the whole session, in one part, and numbers it from its start.
    status, whole = flow_projection.agent_flow(db, SID, now=T + 10_000, offset=-10_000, limit=5000, load_all=True)
    assert status == 200 and whole["summary"]["complete"]
    assert [e["turn_index"] for e in whole["turns"] if e["type"] == "user_message"] == list(range(1, 21))


def test_the_shapes_of_a_flow_are_kept_under_its_lock():
    # Requests of one flow (the live stream, polls, older windows) share its shapes: a dict changed by one
    # thread while another evicted from it raised "dictionary changed size during iteration".
    import threading

    class Watched:
        def __init__(self):
            self.inner, self.held = threading.Lock(), 0

        def __enter__(self):
            self.inner.acquire()
            self.held += 1

        def __exit__(self, *exc):
            self.inner.release()

    lock, shaped = Watched(), {}
    meta = {"shaped": shaped, "version": 1, "shaped_lock": lock, "epoch": "e", "prior": None, "older": False, "anchor": 0.0}
    for index in range(flow_projection._SHAPED_ENTRIES + 2):
        assert flow_projection._shaped(meta, ("k", index), lambda index=index: (index,)) == (index,)
    assert len(shaped) == flow_projection._SHAPED_ENTRIES
    assert lock.held == 2 * (flow_projection._SHAPED_ENTRIES + 2)  # every look-up and every insert under the lock
    assert flow_projection._shaped(meta, ("k", 7), lambda: ("again",)) == (7,)  # a kept shape is not made again

