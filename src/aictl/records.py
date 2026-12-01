# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""Shared record types and helpers for collected observations."""

from __future__ import annotations

import fnmatch
import hashlib
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .data.provenance import SOURCE_RANK
from .data.provenance import row_provenance as row_provenance
from .data.provenance import usage_provenance as usage_provenance

# The source of a row read from GitHub Copilot's session-store.db for a session aictl has no
# events.jsonl of (see aictl.ingesters.copilot_store_content). Like "transcript", it is the tool's own record.
COPILOT_STORE_SOURCE = "copilot-session-store"


class SystemSnapshotRow:
    """One global system snapshot row (was MetricsRow).

    Accepts both new field names (cpu_percent, memory_used_mb) and
    old field names (cpu, mem_mb) for backward compatibility.
    """

    __slots__ = (
        "ts",
        "cpu_percent",
        "cpu_per_core",
        "memory_used_mb",
        "memory_total_mb",
        "active_sessions",
        "active_processes",
        "ai_token_rate",
        "files",
        "tokens",
        "mcp",
        "mem_tokens",
        "memory_entries",
        "live_sessions",
        "live_tokens",
        "live_in_rate",
        "live_out_rate",
    )

    def __init__(
        self,
        ts: float,
        cpu_percent: float = 0.0,
        cpu_per_core: list[float] | None = None,
        memory_used_mb: float = 0.0,
        memory_total_mb: float = 0.0,
        active_sessions: int = 0,
        active_processes: int = 0,
        ai_token_rate: float = 0.0,
        files: int = 0,
        tokens: int = 0,
        mcp: int = 0,
        mem_tokens: int = 0,
        memory_entries: int = 0,
        live_sessions: int = 0,
        live_tokens: int = 0,
        live_in_rate: float = 0.0,
        live_out_rate: float = 0.0,
        # Backward compat aliases:
        cpu: float | None = None,
        mem_mb: float | None = None,
    ) -> None:
        self.ts = ts
        self.cpu_percent = cpu if cpu is not None else cpu_percent
        self.cpu_per_core = cpu_per_core or []
        self.memory_used_mb = mem_mb if mem_mb is not None else memory_used_mb
        self.memory_total_mb = memory_total_mb
        self.active_sessions = active_sessions
        self.active_processes = active_processes
        self.ai_token_rate = ai_token_rate
        self.files = files
        self.tokens = tokens
        self.mcp = mcp
        self.mem_tokens = mem_tokens
        self.memory_entries = memory_entries
        self.live_sessions = live_sessions
        self.live_tokens = live_tokens
        self.live_in_rate = live_in_rate
        self.live_out_rate = live_out_rate


# Backward compat alias
MetricsRow = SystemSnapshotRow


@dataclass(slots=True)
class ProcessSnapshotRow:
    """One per-process snapshot row (was ToolMetricsRow)."""

    ts: float
    pid: int = 0
    tool: str = ""
    cpu_percent: float = 0.0
    memory_rss_mb: float = 0.0
    memory_vms_mb: float = 0.0
    open_files: int = 0
    threads: int = 0


@dataclass(slots=True)
class ToolMetricsRow:
    """Backward compat: old per-tool snapshot row.

    Translates to ProcessSnapshotRow internally.
    """

    ts: float
    tool: str
    cpu: float = 0.0
    mem_mb: float = 0.0
    tokens: int = 0
    traffic: float = 0.0
    model: str = ""


@dataclass(slots=True)
class EventRow:
    """One event log entry."""

    ts: float
    tool: str
    kind: str
    detail: dict[str, Any] = field(default_factory=dict)
    session_id: str = ""
    pid: int = 0


@dataclass(slots=True)
class HookCallRow:
    """One hook call, as the hook wrapper reported it (table ``hook_calls``).

    ``payload`` is the tool's own payload. ``command`` and ``output`` belong to a
    wrapped hook (``wrapped`` = 1) and, like ``payload``, are text: they are kept
    only with capture ``full``.
    """

    call_id: str
    ts: float
    received_at: float
    format_version: int = 0
    tool: str = ""
    event: str = ""
    hook_event_name: str = ""
    source: str = ""
    session_id: str = ""
    agent_id: str = ""
    project_path: str = ""
    pid: int = 0
    hook_pid: int = 0
    hook_ppid: int = 0
    tool_name: str = ""
    tool_use_id: str = ""
    permission_mode: str = ""
    payload_bytes: int = 0
    truncated: int = 0
    payload: dict[str, Any] = field(default_factory=dict)
    wrapped: int = 0
    command_hash: str = ""
    command: str = ""
    exit_code: int | None = None
    duration_ms: float = 0.0
    overhead_ms: float = 0.0
    stdout_bytes: int = 0
    stderr_bytes: int = 0
    decision: str = ""
    output: str = ""


@dataclass(slots=True)
class ToolStatsRow:
    """Per-tool stats snapshot (from OTel / stats-cache / events.jsonl)."""

    ts: float
    tool: str
    source: str = ""
    confidence: float = 0.0
    input_tokens: int = 0
    output_tokens: int = 0
    cache_read_tokens: int = 0
    cache_creation_tokens: int = 0
    total_sessions: int = 0
    total_messages: int = 0
    cost_usd: float = 0.0
    model: str = ""
    by_model: dict[str, Any] = field(default_factory=dict)
    by_project: dict[str, Any] = field(default_factory=dict)


# Backward compat alias
TelemetryRow = ToolStatsRow


@dataclass(slots=True)
class Metric:
    """One universal metric sample (Prometheus-style)."""

    ts: float
    metric: str  # dotted name: 'cpu.core.3', 'proc.71416.cpu'
    value: float
    tags: dict[str, Any] = field(default_factory=dict)


# Backward compat alias
Sample = Metric


@dataclass(slots=True)
class FileEntry:
    """A tracked file in the KV store."""

    path: str
    tool: str
    category: str = ""
    scope: str = ""
    content: str = ""
    blob_hash: str = ""
    content_hash: str = ""
    size_bytes: int = 0
    tokens: int = 0
    lines: int = 0
    mtime: float = 0.0
    first_seen: float = 0.0
    last_read: float = 0.0
    last_changed: float = 0.0
    meta: dict[str, Any] = field(default_factory=dict)


@dataclass(slots=True)
class SessionRow:
    """A session record."""

    session_id: str
    tool: str = ""
    pid: int = 0
    project_path: str = ""
    model: str = ""
    git_branch: str = ""
    git_commit: str = ""
    started_at: float = 0.0
    ended_at: float | None = None
    # The last time the session did something (a transcript line, a request); 0 = unknown.
    last_activity_at: float = 0.0
    # Why ended_at is set: see aictl.session_lifecycle.END_REASONS. Empty while not ended.
    end_reason: str = ""
    source: str = ""
    input_tokens: int = 0
    output_tokens: int = 0
    cache_read_tokens: int = 0
    cache_creation_tokens: int = 0
    cost_usd: float = 0.0
    request_count: int = 0
    tool_call_count: int = 0
    files_modified: int = 0
    # The session's name, one line of at most 120 characters, and who gave it:
    # "user" (named or renamed by the user), "tool" (made by the tool), "prompt" (from prompt text).
    title: str = ""
    title_source: str = ""
    # The session this one was resumed or forked from, as the tool recorded it: a Claude Code
    # resume starts a new file that replays the earlier session's lines with that session's id.
    resumed_from: str = ""


@dataclass(slots=True)
class RequestRow:
    """One LLM request record.

    ``ts`` is the time the request happened. Writers must set it from the
    source data's own timestamp whenever the source embeds one (OTel
    timeUnixNano, JSONL turn timestamps) and may only fall back to the
    ingest/reporting time when the source carries none — every query path
    reads ``ts``, so an ingest-time stamp dates backfilled requests to
    daemon start.
    ``source_ts`` is the timestamp embedded in the *source data itself* (e.g.
    OTel timeUnixNano converted to epoch seconds).  It is used for dedup:
      - If source_ts > 0: dedup key = hash(session_id + source_ts_ms + model + source)
      - If source_ts == 0 (no embedded ts): dedup key = hash(session_id + model
        + input_tokens + output_tokens + source) — i.e. value-based only.
    """

    ts: float
    session_id: str = ""
    agent_id: str = ""
    tool: str = ""
    project_path: str = ""
    pid: int = 0
    model: str = ""
    input_tokens: int = 0
    output_tokens: int = 0
    cache_read_tokens: int = 0
    cache_creation_tokens: int = 0
    cost_usd: float | None = 0.0  # None: the cost is not known (the source lacks what a price needs)
    duration_ms: float = 0.0
    finish_reason: str = ""
    is_error: int = 0
    error_type: str = ""
    http_status: int = 0
    source: str = ""
    prompt_id: str = ""
    source_ts: float = 0.0  # embedded timestamp from source data (0 = absent)
    ttft_ms: float = 0.0
    dedup_key: str = ""  # set by a writer whose source names the call; otherwise computed at flush
    # None means the source did not report the value.
    tool_tokens: int | None = None
    max_prompt_tokens: int | None = None
    request_bytes: int | None = None
    available_tools: int | None = None
    # The provider's ids of the call when the source names them (OTel api_request or chat
    # span): request_id as the API's request id, response_id as its response or message id,
    # which a transcript names too. "" when not sent.
    request_id: str = ""
    response_id: str = ""
    # Which user turn of the session the call belongs to (1 = the first); None when the source does not say.
    turn_index: int | None = None
    effort: str = ""  # reasoning effort the tool asked for: low, medium, high, ...
    thinking_ms: float | None = None
    # What the tool itself says caused the call (Claude Code ``attributionMcpServer``, ``attributionSkill``).
    attribution_mcp_server: str = ""
    attribution_skill: str = ""
    requested_model: str = ""  # set only when it differs from the model that answered
    # Thinking (reasoning) of the call, without its text. None means the source did not report it.
    thinking_chars: int | None = None  # length of the visible thinking text
    thinking_blocks: int | None = None  # visible thinking blocks
    thinking_redacted: int | None = None  # redacted or encrypted blocks: counted, never stored
    thinking_tokens: int | None = None  # reasoning tokens, where the tool reports them
    # The tool's own id of the model call where it is neither of the provider's ids (Copilot apiCallId).
    api_call_id: str = ""


@dataclass(slots=True)
class ToolInvocationRow:
    """One tool invocation record.

    ``source_ts`` follows the same convention as RequestRow: the timestamp
    embedded in the source event payload (e.g. OTel timeUnixNano or hook
    event timestamp).  0 means no embedded timestamp was present.

    ``source_event_id`` is the source's own identifier for the invocation
    (e.g. the ``tool_use_id`` carried by Claude Code hooks).  When present
    it anchors the dedup key, so identical repeated invocations (the same
    ``Bash("git status")`` run twice) persist as separate rows while a
    retried delivery of the same event stays deduplicated.
    """

    ts: float
    session_id: str = ""
    tool: str = ""
    tool_name: str = ""
    project_path: str = ""
    pid: int = 0
    is_error: int = 0
    duration_ms: float = 0.0
    input: dict[str, Any] = field(default_factory=dict)
    result_summary: str = ""
    source: str = ""
    source_ts: float = 0.0  # embedded timestamp from source data (0 = absent)
    source_event_id: str = ""  # source-side invocation id, e.g. hook tool_use_id
    agent_id: str = ""  # subagent id, '' for the main agent
    confirm: str = ""  # '', 'auto', 'approved', 'denied' or 'pending'
    confirm_wait_ms: float = 0.0
    target: str = ""  # short display text: command, file path or query
    exit_code: int | None = None
    dedup_key: str = ""
    input_bytes: int | None = None  # size of the arguments the agent sent, as UTF-8 text
    output_bytes: int | None = None  # size of the result the agent got back, as UTF-8 text
    # Kept a year, never prose (see aictl.tool_targets). ``target_id`` is column ``target`` of
    # ``tool_invocations``; ``target`` above is the display text of the 14-day text table.
    mcp_server: str = ""
    mcp_tool: str = ""
    target_kind: str = ""
    target_id: str = ""
    target_chars: int | None = None  # length of the command line, URL or search text before it was cut
    target_truncated: bool | None = None
    command_name: str = ""  # the program a command ran
    url_host: str = ""
    search_path: str = ""  # the folder a search looked in
    arg_names: str = ""  # an MCP call's argument names, comma-separated
    read_offset: int | None = None
    read_limit: int | None = None
    agent_label: str = ""  # the caller's short description of a subagent call
    command_sub: str = ""  # the subcommand of the main program (git commit -> "commit")
    command_chain: str = ""  # every program of the command and its subcommand, "git commit|npm test"
    error_summary: str = ""  # a failed call's error message, redacted and short (text: only while text is kept)
    interrupted: bool | None = None
    turn_index: int | None = None
    prompt_id: str = ""
    request_key: str = ""  # dedup_key of the requests row of the model call that asked for this tool call
    # The whole command line a reader read, for the panel flags at ingest (is_test_run): never stored, since
    # ``target`` is cut and is only the program while text is not kept.
    command_text: str = ""


@dataclass(slots=True)
class SessionPromptRow:
    """One prompt given to an agent. ``agent_id`` '' is a person's prompt to the main agent."""

    dedup_key: str
    ts: float
    session_id: str
    tool: str = ""
    project_path: str = ""
    agent_id: str = ""
    text: str = ""
    prompt_file: str = ""
    prompt_id: str = ""  # the turn the prompt opens: session_turns.prompt_id ('' when the source has none)
    # The UTF-8 size of the whole prompt; text is cut (PROMPT_MAX_CHARS) and is '' while text is not kept.
    text_bytes: int | None = None


@dataclass(slots=True)
class SkillUseRow:
    """One use of a skill."""

    dedup_key: str
    ts: float
    session_id: str
    name: str
    tool: str = ""
    project_path: str = ""
    agent_id: str = ""
    trigger: str = ""
    # The tool call that used the skill (tool_invocations.source_event_id), '' when the use was no
    # tool call (a slash command) or the source does not say; and the turn it ran in.
    tool_call_id: str = ""
    prompt_id: str = ""


@dataclass(slots=True)
class LoadedFileRow:
    """A file a session loaded, as its own record shows: how, and when first seen."""

    session_id: str
    path: str
    how: str  # instructions | nested_memory | skill | custom_agent | system_prompt
    ts: float = 0.0
    detail: str = ""
    tool: str = ""
    agent_id: str = ""
    project_path: str = ""


@dataclass(slots=True)
class ContextItemRow:
    """One item a tool put in a session's context, as last recorded (see m036)."""

    session_id: str
    kind: str  # memory_file | skills | mcp_instructions | custom_agents | tools_listed | instruction_file | system_prompt_other | reset
    name: str
    ts: float = 0.0
    agent_id: str = ""
    path: str = ""
    chars: int = 0
    tokens: int = 0
    estimated: int = 1
    removed: int = 0
    tool: str = ""
    project_path: str = ""


@dataclass(slots=True)
class FileWriteRow:
    """One write-like file event attributed to an agent/session."""

    ts: float
    path: str
    session_id: str = ""
    tool: str = ""
    tool_name: str = ""
    operation: str = ""
    project_path: str = ""
    pid: int = 0
    source_event_kind: str = ""
    source_event_id: str = ""
    content_hash: str = ""
    size_bytes: int = 0
    detail: dict[str, Any] = field(default_factory=dict)
    dedup_key: str = ""
    # Who and when: the subagent ('' for the main agent; the session is its parent's), the turn.
    agent_id: str = ""
    prompt_id: str = ""
    turn_index: int | None = None
    # memory_changes.memory_mechanism of the path; '' for a file that is no memory or instruction file.
    mechanism: str = ""
    # agent | subagent (a session's own write) | outside_session (the tool says so) | '' (not known).
    actor: str = ""
    lines_added: int | None = None
    lines_removed: int | None = None
    # The content before and after, as file_blobs hashes and sizes; '' and None when not known.
    # *_source says where each came from (see the file_write_events section of docs/storage-schema.md).
    before_hash: str = ""
    after_hash: str = ""
    before_bytes: int | None = None
    after_bytes: int | None = None
    before_source: str = ""
    after_source: str = ""


@dataclass(slots=True)
class DataQualityRow:
    """Current health of one data source, collector, ingester, or sink."""

    component: str
    status: str
    source: str = ""
    kind: str = ""
    severity: str = ""
    message: str = ""
    updated_at: float = 0.0
    last_ok_at: float = 0.0
    count: int = 1
    detail: dict[str, Any] = field(default_factory=dict)


@dataclass(slots=True)
class ProcessRow:
    """One process record."""

    pid: int
    tool: str = ""
    project_path: str = ""
    cwd: str = ""
    cmdline: str = ""
    ppid: int = 0
    started_at: float = 0.0
    ended_at: float | None = None
    exit_code: int | None = None
    source: str = ""
    meta: dict[str, Any] = field(default_factory=dict)


@dataclass(slots=True)
class AgentRow:
    """One agent record. An agent is identified by (session_id, agent_id): a resumed session's
    copy of a subagent carries the same agent id under another session."""

    agent_id: str
    session_id: str = ""
    tool: str = ""
    task: str = ""
    model: str = ""
    is_sidechain: int = 0
    started_at: float = 0.0
    ended_at: float | None = None
    completed: int = 0
    input_tokens: int = 0
    output_tokens: int = 0
    cache_read_tokens: int = 0
    cache_creation_tokens: int = 0
    cost_usd: float = 0.0
    # The short task label the calling agent gave (a name, at most 200 characters; the prompt is text).
    description: str = ""
    spawn_depth: int | None = None
    parent_agent_id: str = ""  # '' when the main agent started it
    parent_tool_use_id: str = ""
    resolved_model: str = ""
    status: str = ""
    # Where the agent ran, which can differ from its session's folder and branch (a worktree).
    cwd: str = ""
    git_branch: str = ""
    worktree_path: str = ""
    # The time of the observation that ``completed`` and ``ended_at`` come from (the agent's
    # latest line, or the event or tool result that reported its state); 0 when the row
    # carries no such observation. Rows merge by it: the latest observation wins.
    observed_at: float = 0.0


def newer_observation(observed_at: float | None, prior_observed_at: float | None) -> bool:
    """Whether an agent row's completion state replaces the prior row's: it was observed, and not earlier."""
    return bool(observed_at) and observed_at >= (prior_observed_at or 0.0)


@dataclass(slots=True)
class ContextEventRow:
    """A compaction, or a split of the context by kind, as a tool's session file records it.

    None means that the tool did not report the value.
    """

    dedup_key: str
    ts: float
    session_id: str
    kind: str  # compaction | split
    agent_id: str = ""
    tool: str = ""
    trigger: str = ""
    before_tokens: int | None = None
    after_tokens: int | None = None
    duration_ms: float | None = None
    current_tokens: int | None = None
    system_tokens: int | None = None
    conversation_tokens: int | None = None
    tool_tokens: int | None = None
    # The digest (session_digests kind and seq, same session and agent) that holds this event's summary.
    summary_kind: str = ""
    summary_seq: int | None = None
    # Checkpoints and rewind points (kinds rewind_point, checkpoint, truncation, ...); None when not reported.
    checkpoint_no: int | None = None
    message_id: str = ""
    files_count: int | None = None
    lines_added: int | None = None
    lines_removed: int | None = None
    dropped_messages: int | None = None
    dropped_tokens: int | None = None
    cumulative_dropped_tokens: int | None = None
    preserved_messages: int | None = None
    path: str = ""
    tool_call_id: str = ""
    prompt_id: str = ""
    turn_index: int | None = None
    content_hash: str = ""
    detail: dict[str, Any] = field(default_factory=dict)


def launch_flags_event(session_id: str, tool: str, launch: dict, observed_at: float) -> ContextEventRow:
    """``config.launch_flags``: the masked launch flags of the process bound to *session_id*.

    Keyed by the session, pid and process start, so binding the same process again writes the
    same row. ``ts`` is the process start (when it was launched), or the binding time when the
    start is unknown. ``detail``: pid, process name, started_at as reported, and the flags."""
    started = launch.get("started_at")
    pid = int(launch.get("pid") or 0)
    flags = list(launch.get("flags") or [])
    return ContextEventRow(
        dedup_key=_dedup_key("launch-flags", session_id, str(pid), "" if started is None else f"{float(started):.3f}"),
        ts=float(started) if started else observed_at, session_id=session_id, kind="config.launch_flags", tool=tool,
        trigger=str(launch.get("name") or "")[:80],
        detail={"pid": pid, "started_at": started, "flags": flags, "count": len(flags)})


@dataclass(slots=True)
class FileVersionRow:
    """One version of a file as a tool's checkpoint recorded it (a ``file_history`` row).

    ``blob_hash`` is set when the content is known: for a memory or instruction file whose backup is
    still on disk, or when the tool gives the content's hash; ``state`` is ``absent`` when the tool
    says the file did not exist."""

    path: str
    ts: float
    session_id: str
    origin: str  # claude_file_history | copilot_rewind
    source_event_id: str = ""  # the rewind point's message id
    agent_id: str = ""
    mechanism: str = ""
    version: int | None = None
    state: str = ""  # backup | content | absent | ...: the tool's own word
    blob_hash: str = ""
    content_hash: str = ""
    size_bytes: int | None = None
    lines: int | None = None
    lines_added: int | None = None
    lines_removed: int | None = None


@dataclass(slots=True)
class SessionStepRow:
    """Source event, not an additional billable call. Only explicit relationships are populated."""

    step_key: str
    ts: float
    session_id: str
    kind: str
    tool: str = ""
    project_path: str = ""
    agent_id: str = ""
    parent_agent_id: str = ""
    turn_id: str = ""
    round_id: str = ""
    message_id: str = ""
    request_id: str = ""
    tool_call_id: str = ""
    trace_id: str = ""
    span_id: str = ""
    parent_span_id: str = ""
    source: str = ""
    source_order: int | None = None
    role: str = ""
    name: str = ""
    phase: str = ""
    text: str = ""
    text_status: str = ""
    context_tokens: int | None = None
    context_limit: int | None = None
    before_tokens: int | None = None
    after_tokens: int | None = None
    input_tokens: int | None = None
    output_tokens: int | None = None
    estimated: int | None = None
    exit_code: int | None = None
    system_tokens: int | None = None
    conversation_tokens: int | None = None
    tool_tokens: int | None = None
    prompt_id: str = ""  # the person's turn (Copilot interactionId): session_turns.prompt_id


_STEP_FIELDS = tuple(k for k in SessionStepRow.__dataclass_fields__ if k != "text")
STEP_TEXT_LIMIT = 32768
# The longest text value kept at all. A value over [storage] large_payload_bytes keeps a preview
# in its own table and its full text in text_payloads (SessionFacts.spill).
TEXT_VALUE_MAX = 1_000_000
TEXT_PREVIEW_CHARS = 4000
# Thinking is exempt from the payload table: it keeps its whole text, up to what a Kusto value holds.
THINKING_TEXT_MAX = 250_000


@dataclass(slots=True)
class TurnRequestLink:
    """Source attribution of an existing request. Never a second cost observation."""

    request_key: str
    ts: float
    session_id: str
    agent_id: str = ""
    turn_id: str = ""
    root_session_id: str = ""
    root_turn_id: str = ""
    basis: str = ""
    tool: str = "copilot-cli"
    project_path: str = ""
    prompt_id: str = ""  # the person's turn (Copilot interactionId): session_turns.prompt_id


@dataclass(slots=True)
class SessionTurnRow:
    """One user turn of a session: a Claude Code ``promptId``, a Copilot ``interactionId``. Counts include the
    turn's subagents."""

    session_id: str
    prompt_id: str
    ts: float  # when the turn started
    turn_index: int | None = None
    tool: str = "claude-code"
    project_path: str = ""
    origin: str = ""  # human, task_notification, peer, ... (Claude Code ``turnOrigin`` / ``origin.kind``)
    permission_mode: str = ""
    ended_at: float = 0.0
    request_count: int = 0
    tool_call_count: int = 0
    error_count: int = 0
    api_error_count: int = 0
    input_tokens: int = 0
    output_tokens: int = 0
    cache_read_tokens: int = 0
    cache_creation_tokens: int = 0
    files_changed: int = 0
    compactions: int = 0
    ended_with_api_error: int = 0
    thinking_chars: int = 0
    thinking_blocks: int = 0
    thinking_redacted: int = 0
    thinking_ms: float = 0.0


@dataclass(slots=True)
class SessionFileRow:
    """How one file was touched in a session, by one tool, from one agent's record."""

    session_id: str
    path: str
    how: str  # read | edited | created
    tool_name: str
    agent_id: str = ""
    ts: float = 0.0  # last time
    first_ts: float = 0.0
    count: int = 0
    tool: str = ""
    project_path: str = ""


@dataclass(slots=True)
class SessionDigestRow:
    """A readable "what happened" text the tool wrote about a session, one row per version. Only with text kept.

    ``seq`` counts the versions of one kind per session and agent (1 = the first). A todo list
    is a version per list the tool sent; ``task_change`` is one TaskCreate or TaskUpdate call.
    """

    session_id: str
    kind: str  # checkpoint | task_summary | compact_summary | todo_list | task_change | workflow_summary
    seq: int
    ts: float
    title: str = ""
    text: str = ""
    tool: str = ""
    project_path: str = ""
    agent_id: str = ""  # '' for the main agent
    event_key: str = ""  # dedup_key of the context_events row this text summarises ('' when none)


@dataclass(slots=True)
class SessionThinkingRow:
    """One visible thinking block of a model call. Text: kept 14 days, only with text kept."""

    session_id: str
    thinking_key: str  # the block's own key: the call's ids and the block's index
    ts: float
    agent_id: str = ""
    request_key: str = ""  # dedup_key of the requests row; '' when the source cannot tell the call
    message_id: str = ""
    turn_index: int | None = None
    block_index: int = 0
    model: str = ""
    chars: int = 0  # length of the whole text, also when the stored text is cut
    text: str = ""
    tool: str = ""
    project_path: str = ""


@dataclass(slots=True)
class CallFacts:
    """Rows read from a tool's own session files, written in one transaction."""

    requests: list[RequestRow] = field(default_factory=list)
    tools: list[ToolInvocationRow] = field(default_factory=list)
    prompts: list[SessionPromptRow] = field(default_factory=list)
    skills: list[SkillUseRow] = field(default_factory=list)
    agents: list[AgentRow] = field(default_factory=list)
    file_writes: list[FileWriteRow] = field(default_factory=list)
    context_events: list[ContextEventRow] = field(default_factory=list)
    loaded_files: list[LoadedFileRow] = field(default_factory=list)
    context_items: list[ContextItemRow] = field(default_factory=list)
    steps: list[SessionStepRow] = field(default_factory=list)
    cost_links: list[TurnRequestLink] = field(default_factory=list)
    turns: list[SessionTurnRow] = field(default_factory=list)
    session_files: list[SessionFileRow] = field(default_factory=list)
    digests: list[SessionDigestRow] = field(default_factory=list)
    outcomes: list[dict[str, Any]] = field(default_factory=list)
    thinking: list[SessionThinkingRow] = field(default_factory=list)
    # Contents to keep once per hash in file_blobs: (hash, text, ts).
    blobs: list[tuple[str, str, float]] = field(default_factory=list)
    file_versions: list[FileVersionRow] = field(default_factory=list)
    # session_commits rows: a commit a git commit call in the session reported making.
    commits: list[dict[str, Any]] = field(default_factory=list)

    def __len__(self) -> int:
        return (
            len(self.commits) + len(self.file_versions) + len(self.blobs) + len(self.thinking) + len(self.turns) + len(self.session_files) + len(self.digests) + len(self.outcomes)
            + len(self.steps) + len(self.cost_links) + len(self.context_items)
            + len(self.loaded_files)
            + len(self.context_events)
            + len(self.requests)
            + len(self.tools)
            + len(self.prompts)
            + len(self.skills)
            + len(self.agents)
            + len(self.file_writes)
        )


LARGE_FILE_THRESHOLD = 100_000  # bytes; files larger than this use blob storage
# Files larger than this are tracked metadata-only (no content/blob).
# mtime IS stored for them, so they are intentionally not re-read on
# every sync pass.
FILE_SYNC_MAX_CONTENT_BYTES = 512 * 1024
# Basename patterns (case-insensitive fnmatch) whose content is never
# stored — metadata only. The DB is local, but content rows outlive the
# file (30d file_history retention) and /api/files serves them; secrets
# don't belong in history.
SENSITIVE_FILE_PATTERNS = (
    ".env*",  # .env, .env.local, .env.production, ...
    "*credentials*",  # credentials.json, aws_credentials, ...
    "*secret*",  # secrets.yaml, client_secret.json, ...
    "*.pem",  # certificates / private keys
    "*.key",  # private keys
    "id_rsa*",  # SSH private keys
    "id_ed25519*",  # SSH private keys
    "*token*",  # token stores (accepts false positives like token_usage.json)
)


def _is_sensitive_path(path: str) -> bool:
    """True if the file's basename matches a sensitive pattern."""
    basename = Path(path).name.lower()
    return any(fnmatch.fnmatch(basename, pat) for pat in SENSITIVE_FILE_PATTERNS)


# Backward compat: old code references METRICS_KEYS for sparkline fields
METRICS_KEYS = [
    "ts",
    "files",
    "tokens",
    "cpu",
    "mem_mb",
    "mcp",
    "mem_tokens",
    "memory_entries",
    "live_sessions",
    "live_tokens",
    "live_in_rate",
    "live_out_rate",
]


def _dedup_key(*parts: str) -> str:
    """Compute a 16-char hex dedup key from string parts."""
    combined = "".join(parts)
    return hashlib.sha256(combined.encode("utf-8")).hexdigest()[:16]


def _session_pid(session_or_id) -> str | None:
    """Return the PID string from a session dict (prefers structured ``pid`` field)
    or from a composite 'tool:pid:ts' session_id string."""
    if isinstance(session_or_id, dict):
        pid = session_or_id.get("pid", 0)
        if pid:
            return str(pid)
        session_or_id = session_or_id.get("session_id", "")
    parts = session_or_id.split(":")
    if len(parts) == 3 and parts[1].isdigit() and parts[2].isdigit():
        return parts[1]
    return None


_UUID_RE = re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")


def _session_uuid(session_or_id) -> str | None:
    """Return the stable UUID component of a session id, if any.

    Hook/JSONL/OTel sources identify a session by the tool's own UUID
    while the correlator synthesizes ``tool:pid:started`` ids.  Rows
    whose ids share a UUID are the same logical session regardless of
    the surrounding id format.
    """
    if isinstance(session_or_id, dict):
        session_or_id = session_or_id.get("session_id", "") or ""
    m = _UUID_RE.search(session_or_id or "")
    return m.group(0).lower() if m else None


_TOKEN_PROFILE_KEYS = ("input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens")
_USAGE_PROFILE_KEYS = (
    *_TOKEN_PROFILE_KEYS,
    "cost_usd",
    "tokens_source",
    "tokens_quality",
    "tokens_reason",
    "cost_source",
    "cost_quality",
    "cost_reason",
    "unpriced_models",
    "billing_unit",
    "billing_amount",
    "premium_requests",
    "estimated_list_usd",
)


def _merge_session_stats(primary: dict, secondary: dict) -> None:
    """Add secondary's file/activity stats into primary in-place.

    Token counts are combined with ``max`` — duplicate rows for one
    logical session are the *same* tokens counted from different
    vantage points (hooks, JSONL, OTel), so summing would double-count.
    """
    primary["files_modified"] += secondary["files_modified"]
    primary["unique_files"] += secondary["unique_files"]
    primary["bytes_written"] += secondary["bytes_written"]
    primary["source_files"] += secondary["source_files"]
    primary["conversations"] = max(primary["conversations"], secondary["conversations"])
    primary["subagents"] = max(primary["subagents"], secondary["subagents"])
    p_rank = SOURCE_RANK.get(primary.get("tokens_source", ""), 0)
    s_rank = SOURCE_RANK.get(secondary.get("tokens_source", ""), 0)
    if s_rank > p_rank:
        # A better source describes the same tokens: take its numbers whole,
        # because a max per field could mix two sources into a figure neither saw.
        for key in _USAGE_PROFILE_KEYS:
            if key in secondary:
                primary[key] = secondary[key]
    elif s_rank == p_rank:
        for token_key in _TOKEN_PROFILE_KEYS:
            if token_key in primary or token_key in secondary:
                primary[token_key] = max(primary.get(token_key, 0) or 0, secondary.get(token_key, 0) or 0)
    if not primary.get("project_path") and secondary.get("project_path"):
        primary["project_path"] = secondary["project_path"]
    bucket_map: dict[int, int] = {b: c for b, c in primary["activity"]}
    for b, c in secondary["activity"]:
        bucket_map[b] = bucket_map.get(b, 0) + c
    primary["activity"] = sorted(bucket_map.items())


CAPTURE_FULL = "full"
CAPTURE_METADATA = "metadata"
CAPTURE_OFF = "off"

# event.detail keys that carry text or payloads. Numeric keys such as
# input_tokens are different keys and stay, so token totals are not affected.
_EVENT_TEXT_KEYS = frozenset(
    {
        "prompt",
        "user_prompt",
        "system_prompt",
        "prompt.text",
        "gen_ai.prompt",
        "gen_ai.completion",
        "gen_ai.input.messages",
        "gen_ai.output.messages",
        "gen_ai.tool.call.arguments",
        "gen_ai.tool.call.result",
        "response",
        "completion",
        "content",
        "text",
        "message",
        "messages",
        "body",
        "input",
        "output",
        "tool_input",
        "tool_output",
        "tool_parameters",
        "tool_response",
        "tool_result",
        "arguments",
        "result",
        "result_summary",
        "command",
        "full_command",
        "new_string",
        "old_string",
    }
)
_EVENT_TEXT_MAX_CHARS = 256


def strip_event_text(detail: Any) -> Any:
    """Remove text and payloads from an event detail; keep numbers, names, sizes."""
    if not isinstance(detail, dict):
        return detail
    out: dict[str, Any] = {}
    for key, value in detail.items():
        if key in _EVENT_TEXT_KEYS:
            if isinstance(value, str):
                out[f"{key}_chars"] = len(value)
            continue
        if isinstance(value, dict):
            out[key] = strip_event_text(value)
        elif isinstance(value, str) and len(value) > _EVENT_TEXT_MAX_CHARS:
            out[f"{key}_chars"] = len(value)
        else:
            out[key] = value
    return out
