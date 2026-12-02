"""Publish evidence collected from session folders, Git, and memory files (Layout 15)."""

import time
from pathlib import Path

from .collection_status import load_state
from .ingesters._common import project_root
from .stores.kusto.writer import content_blob_rows


class SessionEvidence:
    def __init__(self, sessions, state=None, quality=None) -> None:
        self.sessions = sessions
        self.writer = sessions.writer
        self.state = state
        self.quality = quality
        self.manifests = load_state(state)

    def artifact_scans(self) -> dict:
        return {sid: value["folder"]["recursive_signature"] for sid, value in self.manifests.items()
                if "recursive_signature" in value.get("folder", {})}

    def scan_recently(self, sid, now) -> bool:
        return now - self.manifests.get(sid, {}).get("scanned_at", 0) < 300

    def replace_session_artifacts(self, sid, tool, folder, signature, files, total, size) -> bool:
        old = self.manifests.get(sid, {})
        previous = old.get("files", {})
        current = {path: [part, length, mtime] for path, part, length, mtime in files}
        summary = dict(
            session_id=sid,
            tool=tool,
            folder=folder,
            recursive_signature=signature,
            files_total=total,
            bytes_total=size,
        )
        changed = [
            dict(
                session_id=sid,
                tool=tool,
                rel_path=path,
                category=part,
                size_bytes=length,
                mtime=mtime if isinstance(mtime, (int, float)) and mtime >= 86400.0 else None,
            )
            for path, (part, length, mtime) in current.items()
            if previous.get(path) != current[path]
        ]
        removed = [dict(session_id=sid, rel_path=path) for path in previous if path not in current]
        now = time.time()
        if changed:
            self.writer.upsert("session_artifacts", changed)
        if removed:
            self.writer.delete("session_artifacts", removed)
        if summary != old.get("folder"):
            self.writer.upsert("session_folders", [dict(summary, scanned_at=now)])
        self.manifests[sid] = {"files": current, "folder": summary, "scanned_at": now}
        return bool(changed or removed or summary != old.get("folder"))

    def save(self) -> None:
        if self.state is not None:
            self.state.replace(self.manifests)

    def remove_missing_folders(self) -> list[str]:
        removed = []
        for sid, value in list(self.manifests.items()):
            folder = Path(value["folder"]["folder"])
            try:
                folder.stat()
            except FileNotFoundError:
                try:
                    if not folder.parent.is_dir():
                        continue
                except OSError:
                    continue
                self.writer.delete("session_artifacts", [dict(session_id=sid, rel_path=path) for path in value["files"]])
                self.writer.delete("session_folders", [dict(session_id=sid)])
                del self.manifests[sid]
                removed.append(sid)
            except OSError:
                continue
        return removed

    def record_data_quality(self, *args, **kwargs) -> None:
        if self.quality is not None:
            self.quality.record_data_quality(*args, **kwargs)

    def commits(self, sid, cwd, started_at, ended_at) -> None:
        from .analysis.git_attribution import commits_in_window

        rows = commits_in_window(cwd, started_at, ended_at)
        self.publish_commits(sid, cwd, rows)

    def publish_commits(self, sid, cwd, rows) -> None:
        del cwd
        if rows:
            self.writer.append(
                "session_commits",
                [
                    {
                        "session_id": sid,
                        "sha": row["sha"],
                        "ts": row.get("ts") or time.time(),
                        "tool": row.get("tool") or "",
                        "agent_id": row.get("agent_id") or "",
                        "basis": row.get("basis") or "window",
                        "author_name": row.get("author_name") or "",
                        "author_email": row.get("author_email") or "",
                        "subject": row.get("subject") or "",
                    }
                    for row in rows
                    if row.get("sha")
                ],
            )

    def memory(self, sid, project_hash, phase, ts, cwd) -> int:
        from .memory_snapshot import _iter_memory_files, _read_text, _sha256

        project = project_root(cwd)
        keep = bool(self.sessions.keeps_text())
        version_rows = []
        blob_rows = []
        seen_blobs: set[str] = set()
        for path, source in _iter_memory_files(project_hash):
            content = _read_text(source)
            sha = _sha256(content)
            blob_hash = None
            if keep and content:
                digest, chunks = content_blob_rows(content, content_kind="memory_snapshot", first_seen_at=ts)
                blob_hash = digest
                if digest not in seen_blobs:
                    seen_blobs.add(digest)
                    blob_rows.extend(chunks)
            version_rows.append({
                "path": path,
                "ts": ts,
                "project_path": project,
                "session_id": sid,
                "origin": "memory_snapshot",
                "mechanism": phase,
                "state": "snapshot",
                "blob_hash": blob_hash,
                "content_hash": sha,
                "size_bytes": len(content.encode("utf-8", errors="replace")),
                "lines": content.count("\n") + int(bool(content) and not content.endswith("\n")),
            })
        if blob_rows:
            self.writer.append("content_blobs", blob_rows)
        if version_rows:
            self.writer.append("workspace_file_versions", version_rows)
        return len(version_rows)
