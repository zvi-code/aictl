# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""Where each AI tool really keeps its state, found on this machine.

A tool's home can move: ``COPILOT_HOME``, ``CLAUDE_CONFIG_DIR`` and ``CODEX_HOME``
relocate it, and a session started with its own environment uses its own home.
The default folder is therefore only one candidate. This module adds the folders
named in aictl's own environment, in the environment of each running tool process,
the folders of session files that a running tool holds open, and Copilot homes found
by a search of the folders that hold the working folders of known sessions: a harness
that ran Copilot with its own ``COPILOT_HOME`` and has exited leaves only its folder.
"""

from __future__ import annotations

import json
import logging
import os
import re
import tempfile
import threading
import time
from dataclasses import dataclass
from pathlib import Path

from . import platforms

log = logging.getLogger(__name__)

# The tool's home variable, and how its session folder sits below that home.
HOME_VARIABLES = {"copilot": "COPILOT_HOME", "claude": "CLAUDE_CONFIG_DIR", "codex": "CODEX_HOME"}
SESSION_FOLDERS = {"copilot": "session-state", "claude": "projects", "codex": "sessions"}
# Process names, lower case and without ``.exe``, that run each tool.
PROCESS_NAMES = {"copilot": ("copilot", "copilot-runtime"), "claude": ("claude",), "codex": ("codex",)}
# A file a tool keeps open in its home folder itself.
HOME_FILES = {"copilot": ("session-store.db",), "claude": (), "codex": ()}
REFRESH_S = 300.0
# The search for Copilot homes that no running process names: how often, how deep below each
# search folder, and how many folders one search may look at in all.
SEARCH_EVERY_S = 3600.0
SEARCH_DEPTH = 6
SEARCH_MAX_FOLDERS = 100_000
SEARCH_MAX_ROOTS = 40
SEARCH_FOUND_BY = "folder search"
# Off in tests, which call search_now themselves.
BACKGROUND_SEARCH = True
# Reading the open files of many processes is slow on Windows, so the scan is capped.
MAX_PROCESSES = 64


@dataclass(frozen=True)
class ToolHome:
    tool: str
    path: Path
    found_by: str  # "default", "aictl environment", "process environment", "open session file"


def default_home(tool: str) -> Path:
    if tool == "copilot":
        return platforms.copilot_global_dir()
    if tool == "claude":
        return platforms.claude_global_dir()
    return platforms.codex_global_dir()


def session_dir(home: Path, tool: str) -> Path:
    return home / SESSION_FOLDERS[tool]


def _tool_of(name: str, cmdline: list[str]) -> str | None:
    base = name.lower().removesuffix(".exe")
    for tool, names in PROCESS_NAMES.items():
        if base in names:
            return tool
    # Copilot CLI and Codex can run as node with the tool's script as an argument.
    if base in ("node", "bun"):
        text = " ".join(cmdline[:3]).lower()
        for tool in ("copilot", "codex", "claude"):
            if f"/{tool}" in text.replace("\\", "/") or f"@github/{tool}" in text:
                return tool
    return None


def _home_of_open_file(path: str, tool: str) -> Path | None:
    """The tool home of a session file, such as ``<home>/session-state/<id>/events.jsonl``."""
    parts = Path(path).parts
    if parts and parts[-1] in HOME_FILES[tool]:
        return Path(*parts[:-1])
    folder = SESSION_FOLDERS[tool]
    if folder not in parts:
        return None
    index = len(parts) - 1 - parts[::-1].index(folder)
    return Path(*parts[:index]) if index > 0 else None


def scan_processes(read_open_files: bool = True) -> list[ToolHome]:
    """Homes named by running tool processes. Processes that deny access are skipped."""
    try:
        import psutil
    except ImportError:
        return []
    found: list[ToolHome] = []
    seen = 0
    own_user = None
    try:
        own_user = psutil.Process().username()
    except (psutil.Error, OSError):
        pass
    for proc in psutil.process_iter(["name", "cmdline", "username"]):
        info = proc.info
        tool = _tool_of(info.get("name") or "", info.get("cmdline") or [])
        if tool is None or (own_user and info.get("username") and info["username"] != own_user):
            continue
        seen += 1
        if seen > MAX_PROCESSES:
            break
        try:
            environ = proc.environ()
        except (psutil.Error, OSError):
            environ = {}
        home = home_from_environment(tool, environ)
        if home is not None:
            found.append(ToolHome(tool, home, "process environment"))
        if not read_open_files:
            continue
        try:
            files = proc.open_files()
        except (psutil.Error, OSError):
            files = []
        for handle in files:
            home = _home_of_open_file(handle.path, tool)
            if home is not None:
                found.append(ToolHome(tool, home, "open session file"))
    return found


def home_from_environment(tool: str, environ: dict[str, str]) -> Path | None:
    """The home a process with this environment uses, when it is not aictl's own.

    The tool's home variable names it. Without one, Copilot uses ``$HOME/.copilot`` of the
    process, so a harness that gives the process a ``HOME`` of its own moves the home too.
    """
    value = environ.get(HOME_VARIABLES[tool])
    if value:
        return Path(value).expanduser()
    other = environ.get("HOME") if tool == "copilot" else None
    if other and os.path.normcase(other) != os.path.normcase(str(Path.home())):
        return Path(other) / ".copilot"
    return None


# ── The search for Copilot homes ─────────────────────────────────────


def _is_copilot_home(folder: str) -> bool:
    """A folder whose ``session-state/<id>/events.jsonl`` starts with a Copilot ``session.start``."""
    try:
        with os.scandir(os.path.join(folder, SESSION_FOLDERS["copilot"])) as entries:
            for i, entry in enumerate(entries):
                if i >= 50:
                    break
                try:
                    with open(os.path.join(entry.path, "events.jsonl"), "rb") as fh:
                        first = fh.readline(4096)
                except OSError:
                    continue
                if b'"session.start"' in first:
                    return True
    except OSError:
        return False
    return False


def _temporary_folders() -> list[str]:
    """Temporary folders are not searched: a home there is a test fixture or soon gone."""
    folders = [tempfile.gettempdir()]
    if os.name != "nt":
        # The system-wide temporary folders besides the user's own (TMPDIR on macOS).
        folders += [os.path.join(os.sep, "tmp"), os.path.join(os.sep, "var", "tmp")]
    return [os.path.normcase(os.path.realpath(f)) for f in folders]


def _under(path: str, folder: str) -> bool:
    return path == folder or path.startswith(folder.rstrip(os.sep) + os.sep)


def _working_folders(home: Path) -> list[str]:
    """The Git root, else the working folder, of each session in a Copilot home (its workspace.yaml)."""
    out: list[str] = []
    try:
        entries = list(os.scandir(session_dir(home, "copilot")))
    except OSError:
        return out
    for entry in entries:
        try:
            with open(os.path.join(entry.path, "workspace.yaml"), encoding="utf-8", errors="replace") as fh:
                text = fh.read(8192)
        except OSError:
            continue
        found = re.search(r"^git_root:\s*(.+)$", text, re.M) or re.search(r"^cwd:\s*(.+)$", text, re.M)
        if found:
            out.append(found.group(1).strip().strip("'\""))
    return out


def search_roots(homes: list[Path]) -> list[Path]:
    """The folders to search: the parent of each working folder the sessions of *homes* used,
    most used first. Never the user's home folder or a folder that holds it, a filesystem root,
    a temporary folder or a folder that holds one (``/private`` on macOS); a folder below another
    one is covered by it."""
    counts: dict[str, int] = {}
    for home in homes:
        for folder in _working_folders(home):
            parent = os.path.dirname(os.path.normpath(folder))
            if parent:
                counts[parent] = counts.get(parent, 0) + 1
    own = os.path.normcase(os.path.realpath(str(Path.home())))
    temporary = _temporary_folders()
    usable: list[str] = []
    for parent in sorted(counts, key=lambda p: -counts[p]):
        real = os.path.normcase(os.path.realpath(parent))
        if (os.path.dirname(real) == real or _under(own, real) or not os.path.isdir(real)
                or any(_under(real, t) or _under(t, real) for t in temporary)):
            continue  # a filesystem root, the user's home or a folder above it, gone, or temporary or above one
        usable.append(real)
    roots = [r for r in usable if not any(r != other and _under(r, other) for other in usable)]
    return [Path(r) for r in roots[:SEARCH_MAX_ROOTS]]


def search_copilot_homes(roots: list[Path], *, depth: int = SEARCH_DEPTH,
                         max_folders: int = SEARCH_MAX_FOLDERS) -> list[Path]:
    """Copilot homes at most *depth* folders below each root. Folders a build or a package manager
    makes (``PRUNE_DIRS``) are skipped, and a home is not searched further."""
    from .tools import PRUNE_DIRS

    temporary = _temporary_folders()
    found: list[Path] = []
    looked = 0
    for root in roots:
        stack = [(str(root), 0)]
        while stack and looked < max_folders:
            folder, level = stack.pop()
            try:
                entries = list(os.scandir(folder))
            except OSError:
                continue
            for entry in entries:
                try:
                    if entry.name in PRUNE_DIRS or not entry.is_dir(follow_symlinks=False):
                        continue
                except OSError:
                    continue
                looked += 1
                if entry.name == SESSION_FOLDERS["copilot"]:
                    if _is_copilot_home(folder):
                        found.append(Path(folder))
                    continue
                if level + 1 < depth and os.path.normcase(os.path.realpath(entry.path)) not in temporary:
                    stack.append((entry.path, level + 1))
    return found


def search_now() -> list[ToolHome]:
    """Search for Copilot homes from the homes known now, and remember the ones found."""
    known = [h.path for h in _named_homes() + _load_known() if h.tool == "copilot" and h.path.is_dir()]
    found = [ToolHome("copilot", p, SEARCH_FOUND_BY) for p in search_copilot_homes(search_roots(known))]
    _all_homes(found)
    return found


class _Finder:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._at = 0.0
        self._homes: list[ToolHome] = []
        self._searched = -SEARCH_EVERY_S
        self._searching = False

    def homes(self, refresh_s: float = REFRESH_S) -> list[ToolHome]:
        with self._lock:
            if time.monotonic() - self._at >= refresh_s:
                self._homes = _all_homes()
                self._at = time.monotonic()
                self._start_search()
            return list(self._homes)

    def _start_search(self) -> None:
        """Search in the background once an hour; the next refresh reads the homes it found."""
        if not BACKGROUND_SEARCH or self._searching or time.monotonic() - self._searched < SEARCH_EVERY_S:
            return
        self._searching = True
        self._searched = time.monotonic()
        threading.Thread(target=self._search, name="tool-home-search", daemon=True).start()

    def _search(self) -> None:
        try:
            if search_now():
                with self._lock:
                    self._at = 0.0  # read the new homes at the next call
        except Exception:  # noqa: BLE001 - a failed search must not stop the readers
            log.debug("tool homes: folder search failed", exc_info=True)
        finally:
            self._searching = False


def _named_homes() -> list[ToolHome]:
    """The homes named now: the default, aictl's environment and the running tool processes."""
    homes: list[ToolHome] = []
    for tool, variable in HOME_VARIABLES.items():
        homes.append(ToolHome(tool, default_home(tool), "default"))
        value = os.environ.get(variable)
        if value:
            homes.append(ToolHome(tool, Path(value).expanduser(), "aictl environment"))
    try:
        homes += scan_processes()
    except Exception:  # noqa: BLE001 - a failed scan must not stop the readers
        log.debug("tool homes: process scan failed", exc_info=True)
    return homes


def candidates() -> list[ToolHome]:
    """Every home a source names, before duplicates are merged, with the homes of the known-homes
    file, also one that no longer exists (the readers skip those). Scans now; uses no cache."""
    return _named_homes() + [ToolHome(h.tool, h.path, f"known-homes file ({h.found_by})") for h in _load_known()]


def _all_homes(found: list[ToolHome] = ()) -> list[ToolHome]:
    homes = _named_homes() + list(found)
    known = _load_known()
    homes += [h for h in known if h.path.is_dir()]
    out: list[ToolHome] = []
    keys: set[tuple[str, str]] = set()
    for home in homes:
        key = (home.tool, os.path.normcase(str(home.path)))
        if key not in keys:
            keys.add(key)
            out.append(home)
    _save_known(out, known)
    return out


def known_homes_file() -> Path:
    return platforms.config_dir() / "tool-homes.json"


def _load_known() -> list[ToolHome]:
    """Homes found earlier: a session in a moved home stays readable after its tool exits."""
    try:
        rows = json.loads(known_homes_file().read_text(encoding="utf-8"))
        return [ToolHome(r["tool"], Path(r["path"]), r["found_by"]) for r in rows if r.get("tool") in HOME_VARIABLES]
    except (OSError, ValueError, KeyError, TypeError):
        return []


def _save_known(found: list[ToolHome], known: list[ToolHome]) -> None:
    extra = [h for h in found if h.found_by != "default" and h.path != default_home(h.tool)]
    if {(h.tool, str(h.path)) for h in extra} == {(h.tool, str(h.path)) for h in known}:
        return
    try:
        path = known_homes_file()
        path.parent.mkdir(parents=True, exist_ok=True)
        rows = [{"tool": h.tool, "path": str(h.path), "found_by": h.found_by} for h in extra]
        path.write_text(json.dumps(rows, indent=1), encoding="utf-8")
    except OSError:
        log.debug("tool homes: cannot save %s", known_homes_file(), exc_info=True)


_finder = _Finder()


def homes(tool: str | None = None) -> list[ToolHome]:
    """Every home found for the tool, the default first. Refreshed every few minutes."""
    found = _finder.homes()
    return [h for h in found if tool is None or h.tool == tool]


def session_dirs(tool: str) -> list[Path]:
    """The session folders of every home of the tool that exist."""
    out = []
    for home in homes(tool):
        folder = session_dir(home.path, tool)
        if folder.is_dir() and folder not in out:
            out.append(folder)
    return out
