# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""Uniform model canonicalization, pricing, tool classification, and reasoning unpacking for v2 ingesters.

Fixes two structural Layout 14 bugs at the source:
1. No model-prefix whitelist: every model identifier (including ``grok-*``, ``mai-code-*``,
   ``hydrafusion*``, custom BYOK ids, etc.) preserves its true canonical name alongside ``model_raw``.
2. Provider-aware reasoning unpacking: Anthropic ``signature`` / ``reasoningOpaque`` and OpenAI
   summarized blocks with ``encrypted_content`` are never miscounted as ``encrypted_only``.
"""

from __future__ import annotations

import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any

from ...data.model_pricing import (
    canonical_model_id,
    is_billable_model,
    normalize_model_id,
    request_cost_usd,
)

# Synthetic or placeholder values that should not be treated as a real model id.
_PLACEHOLDER_MODELS = frozenset({"", "unknown", "none", "null", "<synthetic>", "synthetic"})

# Tool name categorization sets (lowercase).
_READ_TOOLS = frozenset({
    "view", "read", "read_file", "readfile", "get_file", "open_file", "read_notebook",
    "notebookread", "list_dir", "ls", "view_image",
})
_EDIT_TOOLS = frozenset({
    "edit", "create", "write", "write_file", "str_replace", "str_replace_editor",
    "insert", "multi_edit", "multiedit", "apply_patch", "create_file", "notebookedit",
    "replace_string_in_file", "multi_replace_string_in_file", "insert_edit_into_file",
    "delete_file", "rename_file",
})
_SHELL_TOOLS = frozenset({
    "bash", "sh", "zsh", "shell", "powershell", "pwsh", "cmd", "run_in_terminal",
    "exec", "exec_command", "shell_command", "local_shell", "run_command",
    "run_shell_command", "execute_command", "terminal", "write_bash", "read_bash",
    "stop_bash", "list_bash", "read_powershell", "stop_powershell", "list_powershell",
})
_SEARCH_TOOLS = frozenset({
    "grep", "glob", "rg", "ripgrep", "find", "find_files", "file_search", "text_search",
    "grep_search", "semantic_search", "code_search", "lexical_code_search",
    "semantic_code_search", "codebase_search", "search_files",
})
_WEB_TOOLS = frozenset({
    "web_fetch", "webfetch", "web_search", "websearch", "fetch_webpage", "fetch_url",
    "open_url", "browse", "curl_url",
})
_AGENT_TOOLS = frozenset({
    "task", "agent", "runsubagent", "run_subagent", "read_agent", "write_agent",
    "list_agents", "stop_agent", "create_session", "send_session_message",
    "close_session", "list_sessions",
})
_SKILL_TOOLS = frozenset({"skill", "load_skill"})
_WORKFLOW_TOOLS = frozenset({"run_dynamic_workflow", "dynamic_workflows_manage"})
_SQL_TOOLS = frozenset({"sql", "session_store_sql"})
_SESSION_TOOLS = frozenset({
    "ask_user", "askuser", "ask_question", "vscode_askquestions", "task_complete",
    "report_intent", "manage_schedule", "session_artifacts", "session_history",
    "new_context", "get_context_remaining", "rename_session", "store_memory",
    "todowrite", "todoread", "exitplanmode", "enterplanmode",
})

_TEST_RUNNER_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("pytest", re.compile(r"\b(?:py\.?test|python(?:3)?\s+-m\s+pytest)\b", re.I)),
    ("cargo test", re.compile(r"\bcargo\s+(?:nextest|test)\b", re.I)),
    ("go test", re.compile(r"\bgo\s+test\b", re.I)),
    ("dotnet test", re.compile(r"\bdotnet\s+test\b", re.I)),
    ("vitest", re.compile(r"\b(?:vitest|npx\s+vitest)\b", re.I)),
    ("jest", re.compile(r"\b(?:jest|npx\s+jest)\b", re.I)),
    ("npm test", re.compile(r"\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b", re.I)),
    ("unittest", re.compile(r"\bpython(?:3)?\s+-m\s+unittest\b", re.I)),
    ("rspec", re.compile(r"\brspec\b", re.I)),
    ("ctest", re.compile(r"\bctest\b", re.I)),
    ("mvn test", re.compile(r"\bmvn\s+test\b", re.I)),
    ("gradle test", re.compile(r"\b(?:gradle|\./gradlew)\s+test\b", re.I)),
    ("tox", re.compile(r"\btox\b", re.I)),
    ("make test", re.compile(r"\bmake\s+test\b", re.I)),
)


def canonicalize_model(raw: Any) -> tuple[str | None, str | None]:
    """Return ``(canonical_model, model_raw)`` uniformly across all v2 tables.

    Never applies a provider/prefix whitelist, so ``grok-*``, ``mai-code-*``,
    ``hydrafusion*``, and future models retain their real names.
    Returns ``(None, None)`` for empty or placeholder values (except preserving
    ``raw`` if it was ``<synthetic>``/``synthetic`` so callers can distinguish them).
    """
    if not isinstance(raw, str):
        return None, None
    cleaned = raw.strip()
    if not cleaned:
        return None, None
    low = cleaned.lower()
    if low in _PLACEHOLDER_MODELS:
        return (None, cleaned) if low in ("<synthetic>", "synthetic") else (None, None)
    stripped = cleaned
    for prefix in ("copilot/", "github-copilot/", "openai/", "anthropic/", "google/", "models/"):
        if low.startswith(prefix):
            stripped = cleaned[len(prefix) :]
            break
    canonical = canonical_model_id(stripped)
    return (canonical or stripped), cleaned


def estimate_request_cost(
    model: str | None,
    input_tokens: int = 0,
    output_tokens: int = 0,
    cache_read_tokens: int = 0,
    cache_creation_tokens: int = 0,
    cache_creation_1h_tokens: int = 0,
    *,
    ts: float | None = None,
    speed: str = "",
    inference_geo: str = "",
    cache_details_reported: bool = True,
) -> tuple[float | None, bool]:
    """Compute ``(estimated_list_usd, is_priced)`` for one request.

    Returns ``(None, False)`` when cache details are unreported (e.g., legacy VS Code
    estimates where cached tokens cannot be separated) or when the model has no known price.
    """
    if not cache_details_reported or not model or not is_billable_model(model):
        return None, False
    write_5m = max(0, int(cache_creation_tokens) - int(cache_creation_1h_tokens))
    cost = request_cost_usd(
        model,
        int(input_tokens),
        int(output_tokens),
        int(cache_read_tokens),
        write_5m,
        int(cache_creation_1h_tokens),
        ts=ts if (ts and ts > 0) else None,
        speed=speed or "",
        inference_geo=inference_geo or "",
    )
    if cost is None:
        return None, False
    return float(cost), True


def cost_quality_for_session(
    *,
    priced_requests: int,
    unpriced_requests: int,
    has_billed_usd: bool,
    has_credits_only: bool,
    has_cache_unreported: bool,
) -> str:
    """Classify session-level cost completeness for ``sessions.cost_quality``."""
    if has_billed_usd and unpriced_requests == 0:
        return "billed"
    if priced_requests > 0 and unpriced_requests == 0 and not has_cache_unreported:
        return "list_estimate_credits" if has_credits_only else "list_estimate"
    if priced_requests > 0:
        return "partial"
    if has_credits_only:
        return "credits_only"
    return "unpriced"


def classify_tool_category(tool_name: str | None, mcp_server: str = "") -> str:
    """Classify a tool call into a canonical coarse category."""
    if mcp_server:
        return "mcp"
    low = (tool_name or "").strip().lower()
    if not low:
        return "other"
    if low.startswith(("mcp__", "mcp_")) or "/" in low:
        return "mcp"
    if low in _READ_TOOLS or low.startswith(("read_", "view_", "get_file", "list_dir")):
        return "read"
    if low in _EDIT_TOOLS or "edit" in low or "patch" in low or low.startswith(("write_", "create_file")):
        return "edit"
    if low in _SHELL_TOOLS or "terminal" in low or "powershell" in low or "bash" in low:
        return "shell"
    if low in _SEARCH_TOOLS or "grep" in low or "search" in low or "glob" in low:
        return "search"
    if low in _WEB_TOOLS or "fetch" in low or "web" in low:
        return "web"
    if low in _AGENT_TOOLS or "agent" in low or "subagent" in low:
        return "agent"
    if low in _SKILL_TOOLS:
        return "skill"
    if low in _WORKFLOW_TOOLS or "workflow" in low:
        return "workflow"
    if low in _SQL_TOOLS:
        return "sql"
    if low in _SESSION_TOOLS:
        return "session"
    return "other"


def detect_test_command(command: str | None) -> tuple[bool, str | None]:
    """Return ``(is_test_run, test_label)`` for a shell command string."""
    if not command:
        return False, None
    for label, pat in _TEST_RUNNER_PATTERNS:
        if pat.search(command):
            return True, label
    return False, None


def infer_provider_from_model(model: str | None) -> str | None:
    """Best-effort provider family from canonical/raw model id."""
    if not model:
        return None
    low = normalize_model_id(model)
    if low.startswith("claude-"):
        return "anthropic"
    if low.startswith(("gpt-", "o1", "o3", "o4", "codex")):
        return "openai"
    if low.startswith("gemini-"):
        return "google"
    if low.startswith("grok-"):
        return "xai"
    if low.startswith("mai-"):
        return "microsoft"
    return None


@dataclass(slots=True)
class ThinkingBlock:
    """One extracted reasoning/thinking block destined for ``session_thinking``."""

    block_index: int
    provider: str
    block_kind: str  # visible | summary | summary_with_encrypted | encrypted_only | redacted
    text: str = ""
    chars: int = 0
    has_encrypted_content: bool = False
    encrypted_bytes: int = 0
    has_signature: bool = False
    opaque_id: str | None = None
    duration_ms: float | None = None
    title: str | None = None
    ext: dict[str, Any] = field(default_factory=dict)


@dataclass(slots=True)
class ReasoningSummary:
    """Provider-aware summary of reasoning blocks for a single assistant message / request."""

    provider: str | None = None
    chars: int = 0
    visible_blocks: int = 0
    encrypted_only_blocks: int = 0
    has_signature: bool = False
    dropped_blocks: int = 0
    blocks: list[ThinkingBlock] = field(default_factory=list)


def _utf8_len(text: str) -> int:
    return len(text) if text.isascii() else len(text.encode("utf-8", errors="replace"))


def _extract_summary_text(summary: Any) -> str:
    if isinstance(summary, str):
        return summary
    if isinstance(summary, list):
        parts: list[str] = []
        for item in summary:
            if isinstance(item, str):
                parts.append(item)
            elif isinstance(item, Mapping):
                txt = item.get("text") or item.get("summary") or item.get("value")
                if isinstance(txt, str) and txt:
                    parts.append(txt)
        return "\n".join(parts)
    if isinstance(summary, Mapping):
        txt = summary.get("text") or summary.get("value")
        return txt if isinstance(txt, str) else ""
    return ""


def unpack_copilot_reasoning(data: Mapping[str, Any], *, model: str | None = None) -> ReasoningSummary:
    """Provider-aware unpacking of Copilot ``assistant.message`` reasoning fields.

    Handles:
    - Modern ``reasoningBlocks: {provider, blocks: [...], droppedBlocks}``
      - ``anthropic-messages``: ``thinking`` (visible + optional ``signature``),
        ``redacted_thinking`` (encrypted_only).
      - ``openai-responses``: ``reasoning`` with ``summary`` (visible or
        ``summary_with_encrypted`` when ``encrypted_content`` is also present) vs
        ``encrypted_only`` when ``encrypted_content`` has no visible summary.
    - Legacy flat ``reasoningText`` + ``reasoningOpaque``:
      - If ``reasoningText`` is present, it is a visible block; ``reasoningOpaque`` on an
        Anthropic model is recorded as ``has_signature=True`` (never ``encrypted_only``!).
      - If ONLY ``reasoningOpaque`` is present without ``reasoningText``: for OpenAI/reasoning
        models this is an encrypted-only block; for Anthropic it is recorded as redacted.
    """
    out = ReasoningSummary()
    inferred = infer_provider_from_model(model)
    rb = data.get("reasoningBlocks")

    if isinstance(rb, Mapping):
        raw_provider = str(rb.get("provider") or "").strip()
        provider = raw_provider or (
            "anthropic-messages" if inferred == "anthropic"
            else "openai-responses" if inferred == "openai"
            else (inferred or "unknown")
        )
        out.provider = provider
        dropped = rb.get("droppedBlocks")
        if isinstance(dropped, int) and not isinstance(dropped, bool) and dropped >= 0:
            out.dropped_blocks = dropped
        blocks = rb.get("blocks")
        if isinstance(blocks, list):
            for idx, blk in enumerate(blocks):
                if not isinstance(blk, Mapping):
                    continue
                btype = str(blk.get("type") or "").strip().lower()
                opaque_id = blk.get("id") if isinstance(blk.get("id"), str) else None
                dur = blk.get("durationMs") or blk.get("reasoningDurationMs")
                dur_ms = float(dur) if isinstance(dur, (int, float)) and not isinstance(dur, bool) else None
                title = blk.get("title") if isinstance(blk.get("title"), str) else None

                if btype == "redacted_thinking":
                    enc = blk.get("data") or blk.get("encrypted_content") or blk.get("encryptedContent") or ""
                    enc_bytes = _utf8_len(enc) if isinstance(enc, str) else 0
                    out.encrypted_only_blocks += 1
                    out.blocks.append(ThinkingBlock(
                        block_index=idx,
                        provider=provider,
                        block_kind="redacted",
                        has_encrypted_content=True,
                        encrypted_bytes=enc_bytes,
                        has_signature=bool(blk.get("signature")),
                        opaque_id=opaque_id,
                        duration_ms=dur_ms,
                        title=title,
                    ))
                    if blk.get("signature"):
                        out.has_signature = True
                    continue

                text = ""
                for key in ("thinking", "text", "content"):
                    val = blk.get(key)
                    if isinstance(val, str) and val:
                        text = val
                        break
                summary_text = _extract_summary_text(blk.get("summary"))
                if not text and summary_text:
                    text = summary_text

                sig = blk.get("signature")
                has_sig = isinstance(sig, str) and bool(sig)
                if has_sig:
                    out.has_signature = True

                enc_val = blk.get("encrypted_content") or blk.get("encryptedContent")
                has_enc = isinstance(enc_val, str) and bool(enc_val)
                enc_bytes = _utf8_len(enc_val) if has_enc and isinstance(enc_val, str) else 0

                if text:
                    chars = len(text)
                    out.chars += chars
                    out.visible_blocks += 1
                    if summary_text and has_enc:
                        bkind = "summary_with_encrypted"
                    elif summary_text:
                        bkind = "summary"
                    else:
                        bkind = "visible"
                    out.blocks.append(ThinkingBlock(
                        block_index=idx,
                        provider=provider,
                        block_kind=bkind,
                        text=text,
                        chars=chars,
                        has_encrypted_content=has_enc,
                        encrypted_bytes=enc_bytes,
                        has_signature=has_sig,
                        opaque_id=opaque_id,
                        duration_ms=dur_ms,
                        title=title,
                    ))
                elif has_enc:
                    out.encrypted_only_blocks += 1
                    out.blocks.append(ThinkingBlock(
                        block_index=idx,
                        provider=provider,
                        block_kind="encrypted_only",
                        has_encrypted_content=True,
                        encrypted_bytes=enc_bytes,
                        has_signature=has_sig,
                        opaque_id=opaque_id,
                        duration_ms=dur_ms,
                        title=title,
                    ))
            if out.blocks or out.dropped_blocks:
                return out

    # Legacy flat format: reasoningText + reasoningOpaque.
    r_text = data.get("reasoningText") if isinstance(data.get("reasoningText"), str) else ""
    r_opaque = data.get("reasoningOpaque") if isinstance(data.get("reasoningOpaque"), str) else ""
    if not r_text and not r_opaque:
        return out

    provider = "legacy-flat"
    out.provider = provider
    is_anthropic = inferred == "anthropic"
    if r_text:
        chars = len(r_text)
        out.chars = chars
        out.visible_blocks = 1
        # On Anthropic, reasoningOpaque alongside reasoningText is the cryptographic signature,
        # never an encrypted-only thinking block.
        has_sig = bool(r_opaque) and is_anthropic
        has_enc = bool(r_opaque) and not is_anthropic
        if has_sig:
            out.has_signature = True
        out.blocks.append(ThinkingBlock(
            block_index=0,
            provider=provider,
            block_kind="summary_with_encrypted" if has_enc else "visible",
            text=r_text,
            chars=chars,
            has_encrypted_content=has_enc,
            encrypted_bytes=_utf8_len(r_opaque) if has_enc else 0,
            has_signature=has_sig,
        ))
    elif r_opaque:
        out.encrypted_only_blocks = 1
        out.blocks.append(ThinkingBlock(
            block_index=0,
            provider=provider,
            block_kind="redacted" if is_anthropic else "encrypted_only",
            has_encrypted_content=True,
            encrypted_bytes=_utf8_len(r_opaque),
            has_signature=False,
        ))
    return out


def unpack_claude_thinking(content_blocks: Any) -> ReasoningSummary:
    """Unpack Anthropic ``thinking`` and ``redacted_thinking`` content blocks from Claude Code."""
    out = ReasoningSummary()
    if not isinstance(content_blocks, list):
        return out
    idx = 0
    for blk in content_blocks:
        if not isinstance(blk, Mapping):
            continue
        btype = blk.get("type")
        if btype == "thinking":
            out.provider = "anthropic-messages"
            text = blk.get("thinking") if isinstance(blk.get("thinking"), str) else ""
            sig = blk.get("signature") if isinstance(blk.get("signature"), str) else ""
            has_sig = bool(sig)
            if has_sig:
                out.has_signature = True
            chars = len(text)
            if text:
                out.chars += chars
                out.visible_blocks += 1
            out.blocks.append(ThinkingBlock(
                block_index=idx,
                provider="anthropic-messages",
                block_kind="visible" if text else "empty",
                text=text,
                chars=chars,
                has_signature=has_sig,
            ))
            idx += 1
        elif btype == "redacted_thinking":
            out.provider = "anthropic-messages"
            raw_data = blk.get("data") if isinstance(blk.get("data"), str) else ""
            out.encrypted_only_blocks += 1
            out.blocks.append(ThinkingBlock(
                block_index=idx,
                provider="anthropic-messages",
                block_kind="redacted",
                has_encrypted_content=True,
                encrypted_bytes=_utf8_len(raw_data),
            ))
            idx += 1
    return out
