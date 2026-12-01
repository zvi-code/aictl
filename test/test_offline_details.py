"""The whole-session reads of an offline copy (/api/board/agent/offline): every model call's thinking and every step's
source evidence in a few large reads, in the shape the per-step routes give, so the copy answers each step from them.

Every text here is invented for the test.
"""

from __future__ import annotations

import json

from kusto_replay import NOW
from test_thinking import SID, history, seed_calls

from aictl.dashboard import session_evidence as evidence_module
from aictl.dashboard.offline_details import offline_details
from aictl.dashboard.session_evidence import session_evidence
from aictl.dashboard.thinking import call_thinking


def test_the_thinking_part_holds_each_calls_blocks_as_the_call_reads_them(kusto_store):
    seed_calls(kusto_store)
    status, body = offline_details(kusto_store, SID, "thinking", now=NOW)
    assert status == 200
    calls: dict[tuple[float, str], list[dict]] = {}
    for block in body["blocks"]:
        calls.setdefault((block.pop("call_ts"), block.pop("call_agent")), []).append(block)
    # Every call with thinking, each with exactly the blocks /api/board/thinking gives for it, in its order; a block
    # linked to no call (t-free) and another session's block are not in it.
    assert sorted(calls) == [(NOW - 100, ""), (NOW - 60, ""), (NOW - 60, "sub-1")]
    for (ts, agent), blocks in calls.items():
        args = (ts, agent) if agent else (ts,)
        one = call_thinking(history(kusto_store), SID, *args, keep=True, floor=0.0)["blocks"]
        assert blocks == one


def test_the_evidence_part_holds_every_step_with_its_text_across_pages(kusto_store, monkeypatch):
    for key, ts in (("a", 100), ("b", 101), ("c", 102), ("d", 103), ("e", 104)):
        kusto_store.insert("session_steps", step_key=key, ts=ts, session_id=SID, kind="message",
                           text_status="captured", text=f"step {key} text")
    kusto_store.insert("session_steps", step_key="z", ts=100, session_id="other", kind="message",
                       text_status="captured", text="not this session")
    # Pages of two rows: the counts give the pages read side by side, and the last page ends the list.
    monkeypatch.setattr(evidence_module, "BULK_ROWS", 2)
    status, body = offline_details(kusto_store, SID, "evidence", now=NOW)
    assert status == 200
    assert [(row["step_key"], row["text"]) for row in body["rows"]] == [
        (key, f"step {key} text") for key in "abcde"]
    # Each row as the step's own read gives it.
    for row in body["rows"]:
        assert session_evidence(kusto_store, {"session_id": [SID], "step_key": [row["step_key"]]})["rows"][0] == row


def test_a_bad_part_or_a_missing_id_is_refused_and_the_route_answers(kusto_store):
    from aictl.dashboard.board_routes import handle_get

    assert offline_details(kusto_store, SID, "flow")[0] == 400
    assert offline_details(kusto_store, "", "thinking")[0] == 400
    seed_calls(kusto_store)
    status, body = handle_get("/api/board/agent/offline", f"id={SID}&part=thinking", kusto_store, kusto_store, now=NOW)
    assert status == 200 and len(json.loads(body)["blocks"]) == 4
