# RuseTect: run the API + Live Console on Windows.
# Usage (PowerShell, in the repo folder; needs Rust from https://rustup.rs):
#   .\run_local.ps1                                   # bundled 100K-payment history sample
#   .\run_local.ps1 -HistoryGlob "D:\data\aml_HI-Small_part0*.csv.gz"   # full IBM HI-Small history (benchmark-level recall)
# You can also set $env:RUSETECT_HISTORY_GLOB instead of passing -HistoryGlob.
param(
    [string]$HistoryGlob = $env:RUSETECT_HISTORY_GLOB,
    [int]$Port = 8001
)
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot
cargo build --release -p rusetect-server

if ($HistoryGlob) {
    $env:RUSETECT_HISTORY_GLOB = $HistoryGlob
    Write-Host "Account history: $HistoryGlob"
} else {
    Write-Host "No history glob set - the console uses the bundled 100K-payment sample (lower recall)."
}

$env:RUSETECT_ROOT = $PSScriptRoot
# Demo (published keys; refuses the payment webhook and batch upload) only when the operator chose no mode: with
# RUSETECT_ANALYST_KEYS set this is a real deployment, and the server checks its keys and secrets at start-up.
# $env: changes outlive this script in the calling session, so the script removes a demo flag it set itself.
$demoSetHere = $false
if (-not $env:RUSETECT_DEMO -and -not $env:RUSETECT_ANALYST_KEYS) { $env:RUSETECT_DEMO = "1"; $demoSetHere = $true }
try {
    if ($env:RUSETECT_ANALYST_KEYS -and $env:RUSETECT_DEMO -eq "1") {
        Write-Warning ("RUSETECT_DEMO=1 is set (perhaps left from an earlier demo run), so the server runs the demo and " +
            "refuses the payment webhook and batch upload. To use RUSETECT_ANALYST_KEYS, run: Remove-Item Env:RUSETECT_DEMO")
    }
    Start-Job -ScriptBlock { param($p) Start-Sleep 3; Start-Process "http://localhost:$p/" } -ArgumentList $Port | Out-Null
    & .\target\release\rusetect-server.exe --host 127.0.0.1 --port $Port
} finally {
    if ($demoSetHere) { Remove-Item Env:RUSETECT_DEMO -ErrorAction SilentlyContinue }
}
