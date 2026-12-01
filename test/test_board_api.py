"""The panel dashboard API: exact values on a seeded store, filters, nulls and budgets."""

from __future__ import annotations

import gzip
import json
import random
import threading
import time
import urllib.error
import urllib.request
from collections import Counter
from pathlib import Path
from types import SimpleNamespace

import pytest
from kusto_replay import NOW, SeededStore

import aictl.data.model_pricing as model_pricing
import aictl.ingesters._common as _common
from aictl.dashboard import (
    artifact_details,
    board_actions,
    board_filters,
    board_projection,
    board_routes,
    context_projection,
    flow_projection,
    projection_utils,
    runtime_health,
    session_bundle,
    session_details,
    skill_inventory,
)
from aictl.dashboard.artifact_details import error_detail, file_detail, prompt_detail, tool_detail
from aictl.dashboard.board_actions import run_action
from aictl.dashboard.board_filters import Filters, parse_filters
from aictl.dashboard.board_projection import compute_board, coverage_rows, find_loops, is_test_command
from aictl.dashboard.projection_utils import mask_secrets
from aictl.dashboard.projections.history import HistoryScope
from aictl.dashboard.session_bundle import sessions_of
from aictl.dashboard.session_details import agent_detail
from aictl.data.model_pricing import cost_usd, request_cost_usd
from aictl.stores.kusto.tables import TABLES

DAY = 86400.0
SONNET = "claude-sonnet-4-5"
HAIKU = "claude-haiku-4-5"
GPT = "gpt-5"


def _insert(conn, table: str, **values) -> None:
    text_fields = {
        "agents": ("task",), "tool_invocations": ("input", "result_summary", "target"),
    }.get(table, ())
    text = {key: values.pop(key) for key in text_fields if key in values}
    if table == "files":
        values.pop("content", None)  # no table holds a file's current content
    if table == "file_history" and "content" in values:
        # A revision's content is a blob (file_blobs) that the revision names by hash.
        content = values.pop("content")
        values["blob_hash"] = digest = f"blob:{values.get('path')}:{values.get('ts')}"
        conn.facts.insert("file_blobs", hash=digest, content=content, created_at=values.get("ts", 0))
    # The writer files a row under its project_path, or its session's (session_facts.py); the project
    # filter reads that key.
    if "project" not in values and "project" in dict(TABLES[table].columns):
        if values.get("project_path"):
            values["project"] = values["project_path"]
        elif table not in ("files", "file_history") and values.get("session_id"):
            values["project"] = next((r.get("project_path", "") for r in conn.facts.rows.get("sessions", ())
                                      if r.get("session_id") == values["session_id"]), "")
    row = conn.facts.insert(table, **values)
    if text:
        # agents_text is keyed by (session, agent), as session_facts writes it: an agent id is unique
        # only within its session.
        fields = ("session_id", "agent_id") if table == "agents" else ("dedup_key",)
        retained = {k: row[k] for k in fields}
        if table == "agents":
            retained["ts"] = row.get("started_at", 0)
        if table in ("agents", "tool_invocations") and row.get("project"):
            retained["project"] = row["project"]
        conn.facts.insert(table + "_text", **retained, **text)



def _request(conn, ts, sid, tool, project, model, i=0, o=0, cr=0, cw=0, duration=0.0, aid="", **extra):
    _insert(
        conn,
        "requests",
        ts=ts,
        session_id=sid,
        agent_id=aid,
        tool=tool,
        project_path=project,
        model=model,
        input_tokens=i,
        output_tokens=o,
        cache_read_tokens=cr,
        cache_creation_tokens=cw,
        duration_ms=duration,
        source=extra.pop("source", "test"),
        **extra,
    )


def _call(conn, ts, sid, tool, project, name, target="", is_error=0, duration=0.0, aid="", **extra):
    _insert(
        conn,
        "tool_invocations",
        ts=ts,
        session_id=sid,
        agent_id=aid,
        tool=tool,
        project_path=project,
        tool_name=name,
        target=target,
        is_error=is_error,
        duration_ms=duration,
        **extra,
    )


def _prompt(conn, ts, sid, tool, project, text="", prompt_file="", aid=""):
    _insert(
        conn,
        "session_prompts",
        ts=ts,
        session_id=sid,
        agent_id=aid,
        tool=tool,
        project_path=project,
        text=text,
        prompt_file=prompt_file,
    )


def _session(conn, sid, tool, project, started, ended=None):
    _insert(conn, "sessions", session_id=sid, tool=tool, project_path=project, started_at=started, ended_at=ended)


def _insert_many(db, table, columns, rows):
    for row in rows:
        _insert(db, table, **dict(zip(columns.split(), row, strict=True)))


def seed(db: SeededStore, now: float) -> None:
    """Five sessions, with hand-countable numbers.

    done:     claude-code in /p/alpha, ended, a subagent, 3 + 1 model calls.
    vsc:      copilot-vscode in /p/beta, ended, 2 model calls, no tool or prompt rows.
    usage:    codex-cli in /p/gamma, only a session_usage row.
    looper:   claude-code in /p/alpha, active, its last 3 calls are the same failure.
    waiter:   claude-code in /p/beta, active, one pending confirmation.
    """
    conn = db
    t = now - 2 * DAY
    _session(conn, "done", "claude-code", "/p/alpha", t, t + 300)
    _request(conn, t + 10, "done", "claude-code", "/p/alpha", SONNET, i=100, o=50, cr=800, cw=50, duration=1000)
    _request(conn, t + 20, "done", "claude-code", "/p/alpha", SONNET, i=100, o=50, cr=800, cw=50, duration=2000)
    _request(conn, t + 30, "done", "claude-code", "/p/alpha", SONNET, i=100, o=50, cr=800, cw=50, duration=3000, ttft_ms=250)
    _request(conn, t + 40, "done", "claude-code", "/p/alpha", HAIKU, i=10, o=5, duration=500, aid="sub-1")
    _insert(
        conn,
        "agents",
        agent_id="sub-1",
        session_id="done",
        tool="claude-code",
        task="Explore",
        model=HAIKU,
        is_sidechain=1,
        started_at=t + 35,
        ended_at=t + 45,
        completed=1,
    )
    _prompt(conn, t + 5, "done", "claude-code", "/p/alpha", text="Fix the parser token=abcd1234secret", prompt_file="fix.prompt.md")
    _prompt(conn, t + 25, "done", "claude-code", "/p/alpha", text="Now add a test")
    _call(conn, t + 12, "done", "claude-code", "/p/alpha", "Bash", "pytest test/", duration=4000, confirm="approved", confirm_wait_ms=2000, exit_code=0,
          is_test_run=True, failed=False)
    _call(conn, t + 22, "done", "claude-code", "/p/alpha", "Edit", "src/a.py", duration=100, confirm="auto",
          source_event_id="edit-1",
          input=json.dumps({"old_string": "api_key=oldsecretvalue\nb", "new_string": "api_key=newsecretvalue\nb2\nc"}))
    _call(conn, t + 32, "done", "claude-code", "/p/alpha", "Bash", "pytest test/", is_error=1, duration=6000, confirm="denied", exit_code=1,
          is_test_run=True, failed=True)
    _call(conn, t + 42, "done", "claude-code", "/p/alpha", "Read", "src/a.py", duration=10, aid="sub-1")
    _call(conn, t + 43, "done", "claude-code", "/p/alpha", "mcp__db__query", "select", is_error=1, duration=20, aid="sub-1", result_summary="Timeout after 30s")
    _insert(conn, "skill_uses", ts=t + 7, session_id="done", tool="claude-code", project_path="/p/alpha", name="review")
    _insert(
        conn,
        "file_write_events",
        ts=t + 23,
        session_id="done",
        tool="claude-code",
        tool_name="Edit",
        operation="edit",
        path="/p/alpha/src/a.py",
        project_path="/p/alpha",
        source_event_id="edit-1",
        detail=json.dumps({"lines_added": 2, "lines_removed": 1}),
    )

    t2 = now - 1 * DAY
    _session(conn, "vsc", "copilot-vscode", "/p/beta", t2, t2 + 100)
    _request(conn, t2 + 1, "vsc", "copilot-vscode", "/p/beta", GPT, i=1000, o=100, duration=800)
    _request(conn, t2 + 2, "vsc", "copilot-vscode", "/p/beta", GPT, i=1000, o=100, is_error=1, error_type="rate_limit", http_status=429)

    _insert(
        conn,
        "session_usage",
        session_id="usage",
        tool="codex-cli",
        model=GPT,
        models_json=json.dumps(
            {GPT: {"requests": 4, "input_tokens": 300, "output_tokens": 30, "cache_read_tokens": 60, "cache_creation_tokens": 0}}
        ),
        input_tokens=300,
        output_tokens=30,
        cache_read_tokens=60,
        cache_creation_tokens=0,
        request_count=4,
        tool_call_count=6,
        turn_count=2,
        started_at=t2 + 50,
        last_activity_at=t2 + 500,
        project_path="/p/gamma",
    )

    t3 = now - 120
    _session(conn, "looper", "claude-code", "/p/alpha", t3)
    _request(conn, t3 + 1, "looper", "claude-code", "/p/alpha", SONNET, i=200, o=20, duration=1500)
    _prompt(conn, t3, "looper", "claude-code", "/p/alpha", text="Make it pass")
    for k in range(3):
        _call(conn, t3 + 10 + k, "looper", "claude-code", "/p/alpha", "Bash", "ls /missing", is_error=1, duration=5, result_summary="No such file 12")
    t4 = now - 60
    _session(conn, "waiter", "claude-code", "/p/beta", t4)
    _request(conn, t4 + 1, "waiter", "claude-code", "/p/beta", SONNET, i=10, o=10, duration=700)
    _call(conn, t4 + 2, "waiter", "claude-code", "/p/beta", "Write", "/etc/hosts", confirm="pending")
    _insert(conn, "process_snapshots", ts=now - 100, pid=11, tool="claude-code", cpu_percent=10.0, memory_rss_mb=100.0)
    _insert(conn, "process_snapshots", ts=now - 100, pid=12, tool="claude-code", cpu_percent=5.0, memory_rss_mb=50.0)
    _insert(conn, "process_snapshots", ts=now - 100, pid=21, tool="copilot-vscode", cpu_percent=1.0, memory_rss_mb=9.0)


@pytest.fixture(autouse=True)
def _no_state_from_other_tests():
    """The module keeps short-lived answers. No test may see one from another test."""
    for memo in (
        board_projection._facts_memo,
        board_projection._sources_memo,
        board_projection._disk_prompts_memo,
    ):
        memo.clear()
    runtime_health._self_memo[:] = [0.0, None]


@pytest.fixture(autouse=True)
def _no_real_process_times(monkeypatch):
    """The process ids in these tests may be real processes of this machine."""
    monkeypatch.setattr(board_projection, "_process_start", lambda pid: 0.0)


@pytest.fixture(autouse=True)
def board_clock(monkeypatch):
    from aictl.dashboard import history_board

    frozen = SimpleNamespace(**(vars(time) | {"time": lambda: NOW}))
    for module in (artifact_details, board_projection, board_routes, context_projection,
                   flow_projection, history_board, runtime_health, session_details):
        monkeypatch.setattr(module, "time", frozen)
    monkeypatch.setitem(globals(), "time", frozen)
    return frozen


@pytest.fixture()
def db(kusto_store):
    seed(kusto_store, NOW)
    return kusto_store




def _filters(**kw) -> Filters:
    if "project" in kw:
        kw["projects"] = (kw.pop("project"),)
    return Filters(**{"since": NOW - 7 * DAY, "until": NOW, **kw})


def _board(db, snapshot=None, **kw) -> dict:
    return compute_board(db, _filters(**kw), snapshot, NOW)


def _agent(payload, agent_id):
    return next(a for a in payload["agents"] if a["id"] == agent_id)


# ─── Exact values ─────────────────────────────────────────────────


class TestTotals:
    def test_kpis(self, db):
        k = _board(db)["kpis"]
        # 3*1000 + 15 + 2*1100 + 390 + 220 + 20 tokens.
        assert k["tokens"] == 3000 + 15 + 2200 + 390 + 220 + 20
        # Calls: 5 done + 3 looper + 1 waiter + 6 fallback.
        assert k["tool_calls"] == 15
        assert k["failures"] == 2 + 3
        # Model calls 4 + 2 + 4 + 1 + 1, prompts 3, fallback turns 2, tool calls 15.
        assert k["messages"] == 12 + 3 + 2 + 15
        assert k["running"] == 2
        assert k["subagents_running"] == 0
        assert k["loops"] == 1
        assert k["p50_ms"] == 1000
        assert k["p95_ms"] == 3000
        # Cache read 2400 + 60, of input 310 + 2000 + 300 + 200 + 10, cache read, and cache write 150.
        assert k["cached_share"] == round(2460 / (2820 + 2460 + 150), 4)

    def test_cost_is_list_price(self, db):
        k = _board(db)["kpis"]
        expected = (
            cost_usd(SONNET, 300 + 200 + 10, 150 + 20 + 10, 2400, 150)
            + cost_usd(HAIKU, 10, 5)
            + cost_usd(GPT, 2000 + 300, 200 + 30, 60, 0)
        )
        assert k["cost_usd"] == pytest.approx(expected, abs=1e-5)

    def test_saved_usd(self, db):
        payload = _board(db)
        sonnet = 2400 * (3.0 - 0.3) / 1e6
        gpt_rate = model_pricing.resolve_pricing(GPT)[1]
        gpt_saved = 60 * (gpt_rate.input_per_m - gpt_rate.cache_read_per_m) / 1e6
        assert payload["saved_usd"] == pytest.approx(sonnet + gpt_saved, abs=1e-5)

    def test_numbers_agree(self, db):
        payload = _board(db)
        k = payload["kpis"]
        roots = [a for a in payload["agents"] if a["parent_id"] is None]

        def row_tokens(a):
            return sum(a[f] or 0 for f in ("input", "output", "cache_read", "cache_write"))

        assert sum(m["tokens"] for m in payload["by_model"]) == k["tokens"]
        assert sum(p["tokens"] for p in payload["projects"]) == k["tokens"]
        assert sum(row_tokens(a) for a in roots) == k["tokens"]
        assert sum(m["cost_usd"] or 0 for m in payload["by_model"]) == pytest.approx(k["cost_usd"], abs=1e-4)
        assert sum(p["cost_usd"] or 0 for p in payload["projects"]) == pytest.approx(k["cost_usd"], abs=1e-4)
        assert sum(a["cost_usd"] or 0 for a in roots) == pytest.approx(k["cost_usd"], abs=1e-4)
        series = payload["series"]["tokens"]
        assert sum(sum(series[f]) for f in series) == k["tokens"]
        assert sum(k["spark"]["tokens"]) == k["tokens"]
        assert sum(sum(v) for v in payload["series"]["messages"].values()) == k["messages"]
        assert sum(k["spark"]["messages"]) == k["messages"]

    def test_numbers_agree_under_each_filter(self, db):
        for kw in ({"tools": ("claude-code",)}, {"project": "/p/beta"}, {"model": SONNET}, {"status": "ended"}, {"q": "parser"}):
            payload = _board(db, **kw)
            roots = [a for a in payload["agents"] if a["parent_id"] is None]
            tokens = sum(sum(a[f] or 0 for f in ("input", "output", "cache_read", "cache_write")) for a in roots)
            assert tokens == payload["kpis"]["tokens"], kw
            assert sum(m["tokens"] for m in payload["by_model"]) == payload["kpis"]["tokens"], kw
            assert sum(p["tokens"] for p in payload["projects"]) == payload["kpis"]["tokens"], kw

    def test_the_kpis_carry_no_comparison_with_a_period_before(self, db):
        """The tiles once said "-71% vs before"; the owner removed it, and no read of the window before remains."""
        k = compute_board(db, _filters(since=NOW - 1.5 * DAY), None, NOW)["kpis"]
        assert "prev" not in k
        assert not any(field.startswith("kpis") for field in board_projection.LATE_FIELDS)

    def test_range(self, db):
        rng = compute_board(db, _filters(buckets=7), None, NOW)["range"]
        assert rng["bucket_s"] == pytest.approx(DAY)
        assert rng["bucket_starts"][1] == pytest.approx(NOW - 6 * DAY)
        assert len(rng["bucket_starts"]) == 7


class TestAgents:
    def test_root_includes_subagent(self, db):
        payload = _board(db)
        done = _agent(payload, "done")
        assert (done["input"], done["output"], done["cache_read"], done["cache_write"]) == (310, 155, 2400, 150)
        assert done["msgs"] == {"user": 2, "assistant": 4, "tool": 5}
        assert done["tool_calls"] == 5
        assert done["failures"] == 2
        assert done["models"] == [HAIKU, SONNET]
        assert done["cached_share"] == round(2400 / (310 + 2400 + 150), 4)
        assert done["confirms_asked"] == 2
        assert done["confirms_denied"] == 1
        assert done["parent_id"] is None

    def test_subagent_row(self, db):
        # The Agent call that started sub-1, linked as Claude Code links it: meta.json toolUseId.
        _call(db, NOW - 2 * DAY + 34, "done", "claude-code", "/p/alpha", "Agent", source_event_id="toolu_sub1",
              input=json.dumps({"description": "Map the parser", "subagent_type": "Explore", "prompt": "Look around"}))
        db.replace("agents", where={"agent_id": "sub-1"}, parent_tool_use_id="toolu_sub1")

        sub = _agent(_board(db), "done/sub-1")
        assert sub["parent_id"] == "done"
        assert sub["role"] == "Explore"
        assert sub["title"] == "Map the parser"
        assert (sub["input"], sub["output"]) == (10, 5)
        assert sub["tool_calls"] == 2
        assert sub["failures"] == 1
        assert sub["cpu_percent"] is None and sub["mem_mb"] is None
        # Its newest line is its final reply (completed): its own end, even though a call of it failed.
        assert sub["status"] == "ended"

    def test_title_from_first_prompt_with_secret_masked(self, db):
        title = _agent(_board(db), "done")["title"]
        assert title.startswith("Fix the parser")
        assert "abcd1234secret" not in title

    def test_title_falls_back_to_tool_and_project(self, db):
        assert _agent(_board(db), "vsc")["title"] == "Copilot VS Code · beta"

    def test_active_first(self, db):
        # Active sessions come first, by status group: running and looping, then waiting and idle.
        ids = [a["id"] for a in _board(db)["agents"]]
        assert ids[:2] == ["looper", "waiter"]

    def test_row_cap_keeps_every_root_first(self, db):
        conn = db
        for k in range(250):
            _request(conn, NOW - 3 * DAY + k, f"many-{k}", "claude-code", "/p/many", SONNET, i=1)

        payload = _board(db)
        assert len(payload["agents"]) == 200
        assert payload["scope"]["shown_agents"] == 255 + 1
        assert all(a["parent_id"] is None for a in payload["agents"])

    def test_by_role(self, db):
        roles = {r["kind"]: r for r in _board(db)["by_role"]}
        assert roles["Explore"]["runs"] == 1
        assert roles["Explore"]["tokens"] == 15
        assert roles["Explore"]["fail_rate"] == 0.5
        assert roles["Main agents"]["runs"] == 5

    def test_by_model(self, db):
        rows = {m["model"]: m for m in _board(db)["by_model"]}
        assert rows[SONNET]["msgs"] == 5
        assert rows[SONNET]["tokens"] == 3000 + 220 + 20
        assert rows[SONNET]["agents"] == 3
        assert rows[SONNET]["p95_ms"] == 3000
        assert rows[HAIKU]["agent_ids"] == ["done/sub-1"]

    def test_tool_menu_follows_the_owners_order_then_activity(self, db):
        payload = _board(db)
        # The owner's order (Copilot CLI, Copilot desktop, VS Code, Claude Code), then others by tokens.
        assert [t["id"] for t in payload["options"]["tools"]] == ["copilot-vscode", "claude-code", "codex-cli"]
        # The cost series keeps the order of activity.
        assert list(payload["series"]["cost"]["by_tool"]) == ["claude-code", "copilot-vscode", "codex-cli"]
        conn = db
        _request(conn, NOW - 3600, "codex-big", "codex-cli", "/p/gamma", GPT, i=999999)

        assert [t["id"] for t in _board(db)["options"]["tools"]] == ["copilot-vscode", "claude-code", "codex-cli"]

    def test_the_tool_menu_lists_tools_with_stored_sessions_outside_the_range(self, db):
        """Found on real data: the menu listed 2 tools while Copilot desktop sessions were stored."""
        conn = db
        _request(conn, NOW - 40 * DAY, "old-desktop", "copilot-desktop", "/p/delta", GPT, i=10)
        tools = {t["id"]: t for t in _board(db)["options"]["tools"]}
        assert tools["copilot-desktop"]["agents"] == 0
        assert list(tools)[:2] == ["copilot-desktop", "copilot-vscode"]


class TestFallback:
    def test_session_with_usage_only_enters_totals_as_estimated(self, db):
        payload = _board(db)
        row = _agent(payload, "usage")
        assert row["estimated"] is True
        assert (row["input"], row["output"], row["cache_read"]) == (300, 30, 60)
        assert row["msgs"] == {"user": 2, "assistant": 4, "tool": 6}
        assert row["tool_calls"] == 6
        assert row["failures"] is None
        assert row["cost_usd"] == pytest.approx(cost_usd(GPT, 300, 30, 60, 0), abs=1e-6)

    def test_fallback_lands_in_the_bucket_of_last_activity(self, db):
        since = NOW - 7 * DAY
        payload = compute_board(db, _filters(since=since, buckets=7), None, NOW)
        index = int((NOW - DAY + 50 + 450 - since) / DAY)
        # The fallback row, the session on that day, and the two sessions of the last minutes.
        assert payload["series"]["tokens"]["input"][index] == 300 + 2000 + 200 + 10

    def test_session_with_requests_uses_no_fallback(self, db):
        conn = db
        _insert(conn, "session_usage", session_id="vsc", tool="copilot-vscode", input_tokens=5_000_000, last_activity_at=NOW - 1000)

        assert _agent(_board(db), "vsc")["input"] == 2000

    def test_fallback_outside_window_absent(self, db):
        payload = compute_board(db, _filters(since=NOW - 3600), None, NOW)
        assert all(a["id"] != "usage" for a in payload["agents"])

    def test_bad_models_json_uses_the_total(self, db):
        conn = db
        db.replace("session_usage", where={"session_id": "usage"}, models_json="not json")

        models = {m["model"] for m in _board(db)["by_model"]}
        assert GPT in models


class TestPricing:
    def test_request_over_a_length_tier_is_priced_per_request(self, db):
        conn = db
        model = "claude-haiku-5-5"
        ts = NOW - 3 * DAY
        _request(conn, ts, "tier", "claude-code", "/p/alpha", model, i=150_000, o=10)
        _request(conn, ts + 1, "tier", "claude-code", "/p/alpha", model, i=10, o=10)

        expected = request_cost_usd(model, 150_000, 10, ts=ts) + request_cost_usd(model, 10, 10, ts=ts + 1)
        assert _agent(_board(db), "tier")["cost_usd"] == pytest.approx(expected, abs=1e-6)

    def test_a_call_stored_with_no_cost_is_not_priced_on_read(self, db):
        # VS Code calls that do not report the cached part of the prompt are stored with cost_usd null.
        # The board priced them at list price as all uncached input: $4,036.73 for 3.27 billion tokens
        # on a real Mac, several times the real cost. A stored zero is still priced at list price.
        conn = db
        ts = NOW - 3 * DAY
        for sid in ("vs-known", "vs-zero", "vs-none"):
            _session(conn, sid, "copilot-vscode", "/p/alpha", ts - 10, ts + 10)
        _request(conn, ts, "vs-known", "copilot-vscode", "/p/alpha", HAIKU, i=100, o=10, cr=900, cost_usd=0.002)
        _request(conn, ts + 1, "vs-known", "copilot-vscode", "/p/alpha", HAIKU, i=5000, o=10, cost_usd=None)
        _request(conn, ts + 2, "vs-zero", "copilot-vscode", "/p/alpha", HAIKU, i=50, o=5, cost_usd=0.0)
        _request(conn, ts + 3, "vs-none", "copilot-vscode", "/p/alpha", HAIKU, i=7000, o=20, cost_usd=None)

        payload = _board(db, tools=("copilot-vscode",), project="/p/alpha")
        assert _agent(payload, "vs-known")["cost_usd"] == pytest.approx(0.002, abs=1e-6)
        assert _agent(payload, "vs-zero")["cost_usd"] == pytest.approx(cost_usd(HAIKU, 50, 5, 0, 0), abs=1e-6)
        why = "VS Code does not report how much of the prompt was cached"
        none = _agent(payload, "vs-none")
        assert none["input"] == 7000 and none["cost_usd"] is None and none["cost_reason"] == why
        assert _agent(payload, "vs-known")["cost_reason"] == why  # its cost leaves a call out
        assert _agent(payload, "vs-zero")["cost_reason"] is None
        assert payload["kpis"]["cost_usd"] == pytest.approx(0.002 + cost_usd(HAIKU, 50, 5, 0, 0), abs=1e-6)
        assert payload["unpriced"]["models"] == [{"model": HAIKU, "tokens": 12030, "reason": why}]
        assert payload["unpriced"]["tokens"] == 12030

        # The drawer's usage by model: the model's cost is not known when part of it cannot be.
        detail = agent_detail(db, "vs-known", None, NOW)[1]
        assert detail["by_model"] == [{"model": HAIKU, "msgs": 2, "tokens": 6020, "input": 5100, "output": 20,
                                       "cache_read": 900, "cache_write": 0, "cached_share": pytest.approx(900 / 6000),
                                       "cost_usd": None, "cost_reason": why}]
        assert agent_detail(db, "vs-zero", None, NOW)[1]["by_model"][0]["cost_usd"] == pytest.approx(
            cost_usd(HAIKU, 50, 5, 0, 0), abs=1e-6)

        # The session finder prices as the board does.
        from aictl.dashboard.session_record import SessionQuery, search_sessions

        found = search_sessions(db, query=SessionQuery(since=NOW - 7 * DAY, until=NOW, tools=["copilot-vscode"]), now=NOW)
        costs = {r["id"]: r["cost_usd"] for r in found["rows"]}
        assert costs["vs-known"] == pytest.approx(0.002, abs=1e-6)
        assert costs["vs-zero"] == pytest.approx(cost_usd(HAIKU, 50, 5, 0, 0), abs=1e-6)
        assert costs["vs-none"] is None

    def test_unknown_model_cost_is_null_and_tokens_stay(self, db):
        conn = db
        _request(conn, NOW - 3 * DAY, "mystery", "claude-code", "/p/alpha", "no-such-model", i=7)

        payload = _board(db)
        row = _agent(payload, "mystery")
        assert row["input"] == 7 and row["cost_usd"] is None
        assert next(m for m in payload["by_model"] if m["model"] == "no-such-model")["cost_usd"] is None


# ─── Filters ──────────────────────────────────────────────────────


class TestFilters:
    def _ids(self, payload):
        return {a["id"] for a in payload["agents"] if a["parent_id"] is None}

    def test_tool(self, db):
        payload = _board(db, tools=("copilot-vscode", "codex-cli"))
        assert self._ids(payload) == {"vsc", "usage"}
        assert payload["kpis"]["tokens"] == 2200 + 390
        assert payload["tools"] == []
        assert payload["kpis"]["tool_calls"] == 6

    def test_project(self, db):
        payload = _board(db, project="/p/beta")
        assert self._ids(payload) == {"vsc", "waiter"}
        assert payload["kpis"]["tokens"] == 2200 + 20
        assert [p["project"] for p in payload["projects"]] == ["/p/beta"]

    def test_windows_project_spellings_keep_sessions_and_their_facts(self, db):
        conn = db
        spellings = [r"C:\Review\Repo", r"c:\review\repo", "C:/Review/Repo"]
        for i, project in enumerate(spellings):
            sid = f"windows-{i}"
            _session(conn, sid, "copilot-cli", project, NOW - 100, NOW - 10)
            _request(conn, NOW - 90, sid, "copilot-cli", project, GPT, i=10)
            _prompt(conn, NOW - 95, sid, "copilot-cli", project, text="Windows prompt")
            _insert(
                conn, "skill_uses", ts=NOW - 85, session_id=sid, tool="copilot-cli", project_path=project, name="review"
            )
            _insert(
                conn,
                "file_write_events",
                ts=NOW - 80,
                session_id=sid,
                tool="copilot-cli",
                path=project + r"\a.py",
                project_path=project,
            )

        payload = _board(db, project=spellings[0])
        assert self._ids(payload) == {"windows-0", "windows-1", "windows-2"}
        assert payload["kpis"]["tokens"] == 30
        assert len(payload["prompts"]) == 3
        assert payload["skills"][0]["uses"] == 3
        assert payload["changes"]["totals"]["edits"] == 3
        options = [p for p in payload["options"]["projects"] if _common.project_key(p["id"]) == "c:/review/repo"]
        assert len(options) == 1 and options[0]["agents"] == 3

    def test_model_filters_rows_inside_a_session(self, db):
        payload = _board(db, model=HAIKU)
        assert self._ids(payload) == {"done"}
        assert payload["kpis"]["tokens"] == 15
        assert [m["model"] for m in payload["by_model"]] == [HAIKU]
        assert payload["kpis"]["p95_ms"] == 500

    @pytest.mark.parametrize(
        ("status", "ids"),
        [
            ("active", {"looper", "waiter"}),
            ("looping", {"looper"}),
            ("waiting", {"waiter"}),
            ("running", set()),
            ("ended", {"usage"}),
            ("failed", {"done", "vsc"}),
        ],
    )
    def test_status(self, db, status, ids):
        assert self._ids(_board(db, status=status)) == ids

    def test_q_searches_prompts_and_targets(self, db):
        assert self._ids(_board(db, q="parser")) == {"done"}
        assert self._ids(_board(db, q="/etc/hosts")) == {"waiter"}

    def test_q_treats_percent_as_text(self, db):
        assert self._ids(_board(db, q="100%")) == set()

    def test_time(self, db):
        payload = compute_board(db, _filters(since=NOW - 3600), None, NOW)
        assert self._ids(payload) == {"looper", "waiter"}

    def test_options_ignore_the_filters(self, db):
        payload = _board(db, tools=("codex-cli",), model=GPT)
        assert {t["id"] for t in payload["options"]["tools"]} == {"claude-code", "copilot-vscode", "codex-cli"}
        assert {p["id"] for p in payload["options"]["projects"]} == {"/p/alpha", "/p/beta", "/p/gamma"}
        assert payload["scope"]["all_agents"] == 6

    def test_the_project_filter_scopes_the_whole_board_options_included(self, db):
        # The project filter is the page's scope, like the node scope: the board, its menus and its
        # "of all" count hold only the chosen projects' rows (project_filter.py).
        payload = _board(db, tools=("codex-cli",), project="/p/gamma")
        assert {p["id"] for p in payload["options"]["projects"]} == {"/p/gamma"}
        assert {t["id"] for t in payload["options"]["tools"]} <= {"claude-code", "copilot-vscode", "codex-cli"}
        assert payload["scope"]["shown_agents"] == 1 and payload["scope"]["shown_sessions"] == 1
        assert payload["scope"]["all_agents"] == len(_board(db, project="/p/gamma")["agents"])

    def test_cpu_and_memory_follow_only_tool_and_time(self, db):
        unfiltered = _board(db)["series"]
        narrowed = _board(db, project="/p/gamma", model=GPT, status="ended", q="x")["series"]
        assert narrowed["cpu"] == unfiltered["cpu"]
        assert narrowed["mem"] == unfiltered["mem"]
        one_tool = _board(db, tools=("claude-code",))["series"]
        assert list(one_tool["cpu"]) == ["claude-code"]
        assert max(v for v in one_tool["cpu"]["claude-code"] if v is not None) == 15.0
        assert max(v for v in one_tool["mem"]["claude-code"] if v is not None) == 150.0

    def test_filter_reaches_every_section(self, db):
        payload = _board(db, project="/p/beta")
        assert payload["tools"][0]["name"] == "Write"
        assert payload["changes"]["files"] == []
        assert payload["skills"] == []
        assert payload["tests"] == []
        assert payload["loops"] == []
        assert payload["prompts"] == []
        assert all("rate_limit" in e["key"] for e in payload["errors"])

    def test_empty_tool_selection_shows_nothing(self, db):
        payload = _board(db, tools=())
        assert payload["agents"] == []
        assert payload["kpis"]["tokens"] == 0
        assert payload["kpis"]["cost_usd"] is None

    def test_parse(self):
        f = parse_filters("since=10&until=20&tool=a,b&project=x&model=m&status=active&q=hi&buckets=5", 100.0)
        assert (f.since, f.until, f.tools, f.projects, f.model, f.status, f.q, f.buckets) == (10.0, 20.0, ("a", "b"), ("x",), "m", "active", "hi", 5)
        assert parse_filters("project=/b&project=/a&project=/b", 100.0).projects == ("/a", "/b")
        assert parse_filters("", 100.0).until == 100.0
        assert parse_filters("buckets=9999", 100.0).buckets == board_filters.MAX_BUCKETS

    @pytest.mark.parametrize("query", ["since=abc", "status=nope", "since=20&until=10", "buckets=0", "since=nan"])
    def test_parse_rejects(self, query):
        with pytest.raises(board_filters.BoardRequestError):
            parse_filters(query, 100.0)


# ─── Staged board ─────────────────────────────────────────────────


def _late(field_path: str) -> str:
    return field_path.split(".")[0]


class TestStagedBoard:
    """A first load shows each field once its inputs are read; a failed optional section leaves only its fields out."""

    def _hold(self, monkeypatch, name, release):
        """Make the late section *name* wait until *release* is set, and record that it finished."""
        original = getattr(board_projection, name)
        finished = []

        def held(board):
            assert release.wait(30), "the early fields were not published while the section waited"
            result = original(board)
            finished.append(name)
            return result

        monkeypatch.setattr(board_projection, name, held)
        return finished

    def test_the_early_fields_come_before_the_late_sections_and_the_whole_board_is_unchanged(self, db, monkeypatch):
        whole = _board(db)
        release = threading.Event()
        finished = [self._hold(monkeypatch, name, release) for name in ("_loop_rows", "_changes_section")]
        partials = []

        def on_partial(fields, pending):
            partials.append((fields, pending, [list(done) for done in finished]))
            release.set()

        staged = compute_board(db, _filters(), None, NOW, on_partial=on_partial)
        assert staged == whole
        [(fields, pending, done)] = partials
        assert done == [[], []]
        assert pending == list(board_projection.LATE_FIELDS)
        late = {_late(path) for path in pending if "." not in path}
        # Every early field is final; a late one is absent, never an empty placeholder.
        assert set(fields) == set(whole) - late
        assert fields == {name: value for name, value in whole.items() if name in fields}

    @pytest.mark.parametrize(("section", "fields"), [
        ("_changes_section", {"changes", "projects"}),
        ("_loop_rows", {"loops", "attention"}),
        ("_skill_rows", {"skills", "prompts", "latency"}),
    ])
    def test_a_failed_optional_section_leaves_only_its_fields_out(self, db, monkeypatch, section, fields):
        from aictl.stores.base import StoreError

        whole = _board(db)

        def failing(*_args):
            raise StoreError("Kusto view board.section failed: timeout")

        monkeypatch.setattr(board_projection, section, failing)
        field_errors = {}
        payload = compute_board(db, _filters(), None, NOW, field_errors=field_errors)
        assert field_errors == dict.fromkeys(fields, "Kusto view board.section failed: timeout")
        assert set(payload) == set(whole) - fields
        assert payload == {k: v for k, v in whole.items() if k not in fields}
        # Without a place for the reasons, the failure fails the board as before.
        with pytest.raises(StoreError, match="timeout"):
            compute_board(db, _filters(), None, NOW)

    @pytest.mark.parametrize(("view", "kind", "fields"), [
        ("tools.activity_rows", "tests", {"tests", "tests_piped", "series.tests", "projects",
                                          "loops", "attention", "agents", "kpis"}),
        ("tools.activity_rows", "failures", {"errors", "loops", "attention", "agents", "kpis", "projects"}),
        ("tools.activity_rows", "pending", {"agents", "confirms", "attention"}),
        ("tools.confirm_counts", None, {"confirms"}),
    ])
    def test_a_failed_call_row_read_leaves_only_the_fields_that_need_it_out(self, db, monkeypatch, view, kind, fields):
        """One read of call rows that fails or times out costs its fields, not the board; never a 0 in their place."""
        from aictl.stores.base import StoreError

        whole = _board(db)
        reason = f"Kusto view {view} failed: timeout"
        real = board_projection._Board._history_window

        def window(self, name, **params):
            if name == view and params.get("kind_filter") == kind:
                raise StoreError(reason)
            return real(self, name, **params)

        monkeypatch.setattr(board_projection._Board, "_history_window", window)
        field_errors = {}
        payload = compute_board(db, _filters(), None, NOW, field_errors=field_errors)
        assert set(field_errors) == fields
        assert all(reason in text for text in field_errors.values())
        top = {f for f in fields if "." not in f}
        assert set(payload) == set(whole) - top
        assert payload == {
            k: ({s: v for s, v in value.items() if f"{k}.{s}" not in fields} if k == "series" else value)
            for k, value in whole.items() if k not in top}
        # Without a place for the reasons, the failed read fails the board as before.
        with pytest.raises(StoreError, match="timeout"):
            compute_board(db, _filters(), None, NOW)

    def test_a_failed_loop_search_leaves_the_status_fields_out(self, db, monkeypatch):
        from aictl.stores.base import StoreError

        whole = _board(db)

        def failing(self):
            raise StoreError("Kusto view tools.activity_rows failed: timeout")

        monkeypatch.setattr(board_projection._Board, "_load_loops", failing)
        field_errors = {}
        payload = compute_board(db, _filters(), None, NOW, field_errors=field_errors)
        fields = {"loops", "attention", "agents", "kpis", "projects"}
        assert field_errors == dict.fromkeys(fields, "Kusto view tools.activity_rows failed: timeout")
        assert payload == {k: v for k, v in whole.items() if k not in fields}
        # A status filter needs the loops to choose the sessions: then the whole board fails.
        with pytest.raises(StoreError, match="timeout"):
            compute_board(db, _filters(status="active"), None, NOW, field_errors={})

    def test_a_failed_chart_section_still_fails_the_board(self, db, monkeypatch):
        from aictl.stores.base import StoreError

        def failing(*_args):
            raise StoreError("Kusto view board.tools failed: timeout")

        monkeypatch.setattr(board_projection, "_tools_section", failing)
        partials = []
        with pytest.raises(StoreError, match="timeout"):
            compute_board(db, _filters(), None, NOW, field_errors={}, on_partial=lambda *a: partials.append(a))
        assert partials == []


# ─── Null versus 0 ────────────────────────────────────────────────


class TestNulls:
    def test_tool_without_tool_rows_is_null(self, db):
        row = _agent(_board(db), "vsc")
        assert row["tool_calls"] is None
        assert row["failures"] is None
        assert row["msgs"]["tool"] is None
        assert row["msgs"]["user"] is None
        assert row["confirms_asked"] is None

    def test_tool_with_tool_rows_is_zero(self, db):
        conn = db
        _request(conn, NOW - 3 * DAY, "quiet", "claude-code", "/p/alpha", SONNET, i=1)

        board_projection._facts_memo.clear()
        row = _agent(_board(db), "quiet")
        assert row["tool_calls"] == 0
        assert row["failures"] == 0
        assert row["msgs"]["user"] == 0
        assert row["confirms_asked"] == 0

    def test_unreported_cache_write_is_null(self, db):
        assert _agent(_board(db), "vsc")["cache_write"] is None

    def test_zero_cache_write_of_a_reporting_tool_stays_zero(self, db):
        assert _agent(_board(db), "waiter")["cache_write"] == 0

    def test_series_nulls(self, db):
        series = compute_board(db, _filters(buckets=7), None, NOW)["series"]
        assert series["cached_share"][0] is None
        assert series["latency"]["p50"][0] is None
        assert series["latency"]["p95"][0] is None
        assert series["tokens"]["input"][0] == 0
        assert series["failures"]["tool"][0] == 0

    def test_empty_store(self, kusto_store):
        store = kusto_store
        payload = compute_board(store, _filters(), None, NOW)
        k = payload["kpis"]
        assert k["tokens"] == 0
        assert k["cost_usd"] is None
        assert k["tool_calls"] is None
        assert k["failures"] is None
        assert k["fail_rate"] is None
        assert k["p50_ms"] is None
        assert k["cached_share"] is None
        assert payload["saved_usd"] is None
        assert payload["confirms"]["asked"] is None
        assert all(r["count"] == 0 and r["p95_ms"] is None for r in payload["latency"])

    def test_missing_durations_are_excluded(self, db):
        conn = db
        _request(conn, NOW - 3 * DAY, "nodur", "claude-code", "/p/alpha", SONNET, i=1, duration=0.0)

        assert _board(db)["latency"][0]["count"] == 7

    def test_lines_unknown_are_null(self, db):
        conn = db
        _insert(conn, "file_write_events", ts=NOW - 3 * DAY, session_id="done", tool="claude-code", path="/p/alpha/b.py", project_path="/p/alpha")

        files = {f["path"]: f for f in _board(db)["changes"]["files"]}
        assert files["/p/alpha/b.py"]["lines_added"] is None
        assert files["/p/alpha/b.py"]["edits"] == 1
        assert files["/p/alpha/src/a.py"]["lines_added"] == 2


    def test_a_changed_file_counts_the_sessions_that_changed_it_and_does_not_call_them_agents(self, db):
        """The write rows hold a session, never an agent: the number is named for what it counts."""
        for sid in ("looper", "waiter"):
            _insert(db, "file_write_events", ts=NOW - 3 * DAY, session_id=sid, tool="claude-code",
                    path="/p/alpha/shared.py", project_path="/p/alpha")
        _insert(db, "file_write_events", ts=NOW - 2 * DAY, session_id="looper", tool="claude-code",
                path="/p/alpha/shared.py", project_path="/p/alpha")
        shared = next(f for f in _board(db)["changes"]["files"] if f["path"] == "/p/alpha/shared.py")
        assert shared["edits"] == 3 and shared["sessions"] == 2 and "agents" not in shared



# ─── Sections ─────────────────────────────────────────────────────


class TestRowMeaning:
    """What the writers put in the fact tables, as stated in the contract."""

    def test_a_subagent_task_prompt_is_not_a_person_prompt(self, db):
        conn = db
        _prompt(conn, NOW - 2 * DAY + 36, "done", "claude-code", "/p/alpha", text="Look around", prompt_file="task.md", aid="sub-1")

        payload = _board(db)
        assert payload["kpis"]["messages"] == 12 + 3 + 2 + 15
        done = _agent(payload, "done")
        assert done["msgs"]["user"] == 2
        sub = _agent(payload, "done/sub-1")
        assert sub["msgs"]["user"] == 1, "its own task prompt, on its own row only"
        # A subagent is never named by its prompt; the prompt is its secondary line.
        assert not sub["title"].startswith("Look around") and sub["prompt_line"] == "Look around"
        assert all(p["text"] != "Look around" for p in payload["prompts"])
        assert next(p for p in payload["projects"] if p["project"] == "/p/alpha")["prompts"] == 3
        assert all(r["file"] != "task.md" for r in payload["project_prompts"])
        assert sum(payload["series"]["messages"]["user"]) == 3 + 2
        assert [t["text"] for t in agent_detail(db, "done", None, NOW)[1]["turns"]] == ["Now add a test", "Fix the parser token=<redacted>"]

    def test_a_permission_row_is_a_confirmation_and_not_a_tool_call(self, db):
        conn = db
        ts = NOW - 2 * DAY + 50
        for _ in range(3):
            _call(conn, ts, "done", "claude-code", "/p/alpha", "permission:url", "x", is_error=1, confirm="denied", confirm_wait_ms=9000)

        payload = _board(db)
        assert payload["kpis"]["tool_calls"] == 15
        assert payload["kpis"]["failures"] == 5
        assert sum(payload["kpis"]["spark"]["tool_calls"]) == 15
        assert sum(payload["series"]["failures"]["tool"]) == 5
        assert sum(payload["series"]["messages"]["tool"]) == 15
        done = _agent(payload, "done")
        assert (done["tool_calls"], done["failures"]) == (5, 2)
        assert sum(done["activity"]) == 4 + 5
        assert all(t["name"] != "permission:url" for t in payload["tools"])
        assert all("permission" not in e["key"] for e in payload["errors"])
        assert all("permission" not in loop["pattern"] for loop in payload["loops"] if loop["agent_id"] == "done")
        assert next(r for r in payload["latency"] if r["what"] == "Tool call")["count"] == 8
        # It still counts as a confirmation.
        assert done["confirms_asked"] == 2 + 3
        assert done["confirms_denied"] == 1 + 3
        confirms = payload["confirms"]
        assert confirms["denied"] == 1 + 3
        assert {r["name"]: r["denied"] for r in confirms["by_tool"]}["permission:url"] == 3
        detail = agent_detail(db, "done", None, NOW)[1]
        assert len(detail["tool_calls"]) == 5
        assert detail["turns"][0]["tools"] == 3

    def test_a_tool_with_only_permission_rows_has_no_tool_call_data(self, db):
        conn = db
        _request(conn, NOW - 3 * DAY, "perm", "copilot-desktop", "/p/x", SONNET, i=1)
        _call(conn, NOW - 3 * DAY, "perm", "copilot-desktop", "/p/x", "permission:read", "x", confirm="approved")

        board_projection._facts_memo.clear()
        payload = _board(db)
        assert payload["coverage"]["rows"][19]["key"] == "tool_calls"
        assert payload["coverage"]["rows"][19]["cells"]["copilot-desktop"]["state"] == "No data"
        assert next(r for r in payload["coverage"]["rows"] if r["key"] == "confirms")["cells"]["copilot-desktop"]["state"] == "Exact"


class TestUnreportedFields:
    def test_ttft_of_a_tool_that_has_none_is_null(self, kusto_store):
        store = kusto_store
        conn = store
        _request(conn, NOW - DAY, "cc", "claude-code", "/p", SONNET, i=1, duration=100)

        row = next(r for r in compute_board(store, _filters(), None, NOW)["latency"] if r["what"] == "Time to first token")
        assert row == {"what": "Time to first token", "count": None, "p50_ms": None, "p95_ms": None, "p99_ms": None, "max_ms": None}

    def test_ttft_of_a_tool_that_reports_it_counts_zero(self, kusto_store):
        store = kusto_store
        conn = store
        _request(conn, NOW - DAY, "cx", "codex-cli", "/p", GPT, i=1, duration=100)

        row = next(r for r in compute_board(store, _filters(), None, NOW)["latency"] if r["what"] == "Time to first token")
        assert row["count"] == 0
        assert row["p50_ms"] is None

    def test_confirm_wait_of_a_tool_that_has_none_is_null(self, kusto_store):
        store = kusto_store
        conn = store
        _call(conn, NOW - DAY, "cc", "claude-code", "/p", "Bash", "ls", confirm="approved")

        confirms = compute_board(store, _filters(), None, NOW)["confirms"]
        assert confirms["approved"] == 1
        assert confirms["p95_wait_s"] is None
        assert confirms["by_tool"][0]["median_wait_s"] is None

    def test_cache_write_of_vscode_is_null_everywhere(self, db):
        payload = _board(db, tools=("copilot-vscode",))
        assert _agent(payload, "vsc")["cache_write"] is None
        assert payload["by_model"][0]["cache_write"] is None
        assert set(payload["series"]["tokens"]["cache_write"]) == {None}

    def test_a_model_shared_with_a_reporting_tool_stays_a_number(self, db):
        rows = {m["model"]: m for m in _board(db)["by_model"]}
        assert rows[GPT]["cache_write"] == 0
        assert rows[SONNET]["cache_write"] == 150

    def test_app_totals_only_session(self, db):
        """A desktop session known only by its totals: no model split and no counts."""
        conn = db
        _request(conn, NOW - 3 * DAY, "other", "copilot-desktop", "/p/d", SONNET, i=1)
        _call(conn, NOW - 3 * DAY, "other", "copilot-desktop", "/p/d", "Bash", "ls")
        _prompt(conn, NOW - 3 * DAY, "other", "copilot-desktop", "/p/d", text="hi")
        _insert(conn, "session_usage", session_id="app", tool="copilot-desktop", input_tokens=500, output_tokens=50, last_activity_at=NOW - 3 * DAY, project_path="/p/d")

        board_projection._facts_memo.clear()
        payload = _board(db)
        row = _agent(payload, "app")
        assert row["estimated"] is True
        assert (row["input"], row["output"]) == (500, 50)
        assert row["msgs"] == {"user": None, "assistant": None, "tool": None}
        assert row["tool_calls"] is None
        assert row["failures"] is None
        assert row["cost_usd"] is None
        assert "unknown" in row["models"]
        assert payload["kpis"]["tokens"] == sum(m["tokens"] for m in payload["by_model"])


class TestSections:
    def test_latency(self, db):
        rows = {r["what"]: r for r in _board(db)["latency"]}
        assert rows["Model reply"]["count"] == 7
        assert rows["Model reply"]["max_ms"] == 3000
        assert rows["Time to first token"]["count"] == 1
        assert rows["Time to first token"]["p50_ms"] == 250
        assert rows["Tool call"]["count"] == 8
        assert rows["Tool call"]["max_ms"] == 6000
        assert rows["Whole turn"]["count"] >= 2
        assert rows["Agent run"]["count"] >= 1

    def test_tools(self, db):
        rows = {t["name"]: t for t in _board(db)["tools"]}
        bash = rows["Bash"]
        assert (bash["calls"], bash["failed"]) == (5, 4)
        assert bash["server"] is False
        assert bash["fail_rate"] == 0.8
        assert bash["p50_ms"] == 5
        assert bash["max_ms"] == 6000
        assert sum(bash["trend"]) == 5 and len(bash["trend"]) == 12
        assert rows["mcp__db__query"]["server"] is True
        assert rows["Write"]["p50_ms"] is None
        assert rows["Write"]["max_ms"] is None

    def test_confirms(self, db):
        c = _board(db)["confirms"]
        assert (c["asked"], c["auto"], c["approved"], c["denied"]) == (3, 1, 1, 1)
        assert c["p95_wait_s"] == 2.0
        assert c["pending"][0]["name"] == "Write"
        assert c["pending"][0]["agent_id"] == "waiter"
        by_tool = {r["name"]: r for r in c["by_tool"]}
        assert by_tool["Bash"]["approved"] == 1
        assert by_tool["Bash"]["denied"] == 1
        assert by_tool["Bash"]["median_wait_s"] == 2.0
        assert by_tool["Edit"]["median_wait_s"] is None

    def test_confirmations_are_counted_in_the_cluster_and_only_pending_calls_come_as_rows(self, db, monkeypatch):
        """Found on real data: 170,661 calls with a confirmation value and their text were read only to count them."""
        reader = db.history_store.reader
        read = reader.read
        seen = []

        def logged(view, params):
            seen.append((view, params.get("kind_filter")))
            return read(view, params)

        monkeypatch.setattr(reader, "read", logged)
        c = _board(db)["confirms"]
        assert ("tools.confirm_counts", None) in seen
        assert ("tools.activity_rows", "pending") in seen
        assert ("tools.activity_rows", "confirms") not in seen
        assert [p["name"] for p in c["pending"]] == ["Write"]

    def test_confirmations_and_the_calls_without_one_add_up_to_the_tool_calls(self, db):
        """Found on real data: 5,996 auto + 12 blocked against 6,597 calls, with the gap unexplained."""
        payload = _board(db)
        c = payload["confirms"]
        calls = {t["name"]: t["calls"] for t in payload["tools"]}
        by_tool = {r["name"]: r for r in c["by_tool"]}
        for name, n in calls.items():
            row = by_tool[name]
            parts = ("auto", "approved", "denied", "blocked", "pending", "not_reported")
            assert sum(row[k] for k in parts) == n, name
        assert c["not_reported"] == sum(row["not_reported"] for row in by_tool.values())
        assert c["not_reported"] > 0

    def test_pending_on_agent_and_attention(self, db):
        payload = _board(db)
        waiter = _agent(payload, "waiter")
        assert waiter["status"] == "waiting"
        assert waiter["pending"]["name"] == "Write"
        assert waiter["pending"]["target"] == "/etc/hosts"
        kinds = {a["kind"]: a for a in payload["attention"]}
        assert kinds["waiting"]["agent_id"] == "waiter"
        assert kinds["loop"]["agent_id"] == "looper"
        assert "ls /missing" in kinds["loop"]["detail"]

    def test_stale_pending_on_an_ended_session_is_not_waiting(self, db):
        conn = db
        _call(conn, NOW - 3 * DAY, "done", "claude-code", "/p/alpha", "Write", "x", confirm="pending")

        row = _agent(_board(db), "done")
        assert row["status"] != "waiting"
        assert row["pending"] is None

    def test_errors(self, db):
        rows = {e["key"]: e for e in _board(db)["errors"]}
        key = "tool:Bash:No such file #"
        assert rows[key]["count"] == 3
        assert rows[key]["kind"] == "Tool"
        assert rows[key]["agents"] == 1
        assert rows["api:rate_limit:429"]["kind"] == "API"
        assert rows["api:rate_limit:429"]["count"] == 1

    def test_failure_series_separates_tool_and_api(self, db):
        failures = _board(db)["series"]["failures"]
        assert sum(failures["tool"]) == 5
        assert sum(failures["api"]) == 1

    def test_prompts_newest_first_with_tokens(self, db):
        prompts = _board(db)["prompts"]
        assert [p["agent_id"] for p in prompts][0] == "looper"
        assert prompts[0]["tokens"] == 220
        done = [p for p in prompts if p["agent_id"] == "done"]
        assert done[-1]["tokens"] == 2 * 1000
        assert "abcd1234secret" not in done[-1]["text"]

    def test_metadata_capture_keeps_text_empty(self, db):
        conn = db
        db.replace("session_prompts", where={}, text="")

        payload = _board(db)
        assert all(p["text"] == "" for p in payload["prompts"])
        assert _agent(payload, "done")["title"] == "Claude Code · alpha"

    def test_skills(self, db):
        skills = _board(db)["skills"]
        assert skills == [{"name": "review", "uses": 1, "tokens": 2000, "agents": 1, "scope": None, "path": None, "description": None, "file_tokens": None}]

    def test_project_prompts_combine_disk_and_use(self, db, tmp_path):
        project = tmp_path / "proj"
        folder = project / ".github" / "prompts"
        folder.mkdir(parents=True)
        (folder / "used.prompt.md").write_text("x", encoding="utf-8")
        (folder / "unused.prompt.md").write_text("x", encoding="utf-8")
        conn = db
        ts = NOW - 3 * DAY
        _prompt(conn, ts, "disk", "claude-code", str(project), text="x", prompt_file="used.prompt.md")
        _request(conn, ts, "disk", "claude-code", str(project), SONNET, i=1)

        rows = {r["file"]: r for r in _board(db)["project_prompts"] if r["project"] == str(project)}
        assert rows[".github/prompts/used.prompt.md"]["uses"] == 1
        assert rows[".github/prompts/unused.prompt.md"]["uses"] == 0
        assert rows[".github/prompts/unused.prompt.md"]["last_ts"] is None

    def test_changes_and_project_rows(self, db):
        payload = _board(db)
        assert payload["changes"]["totals"] == {"files": 1, "lines_added": 2, "lines_removed": 1, "edits": 1,
                                               "outside_projects": {"files": 0, "lines_added": None, "lines_removed": None}}
        alpha = next(p for p in payload["projects"] if p["project"] == "/p/alpha")
        assert (alpha["lines_added"], alpha["lines_removed"]) == (2, 1)
        assert (alpha["test_runs"], alpha["test_passed"]) == (2, 1)
        assert alpha["loops"] == 1
        assert alpha["agents"] == 3
        assert alpha["prompts"] == 3
        # Prompts stored without a whole size count their stored text: 35, 14 and 12 bytes are 9, 4 and 3 tokens.
        assert (alpha["prompt_tokens"], alpha["prompt_tokens_mean"], alpha["cut_prompts"]) == (16, 16 / 3, 3)
        beta = next(p for p in payload["projects"] if p["project"] == "/p/beta")
        assert beta["api_errors"] == 1

    def test_project_prompt_tokens_count_the_whole_prompt(self, db):
        """A prompt longer than its stored text counts its whole size (text_bytes); a subagent's prompt is not counted."""
        _insert(db, "session_prompts", ts=NOW - DAY, session_id="big", agent_id="", tool="claude-code", project_path="/p/big",
                text="x" * 8000, text_bytes=40_001)
        _insert(db, "session_prompts", ts=NOW - DAY + 5, session_id="big", agent_id="", tool="claude-code", project_path="/p/big",
                text="", text_bytes=7)
        _insert(db, "session_prompts", ts=NOW - DAY + 9, session_id="big", agent_id="sub-1", tool="claude-code",
                project_path="/p/big", text="task", text_bytes=4)
        _request(db, NOW - DAY, "big", "claude-code", "/p/big", SONNET, i=1)
        big = next(p for p in _board(db)["projects"] if p["project"] == "/p/big")
        assert (big["prompts"], big["prompt_tokens"], big["prompt_tokens_mean"], big["cut_prompts"]) == (2, 10_003, 5001.5, 0)

    def test_memory_files(self, db):
        conn = db
        _insert(conn, "files", path="/p/alpha/CLAUDE.md", tool="claude-code", category="memory", scope="project", tokens=120, last_changed=NOW - 50)
        _insert(conn, "files", path="/p/alpha/other.md", tool="claude-code", category="instructions")
        _insert(
            conn,
            "file_write_events",
            ts=NOW - 50,
            session_id="done",
            tool="claude-code",
            path="/p/alpha/CLAUDE.md",
            detail=json.dumps({"lines_added": 1, "lines_removed": 0}),
        )

        rows = _board(db)["memory_files"]
        assert [r["path"] for r in rows] == ["/p/alpha/CLAUDE.md", "/p/alpha/other.md"]
        assert rows[0]["tokens"] == 120
        assert rows[0]["declared_for"] == "claude-code"
        assert rows[0]["changed_by"] == "claude-code"
        assert rows[0]["lines_added"] == 1

    def test_a_memory_file_says_when_it_was_scanned_modified_and_loaded_and_for_which_project(self, db):
        """Found on real data: 'When' was the scan time (431 rows shared 4 times), every row said 'Read by
        claude-code' although no session loaded it, and 29 rows were named MEMORY.md with no project."""
        conn = db
        for project in ("-p-alpha", "-p-beta"):
            _insert(conn, "files", path=f"/h/.claude/projects/{project}/memory/MEMORY.md", tool="claude-code",
                    category="memory", scope="project", last_changed=NOW - 50, mtime=NOW - 5 * DAY)
        _insert(conn, "session_loaded_files", session_id="done", tool="claude-code", how="nested_memory",
                path="/h/.claude/projects/-p-alpha/memory/MEMORY.md", ts=NOW - 3600)
        rows = {r["path"]: r for r in _board(db)["memory_files"]}
        alpha, beta = rows["/h/.claude/projects/-p-alpha/memory/MEMORY.md"], rows["/h/.claude/projects/-p-beta/memory/MEMORY.md"]
        assert (alpha["project"], beta["project"]) == ("-p-alpha", "-p-beta")
        assert (alpha["scanned_ts"], alpha["modified_ts"], alpha["changed_ts"]) == (NOW - 50, NOW - 5 * DAY, None)
        assert (alpha["loaded_sessions"], alpha["loaded_by"], alpha["loaded_ts"]) == (1, ["claude-code"], NOW - 3600)
        assert (beta["declared_for"], beta["loaded_sessions"], beta["loaded_by"]) == ("claude-code", 0, None)

    def test_memory_file_list_does_not_depend_on_when_aictl_scanned_a_file(self, db):
        """The rows carry their category; a file scanned long ago is still a file that exists."""
        conn = db
        for path, category, last_changed, project in (
            ("/p/alpha/CLAUDE.md", "instructions", NOW - 50, ""),
            ("/h/.claude/projects/-p-alpha/memory/new.md", "memory", NOW - 50, "/p/alpha"),
            ("/h/.claude/projects/-p-alpha/memory/old.md", "memory", NOW - 90 * DAY, "/p/alpha"),
            ("/h/.claude/projects/-p-beta/memory/MEMORY.md", "memory", NOW - 90 * DAY, "/p/beta"),
            ("/p/beta/AGENTS.md", "instructions", NOW - 90 * DAY, ""),
        ):
            _insert(conn, "files", path=path, tool="claude-code", category=category, scope="project",
                    last_changed=last_changed, **{"project": project})
        rows = _board(db)["memory_files"]
        assert {r["path"]: r["category"] for r in rows} == {
            "/p/alpha/CLAUDE.md": "instructions", "/h/.claude/projects/-p-alpha/memory/new.md": "memory",
            "/h/.claude/projects/-p-alpha/memory/old.md": "memory", "/h/.claude/projects/-p-beta/memory/MEMORY.md": "memory",
            "/p/beta/AGENTS.md": "instructions"}

    def test_memory_inventory_ignores_a_time_window_that_a_caller_passes(self, db):
        """The time a file was scanned says nothing about whether the file exists."""
        _insert(db, "files", path="/h/m/old.md", tool="claude-code", category="memory", scope="project",
                last_changed=NOW - 90 * DAY)
        reader = db.history_store.reader
        window = {"since": NOW - DAY, "until": NOW, "limit": 10}
        assert [r["path"] for r in reader.read("files.inventory", {**window, "inventory_mode": "memory"}).rows] == ["/h/m/old.md"]

    def test_memory_file_project_filter_uses_the_project_a_row_is_attributed_to(self, db):
        conn = db
        for path, project in (("/h/.claude/projects/-p-alpha/memory/a.md", "/p/alpha"),
                              ("/h/.claude/projects/-p-beta/memory/b.md", "/p/beta")):
            _insert(conn, "files", path=path, tool="claude-code", category="memory", scope="project", **{"project": project})
        _insert(conn, "files", path="/p/alpha/CLAUDE.md", tool="claude-code", category="instructions", scope="project")
        rows = _board(db, project="/p/alpha")["memory_files"]
        assert sorted(r["path"] for r in rows) == ["/h/.claude/projects/-p-alpha/memory/a.md", "/p/alpha/CLAUDE.md"]

    def test_memory_file_list_is_not_cut_at_one_page(self, db):
        """A count of the rows is a count of the files, however many there are."""
        for n in range(board_projection.MAX_LIST_ROWS + 50):
            _insert(db, "files", path=f"/h/m/{n:04}.md", tool="claude-code", category="memory", scope="project")
        assert len(_board(db)["memory_files"]) == board_projection.MAX_LIST_ROWS + 50

    def test_sources(self, db):
        rows = {s["tool"]: s for s in _board(db)["sources"]}
        assert rows["claude-code"]["data_from"] == "test"
        assert rows["codex-cli"]["last_data_ts"] == pytest.approx(NOW - DAY + 500)

    def test_self(self, db, monkeypatch):
        monkeypatch.setattr(db, "storage_status", lambda: pytest.fail("Read the legacy store for size"))
        monkeypatch.setattr(db, "_retention_days", 30)
        section = _board(db)["self"]
        assert section["memory_rss_bytes"] > 0
        assert section["history_bytes"] is None
        assert section["history_live_bytes"] is None
        assert section["history_limit_bytes"] is None
        assert section["retention_days"] == 30

    def test_capture_mode(self, db):
        assert _board(db)["capture_mode"] == db.capture


class TestSelfMemo:
    def test_a_failed_sample_is_retried_after_the_sampling_interval(self, db, monkeypatch):
        def broken():
            raise OSError("no process table")

        monkeypatch.setattr(runtime_health, "self_usage", broken)
        assert _board(db)["self"]["memory_rss_bytes"] is None
        monkeypatch.undo()
        assert _board(db)["self"]["memory_rss_bytes"] is None
        runtime_health._self_memo[0] -= runtime_health.SELF_TTL_S
        assert _board(db)["self"]["memory_rss_bytes"] > 0


class TestLive:
    def _snapshot(self):
        proc = SimpleNamespace(pid=501, name="claude", cpu_pct="12.5", mem_mb="80.5")
        other = SimpleNamespace(pid=999, name="node", cpu_pct="1.0", mem_mb="5.0")
        tool = SimpleNamespace(tool="claude-code", meta=False, processes=[proc, other])
        return SimpleNamespace(
            sessions=[
                {
                    "session_id": "done",
                    "tool": "claude-code",
                    "project": "/p/alpha",
                    "pids": [501],
                    "cpu_percent": 12.5,
                    "started_at": NOW - 3 * DAY,
                    "last_seen_at": NOW,
                },
                {
                    "session_id": "codex-cli:7:1",
                    "tool": "codex-cli",
                    "project": "/p/live",
                    "pids": [],
                    "cpu_percent": 0.0,
                    "started_at": NOW - 5,
                    "last_seen_at": NOW,
                },
            ],
            tools=[tool],
        )

    def test_a_quiet_session_with_a_process_is_idle_with_process_numbers(self, db):
        row = _agent(_board(db, snapshot=self._snapshot()), "done")
        assert row["status"] == "idle"
        assert row["cpu_percent"] == 12.5
        assert row["mem_mb"] == 80.5
        assert row["pids"] == [501]
        assert row["ended_at"] is None

    def test_ended_agent_has_no_process_numbers(self, db):
        row = _agent(_board(db), "done")
        assert row["cpu_percent"] is None
        assert row["mem_mb"] is None
        assert row["pids"] == []
        assert row["ended_at"] is not None

    def test_processes_name_their_agent(self, db):
        rows = {p["pid"]: p for p in _board(db, snapshot=self._snapshot())["processes"]}
        assert rows[501]["agent_id"] == "done"
        assert rows[501]["cpu_percent"] == 12.5
        assert rows[999]["agent_id"] is None
        assert rows[999]["title"] is None

    def test_processes_follow_the_tool_filter(self, db):
        assert _board(db, snapshot=self._snapshot(), tools=("codex-cli",))["processes"] == []

    def test_one_process_marks_only_the_newest_session_of_its_project(self, db):
        conn = db
        for sid, ts in (("old-a", NOW - 2000), ("old-b", NOW - 1900)):
            _session(conn, sid, "aider", "/p/x", NOW - 3000)
            _request(conn, ts, sid, "aider", "/p/x", SONNET, i=1)

        snapshot = SimpleNamespace(sessions=[_live("aider:1:1", "aider", "/p/x", [1], 3000.0)], tools=[])
        payload = _board(db, snapshot=snapshot)
        assert _agent(payload, "old-b")["status"] == "idle"
        assert _agent(payload, "old-a")["status"] == "ended"


def _live(sid, tool, project, pids, age=100.0, cpu=1.0):
    return {
        "session_id": sid,
        "tool": tool,
        "project": project,
        "pids": pids,
        "root_pid": pids[0] if pids else None,
        "cpu_percent": cpu,
        "started_at": NOW - age,
        "last_seen_at": NOW,
    }


def _proc(pid, tool="", kind="cli", mem="10.0", name="p"):
    return SimpleNamespace(pid=pid, name=name, cpu_pct="1.0", mem_mb=mem, tool=tool, process_type=kind)


class TestLiveProcessSessions:
    """The monitor reports processes under made-up ids. They are not agents by themselves."""

    def _real_only(self, db):
        """One real session, recent enough to overlap the processes and old enough not to be active."""
        conn = db
        db.facts.clear("requests", "tool_invocations", "session_prompts", "session_usage",
                       "file_write_events", "skill_uses", "agents", "sessions")
        _session(conn, "real", "claude-code", "/p/one", NOW - 7200)
        _request(conn, NOW - 3600, "real", "claude-code", "/p/one", SONNET, i=100, o=10)


    def test_several_process_rows_merge_into_the_one_real_session(self, db):
        self._real_only(db)
        pids = [[101], [102, 103], [104]]
        snapshot = SimpleNamespace(
            sessions=[_live(f"claude-code:{p[0]}:1793900235", "claude-code", "/p/one", p, 7000.0, 2.0) for p in pids],
            tools=[SimpleNamespace(tool="claude-code", meta=False, processes=[_proc(p) for p in (101, 102, 103, 104)])],
        )
        payload = _board(db, snapshot=snapshot)
        assert [a["id"] for a in payload["agents"]] == ["real"]
        row = payload["agents"][0]
        assert row["status"] == "idle"
        assert row["input"] == 100
        assert row["pids"] == [101, 102, 103, 104]
        assert row["cpu_percent"] == 4.0
        assert row["mem_mb"] == 40.0
        assert payload["kpis"]["running"] == 0
        assert payload["kpis"]["idle"] == 1
        assert payload["scope"] == {"shown_agents": 1, "shown_sessions": 1, "all_agents": 1}
        assert {p["agent_id"] for p in payload["processes"]} == {"real"}

    def test_a_known_pid_link_merges_whatever_the_project_says(self, db):
        self._real_only(db)
        conn = db
        _insert(conn, "session_processes", session_id="real", pid=555, tool="claude-code")

        snapshot = SimpleNamespace(sessions=[_live("claude-code:555:1", "claude-code", "/other", [555], 7000.0)], tools=[])
        payload = _board(db, snapshot=snapshot)
        assert [a["id"] for a in payload["agents"]] == ["real"]
        assert payload["agents"][0]["pids"] == [555]

    def test_a_process_first_seen_just_now_merges_into_a_session_active_minutes_ago(self, db):
        # The monitor dates a process from when it first saw it, so after a restart
        # every process looks newer than the last request of an idle session.
        conn = db
        _request(conn, NOW - 300, "idle", "claude-code", "/p/two", "m", i=10, o=5)

        snapshot = SimpleNamespace(sessions=[_live("claude-code:8:1", "claude-code", "/p/two", [8], 30.0, 3.0)], tools=[])
        row = _agent(_board(db, snapshot=snapshot), "idle")
        assert row["status"] == "running"
        assert row["cpu_percent"] == 3.0
        assert row["pids"] == [8]

    def test_cpu_comes_from_the_current_process_samples(self, db):
        conn = db
        _request(conn, NOW - 300, "busy", "claude-code", "/p/two", "m", i=10, o=5)

        procs = [{"pid": 8, "name": "n", "cpu_pct": 1.5, "mem_mb": 10.0}, {"pid": 9, "name": "n", "cpu_pct": 2.0, "mem_mb": 20.0}]
        snapshot = SimpleNamespace(
            sessions=[_live("claude-code:8:1", "claude-code", "/p/two", [8, 9], 30.0, 0.0)],
            tools=[SimpleNamespace(tool="claude-code", meta=False, processes=procs)],
        )
        row = _agent(_board(db, snapshot=snapshot), "busy")
        assert (row["cpu_percent"], row["mem_mb"]) == (3.5, 30.0)

    def test_an_agent_worktree_counts_as_its_project(self, db):
        conn = db
        _request(conn, NOW - 300, "wt", "claude-code", "/p/repo/.claude/worktrees/agent-1", "m", i=10, o=5)

        payload = _board(db)
        assert _agent(payload, "wt")["project"] == "/p/repo"
        assert "/p/repo" in [p["project"] for p in payload["projects"]]

    def test_a_process_that_started_after_the_session_stopped_does_not_merge(self, db):
        self._real_only(db)
        snapshot = SimpleNamespace(sessions=[_live("claude-code:7:1", "claude-code", "/p/one", [7], 100.0)], tools=[])
        payload = _board(db, snapshot=snapshot)
        assert _agent(payload, "real")["status"] == "ended"
        assert payload["kpis"]["running"] == 0
        assert [a["id"] for a in payload["agents"]] == ["real", "live:claude-code:/p/one"]

    def test_desktop_app_helpers_are_only_processes(self, db):
        self._real_only(db)
        helpers = [100 + k for k in range(5)]
        snapshot = SimpleNamespace(
            sessions=[_live(f"claude-desktop:{p}:1", "claude-desktop", "", [p]) for p in helpers]
            + [_live("copilot-desktop:900:1", "copilot-desktop", "/p/one", [900])],
            tools=[
                SimpleNamespace(tool="claude-desktop", meta=False, processes=[_proc(p, kind="helper") for p in helpers]),
                SimpleNamespace(tool="copilot-desktop", meta=False, processes=[_proc(900, kind="daemon")]),
            ],
        )
        payload = _board(db, snapshot=snapshot)
        assert [a["id"] for a in payload["agents"]] == ["real"]
        assert payload["kpis"]["running"] == 0
        assert len(payload["processes"]) == 6
        assert all(p["agent_id"] is None for p in payload["processes"])

    def test_a_project_with_8_processes_and_no_session_gets_one_row(self, db):
        self._real_only(db)
        pids = list(range(200, 208))
        snapshot = SimpleNamespace(
            sessions=[_live(f"codex-cli:{p}:1", "codex-cli", "/p/eight", [p], cpu=1.5) for p in pids],
            tools=[SimpleNamespace(tool="codex-cli", meta=False, processes=[_proc(p) for p in pids])],
        )
        payload = _board(db, snapshot=snapshot)
        assert [a["id"] for a in payload["agents"]] == ["real", "live:codex-cli:/p/eight"]
        row = payload["agents"][1]
        assert row["title"] == "Codex CLI, no session data yet"
        assert "codex-cli" in [t["id"] for t in payload["options"]["tools"]]
        # Processes with no stored line: their activity is unknown, said as such (session_status).
        assert row["status"] == "unknown"
        assert row["placeholder"] is True
        assert row["pids"] == pids
        assert row["cpu_percent"] == 12.0
        assert row["mem_mb"] == 80.0
        assert row["input"] is None
        assert row["msgs"]["user"] is None
        assert payload["kpis"]["running"] == 0
        assert payload["scope"]["shown_agents"] == 1
        assert payload["kpis"]["tokens"] == 110
        assert {p["agent_id"] for p in payload["processes"]} == {"live:codex-cli:/p/eight"}

    def test_mixed_machine(self, db):
        """Seed sessions, one merged process, helpers, and a project with only processes."""
        snapshot = SimpleNamespace(
            sessions=[
                _live("claude-code:1:1", "claude-code", "/p/alpha", [1], 3 * DAY),
                _live("claude-code:2:1", "claude-code", "/p/alpha", [2], 3 * DAY),
                _live("claude-desktop:3:1", "claude-desktop", "", [3]),
                _live("codex-cli:4:1", "codex-cli", "/p/only", [4]),
                _live("codex-cli:5:1", "codex-cli", "/p/only", [5]),
            ],
            tools=[],
        )
        payload = _board(db, snapshot=snapshot)
        # looper is the newest claude-code session in /p/alpha, and it was already active.
        assert payload["kpis"]["running"] == 2
        # Two processes and two sessions: each session owns one process.
        assert _agent(payload, "looper")["pids"] == [1]
        assert _agent(payload, "done")["pids"] == [2]
        assert _agent(payload, "done")["status"] == "idle"
        rows = [a["id"] for a in payload["agents"]]
        assert rows[-1] == "live:codex-cli:/p/only"
        assert len(rows) == 6 + 1

    def test_process_rows_follow_the_filters(self, db):
        snapshot = SimpleNamespace(sessions=[_live("codex-cli:4:1", "codex-cli", "/p/only", [4])], tools=[])
        row = "live:codex-cli:/p/only"

        def ids(**kw):
            return [a["id"] for a in _board(db, snapshot=snapshot, **kw)["agents"]]

        assert row in ids(tools=("codex-cli",))
        assert row not in ids(tools=("claude-code",))
        assert row in ids(project="/p/only")
        assert row not in ids(project="/p/beta")
        assert row not in ids(model=SONNET)
        assert row in ids(status="running")
        assert row not in ids(status="ended")
        assert row in ids(q="only")

    def test_detail_of_an_old_session_does_not_take_the_process(self, db):
        self._real_only(db)
        conn = db
        _session(conn, "older", "claude-code", "/p/one", NOW - 7500)
        _request(conn, NOW - 7000, "older", "claude-code", "/p/one", SONNET, i=1)

        snapshot = SimpleNamespace(sessions=[_live("claude-code:9:1", "claude-code", "/p/one", [9], 7400.0)], tools=[])
        assert agent_detail(db, "older", snapshot, NOW)[1]["agent"]["status"] == "ended"
        assert agent_detail(db, "real", snapshot, NOW)[1]["agent"]["status"] == "idle"


class TestStatusRules:
    def test_recent_activity_without_live_session_is_active(self, db):
        assert _agent(_board(db), "looper")["status"] == "looping"

    def test_recent_activity_wins_over_a_stored_end_time(self, db):
        """A Stop hook can close a session that is still working."""
        conn = db
        db.replace("sessions", where={"session_id": "waiter"}, ended_at=NOW - 10)

        assert _agent(_board(db), "waiter")["status"] == "waiting"

    def test_activity_older_than_15_minutes_is_ended(self, db):
        conn = db
        _request(conn, NOW - 16 * 60, "old", "claude-code", "/p/alpha", SONNET, i=1)

        assert _agent(_board(db), "old")["status"] == "ended"
        db.replace("requests", where={"session_id": "old"}, ts=NOW - 14 * 60)

        assert _agent(_board(db), "old")["status"] == "running"

    def test_failed_needs_the_last_call_to_fail(self, db):
        conn = db
        ts = NOW - DAY
        _call(conn, ts, "ok", "claude-code", "/p/alpha", "Bash", "a", is_error=1)
        _call(conn, ts + 1, "ok", "claude-code", "/p/alpha", "Bash", "b")
        _call(conn, ts, "bad", "claude-code", "/p/alpha", "Bash", "a")
        _call(conn, ts + 1, "bad", "claude-code", "/p/alpha", "Bash", "b", is_error=1)

        payload = _board(db)
        assert _agent(payload, "ok")["status"] == "ended"
        assert _agent(payload, "bad")["status"] == "failed"

    def test_finished_subagent_of_an_active_session_is_ended(self, db):
        conn = db
        # The Agent tool's result recorded s2 as completed; s3 wrote a line 70 s ago.
        _insert(conn, "agents", agent_id="s2", session_id="looper", tool="claude-code", task="Plan", is_sidechain=1, started_at=NOW - 100, ended_at=NOW - 90, completed=1, status="completed")
        _insert(conn, "agents", agent_id="s3", session_id="looper", tool="claude-code", task="Plan", is_sidechain=1, started_at=NOW - 80)
        _request(conn, NOW - 70, "looper", "claude-code", "/p/alpha", SONNET, i=1, aid="s3")

        payload = _board(db)
        assert _agent(payload, "looper/s2")["status"] == "ended"
        assert _agent(payload, "looper/s3")["status"] == "running"
        assert payload["kpis"]["subagents_running"] == 1
        # The Agents panel counts its listed subagent rows by the same statuses (agentTree.ts isActive).
        listed = [a for a in payload["agents"] if a.get("parent_id") and a["status"] in board_projection.ACTIVE_STATUSES]
        assert payload["kpis"]["subagents_running"] == len(listed)


# ─── Loop and test rules ──────────────────────────────────────────


def _calls(*spec) -> list:
    return [board_projection._Call(float(i), name, target, err, code) for i, (name, target, err, code) in enumerate(spec)]


BASH_FAIL = ("Bash", "ls /x", 1, 1)
EDIT = ("Edit", "a.py", 0, None)
TEST_FAIL = ("Bash", "pytest", 1, 1)
TEST_FAIL_CODE = ("Bash", "pytest", 0, 2)
TEST_PASS = ("Bash", "pytest", 0, 0)
READ = ("Read", "a.py", 0, None)


class TestLoopRule:
    def test_three_repeats_is_a_loop(self):
        loops = find_loops(_calls(BASH_FAIL, BASH_FAIL, BASH_FAIL))
        assert len(loops) == 1
        assert loops[0]["repeats"] == 3
        assert loops[0]["at_end"] is True
        assert loops[0]["since_ts"] == 0.0

    def test_two_repeats_is_not(self):
        assert find_loops(_calls(BASH_FAIL, BASH_FAIL)) == []

    def test_another_call_breaks_the_run(self):
        assert find_loops(_calls(BASH_FAIL, BASH_FAIL, READ, BASH_FAIL)) == []

    def test_a_different_target_breaks_the_run(self):
        assert find_loops(_calls(BASH_FAIL, BASH_FAIL, ("Bash", "ls /y", 1, 1))) == []

    def test_a_success_breaks_the_run(self):
        assert find_loops(_calls(BASH_FAIL, ("Bash", "ls /x", 0, 0), BASH_FAIL, BASH_FAIL)) == []

    def test_loop_followed_by_other_work_is_not_at_end(self):
        loops = find_loops(_calls(BASH_FAIL, BASH_FAIL, BASH_FAIL, READ))
        assert loops[0]["at_end"] is False

    def test_edit_then_failing_test_three_times(self):
        loops = find_loops(_calls(EDIT, TEST_FAIL, EDIT, TEST_FAIL, EDIT, TEST_FAIL))
        assert len(loops) == 1
        assert loops[0]["repeats"] == 3
        assert "edit, then pytest fails" in loops[0]["pattern"]
        assert loops[0]["at_end"] is True

    def test_several_edits_count_as_one_edit_step(self):
        loops = find_loops(_calls(EDIT, EDIT, TEST_FAIL, EDIT, TEST_FAIL, EDIT, EDIT, EDIT, TEST_FAIL))
        assert loops[0]["repeats"] == 3

    def test_a_nonzero_exit_code_fails_a_test_run(self):
        assert find_loops(_calls(EDIT, TEST_FAIL_CODE, EDIT, TEST_FAIL_CODE, EDIT, TEST_FAIL_CODE))[0]["repeats"] == 3

    def test_a_passing_test_ends_the_cycle(self):
        assert find_loops(_calls(EDIT, TEST_FAIL, EDIT, TEST_PASS, EDIT, TEST_FAIL)) == []

    def test_two_cycles_is_not_a_loop(self):
        assert find_loops(_calls(EDIT, TEST_FAIL, EDIT, TEST_FAIL)) == []

    def test_loops_are_found_per_agent(self, db):
        """Calls of two agents interleave in one session, and each agent's run counts."""
        conn = db
        ts = NOW - 3 * DAY
        for k in range(3):
            _call(conn, ts + k * 2, "mix", "claude-code", "/p/alpha", "Bash", "a", is_error=1, aid="m-1")
            _call(conn, ts + k * 2 + 1, "mix", "claude-code", "/p/alpha", "Read", "b")

        loops = [loop for loop in _board(db)["loops"] if loop["agent_id"] == "mix/m-1"]
        assert len(loops) == 1

    def test_board_loop_row(self, db):
        loop = next(row for row in _board(db)["loops"] if row["agent_id"] == "looper")
        assert loop["repeats"] == 3
        assert loop["status"] == "looping"
        assert loop["pattern"] == "Bash ls /missing fails"
        assert loop["tokens"] is None  # no model call inside the loop

    def test_loop_tokens_cover_the_calls_inside_it(self, db):
        conn = db
        t3 = NOW - 120
        _request(conn, t3 + 11, "looper", "claude-code", "/p/alpha", SONNET, i=40, o=2)

        loop = next(row for row in _board(db)["loops"] if row["agent_id"] == "looper")
        assert loop["tokens"] == 42
        assert loop["cost_usd"] == pytest.approx(cost_usd(SONNET, 40, 2), abs=1e-6)

    def test_a_subagent_loop_row_has_its_own_status_and_tokens(self, db):
        """A subagent's loop row is keyed by its address; its status and model calls are its own."""
        conn = db
        ts = NOW - 3 * DAY
        for k in range(3):
            _call(conn, ts + k * 2, "mix", "claude-code", "/p/alpha", "Bash", "a", is_error=1, aid="m-1")
        _request(conn, ts + 3, "mix", "claude-code", "/p/alpha", SONNET, i=40, o=2, aid="m-1")
        _request(conn, ts + 3, "mix", "claude-code", "/p/alpha", SONNET, i=500, o=5)

        payload = _board(db)
        loop = next(row for row in payload["loops"] if row["agent_id"] == "mix/m-1")
        assert loop["tokens"] == 42, "the subagent's model call inside the loop, not its main agent's"
        assert loop["status"] is not None and loop["status"] == _agent(payload, "mix/m-1")["status"]

    def test_the_loop_rows_read_the_requests_of_every_loop_in_one_read(self, db, monkeypatch):
        """Found on real data: 13 loops read their requests one after another, 26 s of a 104 s board."""
        conn = db
        ts = NOW - 3 * DAY
        for k in range(3):
            _call(conn, ts + k * 2, "mix", "claude-code", "/p/alpha", "Bash", "a", is_error=1, aid="m-1")
        _request(conn, ts + 3, "mix", "claude-code", "/p/alpha", SONNET, i=40, o=2, aid="m-1")
        _request(conn, NOW - 120 + 11, "looper", "claude-code", "/p/alpha", SONNET, i=7, o=1)
        reader = db.history_store.reader
        read = reader.read
        seen = []

        def logged(view, params):
            seen.append(view)
            return read(view, params)

        monkeypatch.setattr(reader, "read", logged)
        loops = {row["agent_id"]: row["tokens"] for row in _board(db)["loops"]}
        assert loops["mix/m-1"] == 42 and loops["looper"] == 8
        assert seen.count("requests.loop_models") == 1 and "requests.models" not in seen

    def test_ended_session_with_loop_at_end_does_not_loop(self, db):
        conn = db
        ts = NOW - DAY
        for k in range(3):
            _call(conn, ts + k, "gone", "claude-code", "/p/alpha", "Bash", "a", is_error=1)

        payload = _board(db)
        assert _agent(payload, "gone")["status"] == "failed"
        assert all(a["agent_id"] != "gone" for a in payload["attention"])


class TestTestClassification:
    @pytest.mark.parametrize(
        "command",
        [
            "pytest",
            "python -m pytest test/ -q",
            "python3 -m pytest",
            ".venv/bin/pytest -x",
            "cd sub && pytest",
            "npx vitest run",
            "npx jest",
            "npm test",
            "pnpm test -- --watch=false",
            "yarn test",
            "go test ./...",
            "cargo test",
            "make test",
            "dotnet test",
            "mvn test",
            "gradle test",
            "./gradlew test",
            "tox -e py312",
            "ctest --output-on-failure",
            "FOO=1 pytest",
            "uv run pytest",
            "pytest | tail -5",
            "$PY -m pytest test/ -q",
            'V=$(mktemp -d) && python -m pytest -q',
            "python3 -m unittest discover -s test",
            "timeout 300 cargo test -p core",
            "gtimeout -k 5 1.5m pytest -q",
            "cd x && pytest -q \\",
            "cd /x && " + "A=1 " * 200 + "pytest",
        ],
    )
    def test_runner(self, command):
        assert is_test_command(command)

    @pytest.mark.parametrize(
        "command",
        [
            "",
            "grep pytest log.txt",
            "cat pytest.ini",
            "echo npm test",
            "ls test/",
            "git commit -m 'make test'x",
            "testing",
            "go build",
            "npm install",
            # Waiting for a test run, or writing a test file, is not a test run.
            'until ! pgrep -f "python -m pytest -q" >/dev/null; do sleep 5; done; tail -15 run.log',
            "cat >> tools/tests/test_a.py <<'EOF'",
            "timeout 30 sleep 5",
            "grep unittest setup.py",
            # The program a command runs first decides (drawer/shellCommand.ts programOf); found on real data,
            # where these were listed as test runs.
            "sed -i '' 's/a/b/' src/x.py && PYTHONPATH=src python -m pytest test/test_x.py -q",
            "SP=/tmp/s; cat $SP/rerecord.txt; PYTHONPATH=src pytest -q",
            "rm -rf /tmp/head && mkdir -p /tmp/head && pytest -q",
            "python -m ruff check --fix test/x.py | tail -1 && (cd ui && npm test)",
            "python3 - <<'EOF'\np='test/test_x.py'\nprint('pytest -q')\nEOF",
            # A loop header or a condition is not a program name: the program is unknown, not guessed.
            "for t in a b; do cargo test $t; done",
            "if true; then npm test; fi",
        ],
    )
    def test_not_runner(self, command):
        assert not is_test_command(command)

    def test_only_command_tools_count(self, db):
        conn = db
        _call(conn, NOW - DAY, "t", "claude-code", "/p/alpha", "Read", "pytest")

        assert [t["command"] for t in _board(db)["tests"]] == ["pytest test/"]

    def test_test_rows_and_state(self, db):
        conn = db
        ts = NOW - DAY
        _call(conn, ts, "t", "claude-code", "/p/alpha", "Bash", "go test", duration=100, exit_code=0)
        _call(conn, ts + 1, "t", "claude-code", "/p/alpha", "Bash", "go test", duration=300)  # exit_code null passes
        _call(conn, ts, "t", "claude-code", "/p/alpha", "Bash", "cargo test", exit_code=101)  # exit code alone fails

        rows = {t["command"]: t for t in _board(db)["tests"]}
        assert rows["pytest test/"]["state"] == "Flaky"
        assert rows["pytest test/"]["runs"] == 2
        assert rows["pytest test/"]["failed"] == 1
        assert rows["pytest test/"]["median_ms"] == 4000
        assert rows["go test"]["state"] == "Passing"
        assert rows["go test"]["median_ms"] == 100
        assert rows["cargo test"]["state"] == "Failing"
        assert rows["cargo test"]["median_ms"] is None

    def test_a_row_names_the_runner_and_groups_one_test_run_from_several_folders(self, db):
        """Rows read "cd /Users/…" or "$env:PYTHONPATH='C:\\…" and the same run in two folders was two rows."""
        conn = db
        ts = NOW - DAY
        posix = "cd /home/dev/one && PYTHONPATH=src python -m pytest test/test_y.py -q"
        windows = ("Set-Location -LiteralPath 'C:\\work\\two'; $env:PYTHONPATH='C:\\work\\two\\src'; "
                   + "python -m pytest test\\test_y.py -q " + "-k " + "x" * 300)
        _call(conn, ts, "t", "claude-code", "/p/alpha", "Bash", posix, exit_code=0)
        _call(conn, ts + 1, "t", "claude-code", "/p/alpha", "Bash", posix, exit_code=1)
        _call(conn, ts + 2, "t", "claude-code", "/p/alpha", "powershell", windows.replace(" -k " + "x" * 300, ""), exit_code=0)
        _call(conn, ts + 3, "t", "claude-code", "/p/alpha", "Bash", windows, exit_code=0)

        rows = {t["command"]: t for t in _board(db)["tests"]}
        row = rows["python -m pytest test/test_y.py -q"]
        assert (row["runs"], row["failed"], row["command_lines"]) == (3, 1, 2)
        assert row["full_command"].startswith("Set-Location -LiteralPath")
        long = next(r for r in rows.values() if r["command"].endswith("…"))
        # Label and full command together carry no more text than a row did before.
        assert all(len(r["command"]) + len(r["full_command"]) <= 200 for r in rows.values())
        assert long["full_command"].startswith("Set-Location") and long["full_command"].endswith("…")

    def test_test_series(self, db):
        tests = _board(db)["series"]["tests"]
        assert sum(tests["passed"]) == 1
        assert sum(tests["failed"]) == 1


# ─── Secrets ──────────────────────────────────────────────────────


class TestMasking:
    @pytest.mark.parametrize(
        "secret",
        [
            "token=abcd1234secret",
            "api_key: abcd1234secret",
            "password=abcd1234secret",
            "sk-abcdefgh12345678",
            "ghp_abcdefgh12345678",
            "AKIAABCDEFGHIJKLMNOP",
            "Authorization: Bearer abcd1234secret",
            "https://user:abcd1234secret@example.com/x",
            "eyJhbGciOiJI.eyJzdWIiOiIx.abcd1234sig",
        ],
    )
    def test_mask(self, secret):
        masked = mask_secrets(f"before {secret} after")
        assert "before" in masked and "after" in masked
        assert "abcd1234" not in masked
        assert "abcdefgh1234" not in masked
        assert "ABCDEFGHIJ" not in masked
        assert "<redacted>" in masked

    def test_plain_text_is_unchanged(self):
        assert mask_secrets("edit src/token_count.py") == "edit src/token_count.py"
        assert mask_secrets(None) == ""

    def test_target_on_every_route_is_masked(self, db):
        conn = db
        ts = NOW - 300
        _call(conn, ts, "leak", "claude-code", "/p/alpha", "Bash", "curl -H 'token=abcd1234secret' x", confirm="pending", is_error=1, result_summary="bad token=abcd1234secret")
        _request(conn, ts, "leak", "claude-code", "/p/alpha", SONNET, i=1)

        board_text = json.dumps(_board(db))
        assert "abcd1234secret" not in board_text
        _status, detail = agent_detail(db, "leak", None, NOW)
        assert "abcd1234secret" not in json.dumps(detail)
        _status, tool = tool_detail(db, "Bash", NOW)
        assert "abcd1234secret" not in json.dumps(tool)
        key = next(e["key"] for e in _board(db)["errors"] if "leak" not in e["key"] and "bad" in e["key"])
        _status, err = error_detail(db, key, NOW)
        assert err["items"]
        assert "abcd1234secret" not in json.dumps(err)

    def test_diff_is_masked(self, db):
        _status, detail = file_detail(db, "/p/alpha/src/a.py", NOW)
        text = json.dumps(detail)
        assert "oldsecretvalue" not in text
        assert "newsecretvalue" not in text

    def test_prompt_route_is_masked(self, db):
        _status, detail = prompt_detail(db, NOW - 2 * DAY + 5, "done", NOW)
        assert "abcd1234secret" not in detail["text"]
        assert detail["text"].startswith("Fix the parser")


class TestCoverage:
    def _row(self, payload, key):
        return next(r for r in payload["coverage"]["rows"] if r["key"] == key)

    def test_downgrades_to_no_data_when_no_row_exists(self, db):
        row = self._row(_board(db), "tool_calls")
        assert row["cells"]["claude-code"]["state"] == "Exact"
        assert row["cells"]["copilot-cli"]["state"] == "No data"

    def test_static_states_stay(self, db):
        payload = _board(db)
        assert self._row(payload, "cache_write")["cells"]["copilot-vscode"]["state"] == "Not reported"
        assert self._row(payload, "input")["cells"]["copilot365"]["state"] == "Not reported"
        assert self._row(payload, "cost")["cells"]["claude-code"]["state"] == "Estimate"
        assert self._row(payload, "cache_read")["cells"]["copilot-vscode"]["state"] == "No data"

    def test_needs_hooks_turns_exact_with_rows(self):
        rows = coverage_rows({"claude-code": {"prompt_text", "prompts"}}, ["claude-code"])
        cell = next(r for r in rows if r["key"] == "prompt_text")["cells"]["claude-code"]
        assert cell["state"] == "Exact"
        none = coverage_rows({}, ["claude-code"])
        assert next(r for r in none if r["key"] == "prompt_text")["cells"]["claude-code"]["state"] == "Needs hooks"

    def test_file_changes_without_lines(self):
        rows = coverage_rows({"claude-code": {"file_writes"}}, ["claude-code"])
        assert next(r for r in rows if r["key"] == "file_changes")["cells"]["claude-code"]["state"] == "No line counts"

    def test_every_cell_has_a_known_state_and_reason(self, db):
        allowed = {
            "Exact",
            "Partial",
            "Estimate",
            "Needs hooks",
            "Not reported",
            "Not checked",
            "Totals only",
            "No line counts",
            "No data",
        }
        for row in _board(db)["coverage"]["rows"]:
            for cell in row["cells"].values():
                assert cell["state"] in allowed
                assert cell["why"]

    def test_a_tool_outside_the_table_is_not_checked(self):
        rows = coverage_rows({"aider": {"requests"}}, ["aider"])
        assert rows[0]["cells"]["aider"]["state"] == "Not checked"

    def test_covers_all_survey_rows(self):
        assert len(board_projection._COVERAGE_TABLE) == 27
        assert all(len(row[3]) == len(board_projection._COVERAGE_TOOLS) for row in board_projection._COVERAGE_TABLE)


# ─── Detail routes ────────────────────────────────────────────────


# The store queries of one agent detail of "done" (claude-code: tool calls, confirmations, prompts, two failed
# calls, none pending), by view: the session's own reads are one query (session.bundle).
EXPECTED_DETAIL_READS: dict[str, int] = {
    # The agent's session, then the first activity of the session: the window of the reads after it.
    "agents.resolve": 1, "sessions.first_activity": 1,
    "session.bundle": 1,
    # Reads that need the session's row (its tool, project and files) from the bundle.
    "files.artifacts": 1, "files.session_inventory": 1, "sessions.runs": 1,
}
# The reads the bundle of "done" holds, by view. None is pending, so the pending calls are not read.
EXPECTED_DETAIL_READ_AHEAD: dict[str, int] = {
    "board.agents": 1, "board.sessions": 1, "checkpoints.session": 1, "events.lm_usage": 1, "files.changes": 1,
    "memory.changes": 1, "prompts.series": 1, "prompts.titles": 1, "prompts.turns": 1, "requests.cells": 1,
    "requests.errors": 1, "requests.models": 1, "sequence.context": 1, "sequence.otel": 1,
    "sessions.commit_counts": 1, "sessions.commits": 1, "sessions.config": 1, "sessions.lookup": 1,
    # The whole-session counts of the lists that stop at 200 rows.
    "sessions.detail_counts": 1,
    "skills.agents": 1, "tools.activity": 1,
    # The session's call stream, which its loops come from (_Board._load_own_loops): not its test runs, failures and
    # confirmation counts, which only the board's sections show.
    "tools.activity_rows": 1,
    "tools.agent_totals": 1,
    # The call list, and the agent's test runs and failures of every time (a call stamped after the open too).
    "tools.detail": 3,
    "tools.totals": 1,
    # The session's usage rows with and without requests.
    "usage.sessions": 2,
}


class TestDetailParts:
    """The drawer reads its header and each tab's part when the tab opens, so a tab waits only for its own reads.
    A Claude Code session of 31,000 calls took 42 s to open any tab: every tab waited for every tab's reads."""

    @pytest.mark.parametrize("agent", ["done", "sub-1", "vsc", "looper"])
    @pytest.mark.parametrize("part", sorted(set(session_details.DETAIL_PARTS) - {"counts"}))
    def test_a_part_holds_its_fields_as_the_whole_detail_has_them(self, db, agent, part):
        status, whole = agent_detail(db, agent, None, NOW)
        assert status == 200
        status, piece = agent_detail(db, agent, None, NOW, part=part)
        assert status == 200
        record = set(whole) - session_details.DETAIL_FIELDS - {"pages"}
        fields = (session_details.DETAIL_PARTS[part] - {"record"}) | (
            record if "record" in session_details.DETAIL_PARTS[part] else set())
        # A part with a list that stops at its first rows has the continuation of that list, as the whole detail.
        paged = fields & set(session_details.PAGED_LISTS)
        assert set(piece) == fields | ({"pages"} if paged else set())
        if paged:
            assert piece["pages"] == {name: whole["pages"][name] for name in paged}
        for name, value in piece.items():
            if name == "pages":
                continue
            if name == "tool_calls" and "agent" not in session_details.DETAIL_PARTS[part]:
                # Without the board a call's agent has its address, not its name; the Context tab shows neither.
                assert [{**c, "agent": None} for c in value] == [{**c, "agent": None} for c in whole[name]]
                continue
            assert value == whole[name], name

    def test_overview_counts_the_artifacts_and_commits_as_their_tabs_do(self, db):
        """Outputs said Artifacts and Commits "Not available" until the tab counts arrived (138 and 20 in f2cf44a6): the
        Overview part counts them itself, as the Artifacts and Commits tabs count them. A worktree's commit, recorded
        under two projects, is one."""
        for sha, project in (("a" * 40, "/p/alpha"), ("a" * 40, "/p/alpha-wt"), ("b" * 40, "/p/alpha")):
            db.insert("session_commits", session_id="done", sha=sha, ts=NOW - DAY, subject="Fix", project=project)
        _insert(db, "file_write_events", ts=NOW - DAY, session_id="done", path="/tmp/report.txt", dedup_key="w-out")
        whole = agent_detail(db, "done", None, NOW)[1]
        status, piece = agent_detail(db, "done", None, NOW, part="overview")
        assert status == 200
        assert piece["artifacts_count"] == whole["artifacts_total"] >= 1
        assert piece["git"]["commits_in_session"] == len(whole["commits"]) == 2
        assert agent_detail(db, "sub-1", None, NOW, part="overview")[1]["artifacts_count"] is None

    def test_every_part_the_dashboard_asks_for_exists(self):
        # A part the UI names and the server lacks is a 400; a tab with no part read nothing (the OTel tab).
        import re
        from pathlib import Path

        ui = Path(session_details.__file__).parent / "ui" / "src"
        asked = set()
        for path in ui.rglob("*.ts*"):
            code = path.read_text(encoding="utf-8")
            # The parts of the agent detail route; other routes take a part of their own.
            asked |= set(re.findall(r"/api/board/agent', \{[^}]*\bpart: '(\w+)'", code))
            asked |= set(re.findall(r"agentPath\(props, '', \{[^}]*\bpart: '(\w+)'", code))
            if block := re.search(r"export const DETAIL_PART[^=]*= \{([^}]*)\}", code):
                asked |= set(re.findall(r"\w+: '(\w+)'", block.group(1)))
        assert {"header", "counts", "memory", "otel", "loaded"} <= asked
        assert asked <= set(session_details.DETAIL_PARTS), sorted(asked - set(session_details.DETAIL_PARTS))

    def test_a_tab_without_board_fields_reads_none_of_the_board(self, db, monkeypatch):
        given: list[str] = []
        read_ahead = session_details.read_ahead

        def ahead(history, parts):
            given.extend(view for view, _params in parts)
            return read_ahead(history, parts)

        monkeypatch.setattr(session_details, "read_ahead", ahead)
        assert agent_detail(db, "done", None, NOW, part="turns")[0] == 200
        assert given == ["prompts.turns", "sessions.detail_counts"]
        given.clear()
        assert agent_detail(db, "done", None, NOW, part="changes")[0] == 200
        assert sorted(given) == ["files.changes", "memory.changes", "sessions.detail_counts", "tools.detail"]
        given.clear()
        assert agent_detail(db, "done", None, NOW, part="memory")[0] == 200
        assert given == ["memory.changes"]

    def test_the_counts_part_gives_the_numbers_of_the_tabs(self, db):
        whole = agent_detail(db, "done", None, NOW)[1]
        status, counts = agent_detail(db, "done", None, NOW, part="counts")
        assert status == 200 and set(counts) == {"counts"}
        assert counts["counts"] == session_details.detail_counts(whole)
        assert counts["counts"]["turns"] == len(whole["turns"]) == whole["totals"]["turns"]
        assert counts["counts"]["errors"] == whole["totals"]["tool_failures"] + whole["totals"]["request_errors"]

    def test_the_counts_part_reads_no_list_only_to_count_it(self, db, monkeypatch):
        """The turns and failures are counted by sessions.detail_counts: on a session of 36,000 calls the counts
        part read three 200-row lists (turns, failed calls, failed requests) only to count them."""
        given: list[tuple[str, dict]] = []
        read_ahead = session_details.read_ahead

        def ahead(history, parts):
            given.extend(parts)
            return read_ahead(history, parts)

        monkeypatch.setattr(session_details, "read_ahead", ahead)
        assert agent_detail(db, "done", None, NOW, part="counts")[0] == 200
        views = [view for view, _params in given]
        assert "prompts.turns" not in views and "requests.errors" not in views
        assert not [p for view, p in given if view == "tools.detail" and p.get("query_mode") == "errors"]
        assert "sessions.detail_counts" in views

    def test_the_parts_of_one_open_read_the_first_activity_once(self, db, monkeypatch):
        """Each part that shows the board needs the session's first activity: one open read it six times."""
        reads: list[dict] = []
        reader = session_details.HistoryScope.local(db).reader
        original = type(reader).read

        def counting(self, view, params):
            if view == "sessions.first_activity":
                reads.append(dict(params))
            return original(self, view, params)

        monkeypatch.setattr(type(reader), "read", counting)
        monkeypatch.setattr(session_details, "_first_reads", {})
        for part in ("header", "overview", "errors", "processes"):
            assert agent_detail(db, "done", None, NOW, part=part)[0] == 200
        assert len(reads) == 1, reads

    def test_a_first_activity_is_read_again_past_one_open(self, db, monkeypatch):
        reads: list[str] = []
        reader = session_details.HistoryScope.local(db).reader
        original = type(reader).read

        def counting(self, view, params):
            if view == "sessions.first_activity":
                reads.append(view)
            return original(self, view, params)

        clock = [1000.0]
        monkeypatch.setattr(type(reader), "read", counting)
        monkeypatch.setattr(session_details, "_first_reads", {})
        monkeypatch.setattr(session_details.time, "monotonic", lambda: clock[0])
        agent_detail(db, "done", None, NOW, part="header")
        clock[0] += session_details.VISIT_S + 1
        agent_detail(db, "done", None, NOW, part="header")
        assert len(reads) == 2

    def test_the_turns_part_reads_the_page_before_a_turn(self, db):
        whole = agent_detail(db, "done", None, NOW, part="turns")[1]["turns"]
        assert len(whole) >= 2
        newest = whole[0]["ts"]
        status, older = agent_detail(db, "done", None, NOW, part="turns", turns_before=newest)
        assert status == 200 and older["turns"] == whole[1:]

    def test_an_unknown_part_is_refused(self, db):
        assert agent_detail(db, "done", None, NOW, part="everything") == (400, {"error": "Unknown detail part: everything"})

    def test_the_header_reads_the_agent_s_own_row_only(self, db, monkeypatch):
        """The header, and every part that shows no other agent of the session, reads the agent's own title and its
        subagents' states, not every subagent's first prompt and spawning call. The loops come from the session's
        call stream, so the test runs, the failures and the confirmation counts are not read. A Claude Code session
        of 31,000 calls and 722 subagents took 11 s to read its header; those reads were 7 s of it."""
        reader = db.history_store.reader
        given: list[tuple[str, str | None]] = []
        read_ahead = session_details.read_ahead

        def ahead(history, parts):
            given.extend((view, params.get("kind_filter")) for view, params in parts)
            return read_ahead(history, parts)

        monkeypatch.setattr(session_details, "read_ahead", ahead)
        for part in ("header", "processes", "errors"):
            given.clear()
            before = {row["view"]: row["queries"] for row in reader.view_timings()}
            assert agent_detail(db, "done", None, NOW, part=part)[0] == 200
            reads = {row["view"]: row["queries"] - before.get(row["view"], 0) for row in reader.view_timings()}
            assert {view: n for view, n in reads.items() if n} == {
                "agents.resolve": 1, "sessions.first_activity": 1, "session.bundle": 1}, part
            board = sorted(read for read in given if read[0] not in ("tools.detail", "tools.totals", "requests.errors",
                                                                     "sequence.otel", "events.lm_usage",
                                                                     "sessions.detail_counts"))
            assert board == [
                ("board.agent_states", None), ("board.sessions", None), ("prompts.agent_title", None),
                ("prompts.series", None), ("requests.cells", None), ("tools.activity", None),
                ("tools.activity_rows", "loops"), ("tools.agent_totals", None),
                ("usage.sessions", None), ("usage.sessions", None)], part
        # A subagent's row names it by its spawning call and its newest call's target: it reads board.agents.
        given.clear()
        assert agent_detail(db, "sub-1", None, NOW, part="header")[0] == 200
        assert ("board.agents", None) in given and ("prompts.agent_title", None) in given
        # A part that shows the subagents, or names the agent of each call, reads them all.
        for part in ("team", "tools"):
            given.clear()
            assert agent_detail(db, "done", None, NOW, part=part)[0] == 200
            assert ("board.agents", None) in given and ("prompts.titles", None) in given, part

    @pytest.mark.parametrize("sid", ["done", "looper", "waiter", "vsc", "usage"])
    def test_a_session_s_own_loops_are_the_board_s(self, db, sid):
        """The detail finds a session's loops from its call stream alone (_Board._load_own_loops); the board searches
        the sessions its test runs and failures name. Both give the same loops, statuses and rows, here with a test
        run that fails by its exit code alone after each edit, and permission rows that fail."""
        t = NOW - 2 * DAY + 100
        for k in range(3):
            _call(db, t + 3 * k, "done", "claude-code", "/p/alpha", "Edit", "src/a.py", duration=50)
            _call(db, t + 3 * k + 1, "done", "claude-code", "/p/alpha", "Bash", "pytest test/x", exit_code=1)
            _call(db, t + 3 * k + 2, "done", "claude-code", "/p/alpha", "permission:shell", "pytest test/x", is_error=1,
                  confirm="denied")
        history = HistoryScope.local(db)
        filters = session_details._session_filters(history, sid, NOW)
        boards = []
        for own in (False, True):
            board = board_projection._Board(None, filters, NOW, None, only_session=sid, history=history)
            board.use_facts_when_needed(lambda: {})
            boards.append(board.load(own_loops=own))
        old, new = boards
        assert new.loops == old.loops
        assert (new.status, new.sub_status, new.sub_lifecycle) == (old.status, old.sub_status, old.sub_lifecycle)

        def rows(board):
            return [board._agent_row(sid, a, "", [0] * board_filters.SPARK_POINTS)
                    for a in sorted(board.agents_by_root.get(sid, ()))]

        assert rows(new) == rows(old)
        assert bool(new.loops) == (sid in ("done", "looper"))

    def test_a_session_whose_calls_a_rule_let_through_reports_confirmations(self, kusto_store):
        """A call a rule let through has the confirmation "auto": its session's tool reports confirmations, so the
        row counts 0 asked, not unknown. The detail knows it from the call totals (a person asked), else from a call of
        its stream (an edit, a failure), else from the confirmation counts, which it then reads on their own."""
        store = kusto_store
        reader = store.history_store.reader
        for sid, name in (("auto-edit", "Edit"), ("auto-read", "Read")):
            _request(store, NOW - DAY, sid, "claude-code", "/p", SONNET, i=1)
            _prompt(store, NOW - DAY, sid, "claude-code", "/p", text="Go")
            # The stream holds the first call of each agent: a call before it keeps the read out of the stream.
            _call(store, NOW - DAY + 1, sid, "claude-code", "/p", "Glob", "*.py")
            _call(store, NOW - DAY + 2, sid, "claude-code", "/p", name, "a.py", confirm="auto")
        for sid, counts_read in (("auto-edit", 0), ("auto-read", 1)):
            board_projection._facts_memo.clear()
            before = {row["view"]: row["queries"] for row in reader.view_timings()}
            row = agent_detail(store, sid, None, NOW, part="header")[1]["agent"]
            reads = {row["view"]: row["queries"] - before.get(row["view"], 0) for row in reader.view_timings()}
            assert (row["confirms_asked"], row["confirms_denied"]) == (0, 0)
            assert (_agent(_board(store), sid)["confirms_asked"], _agent(_board(store), sid)["confirms_denied"]) == (0, 0)
            assert reads.get("tools.confirm_counts", 0) == counts_read, sid
            assert not reads.get("board.activity_facts"), sid


class TestDetails:
    def test_agent(self, db):
        status, d = agent_detail(db, "done", None, NOW)
        assert status == 200
        assert d["agent"]["id"] == "done"
        assert d["agent"]["input"] == 310
        assert [s["id"] for s in d["subagents"]] == ["done/sub-1"]
        assert {m["model"]: m["msgs"] for m in d["by_model"]} == {SONNET: 3, HAIKU: 1}
        assert d["process"] == {"cpu_percent": None, "mem_mb": None, "pids": [], "started_at": NOW - 2 * DAY}
        assert len(d["turns"]) == 2
        newest = d["turns"][0]
        assert newest["text"] == "Now add a test"
        assert newest["model"] == SONNET
        assert (newest["input"], newest["output"], newest["cache_read"]) == (110, 55, 800)
        assert newest["reply_ms"] == 3500
        assert newest["tools"] == 3
        assert len(d["tool_calls"]) == 5
        assert d["files"] == [{"path": "/p/alpha/src/a.py", "lines_added": 2, "lines_removed": 1, "edits": 1}]
        assert [t["passed"] for t in d["tests"]] == [False, True]
        assert d["loop"] is None
        assert {e["key"] for e in d["errors"]} == {"tool:Bash:", "tool:mcp__db__query:Timeout after #s"}

    def test_tool_calls_carry_the_agent_that_made_them(self, db):
        """A main agent's call list holds its subagents' calls: each row names its agent, so the list is not ambiguous."""
        _status, d = agent_detail(db, "done", None, NOW)
        by_agent = {}
        for call in d["tool_calls"]:
            by_agent.setdefault((call["agent_id"], call["agent"]), []).append(call["name"])
        sub = d["subagents"][0]
        assert {key: len(names) for key, names in by_agent.items()} == {("done", "Main agent"): 3, (sub["id"], sub["title"]): 2}
        assert all(call["agent"] for call in d["tool_calls"])
        _status, own = agent_detail(db, "sub-1", None, NOW)
        assert {call["agent_id"] for call in own["tool_calls"]} == {"done/sub-1"}

    def test_subagent(self, db):
        status, d = agent_detail(db, "sub-1", None, NOW)
        assert status == 200
        assert d["agent"]["parent_id"] == "done"
        assert d["agent"]["input"] == 10
        assert d["subagents"] == []
        assert len(d["tool_calls"]) == 2
        assert list(m["model"] for m in d["by_model"]) == [HAIKU]

    def test_one_open_reads_each_view_it_shows_once(self, db, monkeypatch):
        """The store queries of one agent detail, by view, and the reads its one query of the session holds. A query
        costs the cluster a fixed share however few rows it returns, and a read in the bundle costs it whether the
        open uses the answer or not: a read of the whole store (board.activity_facts) for a session whose own rows
        show calls, confirmations and prompts, a read of a kind of call the session's totals count none of (its
        pending calls), or a part no view of the open uses, slows every open."""
        reader = db.history_store.reader
        given, used = [], set()
        read_ahead, answered = session_details.read_ahead, session_bundle.AnsweredReader.read

        def ahead(history, parts):
            given.extend((view, session_bundle._key(view, params)) for view, params in parts)
            return read_ahead(history, parts)

        def read(self, view, params):
            if session_bundle._key(view, dict(params)) in self._answers:
                used.add(session_bundle._key(view, dict(params)))
            return answered(self, view, params)

        monkeypatch.setattr(session_details, "read_ahead", ahead)
        monkeypatch.setattr(session_bundle.AnsweredReader, "read", read)
        before = {row["view"]: row["queries"] for row in reader.view_timings()}
        assert agent_detail(db, "done", None, NOW)[0] == 200
        reads = {row["view"]: row["queries"] - before.get(row["view"], 0) for row in reader.view_timings()}
        assert {view: n for view, n in reads.items() if n} == EXPECTED_DETAIL_READS
        # The one query holds these reads; a part costs the cluster whether the open uses it or not.
        assert dict(Counter(view for view, _key in given)) == EXPECTED_DETAIL_READ_AHEAD
        # Every part is used, but the session's usage rows with requests: the AI credits of a Copilot session
        # (``_session_credits``). "done" is a Claude Code session; the tool is known only after the bundle.
        assert [view for view, key in given if key not in used] == ["usage.sessions"]

    @pytest.mark.parametrize("agent", ["done", "sub-1", "vsc", "usage", "looper", "waiter"])
    def test_the_reads_ahead_answer_as_each_read_alone(self, db, agent):
        """One open reads its session's views in one query (KustoReader.read_many), which reads each current view
        once, of the session's rows only. Each part must answer what its view answers alone: the same rows, the
        same truncation and the same page cursor."""
        history = HistoryScope.local(db)
        sid, bare = session_details._resolve_agent(history, agent)
        root = session_details._agent_key(sid, bare) == sid
        requested = "" if root else history.split(bare)[1]
        filters = session_details._session_filters(history, sid, NOW)
        parts = session_details._reads_ahead(history, sid, bare, root, requested, filters)
        together = history.reader.read_many(parts, set().union(*(sessions_of(params) for _view, params in parts)))
        alone = [history.reader.read(view, params) for view, params in parts]
        assert [(view, answer) for (view, _p), answer in zip(parts, together, strict=True)] == [
            (view, answer) for (view, _p), answer in zip(parts, alone, strict=True)]

    @pytest.mark.parametrize("agent", ["done", "sub-1", "vsc", "usage", "looper", "waiter"])
    def test_the_detail_read_ahead_is_the_detail_read_view_by_view(self, db, agent, monkeypatch):
        """The detail read ahead in one query is the detail read view by view, for a main agent, a subagent, a
        session with usage only, one with a loop and one waiting on a confirmation."""
        ahead = agent_detail(db, agent, None, NOW)
        board_projection._facts_memo.clear()
        monkeypatch.setattr(session_details, "read_ahead", lambda history, _parts: history)
        assert agent_detail(db, agent, None, NOW) == ahead

    def test_a_call_stamped_after_the_open_is_a_test_run_and_a_failure_of_the_detail(self, db):
        """The detail's test runs and failed calls are every call of the agent (tools.detail), not the board's
        call rows, which end 60 s after the open: a call stamped later (the clock of its node ahead) is listed."""
        _call(db, NOW + 600, "done", "claude-code", "/p/alpha", "Bash", "pytest test/late", is_error=1, exit_code=1,
              result_summary="late failure", is_test_run=True, failed=True)
        d = agent_detail(db, "done", None, NOW)[1]
        assert [t["ts"] for t in d["tests"] if t["command"] == "pytest test/late"] == [NOW + 600]
        assert [e["ts"] for e in d["errors"] if e["detail"] == "late failure"] == [NOW + 600]

    @pytest.mark.parametrize("agent", ["done", "sub-1", "vsc", "usage", "looper", "waiter"])
    def test_the_detail_row_has_the_null_rules_of_the_board_row(self, db, agent):
        """The detail decides from the session's own rows which kinds of rows its tool reports, and reads the
        store's facts only when they do not decide it: its row has the board's values, a 0 or a null alike."""
        board_row = _agent(_board(db, since=NOW - 30 * DAY, until=NOW + 60), "done/sub-1" if agent == "sub-1" else agent)
        board_projection._facts_memo.clear()
        detail_row = agent_detail(db, agent, None, NOW)[1]["agent"]
        fields = ("tool_calls", "failures", "confirms_asked", "confirms_denied", "pending", "status", "msgs")
        assert {k: detail_row[k] for k in fields} == {k: board_row[k] for k in fields}

    def test_agent_loop(self, db):
        _status, d = agent_detail(db, "looper", None, NOW)
        assert d["loop"]["repeats"] == 3
        assert d["loop"]["at_end"] is True

    def test_agent_fallback(self, db):
        status, d = agent_detail(db, "usage", None, NOW)
        assert status == 200
        assert d["by_model"][0]["estimated"] is True
        assert d["by_model"][0]["input"] == 300

    def test_agent_unknown(self, db):
        assert agent_detail(db, "nobody", None, NOW)[0] == 404

    def test_tool(self, db):
        status, d = tool_detail(db, "Edit", NOW)
        assert status == 200
        assert d["calls"][0]["target"] == "src/a.py"
        assert d["calls"][0]["confirm"] == "auto"
        assert d["calls"][0]["failed"] is False
        assert d["calls"][0]["title"].startswith("Fix the parser")

    def test_tool_row_limit(self, db):
        conn = db
        for k in range(205):
            _call(conn, NOW - 500 + k, "many", "claude-code", "/p/alpha", "Many")

        assert len(tool_detail(db, "Many", NOW)[1]["calls"]) == 200

    def test_error_tool_and_api(self, db):
        _status, d = error_detail(db, "tool:Bash:No such file #", NOW)
        assert len(d["items"]) == 3
        assert d["items"][0]["agent_id"] == "looper"
        assert d["items"][0]["detail"] == "No such file 12"
        _status, d = error_detail(db, "api:rate_limit:429", NOW)
        assert len(d["items"]) == 1
        assert d["items"][0]["agent_id"] == "vsc"
        assert error_detail(db, "junk", NOW)[0] == 400

    def test_an_error_group_is_named_by_the_group_and_its_failures_are_paged(self, db):
        """A group once opened as "tool:Bash:Exit code #" listing 200 of its 1,224 failures, with no way to the rest."""
        key = "tool:Bash:No such file #"
        whole = error_detail(db, key, NOW)[1]
        _status, page = error_detail(db, key, NOW, offset=1, limit=1)
        assert (page["label"], page["total"], page["offset"], page["truncated"]) == ("Bash: No such file N", 3, 1, False)
        assert page["items"] == whole["items"][1:2]
        assert error_detail(db, key, NOW, offset=3)[1]["items"] == []
        assert error_detail(db, "api:rate_limit:429", NOW)[1]["label"] == "API rate_limit 429"

    def test_file_diff_from_edit_input(self, db):
        status, d = file_detail(db, "/p/alpha/src/a.py", NOW)
        assert status == 200
        assert d["edits"][0]["lines_added"] == 2
        assert d["edits"][0]["agent_id"] == "done"
        kinds = [line["kind"] for line in d["diff"]]
        assert "add" in kinds and "del" in kinds and "same" in kinds
        assert {"kind": "add", "n": 3, "text": "c"} in d["diff"]

    def test_file_diff_from_history(self, db):
        conn = db
        _insert(conn, "file_history", path="/h.py", ts=1.0, content="a\nb\n")
        _insert(conn, "file_history", path="/h.py", ts=2.0, content="a\nc\n")

        diff = file_detail(db, "/h.py", NOW)[1]["diff"]
        assert {"kind": "del", "n": 2, "text": "b"} in diff
        assert {"kind": "add", "n": 2, "text": "c"} in diff

    def test_file_without_stored_text_has_null_diff(self, db):
        conn = db
        _insert(conn, "file_write_events", ts=NOW, session_id="done", path="/nothing.py", tool="claude-code")

        assert file_detail(db, "/nothing.py", NOW)[1]["diff"] is None

    def test_prompt(self, db):
        status, d = prompt_detail(db, NOW - 2 * DAY + 25, "done", NOW)
        assert status == 200
        assert d["text"] == "Now add a test"
        assert d["project"] == "/p/alpha"
        assert (d["input"], d["output"], d["cache_read"]) == (110, 55, 800)
        assert d["reply_ms"] == 3500
        assert d["tool_calls"] == 3
        assert prompt_detail(db, 1.0, "done", NOW)[0] == 404


# ─── Actions ──────────────────────────────────────────────────────


class TestActions:
    @pytest.mark.parametrize("confirm", [None, False, "true", 1])
    def test_needs_confirm_true(self, db, monkeypatch, confirm):
        ran = []
        monkeypatch.setattr(board_actions, "_run_cli", lambda *a: ran.append(a))
        status, payload = run_action(db, "/", {"action": "hooks-repair", "confirm": confirm})
        assert status == 400
        assert "confirm" in payload["error"]
        assert ran == []

    def test_unknown_action(self, db):
        assert run_action(db, "/", {"action": "rm-rf", "confirm": True})[0] == 400
        assert run_action(db, "/", ["x"])[0] == 400

    @pytest.mark.parametrize(
        ("action", "argv"),
        [
            ("hooks-repair", ("hooks", "repair")),
            ("otel-enable", ("otel", "enable", "--port", "8610")),
        ],
    )
    def test_cli_actions_call_the_cli_command(self, db, monkeypatch, action, argv):
        ran = []
        monkeypatch.setattr(board_actions, "_run_cli", lambda *a: ran.append(a) or {"ok": True, "exit_code": 0, "output": ""})
        status, payload = run_action(db, "/", {"action": action, "confirm": True}, 8610)
        assert status == 200
        assert payload["ok"] is True
        assert ran == [argv]

    def test_cli_failure_is_an_error_status(self, db, monkeypatch):
        monkeypatch.setattr(board_actions, "_run_cli", lambda *a: {"ok": False, "exit_code": 1, "output": "bad"})
        assert run_action(db, "/", {"action": "hooks-repair", "confirm": True})[0] == 500

    def test_cli_runs_this_interpreter_without_a_shell(self, monkeypatch):
        seen = {}

        def fake_run(argv, **kw):
            seen["argv"] = argv
            seen["kw"] = kw
            return SimpleNamespace(returncode=0, stdout="token=abcd1234secret", stderr="")

        monkeypatch.setattr(board_actions.subprocess, "run", fake_run)
        result = board_actions._run_cli("hooks", "repair")
        assert seen["argv"][0] == board_actions.sys.executable
        assert seen["argv"][-2:] == ["hooks", "repair"]
        assert "shell" not in seen["kw"]
        assert "abcd1234secret" not in result["output"]

    def test_baseline_update_calls_the_audit_with_update(self, db, monkeypatch, tmp_path):
        seen = {}

        def fake_audit(project, tool=None, *, update_baseline=False, **kw):
            seen.update(project=project, tool=tool, update=update_baseline)
            return {"baseline_updated": update_baseline}

        monkeypatch.setattr("aictl.context_audit.run_audit", fake_audit)
        status, payload = run_action(db, tmp_path, {"action": "baseline-update", "confirm": True, "args": {"project": str(tmp_path)}})
        assert status == 200
        assert seen == {"project": str(tmp_path), "tool": None, "update": True}
        assert payload["baseline_updated"] is True

    def test_baseline_update_ignores_a_path_that_is_not_a_folder(self, db, monkeypatch, tmp_path):
        seen = {}
        monkeypatch.setattr(
            "aictl.context_audit.run_audit",
            lambda project, tool=None, *, update_baseline=False, **kw: seen.update(project=project) or {},
        )
        run_action(db, tmp_path, {"action": "baseline-update", "confirm": True, "args": {"project": "\\\\host\\share"}})
        assert seen["project"] == tmp_path

    def test_db_compact_reports_retention_without_compaction(self, dashboard_store, monkeypatch):
        calls = []
        monkeypatch.setattr(dashboard_store, "compact", lambda: calls.append(1) or {"events_deleted": 2}, raising=False)
        status, payload = run_action(dashboard_store, "/", {"action": "db-compact", "confirm": True})
        assert status == 400
        assert "retention policies replace local compaction" in payload["error"]
        assert calls == []

    def test_action_is_audited(self, dashboard_store, monkeypatch):
        run_action(dashboard_store, "/", {"action": "db-compact", "confirm": True})
        kinds = [r["kind"] for r in dashboard_store.history_store.writer.facts.rows["events"]]
        assert "action:db_compact" in kinds


# ─── HTTP layer ───────────────────────────────────────────────────


@pytest.fixture()
def server(db):
    from aictl.dashboard.models import DashboardSnapshot
    from aictl.dashboard.web_server import _DashboardHandler, _DashboardHTTPServer
    from aictl.orchestrator import AllowedPaths, SnapshotStore

    store = SnapshotStore(db=db, history_store=db.history_store)
    store.update(DashboardSnapshot(timestamp=NOW, root="/tmp", tools=[]))
    srv = _DashboardHTTPServer(("127.0.0.1", 0), _DashboardHandler, store, AllowedPaths(), Path("/tmp"))
    thread = threading.Thread(target=srv.serve_forever, daemon=True)
    thread.start()
    yield f"http://127.0.0.1:{srv.server_address[1]}"
    srv.shutdown()


def _http(url, data=None, headers=None):
    request = urllib.request.Request(url, data=data, headers=headers or {}, method="POST" if data is not None else "GET")
    try:
        with urllib.request.urlopen(request, timeout=10) as response:
            return response.status, response.read(), dict(response.headers)
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read(), dict(exc.headers)


class TestHttp:
    def test_board_contract_keys(self, server):
        from test_contract import validate_detail

        path = "/api/history/board"
        since = NOW - 7 * DAY
        status, body, _ = _http(f"{server}{path}?since={since}&until={NOW}&view=charts")
        assert status == 200, body
        payload = json.loads(body)
        validate_detail(path, payload)
        assert set(payload) == {"node_scope", "range", "series"}
        assert payload["node_scope"] == {"kind": "local", "node_id": None}
        assert payload["range"]["bucket_starts"][0] == since
        assert len(payload["series"]["tokens"]["input"]) == len(payload["range"]["bucket_starts"])

    def test_gzip_and_etag(self, server):
        url = f"{server}/api/history/board?since={NOW - 7 * DAY}&until={NOW}&view=charts"
        status, body, headers = _http(url, headers={"Accept-Encoding": "gzip"})
        assert status == 200, body
        assert headers["Content-Encoding"] == "gzip"
        json.loads(gzip.decompress(body))
        repeat, _, _ = _http(url, headers={"Accept-Encoding": "gzip", "If-None-Match": headers["ETag"]})
        assert repeat == 304

    def test_query_filters(self, server):
        url = f"{server}/api/history/board?since={NOW - 7 * DAY}&until={NOW}&view=charts"
        all_status, all_body, _ = _http(url)
        status, body, _ = _http(url + "&tool=copilot-vscode,codex-cli")
        assert status == all_status == 200, (body, all_body)
        assert 0 < sum(json.loads(body)["series"]["tokens"]["input"]) < sum(
            json.loads(all_body)["series"]["tokens"]["input"]
        )

    def test_bad_query_is_400(self, server):
        status, body, _ = _http(f"{server}/api/history/board?status=nope")
        assert status == 400
        assert "status" in json.loads(body)["error"]

    @pytest.mark.parametrize(
        ("path", "code"),
        [
            ("/api/board/agent?id=done", 200),
            ("/api/board/agent", 400),
            ("/api/board/agent?id=nobody", 404),
            ("/api/board/tool?name=Bash", 200),
            ("/api/board/error?key=api:rate_limit:429", 200),
            ("/api/board/file?path=/p/alpha/src/a.py", 200),
            ("/api/board/prompt", 400),
            ("/api/board/nothing", 404),
        ],
    )
    def test_detail_routes(self, server, path, code):
        status, body, _ = _http(server + path)
        assert status == code, body

    def test_routes_answer_only_this_machine(self, server):
        for path in ("/api/history/board", "/api/board/agent?id=done"):
            assert _http(server + path, headers={"Host": "evil.example"})[0] == 403

    def test_action_without_confirm_is_refused(self, server):
        status, body, _ = _http(f"{server}/api/board/action", data=json.dumps({"action": "db-compact"}).encode())
        assert status == 400
        assert "confirm" in json.loads(body)["error"]

    def test_action_from_a_web_page_is_refused(self, server):
        status, _, _ = _http(
            f"{server}/api/board/action",
            data=json.dumps({"action": "db-compact", "confirm": True}).encode(),
            headers={"Origin": "https://evil.example"},
        )
        assert status == 403

    def test_action_addressed_to_another_name_is_refused(self, server):
        status, _, _ = _http(
            f"{server}/api/board/action",
            data=json.dumps({"action": "db-compact", "confirm": True}).encode(),
            headers={"Host": "evil.example"},
        )
        assert status == 403

    def test_action_bad_json(self, server):
        assert _http(f"{server}/api/board/action", data=b"not json")[0] == 400

def test_percentiles_of_a_large_set_use_a_sample_and_keep_thin_groups(db):
    ts = NOW - 3 * DAY
    for k in range(100):
        _request(db, ts + k, "wide", "claude-code", "/p/wide", SONNET, i=1, duration=float(k + 1))
    _request(db, ts, "rare", "claude-code", "/p/rare", "claude-opus-4-5", i=1, duration=7777.0)

    payload = _board(db)
    row = next(r for r in payload["latency"] if r["what"] == "Model reply")
    assert row["count"] == 7 + 100 + 1
    assert row["max_ms"] == 7777.0
    rare = next(m for m in payload["by_model"] if m["model"] == "claude-opus-4-5")
    assert rare["p95_ms"] == 7777.0
    assert next(p for p in payload["projects"] if p["project"] == "/p/rare")["p95_ms"] == 7777.0


# ─── Budget ───────────────────────────────────────────────────────


def seed_budget_store(
    db: SeededStore, now: float, rng: random.Random, sessions: int = 1000, requests: int = 100_000, days: int = 30
) -> dict:
    """Many sessions over some days, in tens of projects, with subagents and tool calls."""
    tools = ["claude-code", "copilot-cli", "copilot-vscode", "codex-cli"]
    models = [SONNET, HAIKU, GPT, "claude-opus-4-5"]
    names = ["Bash", "Read", "Edit", "Grep", "Write", "mcp__db__query", "Glob", "Task"]
    start = now - days * DAY
    per_session = requests // sessions
    request_rows = []
    call_rows = []
    prompt_rows = []
    session_rows = []
    agent_rows = []
    write_rows = []
    skill_rows = []
    for k in range(sessions):
        sid = f"00000000-0000-4000-8000-{k:012d}"
        tool = tools[k % len(tools)]
        project = f"/work/project-{k % 25}"
        begin = start + rng.random() * (days * DAY - 7200)
        session_rows.append((sid, tool, project, models[k % len(models)], begin, begin + 3600))
        subs = [f"{sid}-sub-{j}" for j in range(k % 4)]
        for agent in subs:
            agent_rows.append((agent, sid, tool, "Explore" if len(agent) % 2 else "Plan", 1, begin, begin + 60, 1))
        for r in range(per_session):
            ts = begin + r * 30 + rng.random()
            agent = subs[r % len(subs)] if subs and r % 3 == 0 else ""
            request_rows.append(
                (
                    ts,
                    sid,
                    agent,
                    tool,
                    project,
                    models[(k + r) % 2 if r % 7 else k % len(models)],
                    rng.randint(10, 3000),
                    rng.randint(10, 2000),
                    rng.randint(0, 50000),
                    rng.randint(0, 2000),
                    rng.random() * 8000,
                    rng.random() * 800,
                    1 if rng.random() < 0.005 else 0,
                    "t",
                )
            )
            if r % 2 == 0:
                name = names[r % len(names)]
                target = "pytest test/ -q" if r % 20 == 0 else f"src/mod_{r % 40}.py"
                call_rows.append(
                    (
                        ts + 1,
                        sid,
                        agent,
                        tool,
                        project,
                        "Bash" if r % 20 == 0 else name,
                        target,
                        1 if rng.random() < 0.02 else 0,
                        rng.random() * 2000,
                        "approved" if r % 10 == 0 else "",
                        rng.random() * 3000 if r % 10 == 0 else 0.0,
                        0 if r % 20 == 0 else None,
                        "failed with code 1",
                    )
                )
            if r % 12 == 0:
                prompt_rows.append((ts - 1, sid, "", tool, project, f"Work on task {r} in session {k}"))
            if r % 25 == 0:
                write_rows.append((ts + 2, sid, tool, "Edit", "edit", f"{project}/src/mod_{r % 40}.py", project, '{"lines_added":3,"lines_removed":1}'))
            if r % 50 == 0:
                skill_rows.append((ts + 3, sid, tool, project, f"skill-{r % 5}"))
    _insert_many(db, "sessions", "session_id tool project_path model started_at ended_at", session_rows)
    _insert_many(db, "agents", "agent_id session_id tool task is_sidechain started_at ended_at completed", agent_rows)
    _insert_many(db, "requests", "ts session_id agent_id tool project_path model input_tokens output_tokens "
                 "cache_read_tokens cache_creation_tokens duration_ms ttft_ms is_error source", request_rows)
    _insert_many(db, "tool_invocations", "ts session_id agent_id tool project_path tool_name target is_error duration_ms "
                 "confirm confirm_wait_ms exit_code result_summary", call_rows)
    _insert_many(db, "session_prompts", "ts session_id agent_id tool project_path text", prompt_rows)
    _insert_many(db, "file_write_events", "ts session_id tool tool_name operation path project_path detail", write_rows)
    _insert_many(db, "skill_uses", "ts session_id tool project_path name", skill_rows)
    snapshots = [
        (start + i * 600.0, 1000 + j, tools[j % len(tools)], rng.random() * 50, 100 + rng.random() * 500)
        for i in range(int(days * DAY / 600))
        for j in range(4)
    ]
    _insert_many(db, "process_snapshots", "ts pid tool cpu_percent memory_rss_mb", snapshots)
    return {
        "sessions": len(session_rows),
        "requests": len(request_rows),
        "tool_calls": len(call_rows),
        "prompts": len(prompt_rows),
        "subagents": len(agent_rows),
        "process_rows": len(snapshots),
    }


class TestBudget:
    def test_a_full_range_is_not_cut_short(self, db):
        """The longest range the board offers today does not limit what the API answers."""
        rng = compute_board(db, Filters(since=NOW - 30 * DAY, until=NOW), None, NOW)["range"]
        assert rng["since"] == pytest.approx(NOW - 30 * DAY)

    def test_big_store_stays_within_a_generous_budget(self, kusto_store):
        store = kusto_store
        now = NOW
        counts = seed_budget_store(store, now, random.Random(7), days=7)
        assert counts["sessions"] == 1000
        assert counts["requests"] >= 100_000
        filters = Filters(since=now - 7 * DAY, until=now)
        payload = compute_board(store, filters, None, now)
        body = gzip.compress(json.dumps(payload).encode("utf-8"), 5)
        # The product budget is 200 KB over the wire.
        assert len(body) < 200 * 1024
        assert payload["kpis"]["tokens"] > 0
        assert len(payload["agents"]) == 200
        assert payload["kpis"]["tokens"] == sum(m["tokens"] for m in payload["by_model"])


@pytest.mark.parametrize(
    ("path", "root"),
    [
        ("/p/repo/.claude/worktrees/agent-1", "/p/repo"),
        ("/p/repo/.claude/worktrees/agent-1/", "/p/repo"),
        ("C:\\p\\repo\\.claude\\worktrees\\agent-1", "C:\\p\\repo"),
        ("/p/repo/.worktrees/x", "/p/repo"),
        ("/p/repo", "/p/repo"),
        ("/p/worktrees/x", "/p/worktrees/x"),
        ("", ""),
    ],
)
def test_project_root(path, root):
    from aictl.ingesters._common import project_root

    assert project_root(path) == root


class TestSkillDetail:
    def _project_skill(self, tmp_path, name="checker", text="---\nname: checker\ndescription: Checks a change\n---\napi_key = abc123secretvalue\nBody text\n"):
        folder = tmp_path / "proj" / ".github" / "skills" / name
        folder.mkdir(parents=True)
        (folder / "SKILL.md").write_text(text)
        return tmp_path / "proj"

    def _use(self, db, project, name="checker", ts=1000.0):
        db.insert("skill_uses", ts=ts, session_id="s1", tool="copilot-cli", project_path=str(project),
                  name=name, trigger="agent-invoked")

    def test_shows_scope_usage_and_masked_text(self, db, tmp_path, monkeypatch):
        monkeypatch.setenv("HOME", str(tmp_path / "home"))
        monkeypatch.setenv("USERPROFILE", str(tmp_path / "home"))
        project = self._project_skill(tmp_path)
        self._use(db, project)
        status, payload = artifact_details.skill_detail(db, "checker", now=2000.0)
        assert status == 200
        assert payload["uses"] == 1 and payload["total_uses"] == 1
        assert payload["calls"][0]["trigger"] == "agent-invoked"
        place = payload["locations"][0]
        assert place["scope"] == "project"
        assert "copilot-vscode" in place["tools"]
        assert place["description"] == "Checks a change"
        assert "Body text" in place["content"]
        assert "abc123secretvalue" not in place["content"]
        assert str(project) in place["reach"]

    def test_all_nodes_scope_reads_the_skill_files_of_the_serving_node(self, db, tmp_path, monkeypatch):
        """All nodes includes the node that serves the page, so its skill files are shown; another node's scope reads none."""
        home = tmp_path / "home"
        monkeypatch.setenv("HOME", str(home))
        monkeypatch.setenv("USERPROFILE", str(home))
        user = home / ".claude" / "skills" / "checker"
        user.mkdir(parents=True)
        (user / "SKILL.md").write_text("---\nname: checker\ndescription: Own copy\n---\nUser text\n")
        project = self._project_skill(tmp_path)
        self._use(db, project)
        reader = board_projection.HistoryScope.local(db).reader
        fleet = artifact_details.skill_detail(db, "checker", now=2000.0, history=board_projection.HistoryScope(reader, None, qualified=True))[1]
        assert fleet["uses"] == 1
        assert {place["scope"] for place in fleet["locations"]} == {"project", "user"}
        assert any("Body text" in (place["content"] or "") for place in fleet["locations"])
        other = artifact_details.skill_detail(
            db, "checker", now=2000.0, history=board_projection.HistoryScope(reader, "another-node", qualified=True))[1]
        assert other["locations"] == []

    def test_the_time_range_limits_uses_but_not_the_total(self, db, tmp_path, monkeypatch):
        monkeypatch.setenv("HOME", str(tmp_path / "home"))
        self._use(db, tmp_path, ts=1000.0)
        status, payload = artifact_details.skill_detail(db, "checker", now=2000.0, since=1500.0, until=2000.0)
        assert status == 200
        assert (payload["uses"], payload["total_uses"], payload["calls"]) == (0, 1, [])

    def test_a_skill_with_no_file_still_reports_its_uses(self, db, tmp_path, monkeypatch):
        monkeypatch.setenv("HOME", str(tmp_path / "home"))
        self._use(db, tmp_path, name="gone")
        _status, payload = artifact_details.skill_detail(db, "gone", now=2000.0)
        assert payload["locations"] == [] and payload["uses"] == 1

    @pytest.mark.parametrize("name", ["../../etc/passwd", "..", "a/b", "a\\b", "plugin:../x"])
    def test_a_name_cannot_leave_the_skill_folders(self, name):
        assert skill_inventory.skill_locations(name, ["/tmp"]) == []


class TestFileExcerpt:
    def _found(self, monkeypatch, *paths):
        from aictl.context_audit import _path_key
        from aictl.dashboard.audit_cache import AUDIT_CACHE

        monkeypatch.setattr(AUDIT_CACHE, "source_paths", lambda: {_path_key(p) for p in paths})

    def test_a_file_from_a_scan_shows_masked_lines_around_the_line(self, tmp_path, monkeypatch):
        path = tmp_path / "settings.json"
        path.write_text('{\n"a": 1,\n"b": 2,\n"token": "ghp_abcdefghijklmnopqrstuvwxyz123456",\n"model": "x",\n"c": 3,\n"d": 4,\n"e": 5,\n"f": 6\n}\n')
        self._found(monkeypatch, path)
        status, payload = artifact_details.file_excerpt(str(path), 5)
        assert status == 200
        assert [row["n"] for row in payload["lines"]] == [2, 3, 4, 5, 6, 7, 8]
        assert 'ghp_abcdefghijklmnopqrstuvwxyz123456' not in json.dumps(payload)

    def test_a_file_no_scan_found_is_refused(self, tmp_path, monkeypatch):
        path = tmp_path / "secret.md"
        path.write_text("x")
        self._found(monkeypatch)
        assert artifact_details.file_excerpt(str(path), 1)[0] == 403

    @pytest.mark.parametrize("name", ["data.db", "state.vscdb", "key.pem", "noext"])
    def test_a_database_or_other_file_is_refused_even_if_found(self, tmp_path, monkeypatch, name):
        path = tmp_path / name
        path.write_text("x")
        self._found(monkeypatch, path)
        assert artifact_details.file_excerpt(str(path), 1)[0] == 403


@pytest.mark.parametrize(
    ("front", "expected"),
    [
        ("", "You and the model"),
        ("disable-model-invocation: true\n", "Only you"),
        ("user-invocable: false\n", "Only the model"),
        ("user-invocable: false\ndisable-model-invocation: true\n", "Nobody"),
    ],
)
def test_who_can_start_a_skill(front, expected):
    assert artifact_details._skill_starter(f"---\nname: x\n{front}---\nBody\n").startswith(expected)


class TestLoopInputs:
    def test_failures_with_different_inputs_and_no_target_are_not_a_loop(self):
        calls = [board_projection._Call(float(i), "start_session", "", 1, None, f'{{"n": {i}}}') for i in range(8)]
        assert board_projection.find_loops(calls) == []

    def test_the_same_failing_input_is_a_loop(self):
        calls = [board_projection._Call(float(i), "start_session", "", 1, None, '{"n": 1}') for i in range(4)]
        assert board_projection.find_loops(calls)[0]["repeats"] == 4


def test_the_tool_drawer_keeps_to_the_time_range(db):
    for i in range(5):
        db.insert("tool_invocations", ts=100.0 + i, session_id="w", tool="copilot-cli", tool_name="windowed",
                  dedup_key=f"w{i}")
    _status, inside = artifact_details.tool_detail(db, "windowed", 1000.0, 100.0, 103.0)
    assert inside["total"] == 3 and len(inside["calls"]) == 3
    assert artifact_details.tool_detail(db, "windowed", 1000.0, 500.0, 600.0)[1]["total"] == 0


def test_cost_uses_the_stored_per_call_figure(db):
    """Repricing the summed tokens lost the cache tier: Claude read $765 against $821."""
    db.insert("requests", ts=1500.0, session_id="priced", tool="claude-code", dedup_key="priced1",
              model="claude-opus-5-5", input_tokens=10, cache_creation_tokens=1000, cost_usd=7.5)
    payload = board_projection.compute_board(db, board_filters.parse_filters("since=1000&until=2000&buckets=10&tool=claude-code", 2500.0), None, 2500.0)
    assert payload["kpis"]["cost_usd"] == 7.5
    assert session_details.agent_detail(db, "priced", None, 2500.0)[1]["by_model"][0]["cost_usd"] == 7.5


class TestProjectRoot:
    def setup_method(self):
        from aictl.ingesters import _common

        _common._git_root.cache_clear()

    def test_a_subfolder_belongs_to_its_repository(self, tmp_path, monkeypatch):
        from aictl.ingesters._common import project_root

        monkeypatch.setenv("HOME", str(tmp_path / "home"))
        (tmp_path / "repo" / ".git").mkdir(parents=True)
        (tmp_path / "repo" / "src" / "ui").mkdir(parents=True)
        assert project_root(str(tmp_path / "repo" / "src" / "ui")) == str(tmp_path / "repo")

    def test_a_linked_worktree_belongs_to_its_repository(self, tmp_path, monkeypatch):
        from aictl.ingesters._common import project_root

        monkeypatch.setenv("HOME", str(tmp_path / "home"))
        (tmp_path / "wt").mkdir()
        (tmp_path / "wt" / ".git").write_text(f"gitdir: {tmp_path}/repo/.git/worktrees/wt\n")
        assert project_root(str(tmp_path / "wt")) == f"{tmp_path}/repo"

    def test_a_repository_at_home_does_not_swallow_every_project(self, tmp_path, monkeypatch):
        from aictl.ingesters._common import project_root

        home = tmp_path / "home"
        monkeypatch.setenv("HOME", str(home))
        (home / ".git").mkdir(parents=True)
        (home / "work").mkdir()
        assert project_root(str(home / "work")) == str(home / "work")

    def test_a_folder_that_is_gone_stays_as_it_was(self):
        from aictl.ingesters._common import project_root

        assert project_root("/gone/proj/.claude/worktrees/x") == "/gone/proj"


class TestAgentSkillsAndContext:
    def _seed(self, db):
        for i, size in enumerate((1000, 5000, 9000, 2000)):
            db.insert("requests", ts=1000.0 + i, session_id="ctx", tool="copilot-cli", dedup_key=f"c{i}",
                      model="m", input_tokens=10, cache_read_tokens=size - 10)
        db.insert("requests", ts=1001.5, session_id="ctx", agent_id="kid", tool="copilot-cli",
                  dedup_key="k1", model="m", input_tokens=77777)
        for i, (agent, name, trigger) in enumerate((
            ("", "alpha", "user"), ("kid", "alpha", "agent-invoked"), ("kid", "beta", "agent-invoked"),
        )):
            db.insert("skill_uses", dedup_key=f"s{i + 1}", ts=1000.0 + i, session_id="ctx", agent_id=agent,
                      tool="copilot-cli", project_path="/p", name=name, trigger=trigger)

    def test_a_main_agent_lists_its_and_its_subagents_skills(self, db):
        self._seed(db)
        assert {s["name"]: s["uses"] for s in session_details._agent_skills(board_projection.HistoryScope.local(db), "ctx", "ctx", True)} == {"alpha": 2, "beta": 1}

    def test_a_subagent_lists_only_its_own_skills(self, db):
        self._seed(db)
        assert {s["name"]: s["uses"] for s in session_details._agent_skills(board_projection.HistoryScope.local(db), "ctx", "kid", False)} == {"alpha": 1, "beta": 1}

    def test_context_is_per_call_and_leaves_out_subagents(self, db):
        from aictl.dashboard.projections.history import typed_rows

        self._seed(db)
        history = board_projection.HistoryScope.local(db)
        facts = typed_rows(history.read("sequence.context", sid="ctx"))
        ctx = session_details._agent_context(db, "ctx", "ctx", True, facts=facts)
        assert (ctx["first"], ctx["last"], ctx["peak"], ctx["calls"], ctx["drops"]) == (1000, 2000, 9000, 4, 1)

    def test_the_sampled_context_keeps_the_peak_of_each_run_of_calls(self, db):
        """A long agent's curve is sampled; every step-th call missed a peak between samples (the chart showed a lower
        peak than the figure above it, and could miss a compaction's fall). The store sends the curve, a summary per
        agent and the calls since the last compaction, not every call: a session of 31,000 calls sent 194,000 rows."""
        from aictl.dashboard.projections.history import typed_rows

        self._seed(db)
        # 400 calls of "long": 2 calls a point; call 4 (the second of point 1) is the peak. A compaction before
        # the last ten calls: the split of the last request is measured from those ten only.
        for i in range(400):
            size = 900_000 if i == 3 else 1000 + i
            db.insert("requests", ts=2000.0 + i, session_id="ctx", agent_id="long", tool="claude-code",
                      dedup_key=f"l{i:03d}", model="m", input_tokens=10, cache_read_tokens=size - 10)
        db.insert("context_events", ts=2389.5, session_id="ctx", agent_id="long", tool="claude-code", kind="compaction",
                  trigger="auto", before_tokens=1389, after_tokens=200, duration_ms=5000)
        history = board_projection.HistoryScope.local(db)
        rows = history.read("sequence.context", sid="ctx", requested_agent="long")
        facts = typed_rows(rows)
        ctx = session_details._agent_context(db, "ctx", "long", False, facts=facts)
        assert (len(ctx["series"]), ctx["series_step"], ctx["series"][1], ctx["peak"], ctx["calls"]) == (200, 2, 900_000, 900_000, 400)
        assert (ctx["first"], ctx["last"], ctx["drops"]) == (1000, 1399, 1)
        # One summary row per agent (the main agent, "kid", "long"), 200 points and the ten calls since the compaction.
        assert {kind: len(facts.get(kind, [])) for kind in ("calls", "series", "call")} == {"calls": 3, "series": 200, "call": 10}
        assert len(rows) < 400

    def test_the_sampled_context_covers_every_call_to_the_last(self, db):
        """1,948 calls drew 201 points of 9 calls: calls 1 to 1,809. The step was rounded down and the points cut at 201,
        so the newest calls were never drawn. The step is rounded up: every call is in a point, the last call in the last."""
        from aictl.dashboard.projections.history import typed_rows

        self._seed(db)
        for i in range(409):
            size = 800_000 if i == 408 else 1000 + i
            db.insert("requests", ts=3000.0 + i, session_id="ctx", agent_id="tail", tool="claude-code",
                      dedup_key=f"t{i:03d}", model="m", input_tokens=10, cache_read_tokens=size - 10)
        history = board_projection.HistoryScope.local(db)
        facts = typed_rows(history.read("sequence.context", sid="ctx", requested_agent="tail"))
        ctx = session_details._agent_context(db, "ctx", "tail", False, facts=facts)
        assert (ctx["series_step"], len(ctx["series"]), ctx["calls"]) == (3, 137, 409)
        assert len(ctx["series"]) * ctx["series_step"] >= ctx["calls"] > (len(ctx["series"]) - 1) * ctx["series_step"]
        assert (ctx["series"][0], ctx["series"][-1]) == (1002, 800_000)

    def test_context_by_agent_summarises_the_main_agent_and_each_subagent(self, db):
        from aictl.dashboard.projections.history import typed_rows

        self._seed(db)
        for i, size in enumerate((12000, 28000, 20000)):
            db.insert("requests", ts=1010.0 + i, session_id="ctx", agent_id="a-sub", tool="copilot-cli",
                      dedup_key=f"a{i}", model="m", input_tokens=10, cache_read_tokens=size - 10)
        history = board_projection.HistoryScope.local(db)
        facts = typed_rows(history.read("sequence.context", sid="ctx"))
        ctx = session_details._agent_context(db, "ctx", "ctx", True, facts=facts)
        # The seed gives the main agent 1000, 5000, 9000, 2000 and "kid" one call of 77777.
        assert ctx["by_agent"] == [
            {"agent_id": "", "address": "ctx", "calls": 4, "first": 1000, "last": 2000, "peak": 9000},
            {"agent_id": "a-sub", "address": "ctx/a-sub", "calls": 3, "first": 12000, "last": 20000, "peak": 28000},
            {"agent_id": "kid", "address": "ctx/kid", "calls": 1, "first": 77777, "last": 77777, "peak": 77777},
        ]
        assert "by_agent" not in session_details._agent_context(db, "ctx", "a-sub", False, facts=facts)

    def test_skill_agents_count_subagents_not_sessions(self, db):
        self._seed(db)
        conn = db
        skill = artifact_details.skill_detail(db, "alpha", 2000.0)[1]
        assert skill["agents"] == 2 and conn is not None

    def test_a_plugin_skill_is_found_by_its_short_name(self, db):
        db.insert("skill_uses", dedup_key="p", ts=1.0, session_id="s", tool="claude-code", name="plug:deep")
        assert artifact_details.skill_detail(db, "deep", 2.0)[1]["uses"] == 1


class TestAgentStatus:
    def _session_with(self, db, reason, age):
        conn = db
        _session(conn, "s", "claude-code", "/p/idle", NOW - 3000)
        _request(conn, NOW - age, "s", "claude-code", "/p/idle", SONNET, i=1, finish_reason=reason)


    def test_a_finished_turn_is_idle_after_a_quiet_time(self, db):
        self._session_with(db, "end_turn", 300)
        assert _agent(_board(db), "s")["status"] == "idle"

    def test_a_finished_turn_just_now_is_still_running(self, db):
        self._session_with(db, "end_turn", 30)
        assert _agent(_board(db), "s")["status"] == "running"

    def test_a_turn_that_called_a_tool_is_running(self, db):
        self._session_with(db, "tool_use", 300)
        assert _agent(_board(db), "s")["status"] == "running"

    def test_an_idle_session_with_no_process_ends_after_the_active_window(self, db):
        self._session_with(db, "end_turn", board_projection.ACTIVE_WINDOW_S + 60)
        assert _agent(_board(db), "s")["status"] == "ended"

    def test_idle_is_a_live_row_but_not_a_running_one(self, db):
        self._session_with(db, "end_turn", 300)
        payload = _board(db, project="/p/idle")
        assert payload["kpis"]["running"] == 0
        assert payload["kpis"]["idle"] == 1
        assert _agent(payload, "s")["ended_at"] is None


class TestProcessOwnership:
    def _two_sessions(self, db):
        conn = db
        for sid, ts in (("older", NOW - 200), ("newer", NOW - 100)):
            _session(conn, sid, "aider", "/p/two", NOW - 3000)
            _request(conn, ts, sid, "aider", "/p/two", SONNET, i=1)


    def test_each_session_takes_one_process_of_its_project(self, db):
        self._two_sessions(db)
        snapshot = SimpleNamespace(
            sessions=[_live("aider:1:1", "aider", "/p/two", [1], 2500.0), _live("aider:2:1", "aider", "/p/two", [2], 2000.0)],
            tools=[],
        )
        payload = _board(db, snapshot=snapshot)
        # The process that started last belongs to the session that started last.
        assert _agent(payload, "newer")["pids"] == [2]
        assert _agent(payload, "older")["pids"] == [1]

    def test_more_processes_than_sessions_stay_on_the_newest(self, db):
        self._two_sessions(db)
        snapshot = SimpleNamespace(
            sessions=[_live(f"aider:{p}:1", "aider", "/p/two", [p], 2500.0 - p) for p in (1, 2, 3)],
            tools=[],
        )
        payload = _board(db, snapshot=snapshot)
        got = sorted(_agent(payload, "newer")["pids"] + _agent(payload, "older")["pids"])
        assert got == [1, 2, 3]

    def test_an_mcp_server_process_does_not_make_a_session_live(self, db):
        self._two_sessions(db)
        snapshot = SimpleNamespace(
            sessions=[_live("aider:1:1", "aider", "/p/two", [1], 2500.0), _live("aider:2:1", "aider", "/p/two", [2], 2400.0)],
            tools=[SimpleNamespace(tool="aider", meta=False, processes=[_proc(1, kind="cli"), _proc(2, kind="child")])],
        )
        payload = _board(db, snapshot=snapshot, project="/p/two")
        assert _agent(payload, "newer")["pids"] == [1]
        assert _agent(payload, "older")["pids"] == []
        assert not [a for a in payload["agents"] if a["id"].startswith("live:")]

    def test_a_process_is_as_old_as_the_operating_system_says(self, monkeypatch):
        monkeypatch.setattr(board_projection, "_process_start", lambda pid: 500.0)
        assert board_projection._earlier_start(900.0, 7) == 500.0
        monkeypatch.setattr(board_projection, "_process_start", lambda pid: 0.0)
        assert board_projection._earlier_start(900.0, 7) == 900.0

    def test_no_row_for_a_process_in_the_home_folder(self, db):
        snapshot = SimpleNamespace(sessions=[_live("codex-cli:4:1", "codex-cli", str(Path.home()), [4])], tools=[])
        assert not [a for a in _board(db, snapshot=snapshot)["agents"] if a["id"].startswith("live:")]

    def test_no_row_for_a_process_the_tool_does_not_list(self, db):
        snapshot = SimpleNamespace(
            sessions=[_live("codex-cli:4:1", "codex-cli", "/p/shell", [4])],
            tools=[SimpleNamespace(tool="codex-cli", meta=False, processes=[_proc(5)])],
        )
        assert not [a for a in _board(db, snapshot=snapshot)["agents"] if a["id"].startswith("live:")]


class TestStopTargets:
    def test_a_session_gives_its_processes(self, db):
        conn = db
        _session(conn, "s", "aider", "/p/stop", NOW - 3000)
        _request(conn, NOW - 100, "s", "aider", "/p/stop", SONNET, i=1)

        snapshot = SimpleNamespace(sessions=[_live("aider:8:1", "aider", "/p/stop", [8, 9], 2000.0)], tools=[])
        assert session_details.live_pids_of(db, snapshot, "s", NOW) == [8, 9]

    def test_a_placeholder_row_gives_its_processes(self, db):
        snapshot = SimpleNamespace(sessions=[_live("codex-cli:4:1", "codex-cli", "/p/only", [4])], tools=[])
        assert session_details.live_pids_of(db, snapshot, "live:codex-cli:/p/only", NOW) == [4]

    def test_an_ended_session_gives_none(self, db):
        conn = db
        _session(conn, "gone", "aider", "/p/stop", NOW - 3000)
        _request(conn, NOW - 100, "gone", "aider", "/p/stop", SONNET, i=1)

        assert session_details.live_pids_of(db, SimpleNamespace(sessions=[], tools=[]), "gone", NOW) == []


class TestPipedTests:
    def test_a_pass_behind_a_pipe_is_counted_as_unsure(self, db):
        conn = db
        _session(conn, "t", "aider", "/p/t", NOW - 3000)
        _request(conn, NOW - 100, "t", "aider", "/p/t", SONNET, i=1)
        _call(conn, NOW - 90, "t", "aider", "/p/t", "Bash", "pytest -q | tail -5")
        _call(conn, NOW - 80, "t", "aider", "/p/t", "Bash", "set -o pipefail; pytest -q | tail -5")
        _call(conn, NOW - 70, "t", "aider", "/p/t", "Bash", "pytest -q")

        assert _board(db)["tests_piped"] == 1


class TestPrimaryModel:
    def test_the_model_with_the_most_tokens_is_primary(self, db):
        conn = db
        _session(conn, "m", "aider", "/p/m", NOW - 3000)
        _request(conn, NOW - 200, "m", "aider", "/p/m", "a-small", i=10)
        _request(conn, NOW - 100, "m", "aider", "/p/m", "z-large", i=1000)
        _request(conn, NOW - 90, "m", "aider", "/p/m", "", i=5000)

        row = _agent(_board(db), "m")
        assert row["primary_model"] == "z-large"


class TestAgentToolTotals:
    def test_totals_count_every_call_past_the_row_cap(self, db):
        conn = db
        _session(conn, "tt", "aider", "/p/tt", NOW - 3000)
        _request(conn, NOW - 2900, "tt", "aider", "/p/tt", SONNET, i=1)
        extra = projection_utils.MAX_DETAIL_ROWS + 5
        for k in range(extra):
            _call(conn, NOW - 2000 + k, "tt", "aider", "/p/tt", "Bash", f"echo {k}", duration=10.0)
        _call(conn, NOW - 100, "tt", "aider", "/p/tt", "Read", "a.py", is_error=1)

        detail = agent_detail(db, "tt", None, NOW)[1]
        assert len(detail["tool_calls"]) == projection_utils.MAX_DETAIL_ROWS
        bash = detail["tool_totals"][0]
        assert (bash["name"], bash["calls"], bash["failed"], bash["total_ms"]) == ("Bash", extra, 0, extra * 10.0)
        assert detail["tool_totals"][1]["failed"] == 1

    def test_totals_give_run_time_and_input_and_output_size_per_tool(self, db):
        conn = db
        _session(conn, "ts", "claude-code", "/p/ts", NOW - 3000)
        for k, (ms, inb, outb) in enumerate([(100.0, 10, 1000), (200.0, 20, 3000), (900.0, 30, 5000), (0.0, None, None)]):
            _call(conn, NOW - 2000 + k, "ts", "claude-code", "/p/ts", "Bash", "ls", duration=ms, input_bytes=inb, output_bytes=outb)
        _call(conn, NOW - 1000, "ts", "claude-code", "/p/ts", "mcp__kusto__query", "q", duration=50.0, input_bytes=5, output_bytes=70)

        detail = agent_detail(db, "ts", None, NOW)[1]
        by = {t["name"]: t for t in detail["tool_totals"]}
        bash = by["Bash"]
        # A call with no time or size does not count toward those figures.
        assert (bash["calls"], bash["p50_ms"], bash["p95_ms"], bash["max_ms"]) == (4, 200.0, 900.0, 900.0)
        assert (bash["input_bytes"], bash["output_bytes"], bash["avg_input_bytes"], bash["avg_output_bytes"]) == (60, 9000, 20, 3000)
        assert bash["max_output_bytes"] == 5000 and bash["mcp_server"] is None
        assert by["mcp__kusto__query"]["mcp_server"] == "kusto"
        call = next(c for c in detail["tool_calls"] if c["name"] == "mcp__kusto__query")
        assert (call["input_bytes"], call["output_bytes"]) == (5, 70)


def test_mcp_server_names_come_from_the_tool_name():
    assert projection_utils.mcp_server_of("mcp__github__get_issue") == "github"
    assert projection_utils.mcp_server_of("kusto/query") == "kusto"
    assert projection_utils.mcp_server_of("mcp_github_get_issue") == ""  # an MCP tool whose server the name cannot tell
    assert projection_utils.mcp_server_of("Bash") is None


class TestPromptFilesSearch:
    """Prompt files are looked for in the project, its parents up to the repository, the settings and the user folders."""

    @pytest.fixture()
    def home(self, tmp_path, monkeypatch):
        monkeypatch.setenv("HOME", str(tmp_path / "home"))
        monkeypatch.setenv("USERPROFILE", str(tmp_path / "home"))
        (tmp_path / "home").mkdir()
        return tmp_path / "home"

    def _files(self, db, project):
        return {r["file"]: r for r in _board(db)["project_prompts"] if r["project"] in (str(project), "")}

    def _seed_project(self, db, project):
        conn = db
        _request(conn, NOW - DAY, "pp", "copilot-vscode", str(project), SONNET, i=1)
        _prompt(conn, NOW - DAY, "pp", "copilot-vscode", str(project), text="x")


    def test_parent_folders_up_to_the_repository_and_nested_files(self, db, tmp_path, home):
        repo = tmp_path / "repo"
        project = repo / "packages" / "app"
        project.mkdir(parents=True)
        (repo / ".git").mkdir()
        (repo / ".github" / "prompts" / "team").mkdir(parents=True)
        (repo / ".github" / "prompts" / "team" / "deep.prompt.md").write_text("x")
        (repo / ".github" / "prompts" / "top.prompt.md").write_text("x")
        (project / ".claude" / "commands" / "sub").mkdir(parents=True)
        (project / ".claude" / "commands" / "sub" / "run.md").write_text("x")
        files, _searched = board_projection._prompt_files_on_disk([str(project)])
        assert {(p, Path(f).name) for p, f in files} >= {(str(project), "deep.prompt.md"), (str(project), "top.prompt.md"), (str(project), "run.md")}

    def test_no_parent_folder_above_the_repository_is_searched(self, db, tmp_path, home):
        (tmp_path / "outer" / ".github" / "prompts").mkdir(parents=True)
        (tmp_path / "outer" / ".github" / "prompts" / "outer.prompt.md").write_text("x")
        project = tmp_path / "outer" / "inner"
        (project / ".git").mkdir(parents=True)
        files, _searched = board_projection._prompt_files_on_disk([str(project)])
        assert "outer.prompt.md" not in {Path(f).name for _p, f in files}

    def test_skill_files_are_not_prompt_files(self, db, tmp_path, home):
        project = tmp_path / "proj"
        (project / ".claude" / "commands" / "pack").mkdir(parents=True)
        (project / ".claude" / "commands" / "pack" / "SKILL.md").write_text("x")
        (project / ".claude" / "commands" / "real.md").write_text("x")
        self._seed_project(db, project)
        assert {Path(f).name for f in self._files(db, project)} == {"real.md"}

    def test_user_folders_and_the_setting_are_searched(self, db, tmp_path, home):
        from aictl.platforms import vscode_user_dir

        project = tmp_path / "proj"
        (project / ".vscode").mkdir(parents=True)
        (project / "extra-prompts").mkdir()
        (project / "extra-prompts" / "custom.prompt.md").write_text("x")
        (project / ".vscode" / "settings.json").write_text('{\n // comment\n "chat.promptFilesLocations": {"extra-prompts": true, "off-prompts": false},\n}')
        (home / ".claude" / "commands").mkdir(parents=True)
        (home / ".claude" / "commands" / "mine.md").write_text("x")
        (vscode_user_dir() / "prompts").mkdir(parents=True)
        (vscode_user_dir() / "prompts" / "user.prompt.md").write_text("x")
        self._seed_project(db, project)
        names = {Path(f).name for f in self._files(db, project)}
        assert {"custom.prompt.md", "mine.md", "user.prompt.md"} <= names

    def test_a_used_prompt_file_keeps_its_uses(self, db, tmp_path, home):
        project = tmp_path / "proj"
        (project / ".github" / "prompts").mkdir(parents=True)
        (project / ".github" / "prompts" / "used.prompt.md").write_text("x")
        conn = db
        _request(conn, NOW - DAY, "pu", "copilot-vscode", str(project), SONNET, i=1)
        _prompt(conn, NOW - DAY, "pu", "copilot-vscode", str(project), text="x", prompt_file="used.prompt.md")

        assert self._files(db, project)[".github/prompts/used.prompt.md"]["uses"] == 1

    def test_a_skill_started_from_a_prompt_is_not_listed_as_a_prompt_file(self, db, tmp_path, home):
        project = tmp_path / "proj"
        project.mkdir()
        conn = db
        _request(conn, NOW - DAY, "sk", "claude-code", str(project), SONNET, i=1)
        skill = str(project / ".claude" / "skills" / "review" / "SKILL.md")
        _prompt(conn, NOW - DAY, "sk", "claude-code", str(project), text="/review", prompt_file=skill)

        assert not [r for r in _board(db)["project_prompts"] if r["file"].endswith("SKILL.md")]

    def test_the_payload_names_the_folders_it_searched(self, db, tmp_path, home):
        project = tmp_path / "bare"
        project.mkdir()
        self._seed_project(db, project)
        searched = _board(db)["project_prompts_searched"]
        assert str(project / ".github" / "prompts") in searched
        assert str(project / ".claude" / "commands") in searched
        assert "~/.claude/commands" in searched


class TestSkillFileReads:
    def _seed(self, db, tmp_path):
        folder = tmp_path / "proj" / ".claude" / "skills" / "checker"
        folder.mkdir(parents=True)
        path = folder / "SKILL.md"
        path.write_text("---\nname: checker\n---\nbody\n")
        conn = db
        for ts in (100.0, 500.0):
            _prompt(conn, ts, "s1", "claude-code", "/p", text="go")
        _insert(conn, "skill_uses", ts=110.0, session_id="s1", tool="claude-code", project_path="/p", name="checker", trigger="agent-invoked")
        # Turn one started the skill and also read its file. Turn two only read the file.
        _call(conn, 120.0, "s1", "claude-code", "/p", "Read", str(path))
        _call(conn, 520.0, "s1", "claude-code", "/p", "Read", str(path))
        _call(conn, 530.0, "s1", "claude-code", "/p", "Read", str(folder / "other.md"))
        _call(conn, 540.0, "s1", "claude-code", "/p", "Bash", f"cat {path}")


    def test_a_read_is_counted_apart_from_the_uses(self, db, tmp_path, monkeypatch):
        monkeypatch.setenv("HOME", str(tmp_path / "home"))
        self._seed(db, tmp_path)
        _status, payload = artifact_details.skill_detail(db, "checker", now=1000.0)
        assert payload["uses"] == 1
        assert payload["file_reads"] == 1
        assert [r["ts"] for r in payload["reads"]] == [520.0]

    def test_the_time_range_limits_reads(self, db, tmp_path, monkeypatch):
        monkeypatch.setenv("HOME", str(tmp_path / "home"))
        self._seed(db, tmp_path)
        _status, payload = artifact_details.skill_detail(db, "checker", now=1000.0, since=0.0, until=300.0)
        assert payload["file_reads"] == 0 and payload["uses"] == 1

    def test_a_plugin_skill_name_finds_the_file_read(self, db, tmp_path, monkeypatch):
        monkeypatch.setenv("HOME", str(tmp_path / "home"))
        self._seed(db, tmp_path)
        _status, payload = artifact_details.skill_detail(db, "plug:checker", now=1000.0)
        assert payload["file_reads"] == 2  # no use is stored under this name, so no read is the start of one


class TestCoverageLimits:
    def test_the_cloud_tool_has_no_process_to_measure(self):
        rows = coverage_rows({}, ["copilot365"])
        for key in ("cpu", "ram"):
            assert next(r for r in rows if r["key"] == key)["cells"]["copilot365"]["state"] == "Not reported"

    def test_a_note_says_how_far_back_the_files_are_read(self, db, monkeypatch):
        from aictl import platforms

        monkeypatch.setattr(platforms, "load_config", lambda: platforms.AictlConfig(history_days=30))
        notes = _board(db)["coverage"]["notes"]
        vscode = next(n for n in notes if n["tool"] == "copilot-vscode")
        assert "older than 30 days" in vscode["text"]

    def test_no_note_when_every_file_on_disk_is_read(self, db, monkeypatch):
        from aictl import platforms

        monkeypatch.setattr(platforms, "load_config", lambda: platforms.AictlConfig(history_days=0))
        assert _board(db)["coverage"]["notes"] == []


class TestSubagentsInTheWindow:
    def _session_with_subagents(self, db):
        conn = db
        _session(conn, "long", "aider", "/p/long", NOW - 10 * DAY)
        _request(conn, NOW - 100, "long", "aider", "/p/long", SONNET, i=1)
        for aid, start, end in (("old-sub", NOW - 9 * DAY, NOW - 9 * DAY + 60), ("new-sub", NOW - 200, NOW - 100)):
            _insert(conn, "agents", agent_id=aid, session_id="long", tool="aider", task=aid, started_at=start, ended_at=end, completed=1)


    def test_a_subagent_that_ended_before_the_window_has_no_row(self, db):
        self._session_with_subagents(db)
        ids = [a["id"] for a in _board(db)["agents"]]
        assert "long/new-sub" in ids
        assert "long/old-sub" not in ids

    def test_the_agent_detail_still_lists_every_subagent(self, db):
        self._session_with_subagents(db)
        subs = [s["id"] for s in agent_detail(db, "long", None, NOW)[1]["subagents"]]
        assert sorted(subs) == ["long/new-sub", "long/old-sub"]


class TestActiveNowFilter:
    def test_an_idle_session_is_active_now(self, db):
        conn = db
        _session(conn, "i", "aider", "/p/i", NOW - 3000)
        _request(conn, NOW - 300, "i", "aider", "/p/i", SONNET, i=1, finish_reason="end_turn")

        assert "i" in [a["id"] for a in _board(db, status="active")["agents"]]


def test_sources_name_the_folders_found_for_each_tool(monkeypatch):
    from aictl import tool_homes

    monkeypatch.setattr(tool_homes, "homes", lambda tool=None: [tool_homes.ToolHome("copilot", Path("/x/home"), "process environment")])
    rows = board_projection._sources([("copilot-cli", "events", 1.0)], ["copilot-cli"], None)
    assert rows[0]["locations"] == [{"path": str(Path("/x/home")), "found_by": "process environment"}]


# ─── Agent detail: git, run history and resources ────────────────


def _event(conn, ts, sid, kind, detail, tool="claude-code", seq=0):
    _insert(conn, "events", ts=ts, tool=tool, kind=kind, session_id=sid, detail=json.dumps(detail), seq=seq)


def _run(conn, sid, project, started, ended, i=0, o=0, files=0, tool="claude-code"):
    _insert(
        conn,
        "sessions",
        session_id=sid,
        tool=tool,
        project_path=project,
        started_at=started,
        ended_at=ended,
        input_tokens=i,
        output_tokens=o,
        files_modified=files,
    )


class TestAgentDetailGit:
    def test_branch_commit_and_the_commits_attributed_to_the_session(self, db):
        db.replace("sessions", where={"session_id": "done"}, git_branch="main", git_commit="abc1234")
        for sha, ts in (("a" * 40, NOW - DAY), ("b" * 40, NOW - DAY + 10)):
            db.insert("session_commits", session_id="done", sha=sha, ts=ts, subject="Fix")
        assert agent_detail(db, "done", None, NOW)[1]["git"] == {"branch": "main", "commit": "abc1234", "commits_in_session": 2}

    def test_nothing_known_is_null_and_zero(self, db):
        assert agent_detail(db, "looper", None, NOW)[1]["git"] == {"branch": None, "commit": None, "commits_in_session": 0}

    def test_a_subagent_shows_the_git_state_of_its_session(self, db):
        db.replace("sessions", where={"session_id": "done"}, git_branch="feature")
        assert agent_detail(db, "sub-1", None, NOW)[1]["git"]["branch"] == "feature"


class TestAgentDetailRuns:
    def _seed_runs(self, db):
        db.replace("sessions", where={"session_id": "done"}, input_tokens=900, output_tokens=100, files_modified=4)
        conn = db
        _run(conn, "r1", "/p/alpha", NOW - 5 * DAY, NOW - 5 * DAY + 100, i=400, o=100, files=1)
        _run(conn, "r2", "/p/alpha", NOW - 4 * DAY, NOW - 4 * DAY + 300, i=1500, o=500, files=3)
        _run(conn, "r3", "/p/alpha", NOW - 3 * DAY, NOW - 3 * DAY + 200, i=900, o=100, files=2)
        _run(conn, "old", "/p/alpha", NOW - 40 * DAY, NOW - 40 * DAY + 100, i=1, o=1)
        _run(conn, "elsewhere", "/p/beta", NOW - 3 * DAY, NOW - 3 * DAY + 100, i=1, o=1)
        _run(conn, "other-tool", "/p/alpha", NOW - 3 * DAY, NOW - 3 * DAY + 100, i=1, o=1, tool="codex-cli")

    def test_ended_runs_of_the_same_tool_and_project_in_30_days_newest_first(self, db):
        self._seed_runs(db)
        runs = agent_detail(db, "done", None, NOW)[1]["runs"]
        assert [r["session_id"] for r in runs] == ["done", "r3", "r2", "r1"]
        assert [r["current"] for r in runs] == [True, False, False, False]
        r2 = runs[2]
        assert (r2["duration_s"], r2["tokens"], r2["file_churn"]) == (300.0, 2000, 3)

    def test_each_run_is_a_ratio_to_the_median_of_the_other_runs(self, db):
        self._seed_runs(db)
        runs = {r["session_id"]: r for r in agent_detail(db, "done", None, NOW)[1]["runs"]}
        # Other runs: durations 100, 300, 200 (median 200); tokens 500, 2000, 1000 (median 1000); files 1, 3, 2 (median 2).
        assert runs["done"]["duration_ratio"] == 1.5
        assert runs["done"]["tokens_ratio"] == 0.465
        assert runs["done"]["churn_ratio"] == 2.0
        assert runs["r1"]["tokens_ratio"] == 0.5

    def test_a_runs_tokens_are_its_requests_as_the_header_sums_them(self, db):
        """Run history said 25,513,244 tokens of a run whose header said 30,782,380: it read a session_usage summary
        written before the run's last requests. A run with request rows sums them (input and output), as the header does."""
        self._seed_runs(db)
        _insert(db, "session_usage", session_id="done", tool="claude-code", input_tokens=200, output_tokens=20)
        runs = {r["session_id"]: r for r in agent_detail(db, "done", None, NOW)[1]["runs"]}
        done = agent_detail(db, "done", None, NOW)[1]["agent"]
        # The session row says 900 + 100 and the stale summary 200 + 20; its requests 3 x (100 + 50) and a subagent's 10 + 5.
        assert runs["done"]["tokens"] == done["input"] + done["output"] == 465
        assert runs["r2"]["tokens"] == 2000  # no request rows: the session row's figures

    def test_runs_with_no_tokens_are_left_out_of_the_tokens_median(self, db):
        """14 process-only runs with no tokens pulled the median of earlier runs down: a run with no tokens recorded is
        not a run that used none."""
        self._seed_runs(db)
        for n in range(3):
            _run(db, f"proc{n}", "/p/alpha", NOW - 2 * DAY + n, NOW - 2 * DAY + n + 50)
        runs = {r["session_id"]: r for r in agent_detail(db, "done", None, NOW)[1]["runs"]}
        # Tokens of the other runs: 500, 2000, 1000 and three zeros; the median is of the first three, 1000.
        assert runs["r1"]["tokens_ratio"] == 0.5 and runs["proc0"]["tokens"] == 0

    def test_a_median_of_zero_gives_no_ratio(self, db):
        conn = db
        _run(conn, "z", "/p/alpha", NOW - 3 * DAY, NOW - 3 * DAY + 100)

        done = next(r for r in agent_detail(db, "done", None, NOW)[1]["runs"] if r["current"])
        assert done["tokens_ratio"] is None
        assert done["churn_ratio"] is None

    def test_a_subagent_has_no_run_history(self, db):
        self._seed_runs(db)
        assert agent_detail(db, "sub-1", None, NOW)[1]["runs"] == []


class TestAgentDetailResources:
    def _snapshot(self):
        proc = SimpleNamespace(pid=501, name="claude", cpu_pct="12.5", mem_mb="80.5")
        tool = SimpleNamespace(tool="claude-code", meta=False, processes=[proc])
        return SimpleNamespace(
            sessions=[
                {
                    "session_id": "done",
                    "tool": "claude-code",
                    "project": "/p/alpha",
                    "pids": [501, 502],
                    "cpu_percent": 12.5,
                    "peak_cpu_percent": 61.25,
                    "inbound_bytes": 5000,
                    "outbound_bytes": 1200,
                    "state_bytes_written": 300,
                    "started_at": NOW - 3 * DAY,
                    "last_seen_at": NOW,
                    "subprocess_count": {"git": 3, "node": 5},
                    "process_tree": [
                        {
                            "pid": 501,
                            "ppid": 1,
                            "name": "claude",
                            "role": "lead",
                            "cpu_pct": 12.5,
                            "mem_mb": 80.5,
                            "children": [{"pid": 502, "ppid": 501, "name": "node", "role": "subprocess", "cpu_pct": 1.0, "mem_mb": 20.0, "children": []}],
                        }
                    ],
                }
            ],
            tools=[tool],
        )

    def test_monitor_values_of_a_live_agent(self, db):
        res = agent_detail(db, "done", self._snapshot(), NOW)[1]["resources"]
        assert (res["bytes_in"], res["bytes_out"], res["state_writes"], res["cpu_peak"]) == (5000, 1200, 300, 61.25)
        assert [(p["pid"], p["ppid"], p["depth"], p["role"]) for p in res["process_tree"]] == [(501, 1, 0, "lead"), (502, 501, 1, "subprocess")]
        assert res["subprocesses"] == [{"name": "node", "count": 5}, {"name": "git", "count": 3}]

    def test_an_ended_agent_has_null_monitor_values(self, db):
        res = agent_detail(db, "done", None, NOW)[1]["resources"]
        assert (res["bytes_in"], res["bytes_out"], res["state_writes"], res["cpu_peak"]) == (None, None, None, None)
        assert res["process_tree"] == [] and res["subprocesses"] == []

    def test_tool_calls_per_minute_over_the_run(self, db):
        payload = agent_detail(db, "done", None, NOW)[1]
        a = payload["agent"]
        minutes = (a["ended_at"] - a["started_at"]) / 60
        assert payload["resources"]["tool_calls_per_min"] == round(a["tool_calls"] / max(minutes, 1), 2)

    def test_the_newest_rate_limit_report(self, db):
        conn = db
        _event(conn, NOW - 500, "done", "hook:Stop", {"rate_limits": {"5h": {"used_pct": 10.0}}})
        _event(conn, NOW - 100, "done", "hook:Stop", {"rate_limits": {"5h": {"used_percentage": 42.5, "resets_at": "18:00"}, "7d": {"used_pct": 7}}}, seq=1)

        rl = agent_detail(db, "done", None, NOW)[1]["resources"]["rate_limit"]
        assert rl["ts"] == NOW - 100
        assert rl["windows"] == [{"window": "5h", "used_pct": 42.5, "resets_at": "18:00"}, {"window": "7d", "used_pct": 7.0, "resets_at": None}]

    def test_no_rate_limit_report_is_null(self, db):
        assert agent_detail(db, "done", None, NOW)[1]["resources"]["rate_limit"] is None

    def test_language_model_tokens_by_extension(self, db):
        conn = db
        _event(conn, NOW - 50, "vsc", "otel:language_model.usage", {"extension.id": "ext.a", "input_tokens": 10, "output_tokens": 5}, tool="copilot-vscode")
        _event(conn, NOW - 40, "vsc", "otel:language_model.usage", {"extension.id": "ext.b", "input_tokens": 100, "output_tokens": 50}, tool="copilot-vscode", seq=1)

        rows = agent_detail(db, "vsc", None, NOW)[1]["resources"]["lm_by_extension"]
        assert [(r["extension"], r["total_tokens"], r["calls"]) for r in rows] == [("ext.b", 150, 1), ("ext.a", 15, 1)]

    def test_no_language_model_record_is_null(self, db):
        assert agent_detail(db, "vsc", None, NOW)[1]["resources"]["lm_by_extension"] is None

    def test_a_subagent_has_no_monitor_or_session_records(self, db):
        res = agent_detail(db, "sub-1", self._snapshot(), NOW)[1]["resources"]
        assert res["bytes_in"] is None and res["rate_limit"] is None and res["process_tree"] == []


# ─── Live machine and collection health ───────────────────────────


def _machine_tool(tool="claude-code", processes=(), live=None, meta=False):
    return SimpleNamespace(tool=tool, label=projection_utils._label(tool), meta=meta, processes=list(processes), live=live)


def _mproc(pid, name="node", kind="cli", mem="10", cpu="1.0", **extra):
    from aictl.tools import ProcessInfo

    return ProcessInfo(pid=pid, name=name, cmdline=extra.pop("cmdline", f"{name} --run"), cpu_pct=cpu, mem_mb=mem, process_type=kind, **extra)


def _machine_snapshot(tools, **extra):
    return SimpleNamespace(
        tools=tools,
        live_monitor=extra.pop("live_monitor", {}),
        cpu_per_core=extra.pop("cpu_per_core", [12.0, 85.5]),
        cpu_cores=2,
        timestamp=extra.pop("timestamp", 1000.0),
        tool_telemetry=extra.pop("tool_telemetry", []),
        **extra,
    )


class TestMachine:
    @pytest.fixture(autouse=True)
    def _no_real_parents(self, monkeypatch):
        """The pids in these tests may be real processes of this machine."""
        monkeypatch.setattr(runtime_health, "_parent_pid", lambda pid: None)
        runtime_health._db_stats_memo.clear()

    def _health(self, snapshot):
        return runtime_health.compute_health(None, SimpleNamespace(snapshot=snapshot), now=1010.0)

    def test_monitor_lists_collectors_roots_and_each_tool_live_numbers(self):
        live = {
            "session_count": 2, "pid_count": 3, "inbound_rate_bps": 2048.0, "outbound_rate_bps": 512.0,
            "token_estimate": {"input_tokens": 900, "output_tokens": 100, "confidence": 0.42, "source": "network-inference"},
            "mcp": {"detected": True, "loops": 4, "confidence": 0.7},
            "file_events": 17, "files_touched": 5, "cpu_percent": 12.5, "peak_cpu_percent": 40.0,
            "workspace_size_mb": 2.0, "workspaces": ["/p/one"], "last_seen_at": 1005.0,
        }
        lm = {
            "diagnostics": {"network": {"status": "active", "mode": "nettop", "detail": "2 tools"}, "fs": {"status": "degraded", "mode": "poll"}},
            "workspace_paths": ["/p/one"],
            "state_paths": ["/home/me/.claude"],
        }
        m = self._health(_machine_snapshot([_machine_tool(live=live)], live_monitor=lm))
        assert m["monitor"]["collectors"] == [
            {"name": "fs", "mode": "poll", "status": "degraded", "detail": None, "last_run_at": None},
            {"name": "network", "mode": "nettop", "status": "active", "detail": "2 tools", "last_run_at": None},
        ]
        assert m["monitor"]["roots"] == [{"kind": "workspace", "path": "/p/one"}, {"kind": "state", "path": "/home/me/.claude"}]
        row = m["monitor"]["per_tool"][0]
        assert row["tool"] == "claude-code" and (row["sessions"], row["pids"]) == (2, 3)
        assert (row["inbound_bps"], row["outbound_bps"]) == (2048.0, 512.0)
        assert (row["est_tokens"], row["est_confidence"], row["est_source"]) == (1000, 0.42, "network-inference")
        assert row["mcp_loop"] == {"detected": True, "loops": 4, "confidence": 0.7}
        assert (row["file_events"], row["files_touched"], row["cpu_pct"], row["cpu_peak"]) == (17, 5, 12.5, 40.0)
        assert row["workspace_bytes"] == 2 * 1048576

    def test_a_tool_without_live_data_has_no_traffic_row_and_unknown_numbers_stay_null(self):
        m = self._health(_machine_snapshot([_machine_tool(), _machine_tool("codex-cli", live={"session_count": 1})]))
        rows = m["monitor"]["per_tool"]
        assert [r["tool"] for r in rows] == ["codex-cli"]
        assert rows[0]["est_tokens"] is None and rows[0]["mcp_loop"] is None and rows[0]["inbound_bps"] is None

    def test_processes_carry_type_parent_anomalies_zombie_risk_and_cleanup(self):
        proc = _mproc(
            501, "mcp-github", kind="mcp-server", mem="900", zombie_risk="high", cleanup_cmd="pkill -f mcp-github",
            cmdline="node mcp --token=sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789",
            anomalies=[{"type": "high_memory", "actual_mb": 900.0, "expected_mb": 300.0}, {"type": "zombie", "ppid": 1, "risk": "high"}],
        )
        live = {"processes": [{"pid": 501, "ppid": 1, "name": "mcp-github"}, {"pid": 502, "ppid": 501, "name": "git", "cpu_pct": 0.5, "mem_mb": 4.0}]}
        rows = {p["pid"]: p for p in runtime_health.machine_processes(_machine_snapshot([_machine_tool(processes=[proc], live=live)]))}
        mcp = rows[501]
        assert mcp["process_type"] == "mcp-server" and mcp["ppid"] == 1
        assert mcp["zombie_risk"] == "high" and mcp["cleanup_cmd"] == "pkill -f mcp-github"
        assert "sk-ant-api03" not in mcp["cmdline"]
        assert [(a["kind"], a["severity"], a["label"]) for a in mcp["anomalies"]] == [("high_memory", "warn", "High memory"), ("zombie", "crit", "Zombie process")]
        assert mcp["anomalies"][0]["text"] == "High memory: 900 MB, expected 300 MB"
        assert "parent PID 1" in mcp["anomalies"][1]["text"]
        # A child the live monitor follows and the scan does not match still shows, under its parent.
        assert rows[502]["ppid"] == 501 and rows[502]["parent_name"] == "mcp-github" and rows[502]["process_type"] is None

    def test_a_cmdline_is_cut_to_one_short_line(self):
        proc = _mproc(7, cmdline="python\n" + "x" * 500)
        row = runtime_health.machine_processes(_machine_snapshot([_machine_tool(processes=[proc])]))[0]
        assert "\n" not in row["cmdline"] and len(row["cmdline"]) <= runtime_health.MACHINE_CMDLINE_CHARS

    def test_a_process_without_a_reported_parent_asks_the_system(self, monkeypatch):
        monkeypatch.setattr(runtime_health, "_parent_pid", lambda pid: 77 if pid == 8 else None)
        rows = {p["pid"]: p for p in runtime_health.machine_processes(_machine_snapshot([_machine_tool(processes=[_mproc(8), _mproc(77, "claude")])]))}
        assert rows[8]["ppid"] == 77 and rows[8]["parent_name"] == "claude"
        assert rows[77]["ppid"] is None and rows[77]["parent_name"] is None

    def test_no_alert_on_a_healthy_machine(self):
        assert self._alerts([_mproc(1), _mproc(2, kind="subagent", mem="500")]) == []

    @staticmethod
    def _alerts(processes, live=None):
        snapshot = _machine_snapshot([_machine_tool(processes=processes, live=live)])
        return runtime_health.machine_alerts(runtime_health.machine_processes(snapshot))

    def test_subagents_over_2_gb_of_ram(self):
        procs = [_mproc(10 + i, kind="subagent", mem="900") for i in range(3)]
        alerts = self._alerts(procs)
        assert [(a["kind"], a["severity"]) for a in alerts] == [("subagent_ram", "crit")]
        assert alerts[0]["text"] == "Subagents use 2.7 GB of RAM, more than 2 GB"
        assert alerts[0]["pids"] == [10, 11, 12] and alerts[0]["pid"] is None and alerts[0]["tool"] == "claude-code"

    def test_an_mcp_server_whose_parent_is_gone(self):
        orphan = _mproc(20, "mcp-fs", kind="mcp-server", cleanup_cmd="pkill -f mcp-fs")
        live = {"processes": [{"pid": 20, "ppid": 1, "name": "mcp-fs"}]}
        # A catalog risk alone is not a dead parent.
        risky = _mproc(21, "mcp-ok", kind="mcp-server", zombie_risk="high")
        live["processes"].append({"pid": 21, "ppid": 300, "name": "mcp-ok"})
        alerts = self._alerts([orphan, risky], live)
        assert [(a["kind"], a["pid"], a["action"]) for a in alerts] == [("orphan_mcp", 20, "pkill -f mcp-fs")]
        assert alerts[0]["text"] == "1 MCP server has no parent process and may be orphaned"

    def test_headless_browsers_and_many_anomalies(self):
        browsers = [_mproc(30, "chrome-headless-shell"), _mproc(31, "chromium", kind="browser")]
        noisy = [_mproc(40 + i, anomalies=[{"type": "cpu_spike"}, {"type": "long_running"}]) for i in range(3)]
        alerts = {a["kind"]: a for a in self._alerts(browsers + noisy)}
        assert set(alerts) == {"headless_browser", "anomalies"}
        assert alerts["headless_browser"]["severity"] == "info" and alerts["headless_browser"]["action"] == "kill 30 31"
        assert alerts["anomalies"]["text"] == "6 process anomalies in 3 processes"

    def test_meta_tools_are_left_out(self):
        snapshot = _machine_snapshot([_machine_tool("context", processes=[_mproc(3)], live={"session_count": 1}, meta=True)])
        m = self._health(snapshot)
        assert runtime_health.machine_processes(snapshot) == []
        assert m["monitor"]["per_tool"] == [] and m["pipeline"]["freshness"] == []

    @staticmethod
    def _after_health_refresh(db, store, **options):
        ready = threading.Event()
        reader = db.history_store.reader
        read = reader.read

        def watch(view, params):
            try:
                return read(view, params)
            finally:
                if view == "hooks.activity":
                    ready.set()

        reader.read = watch
        try:
            runtime_health.compute_health(db, store, **options)
            assert ready.wait(5), "Health did not finish its history reads"
            deadline = time.monotonic() + 5.0
            while time.monotonic() < deadline:
                with runtime_health._health_cache_lock:
                    if not runtime_health._health_cache[reader]["refreshing"]:
                        break
                time.sleep(0.01)
            return runtime_health.compute_health(db, store, **options)
        finally:
            reader.read = read

    def test_pipeline_reads_the_sink_the_receiver_the_ingesters_and_data_quality(self, db):
        from aictl.dashboard.ingester_runner import IngesterHandle

        db.insert("data_quality_status", component="ingester:cursor", status="failed", kind="ingester",
                  severity="error", message="poll raised", detail='{"error":"disk gone"}', updated_at=990.0)
        db.insert("data_quality_status", component="sink", status="ok", kind="sink", message="fine", updated_at=995.0)
        sink = SimpleNamespace(stats=lambda: {"total_emitted": 120, "total_flushed": 100, "total_dropped": 20, "is_flooding": True, "flood_drop_count": 3, "buffer_size": 0, "metrics_tracked": 9})
        otel = SimpleNamespace(status=lambda: {"metrics_received": 5, "events_received": 6, "api_calls_total": 7, "api_errors_total": 1, "errors": 0, "dropped": 2, "last_receive_at": 1000.0, "active": True})
        ingesters = {
            "cursor": IngesterHandle(name="cursor", enabled=True, source_path=Path("/x/cursor.db"), source_exists=True, ingester=SimpleNamespace(last_poll_ts=980.0, last_poll_inserted=4)),
            "copilot": IngesterHandle(name="copilot", enabled=False, source_path=Path("/x/c.db"), source_exists=False, ingester=None),
        }
        store = SimpleNamespace(snapshot=_machine_snapshot([]), _sink=sink, history_store=db.history_store)
        m = self._after_health_refresh(db, store, otel=otel, ingesters=ingesters, stream_clients=2, now=1010.0)
        pipe = m["pipeline"]
        assert pipe["sink"] == {"emitted": 120, "flushed": 100, "dropped": 20, "flood": True, "flood_drops": 3, "buffered": 0, "tracked": 9}
        assert pipe["otel_receiver"]["api_calls_total"] == 7 and pipe["otel_receiver"]["active"] is True
        by_name = {i["name"]: i for i in pipe["ingesters"]}
        assert (by_name["cursor"]["status"], by_name["cursor"]["error"], by_name["cursor"]["last_ok"]) == ("failed", "disk gone", None)
        assert by_name["cursor"]["rows"] is None  # no confirmed completed poll
        assert by_name["copilot"]["status"] == "off" and by_name["copilot"]["error"] is None
        assert [q["component"] for q in pipe["data_quality"]] == ["sink", "ingester:cursor"]  # newest first
        assert pipe["data_quality"][1]["severity"] == "error" and pipe["data_quality"][1]["text"] == "poll raised"
        assert pipe["stream"] == {"connected_clients": 2, "snapshot_ts": 1000.0, "snapshot_age_s": 10.0}
        assert pipe["self"]["db_bytes"] is None
        assert pipe["self"]["db_rows"] == sum(pipe["self"]["db_tables"].values())

    def test_pipeline_counts_each_tools_hook_events_of_the_last_day(self, db):
        db.insert("events", ts=1000.0, tool="copilot-cli", kind="hook:PreToolUse")
        db.insert("events", ts=1005.0, tool="copilot-cli", kind="hook:Stop")
        db.insert("events", ts=1010.0 - 90000, tool="claude-code", kind="hook:Stop")  # older than a day
        db.insert("events", ts=1001.0, tool="claude-code", kind="file_modified")  # not a hook
        db.insert("events", ts=1002.0, tool="claude-code", kind="hook:Stop", detail='{"_aictl_verify":1}')
        store = SimpleNamespace(snapshot=None, history_store=db.history_store)
        hooks = self._after_health_refresh(db, store, now=1010.0)["pipeline"]["hooks"]
        assert hooks == {"copilot-cli": {"count": 2, "last_fire_ts": 1005.0}}

    def test_history_counts_are_read_once_a_minute(self, db, monkeypatch):
        calls = []
        reader = db.history_store.reader
        real = reader.read
        monkeypatch.setattr(reader, "read", lambda view, params: calls.append(view) or real(view, params))
        store = SimpleNamespace(snapshot=None, history_store=db.history_store)
        runtime_health.compute_health(db, store, now=1010.0)
        runtime_health.compute_health(db, store, now=1010.0)
        assert calls.count("health.totals") == 1

    def test_freshness_comes_from_telemetry_and_the_live_monitor(self):
        telemetry = [{"tool": "claude-code", "source": "stats-cache", "confidence": 0.9, "errors": [{"message": "overloaded key=sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123"}, {"message": "x"}]}]
        snap = _machine_snapshot([_machine_tool(live={"last_seen_at": 1001.0, "session_count": 1}), _machine_tool("codex-cli")], tool_telemetry=telemetry)
        rows = {f["tool"]: f for f in self._health(snap)["pipeline"]["freshness"]}
        assert (rows["claude-code"]["last_seen"], rows["claude-code"]["source"], rows["claude-code"]["confidence"], rows["claude-code"]["errors"]) == (1001.0, "stats-cache", 0.9, 2)
        assert "sk-ant-api03" not in rows["claude-code"]["last_error"]
        assert rows["codex-cli"] == {"tool": "codex-cli", "label": projection_utils._label("codex-cli"), "last_seen": None, "source": "discovery", "confidence": None, "errors": 0, "last_error": None}

    def test_no_snapshot_and_no_store_still_answer(self):
        m = runtime_health.compute_health(None, SimpleNamespace(snapshot=None), now=5.0)
        assert runtime_health.machine_processes(None) == [] and runtime_health.machine_alerts([]) == []
        assert m["pipeline"]["stream"]["snapshot_age_s"] is None and m["pipeline"]["sink"] is None
        assert m["pipeline"]["data_quality"] == [] and m["pipeline"]["ingesters"] == []

    def test_the_board_answer_stays_without_the_machine_block(self, db):
        assert "machine" not in _board(db)

# ─── /api/board/context ───────────────────────────────────────────


def _cfile(path, kind="instructions", tokens=100, scope="project", sent="yes", when="every-call", mtime=0.0, size=None):
    from aictl.tools import ResourceFile

    return ResourceFile(path=path, kind=kind, size=tokens * 4 if size is None else size, tokens=tokens, scope=scope, sent_to_llm=sent, loaded_when=when, mtime=mtime)


def _ctool(tool="claude-code", files=()):
    return SimpleNamespace(tool=tool, label=projection_utils._label(tool), files=list(files))


def _csnap(tools, **extra):
    return SimpleNamespace(
        root=extra.pop("root", "/r"),
        tools=tools,
        tool_configs=extra.pop("tool_configs", []),
        tool_telemetry=extra.pop("tool_telemetry", []),
        agent_memory=extra.pop("agent_memory", []),
        **extra,
    )


class TestContext:
    NOW = 1_800_000_000.0

    @pytest.fixture(autouse=True)
    def _fresh_memo(self):
        context_projection._context_memo.clear()
        context_projection._context_db_memo.clear()

    @pytest.fixture
    def fixed_calendar(self, monkeypatch):
        from datetime import datetime, timezone

        class UTCDateTime(datetime):
            @classmethod
            def fromtimestamp(cls, timestamp, tz=timezone.utc):
                return super().fromtimestamp(timestamp, tz)

            def timestamp(self):
                return datetime.timestamp(self.replace(tzinfo=timezone.utc))

        monkeypatch.setattr(context_projection, "datetime", UTCDateTime)

    def _ctx(self, snapshot, db=None, tools=None):
        return context_projection.compute_context(db, SimpleNamespace(snapshot=snapshot), tools, now=self.NOW)

    def _tools(self):
        claude = _ctool(
            "claude-code",
            [
                _cfile("/home/me/.claude/CLAUDE.md", tokens=200, scope="global"),
                _cfile("/r/alpha/CLAUDE.md", tokens=100, mtime=self.NOW - 30),
                _cfile("/r/beta/CLAUDE.md", tokens=40, mtime=self.NOW - 3600),
                _cfile("/r/alpha/.claude/skills/review/SKILL.md", kind="skills", tokens=60, sent="on-demand", when="on-demand"),
                _cfile("/home/me/.claude/projects/x/s.jsonl", kind="transcript", tokens=5000, scope="shadow", sent="no", when=""),
            ],
        )
        codex = _ctool("codex-cli", [_cfile("/home/me/.codex/AGENTS.md", tokens=70, scope="global", sent="partial", when="session-start")])
        return [claude, codex, _ctool("aictl", [_cfile("/home/me/.aictl/x.toml", tokens=9, scope="global")])]

    def test_budget_sets_always_loaded_against_each_tools_model_window(self):
        snap = _csnap(self._tools(), tool_configs=[{"tool": "claude-code", "model": "claude-opus-5"}])
        rows = {b["tool"]: b for b in self._ctx(snap)["budget"]["tools"]}
        assert set(rows) == {"claude-code", "codex-cli"}, "aictl's own files are never sent to a model"
        cc = rows["claude-code"]
        assert (cc["model"], cc["model_from"], cc["window"], cc["window_assumed"]) == ("claude-opus-5", "settings", 1_000_000, False)
        # Global 200 plus the largest project (alpha: 100 always + 60 on demand).
        assert (cc["always"], cc["on_demand"], cc["max_potential"]) == (300, 60, 360)
        assert cc["always_share"] == round(300 / 1_000_000, 4)
        assert cc["largest_project"] == "alpha" and cc["never_sent_files"] == 1
        assert [(p["project"], p["tokens"], p["estimate"]) for p in cc["projects"]] == [("alpha", 160, 360), ("beta", 40, 240)]
        cx = rows["codex-cli"]
        # No model and no limit: nothing is assumed, and the row says so.
        assert (cx["model"], cx["window"], cx["window_assumed"]) == (None, None, False)
        assert cx["window_note"] == "no model observed or set" and cx["potential_share"] is None
        assert (cx["always"], cx["conditional"]) == (0, 70)

    def test_the_budget_uses_the_model_the_calls_used_not_the_setting(self, monkeypatch):
        """Found on real data: settings said "sonnet", so every tool got an assumed 200,000 window
        and the potential share read 145.8%, while the sessions ran other models."""
        rows = [
            {"node_id": "n", "day": "2023-11-14", "model": "claude-opus-5", "tool": "claude-code", "calls": 3, "input": 10,
             "output": 5, "cache_read": 900, "cache_write": 0, "stored": None, "ri": 10, "ro": 5, "rcr": 900, "rcw": 0,
             "last_ts": self.NOW - 60},
            {"node_id": "n", "day": "2023-11-14", "model": "unpriced-x", "tool": "claude-code", "calls": 1, "input": 1,
             "output": 1, "cache_read": 0, "cache_write": 0, "stored": None, "ri": 1, "ro": 1, "rcr": 0, "rcw": 0,
             "last_ts": self.NOW - 60},
        ]
        monkeypatch.setattr(context_projection, "_context_db_parts", lambda *a, **k: {
            "daily": context_projection._daily_from_rows(rows, self.NOW), "growth": [],
            "observed": context_projection.observed_models(rows)})
        snap = _csnap(self._tools(), tool_configs=[{"tool": "claude-code", "model": "sonnet"}])
        cc = next(b for b in self._ctx(snap)["budget"]["tools"] if b["tool"] == "claude-code")
        assert (cc["model"], cc["model_from"], cc["window"]) == ("claude-opus-5", context_projection.OBSERVED_MODEL, 1_000_000)
        assert cc["models_observed"] == [{"model": "claude-opus-5", "tokens": 915, "window": 1_000_000},
                                         {"model": "unpriced-x", "tokens": 2, "window": None}]
        assert cc["potential_share"] == round(360 / 1_000_000, 4)
        # A set model whose limit no source states gives no share, and says why.
        snap = _csnap(self._tools(), tool_configs=[{"tool": "codex-cli", "model": "sonnet"}])
        cx = next(b for b in self._ctx(snap)["budget"]["tools"] if b["tool"] == "codex-cli")
        assert (cx["window"], cx["window_note"], cx["always_share"]) == (None, "no context limit is known for sonnet", None)

    def test_each_file_names_the_live_sessions_it_can_affect(self, monkeypatch):
        from aictl import tree_walk

        links = {"/r/alpha": {"git_root": "/r/alpha", "sessions": ["s1", "s2"], "files": [{"path": "/r/alpha/CLAUDE.md", "sessions": ["s2", "s1"]}]}}
        monkeypatch.setattr(tree_walk, "session_links", lambda: links)
        files = {f["path"]: f for t in self._ctx(_csnap(self._tools()))["files"] for f in t["files"]}
        assert files["/r/alpha/CLAUDE.md"]["sessions"] == ["s1", "s2"]
        assert files["/r/beta/CLAUDE.md"]["sessions"] == []

    def test_a_model_without_settings_comes_from_telemetry(self):
        tel = [{"tool": "codex-cli", "by_model": {"gpt-5": {"input_tokens": 10}, "o3": {"input_tokens": 90}}}]
        cx = next(b for b in self._ctx(_csnap(self._tools(), tool_telemetry=tel))["budget"]["tools"] if b["tool"] == "codex-cli")
        assert (cx["model"], cx["model_from"], cx["window"]) == ("o3", "most used", None)
        assert cx["window_note"] == "no context limit is known for o3"

    def test_categories_count_only_files_the_model_loads(self):
        """Found on a fleet board: transcripts and databases counted as "never sent" context, a billion
        tokens for Copilot CLI and a "credentials" row. Only files a tool loads are context."""
        cats = {c["tool"]: c for c in self._ctx(_csnap(self._tools()))["categories"]}
        kinds = {k["kind"]: k for k in cats["claude-code"]["kinds"]}
        assert set(kinds) == {"instructions", "skills"}, "a transcript is never context"
        assert (kinds["instructions"]["files"], kinds["instructions"]["tokens"], kinds["instructions"]["always"]) == (3, 340, 340)
        assert kinds["skills"]["on_demand"] == 60 and kinds["instructions"]["bytes"] == 340 * 4
        cc = cats["claude-code"]
        assert (cc["files"], cc["tokens"], cc["always"], cc["on_demand"], cc["conditional"]) == (4, 400, 340, 60, 0)
        assert "never_sent" not in cc
        only_logs = _ctool("gemini-cli", [_cfile("/h/.gemini/logs/a.log", kind="logs", sent="no", when=""),
                                          _cfile("/h/.gemini/oauth.json", kind="credentials", sent="no", when=""),
                                          _cfile("/h/.gemini/x.bin", kind="hidden", sent="unknown", when="")])
        assert self._ctx(_csnap([only_logs]))["categories"] == [], "a tool with no context files has no row"

    def test_the_map_rows_carry_scope_project_and_policy(self):
        m = self._ctx(_csnap(self._tools()))["map"]
        assert m["total"] == 470 and m["policy"] == {"yes": 340, "on-demand": 60, "conditional": 70}
        keys = {(r["tool"], r["kind"], r["scope"], r["project"], r["policy"]): r["tokens"] for r in m["rows"]}
        assert keys[("claude-code", "instructions", "global", "(global)", "yes")] == 200
        assert keys[("claude-code", "instructions", "project", "alpha", "yes")] == 100
        assert not any(k[1] == "transcript" for k in keys), "a transcript is never context"
        assert {"project": "alpha", "kind": "skills", "name": "review", "tokens": 60} in m["items"], "SKILL.md takes its folder's name"

    def test_a_reported_node_names_the_repository_of_a_project_file(self):
        """A reported inventory has no root here: a project file is named by the folder that holds
        its tool folder, on Windows paths too."""
        files = [_cfile(r"C:\Users\me\src\billing\.github\copilot-instructions.md", tokens=50),
                 _cfile("/home/me/work/web/.claude/CLAUDE.md", tokens=20)]
        m = self._ctx(_csnap([_ctool("copilot-cli", files)], root=""))["map"]
        assert {r["project"] for r in m["rows"]} == {"billing", "web"}

    def test_map_items_keep_the_largest_and_sum_the_rest(self):
        many = _ctool("claude-code", [_cfile(f"/r/alpha/rules/r{i:02d}.md", kind="rules", tokens=100 + i) for i in range(20)])
        items = [i for i in self._ctx(_csnap([many]))["map"]["items"] if i["project"] == "alpha"]
        assert len(items) == context_projection.CONTEXT_MAP_ITEMS + 1
        assert items[0]["name"] == "r19" and items[-1] == {"project": "alpha", "kind": "rules", "name": "(other)", "tokens": sum(100 + i for i in range(5))}

    def test_files_carry_every_field_and_a_recent_change(self):
        files = {f["tool"]: f for f in self._ctx(_csnap(self._tools()))["files"]}
        rows = {r["path"]: r for r in files["claude-code"]["files"]}
        alpha = rows["/r/alpha/CLAUDE.md"]
        assert alpha["recent"] is True and rows["/r/beta/CLAUDE.md"]["recent"] is False
        assert (alpha["kind"], alpha["scope"], alpha["project"], alpha["size"], alpha["tokens"]) == ("instructions", "project", "alpha", 400, 100)
        assert (alpha["sent_to_llm"], alpha["loaded_when"], alpha["load"], alpha["name"]) == ("yes", "every-call", "always", "CLAUDE.md")
        assert files["claude-code"]["files"][0]["tokens"] == 200, "largest first"
        assert rows["/home/me/.claude/CLAUDE.md"]["mtime"] is None, "no mtime is not known, not 1970"

    def test_files_list_context_and_count_the_rest_by_kind(self):
        tool = _ctool("copilot-cli", [
            _cfile("/h/.copilot/copilot-instructions.md", tokens=50, scope="global"),
            *[_cfile(f"/h/.copilot/session-state/{i}.jsonl", kind="transcript", tokens=9000, sent="no", when="", size=10) for i in range(3)],
            _cfile("/h/.copilot/x.db", kind="database", tokens=500, sent="no", when="", size=7),
            _cfile("/h/.copilot/.cred", kind="hidden", tokens=5, sent="unknown", when="", size=1),
        ])
        from test_contract import validate_detail

        out = context_projection._context_from_snapshot(_csnap([tool]), None, self.NOW, True, {
            "daily": context_projection._context_daily_empty(self.NOW), "growth": [], "observed": {}})
        validate_detail("/api/board/context", out)
        f = out["files"][0]
        assert (f["count"], [r["path"] for r in f["files"]]) == (1, ["/h/.copilot/copilot-instructions.md"])
        assert f["excluded"] == [{"kind": "transcript", "policy": "no", "files": 3, "bytes": 30},
                                 {"kind": "database", "policy": "no", "files": 1, "bytes": 7},
                                 {"kind": "hidden", "policy": "unknown", "files": 1, "bytes": 1}]

    def test_a_reported_inventory_does_not_claim_zero_sessions(self):
        """Live sessions come from this machine's discovery; a reported node's file says not reported."""
        snapshot = _csnap(self._tools())
        out = context_projection._context_from_snapshot(snapshot, None, self.NOW, True, {"daily": {}, "growth": [], "observed": {}})
        assert all(r["sessions"] is None for t in out["files"] for r in t["files"])

    def test_fleet_memory_growth_of_each_node_shares_one_time_axis(self):
        """With three nodes, each bin's sample kept its own time, so the chart drew each node's
        series as dots between the other nodes' times. Samples now sit at their bin's start."""
        from aictl.dashboard import scoped_history

        width = context_projection.CONTEXT_GROWTH_S / context_projection.CONTEXT_GROWTH_POINTS
        start = (self.NOW // width - 2) * width
        growth = [{"node_id": node, "ts": start + offset, "mem_tokens": 10 * i, "memory_entries": i}
                  for i, (node, offset) in enumerate([("a", 5), ("b", 700), ("c", 4000), ("a", width + 1)])]
        history = SimpleNamespace(read=lambda name, **_: growth if name == "context.growth" else [])
        out = scoped_history._reported_context(history, None, self.NOW)
        axes = {part["node_id"]: [g["ts"] for g in part["memory"]["growth"]] for part in out["nodes"]}
        assert axes == {"a": [start, start + width], "b": [start], "c": [start]}

    def test_a_long_file_list_is_cut_and_says_so(self, monkeypatch):
        monkeypatch.setattr(context_projection, "CONTEXT_MAX_FILES", 2)
        f = self._ctx(_csnap(self._tools()))["files"][0]
        assert (f["count"], f["truncated"], len(f["files"])) == (4, True, 2)

    def test_memory_entries_and_their_growth_from_the_history(self, kusto_store, fixed_calendar):
        from aictl.tools import MemoryEntry

        for i, (mt, me) in enumerate([(100, 1), (150, 2), (400, 3)]):
            kusto_store.insert("system_snapshots", ts=self.NOW - 3000 + i * 1000, mem_tokens=mt, memory_entries=me)
        kusto_store.insert("system_snapshots", ts=self.NOW - 30 * 86400, mem_tokens=1, memory_entries=1)
        mem = [MemoryEntry(source="claude-user-memory", profile="global", file="/home/me/.claude/CLAUDE.md", tokens=12, lines=4, mtime=self.NOW - 10)]
        out = self._ctx(_csnap(self._tools(), agent_memory=mem))["memory"]
        e = out["entries"][0]
        assert (e["name"], e["source_label"], e["profile"], e["tokens"], e["lines"], e["recent"]) == ("CLAUDE.md", "Claude user memory", "global", 12, 4, True)
        assert out["tokens"] == 12
        growth = self._ctx(_csnap([]), db=kusto_store)["memory"]["growth"]
        assert [(g["mem_tokens"], g["memory_entries"]) for g in growth] == [(100, 1), (150, 2), (400, 3)], "older than 7 days is left out"

    def test_lifetime_telemetry_keeps_quota_as_of_and_the_newest_errors(self):
        errors = [{"timestamp": f"2026-11-0{1 + i % 7}T00:00:{i:02d}", "type": "rate_limit", "message": f"e{i}"} for i in range(25)]
        tel = [
            {
                "tool": "copilot-cli", "source": "events-jsonl", "confidence": 0.9, "as_of": "2026-11-07", "input_tokens": 1000, "output_tokens": 200,
                "cache_read_tokens": 50, "cache_creation_tokens": 5, "total_sessions": 3, "total_messages": 40, "cost_usd": 0.0, "cost_quality": "unknown",
                "quota_state": {"premium_requests_used": 12, "total_api_duration_ms": 9000, "current_model": "gpt-5", "code_changes": {"lines_added": 5, "lines_removed": 2, "files_modified": 1}},
                "by_model": {"gpt-5": {"input_tokens": 1000, "output_tokens": 200, "requests": 7}}, "errors": errors,
            },
            {"tool": "claude-code", "input_tokens": 5, "cost_usd": 1.25, "cost_quality": "reported", "cost_reason": "stats-cache costUSD"},
        ]
        rows = {t["tool"]: t for t in self._ctx(_csnap([], tool_telemetry=tel))["telemetry"]}
        cp = rows["copilot-cli"]
        assert (cp["input"], cp["output"], cp["cache_read"], cp["cache_write"], cp["sessions"], cp["messages"]) == (1000, 200, 50, 5, 3, 40)
        assert cp["cost_usd"] is None, "a cost of 0 with no price source is not known"
        assert (cp["premium_requests"], cp["quota"]["api_duration_ms"], cp["quota"]["lines_added"], cp["as_of"]) == (12, 9000, 5, "2026-11-07")
        assert cp["by_model"] == [{"model": "gpt-5", "input": 1000, "output": 200, "cache_read": 0, "cache_write": 0, "requests": 7, "cost_usd": None}]
        assert len(cp["errors"]) == context_projection.CONTEXT_ERRORS
        assert cp["errors"][0]["ts"] >= cp["errors"][-1]["ts"], "newest first"
        assert (rows["claude-code"]["cost_usd"], rows["claude-code"]["cost_quality"]) == (1.25, "reported")

    def test_daily_usage_by_model_for_the_last_seven_days(self, kusto_store, fixed_calendar):
        for i, (ago, sid, tool, model, inp, out, cost) in enumerate([
            (60, "s1", "claude-code", SONNET, 100, 50, 0),
            (120, "s1", "claude-code", SONNET, 10, 5, 0.5),
            (90, "s2", "copilot-cli", "no-such-model", 7, 0, 0),
            (10 * 86400, "s3", "claude-code", SONNET, 999, 0, 0),
            (80, "s4", "copilot-vscode", HAIKU, 4000, 10, None),  # stored with no cost: none can be known
            (70, "s4", "copilot-vscode", HAIKU, 1, 1, 0),
        ]):
            kusto_store.insert("requests", id=i + 1, ts=self.NOW - ago, session_id=sid, tool=tool,
                               model=model, input_tokens=inp, output_tokens=out, cost_usd=cost, project_path="/r/alpha")
        daily = self._ctx(_csnap([]), db=kusto_store)["daily"]
        only = self._ctx(_csnap([]), db=kusto_store, tools=("claude-code",))["daily"]
        assert len(daily["days"]) == 7 and daily["days"][-1] == time.strftime("%Y-%m-%d", time.gmtime(self.NOW))
        rows = {r["model"]: r for r in daily["rows"]}
        son = rows[SONNET]
        assert (son["requests"], son["input"], son["output"], son["tokens"]) == (2, 110, 55, 165)
        assert son["cost_usd"] == round(0.5 + cost_usd(SONNET, 100, 50, 0, 0), 6), "a stored cost plus list price for the rest"
        assert rows["no-such-model"]["cost_usd"] is None, "no price is not $0"
        assert rows["no-such-model"]["cost_reason"] == "no list price"
        # A day of a model with calls whose cost cannot be known is not priced at list price on read.
        assert rows[HAIKU]["tokens"] == 4012 and rows[HAIKU]["cost_usd"] is None
        assert rows[HAIKU]["cost_reason"] == "VS Code does not report how much of the prompt was cached"
        assert "cost_reason" not in son
        assert [m["model"] for m in only["models"]] == [SONNET]

    def test_workflows_and_prompt_files_leave_test_fixtures_out(self):
        files = [
            _cfile("/r/alpha/.github/workflows/release.workflow.md", kind="workflows", tokens=30, sent="on-demand"),
            _cfile("/r/alpha/.github/prompts/review.prompt.md", kind="prompt", tokens=20, sent="on-demand"),
            _cfile("/r/alpha/.claude/commands/ship.md", kind="commands", tokens=10, sent="on-demand"),
            _cfile("/r/alpha/test/fixtures/x.prompt.md", kind="prompt", tokens=5),
        ]
        out = self._ctx(_csnap([_ctool("copilot-vscode", files)]))["workflows"]
        assert [(w["type"], w["name"], w["tool"]) for w in out] == [("prompt", "review", "copilot-vscode"), ("prompt", "ship", "copilot-vscode"), ("workflow", "release", "copilot-vscode")]

    def test_a_command_file_is_a_prompt_file_wherever_it_lies(self):
        """Found in fleet: the list was empty while the context window map counted 10 command files, Claude
        Code's scheduled tasks, filed as commands under no /commands/ folder."""
        files = [_cfile(f"/home/u/.claude/scheduled-tasks/{name}/SKILL.md", kind="commands", tokens=10, scope="global")
                 for name in ("nightly-build", "tower-heartbeat")]
        out = self._ctx(_csnap([_ctool("claude-code", files)]))["workflows"]
        assert [(w["type"], w["name"], w["tool"]) for w in out] == [
            ("prompt", "nightly-build", "claude-code"), ("prompt", "tower-heartbeat", "claude-code")]

    def test_prompt_files_of_one_name_name_their_repository(self):
        """Found on Windows: "create-chart" twice in a row, the only difference cut off the Path column."""
        files = [_cfile(rf"C:\Users\me\src\{repo}\.github\prompts\create-chart.prompt.md", kind="commands", tokens=20, sent="on-demand")
                 for repo in ("web", "api")]
        out = self._ctx(_csnap([_ctool("copilot-cli", files)], root=""))["workflows"]
        assert [(w["name"], w["project"]) for w in out] == [("create-chart", "api"), ("create-chart", "web")]

    def test_the_tool_filter_applies_to_every_per_tool_list(self):
        tel = [{"tool": "claude-code", "input_tokens": 1}, {"tool": "codex-cli", "input_tokens": 2}]
        out = self._ctx(_csnap(self._tools(), tool_telemetry=tel), tools=("codex-cli",))
        assert [b["tool"] for b in out["budget"]["tools"]] == ["codex-cli"]
        assert [f["tool"] for f in out["files"]] == ["codex-cli"] and [c["tool"] for c in out["categories"]] == ["codex-cli"]
        assert [t["tool"] for t in out["telemetry"]] == ["codex-cli"]
        assert {r["tool"] for r in out["map"]["rows"]} == {"codex-cli"}
        none = self._ctx(_csnap(self._tools(), tool_telemetry=tel), tools=())
        assert none["budget"]["tools"] == [] and none["telemetry"] == [] and none["files"] == []

    def test_no_snapshot_still_answers(self):
        out = context_projection.compute_context(None, SimpleNamespace(snapshot=None), now=self.NOW)
        assert out["budget"]["tools"] == [] and out["memory"]["entries"] == [] and out["map"]["total"] == 0
        assert len(out["daily"]["days"]) == 7 and out["daily"]["rows"] == []

    def test_the_answer_is_kept_for_each_snapshot_version(self, monkeypatch):
        calls = []
        real = context_projection.compute_context
        monkeypatch.setattr(context_projection, "compute_context", lambda *a, **k: calls.append(1) or real(*a, **k))
        store = SimpleNamespace(snapshot=_csnap(self._tools()), version=3)
        a = context_projection.context_bytes(None, store, "")
        assert context_projection.context_bytes(None, store, "") == a and len(calls) == 1
        context_projection.context_bytes(None, store, "tool=codex-cli")
        store.version = 4
        context_projection.context_bytes(None, store, "")
        assert len(calls) == 3

    def test_the_route_answers_this_machine_only_and_follows_the_tool_filter(self, tmp_path, monkeypatch):
        from aictl.dashboard.models import DashboardSnapshot, DashboardTool
        from aictl.dashboard.web_server import _DashboardHandler, _DashboardHTTPServer
        from aictl.orchestrator import AllowedPaths, SnapshotStore

        monkeypatch.setenv("HOME", str(tmp_path))
        store = SnapshotStore()
        root = str(tmp_path)
        cc = DashboardTool(tool="claude-code", label="Claude Code", files=[_cfile(root + "/alpha/CLAUDE.md", tokens=50)])
        cx = DashboardTool(tool="codex-cli", label="Codex CLI", files=[_cfile(root + "/alpha/AGENTS.md", tokens=20)])
        store.update(DashboardSnapshot(timestamp=time.time(), root=root, tools=[cc, cx]))
        srv = _DashboardHTTPServer(("127.0.0.1", 0), _DashboardHandler, store, AllowedPaths(), tmp_path)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            base = f"http://127.0.0.1:{srv.server_address[1]}/api/board/context"
            with urllib.request.urlopen(base, timeout=10) as resp:
                body = json.loads(resp.read())
            assert [b["tool"] for b in body["budget"]["tools"]] == ["claude-code", "codex-cli"]
            assert body["files"][0]["files"][0]["project"] == "alpha"
            with urllib.request.urlopen(base + "?tool=codex-cli", timeout=10) as resp:
                assert [b["tool"] for b in json.loads(resp.read())["budget"]["tools"]] == ["codex-cli"]
            req = urllib.request.Request(base, headers={"Host": "attacker.example"})
            with pytest.raises(urllib.error.HTTPError) as err:
                urllib.request.urlopen(req, timeout=10)
            assert err.value.code == 403
        finally:
            srv.shutdown()
            srv.server_close()


# ─── /api/board/agent/flow and /api/board/agent/transcript ────────


def _seed_flow(db: SeededStore, t: float, reply: str | None = None, second_prompt: str = "Now the tests") -> None:
    """A session read from the tool's own files: prompts, model calls, tool calls, a subagent and
    a compaction, and no hook or OpenTelemetry event."""
    conn = db
    _session(conn, "flow-s", "claude-code", "/p/flow", t, t + 600)
    _prompt(conn, t + 10, "flow-s", "claude-code", "/p/flow", text="Fix the parser")
    _prompt(conn, t + 50, "flow-s", "claude-code", "/p/flow", text="Explore the code", aid="sub-f")
    _prompt(conn, t + 200, "flow-s", "claude-code", "/p/flow", text=second_prompt)
    _request(conn, t + 11, "flow-s", "claude-code", "/p/flow", SONNET, i=100, o=20, cr=400, cw=10, duration=900, ttft_ms=300)
    _request(conn, t + 60, "flow-s", "claude-code", "/p/flow", HAIKU, i=10, o=5, aid="sub-f")
    _request(conn, t + 201, "flow-s", "claude-code", "/p/flow", SONNET, i=50, o=10, is_error=1, error_type="overloaded", http_status=529)
    _call(conn, t + 12, "flow-s", "claude-code", "/p/flow", "Bash", target="ls src", duration=40, input=json.dumps({"command": "ls src"}), result_summary="a.py")
    _call(conn, t + 202, "flow-s", "claude-code", "/p/flow", "Read", target="a.py", is_error=1)
    _insert(conn, "agents", agent_id="sub-f", session_id="flow-s", tool="claude-code", task="Explore", started_at=t + 50, ended_at=t + 90, completed=1)
    _insert(
        conn, "context_events", ts=t + 150, session_id="flow-s", tool="claude-code", kind="compaction", trigger="auto", before_tokens=1000, after_tokens=200, duration_ms=5000
    )
    if reply is not None:
        _insert(conn, "copilot_session_messages", session_id="flow-s", source_row_id=1, source_table="t", role="assistant", content=reply, ts=t + 13)



def _no_legacy(sid, since, until):
    return {}


class TestAgentFlow:
    def test_skill_evidence_separates_file_load_invocation_and_reported_context(self, db, monkeypatch):
        from datetime import datetime, timezone

        t = NOW - 60
        _seed_flow(db, NOW - DAY)
        db.insert("session_steps", step_key="inv", ts=t, session_id="flow-s", kind="skill",
                  name="testing", phase="invoked", source="skill.invoked")
        db.insert("session_steps", step_key="res", ts=t + 2, session_id="flow-s", kind="skill",
                  name="document", phase="resolved", source="session.skills_loaded")
        conn = db
        _insert(conn, "skill_uses", dedup_key="old", ts=t, session_id="flow-s", name="testing", trigger="agent-invoked")
        for sid in ("flow-s", "other"):
            _insert(conn, "session_loaded_files", session_id=sid, path=r"C:\repo\testing\SKILL.md", how="skill", ts=t)

        _, page = flow_projection.agent_flow(db, "flow-s", now=NOW, category="skills")
        assert [(r["name"], r["phase"]) for r in page["turns"]] == [
            ("testing", "invoked"), ("testing", "loaded"), ("document", "resolved")]
        assert page["scope"]["skills"] == ["document", "testing"]
        _, filtered = flow_projection.agent_flow(db, "flow-s", now=NOW, category="skills", skill_name="TESTING", skill_phase="loaded", limit=1)
        assert filtered["scope"]["matched"] == 1 and filtered["turns"][0]["source"] == "session_loaded_files"
        _, later = flow_projection.agent_flow(db, "flow-s", since=t+1, until=NOW, category="skills")
        assert [r["phase"] for r in later["turns"]] == ["resolved"]

        for i in range(8):
            db.insert("OTELTraces", SessionId="flow-s", TraceID="trace", SpanID=str(i), RowKey=f"skill:{i}",
                      StartTime=datetime.fromtimestamp(t + (i % 4), timezone.utc),
                      EndTime=datetime.fromtimestamp(t + 4, timezone.utc), ReportedContext={"skills": ["testing"]})
        _, spans = flow_projection.agent_flow(db, "flow-s", now=NOW, category="skills", skill_phase="reported")
        _, invoked = flow_projection.agent_flow(db, "flow-s", now=NOW, category="skills", skill_phase="invoked")
        assert len(spans["turns"]) == 1 and spans["turns"][0]["reported_spans"] == 8
        assert len(invoked["turns"]) == 1

    def test_user_prompt_filter_prefers_authored_messages_and_never_uses_delegation_text(self, db):
        t = NOW - 10
        _seed_flow(db, NOW - DAY)
        for key, ts, kind, role, text in (
            ("p", t, "message", "user", "Actual question about Kusto"),
            ("a", t + 1, "message", "assistant", "Assistant output"),
            ("d", t + 2, "agent_prompt", "user", "Internal assignment"),
        ):
            db.insert("session_steps", step_key=key, ts=ts, session_id="flow-s", kind=kind,
                      source=f"{role}.message", role=role, text_status="captured", text=text)
        _, result = flow_projection.agent_flow(db, "flow-s", now=NOW, category="prompts", legacy_flow=_no_legacy)
        assert [(r["step_key"], r["message"]) for r in result["turns"]] == [("p", "Actual question about Kusto")]
        db.capture = "metadata"
        _, result = flow_projection.agent_flow(db, "flow-s", now=NOW, category="prompts", q="Kusto", legacy_flow=_no_legacy)
        assert result["turns"] == []

    def test_the_turns_copilot_keeps_only_in_its_store_are_the_prompts_and_replies(self, db):
        # A Copilot session whose events file is gone: its turns come from session-store.db, marked so.
        t = NOW - 10
        _seed_flow(db, NOW - DAY)
        for key, ts, role, text in (("sp", t, "user", "Question from the store"), ("sa", t + 1, "assistant", "Reply from the store")):
            db.insert("session_steps", step_key=key, ts=ts, session_id="flow-s", kind="message",
                      source="copilot-session-store", role=role, text_status="captured", text=text)
        _, flow = flow_projection.agent_flow(db, "flow-s", now=NOW, legacy_flow=_no_legacy)
        assert [e["message"] for e in flow["turns"] if e["type"] == "user_message"] == ["Question from the store"]
        assert [e["response"] for e in flow["turns"] if e["type"] == "api_response"] == ["Reply from the store"]

    def test_combined_filters_precede_event_limit_but_do_not_shrink_totals(self, db):
        _seed_flow(db, NOW - DAY)
        _, flow = flow_projection.agent_flow(db, "flow-s", now=NOW, category="tools", q="parser", limit=1)
        assert flow["scope"]["matched"] == 0 and flow["summary"]["total_tool_uses"] == 2
        _, flow = flow_projection.agent_flow(db, "flow-s", now=NOW, q="ls src", tool_name="Bash", limit=1)
        assert [e["to"] for e in flow["turns"]] == ["Bash"]
        assert flow["scope"]["matched"] == 1 and flow["scope"]["total"] == 13
        assert flow["scope"]["agents"] == ["sub-f"] and flow["scope"]["tools"] == ["Bash", "Read"]
        _, flow = flow_projection.agent_flow(db, "flow-s", now=NOW, failed=True, limit=1)
        assert flow["scope"]["matched"] == 2 and flow["summary"]["omitted_events"] == 1
        assert flow["session_kql_url"] is None

    def test_the_store_alone_gives_the_turns_and_the_summary(self, db):
        t = NOW - DAY
        _seed_flow(db, t)
        status, flow = flow_projection.agent_flow(db, "flow-s", now=NOW)
        assert status == 200
        kinds = [e["type"] for e in flow["turns"]]
        # A subagent's span begins with the task prompt its main agent stored for it.
        assert kinds == [
            "session_start", "user_message", "api_call", "tool_use", "subagent", "task_prompt", "api_call",
            "subagent_end", "compaction", "user_message", "api_call", "tool_use", "session_end",
        ]
        first = flow["turns"][1]
        assert first["message"] == "Fix the parser"
        assert first["tokens"] == {"input": 110, "output": 25, "cache_read": 400, "cache_creation": 10}
        assert first["api_calls"] == 2
        assert first["end_ts"] == t + 150 + 5
        bash = flow["turns"][3]
        assert bash["to"] == "Bash" and bash["success"] is True and bash["duration_ms"] == 40
        assert json.loads(bash["params"]) == {"command": "ls src"} and bash["result_summary"] == "a.py"
        assert flow["turns"][4]["prompt"] == "Explore the code" and flow["turns"][4]["to"] == "Explore"
        task = flow["turns"][5]
        assert (task["agent_id"], task["message"], task["source"]) == ("sub-f", "Explore the code", "store")
        assert flow["turns"][7]["duration_ms"] == 40_000 and flow["turns"][7]["completed"] is True
        assert flow["turns"][8]["before_tokens"] == 1000 and flow["turns"][8]["after_tokens"] == 200
        failed_call = flow["turns"][10]
        assert failed_call["is_error"] is True and failed_call["error_type"] == "overloaded" and failed_call["http_status"] == 529
        assert flow["turns"][11]["success"] is False
        assert "ttft_ms" not in flow["turns"][6] and flow["turns"][2]["ttft_ms"] == 300
        assert [e["cum_tokens"] for e in flow["turns"] if e["type"] == "api_call"] == [120, 135, 195]
        assert flow["turns"][10]["rt_tokens"] == 60
        assert flow["summary"] == {
            **flow["summary"],
            "total_turns": 2,
            "total_api_calls": 3,
            "total_tool_uses": 2,
            "subagents": 1,
            "hooks": 0,
            "compactions": 1,
            "errors": 2,
            "cumulative_tokens": 195,
            "largest_turn_tokens": 135,
            "ttft_ms": 300,
            "ttft_calls": 1,
            "source": "store",
            "omitted_events": 0,
        }

    def test_a_field_the_store_does_not_know_stays_absent(self, db):
        _seed_flow(db, NOW - DAY)
        _, flow = flow_projection.agent_flow(db, "flow-s", now=NOW)
        read = next(e for e in flow["turns"] if e.get("to") == "Read")
        assert "params" not in read and "result_summary" not in read and "input_preview" not in read
        assert not any(e["type"] == "api_response" for e in flow["turns"])

    def test_hook_events_merge_without_duplicates(self, db):
        t = NOW - DAY
        _seed_flow(db, t, second_prompt="")
        conn = db
        _event(conn, t + 10.4, "flow-s", "hook:UserPromptSubmit", {"prompt": "Fix the parser"})
        _event(conn, t + 12.2, "flow-s", "hook:PreToolUse", {"tool_name": "Bash", "tool_input": {"command": "ls src"}})
        _event(conn, t + 12.3, "flow-s", "hook:PostToolUse", {"tool_name": "Bash", "tool_response": "a.py"})
        _event(conn, t + 200.5, "flow-s", "hook:UserPromptSubmit", {"prompt": "Now the tests"})
        _event(conn, t + 400, "flow-s", "hook:UserPromptSubmit", {"prompt": "One more thing"})

        _, flow = flow_projection.agent_flow(db, "flow-s", now=NOW)
        prompts = [e for e in flow["turns"] if e["type"] == "user_message"]
        assert [p["message"] for p in prompts] == ["Fix the parser", "Now the tests", "One more thing"]
        assert prompts[1]["redacted"] is False and prompts[1]["source"] == "store+hooks"
        assert [e["to"] for e in flow["turns"] if e["type"] == "tool_use"] == ["Bash", "Read"]
        assert flow["summary"]["source"] == "store+hooks"
        assert flow["summary"]["total_turns"] == 3 and flow["summary"]["total_tool_uses"] == 2

    def test_a_subagent_id_gives_its_own_steps_and_whole_gives_the_session(self, db):
        _seed_flow(db, NOW - DAY)
        _, main = flow_projection.agent_flow(db, "flow-s", now=NOW)
        status, sub = flow_projection.agent_flow(db, "sub-f", now=NOW)
        assert status == 200 and sub["session_id"] == "flow-s" and sub["flow_scope"]["kind"] == "agent"
        assert {e.get("agent_id") for e in sub["turns"]} == {"sub-f"}
        assert sub["summary"]["total_api_calls"] == 1 and sub["summary"]["total_turns"] == 1
        _, whole = flow_projection.agent_flow(db, "sub-f", now=NOW, whole=True)
        assert whole["turns"] == main["turns"]

    def test_the_range_and_the_event_limit(self, db, monkeypatch):
        t = NOW - DAY
        _seed_flow(db, t)
        _, part = flow_projection.agent_flow(db, "flow-s", since=t + 100, until=t + 300, now=NOW)
        assert [e["type"] for e in part["turns"]] == ["compaction", "user_message", "api_call", "tool_use"]
        # A range that starts later still numbers turns and requests from the session's start (the store counts
        # what lies before it: a subagent's task prompt is no turn), and gives no step number it cannot count.
        assert [(e["type"], e["turn_index"], e.get("request_n")) for e in part["turns"]] == [
            ("compaction", 1, None), ("user_message", 2, None), ("api_call", 2, 3), ("tool_use", 2, None)]
        assert all("step_n" not in e for e in part["turns"]) and not part["summary"]["step_numbers"]
        assert (part["summary"]["session_turns"], part["summary"]["session_requests"]) == (2, 3)
        monkeypatch.setattr(flow_projection, "MAX_FLOW_EVENTS", 3)
        _, cut = flow_projection.agent_flow(db, "flow-s", now=NOW)
        assert [e["type"] for e in cut["turns"]] == ["api_call", "tool_use", "session_end"]
        assert cut["summary"]["omitted_events"] == 10 and cut["summary"]["event_count"] == 13
        assert cut["summary"]["cumulative_tokens"] == 195 and cut["turns"][0]["cum_tokens"] == 195
        _, window = flow_projection.agent_flow(db, "flow-s", now=NOW, offset=9, limit=2)
        assert [(e["type"], e["turn_index"]) for e in window["turns"]] == [("user_message", 2), ("api_call", 2)]
        assert {k: window["summary"][k] for k in ("offset", "shown_events", "omitted_events", "matched_events")} == {
            "offset": 9, "shown_events": 2, "omitted_events": 9, "matched_events": 13}
        assert flow_projection.agent_flow(db, "flow-s", now=NOW, offset=99)[1]["turns"] == []
        marks = [(m["turn"], m["offset"], m["events"], m["tokens"], m["tools"], m["errors"], m["subagents"], m["prompt"])
                 for m in cut["summary"]["turn_marks"]]
        assert marks == [(0, 0, 1, 0, 0, 0, 0, ""), (1, 1, 8, 135, 1, 0, 1, "Fix the parser"),
                         (2, 9, 4, 60, 1, 2, 0, "Now the tests")]

    def test_an_unknown_agent_is_404(self, db):
        assert flow_projection.agent_flow(db, "nobody", now=NOW, legacy_flow=_no_legacy)[0] == 404
        assert flow_projection.agent_transcript(db, "nobody", now=NOW, legacy_flow=_no_legacy)[0] == 404


class TestAgentTranscript:
    def test_without_reply_text_the_turns_say_the_text_is_not_kept(self, db):
        _seed_flow(db, NOW - DAY)
        status, tr = flow_projection.agent_transcript(db, "flow-s", now=NOW, brief=False)
        assert status == 200
        assert tr["replies_kept"] is False and tr["reply_note"] == "The reply text is not kept"
        first, second = tr["turns"]
        assert first["prompt"] == "Fix the parser" and first["response"] == ""
        assert [a["kind"] for a in first["actions"]] == ["api_call", "tool_use", "subagent", "api_call", "compaction"]
        assert first["tokens"] == {"input": 110, "output": 25, "cache_read": 400, "cache_creation": 10, "total": 135}
        assert first["model"] in (SONNET, HAIKU) and first["reply_ms"] == 900 and first["tool_use_count"] == 1
        bash = first["actions"][1]
        assert bash == {**bash, "name": "Bash", "input_summary": "ls src", "output_summary": "a.py", "success": True, "duration_ms": 40}
        assert [a.get("success") for a in second["actions"]] == [False, False]
        assert tr["summary"] == {**tr["summary"], "total_turns": 2, "total_api_calls": 3, "total_tool_uses": 2, "errors": 2, "subagents": 1, "compactions": 1}
        assert tr["capture_mode"] == "full"

    def test_the_turns_are_brief_until_one_is_asked_for_whole(self, db):
        _seed_flow(db, NOW - DAY, reply="Done. **Fixed** the parser. " + "x" * 300)
        _, tr = flow_projection.agent_transcript(db, "flow-s", now=NOW)
        first = tr["turns"][0]
        assert first["actions"] == [] and first["detail"] is True
        assert first["response"] == ("Done. **Fixed** the parser. " + "x" * 300)[: flow_projection.FLOW_PREVIEW_CHARS]
        assert first["tool_use_count"] == 1 and first["api_calls"] == 2 and first["tokens"]["total"] == 135
        assert tr["summary"]["total_tool_uses"] == 2 and tr["replies_kept"] is True
        status, one = flow_projection.agent_transcript(db, "flow-s", now=NOW, turn=first["ts"])
        assert status == 200 and "turns" not in one
        assert one["turn"]["response"].endswith("x" * 300)
        kinds = [a["kind"] for a in one["turn"]["actions"]]
        assert kinds.count("tool_use") == 1 and kinds.count("api_call") == 2 and "api_response" in kinds and "compaction" in kinds
        assert flow_projection.agent_transcript(db, "flow-s", now=NOW, turn=first["ts"] + 5)[0] == 404

    def test_the_flow_is_built_once_until_the_session_changes(self, db, monkeypatch):
        t = NOW - DAY
        _seed_flow(db, t)
        builds = []
        real = flow_projection._read_segment
        monkeypatch.setattr(flow_projection, "_read_segment", lambda *a, **kw: (builds.append(a[2]), real(*a, **kw))[1])
        _, first = flow_projection.agent_transcript(db, "flow-s", now=NOW)
        flow_projection.agent_transcript(db, "flow-s", now=NOW, turn=first["turns"][0]["ts"])
        flow_projection.agent_flow(db, "flow-s", now=NOW)
        assert len(builds) == 1
        _prompt(db, t + 900, "flow-s", "claude-code", "/p", text="One more")
        _, again = flow_projection.agent_transcript(db, "flow-s", now=NOW)
        # Only the segment that changed is read again, from the start of its turn.
        assert len(builds) in (2, 3) and again["summary"]["total_turns"] == first["summary"]["total_turns"] + 1

    def test_stored_reply_text_is_the_turns_response(self, db):
        _seed_flow(db, NOW - DAY, reply="Done. **Fixed** the parser.")
        _, tr = flow_projection.agent_transcript(db, "flow-s", now=NOW, brief=False)
        assert tr["replies_kept"] is True and tr["reply_note"] is None
        assert tr["turns"][0]["response"] == "Done. **Fixed** the parser."
        assert tr["turns"][1]["response"] == ""
        _, flow = flow_projection.agent_flow(db, "flow-s", now=NOW)
        assert [e["response"] for e in flow["turns"] if e["type"] == "api_response"] == ["Done. **Fixed** the parser."]

    def test_the_history_transcript_ignores_pending_analyzer_output(self, db):
        t = NOW - DAY
        _seed_flow(db, t)
        live = {
            "is_live": True,
            "turns": [
                {
                    "ts": t + 10.5,
                    "prompt": "Fix the parser",
                    "response": "From the live analyzer",
                    "actions": [{"ts": t + 12.1, "kind": "tool_use", "name": "Bash"}, {"ts": t + 13, "kind": "hook", "name": "PreToolUse"}],
                },
                {"ts": t + 500, "prompt": "Asked later", "response": "", "actions": []},
            ],
        }
        _, tr = flow_projection.agent_transcript(db, "flow-s", now=NOW, legacy_transcript=lambda sid: live, brief=False)
        assert [x["prompt"] for x in tr["turns"]] == ["Fix the parser", "Now the tests"]
        first = tr["turns"][0]
        assert first["response"] == "" and tr["replies_kept"] is False
        assert [a["kind"] for a in first["actions"]].count("tool_use") == 1
        assert tr["is_live"] is False

    def test_the_routes_answer_this_machine_only(self, server, db, monkeypatch):
        monkeypatch.setattr(flow_projection, "text_floor", lambda _owner, _now: 0.0)
        _seed_flow(db, NOW - DAY)
        status, body, _ = _http(f"{server}/api/board/agent/flow?id=sub-f&whole=1")
        assert status == 200, body
        assert json.loads(body)["summary"]["total_turns"] == 2
        assert _http(f"{server}/api/board/agent/flow?id=sub-f&whole=yes")[0] == 400
        status, body, _ = _http(f"{server}/api/board/agent/transcript?id=flow-s")
        assert status == 200 and json.loads(body)["reply_note"] == "The reply text is not kept"
        assert json.loads(body)["turns"][0]["actions"] == []
        ts = json.loads(body)["turns"][0]["ts"]
        status, body, _ = _http(f"{server}/api/board/agent/transcript?id=flow-s&turn={ts}")
        assert status == 200 and len(json.loads(body)["turn"]["actions"]) == 5
        status, body, _ = _http(f"{server}/api/board/agent/transcript?id=flow-s&full=1")
        assert status == 200 and len(json.loads(body)["turns"][0]["actions"]) == 5
        assert _http(f"{server}/api/board/agent/transcript?id=flow-s&turn=soon")[0] == 400
        status, body, _ = _http(f"{server}/api/board/agent/flow?id=flow-s&limit=3")
        assert status == 200 and len(json.loads(body)["turns"]) == 3 and json.loads(body)["summary"]["omitted_events"] == 9
        status, body, _ = _http(f"{server}/api/board/agent/flow?id=flow-s&offset=8&limit=2")
        assert status == 200 and json.loads(body)["summary"]["offset"] == 8 and len(json.loads(body)["turns"]) == 2
        # Positions before the first read are negative: a flow read whole has none, so the window starts at 0.
        status, body, _ = _http(f"{server}/api/board/agent/flow?id=flow-s&offset=-5&limit=2")
        assert status == 200 and json.loads(body)["summary"]["offset"] == 0 and json.loads(body)["summary"]["first_offset"] == 0
        # Opened at a subagent's model call (a thinking search result): the route states its position in the session flow.
        status, body, _ = _http(f"{server}/api/board/agent/flow?id=flow-s&at={NOW - DAY + 60}&limit=1")
        assert status == 200, body
        at = json.loads(body)["summary"]["at_offset"]
        status, body, _ = _http(f"{server}/api/board/agent/flow?id=flow-s&offset={at}&limit=1")
        assert [(e["type"], e["ts"], e.get("agent_id")) for e in json.loads(body)["turns"]] == [("api_call", NOW - DAY + 60, "sub-f")]
        assert _http(f"{server}/api/board/agent/flow?id=flow-s&at=soon")[0] == 400
        assert _http(f"{server}/api/board/agent/flow?id=flow-s&offset=soon")[0] == 400
        assert _http(f"{server}/api/board/agent/flow")[0] == 400
        assert _http(f"{server}/api/board/agent/flow?id=flow-s&since=soon")[0] == 400
        assert _http(f"{server}/api/board/agent/transcript?id=nobody")[0] == 404
        assert _http(f"{server}/api/board/agent/flow?id=flow-s", headers={"Host": "attacker.example"})[0] == 403
