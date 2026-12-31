# One-time setup for a PERMANENT, non-expiring ngrok static domain for LinkedIn Finder
# and Workday Auto-Fill.
#
# Before running:
#   1. Sign in (free) at https://dashboard.ngrok.com
#   2. Copy your Authtoken from: Your Authtoken
#   3. Claim your free Static Domain from: Domains -> Create Domain
#
# Usage:
#   .\setup_ngrok.ps1
#   .\setup_ngrok.ps1 -Authtoken "<token>" -Domain "<name>.ngrok-free.app"

param(
    [string]$Authtoken = "",
    [string]$Domain = "",
    [switch]$SkipStart
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $RepoRoot

$env:Path = [System.Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path", "User")

if (-not (Get-Command ngrok -ErrorAction SilentlyContinue)) {
    Write-Host "ngrok is not installed. Installing via winget..." -ForegroundColor Yellow
    winget install --id Ngrok.Ngrok -e --accept-source-agreements --accept-package-agreements
    if ($LASTEXITCODE -ne 0) {
        Write-Host "Could not install ngrok automatically. Install from https://ngrok.com/download" -ForegroundColor Red
        exit 1
    }
    $env:Path = [System.Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path", "User")
}

if (-not $Authtoken) {
    $secure = Read-Host "Paste your ngrok Authtoken (hidden)" -AsSecureString
    $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try {
        $Authtoken = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)
    } finally {
        [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    }
}

$Authtoken = $Authtoken.Trim()
if (-not $Authtoken) {
    Write-Host "Authtoken is required." -ForegroundColor Red
    exit 1
}

if (-not $Domain) {
    $Domain = Read-Host "Paste your free ngrok Static Domain (e.g. abc-xyz.ngrok-free.app)"
}

$Domain = $Domain.Trim() -replace "^https?://", ""
$Domain = $Domain.TrimEnd("/")
if (-not $Domain -or $Domain -notmatch "\.") {
    Write-Host "A valid static domain is required (e.g. your-name.ngrok-free.app)." -ForegroundColor Red
    exit 1
}

Write-Host "Configuring ngrok authtoken..." -ForegroundColor Cyan
ngrok config add-authtoken $Authtoken
if ($LASTEXITCODE -ne 0) {
    Write-Host "Failed to save ngrok authtoken." -ForegroundColor Red
    exit 1
}

# Save NGROK_STATIC_DOMAIN in .env.local without altering other keys.
$envPath = Join-Path $RepoRoot ".env.local"
$updated = $false
$lines = @()
if (Test-Path $envPath) {
    foreach ($line in Get-Content $envPath) {
        if ($line -match "^\s*NGROK_STATIC_DOMAIN\s*=") {
            $lines += "NGROK_STATIC_DOMAIN=`"$Domain`""
            $updated = $true
        } else {
            $lines += $line
        }
    }
}
if (-not $updated) {
    $lines += "NGROK_STATIC_DOMAIN=`"$Domain`""
}
Set-Content -Path $envPath -Value $lines -Encoding UTF8

Write-Host ""
Write-Host "Saved NGROK_STATIC_DOMAIN=$Domain in .env.local" -ForegroundColor Green
Write-Host ""
Write-Host "ONE FINAL STEP (one-time in Vercel):" -ForegroundColor Yellow
Write-Host "  Set LINKEDIN_SCRAPER_URL = https://$Domain" -ForegroundColor White
Write-Host "  (Production + Preview), then redeploy once." -ForegroundColor DarkGray
Write-Host "  (Or share just https://$Domain with your assistant to update & redeploy automatically.)" -ForegroundColor DarkGray
Write-Host ""

if (-not $SkipStart) {
    & (Join-Path $RepoRoot "start_production_bridge.ps1") -NgrokDomain $Domain
}
