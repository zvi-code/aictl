"""Insights Studio route, canonical fact and correlation contracts."""

import json
import os
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from aictl.dashboard.v2_routes import V2_ROUTE_MAP, handle_v2_get
from aictl.stores.kusto.v2.queries import QUERIES_V2
from aictl.stores.kusto.v2.reader import KustoV2Reader
from aictl.stores.kusto.view_functions import FACT_FUNCTIONS

BASE = "/api/v2/insights/"
FACTS = {
    "rhythm": ("requests",),
    "frontier": ("requests",),
    "cache-expiry": ("requests",),
    "compaction": ("compactions_and_rollovers", "cache_diagnostics"),
    "tool-quadrant": ("tool_invocations", "hook_executions", "permission_events"),
    "orchestration": ("requests", "tool_invocations", "fusion_runs", "fusion_phases"),
    "delivery": ("requests", "tool_invocations", "file_events", "session_commits", "workspace_file_changes", "git_head_moves"),
}


@pytest.mark.parametrize("slug", FACTS)
def test_insight_route_binds_scope_on_canonical_facts(slug):
    client = Mock()
    client.execute_query.return_value = SimpleNamespace(primary_results=[])
    reader = KustoV2Reader(client, "test")
    name = "analytics." + slug.replace("-", "_")
    assert V2_ROUTE_MAP[BASE + slug] == name
    status, body = handle_v2_get(
        BASE + slug,
        "since=100&until=200&scope=node&node=Box&node_id=box&project=C%3A%5Csrc&projects=/a,/b"
        "&tool=copilot-vscode&model=gpt-5.1&limit=7&tz_offset_minutes=-210", reader,
    )
    assert status == 200 and json.loads(body) == {"view": name, "count": 0, "rows": []}
    _, kql, properties = client.execute_query.call_args.args
    bound = json.loads(properties.to_json())["Parameters"]
    assert bound == {
        "since": datetime.fromtimestamp(100, timezone.utc).isoformat(),
        "until": datetime.fromtimestamp(200, timezone.utc).isoformat(),
        "node_filter": "box", "project_filter": "/a,/b,C:/src", "tool_filter": "copilot,copilot-vscode",
        "model_filter": "gpt-5.1", "limit_rows": 7,
        **({"tz_offset_minutes": -210} if slug == "rhythm" else {}),
    }
    for table in FACTS[slug]:
        window = kql.split(f"let window_{table}=", 1)[1].split(";", 1)[0]
        if table == "file_events":
            assert "invoke distinct_file_edits()" in window
            assert "invoke dedup_file_events()" in kql.split("let distinct_file_edits =", 1)[1].split("};", 1)[0]
        else:
            assert f"invoke {FACT_FUNCTIONS[table]}()" in window
        assert all(p in window for p in ("in_window(ts,node_id)", "project_filter", "tool_filter", "model_filter"))
    assert "workflow_credit_charges" not in kql


def test_rhythm_defaults_and_invalid_offset():
    reader = Mock()
    reader.query_view.return_value = []
    assert handle_v2_get(BASE + "rhythm", "", reader)[0] == 200
    params = reader.query_view.call_args.args[1]
    assert (params["tz_offset_minutes"], params["limit_rows"]) == (0, 168)
    for value in ("841", "-841", "1.5", "minutes"):
        assert handle_v2_get(BASE + "rhythm", "tz_offset_minutes=" + value, reader)[0] == 400
    reader.query_view.assert_called_once()


def test_union_preserves_missing_measurements_and_nested_drilldown():
    reader = Mock()
    reader.query_view.return_value = [{
        "row_type": "by_gap", "ttl_group": "unknown", "gap_bucket": "<30s", "bucket_order": 0,
        "requests": 1, "sessions": 1, "same_model_pct": 100.0, "cache_hit_pct": float("nan"),
        "avg_cache_creation": 0, "avg_cache_read": None, "avg_input": 0, "list_usd": None,
        "top_sessions": [{"node_id": "left", "session_id": "copied", "calls": 1, "credits": float("inf")}],
        "ttl_ratio_bucket": "", "ratio_order": None,
    }]
    status, body = handle_v2_get(BASE + "cache-expiry", "", reader)
    assert status == 200
    row, = json.loads(body)["rows"]
    assert "ttl_ratio_bucket" not in row and "ratio_order" not in row
    assert row["cache_hit_pct"] is row["list_usd"] is row["avg_cache_read"] is None
    assert row["avg_cache_creation"] == 0
    assert row["top_sessions"] == [{"node_id": "left", "session_id": "copied", "calls": 1, "credits": None}]


@pytest.fixture(scope="module")
def live_reader():
    if not os.environ.get("AICTL_PARITY_CLUSTER"):
        pytest.skip("set AICTL_PARITY_CLUSTER and AICTL_PARITY_DATABASE for read-only KQL compilation")
    from azure.kusto.data import KustoClient, KustoConnectionStringBuilder

    with KustoClient(KustoConnectionStringBuilder.with_az_cli_authentication(os.environ["AICTL_PARITY_CLUSTER"])) as c:
        yield KustoV2Reader(c, os.environ["AICTL_PARITY_DATABASE"])


@pytest.mark.parametrize("slug", FACTS)
def test_live_compiles_empty_cohort(slug, live_reader):
    status, body = handle_v2_get(BASE + slug, "since=100&until=200&node=empty-cohort&model=absent&limit=2", live_reader)
    assert status == 200 and json.loads(body)["rows"] == []


def test_live_cache_pairs_deduplicate_and_apply_filters_after_previous(live_reader):
    # The latest matching model is NOT necessarily the preceding request. Two nodes reuse a session ID;
    # the orphan child stream and the replay of request k3 must contribute no extra pairs.
    spec = QUERIES_V2["analytics.cache_expiry"]
    head, body = spec.kql.split(";", 1)
    fixture = """
let requests=datatable(node_id:string,session_id:string,agent_id:string,request_key:string,ts:datetime,model:string,
    tool:string,cache_ttl_seconds:long,nano_aiu:long,estimated_list_usd:real,cache_creation_tokens:long,
    cache_read_tokens:long,input_tokens:long) [
    'a','s','','k1',datetime(2026-01-01 01:00),'m','cli',1800,0,real(null),0,0,0,
    'a','s','','k2',datetime(2026-01-01 01:10),'other','cli',300,0,real(null),0,0,0,
    'a','s','','k3',datetime(2026-01-01 01:15),'m','cli',1800,0,real(null),10,80,10,
    'a','s','','k3',datetime(2026-01-01 01:15),'m','cli',1800,0,real(null),10,80,10,
    'a','s','child','only',datetime(2026-01-01 01:16),'m','cli',300,0,real(null),0,0,0,
    'b','s','','k1',datetime(2026-01-01 04:00),'m','cli',300,0,real(null),0,0,0,
    'b','s','','k2',datetime(2026-01-01 04:05),'m','cli',300,0,real(null),0,0,100,
    'b','s','','late',datetime(2026-01-01 08:06),'m','cli',300,0,real(null),0,0,0
];
"""
    rows = live_reader.execute_kql(head + ";" + fixture + body, params={
        "since": "2026-01-01", "until": "2026-01-02", "model_filter": "m",
    }, param_types=dict(spec.params), native_dynamic=True)
    gap, ratio = sorted(rows, key=lambda x: x["row_type"])
    assert (gap["gap_bucket"], ratio["ttl_ratio_bucket"]) == ("5m-15m", "1.0-1.5x")
    for row in rows:
        assert (row["ttl_group"], row["requests"], row["sessions"], row["same_model_pct"]) == ("5m", 2, 2, 50)
        assert row["cache_hit_pct"] == 40 and row["list_usd"] is None
        assert [s["node_id"] for s in row["top_sessions"]] == ["a", "b"]


def test_live_delivery_uses_distinct_shas_and_excludes_internal_churn(live_reader):
    # Shadow the physical inputs in this read-only query. No fixture data is ingested.
    # Two sessions share an ID and a commit; internal watcher files are not engineering output.
    spec = QUERIES_V2["analytics.delivery"]
    head, body = spec.kql.split(";", 1)
    fixture = r"""
let stamp=datetime(2026-01-01);
let sessions_current=datatable(node_id:string,git_root:string)['a','C:/Source/','b','c:/source']
    | extend session_id='s',project_path='other',tool='cli',started_at=stamp,ended_at=stamp,last_activity_at=stamp,
        _deleted=false,['title']='test';
let requests=datatable(node_id:string,request_key:string,nano_aiu:long,estimated_list_usd:real)[
    'a','k',1000000000,real(null),'a','k',1000000000,real(null),'b','k',3000000000,real(null)]
    | extend session_id='s',ts=stamp,tool='cli',model='m',input_tokens=long(10),cache_read_tokens=long(90),cache_creation_tokens=long(0);
let session_commits=datatable(node_id:string,sha:string)['a','same','a','same','b','same']
    | extend session_id='s',ts=stamp,tool='cli';
let workspace_file_changes=datatable(change_id:string,path:string,lines_added:long)[
    'x','src/app.py',10,'x','src/app.py',10,'y',@'Src\.CoPilot\events',10000,'z','state.db-wal',10000]
    | extend session_id='s',node_id='a',repo='C:/source',lines_removed=long(null),ts=stamp,tool_hint='cli';
let file_events=file_events | take 0;
let tool_invocations=datatable(tool_call_id:string,is_error:bool)['t1',true,'t2',false]
    | extend session_id='s',node_id='a',ts=stamp,tool='cli',is_test_run=true;
let git_head_moves=git_head_moves | take 0;
"""
    row, = live_reader.execute_kql(head + ";" + fixture + body, params={
        "since": "2026-01-01", "until": "2026-01-02", "project_filter": "C:/Source", "model_filter": "m",
    }, param_types=dict(spec.params), native_dynamic=True)
    assert (row["repository"], row["sessions"], row["active_sessions"], row["calls"]) == ("c:/source", 2, 2, 2)
    assert (row["ai_credits"], row["commits"], row["credits_per_commit"], row["list_usd"]) == (4, 1, 4, None)
    assert (row["lines_added"], row["lines_removed"], row["cache_hit_pct"], row["test_pass_pct"]) == (10, None, 90, 50)
    assert [(s["node_id"], s["credits"], s["commits"]) for s in row["top_sessions"]] == [("b", 3, 1), ("a", 1, 1)]
