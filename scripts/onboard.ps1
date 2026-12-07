#requires -Version 5.1
<#
.SYNOPSIS
    One-command install and onboarding for aictl on Windows.
.DESCRIPTION
    Installs aictl (without requiring a git clone or Node.js), verifies Azure CLI sign-in
    for remote Kusto clusters, persists config.toml, enables hooks/OTel/VS Code integrations,
    creates the Kusto database if missing (when permitted), provisions Layout 16 tables/views,
    and starts the background daemon.
.EXAMPLE
    $env:AICTL_KUSTO_CLUSTER  = "<kusto-cluster-url>"   # ADX, Fabric Eventhouse, Synapse, or http://localhost:8080
    $env:AICTL_KUSTO_DATABASE = "<the-db-name>"
    .\onboard.ps1 -Root C:\Projects
.EXAMPLE
    .\onboard.ps1 -KustoCluster "<kusto-cluster-url>" -KustoDatabase "<the-db-name>" -CloneDir C:\OSS\aictl
.EXAMPLE
    .\onboard.ps1 -KustoCluster http://localhost:8080 -KustoDatabase aictl
#>
[CmdletBinding()]
param(
    [string]$KustoCluster = $env:AICTL_KUSTO_CLUSTER,

    [string]$KustoDatabase = $(if ($env:AICTL_KUSTO_DATABASE) { $env:AICTL_KUSTO_DATABASE } else { "aictl" }),

    [string[]]$Root = @(),

    [string]$ResourceGroup = "",
    [string]$Subscription = "",
    [string]$Location = "",
    [string]$Branch = "aictl_v2",
    [string]$RepoUrl = "https://github.com/zvi-code/aictl.git",
    [string]$CloneDir = "",
    [string]$Wheel = "",
    [string]$IndexUrl = $(if ($env:AICTL_INDEX_URL) { $env:AICTL_INDEX_URL } elseif ($env:PIP_INDEX_URL) { $env:PIP_INDEX_URL } else { "" }),
    [int]$Port = 0,
    [switch]$Headless,
    [switch]$NoCreateDb,
    [switch]$NoEnable,
    [switch]$NoStart,
    [switch]$DryRun,
    [switch]$SkipInstall
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

if (-not $KustoCluster) {
    throw "Kusto cluster URL is required. Set `$env:AICTL_KUSTO_CLUSTER or pass -KustoCluster <url>."
}

function Write-Step([string]$Msg) {
    Write-Host "`n==> $Msg" -ForegroundColor Cyan
}

function Find-Python {
    foreach ($cand in @("python", "py")) {
        $cmd = Get-Command $cand -ErrorAction SilentlyContinue
        if ($cmd) {
            $args = if ($cand -eq "py") { @("-3", "-c", "import sys; print(sys.version_info[:2] >= (3, 10))") } else { @("-c", "import sys; print(sys.version_info[:2] >= (3, 10))") }
            $ok = & $cand @args 2>$null
            if ($ok -eq "True") { return $cand }
        }
    }
    throw "Python 3.10+ is required and was not found on PATH. Install Python 3.12+ first."
}

function Resolve-AictlExe {
    $cmd = Get-Command aictl -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    $localBin = Join-Path $env:USERPROFILE ".local\bin\aictl.exe"
    if (Test-Path $localBin) {
        $env:PATH = "$(Split-Path $localBin);$env:PATH"
        return $localBin
    }
    return $null
}

if ($IndexUrl) {
    $env:PIP_INDEX_URL = $IndexUrl
    $env:UV_DEFAULT_INDEX = $IndexUrl
}

# 1. Install or upgrade aictl
if (-not $SkipInstall) {
    $py = Find-Python
    $uv = Get-Command uv -ErrorAction SilentlyContinue
    $spec = if ($Wheel) {
        $Wheel
    } elseif ($CloneDir) {
        if (-not (Test-Path (Join-Path $CloneDir ".git"))) {
            Write-Step "Cloning $RepoUrl (branch $Branch) into $CloneDir"
            git clone --branch $Branch $RepoUrl $CloneDir
        } else {
            Write-Step "Updating existing clone at $CloneDir"
            git -C $CloneDir pull --ff-only
        }
        $CloneDir
    } else {
        "aictl[all] @ git+$RepoUrl@$Branch"
    }

    if ($DryRun) {
        Write-Step "[dry-run] Would install aictl from: $spec"
    } elseif ($Wheel) {
        Write-Step "Installing aictl from wheel: $Wheel"
        if ($uv) {
            & uv tool install --force "$Wheel[all]"
        } else {
            if (-not (Get-Command pipx -ErrorAction SilentlyContinue)) {
                & $py -m pip install --user pipx
                & $py -m pipx ensurepath
            }
            & $py -m pipx install --force "$Wheel[all]"
        }
    } elseif ($CloneDir) {
        Write-Step "Installing aictl in editable mode from $CloneDir"
        if (-not (Get-Command pipx -ErrorAction SilentlyContinue)) {
            & $py -m pip install --user pipx
            & $py -m pipx ensurepath
        }
        & $py -m pipx install --force --editable "$CloneDir[all]"
    } else {
        Write-Step "Installing aictl[all] directly from Git ($Branch)"
        if ($uv) {
            & uv tool install --force $spec
        } else {
            if (-not (Get-Command pipx -ErrorAction SilentlyContinue)) {
                & $py -m pip install --user pipx
                & $py -m pipx ensurepath
            }
            & $py -m pipx install --force $spec
        }
    }
}

$aictlExe = Resolve-AictlExe
if (-not $aictlExe) {
    if ($DryRun) {
        Write-Host "aictl is not installed yet; dry-run stopping before 'aictl onboard'." -ForegroundColor Yellow
        exit 0
    }
    throw "aictl executable not found on PATH after install. Open a new terminal and run 'aictl onboard ...'."
}

# 2. Check Azure CLI sign-in for remote clusters
$isLocal = $KustoCluster -match "^https?://(localhost|127\.0\.0\.1|\[::1\]|host\.docker\.internal)(:|/|$)"
if (-not $isLocal -and -not $DryRun) {
    $az = Get-Command az -ErrorAction SilentlyContinue
    if ($az) {
        & az account show --output none 2>$null
        if ($LASTEXITCODE -ne 0) {
            Write-Step "Signing in to Azure CLI for Kusto access"
            & az login
        }
    } else {
        Write-Warning "Azure CLI ('az') not found on PATH. Install Azure CLI or pass --kusto-auth device to aictl onboard."
    }
}

# 3. Delegate to `aictl onboard`
$onboardArgs = @("onboard", "--kusto-cluster", $KustoCluster, "--kusto-database", $KustoDatabase)
foreach ($r in $Root) {
    if ($r.Trim()) { $onboardArgs += @("--root", $r) }
}
if ($ResourceGroup) { $onboardArgs += @("--resource-group", $ResourceGroup) }
if ($Subscription) { $onboardArgs += @("--subscription", $Subscription) }
if ($Location) { $onboardArgs += @("--location", $Location) }
if ($Port -gt 0) { $onboardArgs += @("--port", "$Port") }
if ($Headless) { $onboardArgs += "--headless" }
if ($NoCreateDb) { $onboardArgs += "--no-create-db" }
if ($NoEnable) { $onboardArgs += "--no-enable" }
if ($NoStart) { $onboardArgs += "--no-start" }
if ($DryRun) { $onboardArgs += "--dry-run" }

Write-Step "Running: aictl $($onboardArgs -join ' ')"
& $aictlExe @onboardArgs
exit $LASTEXITCODE
