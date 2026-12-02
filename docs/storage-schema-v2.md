# aictl v2 storage schema (Kusto, Layout 16)

Canonical contract for KQL queries and writers targeting an `aictl_v2` database (`LAYOUT_VERSION = 16`, `COMPATIBLE_SINCE = 15`).
The authoritative definitions live in `src/aictl/stores/kusto/` (`tables.py`, `views.py`, `layout.py`, `schema.py`, `writer.py`) and are guarded by `test/test_kusto_v2_schema.py` and `test/test_kusto_v2_writer.py`.
For the design rationale, VS Code storage map, and phased migration plan, see [`docs/kusto-v2-schema-plan.md`](kusto-v2-schema-plan.md) and [`docs/vscode-chat-storage-information-map.md`](vscode-chat-storage-information-map.md).

## Layout version

- Current layout: `LAYOUT_VERSION = 16`
- Compatible since: `COMPATIBLE_SINCE = 15`
- Table count: `56` shared physical tables (no per-node `T__<node_key>` split)
- Materialized views: `21` native views (`15` entity `*_current` + `6` aggregate rollups)
- Schema fingerprint: `7fdc18d86c14bbed1aabe4b45e40235e7895a20afaffb6a0d6cdb7ae18f15bbe`

| layout | breaks compatibility | change |
|---|---|---|
| 15 | yes | Ground-up Kusto v2 backend (aictl_v2): 56 unified shared physical tables across 6 domains with composite (UniformRange(ts, 1d), Hash(session_id, 64)) partitioning, immutable natural keys without mutable project, append-once completed facts paired with a 2h live_inflight table, 20 native Kusto materialized views (15 entity *_current + 5 aggregate rollups replacing TotalsKeeper), universal SHA-256 content_blobs, universal ext:dynamic overflow bags and schema_observations drift discovery, external-signal and workspace-inventory tables (workspace_file_changes, git_head_moves, session_aliases, workspace_files, workspace_file_versions, session_loaded_files, runtime_events), dual model/model_raw and separated nano_aiu/billed_cost_usd/estimated_list_usd, multi-tool capability contracts, and strict null semantics without legacy SQLite columns. |
| 16 | no | Adds typed request transport, thinking-drop and call-lineage fields, the turn's slash command, and an hourly transport rollup. No reset is required for Layout 15. |

## Core conventions

- **Shared physical tables:** All nodes write into the same 56 physical tables, keyed first by `node_id`. Mutable `project` is never part of a primary key.
- **Append-once facts vs. mutable state:** Completed fact tables (`write_mode = append_once`) carry no `_v` or `_deleted` column and are written once on completion. In-progress live activity goes to `live_inflight` (`2h` retention). Mutable dimension and state tables (`write_mode = mutable`) stamp `_v:datetime` and are read through their native `*_current` materialized views.
- **Forward-compatible extensibility:** Every core session table carries `ext:dynamic` for unmapped/future fields, `sessions` carries `capabilities` and `observed_sources`, `schema_observations` tracks newly observed keys and drift across tool upgrades, and `KustoV2Writer(sanitize=True)` degrades missing or drifted fields safely to `null` + `ext._coerced` without dropping rows.
- **Composite partitioning:** High-volume session tables use `UniformRange(<time_column>, 1d)` plus `Hash(<session_column>, 64)` (`XxHash64`).
- **Strict types and nulls:** Every timestamp is a UTC `datetime`. Unreported numeric metrics, HTTP status codes, durations, and costs are `null`, never `0` or `0.0`. Structured payloads use native `dynamic`.
- **Billing and model identity:** Exact 64-bit AI-credit accounting uses `nano_aiu:long`; direct USD spend (`billed_cost_usd`) and credit list-price equivalents (`estimated_list_usd`) are always separate columns. Model names carry both `model_raw` and uniformly canonical `model`.

## Retention classes

| class | default | tables |
|---|---|---|
| `history` | 365d | `agents`, `autopilot_objectives`, `cache_diagnostics`, `compactions_and_rollovers`, `context_lists`, `data_quality_status`, `datapoint_catalog`, `file_events`, `fusion_phases`, `fusion_runs`, `git_head_moves`, `hook_executions`, `investigation_items`, `investigation_sections`, `investigations`, `permission_events`, `requests`, `schema_observations`, `schema_version`, `session_aliases`, `session_artifacts`, `session_commits`, `session_config_events`, `session_context_items`, `session_folders`, `session_loaded_files`, `session_processes`, `session_sources`, `session_timeline`, `session_turns`, `sessions`, `skill_uses`, `tool_invocations`, `update_requests`, `workflow_credit_charges`, `workflow_runs`, `workspace_file_versions`, `workspace_files` |
| `message` | 180d | `session_messages` |
| `thinking` | 180d | `session_thinking` |
| `tool_io` | 30d | `tool_io_text` |
| `digests` | 365d | `session_digests` |
| `blobs` | 180d | `content_blobs` |
| `config` | 90d | `tool_config_snapshots` |
| `runtime` | 30d | `OTELLogs`, `OTELPayloads`, `OTELTraces`, `process_snapshots`, `runtime_events`, `system_snapshots`, `workspace_file_changes` |
| `runtime_metrics` | 14d | `runtime_metrics` |
| `ephemeral_7d` | 7d | `OTELMetrics`, `node_heartbeats` |
| `ephemeral_24h` | 24h | `index_breakdowns` |
| `ephemeral_2h` | 2h | `live_inflight` |

## Native materialized views

| view | source table | kind | partition | folder |
|---|---|---|---|---|
| `agents_current` | `agents` | current | none | `aictl/v2/current` |
| `autopilot_objectives_current` | `autopilot_objectives` | current | none | `aictl/v2/current` |
| `daily_fusion_mv` | `fusion_runs` | rollup | `day` (7d) | `aictl/v2/rollups` |
| `daily_hook_health_mv` | `hook_executions` | rollup | `day` (7d) | `aictl/v2/rollups` |
| `daily_skill_usage_mv` | `skill_uses` | rollup | `day` (7d) | `aictl/v2/rollups` |
| `investigation_items_current` | `investigation_items` | current | none | `aictl/v2/current` |
| `investigation_sections_current` | `investigation_sections` | current | none | `aictl/v2/current` |
| `investigations_current` | `investigations` | current | none | `aictl/v2/current` |
| `requests_transport_hourly_mv` | `requests` | rollup | `event_hour` (1d) | `aictl/v2/rollups` |
| `schema_observations_current` | `schema_observations` | current | none | `aictl/v2/current` |
| `session_artifacts_current` | `session_artifacts` | current | none | `aictl/v2/current` |
| `session_context_items_current` | `session_context_items` | current | none | `aictl/v2/current` |
| `session_digests_current` | `session_digests` | current | none | `aictl/v2/current` |
| `session_folders_current` | `session_folders` | current | none | `aictl/v2/current` |
| `session_hourly_rollup_mv` | `requests` | rollup | `event_hour` (1d) | `aictl/v2/rollups` |
| `session_sources_current` | `session_sources` | current | none | `aictl/v2/current` |
| `session_tools_hourly_mv` | `tool_invocations` | rollup | `event_hour` (1d) | `aictl/v2/rollups` |
| `session_turns_current` | `session_turns` | current | `event_hour` (1d) | `aictl/v2/current` |
| `sessions_current` | `sessions` | current | none | `aictl/v2/current` |
| `workflow_runs_current` | `workflow_runs` | current | none | `aictl/v2/current` |
| `workspace_files_current` | `workspace_files` | current | none | `aictl/v2/current` |

`requests_transport_hourly_mv` groups requests by UTC hour, node, tool, model and effort. It counts calls,
WebSocket fallbacks, and calls that dropped thinking blocks. To calculate mean time to first token or mean
inter-token latency across groups, divide the corresponding sum in milliseconds by its sample count,
not by the total number of calls. A zero sample count means no latency was reported.

## Tables

### sessions

Reconciled per-session identity, surface, capability contract, workspace, lineage, lifecycle, rate limits, and total usage.

- Key: `node_id`, `session_id`
- Domain: `session` (`aictl/v2/session`)
- Write mode: `mutable`
- Version column: `_v`
- Tombstone column: `_deleted`
- Partition: `none`
- Ingestion: `streaming`
- Retention class: `history` (default 365d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `session_id` | string | Session identifier. |
| `tool` | string | string value for tool. |
| `producer` | string | string value for producer. |
| `cli_version` | string | string value for cli_version. |
| `client_name` | string | string value for client_name. |
| `last_client_name` | string | string value for last_client_name. |
| `source` | string | string value for source. |
| `data_quality` | string | string value for data_quality. |
| `quality_reason` | string | string value for quality_reason. |
| `parent_session_id` | string | string value for parent_session_id. |
| `parent_agent_task_id` | string | string value for parent_agent_task_id. |
| `resumed_from` | string | string value for resumed_from. |
| `merged_into` | string | string value for merged_into. |
| `fork_count` | long | long value for fork_count. |
| `mc_session_id` | string | string value for mc_session_id. |
| `mc_task_id` | string | string value for mc_task_id. |
| `mc_last_event_id` | string | string value for mc_last_event_id. |
| `remote_steerable` | bool | bool value for remote_steerable. |
| `cwd` | string | string value for cwd. |
| `project_path` | string | string value for project_path. |
| `git_root` | string | string value for git_root. |
| `repository` | string | string value for repository. |
| `host_type` | string | string value for host_type. |
| `repository_host` | string | string value for repository_host. |
| `git_branch` | string | string value for git_branch. |
| `head_commit` | string | string value for head_commit. |
| `base_commit` | string | string value for base_commit. |
| `title` | string | string value for title. |
| `title_source` | string | string value for title_source. |
| `user_named` | bool | bool value for user_named. |
| `summary` | string | string value for summary. |
| `summary_count` | long | long value for summary_count. |
| `started_at` | datetime | datetime value for started_at. |
| `ended_at` | datetime | datetime value for ended_at. |
| `last_activity_at` | datetime | datetime value for last_activity_at. |
| `end_reason` | string | string value for end_reason. |
| `resume_count` | long | long value for resume_count. |
| `pid` | long | long value for pid. |
| `initial_model` | string | string value for initial_model. |
| `initial_model_raw` | string | string value for initial_model_raw. |
| `final_model` | string | string value for final_model. |
| `final_model_raw` | string | string value for final_model_raw. |
| `initial_effort` | string | string value for initial_effort. |
| `initial_context_tier` | string | string value for initial_context_tier. |
| `auto_tier` | string | string value for auto_tier. |
| `last_mode` | string | string value for last_mode. |
| `modes` | dynamic | dynamic value for modes. |
| `permission_modes` | dynamic | dynamic value for permission_modes. |
| `sandbox_policy_hash` | string | string value for sandbox_policy_hash. |
| `events_file_bytes` | long | long value for events_file_bytes. |
| `task_complete` | bool | bool value for task_complete. |
| `request_count` | long | long value for request_count. |
| `turn_count` | long | long value for turn_count. |
| `tool_call_count` | long | long value for tool_call_count. |
| `subagent_count` | long | long value for subagent_count. |
| `workflow_run_count` | long | long value for workflow_run_count. |
| `workflow_failed_count` | long | long value for workflow_failed_count. |
| `compaction_count` | long | long value for compaction_count. |
| `error_count` | long | long value for error_count. |
| `abort_count` | long | long value for abort_count. |
| `hook_runs` | long | long value for hook_runs. |
| `hook_failures` | long | long value for hook_failures. |
| `input_tokens` | long | long value for input_tokens. |
| `output_tokens` | long | long value for output_tokens. |
| `cache_read_tokens` | long | long value for cache_read_tokens. |
| `cache_creation_tokens` | long | long value for cache_creation_tokens. |
| `thinking_tokens` | long | long value for thinking_tokens. |
| `nano_aiu` | long | long value for nano_aiu. |
| `premium_requests` | real | real value for premium_requests. |
| `billed_cost_usd` | real | real value for billed_cost_usd. |
| `estimated_list_usd` | real | real value for estimated_list_usd. |
| `cost_quality` | string | string value for cost_quality. |
| `unpriced_models` | dynamic | dynamic value for unpriced_models. |
| `reported_api_ms` | real | real value for reported_api_ms. |
| `reported_tool_ms` | real | real value for reported_tool_ms. |
| `lines_added` | long | long value for lines_added. |
| `lines_removed` | long | long value for lines_removed. |
| `files_changed` | long | long value for files_changed. |
| `todos_total` | long | long value for todos_total. |
| `todos_completed` | long | long value for todos_completed. |
| `pr_refs` | dynamic | dynamic value for pr_refs. |
| `commit_refs` | dynamic | dynamic value for commit_refs. |
| `issue_refs` | dynamic | dynamic value for issue_refs. |
| `models_summary` | dynamic | dynamic value for models_summary. |
| `ext` | dynamic | Overflow JSON object capturing unmapped/future fields and tolerant-coercion metadata. |
| `_v` | datetime | Mutable version stamp (UTC) used by *_current materialized views. |
| `_deleted` | bool | Soft-delete tombstone flag. |
| `surface` | string | string value for surface. |
| `observed_sources` | dynamic | dynamic value for observed_sources. |
| `capabilities` | dynamic | dynamic value for capabilities. |
| `rate_limits` | dynamic | dynamic value for rate_limits. |

### session_config_events

Append-once timeline of configuration, model, mode, permission, policy, tool-baseline, abort, warning, unmapped-event, and lifecycle transitions.

- Key: `node_id`, `session_id`, `event_id`
- Domain: `session` (`aictl/v2/session`)
- Write mode: `append_once`
- Version column: none
- Tombstone column: none
- Partition: `session_time`
- Ingestion: `streaming`
- Retention class: `history` (default 365d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `session_id` | string | Session identifier. |
| `event_id` | string | string value for event_id. |
| `ts` | datetime | Event timestamp (UTC). |
| `tool` | string | string value for tool. |
| `agent_id` | string | string value for agent_id. |
| `interaction_id` | string | string value for interaction_id. |
| `turn_index` | long | long value for turn_index. |
| `kind` | string | string value for kind. |
| `trigger` | string | string value for trigger. |
| `content_blob_hash` | string | string value for content_blob_hash. |
| `detail` | dynamic | dynamic value for detail. |

### session_artifacts

Index of files stored inside a session workspace directory, with decoded agent IDs and categories.

- Key: `node_id`, `session_id`, `rel_path`
- Domain: `session` (`aictl/v2/session`)
- Write mode: `mutable`
- Version column: `_v`
- Tombstone column: `_deleted`
- Partition: `none`
- Ingestion: `streaming`
- Retention class: `history` (default 365d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `session_id` | string | Session identifier. |
| `tool` | string | string value for tool. |
| `rel_path` | string | string value for rel_path. |
| `category` | string | string value for category. |
| `agent_id` | string | string value for agent_id. |
| `size_bytes` | long | long value for size_bytes. |
| `mtime` | datetime | datetime value for mtime. |
| `sha256` | string | string value for sha256. |
| `blob_hash` | string | SHA-256 content_blobs hash. |
| `_v` | datetime | Mutable version stamp (UTC) used by *_current materialized views. |
| `_deleted` | bool | Soft-delete tombstone flag. |

### session_folders

Per-session workspace summary including recursive directory signature, total file/byte counts, and agent-created SQLite table inventory.

- Key: `node_id`, `session_id`
- Domain: `session` (`aictl/v2/session`)
- Write mode: `mutable`
- Version column: `_v`
- Tombstone column: `_deleted`
- Partition: `none`
- Ingestion: `streaming`
- Retention class: `history` (default 365d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `session_id` | string | Session identifier. |
| `tool` | string | string value for tool. |
| `folder` | string | string value for folder. |
| `recursive_signature` | string | string value for recursive_signature. |
| `files_total` | long | long value for files_total. |
| `bytes_total` | long | long value for bytes_total. |
| `custom_db_tables` | dynamic | dynamic value for custom_db_tables. |
| `scanned_at` | datetime | datetime value for scanned_at. |
| `_v` | datetime | Mutable version stamp (UTC) used by *_current materialized views. |
| `_deleted` | bool | Soft-delete tombstone flag. |

### session_aliases

Append-once cross-source identity bridge mapping external IDs (ahp_chat, otel_trace, monitor_pid, mc_session, mc_task, parent_agent_task, vscode_request) to canonical session_id.

- Key: `node_id`, `alias_type`, `alias_id`
- Domain: `session` (`aictl/v2/session`)
- Write mode: `append_once`
- Version column: none
- Tombstone column: none
- Partition: `none`
- Ingestion: `streaming`
- Retention class: `history` (default 365d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `alias_type` | string | string value for alias_type. |
| `alias_id` | string | string value for alias_id. |
| `session_id` | string | Session identifier. |
| `tool` | string | string value for tool. |
| `first_seen_at` | datetime | datetime value for first_seen_at. |
| `detail` | dynamic | dynamic value for detail. |

### session_turns

Per-user-interaction turn metrics across all tools, separating main-agent and subagent request counts.

- Key: `node_id`, `session_id`, `interaction_id`
- Domain: `conversation` (`aictl/v2/conversation`)
- Write mode: `mutable`
- Version column: `_v`
- Tombstone column: `_deleted`
- Partition: `session_time`
- Ingestion: `streaming`
- Retention class: `history` (default 365d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `session_id` | string | Session identifier. |
| `interaction_id` | string | string value for interaction_id. |
| `turn_index` | long | long value for turn_index. |
| `tool` | string | string value for tool. |
| `agent_id` | string | string value for agent_id. |
| `window_id` | string | string value for window_id. |
| `ts` | datetime | Event timestamp (UTC). |
| `ended_at` | datetime | datetime value for ended_at. |
| `duration_ms` | real | real value for duration_ms. |
| `origin` | string | string value for origin. |
| `delivery_mode` | string | string value for delivery_mode. |
| `is_autopilot_continuation` | bool | bool value for is_autopilot_continuation. |
| `agent_mode` | string | string value for agent_mode. |
| `permission_mode` | string | string value for permission_mode. |
| `aborted` | bool | bool value for aborted. |
| `abort_reason` | string | string value for abort_reason. |
| `prompt_bytes` | long | long value for prompt_bytes. |
| `transformed_prompt_bytes` | long | long value for transformed_prompt_bytes. |
| `has_attachments` | bool | bool value for has_attachments. |
| `attachment_count` | long | long value for attachment_count. |
| `own_request_count` | long | long value for own_request_count. |
| `subagent_request_count` | long | long value for subagent_request_count. |
| `tool_call_count` | long | long value for tool_call_count. |
| `error_count` | long | long value for error_count. |
| `api_error_count` | long | long value for api_error_count. |
| `ended_with_api_error` | bool | bool value for ended_with_api_error. |
| `files_changed` | long | long value for files_changed. |
| `compactions` | long | long value for compactions. |
| `input_tokens` | long | long value for input_tokens. |
| `output_tokens` | long | long value for output_tokens. |
| `cache_read_tokens` | long | long value for cache_read_tokens. |
| `cache_creation_tokens` | long | long value for cache_creation_tokens. |
| `thinking_tokens` | long | long value for thinking_tokens. |
| `thinking_chars` | long | long value for thinking_chars. |
| `thinking_visible_blocks` | long | long value for thinking_visible_blocks. |
| `thinking_encrypted_only_blocks` | long | long value for thinking_encrypted_only_blocks. |
| `thinking_ms` | real | real value for thinking_ms. |
| `nano_aiu` | long | long value for nano_aiu. |
| `billed_cost_usd` | real | real value for billed_cost_usd. |
| `estimated_list_usd` | real | real value for estimated_list_usd. |
| `slash_command` | string | Slash command recorded on a VS Code chat request. |
| `_v` | datetime | Mutable version stamp (UTC) used by *_current materialized views. |
| `_deleted` | bool | Soft-delete tombstone flag. |
| `ext` | dynamic | Overflow JSON object capturing unmapped/future fields and tolerant-coercion metadata. |

### requests

Append-once record of each completed model API request, capturing full token, cache, latency, wire-size, billing, reasoning, speed/geo, and error telemetry.

- Key: `node_id`, `session_id`, `request_key`
- Domain: `conversation` (`aictl/v2/conversation`)
- Write mode: `append_once`
- Version column: none
- Tombstone column: none
- Partition: `session_time`
- Ingestion: `streaming`
- Retention class: `history` (default 365d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `session_id` | string | Session identifier. |
| `request_key` | string | string value for request_key. |
| `ts` | datetime | Event timestamp (UTC). |
| `tool` | string | string value for tool. |
| `source` | string | string value for source. |
| `agent_id` | string | string value for agent_id. |
| `window_id` | string | string value for window_id. |
| `interaction_id` | string | string value for interaction_id. |
| `turn_index` | long | long value for turn_index. |
| `api_call_id` | string | string value for api_call_id. |
| `usage_sequence` | long | long value for usage_sequence. |
| `service_request_id` | string | string value for service_request_id. |
| `provider_call_id` | string | string value for provider_call_id. |
| `logical_request_id` | string | string value for logical_request_id. |
| `message_id` | string | string value for message_id. |
| `fusion_id` | string | string value for fusion_id. |
| `fusion_phase_id` | string | string value for fusion_phase_id. |
| `workflow_run_id` | string | string value for workflow_run_id. |
| `initiator` | string | string value for initiator. |
| `interaction_type` | string | string value for interaction_type. |
| `attempt_index` | long | long value for attempt_index. |
| `retry_index` | long | long value for retry_index. |
| `model` | string | Canonical normalized model identifier (consistent across all tables). |
| `model_raw` | string | string value for model_raw. |
| `requested_model` | string | string value for requested_model. |
| `response_model` | string | string value for response_model. |
| `provider_id` | string | string value for provider_id. |
| `provider_kind` | string | string value for provider_kind. |
| `api_endpoint` | string | string value for api_endpoint. |
| `transport` | string | string value for transport. |
| `inference_gateway` | string | string value for inference_gateway. |
| `frontier_source` | string | string value for frontier_source. |
| `is_auto` | bool | bool value for is_auto. |
| `is_byok` | bool | bool value for is_byok. |
| `after_resume` | bool | bool value for after_resume. |
| `rte` | bool | bool value for rte. |
| `effort` | string | string value for effort. |
| `reasoning_summary_mode` | string | string value for reasoning_summary_mode. |
| `context_tier` | string | string value for context_tier. |
| `input_tokens` | long | long value for input_tokens. |
| `output_tokens` | long | long value for output_tokens. |
| `cache_read_tokens` | long | long value for cache_read_tokens. |
| `cache_creation_tokens` | long | long value for cache_creation_tokens. |
| `cache_creation_1h_tokens` | long | long value for cache_creation_1h_tokens. |
| `thinking_tokens` | long | long value for thinking_tokens. |
| `tool_tokens` | long | long value for tool_tokens. |
| `max_prompt_tokens` | long | long value for max_prompt_tokens. |
| `cache_details_reported` | bool | bool value for cache_details_reported. |
| `cache_ttl_seconds` | long | long value for cache_ttl_seconds. |
| `cache_policy_ttl_seconds` | long | long value for cache_policy_ttl_seconds. |
| `cache_expires_at` | datetime | datetime value for cache_expires_at. |
| `nano_aiu` | long | long value for nano_aiu. |
| `premium_multiplier` | real | real value for premium_multiplier. |
| `ai_credits_status` | string | string value for ai_credits_status. |
| `billed_cost_usd` | real | real value for billed_cost_usd. |
| `estimated_list_usd` | real | real value for estimated_list_usd. |
| `token_pricing` | dynamic | dynamic value for token_pricing. |
| `duration_ms` | real | real value for duration_ms. |
| `ttft_ms` | real | real value for ttft_ms. |
| `output_ttft_ms` | real | real value for output_ttft_ms. |
| `inter_token_latency_ms` | real | real value for inter_token_latency_ms. |
| `thinking_ms` | real | real value for thinking_ms. |
| `request_body_bytes` | long | long value for request_body_bytes. |
| `request_body_wire_bytes` | long | long value for request_body_wire_bytes. |
| `request_body_encoding` | string | string value for request_body_encoding. |
| `thinking_provider` | string | string value for thinking_provider. |
| `thinking_chars` | long | long value for thinking_chars. |
| `thinking_visible_blocks` | long | long value for thinking_visible_blocks. |
| `thinking_encrypted_only_blocks` | long | long value for thinking_encrypted_only_blocks. |
| `thinking_has_signature` | bool | bool value for thinking_has_signature. |
| `thinking_dropped_blocks` | long | long value for thinking_dropped_blocks. |
| `available_tools` | long | long value for available_tools. |
| `num_tool_calls` | long | long value for num_tool_calls. |
| `custom_tool_call_count` | long | long value for custom_tool_call_count. |
| `orphan_tool_call_count` | long | long value for orphan_tool_call_count. |
| `unmatched_tool_result_count` | long | long value for unmatched_tool_result_count. |
| `tool_counts` | dynamic | dynamic value for tool_counts. |
| `server_tools` | dynamic | dynamic value for server_tools. |
| `content_filter_triggered` | bool | bool value for content_filter_triggered. |
| `attribution_mcp_server` | string | string value for attribution_mcp_server. |
| `attribution_skill` | string | string value for attribution_skill. |
| `finish_reason` | string | string value for finish_reason. |
| `is_error` | bool | bool value for is_error. |
| `http_status` | long | long value for http_status. |
| `error_type` | string | string value for error_type. |
| `error_code` | string | string value for error_code. |
| `provider_error_code` | string | string value for provider_error_code. |
| `provider_error_type` | string | string value for provider_error_type. |
| `error_message` | string | string value for error_message. |
| `speed` | string | string value for speed. |
| `inference_geo` | string | string value for inference_geo. |
| `thinking_dropped_reasons` | dynamic | Reported reasons for dropping thinking blocks: a bounded list or a map of counts. |
| `websocket_fallback_reason` | string | Reason the request fell back from WebSocket transport. |
| `websocket_fallback_error_kind` | string | Transport error category reported for the fallback. |
| `websocket_fallback_after_ms` | real | Elapsed milliseconds before fallback; zero means immediate fallback. |
| `websocket_fallback_status_code` | long | HTTP status code reported for the fallback, if valid (100–599). |
| `parent_tool_call_id` | string | ID of the tool call that initiated the request. |
| `max_output_tokens` | long | Maximum output tokens requested, not actual output tokens. |
| `ext` | dynamic | Overflow JSON object capturing unmapped/future fields and tolerant-coercion metadata. |

### session_thinking

Append-once record of each provider reasoning block (visible thinking, summary text, or encrypted-only marker) with optional duration_ms and title, linked to requests via api_call_id.

- Key: `node_id`, `session_id`, `thinking_key`
- Domain: `conversation` (`aictl/v2/conversation`)
- Write mode: `append_once`
- Version column: none
- Tombstone column: none
- Partition: `session_time`
- Ingestion: `streaming`
- Retention class: `thinking` (default 180d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `session_id` | string | Session identifier. |
| `thinking_key` | string | string value for thinking_key. |
| `ts` | datetime | Event timestamp (UTC). |
| `tool` | string | string value for tool. |
| `agent_id` | string | string value for agent_id. |
| `window_id` | string | string value for window_id. |
| `interaction_id` | string | string value for interaction_id. |
| `turn_index` | long | long value for turn_index. |
| `request_key` | string | string value for request_key. |
| `api_call_id` | string | string value for api_call_id. |
| `message_id` | string | string value for message_id. |
| `block_index` | long | long value for block_index. |
| `model` | string | Canonical normalized model identifier (consistent across all tables). |
| `model_raw` | string | string value for model_raw. |
| `provider` | string | string value for provider. |
| `block_kind` | string | string value for block_kind. |
| `has_encrypted_content` | bool | bool value for has_encrypted_content. |
| `encrypted_bytes` | long | long value for encrypted_bytes. |
| `has_signature` | bool | bool value for has_signature. |
| `opaque_id` | string | string value for opaque_id. |
| `chars` | long | long value for chars. |
| `text` | string | string value for text. |
| `blob_hash` | string | SHA-256 content_blobs hash. |
| `duration_ms` | real | real value for duration_ms. |
| `title` | string | string value for title. |
| `ext` | dynamic | Overflow JSON object capturing unmapped/future fields and tolerant-coercion metadata. |

### session_messages

Append-once user prompts and assistant messages with UTF-8 size metrics, attachment/prompt_files metadata, and content_blobs overflow pointers.

- Key: `node_id`, `session_id`, `message_key`
- Domain: `conversation` (`aictl/v2/conversation`)
- Write mode: `append_once`
- Version column: none
- Tombstone column: none
- Partition: `session_time`
- Ingestion: `streaming`
- Retention class: `message` (default 180d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `session_id` | string | Session identifier. |
| `message_key` | string | string value for message_key. |
| `ts` | datetime | Event timestamp (UTC). |
| `tool` | string | string value for tool. |
| `agent_id` | string | string value for agent_id. |
| `window_id` | string | string value for window_id. |
| `interaction_id` | string | string value for interaction_id. |
| `turn_index` | long | long value for turn_index. |
| `request_key` | string | string value for request_key. |
| `api_call_id` | string | string value for api_call_id. |
| `message_id` | string | string value for message_id. |
| `originating_message_id` | string | string value for originating_message_id. |
| `role` | string | string value for role. |
| `source` | string | string value for source. |
| `phase` | string | string value for phase. |
| `delivery_mode` | string | string value for delivery_mode. |
| `is_autopilot_continuation` | bool | bool value for is_autopilot_continuation. |
| `parent_agent_task_id` | string | string value for parent_agent_task_id. |
| `text_bytes` | long | long value for text_bytes. |
| `transformed_bytes` | long | long value for transformed_bytes. |
| `text` | string | string value for text. |
| `blob_hash` | string | SHA-256 content_blobs hash. |
| `attachments` | dynamic | dynamic value for attachments. |
| `causal_dependencies` | dynamic | dynamic value for causal_dependencies. |
| `tool_request_ids` | dynamic | dynamic value for tool_request_ids. |
| `prompt_files` | dynamic | dynamic value for prompt_files. |
| `ext` | dynamic | Overflow JSON object capturing unmapped/future fields and tolerant-coercion metadata. |

### session_timeline

Compact metadata-only chronological execution spine replacing Layout 14 session_steps without duplicating large tool outputs.

- Key: `node_id`, `session_id`, `seq`
- Domain: `conversation` (`aictl/v2/conversation`)
- Write mode: `append_once`
- Version column: none
- Tombstone column: none
- Partition: `session_time`
- Ingestion: `streaming`
- Retention class: `history` (default 365d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `session_id` | string | Session identifier. |
| `seq` | long | long value for seq. |
| `ts` | datetime | Event timestamp (UTC). |
| `event_id` | string | string value for event_id. |
| `parent_event_id` | string | string value for parent_event_id. |
| `event_type` | string | string value for event_type. |
| `kind` | string | string value for kind. |
| `phase` | string | string value for phase. |
| `tool` | string | string value for tool. |
| `agent_id` | string | string value for agent_id. |
| `window_id` | string | string value for window_id. |
| `interaction_id` | string | string value for interaction_id. |
| `turn_index` | long | long value for turn_index. |
| `api_call_id` | string | string value for api_call_id. |
| `tool_call_id` | string | string value for tool_call_id. |
| `entity_table` | string | string value for entity_table. |
| `entity_key` | string | string value for entity_key. |
| `name` | string | string value for name. |
| `status` | string | string value for status. |
| `duration_ms` | real | real value for duration_ms. |
| `context_tokens` | long | long value for context_tokens. |
| `context_limit` | long | long value for context_limit. |
| `preview` | string | string value for preview. |
| `trace_id` | string | string value for trace_id. |
| `span_id` | string | string value for span_id. |
| `ext` | dynamic | Overflow JSON object capturing unmapped/future fields and tolerant-coercion metadata. |

### content_blobs

Content-addressed SHA-256 store for deduplicated large or reusable text (skills, system prompts, checkpoints, memory files, rewind backups, spilled payloads).

- Key: `node_id`, `blob_hash`, `chunk_no`
- Domain: `conversation` (`aictl/v2/conversation`)
- Write mode: `append_once`
- Version column: none
- Tombstone column: none
- Partition: `time`
- Ingestion: `streaming`
- Retention class: `blobs` (default 180d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `blob_hash` | string | SHA-256 content_blobs hash. |
| `chunk_no` | long | long value for chunk_no. |
| `chunk_count` | long | long value for chunk_count. |
| `content_kind` | string | string value for content_kind. |
| `size_bytes` | long | long value for size_bytes. |
| `content` | string | string value for content. |
| `first_seen_at` | datetime | datetime value for first_seen_at. |

### tool_invocations

Append-once record of each completed tool call with target classification, MCP metadata, sandbox/approval state, and telemetry bags.

- Key: `node_id`, `session_id`, `tool_call_id`
- Domain: `execution` (`aictl/v2/execution`)
- Write mode: `append_once`
- Version column: none
- Tombstone column: none
- Partition: `session_time`
- Ingestion: `streaming`
- Retention class: `history` (default 365d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `session_id` | string | Session identifier. |
| `tool_call_id` | string | string value for tool_call_id. |
| `ts` | datetime | Event timestamp (UTC). |
| `completed_at` | datetime | datetime value for completed_at. |
| `duration_ms` | real | real value for duration_ms. |
| `confirm_wait_ms` | real | real value for confirm_wait_ms. |
| `tool` | string | string value for tool. |
| `source` | string | string value for source. |
| `agent_id` | string | string value for agent_id. |
| `window_id` | string | string value for window_id. |
| `interaction_id` | string | string value for interaction_id. |
| `turn_index` | long | long value for turn_index. |
| `request_key` | string | string value for request_key. |
| `api_call_id` | string | string value for api_call_id. |
| `fusion_id` | string | string value for fusion_id. |
| `fusion_phase_id` | string | string value for fusion_phase_id. |
| `tool_name` | string | string value for tool_name. |
| `tool_title` | string | string value for tool_title. |
| `intention_summary` | string | string value for intention_summary. |
| `category` | string | string value for category. |
| `detail_kind` | string | string value for detail_kind. |
| `detail` | string | string value for detail. |
| `mcp_server` | string | string value for mcp_server. |
| `mcp_tool` | string | string value for mcp_tool. |
| `mcp_config_source` | string | string value for mcp_config_source. |
| `mcp_transport` | string | string value for mcp_transport. |
| `target_kind` | string | string value for target_kind. |
| `target` | string | string value for target. |
| `command_name` | string | string value for command_name. |
| `command_sub` | string | string value for command_sub. |
| `command_chain` | string | string value for command_chain. |
| `url_host` | string | string value for url_host. |
| `search_path` | string | string value for search_path. |
| `arg_names` | dynamic | dynamic value for arg_names. |
| `read_offset` | long | long value for read_offset. |
| `read_limit` | long | long value for read_limit. |
| `input_bytes` | long | long value for input_bytes. |
| `output_bytes` | long | long value for output_bytes. |
| `is_error` | bool | bool value for is_error. |
| `exit_code` | long | long value for exit_code. |
| `is_test_run` | bool | bool value for is_test_run. |
| `test_label` | string | string value for test_label. |
| `is_edit` | bool | bool value for is_edit. |
| `is_external` | bool | bool value for is_external. |
| `is_user_requested` | bool | bool value for is_user_requested. |
| `sandboxed` | bool | bool value for sandboxed. |
| `rte` | bool | bool value for rte. |
| `interrupted` | bool | bool value for interrupted. |
| `confirm` | string | string value for confirm. |
| `error_code` | string | string value for error_code. |
| `error_summary` | string | string value for error_summary. |
| `error_remediation` | string | string value for error_remediation. |
| `telemetry_metrics` | dynamic | dynamic value for telemetry_metrics. |
| `telemetry_properties` | dynamic | dynamic value for telemetry_properties. |
| `ext` | dynamic | Overflow JSON object capturing unmapped/future fields and tolerant-coercion metadata. |

### tool_io_text

Append-once structured tool inputs (native dynamic) and output previews/blob pointers with mandatory session_id and ts.

- Key: `node_id`, `session_id`, `tool_call_id`
- Domain: `execution` (`aictl/v2/execution`)
- Write mode: `append_once`
- Version column: none
- Tombstone column: none
- Partition: `session_time`
- Ingestion: `streaming`
- Retention class: `tool_io` (default 30d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `session_id` | string | Session identifier. |
| `tool_call_id` | string | string value for tool_call_id. |
| `ts` | datetime | Event timestamp (UTC). |
| `agent_id` | string | string value for agent_id. |
| `tool_name` | string | string value for tool_name. |
| `input` | dynamic | dynamic value for input. |
| `result_preview` | string | string value for result_preview. |
| `input_blob_hash` | string | string value for input_blob_hash. |
| `result_blob_hash` | string | string value for result_blob_hash. |

### permission_events

Append-once permission requests, approval decisions, sandbox-bypass requests, assisted-approval assessments, recovery episodes, and user elicitations.

- Key: `node_id`, `session_id`, `request_id`
- Domain: `execution` (`aictl/v2/execution`)
- Write mode: `append_once`
- Version column: none
- Tombstone column: none
- Partition: `session_time`
- Ingestion: `streaming`
- Retention class: `history` (default 365d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `session_id` | string | Session identifier. |
| `request_id` | string | string value for request_id. |
| `ts` | datetime | Event timestamp (UTC). |
| `completed_at` | datetime | datetime value for completed_at. |
| `wait_ms` | real | real value for wait_ms. |
| `tool` | string | string value for tool. |
| `agent_id` | string | string value for agent_id. |
| `interaction_id` | string | string value for interaction_id. |
| `turn_index` | long | long value for turn_index. |
| `tool_call_id` | string | string value for tool_call_id. |
| `agent_mode` | string | string value for agent_mode. |
| `permission_mode` | string | string value for permission_mode. |
| `kind` | string | string value for kind. |
| `decision` | string | string value for decision. |
| `decision_source` | string | string value for decision_source. |
| `intention` | string | string value for intention. |
| `assisted_approval_status` | string | string value for assisted_approval_status. |
| `assisted_approval_reason` | string | string value for assisted_approval_reason. |
| `request_sandbox_bypass` | bool | bool value for request_sandbox_bypass. |
| `sandbox_bypass_reason` | string | string value for sandbox_bypass_reason. |
| `sandbox_path_grant` | dynamic | dynamic value for sandbox_path_grant. |
| `has_write_redirection` | bool | bool value for has_write_redirection. |
| `commands` | dynamic | dynamic value for commands. |
| `possible_paths` | dynamic | dynamic value for possible_paths. |
| `possible_urls` | dynamic | dynamic value for possible_urls. |
| `human_response_kind` | string | string value for human_response_kind. |
| `was_freeform` | bool | bool value for was_freeform. |
| `recovery_episode_id` | string | string value for recovery_episode_id. |
| `recovery_attempts` | dynamic | dynamic value for recovery_attempts. |
| `ext` | dynamic | Overflow JSON object capturing unmapped/future fields and tolerant-coercion metadata. |

### hook_executions

Append-once unified lifecycle hook executions from both events.jsonl (hook.start/hook.end) and external wrapper hooks.

- Key: `node_id`, `session_id`, `hook_call_id`
- Domain: `execution` (`aictl/v2/execution`)
- Write mode: `append_once`
- Version column: none
- Tombstone column: none
- Partition: `session_time`
- Ingestion: `streaming`
- Retention class: `history` (default 365d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `session_id` | string | Session identifier. |
| `hook_call_id` | string | string value for hook_call_id. |
| `ts` | datetime | Event timestamp (UTC). |
| `duration_ms` | real | real value for duration_ms. |
| `overhead_ms` | real | real value for overhead_ms. |
| `tool` | string | string value for tool. |
| `source` | string | string value for source. |
| `agent_id` | string | string value for agent_id. |
| `interaction_id` | string | string value for interaction_id. |
| `turn_index` | long | long value for turn_index. |
| `tool_call_id` | string | string value for tool_call_id. |
| `tool_name` | string | string value for tool_name. |
| `hook_type` | string | string value for hook_type. |
| `success` | bool | bool value for success. |
| `decision` | string | string value for decision. |
| `exit_code` | long | long value for exit_code. |
| `stop_reason` | string | string value for stop_reason. |
| `error_message` | string | string value for error_message. |
| `error_source` | string | string value for error_source. |
| `payload_bytes` | long | long value for payload_bytes. |
| `stdout_bytes` | long | long value for stdout_bytes. |
| `stderr_bytes` | long | long value for stderr_bytes. |
| `command_hash` | string | string value for command_hash. |
| `payload` | dynamic | dynamic value for payload. |
| `output_blob_hash` | string | string value for output_blob_hash. |
| `ext` | dynamic | Overflow JSON object capturing unmapped/future fields and tolerant-coercion metadata. |

### file_events

Append-once unified file reads, writes, edits, context loads, rewind pre-images, and memory mutations with per-agent and source attribution.

- Key: `node_id`, `session_id`, `file_event_key`
- Domain: `execution` (`aictl/v2/execution`)
- Write mode: `append_once`
- Version column: none
- Tombstone column: none
- Partition: `session_time`
- Ingestion: `streaming`
- Retention class: `history` (default 365d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `session_id` | string | Session identifier. |
| `file_event_key` | string | string value for file_event_key. |
| `ts` | datetime | Event timestamp (UTC). |
| `tool` | string | string value for tool. |
| `agent_id` | string | string value for agent_id. |
| `interaction_id` | string | string value for interaction_id. |
| `turn_index` | long | long value for turn_index. |
| `tool_call_id` | string | string value for tool_call_id. |
| `tool_name` | string | string value for tool_name. |
| `action` | string | string value for action. |
| `path` | string | string value for path. |
| `mechanism` | string | string value for mechanism. |
| `actor` | string | string value for actor. |
| `lines_added` | long | long value for lines_added. |
| `lines_removed` | long | long value for lines_removed. |
| `before_blob_hash` | string | string value for before_blob_hash. |
| `after_blob_hash` | string | string value for after_blob_hash. |
| `before_bytes` | long | long value for before_bytes. |
| `after_bytes` | long | long value for after_bytes. |
| `before_source` | string | string value for before_source. |
| `after_source` | string | string value for after_source. |
| `detail` | dynamic | dynamic value for detail. |
| `source` | string | string value for source. |
| `ext` | dynamic | Overflow JSON object capturing unmapped/future fields and tolerant-coercion metadata. |

### session_commits

Append-once git commits attributed to a session, agent, turn, and shell tool call.

- Key: `node_id`, `session_id`, `sha`
- Domain: `execution` (`aictl/v2/execution`)
- Write mode: `append_once`
- Version column: none
- Tombstone column: none
- Partition: `session_time`
- Ingestion: `streaming`
- Retention class: `history` (default 365d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `session_id` | string | Session identifier. |
| `sha` | string | string value for sha. |
| `ts` | datetime | Event timestamp (UTC). |
| `tool` | string | string value for tool. |
| `agent_id` | string | string value for agent_id. |
| `interaction_id` | string | string value for interaction_id. |
| `tool_call_id` | string | string value for tool_call_id. |
| `basis` | string | string value for basis. |
| `author_name` | string | string value for author_name. |
| `author_email` | string | string value for author_email. |
| `subject` | string | string value for subject. |

### skill_uses

Append-once skill invocations (skill.invoked and skill.invoked_ref), context deliveries, and embedding-retrieved skill injections.

- Key: `node_id`, `session_id`, `skill_event_id`
- Domain: `execution` (`aictl/v2/execution`)
- Write mode: `append_once`
- Version column: none
- Tombstone column: none
- Partition: `session_time`
- Ingestion: `streaming`
- Retention class: `history` (default 365d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `session_id` | string | Session identifier. |
| `skill_event_id` | string | string value for skill_event_id. |
| `ts` | datetime | Event timestamp (UTC). |
| `tool` | string | string value for tool. |
| `agent_id` | string | string value for agent_id. |
| `interaction_id` | string | string value for interaction_id. |
| `turn_index` | long | long value for turn_index. |
| `tool_call_id` | string | string value for tool_call_id. |
| `event_kind` | string | string value for event_kind. |
| `name` | string | string value for name. |
| `trigger` | string | string value for trigger. |
| `source` | string | string value for source. |
| `path` | string | string value for path. |
| `plugin_name` | string | string value for plugin_name. |
| `plugin_version` | string | string value for plugin_version. |
| `model` | string | Canonical normalized model identifier (consistent across all tables). |
| `content_id` | string | string value for content_id. |
| `content_blob_hash` | string | string value for content_blob_hash. |
| `content_bytes` | long | long value for content_bytes. |
| `allowed_tools` | dynamic | dynamic value for allowed_tools. |
| `ext` | dynamic | Overflow JSON object capturing unmapped/future fields and tolerant-coercion metadata. |

### workspace_file_changes

Append-once OS/git watcher ground-truth file mutations (RepoChangeTracker) with explicit session attribution confidence, separate from tool-claimed edits.

- Key: `node_id`, `change_id`
- Domain: `execution` (`aictl/v2/execution`)
- Write mode: `append_once`
- Version column: none
- Tombstone column: none
- Partition: `time`
- Ingestion: `streaming`
- Retention class: `runtime` (default 30d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `change_id` | string | string value for change_id. |
| `ts` | datetime | Event timestamp (UTC). |
| `repo` | string | string value for repo. |
| `path` | string | string value for path. |
| `change` | string | string value for change. |
| `git_status` | string | string value for git_status. |
| `tracked` | bool | bool value for tracked. |
| `size_bytes` | long | long value for size_bytes. |
| `growth_bytes` | long | long value for growth_bytes. |
| `lines_added` | long | long value for lines_added. |
| `lines_removed` | long | long value for lines_removed. |
| `session_id` | string | Session identifier. |
| `tool_call_id` | string | string value for tool_call_id. |
| `attribution_confidence` | string | string value for attribution_confidence. |
| `tool_hint` | string | string value for tool_hint. |
| `renamed_from` | string | string value for renamed_from. |
| `ext` | dynamic | Overflow JSON object capturing unmapped/future fields and tolerant-coercion metadata. |

### git_head_moves

Append-once git HEAD reflog moves (commit, checkout, reset, merge, rebase) with optional session and shell tool attribution.

- Key: `node_id`, `move_id`
- Domain: `execution` (`aictl/v2/execution`)
- Write mode: `append_once`
- Version column: none
- Tombstone column: none
- Partition: `time`
- Ingestion: `streaming`
- Retention class: `history` (default 365d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `move_id` | string | string value for move_id. |
| `ts` | datetime | Event timestamp (UTC). |
| `repo` | string | string value for repo. |
| `action` | string | string value for action. |
| `old_sha` | string | string value for old_sha. |
| `new_sha` | string | string value for new_sha. |
| `message` | string | string value for message. |
| `session_id` | string | Session identifier. |
| `tool_call_id` | string | string value for tool_call_id. |
| `attribution_confidence` | string | string value for attribution_confidence. |
| `ext` | dynamic | Overflow JSON object capturing unmapped/future fields and tolerant-coercion metadata. |

### agents

Unified subagent and workflow-agent dimension with hierarchy, model-selection provenance, observability limits, and token/credit rollups.

- Key: `node_id`, `session_id`, `agent_id`
- Domain: `orchestration` (`aictl/v2/orchestration`)
- Write mode: `mutable`
- Version column: `_v`
- Tombstone column: `_deleted`
- Partition: `none`
- Ingestion: `streaming`
- Retention class: `history` (default 365d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `session_id` | string | Session identifier. |
| `agent_id` | string | string value for agent_id. |
| `tool` | string | string value for tool. |
| `agent_name` | string | string value for agent_name. |
| `agent_display_name` | string | string value for agent_display_name. |
| `agent_type` | string | string value for agent_type. |
| `description` | string | string value for description. |
| `task_blob_hash` | string | string value for task_blob_hash. |
| `parent_agent_id` | string | string value for parent_agent_id. |
| `parent_tool_call_id` | string | string value for parent_tool_call_id. |
| `spawn_depth` | long | long value for spawn_depth. |
| `workflow_run_id` | string | string value for workflow_run_id. |
| `workflow_phase_id` | string | string value for workflow_phase_id. |
| `execution_mode` | string | string value for execution_mode. |
| `resumable` | bool | bool value for resumable. |
| `multi_turn` | bool | bool value for multi_turn. |
| `started_at` | datetime | datetime value for started_at. |
| `ended_at` | datetime | datetime value for ended_at. |
| `duration_ms` | real | real value for duration_ms. |
| `active_ms` | real | real value for active_ms. |
| `status` | string | string value for status. |
| `cancelled` | bool | bool value for cancelled. |
| `requested_model` | string | string value for requested_model. |
| `first_dispatched_model` | string | string value for first_dispatched_model. |
| `configured_model_preference` | string | string value for configured_model_preference. |
| `explicit_model_override` | bool | bool value for explicit_model_override. |
| `model_selection_source` | string | string value for model_selection_source. |
| `model` | string | Canonical normalized model identifier (consistent across all tables). |
| `model_raw` | string | string value for model_raw. |
| `requested_effort` | string | string value for requested_effort. |
| `resolved_effort` | string | string value for resolved_effort. |
| `requested_context_tier` | string | string value for requested_context_tier. |
| `resolved_context_tier` | string | string value for resolved_context_tier. |
| `prompt_token_limit` | long | long value for prompt_token_limit. |
| `context_window_tokens` | long | long value for context_window_tokens. |
| `cwd` | string | string value for cwd. |
| `git_branch` | string | string value for git_branch. |
| `worktree_path` | string | string value for worktree_path. |
| `request_count` | long | long value for request_count. |
| `tool_call_count` | long | long value for tool_call_count. |
| `input_tokens` | long | long value for input_tokens. |
| `output_tokens` | long | long value for output_tokens. |
| `cache_read_tokens` | long | long value for cache_read_tokens. |
| `cache_creation_tokens` | long | long value for cache_creation_tokens. |
| `thinking_tokens` | long | long value for thinking_tokens. |
| `nano_aiu` | long | long value for nano_aiu. |
| `billed_cost_usd` | real | real value for billed_cost_usd. |
| `estimated_list_usd` | real | real value for estimated_list_usd. |
| `error` | string | string value for error. |
| `observed_at` | datetime | datetime value for observed_at. |
| `_v` | datetime | Mutable version stamp (UTC) used by *_current materialized views. |
| `_deleted` | bool | Soft-delete tombstone flag. |
| `ext` | dynamic | Overflow JSON object capturing unmapped/future fields and tolerant-coercion metadata. |

### workflow_runs

Durable dynamic workflow run state from per-session session.db workflow_* tables, authored extensions, and Claude workflow JSON files.

- Key: `node_id`, `session_id`, `run_id`
- Domain: `orchestration` (`aictl/v2/orchestration`)
- Write mode: `mutable`
- Version column: `_v`
- Tombstone column: none
- Partition: `none`
- Ingestion: `streaming`
- Retention class: `history` (default 365d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `session_id` | string | Session identifier. |
| `run_id` | string | string value for run_id. |
| `parent_run_id` | string | string value for parent_run_id. |
| `root_run_id` | string | string value for root_run_id. |
| `tool` | string | string value for tool. |
| `workflow_name` | string | string value for workflow_name. |
| `description` | string | string value for description. |
| `status` | string | string value for status. |
| `owner_extension_id` | string | string value for owner_extension_id. |
| `is_authored` | bool | bool value for is_authored. |
| `extension_blob_hash` | string | string value for extension_blob_hash. |
| `initiated_by_tool` | string | string value for initiated_by_tool. |
| `approved_by_permission` | bool | bool value for approved_by_permission. |
| `attempt` | long | long value for attempt. |
| `interrupted` | bool | bool value for interrupted. |
| `started_at` | datetime | datetime value for started_at. |
| `completed_at` | datetime | datetime value for completed_at. |
| `elapsed_ms` | real | real value for elapsed_ms. |
| `consumed_subagents` | long | long value for consumed_subagents. |
| `consumed_nano_aiu` | long | long value for consumed_nano_aiu. |
| `journal_entries` | long | long value for journal_entries. |
| `progress_events` | long | long value for progress_events. |
| `declared_limits` | dynamic | dynamic value for declared_limits. |
| `approved_limits` | dynamic | dynamic value for approved_limits. |
| `phases` | dynamic | dynamic value for phases. |
| `args` | dynamic | dynamic value for args. |
| `failure` | dynamic | dynamic value for failure. |
| `pause` | dynamic | dynamic value for pause. |
| `error` | string | string value for error. |
| `_v` | datetime | Mutable version stamp (UTC) used by *_current materialized views. |
| `ext` | dynamic | Overflow JSON object capturing unmapped/future fields and tolerant-coercion metadata. |

### workflow_credit_charges

Append-once per-charge nano-AIU attribution linking workflow runs and agents to requests.api_call_id.

- Key: `node_id`, `session_id`, `run_id`, `charge_id`
- Domain: `orchestration` (`aictl/v2/orchestration`)
- Write mode: `append_once`
- Version column: none
- Tombstone column: none
- Partition: `session_time`
- Ingestion: `streaming`
- Retention class: `history` (default 365d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `session_id` | string | Session identifier. |
| `run_id` | string | string value for run_id. |
| `charge_id` | string | string value for charge_id. |
| `agent_id` | string | string value for agent_id. |
| `ts` | datetime | Event timestamp (UTC). |
| `nano_aiu` | long | long value for nano_aiu. |

### fusion_runs

Append-once multi-phase fused reply and auto-mode routing outcomes, models, routing latency, and aggregate usage.

- Key: `node_id`, `session_id`, `fusion_id`
- Domain: `orchestration` (`aictl/v2/orchestration`)
- Write mode: `append_once`
- Version column: none
- Tombstone column: none
- Partition: `session_time`
- Ingestion: `streaming`
- Retention class: `history` (default 365d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `session_id` | string | Session identifier. |
| `fusion_id` | string | string value for fusion_id. |
| `ts` | datetime | Event timestamp (UTC). |
| `interaction_id` | string | string value for interaction_id. |
| `turn_id` | string | string value for turn_id. |
| `synthetic_model` | string | string value for synthetic_model. |
| `policy` | string | string value for policy. |
| `policy_version` | string | string value for policy_version. |
| `pattern` | string | string value for pattern. |
| `route_source` | string | string value for route_source. |
| `rule_id` | string | string value for rule_id. |
| `primary_model` | string | string value for primary_model. |
| `primary_effort` | string | string value for primary_effort. |
| `secondary_model` | string | string value for secondary_model. |
| `judge_model` | string | string value for judge_model. |
| `repair_model` | string | string value for repair_model. |
| `follow_up_model` | string | string value for follow_up_model. |
| `fallback_model` | string | string value for fallback_model. |
| `final_source_model` | string | string value for final_source_model. |
| `final_source_phase_id` | string | string value for final_source_phase_id. |
| `routing_latency_ms` | real | real value for routing_latency_ms. |
| `scores` | dynamic | dynamic value for scores. |
| `phase_plan` | dynamic | dynamic value for phase_plan. |
| `outcome` | string | string value for outcome. |
| `degraded_reason` | string | string value for degraded_reason. |
| `phase_count` | long | long value for phase_count. |
| `duration_ms` | real | real value for duration_ms. |
| `request_count` | long | long value for request_count. |
| `input_tokens` | long | long value for input_tokens. |
| `output_tokens` | long | long value for output_tokens. |
| `cached_tokens` | long | long value for cached_tokens. |
| `cache_write_tokens` | long | long value for cache_write_tokens. |
| `nano_aiu` | long | long value for nano_aiu. |
| `lines_added` | long | long value for lines_added. |
| `lines_removed` | long | long value for lines_removed. |
| `files_modified` | dynamic | dynamic value for files_modified. |
| `ext` | dynamic | Overflow JSON object capturing unmapped/future fields and tolerant-coercion metadata. |

### fusion_phases

Append-once individual phase completions, failures, verdicts, and handoffs within a fused reply.

- Key: `node_id`, `session_id`, `fusion_id`, `phase_id`
- Domain: `orchestration` (`aictl/v2/orchestration`)
- Write mode: `append_once`
- Version column: none
- Tombstone column: none
- Partition: `session_time`
- Ingestion: `streaming`
- Retention class: `history` (default 365d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `session_id` | string | Session identifier. |
| `fusion_id` | string | string value for fusion_id. |
| `phase_id` | string | string value for phase_id. |
| `ts` | datetime | Event timestamp (UTC). |
| `phase_kind` | string | string value for phase_kind. |
| `role` | string | string value for role. |
| `conversation_scope` | string | string value for conversation_scope. |
| `model` | string | Canonical normalized model identifier (consistent across all tables). |
| `model_raw` | string | string value for model_raw. |
| `effort` | string | string value for effort. |
| `status` | string | string value for status. |
| `verdict` | string | string value for verdict. |
| `duration_ms` | real | real value for duration_ms. |
| `ended_with_bg_work` | bool | bool value for ended_with_bg_work. |
| `projection_mode` | string | string value for projection_mode. |
| `handoff_target_phase_id` | string | string value for handoff_target_phase_id. |
| `handoff_target_model` | string | string value for handoff_target_model. |
| `request_count` | long | long value for request_count. |
| `input_tokens` | long | long value for input_tokens. |
| `output_tokens` | long | long value for output_tokens. |
| `cached_tokens` | long | long value for cached_tokens. |
| `cache_write_tokens` | long | long value for cache_write_tokens. |
| `nano_aiu` | long | long value for nano_aiu. |
| `error_reason` | string | string value for error_reason. |
| `error_message` | string | string value for error_message. |
| `ext` | dynamic | Overflow JSON object capturing unmapped/future fields and tolerant-coercion metadata. |

### autopilot_objectives

Autopilot objective state, turn/continuation counters, 64-bit nano-AIU totals, and open-task turn anchors.

- Key: `node_id`, `session_id`, `objective_id`
- Domain: `orchestration` (`aictl/v2/orchestration`)
- Write mode: `mutable`
- Version column: `_v`
- Tombstone column: none
- Partition: `none`
- Ingestion: `streaming`
- Retention class: `history` (default 365d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `session_id` | string | Session identifier. |
| `objective_id` | long | long value for objective_id. |
| `status` | string | string value for status. |
| `autopilot_origin` | string | string value for autopilot_origin. |
| `turn_count` | long | long value for turn_count. |
| `continuation_count` | long | long value for continuation_count. |
| `resume_count` | long | long value for resume_count. |
| `token_count` | long | long value for token_count. |
| `credit_count_nano_aiu` | long | long value for credit_count_nano_aiu. |
| `pause_reason` | string | string value for pause_reason. |
| `anchor_event_id` | string | string value for anchor_event_id. |
| `last_turn_event_id` | string | string value for last_turn_event_id. |
| `unresolved_boundaries` | long | long value for unresolved_boundaries. |
| `created_at` | datetime | datetime value for created_at. |
| `updated_at` | datetime | datetime value for updated_at. |
| `objective_preview` | string | string value for objective_preview. |
| `completion_summary_blob_hash` | string | string value for completion_summary_blob_hash. |
| `_v` | datetime | Mutable version stamp (UTC) used by *_current materialized views. |
| `ext` | dynamic | Overflow JSON object capturing unmapped/future fields and tolerant-coercion metadata. |

### compactions_and_rollovers

Append-once context compaction attempts (succeeded and failed), truncations, context resets, recovery checkpoints, and archived window links.

- Key: `node_id`, `session_id`, `event_id`
- Domain: `context` (`aictl/v2/context`)
- Write mode: `append_once`
- Version column: none
- Tombstone column: none
- Partition: `session_time`
- Ingestion: `streaming`
- Retention class: `history` (default 365d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `session_id` | string | Session identifier. |
| `event_id` | string | string value for event_id. |
| `ts` | datetime | Event timestamp (UTC). |
| `tool` | string | string value for tool. |
| `agent_id` | string | string value for agent_id. |
| `interaction_id` | string | string value for interaction_id. |
| `turn_index` | long | long value for turn_index. |
| `kind` | string | string value for kind. |
| `attempt_id` | string | string value for attempt_id. |
| `trigger` | string | string value for trigger. |
| `success` | bool | bool value for success. |
| `outcome` | string | string value for outcome. |
| `checkpoint_no` | long | long value for checkpoint_no. |
| `checkpoint_path` | string | string value for checkpoint_path. |
| `window_id` | string | string value for window_id. |
| `prev_window_id` | string | string value for prev_window_id. |
| `revision` | long | long value for revision. |
| `history_position_event_id` | string | string value for history_position_event_id. |
| `before_tokens` | long | long value for before_tokens. |
| `after_tokens` | long | long value for after_tokens. |
| `tokens_removed` | long | long value for tokens_removed. |
| `system_tokens` | long | long value for system_tokens. |
| `conversation_tokens` | long | long value for conversation_tokens. |
| `tool_tokens` | long | long value for tool_tokens. |
| `token_limit` | long | long value for token_limit. |
| `token_accounting_basis` | string | string value for token_accounting_basis. |
| `before_messages` | long | long value for before_messages. |
| `after_messages` | long | long value for after_messages. |
| `messages_removed` | long | long value for messages_removed. |
| `duration_ms` | real | real value for duration_ms. |
| `apply_delay_ms` | real | real value for apply_delay_ms. |
| `suspended_ms` | real | real value for suspended_ms. |
| `summarizer_model` | string | string value for summarizer_model. |
| `summarizer_effort` | string | string value for summarizer_effort. |
| `summarizer_request_id` | string | string value for summarizer_request_id. |
| `summarizer_input_tokens` | long | long value for summarizer_input_tokens. |
| `summarizer_output_tokens` | long | long value for summarizer_output_tokens. |
| `summarizer_nano_aiu` | long | long value for summarizer_nano_aiu. |
| `summary_blob_hash` | string | string value for summary_blob_hash. |
| `error` | string | string value for error. |
| `metrics` | dynamic | dynamic value for metrics. |
| `ext` | dynamic | Overflow JSON object capturing unmapped/future fields and tolerant-coercion metadata. |

### cache_diagnostics

Append-once prompt-cache TTL/expiry checkpoints, cache-break states, and static-vs-dynamic system prompt prefix splits.

- Key: `node_id`, `session_id`, `event_id`
- Domain: `context` (`aictl/v2/context`)
- Write mode: `append_once`
- Version column: none
- Tombstone column: none
- Partition: `session_time`
- Ingestion: `streaming`
- Retention class: `history` (default 365d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `session_id` | string | Session identifier. |
| `event_id` | string | string value for event_id. |
| `ts` | datetime | Event timestamp (UTC). |
| `tool` | string | string value for tool. |
| `agent_id` | string | string value for agent_id. |
| `kind` | string | string value for kind. |
| `model` | string | Canonical normalized model identifier (consistent across all tables). |
| `cache_ttl_seconds` | long | long value for cache_ttl_seconds. |
| `cache_expires_at` | datetime | datetime value for cache_expires_at. |
| `static_prefix_bytes` | long | long value for static_prefix_bytes. |
| `dynamic_suffix_bytes` | long | long value for dynamic_suffix_bytes. |
| `break_state` | dynamic | dynamic value for break_state. |
| `model_cache_state` | dynamic | dynamic value for model_cache_state. |
| `cumulative_nano_aiu` | long | long value for cumulative_nano_aiu. |
| `cumulative_premium_requests` | real | real value for cumulative_premium_requests. |
| `ext` | dynamic | Overflow JSON object capturing unmapped/future fields and tolerant-coercion metadata. |

### session_context_items

Context budget items per session, agent, and context window using context_lists pointer deduplication.

- Key: `node_id`, `session_id`, `agent_id`, `window_id`, `kind`, `name`
- Domain: `context` (`aictl/v2/context`)
- Write mode: `mutable`
- Version column: `_v`
- Tombstone column: none
- Partition: `none`
- Ingestion: `streaming`
- Retention class: `history` (default 365d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `session_id` | string | Session identifier. |
| `agent_id` | string | string value for agent_id. |
| `window_id` | string | string value for window_id. |
| `kind` | string | string value for kind. |
| `name` | string | string value for name. |
| `ts` | datetime | Event timestamp (UTC). |
| `tool` | string | string value for tool. |
| `path` | string | string value for path. |
| `chars` | long | long value for chars. |
| `tokens` | long | long value for tokens. |
| `is_static` | bool | bool value for is_static. |
| `estimated` | bool | bool value for estimated. |
| `removed` | bool | bool value for removed. |
| `_v` | datetime | Mutable version stamp (UTC) used by *_current materialized views. |

### context_lists

Content-addressed list definitions referenced by session_context_items pointer rows.

- Key: `node_id`, `list_id`, `name`
- Domain: `context` (`aictl/v2/context`)
- Write mode: `append_once`
- Version column: none
- Tombstone column: none
- Partition: `none`
- Ingestion: `streaming`
- Retention class: `history` (default 365d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `list_id` | string | string value for list_id. |
| `name` | string | string value for name. |
| `kind` | string | string value for kind. |
| `tool` | string | string value for tool. |
| `path` | string | string value for path. |
| `chars` | long | long value for chars. |
| `tokens` | long | long value for tokens. |
| `estimated` | bool | bool value for estimated. |
| `removed` | bool | bool value for removed. |
| `first_seen_at` | datetime | datetime value for first_seen_at. |

### session_digests

Structured session summaries (checkpoints, compaction summaries, task summaries, todo lists with todo_deps DAG, workflow summaries, plan.md).

- Key: `node_id`, `session_id`, `agent_id`, `kind`, `seq`
- Domain: `context` (`aictl/v2/context`)
- Write mode: `mutable`
- Version column: `_v`
- Tombstone column: none
- Partition: `none`
- Ingestion: `streaming`
- Retention class: `digests` (default 365d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `session_id` | string | Session identifier. |
| `agent_id` | string | string value for agent_id. |
| `kind` | string | string value for kind. |
| `seq` | long | long value for seq. |
| `ts` | datetime | Event timestamp (UTC). |
| `tool` | string | string value for tool. |
| `title` | string | string value for title. |
| `preview` | string | string value for preview. |
| `blob_hash` | string | SHA-256 content_blobs hash. |
| `size_bytes` | long | long value for size_bytes. |
| `event_id` | string | string value for event_id. |
| `structured` | dynamic | dynamic value for structured. |
| `_v` | datetime | Mutable version stamp (UTC) used by *_current materialized views. |

### workspace_files

Mutable per-node inventory of workspace instruction and memory files (CLAUDE.md, AGENTS.md, copilot-instructions.md, auto-memory) referencing content_blobs.

- Key: `node_id`, `path`
- Domain: `context` (`aictl/v2/context`)
- Write mode: `mutable`
- Version column: `_v`
- Tombstone column: `_deleted`
- Partition: `none`
- Ingestion: `streaming`
- Retention class: `history` (default 365d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `path` | string | string value for path. |
| `project_path` | string | string value for project_path. |
| `tool` | string | string value for tool. |
| `category` | string | string value for category. |
| `scope` | string | string value for scope. |
| `blob_hash` | string | SHA-256 content_blobs hash. |
| `content_hash` | string | string value for content_hash. |
| `size_bytes` | long | long value for size_bytes. |
| `tokens` | long | long value for tokens. |
| `lines` | long | long value for lines. |
| `mtime` | datetime | datetime value for mtime. |
| `first_seen_at` | datetime | datetime value for first_seen_at. |
| `last_read_at` | datetime | datetime value for last_read_at. |
| `last_changed_at` | datetime | datetime value for last_changed_at. |
| `meta` | dynamic | dynamic value for meta. |
| `_v` | datetime | Mutable version stamp (UTC) used by *_current materialized views. |
| `_deleted` | bool | Soft-delete tombstone flag. |

### workspace_file_versions

Append-once version history and memory snapshots of workspace instruction/memory files (replaces file_history and memory_snapshots).

- Key: `node_id`, `path`, `ts`
- Domain: `context` (`aictl/v2/context`)
- Write mode: `append_once`
- Version column: none
- Tombstone column: none
- Partition: `time`
- Ingestion: `streaming`
- Retention class: `history` (default 365d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `path` | string | string value for path. |
| `ts` | datetime | Event timestamp (UTC). |
| `project_path` | string | string value for project_path. |
| `session_id` | string | Session identifier. |
| `agent_id` | string | string value for agent_id. |
| `source_event_id` | string | string value for source_event_id. |
| `origin` | string | string value for origin. |
| `mechanism` | string | string value for mechanism. |
| `version` | long | long value for version. |
| `state` | string | string value for state. |
| `blob_hash` | string | SHA-256 content_blobs hash. |
| `content_hash` | string | string value for content_hash. |
| `size_bytes` | long | long value for size_bytes. |
| `tokens` | long | long value for tokens. |
| `lines` | long | long value for lines. |
| `lines_added` | long | long value for lines_added. |
| `lines_removed` | long | long value for lines_removed. |

### session_loaded_files

Append-once audit of instruction and memory files loaded into each session's context (context recall tracking).

- Key: `node_id`, `session_id`, `path`, `how`
- Domain: `context` (`aictl/v2/context`)
- Write mode: `append_once`
- Version column: none
- Tombstone column: none
- Partition: `session_time`
- Ingestion: `streaming`
- Retention class: `history` (default 365d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `session_id` | string | Session identifier. |
| `path` | string | string value for path. |
| `how` | string | string value for how. |
| `ts` | datetime | Event timestamp (UTC). |
| `tool` | string | string value for tool. |
| `agent_id` | string | string value for agent_id. |
| `detail` | dynamic | dynamic value for detail. |

### runtime_events

Append-once live runtime monitor and hook event stream (process, network, collector events outside transcripts).

- Key: `node_id`, `source_key`
- Domain: `ops` (`aictl/v2/ops`)
- Write mode: `append_once`
- Version column: none
- Tombstone column: none
- Partition: `time`
- Ingestion: `streaming`
- Retention class: `runtime` (default 30d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `source_key` | string | string value for source_key. |
| `ts` | datetime | Event timestamp (UTC). |
| `tool` | string | string value for tool. |
| `kind` | string | string value for kind. |
| `session_id` | string | Session identifier. |
| `pid` | long | long value for pid. |
| `project_path` | string | string value for project_path. |
| `seq` | long | long value for seq. |
| `detail` | dynamic | dynamic value for detail. |
| `detail_blob_hash` | string | string value for detail_blob_hash. |

### live_inflight

Short-retention (2h) table holding in-progress turns, tool calls, subagents, and unbound live processes so Tier 1 fact tables stay append-once.

- Key: `node_id`, `session_id`, `entity_kind`, `entity_id`
- Domain: `ops` (`aictl/v2/ops`)
- Write mode: `mutable`
- Version column: `_v`
- Tombstone column: `_deleted`
- Partition: `none`
- Ingestion: `streaming`
- Retention class: `ephemeral_2h` (default 2h)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `session_id` | string | Session identifier. |
| `entity_kind` | string | string value for entity_kind. |
| `entity_id` | string | string value for entity_id. |
| `tool` | string | string value for tool. |
| `agent_id` | string | string value for agent_id. |
| `started_at` | datetime | datetime value for started_at. |
| `updated_at` | datetime | datetime value for updated_at. |
| `status` | string | string value for status. |
| `name` | string | string value for name. |
| `detail` | dynamic | dynamic value for detail. |
| `_v` | datetime | Mutable version stamp (UTC) used by *_current materialized views. |
| `_deleted` | bool | Soft-delete tombstone flag. |

### system_snapshots

Periodic host and daemon CPU, memory, and pipeline health snapshots with native dynamic cpu_per_core.

- Key: `node_id`, `ts`
- Domain: `ops` (`aictl/v2/ops`)
- Write mode: `append_once`
- Version column: none
- Tombstone column: none
- Partition: `time`
- Ingestion: `streaming`
- Retention class: `runtime` (default 30d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `ts` | datetime | Event timestamp (UTC). |
| `cpu_percent` | real | real value for cpu_percent. |
| `cpu_per_core` | dynamic | dynamic value for cpu_per_core. |
| `memory_used_mb` | real | real value for memory_used_mb. |
| `memory_total_mb` | real | real value for memory_total_mb. |
| `host_cpu_percent` | real | real value for host_cpu_percent. |
| `host_memory_used_mb` | real | real value for host_memory_used_mb. |
| `host_memory_total_mb` | real | real value for host_memory_total_mb. |
| `active_sessions` | long | long value for active_sessions. |
| `active_processes` | long | long value for active_processes. |
| `ai_token_rate` | real | real value for ai_token_rate. |
| `files` | long | long value for files. |
| `tokens` | long | long value for tokens. |
| `mcp` | long | long value for mcp. |
| `mem_tokens` | long | long value for mem_tokens. |
| `memory_entries` | long | long value for memory_entries. |
| `live_sessions` | long | long value for live_sessions. |
| `live_tokens` | long | long value for live_tokens. |
| `live_in_rate` | real | real value for live_in_rate. |
| `live_out_rate` | real | real value for live_out_rate. |
| `daemon_pid` | long | long value for daemon_pid. |
| `node_source` | string | string value for node_source. |
| `capture_mode` | string | string value for capture_mode. |
| `ingestion_mode` | string | string value for ingestion_mode. |
| `retention_days` | long | long value for retention_days. |
| `content_retention_days` | long | long value for content_retention_days. |
| `settings_captured_at` | datetime | datetime value for settings_captured_at. |
| `node_health_counters` | dynamic | dynamic value for node_health_counters. |

### process_snapshots

Periodic per-process resource snapshots for observed AI tool processes.

- Key: `node_id`, `ts`, `pid`
- Domain: `ops` (`aictl/v2/ops`)
- Write mode: `append_once`
- Version column: none
- Tombstone column: none
- Partition: `time`
- Ingestion: `streaming`
- Retention class: `runtime` (default 30d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `ts` | datetime | Event timestamp (UTC). |
| `pid` | long | long value for pid. |
| `tool` | string | string value for tool. |
| `cpu_percent` | real | real value for cpu_percent. |
| `memory_rss_mb` | real | real value for memory_rss_mb. |
| `memory_vms_mb` | real | real value for memory_vms_mb. |
| `open_files` | long | long value for open_files. |
| `threads` | long | long value for threads. |

### session_processes

Process-to-session lifetime bindings.

- Key: `node_id`, `session_id`, `pid`, `joined_at`
- Domain: `ops` (`aictl/v2/ops`)
- Write mode: `append_once`
- Version column: none
- Tombstone column: none
- Partition: `none`
- Ingestion: `streaming`
- Retention class: `history` (default 365d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `session_id` | string | Session identifier. |
| `pid` | long | long value for pid. |
| `joined_at` | datetime | datetime value for joined_at. |
| `tool` | string | string value for tool. |
| `role` | string | string value for role. |

### runtime_metrics

Host and daemon time-series metrics excluding duplicated unattributed OTel SDK histogram buckets.

- Key: `node_id`, `ts`, `metric`, `seq`
- Domain: `ops` (`aictl/v2/ops`)
- Write mode: `append_once`
- Version column: none
- Tombstone column: none
- Partition: `time`
- Ingestion: `streaming`
- Retention class: `runtime_metrics` (default 14d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `ts` | datetime | Event timestamp (UTC). |
| `metric` | string | string value for metric. |
| `seq` | long | long value for seq. |
| `value` | real | real value for value. |
| `tool` | string | string value for tool. |
| `project_path` | string | string value for project_path. |
| `session_id` | string | Session identifier. |
| `tags` | dynamic | dynamic value for tags. |

### tool_config_snapshots

Hash-deduplicated snapshots of local tool settings, environment variable metadata, declarative agent manifests, and policy files.

- Key: `node_id`, `tool`, `project_path`, `scope`, `config_hash`
- Domain: `ops` (`aictl/v2/ops`)
- Write mode: `append_once`
- Version column: none
- Tombstone column: none
- Partition: `none`
- Ingestion: `queued`
- Retention class: `config` (default 90d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `tool` | string | string value for tool. |
| `project_path` | string | string value for project_path. |
| `scope` | string | string value for scope. |
| `config_hash` | string | string value for config_hash. |
| `ts` | datetime | Event timestamp (UTC). |
| `source` | string | string value for source. |
| `entries` | dynamic | dynamic value for entries. |

### investigations

Stored session investigation headers and coverage watermarks.

- Key: `node_id`, `investigation_id`
- Domain: `ops` (`aictl/v2/ops`)
- Write mode: `mutable`
- Version column: `_v`
- Tombstone column: none
- Partition: `none`
- Ingestion: `streaming`
- Retention class: `history` (default 365d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `investigation_id` | string | string value for investigation_id. |
| `session_id` | string | Session identifier. |
| `tool` | string | string value for tool. |
| `project_path` | string | string value for project_path. |
| `mode` | string | string value for mode. |
| `model` | string | Canonical normalized model identifier (consistent across all tables). |
| `status` | string | string value for status. |
| `run` | long | long value for run. |
| `started_at` | datetime | datetime value for started_at. |
| `updated_at` | datetime | datetime value for updated_at. |
| `finished_at` | datetime | datetime value for finished_at. |
| `covered_through` | datetime | datetime value for covered_through. |
| `covered_requests` | long | long value for covered_requests. |
| `covered_tool_calls` | long | long value for covered_tool_calls. |
| `covered_turns` | long | long value for covered_turns. |
| `session_ended` | bool | bool value for session_ended. |
| `sections_total` | long | long value for sections_total. |
| `sections_computed` | long | long value for sections_computed. |
| `sections_extended` | long | long value for sections_extended. |
| `sections_reused` | long | long value for sections_reused. |
| `sections_failed` | long | long value for sections_failed. |
| `text_kept` | bool | bool value for text_kept. |
| `aictl_version` | string | string value for aictl_version. |
| `error` | string | string value for error. |
| `agent_session_id` | string | string value for agent_session_id. |
| `agent_cwd` | string | string value for agent_cwd. |
| `detail` | dynamic | dynamic value for detail. |
| `_v` | datetime | Mutable version stamp (UTC) used by *_current materialized views. |

### investigation_sections

Per-section investigation analyzer results and incremental watermarks.

- Key: `node_id`, `investigation_id`, `section`
- Domain: `ops` (`aictl/v2/ops`)
- Write mode: `mutable`
- Version column: `_v`
- Tombstone column: none
- Partition: `none`
- Ingestion: `streaming`
- Retention class: `history` (default 365d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `investigation_id` | string | string value for investigation_id. |
| `section` | string | string value for section. |
| `session_id` | string | Session identifier. |
| `kind` | string | string value for kind. |
| `analyzer_version` | long | long value for analyzer_version. |
| `aictl_version` | string | string value for aictl_version. |
| `status` | string | string value for status. |
| `outcome` | string | string value for outcome. |
| `run` | long | long value for run. |
| `computed_at` | datetime | datetime value for computed_at. |
| `duration_ms` | real | real value for duration_ms. |
| `covered_through` | datetime | datetime value for covered_through. |
| `watermark` | dynamic | dynamic value for watermark. |
| `items` | long | long value for items. |
| `data` | dynamic | dynamic value for data. |
| `error` | string | string value for error. |
| `_v` | datetime | Mutable version stamp (UTC) used by *_current materialized views. |

### investigation_items

Ordered detail rows produced by an investigation section.

- Key: `node_id`, `investigation_id`, `section`, `ordinal`
- Domain: `ops` (`aictl/v2/ops`)
- Write mode: `mutable`
- Version column: `_v`
- Tombstone column: none
- Partition: `none`
- Ingestion: `streaming`
- Retention class: `history` (default 365d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `investigation_id` | string | string value for investigation_id. |
| `section` | string | string value for section. |
| `ordinal` | long | long value for ordinal. |
| `session_id` | string | Session identifier. |
| `kind` | string | string value for kind. |
| `ts` | datetime | Event timestamp (UTC). |
| `name` | string | string value for name. |
| `agent_id` | string | string value for agent_id. |
| `run` | long | long value for run. |
| `detail` | dynamic | dynamic value for detail. |
| `_v` | datetime | Mutable version stamp (UTC) used by *_current materialized views. |

### schema_version

Append-only database and per-node v2 layout registry carrying schema fingerprint and data epoch.

- Key: `node_id`, `version`, `kind`, `written_at`
- Domain: `ops` (`aictl/v2/ops`)
- Write mode: `append_once`
- Version column: none
- Tombstone column: none
- Partition: `none`
- Ingestion: `streaming`
- Retention class: `history` (default 365d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `version` | long | long value for version. |
| `compatible_since` | long | long value for compatible_since. |
| `fingerprint` | string | string value for fingerprint. |
| `aictl_version` | string | string value for aictl_version. |
| `data_epoch` | string | string value for data_epoch. |
| `written_at` | datetime | datetime value for written_at. |
| `kind` | string | string value for kind. |
| `step` | string | string value for step. |
| `detail` | string | string value for detail. |

### node_heartbeats

Short-retention (7d) per-node liveness and status heartbeats.

- Key: `node_id`, `ts`
- Domain: `ops` (`aictl/v2/ops`)
- Write mode: `append_once`
- Version column: none
- Tombstone column: none
- Partition: `time`
- Ingestion: `streaming`
- Retention class: `ephemeral_7d` (default 7d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `ts` | datetime | Event timestamp (UTC). |
| `state` | string | string value for state. |
| `aictl_version` | string | string value for aictl_version. |
| `status` | dynamic | dynamic value for status. |

### index_breakdowns

Short-retention (24h) local session index breakdowns.

- Key: `node_id`, `ts`
- Domain: `ops` (`aictl/v2/ops`)
- Write mode: `append_once`
- Version column: none
- Tombstone column: none
- Partition: `time`
- Ingestion: `streaming`
- Retention class: `ephemeral_24h` (default 24h)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `ts` | datetime | Event timestamp (UTC). |
| `summary` | dynamic | dynamic value for summary. |
| `breakdown` | dynamic | dynamic value for breakdown. |

### data_quality_status

Per-node component health and data-quality status rows.

- Key: `node_id`, `component`, `source`
- Domain: `ops` (`aictl/v2/ops`)
- Write mode: `mutable`
- Version column: `_v`
- Tombstone column: none
- Partition: `none`
- Ingestion: `streaming`
- Retention class: `history` (default 365d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `component` | string | string value for component. |
| `source` | string | string value for source. |
| `kind` | string | string value for kind. |
| `status` | string | string value for status. |
| `severity` | string | string value for severity. |
| `message` | string | string value for message. |
| `updated_at` | datetime | datetime value for updated_at. |
| `last_ok_at` | datetime | datetime value for last_ok_at. |
| `count` | long | long value for count. |
| `detail` | dynamic | dynamic value for detail. |
| `_v` | datetime | Mutable version stamp (UTC) used by *_current materialized views. |

### update_requests

Fleet update requests and per-node update execution outcomes.

- Key: `node_id`, `request_id`, `kind`
- Domain: `ops` (`aictl/v2/ops`)
- Write mode: `mutable`
- Version column: `_v`
- Tombstone column: none
- Partition: `none`
- Ingestion: `streaming`
- Retention class: `history` (default 365d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `request_id` | string | string value for request_id. |
| `kind` | string | string value for kind. |
| `target_commit` | string | string value for target_commit. |
| `branch` | string | string value for branch. |
| `requested_by` | string | string value for requested_by. |
| `requested_at` | datetime | datetime value for requested_at. |
| `targets` | dynamic | dynamic value for targets. |
| `status` | string | string value for status. |
| `commit_before` | string | string value for commit_before. |
| `commit_after` | string | string value for commit_after. |
| `message` | string | string value for message. |
| `ts` | datetime | Event timestamp (UTC). |
| `_v` | datetime | Mutable version stamp (UTC) used by *_current materialized views. |

### datapoint_catalog

Static metric and datapoint catalog definitions written once per YAML content SHA-256.

- Key: `node_id`, `catalog_hash`, `key`
- Domain: `ops` (`aictl/v2/ops`)
- Write mode: `append_once`
- Version column: none
- Tombstone column: none
- Partition: `none`
- Ingestion: `streaming`
- Retention class: `history` (default 365d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `catalog_hash` | string | string value for catalog_hash. |
| `key` | string | string value for key. |
| `label` | string | string value for label. |
| `tab` | string | string value for tab. |
| `section` | string | string value for section. |
| `explanation` | string | string value for explanation. |
| `source_static` | string | string value for source_static. |
| `source_type` | string | string value for source_type. |
| `unit` | string | string value for unit. |
| `update_freq` | string | string value for update_freq. |
| `otel_metric` | string | string value for otel_metric. |
| `dynamic_source` | bool | bool value for dynamic_source. |
| `query` | string | string value for query. |
| `calc` | string | string value for calc. |
| `updated_at` | datetime | datetime value for updated_at. |

### session_sources

Per-file ingestion progress, reader version watermarks, and extracted feature lists.

- Key: `node_id`, `source_file`
- Domain: `ops` (`aictl/v2/ops`)
- Write mode: `mutable`
- Version column: `_v`
- Tombstone column: none
- Partition: `none`
- Ingestion: `streaming`
- Retention class: `history` (default 365d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `source_file` | string | string value for source_file. |
| `session_id` | string | Session identifier. |
| `tool` | string | string value for tool. |
| `reader_version` | long | long value for reader_version. |
| `size_bytes` | long | long value for size_bytes. |
| `mtime` | datetime | datetime value for mtime. |
| `bytes_read` | long | long value for bytes_read. |
| `status` | string | string value for status. |
| `indexed_at` | datetime | datetime value for indexed_at. |
| `_v` | datetime | Mutable version stamp (UTC) used by *_current materialized views. |
| `extracted_features` | dynamic | dynamic value for extracted_features. |

### schema_observations

Continuous schema-drift and new-field discovery catalog recording observed keys, unknown keys, and value types per tool, version, and source.

- Key: `node_id`, `tool`, `cli_version`, `source_kind`, `entity_type`
- Domain: `ops` (`aictl/v2/ops`)
- Write mode: `mutable`
- Version column: `_v`
- Tombstone column: none
- Partition: `none`
- Ingestion: `streaming`
- Retention class: `history` (default 365d)

| column | type | meaning |
|---|---|---|
| `node_id` | string | Reporting node identifier. |
| `tool` | string | string value for tool. |
| `cli_version` | string | string value for cli_version. |
| `source_kind` | string | string value for source_kind. |
| `entity_type` | string | string value for entity_type. |
| `observed_keys` | dynamic | dynamic value for observed_keys. |
| `unknown_keys` | dynamic | dynamic value for unknown_keys. |
| `key_types` | dynamic | dynamic value for key_types. |
| `sample_count` | long | long value for sample_count. |
| `first_seen_at` | datetime | datetime value for first_seen_at. |
| `last_seen_at` | datetime | datetime value for last_seen_at. |
| `_v` | datetime | Mutable version stamp (UTC) used by *_current materialized views. |

### OTELTraces

Raw OpenTelemetry spans with unified real DurationMs and native dynamic array columns.

- Key: `node_id`, `RowKey`
- Domain: `otel` (`aictl/v2/otel`)
- Write mode: `append_once`
- Version column: none
- Tombstone column: none
- Partition: `session_time`
- Ingestion: `streaming`
- Retention class: `runtime` (default 30d)

| column | type | meaning |
|---|---|---|
| `TraceID` | string | string value for TraceID. |
| `SpanID` | string | string value for SpanID. |
| `ParentID` | string | string value for ParentID. |
| `SpanName` | string | string value for SpanName. |
| `SpanStatus` | string | string value for SpanStatus. |
| `SpanKind` | string | string value for SpanKind. |
| `StartTime` | datetime | datetime value for StartTime. |
| `EndTime` | datetime | datetime value for EndTime. |
| `ResourceAttributes` | dynamic | dynamic value for ResourceAttributes. |
| `TraceAttributes` | dynamic | dynamic value for TraceAttributes. |
| `Events` | dynamic | dynamic value for Events. |
| `Links` | dynamic | dynamic value for Links. |
| `SpanStatusMessage` | string | string value for SpanStatusMessage. |
| `DurationMs` | real | real value for DurationMs. |
| `SessionId` | string | string value for SessionId. |
| `Tool` | string | string value for Tool. |
| `Model` | string | string value for Model. |
| `MachineId` | string | string value for MachineId. |
| `RowKey` | string | string value for RowKey. |
| `TurnId` | string | string value for TurnId. |
| `OperationName` | string | string value for OperationName. |
| `AgentName` | string | string value for AgentName. |
| `ToolName` | string | string value for ToolName. |
| `ToolCallId` | string | string value for ToolCallId. |
| `InputTokens` | long | long value for InputTokens. |
| `OutputTokens` | long | long value for OutputTokens. |
| `CacheReadInputTokens` | long | long value for CacheReadInputTokens. |
| `CacheWriteInputTokens` | long | long value for CacheWriteInputTokens. |
| `ReasoningOutputTokens` | long | long value for ReasoningOutputTokens. |
| `ReportedSkillNames` | dynamic | dynamic value for ReportedSkillNames. |
| `ReportedMcpServers` | dynamic | dynamic value for ReportedMcpServers. |
| `ReportedContext` | dynamic | dynamic value for ReportedContext. |
| `node_id` | string | Reporting node identifier. |
| `ResponseId` | string | string value for ResponseId. |
| `RequestId` | string | string value for RequestId. |
| `PreviousResponseId` | string | string value for PreviousResponseId. |
| `ConversationId` | string | string value for ConversationId. |
| `InteractionId` | string | string value for InteractionId. |
| `Initiator` | string | string value for Initiator. |
| `ProviderName` | string | string value for ProviderName. |
| `ResponseModel` | string | string value for ResponseModel. |
| `FinishReasons` | dynamic | dynamic value for FinishReasons. |
| `ErrorType` | string | string value for ErrorType. |
| `HttpStatusCode` | long | long value for HttpStatusCode. |
| `ToolType` | string | string value for ToolType. |
| `ToolInputChars` | long | long value for ToolInputChars. |
| `ToolResultChars` | long | long value for ToolResultChars. |
| `McpServer` | string | string value for McpServer. |
| `McpToolName` | string | string value for McpToolName. |
| `SkillName` | string | string value for SkillName. |
| `AgentId` | string | string value for AgentId. |
| `ParentAgentId` | string | string value for ParentAgentId. |
| `AgentType` | string | string value for AgentType. |
| `CopilotCost` | real | real value for CopilotCost. |
| `CopilotNanoAiu` | long | long value for CopilotNanoAiu. |
| `ServerDurationMs` | real | real value for ServerDurationMs. |
| `TimeToFirstChunkMs` | real | real value for TimeToFirstChunkMs. |
| `TurnCount` | long | long value for TurnCount. |
| `ProcessExitCode` | long | long value for ProcessExitCode. |
| `AppVersion` | string | string value for AppVersion. |
| `ReportedCustomAgentNames` | dynamic | dynamic value for ReportedCustomAgentNames. |

### OTELPayloads

Chunked spilled payloads for oversized OpenTelemetry attributes.

- Key: `node_id`, `PayloadId`, `ChunkNo`
- Domain: `otel` (`aictl/v2/otel`)
- Write mode: `append_once`
- Version column: none
- Tombstone column: none
- Partition: `session_time`
- Ingestion: `streaming`
- Retention class: `runtime` (default 30d)

| column | type | meaning |
|---|---|---|
| `Timestamp` | datetime | datetime value for Timestamp. |
| `PayloadId` | string | string value for PayloadId. |
| `ChunkNo` | long | long value for ChunkNo. |
| `ChunkCount` | long | long value for ChunkCount. |
| `TotalBytes` | long | long value for TotalBytes. |
| `PayloadKind` | string | string value for PayloadKind. |
| `SourceTable` | string | string value for SourceTable. |
| `SourceRowKey` | string | string value for SourceRowKey. |
| `SourceField` | string | string value for SourceField. |
| `SessionId` | string | string value for SessionId. |
| `Tool` | string | string value for Tool. |
| `MachineId` | string | string value for MachineId. |
| `Text` | string | string value for Text. |
| `node_id` | string | Reporting node identifier. |

### OTELLogs

Raw OpenTelemetry log records with unified long SeverityNumber and real DurationMs.

- Key: `node_id`, `RowKey`
- Domain: `otel` (`aictl/v2/otel`)
- Write mode: `append_once`
- Version column: none
- Tombstone column: none
- Partition: `session_time`
- Ingestion: `streaming`
- Retention class: `runtime` (default 30d)

| column | type | meaning |
|---|---|---|
| `Timestamp` | datetime | datetime value for Timestamp. |
| `ObservedTimestamp` | datetime | datetime value for ObservedTimestamp. |
| `TraceID` | string | string value for TraceID. |
| `SpanID` | string | string value for SpanID. |
| `SeverityText` | string | string value for SeverityText. |
| `SeverityNumber` | long | long value for SeverityNumber. |
| `Body` | string | string value for Body. |
| `ResourceAttributes` | dynamic | dynamic value for ResourceAttributes. |
| `LogsAttributes` | dynamic | dynamic value for LogsAttributes. |
| `EventName` | string | string value for EventName. |
| `SessionId` | string | string value for SessionId. |
| `Tool` | string | string value for Tool. |
| `Model` | string | string value for Model. |
| `MachineId` | string | string value for MachineId. |
| `RowKey` | string | string value for RowKey. |
| `node_id` | string | Reporting node identifier. |
| `EventSequence` | long | long value for EventSequence. |
| `PromptId` | string | string value for PromptId. |
| `ConversationId` | string | string value for ConversationId. |
| `InputTokens` | long | long value for InputTokens. |
| `OutputTokens` | long | long value for OutputTokens. |
| `CacheReadInputTokens` | long | long value for CacheReadInputTokens. |
| `CacheWriteInputTokens` | long | long value for CacheWriteInputTokens. |
| `ReasoningOutputTokens` | long | long value for ReasoningOutputTokens. |
| `CostUsd` | real | real value for CostUsd. |
| `DurationMs` | real | real value for DurationMs. |
| `TimeToFirstTokenMs` | real | real value for TimeToFirstTokenMs. |
| `ToolName` | string | string value for ToolName. |
| `ToolCallId` | string | string value for ToolCallId. |
| `McpServer` | string | string value for McpServer. |
| `McpToolName` | string | string value for McpToolName. |
| `SkillName` | string | string value for SkillName. |
| `Success` | bool | bool value for Success. |
| `Error` | string | string value for Error. |
| `ErrorType` | string | string value for ErrorType. |
| `StatusCode` | long | long value for StatusCode. |
| `Attempt` | long | long value for Attempt. |
| `Decision` | string | string value for Decision. |
| `DecisionSource` | string | string value for DecisionSource. |
| `AgentId` | string | string value for AgentId. |
| `AgentName` | string | string value for AgentName. |
| `AgentType` | string | string value for AgentType. |
| `ParentAgentId` | string | string value for ParentAgentId. |
| `RequestId` | string | string value for RequestId. |
| `ResponseId` | string | string value for ResponseId. |
| `FinishReason` | string | string value for FinishReason. |
| `PromptLength` | long | long value for PromptLength. |
| `ToolInputChars` | long | long value for ToolInputChars. |
| `ToolResultBytes` | long | long value for ToolResultBytes. |
| `Speed` | string | string value for Speed. |
| `AppVersion` | string | string value for AppVersion. |
| `TerminalType` | string | string value for TerminalType. |
| `OrganizationId` | string | string value for OrganizationId. |
| `UserAccountUuid` | string | string value for UserAccountUuid. |

### OTELMetrics

Short-retention (7d) OpenTelemetry metric points (filtering empty-SessionId SDK histogram bucket spam by default).

- Key: `node_id`, `RowKey`
- Domain: `otel` (`aictl/v2/otel`)
- Write mode: `append_once`
- Version column: none
- Tombstone column: none
- Partition: `time`
- Ingestion: `streaming`
- Retention class: `ephemeral_7d` (default 7d)

| column | type | meaning |
|---|---|---|
| `Timestamp` | datetime | datetime value for Timestamp. |
| `MetricName` | string | string value for MetricName. |
| `MetricType` | string | string value for MetricType. |
| `MetricUnit` | string | string value for MetricUnit. |
| `MetricDescription` | string | string value for MetricDescription. |
| `MetricValue` | real | real value for MetricValue. |
| `Host` | string | string value for Host. |
| `ResourceAttributes` | dynamic | dynamic value for ResourceAttributes. |
| `MetricAttributes` | dynamic | dynamic value for MetricAttributes. |
| `StartTime` | datetime | datetime value for StartTime. |
| `Temporality` | string | string value for Temporality. |
| `Monotonic` | bool | bool value for Monotonic. |
| `SessionId` | string | string value for SessionId. |
| `Tool` | string | string value for Tool. |
| `Model` | string | string value for Model. |
| `MachineId` | string | string value for MachineId. |
| `RowKey` | string | string value for RowKey. |
| `node_id` | string | Reporting node identifier. |
| `Type` | string | string value for Type. |
| `TokenType` | string | string value for TokenType. |
| `OperationName` | string | string value for OperationName. |
| `ProviderName` | string | string value for ProviderName. |
| `ToolName` | string | string value for ToolName. |
| `McpServer` | string | string value for McpServer. |
| `Decision` | string | string value for Decision. |
| `DecisionSource` | string | string value for DecisionSource. |
| `Language` | string | string value for Language. |
| `AgentName` | string | string value for AgentName. |
| `Success` | bool | bool value for Success. |
| `ErrorType` | string | string value for ErrorType. |
| `AppVersion` | string | string value for AppVersion. |
| `TerminalType` | string | string value for TerminalType. |
| `OrganizationId` | string | string value for OrganizationId. |
| `UserAccountUuid` | string | string value for UserAccountUuid. |
