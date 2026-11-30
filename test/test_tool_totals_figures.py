"""The drawer's per-tool run times come from the store query as figures, not as a list of every call's time.

``tools.totals`` returns one row per tool with the count of timed calls, their sum, their longest and the exact
nearest-rank median and 95th percentile. ``_tool_totals`` must give the same numbers the old list-based
computation gave from every timed call.
"""

from __future__ import annotations

import math

import pytest

from aictl.dashboard.projection_utils import _ms, _percentile
from aictl.dashboard.session_details import _tool_totals


def _old(ms: list[float]) -> dict:
    ms = sorted(ms)
    return {
        "total_ms": _ms(sum(ms)) if ms else None, "p50_ms": _ms(_percentile(ms, 0.50)),
        "p95_ms": _ms(_percentile(ms, 0.95)), "max_ms": _ms(ms[-1]) if ms else None,
    }


def _row(name: str, ms: list[float]) -> dict:
    """The row the query returns for these timed durations (rank max(1, ceiling(p * n)), ascending)."""
    ordered = sorted(ms)
    n = len(ordered)

    def rank(p: float):
        return ordered[max(1, math.ceil(p * n)) - 1] if n else None

    return {
        "tool_name": name, "calls": n + 2, "failures": 0, "timed": n, "timed_duration": sum(ordered) if n else None,
        "p50_duration": rank(0.50), "p95_duration": rank(0.95), "max_duration": ordered[-1] if n else None,
        "input_bytes": None, "input_count": 0, "output_bytes": None, "output_count": 0, "max_output_bytes": None,
    }


@pytest.mark.parametrize("ms", [
    [12.34], [5.0, 1.0], [3.0, 1.0, 2.0, 4.0], [7.0] * 4, [float(v) for v in range(1, 102)],
    [0.04, 0.06, 1000.55, 20.25, 20.25, 3.0],
])
def test_tool_totals_figures_match_the_list_based_computation(ms):
    (got,) = _tool_totals([_row("Bash", ms)])
    assert {k: got[k] for k in ("total_ms", "p50_ms", "p95_ms", "max_ms")} == _old(ms)


def test_a_tool_with_no_timed_call_has_null_figures():
    (got,) = _tool_totals([_row("Read", [])])
    assert (got["total_ms"], got["p50_ms"], got["p95_ms"], got["max_ms"]) == (None, None, None, None)
