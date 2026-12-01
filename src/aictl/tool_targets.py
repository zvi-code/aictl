# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""What a tool call acted on, as a short identifier that is never prose.

These values are kept a year (``tool_invocations``), so they hold names, paths and hosts
only. The command line with its arguments, the search text and the prompt stay in the
14-day text table.

``split_mcp`` is the one place that tells an MCP server and its tool apart, for every
reader and for the board.
"""

from __future__ import annotations

import re
from typing import Any
from urllib.parse import unquote, urlsplit

FILE, COMMAND, URL, SKILL, AGENT, QUERY, OTHER = "file", "command", "url", "skill", "agent", "query", "other"
# A statement run on a tool's own database (Copilot CLI's ``sql`` on the session's session.db).
SQL = "sql"
TARGET_MAX = 1024
TEXT_TARGET_MAX = 500  # a command line, URL or search text kept a year (INPUT_VALUE_MAX_CHARS)
ARG_NAMES_MAX = 300

# ``mcp__<server>__<tool>`` (Claude Code, and the form the Copilot reader writes) and
# ``<server>/<tool>``. ``mcp_<a>_<b>`` is an MCP tool too, but its server cannot be told.
_SERVER_TOOL = re.compile(r"^mcp(__|_|\.|:)|^[\w.-]+/[\w.-]+$")
_SLASH_FORM = re.compile(r"^([\w.-]+)/([\w.-]+)$")
# Claude Code spells a server name in a tool name with this rule ("Claude Browser" -> "Claude_Browser").
_NAME_UNSAFE = re.compile(r"[^A-Za-z0-9_-]")


def is_mcp_name(name: str | None) -> bool:
    return bool(name and _SERVER_TOOL.search(name))


def split_mcp(name: str | None, *, server: str = "", tool: str = "", hint: str = "") -> tuple[str, str]:
    """(server, tool) of an MCP tool call; ("", "") when the call is not one or the name does not say.

    *server* and *tool* are the source's own fields (Copilot's ``mcpServerName`` and
    ``mcpToolName``) and win. *hint* is a server name the source reports beside the call
    (Claude Code's ``attributionMcpServer``): it only decides where the server ends when the
    server part of the name holds ``__`` itself. The server keeps the spelling of the name, so
    one server has one spelling in every row.
    """
    name = name or ""
    if server:
        prefix = f"mcp__{server}__"
        return server, tool or (name[len(prefix) :] if name.startswith(prefix) else name)
    if name.startswith("mcp__"):
        rest = name[5:]
        if hint:
            spelled = _NAME_UNSAFE.sub("_", hint)
            if rest.startswith(spelled + "__") and len(rest) > len(spelled) + 2:
                return spelled, rest[len(spelled) + 2 :]
        head, sep, tail = rest.partition("__")
        return (head, tail) if sep and head and tail else ("", "")
    match = _SLASH_FORM.match(name)
    if match:
        return match.group(1), match.group(2)
    return "", ""


_PREFIX_WORDS = frozenset({"sudo", "env", "time", "nohup", "command", "exec", "nice"})


def program_name(command: str) -> str:
    """The program a command line runs, as the board reads a shell command (``dashboard.shell_program``).

    Setup parts are skipped: ``cd``/``Set-Location``, assignments (``FOO=1``, PowerShell's ``$env:PATH="..."``,
    cmd's ``set``), prefixes (``sudo``, ``env``, ``time``); PowerShell's call operator ``& "C:\\x\\python.exe"`` and
    ``bash -c``/``cmd /c``/``pwsh -Command`` are read through, and ``python -m X`` names X. When the command names
    no plain program (a loop header, a variable), the first word is kept, so a view can group it as a shell construct.
    """
    return command_detail(command)[0]


def command_detail(command: str) -> tuple[str, str, str]:
    """(main program, its subcommand, the chain) of a command line, identifiers only.

    The chain is every program the line runs with its subcommand, in order, joined by ``|`` (``git commit|npm test``),
    at most CHAIN_MAX (shell_program.program_chain). The main program is the first of the chain that is not a helper
    (``cat x | python y.py`` is python; shell_program.main_program); a polling loop stays its waiting word
    (``while``, ``until``); a line that names no plain program keeps its first word, with no subcommand.
    """
    from .dashboard.shell_program import CHAIN_MAX, main_program, program_chain

    word = _first_word(command)
    chain = program_chain(command)
    joined = "|".join(f"{program} {sub}".strip() for program, sub in chain[:CHAIN_MAX])
    # A polling loop stays a waiting command, though its condition runs a program (``while ! curl ...``).
    if word.lower() in _WAITING_WORDS:
        return word, "", joined
    main = main_program(chain)
    return (main[0], main[1], joined) if main is not None else (word, "", joined)


_WAITING_WORDS = frozenset({"while", "until"})

# Tools whose ``query`` is SQL run on the tool's own database: Copilot CLI's ``sql`` (session-state/<id>/session.db).
SQL_TOOLS = frozenset({"sql"})
_SQL_STRING = re.compile(r"'(?:[^']|'')*'")
_SQL_COMMENT = re.compile(r"--[^\n]*|/\*.*?(?:\*/|$)", re.S)
_SQL_IDENT = r"(?:\"[^\"]{1,64}\"|`[^`]{1,64}`|\[[^\]]{1,64}\]|[A-Za-z_][\w$]{0,63})"
_SQL_NAME = rf"{_SQL_IDENT}(?:\s*\.\s*{_SQL_IDENT})?"
_SQL_VERB = re.compile(r"\b(select|insert|update|delete|replace)\b", re.I)
# Where a statement names the tables it touches, by its kind.
_SQL_TABLES = {
    "insert": re.compile(rf"(?is)\binto\s+({_SQL_NAME})"),
    "replace": re.compile(rf"(?is)\binto\s+({_SQL_NAME})"),
    "update": re.compile(rf"(?is)^\s*update\s+(?:or\s+\w+\s+)?({_SQL_NAME})"),
    "delete": re.compile(rf"(?is)\bfrom\s+({_SQL_NAME})"),
    "select": re.compile(rf"(?is)\b(?:from|join)\s+({_SQL_NAME})"),
    "create": re.compile(rf"(?is)^\s*create\s+(?:temp\w*\s+|unique\s+|virtual\s+)*(?:table|view|index|trigger)\s+"
                         rf"(?:if\s+not\s+exists\s+)?(?:{_SQL_NAME}\s+on\s+)?({_SQL_NAME})"),
    "drop": re.compile(rf"(?is)^\s*drop\s+(?:table|view|index|trigger)\s+(?:if\s+exists\s+)?({_SQL_NAME})"),
    "alter": re.compile(rf"(?is)^\s*alter\s+table\s+({_SQL_NAME})"),
}
_SQL_TABLES_MAX = 4


def _sql_name(name: str) -> str:
    """A table name without quotes and without its schema (``main.todos`` is ``todos``), lower case."""
    last = re.split(r"\s*\.\s*", name)[-1]
    return last.strip("\"`[]").lower()


def _top_level(text: str) -> str:
    """The text outside parentheses."""
    depth, kept = 0, []
    for char in text:
        if char == "(":
            depth += 1
        elif char == ")":
            depth = max(0, depth - 1)
        elif depth == 0:
            kept.append(char)
    return "".join(kept)


def sql_statements(query: str) -> list[tuple[str, list[str]]]:
    """(kind, tables) of each statement of a SQL text, in order, identifiers only: the kind is the statement's verb
    in lower case (``select``, ``insert``, ``update``, ``delete``, ``create``...; a ``WITH`` statement is the verb
    after its common table expressions) and the tables are the ones it names (a create index its table), at most
    four each. String literals and comments are left out, so neither a value nor a remark is read as a name."""
    text = _SQL_COMMENT.sub(" ", _SQL_STRING.sub("''", query or ""))
    out: list[tuple[str, list[str]]] = []
    for part in text.split(";"):
        words = part.split()
        if not words:
            continue
        kind = re.sub(r"\W", "", words[0]).lower()[:20]
        if kind == "with":
            # A WITH statement's verb is the first one outside its expressions' parentheses; its tables follow it.
            top = _top_level(part)
            verb = _SQL_VERB.search(top)
            if verb:
                kind, part = verb.group(1).lower(), top[verb.start():]
        rule = _SQL_TABLES.get(kind)
        tables: list[str] = []
        if rule is not None:
            for match in rule.finditer(part):
                name = _sql_name(match.group(1))
                if name and name not in tables:
                    tables.append(name)
            if kind == "select":
                # A comma list after FROM names more tables: "from a, b".
                for match in re.finditer(rf"(?is)\bfrom\s+{_SQL_NAME}((?:\s*,\s*{_SQL_NAME})+)", part):
                    for name in re.findall(_SQL_NAME, match.group(1)):
                        name = _sql_name(name)
                        if name and name not in tables:
                            tables.append(name)
        out.append((kind, tables[:_SQL_TABLES_MAX]))
    return out


def sql_detail(query: str) -> tuple[str, str, str]:
    """(kind, tables, chain) of a SQL text, identifiers only, as a command's (main program, subcommand, chain):
    the kind and tables (joined by ``,``) of its first statement, and every statement's ``kind tables`` joined by
    ``|``, at most eight (``update todos|select todos``)."""
    from .dashboard.shell_program import CHAIN_MAX

    statements = sql_statements(query)
    if not statements:
        return "", "", ""
    chain = "|".join(f"{kind} {','.join(tables)}".strip() for kind, tables in statements[:CHAIN_MAX])
    kind, tables = statements[0]
    return kind, ",".join(tables), chain


def _first_word(command: str) -> str:
    """The first word of the first part that is not setup, without folder, quotes or punctuation; a variable or an
    expression keeps its sigil (``$``), so it is not read as a program name."""
    for part in re.split(r"&&|\|\||;", command):
        words = part.strip().split()
        while words and (re.match(r"^[A-Za-z_][A-Za-z0-9_]*=|^\$[\w:]+\+?=", words[0]) or words[0] in _PREFIX_WORDS):
            words.pop(0)
        if not words or (words[0] == "cd" and part is not command):
            continue
        first = words[0].strip("\"'`()")
        dotnet = re.match(r"^\[([\w.]{1,62})\]", first)
        if dotnet:
            # A .NET static call, ``[System.IO.File]::ReadAllText(...)``: the type it calls.
            return f"[{dotnet.group(1)}]"
        if first.startswith(("$", "[", "@", "{")):
            # A variable or an expression, not a program: keep its sigil so it reads as a shell construct.
            return (first[0] + re.sub(r"[^\w.+-]", "", first.split("=", 1)[0]))[:64]
        return re.sub(r"[^\w.+-]", "", first.replace("\\", "/").rsplit("/", 1)[-1])[:64]
    return "cd" if command.strip().startswith("cd") else ""


# Secrets that a command line or a URL can carry, beyond what ``context_audit._redact`` removes.
_SECRET_PATTERNS = (
    re.compile(r"(?i)(authorization\s*[:=]\s*(?:bearer|basic|token)?\s*)[^\s\"']+"),
    re.compile(r"(?i)(\b(?:bearer|basic)\s+)[A-Za-z0-9._~+/=-]{4,}"),
    re.compile(r"(?i)(\b[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|AUTH|CREDENTIALS?)[A-Z0-9_]*\s*=\s*)"
               r"(\"[^\"]*\"|'[^']*'|[^\s\"']+)"),
    re.compile(r"(?i)(--?(?:token|password|passwd|api-?key|secret|auth)(?:=|\s+))[^\s\"']+"),
    re.compile(r"(?i)(\b-p)(?=\S{4,})\S+"),  # mysql -pSECRET
)
_TOKEN_QUERY = re.compile(r"(?i)(token|key|sig|secret|password|auth|code|credential)")


def redact_secrets(text: str) -> str:
    from .context_audit import _redact

    text = _redact(text)
    for pattern in _SECRET_PATTERNS:
        text = pattern.sub(lambda m: f"{m.group(1)}<redacted>", text)
    return text


def bounded(text: str, limit: int = TEXT_TARGET_MAX) -> tuple[str, int, bool]:
    """(the text redacted and cut to *limit*, its full length, whether it was cut)."""
    text = redact_secrets(" ".join(text.split()))
    return text[:limit], len(text), len(text) > limit


def clean_url(url: str) -> str:
    """A URL without credentials, and without its query when the query looks like it carries a secret."""
    try:
        parts = urlsplit(url.strip())
    except ValueError:
        return ""
    netloc = parts.netloc.rsplit("@", 1)[-1]
    query = "" if _TOKEN_QUERY.search(parts.query) else parts.query
    return parts._replace(netloc=netloc, query=query, fragment="").geturl()


def url_host(url: str) -> str:
    """The host of a URL, lower case, without port or credentials."""
    try:
        host = urlsplit(url.strip()).hostname or ""
    except ValueError:
        return ""
    return host[:255]


_COMMAND_KEYS = ("command", "cmd", "commandLine")
_PATH_KEYS = ("file_path", "filePath", "notebook_path", "path", "dirPath", "uri")
_SKILL_TOOLS = frozenset({"Skill", "skill"})
_AGENT_TOOLS = frozenset({"Agent", "Task", "task", "runSubagent", "run_subagent"})
_AGENT_KEYS = ("subagent_type", "agent_type", "agentName", "agent")
_URL_KEYS = ("url", "urls")
_QUERY_NAME = re.compile(r"(?i)(search|grep|glob|^rg$|find|sql|query|lookup)")
_FETCH_NAME = re.compile(r"(?i)(fetch|browse|web_?page|open_?url)")


def decode_file_uri(value: str) -> str:
    """``file:///c%3A/Users/me/proj`` -> ``c:/Users/me/proj`` (the rule of ``ingesters._common``)."""
    path = unquote(urlsplit(value).path)
    return path[1:] if len(path) > 2 and path[0] == "/" and path[2] == ":" else path


def _first_string(args: dict, keys: tuple[str, ...]) -> str:
    for key in keys:
        value = args.get(key)
        if isinstance(value, str) and value:
            return value
        if isinstance(value, list) and value and isinstance(value[0], str) and value[0]:
            return value[0]
        if isinstance(value, dict):  # VS Code passes some paths as a URI object
            inner = value.get("fsPath") or value.get("path")
            if isinstance(inner, str) and inner:
                return inner
    return ""


def _number(value: Any) -> int | None:
    return value if type(value) is int else None


def describe_call(name: str | None, args: Any, *, keep_text: bool, server_hint: str = "") -> dict[str, Any]:
    """What one tool call acted on, as the year-long columns of ``tool_invocations``.

    ``target_kind`` is file, command, url, skill, agent, query or other. ``target`` is the file
    path, the command line, the URL, the search text, the skill or subagent name, or the MCP
    tool. Command lines, URLs and search text are text: written redacted and bounded only when
    *keep_text*; otherwise ``target`` holds the identifier only (program name, host, "").
    """
    name = name or ""
    args = args if isinstance(args, dict) else {}
    out: dict[str, Any] = {"target_kind": OTHER, "target": "", "target_chars": None, "target_truncated": None,
                           "command_name": "", "url_host": "", "search_path": "", "arg_names": "",
                           "read_offset": None, "read_limit": None, "agent_label": "", "command_sub": "",
                           "command_chain": ""}

    def text(value: str) -> None:
        out["target"], out["target_chars"], out["target_truncated"] = bounded(value)

    if is_mcp_name(name):
        out.update(target=split_mcp(name, hint=server_hint)[1][:TARGET_MAX],
                   arg_names=",".join(sorted(str(k) for k in args))[:ARG_NAMES_MAX])
        out.update(_mcp_deeper(args))
        return out
    if name in _SKILL_TOOLS:
        out.update(target_kind=SKILL, target=_first_string(args, ("skill", "name"))[:TARGET_MAX])
        return out
    if name in _AGENT_TOOLS:
        label = _first_string(args, ("description", "name"))
        out.update(target_kind=AGENT, target=_first_string(args, _AGENT_KEYS)[:TARGET_MAX],
                   agent_label=" ".join(label.split())[:200])
        return out
    if name.lower() in SQL_TOOLS and isinstance(args.get("query"), str):
        # Kept a year as identifiers: the statement kind, the tables, every statement; the SQL itself is text.
        kind, tables, chain = sql_detail(args["query"])
        out.update(target_kind=SQL, command_name=kind, command_sub=tables[:TARGET_MAX], command_chain=chain[:TARGET_MAX])
        if keep_text:
            text(args["query"])
        else:
            out["target"] = kind
        return out
    command = _first_string(args, _COMMAND_KEYS)
    if command:
        main, subcommand, chain = command_detail(command)
        out.update(target_kind=COMMAND, command_name=main, command_sub=subcommand, command_chain=chain)
        if keep_text:
            text(command)
        else:
            out["target"] = out["command_name"]
        return out
    url = _first_string(args, _URL_KEYS)
    if url.startswith(("http://", "https://")):
        out.update(target_kind=URL, url_host=url_host(url))
        if keep_text:
            text(clean_url(url))
        else:
            out["target"] = out["url_host"]
        return out
    path = _first_string(args, _PATH_KEYS + ("paths",))
    path = decode_file_uri(path) if path.startswith("file:") else path
    if _QUERY_NAME.search(name) or (isinstance(args.get("query"), str) and not path):
        out.update(target_kind=QUERY, search_path=path[:TARGET_MAX])
        query = _first_string(args, ("pattern", "query", "regex", "includePattern"))
        if keep_text and query:
            text(query)
        return out
    if path:
        out.update(target_kind=FILE, target=path[:TARGET_MAX])
        offset, limit = _number(args.get("offset")), _number(args.get("limit"))
        start, end = _number(args.get("startLine")), _number(args.get("endLine"))
        span = args.get("view_range")
        if isinstance(span, list) and len(span) == 2 and all(type(v) is int for v in span):
            start, end = span
        if offset is None and start is not None:
            offset = start
            limit = end - start + 1 if end is not None and end >= start else None
        out.update(read_offset=offset, read_limit=limit)
        return out
    patch = args.get("input") or args.get("patch")
    if isinstance(patch, str) and "*** " in patch:
        from .ingesters.call_facts import apply_patch_files

        files = apply_patch_files(patch)
        out.update(target_kind=FILE, target=(files[0][0] if files else "")[:TARGET_MAX])
        return out
    if _FETCH_NAME.search(name):
        out["target_kind"] = URL
    return out


_REPO_PART = re.compile(r"^[A-Za-z0-9_.-]{1,100}$")
_ACTION_KEYS = ("action", "operation", "method", "subcommand")
_ACTION = re.compile(r"^[A-Za-z][\w.:-]{0,63}$")


def _mcp_deeper(args: dict) -> dict[str, str]:
    """What one MCP call did, one step below its server and tool, as identifiers only: the program its command ran
    (``command_name``, by the shell rule), the host of the URL it fetched (``url_host``), the repository it worked
    on (``owner/repo``) or the action it was asked for (``screenshot``), the last two in ``target``."""
    command = _first_string(args, _COMMAND_KEYS)
    if command:
        main, subcommand, chain = command_detail(command)
        return {"command_name": main, "command_sub": subcommand, "command_chain": chain}
    url = _first_string(args, _URL_KEYS)
    if url.startswith(("http://", "https://")):
        host = url_host(url)
        if host:
            return {"url_host": host}
    owner, repo = args.get("owner"), args.get("repo")
    if isinstance(owner, str) and isinstance(repo, str) and _REPO_PART.match(owner) and _REPO_PART.match(repo):
        return {"target": f"{owner}/{repo}"}
    if isinstance(repo, str) and repo.count("/") == 1 and all(_REPO_PART.match(p) for p in repo.split("/")):
        return {"target": repo}
    for key in _ACTION_KEYS:
        value = args.get(key)
        if isinstance(value, str) and _ACTION.match(value):
            return {"target": value}
    return {}


# ─── The detail of a call ────────────────────────────────────────────
# One step below the tool name: what a call ran, delegated to, read or fetched. The same rule is the KQL function
# ``call_detail`` (stores/kusto/view_functions.py) and ``callDetail`` of the UI (ui/src/design/format.ts);
# test/tool_detail_cases.json holds the cases all three pass.

# The tools whose argument is a shell command line, compared without case (ui drawer/shellCommand.ts SHELL_TOOLS).
SHELL_TOOLS = frozenset({
    "bash", "sh", "zsh", "shell", "powershell", "pwsh", "cmd", "run_in_terminal", "exec", "exec_command",
    "shell_command", "local_shell", "run_command", "run_shell_command", "execute_command", "terminal",
})
AGENT_TOOLS = frozenset(name.lower() for name in _AGENT_TOOLS)
SKILL_TOOLS = frozenset(name.lower() for name in _SKILL_TOOLS)
# The kinds of detail: the program a command ran, the subagent type, the skill, the host fetched, and what an MCP
# call did (its program, host, repository or action), and the statement a call ran on a tool's own database (its
# kind and tables: "insert › todos").
PROGRAM, AGENT_TYPE, SKILL_NAME, HOST, MCP, STATEMENT = "program", "agent", "skill", "host", "mcp", "statement"


def call_detail(tool_name: str | None, *, target_kind: str | None = "", target: str | None = "",
                command_name: str | None = "", url_host: str | None = "", mcp_server: str | None = "",
                mcp_tool: str | None = "", command_sub: str | None = "") -> tuple[str, str]:
    """(kind, detail) of a stored call; ("", "") for a tool with no step below its name.

    A call of a kind with an empty detail (a shell call whose command was not recorded) keeps its kind, so it reads
    "Bash › no command recorded" and is never merged into another row.
    """
    name = tool_name or ""
    kind, target, mcp_tool = target_kind or "", target or "", mcp_tool or ""
    lower = name.lower()
    if mcp_server or is_mcp_name(name):
        deeper = "" if not target or target == mcp_tool or name.endswith(("__" + target, "/" + target)) else target
        program = f"{command_name} › {command_sub}" if command_name and command_sub else command_name
        return MCP, program or url_host or deeper
    if kind == AGENT or lower in AGENT_TOOLS:
        return AGENT_TYPE, target
    if kind == SKILL or lower in SKILL_TOOLS:
        return SKILL_NAME, target
    if kind == SQL or lower in SQL_TOOLS:
        return STATEMENT, f"{command_name} › {command_sub}" if command_name and command_sub else command_name or ""
    if kind == COMMAND or lower in SHELL_TOOLS:
        # One step further where the program has a subcommand: "git › commit".
        return PROGRAM, f"{command_name} › {command_sub}" if command_name and command_sub else command_name or ""
    if kind == URL or url_host:
        return HOST, url_host or ""
    return "", ""


def call_target(name: str | None, args: Any, *, server_hint: str = "") -> tuple[str, str]:
    """(kind, target) as kept when no text is kept: identifiers only."""
    found = describe_call(name, args, keep_text=False, server_hint=server_hint)
    return found["target_kind"], found["target"]
