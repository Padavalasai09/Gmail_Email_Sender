import { createHash } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { getEmailSearchCacheUrl, getEmailSearchSeenEmailsUrl } from "@/lib/email-search-history";
import { getGoogleAccountEmail } from "@/lib/google-session";
import { getSupabaseConfig, getSupabaseHeaders } from "@/lib/supabase-rest";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const EMAIL_PATTERN = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;
const PROSPEO_PAGE_SIZE = 25;
const PROSPEO_MIN_ENRICHMENT_INTERVAL_MS = 1100;
const prospeoEnrichmentQueues = new Map<string, Promise<void>>();
const prospeoLastEnrichmentAt = new Map<string, number>();

type Provider = "getprospect" | "prospeo";

type EmailLead = {
  name: string;
  position: string;
  email: string;
  type: string;
  verificationStatus: string;
  confidence: number | null;
  provenance: string;
};

type ProviderResults = {
  leads: EmailLead[];
  organization: string;
  exhausted: boolean;
  creditsConsumed: number | null;
  peopleSearched: number;
  pagesScanned?: number;
  profilesProcessed?: number;
  pendingProfiles?: number;
  rateLimit?: ProspeoRateLimit;
};

type ProspeoProfile = {
  personId: string;
  name: string;
  position: string;
  organization: string;
};

type ProspeoPendingState = {
  kind: "prospeo_pending";
  page: number;
  totalPages: number | null;
  exhaustedAfterQueue: boolean;
  organization: string;
  searchWasFree: boolean;
  searchCreditsToReport: number;
  profiles: ProspeoProfile[];
};

type ProspeoRateLimit = {
  minuteRequestsLeft: number | null;
  dailyRequestsLeft: number | null;
  minuteResetSeconds: number | null;
  dailyResetSeconds: number | null;
};

class ProviderRequestError extends Error {
  status: number;
  retryAfterSeconds: number | null;

  constructor(message: string, status: number, retryAfterSeconds: number | null = null) {
    super(message);
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseProvider(value: string): Provider | null {
  return value === "getprospect" || value === "prospeo" ? value : null;
}

function getApiKey(provider: Provider) {
  return provider === "getprospect"
    ? process.env.GETPROSPECT_API_KEY?.trim()
    : process.env.PROSPEO_API_KEY?.trim();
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

function getProviderError(value: unknown) {
  if (!isRecord(value)) return null;
  if (typeof value.filter_error === "string") return value.filter_error;
  if (typeof value.message === "string") return value.message;
  if (Array.isArray(value.errors)) {
    const firstError = value.errors.find(isRecord);
    if (firstError && typeof firstError.message === "string") return firstError.message;
  }
  if (typeof value.error_code === "string") return value.error_code.replace(/_/g, " ");
  return null;
}

function getProviderErrorMessage(provider: Provider, status: number, value: unknown, apiKey: string) {
  if (isRecord(value) && value.error_code === "INVALID_API_KEY") {
    return `${provider === "getprospect" ? "GetProspect" : "Prospeo"} rejected the API key. Check the server-side key.`;
  }
  if (isRecord(value) && value.error_code === "INSUFFICIENT_CREDITS") {
    return "The provider account does not have enough credits for this request.";
  }
  if (status === 401 || status === 403) {
    return `${provider === "getprospect" ? "GetProspect" : "Prospeo"} rejected the API key or access. Check the key and account permissions.`;
  }
  if (status === 402) return "The provider account does not have enough credits for this request.";
  if (status === 429) return "The provider rate limit was reached. Wait before trying again.";
  const detail = getProviderError(value);
  return detail
    ? detail.replace(apiKey, "[redacted]")
    : `${provider === "getprospect" ? "GetProspect" : "Prospeo"} could not complete the search. Check its API access and filters.`;
}

function getHeaderNumber(headers: Headers, name: string) {
  const value = headers.get(name);
  if (value === null) return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function getProspeoRateLimit(response: Response): ProspeoRateLimit {
  return {
    minuteRequestsLeft: getHeaderNumber(response.headers, "x-minute-request-left"),
    dailyRequestsLeft: getHeaderNumber(response.headers, "x-daily-request-left"),
    minuteResetSeconds: getHeaderNumber(response.headers, "x-minute-reset-seconds"),
    dailyResetSeconds: getHeaderNumber(response.headers, "x-daily-reset-seconds"),
  };
}

function getProspeoRateLimitMessage(response: Response, url: string) {
  const endpoint = url.includes("bulk-enrich-person") ? "email-enrichment" : "search";
  const rateLimit = getProspeoRateLimit(response);
  const resetDetails: string[] = [];

  if (rateLimit.minuteResetSeconds !== null && rateLimit.minuteResetSeconds > 0) {
    resetDetails.push(`minute limit resets in about ${Math.ceil(rateLimit.minuteResetSeconds)} seconds`);
  } else {
    const retryAfter = getHeaderNumber(response.headers, "retry-after");
    if (retryAfter !== null && retryAfter > 0) {
      resetDetails.push(`retry after about ${Math.ceil(retryAfter)} seconds`);
    }
  }
  if (rateLimit.dailyResetSeconds !== null && rateLimit.dailyResetSeconds > 0) {
    resetDetails.push(`daily limit resets in about ${Math.ceil(rateLimit.dailyResetSeconds)} seconds`);
  }

  const remaining = [
    rateLimit.minuteRequestsLeft !== null
      ? `${rateLimit.minuteRequestsLeft} minute requests remaining`
      : "",
    rateLimit.dailyRequestsLeft !== null
      ? `${rateLimit.dailyRequestsLeft} daily requests remaining`
      : "",
  ].filter(Boolean);

  const retryAfterSeconds = rateLimit.dailyRequestsLeft === 0 && rateLimit.dailyResetSeconds !== null
    ? rateLimit.dailyResetSeconds
    : rateLimit.minuteRequestsLeft === 0 && rateLimit.minuteResetSeconds !== null
      ? rateLimit.minuteResetSeconds
      : getHeaderNumber(response.headers, "retry-after");

  return {
    message: [
      `Prospeo ${endpoint} rate limit reached.`,
      resetDetails.join("; "),
      remaining.join("; "),
      "Check plan usage at https://app.prospeo.io/api before retrying.",
    ].filter(Boolean).join(" "),
    retryAfterSeconds,
    rateLimit,
  };
}

async function postProviderJson(
  provider: Provider,
  url: string,
  apiKey: string,
  body: unknown,
  timeoutMs: number,
) {
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: provider === "getprospect"
        ? { Accept: "application/json", "Content-Type": "application/json", "x-api-key": apiKey }
        : { Accept: "application/json", "Content-Type": "application/json", "X-KEY": apiKey },
      body: JSON.stringify(body),
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    const name = provider === "getprospect" ? "GetProspect" : "Prospeo";
    throw new ProviderRequestError(
      timedOut
        ? `${name} timed out; the provider may have processed the request and used credits. Check your provider account before retrying.`
        : `Could not reach ${name}; the provider may have processed the request and used credits. Check your provider account before retrying.`,
      timedOut ? 504 : 502,
    );
  }

  let data: unknown;
  try {
    data = await response.json();
  } catch {
    throw new ProviderRequestError("The provider returned an unreadable response; credits may have been used. Check the provider account before retrying.", 502);
  }

  const prospeoNoResults = provider === "prospeo"
    && isRecord(data)
    && data.error === true
    && data.error_code === "NO_RESULTS";
  if (!response.ok && !prospeoNoResults) {
    const rateLimitDetails = response.status === 429 && provider === "prospeo"
      ? getProspeoRateLimitMessage(response, url)
      : null;
    const message = rateLimitDetails
      ? rateLimitDetails.message
      : getProviderErrorMessage(provider, response.status, data, apiKey);
    throw new ProviderRequestError(
      message,
      response.status === 429 ? 429 : response.status === 400 ? 400 : 502,
      rateLimitDetails?.retryAfterSeconds ?? null,
    );
  }
  return {
    data,
    rateLimit: provider === "prospeo" ? getProspeoRateLimit(response) : null,
  };
}

function mapGetProspectResults(data: unknown, domain: string, page: number): ProviderResults {
  if (!isRecord(data) || !Array.isArray(data.data)) {
    throw new ProviderRequestError("GetProspect returned an unexpected response; email credits may have been used. Check the provider account before retrying.", 502);
  }
  const people = data.data.filter(isRecord);
  const leads: EmailLead[] = people.flatMap((person) => {
    const email = isRecord(person.email) ? person.email : null;
    const address = email && typeof email.address === "string" ? email.address.trim() : "";
    if (!email || email.status !== "valid" || !EMAIL_PATTERN.test(address)) return [];

    const position = isRecord(person.primary_position) ? person.primary_position : null;
    const company = position && isRecord(position.company) ? position.company : null;
    const name = typeof person.full_name === "string" && person.full_name.trim()
      ? person.full_name.trim()
      : [person.first_name, person.last_name]
          .filter((part): part is string => typeof part === "string" && Boolean(part.trim()))
          .join(" ") || "Name unavailable";
    const organization = company && typeof company.name === "string" ? company.name : "";

    return [{
      name,
      position: position && typeof position.job_title === "string" ? position.job_title : "",
      email: address,
      type: "work",
      verificationStatus: "valid",
      confidence: null,
      provenance: organization ? `GetProspect — ${organization}` : `GetProspect — ${domain}`,
    }];
  });

  const metadata = isRecord(data.metadata) ? data.metadata : null;
  const pagination = metadata && isRecord(metadata.pagination) ? metadata.pagination : null;
  const currentPage = pagination && typeof pagination.page === "number" ? pagination.page : page;
  const totalPages = pagination && typeof pagination.total_pages === "number" ? pagination.total_pages : null;
  const creditsConsumed = metadata && typeof metadata.emails_revealed === "number"
    ? metadata.emails_revealed
    : null;
  const organization = people
    .map((person) => {
      const position = isRecord(person.primary_position) ? person.primary_position : null;
      const company = position && isRecord(position.company) ? position.company : null;
      return company && typeof company.name === "string" ? company.name : "";
    })
    .find(Boolean) || domain;

  return {
    leads,
    organization,
    exhausted: people.length === 0 || (totalPages !== null && currentPage >= totalPages),
    creditsConsumed,
    peopleSearched: people.length,
  };
}

async function searchGetProspect(apiKey: string, domain: string, jobTitles: string[], page: number) {
  const filters: Record<string, unknown> = {
    company: { domain: { include: [domain] } },
  };
  if (jobTitles.length > 0) filters.person_job_title = { include: jobTitles };

  const { data } = await postProviderJson(
    "getprospect",
    "https://api.getprospect.com/v2/people/search",
    apiKey,
    { filters, page, per_page: 25, enrich_email: true },
    90_000,
  );
  if (isRecord(data) && data.success === false) {
    throw new ProviderRequestError(getProviderErrorMessage("getprospect", 502, data, apiKey), 502);
  }
  return mapGetProspectResults(data, domain, page);
}

function parseProspeoPendingState(value: unknown): ProspeoPendingState | null {
  if (!isRecord(value) || value.kind !== "prospeo_pending" || !Array.isArray(value.profiles)) return null;
  if (typeof value.page !== "number" || !Number.isSafeInteger(value.page) || value.page < 1) return null;

  const profiles: ProspeoProfile[] = value.profiles.flatMap((profile) => {
    if (!isRecord(profile) || typeof profile.personId !== "string") return [];
    return [{
      personId: profile.personId,
      name: typeof profile.name === "string" ? profile.name : "Name unavailable",
      position: typeof profile.position === "string" ? profile.position : "",
      organization: typeof profile.organization === "string" ? profile.organization : "",
    }];
  });
  const searchCreditsToReport = value.searchCreditsToReport === 1 ? 1 : 0;

  return {
    kind: "prospeo_pending",
    page: value.page,
    totalPages: typeof value.totalPages === "number" ? value.totalPages : null,
    exhaustedAfterQueue: value.exhaustedAfterQueue === true,
    organization: typeof value.organization === "string" ? value.organization : "",
    searchWasFree: value.searchWasFree === true,
    searchCreditsToReport,
    profiles,
  };
}

async function searchProspeoPage(apiKey: string, domain: string, jobTitles: string[], page: number) {
  const filters: Record<string, unknown> = {
    company: { websites: { include: [domain] } },
  };
  if (jobTitles.length > 0) filters.person_job_title = { include: jobTitles };

  const { data: searchData } = await postProviderJson(
    "prospeo",
    "https://api.prospeo.io/search-person",
    apiKey,
    { filters, page },
    30_000,
  );
  if (isRecord(searchData) && searchData.error === true && searchData.error_code === "NO_RESULTS") {
    return null;
  }
  if (!isRecord(searchData) || searchData.error !== false || !Array.isArray(searchData.results)) {
    throw new ProviderRequestError(
      getProviderErrorMessage("prospeo", 502, searchData, apiKey),
      502,
    );
  }

  const profiles: ProspeoProfile[] = searchData.results.flatMap((result) => {
    if (!isRecord(result) || !isRecord(result.person)) return [];
    const person = result.person;
    const personId = person.person_id;
    if (typeof personId !== "string") return [];
    const company = isRecord(result.company) ? result.company : null;
    const name = typeof person.full_name === "string" && person.full_name.trim()
      ? person.full_name.trim()
      : [person.first_name, person.last_name]
          .filter((part): part is string => typeof part === "string" && Boolean(part.trim()))
          .join(" ") || "Name unavailable";
    return [{
      personId,
      name,
      position: typeof person.current_job_title === "string" ? person.current_job_title : "",
      organization: company && typeof company.name === "string" ? company.name : "",
    }];
  }).slice(0, PROSPEO_PAGE_SIZE);

  const pagination = isRecord(searchData.pagination) ? searchData.pagination : null;
  const currentPage = pagination && typeof pagination.current_page === "number" ? pagination.current_page : page;
  const totalPages = pagination && typeof pagination.total_page === "number" ? pagination.total_page : null;
  const organization = profiles
    .map((profile) => profile.organization)
    .find(Boolean) || domain;

  return {
    kind: "prospeo_pending" as const,
    page,
    totalPages,
    exhaustedAfterQueue: profiles.length === 0
      || (totalPages !== null ? currentPage >= totalPages : profiles.length < PROSPEO_PAGE_SIZE),
    organization,
    searchWasFree: searchData.free === true,
    searchCreditsToReport: searchData.free === true || profiles.length === 0 ? 0 : 1,
    profiles,
  };
}

async function enrichProspeoProfile(apiKey: string, profile: ProspeoProfile) {
  const { data: enriched, rateLimit } = await postProviderJson(
    "prospeo",
    "https://api.prospeo.io/bulk-enrich-person",
    apiKey,
    {
      only_verified_email: true,
      enrich_mobile: false,
      data: [{ identifier: "0", person_id: profile.personId }],
    },
    30_000,
  );
  if (!isRecord(enriched) || enriched.error !== false || !Array.isArray(enriched.matched)) {
    throw new ProviderRequestError(
      `${getProviderErrorMessage("prospeo", 502, enriched, apiKey)} The search page and email-enrichment request may have used credits.`,
      502,
    );
  }

  const match = enriched.matched.find((value) =>
    isRecord(value) && value.identifier === "0" && isRecord(value.person),
  );
  const person = isRecord(match) && isRecord(match.person) ? match.person : null;
  const email = person && isRecord(person.email) ? person.email : null;
  const address = email && typeof email.email === "string" ? email.email.trim() : "";
  const lead: EmailLead | null = email && email.status === "VERIFIED" && EMAIL_PATTERN.test(address)
    ? {
        name: profile.name,
        position: profile.position,
        email: address,
        type: "work",
        verificationStatus: "verified",
        confidence: null,
        provenance: profile.organization ? `Prospeo — ${profile.organization}` : "Prospeo",
      }
    : null;

  return {
    lead,
    creditsConsumed: typeof enriched.total_cost === "number" ? enriched.total_cost : lead ? 1 : 0,
    rateLimit: rateLimit ?? {
      minuteRequestsLeft: null,
      dailyRequestsLeft: null,
      minuteResetSeconds: null,
      dailyResetSeconds: null,
    },
  };
}

async function withProspeoEnrichmentPacing<T>(apiKey: string, operation: () => Promise<T>): Promise<T> {
  const key = createHash("sha256").update(apiKey).digest("hex");
  const previous = prospeoEnrichmentQueues.get(key) || Promise.resolve();
  let release!: () => void;
  const lock = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queueEntry = previous.then(() => lock);
  prospeoEnrichmentQueues.set(key, queueEntry);
  await previous;

  try {
    const elapsed = Date.now() - (prospeoLastEnrichmentAt.get(key) || 0);
    const delay = PROSPEO_MIN_ENRICHMENT_INTERVAL_MS - elapsed;
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    prospeoLastEnrichmentAt.set(key, Date.now());
    return await operation();
  } finally {
    release();
    if (prospeoEnrichmentQueues.get(key) === queueEntry) {
      prospeoEnrichmentQueues.delete(key);
    }
  }
}

async function saveSearchCacheRow(
  supabase: NonNullable<ReturnType<typeof getSupabaseConfig>>,
  userEmail: string,
  cacheKey: string,
  domain: string,
  jobTitle: string,
  organization: string,
  results: unknown,
  nextOffset: number,
) {
  const url = getEmailSearchCacheUrl(supabase, userEmail);
  url.searchParams.set("on_conflict", "user_email,cache_key");
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: getSupabaseHeaders(supabase, {
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates,return=minimal",
      }),
      body: JSON.stringify({
        user_email: userEmail,
        cache_key: cacheKey,
        domain,
        job_title: jobTitle,
        verification_status: "",
        organization,
        results,
        next_offset: nextOffset,
        updated_at: new Date().toISOString(),
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export async function GET(_request: NextRequest, context: { params: { provider: string } }) {
  const provider = parseProvider(context.params.provider);
  if (!provider) return NextResponse.json({ error: "Unknown email search provider." }, { status: 404 });
  return NextResponse.json({ configured: Boolean(getApiKey(provider)) });
}

export async function POST(request: NextRequest, context: { params: { provider: string } }) {
  const provider = parseProvider(context.params.provider);
  if (!provider) return NextResponse.json({ error: "Unknown email search provider." }, { status: 404 });

  const account = await getGoogleAccountEmail(request);
  if ("response" in account) return account.response;

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return NextResponse.json({ error: "The email search request is invalid." }, { status: 400 });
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
      .filter((value) => value.length >= 2 && value.length <= 100)
      .map((value) => [value.toLowerCase(), value]),
  ).values());
  if (jobTitles.length > 12 || jobTitles.length !== rawJobTitles.filter((value) => typeof value === "string" && value.trim()).length) {
    return NextResponse.json({ error: "Use up to 12 valid job-title filters, each between 2 and 100 characters." }, { status: 400 });
  }
  const jobTitle = jobTitles.join(", ");
  if (payload.excludePreviouslyShown !== undefined && typeof payload.excludePreviouslyShown !== "boolean") {
    return NextResponse.json({ error: "Invalid previously shown email option." }, { status: 400 });
  }
  const excludePreviouslyShown = payload.excludePreviouslyShown !== false;
  const apiKey = getApiKey(provider);
  if (!apiKey) {
    const providerName = provider === "getprospect" ? "GetProspect" : "Prospeo";
    const envName = provider === "getprospect" ? "GETPROSPECT_API_KEY" : "PROSPEO_API_KEY";
    return NextResponse.json(
      { error: `${providerName} is not configured. Set ${envName} on the server and restart the app.` },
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

  const cacheParts = [provider, domain, jobTitle.toLowerCase()];
  if (!excludePreviouslyShown) cacheParts.push("include-previously-shown");
  const cacheKey = createHash("sha256").update(JSON.stringify(cacheParts)).digest("hex");
  const cacheUrl = getEmailSearchCacheUrl(supabase, account.email, cacheKey);
  cacheUrl.searchParams.set("select", "next_offset,organization,results");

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
    console.error(`[${provider}-cache] lookup_failed`, { status: cacheResponse.status });
    return NextResponse.json({ error: "Could not read search progress. Verify the Supabase search-cache setup." }, { status: 502 });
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
  const cachedProspeoState = provider === "prospeo" && cachedRow
    ? parseProspeoPendingState(cachedRow.results)
    : null;
  const page = cachedProspeoState?.page ?? (cachedRow && typeof cachedRow.next_offset === "number"
    && Number.isSafeInteger(cachedRow.next_offset) && cachedRow.next_offset >= 1
    ? cachedRow.next_offset
    : 1);

  let providerResults: ProviderResults;
  let pendingProspeoState: ProspeoPendingState | null = null;
  try {
    if (provider === "getprospect") {
      providerResults = await searchGetProspect(apiKey, domain, jobTitles, page);
    } else {
      let state = cachedProspeoState;
      const searchedThisRequest = !state;
      if (!state) state = await searchProspeoPage(apiKey, domain, jobTitles, page);

      if (!state || state.profiles.length === 0) {
        providerResults = {
          leads: [],
          organization: state?.organization || domain,
          exhausted: state?.exhaustedAfterQueue ?? true,
          creditsConsumed: state?.searchCreditsToReport ?? 0,
          peopleSearched: 0,
          pagesScanned: searchedThisRequest ? 1 : 0,
          profilesProcessed: 0,
          pendingProfiles: 0,
        };
      } else {
        if (searchedThisRequest) {
          const saved = await saveSearchCacheRow(
            supabase,
            account.email,
            cacheKey,
            domain,
            jobTitle,
            state.organization,
            state,
            state.page,
          );
          if (!saved) {
            return NextResponse.json(
              { error: "Prospeo found contacts, but their queue could not be saved. The search page may have used a credit; verify the Supabase search-cache setup before retrying." },
              { status: 502 },
            );
          }
        }

        let enrichment: Awaited<ReturnType<typeof enrichProspeoProfile>>;
        try {
          enrichment = await withProspeoEnrichmentPacing(
            apiKey,
            () => enrichProspeoProfile(apiKey, state.profiles[0]),
          );
        } catch (error) {
          if (error instanceof ProviderRequestError) {
            const searchCharge = state.searchWasFree
              ? "The search page was free."
              : state.searchCreditsToReport > 0
                ? "The search page may have used 1 credit."
                : "The search page was not repeated.";
            const pendingState = { ...state, searchCreditsToReport: 0 };
            const saved = await saveSearchCacheRow(
              supabase,
              account.email,
              cacheKey,
              domain,
              jobTitle,
              state.organization,
              pendingState,
              state.page,
            );
            const cacheWarning = saved ? "" : " The pending contact queue could not be updated.";
            const errorMessage = error.status === 429
              ? `${error.message} ${searchCharge} No email-enrichment result was returned.`
              : `${error.message} ${searchCharge} Email-enrichment credits may have been used.`;
            return NextResponse.json(
              {
                error: `${errorMessage}${cacheWarning}`,
                retryAfterSeconds: error.retryAfterSeconds,
                pendingProfiles: state.profiles.length,
              },
              { status: error.status },
            );
          }
          throw error;
        }

        const remainingProfiles = state.profiles.slice(1);
        pendingProspeoState = remainingProfiles.length > 0
          ? { ...state, profiles: remainingProfiles, searchCreditsToReport: 0 }
          : null;
        providerResults = {
          leads: enrichment.lead ? [enrichment.lead] : [],
          organization: state.organization,
          exhausted: remainingProfiles.length === 0 && state.exhaustedAfterQueue,
          creditsConsumed: state.searchCreditsToReport + enrichment.creditsConsumed,
          peopleSearched: searchedThisRequest ? state.profiles.length : 0,
          pagesScanned: searchedThisRequest ? 1 : 0,
          profilesProcessed: 1,
          pendingProfiles: remainingProfiles.length,
          rateLimit: enrichment.rateLimit,
        };
      }
    }
  } catch (error) {
    if (error instanceof ProviderRequestError) {
      return NextResponse.json(
        { error: error.message, retryAfterSeconds: error.retryAfterSeconds },
        { status: error.status },
      );
    }
    console.error(`[${provider}-search] request_failed`, {
      reason: error instanceof Error ? error.name : "unknown",
    });
    return NextResponse.json({ error: `Could not complete the ${provider} search.` }, { status: 502 });
  }

  let seenEmails = new Set<string>();
  if (excludePreviouslyShown && providerResults.leads.length > 0) {
    const candidates = Array.from(new Set(providerResults.leads.map((lead) => lead.email.toLowerCase())));
    let seenResponse: Response;
    try {
      seenResponse = await fetch(getEmailSearchSeenEmailsUrl(supabase, account.email, candidates), {
        headers: getSupabaseHeaders(supabase),
        cache: "no-store",
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      return NextResponse.json({ error: "Could not check previously shown emails in Supabase. Provider credits may have been used." }, { status: 502 });
    }
    if (!seenResponse.ok) {
      console.error(`[${provider}-cache] seen_lookup_failed`, { status: seenResponse.status });
      return NextResponse.json({ error: "Could not check previously shown emails. Verify the Supabase search-cache setup; provider credits may have been used." }, { status: 502 });
    }

    let seenRows: unknown;
    try {
      seenRows = await seenResponse.json();
    } catch {
      return NextResponse.json({ error: "Supabase returned an unreadable email-history response. Provider credits may have been used." }, { status: 502 });
    }
    if (!Array.isArray(seenRows)) {
      return NextResponse.json({ error: "Supabase returned an unexpected email-history response. Provider credits may have been used." }, { status: 502 });
    }
    seenEmails = new Set(
      seenRows
        .filter(isRecord)
        .map((row) => typeof row.email === "string" ? row.email.toLowerCase() : "")
        .filter(Boolean),
    );
  }

  let skippedExisting = 0;
  const emailKeys = new Set<string>();
  const results: EmailLead[] = [];
  for (const lead of providerResults.leads) {
    const key = lead.email.toLowerCase();
    if ((excludePreviouslyShown && seenEmails.has(key)) || emailKeys.has(key)) {
      skippedExisting += 1;
      continue;
    }
    emailKeys.add(key);
    results.push(lead);
  }

  if (providerResults.leads.length > 0) {
    const seenUpsertUrl = getEmailSearchSeenEmailsUrl(supabase, account.email);
    seenUpsertUrl.searchParams.set("on_conflict", "user_email,email");
    try {
      const saveResponse = await fetch(seenUpsertUrl, {
        method: "POST",
        headers: getSupabaseHeaders(supabase, {
          "Content-Type": "application/json",
          Prefer: "resolution=ignore-duplicates,return=minimal",
        }),
        body: JSON.stringify(providerResults.leads.map((lead) => ({
          user_email: account.email,
          email: lead.email.toLowerCase(),
        }))),
        cache: "no-store",
        signal: AbortSignal.timeout(10_000),
      });
      if (!saveResponse.ok) {
        console.error(`[${provider}-cache] seen_save_failed`, { status: saveResponse.status });
        return NextResponse.json(
          { error: `${provider === "getprospect" ? "GetProspect" : "Prospeo"} found emails, but their history could not be saved. Results were withheld; provider credits may have been used.` },
          { status: 502 },
        );
      }
    } catch {
      return NextResponse.json(
        { error: `${provider === "getprospect" ? "GetProspect" : "Prospeo"} found emails, but their history could not be saved. Results were withheld; provider credits may have been used.` },
        { status: 502 },
      );
    }
  }

  let warning: string | null = null;
  const cacheResults = pendingProspeoState || results;
  const nextOffset = pendingProspeoState?.page ?? page + 1;
  const cacheSaved = await saveSearchCacheRow(
    supabase,
    account.email,
    cacheKey,
    domain,
    jobTitle,
    providerResults.organization,
    cacheResults,
    nextOffset,
  );
  if (!cacheSaved) {
    console.error(`[${provider}-cache] save_failed`, { reason: "request_failed" });
    warning = "Email history was saved, but paging progress could not be saved. The next search may repeat this page.";
  }

  return NextResponse.json({
    domain,
    organization: providerResults.organization,
    results,
    pagesScanned: providerResults.pagesScanned ?? 1,
    skippedExisting,
    exhausted: providerResults.exhausted,
    excludePreviouslyShown,
    creditsConsumed: providerResults.creditsConsumed,
    profilesSearched: providerResults.peopleSearched,
    profilesProcessed: providerResults.profilesProcessed ?? providerResults.peopleSearched,
    pendingProfiles: providerResults.pendingProfiles ?? 0,
    rateLimit: providerResults.rateLimit ?? null,
    warning,
  });
}
