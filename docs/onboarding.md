# Onboarding a New Machine or Colleague

The built web UI ships inside the Python package (`aictl.dashboard/dist/`), so onboarding a new machine requires **Python 3.10+** (no Node.js and no git clone required).

## Option 1: One-command install + onboard (no clone needed)

### Windows (PowerShell)

```powershell
# Install directly from Git (branch aictl_v2), enable hooks/OTel/VS Code, ensure Kusto DB + schema, and start daemon
.\scripts\onboard.ps1 `
  -KustoCluster https://<cluster>.<region>.kusto.windows.net `
  -KustoDatabase aictl_v2 `
  -Root C:\Projects, C:\OSS
```

Or without downloading the script first:

```powershell
pipx install "aictl[all] @ git+https://github.com/zvi-code/aictl.git@aictl_v2"
aictl onboard --kusto-cluster https://<cluster>.<region>.kusto.windows.net --kusto-database aictl_v2 -r C:\Projects
```

### macOS / Linux (bash/zsh)

```bash
./scripts/onboard.sh \
  --kusto-cluster https://<cluster>.<region>.kusto.windows.net \
  --kusto-database aictl_v2 \
  --root ~/src
```

Or directly:

```bash
pipx install "aictl[all] @ git+https://github.com/zvi-code/aictl.git@aictl_v2"
aictl onboard --kusto-cluster https://<cluster>.<region>.kusto.windows.net --kusto-database aictl_v2 -r ~/src
```

## Option 2: Editable clone (enables `aictl update --fleet`)

If the machine should take automatic fleet updates (`aictl update --fleet`):

```powershell
# Windows
.\scripts\onboard.ps1 -KustoCluster https://<cluster>.<region>.kusto.windows.net -KustoDatabase aictl_v2 -CloneDir C:\OSS\aictl -Root C:\Projects
```

```bash
# macOS / Linux
git clone -b aictl_v2 https://github.com/zvi-code/aictl.git && cd aictl
pipx install -e ".[all]"
aictl onboard --kusto-cluster https://<cluster>.<region>.kusto.windows.net --kusto-database aictl_v2 -r ~/src
```

## Option 3: Share a single wheel (no Git access required)

Build once on a machine with the repo:

```bash
python -m build --wheel
# Produces dist/aictl-*.whl (includes the pre-built dashboard UI)
```

On the colleague's machine:

```powershell
.\scripts\onboard.ps1 -Wheel .\aictl-0.4.0-py3-none-any.whl -KustoCluster https://<cluster>.<region>.kusto.windows.net -KustoDatabase aictl_alice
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
aictl onboard --kusto-cluster https://<cluster>.<region>.kusto.windows.net --kusto-database aictl_v2 --dry-run
```

## Shared DB vs personal DB for a colleague

- **Shared database (e.g. `aictl_v2`):** Each machine reports under its own `node_id` automatically. Grant the colleague Database Admin once on the existing DB:
  ```kql
  .add database ['aictl_v2'] admins ('aaduser=colleague@company.com')
  ```
- **Personal isolated database (e.g. `aictl_alice`):** Pass `--kusto-database aictl_alice`. If they have Azure Contributor/Owner on the cluster, `aictl onboard` creates the database automatically; otherwise run the two commands `aictl onboard` prints.
