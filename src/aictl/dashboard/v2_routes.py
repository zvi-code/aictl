# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""HTTP JSON routes for Kusto v2 (Layout 15) analytics and single-session forensics (``/api/v2/*``)."""

from __future__ import annotations

import json
import math
from datetime import datetime, timedelta, timezone
from typing import Any
from urllib.parse import parse_qs

from ..data.model_pricing import canonical_model_id
from ..stores import local_node_id, normalize_node_id
from ..stores.base import StoreError, UnknownViewError
from ..stores.kusto.layout import LAYOUT_VERSION
from ..stores.kusto.v2.queries import INSIGHT_ROW_FIELDS, QUERIES_V2
from ..stores.kusto.v2.reader import KustoV2Reader
from ..tool_scope import stored_ids_for
from .projection_utils import mask_secrets

V2_ROUTE_MAP: dict[str, str] = {
    "/api/v2/governance/atlas": "governance.tools",
    "/api/v2/governance/project": "governance.project_stack",
    "/api/v2/governance/agents": "governance.agent_runtime",
    "/api/v2/overview": "overview.kpis",
    "/api/v2/models": "overview.model_efficiency",
    "/api/v2/tools": "overview.tool_health",
    "/api/v2/nodes": "ops.nodes_overview",
    "/api/v2/graph/lineage": "graph.lineage",
    "/api/v2/patterns": "analytics.patterns",
    "/api/v2/latency": "analytics.latency",
    "/api/v2/insights/rhythm": "analytics.rhythm",
    "/api/v2/insights/frontier": "analytics.frontier",
    "/api/v2/insights/cache-expiry": "analytics.cache_expiry",
    "/api/v2/insights/compaction": "analytics.compaction",
    "/api/v2/insights/tool-quadrant": "analytics.tool_quadrant",
    "/api/v2/insights/orchestration": "analytics.orchestration",
    "/api/v2/insights/delivery": "analytics.delivery",
    "/api/v2/insights/process": "analytics.process",
    "/api/v2/repo-activity": "ops.repo_activity",
    "/api/v2/session/thinking": "session.thinking_trace",
    "/api/v2/sessions": "sessions.list",
    "/api/v2/session/detail": "sessions.detail",
    "/api/v2/session/process": "session.process",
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
        dt = datetime.fromisoformat(text.replace("Z", "+00:00"))
        return dt.astimezone(timezone.utc) if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except (ValueError, OverflowError):
        pass
    try:
        return datetime.fromtimestamp(float(text), timezone.utc)
    except (ValueError, OverflowError, OSError):
        return None


def _sanitize_json(value: Any) -> Any:
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, dict):
        return {k: _sanitize_json(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_sanitize_json(v) for v in value]
    if isinstance(value, tuple):
        return [_sanitize_json(v) for v in value]
    return value


def _json_bytes(payload: Any) -> bytes:
    return json.dumps(_sanitize_json(payload), default=str, ensure_ascii=False, allow_nan=False).encode("utf-8")


def _int_param(qs: dict[str, list[str]], key: str, default: int, *, low: int = 1, high: int = 5000) -> int:
    raw = (qs.get(key) or [""])[0].strip()
    if not raw:
        return default
    try:
        val = int(raw)
    except ValueError:
        return default
    return max(low, min(high, val))


def handle_v2_get(path: str, query: str, reader: KustoV2Reader | None, *, keep_text: bool = True,
                  text_floor: float = 0.0) -> tuple[int, bytes]:
    """Dispatch a GET request under ``/api/v2/*``. Returns ``(http_status, json_bytes)``."""
    if path == "/api/v2/views":
        return 200, _json_bytes({
            "layout_version": LAYOUT_VERSION,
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

    days = _int_param(qs, "days", 14 if view_name == "governance.agent_runtime" else 30, low=1, high=3650)
    default_limit = 600 if view_name == "session.waterfall" else spec.default_limit
    limit_rows = _int_param(qs, "limit", default_limit, low=1, high=2000)
    until = _parse_dt(_one("until")) if "until" in qs else datetime.now(timezone.utc)
    if until is None:
        return 400, _json_bytes({"error": "Invalid until timestamp"})
    if "since" in qs:
        since = datetime(1970, 1, 1, tzinfo=timezone.utc) if _one("since") == "all" else _parse_dt(_one("since"))
    elif view_name.startswith("session.") and (_one("session_id") or _one("sid")) and "days" not in qs:
        since = datetime(2020, 1, 1, tzinfo=timezone.utc)
    else:
        try:
            since = until - timedelta(days=days)
        except OverflowError:
            since = None
    if since is None or since >= until:
        return 400, _json_bytes({"error": "since must be a valid timestamp before until"})

    param_names = {p for p, _ in spec.params}
    params: dict[str, Any] = {}
    if "since" in param_names:
        params["since"] = since
    if "until" in param_names:
        params["until"] = until
    if "node_filter" in param_names:
        scope = _one("scope")
        node = _one("node_id") or _one("node")
        if scope not in ("", "local", "node", "fleet") or (scope == "node" and not node):
            return 400, _json_bytes({"error": "scope must be local, fleet, or node with a node_id"})
        if _one("node") and _one("node_id") and _one("node").lower() != _one("node_id").lower():
            return 400, _json_bytes({"error": "Conflicting node and node_id"})
        try:
            local = normalize_node_id(local_node_id()) if scope == "local" else ""
            node = normalize_node_id(node) if node else local
        except ValueError:
            return 400, _json_bytes({"error": "Invalid node_id"})
        if local and node != local:
            return 400, _json_bytes({"error": "node_id conflicts with local scope"})
        params["node_filter"] = node
    if "project_filter" in param_names:
        paths = [*qs.get("project", []), *(p for v in qs.get("projects", []) for p in v.split(","))]
        paths = sorted({p.strip().replace("\\", "/") for p in paths if p.strip() and p.strip() != "all"})
        if view_name == "governance.project_stack" and len(paths) != 1:
            return 400, _json_bytes({"error": "Select exactly one project"})
        params["project_filter"] = json.dumps(paths) if any("," in p or p.startswith("[") for p in paths) else ",".join(paths)
    if "model_filter" in param_names:
        params["model_filter"] = canonical_model_id(_one("model")) if _one("model") not in ("", "all") else ""
    if "tool_filter" in param_names:
        tools = [part.strip() for raw in qs.get("tool", []) for part in raw.split(",") if part.strip()]
        params["tool_filter"] = "" if not tools or "all" in tools else ",".join(stored_ids_for(tools)) or "-"
    if "include_internal" in param_names:
        raw = _one("include_internal").lower() or "false"
        if raw not in ("1", "true", "yes", "on", "0", "false", "no", "off"):
            return 400, _json_bytes({"error": "include_internal must be a boolean"})
        params["include_internal"] = raw in ("1", "true", "yes", "on")
    if "repo_filter" in param_names:
        params["repo_filter"] = _one("repo")
    if "requested_session" in param_names:
        params["requested_session"] = _one("session_id") or _one("sid")
    if "after_row" in param_names:
        params["after_row"] = _one("after")
    if "include_text" in param_names:
        raw = _one("include_text").lower() or "true"
        if raw not in ("1", "true", "yes", "on", "0", "false", "no", "off"):
            return 400, _json_bytes({"error": "include_text must be a boolean"})
        params.update(include_text=raw in ("1", "true", "yes", "on"), keep_text=keep_text, text_floor=text_floor)
    if "limit_rows" in param_names:
        params["limit_rows"] = limit_rows
    if "tz_offset_minutes" in param_names:
        try:
            offset = int(_one("tz_offset_minutes") or "0")
            if not -840 <= offset <= 840:
                raise ValueError
        except ValueError:
            return 400, _json_bytes({"error": "tz_offset_minutes must be an integer from -840 to 840"})
        params["tz_offset_minutes"] = offset
    if "max_age_minutes" in param_names:
        params["max_age_minutes"] = _int_param(qs, "minutes", 30, low=1, high=120)
    if "only_unknown" in param_names:
        params["only_unknown"] = _one("all").lower() not in ("1", "true", "yes")
    if "sid" in param_names:
        sid = _one("session_id") or _one("sid")
        if view_name in {
            "sessions.detail", "session.process", "session.waterfall", "session.turns", "session.timeline",
            "session.workflow_dag", "session.cache_timeline", "session.files",
            "session.fusion", "session.hooks", "session.thinking_trace",
        } and not sid:
            return 400, _json_bytes({"error": "session_id query parameter is required"})
        params["sid"] = sid

    try:
        if view_name.startswith("governance."):
            from . import governance

            if view_name == "governance.tools":
                result = governance.atlas(reader, params, live=_one("scope") == "local" and "until" not in qs)
            elif view_name == "governance.project_stack":
                result = governance.project_stack(reader.query_view(view_name, params), params, paths[0])
            else:
                result = governance.agent_runtime(reader.query_view(view_name, params))
            return 200, _json_bytes(result)
        rows = reader.query_view(view_name, params)
    except (UnknownViewError, StoreError) as exc:
        return 500, _json_bytes({"error": str(exc)})
    if view_name == "session.process":
        from .process_view import build_session_process

        rows = build_session_process(rows, keep_text=keep_text)
    if view_name == "session.thinking_trace":
        for row in rows:
            for field in ("text", "block_title"):
                if row.get(field):
                    row[field] = mask_secrets(row[field])
    if variants := INSIGHT_ROW_FIELDS.get(view_name):
        rows = [{"row_type": r["row_type"], **{k: r[k] for k in variants[r["row_type"]]}} for r in rows]
    return 200, _json_bytes({"view": view_name, "count": len(rows), "rows": rows})
