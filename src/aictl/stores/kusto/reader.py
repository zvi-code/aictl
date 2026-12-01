"""Read a named KQL view with request parameters and a bounded result."""

from __future__ import annotations

import json
import math
import re
import threading
import time
import uuid
from collections import OrderedDict
from collections.abc import Iterable, Mapping
from concurrent.futures import Future
from contextlib import contextmanager, nullcontext
from copy import deepcopy
from dataclasses import dataclass, replace
from datetime import timedelta
from functools import lru_cache
from importlib.resources import files
from itertools import islice
from typing import Any

from ..base import ReadResult, StoreError, UnknownViewError
from .client import QUERY_TIMEOUT, query_memory_error, retrying
from .project_scope import PARAMETER as PROJECT_PARAMETER
from .project_scope import restricted_query
from .query_cpu import _cpu_ticks
from .session_scope import MODELS_PARAMETER, SESSIONS_PARAMETER, TOOLS_PARAMETER
from .session_scope import PARAMETERS as SCOPE_PARAMETERS
from .view_functions import _COMMENT_OR_STRING, REDUCE_ONCE, definitions, reduce_once, with_functions

_SCOPE = "all_nodes requested_node requested_project"
_EVENT = f"{_SCOPE} since until requested_tool requested_kinds requested_session raw_session"
_SESSION = "session_id tool model project_path started_at ended_at request_count input_tokens output_tokens cost_usd"
_TIME = "all_nodes requested_node since until"
_WINDOW = f"{_TIME} grid"
_BOARD_ID = "node_id session_id agent_id"
_SESSION_READ = "all_nodes requested_node requested_session"
# The analyzer views of a session investigation (investigations/analyzers.py). Each returns typed rows with their
# figures in `d`, and continues past the read limit (after_row), whatever the session's length. A scoped view reads
# the whole session, or one turn (from_at, to_at) or one agent (agent_scope, requested_agent) of it.
_SCOPED_READ = f"{_SESSION_READ} from_at to_at agent_scope requested_agent"
_INVESTIGATION_VIEWS = {
    "investigate.inputs": (
        f"{_SESSION_READ} prefix_at",
        "table_name versions max_ts max_v prefix_versions prefix_max_v anchor_versions anchor_max_v newest_at newest_ts "
        "anchor_at anchor_minute_at anchor_turns main_prompts tool project_path session_project started_ts ended_ts",
    ),
    "investigate.turns": (f"{_SESSION_READ} tail_from read_until keep_text after_row", "row_type d"),
    "investigate.summary": (f"{_SESSION_READ} keep_text after_row", "row_type d"),
    "investigate.commands": (f"{_SCOPED_READ} after_row", "row_type d"),
    "investigate.files": (f"{_SCOPED_READ} after_row", "row_type d"),
    "investigate.subagents": (f"{_SESSION_READ} keep_text after_row", "row_type d"),
    "investigate.steps": (f"{_SESSION_READ} after_row", "row_type d"),
    # The rows behind one figure of a report: requests or tool calls of a window, an agent or a call key.
    "investigate.rows": (
        f"{_SCOPED_READ} row_kind key_tool key_detail key_category failed_only after_row",
        "node_id ts agent_id model tokens cost_usd duration_ms failed tool_name detail exit_code",
    ),
    # The stored reports (investigations/storage.py).
    "investigations.list": (
        "all_nodes requested_node requested_session requested_investigation after_row",
        "investigation_id session_id node_id tool project_path mode model status run started_at updated_at finished_at "
        "covered_through covered_requests covered_tool_calls covered_turns session_ended sections_total sections_computed "
        "sections_extended sections_reused sections_failed text_kept aictl_version error detail",
    ),
    "investigations.sections": (
        "all_nodes requested_node requested_investigation after_row",
        "section kind analyzer_version status outcome run computed_at duration_ms covered_through watermark items data error",
    ),
    "investigations.items": (
        "all_nodes requested_node requested_investigation requested_section after_row",
        "node_id ordinal kind ts name agent_id run detail",
    ),
}
_VIEWS = {
    **_INVESTIGATION_VIEWS,
    "analytics.requests": (f"{_TIME} restrict_tools requested_tools page_size", "row_type hidden count model avg_ms p50_ms p95_ms max_ms input_tokens output_tokens ts duration_ms cache_read_tokens session_id agent_id finish_reason cost_usd is_error"),
    "analytics.memory": (f"{_TIME} restrict_tools requested_tools", "row_type hidden count path ts size_bytes tokens growth_bytes"),
    "analytics.tools": (f"{_TIME} restrict_tools requested_tools", "row_type hidden count tool_name cli_tool avg_ms p95_ms error_count"),
    "analytics.profiles": (_TIME, "session_id tool project_path model started_at input_tokens output_tokens cache_read_tokens cache_creation_tokens cost_usd request_count tool_call_count tokens_source tokens_quality cost_quality"),
    "health.nodes": ("requested_project requested_node", "node_id samples last_sample"),
    "projects.catalog": ("all_nodes requested_node", "row_type project_path sessions last_ts nodes node_ids root evidence"),
    "health.totals": ("all_nodes requested_node", "table rows earliest_ts latest_ts files_total_bytes files_total_tokens"),
    "health.sample_buckets": ("", "start"),
    "health.sample_count": ("since until null_timestamp", "rows"),
    "health.quality": ("all_nodes requested_node", "component source kind status severity message updated_at last_ok_at count detail"),
    "health.series": (
        f"{_TIME} step",
        "node_id t samples restarts host_cpu host_cpu_max host_mem_mb host_mem_total_mb tools_cpu tools_mem_mb "
        "daemon_cpu daemon_cpu_max daemon_rss_mb daemon_threads sessions processes in_rate out_rate reads_per_s "
        "writes_per_s commands_per_s read_ms read_ms_max write_ms write_ms_max reads_in_flight writes_in_flight "
        "query_cpu bytes_per_s streaming_rows_per_s queued_rows_per_s inline_rows_per_s otel_metrics_per_s "
        "otel_events_per_s queue_depth queue_bytes read_failures write_failures command_failures ingest_failures "
        "rows_dropped otel_errors otel_dropped sink_dropped",
    ),
    "health.flows": (
        f"{_TIME} step",
        "row_type node_id table t mode rows_per_s bytes_per_s requests_per_s failures rows_dropped queue_depth nodes "
        "rows bytes requests peak_rows_per_s last_at",
    ),
    # A node's session totals of the hours that changed since its last run (stores/kusto/session_totals.py).
    "totals.keep": (
        "requested_node",
        "dedup_key ts session_id agent_id model fact cost_known calls errors input_tokens output_tokens cache_read_tokens "
        "cache_creation_tokens cost_usd first_ts last_ts computed_at project",
    ),
    "nodes.reports": (f"{_TIME} report_mode include_unreported", "node_id captured_at"),
    "runtime.processes": ("all_nodes requested_node restrict_tools requested_tools", "row_type node_id session_id pid tool role joined_at total"),
    "runtime.resources": (f"{_WINDOW} restrict_tools requested_tools", "tool b cpu mem"),
    "hooks.activity": (f"{_TIME} counts_only", "row_type tool kind count last_ts ts agent_id agent_type name starts stops"),
    "board.revision": ("all_nodes requested_node", "rows version"),
    "history.system": (f"{_TIME}", "ts files tokens cpu mem_mb mcp mem_tokens memory_entries live_sessions live_tokens live_in_rate live_out_rate"),
    "history.tools": (f"{_TIME} requested_tool", "ts tool cpu mem_mb"),
    "samples.page": (f"{_TIME} requested_metric metric_prefix tag_filter ascending", "ts metric value tags"),
    "samples.metrics": ("all_nodes requested_node metric_prefix", "metric count latest_ts last_value"),
    "catalog.entries": (
        "all_nodes requested_node requested_tab requested_key requested_source_type",
        "key label tab section explanation source_static source_type unit update_freq otel_metric dynamic_source source_dynamic query calc updated_at",
    ),
    "nodes.inventory": ("all_nodes requested_node", "node_id captured_at"),
    # Each node's newest publication of its tools' settings (settings_publication.py).
    "settings.published": ("all_nodes requested_node", "row_type node_id ts tool project_path section key seq detail"),
    "nodes.sessions": (
        f"{_SCOPE} since until node_limit session_limit",
        f"row_type node_id {_SESSION} sessions requests",
    ),
    "sessions.lookup": (
        f"{_SCOPE} requested_session session_fragment",
        f"node_id {_SESSION} pid git_branch git_commit source cache_read_tokens cache_creation_tokens tool_call_count files_modified",
    ),
    "sessions.processes": (
        f"{_SCOPE} requested_session", "row_type pid tool role joined_at count",
    ),
    "sessions.first_activity": (f"{_SCOPE} requested_session", "first_ts"),
    "sessions.first_activities": ("all_nodes requested_node session_keys", "node_id session_id first_ts"),
    "agents.resolve": (f"{_SCOPE} requested_agent requested_session", "node_id session_id agent_id priority"),
    "agents.stored": (
        "all_nodes requested_node session_keys",
        "agent_id session_id tool model is_sidechain started_at ended_at completed input_tokens output_tokens "
        "cache_read_tokens cache_creation_tokens cost_usd description spawn_depth parent_agent_id parent_tool_use_id "
        "resolved_model status project cwd git_branch worktree_path observed_at",
    ),
    "events.page": (_EVENT, "ts tool kind detail session_id pid seq"),
    "events.count": (_EVENT, "count"),
    "events.kinds": (_EVENT, "kind count"),
    "events.lm_usage": (f"{_SCOPE} requested_session raw_session", "ts tool kind detail session_id pid seq"),
    "requests.models": (
        f"{_SCOPE} requested_session requested_agent since until",
        "model calls input_tokens output_tokens cache_read_tokens cache_creation_tokens last_ts cost_usd cost_known",
    ),
    "requests.loop_models": (
        "all_nodes requested_node spans",
        "span_index model calls input_tokens output_tokens cache_read_tokens cache_creation_tokens last_ts cost_usd "
        "cost_known",
    ),
    "usage.sessions": (
        f"{_SCOPE} since until requested_session without_requests session_keys",
        "node_id session_id tool project_path model models_json daily_json input_tokens output_tokens cache_read_tokens "
        "cache_creation_tokens request_count tool_call_count turn_count started_at last_activity_at cost_usd billing_unit "
        "billing_amount premium_requests",
    ),
    "requests.cells": (
        f"{_WINDOW} requested_session session_keys",
        f"{_BOARD_ID} model g tool project_path calls input_tokens output_tokens cache_read_tokens cache_creation_tokens "
        "errors first_ts last_ts last_error duration_count max_duration ttft_count max_ttft cost_usd cost_known",
    ),
    "requests.long": (
        f"{_WINDOW} requested_session session_keys requested_models min_tokens after_row",
        f"{_BOARD_ID} model g input_tokens output_tokens cache_read_tokens cache_creation_tokens ts",
    ),
    "tools.agent_totals": (
        f"{_TIME} requested_session session_keys",
        f"{_BOARD_ID} calls failures asked denied pending first_ts last_ts last_error tool project_path",
    ),
    "prompts.series": (f"{_WINDOW} requested_session session_keys", f"{_BOARD_ID} g prompts prompt_tokens cut_prompts tool project_path"),
    "board.sessions": ("all_nodes requested_node session_keys", "node_id session_id tool project_path model pid started_at ended_at last_activity_at end_reason title title_source"),
    "board.agents": (
        "all_nodes requested_node session_keys",
        f"{_BOARD_ID} row_kind task model started_at ended_at completed description spawn_depth parent_agent_id "
        "parent_tool_use_id resolved_model agent_status last_call_ts last_call_name last_call_target last_call_open "
        "agent_type spawn_model spawn_prompt spawned_by spawn_tool_use_id",
    ),
    "board.agent_states": (
        "all_nodes requested_node session_keys",
        f"{_BOARD_ID} row_kind model started_at ended_at completed agent_status last_call_ts last_call_name last_call_open",
    ),
    "requests.ended": ("all_nodes requested_node session_keys", "node_id session_id"),
    "tools.activity": (f"{_WINDOW} session_keys", f"{_BOARD_ID} g calls"),
    "tools.details": (
        f"{_TIME} restrict_sessions session_keys requested_tool_name",
        "tool_name detail_kind detail calls failures timed timed_duration max_duration p50_duration p95_duration last_ts",
    ),
    "tools.series": (
        f"{_WINDOW} session_keys",
        "tool_name g calls failures max_duration timed tool_pct all_pct input_bytes input_count output_bytes output_count",
    ),
    "requests.latency": (
        f"{_WINDOW} session_keys requested_model", "node_id session_id model g durations firsts duration_count first_count",
    ),
    "requests.error_series": (
        f"{_WINDOW} session_keys requested_model", "node_id session_id error_type http_status g calls last_ts",
    ),
    "requests.live_owner": (
        "all_nodes requested_node requested_tool project_path_key fold_project", "node_id session_id",
    ),
    "sessions.pid_owners": ("all_nodes requested_node session_keys pids", "node_id session_id pid"),
    "sessions.runs": (
        "all_nodes requested_node requested_tool requested_path since until",
        "node_id session_id started_at ended_at input_tokens output_tokens files_modified cost_usd",
    ),
    "tools.activity_rows": (
        f"{_TIME} requested_session kind_filter session_keys after_row",
        f"{_BOARD_ID} ts tool_name target is_error exit_code duration_ms confirm confirm_wait_ms result_summary input_signature",
    ),
    "tools.confirm_counts": (
        f"{_TIME} requested_session session_keys", "node_id session_id tool_name confirm calls wait_count waits",
    ),
    "prompts.page": (
        f"{_TIME} session_keys preview after_row", f"{_BOARD_ID} id ts project_path text prompt_file",
    ),
    "requests.intervals": (
        "all_nodes requested_node requested_model intervals", "node_id session_id start_ts end_ts tokens",
    ),
    "skills.window": (f"{_TIME} session_keys after_row", f"{_BOARD_ID} name ts"),
    "prompts.titles": ("all_nodes requested_node session_keys", f"{_BOARD_ID} text"),
    "prompts.agent_title": ("all_nodes requested_node session_keys requested_agent", f"{_BOARD_ID} text"),
    "board.search_hits": (f"{_TIME} session_keys search_text extended", "node_id session_id"),
    "thinking.blocks": (
        "all_nodes requested_node requested_session call_ts call_agent block_key keep_text text_floor",
        "node_id thinking_key request_key ts agent_id model turn_index block_index chars tool text",
    ),
    "thinking.session": (
        "all_nodes requested_node requested_session keep_text text_floor after_row",
        "node_id thinking_key request_key call_ts call_agent ts agent_id model turn_index block_index chars tool text",
    ),
    "thinking.search": (
        f"{_TIME} search_terms search_phrases restrict_tools requested_tools requested_models sort_key ascending "
        "page_offset page_size keep_text text_floor",
        "row_type position node_id session_id thinking_key request_key agent_id ts call_ts tool model chars turn_index "
        "block_index snippet_at snippet name blocks first_ts last_ts day",
    ),
    "prompts.detail": (
        "all_nodes requested_node requested_session prompt_ts open_end",
        "text prompt_file project_path input_tokens output_tokens cache_read_tokens cache_creation_tokens "
        "reply_ms cost_usd calls subagent_calls tool_calls",
    ),
    "prompts.turns": (
        "all_nodes requested_node requested_session requested_agent before_ts",
        "ts text tools model input_tokens output_tokens cache_read_tokens cache_creation_tokens cost_usd subagent_calls reply_ms",
    ),
    "tools.detail": (
        f"{_TIME} requested_session requested_agent requested_tool_name query_mode restrict_sessions session_keys real_calls inclusive_end "
        "requested_skill restrict_tools requested_tools requested_detail after_row",
        f"{_BOARD_ID} row_type total failed_total ts tool tool_name target project_path duration_ms is_error confirm input_bytes output_bytes result_summary exit_code "
        "detail_kind detail",
    ),
    "requests.errors": (
        f"{_TIME} requested_session requested_agent requested_model requested_error restrict_error restrict_sessions session_keys "
        "after_row",
        f"{_BOARD_ID} ts error_type http_status",
    ),
    "tools.totals": (
        "all_nodes requested_node requested_session requested_agent",
        "tool_name calls failures timed timed_duration p50_duration p95_duration max_duration input_bytes input_count output_bytes output_count max_output_bytes total_duration last_ts details",
    ),
    "sessions.commits": (f"{_SCOPE} requested_session after_row", "sha author_name author_email ts subject"),
    "memory.changes": (
        f"{_SCOPE} requested_session requested_agent after_row",
        "node_id ts key path mechanism operation tool tool_name agent_id actor prompt_id turn_index lines_added "
        "lines_removed before_hash after_hash before_bytes after_bytes before_source after_source source_event_id "
        "source_event_kind",
    ),
    "memory.versions": (
        "all_nodes requested_node requested_path after_row",
        "node_id ts origin session_id agent_id actor operation content_hash size_bytes before_hash before_source "
        "after_source lines_added lines_removed source_event_id state",
    ),
    "memory.diff": ("all_nodes requested_node keep_text first_hash second_hash", "side hash content size_bytes"),
    "memory.recalls": (
        f"{_SCOPE} requested_session after_row",
        "node_id ts key agent_id tool trigger path content_hash tool_call_id prompt_id turn_index detail",
    ),
    "checkpoints.session": (
        f"{_SCOPE} requested_session after_row",
        "node_id ts key kind agent_id tool trigger checkpoint_no message_id files_count lines_added lines_removed "
        "before_tokens after_tokens dropped_messages dropped_tokens cumulative_dropped_tokens preserved_messages path "
        "tool_call_id prompt_id turn_index detail summary_kind summary_seq summary_title summary summary_hash "
        "summary_bytes",
    ),
    "sessions.config": (
        f"{_SCOPE} requested_session after_row",
        "node_id ts key kind agent_id tool source setting previous_value new_value previous_effort new_effort "
        "turn_index prompt_id detail",
    ),
    "checkpoints.files": (
        "all_nodes requested_node requested_session requested_message after_row",
        "node_id path ts origin mechanism version state blob_hash size_bytes lines lines_added lines_removed",
    ),
    "sessions.commit_counts": ("all_nodes requested_node session_keys", "node_id session_id count"),
    "sessions.detail_counts": (
        "all_nodes requested_node requested_session requested_agent",
        "turns tool_failures request_errors changed_files lines_added lines_removed",
    ),
    "skills.agents": ("all_nodes requested_node requested_session requested_agent", "name uses agents started_by first_ts last_ts"),
    "skills.detail": (
        f"{_TIME} requested_skill requested_tools restrict_tools query_mode session_keys after_row",
        f"{_BOARD_ID} row_type ts tool project_path trigger uses agents total first_ts last_ts projects",
    ),
    "board.activity_facts": ("all_nodes requested_node", "tool fact"),
    "board.history_start": ("all_nodes requested_node", "first_ts sessions"),
    "board.sources": ("all_nodes requested_node", "tool source last_ts"),
    "index.stored_sessions": ("all_nodes requested_node after_row",
                              "node_id session_id tool source project_path started_at last_activity_at"),
    "index.disk_sessions": ("all_nodes requested_node seen_since after_row",
                            "node_id tool session_id files size_bytes bytes_read complete reading waiting outside_window "
                            "newest oldest indexed_at sample_file"),
    "index.snapshot": ("all_nodes requested_node", "node_id computed_at text"),
    "nodes.status": ("all_nodes requested_node", "node_id reported_at text"),
    # Fleet updates (remote_update.py): a node's poll for its next request, and the newest requests with their results.
    "update.poll": ("requested_node after_at", "request_id target_commit branch requested_by requested_at targets"),
    "update.status": (
        "requested_request request_limit",
        "row_type request_id node_id target_commit branch requested_by requested_at targets status commit_before "
        "commit_after message ts",
    ),
    "prompts.files": (f"{_TIME} restrict_sessions session_keys", "node_id session_id path project_path uses last_ts"),
    "requests.calls": (
        f"{_SCOPE} requested_session after_row",
        "node_id session_id ts model input_tokens output_tokens duration_ms is_error error_type http_status finish_reason",
    ),
    "requests.records": (
        f"{_SCOPE} requested_session",
        "row_type model calls errors times timed",
    ),
    "sequence.flow": (f"{_TIME} requested_session keep_text text_floor after_row", "row_type values"),
    "sequence.flow_bounds": (f"{_TIME} requested_session segment_bounds page_rows", "stamps page_lo page_stamp older last_turn"),
    "sequence.flow_counts": (f"{_TIME} requested_session chunk_rows", "turns requests cuts"),
    "sequence.event_log": (f"{_TIME} requested_session requested_tool requested_pid requested_kinds",
                           "ts tool kind detail session_id pid"),
    "sequence.pid_sessions": (f"{_TIME} requested_pid", "node_id session_id"),
    "sequence.skills": (f"{_TIME} requested_session after_row", "row_type values"),
    "sequence.evidence": (
        f"{_TIME} requested_session keep_text text_floor evidence_filters search_terms context_group "
        "page_offset include_detail include_spans", "data",
    ),
    "sequence.evidence_counts": ("all_nodes requested_node requested_session", "step_kind steps calls"),
    "sequence.otel": (f"{_TIME} requested_session after_row", "row_type values"),
    "sequence.context": (f"{_TIME} requested_session requested_agent after_row", "row_type values"),
    "files.changes": (
        f"{_TIME} requested_session session_keys restrict_sessions requested_paths after_row",
        "node_id path project_path session_id edits sessions added removed last_ts tool",
    ),
    "files.inventory": (
        f"{_TIME} requested_tool requested_path requested_paths inventory_mode project_path_key fold_project after_row",
        "node_id path tool category scope size_bytes tokens lines mtime meta last_changed",
    ),
    "files.session_inventory": ("all_nodes requested_node requested_tool requested_path", "path tool category scope meta"),
    "files.artifacts": (
        f"{_TIME} session_keys counts_only after_row", "row_type node_id session_id values",
    ),
    "files.recorded": (f"{_TIME} requested_paths", "found"),
    "files.loaded": (f"{_TIME} requested_paths", "node_id path sessions tools last_ts"),
    "files.detail": (
        f"{_TIME} requested_path keep_text edit_limit",
        "row_type node_id ts session_id detail source_event_id input content found_blob",
    ),
    "files.recent_writes": (f"{_TIME}", "ts session_id tool tool_name path"),
    "context.daily": (
        f"{_TIME} calendar_starts calendar_days requested_tools restrict_tools",
        "node_id day model tool calls input output cache_read cache_write stored ri ro rcr rcw unknown last_ts",
    ),
    "context.growth": (f"{_TIME} growth_points calendar_bins", "node_id ts mem_tokens memory_entries"),
    "context.telemetry": (f"{_TIME}", "node_id ts tool source confidence"),
    "insights.pause_tax": (
        _TIME,
        "row_type tool bucket node_id session_id project_name requests input_tokens cache_read_tokens cache_creation_tokens "
        "priced cost_usd reached cause tool_name program program_kind p50_call_s max_call_s first_ts last_ts computed_at split_key repo",
    ),
    "insights.context_carry": (
        _TIME,
        "row_type tool tool_name node_id session_id calls reported output_bytes later_requests carried_bytes first_ts "
        "last_ts computed_at split_key repo",
    ),
    "insights.subagents": (
        _TIME,
        "row_type tool subagent node_id session_id requests priced cost_usd main_cost agents first_ts last_ts computed_at "
        "split_key repo",
    ),
    "insights.after_failure": (
        _TIME,
        "row_type tool outcome node_id session_id calls failures last_failures streaks streak_calls longest first_ts "
        "last_ts computed_at split_key repo identical_failed identical_succeeded changed_failed changed_succeeded other_tool",
    ),
    "insights.rereads": (
        _TIME,
        "row_type tool node_id session_id files reads repeat_reads files_5plus most_reads sized repeat_bytes unmatched "
        "all_reads first_ts last_ts computed_at split_key repo",
    ),
    "insights.time_split": (
        _TIME,
        "row_type tool group program node_id session_id requests calls timed duration_ms overlong overlong_ms "
        "thinking_reported thinking_ms reasoning_reported reasoning_tokens reasoning_output_tokens p50_ms p95_ms failures "
        "tool_ms model_ms first_ts last_ts computed_at split_key repo",
    ),
    "insights.context_weight": (
        _TIME,
        "row_type tool bucket node_id session_id requests priced cost_usd reported p50_context p90_context small small_priced "
        "small_cost first_ts last_ts computed_at split_key repo",
    ),
    "insights.orientation": (
        _TIME,
        "row_type project_path tools tool node_id session_id sessions edited no_project p50_requests p50_cost priced "
        "before_cost never never_requests never_priced never_cost requests before_priced first_ts last_ts computed_at split_key repo",
    ),
    "insights.fixed_context": (
        _TIME,
        "row_type tool kind name file node_id session_id sessions p50_tokens p90_tokens sum_tokens p50_items p50_skills "
        "estimated listed used uses unused_tokens triggers loads avg_tokens max_tokens tokens skills first_ts last_ts computed_at split_key repo",
    ),
    "insights.problem_sessions": (
        _TIME,
        "row_type tool signal other node_id session_id sessions priced cost_usd flagged multi all_priced all_cost_usd "
        "all_sessions tools project_name signals names first_ts last_ts computed_at split_key repo",
    ),
    "insights.work_per_instruction": (
        _TIME,
        "row_type tool bin_ts node_id session_id sessions instructions calls delegated one_instruction longest p50_longest "
        "p90_longest mean_longest multi_sessions p50_multi p90_multi mean_multi turns_answered waits queued p50_wait_s over_5m "
        "resumed no_stop active prompted scripted store_only start_unread no_calls unread first_ts last_ts bin_unit "
        "prompts_from computed_at split_key repo",
    ),
    "insights.verified_commits": (
        _TIME,
        "row_type tool node_id session_id commits passed unreported failed changed_after never_tested no_change unknown_change "
        "not_recorded by_subagent own_unseen commit_sessions top_session_commits edit_sessions untested_sessions commands "
        "commands_with_text test_runs test_results remote_commits edits_no_file sessions_no_text sessions_edits_unrecorded "
        "untested last_commit first_ts last_ts computed_at split_key repo",
    ),
    "insights.model_report": (
        _TIME,
        "row_type tool model effort requests priced cost_usd cache_reported input_tokens cache_read_tokens "
        "cache_creation_tokens unsplit_prompt_tokens output_tokens thinking_reported p50_thinking_ms reasoning_reported "
        "reasoning_tokens sessions recorded_sessions calls failures refused exit_unknown call_sessions first_ts last_ts "
        "no_model effort_reported unattributed call_only_sessions store_calls store_sessions unsplit_calls "
        "unsplit_sessions recorded_calls tool_name detail_kind detail node_id session_id models computed_at split_key repo",
    ),
    "insights.session_names": ("all_nodes requested_node session_keys", "node_id session_id title git_branch project_path"),
    "insights.repo_rank": (_TIME, "row_type repo name rank cost_usd requests sessions repos first_ts last_ts computed_at"),
    "insights.tool_sessions": ("all_nodes requested_node requested_tools", "session_id"),
    "insights.model_sessions": (_TIME + " requested_models", "session_id"),
    "insights.repositories": (
        f"{_TIME} restrict_tools requested_tools requested_models step",
        "row_type repo projects nodes sessions scripted person cost_usd priced requests unpriced agent_s timed_sessions calls "
        "failed test_runs writes files lines_added lines_removed lines_unknown commits commit_sessions idle_sessions repository "
        "prompts prompt_tokens p50_prompt_tokens max_prompt_tokens cut_prompts "
        "models node_id session_id tool started_at bin_start first_ts last_ts computed_at",
    ),
    "insights.durations": (
        f"{_TIME} restrict_tools requested_tools requested_models",
        "row_type repo sessions agent_s timed wait_s waits model_ms tool_ms requests calls p50_agent_s p90_agent_s max_agent_s "
        "walled p50_wall_s p90_wall_s max_wall_s changed p50_first_change_s p90_first_change_s repository program name total_ms "
        "p50_ms p95_ms failed repo_ms model node_id session_id tool wall_s first_change_s first_ts last_ts computed_at split_key",
    ),
    "insights.changes": (
        f"{_TIME} restrict_tools requested_tools requested_models step",
        "row_type repo sessions change_sessions commit_sessions uncommitted_sessions cost_usd priced agent_s repository writes "
        "committed_writes lines_added lines_removed lines_unknown files reworked source tests docs config memory other commits "
        "commit_days path file_kind most_in_session node_id session_id tool bin_start first_ts last_ts computed_at split_key",
    ),
    "insights.flows": (
        _TIME,
        "row_type from_step to_step calls pair loops sessions seconds rounds tool test_runs unflagged_tests outcome last_step "
        "path project_name node_id session_id committed changed no_change priced cost_usd no_change_cost tools loop_calls "
        "first_ts last_ts computed_at split_key repo repo_parts",
    ),
    "insights.skills": (
        _TIME,
        "row_type name uses sessions projects with_turn after_edit after_test after_commit tools turns turn_tokens "
        "priced cost_usd tool list_tokens listed unused unused_tokens skills project_name top_skill skill_names node_id "
        "session_id first_ts last_ts computed_at split_key repo",
    ),
    "insights.mcp": (
        _TIME,
        "row_type server server_tool calls sessions projects failures timed p50_ms p95_ms sum_ms output_bytes "
        "sized tools server_tools carried_bytes called_sessions list_tokens unused_tokens listed_tools tool "
        "project_name servers node_id session_id mcp_calls first_ts last_ts computed_at split_key repo",
    ),
    "insights.kql": (
        _TIME,
        "row_type tool runs unrecognised mcp cli script with_text sessions failures changes large sum_ms "
        "output_bytes large_bytes snippet first_ts last_ts run_kind verb failure cluster database shape_key "
        "project_name node_id session_id fact_key ts route text computed_at split_key repo",
    ),
    "tools.mcp": (
        f"{_TIME} restrict_sessions session_keys restrict_tools requested_tools",
        "row_type tool_name calls failures sessions session_set builtin_sessions timed total_ms output_bytes output_count "
        "first_ts last_ts hist tool_names named_server details",
    ),
    "tools.mcp_detail": (
        f"{_WINDOW} restrict_sessions session_keys restrict_tools requested_tools requested_tool_names",
        "row_type g node_id session_id agent_id tool_name ts calls failures total_ms output_bytes first_ts last_ts tool_list "
        "result_summary",
    ),
    "sessions.convergence": (
        f"{_TIME} restrict_sessions session_keys restrict_tools requested_tools",
        "node_id session_id tool project_path model requests tokens output_tokens cost_usd first_ts last_ts calls errors "
        "repeats retries failed_retries edits accepted commits last_change top_rep top_rep_calls top_rep_first top_rep_last "
        "top_rep_label top_file top_file_edits longest_dry dry_start dry_end tokens_late out_early out_late files_new "
        "files_new_late compactions tail_dry rank_hint",
    ),
    "sessions.convergence_turns": (
        f"{_TIME} requested_session strip_bins",
        "row_type node_id requests tokens repeats retries edits accepted commits tail_dry longest_dry dry_start dry_end "
        "tokens_late out_early out_late files_new files_new_late rn output_tokens calls errors first_rn last_rn sig n reps "
        "failed tool_name label rns file ts before_tokens after_tokens",
    ),
    "sessions.search": (
        f"{_TIME} restrict_tools requested_tools search_text moving_sessions page_offset page_size live_sessions "
        "requested_project requested_model requested_status requested_name_source errors_only min_tokens min_cost "
        "sort_key ascending now_ts idle_window end_grace observed_ends model_prices",
        "row_type total node_id session_id data",
    ),
}
_PARAMETER_TYPES = {
    "after_at": float,
    "request_limit": int,
    "null_timestamp": bool,
    "include_unreported": bool,
    "ascending": bool,
    "all_nodes": bool,
    "without_requests": bool,
    "fold_project": bool,
    "restrict_tools": bool,
    "restrict_sessions": bool,
    "preview": bool,
    "real_calls": bool,
    "inclusive_end": bool,
    "restrict_error": bool,
    "extended": bool,
    "raw_session": bool,
    "keep_text": bool,
    "include_detail": bool,
    "include_spans": bool,
    "calendar_bins": bool,
    "counts_only": bool,
    "errors_only": bool,
    "since": float,
    "until": float,
    "seen_since": float,
    "step": float,
    "min_cost": float,
    "now_ts": float,
    "idle_window": float,
    "end_grace": float,
    "text_floor": float,
    "prompt_ts": float,
    "call_ts": float,
    "open_end": float,
    "before_ts": float,
    "node_limit": int,
    "session_limit": int,
    "grid": int,
    "min_tokens": int,
    "growth_points": int,
    "edit_limit": int,
    "page_size": int,
    "page_rows": int,
    "strip_bins": int,
    "chunk_rows": int,
    "requested_pid": int,
    "requested_kinds": list,
    "requested_models": list,
    "requested_tools": list,
    "session_keys": list,
    "requested_paths": list,
    "requested_tool_names": list,
    "requested_detail": list,
    "moving_sessions": list,
    "live_sessions": list,
    "observed_ends": list,
    "search_terms": list,
    "search_phrases": list,
    "calendar_days": list,
    "pids": tuple,
    PROJECT_PARAMETER: list,
    TOOLS_PARAMETER: list,
    MODELS_PARAMETER: list,
    SESSIONS_PARAMETER: list,
}
_MAX_ROWS = 20_000
# Each page of these views runs the whole query again, so one large page costs much less
# than many small ones.
_VIEW_MAX_ROWS = {"tools.activity_rows": 100_000, "totals.keep": 400_000}
# The answer of each Insights view is reused by the route that reads it (dashboard/reused_answers.py), so the views
# themselves are not cached here. The reads every card of one screen shares (the repository order, the sessions the
# filters choose, the names of listed sessions) are kept no longer than a card's answer stays fresh (45 s), so a
# card's answer is never older than its generated_at by more than that.
_INSIGHT_TTL_S = 45.0
# The Insights screen asks for every card at once. Run together the cards starve a small cluster and time out, so at
# most this many run at a time; the others wait their turn (the wait is not part of a query's own time limit).
_INSIGHT_CONCURRENCY = 2


class _Turns:
    """Turns for the Insights reads: at most `limit` run, and of those waiting the cheapest goes first, so most of the
    screen is filled before its slowest card starts."""

    def __init__(self, limit: int) -> None:
        self._changed = threading.Condition()
        self._free = limit
        self._waiting: list[tuple[float, int]] = []
        self._arrivals = 0

    @property
    def free(self) -> int:
        return self._free

    @property
    def waiting(self) -> int:
        return len(self._waiting)

    @contextmanager
    def turn(self, cost: float):
        with self._changed:
            self._arrivals += 1
            mine = (cost, self._arrivals)
            self._waiting.append(mine)
            while not (self._free and min(self._waiting) == mine):
                self._changed.wait()
            self._waiting.remove(mine)
            self._free -= 1
            self._changed.notify_all()
        try:
            yield
        finally:
            with self._changed:
                self._free += 1
                self._changed.notify_all()
_CACHE_TTL_S = {
    "health.totals": 300.0, "health.series": 30.0, "health.flows": 30.0, "nodes.reports": 5.0, "nodes.status": 5.0,
    # One order of repositories for the whole Insights screen: every card's answer reads it, so it is read once.
    "insights.repo_rank": _INSIGHT_TTL_S,
    # The sessions the coding tool and model filters choose, read once for the cards of a screen (session_scope.py).
    "insights.tool_sessions": _INSIGHT_TTL_S,
    "insights.model_sessions": _INSIGHT_TTL_S,
    # The names of the sessions a card answer lists, read once per answer (insights.session_names()).
    "insights.session_names": _INSIGHT_TTL_S,
    # Every request with a repository in the project filter resolves it from this list: one read serves a page load.
    "projects.catalog": 15.0,
}
_NODE_STALE_MAX_S = 300.0
_FAILURE_COOLDOWN_S = 5.0
_CACHE_SIZE = 64
# These views had lower measured peaks with reduced fanout; other reads keep the service default.
_LOW_FANOUT_VIEWS = {"health.totals", "nodes.reports", "tools.activity_rows"}
_PAGED_VIEWS = {
    "files.artifacts", "files.changes", "files.inventory", "prompts.page", "requests.calls", "requests.errors", "requests.long", "sequence.context",
    "sequence.flow", "sequence.otel",
    "sequence.skills", "sessions.commits", "skills.detail", "skills.window", "tools.activity_rows", "tools.detail",
    "memory.changes", "memory.versions", "memory.recalls", "checkpoints.session", "checkpoints.files", "sessions.config",
    "index.stored_sessions", "index.disk_sessions", "thinking.session",
    *(view for view, (names, _fields) in _INVESTIGATION_VIEWS.items() if "after_row" in names.split()),
}


@dataclass
class _CachedRead:
    result: ReadResult | None = None
    saved_at: float = 0.0
    error: str | None = None
    retry_at: float = 0.0


def _parameter(name: str, value: Any) -> str:
    if name == "tag_filter" and isinstance(value, (tuple, list)) and all(
        isinstance(item, (list, tuple)) and len(item) == 2 and all(isinstance(s, str) for s in item)
        for item in value
    ):
        return f"dynamic({json.dumps(value)})"
    if name == "page_offset" and type(value) is int and 0 <= value <= 10_000_000:
        return str(value)
    if name in ("calendar_starts", "segment_bounds") and isinstance(value, (tuple, list)) and all(
        type(item) in (float, int) and math.isfinite(item) for item in value
    ):
        return f"dynamic({json.dumps(value)})"
    if name == "model_prices" and isinstance(value, Mapping) and all(
        isinstance(k, str) and isinstance(v, (list, tuple)) and len(v) == 4
        and all(type(x) in (float, int) and math.isfinite(x) for x in v)
        for k, v in value.items()
    ):
        return f"dynamic({json.dumps(dict(value))})"
    if name == "evidence_filters" and isinstance(value, Mapping) and all(
        isinstance(k, str) and isinstance(v, str) for k, v in value.items()
    ):
        return f"dynamic({json.dumps(dict(value))})"
    if name == "spans":
        if isinstance(value, (tuple, list)) and all(
            isinstance(item, (tuple, list)) and len(item) == 5 and
            all(isinstance(s, str) for s in item[:3]) and
            all(type(t) in (float, int) and math.isfinite(t) for t in item[3:])
            for item in value
        ):
            return f"dynamic({json.dumps(value)})"
        raise ValueError("spans must contain a node, session, agent and two finite timestamps")
    if name == "intervals":
        if isinstance(value, (tuple, list)) and all(
            isinstance(item, (tuple, list)) and len(item) == 4 and
            all(isinstance(s, str) for s in item[:2]) and
            all(type(t) in (float, int) and math.isfinite(t) for t in item[2:])
            for item in value
        ):
            return f"dynamic({json.dumps(value)})"
        raise ValueError("intervals must contain a node, session and two finite timestamps")
    expected = _PARAMETER_TYPES.get(name, str)
    if expected is float and type(value) in (float, int) and math.isfinite(value):
        return str(float(value))
    if expected is int and type(value) is int and 1 <= value < 2**63:
        return str(value)
    if expected is bool and type(value) is bool:
        return "true" if value else "false"
    if expected is list and isinstance(value, (list, tuple)) and all(isinstance(item, str) for item in value):
        return f"dynamic({json.dumps(value)})"
    if expected is tuple and isinstance(value, (list, tuple)) and all(type(item) is int for item in value):
        return f"dynamic({json.dumps(value)})"
    if expected is str and isinstance(value, str):
        return value
    raise ValueError(f"{name} must be a valid {expected.__name__} parameter")


@lru_cache
def _view_text(view: str) -> str:
    """The view's file as it is: it calls the shared functions (view_functions.py) without defining them."""
    return files(__package__).joinpath("queries", view + ".kql").read_text(encoding="utf-8").strip()


@lru_cache
def _scoped_text(view: str, scope: tuple[bool, ...]) -> str:
    projects, tools, models, sessions = scope
    return restricted_query(_view_text(view), projects=projects, tools=tools, models=models, sessions=sessions)


@lru_cache
def _query(view: str) -> str:
    """The text the reader sends for *view*: its file with the shared functions it calls."""
    return with_functions(_view_text(view))


@lru_cache
def _restricted(view: str, scope: tuple[bool, ...] = (True, False, False, False)) -> str:
    """The view's text run on the rows it is restricted to. *scope*: by projects, by coding tools, by models (both
    computed in the query), by sessions passed by id."""
    return with_functions(_scoped_text(view, scope))


# Tables keyed by session, or kept without tombstones: rows of chosen sessions may be taken before versions are
# reduced (docs/storage-schema.md). ``sessions`` is not one: a session is also found by a part of its id.
_SESSION_KEYED_TABLES = (
    "agents", "agents_text", "context_events", "session_commits", "session_context_items", "session_digests",
    "session_loaded_files", "session_usage",
)
_SESSION_VIEWS = (
    "board.agent_states", "board.agents", "files.changes", "memory.changes", "prompts.agent_title", "prompts.series",
    "prompts.titles", "prompts.turns",
    "requests.cells", "requests.ended", "requests.errors", "requests.models", "sequence.context", "sequence.otel",
    "sessions.detail_counts",
    "skills.agents", "tools.activity", "tools.activity_rows", "tools.agent_totals", "tools.confirm_counts",
    "tools.detail", "tools.totals", "usage.sessions",
)
# A read_many bundle reduces its current views once when at least this many of its views reduce them (read_many).
_REDUCE_ONCE_FROM = 3
# Per table, the views whose every read of it, given a session (requested_session or session_keys), is of that
# session's rows only: ``read_many`` reads it once for them. Any other view reads the table itself.
_READS_ONLY_ITS_SESSIONS: dict[str, frozenset[str]] = {
    **{f"{table}_current": frozenset(_SESSION_VIEWS)
       for table in ("requests", "tool_invocations", "session_prompts", "skill_uses", "file_write_events")},
    "tool_invocations_text": frozenset({"board.agents", "tools.activity_rows", "tools.detail"}),
    "agents": frozenset({"board.agent_states", "board.agents", "skills.agents"}),
    "agents_text": frozenset({"board.agents"}),
    "context_events": frozenset({"checkpoints.session", "sequence.context", "sessions.config"}),
    "session_context_items": frozenset({"sequence.context"}),
    "session_loaded_files": frozenset({"sequence.context"}),
    "session_digests": frozenset({"checkpoints.session"}),
    "session_usage": frozenset({"usage.sessions"}),
    "session_commits": frozenset({"sessions.commit_counts", "sessions.commits"}),
}

# The first start and the last end of a read_many bundle's sessions (null when a session has no row, no start or has
# not ended): its current views are read for those hours only.
_SESSION_LIVES = (
    "let aictl_lives = sessions | where session_id in (aictl_sessions)"
    " | summarize arg_max(_v, started_at, ended_at, last_activity_at) by ['project'], node_id, session_id;",
    "let aictl_first_at = toscalar(aictl_lives | summarize iff(dcount(session_id) < array_length(aictl_sessions)"
    " or countif(isnull(started_at)) > 0, datetime(null), min(started_at)));",
    "let aictl_last_at = toscalar(aictl_lives | summarize iff(dcount(session_id) < array_length(aictl_sessions)"
    " or countif(isnull(ended_at)) > 0, datetime(null), max(max_of(ended_at, coalesce(last_activity_at, ended_at)))));",
)
_DECLARE = re.compile(r"declare\s+query_parameters\s*\((.*?)\)\s*;", re.S)


def _top_level_split(text: str) -> list[str]:
    """*text* split at the commas outside brackets and strings."""
    parts, depth, current, quote = [], 0, "", ""
    for ch in text:
        if quote:
            quote = "" if ch == quote else quote
        elif ch in "'\"":
            quote = ch
        elif ch in "([{":
            depth += 1
        elif ch in ")]}":
            depth -= 1
        elif ch == "," and depth == 0:
            parts.append(current)
            current = ""
            continue
        current += ch
    return [*parts, current]


def _read_result(view: str, table: Any, limit: int) -> ReadResult:
    """A result table as rows: reals that are not finite are None, at most *limit* rows, and the page cursor of a
    paged view taken off its rows."""
    names = tuple(c.column_name for c in table.columns)
    real = {c.column_name for c in table.columns if c.column_type == "real"}
    rows = [
        {name: None if name in real and (value == "NaN" or isinstance(value, float) and not math.isfinite(value))
         else value for name, value in zip(names, row, strict=True)}
        for row in islice(table, limit + 1)
    ]
    more = len(rows) > limit
    page = rows[:limit]
    cursors = tuple(row.pop("_page_cursor", None) for row in page) if view in _PAGED_VIEWS else ()
    cursor = cursors[-1] if cursors else None
    return ReadResult(page, truncated=more, next_page=cursor if more else None, cursors=cursors)


class KustoReader:
    def __init__(self, client: Any, database: str, *, settings=None) -> None:
        from ...health import ObservedKustoClient
        from .query_cpu import QueryCpuStats

        self._client = client
        # The daemon client also sees live polling queries. Count each attempt once.
        self._observed = isinstance(client, ObservedKustoClient)
        self._query_cpu = client.query_cpu if self._observed else QueryCpuStats()
        self._database = database
        self._settings = settings
        self._lock = threading.Lock()
        self._cache: OrderedDict[tuple, _CachedRead] = OrderedDict()
        self._inflight: dict[tuple, Future[ReadResult]] = {}
        self._insight_turns = _Turns(_INSIGHT_CONCURRENCY)
        self._queries = 0
        self._failures = 0
        self._last_latency_ms: float | None = None
        self._error: str | None = None
        # Per view: queries, failures, total ms, slowest ms, rows returned, CPU ticks the cluster reported.
        self._view_timings: dict[str, list] = {}

    def view_timings(self) -> list[dict[str, Any]]:
        """What each view cost since the daemon started, the most expensive first.

        Cached answers are not counted: these are the queries that reached the cluster.
        """
        with self._lock:
            timings = {view: list(values) for view, values in self._view_timings.items()}
        return sorted(
            (
                {
                    "view": view, "queries": queries, "failures": failures,
                    "total_ms": round(total, 1), "avg_ms": round(total / queries, 1), "max_ms": round(slowest, 1),
                    "rows": rows, "cluster_cpu_s": round(ticks / 10_000_000, 3),
                }
                for view, (queries, failures, total, slowest, rows, ticks) in timings.items()
            ),
            key=lambda row: -row["total_ms"],
        )

    def connection_info(self):
        if self._settings is not None:
            return self._settings
        from ...kusto import kusto_settings
        from .client import KustoClientFactory

        # A replay reader must not inherit the daemon's destination.
        with KustoClientFactory._lock:
            if not any(self._client is client for client in KustoClientFactory._clients.values()):
                return None
        settings = kusto_settings()
        if settings is not None and settings.database == self._database:
            return settings
        return None

    def health_metadata(self):
        from .health_metadata import HealthMetadata

        settings = self.connection_info()
        return HealthMetadata.initialized(settings) if settings is not None else None

    def cluster_resources(self, previous):
        from .health_metrics import read_cluster_metrics

        return read_cluster_metrics(self.connection_info(), previous)

    def live_feed(self):
        from .live_reader import shared_reader

        settings = self.connection_info()
        return shared_reader(settings) if settings is not None else None

    def transport_diagnostics(self, writer):
        from .ingest import INLINE_MAX_BYTES, QUEUED_MAX_BYTES, QUEUED_PENDING_ROWS, STREAMING_MAX_BYTES
        from .otel_sink import LINGER_S, MAX_PENDING_BYTES

        return {
            "reads": getattr(self._client, "reads", None),
            "commands": getattr(self._client, "commands", None),
            "query_cpu": self._query_cpu.snapshot(),
            "ingester": getattr(writer, "_ingester", None),
            "client_limits": {
                "inline_max_bytes": INLINE_MAX_BYTES,
                "streaming_max_bytes": STREAMING_MAX_BYTES,
                "queued_max_bytes": QUEUED_MAX_BYTES,
                "queued_pending_rows": QUEUED_PENDING_ROWS,
                "otel_linger_s": LINGER_S,
                "otel_max_pending_bytes": MAX_PENDING_BYTES,
            },
        }

    def capabilities(self) -> dict[str, Any]:
        return {
            "views": {name: {"fields": fields.split()} for name, (_, fields) in _VIEWS.items()},
            "topics": [],
            "detail_routes": [],
            "change_feed": False,
            "query_languages": ["kql"],
        }

    @staticmethod
    def _bound(view: str, params: Mapping[str, Any]) -> tuple[dict[str, str], int, tuple[bool, ...] | bool]:
        """The query parameters of one read of *view*, its row limit, and the scope its text is restricted to."""
        if view not in _VIEWS:
            raise UnknownViewError(f"Unknown Kusto view {view!r}")
        names, _ = _VIEWS[view]
        allowed = names.split()
        # Any view can be read for chosen projects only (project_scope.py); None reads every project.
        if params.get(PROJECT_PARAMETER, ()) is None:
            params = {key: value for key, value in params.items() if key != PROJECT_PARAMETER}
        # Any view can be read for the sessions of chosen coding tools and models only (session_scope.py); None
        # chooses every one, an empty list none.
        params = {key: value for key, value in params.items() if key not in SCOPE_PARAMETERS or value is not None}
        if unexpected := params.keys() - {*allowed, "limit", PROJECT_PARAMETER, *SCOPE_PARAMETERS}:
            raise ValueError(f"{view}: unexpected parameters: {', '.join(sorted(unexpected))}")
        limit = params.get("limit", 100)
        most = _VIEW_MAX_ROWS.get(view, _MAX_ROWS)
        if type(limit) is not int or not 1 <= limit <= most:
            raise ValueError(f"{view}: limit must be an integer from 1 to {most}")
        bound = {key: _parameter(key, value) for key, value in params.items() if key != "limit"}
        bound["row_limit"] = str(limit + 1)
        scope = (PROJECT_PARAMETER in bound, TOOLS_PARAMETER in bound, MODELS_PARAMETER in bound, SESSIONS_PARAMETER in bound)
        return bound, limit, scope if any(scope) else False

    def read_many(self, parts: list[tuple[str, Mapping[str, Any]]], sessions: Iterable[str]) -> list[ReadResult]:
        """The answers of several reads of the same sessions, in one query: what ``read`` returns for each part.

        Each view's text runs as it is, as a function of its own parameters, but the current views it reads
        (``requests_current``, ...) are the rows of *sessions* only, read once for all parts and kept
        (``materialize``). A tombstone carries the session (docs/storage-schema.md), and every part reads only
        rows of *sessions*, so each part sees every version of every key it reads. Raises StoreError when the
        query fails; the caller then reads the parts one by one."""
        from azure.kusto.data import ClientRequestProperties

        from .current import CURRENT_READ_MARGIN, CURRENT_TABLES, HOUR, logical

        sessions = sorted(set(sessions))
        if not parts or not sessions:
            raise ValueError("read_many needs parts and the sessions they read")
        props = ClientRequestProperties()
        props.set_option(ClientRequestProperties.request_timeout_option_name, QUERY_TIMEOUT)
        props.set_option("request_readonly", True)
        props.set_option("request_readonly_hardline", True)
        props.set_option("deferpartialqueryfailures", False)
        props.set_parameter("aictl_sessions", _parameter("session_keys", sessions))
        declared = ["aictl_sessions:dynamic"]
        # One function per view text (a view read twice with other parameters is planned once), one call per part.
        functions: dict[str, tuple[int, str, str, str]] = {}
        calls, limits = [], []
        for i, (view, params) in enumerate(parts):
            bound, limit, restricted = self._bound(view, params)
            text = _scoped_text(view, restricted) if restricted else _view_text(view)
            head = _DECLARE.search(text)
            if head is None:
                raise ValueError(f"{view}: no query_parameters declaration")
            items = [item.strip() for item in _top_level_split(head.group(1)) if item.strip()]
            names = [item.split(":", 1)[0].strip() for item in items]
            types = [item.split(":", 1)[1].split("=", 1)[0].strip() for item in items]
            declared += [f"aictl_p{i}_{item}" for item in items]
            for key, value in bound.items():
                props.set_parameter(f"aictl_p{i}_{key}", value)
            if text not in functions:
                signature = ", ".join(f"{name}:{kind}" for name, kind in zip(names, types, strict=True))
                functions[text] = (len(functions), view, signature, text[: head.start()] + text[head.end():])
            calls.append(f"aictl_view{functions[text][0]}({', '.join(f'aictl_p{i}_{name}' for name in names)});")
            limits.append(limit)
        shared: list[tuple[str, str]] = []
        current = {logical(table) for table in CURRENT_TABLES}
        # A current view is read for the hours of the sessions' lives only (as the views' session_hours does): from the
        # hour the first started to the time the last ended, open where a session's row does not say.
        sources = [(logical(table), f"{logical(table)} | where session_id in (aictl_sessions)"
                    f" | where isnull(aictl_first_at) or {HOUR} >= bin(aictl_first_at, 1h) - {CURRENT_READ_MARGIN}"
                    f" | where isnull(aictl_last_at) or {HOUR} <= aictl_last_at + {CURRENT_READ_MARGIN}")
                   for table in sorted(CURRENT_TABLES)]
        sources += [(table, f"{table} | where session_id in (aictl_sessions)") for table in _SESSION_KEYED_TABLES]
        # The retained text of the sessions' calls: a text row is the text of the call with its key.
        sources.append(("tool_invocations_text",
                        "tool_invocations_text | where dedup_key in ((aictl_tool_invocations_current | distinct dedup_key))"))
        bodies = {key: body for key, (_j, _view, _signature, body) in functions.items()}
        for table, source in sources:
            # A table read as a source: after "(", "=", ",", ";" or "union", and before "|", ";" or ")".
            pattern = re.compile(rf"(?:(?<=[(=,;])|(?<=\bunion)|^)(\s*){table}(?=\s*[|;)])", re.M)
            uses = [key for key, (_j, view, _signature, body) in functions.items()
                    if view in _READS_ONLY_ITS_SESSIONS.get(table, ()) and pattern.search(body)]
            if not uses or ("aictl_tool_invocations_current" in source
                            and not any(name == "tool_invocations_current" for name, _source in shared)):
                continue
            shared.append((table, source))
            for key in uses:
                bodies[key] = pattern.sub(rf"\g<1>aictl_{table}", bodies[key])
        # Every current view the parts read is a shared read: its rows are reduced to the current ones once, there
        # (REDUCE_ONCE), and the views' own reductions (current_rows, current_rows_around) take them as they are.
        # A part that reads a current view of its own keeps the reductions as they are written. Measured on a
        # 36,000-call session, reducing once pays from three views that reduce: the detail's overview takes 30 %
        # less cluster time, its turns (two such views) 15 % more.
        joined = "\n".join(bodies.values())
        code = _COMMENT_OR_STRING.sub(" ", f"{joined}\n{definitions(joined)}")
        reducing = sum(1 for body in bodies.values() if re.search(r"invoke\s+current_rows", body))
        once = reducing >= _REDUCE_ONCE_FROM and any(name in current for name, _source in shared) and not any(
            re.search(rf"(?<![\w.]){name}(?!\w)", code) for name in current)
        # The shared functions any part calls (view_functions.py), defined once for all of them.
        called = "\n".join(filter(None, [reduce_once() if once else "", definitions(joined, reduced=once)]))
        text = "\n".join([
            f"declare query_parameters({', '.join(declared)});",
            *([called] if called else []),
            *(_SESSION_LIVES if any(name in current for name, _source in shared) else []),
            *(f"let aictl_{name} = materialize({source}"
              f"{f' | invoke {REDUCE_ONCE}()' if once and name in current else ''});" for name, source in shared),
            *(f"let aictl_view{j} = ({signature}) {{\n{bodies[key].strip()}\n}};"
              for key, (j, _view, signature, _body) in functions.items()),
            *calls,
        ])

        def answer(response) -> tuple[list[ReadResult], int]:
            tables = response.primary_results or []
            if len(tables) != len(parts):
                raise StoreError("Kusto returned another number of result tables than the query has parts")
            results = [_read_result(view, table, limit)
                       for (view, _), table, limit in zip(parts, tables, limits, strict=True)]
            return results, sum(len(result.rows) for result in results)

        return self._run("session.bundle", lambda: text, props, answer)

    def read(self, view: str, params: Mapping[str, Any]) -> ReadResult:
        from azure.kusto.data import ClientRequestProperties

        bound, limit, restricted = self._bound(view, params)
        props = ClientRequestProperties()
        props.set_option(ClientRequestProperties.request_timeout_option_name, QUERY_TIMEOUT)
        props.set_option("request_readonly", True)
        props.set_option("request_readonly_hardline", True)
        props.set_option("deferpartialqueryfailures", False)
        if view in _LOW_FANOUT_VIEWS:
            props.set_option("query_fanout_threads_percent", 1)
        if view == "nodes.reports" or view.startswith("health.sample_"):
            props.set_option(ClientRequestProperties.request_timeout_option_name, timedelta(seconds=15))
        for key, value in bound.items():
            props.set_parameter(key, value)
        ttl = _CACHE_TTL_S.get(view)
        if ttl is None:
            with self._turn(view):
                return self._execute(view, props, limit, restricted)
        return self._cached_read(view, tuple(sorted(bound.items())), ttl, props, limit, restricted)

    def _cached_read(self, view: str, bound: tuple, ttl: float, props, limit: int,
                     restricted: tuple[bool, ...] | bool = False) -> ReadResult:
        key = (view, bound)

        def stale(entry: _CachedRead, now: float) -> ReadResult | None:
            if (view == "nodes.reports" and entry.result is not None and entry.result.rows
                    and now - entry.saved_at <= _NODE_STALE_MAX_S):
                return replace(entry.result, stale=True)
            return None

        with self._lock:
            now = time.monotonic()
            entry = self._cache.get(key)
            if entry is not None:
                self._cache.move_to_end(key)
                if entry.result is not None and entry.error is None and now - entry.saved_at < ttl:
                    return deepcopy(entry.result)
                if entry.error is not None and now < entry.retry_at:
                    fallback = stale(entry, now)
                    if fallback is not None:
                        return deepcopy(fallback)
                    raise StoreError(entry.error)
            pending = self._inflight.get(key)
            leader = pending is None
            if pending is None:
                pending = self._inflight[key] = Future()
        if not leader:
            return deepcopy(pending.result())

        entry = entry or _CachedRead()
        try:
            with self._turn(view):
                result = self._execute(view, props, limit, restricted)
        except BaseException as exc:  # noqa: BLE001 - resolve waiters even if the leader is interrupted
            now = time.monotonic()
            if isinstance(exc, StoreError):
                entry = replace(entry, error=str(exc), retry_at=now + _FAILURE_COOLDOWN_S)
                fallback = stale(entry, now)
            else:
                fallback = None
            if fallback is None:
                pending.set_exception(exc)
            else:
                pending.set_result(fallback)
        else:
            entry = _CachedRead(result=result, saved_at=time.monotonic())
            pending.set_result(result)
        finally:
            with self._lock:
                self._cache[key] = entry
                self._cache.move_to_end(key)
                while len(self._cache) > _CACHE_SIZE:
                    self._cache.popitem(last=False)
                del self._inflight[key]
        return deepcopy(pending.result())

    def _turn(self, view: str):
        """An Insights read waits for one of the screen's turns; any other read runs at once."""
        return self._insight_turns.turn(self._usual_ms(view)) if view.startswith("insights.") else nullcontext()

    def _usual_ms(self, view: str) -> float:
        """What this view has cost per query since the daemon started; 0 when it has not run yet."""
        with self._lock:
            queries, _failures, total, *_rest = self._view_timings.get(view) or (0, 0, 0.0)
        return total / queries if queries else 0.0

    def _execute(self, view: str, props, limit: int, restricted: tuple[bool, ...] | bool = False) -> ReadResult:
        def answer(response) -> tuple[ReadResult, int]:
            tables = response.primary_results
            if not tables:
                if (view in _CACHE_TTL_S or view in _PAGED_VIEWS or view.startswith("health.sample_")
                        or view.startswith("insights.")):
                    raise StoreError("Kusto returned no result table")
                return ReadResult([]), 0
            result = _read_result(view, tables[0], limit)
            return result, len(result.rows)

        return self._run(view, lambda: _restricted(view, restricted) if restricted else _query(view), props, answer)

    def _run(self, view: str, text_of, props, answer) -> Any:
        """Run one query, count it under *view* and return what *answer(response)* makes of it."""
        start = time.monotonic()
        error = None
        returned = ticks = 0
        try:
            text = text_of()

            def execute():
                props.client_request_id = f"aictl.{view};{uuid.uuid4()}"
                return self._client.execute_query(self._database, text, props)

            response = retrying(
                execute if self._observed else lambda: self._query_cpu.call(execute),
                f"read {view}",
                budget=4.0 if view == "nodes.reports" else None,
                stop=query_memory_error,
            )
            if getattr(response, "errors_count", 0):
                raise StoreError("Kusto returned an incomplete result")
            try:
                ticks = _cpu_ticks(response) or 0
            except Exception:  # noqa: BLE001 - optional SDK metadata must not fail a read
                ticks = 0
            result, returned = answer(response)
            return result
        except Exception as exc:  # noqa: BLE001 - treat SDK and transport errors as read failures
            error = f"{exc} (client request ID: {props.client_request_id})"
            raise StoreError(f"Kusto view {view} failed: {error}") from exc
        finally:
            with self._lock:
                self._queries += 1
                self._failures += error is not None
                self._error = error
                elapsed = self._last_latency_ms = (time.monotonic() - start) * 1000
                timing = self._view_timings.setdefault(view, [0, 0, 0.0, 0.0, 0, 0])
                timing[0] += 1
                timing[1] += error is not None
                timing[2] += elapsed
                timing[3] = max(timing[3], elapsed)
                timing[4] += returned
                timing[5] += ticks

    def health(self) -> dict[str, Any]:
        with self._lock:
            return {
                "status": "unavailable" if self._error is not None else "ready" if self._queries else "not checked",
                "queries": self._queries,
                "query_failures": self._failures,
                "query_cpu": self._query_cpu.snapshot(),
                "last_latency_ms": self._last_latency_ms,
                "last_error": self._error,
            }
