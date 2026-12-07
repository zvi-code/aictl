# aictl

**One control plane for every AI coding tool on your machine.**

[![Python 3.10+](https://img.shields.io/badge/python-3.10%2B-blue)](pyproject.toml)
[![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20%7C%20Windows-lightgrey)](HOWTO.md#install-on-windows)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![Storage: Kusto](https://img.shields.io/badge/history-Kusto-orange)](#history-storage-kusto)

Claude Code, Copilot, Cursor, Codex, Gemini — each with its own instruction
files, MCP servers, hooks, memory, background processes, and token bills.
**aictl** gives you a single place to *define* what they should know and to
*see* what they are actually doing.

*The board (`aictl daemon serve`): one screen across 14 supported tools.
Sections for agents, usage and cost, prompts and skills, tools and failures,
changes and testing, the machine, settings in effect, data sources and
context; a drawer for every agent, file, skill and prompt; a Settings screen
for every knob of every tool.*

> For step-by-step tasks, see **[HOWTO.md](HOWTO.md)**. To onboard a new machine or colleague in one command, see **[docs/onboarding.md](docs/onboarding.md)**.

## Two problems, one tool

**📝 Context control** — write your project's AI context once, in human
terms, in a single `.context.toml`: instructions, commands, skills, MCP
servers, hooks, rules, memory. Then:

- **Deploy** it to every tool's native format (`CLAUDE.md`, Copilot
  instructions, Cursor rules, Windsurf rules, …) with one command
- **Switch by mode** — `debug`, `docs`, `review` profiles each carry their
  own instructions, commands, and agent memory; deploy rotates everything,
  including a profile-aware memory swap
- **Scope by directory** — `.context.toml` files nest; a microservice
  loads only what is relevant to it
- **Import** what you already have — reverse-generate `.context.toml`
  from existing native files, so nothing is lost
- **Package** context as a distributable Claude Code plugin

**🔭 Runtime visibility** — a live local dashboard, TUI, and REST API over
everything the tools do:

- **Sessions** — every session across every tool: duration, tokens, cost,
  files touched, the full conversation, tool calls with their actual
  inputs, process trees, agent teams, and a kill switch for runaways
- **Tokens & cost** — real telemetry (OTel + hooks + session files), daily
  budget charts, per-model breakdowns — with double-counting bugs
  engineered out
- **Processes & MCP servers** — what is running right now, per tool, with
  anomaly detection and cleanup hints
- **Context window map** — which files are loaded into the LLM context,
  token cost per category, sent-to-LLM vs on-demand
- **File history** — every AI-related config/instruction file is content-
  tracked, so you can see when context drifted (secrets are excluded by
  a sensitive-file guard)
- **Self-observability** — the monitor watches itself: ingester health,
  data-quality events, snapshot staleness, dropped samples — a dead
  collector cannot masquerade as "live"

The daemon, the hook and OpenTelemetry receivers and the dashboard run on your
machine, and the dashboard binds to loopback with CORS/CSRF protections. History
is stored in the Kusto database you configure: a local emulator or a cluster you
own (see [History storage](#history-storage-kusto)). Without one, aictl shows
live data only.

## Quick Start

```bash
# 1. Install (see HOWTO.md)
pipx install "aictl[all] @ git+https://github.com/zvi-code/aictl.git"
# …or from a clone: pipx install ".[all]"

# 2. Start the dashboard (opens your browser)
aictl daemon serve

# 3. Use any AI tool — Copilot, Claude Code, Cursor, Codex, Gemini …
#    Sessions, tokens, processes, and MCP servers appear as they happen.

# 4. See what is running from the terminal (no daemon needed, writes nothing)
aictl ps
aictl top

# 5. Take control of your context
cd my-project
aictl ctx init                      # scaffold .context.toml
aictl ctx deploy --profile debug    # → CLAUDE.md, Copilot rules, Cursor rules, …
```

To connect live AI telemetry (exact token counts, latency, session traces):

```bash
aictl enable                        # one-shot: hooks + OTel + VS Code agent settings
aictl daemon serve                  # now receives OTel from Claude Code, Copilot, Codex
```

Or for the current shell only: `eval $(aictl otel enable --print)`. In PowerShell:
`aictl otel enable --print --shell powershell | Invoke-Expression`.

To undo all of it: `aictl disable --dry-run`, then `aictl disable`.

## Dashboard views

### Session Flow

Open a session’s **Flow** tab to read each prompt, model round, and tool result. **Thinking** starts inline; use **Compact** for summaries or **Off** to keep reasoning in the inspector. **Expand full** reads only the selected visible block. Encrypted blocks have no plaintext view. **Recorded change** means a file event was linked to a successful tool call, not merely that the model asked to edit a file.

Search the session or choose **Thinking**, **Edits**, or **Failed steps**. **Causal Graph** shows the loaded turns: solid arrows mark recorded links, and dashed arrows show sequence or grouping rather than proof of causation. Select a node to inspect its step, then choose **Reveal in Diagram** to read the surrounding rounds.

Expand **Loaded** to filter files, MCP servers, tools, skills, and models without moving the selected step. Files are grouped by kind; skills use their folder names. Tool bars compare call counts with the busiest tool, and `err` badges count failed calls. Hover a row or focus its link for exact values. Links open in a new tab. The context meters compare peak and last-call tokens with the reported window limit.

### Settings in effect

*Every knob of every tool, set or unset, with the file and line it comes from
and the scope that wins (managed, user, project, project-local, environment).
Per-agent models, efforts and context tiers are read from the agent files and
the tool settings. Risky values are marked; unset knobs show on request.*

### Context

*What is in the context window: the budget each tool spends before the first
prompt, tokens by category and by scope, the memory files that load, and the
files each tool reads with their size and token estimate.*

## Install

Install globally with [pipx](https://pipx.pypa.io) (recommended — keeps `aictl` isolated from other Python projects):

```bash
# Full install from the Git URL: CLI + web dashboard + TUI + process detection
pipx install "aictl[all] @ git+https://github.com/zvi-code/aictl.git"

# Or from a clone
pipx install ".[all]"
```

Install, update, removal, Windows and troubleshooting steps are in [HOWTO.md](HOWTO.md).

### History storage: Kusto

aictl stores history in a [Kusto (Azure Data Explorer)](https://learn.microsoft.com/azure/data-explorer/) database or a Fabric Eventhouse. Without a configured database, the daemon serves live runtime data without history. Both Azure Kusto SDKs are required and installed with aictl. Set `kusto_cluster` and `kusto_database` under `[storage]` in the config file, pass `--kusto-cluster` and `--kusto-database` on the command line, or set the environment variables `AICTL_KUSTO_CLUSTER` and `AICTL_KUSTO_DATABASE`. The database defaults to `aictl`:

```bash
aictl daemon serve --kusto-cluster https://mycluster.westus.kusto.windows.net --kusto-database aictl
```

Both engine and `ingest-` URLs are accepted. Remote `auto` selects streaming or queued ingestion by table. Inline ingestion is only for the local emulator. Queued handoff confirms submission, not visibility.

Remote sign-in uses the Azure CLI by default. aictl creates the tables and sets retention policies on the configured database. Existing SQLite history is not migrated. See [cluster setup](docs/kusto-cluster.md) and run `aictl db schema` for current table definitions.

Since layout 3, each node (each machine that writes) has its own tables, named `<table>__<node key>`. A stored function with the name of each logical table reads the tables of all nodes. `aictl db layout` shows the layout this aictl needs, the layout stored for this node, and every node in the database.

### Moving to a new layout of the stored data

The stored data has a layout version. When a new aictl needs a layout that breaks compatibility, it stops at start, says so, and names the command to run. Stored rows are never converted: the node's data is deleted and read again from its session files. Nothing is deleted without a yes (`--yes`, or an answer at the prompt of an interactive `aictl daemon serve`).

Run the commands with the new aictl on each machine that writes. Name the database with `--kusto-cluster` and `--kusto-database`, or set `AICTL_KUSTO_CLUSTER` and `AICTL_KUSTO_DATABASE` (or the `[storage]` keys) once. Every command below takes the two flags.

1. Stop the aictl daemon of the machine.
2. Look at what is stored:

   ```bash
   aictl db layout --nodes
   ```

3. Delete this node's data and create its tables in the new layout:

   ```bash
   aictl db reset --yes
   ```

4. Start the daemon. It reads every session file still on the disk again (transcripts and tool stores); telemetry received before the reset, data whose session files are gone and data older than the retention period are not rebuilt.

#### Reading the session files again

Each reader of session files has a version. aictl saves, per file, the version that read it to its end. When a new aictl reads a kind of file differently (a new record type, a value it did not store before), it reads every file of that kind again from its start, and stores the rows again under the same keys: nothing is counted twice, and nothing stored is deleted. An aictl from before reader versions counts as version 0, so the first start after the upgrade reads all session history again once.

This runs in the background, in the daemon's normal polls. A poll reads the new and changed files first, then up to 128 MB of the older backlog (none in the first poll). The tools share those bytes in this order: Copilot CLI and the Copilot app, VS Code, Claude Code, Codex. Each tool with a backlog gets an equal part, so no tool waits for another's backlog, and each reads its newest sessions first. At that rate 14 GB of history takes about two hours. The Health screen's transcript-usage record shows per tool the files and bytes still waiting, those waiting to be read again, and the day of the oldest one. To read less, set `history_days` under `[storage]`: files older than that are not read at all.

`aictl db reread` asks for the same on files you choose, for example after a bug fix:

```bash
aictl db reread --tool copilot-desktop --since 2026-11-01 --dry-run
aictl db reread --session 0a1b2c3d-...
aictl db reread --all
```

| Option | Description |
|--------|-------------|
| `--tool NAME` | Only this tool's files: `copilot-cli`, `copilot-desktop`, `copilot-vscode`, `claude-code`, `codex-cli`. Repeat for several |
| `--since DATE` | Only files changed on or after this local date (`2026-11-01` or `2026-11-01T14:30`) |
| `--session ID` | Only this session's files. Repeat for several |
| `--all` | Every session file within `history_days` |
| `--dry-run` | Report per tool how many files and bytes would be read again; queue nothing |
| `--dry-run --types` | Also count the record types in this machine's session files that no reader reads or lists as ignored |

It works with the daemon running or stopped. It writes a request file beside the reader's saved positions, in this node's restart folder; the daemon applies it at its next poll, or at its next start. The files are read after the new and changed files, at the same pace as the backlog. `aictl db reimport-sessions [SESSION_IDS]... [--resumed]` is the same for Claude Code sessions; `--resumed` finds the resumed or forked sessions and the sessions they replay.

### Insight report from a Kusto store: `aictl db report` (work in progress)

With a Kusto cluster as the store, one command writes a report on how your coding agents work. It runs a fixed set of KQL queries on the configured cluster and writes one HTML file that opens in any browser, with no server. It only reads.

```bash
aictl db report --out report.html
```

```bash
aictl db report --sections returns,stuck,models,skills,mcp --days 30 --out report.html
```

| Option | Description |
|--------|-------------|
| `--out PATH` | The file to write (default: `aictl-kusto-report.html` in the current folder) |
| `--days N` | Only the data of the last N days (default: all data) |
| `--sections A,B` | Only these sections, in this order (default: all ten). An unknown name stops the command and lists the names |
| `--kusto-cluster URL` | Read from this cluster instead of the configured one |
| `--kusto-database NAME` | The database (default: the configured one, else `aictl`) |
| `--from TIME`, `--to TIME` | Only rows of this time range, UTC: `2026-11-01` or `2026-11-01T14:30`. A `--to` date includes that day. Not together with `--days` |
| `--project NAME` | Only rows of this project: its folder name or its full path |
| `--tool NAME` | Only rows of this tool, for example `copilot-cli` |
| `--model NAME` | Only requests of this model, and the tool calls those requests issued |
| `--mcp NAME` | Only sessions that used this MCP server |
| `--skill NAME` | Only sessions that loaded this skill |
| `--agent TYPE` | Only sessions that started an agent of this type |
| `--values` | Print the values these filters can name, with the sessions behind each, and write no page |
| `--json PATH` | Also write the results as JSON: per section the KQL as it ran and its rows |

Filters narrow what every section reads, and the page header states them. Repeat an option or separate values with commas for alternatives; different options must all hold. `--mcp`, `--skill` and `--agent` keep whole sessions: every row of a session in which that MCP server, skill or agent type was used inside the time range.

```bash
aictl db report --values
aictl db report --tool copilot-cli --mcp my-server --from 2026-11-01 --to 2026-11-09 --out report.html
```

The Copilot agent [kusto-report](.github/agents/kusto-report.agent.md) does this for a store it has not seen: it reads `--values`, chooses the filters that carry the data or answer your question, generates the pages and writes a summary of the numbers. Start it in Copilot CLI with `copilot --agent kusto-report`, or pick it in the agent list of VS Code Copilot Chat.

The command uses the cluster, database and sign-in of the store, from `config.toml` or from `AICTL_KUSTO_CLUSTER`, `AICTL_KUSTO_DATABASE` and `AICTL_KUSTO_AUTH`, unless `--kusto-cluster` names another. With no cluster it exits with a message. On Windows, a variable set with `setx` reaches only terminals opened after it; use `$env:AICTL_KUSTO_CLUSTER = "URL"` for the current one, or pass `--kusto-cluster`.

**What to expect.** The command prints one line per query with its run time, then the path of the file. On a dev-tier cluster with about 30,000 requests, each query takes about one second. Each section of the page has a headline computed from the rows, a chart, a short list of findings, a caveat, and the KQL that produced it. A section with no rows says so. A section whose query fails shows the error of the server, and the other sections still render. The page holds aggregates, 8-character session id prefixes, the names of tools, models, MCP servers and skills, and file base names. It holds no prompt text, no full paths and no user names.

| Section | Question it answers | Data it needs to say something |
|---------|---------------------|--------------------------------|
| `dna` | What do the sessions with the most tool calls look like, call by call? | Tool calls |
| `relay` | Which agents read files that other agents wrote? | Sessions with sub-agents |
| `cost` | Which hours cost far more than usual, and which session is behind each? | Several days of requests |
| `slow` | What do the slowest 5 percent of requests have in common? | Requests with durations |
| `context` | How does the prompt grow and compact in the longest sessions? | Long main-thread sessions |
| `returns` | Does the late part of a long session still reach new files and make edits, or only spend? | Sessions with 100 requests or more |
| `stuck` | How much spend, time and how many requests go to stretches that repeat the same calls, failures or edits? Which models? | Tool calls linked to requests |
| `models` | What does one request and one edited file cost with each model, and how many tool calls does an edit take? | Two models with 20 edits or more in one tool |
| `skills` | Does the agent repeat itself more or less after a skill loads? | Skills with 20 tool calls before and after the load |
| `mcp` | Which MCP servers fill the context, fail, or make the agent wait? | MCP calls. Servers with under 50 calls are dimmed |

**How to read it.** The report shows patterns to look into. It does not prove a cause. The models did not get the same work, so compare models inside one tool only. A skill often loads when the work changes, so a rise after the load is a reason to open those sessions. The size of a skill text is not recorded, so the report does not show the token cost of a skill.

**Status.** The last five sections are new and their thresholds are first values. Expect names, charts and wording to change. More in [docs/kusto-cluster.md](docs/kusto-cluster.md#report).

## How It Works

### Deploy: `.context.toml` → native tool files

```
my-project/
├── .context.toml                    ← root: instructions + commands + skills + MCP + hooks + LSP
├── services/ingestion/.context.toml ← sub-scope: scoped instructions
└── services/query-engine/.context.toml
```

```bash
aictl ctx deploy --root my-project/ --profile debug
```

Generates all native files at the root:

```
my-project/
├── CLAUDE.md                         ← Claude Code base instructions
├── CLAUDE.local.md                   ← profile + agent overlay
├── .claude/rules/services-ingestion.md  ← scoped (glob-matched)
├── .claude/commands/investigate.md   ← slash command
├── .claude/skills/flame-graph/SKILL.md
├── .mcp.json                         ← MCP servers
├── .lsp.json                         ← LSP servers (for plugins)
├── .claude/settings.local.json       ← lifecycle hooks
├── .github/copilot-instructions.md   ← Copilot repo-wide
├── .github/agents/debugger.agent.md  ← Copilot agent
├── .github/prompts/investigate.prompt.md ← VS Code prompt file
├── .cursor/rules/base.mdc            ← Cursor rule
├── .cursor/rules/profile-active.mdc
├── AGENTS.md                         ← Copilot/Cursor profile
└── .ai-deployed/manifest.json        ← tracks files for cleanup
```

Switch profile — old files removed, new files created, memory swapped:

```bash
aictl ctx deploy --root my-project/ --profile docs
```

### Import: native tool files → `.context.toml`

Already have `CLAUDE.md`, `.github/copilot-instructions.md`, or `.cursor/rules/`? Import them into `.context.toml`:

```bash
aictl import --root my-project/
```

Reads native files from all detected tools and generates `.context.toml` files at each relevant directory level:

```
my-project/
├── .context.toml                    ← reconstructed from CLAUDE.md, copilot-instructions.md, etc.
├── services/ingestion/.context.toml ← reconstructed from scoped rules
└── services/query-engine/.context.toml
```

Works with both aictl-generated files (strips deployment markers) and hand-written files. When multiple tools have overlapping content, use `--prefer` to pick the authoritative source:

```bash
aictl import --root . --prefer claude
```

Running `aictl ctx deploy` on the imported `.context.toml` files reproduces the original native files.

### Plugin: package as a Claude Code plugin

Build a distributable Claude Code plugin from your `.context.toml` files:

```bash
aictl plugin build --root my-project/ --name my-plugin --profile debug
```

Generates a complete plugin structure:

```
my-project/plugin/
├── .claude-plugin/plugin.json   ← manifest
├── commands/investigate.md      ← slash commands
├── skills/flame-graph/SKILL.md  ← agent skills
├── agents/debugger.md           ← custom agents
├── hooks/hooks.json             ← lifecycle hooks
├── .mcp.json                    ← MCP servers
├── .lsp.json                    ← LSP servers
└── settings.json                ← default agent
```

Test locally with `claude --plugin-dir ./plugin`, then submit to the plugin marketplace.

### Status: see all AI tool resources

See every file, memory entry, MCP server, and running process across all tools in one view:

```bash
aictl status
```

Discovery is CSV-driven and covers 27+ tools. Use `--tool claude` to filter (expands to all Claude sub-tools), `--processes` for running processes with anomaly detection, `--budget` for token cost analysis, or `--json` for machine-readable output.

When a compatible daemon is running, `status` reads live process data and
dashboard details from it. Use `--no-server` for local discovery. HTML reports
always use local discovery.

```bash
aictl status --processes          # include process detection
aictl status --budget             # token cost breakdown
aictl status --tool copilot       # filter to Copilot tools only
aictl status --json               # full JSON with enriched metadata
aictl status --backtrace 12345    # sample a process stack trace
```

Use `aictl board` to inspect the running daemon's Overview, Health and Settings
from the CLI. It reads the dashboard's `/api/board/nodes` detail.
`aictl board nodes` lists reporting nodes; `aictl board overview
--all-nodes` compares their sessions; `aictl board health --node build-07` and
`aictl board settings --node build-07` read that node's last report. Add `--json`
for scripts. See [multiple reporting nodes](docs/kusto-cluster.md#multiple-reporting-nodes).

### Monitor: live AI-tool observability

Run a passive, best-effort live monitor for active AI sessions:

```bash
aictl daemon monitor live
```

It is designed for **macOS, Windows, and Linux** and focuses on:

- **VS Code Copilot** / editor-hosted Copilot activity
- **Claude Code**
- **Copilot CLI**
- **Codex CLI**

The monitor correlates:

- **process activity** via `psutil`
- **filesystem activity** via `watchdog`
- **network activity** through platform adapters
- **structured telemetry** when tools expose usage-like logs

It reports traffic, best-effort token estimates with confidence, MCP-style loop detection, and workspace context:

```bash
aictl daemon monitor live --once
aictl daemon monitor live --json
aictl daemon monitor doctor
```

Notes:

- **macOS** uses a `nettop`-backed per-process adapter
- **Linux** uses `ss`/`tcpinfo` deltas as the current fallback path
- **Windows** currently uses a degraded connection-weighted fallback until ETW/WFP bindings are added
- token counts are **signals, not exact billing/accounting**

### OpenTelemetry integration

aictl includes a built-in OTLP HTTP receiver at `/v1/metrics`, `/v1/logs`, and `/v1/traces`. Multiple AI tools can send telemetry simultaneously. The receiver auto-detects the tool from the OTLP `service.name` attribute and supports both JSON and protobuf encoding (with chunked Transfer-Encoding).

**Supported tools:**

| Tool | How to enable | Failure when aictl is down |
|------|--------------|---------------------------|
| **Copilot (VS Code)** | VS Code settings + env vars | `otlp-http` silently fails |
| **Claude Code** | Env vars | Silently drops data |
| **Codex CLI** | `~/.codex/config.toml` `[otel]` section | Silently drops data |

#### Quick setup (all tools at once)

Add to your shell profile (`~/.zshrc`, `~/.bashrc`, etc.):

```bash
# ── aictl: OTel for AI tools ──
export AICTL_PORT=8484
export OTEL_EXPORTER_OTLP_PROTOCOL="http/json"
export OTEL_EXPORTER_OTLP_ENDPOINT="http://localhost:${AICTL_PORT}"
# Claude Code (requires explicit exporter selection)
export CLAUDE_CODE_ENABLE_TELEMETRY=1
export OTEL_METRICS_EXPORTER=otlp
export OTEL_LOGS_EXPORTER=otlp
# VS Code Copilot
export COPILOT_OTEL_ENABLED=true
export COPILOT_OTEL_ENDPOINT="http://localhost:${AICTL_PORT}"
# Codex CLI
export CODEX_OTEL_ENABLED=1
export CODEX_OTEL_ENDPOINT="http://localhost:${AICTL_PORT}"
```

`AICTL_PORT` is the single source of truth — change it once and all tools follow. The `aictl daemon serve`, `aictl otel enable --print`, and `aictl otel status` commands also read `AICTL_PORT` as their default port. If you pass `--port` explicitly and it doesn't match `AICTL_PORT`, aictl warns you.

For **macOS GUI apps** (VS Code launched from Dock/Spotlight), env vars from shell profiles aren't inherited. Set them system-wide:

```bash
launchctl setenv AICTL_PORT 8484
launchctl setenv OTEL_EXPORTER_OTLP_PROTOCOL http/json
launchctl setenv OTEL_EXPORTER_OTLP_ENDPOINT http://localhost:8484
launchctl setenv CLAUDE_CODE_ENABLE_TELEMETRY 1
launchctl setenv COPILOT_OTEL_ENABLED true
launchctl setenv COPILOT_OTEL_ENDPOINT http://localhost:8484
```

Or use `aictl enable` (recommended) to set up everything at once:

```bash
aictl enable                   # hooks + OTel + VS Code agent settings, persistent; tools whose folder is missing are skipped
aictl enable --scope project   # same, but scoped to the current project only
aictl enable --dry-run         # preview what would be written without writing anything
```

`aictl enable` combines `aictl hooks install`, `aictl otel enable`, and VS Code agent/hooks/MCP settings into a single idempotent command. Re-running it is safe — existing content is merged, not overwritten.

> **WriteGuard:** commands that write to existing config files (`enable`, `deploy`, `hooks install`, `otel enable`) prompt for confirmation before modifying each file — `Y` to approve, `A` to approve all remaining, `N` to skip. Pass `--yes` where available or pipe input non-interactively to suppress prompts.

Or use `aictl otel enable` for OTel-only setup:

```bash
aictl otel enable              # writes shell profiles, VS Code settings, macOS launchctl
                               # Codex is left alone for now (zvi-code/aictl#2)
aictl otel enable --tool claude  # Claude Code only
```

For one-off shell exports (non-persistent): `eval $(aictl otel enable --print)`.

#### Copilot (VS Code)

In addition to the env vars above, add to VS Code **user settings** (Cmd/Ctrl+Shift+P → "Preferences: Open User Settings (JSON)"):

```json
{
  "github.copilot.chat.otel.enabled": true,
  "github.copilot.chat.otel.exporterType": "otlp-http",
  "github.copilot.chat.otel.otlpEndpoint": "http://127.0.0.1:8484"
}
```

> **Important:** `otlpEndpoint` must NOT include `/v1` — the OTLP SDK appends it automatically. Setting it to `http://127.0.0.1:8484/v1` causes a double-prefix (`/v1/v1/traces`) and silent 404 errors.

Settings Sync will push these to all machines. When aictl isn't running, `otlp-http` silently fails.

VS Code Copilot sends OTLP over HTTP with **chunked Transfer-Encoding**. aictl handles this automatically. The exporter uses protobuf by default; the `OTEL_EXPORTER_OTLP_PROTOCOL=http/json` env var forces JSON encoding (both formats are supported).

#### Claude Code

Claude Code requires **explicit exporter selection** — `CLAUDE_CODE_ENABLE_TELEMETRY=1` alone is not enough. You must also set `OTEL_METRICS_EXPORTER=otlp` and `OTEL_LOGS_EXPORTER=otlp`. The quick setup above includes these. Claude Code defaults to gRPC protocol; the `OTEL_EXPORTER_OTLP_PROTOCOL=http/json` override forces HTTP/JSON which aictl handles natively. Restart Claude Code after setting the env vars.

#### Codex CLI

Env vars work, or configure via TOML:

```toml
# ~/.codex/config.toml
[otel]
enabled = true
endpoint = "http://127.0.0.1:8484"
```

#### Protobuf support

The receiver accepts both JSON (`application/json`) and protobuf (`application/x-protobuf`) OTLP payloads. Protobuf decoding requires the optional `otel` extra:

```bash
pipx inject aictl opentelemetry-proto protobuf
# or: pip install 'aictl[otel]'
```

Without it, protobuf payloads return HTTP 415 with a helpful error message. JSON payloads always work with zero extra dependencies.

#### What OTel provides

All tools export using OpenTelemetry semantic conventions:
- `gen_ai.client.token.usage` — exact input/output token counts per LLM call
- `gen_ai.client.operation.duration` — inference latency
- Tool call metrics — count, duration, tool names
- Agent session metrics — invocation duration, turn count
- Full trace hierarchy: spans with parent-child relationships
- Error tracking: rate limits, timeouts, API errors

See [docs/otel-examples.md](docs/otel-examples.md) for synthetic OTel examples and publication guidance.

#### Verify

```bash
aictl daemon serve
# Use any AI tool, then check:
aictl otel status
# Or: curl http://localhost:8484/api/otel-status
# Should show metrics_received > 0 and/or events_received > 0
```

The dashboard Collector Health section shows OTel receiver status — green "OTel active" badge when data is flowing, with per-metric counts and parse error tracking.

### Viewing: three ways to explore

aictl offers three complementary ways to view AI tool resources, from quick terminal checks to full interactive dashboards:

#### 1. Web Dashboard (`aictl daemon serve`) — recommended for exploration

```bash
aictl daemon serve                  # opens browser at http://127.0.0.1:8484
aictl daemon serve --port 9000         # custom port
aictl daemon serve --no-open           # don't auto-open browser
aictl daemon serve --no-monitor        # disable live runtime overlay
```

The web dashboard is a real-time, interactive interface built with Vite + Preact. It auto-updates via Server-Sent Events (with periodic full-snapshot refresh) and layers live monitor data on top of the CSV-driven discovery schema:

- **One board** — a rail of sections (Agents, Usage and cost, Prompts and skills, Tools, failures and speed, Changes and testing, Machine, Settings in effect, Where the data comes from, Context) with a KPI strip, a time range, and tool, project, model and status filters. Panels can be moved, resized and hidden; the layout is kept across reloads.
- **Agents and subagents** — every session as a row with status, model, messages, tokens, cache rate, cost, tool calls, failures, questions waiting, CPU, RAM and duration; subagents nest under their main agent. A click opens the agent drawer: Overview, Transcript, Flow, Timeline, Events, Team, Processes and Integrations, with run history and the git branch.
- **Usage and cost** — tokens, cache reads and writes, cost and messages by model, by project and over time, with a comparison to the previous window.
- **Context** — the context window budget per tool, tokens by category and by scope, the memory files that load, and every file each tool reads with size and token estimate.
- **Machine** — CPU per core, RAM, the process tree of every tool with anomalies, zombie risk and cleanup commands, and network traffic per tool.
- **Settings** — every knob of every tool in a dedicated screen: by tool, by topic, by file or by finding, with the scope strip (managed, user, project, project-local, environment), per-agent models, risky values, unset knobs behind a toggle, and an editor for the permission lists.
- **Hidden context** — the files that reach the model without being asked for, by tool, with the model in force and conflicting model settings.
- **Markdown rendered** — instruction, memory, skill and prompt files render as Markdown with a Source toggle; raw HTML is never injected.
- **Command palette** — Cmd/Ctrl+K opens sections, agents, files and settings; `?` lists the shortcuts.
- **Compact number formatting** — all values use standardized formatters (max 3 display digits, compact units: `1.2K`, `45MB`, `0.9KB/s`).
- **Dark/light mode** — auto-detects system preference.
- **No extra dependencies** — uses Python stdlib `http.server`.

REST API for scripting and integration:

```bash
curl http://localhost:8484/api/snapshot     # full JSON snapshot
curl "http://localhost:8484/api/file?path=/path/to/CLAUDE.md"  # file content
curl http://localhost:8484/api/budget       # token cost analysis
curl -N http://localhost:8484/api/stream    # real-time SSE stream
curl http://localhost:8484/api/history      # time-series history (in-memory or ?range=1h|6h|24h|7d)
curl "http://localhost:8484/api/events?tool=claude-code&since=$(date +%s -d '1 hour ago')"  # filtered events
curl "http://localhost:8484/api/samples?metric=aictl.cpu&since=3600"  # Prometheus-style metric samples
```

> The file API only serves files in the discovered resource set — arbitrary paths are rejected with 403.

#### 2. Terminal Dashboard (`aictl daemon dashboard`) — for terminal-only environments

```bash
aictl daemon dashboard           # requires textual: pipx inject aictl textual
aictl daemon dashboard --interval 3    # faster refresh
aictl daemon dashboard --no-monitor    # disable live runtime overlay
```

A Textual-based TUI with live-updating stat cards, per-tool summaries, sparkline CPU/MEM history, and tabbed views:

- **Files tab** — hierarchical tree grouped by tool and category, with token counts. Select a file to see metadata and load content in the File Content tab.
- **File Content tab** — displays actual file contents (with truncation for large files) when a file is selected.
- **Processes tab** — all processes sorted by memory, with process type, anomalies, and tool labels.
- **MCP Servers tab** — status table with color-coded dots.
- **Agent Memory tab** — select an entry to preview content inline.
- **Live Monitor tab** — active tool sessions plus collector health and runtime confidence.

The TUI uses the daemon's live stream for processes and sessions. It reads the
other tables from dashboard detail routes. Without a compatible daemon, the
TUI collects data locally; the Metrics tab requires a daemon.

Keybindings: `r` refresh, `p` toggle processes, `f` toggle files, `m` toggle memory, `q` quit.

#### 3. HTML Report (`aictl status --html`) — for sharing and archival

```bash
aictl status --html -o report.html    # generate self-contained HTML
aictl status --html > report.html     # pipe to file
```

A static, self-contained HTML file with embedded CSS/JS — open in any browser, no server needed. Includes expandable file content previews, MCP status table, and agent memory browser. Useful for sharing snapshots with teammates or archiving state.

### Microsoft AI tools: discovery coverage

All viewing commands (`aictl daemon serve`, `aictl status`, `aictl daemon dashboard`) discover artifacts from the full Microsoft AI ecosystem in addition to Claude Code, Cursor, and Windsurf:

| Tool | `--tool` key | What is discovered |
|------|--------------|--------------------|
| **GitHub Copilot** | `copilot` | `.github/copilot-instructions.md`, `.github/agents/*.agent.md`, `.github/prompts/*.prompt.md`, `.github/instructions/*.instructions.md`, `.github/skills/*/SKILL.md`, `.github/hooks/*.json`, `AGENTS.md`, `.copilot-mcp.json`, `.vscode/settings.json`, `.vscode/mcp.json`, `.vscode/extensions.json`, `.devcontainer/devcontainer.json`, Copilot Chat globalStorage, active agent sessions, GitHub CLI config, JetBrains `github-copilot.xml` |
| **Microsoft 365 Copilot** | `copilot365` | `appPackage/manifest.json` (v1.18+), `appPackage/declarativeAgent.json` (v1.6), `appPackage/apiPlugin.json`, `m365agents.yml`, `teamsapp.yml`, `aad.manifest.json`, Teams Toolkit `env/.env.*` files, `.fx/` layout (v4), `M365Copilot.exe` process (UWP/MSIX WebView2 shell), UWP package folder |
| **Semantic Kernel** | `semantic_kernel` | `skprompt.txt` + sibling `config.json` anywhere in tree, `Plugins/`, `sk_plugins/`, `SemanticPlugins/`, `Skills/` directories, `appsettings.json` |
| **Azure PromptFlow** | `promptflow` | `flow.dag.yaml`, `flow.flex.yaml`, `.promptflow/` hidden dirs, global `~/.promptflow/pf.yaml` and connections |
| **Azure AI / azd** | `azure_ai` | `azure.yaml` (azd manifest), `.azure/` env state, `local.settings.json` (Azure Functions), `ai.project.yaml`, global `~/.azd/config.json` |

#### Hidden/config files specific to each Microsoft tool

| Tool | Hidden dirs & config files |
|------|-----------------------------|
| GitHub Copilot | `.copilot/` (config, session-store.db, session-state/, permissions, IDE locks, logs, pkg/), `~/.config/gh/hosts.yml` (CLI auth) |
| M365 Copilot | `.fx/` (Teams Toolkit v4 state), `appPackage/`, `%localappdata%\Packages\Microsoft.MicrosoftOfficeHub_*\` (UWP app data/cache) |
| PromptFlow | `.promptflow/` (connection cache, run metadata) |
| Azure AI | `.azure/` (azd env state — subscription IDs, resource group names) |

### HTML report: static snapshot

Generate a self-contained HTML report with file content previews, MCP connectivity status, and agent memory browser:

```bash
aictl status --html -o report.html --root my-project/
```

The report includes expandable file previews (last 5 lines shown, click to expand full content), colour-coded MCP server status, and tabbed navigation between AI Tools, MCP Servers, and Agent Memory views. Open the file in any browser — no dependencies, dark/light mode adapts automatically.

You can also pipe to stdout: `aictl status --html > report.html`.

### Storage: bounded and optional

aictl is an observability layer, so its storage is a disposable cache. Losing history is acceptable;
hurting the machine is not.

| `[storage] capture` | What is kept |
|---|---|
| `full` (default) | Session metadata and separate, shorter-lived conversation text |
| `metadata` | Sessions, tokens, cost, timings, tool names and sizes, with no prompt or response text |
| `off` | No history capture; live runtime data remains available |

Kusto retention policies, set per class of data, control how long data is kept. `[storage.retention]` in the config file sets the period of a class (`"24h"` or `"365d"`; a bare number is days). The text of a tool call, hook call, step, agent or event is kept as long as its figures. One class is short by default:

| Class | Default | What it holds |
|---|---|---|
| `large_payload` | 24 hours | The full text of values larger than `[storage] large_payload_bytes` (default 32768; a preview is kept elsewhere) |
| all others (`history`, `prompt`, `thinking`, `message`, `text`, `file_text`, `otel`, `metrics`) | 365 days | Sessions, requests, tool calls, steps and agents with their text; prompts; thinking; chat messages; session digests; file contents; raw OpenTelemetry data; metric samples, events, hook calls and snapshots |

An older config file that sets `tool_content` gets one warning and the line is ignored.

`aictl db retention` shows each class and each table with its size. `aictl db retention set CLASS PERIOD` saves a period and applies it to this node's tables (`--all-nodes`: every node's, now). Lowering a period deletes older data and asks first (`--yes` skips the question).

If ingestion fails, rows wait in bounded memory queues.
Health shows the queue depth and dropped-row count per table.

### Hidden context: `aictl ctx audit`

Inventories every source that can reach the model, per tool, including ones you never open. It flags
concealment, what changed since the last baseline, agents writing to their own future context, and
sources that loaded but are not in the inventory. It reads files and never runs a hook or MCP server,
and it works in every capture mode. The dashboard shows the same report.
Details: [how-to](HOWTO.md#find-hidden-context).

### Effective model and settings: `aictl ctx effective`

A model can be pinned far from the project and stay pinned after everyone has forgotten it. This command
shows the value in force, its file and line, its scope, what it overrode, and any request it contradicts,
such as an agent file asking for a different model. Sources outside the project say so: "not in this
project, still in effect". For VS Code it also shows the model selected in the picker.

`--search-path` lists every location checked, including absent ones. On Windows that covers `%APPDATA%`
and `%LOCALAPPDATA%`, VS Code profiles, packaged-app folders, OneDrive `Documents`, parent folders up to the
drive root and policy keys. `aictl ps`, `aictl top` and the dashboard's first screen show the pin as well.
Details: [how-to](HOWTO.md#see-which-model-and-settings-are-really-in-force).

### Copilot sessions: `aictl session`

Finds Copilot's session folders and stores for the CLI, the desktop app and VS Code, with no daemon or
database. A session can be named by its full id, an id prefix, a PID, a path or a VS Code chat id. Files in a
session are listed by type and can be opened from the CLI, from session detail in the dashboard, or through
`/api/copilot-sessions`, which answers requests from this machine only.
Details: [how-to](HOWTO.md#find-a-copilot-session-and-its-files).

## Command Reference

| Command | What it does |
|---------|-------------|
| `aictl ctx init` | Scaffold a starter `.context.toml` in the current directory |
| `aictl ctx init --hooks` | Also generate example Claude Code hook scripts in `.claude/hooks/` |
| `aictl ctx validate` | Lint all `.context.toml` files — check syntax, unknown keys, missing fields |
| `aictl ctx diff` | Dry-run: show what files would change on the next deploy (no writes) |
| `aictl config show` | Print effective aictl configuration (port, tool list, paths) |
| `aictl config init` | Create `config.toml` with defaults if it doesn't exist |
| `aictl ctx scan --root .` | Discover `.context.toml` files, show scope map |
| `aictl ctx deploy --root . --profile debug` | Scan → resolve → emit → cleanup → swap memory |
| `aictl import --root .` | Read native tool files → generate `.context.toml` |
| `aictl plugin build --root . --name my-plugin` | Package `.context.toml` as a Claude Code plugin |
| `aictl status --root .` | Show all resources: files, memory, MCP servers, processes |
| `aictl status --processes` | Include running processes with anomaly detection |
| `aictl status --budget` | Show token cost analysis (always-loaded, on-demand, cacheable) |
| `aictl status --html -o report.html` | Generate self-contained HTML report |
| `aictl status --backtrace PID` | Sample a process stack trace |
| `aictl ps` | Tree of running AI tools, sessions, sub-agents and processes (no daemon; read-only) |
| `aictl ps <session-or-pid>` | Full detail for one session: memory, tools, prompts, files, activity |
| `aictl ps --tool NAME --all --json` | Filter by tool, include recently ended sessions, stable JSON output |
| `aictl top` | Live `ps`: j/k or arrows move, Enter expands, `/` filters, `a` toggles ended, `q` quits |
| `aictl session kill <session_id>` | Stop a live session |
| `aictl session list` | List Copilot sessions on disk, with folder size and project |
| `aictl session find` | Search sessions by id, project path or title |
| `aictl session show` | One session: its folder, ids, state and artifacts |
| `aictl session path` | Print only a session's folder |
| `aictl session artifacts` | List and classify the files in a session |
| `aictl session cat` | Print one file from a session's folder, with a size limit |
| `aictl ctx audit` | Hidden context: every source that can reach the model, drift, concealment, visibility gaps |
| `aictl ctx audit --fail-on high --json` | The same for CI: exit 1 on a finding of that severity |
| `aictl ctx effective` | Which model and settings are in force, where each comes from, and what each overrode |
| `aictl daemon serve` | Launch live web dashboard with REST API at localhost:8484 |
| `aictl daemon serve --capture metadata` | Run without storing conversation text; `off` stores nothing on disk |
| `aictl daemon dashboard --root .` | Launch live terminal dashboard (TUI) |
| `aictl enable` | One-shot, persistent: install hooks + OTel + VS Code agent settings. A tool whose folder is missing is skipped and listed |
| `aictl enable --scope project` | Same, scoped to current project (`.claude/settings.local.json`, `.vscode/settings.json`) |
| `aictl enable --dry-run` | Preview what `aictl enable` would write without writing anything |
| `aictl hooks install` | Configure Claude Code to push hook events to aictl |
| `aictl hooks uninstall` | Remove aictl hook rules from Claude Code, Gemini CLI and Copilot at one scope |
| `aictl hooks status` | Each tool's real hook state, the command that fixes it, and any leftovers |
| `aictl hooks doctor` | Run hook checks and report what is wrong |
| `aictl hooks verify` | Send a test event through each installed hook |
| `aictl hooks repair` | Repair a Codex `config.toml` an older `aictl enable` made invalid |
| `aictl disable [--dry-run]` | Remove every trace of `aictl enable`. If aictl will not start: `python3 ~/.config/aictl/remove-hooks.py --dry-run` |
| `aictl otel enable` | Persist OTel config: shell profiles, VS Code, launchctl. Codex is left alone for now ([zvi-code/aictl#2](https://github.com/zvi-code/aictl/issues/2)) |
| `aictl otel enable --print` | Print env var exports for eval (current shell only) |
| `aictl otel status` | Check OTel receiver health |
| `aictl audit tail` | Show recent entries in aictl's own record of files it changed |
| `aictl catalog` | Explain any dashboard metric: its source and query |
| `aictl memory show --root .` | Show Claude Code auto-memory content |
| `aictl memory stashes --root .` | List per-profile memory stashes |
| `aictl db stats` | Show current logical counts, time range, and separate physical extent metadata |
| `aictl db schema` | Print the Kusto table keys, columns, retention, and ingestion modes (`--markdown`, `--json`) |
| `aictl db layout [--nodes]` | The stored layout of this node, the layout this aictl needs, the verdict, every node and the changelog; `--nodes` counts the rows by query and adds each node's tables, rows and last ingestion |
| `aictl db reset --yes` | Delete this node's stored data and create its tables again; the daemon then reads the session files again. Needed when a new aictl's layout breaks compatibility. See [Moving to a new layout](#moving-to-a-new-layout-of-the-stored-data) |
| `aictl db retention` | Show how long each class of data is kept, as configured and on the cluster, with table sizes (sealed extents only) |
| `aictl db retention set CLASS PERIOD` | Keep a class for a period, such as `24h` or `365d` |
| `aictl db trim-text` | Soft-delete records from text tables for this node |
| `aictl db reread --all` | Read session files again and store their rows again (`--tool`, `--since`, `--session`, `--dry-run`, `--dry-run --types`). See [Reading the session files again](#reading-the-session-files-again) |
| `aictl db index` | Everything this node's readers find: tool homes, session locations and how far each file was read, the sessions on disk against the sessions stored (`--ids` lists the gaps), projects and context folders (`--root`, `--project`, `--no-store`, `--json`). Works with the daemon stopped; the dashboard's Index screen shows the same live |
| `aictl db reimport-sessions --resumed` | Read again only the files of resumed Claude Code sessions and the sessions they replay (or of the sessions named) |
| `aictl db reset` | Delete this node's stored data and start it again (`--node ID`, `--all-nodes`) |
| `aictl build-ui` | Build the dashboard frontend (npm install + Vite build) |
| `aictl reinstall` | Rebuild UI + reinstall Python package so code changes take effect |
| `aictl reinstall --build-ui` | Also build the dashboard when its source has no local changes |
| `aictl reinstall --skip-ui` | Never build the dashboard, even with local UI changes |
| `aictl reinstall --index-url URL` | Reinstall using only this Python package index, under `pip` and `uv`; the index is remembered for later runs (`--index-url ''` or `--forget-index-url` forgets it) |
| `aictl update` | Update this node in one step: `git pull --ff-only` in the checkout aictl runs from (refused with local changes or no fast-forward), install only what pyproject.toml's change needs (usually nothing), and restart the daemon with the arguments and settings it was started with |
| `aictl daemon restart` | Stop the daemon and start it again as it was started (its start record, `aictl.start.json` next to the pid file) |
| `aictl update --fleet [--node NAME ...] [--wait]` | Ask other nodes, through this node's dashboard and the store, to update to the head of origin's branch; each node checks, updates and restarts itself. `--status [REQUEST]` shows each node's state. The Health screen's Nodes and Fleet updates panels show the same and have an Update nodes button. A node opts out with `serve --no-remote-update` or `[serve] remote_update = false` |

### Watching agents: `aictl ps` and `aictl top`

Works with no daemon and writes nothing: it reads the tools' own stores and psutil. Sessions come first, ordered by real activity. A figure with no data shows `n/a` with the reason. With `[storage] capture` set to `metadata` or `off`, prompts show length only. Output from synthetic data:

Example, with illustrative values:

```text
GitHub Copilot CLI [copilot-cli]  1 session  rss 240MB
└─ 7f3a9c1e running up 1m45s last 5s ago  m1  ~/proj (main)
   ├─ turns 1  tools 5 (fail 1)  prompts 1  tok input 100 output 7  reqs 1  premium n/a (logged only at usage checkpoints and shutdown; none yet)  rss 240MB  ctx n/a
   ├─ agent Outer running up 1m24s last 5s ago turns 0 tools 1 fail 0 tok n/a
   │  └─ agent Inner running up 1m14s last 5s ago turns 0 tools 1 fail 1 tok n/a
   └─ pid 100 copilot running up 3m12s rss 240MB 100%
      └─ pid 101 mcp mcp-server-git idle up 3m10s rss 40MB 17%
```

File access is inferred from tool-call arguments, so files touched by shell commands are not listed. `--json` output carries `schema_version`. Tree characters fall back to ASCII on consoles that can't encode them, and colour is off when piped or with `NO_COLOR`.

### Import options

| Option | Description |
|--------|-------------|
| `--prefer claude\|copilot\|cursor` | Preferred source when tools have different content for the same scope |
| `--profile NAME` | Override auto-detected profile name |
| `--from claude,copilot,cursor` | Comma-separated list of importers to read from (default: all) |
| `--dry-run` | Show what would be written without writing |

### Plugin build options

| Option | Description |
|--------|-------------|
| `--name NAME` | Plugin name (required, used as namespace for skills) |
| `--profile NAME` | Active profile to include |
| `--output DIR` | Output directory (default: `<root>/plugin`) |
| `--description TEXT` | Plugin description |
| `--version X.Y.Z` | Plugin version (default: 1.0.0) |
| `--author NAME` | Author name |
| `--dry-run` | Show what would be written without writing |

### Status options

| Option | Description |
|--------|-------------|
| `--tool NAME` | Show resources for one tool only (`claude`, `copilot`, `cursor`, `windsurf`, `aictl`, or specific names like `claude-code`, `copilot-vscode`) |
| `--processes` | Detect and display running processes with anomaly flags |
| `--budget` | Show token cost analysis (always-loaded, on-demand, cacheable, compaction-surviving) |
| `--backtrace PID` | Sample a process stack trace (macOS: `sample`, Linux: `eu-stack`/`gdb`; not available on Windows) |
| `--json` | Output as JSON with full metadata (scope, sent_to_llm, loaded_when, etc.) |
| `--html` | Generate self-contained HTML report to stdout |
| `-o FILE` | Write HTML report to file instead of stdout |

### Serve options (`aictl daemon serve`)

| Option | Description |
|--------|-------------|
| `--root DIR` | Root directory to monitor (default: `.`) |
| `--port PORT` | Port to listen on (default: `8484`) |
| `--host HOST` | Host to bind to (default: `127.0.0.1`) |
| `--interval SECS` | Refresh interval in seconds (default: `5`) |
| `--no-open` | Don't auto-open the browser |
| `--no-monitor` | Disable live runtime overlay (process/network/filesystem collectors) |
| `--capture full\|metadata\|off` | What to capture: metadata and text, metadata only, or nothing. See [storage](#storage-bounded-and-optional) |
| `--kusto-cluster URL`, `--kusto-database NAME` | Destination for stored history |
| `--daemon` | Run in the background |
| `--stop`, `--status` | Stop or report the server on this port, started with or without `--daemon` |
| `--headless` | Reporting node: reads session files and a machine snapshot and writes them to the store. No web UI, no live stream, and no 1-second monitor unless `--monitor` is given. The port takes hook events and OpenTelemetry posts only and answers 404 to everything else; `--no-receiver` closes it. The snapshot is taken every 30 s while a tool works and every 3 min otherwise (`--interval` changes the base). |

### Enable options

| Option | Description |
|--------|-------------|
| `--scope user\|project` | `user`: global (default) — `project`: write to `cwd/.claude/` and `.vscode/` |
| `--port PORT` | aictl server port (default: `$AICTL_PORT` or `8484`) |
| `--dry-run` | Show what would be done without writing anything |

### Database options (`aictl db`)

`aictl db layout`, `migrate`, `reset` and `report` take `--kusto-cluster URL` and `--kusto-database NAME`. The default is the configured store.

`aictl db layout` takes `--nodes`. See [Moving to a new layout](#moving-to-a-new-layout-of-the-stored-data).

`aictl db reset` deletes the aictl tables of one node (default: this node) and creates them again. `--node ID` picks another node and `--all-nodes` resets every node and the registry. Use `-y` / `--yes` to skip the confirmation prompt. Stop the writers of what is reset first.

`aictl db reread [--tool NAME]... [--since DATE] [--session ID]... [--all] [--dry-run] [--types]` queues session files for this node's reader to read again, with the daemon running or stopped. `aictl db reimport-sessions [SESSION_IDS]... [--resumed] [--dry-run]` does the same for Claude Code sessions. Neither deletes anything that is stored.

`aictl db report` takes `--out PATH`, `--days N`, `--sections A,B`, `--kusto-cluster URL`, `--kusto-database NAME` and the filters `--from`, `--to`, `--project`, `--tool`, `--model`, `--mcp`, `--skill`, `--agent`, and needs a Kusto cluster as the store: [insight report](#insight-report-from-a-kusto-store-aictl-db-report-work-in-progress).

Kusto retention policies replace the former compaction command (see [storage](#storage-bounded-and-optional)). Use `aictl db trim-text --dry-run` to check the
delete predicates. Use `--older-than-days N` to trim text older than that cutoff.

### Dashboard options (`aictl daemon dashboard`)

| Option | Description |
|--------|-------------|
| `--root DIR` | Root directory to monitor (default: `.`) |
| `--interval SECS` | Refresh interval in seconds (default: `5`) |

## GitHub Copilot and Microsoft 365 Copilot

aictl tracks `copilot-cli`, `copilot-desktop`, `copilot-vscode` and `copilot365` as separate tools.

| Tool | State it reads | What you get |
|---|---|---|
| `copilot-cli` | `~/.copilot` (`%USERPROFILE%\.copilot`; `COPILOT_HOME` relocates it) | Sessions, sub-agents, tools, prompts, tokens, premium requests |
| `copilot-desktop` | The same `~/.copilot`, plus its bundled runtime processes | Sessions, AI credits, config, processes |
| `copilot-vscode` | The VS Code user directory (`%APPDATA%\Code\User` on Windows), Copilot Chat stores and OTel settings | Sessions, tokens, config, processes |
| `copilot365` | Agent packages in a project; the app, where detected | Local detection only: conversations stay in the tenant |

**Enable, verify, remove.** These are the same in PowerShell:

```bash
aictl enable --dry-run
aictl enable
aictl daemon serve
aictl hooks status
aictl hooks verify
aictl otel status
aictl status --tool copilot
aictl disable --dry-run
aictl disable
```

`aictl status` reports only what exists on disk: model, MCP servers, plugins, global instructions and
version, with `not configured` or `not detected` where a fact is absent. Version numbers come from
package and app metadata, never from launching the tool.

Copilot figures use Copilot's own billing units. Dollar figures are list-price estimates and labelled
as such. Microsoft 365 Copilot shows "not available from this machine" rather than 0.

**Limits**

- Hook events from the shared `~/.copilot/hooks` file are attributed by transcript path and process
  ancestry. Registration for the desktop app is not documented by GitHub and is not confirmed.
- OTLP token metrics alone do not create a session row ([zvi-code/aictl#4](https://github.com/zvi-code/aictl/issues/4)).
  The strict xfails in `test/e2e/test_copilot_flow.py` track this.
- OTel service names for the CLI and desktop app are mapped but not verified against those tools.

Step by step: [HOWTO.md](HOWTO.md#connect-copilot-cli-the-desktop-app-and-vs-code).
Per-tool facts: [docs/tool-copilot.md](docs/tool-copilot.md), [docs/tool-copilot365.md](docs/tool-copilot365.md).

## Testing

aictl has a three-tier test suite: unit tests (fast, no external deps), simulated E2E tests (real server, synthetic payloads), and real-tool E2E tests (actual Claude/Gemini CLIs).

### Quick reference

```bash
make test          # unit tests only; excludes simulated and real-tool E2E
make test-e2e      # simulated E2E — starts aictl server, posts synthetic data
make test-tools    # real-tool E2E — runs Claude/Gemini CLI, verifies hooks, skips missing tools
make test-docker   # Docker fresh-install integration gate
make test-all      # everything above
```

The suite cannot touch your real config. `test/conftest.py` replaces `HOME`, `XDG_CONFIG_HOME`, `APPDATA`
and `LOCALAPPDATA` before aictl is imported, and fails the run if a write still reaches a real tool config
location. `make test-tools` opts out with `AICTL_TEST_REAL_HOME=1`, because real CLIs need your real login
state. A plain `pytest test/` skips `test/e2e` and `test/e2e_tools` through `addopts`; name the directory to run them.

The Makefile uses the pipx venv interpreter (`~/.local/pipx/venvs/aictl/bin/python`), the one environment `make install` sets up; override with `make PYTHON=/path/to/python test` for another environment.

### Reproducing the observability and control checks

Use this sequence after changing storage, hook ingestion, local-store ingesters, Docker packaging, or `.context.toml` deployment behavior:

```bash
# Sanity checks before launching longer commands
pwd
~/.local/pipx/venvs/aictl/bin/python -m pytest --version
~/.local/pipx/venvs/aictl/bin/python -c "import aictl.cli"
command -v docker && docker info --format '{{.ServerVersion}}'
command -v claude && claude --version
command -v copilot && copilot --help >/dev/null

# Fast local regression pass for the observability/control substrates
~/.local/pipx/venvs/aictl/bin/python -m pytest \
  test/test_no_sqlite.py \
  test/test_api_endpoints.py \
  test/test_copilot_session_store_ingester.py \
  test/test_cursor_conversations_ingester.py \
  test/test_deploy.py \
  test/e2e/test_hook_flow.py \
  -q --tb=short --timeout=120

# Full local unit suite, excluding E2E and real-tool tests
make test

# Simulated live-server E2E
make test-e2e

# Fresh-install Docker validation
make test-docker
```

Success means all commands exit 0 and these behaviors are specifically covered:

- `aictl db layout` reports the layout of this aictl and the verdict on the stored data.
- `PostToolUse` write-like hooks (`Write`, `Edit`, `MultiEdit`, `NotebookEdit`) produce `file_write_events` rows with session, tool, operation, path, and source event id.
- Collector and ingester health is stored in `data_quality_status`; missing, unreadable, schema-drift, degraded, and ok states are persisted instead of only logged.
- `aictl ctx deploy --profile <name>` fails for unknown profiles unless `--allow-empty-profile` is supplied.
- `aictl ctx deploy --strict` fails when the selected emitter cannot represent a selected feature.

Optional real Claude Code check, pinned to the full Haiku model id by default:

```bash
AICTL_CLAUDE_MODEL=claude-haiku-4-5 ~/.local/pipx/venvs/aictl/bin/python -m pytest test/e2e_tools/test_claude_e2e.py -v --timeout=180
```

Docker real-tool check, when `CLAUDE_CODE_OAUTH_TOKEN` is available:

```bash
CLAUDE_CODE_OAUTH_TOKEN=... AICTL_CLAUDE_MODEL=claude-haiku-4-5 \
  docker compose -f docker/docker-compose.test.yml --profile tools run --build --rm test-claude
```

Optional Copilot CLI smoke, when GitHub Copilot CLI is installed and authenticated:

```bash
copilot --help >/dev/null
copilot -p "Say exactly: AICTL_COPILOT_OK" --output-format json --stream off --no-custom-instructions --disable-builtin-mcps --no-ask-user --deny-tool='*'
```

The first Copilot command is a command-path check; the second is a manual real-service smoke. The automated Copilot coverage in this repo currently focuses on local session-store ingestion.

### Unit tests

```bash
make test                                       # full unit suite
~/.local/pipx/venvs/aictl/bin/python -m pytest test/test_dashboard.py -v  # specific module
~/.local/pipx/venvs/aictl/bin/python test/run.py                         # legacy integration tests (deploy, import, scan)
```

Coverage includes:
- **SSE↔Snapshot contract** — every `DashboardSnapshot` key must appear in the SSE summary
- **Snapshot aggregation** — computed totals (files, tokens, live sessions, rates)
- **Storage** — Kusto history, metrics, telemetry, and events
- **Monitor** — process classification, network snapshots, collector status
- **WriteGuard** — 48 tests: interactive confirmation, approve-all, abort, non-TTY pass-through
- **Exception discipline** — AST + regex static analysis enforcing no silent exception swallowing
- **Integration** — deploy/import/scan against fixture projects

### Simulated E2E tests (Tier 1)

Starts a real `aictl daemon serve` on a random port and posts synthetic hook/OTel payloads:

```bash
make test-e2e
# or directly:
~/.local/pipx/venvs/aictl/bin/python -m pytest test/e2e/ -v --timeout=120
```

Tests cover:
- **Hook flows** — Claude and Gemini hook payloads create sessions and events
- **OTel ingestion** — OTLP metrics, logs, and traces are accepted and stored
- **Session lifecycle** — concurrent sessions, hybrid hook+OTel, event ordering
- **SSE streaming** — live updates arrive via Server-Sent Events

### Real-tool E2E tests (Tier 2)

Runs actual AI tool CLIs in non-interactive mode and verifies hooks fire back to aictl:

```bash
make test-tools
# or directly:
~/.local/pipx/venvs/aictl/bin/python -m pytest test/e2e_tools/ -v --timeout=180
```

**Requirements:** Claude Code (`claude`) and/or Gemini CLI (`gemini`) installed and authenticated. Tests that need a missing tool are automatically skipped.

Tests cover:
- **Claude** — JSON output structure, session_id, usage stats, hooks fire, sessions created, tool invocations captured
- **Gemini** — JSON output, response content, session_id, token stats, hooks fire, session end, payload structure

Run only one tool: `pytest test/e2e_tools/ -m tool_gemini` or `pytest test/e2e_tools/ -m tool_claude`

### Docker integration test (fresh-install validation)

Runs aictl in an isolated container with no pre-existing state — validates that a new user's first experience works end-to-end.

```bash
# Install Docker if needed
brew install --cask docker    # macOS
# Then open Docker Desktop from Applications

# Build and run the fresh-install integration gate
make test-docker
# or directly:
docker compose -f docker/docker-compose.test.yml run --build --rm test-integration
```

Tests: CLI boots, fresh DB created with the current schema, deploy produces native files, dashboard responds, OTel is configured, and the schema gate checks the current observability tables. With `CLAUDE_CODE_OAUTH_TOKEN` set, the optional tools profile runs Claude Code with `AICTL_CLAUDE_MODEL=claude-haiku-4-5` by default and verifies telemetry flows into the DB.

```bash
# Run just the dashboard for manual inspection
docker compose -f docker/docker-compose.yml up aictl          # → http://localhost:8484

# Drop into a shell for manual testing
docker compose -f docker/docker-compose.yml run --rm aictl shell
```

See [docker/README.md](docker/README.md) for full details.

### CI

No CI workflow is configured in this repository, so run `make test-all` before merging.

## Documentation

| Doc | Contents |
|-----|----------|
| [HOWTO.md](HOWTO.md) | Step-by-step tasks: install, update, run, connect tools, remove aictl, control storage, audit context, Windows, troubleshooting |
| [docs/context.toml-format.md](docs/context.toml-format.md) | Complete `.context.toml` format reference with examples |
| [docs/architecture.md](docs/architecture.md) | Full system architecture — pipeline, monitoring, dashboard, storage, threading |
| [docs/tool-claude-code.md](docs/tool-claude-code.md) | Claude Code: all generated and external files |
| [docs/tool-claude-desktop.md](docs/tool-claude-desktop.md) | Claude Desktop: three modes (Chat, Code, Cowork), extensions, VM, disk usage |
| [docs/tool-copilot.md](docs/tool-copilot.md) | Copilot CLI + VS Code + M365 Copilot: instructions, agents, prompts, architecture |
| [docs/tool-copilot365.md](docs/tool-copilot365.md) | Microsoft 365 Copilot: what is observable locally, with sources |
| [docs/tool-codex.md](docs/tool-codex.md) | OpenAI Codex CLI and desktop app: state, processes, config |
| [docs/tool-gemini.md](docs/tool-gemini.md) | Gemini CLI: files, hooks, telemetry |
| [docs/tool-windsurf.md](docs/tool-windsurf.md) | Windsurf: rules and memories |
| [docs/tool-cursor.md](docs/tool-cursor.md) | Cursor: .mdc rules, glob scoping, MCP |
| [docs/vscode-claude-modes.md](docs/vscode-claude-modes.md) | Four VS Code session targets: Local, Cloud, Claude Code, Copilot CLI — same model, different harness |
| [docs/memory.md](docs/memory.md) | Memory swap per (root, profile), outside-repo files |
| [docs/storage-schema.md](docs/storage-schema.md) | Retired SQLite schema and link to current Kusto definitions |
| [docs/datapoint-catalog.md](docs/datapoint-catalog.md) | Every datapoint the dashboard shows: source, query, meaning |
| [docs/ui/design.md](docs/ui/design.md) | Dashboard rewrite: design tokens, primitives and accessibility rules |
