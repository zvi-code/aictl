# GitHub Copilot (CLI + VS Code)

Copilot CLI and Copilot in VS Code read the same files.

## Generated Files

| File | Source | Tool Surface |
|------|--------|-------------|
| `.github/copilot-instructions.md` | Root `[base]` | CLI + VS Code repo-wide |
| `.github/instructions/{scope}.instructions.md` | Sub-scope base+profile | Path-specific (glob) |
| `AGENTS.md` | Root `[profile]` + overlay | CLI + VS Code always-on |
| `.github/agents/{name}.agent.md` | `[agent:*]` | Custom agents |
| `.github/skills/{name}/SKILL.md` | `[skill:*]` | Agent skills |
| `.github/prompts/{name}.prompt.md` | `[command:*]` | VS Code prompt files |
| `.copilot-mcp.json` | `[mcp:*]` | MCP reference |

## Not Touched

| File | Owner |
|------|-------|
| `.github/hooks/*.json` | Team lifecycle hooks |
| `~/.copilot/mcp-config.json` | User MCP servers |
| `~/.copilot/lsp-config.json` | User LSP config |

## Copilot CLI Local State (`~/.copilot/`)

The CLI is a self-contained binary (bundles Node.js internally). On Windows it is installed via WinGet at `AppData\Local\Microsoft\WinGet\Links\copilot.exe` and spawns `pwsh.exe` on demand for shell tool calls.

| Path | Purpose |
|------|---------|
| `config.json` | Main settings (model, theme, experimental flags) |
| `copilot-instructions.md` | Global user-level instructions |
| `permissions-config.json` | Allowed tools, paths, URLs |
| `mcp-config.json` | User-level MCP server configurations |
| `lsp-config.json` | LSP server configuration |
| `command-history-state.json` | Command history |
| `session-store.db` | SQLite DB of all past sessions |
| `ide/` | IDE connection lock files |
| `logs/` | Process log files |
| `pkg/` | Installed CLI versions and bundled binaries (ripgrep, sharp, SDK) |
| `agents/{agent}.md` | Custom agent definitions |
| `skills/{skill}/SKILL.md` | User-profile skill definitions |
| `hooks/` | Global lifecycle hooks |
| `session-state/` | Per-session folders |

### Per-session files (`~/.copilot/session-state/{session-id}/`)

| File | Purpose |
|------|---------|
| `events.jsonl` | Full conversation history (turns, tool calls, results) |
| `workspace.yaml` | Session metadata (cwd, branch, model) |
| `inuse.{pid}.lock` | Lock file showing which copilot process owns this session |
| `checkpoints/index.md` | Checkpoint summaries for `/resume` |
| `files/` | Persistent artifacts (plan.md, context files) |
| `research/` | Research report outputs |

See the [anonymized session-state information map](copilot-session-state-information-map.md)
for file layouts, schema keys, and cross-file relationships.

### Repo-level LSP

| Path | Purpose |
|------|---------|
| `.github/lsp.json` | Repo-level LSP config |

## Copilot Memory

Cloud-hosted on GitHub servers. Repository-scoped, auto-expires after 28 days. aictl has no access. Review at: repo Settings → Copilot → Memory.

## Prompt Files vs Commands

`[command:*]` sections map to both:
- Claude Code: `.claude/commands/{name}.md` → `/project:name`
- VS Code Copilot: `.github/prompts/{name}.prompt.md` → reusable workflow

## MCP

aictl writes `.copilot-mcp.json` at root. Use with:
```bash
copilot --additional-mcp-config .copilot-mcp.json
```

## Hook Integration

`aictl enable` installs a VS Code Copilot hook file at one of the defaults of `chat.hookFilesLocations`:

| Scope | File | `--source <id>` stamped on each command |
|-------|------|----------------------------------------|
| user | `~/.copilot/hooks/aictl.json` | `root.vscode-user` |
| project | `.github/hooks/aictl.json` | `<sanitized-cwd-basename>.vscode-project` |

The file uses the Copilot-native flat schema (`{"version": 1, "hooks": {"EventName": [{"type":"command","command":"...","timeoutSec":5}]}}`) so it runs without enabling `chat.useClaudeHooks`, which aictl leaves off because it makes VS Code run Claude hook files too, so aictl's Claude rules fire twice. `"version": 1` is required; Copilot rejects a whole file without it.

Installed events, using the documented PascalCase aliases (https://docs.github.com/en/copilot/reference/hooks-configuration): `SessionStart`, `SessionEnd`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `subagentStart`, `SubagentStop`, `PreCompact`, `Stop`, `errorOccurred` (the two camelCase names have no documented alias). On Windows each entry also has `bash` and `powershell` lines, because Copilot would otherwise run `command` under PowerShell.

Every entry carries `"_aictl_owner": "aictl.managed"`, and `aictl hooks status`, `aictl hooks doctor`, `aictl hooks uninstall` and `aictl disable` operate on this file too.

Copilot CLI reads the same file, but it skips `.github/hooks` in a folder it does not trust. Its log then says "Skipped repository hooks (.github/hooks) because the folder ... is not trusted", and it still records hook runs from other sources. A folder is trusted when it is in, or under, an entry of `trustedFolders` in `~/.copilot/config.json`. `aictl enable --scope project` and `aictl hooks status --scope project` check this and print the steps when the folder is not trusted. aictl does not change trust itself: it is a security setting. To trust a folder, run `copilot` in it and accept the trust question, or add the folder to `trustedFolders`. VS Code reads the hooks without this.

---

# Microsoft 365 Copilot

M365 Copilot is architecturally different from GitHub Copilot CLI — it is a thin WebView2 client where all AI processing happens server-side within Microsoft's compliance boundary.

## Process

| Detail | Value |
|--------|-------|
| Executable | `M365Copilot.exe` (renamed from `Webviewhost.exe` in late 2025) |
| Install path | `C:\Program Files\WindowsApps\Microsoft.MicrosoftOfficeHub_*\` |
| Type | UWP/MSIX packaged app (WebView2-based) |

## Local File Paths (Windows)

| Path | Purpose |
|------|---------|
| `%localappdata%\Packages\Microsoft.MicrosoftOfficeHub_8wekyb3d8bbwe\` | App data, cache, settings |

## Architecture (cloud side)

```
User Prompt (Word/Teams/Outlook/Chat)
  → Copilot Orchestration Engine
      ├─ Intent extraction & safety filters
      ├─ Responsible AI guardrails
      └─ Plugin/connector routing
  → Microsoft Graph API + Semantic Index
      ├─ Retrieves emails, docs, chats, calendar (user-scoped permissions)
      ├─ Vectorized semantic index over tenant data
      └─ Optional: Graph connectors (LOB data), Bing web search
  → Prompt Grounding (user prompt + retrieved context merged)
  → Azure OpenAI LLM (GPT-4 Turbo) — within M365 trust boundary
  → Post-processing & citation injection
  → Response rendered in app UI
```

## Key Differences from GitHub Copilot CLI

| Aspect | GitHub Copilot CLI | M365 Copilot |
|--------|-------------------|--------------|
| Runs locally | Yes (self-contained Node binary) | WebView2 shell only; AI is cloud-only |
| Data source | Local filesystem + GitHub API | Microsoft Graph (Exchange, SharePoint, OneDrive, Teams) |
| LLM | Claude/GPT via GitHub | GPT-4 Turbo via Azure OpenAI |
| Local state | `~/.copilot/` (sessions, config, DB) | UWP package folder (minimal cache) |
| Extensibility | MCP servers, custom agents | Graph connectors, Copilot Studio plugins |

## Project-Level Files (Copilot Studio / Teams Toolkit)

| Path | Purpose |
|------|---------|
| `m365agents.yml` | M365 Agents Toolkit project manifest (ATK v5.12+) |
| `teamsapp.yml` | Legacy Teams Toolkit manifest |
| `appPackage/manifest.json` | M365 app manifest (schema v1.18+; defines copilotAgents) |
| `appPackage/declarativeAgent.json` | Declarative agent manifest (latest schema v1.9; up to 8000 chars instructions) |
| `appPackage/apiPlugin.json` | API plugin manifest for Copilot extensibility |
| `aad.manifest.json` | Azure AD / Entra ID app registration |
| `env/.env.dev`, `env/.env.local` | Environment config (credentials) |
| `.fx/` | Teams Toolkit v4 state (legacy) |

## Local state and processes (checked 2026-11-05)

Copilot CLI 1.0.106 (`/opt/homebrew/bin/copilot`, npm `@github/copilot`), GitHub Copilot desktop app 1.1.34
(`/Applications/GitHub Copilot.app`, bundle `com.github.githubapp`), VS Code 1.144.0. `COPILOT_HOME`
relocates `~/.copilot`. Per GitHub Docs, user settings live in `~/.copilot/settings.json`; `config.json`
keeps login/trusted-folder state (settings found there are migrated).

The desktop app (`copilot-desktop`) shares `~/.copilot` with the CLI and adds `data.db` (projects,
worktrees, workspaces, sessions), `workspaces/`, `chats/<date>/`, `open-sessions-state.json`, `run/`
(lock and websocket port), plus `~/Library/Application Support/com.github.githubapp/` and the runtime in
`~/Library/Caches/github-copilot-sdk/cli/copilot-sdk-runtime-<ver>/copilot-runtime --server --stdio`.
`~/.copilot/installed-plugins/<marketplace>/<plugin>/` holds plugins (also MCP scripts run by `node`).
`~/Library/Caches/copilot/` holds managed-settings, marketplaces, mcp-tools and `pkg/`; the CLI runs the newest
`pkg/<platform>/<version>/`, whose `builtin-skills/` are the skills that ship with it (github-pr-media, pr-stack, ...).
`COPILOT_CACHE_HOME` moves this folder, `COPILOT_HOME` does not (Windows `%LOCALAPPDATA%\copilot`, Linux
`$XDG_CACHE_HOME/copilot`). A custom agent is found in `~/.copilot/agents`, then `.github/agents` and `.claude/agents`
from the working folder up to the Git root, then `<plugin>/agents` for a `<plugin>:<agent>` name.
`~/.copilot/session-store.db` and `session-state/<uuid>/` remain the CLI's session stores.

Other homes: a harness that runs the CLI with its own `COPILOT_HOME` (or its own `HOME`) keeps sessions in
`<that home>/session-state`. aictl reads every home it finds (`tool_homes.py`): its own environment, the
environment and open files of running Copilot processes, and, once an hour, a search of the folders that
hold the working folders of known sessions (6 levels deep; never the user's home folder, a filesystem root
or a temporary folder) for a `session-state/<id>/events.jsonl` that starts with `session.start`. Found
homes are kept in `tool-homes.json` in aictl's config folder, and the skill drawer looks in their `skills/`
and plugins too. A session whose log holds only `session.start`, `session.error` and setup events failed
before its first turn: it is stored, with its error kind on a failed request. One with no prompt, reply or
error is left out; the Index page counts it as "read to its end, no stored row".

VS Code Copilot Chat (`globalStorage/github.copilot-chat/`): `session-store.db`,
`copilot.cli.workspaceSessions.<uuid>.json`, `memory-tool/memories/`, `plan-agent/`, `explore-agent/`.
VS Code starts `.../@github/copilot-sdk-darwin-arm64/prebuilds/darwin-arm64/copilot-runtime --headless --stdio`
(`copilot-vscode`). The old `copilotCli/` directory is absent in current builds.
