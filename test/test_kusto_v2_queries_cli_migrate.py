# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""Unit tests for Phase 4 (KustoV2Reader & QUERIES_V2), Phase 5 (CLI + /api/v2 routes), and Phase 6 (migration)."""

from __future__ import annotations

import json
from typing import Any

import pytest
from click.testing import CliRunner

from aictl.cli import main as cli_main
from aictl.dashboard.v2_routes import V2_ROUTE_MAP, handle_v2_get
from aictl.stores.base import UnknownViewError
from aictl.stores.kusto.layout import LAYOUT_VERSION
from aictl.stores.kusto.v2 import QUERIES_V2, KustoV2Reader, build_migration_steps, run_migration


class _FakeResult:
    def __init__(self, cols: list[tuple[str, str]], rows: list[list[Any]]) -> None:
        self.primary_results = [_FakeTable(cols, rows)]


class _FakeTable:
    def __init__(self, cols: list[tuple[str, str]], rows: list[list[Any]]) -> None:
        self.columns = [type("C", (), {"column_name": c, "column_type": t})() for c, t in cols]
        self._rows = rows

    def __iter__(self):
        return iter(self._rows)


class _FakeKustoClient:
    def __init__(self) -> None:
        self.queries: list[tuple[str, str, Any]] = []
        self.mgmts: list[tuple[str, str, Any]] = []

    def execute_query(self, db: str, kql: str, props: Any = None) -> _FakeResult:
        self.queries.append((db, kql, props))
        return _FakeResult([("ok", "bool"), ("count", "long")], [[True, 42]])

    def execute_mgmt(self, db: str, kql: str, props: Any = None) -> _FakeResult:
        self.mgmts.append((db, kql, props))
        if "| count" in kql:
            return _FakeResult([("Count", "long")], [[1]])
        return _FakeResult([("ExtentId", "string")], [["ext-1"]])


# ── Phase 4: QUERIES_V2 contract & KustoV2Reader ─────────────────────────


def test_queries_v2_contract_and_no_legacy_project_keys() -> None:
    assert len(QUERIES_V2) >= 19
    for name, spec in QUERIES_V2.items():
        assert spec.name == name
        assert spec.kql.strip()
        assert "['project']" not in spec.kql, f"Legacy ['project'] column leaked into {name}"
        assert "session_totals_current" not in spec.kql, f"Legacy session_totals_current in {name}"
        if spec.params:
            assert "declare query_parameters(" in spec.kql, f"Missing declare query_parameters in {name}"
            for pname, _ in spec.params:
                assert pname in spec.kql, f"Parameter {pname} unused in {name}"


def test_kusto_v2_reader_executes_views_and_rejects_unknown() -> None:
    client = _FakeKustoClient()
    reader = KustoV2Reader(client, "aictl_v2")
    assert "overview.kpis" in reader.list_views()
    assert "session.waterfall" in reader.list_views()
    assert "verify.ground_truth" in reader.list_views()

    kpis = reader.overview_kpis(days=7)
    assert kpis == {"ok": True, "count": 42}
    wf = reader.session_waterfall("sess-123")
    assert wf == [{"ok": True, "count": 42}]
    assert len(client.queries) == 2

    with pytest.raises(UnknownViewError):
        reader.query_view("nonexistent.view")


# ── Phase 5: Dashboard /api/v2/* routes & aictl v2 CLI ───────────────────


def test_dashboard_v2_routes_dispatch() -> None:
    status, body = handle_v2_get("/api/v2/views", "", None)
    assert status == 200
    data = json.loads(body)
    assert data["layout_version"] == LAYOUT_VERSION
    assert set(data["routes"]) == set(V2_ROUTE_MAP)

    # Unconfigured reader returns 503 cleanly
    st503, _ = handle_v2_get("/api/v2/overview", "", None)
    assert st503 == 503

    client = _FakeKustoClient()
    reader = KustoV2Reader(client, "aictl_v2")

    st200, b200 = handle_v2_get("/api/v2/overview", "days=14&tool=copilot-cli", reader)
    assert st200 == 200
    assert json.loads(b200)["view"] == "overview.kpis"

    # Missing required session_id returns 400
    st400, _ = handle_v2_get("/api/v2/session/waterfall", "", reader)
    assert st400 == 400

    st_wf, b_wf = handle_v2_get("/api/v2/session/waterfall", "session_id=abc-123", reader)
    assert st_wf == 200
    assert json.loads(b_wf)["rows"] == [{"ok": True, "count": 42}]

    st404, _ = handle_v2_get("/api/v2/nope", "", reader)
    assert st404 == 404


def test_cli_v2_commands_list_and_dry_run_migrate() -> None:
    runner = CliRunner()
    res_help = runner.invoke(cli_main, ["v2", "--help"])
    assert res_help.exit_code == 0
    for cmd in ("ensure", "backfill", "verify", "query", "migrate"):
        assert cmd in res_help.output

    res_list = runner.invoke(cli_main, ["v2", "query", "--list"])
    assert res_list.exit_code == 0
    assert "session.waterfall" in res_list.output
    assert "overview.model_efficiency" in res_list.output

    res_mig = runner.invoke(
        cli_main,
        ["v2", "migrate", "--cluster", "https://example.kusto.windows.net", "--database", "aictl_v2", "--source-database", "aictl_current", "--dry-run"],
    )
    assert res_mig.exit_code == 0
    plan = json.loads(res_mig.output)
    assert len(plan) == 10
    assert all(p["status"] == "dry_run" for p in plan)


# ── Phase 6: Cross-DB selective migration safety & idempotency ───────────


def test_migration_steps_idempotent_leftanti_and_safe_db_validation() -> None:
    steps = build_migration_steps("aictl_current", since_days=90)
    names = [s.name for s in steps]
    assert names == [
        "otel_traces",
        "otel_payloads",
        "otel_logs",
        "system_snapshots",
        "process_snapshots",
        "session_processes",
        "investigations",
        "investigation_sections",
        "investigation_items",
        "historical_sessions",
    ]
    for step in steps:
        assert "join kind=leftanti" in step.kql, f"{step.name} must be idempotent via leftanti"
        assert 'database("aictl_current")' in step.kql
        assert ".drop" not in step.kql.lower()
        assert ".clear" not in step.kql.lower()

    with pytest.raises(ValueError):
        build_migration_steps("bad; .drop database aictl_current")

    client = _FakeKustoClient()
    out = run_migration(client, "aictl_v2", "aictl_current", steps=["otel_traces", "system_snapshots"])
    assert len(out) == 2
    assert all(r["status"] == "ok" for r in out)


def test_v2_enriched_routes_and_since_until_parsing() -> None:
    client = _FakeKustoClient()
    reader = KustoV2Reader(client, "aictl_v2")
    for route in ("/api/v2/session/fusion", "/api/v2/session/hooks"):
        status_missing, _ = handle_v2_get(route, "", reader)
        assert status_missing == 400
        status_ok, body = handle_v2_get(route, "session_id=s1", reader)
        assert status_ok == 200
        assert json.loads(body)["view"].startswith("session.")

    status_aliases, _ = handle_v2_get("/api/v2/session/aliases", "session_id=s1&limit=25", reader)
    assert status_aliases == 200
    status_mv, body_mv = handle_v2_get("/api/v2/mv-health", "", reader)
    assert status_mv == 200
    assert json.loads(body_mv)["view"] == "ops.mv_health"

    # Epoch seconds and ISO timestamps both bind cleanly
    status_epoch, _ = handle_v2_get("/api/v2/overview", "since=1760000000&until=1760086400&tool=copilot-cli", reader)
    assert status_epoch == 200
    status_iso, _ = handle_v2_get("/api/v2/models", "since=2026-11-01T00:00:00Z&until=2026-12-01T00:00:00Z", reader)
    assert status_iso == 200


def test_v2_trace_policy_cannot_be_overridden_and_fleet_dates_are_checked() -> None:
    client = _FakeKustoClient()
    reader = KustoV2Reader(client, "aictl_v2")
    path = "/api/v2/session/thinking"
    assert handle_v2_get(path, "", reader)[0] == 400
    assert handle_v2_get(path, "sid=s&include_text=no&keep_text=true&text_floor=0&after=abc",
                         reader, keep_text=False, text_floor=120.0)[0] == 200
    bound = json.loads(client.queries[-1][2].to_json())["Parameters"]
    assert bound["since"].startswith("2020-01-01")
    assert (bound["include_text"], bound["keep_text"], bound["text_floor"], bound["after_row"]) == (False, False, 120.0, "abc")
    assert handle_v2_get(path, "sid=s&include_text=wrong", reader)[0] == 400
    for query in ("since=invalid", "until=", "since=2026-12-02&until=2026-12-02", "until=1e20"):
        assert handle_v2_get("/api/v2/latency", query, reader)[0] == 400
    assert handle_v2_get("/api/v2/graph/lineage", "session_id=s&node=n", reader)[0] == 200
    bound = json.loads(client.queries[-1][2].to_json())["Parameters"]
    assert (bound["requested_session"], bound["node_filter"]) == ("s", "n")
    for raw in ("false", "0", "no"):
        reader.query_view("ops.schema_drift", {"only_unknown": raw})
        assert json.loads(client.queries[-1][2].to_json())["Parameters"]["only_unknown"] is False
