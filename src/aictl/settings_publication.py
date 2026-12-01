"""Each node's tool settings in the store, and every node's settings read back from it.

A node publishes what the Settings screen of This node shows from the topic ``configuration.file``:
the configured rows of each tool and the environment variables the tools' profiles set, as
``monitoring.live_sources._config_payload`` gives them (set rows only, credential-named keys
removed, every text masked by ``mask_secrets``). No secret value is stored.

It writes when the settings change. The snapshot reads them again when a file they came from
changes (``orchestrator._tool_configs``); a publication is written when that payload differs from
the last one this process wrote, and once after each start. Every row of one publication has the
publication's ``ts``: a node's newest ``ts`` in ``tool_config`` is its current settings, so a
setting removed from a file is gone from the next publication without a tombstone.

``tool_config`` holds one row per tool (no section, no key: the tool's own record, with its
sections' titles and without their rows) and one row per setting (its section, key and place in
the section; ``detail`` is the whole row the Settings screen reads). ``environment_vars`` holds one
row per variable, ``detail`` the whole variable row.
"""

from __future__ import annotations

import json
import logging
from typing import Any

log = logging.getLogger(__name__)

# A row the writer would refuse as larger than one batch keeps its key and source, not its value.
MAX_DETAIL_BYTES = 256_000
# The value column is for KQL filters and a glance; the whole value is in detail.
MAX_VALUE_CHARS = 2_000


def _text(value: Any) -> str:
    text = value if isinstance(value, str) else "" if value is None else json.dumps(value, sort_keys=True, default=str)
    return text[:MAX_VALUE_CHARS]


def _bounded(row: dict) -> dict:
    size = len(json.dumps(row, default=str))
    if size <= MAX_DETAIL_BYTES:
        return row
    return {**row, "value": None, "note": f"The value ({size:,} bytes) is larger than a stored row holds; "
                                          "it shows in This node scope on the node itself."}


def publication_rows(payload: dict, project_path: str, ts: float) -> tuple[list[dict], list[dict]]:
    """The ``tool_config`` and ``environment_vars`` rows of one publication of *payload*."""
    settings: list[dict] = []
    variables: list[dict] = []
    for config in payload.get("tool_configs") or []:
        tool = str(config.get("tool") or "")
        if not tool:
            continue
        sections = config.get("sections") or []
        record = {key: value for key, value in config.items() if key not in ("sections", "env_vars")}
        record["sections"] = [{key: value for key, value in section.items() if key != "rows"} for section in sections]
        settings.append(dict(ts=ts, tool=tool, project_path=project_path, section="", key="", seq=0,
                             value=_text(config.get("model")), scope="", source="", detail=record, project=""))
        for section in sections:
            section_id = str(section.get("id") or "other")
            for seq, row in enumerate(section.get("rows") or []):
                key = str(row.get("key") or "")
                if not key:
                    continue
                settings.append(dict(ts=ts, tool=tool, project_path=project_path, section=section_id, key=key, seq=seq,
                                     value=_text(row.get("value")), scope=str(row.get("scope") or ""),
                                     source=str(row.get("source") or ""), detail=_bounded(row), project=""))
        for seq, variable in enumerate(config.get("env_vars") or []):
            name = str(variable.get("name") or variable.get("key") or "")
            if not name:
                continue
            variables.append(dict(ts=ts, project_path=project_path, tool=tool, key=name, seq=seq,
                                  value=_text(variable.get("value")), is_secret=bool(variable.get("masked")),
                                  source=str(variable.get("source") or ""), detail=_bounded(variable), project=""))
    return settings, variables


class SettingsPublisher:
    """Writes this node's settings to the store when they differ from the last publication."""

    def __init__(self, writer) -> None:
        self._writer = writer
        self._last: tuple[str, dict] | None = None

    def publish(self, tool_configs: list[dict], project_path: str, ts: float) -> bool:
        """Write a publication if the settings changed. True when one was written."""
        from .monitoring.live_sources import _config_payload

        payload = _config_payload(tool_configs)
        if self._last == (project_path, payload):
            return False
        settings, variables = publication_rows(payload, project_path, ts)
        if not settings:
            return False
        self._writer.append("tool_config", settings)
        if variables:
            self._writer.append("environment_vars", variables)
        self._last = (project_path, payload)
        return True


def node_settings(rows: list[dict], label=lambda node: node) -> list[dict]:
    """Each node's newest publication, from the rows of the view ``settings.published``.

    The records have the shape of the topic ``configuration.file``'s ``tool_configs``."""
    nodes: dict[str, dict] = {}
    for row in rows:
        node = nodes.setdefault(row["node_id"], {"node_id": label(row["node_id"]), "published_at": row["ts"],
                                                 "project_path": row["project_path"], "tools": {}})
        tool = node["tools"].setdefault(row["tool"], {"record": None, "rows": {}, "env": []})
        detail = row.get("detail")
        if isinstance(detail, str):
            detail = json.loads(detail) if detail else None
        if not isinstance(detail, dict):
            continue
        if row["row_type"] == "env":
            tool["env"].append((row["seq"], detail))
        elif not row["section"] and not row["key"]:
            tool["record"] = detail
        else:
            tool["rows"].setdefault(row["section"], []).append((row["seq"], row["key"], detail))
    out = []
    for node in nodes.values():
        configs = []
        for name, tool in sorted(node.pop("tools").items()):
            record = dict(tool["record"] or {"tool": name})
            titles = [s for s in record.get("sections") or [] if isinstance(s, dict)]
            order = [str(s.get("id") or "other") for s in titles] + sorted(set(tool["rows"]) - {str(s.get("id") or "other") for s in titles})
            by_id = {str(s.get("id") or "other"): s for s in titles}
            record["sections"] = [
                {**by_id.get(section, {"id": section}), "rows": [d for _s, _k, d in sorted(tool["rows"][section], key=lambda r: (r[0], r[1]))]}
                for section in order if tool["rows"].get(section)
            ]
            record["env_vars"] = [d for _s, d in sorted(tool["env"], key=lambda r: r[0])]
            record["tool"] = name
            configs.append(record)
        out.append({**node, "tool_configs": configs})
    return sorted(out, key=lambda n: (n["node_id"] == "legacy", n["node_id"]))
