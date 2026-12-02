"""Restrict any view to the sessions of chosen coding tools and models, without changing the view's own text.

The page's coding tool and model filters choose sessions: the sessions of the chosen tools, and the sessions
that made a request with a chosen model in the view's period. A view read for them runs inside the same
function as the project restriction (project_scope.py), whose first statements shadow each table that has a
``session_id`` with only the rows of the chosen sessions.

The chosen sessions reach the view in one of two ways:

- ``scope_sessions``: their ids, read first by a query of their own (the views ``insights.tool_sessions`` and
  ``insights.model_sessions``) and passed in. This is how the dashboard reads a narrowed card.
- ``scope_tools`` and ``scope_models``: the view computes the ids itself. One query, the same rows; it is the
  text shown under "Show KQL" and the fallback when the ids are too many to pass. Measured on 30 days of a fleet
  it costs up to twice the cluster CPU of the first way on the larger views, so it is not the usual way.

Tombstones: a filter before the reduction of versions must keep a tombstone with its row
(docs/storage-schema.md). Where a table's tombstone carries ``session_id`` (it is in the key or in the
tombstone scope) the filter keeps it. Where it does not, every tombstone is kept beside the chosen rows: one
of another session finds no row to delete and is dropped where the view drops deleted rows.

Sessions are matched by ``session_id`` alone, so the filter reaches the stored rows through the column's
index. Two nodes that hold a session under the same id hold the same session (a copied tool folder).

Tables with no ``session_id`` (tool and file registries, context lists, node state) are not restricted: a
view reaches them through its session rows.
"""

from __future__ import annotations

from .tables import TABLES
from .views import VIEWS

TOOLS_PARAMETER = "scope_tools"
MODELS_PARAMETER = "scope_models"
SESSIONS_PARAMETER = "scope_sessions"
PARAMETERS = (TOOLS_PARAMETER, MODELS_PARAMETER, SESSIONS_PARAMETER)

_IDS = "aictl_scope_ids"
_MAX_SESSIONS = 1_000_000


def _columns(table: str) -> set[str]:
    return {name for name, _kind in TABLES[table].columns}


def _marker(table: str) -> str | None:
    spec = TABLES[table]
    carried = "session_id" in spec.key
    return None if carried or spec.tombstone is None else spec.tombstone


# Every Layout 15 table and materialized view whose rows belong to a session.
SESSION_SCOPED: dict[str, str | None] = {table: _marker(table) for table in TABLES if "session_id" in _columns(table)}
SESSION_SCOPED |= {
    view_name: SESSION_SCOPED[view.source_table]
    for view_name, view in VIEWS.items()
    if view.source_table in SESSION_SCOPED and view_name not in ("daily_skill_usage_mv", "daily_fusion_mv", "daily_hook_health_mv")
}


def chosen_sessions(*, tools: bool, models: bool, projects: str = "") -> list[str]:
    """Compute the chosen session_ids from Layout 15 native MVs and append-once requests."""
    lets = []
    if tools:
        lets.append(
            "let aictl_scope_tool_sessions = sessions_current"
            " | where not(coalesce(_deleted, false))"
            f"{projects} | where tool in ({TOOLS_PARAMETER})"
            " | distinct node_id, session_id;"
        )
    if models:
        lets.append(
            "let aictl_scope_model_sessions = session_hourly_rollup_mv"
            " | where isnull(since) or event_hour >= bin(unixtime_seconds_todatetime(min_of(max_of(since, 0.0), 32503680000.0)), 1h) - 1h"
            " | where isnull(until) or event_hour <= unixtime_seconds_todatetime(min_of(max_of(until, 0.0), 32503680000.0)) + 1h"
            f" | where model in ({MODELS_PARAMETER})"
            " | distinct node_id, session_id;"
        )
    if tools and models:
        chosen = "aictl_scope_tool_sessions | join kind=inner aictl_scope_model_sessions on node_id, session_id"
    else:
        chosen = "aictl_scope_tool_sessions" if tools else "aictl_scope_model_sessions"
    lets.append(f"let {_IDS} = toscalar({chosen} | summarize make_set(session_id, {_MAX_SESSIONS}));")
    return lets


def filter_of(table: str, ids: str = _IDS) -> str:
    marker = SESSION_SCOPED[table]
    keep = f"session_id in ({ids})"
    return f" | where {keep} or coalesce({marker}, false)" if marker else f" | where {keep}"
