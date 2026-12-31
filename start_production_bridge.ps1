# Starts your local Python backend (127.0.0.1:8000) and exposes it securely
# over HTTPS via Cloudflare Tunnel so your deployed Vercel app can reach it.
#
# Requires SCRAPER_API_SECRET set in BOTH .env.local and Vercel Environment Variables.

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $RepoRoot

if (-not (Get-Command cloudflared -ErrorAction SilentlyContinue)) {
    Write-Host "cloudflared is not installed. Installing via winget..." -ForegroundColor Yellow
    winget install --id Cloudflare.cloudflared -e --accept-source-agreements --accept-package-agreements
    if ($LASTEXITCODE -ne 0) {
        Write-Host "Could not install cloudflared automatically. Run:" -ForegroundColor Red
        Write-Host "  winget install --id Cloudflare.cloudflared -e"
        exit 1
    }
    $env:Path = [System.Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path", "User")
}

# Start local Python backend if port 8000 is not already listening.
$listening = Get-NetTCPConnection -LocalPort 8000 -State Listen -ErrorAction SilentlyContinue
if (-not $listening) {
    Write-Host "Starting local backend (backend\main.py) on http://127.0.0.1:8000 ..." -ForegroundColor Cyan
    Start-Process -FilePath "$RepoRoot\backend\.venv\Scripts\python.exe" `
        -ArgumentList "main.py" `
        -WorkingDirectory "$RepoRoot\backend" `
        -WindowStyle Normal
    Start-Sleep -Seconds 2
} else {
    Write-Host "Local backend is already running on port 8000." -ForegroundColor Green
}

Write-Host ""
Write-Host "Starting Cloudflare HTTPS tunnel to http://127.0.0.1:8000 ..." -ForegroundColor Cyan
Write-Host "Copy the https://*.trycloudflare.com URL printed below into Vercel:" -ForegroundColor Yellow
Write-Host "  LINKEDIN_SCRAPER_URL = <that https URL>" -ForegroundColor White
Write-Host "  SCRAPER_API_SECRET   = (value from your .env.local)" -ForegroundColor White
Write-Host "Press Ctrl+C to close the tunnel when done." -ForegroundColor DarkGray
Write-Host ""

cloudflared tunnel --url http://127.0.0.1:8000
