"""The stored form of an investigation: a header row, a row per section and a row per list position of a section.

Rows are written through the node's writer (never by a query of their own) under the session's project. A section's
list rows are overwritten by position, and a reader keeps the positions below the section's ``items``, so a shorter
list never shows the rest of a longer one stored before and nothing needs a tombstone.
"""

from __future__ import annotations

import json
from typing import Any

from ..stores.base import Row, Writer

# The size a section's figures may have as JSON. Lists go to investigation_items, one row each.
DATA_MAX_BYTES = 256_000
# A writer queue holds 10,000 rows of one table and drops the oldest beyond that: list rows go in chunks.
ITEM_CHUNK = 2_000


class SectionTooLarge(ValueError):
    """A section's figures outgrew DATA_MAX_BYTES: its analyzer must move rows to its list."""


def header_row(header: dict[str, Any]) -> Row:
    return {k: v for k, v in header.items() if k != "project"}


def section_row(investigation: dict[str, Any], section: dict[str, Any]) -> Row:
    size = len(json.dumps(section.get("data"), default=str))
    if size > DATA_MAX_BYTES:
        raise SectionTooLarge(f"section {section['section']} holds {size} bytes of figures, over {DATA_MAX_BYTES}")
    return {
        "investigation_id": investigation["investigation_id"],
        "session_id": investigation["session_id"],
        **{k: v for k, v in section.items() if k != "project"},
    }


def item_rows(investigation: dict[str, Any], section: str, run: int, items: list[dict[str, Any]]) -> list[Row]:
    return [
        {
            "investigation_id": investigation["investigation_id"],
            "session_id": investigation["session_id"],
            "section": section,
            "ordinal": ordinal,
            "run": run,
            "kind": item.get("kind", ""),
            "ts": item.get("ts"),
            "name": str(item.get("name", ""))[:400],
            "agent_id": item.get("agent_id", ""),
            "detail": item.get("detail", {}),
        }
        for ordinal, item in enumerate(items)
    ]


def write_header(writer: Writer, header: dict[str, Any]) -> None:
    writer.upsert("investigations", [header_row(header)])


def write_section(writer: Writer, investigation: dict[str, Any], section: dict[str, Any],
                  items: list[dict[str, Any]] | None = None) -> None:
    """Store one section, its list rows first so that a reader never sees a count ahead of its rows."""
    rows = item_rows(investigation, section["section"], section.get("run", 0), items or [])
    pace = getattr(writer, "pace", None)
    for start in range(0, len(rows), ITEM_CHUNK):
        writer.upsert("investigation_items", rows[start:start + ITEM_CHUNK])
        if callable(pace):
            pace()
    writer.upsert("investigation_sections", [section_row(investigation, section)])


def read_header(history: Any, investigation_id: str) -> dict[str, Any] | None:
    rows = history.read("investigations.list", requested_investigation=investigation_id, limit=2, page=False)
    return rows[0] if rows else None


def read_latest(history: Any, session_id: str) -> dict[str, Any] | None:
    """The newest stored investigation of a session."""
    rows = history.read("investigations.list", sid=session_id, limit=1, page=False)
    return rows[0] if rows else None


def read_sections(history: Any, investigation_id: str) -> list[dict[str, Any]]:
    return history.read("investigations.sections", requested_investigation=investigation_id)


def read_items(history: Any, investigation_id: str, section: str, count: int) -> list[dict[str, Any]]:
    """Every list row of *section*, in order; *count* is the section's ``items``."""
    rows = history.read("investigations.items", requested_investigation=investigation_id, requested_section=section)
    return [row for row in rows if int(row.get("ordinal") or 0) < count]
