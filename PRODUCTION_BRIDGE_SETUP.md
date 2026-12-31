# Production Bridge Setup (Local Backend + Vercel)

## What runs always-on in the cloud (NO laptop or tunnel needed)
- **Job Discovery Hub (`/job-discovery`)** runs **100% on Vercel serverless** (`lib/fresh-jobs-engine.ts` + `/api/fresh-jobs/sources` + `/api/fresh-jobs/scan`), scanning 12+ live sources (30+ startup ATS boards, HN, Remotive, Remote OK, Himalayas, Arbeitnow, Jobicy, WWR, Working Nomads, Adzuna, Jooble) 24/7 with browser `localStorage` history.
- **Gmail Outreach & Insights** run 100% on Vercel + Supabase.

## What needs your local PC bridge
- **LinkedIn Finder (`/linkedin-contacts`)** and **Workday Auto-Fill (`/workday`)** launch your local visible Playwright Chromium session (`backend/main.py` on port `8000`) authenticated via `SCRAPER_API_SECRET`.

---

## Permanent Tunnel Setup (Recommended — URL Never Expires)

Free anonymous `trycloudflare.com` quick tunnels expire periodically. Switch once to a **free permanent static domain on ngrok** (`lib/linkedin-scraper.ts` already sends `ngrok-skip-browser-warning: true`):

1. Sign in (free) at https://dashboard.ngrok.com
2. Copy your **Authtoken** (`Your Authtoken` page)
3. Claim your free **Static Domain** (`Domains` → `Create Domain`)
4. Run once inside the repo folder:
   ```powershell
   .\setup_ngrok.ps1
   ```
5. In **Vercel → Project Settings → Environment Variables**, set once permanently:
   - `LINKEDIN_SCRAPER_URL` = `https://<your-static-domain>`
   - `SCRAPER_API_SECRET` = value from your local `.env.local`
6. Redeploy Vercel once.

## Daily usage
Run one command in PowerShell inside the repo folder:
```powershell
.\start_production_bridge.ps1
```
- If `NGROK_STATIC_DOMAIN` is set in `.env.local`, it starts your local backend (if needed) and runs your **permanent ngrok tunnel with auto-restart on network drops**.
- If `NGROK_STATIC_DOMAIN` is not set yet, it falls back automatically to a temporary Cloudflare quick tunnel.

> **Security:** Every `/api/*` endpoint (except `/api/health`) validates the `X-Scraper-Token` header using constant-time comparison (`hmac.compare_digest`). Never commit `.env.local`.
