"""Changes and Projects count the lines of a project from one source.

Found on real data: Projects showed aictl +1,668 while Changes showed +34,908 for the same range,
because each changed file was filed under the folder its session ran in (an agent worktree, so a
"project" no Projects row listed). Then Projects counted a file by where it is, while the project
filter keeps the rows filed under the project: aictl read +7,692 unfiltered and +15,769 filtered.
Projects now counts a change under the project its row is filed under, the key the filter keeps
(on this node's unfiltered board, a worktree's repository); every project with rows has a row.
"""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import Mock

from aictl.dashboard import artifact_details, session_details
from aictl.dashboard.board_projection import _changes_section, file_projects
from aictl.dashboard.projections.history import HistoryScope
from aictl.ingesters._common import project_root
from aictl.stores.base import Reader, ReadResult

REPO = "/work/aictl"
WORKTREE = f"{REPO}/.claude/worktrees/agent-a1"


def _board(rows, session_project, qualified=False):
    board = SimpleNamespace(
        narrowed=False, only_session=None, scope=set(session_project), session_project=session_project,
        history=SimpleNamespace(qualified=qualified, keys=lambda ids: sorted(ids)),
    )
    board._history_window = lambda view, **_params: rows
    board.row_project = lambda sid, project: (
        (project if qualified else project_root(project)) or session_project.get(sid, ""))
    return board


def _row(path, written_from, added, removed, sid="s1"):
    return {"path": path, "project_path": written_from, "added": added, "removed": removed, "edits": 1,
            "sessions": 1, "last_ts": 1.0, "session_id": sid, "node_id": "n1"}


def test_a_file_belongs_to_the_innermost_known_project_that_holds_it():
    owner = file_projects([f"{WORKTREE}/src/a.py", "/private/tmp/scratch/x.py", "/work/other/b.py", f"{REPO}x/c.py"],
                          [REPO, WORKTREE, "/work/other"])
    assert owner == {f"{WORKTREE}/src/a.py": REPO, "/private/tmp/scratch/x.py": "", "/work/other/b.py": "/work/other",
                     f"{REPO}x/c.py": ""}


def test_project_lines_and_the_changes_total_reconcile_and_scratch_files_are_outside_any_project():
    rows = [
        _row(f"{REPO}/README.md", REPO, 10, 1),
        _row(f"{WORKTREE}/src/a.py", WORKTREE, 100, 5),
        _row("/private/tmp/scratch/notes.py", WORKTREE, 7, 0),
    ]
    changes, by_project = _changes_section(_board(rows, {"s1": REPO}))
    projects = {f["path"]: f["project"] for f in changes["files"]}
    assert projects == {f"{REPO}/README.md": REPO, f"{WORKTREE}/src/a.py": REPO, "/private/tmp/scratch/notes.py": ""}
    # The scratch file was written from the worktree: its change is filed under the worktree's repository.
    assert by_project == {REPO: (117, 6)}
    totals = changes["totals"]
    assert totals["outside_projects"] == {"files": 0, "lines_added": None, "lines_removed": None}
    assert sum(a for a, _r in by_project.values()) == totals["lines_added"]


def test_a_fleet_board_counts_a_change_under_the_exact_folder_its_row_is_filed_under():
    rows = [_row(f"{REPO}/README.md", REPO, 10, 1), _row(f"{WORKTREE}/src/a.py", WORKTREE, 100, 5),
            _row("/elsewhere/x.py", "", 3, 0, sid="s2")]
    changes, by_project = _changes_section(_board(rows, {"s1": REPO, "s2": ""}, qualified=True))
    assert by_project == {REPO: (10, 1), WORKTREE: (100, 5)}
    assert changes["totals"]["outside_projects"] == {"files": 1, "lines_added": 3, "lines_removed": 0}


def test_file_detail_counts_the_displayed_diff_independently_of_the_edit_history(monkeypatch):
    reader = Mock(spec=Reader)
    edit = {"row_type": "edit", "session_id": "s", "agent_id": "worker", "tool_call_id": "c", "ts": 1,
            "turn_index": 0, "action": "edit", "tool_name": "str_replace_editor", "detail": "{}",
            "input": '{"old_str":"keep\\nold","new_str":"keep\\nx\\ny"}'}
    reader.read.return_value = ReadResult([edit])
    monkeypatch.setattr(artifact_details, "_history_titles", lambda *_: {("s", "s/worker"): "Reviewer"})
    scope = HistoryScope(reader, "n")
    _, body = artifact_details.file_detail(None, "a", history=scope)
    assert (body["diff_added"], body["diff_removed"]) == (2, 1)
    assert body["edits"] == [{"agent_id": "s/worker", "session_id": "s", "ts": 1, "title": "Reviewer",
                              "action": "edit", "tool_name": "str_replace_editor", "tool_call_id": "c",
                              "turn_index": 0, "lines_added": None, "lines_removed": None}]
    edit["input"] = ""
    _, body = artifact_details.file_detail(None, "a", history=scope)
    assert body["diff"] is body["diff_added"] is body["diff_removed"] is None


def test_changes_returns_the_session_artifact_inventory_without_reading_commits():
    reader = Mock(spec=Reader)
    tables = [{"table": "scratch", "rows": 3}]
    rows: dict[str, list[dict]] = {
        "sessions.lookup": [{"session_id": "s", "project_path": REPO}],
        "files.artifacts": [{"row_type": "folder", "session_id": "s", "values": [2, 16, 2, "/state/s", tables]},
                            {"row_type": "index", "session_id": "s", "values": ["session.db", "root", 12, 1]},
                            {"row_type": "index", "session_id": "s", "values": ["files/a", "files", 4, 2]}],
    }
    reader.read.side_effect = lambda view, _: ReadResult(rows.get(view, []))
    status, body = session_details.agent_detail(None, "s", history=HistoryScope(reader, "n"), resolved=("s", "s"),
                                                part="changes")
    assert status == 200 and [row["path"] for row in body["artifacts"]] == ["files/a", "session.db"]
    assert (body["artifacts_total"], body["artifacts_bytes"], body["pages"]["artifacts"]) == (2, 16, None)
    assert [(r["folder"], r["count"]) for r in body["artifacts_folders"]] == [("root", 1), ("files", 1)]
    assert body["session_folder"] == {"folder": "/state/s", "files_total": 2, "bytes_total": 16, "custom_db_tables": tables}
    assert body["custom_db_tables"] == tables
    assert not {c.args[0] for c in reader.read.call_args_list} & {"sessions.commits", "sequence.context"}
