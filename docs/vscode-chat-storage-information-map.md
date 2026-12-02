# VS Code Copilot Chat and Agent Host storage information map

An anonymized structural reference describing local AI chat, editing, transcript,
memory, and Agent Host storage created by Visual Studio Code and the GitHub
Copilot Chat extension. It documents observed directory layouts, file formats,
SQLite schemas, JSON keys, and cross-store relationships, not a supported VS Code
storage API or a guarantee across all releases.

Personal paths, usernames, workspace hashes, session and request identifiers,
repository and file names, captured content, timestamps, counts, sizes, and
non-public model identifiers are omitted. Examples below are schematic;
angle-bracketed values are placeholders.

Throughout this document, `<vscode-user-dir>` means the VS Code user data
directory (for example `%APPDATA%\Code\User` on Windows,
`~/Library/Application Support/Code/User` on macOS, or `~/.config/Code/User` on
Linux), `<workspace-hash>` means a per-workspace directory identifier under
`workspaceStorage`, and `<session-id>` means a session identifier.

---

## 1. Scope and interpretation

VS Code persists AI session activity across multiple coexisting stores whose
presence depends on the VS Code build, extension version, active profile, user
logging settings, and whether a session ran through built-in Copilot Chat or the
local Agent Host:

- `workspaceStorage/<workspace-hash>/chatSessions/<session-id>.jsonl` holds the
  primary VS Code chat state as an initial snapshot plus incremental JSON patches.
- `workspaceStorage/<workspace-hash>/chatEditingSessions/<session-id>/` holds
  multi-file edit timelines and pre-edit content snapshots.
- `workspaceStorage/<workspace-hash>/GitHub.copilot-chat/transcripts/<session-id>.jsonl`
  holds Copilot-CLI-envelope event transcripts emitted by the extension.
- `workspaceStorage/<workspace-hash>/GitHub.copilot-chat/debug-logs/` holds
  optional span-level debug logs and `models.json` capability snapshots.
- `globalStorage/github.copilot-chat/session-store.db` holds a VS Code copy of
  the Copilot session-store SQLite index.
- `globalStorage/agent-host.db` holds the local Agent Host relational catalog
  linking VS Code chats (`ahp-chat://...`) to external provider sessions such as
  `copilotcli:/<session-id>`.
- `globalStorage/state.vscdb`, `User/settings.json`, `User/mcp.json`,
  `User/chatLanguageModels.json`, `agent-host-config.json`, and `User/profiles/`
  hold configuration, model caches, MCP caches, and profile-scoped state.

A single logical session can appear in more than one of these stores at the same
time. Readers must correlate rather than sum overlapping records across stores.

---

## 2. Top-level VS Code directory layout

```text
<vscode-app-data>\
├── logs\<run-timestamp>\
│   ├── agenthost.log
│   ├── agentHostTelemetry.log
│   ├── mcpGateway.log
│   └── window<n>\agentHostMcpServer.<hash>.log
└── User\
    ├── settings.json
    ├── mcp.json
    ├── chatLanguageModels.json
    ├── agent-sessions.code-workspace
    ├── prompts\
    ├── profiles\
    │   ├── builtin\agents\
    │   └── <profile-id>\
    │       ├── settings.json
    │       ├── chatLanguageModels.json
    │       ├── extensions.json
    │       ├── globalStorage\
    │       └── snippets\
    ├── globalStorage\
    │   ├── state.vscdb
    │   ├── agent-host.db (+ -wal, -shm)
    │   ├── agent-host-config.json
    │   ├── agent-host-storage.json
    │   ├── emptyWindowChatSessions\<session-id>.jsonl
    │   └── github.copilot-chat\
    │       ├── session-store.db (+ -wal, -shm)
    │       ├── memory-tool\<topic>.md
    │       ├── ask-agent\Ask.agent.md
    │       ├── explore-agent\Explore.agent.md
    │       ├── plan-agent\Plan.agent.md
    │       ├── debug-logs\<log>.jsonl, models.json
    │       ├── vscode-sessions-<id>\diff.index, pathspec.txt
    │       ├── cloudSessions.json
    │       ├── debugCommand\
    │       ├── copilot-cli-images\
    │       └── *Embeddings*.json / toolEmbeddingsCache.bin
    └── workspaceStorage\<workspace-hash>\
        ├── workspace.json
        ├── state.vscdb
        ├── chatSessions\<session-id>.jsonl
        ├── chatEditingSessions\<session-id>\
        │   ├── state.json
        │   └── contents\<snapshot-file>
        ├── .copilot-memory\ | memories\
        └── GitHub.copilot-chat\
            ├── transcripts\<session-id>.jsonl
            ├── debug-logs\<subpath>\*.jsonl, models.json
            ├── memory-tool\<topic>.md
            ├── chat-session-resources\<resource-id>\content.txt
            ├── codebase-external.sqlite
            └── workspace-chunks.db
```

`workspaceStorage/<workspace-hash>/workspace.json` maps `<workspace-hash>` to a
workspace URI through either `{"folder": "file:///..."}` or
`{"workspace": "file:///...code-workspace"}`.

---

## 3. `chatSessions/<session-id>.jsonl` (Snapshot + JSON-Patch Log)

Each line is a JSON object with a numeric `kind` discriminator:

- `kind: 0` — Initial session state snapshot in `v`.
- `kind: 1` — Replace the value at JSON path array `k` with `v`.
- `kind: 2` — Append list `v` to the list at path `k` (when integer `i` is
  present, truncate the list to length `i` before appending).

### 3.1 Top-level snapshot keys (`kind: 0`, `v`)

| Key | Role |
|---|---|
| `version` | Schema version integer |
| `sessionId` | VS Code chat session identifier |
| `creationDate` | Creation timestamp (epoch ms) |
| `initialLocation` | Surface/location identifier (panel, editor, terminal, etc.) |
| `responderUsername` | Display name of responding assistant |
| `customTitle` | User- or tool-assigned session title |
| `hasPendingEdits` | Boolean pending-edit indicator |
| `repoData` | Repository context metadata when present |
| `inputState` | Selected model, permission level, input text, and editor selections |
| `requests`, `pendingRequests` | Ordered arrays of turn/request objects |

### 3.2 Per-request fields and patch paths (`["requests", <index>, <field>]`)

Newer builds stream usage, credits, context breakdown, timings, and state
transitions as individual patches on each request:

| Field / Patch Path | Shape / Role |
|---|---|
| `requestId`, `responseId`, `timestamp`, `responseTimestamp` | Request identity and timestamps (epoch ms) |
| `agent`, `modelId`, `modeInfo`, `modelConfiguration` | Agent participant, selected model, mode, and configuration |
| `message`, `variableData`, `contentReferences`, `codeCitations` | User prompt text, attached files/variables, references, and citations |
| `promptTokens`, `completionTokens` | Numeric prompt and completion token counts |
| `promptTokenDetails` | Array of `{ category, label, percentageOfPrompt }` breaking prompt size into categories (such as System Instructions, Tool Definitions, and Messages) |
| `copilotCredits` | Numeric AI-credit cost reported for the request |
| `elapsedMs`, `timeSpentWaiting` | Total elapsed and user/approval wait durations (ms) |
| `modelState` | `{ value, completedAt }` completion state and epoch-ms timestamp |
| `result` | `{ timings: { firstProgress, totalElapsed }, details, errorDetails, metadata }` |
| `result.metadata` | `{ toolCallRounds[], toolCallResults, resolvedModel, modelMessageId, responseId, sessionId, agentId, promptTokens, outputTokens, renderedUserMessage, renderedGlobalContext, cacheKey, codeBlocks }` |
| `editedFileEvents` | File-edit event list for the request |
| `confirmation`, `followups`, `outputBuffer`, `isSystemInitiated`, `systemInitiatedLabel`, `terminalExecutionId`, `hiddenFromTranscript` | Confirmation state, follow-ups, system-origin flags, and terminal correlation |

### 3.3 Structured `response[]` part kinds

Each element of `["requests", <index>, "response"]` is an object whose `kind`
field (or omission for plain Markdown) determines its structure:

| `kind` | Observed Keys | Role |
|---|---|---|
| *(omitted — Markdown)* | `value`, `baseUri`, `uris`, `supportHtml`, `supportAlertSyntax`, `supportThemeIcons` | Visible assistant Markdown reply chunk |
| `thinking` | `id`, `value`, `reasoningDurationMs`, `generatedTitle`, `metadata` | Visible reasoning block with elapsed reasoning duration (ms) and optional title |
| `toolInvocationSerialized` | `toolCallId`, `toolId`, `invocationMessage`, `pastTenseMessage`, `generatedTitle`, `icon`, `presentation`, `isComplete`, `isConfirmed` (`{ type, reason }`), `source` (`{ type, label }`), `subAgentInvocationId`, `isAttachedToThinking`, `resultDetails`, `toolSpecificData` | Tool execution record including approval metadata, Built-In vs. MCP source, subagent linkage, and tool-specific payloads (for example terminal `commandLine.original`, `terminalCommandId`, `terminalToolSessionId`) |
| `hook` | `hookType`, `systemMessage` | Hook execution notice emitted inside the turn |
| `textEditGroup` | `uri`, `edits`, `done`, `state` | Inline workspace text edits |
| `codeblockUri` | `uri`, `isEdit` | File URI attached to a code block |
| `inlineReference` | `inlineReference`, `name`, `resolveId` | Inline file or symbol reference |
| `undoStop` | `id` | Edit undo boundary marker |
| `progressTaskSerialized` | `content`, `progress` | Streaming progress step |
| `mcpServersStarting` | `didStartServerIds` | MCP servers started during the turn |
| `info` | `content` | Informational runtime notice |

---

## 4. `GitHub.copilot-chat/transcripts/` and `debug-logs/`

### 4.1 Extension transcripts (`transcripts/<session-id>.jsonl`)

Uses the same newline-delimited JSON envelope as Copilot CLI `events.jsonl`
(`type`, `data`, `id`, `parentId`, `timestamp`; see
[`docs/copilot-session-state-information-map.md`](copilot-session-state-information-map.md)):

| Event `type` | Observed `data` Keys |
|---|---|
| `session.start` | `sessionId`, `version`, `producer`, `copilotVersion`, `vscodeVersion`, `startTime` |
| `user.message` | `content`, `attachments` |
| `assistant.turn_start` / `assistant.turn_end` | `turnId` |
| `assistant.message` | `messageId`, `content`, `reasoningText`, `toolRequests` |
| `tool.execution_start` | `toolCallId`, `toolName`, `arguments` |
| `tool.execution_complete` | `toolCallId`, `success` |

These transcript files are written even when detailed debug logging is disabled.

### 4.2 Debug logs (`debug-logs/`) and `models.json`

- Span JSONL files carry `{ v, sid, spanId, type, name, status, ts, dur, attrs }`.
  When detailed debug logging is disabled, files can contain only a
  `session_start` entry (`attrs.{copilotVersion, vscodeVersion}`); when enabled,
  they also carry `llm_request`, `tool_call`, `user_message`, `child_session_ref`,
  and `subagent` spans.
- Companion `models.json` files store an array of model descriptors with
  `id`, `name`, `vendor`, `version`, `object`, `preview`, `capabilities`,
  `billing`, `policy`, `supported_endpoints`, `is_chat_default`,
  `is_chat_fallback`, `model_picker_enabled`, `model_picker_category`, and
  `model_picker_price_category`.

---

## 5. `globalStorage/agent-host.db` and Agent Host Config

VS Code's local Agent Host maintains a SQLite database (`agent-host.db`, WAL
mode) with 14 tables plus two companion JSON files:

### 5.1 `agent-host.db` tables

| Table | Primary Key | Role and Key Columns |
|---|---|---|
| `sessions` / `sessions_v2` | `session_uri` | Registered provider sessions (`provider` such as `copilotcli`, `registration_source` ∈ `discovery`/`explicit`/`restore`, `start_time`, `modified_time`, `external`, `session_generation`, `payload`, `is_chat_backing`) |
| `chats_v2` | `chat_uri` | Chat-to-session binding and lineage: `owner_session_uri` (e.g., `copilotcli:/<session-id>`), `storage_resource`, `parent_chat`, `origin` (JSON linking tool-spawned child chats via `{ kind: "tool", chat, toolCallId }`), `origin_session_uri`, `working_directories`, `metadata` (JSON with `summary`, `titleSource`, `interactivity`), `archived`, `is_read`, `tombstoned` |
| `session_chat_catalogs` | `session_uri` | Per-session catalog revisions and `default_chat_uri` |
| `session_chat_state` | `(session_uri, chat_uri)` | `is_default`, `storage_resource`, `title`, `title_source` (`user`/`agent`/`auto`), `is_read`, `working_directories`, `launch_working_directories`, `changes_summary`, `revision` |
| `session_chats` | `(session_uri, chat_uri)` | Legacy/ordered chat mapping (`chat_order`, `provider_data`, `origin`, `inherited_turn_id`, `archived`, `is_read`) |
| `session_folder_state` | `(session_uri, folder_key, kind)` | Per-folder `git`, `github`, and `baseBranch` metadata |
| `session_state` / `session_state_values` | `session_uri` / `(session_uri, key)` | Versioned key-value state for sessions |
| `chat_row_mirror` | `(session_uri, chat_uri, kind)` | Mirrored `draft` and `localTurns` state |
| `worktree_co_owners` / `pending_worktree_removals` | `(worktree_path, session_uri)` / `(kind, owner)` | Worktree ownership and cleanup tracking (`repository_root`, `branch`, `mode`) |
| `scratch_folders` | `folder` | Temporary workspace allocations per `chat_uri` and `provider` |
| `metadata` | `key` | Global Agent Host metadata store |

### 5.2 Companion Agent Host files

- `agent-host-config.json`: Feature flags and policy controls (`permissions`,
  `telemetryLevel`, `ahpJsonlLoggingEnabled`, `editTelemetryEnabled`,
  `byokModelsEnabled`, `githubMcpServerEnabled`, `computerUseEnabled`,
  `browserUseEnabled`, `mcpToolRoutingEnabled`, `mcpConnectorsEnabled`,
  `mcpSkillsEnabled`, `workspaceSnapshotEnabled`, `agentOrchestrationLimits`,
  `artifactTools`, `chatResources`, etc.).
- `agent-host-storage.json`: Persistent Agent Host UI and routing caches
  (`automations`, `customizationEnablement`, `copilotMcpToolRoutingCache`,
  `recentLocalSessionUpdates`, reconciliation cursors).

---

## 6. Editing Snapshots, Memory, Extension `session-store.db`, and State

| Store | Location | Structure and Role |
|---|---|---|
| **Editing sessions** | `workspaceStorage/<workspace-hash>/chatEditingSessions/<session-id>/` | `state.json` (`version`, `initialFileContents`, `timeline`, `recentSnapshot`) plus `contents/` pre-edit file snapshots (analogous to Copilot CLI `rewind-file-snapshots/`) |
| **Extension `session-store.db`** | `globalStorage/github.copilot-chat/session-store.db` | Same SQLite schema as `<copilot-home>/session-store.db` (`sessions`, `turns`, `checkpoints`, `session_files`, `session_refs`, FTS5 `search_index`, `schema_version`) |
| **Memory files** | `globalStorage/github.copilot-chat/memory-tool/`, `workspaceStorage/<hash>/GitHub.copilot-chat/memory-tool/`, `.copilot-memory/`, `memories/` | Markdown memory documents scoped globally or per workspace |
| **Built-in agents & resources** | `globalStorage/github.copilot-chat/{ask-agent,explore-agent,plan-agent}/`, `workspaceStorage/<hash>/GitHub.copilot-chat/chat-session-resources/`, `User/profiles/builtin/agents/` | Built-in `*.agent.md` definitions and saved text resources (`content.txt`) |
| **Global VS Code state** | `globalStorage/state.vscdb` (`ItemTable`) | Cached catalogs and indexes including `chat.cachedLanguageModels.v2`, `mcpToolCache`, `localAgentHost.cachedSessions.v5`, `agentSessions.telemetry.summary.sessions`, `chat.ChatSessionStore.index`, `chat.thinkingTitleCache`, `chat.modelsControl`, `chat/selectedTools`, `agentPlugins.enablement`, `mcp.enablement` |
| **User & profile configs** | `User/{settings.json, mcp.json, chatLanguageModels.json}` and `User/profiles/<profile-id>/*` | Global and per-profile settings, MCP server configs, custom language-model providers, and enabled extensions |
| **Runtime logs** | `<vscode-app-data>/logs/<timestamp>/` | `agenthost.log`, `agentHostTelemetry.log`, `mcpGateway.log`, and per-server `agentHostMcpServer.<hash>.log` |

---

## 7. Cross-Store Correlation and Deduplication

| Relationship | Linkage |
|---|---|
| Workspace hash to repository path | `workspaceStorage/<workspace-hash>/workspace.json` (`folder` or `workspace` URI) |
| Chat session to editing snapshots | Same `<session-id>` under `chatSessions/<session-id>.jsonl` and `chatEditingSessions/<session-id>/` |
| Chat session to extension transcript / debug log | Matching `<session-id>` in `result.metadata.sessionId`, `transcripts/<session-id>.jsonl`, and `debug-logs/` |
| VS Code Agent Host chat to Copilot CLI session | `agent-host.db.chats_v2.owner_session_uri` (`copilotcli:/<session-id>`) maps `ahp-chat://...` to `<copilot-home>/session-state/<session-id>/` |
| Parent-to-child tool-spawned chat lineage | `agent-host.db.chats_v2.origin` (`{ kind: "tool", chat, toolCallId }`) and `parent_chat` |
| Subagent tool calls inside chat | `response[].subAgentInvocationId` on `toolInvocationSerialized` parts and `child_session_ref` in debug logs |
| Tool call to terminal execution | `toolSpecificData.terminal.{terminalToolSessionId, terminalCommandId}` and request `terminalExecutionId` |

Because `agent-host.db` references Copilot CLI sessions stored in
`<copilot-home>/session-state/`, an ingester must record the `ahp-chat://` ↔
`copilotcli:/<session-id>` equivalence as an alias rather than ingesting the
underlying CLI session twice.

---

## 8. Mapping onto `aictl_v2` (Layout 15)

Every VS Code store maps cleanly onto the [`aictl_v2` schema plan](kusto-v2-schema-plan.md)
and [`docs/storage-schema-v2.md`](storage-schema-v2.md) without VS Code–specific
tables:

| VS Code Source | Target `aictl_v2` Table(s) | Notes |
|---|---|---|
| `chatSessions/*.jsonl` (`kind: 0` + `customTitle`, `repoData`, `inputState`) + `workspace.json` | `sessions` (`tool = "copilot-vscode"`, `surface = "vscode"`), `session_config_events` | Resolves `project_path` from `workspace.json`; records model/permission changes and `capabilities`. |
| `chatSessions/*.jsonl` (`requests[]`, `copilotCredits`, `promptTokens`, `completionTokens`, `result.timings`, `result.metadata.toolCallRounds`, `modelState`, `timeSpentWaiting`) | `session_turns`, `requests`, `session_messages`, `session_timeline` | Converts `copilotCredits` to `nano_aiu = round(credits * 1e9)` (or preserves raw float in `ext`); maps `firstProgress` → `ttft_ms` and `totalElapsed` → `duration_ms`; keeps `cache_details_reported = false` and `estimated_list_usd = null` when cache splits are absent. |
| `chatSessions/*.jsonl` `promptTokenDetails[]` | `session_context_items` | Records System Instructions / Tool Definitions / Messages percentages and token shares per turn. |
| `chatSessions/*.jsonl` `response[]` (`thinking`, `toolInvocationSerialized`, `hook`, `textEditGroup`) | `session_thinking` (`reasoningDurationMs` → `thinking_ms` / `ext`), `tool_invocations`, `tool_io_text`, `permission_events` (`isConfirmed.{type, reason}`), `hook_executions`, `file_events` | Links `subAgentInvocationId` to `agents` and captures terminal `commandLine.original` and MCP `source`. |
| `GitHub.copilot-chat/transcripts/*.jsonl` | Shared Copilot `events.jsonl` reader → `sessions`, `session_turns`, `session_messages`, `session_thinking`, `tool_invocations`, `session_timeline` | Reuses the exact `events.jsonl` parser, tagged with `surface = "vscode"` and `vscodeVersion`. |
| `GitHub.copilot-chat/debug-logs/` (`*.jsonl` + `models.json`) | `requests`, `tool_invocations`, `agents` (when spans exist); `session_config_events` (`kind = "model_capabilities"`) | Supplements `chatSessions` when debug logging is enabled; never required for baseline telemetry. |
| `chatEditingSessions/<sid>/` | `file_events` (`action = "rewind_preimage"`), `content_blobs` | Captures pre-edit snapshots for tracked memory/instruction files and edit timeline counts. |
| `globalStorage/github.copilot-chat/session-store.db` | Shared `session-store.db` fallback reader → `sessions`, `session_messages`, `file_events` | Fallback for sessions whose `chatSessions` or `transcripts` files are no longer present. |
| `globalStorage/agent-host.db` (`sessions_v2`, `chats_v2`, `session_chat_state`, `session_folder_state`) | `session_aliases` *(proposed pre-Phase-1 addition)*, `sessions` (`parent_session_id`, `title`, `git_branch`) | Bridges `ahp-chat://...` to `copilotcli:/<session-id>` and captures cross-session parent-chat/tool-call lineage without double-counting. |
| `agent-host-config.json`, `User/mcp.json`, `User/settings.json`, `User/chatLanguageModels.json`, `User/profiles/*`, `memory-tool/*.md` | `tool_config_snapshots`, `file_events`, `content_blobs` | Captures global and per-profile settings, MCP servers, BYOK/model catalogs, and memory files. |

---

## 9. Publication boundary

Consistent with Section 11 of
[`docs/copilot-session-state-information-map.md`](copilot-session-state-information-map.md),
this reference retains structural layouts and field names only. Personal paths,
usernames, workspace hashes, session/request/chat identifiers, private memory
and prompt text, file counts, byte totals, timestamps, and non-public model
names are omitted.
