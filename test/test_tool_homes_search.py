"""Copilot homes that no running process names: found by their folders, remembered, read and searched for skills."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from aictl import context_audit as ca
from aictl import tool_homes


def _session(home: Path, sid: str, *, cwd: Path | None = None, first: str = "session.start") -> None:
    folder = home / "session-state" / sid
    folder.mkdir(parents=True)
    (folder / "events.jsonl").write_text(json.dumps({"type": first, "data": {}}) + "\n")
    if cwd is not None:
        (folder / "workspace.yaml").write_text(f"id: {sid}\ncwd: {cwd}\ngit_root: {cwd}\n")


@pytest.fixture
def machine(tmp_path, monkeypatch):
    """A user home with a default Copilot home whose sessions worked in <work>/repo, and a harness
    home that a run with its own COPILOT_HOME left in <work>/harness/vendor/copilot."""
    user = tmp_path / "user"
    work = tmp_path / "work"
    default = user / ".copilot"
    monkeypatch.setenv("HOME", str(user))
    monkeypatch.setenv("USERPROFILE", str(user))
    monkeypatch.setattr(tool_homes.platforms, "config_dir", lambda: tmp_path / "cfg")
    monkeypatch.setattr(tool_homes, "default_home", lambda tool: default if tool == "copilot" else tmp_path / tool)
    # tmp_path is in the system temp folder, which the search leaves out; the test's folders are not temporary.
    monkeypatch.setattr(tool_homes, "_temporary_folders", lambda: [])
    (work / "repo").mkdir(parents=True)
    _session(default, "s1", cwd=work / "repo")
    harness = work / "harness" / "vendor" / "copilot"
    _session(harness, "h1")
    return {"user": user, "work": work, "default": default, "harness": harness}


def test_the_search_finds_a_harness_home_next_to_the_known_working_folders(machine):
    work = machine["work"]
    # Not homes: a session-state folder of something else, and one inside a pruned package folder.
    _session(work / "other", "x1", first="hello")
    _session(work / "repo" / "node_modules" / "pkg" / "copilot", "n1")
    assert tool_homes.search_roots([machine["default"]]) == [work.resolve()]
    assert [p.resolve() for p in tool_homes.search_copilot_homes([work])] == [machine["harness"].resolve()]


def test_a_found_home_is_kept_across_restarts_and_its_sessions_are_read(machine):
    from aictl.ingesters import transcript_usage as tu

    found = tool_homes.search_now()
    assert [h.path.resolve() for h in found] == [machine["harness"].resolve()]
    # A restart: a new finder, no search, only the known-homes file.
    tool_homes._finder = tool_homes._Finder()
    homes = {h.path.resolve(): h.found_by for h in tool_homes.homes("copilot")}
    assert homes[machine["harness"].resolve()] == tool_homes.SEARCH_FOUND_BY
    ing = tu.TranscriptUsageIngester(None)
    roots = [p.resolve() for p in ing._roots("copilot", ing.copilot_state)]
    assert (machine["harness"] / "session-state").resolve() in roots


def test_the_search_leaves_out_the_user_home_its_parents_and_temporary_folders(machine, monkeypatch):
    user = machine["user"]
    (user / "notes").mkdir()
    _session(user / ".copilot", "s2", cwd=user)  # a session started in the home folder itself
    _session(user / ".copilot", "s3", cwd=user / "notes")  # its parent is the home folder
    _session(user / ".copilot", "s4", cwd=Path(user.anchor))  # the filesystem root
    system = machine["work"].parent / "system"
    scratch = system / "scratch"
    (scratch / "job").mkdir(parents=True)
    _session(user / ".copilot", "s5", cwd=scratch / "job")  # in a temporary folder
    _session(user / ".copilot", "s6", cwd=scratch)  # its parent holds a temporary folder
    _session(user / ".copilot", "s7", cwd=machine["work"] / "gone" / "x")  # no longer on disk
    monkeypatch.setattr(tool_homes, "_temporary_folders", lambda: [str(scratch.resolve())])
    assert tool_homes.search_roots([user / ".copilot"]) == [machine["work"].resolve()]
    # Nor does the walk enter a temporary folder below a root.
    _session(scratch / "fixture" / "copilot", "t1")
    assert tool_homes.search_copilot_homes([system]) == []


def test_a_process_environment_names_its_copilot_home(tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path / "me"))
    assert tool_homes.home_from_environment("copilot", {"COPILOT_HOME": str(tmp_path / "h")}) == tmp_path / "h"
    # A harness that gives the process a HOME of its own moves the default home with it.
    assert tool_homes.home_from_environment("copilot", {"HOME": str(tmp_path / "box")}) == tmp_path / "box" / ".copilot"
    assert tool_homes.home_from_environment("copilot", {"HOME": str(tmp_path / "me")}) is None
    assert tool_homes.home_from_environment("claude", {"HOME": str(tmp_path / "box")}) is None


def test_aictls_own_copilot_home_variable_is_a_home(tmp_path, monkeypatch):
    moved = tmp_path / "moved"
    monkeypatch.setattr(tool_homes.platforms, "config_dir", lambda: tmp_path / "cfg")
    monkeypatch.setenv("COPILOT_HOME", str(moved))
    homes = {h.path: h.found_by for h in tool_homes._named_homes() if h.tool == "copilot"}
    assert homes[moved] in ("default", "aictl environment")


def test_the_skill_drawer_searches_every_copilot_home(machine, monkeypatch):
    skill = machine["harness"] / "skills" / "probe"
    skill.mkdir(parents=True)
    (skill / "SKILL.md").write_text("---\nname: probe\n---\n")
    plugin_skill = machine["harness"] / "installed-plugins" / "market" / "kit" / "skills" / "probe"
    plugin_skill.mkdir(parents=True)
    (plugin_skill / "SKILL.md").write_text("---\nname: probe\n---\n")
    tool_homes.search_now()
    rows = {(r["scope"], r["owner"]) for r in ca.skill_locations("probe", [])}
    assert rows == {("home", str(machine["harness"])), ("plugin", "kit")}
    # With an explicit environment (the context audit of one session), only that environment's home counts.
    assert ca.skill_locations("probe", [], {}) == []
