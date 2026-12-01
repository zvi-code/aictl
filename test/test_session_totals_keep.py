"""``totals.keep`` gives each changed session hour the totals of its current rows, and the node's watermark.

The totals replace a reduction of every row in the views that read them, so each must equal what that reduction
gives: the newest version of a key counts once, in the hour of its newest time, a deleted row not at all, and a
call without a stored cost apart from the calls with one. Every seeded row is read as ingested at INGESTED_AT
(kusto_replay), so a watermark before it recomputes every seeded hour and one after it recomputes none.
"""

from __future__ import annotations

from datetime import datetime, timezone

from kusto_replay import INGESTED_AT, LOCAL_NODE

from aictl.stores.kusto.session_totals import VIEW

H = 3600.0
NEWER = "2026-02-01"
INGESTED = datetime.strptime(INGESTED_AT, "datetime(%Y-%m-%d %H:%M:%S)").replace(tzinfo=timezone.utc).timestamp()


def _seed(s):
    # Hour 10: one call in two versions, the newest with more tokens; one that moved to hour 11 in its newest version;
    # one deleted; one with no stored cost, of a subagent and another model.
    s.insert("requests", dedup_key="r1", ts=10 * H + 100, session_id="s1", agent_id="", model="m1",
             input_tokens=10, output_tokens=1, cost_usd=0.5, project="p")
    s.insert("requests", dedup_key="r1", ts=10 * H + 101, session_id="s1", agent_id="", model="m1",
             input_tokens=20, output_tokens=2, cost_usd=1.0, project="p", _v=NEWER)
    s.insert("requests", dedup_key="r2", ts=10 * H + 3599, session_id="s1", agent_id="", model="m1",
             input_tokens=5, cost_usd=0.25, project="p")
    s.insert("requests", dedup_key="r2", ts=11 * H + 2, session_id="s1", agent_id="", model="m1",
             input_tokens=7, cost_usd=0.25, is_error=True, project="p", _v=NEWER)
    s.insert("requests", dedup_key="r3", ts=10 * H + 200, session_id="s1", agent_id="", model="m1",
             input_tokens=1000, cost_usd=9.0, project="p")
    s.insert("requests", dedup_key="r3", ts=10 * H + 200, session_id="s1", agent_id="", model="m1",
             tool="", source="", project="p", _deleted=True, _v=NEWER)
    s.insert("requests", dedup_key="r4", ts=10 * H + 300, session_id="s1", agent_id="a1", model="m2",
             input_tokens=3, cache_read_tokens=4, cost_usd=None, project="p")
    s.insert("tool_invocations", dedup_key="t1", ts=10 * H + 110, session_id="s1", agent_id="", tool_name="Bash",
             is_error=True, project="p")
    s.insert("tool_invocations", dedup_key="t2", ts=10 * H + 120, session_id="s1", agent_id="a1", tool_name="Read",
             project="p")
    s.insert("session_prompts", dedup_key="p1", ts=10 * H + 50, session_id="s1", agent_id="", project="p")
    s.insert("session_prompts", dedup_key="p2", ts=10 * H + 60, session_id="s1", agent_id="a1", project="p")


def _keep(kusto_store):
    rows = kusto_store.history_store.reader.read(VIEW, {"requested_node": LOCAL_NODE, "limit": 1000}).rows
    return {(r["session_id"], r["ts"], r["fact"], r["agent_id"], r["model"], r["cost_known"]): r for r in rows}


def test_each_changed_hour_holds_the_totals_of_its_current_rows(kusto_store):
    _seed(kusto_store)
    rows = _keep(kusto_store)
    request = rows[("s1", 10 * H, "requests", "", "m1", True)]
    assert (request["calls"], request["input_tokens"], request["output_tokens"], request["cost_usd"]) == (1, 20, 2, 1.0)
    assert (request["first_ts"], request["last_ts"], request["errors"]) == (10 * H + 101, 10 * H + 101, 0)
    moved = rows[("s1", 11 * H, "requests", "", "m1", True)]
    assert (moved["calls"], moved["input_tokens"], moved["errors"]) == (1, 7, 1)
    unknown = rows[("s1", 10 * H, "requests", "a1", "m2", False)]
    assert (unknown["calls"], unknown["input_tokens"], unknown["cache_read_tokens"], unknown["cost_usd"]) == (1, 3, 4, None)
    tools = {key[3]: (row["calls"], row["errors"]) for key, row in rows.items() if key[2] == "tools"}
    assert tools == {"": (1, 1), "a1": (1, 0)}
    prompts = {key[3]: row["calls"] for key, row in rows.items() if key[2] == "prompts"}
    assert prompts == {"": 1, "a1": 1}
    # Every hour the rows sit in, and the hour either side, is marked as recomputed.
    assert sorted(key[1] for key in rows if key[2] == "hour") == [9 * H, 10 * H, 11 * H, 12 * H]
    (mark,) = [row for key, row in rows.items() if key[2] == "watermark"]
    assert mark["dedup_key"] == "watermark 3" and mark["computed_at"] == INGESTED
    assert {row["computed_at"] for row in rows.values()} == {INGESTED}
    assert len({row["dedup_key"] for row in rows.values()}) == len(rows)


def test_a_watermark_after_every_row_recomputes_nothing(kusto_store):
    _seed(kusto_store)
    kusto_store.insert("session_totals", dedup_key="watermark 3", ts=INGESTED, fact="watermark",
                       computed_at=INGESTED + 600, project="")
    assert _keep(kusto_store) == {}


def test_a_watermark_within_the_margin_recomputes_the_rows_again(kusto_store):
    _seed(kusto_store)
    kusto_store.insert("session_totals", dedup_key="watermark 3", ts=INGESTED, fact="watermark",
                       computed_at=INGESTED + 60, project="")
    assert ("s1", 10 * H, "requests", "", "m1", True) in _keep(kusto_store)


def test_the_hours_of_a_changed_keys_earlier_versions_are_recomputed():
    """A prompt whose time moved further than an hour between versions was counted in its old hour too: the old hour
    was not among the changed hours (the new row's hour and the hour either side), so its totals kept the old version.
    974 prompts of fcfdd9b0 against the 972 its current rows hold. Every seeded row of the replay is ingested at one
    time, so the rule is guarded on the view's text: the changed keys' hours are found in the current views."""
    import re

    from aictl.stores.kusto import reader as R

    text = re.sub(r"//[^\n]*", "", R._view_text(VIEW))
    keys = text[text.index("let changed_keys"):]
    keys = keys[: keys.index(";")]
    assert "ingestion_time() > since" in keys and "distinct session_id, dedup_key" in keys
    moved = text[text.index("let moved"):]
    moved = moved[: moved.index(";")]
    for view in ("requests_current", "tool_invocations_current", "session_prompts_current"):
        assert view in moved, view
    assert "dedup_key in (changed_keys" in moved and "event_hour" in moved
    hours = text[text.index("let hours"):]
    assert "moved" in hours[: hours.index(";")]


def test_a_watermark_of_an_older_version_recomputes_everything(kusto_store):
    # Version 1's first runs lost rows in the writer's queue: its watermark must not stop a recompute.
    _seed(kusto_store)
    kusto_store.insert("session_totals", dedup_key="watermark", ts=INGESTED, fact="watermark",
                       computed_at=INGESTED + 600, project="")
    assert ("s1", 10 * H, "requests", "", "m1", True) in _keep(kusto_store)
