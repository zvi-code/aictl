"""Shadow a view's inputs with the rows of the selected projects, tools, models or sessions.

Sessions match a selected project path or Git root. Session facts without a project column
match through the current session's (node_id, session_id), never the bare session ID. Tables
with their own path or repository compare that field; host-wide tables are unaffected.
"""

from __future__ import annotations

import re

from .session_scope import (
    MODELS_PARAMETER,
    SESSION_SCOPED,
    SESSIONS_PARAMETER,
    TOOLS_PARAMETER,
    chosen_sessions,
    filter_of,
)

PARAMETER = "restrict_projects"

# Layout 15 tables/MVs that carry project_path directly.
DIRECT_PROJECT_TABLES = (
    "sessions", "sessions_current",
    "workspace_files", "workspace_files_current", "workspace_file_versions",
    "runtime_events", "runtime_metrics", "tool_config_snapshots",
    "investigations", "investigations_current",
)
# Layout 15 tables that carry repo (repository root) directly.
REPO_PROJECT_TABLES = ("memory_snapshots", "workspace_file_changes", "git_head_moves")
# All other session-scoped tables/MVs are narrowed by session_id in aictl_project_session_ids.
SESSION_PROJECT_TABLES = tuple(
    sorted(name for name in SESSION_SCOPED if name not in DIRECT_PROJECT_TABLES)
)

_DECLARE = re.compile(r"(?P<head>(?:\s*//[^\n]*\n)*)\s*declare\s+query_parameters\s*\((?P<names>.*?)\)\s*;", re.S)
_TEXT = re.compile(r"""@?"(?:\\.|[^"\\])*"|@?'(?:\\.|[^'\\])*'|//[^\n]*""")
_PROJECT_IDS = "aictl_project_session_ids"


def restricted_query(
    text: str,
    *,
    projects: bool = True,
    tools: bool = False,
    models: bool = False,
    sessions: bool = False,
) -> str:
    """Run *text* restricted to chosen projects, tools, models, or session IDs in Layout 15."""
    match = _DECLARE.match(text)
    if match is None:
        raise ValueError("A view restricted to projects must start with its parameter declaration")
    names = match["names"].strip()
    if models and not all(re.search(rf"\b{name}\s*:\s*real\b", names) for name in ("since", "until")):
        raise ValueError("A view restricted to the sessions of a model must declare its period (since, until)")
    if sessions and (tools or models):
        raise ValueError("A view takes the chosen sessions by their ids or computes them, not both")
    scoped = ((PARAMETER, projects), (TOOLS_PARAMETER, tools), (MODELS_PARAMETER, models), (SESSIONS_PARAMETER, sessions))
    added = [name for name, on in scoped if on]
    declaration = (
        f"declare query_parameters({names}{', ' if names and added else ''}"
        f"{', '.join(f'{name}:dynamic' for name in added)});{match['head'].rstrip()}"
    )
    body = text[match.end():].strip().rstrip(";")
    code = _TEXT.sub(" ", body)
    by_session = tools or models or sessions
    named = (
        *DIRECT_PROJECT_TABLES,
        *REPO_PROJECT_TABLES,
        *SESSION_PROJECT_TABLES,
        *(sorted(SESSION_SCOPED) if by_session else ()),
    )
    used = {table for table in named if re.search(rf"\b{table}\b", code)}
    in_projects = " | where _aictl_project_key(project_path) in (aictl_paths)" if projects else ""
    session_projects = in_projects + " or _aictl_project_key(git_root) in (aictl_paths)" if projects else ""
    nodes = " | where all_nodes or node_id==requested_node" if "all_nodes:" in names and "requested_node:" in names else ""
    lets = []
    if projects:
        lets.append(
            r"let _aictl_project_key = (p:string) {"
            r" let path=coalesce(trim_end(@'[/\\]+',replace_string(p,'\\','/')),p);"
            r" iff(path matches regex @'^[A-Za-z]:' or path startswith '//',tolower(path),path) };"
        )
        lets.append(f"let aictl_paths = print p={PARAMETER} | mv-expand p to typeof(string) | project _aictl_project_key(p);")
    if projects and used & set(SESSION_PROJECT_TABLES):
        lets.append(
            f"let {_PROJECT_IDS} = sessions_current{nodes} | where not(coalesce(_deleted, false))"
            f"{session_projects} | project node_id, session_id;"
        )
    if tools or models:
        lets += chosen_sessions(tools=tools, models=models, projects=session_projects, nodes=nodes)
    for table in dict.fromkeys(named):
        if table not in used:
            continue
        steps = ""
        if projects and table in DIRECT_PROJECT_TABLES:
            steps += session_projects if table in ("sessions", "sessions_current") else in_projects
        elif projects and table in REPO_PROJECT_TABLES:
            steps += " | where _aictl_project_key(repo) in (aictl_paths)"
        elif projects and table in SESSION_PROJECT_TABLES:
            steps += filter_of(table, _PROJECT_IDS)
        if by_session and table in SESSION_SCOPED:
            steps += filter_of(table, SESSIONS_PARAMETER) if sessions else filter_of(table)
        if steps:
            lets.append(f"let {table} = {table}{steps};")
    inner = "\n".join(lets)
    return f"{declaration}\nlet aictl_project_view = () {{\n{inner}\n{body}\n}};\naictl_project_view()"
