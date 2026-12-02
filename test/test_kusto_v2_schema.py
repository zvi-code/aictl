# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""Schema contract, provisioning, materialized view, and doc guard tests for Kusto v2."""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

import pytest
from test_kusto_connection import FakeClient, response

from aictl.stores.base import StoreConfigurationError
from aictl.stores.kusto.v2 import (
    COMPATIBLE_SINCE,
    LAYOUT_VERSION,
    RETENTION_DEFAULTS,
    TABLE_RETENTION_CLASS,
    TABLES,
    VIEWS,
    V2LayoutError,
    ensure_schema,
    fingerprint,
)
from aictl.stores.kusto.v2.layout import CHANGES
from aictl.stores.kusto.v2.tables import format_period

DOC = Path(__file__).resolve().parents[1] / "docs" / "storage-schema-v2.md"
RECORDING = Path(__file__).resolve().parent / "recordings" / "kusto" / "test_kusto_v2_schema" / "created_schema.json"

_TIME_NAME = re.compile(r"^(ts|first_ts|last_ts|mtime|.*_at|Timestamp|ObservedTimestamp|StartTime|EndTime|covered_through)$")
_COLUMN_ROW = re.compile(r"\| `([^`]+)` \| (\w+) \| (.+) \|")
_META = re.compile(r"- ([A-Za-z ]+): (.+)")


def _capture(pattern: str, cmd: str) -> str:
    match = re.search(pattern, cmd)
    assert match, cmd
    return match[1]


def test_v2_layout_counts_and_changelog_invariants():
    assert LAYOUT_VERSION == 16
    assert COMPATIBLE_SINCE == 15
    assert len(TABLES) == 56
    assert len(VIEWS) == 21
    assert sum(1 for v in VIEWS.values() if v.kind == "current") == 15
    assert sum(1 for v in VIEWS.values() if v.kind == "rollup") == 6
    assert CHANGES[-1].version == LAYOUT_VERSION
    assert not CHANGES[-1].breaks
    assert len(fingerprint()) == 64
    core_ext = {
        "sessions", "session_turns", "requests", "session_thinking", "session_messages",
        "session_timeline", "tool_invocations", "permission_events", "hook_executions",
        "file_events", "skill_uses", "agents", "workflow_runs", "fusion_runs",
        "fusion_phases", "autopilot_objectives", "compactions_and_rollovers", "cache_diagnostics",
    }
    for name in core_ext:
        assert dict(TABLES[name].columns).get("ext") == "dynamic", f"{name} must have ext:dynamic"


@pytest.mark.parametrize("name", sorted(TABLES))
def test_v2_table_structural_invariants(name):
    spec = TABLES[name]
    cols = dict(spec.columns)
    assert len(cols) == len(spec.columns), f"{name}: duplicate column"
    assert spec.key[0] == "node_id", f"{name}: key must start with node_id"
    assert "project" not in spec.key, f"{name}: mutable project must not be in PK"
    assert "rowid" not in cols, f"{name}: legacy rowid must not exist"
    assert all(k in cols for k in spec.key), f"{name}: key column missing from columns"
    assert all(t in {"string", "long", "real", "bool", "datetime", "dynamic"} for _, t in spec.columns), name
    # No JSON-in-string legacy columns
    assert not any(c.endswith("_json") for c in cols), f"{name}: use native dynamic instead of *_json string"
    # Time columns must be datetime; is_/has_ flags must be bool
    for col, typ in spec.columns:
        if _TIME_NAME.match(col):
            assert typ == "datetime", f"{name}.{col} must be datetime"
        if re.match(r"^(is_|has_)", col):
            assert typ == "bool", f"{name}.{col} must be bool"
    if spec.write_mode == "mutable":
        assert cols.get("_v") == "datetime", f"{name}: mutable table requires _v:datetime"
    else:
        assert "_v" not in cols and spec.tombstone is None, f"{name}: append_once table must not carry _v or tombstone"
    if spec.tombstone:
        assert cols.get(spec.tombstone) == "bool", f"{name}: tombstone must be bool"
    if spec.partition != "none":
        pol = spec.partitioning_policy()
        assert pol is not None
        assert cols.get(spec.time_column or "") == "datetime"
    if spec.partition == "session_time":
        assert cols.get(spec.session_column or "") == "string"


@pytest.mark.parametrize("name", sorted(VIEWS))
def test_v2_materialized_view_invariants(name):
    view = VIEWS[name]
    assert view.source_table in TABLES
    src = TABLES[view.source_table]
    if view.kind == "current":
        assert src.write_mode == "mutable"
        assert view.name == f"{view.source_table}_current"
        assert "arg_max(_v, *)" in view.query
    else:
        assert src.write_mode == "append_once", f"{name}: aggregate rollup MV must read an append_once table"
        assert view.partition_column in ("event_hour", "day")


@pytest.mark.parametrize("upgrade", [False, True], ids=["fresh", "upgrade-from-15"])
def test_ensure_schema_provisions_db_and_is_idempotent(upgrade):
    created_tables: dict[str, dict[str, str]] = {}
    table_details: dict[str, dict] = {}
    created_views: dict[str, dict] = {}
    created_fns: dict[str, str] = {}
    layout_rows: list[dict] = []
    if upgrade:
        recorded = json.loads(RECORDING.read_text(encoding="utf-8"))
        created_tables.update({name: dict(columns) for name, columns in recorded["tables"].items()})
        table_details.update({name: {} for name in created_tables})
        created_views.update({name: {"Name": name, "SourceTable": v["source"], "Query": VIEWS[name].query}
                              for name, v in recorded["views"].items()})
        layout_rows.append({
            "node_id": "", "kind": "database", "step": "", "version": recorded["layout_version"],
            "compatible_since": recorded["compatible_since"], "fingerprint": recorded["fingerprint"],
            "data_epoch": "initial-epoch", "aictl_version": "test", "written_at": "2026-11-30", "detail": "new",
        })
        layout_rows.append({**layout_rows[0], "node_id": "node-a", "kind": "layout"})
        table_details["requests"]["row_count"] = 100

    def mgmt(cmd: str):
        if cmd.startswith(".show database schema"):
            rows: list[list[Any]] = [[t, c, typ] for t, cols in created_tables.items() for c, typ in cols.items()]
            return response([("TableName", "string"), ("ColumnName", "string"), ("ColumnType", "string")], rows)
        if cmd.startswith(".show tables details"):
            cols = [
                ("TableName", "string"), ("TotalRowCount", "long"), ("TotalExtents", "long"),
                ("TotalExtentSize", "long"), ("RetentionPolicy", "string"), ("StreamingIngestionPolicy", "string"),
                ("Folder", "string"), ("DocString", "string"),
            ]
            rows = [
                [
                    t, d.get("row_count", 0), 0, 0,
                    json.dumps(d.get("retention", {})),
                    json.dumps(d.get("streaming", {})),
                    d.get("folder", ""),
                    d.get("docstring", ""),
                ]
                for t, d in table_details.items()
            ]
            return response(cols, rows)
        if cmd.startswith(".show table * policy partitioning"):
            rows = [
                [f"[aictl_v2].[{t}]", json.dumps(d["partitioning"])]
                for t, d in table_details.items()
                if d.get("partitioning")
            ]
            return response([("EntityName", "string"), ("Policy", "string")], rows)
        if cmd.startswith(".show materialized-views"):
            rows = [[v["Name"], v["SourceTable"], True, v["Query"]] for v in created_views.values()]
            return response([("Name", "string"), ("SourceTable", "string"), ("IsEnabled", "bool"), ("Query", "string")], rows)
        if cmd.startswith(".show functions"):
            rows = [[n, b] for n, b in created_fns.items()]
            return response([("Name", "string"), ("Body", "string")], rows)
        if cmd.startswith(".create-merge tables "):
            body = cmd.removeprefix(".create-merge tables ").split(" with (", 1)[0]
            for match in re.finditer(r"\['([^']+)'\]\(([^)]+)\)", body):
                tname, col_spec = match[1], match[2]
                table_columns = created_tables.setdefault(tname, {})
                for part in col_spec.split(", "):
                    cname, ctype = part.split(":", 1)
                    table_columns[cname.strip("[]'")] = ctype
                table_details.setdefault(tname, {})
            return response()
        if cmd.startswith(".alter table ") and " policy partitioning " in cmd:
            tname = _capture(r"\['([^']+)'\]", cmd)
            pol = json.loads(json.loads(cmd.split(" policy partitioning ", 1)[1]))
            table_details.setdefault(tname, {})["partitioning"] = pol
            return response()
        if cmd.startswith(".alter tables (") and " policy retention " in cmd:
            names = re.findall(r"\['([^']+)'\]", cmd.split(" policy retention ", 1)[0])
            pol = json.loads(json.loads(cmd.split(" policy retention ", 1)[1]))
            for tname in names:
                table_details.setdefault(tname, {})["retention"] = pol
            return response()
        if cmd.startswith(".show database ") and "streamingingestion" in cmd:
            return response([("Policy", "string")], [[json.dumps({"IsEnabled": True})]])
        if cmd.startswith(".alter database ") and "streamingingestion enable" in cmd:
            for d in table_details.values():
                d["streaming"] = {"IsEnabled": True}
            return response()
        if cmd.startswith(".clear database cache streamingingestion"):
            return response([("Status", "string")], [["Succeeded"]])
        if cmd.startswith((".create ifnotexists materialized-view ", ".create async ifnotexists materialized-view ")):
            m = re.search(r"\) \['([^']+)'\] on table \['([^']+)'\]\n\{\n(.*)\n\}", cmd, re.S)
            assert m, cmd
            created_views[m[1]] = {"Name": m[1], "SourceTable": m[2], "Query": m[3]}
            return response()
        if cmd.startswith(".create-or-alter function "):
            m = re.search(r"\) (\w+)\(\) (\{.*\})", cmd, re.S)
            assert m, cmd
            created_fns[m[1]] = m[2]
            return response()
        if cmd.startswith(".set-or-append ['schema_version']"):
            kind = _capture(r"\['kind'\]=\"([^\"]+)\"", cmd)
            node = _capture(r"\['node_id'\]=\"([^\"]*)\"", cmd)
            fp = _capture(r"\['fingerprint'\]=\"([^\"]+)\"", cmd)
            epoch = _capture(r"\['data_epoch'\]=\"([^\"]+)\"", cmd)
            layout_rows.append({
                "node_id": node, "version": LAYOUT_VERSION, "compatible_since": COMPATIBLE_SINCE,
                "fingerprint": fp, "aictl_version": "test", "data_epoch": epoch,
                "written_at": "2026-12-02T17:00:00Z", "kind": kind, "step": "", "detail": "new",
            })
            return response()
        return response()

    def query(q: str):
        if "['schema_version']" in q:
            cols = [(k, "string") for k in ("node_id", "version", "compatible_since", "fingerprint", "aictl_version",
                                            "data_epoch", "written_at", "kind", "step", "detail")]
            rows = [[r[c] for c, _ in cols] for r in layout_rows]
            return response(cols, rows)
        return response()

    client = FakeClient(on_mgmt=mgmt, on_query=query)
    status1 = ensure_schema(client, "aictl_v2", node_id="node-a")
    if upgrade:
        assert status1.verdict == "upgrade"
        assert status1.tables_created == ()
        assert set(status1.tables_widened) == {"requests", "session_turns"}
        assert status1.views_created == ("requests_transport_hourly_mv",)
        assert status1.data_epoch == "initial-epoch"
        assert any(c.startswith(".create async ifnotexists materialized-view with (backfill=true")
                   and "['requests_transport_hourly_mv']" in c for c in client.commands)
    else:
        assert len(status1.tables_created) == 56
        assert len(status1.views_created) == 21
    assert set(created_tables) == set(TABLES)
    assert set(created_views) == set(VIEWS)
    assert "aictl_nodes" in created_fns
    # Enable streaming flag in fake details as Kusto inherits database streaming policy.
    for d in table_details.values():
        d["streaming"] = {"IsEnabled": True}

    # Second call must be 100% idempotent (zero mutating management commands).
    client.commands.clear()
    status2 = ensure_schema(client, "aictl_v2", node_id="node-a")
    assert status2.tables_created == ()
    assert status2.views_created == ()
    mutating = [c for c in client.commands if not c.startswith(".show ")]
    assert mutating == [], f"expected zero mutating commands on second run, got: {mutating}"


def test_ensure_schema_refuses_layout_14_and_type_conflicts():
    def mgmt_legacy(cmd: str):
        if cmd.startswith(".show database schema"):
            return response([("TableName", "string"), ("ColumnName", "string"), ("ColumnType", "string")],
                            [["requests__host_a_12345678", "ts", "System.DateTime"]])
        return response()

    with pytest.raises(V2LayoutError, match="incompatible layout"):
        ensure_schema(FakeClient(on_mgmt=mgmt_legacy), "aictl_current", node_id="node-a")

    def mgmt_type_mismatch(cmd: str):
        if cmd.startswith(".show database schema"):
            return response(
                [("TableName", "string"), ("ColumnName", "string"), ("ColumnType", "string")],
                [
                    ["schema_version", "kind", "System.String"],
                    ["schema_version", "version", "System.Int64"],
                    ["schema_version", "compatible_since", "System.Int64"],
                    ["schema_version", "data_epoch", "System.String"],
                    ["requests", "nano_aiu", "System.Double"],
                ],
            )
        return response()

    def query_layout15(q: str):
        if "['schema_version']" in q:
            return response(
                [("version", "long"), ("compatible_since", "long"), ("data_epoch", "string"), ("kind", "string")],
                [[LAYOUT_VERSION, COMPATIBLE_SINCE, "ep1", "database"]],
            )
        return response()

    with pytest.raises(StoreConfigurationError, match="requests.nano_aiu has Kusto type real; expected long"):
        ensure_schema(FakeClient(on_mgmt=mgmt_type_mismatch, on_query=query_layout15), "aictl_v2", node_id="node-a")


def _doc_sections() -> tuple[dict[str, dict], set[str]]:
    text = DOC.read_text(encoding="utf-8")
    tables: dict[str, dict] = {}
    in_tables, current = False, None
    for line in text.splitlines():
        if line.startswith("## "):
            in_tables, current = line.startswith("## Tables"), None
        elif in_tables and line.startswith("### "):
            current = line[4:].strip()
            assert current not in tables, f"duplicate section {current}"
            tables[current] = {"meta": {}, "columns": []}
        elif current is not None:
            if match := _COLUMN_ROW.fullmatch(line):
                tables[current]["columns"].append((match[1], match[2]))
            elif match := _META.fullmatch(line):
                tables[current]["meta"][match[1]] = match[2]
    mv_names = {m[1] for m in re.finditer(r"^\| `(\w+)` \| `(\w+)` \| (current|rollup) \|", text, re.M)}
    return tables, mv_names


def test_storage_schema_v2_doc_matches_code():
    assert DOC.is_file(), "docs/storage-schema-v2.md must exist"
    text = DOC.read_text(encoding="utf-8")
    assert f"`LAYOUT_VERSION = {LAYOUT_VERSION}`" in text
    assert f"`COMPATIBLE_SINCE = {COMPATIBLE_SINCE}`" in text
    sections, doc_mvs = _doc_sections()
    assert set(sections) == set(TABLES)
    assert doc_mvs == set(VIEWS)
    for name, spec in TABLES.items():
        assert sections[name]["columns"] == list(spec.columns), f"columns mismatch for {name}"
        meta = sections[name]["meta"]
        assert meta["Key"] == ", ".join(f"`{k}`" for k in spec.key), name
        assert meta["Write mode"] == f"`{spec.write_mode}`", name
        assert meta["Partition"] == f"`{spec.partition}`", name
        cls = TABLE_RETENTION_CLASS[name]
        assert meta["Retention class"] == f"`{cls}` (default {format_period(RETENTION_DEFAULTS[cls])})", name


def test_recorded_live_layout_plus_expected_additions_matches_v2_definitions():
    recorded = json.loads(RECORDING.read_text(encoding="utf-8"))
    # Keep the live Layout 15 capture intact: the additive delta is a contract, not a live health report.
    delta = recorded["expected_additive_upgrade"]
    assert delta["layout_version"] == LAYOUT_VERSION
    assert delta["fingerprint"] == fingerprint()
    assert set(recorded["tables"]) == set(TABLES)
    for name, spec in TABLES.items():
        additions = dict(delta["columns"].get(name, []))
        assert additions.items() <= dict(spec.columns).items(), name
        assert [tuple(c) for c in recorded["tables"][name]] == [c for c in spec.columns if c[0] not in additions], name
    assert {name: v["source"] for name, v in recorded["views"].items()} | delta["views"] == {
        name: view.source_table for name, view in VIEWS.items()
    }
