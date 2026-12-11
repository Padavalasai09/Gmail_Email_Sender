import { createHash } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { getEmailSearchCacheUrl, getEmailSearchSeenEmailsUrl } from "@/lib/email-search-history";
import { getGoogleAccountEmail } from "@/lib/google-session";
import { getSupabaseConfig, getSupabaseHeaders } from "@/lib/supabase-rest";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const APOLLO_PAGE_SIZE = 10;
const EMAIL_PATTERN = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

type ApolloLead = {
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
  if (labels.length < 2 || labels.some((label) => !/^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label))) {
    return null;
  }
  return domain;
}

function getApolloError(value: unknown) {
  if (!isRecord(value)) return null;
  if (isRecord(value.error_details) && typeof value.error_details.message === "string") {
    return value.error_details.message;
  }
  if (typeof value.error_message === "string") return value.error_message;
  if (typeof value.message === "string") return value.message;
  if (typeof value.error === "string") return value.error;
  return null;
}

function getApolloErrorMessage(status: number, payload: unknown) {
  if (status === 401 || status === 403) {
    return "Apollo rejected this API key or search access. Check the key permissions and your Apollo plan.";
  }
  if (status === 429) return "Apollo's API rate limit was reached. Try again later.";
  return getApolloError(payload) || "Apollo could not complete this search. Check your API access and try again.";
}

export async function GET() {
  return NextResponse.json({ configured: Boolean(process.env.APOLLO_API_KEY?.trim()) });
}

export async function POST(request: NextRequest) {
  const account = await getGoogleAccountEmail(request);
  if ("response" in account) return account.response;

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return NextResponse.json({ error: "The Apollo search request is invalid." }, { status: 400 });
  }
  if (!isRecord(payload) || typeof payload.domain !== "string") {
    return NextResponse.json({ error: "Enter a company domain to search." }, { status: 400 });
  }

  const domain = normalizeDomain(payload.domain);
  if (!domain) {
    return NextResponse.json({ error: "Enter a valid company domain, such as example.com." }, { status: 400 });
  }
  const jobTitle = typeof payload.jobTitle === "string" ? payload.jobTitle.trim().replace(/\s+/g, " ") : "";
  if (jobTitle.length > 100) {
    return NextResponse.json({ error: "The job title filter must be 100 characters or fewer." }, { status: 400 });
  }
  if (payload.excludePreviouslyShown !== undefined && typeof payload.excludePreviouslyShown !== "boolean") {
    return NextResponse.json({ error: "Invalid previously shown email option." }, { status: 400 });
  }
  const excludePreviouslyShown = payload.excludePreviouslyShown !== false;
  const apiKey = process.env.APOLLO_API_KEY?.trim();
  if (!apiKey) {
    return NextResponse.json(
      { error: "Apollo is not configured. Set APOLLO_API_KEY on the server and restart the app." },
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

  const cacheParts = ["apollo", domain, jobTitle.toLowerCase()];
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
    console.error("[apollo-cache] lookup_failed", { status: cacheResponse.status });
    return NextResponse.json({ error: "Could not read Apollo search progress. Verify the Supabase search-cache setup." }, { status: 502 });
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
  const page = cachedRow && typeof cachedRow.next_offset === "number"
    && Number.isSafeInteger(cachedRow.next_offset) && cachedRow.next_offset >= 1
    ? cachedRow.next_offset
    : 1;

  const searchUrl = new URL("https://api.apollo.io/api/v1/mixed_people/api_search");
  searchUrl.searchParams.append("q_organization_domains_list[]", domain);
  if (jobTitle) searchUrl.searchParams.append("person_titles[]", jobTitle);
  searchUrl.searchParams.set("page", String(page));
  searchUrl.searchParams.set("per_page", String(APOLLO_PAGE_SIZE));

  let searchResponse: Response;
  try {
    searchResponse = await fetch(searchUrl, {
      method: "POST",
      headers: { Accept: "application/json", "X-Api-Key": apiKey },
      cache: "no-store",
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    return NextResponse.json(
      { error: timedOut ? "Apollo search timed out. Please try again." : "Could not reach Apollo. Please try again." },
      { status: timedOut ? 504 : 502 },
    );
  }

  let searchData: unknown;
  try {
    searchData = await searchResponse.json();
  } catch {
    return NextResponse.json({ error: "Apollo returned an unreadable search response." }, { status: 502 });
  }
  if (!searchResponse.ok) {
    return NextResponse.json({ error: getApolloErrorMessage(searchResponse.status, searchData) }, {
      status: searchResponse.status === 429 ? 429 : 502,
    });
  }
  if (!isRecord(searchData) || !Array.isArray(searchData.people)) {
    return NextResponse.json({ error: "Apollo returned an unexpected people-search response." }, { status: 502 });
  }

  const people = searchData.people.filter((person): person is Record<string, unknown> =>
    isRecord(person) && typeof person.id === "string" && person.id.length > 0,
  );
  const enrichablePeople = people.filter((person) => person.has_email === true).slice(0, APOLLO_PAGE_SIZE);
  let matchedPeople: unknown[] = [];
  let creditsConsumed: number | null = null;

  if (enrichablePeople.length > 0) {
    const enrichUrl = new URL("https://api.apollo.io/api/v1/people/bulk_match");
    enrichUrl.searchParams.set("reveal_personal_emails", "false");

    let enrichmentResponse: Response;
    try {
      enrichmentResponse = await fetch(enrichUrl, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "X-Api-Key": apiKey,
        },
        body: JSON.stringify({ details: enrichablePeople.map((person) => ({ id: person.id })) }),
        cache: "no-store",
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      return NextResponse.json(
        { error: timedOut ? "Apollo email enrichment timed out. Please try again." : "Could not reach Apollo email enrichment." },
        { status: timedOut ? 504 : 502 },
      );
    }

    let enrichmentData: unknown;
    try {
      enrichmentData = await enrichmentResponse.json();
    } catch {
      return NextResponse.json({ error: "Apollo returned an unreadable email-enrichment response." }, { status: 502 });
    }
    if (!enrichmentResponse.ok) {
      return NextResponse.json({ error: getApolloErrorMessage(enrichmentResponse.status, enrichmentData) }, {
        status: enrichmentResponse.status === 429 ? 429 : 502,
      });
    }
    if (!isRecord(enrichmentData) || !Array.isArray(enrichmentData.matches)) {
      return NextResponse.json({ error: "Apollo returned an unexpected email-enrichment response." }, { status: 502 });
    }
    matchedPeople = enrichmentData.matches;
    creditsConsumed = typeof enrichmentData.credits_consumed === "number" ? enrichmentData.credits_consumed : null;
  }

  const matchesById = new Map<string, Record<string, unknown>>();
  for (const match of matchedPeople) {
    if (isRecord(match) && typeof match.id === "string") matchesById.set(match.id, match);
  }
  const mappedLeads: ApolloLead[] = enrichablePeople.flatMap((person) => {
    const match = typeof person.id === "string" ? matchesById.get(person.id) : undefined;
    if (!match || typeof match.email !== "string" || !EMAIL_PATTERN.test(match.email)) return [];
    const organization = isRecord(person.organization) && typeof person.organization.name === "string"
      ? person.organization.name
      : "";
    const fullName = typeof match.name === "string" && match.name.trim()
      ? match.name.trim()
      : [match.first_name, match.last_name].filter((part): part is string => typeof part === "string" && Boolean(part.trim())).join(" ");

    return [{
      name: fullName || (typeof person.first_name === "string" ? person.first_name : "Name unavailable"),
      position: typeof match.title === "string"
        ? match.title
        : typeof person.title === "string" ? person.title : "",
      email: match.email.trim(),
      type: "work",
      verificationStatus: typeof match.email_status === "string" ? match.email_status : "unknown",
      confidence: null,
      provenance: organization ? `Apollo.io — ${organization}` : "Apollo.io",
    }];
  });

  let skippedExisting = 0;
  let seenEmails = new Set<string>();
  if (excludePreviouslyShown && mappedLeads.length > 0) {
    const candidateEmails = Array.from(new Set(mappedLeads.map((lead) => lead.email.toLowerCase())));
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
      console.error("[apollo-cache] seen_lookup_failed", { status: seenResponse.status });
      return NextResponse.json({ error: "Could not check previously shown emails. Verify the Supabase search-cache setup." }, { status: 502 });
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
    seenEmails = new Set(
      seenRows
        .filter(isRecord)
        .map((row) => typeof row.email === "string" ? row.email.toLowerCase() : "")
        .filter(Boolean),
    );
  }

  const resultEmailKeys = new Set<string>();
  const results: ApolloLead[] = [];
  for (const lead of mappedLeads) {
    const emailKey = lead.email.toLowerCase();
    if ((excludePreviouslyShown && seenEmails.has(emailKey)) || resultEmailKeys.has(emailKey)) {
      skippedExisting += 1;
      continue;
    }
    resultEmailKeys.add(emailKey);
    results.push(lead);
  }

  if (mappedLeads.length > 0) {
    const seenUpsertUrl = getEmailSearchSeenEmailsUrl(supabase, account.email);
    seenUpsertUrl.searchParams.set("on_conflict", "user_email,email");
    try {
      const seenSaveResponse = await fetch(seenUpsertUrl, {
        method: "POST",
        headers: getSupabaseHeaders(supabase, {
          "Content-Type": "application/json",
          Prefer: "resolution=ignore-duplicates,return=minimal",
        }),
        body: JSON.stringify(mappedLeads.map((lead) => ({
          user_email: account.email,
          email: lead.email.toLowerCase(),
        }))),
        cache: "no-store",
        signal: AbortSignal.timeout(10_000),
      });
      if (!seenSaveResponse.ok) {
        console.error("[apollo-cache] seen_save_failed", { status: seenSaveResponse.status });
        return NextResponse.json(
          { error: "Apollo found work emails, but their history could not be saved. Results were withheld to prevent duplicates." },
          { status: 502 },
        );
      }
    } catch {
      return NextResponse.json(
        { error: "Apollo found work emails, but their history could not be saved. Results were withheld to prevent duplicates." },
        { status: 502 },
      );
    }
  }

  const totalEntries = typeof searchData.total_entries === "number" ? searchData.total_entries : null;
  const exhausted = people.length === 0
    || (totalEntries !== null ? page * APOLLO_PAGE_SIZE >= totalEntries : people.length < APOLLO_PAGE_SIZE);
  const organization = people
    .map((person) => isRecord(person.organization) && typeof person.organization.name === "string" ? person.organization.name : "")
    .find(Boolean) || domain;
  const nextPage = page + 1;
  const cacheRow = {
    user_email: account.email,
    cache_key: cacheKey,
    domain,
    job_title: jobTitle,
    verification_status: "",
    organization,
    results,
    next_offset: nextPage,
    updated_at: new Date().toISOString(),
  };
  const cacheUpsertUrl = getEmailSearchCacheUrl(supabase, account.email);
  cacheUpsertUrl.searchParams.set("on_conflict", "user_email,cache_key");

  let warning: string | null = null;
  try {
    const cacheSaveResponse = await fetch(cacheUpsertUrl, {
      method: "POST",
      headers: getSupabaseHeaders(supabase, {
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates,return=minimal",
      }),
      body: JSON.stringify(cacheRow),
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
    if (!cacheSaveResponse.ok) {
      console.error("[apollo-cache] save_failed", { status: cacheSaveResponse.status });
      warning = "Email history was saved, but Apollo paging progress could not be saved. The next search may repeat this page.";
    }
  } catch {
    console.error("[apollo-cache] save_failed", { reason: "network_error" });
    warning = "Email history was saved, but Apollo paging progress could not be saved. The next search may repeat this page.";
  }

  return NextResponse.json({
    domain,
    organization,
    results,
    pagesScanned: 1,
    skippedExisting,
    exhausted,
    excludePreviouslyShown,
    profilesSearched: people.length,
    profilesWithWorkEmail: enrichablePeople.length,
    creditsConsumed,
    warning,
  });
}
