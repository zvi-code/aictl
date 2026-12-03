# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""Background runner for the unified Layout 15 v2 session ingester.

Drives automatic startup backfill (whenever a node's restart directory has not yet been
backfilled for the current database epoch) followed by periodic incremental polling across
GitHub Copilot CLI/Desktop, VS Code Copilot Chat & Agent Host, Claude Code, Codex CLI,
and Cursor. Failures are logged and surfaced via data-quality status without crashing
the server.
"""

from __future__ import annotations

import logging
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from ..ingesters.v2 import (
    ALL_TOOLS,
    BackfillOptions,
    BackfillSummary,
    KustoV2Sink,
    V2BackfillRunner,
)
from ..ingesters.v2.backfill import CHECKPOINT_FILENAME, scan_v2_inventory
from ..ingesters.v2.sink import EmittedFactLedger
from ..monitoring.pace import PACE
from ..platforms import copilot_session_dir, load_config
from ..state_file import restart_directory

log = logging.getLogger(__name__)

V2_POLL_INTERVAL_S: float = 30.0


@dataclass
class IngesterHandle:
    """Handle to a running ingester (for introspection, e.g. doctor and node status)."""

    name: str
    enabled: bool
    source_path: Path
    source_exists: bool
    ingester: object | None = None
    thread: threading.Thread | None = None
    stop_event: threading.Event = field(default_factory=threading.Event)

    def status(self) -> dict[str, Any]:
        poll = getattr(self.ingester, "_aictl_poll_status", {})
        return {
            "name": self.name,
            "enabled": self.enabled,
            "source_path": str(self.source_path),
            "source_exists": self.source_exists,
            "last_poll_ts": getattr(self.ingester, "last_poll_ts", 0.0),
            "last_poll_inserted": getattr(self.ingester, "last_poll_inserted", 0),
            **({"last_summary": s} if (s := getattr(self.ingester, "last_summary", None)) else {}),
            **({"unavailable": unavailable} if (unavailable := getattr(self.ingester, "unavailable", "")) else {}),
            **poll,
        }


class V2IngesterRunner:
    """Incremental Layout 15 poller wrapping ``V2BackfillRunner``.

    Automatically backfills local session corpora on first load (when the epoch-scoped
    checkpoint file does not exist yet), then performs fast incremental scans on each poll.
    """

    def __init__(
        self,
        writer: Any,
        *,
        checkpoint_path: Path,
        since_days: float | None = None,
        keeps_text: Any = lambda: True,
        quality: Any = None,
        tools: frozenset[str] = ALL_TOOLS,
    ) -> None:
        self.writer = writer
        self.checkpoint_path = checkpoint_path
        self._ledger = EmittedFactLedger(checkpoint_path.parent)
        self.since_days = since_days
        self._keeps_text = keeps_text
        self.quality = quality
        self.tools = tools
        self.last_poll_ts: float = 0.0
        self.last_poll_inserted: int = 0
        self.last_summary: dict[str, Any] | None = None
        self.unavailable: str = ""
        self._initial_backfill_done: bool = checkpoint_path.is_file()

    def _options(self) -> BackfillOptions:
        return BackfillOptions(
            tools=self.tools,
            since_days=self.since_days,
            checkpoint_path=self.checkpoint_path,
            include_artifacts=True,
            include_editing_sessions=True,
            include_debug_logs=True,
            include_store_fallback=True,
        )

    def inventory_snapshot(self, history_days: int | None = None, *, now: float | None = None) -> tuple[list[dict], dict, list[dict]]:
        days = self.since_days if history_days is None else history_days
        cutoff = (time.time() if now is None else now) - days * 86400 if days else 0.0
        return scan_v2_inventory(self._options(), cutoff=cutoff)

    def poll(self) -> int:
        from ..node_status import TASKS

        self.last_poll_ts = time.time()
        initial = not self._initial_backfill_done and not self.checkpoint_path.is_file()
        task_name = "v2_backfill"
        if initial:
            TASKS.begin(task_name, "v2 initial backfill", "scanning local session corpora")
        sink = KustoV2Sink(self.writer, keep_text=bool(self._keeps_text()), ledger=self._ledger)
        runner = V2BackfillRunner(sink, options=self._options())
        try:
            runner.apply_reread_requests(self.checkpoint_path.parent)
            summary: BackfillSummary = runner.run()
        except Exception as exc:
            if initial:
                TASKS.end(task_name, error=str(exc))
            raise
        self._initial_backfill_done = self.checkpoint_path.is_file()
        self.last_summary = summary.as_dict()
        inserted = (
            summary.copilot_sessions
            + summary.copilot_store_sessions
            + summary.vscode_chat_sessions
            + summary.vscode_transcripts
            + summary.vscode_store_sessions
            + summary.claude_sessions
            + summary.codex_sessions
            + summary.codex_state_sessions
            + summary.cursor_messages
        )
        self.last_poll_inserted = inserted
        if initial:
            TASKS.end(
                task_name,
                f"{inserted:,} sessions/items in {summary.elapsed_s:.1f}s ({len(summary.errors)} errors)",
                error=summary.errors[0] if summary.errors else None,
            )
        if self.quality is not None:
            status = "degraded" if summary.errors else "ok"
            severity = "warning" if summary.errors else "info"
            self.quality.record_data_quality(
                "ingester:v2-backfill",
                status,
                kind="ingester",
                severity=severity,
                message=(
                    f"v2 backfill completed with {len(summary.errors)} error(s)"
                    if summary.errors
                    else "v2 incremental poll ok"
                ),
                source=str(self.checkpoint_path),
                detail={**self.last_summary, "sample_errors": summary.errors[:5]},
            )
        return inserted


def start_ingesters(store: Any) -> dict[str, IngesterHandle]:
    """Start the unified Layout 15 v2 ingester loop. Returns handles keyed by name."""
    handles: dict[str, IngesterHandle] = {}
    restart_dir = getattr(store, "restart_dir", None)
    writer = getattr(getattr(store, "history_store", None), "writer", None)
    if writer is None or restart_dir is None:
        return handles

    cfg = load_config()
    since_days = float(cfg.history_days) if getattr(cfg, "history_days", 0) else None
    keeps_text = getattr(getattr(store, "session_facts", None), "keeps_text", lambda: cfg.capture == "full")
    checkpoint_path = Path(restart_dir) / CHECKPOINT_FILENAME
    source_root = copilot_session_dir()
    runner = V2IngesterRunner(
        writer,
        checkpoint_path=checkpoint_path,
        since_days=since_days,
        keeps_text=keeps_text,
        quality=getattr(store, "collection_status", None),
    )
    handle = IngesterHandle(
        name="v2-backfill",
        enabled=True,
        source_path=source_root,
        source_exists=source_root.exists(),
        ingester=runner,
    )
    thread = threading.Thread(
        target=_poll_loop,
        args=(runner, handle.stop_event, V2_POLL_INTERVAL_S, handle.name),
        daemon=True,
        name="ingester-v2-backfill",
    )
    handle.thread = thread
    thread.start()
    handles[handle.name] = handle
    return handles


def _record_poll_failure(ingester: Any, name: str, exc: Exception) -> None:
    record_quality = getattr(getattr(ingester, "quality", None), "record_data_quality", None)
    if record_quality is None:
        return
    try:
        record_quality(
            f"ingester:{name}",
            "failed",
            kind="ingester",
            severity="error",
            message="Ingester poll loop raised",
            source=str(getattr(ingester, "checkpoint_path", "")),
            detail={"error": str(exc)},
        )
    except Exception:  # noqa: BLE001
        log.debug("%s ingester: failed to record poll-failure quality event", name)


BACKLOG_PAUSE_S = 1.0


def _poll_loop(
    ingester: Any,
    stop: threading.Event,
    interval: float,
    name: str,
) -> None:
    """Call ``ingester.poll()`` immediately at startup and then every *interval* seconds."""
    first = True
    while first or not stop.wait(timeout=interval * PACE.factor()):
        first = False
        started = time.perf_counter()
        poll = dict(getattr(ingester, "_aictl_poll_status", {}))
        poll.update(last_poll_ts=time.time(), poll_in_flight=True)
        ingester._aictl_poll_status = poll
        try:
            inserted = ingester.poll()
            poll.update(
                last_success_at=time.time(),
                last_success_started_at=poll["last_poll_ts"],
                last_error=None,
                last_poll_inserted=inserted,
                rows_ingested_total=poll.get("rows_ingested_total", 0) + (inserted or 0),
            )
            if inserted:
                PACE.note_activity()
                log.debug("%s ingester: poll ingested %d sessions/items", name, inserted)
        except Exception as exc:  # noqa: BLE001
            poll.update(last_error=str(exc), last_error_at=time.time())
            log.exception("%s ingester: poll loop error", name)
            _record_poll_failure(ingester, name, exc)
        finally:
            poll.update(poll_in_flight=False, last_poll_duration_ms=(time.perf_counter() - started) * 1000)
            ingester._aictl_poll_status = poll


def collect_status(handles: dict[str, IngesterHandle] | None) -> list[dict[str, Any]]:
    if not handles:
        return []
    return [h.status() for h in handles.values()]


def ingester_status_for_doctor() -> list[dict[str, Any]]:
    from ..stores import configured_destination

    src = copilot_session_dir()
    exists = src.exists()
    last_poll_ts = 0.0
    if (settings := configured_destination()) is not None:
        cp = restart_directory(settings.cluster, settings.database, settings.node_id) / CHECKPOINT_FILENAME
        if cp.is_file():
            try:
                last_poll_ts = cp.stat().st_mtime
            except OSError:
                pass
    return [
        {
            "name": "v2-backfill",
            "enabled": True,
            "source_path": str(src),
            "source_exists": exists,
            "last_poll_ts": last_poll_ts,
            "last_poll_age_s": (time.time() - last_poll_ts) if last_poll_ts else None,
        },
    ]


__all__ = [
    "CHECKPOINT_FILENAME",
    "IngesterHandle",
    "V2IngesterRunner",
    "collect_status",
    "ingester_status_for_doctor",
    "start_ingesters",
]
