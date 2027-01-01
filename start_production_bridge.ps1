# Starts your local Python backend (127.0.0.1:8000) and exposes it securely
# over HTTPS so your deployed Vercel app can reach LinkedIn Finder and Workday Auto-Fill.
#
# Modes:
#   1. Permanent ngrok static domain (recommended — URL NEVER expires):
#      Set NGROK_STATIC_DOMAIN=your-name.ngrok-free.app in .env.local (or run .\setup_ngrok.ps1)
#   2. Fallback Cloudflare quick tunnel (temporary URL that rotates on restart/expiry):
#      Used automatically if NGROK_STATIC_DOMAIN is not set.
#
# Note: Job Discovery Hub (/job-discovery) runs 100% on Vercel serverless and does NOT need this script.

param(
    [string]$NgrokDomain = "",
    [switch]$ForceCloudflare
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $RepoRoot

# Refresh PATH so newly installed ngrok/cloudflared are found immediately.
$env:Path = [System.Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path", "User")

function Get-EnvLocalValue {
    param([string]$Key)
    $envPath = Join-Path $RepoRoot ".env.local"
    if (-not (Test-Path $envPath)) { return "" }
    foreach ($line in Get-Content $envPath) {
        $trimmed = $line.Trim()
        if ($trimmed -eq "" -or $trimmed.StartsWith("#")) { continue }
        $idx = $trimmed.IndexOf("=")
        if ($idx -lt 1) { continue }
        $k = $trimmed.Substring(0, $idx).Trim()
        if ($k -ne $Key) { continue }
        $v = $trimmed.Substring($idx + 1).Trim()
        if (($v.StartsWith('"') -and $v.EndsWith('"')) -or ($v.StartsWith("'") -and $v.EndsWith("'"))) {
            $v = $v.Substring(1, $v.Length - 2)
        }
        return $v.Trim()
    }
    return ""
}

function Normalize-Domain {
    param([string]$Raw)
    if (-not $Raw) { return "" }
    $d = $Raw.Trim()
    $d = $d -replace "^https?://", ""
    $d = $d.TrimEnd("/")
    return $d
}

if (-not $NgrokDomain) {
    $NgrokDomain = Get-EnvLocalValue "NGROK_STATIC_DOMAIN"
}
$NgrokDomain = Normalize-Domain $NgrokDomain

# Start local Python backend if port 8000 is not already listening.
$listening = Get-NetTCPConnection -LocalPort 8000 -State Listen -ErrorAction SilentlyContinue
if (-not $listening) {
    Write-Host "Starting local backend (backend\main.py) on http://127.0.0.1:8000 ..." -ForegroundColor Cyan
    Start-Process -FilePath "$RepoRoot\backend\.venv\Scripts\python.exe" `
        -ArgumentList "main.py" `
        -WorkingDirectory "$RepoRoot\backend" `
        -WindowStyle Normal
    $ready = $false
    for ($i = 0; $i -lt 15; $i++) {
        Start-Sleep -Seconds 1
        try {
            $resp = Invoke-RestMethod -Uri "http://127.0.0.1:8000/api/health" -TimeoutSec 2 -ErrorAction Stop
            if ($resp.status -eq "ok") {
                $ready = $true
                break
            }
        } catch {}
    }
    if ($ready) {
        Write-Host "Local backend is healthy on http://127.0.0.1:8000." -ForegroundColor Green
    } else {
        Write-Host "Warning: backend did not respond to /api/health yet, continuing..." -ForegroundColor Yellow
    }
} else {
    Write-Host "Local backend is already running on port 8000." -ForegroundColor Green
}

$ngrokCmd = Get-Command ngrok -ErrorAction SilentlyContinue
if (-not $ForceCloudflare -and $NgrokDomain -and $ngrokCmd) {
    Write-Host ""
    Write-Host "Starting PERMANENT ngrok tunnel -> https://$NgrokDomain" -ForegroundColor Green
    Write-Host "Forwarding to http://127.0.0.1:8000 (auto-restarts on network drops)." -ForegroundColor Cyan
    Write-Host "Press Ctrl+C to stop." -ForegroundColor DarkGray
    Write-Host ""

    # ngrok 3.16+ uses --url; ngrok 3.3.x uses --domain. Auto-detect so both work.
    $helpText = (& $ngrokCmd.Source http --help 2>&1) -join "`n"
    $domainFlag = if ($helpText -match "--url\b") { "--url=$NgrokDomain" } else { "--domain=$NgrokDomain" }

    while ($true) {
        & $ngrokCmd.Source http $domainFlag 8000
        $code = $LASTEXITCODE
        Write-Host ""
        Write-Host "[$(Get-Date -Format 'HH:mm:ss')] ngrok exited (code $code). Restarting in 5s..." -ForegroundColor Yellow
        Start-Sleep -Seconds 5
    }
}

if (-not $ForceCloudflare -and -not $NgrokDomain) {
    Write-Host ""
    Write-Host "TIP: Run .\setup_ngrok.ps1 once to switch to a PERMANENT non-expiring ngrok URL." -ForegroundColor Yellow
}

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

Write-Host ""
Write-Host "Starting temporary Cloudflare HTTPS tunnel to http://127.0.0.1:8000 ..." -ForegroundColor Cyan
Write-Host "Copy the https://*.trycloudflare.com URL printed below into Vercel:" -ForegroundColor Yellow
Write-Host "  LINKEDIN_SCRAPER_URL = <that https URL>" -ForegroundColor White
Write-Host "Press Ctrl+C to close the tunnel when done." -ForegroundColor DarkGray
Write-Host ""

cloudflared tunnel --url http://127.0.0.1:8000
