"""Kusto client connections, retries and result conversion."""

from __future__ import annotations

import contextlib
import json
import logging
import math
import threading
import time
from collections.abc import Callable, Iterator, Mapping
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from ...kusto import KustoSettings
    from .ingest import RowIngester
    from .recorded import RecordedKustoClient

QUERY_TIMEOUT = timedelta(seconds=60)
ROWID = "rowid"
VERSION = "_v"


def quote(name: str) -> str:
    """Quote a Kusto identifier."""
    return "['" + name.replace("\\", "\\\\").replace("'", "\\'") + "']"


def _server_message(exc: BaseException) -> str:
    return str(getattr(exc, "message_text", "") or exc)


# A small cluster throttles (HTTP 429) when ingestion commands or queries arrive
# faster than it takes them, and streaming ingestion into a table created moments
# ago can fail inside the service (a 5xx whose error says ``@permanent: false``,
# such as a RowStore "trimmable stream" exception) until its row store is ready.
# Either request is sound and succeeds a little later; wait up to about a minute.
log = logging.getLogger(__name__)
RETRY_DELAYS_S = (0.5, 1.0, 2.0, 4.0, 8.0, 15.0, 30.0)
RETRY_BUDGET_S = 60.0


def _throttled(exc: BaseException) -> bool:
    if type(exc).__name__ == "KustoThrottlingError":
        return True
    response = getattr(exc, "http_response", None)
    status = getattr(response, "status_code", None)
    return status in (429, 503) or "throttled" in str(exc).lower()


def _api_errors(exc: BaseException) -> list:
    errors = []
    for getter in ("get_api_error", "get_api_errors"):
        fn = getattr(exc, getter, None)
        if callable(fn):
            try:
                got = fn()
            except Exception:  # noqa: BLE001 - a malformed error body is not a reason to retry
                got = None
            errors.extend(got if isinstance(got, list) else [got] if got is not None else [])
    return errors


def query_memory_error(exc: BaseException) -> bool:
    parts = [str(exc), _server_message(exc)]
    for error in _api_errors(exc):
        parts.extend(str(getattr(error, attr, "")) for attr in ("code", "description", "message"))
    return any(marker in part.lower() for part in parts for marker in (
        "e_low_memory_condition", "lowmemorycondition", "e_runaway_query", "memory budget", "80da0007",
    ))


def _transient(exc: BaseException) -> bool:
    """Whether the service itself says the request may succeed when repeated."""
    if unreachable_cause(exc) is not None:
        return False  # the cluster is known not to answer: repeating at once only waits again
    if _throttled(exc):
        return True
    if type(exc).__name__ == "KustoAuthenticationError" and "failed to invoke the azure cli" in str(exc).lower():
        return True
    permanence = [e.permanent for e in _api_errors(exc) if getattr(e, "permanent", None) is not None]
    if permanence:
        return not all(permanence)
    response = getattr(exc, "http_response", None)
    status = getattr(response, "status_code", None)
    if status is not None:
        return status >= 500
    return type(exc).__name__ == "KustoNetworkError"


def schema_cache_behind(exc: BaseException) -> bool:
    """Whether streaming ingestion answered from a table schema the database no longer has.

    Each engine node caches the schemas it streams into. For up to a minute and a half
    after ``.create-merge table`` a node may still answer HTTP 400
    ``BadRequest_EntityNotFound`` for the new table. After a reset, which drops a table and
    creates it again under the same name with other column types, a node that still holds
    the dropped table's schema answers HTTP 409
    ``StreamingIngestionMetadataConflictException`` (seen for about two minutes after a
    reset to layout 7). ``ensure_schema`` clears that cache, and a request that still
    meets a stale node succeeds when repeated.
    """
    text = _server_message(exc) + str(exc)
    return "BadRequest_EntityNotFound" in text or "StreamingIngestionMetadataConflictException" in text


def retrying(
    call: Callable[[], Any],
    what: str,
    also: Callable[[BaseException], bool] | None = None,
    *,
    delays: tuple[float, ...] | None = None,
    budget: float | None = None,
    stop: Callable[[BaseException], bool] | None = None,
) -> Any:
    """Run *call*, waiting out throttling and transient service errors before giving up.

    *also* names a failure that is worth repeating for this call only, on top of what
    the service itself marks as transient. *stop* vetoes retries even for those failures.
    Time spent in failed requests consumes
    the retry budget too; an individual request is bounded by its SDK timeout.
    """
    deadline = time.monotonic() + (RETRY_BUDGET_S if budget is None else budget)
    for attempt, delay in enumerate(RETRY_DELAYS_S if delays is None else delays):
        try:
            return call()
        except Exception as exc:  # noqa: BLE001 - only a transient failure is retried; the rest is raised below
            if stop is not None and stop(exc):
                raise
            if not _transient(exc) and not (also is not None and also(exc)):
                raise
            if time.monotonic() + delay >= deadline:
                raise
            # The first failure and the long waits are shown: a start that is slow because
            # the cluster keeps refusing rows must say so in the log.
            say = log.warning if attempt == 0 or delay >= 8 else log.debug
            say(
                "Kusto %s failed transiently (%s); retrying in %.1f s",
                what,
                (_server_message(exc).splitlines() or [type(exc).__name__])[0][:160],
                delay,
            )
            time.sleep(delay)
            if time.monotonic() >= deadline:
                raise
    return call()


_version_lock = threading.Lock()
_last_version_us = 0

def next_version() -> str:
    """A ``_v`` value: now in UTC, strictly later than the last one this process wrote.

    A read keeps the version with the largest ``_v``; two versions of a key written
    in one batch must not tie, or the cluster would pick either.
    """
    global _last_version_us
    with _version_lock:
        us = max(int(time.time() * 1_000_000), _last_version_us + 1)
        _last_version_us = us
    stamp = datetime.fromtimestamp(us // 1_000_000, tz=timezone.utc).replace(microsecond=us % 1_000_000, tzinfo=None)
    return stamp.isoformat(timespec="microseconds") + "Z"


def coerce(value: object, kusto_type: str) -> object:
    """A value for a column of *kusto_type*, converted the way SQLite's type affinity would.

    Kusto drops a JSON value of the wrong type to null, where SQLite would have kept
    it; converting first keeps ``True`` in an INTEGER column as 1 and 5 in a TEXT
    column as ``'5'``.
    """
    if value is None:
        return None
    if kusto_type == "string":
        if isinstance(value, str):
            return value
        if isinstance(value, bool):
            return str(int(value))
        if isinstance(value, (bytes, bytearray, memoryview)):
            return bytes(value).decode("utf-8", errors="replace")
        if isinstance(value, float):
            return repr(value)
        if isinstance(value, (dict, list, tuple)):
            return json.dumps(value)
        return str(value)
    if kusto_type == "long":
        if isinstance(value, bool):
            return int(value)
        if isinstance(value, float) and value.is_integer():
            return int(value)
        if isinstance(value, str):
            try:
                return int(value)
            except ValueError:
                try:
                    f = float(value)
                except ValueError:
                    return value
                return int(f) if f.is_integer() else f
        return value
    if kusto_type == "real":
        if isinstance(value, (bool, int)):
            return float(value)
        if isinstance(value, str):
            try:
                return float(value)
            except ValueError:
                return value
        return value
    if kusto_type == "bool":
        return bool(value)
    return value


def kql_literal(value: object, kusto_type: str) -> str:
    """A KQL literal of *kusto_type*. A JSON string literal is a valid KQL string, escapes included."""
    value = coerce(value, kusto_type)
    if kusto_type == "string":
        return json.dumps("" if value is None else str(value))
    if value is None:
        return f"{kusto_type}(null)"
    if kusto_type == "bool":
        return "true" if value else "false"
    if kusto_type == "datetime":
        if isinstance(value, (int, float)):
            value = datetime.fromtimestamp(value, tz=timezone.utc)
        if isinstance(value, datetime):
            if value.tzinfo is not None:
                value = value.astimezone(timezone.utc).replace(tzinfo=None)
            value = value.isoformat() + "Z"
        return f"datetime({value})"
    if kusto_type == "long" and isinstance(value, int):
        return f"long({value})"
    if isinstance(value, (int, float)):
        f = float(value)
        if math.isnan(f):
            return "real(nan)"
        if math.isinf(f):
            return "real(+inf)" if f > 0 else "real(-inf)"
        return f"real({f!r})" if kusto_type == "real" else f"{kusto_type}({f!r})"
    # Text in a numeric column: Kusto parses it or yields null, as ingestion would.
    return f"{kusto_type}({json.dumps(str(value))})"


def to_python(value: object, kusto_type: str) -> object:
    """A Kusto result value as SQLite would have returned it."""
    if value is None:
        return None
    t = kusto_type.lower()
    if t == "dynamic":
        return json.dumps(value)
    if t == "datetime":
        if isinstance(value, str):
            value = datetime.fromisoformat(value.replace("Z", "+00:00"))
        if isinstance(value, datetime):
            if value.tzinfo is None:
                value = value.replace(tzinfo=timezone.utc)
            return value.timestamp()
        return value
    if t == "timespan":
        return value.total_seconds() if isinstance(value, timedelta) else value
    if t in ("long", "int"):
        return int(value)  # type: ignore[call-overload]
    if t in ("real", "double", "decimal"):
        return float(value)  # type: ignore[arg-type]
    if t == "bool":
        return bool(value)
    if t in ("string", "guid"):
        return str(value)
    return value


_azcli_patch_lock = threading.Lock()
# Guards the Azure CLI token state below. It is never held while az runs.
_azcli_token_lock = threading.Lock()
_azcli_tokens: dict[str, Any] = {}
_azcli_patched = False
# Refresh 2 minutes before expiry (Azure CLI refreshes at ~5 minutes, so a 10-minute
# cutoff in the SDK re-spawned `az` on every request for 5 minutes straight).
_AZCLI_REFRESH_BUFFER_S = 120.0
# No caller waits longer than this for an Azure CLI token, whatever az does. The SDK's own
# 10 s timeout does not bound it on Windows: there az is az.cmd, the timeout kills only
# cmd.exe, and CPython then waits with no timeout for the python.exe that holds the pipes.
_AZCLI_DEADLINE_S = 30.0
# A refused sign-in ("az login" needed, an AADSTS error, az not installed) is raised again
# for this long without running az. This remembers the failure of one external command so
# that every store call does not start az again; it is not a cache of state the user
# changes, so it is kept short: an "az login" is seen within a minute.
_AZCLI_REFUSAL_MEMORY_S = 60.0
_AZCLI_REFUSALS = ("az login", "az account set", "AADSTS", "Azure CLI not found")
_azcli_orig_get_impl: Callable[[Any], dict[str, str] | None] | None = None


def _azcli_scope(provider: Any) -> str:
    return provider._scopes[0] if getattr(provider, "_scopes", None) else getattr(provider, "_kusto_uri", "")


class _AzCliCall:
    """One run of the SDK's az token call, in a worker thread, so a caller can stop waiting for it.

    A run past the deadline is given up: its thread stays blocked until az (or, on Windows,
    the python.exe behind az.cmd) exits, then records its outcome and ends. At most one
    given-up run and one current run exist at a time.
    """

    def __init__(self, provider: Any, scope: str, fetch: Callable[[Any], dict[str, str] | None]) -> None:
        self.scope = scope
        self.started = time.monotonic()
        self.done = threading.Event()
        self.result: dict[str, str] | None = None
        self.error: Exception | None = None
        threading.Thread(target=self._run, args=(provider, fetch), name="azcli-token", daemon=True).start()

    def _run(self, provider: Any, fetch: Callable[[Any], dict[str, str] | None]) -> None:
        global _azcli_refusal
        try:
            self.result = fetch(provider)
        except Exception as exc:  # noqa: BLE001 - handed to the callers that wait for this run
            self.error = exc
        with _azcli_token_lock:
            if self.error is None:
                _azcli_refusal = None
                if getattr(provider, "_az_token", None) is not None and self.scope:
                    _azcli_tokens[self.scope] = provider._az_token
            elif any(text in str(self.error) for text in _AZCLI_REFUSALS):
                _azcli_refusal = _AzCliRefusal(time.monotonic() + _AZCLI_REFUSAL_MEMORY_S, self.error, time.time())
        self.done.set()


@dataclass(frozen=True)
class _AzCliRefusal:
    until: float  # monotonic
    error: Exception
    at: float


_azcli_call: _AzCliCall | None = None  # the current az run
_azcli_abandoned: _AzCliCall | None = None  # an earlier run past its deadline that has not returned
_azcli_refusal: _AzCliRefusal | None = None


def azcli_sign_in_state() -> dict[str, Any] | None:
    """Why Azure CLI sign-in does not work now, for the health payload; None when nothing is known to be wrong."""
    with _azcli_token_lock:
        refusal, call = _azcli_refusal, _azcli_call
    now = time.monotonic()
    if refusal is not None and refusal.until > now:
        return {"state": "refused", "last_error": str(refusal.error), "last_error_at": refusal.at,
                "retry_in_s": round(refusal.until - now, 1)}
    if call is not None and not call.done.is_set() and now - call.started >= _AZCLI_DEADLINE_S:
        return {"state": "not responding", "last_error": f"Azure CLI has not returned a token for {now - call.started:.0f} s",
                "last_error_at": time.time(), "retry_in_s": 0.0}
    return None


def _ensure_azcli_token_cache() -> None:
    """Serialize Azure CLI token acquisition across threads and clients in this process."""
    global _azcli_patched, _azcli_orig_get_impl
    if _azcli_patched:
        return
    with _azcli_patch_lock:
        if _azcli_patched:
            return
        try:
            from azure.kusto.data._token_providers import AzCliTokenProvider, TokenConstants
        except ImportError:
            return

        def _best_token(provider: Any) -> Any:
            scope = provider._scopes[0] if getattr(provider, "_scopes", None) else getattr(provider, "_kusto_uri", "")
            candidates = [
                t
                for t in (getattr(provider, "_az_token", None), _azcli_tokens.get(scope))
                if t is not None and getattr(t, "expires_on", 0)
            ]
            if not candidates:
                return None
            best = max(candidates, key=lambda t: t.expires_on)
            provider._az_token = best
            if scope:
                _azcli_tokens[scope] = best
            return best

        def _cached(provider: Any) -> dict[str, str] | None:
            tok = _best_token(provider)
            if tok is not None and (tok.expires_on - _AZCLI_REFRESH_BUFFER_S) > time.time():
                return {
                    TokenConstants.MSAL_TOKEN_TYPE: TokenConstants.BEARER_TYPE,
                    TokenConstants.MSAL_ACCESS_TOKEN: tok.token,
                }
            return None

        _azcli_orig_get_impl = AzCliTokenProvider._get_token_impl

        def _unexpired(provider: Any) -> dict[str, str] | None:
            # A still-unexpired token in memory is used when az fails, hangs or is refused.
            with _azcli_token_lock:
                tok = _best_token(provider)
            if tok is not None and (tok.expires_on - 15.0) > time.time():
                return {TokenConstants.AZ_TOKEN_TYPE: TokenConstants.BEARER_TYPE, TokenConstants.AZ_ACCESS_TOKEN: tok.token}
            return None

        def _get_token_impl(provider: Any) -> dict[str, str] | None:
            global _azcli_call, _azcli_abandoned
            from azure.kusto.data.exceptions import KustoClientError

            scope = _azcli_scope(provider)
            deadline = _AZCLI_DEADLINE_S
            end = time.monotonic() + deadline
            while True:
                error: Exception | None = None
                with _azcli_token_lock:
                    hit = _cached(provider)
                    if hit is not None:
                        return hit
                    now = time.monotonic()
                    call = _azcli_call
                    if _azcli_refusal is not None and _azcli_refusal.until > now:
                        error = KustoClientError(f"Azure CLI sign-in was refused; it is tried again in "
                                                 f"{_azcli_refusal.until - now:.0f} s: {_azcli_refusal.error}")
                        error.__cause__ = _azcli_refusal.error
                    elif call is not None and not call.done.is_set() and now - call.started >= deadline:
                        if _azcli_abandoned is not None and not _azcli_abandoned.done.is_set():
                            # Two runs have not returned: start no third one until one of them does.
                            error = KustoClientError(f"Azure CLI token call still running after "
                                                     f"{now - _azcli_abandoned.started:.0f} s; not starting another")
                        else:
                            _azcli_abandoned, call = call, None
                    if error is None and (call is None or call.done.is_set()):
                        call = _azcli_call = _AzCliCall(provider, scope, _azcli_orig_get_impl)
                if error is not None:
                    fallback = _unexpired(provider)
                    if fallback is not None:
                        return fallback
                    raise error
                if not call.done.wait(max(0.0, end - time.monotonic())):
                    fallback = _unexpired(provider)
                    if fallback is not None:
                        return fallback
                    raise KustoClientError(f"Azure CLI did not return a token within {deadline:g} s")
                if call.scope != scope:
                    continue  # that run was for another scope; start one for this one
                if call.error is not None:
                    fallback = _unexpired(provider)
                    if fallback is not None:
                        return fallback
                    raise KustoClientError(str(call.error)) from call.error
                return call.result

        AzCliTokenProvider._get_token_from_cache_impl = _cached
        AzCliTokenProvider._get_token_impl = _get_token_impl
        _azcli_patched = True


# ── bounds of one HTTP request ───────────────────────────────────────
#
# The SDK gives requests one number for both waits: the server timeout plus 30 s for a query
# (90 s for ours), and 1 h 1 min for a management command. A connection that the network left
# behind (sleep, a Wi-Fi or VPN change, a load balancer that forgot an idle flow) gives no error;
# a request sent on it waits that whole time, and each other dead connection kept in the pool
# costs the next request the same again. These bounds are set on every SDK session (guard_session).

# Opening a connection: TCP, a proxy's CONNECT and the TLS handshake. A busy development cluster
# took up to 10 s for its TLS handshake alone (measured 2026-11-30, direct and through a proxy).
CONNECT_TIMEOUT_S = 20.0
# The longest wait for an answer on an open connection, whatever the SDK asks for. A request with a
# server timeout below it keeps its own (server timeout + 30 s). A command the client stops waiting
# for still runs to its end in the cluster.
READ_TIMEOUT_MAX_S = 300.0
# A pooled connection left unused this long is not used again: the network may have changed under
# it (a laptop that slept), and Azure's load balancers forget idle flows after 4 minutes without
# saying so. Measured on both the monotonic and the wall clock, as only the wall clock counts a sleep.
POOL_IDLE_MAX_S = 60.0
# TCP keepalive on every connection: a peer that stops answering is found in about
# KEEPALIVE_IDLE_S + KEEPALIVE_INTERVAL_S * KEEPALIVE_COUNT seconds even while a request waits.
# It sees only the first hop: through a proxy, the proxy answers it.
KEEPALIVE_IDLE_S = 15
KEEPALIVE_INTERVAL_S = 5
KEEPALIVE_COUNT = 3


class StoreUnreachable(ConnectionError):
    """The cluster did not answer the last request at the connection level, and has not since.

    While a host is unreachable one request at a time goes to it (a probe); the others fail at
    once with this error instead of each waiting out its own timeout. It is not transient for
    ``retrying``: the caller learns at once that the store does not answer.
    """


def unreachable_cause(exc: BaseException | None) -> StoreUnreachable | None:
    seen = 0
    while exc is not None and seen < 10:
        if isinstance(exc, StoreUnreachable):
            return exc
        exc = exc.__cause__ or exc.__context__
        seen += 1
    return None


class _Reachability:
    """Whether one host answered its last request; at most one request goes to it while it did not."""

    def __init__(self, host: str) -> None:
        self.host = host
        self.lock = threading.Lock()
        self.down_since: float | None = None  # wall clock
        self.last_error: str | None = None
        self.last_error_at: float | None = None
        # Monotonic time of the last sign of life: a new connection opened, or an answer received.
        self.reached_at: float | None = None
        self.probing = False

    def enter(self) -> bool:
        """Return whether this request is the probe of an unreachable host; raise when another one is."""
        with self.lock:
            if self.down_since is None:
                return False
            if self.probing:
                raise StoreUnreachable(
                    f"{self.host} has not answered since {time.strftime('%H:%M:%S', time.localtime(self.down_since))}"
                    f" ({self.last_error}); one request at a time tries it again")
            self.probing = True
            return True

    def release(self) -> None:
        """End a probe that ended with no answer either way (an error not of the network)."""
        with self.lock:
            self.probing = False

    def reached(self) -> None:
        """A new connection to the host opened: it answers, whatever the request on it waits for.

        A probe that is a long query clears the host as soon as it connects, so the other requests do
        not fail for as long as it runs.
        """
        with self.lock:
            self.reached_at = time.monotonic()
            self.down_since = self.last_error = self.last_error_at = None

    def leave(self, probe: bool, error: BaseException | None, started: float | None = None) -> bool:
        """End one request that began at monotonic *started*: *error* None when it got an answer.

        Return whether a failure counts: one that began before the last sign of life waited on a
        connection older than it, and says nothing of the host now.
        """
        with self.lock:
            if probe:
                self.probing = False
            if error is None:
                self.reached_at = time.monotonic()
                self.down_since = self.last_error = self.last_error_at = None
                return False
            if started is not None and self.reached_at is not None and started < self.reached_at:
                return False
            now = time.time()
            if self.down_since is None:
                self.down_since = now
                log.warning("Kusto host %s does not answer: %s", self.host, _brief(error))
            self.last_error, self.last_error_at = _brief(error), now
            return True


def _brief(exc: BaseException) -> str:
    return f"{type(exc).__name__}: {str(exc).splitlines()[0][:200] if str(exc) else ''}"


_reach_lock = threading.Lock()
_reach: dict[str, _Reachability] = {}


def _reachability(host: str) -> _Reachability:
    with _reach_lock:
        state = _reach.get(host)
        if state is None:
            state = _reach[host] = _Reachability(host)
        return state


def transport_state() -> dict[str, Any] | None:
    """The hosts that do not answer now, for the health payload; None when every host answered last."""
    with _reach_lock:
        states = list(_reach.values())
    down = []
    for state in states:
        with state.lock:
            if state.down_since is not None:
                down.append((state.host, state.down_since, state.last_error, state.last_error_at))
    if not down:
        return None
    host, since, error, at = min(down, key=lambda d: d[1])
    return {"state": "unreachable", "hosts": sorted(d[0] for d in down), "since": since,
            "last_error": f"Kusto cluster not reachable since {time.strftime('%H:%M:%S', time.localtime(since))}: "
                          f"{host}: {error}",
            "last_error_at": max(d[3] or 0 for d in down)}


def _keepalive_options() -> list[tuple[int, int, int]]:
    import socket

    options = [(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)]
    idle = getattr(socket, "TCP_KEEPIDLE", None) or getattr(socket, "TCP_KEEPALIVE", None)  # TCP_KEEPALIVE: macOS
    for name, value in ((idle, KEEPALIVE_IDLE_S), (getattr(socket, "TCP_KEEPINTVL", None), KEEPALIVE_INTERVAL_S),
                        (getattr(socket, "TCP_KEEPCNT", None), KEEPALIVE_COUNT)):
        if name is not None:
            options.append((socket.IPPROTO_TCP, name, value))
    # urllib3 sets these on every new socket with no guard: one option this system refuses (an older
    # Windows has the name and not the option) would fail every connection to the cluster.
    try:
        trial = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    except OSError:
        return []
    accepted = []
    with trial:
        for option in options:
            try:
                trial.setsockopt(*option)
            except OSError:
                continue
            accepted.append(option)
    return accepted


def _idle_for(conn: Any) -> float:
    marks = getattr(conn, "_aictl_idle_since", None)
    if marks is None:
        return 0.0
    return max(time.monotonic() - marks[0], time.time() - marks[1])


_pool_classes: dict[str, type] | None = None


def _fresh_pool_classes() -> dict[str, type]:
    """urllib3 pools that do not hand out a connection idle longer than POOL_IDLE_MAX_S."""
    global _pool_classes
    if _pool_classes is None:
        from urllib3.connectionpool import HTTPConnectionPool, HTTPSConnectionPool

        def make(base: type) -> type:
            class Pool(base):  # type: ignore[valid-type, misc]
                def _get_conn(self, timeout: float | None = None) -> Any:
                    conn = super()._get_conn(timeout)
                    if conn is not None and getattr(conn, "sock", None) is not None and _idle_for(conn) > POOL_IDLE_MAX_S:
                        conn.close()  # it connects again when used
                    return conn

                def _put_conn(self, conn: Any) -> None:
                    if conn is not None:
                        conn._aictl_idle_since = (time.monotonic(), time.time())
                    super()._put_conn(conn)

                # A connection that opens is a sign of life of the host (through a proxy too: the
                # proxy answers CONNECT once the host took the connection).
                def _prepare_proxy(self, conn: Any) -> None:
                    super()._prepare_proxy(conn)
                    _reachability(self.host).reached()

                def _validate_conn(self, conn: Any) -> None:
                    opening = getattr(conn, "is_closed", False)
                    super()._validate_conn(conn)
                    if opening and not getattr(conn, "is_closed", True):
                        _reachability(self.host).reached()

            Pool.__name__ = f"Fresh{base.__name__}"
            return Pool

        _pool_classes = {"http": make(HTTPConnectionPool), "https": make(HTTPSConnectionPool)}
    return _pool_classes


def bounded_timeout(timeout: Any) -> tuple[float, float]:
    """(connect, read) seconds for a request the SDK sent with *timeout* (a number, a pair or None)."""
    if isinstance(timeout, tuple):
        connect, read = timeout
    else:
        connect = read = timeout
    connect = CONNECT_TIMEOUT_S if connect is None else min(float(connect), CONNECT_TIMEOUT_S)
    read = READ_TIMEOUT_MAX_S if read is None else min(float(read), READ_TIMEOUT_MAX_S)
    return connect, read


def _guard_adapter(adapter: Any, socket_options: list | None) -> None:
    """Bound every wait of one SDK HTTP adapter, in place, and close its pool when the network failed under it.

    In place, not a new adapter mounted over it: a test or another library that patched the
    adapter's ``send`` keeps its patch, under the bounds.
    """
    import requests

    classes = _fresh_pool_classes()
    if socket_options is not None:
        adapter.socket_options = socket_options  # the SDK's adapter passes these to every new pool
    adapter.init_poolmanager(adapter._pool_connections, adapter._pool_maxsize, block=adapter._pool_block,
                             **({"socket_options": socket_options} if socket_options is not None else {}))
    adapter.poolmanager.pool_classes_by_scheme = classes
    proxy_manager_for, send = adapter.proxy_manager_for, adapter.send

    def bounded_proxy_manager_for(proxy: str, **proxy_kwargs: Any) -> Any:
        fresh = proxy not in adapter.proxy_manager
        if fresh and socket_options is not None:
            proxy_kwargs.setdefault("socket_options", socket_options)
        manager = proxy_manager_for(proxy, **proxy_kwargs)
        if fresh:
            manager.pool_classes_by_scheme = classes
        return manager

    def drop_connections() -> None:
        """Close every pooled connection: after one failed, the others went through the same network."""
        adapter.poolmanager.clear()
        for manager in list(adapter.proxy_manager.values()):
            manager.clear()

    def bounded_send(request: Any, stream: bool = False, timeout: Any = None, **kwargs: Any) -> Any:
        from urllib.parse import urlsplit

        state = _reachability(urlsplit(request.url).hostname or "")
        probe = state.enter()
        started = time.monotonic()
        try:
            response = send(request, stream=stream, timeout=bounded_timeout(timeout), **kwargs)
        except (requests.ConnectionError, requests.Timeout) as exc:
            counted = state.leave(probe, exc, started)
            if counted:
                drop_connections()
            if probe and counted:
                raise StoreUnreachable(f"{state.host} still does not answer: {_brief(exc)}") from exc
            raise
        except BaseException:
            if probe:
                state.release()
            raise
        state.leave(probe, None)
        return response

    adapter.proxy_manager_for = bounded_proxy_manager_for
    adapter.send = bounded_send
    adapter.drop_connections = drop_connections
    adapter._aictl_guarded = True


def guard_session(client: Any) -> None:
    """Bound the adapters of an SDK client's requests session (KustoClient._session); idempotent."""
    session = getattr(client, "_session", None)
    if session is None:
        return
    try:
        from urllib3.connection import HTTPConnection

        options = list(HTTPConnection.default_socket_options or []) + _keepalive_options()
    except Exception:  # noqa: BLE001 - without keepalive the other bounds still hold
        options = None
    for adapter in {id(a): a for a in session.adapters.values()}.values():
        if not getattr(adapter, "_aictl_guarded", False):
            _guard_adapter(adapter, options)


def connection_string(settings: KustoSettings, *, cluster: str | None = None) -> Any:
    """The SDK's connection string builder for the settings' sign-in mode."""
    from azure.kusto.data import KustoConnectionStringBuilder as K

    mode = settings.auth_mode
    endpoint = cluster if cluster is not None else settings.cluster
    if mode == "none":
        return K.with_no_authentication(endpoint)
    if mode == "azcli":
        _ensure_azcli_token_cache()
        return K.with_az_cli_authentication(endpoint)
    if mode == "device":
        return K.with_aad_device_authentication(endpoint)
    if mode == "managed-identity":
        return K.with_aad_managed_service_identity_authentication(endpoint)
    raise ValueError(f"unknown Kusto auth mode {mode!r}")


class KustoClientFactory:
    """Share query clients per destination and ingesters per destination and ingestion settings.

    The SDK clients are thread-safe and hold a connection pool and a token cache;
    one per connection would sign in again on every thread.
    """

    _lock = threading.Lock()
    _clients: dict[tuple[str, str, str], Any] = {}
    _ingesters: dict[tuple[str, str, str, str, tuple[tuple[str, str], ...]], RowIngester] = {}
    _recording: RecordedKustoClient | None = None

    @classmethod
    @contextlib.contextmanager
    def replay(cls, path: str | Path) -> Iterator[RecordedKustoClient]:
        """Use a recording instead of all network clients in this test process."""
        from .recorded import RecordedKustoClient

        recording = RecordedKustoClient(path)
        with cls._lock:
            if cls._recording is not None:
                raise RuntimeError("A Kusto recording is already active")
            cls._recording = recording
        try:
            yield recording
        finally:
            with cls._lock:
                cls._recording = None

    @staticmethod
    def key(settings: KustoSettings) -> tuple[str, str, str]:
        return (settings.cluster, settings.database, settings.auth_mode)

    @classmethod
    def client(cls, settings: KustoSettings) -> Any:
        key = cls.key(settings)
        with cls._lock:
            if cls._recording is not None:
                return cls._recording
            client = cls._clients.get(key)
            if client is None:
                from azure.kusto.data import KustoClient

                from ...health import ObservedKustoClient

                client = cls._clients[key] = ObservedKustoClient(
                    KustoClient(connection_string(settings)), cluster=settings.cluster
                )
            return client

    @classmethod
    def health_objects(cls, settings: KustoSettings) -> tuple[Any, Any]:
        """Return already-created shared clients only, without waiting for discovery."""
        key = (*cls.key(settings), settings.ingestion, tuple(sorted(settings.table_ingestion.items())))
        if not cls._lock.acquire(blocking=False):
            return None, None
        try:
            if cls._recording is not None:
                return cls._recording, cls._recording
            return cls._clients.get(cls.key(settings)), cls._ingesters.get(key)
        finally:
            cls._lock.release()

    @classmethod
    def ingester(cls, settings: KustoSettings) -> RowIngester:
        from .ingest import ingestion_capacity, make_ingester, uses_inline

        client = cls.client(settings)
        key = (*cls.key(settings), settings.ingestion, tuple(sorted(settings.table_ingestion.items())))
        with cls._lock:
            if cls._recording is not None:
                return cls._recording
            ingester = cls._ingesters.get(key)
            if ingester is None:
                slots = ingestion_capacity(client, settings.database) if uses_inline(settings) else None
                ingester = cls._ingesters[key] = make_ingester(settings, client, inline_slots=slots)
            return ingester

    @classmethod
    def native_ingester(cls, settings: KustoSettings, tables: Mapping[str, str] | None = None) -> RowIngester:
        """Use one ingestion attempt per call; the writer owns the retry budget.

        *tables* maps the logical tables the writer names to this node's physical tables.
        """
        from .ingest import InlineIngester, QueuedIngester, StreamingIngester, TableIngester

        client = cls.client(settings)
        with cls._lock:
            if cls._recording is not None:
                return cls._recording
        modes = set(settings.table_ingestion.values())
        ingesters: dict[str, RowIngester] = {}
        if "inline" in modes:
            ingesters["inline"] = InlineIngester(client, settings.database, retry=False)
        if "streaming" in modes:
            ingesters["streaming"] = StreamingIngester(settings, retry=False)
        if "queued" in modes:
            ingesters["queued"] = QueuedIngester(settings, client)
        return TableIngester(settings, ingesters, tables=tables)


class Result:
    """Column names, Kusto types and Python rows of one result table."""

    def __init__(self, names: list[str], types: list[str], rows: list[tuple[Any, ...]]):
        self.names = names
        self.types = types
        self.rows = rows

    @classmethod
    def from_response(cls, response: Any) -> Result:
        tables = getattr(response, "primary_results", None) or []
        if not tables:
            return cls([], [], [])
        table = tables[0]
        names = [c.column_name for c in table.columns]
        types = [str(c.column_type or "string") for c in table.columns]
        rows = [tuple(to_python(v, t) for v, t in zip(row, types, strict=False)) for row in table]
        return cls(names, types, rows)

    def dicts(self) -> list[dict[str, Any]]:
        return [dict(zip(self.names, r, strict=False)) for r in self.rows]
