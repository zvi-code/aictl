"""A session's commits, also those its git commit calls made without printing them.

Each test builds a real repository and linked worktrees in tmp_path, under a home of its own, and
commits at fixed times (GIT_COMMITTER_DATE, which is also the reflog time). The transcript lines
around each commit are the calls a session made then.
"""

from __future__ import annotations

import shutil
import subprocess
import time

import pytest
from core_store_fakes import current

from aictl.ingesters.call_facts import ClaudeFacts, CopilotFacts, FactBuffer, commit_targets
from aictl.session_facts import SessionFacts
from aictl.stores.testing import MemoryWriter

T = int(time.time()) - 3600


def at(seconds: float) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(T + seconds)) + f".{int(seconds * 1000) % 1000:03d}Z"


@pytest.fixture(autouse=True)
def own_home(tmp_path, monkeypatch):
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(home / ".gitconfig"))
    for role in ("AUTHOR", "COMMITTER"):
        monkeypatch.setenv(f"GIT_{role}_NAME", "Dev")
        monkeypatch.setenv(f"GIT_{role}_EMAIL", "dev@example.test")


def git(folder, *args, when: float | None = None) -> str:
    env = None
    if when is not None:
        import os

        env = {**os.environ, "GIT_COMMITTER_DATE": f"@{int(T + when)} +0000"}
    return subprocess.run(["git", *args], cwd=folder, capture_output=True, text=True, check=True, env=env).stdout.strip()


@pytest.fixture
def repo(tmp_path):
    """A repository with a first commit and two linked worktrees, as agents lay them out."""
    main = tmp_path / "work" / "kit"
    main.mkdir(parents=True)
    git(main, "init", "-q", "-b", "main")
    git(main, "commit", "-q", "--allow-empty", "-m", "Start", when=0)
    for name in ("a", "b"):
        git(main, "worktree", "add", "-q", "-b", f"agent-{name}", str(main / ".claude" / "worktrees" / name))
    return main


def tree(main, name):
    return main / ".claude" / "worktrees" / name


def head(folder) -> str:
    return git(folder, "rev-parse", "HEAD")


class Session:
    """A Claude Code session whose Bash calls are fed as the transcript writes them."""

    def __init__(self, keep_text: bool = True):
        self.writer = MemoryWriter()
        self.buffer = FactBuffer(SessionFacts(self.writer, keeps_text=lambda: keep_text))
        self.facts = ClaudeFacts(self.buffer)

    def call(self, call: str, cwd, command: str, stdout: str, start: float, end: float, *, failed: bool = False):
        base = {"sessionId": "cc-session", "cwd": str(cwd)}
        self.facts.feed("cc-session", {**base, "type": "assistant", "uuid": f"a-{call}", "timestamp": at(start), "message": {
            "role": "assistant", "id": f"m-{call}", "model": "claude-opus-5-5",
            "content": [{"type": "tool_use", "id": call, "name": "Bash", "input": {"command": command}}]}})
        self.facts.feed("cc-session", {**base, "type": "user", "uuid": f"u-{call}", "timestamp": at(end),
                                       "toolUseResult": {"stdout": stdout, "stderr": "", "interrupted": False},
                                       "message": {"role": "user", "content": [
                                           {"type": "tool_result", "tool_use_id": call, "content": stdout,
                                            "is_error": failed}]}})

    def commits(self) -> list[dict]:
        self.buffer.flush()
        return sorted(current(self.writer, "session_commits"), key=lambda r: r["ts"])


def test_a_quiet_commit_is_found_in_its_worktrees_reflog(repo):
    git(tree(repo, "a"), "commit", "-q", "--allow-empty", "-m", "Add the doc types", when=100)
    session = Session()
    session.call("t1", tree(repo, "a"), "git add -A && git commit -q -m 'Add the doc types'", "", 99.5, 101)
    rows = session.commits()
    assert [(r["sha"], r["subject"], r["basis"], r["project"], r["source_event_id"]) for r in rows] == [
        (head(tree(repo, "a")), "Add the doc types", "reflog", str(repo), "t1")]
    assert rows[0]["author_name"] == "Dev" and rows[0]["ts"] == T + 100


def test_a_commit_whose_output_was_piped_away_is_found(repo):
    git(tree(repo, "a"), "commit", "-q", "--allow-empty", "-m", "Piped", when=200)
    git(tree(repo, "a"), "commit", "-q", "--allow-empty", "-m", "Silenced", when=300)
    session = Session()
    session.call("t1", tree(repo, "a"), "git commit -m 'Piped' 2>&1 | tail -1", "", 199, 201)
    session.call("t2", tree(repo, "a"), "git commit -m 'Silenced' > /dev/null", "", 299, 301)
    assert [(r["subject"], r["basis"], r["source_event_id"]) for r in session.commits()] == [
        ("Piped", "reflog", "t1"), ("Silenced", "reflog", "t2")]


def test_two_worktrees_committing_at_once_each_get_their_own(repo):
    git(tree(repo, "a"), "commit", "-q", "--allow-empty", "-m", "From a", when=400)
    git(tree(repo, "b"), "commit", "-q", "--allow-empty", "-m", "From b", when=400)
    first, second = Session(), Session()
    first.call("ta", tree(repo, "a"), "git commit -q -m 'From a'", "", 399, 401)
    # The other session runs in the main checkout and commits in its worktree with -C.
    second.call("tb", repo, f"git -C {tree(repo, 'b')} commit -q -m 'From b'", "", 399, 401)
    assert [(r["sha"], r["subject"], r["project"]) for r in first.commits()] == [
        (head(tree(repo, "a")), "From a", str(repo))]
    assert [(r["sha"], r["subject"], r["project"]) for r in second.commits()] == [
        (head(tree(repo, "b")), "From b", str(repo))]


def test_an_amend_is_the_commit_it_made(repo):
    git(tree(repo, "a"), "commit", "-q", "--allow-empty", "-m", "Draft", when=500)
    git(tree(repo, "a"), "commit", "-q", "--amend", "--allow-empty", "-m", "Final", when=600)
    session = Session()
    session.call("t1", tree(repo, "a"), "git commit -q --amend -m 'Final'", "", 599, 601)
    assert [(r["sha"], r["subject"]) for r in session.commits()] == [(head(tree(repo, "a")), "Final")]


def test_a_failed_call_made_no_commit(repo):
    git(tree(repo, "a"), "commit", "-q", "--allow-empty", "-m", "Made by someone", when=700)
    session = Session()
    session.call("t1", tree(repo, "a"), "git commit -q -m 'Made by someone'", "error: hook failed", 699, 701,
                 failed=True)
    assert session.commits() == []


def test_a_repository_deleted_before_ingest_gives_nothing(repo):
    git(tree(repo, "a"), "commit", "-q", "--allow-empty", "-m", "Gone", when=800)
    shutil.rmtree(repo.parent)
    session = Session()
    session.call("t1", tree(repo, "a"), "git commit -q -m 'Gone'", "", 799, 801)
    assert session.commits() == []


def test_a_removed_worktree_gives_nothing_though_its_checkout_committed_then(repo):
    git(tree(repo, "a"), "commit", "-q", "--allow-empty", "-m", "In the worktree", when=850)
    git(repo, "commit", "-q", "--allow-empty", "-F", "/dev/null", "--allow-empty-message", when=850)
    git(repo, "worktree", "remove", "--force", str(tree(repo, "a")))
    session = Session()
    session.call("t1", tree(repo, "a"), "git commit -q -F msg.txt", "", 849, 851)
    assert session.commits() == []


def test_a_call_whose_subject_is_not_in_the_window_takes_nothing(repo):
    git(repo, "commit", "-q", "--allow-empty", "-m", "Another session's", when=870)
    session = Session()
    session.call("t1", repo, "git commit -q -m 'Nothing staged' || true", "", 869, 871)
    assert session.commits() == []


def test_a_commit_the_output_names_is_stored_once(repo):
    git(tree(repo, "a"), "commit", "-q", "--allow-empty", "-m", "Loud", when=900)
    short = head(tree(repo, "a"))[:7]
    session = Session()
    session.call("t1", tree(repo, "a"), "git commit -m 'Loud'", f"[agent-a {short}] Loud\n", 899, 901)
    # The output prints a short sha; the reflog has the whole one, and the row keeps that.
    assert [(r["sha"], r["basis"]) for r in session.commits()] == [(head(tree(repo, "a")), "output")]


def test_a_quiet_commit_named_by_a_git_log_after_it_is_found_from_the_output(repo):
    """``git commit -q ... && git log --oneline -1`` prints no commit line but names the commit in the log line,
    which is read even when the worktree is gone by ingest; the reflog, where it is, gives the whole sha."""
    git(tree(repo, "a"), "commit", "-q", "--allow-empty", "-m", "Quiet then logged", when=950)
    sha = head(tree(repo, "a"))
    session = Session()
    session.call("t1", tree(repo, "a"), "git commit -q -m 'Quiet then logged' && git log --oneline -1",
                 f"{sha[:9]} Quiet then logged\n", 949, 951)
    assert [(r["sha"], r["subject"], r["basis"]) for r in session.commits()] == [(sha, "Quiet then logged", "output")]
    git(tree(repo, "b"), "commit", "-q", "--allow-empty", "-F", "/dev/null", "--allow-empty-message", when=960)
    other = head(tree(repo, "b"))
    git(repo, "worktree", "remove", "--force", str(tree(repo, "b")))
    gone = Session()
    # No subject set: the one line of a log of one entry is the commit; a log line of another subject is not.
    gone.call("t2", tree(repo, "b"), "git commit -q -F msg.txt; git log -1 --oneline",
              f"{other[:7]} (HEAD -> agent-b) Written from a file\n", 959, 961)
    gone.call("t3", tree(repo, "b"), "git commit -q -m 'Mine' && git log --oneline -3",
              f"{other[:7]} Someone else's\n", 965, 966)
    assert [(r["sha"], r["subject"]) for r in gone.commits()] == [(other[:7], "Written from a file")]


def test_a_commit_in_a_worktree_removed_before_ingest_is_found_in_its_branchs_reflog(repo):
    """``git -C <worktree> commit -q`` in a worktree removed since: its HEAD reflog is gone, its branch's reflog in
    the repository is not. Only a command that sets its subjects takes commits that way."""
    git(tree(repo, "a"), "commit", "-q", "--allow-empty", "-m", "Lane work", when=980)
    sha = head(tree(repo, "a"))
    git(repo, "worktree", "remove", "--force", str(tree(repo, "a")))
    session = Session()
    session.call("t1", repo, f"git -C {tree(repo, 'a')} commit -q -m 'Lane work'", "", 979, 981)
    assert [(r["sha"], r["subject"], r["basis"], r["project"]) for r in session.commits()] == [
        (sha, "Lane work", "reflog", str(repo))]


def test_another_sessions_commit_in_the_same_folder_and_window_is_not_taken(repo):
    git(repo, "commit", "-q", "--allow-empty", "-m", "Theirs", when=1000)
    git(repo, "commit", "-q", "--allow-empty", "-m", "Mine", when=1000)
    session = Session()
    session.call("t1", repo, "git commit -q -m 'Mine'", "", 999, 1001)
    assert [r["subject"] for r in session.commits()] == ["Mine"]
    # When the command does not say which, neither is taken.
    unsure = Session()
    unsure.call("t1", repo, "git commit -q -F notes.txt", "", 999, 1001)
    assert unsure.commits() == []


def test_a_heredoc_commit_with_a_quoted_identity_is_found_and_text_follows_keep_text(repo):
    git(tree(repo, "b"), "commit", "-q", "--allow-empty", "-m", "Fix the exporter", when=1100)
    command = ('git -c user.name="Dev Person" -c user.email=dev@example.test commit -q -F - <<\'EOF\'\n'
               "Fix the exporter\n\ngit commit is named in the body, not run\nEOF")
    session = Session(keep_text=False)
    session.call("t1", tree(repo, "b"), command, "", 1099, 1101)
    assert [(r["sha"], r["subject"], r["basis"]) for r in session.commits()] == [(head(tree(repo, "b")), "", "reflog")]


def test_one_reflog_read_serves_every_call_of_a_worktree(repo):
    for i in range(3):
        git(tree(repo, "a"), "commit", "-q", "--allow-empty", "-m", f"Step {i}", when=1200 + 10 * i)
    session = Session()
    for i in range(3):
        session.call(f"t{i}", tree(repo, "a"), f"git commit -q -m 'Step {i}'", "", 1199 + 10 * i, 1201 + 10 * i)
    assert [r["subject"] for r in session.commits()] == ["Step 0", "Step 1", "Step 2"]
    assert session.buffer.reflog.reads == 1


def test_a_copilot_quiet_commit_is_found(repo):
    git(tree(repo, "a"), "commit", "-q", "--allow-empty", "-m", "Copilot work", when=1300)
    writer = MemoryWriter()
    buffer = FactBuffer(SessionFacts(writer, keeps_text=lambda: True))
    copilot = CopilotFacts("cp-session", buffer)
    for kind, seconds, data in (
        ("session.start", 1290, {"context": {"cwd": str(tree(repo, "a"))}}),
        ("tool.execution_start", 1299, {"toolCallId": "s1", "toolName": "bash",
                                        "arguments": {"command": "git commit -qam 'Copilot work'"}}),
        ("tool.execution_complete", 1301, {"toolCallId": "s1", "success": True, "result": {"content": ""}}),
    ):
        copilot.feed({"type": kind, "data": data, "timestamp": at(seconds), "id": f"{kind}-{seconds}"})
    buffer.flush()
    assert [(r["sha"], r["basis"]) for r in current(writer, "session_commits")] == [(head(tree(repo, "a")), "reflog")]


def test_a_copilot_quiet_commit_in_a_removed_lane_worktree_is_found(repo):
    """Copilot agents commit with ``cd <lane> && git commit -q`` in worktrees removed after the merge: the branch's
    reflog in the repository still names the commit."""
    git(tree(repo, "b"), "commit", "-q", "--allow-empty", "-m", "Lane b fix", when=1400)
    sha = head(tree(repo, "b"))
    git(repo, "worktree", "remove", "--force", str(tree(repo, "b")))
    writer = MemoryWriter()
    buffer = FactBuffer(SessionFacts(writer, keeps_text=lambda: True))
    copilot = CopilotFacts("cp-session", buffer)
    for kind, seconds, data in (
        ("session.start", 1390, {"context": {"cwd": str(repo)}}),
        ("tool.execution_start", 1399, {"toolCallId": "s1", "toolName": "bash", "arguments": {
            "command": f"cd {tree(repo, 'b')} && git add -A && git commit -q -m 'Lane b fix'"}}),
        ("tool.execution_complete", 1401, {"toolCallId": "s1", "success": True,
                                           "result": {"content": "<command with shellId: 1 completed with exit code 0>"}}),
    ):
        copilot.feed({"type": kind, "data": data, "timestamp": at(seconds), "id": f"{kind}-{seconds}"})
    buffer.flush()
    assert [(r["sha"], r["subject"], r["basis"]) for r in current(writer, "session_commits")] == [
        (sha, "Lane b fix", "reflog")]


@pytest.mark.parametrize(("command", "expected"), [
    ("git commit -q -m 'Fix'", [("/w/kit", "Fix")]),
    ("cd sub && git commit -m \"Fix it\"", [("/w/kit/sub", "Fix it")]),
    ("git -C /w/other commit -am Fix", [("/w/other", "Fix")]),
    ("git -C $TREE commit -q -m x", [("", "x")]),
    ("git commit -m \"$(cat <<'EOF'\nSubject line\n\nBody\nEOF\n)\"", [("/w/kit", "Subject line")]),
    ("FOO=1 /usr/bin/git -c user.name=\"A B\" commit -q -m Fix", [("/w/kit", "Fix")]),
    ("git -C /w/a commit -qm A && git -C /w/b commit -qm B", [("/w/a", "A"), ("/w/b", "B")]),
    ("git commit-tree HEAD^{tree}", []),
    ("echo 'git commit -m x'", []),
    ("grep -n \"git commit\" notes.md", []),
    ("echo done", []),
])
def test_the_folder_and_subject_of_each_git_commit(command, expected):
    assert commit_targets(command, "/w/kit") == expected
