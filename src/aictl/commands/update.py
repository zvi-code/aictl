# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""``aictl update``: pull the source tree, install only what changed, restart the daemon as it was.

aictl is installed editable (``pipx install -e``), so a pull changes the code that runs. Packages are
installed only when pyproject.toml's dependencies changed (into the running environment, nothing
rebuilt), and the environment is rebuilt only when its entry points or build settings changed.

Imports stay light: on Windows a package this process loaded cannot be replaced by the install.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import click

from .. import daemon_control as dc

# ─── the remembered package index ───────────────────────────────────────────


def _index_file() -> Path:
    from ..platforms import config_dir

    return config_dir() / "index-url"


def remembered_index() -> str | None:
    try:
        value = _index_file().read_text(encoding="utf-8").strip()
    except OSError:
        return None
    return value or None


def remember_index(url: str) -> None:
    """Keep the index for later runs, readable by this user only: the URL can hold credentials."""
    path = _index_file()
    path.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(url + "\n")
    if os.name != "nt":
        os.chmod(path, 0o600)


def forget_index() -> bool:
    try:
        _index_file().unlink()
    except FileNotFoundError:
        return False
    return True


def resolve_index(ctx: click.Context, index_url: str | None, forget: bool) -> str | None:
    """The index for this run. Given on the command line: remembered (or, empty, forgotten). Else the
    AICTL_INDEX_URL environment variable, then the remembered one. Never printed, only its host."""
    from .admin import _is_index_url

    source = ctx.get_parameter_source("index_url")
    if forget or (index_url == "" and source == click.core.ParameterSource.COMMANDLINE):
        if forget_index():
            click.echo("→ The remembered package index is forgotten.")
        return None
    if index_url and not _is_index_url(index_url):
        raise click.BadParameter("must be an http, https or file URL", param_hint="--index-url")
    if index_url and source == click.core.ParameterSource.COMMANDLINE:
        if index_url != remembered_index():
            remember_index(index_url)
            click.echo("→ The package index is remembered for later runs (--index-url '' forgets it).")
        return index_url
    return index_url or remembered_index()


# ─── git ────────────────────────────────────────────────────────────────────


def git(root: Path, *args: str, check: bool = False) -> subprocess.CompletedProcess:
    done = subprocess.run(["git", "-C", str(root), *args], capture_output=True, text=True, timeout=300)
    if check and done.returncode != 0:
        raise click.ClickException(f"git {' '.join(args)} failed: {(done.stderr or done.stdout).strip()}")
    return done


def head(root: Path) -> str:
    return git(root, "rev-parse", "HEAD", check=True).stdout.strip()


def local_edits(root: Path) -> list[str]:
    """Tracked files with changes, staged or not. Files git does not track never block a pull."""
    done = git(root, "status", "--porcelain", "--untracked-files=no", check=True)
    return [line[3:] for line in done.stdout.splitlines() if line.strip()]


def file_at(root: Path, commit: str, path: str) -> str | None:
    done = git(root, "show", f"{commit}:{path}")
    return done.stdout if done.returncode == 0 else None


def source_root() -> Path:
    """The checkout this aictl runs from, wherever the command is run; else the one around the current folder."""
    from ..build_info import source_root as running_root
    from .admin import _find_project_root

    root = running_root() or _find_project_root()
    if root is None or not (root / ".git").exists():
        raise click.ClickException("aictl does not run from a git checkout, so there is nothing to pull. "
                                   "Install it with: pipx install -e <checkout>[all]")
    return root


# ─── what to install ────────────────────────────────────────────────────────

# pyproject.toml settings that change the installed environment itself (its scripts or what is
# packaged): only a reinstall applies them.
_ENVIRONMENT_KEYS = (("project", "name"), ("project", "scripts"), ("project", "gui-scripts"),
                     ("project", "entry-points"), ("build-system",), ("tool", "setuptools"))
_EXTRA = "all"


def _toml(text: str | None) -> dict:
    if not text:
        return {}
    try:
        import tomllib
    except ModuleNotFoundError:  # Python 3.10
        import tomli as tomllib  # type: ignore[no-redef]
    return tomllib.loads(text)


def _get(data: dict, path: tuple[str, ...]):
    for key in path:
        if not isinstance(data, dict):
            return None
        data = data.get(key)
    return data


def _requirements(data: dict) -> list[str]:
    """What an install of ``.[all]`` asks for."""
    project = data.get("project") or {}
    return [*(project.get("dependencies") or ()), *((project.get("optional-dependencies") or {}).get(_EXTRA) or ())]


def install_plan(old_text: str | None, new_text: str | None) -> tuple[str, list[str]]:
    """("none", []), ("packages", requirements to install) or ("reinstall", []) for a pyproject.toml change."""
    if old_text == new_text:
        return "none", []
    old, new = _toml(old_text), _toml(new_text)
    if any(_get(old, path) != _get(new, path) for path in _ENVIRONMENT_KEYS):
        return "reinstall", []
    before = set(_requirements(old))
    added = [req for req in dict.fromkeys(_requirements(new)) if req not in before]
    return ("packages", added) if added else ("none", [])


def editable_install() -> bool | None:
    """Whether aictl is installed editable (its dist-info direct_url.json); None when unknown."""
    from importlib.metadata import PackageNotFoundError, distribution

    try:
        text = distribution("aictl").read_text("direct_url.json")
    except PackageNotFoundError:
        return None
    if not text:
        return False
    try:
        return bool(json.loads(text).get("dir_info", {}).get("editable"))
    except ValueError:
        return None


def install_packages(requirements: list[str], index_url: str | None) -> None:
    """Install into the running environment: no new environment, and aictl's own script is not replaced."""
    from .admin import _install_env, _package_source

    env = _install_env(index_url)
    click.echo(f"→ Installing {', '.join(requirements)} (Python packages: {_package_source(env)})")
    done = subprocess.run([sys.executable, "-m", "pip", "install", *requirements], env=env, check=False)
    if done.returncode != 0:
        raise click.ClickException("the package install failed (see above)")


# ─── restart ────────────────────────────────────────────────────────────────


def _pid_file() -> Path:
    from ..platforms import load_config

    return load_config().effective_pid_file()


def _log_file() -> Path:
    from ..platforms import load_config

    return load_config().effective_log_file()


def find_record(pid_file: Path) -> dict | None:
    record = dc.read_record(pid_file)
    if record is None:
        from ..platforms import load_config

        record = dc.record_from_process(pid_file, load_config().serve_port)
    return record


def restart_from(record: dict, pid_file: Path, *, expect_commit: str | None = None) -> bool:
    args = record["args"]
    roots_label = ", ".join(str(r) for r in (args.get("roots") or ())) or str(args["root"])
    click.echo(f"→ Restarting the daemon on port {args['port']} as it was started ({roots_label})")
    ok = dc.restart(record, pid_file, expect_commit=expect_commit, echo=click.echo)
    if ok:
        click.secho(f"✅ Daemon running: {dc.url_of(args)}" if not args.get("headless")
                    else "✅ Reporting node running", fg="green")
    else:
        click.secho(f"The daemon did not come up. Its log: {_log_file()}", fg="red", err=True)
    return ok


@click.command("restart")
def restart():
    """Stop the daemon and start it again with the arguments and settings it was started with."""
    pid_file = _pid_file()
    record = find_record(pid_file)
    if record is None:
        raise click.ClickException("No start record: start the daemon once with 'aictl daemon serve --daemon ...'.")
    if not restart_from(record, pid_file):
        sys.exit(1)


# ─── update ─────────────────────────────────────────────────────────────────


def _short(sha: str) -> str:
    return sha[:9]


def pull(root: Path) -> tuple[str, str, int]:
    """``git pull --ff-only`` after the checks; (old, new, commits). Raises without changing anything."""
    edits = local_edits(root)
    if edits:
        raise click.ClickException(
            f"{root} has local changes to tracked files, so nothing was pulled:\n  "
            + "\n  ".join(edits[:20]) + ("\n  ..." if len(edits) > 20 else "")
            + "\nCommit or discard them, then run 'aictl update' again.")
    old = head(root)
    done = git(root, "pull", "--ff-only")
    if done.returncode != 0:
        raise click.ClickException(
            "git pull --ff-only did not apply, so nothing changed: "
            + ((done.stderr or done.stdout).strip() or "no fast-forward") + "\n"
            "This checkout has commits that are not on its upstream branch, or has no upstream.")
    new = head(root)
    count = int(git(root, "rev-list", "--count", f"{old}..{new}", check=True).stdout.strip() or 0)
    return old, new, count


def go_back(root: Path, old: str) -> str:
    return f'git -C "{root}" reset --keep {old}'


def apply_update(root: Path, old: str, new: str, *, index_url: str | None) -> bool:
    """Install what the change needs and restart the daemon if one runs. False when the daemon did not come up."""
    plan, requirements = install_plan(file_at(root, old, "pyproject.toml"), file_at(root, new, "pyproject.toml"))
    editable = editable_install()
    if plan != "reinstall" and editable is False:
        click.echo("→ aictl is not installed editable, so the pull does not reach the code that runs: reinstalling once.")
        plan = "reinstall"
    pid_file = _pid_file()
    record = find_record(pid_file)
    was_running = record is not None and dc.running(record, pid_file)

    if plan == "reinstall":
        click.echo("→ pyproject.toml changed how aictl is installed: reinstalling it.")
        from .admin import python_install

        after = dc.aictl_argv("daemon", "restart") if was_running else None
        if was_running and os.name != "nt":
            dc.stop(record, pid_file)
        python_install(root, index_url, after_windows=after)  # on Windows this hands off and exits
    elif plan == "packages":
        if was_running:
            # Nothing the daemon has loaded may be replaced under it (on Windows its files are locked).
            click.echo("→ Stopping the daemon for the package install")
            dc.stop(record, pid_file)
        install_packages(requirements, index_url)
    else:
        click.echo("→ No package changes: nothing to install.")

    if not was_running:
        if record is None:
            click.echo("No daemon start record here: start it with 'aictl daemon serve --daemon ...'.")
        else:
            click.echo("No daemon was running. Start it as before with: aictl daemon restart")
        return True
    if old == new and plan == "none":
        build = dc.build_of(record["args"]["host"], record["args"]["port"]) if not record["args"].get("headless") else None
        if build and build.get("commit") == new:
            click.echo(f"The daemon already runs {_short(new)}.")
            return True
    return restart_from(record, pid_file, expect_commit=new)


# ─── one node, asked by the store (remote_update.py) ───────────────────────


def update_to(target: str, request_id: str | None, index_url: str | None) -> bool:
    """Fast-forward to *target* (checked again here), install, restart; go back when the daemon does not come up.

    With *request_id* the outcome goes to the pending file, which the daemon that starts next reports."""
    from .. import remote_update as R

    def outcome(status: str, message: str) -> None:
        click.echo(f"{status}: {message}")
        if request_id:
            R.write_outcome(status, message)

    root = source_root()
    verdict, why = R.check_target(root, target)
    if verdict == "refused":
        outcome("refused", why)
        return False
    if verdict == "current":
        outcome("updated", why)
        return True
    old = head(root)
    merged = git(root, "merge", "--ff-only", "--quiet", target)
    if merged.returncode != 0:
        outcome("failed", "git merge --ff-only failed: " + (merged.stderr or merged.stdout).strip()[:300])
        return False
    count = int(git(root, "rev-list", "--count", f"{old}..{target}").stdout.strip() or 0)
    commits = f"{count} commit{'s' if count != 1 else ''}"
    click.echo(f"Updated {_short(old)} → {_short(target)}: {commits} ({root}).")
    try:
        ok = apply_update(root, old, target, index_url=index_url)
        problem = f"the daemon did not come up on {_short(target)}; see {_log_file()}"
    except click.ClickException as exc:
        ok, problem = False, exc.message
    if ok:
        outcome("updated", f"{_short(old)} → {_short(target)}, {commits}")
        return True
    # Go back to the code that ran and start it: the daemon that comes up reports the failure.
    git(root, "reset", "--keep", "--quiet", old)
    outcome("failed", f"{problem}; went back to {_short(old)}")
    record = find_record(_pid_file())
    if record is not None:
        restart_from(record, _pid_file(), expect_commit=old)
    return False


def _detach(argv: list[str]) -> None:
    """Run this command again in a process of its own and return: a daemon's stop then cannot end it
    (on Windows ``taskkill /T`` ends a process's children; this one's parent is gone by then)."""
    from .. import remote_update as R

    dc.spawn_background(dc.aictl_argv(*argv), R.log_path())


# ─── the fleet: through this node's dashboard ───────────────────────────────


def _daemon_url() -> str:
    record = dc.read_record(_pid_file())
    if record is not None and not record["args"].get("headless"):
        return dc.url_of(record["args"])
    from ..platforms import load_config

    cfg = load_config()
    return dc.url_of({"host": cfg.serve_host, "port": cfg.serve_port})


def _call(path: str, body: dict | None = None) -> dict:
    import urllib.error
    import urllib.request

    url = _daemon_url() + path
    data = None if body is None else json.dumps(body).encode("utf-8")
    request = urllib.request.Request(url, data=data, method="POST" if body is not None else "GET",
                                     headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(request, timeout=180) as answer:
            return json.loads(answer.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        try:
            message = json.loads(exc.read().decode("utf-8")).get("error") or str(exc)
        except ValueError:
            message = str(exc)
        raise click.ClickException(message)
    except (OSError, ValueError) as exc:
        raise click.ClickException(f"No aictl dashboard answers at {_daemon_url()} ({exc}). "
                                   "Fleet updates go through this node's running dashboard.")


def fleet_status() -> dict:
    body = _call("/api/board/nodes?view=status&scope=fleet")
    if "updates" not in body:
        raise click.ClickException("This node's dashboard reads no shared store: fleet updates need one.")
    return body


FINAL = ("updated", "failed", "refused")


def request_progress(body: dict, request_id: str | None) -> tuple[dict | None, list[tuple[str, str, str]]]:
    """The request (the newest without an id) and, per node it targets, (node, state, message)."""
    requests = body["updates"].get("requests") or []
    request = next((r for r in requests if not request_id or r["request_id"] == request_id), None)
    if request is None:
        return None, []
    results = {r["node_id"]: r for r in request["results"]}
    nodes = request["targets"] or sorted(
        {row["node_id"] for row in body.get("rows") or () if row.get("status") in ("reported", "stale")} | set(results))
    return request, [(node, results[node]["status"] if node in results else "waiting",
                      results[node]["message"] if node in results else "") for node in nodes]


def _print_progress(request: dict, states: list[tuple[str, str, str]]) -> None:
    click.echo(f"Request {request['request_id']}: {request['target_commit'][:9]} on {request['branch'] or '?'}, "
               f"asked on {request['requested_by']}, for {', '.join(request['targets']) or 'every node'}")
    for node, state, message in states:
        click.echo(f"  {node:<28} {state:<9} {message}")


def follow(request_id: str, timeout: float, *, clock, sleep, every: float = 5.0) -> None:
    deadline = clock() + timeout
    shown = None
    while True:
        try:
            request, states = request_progress(fleet_status(), request_id)
        except click.ClickException:
            # This node's own dashboard restarts when it is one of the nodes: keep following.
            request, states = None, []
            if clock() >= deadline:
                raise
        if request is not None and states != shown:
            _print_progress(request, states)
            shown = states
        if request is not None and states and all(state in FINAL for _, state, _ in states):
            if any(state != "updated" for _, state, _ in states):
                sys.exit(1)
            return
        if clock() >= deadline:
            click.echo(f"Not every node reported within {timeout:.0f} s.", err=True)
            sys.exit(2)
        sleep(every)


def fleet(nodes: tuple[str, ...], wait: bool, timeout: float) -> None:
    import time

    preview = _call("/api/board/update", {"dry_run": True, "nodes": list(nodes)})
    answer = _call("/api/board/update", {"nodes": list(nodes), "commit": preview["target_commit"]})
    click.echo(f"Requested {answer['target_commit'][:9]} ({answer['branch']}: {answer['subject']}) "
               f"for {', '.join(answer['nodes']) or 'every node'}: request {answer['request_id']}")
    if wait:
        follow(answer["request_id"], timeout, clock=time.monotonic, sleep=time.sleep)


# ─── the command ────────────────────────────────────────────────────────────


@click.command("update")
@click.option("--index-url", default=None, envvar="AICTL_INDEX_URL",
              help="Install Python packages only from this index; remembered for later runs ('' forgets it).")
@click.option("--forget-index-url", "forget", is_flag=True, help="Forget the remembered package index.")
@click.option("--fleet", "fleet_mode", is_flag=True,
              help="Ask other nodes to update to origin's branch head (through this node's dashboard and the store).")
@click.option("--node", "nodes", multiple=True, metavar="NAME", help="With --fleet: only this node; repeat for more.")
@click.option("--status", "show_status", is_flag=True, help="With --fleet: each node's state of a request.")
@click.argument("request", required=False)
@click.option("--wait", is_flag=True, help="With --fleet: follow until every targeted node reports.")
@click.option("--timeout", type=float, default=600.0, show_default=True, help="Seconds --wait follows.")
@click.option("--to", "target", default=None, hidden=True)
@click.option("--request", "request_id", default=None, hidden=True)
@click.option("--detach", is_flag=True, hidden=True)
@click.pass_context
def update(ctx, index_url, forget, fleet_mode, nodes, show_status, request, wait, timeout, target, request_id, detach):
    """Pull the aictl checkout, install what changed, and restart the daemon with its own arguments.

    \b
    1. Refuses when tracked files have local changes or the pull is not a fast-forward.
    2. git pull --ff-only in the checkout aictl runs from.
    3. Installs only what pyproject.toml's change needs: usually nothing.
    4. Restarts the daemon as it was started and waits until it answers.

    \b
    aictl update --fleet [--node NAME ...] [--wait]   ask the other nodes (each runs the steps above)
    aictl update --fleet --status [REQUEST]           each node's state of the newest (or one) request
    """
    if detach:
        if not target:
            raise click.UsageError("--detach goes with --to.")
        _detach(["update", "--to", target, *(["--request", request_id] if request_id else [])])
        return
    if fleet_mode:
        if show_status:
            found, states = request_progress(fleet_status(), request)
            if found is None:
                raise click.ClickException("No fleet update request found.")
            _print_progress(found, states)
            if wait:
                import time

                follow(found["request_id"], timeout, clock=time.monotonic, sleep=time.sleep)
            return
        fleet(nodes, wait, timeout)
        return
    if nodes or show_status or request:
        raise click.UsageError("--node, --status and REQUEST go with --fleet.")
    index = resolve_index(ctx, index_url, forget)
    if target:
        if not update_to(target, request_id, index):
            sys.exit(1)
        return
    root = source_root()
    old, new, count = pull(root)
    if old == new:
        click.echo(f"Already up to date at {_short(new)} ({root}).")
    else:
        click.echo(f"Updated {_short(old)} → {_short(new)}: {count} commit{'s' if count != 1 else ''} ({root}).")
    if not apply_update(root, old, new, index_url=index):
        if old != new:
            click.echo(f"To go back to the code that ran before: {go_back(root, old)}  then: aictl daemon restart",
                       err=True)
        sys.exit(1)
