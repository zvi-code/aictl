"""Which commit a node runs: from its git checkout, and none (not an error) without one."""

from __future__ import annotations

import subprocess

from aictl import build_info


def test_a_checkout_gives_its_commit_and_time(tmp_path):
    subprocess.run(["git", "init", "-q", str(tmp_path)], check=True)
    (tmp_path / "pyproject.toml").write_text("", encoding="utf-8")
    subprocess.run(["git", "-C", str(tmp_path), "add", "."], check=True)
    subprocess.run(["git", "-C", str(tmp_path), "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "x"],
                   check=True)
    sha = subprocess.run(["git", "-C", str(tmp_path), "rev-parse", "HEAD"], capture_output=True, text=True).stdout.strip()
    found = build_info.git_commit(tmp_path)
    assert found["commit"] == sha and found["commit_time"] > 1_600_000_000


def test_no_git_tree_gives_none(tmp_path):
    assert build_info.git_commit(tmp_path) is None
    assert build_info.git_commit(None) is None


def test_the_source_root_is_the_folder_with_pyproject(tmp_path):
    package = tmp_path / "src" / "aictl"
    package.mkdir(parents=True)
    (tmp_path / "pyproject.toml").write_text("", encoding="utf-8")
    assert build_info.source_root(package) == tmp_path
    assert build_info.source_root(tmp_path / "venv" / "lib" / "site-packages" / "aictl") is None
