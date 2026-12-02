# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""Phase 6 selective cross-database KQL migration from Layout 14 into Layout 15 (``aictl_v2``).

Only reads from the source database (e.g. ``aictl_current``); never modifies or drops
anything in the source database. Migrates non-reconstructible live/runtime/OTel/
investigation/historical-only records using idempotent left-anti joins so re-running
any migration step is safe and introduces zero duplicates.
"""

from __future__ import annotations

import re
from collections.abc import Iterable
from dataclasses import dataclass
from typing import Any

from ..client import Result, kql_literal

_SAFE_DB_RE = re.compile(r"^[A-Za-z0-9_.-]{1,128}$")


@dataclass(frozen=True, slots=True)
class MigrationStep:
    """One named cross-database ``.set-or-append`` migration step."""

    name: str
    target_table: str
    description: str
    kql: str


def _validate_db(name: str) -> str:
    if not _SAFE_DB_RE.match(name):
        raise ValueError(f"Invalid Kusto database name: {name!r}")
    return name


def _source_table_exists(client: Any, source_db: str, table: str) -> bool:
    resp = client.execute_mgmt(
        source_db,
        f".show tables | where TableName == {kql_literal(table, 'string')} | count",
    )
    rows = Result.from_response(resp).dicts()
    return bool(rows and int(rows[0].get("Count", 0)) > 0)


def _source_function_exists(client: Any, source_db: str, fn_name: str) -> bool:
    resp = client.execute_mgmt(
        source_db,
        f".show functions | where Name == {kql_literal(fn_name, 'string')} | count",
    )
    rows = Result.from_response(resp).dicts()
    return bool(rows and int(rows[0].get("Count", 0)) > 0)


def build_migration_steps(
    source_db: str,
    *,
    since_days: int | None = None,
    async_mode: bool = False,
) -> list[MigrationStep]:
    """Build deterministic, idempotent cross-database migration KQL statements.

    *source_db* is read-only via ``database('<source_db>')`` references; every step
    uses ``leftanti`` against existing keys in the destination v2 database so repeated
    runs never double-insert rows.
    """
    src = _validate_db(source_db)
    db_ref = f"database({kql_literal(src, 'string')})"
    cmd_prefix = ".set-or-append async" if async_mode else ".set-or-append"
    time_clause = f"| where {{col}} >= ago({int(since_days)}d)" if since_days else ""

    def _tc(col: str) -> str:
        return time_clause.format(col=col) if since_days else ""

    return [
        MigrationStep(
            name="otel_traces",
            target_table="OTELTraces",
            description="Migrate historical OTel trace spans (DurationMs->real, dynamic arrays, null http_status==0)",
            kql=f"""
{cmd_prefix} OTELTraces <|
{db_ref}.OTELTraces
{_tc("StartTime")}
| where isnotnull(StartTime) and StartTime > datetime(1970-01-02) and isnotempty(RowKey)
| join kind=leftanti (OTELTraces | project node_id, RowKey) on node_id, RowKey
| project
    TraceID, SpanID, ParentID, SpanName, SpanStatus, SpanKind, StartTime, EndTime,
    ResourceAttributes, TraceAttributes, Events, Links, SpanStatusMessage,
    DurationMs = todouble(DurationMs),
    SessionId = coalesce(SessionId, ""), Tool, Model, MachineId, RowKey,
    TurnId, OperationName, AgentName, ToolName, ToolCallId,
    InputTokens, OutputTokens, CacheReadInputTokens, CacheWriteInputTokens, ReasoningOutputTokens,
    ReportedSkillNames = iff(isnull(ReportedSkillNames) or isempty(tostring(ReportedSkillNames)), dynamic(null), parse_json(tostring(ReportedSkillNames))),
    ReportedMcpServers = iff(isnull(ReportedMcpServers) or isempty(tostring(ReportedMcpServers)), dynamic(null), parse_json(tostring(ReportedMcpServers))),
    ReportedContext, node_id, ResponseId, RequestId, PreviousResponseId, ConversationId,
    InteractionId, Initiator, ProviderName, ResponseModel,
    FinishReasons = iff(isnull(FinishReasons) or isempty(tostring(FinishReasons)), dynamic(null), parse_json(tostring(FinishReasons))),
    ErrorType,
    HttpStatusCode = iff(HttpStatusCode >= 100 and HttpStatusCode <= 599, tolong(HttpStatusCode), long(null)),
    ToolType, ToolInputChars, ToolResultChars, McpServer, McpToolName, SkillName,
    AgentId, ParentAgentId, AgentType, CopilotCost, CopilotNanoAiu,
    ServerDurationMs = todouble(ServerDurationMs),
    TimeToFirstChunkMs = todouble(TimeToFirstChunkMs),
    TurnCount, ProcessExitCode, AppVersion,
    ReportedCustomAgentNames = iff(isnull(ReportedCustomAgentNames) or isempty(tostring(ReportedCustomAgentNames)), dynamic(null), parse_json(tostring(ReportedCustomAgentNames)))
""".strip(),
        ),
        MigrationStep(
            name="otel_payloads",
            target_table="OTELPayloads",
            description="Migrate historical OTel payload chunks",
            kql=f"""
{cmd_prefix} OTELPayloads <|
{db_ref}.OTELPayloads
{_tc("Timestamp")}
| where isnotnull(Timestamp) and Timestamp > datetime(1970-01-02) and isnotempty(PayloadId)
| join kind=leftanti (OTELPayloads | project node_id, PayloadId, ChunkNo) on node_id, PayloadId, ChunkNo
| project
    Timestamp, PayloadId, ChunkNo, ChunkCount, TotalBytes, PayloadKind,
    SourceTable, SourceRowKey, SourceField,
    SessionId = coalesce(SessionId, ""), Tool, MachineId, Text, node_id
""".strip(),
        ),
        MigrationStep(
            name="otel_logs",
            target_table="OTELLogs",
            description="Migrate historical OTel logs (DurationMs->real, SeverityNumber->long, null StatusCode==0)",
            kql=f"""
{cmd_prefix} OTELLogs <|
{db_ref}.OTELLogs
{_tc("Timestamp")}
| where isnotnull(Timestamp) and Timestamp > datetime(1970-01-02) and isnotempty(RowKey)
| join kind=leftanti (OTELLogs | project node_id, RowKey) on node_id, RowKey
| project
    Timestamp, ObservedTimestamp, TraceID, SpanID, SeverityText,
    SeverityNumber = tolong(SeverityNumber),
    Body, ResourceAttributes, LogsAttributes, EventName,
    SessionId = coalesce(SessionId, ""), Tool, Model, MachineId, RowKey, node_id,
    EventSequence, PromptId, ConversationId,
    InputTokens, OutputTokens, CacheReadInputTokens, CacheWriteInputTokens, ReasoningOutputTokens,
    CostUsd = todouble(CostUsd),
    DurationMs = todouble(DurationMs),
    TimeToFirstTokenMs = todouble(TimeToFirstTokenMs),
    ToolName, ToolCallId, McpServer, McpToolName, SkillName,
    Success, Error, ErrorType,
    StatusCode = iff(StatusCode >= 100 and StatusCode <= 599, tolong(StatusCode), long(null)),
    Attempt, Decision, DecisionSource, AgentId, AgentName, AgentType, ParentAgentId,
    RequestId, ResponseId, FinishReason, PromptLength, ToolInputChars, ToolResultBytes,
    Speed, AppVersion, TerminalType, OrganizationId, UserAccountUuid
""".strip(),
        ),
        MigrationStep(
            name="system_snapshots",
            target_table="system_snapshots",
            description="Migrate host system snapshots (cpu_per_core string->dynamic, drop legacy project/rowid)",
            kql=f"""
{cmd_prefix} system_snapshots <|
{db_ref}.system_snapshots
{_tc("ts")}
| where isnotnull(ts) and ts > datetime(1970-01-02) and not(coalesce(_deleted, false))
| summarize arg_max(_v, *) by node_id, ts
| join kind=leftanti (system_snapshots | project node_id, ts) on node_id, ts
| project
    node_id, ts,
    cpu_percent = todouble(cpu_percent),
    cpu_per_core = iff(isnull(cpu_per_core) or isempty(tostring(cpu_per_core)), dynamic(null), parse_json(tostring(cpu_per_core))),
    memory_used_mb = todouble(memory_used_mb),
    memory_total_mb = todouble(memory_total_mb),
    host_cpu_percent = todouble(host_cpu_percent),
    host_memory_used_mb = todouble(host_memory_used_mb),
    host_memory_total_mb = todouble(host_memory_total_mb),
    active_sessions = tolong(active_sessions),
    active_processes = tolong(active_processes),
    ai_token_rate = todouble(ai_token_rate),
    files = tolong(files),
    tokens = tolong(tokens),
    mcp = tolong(mcp),
    mem_tokens = tolong(mem_tokens),
    memory_entries = tolong(memory_entries),
    live_sessions = tolong(live_sessions),
    live_tokens = tolong(live_tokens),
    live_in_rate = todouble(live_in_rate),
    live_out_rate = todouble(live_out_rate),
    daemon_pid = tolong(daemon_pid),
    node_source = tostring(node_source),
    capture_mode = tostring(capture_mode),
    ingestion_mode = tostring(ingestion_mode),
    retention_days = tolong(retention_days),
    content_retention_days = tolong(content_retention_days),
    settings_captured_at = todatetime(settings_captured_at),
    node_health_counters = iff(isnull(node_health_counters) or isempty(tostring(node_health_counters)), dynamic(null), parse_json(tostring(node_health_counters)))
""".strip(),
        ),
        MigrationStep(
            name="process_snapshots",
            target_table="process_snapshots",
            description="Migrate historical process resource snapshots",
            kql=f"""
{cmd_prefix} process_snapshots <|
{db_ref}.process_snapshots
{_tc("ts")}
| where isnotnull(ts) and ts > datetime(1970-01-02) and isnotnull(pid) and not(coalesce(_deleted, false))
| summarize arg_max(_v, *) by node_id, ts, pid
| join kind=leftanti (process_snapshots | project node_id, ts, pid) on node_id, ts, pid
| project
    node_id, ts, pid = tolong(pid), tool = tostring(tool),
    cpu_percent = todouble(cpu_percent),
    memory_rss_mb = todouble(memory_rss_mb),
    memory_vms_mb = todouble(memory_vms_mb),
    open_files = tolong(open_files),
    threads = tolong(threads)
""".strip(),
        ),
        MigrationStep(
            name="session_processes",
            target_table="session_processes",
            description="Migrate historical session-to-PID associations",
            kql=f"""
{cmd_prefix} session_processes <|
{db_ref}.session_processes
{_tc("joined_at")}
| where isnotnull(joined_at) and joined_at > datetime(1970-01-02) and isnotempty(session_id) and isnotnull(pid)
| summarize arg_max(_v, *) by node_id, session_id, pid, joined_at
| join kind=leftanti (session_processes | project node_id, session_id, pid, joined_at) on node_id, session_id, pid, joined_at
| project node_id, session_id, pid = tolong(pid), joined_at, tool = tostring(tool), role = tostring(role)
""".strip(),
        ),
        MigrationStep(
            name="investigations",
            target_table="investigations",
            description="Migrate saved session investigation headers",
            kql=f"""
{cmd_prefix} investigations <|
{db_ref}.investigations
| where isnotempty(investigation_id)
| summarize arg_max(_v, *) by node_id, investigation_id
| join kind=leftanti (investigations_current | project node_id, investigation_id) on node_id, investigation_id
| project
    node_id, investigation_id, session_id, tool, project_path, mode, model, status,
    run = tolong(run), started_at, updated_at, finished_at, covered_through,
    covered_requests = tolong(covered_requests),
    covered_tool_calls = tolong(covered_tool_calls),
    covered_turns = tolong(covered_turns),
    session_ended = tobool(session_ended),
    sections_total = tolong(sections_total),
    sections_computed = tolong(sections_computed),
    sections_extended = tolong(sections_extended),
    sections_reused = tolong(sections_reused),
    sections_failed = tolong(sections_failed),
    text_kept = tobool(text_kept),
    aictl_version, error, agent_session_id, agent_cwd,
    detail = iff(isnull(detail) or isempty(tostring(detail)), dynamic(null), parse_json(tostring(detail))),
    _v = now()
""".strip(),
        ),
        MigrationStep(
            name="investigation_sections",
            target_table="investigation_sections",
            description="Migrate saved session investigation section states",
            kql=f"""
{cmd_prefix} investigation_sections <|
{db_ref}.investigation_sections
| where isnotempty(investigation_id) and isnotempty(section)
| summarize arg_max(_v, *) by node_id, investigation_id, section
| join kind=leftanti (investigation_sections_current | project node_id, investigation_id, section) on node_id, investigation_id, section
| project
    node_id, investigation_id, section, session_id, ['kind'],
    analyzer_version = tolong(analyzer_version), aictl_version, status, outcome,
    run = tolong(run), computed_at, duration_ms = todouble(duration_ms), covered_through,
    watermark, items = tolong(items), data, error, _v = now()
""".strip(),
        ),
        MigrationStep(
            name="investigation_items",
            target_table="investigation_items",
            description="Migrate saved session investigation items",
            kql=f"""
{cmd_prefix} investigation_items <|
{db_ref}.investigation_items
| where isnotempty(investigation_id) and isnotempty(section) and isnotnull(ordinal)
| summarize arg_max(_v, *) by node_id, investigation_id, section, ordinal
| join kind=leftanti (investigation_items_current | project node_id, investigation_id, section, ordinal) on node_id, investigation_id, section, ordinal
| project
    node_id, investigation_id, section, ordinal = tolong(ordinal), session_id, ['kind'],
    ts, name, agent_id, run = tolong(run), detail, _v = now()
""".strip(),
        ),
        MigrationStep(
            name="historical_sessions",
            target_table="sessions",
            description="Migrate historical-only sessions absent from aictl_v2 (other nodes or deleted local folders)",
            kql=f"""
{cmd_prefix} sessions <|
{db_ref}.sessions
| where isnotempty(session_id) and not(coalesce(_deleted, false))
| summarize arg_max(_v, *) by node_id, session_id
| join kind=leftanti (sessions_current | where not(coalesce(_deleted, false)) | project node_id, session_id) on node_id, session_id
| project
    node_id, session_id, tool,
    producer = "", cli_version = "", client_name = "", last_client_name = "",
    source = "migrated_v1",
    data_quality = "migrated_v1",
    quality_reason = strcat("migrated from ", {kql_literal(src, "string")}),
    parent_session_id = "", parent_agent_task_id = "",
    resumed_from = coalesce(resumed_from, ""),
    merged_into = coalesce(merged_into, ""),
    fork_count = long(null),
    mc_session_id = "", mc_task_id = "", mc_last_event_id = "",
    remote_steerable = bool(null),
    cwd = project_path, project_path, git_root = "", repository = "",
    host_type = "", repository_host = "",
    git_branch, head_commit = git_commit, base_commit = "",
    ['title'] = coalesce(['title'], ""),
    title_source = coalesce(title_source, ""),
    user_named = bool(null),
    summary = "", summary_count = long(null),
    started_at = iff(started_at > datetime(1970-01-02), started_at, datetime(null)),
    ended_at = iff(ended_at > datetime(1970-01-02), ended_at, datetime(null)),
    last_activity_at = iff(coalesce(last_activity_at, ended_at, started_at) > datetime(1970-01-02), coalesce(last_activity_at, ended_at, started_at), datetime(null)),
    end_reason = coalesce(end_reason, ""),
    resume_count = long(null),
    pid = tolong(pid),
    initial_model = iff(model == "unknown" or isempty(model), "", iff(model startswith "claude-", replace_string(tolower(model), ".", "-"), model)),
    initial_model_raw = iff(model == "unknown" or isempty(model), "", model),
    final_model = iff(model == "unknown" or isempty(model), "", iff(model startswith "claude-", replace_string(tolower(model), ".", "-"), model)),
    final_model_raw = iff(model == "unknown" or isempty(model), "", model),
    initial_effort = "", initial_context_tier = "", auto_tier = "",
    last_mode = "", modes = dynamic(null), permission_modes = dynamic(null),
    sandbox_policy_hash = "", events_file_bytes = long(null), task_complete = bool(null),
    request_count = tolong(request_count), turn_count = long(null),
    tool_call_count = tolong(tool_call_count), subagent_count = long(null),
    workflow_run_count = long(null), workflow_failed_count = long(null),
    compaction_count = long(null), error_count = long(null), abort_count = long(null),
    hook_runs = long(null), hook_failures = long(null),
    input_tokens = tolong(input_tokens), output_tokens = tolong(output_tokens),
    cache_read_tokens = tolong(cache_read_tokens), cache_creation_tokens = tolong(cache_creation_tokens),
    thinking_tokens = long(null), nano_aiu = long(null), premium_requests = real(null),
    billed_cost_usd = real(null),
    estimated_list_usd = iff(cost_usd > 0.0, todouble(cost_usd), real(null)),
    cost_quality = iff(cost_usd > 0.0, "list_estimate", "unpriced"),
    unpriced_models = dynamic(null), reported_api_ms = real(null), reported_tool_ms = real(null),
    lines_added = long(null), lines_removed = long(null), files_changed = tolong(files_modified),
    todos_total = long(null), todos_completed = long(null),
    pr_refs = dynamic(null), commit_refs = dynamic(null), issue_refs = dynamic(null),
    models_summary = dynamic(null),
    ext = pack("migrated_from_db", {kql_literal(src, "string")}),
    _v = now(),
    _deleted = false,
    surface = "",
    observed_sources = pack_array("migrated_v1"),
    capabilities = pack("token_accounting", "migrated_v1"),
    rate_limits = dynamic(null)
""".strip(),
        ),
    ]


def run_migration(
    client: Any,
    target_db: str,
    source_db: str,
    *,
    steps: Iterable[str] | None = None,
    since_days: int | None = None,
    dry_run: bool = False,
    async_mode: bool = False,
) -> list[dict[str, Any]]:
    """Execute (or dry-run) selective Phase 6 cross-DB migration steps from *source_db* into *target_db*."""
    _validate_db(target_db)
    _validate_db(source_db)
    selected = set(steps) if steps is not None else None
    plan = build_migration_steps(source_db, since_days=since_days, async_mode=async_mode)
    results: list[dict[str, Any]] = []
    for step in plan:
        if selected is not None and step.name not in selected:
            continue
        if dry_run:
            results.append({
                "step": step.name,
                "target_table": step.target_table,
                "status": "dry_run",
                "kql": step.kql,
            })
            continue
        # Verify the logical source entity exists in source_db (either table or union function).
        src_entity = "sessions" if step.name == "historical_sessions" else step.target_table
        if not (_source_table_exists(client, source_db, src_entity) or _source_function_exists(client, source_db, src_entity)):
            results.append({"step": step.name, "target_table": step.target_table, "status": "skipped_missing_source"})
            continue
        try:
            resp = client.execute_mgmt(target_db, step.kql)
            rows = Result.from_response(resp).dicts()
            results.append({
                "step": step.name,
                "target_table": step.target_table,
                "status": "ok",
                "result": rows[:5],
            })
        except Exception as exc:  # noqa: BLE001
            results.append({
                "step": step.name,
                "target_table": step.target_table,
                "status": "error",
                "error": str(exc),
            })
    return results
