# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""Multi-tool Layout 15 v2 backfill orchestrator.

Discovers local session corpora for GitHub Copilot CLI/Desktop, VS Code Copilot Chat &
Agent Host, Claude Code, and Codex CLI, runs the unified v2 readers with bounded batch
flushing and optional incremental checkpoint persistence, and flushes ``schema_observations``.
"""

from __future__ import annotations

import json
import logging
import os
import time
from collections.abc import Iterable, Iterator
from contextlib import contextmanager, nullcontext
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from uuid import uuid4

from ... import platforms
from ...index_breakdown import FILE_STATES, DiskSession, codex_thread, copilot_databases
from ...state_file import StateFile
from ...stores.kusto.writer import KustoV2Writer
from .claude import ClaudeSessionReader
from .codex import CodexSessionReader, read_codex_session_index
from .copilot import (
    _UUID_DIR_RE,
    CopilotSessionReader,
    CopilotStoreV2Reader,
    parse_workspace_yaml,
    recursive_folder_signature,
)
from .cursor import DEFAULT_CURSOR_DB, CursorSessionReader
from .observer import SchemaObserver
from .sink import KustoV2Sink, V2Sink, valid_ts
from .vscode import AgentHostReader, VSCodeSessionReader, read_workspace_folder

log = logging.getLogger(__name__)

ALL_TOOLS = frozenset({"copilot", "vscode", "claude", "codex", "cursor"})
CHECKPOINT_FILENAME = "v2_backfill_state.json"
V2_REREAD_GLOB = "v2_reread_*.json"


@dataclass(slots=True)
class BackfillOptions:
    """Configuration for one v2 backfill run."""

    tools: frozenset[str] = ALL_TOOLS
    since_days: float | None = None
    limit_per_tool: int | None = None
    include_artifacts: bool = True
    include_editing_sessions: bool = True
    include_debug_logs: bool = True
    include_store_fallback: bool = True
    flush_every_sessions: int = 25
    checkpoint_path: Path | None = None
    copilot_home: Path | None = None
    vscode_user_dir: Path | None = None
    claude_home: Path | None = None
    codex_home: Path | None = None
    cursor_db_path: Path | None = None


@dataclass
class BackfillSummary:
    """Aggregate metrics from a v2 backfill pass."""

    copilot_sessions: int = 0
    copilot_skipped: int = 0
    copilot_store_sessions: int = 0
    copilot_parent_links: int = 0
    vscode_chat_sessions: int = 0
    vscode_skipped: int = 0
    vscode_transcripts: int = 0
    vscode_debug_spans: int = 0
    vscode_editing_files: int = 0
    vscode_memory_files: int = 0
    vscode_store_sessions: int = 0
    agent_host_aliases: int = 0
    agent_host_spawn_links: int = 0
    claude_sessions: int = 0
    claude_skipped: int = 0
    codex_sessions: int = 0
    codex_skipped: int = 0
    codex_state_sessions: int = 0
    cursor_messages: int = 0
    schema_observations: int = 0
    errors: list[str] = field(default_factory=list)
    elapsed_s: float = 0.0

    def as_dict(self) -> dict[str, Any]:
        return {
            "copilot_sessions": self.copilot_sessions,
            "copilot_skipped": self.copilot_skipped,
            "copilot_store_sessions": self.copilot_store_sessions,
            "copilot_parent_links": self.copilot_parent_links,
            "vscode_chat_sessions": self.vscode_chat_sessions,
            "vscode_skipped": self.vscode_skipped,
            "vscode_transcripts": self.vscode_transcripts,
            "vscode_debug_spans": self.vscode_debug_spans,
            "vscode_editing_files": self.vscode_editing_files,
            "vscode_memory_files": self.vscode_memory_files,
            "vscode_store_sessions": self.vscode_store_sessions,
            "agent_host_aliases": self.agent_host_aliases,
            "agent_host_spawn_links": self.agent_host_spawn_links,
            "claude_sessions": self.claude_sessions,
            "claude_skipped": self.claude_skipped,
            "codex_sessions": self.codex_sessions,
            "codex_skipped": self.codex_skipped,
            "codex_state_sessions": self.codex_state_sessions,
            "cursor_messages": self.cursor_messages,
            "schema_observations": self.schema_observations,
            "error_count": len(self.errors),
            "elapsed_s": round(self.elapsed_s, 2),
        }


def _file_sig(path: Path) -> str | None:
    try:
        st = path.stat()
        return f"{st.st_mtime_ns}:{st.st_size}"
    except OSError:
        return None


def _default_copilot_home() -> Path:
    return platforms.copilot_session_dir().parent


def _default_vscode_user_dir() -> Path:
    return platforms.vscode_user_dir()


def _default_claude_home() -> Path:
    return platforms.claude_global_dir()


def _default_codex_home() -> Path:
    return platforms.codex_global_dir()


def _load_checkpoint(path: Path | None) -> dict[str, Any]:
    state: dict[str, Any] = {}
    if path is not None and path.is_file():
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                state = data
        except (OSError, ValueError) as exc:
            log.warning("v2-backfill: could not read checkpoint %s: %s", path, exc)
    state.setdefault("files", {})
    state.setdefault("store_watermarks", {})
    state.setdefault("event_sessions", [])
    return state


def queue_v2_reread(restart_dir: Path, *, keys: Iterable[str] = (), tools: Iterable[str] = (),
                    sessions: Iterable[str] = (), since: float = 0.0, all_files: bool = False,
                    copilot_store: bool = False, legacy_request: Path | None = None) -> Path:
    """Atomically publish an immutable request; only the polling reader changes its checkpoint."""
    path = restart_dir / V2_REREAD_GLOB.replace("*", uuid4().hex)
    StateFile(path).replace({"keys": sorted(set(keys)), "tools": sorted(set(tools)), "sessions": sorted(set(sessions)),
                             "since": since, "all_files": all_files, "copilot_store": copilot_store,
                             **({"legacy_request": legacy_request.name} if legacy_request else {})})
    return path


def _roots(opts: BackfillOptions) -> Iterator[tuple[str, Path]]:
    if "copilot" in opts.tools:
        yield "copilot", (opts.copilot_home or _default_copilot_home()) / "session-state"
    if "claude" in opts.tools:
        yield "claude", (opts.claude_home or _default_claude_home()) / "projects"
    if "codex" in opts.tools:
        yield "codex", (opts.codex_home or _default_codex_home()) / "sessions"
    if "vscode" in opts.tools:
        user = opts.vscode_user_dir or _default_vscode_user_dir()
        yield "workspace", user / "workspaceStorage"
        yield "empty", user / "globalStorage" / "emptyWindowChatSessions"


def _workspace_paths(ws: Path, opts: BackfillOptions) -> Iterator[tuple[str, Path]]:
    ext = ws / "GitHub.copilot-chat"
    for path in (ws / "chatSessions").glob("*.jsonl"):
        yield "vsc-chat", path
    if opts.include_editing_sessions:
        for path in (ws / "chatEditingSessions").glob("*/state.json"):
            yield "vsc-edit", path
    for path in (ext / "transcripts").glob("*.jsonl"):
        yield "vsc-tr", path
    if opts.include_debug_logs:
        for path in (ext / "debug-logs").rglob("*.jsonl"):
            yield "vsc-dbg", path
        for path in (ext / "debug-logs").rglob("models.json"):
            yield "vsc-models", path


def _paths(kind: str, root: Path, opts: BackfillOptions) -> Iterator[tuple[str, Path]]:
    if not root.is_dir():
        return
    if kind == "workspace":
        for ws in sorted(root.iterdir()):
            if ws.is_dir():
                yield from _workspace_paths(ws, opts)
    elif kind == "copilot":
        for path in root.iterdir():
            if _UUID_DIR_RE.match(path.name) and not path.is_symlink() and path.is_dir():
                yield kind, path
    elif kind == "claude":
        for path in root.glob("*/*.jsonl"):
            if _UUID_DIR_RE.match(path.stem):
                yield kind, path
    elif kind == "codex":
        for pattern in ("rollout-*.jsonl", "rollout-*.jsonl.zst"):
            for path in root.rglob(pattern):
                yield kind, path
    elif kind == "empty":
        for path in root.glob("*.jsonl"):
            yield "vsc-chat", path


def _mtime(kind: str, path: Path) -> float:
    mtime = path.stat().st_mtime
    if kind == "copilot":
        for child in ("events.jsonl", "session.db", "session.db-wal", "plan.md", "autopilot-objective.json"):
            candidate = path / child
            if candidate.is_file():
                try:
                    mtime = max(mtime, candidate.stat().st_mtime)
                except OSError:
                    pass
    return mtime


def _recent(kind: str, root: Path, opts: BackfillOptions, cutoff: float) -> list[Path]:
    candidates = []
    for _, path in _paths(kind, root, opts):
        try:
            mt = _mtime(kind, path)
        except OSError:
            continue
        if mt >= cutoff:
            candidates.append((mt, path))
    candidates.sort(key=lambda c: c[0], reverse=True)
    return [p for _, p in candidates[:opts.limit_per_tool]]


_TOOLS = {"copilot": "copilot-cli", "claude": "claude-code", "codex": "codex-cli",
          "workspace": "copilot-vscode", "empty": "copilot-vscode"}
_WINDOWED = frozenset({"copilot", "claude", "codex", "vsc-chat"})


@dataclass(frozen=True)
class _Source:
    key: str
    path: Path
    tool: str
    sid: str
    mtime: float
    size: int
    count: int
    signature: str


def _header(path: Path) -> dict:
    with path.open("rb") as stream:
        try:
            obj = json.loads(stream.readline(1 << 20))
            return obj if isinstance(obj, dict) else {}
        except ValueError:
            return {}


def _source(kind: str, path: Path) -> _Source:
    st = path.stat()
    mtime, size, count = st.st_mtime, st.st_size, 1
    sig = f"{st.st_mtime_ns}:{size}"
    tool, sid = _TOOLS.get(kind, "copilot-vscode"), path.stem
    if kind == "copilot":
        sid = path.name
        sig, count, size, _ = recursive_folder_signature(path)
        mtime = _mtime(kind, path)
        client = parse_workspace_yaml(path / "workspace.yaml").get("client_name")
        if "desktop" in str(client).lower():
            tool = "copilot-desktop"
        elif (events := path / "events.jsonl").is_file():
            first = _header(events)
            data = first.get("data") if first.get("type") == "session.start" else None
            if isinstance(data, dict) and "desktop" in str(data.get("producer", "")).lower():
                tool = "copilot-desktop"
    elif kind == "codex":
        sid = codex_thread(path, st)
    elif kind == "vsc-chat":
        initial = _header(path).get("v")
        if isinstance(initial, dict) and isinstance(initial.get("sessionId"), str):
            sid = initial["sessionId"].strip() or sid
    elif kind in ("vsc-edit", "vsc-dbg", "vsc-models"):
        sid = path.parent.name
    return _Source(f"{kind}:{path}", path, tool, sid, mtime, size, count, sig)


def select_v2_reread(opts: BackfillOptions, *, keys: Iterable[str] = (), tools: Iterable[str] = (),
                     sessions: Iterable[str] = (), since: float = 0.0, all_files: bool = False) -> list[_Source]:
    """Resolve intersecting selectors against the reader's own session inputs and history window."""
    keys, tools, sessions = set(keys), set(tools), set(sessions)
    if not (keys or tools or sessions or since or all_files):
        return []
    cutoff = time.time() - opts.since_days * 86400 if opts.since_days else 0.0
    found = []
    for group, root in _roots(opts):
        family = "vscode" if group in ("workspace", "empty") else group
        if tools and not (tools & {family, _TOOLS[group]} or (family == "copilot" and "copilot-desktop" in tools)):
            continue
        for kind, path in _paths(group, root, opts):
            if keys and f"{kind}:{path}" not in keys:
                continue
            if kind == "copilot" and not any((path / name).is_file() for name in ("events.jsonl", "workspace.yaml", "session.db")):
                continue
            try:
                src = _source(kind, path)
            except OSError:
                continue
            if (src.mtime < since or (kind in _WINDOWED and src.mtime < cutoff)
                    or (tools and src.tool not in tools and family not in tools)
                    or (sessions and src.sid not in sessions)):
                continue
            found.append(src)
    return found


def _location(tool: str, root: Path) -> dict[str, Any]:
    return {
        "tool": tool, "kind": root.name, "path": str(root), "exists": root.is_dir(),
        "files": 0, "bytes": 0, "sessions": 0, "newest": None, "oldest": None,
        "states": dict.fromkeys(FILE_STATES, 0), "bytes_read": 0, "bytes_skipped": 0, "unreadable": [],
        "reader": "v2-backfill", "reader_version": 2, "older_version_files": 0, "unclaimed": 0,
        "folders_without_transcript": 0,
    }


def scan_v2_inventory(options: BackfillOptions, *, cutoff: float = 0.0) -> tuple[list[dict], dict[str, dict[str, DiskSession]], list[dict]]:
    """Count checkpointed session inputs without running readers or modifying restart state.

    Copilot checkpoints a whole directory: every file in its recursive signature shares its state.
    SQLite watermarks are not file signatures and are not counted as file read positions.
    """
    checkpoint = _load_checkpoint(options.checkpoint_path)
    saved = checkpoint["files"]
    disk: dict[str, dict[str, DiskSession]] = {}
    locations = []
    events: set[str] = set()
    stores: list[tuple[str, Path, bool, int | None]] = []
    for group, root in _roots(options):
        if options.include_store_fallback and group == "copilot":
            stores.append(("copilot-cli", root.parent / "session-store.db", True, None))
        if options.include_store_fallback and group == "empty":
            stores.append(("copilot-vscode", root.parent / "github.copilot-chat" / "session-store.db", True, None))
        default = _TOOLS[group]
        rows = {default: _location(default, root)}
        ids: dict[str, set[str]] = {}
        for kind, path in _paths(group, root, options):
            try:
                src = _source(kind, path)
            except OSError as exc:
                row = rows[default]
                row["states"]["unreadable"] += 1
                row["files"] += 1
                row["unreadable"].append({"path": str(path), "reason": str(exc)})
                continue
            state = ("complete" if saved.get(src.key) == src.signature else
                     "outside_window" if kind in _WINDOWED and src.mtime < cutoff else
                     "changed" if src.key in saved else "waiting")
            if src.tool not in rows:
                rows[src.tool] = _location(src.tool, root)
            row = rows[src.tool]
            ids.setdefault(src.tool, set()).add(src.sid)
            session = disk.setdefault(src.tool, {}).setdefault(src.sid, DiskSession())
            session.locations.add(str(root))
            if kind == "copilot":
                if (path / "events.jsonl").is_file():
                    events.add(src.sid)
                else:
                    row["folders_without_transcript"] += 1
                    session.kinds.add("folder")
                    if not ((path / "workspace.yaml").is_file() or (path / "session.db").is_file()):
                        continue
            if src.count:
                session.add_file(src.size, src.mtime, state, str(root))
                session.files += src.count - 1
                session.states[state] += src.count - 1
            row["states"][state] += src.count
            row["files"] += src.count
            row["bytes"] += src.size
            row["bytes_read"] += src.size if state == "complete" else 0
            row["bytes_skipped"] += src.size if state == "outside_window" else 0
            row["newest"] = max(row["newest"] or 0, src.mtime)
            row["oldest"] = min(row["oldest"], src.mtime) if row["oldest"] is not None else src.mtime
        for tool, row in rows.items():
            row["sessions"] = len(ids.get(tool, ()))
            locations.append(row)
    databases = copilot_databases(stores, disk, events, set(checkpoint["event_sessions"]), 0.0, surface=lambda tool, _: tool)
    return locations, disk, databases


class V2BackfillRunner:
    """Coordinated, idempotent, checkpoint-backed backfill of local disk corpora into a v2 sink."""

    def __init__(
        self,
        sink: V2Sink,
        *,
        options: BackfillOptions | None = None,
        observer: SchemaObserver | None = None,
    ) -> None:
        self.sink = sink
        self.options = options or BackfillOptions()
        self.observer = observer if observer is not None else SchemaObserver()
        self._state: dict[str, Any] = {}
        if isinstance(sink, KustoV2Sink):
            sink.bind_checkpoint(self.options.checkpoint_path)
        self._requests: dict[Path, tuple[set[str], set[Path]]] = {}
        self._reread_sources: dict[str | Path, set[str] | None] = {}
        self._reread_dir: Path | None = None
        self._start_counts = dict(sink.counts) if isinstance(sink, KustoV2Sink) else {}
        self._start_tables = (sink.writer.health().get("tables", {}) if isinstance(sink, KustoV2Sink)
                              and hasattr(sink.writer, "health") else {})

    def _fallback_ts(self, source: str, path: Path) -> float | None:
        """Do not move historical events without a timestamp each time a transcript grows."""
        if self.options.checkpoint_path is None:
            return None
        times: dict[str, float] = self._state.setdefault("fallback_times", {})
        if source not in times:
            times[source] = valid_ts(path.stat().st_mtime) or time.time()
        return times[source]

    def apply_reread_requests(self, restart_dir: Path) -> None:
        """Claim outstanding requests when this pass owns the checkpoint; acknowledge them after flush."""
        self._reread_dir = restart_dir

    def _claim_requests(self, restart_dir: Path) -> None:
        for path in sorted(restart_dir.glob(V2_REREAD_GLOB)):
            try:
                req = json.loads(path.read_text(encoding="utf-8"))
                keys, tools, sessions = (set(req.get(field) or ()) for field in ("keys", "tools", "sessions"))
                since = float(req.get("since") or 0)
                if keys and not (tools or sessions or since):
                    matched = keys
                else:
                    matched = {s.key for s in select_v2_reread(self.options, keys=keys, tools=tools, sessions=sessions,
                                                               since=since, all_files=req.get("all_files", False))}
                for key in matched:
                    self._state["files"].pop(key, None)
                    self._reread_sources[key] = None
                stores: set[Path] = set()
                if req.get("copilot_store"):
                    if not tools or tools & {"copilot", "copilot-cli", "copilot-desktop"}:
                        stores.add((self.options.copilot_home or _default_copilot_home()) / "session-store.db")
                    if tools & {"vscode", "copilot-vscode"}:
                        user = self.options.vscode_user_dir or _default_vscode_user_dir()
                        stores.add(user / "globalStorage" / "github.copilot-chat" / "session-store.db")
                    selected_sids = sessions or None
                    for store in stores:
                        self._state["store_watermarks"].pop(str(store), None)
                        previous = self._reread_sources.get(store, set())
                        self._reread_sources[store] = (
                            previous | selected_sids if previous is not None and selected_sids is not None else None
                        )
                if legacy := req.get("legacy_request"):
                    from ..transcript_usage import REREAD_REQUEST_GLOB

                    companion = Path(legacy)
                    if companion.name == legacy and companion.match(REREAD_REQUEST_GLOB):
                        self._requests[restart_dir / legacy] = matched, stores
                self._requests[path] = matched, stores
            except (OSError, ValueError, TypeError, AttributeError) as exc:
                log.warning("v2-backfill: could not take reread request %s: %s", path, exc)

    @contextmanager
    def _reading(self, source: str | Path) -> Iterator[None]:
        if isinstance(self.sink, KustoV2Sink) and source in self._reread_sources:
            previous = self.sink.force_sessions
            self.sink.force_sessions = self._reread_sources[source]
            try:
                yield
            finally:
                self.sink.force_sessions = previous
        else:
            yield

    def _save_checkpoint(self) -> bool:
        cp = self.options.checkpoint_path
        if cp is None:
            return False
        try:
            cp.parent.mkdir(parents=True, exist_ok=True)
            tmp = cp.with_suffix(cp.suffix + ".tmp")
            tmp.write_text(json.dumps(self._state, indent=2, sort_keys=True), encoding="utf-8")
            tmp.replace(cp)
            return True
        except OSError as exc:
            log.warning("v2-backfill: could not persist checkpoint %s: %s", cp, exc)
            return False

    def _flush(self) -> None:
        if isinstance(self.sink, KustoV2Sink):
            writer = self.sink.writer
            writer.flush()
            # The Kusto writer retains failed batches and reports the failure through health(), not flush().
            health = writer.health() if hasattr(writer, "health") else {}
            if health.get("status") in ("disabled", "degraded"):
                raise OSError("v2-backfill: writer did not flush successfully")
            for name, count in self.sink.counts.items():
                emitted = count - self._start_counts.get(name, 0)
                if not emitted:
                    continue
                before, after = self._start_tables.get(name, {}), health.get("tables", {}).get(name, {})
                if (after.get("rows_dropped", 0) > before.get("rows_dropped", 0)
                        or after.get("lost_at_exit", 0) > before.get("lost_at_exit", 0)
                        or (isinstance(writer, KustoV2Writer)
                            and after.get("rows_sent", 0) - before.get("rows_sent", 0) < emitted)):
                    raise OSError(f"v2-backfill: writer did not deliver all {name} rows")

    def _flush_checkpoint(self) -> bool:
        self._flush()
        if isinstance(self.sink, KustoV2Sink) and self.sink.ledger is not None:
            self.sink.ledger.publish()
        return self._save_checkpoint()

    def _maybe_flush(self, processed_since_flush: int) -> int:
        if processed_since_flush >= self.options.flush_every_sessions:
            self._flush_checkpoint()
            return 0
        return processed_since_flush

    def run(self) -> BackfillSummary:
        cp = self.options.checkpoint_path
        ledger = self.sink.ledger if isinstance(self.sink, KustoV2Sink) else None
        with _writer_lock(ledger.directory) if ledger is not None else nullcontext():
            try:
                self._state = _load_checkpoint(cp)
                self._requests.clear()
                self._reread_sources.clear()
                if self._reread_dir is not None:
                    self._claim_requests(self._reread_dir)
                return self._run()
            finally:
                if ledger is not None:
                    ledger.discard_batch()

    def _run(self) -> BackfillSummary:
        t0 = time.monotonic()
        summary = BackfillSummary()
        cutoff = (time.time() - self.options.since_days * 86400.0) if self.options.since_days else 0.0
        event_backed: set[str] = set(self._state.get("event_sessions") or ())

        if "copilot" in self.options.tools:
            self._run_copilot(summary, cutoff, event_backed)
        if "vscode" in self.options.tools:
            self._run_vscode(summary, cutoff, event_backed)
        if "claude" in self.options.tools:
            self._run_claude(summary, cutoff)
        if "codex" in self.options.tools:
            self._run_codex(summary, cutoff)
        if "cursor" in self.options.tools:
            self._run_cursor(summary, cutoff)

        summary.schema_observations = self.observer.flush_to(self.sink)
        self._state["event_sessions"] = sorted(event_backed)
        saved = self._flush_checkpoint()
        if self.options.checkpoint_path and not saved:
            summary.errors.append("could not save v2 backfill checkpoint")
        if saved and not summary.errors:
            for path, (keys, stores) in self._requests.items():
                if (all(key in self._state["files"] or not Path(key.partition(":")[2]).exists() for key in keys)
                        and all(str(db) in self._state["store_watermarks"] or not db.is_file() for db in stores)):
                    path.unlink(missing_ok=True)
        summary.elapsed_s = time.monotonic() - t0
        return summary

    def _run_copilot(self, summary: BackfillSummary, cutoff: float, event_backed: set[str]) -> None:
        home = self.options.copilot_home or _default_copilot_home()
        state_dir = home / "session-state"
        files_state: dict[str, str] = self._state["files"]
        reader = CopilotSessionReader(
            self.sink,
            observer=self.observer,
            include_artifacts=self.options.include_artifacts,
        )
        since_flush = 0
        if state_dir.is_dir():
            try:
                candidates = _recent("copilot", state_dir, self.options, cutoff)
            except OSError as exc:
                summary.errors.append(f"copilot scan failed: {exc}")
                candidates = []

            for sdir in candidates:
                sid = sdir.name
                event_backed.add(sid)
                sig, _, _, _ = recursive_folder_signature(sdir)
                ck_key = f"copilot:{sdir}"
                if files_state.get(ck_key) == sig:
                    summary.copilot_skipped += 1
                    continue
                try:
                    with self._reading(ck_key):
                        row = reader.read_session_dir(sdir, session_id=sid, fallback_ts=self._fallback_ts(ck_key, sdir))
                except Exception as exc:  # noqa: BLE001
                    summary.errors.append(f"copilot session {sid}: {exc}")
                    continue
                if row is not None:
                    summary.copilot_sessions += 1
                    files_state[ck_key] = sig
                    since_flush = self._maybe_flush(since_flush + 1)

        # Sibling session-store.db & data.db
        if self.options.include_store_fallback:
            wm_all: dict[str, dict[str, int]] = self._state["store_watermarks"]
            store_db = home / "session-store.db"
            if store_db.is_file():
                sr = CopilotStoreV2Reader(
                    self.sink,
                    observer=self.observer,
                    watermark_state=wm_all.get(str(store_db)),
                )
                try:
                    with self._reading(store_db):
                        res = sr.read_session_store(store_db, event_backed_sessions=event_backed)
                    summary.copilot_store_sessions += res["sessions"]
                    wm_all[str(store_db)] = sr.watermarks
                except Exception as exc:  # noqa: BLE001
                    summary.errors.append(f"copilot session-store.db: {exc}")
            data_db = home / "data.db"
            if data_db.is_file():
                try:
                    summary.copilot_parent_links += CopilotStoreV2Reader(self.sink).read_data_db(data_db)
                except Exception as exc:  # noqa: BLE001
                    summary.errors.append(f"copilot data.db: {exc}")

    def _run_vscode(self, summary: BackfillSummary, cutoff: float, event_backed: set[str]) -> None:
        vsc_dir = self.options.vscode_user_dir or _default_vscode_user_dir()
        if not vsc_dir.is_dir():
            return
        files_state: dict[str, str] = self._state["files"]
        reader = VSCodeSessionReader(self.sink, observer=self.observer)
        since_flush = 0

        # Collect chat session files newest-first across workspaceStorage and emptyWindowChatSessions
        chat_candidates: list[tuple[float, Path, str | None]] = []
        ws_root = vsc_dir / "workspaceStorage"
        if ws_root.is_dir():
            for ws_entry in sorted(ws_root.iterdir()):
                if not ws_entry.is_dir():
                    continue
                ws_folder = read_workspace_folder(ws_entry)
                for kind, path in _workspace_paths(ws_entry, self.options):
                    if kind == "vsc-chat":
                        try:
                            mt = path.stat().st_mtime
                        except OSError:
                            continue
                        if mt >= cutoff:
                            chat_candidates.append((mt, path, ws_folder))
                        continue
                    key, sig = f"{kind}:{path}", _file_sig(path)
                    if sig is None or files_state.get(key) == sig:
                        continue
                    try:
                        with self._reading(key):
                            if kind == "vsc-edit":
                                summary.vscode_editing_files += reader.read_editing_session(path.parent)
                            elif kind == "vsc-tr":
                                if reader.read_extension_transcript(path, workspace_folder=ws_folder) is None:
                                    continue
                                summary.vscode_transcripts += 1
                            elif kind == "vsc-dbg":
                                summary.vscode_debug_spans += reader.read_debug_log(path, workspace_folder=ws_folder)
                            else:
                                reader.read_models_json(path, project_path=ws_folder or "")
                    except Exception as exc:  # noqa: BLE001
                        summary.errors.append(f"{kind} {path.name}: {exc}")
                        continue
                    files_state[key] = sig
                    if kind == "vsc-tr":
                        since_flush = self._maybe_flush(since_flush + 1)
                if (ext_dir := ws_entry / "GitHub.copilot-chat").is_dir():
                    summary.vscode_memory_files += reader.read_memory_dir(
                        ext_dir / "memory-tool", project_path=ws_folder or "", scope="workspace_memory"
                    )

        empty_dir = vsc_dir / "globalStorage" / "emptyWindowChatSessions"
        if empty_dir.is_dir():
            for _, cf in _paths("empty", empty_dir, self.options):
                try:
                    mt = cf.stat().st_mtime
                except OSError:
                    continue
                if cutoff and mt < cutoff:
                    continue
                chat_candidates.append((mt, cf, None))

        chat_candidates.sort(key=lambda x: x[0], reverse=True)
        if self.options.limit_per_tool is not None:
            chat_candidates = chat_candidates[: self.options.limit_per_tool]

        for _, cf, ws_folder in chat_candidates:
            sig = _file_sig(cf)
            key = f"vsc-chat:{cf}"
            if sig and files_state.get(key) == sig:
                summary.vscode_skipped += 1
                continue
            try:
                with self._reading(key):
                    row = reader.read_chat_session_file(cf, workspace_folder=ws_folder, fallback_ts=self._fallback_ts(key, cf))
            except Exception as exc:  # noqa: BLE001
                summary.errors.append(f"vscode chat {cf.name}: {exc}")
                continue
            if row is not None:
                summary.vscode_chat_sessions += 1
                if sig:
                    files_state[key] = sig
                since_flush = self._maybe_flush(since_flush + 1)

        # Global github.copilot-chat store + memory
        g_ext = vsc_dir / "globalStorage" / "github.copilot-chat"
        if g_ext.is_dir():
            summary.vscode_memory_files += reader.read_memory_dir(g_ext / "memory-tool", scope="global_memory")
            if self.options.include_store_fallback and (sdb := g_ext / "session-store.db").is_file():
                wm_all: dict[str, dict[str, int]] = self._state["store_watermarks"]
                sr = CopilotStoreV2Reader(
                    self.sink, tool="copilot-vscode", surface="vscode",
                    observer=self.observer, watermark_state=wm_all.get(str(sdb)),
                )
                try:
                    with self._reading(sdb):
                        res = sr.read_session_store(sdb, event_backed_sessions=event_backed)
                    summary.vscode_store_sessions += res["sessions"]
                    wm_all[str(sdb)] = sr.watermarks
                except Exception as exc:  # noqa: BLE001
                    summary.errors.append(f"vscode session-store.db: {exc}")

        # Agent Host DB + config
        gs_dir = vsc_dir / "globalStorage"
        if gs_dir.is_dir():
            ah_sig = _file_sig(gs_dir / "agent-host.db")
            if ah_sig and files_state.get("vsc-ah:db") != ah_sig:
                try:
                    ah_res = AgentHostReader(self.sink, observer=self.observer).read_global_storage(gs_dir)
                    summary.agent_host_aliases += ah_res["aliases"]
                    summary.agent_host_spawn_links += ah_res["spawn_links"]
                    files_state["vsc-ah:db"] = ah_sig
                except Exception as exc:  # noqa: BLE001
                    summary.errors.append(f"agent-host.db: {exc}")

    def _run_claude(self, summary: BackfillSummary, cutoff: float) -> None:
        chome = self.options.claude_home or _default_claude_home()
        proj_root = chome / "projects"
        if not proj_root.is_dir():
            return
        files_state: dict[str, str] = self._state["files"]
        wf_dir = chome / "workflows" if (chome / "workflows").is_dir() else None
        reader = ClaudeSessionReader(self.sink, observer=self.observer)
        since_flush = 0
        for jf in _recent("claude", proj_root, self.options, cutoff):
            sig = _file_sig(jf)
            key = f"claude:{jf}"
            if sig and files_state.get(key) == sig:
                summary.claude_skipped += 1
                continue
            try:
                with self._reading(key):
                    row = reader.read_session_file(jf, workflows_dir=wf_dir, fallback_ts=self._fallback_ts(key, jf))
            except Exception as exc:  # noqa: BLE001
                summary.errors.append(f"claude {jf.stem}: {exc}")
                continue
            if row is not None:
                summary.claude_sessions += 1
                if sig:
                    files_state[key] = sig
                since_flush = self._maybe_flush(since_flush + 1)

    def _run_codex(self, summary: BackfillSummary, cutoff: float) -> None:
        cdx_home = self.options.codex_home or _default_codex_home()
        if not cdx_home.is_dir():
            return
        files_state: dict[str, str] = self._state["files"]
        titles = read_codex_session_index(cdx_home)
        reader = CodexSessionReader(self.sink, observer=self.observer)
        sess_root = cdx_home / "sessions"
        rollout_sids: set[str] = set()
        if sess_root.is_dir():
            since_flush = 0
            for rf in _recent("codex", sess_root, self.options, cutoff):
                sig = _file_sig(rf)
                key = f"codex:{rf}"
                if sig and files_state.get(key) == sig:
                    summary.codex_skipped += 1
                    continue
                try:
                    with self._reading(key):
                        row = reader.read_rollout_file(rf, indexed_titles=titles, fallback_ts=self._fallback_ts(key, rf))
                except Exception as exc:  # noqa: BLE001
                    summary.errors.append(f"codex {rf.name}: {exc}")
                    continue
                if row is not None:
                    rollout_sids.add(row["session_id"])
                    summary.codex_sessions += 1
                    if sig:
                        files_state[key] = sig
                    since_flush = self._maybe_flush(since_flush + 1)

        if self.options.include_store_fallback:
            for dbp in sorted(cdx_home.glob("state_*.sqlite")):
                try:
                    summary.codex_state_sessions += reader.read_state_db(dbp, rollout_sessions=rollout_sids)
                except Exception as exc:  # noqa: BLE001
                    summary.errors.append(f"codex state db {dbp.name}: {exc}")

    def _run_cursor(self, summary: BackfillSummary, cutoff: float) -> None:
        dbp = self.options.cursor_db_path or DEFAULT_CURSOR_DB
        if not dbp.is_file():
            return
        wm_all: dict[str, dict[str, int]] = self._state["store_watermarks"]
        wm = wm_all.setdefault(str(dbp), {})
        after_id = int(wm.get("messages", 0))
        reader = CursorSessionReader(self.sink, observer=self.observer)
        try:
            count, high_id = reader.read_db(dbp, after_id=after_id, cutoff_ts=cutoff)
            summary.cursor_messages += count
            wm["messages"] = high_id
        except Exception as exc:  # noqa: BLE001
            summary.errors.append(f"cursor {dbp.name}: {exc}")


@contextmanager
def _writer_lock(directory: Path) -> Iterator[None]:
    """Prevent a daemon poll and a CLI backfill from publishing competing snapshots."""
    directory.mkdir(parents=True, exist_ok=True)
    with (directory / "v2_emitted.lock").open("ab") as lock:
        try:
            if os.name == "nt":
                import msvcrt

                lock.seek(0)
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl

                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            raise OSError("v2-backfill: cannot acquire the restart directory's writer lock") from exc
        yield  # close releases the OS lock, including on process exit
