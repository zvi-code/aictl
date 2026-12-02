"""Restrict any view to the rows of chosen projects, without changing the view's own text.

Every table of a session's activity files its rows under the session's working folder: the key
column ``project`` holds the row's ``project_path``. A view read for a set of projects runs inside
a function whose first statements shadow each table it reads with only the rows of those projects.
A filter on a key column may come before the reduction of versions (docs/storage-schema.md): a
tombstone carries its key, so it stays with its row.

Three tables file rows under another value, and are restricted by the session instead:
``session_commits`` (the root of the session's repository), ``session_processes`` (the folder
the source reported, or "") and ``session_sources`` (always ""; a session file the import has not
read yet belongs to no known project). Their rows count when their session's row in ``sessions`` is
filed under a chosen project and is not deleted.

Tables with no project (OTel, registry, configuration files, host samples, context lists) are
not restricted: their rows belong to no project. ``memory_snapshots`` is filed under a repository
root; a chosen project that is a repository root keeps its memory rows.

The same function also restricts a view to the sessions of chosen coding tools and models
(session_scope.py): one statement per table holds its project filter, then its session filter.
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
_MAX_SESSIONS = 1_000_000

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
    in_projects = f" | where project_path in ({PARAMETER})" if projects else ""
    lets = []
    if projects and used & set(SESSION_PROJECT_TABLES):
        lets.append(
            f"let {_PROJECT_IDS} = toscalar(sessions_current"
            f" | where not(coalesce(_deleted, false)) and project_path in ({PARAMETER})"
            f" | summarize make_set(session_id, {_MAX_SESSIONS}));"
        )
    if tools or models:
        lets += chosen_sessions(tools=tools, models=models, projects=in_projects)
    for table in dict.fromkeys(named):
        if table not in used:
            continue
        steps = ""
        if projects and table in DIRECT_PROJECT_TABLES:
            steps += in_projects
        elif projects and table in REPO_PROJECT_TABLES:
            steps += f" | where repo in ({PARAMETER})"
        elif projects and table in SESSION_PROJECT_TABLES:
            steps += f" | where session_id in ({_PROJECT_IDS})"
        if by_session and table in SESSION_SCOPED:
            steps += filter_of(table, SESSIONS_PARAMETER) if sessions else filter_of(table)
        if steps:
            lets.append(f"let {table} = {table}{steps};")
    inner = "\n".join(lets)
    return f"{declaration}\nlet aictl_project_view = () {{\n{inner}\n{body}\n}};\naictl_project_view()"
