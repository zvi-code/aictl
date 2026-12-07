# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""Detect Kusto host kind, check database existence, and auto-create missing databases when permitted.

Supports three cluster types:
- Local Kusto emulator (``localhost`` / ``127.0.0.1``): creates via ``.create database`` management call.
- Azure Data Explorer (``*.kusto.windows.net`` and sovereign clouds): discovers ARM cluster metadata
  via ``az resource list`` and creates via ``az rest`` (requiring no ``az kusto`` extension), then
  grants Database Admin to the signed-in principal when needed.
- Microsoft Fabric Eventhouse (``*.kusto.fabric.microsoft.com``): creates via Fabric REST API when
  ``workspace_id`` is provided, otherwise reports actionable creation instructions.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import urllib.error
import urllib.request
import uuid
from dataclasses import dataclass
from typing import Any, Literal
from urllib.parse import urlsplit

from ...kusto import KustoSettings, engine_url
from ...platforms import run_bounded
from .client import KustoClientFactory, quote

ClusterKind = Literal["emulator", "adx", "fabric", "unknown"]
DbProbeState = Literal["exists", "missing", "denied", "unreachable"]

_LOCAL_HOSTS = frozenset({"localhost", "127.0.0.1", "::1", "host.docker.internal"})
_ADX_SUFFIXES = (
    ".kusto.windows.net",
    ".kusto.azuresynapse.net",
    ".kusto.usgovcloudapi.net",
    ".kusto.chinacloudapi.cn",
    ".kusto.data.microsoft.com",
)
_FABRIC_SUFFIXES = (".kusto.fabric.microsoft.com", ".fabric.microsoft.com")
_DB_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,259}$")
_ARM_API_VERSION = "2023-08-15"


@dataclass(frozen=True, slots=True)
class ClusterInfo:
    kind: ClusterKind
    engine_url: str
    host: str
    cluster_name: str = ""
    region_hint: str = ""


@dataclass(frozen=True, slots=True)
class DatabaseResult:
    status: Literal["exists", "created", "would_create", "permission_required", "manual_required", "failed"]
    cluster_kind: ClusterKind
    database: str
    method: str = ""
    message: str = ""
    owner_commands: tuple[str, ...] = ()
    admin_assigned: bool = False


def validate_database_name(name: str) -> str:
    cleaned = (name or "").strip()
    if not _DB_NAME_RE.fullmatch(cleaned):
        raise ValueError(
            f"Invalid Kusto database name {name!r}: use letters, digits, '.', '_' or '-' (starting with a letter or digit)."
        )
    return cleaned


def classify_cluster(cluster_url: str) -> ClusterInfo:
    """Classify a Kusto cluster URL into emulator, ADX, Fabric, or unknown."""
    normalized = engine_url((cluster_url or "").strip().rstrip("/"))
    if normalized and "://" not in normalized:
        normalized = "https://" + normalized
    parsed = urlsplit(normalized)
    host = (parsed.hostname or "").lower()
    if host in _LOCAL_HOSTS:
        return ClusterInfo(kind="emulator", engine_url=normalized, host=host)
    if any(host.endswith(suf) for suf in _FABRIC_SUFFIXES):
        first = host.split(".", 1)[0]
        return ClusterInfo(kind="fabric", engine_url=normalized, host=host, cluster_name=first)
    for suf in _ADX_SUFFIXES:
        if host.endswith(suf):
            prefix = host[: -len(suf)]
            parts = [p for p in prefix.split(".") if p]
            cname = parts[0] if parts else ""
            # Handle both <name>.<region> and <name>.<region>.dev
            region = parts[1] if len(parts) >= 2 else ""
            return ClusterInfo(
                kind="adx",
                engine_url=normalized,
                host=host,
                cluster_name=cname,
                region_hint=region,
            )
    return ClusterInfo(kind="unknown", engine_url=normalized, host=host)


def _error_text(exc: BaseException) -> str:
    parts = [str(exc)]
    for attr in ("message_text", "error_message"):
        val = getattr(exc, attr, None)
        if val:
            parts.append(str(val))
    return " ".join(parts)


def _is_not_found(exc: BaseException) -> bool:
    text = _error_text(exc).casefold()
    return any(
        needle in text
        for needle in (
            "entitynotfound",
            "databasenotfound",
            "database not found",
            "was not found",
            "does not exist",
            "sem0100",
            "badrequest_databasenotfound",
        )
    )


def _is_denied(exc: BaseException) -> bool:
    status = getattr(getattr(exc, "http_response", None), "status_code", None)
    if status in (401, 403):
        return True
    text = _error_text(exc).casefold()
    return any(
        needle in text
        for needle in ("forbidden", "unauthorized", "not authorized", "insufficient permission", "access denied")
    )


def probe_database(client: Any, database: str) -> tuple[DbProbeState, str]:
    """Check whether *database* exists and is reachable by *client*."""
    try:
        client.execute_mgmt(database, ".show database")
        return "exists", ""
    except Exception as exc:  # noqa: BLE001
        msg = _error_text(exc)
        if _is_not_found(exc):
            return "missing", msg
        if _is_denied(exc):
            return "denied", msg
        return "unreachable", msg


def _az_executable() -> str | None:
    if os.name == "nt":
        return shutil.which("az.cmd") or shutil.which("az")
    return shutil.which("az")


def _run_az(args: list[str], *, timeout: int = 60) -> tuple[int, str, str]:
    az = _az_executable()
    if not az:
        return 127, "", "Azure CLI ('az') was not found on PATH."
    try:
        proc = run_bounded([az, *args], capture_output=True, text=True, timeout=timeout)
        return proc.returncode, proc.stdout or "", proc.stderr or ""
    except (OSError, subprocess.SubprocessError) as exc:
        return 1, "", str(exc)


def az_identity() -> tuple[dict[str, str] | None, str]:
    """Return signed-in Azure CLI account info ({upn, tenant_id, subscription_id, object_id}), or error."""
    rc, out, err = _run_az(["account", "show", "--output", "json"], timeout=30)
    if rc != 0:
        return None, (err or out or "Not signed in to Azure CLI. Run `az login` first.").strip()
    try:
        acc = json.loads(out)
    except ValueError:
        return None, "Could not parse `az account show` output."
    user = acc.get("user") if isinstance(acc.get("user"), dict) else {}
    upn = str(user.get("name") or "").strip()
    tenant_id = str(acc.get("tenantId") or "").strip()
    sub_id = str(acc.get("id") or "").strip()
    obj_id = ""
    rc2, out2, _ = _run_az(["ad", "signed-in-user", "show", "--query", "id", "-o", "tsv"], timeout=20)
    if rc2 == 0 and out2.strip():
        obj_id = out2.strip()
    return {"upn": upn, "tenant_id": tenant_id, "subscription_id": sub_id, "object_id": obj_id}, ""


def discover_adx_cluster(
    cluster_name: str,
    *,
    resource_group: str | None = None,
    subscription: str | None = None,
    location: str | None = None,
) -> tuple[dict[str, str] | None, str]:
    """Locate an ADX cluster's ARM coordinates (subscription, resource_group, location, id)."""
    if resource_group and subscription and location:
        arm_id = (
            f"/subscriptions/{subscription}/resourceGroups/{resource_group}"
            f"/providers/Microsoft.Kusto/clusters/{cluster_name}"
        )
        return {
            "id": arm_id,
            "name": cluster_name,
            "resource_group": resource_group,
            "subscription": subscription,
            "location": location,
        }, ""

    cmd = ["resource", "list", "--resource-type", "Microsoft.Kusto/clusters", "--output", "json"]
    if resource_group:
        cmd.extend(["--resource-group", resource_group])
    if subscription:
        cmd.extend(["--subscription", subscription])
    rc, out, err = _run_az(cmd, timeout=45)
    if rc != 0:
        return None, (err or out or "Could not list Azure Kusto clusters via `az resource list`.").strip()
    try:
        items = json.loads(out)
    except ValueError:
        return None, "Could not parse `az resource list` output."
    if not isinstance(items, list):
        items = []

    target = cluster_name.lower()
    match = next((it for it in items if isinstance(it, dict) and str(it.get("name") or "").lower() == target), None)
    if match is None:
        return None, (
            f"Cluster '{cluster_name}' was not found in the active Azure subscription"
            + (f" / resource group '{resource_group}'" if resource_group else "")
            + ". Pass --subscription and --resource-group if it lives in another subscription."
        )
    arm_id = str(match.get("id") or "")
    sub = subscription or ""
    if not sub and "/subscriptions/" in arm_id:
        parts = arm_id.split("/")
        try:
            sub = parts[parts.index("subscriptions") + 1]
        except (ValueError, IndexError):
            sub = ""
    rg = resource_group or str(match.get("resourceGroup") or "")
    loc = location or str(match.get("location") or "")
    return {"id": arm_id, "name": str(match.get("name") or cluster_name), "resource_group": rg, "subscription": sub, "location": loc}, ""


def _create_emulator_database(info: ClusterInfo, database: str, *, persist_root: str | None = None) -> tuple[bool, str]:
    db_quoted = quote(database)
    if persist_root:
        base = persist_root.rstrip("/")
        csl = f'.create database {db_quoted} persist (@"{base}/{database}/md", @"{base}/{database}/data")'
    else:
        csl = f".create database {db_quoted} volatile"
    url = f"{info.engine_url.rstrip('/')}/v1/rest/mgmt"
    body = json.dumps({"csl": csl}).encode("utf-8")
    req = urllib.request.Request(url, data=body, headers={"Content-Type": "application/json"}, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:  # noqa: S310
            if 200 <= resp.status < 300:
                return True, csl
            return False, f"HTTP {resp.status}"
    except (urllib.error.URLError, OSError) as exc:
        return False, str(exc)


def _create_adx_database_arm(
    arm: dict[str, str],
    database: str,
    *,
    soft_delete_period: str = "P365D",
    hot_cache_period: str = "P31D",
) -> tuple[bool, str]:
    """Create an ADX read-write database via `az rest` ARM PUT (no az kusto extension needed)."""
    uri = (
        f"https://management.azure.com/subscriptions/{arm['subscription']}"
        f"/resourceGroups/{arm['resource_group']}/providers/Microsoft.Kusto"
        f"/clusters/{arm['name']}/databases/{database}?api-version={_ARM_API_VERSION}"
    )
    payload = {
        "kind": "ReadWrite",
        "location": arm["location"],
        "properties": {
            "softDeletePeriod": soft_delete_period,
            "hotCachePeriod": hot_cache_period,
        },
    }
    rc, out, err = _run_az(
        ["rest", "--method", "PUT", "--uri", uri, "--body", json.dumps(payload), "--headers", "Content-Type=application/json"],
        timeout=180,
    )
    if rc != 0:
        return False, (err or out or "ARM database creation failed").strip()
    return True, uri


def _assign_adx_db_admin_arm(
    arm: dict[str, str],
    database: str,
    identity: dict[str, str],
) -> tuple[bool, str]:
    """Assign Database Admin on *database* to the signed-in user via ARM principalAssignments."""
    principal_id = identity.get("upn") or identity.get("object_id") or ""
    tenant_id = identity.get("tenant_id") or ""
    if not principal_id or not tenant_id:
        return False, "Missing signed-in user identity or tenant ID."
    assign_name = f"aictl-admin-{uuid.uuid5(uuid.NAMESPACE_DNS, f'{database}:{principal_id}').hex[:12]}"
    uri = (
        f"https://management.azure.com/subscriptions/{arm['subscription']}"
        f"/resourceGroups/{arm['resource_group']}/providers/Microsoft.Kusto"
        f"/clusters/{arm['name']}/databases/{database}/principalAssignments/{assign_name}"
        f"?api-version={_ARM_API_VERSION}"
    )
    payload = {
        "kind": "AAD",
        "properties": {
            "principalId": principal_id,
            "role": "Admin",
            "tenantId": tenant_id,
            "principalType": "User",
        },
    }
    rc, out, err = _run_az(
        ["rest", "--method", "PUT", "--uri", uri, "--body", json.dumps(payload), "--headers", "Content-Type=application/json"],
        timeout=120,
    )
    if rc != 0:
        return False, (err or out or "ARM principal assignment failed").strip()
    return True, assign_name


def _create_fabric_database(workspace_id: str, database: str, eventhouse_id: str | None = None) -> tuple[bool, str]:
    """Create a Fabric KQL database via Fabric REST API using an Azure CLI Fabric token."""
    rc, tok_out, tok_err = _run_az(
        ["account", "get-access-token", "--resource", "https://api.fabric.microsoft.com", "--query", "accessToken", "-o", "tsv"],
        timeout=30,
    )
    if rc != 0 or not tok_out.strip():
        return False, (tok_err or "Could not acquire Fabric access token via Azure CLI.").strip()
    token = tok_out.strip()
    url = f"https://api.fabric.microsoft.com/v1/workspaces/{workspace_id}/kqlDatabases"
    body_obj: dict[str, Any] = {"displayName": database}
    if eventhouse_id:
        body_obj["creationPayload"] = {"databaseType": "ReadWrite", "parentEventhouseItemId": eventhouse_id}
    req = urllib.request.Request(
        url,
        data=json.dumps(body_obj).encode("utf-8"),
        headers={"Content-Type": "application/json", "Authorization": f"Bearer {token}"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:  # noqa: S310
            if 200 <= resp.status < 300:
                return True, url
            return False, f"HTTP {resp.status}"
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")[:300]
        return False, f"HTTP {exc.code}: {detail}"
    except (urllib.error.URLError, OSError) as exc:
        return False, str(exc)


def _owner_commands_for_adx(
    info: ClusterInfo,
    database: str,
    *,
    resource_group: str | None = None,
    location: str | None = None,
    upn: str | None = None,
) -> tuple[str, ...]:
    cname = info.cluster_name or "<cluster-name>"
    rg = resource_group or "<resource-group>"
    loc = location or info.region_hint or "<region>"
    user = upn or "<colleague@company.com>"
    return (
        (
            f"az kusto database create --cluster-name {cname} --resource-group {rg} "
            f"--database-name {database} --read-write-database soft-delete-period=P365D "
            f"hot-cache-period=P31D location={loc}"
        ),
        f".add database {quote(database)} admins ('aaduser={user}')",
    )


def ensure_database(
    settings: KustoSettings,
    *,
    create_if_missing: bool = True,
    resource_group: str | None = None,
    subscription: str | None = None,
    location: str | None = None,
    emulator_persist: str | None = None,
    fabric_workspace_id: str | None = None,
    fabric_eventhouse_id: str | None = None,
    dry_run: bool = False,
    client: Any | None = None,
) -> DatabaseResult:
    """Check that ``settings.database`` exists, creating it with the right cluster-specific method if absent."""
    db = validate_database_name(settings.database)
    info = classify_cluster(settings.cluster)

    if dry_run:
        method = (
            "emulator .create database"
            if info.kind == "emulator"
            else "Azure ARM (az rest PUT)"
            if info.kind == "adx"
            else "Fabric REST API"
            if info.kind == "fabric" and fabric_workspace_id
            else "manual"
        )
        return DatabaseResult(
            status="would_create" if create_if_missing else "exists",
            cluster_kind=info.kind,
            database=db,
            method=method,
            message=f"Would check database '{db}' on {info.engine_url} ({info.kind})"
            + (f" and create via {method} if absent." if create_if_missing else "."),
        )

    kusto_client = client if client is not None else KustoClientFactory.client(settings)
    state, detail = probe_database(kusto_client, db)

    if state == "exists":
        return DatabaseResult(
            status="exists",
            cluster_kind=info.kind,
            database=db,
            method="probe",
            message=f"Database '{db}' already exists and is accessible.",
        )

    if state == "denied":
        ident, _ = az_identity() if info.kind != "emulator" else (None, "")
        upn = (ident or {}).get("upn") or "<your-email@company.com>"
        return DatabaseResult(
            status="permission_required",
            cluster_kind=info.kind,
            database=db,
            method="probe",
            message=f"Database '{db}' exists or is restricted, and your account lacks access: {detail[:240]}",
            owner_commands=(f".add database {quote(db)} admins ('aaduser={upn}')",),
        )

    if state == "unreachable":
        return DatabaseResult(
            status="failed",
            cluster_kind=info.kind,
            database=db,
            method="probe",
            message=f"Could not reach {info.engine_url}: {detail[:300]}",
        )

    # state == "missing"
    if not create_if_missing:
        cmds = _owner_commands_for_adx(info, db, resource_group=resource_group, location=location) if info.kind == "adx" else ()
        return DatabaseResult(
            status="manual_required",
            cluster_kind=info.kind,
            database=db,
            method="disabled",
            message=f"Database '{db}' does not exist and --no-create-db was set.",
            owner_commands=cmds,
        )

    # 1. Local Kusto emulator
    if info.kind == "emulator":
        ok, res = _create_emulator_database(info, db, persist_root=emulator_persist)
        if not ok:
            return DatabaseResult(
                status="failed",
                cluster_kind="emulator",
                database=db,
                method="emulator-mgmt",
                message=f"Failed to create emulator database '{db}': {res}",
            )
        return DatabaseResult(
            status="created",
            cluster_kind="emulator",
            database=db,
            method="emulator-mgmt",
            message=f"Created local emulator database '{db}' ({'persistent' if emulator_persist else 'volatile'}).",
        )

    # 2. Azure Data Explorer (ARM REST via az CLI)
    if info.kind == "adx":
        ident, id_err = az_identity()
        if ident is None:
            return DatabaseResult(
                status="failed",
                cluster_kind="adx",
                database=db,
                method="az-arm",
                message=f"Database '{db}' does not exist, and Azure CLI is not signed in: {id_err}",
                owner_commands=("az login",) + _owner_commands_for_adx(info, db, resource_group=resource_group, location=location),
            )
        arm, arm_err = discover_adx_cluster(
            info.cluster_name,
            resource_group=resource_group,
            subscription=subscription or ident.get("subscription_id") or None,
            location=location or info.region_hint or None,
        )
        if arm is None:
            return DatabaseResult(
                status="permission_required",
                cluster_kind="adx",
                database=db,
                method="az-arm",
                message=f"Database '{db}' does not exist and cluster ARM discovery failed: {arm_err}",
                owner_commands=_owner_commands_for_adx(
                    info, db, resource_group=resource_group, location=location, upn=ident.get("upn")
                ),
            )
        ok, create_msg = _create_adx_database_arm(arm, db)
        if not ok:
            auth_fail = any(w in create_msg.casefold() for w in ("authorizationfailed", "forbidden", "does not have authorization"))
            return DatabaseResult(
                status="permission_required" if auth_fail else "failed",
                cluster_kind="adx",
                database=db,
                method="az-arm",
                message=f"Could not create ADX database '{db}' on cluster '{arm['name']}': {create_msg[:300]}",
                owner_commands=_owner_commands_for_adx(
                    info, db, resource_group=arm.get("resource_group"), location=arm.get("location"), upn=ident.get("upn")
                ),
            )
        # Ensure signed-in user has data-plane Admin on the newly created database.
        admin_ok, _ = _assign_adx_db_admin_arm(arm, db, ident)
        return DatabaseResult(
            status="created",
            cluster_kind="adx",
            database=db,
            method="az-arm",
            message=f"Created ADX database '{db}' on cluster '{arm['name']}' (rg: {arm['resource_group']}, location: {arm['location']}).",
            admin_assigned=admin_ok,
        )

    # 3. Microsoft Fabric Eventhouse
    if info.kind == "fabric":
        if fabric_workspace_id:
            ok, msg = _create_fabric_database(fabric_workspace_id, db, eventhouse_id=fabric_eventhouse_id)
            if ok:
                return DatabaseResult(
                    status="created",
                    cluster_kind="fabric",
                    database=db,
                    method="fabric-rest",
                    message=f"Created Fabric KQL database '{db}' in workspace {fabric_workspace_id}.",
                )
            return DatabaseResult(
                status="failed",
                cluster_kind="fabric",
                database=db,
                method="fabric-rest",
                message=f"Fabric KQL database creation failed: {msg}",
            )
        return DatabaseResult(
            status="manual_required",
            cluster_kind="fabric",
            database=db,
            method="fabric-ui",
            message=(
                f"Database '{db}' was not found on Fabric Eventhouse ({info.host}). "
                "Create the KQL database in your Fabric Eventhouse (or re-run with --fabric-workspace-id <guid>)."
            ),
        )

    # 4. Unknown custom host: try emulator-style management command fallback cleanly
    ok, res = _create_emulator_database(info, db, persist_root=emulator_persist)
    if ok:
        return DatabaseResult(
            status="created",
            cluster_kind="unknown",
            database=db,
            method="mgmt-rest",
            message=f"Created database '{db}' on {info.engine_url}.",
        )
    return DatabaseResult(
        status="manual_required",
        cluster_kind="unknown",
        database=db,
        method="manual",
        message=f"Database '{db}' does not exist on {info.engine_url}, and automatic creation is not supported for this host ({res}).",
    )
