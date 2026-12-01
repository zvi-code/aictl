# aictl - Cross-platform AI Tool Context Control + Dashboard
# Copyright (c) 2026 Zvi Schneider. MIT License.
"""The program a shell command line ran first, by the rule of the UI's ``drawer/shellCommand.ts``.

The UI names a shell call by ``programOf``; the board counts a call as a test run by the same
reading, so both sides agree on what a command ran. Pure and conservative: when the text does
not name a program plainly, the answer is None. Rules, for each part of the command split at
``;``, ``&&``, ``||``, ``|``, ``&`` and new lines:

- a part that only sets a variable or changes the folder (``cd``, ``pushd``...) is setup;
- leading assignments, ``sudo``, ``env``, ``time``, ``nohup``, ``exec``, ``command``, ``builtin``,
  the shell keywords and a subshell ``(`` are skipped;
- ``bash -c '...'``, ``sh -c``, ``cmd /c``, ``pwsh -Command`` are read again from the inner command;
- the program is the base name of the first word without a Windows ending; ``python -m X`` names X;
- a first word that is not a plain name (a variable, an expression, a loop header) is unknown.

Heredoc bodies are skipped, so a script fed to ``python3 - <<EOF`` is not read as commands.
"""

from __future__ import annotations

import functools
import re
from dataclasses import dataclass

_SEPARATORS = {";", "&&", "||", "|", "&", "\n"}
_PREFIXES = {"sudo", "env", "time", "nohup", "exec", "command", "builtin", "if", "then", "do", "else", "elif",
             "while", "until", "!", "{", "try"}
_ENDS = {"fi", "done", "esac", "}", "end"}
_FOLDER = {"cd", "pushd", "popd", "set-location", "sl", "chdir"}
_SHELLS = {"bash", "sh", "zsh", "dash", "ksh", "fish"}
_POWERSHELLS = {"pwsh", "powershell"}
_PYTHONS = {"python", "python3", "py"}
_NAME = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_.+-]*$")
_ASSIGN = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")
_PYTHON_FLAG = re.compile(r"^-(\d[\d.]*(-\d+)?|[uBEsSIOqdv]+)$")
_HEREDOC = re.compile(r"^<<-?\s*(['\"]?)([A-Za-z_][\w-]*)\1")


@dataclass(frozen=True, slots=True)
class _Word:
    text: str
    quoted: bool


def _tokenize(source: str) -> list[_Word | str]:
    """Words and separators (plain strings) of a command line, with quotes and heredocs kept whole."""
    tokens: list[_Word | str] = []
    word, quoted, started = "", False, False
    heredoc: str | None = None

    def flush() -> None:
        nonlocal word, quoted, started
        if started:
            tokens.append(_Word(word, quoted))
        word, quoted, started = "", False, False

    def op(value: str) -> None:
        flush()
        tokens.append(value)

    i, n = 0, len(source)
    while i < n:
        c = source[i]
        nxt = source[i + 1] if i + 1 < n else ""
        if c == "@" and nxt in ("'", '"') and not started:
            close = source.find(f"\n{nxt}@", i + 2)
            end = n if close < 0 else close + 3
            word += source[i:end]
            quoted = started = True
            i = end
            continue
        if c in ("'", '"'):
            j = i + 1
            while j < n and source[j] != c:
                if c == '"' and source[j] in ("\\", "`"):
                    j += 1
                j += 1
            if not started:
                quoted = True
            word += source[i + 1:j]
            started = True
            i = j + 1
            continue
        if c == "\\" and nxt and nxt != "\n" and not re.match(r"[A-Za-z0-9 _.-]", nxt):
            word += nxt
            started = True
            i += 2
            continue
        if c == "\n":
            op("\n")
            i += 1
            if heredoc is not None:
                lines = source[i:].split("\n")
                skip, found = 0, False
                for line in lines:
                    skip += len(line) + 1
                    if line.strip() == heredoc:
                        found = True
                        break
                i = i + skip if found else n
                heredoc = None
            continue
        if c in (" ", "\t", "\r"):
            flush()
            i += 1
            continue
        if c == "<" and nxt == "<" and source[i + 2:i + 3] != "<":
            match = _HEREDOC.match(source[i:])
            if match:
                heredoc = match.group(2)
                flush()
                i += len(match.group(0))
                continue
        if c == "&" and nxt == "&":
            op("&&")
            i += 2
            continue
        if c == "|" and nxt == "|":
            op("||")
            i += 2
            continue
        if c in ("|", ";"):
            op(c)
            i += 1
            continue
        if c == "&":
            prev = source[i - 1] if i else ""
            if prev in (">", "<") or nxt == ">":
                word += c
                started = True
                i += 1
                continue
            last = tokens[-1] if tokens else None
            op("call" if not started and (last is None or isinstance(last, str)) else "&")
            i += 1
            continue
        if c in ("(", ")") and not started:
            op(c)
            i += 1
            continue
        word += c
        started = True
        i += 1
    flush()
    return tokens


def _parts(tokens: list[_Word | str]) -> list[tuple[list[_Word], bool]]:
    parts: list[tuple[list[_Word], bool]] = []
    words: list[_Word] = []
    call = False
    for token in tokens:
        if isinstance(token, str):
            if token in _SEPARATORS:
                if words or call:
                    parts.append((words, call))
                words, call = [], False
            elif token == "call":
                call = True
            continue
        words.append(token)
    if words or call:
        parts.append((words, call))
    return parts


def _base(word: str) -> str:
    return re.sub(r"\.(exe|cmd|bat|com|ps1)$", "", re.split(r"[\\/]", word)[-1], flags=re.I)


def _read(words: list[_Word], call: bool, depth: int):
    """("program", name, the words after it) | ("inner", text) | "setup" | "unknown"."""
    words = list(words)
    while words and not words[0].quoted and (_ASSIGN.match(words[0].text) or words[0].text.lower() in _PREFIXES):
        words.pop(0)
    if not words:
        return "unknown" if call else "setup"
    first = words[0]
    lower = first.text.lower()
    if not first.quoted and lower in _ENDS:
        return "setup"
    if not first.quoted and first.text.startswith("$"):
        # Board addition: PowerShell's ``$env:PATH += ";C:\x"`` also only sets a variable.
        sets = (len(words) > 1 and words[1].text in ("=", "+=")) or re.match(r"^\$[\w:]+\s*\+?=", first.text)
        # PowerShell's ``$p = Start-Process dotnet`` keeps what a program printed: the program is what runs.
        if sets and len(words) > 2 and words[1].text == "=" and not words[2].quoted and re.match(r"^[A-Za-z]", words[2].text):
            return _read(words[2:], False, depth)
        if sets:
            return "setup"
        # Board addition: an interpreter in a variable, ``$PY -m pytest``, plainly names its module.
        if re.match(r"^\$\{?\w+\}?$", first.text) and len(words) > 2 and words[1].text == "-m" and _NAME.match(words[2].text):
            return ("program", words[2].text, [w.text for w in words[3:]])
        return "unknown"
    if not first.quoted and re.match(r"^\[[^\]]*\]", first.text):
        return "unknown"
    name = _base(first.text)
    key = name.lower()
    if not call and key in _FOLDER:
        return "setup"
    if not first.quoted and re.match(r"^(for|foreach|case|select|function)$", key):
        return "unknown"
    rest = words[1:]
    if depth < 3 and key in _SHELLS:
        flag = next((k for k, w in enumerate(rest, 1) if not w.quoted and re.match(r"^-[a-z]*c[a-z]*$", w.text)), 0)
        if flag and flag + 1 <= len(rest):
            return ("inner", words[flag + 1].text)
    if depth < 3 and key == "cmd":
        flag = next((k for k, w in enumerate(rest, 1) if re.match(r"^/[ck]$", w.text, re.I)), 0)
        if flag and len(words) > flag + 1:
            return ("inner", " ".join(f'"{w.text}"' if w.quoted else w.text for w in words[flag + 1:]))
    if depth < 3 and key in _POWERSHELLS:
        flag = next((k for k, w in enumerate(rest, 1) if re.match(r"^-(c|command)$", w.text, re.I)), 0)
        if flag and len(words) > flag + 1:
            tail = words[flag + 1:]
            return ("inner", tail[0].text if len(tail) == 1 else " ".join(f"'{w.text}'" if w.quoted else w.text for w in tail))
    if depth < 3 and key in _POWERSHELLS:
        # ``powershell -File .\build.ps1`` runs the script.
        script = next((k for k, w in enumerate(rest, 1) if re.match(r"^-(f|file)$", w.text, re.I)), 0)
        if script and len(words) > script + 1 and _NAME.match(_base(words[script + 1].text)):
            return ("program", _base(words[script + 1].text), [w.text for w in words[script + 2:]])
    if key in _PYTHONS:
        # ``py -3 -m pytest``, ``python -u -m pytest``: flags without a value before ``-m``.
        at = 1
        while at < len(words) and _PYTHON_FLAG.match(words[at].text):
            at += 1
        if len(words) > at + 1 and words[at].text == "-m" and _NAME.match(words[at + 1].text):
            return ("program", words[at + 1].text, [w.text for w in words[at + 2:]])
    if not name or not _NAME.match(name):
        return "unknown"
    return ("program", name, [w.text for w in rest])


def _first(command: str, depth: int) -> tuple[str, tuple[str, ...]] | None:
    for words, call in _parts(_tokenize(command)):
        read = _read(words, call, depth)
        # Board addition: cmd's ``set A=b &&`` only sets a variable, as ``run_label`` already reads it.
        if _setup_part(read):
            continue
        if read == "unknown":
            return None
        if read[0] == "inner":
            # Board addition: ``cmd /c "a && b"`` passes one quoted command; read inside the quotes (as _label_words).
            inner = read[1].strip()
            if len(inner) > 1 and inner[0] == inner[-1] and inner[0] in "'\"":
                inner = inner[1:-1]
            return _first(inner, depth + 1)
        return read[1], tuple(read[2])
    return None


@functools.lru_cache(maxsize=65536)
def first_program(command: str | None) -> tuple[str, tuple[str, ...]] | None:
    """The program a command line ran first and the words after it; None when not plain (``programOf``)."""
    # Board addition: ``V=$(mktemp -d)`` sets a variable from a command; it is setup, not a program.
    text = _ASSIGN_FROM_COMMAND.sub(" ", (command or "")).strip()
    return _first(text, 0) if text else None


_ASSIGN_FROM_COMMAND = re.compile(r"(?<![\w$])[A-Za-z_][A-Za-z0-9_]*=\$\([^()]*\)")


# ─── Every program of a chain, and its subcommand ────────────────────
# A command line is a chain: every part split at ``;``, ``&&``, ``||``, ``|``, ``&`` and new lines, the
# commands inside ``$( )`` and backticks, the blocks of ``{ }`` (``try { X }``, ``foreach (...) { X }``) and the
# conditions joined by PowerShell's ``-and`` / ``-or``. Setup parts (folder changes, assignments, ``export``, cmd's
# ``set``) and loop and condition headers that run nothing plainly are passed over; ``do X``, ``then X``, ``else X``,
# ``while ! X`` read X. ui/src/drawer/shellCommand.ts ``chainOf`` is the same rule; test/tool_detail_cases.json the cases.

CHAIN_MAX = 8
_BLOCK = {"{", "}", "-and", "-or", "-not"}
_KEYWORDS = {"try", "catch", "finally", "else", "elseif", "then", "do", "export", "declare", "local", "readonly",
             "typeset", "trap"}
_SUBSTITUTION = re.compile(r"\$\(|`")
# The helpers a chain feeds or waits with: the main program of a chain is its first program that is none of them,
# else its first program (``grep x f | head`` is grep; ``sleep 5; curl`` is curl; ``cat x | python y.py`` is python).
HELPERS = frozenset({
    "cat", "echo", "printf", "sleep", "grep", "egrep", "rg", "head", "tail", "ls", "pwd", "true", "false", "wc", "which",
    "date", "sort", "uniq", "tee", "cut", "tr", "nl", "less", "more", "clear", "test", "[", "type", "where",
    "write-host", "write-output", "out-null", "out-string", "select-object", "format-table", "format-list",
    "start-sleep", "get-date", "measure-object", "sort-object", "where-object", "test-path",
})
# Programs whose first word names what they do; two words where the first only names a group.
_SUB_ONE = frozenset({
    "git", "gh", "npm", "pnpm", "yarn", "bun", "cargo", "dotnet", "docker", "podman", "kubectl", "helm", "go", "pip",
    "pip3", "uv", "poetry", "pipx", "conda", "brew", "apt", "apt-get", "winget", "choco", "scoop", "terraform", "ruff",
    "deno", "rustup", "systemctl", "launchctl", "copilot", "claude", "codex", "aictl", "mvn", "gradle", "gradlew",
    "swift", "flutter", "pulumi", "vercel", "firebase", "wrangler", "kind", "minikube", "nix", "port", "snap", "tsc",
})
_SUB_TWO = {
    "git": {"worktree", "stash", "remote", "submodule", "notes", "bisect", "lfs", "sparse-checkout"},
    "gh": {"pr", "issue", "run", "repo", "release", "workflow", "gist", "auth", "secret", "label", "project", "cache",
           "codespace", "ruleset", "variable", "extension", "search", "org", "ssh-key", "gpg-key", "attestation"},
    "docker": {"compose", "container", "image", "network", "volume", "buildx", "system", "context", "builder"},
    "podman": {"compose", "container", "image", "network", "volume", "system", "machine"},
    "uv": {"pip", "tool", "python", "cache", "self"},
    "go": {"mod", "work", "tool"},
    "dotnet": {"tool", "new", "nuget", "workload", "sln", "dev-certs"},
    "npm": {"run", "run-script", "exec", "cache", "config"},
    "pnpm": {"run", "exec", "store"},
    "yarn": {"run", "workspace", "cache", "config"},
    "bun": {"run", "x", "pm"},
    "cargo": {"run"},
    "poetry": {"run", "env", "self", "source", "cache"},
    "kubectl": {"config", "rollout", "create", "set", "auth"},
    "helm": {"repo", "plugin"},
    "conda": {"env"},
    "pipx": {"run"},
    "terraform": {"state", "workspace"},
}
# Programs named by group and command words up to the first flag: ``az account show``, ``gcloud compute instances list``.
_SUB_WORDS = {"az": 3, "gcloud": 4, "aws": 2}
_LAUNCH = frozenset({"npx", "bunx", "pnpx"})
_VALUE_FLAGS = {"git": {"-C", "-c", "--git-dir", "--work-tree", "--namespace"}, "make": {"-C", "-f", "-j", "-l", "-o"},
                "gmake": {"-C", "-f", "-j", "-l", "-o"}, "docker": {"-H", "--context", "-c", "--host"},
                "kubectl": {"-n", "--namespace", "--context", "-l"}, "cargo": {"-C", "-Z"}, "dotnet": set(),
                "npm": {"--prefix", "-w", "--workspace"}, "pnpm": {"-C", "--dir", "--filter", "-F"},
                "yarn": {"--cwd"}, "uv": {"--directory", "--project"}}
_SUB_WORD = re.compile(r"^[A-Za-z][\w:.@/+-]{0,63}$")


def _args(program: str, args: list[str]) -> list[str]:
    """The words of *args* that are not flags or the values of flags."""
    value = _VALUE_FLAGS.get(program, set())
    words, skip = [], False
    for word in args:
        if skip:
            skip = False
            continue
        if word in value:
            skip = True
            continue
        if word.startswith("-") or word.startswith(">") or word.startswith("<") or re.match(r"^\d*[<>]", word):
            continue
        words.append(word)
    return words


def subcommand(program: str, args: list[str] | tuple[str, ...]) -> str:
    """What *program* was asked to do, as identifiers only: ``commit`` (git), ``pr create`` (gh), ``account show`` (az),
    ``run build`` (npm), the target of make, the package of npx; "" for a program with none (grep, sed, a cmdlet)."""
    key = _base(program).lower()
    words = [w.rstrip(");") for w in _args(key, list(args))]
    if not words:
        return ""
    if key in _SUB_WORDS:
        out = []
        for word in args:
            if word.startswith("-") or not _SUB_WORD.match(word) or len(out) >= _SUB_WORDS[key]:
                break
            out.append(word)
        return " ".join(out)
    if key in ("make", "gmake", "nmake", "just", "task", "rake"):
        target = next((w for w in words if "=" not in w), "")
        return target if _SUB_WORD.match(target) else ""
    if key in _LAUNCH:
        return _base(words[0]) if _SUB_WORD.match(_base(words[0])) else ""
    if key not in _SUB_ONE:
        return ""
    first = words[0]
    if not _SUB_WORD.match(first) or "/" in first or "." in first and key not in ("npm", "pnpm", "yarn", "bun"):
        return ""
    if first in _SUB_TWO.get(key, ()) and len(words) > 1 and _SUB_WORD.match(words[1]) and "/" not in words[1]:
        return f"{first} {words[1]}"
    return first


def _segments(words: list[_Word]) -> list[list[_Word]]:
    """The words of one part split at blocks and PowerShell's -and/-or; parentheses and keywords removed."""
    out: list[list[_Word]] = [[]]
    for word in words:
        if not word.quoted and word.text.lower() in _BLOCK:
            out.append([])
            continue
        text = word.text if word.quoted else word.text.strip("()")
        if text or word.quoted:
            out[-1].append(_Word(text, word.quoted))
    return [seg for seg in out if seg]


def _chain(command: str, depth: int) -> list[tuple[str, str]]:
    text = _SUBSTITUTION.sub(" ; ", command)
    found: list[tuple[str, str]] = []
    for words, call in _parts(_tokenize(text)):
        for seg in _segments(words):
            while seg and not seg[0].quoted and seg[0].text.lower() in _KEYWORDS:
                seg = seg[1:]
            if not seg:
                continue
            read = _read(seg, call, depth)
            if _setup_part(read) or read == "unknown":
                continue
            if read[0] == "inner":
                inner = read[1].strip()
                if len(inner) > 1 and inner[0] == inner[-1] and inner[0] in "'\"":
                    inner = inner[1:-1]
                if depth < 3:
                    found.extend(_chain(inner, depth + 1))
                continue
            name = re.sub(r"[^\w.+-]", "", read[1])[:64]
            if name:
                found.append((name, subcommand(name, list(read[2]))))
    return found


@functools.lru_cache(maxsize=65536)
def program_chain(command: str | None) -> tuple[tuple[str, str], ...]:
    """Every program the command line runs, in order, with its subcommand: (("git", "commit"), ("npm", "test"))."""
    text = (command or "").strip()
    return tuple(_chain(text, 0)[:CHAIN_MAX * 4]) if text else ()


def main_program(chain: tuple[tuple[str, str], ...]) -> tuple[str, str] | None:
    """The main program of a chain: its first program that is not a helper (HELPERS), else its first."""
    return next((item for item in chain if item[0].lower() not in HELPERS), chain[0]) if chain else None


# The test runners, by an explicit list. A command is a test run when the program it runs first
# is one of them; ``sed ... && pytest`` first runs sed and is not counted.
TEST_RUNNERS = frozenset({"pytest", "vitest", "jest", "tox", "ctest", "unittest", "mocha", "playwright", "nox"})
TEST_SUBCOMMANDS = frozenset({
    ("npm", "test"), ("pnpm", "test"), ("yarn", "test"), ("bun", "test"), ("go", "test"), ("cargo", "test"),
    ("make", "test"), ("dotnet", "test"), ("mvn", "test"), ("gradle", "test"), ("gradlew", "test"),
    ("deno", "test"), ("swift", "test"), ("mix", "test"),
})
# Launchers that run the program named after them: ``npx vitest``, ``uv run pytest``, ``timeout 600 pytest``.
_LAUNCH_ONE = frozenset({"npx", "bunx"})
_LAUNCH_TWO = frozenset({("uv", "run"), ("poetry", "run"), ("pipenv", "run"), ("pnpm", "exec"), ("yarn", "exec"),
                         ("pdm", "run"), ("hatch", "run")})
_TIMEOUTS = frozenset({"timeout", "gtimeout"})


def is_test_run(command: str | None) -> bool:
    """True when the program the command runs first is a test runner (see TEST_RUNNERS)."""
    found = first_program(command)
    if found is None:
        return False
    program, rest = found[0].lower(), list(found[1])
    for _ in range(3):
        if program in _TIMEOUTS:
            while rest and rest[0].startswith("-"):
                takes_value = rest[0] in ("-k", "-s", "--kill-after", "--signal")
                rest.pop(0)
                if takes_value and rest:
                    rest.pop(0)
            if rest and re.match(r"^\d+(\.\d+)?[smhd]?$", rest[0]):
                rest.pop(0)
        elif program in _LAUNCH_ONE:
            while rest and rest[0].startswith("-"):
                rest.pop(0)
        elif rest and (program, rest[0]) in _LAUNCH_TWO:
            rest.pop(0)
        else:
            break
        if not rest:
            return False
        program, rest = _base(rest[0]).lower(), rest[1:]
        if program in _PYTHONS and len(rest) > 1 and rest[0] == "-m":
            program, rest = rest[1].lower(), rest[2:]
    return program in TEST_RUNNERS or bool(rest and (program, rest[0]) in TEST_SUBCOMMANDS)


# ─── The name of a test run ──────────────────────────────────────────
# The Testing panel names a run by its runner and target (``pytest test/test_x.py``,
# ``python -m pytest -q``, ``dotnet test Foo.sln``), not by the start of its command line,
# which is mostly a folder change or an environment assignment. Runs that differ only there
# read as one.

LABEL_ARGS = 6
_INTERPRETER = re.compile(r"^(python[\d.]*|py|\$\{?\w+\}?)$", re.I)
_REDIRECT = re.compile(r"^\d*(>>?|<)(&\d+)?$|^\d*>>?\S|^\d*>&\d+$|^<\S")
_ABSOLUTE = re.compile(r"^(/|~[/\\]|[A-Za-z]:[\\/]|\\\\)")


def _setup_part(read: object) -> bool:
    """A part that only prepares: a folder change, an assignment, or cmd's ``set A=b``."""
    if read == "setup":
        return True
    return (isinstance(read, tuple) and read[0] == "program" and read[1].lower() == "set"
            and bool(read[2]) and "=" in read[2][0])


def _label_words(command: str, depth: int) -> list[str] | None:
    """The words of the first part that runs a plain program, prefixes removed; None when none does.

    Unlike ``first_program``, a part that is not plain (a loop header) is passed over, so
    ``for f in a; do pytest $f; done`` names pytest.
    """
    for words, call in _parts(_tokenize(command)):
        read = _read(words, call, depth)
        if _setup_part(read) or read == "unknown":
            continue
        if read[0] == "inner":
            inner = read[1].strip()
            if len(inner) > 1 and inner[0] == inner[-1] and inner[0] in "'\"":
                inner = inner[1:-1]
            found = _label_words(inner, depth + 1) if depth < 3 else None
            if found:
                return found
            continue
        kept = list(words)
        while kept and not kept[0].quoted and (_ASSIGN.match(kept[0].text) or kept[0].text.lower() in _PREFIXES):
            kept.pop(0)
        return [w.text for w in kept]
    return None


def _fallback_name(command: str) -> str:
    """The first word of the first part that is not setup, as a base name; never empty."""
    for words, call in _parts(_tokenize(command)):
        if _setup_part(_read(words, call, 0)):
            continue
        for word in words:
            if not _ASSIGN.match(word.text) and word.text.lower() not in _PREFIXES:
                name = _base(word.text)
                if name:
                    return name
    return " ".join(command.split()[:1]) or "command"


def _program_word(word: str) -> str:
    base = _base(word)
    return "python" if _INTERPRETER.match(base) else base


def _short_arg(word: str) -> str:
    """An absolute path keeps its last two parts, so one test in two checkouts reads the same."""
    if _ABSOLUTE.match(word):
        parts = [p for p in re.split(r"[\\/]", word) if p]
        return "/".join(parts[-2:]) or word
    # ``tests\test_a.py`` and ``tests/test_a.py`` are one target.
    return word.replace("\\", "/") if re.match(r"^[\w.-]+(\\[\w.-]+)+$", word) else word


def run_label(command: str | None) -> str:
    """The runner and target of a test command, e.g. ``pytest test/test_x.py``; never empty.

    Leading folder changes (``cd x &&``, ``Set-Location ... ;``, ``pushd``), environment
    assignments (``A=b``, ``$env:A='b';``, ``set A=b &&``), wrappers (``timeout``, ``npx``,
    ``uv run``, ``poetry run``) and redirections are left out; a venv's python reads ``python``.
    A command with no plain program falls back to the name of its first program.
    """
    text = _ASSIGN_FROM_COMMAND.sub(" ", command or "").strip()
    words = _label_words(text, 0) if text else None
    if not words:
        return _fallback_name(text) if text else "command"
    program, rest = _program_word(words[0]), words[1:]
    for _ in range(3):
        key = program.lower()
        if key in _TIMEOUTS:
            while rest and rest[0].startswith("-"):
                takes_value = rest[0] in ("-k", "-s", "--kill-after", "--signal")
                rest.pop(0)
                if takes_value and rest:
                    rest.pop(0)
            if rest and re.match(r"^\d+(\.\d+)?[smhd]?$", rest[0]):
                rest.pop(0)
        elif key in _LAUNCH_ONE:
            while rest and rest[0].startswith("-"):
                rest.pop(0)
        elif rest and (key, rest[0]) in _LAUNCH_TWO:
            rest.pop(0)
            while rest and rest[0].startswith("-"):
                rest.pop(0)
        else:
            break
        if not rest:
            break
        program, rest = _program_word(rest[0]), rest[1:]
    args: list[str] = []
    skip = False
    for word in rest:
        if skip:
            skip = False
            continue
        if _REDIRECT.match(word):
            skip = bool(re.match(r"^\d*(>>?|<)$", word))
            continue
        args.append(_short_arg(word))
    if program == "python" and len(args) > 1 and args[0] == "-m":
        program, args = f"python -m {args[1]}", args[2:]
    shown = args[:LABEL_ARGS] + (["…"] if len(args) > LABEL_ARGS else [])
    return " ".join([program, *shown])
