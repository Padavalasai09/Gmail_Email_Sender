import { createHash } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { getEmailSearchCacheUrl, getEmailSearchSeenEmailsUrl } from "@/lib/email-search-history";
import { getGoogleAccountEmail } from "@/lib/google-session";
import { getSupabaseConfig, getSupabaseHeaders } from "@/lib/supabase-rest";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const VERIFICATION_STATUSES = new Set(["valid", "accept_all", "unknown"]);
const HUNTER_API_PAGE_SIZE = 10;
const HUNTER_RESULT_BATCH_SIZE = 20;
const HUNTER_API_KEY_OPTIONS = [
  {
    id: "jawahar",
    label: "Jawahar Hunter key",
    envNames: ["HUNTER_API_KEY_JAWAHAR", "HUNTER_API_KEY"],
  },
  {
    id: "sai",
    label: "Sai Hunter key",
    envNames: ["HUNTER_API_KEY_SAI", "HUNTER_API_KEY_2"],
  },
] as const;

type HunterLead = {
  name: string;
  position: string;
  email: string;
  type: string;
  verificationStatus: string;
  confidence: number | null;
  provenance: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getConfiguredHunterKeys() {
  return HUNTER_API_KEY_OPTIONS.map((option) => {
    const apiKey = option.envNames
      .map((envName) => process.env[envName]?.trim())
      .find((value) => Boolean(value));
    return { ...option, apiKey };
  });
}

export async function GET() {
  const keys = getConfiguredHunterKeys();
  return NextResponse.json({
    keys: keys.map(({ id, label, apiKey }) => ({ id, label, configured: Boolean(apiKey) })),
    defaultKeyId: "jawahar",
  });
}

function mapHunterLeads(value: unknown): HunterLead[] | null {
  if (!Array.isArray(value)) return null;
  return value.flatMap((entry) => {
    if (!isRecord(entry) || typeof entry.value !== "string" || !entry.value.trim()) return [];
    const firstName = typeof entry.first_name === "string" ? entry.first_name : "";
    const lastName = typeof entry.last_name === "string" ? entry.last_name : "";
    const verification = isRecord(entry.verification) ? entry.verification : null;

    return [{
      name: [firstName, lastName].filter(Boolean).join(" ") || "Name unavailable",
      position: typeof entry.position === "string" ? entry.position : "",
      email: entry.value.trim(),
      type: typeof entry.type === "string" ? entry.type : "unknown",
      verificationStatus: verification && typeof verification.status === "string"
        ? verification.status
        : "unknown",
      confidence: typeof entry.confidence === "number" ? entry.confidence : null,
      provenance: typeof entry.provenance === "string" ? entry.provenance : "unknown",
    }];
  });
}

function normalizeDomain(value: string) {
  const input = value.trim().replace(/^@/, "");
  if (!input || input.length > 300) return null;

  let url: URL;
  try {
    url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(input) ? input : `https://${input}`);
  } catch {
    return null;
  }
  if (url.username || url.password || url.port || url.search || url.hash) return null;

  const domain = url.hostname.toLowerCase().replace(/^www\./, "");
  const labels = domain.split(".");
  if (
    labels.length < 2 ||
    labels.some((label) => !/^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label))
  ) {
    return null;
  }
  return domain;
}

function getHunterError(value: unknown) {
  if (!isRecord(value) || !Array.isArray(value.errors)) return null;
  const firstError = value.errors.find(isRecord);
  if (!firstError) return null;
  if (typeof firstError.details === "string") return firstError.details;
  if (typeof firstError.id === "string") return firstError.id;
  return null;
}

export async function POST(request: NextRequest) {
  const account = await getGoogleAccountEmail(request);
  if ("response" in account) return account.response;

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return NextResponse.json({ error: "The search request is invalid." }, { status: 400 });
  }
  if (!isRecord(payload) || typeof payload.domain !== "string") {
    return NextResponse.json({ error: "Enter a company domain to search." }, { status: 400 });
  }

  const domain = normalizeDomain(payload.domain);
  if (!domain) {
    return NextResponse.json({ error: "Enter a valid company domain, such as example.com." }, { status: 400 });
  }

  if (payload.jobTitles !== undefined && !Array.isArray(payload.jobTitles)) {
    return NextResponse.json({ error: "Choose valid job-title filters." }, { status: 400 });
  }
  const rawJobTitles = Array.isArray(payload.jobTitles)
    ? payload.jobTitles
    : typeof payload.jobTitle === "string" ? [payload.jobTitle] : [];
  if (rawJobTitles.some((value) => typeof value !== "string")) {
    return NextResponse.json({ error: "Choose valid job-title filters." }, { status: 400 });
  }
  const jobTitles = Array.from(new Map(
    rawJobTitles
      .filter((value): value is string => typeof value === "string")
      .map((value) => value.trim().replace(/\s+/g, " "))
      .filter(Boolean)
      .map((value) => [value.toLowerCase(), value]),
  ).values());
  if (jobTitles.length > 12 || jobTitles.some((title) => title.length > 100)) {
    return NextResponse.json({ error: "Use up to 12 job-title filters, each 100 characters or fewer." }, { status: 400 });
  }
  const jobTitle = jobTitles.join(", ");

  if (payload.verificationStatus !== undefined && typeof payload.verificationStatus !== "string") {
    return NextResponse.json({ error: "Choose a valid verification status." }, { status: 400 });
  }
  const verificationStatus = typeof payload.verificationStatus === "string" ? payload.verificationStatus : "";
  if (verificationStatus && !VERIFICATION_STATUSES.has(verificationStatus)) {
    return NextResponse.json({ error: "Choose a valid verification status." }, { status: 400 });
  }
  if (payload.excludePreviouslyShown !== undefined && typeof payload.excludePreviouslyShown !== "boolean") {
    return NextResponse.json({ error: "Invalid previously shown email option." }, { status: 400 });
  }
  const excludePreviouslyShown = payload.excludePreviouslyShown !== false;
  const hunterKeyId = payload.hunterKeyId === undefined ? "jawahar" : payload.hunterKeyId;
  if (typeof hunterKeyId !== "string") {
    return NextResponse.json({ error: "Choose a configured Hunter API key." }, { status: 400 });
  }
  const selectedHunterKey = getConfiguredHunterKeys().find((key) => key.id === hunterKeyId);
  if (!selectedHunterKey) {
    return NextResponse.json({ error: "Choose Jawahar Hunter key or Sai Hunter key." }, { status: 400 });
  }
  if (!selectedHunterKey.apiKey) {
    const envName = selectedHunterKey.envNames.join(" or ");
    return NextResponse.json(
      { error: `${selectedHunterKey.label} is not configured. Set ${envName} in the server environment and restart the app.` },
      { status: 503 },
    );
  }

  const supabase = getSupabaseConfig();
  if (!supabase) {
    return NextResponse.json(
      { error: "Search caching is not configured. Add SUPABASE_URL and SUPABASE_SECRET_KEY to the server environment." },
      { status: 503 },
    );
  }

  const cacheParts = [domain, jobTitle.toLowerCase(), verificationStatus, hunterKeyId];
  if (!excludePreviouslyShown) cacheParts.push("include-previously-shown");
  const cacheKey = createHash("sha256").update(JSON.stringify(cacheParts)).digest("hex");
  const cacheUrl = getEmailSearchCacheUrl(supabase, account.email, cacheKey);
  cacheUrl.searchParams.set("select", "next_offset,organization");

  let cacheResponse: Response;
  try {
    cacheResponse = await fetch(cacheUrl, {
      headers: getSupabaseHeaders(supabase),
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return NextResponse.json({ error: "Could not reach the saved-search database. Please try again." }, { status: 502 });
  }
  if (!cacheResponse.ok) {
    console.error("[hunter-cache] lookup_failed", { status: cacheResponse.status });
    return NextResponse.json(
      { error: "Could not read search progress. Verify the updated Supabase SQL setup and server configuration." },
      { status: 502 },
    );
  }

  let cachedRows: unknown;
  try {
    cachedRows = await cacheResponse.json();
  } catch {
    return NextResponse.json({ error: "Supabase returned an unreadable cache response." }, { status: 502 });
  }
  if (!Array.isArray(cachedRows)) {
    return NextResponse.json({ error: "Supabase returned an unexpected cache response." }, { status: 502 });
  }

  const cachedRow = cachedRows.find(isRecord);
  let offset = cachedRow && typeof cachedRow.next_offset === "number"
    && Number.isSafeInteger(cachedRow.next_offset) && cachedRow.next_offset >= 0
    ? cachedRow.next_offset
    : 0;

  const results: HunterLead[] = [];
  const resultEmailKeys = new Set<string>();
  let skippedExisting = 0;
  let pagesScanned = 0;
  let organization = cachedRow && typeof cachedRow.organization === "string" ? cachedRow.organization : "";
  let resultDomain = domain;
  let exhausted = false;
  let warning: string | null = null;

  while (results.length < HUNTER_RESULT_BATCH_SIZE && !exhausted) {
    const url = new URL("https://api.hunter.io/v2/domain-search");
    url.searchParams.set("domain", domain);
    url.searchParams.set("limit", String(HUNTER_API_PAGE_SIZE));
    url.searchParams.set("offset", String(offset));
    if (jobTitle) url.searchParams.set("job_titles", jobTitle);
    if (verificationStatus) url.searchParams.set("verification_status", verificationStatus);

    let response: Response;
    try {
      response = await fetch(url, {
        headers: {
          Accept: "application/json",
          "X-API-KEY": selectedHunterKey.apiKey,
        },
        cache: "no-store",
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      const message = timedOut ? "Hunter search timed out. Please try again." : "Could not reach Hunter. Please try again.";
      if (pagesScanned === 0) {
        return NextResponse.json({ error: message }, { status: timedOut ? 504 : 502 });
      }
      warning = `Hunter stopped paging early: ${message}`;
      break;
    }

    let result: unknown;
    try {
      result = await response.json();
    } catch {
      if (pagesScanned === 0) {
        return NextResponse.json({ error: "Hunter returned an unreadable response." }, { status: 502 });
      }
      warning = "Hunter returned an unreadable response while looking for more new contacts.";
      break;
    }

    if (!response.ok) {
      const detail = getHunterError(result);
      const message = response.status === 401
        ? "Hunter rejected the API key. Check the server-side HUNTER_API_KEY."
        : response.status === 403
          ? "Hunter denied this search. Check your Hunter plan and API access."
          : response.status === 429
            ? "Hunter usage limit reached. Try again later or check your plan."
            : detail || "Hunter could not complete this search.";
      if (pagesScanned === 0) {
        return NextResponse.json({ error: message }, { status: response.status === 429 ? 429 : 502 });
      }
      warning = `Hunter stopped paging early: ${message}`;
      break;
    }

    if (!isRecord(result) || !isRecord(result.data) || !Array.isArray(result.data.emails)) {
      if (pagesScanned === 0) {
        return NextResponse.json({ error: "Hunter returned data in an unexpected format." }, { status: 502 });
      }
      warning = "Hunter returned unexpected data while looking for more new contacts.";
      break;
    }

    const rawEmails = result.data.emails;
    const pageLeads = mapHunterLeads(rawEmails);
    if (!pageLeads) {
      return NextResponse.json({ error: "Hunter returned an unexpected email list." }, { status: 502 });
    }
    if (typeof result.data.organization === "string") organization = result.data.organization;
    if (typeof result.data.domain === "string") resultDomain = result.data.domain;
    pagesScanned += 1;

    if (pageLeads.length > 0) {
      let seenEmailKeys = new Set<string>();
      if (excludePreviouslyShown) {
        const candidateEmails = Array.from(new Set(pageLeads.map((lead) => lead.email.toLowerCase())));
        let seenResponse: Response;
        try {
          seenResponse = await fetch(getEmailSearchSeenEmailsUrl(supabase, account.email, candidateEmails), {
            headers: getSupabaseHeaders(supabase),
            cache: "no-store",
            signal: AbortSignal.timeout(10_000),
          });
        } catch {
          return NextResponse.json({ error: "Could not check previously shown emails in Supabase." }, { status: 502 });
        }
        if (!seenResponse.ok) {
          console.error("[hunter-cache] seen_lookup_failed", { status: seenResponse.status });
          return NextResponse.json(
            { error: "Could not check previously shown emails. Verify the updated Supabase SQL setup." },
            { status: 502 },
          );
        }

        let seenRows: unknown;
        try {
          seenRows = await seenResponse.json();
        } catch {
          return NextResponse.json({ error: "Supabase returned an unreadable email-history response." }, { status: 502 });
        }
        if (!Array.isArray(seenRows)) {
          return NextResponse.json({ error: "Supabase returned an unexpected email-history response." }, { status: 502 });
        }
        seenEmailKeys = new Set(
          seenRows
            .filter(isRecord)
            .map((row) => typeof row.email === "string" ? row.email.toLowerCase() : "")
            .filter(Boolean),
        );
      }

      for (const lead of pageLeads) {
        const emailKey = lead.email.toLowerCase();
        if (seenEmailKeys.has(emailKey) || resultEmailKeys.has(emailKey)) {
          skippedExisting += 1;
          continue;
        }
        if (results.length < HUNTER_RESULT_BATCH_SIZE) {
          results.push(lead);
          resultEmailKeys.add(emailKey);
        }
      }
    }

    offset += rawEmails.length;
    const totalResults = isRecord(result.meta) && typeof result.meta.results === "number"
      ? result.meta.results
      : null;
    exhausted = rawEmails.length === 0
      || (totalResults !== null
        ? offset >= totalResults
        : rawEmails.length < HUNTER_API_PAGE_SIZE);
  }

  const updatedAt = new Date().toISOString();
  if (results.length > 0) {
    const seenUpsertUrl = getEmailSearchSeenEmailsUrl(supabase, account.email);
    seenUpsertUrl.searchParams.set("on_conflict", "user_email,email");
    try {
      const seenSaveResponse = await fetch(seenUpsertUrl, {
        method: "POST",
        headers: getSupabaseHeaders(supabase, {
          "Content-Type": "application/json",
          Prefer: "resolution=ignore-duplicates,return=minimal",
        }),
        body: JSON.stringify(results.map((lead) => ({
          user_email: account.email,
          email: lead.email.toLowerCase(),
        }))),
        cache: "no-store",
        signal: AbortSignal.timeout(10_000),
      });
      if (!seenSaveResponse.ok) {
        console.error("[hunter-cache] seen_save_failed", { status: seenSaveResponse.status });
        return NextResponse.json(
          { error: "Hunter found new emails, but their history could not be saved. The results were withheld to prevent duplicates; Hunter credits may have been used." },
          { status: 502 },
        );
      }
    } catch {
      return NextResponse.json(
        { error: "Hunter found new emails, but their history could not be saved. The results were withheld to prevent duplicates; Hunter credits may have been used." },
        { status: 502 },
      );
    }
  }

  const cacheRow = {
    user_email: account.email,
    cache_key: cacheKey,
    domain,
    job_title: jobTitle,
    verification_status: verificationStatus,
    organization,
    results,
    next_offset: offset,
    updated_at: updatedAt,
  };
  const upsertUrl = getEmailSearchCacheUrl(supabase, account.email);
  upsertUrl.searchParams.set("on_conflict", "user_email,cache_key");

  let cacheSaved = false;
  try {
    const saveResponse = await fetch(upsertUrl, {
      method: "POST",
      headers: getSupabaseHeaders(supabase, {
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates,return=minimal",
      }),
      body: JSON.stringify(cacheRow),
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
    cacheSaved = saveResponse.ok;
    if (!saveResponse.ok) {
      console.error("[hunter-cache] save_failed", { status: saveResponse.status });
    }
  } catch {
    console.error("[hunter-cache] save_failed", { reason: "network_error" });
  }

  if (!cacheSaved) {
    warning = [
      warning,
      "Email history was saved, but the paging position was not. The next search may rescan earlier Hunter pages.",
    ].filter(Boolean).join(" ");
  }

  return NextResponse.json({
    domain: resultDomain,
    organization,
    results,
    cacheSaved,
    pagesScanned,
    skippedExisting,
    exhausted,
    excludePreviouslyShown,
    hunterKeyId,
    warning,
  });
}

export async function DELETE(request: NextRequest) {
  const account = await getGoogleAccountEmail(request);
  if ("response" in account) return account.response;

  const supabase = getSupabaseConfig();
  if (!supabase) {
    return NextResponse.json(
      { error: "Search caching is not configured. Add SUPABASE_URL and SUPABASE_SECRET_KEY to the server environment." },
      { status: 503 },
    );
  }

  try {
    const cacheResponse = await fetch(getEmailSearchCacheUrl(supabase, account.email), {
      method: "DELETE",
      headers: getSupabaseHeaders(supabase, { Prefer: "return=minimal" }),
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
    if (!cacheResponse.ok) {
      console.error("[hunter-cache] clear_cache_failed", { status: cacheResponse.status });
      return NextResponse.json({ error: "Could not clear search progress from Supabase." }, { status: 502 });
    }

    const seenResponse = await fetch(getEmailSearchSeenEmailsUrl(supabase, account.email), {
      method: "DELETE",
      headers: getSupabaseHeaders(supabase, { Prefer: "return=minimal" }),
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
    if (!seenResponse.ok) {
      console.error("[hunter-cache] clear_seen_failed", { status: seenResponse.status });
      return NextResponse.json({ error: "Search cursors were cleared, but previously shown emails could not be cleared." }, { status: 502 });
    }
    return NextResponse.json({ cleared: true });
  } catch {
    return NextResponse.json({ error: "Could not reach Supabase to clear search history." }, { status: 502 });
  }
}
