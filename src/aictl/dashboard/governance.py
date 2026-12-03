"""Read-only projections of reported configuration, workspace inventory and observed session inputs."""

from __future__ import annotations

import csv
import json
import math
import re
from collections import Counter, defaultdict
from functools import cache
from importlib.resources import files
from pathlib import PurePosixPath
from typing import Any
from urllib.parse import urlencode

from ..ingesters._common import project_key
from ..monitoring.tool_config import env_display
from ..secret_mask import PLACEHOLDER, mask_command_line, mask_text, mask_url
from ..stores.kusto.v2.reader import KustoV2Reader
from .history_scope import identity

Row = dict[str, Any]
DAY = 86400
UNKNOWN = "unknown"
LAYERS = ("managed/global", "user", "parent-dir", "project", "repo-local")
GLOBAL = {"managed", "policy", "system", "global", "user", "profile", "parent-dir", "parent"}
KINDS = ("instructions", "rules", "skills", "agents", "memory", "commands", "hooks", "config", "hidden")
GROUPS = ("prompts", "rules", "skills", "custom_agents", "memory", "commands", "hooks", "mcp_servers",
          "config_files", "model_pins", "restrictions", "settings")
_PRIVATE = re.compile(r"(?:secret|password|passwd|apikey|accesskey|authtoken|token|credentials?|cookies?|authorization|"
                      r"privatekey|headers?)$|systemprompt|^instructions?$|^prompt$|^content$|^systemmessage$")
_SUB = re.compile(r"subagent|delegat|parallelagent|multiagent")
_THINK = re.compile(r"effort|reasoning|thinking")
_PERM = re.compile(r"autonomy|permission|sandbox|approv|allowbypass")
_MAIN_MODEL = ("model", "chatmodel", "selectedmodel", "copilotselectedmodel", "defaultmodel")
_FIELDS = ("otel_enabled", "otel_endpoint", "otel_protocol", "pinned_model", "thinking_mode", "subagents",
           "autonomy_permissions", "auto_update", "launch_at_startup", "mcp_count", "hooks_count")


def _norm(s: str) -> str:
    return re.sub("[^a-z0-9]", "", s.lower())


def _dict(value: Any) -> Row:
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except ValueError:
            return {}
    return value if isinstance(value, dict) else {}


def _rows(value: Any) -> list[Row]:
    return [v for v in value if isinstance(v, dict)] if isinstance(value, list) else []


def _text(v: Any) -> str:
    if not isinstance(v, str):
        return ""
    return mask_url(v) if v.startswith(("https://", "http://")) else mask_text(v)


def _bool(v: Any) -> bool | None:
    return v if isinstance(v, bool) else None


def _number(v: Any) -> float | None:
    return v if isinstance(v, (int, float)) and math.isfinite(v) else None


def _safe(v: Any) -> Any:
    if isinstance(v, dict):
        return {k: _safe(x) for k, x in v.items() if not _PRIVATE.search(_norm(k)) and k not in ("env", "process")}
    if isinstance(v, list):
        return [_safe(x) for x in v]
    return _text(v) if isinstance(v, str) else _number(v) if isinstance(v, float) else v


def _display(v: Any, limit: int = 480) -> str:
    s = v if isinstance(v, str) else json.dumps(v, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return s if len(s) <= limit else s[:limit - 1] + "…"


def _bounded(v: Any) -> Any:
    v = _safe(v)
    if isinstance(v, (str, list, dict)) and len(_display(v, 1201)) > 1200:
        return _display(v, 1200)
    return v


def _path(v: str) -> str:
    p = project_key(v.replace("\\", "/"))
    return p.lower() if p.startswith("//") else p


def _below(p: str, root: str) -> bool:
    return bool(root) and (p == root or p.startswith(root.rstrip("/") + "/"))


def _directory(path: str) -> str:
    p = _path(path)
    return p.rpartition("/")[0] or ("/" if p.startswith("/") else "")


def _name(path: str) -> str:
    parts = path.replace("\\", "/").rstrip("/").rsplit("/", 2)
    return parts[-2] if len(parts) > 1 and parts[-1].lower() == "skill.md" else parts[-1]


def _open(node: str, path: str) -> str | None:
    if not node or not re.match(r"^(?:[/\\]|[a-zA-Z]:[/\\])", path):
        return None
    return "/api/board/file?" + urlencode({"scope": "node", "node_id": node, "path": path})


def _layer(scope: str) -> str:
    if scope in {"system", "managed", "policy", "global"}:
        return "managed/global"
    if scope in {"user", "profile"}:
        return "user"
    if scope in {"workspace", "workspace-file"}:
        return "project"
    if scope in {"project-local", "local"}:
        return "repo-local"
    if scope == "parent":
        return "parent-dir"
    return scope or UNKNOWN


def _sections(cfg: Row):
    for section in _rows(cfg.get("sections")):
        rows = [r for r in _rows(section.get("rows")) if r.get("key") and r.get("set") is not False
                and not _PRIVATE.search(_norm(str(r["key"])))]
        if rows:
            yield _text(section.get("id")), _text(section.get("title")), rows


def _setting(row: Row) -> Row:
    value = _bounded(row.get("value"))
    if isinstance(value, str) and "endpoint" in _text(row.get("key")).lower():
        value = mask_url(value)
    return {"key": _text(row.get("key")), "label": _text(row.get("label")), "value": value,
            "scope": _text(row.get("scope")), "source": _text(row.get("source")),
            "risky": row.get("danger") is True or row.get("risky") is True}


@cache
def _catalog() -> dict[str, list[Row]]:
    """Unexpanded documentation templates, never evidence that a remote file exists."""
    catalog: dict[str, list[Row]] = defaultdict(list)
    for filename in ("paths-windows.csv", "paths-unix.csv"):
        with files("aictl.data").joinpath(filename).open(encoding="utf-8-sig", newline="") as stream:
            for r in csv.DictReader(stream):
                if r["category"] in {"config", "hooks", "ignore"}:
                    catalog[r["ai_tool"]].append({"layer": r["scope"], "path": r["path"], "platform": r["platform"]})
    return catalog


def _format(path: str) -> str:
    return PurePosixPath(path.replace("\\", "/")).suffix.lower().lstrip(".") or UNKNOWN


def _scopes(cfg: Row, tool: str, project: str) -> list[Row]:
    out = [{"layer": _text(r.get("id") or r.get("layer")), "path": _text(r.get("path")),
            "present": _bool(r.get("exists", r.get("present"))), "format": _format(_text(r.get("path"))),
            "catalog": False, "platform": ""} for r in _rows(cfg.get("scopes"))]
    seen = {_path(r["path"]) for r in out}
    for path in cfg.get("config_files") or []:
        if isinstance(path, str) and _path(path) not in seen:
            out.append({"layer": UNKNOWN, "path": _text(path), "present": True, "format": _format(path),
                        "catalog": False, "platform": ""})
            seen.add(_path(path))
    # Do not expand templates against the dashboard host's OS or user.
    windows = bool(re.match(r"^(?:[a-z]:|[/\\]{2})", project, re.I))
    for r in _catalog().get(tool, []):
        if windows and r["platform"] not in ("all", "windows"):
            continue
        out.append({**r, "present": None, "format": _format(r["path"]), "catalog": True})
    return out


def _env(cfg: Row) -> list[Row]:
    out = []
    for r in _rows(cfg.get("env_vars")):
        name = _text(r.get("name"))
        if not name or not r.get("set"):
            continue
        value, masked = env_display(name, r.get("value") or "")
        masked = masked or r.get("masked") is True
        out.append({"name": name, "value": PLACEHOLDER if masked else _text(value), "masked": masked, "set": True,
                    "source": _text(r.get("source"))})
    return out


def _posture(cfg: Row, settings: list[tuple[str, Row]], env: list[Row]) -> Row:
    otel = _dict(cfg.get("otel"))
    values = {_norm(r["key"]): r["value"] for _, r in settings}
    variables = {r["name"]: r["value"] for r in env if not r["masked"]}
    pinned = _text(cfg.get("model")) or next((_text(values[k]) for k in _MAIN_MODEL if _text(values.get(k))), "")
    if not pinned:
        pinned = next((variables[k] for k in ("COPILOT_MODEL", "OPENAI_MODEL", "ANTHROPIC_MODEL",
                                               "GEMINI_MODEL", "CODEX_MODEL") if variables.get(k)), "")
    groups: dict[str, dict[str, str]] = {k: {} for k in ("thinking_mode", "subagents", "autonomy_permissions")}
    for sid, r in [*settings, *(("model", _setting(m)) for m in _rows(cfg.get("configurable_models"))
                               if m.get("source") != "default" and not _PRIVATE.search(_norm(_text(m.get("key")))))]:
        k, v = r["key"], r["value"]
        if v is None or v == "" or not k:
            continue
        key = _norm(k)
        if _SUB.search(key) or (sid == "agents" and k.startswith("agent/") and v not in ("inherits", "inherit")):
            group = "subagents"
        elif _THINK.search(key):
            group = "thinking_mode"
        elif sid in {"autonomy", "permissions", "sandbox", "approval"} or _PERM.search(key):
            group = "autonomy_permissions"
        else:
            continue
        groups[group][k] = _display(v, 110)
    exporter = _text(otel.get("exporter") or values.get("otelexporter"))
    protocol = _text(otel.get("protocol") or values.get("otelprotocol") or variables.get("OTEL_EXPORTER_OTLP_PROTOCOL"))
    return {**{k: _display("; ".join(f"{key}={v}" for key, v in sorted(pairs.items())), 1200) or UNKNOWN
               for k, pairs in groups.items()},
            "pinned_model": pinned or UNKNOWN, "otel_enabled": _bool(otel.get("enabled", values.get("otelenabled"))),
            "otel_endpoint": mask_url(_text(otel.get("endpoint") or values.get("otelendpoint"))) or UNKNOWN,
            "otel_protocol": protocol or (exporter if re.search("https?|grpc", exporter, re.I) else UNKNOWN),
            "auto_update": _bool(cfg.get("auto_update")), "launch_at_startup": _bool(cfg.get("launch_at_startup"))}


def _dossier(record: Row, cfg: Row) -> Row:
    sections, settings = [], []
    for sid, title, raw in _sections(cfg):
        rows = [_setting(r) for r in raw]
        settings.extend((sid, r) for r in rows)
        sections.append({"id": sid, "title": title, "rows": rows[:100], "total_rows": len(rows)})
    scopes, env = _scopes(cfg, record["tool"], record["project_path"]), _env(cfg)
    mcp = [{**{k: _text(r.get(k)) for k in ("name", "transport", "scope", "source")},
            "status": _text(r.get("state") or r.get("status")) or UNKNOWN} for r in _rows(cfg.get("mcp_inventory"))]
    hooks = [{"event": _text(r.get("event")), "matcher": _text(r.get("matcher")),
              "command": mask_command_line(_text(r.get("command"))) or mask_url(_text(r.get("url"))),
              "layer": _text(r.get("scope") or r.get("layer")), "source": _text(r.get("source")),
              "is_aictl": r.get("aictl", r.get("is_aictl")) is True} for r in _rows(cfg.get("hook_inventory"))]
    concrete = {_path(s["path"]): s["present"] for s in scopes if not s["catalog"] and s["path"]
                and s["layer"] not in ("env", "cli") and _open(record["node_id"], s["path"])}
    return {**{k: record[k] for k in ("tool", "node_id", "project_path")}, "ts": _number(record.get("ts")),
            "source": record.get("source") or "snapshot",
            "observed_in_window": record.get("observed_in_window"),
            "inventory_reported": {"mcp_count": isinstance(cfg.get("mcp_inventory"), list),
                                   "hooks_count": isinstance(cfg.get("hook_inventory"), list)},
            "posture": {**_posture(cfg, settings, env), "mcp_count": len(mcp), "hooks_count": len(hooks),
                        "configured_knobs": len(settings), "config_files_total": len(concrete),
                        "config_files_present": sum(p is True for p in concrete.values()), "env_vars_set": len(env)},
            "sections": sections, "scopes": scopes, "env_vars": env, "mcp_inventory": mcp, "hook_inventory": hooks,
            "hints": [_text(h) for h in cfg.get("hints") or [] if isinstance(h, str)]}


def _configs(rows: list[Row]) -> list[tuple[Row, Row]]:
    return [(r, cfg) for r in rows if (cfg := _dict(r.get("config_json", r.get("entries"))))]


def _drift(tools: list[Row]) -> list[Row]:
    cohorts: dict[str, list[Row]] = defaultdict(list)
    for t in tools:
        cohorts[t["tool"]].append(t)
    out = []
    for tool, reports in sorted(cohorts.items()):
        for field in _FIELDS:
            values = [{"node_id": r["node_id"], "project_path": r["project_path"], "value": r["posture"][field]}
                      for r in reports if r["posture"][field] not in (UNKNOWN, None)
                      and r["inventory_reported"].get(field, True)]
            if len({v["value"] for v in values}) > 1:
                out.append({"tool": tool, "field": field, "values": values,
                            "same_project": len({_path(v["project_path"]) for v in values}) == 1})
    return out


def _kind(raw: str) -> str:
    if raw.lower().startswith("hidden"):
        return "hidden"
    return {"agent": "agents", "custom_agent": "agents", "skill": "skills", "rule": "rules", "hook": "hooks",
            "prompt": "instructions", "prompts": "instructions", "instruction": "instructions", "command": "commands",
            "memories": "memory", "config_files": "config", "ignore": "config"}.get(raw.lower(), raw.lower())


def _file(r: Row) -> Row:
    path, node = _text(r.get("path")), _text(r.get("node_id"))
    meta = _safe(_dict(r.get("meta")))
    policy = _text(meta.get("load_policy") or meta.get("sent_to_llm")).lower()
    return {"node_id": node, "tool": _text(r.get("tool")), "category": _text(r.get("category")),
            "scope": _text(r.get("scope")), "project_path": _text(r.get("project_path")), "path": path,
            "name": _name(path), "meta": meta, "mtime": _number(r.get("mtime")),
            **{k: _number(r.get(k)) for k in ("tokens", "lines", "size_bytes")}, "open_url": _open(node, path),
            "load_policy": {"yes": "always", "no": "never"}.get(policy, policy or UNKNOWN)}


def _targets(params: Row) -> set[str]:
    encoded = params["project_filter"]
    values = json.loads(encoded) if encoded.startswith("[") else encoded.split(",")
    return {_path(p) for p in values if p}


def _owner(file: Row, roots: dict[str, str], git_roots: set[str]) -> str:
    if file["project_path"]:
        return file["project_path"]
    raw = file["path"].replace("\\", "/")
    match = re.search(r"/\.(?:github|claude|agents|codex|copilot|gemini|cursor|vscode|windsurf)/", raw, re.I)
    container = raw[:match.start()] if match else raw.rpartition("/")[0]
    here = _path(raw).rpartition("/")[0]
    while here:
        if here in roots and not re.fullmatch(r"[a-z]:", here):
            if here in git_roots or not match or here == _path(container) or file["scope"] != "project":
                return roots[here]
        here = here.rpartition("/")[0]
    if file["scope"] not in ("project", "repo-local", "project-local", "workspace"):
        return ""
    # Layout 16 inventories can have no project_path. A tool directory identifies its
    # containing workspace, not a similarly named repository on another reporting node.
    return container


def _inventory(rows: list[Row], configs: list[Row], params: Row) -> tuple[list[Row], list[Row], list[Row]]:
    roots: dict[str, dict[str, str]] = defaultdict(dict)
    git_roots: dict[str, set[str]] = defaultdict(set)
    projects: dict[str, Row] = {}
    repositories: dict[tuple[str, str], set[str]] = defaultdict(set)
    selected = _targets(params)
    since, until = params["since"].timestamp(), params["until"].timestamp()

    def project(p: str, n: str, t: str) -> Row:
        item = projects.setdefault(_path(p), {"project": p, "short_name": _name(p) or p, "nodes": set(), "tools": set(),
                                   "total_files": 0, "total_tokens": 0, "counts": dict.fromkeys(KINDS, 0),
                                   "recent_changes_7d": 0, "active_sessions_30d": 0, "sessions_in_window": 0, "files": []})
        item["nodes"].add(n)
        if t:
            item["tools"].add(t)
        return item

    for r in [*configs, *(r for r in rows if r.get("row_type") == "root")]:
        p, n, t = r.get("project_path") or "", r["node_id"], r["tool"]
        if not p:
            continue
        roots[n][_path(p)] = p
        if r.get("git"):
            git_roots[n].add(_path(p))
        repositories[n, _path(p)].update(_text(repo) for repo in r.get("repositories") or [])
        active = r.get("active_sessions") or 0
        window = r.get("window_sessions") or 0
        if (not selected or _path(p) in selected) and (window or active or r.get("row_type") != "root"):
            item = project(p, n, t)
            item["active_sessions_30d"] += active
            item["sessions_in_window"] += window

    globals_, owned = [], []
    for r in rows:
        if r.get("row_type") != "file" or _kind(r["category"]) not in KINDS:
            continue
        f = _file(r)
        f["modified_in_window"] = since <= f["mtime"] < until if f["mtime"] is not None else None
        if f["scope"] in GLOBAL:
            globals_.append(f)
            continue
        owner = _owner(f, roots[f["node_id"]], git_roots[f["node_id"]])
        f["project_path"] = owner
        owned.append(f)
        if not owner or (selected and _path(owner) not in selected):
            continue
        p = project(owner, f["node_id"], f["tool"])
        kind = _kind(f["category"])
        p["files"].append(f)
        p["total_files"] += 1
        p["total_tokens"] += f["tokens"] or 0
        p["counts"][kind] += 1
        if kind in {"instructions", "rules", "memory", "config"} and until - 7 * DAY <= (f["mtime"] or 0) < until:
            p["recent_changes_7d"] += 1
    for item in projects.values():
        item["nodes"], item["tools"] = sorted(item["nodes"]), sorted(item["tools"])
        item["repositories"] = sorted({repo for n in item["nodes"] for repo in repositories[n, _path(item["project"])]})
        item["files"].sort(key=lambda f: (-(f["mtime"] or 0), f["node_id"], f["path"]))
        item["files"] = item["files"][:min(12, params["limit_rows"])]
    return (sorted(globals_, key=lambda f: (f["node_id"], f["tool"], f["path"])), owned,
            sorted(projects.values(), key=lambda p: (-p["active_sessions_30d"], -p["total_files"], p["project"])))


def atlas(reader: KustoV2Reader, params: Row, live: bool) -> Row:
    # Reuse the authenticated SDK connection; concurrent first reads open a second TLS connection.
    configs = _configs(reader.query_view("governance.tools", params))
    rows = reader.query_view("governance.files", params)
    workspace_rows = [{**r, "project_path": p} for r, _ in configs for p in (r.get("workspace_paths") or [r["project_path"]])]
    globals_, _, projects = _inventory(rows, workspace_rows, params)
    if targets := _targets(params):
        project_nodes = {n for p in projects for n in p["nodes"]}
        project_nodes.update(r["node_id"] for r in rows if r.get("row_type") == "root" and _path(r["project_path"]) in targets)
        globals_ = [f for f in globals_ if f["node_id"] in project_nodes and
                    (_layer(f["scope"]) != "parent-dir" or any(_parent_file(f, p) for p in targets))]
    latest = {(r["node_id"], r["tool"]): (r, cfg) for r, cfg in sorted(configs, key=lambda x: (
        x[0].get("ts") or 0, x[0]["project_path"]))}
    if live and not params["project_filter"]:
        from ..monitoring.live_sources import _config_payload
        from ..orchestrator import full_tool_configs, tool_configs_at

        stamp = tool_configs_at()
        if params["since"].timestamp() <= stamp < params["until"].timestamp():
            for cfg in _config_payload(full_tool_configs())["tool_configs"]:
                tool, node = cfg["tool"], params["node_filter"]
                if params["tool_filter"] and tool not in params["tool_filter"].split(","):
                    continue
                old = latest.get((node, tool))
                if not old or stamp >= (old[0].get("ts") or 0):
                    # The local cache doesn't publish its collection root. Do not silently attach
                    # live settings to a potentially unrelated historical workspace.
                    latest[node, tool] = ({"tool": tool, "node_id": node, "ts": stamp, "project_path": "",
                                           "source": "local", "observed_in_window": True}, cfg)
    tools = [_dossier(*latest[k]) for k in sorted(latest)]
    drift = _drift(tools)
    nodes = sorted({t["node_id"] for t in tools + globals_} | {n for p in projects for n in p["nodes"]})
    limit = params["limit_rows"]
    return {"view": "governance.atlas", "nodes": nodes,
            "summary": {"node_count": len(nodes), "tool_count": len(tools), "global_item_count": len(globals_),
                        "project_count": len(projects), "drift_count": len(drift)},
            "tools": tools[:limit], "global_items": globals_[:limit], "projects": projects[:limit], "drift": drift[:limit]}


def _parent_file(f: Row, target: str) -> bool:
    directory = _directory(f["path"])
    if _layer(f["scope"]) == "parent-dir":
        return _below(target, _path(f["project_path"]) or directory)
    # Unlike Claude, some tools stop their search at the git root. An AGENTS.md in
    # a sibling checkout's parent directory alone is not proof it applied to them.
    if f["tool"] != "claude-code" or f["scope"] in GLOBAL:
        return False
    match = re.match(r"^(.+)/\.claude/(?:rules/|CLAUDE\.md$)", _path(f["path"]), re.I)
    if match:
        directory = match[1]
    elif _kind(f["category"]) != "instructions" or f["name"].lower() not in {"claude.md", "claude.local.md", "agents.md"}:
        return False
    return directory != target and _below(target, directory)


def _file_layer(f: Row, target: str) -> str:
    if _parent_file(f, target):
        return "parent-dir"
    if _layer(f["scope"]) in LAYERS[:3]:
        return _layer(f["scope"])
    return "repo-local" if (_layer(f["scope"]) == "repo-local"
                            or f["name"].lower().endswith((".local.json", ".local.toml", ".local.md"))) else "project"


def _stack_item(n: str, t: str, scope: str, path: str, key: str, value: Any, file: Row | None = None) -> Row:
    f = file or {}
    return {"node_id": n, "tool": t, "scope": scope, "path": path, "key": key, "name": key, "value": value,
            "tokens": f.get("tokens"), "lines": f.get("lines"), "mtime": f.get("mtime"), "overrides": [],
            "inherited": _layer(scope) in LAYERS[:3] or scope == "env", "open_url": _open(n, path)}


def _setting_group(sid: str, key: str) -> str:
    compact = _norm(key)
    if sid in {"autonomy", "permissions", "sandbox", "approval"} or _PERM.search(compact):
        return "restrictions"
    if key.startswith("agent/") or ("model" in compact and not _THINK.search(compact)):
        return "model_pins"
    return "settings"


def project_stack(rows: list[Row], params: Row, project: str) -> Row:
    target = _path(project)
    configs = _configs([r for r in rows if r.get("row_type") == "config"])
    globals_, owned, projects = _inventory(rows, [r for r, _ in configs if _path(r["project_path"]) == target], params)
    nodes = {n for p in projects for n in p["nodes"]}
    nodes.update(r["node_id"] for r in rows if r.get("row_type") == "root" and _path(r["project_path"]) == target)
    applicable = [f for f in globals_ if f["node_id"] in nodes and (_layer(f["scope"]) != "parent-dir" or _parent_file(f, target))]
    applicable += [f for f in owned if f["node_id"] in nodes and
                   (_path(f["project_path"]) == target or _parent_file(f, target))]
    index = {(f["node_id"], _path(f["path"])): f for f in applicable}
    shadowed: set[tuple[str, str]] = set()
    layers: dict[str, Row] = {layer: {"layer": layer, **{k: [] for k in GROUPS}} for layer in LAYERS}

    def add(layer: str, group: str, item: Row) -> None:
        if layer not in layers:
            layers[layer] = {"layer": layer, **{k: [] for k in GROUPS}}
        layers[layer][group].append(item)

    groups = {"instructions": "prompts", "agents": "custom_agents", "config": "config_files", "hidden": "config_files"}
    for f in applicable:
        layer = _file_layer(f, target)
        item = _stack_item(f["node_id"], f["tool"], f["scope"], f["path"], f["name"], None, f)
        item.update(inherited=layer in LAYERS[:3], load_policy=f["load_policy"], category=f["category"])
        if f["tool"] == "codex-cli" and f["name"].lower() == "agents.override.md":
            sibling = index.get((f["node_id"], _path(f["path"].replace("\\", "/").rsplit("/", 1)[0] + "/AGENTS.md")))
            if sibling and sibling["tool"] == f["tool"]:
                item["overrides"].append({"layer": _file_layer(sibling, target), "path": sibling["path"], "key": sibling["name"]})
                shadowed.add((sibling["node_id"], sibling["path"]))
        kind = _kind(f["category"])
        add(layer, groups.get(kind, kind), item)

    postures = []
    for report, cfg in sorted(configs, key=lambda x: (x[0]["node_id"], x[0]["tool"])):
        node, tool = report["node_id"], report["tool"]
        if node not in nodes:
            continue
        exact = _path(report["project_path"]) == target
        dossier = _dossier(report, cfg)
        inherited_settings = []

        def admitted(scope: str, path: str, exact: bool = exact) -> bool:
            # A global/user setting is portable between projects of this node, NOT between nodes.
            if _layer(scope) == "parent-dir":
                return _below(target, _directory(path))
            return exact or scope in GLOBAL | {"env"} or (bool(path) and _below(_path(path), target))

        def entry(scope: str, path: str, key: str, value: Any, node: str = node, tool: str = tool) -> Row:
            return _stack_item(node, tool, scope, path, key, value, index.get((node, _path(path))))

        for sid, _, raw in _sections(cfg):
            for setting in raw:
                chain = _rows(setting.get("chain")) or [setting]
                winner = setting.get("wins", len(chain) - 1)
                key = _text(setting["key"])
                offered = []
                group = _setting_group(sid, key)
                for i, c in enumerate(chain):
                    scope = _text(c.get("scope") or setting.get("scope")) or UNKNOWN
                    source = _text(c.get("source") or setting.get("source"))
                    if not admitted(scope, source):
                        continue
                    v = _bounded(c.get("value"))
                    item = entry(scope, source, key, v)
                    item.update(name=_text(setting.get("label")) or key, line=c.get("line"), effective=(i == winner) if exact else None,
                                risky=setting.get("danger") is True, locked=setting.get("locked") is True and i == winner)
                    offered.append((i, item))
                    add(_layer(scope), group, item)
                if offered:
                    winning = next((item for i, item in offered if i == winner), None)
                    if winning is not None and exact and setting.get("merge") != "union":
                        winning["overrides"] = [{"layer": _layer(it["scope"]), "path": it["path"], "key": key}
                                                for i, it in offered if i != winner]
                    inherited_settings.append((sid, winning if winning is not None else offered[-1][1]))
        for group, records in (("hooks", dossier["hook_inventory"]), ("mcp_servers", dossier["mcp_inventory"])):
            for inv in records:
                scope, source = inv.get("layer") or inv.get("scope") or UNKNOWN, inv["source"]
                if admitted(scope, source):
                    add(_layer(scope), group, entry(scope, source, inv.get("event") or inv.get("name") or "", inv))
        for s in dossier["scopes"]:
            scope, path = s["layer"], s["path"]
            if s["catalog"] or not path or s["present"] is not True or not admitted(scope, path):
                continue
            known = index.get((node, _path(path)))
            if known and known["tool"] == tool and _kind(known["category"]) in ("config", "hidden"):
                continue
            add(_layer(scope), "config_files", entry(scope, path, _name(path), None))

        posture = dossier["posture"] if exact else _posture({}, inherited_settings, dossier["env_vars"])
        postures.append({"node_id": node, "tool": tool, "project_path": report["project_path"],
                         "coverage": "project_snapshot" if exact else "inherited_only",
                         **{k: posture[k] for k in ("pinned_model", "otel_enabled", "otel_endpoint", "otel_protocol",
                                                     "thinking_mode", "subagents", "autonomy_permissions")}})
    until = params["until"].timestamp()
    changes = sorted((f for f in applicable if until - 7 * DAY <= (f["mtime"] or 0) < until),
                     key=lambda f: (-f["mtime"], f["node_id"], f["path"]))
    budgets = [{"node_id": n, **{k: sum(f["tokens"] or 0 for f in applicable if f["node_id"] == n and f["load_policy"] == policy
                                       and (n, f["path"]) not in shadowed)
                                for k, policy in (("always_loaded_tokens", "always"), ("on_demand_tokens", "on-demand"))}}
               for n in sorted(nodes)]
    for layer_data in layers.values():
        for item in layer_data["prompts"]:
            if (item["node_id"], item["path"]) in shadowed:
                item["effective"] = False
        for group in GROUPS:
            layer_data[group].sort(key=lambda it: (it["node_id"], it["tool"], it["path"], it["key"]))
    pins = [{k: item[k] for k in ("node_id", "tool", "key", "value", "scope", "path")}
            for layer in layers.values() for item in layer["model_pins"] if item.get("effective")
            and isinstance(item["value"], str) and item["value"] not in ("", "inherit", "inherits", UNKNOWN)]
    for posture in postures:
        if posture["coverage"] == "project_snapshot" and posture["pinned_model"] != UNKNOWN and not any(
            (p["node_id"], p["tool"], _norm(p["key"])) == (posture["node_id"], posture["tool"], "model") for p in pins
        ):
            pins.append({"node_id": posture["node_id"], "tool": posture["tool"], "key": "model",
                         "value": posture["pinned_model"], "scope": UNKNOWN, "path": ""})
    return {"view": "governance.project", "project": project, "nodes": sorted(nodes), "layers": [layers[k] for k in LAYERS],
            "other_layers": [layers[k] for k in sorted(layers.keys() - set(LAYERS))],
            "effective_summary": {"posture": postures, "model_pins": pins, "token_totals_by_node": budgets,
                                  "recently_modified": changes[:params["limit_rows"]],
                                  "recently_modified_count": len(changes),
                                  **{k: sum(b[k] for b in budgets) for k in ("always_loaded_tokens", "on_demand_tokens")}}}


def _session_loads(entries: list[Row], node: str) -> dict[str, list[Row]]:
    groups = {"skill": "loaded_skills", "custom_agent": "loaded_agents", "system_prompt": "loaded_prompts",
              "instructions": "loaded_prompts", "prompt_file": "loaded_prompts", "rule": "loaded_prompts"}
    by_group: dict[str, list[Row]] = defaultdict(list)
    for f in sorted(entries, key=lambda r: (r.get("ts") or 0, str(r.get("path")))):
        by_group[groups.get(_text(f.get("how")), "loaded_other")].append(f)

    # Prefer a specific skill/agent classification over a generic prompt or file read.
    loaded: dict[str, list[Row]] = {"loaded_skills": [], "loaded_agents": [], "loaded_prompts": [], "loaded_other": []}
    seen: set[str] = set()
    by_name: dict[str, list[Row]] = defaultdict(list)
    for group, items in loaded.items():
        for f in by_group[group]:
            path = _text(f.get("path"))
            key = _path(path)
            if key and key in seen:
                continue
            seen.add(key)
            name = _text(f.get("name"))
            if not name or name.lower() == "skill.md" or name.startswith("sha256:"):
                name = _name(path)
            item = {"path": path, "name": name, "how": _text(f.get("how")), "ts": _number(f.get("ts")),
                    "agent_id": _text(f.get("agent_id")), "open_url": _open(node, path)}
            items.append(item)
            if key:
                by_name[name].append(item)

    for matches in by_name.values():
        if len(matches) < 2:
            continue
        parts = [PurePosixPath(f["path"].replace("\\", "/")).parts for f in matches]
        suffixes = Counter(p[i:] for p in parts for i in range(len(p)))
        for f, p in zip(matches, parts, strict=True):
            f["name"] = next((str(PurePosixPath(*p[-n:])) for n in range(2, len(p) + 1)
                              if suffixes[p[-n:]] == 1), f["path"])
    return loaded


def _switch_value(kind: str, detail: Row) -> str:
    keys = ("newModel", "newEffort", "newMode", "value", "model", "effort", "mode", "reasoningEffort", "selectedModel", "chosenModel")
    value = next((detail[k] for k in keys if detail.get(k) is not None), detail)
    if isinstance(value, str):
        value = value.strip()
        if "model" in kind or "mode" in kind or "effort" in kind:
            value = value.lower()
    target = (detail.get("key") or detail.get("setting")) if "setting" in kind else None
    return json.dumps([target, value], sort_keys=True)


def agent_runtime(rows: list[Row]) -> Row:
    agents = []
    for row in rows:
        agent = {k: _text(row.get(k)) for k in ("node_id", "session_id", "title", "tool", "surface", "project_path",
                                                "repository", "model")}
        loaded = _session_loads(_rows(row.get("loaded")), agent["node_id"])
        events = []
        seen: set[tuple[int, str, str]] = set()
        for e in sorted(_rows(row.get("events")), key=lambda r: (r.get("ts") or 0, str(r.get("event_id")))):
            detail = _safe(_dict(e.get("detail")))
            if _PRIVATE.search(_norm(_text(detail.get("key") or detail.get("setting")))):
                for key in ("value", "previousValue"):
                    if key in detail:
                        detail[key] = PLACEHOLDER
            ts, kind = _number(e.get("ts")), _text(e.get("kind"))
            if ts is not None:
                event_key = (int(ts), kind, _switch_value(kind, detail))
                if event_key in seen:
                    continue
                seen.add(event_key)
            events.append({**{k: _text(e.get(k)) for k in ("event_id", "trigger", "agent_id", "interaction_id")},
                           "kind": kind, "ts": ts, "turn_index": _number(e.get("turn_index")), "detail": detail})
        agents.append({**agent, "is_live": row.get("is_live") is True, "started_at": _number(row.get("started_at")),
                       "last_activity_at": _number(row.get("last_activity_at")), **loaded,
                       "loaded_count": sum(map(len, loaded.values())), "config_events": events, "config_change_count": len(events),
                       "drawer": {"id": identity(agent["node_id"], agent["session_id"]),
                                  "tabs": {"flow": "flow", "thinking": "thinking", "loaded": "instructions"}}})
    return {"view": "governance.agent_runtime", "count": len(agents), "rows": agents}
