"""KQL functions shared by the views: each is defined once here, and a view calls it by name.

The reader puts the definitions a view's text calls (and the ones they call) after the view's parameter
declaration, in the order of ``FUNCTIONS``, so every view, its restricted variants and a ``read_many`` bundle
send the same text for them. A view never defines one of these names itself.

``current_rows``: the current row of each key of a table read through its current view (current.py). The
current view holds a row per key and hour of the key's time; a key whose time crossed an hour has a row in each
hour, the older one stale. Only the keys with two rows are reduced again to their newest version, then
tombstones are dropped. Called on the current view after only ``where`` on key columns, ``event_hour`` (with the
margin) and the columns a tombstone carries (docs/storage-schema.md, "Current views")::

    requests_current | where session_id == requested_session | invoke current_rows()

The parameter's schema names the columns the reduction reads; every other column passes through. A table without
a tombstone column (session_prompts, skill_uses) has nothing to drop: ``column_ifexists`` reads a missing
``_deleted`` as false.

``current_rows_around``: ``current_rows`` of the hours around a period given as epoch seconds (the views'
``since`` and ``until``): ``CURRENT_READ_MARGIN`` either side, a null end open. The caller applies the exact
range to the rows' times::

    requests_current | invoke current_rows_around(since, until) | where ts between (...)
"""

from __future__ import annotations

import re

from .current import CURRENT_READ_MARGIN, HOUR

# Epoch seconds clamped to the datetime range before they convert: unixtime_seconds_todatetime(1e20) is not null.
_SINCE = "unixtime_seconds_todatetime(min_of(max_of(since, 0.0), 32503680000.0))"
_UNTIL = "unixtime_seconds_todatetime(min_of(until, 32503680000.0))"
# The columns the reduction reads. A tabular parameter's schema is what its body may name; every other column of
# the argument passes through. A function that hands its rows on to current_rows declares them too.
_KEY = "['project']:string, node_id:string, dedup_key:string, _v:datetime"

FUNCTIONS: dict[str, str] = {
    "current_rows": (
        "// The current row of each key of a current view: a key with a row in two hours reduced to the newest;"
        " no tombstones.\n"
        f"let current_rows = (rows:({_KEY})) {{\n"
        "    let crossed = rows | summarize copies=count() by dedup_key | where copies > 1 | project dedup_key;\n"
        "    union (rows | where dedup_key !in (crossed)),\n"
        "        (rows | where dedup_key in (crossed) | summarize arg_max(_v, *) by ['project'], node_id, dedup_key)\n"
        "    | where not(coalesce(column_ifexists('_deleted', false), false))\n"
        "};"
    ),
    "current_rows_around": (
        f"// current_rows of the hours from {CURRENT_READ_MARGIN} before since to {CURRENT_READ_MARGIN} after"
        " until (epoch seconds; null is open).\n"
        f"let current_rows_around = (rows:({HOUR}:datetime, {_KEY}), since:real, until:real) {{\n"
        "    rows\n"
        f"    | where isnull(since) or {HOUR} >= bin({_SINCE}, 1h) - {CURRENT_READ_MARGIN}\n"
        f"    | where isnull(until) or {HOUR} <= {_UNTIL} + {CURRENT_READ_MARGIN}\n"
        "    | invoke current_rows()\n"
        "};"
    ),
}

_COMMENT_OR_STRING = re.compile(r"""//[^\n]*|@?"(?:\\.|[^"\\\n])*"|@?'(?:\\.|[^'\\\n])*'""")
_DECLARE = re.compile(r"declare\s+query_parameters\s*\(.*?\)\s*;", re.S)


def _calls(text: str) -> set[str]:
    code = _COMMENT_OR_STRING.sub(" ", text)
    return {name for name in FUNCTIONS if re.search(rf"(?<![\w.]){name}\s*\(", code)}


def used(text: str) -> list[str]:
    """The functions *text* calls, with the ones they call, in the order of ``FUNCTIONS``."""
    names, pending = set(), _calls(text)
    while pending:
        name = pending.pop()
        names.add(name)
        pending |= _calls(FUNCTIONS[name]) - names
    return [name for name in FUNCTIONS if name in names]


def definitions(text: str) -> str:
    """The definitions of the functions *text* calls, one after the other; "" when it calls none."""
    return "\n".join(FUNCTIONS[name] for name in used(text))


def with_functions(text: str) -> str:
    """*text*, a view, with the definitions of the functions it calls after its parameter declaration."""
    shared = definitions(text)
    if not shared:
        return text
    match = _DECLARE.search(text)
    if match is None:
        return f"{shared}\n{text}"
    rest = text[match.end():]
    return text[: match.end()] + "\n" + shared + ("" if rest.startswith("\n") else "\n") + rest
