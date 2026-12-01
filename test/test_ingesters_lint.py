"""The ingesters pass ruff: an unused import or an unsorted import block is caught by the test run, not only by
`make lint`, which the routine test runs skip (session_artifacts.py and vscode_chat_logs.py drifted unnoticed)."""

from __future__ import annotations

import importlib.util
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]


@pytest.mark.skipif(importlib.util.find_spec("ruff") is None, reason="ruff is not installed (make install injects it)")
def test_the_ingesters_pass_ruff():
    result = subprocess.run([sys.executable, "-m", "ruff", "check", "--no-cache", "src/aictl/ingesters"],
                            cwd=ROOT, capture_output=True, text=True, check=False)
    assert result.returncode == 0, result.stdout + result.stderr
