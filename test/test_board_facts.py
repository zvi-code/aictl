# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""Per-call fact tables, from fixture files that use the tools' real field shapes."""

from __future__ import annotations

import json
import os
import sqlite3
import time
from datetime import datetime
from pathlib import Path

import pytest
from core_store_fakes import current

from aictl import records as fact_rows
from aictl.ingesters.call_facts import apply_patch_files, command_head, edit_line_counts, target_of
from aictl.ingesters.transcript_usage import TranscriptUsageIngester
from aictl.monitoring import tool_telemetry as tt
from aictl.records import AgentRow, FileWriteRow, RequestRow, SessionRow, ToolInvocationRow
from aictl.session_facts import SessionFacts
from aictl.state_file import StateFile
from aictl.stores.base import StoreError
from aictl.stores.testing import MemoryWriter
from aictl.tool_calls import ToolCalls

NOW = time.time()
SESSION = "11111111-1111-4111-8111-111111111111"
COPILOT_SID = "22222222-2222-4222-8222-222222222222"
DESKTOP_SID = "33333333-3333-4333-8333-333333333333"
VSCODE_SID = "44444444-4444-4444-8444-444444444444"
CHAT_ONLY_SID = "55555555-5555-4555-8555-555555555555"
MODEL = "claude-sonnet-4-5"


def iso(ago: float) -> str:
    return datetime.fromtimestamp(NOW - ago).astimezone().isoformat()


def write_lines(path: Path, lines: list[dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "a", encoding="utf-8") as fh:
        for line in lines:
            fh.write(json.dumps(line) + "\n")


@pytest.fixture
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("USERPROFILE", str(tmp_path))
    return tmp_path


class CapturedFacts(SessionFacts):
    def __init__(self, *, keeps_text=lambda: True, **kwargs):
        super().__init__(MemoryWriter(), keeps_text=keeps_text, **kwargs)
        self.tool_calls = ToolCalls(self.writer, keeps_text=keeps_text)


@pytest.fixture
def db():
    return CapturedFacts()


def make_ingester(db, root: Path, **kwargs) -> TranscriptUsageIngester:
    if isinstance(db, CapturedFacts):
        kwargs.setdefault("tool_calls", db.tool_calls)
    return TranscriptUsageIngester(
        db,
        claude_projects=root / "claude" / "projects",
        codex_sessions=root / "codex",
        copilot_state=root / "copilot" / "session-state",
        vscode_workspaces=root / "vscode" / "workspaceStorage",
        **kwargs,
    )


def rows(db, table, *fields, order=None, **filters):
    result = current(db.writer, table)
    if table in ("tool_invocations", "agents"):
        key = "dedup_key" if table == "tool_invocations" else "agent_id"
        defaults = {"input": "{}", "result_summary": "", "target": ""} if key == "dedup_key" else {"task": ""}
        retained = {(r["project"], r[key]): r for r in current(db.writer, table + "_text")}
        result = [defaults | row | {name: retained.get((row["project"], row[key]), {}).get(name, default)
                                    for name, default in defaults.items()} for row in result]
    result = [r for r in result if all(r.get(name) == value for name, value in filters.items())]
    if order:
        result.sort(key=lambda r: r[order])
    return [{field: r[field] for field in fields} for r in result] if fields else result


def count(db, table: str) -> int:
    return len(current(db.writer, table))


TOKEN_FIELDS = ("input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens")


def total_tokens(batch, fields=TOKEN_FIELDS):
    return sum(row[field] for row in batch for field in fields)


FACT_TABLES = ("requests", "tool_invocations", "session_prompts", "skill_uses", "agents", "file_write_events")


def all_counts(db) -> dict[str, int]:
    return {t: count(db, t) for t in FACT_TABLES}


# ── Claude Code fixtures ───────────────────────────────────────────────


def c_user(text, ago, **extra):
    return {
        "type": "user",
        "uuid": f"u-{ago}-{text[:6]}",
        "timestamp": iso(ago),
        "sessionId": SESSION,
        "cwd": "/work/proj",
        "isSidechain": False,
        "message": {"role": "user", "content": text},
        **extra,
    }


def c_assistant(msg_id, req, ago, *, inp=10, out=5, read=100, write=20, blocks=(), ref="", **extra):
    return {
        "type": "assistant",
        "uuid": f"a-{msg_id}-{ago}",
        "timestamp": iso(ago),
        "sessionId": SESSION,
        "cwd": "/work/proj",
        "isSidechain": False,
        "requestId": req,
        "requestRef": ref,
        "message": {
            "id": msg_id,
            "model": MODEL,
            "role": "assistant",
            "stop_reason": "end_turn",
            "content": list(blocks),
            "usage": {
                "input_tokens": inp,
                "output_tokens": out,
                "cache_read_input_tokens": read,
                "cache_creation_input_tokens": write,
                "cache_creation": {"ephemeral_1h_input_tokens": 0},
            },
        },
        **extra,
    }


def c_tool_use(tool_id, name, tool_input):
    return {"type": "tool_use", "id": tool_id, "name": name, "input": tool_input}


def c_tool_result(tool_id, ago, *, is_error=False, content="ok", decision=None, result=None):
    line = {
        "type": "user",
        "uuid": f"r-{tool_id}",
        "timestamp": iso(ago),
        "sessionId": SESSION,
        "cwd": "/work/proj",
        "isSidechain": False,
        "toolUseResult": result if result is not None else {"stdout": "x"},
        "message": {
            "role": "user",
            "content": [{"type": "tool_result", "tool_use_id": tool_id, "is_error": is_error, "content": content}],
        },
    }
    if decision:
        line["permissionDecision"] = decision
    return line


def claude_path(root: Path) -> Path:
    return root / "claude" / "projects" / "-work-proj" / f"{SESSION}.jsonl"


class TestClaude:
    def test_streamed_call_is_one_row_with_its_final_numbers(self, db, tmp_path):
        write_lines(
            claude_path(tmp_path),
            [
                {"type": "api-request", "id": "ref-1", "timestamp": iso(300), "sessionId": SESSION},
                c_user("do it", 310),
                c_assistant("m1", "r1", 295, out=1, ref="ref-1"),
                c_assistant("m1", "r1", 290, out=40, ref="ref-1"),
            ],
        )
        make_ingester(db, tmp_path).poll()
        got = rows(db, "requests")
        assert len(got) == 1
        row = got[0]
        assert (row["input_tokens"], row["output_tokens"], row["cache_read_tokens"], row["cache_creation_tokens"]) == (10, 40, 100, 20)
        assert row["source"] == "transcript"
        assert row["tool"] == "claude-code"
        assert row["project_path"] == "/work/proj"
        assert row["cost_usd"] > 0
        # From the api-request line to the last line of the reply.
        assert row["duration_ms"] == pytest.approx(10_000, abs=50)
        assert row["ttft_ms"] == 0

    def test_tokens_match_the_session_row(self, db, tmp_path):
        write_lines(
            claude_path(tmp_path),
            [c_assistant("m1", "r1", 100, inp=7, out=8, read=9, write=3), c_assistant("m2", "r2", 90, inp=1, out=2, read=3, write=4)],
        )
        make_ingester(db, tmp_path).poll()
        usage = rows(db, "session_usage")[0]
        requests = rows(db, "requests")
        total = {label: sum(row[field] for row in requests) for label, field in zip("iorw", TOKEN_FIELDS, strict=True)}
        assert (total["i"], total["o"], total["r"], total["w"]) == (
            usage["input_tokens"],
            usage["output_tokens"],
            usage["cache_read_tokens"],
            usage["cache_creation_tokens"],
        )

    def test_subagent_calls_count_once_with_role(self, db, tmp_path):
        sub = claude_path(tmp_path).parent / SESSION / "subagents" / "agent-abc.jsonl"
        write_lines(claude_path(tmp_path), [c_assistant("m1", "r1", 100)])
        sub_line = c_assistant("m2", "r2", 90, agentId="abc", isSidechain=True)
        write_lines(sub, [{**c_user("explore this", 95), "agentId": "abc", "isSidechain": True}, sub_line])
        sub.with_name("agent-abc.meta.json").write_text(json.dumps({"agentType": "Explore", "description": "x"}))
        # A resumed session replays the same call in another file.
        write_lines(claude_path(tmp_path).with_name("99999999-9999-4999-8999-999999999999.jsonl"), [sub_line])
        make_ingester(db, tmp_path).poll()
        got = {r["agent_id"]: r for r in rows(db, "requests")}
        assert set(got) == {"", "abc"}
        assert got["abc"]["session_id"] == SESSION
        agent = rows(db, "agents")[0]
        assert (agent["agent_id"], agent["session_id"], agent["task"], agent["is_sidechain"]) == ("abc", SESSION, "Explore", 1)
        prompts = rows(db, "session_prompts", "agent_id", "text")
        assert prompts == [{"agent_id": "abc", "text": "explore this"}]

    def test_prompts_exclude_tool_results_notifications_and_local_commands(self, db, tmp_path):
        write_lines(
            claude_path(tmp_path),
            [
                c_user("real prompt", 100, origin={"kind": "human"}),
                c_user("<task-notification>done</task-notification>", 95, origin={"kind": "task-notification"}),
                c_user("<command-name>/clear</command-name>", 94),
                c_user("<local-command-stdout>x</local-command-stdout>", 93),
                c_user("injected", 92, isMeta=True),
                c_user("<system-reminder>note</system-reminder>\nafter reminder", 91),
                c_tool_result("t1", 90),
            ],
        )
        make_ingester(db, tmp_path).poll()
        assert [r["text"] for r in rows(db, "session_prompts", order="ts")] == ["real prompt", "after reminder"]

    def test_task_notification_is_not_a_human_turn(self, db, tmp_path):
        write_lines(
            claude_path(tmp_path),
            [
                c_user("real prompt", 100, origin={"kind": "human"}),
                c_user("<task-notification>done</task-notification>", 95, origin={"kind": "task-notification"}),
                c_assistant("m1", "r1", 90),
            ],
        )
        make_ingester(db, tmp_path).poll()
        assert rows(db, "session_usage")[0]["turn_count"] == 1

    def test_command_resolves_to_a_prompt_file_and_a_skill(self, db, tmp_path):
        project = tmp_path / "proj"
        (project / ".claude" / "commands").mkdir(parents=True)
        (project / ".claude" / "commands" / "review.md").write_text("x")
        (project / ".claude" / "skills" / "grind").mkdir(parents=True)
        (project / ".claude" / "skills" / "grind" / "SKILL.md").write_text("x")
        cwd = {"cwd": str(project)}
        write_lines(
            claude_path(tmp_path),
            [
                c_user("<command-message>review</command-message><command-name>/review</command-name><command-args>src</command-args>", 100) | cwd,
                c_user("<command-name>/grind</command-name>", 90) | cwd,
                c_user("<command-name>/gone</command-name>", 80) | cwd,
            ],
        )
        make_ingester(db, tmp_path).poll()
        got = rows(db, "session_prompts", "text", "prompt_file", order="ts")
        assert got[0] == {"text": "/review src", "prompt_file": ".claude/commands/review.md"}
        assert got[1]["prompt_file"] == ".claude/skills/grind/SKILL.md"
        assert got[2] == {"text": "/gone", "prompt_file": ""}
        assert [(r["name"], r["trigger"]) for r in rows(db, "skill_uses")] == [("grind", "user")]

    def test_tool_call_fields_and_confirmations(self, db, tmp_path):
        write_lines(
            claude_path(tmp_path),
            [
                c_assistant("m1", "r1", 100, blocks=[c_tool_use("t1", "Bash", {"command": "pytest -q tests", "description": "run"})]),
                c_tool_result("t1", 90, is_error=True, content="Exit code 2\nfailed", decision={"decision": "accept", "source": "user_temporary"}),
                c_assistant("m2", "r2", 80, blocks=[c_tool_use("t2", "Read", {"file_path": "/work/proj/a.py"})]),
                c_tool_result("t2", 79, decision={"decision": "accept", "source": "config"}),
                c_assistant("m3", "r3", 70, blocks=[c_tool_use("t3", "Bash", {"command": "rm -rf x"})]),
                c_tool_result("t3", 69, is_error=True, content="denied", decision={"decision": "reject", "source": "config"}),
                c_assistant("m4", "r4", 60, blocks=[c_tool_use("t4", "Skill", {"skill": "ui-review"})]),
            ],
        )
        make_ingester(db, tmp_path).poll()
        got = {r["source_event_id"]: r for r in rows(db, "tool_invocations")}
        assert got["t1"]["target"] == "pytest -q tests"
        assert got["t1"]["exit_code"] == 2
        assert got["t1"]["is_error"] == 1
        assert got["t1"]["confirm"] == "approved"
        assert got["t1"]["duration_ms"] == 0, "a person answered, so this time holds the wait"
        assert got["t2"]["duration_ms"] == pytest.approx(1000, abs=50)
        assert got["t2"]["confirm"] == "auto"
        assert got["t2"]["exit_code"] is None
        assert got["t3"]["confirm"] == "blocked"
        assert got["t4"]["duration_ms"] == 0  # no result yet
        assert [r["name"] for r in rows(db, "skill_uses")] == ["ui-review"]

    def test_a_person_rejection_is_denied_and_a_guard_refusal_is_blocked(self, db, tmp_path):
        rejected = c_tool_result("t1", 90, is_error=True, content="The user doesn't want to proceed", decision={})
        rejected["toolDenialKind"] = "user-rejected"
        by_rule = c_tool_result("t2", 80, is_error=True, content="Permission denied",
                                decision={"decision": "reject", "source": "hook", "reasonType": "hook"})
        by_rule["toolDenialKind"] = "permission-rule"
        guard = c_tool_result("t3", 70, is_error=True, content="<tool_use_error>Blocked: invented guard reason</tool_use_error>",
                              result="Error: Blocked: invented guard reason")
        validation = c_tool_result("t4", 60, is_error=True, content="<tool_use_error>File has not been read yet</tool_use_error>")
        write_lines(
            claude_path(tmp_path),
            [
                c_assistant("m1", "r1", 100, blocks=[c_tool_use("t1", "Bash", {"command": "rm -rf build"})]), rejected,
                c_assistant("m2", "r2", 85, blocks=[c_tool_use("t2", "Bash", {"command": "curl x"})]), by_rule,
                c_assistant("m3", "r3", 75, blocks=[c_tool_use("t3", "Bash", {"command": "sleep 300 && ls"})]), guard,
                c_assistant("m4", "r4", 65, blocks=[c_tool_use("t4", "Edit", {"file_path": "/work/proj/a.py"})]), validation,
            ],
        )
        make_ingester(db, tmp_path).poll()
        got = {r["source_event_id"]: r for r in rows(db, "tool_invocations")}
        assert got["t1"]["confirm"] == "denied", "the person refused the call at its prompt"
        assert got["t1"]["duration_ms"] == 0
        assert got["t2"]["confirm"] == "blocked"
        assert (got["t3"]["confirm"], got["t3"]["is_error"]) == ("blocked", 1), "Claude Code's own guard refused it"
        assert got["t4"]["confirm"] == "", "a failed check of the arguments is a failure, not a refusal"

    def test_line_counts_prefer_the_patch_then_the_input(self, db, tmp_path):
        patch = {"filePath": "/work/proj/a.py", "structuredPatch": [{"lines": [" same", "-old", "+new", "+more"]}]}
        write_lines(
            claude_path(tmp_path),
            [
                c_assistant("m1", "r1", 100, blocks=[c_tool_use("e1", "Edit", {"file_path": "a.py", "old_string": "old", "new_string": "new\nmore"})]),
                c_tool_result("e1", 99, result=patch),
                c_assistant("m2", "r2", 90, blocks=[c_tool_use("w1", "Write", {"file_path": "/work/proj/b.py", "content": "1\n2\n3\n"})]),
                c_tool_result("w1", 89, result={"type": "create", "structuredPatch": []}),
                c_assistant("m3", "r3", 80, blocks=[c_tool_use("e2", "Edit", {"file_path": "/work/proj/c.py", "old_string": "a", "new_string": "b"})]),
                c_tool_result("e2", 79, is_error=True, content="no match"),
            ],
        )
        make_ingester(db, tmp_path).poll()
        got = {r["path"].replace("\\", "/"): json.loads(r["detail"]) for r in rows(db, "file_write_events")}
        assert (got["/work/proj/a.py"]["lines_added"], got["/work/proj/a.py"]["lines_removed"]) == (2, 1)
        assert (got["/work/proj/b.py"]["lines_added"], got["/work/proj/b.py"]["lines_removed"]) == (3, 0)
        assert "/work/proj/c.py" not in got  # the edit failed
        edit = rows(db, "tool_invocations", source_event_id="e1")[0]
        assert json.loads(edit["input"])["new_string"] == "new\nmore"

    def test_an_edit_without_a_patch_counts_the_lines_a_diff_changes(self, db, tmp_path):
        """A subagent's Edit result carries no structuredPatch: the counts come from its strings, by a line diff."""
        old, new = "def f():\n    a = 1\n    keep()\n    b = 2\n    return a\n", "def f():\n    a = 10\n    keep()\n    b = 20\n    return a\n"
        write_lines(
            claude_path(tmp_path),
            [
                c_assistant("m1", "r1", 100, blocks=[c_tool_use("e1", "Edit", {"file_path": "/work/proj/a.py", "old_string": old, "new_string": new})]),
                c_tool_result("e1", 99, result={"filePath": "/work/proj/a.py", "oldString": old, "newString": new}),
                c_assistant("m2", "r2", 90, blocks=[c_tool_use("e2", "MultiEdit", {"file_path": "/work/proj/b.py", "edits": [
                    {"old_string": "x\ny\nz", "new_string": "X\ny\nZ"}, {"old_string": "p", "new_string": "p\nq"}]})]),
                c_tool_result("e2", 89, result={"filePath": "/work/proj/b.py"}),
            ],
        )
        make_ingester(db, tmp_path).poll()
        got = {r["path"].replace("\\", "/"): json.loads(r["detail"]) for r in rows(db, "file_write_events")}
        assert (got["/work/proj/a.py"]["lines_added"], got["/work/proj/a.py"]["lines_removed"]) == (2, 2)
        assert (got["/work/proj/b.py"]["lines_added"], got["/work/proj/b.py"]["lines_removed"]) == (3, 2)

    def test_api_error_is_a_failed_request_with_no_tokens(self, db, tmp_path):
        line = c_assistant("m9", "r9", 100, inp=0, out=0, read=0, write=0, isApiErrorMessage=True, error="rate_limit")
        line["message"]["model"] = "<synthetic>"
        synthetic = c_assistant("m8", "r8", 99, inp=0, out=0, read=0, write=0)
        synthetic["message"]["model"] = "<synthetic>"
        write_lines(claude_path(tmp_path), [line, synthetic])
        make_ingester(db, tmp_path).poll()
        got = rows(db, "requests", "is_error", "error_type", "input_tokens", "model")
        # Kept as a failed request, marked by Claude Code's placeholder model so a count of answered calls skips it.
        assert got == [{"is_error": 1, "error_type": "rate_limit", "input_tokens": 0, "model": "<synthetic>"}]


class TestSupersededRows:
    @pytest.mark.parametrize("otel_first", [True, False])
    def test_an_otel_tool_result_and_the_transcript_call_are_one_row(self, db, tmp_path, otel_first):
        # Claude Code's OTel tool_result names the call by its tool_use id. Keyed apart from the transcript's
        # row it stayed as a second call with no agent and no project: the store held 15,793 such rows in a
        # week, one per call the transcript also recorded, and a project's tool calls read 3x their own.
        otel = ToolInvocationRow(ts=NOW - 80, source_ts=NOW - 80, session_id=SESSION, tool="claude-code",
                                 tool_name="Bash", source="otel", source_event_id="toolu_1")
        if otel_first:
            db.tool_calls.record([otel])
        write_lines(claude_path(tmp_path), [c_assistant("m1", "r1", 100, blocks=[c_tool_use("toolu_1", "Bash", {"command": "ls"})]),
                                            c_tool_result("toolu_1", 90)])
        make_ingester(db, tmp_path).poll()
        if not otel_first:
            db.tool_calls.record([otel])
        tools = rows(db, "tool_invocations")
        assert [(t["source"], t["project_path"]) for t in tools] == [("transcript", "/work/proj")]

    def test_other_writers_rows_for_covered_calls_go_away(self, db, tmp_path):
        ts = NOW - 200
        db.requests([RequestRow(ts=ts, source_ts=ts, session_id=SESSION, tool="claude-code", model=MODEL, input_tokens=10, source="otel")])
        db.requests([RequestRow(ts=ts, source_ts=ts, session_id=SESSION, tool="claude-code", model=MODEL, input_tokens=10, source="claude-code-jsonl")])
        db.tool_calls.record([
            ToolInvocationRow(ts=ts, session_id=SESSION, tool="claude-code", tool_name="Bash", source="otel", source_event_id="span"),
            ToolInvocationRow(ts=ts, session_id=SESSION, tool="claude-code", tool_name="Bash", source="hook", source_event_id="t1", result_summary="kept", input={"command": "ls"})
        ])
        # A live row for a call newer than the file stays until the file catches up.
        live = NOW - 1
        db.requests([RequestRow(ts=live, source_ts=live, session_id=SESSION, tool="claude-code", model=MODEL, source="otel")])
        write_lines(
            claude_path(tmp_path),
            [c_assistant("m1", "r1", 100, blocks=[c_tool_use("t1", "Bash", {"command": "ls"})]), c_tool_result("t1", 90)],
        )
        make_ingester(db, tmp_path).poll()
        assert {r["source"] for r in rows(db, "requests")} >= {"otel", "transcript"}
        tools = rows(db, "tool_invocations")
        assert len(tools) == 1
        assert tools[0]["source"] == "transcript"
        assert tools[0]["result_summary"] == "kept"  # what only the hook had
        assert tools[0]["duration_ms"] > 0

    @staticmethod
    def _reported(ago, **counts):
        """What Claude Code telemetry reports for the call that c_assistant writes."""
        ts = NOW - ago
        numbers = dict(input_tokens=10, output_tokens=5, cache_read_tokens=100, cache_creation_tokens=20) | counts
        return RequestRow(ts=ts, source_ts=ts, session_id=SESSION, tool="claude-code", model=MODEL, source="otel",
                          prompt_id="p1", **numbers)

    def test_a_call_reported_by_telemetry_then_read_from_the_file_is_one_row(self, db, tmp_path):
        db.requests([self._reported(99)])
        assert count(db, "requests") == 1
        write_lines(claude_path(tmp_path), [c_assistant("m1", "r1", 100)])
        make_ingester(db, tmp_path).poll()
        stored, = rows(db, "requests")
        assert stored["source"] == "transcript" and stored["input_tokens"] == 10
        assert stored["prompt_id"] == "p1"  # what only the telemetry had

    def test_a_call_read_from_the_file_then_reported_by_telemetry_is_one_row(self, db, tmp_path):
        write_lines(claude_path(tmp_path), [c_assistant("m1", "r1", 100)])
        make_ingester(db, tmp_path).poll()
        db.requests([self._reported(99)])
        stored, = rows(db, "requests")
        assert stored["source"] == "transcript" and stored["prompt_id"] == "p1"
        # The same report again, as a retried export sends it, adds nothing.
        db.requests([self._reported(99)])
        assert count(db, "requests") == 1

    def test_two_calls_with_the_same_counts_pair_one_to_one(self, db, tmp_path):
        db.requests([self._reported(99), self._reported(89), self._reported(79)])
        write_lines(claude_path(tmp_path), [c_assistant("m1", "r1", 100), c_assistant("m2", "r2", 90)])
        make_ingester(db, tmp_path).poll()
        assert sorted(r["source"] for r in rows(db, "requests")) == ["otel", "transcript", "transcript"]

    def test_a_reported_call_with_other_counts_stays_until_the_file_has_it(self, db, tmp_path):
        db.requests([self._reported(99, output_tokens=7)])
        write_lines(claude_path(tmp_path), [c_assistant("m1", "r1", 100)])
        make_ingester(db, tmp_path).poll()
        assert sorted(r["source"] for r in rows(db, "requests")) == ["otel", "transcript"]

    def test_team_scan_cannot_bring_rows_back(self, db, tmp_path):
        write_lines(claude_path(tmp_path), [c_assistant("m1", "r1", 100)])
        make_ingester(db, tmp_path).poll()
        transcript, = rows(db, "requests")
        db.requests([RequestRow(ts=NOW - 100, source_ts=NOW - 100, session_id=SESSION, tool="claude-code", model=MODEL,
                                dedup_key=transcript["dedup_key"], input_tokens=10, source="claude-code-jsonl")])
        assert rows(db, "requests") == [transcript]

    def test_team_scan_row_stays_without_a_transcript(self, db):
        db.requests([RequestRow(ts=NOW, source_ts=NOW, session_id="other", tool="claude-code", model=MODEL, source="claude-code-jsonl")])
        assert count(db, "requests") == 1

    def test_team_scan_keeps_a_stored_role(self, db):
        db.session(SessionRow(SESSION, "claude-code", project_path="/x"))
        db.write(_agent_facts())
        db.agents([AgentRow(agent_id="abc", session_id=SESSION, tool="claude-code", input_tokens=5)])
        row = rows(db, "agents", "task", "input_tokens")[0]
        assert row == {"task": "Explore", "input_tokens": 5}

    def test_hook_file_write_after_transcript_is_ignored(self, db, tmp_path):
        write_lines(
            claude_path(tmp_path),
            [c_assistant("m1", "r1", 100, blocks=[c_tool_use("e1", "Write", {"file_path": "/x/a.py", "content": "1\n"})]), c_tool_result("e1", 90, result={})],
        )
        make_ingester(db, tmp_path).poll()
        late = FileWriteRow(ts=NOW, path="/x/a.py", session_id=SESSION, source_event_id="e1", source_event_kind="hook:PostToolUse")
        db.file_writes([late], transcript=False)
        assert any(r["source_event_kind"] == "transcript" for r in rows(db, "file_write_events"))

    def test_hook_file_write_before_transcript_is_replaced(self, db, tmp_path):
        early = FileWriteRow(ts=NOW - 100, path="/x/a.py", session_id=SESSION, source_event_id="e1", source_event_kind="hook:PostToolUse")
        db.file_writes([early], transcript=False)
        write_lines(
            claude_path(tmp_path),
            [c_assistant("m1", "r1", 100, blocks=[c_tool_use("e1", "Write", {"file_path": "/x/a.py", "content": "1\n"})]), c_tool_result("e1", 90, result={})],
        )
        make_ingester(db, tmp_path).poll()
        got = rows(db, "file_write_events", "detail", source_event_kind="transcript")
        assert len(got) == 1
        assert json.loads(got[0]["detail"])["lines_added"] == 1


def _agent_facts():
    from aictl.records import CallFacts

    return CallFacts(agents=[AgentRow(agent_id="abc", session_id=SESSION, tool="claude-code", task="Explore", is_sidechain=1, started_at=NOW)])


# ── Copilot fixtures ───────────────────────────────────────────────────


def ev(kind, ago, data=None, **extra):
    return {"type": kind, "id": f"{kind}-{ago}", "timestamp": iso(ago), "data": data or {}, **extra}


def usage_record(ago, *, inp=120, out=30, read=80, write=10, agent="", api="", **more):
    usage = {
        "model": MODEL,
        "inputTokens": inp,
        "outputTokens": out,
        "cacheReadTokens": read,
        "cacheWriteTokens": write,
        "duration": 1500,
        "timeToFirstTokenMs": 400.0,
        "finishReason": "stop",
        "apiCallId": api,
        **more,
    }
    return ev("session.usage_record", ago, {"usage": usage}, **({"agentId": agent} if agent else {}))


def copilot_events(root: Path, sid: str = COPILOT_SID) -> Path:
    return root / "copilot" / "session-state" / sid / "events.jsonl"


def make_store(root: Path, rows_: list[tuple], app_sessions: dict[str, str] | None = None) -> None:
    home = root / "copilot"
    home.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(home / "session-store.db")
    conn.execute(
        "CREATE TABLE IF NOT EXISTS assistant_usage_events (id INTEGER PRIMARY KEY, session_id TEXT, turn_index INT, agent_id TEXT,"
        " parent_tool_call_id TEXT, model TEXT, input_tokens INT, output_tokens INT, cache_read_tokens INT, cache_write_tokens INT,"
        " total_nano_aiu INT, duration_ms INT, time_to_first_token_ms REAL, output_ttft_ms REAL, finish_reason TEXT, created_at TEXT)"
    )
    conn.execute("CREATE TABLE IF NOT EXISTS turns (id INTEGER PRIMARY KEY, session_id TEXT)")
    conn.execute("CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, cwd TEXT, branch TEXT)")
    conn.execute("INSERT OR REPLACE INTO sessions VALUES(?, '/work/stored', 'main')", (COPILOT_SID,))
    conn.executemany(
        "INSERT INTO assistant_usage_events(session_id, agent_id, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,"
        " total_nano_aiu, duration_ms, time_to_first_token_ms, output_ttft_ms, finish_reason, created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
        rows_,
    )
    conn.commit()
    conn.close()
    if app_sessions:
        data = sqlite3.connect(home / "data.db")
        data.execute(
            "CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, session_type TEXT, total_input_tokens INT, total_cached_tokens INT,"
            " total_output_tokens INT, total_nano_aiu INT, model TEXT, created_at TEXT, updated_at TEXT)"
        )
        data.executemany(
            "INSERT OR REPLACE INTO sessions VALUES(?,?,0,0,0,0,'','','')", list(app_sessions.items())
        )
        data.commit()
        data.close()


class TestCopilot:
    def test_requests_with_disjoint_tokens_ttft_and_subagent(self, db, tmp_path):
        write_lines(
            copilot_events(tmp_path),
            [
                ev("session.start", 500, {"context": {"cwd": "/work/cli"}}),
                usage_record(400, api="a1"),
                usage_record(390, inp=200, out=50, read=150, write=0, agent="sub-1", api="a2"),
            ],
        )
        make_ingester(db, tmp_path).poll()
        got = {r["agent_id"]: r for r in rows(db, "requests")}
        main = got[""]
        assert (main["input_tokens"], main["output_tokens"], main["cache_read_tokens"], main["cache_creation_tokens"]) == (30, 30, 80, 10)
        assert (main["duration_ms"], main["ttft_ms"], main["finish_reason"]) == (1500, 400, "stop")
        assert main["tool"] == "copilot-cli"
        assert main["project_path"] == "/work/cli"
        assert got["sub-1"]["input_tokens"] == 50

    def test_same_call_in_events_and_store_is_one_row(self, db, tmp_path):
        write_lines(copilot_events(tmp_path), [usage_record(400, api="a1"), usage_record(390, api="a2")])
        # Two calls with identical counts stay two; the store has both, plus one more only it has.
        same = (COPILOT_SID, "", MODEL, 120, 30, 80, 10, 0, 1500, 400.0, None, "stop", iso(400))
        make_store(tmp_path, [same, same, (COPILOT_SID, "sub-9", "Explore", 60, 20, 10, 0, 0, 900, None, 300.0, "stop", iso(380))])
        make_ingester(db, tmp_path).poll()
        got = rows(db, "requests", order="ts")
        assert len(got) == 3
        only_store = next(r for r in got if r["agent_id"] == "sub-9")
        assert (only_store["input_tokens"], only_store["ttft_ms"], only_store["project_path"]) == (50, 300, "/work/stored")
        assert only_store["model"] == "unknown"
        agent = rows(db, "agents", agent_id="sub-9")[0]
        assert (agent["task"], agent["session_id"], agent["is_sidechain"]) == ("Explore", COPILOT_SID, 1)
        assert total_tokens(rows(db, "requests")) == total_tokens(rows(db, "session_usage"))

    def test_tool_call_fields(self, db, tmp_path):
        write_lines(
            copilot_events(tmp_path),
            [
                ev("session.start", 500, {"context": {"cwd": "/work/cli"}}),
                ev("tool.execution_start", 400, {"toolCallId": "c1", "toolName": "bash", "arguments": {"command": "pytest -x", "description": "d"}}),
                ev("tool.execution_complete", 390, {"toolCallId": "c1", "success": False, "error": {"message": "boom", "code": "failure"}, "shellExecution": {"exitCode": 3}}),
                ev(
                    "tool.execution_start",
                    380,
                    {"toolCallId": "c2", "toolName": "srv-x", "mcpServerName": "srv", "mcpToolName": "x", "arguments": {}},
                    agentId="sub-1",
                ),
                ev("tool.execution_complete", 379, {"toolCallId": "c2", "success": True}, agentId="sub-1"),
            ],
        )
        make_ingester(db, tmp_path).poll()
        got = {r["source_event_id"]: r for r in rows(db, "tool_invocations")}
        c1 = got["c1"]
        assert (c1["tool_name"], c1["target"], c1["is_error"], c1["exit_code"], c1["result_summary"]) == ("bash", "pytest -x", 1, 3, "boom")
        assert c1["duration_ms"] == pytest.approx(10_000, abs=50)
        assert c1["confirm"] == "auto"
        assert (got["c2"]["tool_name"], got["c2"]["agent_id"]) == ("mcp__srv__x", "sub-1")

    def test_permissions(self, db, tmp_path):
        write_lines(
            copilot_events(tmp_path),
            [
                ev("permission.requested", 400, {"requestId": "p1", "permissionRequest": {"kind": "shell", "toolCallId": "c1"}}),
                ev("permission.completed", 395, {"requestId": "p1", "result": {"kind": "approved"}, "decisionSource": "user"}),
                ev("tool.execution_start", 394, {"toolCallId": "c1", "toolName": "bash", "arguments": {"command": "ls"}}),
                ev("tool.execution_complete", 393, {"toolCallId": "c1", "success": True}),
                ev("permission.requested", 300, {"requestId": "p2", "permissionRequest": {"kind": "extension-permission-access", "extensionName": "ext"}}),
                ev("permission.completed", 299, {"requestId": "p2", "result": {"kind": "denied-no-approval-rule-and-could-not-request-from-user"}, "decisionSource": "unattended_fallback"}),
                ev("permission.requested", 200, {"requestId": "p3", "permissionRequest": {"kind": "extension-permission-access", "extensionName": "ext"}}),
                ev("permission.completed", 199, {"requestId": "p3", "result": {"kind": "approved"}, "decisionSource": "host_policy"}),
                ev("permission.requested", 100, {"requestId": "p4", "permissionRequest": {"kind": "extension-permission-access", "extensionName": "ext"}}),
            ],
        )
        make_ingester(db, tmp_path).poll()
        got = {r["source_event_id"]: r for r in rows(db, "tool_invocations")}
        assert got["c1"]["confirm"] == "approved"
        assert got["c1"]["confirm_wait_ms"] == pytest.approx(5000, abs=50)
        assert (got["p2"]["confirm"], got["p2"]["tool_name"]) == ("blocked", "permission:extension-permission-access")
        assert got["p3"]["confirm"] == "auto"
        assert got["p4"]["confirm"] == "pending"

    def test_pending_prompt_resolves_in_a_later_poll_and_stale_ones_clear(self, db, tmp_path):
        path = copilot_events(tmp_path)
        write_lines(path, [ev("permission.requested", 100, {"requestId": "p1", "permissionRequest": {"kind": "url"}})])
        ingester = make_ingester(db, tmp_path)
        ingester.poll()
        assert rows(db, "tool_invocations")[0]["confirm"] == "pending"
        write_lines(path, [ev("permission.completed", 90, {"requestId": "p1", "result": {"kind": "approved"}, "decisionSource": "user"})])
        ingester.poll()
        got = rows(db, "tool_invocations")
        assert got[0]["confirm"] == "approved"
        assert got[0]["confirm_wait_ms"] > 0
        db.tool_calls.record([ToolInvocationRow(ts=NOW - 86400, session_id="old", tool_name="url",
                                               source="transcript", confirm="pending")])
        db.tool_calls.expire(NOW - 3600)
        assert rows(db, "tool_invocations", session_id="old")[0]["confirm"] == ""

    def test_prompts_skills_agents_errors_edits(self, db, tmp_path):
        write_lines(
            copilot_events(tmp_path),
            [
                ev("user.message", 500, {"content": "real prompt", "transformedContent": "wrapped"}),
                ev("user.message", 490, {"content": "autopilot said", "source": "autopilot"}),
                ev("user.message", 480, {"content": "sub task", "source": "agent-1"}, agentId="sub-1"),
                ev("skill.invoked", 470, {"name": "grind", "trigger": "agent-invoked", "content": "long"}),
                ev("subagent.started", 460, {"toolCallId": "c9", "agentName": "explore", "model": MODEL}, agentId="sub-1"),
                ev("subagent.completed", 450, {"toolCallId": "c9", "agentName": "explore", "totalTokens": 9, "durationMs": 10}, agentId="sub-1"),
                ev("session.error", 440, {"errorType": "rate_limit", "message": "slow down", "statusCode": 429}),
                ev("tool.execution_start", 430, {"toolCallId": "c5", "toolName": "apply_patch", "arguments": {}}),
                ev(
                    "tool.execution_complete",
                    429,
                    {
                        "toolCallId": "c5",
                        "success": True,
                        "fileEdits": [{"path": "/work/a.py", "kind": "edit"}],
                        "toolTelemetry": {"metrics": {"linesAdded": 4, "linesRemoved": 2}},
                    },
                ),
            ],
        )
        make_ingester(db, tmp_path).poll()
        assert {(r["agent_id"], r["text"]) for r in rows(db, "session_prompts")} == {("", "real prompt"), ("sub-1", "sub task")}
        assert rows(db, "skill_uses", "name", "trigger") == [{"name": "grind", "trigger": "agent-invoked"}]
        agent = rows(db, "agents")[0]
        assert (agent["agent_id"], agent["task"], agent["completed"], agent["session_id"]) == ("sub-1", "explore", 1, COPILOT_SID)
        assert agent["started_at"] > 0
        assert agent["ended_at"] > agent["started_at"]
        error = rows(db, "requests", "is_error", "error_type", "http_status")[0]
        assert error == {"is_error": 1, "error_type": "rate_limit", "http_status": 429}
        detail = json.loads(rows(db, "file_write_events")[0]["detail"])
        assert (detail["lines_added"], detail["lines_removed"]) == (4, 2)

    def test_a_session_that_failed_at_start_is_stored_and_an_empty_one_is_not(self, db, tmp_path):
        """A session whose only work is session.error (the CLI could not start its first turn) is a
        session: it gets its row, and its error request with the kind and no text. One that started
        and closed with no prompt, reply or error stays out."""
        failed, empty = COPILOT_SID, DESKTOP_SID
        write_lines(copilot_events(tmp_path, failed), [
            ev("session.start", 500, {"context": {"cwd": "/work/proj"}, "selectedModel": MODEL}),
            ev("session.error", 490, {"errorType": "authentication", "message": "secret words", "statusCode": 401}),
            ev("session.shutdown", 480, {"shutdownType": "routine"}),
        ])
        write_lines(copilot_events(tmp_path, empty), [
            ev("session.start", 500, {"context": {"cwd": "/work/proj"}}),
            ev("session.shutdown", 480, {"shutdownType": "routine"}),
        ])
        make_ingester(db, tmp_path).poll()
        stored = rows(db, "sessions", "session_id", "project_path", "end_reason")
        assert stored == [{"session_id": failed, "project_path": "/work/proj", "end_reason": "transcript"}]
        error = rows(db, "requests", "session_id", "is_error", "error_type", "http_status")
        assert error == [{"session_id": failed, "is_error": 1, "error_type": "authentication", "http_status": 401}]
        # The error's message text is kept nowhere.
        assert "secret words" not in json.dumps([current(db.writer, t) for t in ("sessions", "requests", "context_events")])

    def test_a_multi_file_apply_patch_gets_line_counts_per_file(self, db, tmp_path):
        """The runtime passes the patch as one string, not as an object. Counts come from its text."""
        patch = "*** Begin Patch\n*** Update File: /work/a.py\n@@\n-old\n+new\n+more\n*** Add File: /work/b.py\n+one\n+two\n+three\n*** End Patch"
        long_body = "\n".join(f"+line {i}" for i in range(900))
        big = f"*** Begin Patch\n*** Add File: /work/big.py\n{long_body}\n*** Update File: /work/late.py\n-x\n+y\n*** End Patch"
        write_lines(
            copilot_events(tmp_path),
            [
                ev("tool.execution_start", 430, {"toolCallId": "m1", "toolName": "apply_patch", "arguments": patch}),
                ev(
                    "tool.execution_complete",
                    429,
                    {
                        "toolCallId": "m1",
                        "success": True,
                        "fileEdits": [{"path": "/work/a.py", "kind": "edit"}, {"path": "/work/b.py", "kind": "create"}],
                        "toolTelemetry": {"metrics": {"linesAdded": 5, "linesRemoved": 1}},
                    },
                ),
                ev("tool.execution_start", 420, {"toolCallId": "m2", "toolName": "apply_patch", "arguments": big}),
                ev(
                    "tool.execution_complete",
                    419,
                    {
                        "toolCallId": "m2",
                        "success": True,
                        "fileEdits": [{"path": "/work/big.py", "kind": "create"}, {"path": "/work/late.py", "kind": "edit"}],
                        "toolTelemetry": {"metrics": {"linesAdded": 901, "linesRemoved": 1}},
                    },
                ),
            ],
        )
        make_ingester(db, tmp_path).poll()
        got = {r["path"]: json.loads(r["detail"]) for r in rows(db, "file_write_events")}
        assert got["/work/a.py"] == {"lines_added": 2, "lines_removed": 1}
        assert got["/work/b.py"] == {"lines_added": 3, "lines_removed": 0}
        # The patch is longer than the text that is stored, and the last file is still counted.
        assert got["/work/big.py"]["lines_added"] == 900
        assert got["/work/late.py"] == {"lines_added": 1, "lines_removed": 1}

    def test_a_write_with_no_file_edits_is_stored_from_its_arguments(self, db, tmp_path):
        """Copilot CLI 1.0.79 sends no fileEdits: an edit or create call names its file in its arguments only,
        and its line counts in its telemetry. A failed call writes nothing; a completion that lists
        fileEdits is stored from that list alone."""
        metrics = {"toolTelemetry": {"metrics": {"linesAdded": 3, "linesRemoved": 1}}}
        write_lines(
            copilot_events(tmp_path),
            [
                ev("session.start", 500, {"context": {"cwd": "/work/cli"}}),
                ev("tool.execution_start", 430, {"toolCallId": "e1", "toolName": "edit",
                                                 "arguments": {"path": "src/a.py", "old_str": "x", "new_str": "y"}}),
                ev("tool.execution_complete", 429, {"toolCallId": "e1", "success": True, "interactionId": "i1", **metrics}),
                ev("tool.execution_start", 420, {"toolCallId": "e2", "toolName": "create",
                                                 "arguments": {"path": "/work/cli/b.py", "file_text": "one\ntwo\n"}}),
                ev("tool.execution_complete", 419, {"toolCallId": "e2", "success": True,
                                                    "toolTelemetry": {"metrics": {"linesAdded": 2, "linesRemoved": 0}}}),
                ev("tool.execution_start", 410, {"toolCallId": "e3", "toolName": "edit",
                                                 "arguments": {"path": "/work/cli/c.py", "old_str": "x", "new_str": "y"}}),
                ev("tool.execution_complete", 409, {"toolCallId": "e3", "success": False,
                                                    "error": {"message": "no match"}, **metrics}),
                ev("tool.execution_start", 400, {"toolCallId": "e4", "toolName": "edit",
                                                 "arguments": {"path": "/work/cli/d.py", "old_str": "x", "new_str": "y"}}),
                ev("tool.execution_complete", 399, {"toolCallId": "e4", "success": True,
                                                    "fileEdits": [{"path": "/work/cli/e.py", "kind": "edit"}], **metrics}),
                ev("tool.execution_start", 390, {"toolCallId": "e5", "toolName": "view", "arguments": {"path": "/work/cli/f.py"}}),
                ev("tool.execution_complete", 389, {"toolCallId": "e5", "success": True}),
            ],
        )
        make_ingester(db, tmp_path).poll()
        got = {r["source_event_id"]: r for r in rows(db, "file_write_events")}
        assert sorted(got) == ["e1", "e2", "e4"]
        e1, e2, e4 = got["e1"], got["e2"], got["e4"]
        assert (e1["path"], e1["operation"], e1["tool_name"], e1["prompt_id"]) == ("/work/cli/src/a.py", "edit", "edit", "i1")
        assert json.loads(e1["detail"]) == {"lines_added": 3, "lines_removed": 1}
        assert (e2["path"], e2["operation"], json.loads(e2["detail"])) == ("/work/cli/b.py", "create", {"lines_added": 2, "lines_removed": 0})
        assert e4["path"] == "/work/cli/e.py"
        assert e1["dedup_key"] == fact_rows._dedup_key("copilot-edit", COPILOT_SID, "e1", "/work/cli/src/a.py")

    def test_a_sql_call_records_its_statement_tables_rows_and_failure(self, db, tmp_path):
        """Copilot CLI's sql tool runs SQL on the session's own session.db. Each call keeps its statement kind and
        tables (sql › insert › todos), the rows the tool says it changed and returned, and why it failed; a call a
        preToolUse hook refused is blocked, not auto."""
        def start(call_id, ago, query):
            return ev("tool.execution_start", ago, {"toolCallId": call_id, "toolName": "sql",
                                                    "arguments": {"description": "invented", "query": query}})

        def metrics(**counts):
            return {"toolTelemetry": {"metrics": counts, "properties": {"queryType": "BATCH"}}}

        write_lines(
            copilot_events(tmp_path),
            [
                ev("session.start", 500, {"context": {"cwd": "/work/cli"}}),
                start("q1", 440, "INSERT INTO todos (id, title) VALUES ('a', 'b'), ('c', 'd')"),
                ev("tool.execution_complete", 439, {"toolCallId": "q1", "success": True,
                                                    "result": {"content": "2 row(s) inserted."},
                                                    **metrics(rowsAffected=2, rowsReturned=0)}),
                start("q2", 430, "UPDATE todos SET status = 'done' WHERE id = 'a'; SELECT id FROM todos"),
                ev("tool.execution_complete", 429, {"toolCallId": "q2", "success": True,
                                                    **metrics(rowsAffected=1, rowsReturned=2, statementCount=2)}),
                start("q3", 420, "SELECT * FROM todos"),
                ev("tool.execution_complete", 419, {"toolCallId": "q3", "success": False,
                                                    "error": {"code": "denied", "message": "Denied by preToolUse hook"}}),
                start("q4", 410, "INSERT INTO missing VALUES (1)"),
                ev("tool.execution_complete", 409, {"toolCallId": "q4", "success": False,
                                                    "error": {"code": "failure", "message": "no such table: missing"}}),
            ],
        )
        make_ingester(db, tmp_path).poll()
        got = {r["source_event_id"]: r for r in rows(db, "tool_invocations")}
        fields = ("target_kind", "command_name", "command_sub", "command_chain", "is_error", "confirm")
        assert {k: got["q1"][k] for k in fields} == {
            "target_kind": "sql", "command_name": "insert", "command_sub": "todos", "command_chain": "insert todos",
            "is_error": 0, "confirm": "auto"}
        assert {k: got["q2"][k] for k in fields} == {
            "target_kind": "sql", "command_name": "update", "command_sub": "todos",
            "command_chain": "update todos|select todos", "is_error": 0, "confirm": "auto"}
        assert (got["q3"]["is_error"], got["q3"]["confirm"]) == (1, "blocked")
        assert (got["q4"]["is_error"], got["q4"]["confirm"], got["q4"]["error_summary"]) == (1, "auto", "no such table: missing")
        assert got["q4"]["command_sub"] == "missing"
        assert not got["q1"]["is_edit"]
        # Each call is a session_db event beside it, keyed by the call, with what it did in identifiers and counts.
        events = {r["tool_call_id"]: r for r in rows(db, "context_events", kind="session_db")}
        assert sorted(events) == ["q1", "q2", "q3", "q4"]
        assert {k: (events[k]["trigger"], json.loads(events[k]["detail"])) for k in events} == {
            "q1": ("completed", {"statements": ["insert"], "tables": ["todos"], "rows_affected": 2, "rows_returned": 0}),
            "q2": ("completed", {"statements": ["update", "select"], "tables": ["todos"], "rows_affected": 1,
                                 "rows_returned": 2, "statement_count": 2}),
            "q3": ("blocked", {"statements": ["select"], "tables": ["todos"], "code": "denied"}),
            "q4": ("failed", {"statements": ["insert"], "tables": ["missing"], "code": "failure"}),
        }
        # No SQL and no message is kept outside the call's text.
        assert "no such table" not in json.dumps(rows(db, "context_events"))

    def test_a_shell_call_gets_its_exit_code_from_telemetry_or_the_result_trailer(self, db, tmp_path):
        """Copilot CLI 1.0.79 sends no shellExecution: the exit code is the toolTelemetry metric exit_code (sent
        when it is not 0) or the last line of the result, "... completed with exit code N". A call that exited
        non-zero failed though it reports success, and a test run fails by it."""
        long_setup = "FOO=" + "a" * 5000

        def call(call_id, ago, command, content, **done):
            return [ev("tool.execution_start", ago, {"toolCallId": call_id, "toolName": "bash",
                                                     "arguments": {"command": command, "description": "d"}}),
                    ev("tool.execution_complete", ago - 1, {"toolCallId": call_id, "success": True,
                                                            "result": {"content": content}, **done})]

        write_lines(
            copilot_events(tmp_path),
            [
                ev("session.start", 500, {"context": {"cwd": "/work/cli"}}),
                *call("t1", 450, "pytest -q", "2 failed\n<command with shellId: 1 completed with exit code 1>"),
                *call("t2", 440, "make build", "error\n<command with shellId: 2 completed with exit code 7>",
                      toolTelemetry={"metrics": {"exit_code": 7}}),
                *call("t3", 430, "ls", "a.py\n<command with shellId: 3 completed with exit code 0>"),
                *call("t4", 420, "echo hi", "hi"),
                # The whole command is read for the test flag: the stored target is cut before the runner.
                *call("t5", 410, f"{long_setup} pytest -q", "ok\n<command with shellId: 5 completed with exit code 0>"),
            ],
        )
        make_ingester(db, tmp_path).poll()
        got = {r["source_event_id"]: r for r in rows(db, "tool_invocations")}
        fields = ("exit_code", "is_error", "is_test_run", "failed")
        assert {k: tuple(got[k][f] for f in fields) for k in got} == {
            "t1": (1, 1, True, True), "t2": (7, 1, False, True), "t3": (0, 0, False, False),
            "t4": (None, 0, False, False), "t5": (0, 0, True, False)}

    def test_a_call_a_hook_or_a_runtime_rule_refused_is_blocked(self, db, tmp_path):
        """No permission event is written for a call a preToolUse hook denied or a runtime rule refused (kill,
        dangerous shell expansion): it is confirm blocked, not auto. Any other failure keeps auto."""
        def call(call_id, ago, error):
            return [ev("tool.execution_start", ago, {"toolCallId": call_id, "toolName": "bash",
                                                     "arguments": {"command": "kill 1", "description": "d"}}),
                    ev("tool.execution_complete", ago - 1, {"toolCallId": call_id, "success": False, "error": error})]

        write_lines(
            copilot_events(tmp_path),
            [
                *call("h1", 450, {"code": "denied", "message": "Denied by preToolUse hook from a policy"}),
                *call("r1", 440, {"code": "failure", "message": "Command not executed. The kill command is not allowed."}),
                *call("r2", 430, {"code": "failure", "message": "Command blocked: contains dangerous shell expansion"}),
                *call("f1", 420, {"code": "failure", "message": "detached command with shellId x is already running"}),
            ],
        )
        make_ingester(db, tmp_path).poll()
        got = {r["source_event_id"]: (r["confirm"], r["is_error"]) for r in rows(db, "tool_invocations")}
        assert got == {"h1": ("blocked", 1), "r1": ("blocked", 1), "r2": ("blocked", 1), "f1": ("auto", 1)}

    def test_turns_their_origin_and_how_each_message_and_notice_reached_the_agent(self, db, tmp_path):
        """A message under the interactionId of an open turn (steering, or one the runtime injects with no text) is
        no new turn. A message with no source has no recorded origin (Copilot does not say whether a person typed
        it); each message's delivery is a user_message event; a notice that reached an idle main agent woke it."""
        write_lines(
            copilot_events(tmp_path),
            [
                ev("session.start", 500, {"context": {"cwd": "/work/cli"}}),
                ev("user.message", 490, {"content": "first", "interactionId": "i1", "delivery": "idle"}),
                ev("assistant.turn_start", 489, {}),
                ev("user.message", 480, {"content": "", "interactionId": "i1", "source": "system", "delivery": "steering"}),
                ev("assistant.turn_end", 470, {}),
                ev("system.notification", 465, {"content": "agent idle", "kind": {
                    "type": "agent_idle", "agentId": "sub-1", "agentType": "task", "description": "d"}}),
                ev("assistant.turn_start", 464, {}),
                ev("system.notification", 462, {"content": "agent idle", "kind": {"type": "agent_idle", "agentId": "sub-2"}}),
                ev("user.message", 460, {"content": "second", "interactionId": "i2", "delivery": "queued"}),
                ev("tool.execution_start", 455, {"toolCallId": "c1", "toolName": "bash", "arguments": {"command": "ls"}}),
                ev("tool.execution_complete", 454, {"toolCallId": "c1", "success": True}),
                ev("user.message", 450, {"content": "", "interactionId": "i3", "source": "autopilot", "delivery": "idle"}),
            ],
        )
        make_ingester(db, tmp_path).poll()
        turns = {r["prompt_id"]: (r["turn_index"], r["origin"]) for r in rows(db, "session_turns")}
        assert turns == {"i1": (1, ""), "i2": (2, ""), "i3": (3, "autopilot")}
        assert rows(db, "tool_invocations", source_event_id="c1")[0]["turn_index"] == 2
        messages = [(r["trigger"], r["prompt_id"], json.loads(r["detail"]))
                    for r in rows(db, "context_events", kind="user_message", order="ts")]
        assert messages == [("idle", "i1", {"new_turn": True}),
                            ("steering", "i1", {"new_turn": False, "source": "system"}),
                            ("queued", "i2", {"new_turn": True}),
                            ("idle", "i3", {"new_turn": True, "source": "autopilot"})]
        notices = [(r["trigger"], json.loads(r["detail"])) for r in rows(db, "context_events", kind="notification", order="ts")]
        assert notices == [("agent_idle", {"agent_id": "sub-1", "agent_type": "task", "woke": True}),
                           ("agent_idle", {"agent_id": "sub-2", "woke": False})]

    def test_subagents_get_their_spawn_depth_and_the_lane_worktree_they_work_in(self, db, tmp_path):
        """Copilot reports neither: a subagent the main agent starts is depth 1, one a subagent starts depth 2; its
        worktree is the linked worktree its first call names (a file in it, or the folder a command changes into),
        read from the path when the worktree is gone. A subagent that works in the session's folder has none."""
        main, lanes = "/work/kit", "/work/kit-copilot-worktrees"
        write_lines(
            copilot_events(tmp_path),
            [
                ev("session.start", 500, {"context": {"cwd": main}}),
                ev("user.message", 495, {"content": "run the lanes", "interactionId": "i1"}),
                ev("tool.execution_start", 490, {"toolCallId": "t1", "toolName": "task", "arguments": {
                    "name": "lane-a", "agent_type": "general-purpose", "prompt": "p"}}),
                ev("subagent.started", 489, {"toolCallId": "t1", "agentName": "general-purpose"}, agentId="sub-1"),
                ev("tool.execution_start", 488, {"toolCallId": "v1", "toolName": "view",
                                                 "arguments": {"path": f"{lanes}/lane-a/src/x.py"}}, agentId="sub-1"),
                ev("tool.execution_complete", 487, {"toolCallId": "v1", "success": True}, agentId="sub-1"),
                ev("tool.execution_start", 486, {"toolCallId": "t2", "toolName": "task", "arguments": {
                    "name": "helper", "prompt": "p"}}, agentId="sub-1"),
                ev("subagent.started", 485, {"toolCallId": "t2", "agentName": "explore"}, agentId="sub-2"),
                ev("tool.execution_start", 484, {"toolCallId": "b1", "toolName": "bash", "arguments": {
                    "command": f"cd {lanes}/lane-b && ls"}}, agentId="sub-2"),
                ev("tool.execution_complete", 483, {"toolCallId": "b1", "success": True}, agentId="sub-2"),
                ev("tool.execution_start", 482, {"toolCallId": "t3", "toolName": "task", "arguments": {"name": "here"}}),
                ev("subagent.started", 481, {"toolCallId": "t3", "agentName": "explore"}, agentId="sub-3"),
                ev("tool.execution_start", 480, {"toolCallId": "v3", "toolName": "view",
                                                 "arguments": {"path": f"{main}/README.md"}}, agentId="sub-3"),
                ev("subagent.completed", 470, {"toolCallId": "t1", "agentName": "general-purpose", "durationMs": 19000},
                   agentId="sub-1"),
            ],
        )
        make_ingester(db, tmp_path).poll()
        agents = {r["agent_id"]: (r["spawn_depth"], r["worktree_path"], r["cwd"], r["completed"]) for r in rows(db, "agents")}
        assert agents == {"sub-1": (1, f"{lanes}/lane-a", f"{lanes}/lane-a", 1),
                          "sub-2": (2, f"{lanes}/lane-b", f"{lanes}/lane-b", 0),
                          "sub-3": (1, "", "", 0)}

    def test_a_session_whose_tokens_come_from_the_store_starts_at_its_session_start(self, db, tmp_path):
        """Copilot CLI 1.0.79 writes no usage records in events.jsonl, so the store's requests win the tokens; the
        session still started at session.start, before the store's first request."""
        write_lines(copilot_events(tmp_path), [
            ev("session.start", 500, {"context": {"cwd": "/work/cli"}}),
            ev("user.message", 480, {"content": "go", "interactionId": "i1"}),
        ])
        make_store(tmp_path, [(COPILOT_SID, "", MODEL, 120, 30, 80, 10, 0, 1500, 400.0, None, "stop", iso(450))])
        ingester = make_ingester(db, tmp_path)
        ingester.poll()
        ingester.poll()
        assert rows(db, "requests")[0]["input_tokens"] == 30
        # The row a node writes after a restart is the store's choice alone (the events file is not read again,
        # and nothing in memory keeps the earlier start): that choice starts at session.start.
        chosen = ingester._pick_copilot_source(COPILOT_SID)
        assert chosen.input_tokens == 30
        assert chosen.started_at == pytest.approx(NOW - 500, abs=0.01)

    def test_compaction_is_a_call_unless_it_has_a_record(self, db, tmp_path):
        used = {"inputTokens": 500, "outputTokens": 50, "cacheReadTokens": 0, "cacheWriteTokens": 0, "model": MODEL}
        write_lines(
            copilot_events(tmp_path),
            [
                ev("session.compaction_complete", 400, {"requestId": "cmp-1", "compactionTokensUsed": used}),
                usage_record(300, api="cmp-2"),
                ev("session.compaction_complete", 200, {"requestId": "cmp-2", "compactionTokensUsed": used}),
            ],
        )
        make_ingester(db, tmp_path).poll()
        assert count(db, "requests") == 2

    def test_desktop_sessions_keep_their_tool_id_on_every_table(self, db, tmp_path):
        make_store(tmp_path, [], {DESKTOP_SID: "project", COPILOT_SID: "cli_session"})
        for sid in (DESKTOP_SID, COPILOT_SID):
            write_lines(
                copilot_events(tmp_path, sid),
                [
                    usage_record(400, api="a"),
                    ev("user.message", 390, {"content": "hi"}),
                    ev("skill.invoked", 380, {"name": "s"}),
                    ev("subagent.started", 375, {"agentName": "r"}, agentId=f"agent-{sid}"),
                    ev("tool.execution_start", 370, {"toolCallId": "c1", "toolName": "bash", "arguments": {}}),
                    ev(
                        "tool.execution_complete",
                        360,
                        {"toolCallId": "c1", "success": True, "fileEdits": [{"path": "/x", "kind": "edit"}]},
                    ),
                ],
            )
        make_ingester(db, tmp_path).poll()
        for table in FACT_TABLES:
            got = {r["session_id"]: r["tool"] for r in rows(db, table)}
            assert got == {DESKTOP_SID: "copilot-desktop", COPILOT_SID: "copilot-cli"}, table

    def test_rows_written_before_the_app_listed_a_session_are_corrected(self, db, tmp_path):
        write_lines(copilot_events(tmp_path, DESKTOP_SID), [usage_record(400)])
        ingester = make_ingester(db, tmp_path)
        ingester.poll()
        assert rows(db, "requests")[0]["tool"] == "copilot-cli"
        make_store(tmp_path, [], {DESKTOP_SID: "project"})
        ingester.poll()
        assert rows(db, "session_attribution", "tool", session_id=DESKTOP_SID) == [{"tool": "copilot-desktop"}]


# ── VS Code fixtures ───────────────────────────────────────────────────


def v_line(kind, ago, span, *, sid=VSCODE_SID, dur=100, status="ok", name="", **attrs):
    return {
        "ts": int((NOW - ago) * 1000),
        "dur": dur,
        "sid": sid,
        "type": kind,
        "name": name or kind,
        "spanId": span,
        "status": status,
        "attrs": attrs,
    }


def debug_dir(root: Path, sid: str = VSCODE_SID) -> Path:
    return root / "vscode" / "workspaceStorage" / "wsp" / "GitHub.copilot-chat" / "debug-logs" / sid


def chat_file(root: Path, sid: str) -> Path:
    return root / "vscode" / "workspaceStorage" / "wsp" / "chatSessions" / f"{sid}.jsonl"


def workspace_json(root: Path) -> None:
    path = root / "vscode" / "workspaceStorage" / "wsp" / "workspace.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"folder": "file:///work/vs"}))


def chat_request(req_id, ago, text, **extra):
    return {
        "requestId": req_id,
        "timestamp": int((NOW - ago) * 1000),
        "modelId": f"copilot/{MODEL}",
        "message": {"text": text},
        "response": [],
        "variableData": {"variables": []},
        **extra,
    }


class TestVSCode:
    def test_requests_tools_and_subagent_from_debug_logs(self, db, tmp_path):
        workspace_json(tmp_path)
        d = debug_dir(tmp_path)
        write_lines(
            d / "main.jsonl",
            [
                v_line("session_start", 500, "s0"),
                v_line("child_session_ref", 490, "s1", childSessionId="child-1", childLogFile="runSubagent-Explore-x.jsonl", label="runSubagent-Explore"),
                v_line("llm_request", 400, "l1", dur=2000, model=MODEL, inputTokens=100, outputTokens=20, cachedTokens=60, ttft=350),
                v_line("llm_request", 390, "l2", status="error", model=MODEL, error="rate limit reached"),
                v_line("tool_call", 380, "t1", name="run_in_terminal", dur=900, args=json.dumps({"command": "pytest", "goal": "g"}), result="Command exited with code 2"),
                v_line("tool_call", 370, "t2", name="grep_search", status="error", args=json.dumps({"query": "needle"}), error="bad regex"),
                v_line("tool_call", 360, "t3", name="replace_string_in_file", args=json.dumps({"filePath": "a.py", "oldString": "a", "newString": "b\nc"})),
                v_line("tool_call", 350, "t4", name="apply_patch", args=json.dumps({"input": "*** Update File: /work/vs/b.py\n-old\n+new\n+more\n"})),
            ],
        )
        write_lines(
            d / "runSubagent-Explore-x.jsonl",
            [
                v_line("session_start", 340, "c0", sid="child-1", parentSessionId=VSCODE_SID, label="runSubagent-Explore"),
                v_line("llm_request", 330, "c1", sid="child-1", model=MODEL, inputTokens=50, outputTokens=5, cachedTokens=0),
                v_line("user_message", 335, "c2", sid="child-1", content="find it"),
                v_line("tool_call", 320, "c3", sid="child-1", name="read_file", args=json.dumps({"filePath": "/work/vs/a.py"})),
            ],
        )
        write_lines(d / "title-x.jsonl", [v_line("llm_request", 300, "x1", sid="title", model=MODEL, inputTokens=9, outputTokens=1, cachedTokens=0)])
        make_ingester(db, tmp_path).poll()
        got = {r["input_tokens"]: r for r in rows(db, "requests")}
        main = got[40]
        assert (main["cache_read_tokens"], main["ttft_ms"], main["duration_ms"], main["agent_id"]) == (60, 350, 2000, "")
        assert main["tool"] == "copilot-vscode"
        assert main["project_path"] == "/work/vs"
        assert got[50]["agent_id"] == "child-1"
        assert got[50]["session_id"] == VSCODE_SID
        assert got[9]["agent_id"] == ""  # a title call is not a subagent
        failed = rows(db, "requests", "is_error", "error_type", is_error=1)
        assert failed == [{"is_error": 1, "error_type": "rate limit reached"}]
        agent = rows(db, "agents")[0]
        assert (agent["agent_id"], agent["task"], agent["session_id"]) == ("child-1", "Explore", VSCODE_SID)
        tools = {r["source_event_id"]: r for r in rows(db, "tool_invocations")}
        assert (tools["t1"]["target"], tools["t1"]["exit_code"], tools["t1"]["duration_ms"]) == ("pytest", 2, 900)
        assert (tools["t2"]["is_error"], tools["t2"]["result_summary"]) == (1, "bad regex")
        assert tools["c3"]["agent_id"] == "child-1"
        edits = {r["path"].replace("\\", "/"): json.loads(r["detail"]) for r in rows(db, "file_write_events")}
        assert edits["/work/vs/a.py"] == {"lines_added": 2, "lines_removed": 1}
        assert edits["/work/vs/b.py"] == {"lines_added": 2, "lines_removed": 1}
        assert rows(db, "session_prompts", "agent_id", "text") == [{"agent_id": "child-1", "text": "find it"}]

    def test_a_request_without_its_cached_split_has_no_cost(self, db, tmp_path):
        # Measured on a real Mac: 14,300 of 15,369 VS Code requests report no cachedTokens. Priced as all
        # uncached input they cost several times what they did; their cost is not known.
        from aictl.data.model_pricing import request_cost_usd

        d = debug_dir(tmp_path)
        write_lines(d / "main.jsonl", [
            v_line("llm_request", 400, "l1", model=MODEL, inputTokens=1000, outputTokens=20, cachedTokens=900),
            v_line("llm_request", 390, "l2", model=MODEL, inputTokens=2000, outputTokens=30),
        ])
        write_lines(chat_file(tmp_path, CHAT_ONLY_SID), [
            {"kind": 0, "v": {"sessionId": CHAT_ONLY_SID, "creationDate": int((NOW - 500) * 1000), "requests": [
                chat_request("req-1", 400, "hi", modelId=MODEL,
                             result={"metadata": {"promptTokens": 3000, "outputTokens": 40}})]}},
        ])
        make_ingester(db, tmp_path).poll()
        got = {r["output_tokens"]: r for r in rows(db, "requests")}
        assert got[20]["cost_usd"] == pytest.approx(request_cost_usd(MODEL, 100, 20, 900, ts=NOW - 400), abs=1e-6)
        assert got[30]["input_tokens"] == 2000 and got[30]["cost_usd"] is None
        assert got[40]["input_tokens"] == 3000 and got[40]["cost_usd"] is None

        # The session's list-price estimate leaves the same request out.
        from aictl.ingesters.transcript_usage import VSCodeDebugLogAccumulator

        acc = VSCodeDebugLogAccumulator()
        for line in (v_line("llm_request", 400, "l1", model=MODEL, inputTokens=1000, outputTokens=20, cachedTokens=900),
                     v_line("llm_request", 390, "l2", model=MODEL, inputTokens=2000, outputTokens=30)):
            acc.feed(VSCODE_SID, True, line)
        usage = acc.sessions[VSCODE_SID].to_row()
        assert usage["input_tokens"] == 2100
        assert usage["estimated_list_usd"] == pytest.approx(got[20]["cost_usd"], abs=1e-6)

    def test_totals_match_the_session_row(self, db, tmp_path):
        d = debug_dir(tmp_path)
        write_lines(d / "main.jsonl", [v_line("llm_request", 400, "l1", model=MODEL, inputTokens=100, outputTokens=20, cachedTokens=60)])
        write_lines(d / "categorization-x.jsonl", [v_line("llm_request", 300, "x1", sid="c", model=MODEL, inputTokens=9, outputTokens=1, cachedTokens=0)])
        make_ingester(db, tmp_path).poll()
        assert total_tokens(rows(db, "requests"), TOKEN_FIELDS[:3]) == total_tokens(rows(db, "session_usage"), TOKEN_FIELDS[:3])

    def test_prompts_come_from_the_chat_file_with_their_prompt_file(self, db, tmp_path):
        workspace_json(tmp_path)
        write_lines(debug_dir(tmp_path) / "main.jsonl", [v_line("user_message", 400, "u1", content="from log")])
        variable = {"kind": "promptFile", "name": "prompt:x", "value": {"path": "/work/vs/.github/prompts/x.prompt.md", "scheme": "file"}, "automaticallyAdded": False}
        auto = {"kind": "promptFile", "name": "i", "value": {"path": "/work/vs/.github/copilot-instructions.md"}, "automaticallyAdded": True}
        write_lines(
            chat_file(tmp_path, VSCODE_SID),
            [
                {"kind": 0, "v": {"sessionId": VSCODE_SID, "creationDate": int(NOW * 1000), "requests": [chat_request("req-1", 400, "from chat", variableData={"variables": [auto, variable]})]}},
                {"kind": 2, "k": ["requests"], "v": [chat_request("req-2", 300, "second", variableData={"variables": [auto]})]},
                {"kind": 2, "k": ["requests"], "v": [chat_request("req-3", 200, "system", isSystemInitiated=True)]},
            ],
        )
        make_ingester(db, tmp_path).poll()
        got = rows(db, "session_prompts", "text", "prompt_file", "project_path", "tool", order="ts")
        assert [r["text"] for r in got] == ["from chat", "second"]
        assert got[0]["prompt_file"] == "/work/vs/.github/prompts/x.prompt.md"
        assert got[1]["prompt_file"] == ""
        assert got[0]["project_path"] == "/work/vs"
        assert got[0]["tool"] == "copilot-vscode"
        assert count(db, "requests") == 0  # the debug log owns requests for this session

    def test_debug_log_prompts_are_used_when_there_is_no_chat_file(self, db, tmp_path):
        write_lines(debug_dir(tmp_path) / "main.jsonl", [v_line("user_message", 400, "u1", content="from log")])
        make_ingester(db, tmp_path).poll()
        assert [r["text"] for r in rows(db, "session_prompts")] == ["from log"]

    def test_chat_only_session_gets_requests_and_tools_with_confirmations(self, db, tmp_path):
        tool_part = {"kind": "toolInvocationSerialized", "toolCallId": "toolu_1", "toolId": "copilot_readFile", "isConfirmed": {"type": 4}, "invocationMessage": {"value": "Reading a.py"}}
        auto_part = {"kind": "toolInvocationSerialized", "toolCallId": "toolu_2", "toolId": "copilot_grep", "isConfirmed": {"type": 1}}
        denied_part = {"kind": "toolInvocationSerialized", "toolCallId": "toolu_3", "toolId": "run", "isConfirmed": {"type": 0}}
        write_lines(
            chat_file(tmp_path, CHAT_ONLY_SID),
            [
                {"kind": 0, "v": {"sessionId": CHAT_ONLY_SID, "creationDate": int((NOW - 500) * 1000), "requests": []}},
                {"kind": 2, "k": ["requests"], "v": [chat_request("req-1", 400, "hello")]},
                {"kind": 2, "k": ["requests", 0, "response"], "v": [tool_part, auto_part, denied_part]},
                {"kind": 1, "k": ["requests", 0, "elapsedMs"], "v": 2500},
                {"kind": 1, "k": ["requests", 0, "result"], "v": {"metadata": {"promptTokens": 70, "outputTokens": 7, "resolvedModel": MODEL}}},
            ],
        )
        make_ingester(db, tmp_path).poll()
        request = rows(db, "requests")[0]
        assert (request["input_tokens"], request["output_tokens"], request["model"], request["duration_ms"]) == (70, 7, MODEL, 2500)
        tools = {r["source_event_id"]: r for r in rows(db, "tool_invocations")}
        assert (tools["toolu_1"]["confirm"], tools["toolu_1"]["target"]) == ("approved", "Reading a.py")
        assert tools["toolu_2"]["confirm"] == "auto"
        assert (tools["toolu_3"]["confirm"], tools["toolu_3"]["is_error"]) == ("denied", 1)


# ── Re-reads ───────────────────────────────────────────────────────────


def full_fixture(root: Path) -> None:
    write_lines(
        claude_path(root),
        [
            c_user("prompt", 400),
            c_assistant("m1", "r1", 390, blocks=[c_tool_use("t1", "Write", {"file_path": "/x/a", "content": "1\n"})]),
            c_tool_result("t1", 380, result={}),
        ],
    )
    write_lines(
        copilot_events(root),
        [
            ev("user.message", 400, {"content": "hi"}),
            usage_record(390),
            ev("skill.invoked", 385, {"name": "s"}),
            ev("subagent.started", 384, {"agentName": "r"}, agentId="sub-1"),
            ev("tool.execution_start", 380, {"toolCallId": "c1", "toolName": "bash", "arguments": {}}),
            ev("tool.execution_complete", 370, {"toolCallId": "c1", "success": True}),
        ],
    )
    write_lines(debug_dir(root) / "main.jsonl", [v_line("llm_request", 390, "l1", model=MODEL, inputTokens=10, outputTokens=1, cachedTokens=0), v_line("tool_call", 380, "t1", name="read_file", args="{}")])
    write_lines(chat_file(root, VSCODE_SID), [{"kind": 0, "v": {"sessionId": VSCODE_SID, "requests": [chat_request("req-1", 400, "hello")]}}])


@pytest.fixture
def transcript_writer(tmp_path):
    class Writer(MemoryWriter):
        reject_requests = False

        def upsert(self, table, rows):
            if self.reject_requests and table == "requests":
                raise StoreError("Fact handoff failed")
            super().upsert(table, rows)

    writer = Writer()

    def start(root=tmp_path):
        return make_ingester(
            None,
            root,
            fact_target=SessionFacts(writer, keeps_text=lambda: True),
            tool_calls=ToolCalls(writer, keeps_text=lambda: True),
            checkpoint=StateFile(tmp_path / "transcript_usage.json"),
        )

    def written(table):
        return [r for _, name, batch in writer.operations if name == table for r in batch]

    return writer, start, written


class TestRereads:
    @pytest.mark.parametrize("stall", ["older_file", "source_store"])
    @pytest.mark.parametrize("held", [False, True])
    def test_current_copilot_session_is_published_before_later_work(self, db, tmp_path, monkeypatch, stall, held):
        import builtins

        from aictl.ingesters import transcript_usage as tu

        recent = copilot_events(tmp_path)
        older = copilot_events(tmp_path, DESKTOP_SID)
        write_lines(recent, [ev("user.message", 100, {"content": "current"}), usage_record(90)])
        write_lines(older, [usage_record(3600)])
        recent_mtime = NOW - 7200 if held else NOW - 90
        os.utime(recent, (recent_mtime, recent_mtime))
        os.utime(older, (NOW - 3600, NOW - 3600))
        if held:
            (recent.parent / f"inuse.{os.getpid()}.lock").write_text(str(os.getpid()))
            monkeypatch.setattr(tu.platforms, "IS_WINDOWS", True)
        ingester = make_ingester(db, tmp_path)
        original_open = builtins.open
        original_read = ingester._store.read

        def blocked():
            assert rows(db, "session_usage", session_id=COPILOT_SID)
            assert rows(db, "sessions", session_id=COPILOT_SID)
            assert rows(db, "session_prompts", "text", session_id=COPILOT_SID) == [{"text": "current"}]
            assert rows(db, "requests", "input_tokens", session_id=COPILOT_SID) == [{"input_tokens": 30}]
            raise RuntimeError("later work stalled")

        def open_file(path, *args, **kwargs):
            if path == older:
                blocked()
            return original_open(path, *args, **kwargs)

        if stall == "older_file":
            monkeypatch.setattr(builtins, "open", open_file)
        else:
            monkeypatch.setattr(ingester._store, "read", blocked)
        with pytest.raises(RuntimeError, match="later work stalled"):
            ingester.poll()
        monkeypatch.setattr(builtins, "open", original_open)
        monkeypatch.setattr(ingester._store, "read", original_read)
        ingester.poll()
        ingester.poll()
        make_ingester(db, tmp_path).poll()
        assert count(db, "requests") == 2
        assert count(db, "session_usage") == 2
        assert rows(db, "session_usage", "input_tokens", "output_tokens", session_id=COPILOT_SID) == [
            {"input_tokens": 30, "output_tokens": 30}
        ]

    def test_incremental_copilot_publish_reconciles_source_metadata_without_counting_twice(self, db, tmp_path):
        write_lines(copilot_events(tmp_path), [usage_record(400)])
        same = (COPILOT_SID, "", MODEL, 120, 30, 80, 10, 0, 1500, 400.0, None, "stop", iso(400))
        make_store(tmp_path, [same])
        ingester = make_ingester(db, tmp_path)
        assert ingester.poll() == 1
        assert rows(db, "sessions", "project_path", "git_branch") == [
            {"project_path": "/work/stored", "git_branch": "main"}
        ]
        assert count(db, "requests") == 1
        assert count(db, "session_usage") == 1
        assert ingester.poll() == 0

    def test_stale_lock_does_not_bypass_recent_first_deferral(self, db, tmp_path, monkeypatch):
        from aictl.ingesters import transcript_usage as tu

        path = copilot_events(tmp_path)
        write_lines(path, [usage_record(3 * 86400)])
        old = NOW - 3 * 86400
        os.utime(path, (old, old))
        marker = path.parent / f"inuse.{os.getpid()}.lock"
        marker.write_text(str(os.getpid()))
        os.utime(marker, (old, old))
        monkeypatch.setattr(tu.platforms, "IS_WINDOWS", True)
        ingester = make_ingester(db, tmp_path, defer_old=True)
        ingester.poll()
        assert count(db, "requests") == 0
        assert path in ingester._waiting
        ingester.poll()
        assert count(db, "requests") == 1

    def test_deferred_history_survives_a_restart(self, db, tmp_path):
        path = copilot_events(tmp_path)
        write_lines(path, [usage_record(3 * 86400)])
        old = NOW - 3 * 86400
        os.utime(path, (old, old))
        make_ingester(db, tmp_path, defer_old=True).poll()
        assert count(db, "requests") == 0
        restarted = make_ingester(db, tmp_path, defer_old=True)
        restarted.poll()
        restarted.poll()
        assert count(db, "requests") == 1
        assert not restarted._waiting

    def test_a_completed_old_file_is_skipped_but_an_unseen_source_is_not(self, transcript_writer, tmp_path, monkeypatch):
        from aictl.ingesters import transcript_usage

        _, start, written = transcript_writer
        for root in (tmp_path / "first", tmp_path / "second"):
            path = copilot_events(root, sid=root.name)
            write_lines(path, [ev("user.message", 3 * 3600, {"content": root.name})])
            old = NOW - 3 * 3600
            os.utime(path, (old, old))
        start(tmp_path / "first").poll()
        completed = copilot_events(tmp_path / "first", sid="first")
        records = transcript_usage.records

        def read_unseen(file, *args, **kwargs):
            assert Path(file.name) != completed, "The completed transcript must not be replayed"
            return records(file, *args, **kwargs)

        monkeypatch.setattr(transcript_usage, "records", read_unseen)
        start(tmp_path / "first").poll()
        start(tmp_path / "second").poll()
        assert [(r["session_id"], r["text"]) for r in written("session_prompts")] == [
            ("first", "first"), ("second", "second"),
        ]

    def test_windows_stale_metadata_does_not_hide_growth_after_restart(self, db, tmp_path, monkeypatch):
        from aictl.ingesters import transcript_usage as tu

        path = copilot_events(tmp_path)
        write_lines(path, [usage_record(3 * 3600)])
        old = NOW - 3 * 3600
        os.utime(path, (old, old))
        make_ingester(db, tmp_path).poll()
        stale = path.stat()
        write_lines(path, [usage_record(10, inp=999)])
        stat = Path.stat
        monkeypatch.setattr(tu.platforms, "IS_WINDOWS", True)
        monkeypatch.setattr(Path, "stat", lambda p, *a, **kw: stale if p == path else stat(p, *a, **kw))
        make_ingester(db, tmp_path).poll()
        assert count(db, "requests") == 2

    def test_failed_facts_are_not_checkpointed_across_restart(self, transcript_writer, tmp_path):
        writer, start, written = transcript_writer
        path = copilot_events(tmp_path)
        write_lines(path, [usage_record(3 * 3600)])
        old = NOW - 3 * 3600
        os.utime(path, (old, old))
        writer.reject_requests = True
        with pytest.raises(StoreError, match="Fact handoff failed"):
            start().poll()
        assert written("requests") == []
        assert not (tmp_path / "transcript_usage.json").exists()
        writer.reject_requests = False
        assert start().poll() == 1
        [request] = written("requests")
        assert (request["session_id"], request["input_tokens"], request["output_tokens"]) == (COPILOT_SID, 30, 30)
        assert start().poll() == 0
        assert written("requests") == [request]

    def test_failed_session_write_is_retried_without_new_lines(self, db, tmp_path, monkeypatch):
        write_lines(copilot_events(tmp_path), [usage_record(100)])
        ingester = make_ingester(db, tmp_path)
        real = db.upsert_session

        def locked(_row):
            raise StoreError("Fact handoff failed")

        monkeypatch.setattr(db, "upsert_session", locked)
        with pytest.raises(StoreError, match="Fact handoff failed"):
            ingester.poll()
        monkeypatch.setattr(db, "upsert_session", real)
        ingester.poll()
        assert count(db, "sessions") == 1

    def test_second_poll_and_a_restart_add_nothing(self, db, tmp_path):
        full_fixture(tmp_path)
        ingester = make_ingester(db, tmp_path)
        ingester.poll()
        first = all_counts(db)
        assert all(first.values()), first
        ingester.poll()
        assert all_counts(db) == first
        make_ingester(db, tmp_path).poll()  # all offsets are gone after a restart
        assert all_counts(db) == first

    def test_new_lines_are_read_from_where_the_last_poll_stopped(self, db, tmp_path):
        path = claude_path(tmp_path)
        write_lines(path, [c_assistant("m1", "r1", 400, out=1, blocks=[c_tool_use("t1", "Bash", {"command": "ls"})])])
        ingester = make_ingester(db, tmp_path)
        ingester.poll()
        assert rows(db, "tool_invocations")[0]["duration_ms"] == 0
        offset = ingester._offsets[path]
        assert offset == path.stat().st_size
        write_lines(path, [c_assistant("m1", "r1", 395, out=9), c_tool_result("t1", 390)])
        ingester.poll()
        assert ingester._offsets[path] == path.stat().st_size
        assert rows(db, "requests", "output_tokens") == [{"output_tokens": 9}]
        assert rows(db, "tool_invocations")[0]["duration_ms"] > 0

    def test_half_written_last_line_waits_for_its_newline(self, db, tmp_path):
        path = copilot_events(tmp_path)
        write_lines(path, [usage_record(400)])
        line = json.dumps(usage_record(390, inp=999))
        with open(path, "a", encoding="utf-8") as fh:
            fh.write(line[:20])
        ingester = make_ingester(db, tmp_path)
        ingester.poll()
        assert count(db, "requests") == 1
        with open(path, "a", encoding="utf-8") as fh:
            fh.write(line[20:] + "\n")
        ingester.poll()
        assert count(db, "requests") == 2

    def test_rewritten_events_file_does_not_duplicate_calls(self, db, tmp_path):
        path = copilot_events(tmp_path)
        write_lines(path, [usage_record(400), usage_record(390, inp=500)])
        ingester = make_ingester(db, tmp_path)
        ingester.poll()
        path.write_text(json.dumps(usage_record(400)) + "\n")
        ingester.poll()
        assert count(db, "requests") == 2

    def test_lines_older_than_the_window_are_left_out(self, db, tmp_path):
        write_lines(claude_path(tmp_path), [c_assistant("m1", "r1", 40 * 86400), c_assistant("m2", "r2", 100)])
        make_ingester(db, tmp_path).poll()
        assert count(db, "requests") == 1

    def test_failed_write_is_kept_and_retried(self, transcript_writer, tmp_path):
        writer, start, written = transcript_writer
        path = claude_path(tmp_path)
        write_lines(path, [c_assistant("m1", "r1", 100)])
        ingester = start()
        writer.reject_requests = True
        for _ in range(2):
            with pytest.raises(StoreError, match="Fact handoff failed"):
                ingester.poll()
        assert written("requests") == []
        path.unlink()
        writer.reject_requests = False
        assert ingester.poll() == 1
        [request] = written("requests")
        assert (request["session_id"], request["input_tokens"], request["output_tokens"]) == (SESSION, 10, 5)
        assert ingester.poll() == 0
        assert written("requests") == [request]


# ── Capture mode ───────────────────────────────────────────────────────


class TestMetadataCapture:
    @pytest.fixture
    def meta_db(self):
        return CapturedFacts(keeps_text=lambda: False)

    def test_no_text_is_stored(self, meta_db, tmp_path):
        write_lines(
            claude_path(tmp_path),
            [
                c_user("secret plan", 400),
                c_assistant("m1", "r1", 390, blocks=[c_tool_use("t1", "Bash", {"command": "curl https://x/y --data z && pytest -q"})]),
                c_tool_result("t1", 380, is_error=True, content="Exit code 1\nsecret output"),
                c_assistant("m2", "r2", 370, blocks=[c_tool_use("t2", "Bash", {"command": "/usr/bin/git push origin main"})]),
                c_tool_result("t2", 360),
                c_assistant("m3", "r3", 350, blocks=[c_tool_use("t3", "Grep", {"pattern": "secret"})]),
                c_tool_result("t3", 340),
            ],
        )
        sub = claude_path(tmp_path).parent / SESSION / "subagents" / "agent-abc.jsonl"
        write_lines(sub, [c_assistant("m4", "r4", 330, agentId="abc", isSidechain=True)])
        sub.with_name("agent-abc.meta.json").write_text(json.dumps({"agentType": "Explore"}))
        make_ingester(meta_db, tmp_path).poll()
        assert rows(meta_db, "session_prompts", "text") == [{"text": ""}]
        got = {r["source_event_id"]: r for r in rows(meta_db, "tool_invocations")}
        assert got["t1"]["target"] == ""
        assert got["t1"]["exit_code"] == 1
        assert got["t1"]["input"] == "{}"
        assert got["t1"]["result_summary"] == ""
        assert got["t2"]["target"] == ""
        assert got["t3"]["target"] == ""
        assert not current(meta_db.writer, "agents_text")

    def test_team_scan_prompt_is_not_stored(self, meta_db):
        meta_db.session(SessionRow(SESSION, "claude-code", project_path="/x"))
        meta_db.agents([AgentRow(agent_id="x", session_id=SESSION, task="first prompt text")])
        assert rows(meta_db, "agents", "task") == [{"task": ""}]

    def test_trim_watermark_withholds_replayed_prompts(self, tmp_path):
        db = CapturedFacts(trim_before=lambda: NOW)
        write_lines(
            claude_path(tmp_path),
            [c_user("plan", 400), c_assistant("m1", "r1", 390, blocks=[c_tool_use("t1", "Bash", {"command": "pytest"})])],
        )
        make_ingester(db, tmp_path).poll()
        assert rows(db, "session_prompts", "text") == [{"text": ""}]


class TestTextHelpers:
    def test_targets_hide_secrets_and_are_short(self):
        got = target_of({"command": "curl -H 'token: abcdef123456' " + "x" * 9000}, True)
        assert "abcdef123456" not in got
        assert len(got) <= 4000

    def test_target_prefers_the_command(self):
        assert target_of({"description": "d", "command": "ls -la"}, True) == "ls -la"
        assert target_of({"file_path": "/a/b.py", "limit": 3}, True) == "/a/b.py"
        assert target_of({"paths": ["/a"], "pattern": "p"}, True) == "/a"
        assert target_of({"query": "needle"}, True) == "needle"
        assert target_of({"query": "needle"}, False) == ""

    def test_command_head(self):
        assert command_head("python3 -m pytest -q") == "pytest"
        assert command_head("cd x && npm test") == "npm test"
        assert command_head("/usr/bin/git status") == "git"
        assert command_head("C:\\tools\\node.exe app.js") == "node.exe"
        assert command_head("") == ""

    def test_line_counts(self):
        assert edit_line_counts("a\nb\nc", "a\nx\ny\nc") == (2, 1)
        assert edit_line_counts("", "a\nb") == (2, 0)
        assert edit_line_counts("same", "same") == (0, 0)

    def test_line_counts_keep_unchanged_lines_between_changes(self):
        # Two lines changed, three kept, one of them between the changes: +2 -2, not +3 -3.
        assert edit_line_counts("a\nb\nc\nd\ne", "a\nB\nc\nD\ne") == (2, 2)
        # A block moved down past kept lines, and lines inserted in the middle of kept ones.
        assert edit_line_counts("x\n1\n2\n3\n4\ny", "x\n1\n2\nnew\n3\n4\ny") == (1, 0)
        assert edit_line_counts("1\n2\n3\n4\n5\n6", "1\nA\n3\n4\nB\n6") == (2, 2)
        # Repeated lines (blank lines, closing braces) are matched too: no line is junk.
        old = "\n".join(["}", ""] * 150 + ["old"])
        assert edit_line_counts(old, old.replace("old", "new")) == (1, 1)

    def test_patch_files(self):
        patch = "*** Begin Patch\n*** Update File: a.py\n@@\n-x\n+y\n+z\n*** Add File: b.py\n+1\n*** End Patch\n"
        assert apply_patch_files(patch) == [("a.py", 2, 1), ("b.py", 1, 0)]

    def test_a_moved_file_is_counted_under_its_new_path_too(self):
        patch = "*** Begin Patch\n*** Update File: old/a.py\n*** Move to: new/a.py\n@@\n-x\n+y\n*** End Patch\n"
        assert apply_patch_files(patch) == [("old/a.py", 1, 1), ("new/a.py", 1, 1)]


def test_fact_columns_flow_through_the_buffered_writers(db):
    db.requests([RequestRow(ts=NOW, source_ts=NOW, session_id="s", model=MODEL, ttft_ms=12.5, source="otel")])
    db.tool_calls.record([
        ToolInvocationRow(ts=NOW, session_id="s", tool_name="Bash", source="hook", source_event_id="i",
                          agent_id="a", confirm="approved", confirm_wait_ms=5, target="ls", exit_code=0)
    ])
    assert rows(db, "requests", "ttft_ms") == [{"ttft_ms": 12.5}]
    got = rows(db, "tool_invocations", "agent_id", "confirm", "confirm_wait_ms", "target", "exit_code")
    assert got == [{"agent_id": "a", "confirm": "approved", "confirm_wait_ms": 5, "target": "ls", "exit_code": 0}]


# ── Accuracy guards in the telemetry parsers ───────────────────────────


class TestClaudeErrorDetector:
    def report(self):
        return tt.ToolTelemetryReport(tool="t", source="s")

    def test_429_inside_an_id_is_not_a_rate_limit(self):
        report = self.report()
        obj = {"type": "system", "subtype": "stop_hook_summary", "uuid": "a4291234-0000", "timestamp": "2026-04-29T00:00:00.429Z"}
        tt._detect_claude_errors(obj, "system", report)
        assert report.errors == []

    def test_tool_output_in_a_progress_event_is_not_an_api_error(self):
        report = self.report()
        obj = {"type": "progress", "data": {"output": "test timed out, rate limit, quota"}, "toolUseID": "x"}
        tt._detect_claude_errors(obj, "progress", report)
        assert report.errors == []

    def test_429_as_a_word_is_a_rate_limit(self):
        report = self.report()
        tt._detect_claude_errors({"type": "system", "content": "API returned 429"}, "system", report)
        assert [e["type"] for e in report.errors] == ["rate_limit"]

    def test_api_error_message_line_is_found(self):
        report = self.report()
        obj = {
            "type": "assistant",
            "isApiErrorMessage": True,
            "error": "rate_limit",
            "timestamp": "t",
            "message": {"model": "<synthetic>", "content": [{"type": "text", "text": "limit reached"}]},
        }
        tt._detect_claude_errors(obj, "assistant", report)
        assert report.errors[0]["type"] == "rate_limit"
        assert report.errors[0]["message"] == "limit reached"

    def test_errors_of_every_recent_session_are_found(self, tmp_path, monkeypatch):
        tt._claude_error_cache.clear()
        root = tmp_path / "proj"
        root.mkdir()
        projects = tmp_path / "projects"
        slug = str(root.resolve()).replace("\\", "/").replace("/", "-").lstrip("-")
        monkeypatch.setattr(tt, "claude_projects_dir", lambda: projects)
        error = {"type": "assistant", "isApiErrorMessage": True, "error": "overloaded", "message": {"content": []}}
        write_lines(projects / slug / "older.jsonl", [error])
        newest = projects / slug / "newest.jsonl"
        write_lines(newest, [c_assistant("m1", "r1", 10)])
        report = self.report()
        tt._parse_claude_active_session(root, report)
        assert [e["type"] for e in report.errors] == ["overloaded"]
        assert report.active_session_input == 10

    def test_only_the_end_of_a_large_file_is_read(self, tmp_path, monkeypatch):
        monkeypatch.setattr(tt, "_CLAUDE_TAIL_BYTES", 300)
        path = tmp_path / "big.jsonl"
        write_lines(path, [{"n": i, "pad": "x" * 50} for i in range(100)])
        got = [o["n"] for o in tt._tail_objects(path)]
        assert got[-1] == 99
        assert 0 < len(got) < 10


class TestCopilotTelemetry:
    def test_slow_tool_uses_start_and_complete(self, tmp_path):
        path = tmp_path / "events.jsonl"
        write_lines(
            path,
            [
                ev("tool.execution_start", 500, {"toolCallId": "slow", "toolName": "bash"}),
                ev("tool.execution_complete", 400, {"toolCallId": "slow", "success": True}),
                ev("tool.execution_start", 300, {"toolCallId": "fast", "toolName": "view"}),
                ev("tool.execution_complete", 299, {"toolCallId": "fast", "success": True}),
            ],
        )
        report = tt.ToolTelemetryReport(tool="copilot-cli", source="s")
        tt._parse_copilot_events(path, report)
        assert [e["type"] for e in report.errors] == ["timeout"]
        assert "bash" in report.errors[0]["message"]

    def test_desktop_and_cli_reports_hold_their_own_sessions(self, tmp_path, monkeypatch):
        monkeypatch.setattr(tt.Path, "home", classmethod(lambda cls: tmp_path))
        monkeypatch.setenv("COPILOT_HOME", str(tmp_path / ".copilot"))
        monkeypatch.setattr(tt, "_copilot_report_cache", None)
        monkeypatch.setattr(tt, "_copilot_app_sessions_cache", None)
        home = tmp_path / ".copilot"
        home.mkdir()
        data = sqlite3.connect(home / "data.db")
        data.execute("CREATE TABLE sessions (id TEXT PRIMARY KEY, session_type TEXT, secret TEXT)")
        data.execute("INSERT INTO sessions VALUES(?, 'project', 'never read')", (DESKTOP_SID,))
        data.execute("INSERT INTO sessions VALUES(?, 'cli_session', 'never read')", (COPILOT_SID,))
        data.commit()
        data.close()
        write_lines(home / "session-state" / DESKTOP_SID / "events.jsonl", [usage_record(100, out=11)])
        write_lines(home / "session-state" / COPILOT_SID / "events.jsonl", [usage_record(100, out=22)])
        write_lines(home / "session-state" / "unlisted" / "events.jsonl", [usage_record(100, out=33)])
        cli = tt.parse_copilot_telemetry(tool="copilot-cli")
        desktop = tt.parse_copilot_telemetry(tool="copilot-desktop")
        assert (cli.tool, cli.output_tokens) == ("copilot-cli", 55)
        assert (desktop.tool, desktop.output_tokens) == ("copilot-desktop", 11)
        # Each keeps its own cached result rather than evicting the other's.
        assert tt.parse_copilot_telemetry(tool="copilot-cli") is cli
        assert tt.parse_copilot_telemetry(tool="copilot-desktop") is desktop


class TestConfirmationKinds:
    @pytest.mark.parametrize(
        ("decision", "denial", "expected"),
        [
            ({"decision": "accept", "source": "user_temporary"}, None, "approved"),
            ({"decision": "accept", "source": "user_permanent"}, None, "auto"),
            ({"decision": "accept", "source": "config"}, None, "auto"),
            ({"decision": "reject", "source": "user_reject"}, None, "denied"),
            ({"decision": "reject", "source": "hook"}, None, "blocked"),
            ({"decision": "reject", "source": "config"}, None, "blocked"),
            ({}, "some-kind", "blocked"),
            ({}, None, ""),
        ],
    )
    def test_claude_says_who_decided(self, decision, denial, expected):
        from aictl.ingesters.call_facts import _claude_confirm

        assert _claude_confirm(decision, denial) == expected

    def test_copilot_denial_without_a_person_is_blocked(self):
        from aictl.ingesters.call_facts import confirm_from_permission

        assert confirm_from_permission({"kind": "denied-no-approval-rule-and-could-not-request-from-user"}, "") == "blocked"
        assert confirm_from_permission({"kind": "denied-interactively-by-user"}, "") == "denied"


def test_a_tool_duration_starts_at_the_last_block_of_its_message(db, tmp_path):
    """One Edit showed 181 s for a 0.9 s call, because each block's time holds the model's streaming."""
    write_lines(
        claude_path(tmp_path),
        [
            c_assistant("m1", "r1", 100, blocks=[c_tool_use("a", "Edit", {"file_path": "/w/a"})]),
            c_assistant("m1", "r1", 50, blocks=[c_tool_use("b", "Edit", {"file_path": "/w/b"})]),
            c_tool_result("a", 49, decision={"decision": "accept", "source": "config"}),
            c_tool_result("b", 48, decision={"decision": "accept", "source": "config"}),
        ],
    )
    make_ingester(db, tmp_path).poll()
    got = {r["source_event_id"]: r for r in rows(db, "tool_invocations")}
    assert got["a"]["duration_ms"] == pytest.approx(1000, abs=50)
    assert got["b"]["duration_ms"] == pytest.approx(2000, abs=50)


def test_a_forked_replay_with_zero_usage_keeps_the_real_row(db, tmp_path):
    """A fork replays messages with zero usage, and the row lost 568,600 tokens."""
    real = claude_path(tmp_path)
    write_lines(real, [c_assistant("m1", "r1", 100, inp=5, out=7, read=100, write=0)])
    fork = real.with_name("fork-session.jsonl")
    write_lines(fork, [{**c_assistant("m1", "r1", 90, inp=0, out=0, read=0, write=0), "sessionId": "fork-session"}])
    make_ingester(db, tmp_path).poll()
    row = rows(db, "requests")[0]
    assert (row["input_tokens"], row["output_tokens"], row["cache_read_tokens"]) == (5, 7, 100)


class TestClaudePromptRules:
    def _user(self, ago, content, **extra):
        return {"type": "user", "uuid": f"u-{ago}", "timestamp": iso(ago), "sessionId": SESSION, "cwd": "/work/proj", "message": {"role": "user", "content": content}, **extra}

    def test_an_image_only_prompt_counts(self, db, tmp_path):
        write_lines(claude_path(tmp_path), [self._user(10, [{"type": "image", "source": {}}])])
        make_ingester(db, tmp_path).poll()
        assert [r["text"] for r in rows(db, "session_prompts")] == ["[Image]"]

    @pytest.mark.parametrize("text", ["<cross-session-message>x</cross-session-message>", "<side-sessions-event>x</side-sessions-event>", "[Request interrupted by user]"])
    def test_machine_text_is_not_a_prompt(self, db, tmp_path, text):
        write_lines(claude_path(tmp_path), [self._user(10, text)])
        make_ingester(db, tmp_path).poll()
        assert rows(db, "session_prompts") == []

    def test_a_skill_with_no_file_is_seen_from_its_body(self, db, tmp_path):
        write_lines(
            claude_path(tmp_path),
            [
                self._user(10, "<command-name>/builtin-skill</command-name>"),
                self._user(9, "Base directory for this skill: /somewhere/builtin-skill", isMeta=True),
            ],
        )
        make_ingester(db, tmp_path).poll()
        assert [r["name"] for r in rows(db, "skill_uses")] == ["builtin-skill"]

    def test_a_plain_command_is_not_a_skill(self, db, tmp_path):
        write_lines(claude_path(tmp_path), [self._user(10, "<command-name>/not-a-skill</command-name>"), self._user(9, "Caveat: other text", isMeta=True)])
        make_ingester(db, tmp_path).poll()
        assert rows(db, "skill_uses") == []


class TestPatchLines:
    def test_a_patch_of_two_files_counts_each_file(self):
        from aictl.ingesters.call_facts import _patch_counts

        stored = json.dumps({"input": "*** Update File: a.py\n-old\n+new\n+more\n*** Add File: /x/b.py\n+one\n"})
        got = _patch_counts(stored, "/x")
        assert {k.replace("\\", "/"): v for k, v in got.items()} == {"/x/a.py": (2, 1), "/x/b.py": (1, 0)}

    def test_input_that_is_not_a_patch_counts_nothing(self):
        from aictl.ingesters.call_facts import _patch_counts

        assert _patch_counts("not json", "/x") == {}
        assert _patch_counts(json.dumps({"other": 1}), "/x") == {}


class TestToolCallSizesAndSkills:
    """Each tool call keeps the size of its input and output; VS Code's skill reads are skill uses."""

    def test_claude_call_keeps_input_and_output_size(self, db, tmp_path):
        args = {"command": "ls -la", "description": "list"}
        write_lines(
            claude_path(tmp_path),
            [
                c_assistant("m1", "r1", 100, blocks=[c_tool_use("t1", "Bash", args)]),
                c_tool_result("t1", 90, content="héllo world"),
            ],
        )
        make_ingester(db, tmp_path).poll()
        row = rows(db, "tool_invocations", "tool_name", "input_bytes", "output_bytes")[0]
        assert row["input_bytes"] == len(json.dumps(args, ensure_ascii=False).encode())
        assert row["output_bytes"] == len("héllo world".encode())

    def test_copilot_call_keeps_input_and_output_size(self, db, tmp_path):
        write_lines(
            copilot_events(tmp_path),
            [
                ev("tool.execution_start", 400, {"toolCallId": "c1", "toolName": "query", "mcpServerName": "kusto", "mcpToolName": "query", "arguments": {"q": "T | take 1"}}),
                ev("tool.execution_complete", 390, {"toolCallId": "c1", "success": True, "result": {"content": "x" * 300}}),
            ],
        )
        make_ingester(db, tmp_path).poll()
        row = rows(db, "tool_invocations", "tool_name", "input_bytes", "output_bytes")[0]
        assert row == {"tool_name": "mcp__kusto__query", "input_bytes": len(json.dumps({"q": "T | take 1"}).encode()), "output_bytes": 300}

    def test_vscode_debug_call_keeps_sizes_and_a_skill_read_is_a_skill_use(self, db, tmp_path):
        workspace_json(tmp_path)
        skill_args = json.dumps({"filePath": "/work/vs/.github/skills/worklist/SKILL.md", "startLine": 1, "endLine": 99})
        write_lines(
            debug_dir(tmp_path) / "main.jsonl",
            [
                v_line("session_start", 500, "s0"),
                v_line("tool_call", 380, "t1", name="read_file", args=skill_args, result="# worklist"),
                v_line("tool_call", 370, "t2", name="read_file", args=json.dumps({"filePath": "/work/vs/README.md"}), result="readme"),
            ],
        )
        make_ingester(db, tmp_path).poll()
        tools = {r["source_event_id"]: r for r in rows(db, "tool_invocations")}
        assert (tools["t1"]["input_bytes"], tools["t1"]["output_bytes"]) == (len(skill_args.encode()), len(b"# worklist"))
        skills = rows(db, "skill_uses", "name", "tool", "trigger", "session_id")
        assert skills == [{"name": "worklist", "tool": "copilot-vscode", "trigger": "agent-invoked", "session_id": VSCODE_SID}]

    def test_vscode_chat_only_session_reads_the_skill_link(self, db, tmp_path):
        link = "Reading skill [ui-review](file:///c%3A/work/.claude/skills/ui-review/SKILL.md?vscodeLinkType%3Dskill)"
        part = {"kind": "toolInvocationSerialized", "toolCallId": "toolu_9", "toolId": "copilot_readFile", "isConfirmed": {"type": 1}, "invocationMessage": {"value": link}}
        write_lines(
            chat_file(tmp_path, CHAT_ONLY_SID),
            [
                {"kind": 0, "v": {"sessionId": CHAT_ONLY_SID, "creationDate": int((NOW - 500) * 1000), "requests": []}},
                {"kind": 2, "k": ["requests"], "v": [chat_request("req-1", 400, "review the ui")]},
                {"kind": 2, "k": ["requests", 0, "response"], "v": [part]},
            ],
        )
        make_ingester(db, tmp_path).poll()
        assert [r["name"] for r in rows(db, "skill_uses")] == ["ui-review"]

    def test_skill_of_path_on_both_kinds_of_slash(self):
        from aictl.ingesters.call_facts import skill_of_path

        assert skill_of_path("C:\\work\\.github\\skills\\worklist\\SKILL.md") == "worklist"
        assert skill_of_path("/home/u/.copilot/skills/intake/skill.md") == "intake"
        assert skill_of_path("/work/README.md") == ""


def test_copilot_shell_failure_without_error_object_keeps_its_reason():
    """A Copilot shell call that exits non-zero has no error object: the exit code and last output line say why."""
    from aictl.ingesters.call_facts import _copilot_failure_text

    assert _copilot_failure_text({"message": "boom", "code": "failure"}, 3, None) == "boom"
    assert _copilot_failure_text({}, 1, {"content": "line one\nCannot find path\n\n"}) == "Exit code 1: Cannot find path"
    assert _copilot_failure_text({}, 2, {"content": ""}) == "Exit code 2"
    assert _copilot_failure_text({}, None, {"content": "anything"}) == ""
    # Copilot CLI 1.0.79 ends the result with its own exit code line: the reason is the line before it.
    trailer = {"content": "Cannot find path\n<command with shellId: 4 completed with exit code 1>"}
    assert _copilot_failure_text({}, 1, trailer) == "Exit code 1: Cannot find path"


class TestPromptSize:
    """session_prompts.text_bytes: the UTF-8 size of the whole prompt as the tool gave it. The stored text is cut at
    PROMPT_MAX_CHARS and empty while prompt text is not kept, so it cannot give the size of a long prompt."""

    LONG = "é" * 5000 + "x" * 6000  # 11,000 characters, 16,000 bytes

    def test_claude_prompt_keeps_its_whole_size_past_the_cut(self, db, tmp_path):
        write_lines(claude_path(tmp_path), [c_user(self.LONG, 300), c_user("short", 200)])
        make_ingester(db, tmp_path).poll()
        got = rows(db, "session_prompts", "text", "text_bytes", order="ts")
        assert [len(r["text"]) for r in got] == [8000, 5]
        assert [r["text_bytes"] for r in got] == [16000, 5]

    def test_copilot_prompt_keeps_its_size_while_text_is_not_kept(self, tmp_path):
        db = CapturedFacts(keeps_text=lambda: False)
        write_lines(copilot_events(tmp_path), [ev("user.message", 400, {"content": self.LONG})])
        make_ingester(db, tmp_path).poll()
        assert rows(db, "session_prompts", "text", "text_bytes") == [{"text": "", "text_bytes": 16000}]

    def test_vscode_chat_prompt_keeps_its_size(self, db, tmp_path):
        workspace_json(tmp_path)
        write_lines(chat_file(tmp_path, VSCODE_SID), [
            {"kind": 0, "v": {"sessionId": VSCODE_SID, "creationDate": int(NOW * 1000), "requests": [chat_request("req-1", 400, self.LONG)]}},
        ])
        make_ingester(db, tmp_path).poll()
        assert [r["text_bytes"] for r in rows(db, "session_prompts")] == [16000]

    def test_every_prompt_row_states_its_size(self):
        """A reader that builds a prompt row without prompt_fields stores no size: every one goes through it."""
        import re

        src = Path(__file__).resolve().parents[1] / "src" / "aictl" / "ingesters"
        built = [(path.name, body) for path in sorted(src.glob("*.py"))
                 for body in re.findall(r"SessionPromptRow\((.*?)\n\s*\)\n", path.read_text(encoding="utf-8"), re.S)]
        assert len(built) >= 5, "the prompt rows of every reader are found"
        assert [name for name, body in built if "prompt_fields(" not in body] == []
