# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""Unified GitHub Copilot CLI / Desktop v2 session reader and sibling SQLite store reader.

Replaces the five separate Layout 14 Copilot readers with one cohesive per-session pass
covering ``workspace.yaml``, ``events.jsonl`` (84+ event types + forward-
compatible ``unmapped:*`` capture), ``session.db`` (``todos``, ``todo_deps``, ``inbox_entries``,
``workflow_*`` excluding trigger-mirrored ``factory_*`` tables, and custom table inventory),
and all session sidecars (``checkpoints/``, ``recovery/``, ``files/history/``, ``policies/``,
``detached-shells/``, ``autopilot-objective.json``, ``task-analytics.json``,
``rewind-file-snapshots/``, ``rewind-snapshots/``, ``input-request-journal/``, ``extensions/``,
``vscode.metadata.json``, ``vscode.requests.metadata.json``, ``plan.md``).

Also provides ``CopilotStoreV2Reader`` for sibling ``session-store.db`` (persisted row-id
watermarks, ``pr``/``commit``/``issue`` refs, fallback sessions for deleted folders without
clobbering ``events.jsonl`` counts) and ``data.db`` (``chat_parent_links``).
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import time
from collections import Counter, defaultdict
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from ...tool_targets import describe_call, split_mcp
from .. import context_items, loaded_files
from .._common import decode_file_uri, open_readonly, open_readonly_snapshot, project_key, project_root
from ..call_facts import (
    absolute_path,
    apply_patch_files,
    byte_size,
    command_of,
    edit_line_counts,
    stored_input,
)
from ..session_titles import PROMPT, TOOL, USER, clean_title, outranks
from .models import (
    canonicalize_model,
    classify_tool_category,
    cost_quality_for_session,
    detect_test_command,
    estimate_request_cost,
    unpack_copilot_reasoning,
)
from .observer import SchemaObserver, bound_ext_value, stable_key, sweep_keys
from .process_tracking import TodoProcessTracker
from .sink import (
    INLINE_RESULT_PREVIEW_MAX,
    INLINE_TEXT_PREVIEW_MAX,
    INLINE_THINKING_PREVIEW_MAX,
    V2Sink,
    build_capabilities,
    clean_float,
    clean_http_status,
    clean_int,
    clean_str,
    redact_text,
    valid_ts,
)

log = logging.getLogger(__name__)

READER_VERSION = 16

_UUID_DIR_RE = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
_HEX_AGENT_DIR_RE = re.compile(r"^~([0-9a-fA-F]+)$")
_CHECKPOINT_NUM_RE = re.compile(r"^(\d+)(?:-(.+))?\.md$", re.I)

_WORKSPACE_YAML_KNOWN_KEYS = frozenset({
    "id", "cwd", "user_named", "summary_count", "created_at", "updated_at",
    "client_name", "last_client_name", "name", "git_root", "branch",
    "repository", "host_type", "repository_host", "fork_count",
    "mc_session_id", "mc_task_id", "mc_last_event_id", "remote_steerable",
    "summary", "mc_pending_repository_warning",
})

_USAGE_EXT_KEYS = frozenset({
    "websocketFallbackReconnectAttempted", "websocketFallbackStartedThisCall", "fusion",
    "instructionUpdateDeliveryId", "instructionUpdateLatestEventId", "resumeGeneration",
})

_USAGE_KNOWN_KEYS = frozenset({
    "accounting", "apiCallId", "providerCallId", "logicalRequestId", "serviceRequestId",
    "requestId", "initiator", "interactionType", "attemptIndex", "retryIndex",
    "model", "modelDisplayName", "requestedModel", "responseModel", "provider",
    "providerId", "apiEndpoint", "transport", "inferenceGateway", "frontierSource",
    "isAuto", "isByok", "afterResume", "rte", "reasoningEffort", "reasoningSummary",
    "contextTier", "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens",
    "cacheCreationInputTokens", "cacheWrite1hTokens", "reasoningTokens", "maxPromptTokens",
    "toolTokenCount", "thinkingDroppedBlocks", "cacheDetailsReported", "cacheExpiresAt",
    "cacheTtlSeconds", "cachePolicyTtlSeconds", "cost", "aiCreditsStatus", "copilotUsage",
    "duration", "durationMs", "timeToFirstTokenMs", "ttftMs", "outputTtftMs",
    "interTokenLatencyMs", "requestBodyBytes", "requestBodyWireBytes", "requestBodyEncoding",
    "finishReason", "contentFilterTriggered", "availableToolCount", "numToolCalls",
    "customToolCallCount", "orphanToolCallCount", "unmatchedToolResultCount", "toolCounts",
    "serverTools", "speed", "inferenceGeo", "interactionId", "turnId", "messageId",
    "fusionId", "fusionPhaseId", "workflowRunId", "billedCostUsd", "costUsd",
    "thinkingDroppedReasons", "websocketFallbackReason", "websocketFallbackErrorKind",
    "websocketFallbackAfterMs", "websocketFallbackStatusCode", "parentToolCallId", "maxOutputTokens",
}) | _USAGE_EXT_KEYS

_READ_TOOL_NAMES = frozenset({
    "view", "read", "read_file", "readfile", "get_file", "open_file", "read_notebook", "notebookread",
})
_WRITE_TOOL_NAMES = frozenset({
    "edit", "create", "write", "write_file", "str_replace", "insert", "multi_edit",
    "apply_patch", "create_file", "replace_string_in_file", "multi_replace_string_in_file",
    "insert_edit_into_file", "notebookedit",
})
_EDITOR_WRITE_CMDS = frozenset({"create", "str_replace", "insert", "undo_edit"})
_PATH_ARG_KEYS = ("path", "file_path", "filePath", "notebook_path", "filepath", "file", "uri")
_EXIT_CODE_RE = re.compile(r"(?im)^(?:exit code|exited with code)[:\s]+(-?\d+)\b")
_GIT_COMMIT_SHA_RE = re.compile(r"\[[\w./-]+\s+(?:\(root-commit\)\s+)?([0-9a-f]{7,40})\]\s*(.*)")

# Known workflow tables in session.db; factory_* are compatibility mirror views/tables and MUST be ignored.
_SYSTEM_SESSION_DB_TABLES = frozenset({
    "todos", "todo_deps", "inbox_entries",
    "workflow_runs", "workflow_phases", "workflow_agents", "workflow_progress",
    "workflow_journal", "workflow_credit_charges", "workflow_store_schema",
    "workflow_agent_observability", "workflow_credit_charge_attribution",
    "factory_runs", "factory_phases", "factory_agents", "factory_progress",
    "factory_journal", "factory_credit_charges", "factory_store_schema",
    "factory_agent_observability", "factory_credit_charge_attribution",
    "sqlite_sequence",
})

# Handled events.jsonl event types (anything else is captured as unmapped:<type> + SchemaObserver).
HANDLED_COPILOT_EVENTS = frozenset({
    # Lifecycle & workspace
    "session.start", "session.resume", "session.shutdown", "session.model_change",
    "session.context_changed", "session.task_complete", "session.info",
    "session.remote_steerable_changed", "session.plan_changed", "session.workspace_file_changed",
    "session.title_changed", "session.summary_changed", "session.forked", "session.merged",
    # Messages, instructions & modes
    "system.message", "user.message", "instruction.update", "instruction.update_delivery",
    "session.mode_changed", "session.mode_notice_delivered", "session.autopilot_objective_changed",
    "assistant.turn_start", "assistant.message", "assistant.turn_end", "assistant.usage",
    # Tools
    "tool.execution_start", "tool.execution_complete", "tool.execution_progress",
    "tool.user_requested", "session.tool_baseline", "session.tool_outcomes_recorded",
    "external_tool.requested", "external_tool.completed", "tool_search.activated",
    # Permissions & elicitation
    "permission.requested", "permission.completed", "session.permissions_changed",
    "session.permission_grants_recorded", "session.permission_recovery", "human_response.recorded",
    # Subagents, skills & hooks
    "subagent.selected", "subagent.deselected", "subagent.started", "subagent.configured",
    "subagent.completed", "subagent.failed",
    "skill.invoked", "skill.invoked_ref", "skill.context_delivered_ref",
    "hook.start", "hook.end",
    # Usage, cache & context lifecycle
    "session.usage_record", "session.usage_checkpoint", "session.compaction_start",
    "session.compaction_complete", "session.truncation", "session.context_cleared",
    "session.snapshot_rewind", "session.binary_asset", "session.canvas.recorded",
    "session.canvas.removed", "session.schedule_created", "session.schedule_cancelled",
    # Fused replies & auto mode
    "session.auto_mode_resolved", "session.fusion_resolved", "session.fusion_commit_started",
    "session.fusion_completed", "assistant.fusion_phase_started", "assistant.fusion_phase_completed",
    "assistant.fusion_phase_failed", "session.fusion_route_failed", "session.fusion_handoff",
    "session.fusion_change_checkpoint",
    # Model diagnostics
    "model.turn_started", "model.model_call_started", "model.model_call_success",
    "model.model_call_failure", "model.message", "model.response", "model.messages_snapshot",
    "model.turn_retry", "model.turn_failed", "model.turn_ended",
    "model.embedding_retrieval_injection", "model.log", "model.telemetry",
    "model.captured_assignment_context",
    # Notifications & errors
    "system.notification", "session.warning", "session.error", "abort",
    "mcp.oauth_recovery_completed",
})


def _edit_counts(args: Mapping[str, Any], action: str) -> tuple[int | None, int | None]:
    def text(*keys: str) -> str | None:
        return next((v for key in keys if isinstance(v := args.get(key), str)), None)

    old = text("old_str", "old_string", "oldString")
    new = text("new_str", "new_string", "newString", "file_text", "content")
    if old is not None and new is not None:
        return edit_line_counts(old, new)
    if action == "create" and new is not None:
        return len(new.splitlines()), 0
    return None, None


def _merge_reported(slot: dict[str, Any], fields: dict[str, Any], *, fill_only: bool = False) -> None:
    slot.update((key, value) for key, value in fields.items() if value is not None and (not fill_only or key not in slot))


def _fusion_usage(d: Mapping[str, Any]) -> dict[str, int | None]:
    nano_aiu = clean_int(d.get("nanoAiu"))
    return {
        "request_count": clean_int(d.get("requestCount")),
        "input_tokens": clean_int(d.get("inputTokens")),
        "output_tokens": clean_int(d.get("outputTokens")),
        "cached_tokens": clean_int(d.get("cachedTokens")),
        "cache_write_tokens": clean_int(d.get("cacheWriteTokens")),
        "nano_aiu": nano_aiu if nano_aiu is not None else clean_int(d.get("totalNanoAiu")),
    }


def decode_hex_agent_dir(name: str) -> str:
    """Decode ``~<lowercase-hex-utf8>`` directory name back to the original agent id."""
    m = _HEX_AGENT_DIR_RE.match(name)
    if not m:
        return name
    try:
        return bytes.fromhex(m.group(1)).decode("utf-8", errors="replace")
    except ValueError:
        return name


def parse_workspace_yaml(path: Path) -> dict[str, Any]:
    """Parse ``workspace.yaml`` including unknown top-level scalars."""
    if not path.is_file():
        return {}
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return {}
    try:
        import yaml  # type: ignore[import-untyped]

        parsed = yaml.safe_load(text)
        if isinstance(parsed, dict):
            return {str(k): v for k, v in parsed.items()}
    except Exception as exc:  # noqa: BLE001
        log.debug("workspace.yaml PyYAML fallback for %s: %s", path, exc)

    # Fallback zero-dependency YAML top-level scalar/block parser.
    out: dict[str, Any] = {}
    key = ""
    block_mode = ""
    open_quote = ""
    lines_buf: list[str] = []

    def _flush() -> None:
        nonlocal key, block_mode, open_quote, lines_buf
        if key:
            joined = ("\n" if block_mode == "|" else " ").join(lines_buf).strip()
            if open_quote and joined.endswith(open_quote):
                joined = joined[:-1]
                if open_quote == "'":
                    joined = joined.replace("''", "'")
            out[key] = _parse_yaml_scalar(joined) if not open_quote and not block_mode else joined
        key = block_mode = open_quote = ""
        lines_buf = []

    for raw_line in text.splitlines():
        if raw_line and not raw_line[0].isspace() and ":" in raw_line and not raw_line.lstrip().startswith("#"):
            _flush()
            k, _, val = raw_line.partition(":")
            k = k.strip()
            v = val.strip()
            if not k:
                continue
            if v in ("|", ">", "|-", ">-", "|+", ">+"):
                key, block_mode = k, v[0]
            elif v and v[0] in ("'", '"') and (len(v) < 2 or v[-1] != v[0]):
                key, open_quote = k, v[0]
                lines_buf.append(v[1:])
            else:
                out[k] = _parse_yaml_scalar(v)
        elif key and (not raw_line or raw_line[0].isspace()):
            lines_buf.append(raw_line.strip())
            if open_quote and raw_line.rstrip().endswith(open_quote):
                _flush()
        else:
            _flush()
    _flush()
    return out


def _parse_yaml_scalar(raw: str) -> Any:
    if raw == "" or raw in ("null", "Null", "NULL", "~"):
        return None
    if len(raw) >= 2 and raw[0] == raw[-1] and raw[0] in ("'", '"'):
        inner = raw[1:-1]
        return inner.replace("''", "'") if raw[0] == "'" else inner
    low = raw.lower()
    if low == "true":
        return True
    if low == "false":
        return False
    if raw.isdigit() or (len(raw) > 1 and raw[0] in "+-" and raw[1:].isdigit()):
        return int(raw)
    return raw


def recursive_folder_signature(folder: Path, *, max_entries: int = 200_000) -> tuple[str, int, int, list[dict[str, Any]]]:
    """Compute a true recursive signature across ALL nested subdirectories (fixing NTFS 1-level mtime bug).

    Returns ``(signature_sha16, files_total, bytes_total, artifact_rows)`` without reading file contents.
    """
    files_total = 0
    bytes_total = 0
    newest_ns = 0
    seen = 0
    artifacts: list[dict[str, Any]] = []
    stack: list[Path] = [folder]
    hasher = hashlib.sha256()

    while stack and seen < max_entries:
        cur = stack.pop()
        try:
            entries = sorted(os.scandir(cur), key=lambda e: e.name)
        except OSError:
            continue
        for entry in entries:
            seen += 1
            try:
                if entry.is_dir(follow_symlinks=False):
                    st_d = entry.stat(follow_symlinks=False)
                    newest_ns = max(newest_ns, st_d.st_mtime_ns)
                    stack.append(Path(entry.path))
                    continue
                if not entry.is_file(follow_symlinks=False):
                    continue
                st = entry.stat(follow_symlinks=False)
            except OSError:
                continue
            rel = os.path.relpath(entry.path, folder).replace("\\", "/")
            if rel.endswith(".lock") or rel.endswith(".hold"):
                continue
            files_total += 1
            bytes_total += st.st_size
            newest_ns = max(newest_ns, st.st_mtime_ns)
            hasher.update(f"{rel}|{st.st_size}|{st.st_mtime_ns}\n".encode("utf-8", errors="replace"))

            top = rel.split("/", 1)[0] if "/" in rel else ""
            agent_id = ""
            parts = rel.split("/")
            for idx, part in enumerate(parts):
                if part == "agents" and idx + 1 < len(parts):
                    agent_id = decode_hex_agent_dir(parts[idx + 1])
                    break
            artifacts.append({
                "rel_path": rel,
                "category": top or "root",
                "agent_id": agent_id or None,
                "size_bytes": st.st_size,
                "mtime": valid_ts(st.st_mtime),
            })

    sig = f"{newest_ns}:{files_total}:{bytes_total}:{hasher.hexdigest()[:16]}"
    return sig, files_total, bytes_total, artifacts


@dataclass
class _SkillContent:
    blob_hash: str | None = None
    content_bytes: int | None = None
    name: str | None = None
    path: str | None = None
    plugin_name: str | None = None
    plugin_version: str | None = None
    source: str | None = None
    trigger: str | None = None


@dataclass
class _TurnState:
    interaction_id: str
    turn_index: int
    agent_id: str = ""
    window_id: str = ""
    ts: float | None = None
    ended_at: float | None = None
    origin: str | None = None
    delivery_mode: str | None = None
    is_autopilot_continuation: bool = False
    agent_mode: str | None = None
    permission_mode: str | None = None
    aborted: bool = False
    abort_reason: str | None = None
    prompt_bytes: int = 0
    transformed_prompt_bytes: int = 0
    has_attachments: bool = False
    attachment_count: int = 0
    own_request_count: int = 0
    subagent_request_count: int = 0
    tool_call_count: int = 0
    error_count: int = 0
    api_error_count: int = 0
    ended_with_api_error: bool = False
    files_changed: int = 0
    compactions: int = 0
    input_tokens: int = 0
    output_tokens: int = 0
    cache_read_tokens: int = 0
    cache_creation_tokens: int = 0
    thinking_tokens: int = 0
    thinking_chars: int = 0
    thinking_visible_blocks: int = 0
    thinking_encrypted_only_blocks: int = 0
    thinking_ms: float = 0.0
    nano_aiu: int = 0
    billed_cost_usd: float = 0.0
    has_billed: bool = False
    estimated_list_usd: float = 0.0
    has_estimated: bool = False
    ext: dict[str, Any] = field(default_factory=dict)


@dataclass
class _AgentState:
    agent_id: str
    agent_name: str | None = None
    agent_display_name: str | None = None
    agent_type: str | None = None
    description: str | None = None
    task_blob_hash: str | None = None
    parent_agent_id: str | None = None
    parent_tool_call_id: str | None = None
    spawn_depth: int | None = None
    workflow_run_id: str | None = None
    workflow_phase_id: str | None = None
    execution_mode: str | None = None
    resumable: bool | None = None
    multi_turn: bool | None = None
    started_at: float | None = None
    ended_at: float | None = None
    duration_ms: float | None = None
    active_ms: float | None = None
    status: str | None = None
    cancelled: bool = False
    requested_model: str | None = None
    first_dispatched_model: str | None = None
    configured_model_preference: str | None = None
    explicit_model_override: bool | None = None
    model_selection_source: str | None = None
    model: str | None = None
    model_raw: str | None = None
    requested_effort: str | None = None
    resolved_effort: str | None = None
    requested_context_tier: str | None = None
    resolved_context_tier: str | None = None
    prompt_token_limit: int | None = None
    context_window_tokens: int | None = None
    cwd: str | None = None
    git_branch: str | None = None
    worktree_path: str | None = None
    request_count: int = 0
    tool_call_count: int = 0
    input_tokens: int = 0
    output_tokens: int = 0
    cache_read_tokens: int = 0
    cache_creation_tokens: int = 0
    thinking_tokens: int = 0
    nano_aiu: int = 0
    billed_cost_usd: float = 0.0
    has_billed: bool = False
    estimated_list_usd: float = 0.0
    has_estimated: bool = False
    error: str | None = None
    observed_at: float | None = None
    ext: dict[str, Any] = field(default_factory=dict)


@dataclass
class _PendingTool:
    tool_call_id: str
    ts: float | None
    agent_id: str
    window_id: str
    interaction_id: str | None
    turn_index: int | None
    api_call_id: str | None
    request_key: str | None
    fusion_id: str | None
    fusion_phase_id: str | None
    tool_name: str
    tool_title: str | None
    intention_summary: str | None
    mcp_server: str
    mcp_tool: str
    mcp_config_source: str | None
    mcp_transport: str | None
    arguments: Any
    is_external: bool = False
    is_user_requested: bool = False


class CopilotEventsReader:
    """Single-pass streaming parser for Copilot CLI / Desktop / VS Code Extension ``events.jsonl``."""

    def __init__(
        self,
        session_id: str,
        sink: V2Sink,
        *,
        tool: str = "copilot-cli",
        surface: str | None = None,
        observer: SchemaObserver | None = None,
        live_mode: bool = False,
        source_label: str = "events.jsonl",
    ) -> None:
        self.session_id = session_id
        self.sink = sink
        self.tool = tool
        self.surface = surface
        self.observer = observer
        self.live_mode = live_mode
        self.source_label = source_label

        # Session-level state
        self.producer: str | None = None
        self.cli_version: str | None = None
        self.client_name: str | None = None
        self.last_client_name: str | None = None
        self.data_quality: str = "exact"
        self.quality_reason: str | None = None
        self.parent_session_id: str | None = None
        self.parent_agent_task_id: str | None = None
        self.resumed_from: str | None = None
        self.merged_into: str | None = None
        self.fork_count: int | None = None
        self.mc_session_id: str | None = None
        self.mc_task_id: str | None = None
        self.mc_last_event_id: str | None = None
        self.remote_steerable: bool | None = None
        self.cwd: str | None = None
        self.project_path: str | None = None
        self.git_root: str | None = None
        self.repository: str | None = None
        self.host_type: str | None = None
        self.repository_host: str | None = None
        self.git_branch: str | None = None
        self.head_commit: str | None = None
        self.base_commit: str | None = None
        self.title: str = ""
        self.title_source: str = ""
        self.user_named: bool | None = None
        self.summary: str | None = None
        self.summary_count: int | None = None
        self.started_at: float | None = None
        self.ended_at: float | None = None
        self.last_activity_at: float | None = None
        self.end_reason: str | None = None
        self.resume_count: int = 0
        self.pid: int | None = None
        self.initial_model: str | None = None
        self.initial_model_raw: str | None = None
        self.final_model: str | None = None
        self.final_model_raw: str | None = None
        self.current_model: str | None = None
        self.current_model_raw: str | None = None
        self.initial_effort: str | None = None
        self.current_effort: str | None = None
        self.initial_context_tier: str | None = None
        self.auto_tier: str | None = None
        self.last_mode: str | None = None
        self.modes: set[str] = set()
        self.permission_modes: set[str] = set()
        self.current_permission_mode: str | None = None
        self.sandbox_policy_hash: str | None = None
        self.events_file_bytes: int | None = None
        self.task_complete: bool = False
        self.rate_limits: dict[str, Any] | None = None
        self.observed_sources: set[str] = {source_label}
        self.session_ext: dict[str, Any] = {}

        # Counters & rollups
        self.request_count: int = 0
        self.tool_call_count: int = 0
        self.compaction_count: int = 0
        self.error_count: int = 0
        self.abort_count: int = 0
        self.hook_runs: int = 0
        self.hook_failures: int = 0
        self.input_tokens: int = 0
        self.output_tokens: int = 0
        self.cache_read_tokens: int = 0
        self.cache_creation_tokens: int = 0
        self.thinking_tokens: int = 0
        self.nano_aiu: int = 0
        self.premium_requests: float = 0.0
        self.has_premium_requests: bool = False
        self.billed_cost_usd: float = 0.0
        self.has_billed_usd: bool = False
        self.estimated_list_usd: float = 0.0
        self.priced_requests: int = 0
        self.unpriced_requests: int = 0
        self.unpriced_models: set[str] = set()
        self.reported_api_ms: float | None = None
        self.reported_tool_ms: float | None = None
        self.lines_added: int = 0
        self.lines_removed: int = 0
        self.changed_files: set[str] = set()
        self.todos_total: int | None = None
        self.todos_completed: int | None = None
        self.todo_tracker = TodoProcessTracker()
        self.workflow_run_count: int = 0
        self.workflow_failed_count: int = 0
        self.pr_refs: set[str] = set()
        self.commit_refs: set[str] = set()
        self.issue_refs: set[str] = set()
        self.models_summary: dict[str, dict[str, Any]] = {}

        # Capability flags
        self.has_usage_records: bool = False
        self.has_cache_split: bool = False
        self.has_thinking_blocks: bool = False
        self.has_subagent_usage: bool = False
        self.has_tool_io: bool = False
        self.has_permissions: bool = False
        self.has_hooks: bool = False
        self.has_compaction_metrics: bool = False
        self.has_file_diffs: bool = False
        self.has_credits: bool = False
        self.has_timings: bool = False

        # Correlation buffers (held per session until finalize)
        self._timeline_seq: int = 0
        self._event_ordinal = 0
        self._main_turn_counter: int = 0
        self._active_turn_by_agent: dict[str, _TurnState] = {}
        self._turns: dict[str, _TurnState] = {}
        self._agents: dict[str, _AgentState] = {}
        self._agent_by_tool_call: dict[str, str] = {}
        self._pending_tools: dict[str, _PendingTool] = {}
        self._tool_meta_from_assistant: dict[str, dict[str, Any]] = {}
        self._pending_permissions: dict[str, dict[str, Any]] = {}
        self._pending_hooks: dict[str, dict[str, Any]] = {}
        self._pending_compactions: dict[str, dict[str, Any]] = {}
        self._pending_fusions: dict[str, dict[str, Any]] = {}
        self._pending_fusion_phases: dict[tuple[str, str], dict[str, Any]] = {}
        self._active_fusion_id: str | None = None
        self._active_fusion_phase_id: str | None = None
        self._active_window_by_agent: dict[str, str] = {}

        # Pending requests buffered by api_call_id so assistant.message reasoning/tools merge cleanly
        # before emitting append-once requests rows at finalize().
        self._requests_by_key: dict[str, dict[str, Any]] = {}
        self._request_key_by_api_id: dict[str, str] = {}
        self._reasoning_by_api_id: dict[str, dict[str, Any]] = {}
        self._message_id_by_api_id: dict[str, str] = {}
        self._seen_usage_keys: set[str] = set()
        self._latest_shutdown: tuple[float, dict[str, Any]] | None = None
        self._model_call_starts: dict[str, float] = {}
        self._current_api_call_by_agent: dict[str, str] = {}
        self._permission_wait_by_tool_call: dict[str, float] = {}
        self._permission_decision_by_tool_call: dict[str, str] = {}
        self._skill_content_by_id: dict[str, _SkillContent] = {}
        self._loaded_files_seen: set[tuple[str, str]] = set()

    def apply_workspace_yaml(self, meta: Mapping[str, Any]) -> None:
        """Apply ``workspace.yaml`` keys and sweep unknown keys into ``ext``."""
        if not meta:
            return
        self.observed_sources.add("workspace.yaml")
        ts_c = valid_ts(meta.get("created_at"))
        ts_u = valid_ts(meta.get("updated_at"))
        if ts_c is not None:
            self.started_at = min(self.started_at, ts_c) if self.started_at else ts_c
        if ts_u is not None:
            self.last_activity_at = max(self.last_activity_at, ts_u) if self.last_activity_at else ts_u

        if v := clean_str(meta.get("client_name")):
            self.client_name = self.client_name or v
        if v := clean_str(meta.get("last_client_name")):
            self.last_client_name = v
        if v := clean_str(meta.get("cwd")):
            self.cwd = self.cwd or v
            self.project_path = self.project_path or project_root(v) or v
        if v := clean_str(meta.get("git_root")):
            self.git_root = self.git_root or v
            self.project_path = self.project_path or v
        if v := clean_str(meta.get("branch")):
            self.git_branch = self.git_branch or v
        if v := clean_str(meta.get("repository")):
            self.repository = self.repository or v
        if v := clean_str(meta.get("host_type")):
            self.host_type = self.host_type or v
        if v := clean_str(meta.get("repository_host")):
            self.repository_host = self.repository_host or v
        if (fc := clean_int(meta.get("fork_count"))) is not None:
            self.fork_count = fc
        if (sc := clean_int(meta.get("summary_count"))) is not None:
            self.summary_count = sc
        if v := clean_str(meta.get("mc_session_id")):
            self.mc_session_id = v
        if v := clean_str(meta.get("mc_task_id")):
            self.mc_task_id = v
        if v := clean_str(meta.get("mc_last_event_id")):
            self.mc_last_event_id = v
        if isinstance(meta.get("remote_steerable"), bool):
            self.remote_steerable = meta["remote_steerable"]
        if v := clean_str(meta.get("summary"), max_len=1000):
            self.summary = v
            self._set_title(v, TOOL)

        user_named = meta.get("user_named")
        if isinstance(user_named, bool):
            self.user_named = user_named
        if name := clean_title(meta.get("name")):
            # Fix Layout 14 Bug 11: user_named == False is auto-derived from prompt text, not tool title!
            if user_named is True:
                self._set_title(name, USER)
            elif user_named is False:
                self._set_title(name, PROMPT)
            else:
                self._set_title(name, TOOL)

        extras = sweep_keys(
            meta,
            _WORKSPACE_YAML_KNOWN_KEYS,
            observer=self.observer,
            tool=self.tool,
            cli_version=self.cli_version or "",
            source_kind="workspace.yaml",
            entity_type="workspace.yaml",
            ts=ts_u or ts_c,
        )
        if extras:
            self.session_ext.setdefault("workspace_yaml", {}).update(extras)
        if "mc_pending_repository_warning" in meta:
            self.session_ext.setdefault("workspace_yaml", {})["mc_pending_repository_warning"] = bound_ext_value(
                meta["mc_pending_repository_warning"]
            )

        # Infer surface from client_name if not explicitly set.
        if not self.surface and self.client_name:
            low = self.client_name.lower()
            if "desktop" in low:
                self.surface = "desktop"
                self.tool = "copilot-desktop"
            elif "vscode" in low or "code" in low:
                self.surface = "vscode"
            else:
                self.surface = "cli"

    def _set_title(self, candidate: str, source: str) -> None:
        cleaned = clean_title(candidate)
        if cleaned and outranks(self.title, self.title_source, cleaned, source):
            self.title = cleaned
            self.title_source = source

    def _touch_ts(self, ts: float | None) -> None:
        if ts is None:
            return
        self.started_at = min(self.started_at, ts) if self.started_at else ts
        self.last_activity_at = max(self.last_activity_at, ts) if self.last_activity_at else ts

    def _emit_loaded_file(
        self, path: str | None, how: str, ts: float | None, agent_id: str = "", detail: dict[str, Any] | None = None,
    ) -> None:
        when = ts or self.last_activity_at or self.started_at
        if not path or when is None or (path, how) in self._loaded_files_seen:
            return
        self._loaded_files_seen.add((path, how))
        self.sink.emit("session_loaded_files", {
            "session_id": self.session_id, "path": path, "how": how, "ts": when,
            "tool": self.tool, "agent_id": agent_id or None, "detail": detail,
        })

    def _emit_timeline(
        self,
        *,
        ts: float | None,
        event_id: str | None,
        parent_event_id: str | None,
        event_type: str,
        kind: str,
        phase: str | None = None,
        agent_id: str = "",
        interaction_id: str | None = None,
        turn_index: int | None = None,
        api_call_id: str | None = None,
        tool_call_id: str | None = None,
        entity_table: str | None = None,
        entity_key: str | None = None,
        name: str | None = None,
        status: str | None = None,
        duration_ms: float | None = None,
        context_tokens: int | None = None,
        context_limit: int | None = None,
        preview: str | None = None,
        ext: dict[str, Any] | None = None,
    ) -> None:
        when = ts or self.last_activity_at or self.started_at
        if when is None:
            return
        self._timeline_seq += 1
        self.sink.emit("session_timeline", {
            "session_id": self.session_id,
            "seq": self._timeline_seq,
            "ts": when,
            "event_id": event_id,
            "parent_event_id": parent_event_id,
            "event_type": event_type,
            "kind": kind,
            "phase": phase,
            "tool": self.tool,
            "agent_id": agent_id or None,
            "window_id": self._active_window_by_agent.get(agent_id) or None,
            "interaction_id": interaction_id,
            "turn_index": turn_index,
            "api_call_id": api_call_id,
            "tool_call_id": tool_call_id,
            "entity_table": entity_table,
            "entity_key": entity_key,
            "name": name[:200] if name else None,
            "status": status,
            "duration_ms": duration_ms,
            "context_tokens": context_tokens,
            "context_limit": context_limit,
            "preview": (redact_text(preview)[:240] if (preview and self.sink.keep_text) else None),
            "ext": ext,
        })

    def _emit_config_event(
        self,
        *,
        event_id: str,
        ts: float | None,
        kind: str,
        agent_id: str = "",
        interaction_id: str | None = None,
        turn_index: int | None = None,
        trigger: str | None = None,
        content_blob_hash: str | None = None,
        detail: dict[str, Any] | None = None,
    ) -> None:
        when = ts or self.last_activity_at or self.started_at
        if when is None:
            return
        self.sink.emit("session_config_events", {
            "session_id": self.session_id,
            "event_id": event_id,
            "ts": when,
            "tool": self.tool,
            "agent_id": agent_id or None,
            "interaction_id": interaction_id,
            "turn_index": turn_index,
            "kind": kind,
            "trigger": trigger,
            "content_blob_hash": content_blob_hash,
            "detail": detail,
        })

    def _get_or_create_agent(self, agent_id: str, ts: float | None = None) -> _AgentState:
        st = self._agents.get(agent_id)
        if st is None:
            st = _AgentState(agent_id=agent_id, started_at=ts, observed_at=ts)
            self._agents[agent_id] = st
        elif ts is not None:
            st.observed_at = max(st.observed_at, ts) if st.observed_at else ts
            if st.started_at is None:
                st.started_at = ts
        return st

    def _active_turn(self, agent_id: str = "") -> _TurnState | None:
        return self._active_turn_by_agent.get(agent_id)

    def _apply_context(self, ctx: Mapping[str, Any]) -> None:
        if v := clean_str(ctx.get("cwd")):
            self.cwd = v
            self.project_path = self.project_path or project_root(v) or v
        if v := clean_str(ctx.get("gitRoot") or ctx.get("git_root")):
            self.git_root = v
            self.project_path = v
        if v := clean_str(ctx.get("branch")):
            self.git_branch = v
        if v := clean_str(ctx.get("headCommit")):
            self.head_commit = v
        if v := clean_str(ctx.get("baseCommit")):
            self.base_commit = v
        if v := clean_str(ctx.get("repository")):
            self.repository = v
        if v := clean_str(ctx.get("hostType") or ctx.get("host_type")):
            self.host_type = v
        if v := clean_str(ctx.get("repositoryHost")):
            self.repository_host = v

    def _note_model(self, raw_model: Any, *, is_initial: bool = False) -> tuple[str | None, str | None]:
        canon, raw = canonicalize_model(raw_model)
        if canon:
            if is_initial and self.initial_model is None:
                self.initial_model = canon
                self.initial_model_raw = raw
            if self.initial_model is None:
                self.initial_model = canon
                self.initial_model_raw = raw
            self.current_model = canon
            self.current_model_raw = raw
            self.final_model = canon
            self.final_model_raw = raw
        return canon, raw

    def _add_model_summary(
        self,
        model: str,
        *,
        requests: int = 0,
        input_tokens: int = 0,
        output_tokens: int = 0,
        cache_read_tokens: int = 0,
        cache_creation_tokens: int = 0,
        thinking_tokens: int = 0,
        nano_aiu: int = 0,
        estimated_list_usd: float | None = None,
    ) -> None:
        slot = self.models_summary.setdefault(model, {
            "requests": 0, "input_tokens": 0, "output_tokens": 0,
            "cache_read_tokens": 0, "cache_creation_tokens": 0,
            "thinking_tokens": 0, "nano_aiu": 0, "estimated_list_usd": 0.0,
        })
        slot["requests"] += requests
        slot["input_tokens"] += input_tokens
        slot["output_tokens"] += output_tokens
        slot["cache_read_tokens"] += cache_read_tokens
        slot["cache_creation_tokens"] += cache_creation_tokens
        slot["thinking_tokens"] += thinking_tokens
        slot["nano_aiu"] += nano_aiu
        if estimated_list_usd is not None:
            slot["estimated_list_usd"] = round(slot["estimated_list_usd"] + estimated_list_usd, 6)

    def feed_file(self, events_path: Path) -> int:
        """Stream an ``events.jsonl`` file line-by-line into this reader. Returns parsed line count."""
        try:
            self.events_file_bytes = events_path.stat().st_size
        except OSError:
            return 0
        count = 0
        try:
            with open(events_path, encoding="utf-8", errors="replace") as fh:
                for line_no, raw in enumerate(fh, start=1):
                    line = raw.strip()
                    if not line:
                        continue
                    try:
                        rec = json.loads(line)
                    except ValueError:
                        continue
                    if isinstance(rec, dict):
                        self.feed(rec, line_no=line_no)
                        count += 1
        except OSError as exc:
            log.debug("copilot-v2: cannot read %s: %s", events_path, exc)
        return count

    def feed(self, rec: Mapping[str, Any], *, line_no: int = 0) -> None:
        """Process one ``events.jsonl`` envelope record."""
        etype = rec.get("type")
        if not isinstance(etype, str) or not etype:
            return
        data = rec.get("data")
        d: Mapping[str, Any] = data if isinstance(data, Mapping) else {}
        ts = valid_ts(rec.get("timestamp"))
        self._touch_ts(ts)
        self._event_ordinal += 1
        position = line_no or self._event_ordinal
        event_id = clean_str(rec.get("id")) or stable_key(self.session_id, etype, position, ts)
        parent_id = clean_str(rec.get("parentId"))
        agent_id = clean_str(rec.get("agentId")) or ""
        originating_msg_id = clean_str(rec.get("__copilotOriginatingMessageId"))

        if etype == "session.start":
            self._on_session_start(d, ts, event_id, parent_id)
        elif etype == "session.resume":
            self._on_session_resume(d, ts, event_id, parent_id)
        elif etype == "session.shutdown":
            self._on_session_shutdown(d, ts, event_id, parent_id)
        elif etype == "session.model_change":
            self._on_model_change(d, ts, event_id, parent_id, agent_id)
        elif etype == "session.context_changed":
            self._on_context_changed(d, ts, event_id, parent_id)
        elif etype == "session.task_complete":
            self._on_task_complete(d, ts, event_id, parent_id, agent_id)
        elif etype == "session.mode_changed":
            self._on_mode_changed(d, ts, event_id, parent_id, agent_id)
        elif etype == "session.permissions_changed":
            self._on_permissions_changed(d, ts, event_id, parent_id, agent_id)
        elif etype == "session.remote_steerable_changed":
            if isinstance(d.get("remoteSteerable"), bool):
                self.remote_steerable = d["remoteSteerable"]
            self._emit_config_event(event_id=event_id, ts=ts, kind="remote_steerable_changed", detail=bound_ext_value(d))
        elif etype in ("session.info", "session.plan_changed", "session.workspace_file_changed",
                       "session.mode_notice_delivered", "session.autopilot_objective_changed",
                       "session.permission_grants_recorded", "session.tool_baseline",
                       "session.tool_outcomes_recorded", "session.binary_asset",
                       "session.canvas.recorded", "session.canvas.removed",
                       "session.schedule_created", "session.schedule_cancelled",
                       "session.title_changed", "session.summary_changed",
                       "session.forked", "session.merged",
                       "instruction.update", "instruction.update_delivery",
                       "tool_search.activated", "mcp.oauth_recovery_completed",
                       "session.warning", "system.notification"):
            self._on_misc_config_or_notice(etype, d, ts, event_id, parent_id, agent_id)
        elif etype == "system.message":
            self._on_system_message(d, ts, event_id, parent_id, agent_id)
        elif etype == "user.message":
            self._on_user_message(d, ts, event_id, parent_id, agent_id, originating_msg_id)
        elif etype == "assistant.turn_start":
            self._on_turn_start(d, ts, event_id, parent_id, agent_id)
        elif etype == "assistant.turn_end":
            self._on_turn_end(d, ts, event_id, parent_id, agent_id)
        elif etype == "assistant.message":
            self._on_assistant_message(d, ts, event_id, parent_id, agent_id, originating_msg_id, position)
        elif etype == "session.usage_record":
            self._on_usage_record(d, ts, event_id, agent_id)
        elif etype == "assistant.usage":
            self._on_usage_record({"usage": d}, ts, event_id, agent_id)
        elif etype == "session.usage_checkpoint":
            self._on_usage_checkpoint(d, ts, event_id, agent_id)
        elif etype in ("tool.execution_start", "external_tool.requested", "tool.user_requested"):
            self._on_tool_start(etype, d, ts, event_id, parent_id, agent_id)
        elif etype in ("tool.execution_complete", "external_tool.completed"):
            self._on_tool_complete(etype, d, ts, event_id, parent_id, agent_id)
        elif etype == "tool.execution_progress":
            pass  # streaming progress heartbeats; tool completion records final state
        elif etype == "permission.requested":
            self._on_permission_requested(d, ts, event_id, parent_id, agent_id)
        elif etype == "permission.completed":
            self._on_permission_completed(d, ts, event_id, parent_id, agent_id)
        elif etype == "human_response.recorded":
            self._on_human_response(d, ts, event_id, agent_id)
        elif etype == "session.permission_recovery":
            self._on_permission_recovery(d, ts, event_id, agent_id)
        elif etype in ("subagent.selected", "subagent.deselected", "subagent.started",
                       "subagent.configured", "subagent.completed", "subagent.failed"):
            self._on_subagent(etype, d, ts, event_id, parent_id, agent_id)
        elif etype in ("skill.invoked", "skill.invoked_ref", "skill.context_delivered_ref"):
            self._on_skill(etype, d, ts, event_id, parent_id, agent_id)
        elif etype == "hook.start":
            self._on_hook_start(d, ts, event_id, agent_id)
        elif etype == "hook.end":
            self._on_hook_end(d, ts, event_id, parent_id, agent_id)
        elif etype in ("session.compaction_start", "session.compaction_complete",
                       "session.truncation", "session.context_cleared", "session.snapshot_rewind"):
            self._on_compaction_or_context(etype, d, ts, event_id, parent_id, agent_id)
        elif etype in ("session.auto_mode_resolved", "session.fusion_resolved",
                       "session.fusion_commit_started", "session.fusion_completed",
                       "assistant.fusion_phase_started", "assistant.fusion_phase_completed",
                       "assistant.fusion_phase_failed", "session.fusion_route_failed",
                       "session.fusion_handoff", "session.fusion_change_checkpoint"):
            self._on_fusion(etype, d, ts, event_id, parent_id, agent_id)
        elif etype.startswith("model."):
            self._on_model_diagnostic(etype, d, ts, event_id, parent_id, agent_id)
        elif etype == "session.error":
            self._on_session_error(d, ts, event_id, parent_id, agent_id)
        elif etype == "abort":
            self._on_abort(d, ts, event_id, parent_id, agent_id)
        else:
            # Forward-compatible capture of unknown/future event types!
            detail = (
                self.observer.observe_unmapped_entity(
                    tool=self.tool,
                    cli_version=self.cli_version or "",
                    source_kind=self.source_label,
                    entity_type=etype,
                    payload=d,
                    ts=ts,
                )
                if self.observer is not None
                else bound_ext_value(d)
            )
            self._emit_config_event(
                event_id=event_id,
                ts=ts,
                kind=f"unmapped:{etype}",
                agent_id=agent_id,
                detail=detail if isinstance(detail, dict) else {"value": detail},
            )
            self._emit_timeline(
                ts=ts, event_id=event_id, parent_event_id=parent_id,
                event_type=etype, kind="unmapped", agent_id=agent_id,
                entity_table="session_config_events", entity_key=event_id,
            )

    # ── Event handlers ────────────────────────────────────────────────────

    def _on_session_start(self, d: Mapping[str, Any], ts: float | None, event_id: str, parent_id: str | None) -> None:
        if start_ts := valid_ts(d.get("startTime")):
            self._touch_ts(start_ts)
        if v := clean_str(d.get("producer")):
            self.producer = v
            low = v.lower()
            if "desktop" in low:
                self.tool = "copilot-desktop"
                self.surface = self.surface or "desktop"
            elif "vscode" in low or "code" in low:
                self.surface = self.surface or "vscode"
        if v := clean_str(d.get("copilotVersion")):
            self.cli_version = v
        if d.get("vscodeVersion") and not self.surface:
            self.surface = "vscode"
        if isinstance(d.get("remoteSteerable"), bool):
            self.remote_steerable = d["remoteSteerable"]
        if v := clean_str(d.get("reasoningEffort")):
            self.initial_effort = self.initial_effort or v
            self.current_effort = v
        if v := clean_str(d.get("contextTier")):
            self.initial_context_tier = self.initial_context_tier or v
        if v := clean_str(d.get("parentSessionId")):
            self.parent_session_id = v
        if v := clean_str(d.get("resumedFrom")):
            self.resumed_from = v
        self._note_model(d.get("selectedModel"), is_initial=True)
        if isinstance(d.get("context"), Mapping):
            self._apply_context(d["context"])
        self._emit_config_event(
            event_id=event_id, ts=ts, kind="config.session_start",
            detail=bound_ext_value({k: v for k, v in d.items() if k != "context"}),
        )
        self._emit_timeline(
            ts=ts, event_id=event_id, parent_event_id=parent_id,
            event_type="session.start", kind="lifecycle", name=self.initial_model,
            entity_table="session_config_events", entity_key=event_id,
        )

    def _on_session_resume(self, d: Mapping[str, Any], ts: float | None, event_id: str, parent_id: str | None) -> None:
        self.resume_count += 1
        self.end_reason = None
        if rts := valid_ts(d.get("resumeTime")):
            self._touch_ts(rts)
        self._note_model(d.get("selectedModel"))
        if v := clean_str(d.get("reasoningEffort")):
            self.current_effort = v
            self.initial_effort = self.initial_effort or v
        if v := clean_str(d.get("contextTier")):
            self.initial_context_tier = self.initial_context_tier or v
        if isinstance(d.get("remoteSteerable"), bool):
            self.remote_steerable = d["remoteSteerable"]
        if isinstance(d.get("context"), Mapping):
            self._apply_context(d["context"])
        if isinstance(d.get("sessionLimits"), Mapping):
            self.rate_limits = bound_ext_value(d["sessionLimits"])
        self._emit_config_event(
            event_id=event_id, ts=ts, kind="config.session_resume",
            detail=bound_ext_value({k: v for k, v in d.items() if k != "context"}),
        )
        self._emit_timeline(
            ts=ts, event_id=event_id, parent_event_id=parent_id,
            event_type="session.resume", kind="lifecycle",
            entity_table="session_config_events", entity_key=event_id,
        )

    def _on_session_shutdown(self, d: Mapping[str, Any], ts: float | None, event_id: str, parent_id: str | None) -> None:
        if ts is not None:
            self.ended_at = max(self.ended_at, ts) if self.ended_at else ts
        self.end_reason = clean_str(d.get("shutdownType")) or "shutdown"
        self._note_model(d.get("currentModel"))
        # Fix Layout 14 Bug 2: keep ONLY the latest session.shutdown record, never sum across resumes!
        ts_key = ts or 0.0
        if self._latest_shutdown is None or ts_key >= self._latest_shutdown[0]:
            self._latest_shutdown = (ts_key, dict(d))
        if (api_ms := clean_float(d.get("totalApiDurationMs"))) is not None:
            self.reported_api_ms = api_ms
        if (tool_ms := clean_float(d.get("totalToolDurationMs"))) is not None:
            self.reported_tool_ms = tool_ms
        if (prem := clean_float(d.get("totalPremiumRequests"))) is not None:
            self.premium_requests = prem
            self.has_premium_requests = True
        if isinstance(d.get("codeChanges"), Mapping):
            cc = d["codeChanges"]
            if (la := clean_int(cc.get("linesAdded"))) is not None:
                self.lines_added = max(self.lines_added, la)
            if (lr := clean_int(cc.get("linesRemoved"))) is not None:
                self.lines_removed = max(self.lines_removed, lr)
            for fp in cc.get("filesModified") or ():
                if isinstance(fp, str) and fp:
                    self.changed_files.add(fp)
        self._emit_config_event(
            event_id=event_id, ts=ts, kind="session.shutdown",
            detail=bound_ext_value({
                k: d.get(k) for k in ("shutdownType", "currentModel", "totalPremiumRequests", "totalApiDurationMs", "totalNanoAiu")
                if k in d
            }),
        )
        self._emit_timeline(
            ts=ts, event_id=event_id, parent_event_id=parent_id,
            event_type="session.shutdown", kind="lifecycle", status=self.end_reason,
            context_tokens=clean_int(d.get("currentTokens")),
            entity_table="session_config_events", entity_key=event_id,
        )

    def _on_model_change(
        self, d: Mapping[str, Any], ts: float | None, event_id: str, parent_id: str | None, agent_id: str
    ) -> None:
        canon, _ = self._note_model(d.get("newModel"))
        if v := clean_str(d.get("reasoningEffort")):
            self.current_effort = v
        if v := clean_str(d.get("contextTier")):
            self.initial_context_tier = self.initial_context_tier or v
        self._emit_config_event(
            event_id=event_id, ts=ts, kind="config.model_change", agent_id=agent_id,
            trigger=clean_str(d.get("source")),
            detail=bound_ext_value(d),
        )
        self._emit_timeline(
            ts=ts, event_id=event_id, parent_event_id=parent_id,
            event_type="session.model_change", kind="config", agent_id=agent_id, name=canon,
            entity_table="session_config_events", entity_key=event_id,
        )

    def _on_context_changed(self, d: Mapping[str, Any], ts: float | None, event_id: str, parent_id: str | None) -> None:
        self._apply_context(d)
        self._emit_config_event(event_id=event_id, ts=ts, kind="config.context_changed", detail=bound_ext_value(d))
        self._emit_timeline(
            ts=ts, event_id=event_id, parent_event_id=parent_id,
            event_type="session.context_changed", kind="config", name=self.git_branch,
            entity_table="session_config_events", entity_key=event_id,
        )

    def _on_task_complete(
        self, d: Mapping[str, Any], ts: float | None, event_id: str, parent_id: str | None, agent_id: str
    ) -> None:
        self.task_complete = True
        summary = clean_str(d.get("summary"))
        blob_hash = self.sink.store_blob(summary, content_kind="digest", ts=ts) if summary else None
        if summary:
            self.sink.emit("session_digests", {
                "session_id": self.session_id,
                "agent_id": agent_id,
                "kind": "task_complete",
                "seq": self._timeline_seq + 1,
                "ts": ts or self.last_activity_at or self.started_at,
                "tool": self.tool,
                "title": "Task complete",
                "preview": (redact_text(summary)[:500] if self.sink.keep_text else None),
                "blob_hash": blob_hash,
                "size_bytes": len(summary.encode("utf-8", errors="replace")),
                "event_id": event_id,
                "structured": {"success": d.get("success")},
            })
        self._emit_timeline(
            ts=ts, event_id=event_id, parent_event_id=parent_id,
            event_type="session.task_complete", kind="lifecycle", agent_id=agent_id,
            status="success" if d.get("success") is not False else "failed",
            preview=summary,
        )

    def _on_mode_changed(
        self, d: Mapping[str, Any], ts: float | None, event_id: str, parent_id: str | None, agent_id: str
    ) -> None:
        mode = clean_str(d.get("newMode"))
        if mode:
            self.last_mode = mode
            self.modes.add(mode)
        self._emit_config_event(event_id=event_id, ts=ts, kind="config.mode_change", agent_id=agent_id, detail=bound_ext_value(d))
        self._emit_timeline(
            ts=ts, event_id=event_id, parent_event_id=parent_id,
            event_type="session.mode_changed", kind="config", agent_id=agent_id, name=mode,
            entity_table="session_config_events", entity_key=event_id,
        )

    def _on_permissions_changed(
        self, d: Mapping[str, Any], ts: float | None, event_id: str, parent_id: str | None, agent_id: str
    ) -> None:
        pmode = clean_str(d.get("mode"))
        if pmode:
            self.current_permission_mode = pmode
            self.permission_modes.add(pmode)
        self._emit_config_event(
            event_id=event_id, ts=ts, kind="config.permissions_change", agent_id=agent_id, detail=bound_ext_value(d)
        )

    def _on_misc_config_or_notice(
        self, etype: str, d: Mapping[str, Any], ts: float | None, event_id: str, parent_id: str | None, agent_id: str
    ) -> None:
        if etype == "session.title_changed":
            if title := clean_title(d.get("title") or d.get("name")):
                src = USER if d.get("userNamed") is True else TOOL
                self._set_title(title, src)
        elif etype == "session.summary_changed":
            if summ := clean_str(d.get("summary"), max_len=1000):
                self.summary = summ
                self._set_title(summ, TOOL)
        elif etype == "session.forked":
            self.fork_count = (self.fork_count or 0) + 1
        elif etype == "session.merged":
            if target := clean_str(d.get("targetSessionId") or d.get("mergedInto")):
                self.merged_into = target
        elif etype == "session.tool_baseline":
            tools = d.get("tools")
            if isinstance(tools, list) and tools and ts:
                names = [str(t.get("name") if isinstance(t, Mapping) else t) for t in tools if t]
                list_id = stable_key("tool_baseline", self.tool, "|".join(sorted(names)))
                for t in tools:
                    tname = str(t.get("name") if isinstance(t, Mapping) else t)
                    if not tname:
                        continue
                    self.sink.emit("context_lists", {
                        "list_id": list_id,
                        "name": tname[:200],
                        "kind": "tool_baseline",
                        "tool": self.tool,
                        "first_seen_at": ts,
                    })

        # Store large instruction/notification/canvas payloads as content_blobs rather than inline bloat.
        blob_hash = None
        content = d.get("content")
        if isinstance(content, str) and len(content) > 500:
            blob_hash = self.sink.store_blob(content, content_kind=etype, ts=ts)
        detail = bound_ext_value({k: v for k, v in d.items() if k not in ("data", "content") or (k == "content" and isinstance(v, str) and len(v) <= 500)})
        if etype == "session.binary_asset":
            detail = {k: d.get(k) for k in ("assetId", "type", "mimeType", "byteLength", "description") if k in d}
        self._emit_config_event(
            event_id=event_id, ts=ts, kind=etype, agent_id=agent_id,
            interaction_id=clean_str(d.get("interactionId")),
            trigger=clean_str(d.get("infoType") or d.get("warningType") or d.get("operation") or d.get("kind")),
            content_blob_hash=blob_hash,
            detail=detail if isinstance(detail, dict) else None,
        )
        if etype in ("system.notification", "session.warning", "session.autopilot_objective_changed",
                     "session.schedule_created", "session.plan_changed"):
            self._emit_timeline(
                ts=ts, event_id=event_id, parent_event_id=parent_id,
                event_type=etype, kind="plan" if etype == "session.plan_changed" else "notice", agent_id=agent_id,
                name=clean_str(d.get("warningType") or d.get("kind") or d.get("operation")),
                entity_table="session_config_events", entity_key=event_id,
                preview=clean_str(d.get("message") or (content if isinstance(content, str) else None)),
            )

    def _on_system_message(
        self, d: Mapping[str, Any], ts: float | None, event_id: str, parent_id: str | None, agent_id: str
    ) -> None:
        content = d.get("content") if isinstance(d.get("content"), str) else ""
        blocks = d.get("contentBlocks") if isinstance(d.get("contentBlocks"), list) else None
        static_bytes = 0
        dynamic_bytes = 0
        if blocks:
            for blk in blocks:
                if not isinstance(blk, Mapping):
                    continue
                txt = blk.get("text") or blk.get("content") or ""
                b = len(txt.encode("utf-8", errors="replace")) if isinstance(txt, str) else 0
                if blk.get("isStatic"):
                    static_bytes += b
                else:
                    dynamic_bytes += b
            if not content:
                content = "\n".join(
                    str(b.get("text") or b.get("content") or "") for b in blocks if isinstance(b, Mapping)
                )

        if content:
            for path in loaded_files.candidate_files(self.git_root or ""):
                if (path, loaded_files.SYSTEM_PROMPT) not in self._loaded_files_seen:
                    if hit := loaded_files.in_system_prompt(content, path):
                        self._emit_loaded_file(path, loaded_files.SYSTEM_PROMPT, ts, agent_id,
                                               {"matched": hit[0], "total": hit[1]})

        text_bytes = len(content.encode("utf-8", errors="replace")) if content else (static_bytes + dynamic_bytes)
        blob_hash = self.sink.store_blob(content, content_kind="system_message", ts=ts) if content else None
        when = ts or self.last_activity_at or self.started_at
        if when is not None:
            self.sink.emit("session_messages", {
                "session_id": self.session_id,
                "message_key": f"sys:{event_id}",
                "ts": when,
                "tool": self.tool,
                "agent_id": agent_id or None,
                "window_id": self._active_window_by_agent.get(agent_id) or None,
                "interaction_id": clean_str(d.get("interactionId")),
                "role": "system",
                "source": "system.message",
                "text_bytes": text_bytes,
                "text": (redact_text(content)[:INLINE_TEXT_PREVIEW_MAX] if (content and self.sink.keep_text) else None),
                "blob_hash": blob_hash,
            })

            if blocks:
                self.sink.emit("cache_diagnostics", {
                    "session_id": self.session_id,
                    "event_id": event_id,
                    "ts": when,
                    "tool": self.tool,
                    "agent_id": agent_id or None,
                    "kind": "system_prompt_split",
                    "model": self.current_model,
                    "static_prefix_bytes": static_bytes,
                    "dynamic_suffix_bytes": dynamic_bytes,
                })

            # Extract context items from Copilot system prompt.
            if content:
                win = self._active_window_by_agent.get(agent_id, "")
                for item in context_items.copilot_system_prompt(content, self.git_root or ""):
                    if item.kind == context_items.RESET:
                        continue
                    self.sink.emit("session_context_items", {
                        "session_id": self.session_id,
                        "agent_id": agent_id,
                        "window_id": win,
                        "kind": item.kind,
                        "name": item.name[:300],
                        "ts": when,
                        "tool": self.tool,
                        "path": item.path or None,
                        "chars": item.chars,
                        "tokens": max(0, item.chars // 4),
                        "is_static": True,
                        "estimated": True,
                        "removed": item.removed,
                    })

    def _on_user_message(
        self,
        d: Mapping[str, Any],
        ts: float | None,
        event_id: str,
        parent_id: str | None,
        agent_id: str,
        originating_msg_id: str | None,
    ) -> None:
        content = d.get("content") if isinstance(d.get("content"), str) else ""
        transformed = d.get("transformedContent") if isinstance(d.get("transformedContent"), str) else ""
        text_bytes = len(content.encode("utf-8", errors="replace"))
        transformed_bytes = len(transformed.encode("utf-8", errors="replace")) if transformed else None
        is_autopilot = bool(d.get("isAutopilotContinuation"))
        parent_agent_task = clean_str(d.get("parentAgentTaskId"))
        if parent_agent_task and not self.parent_agent_task_id:
            self.parent_agent_task_id = parent_agent_task
        interaction_id = clean_str(d.get("interactionId")) or clean_str(d.get("turnId")) or event_id
        attachments_raw = d.get("attachments") if isinstance(d.get("attachments"), list) else None
        attachments = (
            [
                {k: a.get(k) for k in ("type", "path", "displayName", "name") if isinstance(a, Mapping) and k in a}
                for a in attachments_raw
            ]
            if attachments_raw
            else None
        )
        source = clean_str(d.get("source"))
        delivery = clean_str(d.get("delivery"))
        agent_mode = clean_str(d.get("agentMode")) or self.last_mode

        # Prompt-derived fallback title if no title exists yet.
        if not self.title and content and not agent_id and not is_autopilot and not parent_agent_task:
            self._set_title(content[:200], PROMPT)

        # Manage turn state cleanly: main user turns increment main_turn_counter; subagents keep their own active turn.
        turn = self._turns.get(interaction_id)
        if turn is None:
            if not agent_id:
                self._main_turn_counter += 1
                t_idx = self._main_turn_counter
            else:
                parent_turn = self._active_turn("")
                t_idx = parent_turn.turn_index if parent_turn else self._main_turn_counter
            turn = _TurnState(
                interaction_id=interaction_id,
                turn_index=t_idx,
                agent_id=agent_id,
                window_id=self._active_window_by_agent.get(agent_id, ""),
                ts=ts,
                ended_at=ts,
                origin=source,
                delivery_mode=delivery,
                is_autopilot_continuation=is_autopilot,
                agent_mode=agent_mode,
                permission_mode=self.current_permission_mode,
                prompt_bytes=text_bytes,
                transformed_prompt_bytes=transformed_bytes or 0,
                has_attachments=bool(attachments),
                attachment_count=len(attachments) if attachments else 0,
            )
            self._turns[interaction_id] = turn
        else:
            turn.prompt_bytes += text_bytes
            if transformed_bytes:
                turn.transformed_prompt_bytes += transformed_bytes
            if attachments:
                turn.has_attachments = True
                turn.attachment_count += len(attachments)
            if ts:
                turn.ended_at = max(turn.ended_at, ts) if turn.ended_at else ts
        self._active_turn_by_agent[agent_id] = turn

        blob_hash = self.sink.store_blob(content, content_kind="user_message", ts=ts) if content else None
        when = ts or self.last_activity_at or self.started_at
        if when is not None:
            self.sink.emit("session_messages", {
                "session_id": self.session_id,
                "message_key": f"usr:{event_id}",
                "ts": when,
                "tool": self.tool,
                "agent_id": agent_id or None,
                "window_id": turn.window_id or None,
                "interaction_id": interaction_id,
                "turn_index": turn.turn_index,
                "message_id": clean_str(d.get("messageId")),
                "originating_message_id": originating_msg_id,
                "role": "user",
                "source": source,
                "delivery_mode": delivery,
                "is_autopilot_continuation": is_autopilot,
                "parent_agent_task_id": parent_agent_task,
                "text_bytes": text_bytes,
                "transformed_bytes": transformed_bytes,
                "text": (redact_text(content)[:INLINE_TEXT_PREVIEW_MAX] if (content and self.sink.keep_text) else None),
                "blob_hash": blob_hash,
                "attachments": attachments,
                "causal_dependencies": bound_ext_value(d.get("causalDependencies")) if d.get("causalDependencies") else None,
            })
        self._emit_timeline(
            ts=ts, event_id=event_id, parent_event_id=parent_id,
            event_type="user.message", kind="message", agent_id=agent_id,
            interaction_id=interaction_id, turn_index=turn.turn_index,
            entity_table="session_messages", entity_key=f"usr:{event_id}",
            preview=content,
        )

    def _on_turn_start(
        self, d: Mapping[str, Any], ts: float | None, event_id: str, parent_id: str | None, agent_id: str
    ) -> None:
        interaction_id = clean_str(d.get("interactionId")) or clean_str(d.get("turnId")) or event_id
        turn = self._turns.get(interaction_id)
        if turn is None:
            if not agent_id:
                self._main_turn_counter += 1
                t_idx = self._main_turn_counter
            else:
                parent_turn = self._active_turn("")
                t_idx = parent_turn.turn_index if parent_turn else self._main_turn_counter
            turn = _TurnState(
                interaction_id=interaction_id,
                turn_index=t_idx,
                agent_id=agent_id,
                window_id=self._active_window_by_agent.get(agent_id, ""),
                ts=ts,
                ended_at=ts,
                agent_mode=clean_str(d.get("agentMode")) or self.last_mode,
                permission_mode=self.current_permission_mode,
            )
            self._turns[interaction_id] = turn
        else:
            if turn.ts is None:
                turn.ts = ts
            if am := clean_str(d.get("agentMode")):
                turn.agent_mode = am
            if self.current_permission_mode:
                turn.permission_mode = self.current_permission_mode
        self._active_turn_by_agent[agent_id] = turn
        if self.live_mode and ts is not None:
            self.sink.emit("live_inflight", {
                "session_id": self.session_id,
                "entity_kind": "turn",
                "entity_id": interaction_id,
                "tool": self.tool,
                "agent_id": agent_id or None,
                "started_at": ts,
                "updated_at": ts,
                "status": "running",
                "name": turn.agent_mode,
            })

    def _on_turn_end(
        self, d: Mapping[str, Any], ts: float | None, event_id: str, parent_id: str | None, agent_id: str
    ) -> None:
        interaction_id = clean_str(d.get("interactionId")) or clean_str(d.get("turnId"))
        turn = self._turns.get(interaction_id) if interaction_id else self._active_turn(agent_id)
        if turn is not None and ts is not None:
            turn.ended_at = max(turn.ended_at, ts) if turn.ended_at else ts

    def _on_assistant_message(
        self,
        d: Mapping[str, Any],
        ts: float | None,
        event_id: str,
        parent_id: str | None,
        agent_id: str,
        originating_msg_id: str | None,
        position: int,
    ) -> None:
        content = d.get("content") if isinstance(d.get("content"), str) else ""
        msg_id = clean_str(d.get("messageId")) or event_id
        api_call_id = clean_str(d.get("apiCallId")) or clean_str(d.get("providerCallId"))
        if api_call_id:
            self._current_api_call_by_agent[agent_id] = api_call_id
            self._message_id_by_api_id[api_call_id] = msg_id
        canon_model, raw_model = canonicalize_model(d.get("model") or d.get("responseModel") or self.current_model)
        if canon_model:
            self._note_model(raw_model or canon_model)

        turn = self._active_turn(agent_id)
        interaction_id = clean_str(d.get("interactionId")) or (turn.interaction_id if turn else None)
        turn_index = turn.turn_index if turn else None
        phase = clean_str(d.get("phase"))
        request_key = self._request_key_by_api_id.get(api_call_id) if api_call_id else None

        # Provider-aware reasoning unpacking (Fix Layout 14 Bug 6).
        reasoning = unpack_copilot_reasoning(d, model=canon_model or raw_model)
        if reasoning.blocks or reasoning.dropped_blocks:
            self.has_thinking_blocks = True
            when = ts or self.last_activity_at or self.started_at
            for blk in reasoning.blocks:
                blob_hash = (
                    self.sink.store_blob(blk.text, content_kind="thinking", ts=ts)
                    if blk.text
                    else None
                )
                t_key = stable_key(self.session_id, self.source_label, position, event_id, blk.block_index)
                if when is not None:
                    self.sink.emit("session_thinking", {
                        "session_id": self.session_id,
                        "thinking_key": t_key,
                        "ts": when,
                        "tool": self.tool,
                        "agent_id": agent_id or None,
                        "window_id": self._active_window_by_agent.get(agent_id) or None,
                        "interaction_id": interaction_id,
                        "turn_index": turn_index,
                        "request_key": request_key,
                        "api_call_id": api_call_id,
                        "message_id": msg_id,
                        "block_index": blk.block_index,
                        "model": canon_model,
                        "model_raw": raw_model,
                        "provider": blk.provider,
                        "block_kind": blk.block_kind,
                        "has_encrypted_content": blk.has_encrypted_content,
                        "encrypted_bytes": blk.encrypted_bytes if blk.encrypted_bytes else None,
                        "has_signature": blk.has_signature,
                        "opaque_id": blk.opaque_id,
                        "chars": blk.chars if blk.chars else None,
                        "text": (redact_text(blk.text)[:INLINE_THINKING_PREVIEW_MAX] if (blk.text and self.sink.keep_text) else None),
                        "blob_hash": blob_hash,
                        "duration_ms": blk.duration_ms,
                        "title": blk.title,
                    })
            if api_call_id:
                self._reasoning_by_api_id[api_call_id] = {
                    "thinking_provider": reasoning.provider,
                    "thinking_chars": reasoning.chars,
                    "thinking_visible_blocks": reasoning.visible_blocks,
                    "thinking_encrypted_only_blocks": reasoning.encrypted_only_blocks,
                    "thinking_has_signature": reasoning.has_signature,
                    "thinking_dropped_blocks": reasoning.dropped_blocks,
                }
            if turn is not None:
                turn.thinking_chars += reasoning.chars
                turn.thinking_visible_blocks += reasoning.visible_blocks
                turn.thinking_encrypted_only_blocks += reasoning.encrypted_only_blocks

        # Record toolRequest metadata so tool_invocations inherits intentionSummary/toolTitle/api_call_id.
        tool_reqs = d.get("toolRequests") if isinstance(d.get("toolRequests"), list) else []
        tool_req_ids: list[str] = []
        for tr in tool_reqs:
            if not isinstance(tr, Mapping):
                continue
            tcid = clean_str(tr.get("toolCallId"))
            if tcid:
                tool_req_ids.append(tcid)
                self._tool_meta_from_assistant[tcid] = {
                    "api_call_id": api_call_id,
                    "request_key": request_key,
                    "tool_title": clean_str(tr.get("toolTitle")),
                    "intention_summary": clean_str(tr.get("intentionSummary"), max_len=500),
                    "mcp_server": clean_str(tr.get("mcpServerName")) or "",
                    "fusion_id": self._active_fusion_id,
                    "fusion_phase_id": self._active_fusion_phase_id,
                }

        if content or tool_req_ids:
            text_bytes = len(content.encode("utf-8", errors="replace")) if content else 0
            blob_hash = self.sink.store_blob(content, content_kind="assistant_message", ts=ts) if content else None
            when = ts or self.last_activity_at or self.started_at
            if when is not None:
                self.sink.emit("session_messages", {
                    "session_id": self.session_id,
                    "message_key": f"asst:{msg_id}",
                    "ts": when,
                    "tool": self.tool,
                    "agent_id": agent_id or None,
                    "window_id": self._active_window_by_agent.get(agent_id) or None,
                    "interaction_id": interaction_id,
                    "turn_index": turn_index,
                    "request_key": request_key,
                    "api_call_id": api_call_id,
                    "message_id": msg_id,
                    "originating_message_id": originating_msg_id,
                    "role": "assistant",
                    "phase": phase,
                    "text_bytes": text_bytes,
                    "text": (redact_text(content)[:INLINE_TEXT_PREVIEW_MAX] if (content and self.sink.keep_text) else None),
                    "blob_hash": blob_hash,
                    "tool_request_ids": tool_req_ids or None,
                })
        self._emit_timeline(
            ts=ts, event_id=event_id, parent_event_id=parent_id,
            event_type="assistant.message", kind="message", phase=phase, agent_id=agent_id,
            interaction_id=interaction_id, turn_index=turn_index, api_call_id=api_call_id,
            name=canon_model, entity_table="session_messages", entity_key=f"asst:{msg_id}",
            preview=content,
        )

    def _on_usage_record(self, d: Mapping[str, Any], ts: float | None, event_id: str, agent_id: str) -> None:
        usage = d.get("usage") if isinstance(d.get("usage"), Mapping) else d
        if not isinstance(usage, Mapping):
            return
        self.has_usage_records = True

        # Fix Layout 14 Bug 1: coalesce usage.apiCallId ?? usage.accounting.usageId!
        accounting = usage.get("accounting") if isinstance(usage.get("accounting"), Mapping) else {}
        usage_id = clean_str(accounting.get("usageId"))
        usage_seq = clean_int(accounting.get("sequence"))
        api_call_id = clean_str(usage.get("apiCallId")) or usage_id
        service_request_id = clean_str(usage.get("serviceRequestId"))
        provider_call_id = clean_str(usage.get("providerCallId"))
        logical_request_id = clean_str(usage.get("logicalRequestId"))

        request_key = api_call_id or service_request_id or provider_call_id or event_id
        if request_key in self._seen_usage_keys:
            return
        self._seen_usage_keys.add(request_key)
        if api_call_id:
            self._request_key_by_api_id[api_call_id] = request_key
            self._current_api_call_by_agent[agent_id] = api_call_id

        canon_model, raw_model = canonicalize_model(
            usage.get("responseModel") or usage.get("model") or self.current_model
        )
        if canon_model:
            self._note_model(raw_model or canon_model)
        req_model, _ = canonicalize_model(usage.get("requestedModel") or usage.get("model"))
        resp_model, _ = canonicalize_model(usage.get("responseModel"))

        provider_obj = usage.get("provider") if isinstance(usage.get("provider"), Mapping) else {}
        provider_id = clean_str(provider_obj.get("id") or usage.get("providerId"))
        provider_kind = clean_str(provider_obj.get("kind"))

        # Copilot inputTokens INCLUDES cacheReadTokens + cacheWriteTokens -> normalize to disjoint input_tokens!
        raw_in = clean_int(usage.get("inputTokens")) or 0
        cache_read = clean_int(usage.get("cacheReadTokens")) or 0
        cache_write = clean_int(usage.get("cacheWriteTokens") or usage.get("cacheCreationInputTokens")) or 0
        cache_write_1h = clean_int(usage.get("cacheWrite1hTokens")) or 0
        out_tok = clean_int(usage.get("outputTokens")) or 0
        thinking_tok = clean_int(usage.get("reasoningTokens"))
        uncached_in = max(0, raw_in - cache_read - cache_write)

        cache_reported = usage.get("cacheDetailsReported")
        if cache_reported is None:
            cache_reported = True
        else:
            cache_reported = bool(cache_reported)
        if cache_reported and (cache_read > 0 or cache_write > 0 or raw_in > 0):
            self.has_cache_split = True

        copilot_usage = usage.get("copilotUsage") if isinstance(usage.get("copilotUsage"), Mapping) else {}
        nano_aiu = clean_int(copilot_usage.get("totalNanoAiu"))
        if nano_aiu is not None:
            self.has_credits = True
        prem_mult = clean_float(usage.get("cost"))
        if prem_mult is not None:
            self.has_credits = True
        token_pricing = copilot_usage.get("tokenDetails") if isinstance(copilot_usage.get("tokenDetails"), list) else None

        speed = clean_str(usage.get("speed"))
        inference_geo = clean_str(usage.get("inferenceGeo"))
        billed = clean_float(usage.get("billedCostUsd") or usage.get("costUsd"))
        est_usd, priced = estimate_request_cost(
            canon_model,
            uncached_in,
            out_tok,
            cache_read,
            cache_write,
            cache_write_1h,
            ts=ts,
            speed=speed or "",
            inference_geo=inference_geo or "",
            cache_details_reported=cache_reported,
        )
        if billed is not None:
            self.billed_cost_usd += billed
            self.has_billed_usd = True
        if priced and est_usd is not None:
            self.estimated_list_usd += est_usd
            self.priced_requests += 1
        else:
            self.unpriced_requests += 1
            if canon_model:
                self.unpriced_models.add(canon_model)

        dur_ms = clean_float(usage.get("duration") if usage.get("duration") is not None else usage.get("durationMs"))
        ttft_ms = clean_float(usage.get("timeToFirstTokenMs") if usage.get("timeToFirstTokenMs") is not None else usage.get("ttftMs"))
        output_ttft_ms = clean_float(usage.get("outputTtftMs"))
        itl_ms = clean_float(usage.get("interTokenLatencyMs"))
        if dur_ms is not None or ttft_ms is not None:
            self.has_timings = True

        # Attribute cleanly to turn & agent (Fix Layout 14 Bugs 8 & 9).
        turn = self._active_turn(agent_id)
        main_turn = self._active_turn("")
        interaction_id = clean_str(usage.get("interactionId")) or (turn.interaction_id if turn else None)
        turn_index = turn.turn_index if turn else (main_turn.turn_index if main_turn else None)

        if not agent_id and turn is not None:
            turn.own_request_count += 1
            turn.input_tokens += uncached_in
            turn.output_tokens += out_tok
            turn.cache_read_tokens += cache_read
            turn.cache_creation_tokens += cache_write
            turn.thinking_tokens += thinking_tok or 0
            turn.nano_aiu += nano_aiu or 0
            if billed is not None:
                turn.billed_cost_usd += billed
                turn.has_billed = True
            if est_usd is not None:
                turn.estimated_list_usd += est_usd
                turn.has_estimated = True
            if ts:
                turn.ended_at = max(turn.ended_at, ts) if turn.ended_at else ts
        elif agent_id:
            self.has_subagent_usage = True
            ag = self._get_or_create_agent(agent_id, ts)
            ag.request_count += 1
            ag.input_tokens += uncached_in
            ag.output_tokens += out_tok
            ag.cache_read_tokens += cache_read
            ag.cache_creation_tokens += cache_write
            ag.thinking_tokens += thinking_tok or 0
            ag.nano_aiu += nano_aiu or 0
            if billed is not None:
                ag.billed_cost_usd += billed
                ag.has_billed = True
            if est_usd is not None:
                ag.estimated_list_usd += est_usd
                ag.has_estimated = True
            if canon_model:
                ag.model = canon_model
                ag.model_raw = raw_model
                ag.first_dispatched_model = ag.first_dispatched_model or canon_model
            if main_turn is not None:
                main_turn.subagent_request_count += 1

        self.request_count += 1
        self.input_tokens += uncached_in
        self.output_tokens += out_tok
        self.cache_read_tokens += cache_read
        self.cache_creation_tokens += cache_write
        self.thinking_tokens += thinking_tok or 0
        self.nano_aiu += nano_aiu or 0
        if canon_model:
            self._add_model_summary(
                canon_model,
                requests=1,
                input_tokens=uncached_in,
                output_tokens=out_tok,
                cache_read_tokens=cache_read,
                cache_creation_tokens=cache_write,
                thinking_tokens=thinking_tok or 0,
                nano_aiu=nano_aiu or 0,
                estimated_list_usd=est_usd,
            )

        ext = sweep_keys(
            usage,
            _USAGE_KNOWN_KEYS,
            observer=self.observer,
            tool=self.tool,
            cli_version=self.cli_version or "",
            source_kind=self.source_label,
            entity_type="session.usage_record",
            ts=ts,
        ) or {}
        ext.update({k: bound_ext_value(usage[k]) for k in _USAGE_EXT_KEYS if k in usage})
        reasons = usage.get("thinkingDroppedReasons")
        when = ts or self.last_activity_at or self.started_at
        if when is None:
            return
        self._requests_by_key[request_key] = {
            "session_id": self.session_id,
            "request_key": request_key,
            "ts": when,
            "tool": self.tool,
            "source": "usage_record",
            "agent_id": agent_id or None,
            "window_id": self._active_window_by_agent.get(agent_id) or None,
            "interaction_id": interaction_id,
            "turn_index": turn_index,
            "api_call_id": api_call_id,
            "usage_sequence": usage_seq,
            "service_request_id": service_request_id,
            "provider_call_id": provider_call_id,
            "logical_request_id": logical_request_id,
            "message_id": clean_str(usage.get("messageId")) or (self._message_id_by_api_id.get(api_call_id) if api_call_id else None),
            "fusion_id": clean_str(usage.get("fusionId")) or self._active_fusion_id,
            "fusion_phase_id": clean_str(usage.get("fusionPhaseId")) or self._active_fusion_phase_id,
            "workflow_run_id": clean_str(usage.get("workflowRunId")),
            "initiator": clean_str(usage.get("initiator")),
            "interaction_type": clean_str(usage.get("interactionType")),
            "attempt_index": clean_int(usage.get("attemptIndex")),
            "retry_index": clean_int(usage.get("retryIndex")),
            "model": canon_model,
            "model_raw": raw_model,
            "requested_model": req_model,
            "response_model": resp_model,
            "provider_id": provider_id,
            "provider_kind": provider_kind,
            "api_endpoint": clean_str(usage.get("apiEndpoint")),
            "transport": clean_str(usage.get("transport")),
            "inference_gateway": clean_str(usage.get("inferenceGateway")),
            "frontier_source": clean_str(usage.get("frontierSource")),
            "is_auto": usage.get("isAuto") if isinstance(usage.get("isAuto"), bool) else None,
            "is_byok": usage.get("isByok") if isinstance(usage.get("isByok"), bool) else None,
            "after_resume": usage.get("afterResume") if isinstance(usage.get("afterResume"), bool) else None,
            "rte": usage.get("rte") if isinstance(usage.get("rte"), bool) else None,
            "effort": clean_str(usage.get("reasoningEffort")) or self.current_effort,
            "reasoning_summary_mode": clean_str(usage.get("reasoningSummary")),
            "context_tier": clean_str(usage.get("contextTier")) or self.initial_context_tier,
            "input_tokens": uncached_in,
            "output_tokens": out_tok,
            "cache_read_tokens": cache_read,
            "cache_creation_tokens": cache_write,
            "cache_creation_1h_tokens": cache_write_1h if cache_write_1h else None,
            "thinking_tokens": thinking_tok,
            "tool_tokens": clean_int(usage.get("toolTokenCount")),
            "max_prompt_tokens": clean_int(usage.get("maxPromptTokens")),
            "cache_details_reported": cache_reported,
            "cache_ttl_seconds": clean_int(usage.get("cacheTtlSeconds")),
            "cache_policy_ttl_seconds": clean_int(usage.get("cachePolicyTtlSeconds")),
            "cache_expires_at": valid_ts(usage.get("cacheExpiresAt")),
            "nano_aiu": nano_aiu,
            "premium_multiplier": prem_mult,
            "ai_credits_status": clean_str(usage.get("aiCreditsStatus")),
            "billed_cost_usd": billed,
            "estimated_list_usd": est_usd,
            "token_pricing": token_pricing,
            "duration_ms": dur_ms,
            "ttft_ms": ttft_ms,
            "output_ttft_ms": output_ttft_ms,
            "inter_token_latency_ms": itl_ms,
            "request_body_bytes": clean_int(usage.get("requestBodyBytes")),
            "request_body_wire_bytes": clean_int(usage.get("requestBodyWireBytes")),
            "request_body_encoding": clean_str(usage.get("requestBodyEncoding")),
            "thinking_dropped_blocks": clean_int(usage.get("thinkingDroppedBlocks")),
            "thinking_dropped_reasons": (
                [bound_ext_value(reason) for reason in reasons[:64]] if isinstance(reasons, list)
                else bound_ext_value(reasons) if isinstance(reasons, Mapping) else None
            ),
            "websocket_fallback_reason": clean_str(usage.get("websocketFallbackReason")),
            "websocket_fallback_error_kind": clean_str(usage.get("websocketFallbackErrorKind")),
            "websocket_fallback_after_ms": clean_float(usage.get("websocketFallbackAfterMs")),
            "websocket_fallback_status_code": clean_http_status(usage.get("websocketFallbackStatusCode")),
            "parent_tool_call_id": clean_str(usage.get("parentToolCallId")),
            "max_output_tokens": clean_int(usage.get("maxOutputTokens")),
            "available_tools": clean_int(usage.get("availableToolCount")),
            "num_tool_calls": clean_int(usage.get("numToolCalls")),
            "custom_tool_call_count": clean_int(usage.get("customToolCallCount")),
            "orphan_tool_call_count": clean_int(usage.get("orphanToolCallCount")),
            "unmatched_tool_result_count": clean_int(usage.get("unmatchedToolResultCount")),
            "tool_counts": usage.get("toolCounts") if isinstance(usage.get("toolCounts"), Mapping) else None,
            "server_tools": usage.get("serverTools") if isinstance(usage.get("serverTools"), (Mapping, list)) else None,
            "content_filter_triggered": (
                usage.get("contentFilterTriggered") if isinstance(usage.get("contentFilterTriggered"), bool) else None
            ),
            "finish_reason": clean_str(usage.get("finishReason")),
            "is_error": False,
            "speed": speed,
            "inference_geo": inference_geo,
            "ext": ext or None,
        }

    def _on_usage_checkpoint(self, d: Mapping[str, Any], ts: float | None, event_id: str, agent_id: str) -> None:
        if (prem := clean_float(d.get("totalPremiumRequests"))) is not None:
            self.premium_requests = max(self.premium_requests, prem) if self.has_premium_requests else prem
            self.has_premium_requests = True
        when = ts or self.last_activity_at or self.started_at
        if when is None:
            return
        self.sink.emit("cache_diagnostics", {
            "session_id": self.session_id,
            "event_id": event_id,
            "ts": when,
            "tool": self.tool,
            "agent_id": agent_id or None,
            "kind": "usage_checkpoint",
            "model": self.current_model,
            "break_state": bound_ext_value(d.get("promptCacheBreakState")) if d.get("promptCacheBreakState") else None,
            "model_cache_state": bound_ext_value(d.get("modelCacheState")) if d.get("modelCacheState") else None,
            "cumulative_nano_aiu": clean_int(d.get("totalNanoAiu")),
            "cumulative_premium_requests": clean_float(d.get("totalPremiumRequests")),
        })

    def _on_tool_start(
        self, etype: str, d: Mapping[str, Any], ts: float | None, event_id: str, parent_id: str | None, agent_id: str
    ) -> None:
        tcid = clean_str(d.get("toolCallId")) or clean_str(d.get("requestId")) or event_id
        tool_name = clean_str(d.get("toolName")) or "unknown"
        meta = self._tool_meta_from_assistant.get(tcid, {})
        mcp_srv, mcp_tl = split_mcp(
            tool_name,
            server=clean_str(d.get("mcpServerName")) or meta.get("mcp_server") or "",
            tool=clean_str(d.get("mcpToolName")) or "",
        )
        turn = self._active_turn(agent_id)
        api_call_id = meta.get("api_call_id") or self._current_api_call_by_agent.get(agent_id)
        req_key = meta.get("request_key") or (self._request_key_by_api_id.get(api_call_id) if api_call_id else None)
        self._pending_tools[tcid] = _PendingTool(
            tool_call_id=tcid,
            ts=ts,
            agent_id=agent_id,
            window_id=self._active_window_by_agent.get(agent_id, ""),
            interaction_id=clean_str(d.get("interactionId")) or (turn.interaction_id if turn else None),
            turn_index=turn.turn_index if turn else None,
            api_call_id=api_call_id,
            request_key=req_key,
            fusion_id=meta.get("fusion_id") or self._active_fusion_id,
            fusion_phase_id=meta.get("fusion_phase_id") or self._active_fusion_phase_id,
            tool_name=tool_name,
            tool_title=clean_str(d.get("toolTitle")) or meta.get("tool_title"),
            intention_summary=meta.get("intention_summary"),
            mcp_server=mcp_srv,
            mcp_tool=mcp_tl,
            mcp_config_source=clean_str(d.get("mcpConfigSource")),
            mcp_transport=clean_str(d.get("mcpTransport")),
            arguments=d.get("arguments"),
            is_external=(etype == "external_tool.requested"),
            is_user_requested=(etype == "tool.user_requested"),
        )
        if self.live_mode and ts is not None:
            self.sink.emit("live_inflight", {
                "session_id": self.session_id,
                "entity_kind": "tool_call",
                "entity_id": tcid,
                "tool": self.tool,
                "agent_id": agent_id or None,
                "started_at": ts,
                "updated_at": ts,
                "status": "running",
                "name": tool_name,
            })

    def _on_tool_complete(
        self, etype: str, d: Mapping[str, Any], ts: float | None, event_id: str, parent_id: str | None, agent_id: str
    ) -> None:
        tcid = clean_str(d.get("toolCallId")) or clean_str(d.get("requestId")) or event_id
        pending = self._pending_tools.pop(tcid, None)
        if pending is None:
            meta = self._tool_meta_from_assistant.get(tcid, {})
            tool_name = clean_str(d.get("toolName")) or "unknown"
            mcp_srv, mcp_tl = split_mcp(tool_name, server=meta.get("mcp_server") or "")
            turn = self._active_turn(agent_id)
            pending = _PendingTool(
                tool_call_id=tcid, ts=ts, agent_id=agent_id,
                window_id=self._active_window_by_agent.get(agent_id, ""),
                interaction_id=clean_str(d.get("interactionId")) or (turn.interaction_id if turn else None),
                turn_index=turn.turn_index if turn else None,
                api_call_id=meta.get("api_call_id") or self._current_api_call_by_agent.get(agent_id),
                request_key=meta.get("request_key"),
                fusion_id=meta.get("fusion_id") or self._active_fusion_id,
                fusion_phase_id=meta.get("fusion_phase_id") or self._active_fusion_phase_id,
                tool_name=tool_name,
                tool_title=meta.get("tool_title"),
                intention_summary=meta.get("intention_summary"),
                mcp_server=mcp_srv, mcp_tool=mcp_tl,
                mcp_config_source=None, mcp_transport=None, arguments=None,
                is_external=(etype == "external_tool.completed"),
            )
        self._emit_completed_tool(pending, d, ts, event_id, parent_id)

    def _emit_completed_tool(
        self,
        p: _PendingTool,
        d: Mapping[str, Any],
        completed_ts: float | None,
        event_id: str,
        parent_id: str | None,
    ) -> None:
        start_ts = p.ts or completed_ts or self.last_activity_at or self.started_at
        if start_ts is None:
            return
        dur_ms = (completed_ts - p.ts) * 1000.0 if (p.ts and completed_ts and completed_ts >= p.ts) else None
        args = p.arguments if isinstance(p.arguments, Mapping) else {}
        desc = describe_call(p.tool_name, args, keep_text=self.sink.keep_text, server_hint=p.mcp_server)
        cat = classify_tool_category(p.tool_name, p.mcp_server)

        cmd_text = command_of(args)
        is_test, test_label = detect_test_command(cmd_text)
        lname = p.tool_name.lower()
        is_edit = (
            lname in _WRITE_TOOL_NAMES
            or (lname == "str_replace_editor" and str(args.get("command") or "") in _EDITOR_WRITE_CMDS)
            or bool(d.get("fileEdits"))
        )

        # Result text extraction & exit code
        res = d.get("result")
        result_text = ""
        if isinstance(res, Mapping):
            result_text = str(res.get("detailedContent") or res.get("content") or "")
        elif isinstance(res, str):
            result_text = res

        err = d.get("error") if isinstance(d.get("error"), Mapping) else {}
        is_error = d.get("success") is False or bool(err)
        error_code = clean_str(err.get("code"))
        error_summary = clean_str(err.get("message"), max_len=500)
        error_remediation = clean_str(err.get("remediation"), max_len=500)

        shell_exec = d.get("shellExecution") if isinstance(d.get("shellExecution"), Mapping) else {}
        telemetry = d.get("toolTelemetry") if isinstance(d.get("toolTelemetry"), Mapping) else {}
        t_metrics = telemetry.get("metrics") if isinstance(telemetry.get("metrics"), Mapping) else None
        t_props = telemetry.get("properties") if isinstance(telemetry.get("properties"), Mapping) else None

        exit_code = clean_int(shell_exec.get("exitCode"))
        if exit_code is None and t_metrics is not None:
            exit_code = clean_int(t_metrics.get("exit_code") or t_metrics.get("exitCode"))
        if exit_code is None and result_text:
            if m := _EXIT_CODE_RE.search(result_text[-400:]):
                exit_code = int(m.group(1))

        confirm_wait_ms = self._permission_wait_by_tool_call.get(p.tool_call_id)
        confirm = self._permission_decision_by_tool_call.get(p.tool_call_id)
        arg_names = sorted(str(k) for k in args.keys()) if args else None

        self.tool_call_count += 1
        if p.agent_id:
            ag = self._get_or_create_agent(p.agent_id, completed_ts or start_ts)
            ag.tool_call_count += 1
        if p.interaction_id and p.interaction_id in self._turns:
            turn = self._turns[p.interaction_id]
            turn.tool_call_count += 1
            if is_error:
                turn.error_count += 1
            if completed_ts:
                turn.ended_at = max(turn.ended_at, completed_ts) if turn.ended_at else completed_ts
        if is_error:
            self.error_count += 1

        req_key = p.request_key or (self._request_key_by_api_id.get(p.api_call_id) if p.api_call_id else None)
        self.sink.emit("tool_invocations", {
            "session_id": self.session_id,
            "tool_call_id": p.tool_call_id,
            "ts": start_ts,
            "completed_at": completed_ts,
            "duration_ms": dur_ms,
            "confirm_wait_ms": confirm_wait_ms,
            "tool": self.tool,
            "source": "transcript",
            "agent_id": p.agent_id or None,
            "window_id": p.window_id or None,
            "interaction_id": p.interaction_id,
            "turn_index": p.turn_index,
            "request_key": req_key,
            "api_call_id": p.api_call_id,
            "fusion_id": p.fusion_id,
            "fusion_phase_id": p.fusion_phase_id,
            "tool_name": p.tool_name,
            "tool_title": p.tool_title,
            "intention_summary": p.intention_summary,
            "category": cat,
            "detail_kind": desc.get("target_kind") or None,
            "detail": desc.get("command_sub") or desc.get("target") or None,
            "mcp_server": p.mcp_server or None,
            "mcp_tool": p.mcp_tool or None,
            "mcp_config_source": p.mcp_config_source,
            "mcp_transport": p.mcp_transport,
            "target_kind": desc.get("target_kind") or None,
            "target": desc.get("target") or None,
            "command_name": desc.get("command_name") or None,
            "command_sub": desc.get("command_sub") or None,
            "command_chain": desc.get("command_chain") or None,
            "url_host": desc.get("url_host") or None,
            "search_path": desc.get("search_path") or None,
            "arg_names": arg_names,
            "read_offset": desc.get("read_offset"),
            "read_limit": desc.get("read_limit"),
            "input_bytes": byte_size(p.arguments),
            "output_bytes": byte_size(result_text) if result_text else None,
            "is_error": is_error,
            "exit_code": exit_code,
            "is_test_run": is_test,
            "test_label": test_label,
            "is_edit": is_edit,
            "is_external": p.is_external,
            "is_user_requested": p.is_user_requested,
            "sandboxed": d.get("sandboxed") if isinstance(d.get("sandboxed"), bool) else None,
            "interrupted": bool(d.get("interrupted")) if "interrupted" in d else None,
            "confirm": confirm,
            "error_code": error_code,
            "error_summary": (redact_text(error_summary)[:500] if (error_summary and self.sink.keep_text) else None),
            "error_remediation": error_remediation,
            "telemetry_metrics": dict(t_metrics) if t_metrics else None,
            "telemetry_properties": dict(t_props) if t_props else None,
        })

        # Emit tool_io_text + content_blobs when text is kept and input or result exists.
        if self.sink.keep_text and (args or result_text):
            self.has_tool_io = True
            in_stored = stored_input(args, True)
            in_blob = (
                self.sink.store_blob(json.dumps(args, ensure_ascii=False, default=str), content_kind="tool_input", ts=start_ts)
                if args and (byte_size(args) or 0) > 2000
                else None
            )
            res_blob = (
                self.sink.store_blob(result_text, content_kind="tool_result", ts=completed_ts or start_ts)
                if result_text and len(result_text) > INLINE_RESULT_PREVIEW_MAX
                else None
            )
            self.sink.emit("tool_io_text", {
                "session_id": self.session_id,
                "tool_call_id": p.tool_call_id,
                "ts": start_ts,
                "agent_id": p.agent_id or None,
                "tool_name": p.tool_name,
                "input": in_stored or None,
                "result_preview": redact_text(result_text[:INLINE_RESULT_PREVIEW_MAX]) if result_text else None,
                "input_blob_hash": in_blob,
                "result_blob_hash": res_blob,
            })

        # Fix Layout 14 Bug 10: record file_events preserving agent_id on BOTH reads and writes!
        self._record_tool_file_events(p, args, d, completed_ts or start_ts, is_error)

        # Detect git commit SHAs in shell results.
        if not is_error and result_text and cat == "shell" and "git" in cmd_text.lower() and "commit" in cmd_text.lower():
            for m in _GIT_COMMIT_SHA_RE.finditer(result_text):
                sha = m.group(1)
                subj = m.group(2).strip()[:200]
                self.commit_refs.add(sha)
                self.sink.emit("session_commits", {
                    "session_id": self.session_id,
                    "sha": sha,
                    "ts": completed_ts or start_ts,
                    "tool": self.tool,
                    "agent_id": p.agent_id or None,
                    "interaction_id": p.interaction_id,
                    "tool_call_id": p.tool_call_id,
                    "basis": "stdout",
                    "subject": subj or None,
                })

        self._emit_timeline(
            ts=completed_ts or start_ts, event_id=event_id, parent_event_id=parent_id,
            event_type="tool.execution_complete", kind="tool", agent_id=p.agent_id,
            interaction_id=p.interaction_id, turn_index=p.turn_index,
            api_call_id=p.api_call_id, tool_call_id=p.tool_call_id,
            entity_table="tool_invocations", entity_key=p.tool_call_id,
            name=p.tool_name, status="error" if is_error else "ok", duration_ms=dur_ms,
        )

        if not is_error and args:
            if tr := self.todo_tracker.record_tool_call(
                p.tool_name,
                args,
                ts=completed_ts or start_ts,
                tool_call_id=p.tool_call_id,
                agent_id=p.agent_id,
                turn_index=p.turn_index,
                keep_text=self.sink.keep_text,
            ):
                self._emit_timeline(
                    ts=completed_ts or start_ts, event_id=f"{event_id}:todo", parent_event_id=parent_id,
                    event_type="todo.update", kind="todo", agent_id=p.agent_id,
                    interaction_id=p.interaction_id, turn_index=p.turn_index,
                    api_call_id=p.api_call_id, tool_call_id=p.tool_call_id,
                    entity_table="session_digests", entity_key="todos",
                    name=tr["summary"], status=tr.get("status"),
                    preview=tr["summary"],
                )

    def _record_tool_file_events(
        self, p: _PendingTool, args: Mapping[str, Any], d: Mapping[str, Any], ts: float, is_error: bool
    ) -> None:
        if is_error:
            return
        lname = p.tool_name.lower()
        target_path = None
        for k in _PATH_ARG_KEYS:
            val = args.get(k)
            if isinstance(val, str) and val:
                target_path = decode_file_uri(val) if val.startswith("file:") else val
                break

        # 1. File reads (all read tools, preserving p.agent_id!)
        if lname in _READ_TOOL_NAMES or (lname == "str_replace_editor" and args.get("command") == "view"):
            if target_path:
                self._emit_file_event(
                    ts=ts, agent_id=p.agent_id, interaction_id=p.interaction_id, turn_index=p.turn_index,
                    tool_call_id=p.tool_call_id, tool_name=p.tool_name, action="read",
                    path=absolute_path(target_path, self.cwd or ""),
                    source="transcript",
                )
            return

        default_action = "create" if lname in {"create", "create_file"} or args.get("command") == "create" else "edit"
        target = absolute_path(target_path, self.cwd or "") if target_path else None
        patch_text = args.get("input") or args.get("patch")
        patch_files = apply_patch_files(patch_text) if lname == "apply_patch" and isinstance(patch_text, str) else []
        patches = {}
        for path, added, removed in patch_files:
            full = absolute_path(path, self.cwd or "")
            key = project_key(full)
            if key in patches:
                added += patches[key][1]
                removed += patches[key][2]
            patches[key] = (full, added, removed)

        # A completion identifies the edited files, but may leave both counts to the tool input.
        edits = [(edit, absolute_path(decode_file_uri(path), self.cwd or ""))
                 for edit in d.get("fileEdits") or () if isinstance(edit, Mapping)
                 if (path := clean_str(edit.get("path") or edit.get("filePath")))]
        for edit, full in edits:
            action = clean_str(edit.get("action")) or default_action
            patch = patches.pop(project_key(full), None)
            if patch is None and len(edits) == 1 and len(patches) == 1:
                # With no recorded cwd, the patch may be relative and the completion absolute.
                _, patch = patches.popitem()
            la = clean_int(edit.get("linesAdded"))
            lr = clean_int(edit.get("linesRemoved"))
            if la is None and lr is None:
                if patch is not None:
                    _, la, lr = patch
                elif len(edits) == 1 or project_key(full) == project_key(target):
                    la, lr = _edit_counts(args, "create" if default_action == "create" else action)
            self._emit_file_event(
                ts=ts, agent_id=p.agent_id, interaction_id=p.interaction_id, turn_index=p.turn_index,
                tool_call_id=p.tool_call_id, tool_name=p.tool_name, action=action,
                path=full, lines_added=la, lines_removed=lr, source="transcript",
            )

        for full, added, removed in patches.values():
            self._emit_file_event(
                ts=ts, agent_id=p.agent_id, interaction_id=p.interaction_id, turn_index=p.turn_index,
                tool_call_id=p.tool_call_id, tool_name=p.tool_name, action="edit",
                path=full, lines_added=added, lines_removed=removed, source="transcript",
            )

        if not edits and not patches and target and (
            lname in _WRITE_TOOL_NAMES
            or (lname == "str_replace_editor" and str(args.get("command") or "") in _EDITOR_WRITE_CMDS)
        ):
            la, lr = _edit_counts(args, default_action)
            self._emit_file_event(
                ts=ts, agent_id=p.agent_id, interaction_id=p.interaction_id, turn_index=p.turn_index,
                tool_call_id=p.tool_call_id, tool_name=p.tool_name, action=default_action,
                path=target, lines_added=la, lines_removed=lr, source="transcript",
            )

    def _emit_file_event(
        self,
        *,
        ts: float,
        agent_id: str,
        interaction_id: str | None,
        turn_index: int | None,
        tool_call_id: str | None,
        tool_name: str | None,
        action: str,
        path: str,
        lines_added: int | None = None,
        lines_removed: int | None = None,
        before_blob_hash: str | None = None,
        after_blob_hash: str | None = None,
        before_bytes: int | None = None,
        after_bytes: int | None = None,
        before_source: str | None = None,
        after_source: str | None = None,
        mechanism: str | None = None,
        actor: str | None = None,
        detail: dict[str, Any] | None = None,
        source: str = "transcript",
        snapshot_id: str | None = None,
    ) -> None:
        key = (stable_key(self.session_id, tool_call_id, action, path) if tool_call_id else
               stable_key(self.session_id, source, snapshot_id, action, path))
        if action in ("edit", "create", "write", "delete"):
            self.changed_files.add(path)
            if lines_added is not None:
                self.lines_added += lines_added
                self.has_file_diffs = True
            if lines_removed is not None:
                self.lines_removed += lines_removed
                self.has_file_diffs = True
            if interaction_id and interaction_id in self._turns:
                self._turns[interaction_id].files_changed += 1
        self.sink.emit("file_events", {
            "session_id": self.session_id,
            "file_event_key": key,
            "ts": ts,
            "tool": self.tool,
            "agent_id": agent_id or None,
            "interaction_id": interaction_id,
            "turn_index": turn_index,
            "tool_call_id": tool_call_id,
            "tool_name": tool_name,
            "action": action,
            "path": path,
            "mechanism": mechanism,
            "actor": actor,
            "lines_added": lines_added,
            "lines_removed": lines_removed,
            "before_blob_hash": before_blob_hash,
            "after_blob_hash": after_blob_hash,
            "before_bytes": before_bytes,
            "after_bytes": after_bytes,
            "before_source": before_source,
            "after_source": after_source,
            "detail": detail,
            "source": source,
        })

    def _on_permission_requested(
        self, d: Mapping[str, Any], ts: float | None, event_id: str, parent_id: str | None, agent_id: str
    ) -> None:
        self.has_permissions = True
        req_id = clean_str(d.get("requestId")) or event_id
        preq = d.get("permissionRequest") if isinstance(d.get("permissionRequest"), Mapping) else {}
        assist = d.get("assistedApprovalAssessment") if isinstance(d.get("assistedApprovalAssessment"), Mapping) else {}
        turn = self._active_turn(agent_id)
        self._pending_permissions[req_id] = {
            "request_id": req_id,
            "ts": ts,
            "agent_id": agent_id,
            "interaction_id": turn.interaction_id if turn else None,
            "turn_index": turn.turn_index if turn else None,
            "tool_call_id": clean_str(d.get("toolCallId") or preq.get("toolCallId")),
            "agent_mode": clean_str(d.get("agentMode")) or self.last_mode,
            "permission_mode": clean_str(d.get("permissionMode")) or self.current_permission_mode,
            "kind": clean_str(preq.get("kind") or d.get("kind")),
            "intention": clean_str(preq.get("intention"), max_len=500),
            "assisted_approval_status": clean_str(assist.get("status") or assist.get("decision")),
            "assisted_approval_reason": clean_str(assist.get("reason"), max_len=500),
            "request_sandbox_bypass": preq.get("requestSandboxBypass") if isinstance(preq.get("requestSandboxBypass"), bool) else None,
            "sandbox_bypass_reason": clean_str(preq.get("sandboxBypassReason"), max_len=500),
            "sandbox_path_grant": bound_ext_value(preq.get("sandboxPathGrant")) if preq.get("sandboxPathGrant") else None,
            "has_write_redirection": preq.get("hasWriteRedirection") if isinstance(preq.get("hasWriteRedirection"), bool) else None,
            "commands": bound_ext_value(preq.get("commands")) if preq.get("commands") else None,
            "possible_paths": bound_ext_value(preq.get("possiblePaths")) if preq.get("possiblePaths") else None,
            "possible_urls": bound_ext_value(preq.get("possibleUrls")) if preq.get("possibleUrls") else None,
        }

    def _on_permission_completed(
        self, d: Mapping[str, Any], ts: float | None, event_id: str, parent_id: str | None, agent_id: str
    ) -> None:
        self.has_permissions = True
        req_id = clean_str(d.get("requestId")) or event_id
        pending = self._pending_permissions.pop(req_id, None) or {"request_id": req_id, "ts": ts, "agent_id": agent_id}
        start_ts = pending.get("ts") or ts or self.last_activity_at or self.started_at
        if start_ts is None:
            return
        wait_ms = (ts - pending["ts"]) * 1000.0 if (pending.get("ts") and ts and ts >= pending["ts"]) else None
        result = d.get("result")
        decision = None
        if isinstance(result, Mapping):
            decision = clean_str(result.get("kind") or result.get("decision"))
        elif isinstance(result, str):
            decision = clean_str(result)
        tcid = clean_str(d.get("toolCallId")) or pending.get("tool_call_id")
        if tcid:
            if wait_ms is not None:
                self._permission_wait_by_tool_call[tcid] = wait_ms
            if decision:
                self._permission_decision_by_tool_call[tcid] = decision
        self.sink.emit("permission_events", {
            "session_id": self.session_id,
            "request_id": req_id,
            "ts": start_ts,
            "completed_at": ts,
            "wait_ms": wait_ms,
            "tool": self.tool,
            "agent_id": pending.get("agent_id") or None,
            "interaction_id": pending.get("interaction_id"),
            "turn_index": pending.get("turn_index"),
            "tool_call_id": tcid,
            "agent_mode": pending.get("agent_mode"),
            "permission_mode": pending.get("permission_mode"),
            "kind": pending.get("kind"),
            "decision": decision,
            "decision_source": clean_str(d.get("decisionSource")),
            "intention": pending.get("intention"),
            "assisted_approval_status": pending.get("assisted_approval_status"),
            "assisted_approval_reason": pending.get("assisted_approval_reason"),
            "request_sandbox_bypass": pending.get("request_sandbox_bypass"),
            "sandbox_bypass_reason": pending.get("sandbox_bypass_reason"),
            "sandbox_path_grant": pending.get("sandbox_path_grant"),
            "has_write_redirection": pending.get("has_write_redirection"),
            "commands": pending.get("commands"),
            "possible_paths": pending.get("possible_paths"),
            "possible_urls": pending.get("possible_urls"),
        })
        self._emit_timeline(
            ts=ts or start_ts, event_id=event_id, parent_event_id=parent_id,
            event_type="permission.completed", kind="permission", agent_id=agent_id,
            tool_call_id=tcid, entity_table="permission_events", entity_key=req_id,
            name=pending.get("kind"), status=decision, duration_ms=wait_ms,
        )

    def _on_human_response(self, d: Mapping[str, Any], ts: float | None, event_id: str, agent_id: str) -> None:
        self.has_permissions = True
        when = ts or self.last_activity_at or self.started_at
        if when is None:
            return
        resp = d.get("response") if isinstance(d.get("response"), Mapping) else {}
        req_id = f"hr:{clean_str(d.get('requestId')) or event_id}"
        self.sink.emit("permission_events", {
            "session_id": self.session_id,
            "request_id": req_id,
            "ts": when,
            "completed_at": when,
            "tool": self.tool,
            "agent_id": agent_id or None,
            "tool_call_id": clean_str(d.get("toolCallId")),
            "kind": "human_response",
            "decision": clean_str(resp.get("action") or resp.get("kind")),
            "decision_source": clean_str(d.get("actor")) or "human",
            "human_response_kind": clean_str(resp.get("kind") or resp.get("type")),
            "was_freeform": resp.get("wasFreeform") if isinstance(resp.get("wasFreeform"), bool) else None,
        })

    def _on_permission_recovery(self, d: Mapping[str, Any], ts: float | None, event_id: str, agent_id: str) -> None:
        self.has_permissions = True
        when = ts or self.last_activity_at or self.started_at
        if when is None:
            return
        ep_id = clean_str(d.get("episodeId")) or event_id
        self.sink.emit("permission_events", {
            "session_id": self.session_id,
            "request_id": f"rec:{ep_id}",
            "ts": when,
            "tool": self.tool,
            "agent_id": agent_id or None,
            "kind": "permission_recovery",
            "decision": clean_str(d.get("status")),
            "intention": clean_str(d.get("reason"), max_len=500),
            "recovery_episode_id": ep_id,
            "recovery_attempts": bound_ext_value(d.get("attempts")) if d.get("attempts") else None,
        })

    def _on_subagent(
        self, etype: str, d: Mapping[str, Any], ts: float | None, event_id: str, parent_id: str | None, env_agent_id: str
    ) -> None:
        tcid = clean_str(d.get("toolCallId"))
        sub_agent_id = (
            clean_str(d.get("agentId"))
            or (self._agent_by_tool_call.get(tcid) if tcid else None)
            or tcid
            or env_agent_id
            or event_id
        )
        if etype == "subagent.selected":
            if name := clean_str(d.get("agentName")):
                path = loaded_files.custom_agent_file(self.git_root or "", name, self.cwd or "")
                self._emit_loaded_file(path, loaded_files.CUSTOM_AGENT, ts, clean_str(d.get("agentId")) or env_agent_id,
                                       {"agent_name": name})
            self._emit_config_event(event_id=event_id, ts=ts, kind="subagent.selected", detail=bound_ext_value(d))
            return
        if etype == "subagent.deselected":
            self._emit_config_event(event_id=event_id, ts=ts, kind="subagent.deselected", detail=bound_ext_value(d))
            return

        ag = self._get_or_create_agent(sub_agent_id, ts)
        if tcid:
            ag.parent_tool_call_id = ag.parent_tool_call_id or tcid
            self._agent_by_tool_call[tcid] = sub_agent_id
        if v := clean_str(d.get("agentName")):
            ag.agent_name = v
        if v := clean_str(d.get("agentDisplayName")):
            ag.agent_display_name = v
        if v := clean_str(d.get("agentType")):
            ag.agent_type = v
        if v := clean_str(d.get("description"), max_len=500):
            ag.description = v
        if v := clean_str(d.get("executionMode")):
            ag.execution_mode = v
        if isinstance(d.get("resumable"), bool):
            ag.resumable = d["resumable"]
        if isinstance(d.get("multiTurn"), bool):
            ag.multi_turn = d["multiTurn"]
        if v := clean_str(d.get("parentAgentId") or env_agent_id):
            if v != sub_agent_id:
                ag.parent_agent_id = ag.parent_agent_id or v
        if v := clean_str(d.get("requestedModel")):
            ag.requested_model, _ = canonicalize_model(v)
        if v := clean_str(d.get("model")):
            canon, raw = canonicalize_model(v)
            ag.model = canon or ag.model
            ag.model_raw = raw or ag.model_raw
        if v := clean_str(d.get("configuredModelPreference")):
            ag.configured_model_preference = v
        if isinstance(d.get("explicitModelOverride"), bool):
            ag.explicit_model_override = d["explicitModelOverride"]
        if v := clean_str(d.get("modelSelectionSource")):
            ag.model_selection_source = v
        if v := clean_str(d.get("reasoningEffort")):
            ag.resolved_effort = v
        if v := clean_str(d.get("contextTier")):
            ag.resolved_context_tier = v
        if v := clean_str(d.get("cwd")):
            ag.cwd = v
        if v := clean_str(d.get("worktreePath")):
            ag.worktree_path = v
        if v := clean_str(d.get("gitBranch")):
            ag.git_branch = v

        if etype == "subagent.started":
            ag.status = "running"
            if ts:
                ag.started_at = min(ag.started_at, ts) if ag.started_at else ts
            if self.live_mode and ts is not None:
                self.sink.emit("live_inflight", {
                    "session_id": self.session_id,
                    "entity_kind": "subagent",
                    "entity_id": sub_agent_id,
                    "tool": self.tool,
                    "agent_id": sub_agent_id,
                    "started_at": ts,
                    "updated_at": ts,
                    "status": "running",
                    "name": ag.agent_name or ag.agent_type,
                })
        elif etype == "subagent.completed":
            # Fix Layout 14 Bug 8: honor data.cancelled instead of hardcoding "completed"!
            cancelled = bool(d.get("cancelled"))
            ag.cancelled = cancelled
            ag.status = "cancelled" if cancelled else "completed"
            if ts:
                ag.ended_at = ts
            if (dur := clean_float(d.get("durationMs"))) is not None:
                ag.duration_ms = dur
            if (tc := clean_int(d.get("totalToolCalls"))) is not None and tc > ag.tool_call_count:
                ag.tool_call_count = tc
        elif etype == "subagent.failed":
            ag.status = "failed"
            ag.error = clean_str(d.get("error"), max_len=500)
            if ts:
                ag.ended_at = ts
            if (dur := clean_float(d.get("durationMs"))) is not None:
                ag.duration_ms = dur

        self._emit_timeline(
            ts=ts, event_id=event_id, parent_event_id=parent_id,
            event_type=etype, kind="subagent", agent_id=sub_agent_id,
            tool_call_id=tcid, entity_table="agents", entity_key=sub_agent_id,
            name=ag.agent_name or ag.agent_type, status=ag.status, duration_ms=ag.duration_ms,
        )

    def _on_skill(
        self, etype: str, d: Mapping[str, Any], ts: float | None, event_id: str, parent_id: str | None, agent_id: str
    ) -> None:
        # Fix Layout 14 Bug 5: ingest skill.invoked AND skill.invoked_ref AND skill.context_delivered_ref!
        when = ts or self.last_activity_at or self.started_at
        if when is None:
            return
        event_kind = (
            "invoked" if etype == "skill.invoked"
            else "invoked_ref" if etype == "skill.invoked_ref"
            else "context_delivered_ref"
        )
        content_id = clean_str(d.get("contentId"))
        content = d.get("content") if isinstance(d.get("content"), str) else ""
        cached = self._skill_content_by_id.get(content_id or "")
        if cached is None and content_id:
            alternate = content_id[7:] if content_id.startswith("sha256:") else f"sha256:{content_id}"
            cached = self._skill_content_by_id.get(alternate)
        cached = cached or _SkillContent()
        blob_hash = cached.blob_hash
        content_bytes = clean_int(d.get("contentLength"))
        raw_ref = None
        if content:
            encoded = content.encode("utf-8", errors="replace")
            content_bytes = len(encoded)
            # The CLI hashes the original bytes, even when retention redacts or omits the blob.
            raw_ref = "sha256:" + hashlib.sha256(encoded).hexdigest()
            blob_hash = self.sink.store_blob(content, content_kind="skill", ts=when)
        elif content_bytes is None:
            content_bytes = cached.content_bytes
        event_name = clean_str(d.get("name"))
        real_name = event_name if event_name and not event_name.startswith("sha256:") else None
        if real_name and cached.name and cached.name != real_name:
            cached = _SkillContent()  # Identical content can ship under different skill names.
        skill = _SkillContent(
            blob_hash=blob_hash, content_bytes=content_bytes, name=real_name or cached.name,
            path=clean_str(d.get("path")) or cached.path, plugin_name=clean_str(d.get("pluginName")) or cached.plugin_name,
            plugin_version=clean_str(d.get("pluginVersion")) or cached.plugin_version, source=clean_str(d.get("source")) or cached.source,
            trigger=clean_str(d.get("trigger")) or cached.trigger,
        )
        if content or (real_name and event_kind in ("invoked", "invoked_ref")):
            for ref in (content_id, raw_ref, f"sha256:{blob_hash}" if blob_hash else None):
                if ref:
                    self._skill_content_by_id[ref] = skill
        name = skill.name or event_name or content_id or "unknown"
        trigger, path = skill.trigger, skill.path
        if etype == "skill.invoked":
            self._emit_loaded_file(path, loaded_files.SKILL, when, agent_id, {"name": name, "trigger": trigger})
        canon_model, _ = canonicalize_model(d.get("model"))
        turn = self._active_turn(agent_id)
        self.sink.emit("skill_uses", {
            "session_id": self.session_id,
            "skill_event_id": event_id,
            "ts": when,
            "tool": self.tool,
            "agent_id": agent_id or None,
            "interaction_id": clean_str(d.get("interactionId")) or (turn.interaction_id if turn else None),
            "turn_index": clean_int(d.get("invokedAtTurn")) if d.get("invokedAtTurn") is not None else (turn.turn_index if turn else None),
            "tool_call_id": clean_str(d.get("toolCallId")),
            "event_kind": event_kind,
            "name": name,
            "trigger": trigger,
            "source": skill.source,
            "path": path,
            "plugin_name": skill.plugin_name,
            "plugin_version": skill.plugin_version,
            "model": canon_model,
            "content_id": content_id,
            "content_blob_hash": blob_hash,
            "content_bytes": content_bytes,
            "allowed_tools": d.get("allowedTools") if isinstance(d.get("allowedTools"), list) else None,
        })
        self._emit_timeline(
            ts=when, event_id=event_id, parent_event_id=parent_id,
            event_type=etype, kind="skill", agent_id=agent_id,
            entity_table="skill_uses", entity_key=event_id, name=name, status=event_kind,
        )

    def _on_hook_start(self, d: Mapping[str, Any], ts: float | None, event_id: str, agent_id: str) -> None:
        self.has_hooks = True
        hid = clean_str(d.get("hookInvocationId")) or event_id
        self._pending_hooks[hid] = {
            "ts": ts,
            "agent_id": agent_id,
            "hook_type": clean_str(d.get("hookType")),
            "input": d.get("input"),
        }

    def _on_hook_end(
        self, d: Mapping[str, Any], ts: float | None, event_id: str, parent_id: str | None, agent_id: str
    ) -> None:
        self.has_hooks = True
        hid = clean_str(d.get("hookInvocationId")) or event_id
        started = self._pending_hooks.pop(hid, None) or {}
        start_ts = started.get("ts") or ts or self.last_activity_at or self.started_at
        if start_ts is None:
            return
        dur_ms = (ts - started["ts"]) * 1000.0 if (started.get("ts") and ts and ts >= started["ts"]) else clean_float(d.get("durationMs"))
        success = d.get("success") is not False
        self.hook_runs += 1
        if not success:
            self.hook_failures += 1

        inp = started.get("input") if isinstance(started.get("input"), Mapping) else {}
        out = d.get("output")
        out_str = json.dumps(out, ensure_ascii=False, default=str) if isinstance(out, (Mapping, list)) else (str(out) if out is not None else "")
        out_blob = self.sink.store_blob(out_str, content_kind="hook_output", ts=start_ts) if out_str else None
        err = d.get("error")
        err_msg = clean_str(err.get("message") if isinstance(err, Mapping) else (str(err) if err else None), max_len=500)
        turn = self._active_turn(agent_id)
        decision = clean_str(out.get("permissionDecision") or out.get("decision")) if isinstance(out, Mapping) else None
        self.sink.emit("hook_executions", {
            "session_id": self.session_id,
            "hook_call_id": hid,
            "ts": start_ts,
            "duration_ms": dur_ms,
            "tool": self.tool,
            "source": "transcript",
            "agent_id": agent_id or started.get("agent_id") or None,
            "interaction_id": turn.interaction_id if turn else None,
            "turn_index": turn.turn_index if turn else None,
            "tool_call_id": clean_str(inp.get("toolCallId") or d.get("toolCallId")),
            "tool_name": clean_str(inp.get("toolName") or d.get("toolName")),
            "hook_type": clean_str(d.get("hookType")) or started.get("hook_type"),
            "success": success,
            "decision": decision,
            "exit_code": clean_int(d.get("exitCode")),
            "stop_reason": clean_str(out.get("stopReason")) if isinstance(out, Mapping) else None,
            "error_message": (redact_text(err_msg)[:500] if (err_msg and self.sink.keep_text) else None),
            "payload_bytes": byte_size(inp) if inp else None,
            "payload": bound_ext_value(inp) if (inp and self.sink.keep_text) else None,
            "output_blob_hash": out_blob,
        })
        self._emit_timeline(
            ts=ts or start_ts, event_id=event_id, parent_event_id=parent_id,
            event_type="hook.end", kind="hook", agent_id=agent_id,
            entity_table="hook_executions", entity_key=hid,
            name=clean_str(d.get("hookType")) or started.get("hook_type"),
            status="ok" if success else "failed", duration_ms=dur_ms,
        )

    def _on_compaction_or_context(
        self, etype: str, d: Mapping[str, Any], ts: float | None, event_id: str, parent_id: str | None, agent_id: str
    ) -> None:
        self.has_compaction_metrics = True
        when = ts or self.last_activity_at or self.started_at
        if when is None:
            return
        turn = self._active_turn(agent_id)

        if etype == "session.compaction_start":
            aid = clean_str(d.get("compactionAttemptId")) or event_id
            self._pending_compactions[aid] = {"ts": when, "trigger": clean_str(d.get("trigger")), "model": d.get("model")}
            return

        if etype == "session.compaction_complete":
            # Fix Layout 14 Bug 11: capture FAILED compactions AND compactionTokensUsed as requests(source='compaction')!
            aid = clean_str(d.get("compactionAttemptId"))
            started = self._pending_compactions.pop(aid, {}) if aid else {}
            success = d.get("success") is not False
            if success:
                self.compaction_count += 1
                if turn is not None:
                    turn.compactions += 1
            summary = d.get("summaryContent") if isinstance(d.get("summaryContent"), str) else ""
            summary_blob = self.sink.store_blob(summary, content_kind="compaction_summary", ts=when) if summary else None

            tok_used = d.get("compactionTokensUsed") if isinstance(d.get("compactionTokensUsed"), Mapping) else {}
            s_in = clean_int(tok_used.get("input") or tok_used.get("inputTokens"))
            s_out = clean_int(tok_used.get("output") or tok_used.get("outputTokens"))
            s_cache = clean_int(tok_used.get("cachedInput") or tok_used.get("cacheReadTokens"))
            s_model, s_model_raw = canonicalize_model(d.get("summarizerModel") or d.get("model") or started.get("model") or self.current_model)
            s_nano = clean_int(tok_used.get("nanoAiu") or d.get("summarizerNanoAiu"))
            dur_ms = clean_float(d.get("durationMs")) or (
                (when - started["ts"]) * 1000.0 if (started.get("ts") and when >= started["ts"]) else None
            )

            self.sink.emit("compactions_and_rollovers", {
                "session_id": self.session_id,
                "event_id": event_id,
                "ts": when,
                "tool": self.tool,
                "agent_id": agent_id or None,
                "interaction_id": turn.interaction_id if turn else None,
                "turn_index": turn.turn_index if turn else None,
                "kind": "compaction",
                "attempt_id": aid,
                "trigger": clean_str(d.get("trigger")) or started.get("trigger"),
                "success": success,
                "outcome": clean_str(d.get("outcome")) or ("succeeded" if success else "failed"),
                "checkpoint_no": clean_int(d.get("checkpointNumber")),
                "checkpoint_path": clean_str(d.get("checkpointPath")),
                "before_tokens": clean_int(d.get("preCompactionTokens")),
                "after_tokens": clean_int(d.get("postCompactionTokens")),
                "tokens_removed": clean_int(d.get("tokensRemoved")),
                "system_tokens": clean_int(d.get("systemTokens")),
                "conversation_tokens": clean_int(d.get("conversationTokens")),
                "tool_tokens": clean_int(d.get("toolDefinitionsTokens") or d.get("toolTokens")),
                "token_limit": clean_int(d.get("tokenLimit")),
                "before_messages": clean_int(d.get("preCompactionMessagesLength")),
                "after_messages": clean_int(d.get("postCompactionMessagesLength")),
                "messages_removed": clean_int(d.get("messagesRemoved")),
                "duration_ms": dur_ms,
                "apply_delay_ms": clean_float(d.get("applyDelayMs")),
                "suspended_ms": clean_float(d.get("suspendedMs")),
                "summarizer_model": s_model,
                "summarizer_effort": clean_str(d.get("summarizerEffort")),
                "summarizer_request_id": clean_str(d.get("requestId")),
                "summarizer_input_tokens": s_in,
                "summarizer_output_tokens": s_out,
                "summarizer_nano_aiu": s_nano,
                "summary_blob_hash": summary_blob,
                "error": clean_str(d.get("error"), max_len=500),
                "metrics": bound_ext_value(d.get("metrics")) if d.get("metrics") else None,
            })

            # Emit compactionTokensUsed as a first-class requests(source='compaction') row when reported.
            if s_in or s_out or s_cache:
                req_key = f"compact:{event_id}"
                uncached_s_in = max(0, (s_in or 0) - (s_cache or 0))
                est_usd, _ = estimate_request_cost(s_model, uncached_s_in, s_out or 0, s_cache or 0, 0, ts=when)
                self._requests_by_key[req_key] = {
                    "session_id": self.session_id,
                    "request_key": req_key,
                    "ts": when,
                    "tool": self.tool,
                    "source": "compaction",
                    "agent_id": agent_id or None,
                    "interaction_id": turn.interaction_id if turn else None,
                    "turn_index": turn.turn_index if turn else None,
                    "service_request_id": clean_str(d.get("requestId")),
                    "model": s_model,
                    "model_raw": s_model_raw,
                    "input_tokens": uncached_s_in,
                    "output_tokens": s_out or 0,
                    "cache_read_tokens": s_cache or 0,
                    "cache_creation_tokens": 0,
                    "cache_details_reported": True,
                    "nano_aiu": s_nano,
                    "estimated_list_usd": est_usd,
                    "duration_ms": dur_ms,
                    "is_error": not success,
                    "error_message": clean_str(d.get("error"), max_len=500),
                }
            self._emit_timeline(
                ts=when, event_id=event_id, parent_event_id=parent_id,
                event_type=etype, kind="compaction", agent_id=agent_id,
                entity_table="compactions_and_rollovers", entity_key=event_id,
                status="ok" if success else "failed", duration_ms=dur_ms,
                context_tokens=clean_int(d.get("postCompactionTokens")),
                context_limit=clean_int(d.get("tokenLimit")),
            )
            return

        kind_map = {
            "session.truncation": "truncation",
            "session.context_cleared": "context_cleared",
            "session.snapshot_rewind": "rewind",
        }
        self.sink.emit("compactions_and_rollovers", {
            "session_id": self.session_id,
            "event_id": event_id,
            "ts": when,
            "tool": self.tool,
            "agent_id": agent_id or None,
            "interaction_id": turn.interaction_id if turn else None,
            "turn_index": turn.turn_index if turn else None,
            "kind": kind_map[etype],
            "trigger": clean_str(d.get("performedBy") or d.get("trigger")),
            "success": True,
            "before_tokens": clean_int(d.get("preTruncationTokensInMessages")),
            "after_tokens": clean_int(d.get("postTruncationTokensInMessages")),
            "tokens_removed": clean_int(d.get("tokensRemovedDuringTruncation")),
            "token_limit": clean_int(d.get("tokenLimit")),
            "before_messages": clean_int(d.get("preTruncationMessagesLength")),
            "after_messages": clean_int(d.get("postTruncationMessagesLength")),
            "messages_removed": clean_int(d.get("messagesRemovedDuringTruncation") or d.get("messagesCleared")),
        })

    def _fusion_phase(self, fid: str, phase_id: str, when: float) -> dict[str, Any]:
        phase = self._pending_fusion_phases.setdefault((fid, phase_id), {
            "session_id": self.session_id, "fusion_id": fid, "phase_id": phase_id, "ts": when,
        })
        phase["ts"] = min(phase["ts"], when)
        return phase

    def _on_fusion(
        self, etype: str, d: Mapping[str, Any], ts: float | None, event_id: str, parent_id: str | None, agent_id: str
    ) -> None:
        when = ts or self.last_activity_at or self.started_at
        if when is None:
            return
        if etype == "session.auto_mode_resolved":
            if tier := clean_str(d.get("tier") or d.get("autoTier")):
                self.auto_tier = tier
            self._emit_config_event(event_id=event_id, ts=when, kind="config.auto_mode_resolved", detail=bound_ext_value(d))
            return

        fid = clean_str(d.get("fusionId")) or self._active_fusion_id or event_id
        if etype == "session.fusion_change_checkpoint":
            changes = d.get("codeChanges")
            summary = {k: bound_ext_value(changes[k]) for k in ("linesAdded", "linesRemoved", "filesModified")
                       if isinstance(changes, Mapping) and k in changes}
            self._emit_config_event(event_id=event_id, ts=when, kind=etype, agent_id=agent_id,
                                    detail={"fusionId": clean_str(d.get("fusionId")) or self._active_fusion_id,
                                            "codeChanges": summary})
            return

        if etype == "session.fusion_handoff":
            source = clean_str(d.get("sourcePhaseId"))
            target = clean_str(d.get("targetPhaseId"))
            model, _ = canonicalize_model(d.get("targetModel"))
            if source:
                phase = self._fusion_phase(fid, source, when)
                _merge_reported(phase, {"handoff_target_phase_id": target, "handoff_target_model": model})
            message = d.get("message")
            blob = None
            if self.sink.keep_text and isinstance(message, Mapping):
                content = message.get("content")
                if isinstance(content, (dict, list)):
                    content = json.dumps(content, ensure_ascii=False)
                if isinstance(content, str) and content:
                    blob = self.sink.store_blob(content, content_kind="fusion_handoff", ts=when)
            self._emit_config_event(event_id=event_id, ts=when, kind=etype, agent_id=agent_id, content_blob_hash=blob,
                                    detail={"fusionId": fid, "sourcePhaseId": source, "targetPhaseId": target,
                                            "targetModel": model})
            self._emit_timeline(ts=when, event_id=event_id, parent_event_id=parent_id, event_type=etype,
                                kind="fusion", agent_id=agent_id, status="handoff",
                                entity_table="session_config_events", entity_key=event_id)
            return

        if etype.startswith("assistant.fusion_phase_"):
            started = etype == "assistant.fusion_phase_started"
            active_phase = self._active_fusion_phase_id if not started and self._active_fusion_id == fid else None
            phase_id = clean_str(d.get("phaseId")) or active_phase or event_id
            phase = self._fusion_phase(fid, phase_id, when)
            canon, raw = canonicalize_model(d.get("model"))
            _merge_reported(phase, {
                "phase_kind": clean_str(d.get("phaseKind") or d.get("kind")),
                "role": clean_str(d.get("role")),
                "model": canon,
                "model_raw": raw,
            }, fill_only=started and "status" in phase)
            if started:
                if "status" not in phase and "outcome" not in self._pending_fusions.get(fid, {}):
                    self._active_fusion_id = fid
                    self._active_fusion_phase_id = phase_id
                _merge_reported(phase, {
                    "conversation_scope": clean_str(d.get("conversationScope")),
                    "effort": clean_str(d.get("effort") or d.get("reasoningEffort")),
                })
            else:
                error = clean_str(d.get("errorMessage"))
                _merge_reported(phase, {
                    "status": clean_str(d.get("status")),
                    "verdict": clean_str(d.get("verdict")),
                    "duration_ms": clean_float(d.get("durationMs")),
                    "ended_with_bg_work": d.get("endedWithBackgroundWork") if isinstance(d.get("endedWithBackgroundWork"), bool) else None,
                    "projection_mode": clean_str(d.get("projectionMode")),
                    "handoff_target_phase_id": clean_str(d.get("handoffTargetPhaseId")),
                    "handoff_target_model": canonicalize_model(d.get("handoffTargetModel"))[0],
                    **_fusion_usage(d),
                    "error_reason": clean_str(d.get("errorReason")),
                    "error_message": redact_text(error)[:500] if error else None,
                })
                phase.setdefault("status", "failed" if etype == "assistant.fusion_phase_failed" else "completed")
                if self._active_fusion_id == fid and self._active_fusion_phase_id == phase_id:
                    self._active_fusion_phase_id = None
            return

        slot = self._pending_fusions.setdefault(fid, {"session_id": self.session_id, "fusion_id": fid, "ts": when})
        slot["ts"] = min(slot["ts"], when)
        if etype in ("session.fusion_resolved", "session.fusion_route_failed"):
            _merge_reported(slot, {
                "synthetic_model": canonicalize_model(d.get("syntheticModel"))[0],
                "policy": clean_str(d.get("policy")),
                "fallback_model": canonicalize_model(d.get("fallbackModel"))[0],
                "routing_latency_ms": clean_float(d.get("routingLatencyMs")),
            })
        if etype == "session.fusion_route_failed":
            reason = clean_str(d.get("reason"))
            if reason:
                slot.setdefault("degraded_reason", reason)
            attempt = {k: bound_ext_value(d[k]) for k in (
                "attemptId", "reason", "fallbackModel", "routingLatencyMs", "syntheticModel", "policy",
            ) if k in d and d[k] is not None}
            if error := clean_str(d.get("errorMessage")):
                attempt["errorMessage"] = redact_text(error)[:500]
            failures = slot.setdefault("ext", {}).setdefault("route_failures", [])
            failures.append(attempt)
            self._emit_timeline(ts=when, event_id=event_id, parent_event_id=parent_id, event_type=etype,
                                kind="fusion", agent_id=agent_id, status="route_failed",
                                entity_table="fusion_runs", entity_key=fid)
            return

        if etype in ("session.fusion_resolved", "session.fusion_commit_started") and "outcome" not in slot:
            if self._active_fusion_id != fid:
                self._active_fusion_phase_id = None
            self._active_fusion_id = fid
        if etype == "session.fusion_resolved":
            _merge_reported(slot, {
                "interaction_id": clean_str(d.get("interactionId")),
                "turn_id": clean_str(d.get("turnId")),
                "policy_version": clean_str(d.get("policyVersion")),
                "pattern": clean_str(d.get("pattern")),
                "route_source": clean_str(d.get("routeSource")),
                "rule_id": clean_str(d.get("ruleId")),
                "primary_model": canonicalize_model(d.get("primaryModel"))[0],
                "primary_effort": clean_str(d.get("primaryEffort")),
                "secondary_model": canonicalize_model(d.get("secondaryModel"))[0],
                "judge_model": canonicalize_model(d.get("judgeModel"))[0],
                "repair_model": canonicalize_model(d.get("repairModel"))[0],
                "follow_up_model": canonicalize_model(d.get("followUpModel"))[0],
                "scores": bound_ext_value(d.get("scores")),
                "phase_plan": bound_ext_value(d.get("phasePlan")),
            })
        elif etype == "session.fusion_commit_started":
            _merge_reported(slot, {
                "final_source_model": canonicalize_model(d.get("sourceModel"))[0],
                "final_source_phase_id": clean_str(d.get("sourcePhaseId")),
            }, fill_only="outcome" in slot)
        elif etype == "session.fusion_completed":
            _merge_reported(slot, {
                "final_source_model": canonicalize_model(d.get("finalSourceModel"))[0],
                "final_source_phase_id": clean_str(d.get("finalSourcePhaseId")),
                "outcome": clean_str(d.get("outcome")),
                "degraded_reason": clean_str(d.get("degradedReason")),
                "phase_count": clean_int(d.get("phaseCount")),
                "duration_ms": clean_float(d.get("durationMs")),
                **_fusion_usage(d),
                "lines_added": clean_int(d.get("linesAdded")),
                "lines_removed": clean_int(d.get("linesRemoved")),
                "files_modified": bound_ext_value(d.get("filesModified")),
            })
            slot.setdefault("outcome", "completed")
            if self._active_fusion_id == fid:
                self._active_fusion_id = None
                self._active_fusion_phase_id = None
            self._emit_timeline(
                ts=when, event_id=event_id, parent_event_id=parent_id,
                event_type=etype, kind="fusion", agent_id=agent_id,
                entity_table="fusion_runs", entity_key=fid,
                name=slot.get("pattern") or slot.get("synthetic_model"),
                status=slot.get("outcome"), duration_ms=slot.get("duration_ms"),
            )

    def _on_model_diagnostic(
        self, etype: str, d: Mapping[str, Any], ts: float | None, event_id: str, parent_id: str | None, agent_id: str
    ) -> None:
        when = ts or valid_ts(d.get("timestampMs")) or self.last_activity_at or self.started_at
        if when is None:
            return
        if etype == "model.embedding_retrieval_injection":
            names = d.get("names") if isinstance(d.get("names"), list) else []
            turn = self._active_turn(agent_id)
            content = d.get("content") if isinstance(d.get("content"), str) else ""
            blob_hash = self.sink.store_blob(content, content_kind="embedding_retrieval", ts=when) if content else None
            for idx, nm in enumerate(names or ["embedding_retrieval"]):
                self.sink.emit("skill_uses", {
                    "session_id": self.session_id,
                    "skill_event_id": f"{event_id}:{idx}",
                    "ts": when,
                    "tool": self.tool,
                    "agent_id": agent_id or None,
                    "interaction_id": turn.interaction_id if turn else None,
                    "turn_index": clean_int(d.get("turn")) or (turn.turn_index if turn else None),
                    "event_kind": "embedding_retrieved",
                    "name": str(nm)[:200],
                    "trigger": "embedding",
                    "source": "model.embedding_retrieval_injection",
                    "content_blob_hash": blob_hash,
                    "content_bytes": len(content.encode("utf-8", errors="replace")) if content else None,
                })
        elif etype == "model.model_call_failure":
            self.error_count += 1
            turn = self._active_turn(agent_id)
            if turn is not None:
                turn.error_count += 1
                turn.api_error_count += 1
                turn.ended_with_api_error = True
            canon, raw = canonicalize_model(d.get("model") or self.current_model)
            err = d.get("error") if isinstance(d.get("error"), Mapping) else {}
            req_key = f"mfail:{clean_str(d.get('callId') or d.get('requestId')) or event_id}"
            self._requests_by_key[req_key] = {
                "session_id": self.session_id,
                "request_key": req_key,
                "ts": when,
                "tool": self.tool,
                "source": "model_call_failure",
                "agent_id": agent_id or None,
                "interaction_id": turn.interaction_id if turn else None,
                "turn_index": turn.turn_index if turn else None,
                "api_call_id": clean_str(d.get("callId") or d.get("apiCallId")),
                "service_request_id": clean_str(d.get("requestId") or d.get("serviceRequestId")),
                "model": canon,
                "model_raw": raw,
                "duration_ms": clean_float(d.get("durationMs") or d.get("duration")),
                "is_error": True,
                "http_status": clean_http_status(d.get("statusCode") or err.get("status") or err.get("statusCode")),
                "error_type": clean_str(err.get("type") or d.get("errorType") or "model_call_failure"),
                "error_code": clean_str(err.get("code") or d.get("errorCode")),
                "error_message": clean_str(err.get("message") or (str(d.get("error")) if d.get("error") else None), max_len=500),
            }
        elif etype in ("model.captured_assignment_context", "model.turn_retry", "model.turn_failed"):
            self._emit_config_event(event_id=event_id, ts=when, kind=etype, agent_id=agent_id, detail=bound_ext_value(d))
        elif etype == "model.model_call_success":
            rs = d.get("requestSettings") if isinstance(d.get("requestSettings"), Mapping) else {}
            if flags := rs.get("enabledFeatureFlags"):
                self._emit_config_event(
                    event_id=event_id, ts=when, kind="config.feature_flags", agent_id=agent_id,
                    detail={"enabledFeatureFlags": bound_ext_value(flags)},
                )

    def _on_session_error(
        self, d: Mapping[str, Any], ts: float | None, event_id: str, parent_id: str | None, agent_id: str
    ) -> None:
        when = ts or self.last_activity_at or self.started_at
        if when is None:
            return
        self.error_count += 1
        turn = self._active_turn(agent_id)
        if turn is not None:
            turn.error_count += 1
            turn.api_error_count += 1
            turn.ended_with_api_error = True
        req_key = f"serr:{event_id}"
        self._requests_by_key[req_key] = {
            "session_id": self.session_id,
            "request_key": req_key,
            "ts": when,
            "tool": self.tool,
            "source": "session_error",
            "agent_id": agent_id or None,
            "interaction_id": turn.interaction_id if turn else None,
            "turn_index": turn.turn_index if turn else None,
            "service_request_id": clean_str(d.get("requestId")),
            "model": self.current_model,
            "model_raw": self.current_model_raw,
            "is_error": True,
            "http_status": clean_http_status(d.get("statusCode")),
            "error_type": clean_str(d.get("errorType") or "session_error"),
            "error_code": clean_str(d.get("errorCode") or d.get("code")),
            "provider_error_code": clean_str(d.get("providerErrorCode")),
            "provider_error_type": clean_str(d.get("providerErrorType")),
            "error_message": clean_str(d.get("message"), max_len=500),
        }
        self._emit_timeline(
            ts=when, event_id=event_id, parent_event_id=parent_id,
            event_type="session.error", kind="error", agent_id=agent_id,
            entity_table="requests", entity_key=req_key,
            name=clean_str(d.get("errorType")), status="error",
            preview=clean_str(d.get("message")),
        )

    def _on_abort(
        self, d: Mapping[str, Any], ts: float | None, event_id: str, parent_id: str | None, agent_id: str
    ) -> None:
        when = ts or self.last_activity_at or self.started_at
        self.abort_count += 1
        reason = clean_str(d.get("reason")) or "user_abort"
        turn = self._active_turn(agent_id)
        if turn is not None:
            turn.aborted = True
            turn.abort_reason = reason
            if when:
                turn.ended_at = max(turn.ended_at, when) if turn.ended_at else when
        if when is not None:
            self._emit_config_event(event_id=event_id, ts=when, kind="abort", agent_id=agent_id, detail={"reason": reason})
            self._emit_timeline(
                ts=when, event_id=event_id, parent_event_id=parent_id,
                event_type="abort", kind="abort", agent_id=agent_id, status=reason,
            )

    # ── Finalization & reconciliation ─────────────────────────────────────

    def _apply_latest_shutdown_fallback(self) -> None:
        """Apply ONLY the latest ``session.shutdown`` metrics (fixing Layout 14 Bug 2) and reconcile agents."""
        if self._latest_shutdown is None:
            return
        shutdown_ts, sd = self._latest_shutdown

        # Reconcile agentMetrics into agents even when usage_records exist (fills any gaps).
        agent_metrics = sd.get("agentMetrics")
        if isinstance(agent_metrics, Mapping):
            for aid, m in agent_metrics.items():
                if not isinstance(m, Mapping):
                    continue
                ag = self._get_or_create_agent(str(aid), shutdown_ts or None)
                if ag.request_count == 0 and (rc := clean_int(m.get("requestCount") or m.get("requests"))) is not None:
                    ag.request_count = rc
                if ag.tool_call_count == 0 and (tc := clean_int(m.get("toolCallCount") or m.get("toolCalls"))) is not None:
                    ag.tool_call_count = tc
                if ag.input_tokens == 0 and (it := clean_int(m.get("inputTokens"))) is not None:
                    ag.input_tokens = it
                if ag.output_tokens == 0 and (ot := clean_int(m.get("outputTokens"))) is not None:
                    ag.output_tokens = ot
                if ag.cache_read_tokens == 0 and (cr := clean_int(m.get("cacheReadTokens"))) is not None:
                    ag.cache_read_tokens = cr
                if ag.cache_creation_tokens == 0 and (cw := clean_int(m.get("cacheWriteTokens"))) is not None:
                    ag.cache_creation_tokens = cw
                if ag.nano_aiu == 0 and (na := clean_int(m.get("nanoAiu") or m.get("totalNanoAiu"))) is not None:
                    ag.nano_aiu = na
                    self.has_subagent_usage = True

        if self.has_usage_records:
            # Prefer exact per-call usage_records; only backfill nano_aiu if zero.
            if self.nano_aiu == 0 and (na := clean_int(sd.get("totalNanoAiu"))) is not None:
                self.nano_aiu = na
                self.has_credits = True
            return

        # Fallback path when no session.usage_record exists: use ONLY this latest shutdown.
        self.data_quality = "shutdown_fallback"
        self.quality_reason = "no session.usage_record; derived from latest session.shutdown"
        model_metrics = sd.get("modelMetrics")
        when = shutdown_ts or self.last_activity_at or self.started_at
        if isinstance(model_metrics, Mapping) and model_metrics:
            for raw_m, mm in model_metrics.items():
                if not isinstance(mm, Mapping):
                    continue
                canon, raw = canonicalize_model(raw_m)
                usage = mm.get("usage") if isinstance(mm.get("usage"), Mapping) else mm
                reqs = mm.get("requests") if isinstance(mm.get("requests"), Mapping) else {}
                req_cnt = clean_int(reqs.get("count") if isinstance(reqs, Mapping) else mm.get("requests")) or 1
                raw_in = clean_int(usage.get("inputTokens")) or 0
                cache_r = clean_int(usage.get("cacheReadTokens")) or 0
                cache_w = clean_int(usage.get("cacheWriteTokens")) or 0
                out_t = clean_int(usage.get("outputTokens")) or 0
                uncached = max(0, raw_in - cache_r - cache_w)
                est_usd, priced = estimate_request_cost(canon, uncached, out_t, cache_r, cache_w, ts=when)
                self.request_count += req_cnt
                self.input_tokens += uncached
                self.output_tokens += out_t
                self.cache_read_tokens += cache_r
                self.cache_creation_tokens += cache_w
                if priced and est_usd is not None:
                    self.estimated_list_usd += est_usd
                    self.priced_requests += req_cnt
                else:
                    self.unpriced_requests += req_cnt
                    if canon:
                        self.unpriced_models.add(canon)
                if canon:
                    self._add_model_summary(
                        canon, requests=req_cnt, input_tokens=uncached, output_tokens=out_t,
                        cache_read_tokens=cache_r, cache_creation_tokens=cache_w, estimated_list_usd=est_usd,
                    )
                if when is not None:
                    rk = f"shutdown:{canon or raw_m}"
                    self._requests_by_key[rk] = {
                        "session_id": self.session_id,
                        "request_key": rk,
                        "ts": when,
                        "tool": self.tool,
                        "source": "shutdown_fallback",
                        "model": canon,
                        "model_raw": raw,
                        "input_tokens": uncached,
                        "output_tokens": out_t,
                        "cache_read_tokens": cache_r,
                        "cache_creation_tokens": cache_w,
                        "cache_details_reported": True,
                        "estimated_list_usd": est_usd,
                        "is_error": False,
                    }
        if (na := clean_int(sd.get("totalNanoAiu"))) is not None:
            self.nano_aiu = na
            self.has_credits = True

    def finalize(self) -> dict[str, Any]:
        """Merge correlated reasoning into requests and emit all buffered session/turn/agent/request rows."""
        self._apply_latest_shutdown_fallback()

        # 1. Emit buffered append-once requests with merged assistant.message reasoning metadata.
        for rk, req in self._requests_by_key.items():
            api_id = req.get("api_call_id")
            if api_id and api_id in self._reasoning_by_api_id:
                rm = self._reasoning_by_api_id[api_id]
                req["thinking_provider"] = rm["thinking_provider"]
                req["thinking_chars"] = rm["thinking_chars"]
                req["thinking_visible_blocks"] = rm["thinking_visible_blocks"]
                req["thinking_encrypted_only_blocks"] = rm["thinking_encrypted_only_blocks"]
                req["thinking_has_signature"] = rm["thinking_has_signature"]
                if req.get("thinking_dropped_blocks") is None:
                    req["thinking_dropped_blocks"] = rm["thinking_dropped_blocks"]
            if api_id and not req.get("message_id") and api_id in self._message_id_by_api_id:
                req["message_id"] = self._message_id_by_api_id[api_id]
            self.sink.emit("requests", req)

        # A terminal event may precede handoffs and route failures for the same key.
        for frow in self._pending_fusions.values():
            frow.setdefault("outcome", "route_failed" if frow.get("ext", {}).get("route_failures") else "incomplete")
            self.sink.emit("fusion_runs", frow)
        self._pending_fusions.clear()
        for prow in self._pending_fusion_phases.values():
            prow.setdefault("status", "incomplete")
            self.sink.emit("fusion_phases", prow)
        self._pending_fusion_phases.clear()

        # 3. Emit mutable session_turns.
        for turn in self._turns.values():
            when = turn.ts or self.started_at or self.last_activity_at
            if when is None:
                continue
            dur_ms = (turn.ended_at - turn.ts) * 1000.0 if (turn.ts and turn.ended_at and turn.ended_at >= turn.ts) else None
            self.sink.emit("session_turns", {
                "session_id": self.session_id,
                "interaction_id": turn.interaction_id,
                "turn_index": turn.turn_index,
                "tool": self.tool,
                "agent_id": turn.agent_id or None,
                "window_id": turn.window_id or None,
                "ts": when,
                "ended_at": turn.ended_at,
                "duration_ms": dur_ms,
                "origin": turn.origin,
                "delivery_mode": turn.delivery_mode,
                "is_autopilot_continuation": turn.is_autopilot_continuation,
                "agent_mode": turn.agent_mode,
                "permission_mode": turn.permission_mode,
                "aborted": turn.aborted,
                "abort_reason": turn.abort_reason,
                "prompt_bytes": turn.prompt_bytes or None,
                "transformed_prompt_bytes": turn.transformed_prompt_bytes or None,
                "has_attachments": turn.has_attachments,
                "attachment_count": turn.attachment_count or None,
                "own_request_count": turn.own_request_count,
                "subagent_request_count": turn.subagent_request_count,
                "tool_call_count": turn.tool_call_count,
                "error_count": turn.error_count,
                "api_error_count": turn.api_error_count,
                "ended_with_api_error": turn.ended_with_api_error,
                "files_changed": turn.files_changed,
                "compactions": turn.compactions,
                "input_tokens": turn.input_tokens,
                "output_tokens": turn.output_tokens,
                "cache_read_tokens": turn.cache_read_tokens,
                "cache_creation_tokens": turn.cache_creation_tokens,
                "thinking_tokens": turn.thinking_tokens,
                "thinking_chars": turn.thinking_chars or None,
                "thinking_visible_blocks": turn.thinking_visible_blocks or None,
                "thinking_encrypted_only_blocks": turn.thinking_encrypted_only_blocks or None,
                "thinking_ms": turn.thinking_ms if turn.thinking_ms > 0 else None,
                "nano_aiu": turn.nano_aiu or None,
                "billed_cost_usd": round(turn.billed_cost_usd, 6) if turn.has_billed else None,
                "estimated_list_usd": round(turn.estimated_list_usd, 6) if turn.has_estimated else None,
                "ext": turn.ext or None,
            })

        # 4. Emit mutable agents.
        for ag in self._agents.values():
            self.sink.emit("agents", {
                "session_id": self.session_id,
                "agent_id": ag.agent_id,
                "tool": self.tool,
                "agent_name": ag.agent_name,
                "agent_display_name": ag.agent_display_name,
                "agent_type": ag.agent_type,
                "description": ag.description,
                "task_blob_hash": ag.task_blob_hash,
                "parent_agent_id": ag.parent_agent_id,
                "parent_tool_call_id": ag.parent_tool_call_id,
                "spawn_depth": ag.spawn_depth,
                "workflow_run_id": ag.workflow_run_id,
                "workflow_phase_id": ag.workflow_phase_id,
                "execution_mode": ag.execution_mode,
                "resumable": ag.resumable,
                "multi_turn": ag.multi_turn,
                "started_at": ag.started_at,
                "ended_at": ag.ended_at,
                "duration_ms": ag.duration_ms,
                "active_ms": ag.active_ms,
                "status": ag.status or "unknown",
                "cancelled": ag.cancelled,
                "requested_model": ag.requested_model,
                "first_dispatched_model": ag.first_dispatched_model,
                "configured_model_preference": ag.configured_model_preference,
                "explicit_model_override": ag.explicit_model_override,
                "model_selection_source": ag.model_selection_source,
                "model": ag.model,
                "model_raw": ag.model_raw,
                "requested_effort": ag.requested_effort,
                "resolved_effort": ag.resolved_effort,
                "requested_context_tier": ag.requested_context_tier,
                "resolved_context_tier": ag.resolved_context_tier,
                "prompt_token_limit": ag.prompt_token_limit,
                "context_window_tokens": ag.context_window_tokens,
                "cwd": ag.cwd,
                "git_branch": ag.git_branch,
                "worktree_path": ag.worktree_path,
                "request_count": ag.request_count,
                "tool_call_count": ag.tool_call_count,
                "input_tokens": ag.input_tokens,
                "output_tokens": ag.output_tokens,
                "cache_read_tokens": ag.cache_read_tokens,
                "cache_creation_tokens": ag.cache_creation_tokens,
                "thinking_tokens": ag.thinking_tokens,
                "nano_aiu": ag.nano_aiu or None,
                "billed_cost_usd": round(ag.billed_cost_usd, 6) if ag.has_billed else None,
                "estimated_list_usd": round(ag.estimated_list_usd, 6) if ag.has_estimated else None,
                "error": ag.error,
                "observed_at": ag.observed_at or self.last_activity_at,
                "ext": ag.ext or None,
            })

        if self.todo_tracker.has_data:
            todo_ts = self.last_activity_at or self.started_at or time.time()
            if emitted := self.todo_tracker.emit_digest(
                self.sink, session_id=self.session_id, tool=self.tool, ts=todo_ts,
            ):
                self.todos_total, self.todos_completed = emitted
            if ext_todos := self.todo_tracker.build_session_ext():
                self.session_ext["todos"] = ext_todos

        # 5. Compute session-level cost quality & capabilities, then emit mutable sessions row.
        token_acct = (
            "exact" if self.has_usage_records
            else "shutdown_only" if self._latest_shutdown is not None
            else "none"
        )
        if not self.has_usage_records and self._latest_shutdown is None:
            self.data_quality = "partial"
            self.quality_reason = "no usage_record or shutdown metrics observed"

        cost_quality = cost_quality_for_session(
            priced_requests=self.priced_requests,
            unpriced_requests=self.unpriced_requests,
            has_billed_usd=self.has_billed_usd,
            has_credits_only=self.has_credits and not self.has_billed_usd,
            has_cache_unreported=False,
        )
        capabilities = build_capabilities(
            token_accounting=token_acct,
            cache_split=self.has_cache_split,
            thinking_blocks=self.has_thinking_blocks,
            subagent_attribution=self.has_subagent_usage or bool(self._agents),
            tool_io=self.has_tool_io,
            permissions=self.has_permissions,
            hooks=self.has_hooks,
            compaction_metrics=self.has_compaction_metrics,
            file_diffs=self.has_file_diffs,
            credits=self.has_credits,
            timings=self.has_timings,
        )
        session_row = {
            "session_id": self.session_id,
            "tool": self.tool,
            "producer": self.producer,
            "cli_version": self.cli_version,
            "client_name": self.client_name,
            "last_client_name": self.last_client_name,
            "source": "transcript",
            "surface": self.surface or ("desktop" if self.tool == "copilot-desktop" else "cli"),
            "data_quality": self.data_quality,
            "quality_reason": self.quality_reason,
            "parent_session_id": self.parent_session_id,
            "parent_agent_task_id": self.parent_agent_task_id,
            "resumed_from": self.resumed_from,
            "merged_into": self.merged_into,
            "fork_count": self.fork_count,
            "mc_session_id": self.mc_session_id,
            "mc_task_id": self.mc_task_id,
            "mc_last_event_id": self.mc_last_event_id,
            "remote_steerable": self.remote_steerable,
            "cwd": self.cwd,
            "project_path": self.project_path or self.git_root or self.cwd,
            "git_root": self.git_root,
            "repository": self.repository,
            "host_type": self.host_type,
            "repository_host": self.repository_host,
            "git_branch": self.git_branch,
            "head_commit": self.head_commit,
            "base_commit": self.base_commit,
            "title": self.title or None,
            "title_source": self.title_source or None,
            "user_named": self.user_named,
            "summary": self.summary,
            "summary_count": self.summary_count,
            "started_at": self.started_at,
            "ended_at": self.ended_at,
            "last_activity_at": self.last_activity_at,
            "end_reason": self.end_reason,
            "resume_count": self.resume_count,
            "pid": self.pid,
            "initial_model": self.initial_model,
            "initial_model_raw": self.initial_model_raw,
            "final_model": self.final_model,
            "final_model_raw": self.final_model_raw,
            "initial_effort": self.initial_effort,
            "initial_context_tier": self.initial_context_tier,
            "auto_tier": self.auto_tier,
            "last_mode": self.last_mode,
            "modes": sorted(self.modes) or None,
            "permission_modes": sorted(self.permission_modes) or None,
            "sandbox_policy_hash": self.sandbox_policy_hash,
            "events_file_bytes": self.events_file_bytes,
            "task_complete": self.task_complete,
            "request_count": self.request_count,
            "turn_count": self._main_turn_counter,
            "tool_call_count": self.tool_call_count,
            "subagent_count": len(self._agents),
            "workflow_run_count": self.workflow_run_count,
            "workflow_failed_count": self.workflow_failed_count,
            "compaction_count": self.compaction_count,
            "error_count": self.error_count,
            "abort_count": self.abort_count,
            "hook_runs": self.hook_runs,
            "hook_failures": self.hook_failures,
            "input_tokens": self.input_tokens,
            "output_tokens": self.output_tokens,
            "cache_read_tokens": self.cache_read_tokens,
            "cache_creation_tokens": self.cache_creation_tokens,
            "thinking_tokens": self.thinking_tokens,
            "nano_aiu": self.nano_aiu or None,
            "premium_requests": self.premium_requests if self.has_premium_requests else None,
            "billed_cost_usd": round(self.billed_cost_usd, 6) if self.has_billed_usd else None,
            "estimated_list_usd": round(self.estimated_list_usd, 6) if self.priced_requests > 0 else None,
            "cost_quality": cost_quality,
            "unpriced_models": sorted(self.unpriced_models) or None,
            "reported_api_ms": self.reported_api_ms,
            "reported_tool_ms": self.reported_tool_ms,
            "lines_added": self.lines_added,
            "lines_removed": self.lines_removed,
            "files_changed": len(self.changed_files),
            "todos_total": self.todos_total,
            "todos_completed": self.todos_completed,
            "pr_refs": sorted(self.pr_refs) or None,
            "commit_refs": sorted(self.commit_refs) or None,
            "issue_refs": sorted(self.issue_refs) or None,
            "models_summary": self.models_summary or None,
            "observed_sources": sorted(self.observed_sources),
            "capabilities": capabilities,
            "rate_limits": self.rate_limits,
            "ext": self.session_ext or None,
        }
        self.sink.emit("sessions", session_row)
        return session_row


class CopilotSessionReader:
    """Cohesive single-pass reader for one ``<copilot-home>/session-state/<session-id>/`` directory."""

    def __init__(
        self,
        sink: V2Sink,
        *,
        observer: SchemaObserver | None = None,
        live_mode: bool = False,
        include_artifacts: bool = True,
    ) -> None:
        self.sink = sink
        self.observer = observer
        self.live_mode = live_mode
        self.include_artifacts = include_artifacts

    def read_session_dir(
        self, session_dir: Path, *, session_id: str | None = None, fallback_ts: float | None = None,
    ) -> dict[str, Any] | None:
        """Read all files inside *session_dir* and emit complete v2 rows. Returns the emitted ``sessions`` row."""
        if not session_dir.is_dir():
            return None
        ws_meta = parse_workspace_yaml(session_dir / "workspace.yaml")
        sid = session_id or clean_str(ws_meta.get("id")) or session_dir.name
        events_path = session_dir / "events.jsonl"
        if not ws_meta and not events_path.is_file() and not (session_dir / "session.db").is_file():
            return None

        reader = CopilotEventsReader(
            sid,
            self.sink,
            observer=self.observer,
            live_mode=self.live_mode,
        )
        reader.apply_workspace_yaml(ws_meta)

        if events_path.is_file():
            reader.feed_file(events_path)

        # Read structured sidecars before finalize() so counts & agents reconcile cleanly!
        custom_db_tables = self._read_session_db(session_dir / "session.db", reader, fallback_ts)
        self._read_checkpoints(session_dir / "checkpoints", reader)
        self._read_recovery(session_dir / "recovery", reader)
        self._read_archived_windows(session_dir / "files" / "history", reader)
        self._read_autopilot_and_analytics(session_dir, reader)
        self._read_policies(session_dir / "policies", reader)
        self._read_detached_shells(session_dir / "detached-shells", reader)
        self._read_input_request_journal(session_dir / "input-request-journal", reader)
        self._read_extensions(session_dir / "extensions", reader)
        self._read_rewind_stores(session_dir, reader)
        self._read_vscode_sidecars(session_dir, reader)
        self._read_plan_md(session_dir / "plan.md", reader)

        if self.include_artifacts:
            self._index_folder(session_dir, reader, custom_db_tables)

        session_row = reader.finalize()

        # Record session_sources provenance for events.jsonl (or workspace.yaml if no events yet).
        primary_file = events_path if events_path.is_file() else (session_dir / "workspace.yaml")
        if primary_file.is_file():
            try:
                st = primary_file.stat()
                self.sink.emit("session_sources", {
                    "source_file": str(primary_file),
                    "session_id": sid,
                    "tool": reader.tool,
                    "reader_version": READER_VERSION,
                    "size_bytes": st.st_size,
                    "mtime": valid_ts(st.st_mtime),
                    "bytes_read": st.st_size,
                    "status": "ok",
                    "indexed_at": time.time(),
                    "extracted_features": sorted(reader.observed_sources),
                })
            except OSError:
                pass
        return session_row

    def read_session_root(self, state_dir: Path, *, limit: int | None = None) -> list[str]:
        """Scan all UUID-named session directories under ``<copilot-home>/session-state/``."""
        if not state_dir.is_dir():
            return []
        sids: list[str] = []
        try:
            entries = sorted(os.scandir(state_dir), key=lambda e: e.name)
        except OSError:
            return []
        for entry in entries:
            if not entry.is_dir(follow_symlinks=False):
                continue
            if not _UUID_DIR_RE.match(entry.name):
                continue
            row = self.read_session_dir(Path(entry.path), session_id=entry.name)
            if row is not None:
                sids.append(entry.name)
                if limit is not None and len(sids) >= limit:
                    break
        return sids

    # ── Sidecar readers ───────────────────────────────────────────────────

    def _read_session_db(self, db_path: Path, reader: CopilotEventsReader, fallback_ts: float | None) -> list[dict[str, Any]]:
        """Read ``todos``, ``todo_deps``, ``inbox_entries``, ``workflow_*`` (ignoring ``factory_*``),
        and inventory agent-created custom SQLite tables."""
        if not db_path.is_file():
            return []
        custom_tables: list[dict[str, Any]] = []
        with open_readonly_snapshot(db_path, "copilot-v2-session-db") as conn:
            if conn is None:
                return []
            reader.observed_sources.add("session.db")
            try:
                tables = {
                    str(r[0])
                    for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
                }

                # 1. Todos + todo_deps (merged with SQL-derived transition timings; emitted in reader.finalize())
                if "todos" in tables:
                    rows = conn.execute(
                        "SELECT id, title, description, status, created_at, updated_at FROM todos ORDER BY created_at, id"
                    ).fetchall()
                    deps: list[tuple[str, str]] = []
                    if "todo_deps" in tables:
                        deps = [(str(r[0]), str(r[1])) for r in conn.execute("SELECT todo_id, depends_on FROM todo_deps")]
                    total = len(rows)
                    completed = sum(1 for r in rows if str(r[3] or "").lower() in ("done", "completed"))
                    reader.todos_total = total
                    reader.todos_completed = completed
                    if rows:
                        reader.todo_tracker.merge_sqlite_snapshot(rows, deps, keep_text=self.sink.keep_text)

                # 2. Legacy inbox_entries
                if "inbox_entries" in tables:
                    cols = {str(r[1]) for r in conn.execute("PRAGMA table_info(inbox_entries)")}
                    sel = [c for c in ("id", "sender_id", "sender_name", "sender_type", "interaction_id", "summary", "sent_at") if c in cols]
                    if sel:
                        inbox_rows = conn.execute(f"SELECT {', '.join(sel)} FROM inbox_entries").fetchall()  # noqa: S608
                        if inbox_rows:
                            when = reader.last_activity_at or reader.started_at or time.time()
                            self.sink.emit("session_digests", {
                                "session_id": reader.session_id,
                                "agent_id": "",
                                "kind": "inbox",
                                "seq": 0,
                                "ts": when,
                                "tool": reader.tool,
                                "title": f"Inbox ({len(inbox_rows)} entries)",
                                "structured": {"count": len(inbox_rows)},
                            })

                # 3. Workflow tables ONLY (explicitly ignore factory_* trigger mirrors to prevent double-counting!)
                if "workflow_runs" in tables:
                    self._read_workflow_tables(conn, tables, reader, fallback_ts)

                # 4. Inventory agent-created custom tables (names + row counts only; never dump private cell values)
                for tname in sorted(tables - _SYSTEM_SESSION_DB_TABLES):
                    try:
                        cnt = int(conn.execute(f'SELECT COUNT(*) FROM "{tname.replace(chr(34), chr(34)*2)}"').fetchone()[0])  # noqa: S608
                    except Exception:  # noqa: BLE001
                        cnt = -1
                    custom_tables.append({"table": tname, "rows": cnt})
            except Exception as exc:  # noqa: BLE001
                log.debug("copilot-v2: session.db read error for %s: %s", reader.session_id, exc)
        return custom_tables

    def _read_workflow_tables(self, conn: Any, tables: set[str], reader: CopilotEventsReader, fallback_ts: float | None) -> None:
        cols = [str(r[1]) for r in conn.execute("PRAGMA table_info(workflow_runs)")]
        col_idx = {c: i for i, c in enumerate(cols)}

        def _get(row: tuple[Any, ...], name: str) -> Any:
            i = col_idx.get(name)
            return row[i] if i is not None else None

        def _jload(val: Any) -> Any:
            if isinstance(val, (dict, list)):
                return val
            if isinstance(val, str) and val.strip():
                try:
                    return json.loads(val)
                except ValueError:
                    return None
            return None

        # Preload phases per run_id
        phases_by_run: dict[str, list[dict[str, Any]]] = defaultdict(list)
        if "workflow_phases" in tables:
            pcols = [str(r[1]) for r in conn.execute("PRAGMA table_info(workflow_phases)")]
            for prow in conn.execute("SELECT * FROM workflow_phases"):
                pm = dict(zip(pcols, prow))
                rid = str(pm.get("run_id") or "")
                if rid:
                    phases_by_run[rid].append(pm)

        journal_counts: Counter[str] = Counter()
        if "workflow_journal" in tables:
            for (rrid,) in conn.execute("SELECT root_run_id FROM workflow_journal"):
                journal_counts[str(rrid or "")] += 1

        progress_counts: Counter[str] = Counter()
        if "workflow_progress" in tables:
            for (rid,) in conn.execute("SELECT run_id FROM workflow_progress"):
                progress_counts[str(rid or "")] += 1

        for row in conn.execute("SELECT * FROM workflow_runs"):
            run_id = clean_str(_get(row, "run_id"))
            if not run_id:
                continue
            status = clean_str(_get(row, "status")) or "unknown"
            reader.workflow_run_count += 1
            if status in ("failed", "error", "limit_reached", "timed_out"):
                reader.workflow_failed_count += 1

            started = valid_ts(_get(row, "started_at_ms") or _get(row, "started_at") or _get(row, "created_at_ms"))
            completed = valid_ts(_get(row, "completed_at_ms") or _get(row, "completed_at"))
            root_id = clean_str(_get(row, "root_run_id")) or run_id

            self.sink.emit("workflow_runs", {
                "session_id": reader.session_id,
                "run_id": run_id,
                "parent_run_id": clean_str(_get(row, "parent_run_id")),
                "root_run_id": root_id,
                "tool": reader.tool,
                "workflow_name": clean_str(_get(row, "workflow_name")),
                "description": clean_str(_get(row, "description"), max_len=500),
                "status": status,
                "owner_extension_id": clean_str(_get(row, "owner_extension_id")),
                "is_authored": bool(_get(row, "owner_extension_id")) if _get(row, "owner_extension_id") is not None else None,
                "initiated_by_tool": clean_str(_get(row, "initiated_by_tool")),
                "approved_by_permission": (
                    bool(_get(row, "approved_by_permission")) if _get(row, "approved_by_permission") is not None else None
                ),
                "attempt": clean_int(_get(row, "attempt")),
                "interrupted": bool(_get(row, "interrupted")) if _get(row, "interrupted") is not None else None,
                "started_at": started,
                "completed_at": completed,
                "elapsed_ms": clean_float(_get(row, "elapsed_ms")),
                "consumed_subagents": clean_int(_get(row, "consumed_subagents")),
                "consumed_nano_aiu": clean_int(_get(row, "consumed_nano_aiu")),
                "journal_entries": journal_counts.get(root_id, 0),
                "progress_events": progress_counts.get(run_id, 0),
                "declared_limits": _jload(_get(row, "declared_limits_json")),
                "approved_limits": _jload(_get(row, "approved_limits_json")),
                "phases": phases_by_run.get(run_id) or _jload(_get(row, "declared_phases_json")),
                "args": _jload(_get(row, "args_json")) if self.sink.keep_text else None,
                "failure": _jload(_get(row, "failure_json")),
                "pause": _jload(_get(row, "pause_json")),
                "error": clean_str(_get(row, "error"), max_len=500),
            })

        # Workflow agents + workflow_agent_observability merged into reader._agents!
        obs_by_agent: dict[tuple[str, str], dict[str, Any]] = {}
        if "workflow_agent_observability" in tables:
            ocols = [str(r[1]) for r in conn.execute("PRAGMA table_info(workflow_agent_observability)")]
            for orow in conn.execute("SELECT * FROM workflow_agent_observability"):
                om = dict(zip(ocols, orow))
                obs_by_agent[(str(om.get("run_id") or ""), str(om.get("agent_id") or ""))] = om

        if "workflow_agents" in tables:
            acols = [str(r[1]) for r in conn.execute("PRAGMA table_info(workflow_agents)")]
            for arow in conn.execute("SELECT * FROM workflow_agents"):
                am = dict(zip(acols, arow))
                rid = clean_str(am.get("run_id")) or ""
                aid = clean_str(am.get("agent_id"))
                if not aid:
                    continue
                ag = reader._get_or_create_agent(aid, valid_ts(am.get("started_at_ms")))
                ag.workflow_run_id = rid or ag.workflow_run_id
                ag.workflow_phase_id = clean_str(am.get("phase_id")) or ag.workflow_phase_id
                ag.parent_tool_call_id = clean_str(am.get("tool_call_id")) or ag.parent_tool_call_id
                ag.agent_display_name = clean_str(am.get("label")) or ag.agent_display_name
                ag.agent_type = clean_str(am.get("agent_type")) or ag.agent_type
                if st := clean_str(am.get("status")):
                    ag.status = st
                    if st == "cancelled":
                        ag.cancelled = True
                if rm := clean_str(am.get("requested_model")):
                    ag.requested_model, _ = canonicalize_model(rm)
                if fm := clean_str(am.get("resolved_model")):
                    ag.model, ag.model_raw = canonicalize_model(fm)
                if s_ts := valid_ts(am.get("started_at_ms")):
                    ag.started_at = min(ag.started_at, s_ts) if ag.started_at else s_ts
                if c_ts := valid_ts(am.get("completed_at_ms")):
                    ag.ended_at = max(ag.ended_at, c_ts) if ag.ended_at else c_ts
                if (ams := clean_float(am.get("active_ms"))) is not None:
                    ag.active_ms = ams

                if obs := obs_by_agent.get((rid, aid)):
                    ag.requested_effort = clean_str(obs.get("requested_effort") or obs.get("requested_reasoning_effort")) or ag.requested_effort
                    ag.resolved_effort = clean_str(obs.get("resolved_effort") or obs.get("resolved_reasoning_effort")) or ag.resolved_effort
                    ag.requested_context_tier = clean_str(obs.get("requested_context_tier")) or ag.requested_context_tier
                    ag.resolved_context_tier = clean_str(obs.get("resolved_context_tier")) or ag.resolved_context_tier
                    ag.prompt_token_limit = clean_int(obs.get("prompt_token_limit")) or ag.prompt_token_limit
                    ag.context_window_tokens = clean_int(obs.get("context_window_tokens")) or ag.context_window_tokens

        # Workflow credit charges + attribution
        attr_by_charge: dict[tuple[str, str], str] = {}
        if "workflow_credit_charge_attribution" in tables:
            ccols = [str(r[1]) for r in conn.execute("PRAGMA table_info(workflow_credit_charge_attribution)")]
            if {"run_id", "charge_id", "agent_id"} <= set(ccols):
                for rid, cid, aid in conn.execute("SELECT run_id, charge_id, agent_id FROM workflow_credit_charge_attribution"):
                    if rid and cid and aid:
                        attr_by_charge[(str(rid), str(cid))] = str(aid)

        if "workflow_credit_charges" in tables:
            wcols = [str(r[1]) for r in conn.execute("PRAGMA table_info(workflow_credit_charges)")]
            when_fallback = fallback_ts or reader.started_at or reader.last_activity_at or time.time()
            for crow in conn.execute("SELECT * FROM workflow_credit_charges"):
                cm = dict(zip(wcols, crow))
                rid = clean_str(cm.get("run_id"))
                cid = clean_str(cm.get("charge_id"))
                if not rid or not cid:
                    continue
                aid = clean_str(cm.get("agent_id")) or attr_by_charge.get((rid, cid))
                nano = clean_int(cm.get("nano_aiu"))
                ts = valid_ts(cm.get("recorded_at") or cm.get("created_at") or cm.get("ts")) or when_fallback
                self.sink.emit("workflow_credit_charges", {
                    "session_id": reader.session_id,
                    "run_id": rid,
                    "charge_id": cid,
                    "agent_id": aid,
                    "ts": ts,
                    "nano_aiu": nano,
                })

    def _read_checkpoints(self, cp_dir: Path, reader: CopilotEventsReader) -> None:
        if not cp_dir.is_dir():
            return
        reader.observed_sources.add("checkpoints")
        for p in sorted(cp_dir.glob("*.md")):
            if p.name.lower() == "index.md":
                continue
            m = _CHECKPOINT_NUM_RE.match(p.name)
            seq = int(m.group(1)) if m else 0
            try:
                st = p.stat()
                text = p.read_text(encoding="utf-8", errors="replace")
            except OSError:
                continue
            when = valid_ts(st.st_mtime) or reader.last_activity_at or reader.started_at or time.time()
            blob_hash = self.sink.store_blob(text, content_kind="checkpoint", ts=when)
            title = (m.group(2).replace("-", " ").strip() if (m and m.group(2)) else p.stem)
            self.sink.emit("session_digests", {
                "session_id": reader.session_id,
                "agent_id": "",
                "kind": "checkpoint",
                "seq": seq,
                "ts": when,
                "tool": reader.tool,
                "title": title[:200],
                "preview": (redact_text(text)[:500] if self.sink.keep_text else None),
                "blob_hash": blob_hash,
                "size_bytes": st.st_size,
            })

    def _read_recovery(self, rec_dir: Path, reader: CopilotEventsReader) -> None:
        agents_dir = rec_dir / "agents"
        if not agents_dir.is_dir():
            return
        reader.observed_sources.add("recovery")
        for cp_file in sorted(agents_dir.glob("*/checkpoint.json")):
            agent_id = decode_hex_agent_dir(cp_file.parent.name)
            try:
                st = cp_file.stat()
                obj = json.loads(cp_file.read_text(encoding="utf-8", errors="replace"))
            except (OSError, ValueError):
                continue
            if not isinstance(obj, Mapping):
                continue
            when = valid_ts(st.st_mtime) or reader.last_activity_at or reader.started_at or time.time()
            cp = obj.get("checkpoint") if isinstance(obj.get("checkpoint"), Mapping) else {}
            body = cp.get("body") if isinstance(cp.get("body"), str) else ""
            blob_hash = self.sink.store_blob(body, content_kind="recovery_checkpoint", ts=when) if body else None
            rev = clean_int(obj.get("revision") or cp.get("revision")) or 0
            self.sink.emit("compactions_and_rollovers", {
                "session_id": reader.session_id,
                "event_id": f"recovery:{agent_id}:{rev}",
                "ts": when,
                "tool": reader.tool,
                "agent_id": agent_id or None,
                "kind": "rollover_checkpoint",
                "success": True,
                "window_id": clean_str(obj.get("writer_window")),
                "prev_window_id": clean_str(cp.get("source_window")),
                "revision": rev,
                "history_position_event_id": clean_str(cp.get("history_position")),
                "summary_blob_hash": blob_hash,
            })
            if body:
                self.sink.emit("session_digests", {
                    "session_id": reader.session_id,
                    "agent_id": agent_id,
                    "kind": "recovery_checkpoint",
                    "seq": rev,
                    "ts": when,
                    "tool": reader.tool,
                    "title": f"Recovery checkpoint rev {rev}",
                    "preview": (redact_text(body)[:500] if self.sink.keep_text else None),
                    "blob_hash": blob_hash,
                    "size_bytes": len(body.encode("utf-8", errors="replace")),
                })

    def _read_archived_windows(self, hist_dir: Path, reader: CopilotEventsReader) -> None:
        agents_dir = hist_dir / "agents"
        if not agents_dir.is_dir():
            return
        reader.observed_sources.add("files/history")
        for win_file in sorted(agents_dir.glob("*/windows/*.json")):
            agent_id = decode_hex_agent_dir(win_file.parent.parent.name)
            try:
                st = win_file.stat()
                obj = json.loads(win_file.read_text(encoding="utf-8", errors="replace"))
            except (OSError, ValueError):
                continue
            if not isinstance(obj, Mapping):
                continue
            when = valid_ts(st.st_mtime) or reader.last_activity_at or reader.started_at or time.time()
            items = obj.get("items") if isinstance(obj.get("items"), list) else []
            seq = int(win_file.stem) if win_file.stem.isdigit() else 0
            self.sink.emit("session_digests", {
                "session_id": reader.session_id,
                "agent_id": agent_id,
                "kind": "archived_window",
                "seq": seq,
                "ts": when,
                "tool": reader.tool,
                "title": f"Archived window {win_file.stem}",
                "size_bytes": st.st_size,
                "structured": {
                    "window_id": clean_str(obj.get("id")),
                    "agent_session_id": clean_str(obj.get("agent_session_id")),
                    "item_count": len(items),
                },
            })

    def _read_autopilot_and_analytics(self, session_dir: Path, reader: CopilotEventsReader) -> None:
        auto_path = session_dir / "autopilot-objective.json"
        analytics_path = session_dir / "task-analytics.json"
        open_task: Mapping[str, Any] = {}
        if analytics_path.is_file():
            try:
                raw_a = json.loads(analytics_path.read_text(encoding="utf-8", errors="replace"))
                if isinstance(raw_a, Mapping) and isinstance(raw_a.get("openTask"), Mapping):
                    open_task = raw_a["openTask"]
                    reader.observed_sources.add("task-analytics.json")
            except (OSError, ValueError):
                pass
        if not auto_path.is_file():
            return
        try:
            raw_o = json.loads(auto_path.read_text(encoding="utf-8", errors="replace"))
        except (OSError, ValueError):
            return
        if not isinstance(raw_o, Mapping):
            return
        reader.observed_sources.add("autopilot-objective.json")
        cur = raw_o.get("current") if isinstance(raw_o.get("current"), Mapping) else raw_o
        obj_id = clean_int(cur.get("id"))
        if obj_id is None:
            return
        obj_text = cur.get("objective") if isinstance(cur.get("objective"), str) else ""
        comp_summary = cur.get("completionSummary") if isinstance(cur.get("completionSummary"), str) else ""
        created = valid_ts(cur.get("createdAt"))
        updated = valid_ts(cur.get("updatedAt"))
        comp_blob = self.sink.store_blob(comp_summary, content_kind="autopilot_summary", ts=updated or created) if comp_summary else None
        self.sink.emit("autopilot_objectives", {
            "session_id": reader.session_id,
            "objective_id": obj_id,
            "status": clean_str(cur.get("status")) or "unknown",
            "autopilot_origin": clean_str(cur.get("autopilotOrigin")),
            "turn_count": clean_int(cur.get("turnCount")),
            "continuation_count": clean_int(cur.get("continuationCount")),
            "resume_count": clean_int(cur.get("resumeCount")),
            "token_count": clean_int(cur.get("tokenCount")),
            # Parse creditCountNanoAiu string safely to 64-bit int!
            "credit_count_nano_aiu": clean_int(cur.get("creditCountNanoAiu")),
            "pause_reason": clean_str(cur.get("pauseReason")),
            "anchor_event_id": clean_str(open_task.get("anchorEventId")),
            "last_turn_event_id": clean_str(open_task.get("lastTurnEventId")),
            "unresolved_boundaries": clean_int(open_task.get("unresolvedBoundaries")),
            "created_at": created,
            "updated_at": updated,
            "objective_preview": (redact_text(obj_text)[:500] if (obj_text and self.sink.keep_text) else None),
            "completion_summary_blob_hash": comp_blob,
        })

    def _read_policies(self, pol_dir: Path, reader: CopilotEventsReader) -> None:
        if not pol_dir.is_dir():
            return
        reader.observed_sources.add("policies")
        for p in sorted(pol_dir.glob("*.json")):
            try:
                st = p.stat()
                obj = json.loads(p.read_text(encoding="utf-8", errors="replace"))
            except (OSError, ValueError):
                continue
            reader.sandbox_policy_hash = p.stem
            when = valid_ts(st.st_mtime) or reader.last_activity_at or reader.started_at or time.time()
            reader._emit_config_event(
                event_id=f"policy:{p.stem}",
                ts=when,
                kind="policy_snapshot",
                detail=bound_ext_value(obj) if isinstance(obj, Mapping) else {"hash": p.stem},
            )

    def _read_detached_shells(self, ds_dir: Path, reader: CopilotEventsReader) -> None:
        if not ds_dir.is_dir():
            return
        reader.observed_sources.add("detached-shells")
        for p in sorted(ds_dir.glob("*.lease.json")):
            try:
                st = p.stat()
                obj = json.loads(p.read_text(encoding="utf-8", errors="replace"))
            except (OSError, ValueError):
                continue
            if not isinstance(obj, Mapping):
                continue
            when = valid_ts(obj.get("createdUnixMs")) or valid_ts(st.st_mtime) or reader.last_activity_at or time.time()
            sid = clean_str(obj.get("shellId")) or p.stem
            reader._emit_config_event(
                event_id=f"detached_shell:{sid}",
                ts=when,
                kind="detached_shell_lease",
                detail=bound_ext_value(obj),
            )

    def _read_input_request_journal(self, j_dir: Path, reader: CopilotEventsReader) -> None:
        if not j_dir.is_dir():
            return
        reader.observed_sources.add("input-request-journal")
        for p in sorted(j_dir.glob("*/*.json")):
            try:
                st = p.stat()
                obj = json.loads(p.read_text(encoding="utf-8", errors="replace"))
            except (OSError, ValueError):
                continue
            if not isinstance(obj, Mapping):
                continue
            when = valid_ts(st.st_mtime) or reader.last_activity_at or reader.started_at or time.time()
            rid = clean_str(obj.get("requestId")) or p.stem
            reader._emit_config_event(
                event_id=f"irj:{rid}",
                ts=when,
                kind="input_request_journal",
                interaction_id=p.parent.name,
                detail=bound_ext_value(obj),
            )

    def _read_extensions(self, ext_dir: Path, reader: CopilotEventsReader) -> None:
        if not ext_dir.is_dir():
            return
        reader.observed_sources.add("extensions")
        for entry in sorted(ext_dir.iterdir()):
            if not entry.is_dir():
                continue
            mjs = entry / "extension.mjs"
            if not mjs.is_file():
                continue
            try:
                st = mjs.stat()
                src = mjs.read_text(encoding="utf-8", errors="replace")
            except OSError:
                continue
            when = valid_ts(st.st_mtime) or reader.last_activity_at or reader.started_at or time.time()
            blob_hash = self.sink.store_blob(src, content_kind="extension_source", ts=when)
            is_workflow = (entry / ".authored-workflow").exists()
            reader._emit_config_event(
                event_id=f"ext:{entry.name}",
                ts=when,
                kind="authored_workflow_extension" if is_workflow else "session_extension",
                content_blob_hash=blob_hash,
                detail={"name": entry.name, "is_authored_workflow": is_workflow, "size_bytes": st.st_size},
            )

    def _read_rewind_stores(self, session_dir: Path, reader: CopilotEventsReader) -> None:
        """Read BOTH current ``rewind-file-snapshots/tracking.json`` AND legacy ``rewind-snapshots/index.json``."""
        # 1. Current rewind-file-snapshots/tracking.json (Fix Layout 14 Bug 11!)
        tracking_path = session_dir / "rewind-file-snapshots" / "tracking.json"
        if tracking_path.is_file():
            try:
                st = tracking_path.stat()
                obj = json.loads(tracking_path.read_text(encoding="utf-8", errors="replace"))
            except (OSError, ValueError):
                obj = None
            if isinstance(obj, Mapping):
                reader.observed_sources.add("rewind-file-snapshots")
                when = valid_ts(st.st_mtime) or reader.last_activity_at or reader.started_at or time.time()
                tracking = obj.get("tracking")
                if isinstance(tracking, bool):
                    reader._emit_config_event(
                        event_id="rewind:tracking",
                        ts=when,
                        kind="rewind_tracking_state",
                        detail={"schema": clean_int(obj.get("schema")), "tracking": tracking},
                    )
                elif isinstance(tracking, Mapping):
                    entries: Any = tracking.items()
                    for k, v in entries:
                        if isinstance(v, Mapping):
                            fp = clean_str(v.get("path") or v.get("filePath") or (k if isinstance(k, str) else None))
                            bhash = clean_str(v.get("backupHash") or v.get("hash") or v.get("initialHash"))
                            if fp:
                                reader._emit_file_event(
                                    ts=valid_ts(v.get("timestamp")) or when,
                                    agent_id="", interaction_id=None, turn_index=None,
                                    tool_call_id=None, tool_name="rewind-file-snapshots",
                                    action="rewind_snapshot", path=fp,
                                    before_source="rewind-file-snapshots",
                                    detail={"backup_hash": bhash} if bhash else None,
                                    source="rewind_tracking", snapshot_id=str(k),
                                )
                elif isinstance(tracking, list):
                    for idx, v in enumerate(tracking):
                        if isinstance(v, Mapping):
                            fp = clean_str(v.get("path") or v.get("filePath"))
                            bhash = clean_str(v.get("backupHash") or v.get("hash") or v.get("initialHash"))
                            if fp:
                                reader._emit_file_event(
                                    ts=valid_ts(v.get("timestamp")) or when,
                                    agent_id="", interaction_id=None, turn_index=None,
                                    tool_call_id=None, tool_name="rewind-file-snapshots",
                                    action="rewind_snapshot", path=fp,
                                    before_source="rewind-file-snapshots",
                                    detail={"backup_hash": bhash} if bhash else None,
                                    source="rewind_tracking", snapshot_id=str(idx),
                                )

        # 2. Legacy rewind-snapshots/index.json (also check rewind-file-snapshots/index.json for older builds)
        for rel in ("rewind-snapshots/index.json", "rewind-file-snapshots/index.json"):
            idx_path = session_dir / rel
            if not idx_path.is_file():
                continue
            try:
                st = idx_path.stat()
                obj = json.loads(idx_path.read_text(encoding="utf-8", errors="replace"))
            except (OSError, ValueError):
                continue
            if not isinstance(obj, Mapping):
                continue
            reader.observed_sources.add(rel.split("/", 1)[0])
            snaps = obj.get("snapshots") if isinstance(obj.get("snapshots"), list) else []
            for idx, snap in enumerate(snaps):
                if not isinstance(snap, Mapping):
                    continue
                snap_id = clean_str(snap.get("snapshotId") or snap.get("eventId")) or f"snap-{idx}"
                when = valid_ts(snap.get("timestamp")) or valid_ts(st.st_mtime) or reader.last_activity_at or time.time()
                reader._emit_config_event(
                    event_id=f"rewind:{snap_id}",
                    ts=when,
                    kind="rewind_point",
                    trigger="snapshot",
                    detail={
                        "snapshot_id": snap_id,
                        "event_id": clean_str(snap.get("eventId")),
                        "file_count": clean_int(snap.get("fileCount")),
                        "git_commit": clean_str(snap.get("gitCommit")),
                        "git_branch": clean_str(snap.get("gitBranch")),
                    },
                )
                backups = snap.get("backupHashes")
                if isinstance(backups, Mapping):
                    for fp, bh in backups.items():
                        reader._emit_file_event(
                            ts=when, agent_id="", interaction_id=None, turn_index=None,
                            tool_call_id=None, tool_name="rewind-snapshots",
                            action="rewind_snapshot", path=str(fp),
                            before_source="rewind-snapshots",
                            detail={"backup_id": str(bh), "snapshot_id": snap_id},
                            source="rewind_index", snapshot_id=snap_id,
                        )

    def _read_vscode_sidecars(self, session_dir: Path, reader: CopilotEventsReader) -> None:
        meta_path = session_dir / "vscode.metadata.json"
        if meta_path.is_file():
            try:
                obj = json.loads(meta_path.read_text(encoding="utf-8", errors="replace"))
            except (OSError, ValueError):
                obj = None
            if isinstance(obj, Mapping):
                reader.observed_sources.add("vscode.metadata.json")
                reader.surface = reader.surface or "vscode"
                wf = obj.get("workspaceFolder") if isinstance(obj.get("workspaceFolder"), Mapping) else {}
                if fp := clean_str(wf.get("folderPath")):
                    reader.cwd = reader.cwd or fp
                    reader.project_path = reader.project_path or project_root(fp) or fp
                rp = obj.get("repositoryProperties") if isinstance(obj.get("repositoryProperties"), Mapping) else {}
                if rpath := clean_str(rp.get("repositoryPath")):
                    reader.git_root = reader.git_root or rpath
                if br := clean_str(rp.get("branchName")):
                    reader.git_branch = reader.git_branch or br
                if bc := clean_str(rp.get("baseCommit")):
                    reader.base_commit = reader.base_commit or bc
                if fum := clean_str(obj.get("firstUserMessage")):
                    reader._set_title(fum, PROMPT)

        req_meta = session_dir / "vscode.requests.metadata.json"
        if req_meta.is_file():
            try:
                st = req_meta.stat()
                arr = json.loads(req_meta.read_text(encoding="utf-8", errors="replace"))
            except (OSError, ValueError):
                arr = None
            if isinstance(arr, list) and arr:
                reader.observed_sources.add("vscode.requests.metadata.json")
                when = valid_ts(st.st_mtime) or reader.last_activity_at or time.time()
                reader._emit_config_event(
                    event_id="vscode:requests.metadata",
                    ts=when,
                    kind="vscode_requests_metadata",
                    detail={"count": len(arr)},
                )

    def _read_plan_md(self, plan_path: Path, reader: CopilotEventsReader) -> None:
        if not plan_path.is_file():
            return
        try:
            st = plan_path.stat()
            text = plan_path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            return
        reader.observed_sources.add("plan.md")
        when = valid_ts(st.st_mtime) or reader.last_activity_at or reader.started_at or time.time()
        blob_hash = self.sink.store_blob(text, content_kind="plan", ts=when)
        self.sink.emit("session_digests", {
            "session_id": reader.session_id,
            "agent_id": "",
            "kind": "plan",
            "seq": 0,
            "ts": when,
            "tool": reader.tool,
            "title": "Session plan",
            "preview": (redact_text(text)[:500] if self.sink.keep_text else None),
            "blob_hash": blob_hash,
            "size_bytes": st.st_size,
        })

    def _index_folder(
        self, session_dir: Path, reader: CopilotEventsReader, custom_db_tables: list[dict[str, Any]]
    ) -> None:
        sig, total, total_bytes, artifacts = recursive_folder_signature(session_dir)
        now = time.time()
        self.sink.emit("session_folders", {
            "session_id": reader.session_id,
            "tool": reader.tool,
            "folder": str(session_dir),
            "recursive_signature": sig,
            "files_total": total,
            "bytes_total": total_bytes,
            "custom_db_tables": custom_db_tables or None,
            "scanned_at": now,
        })
        for art in artifacts[:2000]:
            self.sink.emit("session_artifacts", {
                "session_id": reader.session_id,
                "tool": reader.tool,
                "rel_path": art["rel_path"],
                "category": art["category"],
                "agent_id": art["agent_id"],
                "size_bytes": art["size_bytes"],
                "mtime": art["mtime"],
            })


class CopilotStoreV2Reader:
    """Persisted-watermark reader for ``session-store.db`` and ``data.db``.

    Fixes Layout 14 Bug 3 & Bug 7:
    - Persists per-table SQLite ``rowid`` watermarks in *watermark_state* so restarts never
      re-emit or overwrite ``events.jsonl``-backed sessions.
    - Never applies a model-prefix whitelist (uses uniform ``canonicalize_model``).
    - Reads ``session_refs`` for ``pr``, ``commit``, AND ``issue`` refs.
    - Reads ``data.db.chat_parent_links`` into ``session_aliases`` and parent metadata.
    """

    def __init__(
        self,
        sink: V2Sink,
        *,
        tool: str = "copilot-cli",
        surface: str = "cli",
        observer: SchemaObserver | None = None,
        watermark_state: dict[str, int] | None = None,
    ) -> None:
        self.sink = sink
        self.tool = tool
        self.surface = surface
        self.observer = observer
        self.watermarks: dict[str, int] = dict(watermark_state or {})

    def read_session_store(
        self,
        db_path: Path,
        *,
        event_backed_sessions: set[str] | frozenset[str] = frozenset(),
    ) -> dict[str, int]:
        """Ingest fallback sessions + usage + refs + checkpoints from ``session-store.db``."""
        counts: dict[str, int] = {"sessions": 0, "requests": 0, "turns": 0, "refs": 0, "checkpoints": 0}
        if not db_path.is_file():
            return counts
        conn = open_readonly(db_path, "copilot-v2-store")
        if conn is None:
            return counts
        try:
            tables = {
                str(r[0])
                for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
            }

            # 1. session_refs (pr, commit, AND issue refs!) grouped by session_id
            refs_by_sid: dict[str, dict[str, set[str]]] = defaultdict(lambda: {"pr": set(), "commit": set(), "issue": set()})
            if "session_refs" in tables:
                cols = {str(r[1]) for r in conn.execute("PRAGMA table_info(session_refs)")}
                if {"session_id", "ref_type", "ref_value"} <= cols:
                    wm = self.watermarks.get("session_refs", 0)
                    max_rid = wm
                    for rid, sid, rtype, rval in conn.execute(
                        "SELECT rowid, session_id, ref_type, ref_value FROM session_refs WHERE rowid > ? ORDER BY rowid",
                        (wm,),
                    ):
                        max_rid = max(max_rid, int(rid))
                        if not sid or not rval:
                            continue
                        rt = str(rtype or "").lower()
                        if rt in ("pr", "commit", "issue"):
                            refs_by_sid[str(sid)][rt].add(str(rval))
                            counts["refs"] += 1
                    self.watermarks["session_refs"] = max_rid

            # 2. Fallback sessions (ONLY for sessions NOT backed by events.jsonl -> never clobbers!)
            if "sessions" in tables:
                cols = [str(r[1]) for r in conn.execute("PRAGMA table_info(sessions)")]
                wm = self.watermarks.get("sessions", 0)
                max_rid = wm
                for row in conn.execute("SELECT rowid, * FROM sessions WHERE rowid > ? ORDER BY rowid", (wm,)):  # noqa: S608
                    rid = int(row[0])
                    max_rid = max(max_rid, rid)
                    sm = dict(zip(cols, row[1:]))
                    sid = clean_str(sm.get("id"))
                    if not sid or sid in event_backed_sessions:
                        continue
                    cwd = clean_str(sm.get("cwd"))
                    started = valid_ts(sm.get("created_at"))
                    updated = valid_ts(sm.get("updated_at"))
                    srefs = refs_by_sid.get(sid, {"pr": set(), "commit": set(), "issue": set()})
                    self.sink.emit("sessions", {
                        "session_id": sid,
                        "tool": self.tool,
                        "source": "store",
                        "surface": self.surface,
                        "data_quality": "store_only",
                        "quality_reason": "session folder absent; reconstructed from session-store.db",
                        "cwd": cwd,
                        "project_path": (project_root(cwd) or cwd) if cwd else None,
                        "repository": clean_str(sm.get("repository")),
                        "host_type": clean_str(sm.get("host_type")),
                        "git_branch": clean_str(sm.get("branch")),
                        "title": clean_title(sm.get("summary")) or None,
                        "title_source": TOOL if clean_title(sm.get("summary")) else None,
                        "summary": clean_str(sm.get("summary"), max_len=1000),
                        "started_at": started,
                        "last_activity_at": updated or started,
                        "pr_refs": sorted(srefs["pr"]) or None,
                        "commit_refs": sorted(srefs["commit"]) or None,
                        "issue_refs": sorted(srefs["issue"]) or None,
                        "observed_sources": ["session-store.db"],
                        "capabilities": build_capabilities(token_accounting="none"),
                    })
                    counts["sessions"] += 1
                self.watermarks["sessions"] = max_rid

            # 3. assistant_usage_events for non-event-backed sessions (NO prefix whitelist!)
            if "assistant_usage_events" in tables:
                cols = [str(r[1]) for r in conn.execute("PRAGMA table_info(assistant_usage_events)")]
                wm = self.watermarks.get("assistant_usage_events", 0)
                max_rid = wm
                for row in conn.execute(
                    "SELECT rowid, * FROM assistant_usage_events WHERE rowid > ? ORDER BY rowid", (wm,)
                ):
                    rid = int(row[0])
                    max_rid = max(max_rid, rid)
                    um = dict(zip(cols, row[1:]))
                    sid = clean_str(um.get("session_id"))
                    if not sid or sid in event_backed_sessions:
                        continue
                    ts = valid_ts(um.get("created_at") or um.get("timestamp") or um.get("ts"))
                    if ts is None:
                        continue
                    canon, raw = canonicalize_model(um.get("model"))
                    in_t = clean_int(um.get("input_tokens")) or 0
                    out_t = clean_int(um.get("output_tokens")) or 0
                    cr_t = clean_int(um.get("cache_read_tokens")) or 0
                    cw_t = clean_int(um.get("cache_write_tokens")) or 0
                    uncached = max(0, in_t - cr_t - cw_t)
                    est_usd, _ = estimate_request_cost(canon, uncached, out_t, cr_t, cw_t, ts=ts)
                    self.sink.emit("requests", {
                        "session_id": sid,
                        "request_key": f"store:{rid}",
                        "ts": ts,
                        "tool": self.tool,
                        "source": "store",
                        "model": canon,
                        "model_raw": raw,
                        "input_tokens": uncached,
                        "output_tokens": out_t,
                        "cache_read_tokens": cr_t,
                        "cache_creation_tokens": cw_t,
                        "cache_details_reported": True,
                        "premium_multiplier": clean_float(um.get("cost")),
                        "estimated_list_usd": est_usd,
                        "duration_ms": clean_float(um.get("duration")),
                        "is_error": False,
                    })
                    counts["requests"] += 1
                self.watermarks["assistant_usage_events"] = max_rid

            # 4. Turns for non-event-backed sessions
            if "turns" in tables:
                cols = [str(r[1]) for r in conn.execute("PRAGMA table_info(turns)")]
                wm = self.watermarks.get("turns", 0)
                max_rid = wm
                for row in conn.execute("SELECT rowid, * FROM turns WHERE rowid > ? ORDER BY rowid", (wm,)):
                    rid = int(row[0])
                    max_rid = max(max_rid, rid)
                    tm = dict(zip(cols, row[1:]))
                    sid = clean_str(tm.get("session_id"))
                    if not sid or sid in event_backed_sessions:
                        continue
                    ts = valid_ts(tm.get("timestamp") or tm.get("created_at"))
                    if ts is None:
                        continue
                    t_idx = clean_int(tm.get("turn_index")) or 0
                    umsg = tm.get("user_message") if isinstance(tm.get("user_message"), str) else ""
                    amsg = tm.get("assistant_response") if isinstance(tm.get("assistant_response"), str) else ""
                    if umsg:
                        bh = self.sink.store_blob(umsg, content_kind="user_message", ts=ts)
                        self.sink.emit("session_messages", {
                            "session_id": sid, "message_key": f"store-u:{rid}", "ts": ts,
                            "tool": self.tool, "turn_index": t_idx, "role": "user", "source": "store",
                            "text_bytes": len(umsg.encode("utf-8", errors="replace")),
                            "text": (redact_text(umsg)[:INLINE_TEXT_PREVIEW_MAX] if self.sink.keep_text else None),
                            "blob_hash": bh,
                        })
                    if amsg:
                        bh = self.sink.store_blob(amsg, content_kind="assistant_message", ts=ts)
                        self.sink.emit("session_messages", {
                            "session_id": sid, "message_key": f"store-a:{rid}", "ts": ts,
                            "tool": self.tool, "turn_index": t_idx, "role": "assistant", "source": "store",
                            "text_bytes": len(amsg.encode("utf-8", errors="replace")),
                            "text": (redact_text(amsg)[:INLINE_TEXT_PREVIEW_MAX] if self.sink.keep_text else None),
                            "blob_hash": bh,
                        })
                    counts["turns"] += 1
                self.watermarks["turns"] = max_rid

            # 5. Checkpoints digests for non-event-backed sessions
            if "checkpoints" in tables:
                cols = [str(r[1]) for r in conn.execute("PRAGMA table_info(checkpoints)")]
                wm = self.watermarks.get("checkpoints", 0)
                max_rid = wm
                for row in conn.execute("SELECT rowid, * FROM checkpoints WHERE rowid > ? ORDER BY rowid", (wm,)):
                    rid = int(row[0])
                    max_rid = max(max_rid, rid)
                    cm = dict(zip(cols, row[1:]))
                    sid = clean_str(cm.get("session_id"))
                    if not sid or sid in event_backed_sessions:
                        continue
                    ts = valid_ts(cm.get("created_at")) or time.time()
                    overview = cm.get("overview") if isinstance(cm.get("overview"), str) else ""
                    bh = self.sink.store_blob(overview, content_kind="checkpoint", ts=ts) if overview else None
                    self.sink.emit("session_digests", {
                        "session_id": sid,
                        "agent_id": "",
                        "kind": "checkpoint",
                        "seq": clean_int(cm.get("checkpoint_number")) or rid,
                        "ts": ts,
                        "tool": self.tool,
                        "title": clean_str(cm.get("title"), max_len=200),
                        "preview": (redact_text(overview)[:500] if (overview and self.sink.keep_text) else None),
                        "blob_hash": bh,
                        "size_bytes": len(overview.encode("utf-8", errors="replace")) if overview else None,
                    })
                    counts["checkpoints"] += 1
                self.watermarks["checkpoints"] = max_rid
        finally:
            conn.close()
        return counts

    def read_data_db(self, data_db_path: Path) -> int:
        """Read ``data.db.chat_parent_links`` into ``session_aliases`` (returns emitted link count)."""
        if not data_db_path.is_file():
            return 0
        conn = open_readonly(data_db_path, "copilot-v2-data-db")
        if conn is None:
            return 0
        emitted = 0
        try:
            tables = {
                str(r[0])
                for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
            }
            if "chat_parent_links" not in tables:
                return 0
            cols = [str(r[1]) for r in conn.execute("PRAGMA table_info(chat_parent_links)")]
            now = time.time()
            for row in conn.execute("SELECT * FROM chat_parent_links"):
                m = dict(zip(cols, row))
                child = clean_str(m.get("child_session_id") or m.get("session_id") or m.get("chat_id"))
                parent = clean_str(m.get("parent_session_id") or m.get("parent_chat_id"))
                if not child or not parent:
                    continue
                when = valid_ts(m.get("created_at") or m.get("timestamp")) or now
                self.sink.emit("session_aliases", {
                    "alias_type": "copilot_parent_link",
                    "alias_id": f"{parent}->{child}",
                    "session_id": child,
                    "tool": self.tool,
                    "first_seen_at": when,
                    "detail": {"parent_session_id": parent, "child_session_id": child},
                })
                emitted += 1
        finally:
            conn.close()
        return emitted
