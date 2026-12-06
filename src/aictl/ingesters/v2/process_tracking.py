# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""Unified process, todo, dependency, and status-transition tracking across AI coding tools.

Normalizes todo snapshots and incremental status transitions from:
- GitHub Copilot CLI ``session.db`` (``todos``, ``todo_deps``), ``sql`` mutations, and legacy ``update_todo``
- Claude Code ``TodoWrite``, ``TaskCreate``, and ``TaskUpdate``
- Codex CLI ``update_plan``
- VS Code Copilot Chat ``manage_todo_list``

Shared by both v2 ingesters (write-time enrichment into ``session_digests``, ``session_timeline``,
and ``sessions.ext["todos"]``) and the dashboard process view (read-time reconstruction for
historical sessions already stored in Kusto).
"""

from __future__ import annotations

import re
from collections import Counter
from collections.abc import Iterable, Mapping
from typing import Any

from .sink import clean_str, redact_text, valid_ts

DESCRIPTION_MAX_CHARS = 600
TITLE_MAX_CHARS = 240
MAX_TRANSITIONS = 200
MAX_ITEMS = 500
MAX_DEPS = 1000

_STATUS_MAP: dict[str, str] = {
    "done": "done",
    "completed": "done",
    "complete": "done",
    "finished": "done",
    "x": "done",
    "in_progress": "in_progress",
    "in-progress": "in_progress",
    "in progress": "in_progress",
    "active": "in_progress",
    "running": "in_progress",
    "working": "in_progress",
    "started": "in_progress",
    "blocked": "blocked",
    "stuck": "blocked",
    "waiting": "blocked",
    "failed": "blocked",
    "error": "blocked",
    "cancelled": "cancelled",
    "canceled": "cancelled",
    "skipped": "cancelled",
    "dropped": "cancelled",
    "pending": "pending",
    "not_started": "pending",
    "not-started": "pending",
    "not started": "pending",
    "todo": "pending",
    "open": "pending",
    "queued": "pending",
    "": "pending",
}

_STATUS_ICON: dict[str, str] = {
    "done": "x",
    "in_progress": "~",
    "blocked": "!",
    "cancelled": "-",
    "pending": " ",
}

_TODO_SQL_TABLES = frozenset({"todos", "todo_deps"})
_DEFAULT_TODO_COLS = ("id", "title", "description", "status", "created_at", "updated_at")
_DEFAULT_DEP_COLS = ("todo_id", "depends_on")

_INSERT_RE = re.compile(
    r"(?is)^\s*(?:insert(?:\s+or\s+\w+)?|replace)\s+into\s+"
    r"(?:[\w\"`\[\]]+\.)?[\"`\[]?(?P<table>todos|todo_deps)[\"`\]]?\s*"
    r"(?:\((?P<cols>[^)]*)\))?\s*values\s*(?P<values>.+)$"
)
_UPDATE_RE = re.compile(
    r"(?is)^\s*update(?:\s+or\s+\w+)?\s+"
    r"(?:[\w\"`\[\]]+\.)?[\"`\[]?todos[\"`\]]?\s+set\s+(?P<set>.+?)(?:\s+where\s+(?P<where>.+))?$"
)
_DELETE_RE = re.compile(
    r"(?is)^\s*delete\s+from\s+"
    r"(?:[\w\"`\[\]]+\.)?[\"`\[]?(?P<table>todos|todo_deps)[\"`\]]?"
    r"(?:\s+where\s+(?P<where>.+))?$"
)
_MD_ITEM_RE = re.compile(r"^\s*[-*+]\s*\[(?P<mark>[xX~!\s-])\]\s*(?P<text>.+?)\s*$")
_WHERE_ID_EQ_RE = re.compile(r"(?is)\bid\s*=\s*'(?P<val>(?:[^']|'')*)'")
_WHERE_ID_IN_RE = re.compile(r"(?is)\bid\s+in\s*\((?P<vals>[^)]*)\)")
_WHERE_STATUS_EQ_RE = re.compile(r"(?is)\bstatus\s*=\s*'(?P<val>(?:[^']|'')*)'")
_QUOTED_STR_RE = re.compile(r"'(?P<val>(?:[^']|'')*)'")


def normalize_todo_status(raw: Any) -> str:
    """Map tool-specific status spellings onto canonical values (pending/in_progress/done/blocked/cancelled)."""
    text = str(raw or "").strip().lower()
    return _STATUS_MAP.get(text, text or "pending")


def _clean_text(value: Any, *, keep_text: bool, max_len: int) -> str | None:
    if not keep_text:
        return None
    s = clean_str(value)
    if not s:
        return None
    return redact_text(s)[:max_len]


def _unescape_sql_str(raw: str) -> str:
    return raw.replace("''", "'")


def _split_sql_statements(sql: str) -> list[str]:
    """Split semicolon-separated SQL statements while respecting string literals and comments."""
    out: list[str] = []
    buf: list[str] = []
    i = 0
    n = len(sql)
    in_str = False
    while i < n:
        ch = sql[i]
        if in_str:
            buf.append(ch)
            if ch == "'":
                if i + 1 < n and sql[i + 1] == "'":
                    buf.append("'")
                    i += 2
                    continue
                in_str = False
            i += 1
            continue
        if ch == "'":
            in_str = True
            buf.append(ch)
            i += 1
        elif ch == "-" and i + 1 < n and sql[i + 1] == "-":
            # Line comment
            nl = sql.find("\n", i + 2)
            if nl == -1:
                break
            buf.append(" ")
            i = nl + 1
        elif ch == "/" and i + 1 < n and sql[i + 1] == "*":
            end = sql.find("*/", i + 2)
            if end == -1:
                break
            buf.append(" ")
            i = end + 2
        elif ch == ";":
            stmt = "".join(buf).strip()
            if stmt:
                out.append(stmt)
            buf = []
            i += 1
        else:
            buf.append(ch)
            i += 1
    tail = "".join(buf).strip()
    if tail:
        out.append(tail)
    return out


def _parse_sql_tuples(values_sql: str) -> list[list[str | None]]:
    """Parse ``('a', 'b'), ('c', 'd')`` into lists of decoded scalar values."""
    tuples: list[list[str | None]] = []
    i = 0
    n = len(values_sql)
    while i < n:
        # Advance to next '('
        while i < n and values_sql[i] != "(":
            if values_sql[i] == "'":
                i += 1
                while i < n:
                    if values_sql[i] == "'":
                        if i + 1 < n and values_sql[i + 1] == "'":
                            i += 2
                            continue
                        i += 1
                        break
                    i += 1
                continue
            i += 1
        if i >= n:
            break
        i += 1  # consume '('
        fields: list[str | None] = []
        buf: list[str] = []
        in_str = False
        was_str = False
        depth = 0
        while i < n:
            ch = values_sql[i]
            if in_str:
                if ch == "'":
                    if i + 1 < n and values_sql[i + 1] == "'":
                        buf.append("'")
                        i += 2
                        continue
                    in_str = False
                    i += 1
                    continue
                buf.append(ch)
                i += 1
                continue
            if ch == "'":
                in_str = True
                was_str = True
                i += 1
            elif ch == "(":
                depth += 1
                buf.append(ch)
                i += 1
            elif ch == ")":
                if depth == 0:
                    fields.append(_finalize_sql_val("".join(buf), was_str))
                    i += 1
                    break
                depth -= 1
                buf.append(ch)
                i += 1
            elif ch == "," and depth == 0:
                fields.append(_finalize_sql_val("".join(buf), was_str))
                buf = []
                was_str = False
                i += 1
            else:
                buf.append(ch)
                i += 1
        if fields:
            tuples.append(fields)
    return tuples


def _finalize_sql_val(raw: str, was_str: bool) -> str | None:
    if was_str:
        return raw
    stripped = raw.strip()
    if not stripped or stripped.upper() == "NULL":
        return None
    return stripped


def _parse_sql_assignments(set_clause: str) -> dict[str, str | None]:
    """Parse ``status = 'done', title = 'foo'`` in an UPDATE SET clause."""
    out: dict[str, str | None] = {}
    i = 0
    n = len(set_clause)
    parts: list[str] = []
    buf: list[str] = []
    in_str = False
    depth = 0
    while i < n:
        ch = set_clause[i]
        if in_str:
            buf.append(ch)
            if ch == "'":
                if i + 1 < n and set_clause[i + 1] == "'":
                    buf.append("'")
                    i += 2
                    continue
                in_str = False
            i += 1
            continue
        if ch == "'":
            in_str = True
            buf.append(ch)
        elif ch == "(":
            depth += 1
            buf.append(ch)
        elif ch == ")":
            depth = max(0, depth - 1)
            buf.append(ch)
        elif ch == "," and depth == 0:
            parts.append("".join(buf))
            buf = []
        else:
            buf.append(ch)
        i += 1
    if buf:
        parts.append("".join(buf))
    for part in parts:
        key, sep, val = part.partition("=")
        if not sep:
            continue
        col = key.strip().strip("\"`[]").lower()
        val_s = val.strip()
        if val_s.startswith("'"):
            inner = val_s[1:-1] if (len(val_s) >= 2 and val_s.endswith("'")) else val_s[1:]
            out[col] = _unescape_sql_str(inner)
        elif val_s.upper() == "NULL":
            out[col] = None
        else:
            out[col] = val_s
    return out


def _extract_where_ids(where: str | None) -> list[str]:
    if not where:
        return []
    ids: list[str] = []
    for m in _WHERE_ID_IN_RE.finditer(where):
        for sm in _QUOTED_STR_RE.finditer(m.group("vals")):
            val = _unescape_sql_str(sm.group("val")).strip()
            if val and val not in ids:
                ids.append(val)
    for m in _WHERE_ID_EQ_RE.finditer(where):
        val = _unescape_sql_str(m.group("val")).strip()
        if val and val not in ids:
            ids.append(val)
    return ids


def parse_sql_todo_call(query: str | None, *, keep_text: bool = True) -> dict[str, Any] | None:
    """Parse a Copilot CLI ``sql`` call that mutates ``todos`` or ``todo_deps``.

    Returns ``None`` for read-only SELECT queries or statements touching other tables.
    """
    if not query or not isinstance(query, str):
        return None
    low = query.lower()
    if "todos" not in low and "todo_deps" not in low:
        return None

    added: list[dict[str, Any]] = []
    updated: list[dict[str, Any]] = []
    deleted_ids: list[str] = []
    deps_added: list[tuple[str, str]] = []
    deps_deleted = False
    touched_ops: list[str] = []

    for stmt in _split_sql_statements(query):
        # Strip ON CONFLICT ... trailing clause from INSERT if present
        stmt_clean = re.sub(r"(?is)\s+on\s+conflict\b.*$", "", stmt).strip()
        if m := _INSERT_RE.match(stmt_clean):
            tbl = m.group("table").lower()
            cols_raw = m.group("cols")
            if cols_raw:
                cols = [c.strip().strip("\"`[]").lower() for c in cols_raw.split(",") if c.strip()]
            else:
                cols = list(_DEFAULT_TODO_COLS if tbl == "todos" else _DEFAULT_DEP_COLS)
            tuples = _parse_sql_tuples(m.group("values"))
            if tbl == "todos":
                touched_ops.append("insert")
                for row in tuples:
                    rec = {cols[idx]: row[idx] for idx in range(min(len(cols), len(row)))}
                    tid = clean_str(rec.get("id"))
                    if not tid:
                        continue
                    item: dict[str, Any] = {
                        "id": tid,
                        "title": _clean_text(rec.get("title"), keep_text=keep_text, max_len=TITLE_MAX_CHARS) or tid,
                        "status": normalize_todo_status(rec.get("status")),
                    }
                    if desc := _clean_text(rec.get("description"), keep_text=keep_text, max_len=DESCRIPTION_MAX_CHARS):
                        item["description"] = desc
                    added.append(item)
            elif tbl == "todo_deps":
                touched_ops.append("deps")
                for row in tuples:
                    rec = {cols[idx]: row[idx] for idx in range(min(len(cols), len(row)))}
                    a = clean_str(rec.get("todo_id"))
                    b = clean_str(rec.get("depends_on"))
                    if a and b:
                        deps_added.append((a, b))
        elif m := _UPDATE_RE.match(stmt):
            touched_ops.append("update")
            assigns = _parse_sql_assignments(m.group("set"))
            where = m.group("where")
            ids = _extract_where_ids(where)
            where_status = None
            if not ids and where:
                if sm := _WHERE_STATUS_EQ_RE.search(where):
                    where_status = normalize_todo_status(_unescape_sql_str(sm.group("val")))
            status_val = normalize_todo_status(assigns["status"]) if "status" in assigns else None
            title_val = _clean_text(assigns.get("title"), keep_text=keep_text, max_len=TITLE_MAX_CHARS) if "title" in assigns else None
            desc_val = _clean_text(assigns.get("description"), keep_text=keep_text, max_len=DESCRIPTION_MAX_CHARS) if "description" in assigns else None
            if ids:
                for tid in ids:
                    upd: dict[str, Any] = {"id": tid}
                    if status_val is not None:
                        upd["status"] = status_val
                    if title_val is not None:
                        upd["title"] = title_val
                    if desc_val is not None:
                        upd["description"] = desc_val
                    updated.append(upd)
            elif status_val is not None or title_val is not None or desc_val is not None:
                upd = {"id": "*", "where_status": where_status}
                if status_val is not None:
                    upd["status"] = status_val
                if title_val is not None:
                    upd["title"] = title_val
                if desc_val is not None:
                    upd["description"] = desc_val
                updated.append(upd)
        elif m := _DELETE_RE.match(stmt):
            tbl = m.group("table").lower()
            if tbl == "todos":
                touched_ops.append("delete")
                ids = _extract_where_ids(m.group("where"))
                deleted_ids.extend(ids or ["*"])
            elif tbl == "todo_deps":
                touched_ops.append("deps")
                deps_deleted = True

    if not touched_ops:
        return None

    distinct_ops = list(dict.fromkeys(touched_ops))
    op = distinct_ops[0] if len(distinct_ops) == 1 else "mixed"
    todo_ids = list(dict.fromkeys(
        [a["id"] for a in added]
        + [u["id"] for u in updated if u.get("id") and u["id"] != "*"]
        + [d for d in deleted_ids if d != "*"]
    ))
    statuses = list(dict.fromkeys(
        [u["status"] for u in updated if u.get("status")]
        + ([a["status"] for a in added if a.get("status")] if not updated else [])
    ))
    primary_status = statuses[0] if len(statuses) == 1 else (statuses[-1] if statuses else None)
    summary = _summarize_mutation(added=added, updated=updated, deleted_ids=deleted_ids, deps_added=deps_added, deps_deleted=deps_deleted)
    return {
        "source": "sql",
        "op": op,
        "added": added,
        "updated": updated,
        "deleted_ids": deleted_ids,
        "deps_added": [[a, b] for a, b in deps_added],
        "deps_deleted": deps_deleted,
        "todo_ids": todo_ids,
        "status": primary_status,
        "summary": summary,
    }


def _summarize_mutation(
    *,
    added: list[dict[str, Any]],
    updated: list[dict[str, Any]],
    deleted_ids: list[str],
    deps_added: list[tuple[str, str]],
    deps_deleted: bool,
) -> str:
    parts: list[str] = []
    if added:
        n = len(added)
        parts.append(f"+{n} {'todo' if n == 1 else 'todos'}")
    if updated:
        by_st: dict[str, list[str]] = {}
        for u in updated:
            st = str(u.get("status") or "updated")
            by_st.setdefault(st, []).append(str(u.get("id") or "*"))
        for st, ids in by_st.items():
            if len(ids) == 1 and ids[0] != "*":
                parts.append(f"{ids[0]} -> {st}")
            elif ids == ["*"]:
                parts.append(f"todos -> {st}")
            else:
                parts.append(f"{len(ids)} todos -> {st}")
    if deps_added:
        n = len(deps_added)
        parts.append(f"+{n} {'dep' if n == 1 else 'deps'}")
    if deleted_ids:
        if "*" in deleted_ids:
            parts.append("cleared todos")
        else:
            n = len(deleted_ids)
            parts.append(f"-{n} {'todo' if n == 1 else 'todos'}")
    elif deps_deleted and not parts:
        parts.append("updated deps")
    return ", ".join(parts) or "Updated todos"


def parse_markdown_todo_list(text: str, *, keep_text: bool = True) -> list[dict[str, Any]]:
    """Parse markdown checkbox todo lists (Copilot ``update_todo``)."""
    items: list[dict[str, Any]] = []
    for idx, line in enumerate(text.splitlines()):
        m = _MD_ITEM_RE.match(line)
        if not m:
            continue
        mark = m.group("mark").strip().lower()
        body = m.group("text").strip()
        if mark == "x":
            status = "done"
        elif mark == "~":
            status = "in_progress"
        elif mark == "!":
            status = "blocked"
        elif mark == "-":
            status = "cancelled"
        else:
            status = "blocked" if re.match(r"(?i)^blocked\s*[:\-]", body) else "pending"
        title = _clean_text(body, keep_text=keep_text, max_len=TITLE_MAX_CHARS) or f"item-{idx + 1}"
        items.append({"id": f"md-{idx + 1}", "title": title, "status": status})
    return items


def parse_tool_todo_call(
    tool_name: str | None,
    args: Mapping[str, Any] | None,
    *,
    keep_text: bool = True,
) -> dict[str, Any] | None:
    """Parse a todo/plan tool call from Copilot, Claude Code, Codex, or VS Code."""
    if not tool_name or not isinstance(args, Mapping):
        return None
    lname = tool_name.strip().lower()

    if lname == "sql":
        return parse_sql_todo_call(args.get("query") if isinstance(args.get("query"), str) else None, keep_text=keep_text)

    if lname == "update_todo":
        raw = args.get("todos")
        if not isinstance(raw, str) or not raw.strip():
            return None
        items = parse_markdown_todo_list(raw, keep_text=keep_text)
        if not items:
            return None
        done = sum(1 for it in items if it["status"] == "done")
        blocked = sum(1 for it in items if it["status"] == "blocked")
        summary = f"Checklist {done}/{len(items)} done" + (f" · {blocked} blocked" if blocked else "")
        return {"source": "update_todo", "op": "snapshot", "items": items, "summary": summary, "todo_ids": [i["id"] for i in items]}

    if lname == "todowrite":
        raw_list = args.get("todos")
        if not isinstance(raw_list, list):
            return None
        items = []
        for idx, entry in enumerate(raw_list):
            if not isinstance(entry, Mapping):
                continue
            tid = clean_str(entry.get("id")) or f"todo-{idx + 1}"
            title = _clean_text(entry.get("content") or entry.get("title") or entry.get("subject"), keep_text=keep_text, max_len=TITLE_MAX_CHARS) or tid
            st = normalize_todo_status(entry.get("status"))
            item: dict[str, Any] = {"id": tid, "title": title, "status": st}
            if desc := _clean_text(entry.get("description") or entry.get("activeForm"), keep_text=keep_text, max_len=DESCRIPTION_MAX_CHARS):
                if desc != title:
                    item["description"] = desc
            items.append(item)
        done = sum(1 for it in items if it["status"] == "done")
        active = next((it["title"] for it in items if it["status"] == "in_progress"), None)
        summary = f"Todos {done}/{len(items)} done" + (f" · {active[:80]}" if active else "")
        return {"source": "TodoWrite", "op": "snapshot", "items": items, "summary": summary, "todo_ids": [i["id"] for i in items]}

    if lname == "taskcreate":
        subj = _clean_text(args.get("subject") or args.get("title"), keep_text=keep_text, max_len=TITLE_MAX_CHARS)
        if not subj:
            return None
        tid = clean_str(args.get("taskId") or args.get("id")) or f"task-{abs(hash(subj)) % 100000}"
        item = {"id": tid, "title": subj, "status": normalize_todo_status(args.get("status") or "pending")}
        if desc := _clean_text(args.get("description"), keep_text=keep_text, max_len=DESCRIPTION_MAX_CHARS):
            item["description"] = desc
        return {
            "source": "TaskCreate",
            "op": "insert",
            "added": [item],
            "updated": [],
            "deleted_ids": [],
            "deps_added": [],
            "deps_deleted": False,
            "todo_ids": [tid],
            "status": item["status"],
            "summary": f"+1 task: {subj[:90]}",
        }

    if lname == "taskupdate":
        tid = clean_str(args.get("taskId") or args.get("id"))
        if not tid:
            return None
        upd: dict[str, Any] = {"id": tid}
        if args.get("status") is not None:
            upd["status"] = normalize_todo_status(args.get("status"))
        if args.get("subject") is not None:
            upd["title"] = _clean_text(args.get("subject"), keep_text=keep_text, max_len=TITLE_MAX_CHARS)
        if args.get("description") is not None:
            upd["description"] = _clean_text(args.get("description"), keep_text=keep_text, max_len=DESCRIPTION_MAX_CHARS)
        deps_added: list[tuple[str, str]] = []
        blocked_by = args.get("addBlockedBy")
        if isinstance(blocked_by, list):
            for dep in blocked_by:
                if dep_id := clean_str(dep):
                    deps_added.append((tid, dep_id))
        blocks = args.get("addBlocks")
        if isinstance(blocks, list):
            for downstream in blocks:
                if ds_id := clean_str(downstream):
                    deps_added.append((ds_id, tid))
        st_label = upd.get("status") or "updated"
        return {
            "source": "TaskUpdate",
            "op": "update",
            "added": [],
            "updated": [upd],
            "deleted_ids": [],
            "deps_added": [[a, b] for a, b in deps_added],
            "deps_deleted": False,
            "todo_ids": [tid],
            "status": upd.get("status"),
            "summary": f"Task {tid} -> {st_label}",
        }

    if lname == "update_plan":
        raw_plan = args.get("plan")
        if not isinstance(raw_plan, list):
            return None
        items = []
        for idx, entry in enumerate(raw_plan):
            if not isinstance(entry, Mapping):
                continue
            step = _clean_text(entry.get("step") or entry.get("title"), keep_text=keep_text, max_len=TITLE_MAX_CHARS)
            if not step:
                continue
            items.append({
                "id": f"step-{idx + 1}",
                "title": step,
                "status": normalize_todo_status(entry.get("status")),
            })
        done = sum(1 for it in items if it["status"] == "done")
        active = next((it["title"] for it in items if it["status"] == "in_progress"), None)
        summary = f"Plan {done}/{len(items)} done" + (f" · {active[:80]}" if active else "")
        return {"source": "update_plan", "op": "snapshot", "items": items, "summary": summary, "todo_ids": [i["id"] for i in items]}

    if lname == "manage_todo_list":
        raw_list = args.get("todoList")
        if not isinstance(raw_list, list):
            return None
        items = []
        for idx, entry in enumerate(raw_list):
            if not isinstance(entry, Mapping):
                continue
            tid = clean_str(entry.get("id")) or f"todo-{idx + 1}"
            title = _clean_text(entry.get("title") or entry.get("content"), keep_text=keep_text, max_len=TITLE_MAX_CHARS) or tid
            item = {"id": tid, "title": title, "status": normalize_todo_status(entry.get("status"))}
            if desc := _clean_text(entry.get("description"), keep_text=keep_text, max_len=DESCRIPTION_MAX_CHARS):
                item["description"] = desc
            items.append(item)
        done = sum(1 for it in items if it["status"] == "done")
        summary = f"Todos {done}/{len(items)} done"
        return {"source": "manage_todo_list", "op": "snapshot", "items": items, "summary": summary, "todo_ids": [i["id"] for i in items]}

    return None


def summarize_todo_items(items: Iterable[Mapping[str, Any]]) -> dict[str, Any]:
    """Compute canonical status counts and active/blocked highlights from todo items."""
    counts: Counter[str] = Counter()
    current: list[dict[str, str]] = []
    blocked_items: list[dict[str, str]] = []
    total = 0
    for item in items:
        total += 1
        st = normalize_todo_status(item.get("status"))
        counts[st] += 1
        tid = str(item.get("id") or "")
        title = str(item.get("title") or tid)
        if st == "in_progress":
            current.append({"id": tid, "title": title})
        elif st == "blocked":
            entry = {"id": tid, "title": title}
            if desc := clean_str(item.get("description")):
                entry["description"] = desc[:240]
            blocked_items.append(entry)
    return {
        "total": total,
        "completed": counts.get("done", 0),
        "in_progress": counts.get("in_progress", 0),
        "pending": counts.get("pending", 0),
        "blocked": counts.get("blocked", 0),
        "cancelled": counts.get("cancelled", 0),
        "by_status": dict(counts),
        "current": current[:10],
        "blocked_items": blocked_items[:10],
    }


def format_todo_preview(items: Iterable[Mapping[str, Any]], *, max_chars: int = 500) -> str:
    """Compact status-first markdown preview: in_progress and blocked first, then pending and done."""
    priority = {"in_progress": 0, "blocked": 1, "pending": 2, "done": 3, "cancelled": 4}
    ordered = sorted(items, key=lambda it: priority.get(normalize_todo_status(it.get("status")), 5))
    lines: list[str] = []
    for it in ordered:
        st = normalize_todo_status(it.get("status"))
        icon = _STATUS_ICON.get(st, " ")
        title = str(it.get("title") or it.get("id") or "").strip()
        if title:
            lines.append(f"[{icon}] {title}")
    text = "\n".join(lines)
    return text[:max_chars] if text else ""


class TodoProcessTracker:
    """Accumulates todo snapshots, SQL/tool mutations, dependencies, and status timings for one session."""

    def __init__(self) -> None:
        self.items: dict[str, dict[str, Any]] = {}
        self.order: list[str] = []
        self.deps: set[tuple[str, str]] = set()
        self.transitions: list[dict[str, Any]] = []
        self.started_at_by_id: dict[str, float] = {}
        self.completed_at_by_id: dict[str, float] = {}
        self.source: str = ""
        self.last_ts: float | None = None

    @property
    def has_data(self) -> bool:
        return bool(self.items or self.transitions)

    def _upsert_item(self, item: Mapping[str, Any], ts: float | None) -> None:
        tid = clean_str(item.get("id"))
        if not tid:
            return
        st = normalize_todo_status(item.get("status"))
        existing = self.items.get(tid)
        if existing is None:
            if len(self.items) >= MAX_ITEMS:
                return
            self.order.append(tid)
            existing = {"id": tid, "title": str(item.get("title") or tid), "status": st}
            if ts is not None:
                existing["created_at"] = ts
            self.items[tid] = existing
        else:
            if item.get("title"):
                existing["title"] = str(item["title"])
            existing["status"] = st
        if item.get("description"):
            existing["description"] = str(item["description"])
        if item.get("created_at") is not None:
            existing["created_at"] = item["created_at"]
        if item.get("updated_at") is not None:
            existing["updated_at"] = item["updated_at"]
        elif ts is not None:
            existing["updated_at"] = ts
        if ts is not None:
            if st == "in_progress" and tid not in self.started_at_by_id:
                self.started_at_by_id[tid] = ts
            elif st == "done" and tid not in self.completed_at_by_id:
                self.completed_at_by_id[tid] = ts

    def record_tool_call(
        self,
        tool_name: str | None,
        args: Mapping[str, Any] | None,
        *,
        ts: float | None,
        tool_call_id: str | None = None,
        agent_id: str | None = None,
        turn_index: int | None = None,
        keep_text: bool = True,
    ) -> dict[str, Any] | None:
        parsed = parse_tool_todo_call(tool_name, args, keep_text=keep_text)
        if parsed is None:
            return None
        if ts is not None:
            self.last_ts = max(self.last_ts, ts) if self.last_ts is not None else ts
        if not self.source:
            self.source = str(parsed.get("source") or tool_name or "")

        op = parsed["op"]
        if op == "snapshot":
            new_items = parsed.get("items") or []
            new_ids = {str(it["id"]) for it in new_items if it.get("id")}
            # Replace list for whole-list tools (TodoWrite / update_plan / update_todo / manage_todo_list)
            for old_id in list(self.items):
                if old_id not in new_ids:
                    del self.items[old_id]
            self.order = [tid for tid in self.order if tid in new_ids]
            for it in new_items:
                self._upsert_item(it, ts)
        else:
            for it in parsed.get("added") or ():
                self._upsert_item(it, ts)
            for upd in parsed.get("updated") or ():
                uid = upd.get("id")
                targets = (
                    [
                        tid for tid, cur in self.items.items()
                        if not upd.get("where_status") or cur.get("status") == upd.get("where_status")
                    ]
                    if uid == "*"
                    else ([uid] if uid else [])
                )
                for tid in targets:
                    if tid in self.items:
                        merged = {**self.items[tid]}
                        if upd.get("status") is not None:
                            merged["status"] = upd["status"]
                        if upd.get("title") is not None:
                            merged["title"] = upd["title"]
                        if upd.get("description") is not None:
                            merged["description"] = upd["description"]
                        self._upsert_item(merged, ts)
                    elif upd.get("status") is not None:
                        self._upsert_item({"id": tid, "title": upd.get("title") or tid, "status": upd["status"], "description": upd.get("description")}, ts)
            for did in parsed.get("deleted_ids") or ():
                if did == "*":
                    self.items.clear()
                    self.order.clear()
                else:
                    self.items.pop(did, None)
                    self.order = [tid for tid in self.order if tid != did]
            for pair in parsed.get("deps_added") or ():
                if len(pair) == 2 and len(self.deps) < MAX_DEPS:
                    self.deps.add((str(pair[0]), str(pair[1])))

        counts = summarize_todo_items(self.items.values())
        entry = {
            "ts": ts,
            "source": parsed["source"],
            "op": op,
            "summary": parsed["summary"],
            "status": parsed.get("status"),
            "todo_ids": (parsed.get("todo_ids") or [])[:20],
            "tool_call_id": tool_call_id or None,
            "agent_id": agent_id or None,
            "turn_index": turn_index,
            "counts": {
                "total": counts["total"],
                "done": counts["completed"],
                "in_progress": counts["in_progress"],
                "blocked": counts["blocked"],
                "pending": counts["pending"],
            },
        }
        self.transitions.append(entry)
        if len(self.transitions) > MAX_TRANSITIONS:
            self.transitions = self.transitions[-MAX_TRANSITIONS:]
        return entry

    def merge_sqlite_snapshot(
        self,
        rows: Iterable[tuple[Any, ...]],
        deps: Iterable[tuple[str, str]],
        *,
        keep_text: bool = True,
    ) -> None:
        """Overlay authoritative ``session.db`` rows while preserving SQL-derived timings and transitions."""
        prev = dict(self.items)
        self.items.clear()
        self.order.clear()
        self.source = "session.db"
        for r in rows:
            tid = str(r[0])
            if not tid or len(self.items) >= MAX_ITEMS:
                continue
            title = _clean_text(r[1], keep_text=keep_text, max_len=TITLE_MAX_CHARS) or tid
            desc = _clean_text(r[2], keep_text=keep_text, max_len=DESCRIPTION_MAX_CHARS)
            if not desc and keep_text and tid in prev and prev[tid].get("description"):
                desc = str(prev[tid]["description"])
            st = normalize_todo_status(r[3])
            item: dict[str, Any] = {
                "id": tid,
                "title": title,
                "status": st,
                "created_at": r[4],
                "updated_at": r[5],
            }
            if desc:
                item["description"] = desc
            self.items[tid] = item
            self.order.append(tid)
        self.deps = {(str(a), str(b)) for a, b in list(deps)[:MAX_DEPS] if a and b}

    def build_digest_payload(self, *, keep_text: bool = True) -> dict[str, Any]:
        """Build the canonical ``session_digests.structured`` dictionary for ``kind == 'todos'``."""
        enriched_items: list[dict[str, Any]] = []
        for tid in self.order:
            raw = self.items.get(tid)
            if raw is None:
                continue
            item = dict(raw)
            if not keep_text:
                item.pop("description", None)
            started = self.started_at_by_id.get(tid)
            completed = self.completed_at_by_id.get(tid)
            if started is not None:
                item["started_at"] = started
            if completed is not None:
                item["completed_at"] = completed
            elif item.get("status") == "done":
                upd_ts = valid_ts(item.get("updated_at"))
                if upd_ts is not None:
                    completed = upd_ts
                    item["completed_at"] = completed
            if started is not None and completed is not None and completed >= started:
                item["active_ms"] = round((completed - started) * 1000.0, 1)
            enriched_items.append(item)

        summary = summarize_todo_items(enriched_items)
        return {
            **summary,
            "source": self.source or "todos",
            "items": enriched_items,
            "deps": [[a, b] for a, b in sorted(self.deps)],
            "transitions": self.transitions[-MAX_TRANSITIONS:],
        }

    def build_session_ext(self) -> dict[str, Any] | None:
        """Compact summary stored in ``sessions.ext["todos"]`` for fast list/header rendering."""
        if not self.items:
            return None
        s = summarize_todo_items(self.items.values())
        return {
            "source": self.source or "todos",
            "in_progress": s["in_progress"],
            "pending": s["pending"],
            "blocked": s["blocked"],
            "cancelled": s["cancelled"],
            "current_title": s["current"][0]["title"] if s["current"] else None,
            "blocked_title": s["blocked_items"][0]["title"] if s["blocked_items"] else None,
            "has_deps": bool(self.deps),
            "transitions": len(self.transitions),
        }

    def emit_digest(
        self,
        sink: Any,
        *,
        session_id: str,
        tool: str,
        ts: float,
    ) -> tuple[int, int] | None:
        """Emit canonical ``session_digests (kind='todos', seq=0)`` and return ``(total, completed)``."""
        if not self.items:
            return None
        payload = self.build_digest_payload(keep_text=sink.keep_text)
        total = int(payload["total"])
        completed = int(payload["completed"])
        preview = format_todo_preview(payload["items"]) if sink.keep_text else None
        sink.emit("session_digests", {
            "session_id": session_id,
            "agent_id": "",
            "kind": "todos",
            "seq": 0,
            "ts": ts,
            "tool": tool,
            "title": f"Todos ({completed}/{total} done)",
            "preview": preview or None,
            "structured": payload,
        })
        return total, completed
