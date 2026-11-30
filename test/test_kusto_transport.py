"""Bounds of one HTTP request to the cluster: timeouts, dead pooled connections, an unreachable cluster.

A laptop that sleeps, or changes Wi-Fi or VPN, leaves the SDK's pooled connections dead without an
error. The SDK waits on such a connection for its whole read timeout (an hour for a management
command), and each other dead connection in the pool costs the next request the same again.
"""

import time
from types import SimpleNamespace

import pytest
import requests
from azure.kusto.data import KustoClient, KustoConnectionStringBuilder
from azure.kusto.data.exceptions import KustoNetworkError

from aictl.dashboard import runtime_health
from aictl.health import ObservedKustoClient
from aictl.kusto import KustoSettings
from aictl.stores import Store
from aictl.stores.kusto import client as C
from aictl.stores.kusto.reader import KustoReader
from aictl.stores.kusto.writer import KustoWriter

CLUSTER = "https://cluster.kusto.windows.net"
# The SDK sends no sign-in only over http; the bounded adapter is mounted for both schemes.
PLAIN = "http://cluster.kusto.windows.net"
HOST = "cluster.kusto.windows.net"


@pytest.fixture(autouse=True)
def fresh_hosts(monkeypatch):
    monkeypatch.setattr(C, "_reach", {})


class Sent:
    """Stands in for the network under the bounded adapter: records each request, answers as told."""

    def __init__(self, monkeypatch, answer):
        self.calls = []
        self.answer = answer

        def send(adapter, request, stream=False, timeout=None, **kwargs):
            self.calls.append(timeout)
            result = self.answer()
            if isinstance(result, BaseException):
                raise result
            return result

        monkeypatch.setattr(requests.adapters.HTTPAdapter, "send", send)


def observed():
    return ObservedKustoClient(KustoClient(KustoConnectionStringBuilder.with_no_authentication(PLAIN)), cluster=CLUSTER)


def adapter_of(client):
    return client.client._session.get_adapter(CLUSTER)


def request():
    return requests.Request("POST", CLUSTER + "/v2/rest/query").prepare()


def test_a_management_command_waits_minutes_not_an_hour(monkeypatch):
    sent = Sent(monkeypatch, lambda: ValueError("no network in tests"))
    with pytest.raises(KustoNetworkError):
        observed().execute_mgmt("db", ".show tables")
    # The SDK asks for 3630 s on one number, for the connection and for the answer.
    assert sent.calls == [(C.CONNECT_TIMEOUT_S, C.READ_TIMEOUT_MAX_S)]
    assert C.READ_TIMEOUT_MAX_S <= 300 and C.CONNECT_TIMEOUT_S <= 20


def test_a_query_keeps_its_own_shorter_wait():
    assert C.bounded_timeout(90) == (C.CONNECT_TIMEOUT_S, 90.0)
    assert C.bounded_timeout(None) == (C.CONNECT_TIMEOUT_S, C.READ_TIMEOUT_MAX_S)
    assert C.bounded_timeout((3, 20)) == (3.0, 20.0)


def test_connections_carry_tcp_keepalive():
    options = adapter_of(observed()).socket_options
    import socket

    assert (socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1) in options
    assert any(option[2] == C.KEEPALIVE_IDLE_S for option in options)


def test_a_keepalive_option_the_system_refuses_is_left_out(monkeypatch):
    # urllib3 sets the options on every new socket with no guard: a refused one would fail every connection.
    import socket

    class Trial:
        def __init__(self, *_args):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *_exc):
            return False

        def setsockopt(self, _level, _name, value):
            if value == C.KEEPALIVE_INTERVAL_S:
                raise OSError(10042, "Unknown protocol option")

    monkeypatch.setattr(socket, "socket", Trial)
    options = C._keepalive_options()
    assert (socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1) in options
    assert [option[2] for option in options if option[2] != 1] == [C.KEEPALIVE_IDLE_S, C.KEEPALIVE_COUNT]


def test_a_cluster_that_does_not_answer_is_tried_by_one_request_at_a_time(monkeypatch):
    sent = Sent(monkeypatch, lambda: requests.ConnectTimeout("no answer"))
    client = observed()
    with pytest.raises(KustoNetworkError):
        client.execute_query("db", "print 1")
    assert len(sent.calls) == 1
    assert C.transport_state()["state"] == "unreachable"
    assert C.transport_state()["hosts"] == [HOST]
    # Another request is trying the cluster now: this one fails at once, without a network wait.
    assert C._reachability(HOST).enter() is True
    with pytest.raises(KustoNetworkError) as failed:
        client.execute_query("db", "print 1")
    assert C.unreachable_cause(failed.value) is not None
    assert len(sent.calls) == 1


def test_a_failed_probe_says_unreachable_and_an_answer_clears_it(monkeypatch):
    answers = iter([requests.ConnectionError("refused"), requests.ConnectionError("refused"), "answer"])
    Sent(monkeypatch, lambda: next(answers))
    adapter = adapter_of(observed())
    with pytest.raises(requests.ConnectionError):
        adapter.send(request(), timeout=90)  # the first failure is the network's own error: worth one more try
    with pytest.raises(C.StoreUnreachable):
        adapter.send(request(), timeout=90)  # the probe failed too: not worth more
    assert C.transport_state() is not None
    assert adapter.send(request(), timeout=90) == "answer"
    assert C.transport_state() is None
    assert C._reachability(HOST).enter() is False  # every request goes again


class Connecting:
    """A urllib3 connection that opens when the pool validates it."""

    is_verified = proxy_is_verified = True

    def __init__(self):
        self.is_closed = True

    def connect(self):
        self.is_closed = False


def test_a_probe_that_opens_a_connection_lets_the_other_requests_through_at_once():
    state = C._reachability(HOST)
    state.leave(False, requests.ConnectTimeout("no answer"))
    assert state.enter() is True  # the probe: a long query, say
    with pytest.raises(C.StoreUnreachable):
        state.enter()
    pool = C._fresh_pool_classes()["https"](HOST, 443)
    pool._validate_conn(Connecting())  # the probe's new connection opened
    assert C.transport_state() is None
    assert state.enter() is False  # every request goes, while the probe still waits for its answer


def test_a_failure_on_a_connection_older_than_a_sign_of_life_does_not_mark_the_host_down():
    state = C._reachability(HOST)
    started = time.monotonic() - 90  # sent before a laptop slept, on a connection that died with the network
    state.reached()  # after the wake, a new connection opened
    assert state.leave(False, requests.ReadTimeout("no answer"), started) is False
    assert C.transport_state() is None


def test_retrying_does_not_wait_on_an_unreachable_cluster(monkeypatch):
    monkeypatch.setattr(C.time, "sleep", lambda _s: pytest.fail("retrying slept on an unreachable cluster"))
    calls = []

    def call():
        calls.append(1)
        error = KustoNetworkError(CLUSTER)
        error.__cause__ = C.StoreUnreachable("no answer")
        raise error

    with pytest.raises(KustoNetworkError):
        C.retrying(call, "read")
    assert calls == [1]


def test_a_network_failure_closes_every_pooled_connection(monkeypatch):
    Sent(monkeypatch, lambda: requests.ReadTimeout("no answer"))
    adapter = adapter_of(observed())
    adapter.poolmanager.connection_from_url(CLUSTER + "/")
    adapter.poolmanager.connection_from_url("https://other.kusto.windows.net/")
    assert len(adapter.poolmanager.pools) == 2
    with pytest.raises(requests.ReadTimeout):
        adapter.send(request(), timeout=90)
    assert len(adapter.poolmanager.pools) == 0


class FakeConnection:
    def __init__(self):
        self.sock = object()
        self.is_connected = True
        self.closed = False

    def close(self):
        self.closed = True
        self.sock = None


@pytest.mark.parametrize(("monotonic_ago", "wall_ago", "reused"), [
    (5, 5, True),
    (C.POOL_IDLE_MAX_S + 1, C.POOL_IDLE_MAX_S + 1, False),
    # A sleeping laptop: the monotonic clock of macOS stands still, the wall clock does not.
    (5, 3600, False),
])
def test_a_connection_idle_too_long_is_not_used_again(monotonic_ago, wall_ago, reused):
    pool = C._fresh_pool_classes()["https"](HOST, 443, maxsize=1)
    pool.pool.get()  # the empty slot
    conn = FakeConnection()
    pool._put_conn(conn)
    conn._aictl_idle_since = (time.monotonic() - monotonic_ago, time.time() - wall_ago)
    assert pool._get_conn() is conn
    assert conn.closed is (not reused)


class Unreachable:
    """An ingester whose cluster does not answer."""

    def __init__(self):
        self.attempts = 0

    def ingest_lines(self, table, lines):
        self.attempts += 1
        raise KustoNetworkError(CLUSTER) from C.StoreUnreachable("no answer")


def event(n):
    return {"ts": 1_800_000_000.0 + n, "kind": "x", "project": "", "source_key": f"k{n}"}


def test_the_writer_keeps_its_rows_and_tries_once_while_the_cluster_is_unreachable(monkeypatch):
    monkeypatch.setattr(C.time, "sleep", lambda _s: pytest.fail("the writer slept on an unreachable cluster"))
    ingester = Unreachable()
    writer = KustoWriter(ingester, node_id="n1")
    writer.append("events", [event(1)])
    writer.flush()
    table = writer.health()["tables"]["events"]
    assert ingester.attempts == 1
    assert (table["queue_depth"], table["rows_dropped"], table["rows_sent"]) == (1, 0, 0)
    assert table["last_error"]


def test_the_store_health_says_the_cluster_is_unreachable_until_it_answers(monkeypatch):
    monkeypatch.setattr(runtime_health, "_cached_health_data", lambda *_: {"volume": {}, "quality": [], "hooks": {}})
    settings = KustoSettings(CLUSTER)
    reader = KustoReader(ObservedKustoClient(SimpleNamespace()), settings.database, settings=settings)
    store = SimpleNamespace(snapshot=None, history_store=Store(reader=reader))
    state = C._reachability(HOST)
    state.leave(False, requests.ConnectTimeout("no answer"))
    health = runtime_health.compute_health(None, store)["store"]["health"]
    assert health["state"] == "degraded" and "not reachable" in health["last_error"]
    state.leave(False, None)
    health = runtime_health.compute_health(None, store)["store"]["health"]
    assert health["state"] != "degraded"


def test_queued_ingestion_storage_calls_are_bounded(monkeypatch):
    from azure.kusto.ingest import ingest_client as module

    from aictl.stores.kusto.ingest import STORAGE_CLIENT_BOUNDS, bound_storage_clients

    monkeypatch.setattr(module, "BlobServiceClient", module.BlobServiceClient)
    monkeypatch.setattr(module, "QueueServiceClient", module.QueueServiceClient)
    monkeypatch.setattr(module, "_aictl_bounded", False, raising=False)
    bound_storage_clients()
    bound_storage_clients()  # once only
    for client in (module.BlobServiceClient("https://account.blob.core.windows.net"),
                   module.QueueServiceClient("https://account.queue.core.windows.net/?sv=1&sig=2")):
        assert client._config.retry_policy.total_retries == STORAGE_CLIENT_BOUNDS["retry_total"] == 0
        connection = client._pipeline._transport.connection_config
        assert (connection.timeout, connection.read_timeout) == (20, 30)
