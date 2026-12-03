"""Governance endpoints distinguish observed files, configured settings and actual session loads."""

import json
import os
import time
from unittest.mock import Mock
from urllib.parse import parse_qs, urlsplit

import pytest

from aictl.dashboard.v2_routes import handle_v2_get

BASE = "/api/v2/governance/"
NOW = 2_000_000_000
PERIOD = f"since={NOW - 30 * 86400}&until={NOW}"


def reader(**views):
    fake = Mock()
    fake.query_view.side_effect = lambda name, params: views.get(name.removeprefix("governance."), [])
    return fake


def get(fake, endpoint, query=PERIOD):
    status, body = handle_v2_get(BASE + endpoint, query, fake)
    assert status == 200
    return json.loads(body)


def cfg(node, path, **entries):
    return dict(row_type="config", node_id=node, tool="sample", project_path=path, ts=NOW - 10,
                config_json=json.dumps(entries))


def setting(key, value, **extra):
    return dict(key=key, label=key, value=value, **extra)


def file(path, category, scope="project", node="a", **extra):
    return dict(row_type="file", path=path, node_id=node, tool="sample", category=category, scope=scope,
                project_path="", lines=2, size_bytes=20, tokens=5, mtime=NOW - 30, meta={"sent_to_llm": "yes"}) | extra


def root(node="a", path="D:/Source/Repo", active=2):
    return dict(row_type="root", project_path=path, node_id=node, tool="sample", active_sessions=active, git=True)


@pytest.mark.parametrize(("endpoint", "views"), [
    ("atlas", {"governance.tools", "governance.files"}),
    ("project", {"governance.project_stack"}), ("agents", {"governance.agent_runtime"}),
])
def test_scope_and_window_reach_every_read(endpoint, views):
    fake = reader()
    get(fake, endpoint, r"until=2000000000&days=14&node_id=Box&project=D%3A%5Cpath%2Cname&tool=copilot-vscode&limit=2")
    assert {c.args[0] for c in fake.query_view.call_args_list} == views
    for call in fake.query_view.call_args_list:
        p = call.args[1]
        assert p["node_filter"] == "box"
        assert json.loads(p["project_filter"]) == ["D:/path,name"]
        assert (p["until"] - p["since"]).days == 14
        assert p["tool_filter"] == "copilot,copilot-vscode" and p["limit_rows"] == 2


@pytest.mark.parametrize(("endpoint", "query"), [
    ("project", ""), ("project", "project=first&project=second"), ("project", "project=all"),
    ("agents", "node=a&node_id=b"), ("atlas", "since=200&until=100"), ("agents", "until=NaN"),
])
def test_invalid_scope_rejected_before_io(endpoint, query):
    fake = reader()
    assert handle_v2_get(BASE + endpoint, query, fake)[0] == 400
    assert not fake.query_view.called


def test_dossiers_report_only_explicit_settings_mask_secrets_and_compare_reporting_nodes():
    facts = dict(
        model="main", auto_update=False, otel={"enabled": True, "exporter": "otlp-http", "endpoint": "https://example.invalid:4318?q=private"},
        sections=[{"id": "model", "title": "Model", "rows": [setting("effortLevel", "high"),
            setting("unusedEffort", "low", set=False), setting("apiKey", "private")]},
            {"id": "autonomy", "rows": [setting("sandbox.enabled", False, danger=True)]}],
        configurable_models=[setting("chat.subagents.defaultModel", "small", source="user"),
                             setting("unusedSubagentModel", "", source="default")],
        scopes=[{"id": "user", "path": "/u/.tool/conf.toml", "exists": True},
                {"id": "project-local", "path": "/repo/.tool/local.json", "exists": False}],
        config_files=["/u/.tool/conf.toml"], env_vars=[{"name": "TOKEN", "set": True, "value": "private", "masked": True}],
        hook_inventory=[{"event": "Start", "scope": "user", "source": "/hook", "command": "run --token private", "aictl": True}],
        mcp_inventory=[{"name": "catalog", "transport": "stdio", "state": "disabled", "headers": {"x": "private"}}],
        hints=["Check the profile."],
    )
    a = cfg("a", "/repo", **facts)
    b = cfg("b", "/repo", otel={"enabled": False}, model="second", hook_inventory=[])
    unknown = cfg("c", "/else", otel={}, hints=["Check the settings."])
    data = get(reader(tools=[a, b, unknown]), "atlas")
    t, _, absent = data["tools"]
    assert "private" not in json.dumps(data)
    p = t["posture"]
    assert (p["otel_enabled"], p["otel_protocol"], p["pinned_model"]) == (True, "otlp-http", "main")
    assert (p["thinking_mode"], p["subagents"]) == ("effortLevel=high", "chat.subagents.defaultModel=small")
    assert p["autonomy_permissions"] == "sandbox.enabled=false"
    assert (p["hooks_count"], p["mcp_count"], p["env_vars_set"], p["configured_knobs"]) == (1, 1, 1, 2)
    assert (p["config_files_present"], p["config_files_total"], p["auto_update"], p["launch_at_startup"]) == (1, 2, False, None)
    assert t["sections"][1]["rows"][0]["risky"]
    assert t["env_vars"][0]["masked"] and t["mcp_inventory"][0]["status"] == "disabled"
    assert t["hook_inventory"][0]["is_aictl"] and t["hints"]
    assert absent["posture"]["otel_enabled"] is None and absent["posture"]["thinking_mode"] == "unknown"
    drift = {d["field"]: d for d in data["drift"]}
    assert {v["node_id"] for v in drift["otel_enabled"]["values"]} == {"a", "b"}
    assert set(drift) == {"otel_enabled", "pinned_model", "hooks_count"}


def test_normalized_project_totals_do_not_depend_on_preview_limit_or_cross_node_path_matches():
    files = [root(), root("b", "d:\\SOURCE\\REPO", 3), file("d:\\source\\repo\\.claude\\rules\\src.md", "rules"),
             file("D:/Source/Repo/.github/skills/alpha/SKILL.md", "skills", node="b"),
             file("D:/Source/Repo2/AGENTS.md", "instructions"), file("/u/.tool/skills/beta/SKILL.md", "skills", "global"),
             file("/u/log.jsonl", "transcript", "global"), file("D:/Source/Repo/.ci/check.yml", "hidden (.ci)", ""),
             file("D:/Source/Repo/.tool/state.toml", "config", mtime=NOW - 8 * 86400, tokens=float("nan")),
             file("D:/Source/Repo/.tool/build.md", "command"), file("D:/Source/Repo/.tool/check.sh", "hook")]
    data = get(reader(files=files), "atlas", PERIOD + "&limit=1")
    assert data["summary"]["project_count"] == 2 and data["summary"]["node_count"] == 2
    p, = data["projects"]
    assert (p["nodes"], p["active_sessions_30d"], p["total_files"], p["total_tokens"]) == (["a", "b"], 5, 6, 25)
    assert p["counts"] == dict(instructions=0, rules=1, skills=1, agents=0, memory=0, hidden=1, config=1, commands=1, hooks=1)
    assert (p["recent_changes_7d"], len(p["files"])) == (1, 1)
    global_skill, = data["global_items"]
    assert global_skill["name"] == "beta"
    assert parse_qs(urlsplit(global_skill["open_url"]).query) == {"scope": ["node"], "node_id": ["a"], "path": [global_skill["path"]]}


def test_project_settings_follow_recorded_winner_even_for_locked_managed_policy():
    chain = [{"scope": "managed", "value": "fixed", "source": "/etc/policy.json", "line": 2},
             {"scope": "project", "value": "ignored", "source": "/repo/.sample/config.json", "line": 9}]
    snap = cfg("a", "/repo", model="fixed", sections=[{"id": "model", "rows": [
        setting("model", "fixed", chain=chain, wins=0, locked=True),
        setting("autoApprove", False, scope="user", source="/u/config.json")]}])
    inv = [file("/u/AGENTS.md", "instructions", "global"), file("/repo/AGENTS.md", "instructions"),
           file("/repo/.sample/config.json", "config", meta={"sent_to_llm": "no"}),
           file("/repo/.sample/skills/s/SKILL.md", "skills", meta={"sent_to_llm": "on-demand"}),
           file("/repo/.sample/settings.local.json", "config", meta={"sent_to_llm": "no"}),
           file("/unrelated/AGENTS.md", "instructions", "parent-dir"), file("/u/other", "memory", "global", node="b"),
           # Similar names are NOT evidence of a file override: instruction files may be additive.
           file("/AGENTS.md", "instructions", "parent-dir", project_path="/repo")]
    data = get(reader(project_stack=[snap, root(path="/repo"), *inv]), "project", PERIOD + "&project=/repo&limit=1")
    assert data["nodes"] == ["a"]
    layers = {l["layer"]: l for l in data["layers"]}
    assert list(layers) == ["managed/global", "user", "parent-dir", "project", "repo-local"]
    winning, = layers["managed/global"]["model_pins"]
    assert (winning["effective"], winning["locked"], winning["inherited"]) == (True, True, True)
    assert winning["overrides"] == [{"layer": "project", "path": "/repo/.sample/config.json", "key": "model"}]
    losing, = layers["project"]["model_pins"]
    assert not losing["effective"] and losing["lines"] == 2
    assert layers["user"]["restrictions"][0]["value"] is False
    assert [r["path"] for r in layers["parent-dir"]["prompts"]] == ["/AGENTS.md"]
    assert layers["repo-local"]["config_files"] and not layers["project"]["prompts"][0]["overrides"]
    summary = data["effective_summary"]
    assert summary["posture"][0]["coverage"] == "project_snapshot"
    assert (summary["always_loaded_tokens"], summary["on_demand_tokens"]) == (15, 5)
    assert len(summary["recently_modified"]) == 1 and summary["recently_modified_count"] == 6


def test_unrelated_snapshot_contributes_only_inherited_settings_not_effective_workspace_or_unknown_node():
    def snapshot(n):
        return cfg(n, "/other", model="not-ours", sections=[{"id": "model", "rows": [
            setting("model", "not-ours", wins=1, chain=[
                {"scope": "user", "value": "user-model", "source": "/u/config"},
                {"scope": "workspace", "value": "not-ours", "source": "/other/conf"}])]}])

    data = get(reader(project_stack=[snapshot("a"), snapshot("b"), root(path="/selected")]),
               "project", PERIOD + "&project=/selected")
    posture, = data["effective_summary"]["posture"]
    assert (posture["coverage"], posture["pinned_model"]) == ("inherited_only", "user-model")
    assert "not-ours" not in json.dumps(data) and data["nodes"] == ["a"]
    data = get(reader(project_stack=[snapshot("a"), file("/u/rules/r", "rules", "global")]),
               "project", PERIOD + "&project=/absent")
    assert not data["nodes"] and not data["effective_summary"]["posture"]


def test_parent_inheritance_and_file_shadowing_follow_tool_specific_rules():
    rows = [root(path="/org/r"), file("/org/.claude/rules/policy.md", "rules", tool="claude-code", project_path="/org"),
            file("/org/AGENTS.md", "instructions", tool="codex-cli", project_path="/org"),
            file("/org/r/AGENTS.md", "instructions", tool="codex-cli"),
            file("/org/r/AGENTS.override.md", "instructions", tool="codex-cli")]
    data = get(reader(project_stack=rows), "project", PERIOD + "&project=/org/r")
    layers = {l["layer"]: l for l in data["layers"]}
    assert len(layers["parent-dir"]["rules"]) == 1 and not layers["parent-dir"]["prompts"]
    prompts = {i["name"]: i for i in layers["project"]["prompts"]}
    assert prompts["AGENTS.md"]["effective"] is False
    assert prompts["AGENTS.override.md"]["overrides"][0]["path"] == "/org/r/AGENTS.md"
    assert data["effective_summary"]["always_loaded_tokens"] == 10


def test_runtime_groups_observed_loads_orders_switches_and_qualifies_drawer():
    row = dict(node_id="a", session_id="shared", is_live=True, started_at=1, last_activity_at=9,
               loaded=[{"path": "/tool/skills/inspect/SKILL.md", "how": "skill", "name": "SKILL.md", "ts": 2},
                       {"path": "/repo/AGENTS.md", "how": "system_prompt", "ts": 1},
                       {"path": "/repo/.tool/helper.md", "how": "custom_agent", "name": "helper", "ts": 4}],
               events=[{"ts": 9, "event_id": "b", "kind": "config.setting", "detail": {"key": "api_key", "value": "private"}},
                       {"ts": 1, "event_id": "a", "kind": "config.model_change", "detail": {"newModel": "main", "content": "private"}}])
    data = get(reader(agent_runtime=[row, dict(node_id="b", session_id="shared")]), "agents")
    a, b = data["rows"]
    assert data["count"] == 2 and a["loaded_count"] == 3 and a["config_change_count"] == 2
    assert a["loaded_skills"][0]["name"] == "inspect" and a["loaded_agents"][0]["name"] == "helper"
    assert [e["event_id"] for e in a["config_events"]] == ["a", "b"] and "private" not in json.dumps(data)
    assert json.loads(a["drawer"]["id"]) == ["a", "shared"] and a["drawer"] != b["drawer"]
    assert a["drawer"]["tabs"]["loaded"] == "instructions" and a["is_live"] and not b["is_live"]


def test_runtime_keeps_distinct_paths_and_switches_after_deduplication():
    def switch(ts, kind="model_change", **detail):
        return {"ts": ts, "kind": f"config.{kind}", "detail": detail}

    row = dict(node_id="a", session_id="one", loaded=[
        {"path": r"D:\A\.github\rules.md", "how": "instructions", "ts": 1},
        {"path": "d:/a/.github/RULES.md", "how": "rule", "ts": 2},
        {"path": "D:/B/.github/rules.md", "how": "rule", "ts": 2},
        {"path": "/s/SKILL.md", "how": "system_prompt"}, {"path": "/s/SKILL.md", "how": "skill"},
        {"path": "/agents/inspect.md", "how": "custom_agent"}, {"path": "/agents/inspect.md", "how": "custom_agent"},
    ], events=[switch(1.1, newModel=" Main "), switch(1.9, key="model", model="main", previousModel="old"), switch(1.5, model="other"),
               switch(2, newModel="main"), switch(1.9, "mode_change", newMode="main"),
               switch(3, "setting", key="one", value=False), switch(3, "setting", key="two", value=False)])
    a, b = get(reader(agent_runtime=[row, {**row, "session_id": "two"}]), "agents")["rows"]
    for session in (a, b):
        assert [f["name"] for f in session["loaded_prompts"]] == ["A/.github/rules.md", "B/.github/rules.md"]
        assert len(session["loaded_agents"]) == len(session["loaded_skills"]) == 1
        assert session["loaded_count"] == 4 and session["config_change_count"] == 6
        assert [e["ts"] for e in session["config_events"]] == [1.1, 1.5, 1.9, 2, 3, 3]
        assert session["config_events"][2]["kind"] == "config.mode_change"


def test_local_cache_applies_only_to_an_explicit_current_local_request(monkeypatch):
    from aictl import orchestrator
    from aictl.dashboard import v2_routes

    monkeypatch.setattr(v2_routes, "local_node_id", lambda: "here")
    monkeypatch.setattr(orchestrator, "tool_configs_at", lambda: time.time() - 3)
    local = Mock(return_value=[{"tool": "sample", "model": "new", "sections": []}])
    monkeypatch.setattr(orchestrator, "full_tool_configs", local)
    old = cfg("here", "/reported", model="old")
    old["ts"] = time.time() - 20
    fake = reader(tools=[old])
    assert get(fake, "atlas", "scope=fleet")["tools"][0]["posture"]["pinned_model"] == "old"
    assert get(fake, "atlas", PERIOD + "&scope=local")["tools"][0]["posture"]["pinned_model"] == "old"
    t, = get(fake, "atlas", "scope=local")["tools"]
    assert (t["source"], t["project_path"], t["posture"]["pinned_model"]) == ("local", "", "new")
    local.assert_called_once_with()


@pytest.mark.skipif(not os.getenv("AICTL_PARITY_CLUSTER"), reason="opt-in read-only KQL execution")
def test_kql_replay_dedup_session_identity_and_lifetime_inputs():
    from azure.kusto.data import KustoClient, KustoConnectionStringBuilder

    from aictl.dashboard.governance import agent_runtime
    from aictl.stores.kusto.v2.queries import QUERIES_V2
    from aictl.stores.kusto.v2.reader import KustoV2Reader

    # Shadow production tables inside this read-only query. No provisioning or ingestion.
    fixture = """
let sessions_current=datatable(node_id:string,session_id:string,tool:string,project_path:string)
    ['a','shared','cli','D:/Repo','b','shared','cli','D:/Repo','a','other','cli','D:/Repo2']
    | extend _deleted=false,['title']='Title',surface='cli',repository='',git_root='',final_model='',initial_model='m',
        started_at=unixtime_seconds_todatetime(10),last_activity_at=unixtime_seconds_todatetime(150),ended_at=datetime(null);
let live_inflight=datatable(node_id:string,session_id:string,entity_id:string,_deleted:bool,revision:long)
    ['a','shared','task',false,120,'a','shared','task',true,130,'b','shared','task',false,125]
    | extend tool='cli',entity_kind='agent',started_at=unixtime_seconds_todatetime(10),
        updated_at=unixtime_seconds_todatetime(revision),_v=unixtime_seconds_todatetime(revision);
let session_loaded_files=datatable(node_id:string,path:string,when_:long)
    ['a','/early',50,'a','/early',50,'a','/late',210,'b','/other-node',110] | extend session_id='shared',
    how='system_prompt',ts=unixtime_seconds_todatetime(when_),tool='cli',agent_id='',detail=dynamic({});
let session_config_events=datatable(node_id:string,event_id:string,['kind']:string,when_:long)
    ['a','e','config.model_change',170,'a','e','config.model_change',170,'b','e','config.model_change',125,
    'a','unrelated','session.binary_asset',120] | extend session_id='shared',ts=unixtime_seconds_todatetime(when_),
    agent_id='',interaction_id='',turn_index=long(0),trigger='',detail=dynamic({'newModel':'m','content':'private'});
"""
    spec = QUERIES_V2["governance.agent_runtime"]
    head, body = spec.kql.split(";", 1)
    with KustoClient(KustoConnectionStringBuilder.with_az_cli_authentication(os.environ["AICTL_PARITY_CLUSTER"])) as client:
        db = KustoV2Reader(client, os.environ["AICTL_PARITY_DATABASE"])
        rows = db.execute_kql(head + ";" + fixture + body, param_types=dict(spec.params), native_dynamic=True,
                              params=dict(since=100, until=200, project_filter="d:/REPO", tool_filter="cli", limit_rows=2))
    b, a = agent_runtime(rows)["rows"]
    assert b["node_id"] == "b" and b["is_live"] and not a["is_live"]
    assert [f["path"] for f in a["loaded_prompts"]] == ["/early"] and b["loaded_prompts"][0]["path"] == "/other-node"
    assert a["config_change_count"] == 1 and a["config_events"][0]["detail"] == {"newModel": "m"}
