# Gmail_Email_Sender

## Email search providers

The app can search Hunter.io, GetProspect, or Prospeo by company domain and optional job title. Searches require a connected Gmail account and a server-side provider API key. Hunter also supports verification-status filtering and two selectable server keys.

Set `GETPROSPECT_API_KEY` and `PROSPEO_API_KEY` in `.env.local` for local development. GetProspect searches reveal up to 25 work emails per page and may use one email credit per revealed address. Prospeo searches return up to 25 people per page; a non-empty search page may cost one credit, with another credit per verified email revealed. Prospeo enrichment is paced one person per request, and remaining profiles are queued so a bulk request cannot exceed the plan's rate limit. On a 429 response, the app shows reset details when the API provides them. Check current usage at [Prospeo API management](https://app.prospeo.io/api). The app confirms potentially billable actions first and does not request mobile numbers. Provider keys are never sent to the browser. For Vercel, add the variables in **Project Settings → Environment Variables**. Keep keys server-side; do not use a `NEXT_PUBLIC_` variable or commit them.

Set `HUNTER_API_KEY_JAWAHAR` and `HUNTER_API_KEY_SAI` for the two Hunter accounts. For backward compatibility, Jawahar's key can use `HUNTER_API_KEY`, and Sai's key can use `HUNTER_API_KEY_2`. The Hunter account dropdown defaults to Jawahar; if the selected key is missing, the server reports which setting needs configuration instead of silently switching accounts. Hunter searches may consume API credits. The app requests up to 20 results per batch using 10-result pages.

All providers append later result batches, track shown emails per connected Google account, and export loaded results as an Excel-compatible CSV file. By default, previously shown emails are skipped; the option to include them again is available.

## Supabase saved searches

Search results are tracked per verified Google account. By default, emails shown once are skipped in later searches, including searches with different providers or filters. The **Exclude previously shown emails** option can be turned off to include them again.

1. Run or rerun `supabase/hunter_search_cache.sql` in the Supabase SQL Editor. It creates the email-history table and migrates results from existing search caches.
2. Set `SUPABASE_URL` and the server-only `SUPABASE_SECRET_KEY` in `.env.local` for local development. The legacy `SUPABASE_SERVICE_ROLE_KEY` is also supported during migration.
3. Add both variables to Vercel Environment Variables and redeploy.

Every email returned to the UI is recorded as previously shown, whether or not it is added to recipients. Use **Clear shown email history** to clear that record and saved search positions for all providers; previously shown emails can then appear again. Keep the Supabase secret key server-side. Never use a `NEXT_PUBLIC_` prefix or commit the key.

## Outreach leads and Gmail insights

Run or rerun `supabase/outreach_features.sql` in the Supabase SQL Editor to enable send history and reply analysis. The app records successful sends by Google account, recipient, role, Gmail message, and thread, plus a unique contact ledger for repeat-send checks. Positive human replies are saved to `outreach_positive_replies` with the replying email, contacted address, role, and timestamps; automated, out-of-office, and delivery-status messages are excluded. Sending to a previously contacted address is skipped unless you confirm that you want to send again. The database is required for sending so the repeat-send check and history stay reliable.

The Outreach page uses one shared recipient list in the current browser. Existing SDE-1 and Data Engineer lists are merged into the shared list the first time the updated app loads. The Job leads page lets you save public post URLs and pasted post text; email addresses in that text are detected and can be added to the shared recipient list. Saved posts and recipients are browser-local and do not sync across devices. LinkedIn is not scraped; an authorized API provider can be integrated once selected.

Gmail Insights checks only threads linked to messages sent through this app. It uses Gmail's read-only scope to show reply snippets and the existing Gmail send scope to let you reply in-thread. Reply labels are keyword-based hints. Existing users need to reconnect Gmail and approve the added read-only permission. For Google OAuth production use, make sure your consent-screen configuration includes the requested Gmail read-only scope.

## Gemini AI drafting

The Outreach page can rephrase a draft, and Gmail Insights can suggest a reply based on the recent conversation. Both features send the draft or conversation text to Google's Gemini API. Set `GEMINI_API_KEY` in the server-side `.env.local` file; never expose it with a `NEXT_PUBLIC_` variable or commit it to source control. The default model is `gemini-3.5-flash-lite`; optionally set `GEMINI_MODEL` on the server to use another available model. Restart the Next.js server after changing environment variables. Suggestions remain editable and are never sent automatically.

## Chrome job-outreach extension

Run or rerun `supabase/outreach_extension_features.sql` to add captured-job and private resume storage tables.
For existing deployments, also run `supabase/ai_ml_outreach_role.sql` after the feature SQL files to allow AI/ML role records in send history and resumes.
The same extension migration creates the per-account outreach-template table. Edit the SDE-1, Data Engineer, and AI/ML extension templates on the **Resumes** page; supported tags are `{{company_name}}`, `{{job_title}}`, `{{job_id}}`, and `{{job_url}}`. These edits do not change the Home composer templates.

1. Open `chrome://extensions`, enable Developer mode, and choose **Load unpacked**.
2. Select the `chrome-extension/` directory.
3. In the extension popup, set the Smart Mail app URL to `http://localhost:3000` for local use or the deployed HTTPS app URL.
4. For the existing Gmail session to be reused, keep the app open and connected to Gmail. The extension sends credentials to the app API.
5. Set `CHROME_EXTENSION_ID` in the server environment to the extension ID shown on `chrome://extensions` for a stricter origin allowlist. Restart Next.js after changing it.

Choose **Capture and search** in the extension popup while viewing a listing, or enter a public job-posting URL to read that page directly. The popup warns that provider searches may use credits; clicking it captures the job title, company, location, description, URL, and posting ID, then starts the search automatically and opens the results with the draft and send action. Employer-hosted links can supply the company domain; portal and career-platform hosts are not mistaken for employer domains. Otherwise, Smart Mail uses employer metadata or Hunter Discover's exact company-name match. The optional company-domain field is a manual fallback. The extension does not scrape private account information.

The review page asks for confirmation before provider searches because provider calls may use credits. It searches recruiting and role-manager titles first for every role. If no new managers or talent-team leads are found, it searches role-specific engineers; if those also produce no new contacts, it ranks related job titles from the posting description and searches those. Results are deduplicated and previously shown/contacted addresses are excluded. The extension selects its job-specific template and role-specific resume; the captured job URL and ID are added to the draft. Gemini may lightly personalize the template without changing its factual claims. These job-specific templates apply only to extension outreach; the Home composer keeps its original generic Data Engineer and SDE templates.

## Job Discovery Hub

Run `supabase/job_discovery_hub.sql` in the Supabase SQL Editor before opening **Job Discovery Hub**. The hub refreshes configured company ATS boards and enabled search providers when the page opens and offers a manual **Refresh jobs** action. Add each company and its public board identifier; company categories are saved separately from job descriptions. Re-run the migration to add the applied-job field and Amazon connector constraint.

Public ATS connectors support Greenhouse, Lever, Ashby, SmartRecruiters, the official Amazon Jobs India search feed, and PhonePe's public careers feed (`https://www.phonepe.com/apollo/job-postings/latest.json`). Quick-add sources are available for Amazon, PhonePe, and Paytm (Lever board `paytm`). The PhonePe connector follows the official careers page's public feed and imports only `PUBLIC` listings with an apply URL. PhonePe provides an update time but no original posting date; the update time is stored separately and its jobs are date-unknown, so enable **Include unknown posting dates** to display them. Search providers support Adzuna (`ADZUNA_APP_ID`, `ADZUNA_APP_KEY`), Jooble (`JOOBLE_API_KEY`), JSearch via RapidAPI (`RAPIDAPI_KEY`), and the public Remote OK feed. Add API credentials to the server's `.env.local` or deployment environment; never put them in browser code or commit them. Restart the app after changing local environment variables. Provider availability is shown in the hub without exposing credentials. Remote OK listings include source attribution and link back to the original listing. The Amazon feed returns mixed-country search results, so only rows marked for India are retained; its bounded recent searches do not mark older jobs closed.

LinkedIn, Naukri, Indeed, Wellfound, Foundit, Workday, and other company-career pages are not scraped or accessed around authentication/CAPTCHAs/rate limits. Oracle and Flipkart career links are provided, but automatic feeds are not enabled until their public endpoint/ATS identifiers can be verified. Foundit needs official partner API documentation before integration. Remotive's public feed is not used because its terms do not allow displaying its jobs on a third-party job board; integration requires a private API authorization that permits this use.

All postings from configured sources are retained, including roles outside SDE, Data Engineering, and AI/ML. The dashboard can filter SDE, Data Engineer, AI/ML, or other roles. AI/ML jobs are included in provider searches; jobs without a configured skill profile are displayed without a match score, and outreach is disabled for unclassified roles.

Original posting timestamps are used only when a source supplies them. Greenhouse postings with no publication date remain explicitly unknown; first-discovered timestamps are stored separately and never used as posting dates. Jobs removed from a successfully fetched complete public board are marked closed. The initial date filter is the last 7 days, and unknown dates are excluded until explicitly included; jobs explicitly requiring over two years are excluded by default. Jobs can be marked applied and are hidden from the list by default; use **Show applied jobs** to review or undo that status. Adzuna and JSearch requests use a one-week window where supported.

Skill matching currently compares job descriptions against the role-specific skill lists configured for SDE and Data Engineering. AI/ML and Other roles are shown without a skill-match score. Matching does not parse private PDF/DOCX resumes; validate the skill profiles against your uploaded resumes before relying on scores. The matching role resume is attached when you continue into the existing outreach flow.

## Resume library

Open **Resumes** in the workspace. Upload one PDF, DOC, or DOCX resume for SDE-1, Data Engineer, and AI/ML Engineer; replacements update that role's saved resume. The manual Outreach composer shows the resume for its selected role and attaches it by default; you can turn it off or add other files. Files are stored in the private `outreach-resumes` Supabase bucket and are never exposed as public URLs.

## LinkedIn Finder (local sidecar)

The **LinkedIn Finder** tab (`/linkedin-contacts`) connects to the local Python Playwright FastAPI backend located in `backend/` to search LinkedIn People, inspect public `/overlay/contact-info/` modals, export CSV/JSON, and add found emails directly to the shared Outreach recipient list (with automatic `Already contacted` checks against `outreach_contact_history` when Gmail and Supabase are connected).

Run the sidecar locally in a separate terminal (do **not** deploy `backend/` to serverless hosts such as Render/Vercel; it requires a visible Chromium window, persistent local cookies in `backend/linkedin_session/`, and your residential IP):

```powershell
cd backend
.\.venv\Scripts\python.exe main.py
```

By default, Next.js proxies `/api/linkedin/*` to `http://127.0.0.1:8000`. Set `LINKEDIN_SCRAPER_URL` in `.env.local` if the local backend runs on a different port.