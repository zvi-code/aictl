"""Fleet updates: a node takes a request from the store once, refuses what it must not run, and reports.

The git checks run on real repositories in tmp_path. The round trip runs on the replay store: the request is
written by the route, read by each node's poll (update.poll), and the results read back (update.status).
"""

from __future__ import annotations

import json
import subprocess
from types import SimpleNamespace

import pytest

from aictl import remote_update as R

NOW = 1_780_000_000.0


def _git(cwd, *args):
    return subprocess.run(["git", "-C", str(cwd), *args], check=True, capture_output=True, text=True).stdout.strip()


def _commit(repo, name, text):
    (repo / name).write_text(text, encoding="utf-8")
    _git(repo, "add", name)
    _git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", name)
    return _git(repo, "rev-parse", "HEAD")


@pytest.fixture()
def repos(tmp_path):
    origin = tmp_path / "origin"
    origin.mkdir()
    _git(origin, "init", "-q", "-b", "main")
    _commit(origin, "pyproject.toml", "")
    node = tmp_path / "node"
    subprocess.run(["git", "clone", "-q", str(origin), str(node)], check=True)
    return origin, node


class TestCheckTarget:
    def test_a_newer_commit_on_the_tracked_branch_is_taken(self, repos):
        origin, node = repos
        target = _commit(origin, "a.py", "1")
        assert R.check_target(node, target, "main") == ("ok", "")

    def test_a_commit_the_node_already_holds_is_current(self, repos):
        origin, node = repos
        head = _git(node, "rev-parse", "HEAD")
        verdict, why = R.check_target(node, head, "main")
        assert verdict == "current" and head[:9] in why

    def test_refused_when_the_commit_is_not_on_origins_branch(self, repos):
        origin, node = repos
        _git(origin, "checkout", "-q", "-b", "side")
        target = _commit(origin, "side.py", "1")
        _git(origin, "checkout", "-q", "main")
        verdict, why = R.check_target(node, target, "")
        assert verdict == "refused" and "is not on origin/main" in why

    def test_refused_when_it_is_not_a_fast_forward(self, repos):
        origin, node = repos
        target = _commit(origin, "a.py", "theirs")
        _commit(node, "b.py", "mine")
        verdict, why = R.check_target(node, target, "main")
        assert verdict == "refused" and "not a fast-forward" in why

    def test_refused_with_local_edits(self, repos):
        origin, node = repos
        target = _commit(origin, "a.py", "1")
        (node / "pyproject.toml").write_text("edited", encoding="utf-8")
        verdict, why = R.check_target(node, target, "main")
        assert verdict == "refused" and "local changes" in why and "pyproject.toml" in why

    def test_refused_for_another_branch(self, repos):
        origin, node = repos
        target = _commit(origin, "a.py", "1")
        verdict, why = R.check_target(node, target, "release")
        assert verdict == "refused" and "tracks origin/main" in why

    def test_refused_without_a_git_checkout(self, tmp_path):
        assert R.check_target(tmp_path, "a" * 40)[0] == "refused"
        assert R.check_target(None, "a" * 40)[0] == "refused"


class Reader:
    """update.poll answered from a list of requests, as the view does: after the last handled, for this node."""

    def __init__(self, requests):
        self.requests = requests
        self.reads = []

    def read(self, view, params):
        self.reads.append((view, params))
        rows = [r for r in self.requests if r["requested_at"] > params["after_at"]
                and (not r["targets"] or params["requested_node"] in r["targets"])]
        return SimpleNamespace(rows=sorted(rows, key=lambda r: r["requested_at"])[:params["limit"]])


class Writer:
    node_id = "node-b"

    def __init__(self):
        self.rows = []

    def upsert(self, table, rows):
        assert table == R.TABLE
        self.rows += rows

    def flush(self):
        pass


def _request(request_id="r1", at=NOW - 10, targets=()):
    return {"request_id": request_id, "target_commit": "c" * 40, "branch": "main", "requested_by": "node-a",
            "requested_at": at, "targets": list(targets)}


def _poller(tmp_path, reader, writer, *, enabled=True, verdict=("ok", ""), launched=None, commit="b" * 40):
    return R.UpdatePoller(reader, writer, node_id="node-b", root=tmp_path, is_enabled=lambda: enabled,
                          state_dir=tmp_path / "state", clock=lambda: NOW,
                          launch=lambda target, rid, log: (launched if launched is not None else []).append((target, rid)),
                          running_commit=lambda: {"commit": commit}, check=lambda root, target, branch: verdict)


class TestPoller:
    def test_each_request_is_handled_once_also_after_a_restart(self, tmp_path):
        reader, writer, launched = Reader([_request()]), Writer(), []
        poller = _poller(tmp_path, reader, writer, launched=launched)
        assert poller.poll_once()["request_id"] == "r1"
        assert poller.poll_once() is None
        # A new daemon reads the state file: the request is not taken again.
        assert _poller(tmp_path, reader, writer, launched=launched).poll_once() is None
        assert launched == [("c" * 40, "r1")]
        assert [row["status"] for row in writer.rows] == ["seen", "updating"]
        assert poller.status() == {"enabled": True, "polled_at": NOW, "error": None, "handled": "r1"}

    def test_an_opted_out_node_refuses_and_runs_nothing(self, tmp_path):
        writer, launched = Writer(), []
        _poller(tmp_path, Reader([_request()]), writer, enabled=False, launched=launched).poll_once()
        assert [(row["status"], row["message"]) for row in writer.rows] == [("refused", R.OFF_MESSAGE)]
        assert launched == []

    def test_a_refusal_is_the_nodes_result(self, tmp_path):
        writer = Writer()
        _poller(tmp_path, Reader([_request()]), writer, verdict=("refused", "local changes to tracked files: x")).poll_once()
        assert [(row["status"], row["message"]) for row in writer.rows] == [
            ("seen", ""), ("refused", "local changes to tracked files: x")]

    def test_a_request_for_other_nodes_is_not_taken(self, tmp_path):
        writer = Writer()
        assert _poller(tmp_path, Reader([_request(targets=["node-c"])]), writer).poll_once() is None
        assert writer.rows == []

    def test_a_new_node_takes_only_the_requests_of_the_last_day(self, tmp_path):
        reader = Reader([_request("old", at=NOW - R.FIRST_LOOKBACK_S - 1)])
        assert _poller(tmp_path, reader, Writer()).poll_once() is None
        assert reader.reads[0][1]["after_at"] == NOW - R.FIRST_LOOKBACK_S

    def test_the_daemon_that_starts_next_reports_the_outcome(self, tmp_path):
        _poller(tmp_path, Reader([_request()]), Writer()).poll_once()
        R.write_outcome("updated", "bbbbbbbbb → ccccccccc, 3 commits", state_dir=tmp_path / "state")
        writer = Writer()
        _poller(tmp_path, Reader([_request()]), writer, commit="c" * 40).poll_once()
        (row,) = writer.rows
        assert (row["status"], row["commit_before"], row["commit_after"]) == ("updated", "b" * 40, "c" * 40)
        assert row["request_id"] == "r1" and not R.pending_path(tmp_path / "state").exists()

    def test_an_update_that_never_reports_fails_after_the_timeout(self, tmp_path):
        _poller(tmp_path, Reader([_request()]), Writer()).poll_once()
        pending = R.pending_path(tmp_path / "state")
        value = json.loads(pending.read_text())
        pending.write_text(json.dumps({**value, "started_at": NOW - R.PENDING_TIMEOUT_S - 1}))
        writer = Writer()
        _poller(tmp_path, Reader([]), writer).poll_once()
        assert [row["status"] for row in writer.rows] == ["failed"]

    def test_a_failed_poll_is_reported_in_the_status_record(self, tmp_path):
        class Broken:
            def read(self, view, params):
                raise RuntimeError("store unreachable")

        poller = _poller(tmp_path, Broken(), Writer())
        poller.tick()
        assert poller.status()["error"] == "store unreachable"


class NodeWriter:
    """The replay store's writer, as one node: the rows carry its node id."""

    def __init__(self, fixture_writer, node):
        self.inner, self.node_id = fixture_writer, node

    def upsert(self, table, rows):
        self.inner.upsert(table, [{**row, "node_id": self.node_id} for row in rows])

    def flush(self):
        pass


def test_a_request_and_its_results_round_trip_through_the_store(kusto_store, tmp_path, monkeypatch):
    from kusto_replay import FixtureWriter

    from aictl.dashboard import update_route

    fixture = FixtureWriter(kusto_store.facts)
    reader = kusto_store.history_store.reader
    main = SimpleNamespace(history_store=SimpleNamespace(writer=NodeWriter(fixture, "node-a")))
    monkeypatch.setattr(update_route, "_root", lambda: tmp_path)
    # The request id is part of the rows the replayed queries carry: fixed.
    monkeypatch.setattr(update_route, "uuid", SimpleNamespace(uuid4=lambda: SimpleNamespace(hex="0123456789abcdef" * 2)))
    target = {"target_commit": "c" * 40, "branch": "main", "upstream": "origin/main", "commit_time": NOW - 100,
              "subject": "Fix the thing"}
    status, answer = update_route.request_update(main, {"nodes": ["node-b", "node-c"], "commit": "c" * 40}, now=NOW,
                                                 target=lambda root: dict(target))
    assert status == 200 and answer["nodes"] == ["node-b", "node-c"]

    launched = []
    for node, verdict in (("node-b", ("ok", "")), ("node-c", ("refused", "local changes to tracked files: x")),
                          ("node-d", ("ok", ""))):
        poller = R.UpdatePoller(reader, NodeWriter(fixture, node), node_id=node, root=tmp_path,
                                is_enabled=lambda: True, state_dir=tmp_path / node, clock=lambda: NOW + 5,
                                launch=lambda target, rid, log: launched.append(target),
                                running_commit=lambda: {"commit": "b" * 40}, check=lambda root, t, b, v=verdict: v)
        handled = poller.poll_once()
        assert (handled is not None) == (node != "node-d"), node
        if handled:
            assert handled["targets"] == ["node-b", "node-c"] and handled["requested_at"] == NOW
    assert launched == ["c" * 40]

    (request,) = R.status_rows(reader)
    assert (request["request_id"], request["target_commit"], request["requested_by"]) == (
        answer["request_id"], "c" * 40, "node-a")
    assert {r["node_id"]: (r["status"], r["commit_before"]) for r in request["results"]} == {
        "node-b": ("updating", "b" * 40), "node-c": ("refused", "b" * 40)}
    refused = next(r for r in request["results"] if r["node_id"] == "node-c")
    assert refused["message"] == "local changes to tracked files: x" and refused["ts"] == NOW + 5


class TestRoute:
    TARGET = {"target_commit": "c" * 40, "branch": "main", "upstream": "origin/main", "commit_time": NOW,
              "subject": "Fix"}

    def _store(self):
        return SimpleNamespace(history_store=SimpleNamespace(writer=Writer()))

    def _ask(self, monkeypatch, tmp_path, store, body):
        from aictl.dashboard import update_route

        monkeypatch.setattr(update_route, "_root", lambda: tmp_path)
        return update_route.request_update(store, body, now=NOW, target=lambda root: dict(self.TARGET))

    def test_a_dry_run_names_the_commit_and_writes_nothing(self, monkeypatch, tmp_path):
        store = self._store()
        status, answer = self._ask(monkeypatch, tmp_path, store, {"dry_run": True, "nodes": ["Node-B"]})
        assert status == 200 and answer["target_commit"] == "c" * 40 and answer["nodes"] == ["node-b"]
        assert store.history_store.writer.rows == []

    def test_a_commit_that_moved_since_the_confirm_is_not_requested(self, monkeypatch, tmp_path):
        store = self._store()
        status, answer = self._ask(monkeypatch, tmp_path, store, {"commit": "d" * 40})
        assert status == 409 and "confirm again" in answer["error"] and store.history_store.writer.rows == []

    def test_a_request_row_for_every_node(self, monkeypatch, tmp_path):
        store = self._store()
        status, answer = self._ask(monkeypatch, tmp_path, store, {"commit": "c" * 40})
        (row,) = store.history_store.writer.rows
        assert status == 200 and (row["kind"], row["targets"], row["requested_by"]) == ("request", [], "node-b")
        assert row["request_id"] == answer["request_id"]

    def test_a_request_needs_the_confirmed_commit_and_reads_no_git_without_it(self, monkeypatch, tmp_path):
        from aictl.dashboard import update_route

        store = self._store()
        monkeypatch.setattr(update_route, "_root", lambda: tmp_path)
        status, answer = update_route.request_update(store, {}, now=NOW, target=lambda root: pytest.fail("no fetch"))
        assert status == 400 and "dry_run first" in answer["error"] and store.history_store.writer.rows == []

    def test_no_shared_store_no_request(self, monkeypatch, tmp_path):
        status, answer = self._ask(monkeypatch, tmp_path, SimpleNamespace(), {"commit": "c" * 40})
        assert status == 409 and "no shared store" in answer["error"]

    def test_bad_nodes_are_refused(self, monkeypatch, tmp_path):
        status, _ = self._ask(monkeypatch, tmp_path, self._store(), {"nodes": "all", "commit": "c" * 40})
        assert status == 400


def test_the_daemon_starts_the_poll_and_reports_it(monkeypatch):
    from aictl import orchestrator

    started = []
    monkeypatch.setattr(R.UpdatePoller, "start", lambda self: started.append(self) or self)
    monkeypatch.setattr("aictl.node_status.NodeStatus.start", lambda self: self)
    store = SimpleNamespace(history_store=SimpleNamespace(reader=Reader([]), writer=Writer()))
    status = orchestrator._start_node_status(store, lambda: None, lambda: None)
    assert started and status.update_poller is started[0]
    assert status.remote_update()["enabled"] in (True, False)
