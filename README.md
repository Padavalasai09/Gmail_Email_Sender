# Gmail_Email_Sender

## Hunter.io email search

The app can search Hunter.io by company domain, optional job title, and verification status. Searches require a connected Gmail account and a Hunter API key on the server.

Set `HUNTER_API_KEY_JAWAHAR` and `HUNTER_API_KEY_SAI` in `.env.local` for local development. For backward compatibility, Jawahar's key can use `HUNTER_API_KEY`, and Sai's key can use `HUNTER_API_KEY_2`. The Hunter account dropdown is always enabled and defaults to Jawahar; if the selected key is missing, the server reports which setting needs configuration instead of silently switching accounts. Only a key identifier is sent to the server, never the API key itself. For Vercel, add these variables in **Project Settings → Environment Variables**. Keep keys server-side; do not use a `NEXT_PUBLIC_` variable or commit them.

Hunter searches may consume API credits. The app requests up to 10 results per search and exports them as an Excel-compatible CSV file.

## Supabase saved searches

Hunter results are tracked per verified Google account. By default, emails shown once are skipped in later searches, including searches with different filters. The **Exclude previously shown emails** option can be turned off to include them again. Each search returns up to 10 results; when exclusion is enabled, Hunter pages through results until it finds 10 unseen emails or exhausts the matching list. Paging may use additional Hunter credits.

1. Run or rerun `supabase/hunter_search_cache.sql` in the Supabase SQL Editor. It creates the email-history table and migrates results from existing search caches.
2. Set `SUPABASE_URL` and the server-only `SUPABASE_SECRET_KEY` in `.env.local` for local development. The legacy `SUPABASE_SERVICE_ROLE_KEY` is also supported during migration.
3. Add both variables to Vercel Environment Variables and redeploy.

Every email returned to the UI is recorded as previously shown, whether or not it is added to recipients. Use **Clear shown email history** to clear that record and the search positions; previously shown emails can then appear again. Keep the Supabase secret key server-side. Never use a `NEXT_PUBLIC_` prefix or commit the key.