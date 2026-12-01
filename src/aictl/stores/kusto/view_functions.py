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

``prompt_sizes``: on session_prompts rows, each prompt's ``prompt_bytes``, ``prompt_tokens`` (the estimate of
utils.estimate_tokens_from_size) and ``whole`` (false where only the stored, cut text gave the size)::

    session_prompts_current | invoke current_rows_around(since, until) | invoke prompt_sizes()

``call_detail``: on tool_invocations rows, ``detail_kind`` and ``detail``, the step below the tool name that a view
groups by beside ``tool_name`` (tool_targets.call_detail is the same rule; test/tool_detail_cases.json the cases)::

    tool_calls | invoke call_detail() | summarize calls=count() by tool_name, detail_kind, detail

``call_category``: on tool_invocations rows, ``category``, the kind of step a call is in a session investigation
(investigations/): the first that holds of tests, edits, reads, searches, shell, spawns, web, skills, mcp, other::

    tool_calls | invoke call_category() | summarize calls=count() by category
"""

from __future__ import annotations

import re

from ...tool_targets import _SERVER_TOOL, AGENT_TOOLS, SHELL_TOOLS, SKILL_TOOLS, SQL_TOOLS
from ...utils import BYTES_PER_TOKEN
from .current import CURRENT_READ_MARGIN, HOUR

_MCP_NAME = _SERVER_TOOL.pattern


def _names(names: frozenset[str]) -> str:
    return ", ".join(f"'{name}'" for name in sorted(names))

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

    "key_sessions": (
        "// The session ids of session keys ('<length of node>:<node><session>'), for a where on session_id that the"
        " string index\n"
        "// answers: a test of the whole key (strcat(...) in (keys)) reads every extent.\n"
        "let key_sessions = (keys:dynamic) {\n"
        "    toscalar(print key=keys | mv-expand key to typeof(string)\n"
        "        | extend at=indexof(key, ':')\n"
        "        | summarize make_set(substring(key, at + 1 + toint(substring(key, 0, at)))))\n"
        "};"
    ),
    "session_hours": (
        "// The rows of the hours of one session's life, from its sessions row: from the hour it started, and up to the"
        " time it ended\n"
        f"// when it has ended, with {CURRENT_READ_MARGIN} either side. Open where the row does not say (no row, no start,"
        " not ended).\n"
        f"let session_hours = (rows:({HOUR}:datetime), all_nodes:bool, requested_node:string, requested_session:string) {{\n"
        "    let lives = sessions\n"
        "        | where isnotempty(requested_session) and session_id == requested_session and (all_nodes or node_id == requested_node)\n"
        "        | summarize arg_max(_v, started_at, ended_at, last_activity_at) by ['project'], node_id;\n"
        "    let first_at = toscalar(lives | summarize iff(countif(isnull(started_at)) > 0, datetime(null), min(started_at)));\n"
        "    let last_at = toscalar(lives | summarize iff(countif(isnull(ended_at)) > 0, datetime(null),\n"
        "        max(max_of(ended_at, coalesce(last_activity_at, ended_at)))));\n"
        "    rows\n"
        f"    | where isnull(first_at) or {HOUR} >= bin(first_at, 1h) - {CURRENT_READ_MARGIN}\n"
        f"    | where isnull(last_at) or {HOUR} <= last_at + {CURRENT_READ_MARGIN}\n"
        "};"
    ),

    "prompt_sizes": (
        "// The size of each prompt row and its estimated tokens (utils.estimate_tokens_from_size: UTF-8 bytes per"
        f" {BYTES_PER_TOKEN},\n"
        "// rounded up). prompt_bytes is text_bytes, the whole prompt, set at ingest from layout 10; a row written before"
        " has only its\n"
        "// stored text, cut at 8,000 characters and empty while text is not kept: whole is false for it.\n"
        "let prompt_sizes = (rows:(text:string)) {\n"
        "    rows\n"
        "    | extend whole = isnotnull(column_ifexists('text_bytes', long(null)))\n"
        "    | extend prompt_bytes = iff(whole, column_ifexists('text_bytes', long(null)), tolong(string_size(text)))\n"
        "    | extend prompt_tokens = iff(prompt_bytes > 0,"
        f" (prompt_bytes + {BYTES_PER_TOKEN - 1}) / {BYTES_PER_TOKEN}, long(0))\n"
        "};"
    ),

    "call_detail": (
        "// The detail of each tool call, one step below its tool name (tool_targets.call_detail): detail_kind 'program'"
        " (the program a\n"
        "// shell command ran), 'agent' (the subagent type), 'skill', 'host' (the host fetched), 'mcp' (the program,"
        " host, repository\n"
        "// or action of an MCP call) or 'statement' (the kind and tables of a statement on a tool's own database);"
        " '' for a tool\n"
        "// with none. A kind with an empty detail was not recorded.\n"
        "let call_detail = (rows:(tool_name:string, target_kind:string, target:string, command_name:string,"
        " url_host:string,\n"
        "        mcp_server:string, mcp_tool:string, command_sub:string)) {\n"
        "    rows\n"
        "    // One step further where the program has a subcommand: \"git › commit\".\n"
        "    | extend program=iff(isnotempty(command_name) and isnotempty(command_sub),"
        " strcat(command_name, ' › ', command_sub), command_name)\n"
        f"    | extend detail_kind = case(isnotempty(mcp_server) or tool_name matches regex @'{_MCP_NAME}', 'mcp',\n"
        f"        target_kind == 'agent' or tool_name in~ ({_names(AGENT_TOOLS)}), 'agent',\n"
        f"        target_kind == 'skill' or tool_name in~ ({_names(SKILL_TOOLS)}), 'skill',\n"
        f"        target_kind == 'sql' or tool_name in~ ({_names(SQL_TOOLS)}), 'statement',\n"
        f"        target_kind == 'command' or tool_name in~ ({_names(SHELL_TOOLS)}), 'program',\n"
        "        target_kind == 'url' or isnotempty(url_host), 'host', '')\n"
        "    | extend detail = case(\n"
        "        detail_kind == 'mcp', iff(isnotempty(program), program, iff(isnotempty(url_host), url_host,\n"
        "            iff(isempty(target) or target == mcp_tool or tool_name endswith_cs strcat('__', target)\n"
        "                or tool_name endswith_cs strcat('/', target), '', target))),\n"
        "        detail_kind in ('agent', 'skill'), target,\n"
        "        detail_kind in ('program', 'statement'), program,\n"
        "        detail_kind == 'host', url_host, '')\n"
        "    | project-away program\n"
        "};"
    ),

    "call_category": (
        "// The kind of step each tool call is, the first that holds: a test run, an edit, a read of a file, a search,"
        " another shell\n"
        "// command, the start of a subagent, a fetch, a skill, an MCP call, or other.\n"
        "let call_category = (rows:(is_test_run:bool, is_edit:bool, target_kind:string, mcp_server:string)) {\n"
        "    rows\n"
        "    | extend category = case(coalesce(is_test_run, false), 'tests', coalesce(is_edit, false), 'edits',\n"
        "        target_kind == 'file', 'reads', target_kind == 'query', 'searches', target_kind == 'command', 'shell',\n"
        "        target_kind == 'agent', 'spawns', target_kind == 'url', 'web', target_kind == 'skill', 'skills',\n"
        "        isnotempty(mcp_server), 'mcp', 'other')\n"
        "};"
    ),

    "session_totals_of": (
        "// The totals of the given session hours (session_totals.py): per agent, model and fact the current rows'"
        " count, errors, tokens,\n"
        "// stored cost and first and last time, and an `hour` row for each hour. A key is read in the hour either side.\n"
        "let session_totals_of = (hours:(node_id:string, session_id:string, event_hour:datetime)) {\n"
        "    let nodes = toscalar(hours | summarize make_set(node_id));\n"
        "    let sessions = toscalar(hours | summarize make_set(session_id));\n"
        "    let first_hour = toscalar(hours | summarize min(event_hour));\n"
        "    let last_hour = toscalar(hours | summarize max(event_hour));\n"
        "    let requests_rows = requests_current\n"
        "        | where node_id in (nodes) and session_id in (sessions)\n"
        f"            and {HOUR} >= first_hour - {CURRENT_READ_MARGIN} and {HOUR} <= last_hour + {CURRENT_READ_MARGIN}\n"
        "        | invoke current_rows();\n"
        "    let tool_invocations_rows = tool_invocations_current\n"
        "        | where node_id in (nodes) and session_id in (sessions)\n"
        f"            and {HOUR} >= first_hour - {CURRENT_READ_MARGIN} and {HOUR} <= last_hour + {CURRENT_READ_MARGIN}\n"
        "        | invoke current_rows();\n"
        "    let session_prompts_rows = session_prompts_current\n"
        "        | where node_id in (nodes) and session_id in (sessions)\n"
        f"            and {HOUR} >= first_hour - {CURRENT_READ_MARGIN} and {HOUR} <= last_hour + {CURRENT_READ_MARGIN}\n"
        "        | invoke current_rows();\n"
        "    union\n"
        "        (requests_rows\n"
        "            | summarize calls=count(), errors=countif(is_error), input_tokens=sum(coalesce(input_tokens, long(0))),\n"
        "                output_tokens=sum(coalesce(output_tokens, long(0))), cache_read_tokens=sum(coalesce(cache_read_tokens, long(0))),\n"
        "                cache_creation_tokens=sum(coalesce(cache_creation_tokens, long(0))), cost_usd=sum(cost_usd),\n"
        "                first_ts=min(ts), last_ts=max(ts)\n"
        "                by node_id, session_id, agent_id, model, cost_known=isnotnull(cost_usd), event_hour=bin(ts, 1h)\n"
        "            // A sum of no stored cost is 0 in Kusto: the calls without one have none.\n"
        "            | extend fact='requests', cost_usd=iff(cost_known, cost_usd, real(null))),\n"
        "        (tool_invocations_rows\n"
        "            | summarize calls=count(), errors=countif(is_error), first_ts=min(ts), last_ts=max(ts)\n"
        "                by node_id, session_id, agent_id, event_hour=bin(ts, 1h)\n"
        "            | extend fact='tools', model='', cost_known=false),\n"
        "        (session_prompts_rows\n"
        "            | summarize calls=count(), first_ts=min(ts), last_ts=max(ts) by node_id, session_id, agent_id, event_hour=bin(ts, 1h)\n"
        "            | extend fact='prompts', model='', cost_known=false, errors=long(0))\n"
        "    | join kind=leftsemi hours on node_id, session_id, event_hour\n"
        "    // An hour whose rows were all deleted is still recomputed: to nothing but its `hour` row.\n"
        "    | union (hours | extend fact='hour', agent_id='', model='', cost_known=false, calls=long(0), errors=long(0))\n"
        "};"
    ),
}


# A ``read_many`` bundle reduces each current view of its sessions once, with ``REDUCE_ONCE`` (reader.py): its views
# then read rows that are current already, and these stand for the shared reads. Reduced in each view, the same rows
# were reduced once per view that reads them: a fifth of the cluster time of a long session's detail.
REDUCE_ONCE = "aictl_current_rows"
REDUCED: dict[str, str] = {
    "current_rows": (
        "// The rows are current already: the bundle reduced its sessions' current views once (read_many).\n"
        f"let current_rows = (rows:({_KEY})) {{\n"
        "    rows\n"
        "};"
    ),
    "current_rows_around": (
        f"// The hours from {CURRENT_READ_MARGIN} before since to {CURRENT_READ_MARGIN} after until of rows that are"
        " current already (read_many).\n"
        f"let current_rows_around = (rows:({HOUR}:datetime, {_KEY}), since:real, until:real) {{\n"
        "    rows\n"
        f"    | where isnull(since) or {HOUR} >= bin({_SINCE}, 1h) - {CURRENT_READ_MARGIN}\n"
        f"    | where isnull(until) or {HOUR} <= {_UNTIL} + {CURRENT_READ_MARGIN}\n"
        "};"
    ),
}


def reduce_once() -> str:
    """The definition of ``REDUCE_ONCE``: ``current_rows`` under the name a bundle's shared reads call."""
    return FUNCTIONS["current_rows"].replace("let current_rows = ", f"let {REDUCE_ONCE} = ", 1)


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


def definitions(text: str, *, reduced: bool = False) -> str:
    """The definitions of the functions *text* calls, one after the other; "" when it calls none.

    *reduced*: the current views *text* reads hold current rows only (``REDUCED``)."""
    return "\n".join((REDUCED if reduced else FUNCTIONS).get(name, FUNCTIONS[name]) for name in used(text))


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
