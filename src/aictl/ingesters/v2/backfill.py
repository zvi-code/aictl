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
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from ... import platforms
from .claude import ClaudeSessionReader
from .codex import CodexSessionReader, read_codex_session_index
from .copilot import (
    _UUID_DIR_RE,
    CopilotSessionReader,
    CopilotStoreV2Reader,
    recursive_folder_signature,
)
from .cursor import DEFAULT_CURSOR_DB, CursorSessionReader
from .observer import SchemaObserver
from .sink import KustoV2Sink, V2Sink
from .vscode import AgentHostReader, VSCodeSessionReader, read_workspace_folder

log = logging.getLogger(__name__)

ALL_TOOLS = frozenset({"copilot", "vscode", "claude", "codex", "cursor"})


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
    return Path.home() / ".claude"


def _default_codex_home() -> Path:
    return Path.home() / ".codex"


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
        self._state: dict[str, Any] = self._load_checkpoint()

    def _load_checkpoint(self) -> dict[str, Any]:
        cp = self.options.checkpoint_path
        if cp is None or not cp.is_file():
            return {"files": {}, "store_watermarks": {}, "event_sessions": []}
        try:
            data = json.loads(cp.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                data.setdefault("files", {})
                data.setdefault("store_watermarks", {})
                data.setdefault("event_sessions", [])
                return data
        except (OSError, ValueError):
            pass
        return {"files": {}, "store_watermarks": {}, "event_sessions": []}

    def _save_checkpoint(self) -> None:
        cp = self.options.checkpoint_path
        if cp is None:
            return
        try:
            cp.parent.mkdir(parents=True, exist_ok=True)
            tmp = cp.with_suffix(cp.suffix + ".tmp")
            tmp.write_text(json.dumps(self._state, indent=2, sort_keys=True), encoding="utf-8")
            tmp.replace(cp)
        except OSError as exc:
            log.warning("v2-backfill: could not persist checkpoint %s: %s", cp, exc)

    def _maybe_flush(self, processed_since_flush: int) -> int:
        if processed_since_flush >= self.options.flush_every_sessions:
            if isinstance(self.sink, KustoV2Sink):
                self.sink.writer.flush()
            self._save_checkpoint()
            return 0
        return processed_since_flush

    def run(self) -> BackfillSummary:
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
        if isinstance(self.sink, KustoV2Sink):
            self.sink.writer.flush()
        self._save_checkpoint()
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
            candidates: list[tuple[float, str, Path]] = []
            try:
                for entry in os.scandir(state_dir):
                    if not entry.is_dir(follow_symlinks=False) or not _UUID_DIR_RE.match(entry.name):
                        continue
                    try:
                        st = entry.stat(follow_symlinks=False)
                        mtime = st.st_mtime
                        ev = Path(entry.path) / "events.jsonl"
                        if ev.is_file():
                            mtime = max(mtime, ev.stat().st_mtime)
                    except OSError:
                        continue
                    if cutoff and mtime < cutoff:
                        continue
                    candidates.append((mtime, entry.name, Path(entry.path)))
            except OSError as exc:
                summary.errors.append(f"copilot scan failed: {exc}")

            candidates.sort(key=lambda x: x[0], reverse=True)
            if self.options.limit_per_tool is not None:
                candidates = candidates[: self.options.limit_per_tool]

            for _, sid, sdir in candidates:
                event_backed.add(sid)
                sig, _, _, _ = recursive_folder_signature(sdir)
                ck_key = f"copilot:{sdir}"
                if files_state.get(ck_key) == sig:
                    summary.copilot_skipped += 1
                    continue
                try:
                    row = reader.read_session_dir(sdir, session_id=sid)
                    if row is not None:
                        summary.copilot_sessions += 1
                        files_state[ck_key] = sig
                        since_flush = self._maybe_flush(since_flush + 1)
                except Exception as exc:  # noqa: BLE001
                    summary.errors.append(f"copilot session {sid}: {exc}")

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
                cdir = ws_entry / "chatSessions"
                if cdir.is_dir():
                    for cf in cdir.glob("*.jsonl"):
                        try:
                            mt = cf.stat().st_mtime
                        except OSError:
                            continue
                        if cutoff and mt < cutoff:
                            continue
                        chat_candidates.append((mt, cf, ws_folder))

                if self.options.include_editing_sessions and (ed_root := ws_entry / "chatEditingSessions").is_dir():
                    for ed in ed_root.iterdir():
                        if not ed.is_dir():
                            continue
                        st_json = ed / "state.json"
                        sig = _file_sig(st_json)
                        if sig and files_state.get(f"vsc-edit:{st_json}") != sig:
                            try:
                                summary.vscode_editing_files += reader.read_editing_session(ed)
                                files_state[f"vsc-edit:{st_json}"] = sig
                            except Exception as exc:  # noqa: BLE001
                                summary.errors.append(f"vscode editing {ed.name}: {exc}")

                ext_dir = ws_entry / "GitHub.copilot-chat"
                if ext_dir.is_dir():
                    if (tr_dir := ext_dir / "transcripts").is_dir():
                        for tf in tr_dir.glob("*.jsonl"):
                            sig = _file_sig(tf)
                            if sig and files_state.get(f"vsc-tr:{tf}") != sig:
                                try:
                                    if reader.read_extension_transcript(tf, workspace_folder=ws_folder) is not None:
                                        summary.vscode_transcripts += 1
                                        files_state[f"vsc-tr:{tf}"] = sig
                                        since_flush = self._maybe_flush(since_flush + 1)
                                except Exception as exc:  # noqa: BLE001
                                    summary.errors.append(f"vscode transcript {tf.name}: {exc}")
                    if self.options.include_debug_logs and (dbg_dir := ext_dir / "debug-logs").is_dir():
                        for df in dbg_dir.rglob("*.jsonl"):
                            sig = _file_sig(df)
                            if sig and files_state.get(f"vsc-dbg:{df}") != sig:
                                try:
                                    summary.vscode_debug_spans += reader.read_debug_log(df, workspace_folder=ws_folder)
                                    files_state[f"vsc-dbg:{df}"] = sig
                                except Exception as exc:  # noqa: BLE001
                                    summary.errors.append(f"vscode debug {df.name}: {exc}")
                        for mf in dbg_dir.rglob("models.json"):
                            sig = _file_sig(mf)
                            if sig and files_state.get(f"vsc-models:{mf}") != sig:
                                reader.read_models_json(mf, project_path=ws_folder or "")
                                files_state[f"vsc-models:{mf}"] = sig
                    summary.vscode_memory_files += reader.read_memory_dir(
                        ext_dir / "memory-tool", project_path=ws_folder or "", scope="workspace_memory"
                    )

        empty_dir = vsc_dir / "globalStorage" / "emptyWindowChatSessions"
        if empty_dir.is_dir():
            for cf in empty_dir.glob("*.jsonl"):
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
            if sig and files_state.get(f"vsc-chat:{cf}") == sig:
                summary.vscode_skipped += 1
                continue
            try:
                if reader.read_chat_session_file(cf, workspace_folder=ws_folder) is not None:
                    summary.vscode_chat_sessions += 1
                    if sig:
                        files_state[f"vsc-chat:{cf}"] = sig
                    since_flush = self._maybe_flush(since_flush + 1)
            except Exception as exc:  # noqa: BLE001
                summary.errors.append(f"vscode chat {cf.name}: {exc}")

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
        candidates: list[tuple[float, Path]] = []
        for proj in proj_root.iterdir():
            if not proj.is_dir():
                continue
            for jf in proj.glob("*.jsonl"):
                if not _UUID_DIR_RE.match(jf.stem):
                    continue
                try:
                    mt = jf.stat().st_mtime
                except OSError:
                    continue
                if cutoff and mt < cutoff:
                    continue
                candidates.append((mt, jf))
        candidates.sort(key=lambda x: x[0], reverse=True)
        if self.options.limit_per_tool is not None:
            candidates = candidates[: self.options.limit_per_tool]

        since_flush = 0
        for _, jf in candidates:
            sig = _file_sig(jf)
            if sig and files_state.get(f"claude:{jf}") == sig:
                summary.claude_skipped += 1
                continue
            try:
                if reader.read_session_file(jf, workflows_dir=wf_dir) is not None:
                    summary.claude_sessions += 1
                    if sig:
                        files_state[f"claude:{jf}"] = sig
                    since_flush = self._maybe_flush(since_flush + 1)
            except Exception as exc:  # noqa: BLE001
                summary.errors.append(f"claude {jf.stem}: {exc}")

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
            candidates: list[tuple[float, Path]] = []
            for rf in list(sess_root.rglob("rollout-*.jsonl")) + list(sess_root.rglob("rollout-*.jsonl.zst")):
                try:
                    mt = rf.stat().st_mtime
                except OSError:
                    continue
                if cutoff and mt < cutoff:
                    continue
                candidates.append((mt, rf))
            candidates.sort(key=lambda x: x[0], reverse=True)
            if self.options.limit_per_tool is not None:
                candidates = candidates[: self.options.limit_per_tool]

            since_flush = 0
            for _, rf in candidates:
                sig = _file_sig(rf)
                if sig and files_state.get(f"codex:{rf}") == sig:
                    summary.codex_skipped += 1
                    continue
                try:
                    row = reader.read_rollout_file(rf, indexed_titles=titles)
                    if row is not None:
                        rollout_sids.add(row["session_id"])
                        summary.codex_sessions += 1
                        if sig:
                            files_state[f"codex:{rf}"] = sig
                        since_flush = self._maybe_flush(since_flush + 1)
                except Exception as exc:  # noqa: BLE001
                    summary.errors.append(f"codex {rf.name}: {exc}")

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
