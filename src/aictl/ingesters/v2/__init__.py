# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""Unified v2 ingestion layer targeting the Layout 15 Kusto v2 schema.

Each tool reader emits strictly typed rows via ``V2Sink`` (wrapping ``KustoV2Writer``)
with uniform model canonicalization, provider-aware reasoning unpacking, SHA-256
content-blob deduplication, ``ext:dynamic`` forward-compatible field sweeping, and
``schema_observations`` drift tracking.
"""

from .backfill import ALL_TOOLS, BackfillOptions, BackfillSummary, V2BackfillRunner
from .claude import ClaudeSessionReader
from .codex import CodexSessionReader, read_codex_session_index
from .copilot import (
    HANDLED_COPILOT_EVENTS,
    CopilotEventsReader,
    CopilotSessionReader,
    CopilotStoreV2Reader,
    decode_hex_agent_dir,
    parse_workspace_yaml,
    recursive_folder_signature,
)
from .cursor import DEFAULT_CURSOR_DB, CursorSessionReader
from .models import (
    ReasoningSummary,
    ThinkingBlock,
    canonicalize_model,
    classify_tool_category,
    cost_quality_for_session,
    detect_test_command,
    estimate_request_cost,
    infer_provider_from_model,
    unpack_claude_thinking,
    unpack_copilot_reasoning,
)
from .observer import SchemaObserver, bound_ext_value, merge_ext, stable_key, sweep_keys
from .sink import (
    INLINE_RESULT_PREVIEW_MAX,
    INLINE_TEXT_PREVIEW_MAX,
    INLINE_THINKING_PREVIEW_MAX,
    KustoV2Sink,
    MemoryV2Sink,
    V2Sink,
    build_capabilities,
    clean_float,
    clean_http_status,
    clean_int,
    clean_str,
    redact_text,
    valid_ts,
)
from .vscode import (
    AgentHostReader,
    VSCodeSessionReader,
    extract_provider_session_id,
    read_workspace_folder,
    replay_vscode_chat_jsonl,
)

__all__ = [
    "ALL_TOOLS",
    "HANDLED_COPILOT_EVENTS",
    "INLINE_RESULT_PREVIEW_MAX",
    "INLINE_TEXT_PREVIEW_MAX",
    "INLINE_THINKING_PREVIEW_MAX",
    "AgentHostReader",
    "BackfillOptions",
    "BackfillSummary",
    "ClaudeSessionReader",
    "CodexSessionReader",
    "CopilotEventsReader",
    "CopilotSessionReader",
    "CopilotStoreV2Reader",
    "CursorSessionReader",
    "DEFAULT_CURSOR_DB",
    "KustoV2Sink",
    "MemoryV2Sink",
    "ReasoningSummary",
    "SchemaObserver",
    "ThinkingBlock",
    "V2BackfillRunner",
    "V2Sink",
    "VSCodeSessionReader",
    "bound_ext_value",
    "build_capabilities",
    "canonicalize_model",
    "classify_tool_category",
    "clean_float",
    "clean_http_status",
    "clean_int",
    "clean_str",
    "cost_quality_for_session",
    "decode_hex_agent_dir",
    "detect_test_command",
    "estimate_request_cost",
    "extract_provider_session_id",
    "infer_provider_from_model",
    "merge_ext",
    "parse_workspace_yaml",
    "read_codex_session_index",
    "read_workspace_folder",
    "recursive_folder_signature",
    "redact_text",
    "replay_vscode_chat_jsonl",
    "stable_key",
    "sweep_keys",
    "unpack_claude_thinking",
    "unpack_copilot_reasoning",
    "valid_ts",
]
