# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""Parameterized KQL query library for Kusto v2 (Layout 15+).

All queries target the unified shared physical tables and native materialized views
(``sessions_current``, ``session_hourly_rollup_mv``, ``session_tools_hourly_mv``,
``daily_skill_usage_mv``, ``daily_fusion_mv``, ``daily_hook_health_mv``, etc.) with:
- Zero mutable ``project`` columns in join or summarize keys
- Automatic extent pruning via ``UniformRange(ts, 1d)`` and ``Hash(session_id, 64)``
- Strict typed parameters declared via ``declare query_parameters(...)``.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from types import MappingProxyType


@dataclass(frozen=True, slots=True)
class QuerySpecV2:
    """Named parameterized KQL view against Kusto v2."""

    name: str
    description: str
    params: tuple[tuple[str, str], ...]  # (param_name, kql_type)
    kql: str
    is_mgmt: bool = False


_SPECS: tuple[QuerySpecV2, ...] = (
    # ── Cross-session fleet analytics (native MVs, zero raw-table full scans) ──
    QuerySpecV2(
        name="overview.kpis",
        description="Fleet-wide KPIs from native hourly rollup MVs and sessions_current",
        params=(("since", "datetime"), ("until", "datetime"), ("node_filter", "string"), ("tool_filter", "string")),
        kql="""
declare query_parameters(since:datetime, until:datetime, node_filter:string = "", tool_filter:string = "");
let req_stats =
    session_hourly_rollup_mv
    | where event_hour >= bin(since, 1h) and event_hour <= bin(until, 1h)
    | where isempty(node_filter) or node_id == node_filter
    | where isempty(tool_filter) or tool == tool_filter
    | summarize
        active_sessions = dcount(session_id),
        nodes = dcount(node_id),
        requests = sum(calls),
        request_errors = sum(errors),
        input_tokens = sum(input_tokens),
        output_tokens = sum(output_tokens),
        cache_read_tokens = sum(cache_read_tokens),
        cache_creation_tokens = sum(cache_creation_tokens),
        thinking_tokens = sum(thinking_tokens),
        nano_aiu = sum(nano_aiu),
        estimated_list_usd = round(sum(estimated_list_usd), 4),
        billed_cost_usd = round(sum(billed_cost_usd), 4),
        duration_ms_sum = round(sum(duration_ms_sum), 2);
let tool_stats =
    session_tools_hourly_mv
    | where event_hour >= bin(since, 1h) and event_hour <= bin(until, 1h)
    | where isempty(node_filter) or node_id == node_filter
    | where isempty(tool_filter) or tool == tool_filter
    | summarize
        tool_calls = sum(calls),
        tool_errors = sum(errors),
        test_runs = sum(tests),
        test_failures = sum(test_failures),
        edits = sum(edits),
        permission_denials = sum(denied);
req_stats | extend _k = 1
| join kind=leftouter (tool_stats | extend _k = 1) on _k
| project-away _k, _k1
| extend
    ai_credits = round(todouble(nano_aiu) / 1e9, 4),
    cache_hit_pct = round(100.0 * todouble(cache_read_tokens) / max_of(todouble(input_tokens + cache_read_tokens + cache_creation_tokens), 1.0), 2),
    request_error_pct = round(100.0 * todouble(request_errors) / max_of(todouble(requests), 1.0), 2)
""".strip(),
    ),
    QuerySpecV2(
        name="overview.model_efficiency",
        description="Cross-session credit, prompt-cache, thinking share, and error efficiency by repo/tool/model/effort",
        params=(("since", "datetime"), ("until", "datetime"), ("node_filter", "string"), ("limit_rows", "long")),
        kql="""
declare query_parameters(since:datetime, until:datetime, node_filter:string = "", limit_rows:long = 100);
session_hourly_rollup_mv
| where event_hour >= bin(since, 1h) and event_hour <= bin(until, 1h)
| where isempty(node_filter) or node_id == node_filter
| join kind=leftouter (
    sessions_current
    | where not(coalesce(_deleted, false))
    | project node_id, session_id, repository, surface, client_name
) on node_id, session_id
| summarize
    sessions = dcount(session_id),
    calls = sum(calls),
    errors = sum(errors),
    input_tokens = sum(input_tokens),
    output_tokens = sum(output_tokens),
    cache_read_tokens = sum(cache_read_tokens),
    cache_creation_tokens = sum(cache_creation_tokens),
    thinking_tokens = sum(thinking_tokens),
    nano_aiu = sum(nano_aiu),
    estimated_list_usd = round(sum(estimated_list_usd), 4),
    billed_cost_usd = round(sum(billed_cost_usd), 4),
    avg_duration_ms = round(sum(duration_ms_sum) / max_of(todouble(sum(calls)), 1.0), 1)
  by repository = coalesce(repository, ""), tool, surface = coalesce(surface, ""), model = coalesce(model, ""), effort = coalesce(effort, "")
| extend
    ai_credits = round(todouble(nano_aiu) / 1e9, 4),
    error_pct = round(100.0 * todouble(errors) / max_of(todouble(calls), 1.0), 2),
    cache_hit_pct = round(100.0 * todouble(cache_read_tokens) / max_of(todouble(input_tokens + cache_read_tokens + cache_creation_tokens), 1.0), 1),
    thinking_share_pct = round(100.0 * todouble(thinking_tokens) / max_of(todouble(output_tokens), 1.0), 1)
| order by calls desc, ai_credits desc
| take limit_rows
""".strip(),
    ),
    QuerySpecV2(
        name="overview.tool_health",
        description="Cross-session tool volume, error rate, edit count, test rate, and confirm wait from session_tools_hourly_mv",
        params=(("since", "datetime"), ("until", "datetime"), ("node_filter", "string"), ("limit_rows", "long")),
        kql="""
declare query_parameters(since:datetime, until:datetime, node_filter:string = "", limit_rows:long = 100);
session_tools_hourly_mv
| where event_hour >= bin(since, 1h) and event_hour <= bin(until, 1h)
| where isempty(node_filter) or node_id == node_filter
| summarize
    sessions = dcount(session_id),
    calls = sum(calls),
    errors = sum(errors),
    tests = sum(tests),
    test_failures = sum(test_failures),
    edits = sum(edits),
    denied = sum(denied),
    blocked = sum(blocked),
    avg_duration_ms = round(sum(duration_ms_sum) / max_of(todouble(sum(calls)), 1.0), 1),
    confirm_wait_ms_sum = round(sum(confirm_wait_ms_sum), 1),
    input_bytes = sum(input_bytes),
    output_bytes = sum(output_bytes)
  by tool, tool_name, category = coalesce(category, ""), mcp_server = coalesce(mcp_server, "")
| extend error_pct = round(100.0 * todouble(errors) / max_of(todouble(calls), 1.0), 2)
| order by calls desc
| take limit_rows
""".strip(),
    ),
    QuerySpecV2(
        name="sessions.list",
        description="Paginated session list from sessions_current with capabilities and provenance",
        params=(
            ("since", "datetime"), ("until", "datetime"),
            ("node_filter", "string"), ("tool_filter", "string"),
            ("repo_filter", "string"), ("limit_rows", "long"),
        ),
        kql="""
declare query_parameters(
    since:datetime, until:datetime,
    node_filter:string = "", tool_filter:string = "",
    repo_filter:string = "", limit_rows:long = 100
);
sessions_current
| where not(coalesce(_deleted, false))
| where coalesce(last_activity_at, started_at) >= since and coalesce(started_at, last_activity_at) <= until
| where isempty(node_filter) or node_id == node_filter
| where isempty(tool_filter) or tool == tool_filter
| where isempty(repo_filter) or repository has repo_filter or project_path has repo_filter
| project
    node_id, session_id, tool, surface, client_name, source, data_quality,
    ['title'], title_source, repository, project_path, git_branch,
    started_at, ended_at, last_activity_at, end_reason,
    initial_model, final_model, initial_effort, last_mode,
    request_count, turn_count, tool_call_count, subagent_count, workflow_run_count,
    compaction_count, error_count, abort_count,
    input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, thinking_tokens,
    nano_aiu, premium_requests, billed_cost_usd, estimated_list_usd, cost_quality,
    lines_added, lines_removed, files_changed, todos_total, todos_completed,
    observed_sources, capabilities
| order by coalesce(last_activity_at, started_at) desc
| take limit_rows
""".strip(),
    ),
    QuerySpecV2(
        name="sessions.detail",
        description="Complete single-session record joined with aliases, folder stats, and autopilot objectives",
        params=(("sid", "string"),),
        kql="""
declare query_parameters(sid:string);
let s = sessions_current | where session_id == sid and not(coalesce(_deleted, false)) | take 1;
let al = session_aliases | where session_id == sid | summarize aliases = make_list(pack("type", alias_type, "id", alias_id, "detail", detail));
let fld = session_folders_current | where session_id == sid and not(coalesce(_deleted, false)) | project session_id, folder, files_total, bytes_total, custom_db_tables;
let ap = autopilot_objectives_current | where session_id == sid | summarize objectives = make_list(pack("id", objective_id, "status", status, "turns", turn_count, "nano_aiu", credit_count_nano_aiu));
s
| join kind=leftouter fld on session_id
| extend _k = 1
| join kind=leftouter (al | extend _k = 1) on _k
| join kind=leftouter (ap | extend _k = 1) on _k
| project-away _k, _k1, _k2, session_id1
""".strip(),
    ),
    # ── Single-session deep forensic views (Hash(session_id, 64) extent pruning) ──
    QuerySpecV2(
        name="session.waterfall",
        description="Single-session causal call waterfall joining requests, thinking, tools, and fusion phases",
        params=(("sid", "string"),),
        kql="""
declare query_parameters(sid:string);
requests
| where session_id == sid
| join kind=leftouter (
    session_thinking
    | where session_id == sid and isnotempty(api_call_id)
    | summarize
        thinking_block_kinds = make_set(block_kind),
        thinking_providers = make_set(provider),
        visible_thinking_chars = sum(coalesce(chars, long(0))),
        encrypted_thinking_bytes = sum(coalesce(encrypted_bytes, long(0)))
      by api_call_id
) on api_call_id
| join kind=leftouter (
    tool_invocations
    | where session_id == sid and isnotempty(api_call_id)
    | summarize
        tools = make_list(tool_name),
        tool_errors = countif(is_error),
        tool_duration_ms = round(sum(coalesce(duration_ms, 0.0)), 1),
        permission_wait_ms = round(sum(coalesce(confirm_wait_ms, 0.0)), 1)
      by api_call_id
) on api_call_id
| join kind=leftouter (
    fusion_phases
    | where session_id == sid
    | project fusion_phase_id = phase_id, phase_kind, fusion_verdict = verdict
) on fusion_phase_id
| project
    ts, request_key, api_call_id, source, agent_id, turn_index, interaction_id,
    phase_kind, fusion_verdict,
    model, model_raw, effort, speed, inference_geo,
    input_tokens, cache_read_tokens, cache_creation_tokens, cache_creation_1h_tokens,
    output_tokens, thinking_tokens, nano_aiu, estimated_list_usd, billed_cost_usd,
    duration_ms, ttft_ms, output_ttft_ms, inter_token_latency_ms,
    thinking_provider, thinking_visible_blocks, thinking_encrypted_only_blocks,
    thinking_providers, thinking_block_kinds, visible_thinking_chars, encrypted_thinking_bytes,
    tools, tool_errors, tool_duration_ms, permission_wait_ms,
    finish_reason, is_error, http_status, error_type, error_message
| order by ts asc
""".strip(),
    ),
    QuerySpecV2(
        name="session.turns",
        description="Per-turn breakdown for one session from session_turns_current",
        params=(("sid", "string"),),
        kql="""
declare query_parameters(sid:string);
session_turns_current
| where session_id == sid and not(coalesce(_deleted, false))
| project
    turn_index, interaction_id, agent_id, ts, ended_at, duration_ms,
    origin, agent_mode, permission_mode, aborted, abort_reason,
    own_request_count, subagent_request_count, tool_call_count,
    error_count, api_error_count, ended_with_api_error, files_changed, compactions,
    input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
    thinking_tokens, thinking_chars, thinking_visible_blocks, thinking_encrypted_only_blocks,
    thinking_ms, nano_aiu, estimated_list_usd, billed_cost_usd
| order by turn_index asc, ts asc
""".strip(),
    ),
    QuerySpecV2(
        name="session.timeline",
        description="Ordered forensic timeline for one session",
        params=(("sid", "string"), ("limit_rows", "long")),
        kql="""
declare query_parameters(sid:string, limit_rows:long = 500);
session_timeline
| where session_id == sid
| project seq, ts, event_type, kind, phase, agent_id, turn_index, api_call_id, tool_call_id, entity_table, entity_key, name, status, duration_ms, context_tokens, context_limit, preview
| order by seq asc
| take limit_rows
""".strip(),
    ),
    QuerySpecV2(
        name="session.workflow_dag",
        description="Workflow runs, agent DAG, and per-agent credit charges for one session",
        params=(("sid", "string"),),
        kql="""
declare query_parameters(sid:string);
let charges =
    workflow_credit_charges
    | where session_id == sid
    | summarize charge_count = count(), charged_nano_aiu = sum(coalesce(nano_aiu, long(0))) by run_id, agent_id = coalesce(agent_id, "");
agents_current
| where session_id == sid and not(coalesce(_deleted, false))
| join kind=leftouter (
    workflow_runs_current
    | where session_id == sid
    | project workflow_run_id = run_id, workflow_name, workflow_status = status, workflow_elapsed_ms = elapsed_ms
) on workflow_run_id
| join kind=leftouter charges on $left.workflow_run_id == $right.run_id and $left.agent_id == $right.agent_id
| project
    agent_id, agent_name, agent_type, parent_agent_id, parent_tool_call_id, spawn_depth,
    workflow_run_id, workflow_name, workflow_phase_id, workflow_status,
    status, cancelled, model, requested_model, resolved_effort,
    started_at, ended_at, duration_ms, active_ms,
    request_count, tool_call_count, input_tokens, output_tokens, cache_read_tokens,
    nano_aiu, charged_nano_aiu, estimated_list_usd, error
| order by started_at asc
""".strip(),
    ),
    QuerySpecV2(
        name="session.cache_timeline",
        description="Prompt-cache hit ratio and break-cause timeline for one session",
        params=(("sid", "string"),),
        kql="""
declare query_parameters(sid:string);
let req_cache =
    requests
    | where session_id == sid
    | project
        ts, ['kind'] = "request", agent_id, model,
        input_tokens, cache_read_tokens, cache_creation_tokens,
        cache_hit_pct = round(100.0 * todouble(coalesce(cache_read_tokens, long(0))) / max_of(todouble(coalesce(input_tokens, long(0)) + coalesce(cache_read_tokens, long(0)) + coalesce(cache_creation_tokens, long(0))), 1.0), 1),
        cache_ttl_seconds, cache_expires_at,
        detail = dynamic(null);
let diag =
    cache_diagnostics
    | where session_id == sid
    | project
        ts, ['kind'], agent_id, model,
        input_tokens = long(null), cache_read_tokens = long(null), cache_creation_tokens = long(null),
        cache_hit_pct = real(null),
        cache_ttl_seconds, cache_expires_at,
        detail = pack("static_prefix_bytes", static_prefix_bytes, "dynamic_suffix_bytes", dynamic_suffix_bytes, "break_state", break_state);
union req_cache, diag
| order by ts asc
""".strip(),
    ),
    QuerySpecV2(
        name="session.reasoning_efficiency",
        description="Reasoning provider, block-kind breakdown, and thinking ratio for one session or fleet",
        params=(("sid", "string"), ("since", "datetime")),
        kql="""
declare query_parameters(sid:string = "", since:datetime = datetime(2026-01-01));
session_thinking
| where (isnotempty(sid) and session_id == sid) or (isempty(sid) and ts >= since)
| summarize
    blocks = count(),
    sessions = dcount(session_id),
    visible_chars = sum(coalesce(chars, long(0))),
    encrypted_bytes = sum(coalesce(encrypted_bytes, long(0))),
    signed_blocks = countif(coalesce(has_signature, false)),
    avg_duration_ms = round(avgif(duration_ms, isnotnull(duration_ms)), 1)
  by tool, model = coalesce(model, ""), provider = coalesce(provider, ""), block_kind = coalesce(block_kind, "")
| order by blocks desc
""".strip(),
    ),
    QuerySpecV2(
        name="session.permission_audit",
        description="Permission decisions, wait latency, sandbox bypasses, and recovery episodes",
        params=(("sid", "string"), ("since", "datetime"), ("limit_rows", "long")),
        kql="""
declare query_parameters(sid:string = "", since:datetime = datetime(2026-01-01), limit_rows:long = 200);
permission_events
| where (isnotempty(sid) and session_id == sid) or (isempty(sid) and ts >= since)
| project
    ts, session_id, tool, agent_id, tool_call_id, kind, decision, decision_source,
    wait_ms, agent_mode, permission_mode, assisted_approval_status,
    request_sandbox_bypass, sandbox_bypass_reason, human_response_kind, was_freeform,
    recovery_episode_id, intention
| order by ts desc
| take limit_rows
""".strip(),
    ),
    QuerySpecV2(
        name="session.compactions",
        description="Context compaction and rollover trajectory (including failed compactions)",
        params=(("sid", "string"), ("since", "datetime")),
        kql="""
declare query_parameters(sid:string = "", since:datetime = datetime(2026-01-01));
compactions_and_rollovers
| where (isnotempty(sid) and session_id == sid) or (isempty(sid) and ts >= since)
| project
    ts, session_id, tool, agent_id, kind, trigger, success, outcome,
    checkpoint_no, window_id, prev_window_id,
    before_tokens, after_tokens, tokens_removed, token_limit,
    before_messages, after_messages, duration_ms,
    summarizer_model, summarizer_input_tokens, summarizer_output_tokens, error
| order by ts desc
""".strip(),
    ),
    QuerySpecV2(
        name="session.files",
        description="All file reads, edits, creates, and rewind snapshots with agent_id attribution",
        params=(("sid", "string"),),
        kql="""
declare query_parameters(sid:string);
file_events
| where session_id == sid
| project ts, agent_id, turn_index, tool_call_id, tool_name, action, path, lines_added, lines_removed, source, before_source, after_source
| order by ts asc
""".strip(),
    ),
    QuerySpecV2(
        name="session.fusion",
        description="Fused-reply runs and phase waterfall for one session",
        params=(("sid", "string"),),
        kql="""
declare query_parameters(sid:string);
let phases =
    fusion_phases
    | where session_id == sid
    | order by ts asc
    | summarize phases = make_list(pack(
        "phase_id", phase_id, "phase_kind", phase_kind, "role", role,
        "model", model, "effort", effort, "status", status, "verdict", verdict,
        "duration_ms", duration_ms, "request_count", request_count,
        "nano_aiu", nano_aiu, "error_reason", error_reason
    )) by fusion_id;
fusion_runs
| where session_id == sid
| join kind=leftouter phases on fusion_id
| project
    ts, fusion_id, interaction_id, turn_id, synthetic_model, policy, pattern,
    route_source, primary_model, primary_effort, secondary_model, judge_model,
    final_source_model, outcome, degraded_reason, routing_latency_ms,
    phase_count, duration_ms, request_count, input_tokens, output_tokens,
    cached_tokens, cache_write_tokens, nano_aiu,
    ai_credits = round(todouble(coalesce(nano_aiu, long(0))) / 1e9, 4),
    lines_added, lines_removed, phases
| order by ts asc
""".strip(),
    ),
    QuerySpecV2(
        name="session.hooks",
        description="Hook executions, latency, overhead, decisions, and errors for one session",
        params=(("sid", "string"), ("limit_rows", "long")),
        kql="""
declare query_parameters(sid:string, limit_rows:long = 200);
hook_executions
| where session_id == sid
| project
    ts, hook_call_id, hook_type, tool, source, agent_id, turn_index,
    tool_call_id, tool_name, duration_ms, overhead_ms, success, decision,
    exit_code, stop_reason, error_message, error_source,
    payload_bytes, stdout_bytes, stderr_bytes
| order by ts asc
| take limit_rows
""".strip(),
    ),
    QuerySpecV2(
        name="session.aliases",
        description="Cross-surface session aliases and spawn lineage (ahp-chat:// <-> copilotcli:/, OTel trace links)",
        params=(("sid", "string"), ("limit_rows", "long")),
        kql="""
declare query_parameters(sid:string = "", limit_rows:long = 200);
session_aliases
| where isempty(sid) or session_id == sid or alias_id has sid
| project node_id, session_id, alias_type, alias_id, tool, first_seen_at, detail
| order by first_seen_at desc
| take limit_rows
""".strip(),
    ),
    QuerySpecV2(
        name="ops.mv_health",
        description="Live health, enablement, and materialization lag of all Layout 15 native materialized views",
        params=(),
        is_mgmt=True,
        kql=".show materialized-views | project Name, SourceTable, IsEnabled, IsHealthy, MaterializedTo, LastRun, LastRunResult, EffectiveDateTime | order by Name asc",
    ),
    # ── Daily MV Rollups (skills, fusion, hooks) ──
    QuerySpecV2(
        name="skills.daily",
        description="Daily skill invocation and ref-invocation counts from daily_skill_usage_mv",
        params=(("since", "datetime"), ("limit_rows", "long")),
        kql="""
declare query_parameters(since:datetime, limit_rows:long = 100);
daily_skill_usage_mv
| where day >= bin(since, 1d)
| summarize uses = sum(uses), ref_uses = sum(ref_uses) by tool, name, trigger = coalesce(trigger, ""), source = coalesce(source, ""), plugin_name = coalesce(plugin_name, "")
| order by uses desc
| take limit_rows
""".strip(),
    ),
    QuerySpecV2(
        name="fusion.daily",
        description="Daily fused-reply outcomes, degradation rate, and credit cost from daily_fusion_mv",
        params=(("since", "datetime"),),
        kql="""
declare query_parameters(since:datetime);
daily_fusion_mv
| where day >= bin(since, 1d)
| summarize
    runs = sum(runs),
    degraded = sum(degraded),
    requests = sum(requests),
    ai_credits = round(todouble(sum(nano_aiu)) / 1e9, 4),
    avg_duration_ms = round(sum(duration_ms_sum) / max_of(todouble(sum(runs)), 1.0), 1)
  by synthetic_model = coalesce(synthetic_model, ""), pattern = coalesce(pattern, ""), primary_model = coalesce(primary_model, ""), final_source_model = coalesce(final_source_model, ""), outcome = coalesce(outcome, "")
| order by runs desc
""".strip(),
    ),
    QuerySpecV2(
        name="hooks.daily",
        description="Daily hook execution counts, failure rate, and latency from daily_hook_health_mv",
        params=(("since", "datetime"),),
        kql="""
declare query_parameters(since:datetime);
daily_hook_health_mv
| where day >= bin(since, 1d)
| summarize
    runs = sum(runs),
    failures = sum(failures),
    avg_duration_ms = round(sum(duration_ms_sum) / max_of(todouble(sum(runs)), 1.0), 1)
  by tool, hook_type = coalesce(hook_type, ""), source = coalesce(source, "")
| extend failure_pct = round(100.0 * todouble(failures) / max_of(todouble(runs), 1.0), 2)
| order by runs desc
""".strip(),
    ),
    # ── Live & Fleet Operations ──
    QuerySpecV2(
        name="live.inflight",
        description="Currently running turns, tools, and subagents from live_inflight (2h TTL)",
        params=(("max_age_minutes", "long"),),
        kql="""
declare query_parameters(max_age_minutes:long = 30);
live_inflight
| summarize arg_max(_v, *) by node_id, session_id, entity_kind, entity_id
| where not(coalesce(_deleted, false))
| where updated_at >= ago(1m * max_age_minutes)
| project node_id, session_id, entity_kind, entity_id, tool, agent_id, started_at, updated_at, status, name, detail
| order by updated_at desc
""".strip(),
    ),
    QuerySpecV2(
        name="ops.schema_drift",
        description="Upstream tool schema drift and unmapped event/key inventory from schema_observations_current",
        params=(("only_unknown", "bool"),),
        kql="""
declare query_parameters(only_unknown:bool = true);
schema_observations_current
| where not(only_unknown) or array_length(unknown_keys) > 0
| project node_id, tool, cli_version, source_kind, entity_type, unknown_count = array_length(unknown_keys), unknown_keys, observed_count = array_length(observed_keys), sample_count, first_seen_at, last_seen_at
| order by unknown_count desc, sample_count desc
""".strip(),
    ),
    QuerySpecV2(
        name="verify.ground_truth",
        description="Automated Phase 3 invariant and data-hygiene verification across all v2 core tables",
        params=(),
        kql="""
let req_check = requests | summarize
    total_requests = count(),
    copilot_usage_reqs = countif(tool in ("copilot-cli", "copilot-desktop") and source == "usage_record"),
    copilot_usage_with_api_id = countif(tool in ("copilot-cli", "copilot-desktop") and source == "usage_record" and isnotempty(api_call_id)),
    zero_http_sentinels = countif(http_status == 0),
    zero_thinking_ms = countif(thinking_ms == 0.0),
    epoch0_req_ts = countif(ts <= datetime(1970-01-02)),
    unknown_models = countif(model == "unknown"),
    non_canonical_claude = countif(model startswith "claude-" and model contains ".");
let sess_check = sessions_current | where not(coalesce(_deleted, false)) | summarize
    total_sessions = count(),
    tools = dcount(tool),
    epoch0_sess_ts = countif(isnotnull(started_at) and started_at <= datetime(1970-01-02)),
    epoch0_last_ts = countif(isnotnull(last_activity_at) and last_activity_at <= datetime(1970-01-02)),
    non_canonical_sess_model = countif(initial_model startswith "claude-" and initial_model contains ".");
let think_check = session_thinking | summarize
    total_thinking = count(),
    anth_visible = countif(provider == "anthropic-messages" and block_kind == "visible"),
    anth_redacted = countif(provider == "anthropic-messages" and block_kind == "redacted"),
    anth_encrypted_only_bug = countif(provider == "anthropic-messages" and block_kind == "encrypted_only"),
    legacy_anth_signature = countif(provider == "legacy-flat" and coalesce(has_signature, false));
let skill_check = skill_uses | summarize
    total_skills = count(),
    invoked_skills = countif(event_kind == "invoked"),
    ref_skills = countif(event_kind == "invoked_ref"),
    delivered_ref_skills = countif(event_kind == "context_delivered_ref"),
    embedding_skills = countif(event_kind == "embedding_retrieved");
let mv_check = session_hourly_rollup_mv | summarize
    mv_hourly_rows = count(),
    mv_null_hour_rows = countif(isnull(event_hour));
let alias_check = session_aliases | summarize
    total_aliases = count(),
    ahp_chats = countif(alias_type == "ahp_chat"),
    ahp_spawns = countif(alias_type == "ahp_spawn_lineage");
req_check | extend _k = 1
| join kind=inner (sess_check | extend _k = 1) on _k
| join kind=inner (think_check | extend _k = 1) on _k
| join kind=inner (skill_check | extend _k = 1) on _k
| join kind=inner (mv_check | extend _k = 1) on _k
| join kind=inner (alias_check | extend _k = 1) on _k
| project-away _k, _k1, _k2, _k3, _k4, _k5
""".strip(),
    ),
)

QUERIES_V2: Mapping[str, QuerySpecV2] = MappingProxyType({q.name: q for q in _SPECS})
