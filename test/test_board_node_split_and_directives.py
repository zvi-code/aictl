"""The additive node cube and directive inventory, without a daemon, filesystem crawl or Kusto."""

import json
from types import SimpleNamespace

import pytest

from aictl.dashboard import board_projection as bp
from aictl.dashboard import context_projection as cp
from aictl.dashboard.board_filters import parse_filters
from aictl.dashboard.projections.history import HistoryScope
from aictl.stores.testing import FixtureReader
from aictl.tools import MemoryEntry, ResourceFile, ToolResources


def _request(node, n, tokens, cost):
    return dict(node_id=node, session_id="shared-id", agent_id="", model="test-model", tool="copilot-cli",
                project_path="/work/app", g=0, calls=n, input_tokens=tokens, output_tokens=20, cache_read_tokens=tokens,
                cache_creation_tokens=0, errors=1, first_ts=100, last_ts=110, last_error=110, duration_count=0,
                max_duration=0, ttft_count=0, max_ttft=0, cost_usd=cost, cost_known=cost is not None)


def test_identical_coordinates_on_two_nodes_preserve_the_old_rollup_and_split_by_reporting_node():
    reader = FixtureReader({"requests.cells": [_request("node-a", 3, 10_000, 1.5), _request("node-b", 1, 200, None)],
                            "usage.sessions": []})
    filters = parse_filters("since=1&until=600&buckets=2", 600)
    board = bp._Board(None, filters, 600, history=HistoryScope(reader, None, qualified=True))
    board._load_cells()
    board._price_cells()
    board._rollup()
    series = bp._usage_series(board)
    split = series["split"]["node"]
    assert {row["key"]: row["values"] for row in split["tokens"]} == {"node-a": [20_020, 0], "node-b": [420, 0]}
    assert split["cost"] == [{"key": "node-a", "values": [1.5, None]}]
    assert split["cached_share"] == [{"key": "node-a", "values": [0.5, None]}, {"key": "node-b", "values": [None, None]}]
    assert split["requests"] == [{"key": "node-a", "values": [3, 0]}, {"key": "node-b", "values": [1, 0]}]
    first, second = bp._usage_by(board)["node"]
    assert first == {"key": "node-a", "agents": 1, "requests": 3, "input": 10_000, "cache_read": 10_000,
                     "cache_write": 0, "cached_share": 0.5, "output": 20, "tokens": 20_020, "cost_usd": 1.5,
                     "cost_share": 1.0, "cost_per_request": 0.5, "errors": 1, "error_share": 0.3333}
    assert (second["key"], second["cost_usd"], second["cost_share"]) == ("node-b", None, None)
    assert series["cross"]["rows"] == [[0, 0, 0, 0, 20_440, 4, 1.5]]
    cross = series["split"]["cross"]
    assert cross["nodes"] == ["node-a", "node-b"]
    assert cross["rows"] == [[0, 0, 0, 0, 20_020, 3, 1.5, 0], [0, 0, 0, 0, 420, 1, None, 1]]
    from test_contract import VALIDATORS

    validator = VALIDATORS["board"]["series"]
    for field in ("split", "cross"):
        validator.evolve(schema=validator.schema["properties"][field]).validate(series[field])
    VALIDATORS["board"]["usage_by"].validate(bp._usage_by(board))


def test_fallback_session_usage_keeps_its_node_when_there_are_no_request_rows():
    row = dict(session_id="session", tool="local-tool", project_path="/project", model="test-model",
               request_count=3, input_tokens=3, output_tokens=1, cache_read_tokens=0, cache_creation_tokens=0,
               tool_call_count=0, turn_count=0, started_at=100, last_activity_at=200, models_json="{}")
    board = bp._Board(None, parse_filters("since=1&until=600&buckets=2", 600), 600,
                      history=HistoryScope(FixtureReader({"usage.sessions": [row]}), "node-local"))
    board._load_fallback_cells()
    board._rollup()
    assert [(r["key"], r["tokens"]) for r in bp._usage_by(board)["node"]] == [("node-local", 4)]


def _snapshot(root, files=(), memory=(), configs=()):
    return SimpleNamespace(root=str(root), tools=[ToolResources("copilot-cli", "Copilot CLI", files=list(files))],
                           agent_memory=list(memory), tool_configs=list(configs))


def _setting(key, value, source, scope, **extra):
    return dict(key=key, value=value, source=str(source), scope=scope, set=True, **extra)


def test_project_directives_include_parent_user_memory_agent_pins_and_rule_provenance(tmp_path, monkeypatch):
    root = tmp_path / "app"
    root.mkdir()
    parent = tmp_path / "AGENTS.md"
    parent.write_text("# Inherited instructions\n", encoding="utf-8")
    agent = root / ".github" / "agents" / "review.agent.md"
    agent.parent.mkdir(parents=True)
    agent.write_text("---\nmodel: gpt-test\n---\n# Review changes\n", encoding="utf-8")
    memory = root / "memory" / "preferences.md"
    files = [
        ResourceFile(str(parent), "instructions", scope="parent", sent_to_llm="yes"),
        ResourceFile(str(agent), "agents", scope="project", sent_to_llm="on-demand"),
        ResourceFile(str(tmp_path / "app-other" / "AGENTS.md"), "instructions", scope="project", sent_to_llm="yes"),
    ]
    entries = [dict(file=str(memory), source="memory", tool="copilot-cli", scope="project", content="- Prefer checks.",
                    tokens=12, lines=2, mtime=100.25)]
    local = root / ".github" / "copilot" / "settings.local.json"
    user = tmp_path / "tool-home" / "settings.json"
    config = {"tool": "copilot-cli", "sections": [{"id": "model", "rows": [
        _setting("model", "gpt-one", local, "project-local"),
        _setting("agent/explore", "gpt-two", local, "project-local",
                 agent={"name": "explore", "pinned_in": str(local), "inherits": False}),
        _setting("allowedModels", ["gpt-one"], root / ".github" / "allowed_models.txt", "project"),
        _setting("permissions", {}, local, "project-local", rules=[
            {"bucket": "deny", "rule": "Shell(destructive *)", "source": str(user), "scope": "user"},
        ]),
        _setting("apiToken", "never-include", user, "user"),
    ]}]}
    monkeypatch.setenv("COPILOT_MODEL", "gpt-env")
    monkeypatch.setattr(cp, "_file_sessions", lambda: {})
    payload = cp.compute_context(None, SimpleNamespace(snapshot=_snapshot(root, files, entries, [config])),
                                 projects=(str(root),), now=1_790_000_000)["memory"]
    rows = payload["directives"]
    assert all(r["node_id"] and len(r["summary"]) <= 160 for r in rows)
    assert not any("app-other" in r["path"] for r in rows)
    assert "never-include" not in json.dumps(rows)
    by_setting = {(r["setting"], r["value"]): r for r in rows if r["setting"]}
    assert set(by_setting) == {("allowedModels", "gpt-one"), ("COPILOT_MODEL", "gpt-env"), ("model", "gpt-test"),
                               ("model", "gpt-one"), ("subagents.agents.explore.model", "gpt-two"),
                               ("permissions.deny", "Shell(destructive *)")}
    assert by_setting["model", "gpt-one"]["scope"] == "repo-local"
    deny = by_setting["permissions.deny", "Shell(destructive *)"]
    assert (deny["scope"], deny["in_project"], deny["project"]) == ("user", False, "")
    assert {"env", "repo-local", "project", "user", "parent-dir"} == {r["scope"] for r in rows}
    inherited = next(r for r in rows if r["scope"] == "parent-dir")
    assert not inherited["in_project"] and "walks up" in inherited["why"] and inherited["summary"] == "Inherited instructions"
    note = next(r for r in rows if r["kind"] == "memory")
    assert note["summary"] == "Prefer checks." and note["name"] == "memory/preferences.md"
    assert (note["tokens"], note["lines"], note["mtime"], note["in_project"]) == (12, 2, 100.25, True)
    assert payload["entries"][0]["tokens"] == 12 and payload["growth"] == []


def test_remote_projection_uses_only_that_nodes_publication_without_local_file_or_env_reads(tmp_path, monkeypatch):
    path = str(tmp_path / "AGENTS.md")
    snap = _snapshot(tmp_path, [ResourceFile(path, "instructions", scope="project", sent_to_llm="yes")],
                     [dict(file=path, tool="copilot-cli", source="instructions", tokens=3, lines=1)])
    monkeypatch.setenv("COPILOT_MODEL", "wrong-local-model")
    monkeypatch.setattr(cp, "_preview_text", lambda *_: pytest.fail("Remote path was opened locally"))
    reports = [
        dict(node_id=node, tool="copilot-cli", project_path=str(tmp_path), scope="effective",
             entries=json.dumps({"sections": [{"id": "model", "rows": [
                 _setting("model", model, tmp_path / "settings.json", "project"),
             ]}]})) for node, model in (("node-a", "first"), ("node-b", "second"))
    ]
    for node, model in (("node-a", "first"), ("node-b", "second")):
        result = cp._context_from_snapshot(snap, None, 200, True, {"daily": {}, "growth": []}, global_budget=True,
                                           node_id=node, projects=(str(tmp_path),), live=snap, published=reports)
        rows = result["memory"]["directives"]
        assert [(r["kind"], r["value"]) for r in rows] == [("instruction", ""), ("model_pin", model)]
        assert all(r["node_id"] == node for r in rows) and result["memory"]["entries"][0]["lines"] == 1


def test_selected_project_reads_only_inventoried_settings_not_arbitrary_files(tmp_path, monkeypatch):
    root = tmp_path / "workspace"
    project = root / "selected"
    config = project / ".github" / "copilot" / "settings.local.json"
    config.parent.mkdir(parents=True)
    config.write_text('{"subagents":{"agents":{"inspect":{"model":"gpt-selected"}}},'
                      '"permissions":{"deny":["Write(*)"]},"apiKey":"private-setting"}', encoding="utf-8")
    allowed = project / ".github" / "allowed_models.txt"
    allowed.write_text("# Repo choices\ngpt-selected\n", encoding="utf-8")
    files = [ResourceFile(str(p), "config", scope="project", sent_to_llm="no") for p in (config, allowed)]
    snap = _snapshot(root, files)
    monkeypatch.delenv("COPILOT_MODEL", raising=False)
    rows = cp._memory_directives(snap, None, (str(project),), "node-a", snap, [])
    assert {(r["setting"], r["value"], r["scope"]) for r in rows} == {
        ("subagents.agents.inspect.model", "gpt-selected", "repo-local"), ("permissions.deny", "Write(*)", "repo-local"),
        ("allowedModels", "gpt-selected", "project"),
    }
    assert "private-setting" not in json.dumps(rows)
    # A store claim that these real paths are config files does not authorize reading them locally.
    assert not cp._memory_directives(snap, None, (str(project),), "node-a", _snapshot(root), [])


def test_project_excludes_sibling_shadow_memories_but_keeps_global_rules_with_no_project(monkeypatch):
    monkeypatch.delenv("COPILOT_MODEL", raising=False)
    def file(path, kind, scope, project=""):
        return ResourceFile(path, kind, scope=scope, project=project, sent_to_llm="yes")
    global_rule = file("/home/fixture-name/.config/rules/common.md", "rules", "global")
    mine = file("/home/fixture-name/.claude/projects/-work-app/memory/keep.md", "memory", "shadow")
    other = file("/home/fixture-name/.claude/projects/-work-app-old/memory/skip.md", "memory", "shadow")
    stored = _snapshot("/work", [mine, other])
    live = _snapshot("/work", [global_rule])
    rows = cp._memory_directives(stored, None, ("/work/app",), "node-a", live, [])
    memory, rule = sorted(rows, key=lambda r: r["kind"])
    assert (memory["name"], memory["project"], memory["in_project"]) == ("memory/keep.md", "/work/app", False)
    assert (rule["kind"], rule["project"], rule["scope"]) == ("rule", "", "global")
    assert "fixture-name" not in json.dumps(rows)


def test_directives_are_bounded_redacted_and_filter_tools_before_reading(tmp_path, monkeypatch):
    monkeypatch.setattr(cp, "MAX_DIRECTIVES", 4)
    monkeypatch.delenv("COPILOT_MODEL", raising=False)
    secret = "stand-in-private-value"
    terms = [f"# Password: {secret}", "# Read https://service.invalid/private", "# Short " + "x" * 250]
    entries = [MemoryEntry("copilot-user-memory", "global", str(tmp_path / f"note-{i}.md"), text)
               for i, text in enumerate(terms)]
    entries.extend(MemoryEntry("codex-user-memory", "global", str(tmp_path / f"other-{i}.md"),
                               "Should be filtered") for i in range(5))
    cfg = {"tool": "copilot-cli", "sections": [{"id": "autonomy", "rows": [
        _setting("permissions.deny", [f"Shell(--password={secret})", "Other(*)"], tmp_path / "settings.json", "user"),
        _setting("model", "not-active", tmp_path / "settings.json", "default"),
    ]}]}
    snap = _snapshot(tmp_path, memory=entries, configs=[cfg])
    rows = cp._memory_directives(snap, ("copilot-cli",), (), "node-a", snap, [])
    assert len(rows) == 4 and {r["tool"] for r in rows} == {"copilot-cli"}
    assert {r["kind"] for r in rows} == {"instruction", "restriction"}
    assert all(len(r["summary"]) <= 160 for r in rows)
    assert all(s not in json.dumps(rows) for s in (secret, "service.invalid", "not-active", "Should be filtered"))
