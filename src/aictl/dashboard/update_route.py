"""POST /api/board/update: write a fleet update request on this node (remote_update.py).

The request names the head of origin's branch this checkout tracks, read after a ``git fetch``, and the nodes
(none: every node). With ``dry_run`` the route only says what it would name, for the confirm. A request
needs ``commit``, the one the dry run named: it is written only while origin's head is still that commit, so the
request is what the user confirmed.
"""

from __future__ import annotations

import os
import subprocess
import uuid
from pathlib import Path
from typing import Any

from ..remote_update import TABLE

MAX_TARGETS = 200


class UpdateRequestError(Exception):
    def __init__(self, message: str, status: int = 409) -> None:
        super().__init__(message)
        self.status = status


def _writer(store: Any) -> Any:
    writer = getattr(getattr(store, "history_store", None), "writer", None)
    return writer if writer is not None and getattr(writer, "node_id", None) else None


def _root() -> Path | None:
    from ..build_info import source_root

    root = source_root()
    return root if root is not None and (root / ".git").exists() else None


def can_request(store: Any) -> bool:
    return _writer(store) is not None and _root() is not None


def _git(root: Path, *args: str) -> str:
    from ..platforms import run_bounded

    try:
        done = run_bounded(["git", "-C", str(root), *args], capture_output=True, text=True, timeout=120,
                           env={**os.environ, "GIT_TERMINAL_PROMPT": "0"})
    except (OSError, subprocess.SubprocessError) as exc:
        raise UpdateRequestError(f"git {args[0]} failed: {exc}", 503) from exc
    if done.returncode != 0:
        raise UpdateRequestError(f"git {args[0]} failed: {(done.stderr or done.stdout).strip()[:300]}", 503)
    return done.stdout.strip()


def target_of(root: Path) -> dict:
    """origin's head of the branch this checkout tracks, after a fetch."""
    _git(root, "fetch", "--quiet")
    upstream = _git(root, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}")
    sha, when, subject = _git(root, "log", "-1", "--format=%H%x00%ct%x00%s", upstream).split("\x00", 2)
    branch = upstream.split("/", 1)[1] if "/" in upstream else upstream
    return {"target_commit": sha, "branch": branch, "upstream": upstream, "commit_time": float(when), "subject": subject}


def _targets(value: Any) -> list[str]:
    from ..stores import normalize_node_id

    if value in (None, "", []):
        return []
    if not isinstance(value, list) or len(value) > MAX_TARGETS or not all(isinstance(v, str) and v.strip() for v in value):
        raise UpdateRequestError("nodes must be a list of node ids", 400)
    try:
        return sorted({normalize_node_id(v) for v in value})
    except ValueError as exc:
        raise UpdateRequestError(str(exc), 400) from exc


def request_update(store: Any, data: dict, *, now: float, local_status=None, target=target_of) -> tuple[int, dict]:
    try:
        writer, root = _writer(store), _root()
        if writer is None:
            raise UpdateRequestError("This node writes to no shared store, so other nodes cannot see a request.")
        if root is None:
            raise UpdateRequestError("This node does not run aictl from a git checkout.")
        nodes = _targets(data.get("nodes"))
        confirmed = data.get("commit")
        if not data.get("dry_run") and not (isinstance(confirmed, str) and confirmed):
            raise UpdateRequestError("commit is required: ask with dry_run first and send the commit it names", 400)
        preview = {**target(root), "nodes": nodes, "requested_by": writer.node_id}
        if data.get("dry_run"):
            return 200, preview
        if confirmed != preview["target_commit"]:
            raise UpdateRequestError(f"origin's {preview['branch']} moved to {preview['target_commit'][:9]} since the "
                                     "confirm: confirm again.")
        request_id = uuid.uuid4().hex[:16]
        writer.upsert(TABLE, [{
            "project": "", "request_id": request_id, "kind": "request", "target_commit": preview["target_commit"],
            "branch": preview["branch"], "requested_by": writer.node_id, "requested_at": now, "targets": nodes,
            "status": "requested", "commit_before": "", "commit_after": "", "message": preview["subject"][:300],
            "ts": now,
        }])
        flush = getattr(writer, "flush", None)
        if callable(flush):
            flush()
        return 200, {"request_id": request_id, "requested_at": now, **preview}
    except UpdateRequestError as exc:
        return exc.status, {"error": str(exc)}
