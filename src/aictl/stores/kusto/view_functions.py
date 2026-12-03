"""KQL functions shared by the Layout 15 views: each is defined once here and called by name.

The reader inserts the definitions a view's text calls (and transitive callees) after its
``declare query_parameters(...)`` statement. In Layout 15, fact tables (``requests``,
``tool_invocations``, ``session_messages``, ``skill_uses``, ``file_events``) are append-once
with ``UniformRange(ts, 1d)`` + ``Hash(session_id, 64)`` partitioning, and mutable tables
expose native ``*_current`` materialized views.
"""

from __future__ import annotations

import re

from ...tool_targets import _SERVER_TOOL, AGENT_TOOLS, SHELL_TOOLS, SKILL_TOOLS, SQL_TOOLS
from ...utils import BYTES_PER_TOKEN

_MCP_NAME = _SERVER_TOOL.pattern


def _names(names: frozenset[str]) -> str:
    return ", ".join(f"'{name}'" for name in sorted(names))


_SINCE = "unixtime_seconds_todatetime(min_of(max_of(since, 0.0), 32503680000.0))"
_UNTIL = "unixtime_seconds_todatetime(min_of(max_of(until, 0.0), 32503680000.0))"

FUNCTIONS: dict[str, str] = {
    "rows_around": (
        "// Filter append-once fact rows by epoch-second [since, until] bounds (null is open),\n"
        "// hitting UniformRange(ts, 1d) extent pruning directly.\n"
        "let rows_around = (rows:(ts:datetime), since:real, until:real) {\n"
        "    rows\n"
        f"    | where isnull(since) or ts >= {_SINCE}\n"
        f"    | where isnull(until) or ts <= {_UNTIL}\n"
        "};"
    ),
    "distinct_file_edits": (
        "// One logical edit per file and call time. Replays can include an older copy without line counts.\n"
        "let distinct_file_edits = (rows:(node_id:string, session_id:string, path:string, tool_call_id:string, ts:datetime,\n"
        "        lines_added:long, lines_removed:long, detail:dynamic, tool:string, tool_name:string, action:string,\n"
        "        agent_id:string, turn_index:long, file_event_key:string, after_bytes:long)) {\n"
        "    rows\n"
        "    | summarize lines_added=take_any(coalesce(lines_added,tolong(detail.lines_added))),\n"
        "                lines_removed=take_any(coalesce(lines_removed,tolong(detail.lines_removed))),\n"
        "                take_any(tool), take_any(tool_name), take_any(action), take_any(agent_id), take_any(turn_index),\n"
        "                take_any(file_event_key), take_any(after_bytes), take_any(detail)\n"
        "        by node_id, session_id, path, tool_call_id, ts\n"
        "};"
    ),
    "key_sessions": (
        "// Extract session IDs from '<len>:<node><session>' composite keys for indexed filtering.\n"
        "let key_sessions = (keys:dynamic) {\n"
        "    toscalar(print key=keys | mv-expand key to typeof(string)\n"
        "        | extend at=indexof(key, ':')\n"
        "        | summarize make_set(substring(key, at + 1 + toint(substring(key, 0, at)))))\n"
        "};"
    ),
    "session_hours": (
        "// Bound a single session's fact rows from 1 hour before its recorded started_at.\n"
        "let session_hours = (rows:(ts:datetime), all_nodes:bool, requested_node:string, requested_session:string) {\n"
        "    let lives = sessions_current\n"
        "        | where not(coalesce(_deleted, false))\n"
        "        | where isnotempty(requested_session) and session_id == requested_session"
        " and (all_nodes or node_id == requested_node);\n"
        "    let first_at = toscalar(lives | summarize iff(countif(isnull(started_at)) > 0, datetime(null), min(started_at)));\n"
        "    rows\n"
        "    | where isnull(first_at) or ts >= bin(first_at, 1h) - 1h\n"
        "};"
    ),
    "prompt_sizes": (
        f"// Prompt byte size and estimated tokens (UTF-8 bytes per {BYTES_PER_TOKEN}, rounded up).\n"
        "let prompt_sizes = (rows:(text:string)) {\n"
        "    rows\n"
        "    | extend whole = isnotnull(column_ifexists('text_bytes', long(null)))\n"
        "    | extend prompt_bytes = iff(whole, column_ifexists('text_bytes', long(null)), tolong(string_size(text)))\n"
        "    | extend prompt_tokens = iff(prompt_bytes > 0,"
        f" (prompt_bytes + {BYTES_PER_TOKEN - 1}) / {BYTES_PER_TOKEN}, long(0))\n"
        "};"
    ),
    "call_detail": (
        "// Detail one step below tool_name (matches tool_targets.call_detail).\n"
        "let call_detail = (rows:(tool_name:string, target_kind:string, target:string, command_name:string,"
        " url_host:string,\n"
        "        mcp_server:string, mcp_tool:string, command_sub:string)) {\n"
        "    rows\n"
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
        "// Category of each tool call: tests, edits, reads, searches, shell, spawns, web, skills, mcp, other.\n"
        "let call_category = (rows:(is_test_run:bool, is_edit:bool, target_kind:string, mcp_server:string)) {\n"
        "    rows\n"
        "    | extend category = case(coalesce(is_test_run, false), 'tests', coalesce(is_edit, false), 'edits',\n"
        "        target_kind == 'file', 'reads', target_kind == 'query', 'searches', target_kind == 'command', 'shell',\n"
        "        target_kind == 'agent', 'spawns', target_kind == 'url', 'web', target_kind == 'skill', 'skills',\n"
        "        isnotempty(mcp_server), 'mcp', 'other')\n"
        "};"
    ),
    "blob_texts": (
        "// Reassemble chunked content_blobs rows for a set of SHA-256 blob hashes.\n"
        "let blob_texts = (hashes:dynamic) {\n"
        "    content_blobs\n"
        "    | where blob_hash in (hashes)\n"
        "    | summarize content = take_any(content), size_bytes = max(size_bytes) by blob_hash, chunk_no\n"
        "    | order by blob_hash asc, chunk_no asc\n"
        "    | summarize content = strcat_array(make_list(content), ''), size_bytes = max(size_bytes) by blob_hash\n"
        "};"
    ),
}

_COMMENT_OR_STRING = re.compile(r"""//[^\n]*|@?"(?:\\.|[^"\\\n])*"|@?'(?:\\.|[^'\\\n])*'""")
_DECLARE = re.compile(r"declare\s+query_parameters\s*\(.*?\)\s*;", re.S)


def _calls(text: str) -> set[str]:
    code = _COMMENT_OR_STRING.sub(" ", text)
    return {name for name in FUNCTIONS if re.search(rf"(?<![\w.]){name}\s*\(", code)}


def used(text: str) -> list[str]:
    names, pending = set(), _calls(text)
    while pending:
        name = pending.pop()
        names.add(name)
        pending |= _calls(FUNCTIONS[name]) - names
    return [name for name in FUNCTIONS if name in names]


def definitions(text: str) -> str:
    return "\n".join(FUNCTIONS[name] for name in used(text))


def with_functions(text: str) -> str:
    shared = definitions(text)
    if not shared:
        return text
    match = _DECLARE.search(text)
    if match is None:
        return f"{shared}\n{text}"
    rest = text[match.end():]
    return text[: match.end()] + "\n" + shared + ("" if rest.startswith("\n") else "\n") + rest
