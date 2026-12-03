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
from .tables import TABLES

_MCP_NAME = _SERVER_TOOL.pattern


def _names(names: frozenset[str]) -> str:
    return ", ".join(f"'{name}'" for name in sorted(names))


_SINCE = "unixtime_seconds_todatetime(min_of(max_of(since, 0.0), 32503680000.0))"
_UNTIL = "unixtime_seconds_todatetime(min_of(max_of(until, 0.0), 32503680000.0))"

FACT_FUNCTIONS = {
    "requests": "dedup_requests", "tool_invocations": "dedup_tools", "hook_executions": "dedup_hooks",
    "permission_events": "dedup_permissions", "session_thinking": "dedup_thinking",
    "session_messages": "dedup_messages", "session_timeline": "dedup_timeline",
    "file_events": "dedup_file_events", "skill_uses": "dedup_skill_uses",
    "compactions_and_rollovers": "dedup_compactions", "cache_diagnostics": "dedup_cache_diagnostics",
    "fusion_runs": "dedup_fusion_runs", "fusion_phases": "dedup_fusion_phases",
    "session_commits": "dedup_commits", "session_loaded_files": "dedup_loaded_files",
    "session_config_events": "dedup_config_events", "workflow_credit_charges": "dedup_workflow_charges",
    "workspace_file_changes": "dedup_workspace_changes", "git_head_moves": "dedup_head_moves",
    "session_aliases": "dedup_aliases", "tool_io_text": "dedup_tool_io",
}


def _dedup(table: str, function: str) -> str:
    spec = TABLES[table]
    keys = ("node_id", "session_id", "ts", "thinking_key", "block_index") if table == "session_thinking" else spec.key
    columns = dict(spec.columns)
    signature = ", ".join(f"{key}:{columns[key]}" for key in keys)
    return (f"let {function} = (rows:({signature})) {{\n"
            f"    rows | summarize _ingested=arg_max(ingestion_time(), *) by {', '.join(keys)}\n"
            "    | project-away _ingested\n};")


FUNCTIONS: dict[str, str] = {
    **{function: _dedup(table, function) for table, function in FACT_FUNCTIONS.items()},
    "project_key": r"""let project_key = (p:string) {
    let path=coalesce(trim_end(@'[/\\]+',replace_string(p,'\\','/')),p);
    iff(path matches regex @'^[A-Za-z]:' or path startswith '//',tolower(path),path)
};""",
    "skill_names": r"""let skill_names = () {
    let skill_folder = (p:string) {extract(@'(?i)(?:^|[/\\])([^/\\]+)[/\\]SKILL\.md$',1,p)};
    let digest = (v:string) {iff(isempty(v),'',strcat('sha256:',replace_regex(tolower(v),@'^sha256:','')))};
    union
        (skill_uses | where isnotempty(name) and not(name startswith 'sha256:')
            | mv-expand hash=pack_array(content_id,content_blob_hash) to typeof(string)
            | project ref=digest(hash),resolved_name=name,priority=3),
        (session_artifacts_current | where not(coalesce(_deleted,false)) and rel_path endswith 'SKILL.md'
            | mv-expand hash=pack_array(sha256,blob_hash) to typeof(string)
            | project ref=digest(hash),resolved_name=skill_folder(rel_path),priority=1),
        (session_loaded_files | where path endswith 'SKILL.md'
            | mv-expand hash=pack_array(detail.content_id,detail.contentId,detail.content_blob_hash,detail.sha256,
                iff(tostring(detail.name) startswith 'sha256:',tostring(detail.name),'')) to typeof(string)
            | project ref=digest(hash),resolved_name=skill_folder(path),priority=2)
    | where ref matches regex @'^sha256:[0-9a-f]{64}$' and isnotempty(resolved_name) and not(resolved_name startswith 'sha256:')
    | summarize arg_max(priority,resolved_name) by ref | project ref,resolved_name
};""",
    "resolve_skill_names": """let resolve_skill_names = (rows:(name:string), names:(ref:string,resolved_name:string)) {
    rows | lookup kind=leftouter names on $left.name == $right.ref
    | extend name=iff(name startswith 'sha256:' and tostring(column_ifexists('kind','skills'))=='skills',
        coalesce(resolved_name,'(unresolved skill)'),name)
    | project-away resolved_name
};""",
    "rows_around": (
        "// Filter fact rows by epoch-second [since, until) bounds (null is open),\n"
        "// hitting UniformRange(ts, 1d) extent pruning directly.\n"
        "let rows_around = (rows:(ts:datetime), since:real, until:real) {\n"
        "    rows\n"
        f"    | where isnull(since) or ts >= {_SINCE}\n"
        f"    | where isnull(until) or ts < {_UNTIL}\n"
        "};"
    ),
    "distinct_file_edits": (
        "// One logical edit per file and call time. Replays can include an older copy without line counts.\n"
        "let distinct_file_edits = (rows:(node_id:string, session_id:string, path:string, tool_call_id:string, ts:datetime,\n"
        "        lines_added:long, lines_removed:long, detail:dynamic, tool:string, tool_name:string, action:string,\n"
        "        agent_id:string, turn_index:long, file_event_key:string, after_bytes:long)) {\n"
        "    rows | extend _edit_ingested=ingestion_time() | invoke dedup_file_events()\n"
        "    | summarize arg_max(_edit_ingested, *) by node_id, session_id, path, tool_call_id, ts\n"
        "    | extend lines_added=coalesce(lines_added,tolong(detail.lines_added)),\n"
        "        lines_removed=coalesce(lines_removed,tolong(detail.lines_removed)) | project-away _edit_ingested\n"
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
