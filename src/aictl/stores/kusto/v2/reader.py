# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""Parameterized reader for Kusto v2 (Layout 15+) databases."""

from __future__ import annotations

import json
from collections.abc import Mapping
from datetime import datetime, timedelta, timezone
from typing import Any

from ...base import UnknownViewError
from ..client import QUERY_TIMEOUT, Result, retrying
from .queries import QUERIES_V2, QuerySpecV2


def _coerce_param(value: Any, kql_type: str) -> Any:
    if kql_type == "datetime":
        if isinstance(value, datetime):
            if value.tzinfo is None:
                return value.replace(tzinfo=timezone.utc).isoformat()
            return value.astimezone(timezone.utc).isoformat()
        if isinstance(value, (int, float)):
            return datetime.fromtimestamp(float(value), tz=timezone.utc).isoformat()
        return str(value)
    if kql_type == "long":
        return int(value)
    if kql_type == "real":
        return float(value)
    if kql_type == "bool":
        if isinstance(value, str):
            normalized = value.strip().lower()
            if normalized in ("false", "0", "no", "off"):
                return False
            if normalized not in ("true", "1", "yes", "on"):
                raise ValueError(f"Invalid boolean parameter: {value!r}")
        return bool(value)
    if kql_type == "dynamic":
        data = json.loads(value) if isinstance(value, str) else value
        return f"dynamic({json.dumps(data, allow_nan=False)})"
    return str(value)


class KustoV2Reader:
    """Executes named, parameterized KQL views against a Layout 15 ``aictl_v2`` database."""

    def __init__(
        self,
        client: Any,
        database: str,
        *,
        queries: Mapping[str, QuerySpecV2] = QUERIES_V2,
    ) -> None:
        self.client = client
        self.database = database
        self.queries = queries

    def list_views(self) -> list[str]:
        return sorted(self.queries)

    def query_view(
        self,
        view_name: str,
        params: Mapping[str, Any] | None = None,
        *,
        timeout: timedelta = QUERY_TIMEOUT,
    ) -> list[dict[str, Any]]:
        """Execute a named v2 KQL view with typed ``ClientRequestProperties`` parameters."""
        spec = self.queries.get(view_name)
        if spec is None:
            raise UnknownViewError(f"Unknown v2 view {view_name!r}; available: {', '.join(sorted(self.queries))}")
        return self.execute_kql(spec.kql, params=params, param_types=dict(spec.params), timeout=timeout,
                                is_mgmt=spec.is_mgmt, native_dynamic=spec.native_dynamic)

    def execute_kql(
        self,
        kql: str,
        *,
        params: Mapping[str, Any] | None = None,
        param_types: Mapping[str, str] | None = None,
        timeout: timedelta = QUERY_TIMEOUT,
        is_mgmt: bool = False,
        native_dynamic: bool = False,
    ) -> list[dict[str, Any]]:
        """Execute a parameterized KQL query or management command and return row dicts."""
        from azure.kusto.data import ClientRequestProperties

        props = ClientRequestProperties()
        props.set_option(ClientRequestProperties.request_timeout_option_name, timeout)
        if params:
            for k, v in params.items():
                if v is None:
                    continue
                kql_type = (param_types or {}).get(k, "string")
                props.set_parameter(k, _coerce_param(v, kql_type))

        def _call() -> Any:
            if is_mgmt:
                return self.client.execute_mgmt(self.database, kql, props)
            return self.client.execute_query(self.database, kql, props)

        resp = retrying(_call, f"v2 query on {self.database}")
        result = Result.from_response(resp)
        rows = result.dicts()
        if native_dynamic:
            for key, typ in zip(result.names, result.types, strict=True):
                if typ == "dynamic":
                    for row in rows:
                        if row[key] is not None:
                            row[key] = json.loads(row[key])
        return rows

    # ── Convenience typed accessors ───────────────────────────────────────

    def overview_kpis(
        self,
        *,
        days: int = 30,
        node_filter: str = "",
        tool_filter: str = "",
    ) -> dict[str, Any]:
        until = datetime.now(timezone.utc)
        since = until - timedelta(days=days)
        rows = self.query_view("overview.kpis", {
            "since": since, "until": until, "node_filter": node_filter, "tool_filter": tool_filter,
        })
        return rows[0] if rows else {}

    def model_efficiency(self, *, days: int = 30, node_filter: str = "", limit: int = 100) -> list[dict[str, Any]]:
        until = datetime.now(timezone.utc)
        since = until - timedelta(days=days)
        return self.query_view("overview.model_efficiency", {
            "since": since, "until": until, "node_filter": node_filter, "limit_rows": limit,
        })

    def tool_health(self, *, days: int = 30, node_filter: str = "", limit: int = 100) -> list[dict[str, Any]]:
        until = datetime.now(timezone.utc)
        since = until - timedelta(days=days)
        return self.query_view("overview.tool_health", {
            "since": since, "until": until, "node_filter": node_filter, "limit_rows": limit,
        })

    def list_sessions(
        self,
        *,
        days: int = 30,
        node_filter: str = "",
        tool_filter: str = "",
        repo_filter: str = "",
        limit: int = 100,
    ) -> list[dict[str, Any]]:
        until = datetime.now(timezone.utc)
        since = until - timedelta(days=days)
        return self.query_view("sessions.list", {
            "since": since, "until": until,
            "node_filter": node_filter, "tool_filter": tool_filter,
            "repo_filter": repo_filter, "limit_rows": limit,
        })

    def session_waterfall(self, session_id: str) -> list[dict[str, Any]]:
        return self.query_view("session.waterfall", {"sid": session_id})

    def session_workflow_dag(self, session_id: str) -> list[dict[str, Any]]:
        return self.query_view("session.workflow_dag", {"sid": session_id})

    def session_cache_timeline(self, session_id: str) -> list[dict[str, Any]]:
        return self.query_view("session.cache_timeline", {"sid": session_id})

    def schema_drift(self, *, only_unknown: bool = True) -> list[dict[str, Any]]:
        return self.query_view("ops.schema_drift", {"only_unknown": only_unknown})

    def verify_ground_truth(self) -> dict[str, Any]:
        rows = self.query_view("verify.ground_truth")
        return rows[0] if rows else {}
