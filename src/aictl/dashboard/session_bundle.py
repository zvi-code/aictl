# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""The store reads of one session's views, read ahead in one query (``KustoReader.read_many``).

A query costs the cluster a share for every current view it reads, however few rows it returns. One open of
a session's detail made some thirty reads of the same session; read ahead, they read each current view once.
Nothing is kept past the request: the answers belong to one open.
"""

from __future__ import annotations

import json
import logging
from copy import deepcopy
from dataclasses import replace
from typing import Any

from ..stores.base import ReadResult, StoreError
from .projections.history import HistoryScope

log = logging.getLogger(__name__)


def _key(view: str, params: dict) -> str:
    return json.dumps([view, params], sort_keys=True, default=str)


def sessions_of(params: dict) -> set[str]:
    """The stored session ids a read is limited to: its session, or its session keys ("<len>:<node><session>")."""
    if params.get("requested_session"):
        return {params["requested_session"]}
    found = set()
    for key in params.get("session_keys") or ():
        length, _, rest = key.partition(":")
        found.add(rest[int(length):])
    if not found:
        raise ValueError("A read ahead must be limited to sessions")
    return found


class AnsweredReader:
    """A history reader that answers the reads it was given the answers of, and reads any other as its base."""

    def __init__(self, base: Any, answers: dict[str, ReadResult]) -> None:
        self._base = base
        self._answers = answers

    def read(self, view: str, params: dict) -> ReadResult:
        hit = self._answers.get(_key(view, dict(params)))
        return deepcopy(hit) if hit is not None else self._base.read(view, params)

    def __getattr__(self, name: str) -> Any:
        if name.startswith("__") or name in ("_base", "_answers"):
            raise AttributeError(name)
        return getattr(self._base, name)


def read_ahead(history: HistoryScope, parts: list[tuple[str, dict]]) -> HistoryScope:
    """*history* with a reader that answers *parts* (view, parameters as ``HistoryScope.params`` makes them) from
    one query, or *history* itself when its reader cannot read several views at once or that query fails."""
    reader = history.reader
    if getattr(type(reader), "read_many", None) is None:
        return history
    sessions: set[str] = set()
    for _view, params in parts:
        sessions |= sessions_of(params)
    try:
        results = reader.read_many(parts, sessions)
    except StoreError:
        log.warning("The reads of one session failed together; they are read one by one", exc_info=True)
        return history
    answers = {_key(view, params): result for (view, params), result in zip(parts, results, strict=True)}
    return replace(history, reader=AnsweredReader(reader, answers))
