# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""Cross-platform process monitoring via psutil.

Also contains tool and root-process classification.

Uses CSV ps_grep_pattern from the process registry as the sole
matching strategy.  All patterns are defined in the CSV data files —
no hardcoded tool names or regex patterns in Python code.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import os
import re
import threading
import time
from collections import defaultdict
from dataclasses import dataclass
from pathlib import Path

from ... import tree_walk
from ...data.schema import metric_name as M
from ...fsutil import warn_once
from ...platforms import IS_WINDOWS, path_key
from ...secret_mask import MaskedArgs, raw_args
from ...tools import ORPHAN_TOOL, owner_tools
from ..config import MonitorConfig
from ..pace import PACE
from ..repo_changes import FileChange, RepoChangeTracker
from ..session import ProcessInfo
from . import BaseCollector

log = logging.getLogger(__name__)

# ─── Process classification ─────────────────────────────────────────────────


def _normalize_name(name: str) -> str:
    lowered = name.lower().strip()
    if lowered.endswith(".exe"):
        lowered = lowered[:-4]
    return lowered


@dataclass(frozen=True, slots=True)
class MatchResult:
    """Classification result for one process."""

    tool: str | None
    root_candidate: bool = False


# ─── CSV-driven classification ─────────────────────────────────

_CSV_PATTERNS: list[tuple[re.Pattern, str]] | None = None
# Rules for generic helper names (match_scope "tree"), per tool: they count only for a
# process whose nearest known ancestor is that tool.
_CSV_TREE_PATTERNS: dict[str, list[re.Pattern]] = {}
_CSV_ANY_PATTERN: re.Pattern | None = None
# True while the process registry cannot be loaded. Exposed via
# classification_degraded() so the collector can surface the failure
# instead of silently recording zero sessions forever.
_LOAD_FAILED: bool = False
_LAST_LOAD_ERROR_TS: float = 0.0
_LOAD_ERROR_LOG_INTERVAL: float = 60.0  # seconds between repeated error logs


def classification_degraded() -> bool:
    """True while the process registry cannot be loaded (no classification)."""
    return _LOAD_FAILED


def _load_csv_patterns() -> list[tuple[re.Pattern, str]]:
    """Lazy-load compiled regex patterns from process CSV specs."""
    global _CSV_PATTERNS, _CSV_TREE_PATTERNS, _CSV_ANY_PATTERN, _LOAD_FAILED, _LAST_LOAD_ERROR_TS
    if _CSV_PATTERNS is not None:
        return _CSV_PATTERNS
    try:
        from ...tools import _data_path, _load_process_csv, get_registry

        patterns: list[tuple[re.Pattern, str]] = []
        raw_parts: list[str] = []
        specs = list(get_registry().process_specs())
        if IS_WINDOWS:
            specs.extend(_load_process_csv(_data_path("processes-unix.csv")))
        seen_patterns: set[tuple[str, str]] = set()
        exact_names: list[tuple[re.Pattern, str]] = []
        tree: dict[str, list[re.Pattern]] = {}
        for spec in specs:
            if not spec.ps_grep_pattern:
                continue
            for pat_str in spec.ps_grep_pattern.split("|"):
                pat_str = pat_str.strip()
                if not pat_str or (pat_str, spec.ai_tool) in seen_patterns:
                    continue
                seen_patterns.add((pat_str, spec.ai_tool))
                try:
                    compiled = (re.compile(pat_str, re.IGNORECASE), spec.ai_tool)
                    if spec.match_scope == "tree":
                        tree.setdefault(spec.ai_tool, []).append(compiled[0])
                        continue
                    if pat_str.startswith("^") and pat_str.endswith("$"):
                        exact_names.append(compiled)
                    else:
                        patterns.append(compiled)
                    raw_parts.append(f"(?:{pat_str})")
                except re.error:
                    continue
        patterns.extend(exact_names)
        _CSV_TREE_PATTERNS = tree
        _CSV_PATTERNS = patterns
        try:
            _CSV_ANY_PATTERN = re.compile("|".join(raw_parts), re.IGNORECASE) if raw_parts else None
        except re.error:
            _CSV_ANY_PATTERN = None
        _LOAD_FAILED = False
        return _CSV_PATTERNS
    except Exception as exc:
        # Do NOT cache the failure: leave _CSV_PATTERNS unset so the next
        # call retries. A transient error (partial install, locked file)
        # must never permanently disable session classification.
        _LOAD_FAILED = True
        now = time.time()
        if now - _LAST_LOAD_ERROR_TS >= _LOAD_ERROR_LOG_INTERVAL:
            _LAST_LOAD_ERROR_TS = now
            log.error("Process registry load failed — classification degraded until it recovers: %s", exc)
        return []


# ─── Public API ────────────────────────────────────────────────


def classify_process(process: ProcessInfo) -> MatchResult:
    """Map a process to a monitored tool family.

    Uses CSV ps_grep_pattern patterns exclusively (priority from CSV
    row order).  Returns MatchResult(tool=None) if no pattern matches.

    A rule that names the tool counts for any process. A rule for a generic helper name
    (match_scope "tree": vite, npx, bash -l, mcp-server-) counts only when the process has
    ``owner_tool`` set to that tool, so the same program started by hand is not a tool.
    """
    name = _normalize_name(process.name)
    cmdline = " ".join(part.lower() for part in raw_args(process.cmdline))
    exe = (process.exe or "").lower()
    combined = " ".join(part for part in (name, cmdline, exe) if part)

    patterns = _load_csv_patterns()
    own: MatchResult | None = None
    if _CSV_ANY_PATTERN is None or _CSV_ANY_PATTERN.search(name) or _CSV_ANY_PATTERN.search(combined):
        for pattern, tool_name in patterns:
            if pattern.search(name) or pattern.search(combined):
                own = MatchResult(tool=tool_name, root_candidate=True)
                break
    # The "any" rules are for a helper with no tool above it, so the owner's rule comes first.
    if process.owner_tool and (own is None or own.tool == ORPHAN_TOOL):
        for pattern in _CSV_TREE_PATTERNS.get(process.owner_tool, ()):
            if pattern.search(name) or pattern.search(combined):
                # Reached through its tool's process tree, so it does not start a tree itself.
                return MatchResult(tool=process.owner_tool, root_candidate=False)

    return own or MatchResult(tool=None, root_candidate=False)


# ─── Collector ─────────────────────────────────────────────────

# A process can change its working directory, so a cached cwd is read again after this long.
CWD_REFRESH_S = 60.0


class PsutilProcessCollector(BaseCollector):
    """Poll process trees and emit process start/sample/exit events."""

    name = "process:psutil"

    def __init__(self, config: MonitorConfig) -> None:
        super().__init__(config=config)
        self._known_pids: set[int] = set()
        self._handles: dict[int, object] = {}
        self._births: dict[int, float | None] = {}
        self._identity: dict[tuple[int, str], tuple[tuple[str, ...], str | None]] = {}
        # Sticky set: once a PID is classified as AI-tool-related, keep
        # tracking it until the process actually exits.  Prevents losing
        # long-running sessions when classify_process is inconsistent
        # across poll cycles (e.g. cmdline temporarily unavailable).
        self._sticky_pids: set[int] = set()
        # Classification per (pid, name), kept like _identity: the regexes run once per process.
        self._classified: dict[tuple[int, str], MatchResult] = {}
        # Tool of the nearest known ancestor per pid, from the last process table read.
        self._owner_tool: dict[int, str] = {}
        # cwd per pid with the time it was read. A failed read is kept as None.
        self._cwd: dict[int, tuple[str | None, float]] = {}
        # Last classification-health state pushed via report_status, so
        # status flips are reported once per transition (not per cycle).
        self._classification_degraded_reported: bool = False

    async def run(self) -> None:
        try:
            import psutil
        except ImportError:
            await self.report_status(
                status="disabled",
                mode="missing-dependency",
                detail="Install psutil or use aictl[monitor]",
            )
            return

        await self.report_status(
            status="active",
            mode="polling",
            detail="Polling process tree, CPU, and subprocess creation via psutil",
        )

        while True:
            snapshot = await asyncio.to_thread(self._snapshot, psutil)
            current_pids = set(snapshot)

            # Surface registry-load failures (classification kill-switch)
            # through the collector status + data-quality plumbing.
            await self._report_classification_health()

            # Per-core CPU (system-wide)
            try:
                per_core = psutil.cpu_percent(interval=0, percpu=True)
                for i, pct in enumerate(per_core):
                    self.sink_emit_cpu(M("system.cpu.utilization"), pct / 100, {"cpu.id": str(i)})
            except (psutil.Error, OSError):
                pass

            for pid, sample in snapshot.items():
                is_new = pid not in self._known_pids or sample.get("replaced", False)
                self._known_pids.add(pid)
                proc = sample["process"]
                cpu_pct = sample["cpu_percent"]
                mem_rss = sample["memory_rss"]

                # Correlator: typed session tracking
                if self.correlator:
                    self.correlator.on_process(proc, cpu_pct, mem_rss, sample["child_count"], is_new=is_new)

                # Sink: full-resolution per-PID metrics (OTel conventions)
                ptags = {"process.pid": str(pid), "process.name": proc.name}
                cached = self._classified.get((pid, proc.name))
                # The cached result is by the process's own name; a helper is known by its owner.
                match = cached if cached is not None and cached.tool not in (None, ORPHAN_TOOL) else classify_process(proc)
                if match.tool:
                    ptags["aictl.tool"] = match.tool
                if cpu_pct is not None:
                    self.sink_emit_cpu(M("process.cpu.utilization"), cpu_pct / 100, ptags)
                if mem_rss is not None:
                    self.sink_emit_memory(M("process.memory.usage"), float(mem_rss), ptags)
                self.sink_emit_if_changed(M("process.thread.count"), float(sample["child_count"]), ptags)

            for pid in sorted(self._known_pids - current_pids):
                self._handles.pop(pid, None)
                self._births.pop(pid, None)
                self._cwd.pop(pid, None)
                self._known_pids.discard(pid)
                self._sticky_pids.discard(pid)
                if self.correlator:
                    self.correlator.on_process_exit(pid)

            if self.correlator:
                self.correlator.on_process_snapshot(len(current_pids))
            if self._pending_samples:
                await self.sink_flush_batch()
            await self.sleep_paced(self.config.process_interval)

    async def _report_classification_health(self) -> None:
        """Report registry-load degradation once per state transition.

        When ``_load_csv_patterns`` cannot load the process registry,
        ``classify_process`` matches nothing and no sessions are recorded.
        Surface that as a degraded collector status (visible in doctor
        diagnostics and the ``data_quality_status`` table) instead of
        letting the collector report healthy while producing nothing.
        """
        degraded = classification_degraded()
        if degraded == self._classification_degraded_reported:
            return
        self._classification_degraded_reported = degraded
        if degraded:
            await self.report_status(
                status="degraded",
                mode="registry-load-failed",
                detail="Process registry failed to load — session classification disabled until it recovers",
            )
        else:
            await self.report_status(
                status="active",
                mode="polling",
                detail="Polling process tree, CPU, and subprocess creation via psutil",
            )

    def _snapshot(self, psutil_module):
        all_processes: dict[int, dict[str, object]] = {}
        children: dict[int, set[int]] = defaultdict(set)
        replaced: set[int] = set()
        parents = None
        parents_refreshed = False
        if IS_WINDOWS:
            from ...platforms import cached_windows_process_parents

            try:
                parents = cached_windows_process_parents(max_age=max(self.config.process_interval, 0.1))
            except OSError:
                parents = {}

        # cmdline and exe need a syscall per process and change only on exec,
        # which also changes the name, so they are cached per (pid, name).
        # username is not read anywhere and takes a user lookup per process.
        identity: dict[tuple[int, str], tuple[tuple[str, ...], str | None]] = {}
        fields = ["pid", "name"] if IS_WINDOWS else ["pid", "ppid", "name"]
        for process in psutil_module.process_iter(fields):
            try:
                info = process.info
                pid = int(info["pid"])
                parent = parents.get(pid) if parents is not None else info["ppid"]
                ppid = int(parent) if parent is not None else None
                name = str(info.get("name") or "")
                handle = self._handles.get(pid)
                if handle is not None and not handle.is_running():
                    # The PID can be reused between polls with the same name.
                    # psutil's handle identity check avoids stale command lines,
                    # CPU baselines, cwd and session attribution in that case.
                    self._handles.pop(pid, None)
                    self._births.pop(pid, None)
                    self._cwd.pop(pid, None)
                    self._sticky_pids.discard(pid)
                    self._identity.pop((pid, name), None)
                    self._classified.pop((pid, name), None)
                    process = psutil_module.Process(pid)
                    replaced.add(pid)
                    if IS_WINDOWS and not parents_refreshed:
                        # The cached map can still name this PID's previous
                        # parent. Refresh once for the whole cycle, never once
                        # per replaced PID.
                        try:
                            parents = cached_windows_process_parents(max_age=0)
                        except OSError:
                            parents = {}
                        parents_refreshed = True
                    if parents is not None:
                        ppid = parents.get(pid)
                cached = self._identity.get((pid, name))
                if cached is None:
                    extra = process.as_dict(["cmdline", "exe"])
                    # Masked once per process: every ProcessInfo built from it shares the masked argv.
                    cached = (
                        MaskedArgs(str(part) for part in (extra.get("cmdline") or ())),
                        str(extra["exe"]) if extra.get("exe") else None,
                    )
                # An empty cmdline can be a race during exec: read it again. Windows
                # has no exec, and protected processes would be denied every time.
                if cached[0] or IS_WINDOWS:
                    identity[(pid, name)] = cached
                all_processes[pid] = {
                    "pid": pid,
                    "ppid": ppid,
                    "name": name,
                    "cmdline": cached[0],
                    "exe": cached[1],
                    "username": None,
                }
                if ppid is not None:
                    children[ppid].add(pid)
            except (psutil_module.Error, OSError, KeyError, TypeError):
                continue
        self._identity = identity

        tracked = self._tracked_pids(all_processes, children)
        snapshot: dict[int, dict[str, object]] = {}
        for pid in tracked:
            base = all_processes[pid]
            handle = self._handles.get(pid)
            primed_now = handle is None
            if handle is None:
                try:
                    handle = psutil_module.Process(pid)
                    handle.cpu_percent(None)
                    self._births[pid] = float(handle.create_time())
                    self._handles[pid] = handle
                except (psutil_module.Error, OSError) as exc:
                    denied = getattr(psutil_module, "AccessDenied", None)
                    if denied is None or not isinstance(exc, denied):
                        continue
                    handle = None

            cwd_cached = self._cwd.get(pid)
            now = time.monotonic()
            cwd = cwd_cached[0] if cwd_cached else None
            cpu_percent: float | None = None
            memory_rss: int | None = None
            child_count = len(children.get(pid, set()))
            if handle is not None:
                try:
                    with handle.oneshot():
                        cpu_percent = float(handle.cpu_percent(None))
                        if primed_now:
                            # psutil measures CPU between two calls. Right after the priming
                            # call the interval is a few milliseconds, so this value is noise
                            # (it can exceed what the cores can give). It is not known yet.
                            cpu_percent = None
                        else:
                            # One process cannot use more than all cores.
                            cpu_percent = min(cpu_percent, 100.0 * (os.cpu_count() or 1))
                        memory_rss = int(handle.memory_info().rss)
                        if cwd_cached is None or now - cwd_cached[1] >= CWD_REFRESH_S:
                            try:
                                cwd = str(handle.cwd())
                            except (psutil_module.Error, OSError):
                                cwd = None
                            self._cwd[pid] = (cwd, now)
                except (psutil_module.Error, OSError) as exc:
                    denied = getattr(psutil_module, "AccessDenied", None)
                    if denied is None or not isinstance(exc, denied):
                        continue
                    # The process table still establishes presence. A protected
                    # gauge is unknown, not a process exit or a zero-byte sample.

            snapshot[pid] = {
                "process": ProcessInfo(
                    pid=pid,
                    ppid=base["ppid"],
                    name=str(base["name"]),
                    exe=base["exe"],
                    cmdline=base["cmdline"],
                    username=base["username"],
                    cwd=cwd,
                    created_at=self._births.get(pid),
                    owner_tool=self._owner_tool.get(pid),
                ),
                "cpu_percent": cpu_percent,
                "memory_rss": memory_rss,
                "child_count": child_count,
                "replaced": pid in replaced,
            }

        return snapshot

    def _tracked_pids(self, all_processes, children) -> set[int]:
        # Same rule as _identity: an empty cmdline may be an exec race, and a result
        # from a registry that failed to load must not stick.
        classified: dict[tuple[int, str], MatchResult] = {}
        roots: set[int] = set()
        for pid, info in all_processes.items():
            key = (pid, str(info["name"]))
            match = self._classified.get(key)
            if match is None:
                match = classify_process(
                    ProcessInfo(
                        pid=pid,
                        ppid=info["ppid"],
                        name=str(info["name"]),
                        exe=info["exe"],
                        cmdline=info["cmdline"],
                        username=info["username"],
                    )
                )
            if info["cmdline"] or IS_WINDOWS:
                classified[key] = match
            if match.root_candidate:
                roots.add(pid)
        self._classified = {} if classification_degraded() else classified
        self._owner_tool = owner_tools(
            {pid: info["ppid"] for pid, info in all_processes.items()},
            {pid: match.tool for (pid, _name), match in classified.items() if match.tool and match.tool != ORPHAN_TOOL},
        )
        # Persist newly-found roots so they survive inconsistent classification
        self._sticky_pids.update(roots)
        # Prune sticky PIDs that no longer exist as live processes
        self._sticky_pids &= set(all_processes)
        # Use sticky set as roots (superset of current-cycle roots)
        tracked = set(self._sticky_pids)
        queue = list(tracked)
        while queue:
            pid = queue.pop()
            for child_pid in children.get(pid, set()):
                if child_pid not in tracked:
                    tracked.add(child_pid)
                    queue.append(child_pid)
        return tracked


# ── Filesystem collector ────────────────────────────────


def _is_under(path: str, roots: tuple[str, ...]) -> bool:
    """True when ``path`` is one of ``roots`` or below it, as this OS compares paths."""
    candidate = os.path.normcase(path).replace("\\", "/")
    for root in roots:
        norm = os.path.normcase(root).replace("\\", "/")
        if candidate == norm or candidate.startswith(norm.rstrip("/") + "/"):
            return True
    return False


# Samples per second for files that no AI tool owns. A build or a checkout changes thousands
# of files per second, and each sample would crowd out the data people opened the dashboard for.
MAX_FILE_EVENT_SAMPLES_PER_S = 200
# A tool that writes one file many times per second gets one sample per second for it,
# and only this many files per second get a sample of their own.
MAX_TOOL_FILE_SAMPLES_PER_S = 500
# Repeated change events for a file inside this time are dropped before the size lookup.
# The next event still adds the growth, because growth comes from the last known size.
FILE_EVENT_MIN_GAP_S = 0.25
# Stands in for the files over that limit, so totals stay right.
OTHER_FILES_PATH = "(other files)"
# Paths whose last size is kept, so a long build cannot grow this without limit.
MAX_TRACKED_FILE_SIZES = 50_000
# Written all the time by an open editor, with or without AI work; these never keep the pace up.
STATE_FILE_SUFFIXES = (".vscdb", ".vscdb-wal", ".vscdb-shm", ".vscdb-journal", "storage.json", ".db-wal", ".db-shm")
# Dropped even under a tool's own folder: ~/.copilot/pkg holds whole node_modules trees.
ALWAYS_IGNORED_DIR_NAMES = frozenset({".git", "node_modules", "__pycache__"})
# How often the repositories of new AI sessions, and the repositories under the root, are looked for.
SESSION_REPOS_SCAN_S = 5.0
ROOT_REPOS_SCAN_S = 30.0
# Each watched folder costs an OS watch handle (and a thread on Windows).
MAX_WATCHED_FOLDERS = 512
# The same watched folder losing events again is said at most this often, with how many times it did.
LOST_EVENTS_LINE_EVERY_S = 600.0
# watchdog's own loggers that write one line for every loss (7.1.1 and later; aictl says it once, in _WatchHandler._lost).
_WATCHDOG_LOSS_LOGGERS = ("watchdog.observers.read_directory_changes", "watchdog.observers.inotify_c",
                          "watchdog.observers.fsevents")


def _outermost_paths(paths: list[Path]) -> list[Path]:
    """Drop paths inside another path in the list. Each is watched recursively, so a
    nested root would deliver every event twice."""
    keyed = [(os.path.normcase(str(path)).rstrip(os.sep) + os.sep, path) for path in paths]
    kept: list[Path] = []
    seen: set[str] = set()
    for key, path in keyed:
        if key in seen or any(key != other and key.startswith(other) for other, _ in keyed):
            continue
        seen.add(key)
        kept.append(path)
    return kept


class _FileEventSampler:
    """Turn file events into samples, within a limit per second for files that no AI tool owns."""

    def __init__(self, collector: BaseCollector, clock=time.monotonic) -> None:
        self._collector = collector
        self._clock = clock
        self._window_start = 0.0
        self._sampled = 0
        self._other_bytes = 0.0
        self._tool_pending: dict[str, tuple[str, float, int]] = {}

    def record(self, path: str, growth: int, size: int, tool_hint: str | None) -> None:
        if tool_hint and not path.endswith(STATE_FILE_SUFFIXES):
            # A tool is at work. A build in the same folder must not keep polling at full speed.
            # An editor's state database is written while a person types; that is not AI work.
            PACE.note_activity()
        now = self._clock()
        if now - self._window_start >= 1.0:
            if self._other_bytes:
                self._collector.sink_emit(M("process.disk.io"), self._other_bytes, {"path": OTHER_FILES_PATH})
            for tool_path, (hint, held, latest) in self._tool_pending.items():
                if held:
                    self._sample(tool_path, held, latest, hint)
            self._window_start, self._sampled, self._other_bytes = now, 0, 0.0
            self._tool_pending = {}
        if not tool_hint:
            if self._sampled >= MAX_FILE_EVENT_SAMPLES_PER_S:
                self._other_bytes += abs(growth) or 1
                return
            self._sampled += 1
        else:
            pending = self._tool_pending.get(path)
            if pending is not None:
                self._tool_pending[path] = (tool_hint, pending[1] + (abs(growth) or 1), size or pending[2])
                return
            if len(self._tool_pending) >= MAX_TOOL_FILE_SAMPLES_PER_S:
                self._other_bytes += abs(growth) or 1
                return
            self._tool_pending[path] = (tool_hint, 0.0, size)
        self._sample(path, float(abs(growth) or 1), size, tool_hint)

    def _sample(self, path: str, value: float, size: int, tool_hint: str | None) -> None:
        ftags = {"path": path}
        if tool_hint:
            ftags["tool"] = tool_hint
        self._collector.sink_emit(M("process.disk.io"), value, ftags)
        if size:
            self._collector.sink_emit_if_changed(M("aictl.file.size"), float(size), ftags)


class WatchdogFileCollector(BaseCollector):
    """Watch git repositories and AI tool folders for file activity.

    Files in a git repository go to a :class:`RepoChangeTracker`, which reports what git
    sees: a file whose status or content changed, and HEAD moves. The repositories are the
    one that holds the root, those found under the root, and those of the AI sessions'
    working folders. The tool homes (``~/.claude``, VS Code's user folder ...) are watched
    as folders, and so are the root's own tool folders (``<root>/.claude`` ...) when the
    root is in no repository.
    """

    name = "filesystem:watchdog"

    def __init__(self, config: MonitorConfig) -> None:
        super().__init__()
        self.config = config

    async def run(self) -> None:
        try:
            from watchdog.observers import Observer
        except ImportError:
            await self.report_status(
                status="disabled",
                mode="missing-dependency",
                detail="Install watchdog or use aictl[monitor]",
            )
            return

        config = self.config
        tracker = RepoChangeTracker(config.repo_state_path)
        primary: set[str] = set()
        for configured_root in config.roots:
            root_top = tree_walk.git_root(configured_root)
            if root_top is not None:
                # Started in a subfolder of a repository: only that subfolder is watched.
                tracker.add_repo(
                    root_top,
                    watch=None if path_key(str(root_top)) == path_key(str(configured_root)) else configured_root,
                )
                primary.add(path_key(str(root_top)))
        static = [path for path in config.state_paths if path.exists()]

        loop = asyncio.get_running_loop()
        queue: asyncio.Queue[dict] = asyncio.Queue()
        handler = _WatchHandler(loop=loop, queue=queue, config=config, tracker=tracker)
        _quiet_watchdog_loss_lines()
        observer = _new_observer(Observer)
        observer.start()
        watches: dict[str, object] = {}
        last_status: list[tuple[str, str] | None] = [None]

        async def rewatch() -> None:
            repos = sorted((r for r in tracker.repos() if not r.failed), key=lambda r: r.key not in primary)
            wanted = [p for p in _outermost_paths([*static, *(w for r in repos for w in r.watch)]) if p.exists()]
            if len(wanted) > MAX_WATCHED_FOLDERS:
                warn_once(
                    log,
                    "aictl watches at most %d folders; %d git repositories and tool folders were found. "
                    "Start aictl in a smaller root to watch the rest.",
                    MAX_WATCHED_FOLDERS,
                    len(wanted),
                )
                wanted = wanted[:MAX_WATCHED_FOLDERS]
            keep = {path_key(str(p)): p for p in wanted}
            for key in [k for k in watches if k not in keep]:
                with contextlib.suppress(Exception):
                    observer.unschedule(watches.pop(key))
            for key, path in keep.items():
                if key not in watches:
                    try:
                        watches[key] = observer.schedule(handler, str(path), recursive=True)
                    except Exception as exc:  # the folder is gone, or the OS refused one more watch
                        log.debug("Cannot watch %s: %s", path, exc)
            n_repos = sum(1 for r in repos if _covered(r.watch[0], watches))
            if watches:
                status = (
                    "active",
                    f"Watching {n_repos} git repositories and {len(watches)} folders for file changes",
                )
            else:
                status = ("disabled", "No git repository or tool folder exists on disk yet")
            if status != last_status[0]:
                last_status[0] = status
                await self.report_status(
                    status=status[0], mode="native-fs-events" if watches else "no-paths", detail=status[1]
                )

        def discover(workspaces: list[str], scan_root: bool) -> None:
            for workspace in workspaces:
                top = tree_walk.git_root(workspace)
                if top is not None:
                    primary.add(path_key(str(top)))
                    tracker.add_repo(top)
            if scan_root:
                for configured_root in config.roots:
                    for top in tree_walk.repositories(configured_root):
                        if not tree_walk._under(str(configured_root), str(top)):  # a repository that holds the root is added above
                            tracker.add_repo(top)

        async def discover_loop() -> None:
            next_scan = 0.0
            while True:
                workspaces = self.correlator.session_workspaces() if self.correlator else []
                now = time.monotonic()
                scan_root = now >= next_scan
                if scan_root:
                    next_scan = now + ROOT_REPOS_SCAN_S
                await asyncio.to_thread(discover, workspaces, scan_root)
                await rewatch()
                await asyncio.sleep(SESSION_REPOS_SCAN_S)

        def deliver(items: list) -> None:
            with contextlib.suppress(RuntimeError):  # the event loop is closed
                loop.call_soon_threadsafe(queue.put_nowait, {"repo_changes": items})

        stop = threading.Event()
        worker = threading.Thread(target=tracker.run, args=(deliver, stop), name="aictl-repo-changes", daemon=True)
        discovery: asyncio.Task | None = None
        sampler = _FileEventSampler(self)
        try:
            worker.start()
            await rewatch()
            discovery = asyncio.create_task(discover_loop())
            while True:
                fe = await queue.get()
                changes = fe.get("repo_changes")
                if changes is not None:
                    for change in changes:
                        if isinstance(change, FileChange):
                            if self.correlator:
                                self.correlator.on_repo_change(change)
                            sampler.record(change.path, change.growth_bytes, change.size_bytes, change.tool_hint)
                        elif self.correlator:
                            self.correlator.on_head_move(change)
                else:
                    # A file in a tool home: dict with path, growth, size, tool_hint, event_type
                    path = fe.get("path", "")
                    growth = fe.get("growth_bytes", 0)
                    size = fe.get("size_bytes", 0)
                    tool_hint = fe.get("tool_hint")
                    event_type = fe.get("event_type", "modified")

                    # Correlator: typed session tracking
                    if self.correlator and path:
                        self.correlator.on_file(path, growth, event_type, tool_hint=tool_hint)

                    # Sink: per-file metrics
                    if path:
                        sampler.record(path, growth, size, tool_hint)
                if self._pending_samples and (queue.empty() or len(self._pending_samples) >= 256):
                    await self.sink_flush_batch()
        except asyncio.CancelledError:
            raise
        finally:
            if discovery is not None:
                discovery.cancel()
            stop.set()
            observer.stop()
            observer.join(timeout=2.0)
            if worker.is_alive():
                worker.join(timeout=2.0)


def _new_observer(observer_class, windows: bool = IS_WINDOWS):
    """The watchdog observer; on Windows one that is not told when a file was only read.

    Windows reports a changed last-access time as a change of the file. Reading is no change, and
    aictl's own readers and every build would fill the watcher's buffer with those reports.
    """
    if windows:
        try:
            from watchdog.observers import winapi

            return observer_class(notify_filter=winapi.WATCHDOG_FILE_NOTIFY_FLAGS & ~winapi.FILE_NOTIFY_CHANGE_LAST_ACCESS)
        except (ImportError, AttributeError, TypeError):  # a watchdog before 7.1.1 takes no notify filter
            pass
    return observer_class()


class _LossLines(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        return "events were lost" not in str(record.msg)


def _quiet_watchdog_loss_lines() -> None:
    """Drop watchdog's line for each loss of events, when it also reports the loss to the handler."""
    try:
        from watchdog.events import EventsLostEvent  # noqa: F401 - 7.1.1 and later
    except ImportError:
        return  # an older watchdog only writes the line: it stays
    for name in _WATCHDOG_LOSS_LOGGERS:
        logger = logging.getLogger(name)
        if not any(isinstance(f, _LossLines) for f in logger.filters):
            logger.addFilter(_LossLines())


def _covered(path: Path, watches: dict[str, object]) -> bool:
    """True when *path* is one of the watched folders (keys of *watches*) or under one."""
    key = path_key(str(path))
    return key in watches or any(key.startswith(w.rstrip("\\/") + os.sep) for w in watches)


class _WatchHandler:  # pragma: no cover - exercised through watchdog integration
    def __init__(self, *, loop, queue: asyncio.Queue[dict], config: MonitorConfig, tracker: RepoChangeTracker) -> None:
        from watchdog.events import FileSystemEventHandler

        class Handler(FileSystemEventHandler):
            def on_created(inner_self, event) -> None:
                self._emit("created", event)

            def on_modified(inner_self, event) -> None:
                self._emit("modified", event)

            def on_moved(inner_self, event) -> None:
                self._emit("moved", event, path_override=event.dest_path)

            def on_deleted(inner_self, event) -> None:
                self._emit("deleted", event)

            def on_events_lost(inner_self, event) -> None:  # watchdog 7.1.1 and later
                self._lost(str(event.src_path))

        self._delegate = Handler()
        self._loop = loop
        self._queue = queue
        self._config = config
        self._tracker = tracker
        self._size_cache: dict[str, int] = {}
        self._last_change: dict[str, float] = {}
        self._lost_seen: dict[str, tuple[int, float | None]] = {}  # folder -> (losses not said yet, time of the last line)
        self._ignored_names = frozenset(config.ignored_dir_names)
        # Tool homes: a repository around one (a home folder kept in git) does not take its files.
        self._tool_homes = tuple(
            sorted({path_key(home) for home in map(config.tool_home_for_path, config.state_paths) if home}, key=len)
        )

    def dispatch(self, event) -> None:
        self._delegate.dispatch(event)

    def _tool_home(self, path: str) -> str | None:
        key = path_key(path)
        for home in self._tool_homes:
            if key == home or key.startswith(home.rstrip("\\/") + os.sep):
                return home
        return None

    def _to_tracker(self, event_type: str, event, path: str, tool_hint: str | None) -> bool:
        """Give the event to the git change tracker. False when no tracked repository holds *path*."""
        tracker = self._tracker
        if event_type == "moved":
            src = str(Path(event.src_path).expanduser())
            if not _is_under(src, self._config.ignored_paths):
                tracker.note(src, _tool_hint_for_path(src), self._tool_home(src), is_dir=event.is_directory)
        verdict = tracker.note(
            path, tool_hint, self._tool_home(path), created=event_type == "created", is_dir=event.is_directory
        )
        return verdict != "outside"

    def _lost(self, folder: str) -> None:
        """The OS dropped events under the watched *folder*: more files changed at once than its buffer holds.

        Which files changed is not known, so each repository there is read again in full (git status).
        Said once, then at most every LOST_EVENTS_LINE_EVERY_S for the same folder: a build loses events
        many times a minute.
        """
        repos = self._tracker.note_lost(folder)
        now = time.monotonic()
        count, said_at = self._lost_seen.get(folder, (0, None))
        count += 1
        if said_at is not None and now - said_at < LOST_EVENTS_LINE_EVERY_S:
            self._lost_seen[folder] = (count, said_at)
            return
        self._lost_seen[folder] = (0, now)
        times = "" if said_at is None else f" {count} times in the last {int((now - said_at) // 60)} min"
        after = (f"aictl reads the git status of {repos} {'repository' if repos == 1 else 'repositories'} there again in full"
                 if repos else "the session readers read these files on their own schedule")
        log.warning("Files under %s changed faster than the system reports them%s: some change reports were lost; %s.",
                    folder, times, after)

    def _emit(self, event_type: str, event, path_override: str | None = None) -> None:
        if event.is_directory and event_type == "modified":
            return
        path = str(Path(path_override or event.src_path).expanduser())
        if _is_under(path, self._config.ignored_paths):
            return
        tool_hint = _tool_hint_for_path(path)
        if self._to_tracker(event_type, event, path, tool_hint) or event.is_directory:
            return
        parts = Path(path).parts
        if not ALWAYS_IGNORED_DIR_NAMES.isdisjoint(parts):
            return
        # Build output says nothing about AI tools. A tool's own state stays in, even under
        # a folder named like one of these.
        if not tool_hint and not self._ignored_names.isdisjoint(parts):
            return
        if event_type == "modified":
            now = time.monotonic()
            if now - self._last_change.get(path, -FILE_EVENT_MIN_GAP_S) < FILE_EVENT_MIN_GAP_S:
                return
            if len(self._last_change) >= MAX_TRACKED_FILE_SIZES:
                self._last_change.clear()
            self._last_change[path] = now
        growth_bytes = 0
        size_bytes = 0
        if event_type != "deleted":
            try:
                size_bytes = Path(path).stat().st_size
            except OSError:
                size_bytes = 0
            previous = self._size_cache.get(path, 0)
            growth_bytes = max(0, size_bytes - previous)
            if len(self._size_cache) >= MAX_TRACKED_FILE_SIZES:
                self._size_cache.clear()
            self._size_cache[path] = size_bytes

        self._loop.call_soon_threadsafe(
            self._queue.put_nowait,
            {
                "path": path,
                "event_type": event_type,
                "tool_hint": tool_hint,
                "growth_bytes": growth_bytes,
                "size_bytes": size_bytes,
            },
        )


from ...platforms import tool_hint_for_path as _tool_hint_for_path
