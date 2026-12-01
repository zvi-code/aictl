"""Answers that are slow to compute, reused for a short time and refreshed in the background.

A route whose answer reads months of rows (the session finder, each Insights view) keeps it per key: the view and
the parameters it was asked with. The rules, in the owner's order of correctness and freshness first:

* An answer younger than ``fresh_s`` is returned as it is.
* An older answer, younger than ``stale_s``, is returned at once, and one read in the background refreshes it:
  a page that asks again after the fresh window gets a refresh started.
* An answer older than ``stale_s`` is never returned: the request reads again and waits for that read.
* Every answer carries ``generated_at``, the time its read started, so the page can say how old it is.
* Requests for one key wait for the same read, never start a second one. A failed read gives its error to the
  requests waiting for it; an older answer that may still stand in stays.
"""

from __future__ import annotations

import threading
import time
from collections import OrderedDict
from collections.abc import Callable, Hashable
from concurrent.futures import Future

FRESH_S = 45.0
STALE_S = 600.0


def in_background(refresh: Callable[[Future], None], pending: Future, *, name: str = "reused-answer") -> None:
    threading.Thread(target=refresh, args=(pending,), daemon=True, name=name).start()


class ReusedAnswers:
    """The answers of one route, per key. *clock* is monotonic seconds (injectable for tests); *background* starts a
    refresh as ``background(refresh, pending)`` (injectable: a test runs it when it chooses)."""

    def __init__(self, name: str, *, fresh_s: float = FRESH_S, stale_s: float = STALE_S, keys: int = 32,
                 clock: Callable[[], float] = time.monotonic,
                 background: Callable[[Callable[[Future], None], Future], None] | None = None) -> None:
        if not 0 < fresh_s <= stale_s:
            raise ValueError("fresh_s must be positive and at most stale_s")
        self.name = name
        self.fresh_s = fresh_s
        self.stale_s = stale_s
        self._keys = keys
        self._clock = clock
        self._background = background or (lambda refresh, pending: in_background(refresh, pending, name=name))
        self._lock = threading.Lock()
        self._answers: OrderedDict[Hashable, tuple[float, dict]] = OrderedDict()
        self._reads: dict[Hashable, Future] = {}

    def clear(self) -> None:
        with self._lock:
            self._answers.clear()

    def answer(self, key: Hashable, read: Callable[[], dict], now: float, *,
               clock: Callable[[], float] | None = None,
               background: Callable[[Callable[[Future], None], Future], None] | None = None) -> dict:
        """The answer for *key*: reused while fresh, else read by *read()* (in the background when an older answer
        can stand in). *now* is the request's wall-clock time, kept as the answer's ``generated_at``."""
        clock = clock or self._clock
        background = background or self._background

        def refresh(future: Future) -> None:
            try:
                answer = {**read(), "generated_at": now}
            except BaseException as exc:  # noqa: BLE001 - the waiting reads get the error; an older answer stays
                with self._lock:
                    self._reads.pop(key, None)
                future.set_exception(exc)
                return
            with self._lock:
                self._answers.pop(key, None)
                self._answers[key] = (clock(), answer)
                while len(self._answers) > self._keys:
                    self._answers.popitem(last=False)
                self._reads.pop(key, None)
            future.set_result(answer)

        with self._lock:
            hit = self._answers.get(key)
            age = clock() - hit[0] if hit else None
            if hit and age is not None and age < self.fresh_s:
                return hit[1]
            pending = self._reads.get(key)
            start = pending is None
            if pending is None:
                pending = self._reads[key] = Future()
        if hit and age is not None and age < self.stale_s:
            if start:
                background(refresh, pending)
            return hit[1]
        if start:
            refresh(pending)
        return pending.result()
