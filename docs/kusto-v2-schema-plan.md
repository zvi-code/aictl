# Kusto Backend v2 Schema and Redesign Plan (`aictl_v2`)

Architecture specification and execution plan for a ground-up redesign of the `aictl` Kusto storage backend (Layout `15`), replacing the Layout `14` schema documented in [`docs/storage-schema.md`](storage-schema.md).

This specification aligns `aictl`'s backend schema with the full on-disk structure documented in [`docs/copilot-session-state-information-map.md`](copilot-session-state-information-map.md) while preserving clean multi-tool support across GitHub Copilot CLI, Copilot desktop, VS Code chat, Claude Code, Codex CLI, and Cursor. It is written for two primary workloads:

1. **Deep single-session forensics:** reconstructing the complete causal execution tree of one session (turns, model requests, provider-specific reasoning blocks, multi-phase replies, tool calls, permission decisions, hooks, file mutations, context compactions/rollovers, subagents, and workflow credit charges).
2. **Cross-session and fleet-wide analytics:** fast hourly and daily aggregations across repositories, tools, models, skills, workflows, prompt-cache behavior, and error/latency distributions without scanning raw text payloads or deduplicating millions of duplicate versions at query time.

---

## 1. Rollout Decision: Side-by-Side `aictl_v2` Database

This plan breaks compatibility with Layout `14` (`LAYOUT_VERSION = 15`, `COMPATIBLE_SINCE = 15`). Rather than dropping existing data in place, deploy the new schema into a **separate side-by-side database (`aictl_v2`)** on the same Kusto cluster while freezing the previous database read-only until cutover finishes.

### Reconstructible vs. Ephemeral Data Boundary

| Data Class | Sources | Reconstructible from Local Disk? | Strategy |
|---|---|---|---|
| **Copilot CLI / Desktop session state** | `<copilot-home>/session-state/<session-id>/` (`workspace.yaml`, `events.jsonl`, `session.db`, `checkpoints/`, `recovery/`, `files/`, `policies/`, `detached-shells/`, `input-request-journal/`, `extensions/`, `rewind-file-snapshots/`, `rewind-snapshots/`, `autopilot-objective.json`, `task-analytics.json`) plus `<copilot-home>/session-store.db` and `data.db` | **Yes** | Backfill directly into `aictl_v2` using the unified v2 session reader. |
| **Other AI coding tools** | Claude Code transcripts and workflow files, Codex CLI rollouts and state DBs, VS Code chat sessions and debug logs | **Yes** | Backfill directly into `aictl_v2` through v2-aligned tool readers. |
| **Static/local configuration and git commits** | Local tool settings, environment variable metadata, git reflogs | **Yes** (current state; historical config snapshots are ephemeral) | Republish into `aictl_v2` on startup. |
| **Live-only runtime and OTel data** | `OTELTraces`, `OTELPayloads`, external `hook_calls`, `system_snapshots`, `process_snapshots`, `session_processes`, historical `files`/`file_blobs`, saved `investigations*`, and sessions whose local files were deleted | **No** | Keep frozen in the previous database; migrate selectively in Phase 6 via cross-database KQL `.set-or-append` without complicating v2 ingester code. |
| **Redundant or high-bloat tables** | Legacy `session_totals` polling rewrites, unattributed `OTELMetrics` histogram buckets duplicated in `metrics`, repeated `datapoint_catalog` writes, `maintenance_state` snapshots, unused `copilot_session_messages` | Not needed | Discard; do not migrate. |

A side-by-side database provides an A/B validation oracle against both raw disk files and the previous database before switching the dashboard, and keeps deferred migration purely in KQL.

---

## 2. Layout 14 Defects That Drive the v2 Design

Every redesign decision in this plan addresses a concrete structural, correctness, type, or efficiency defect verified in the Layout `14` codebase and runtime behavior.

### 2.1 Correctness Defects in Ingestion and Rollups

1. **Broken call-to-message/thinking/tool correlation when `apiCallIdFromUsageId` is set (`src/aictl/ingesters/call_facts.py`, `src/aictl/ingesters/transcript_steps.py`):**
   Newer Copilot CLI builds emit `session.usage_record` with `data.apiCallIdFromUsageId: true`, `usage.apiCallId: null`, and the call identifier inside `usage.accounting.usageId`, matching `assistant.message.data.apiCallId`. `CopilotFacts._call` and `CopilotSteps` read only `usage.get("apiCallId")`, leaving `requests.api_call_id` and `requests.response_id` empty, dropping `thinking_chars`/`thinking_blocks`/`thinking_redacted` from `requests`, and leaving `session_thinking.request_key` and `tool_invocations.request_key` empty. Additionally, storing `usage.get("requestId") or usage.get("providerCallId")` in `requests.request_id` can store a session-scoped correlation ID repeated across multiple calls while discarding the per-call `serviceRequestId`.
2. **Multi-shutdown summation inflates `sessions` counters (`src/aictl/ingesters/transcript_usage.py`, `src/aictl/session_facts.py`):**
   In `CopilotAccumulator.finish`, the fallback path for transcripts without `session.usage_record` iterates over every `session.shutdown` record and sums `modelMetrics` across all of them. Because each `session.shutdown` restates cumulative session totals across resumes, a session resumed $k$ times is inflated by roughly $k\times$. `SessionFacts._merge_session` then applies `max()` on every counter, permanently latching the inflated totals on `sessions`.
3. **Daemon restart overwrites `session_usage` tool, turn, and premium-request counts (`src/aictl/ingesters/transcript_usage.py`):**
   `CopilotStoreReader` resets its in-memory cursor (`_last_id = 0`) on restart and replays `session-store.db.assistant_usage_events`, while unchanged `events.jsonl` files are not re-read into `_copilot_finished`. `_pick_copilot_source` then persists `session_usage` rows from the store with `tool_call_count = 0` and `premium_requests = 0.0`, and never copies `events.premium_requests` or `events.recorded_end_at` when the store wins token selection. This both creates version bloat on every restart and mislabels cleanly shut-down sessions as `end_reason = "idle"`.
4. **Idle-window infinite recomputation in `session_totals` (`src/aictl/stores/kusto/queries/totals.keep.kql`):**
   `totals.keep.kql` computes `since = watermark - 5m` and gathers all rows with `ingestion_time() > since`, then outputs hourly groups and a watermark carrying `newest = max(ingestion_time())` without checking whether `newest > watermark`. When a node stops ingesting new facts, every 60-second tick forever re-reads all sessions that fell inside the final 5-minute window before `watermark`, re-ingests all their hourly totals, and writes a new watermark row with the same frozen `computed_at`.
5. **`skill.invoked_ref` events are silently dropped (`src/aictl/ingesters/call_facts.py`, `src/aictl/ingesters/transcript_steps.py`):**
   `COPILOT_IGNORED_EVENTS` classifies `skill.invoked_ref` as a duplicate reference to `skill.invoked`. In practice, Copilot CLI emits `skill.invoked_ref` *instead of* `skill.invoked` on subsequent invocations of a skill to deduplicate inline `SKILL.md` content via `contentId`. Ignoring `skill.invoked_ref` drops all repeat skill invocations.
6. **`thinking_redacted` misclassifies provider signatures and summarized reasoning (`src/aictl/ingesters/call_facts.py`):**
   `CopilotFacts._thinking` counts `reasoningOpaque` and any `blocks[].encrypted_content` entry as a redacted block. Under `anthropic-messages` (and flat legacy Anthropic records), `reasoningOpaque` is the signature paired with visible `reasoningText`, causing visible Anthropic thinking calls to be marked redacted. Under `openai-responses`, blocks carrying both `summary[].text` and `encrypted_content` are counted simultaneously as visible and redacted. Multi-block `reasoningBlocks.blocks[]` arrays are not unpacked individually.
7. **`copilot_model()` prefix whitelist turns valid model IDs into `"unknown"` (`src/aictl/ingesters/call_facts.py`):**
   `copilot_model()` accepts only prefixes `("claude", "gpt", "gemini", "o1", "o3", "o4")`. Any model from another family (such as `grok-*` or other providers) read through `CopilotStoreReader` is rewritten to `"unknown"`, and `CopilotStoreReader._add_call_fact` misattributes that string into `AgentRow.task`.
8. **Zero token/cost attribution and dropped cancellation status on Copilot `agents` (`src/aictl/ingesters/call_facts.py`, `src/aictl/ingesters/session_outcomes.py`):**
   `CopilotFacts._agent_started` and `_agent_ended` never populate `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_creation_tokens`, or `cost_usd` on `AgentRow`, even though subagent usage is available via envelope `agentId` on `session.usage_record` and `session.shutdown.data.agentMetrics`. `_agent_ended` ignores `data.cancelled`, marking cancelled subagents as `"completed"`. `MetadataReaders.copilot_todos` reads only `todos` from `session.db` and ignores all `workflow_*` tables.
9. **Incomplete Copilot `session_turns` and subagent turn misattribution (`src/aictl/ingesters/call_facts.py`, `src/aictl/ingesters/transcript_usage.py`):**
   `CopilotFacts` never updates `permission_mode`, `error_count`, `api_error_count`, `files_changed`, `compactions`, `ended_with_api_error`, or `thinking_*` on `SessionTurnRow`. Requests and tool calls emitted by asynchronous background subagents are added onto the main agent's currently open `self.interaction` turn. Meanwhile, `CopilotAccumulator.feed` increments `s.turns` on every `user.message` (including subagent prompts and autopilot continuations), causing `session_usage.turn_count` to diverge from `session_turns`.
10. **`session_files` drops `agent_id` and leaks non-tool labels (`src/aictl/ingesters/call_facts.py`, `src/aictl/ingesters/session_outcomes.py`):**
    `CopilotFacts._tool_complete` hardcodes `agent_id = ""` on `touch_file(..., "read", ...)` and tracks only `view` reads, while `session_outcomes._store_files` reads `session-store.db.session_files` (which carries no `agent_id` and can contain non-tool labels such as `editedFileEvents`).
11. **Additional ingestion and maintenance bugs:**
    - `CopilotFacts._compaction` discards failed compactions (`if data.get("success") is False: return`).
    - `CopilotFacts.read_rewind_index` looks for `rewind-file-snapshots/index.json`, whereas current `rewind-file-snapshots/` contains `tracking.json` and `index.json` belongs to legacy `rewind-snapshots/`.
    - `CopilotTitles.read` classifies `workspace.yaml.name` with `user_named: false` (auto-filled from prompt text) as `title_source = "tool"` rather than `"prompt"`.
    - `session_artifacts.signature` checks only the session root and 1-level direct subfolders; on NTFS, file changes inside nested subdirectories (`recovery/agents/...`, `files/history/agents/...`, `rewind-file-snapshots/backups/...`, `extensions/...`) do not update direct subfolder mtimes.
    - `ensure_schema` passes `set(tables)` rather than `logical_tables()` to `sync_functions` (`src/aictl/stores/kusto/schema.py`), leaving the `RETIRED_TABLES` function-drop branch unreachable and leaving retired functions in the database.
    - `maintenance.TRIM_TIMESTAMPS` trims `tool_invocations_text` on `_v` instead of `ts` and omits `text_payloads` and `*_messages` tables.

### 2.2 Type Mixups, Sentinels, and Schema Hygiene Issues

| Issue | Layout 14 Behavior | Consequence |
|---|---|---|
| **Model-name normalization split** | `session_facts.py` calls `canonical_model_id()` (dots to hyphens, e.g., `claude-sonnet-4.5` to `claude-sonnet-4-5`) on `requests`, `agents`, and `session_totals`, but leaves raw dotted names on `sessions`, `session_usage`, and `session_thinking`. | Cross-table joins and groupings on `model` fail silently for affected models. |
| **JSON stored in `string` columns** | `session_usage.models_json`, `session_usage.daily_json`, `session_usage.unpriced_models`, `tool_stats.by_model`, `tool_stats.by_project`, `system_snapshots.cpu_per_core`, `files.meta`, `hook_calls.payload`, `hook_calls.full_payload`, `tool_invocations_text.input`, `maintenance_state.text`, and `tool_invocations.arg_names` (CSV). | Disables Kusto dynamic path indexing and forces runtime `parse_json()` across scans. |
| **Zero and epoch-0 sentinels instead of `null`** | `requests.http_status` defaults to `0`; `session_turns.thinking_ms` defaults to `0.0`; `requests.cost_usd` uses `0.0` for unpriced models on Copilot CLI/desktop but `null` on VS Code; `duration_ms` and `ttft_ms` store `0.0` when absent; `sessions.last_activity_at` can store `1970-01-01`. | Corrupts averages, percentiles, and minimums; makes unreported metrics indistinguishable from zero. |
| **Conflicting `cost_usd` semantics and missing per-call credits** | For AI-credit tools, `requests.cost_usd` holds estimated list price, `session_usage.cost_usd` is `null` (list price in `estimated_list_usd`), and `sessions.cost_usd` is `0.0`. Per-call `nano_aiu` is absent from `requests`, and `session_usage.billing_amount` converts 64-bit `nano_aiu` to `real`. | Incompatible cost sums across tables; no per-call, per-turn, or per-agent credit attribution; float precision loss on integer accounting units. |
| **Legacy SQLite columns and duplication** | `LEGACY_COLUMNS` adds `rowid:long` (a 7-byte SHA-256 hash) to 32 tables and `_deleted:bool` to append-only tables; 7 high-volume tables store that identical hash in both `id` and `rowid`. `file_write_events` stores `lines_added` and `lines_removed` in both typed columns and `detail:dynamic`. | Wasted storage, serialization, and materialized-view overhead on millions of rows. |
| **Mutable `project` inside every primary key** | Every table key begins with `['project']` (duplicated from `project_path`). Late `cwd` resolution forces tombstone-and-reinsert relocation (`_retire_projects`, `_move_children`, `_waiting_children`) and still leaves `project != project_path` drift. | Complex writer state, leaked tombstones, and broken dedup when a session's project resolves late. |
| **Dead tables and inconsistent numeric types** | `copilot_session_messages` writes zero rows on modern `session-store.db` (`turns` schema has no `role` column). `OTELLogs.DurationMs` and `OTELTraces.DurationMs` are `long` while `requests.duration_ms` and `OTELTraces.ServerDurationMs` are `real`; `OTELLogs.SeverityNumber` is `int`. | Dead schema objects and unnecessary casts in cross-table unions. |

### 2.3 Storage and Query Inefficiencies

- **Inline tool-output duplication in `session_steps`:** A single tool invocation emits up to four `session_steps` rows (`tool_call requested`, `tool_call started`, `command started`, `tool_result`) duplicating `tool_invocations` and `tool_invocations_text`, keeping full tool output inline for `365d` with no materialized view. In multi-node Layout `14` operation, `session_steps` alone consumes more than half of total compressed database storage.
- **Unmaterialized multi-version tables:** `session_steps`, `session_context_items`, `turn_request_links`, `context_events`, `session_files`, `session_thinking`, `session_turns`, `agents`, `sessions`, and `session_usage` all accumulate `2×`–`17×` version bloat and require full-table `summarize arg_max(_v, *)` on every query.
- **Null-hour zombie rows in `tool_invocations_text_current`:** Pre-Layout-14 rows lacking `ts` land in `event_hour = null`, doubling MV row count with unprunable rows.
- **Unattributed OTel histogram bucket spam:** `OTELMetrics` ingests millions of SDK histogram bucket rows with empty `SessionId`, and `metrics` duplicates those same `otel.*` series.
- **Operational table write amplification:** `DatapointCatalog.sync` rewrites all static catalog definitions on every process start and whenever live `source_dynamic` provenance changes; `maintenance_state` appends hundreds of multi-hundred-KB `index_breakdown` JSON strings and thousands of `node_status` rows to a 365-day table.
- **Per-node table proliferation (`59 × N` tables):** Creating a full physical table set and 7 MVs per node scales poorly in table count, union-function leg count, and extent-merge overhead as nodes are added. Base tables also lack partitioning policies.

---

## 3. Core Architectural Invariants for `aictl_v2`

```text
                            ┌──────────────────────────────────────────────────────────┐
                            │             INGESTION (Per-Tool Readers)                 │
                            │  CopilotSessionReader │ Claude │ Codex │ VS Code │ Live  │
                            └───────────────┬────────────────────────────┬─────────────┘
                                            │                            │
                     completed facts        │                            │ in-progress
                     (append-once)          ▼                            ▼ (2h TTL)
  ┌───────────────────────────────────────────────────┐   ┌────────────────────────────┐
  │ TIER 1: Slim Typed Fact & Dimension Tables (365d) │   │ TIER 4: live_inflight (2h) │
  │  Partitioned: UniformRange(ts,1d)+Hash(sid,64)    │   │ + Host / Runtime / OTel    │
  │  • Immutable facts: requests, tool_invocations,   │   │   (7d - 30d retention)     │
  │    skill_uses, hook_executions, permission_events,│   └────────────────────────────┘
  │    file_events, fusion_*, workflow_credit_charges,│
  │    compactions_and_rollovers, cache_diagnostics,  │
  │    session_timeline (no large text blobs!)        │
  │  • Mutable dims: sessions, agents, session_turns, │
  │    workflow_runs, autopilot_objectives, artifacts │
  └───────────────┬───────────────────┬───────────────┘
                  │                   │
    native MVs    │                   │ blob_hash / entity key
    (no polling!) ▼                   ▼
  ┌──────────────────────────┐  ┌────────────────────────────────────────────┐
  │ TIER 3: Native Kusto MVs │  │ TIER 2: Text & Content Payloads (14d-365d) │
  │  • *_current (arg_max)   │  │  • session_messages, session_thinking      │
  │  • session_hourly_rollup │  │  • tool_io_text, session_digests           │
  │  • session_tools_hourly  │  │  • content_blobs (SHA-256 deduplicated)    │
  │  • daily_skill_usage     │  └────────────────────────────────────────────┘
  │  • daily_fusion          │
  │  • daily_hook_health     │
  └──────────────────────────┘
```

### The Eight Invariants

1. **Unified shared physical tables with composite partitioning:** Replace per-node physical tables (`T__<node_key>`) and stored union functions with one physical table per logical entity (`48` shared physical tables total — `28` core session-analytics tables across Domains A–E plus `20` live, runtime, operational, investigation, and OTel tables in Domain F — constant regardless of node count, replacing `59 × N` per-node tables in Layout `14`). Apply composite partitioning `UniformRange(ts, 1d)` + `Hash(session_id, 64)` on session fact and text tables, and `UniformRange(ts, 1d)` on host/fleet tables. Retain `node_id` as a key column for node-scoped queries and targeted `.delete` resets.
2. **Immutable natural keys without `project`:** Every session-scoped table keys on `(node_id, session_id, <entity_id>)`. Workspace attributes (`cwd`, `project_path`, `git_root`, `repository`, `git_branch`) live on `sessions` and `session_config_events`, eliminating project-relocation tombstones.
3. **Append-once completed facts + `live_inflight` table:** Because Kusto materialized views cannot stack over another materialized view and `summarize sum(...)` MVs double-count multi-version rows, all completed event/fact tables are written **once on completion**. Collectors buffer `start`→`complete` state locally and write live-running state to `live_inflight` (`2h` retention). On rare full-session replays after an ingester fix, issue one scoped `.delete` for `(node_id, session_id)` before re-ingesting so completed fact tables remain strictly 1-row-per-entity. This enables **native Kusto aggregate MVs** and removes `TotalsKeeper` (`session_totals.py` / `totals.keep.kql`).
4. **Slim timeline spine + universal content-addressed `content_blobs`:** `session_timeline` replaces `session_steps` with metadata-only rows (≤200-char preview + entity pointers). All reusable or large text (`SKILL.md`, system prompts, checkpoints, compaction summaries, instruction updates, policies, memory files, rewind backups, spilled tool outputs, workflow scripts) is stored once by SHA-256 in `content_blobs`.
5. **Strict Kusto types and `null` semantics:** Use UTC `datetime` (never epoch `0`), `null` for any unreported numeric/duration/status/cost value (never `0` or `0.0`), native `dynamic` for all structured JSON/arrays, `long` for 64-bit `nano_aiu`, and `real` for all `*_ms` durations and USD figures. Drop `rowid`, redundant hash `id`, and unused `_deleted` columns.
6. **Separated billing columns:** Never combine direct USD spend and AI-credit list-price estimates into one column. Store `nano_aiu:long`, `premium_requests:real` / `premium_multiplier:real`, `billed_cost_usd:real` (direct API tools / BYOK), and `estimated_list_usd:real` (list-price equivalent for credit-billed tools) distinctly.
7. **Dual model identity everywhere:** Every table referencing a model stores both `model_raw:string` (exact wire/tool string) and `model:string` (canonical ID computed by one shared normalizer across all tables, with no provider-prefix whitelist).
8. **Universal causal correlation spine:** Every fact row carries the applicable identifiers from the correlation hierarchy below, using `api_call_id = coalesce(usage.apiCallId, usage.accounting.usageId)`:

```text
node_id
  └── parent_session_id (parentAgentTaskId / resumed_from / data.db.chat_parent_links)
       └── session_id
            ├── workflow_run_id ──► workflow_phase_id
            ├── agent_id ("" = main, UUID = subagent/workflow agent) ──► parent_agent_id, parent_tool_call_id
            ├── window_id ("<agent-session-id>:v2:<N>")
            ├── interaction_id (turn/prompt UUID) + turn_index
            │    ├── fusion_id ──► fusion_phase_id
            │    ├── api_call_id (= usage.apiCallId ?? usage.accounting.usageId)
            │    │    ├── service_request_id, provider_call_id, message_id
            │    │    ├── session_thinking (1:N provider-aware blocks)
            │    │    └── tool_call_id ──► tool_invocations, tool_io_text, permission_events,
            │    │                          hook_executions, file_events, skill_uses
            │    └── compactions_and_rollovers / cache_diagnostics
            └── autopilot_objective_id
```

---

## 4. Target Schema Specification (`48` Shared Tables in 6 Domains)

Write mode conventions:
- **Append-once:** written once upon completion; no `_v` or `_deleted` column needed (uses Kusto `ingestion_time()` for audit).
- **Mutable (MV):** carries `_v:datetime` (and `_deleted:bool` where tombstones apply) and is read through a native `*_current` `arg_max(_v, *)` materialized view.

### Domain A — Session Identity, Lineage, Configuration, and Artifacts (`4` tables)

#### 1. `sessions` *(Mutable + `sessions_current` MV; PK: `node_id, session_id`; Retention: `history` 365d)*

Replaces Layout 14's `sessions`, `session_usage`, and `session_outcomes` with one reconciled row per session.

| Column Group | Columns and Types |
|---|---|
| Identity & provenance | `node_id:string`, `session_id:string`, `tool:string`, `producer:string`, `cli_version:string`, `client_name:string`, `last_client_name:string`, `source:string`, `data_quality:string`, `quality_reason:string` |
| Lineage & cloud sync | `parent_session_id:string`, `parent_agent_task_id:string`, `resumed_from:string`, `merged_into:string`, `fork_count:long`, `mc_session_id:string`, `mc_task_id:string`, `mc_last_event_id:string`, `remote_steerable:bool` |
| Workspace & git | `cwd:string`, `project_path:string`, `git_root:string`, `repository:string`, `host_type:string`, `repository_host:string`, `git_branch:string`, `head_commit:string`, `base_commit:string` |
| Title & summary | `title:string`, `title_source:string` (`user` / `tool` / `prompt`), `user_named:bool`, `summary:string`, `summary_count:long` |
| Lifecycle & settings | `started_at:datetime`, `ended_at:datetime`, `last_activity_at:datetime`, `end_reason:string`, `resume_count:long`, `pid:long`, `initial_model:string`, `initial_model_raw:string`, `final_model:string`, `final_model_raw:string`, `initial_effort:string`, `initial_context_tier:string`, `auto_tier:string`, `last_mode:string`, `modes:dynamic`, `permission_modes:dynamic`, `sandbox_policy_hash:string`, `events_file_bytes:long`, `task_complete:bool` |
| Reconciled counts & tokens | `request_count:long`, `turn_count:long`, `tool_call_count:long`, `subagent_count:long`, `workflow_run_count:long`, `workflow_failed_count:long`, `compaction_count:long`, `error_count:long`, `abort_count:long`, `hook_runs:long`, `hook_failures:long`, `input_tokens:long`, `output_tokens:long`, `cache_read_tokens:long`, `cache_creation_tokens:long`, `thinking_tokens:long`, `nano_aiu:long`, `premium_requests:real`, `billed_cost_usd:real`, `estimated_list_usd:real`, `cost_quality:string`, `unpriced_models:dynamic`, `reported_api_ms:real`, `reported_tool_ms:real`, `lines_added:long`, `lines_removed:long`, `files_changed:long`, `todos_total:long`, `todos_completed:long`, `pr_refs:dynamic`, `commit_refs:dynamic`, `issue_refs:dynamic`, `models_summary:dynamic`, `ext:dynamic` |
| Versioning | `_v:datetime`, `_deleted:bool` |

#### 2. `session_config_events` *(Append-once; Partition: `(ts, session_id)`; PK: `node_id, session_id, event_id`; Retention: `history` 365d)*

Unified configuration, environment, and lifecycle event stream replacing ad-hoc `context_events` rows:

- `node_id:string`, `session_id:string`, `event_id:string`, `ts:datetime`, `tool:string`, `agent_id:string`, `interaction_id:string`, `turn_index:long`, `kind:string`, `trigger:string`, `content_blob_hash:string`, `detail:dynamic`.
- Covers `kind` values: `session_start`, `session_resume`, `session_shutdown`, `model_change`, `mode_change`, `mode_notice_delivered`, `permissions_change`, `permission_grants_recorded`, `context_changed`, `managed_override`, `feature_flags`, `assignment_context`, `tool_baseline` (full `tools[{name, deferred}]`), `tool_search_activated`, `instruction_update`, `instruction_update_delivery`, `remote_steerable_changed`, `policy_snapshot`, `detached_shell_lease`, `canvas_recorded`, `canvas_removed`, `schedule_created`, `schedule_cancelled`, `binary_asset`, `session_warning`, `session_info`, `abort`, `notification`, `mcp_oauth_recovery`, `model_telemetry`, `model_capabilities`, `session_db_schema`, `plan_changed`.

#### 3. `session_artifacts` *(Mutable + `session_artifacts_current` MV; PK: `node_id, session_id, rel_path`; Retention: `history` 365d)*

- `node_id:string`, `session_id:string`, `tool:string`, `rel_path:string`, `category:string` (`checkpoint`, `recovery`, `window_history`, `agent_note`, `shared_note`, `rewind_backup`, `policy`, `detached_shell`, `extension`, `input_journal`, `notebook`, `image`, `plan`, `scratch`), `agent_id:string` (decoded from `~<hex>`), `size_bytes:long`, `mtime:datetime`, `sha256:string`, `blob_hash:string`, `_v:datetime`, `_deleted:bool`.

#### 4. `session_folders` *(Mutable + `session_folders_current` MV; PK: `node_id, session_id`; Retention: `history` 365d)*

- `node_id:string`, `session_id:string`, `tool:string`, `folder:string`, `recursive_signature:string` (hash over recursive directory mtimes/counts), `files_total:long`, `bytes_total:long`, `custom_db_tables:dynamic`, `scanned_at:datetime`, `_v:datetime`, `_deleted:bool`.

---

### Domain B — Turns, Requests, Thinking, Messages, Timeline, and Blobs (`6` tables)

#### 5. `session_turns` *(Mutable + `session_turns_current` MV; Partition: `(ts, session_id)`; PK: `node_id, session_id, interaction_id`; Retention: `history` 365d)*

| Column Group | Columns and Types |
|---|---|
| Identity | `node_id:string`, `session_id:string`, `interaction_id:string`, `turn_index:long`, `tool:string`, `agent_id:string`, `window_id:string` |
| Timing & origin | `ts:datetime`, `ended_at:datetime`, `duration_ms:real`, `origin:string` (`user` / `autopilot` / `agent` / `schedule` / `system`), `delivery_mode:string` (`idle` / `queued` / `steering`), `is_autopilot_continuation:bool`, `agent_mode:string`, `permission_mode:string`, `aborted:bool`, `abort_reason:string` |
| Prompt & work counts | `prompt_bytes:long`, `transformed_prompt_bytes:long`, `has_attachments:bool`, `attachment_count:long`, `own_request_count:long`, `subagent_request_count:long`, `tool_call_count:long`, `error_count:long`, `api_error_count:long`, `ended_with_api_error:bool`, `files_changed:long`, `compactions:long` |
| Tokens, thinking & billing | `input_tokens:long`, `output_tokens:long`, `cache_read_tokens:long`, `cache_creation_tokens:long`, `thinking_tokens:long`, `thinking_chars:long`, `thinking_visible_blocks:long`, `thinking_encrypted_only_blocks:long`, `thinking_ms:real`, `nano_aiu:long`, `billed_cost_usd:real`, `estimated_list_usd:real` |
| Versioning | `_v:datetime`, `_deleted:bool` |

#### 6. `requests` *(Append-once; Partition: `(ts, session_id)`; PK: `node_id, session_id, request_key`; Retention: `history` 365d)*

Captures all `53` `session.usage_record.data.usage` fields plus `model.model_call_*`, `session.error`, and multi-tool parity fields:

| Column Group | Columns and Types |
|---|---|
| Identity & correlation | `node_id:string`, `session_id:string`, `request_key:string`, `ts:datetime`, `tool:string`, `source:string` (`usage_record` / `compaction` / `store` / `model_failure` / `session_error` / `claude_transcript` / `codex_rollout` / `vscode` / `otel`), `agent_id:string`, `window_id:string`, `interaction_id:string`, `turn_index:long`, `api_call_id:string`, `usage_sequence:long`, `service_request_id:string`, `provider_call_id:string`, `logical_request_id:string`, `message_id:string`, `fusion_id:string`, `fusion_phase_id:string`, `workflow_run_id:string`, `initiator:string`, `interaction_type:string`, `attempt_index:long`, `retry_index:long` |
| Model & routing | `model:string`, `model_raw:string`, `requested_model:string`, `response_model:string`, `provider_id:string`, `provider_kind:string`, `api_endpoint:string`, `transport:string`, `inference_gateway:string`, `frontier_source:string`, `is_auto:bool`, `is_byok:bool`, `after_resume:bool`, `rte:bool`, `effort:string`, `reasoning_summary_mode:string`, `context_tier:string` |
| Tokens & caching | `input_tokens:long` *(disjoint uncached)*, `output_tokens:long`, `cache_read_tokens:long`, `cache_creation_tokens:long`, `cache_creation_1h_tokens:long`, `thinking_tokens:long`, `tool_tokens:long`, `max_prompt_tokens:long`, `cache_details_reported:bool`, `cache_ttl_seconds:long`, `cache_policy_ttl_seconds:long`, `cache_expires_at:datetime` |
| Billing | `nano_aiu:long`, `premium_multiplier:real`, `ai_credits_status:string`, `billed_cost_usd:real`, `estimated_list_usd:real`, `token_pricing:dynamic` |
| Latency & wire | `duration_ms:real`, `ttft_ms:real`, `output_ttft_ms:real`, `inter_token_latency_ms:real`, `thinking_ms:real`, `request_body_bytes:long`, `request_body_wire_bytes:long`, `request_body_encoding:string` |
| Thinking & tool health | `thinking_provider:string`, `thinking_chars:long`, `thinking_visible_blocks:long`, `thinking_encrypted_only_blocks:long`, `thinking_has_signature:bool`, `thinking_dropped_blocks:long`, `available_tools:long`, `num_tool_calls:long`, `custom_tool_call_count:long`, `orphan_tool_call_count:long`, `unmatched_tool_result_count:long`, `tool_counts:dynamic`, `server_tools:dynamic`, `content_filter_triggered:bool`, `attribution_mcp_server:string`, `attribution_skill:string` |
| Outcome & errors | `finish_reason:string`, `is_error:bool`, `http_status:long`, `error_type:string`, `error_code:string`, `provider_error_code:string`, `provider_error_type:string`, `error_message:string` |

#### 7. `session_thinking` *(Append-once; Partition: `(ts, session_id)`; PK: `node_id, session_id, thinking_key`; Retention: `thinking`)*

One row per individual block in `reasoningBlocks.blocks[]` (including encrypted-only blocks with `text = null` so reasoning presence and encrypted payload volume are measurable without false positives):

- `node_id:string`, `session_id:string`, `thinking_key:string`, `ts:datetime`, `tool:string`, `agent_id:string`, `window_id:string`, `interaction_id:string`, `turn_index:long`, `request_key:string`, `api_call_id:string`, `message_id:string`, `block_index:long`, `model:string`, `model_raw:string`, `provider:string` (`anthropic-messages` / `openai-responses` / `legacy-flat` / `claude-code` / `vscode`), `block_kind:string` (`thinking` / `summary_text` / `encrypted_only` / `redacted`), `has_encrypted_content:bool`, `encrypted_bytes:long`, `has_signature:bool`, `opaque_id:string`, `chars:long`, `text:string`, `blob_hash:string`.

#### 8. `session_messages` *(Append-once; Partition: `(ts, session_id)`; PK: `node_id, session_id, message_key`; Retention: `message`)*

Unifies `session_prompts`, assistant replies, and legacy chat message tables (`vscode_chat_messages`, `cursor_session_messages`):

- `node_id:string`, `session_id:string`, `message_key:string`, `ts:datetime`, `tool:string`, `agent_id:string`, `window_id:string`, `interaction_id:string`, `turn_index:long`, `request_key:string`, `api_call_id:string`, `message_id:string`, `originating_message_id:string`, `role:string` (`system` / `user` / `assistant`), `source:string`, `phase:string`, `delivery_mode:string`, `is_autopilot_continuation:bool`, `parent_agent_task_id:string`, `text_bytes:long`, `transformed_bytes:long`, `text:string` (redacted preview up to 16 KiB), `blob_hash:string` (full text in `content_blobs` when larger), `attachments:dynamic`, `causal_dependencies:dynamic`, `tool_request_ids:dynamic`.

#### 9. `session_timeline` *(Append-once; Partition: `(ts, session_id)`; PK: `node_id, session_id, seq`; Retention: `history` 365d)*

Replaces the `session_steps` table with a compact metadata-only execution spine:

- `node_id:string`, `session_id:string`, `seq:long`, `ts:datetime`, `event_id:string`, `parent_event_id:string`, `event_type:string`, `kind:string`, `phase:string`, `tool:string`, `agent_id:string`, `window_id:string`, `interaction_id:string`, `turn_index:long`, `api_call_id:string`, `tool_call_id:string`, `entity_table:string`, `entity_key:string`, `name:string`, `status:string`, `duration_ms:real`, `context_tokens:long`, `context_limit:long`, `preview:string` (≤200 chars), `trace_id:string`, `span_id:string`.

#### 10. `content_blobs` *(Append-once content-addressed; PK: `node_id, blob_hash, chunk_no`; Retention: `blobs`)*

Replaces `file_blobs` and `text_payloads` with one SHA-256 deduplicated store for system prompts, `SKILL.md` bodies, checkpoints, compaction summaries, memory files, rewind pre-images, instruction updates, policy documents, authored workflow code, and spilled message/tool payloads:

- `node_id:string`, `blob_hash:string` (64-hex SHA-256), `chunk_no:long`, `chunk_count:long`, `content_kind:string`, `size_bytes:long`, `content:string`, `first_seen_at:datetime`.

---

### Domain C — Tools, Permissions, Hooks, Files, Commits, and Skills (`7` tables)

#### 11. `tool_invocations` *(Append-once; Partition: `(ts, session_id)`; PK: `node_id, session_id, tool_call_id`; Retention: `history` 365d)*

| Column Group | Columns and Types |
|---|---|
| Identity & correlation | `node_id:string`, `session_id:string`, `tool_call_id:string`, `ts:datetime`, `completed_at:datetime`, `duration_ms:real`, `confirm_wait_ms:real`, `tool:string`, `source:string`, `agent_id:string`, `window_id:string`, `interaction_id:string`, `turn_index:long`, `request_key:string`, `api_call_id:string`, `fusion_id:string`, `fusion_phase_id:string` |
| Tool & target | `tool_name:string`, `tool_title:string`, `intention_summary:string`, `category:string`, `detail_kind:string`, `detail:string`, `mcp_server:string`, `mcp_tool:string`, `mcp_config_source:string`, `mcp_transport:string`, `target_kind:string`, `target:string`, `command_name:string`, `command_sub:string`, `command_chain:string`, `url_host:string`, `search_path:string`, `arg_names:dynamic`, `read_offset:long`, `read_limit:long` |
| Size, outcome & policy | `input_bytes:long`, `output_bytes:long`, `is_error:bool`, `exit_code:long`, `is_test_run:bool`, `test_label:string`, `is_edit:bool`, `is_external:bool`, `is_user_requested:bool`, `sandboxed:bool`, `rte:bool`, `interrupted:bool`, `confirm:string`, `error_code:string`, `error_summary:string`, `error_remediation:string`, `telemetry_metrics:dynamic`, `telemetry_properties:dynamic` |

#### 12. `tool_io_text` *(Append-once; Partition: `(ts, session_id)`; PK: `node_id, session_id, tool_call_id`; Retention: `tool_io`)*

- `node_id:string`, `session_id:string`, `tool_call_id:string`, `ts:datetime`, `agent_id:string`, `tool_name:string`, `input:dynamic` (native JSON, redacted), `result_preview:string`, `input_blob_hash:string`, `result_blob_hash:string`.
- Both `session_id` and `ts` are mandatory at write time, preventing null-partition orphan rows.

#### 13. `permission_events` *(Append-once; Partition: `(ts, session_id)`; PK: `node_id, session_id, request_id`; Retention: `history` 365d)*

- `node_id:string`, `session_id:string`, `request_id:string`, `ts:datetime`, `completed_at:datetime`, `wait_ms:real`, `tool:string`, `agent_id:string`, `interaction_id:string`, `turn_index:long`, `tool_call_id:string`, `agent_mode:string`, `permission_mode:string`, `kind:string` (`shell`/`write`/`read`/`url`/`mcp`/`elicitation`/`recovery`), `decision:string`, `decision_source:string`, `intention:string`, `assisted_approval_status:string`, `assisted_approval_reason:string`, `request_sandbox_bypass:bool`, `sandbox_bypass_reason:string`, `sandbox_path_grant:dynamic`, `has_write_redirection:bool`, `commands:dynamic`, `possible_paths:dynamic`, `possible_urls:dynamic`, `human_response_kind:string`, `was_freeform:bool`, `recovery_episode_id:string`, `recovery_attempts:dynamic`.

#### 14. `hook_executions` *(Append-once; Partition: `(ts, session_id)`; PK: `node_id, session_id, hook_call_id`; Retention: `history` 365d)*

Unifies Copilot CLI `events.jsonl` `hook.start`/`hook.end` pairs and external wrapper hooks (`hook_calls`):

- `node_id:string`, `session_id:string`, `hook_call_id:string`, `ts:datetime`, `duration_ms:real`, `overhead_ms:real`, `tool:string`, `source:string` (`events` / `wrapper`), `agent_id:string`, `interaction_id:string`, `turn_index:long`, `tool_call_id:string`, `tool_name:string`, `hook_type:string`, `success:bool`, `decision:string`, `exit_code:long`, `stop_reason:string`, `error_message:string`, `error_source:string`, `payload_bytes:long`, `stdout_bytes:long`, `stderr_bytes:long`, `command_hash:string`, `payload:dynamic`, `output_blob_hash:string`.

#### 15. `file_events` *(Append-once; Partition: `(ts, session_id)`; PK: `node_id, session_id, file_event_key`; Retention: `history` 365d)*

Unifies `file_write_events`, `session_files`, `session_loaded_files`, `file_history` (from both `rewind-file-snapshots/` and `rewind-snapshots/`), and memory writes, preserving `agent_id` on every read and write:

- `node_id:string`, `session_id:string`, `file_event_key:string`, `ts:datetime`, `tool:string`, `agent_id:string`, `interaction_id:string`, `turn_index:long`, `tool_call_id:string`, `tool_name:string`, `action:string` (`read`/`loaded_system_prompt`/`loaded_skill`/`loaded_agent`/`edit`/`create`/`delete`/`rename`/`rewind_preimage`/`memory_store`/`memory_vote`/`outside_edit`), `path:string`, `mechanism:string`, `actor:string`, `lines_added:long`, `lines_removed:long`, `before_blob_hash:string`, `after_blob_hash:string`, `before_bytes:long`, `after_bytes:long`, `before_source:string`, `after_source:string`, `detail:dynamic`.

#### 16. `session_commits` *(Append-once; Partition: `(ts, session_id)`; PK: `node_id, session_id, sha`; Retention: `history` 365d)*

- `node_id:string`, `session_id:string`, `sha:string`, `ts:datetime`, `tool:string`, `agent_id:string`, `interaction_id:string`, `tool_call_id:string`, `basis:string`, `author_name:string`, `author_email:string`, `subject:string`.

#### 17. `skill_uses` *(Append-once; Partition: `(ts, session_id)`; PK: `node_id, session_id, skill_event_id`; Retention: `history` 365d)*

Captures `skill.invoked`, `skill.invoked_ref`, `skill.context_delivered_ref`, `model.embedding_retrieval_injection`, and Claude/Codex skill loads:

- `node_id:string`, `session_id:string`, `skill_event_id:string`, `ts:datetime`, `tool:string`, `agent_id:string`, `interaction_id:string`, `turn_index:long`, `tool_call_id:string`, `event_kind:string` (`invoked` / `invoked_ref` / `context_delivered` / `embedding_retrieved`), `name:string`, `trigger:string`, `source:string`, `path:string`, `plugin_name:string`, `plugin_version:string`, `model:string`, `content_id:string`, `content_blob_hash:string`, `content_bytes:long`, `allowed_tools:dynamic`.

---

### Domain D — Multi-Agent, Dynamic Workflows, Fused Replies, and Autopilot (`6` tables)

#### 18. `agents` *(Mutable + `agents_current` MV; PK: `node_id, session_id, agent_id`; Retention: `history` 365d)*

Unifies `subagent.*`, `session.db.workflow_agents` + `workflow_agent_observability`, Claude subagents, and VS Code subagents, with complete token and credit rollups:

- `node_id:string`, `session_id:string`, `agent_id:string`, `tool:string`, `agent_name:string`, `agent_display_name:string`, `agent_type:string`, `description:string`, `task_blob_hash:string`, `parent_agent_id:string`, `parent_tool_call_id:string`, `spawn_depth:long`, `workflow_run_id:string`, `workflow_phase_id:string`, `execution_mode:string` (`sync` / `background`), `resumable:bool`, `multi_turn:bool`, `started_at:datetime`, `ended_at:datetime`, `duration_ms:real`, `active_ms:real`, `status:string` (`running` / `completed` / `failed` / `cancelled`), `cancelled:bool`, `requested_model:string`, `first_dispatched_model:string`, `configured_model_preference:string`, `explicit_model_override:bool`, `model_selection_source:string`, `model:string`, `model_raw:string`, `requested_effort:string`, `resolved_effort:string`, `requested_context_tier:string`, `resolved_context_tier:string`, `prompt_token_limit:long`, `context_window_tokens:long`, `cwd:string`, `git_branch:string`, `worktree_path:string`, `request_count:long`, `tool_call_count:long`, `input_tokens:long`, `output_tokens:long`, `cache_read_tokens:long`, `cache_creation_tokens:long`, `thinking_tokens:long`, `nano_aiu:long`, `billed_cost_usd:real`, `estimated_list_usd:real`, `error:string`, `observed_at:datetime`, `_v:datetime`, `_deleted:bool`.

#### 19. `workflow_runs` *(Mutable + `workflow_runs_current` MV; PK: `node_id, session_id, run_id`; Retention: `history` 365d)*

Populated from `session.db` (`workflow_runs`, `workflow_phases`, `workflow_progress`, `workflow_journal`—reading `workflow_*` only, never summing the mirrored `factory_*` tables!) plus `extensions/<name>/` and Claude `workflows/wf_*.json`:

- `node_id:string`, `session_id:string`, `run_id:string`, `parent_run_id:string`, `root_run_id:string`, `tool:string`, `workflow_name:string`, `description:string`, `status:string`, `owner_extension_id:string`, `is_authored:bool`, `extension_blob_hash:string`, `initiated_by_tool:string`, `approved_by_permission:bool`, `attempt:long`, `interrupted:bool`, `started_at:datetime`, `completed_at:datetime`, `elapsed_ms:real`, `consumed_subagents:long`, `consumed_nano_aiu:long`, `journal_entries:long`, `progress_events:long`, `declared_limits:dynamic`, `approved_limits:dynamic`, `phases:dynamic`, `args:dynamic`, `failure:dynamic`, `pause:dynamic`, `error:string`, `_v:datetime`.

#### 20. `workflow_credit_charges` *(Append-once; Partition: `(ts, session_id)`; PK: `node_id, session_id, run_id, charge_id`; Retention: `history` 365d)*

Populated from `session.db` `workflow_credit_charges` joined with `workflow_credit_charge_attribution`:

- `node_id:string`, `session_id:string`, `run_id:string`, `charge_id:string` *(joins 1:1 to `requests.api_call_id`)*, `agent_id:string`, `ts:datetime`, `nano_aiu:long`.

#### 21. `fusion_runs` *(Append-once; Partition: `(ts, session_id)`; PK: `node_id, session_id, fusion_id`; Retention: `history` 365d)*

Captures multi-phase fused replies (`session.fusion_resolved`, `session.fusion_route_failed`, `session.fusion_commit_started`, `session.fusion_change_checkpoint`, `session.fusion_completed`) and `session.auto_mode_resolved`:

- `node_id:string`, `session_id:string`, `fusion_id:string`, `ts:datetime`, `interaction_id:string`, `turn_id:string`, `synthetic_model:string`, `policy:string`, `policy_version:string`, `pattern:string`, `route_source:string`, `rule_id:string`, `primary_model:string`, `primary_effort:string`, `secondary_model:string`, `judge_model:string`, `repair_model:string`, `follow_up_model:string`, `fallback_model:string`, `final_source_model:string`, `final_source_phase_id:string`, `routing_latency_ms:real`, `scores:dynamic`, `phase_plan:dynamic`, `outcome:string`, `degraded_reason:string`, `phase_count:long`, `duration_ms:real`, `request_count:long`, `input_tokens:long`, `output_tokens:long`, `cached_tokens:long`, `cache_write_tokens:long`, `nano_aiu:long`, `lines_added:long`, `lines_removed:long`, `files_modified:dynamic`.

#### 22. `fusion_phases` *(Append-once; Partition: `(ts, session_id)`; PK: `node_id, session_id, fusion_id, phase_id`; Retention: `history` 365d)*

Captures `assistant.fusion_phase_completed`, `assistant.fusion_phase_failed`, and `session.fusion_handoff`:

- `node_id:string`, `session_id:string`, `fusion_id:string`, `phase_id:string`, `ts:datetime`, `phase_kind:string`, `role:string`, `conversation_scope:string`, `model:string`, `model_raw:string`, `effort:string`, `status:string`, `verdict:string`, `duration_ms:real`, `ended_with_bg_work:bool`, `projection_mode:string`, `handoff_target_phase_id:string`, `handoff_target_model:string`, `request_count:long`, `input_tokens:long`, `output_tokens:long`, `cached_tokens:long`, `cache_write_tokens:long`, `nano_aiu:long`, `error_reason:string`, `error_message:string`.

#### 23. `autopilot_objectives` *(Mutable + `autopilot_objectives_current` MV; PK: `node_id, session_id, objective_id`; Retention: `history` 365d)*

Populated from `autopilot-objective.json`, `session.autopilot_objective_changed`, and `task-analytics.json`:

- `node_id:string`, `session_id:string`, `objective_id:long`, `status:string`, `autopilot_origin:string`, `turn_count:long`, `continuation_count:long`, `resume_count:long`, `token_count:long`, `credit_count_nano_aiu:long`, `pause_reason:string`, `anchor_event_id:string`, `last_turn_event_id:string`, `unresolved_boundaries:long`, `created_at:datetime`, `updated_at:datetime`, `objective_preview:string`, `completion_summary_blob_hash:string`, `_v:datetime`.

---

### Domain E — Context Lifecycle, Prompt-Cache Diagnostics, and Digests (`5` tables)

#### 24. `compactions_and_rollovers` *(Append-once; Partition: `(ts, session_id)`; PK: `node_id, session_id, event_id`; Retention: `history` 365d)*

Unifies `session.compaction_start`, `session.compaction_complete` (both succeeded and failed), `session.truncation`, `session.context_cleared`, `recovery/agents/~<hex>/checkpoint.json`, and `files/history/agents/~<hex>/windows/*.json`:

- `node_id:string`, `session_id:string`, `event_id:string`, `ts:datetime`, `tool:string`, `agent_id:string`, `interaction_id:string`, `turn_index:long`, `kind:string` (`compaction` / `truncation` / `rollover` / `window_archive` / `recovery_checkpoint`), `attempt_id:string`, `trigger:string`, `success:bool`, `outcome:string`, `checkpoint_no:long`, `checkpoint_path:string`, `window_id:string`, `prev_window_id:string`, `revision:long`, `history_position_event_id:string`, `before_tokens:long`, `after_tokens:long`, `tokens_removed:long`, `system_tokens:long`, `conversation_tokens:long`, `tool_tokens:long`, `token_limit:long`, `token_accounting_basis:string`, `before_messages:long`, `after_messages:long`, `messages_removed:long`, `duration_ms:real`, `apply_delay_ms:real`, `suspended_ms:real`, `summarizer_model:string`, `summarizer_effort:string`, `summarizer_request_id:string`, `summarizer_input_tokens:long`, `summarizer_output_tokens:long`, `summarizer_nano_aiu:long`, `summary_blob_hash:string`, `error:string`, `metrics:dynamic`.

#### 25. `cache_diagnostics` *(Append-once; Partition: `(ts, session_id)`; PK: `node_id, session_id, event_id`; Retention: `history` 365d)*

Populated from `session.usage_checkpoint` (`modelCacheState`, `promptCacheBreakState`) and `system.message.contentBlocks[{isStatic}]`:

- `node_id:string`, `session_id:string`, `event_id:string`, `ts:datetime`, `tool:string`, `agent_id:string`, `kind:string` (`usage_checkpoint` / `cache_break` / `prompt_prefix_split`), `model:string`, `cache_ttl_seconds:long`, `cache_expires_at:datetime`, `static_prefix_bytes:long`, `dynamic_suffix_bytes:long`, `break_state:dynamic`, `model_cache_state:dynamic`, `cumulative_nano_aiu:long`, `cumulative_premium_requests:real`.

#### 26. `session_context_items` & `context_lists` *(2 tables; Retention: `history` 365d)*

Retains the Layout `4` list-pointer deduplication design, dropping `project` from keys and adding `window_id:string` and `is_static:bool`:
- `session_context_items` *(Mutable + `session_context_items_current` MV; PK: `node_id, session_id, agent_id, window_id, kind, name`)*
- `context_lists` *(Append-once content-addressed by list hash; PK: `node_id, list_id, name`)*

#### 27. `session_digests` *(Mutable + `session_digests_current` MV; PK: `node_id, session_id, agent_id, kind, seq`; Retention: `digests`)*

- `node_id:string`, `session_id:string`, `agent_id:string`, `kind:string` (`checkpoint` / `compact_summary` / `task_summary` / `todo_list` / `workflow_summary` / `plan_md` / `recovery_checkpoint`), `seq:long`, `ts:datetime`, `tool:string`, `title:string`, `preview:string`, `blob_hash:string`, `size_bytes:long`, `event_id:string`, `structured:dynamic` (holds `todo_deps` DAG edges for `todo_list` and section lengths for checkpoints), `_v:datetime`.

---

### Domain F — Live In-Flight, Host/Runtime, Config, Investigations, Fleet Ops, and OTel (`20` tables in 2 groups)

#### 28. Operational, Runtime, and Investigation Tables

| Table | Write Mode & Key | Retention | Key Changes from Layout 14 |
|---|---|---|---|
| `live_inflight` | Mutable (`node_id, session_id, entity_kind, entity_id`) | `2h` | New table holding in-progress turns, tool calls, and subagents so Tier 1 fact tables remain append-once. |
| `system_snapshots` | Append-once (`node_id, ts`) | `30d` | `cpu_per_core` changed from `string` to `dynamic`; drop `project`, `rowid`, `_deleted`. |
| `process_snapshots` | Append-once (`node_id, ts, pid`) | `30d` | Partitioned by `UniformRange(ts, 1d)`; drop `project`, `rowid`, `_deleted`. |
| `session_processes` | Append-once (`node_id, session_id, pid, joined_at`) | `history` | Drop `project`, `rowid`, `_deleted`. |
| `runtime_metrics` | Append-once (`node_id, ts, metric, seq`) | `14d` | Replaces `metrics`; excludes duplicated `otel.*` series already captured in OTel or fact tables. |
| `tool_config_snapshots` | Append-once per hash change (`node_id, tool, project_path, scope, config_hash`) | `90d` | Consolidates `tool_config`, `environment_vars`, and static policy files into one hash-deduplicated table (`entries:dynamic`). |
| `investigations`, `investigation_sections`, `investigation_items` | Mutable + `*_current` MVs (`node_id, investigation_id[, section[, ordinal]]`) | `history` | Retain Layout 12 incremental analyzer model; remove `project` from PKs. |
| `schema_version`, `node_heartbeats`, `index_breakdowns`, `data_quality_status`, `update_requests`, `datapoint_catalog`, `session_sources` | Operational fleet metadata | `7d` (`node_heartbeats`), `24h` (`index_breakdowns`), `365d` (others) | Splits `maintenance_state` so `475 KB`+ `index_breakdown` payloads expire in `24h` instead of accumulating 365d; `datapoint_catalog` writes once per YAML content SHA-256; `session_sources` gets a `_current` MV. |

#### 29. OpenTelemetry Raw Tables (`OTELTraces`, `OTELPayloads`, `OTELLogs`, `OTELMetrics`)

- Unified shared physical tables (no per-node `OTEL*__<key>` split); `DurationMs` standardized to `real` to match fact tables; `ReportedSkillNames`, `ReportedMcpServers`, `FinishReasons`, and `ReportedCustomAgentNames` converted from `string` to `dynamic`.
- `OTELMetrics` drops empty-`SessionId` SDK histogram bucket rows by default (configurable flag if raw SDK debugging is explicitly enabled) and uses `7d` default retention.

---

## 5. Native Materialized Views, Partitioning, and Retention Policies

### 5.1 Partitioning Policies

Apply at table creation time so both single-session and time-window queries prune extents automatically:

```json
{
  "PartitionKeys": [
    {
      "ColumnName": "ts",
      "Kind": "UniformRange",
      "Properties": {
        "Reference": "2026-01-01T00:00:00",
        "RangeSize": "1.00:00:00",
        "OverrideCreationTime": false
      }
    },
    {
      "ColumnName": "session_id",
      "Kind": "Hash",
      "Properties": {
        "Function": "XxHash64",
        "MaxPartitionCount": 64,
        "PartitionAssignmentMode": "Uniform"
      }
    }
  ],
  "EffectiveDateTime": "2026-01-01T00:00:00"
}
```

### 5.2 Native Kusto Materialized Views

**Entity Current-State MVs (`13` views)** (replacing full-table `arg_max(_v, *)` scans):
- `sessions_current` over `sessions`: `summarize arg_max(_v, *) by node_id, session_id`
- `agents_current` over `agents`: `summarize arg_max(_v, *) by node_id, session_id, agent_id`
- `session_turns_current` over `session_turns`: `extend event_hour = bin(ts, 1h) | summarize arg_max(_v, *) by event_hour, node_id, session_id, interaction_id`
- `workflow_runs_current` over `workflow_runs`: `summarize arg_max(_v, *) by node_id, session_id, run_id`
- `autopilot_objectives_current` over `autopilot_objectives`: `summarize arg_max(_v, *) by node_id, session_id, objective_id`
- `session_artifacts_current` over `session_artifacts`: `summarize arg_max(_v, *) by node_id, session_id, rel_path`
- `session_folders_current` over `session_folders`: `summarize arg_max(_v, *) by node_id, session_id`
- `session_context_items_current` over `session_context_items`: `summarize arg_max(_v, *) by node_id, session_id, agent_id, window_id, kind, name`
- `session_digests_current` over `session_digests`: `summarize arg_max(_v, *) by node_id, session_id, agent_id, kind, seq`
- `session_sources_current` over `session_sources`: `summarize arg_max(_v, *) by node_id, source_file`
- `investigations_current`, `investigation_sections_current`, `investigation_items_current` over `investigations*`: `summarize arg_max(_v, *) by <PK>`

**Aggregate Rollup MVs over Append-Once Fact Tables (`5` views)** (completely replacing `TotalsKeeper` and `totals.keep.kql`):

```kql
.create ifnotexists materialized-view with (autoUpdateSchema=true, folder="aictl/rollups")
session_hourly_rollup_mv on table requests
{
    requests
    | summarize
        calls = count(),
        errors = countif(is_error),
        input_tokens = sum(coalesce(input_tokens, long(0))),
        output_tokens = sum(coalesce(output_tokens, long(0))),
        cache_read_tokens = sum(coalesce(cache_read_tokens, long(0))),
        cache_creation_tokens = sum(coalesce(cache_creation_tokens, long(0))),
        thinking_tokens = sum(coalesce(thinking_tokens, long(0))),
        nano_aiu = sum(coalesce(nano_aiu, long(0))),
        estimated_list_usd = sum(coalesce(estimated_list_usd, 0.0)),
        billed_cost_usd = sum(coalesce(billed_cost_usd, 0.0)),
        billed_cost_calls = countif(isnotnull(billed_cost_usd)),
        duration_ms_sum = sum(coalesce(duration_ms, 0.0)),
        first_ts = min(ts),
        last_ts = max(ts)
      by event_hour = bin(ts, 1h), node_id, session_id, agent_id, tool, model, provider_id, effort
}

.create ifnotexists materialized-view with (autoUpdateSchema=true, folder="aictl/rollups")
session_tools_hourly_mv on table tool_invocations
{
    tool_invocations
    | summarize
        calls = count(),
        errors = countif(is_error),
        tests = countif(is_test_run),
        test_failures = countif(is_test_run and is_error),
        edits = countif(is_edit),
        denied = countif(confirm == "denied"),
        blocked = countif(confirm == "blocked"),
        duration_ms_sum = sum(coalesce(duration_ms, 0.0)),
        confirm_wait_ms_sum = sum(coalesce(confirm_wait_ms, 0.0)),
        input_bytes = sum(coalesce(input_bytes, long(0))),
        output_bytes = sum(coalesce(output_bytes, long(0)))
      by event_hour = bin(ts, 1h), node_id, session_id, agent_id, tool, tool_name, category, mcp_server, sandboxed
}

.create ifnotexists materialized-view with (autoUpdateSchema=true, folder="aictl/rollups")
daily_skill_usage_mv on table skill_uses
{
    skill_uses
    | summarize uses = count(), ref_uses = countif(event_kind == "invoked_ref")
      by day = bin(ts, 1d), node_id, tool, name, trigger, source, plugin_name
}

.create ifnotexists materialized-view with (autoUpdateSchema=true, folder="aictl/rollups")
daily_fusion_mv on table fusion_runs
{
    fusion_runs
    | summarize
        runs = count(),
        degraded = countif(isnotempty(degraded_reason)),
        duration_ms_sum = sum(coalesce(duration_ms, 0.0)),
        nano_aiu = sum(coalesce(nano_aiu, long(0))),
        requests = sum(coalesce(request_count, long(0)))
      by day = bin(ts, 1d), node_id, synthetic_model, pattern, policy, primary_model, final_source_model, outcome
}

.create ifnotexists materialized-view with (autoUpdateSchema=true, folder="aictl/rollups")
daily_hook_health_mv on table hook_executions
{
    hook_executions
    | summarize runs = count(), failures = countif(not(success)), duration_ms_sum = sum(coalesce(duration_ms, 0.0))
      by day = bin(ts, 1d), node_id, tool, hook_type, source
}
```

### 5.3 Retention Classes

| Class | Default Period | Tables |
|---|---|---|
| `history` | `365d` | `sessions`, `session_config_events`, `session_artifacts`, `session_folders`, `session_turns`, `requests`, `session_timeline`, `tool_invocations`, `permission_events`, `hook_executions`, `file_events`, `session_commits`, `skill_uses`, `agents`, `workflow_runs`, `workflow_credit_charges`, `fusion_runs`, `fusion_phases`, `autopilot_objectives`, `compactions_and_rollovers`, `cache_diagnostics`, `session_context_items`, `context_lists`, `session_processes`, `investigations*`, `session_sources` |
| `message` | `180d` *(configurable)* | `session_messages` |
| `thinking` | `180d` *(configurable)* | `session_thinking` |
| `tool_io` | `30d` *(configurable)* | `tool_io_text` |
| `digests` | `365d` | `session_digests` |
| `blobs` | `180d` *(configurable)* | `content_blobs` |
| `config` | `90d` | `tool_config_snapshots` |
| `runtime` | `30d` | `system_snapshots`, `process_snapshots`, `runtime_metrics` (`14d`), `OTELTraces`, `OTELPayloads`, `OTELLogs` |
| `ephemeral` | `7d` / `24h` / `2h` | `OTELMetrics` (`7d`), `node_heartbeats` (`7d`), `index_breakdowns` (`24h`), `live_inflight` (`2h`) |

---

## 6. Source-to-Schema Mapping (Complete Coverage of `session-state`)

One unified per-session reader (`CopilotSessionReader`) processes an entire `<session-id>/` directory cohesively in one pass, replacing the five separate Copilot readers in Layout `14`:

| Source in `<copilot-home>` | Target v2 Tables | Notes |
|---|---|---|
| `workspace.yaml` (all 19 keys) | `sessions` | Sets `client_name`, `last_client_name`, `repository`, `host_type`, `fork_count`, `mc_*`, `remote_steerable`, `summary`, `summary_count`, `user_named`; maps `user_named == false` `name` to `title_source = "prompt"`. |
| `events.jsonl` — Lifecycle & Workspace (`session.start`, `resume`, `shutdown`, `model_change`, `context_changed`, `task_complete`, `info`, `remote_steerable_changed`, `plan_changed`, `workspace_file_changed`) | `sessions`, `session_config_events`, `session_digests`, `session_timeline` | Uses **only the latest** `session.shutdown` when falling back from missing `usage_record`. Extracts `agentMetrics` to reconcile `agents`. |
| `events.jsonl` — Messages, Modes & Objectives (`system.message`, `user.message`, `instruction.update*`, `session.mode_*`, `session.autopilot_objective_changed`, `assistant.turn_*`, `assistant.message`) | `session_turns`, `session_messages`, `session_thinking`, `session_context_items`, `context_lists`, `cache_diagnostics`, `session_config_events`, `content_blobs`, `session_timeline` | Unpacks `reasoningBlocks.blocks[]` per provider (`anthropic-messages`, `openai-responses`, `legacy-flat`). Records `system.message.contentBlocks[{isStatic}]` split. Preserves `parentAgentTaskId`, `attachments`, and `transformed_bytes`. |
| `events.jsonl` — Tools (`tool.execution_*`, `tool.user_requested`, `session.tool_baseline`, `session.tool_outcomes_recorded`, `external_tool.*`, `tool_search.activated`) | `tool_invocations`, `tool_io_text`, `file_events`, `session_commits`, `session_config_events`, `session_timeline` | Emits once on completion; in-progress calls go to `live_inflight`. Preserves `agent_id` on every file read/write. |
| `events.jsonl` — Permissions & Elicitation (`permission.*`, `session.permissions_changed`, `permission_grants_recorded`, `permission_recovery`, `human_response.recorded`) + `input-request-journal/` | `permission_events`, `session_config_events`, `session_timeline` | Captures sandbox bypasses, assisted approvals, recovery attempts, and human choices/freeform flags. |
| `events.jsonl` — Subagents, Skills, Hooks (`subagent.*`, `skill.invoked`, `skill.invoked_ref`, `skill.context_delivered_ref`, `hook.start`, `hook.end`) | `agents`, `skill_uses`, `hook_executions`, `content_blobs`, `session_timeline` | Ingests `skill.invoked_ref` identically to `skill.invoked` with `event_kind = "invoked_ref"`. Pairs `hook.start` and `hook.end` by `hookInvocationId` for exact `duration_ms`. Tracks `subagent.completed.cancelled`. |
| `events.jsonl` — Usage & Cache (`session.usage_record`, `session.usage_checkpoint`) | `requests`, `cache_diagnostics`, `agents` (rollup by `env.agentId`), `sessions` | Resolves `api_call_id = usage.apiCallId ?? usage.accounting.usageId`. Captures all 53 usage keys including `nano_aiu:long`, `serviceRequestId`, `outputTtftMs`, `interTokenLatencyMs`, cache TTL/expiry, and `promptCacheBreakState`. |
| `events.jsonl` — Compaction, Rollover, Canvas, Schedules, Binary Assets (`session.compaction_*`, `truncation`, `context_cleared`, `binary_asset`, `canvas.*`, `schedule_*`) | `compactions_and_rollovers`, `session_config_events`, `session_digests`, `content_blobs`, `session_timeline` | Captures failed compactions and `compactionTokensUsed` as `requests` (`source = "compaction"`). |
| `events.jsonl` — Fused Replies & Auto-Mode (`session.auto_mode_resolved`, `session.fusion_*`, `assistant.fusion_phase_*`) | `fusion_runs`, `fusion_phases`, `session_timeline` | Links `requests` and `tool_invocations` via `fusion_id` and `fusion_phase_id`. |
| `events.jsonl` — Model Diagnostics & Errors (`model.*`, `system.notification`, `session.warning`, `session.error`, `abort`, `mcp.oauth_recovery_completed`) | `requests` (`model_call_failure`, `session_error`), `skill_uses` (`embedding_retrieved`), `session_config_events`, `session_timeline` | Captures silent retries, stream interruptions/recoveries, provider error codes, and abort reasons. |
| `session.db` (`todos`, `todo_deps`, `inbox_entries`, `workflow_*`, custom agent tables) | `sessions`, `session_digests`, `workflow_runs`, `workflow_credit_charges`, `agents`, `session_folders` | Reads `workflow_*` only (ignores trigger-mirrored `factory_*` tables to prevent double-counting). Inventories custom table names/row counts without dumping arbitrary private cell data. |
| `checkpoints/*.md`, `recovery/agents/~<hex>/checkpoint.json`, `files/history/agents/~<hex>/windows/*.json` | `compactions_and_rollovers`, `session_digests`, `content_blobs`, `session_artifacts` | Decodes `~<hex>` to `agent_id`, links `source_window` and `history_position` to `events.jsonl`. |
| `autopilot-objective.json`, `task-analytics.json` | `autopilot_objectives` | Parses `creditCountNanoAiu` string directly into 64-bit `long`. |
| `policies/*.json`, `detached-shells/*.lease.json`, `extensions/*`, `rewind-file-snapshots/`, `rewind-snapshots/index.json`, `vscode.metadata.json`, `vscode.requests.metadata.json`, `plan.md` | `session_config_events`, `file_events`, `workflow_runs`, `session_digests`, `session_artifacts`, `content_blobs` | Handles both current `rewind-file-snapshots/` and legacy `rewind-snapshots/index.json`. |
| Sibling `session-store.db` & `data.db` | `sessions` (`source = "store"` fallback), `requests`, `session_messages`, `file_events`, `session_digests` | Persists SQLite row-id watermark in checkpoint state so daemon restarts never re-emit or overwrite `events.jsonl`-backed sessions. Imports `session_refs` (`pr`, `commit`, and `issue`) and `data.db.chat_parent_links`. |

---

## 7. Phased Implementation Plan and Verification Gates

### Phase 0 — Schema Contract, DDL, and `aictl_v2` Provisioning
- Create database `aictl_v2` on the Kusto cluster; freeze the existing database read-only.
- Implement the `48`-table schema, partitioning policies, retention policies, and `18` native MVs (`13` entity `*_current` + `5` aggregate rollups) in `src/aictl/stores/kusto/tables.py`, `schema.py`, `current.py`, `layout.py` (`LAYOUT_VERSION = 15`, `COMPATIBLE_SINCE = 15`), and `writer.py` (enforcing strict `null` handling, rejecting `0`-sentinels on nullable fields, removing `LEGACY_COLUMNS` and `project`-in-key validation).
- Update `docs/storage-schema.md` and `test/test_storage_schema_doc.py` so every table, key, MV, and retention class is guarded automatically.
- **Gate 0:** `pytest test/test_storage_schema_doc.py test/test_kusto_schema.py test/test_store_layout.py test/test_stores_kusto_writer.py` passes; `ensure_schema` provisions `aictl_v2` cleanly with `48` shared tables and `18` native MVs (0 per-node tables, 0 legacy tables, 0 retired functions).

### Phase 1 — Unified Session Readers & Multi-Tool Record Contracts
- Update `src/aictl/records.py` and `src/aictl/session_facts.py` for v2 record types, append-once completed facts, universal `content_blobs` deduplication, uniform `canonical_model_id()` across every table, and dual `model_raw` / `model` + `billed_cost_usd` / `estimated_list_usd` / `nano_aiu` columns.
- Build unified `CopilotSessionReader` covering all items in Section 6 (all 84 event types, `session.db` workflows/todos, `workspace.yaml`, recovery/history/policies/detached-shells/autopilot/rewind/extensions) and fix `CopilotStoreReader` restart watermark persistence.
- Update Claude Code, Codex CLI, and VS Code Chat/Debug ingesters (`src/aictl/ingesters/`) to emit the same v2 records and remove `copilot_session_store.py`'s dead `copilot_session_messages` path.
- **Gate 1:** Unit and fixture test suite (`test_copilot_session_facts.py`, `test_copilot_call_chain.py`, `test_thinking.py`, `test_accuracy_transcript_usage.py`, `test_session_titles.py`, `test_session_counters.py`, plus new fixtures for `apiCallIdFromUsageId`, `skill.invoked_ref`, multi-shutdown resume, `reasoningBlocks` both providers, `workflow_*` / `factory_*` mirror dedup, and `fusion_*` events) passes 100%.

### Phase 2 — Live Collector, OTel Pipeline, and Fleet Ops Cleanup
- Route in-progress turns, tool calls, and subagents to `live_inflight`.
- Remove `src/aictl/stores/kusto/session_totals.py` and `queries/totals.keep.kql`.
- Update OTel receiver (`src/aictl/dashboard/otel_receiver.py`, `src/aictl/stores/kusto/otel.py`, `otel_sink.py`) to stop duplicating unattributed `OTELMetrics` buckets into `runtime_metrics` and use native `dynamic` columns.
- Hash-gate `DatapointCatalog` (`src/aictl/collection_status.py`) against static YAML hashes; move `node_status` to `node_heartbeats` (`7d`) and `index_breakdown` to `index_breakdowns` (`24h`); fix recursive artifact signature detection in `src/aictl/ingesters/session_artifacts.py`.
- **Gate 2:** 2-hour live soak shows steady-state write amplification `< 1.15×`, zero idle-window rewrite loops, zero `datapoint_catalog` churn on restarts, and zero empty-`SessionId` metric duplication.

### Phase 3 — Full Fleet Backfill and Automated Ground-Truth Verification
- Run full backfill of all local session directories and sibling SQLite stores across all nodes into `aictl_v2`.
- Run an automated verification script comparing `aictl_v2` against raw on-disk files and the frozen previous database:
  - **Correlation integrity:** `100%` of `session.usage_record` calls with `apiCallId` or `accounting.usageId` carry non-empty `requests.api_call_id` and link to `session_thinking` and `tool_invocations`.
  - **Zero multi-shutdown inflation:** Resumed pre-`usage_record` sessions match the latest `session.shutdown` total (not the sum across shutdowns).
  - **Restart idempotency:** Restarting the daemon changes `0` `sessions.tool_call_count`, `turn_count`, or `premium_requests` values.
  - **Skill completeness:** `skill_uses` matches `count(skill.invoked) + count(skill.invoked_ref)` on disk.
  - **Reasoning accuracy:** `0` visible `anthropic-messages` thinking blocks flagged as `encrypted_only`; `openai-responses` summarized vs. encrypted-only blocks classified accurately.
  - **Workflow parity:** `workflow_runs`, `agents`, and `workflow_credit_charges` match `session.db` `workflow_*` row counts exactly (never doubled by `factory_*` mirrors) and join to `requests.api_call_id`.
  - **Hygiene & footprint:** `0` `http_status == 0` or `thinking_ms == 0.0` sentinels; `0` epoch-0 timestamps; `0` null-partition MV rows; total compressed storage reduced by `> 50%` relative to Layout `14`.

### Phase 4 — Query Layer, Investigations, and New Analytical Views
- Migrate the `159` KQL queries in `src/aictl/stores/kusto/queries/`, the `13` report queries in `src/aictl/kusto/report/queries/`, `src/aictl/stores/kusto/reader.py`, `live_reader.py`, and `src/aictl/investigations/` to v2 tables and native MVs:
  - Remove `['project']` from all `summarize` keys and `join` predicates.
  - Replace `session_totals_current` + live fallback with direct queries over `session_hourly_rollup_mv` and `session_tools_hourly_mv`.
  - Read `live_inflight` only in live-status views (`board.agent_states`, live drawer).
- Add new single-session and cross-session KQL views for:
  - Full causal call waterfall (turn → fusion phase → request → thinking → tools → permissions → hooks → file events).
  - Workflow agent DAG and per-agent credit waterfall (`workflow_runs` + `agents_current` + `workflow_credit_charges`).
  - Prompt-cache hit rate and break-cause timeline (`requests` + `cache_diagnostics`).
  - Reasoning provider/mode efficiency (`session_thinking` + `requests`).
  - Sandbox policy and permission-friction audit (`permission_events` + `session_config_events`).
  - Context compaction/rollover trajectory (`compactions_and_rollovers`).
- **Gate 4:** Full `pytest` suite (`268` test modules) and UI/API contract tests pass against `aictl_v2`.

### Phase 5 — Dashboard Cutover and Soak
- Point `aictl` daemons and dashboard configuration to `--kusto-database aictl_v2`.
- Monitor query CPU, MV materialization lag (`.show materialized-views`), ingestion latency, and extent counts for 48–72 hours.

### Phase 6 — Deferred Selective Migration of Non-`session-state` Data (Optional)
Run cross-database KQL `.set-or-append` commands directly inside Kusto for any ephemeral data from the frozen previous database that is still desired:

```kql
// Example: migrate historical OTel traces (adjust source database name as needed)
.set-or-append async OTELTraces <|
    database('aictl_current').OTELTraces
    | project
        TraceID, SpanID, ParentID, SpanName, SpanStatus, SpanKind, StartTime, EndTime,
        ResourceAttributes, TraceAttributes, Events, Links, SpanStatusMessage,
        DurationMs = todouble(DurationMs), SessionId, Tool, Model, MachineId, RowKey,
        TurnId, OperationName, AgentName, ToolName, ToolCallId,
        InputTokens, OutputTokens, CacheReadInputTokens, CacheWriteInputTokens, ReasoningOutputTokens,
        ReportedSkillNames = parse_json(ReportedSkillNames),
        ReportedMcpServers = parse_json(ReportedMcpServers),
        ReportedContext, node_id, ResponseId, RequestId, PreviousResponseId, ConversationId,
        InteractionId, Initiator, ProviderName, ResponseModel,
        FinishReasons = parse_json(FinishReasons), ErrorType, HttpStatusCode,
        ToolType, ToolInputChars, ToolResultChars, McpServer, McpToolName, SkillName,
        AgentId, ParentAgentId, AgentType, CopilotCost, CopilotNanoAiu,
        ServerDurationMs, TimeToFirstChunkMs, TurnCount, ProcessExitCode, AppVersion,
        ReportedCustomAgentNames = parse_json(ReportedCustomAgentNames)
```

Follow the same pattern for `OTELPayloads`, external `hook_calls` → `hook_executions`, `system_snapshots`, `process_snapshots`, `session_processes`, `investigations*`, and any `sessions` rows whose `session_id` is absent from `aictl_v2.sessions`. Retire the previous database once validated.

---

## 8. Reference KQL Queries Enabled by `aictl_v2`

### Single-Session Deep Forensic Waterfall

Prunes directly via `Hash(session_id, 64)` with zero `arg_max` deduplication on fact tables:

```kql
let sid = "<session-id>";
requests
| where session_id == sid
| join kind=leftouter (
    session_thinking
    | where session_id == sid
    | summarize
        thinking_block_kinds = make_set(block_kind),
        thinking_providers = make_set(provider),
        visible_thinking_chars = sum(coalesce(chars, long(0))),
        encrypted_thinking_bytes = sum(coalesce(encrypted_bytes, long(0)))
      by api_call_id
) on api_call_id
| join kind=leftouter (
    tool_invocations
    | where session_id == sid
    | summarize
        tools = make_list(tool_name),
        tool_errors = countif(is_error),
        tool_duration_ms = sum(coalesce(duration_ms, 0.0)),
        permission_wait_ms = sum(coalesce(confirm_wait_ms, 0.0))
      by api_call_id
) on api_call_id
| join kind=leftouter (
    fusion_phases
    | where session_id == sid
    | project fusion_phase_id = phase_id, phase_kind, fusion_verdict = verdict
) on fusion_phase_id
| project
    ts, agent_id, turn_index, phase_kind, fusion_verdict,
    model, effort, input_tokens, cache_read_tokens, cache_creation_tokens,
    output_tokens, thinking_tokens, nano_aiu,
    duration_ms, ttft_ms, output_ttft_ms, inter_token_latency_ms,
    thinking_providers, thinking_block_kinds, visible_thinking_chars, encrypted_thinking_bytes,
    tools, tool_errors, tool_duration_ms, permission_wait_ms
| order by ts asc
```

### Cross-Session Credit, Prompt-Cache, and Model Efficiency Analytics

Reads directly from native materialized views (`session_hourly_rollup_mv` + `sessions_current`):

```kql
session_hourly_rollup_mv
| where event_hour >= ago(30d)
| join kind=leftouter (
    sessions_current
    | where not(coalesce(_deleted, false))
    | project node_id, session_id, repository, client_name
) on node_id, session_id
| summarize
    sessions = dcount(session_id),
    calls = sum(calls),
    error_pct = round(100.0 * sum(errors) / max_of(sum(calls), 1), 2),
    ai_credits = round(sum(nano_aiu) / 1e9, 4),
    estimated_list_usd = round(sum(estimated_list_usd), 2),
    billed_usd = round(sum(billed_cost_usd), 2),
    cache_hit_pct = round(100.0 * sum(cache_read_tokens) / max_of(sum(input_tokens + cache_read_tokens + cache_creation_tokens), 1), 1),
    thinking_share_pct = round(100.0 * sum(thinking_tokens) / max_of(sum(output_tokens), 1), 1)
  by repository, client_name, model, effort
| order by ai_credits desc
```
