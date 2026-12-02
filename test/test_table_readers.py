"""Every table the store defines is read by a view or by a named reader in code, or says why not.

session_thinking was written for months (about 25,000 blocks on one machine) while no view read it, so the
text it holds was shown nowhere and no test noticed. A table is read when its name, or the name of its
current view, is a table reference in a view under stores/kusto/queries, or when it is one of CODE_READERS,
whose module builds the reading KQL itself. Every other table is in UNREAD with the reason it is not read;
a new table that nothing reads fails here until it gets a reader or an entry.
"""

from __future__ import annotations

import re
from pathlib import Path

from aictl.stores.kusto.tables import TABLES
from aictl.stores.kusto.v2.queries import QUERIES_V2
from aictl.stores.kusto.views import VIEWS

ROOT = Path(__file__).resolve().parent.parent / "src" / "aictl"
QUERIES = ROOT / "stores" / "kusto" / "queries"
_STRING = re.compile(r"@?'(?:[^'\\\n]|\\.)*'|@?\"(?:[^\"\\\n]|\\.)*\"")
_COMMENT = re.compile(r"//[^\n]*")

CODE_READERS = {
    "schema_version": ("stores/kusto/schema.py", "aictl_nodes() and check_layout() read each node's layout row"),
    "OTELMetrics": ("stores/kusto/live_reader.py", "the live feed polls new metric rows"),
}

UNREAD = {
    "OTELLogs": "raw OTel log export table; dashboard reads derived session facts and runtime_events",
    "OTELPayloads": "chunked OTel payload overflow table; trimmed by maintenance",
    "workspace_file_changes": "live filesystem watcher events; available for direct KQL forensics",
    "git_head_moves": "live git HEAD reflog moves; available for direct KQL forensics",
}


def view_tables() -> dict[str, set[str]]:
    """Each Layout 15 table and the views (queries/*.kql + QUERIES_V2) that read it directly or via MV."""
    names = {**{name: name for name in TABLES}, **{mv: spec.source_table for mv, spec in VIEWS.items()}}
    found: dict[str, set[str]] = {}
    for path in sorted(QUERIES.glob("*.kql")):
        code = _STRING.sub("''", _COMMENT.sub("", path.read_text(encoding="utf-8")))
        for word in set(re.findall(r"[A-Za-z_]\w*", code)) & names.keys():
            found.setdefault(names[word], set()).add(path.stem)
    for vname, spec in QUERIES_V2.items():
        code = _STRING.sub("''", _COMMENT.sub("", spec.kql))
        for word in set(re.findall(r"[A-Za-z_]\w*", code)) & names.keys():
            found.setdefault(names[word], set()).add(f"v2:{vname}")
    return found


def test_every_table_is_read_or_says_why_not():
    read = view_tables()
    unread = sorted(set(TABLES) - read.keys() - CODE_READERS.keys() - UNREAD.keys())
    assert unread == [], f"No view or code reader reads {unread}: add a reader, or an UNREAD entry with the reason"
    # An entry for a table that is read, or that does not exist, is stale.
    assert sorted(UNREAD.keys() & read.keys()) == [], "These tables are read now: remove their UNREAD entries"
    assert sorted(CODE_READERS.keys() & read.keys()) == [], "These tables are read by a view: remove their CODE_READERS entries"
    assert sorted((UNREAD.keys() | CODE_READERS.keys()) - TABLES.keys()) == []
    assert all(reason.strip() for reason in UNREAD.values())


def test_a_code_reader_names_its_table():
    for table, (module, how) in CODE_READERS.items():
        assert how.strip()
        assert re.search(rf"\b{table}\b", (ROOT / module).read_text(encoding="utf-8")), f"{module} does not read {table}"


def test_the_thinking_text_has_a_view():
    # The defect this guard was written for.
    assert "session_thinking" not in UNREAD
    assert "thinking.blocks" in view_tables()["session_thinking"]
