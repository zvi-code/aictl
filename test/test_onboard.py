# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""Tests for single-command machine onboarding, config.toml updates, and Kusto DB auto-provisioning."""

from __future__ import annotations

import json
from pathlib import Path
from unittest.mock import MagicMock, patch

import tomllib
from click.testing import CliRunner

from aictl.cli import main
from aictl.kusto import KustoSettings
from aictl.platforms import update_config_settings
from aictl.stores.kusto.provisioning import (
    DatabaseResult,
    classify_cluster,
    ensure_database,
    probe_database,
    validate_database_name,
)
from aictl.stores.kusto.schema import SchemaStatus


def test_update_config_settings_preserves_comments_and_uncomments_roots(tmp_path: Path) -> None:
    cfg_file = tmp_path / "config.toml"
    update_config_settings(
        {
            ("storage", "kusto_cluster"): "https://mycluster.westeurope.kusto.windows.net",
            ("storage", "kusto_database"): "aictl_alice",
            ("monitor", "roots"): ["C:/Projects", "C:/OSS"],
            ("serve", "port"): 8585,
        },
        cfg_file,
    )
    text = cfg_file.read_text(encoding="utf-8")
    assert "# aictl configuration" in text
    parsed = tomllib.loads(text)
    assert parsed["storage"]["kusto_cluster"] == "https://mycluster.westeurope.kusto.windows.net"
    assert parsed["storage"]["kusto_database"] == "aictl_alice"
    assert parsed["monitor"]["roots"] == ["C:/Projects", "C:/OSS"]
    assert parsed["serve"]["port"] == 8585

    # Idempotent second update replaces active values cleanly
    update_config_settings({("storage", "kusto_database"): "aictl_bob"}, cfg_file)
    parsed2 = tomllib.loads(cfg_file.read_text(encoding="utf-8"))
    assert parsed2["storage"]["kusto_database"] == "aictl_bob"
    assert parsed2["monitor"]["roots"] == ["C:/Projects", "C:/OSS"]


def test_classify_cluster_variants() -> None:
    emu = classify_cluster("http://localhost:8080")
    assert emu.kind == "emulator"

    adx = classify_cluster("https://ingest-zaictl.swedencentral.dev.kusto.windows.net")
    assert adx.kind == "adx"
    assert adx.engine_url == "https://zaictl.swedencentral.dev.kusto.windows.net"
    assert adx.cluster_name == "zaictl"
    assert adx.region_hint == "swedencentral"

    fab = classify_cluster("https://abc123.z1.kusto.fabric.microsoft.com")
    assert fab.kind == "fabric"

    unk = classify_cluster("https://kusto.internal.corp")
    assert unk.kind == "unknown"


def test_validate_database_name() -> None:
    assert validate_database_name("aictl_v2") == "aictl_v2"
    try:
        validate_database_name("bad db; drop")
        raise AssertionError("Expected ValueError")
    except ValueError:
        pass


def test_ensure_database_skips_creation_when_existing() -> None:
    settings = KustoSettings.from_values("https://mycluster.westeurope.kusto.windows.net", "aictl_v2")
    assert settings is not None
    client = MagicMock()
    client.execute_mgmt.return_value = None

    assert probe_database(client, "aictl_v2") == ("exists", "")
    res = ensure_database(settings, client=client)
    assert res.status == "exists"
    assert res.cluster_kind == "adx"


def test_ensure_database_creates_emulator_db_when_missing() -> None:
    settings = KustoSettings.from_values("http://localhost:8080", "aictl_test")
    assert settings is not None
    client = MagicMock()
    client.execute_mgmt.side_effect = RuntimeError("BadRequest_DatabaseNotFound: Database 'aictl_test' was not found")

    fake_resp = MagicMock()
    fake_resp.status = 200
    fake_resp.__enter__.return_value = fake_resp
    fake_resp.__exit__.return_value = None

    with patch("aictl.stores.kusto.provisioning.urllib.request.urlopen", return_value=fake_resp) as mock_open:
        res = ensure_database(settings, client=client, emulator_persist="/kustodata/dbs")

    assert res.status == "created"
    assert res.cluster_kind == "emulator"
    req = mock_open.call_args.args[0]
    body = json.loads(req.data.decode("utf-8"))
    assert '.create database [\'aictl_test\'] persist (@"/kustodata/dbs/aictl_test/md", @"/kustodata/dbs/aictl_test/data")' == body["csl"]


def test_ensure_database_creates_adx_db_via_arm_and_assigns_admin() -> None:
    settings = KustoSettings.from_values("https://ingest-zaictl.swedencentral.dev.kusto.windows.net", "aictl_alice")
    assert settings is not None
    client = MagicMock()
    client.execute_mgmt.side_effect = RuntimeError("EntityNotFound: Database 'aictl_alice' was not found")

    def fake_run_az(args: list[str], *, timeout: int = 60) -> tuple[int, str, str]:
        if args[:2] == ["account", "show"]:
            return 0, json.dumps({"id": "sub-1", "tenantId": "ten-1", "user": {"name": "alice@contoso.com"}}), ""
        if args[:3] == ["ad", "signed-in-user", "show"]:
            return 0, "oid-1", ""
        if args[:2] == ["resource", "list"]:
            return 0, json.dumps([{"name": "zaictl", "resourceGroup": "rg-kusto", "location": "swedencentral", "id": "/subscriptions/sub-1/resourceGroups/rg-kusto/providers/Microsoft.Kusto/clusters/zaictl"}]), ""
        if args[:3] == ["rest", "--method", "PUT"]:
            return 0, "{}", ""
        return 1, "", f"unexpected az call: {args}"

    with patch("aictl.stores.kusto.provisioning._run_az", side_effect=fake_run_az) as mock_az:
        res = ensure_database(settings, client=client)

    assert res.status == "created"
    assert res.method == "az-arm"
    assert res.admin_assigned is True
    put_uris = [c.args[0][c.args[0].index("--uri") + 1] for c in mock_az.call_args_list if c.args[0][:3] == ["rest", "--method", "PUT"]]
    assert any("/clusters/zaictl/databases/aictl_alice?" in u for u in put_uris)
    assert any("/databases/aictl_alice/principalAssignments/aictl-admin-" in u for u in put_uris)


def test_ensure_database_reports_owner_commands_when_adx_arm_forbidden() -> None:
    settings = KustoSettings.from_values("https://zaictl.swedencentral.dev.kusto.windows.net", "aictl_bob")
    assert settings is not None
    client = MagicMock()
    client.execute_mgmt.side_effect = RuntimeError("EntityNotFound: Database 'aictl_bob' was not found")

    def fake_run_az(args: list[str], *, timeout: int = 60) -> tuple[int, str, str]:
        if args[:2] == ["account", "show"]:
            return 0, json.dumps({"id": "sub-1", "tenantId": "ten-1", "user": {"name": "bob@contoso.com"}}), ""
        if args[:3] == ["ad", "signed-in-user", "show"]:
            return 0, "", ""
        if args[:2] == ["resource", "list"]:
            return 0, json.dumps([{"name": "zaictl", "resourceGroup": "rg-kusto", "location": "swedencentral", "id": "/subscriptions/sub-1/resourceGroups/rg-kusto/providers/Microsoft.Kusto/clusters/zaictl"}]), ""
        if args[:3] == ["rest", "--method", "PUT"]:
            return 1, "", "AuthorizationFailed: The client does not have authorization to perform action"
        return 1, "", ""

    with patch("aictl.stores.kusto.provisioning._run_az", side_effect=fake_run_az):
        res = ensure_database(settings, client=client)

    assert res.status == "permission_required"
    assert len(res.owner_commands) == 2
    assert "az kusto database create --cluster-name zaictl --resource-group rg-kusto --database-name aictl_bob" in res.owner_commands[0]
    assert ".add database ['aictl_bob'] admins ('aaduser=bob@contoso.com')" == res.owner_commands[1]


def test_ensure_database_fabric_manual_and_rest() -> None:
    settings = KustoSettings.from_values("https://xyz.z1.kusto.fabric.microsoft.com", "aictl_fab")
    assert settings is not None
    client = MagicMock()
    client.execute_mgmt.side_effect = RuntimeError("Database 'aictl_fab' was not found")

    res_manual = ensure_database(settings, client=client)
    assert res_manual.status == "manual_required"
    assert "--fabric-workspace-id" in res_manual.message

    fake_resp = MagicMock()
    fake_resp.status = 201
    fake_resp.__enter__.return_value = fake_resp
    fake_resp.__exit__.return_value = None
    with (
        patch("aictl.stores.kusto.provisioning._run_az", return_value=(0, "tok-123\n", "")),
        patch("aictl.stores.kusto.provisioning.urllib.request.urlopen", return_value=fake_resp),
    ):
        res_created = ensure_database(settings, client=client, fabric_workspace_id="ws-guid-1")
    assert res_created.status == "created"
    assert res_created.method == "fabric-rest"


def test_cli_onboard_dry_run_and_full_flow(tmp_path: Path, monkeypatch) -> None:
    cfg_file = tmp_path / "config.toml"
    work_dir = tmp_path / "Projects"
    work_dir.mkdir()
    monkeypatch.setattr("aictl.commands.onboard.config_path", lambda: cfg_file)
    monkeypatch.setattr("aictl.platforms.config_path", lambda: cfg_file)
    monkeypatch.delenv("AICTL_KUSTO_CLUSTER", raising=False)
    monkeypatch.delenv("AICTL_KUSTO_DATABASE", raising=False)

    runner = CliRunner()
    # 1. Dry run writes nothing
    dry = runner.invoke(
        main,
        [
            "onboard",
            "--kusto-cluster", "https://ingest-zaictl.swedencentral.dev.kusto.windows.net",
            "--kusto-database", "aictl_alice",
            "-r", str(work_dir),
            "--dry-run",
        ],
    )
    assert dry.exit_code == 0, dry.output
    assert not cfg_file.exists()
    assert "Dry run complete." in dry.output
    assert "Azure ARM (az rest PUT)" in dry.output

    # 2. Full onboard persists config, enables integrations, creates DB + schema, and starts daemon
    with (
        patch("aictl.commands.onboard.WriteGuard.install"),
        patch("aictl.commands.onboard.enable_all_integrations", return_value=["Installed hooks", "Enabled OTel"]) as mock_en,
        patch(
            "aictl.commands.onboard.ensure_database",
            return_value=DatabaseResult(
                status="created", cluster_kind="adx", database="aictl_alice",
                method="az-arm", message="Created ADX database 'aictl_alice'.", admin_assigned=True,
            ),
        ) as mock_db,
        patch("aictl.commands.onboard.KustoClientFactory.client", return_value=MagicMock()),
        patch(
            "aictl.commands.onboard.ensure_schema",
            return_value=SchemaStatus(streaming_available=True, data_epoch="ep123", tables_created=("sessions",), views_created=("sessions_current",)),
        ) as mock_schema,
        patch("aictl.commands.onboard._start_daemon_process", return_value=(True, "Daemon started (PID 1234)")) as mock_start,
    ):
        res = runner.invoke(
            main,
            [
                "onboard",
                "--kusto-cluster", "https://ingest-zaictl.swedencentral.dev.kusto.windows.net",
                "--kusto-database", "aictl_alice",
                "-r", str(work_dir),
            ],
        )

    assert res.exit_code == 0, res.output
    assert "Onboarding complete." in res.output
    assert "Database Admin assigned" in res.output
    assert "+1 tables, +1 views" in res.output
    mock_en.assert_called_once()
    mock_db.assert_called_once()
    mock_schema.assert_called_once()
    mock_start.assert_called_once()

    parsed = tomllib.loads(cfg_file.read_text(encoding="utf-8"))
    assert parsed["storage"]["kusto_cluster"] == "https://zaictl.swedencentral.dev.kusto.windows.net"
    assert parsed["storage"]["kusto_database"] == "aictl_alice"
    assert len(parsed["monitor"]["roots"]) == 1

    # 3. Permission failure prints owner commands and does NOT start daemon
    with (
        patch("aictl.commands.onboard.WriteGuard.install"),
        patch("aictl.commands.onboard.enable_all_integrations", return_value=["Enabled OTel"]),
        patch(
            "aictl.commands.onboard.ensure_database",
            return_value=DatabaseResult(
                status="permission_required", cluster_kind="adx", database="aictl_bob",
                method="az-arm", message="Access denied",
                owner_commands=(".add database ['aictl_bob'] admins ('aaduser=bob@contoso.com')",),
            ),
        ),
        patch("aictl.commands.onboard._start_daemon_process") as mock_start_denied,
    ):
        denied = runner.invoke(
            main,
            ["onboard", "--kusto-cluster", "https://zaictl.swedencentral.dev.kusto.windows.net", "--kusto-database", "aictl_bob"],
        )
    assert denied.exit_code == 1
    assert ".add database ['aictl_bob'] admins ('aaduser=bob@contoso.com')" in denied.output
    mock_start_denied.assert_not_called()
