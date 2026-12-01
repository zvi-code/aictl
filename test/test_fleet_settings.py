"""Each node's tool settings reach the store, and the Settings screen of another node and of All nodes reads them.

Root cause of the gap: the tables meant for this (``tool_config``, ``environment_vars``) were defined but never
written, and every settings route read the serving machine's files, so All nodes scope had nothing to show.
"""

from __future__ import annotations

import json

import pytest

from aictl.monitoring.tool_config import ENV_MASK
from aictl.settings_publication import SettingsPublisher
from aictl.stores.testing import MemoryWriter

# Fake values only; each must be recognisable if it leaked.
BEARER = "FAKEFLEETBEARER0001value"
HELPER = "FAKEFLEETHELPER0002value"
CLAUDE_SETTINGS = "/home/u/.claude/settings.json"
PROJECT_SETTINGS = "/p/app/.claude/settings.json"


def _configs(model: str = "opus-x", *, allow: bool = True) -> list[dict]:
    """Tool records shaped as the snapshot carries them (orchestrator.slim_tool_configs)."""
    autonomy = [{"key": "permissions.allow", "label": "Allowed tools", "value": ["Bash(ls)"], "source": PROJECT_SETTINGS,
                 "scope": "project", "set": True, "line": 4, "state": "set-no-default"}] if allow else []
    other = [
        {"key": "customHeaders", "label": "Headers", "value": f"Authorization: Bearer {BEARER}", "source": CLAUDE_SETTINGS,
         "scope": "user", "set": True},
        {"key": "authToken", "label": "Auth token", "value": HELPER, "source": CLAUDE_SETTINGS, "scope": "user", "set": True},
    ]
    return [
        {
            "tool": "claude-code", "model": model, "config_files": [CLAUDE_SETTINGS, PROJECT_SETTINGS],
            "scopes": [{"id": "user", "label": "User", "path": CLAUDE_SETTINGS}],
            "sections": [
                {"id": "model", "title": "Model", "rows": [
                    {"key": "model", "label": "Model", "value": model, "source": CLAUDE_SETTINGS, "scope": "user",
                     "set": True, "line": 2, "state": "set-changed",
                     "chain": [{"scope": "user", "value": model, "source": CLAUDE_SETTINGS, "line": 2, "wins": True}]},
                ]},
                *([{"id": "autonomy", "title": "Autonomy and safety", "rows": autonomy}] if autonomy else []),
                {"id": "other", "title": "Other settings", "rows": other},
            ],
            "env_vars": [
                {"name": "ANTHROPIC_API_KEY", "value": ENV_MASK, "masked": True, "set": True, "source": "env:ANTHROPIC_API_KEY",
                 "in_process": True, "process": ENV_MASK, "persisted": [{"origin": "~/.zshrc", "kind": "persisted", "value": ENV_MASK}]},
                {"name": "DISABLE_TELEMETRY", "value": "1", "masked": False, "set": True, "source": "env:DISABLE_TELEMETRY",
                 "persisted": [{"origin": "~/.zshrc", "kind": "persisted", "value": "1"}]},
                # Only the daemon's own environment has it: never a session's value, never published.
                {"name": "CLAUDE_CODE_USE_BEDROCK", "value": "", "set": False, "daemon_only": True, "process": "1"},
            ],
        },
        {"tool": "codex-cli", "model": None, "config_files": [], "sections": []},
    ]


def _ops(writer: MemoryWriter, table: str) -> list[dict]:
    return [row for _op, name, rows in writer.operations if name == table for row in rows]


def test_a_node_publishes_its_settings_masked_once_and_again_when_they_change():
    writer = MemoryWriter()
    publisher = SettingsPublisher(writer)

    assert publisher.publish(_configs(), "/p/app", 100.0)
    settings, variables = _ops(writer, "tool_config"), _ops(writer, "environment_vars")
    assert {(r["tool"], r["section"], r["key"]) for r in settings} == {
        ("claude-code", "", ""), ("claude-code", "model", "model"), ("claude-code", "autonomy", "permissions.allow"),
        ("claude-code", "other", "customHeaders"), ("codex-cli", "", ""),
    }
    assert {r["ts"] for r in settings + variables} == {100.0}
    assert {r["project_path"] for r in settings} == {"/p/app"}
    model = next(r for r in settings if r["key"] == "model")
    assert (model["value"], model["scope"], model["source"], model["detail"]["line"]) == ("opus-x", "user", CLAUDE_SETTINGS, 2)
    tool = next(r for r in settings if r["tool"] == "claude-code" and not r["key"])
    assert [s["id"] for s in tool["detail"]["sections"]] == ["model", "autonomy", "other"]
    assert "rows" not in tool["detail"]["sections"][0] and "env_vars" not in tool["detail"]
    assert [(r["key"], r["value"], r["is_secret"]) for r in variables] == [
        ("ANTHROPIC_API_KEY", ENV_MASK, True), ("DISABLE_TELEMETRY", "1", False)]
    assert "process" not in variables[0]["detail"]
    text = json.dumps(writer.operations, default=str)
    assert BEARER not in text and HELPER not in text, "a secret reached the store"

    # Unchanged settings write nothing; a changed file is a new publication with every row at its new time.
    before = len(writer.operations)
    assert not publisher.publish(_configs(), "/p/app", 105.0)
    assert len(writer.operations) == before
    assert publisher.publish(_configs("sonnet-y", allow=False), "/p/app", 110.0)
    latest = [r for r in _ops(writer, "tool_config") if r["ts"] == 110.0]
    assert next(r for r in latest if r["key"] == "model")["value"] == "sonnet-y"
    assert not any(r["key"] == "permissions.allow" for r in latest)


@pytest.fixture
def tool_home(tmp_path, monkeypatch):
    home, project = tmp_path / "home", tmp_path / "project"
    (home / ".claude").mkdir(parents=True)
    project.mkdir()
    for name in ("HOME", "USERPROFILE"):
        monkeypatch.setenv(name, str(home))
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", str(home / ".claude"))
    monkeypatch.setenv("COPILOT_HOME", str(home / ".copilot"))
    monkeypatch.setenv("CODEX_HOME", str(home / ".codex"))
    return home, project


def test_the_snapshot_store_publishes_the_settings_a_changed_file_sets(tool_home):
    from aictl.dashboard.models import DashboardSnapshot
    from aictl.monitoring.tool_config import current_tool_configs
    from aictl.orchestrator import SnapshotPersistence, slim_tool_configs

    home, project = tool_home
    settings = home / ".claude" / "settings.json"
    writer = MemoryWriter()
    persistence = SnapshotPersistence(writer=writer)

    def tick(ts: float) -> None:
        configs = slim_tool_configs(current_tool_configs(project))
        persistence.persist(DashboardSnapshot(timestamp=ts, root=str(project), tools=[], tool_configs=configs), [])

    def models(ts: float) -> list[str]:
        return [r["value"] for r in _ops(writer, "tool_config")
                if r["ts"] == ts and r["tool"] == "claude-code" and r["key"] == "model"]

    settings.write_text(json.dumps({"model": "fake-model-a"}), encoding="utf-8")
    tick(1000.0)
    assert models(1000.0) == ["fake-model-a"]
    tick(1005.0)
    assert models(1005.0) == [], "unchanged settings were written again"
    settings.write_text(json.dumps({"model": "fake-model-bb"}), encoding="utf-8")
    tick(1010.0)
    assert models(1010.0) == ["fake-model-bb"]


def _publish(kusto_store, node: str, configs: list[dict], ts: float) -> None:
    class NodeWriter:
        def append(self, table, rows):
            for row in rows:
                kusto_store.insert(table, node_id=node, **row)

    assert SettingsPublisher(NodeWriter()).publish(configs, "/p/app", ts)


def _route(kusto_store, scope, path="/api/board/settings"):
    from aictl.dashboard.scoped_history import route

    status, body = route(None, scope, path, "", {}, 3000.0, reader=kusto_store.history_store.reader)
    assert status == 200, body
    return json.loads(body)


def test_all_nodes_shows_each_nodes_newest_published_settings(kusto_store):
    from test_contract import validate_detail

    from aictl.dashboard.history_scope import Scope

    _publish(kusto_store, "host-a", _configs(), 1000.0)
    _publish(kusto_store, "host-a", _configs("sonnet-y", allow=False), 2000.0)
    _publish(kusto_store, "host-b", _configs(), 1500.0)

    body = _route(kusto_store, Scope("fleet"))
    validate_detail("/api/board/settings", body)
    assert body["node_scope"] == {"kind": "fleet", "node_id": None}
    assert [(n["node_id"], n["published_at"], n["project_path"]) for n in body["nodes"]] == [
        ("host-a", 2000.0, "/p/app"), ("host-b", 1500.0, "/p/app")]
    a, b = ({c["tool"]: c for c in n["tool_configs"]} for n in body["nodes"])
    assert sorted(a) == sorted(b) == ["claude-code", "codex-cli"]
    # host-a's newest publication only: the model it changed to, and no row for the setting it removed.
    assert [(s["id"], [r["key"] for r in s["rows"]]) for s in a["claude-code"]["sections"]] == [
        ("model", ["model"]), ("other", ["customHeaders"])]
    assert a["claude-code"]["sections"][0]["rows"][0]["value"] == "sonnet-y"
    assert [(s["id"], [r["key"] for r in s["rows"]]) for s in b["claude-code"]["sections"]] == [
        ("model", ["model"]), ("autonomy", ["permissions.allow"]), ("other", ["customHeaders"])]
    assert b["claude-code"]["sections"][1]["rows"][0]["value"] == ["Bash(ls)"]
    assert b["claude-code"]["config_files"] == [CLAUDE_SETTINGS, PROJECT_SETTINGS]
    assert [(v["name"], v["value"]) for v in b["claude-code"]["env_vars"]] == [
        ("ANTHROPIC_API_KEY", ENV_MASK), ("DISABLE_TELEMETRY", "1")]
    assert BEARER not in json.dumps(body) and HELPER not in json.dumps(body)

    one = _route(kusto_store, Scope("node", "host-b"))
    assert [n["node_id"] for n in one["nodes"]] == ["host-b"]
    assert one["node_scope"] == {"kind": "node", "node_id": "host-b"}
