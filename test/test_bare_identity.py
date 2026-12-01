"""A session named by its bare id in a node or All nodes scope: resolved to its node, never a raw 400.

A link copied from This node, or a session id typed into the address, names a session without its node. The
drawer showed "A valid node-qualified identity is required" with a Retry that could only fail again."""

import json
from types import SimpleNamespace

import pytest

from aictl.dashboard.history_scope import Scope, ScopeError
from aictl.dashboard.scoped_history import bare_candidates, resolve_identity, route


class Reader:
    """The two store views the resolver reads, answered from rows: sessions by id and subagents by id."""

    def __init__(self, sessions=(), agents=()):
        self.sessions, self.agents, self.asked = list(sessions), list(agents), []

    def read(self, view, params):
        self.asked.append((view, params))
        nodes = None if params.get("all_nodes", True) else {params["requested_node"]}
        if view == "sessions.lookup":
            rows = [{"node_id": n, "session_id": s} for n, s in self.sessions
                    if s == params["requested_session"] and (nodes is None or n in nodes)]
        elif view == "agents.resolve":
            rows = [{"node_id": n, "session_id": s, "agent_id": a, "priority": 0} for n, s, a in self.agents
                    if a == params["requested_agent"] and (nodes is None or n in nodes)]
        else:
            raise AssertionError(view)
        return SimpleNamespace(rows=rows, truncated=False)


def test_a_bare_session_id_held_by_one_node_resolves_to_that_node():
    reader = Reader(sessions=[("mini", "198caf9d-1"), ("mini", "other")])
    assert resolve_identity(reader, Scope("fleet"), "198caf9d-1") == ("mini", "198caf9d-1")
    # A node-qualified id is read as it is, with no store read.
    asked = len(reader.asked)
    assert resolve_identity(reader, Scope("fleet"), '["mini","198caf9d-1"]') == ("mini", "198caf9d-1")
    assert len(reader.asked) == asked


def test_a_bare_id_on_several_nodes_lists_them_and_one_on_none_says_so():
    reader = Reader(sessions=[("mini", "s1"), ("laptop", "s1")])
    with pytest.raises(ScopeError) as many:
        resolve_identity(reader, Scope("fleet"), "s1")
    assert many.value.status == 409 and many.value.reason == "ambiguous_identity"
    assert many.value.payload()["candidates"] == [
        {"node_id": "laptop", "id": '["laptop","s1"]'}, {"node_id": "mini", "id": '["mini","s1"]'}]
    with pytest.raises(ScopeError) as none:
        resolve_identity(reader, Scope("fleet"), "missing")
    assert none.value.status == 404 and none.value.reason == "not_found"
    assert "A valid node-qualified identity" not in str(none.value)
    # In one node's scope only that node's session counts.
    assert resolve_identity(reader, Scope("node", "mini"), "s1") == ("mini", "s1")


def test_a_bare_subagent_id_resolves_to_its_session_address():
    reader = Reader(agents=[("mini", "s1", "agent-a1")])
    assert bare_candidates(reader, Scope("fleet"), "agent-a1") == [{"node_id": "mini", "id": '["mini","s1/agent-a1"]'}]


def test_the_resolve_route_answers_the_candidates_and_an_agent_read_of_an_unknown_id_is_not_a_400():
    reader = Reader(sessions=[("mini", "s1"), ("laptop", "s1"), ("mini", "s2")])

    def get(path, **params):
        return route(None, Scope("fleet"), path, "", {k: [v] for k, v in params.items()}, 100.0, reader=reader)

    status, body = get("/api/board/agent/resolve", id="s1")
    assert status == 200 and [c["node_id"] for c in json.loads(body)["candidates"]] == ["laptop", "mini"]
    status, body = get("/api/board/agent/resolve", id="s2")
    assert json.loads(body)["candidates"] == [{"node_id": "mini", "id": '["mini","s2"]'}]
    with pytest.raises(ScopeError) as error:
        get("/api/board/agent", id="nowhere", part="header")
    assert error.value.status == 404
