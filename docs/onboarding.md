# Onboarding a New Machine or Colleague

The built web UI ships inside the Python package (`aictl.dashboard/dist/`), so onboarding a new machine requires **Python 3.10+** (no Node.js and no git clone required).

## Supported Kusto cluster URLs

`aictl` works with any Kusto deployment (pass either the query URI or the `ingest-` URI as `AICTL_KUSTO_CLUSTER`):

- **Azure Data Explorer (ADX):** `https://<name>.<region>.kusto.windows.net` (including dev / sovereign / `kvc-*` Free clusters)
- **Microsoft Fabric Eventhouse:** `https://<id>.<zone>.kusto.fabric.microsoft.com` (copy the Eventhouse **Query URI**)
- **Synapse Data Explorer:** `https://<workspace>.kusto.azuresynapse.net`
- **Local Kusto emulator:** `http://localhost:8080`

## Option 1: One-command install + onboard using env vars (no clone needed)

Set `AICTL_KUSTO_CLUSTER` and `AICTL_KUSTO_DATABASE` once (plus `PIP_INDEX_URL` / `UV_DEFAULT_INDEX` if your organization uses a PyPI proxy). Both the bootstrap scripts and `aictl onboard` read these environment variables automatically.

### Windows (PowerShell)

Using `pip` in a dedicated venv (no `pipx` required):

```powershell
$env:AICTL_KUSTO_CLUSTER  = '<kusto-cluster-url>'
$env:AICTL_KUSTO_DATABASE = '<the-db-name>'
# Optional: private PyPI proxy
# $env:PIP_INDEX_URL      = 'https://<your-pypi-proxy>/simple/'

python -m venv "$HOME\.aictl-venv"
& "$HOME\.aictl-venv\Scripts\pip" install "aictl[all] @ git+https://github.com/zvi-code/aictl.git@aictl_v2"
& "$HOME\.aictl-venv\Scripts\aictl" onboard -r '<your-projects-dir>'
```

Or using `scripts/onboard.ps1` (auto-uses `uv` or bootstraps `pipx`):

```powershell
$env:AICTL_KUSTO_CLUSTER  = '<kusto-cluster-url>'
$env:AICTL_KUSTO_DATABASE = '<the-db-name>'
# Optional: $env:PIP_INDEX_URL = 'https://<your-pypi-proxy>/simple/'
.\scripts\onboard.ps1 -Root '<your-projects-dir>'
```

### macOS / Linux (bash/zsh)

```bash
export AICTL_KUSTO_CLUSTER='<kusto-cluster-url>'
export AICTL_KUSTO_DATABASE='<the-db-name>'
# Optional: export PIP_INDEX_URL='https://<your-pypi-proxy>/simple/'

python3 -m venv ~/.aictl-venv
~/.aictl-venv/bin/pip install "aictl[all] @ git+https://github.com/zvi-code/aictl.git@aictl_v2"
~/.aictl-venv/bin/aictl onboard -r '<your-projects-dir>'
```

Or using `scripts/onboard.sh`:

```bash
export AICTL_KUSTO_CLUSTER='<kusto-cluster-url>'
export AICTL_KUSTO_DATABASE='<the-db-name>'
./scripts/onboard.sh --root '<your-projects-dir>'
```

## Option 2: Editable clone (enables `aictl update --fleet`)

If the machine should take automatic fleet updates (`aictl update --fleet`):

```powershell
# Windows
$env:AICTL_KUSTO_CLUSTER  = '<kusto-cluster-url>'
$env:AICTL_KUSTO_DATABASE = '<the-db-name>'
.\scripts\onboard.ps1 -CloneDir C:\OSS\aictl -Root '<your-projects-dir>'
```

```bash
# macOS / Linux
export AICTL_KUSTO_CLUSTER='<kusto-cluster-url>'
export AICTL_KUSTO_DATABASE='<the-db-name>'
git clone -b aictl_v2 https://github.com/zvi-code/aictl.git && cd aictl
pipx install -e ".[all]"
aictl onboard -r '<your-projects-dir>'
```

## Option 3: Share a single wheel (no Git access required)

Build once on a machine with the repo:

```bash
python -m build --wheel
# Produces dist/aictl-*.whl (includes the pre-built dashboard UI)
```

On the colleague's machine:

```powershell
$env:AICTL_KUSTO_CLUSTER  = '<kusto-cluster-url>'
$env:AICTL_KUSTO_DATABASE = '<the-db-name>'
.\scripts\onboard.ps1 -Wheel .\aictl-0.4.0-py3-none-any.whl
```

---

## What `aictl onboard` does

1. **Writes `config.toml`** — saves `[storage] kusto_cluster` (accepting either engine or `ingest-` URLs), `kusto_database`, optional `[monitor] roots`, and `[serve] port`.
2. **Enables all telemetry & hooks** — runs the same setup as `aictl enable`: Claude Code / Gemini CLI / VS Code Copilot hooks, OpenTelemetry environment variables and tool configs (Claude, Copilot, Codex, Gemini, agent-workspace), and VS Code agent settings.
3. **Checks and creates the Kusto database if missing (`--create-db`, default on):**
   - **Local emulator (`http://localhost:8080`):** runs `.create database <db> volatile` (or `persist` with `--emulator-persist /kustodata/dbs`).
   - **Azure Data Explorer (`*.kusto.windows.net`):** discovers the cluster via `az resource list` (or `--resource-group` / `--subscription` / `--location`), creates the database via `az rest` ARM PUT (no `az kusto` extension needed), and assigns Database Admin to the signed-in user. If the user lacks ARM rights on a shared cluster, `aictl onboard` prints the exact commands for the cluster owner to run once.
   - **Microsoft Fabric Eventhouse (`*.kusto.fabric.microsoft.com`):** creates the KQL database via Fabric REST API when `--fabric-workspace-id <guid>` is supplied, or prints instructions for creating it in the Eventhouse UI.
   - Then provisions/verifies all Layout 16 tables and materialized views (`ensure_schema`).
4. **Starts the background daemon** — launches `aictl daemon serve --daemon` (or `--headless` for reporting-only machines) and prints the dashboard URL (`http://127.0.0.1:8484`).

Preview everything safely without making changes:

```bash
aictl onboard --dry-run
```

## Shared DB vs personal DB for a colleague

- **Shared database:** Each machine reports under its own `node_id` automatically. Grant the colleague Database Admin once on the existing DB:
  ```kql
  .add database ['<the-db-name>'] admins ('aaduser=colleague@company.com')
  ```
- **Personal isolated database:** Set `AICTL_KUSTO_DATABASE` (or `--kusto-database`) to a dedicated database name. If they have Azure Contributor/Owner on the cluster, `aictl onboard` creates the database automatically; otherwise run the two commands `aictl onboard` prints.
