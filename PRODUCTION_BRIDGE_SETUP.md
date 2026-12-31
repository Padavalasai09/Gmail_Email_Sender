# Production Bridge Setup (Local Backend + Vercel)

Connects your deployed Vercel frontend to your local Python/Playwright backend (`backend/main.py`) over **HTTPS + `SCRAPER_API_SECRET` authentication**.

## One-time setup
1. Install `cloudflared` (automatic inside `start_production_bridge.ps1`, or manually):
   ```powershell
   winget install --id Cloudflare.cloudflared -e
   ```
2. In **Vercel → Project Settings → Environment Variables**, add:
   - `LINKEDIN_SCRAPER_URL` = the `https://*.trycloudflare.com` URL printed by `start_production_bridge.ps1`
   - `SCRAPER_API_SECRET` = the exact value saved in your local `.env.local`
3. Redeploy Vercel after saving env vars.

## Daily usage
Run one command in PowerShell inside the repo folder:
```powershell
.\start_production_bridge.ps1
```
This starts `backend/main.py` (if not already running) and opens the encrypted Cloudflare tunnel. Keep the window open while using LinkedIn Finder, Job Discovery Hub, or Workday Auto-Fill on production.

> **Security:** Every `/api/*` endpoint (except `/api/health`) validates the `X-Scraper-Token` header using constant-time comparison (`hmac.compare_digest`). Never commit `.env.local`.
