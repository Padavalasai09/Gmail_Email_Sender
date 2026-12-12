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