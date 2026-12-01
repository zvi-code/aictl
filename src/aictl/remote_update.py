# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""Fleet updates: a node takes an update request from the store and runs ``aictl update`` on itself.

A user asks on one node (the Nodes view, or ``aictl update --fleet``): that node writes a ``request`` row to
``update_requests`` naming a commit, the head of origin's branch after a fetch, and the nodes (none: every node).

Every daemon, dashboard and ``--headless`` alike, runs an :class:`UpdatePoller`. About every
``POLL_S`` seconds it reads the oldest request after the last one it handled (``update.poll``: one row at most).
For a request that targets it, the node:

1. remembers the request as handled before it does anything else, so it handles each request once;
2. writes its ``result`` row as ``seen``, or ``refused`` when remote update is off on it;
3. fetches and checks (:func:`check_target`): no local changes, the commit on the branch it tracks, a
   fast-forward from what it runs. A refusal is its result; a node that already runs the commit is ``updated``;
4. writes ``updating`` and a pending file, and starts ``aictl update --to <commit> --request <id>`` in a
   process of its own (no window on Windows), which fast-forwards, installs what changed, restarts the daemon
   and records the outcome in the pending file. A failed restart goes back to the commit before.
5. The daemon that starts next, new or old, reports the outcome from the pending file: ``updated`` or ``failed``.

The poll's own state (on or off, when it last read the store, its last error, the last request) is part of
the node's status record, so the Nodes view shows a node whose poll stopped as a problem.
"""

from __future__ import annotations

import json
import logging
import os
import subprocess
import threading
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

log = logging.getLogger(__name__)

TABLE = "update_requests"
POLL_VIEW = "update.poll"
STATUS_VIEW = "update.status"
POLL_S = 60.0
# While an update this node started has not reported, the pending file is read this often.
PENDING_POLL_S = 3.0
# A new node, or one without a state file, takes requests of the last day: not every request ever made.
FIRST_LOOKBACK_S = 86_400.0
# An update process that has not reported after this long is reported as failed.
PENDING_TIMEOUT_S = 900.0
# A poll older than this (three missed polls) is a health problem in the Nodes view.
POLL_STALE_S = 3 * POLL_S + 30
STATUSES = ("seen", "updating", "updated", "failed", "refused")
OFF_MESSAGE = "remote update is off on this node (serve --no-remote-update or [serve] remote_update = false)"


def enabled() -> bool:
    from .platforms import REMOTE_UPDATE_ENV, load_config

    value = os.environ.get(REMOTE_UPDATE_ENV)
    if value is not None and value != "":
        return value not in ("0", "false", "no", "off")
    return bool(load_config().serve_remote_update)


def _state_dir() -> Path:
    from .platforms import config_dir

    return config_dir()


def pending_path(state_dir: Path | None = None) -> Path:
    return (state_dir or _state_dir()) / "update-pending.json"


def log_path(state_dir: Path | None = None) -> Path:
    return (state_dir or _state_dir()) / "update.log"


def _read_json(path: Path) -> dict | None:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return value if isinstance(value, dict) else None


def _write_json(path: Path, value: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(value), encoding="utf-8")
    os.replace(tmp, path)


def write_outcome(status: str, message: str, *, state_dir: Path | None = None) -> None:
    """The update process's result, for the daemon that starts next to report."""
    path = pending_path(state_dir)
    pending = _read_json(path) or {}
    _write_json(path, {**pending, "outcome": {"status": status, "message": message, "at": time.time()}})


# ─── the checks ─────────────────────────────────────────────────────────────


def _git(root: Path, *args: str, timeout: float = 120) -> subprocess.CompletedProcess:
    from .platforms import run_bounded

    return run_bounded(["git", "-C", str(root), *args], capture_output=True, text=True, timeout=timeout,
                       env={**os.environ, "GIT_TERMINAL_PROMPT": "0"})


def check_target(root: Path | None, target: str, branch: str = "", *, fetch: bool = True) -> tuple[str, str]:
    """Whether this checkout may go to *target*: ("ok", ""), ("current", why) or ("refused", why).

    Refused unless, after a fetch, the tree has no local changes to tracked files, it tracks origin's *branch*
    (when given), *target* is on that branch and a fast-forward from HEAD. "current": HEAD already holds it.
    """
    if root is None or not (root / ".git").exists():
        return "refused", "this node does not run aictl from a git checkout"
    try:
        if fetch:
            done = _git(root, "fetch", "--quiet")
            if done.returncode != 0:
                return "refused", "git fetch failed: " + (done.stderr or done.stdout).strip()[:300]
        edits = _git(root, "status", "--porcelain", "--untracked-files=no").stdout.splitlines()
        if edits:
            names = ", ".join(line[3:] for line in edits[:5]) + (", ..." if len(edits) > 5 else "")
            return "refused", f"local changes to tracked files: {names}"
        upstream = _git(root, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}").stdout.strip()
        if not upstream:
            return "refused", "the checkout's branch tracks no upstream branch"
        tracked = upstream.split("/", 1)[1] if "/" in upstream else upstream
        if branch and tracked != branch:
            return "refused", f"this node tracks {upstream}; the request is for {branch}"
        if _git(root, "cat-file", "-e", f"{target}^{{commit}}").returncode != 0:
            return "refused", f"commit {target[:9]} is not known here after git fetch"
        if _git(root, "merge-base", "--is-ancestor", target, upstream).returncode != 0:
            return "refused", f"commit {target[:9]} is not on {upstream}"
        head = _git(root, "rev-parse", "HEAD").stdout.strip()
        if _git(root, "merge-base", "--is-ancestor", target, "HEAD").returncode == 0:
            return "current", f"already runs {head[:9]}, which holds {target[:9]}"
        if _git(root, "merge-base", "--is-ancestor", "HEAD", target).returncode != 0:
            return "refused", f"{target[:9]} is not a fast-forward from {head[:9]} (this checkout has other commits)"
    except (OSError, subprocess.SubprocessError) as exc:
        return "refused", f"git failed: {exc}"
    return "ok", ""


# ─── the poller ─────────────────────────────────────────────────────────────


def launch_update(target: str, request_id: str, log_file: Path) -> None:
    """Start ``aictl update --to`` in a process that outlives the daemon it stops (no window on Windows)."""
    from .daemon_control import aictl_argv, spawn_background

    spawn_background(aictl_argv("update", "--to", target, "--request", request_id, "--detach"), log_file)


class UpdatePoller:
    """Takes this node's fleet update requests from the store, once each."""

    def __init__(self, reader: Any, writer: Any, *, node_id: str, root: Path | None = None,
                 is_enabled: Callable[[], bool] = enabled, state_dir: Path | None = None,
                 clock: Callable[[], float] = time.time, launch: Callable[[str, str, Path], None] = launch_update,
                 running_commit: Callable[[], dict | None] | None = None, check: Callable[..., tuple[str, str]] = check_target,
                 interval: float = POLL_S) -> None:
        from .build_info import running_commit as _running
        from .build_info import source_root

        self.reader, self.writer, self.node_id = reader, writer, node_id
        self.root = root if root is not None else source_root()
        self.is_enabled, self.clock, self.launch, self.check = is_enabled, clock, launch, check
        self.state_dir = state_dir or _state_dir()
        self.running_commit = running_commit or _running
        self.interval = interval
        self.polled_at: float | None = None
        self.error: str | None = None
        self.stop = threading.Event()
        self.thread = threading.Thread(target=self._run, name="aictl-remote-update", daemon=True)

    @property
    def state_file(self) -> Path:
        return self.state_dir / "remote-update.json"

    def start(self) -> UpdatePoller:
        self.thread.start()
        return self

    def status(self) -> dict:
        """The poll's part of the node's status record."""
        state = _read_json(self.state_file) or {}
        return {"enabled": self.is_enabled(), "polled_at": self.polled_at, "error": self.error,
                "handled": state.get("handled")}

    def _commit(self) -> str:
        return (self.running_commit() or {}).get("commit") or ""

    def _result(self, request: dict, status: str, message: str = "", *, before: str | None = None,
                after: str = "") -> None:
        self.writer.upsert(TABLE, [{
            "project": "", "request_id": request["request_id"], "kind": "result",
            "target_commit": request.get("target_commit", ""), "branch": request.get("branch", ""),
            "requested_by": request.get("requested_by", ""), "requested_at": request.get("requested_at"),
            "targets": list(request.get("targets") or []), "status": status,
            "commit_before": self._commit() if before is None else before, "commit_after": after,
            "message": message[:500], "ts": self.clock(),
        }])
        flush = getattr(self.writer, "flush", None)
        if callable(flush):
            flush()

    def poll_once(self) -> dict | None:
        """Report a finished update, then take the next request. Returns the request handled, if any."""
        self.report_pending()
        state = _read_json(self.state_file)
        after = float(state["handled_at"]) if state and state.get("handled_at") is not None \
            else self.clock() - FIRST_LOOKBACK_S
        rows = self.reader.read(POLL_VIEW, {"requested_node": self.node_id, "after_at": after, "limit": 1}).rows
        self.polled_at, self.error = self.clock(), None
        if not rows:
            return None
        request = rows[0]
        self.handle(request)
        return request

    def handle(self, request: dict) -> None:
        # Handled before anything else: a crash below never makes the node take the request again.
        _write_json(self.state_file, {"handled": request["request_id"], "handled_at": request.get("requested_at")})
        if not self.is_enabled():
            self._result(request, "refused", OFF_MESSAGE)
            return
        self._result(request, "seen")
        verdict, why = self.check(self.root, request["target_commit"], request.get("branch") or "")
        if verdict == "refused":
            self._result(request, "refused", why)
            return
        if verdict == "current":
            commit = self._commit()
            self._result(request, "updated", why, after=commit)
            return
        before = self._commit()
        _write_json(pending_path(self.state_dir), {**request, "targets": list(request.get("targets") or []),
                                                   "commit_before": before, "started_at": self.clock()})
        self._result(request, "updating", f"aictl update --to {request['target_commit'][:9]} started", before=before)
        log.info("remote update: request %s, updating to %s", request["request_id"], request["target_commit"])
        self.launch(request["target_commit"], request["request_id"], log_path(self.state_dir))

    def report_pending(self) -> bool:
        """Write the outcome of the update this node ran, once the update process has recorded it."""
        path = pending_path(self.state_dir)
        pending = _read_json(path)
        if pending is None:
            return False
        outcome = pending.get("outcome")
        if outcome is None:
            if self.clock() - float(pending.get("started_at") or 0) < PENDING_TIMEOUT_S:
                return False
            outcome = {"status": "failed", "message": f"the update process did not report; see {log_path(self.state_dir)}"}
        status = outcome.get("status") if outcome.get("status") in STATUSES else "failed"
        self._result(pending, status, str(outcome.get("message") or ""), before=pending.get("commit_before") or "",
                     after=self._commit())
        path.unlink(missing_ok=True)
        return True

    def tick(self) -> None:
        try:
            self.poll_once()
        except Exception as exc:  # noqa: BLE001 - the poll must never stop the daemon; its error is reported
            self.error = str(exc)[:300]
            log.warning("remote update: the poll failed: %s", exc)

    def _run(self) -> None:
        while True:
            self.tick()
            wait = PENDING_POLL_S if pending_path(self.state_dir).is_file() else self.interval
            if self.stop.wait(wait):
                return


def start_poller(store: Any) -> UpdatePoller | None:
    """The daemon's poller, when the store can be read and written (a Kusto store)."""
    history = getattr(store, "history_store", None)
    reader, writer = getattr(history, "reader", None), getattr(history, "writer", None)
    node_id = getattr(writer, "node_id", None)
    if reader is None or writer is None or not node_id:
        return None
    return UpdatePoller(reader, writer, node_id=node_id).start()


# ─── reading the requests ───────────────────────────────────────────────────


def status_rows(reader: Any, *, request_id: str = "", requests: int = 10) -> list[dict]:
    """The newest requests (or one), newest first, each with its nodes' results."""
    params: dict[str, Any] = {"request_limit": requests, "limit": 2000}
    if request_id:
        params["requested_request"] = request_id
    rows = reader.read(STATUS_VIEW, params).rows
    out: dict[str, dict] = {}
    for row in rows:
        if row.get("row_type") == "request":
            out[row["request_id"]] = {
                "request_id": row["request_id"], "target_commit": row.get("target_commit") or "",
                "branch": row.get("branch") or "", "requested_by": row.get("requested_by") or "",
                "requested_at": row.get("requested_at"), "targets": list(row.get("targets") or []), "results": [],
            }
    for row in rows:
        if row.get("row_type") == "result" and row["request_id"] in out and row.get("status") in STATUSES:
            out[row["request_id"]]["results"].append({
                "node_id": row.get("node_id") or "legacy", "status": row["status"],
                "commit_before": row.get("commit_before") or "", "commit_after": row.get("commit_after") or "",
                "message": row.get("message") or "", "ts": row.get("ts"),
            })
    return sorted(out.values(), key=lambda r: (-(r["requested_at"] or 0), r["request_id"]))
