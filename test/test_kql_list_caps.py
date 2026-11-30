"""A list read whole by ``exact_values`` is gathered whole by its query.

``exact_values`` refuses a list shorter than its count, because a percentile of a cut list is wrong. Three
views gathered their lists with ``make_list(..., 20000)``: a session that ran Bash 24,571 times could not open
its drawer at all ("History distribution is incomplete"), although nothing could be narrowed. Each such list is
gathered with the cap of ``tools.confirm_counts`` (1,000,000), so the check fails only for a session no tool
reaches.
"""

from __future__ import annotations

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent / "src" / "aictl"
QUERIES = ROOT / "stores" / "kusto" / "queries"
FULL = 1_000_000
_READ = re.compile(r"exact_values\(\s*\w+\s*,\s*\"(\w+)\"\s*,\s*\"(\w+)\"")
_GATHER = re.compile(r"\b(\w+)\s*=\s*make_list(?:_if)?\((.*?)\)\s*(?:,|$|\n|by\b)", re.S)


def _read_lists() -> set[tuple[str, str]]:
    return {match.groups() for path in (ROOT / "dashboard").rglob("*.py") for match in _READ.finditer(path.read_text())}


def _caps() -> dict[str, list[tuple[str, int | None]]]:
    caps: dict[str, list[tuple[str, int | None]]] = {}
    for path in QUERIES.glob("*.kql"):
        for name, args in _GATHER.findall(path.read_text()):
            last = args.rsplit(",", 1)
            cap = int(last[1]) if len(last) == 2 and last[1].strip().isdigit() else None
            caps.setdefault(name, []).append((path.name, cap))
    return caps


def test_every_list_read_whole_is_gathered_whole():
    read = _read_lists()
    assert {("durations", "timed"), ("durations", "duration_count"), ("times", "timed")} <= read
    caps = _caps()
    short = [(view, name, cap) for name, _ in read for view, cap in caps.get(name, [])
             if cap is not None and cap < FULL]
    assert not short, f"lists read by exact_values but cut below {FULL:,}: {short}"
    # Each list read whole is gathered by some view, so the rule above is not satisfied by a name that no view has.
    assert all(name in caps for name, _ in read)
