"""The board ships each datapoint's unit, range aggregation and description with its build.

The units once reached the UI only through a store read of the catalog. A store that had lost
rows served 35 of 230 datapoints, and the board showed cost, shares and latencies as bare
numbers. ``ui/src/data/datapoints.gen.ts`` is generated from the catalog
(``npm run gen:contract``); this test fails when the two disagree.
"""

import json
import re
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]
CATALOG = ROOT / "src" / "aictl" / "data" / "datapoint-catalog.yaml"
GENERATED = ROOT / "src" / "aictl" / "dashboard" / "ui" / "src" / "data" / "datapoints.gen.ts"
SUMMED = {"count", "tokens", "usd"}
UNITS = SUMMED | {"percent", "ratio", "seconds", "bytes", "rate_bps"}
LINE = re.compile(r'^  "([^"]+)": \{ unit: "([a-z_]+)", aggregate: "(sum|mean)", description: ("(?:[^"\\]|\\.)*") \},$')


def _generated() -> dict:
    rows = {}
    for line in GENERATED.read_text(encoding="utf-8").splitlines():
        if match := LINE.match(line):
            rows[match[1]] = (match[2], match[3], json.loads(match[4]))
    return rows


def test_generated_units_match_the_catalog():
    catalog = yaml.safe_load(CATALOG.read_text(encoding="utf-8"))
    expected = {
        key: (entry["unit"], entry.get("aggregate") or ("sum" if entry["unit"] in SUMMED else "mean"),
              (entry.get("explanation") or "").strip())
        for key, entry in catalog.items()
    }
    assert _generated() == expected, "datapoints.gen.ts is stale: run npm run gen:contract in the UI folder"


def test_every_datapoint_has_a_known_unit_and_aggregation():
    catalog = yaml.safe_load(CATALOG.read_text(encoding="utf-8"))
    assert {key: entry.get("unit") for key, entry in catalog.items() if entry.get("unit") not in UNITS} == {}
    assert {key: entry["aggregate"] for key, entry in catalog.items()
            if entry.get("aggregate") not in (None, "sum", "mean")} == {}
    # A rate, a duration or a size is never added up over a range.
    assert [key for key, entry in catalog.items()
            if entry["unit"] not in SUMMED and entry.get("aggregate") == "sum"] == []
