# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""HTTP JSON routes for Kusto v2 (Layout 15) analytics and single-session forensics (``/api/v2/*``)."""

from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from typing import Any
from urllib.parse import parse_qs

from ..stores.base import StoreError, UnknownViewError
from ..stores.kusto.v2.queries import QUERIES_V2
from ..stores.kusto.v2.reader import KustoV2Reader

V2_ROUTE_MAP: dict[str, str] = {
    "/api/v2/overview": "overview.kpis",
    "/api/v2/models": "overview.model_efficiency",
    "/api/v2/tools": "overview.tool_health",
    "/api/v2/sessions": "sessions.list",
    "/api/v2/session/detail": "sessions.detail",
    "/api/v2/session/waterfall": "session.waterfall",
    "/api/v2/session/turns": "session.turns",
    "/api/v2/session/timeline": "session.timeline",
    "/api/v2/session/workflows": "session.workflow_dag",
    "/api/v2/session/cache": "session.cache_timeline",
    "/api/v2/session/reasoning": "session.reasoning_efficiency",
    "/api/v2/session/permissions": "session.permission_audit",
    "/api/v2/session/compactions": "session.compactions",
    "/api/v2/session/files": "session.files",
    "/api/v2/session/fusion": "session.fusion",
    "/api/v2/session/hooks": "session.hooks",
    "/api/v2/session/aliases": "session.aliases",
    "/api/v2/skills": "skills.daily",
    "/api/v2/fusion": "fusion.daily",
    "/api/v2/hooks": "hooks.daily",
    "/api/v2/live": "live.inflight",
    "/api/v2/schema-drift": "ops.schema_drift",
    "/api/v2/mv-health": "ops.mv_health",
    "/api/v2/verify": "verify.ground_truth",
}


def _parse_dt(raw: str) -> datetime | None:
    text = raw.strip()
    if not text:
        return None
    try:
        epoch = float(text)
        if epoch > 86_400.0:
            return datetime.fromtimestamp(epoch, timezone.utc)
    except ValueError:
        pass
    try:
        dt = datetime.fromisoformat(text.replace("Z", "+00:00"))
        return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def _json_bytes(payload: Any) -> bytes:
    return json.dumps(payload, default=str, ensure_ascii=False).encode("utf-8")


def _int_param(qs: dict[str, list[str]], key: str, default: int, *, low: int = 1, high: int = 5000) -> int:
    raw = (qs.get(key) or [""])[0].strip()
    if not raw:
        return default
    try:
        val = int(raw)
    except ValueError:
        return default
    return max(low, min(high, val))


def handle_v2_get(path: str, query: str, reader: KustoV2Reader | None) -> tuple[int, bytes]:
    """Dispatch a GET request under ``/api/v2/*``. Returns ``(http_status, json_bytes)``."""
    if path == "/api/v2/views":
        return 200, _json_bytes({
            "layout_version": 15,
            "routes": sorted(V2_ROUTE_MAP),
            "views": [
                {"name": name, "description": spec.description, "params": [p for p, _ in spec.params]}
                for name, spec in sorted(QUERIES_V2.items())
            ],
        })

    if reader is None:
        return 503, _json_bytes({"error": "Kusto v2 reader is not configured on this server"})

    view_name = V2_ROUTE_MAP.get(path)
    if view_name is None:
        return 404, _json_bytes({"error": f"Unknown v2 route: {path}"})

    spec = QUERIES_V2[view_name]
    qs = parse_qs(query, keep_blank_values=True)

    def _one(key: str) -> str:
        return (qs.get(key) or [""])[0].strip()

    days = _int_param(qs, "days", 30, low=1, high=3650)
    limit_rows = _int_param(qs, "limit", 100, low=1, high=2000)
    until = _parse_dt(_one("until")) or datetime.now(timezone.utc)
    since = _parse_dt(_one("since")) or (until - timedelta(days=days))

    param_names = {p for p, _ in spec.params}
    params: dict[str, Any] = {}
    if "since" in param_names:
        params["since"] = since
    if "until" in param_names:
        params["until"] = until
    if "node_filter" in param_names:
        params["node_filter"] = _one("node")
    if "tool_filter" in param_names:
        params["tool_filter"] = _one("tool")
    if "repo_filter" in param_names:
        params["repo_filter"] = _one("repo")
    if "limit_rows" in param_names:
        params["limit_rows"] = limit_rows
    if "max_age_minutes" in param_names:
        params["max_age_minutes"] = _int_param(qs, "minutes", 30, low=1, high=120)
    if "only_unknown" in param_names:
        params["only_unknown"] = _one("all").lower() not in ("1", "true", "yes")
    if "sid" in param_names:
        sid = _one("session_id") or _one("sid")
        if view_name in {
            "sessions.detail", "session.waterfall", "session.turns", "session.timeline",
            "session.workflow_dag", "session.cache_timeline", "session.files",
            "session.fusion", "session.hooks",
        } and not sid:
            return 400, _json_bytes({"error": "session_id query parameter is required"})
        params["sid"] = sid

    try:
        rows = reader.query_view(view_name, params)
    except (UnknownViewError, StoreError) as exc:
        return 500, _json_bytes({"error": str(exc)})
    return 200, _json_bytes({"view": view_name, "count": len(rows), "rows": rows})
