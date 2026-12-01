# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""Which code this process runs: the git commit of its source tree, and the dashboard build it serves.

The package version is always the one in pyproject.toml, so it cannot tell two nodes apart. A node runs
from a git checkout (an editable install), and the commit of that checkout is what it runs. A node that
was installed from a wheel, or whose tree has no git, reports no commit: ``None``, never an error.
"""

from __future__ import annotations

import functools
import hashlib
import subprocess
from pathlib import Path

_PACKAGE_DIR = Path(__file__).resolve().parent


def source_root(package_dir: Path = _PACKAGE_DIR) -> Path | None:
    """The folder with pyproject.toml that holds the running package (``<root>/src/aictl`` or ``<root>/aictl``)."""
    for candidate in (package_dir.parent.parent, package_dir.parent):
        if (candidate / "pyproject.toml").is_file():
            return candidate
    return None


def git_commit(root: Path | None) -> dict | None:
    """``{"commit": sha, "commit_time": epoch seconds}`` of the checkout at *root*, or None without one."""
    if root is None or not (root / ".git").exists():
        return None
    from .platforms import run_bounded

    try:
        done = run_bounded(["git", "-C", str(root), "log", "-1", "--format=%H %ct"],
                           capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.SubprocessError):
        return None
    parts = done.stdout.split()
    if done.returncode != 0 or len(parts) != 2:
        return None
    try:
        return {"commit": parts[0], "commit_time": float(parts[1])}
    except ValueError:
        return None


@functools.lru_cache(maxsize=1)
def running_commit() -> dict | None:
    """The commit this process started from. Taken once: the code a process runs does not change under it."""
    return git_commit(source_root())


def dist_identity(dist_dir: Path | None = None) -> str | None:
    """A short hash of the dashboard's index.html: it names every built asset, so it changes with each build."""
    if dist_dir is None:
        from .dashboard.http_assets import _static_dist_candidates

        candidates = _static_dist_candidates()
    else:
        candidates = [dist_dir]
    for folder in candidates:
        try:
            return hashlib.sha256((folder / "index.html").read_bytes()).hexdigest()[:16]
        except OSError:
            continue
    return None


def build_identity() -> dict:
    """What the dashboard compares after a reconnect: the code's commit and the dashboard build."""
    commit = running_commit() or {}
    return {"commit": commit.get("commit"), "commit_time": commit.get("commit_time"), "dist": dist_identity()}
