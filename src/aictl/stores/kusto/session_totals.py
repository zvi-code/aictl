"""Each node keeps the totals of its sessions per hour, agent and model, so a view reads tens of thousands of
rows where it would reduce close to a million.

A row of ``session_totals`` holds, for one node, session, hour of ``ts`` (``event_hour``), agent, model and
fact (``requests``, ``tools`` or ``prompts``), the number of current rows of that fact, their errors, tokens,
stored cost and first and last time. Every row of one recomputed (session, hour) carries the same
``computed_at``; a (session, hour) recomputed always gets a ``hour`` row as well, so a group that has gone
(every row of it deleted) is left out by keeping, per (session, hour), the rows of the latest ``computed_at``.

The view ``totals.keep`` does the work in one query, on one snapshot of the store:

- the node's watermark: ``computed_at`` of its latest ``watermark`` row, or none before its first run;
- the hours that changed: the (session, hour) of every row of ``requests``, ``tool_invocations`` and
  ``session_prompts`` the node ingested after the watermark less the margin of ``totals.keep`` (5 minutes), and the hour either side,
  since the time of a row can move into the next hour between its versions (current.py), and every hour that holds
  an earlier version of a key among those rows, since a row's time can also move further (a prompt's time set again
  from its transcript): without them an old hour kept counting the old version (974 prompts against 972 live);
- their totals, from the current rows, and a new ``watermark`` row: the latest ingestion time it saw.

the margin of ``totals.keep`` (5 minutes) covers rows committed after the snapshot with an earlier ingestion time; the next run
recomputes their hours. Readers (the shared ``session_totals_rows``) take the stored rows of the hours whose
rows were all ingested before the node's watermark less the same margin and compute the other hours live, so
an answer is exact whatever the age of the totals; a node whose aictl keeps no totals has no watermark and every
hour of it is computed live.

The keeper writes the totals first and the watermark after them, so a reader never trusts a watermark whose
rows are still on their way. It writes them in chunks and waits for the writer between chunks: the writer keeps
at most 10,000 rows per table and drops the oldest beyond that (a node's first run is about 50,000 rows). When
any totals row was dropped, failed or is still queued, the watermark stays where it was and the next run
recomputes the same hours.

The watermark row's key carries ``TOTALS_VERSION`` (``totals.keep``): a change to what the totals hold, or to
how they are kept, raises it, and every node then recomputes its whole history once.
"""

from __future__ import annotations

import logging
import threading
from typing import Any

from ..base import StoreError

log = logging.getLogger(__name__)

TABLE = "session_totals"
VIEW = "totals.keep"
WATERMARK = "watermark"
KEEP_INTERVAL_S = 60.0
KEEP_DELAY_S = 30.0
# The first run of a node writes the totals of its whole history: 48,957 rows for a node with 870,000 calls.
_ROW_LIMIT = 400_000
# Rows handed to the writer at once: well under its queue of 10,000 rows per table.
_CHUNK = 2_000


class TotalsKeeper:
    """Keeps this node's ``session_totals`` current, one run every ``interval`` seconds."""

    def __init__(self, reader: Any, writer: Any, *, interval: float = KEEP_INTERVAL_S,
                 delay: float = KEEP_DELAY_S) -> None:
        self.reader = reader
        self.writer = writer
        self.interval = interval
        self.delay = delay
        self.stop = threading.Event()
        self.thread = threading.Thread(target=self._run, name="aictl-session-totals", daemon=True)

    def start(self) -> TotalsKeeper:
        self.thread.start()
        return self

    def keep_once(self) -> int:
        """One run: the totals of the hours that changed since the last run, then the new watermark."""
        answer = self.reader.read(VIEW, {"requested_node": self.writer.node_id, "limit": _ROW_LIMIT})
        if answer.truncated:
            raise StoreError(f"{VIEW} returned more than {_ROW_LIMIT:,} rows")
        totals = [row for row in answer.rows if row["fact"] != WATERMARK]
        marks = [row for row in answer.rows if row["fact"] == WATERMARK]
        dropped = self._queue().get("rows_dropped", 0)
        for start in range(0, len(totals), _CHUNK):
            self.writer.upsert(TABLE, totals[start:start + _CHUNK])
            self.writer.pace()
        if totals:
            self.writer.flush()
        queue = self._queue()
        if queue.get("rows_dropped", 0) != dropped or queue.get("queue_depth") or queue.get("last_error"):
            raise StoreError(f"{TABLE}: not every row of the run was stored "
                             f"({queue.get('rows_dropped', 0) - dropped:,} dropped, {queue.get('queue_depth') or 0:,} queued, "
                             f"error: {queue.get('last_error') or 'none'}); the watermark stays")
        if marks:
            self.writer.upsert(TABLE, marks)
            self.writer.flush()
        return len(totals)

    def _queue(self) -> dict[str, Any]:
        """The writer's state of the totals table: rows dropped, queued and its last error."""
        return (self.writer.health().get("tables") or {}).get(TABLE) or {}

    def _run(self) -> None:
        from ...node_status import TASKS

        if self.stop.wait(self.delay):
            return
        while True:
            TASKS.begin("session_totals", "Session totals", quiet=True)
            try:
                written = self.keep_once()
            except Exception as exc:  # noqa: BLE001 - keeping totals must never stop the daemon
                TASKS.end("session_totals", error=f"{type(exc).__name__}: {exc}")
                log.exception("session totals: the run failed; readers compute the hours live until the next run")
            else:
                TASKS.end("session_totals", f"{written:,} rows", quiet=True)
            if self.stop.wait(self.interval):
                return
