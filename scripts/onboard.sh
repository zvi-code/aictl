#!/usr/bin/env bash
# One-command install and onboarding for aictl on macOS and Linux.
#
# Example:
#   export AICTL_KUSTO_CLUSTER="<kusto-cluster-url>"   # ADX, Fabric Eventhouse, Synapse, or http://localhost:8080
#   export AICTL_KUSTO_DATABASE="<the-db-name>"
#   ./scripts/onboard.sh --root ~/src
set -euo pipefail

KUSTO_CLUSTER="${AICTL_KUSTO_CLUSTER:-}"
KUSTO_DATABASE="${AICTL_KUSTO_DATABASE:-aictl}"
ROOTS=()
RESOURCE_GROUP=""
SUBSCRIPTION=""
LOCATION=""
BRANCH="aictl_v2"
REPO_URL="https://github.com/zvi-code/aictl.git"
CLONE_DIR=""
WHEEL=""
INDEX_URL="${AICTL_INDEX_URL:-${PIP_INDEX_URL:-}}"
PORT=""
HEADLESS=0
NO_CREATE_DB=0
NO_ENABLE=0
NO_START=0
DRY_RUN=0
SKIP_INSTALL=0

usage() {
  cat <<'EOF'
Usage: onboard.sh [--kusto-cluster URL] [options]

Options:
  --kusto-cluster URL      Kusto cluster engine or ingest- URL (or set AICTL_KUSTO_CLUSTER)
  --kusto-database NAME    Kusto database name (or set AICTL_KUSTO_DATABASE; default: aictl)
  -r, --root DIR           Workspace root to scan (repeatable)
  --resource-group RG      Azure resource group hint for ADX DB creation
  --subscription SUB       Azure subscription hint for ADX DB creation
  --location LOC           Azure region hint for ADX DB creation
  --branch NAME            Git branch to install (default: aictl_v2)
  --repo-url URL           Git repository URL (default: https://github.com/zvi-code/aictl.git)
  --clone-dir DIR          Clone and install editable instead of direct Git install
  --wheel PATH             Install from a local .whl file (no git required)
  --index-url URL          Private Python package index URL
  --port PORT              Dashboard/receiver port (default: 8484)
  --headless               Start as headless reporting-only node
  --no-create-db           Do not auto-create missing Kusto database
  --no-enable              Skip hooks/OTel/VS Code enable step
  --no-start               Do not start background daemon
  --dry-run                Preview without making changes
  --skip-install           Assume aictl is already installed
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --kusto-cluster) KUSTO_CLUSTER="$2"; shift 2 ;;
    --kusto-database) KUSTO_DATABASE="$2"; shift 2 ;;
    -r|--root) ROOTS+=("$2"); shift 2 ;;
    --resource-group) RESOURCE_GROUP="$2"; shift 2 ;;
    --subscription) SUBSCRIPTION="$2"; shift 2 ;;
    --location) LOCATION="$2"; shift 2 ;;
    --branch) BRANCH="$2"; shift 2 ;;
    --repo-url) REPO_URL="$2"; shift 2 ;;
    --clone-dir) CLONE_DIR="$2"; shift 2 ;;
    --wheel) WHEEL="$2"; shift 2 ;;
    --index-url) INDEX_URL="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --headless) HEADLESS=1; shift ;;
    --no-create-db) NO_CREATE_DB=1; shift ;;
    --no-enable) NO_ENABLE=1; shift ;;
    --no-start) NO_START=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    --skip-install) SKIP_INSTALL=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if [[ -z "$KUSTO_CLUSTER" ]]; then
  echo "Error: --kusto-cluster is required." >&2
  usage >&2
  exit 2
fi

if [[ -n "$INDEX_URL" ]]; then
  export PIP_INDEX_URL="$INDEX_URL"
  export UV_DEFAULT_INDEX="$INDEX_URL"
fi

export PATH="$HOME/.local/bin:$PATH"

step() { printf '\n==> %s\n' "$1"; }

find_python() {
  for cand in python3 python; do
    if command -v "$cand" >/dev/null 2>&1; then
      if "$cand" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)'; then
        echo "$cand"
        return 0
      fi
    fi
  done
  echo "Error: Python 3.10+ is required." >&2
  exit 1
}

if [[ "$SKIP_INSTALL" -eq 0 ]]; then
  PY="$(find_python)"
  if [[ -n "$WHEEL" ]]; then
    SPEC="${WHEEL}[all]"
  elif [[ -n "$CLONE_DIR" ]]; then
    if [[ "$DRY_RUN" -eq 0 ]]; then
      if [[ ! -d "$CLONE_DIR/.git" ]]; then
        step "Cloning $REPO_URL ($BRANCH) into $CLONE_DIR"
        git clone --branch "$BRANCH" "$REPO_URL" "$CLONE_DIR"
      else
        step "Updating existing clone at $CLONE_DIR"
        git -C "$CLONE_DIR" pull --ff-only
      fi
    fi
    SPEC="${CLONE_DIR}[all]"
  else
    SPEC="aictl[all] @ git+${REPO_URL}@${BRANCH}"
  fi

  if [[ "$DRY_RUN" -eq 1 ]]; then
    step "[dry-run] Would install aictl from: $SPEC"
  elif [[ -n "$CLONE_DIR" ]]; then
    step "Installing aictl in editable mode from $CLONE_DIR"
    if ! command -v pipx >/dev/null 2>&1; then
      "$PY" -m pip install --user pipx
      "$PY" -m pipx ensurepath || true
    fi
    "$PY" -m pipx install --force --editable "$SPEC"
  elif command -v uv >/dev/null 2>&1; then
    step "Installing aictl via uv tool ($SPEC)"
    uv tool install --force "$SPEC"
  else
    step "Installing aictl via pipx ($SPEC)"
    if ! command -v pipx >/dev/null 2>&1; then
      "$PY" -m pip install --user pipx
      "$PY" -m pipx ensurepath || true
    fi
    "$PY" -m pipx install --force "$SPEC"
  fi
fi

if ! command -v aictl >/dev/null 2>&1; then
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "aictl is not installed yet; dry-run stopping before 'aictl onboard'."
    exit 0
  fi
  echo "Error: aictl not found on PATH after install. Open a new terminal and run 'aictl onboard ...'." >&2
  exit 1
fi

if [[ ! "$KUSTO_CLUSTER" =~ ^https?://(localhost|127\.0\.0\.1|\[::1\]|host\.docker\.internal)(:|/|$) && "$DRY_RUN" -eq 0 ]]; then
  if command -v az >/dev/null 2>&1; then
    if ! az account show --output none >/dev/null 2>&1; then
      step "Signing in to Azure CLI for Kusto access"
      az login
    fi
  else
    echo "Warning: Azure CLI ('az') not found on PATH. Install Azure CLI or pass --kusto-auth device." >&2
  fi
fi

ONBOARD_ARGS=(onboard --kusto-cluster "$KUSTO_CLUSTER" --kusto-database "$KUSTO_DATABASE")
for r in "${ROOTS[@]}"; do
  ONBOARD_ARGS+=(--root "$r")
done
[[ -n "$RESOURCE_GROUP" ]] && ONBOARD_ARGS+=(--resource-group "$RESOURCE_GROUP")
[[ -n "$SUBSCRIPTION" ]] && ONBOARD_ARGS+=(--subscription "$SUBSCRIPTION")
[[ -n "$LOCATION" ]] && ONBOARD_ARGS+=(--location "$LOCATION")
[[ -n "$PORT" ]] && ONBOARD_ARGS+=(--port "$PORT")
[[ "$HEADLESS" -eq 1 ]] && ONBOARD_ARGS+=(--headless)
[[ "$NO_CREATE_DB" -eq 1 ]] && ONBOARD_ARGS+=(--no-create-db)
[[ "$NO_ENABLE" -eq 1 ]] && ONBOARD_ARGS+=(--no-enable)
[[ "$NO_START" -eq 1 ]] && ONBOARD_ARGS+=(--no-start)
[[ "$DRY_RUN" -eq 1 ]] && ONBOARD_ARGS+=(--dry-run)

step "Running: aictl ${ONBOARD_ARGS[*]}"
exec aictl "${ONBOARD_ARGS[@]}"
