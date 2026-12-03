# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""Unit and fixture tests for the v2 ingestion layer (src/aictl/ingesters/v2/).

Verifies all 12 Layout 14 bug fixes, forward-compatible schema-drift sweeping,
VS Code + Agent Host readers, Claude Code v2 reader, and Codex CLI v2 reader.
All fixtures are synthetic and anonymized.
"""

from __future__ import annotations

import hashlib
import json
import sqlite3
from pathlib import Path
from typing import Any

import pytest

from aictl.ingesters.v2 import (
    ClaudeSessionReader,
    CodexSessionReader,
    CopilotEventsReader,
    CopilotSessionReader,
    CopilotStoreV2Reader,
    MemoryV2Sink,
    SchemaObserver,
    VSCodeSessionReader,
    canonicalize_model,
    extract_provider_session_id,
    recursive_folder_signature,
    unpack_copilot_reasoning,
)

BASE_TS = "2026-11-15T10:00:00.000Z"
T1 = "2026-11-15T10:00:05.000Z"
T2 = "2026-11-15T10:00:10.000Z"
T3 = "2026-11-15T10:00:15.000Z"
T4 = "2026-11-15T10:00:20.000Z"
T5 = "2026-11-15T10:00:30.000Z"


def _write_jsonl(path: Path, records: list[dict[str, Any]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("\n".join(json.dumps(r) for r in records) + "\n", encoding="utf-8")


# ── Core contracts: canonicalization & provider-aware reasoning ──────────


def test_canonicalize_model_uniform_no_prefix_whitelist() -> None:
    assert canonicalize_model("claude-opus-5.5") == ("claude-opus-5-5", "claude-opus-5.5")
    assert canonicalize_model("claude-sonnet-4.6") == ("claude-sonnet-4-6", "claude-sonnet-4.6")
    # Non-whitelisted families must NEVER collapse to "unknown"
    assert canonicalize_model("grok-4.7") == ("grok-4.7", "grok-4.7")
    assert canonicalize_model("mai-code-2") == ("mai-code-2", "mai-code-2")
    assert canonicalize_model("hydrafusion-max") == ("hydrafusion-max", "hydrafusion-max")
    assert canonicalize_model("copilot/gpt-5.4") == ("gpt-5.4", "copilot/gpt-5.4")
    assert canonicalize_model("<synthetic>") == (None, "<synthetic>")
    assert canonicalize_model("unknown") == (None, None)


def test_provider_aware_reasoning_unpacking() -> None:
    # 1. Anthropic structured blocks: visible thinking + signature is NOT encrypted_only!
    anth = unpack_copilot_reasoning(
        {
            "reasoningBlocks": {
                "provider": "anthropic-messages",
                "blocks": [
                    {"type": "thinking", "thinking": "Step one", "signature": "sig-abc"},
                    {"type": "redacted_thinking", "data": "opaque-xyz"},
                ],
                "droppedBlocks": 1,
            }
        },
        model="claude-opus-5-5",
    )
    assert anth.provider == "anthropic-messages"
    assert anth.visible_blocks == 1
    assert anth.encrypted_only_blocks == 1
    assert anth.has_signature is True
    assert anth.dropped_blocks == 1
    assert [b.block_kind for b in anth.blocks] == ["visible", "redacted"]

    # 2. OpenAI responses: summary + encrypted_content is summary_with_encrypted, NOT encrypted_only!
    oai = unpack_copilot_reasoning(
        {
            "reasoningBlocks": {
                "provider": "openai-responses",
                "blocks": [
                    {
                        "type": "reasoning",
                        "id": "rs_1",
                        "summary": [{"type": "summary_text", "text": "Summarized plan"}],
                        "encrypted_content": "enc-blob-1",
                    },
                    {
                        "type": "reasoning",
                        "id": "rs_2",
                        "summary": [],
                        "encrypted_content": "enc-blob-2",
                    },
                ],
            }
        },
        model="gpt-5.4",
    )
    assert oai.visible_blocks == 1
    assert oai.encrypted_only_blocks == 1
    assert [b.block_kind for b in oai.blocks] == ["summary_with_encrypted", "encrypted_only"]

    # 3. Legacy flat Anthropic: reasoningText + reasoningOpaque is signature, NOT encrypted_only!
    flat_anth = unpack_copilot_reasoning(
        {"reasoningText": "Checking tests", "reasoningOpaque": "sig-12345"},
        model="claude-sonnet-4.6",
    )
    assert flat_anth.provider == "legacy-flat"
    assert flat_anth.visible_blocks == 1
    assert flat_anth.encrypted_only_blocks == 0
    assert flat_anth.has_signature is True


# ── Copilot CLI v2: all Layout 14 bug fixes + full sidecars ──────────────


def test_copilot_api_call_id_from_usage_id_and_skills_and_drift(tmp_path: Path) -> None:
    sink = MemoryV2Sink()
    observer = SchemaObserver()
    sdir = tmp_path / "11111111-1111-1111-1111-111111111111"
    sdir.mkdir()

    # workspace.yaml with user_named: false -> title_source must be "prompt" (Bug 11)
    (sdir / "workspace.yaml").write_text(
        "\n".join([
            "id: 11111111-1111-1111-1111-111111111111",
            "cwd: /repo/demo",
            "git_root: /repo/demo",
            "branch: main",
            "repository: example/demo",
            "host_type: github",
            "client_name: copilot-cli",
            "last_client_name: copilot-cli",
            "name: Fix login bug",
            "user_named: false",
            "fork_count: 2",
            "summary_count: 1",
            "mc_session_id: mc-sess-1",
            "mc_task_id: mc-task-1",
            "mc_pending_repository_warning: false",
            "remote_steerable: true",
            "future_ws_field: custom-val",
        ]) + "\n",
        encoding="utf-8",
    )

    _write_jsonl(
        sdir / "events.jsonl",
        [
            {
                "type": "session.start",
                "id": "e1",
                "timestamp": BASE_TS,
                "parentId": None,
                "data": {
                    "sessionId": "11111111-1111-1111-1111-111111111111",
                    "producer": "copilot-cli",
                    "copilotVersion": "2.1.0",
                    "selectedModel": "claude-opus-5.5",
                    "reasoningEffort": "high",
                    "context": {"cwd": "/repo/demo", "gitRoot": "/repo/demo", "branch": "main"},
                },
            },
            {
                "type": "user.message",
                "id": "e2",
                "timestamp": T1,
                "parentId": "e1",
                "data": {
                    "content": "Run checks and fix bug",
                    "transformedContent": "<wrap>Run checks and fix bug</wrap>",
                    "interactionId": "turn-1",
                    "source": "user",
                },
            },
            # Assistant message carrying reasoningBlocks + toolRequests correlated via usageId!
            {
                "type": "assistant.message",
                "id": "e3",
                "timestamp": T2,
                "parentId": "e2",
                "data": {
                    "messageId": "msg-1",
                    "apiCallId": "usage-call-99",
                    "model": "claude-opus-5.5",
                    "content": "Checking code now.",
                    "reasoningBlocks": {
                        "provider": "anthropic-messages",
                        "blocks": [{"type": "thinking", "thinking": "Inspect auth.py", "signature": "sig-1"}],
                    },
                    "toolRequests": [
                        {"toolCallId": "tc-read-1", "name": "view", "toolTitle": "View auth.py"},
                        {"toolCallId": "tc-edit-1", "name": "edit", "toolTitle": "Edit auth.py"},
                    ],
                },
            },
            # Bug 1: apiCallId is null, apiCallIdFromUsageId=true, id lives in accounting.usageId!
            # Also includes unknown future field to verify SchemaObserver + ext sweep.
            {
                "type": "session.usage_record",
                "id": "e4",
                "timestamp": T2,
                "parentId": "e3",
                "data": {
                    "apiCallIdFromUsageId": True,
                    "usage": {
                        "apiCallId": None,
                        "accounting": {"sourceSessionId": "s1", "sequence": 1, "usageId": "usage-call-99"},
                        "serviceRequestId": "srv-req-77",
                        "providerCallId": "prov-call-55",
                        "model": "claude-opus-5.5",
                        "inputTokens": 1000,
                        "cacheReadTokens": 600,
                        "cacheWriteTokens": 100,
                        "outputTokens": 200,
                        "reasoningTokens": 80,
                        "copilotUsage": {"totalNanoAiu": 125000000},
                        "cost": 1.0,
                        "duration": 1450.5,
                        "timeToFirstTokenMs": 320.0,
                        "outputTtftMs": 540.0,
                        "interTokenLatencyMs": 12.5,
                        "thinkingDroppedReasons": [f"reason-{i}" for i in range(70)],
                        "websocketFallbackReason": "upgrade_failed",
                        "websocketFallbackErrorKind": "http",
                        "websocketFallbackAfterMs": 0.0,
                        "websocketFallbackStatusCode": "503",
                        "parentToolCallId": "parent-call",
                        "maxOutputTokens": 4096,
                        "websocketFallbackReconnectAttempted": False,
                        "websocketFallbackStartedThisCall": False,
                        "fusion": {"phase": "draft"},
                        "instructionUpdateDeliveryId": "delivery-1",
                        "instructionUpdateLatestEventId": "update-1",
                        "resumeGeneration": 0,
                        "futureUsageMetric": 42,
                    },
                },
            },
            # Subagent lifecycle + cancelled subagent + subagent usage & file read preserving agent_id (Bugs 8, 9, 10)
            {
                "type": "subagent.started",
                "id": "e5",
                "timestamp": T2,
                "parentId": "e3",
                "data": {"toolCallId": "tc-sub-1", "agentId": "sub-1", "agentName": "helper", "agentType": "explore"},
            },
            {
                "type": "session.usage_record",
                "id": "e6",
                "timestamp": T3,
                "parentId": "e5",
                "agentId": "sub-1",
                "data": {
                    "usage": {
                        "apiCallId": "sub-call-1",
                        "model": "grok-4.7",
                        "thinkingDroppedReasons": {"incompatible": 2},
                        "websocketFallbackStatusCode": 0,
                        "inputTokens": 500,
                        "cacheReadTokens": 100,
                        "outputTokens": 100,
                        "copilotUsage": {"totalNanoAiu": 50000000},
                    }
                },
            },
            {
                "type": "tool.execution_start",
                "id": "e7",
                "timestamp": T3,
                "parentId": "e6",
                "agentId": "sub-1",
                "data": {"toolCallId": "tc-read-1", "toolName": "view", "arguments": {"path": "/repo/demo/auth.py"}},
            },
            {
                "type": "tool.execution_complete",
                "id": "e8",
                "timestamp": T3,
                "parentId": "e7",
                "agentId": "sub-1",
                "data": {"toolCallId": "tc-read-1", "success": True, "result": {"content": "def login(): pass"}},
            },
            {
                "type": "subagent.completed",
                "id": "e9",
                "timestamp": T4,
                "parentId": "e8",
                "data": {"toolCallId": "tc-sub-1", "agentId": "sub-1", "durationMs": 4500.0, "cancelled": True},
            },
            # Bug 5: skill.invoked + skill.invoked_ref + skill.context_delivered_ref + embedding_retrieval
            {
                "type": "skill.invoked",
                "id": "e10",
                "timestamp": T3,
                "parentId": "e8",
                "data": {"name": "testing", "contentId": "cid-1", "content": "Run pytest carefully", "trigger": "auto"},
            },
            {
                "type": "skill.invoked_ref",
                "id": "e11",
                "timestamp": T4,
                "parentId": "e10",
                "data": {"name": "testing", "contentId": "cid-1", "contentLength": 20, "trigger": "auto"},
            },
            {
                "type": "skill.context_delivered_ref",
                "id": "e12",
                "timestamp": T4,
                "parentId": "e11",
                "data": {"contentId": "cid-1", "source": "context"},
            },
            {
                "type": "model.embedding_retrieval_injection",
                "id": "e13",
                "timestamp": T4,
                "parentId": "e12",
                "data": {"names": ["auth-guide"], "content": "Retrieved auth snippet"},
            },
            # Bug 11: failed compaction + compactionTokensUsed -> requests(source='compaction')
            {
                "type": "session.compaction_complete",
                "id": "e14",
                "timestamp": T4,
                "parentId": "e13",
                "data": {
                    "compactionAttemptId": "cmp-1",
                    "success": False,
                    "error": "timeout",
                    "preCompactionTokens": 90000,
                    "compactionTokensUsed": {"input": 4000, "cachedInput": 1000, "output": 200},
                },
            },
            # Hook pair
            {"type": "hook.start", "id": "e15", "timestamp": T4, "parentId": "e14", "data": {"hookInvocationId": "h-1", "hookType": "preToolUse", "input": {"toolName": "edit"}}},
            {"type": "hook.end", "id": "e16", "timestamp": T5, "parentId": "e15", "data": {"hookInvocationId": "h-1", "hookType": "preToolUse", "success": True}},
            # Unknown future event type -> unmapped:<type> + schema_observations
            {
                "type": "session.future_feature_v99",
                "id": "e17",
                "timestamp": T5,
                "parentId": "e16",
                "data": {"alpha": 1, "beta": "hello"},
            },
        ],
    )

    reader = CopilotSessionReader(sink, observer=observer)
    session = reader.read_session_dir(sdir)
    observer.flush_to(sink)

    assert session is not None
    # Bug 11: user_named=False -> title_source="prompt"
    assert session["title"] == "Fix login bug"
    assert session["title_source"] == "prompt"
    assert session["user_named"] is False
    assert session["fork_count"] == 2
    assert session["mc_session_id"] == "mc-sess-1"
    assert session["initial_model"] == "claude-opus-5-5"
    assert session["initial_model_raw"] == "claude-opus-5.5"
    assert session["ext"]["workspace_yaml"]["future_ws_field"] == "custom-val"
    assert session["ext"]["workspace_yaml"]["mc_pending_repository_warning"] is False

    # Bug 1: api_call_id coalesced from accounting.usageId + reasoning correlated onto request!
    reqs = {r["request_key"]: r for r in sink.rows("requests")}
    assert "usage-call-99" in reqs
    main_req = reqs["usage-call-99"]
    assert main_req["api_call_id"] == "usage-call-99"
    assert main_req["service_request_id"] == "srv-req-77"
    assert main_req["provider_call_id"] == "prov-call-55"
    assert main_req["model"] == "claude-opus-5-5"
    assert main_req["input_tokens"] == 300  # 1000 - 600 - 100
    assert main_req["nano_aiu"] == 125000000
    assert main_req["thinking_visible_blocks"] == 1
    assert main_req["thinking_encrypted_only_blocks"] == 0
    assert main_req["thinking_has_signature"] is True
    assert main_req["thinking_dropped_reasons"] == [f"reason-{i}" for i in range(64)]
    assert main_req["websocket_fallback_reason"] == "upgrade_failed"
    assert main_req["websocket_fallback_error_kind"] == "http"
    assert main_req["websocket_fallback_after_ms"] == 0.0
    assert main_req["websocket_fallback_status_code"] == 503
    assert main_req["parent_tool_call_id"] == "parent-call"
    assert main_req["max_output_tokens"] == 4096
    assert main_req["ext"] == {
        "websocketFallbackReconnectAttempted": False, "websocketFallbackStartedThisCall": False,
        "fusion": {"phase": "draft"}, "instructionUpdateDeliveryId": "delivery-1",
        "instructionUpdateLatestEventId": "update-1", "resumeGeneration": 0, "futureUsageMetric": 42,
    }

    # Bug 7: grok-4.7 preserved on subagent request and agent row!
    assert reqs["sub-call-1"]["model"] == "grok-4.7"
    assert reqs["sub-call-1"]["thinking_dropped_reasons"] == {"incompatible": 2}
    assert reqs["sub-call-1"]["websocket_fallback_status_code"] is None

    # Bug 8: subagent tokens, nano_aiu, AND cancelled status!
    agents = {a["agent_id"]: a for a in sink.rows("agents")}
    sub = agents["sub-1"]
    assert sub["status"] == "cancelled"
    assert sub["cancelled"] is True
    assert sub["request_count"] == 1
    assert sub["input_tokens"] == 400
    assert sub["nano_aiu"] == 50000000
    assert sub["model"] == "grok-4.7"

    # Bug 9: turn separates own_request_count (1) vs subagent_request_count (1)
    turn = sink.rows("session_turns")[0]
    assert turn["own_request_count"] == 1
    assert turn["subagent_request_count"] == 1

    # Bug 10: file read preserves agent_id="sub-1"
    fevs = sink.rows("file_events")
    assert any(f["action"] == "read" and f["agent_id"] == "sub-1" and f["path"].endswith("auth.py") for f in fevs)

    # Bug 5: all 4 skill event kinds captured
    sk_kinds = {r["event_kind"] for r in sink.rows("skill_uses")}
    assert sk_kinds == {"invoked", "invoked_ref", "context_delivered_ref", "embedding_retrieved"}

    # Bug 11: failed compaction + compaction request
    cmps = sink.rows("compactions_and_rollovers")
    assert len(cmps) == 1 and cmps[0]["success"] is False
    assert "compact:e14" in reqs and reqs["compact:e14"]["source"] == "compaction"

    # Hook duration computed from hook.start -> hook.end
    hooks = sink.rows("hook_executions")
    assert len(hooks) == 1 and hooks[0]["duration_ms"] == 10000.0

    # Unmapped event + SchemaObserver drift tracking
    cfgs = {c["kind"]: c for c in sink.rows("session_config_events")}
    assert "unmapped:session.future_feature_v99" in cfgs
    obs_types = {o["entity_type"]: o for o in sink.rows("schema_observations")}
    assert "session.future_feature_v99" in obs_types
    assert obs_types["session.usage_record"]["unknown_keys"] == ["futureUsageMetric"]
    assert obs_types["workspace.yaml"]["unknown_keys"] == ["future_ws_field"]


@pytest.mark.parametrize("keep_text", [True, False])
def test_fusion_merges_late_handoffs_and_route_failures(tmp_path: Path, keep_text: bool) -> None:
    failure = {
        "attemptId": "a1", "syntheticModel": "copilot/fused", "policy": "balanced", "reason": "unavailable",
        "fallbackModel": "copilot/single", "routingLatencyMs": 0, "errorMessage": "Error: password=exampleValue",
    }
    checkpoint = {"codeChanges": {"linesAdded": 7, "linesRemoved": 0, "filesModified": ["one.py"]}}
    events = [
        ("session.fusion_route_failed", {"fusionId": "only", **failure}),
        ("session.fusion_route_failed", {"fusionId": "run", **failure}),
        ("session.fusion_resolved", {"fusionId": "run", "pattern": "paired"}),
        ("assistant.fusion_phase_started", {"fusionId": "run", "phaseId": "write", "effort": "high"}),
        ("assistant.fusion_phase_failed", {"fusionId": "run", "phaseId": "write", "errorReason": "timeout"}),
        ("session.fusion_change_checkpoint", checkpoint),
        ("session.fusion_change_checkpoint", checkpoint),
        ("session.fusion_completed", {"fusionId": "run", "outcome": "degraded", "degradedReason": "terminal",
                                      "linesAdded": 7, "nanoAiu": 0}),
        ("session.fusion_handoff", {"fusionId": "run", "sourcePhaseId": "write", "targetPhaseId": "judge",
                                    "targetModel": "copilot/judge", "message": {"content": "handoff detail " * 800}}),
        ("session.fusion_route_failed", {"fusionId": "run", **failure, "attemptId": "a2"}),
    ]
    records = [{"type": kind, "timestamp": T1, "id": str(i), "data": data} for i, (kind, data) in enumerate(events)]
    sink = MemoryV2Sink(keep_text=keep_text)
    if keep_text:
        reader = CopilotEventsReader("fusion-session", sink)
        for rec in records:
            reader.feed(rec)
        assert not sink.rows("fusion_runs") and not sink.rows("fusion_phases")
        reader.finalize()
    else:
        transcript = tmp_path / "extension-transcript.jsonl"
        _write_jsonl(transcript, records)
        VSCodeSessionReader(sink).read_extension_transcript(transcript)

    runs = {r["fusion_id"]: r for r in sink.rows("fusion_runs")}
    assert len(sink.rows("fusion_runs")) == len(runs) == 2
    assert runs["only"]["outcome"] == "route_failed" and runs["only"]["degraded_reason"] == "unavailable"
    run = runs["run"]
    assert (run["outcome"], run["degraded_reason"], run["lines_added"]) == ("degraded", "terminal", 7)
    assert (run["synthetic_model"], run["policy"], run["fallback_model"]) == ("fused", "balanced", "single")
    assert run["routing_latency_ms"] == run["nano_aiu"] == 0
    assert [a["attemptId"] for a in run["ext"]["route_failures"]] == ["a1", "a2"]
    assert run["ext"]["route_failures"][0]["errorMessage"] == "Error: password=<redacted>"
    phase, = sink.rows("fusion_phases")
    assert (phase["phase_id"], phase["status"], phase["effort"], phase["error_reason"]) == (
        "write", "failed", "high", "timeout",
    )
    assert (phase["handoff_target_phase_id"], phase["handoff_target_model"]) == ("judge", "judge")
    assert [r["status"] for r in sink.rows("session_timeline") if r["kind"] == "fusion"] == [
        "route_failed", "route_failed", "degraded", "handoff", "route_failed",
    ]
    snapshots = [r["detail"]["codeChanges"] for r in sink.rows("session_config_events")
                 if r["kind"] == "session.fusion_change_checkpoint"]
    assert snapshots == [checkpoint["codeChanges"]] * 2
    handoff, = [r for r in sink.rows("session_config_events") if r["kind"] == "session.fusion_handoff"]
    assert bool(handoff["content_blob_hash"]) == keep_text
    assert bool(sink.rows("content_blobs")) == keep_text
    assert "message" not in handoff["detail"]


@pytest.mark.parametrize("keep_text", [True, False])
def test_copilot_skill_refs_recover_invocation_metadata(keep_text: bool) -> None:
    sink = MemoryV2Sink(keep_text=keep_text)
    reader = CopilotEventsReader("skills", sink)
    content = "# Review résumé"
    digest = hashlib.sha256(content.encode()).hexdigest()
    ref = f"sha256:{digest}"
    path = r"C:\skills\review\SKILL.md"
    for kind, data in (
        ("skill.invoked", {"name": "review", "path": path, "pluginName": "tools", "pluginVersion": "2",
                           "source": "plugin", "trigger": "manual", "contentId": "inline-1", "content": content}),
        ("skill.context_delivered_ref", {"contentId": ref}),
        ("skill.invoked_ref", {"name": ref, "contentId": digest}),
        ("skill.invoked_ref", {"contentId": "inline-1"}),
    ):
        reader.feed({"type": kind, "timestamp": T1, "id": str(len(sink.rows("skill_uses"))), "data": data})
    uses = sink.rows("skill_uses")
    assert len(uses) == 4
    for row in uses:
        assert (row["name"], row["path"], row["plugin_name"], row["plugin_version"], row["source"], row["trigger"]) == (
            "review", path, "tools", "2", "plugin", "manual",
        )
        assert row["content_bytes"] == len(content.encode())
        assert row["content_blob_hash"] == (digest if keep_text else None)
    assert {row["name"] for row in sink.rows("session_timeline")} == {"review"}


@pytest.mark.parametrize(("tool", "args", "edits", "expected"), [
    ("edit", {"path": "a", "old_string": "keep\nold", "new_string": "keep\nx\ny"},
     [{"path": "b"}, {"path": "a"}], [("b", "edit", None, None), ("a", "edit", 2, 1)]),
    ("str_replace_editor", {"command": "str_replace", "old_str": "old", "new_str": ""},
     [{"path": "a"}], [("a", "edit", 0, 1)]),
    ("edit", {"path": "a", "oldString": "", "newString": "x"}, [], [("a", "edit", 1, 0)]),
    ("create_file", {"filePath": "a", "content": "first\nsecond\n"},
     [{"filePath": "a"}], [("a", "create", 2, 0)]),
    ("str_replace_editor", {"command": "create", "path": "a", "file_text": ""},
     [{"path": "a"}], [("a", "create", 0, 0)]),
    ("edit", {"path": "a", "old_str": "x", "new_str": "y"},
     [{"path": "a", "linesAdded": 0}], [("a", "edit", 0, None)]),
    ("apply_patch", {"input": "*** Update File: a\n-old\n+one\n+two\n*** Add File: b\n+new\n"},
     [{"path": "a"}], [("a", "edit", 2, 1), ("b", "edit", 1, 0)]),
    ("apply_patch", {"patch": "*** Update File: a\n-old\n+new\n"}, [{"path": "/work/a"}], [("/work/a", "edit", 1, 1)]),
])
def test_copilot_file_edit_counts(tool: str, args: dict, edits: list, expected: list) -> None:
    sink = MemoryV2Sink(keep_text=False)
    reader = CopilotEventsReader("s", sink)
    reader.feed({"type": "tool.execution_start", "timestamp": T1,
                 "data": {"toolCallId": "c", "toolName": tool, "arguments": args}})
    reader.feed({"type": "tool.execution_complete", "timestamp": T2,
                 "data": {"toolCallId": "c", "success": True, "fileEdits": edits}})
    assert [(r["path"], r["action"], r["lines_added"], r["lines_removed"]) for r in sink.rows("file_events")] == expected


def test_copilot_loaded_files_match_full_prompt_without_retaining_text(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("COPILOT_HOME", str(tmp_path / "home"))
    monkeypatch.delenv("COPILOT_CUSTOM_INSTRUCTIONS_DIRS", raising=False)
    instructions = tmp_path / "AGENTS.md"
    lines = "\n".join(f"Rule {i}: verify the inputs before starting the next step." for i in range(4))
    instructions.write_text(lines, encoding="utf-8")
    agent = tmp_path / ".github" / "agents" / "reviewer.agent.md"
    agent.parent.mkdir(parents=True)
    agent.write_text("review", encoding="utf-8")
    sink = MemoryV2Sink(keep_text=False)
    reader = CopilotEventsReader("loaded", sink)
    reader.apply_workspace_yaml({"git_root": str(tmp_path), "cwd": str(tmp_path)})
    skill = str(tmp_path / "SKILL.md")
    for ts in (T1, T2):
        for kind, data in (
            ("system.message", {"contentBlocks": [{"text": "x" * 8000}, {"text": lines}]}),
            ("skill.invoked", {"name": "check", "trigger": "manual", "path": skill}),
            ("skill.invoked_ref", {"name": "check", "path": skill + ".ref"}),
            ("subagent.selected", {"agentName": "reviewer"}),
        ):
            reader.feed({"type": kind, "data": data, "timestamp": ts, "agentId": "worker"})
    reader.finalize()
    files = sink.rows("session_loaded_files")
    assert len(files) == 3 and {r["agent_id"] for r in files} == {"worker"}
    assert {(r["path"], r["how"]): r["detail"] for r in files} == {
        (str(instructions), "system_prompt"): {"matched": 4, "total": 4},
        (skill, "skill"): {"name": "check", "trigger": "manual"},
        (str(agent), "custom_agent"): {"agent_name": "reviewer"},
    }
    assert not sink.rows("content_blobs")


def test_copilot_multi_shutdown_fallback_takes_latest_only(tmp_path: Path) -> None:
    """Bug 2: Resumed pre-usage_record session must use ONLY latest session.shutdown, never sum."""
    sink = MemoryV2Sink()
    reader = CopilotEventsReader("22222222-2222-2222-2222-222222222222", sink)
    reader.feed({"type": "session.start", "id": "s1", "timestamp": BASE_TS, "data": {"selectedModel": "gpt-5.4"}})
    # First shutdown (before resume): cumulative 1000 input tokens
    reader.feed({
        "type": "session.shutdown", "id": "sd1", "timestamp": T1,
        "data": {
            "shutdownType": "routine",
            "totalPremiumRequests": 1.0,
            "modelMetrics": {"gpt-5.4": {"requests": {"count": 2}, "usage": {"inputTokens": 1000, "outputTokens": 200, "cacheReadTokens": 400}}},
        },
    })
    reader.feed({"type": "session.resume", "id": "r1", "timestamp": T2, "data": {}})
    # Second shutdown (after resume): cumulative 1800 input tokens (INCLUDES the first 1000!)
    reader.feed({
        "type": "session.shutdown", "id": "sd2", "timestamp": T3,
        "data": {
            "shutdownType": "routine",
            "totalPremiumRequests": 2.0,
            "modelMetrics": {"gpt-5.4": {"requests": {"count": 3}, "usage": {"inputTokens": 1800, "outputTokens": 350, "cacheReadTokens": 800}}},
        },
    })
    row = reader.finalize()
    assert row["data_quality"] == "shutdown_fallback"
    assert row["request_count"] == 3  # NOT 2 + 3 = 5!
    assert row["input_tokens"] == 1000  # 1800 - 800, NOT summed with sd1!
    assert row["cache_read_tokens"] == 800
    assert row["output_tokens"] == 350
    assert row["premium_requests"] == 2.0


def test_copilot_session_db_ignores_factory_mirrors_and_reads_sidecars(tmp_path: Path) -> None:
    """Bug 8 + 11: session.db reads workflow_* only (ignoring factory_* mirrors), custom tables,
    rewind-file-snapshots/tracking.json, rewind-snapshots/index.json, autopilot-objective.json,
    recovery checkpoints, and recursive NTFS-safe signatures."""
    sdir = tmp_path / "33333333-3333-3333-3333-333333333333"
    sdir.mkdir()
    (sdir / "workspace.yaml").write_text("id: 33333333-3333-3333-3333-333333333333\ncreated_at: 2026-11-15T10:00:00Z\n", encoding="utf-8")

    # Build session.db with todos, workflow_* AND mirrored factory_* AND a custom agent table
    db_path = sdir / "session.db"
    conn = sqlite3.connect(db_path)
    conn.executescript("""
        CREATE TABLE todos (id TEXT PRIMARY KEY, title TEXT, description TEXT, status TEXT, created_at TEXT, updated_at TEXT);
        CREATE TABLE todo_deps (todo_id TEXT, depends_on TEXT);
        INSERT INTO todos VALUES ('t1', 'First', 'desc', 'done', '2026-11-15T10:00:00Z', '2026-11-15T10:01:00Z');
        INSERT INTO todos VALUES ('t2', 'Second', 'desc', 'pending', '2026-11-15T10:00:00Z', '2026-11-15T10:01:00Z');
        INSERT INTO todo_deps VALUES ('t2', 't1');

        CREATE TABLE workflow_runs (run_id TEXT PRIMARY KEY, workflow_name TEXT, status TEXT, started_at_ms INTEGER, completed_at_ms INTEGER, consumed_subagents INTEGER, consumed_nano_aiu INTEGER);
        CREATE TABLE factory_runs (run_id TEXT PRIMARY KEY, factory_name TEXT, status TEXT, started_at_ms INTEGER, completed_at_ms INTEGER, consumed_subagents INTEGER, consumed_nano_aiu INTEGER);
        INSERT INTO workflow_runs VALUES ('run-1', 'audit', 'completed', 1794736800000, 1794736860000, 2, 900000000);
        INSERT INTO factory_runs  VALUES ('run-1', 'audit', 'completed', 1794736800000, 1794736860000, 2, 900000000);

        CREATE TABLE workflow_agents (run_id TEXT, agent_id TEXT, tool_call_id TEXT, phase_id TEXT, label TEXT, agent_type TEXT, status TEXT, requested_model TEXT, resolved_model TEXT, started_at_ms INTEGER, completed_at_ms INTEGER, active_ms REAL);
        CREATE TABLE workflow_agent_observability (run_id TEXT, agent_id TEXT, requested_effort TEXT, resolved_effort TEXT, prompt_token_limit INTEGER, context_window_tokens INTEGER);
        INSERT INTO workflow_agents VALUES ('run-1', 'wf-ag-1', 'tc-1', 'p1', 'Worker 1', 'explore', 'completed', 'gpt-5.4', 'gpt-5.4', 1794736801000, 1794736810000, 8500.0);
        INSERT INTO workflow_agent_observability VALUES ('run-1', 'wf-ag-1', 'high', 'high', 200000, 256000);

        CREATE TABLE workflow_credit_charges (run_id TEXT, charge_id TEXT, nano_aiu INTEGER);
        CREATE TABLE workflow_credit_charge_attribution (run_id TEXT, charge_id TEXT, agent_id TEXT);
        INSERT INTO workflow_credit_charges VALUES ('run-1', 'chg-1', 450000000);
        INSERT INTO workflow_credit_charge_attribution VALUES ('run-1', 'chg-1', 'wf-ag-1');

        CREATE TABLE custom_scratch (k TEXT, v INTEGER);
        INSERT INTO custom_scratch VALUES ('a', 1), ('b', 2);
    """)
    conn.close()

    # Sidecars: autopilot-objective.json, rewind-file-snapshots/tracking.json, rewind-snapshots/index.json, recovery
    (sdir / "autopilot-objective.json").write_text(
        json.dumps({
            "version": 1,
            "current": {
                "id": 7, "status": "completed", "turnCount": 4, "continuationCount": 2,
                "creditCountNanoAiu": "1234567890123", "createdAt": BASE_TS, "updatedAt": T5,
            },
        }),
        encoding="utf-8",
    )
    (sdir / "rewind-file-snapshots").mkdir()
    (sdir / "rewind-file-snapshots" / "tracking.json").write_text(
        json.dumps({"schema": 1, "tracking": {"/repo/a.py": {"backupHash": "abc123", "timestamp": T1}}}),
        encoding="utf-8",
    )
    (sdir / "rewind-snapshots").mkdir()
    (sdir / "rewind-snapshots" / "index.json").write_text(
        json.dumps({"version": 1, "snapshots": [{"snapshotId": "snap-1", "timestamp": T2, "backupHashes": {"/repo/b.py": "b1"}}]}),
        encoding="utf-8",
    )
    rec_dir = sdir / "recovery" / "agents" / f"~{b'main'.hex()}"
    rec_dir.mkdir(parents=True)
    (rec_dir / "checkpoint.json").write_text(
        json.dumps({"revision": 3, "writer_window": "w2", "checkpoint": {"source_window": "w1", "body": "# Checkpoint"}}),
        encoding="utf-8",
    )

    sig1, _, _, _ = recursive_folder_signature(sdir)
    sink = MemoryV2Sink()
    row = CopilotSessionReader(sink).read_session_dir(sdir)
    assert row is not None
    assert row["todos_total"] == 2 and row["todos_completed"] == 1
    assert row["workflow_run_count"] == 1  # NOT 2 (factory_runs ignored!)
    assert len(sink.rows("workflow_runs")) == 1
    assert len(sink.rows("workflow_credit_charges")) == 1
    assert sink.rows("workflow_credit_charges")[0]["agent_id"] == "wf-ag-1"
    assert sink.rows("agents")[0]["resolved_effort"] == "high"
    assert sink.rows("autopilot_objectives")[0]["credit_count_nano_aiu"] == 1234567890123
    assert {f["source"] for f in sink.rows("file_events")} == {"rewind_tracking", "rewind_index"}
    assert sink.rows("session_folders")[0]["custom_db_tables"] == [{"table": "custom_scratch", "rows": 2}]
    assert any(c["kind"] == "rollover_checkpoint" and c["agent_id"] == "main" for c in sink.rows("compactions_and_rollovers"))

    # Nested subdirectory modification MUST change recursive_folder_signature!
    (rec_dir / "checkpoint.json").write_text(
        json.dumps({"revision": 4, "writer_window": "w2", "checkpoint": {"source_window": "w1", "body": "# Updated"}}),
        encoding="utf-8",
    )
    sig2, _, _, _ = recursive_folder_signature(sdir)
    assert sig2 != sig1


def test_copilot_store_v2_watermark_issue_refs_and_data_db(tmp_path: Path) -> None:
    """Bug 3: persisted watermark prevents duplicate replay; never clobbers events-backed sessions; reads issue refs & chat_parent_links."""
    store_db = tmp_path / "session-store.db"
    conn = sqlite3.connect(store_db)
    conn.executescript("""
        CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, repository TEXT, host_type TEXT, branch TEXT, summary TEXT, created_at TEXT, updated_at TEXT);
        CREATE TABLE session_refs (session_id TEXT, ref_type TEXT, ref_value TEXT, turn_index INTEGER, created_at TEXT);
        CREATE TABLE assistant_usage_events (session_id TEXT, model TEXT, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, cost REAL, duration REAL, created_at TEXT);
        INSERT INTO sessions VALUES ('ev-sess', '/repo/a', 'org/a', 'github', 'main', 'Event backed', '2026-11-15T10:00:00Z', '2026-11-15T10:05:00Z');
        INSERT INTO sessions VALUES ('old-sess', '/repo/b', 'org/b', 'github', 'dev', 'Deleted folder', '2026-11-15T09:00:00Z', '2026-11-15T09:05:00Z');
        INSERT INTO session_refs VALUES ('old-sess', 'pr', '42', 1, '2026-11-15T09:01:00Z');
        INSERT INTO session_refs VALUES ('old-sess', 'issue', '99', 1, '2026-11-15T09:01:00Z');
        INSERT INTO assistant_usage_events VALUES ('old-sess', 'grok-4.7', 500, 100, 100, 0, 0.5, 800.0, '2026-11-15T09:02:00Z');
    """)
    conn.close()

    data_db = tmp_path / "data.db"
    conn2 = sqlite3.connect(data_db)
    conn2.executescript("""
        CREATE TABLE chat_parent_links (parent_session_id TEXT, child_session_id TEXT, created_at TEXT);
        INSERT INTO chat_parent_links VALUES ('parent-1', 'child-1', '2026-11-15T10:00:00Z');
    """)
    conn2.close()

    sink = MemoryV2Sink()
    reader = CopilotStoreV2Reader(sink)
    c1 = reader.read_session_store(store_db, event_backed_sessions={"ev-sess"})
    assert c1["sessions"] == 1
    assert c1["requests"] == 1
    sess = sink.rows("sessions")[0]
    assert sess["session_id"] == "old-sess"
    assert sess["pr_refs"] == ["42"]
    assert sess["issue_refs"] == ["99"]
    assert sink.rows("requests")[0]["model"] == "grok-4.7"

    # Second poll with persisted watermark emits 0 duplicates!
    reader2 = CopilotStoreV2Reader(sink, watermark_state=reader.watermarks)
    c2 = reader2.read_session_store(store_db, event_backed_sessions={"ev-sess"})
    assert c2 == {"sessions": 0, "requests": 0, "turns": 0, "refs": 0, "checkpoints": 0}

    assert reader2.read_data_db(data_db) == 1
    assert sink.rows("session_aliases")[0]["alias_type"] == "copilot_parent_link"


# ── VS Code & Agent Host v2 readers ──────────────────────────────────────

def test_vscode_loaded_variables_and_slash_commands(tmp_path: Path) -> None:
    variables = [
        {"kind": "file", "value": {"path": "/p/run.prompt.md"}},
        {"kind": "file", "value": {"path": "/p/AGENTS.md"}},
        {"kind": "instructionFile", "value": {"fsPath": "/p/rules.txt"}},
        {"kind": "file", "value": {"path": "/p/ordinary.py"}},
    ]
    chat = tmp_path / "chat.jsonl"
    commands = ["explain", {"name": "fix"}, {"command": "run"}, {"variant": "future"}]
    _write_jsonl(chat, [{"kind": 0, "v": {
        "sessionId": "chat", "requests": [
            {"requestId": str(i), "timestamp": T1, "slashCommand": sc, "variableData": {"variables": variables}}
            for i, sc in enumerate(commands)
        ],
    }}])
    sink = MemoryV2Sink(keep_text=False)
    observer = SchemaObserver()
    VSCodeSessionReader(sink, observer=observer).read_chat_session_file(chat)
    assert [turn["slash_command"] for turn in sink.rows("session_turns")] == ["explain", "fix", "run", None]
    assert sink.rows("requests")[-1]["ext"]["slashCommand"] == {"variant": "future"}
    assert observer.rows()[0]["unknown_keys"] == []
    assert [(r["path"], r["how"]) for r in sink.rows("session_loaded_files")] == [
        ("/p/run.prompt.md", "prompt_file"), ("/p/AGENTS.md", "instructions"), ("/p/rules.txt", "instructions"),
    ]


def test_vscode_chat_session_patches_and_agent_host_aliases(tmp_path: Path) -> None:
    ws_dir = tmp_path / "workspaceStorage" / "abcd1234"
    (ws_dir / "chatSessions").mkdir(parents=True)
    (ws_dir / "workspace.json").write_text(json.dumps({"folder": "file:///c%3A/projects/sample"}), encoding="utf-8")

    chat_file = ws_dir / "chatSessions" / "vsc-sess-1.jsonl"
    _write_jsonl(
        chat_file,
        [
            {"kind": 0, "v": {"version": 3, "sessionId": "vsc-sess-1", "creationDate": 1794736800000, "initialLocation": "panel", "requests": []}},
            {"kind": 1, "k": ["customTitle"], "v": "Investigate memory usage"},
            {
                "kind": 2,
                "k": ["requests"],
                "v": [{
                    "requestId": "req-1",
                    "responseId": "resp-1",
                    "timestamp": 1794736801000,
                    "modelId": "copilot/claude-sonnet-4.6",
                    "message": {"text": "Check heap stats"},
                    "response": [],
                }],
            },
            {"kind": 1, "k": ["requests", 0, "promptTokens"], "v": 2400},
            {"kind": 1, "k": ["requests", 0, "completionTokens"], "v": 350},
            {"kind": 1, "k": ["requests", 0, "copilotCredits"], "v": 1.0},
            {"kind": 1, "k": ["requests", 0, "promptTokenDetails"], "v": [{"category": "System Instructions", "label": "System", "percentageOfPrompt": 25.0}]},
            {"kind": 1, "k": ["requests", 0, "result"], "v": {"timings": {"firstProgress": 210.0, "totalElapsed": 1800.0}, "metadata": {"resolvedModel": "claude-sonnet-4.6", "toolCallRounds": [{"id": "r1"}]}}},
            {
                "kind": 2,
                "k": ["requests", 0, "response"],
                "v": [
                    {"kind": "thinking", "value": "Checking profiler output", "reasoningDurationMs": 420.0, "generatedTitle": "Profiler check"},
                    {
                        "kind": "toolInvocationSerialized",
                        "toolCallId": "vtc-1",
                        "toolId": "run_in_terminal",
                        "isComplete": True,
                        "isConfirmed": {"type": 3, "reason": "user"},
                        "subAgentInvocationId": "vsub-1",
                        "toolSpecificData": {"commandLine": {"original": "pytest test/test_mem.py"}},
                    },
                    {"kind": "hook", "hookType": "postToolUse"},
                    {"kind": "textEditGroup", "uri": {"fsPath": "/projects/sample/app.py"}, "edits": []},
                    {"value": "Memory looks healthy."},
                ],
            },
        ],
    )

    # Also build agent-host.db linking ahp-chat:// -> copilotcli:/<uuid> + tool-spawn lineage
    gs_dir = tmp_path / "globalStorage"
    gs_dir.mkdir(parents=True)
    ah_db = gs_dir / "agent-host.db"
    conn = sqlite3.connect(ah_db)
    conn.executescript("""
        CREATE TABLE sessions_v2 (session_uri TEXT PRIMARY KEY, provider TEXT, registration_source TEXT, start_time INTEGER, modified_time INTEGER);
        CREATE TABLE chats_v2 (chat_uri TEXT PRIMARY KEY, owner_session_uri TEXT, parent_chat TEXT, origin TEXT, origin_session_uri TEXT, working_directories TEXT, metadata TEXT, archived INTEGER, tombstoned INTEGER);
        INSERT INTO sessions_v2 VALUES ('copilotcli:/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'copilotcli', 'discovery', 1794736800000, 1794736810000);
        INSERT INTO sessions_v2 VALUES ('copilotcli:/bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'copilotcli', 'explicit', 1794736805000, 1794736815000);
        INSERT INTO chats_v2 VALUES ('ahp-chat://parent-chat', 'copilotcli:/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', NULL, NULL, NULL, '["/repo/demo"]', '{"titleSource":"user"}', 0, 0);
        INSERT INTO chats_v2 VALUES ('ahp-chat://child-chat', 'copilotcli:/bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'ahp-chat://parent-chat', '{"kind":"tool","chat":"ahp-chat://parent-chat","toolCallId":"tc-spawn-1"}', 'copilotcli:/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '["/repo/demo"]', '{}', 0, 0);
    """)
    conn.close()
    (gs_dir / "agent-host-config.json").write_text(json.dumps({"permissions": "ask", "apiToken": "secret-should-strip"}), encoding="utf-8")

    sink = MemoryV2Sink()
    vs_reader = VSCodeSessionReader(sink)
    stats = vs_reader.read_user_dir(tmp_path)
    assert stats["chat_sessions"] == 1
    assert stats["agent_host_aliases"] == 2

    sess = sink.rows("sessions")[0]
    assert sess["title"] == "Investigate memory usage"
    assert sess["cwd"] == "c:/projects/sample"
    assert sess["premium_requests"] == 1.0
    assert sess["capabilities"]["credits"] is True
    assert sess["capabilities"]["thinking_blocks"] is True

    req = sink.rows("requests")[0]
    assert req["model"] == "claude-sonnet-4-6"
    assert req["cache_details_reported"] is False
    assert req["estimated_list_usd"] is None  # cache unreported -> never price as uncached!
    assert req["ttft_ms"] == 210.0 and req["duration_ms"] == 1800.0

    think = sink.rows("session_thinking")[0]
    assert think["duration_ms"] == 420.0 and think["title"] == "Profiler check"

    tool = sink.rows("tool_invocations")[0]
    assert tool["is_test_run"] is True and tool["test_label"] == "pytest"
    assert tool["confirm"] == "approved"
    assert len(sink.rows("permission_events")) == 1
    assert len(sink.rows("hook_executions")) == 1
    assert len(sink.rows("file_events")) == 1
    assert len(sink.rows("session_context_items")) == 1

    aliases = {a["alias_id"]: a for a in sink.rows("session_aliases")}
    assert aliases["ahp-chat://parent-chat"]["session_id"] == "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
    assert any(a["alias_type"] == "ahp_spawn_lineage" and a["detail"]["origin_tool_call_id"] == "tc-spawn-1" for a in aliases.values())
    cfg = sink.rows("tool_config_snapshots")[0]
    assert "apiToken" not in cfg["entries"]
    assert extract_provider_session_id("copilotcli:/abc-123") == ("copilotcli", "abc-123")


# ── Claude Code & Codex CLI v2 readers ───────────────────────────────────

def test_claude_loaded_files_deduplicate_across_main_and_subagents(tmp_path: Path) -> None:
    sid = "session"
    path = str(tmp_path / "CLAUDE.md")
    skill = str(tmp_path / "SKILL.md")
    instructions = {"type": "instructions", "files": [{"path": path, "type": "Project"}]}
    main = tmp_path / f"{sid}.jsonl"
    sub = tmp_path / "agent-worker.jsonl"
    _write_jsonl(main, [{"type": "attachment", "sessionId": sid, "timestamp": T1, "attachment": instructions}])
    _write_jsonl(sub, [
        {"type": "attachment", "timestamp": T2, "attachment": att} for att in (
            instructions, {"type": "nested_memory", "path": path},
            {"type": "invoked_skills", "skills": [{"path": skill}, {"path": "bundled:check"}]},
        )
    ])
    sink = MemoryV2Sink(keep_text=False)
    ClaudeSessionReader(sink).read_session_file(main, subagent_files=[sub])
    assert [(r["path"], r["how"], r["agent_id"], r["detail"]) for r in sink.rows("session_loaded_files")] == [
        (path, "instructions", None, {"type": "Project"}), (path, "nested_memory", "worker", None),
        (skill, "skill", "worker", None),
    ]


def test_claude_v2_reader_cache_1h_speed_geo_thinking_and_workflows(tmp_path: Path) -> None:
    proj_dir = tmp_path / "projects" / "demo"
    wf_dir = tmp_path / "workflows"
    wf_dir.mkdir(parents=True)
    sid = "44444444-4444-4444-4444-444444444444"
    main_jsonl = proj_dir / f"{sid}.jsonl"
    _write_jsonl(
        main_jsonl,
        [
            {"type": "custom-title", "sessionId": sid, "customTitle": "Refactor cache", "timestamp": BASE_TS},
            {"type": "user", "sessionId": sid, "uuid": "u1", "promptId": "p1", "cwd": "/repo/demo", "timestamp": T1, "message": {"role": "user", "content": "Refactor module"}},
            {
                "type": "assistant", "sessionId": sid, "uuid": "a1", "requestId": "req_01", "timestamp": T2,
                "speed": "fast", "inferenceGeo": "us", "effort": "high", "thinkingDurationMs": 600.0,
                "message": {
                    "id": "msg_01", "model": "claude-opus-5-5", "stop_reason": "tool_use",
                    "usage": {
                        "input_tokens": 1000, "output_tokens": 250,
                        "cache_read_input_tokens": 5000, "cache_creation_input_tokens": 800,
                        "cache_creation": {"ephemeral_1h_input_tokens": 300},
                    },
                    "content": [
                        {"type": "thinking", "thinking": "Plan edit", "signature": "sig-c"},
                        {"type": "redacted_thinking", "data": "enc-c"},
                        {"type": "tool_use", "id": "tu-1", "name": "Edit", "input": {"file_path": "/repo/demo/a.py", "old_string": "x = 1", "new_string": "x = 2\ny = 3"}},
                    ],
                },
            },
            {
                "type": "user", "sessionId": sid, "uuid": "u2", "timestamp": T3,
                "toolUseResult": {"structuredPatch": [{"lines": ["-x = 1", "+x = 2", "+y = 3"]}]},
                "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "tu-1", "content": "Updated"}]},
            },
            {
                "type": "system", "sessionId": sid, "uuid": "s1", "subtype": "compact_boundary", "timestamp": T4,
                "compactMetadata": {"trigger": "auto", "preTokens": 150000, "postTokens": 20000, "durationMs": 3200.0},
            },
        ],
    )
    (wf_dir / "wf_1.json").write_text(json.dumps({"id": "wf-1", "sessionId": sid, "name": "review", "status": "completed", "startedAt": T1}), encoding="utf-8")

    sink = MemoryV2Sink()
    row = ClaudeSessionReader(sink).read_session_file(main_jsonl, workflows_dir=wf_dir)
    assert row is not None
    assert row["title"] == "Refactor cache"
    assert row["workflow_run_count"] == 1
    assert row["compaction_count"] == 1
    assert row["lines_added"] == 2 and row["lines_removed"] == 1
    req = sink.rows("requests")[0]
    assert req["cache_creation_1h_tokens"] == 300
    assert req["speed"] == "fast"
    assert req["inference_geo"] == "us"
    assert req["thinking_visible_blocks"] == 1 and req["thinking_encrypted_only_blocks"] == 1
    assert req["estimated_list_usd"] and req["estimated_list_usd"] > 0


def test_codex_v2_reader_cumulative_deltas_and_patch(tmp_path: Path) -> None:
    codex_home = tmp_path / ".codex"
    rollout = codex_home / "sessions" / "2026" / "11" / "15" / "rollout-55555555-5555-5555-5555-555555555555.jsonl"
    sid = "55555555-5555-5555-5555-555555555555"
    _write_jsonl(
        rollout,
        [
            {"type": "session_meta", "timestamp": BASE_TS, "payload": {"session_id": sid, "cwd": "/repo/codex", "model": "gpt-5.4", "git": {"branch": "main", "commit_hash": "abc1234"}}},
            {"type": "event_msg", "timestamp": T1, "payload": {"type": "task_started", "turn_id": "t1"}},
            {"type": "event_msg", "timestamp": T1, "payload": {"type": "user_message", "message": "Patch util.py"}},
            {"type": "event_msg", "timestamp": T2, "payload": {"type": "token_count", "info": {"total_token_usage": {"input_tokens": 1000, "cached_input_tokens": 400, "output_tokens": 100, "reasoning_output_tokens": 30}}}},
            # Duplicate heartbeat -> ignored
            {"type": "event_msg", "timestamp": T2, "payload": {"type": "token_count", "info": {"total_token_usage": {"input_tokens": 1000, "cached_input_tokens": 400, "output_tokens": 100, "reasoning_output_tokens": 30}}}},
            # Second cumulative total -> delta: input=500 (cached=200 -> uncached=300), output=80
            {"type": "event_msg", "timestamp": T3, "payload": {"type": "token_count", "info": {"total_token_usage": {"input_tokens": 1500, "cached_input_tokens": 600, "output_tokens": 180, "reasoning_output_tokens": 50}}}},
            {"type": "response_item", "timestamp": T3, "payload": {"type": "custom_tool_call", "call_id": "c1", "name": "apply_patch", "input": "*** Update File: util.py\n@@\n-old\n+new\n+added"}},
            {"type": "response_item", "timestamp": T4, "payload": {"type": "custom_tool_call_output", "call_id": "c1", "output": "ok"}},
        ],
    )
    (codex_home / "session_index.jsonl").write_text(
        json.dumps({"id": sid, "thread_name": "Codex patch session", "user_named": True}) + "\n",
        encoding="utf-8",
    )

    sink = MemoryV2Sink()
    sids = CodexSessionReader(sink).read_codex_home(codex_home)
    assert sids == [sid]
    sess = sink.rows("sessions")[0]
    assert sess["title"] == "Codex patch session" and sess["title_source"] == "user"
    assert sess["request_count"] == 2
    assert sess["input_tokens"] == 900  # 600 + 300 uncached
    assert sess["cache_read_tokens"] == 600
    assert sess["output_tokens"] == 180
    assert sess["thinking_tokens"] == 50
    assert sess["lines_added"] == 2 and sess["lines_removed"] == 1
    assert sess["capabilities"]["token_accounting"] == "delta"
