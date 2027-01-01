param(
    [string]$Slot = "manual",
    [switch]$DryRun,
    [switch]$SkipBrowser
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $RepoRoot

$py = Join-Path $RepoRoot "backend\.venv\Scripts\python.exe"
$script = Join-Path $RepoRoot "backend\daily_autopilot.py"
$argsList = @($script, "--slot", $Slot)
if ($DryRun) { $argsList += "--dry-run" }
if ($SkipBrowser) { $argsList += "--skip-browser" }

& $py @argsList
