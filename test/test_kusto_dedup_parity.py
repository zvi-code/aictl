"""Canonical dashboard fact, scope and reconciliation contracts."""

import os
from datetime import datetime, timedelta, timezone
from unittest.mock import Mock

import pytest

from aictl.dashboard import insights
from aictl.dashboard.board_filters import Filters
from aictl.dashboard.insights import chosen_sessions, pause_tax
from aictl.dashboard.projections.history import HistoryScope
from aictl.dashboard.v2_routes import handle_v2_get
from aictl.stores.base import ReadResult
from aictl.stores.kusto.v2.queries import QUERIES_V2
from aictl.stores.kusto.v2.reader import KustoV2Reader
from aictl.stores.kusto.view_functions import FUNCTIONS


def test_fleet_cohort_intersects_node_qualified_sessions():
    reader = Mock()
    reader.read.side_effect = [
        ReadResult([{"node_id": n, "session_id": "copied"} for n in ("one", "two")]),
        ReadResult([{"node_id": n, "session_id": "copied"} for n in ("two", "three")]),
    ]
    result = chosen_sessions(HistoryScope(reader, None), {"since": 10, "until": 20},
                             {"scope_tools": ["client"], "scope_models": ["model"]})
    assert result == {"scope_sessions": ["3:twocopied"]}


def test_route_preserves_named_node_multiple_projects_tool_and_model():
    reader = Mock()
    reader.query_view.return_value = []
    status, _ = handle_v2_get("/api/v2/repo-activity",
                              "scope=node&node_id=Box&project=C%3A%5Cwork&project=/src&tool=a,b"
                              "&model=m&include_internal=true&since=100&until=200", reader)
    assert status == 200
    _, params = reader.query_view.call_args.args
    assert params["since"].timestamp() == 100 and params["until"].timestamp() == 200
    assert (params["node_filter"], params["project_filter"], params["tool_filter"], params["model_filter"],
            params["include_internal"]) == ("box", "/src,C:/work", "a,b", "m", True)


def test_thinking_keeps_reused_keys_and_waterfall_reduces_before_limit():
    assert "by node_id, session_id, ts, thinking_key, block_index" in FUNCTIONS["dedup_thinking"]
    waterfall = QUERIES_V2["session.waterfall"].kql.split("let scoped_reqs", 1)[1]
    assert waterfall.index("session_id==sid") < waterfall.index("invoke dedup_requests()") < waterfall.index("take limit_rows")
    assert waterfall.count("on node_id,session_id,request_key") == 2


def test_reported_ttl_and_gap_bucket_are_independent():
    rows = [{"row_type": "ttl", "tool": "client", "bucket": "5_60m", "program": ttl, "cause": cause, "requests": n}
            for ttl, cause, n in [("300s", "expired", 2), ("1800s", "within_ttl", 1), ("unknown", "unknown", 4)]]
    gaps = pause_tax(rows)["ttl_gaps"]
    assert [(r["ttl"], r["state"], r["requests"]) for r in gaps] == [
        ("300s", "expired", 2), ("1800s", "within_ttl", 1), ("unknown", "unknown", 4)]


@pytest.mark.parametrize("card", ["skills", "repos"])
def test_project_choice_changes_cache_and_scopes_reader(card, monkeypatch):
    reader, cache = Mock(), Mock()
    cache.answer.side_effect = lambda key, load, now: load()
    monkeypatch.setattr(insights, "_answer", lambda card, filters, now, history, params, scope:
                        history.require_reader().read("insights.repo_rank", params))
    for path in ("/src/one/", "/src/two"):
        insights.insight(card, Filters(0, 10, projects=(path,)), 20, history=HistoryScope(reader, None), answers=cache)
        assert path.rstrip("/") in reader.read.call_args.args[1]["restrict_projects"]
    assert cache.answer.call_args_list[0].args[0] != cache.answer.call_args_list[1].args[0]


@pytest.mark.skipif(not os.environ.get("AICTL_PARITY_CLUSTER"), reason="requires an explicitly selected live cluster")
def test_live_same_snapshot_reconciliation():
    """Run all four views in one read-only query so a concurrent backfill cannot change the comparison."""
    from azure.kusto.data import KustoClient, KustoConnectionStringBuilder

    client = KustoClient(KustoConnectionStringBuilder.with_az_cli_authentication(os.environ["AICTL_PARITY_CLUSTER"]))
    reader = KustoV2Reader(client, os.environ["AICTL_PARITY_DATABASE"])
    until = (datetime.fromisoformat(os.environ["AICTL_PARITY_UNTIL"]).astimezone(timezone.utc)
             if os.environ.get("AICTL_PARITY_UNTIL") else datetime.now(timezone.utc))
    spec = QUERIES_V2["overview.kpis"]
    head = spec.kql.split(";", 1)[0].removesuffix(")") + ", max_age_minutes:long=30);"
    views = [("KP", "overview.kpis"), ("N", "ops.nodes_overview"), ("M", "overview.model_efficiency"),
             ("T", "overview.tool_health")]
    defs = "\n".join(f"let {alias}=(){{{QUERIES_V2[name].kql.split(';', 1)[1]}}};" for alias, name in views)
    query = head + defs + """
let R=requests | where ts>=since and ts<until | summarize arg_max(ingestion_time(),*) by node_id,session_id,request_key;
let U=tool_invocations | where ts>=since and ts<until | summarize arg_max(ingestion_time(),*) by node_id,session_id,tool_call_id;
union (R | summarize calls=count(),usd=sum(estimated_list_usd),billed=countif(isnotnull(billed_cost_usd))
          | extend tool_calls=toscalar(U | count),src='raw'),
      (KP() | project calls=requests,usd=list_usd,billed=billed_cost_calls,tool_calls,src='kpis'),
      (N() | summarize calls=sum(calls),usd=sum(list_usd),billed=sum(billed_cost_calls),tool_calls=sum(tool_calls) | extend src='nodes'),
      (M() | summarize calls=sum(calls),usd=sum(list_usd),billed=sum(billed_cost_calls) | extend src='models'),
      (T() | summarize tool_calls=sum(calls) | extend src='tools')
"""
    try:
        rows = reader.execute_kql(query, params={"since": until - timedelta(days=30), "until": until, "limit_rows": 100000},
                                  param_types=dict(spec.params))
    finally:
        client.close()
    data = {r["src"]: r for r in rows}
    for metric, sources in (("calls", ("kpis", "nodes", "models")), ("usd", ("kpis", "nodes", "models")),
                            ("billed", ("kpis", "nodes", "models")), ("tool_calls", ("kpis", "nodes", "tools"))):
        for source in sources:
            assert data[source][metric] == pytest.approx(data["raw"][metric], rel=1e-12)
