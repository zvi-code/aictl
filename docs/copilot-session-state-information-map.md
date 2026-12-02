# GitHub Copilot CLI session-state information map

An anonymized structural reference rewritten from an existing local-state
inventory. It describes file names, schema keys, and relationships, not a
supported storage API or a guarantee about every CLI release.

The original inventory's personal paths, session identifiers, repository and task
names, captured content, timestamps, usage measurements, and build fingerprints
are omitted. Internal routing policies, experiment assignments, and
organization-specific examples are also omitted. Examples below are schematic;
angle-bracketed values are placeholders, not captured records or measurements.

Throughout this document, `<copilot-home>` means the Copilot user-data directory,
typically `%USERPROFILE%\.copilot` on Windows. `<session-id>` means a session
directory identifier.

## 1. Scope and interpretation

A session directory is not a fixed template. Its contents depend on the CLI
version, client, tools used, compaction or rollover activity, and shutdown state.
The inventory included both older and newer layouts; their presence here does
not establish when a feature was introduced or removed.

The main distinctions are:

- `events.jsonl` holds the persisted session event stream.
- `workspace.yaml` holds session and workspace metadata.
- `session.db` holds structured runtime data and can also contain agent-created
  tables.
- Artifact, recovery, and rewind directories hold additional content that is not
  necessarily visible in a plain transcript.
- Cross-session indexes and application state live outside individual session
  directories.

Missing files or fields do not by themselves establish that an operation did not
occur. Conversely, an on-disk artifact does not establish that its owning process
is still running.

## 2. Top-level layout

```text
<copilot-home>\session-state\
|-- <session-id>\                  Session workspace
|-- .session-operation-locks\      Per-session operation locks
|-- optimistic-chat-<id>\          Client-created placeholder workspace
`-- <other-directory>\            Not necessarily a session
```

Session directories normally use UUID-shaped names. A reader should not treat
every directory as a session solely because it is under `session-state`.

An initialized session can contain only `workspace.yaml` and scaffold directories
such as `checkpoints\`, `files\`, and `research\`. It need not yet contain
`events.jsonl` or `session.db`.

The inventory also described:

| Entry | Role |
|---|---|
| `.session-operation-locks\<session-id>.lock` | Coordination for operations against a session |
| `optimistic-chat-<id>\files\` | Placeholder storage before a chat client binds a session |
| Nonstandard directories | May be scratch storage rather than runtime-created sessions |

`session.start.data.producer` identifies the producer. Producers can emit
different metadata subsets while using similar directory layouts.

## 3. Per-session filesystem

```text
<session-id>\
|-- workspace.yaml
|-- events.jsonl
|-- session.db
|-- checkpoints\
|   |-- index.md
|   `-- <number>-<slug>.md
|-- files\
|   |-- checkpoint.md
|   |-- agents\~<encoded-agent-id>\notes\...
|   |-- shared_notes\...
|   |-- history\agents\~<encoded-agent-id>\windows\<window-number>.json
|   |-- transcript-images\<content-hash>.png
|   `-- <session-artifact>
|-- research\
|-- recovery\
|   `-- agents\~<encoded-agent-session-id>\checkpoint.json
|-- rewind-file-snapshots\
|   |-- tracking.json
|   `-- backups\<content-hash>
|-- rewind-snapshots\
|   |-- index.json
|   `-- backups\<backup-id>
|-- detached-shells\
|   |-- owner.heartbeat
|   |-- <shell-id>.lease.json
|   |-- <shell-id>.keep
|   `-- <shell-id>.watchdog
|-- policies\
|   `-- <policy-hash>.json
|-- input-request-journal\
|   `-- <interaction-or-turn-id>\<request-id>.json
|-- extensions\
|   `-- <extension-name>\
|       |-- extension.mjs
|       `-- .authored-workflow
|-- .notebook-canvas\
|   |-- notebooks\<name>.ipynb
|   `-- checkpoints\<name>\<checkpoint-id>.json
|-- plan.md
|-- task-analytics.json
|-- autopilot-objective.json
|-- vscode.metadata.json
|-- vscode.requests.metadata.json
|-- .workspace-fork.lock
|-- .detached
|-- inuse.<pid>.lock
|-- inuse.<pid>.hold
`-- workspace.yaml.tmp.<id>
```

This tree combines optional and legacy entries. It is not the expected content of
every session.

| Entry | Purpose |
|---|---|
| `workspace.yaml` | Session identity, workspace, title, client, and synchronization metadata |
| `events.jsonl` | Persisted conversation and runtime event stream |
| `session.db` | Todos, messaging, workflow state, and task-specific SQLite tables |
| `checkpoints\` | Compaction handoff summaries |
| `files\` | Session artifacts, notes, images, and archived context windows |
| `research\` | Scaffolded directory; its presence alone does not establish stored research |
| `recovery\` | Private rollover checkpoints and context-window bindings |
| `rewind-file-snapshots\` | File-level rewind tracking and pre-edit backups |
| `rewind-snapshots\` | Older turn-level snapshot manifests and backups |
| `detached-shells\` | Background-shell ownership, heartbeat, and supervision state |
| `policies\` | Session policy snapshots |
| `input-request-journal\` | Recorded user-input request identifiers |
| `extensions\` | Session-scoped extension and authored-workflow modules |
| `.notebook-canvas\` | Notebook and canvas checkpoint state |
| `plan.md` | Optional task plan |
| `task-analytics.json` | Open-task turn-boundary tracking |
| `autopilot-objective.json` | Objective state and cumulative accounting |
| `vscode.metadata.json` | Legacy editor and origin metadata |
| `vscode.requests.metadata.json` | Editor request-to-tool-edit correlation |
| Lock, hold, and marker files | Process ownership or coordination state |
| `workspace.yaml.tmp.<id>` | Possible interrupted atomic-write artifact |

## 4. Metadata and artifact formats

### 4.1 `workspace.yaml`

The inventory described these keys. Not every file contains every key.

| Key | Type or format | Role |
|---|---|---|
| `id` | String | Session identifier |
| `cwd` | Path string | Initial working directory |
| `user_named` | Boolean | Whether the user supplied the session name |
| `summary_count` | Integer | Generated-summary count |
| `created_at`, `updated_at` | Timestamp strings | Metadata lifecycle |
| `client_name`, `last_client_name` | Strings | Creating and resuming clients |
| `name` | String | Session title; can contain prompt text |
| `git_root` | Path string | Repository root |
| `branch` | String | Branch metadata |
| `repository` | String | Remote repository identifier |
| `host_type` | String | Repository host type |
| `fork_count` | Integer | Fork metadata |
| `mc_session_id`, `mc_task_id`, `mc_last_event_id` | Identifier strings | Cloud synchronization links |
| `remote_steerable` | Boolean | Remote-steering state |
| `summary` | String | Generated session summary |

Titles, summaries, paths, branch names, repository identifiers, and synchronization
IDs can all identify private work. Removing transcript content alone does not
anonymize this file.

### 4.2 Editor metadata

`vscode.metadata.json` is a legacy JSON object with `origin`, `created`, and
`modified`. Optional fields include:

- `firstUserMessage`
- `workspaceFolder.{folderPath,timestamp}`
- `repositoryProperties.{repositoryPath,branchName,baseBranchName,upstreamBranchName,baseCommit,mergeBaseCommit,hasGitHubRemote,incomingChanges,outgoingChanges,uncommittedChanges}`

`vscode.requests.metadata.json` is an array of request records with
`vscodeRequestId`, `copilotRequestId`, `agentId`, `responseModelId`, and
`toolIdEditMap`. These correlate editor requests with tool edits.

### 4.3 Task and objective tracking

`task-analytics.json` contains `version` and an `openTask` object with:

```text
anchorEventId
lastTurnEventId
unresolvedBoundaries
beganEarlier
```

`autopilot-objective.json` contains `version`, `nextId`, and a `current` objective.
The objective can include:

```text
id
objective
status
autopilotOrigin
continuationCount
turnCount
tokenCount
creditCountNanoAiu
resumeCount
createdAt
updatedAt
completionSummary
pauseReason
```

`creditCountNanoAiu` was described as a string representation of an integer,
avoiding precision loss when large values pass through JSON number handling.
Objective text, summaries, timestamps, and accounting values are omitted here.

### 4.4 Compaction checkpoints

`checkpoints\index.md` lists checkpoint numbers, titles, and files. Numbered
Markdown checkpoint files can contain XML-like sections:

```text
<overview>
<history>
<work_done>
<technical_details>
<important_files>
<next_steps>
```

These are content-bearing handoff documents, not merely indexes. Their titles and
file-name slugs can also reveal task details.

### 4.5 Notes, archived windows, and recovery

Some layouts encode agent identifiers as `~` followed by lowercase hexadecimal
UTF-8 bytes. This is a reversible path encoding, not anonymization.

| Path relative to a session | Logical role and shape |
|---|---|
| `recovery\agents\~<encoded-id>\checkpoint.json` | Private checkpoint with `schema_version`, `memory_scope_id`, `agent_session_id`, `revision`, `writer_window`, `checkpoint`, and `binding` |
| `files\history\agents\~<encoded-id>\windows\<window-number>.json` | Archived context window with `id`, `agent_session_id`, `agent_id`, `memory_scope_id`, and `items` |
| `files\agents\~<encoded-id>\notes\<path>` | Namespaced agent notes |
| `files\shared_notes\<path>` | Shared notes |
| `files\transcript-images\<content-hash>.png` | Content-addressed transcript images |
| `files\checkpoint.md` | Legacy recovery document |
| `files\<artifact>` | Arbitrary session artifacts |

The nested `checkpoint` object can include `revision`, `source_window`,
`history_position`, and `body`. Archived `items` include `id`, `role`, and
`content`. Assistant content can retain text, reasoning fields, tool calls, server
tool records, phase information, and token fields.

Files under `files\` can be scripts, logs, source code, reports, images, or other
arbitrary data. Their contents and names require separate review.

### 4.6 Rewind stores

| Property | Legacy `rewind-snapshots\` | `rewind-file-snapshots\` |
|---|---|---|
| Manifest | `index.json` | `tracking.json` |
| Manifest fields | `version`, `snapshots` | `schema`, `tracking` |
| Snapshot fields | `snapshotId`, `eventId`, `userMessage`, `timestamp`, `fileCount`, `gitCommit`, `gitBranch`, `backupHashes` | File-level tracking rather than the older turn manifest |
| Backup naming | Timestamped backup identifiers | Content hashes |

Backups can contain complete pre-edit files. Hash-based naming does not remove
private or proprietary content.

### 4.7 Specialized directories and process markers

| Entry | Described format |
|---|---|
| `detached-shells\owner.heartbeat` | Timestamp and owner-process information |
| `detached-shells\<shell-id>.lease.json` | `version`, `sessionId`, `shellId`, `logPath`, `owner`, `supervisor`, `state`, `heartbeatUnixMs`, `graceMs`, `createdUnixMs` |
| Lease `owner` / `supervisor` | Process identity fields such as `pid`, `pgid`, `startTicks`, and `bootId`, as applicable |
| `<shell-id>.keep`, `<shell-id>.watchdog` | Supervision markers |
| `policies\<policy-hash>.json` | Policy version, network rules, filesystem grants, UI permissions, and container capabilities |
| `input-request-journal\<id>\<request-id>.json` | `sessionId`, `requestId`, `toolCallId`, `kind` |
| `extensions\<name>\extension.mjs` | Extension or workflow JavaScript |
| `extensions\<name>\.authored-workflow` | Authored-workflow marker |
| `.notebook-canvas\notebooks\<name>.ipynb` | Notebook content |
| Notebook checkpoint JSON | `checkpointId`, `createdAt`, `label`, `notebook` |
| `inuse.<pid>.lock` | Process ownership record containing a PID |
| `inuse.<pid>.hold` | Companion ownership marker |
| `.workspace-fork.lock` | Fork coordination marker |
| `.detached` | Detached-session marker |

Policy paths and network rules can reveal environment details. Extension code,
notebook content, and shell log paths can contain private material.

## 5. Per-session SQLite database

`session.db` has two roles in the source inventory: a structured runtime store and
a SQLite workspace exposed to agents through the `sql` tool. A reader must not
assume a fixed table set.

Older layouts included core task and messaging tables. Later layouts also
included workflow tables, compatibility mirrors, observability data, and credit
attribution. Some tables were created only when the corresponding feature was
used. SQLite PRAGMA settings and exact table counts are not treated here as a
format contract.

### 5.1 Core tables

| Table | Keys and constraints | Columns |
|---|---|---|
| `todos` | Primary key `id`; status constrained to `pending`, `in_progress`, `done`, or `blocked` | `id`, `title`, `description`, `status`, `created_at`, `updated_at` |
| `todo_deps` | Composite primary key `(todo_id, depends_on)`; both reference `todos.id` | `todo_id`, `depends_on` |
| `inbox_entries` | Primary key `id`; legacy messaging table | `id`, `recipient_session_id`, `sender_id`, `sender_name`, `sender_type`, `interaction_id`, `sequence`, `summary`, `content`, `unread`, `sent_at`, `read_at`, `notified_at` |

Task text and inbox content can reproduce private instructions or work details.

### 5.2 Workflow tables

Some layouts contain both `factory_*` and `workflow_*` tables, maintained as
compatibility mirrors by synchronization triggers. The inventory described
`factory_name` versus `workflow_name` as a naming difference in the run tables.
Readers should not sum mirrored rows as separate operations.

| Table | Key | Role and columns |
|---|---|---|
| `workflow_runs` / `factory_runs` | `run_id` | Run identity, hierarchy, declaration, arguments, state, limits, accounting, leases, and results |
| `workflow_phases` / `factory_phases` | `(run_id, phase_id)` | `ordinal`, `title`, `detail`, `last_entered_attempt`, `entry_count`, `started_at_ms`, `completed_at_ms`, `accumulated_active_ms`, `active_started_at_ms` |
| `workflow_agents` / `factory_agents` | `(run_id, agent_id)` | `tool_call_id`, `phase_id`, `label`, `agent_type`, `status`, `requested_model`, `resolved_model`, `started_at_ms`, `completed_at_ms`, `active_ms` |
| `workflow_progress` / `factory_progress` | `(run_id, seq)` | `attempt`, `source_seq`, `phase_id`, `kind`, `text`, `recorded_at` |
| `workflow_journal` / `factory_journal` | `(root_run_id, journal_key)` | Durable step result in `result_json` |
| `workflow_credit_charges` / `factory_credit_charges` | `(run_id, charge_id)` | Integer `nano_aiu` accounting |
| `workflow_store_schema` | `singleton` | Schema `version` |
| `workflow_agent_observability` | `(run_id, agent_id)` | Requested and resolved reasoning effort and context tier, `prompt_token_limit`, `context_window_tokens` |
| `workflow_credit_charge_attribution` | `(run_id, charge_id)` | Agent attribution through `agent_id` |

Run-table columns described by the inventory:

```text
run_id, parent_run_id, root_run_id, workflow_name / factory_name, description
declared_phases_json, declared_limits_json, args_json, status, created_seq
started_at, completed_at, created_at_ms, started_at_ms, updated_at_ms
completed_at_ms, result_json, error, failure_json, reason, snapshot_json
consumed_subagents, consumed_nano_aiu, elapsed_ms, active_segment_started_at_ms
lease_expires_at_ms, approved_limits_json, owner_extension_id
approved_by_permission, initiated_by_tool, progress_seq, attempt, revision
reserved_through, current_phase_id, undeclared_phase_seq, owner_epoch
interrupted, pause_json, notify_on_complete
```

The inventory also described run-ordering indexes, progress-source uniqueness,
unique phase titles within a run, and an agent-attribution index. Inspect the
actual database schema before relying on an index or constraint.

Agent-created tables have arbitrary names and schemas. Neither their names nor
their rows are reproduced here.

## 6. Event stream

### 6.1 Envelope

`events.jsonl` uses newline-delimited JSON: one event object per line. The source
inventory described this envelope:

| Key | Presence in the described format | Role |
|---|---|---|
| `type` | Required | Event discriminator |
| `data` | Required | Event-specific payload object |
| `id` | Required | Event identifier |
| `timestamp` | Required | Emission timestamp |
| `parentId` | Required, nullable | Causal-chain or fork-point reference |
| `agentId` | Optional | Subagent stream discriminator |
| `__copilotOriginatingMessageId` | Optional | Originating-message link |
| `__copilotNonObjectiveContinuationCount` | Optional | Continuation metadata |

Main-agent events can omit `agentId`. Subagent records can be multiplexed into
the same file. Identifier fields have different roles; an envelope `parentId`
must not be confused with a similarly named payload field.

### 6.2 Event catalog

The following tables retain event names and selected payload keys from the
inventory, without event frequencies, session references, release ranges, or
captured values. They are not exhaustive schemas. Build-specific internal
routing, experiment-assignment, and restricted diagnostic details are outside
this reference.

#### Session lifecycle and workspace

| Event | Selected payload keys |
|---|---|
| `session.start` | `sessionId`, `version`, `producer`, `copilotVersion`, `startTime`, `selectedModel`, `alreadyInUse`, `remoteSteerable`, `reasoningEffort`, `contextTier`, `context` |
| `session.resume` | `resumeTime`, `selectedModel`, `reasoningEffort`, `contextTier`, `providerId`, `eventCount`, `eventsFileSizeBytes`, `alreadyInUse`, `sessionWasActive`, `remoteSteerable`, `sessionLimits`, `context` |
| `session.shutdown` | `shutdownType`, `sessionStartTime`, `currentModel`, `totalPremiumRequests`, `totalApiDurationMs`, `totalNanoAiu`, token fields, `codeChanges`, model and agent metrics, accounting snapshots |
| `session.model_change` | `previousModel`, `newModel`, previous and current reasoning settings, `contextTier`, `providerId`, `source` |
| `session.context_changed` | `cwd`, `gitRoot`, `branch`, `headCommit`, `baseCommit`, `repository`, `hostType`, `repositoryHost` |
| `session.task_complete` | `success`, `summary` |
| `session.info` | `infoType`, `message`, `url`, `responsesReasoning` |
| `session.remote_steerable_changed` | `remoteSteerable` |
| `session.plan_changed` | `operation` |
| `session.workspace_file_changed` | `operation`, `path` |

`session.start.data.context` uses workspace fields similar to those listed for
`session.context_changed`. A model-change record can repeat the current model
rather than indicate a different one.

#### Messages, instructions, and modes

| Event | Selected payload keys |
|---|---|
| `system.message` | `role`, `content`, `interactionId`, `contentBlocks` |
| `user.message` | `content`, `transformedContent`, `attachments`, `interactionId`, `turnId`, `messageId`, `parentAgentTaskId`, `agentMode`, `source`, `delivery`, `hasSubmittedTask`, `isAutopilotContinuation`, `causalDependencies` |
| `instruction.update` | `name`, `content`, `authority`, `boundary`, `lifetime`, `fallback`, `postInitial` |
| `instruction.update_delivery` | `deliveryId`, `capability`, `outcome`, `reason`, `requestGeneration`, `updateCount`, `firstUpdateEventId`, `latestUpdateEventId` |
| `session.mode_changed` | `previousMode`, `newMode` |
| `session.mode_notice_delivered` | `mode`, `instructionUpdatePersisted` |
| `session.autopilot_objective_changed` | `id`, `operation`, `status` |
| `assistant.turn_start` | `turnId`, `interactionId`, `agentMode` |
| `assistant.message` | Message identity, model and provider, `phase`, `content`, `outputTokens`, `toolRequests`, reasoning fields, request identifiers |
| `assistant.turn_end` | `turnId` |

`contentBlocks` can distinguish static and dynamic instruction content.
`transformedContent` can include prompt wrappers and runtime notices beyond the
original user text. Attachments can carry `type`, `path`, and `displayName`.

Assistant tool requests can contain `toolCallId`, `name`, `type`, `arguments`,
`toolTitle`, `intentionSummary`, and `mcpServerName`.

#### Tools

| Event | Selected payload keys |
|---|---|
| `tool.execution_start` | `toolCallId`, `toolName`, `toolTitle`, `arguments`, `model`, `turnId`, MCP metadata, `shellToolInfo` |
| `tool.execution_complete` | `toolCallId`, `interactionId`, `turnId`, `model`, `success`, `sandboxed`, `result`, `error`, `shellExecution`, `toolTelemetry` |
| `tool.user_requested` | `toolCallId`, `toolName`, `arguments` |
| `session.tool_baseline` | `model`, `surface`, `tools` |
| `session.tool_outcomes_recorded` | `toolCalls` |
| `external_tool.requested` | `requestId`, `toolCallId`, `toolName`, `arguments`, `sessionId`, `ownerNativeSessionId`, `providerId`, `workingDirectory` |
| `external_tool.completed` | `requestId` |
| `tool_search.activated` | `strategy`, `toolNames` |

Tool results can contain `content`, `detailedContent`, and `structuredContent`.
Errors can contain `code`, `message`, and `remediation`. Shell execution records
can include an exit code. MCP metadata can include server and tool names,
configuration source, and transport.

Arguments and results can reproduce complete file contents, commands,
credentials, or service responses. They are not safe to publish merely because
the surrounding event keys are generic.

#### Permissions and user input

| Event | Selected payload keys |
|---|---|
| `permission.requested` | `requestId`, `ownerSessionId`, `agentMode`, `permissionMode`, `permissionRequest`, `promptRequest`, `assistedApprovalAssessment` |
| `permission.completed` | `requestId`, `toolCallId`, `decisionSource`, `result` |
| `session.permissions_changed` | Current and previous permission modes and allow-all settings |
| `session.permission_grants_recorded` | `urlsRevoked` |
| `session.permission_recovery` | `episodeId`, `status`, `reason`, `onBlocked`, `maxAttempts`, `attempts` |
| `human_response.recorded` | `actor`, `requestId`, `toolCallId`, `response` |

Permission requests can embed paths, diffs, full new-file contents, commands,
URLs, and filesystem grants. User responses can include questions, choices,
freeform answers, and response metadata.

#### Agents, skills, and hooks

| Event | Selected payload keys |
|---|---|
| `subagent.selected` | `agentName`, `agentDisplayName`, `tools` |
| `subagent.started` | `toolCallId`, `parentId`, `interactionId`, agent names and type, `executionMode`, `resumable`, `model`, model-selection metadata |
| `subagent.configured` | `model`, `reasoningEffort`, `contextTier`, `multiTurn` |
| `subagent.completed` | `toolCallId`, `interactionId`, agent and model metadata, `durationMs`, `totalTokens`, `totalToolCalls`, `cancelled` |
| `subagent.failed` | Completion metadata plus `error` |
| `subagent.deselected` | Payload can be empty |
| `skill.invoked` | `name`, `description`, `path`, `source`, `trigger`, `content`, `allowedTools`, `invokedAtTurn`, `model`, plugin metadata |
| `skill.invoked_ref` | Skill metadata with `contentId` and `contentLength` instead of inline content |
| `skill.context_delivered_ref` | `interactionId`, `source`, `contentId`, `prefix`, `suffix` |
| `hook.start` | `hookInvocationId`, `hookType`, `input` |
| `hook.end` | `hookInvocationId`, `hookType`, `success`, `output`, `error` |

Hook inputs can include workspace paths, prompts, tool arguments, session IDs,
timestamps, and stop reasons. Referenced skill content is not necessarily inline
in the same event. Skill and agent names can identify private capabilities.

Hook type strings described by the inventory:

```text
sessionStart, sessionEnd, userPromptSubmitted, userPromptTransformed
preToolUse, postToolUse, postToolUseFailure, agentStop
subagentStart, subagentStop, errorOccurred
```

#### Usage and context management

| Event | Selected payload keys |
|---|---|
| `session.usage_record` | `apiCallIdFromUsageId`, `usage` |
| `session.usage_checkpoint` | `totalNanoAiu`, `totalPremiumRequests`, `providerModelMetrics`, `modelCacheState`, `promptCacheBreakState`, `accountingSnapshot`, `usageAccountingWatermarks` |
| `session.compaction_start` | `compactionAttemptId`, `trigger`, `execution`, `model`, `switchTargetModel`, token estimates and limit |
| `session.compaction_complete` | Compaction identity and outcome, `checkpointNumber`, `checkpointPath`, `summaryContent`, message and token counts, errors, request IDs, usage and attempt metrics |
| `session.truncation` | `performedBy`, token limits, before-and-after message and token counts |
| `session.context_cleared` | `messagesCleared`, `initialMessage` |
| `session.binary_asset` | `assetId`, `type`, `mimeType`, `byteLength`, `data`, `description` |
| `session.canvas.recorded` | `canvasId`, `extensionId`, `instanceId`, `title`, `input` |
| `session.canvas.removed` | `canvasId`, `extensionId`, `instanceId` |
| `session.schedule_created` | `id`, `intervalMs`, `origin`, `prompt`, `recurring` |
| `session.schedule_cancelled` | `id` |

Binary-asset `data` can contain an inline base64 image. Compaction summaries,
recovery messages, canvas inputs, and scheduled prompts can retain private
content even when ordinary messages have been removed.

#### Model diagnostics

Some layouts contain a lower-level `model.*` stream in addition to the transcript.
Its `kind` field identifies the diagnostic subtype.

| Event | Selected payload keys |
|---|---|
| `model.turn_started`, `model.model_call_started` | `kind`, `turn`, `model`, `timestampMs`, model metadata |
| `model.model_call_success` | Call and request IDs, model and provider, latency, output limits, reasoning settings, usage, request messages and settings |
| `model.model_call_failure` | Call identity, duration, error metadata, request messages and settings |
| `model.message`, `model.response` | Call identity, message or response content, reasoning and tool fields |
| `model.messages_snapshot` | `messages` |
| `model.turn_retry` | `turn`, `model`, `reason`, `timestampMs` |
| `model.turn_failed` | `turn`, `model`, `error`, `timestampMs` |
| `model.turn_ended` | `turn`, `model`, `timestampMs` |
| `model.embedding_retrieval_injection` | `turn`, `total`, `counts`, `names`, `content` |
| `model.log` | `level`, `message` |

Diagnostic records can duplicate prompts, replies, retrieved content, and provider
responses. Internal endpoint values, experiment assignments, restricted
properties, and routing implementation details are not reproduced here.

#### Notifications and errors

| Event | Selected payload keys |
|---|---|
| `system.notification` | `content`, `causalDependencies`, `kind`, reasoning metadata |
| `session.warning` | `warningType`, `message` |
| `session.error` | Error type and code, `message`, `stack`, `statusCode`, turn and request identifiers |
| `abort` | `reason` |
| `mcp.oauth_recovery_completed` | `requestId`, `serverName`, `outcome` |

Error strings, stack traces, and server names can expose private paths, services,
or configuration.

## 7. Reasoning representation

The source inventory described reasoning fields inside messages rather than a
separate `assistant.reasoning` event. Related representations can occur in:

1. `assistant.message.data`
2. `model.message.data.message` and `model.response.data.response`
3. Archived context-window `items[].content`

Token accounting is separate from stored reasoning text. A nonzero
`reasoningTokens` count does not establish that readable reasoning is present.

| Representation | Readable fields | Opaque or replay fields |
|---|---|---|
| No recorded reasoning | Fields absent | Fields absent |
| Legacy flat fields | `reasoningText` | `reasoningOpaque` |
| `reasoningBlocks.provider = "anthropic-messages"` | `reasoningText`, block `thinking` | `reasoningOpaque`, block `signature` |
| `reasoningBlocks.provider = "openai-responses"` with a summary | `reasoningText`, block `summary[].text` | `reasoningOpaque`, block `id`, block `encrypted_content`; some layouts also have `encryptedContent` |
| `openai-responses` without a summary | Text can be absent or empty | Opaque identifiers and encrypted content |

Schematic block shapes, with all captured text and opaque values removed:

```json
{
  "reasoningText": "<redacted-text>",
  "reasoningOpaque": "<redacted-opaque-value>",
  "reasoningBlocks": {
    "provider": "anthropic-messages",
    "blocks": [
      {
        "type": "thinking",
        "thinking": "<redacted-text>",
        "signature": "<redacted-signature>"
      }
    ]
  }
}
```

```json
{
  "reasoningText": "<redacted-summary>",
  "reasoningOpaque": "<redacted-block-id>",
  "reasoningBlocks": {
    "provider": "openai-responses",
    "blocks": [
      {
        "type": "reasoning",
        "id": "<redacted-block-id>",
        "encrypted_content": "<redacted-encrypted-content>",
        "content": [],
        "summary": [
          {
            "type": "summary_text",
            "text": "<redacted-summary>"
          }
        ]
      }
    ]
  }
}
```

Lower-level message mirrors can use snake_case names such as `reasoning_text`,
`reasoning_opaque`, and `encrypted_content`. Encrypted replay fields are not
readable reasoning; a returned summary is not the model's full internal chain of
thought. Opaque values are omitted rather than treated as safe publication data.

## 8. Usage, cost, cache, and latency fields

### 8.1 Storage layers

| Location | Granularity | Typical fields |
|---|---|---|
| `assistant.message.data` | Message | `outputTokens`, model/provider and request identifiers |
| `session.usage_record.data.usage` | API call, when emitted | Token, cache, latency, and billing data |
| `session.usage_checkpoint.data` | Periodic cumulative snapshot | Totals, model metrics, cache state, accounting watermarks |
| `session.shutdown.data` | Shutdown rollup | Totals, context estimates, model and agent metrics, code-change summaries |

A resumed session can have more than one shutdown record. Per-call records,
cumulative checkpoints, and shutdown totals describe overlapping work; they must
not be added together as independent usage.

### 8.2 Usage field inventory

The source inventory described the following fields; presence varies by build
and provider.

| Group | Fields |
|---|---|
| Accounting identity | `accounting.{sourceSessionId,sequence,usageId}`, `apiCallId`, `providerCallId`, `logicalRequestId`, `serviceRequestId`, `initiator`, `interactionType`, `attemptIndex`, `retryIndex` |
| Model and transport | `model`, `modelDisplayName`, `responseModel`, `provider.{id,kind,label}`, `apiEndpoint`, `transport`, `inferenceGateway`, `frontierSource`, `isAuto`, `isByok`, `afterResume`, `rte` |
| Tokens | `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `reasoningTokens`, `maxPromptTokens`, `toolTokenCount`, `thinkingDroppedBlocks` |
| Prompt caching | `cacheDetailsReported`, `cacheExpiresAt`, `cacheTtlSeconds`, `cachePolicyTtlSeconds` |
| Billing | `cost`, `aiCreditsStatus`, `copilotUsage.{totalNanoAiu,tokenDetails}` |
| Billing detail entries | `model`, `tokenType`, `tokenCount`, `batchSize`, `costPerBatch` |
| Latency and size | `duration`, `timeToFirstTokenMs`, `outputTtftMs`, `interTokenLatencyMs`, `requestBodyBytes`, `requestBodyWireBytes`, `requestBodyEncoding` |
| Reasoning and tool health | `reasoningEffort`, `reasoningSummary`, `finishReason`, `contentFilterTriggered`, `availableToolCount`, `numToolCalls`, `customToolCallCount`, `orphanToolCallCount`, `unmatchedToolResultCount`, `toolCounts` |

Latency fields described here use milliseconds; cache TTL fields use seconds;
request-size fields use bytes. `cost` was described as a premium-request
multiplier, not a currency amount. Nano-AIU counters are accounting units, not
currency values by themselves.

Do not equate local context estimates (`currentTokens`, `systemTokens`,
`conversationTokens`, `toolDefinitionsTokens`) with provider-billed input tokens.
Cache-read, cache-write, and uncached-input relationships must be interpreted
using the provider's accounting semantics. No original token totals, prices,
latency measurements, or accounting examples are retained.

## 9. Cross-file correlation

| Relationship | Fields or paths |
|---|---|
| Workspace to session events | `workspace.yaml.id` and session identifiers in events |
| Event causality | Envelope `id` and `parentId` |
| Agent stream | Envelope `agentId` |
| User interaction to assistant turn | `interactionId` and `turnId` |
| Assistant tool request to execution | `toolRequests[].toolCallId` and execution `toolCallId` |
| Permission request to decision | `requestId`, with `toolCallId` where present |
| External tool dispatch to completion | `requestId` |
| Subagent lifecycle to invocation | `toolCallId` and envelope `agentId` |
| API-call usage to message diagnostics | API-call or service-request identifiers where present |
| Usage deduplication | `accounting.sourceSessionId`, `sequence`, `usageId`, and accounting watermarks |
| Compaction to handoff document | `checkpointPath` and `checkpoints\<number>-<slug>.md` |
| Binary asset to image artifact | `assetId` and content-hash-based image names |
| Objective events to objective state | Objective `id` |
| Recovery to archived context | `source_window`, `history_position`, and archived window metadata |
| Workflow agent to tool invocation | `workflow_agents.tool_call_id` |
| Workflow agent to event stream | `workflow_agents.agent_id` and event agent identifiers |
| Workflow credit attribution | `charge_id`, `usageId`, and attribution-table `agent_id` |
| Legacy inbox to interaction | `inbox_entries.interaction_id` |

Not every record contains every correlation field. Parent task identifiers do not
by themselves provide a parent session's filesystem path.

## 10. Boundary with sibling stores

These entries live under `<copilot-home>`, outside an individual session
directory:

| Store | Relationship to session state |
|---|---|
| `session-store.db`, with possible `-wal` and `-shm` sidecars | Cross-session metadata, turns, checkpoints, file and reference indexes, usage, and search projections |
| `data.db`, with possible `-wal` and `-shm` sidecars | Application relational state, separate from a per-session `session.db` |
| `open-sessions-state.json` | Open-session UI state |
| `vscode.session.metadata.cache.json` | Editor metadata cache |
| `session-management\` | Opted-in peer-session registry |
| `sidebar-sessions-state\` | Workspace-specific sidebar state |
| `chats\<date>\` | Separate dated chat storage |

The inventory did not report full tool parameter schemas, raw HTTP headers, or
streaming token deltas in per-session storage. A tool baseline containing names
and deferred flags is not a full tool-schema record. A byte count is not a
captured request body.

Absence from the described files is not a guarantee of absence from other
stores, diagnostic configurations, or future releases.

## 11. Publication boundary

This reference retains structural names, not the underlying session corpus.
Concrete session examples and local corpus statistics have been removed rather
than replaced with invented data.

When adapting similar material for publication, review more than visible prose:

- Remove personal and organization-specific paths, usernames, repository names,
  branches, commit IDs, service names, URLs, and task references.
- Remove session, event, agent, request, interaction, and cloud identifiers,
  including reversible encodings and identifying file names.
- Remove actual prompts, instructions, replies, reasoning text, skill content,
  tool arguments and results, code, diffs, logs, errors, and summaries.
- Exclude embedded images, base64 payloads, opaque replay values, file backups,
  notebook content, and arbitrary artifacts unless independently cleared.
- Omit private usage totals, timestamps, billing data, build fingerprints,
  internal routing details, and experiment assignments.

Renaming a user directory or replacing UUIDs alone does not anonymize the
content-bearing files and databases described above.
