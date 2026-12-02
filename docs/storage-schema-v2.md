# aictl v2 storage schema (Kusto, Layout 15)

Canonical contract for KQL queries and writers targeting an `aictl_v2` database (`LAYOUT_VERSION = 15`, `COMPATIBLE_SINCE = 15`).
The authoritative definitions live in `src/aictl/stores/kusto/v2/` (`tables.py`, `views.py`, `layout.py`, `schema.py`, `writer.py`) and are guarded by `test/test_kusto_v2_schema.py` and `test/test_kusto_v2_writer.py`.
For the design rationale, VS Code storage map, and phased migration plan, see [`docs/kusto-v2-schema-plan.md`](kusto-v2-schema-plan.md) and [`docs/vscode-chat-storage-information-map.md`](vscode-chat-storage-information-map.md).

## Layout version

- Current layout: `LAYOUT_VERSION = 15`
- Compatible since: `COMPATIBLE_SINCE = 15`
- Table count: `52` shared physical tables (no per-node `T__<node_key>` split)
- Materialized views: `19` native views (`14` entity `*_current` + `5` aggregate rollups)
- Schema fingerprint: `eb00bd684e0044d60d1dd8d926ace4292c5d1eb3e01804e681db99ea31bbddc1`

| layout | breaks compatibility | change |
|---|---|---|
| 15 | yes | Ground-up Kusto v2 backend (aictl_v2): 52 unified shared physical tables across 6 domains with composite (UniformRange(ts, 1d), Hash(session_id, 64)) partitioning, immutable natural keys without mutable project, append-once completed facts paired with a 2h live_inflight table, 19 native Kusto materialized views (14 entity *_current + 5 aggregate rollups replacing TotalsKeeper), universal SHA-256 content_blobs, universal ext:dynamic overflow bags and schema_observations drift discovery, external-signal tables (workspace_file_changes, git_head_moves, session_aliases), dual model/model_raw and separated nano_aiu/billed_cost_usd/estimated_list_usd, multi-tool capability contracts, and strict null semantics without legacy SQLite columns. |

## Core conventions

- **Shared physical tables:** All nodes write into the same 52 physical tables, keyed first by `node_id`. Mutable `project` is never part of a primary key.
- **Append-once facts vs. mutable state:** Completed fact tables (`write_mode = append_once`) carry no `_v` or `_deleted` column and are written once on completion. In-progress live activity goes to `live_inflight` (`2h` retention). Mutable dimension and state tables (`write_mode = mutable`) stamp `_v:datetime` and are read through their native `*_current` materialized views.
- **Forward-compatible extensibility:** Every core session table carries `ext:dynamic` for unmapped/future fields, `sessions` carries `capabilities` and `observed_sources`, `schema_observations` tracks newly observed keys and drift across tool upgrades, and `KustoV2Writer(sanitize=True)` degrades missing or drifted fields safely to `null` + `ext._coerced` without dropping rows.
- **Composite partitioning:** High-volume session tables use `UniformRange(<time_column>, 1d)` plus `Hash(<session_column>, 64)` (`XxHash64`).
- **Strict types and nulls:** Every timestamp is a UTC `datetime`. Unreported numeric metrics, HTTP status codes, durations, and costs are `null`, never `0` or `0.0`. Structured payloads use native `dynamic`.
- **Billing and model identity:** Exact 64-bit AI-credit accounting uses `nano_aiu:long`; direct USD spend (`billed_cost_usd`) and credit list-price equivalents (`estimated_list_usd`) are always separate columns. Model names carry both `model_raw` and uniformly canonical `model`.

## Retention classes

| class | default | tables |
|---|---|---|
| `history` | 365d | `agents`, `autopilot_objectives`, `cache_diagnostics`, `compactions_and_rollovers`, `context_lists`, `data_quality_status`, `datapoint_catalog`, `file_events`, `fusion_phases`, `fusion_runs`, `git_head_moves`, `hook_executions`, `investigation_items`, `investigation_sections`, `investigations`, `permission_events`, `requests`, `schema_observations`, `schema_version`, `session_aliases`, `session_artifacts`, `session_commits`, `session_config_events`, `session_context_items`, `session_folders`, `session_processes`, `session_sources`, `session_timeline`, `session_turns`, `sessions`, `skill_uses`, `tool_invocations`, `update_requests`, `workflow_credit_charges`, `workflow_runs` |
| `message` | 180d | `session_messages` |
| `thinking` | 180d | `session_thinking` |
| `tool_io` | 30d | `tool_io_text` |
| `digests` | 365d | `session_digests` |
| `blobs` | 180d | `content_blobs` |
| `config` | 90d | `tool_config_snapshots` |
| `runtime` | 30d | `OTELLogs`, `OTELPayloads`, `OTELTraces`, `process_snapshots`, `system_snapshots`, `workspace_file_changes` |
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
| `tool` | string | String value for tool. |
| `producer` | string | String value for producer. |
| `cli_version` | string | String value for cli_version. |
| `client_name` | string | String value for client_name. |
| `last_client_name` | string | String value for last_client_name. |
| `source` | string | String value for source. |
| `data_quality` | string | String value for data_quality. |
| `quality_reason` | string | String value for quality_reason. |
| `parent_session_id` | string | String value for parent_session_id. |
| `parent_agent_task_id` | string | String value for parent_agent_task_id. |
| `resumed_from` | string | String value for resumed_from. |
| `merged_into` | string | String value for merged_into. |
| `fork_count` | long | 64-bit integer value for fork_count. |
| `mc_session_id` | string | String value for mc_session_id. |
| `mc_task_id` | string | String value for mc_task_id. |
| `mc_last_event_id` | string | String value for mc_last_event_id. |
| `remote_steerable` | bool | Boolean flag for remote_steerable. |
| `cwd` | string | String value for cwd. |
| `project_path` | string | String value for project_path. |
| `git_root` | string | String value for git_root. |
| `repository` | string | String value for repository. |
| `host_type` | string | String value for host_type. |
| `repository_host` | string | String value for repository_host. |
| `git_branch` | string | String value for git_branch. |
| `head_commit` | string | String value for head_commit. |
| `base_commit` | string | String value for base_commit. |
| `title` | string | String value for title. |
| `title_source` | string | String value for title_source. |
| `user_named` | bool | Boolean flag for user_named. |
| `summary` | string | String value for summary. |
| `summary_count` | long | 64-bit integer value for summary_count. |
| `started_at` | datetime | Start timestamp (UTC). |
| `ended_at` | datetime | End timestamp (UTC); null while running or unknown. |
| `last_activity_at` | datetime | Latest session activity timestamp (UTC). |
| `end_reason` | string | String value for end_reason. |
| `resume_count` | long | 64-bit integer value for resume_count. |
| `pid` | long | 64-bit integer value for pid. |
| `initial_model` | string | String value for initial_model. |
| `initial_model_raw` | string | String value for initial_model_raw. |
| `final_model` | string | String value for final_model. |
| `final_model_raw` | string | String value for final_model_raw. |
| `initial_effort` | string | String value for initial_effort. |
| `initial_context_tier` | string | String value for initial_context_tier. |
| `auto_tier` | string | String value for auto_tier. |
| `last_mode` | string | String value for last_mode. |
| `modes` | dynamic | Structured JSON object or array for modes. |
| `permission_modes` | dynamic | Structured JSON object or array for permission_modes. |
| `sandbox_policy_hash` | string | String value for sandbox_policy_hash. |
| `events_file_bytes` | long | 64-bit integer value for events_file_bytes. |
| `task_complete` | bool | Boolean flag for task_complete. |
| `request_count` | long | 64-bit integer value for request_count. |
| `turn_count` | long | 64-bit integer value for turn_count. |
| `tool_call_count` | long | 64-bit integer value for tool_call_count. |
| `subagent_count` | long | 64-bit integer value for subagent_count. |
| `workflow_run_count` | long | 64-bit integer value for workflow_run_count. |
| `workflow_failed_count` | long | 64-bit integer value for workflow_failed_count. |
| `compaction_count` | long | 64-bit integer value for compaction_count. |
| `error_count` | long | 64-bit integer value for error_count. |
| `abort_count` | long | 64-bit integer value for abort_count. |
| `hook_runs` | long | 64-bit integer value for hook_runs. |
| `hook_failures` | long | 64-bit integer value for hook_failures. |
| `input_tokens` | long | 64-bit integer value for input_tokens. |
| `output_tokens` | long | 64-bit integer value for output_tokens. |
| `cache_read_tokens` | long | 64-bit integer value for cache_read_tokens. |
| `cache_creation_tokens` | long | 64-bit integer value for cache_creation_tokens. |
| `thinking_tokens` | long | 64-bit integer value for thinking_tokens. |
| `nano_aiu` | long | Exact 64-bit integer AI-credit accounting units (1e9 nano_aiu = 1 AI credit). |
| `premium_requests` | real | premium_requests numeric measurement (units defined by metric or provider). |
| `billed_cost_usd` | real | Direct provider-billed USD cost; null for credit-billed or unpriced calls. |
| `estimated_list_usd` | real | Estimated vendor list-price USD equivalent; null when unpriced. |
| `cost_quality` | string | String value for cost_quality. |
| `unpriced_models` | dynamic | Structured JSON object or array for unpriced_models. |
| `reported_api_ms` | real | reported_api_ms duration in milliseconds. |
| `reported_tool_ms` | real | reported_tool_ms duration in milliseconds. |
| `lines_added` | long | 64-bit integer value for lines_added. |
| `lines_removed` | long | 64-bit integer value for lines_removed. |
| `files_changed` | long | 64-bit integer value for files_changed. |
| `todos_total` | long | 64-bit integer value for todos_total. |
| `todos_completed` | long | 64-bit integer value for todos_completed. |
| `pr_refs` | dynamic | Structured JSON object or array for pr_refs. |
| `commit_refs` | dynamic | Structured JSON object or array for commit_refs. |
| `issue_refs` | dynamic | Structured JSON object or array for issue_refs. |
| `models_summary` | dynamic | Structured JSON object or array for models_summary. |
| `ext` | dynamic | Overflow JSON object capturing unmapped/future fields and tolerant-coercion metadata. |
| `_v` | datetime | Monotonic writer version timestamp (UTC) for arg_max deduplication. |
| `_deleted` | bool | Tombstone flag (true deletes the key). |
| `surface` | string | Client surface (cli, desktop, vscode, acp, autopilot, sdk) decoupled from tool family. |
| `observed_sources` | dynamic | JSON array of signal sources observed for this session. |
| `capabilities` | dynamic | JSON capability/granularity map enabling adaptive UI rendering and honest fleet denominators. |
| `rate_limits` | dynamic | JSON provider rate-limit window metadata (e.g. Claude 5h/7d quotas). |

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
| `event_id` | string | String value for event_id. |
| `ts` | datetime | Event timestamp (UTC). |
| `tool` | string | String value for tool. |
| `agent_id` | string | String value for agent_id. |
| `interaction_id` | string | String value for interaction_id. |
| `turn_index` | long | 64-bit integer value for turn_index. |
| `kind` | string | String value for kind. |
| `trigger` | string | String value for trigger. |
| `content_blob_hash` | string | String value for content_blob_hash. |
| `detail` | dynamic | Structured JSON object or array for detail. |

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
| `tool` | string | String value for tool. |
| `rel_path` | string | String value for rel_path. |
| `category` | string | String value for category. |
| `agent_id` | string | String value for agent_id. |
| `size_bytes` | long | 64-bit integer value for size_bytes. |
| `mtime` | datetime | Filesystem modification timestamp (UTC). |
| `sha256` | string | String value for sha256. |
| `blob_hash` | string | String value for blob_hash. |
| `_v` | datetime | Monotonic writer version timestamp (UTC) for arg_max deduplication. |
| `_deleted` | bool | Tombstone flag (true deletes the key). |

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
| `tool` | string | String value for tool. |
| `folder` | string | String value for folder. |
| `recursive_signature` | string | String value for recursive_signature. |
| `files_total` | long | 64-bit integer value for files_total. |
| `bytes_total` | long | 64-bit integer value for bytes_total. |
| `custom_db_tables` | dynamic | Structured JSON object or array for custom_db_tables. |
| `scanned_at` | datetime | Directory scan timestamp (UTC). |
| `_v` | datetime | Monotonic writer version timestamp (UTC) for arg_max deduplication. |
| `_deleted` | bool | Tombstone flag (true deletes the key). |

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
| `alias_type` | string | String value for alias_type. |
| `alias_id` | string | String value for alias_id. |
| `session_id` | string | Session identifier. |
| `tool` | string | String value for tool. |
| `first_seen_at` | datetime | First observation timestamp (UTC). |
| `detail` | dynamic | Structured JSON object or array for detail. |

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
| `interaction_id` | string | String value for interaction_id. |
| `turn_index` | long | 64-bit integer value for turn_index. |
| `tool` | string | String value for tool. |
| `agent_id` | string | String value for agent_id. |
| `window_id` | string | String value for window_id. |
| `ts` | datetime | Event timestamp (UTC). |
| `ended_at` | datetime | End timestamp (UTC); null while running or unknown. |
| `duration_ms` | real | duration_ms duration in milliseconds. |
| `origin` | string | String value for origin. |
| `delivery_mode` | string | String value for delivery_mode. |
| `is_autopilot_continuation` | bool | Boolean flag for is_autopilot_continuation. |
| `agent_mode` | string | String value for agent_mode. |
| `permission_mode` | string | String value for permission_mode. |
| `aborted` | bool | Boolean flag for aborted. |
| `abort_reason` | string | String value for abort_reason. |
| `prompt_bytes` | long | 64-bit integer value for prompt_bytes. |
| `transformed_prompt_bytes` | long | 64-bit integer value for transformed_prompt_bytes. |
| `has_attachments` | bool | Boolean flag for has_attachments. |
| `attachment_count` | long | 64-bit integer value for attachment_count. |
| `own_request_count` | long | 64-bit integer value for own_request_count. |
| `subagent_request_count` | long | 64-bit integer value for subagent_request_count. |
| `tool_call_count` | long | 64-bit integer value for tool_call_count. |
| `error_count` | long | 64-bit integer value for error_count. |
| `api_error_count` | long | 64-bit integer value for api_error_count. |
| `ended_with_api_error` | bool | Boolean flag for ended_with_api_error. |
| `files_changed` | long | 64-bit integer value for files_changed. |
| `compactions` | long | 64-bit integer value for compactions. |
| `input_tokens` | long | 64-bit integer value for input_tokens. |
| `output_tokens` | long | 64-bit integer value for output_tokens. |
| `cache_read_tokens` | long | 64-bit integer value for cache_read_tokens. |
| `cache_creation_tokens` | long | 64-bit integer value for cache_creation_tokens. |
| `thinking_tokens` | long | 64-bit integer value for thinking_tokens. |
| `thinking_chars` | long | 64-bit integer value for thinking_chars. |
| `thinking_visible_blocks` | long | 64-bit integer value for thinking_visible_blocks. |
| `thinking_encrypted_only_blocks` | long | 64-bit integer value for thinking_encrypted_only_blocks. |
| `thinking_ms` | real | thinking_ms duration in milliseconds. |
| `nano_aiu` | long | Exact 64-bit integer AI-credit accounting units (1e9 nano_aiu = 1 AI credit). |
| `billed_cost_usd` | real | Direct provider-billed USD cost; null for credit-billed or unpriced calls. |
| `estimated_list_usd` | real | Estimated vendor list-price USD equivalent; null when unpriced. |
| `_v` | datetime | Monotonic writer version timestamp (UTC) for arg_max deduplication. |
| `_deleted` | bool | Tombstone flag (true deletes the key). |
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
| `request_key` | string | String value for request_key. |
| `ts` | datetime | Event timestamp (UTC). |
| `tool` | string | String value for tool. |
| `source` | string | String value for source. |
| `agent_id` | string | String value for agent_id. |
| `window_id` | string | String value for window_id. |
| `interaction_id` | string | String value for interaction_id. |
| `turn_index` | long | 64-bit integer value for turn_index. |
| `api_call_id` | string | Normalized model call identifier (coalescing usage.apiCallId and usage.accounting.usageId). |
| `usage_sequence` | long | 64-bit integer value for usage_sequence. |
| `service_request_id` | string | String value for service_request_id. |
| `provider_call_id` | string | String value for provider_call_id. |
| `logical_request_id` | string | String value for logical_request_id. |
| `message_id` | string | String value for message_id. |
| `fusion_id` | string | String value for fusion_id. |
| `fusion_phase_id` | string | String value for fusion_phase_id. |
| `workflow_run_id` | string | String value for workflow_run_id. |
| `initiator` | string | String value for initiator. |
| `interaction_type` | string | String value for interaction_type. |
| `attempt_index` | long | 64-bit integer value for attempt_index. |
| `retry_index` | long | 64-bit integer value for retry_index. |
| `model` | string | Canonical normalized model identifier (consistent across all tables). |
| `model_raw` | string | Exact unnormalized model identifier reported by the tool or provider. |
| `requested_model` | string | String value for requested_model. |
| `response_model` | string | String value for response_model. |
| `provider_id` | string | String value for provider_id. |
| `provider_kind` | string | String value for provider_kind. |
| `api_endpoint` | string | String value for api_endpoint. |
| `transport` | string | String value for transport. |
| `inference_gateway` | string | String value for inference_gateway. |
| `frontier_source` | string | String value for frontier_source. |
| `is_auto` | bool | Boolean flag for is_auto. |
| `is_byok` | bool | Boolean flag for is_byok. |
| `after_resume` | bool | Boolean flag for after_resume. |
| `rte` | bool | Boolean flag for rte. |
| `effort` | string | String value for effort. |
| `reasoning_summary_mode` | string | String value for reasoning_summary_mode. |
| `context_tier` | string | String value for context_tier. |
| `input_tokens` | long | 64-bit integer value for input_tokens. |
| `output_tokens` | long | 64-bit integer value for output_tokens. |
| `cache_read_tokens` | long | 64-bit integer value for cache_read_tokens. |
| `cache_creation_tokens` | long | 64-bit integer value for cache_creation_tokens. |
| `cache_creation_1h_tokens` | long | 64-bit integer value for cache_creation_1h_tokens. |
| `thinking_tokens` | long | 64-bit integer value for thinking_tokens. |
| `tool_tokens` | long | 64-bit integer value for tool_tokens. |
| `max_prompt_tokens` | long | 64-bit integer value for max_prompt_tokens. |
| `cache_details_reported` | bool | Boolean flag for cache_details_reported. |
| `cache_ttl_seconds` | long | 64-bit integer value for cache_ttl_seconds. |
| `cache_policy_ttl_seconds` | long | 64-bit integer value for cache_policy_ttl_seconds. |
| `cache_expires_at` | datetime | Provider prompt-cache expiration timestamp (UTC). |
| `nano_aiu` | long | Exact 64-bit integer AI-credit accounting units (1e9 nano_aiu = 1 AI credit). |
| `premium_multiplier` | real | premium_multiplier numeric measurement (units defined by metric or provider). |
| `ai_credits_status` | string | String value for ai_credits_status. |
| `billed_cost_usd` | real | Direct provider-billed USD cost; null for credit-billed or unpriced calls. |
| `estimated_list_usd` | real | Estimated vendor list-price USD equivalent; null when unpriced. |
| `token_pricing` | dynamic | Structured JSON object or array for token_pricing. |
| `duration_ms` | real | duration_ms duration in milliseconds. |
| `ttft_ms` | real | ttft_ms duration in milliseconds. |
| `output_ttft_ms` | real | output_ttft_ms duration in milliseconds. |
| `inter_token_latency_ms` | real | inter_token_latency_ms duration in milliseconds. |
| `thinking_ms` | real | thinking_ms duration in milliseconds. |
| `request_body_bytes` | long | 64-bit integer value for request_body_bytes. |
| `request_body_wire_bytes` | long | 64-bit integer value for request_body_wire_bytes. |
| `request_body_encoding` | string | String value for request_body_encoding. |
| `thinking_provider` | string | String value for thinking_provider. |
| `thinking_chars` | long | 64-bit integer value for thinking_chars. |
| `thinking_visible_blocks` | long | 64-bit integer value for thinking_visible_blocks. |
| `thinking_encrypted_only_blocks` | long | 64-bit integer value for thinking_encrypted_only_blocks. |
| `thinking_has_signature` | bool | Boolean flag for thinking_has_signature. |
| `thinking_dropped_blocks` | long | 64-bit integer value for thinking_dropped_blocks. |
| `available_tools` | long | 64-bit integer value for available_tools. |
| `num_tool_calls` | long | 64-bit integer value for num_tool_calls. |
| `custom_tool_call_count` | long | 64-bit integer value for custom_tool_call_count. |
| `orphan_tool_call_count` | long | 64-bit integer value for orphan_tool_call_count. |
| `unmatched_tool_result_count` | long | 64-bit integer value for unmatched_tool_result_count. |
| `tool_counts` | dynamic | Structured JSON object or array for tool_counts. |
| `server_tools` | dynamic | Structured JSON object or array for server_tools. |
| `content_filter_triggered` | bool | Boolean flag for content_filter_triggered. |
| `attribution_mcp_server` | string | String value for attribution_mcp_server. |
| `attribution_skill` | string | String value for attribution_skill. |
| `finish_reason` | string | String value for finish_reason. |
| `is_error` | bool | Boolean flag for is_error. |
| `http_status` | long | HTTP status code (100-599); null when unreported (never 0). |
| `error_type` | string | String value for error_type. |
| `error_code` | string | String value for error_code. |
| `provider_error_code` | string | String value for provider_error_code. |
| `provider_error_type` | string | String value for provider_error_type. |
| `error_message` | string | String value for error_message. |
| `speed` | string | String value for speed. |
| `inference_geo` | string | String value for inference_geo. |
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
| `thinking_key` | string | String value for thinking_key. |
| `ts` | datetime | Event timestamp (UTC). |
| `tool` | string | String value for tool. |
| `agent_id` | string | String value for agent_id. |
| `window_id` | string | String value for window_id. |
| `interaction_id` | string | String value for interaction_id. |
| `turn_index` | long | 64-bit integer value for turn_index. |
| `request_key` | string | String value for request_key. |
| `api_call_id` | string | Normalized model call identifier (coalescing usage.apiCallId and usage.accounting.usageId). |
| `message_id` | string | String value for message_id. |
| `block_index` | long | 64-bit integer value for block_index. |
| `model` | string | Canonical normalized model identifier (consistent across all tables). |
| `model_raw` | string | Exact unnormalized model identifier reported by the tool or provider. |
| `provider` | string | String value for provider. |
| `block_kind` | string | String value for block_kind. |
| `has_encrypted_content` | bool | Boolean flag for has_encrypted_content. |
| `encrypted_bytes` | long | 64-bit integer value for encrypted_bytes. |
| `has_signature` | bool | Boolean flag for has_signature. |
| `opaque_id` | string | String value for opaque_id. |
| `chars` | long | 64-bit integer value for chars. |
| `text` | string | String value for text. |
| `blob_hash` | string | String value for blob_hash. |
| `duration_ms` | real | duration_ms duration in milliseconds. |
| `title` | string | String value for title. |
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
| `message_key` | string | String value for message_key. |
| `ts` | datetime | Event timestamp (UTC). |
| `tool` | string | String value for tool. |
| `agent_id` | string | String value for agent_id. |
| `window_id` | string | String value for window_id. |
| `interaction_id` | string | String value for interaction_id. |
| `turn_index` | long | 64-bit integer value for turn_index. |
| `request_key` | string | String value for request_key. |
| `api_call_id` | string | Normalized model call identifier (coalescing usage.apiCallId and usage.accounting.usageId). |
| `message_id` | string | String value for message_id. |
| `originating_message_id` | string | String value for originating_message_id. |
| `role` | string | String value for role. |
| `source` | string | String value for source. |
| `phase` | string | String value for phase. |
| `delivery_mode` | string | String value for delivery_mode. |
| `is_autopilot_continuation` | bool | Boolean flag for is_autopilot_continuation. |
| `parent_agent_task_id` | string | String value for parent_agent_task_id. |
| `text_bytes` | long | 64-bit integer value for text_bytes. |
| `transformed_bytes` | long | 64-bit integer value for transformed_bytes. |
| `text` | string | String value for text. |
| `blob_hash` | string | String value for blob_hash. |
| `attachments` | dynamic | Structured JSON object or array for attachments. |
| `causal_dependencies` | dynamic | Structured JSON object or array for causal_dependencies. |
| `tool_request_ids` | dynamic | Structured JSON object or array for tool_request_ids. |
| `prompt_files` | dynamic | Structured JSON object or array for prompt_files. |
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
| `seq` | long | 64-bit integer value for seq. |
| `ts` | datetime | Event timestamp (UTC). |
| `event_id` | string | String value for event_id. |
| `parent_event_id` | string | String value for parent_event_id. |
| `event_type` | string | String value for event_type. |
| `kind` | string | String value for kind. |
| `phase` | string | String value for phase. |
| `tool` | string | String value for tool. |
| `agent_id` | string | String value for agent_id. |
| `window_id` | string | String value for window_id. |
| `interaction_id` | string | String value for interaction_id. |
| `turn_index` | long | 64-bit integer value for turn_index. |
| `api_call_id` | string | Normalized model call identifier (coalescing usage.apiCallId and usage.accounting.usageId). |
| `tool_call_id` | string | String value for tool_call_id. |
| `entity_table` | string | String value for entity_table. |
| `entity_key` | string | String value for entity_key. |
| `name` | string | String value for name. |
| `status` | string | String value for status. |
| `duration_ms` | real | duration_ms duration in milliseconds. |
| `context_tokens` | long | 64-bit integer value for context_tokens. |
| `context_limit` | long | 64-bit integer value for context_limit. |
| `preview` | string | String value for preview. |
| `trace_id` | string | String value for trace_id. |
| `span_id` | string | String value for span_id. |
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
| `blob_hash` | string | String value for blob_hash. |
| `chunk_no` | long | 64-bit integer value for chunk_no. |
| `chunk_count` | long | 64-bit integer value for chunk_count. |
| `content_kind` | string | String value for content_kind. |
| `size_bytes` | long | 64-bit integer value for size_bytes. |
| `content` | string | String value for content. |
| `first_seen_at` | datetime | First observation timestamp (UTC). |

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
| `tool_call_id` | string | String value for tool_call_id. |
| `ts` | datetime | Event timestamp (UTC). |
| `completed_at` | datetime | Completion timestamp (UTC); null while incomplete. |
| `duration_ms` | real | duration_ms duration in milliseconds. |
| `confirm_wait_ms` | real | confirm_wait_ms duration in milliseconds. |
| `tool` | string | String value for tool. |
| `source` | string | String value for source. |
| `agent_id` | string | String value for agent_id. |
| `window_id` | string | String value for window_id. |
| `interaction_id` | string | String value for interaction_id. |
| `turn_index` | long | 64-bit integer value for turn_index. |
| `request_key` | string | String value for request_key. |
| `api_call_id` | string | Normalized model call identifier (coalescing usage.apiCallId and usage.accounting.usageId). |
| `fusion_id` | string | String value for fusion_id. |
| `fusion_phase_id` | string | String value for fusion_phase_id. |
| `tool_name` | string | String value for tool_name. |
| `tool_title` | string | String value for tool_title. |
| `intention_summary` | string | String value for intention_summary. |
| `category` | string | String value for category. |
| `detail_kind` | string | String value for detail_kind. |
| `detail` | string | String value for detail. |
| `mcp_server` | string | String value for mcp_server. |
| `mcp_tool` | string | String value for mcp_tool. |
| `mcp_config_source` | string | String value for mcp_config_source. |
| `mcp_transport` | string | String value for mcp_transport. |
| `target_kind` | string | String value for target_kind. |
| `target` | string | String value for target. |
| `command_name` | string | String value for command_name. |
| `command_sub` | string | String value for command_sub. |
| `command_chain` | string | String value for command_chain. |
| `url_host` | string | String value for url_host. |
| `search_path` | string | String value for search_path. |
| `arg_names` | dynamic | Structured JSON object or array for arg_names. |
| `read_offset` | long | 64-bit integer value for read_offset. |
| `read_limit` | long | 64-bit integer value for read_limit. |
| `input_bytes` | long | 64-bit integer value for input_bytes. |
| `output_bytes` | long | 64-bit integer value for output_bytes. |
| `is_error` | bool | Boolean flag for is_error. |
| `exit_code` | long | 64-bit integer value for exit_code. |
| `is_test_run` | bool | Boolean flag for is_test_run. |
| `test_label` | string | String value for test_label. |
| `is_edit` | bool | Boolean flag for is_edit. |
| `is_external` | bool | Boolean flag for is_external. |
| `is_user_requested` | bool | Boolean flag for is_user_requested. |
| `sandboxed` | bool | Boolean flag for sandboxed. |
| `rte` | bool | Boolean flag for rte. |
| `interrupted` | bool | Boolean flag for interrupted. |
| `confirm` | string | String value for confirm. |
| `error_code` | string | String value for error_code. |
| `error_summary` | string | String value for error_summary. |
| `error_remediation` | string | String value for error_remediation. |
| `telemetry_metrics` | dynamic | Structured JSON object or array for telemetry_metrics. |
| `telemetry_properties` | dynamic | Structured JSON object or array for telemetry_properties. |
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
| `tool_call_id` | string | String value for tool_call_id. |
| `ts` | datetime | Event timestamp (UTC). |
| `agent_id` | string | String value for agent_id. |
| `tool_name` | string | String value for tool_name. |
| `input` | dynamic | Structured JSON object or array for input. |
| `result_preview` | string | String value for result_preview. |
| `input_blob_hash` | string | String value for input_blob_hash. |
| `result_blob_hash` | string | String value for result_blob_hash. |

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
| `request_id` | string | String value for request_id. |
| `ts` | datetime | Event timestamp (UTC). |
| `completed_at` | datetime | Completion timestamp (UTC); null while incomplete. |
| `wait_ms` | real | wait_ms duration in milliseconds. |
| `tool` | string | String value for tool. |
| `agent_id` | string | String value for agent_id. |
| `interaction_id` | string | String value for interaction_id. |
| `turn_index` | long | 64-bit integer value for turn_index. |
| `tool_call_id` | string | String value for tool_call_id. |
| `agent_mode` | string | String value for agent_mode. |
| `permission_mode` | string | String value for permission_mode. |
| `kind` | string | String value for kind. |
| `decision` | string | String value for decision. |
| `decision_source` | string | String value for decision_source. |
| `intention` | string | String value for intention. |
| `assisted_approval_status` | string | String value for assisted_approval_status. |
| `assisted_approval_reason` | string | String value for assisted_approval_reason. |
| `request_sandbox_bypass` | bool | Boolean flag for request_sandbox_bypass. |
| `sandbox_bypass_reason` | string | String value for sandbox_bypass_reason. |
| `sandbox_path_grant` | dynamic | Structured JSON object or array for sandbox_path_grant. |
| `has_write_redirection` | bool | Boolean flag for has_write_redirection. |
| `commands` | dynamic | Structured JSON object or array for commands. |
| `possible_paths` | dynamic | Structured JSON object or array for possible_paths. |
| `possible_urls` | dynamic | Structured JSON object or array for possible_urls. |
| `human_response_kind` | string | String value for human_response_kind. |
| `was_freeform` | bool | Boolean flag for was_freeform. |
| `recovery_episode_id` | string | String value for recovery_episode_id. |
| `recovery_attempts` | dynamic | Structured JSON object or array for recovery_attempts. |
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
| `hook_call_id` | string | String value for hook_call_id. |
| `ts` | datetime | Event timestamp (UTC). |
| `duration_ms` | real | duration_ms duration in milliseconds. |
| `overhead_ms` | real | overhead_ms duration in milliseconds. |
| `tool` | string | String value for tool. |
| `source` | string | String value for source. |
| `agent_id` | string | String value for agent_id. |
| `interaction_id` | string | String value for interaction_id. |
| `turn_index` | long | 64-bit integer value for turn_index. |
| `tool_call_id` | string | String value for tool_call_id. |
| `tool_name` | string | String value for tool_name. |
| `hook_type` | string | String value for hook_type. |
| `success` | bool | Boolean flag for success. |
| `decision` | string | String value for decision. |
| `exit_code` | long | 64-bit integer value for exit_code. |
| `stop_reason` | string | String value for stop_reason. |
| `error_message` | string | String value for error_message. |
| `error_source` | string | String value for error_source. |
| `payload_bytes` | long | 64-bit integer value for payload_bytes. |
| `stdout_bytes` | long | 64-bit integer value for stdout_bytes. |
| `stderr_bytes` | long | 64-bit integer value for stderr_bytes. |
| `command_hash` | string | String value for command_hash. |
| `payload` | dynamic | Structured JSON object or array for payload. |
| `output_blob_hash` | string | String value for output_blob_hash. |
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
| `file_event_key` | string | String value for file_event_key. |
| `ts` | datetime | Event timestamp (UTC). |
| `tool` | string | String value for tool. |
| `agent_id` | string | String value for agent_id. |
| `interaction_id` | string | String value for interaction_id. |
| `turn_index` | long | 64-bit integer value for turn_index. |
| `tool_call_id` | string | String value for tool_call_id. |
| `tool_name` | string | String value for tool_name. |
| `action` | string | String value for action. |
| `path` | string | String value for path. |
| `mechanism` | string | String value for mechanism. |
| `actor` | string | String value for actor. |
| `lines_added` | long | 64-bit integer value for lines_added. |
| `lines_removed` | long | 64-bit integer value for lines_removed. |
| `before_blob_hash` | string | String value for before_blob_hash. |
| `after_blob_hash` | string | String value for after_blob_hash. |
| `before_bytes` | long | 64-bit integer value for before_bytes. |
| `after_bytes` | long | 64-bit integer value for after_bytes. |
| `before_source` | string | String value for before_source. |
| `after_source` | string | String value for after_source. |
| `detail` | dynamic | Structured JSON object or array for detail. |
| `source` | string | String value for source. |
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
| `sha` | string | String value for sha. |
| `ts` | datetime | Event timestamp (UTC). |
| `tool` | string | String value for tool. |
| `agent_id` | string | String value for agent_id. |
| `interaction_id` | string | String value for interaction_id. |
| `tool_call_id` | string | String value for tool_call_id. |
| `basis` | string | String value for basis. |
| `author_name` | string | String value for author_name. |
| `author_email` | string | String value for author_email. |
| `subject` | string | String value for subject. |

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
| `skill_event_id` | string | String value for skill_event_id. |
| `ts` | datetime | Event timestamp (UTC). |
| `tool` | string | String value for tool. |
| `agent_id` | string | String value for agent_id. |
| `interaction_id` | string | String value for interaction_id. |
| `turn_index` | long | 64-bit integer value for turn_index. |
| `tool_call_id` | string | String value for tool_call_id. |
| `event_kind` | string | String value for event_kind. |
| `name` | string | String value for name. |
| `trigger` | string | String value for trigger. |
| `source` | string | String value for source. |
| `path` | string | String value for path. |
| `plugin_name` | string | String value for plugin_name. |
| `plugin_version` | string | String value for plugin_version. |
| `model` | string | Canonical normalized model identifier (consistent across all tables). |
| `content_id` | string | String value for content_id. |
| `content_blob_hash` | string | String value for content_blob_hash. |
| `content_bytes` | long | 64-bit integer value for content_bytes. |
| `allowed_tools` | dynamic | Structured JSON object or array for allowed_tools. |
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
| `change_id` | string | String value for change_id. |
| `ts` | datetime | Event timestamp (UTC). |
| `repo` | string | String value for repo. |
| `path` | string | String value for path. |
| `change` | string | String value for change. |
| `git_status` | string | String value for git_status. |
| `tracked` | bool | Boolean flag for tracked. |
| `size_bytes` | long | 64-bit integer value for size_bytes. |
| `growth_bytes` | long | 64-bit integer value for growth_bytes. |
| `lines_added` | long | 64-bit integer value for lines_added. |
| `lines_removed` | long | 64-bit integer value for lines_removed. |
| `session_id` | string | Session identifier. |
| `tool_call_id` | string | String value for tool_call_id. |
| `attribution_confidence` | string | String value for attribution_confidence. |
| `tool_hint` | string | String value for tool_hint. |
| `renamed_from` | string | String value for renamed_from. |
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
| `move_id` | string | String value for move_id. |
| `ts` | datetime | Event timestamp (UTC). |
| `repo` | string | String value for repo. |
| `action` | string | String value for action. |
| `old_sha` | string | String value for old_sha. |
| `new_sha` | string | String value for new_sha. |
| `message` | string | String value for message. |
| `session_id` | string | Session identifier. |
| `tool_call_id` | string | String value for tool_call_id. |
| `attribution_confidence` | string | String value for attribution_confidence. |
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
| `agent_id` | string | String value for agent_id. |
| `tool` | string | String value for tool. |
| `agent_name` | string | String value for agent_name. |
| `agent_display_name` | string | String value for agent_display_name. |
| `agent_type` | string | String value for agent_type. |
| `description` | string | String value for description. |
| `task_blob_hash` | string | String value for task_blob_hash. |
| `parent_agent_id` | string | String value for parent_agent_id. |
| `parent_tool_call_id` | string | String value for parent_tool_call_id. |
| `spawn_depth` | long | 64-bit integer value for spawn_depth. |
| `workflow_run_id` | string | String value for workflow_run_id. |
| `workflow_phase_id` | string | String value for workflow_phase_id. |
| `execution_mode` | string | String value for execution_mode. |
| `resumable` | bool | Boolean flag for resumable. |
| `multi_turn` | bool | Boolean flag for multi_turn. |
| `started_at` | datetime | Start timestamp (UTC). |
| `ended_at` | datetime | End timestamp (UTC); null while running or unknown. |
| `duration_ms` | real | duration_ms duration in milliseconds. |
| `active_ms` | real | active_ms duration in milliseconds. |
| `status` | string | String value for status. |
| `cancelled` | bool | Boolean flag for cancelled. |
| `requested_model` | string | String value for requested_model. |
| `first_dispatched_model` | string | String value for first_dispatched_model. |
| `configured_model_preference` | string | String value for configured_model_preference. |
| `explicit_model_override` | bool | Boolean flag for explicit_model_override. |
| `model_selection_source` | string | String value for model_selection_source. |
| `model` | string | Canonical normalized model identifier (consistent across all tables). |
| `model_raw` | string | Exact unnormalized model identifier reported by the tool or provider. |
| `requested_effort` | string | String value for requested_effort. |
| `resolved_effort` | string | String value for resolved_effort. |
| `requested_context_tier` | string | String value for requested_context_tier. |
| `resolved_context_tier` | string | String value for resolved_context_tier. |
| `prompt_token_limit` | long | 64-bit integer value for prompt_token_limit. |
| `context_window_tokens` | long | 64-bit integer value for context_window_tokens. |
| `cwd` | string | String value for cwd. |
| `git_branch` | string | String value for git_branch. |
| `worktree_path` | string | String value for worktree_path. |
| `request_count` | long | 64-bit integer value for request_count. |
| `tool_call_count` | long | 64-bit integer value for tool_call_count. |
| `input_tokens` | long | 64-bit integer value for input_tokens. |
| `output_tokens` | long | 64-bit integer value for output_tokens. |
| `cache_read_tokens` | long | 64-bit integer value for cache_read_tokens. |
| `cache_creation_tokens` | long | 64-bit integer value for cache_creation_tokens. |
| `thinking_tokens` | long | 64-bit integer value for thinking_tokens. |
| `nano_aiu` | long | Exact 64-bit integer AI-credit accounting units (1e9 nano_aiu = 1 AI credit). |
| `billed_cost_usd` | real | Direct provider-billed USD cost; null for credit-billed or unpriced calls. |
| `estimated_list_usd` | real | Estimated vendor list-price USD equivalent; null when unpriced. |
| `error` | string | String value for error. |
| `observed_at` | datetime | Observation timestamp (UTC) for latest state resolution. |
| `_v` | datetime | Monotonic writer version timestamp (UTC) for arg_max deduplication. |
| `_deleted` | bool | Tombstone flag (true deletes the key). |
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
| `run_id` | string | String value for run_id. |
| `parent_run_id` | string | String value for parent_run_id. |
| `root_run_id` | string | String value for root_run_id. |
| `tool` | string | String value for tool. |
| `workflow_name` | string | String value for workflow_name. |
| `description` | string | String value for description. |
| `status` | string | String value for status. |
| `owner_extension_id` | string | String value for owner_extension_id. |
| `is_authored` | bool | Boolean flag for is_authored. |
| `extension_blob_hash` | string | String value for extension_blob_hash. |
| `initiated_by_tool` | string | String value for initiated_by_tool. |
| `approved_by_permission` | bool | Boolean flag for approved_by_permission. |
| `attempt` | long | 64-bit integer value for attempt. |
| `interrupted` | bool | Boolean flag for interrupted. |
| `started_at` | datetime | Start timestamp (UTC). |
| `completed_at` | datetime | Completion timestamp (UTC); null while incomplete. |
| `elapsed_ms` | real | elapsed_ms duration in milliseconds. |
| `consumed_subagents` | long | 64-bit integer value for consumed_subagents. |
| `consumed_nano_aiu` | long | 64-bit integer value for consumed_nano_aiu. |
| `journal_entries` | long | 64-bit integer value for journal_entries. |
| `progress_events` | long | 64-bit integer value for progress_events. |
| `declared_limits` | dynamic | Structured JSON object or array for declared_limits. |
| `approved_limits` | dynamic | Structured JSON object or array for approved_limits. |
| `phases` | dynamic | Structured JSON object or array for phases. |
| `args` | dynamic | Structured JSON object or array for args. |
| `failure` | dynamic | Structured JSON object or array for failure. |
| `pause` | dynamic | Structured JSON object or array for pause. |
| `error` | string | String value for error. |
| `_v` | datetime | Monotonic writer version timestamp (UTC) for arg_max deduplication. |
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
| `run_id` | string | String value for run_id. |
| `charge_id` | string | String value for charge_id. |
| `agent_id` | string | String value for agent_id. |
| `ts` | datetime | Event timestamp (UTC). |
| `nano_aiu` | long | Exact 64-bit integer AI-credit accounting units (1e9 nano_aiu = 1 AI credit). |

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
| `fusion_id` | string | String value for fusion_id. |
| `ts` | datetime | Event timestamp (UTC). |
| `interaction_id` | string | String value for interaction_id. |
| `turn_id` | string | String value for turn_id. |
| `synthetic_model` | string | String value for synthetic_model. |
| `policy` | string | String value for policy. |
| `policy_version` | string | String value for policy_version. |
| `pattern` | string | String value for pattern. |
| `route_source` | string | String value for route_source. |
| `rule_id` | string | String value for rule_id. |
| `primary_model` | string | String value for primary_model. |
| `primary_effort` | string | String value for primary_effort. |
| `secondary_model` | string | String value for secondary_model. |
| `judge_model` | string | String value for judge_model. |
| `repair_model` | string | String value for repair_model. |
| `follow_up_model` | string | String value for follow_up_model. |
| `fallback_model` | string | String value for fallback_model. |
| `final_source_model` | string | String value for final_source_model. |
| `final_source_phase_id` | string | String value for final_source_phase_id. |
| `routing_latency_ms` | real | routing_latency_ms duration in milliseconds. |
| `scores` | dynamic | Structured JSON object or array for scores. |
| `phase_plan` | dynamic | Structured JSON object or array for phase_plan. |
| `outcome` | string | String value for outcome. |
| `degraded_reason` | string | String value for degraded_reason. |
| `phase_count` | long | 64-bit integer value for phase_count. |
| `duration_ms` | real | duration_ms duration in milliseconds. |
| `request_count` | long | 64-bit integer value for request_count. |
| `input_tokens` | long | 64-bit integer value for input_tokens. |
| `output_tokens` | long | 64-bit integer value for output_tokens. |
| `cached_tokens` | long | 64-bit integer value for cached_tokens. |
| `cache_write_tokens` | long | 64-bit integer value for cache_write_tokens. |
| `nano_aiu` | long | Exact 64-bit integer AI-credit accounting units (1e9 nano_aiu = 1 AI credit). |
| `lines_added` | long | 64-bit integer value for lines_added. |
| `lines_removed` | long | 64-bit integer value for lines_removed. |
| `files_modified` | dynamic | Structured JSON object or array for files_modified. |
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
| `fusion_id` | string | String value for fusion_id. |
| `phase_id` | string | String value for phase_id. |
| `ts` | datetime | Event timestamp (UTC). |
| `phase_kind` | string | String value for phase_kind. |
| `role` | string | String value for role. |
| `conversation_scope` | string | String value for conversation_scope. |
| `model` | string | Canonical normalized model identifier (consistent across all tables). |
| `model_raw` | string | Exact unnormalized model identifier reported by the tool or provider. |
| `effort` | string | String value for effort. |
| `status` | string | String value for status. |
| `verdict` | string | String value for verdict. |
| `duration_ms` | real | duration_ms duration in milliseconds. |
| `ended_with_bg_work` | bool | Boolean flag for ended_with_bg_work. |
| `projection_mode` | string | String value for projection_mode. |
| `handoff_target_phase_id` | string | String value for handoff_target_phase_id. |
| `handoff_target_model` | string | String value for handoff_target_model. |
| `request_count` | long | 64-bit integer value for request_count. |
| `input_tokens` | long | 64-bit integer value for input_tokens. |
| `output_tokens` | long | 64-bit integer value for output_tokens. |
| `cached_tokens` | long | 64-bit integer value for cached_tokens. |
| `cache_write_tokens` | long | 64-bit integer value for cache_write_tokens. |
| `nano_aiu` | long | Exact 64-bit integer AI-credit accounting units (1e9 nano_aiu = 1 AI credit). |
| `error_reason` | string | String value for error_reason. |
| `error_message` | string | String value for error_message. |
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
| `objective_id` | long | 64-bit integer value for objective_id. |
| `status` | string | String value for status. |
| `autopilot_origin` | string | String value for autopilot_origin. |
| `turn_count` | long | 64-bit integer value for turn_count. |
| `continuation_count` | long | 64-bit integer value for continuation_count. |
| `resume_count` | long | 64-bit integer value for resume_count. |
| `token_count` | long | 64-bit integer value for token_count. |
| `credit_count_nano_aiu` | long | 64-bit integer value for credit_count_nano_aiu. |
| `pause_reason` | string | String value for pause_reason. |
| `anchor_event_id` | string | String value for anchor_event_id. |
| `last_turn_event_id` | string | String value for last_turn_event_id. |
| `unresolved_boundaries` | long | 64-bit integer value for unresolved_boundaries. |
| `created_at` | datetime | Creation timestamp (UTC). |
| `updated_at` | datetime | Last update timestamp (UTC). |
| `objective_preview` | string | String value for objective_preview. |
| `completion_summary_blob_hash` | string | String value for completion_summary_blob_hash. |
| `_v` | datetime | Monotonic writer version timestamp (UTC) for arg_max deduplication. |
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
| `event_id` | string | String value for event_id. |
| `ts` | datetime | Event timestamp (UTC). |
| `tool` | string | String value for tool. |
| `agent_id` | string | String value for agent_id. |
| `interaction_id` | string | String value for interaction_id. |
| `turn_index` | long | 64-bit integer value for turn_index. |
| `kind` | string | String value for kind. |
| `attempt_id` | string | String value for attempt_id. |
| `trigger` | string | String value for trigger. |
| `success` | bool | Boolean flag for success. |
| `outcome` | string | String value for outcome. |
| `checkpoint_no` | long | 64-bit integer value for checkpoint_no. |
| `checkpoint_path` | string | String value for checkpoint_path. |
| `window_id` | string | String value for window_id. |
| `prev_window_id` | string | String value for prev_window_id. |
| `revision` | long | 64-bit integer value for revision. |
| `history_position_event_id` | string | String value for history_position_event_id. |
| `before_tokens` | long | 64-bit integer value for before_tokens. |
| `after_tokens` | long | 64-bit integer value for after_tokens. |
| `tokens_removed` | long | 64-bit integer value for tokens_removed. |
| `system_tokens` | long | 64-bit integer value for system_tokens. |
| `conversation_tokens` | long | 64-bit integer value for conversation_tokens. |
| `tool_tokens` | long | 64-bit integer value for tool_tokens. |
| `token_limit` | long | 64-bit integer value for token_limit. |
| `token_accounting_basis` | string | String value for token_accounting_basis. |
| `before_messages` | long | 64-bit integer value for before_messages. |
| `after_messages` | long | 64-bit integer value for after_messages. |
| `messages_removed` | long | 64-bit integer value for messages_removed. |
| `duration_ms` | real | duration_ms duration in milliseconds. |
| `apply_delay_ms` | real | apply_delay_ms duration in milliseconds. |
| `suspended_ms` | real | suspended_ms duration in milliseconds. |
| `summarizer_model` | string | String value for summarizer_model. |
| `summarizer_effort` | string | String value for summarizer_effort. |
| `summarizer_request_id` | string | String value for summarizer_request_id. |
| `summarizer_input_tokens` | long | 64-bit integer value for summarizer_input_tokens. |
| `summarizer_output_tokens` | long | 64-bit integer value for summarizer_output_tokens. |
| `summarizer_nano_aiu` | long | 64-bit integer value for summarizer_nano_aiu. |
| `summary_blob_hash` | string | String value for summary_blob_hash. |
| `error` | string | String value for error. |
| `metrics` | dynamic | Structured JSON object or array for metrics. |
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
| `event_id` | string | String value for event_id. |
| `ts` | datetime | Event timestamp (UTC). |
| `tool` | string | String value for tool. |
| `agent_id` | string | String value for agent_id. |
| `kind` | string | String value for kind. |
| `model` | string | Canonical normalized model identifier (consistent across all tables). |
| `cache_ttl_seconds` | long | 64-bit integer value for cache_ttl_seconds. |
| `cache_expires_at` | datetime | Provider prompt-cache expiration timestamp (UTC). |
| `static_prefix_bytes` | long | 64-bit integer value for static_prefix_bytes. |
| `dynamic_suffix_bytes` | long | 64-bit integer value for dynamic_suffix_bytes. |
| `break_state` | dynamic | Structured JSON object or array for break_state. |
| `model_cache_state` | dynamic | Structured JSON object or array for model_cache_state. |
| `cumulative_nano_aiu` | long | 64-bit integer value for cumulative_nano_aiu. |
| `cumulative_premium_requests` | real | cumulative_premium_requests numeric measurement (units defined by metric or provider). |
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
| `agent_id` | string | String value for agent_id. |
| `window_id` | string | String value for window_id. |
| `kind` | string | String value for kind. |
| `name` | string | String value for name. |
| `ts` | datetime | Event timestamp (UTC). |
| `tool` | string | String value for tool. |
| `path` | string | String value for path. |
| `chars` | long | 64-bit integer value for chars. |
| `tokens` | long | 64-bit integer value for tokens. |
| `is_static` | bool | Boolean flag for is_static. |
| `estimated` | bool | Boolean flag for estimated. |
| `removed` | bool | Boolean flag for removed. |
| `_v` | datetime | Monotonic writer version timestamp (UTC) for arg_max deduplication. |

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
| `list_id` | string | String value for list_id. |
| `name` | string | String value for name. |
| `kind` | string | String value for kind. |
| `tool` | string | String value for tool. |
| `path` | string | String value for path. |
| `chars` | long | 64-bit integer value for chars. |
| `tokens` | long | 64-bit integer value for tokens. |
| `estimated` | bool | Boolean flag for estimated. |
| `removed` | bool | Boolean flag for removed. |
| `first_seen_at` | datetime | First observation timestamp (UTC). |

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
| `agent_id` | string | String value for agent_id. |
| `kind` | string | String value for kind. |
| `seq` | long | 64-bit integer value for seq. |
| `ts` | datetime | Event timestamp (UTC). |
| `tool` | string | String value for tool. |
| `title` | string | String value for title. |
| `preview` | string | String value for preview. |
| `blob_hash` | string | String value for blob_hash. |
| `size_bytes` | long | 64-bit integer value for size_bytes. |
| `event_id` | string | String value for event_id. |
| `structured` | dynamic | Structured JSON object or array for structured. |
| `_v` | datetime | Monotonic writer version timestamp (UTC) for arg_max deduplication. |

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
| `entity_kind` | string | String value for entity_kind. |
| `entity_id` | string | String value for entity_id. |
| `tool` | string | String value for tool. |
| `agent_id` | string | String value for agent_id. |
| `started_at` | datetime | Start timestamp (UTC). |
| `updated_at` | datetime | Last update timestamp (UTC). |
| `status` | string | String value for status. |
| `name` | string | String value for name. |
| `detail` | dynamic | Structured JSON object or array for detail. |
| `_v` | datetime | Monotonic writer version timestamp (UTC) for arg_max deduplication. |
| `_deleted` | bool | Tombstone flag (true deletes the key). |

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
| `cpu_percent` | real | cpu_percent value in percent. |
| `cpu_per_core` | dynamic | Structured JSON object or array for cpu_per_core. |
| `memory_used_mb` | real | memory_used_mb size in MiB. |
| `memory_total_mb` | real | memory_total_mb size in MiB. |
| `host_cpu_percent` | real | host_cpu_percent value in percent. |
| `host_memory_used_mb` | real | host_memory_used_mb size in MiB. |
| `host_memory_total_mb` | real | host_memory_total_mb size in MiB. |
| `active_sessions` | long | 64-bit integer value for active_sessions. |
| `active_processes` | long | 64-bit integer value for active_processes. |
| `ai_token_rate` | real | ai_token_rate rate per second. |
| `files` | long | 64-bit integer value for files. |
| `tokens` | long | 64-bit integer value for tokens. |
| `mcp` | long | 64-bit integer value for mcp. |
| `mem_tokens` | long | 64-bit integer value for mem_tokens. |
| `memory_entries` | long | 64-bit integer value for memory_entries. |
| `live_sessions` | long | 64-bit integer value for live_sessions. |
| `live_tokens` | long | 64-bit integer value for live_tokens. |
| `live_in_rate` | real | live_in_rate rate per second. |
| `live_out_rate` | real | live_out_rate rate per second. |
| `daemon_pid` | long | 64-bit integer value for daemon_pid. |
| `node_source` | string | String value for node_source. |
| `capture_mode` | string | String value for capture_mode. |
| `ingestion_mode` | string | String value for ingestion_mode. |
| `retention_days` | long | 64-bit integer value for retention_days. |
| `content_retention_days` | long | 64-bit integer value for content_retention_days. |
| `settings_captured_at` | datetime | Timestamp when host settings were captured (UTC). |
| `node_health_counters` | dynamic | Structured JSON object or array for node_health_counters. |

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
| `pid` | long | 64-bit integer value for pid. |
| `tool` | string | String value for tool. |
| `cpu_percent` | real | cpu_percent value in percent. |
| `memory_rss_mb` | real | memory_rss_mb size in MiB. |
| `memory_vms_mb` | real | memory_vms_mb size in MiB. |
| `open_files` | long | 64-bit integer value for open_files. |
| `threads` | long | 64-bit integer value for threads. |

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
| `pid` | long | 64-bit integer value for pid. |
| `joined_at` | datetime | Process-session binding timestamp (UTC). |
| `tool` | string | String value for tool. |
| `role` | string | String value for role. |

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
| `metric` | string | String value for metric. |
| `seq` | long | 64-bit integer value for seq. |
| `value` | real | value numeric measurement (units defined by metric or provider). |
| `tool` | string | String value for tool. |
| `project_path` | string | String value for project_path. |
| `session_id` | string | Session identifier. |
| `tags` | dynamic | Structured JSON object or array for tags. |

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
| `tool` | string | String value for tool. |
| `project_path` | string | String value for project_path. |
| `scope` | string | String value for scope. |
| `config_hash` | string | String value for config_hash. |
| `ts` | datetime | Event timestamp (UTC). |
| `source` | string | String value for source. |
| `entries` | dynamic | Structured JSON object or array for entries. |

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
| `investigation_id` | string | String value for investigation_id. |
| `session_id` | string | Session identifier. |
| `tool` | string | String value for tool. |
| `project_path` | string | String value for project_path. |
| `mode` | string | String value for mode. |
| `model` | string | Canonical normalized model identifier (consistent across all tables). |
| `status` | string | String value for status. |
| `run` | long | 64-bit integer value for run. |
| `started_at` | datetime | Start timestamp (UTC). |
| `updated_at` | datetime | Last update timestamp (UTC). |
| `finished_at` | datetime | Investigation completion timestamp (UTC). |
| `covered_through` | datetime | Latest source event timestamp covered (UTC). |
| `covered_requests` | long | 64-bit integer value for covered_requests. |
| `covered_tool_calls` | long | 64-bit integer value for covered_tool_calls. |
| `covered_turns` | long | 64-bit integer value for covered_turns. |
| `session_ended` | bool | Boolean flag for session_ended. |
| `sections_total` | long | 64-bit integer value for sections_total. |
| `sections_computed` | long | 64-bit integer value for sections_computed. |
| `sections_extended` | long | 64-bit integer value for sections_extended. |
| `sections_reused` | long | 64-bit integer value for sections_reused. |
| `sections_failed` | long | 64-bit integer value for sections_failed. |
| `text_kept` | bool | Boolean flag for text_kept. |
| `aictl_version` | string | String value for aictl_version. |
| `error` | string | String value for error. |
| `agent_session_id` | string | String value for agent_session_id. |
| `agent_cwd` | string | String value for agent_cwd. |
| `detail` | dynamic | Structured JSON object or array for detail. |
| `_v` | datetime | Monotonic writer version timestamp (UTC) for arg_max deduplication. |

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
| `investigation_id` | string | String value for investigation_id. |
| `section` | string | String value for section. |
| `session_id` | string | Session identifier. |
| `kind` | string | String value for kind. |
| `analyzer_version` | long | 64-bit integer value for analyzer_version. |
| `aictl_version` | string | String value for aictl_version. |
| `status` | string | String value for status. |
| `outcome` | string | String value for outcome. |
| `run` | long | 64-bit integer value for run. |
| `computed_at` | datetime | Analyzer computation timestamp (UTC). |
| `duration_ms` | real | duration_ms duration in milliseconds. |
| `covered_through` | datetime | Latest source event timestamp covered (UTC). |
| `watermark` | dynamic | Structured JSON object or array for watermark. |
| `items` | long | 64-bit integer value for items. |
| `data` | dynamic | Structured JSON object or array for data. |
| `error` | string | String value for error. |
| `_v` | datetime | Monotonic writer version timestamp (UTC) for arg_max deduplication. |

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
| `investigation_id` | string | String value for investigation_id. |
| `section` | string | String value for section. |
| `ordinal` | long | 64-bit integer value for ordinal. |
| `session_id` | string | Session identifier. |
| `kind` | string | String value for kind. |
| `ts` | datetime | Event timestamp (UTC). |
| `name` | string | String value for name. |
| `agent_id` | string | String value for agent_id. |
| `run` | long | 64-bit integer value for run. |
| `detail` | dynamic | Structured JSON object or array for detail. |
| `_v` | datetime | Monotonic writer version timestamp (UTC) for arg_max deduplication. |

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
| `version` | long | 64-bit integer value for version. |
| `compatible_since` | long | 64-bit integer value for compatible_since. |
| `fingerprint` | string | String value for fingerprint. |
| `aictl_version` | string | String value for aictl_version. |
| `data_epoch` | string | String value for data_epoch. |
| `written_at` | datetime | Registry write timestamp (UTC). |
| `kind` | string | String value for kind. |
| `step` | string | String value for step. |
| `detail` | string | String value for detail. |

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
| `state` | string | String value for state. |
| `aictl_version` | string | String value for aictl_version. |
| `status` | dynamic | Structured JSON object or array for status. |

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
| `summary` | dynamic | Structured JSON object or array for summary. |
| `breakdown` | dynamic | Structured JSON object or array for breakdown. |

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
| `component` | string | String value for component. |
| `source` | string | String value for source. |
| `kind` | string | String value for kind. |
| `status` | string | String value for status. |
| `severity` | string | String value for severity. |
| `message` | string | String value for message. |
| `updated_at` | datetime | Last update timestamp (UTC). |
| `last_ok_at` | datetime | Last healthy status timestamp (UTC). |
| `count` | long | 64-bit integer value for count. |
| `detail` | dynamic | Structured JSON object or array for detail. |
| `_v` | datetime | Monotonic writer version timestamp (UTC) for arg_max deduplication. |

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
| `request_id` | string | String value for request_id. |
| `kind` | string | String value for kind. |
| `target_commit` | string | String value for target_commit. |
| `branch` | string | String value for branch. |
| `requested_by` | string | String value for requested_by. |
| `requested_at` | datetime | Request creation timestamp (UTC). |
| `targets` | dynamic | Structured JSON object or array for targets. |
| `status` | string | String value for status. |
| `commit_before` | string | String value for commit_before. |
| `commit_after` | string | String value for commit_after. |
| `message` | string | String value for message. |
| `ts` | datetime | Event timestamp (UTC). |
| `_v` | datetime | Monotonic writer version timestamp (UTC) for arg_max deduplication. |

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
| `catalog_hash` | string | String value for catalog_hash. |
| `key` | string | String value for key. |
| `label` | string | String value for label. |
| `tab` | string | String value for tab. |
| `section` | string | String value for section. |
| `explanation` | string | String value for explanation. |
| `source_static` | string | String value for source_static. |
| `source_type` | string | String value for source_type. |
| `unit` | string | String value for unit. |
| `update_freq` | string | String value for update_freq. |
| `otel_metric` | string | String value for otel_metric. |
| `dynamic_source` | bool | Boolean flag for dynamic_source. |
| `query` | string | String value for query. |
| `calc` | string | String value for calc. |
| `updated_at` | datetime | Last update timestamp (UTC). |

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
| `source_file` | string | String value for source_file. |
| `session_id` | string | Session identifier. |
| `tool` | string | String value for tool. |
| `reader_version` | long | 64-bit integer value for reader_version. |
| `size_bytes` | long | 64-bit integer value for size_bytes. |
| `mtime` | datetime | Filesystem modification timestamp (UTC). |
| `bytes_read` | long | 64-bit integer value for bytes_read. |
| `status` | string | String value for status. |
| `indexed_at` | datetime | Last indexing timestamp (UTC). |
| `_v` | datetime | Monotonic writer version timestamp (UTC) for arg_max deduplication. |
| `extracted_features` | dynamic | Structured JSON object or array for extracted_features. |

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
| `tool` | string | String value for tool. |
| `cli_version` | string | String value for cli_version. |
| `source_kind` | string | String value for source_kind. |
| `entity_type` | string | String value for entity_type. |
| `observed_keys` | dynamic | Structured JSON object or array for observed_keys. |
| `unknown_keys` | dynamic | Structured JSON object or array for unknown_keys. |
| `key_types` | dynamic | Structured JSON object or array for key_types. |
| `sample_count` | long | 64-bit integer value for sample_count. |
| `first_seen_at` | datetime | First observation timestamp (UTC). |
| `last_seen_at` | datetime | Most recent observation timestamp (UTC). |
| `_v` | datetime | Monotonic writer version timestamp (UTC) for arg_max deduplication. |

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
| `TraceID` | string | String value for TraceID. |
| `SpanID` | string | String value for SpanID. |
| `ParentID` | string | String value for ParentID. |
| `SpanName` | string | String value for SpanName. |
| `SpanStatus` | string | String value for SpanStatus. |
| `SpanKind` | string | String value for SpanKind. |
| `StartTime` | datetime | OTLP span or metric start timestamp (UTC). |
| `EndTime` | datetime | OTLP span end timestamp (UTC). |
| `ResourceAttributes` | dynamic | Structured JSON object or array for ResourceAttributes. |
| `TraceAttributes` | dynamic | Structured JSON object or array for TraceAttributes. |
| `Events` | dynamic | Structured JSON object or array for Events. |
| `Links` | dynamic | Structured JSON object or array for Links. |
| `SpanStatusMessage` | string | String value for SpanStatusMessage. |
| `DurationMs` | real | DurationMs duration in milliseconds. |
| `SessionId` | string | String value for SessionId. |
| `Tool` | string | String value for Tool. |
| `Model` | string | String value for Model. |
| `MachineId` | string | String value for MachineId. |
| `RowKey` | string | String value for RowKey. |
| `TurnId` | string | String value for TurnId. |
| `OperationName` | string | String value for OperationName. |
| `AgentName` | string | String value for AgentName. |
| `ToolName` | string | String value for ToolName. |
| `ToolCallId` | string | String value for ToolCallId. |
| `InputTokens` | long | 64-bit integer value for InputTokens. |
| `OutputTokens` | long | 64-bit integer value for OutputTokens. |
| `CacheReadInputTokens` | long | 64-bit integer value for CacheReadInputTokens. |
| `CacheWriteInputTokens` | long | 64-bit integer value for CacheWriteInputTokens. |
| `ReasoningOutputTokens` | long | 64-bit integer value for ReasoningOutputTokens. |
| `ReportedSkillNames` | dynamic | Structured JSON object or array for ReportedSkillNames. |
| `ReportedMcpServers` | dynamic | Structured JSON object or array for ReportedMcpServers. |
| `ReportedContext` | dynamic | Structured JSON object or array for ReportedContext. |
| `node_id` | string | Reporting node identifier. |
| `ResponseId` | string | String value for ResponseId. |
| `RequestId` | string | String value for RequestId. |
| `PreviousResponseId` | string | String value for PreviousResponseId. |
| `ConversationId` | string | String value for ConversationId. |
| `InteractionId` | string | String value for InteractionId. |
| `Initiator` | string | String value for Initiator. |
| `ProviderName` | string | String value for ProviderName. |
| `ResponseModel` | string | String value for ResponseModel. |
| `FinishReasons` | dynamic | Structured JSON object or array for FinishReasons. |
| `ErrorType` | string | String value for ErrorType. |
| `HttpStatusCode` | long | 64-bit integer value for HttpStatusCode. |
| `ToolType` | string | String value for ToolType. |
| `ToolInputChars` | long | 64-bit integer value for ToolInputChars. |
| `ToolResultChars` | long | 64-bit integer value for ToolResultChars. |
| `McpServer` | string | String value for McpServer. |
| `McpToolName` | string | String value for McpToolName. |
| `SkillName` | string | String value for SkillName. |
| `AgentId` | string | String value for AgentId. |
| `ParentAgentId` | string | String value for ParentAgentId. |
| `AgentType` | string | String value for AgentType. |
| `CopilotCost` | real | CopilotCost numeric measurement (units defined by metric or provider). |
| `CopilotNanoAiu` | long | 64-bit integer value for CopilotNanoAiu. |
| `ServerDurationMs` | real | ServerDurationMs duration in milliseconds. |
| `TimeToFirstChunkMs` | real | TimeToFirstChunkMs duration in milliseconds. |
| `TurnCount` | long | 64-bit integer value for TurnCount. |
| `ProcessExitCode` | long | 64-bit integer value for ProcessExitCode. |
| `AppVersion` | string | String value for AppVersion. |
| `ReportedCustomAgentNames` | dynamic | Structured JSON object or array for ReportedCustomAgentNames. |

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
| `Timestamp` | datetime | OTLP record timestamp (UTC). |
| `PayloadId` | string | String value for PayloadId. |
| `ChunkNo` | long | 64-bit integer value for ChunkNo. |
| `ChunkCount` | long | 64-bit integer value for ChunkCount. |
| `TotalBytes` | long | 64-bit integer value for TotalBytes. |
| `PayloadKind` | string | String value for PayloadKind. |
| `SourceTable` | string | String value for SourceTable. |
| `SourceRowKey` | string | String value for SourceRowKey. |
| `SourceField` | string | String value for SourceField. |
| `SessionId` | string | String value for SessionId. |
| `Tool` | string | String value for Tool. |
| `MachineId` | string | String value for MachineId. |
| `Text` | string | String value for Text. |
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
| `Timestamp` | datetime | OTLP record timestamp (UTC). |
| `ObservedTimestamp` | datetime | OTLP observed timestamp (UTC). |
| `TraceID` | string | String value for TraceID. |
| `SpanID` | string | String value for SpanID. |
| `SeverityText` | string | String value for SeverityText. |
| `SeverityNumber` | long | 64-bit integer value for SeverityNumber. |
| `Body` | string | String value for Body. |
| `ResourceAttributes` | dynamic | Structured JSON object or array for ResourceAttributes. |
| `LogsAttributes` | dynamic | Structured JSON object or array for LogsAttributes. |
| `EventName` | string | String value for EventName. |
| `SessionId` | string | String value for SessionId. |
| `Tool` | string | String value for Tool. |
| `Model` | string | String value for Model. |
| `MachineId` | string | String value for MachineId. |
| `RowKey` | string | String value for RowKey. |
| `node_id` | string | Reporting node identifier. |
| `EventSequence` | long | 64-bit integer value for EventSequence. |
| `PromptId` | string | String value for PromptId. |
| `ConversationId` | string | String value for ConversationId. |
| `InputTokens` | long | 64-bit integer value for InputTokens. |
| `OutputTokens` | long | 64-bit integer value for OutputTokens. |
| `CacheReadInputTokens` | long | 64-bit integer value for CacheReadInputTokens. |
| `CacheWriteInputTokens` | long | 64-bit integer value for CacheWriteInputTokens. |
| `ReasoningOutputTokens` | long | 64-bit integer value for ReasoningOutputTokens. |
| `CostUsd` | real | CostUsd amount in USD. |
| `DurationMs` | real | DurationMs duration in milliseconds. |
| `TimeToFirstTokenMs` | real | TimeToFirstTokenMs duration in milliseconds. |
| `ToolName` | string | String value for ToolName. |
| `ToolCallId` | string | String value for ToolCallId. |
| `McpServer` | string | String value for McpServer. |
| `McpToolName` | string | String value for McpToolName. |
| `SkillName` | string | String value for SkillName. |
| `Success` | bool | Boolean flag for Success. |
| `Error` | string | String value for Error. |
| `ErrorType` | string | String value for ErrorType. |
| `StatusCode` | long | 64-bit integer value for StatusCode. |
| `Attempt` | long | 64-bit integer value for Attempt. |
| `Decision` | string | String value for Decision. |
| `DecisionSource` | string | String value for DecisionSource. |
| `AgentId` | string | String value for AgentId. |
| `AgentName` | string | String value for AgentName. |
| `AgentType` | string | String value for AgentType. |
| `ParentAgentId` | string | String value for ParentAgentId. |
| `RequestId` | string | String value for RequestId. |
| `ResponseId` | string | String value for ResponseId. |
| `FinishReason` | string | String value for FinishReason. |
| `PromptLength` | long | 64-bit integer value for PromptLength. |
| `ToolInputChars` | long | 64-bit integer value for ToolInputChars. |
| `ToolResultBytes` | long | 64-bit integer value for ToolResultBytes. |
| `Speed` | string | String value for Speed. |
| `AppVersion` | string | String value for AppVersion. |
| `TerminalType` | string | String value for TerminalType. |
| `OrganizationId` | string | String value for OrganizationId. |
| `UserAccountUuid` | string | String value for UserAccountUuid. |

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
| `Timestamp` | datetime | OTLP record timestamp (UTC). |
| `MetricName` | string | String value for MetricName. |
| `MetricType` | string | String value for MetricType. |
| `MetricUnit` | string | String value for MetricUnit. |
| `MetricDescription` | string | String value for MetricDescription. |
| `MetricValue` | real | MetricValue numeric measurement (units defined by metric or provider). |
| `Host` | string | String value for Host. |
| `ResourceAttributes` | dynamic | Structured JSON object or array for ResourceAttributes. |
| `MetricAttributes` | dynamic | Structured JSON object or array for MetricAttributes. |
| `StartTime` | datetime | OTLP span or metric start timestamp (UTC). |
| `Temporality` | string | String value for Temporality. |
| `Monotonic` | bool | Boolean flag for Monotonic. |
| `SessionId` | string | String value for SessionId. |
| `Tool` | string | String value for Tool. |
| `Model` | string | String value for Model. |
| `MachineId` | string | String value for MachineId. |
| `RowKey` | string | String value for RowKey. |
| `node_id` | string | Reporting node identifier. |
| `Type` | string | String value for Type. |
| `TokenType` | string | String value for TokenType. |
| `OperationName` | string | String value for OperationName. |
| `ProviderName` | string | String value for ProviderName. |
| `ToolName` | string | String value for ToolName. |
| `McpServer` | string | String value for McpServer. |
| `Decision` | string | String value for Decision. |
| `DecisionSource` | string | String value for DecisionSource. |
| `Language` | string | String value for Language. |
| `AgentName` | string | String value for AgentName. |
| `Success` | bool | Boolean flag for Success. |
| `ErrorType` | string | String value for ErrorType. |
| `AppVersion` | string | String value for AppVersion. |
| `TerminalType` | string | String value for TerminalType. |
| `OrganizationId` | string | String value for OrganizationId. |
| `UserAccountUuid` | string | String value for UserAccountUuid. |
