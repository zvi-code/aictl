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

from aictl.dashboard.board_projection import _changes_section, file_projects
from aictl.ingesters._common import project_root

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
