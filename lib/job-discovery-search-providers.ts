import {
  JobSearchProvider,
  normalizeSearchProviderPosting,
  NormalizedJobPosting,
} from "@/lib/job-discovery";

type ProviderAvailability = {
  id: JobSearchProvider | "foundit" | "remotive";
  label: string;
  configured: boolean;
  note?: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toPostings(
  provider: JobSearchProvider,
  rows: unknown[],
  map: (row: Record<string, unknown>) => Parameters<typeof normalizeSearchProviderPosting>[1],
) {
  return rows.flatMap((row) => {
    if (!isRecord(row)) return [];
    const posting = normalizeSearchProviderPosting(provider, map(row));
    return posting ? [posting] : [];
  });
}

async function fetchJson(url: URL, init?: RequestInit): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      cache: "no-store",
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new Error("The provider request failed or timed out.");
  }
  if (!response.ok) throw new Error(`The provider returned HTTP ${response.status}.`);
  try {
    return await response.json();
  } catch {
    throw new Error("The provider returned an unreadable response.");
  }
}

async function fetchAdzuna(): Promise<NormalizedJobPosting[]> {
  const appId = process.env.ADZUNA_APP_ID?.trim();
  const appKey = process.env.ADZUNA_APP_KEY?.trim();
  if (!appId || !appKey) throw new Error("Set ADZUNA_APP_ID and ADZUNA_APP_KEY on the server.");

  const postings: NormalizedJobPosting[] = [];
  for (const keywords of ["software engineer fresher", "data engineer junior", "AI machine learning engineer"]) {
    const url = new URL("https://api.adzuna.com/v1/api/jobs/in/search/1");
    url.searchParams.set("app_id", appId);
    url.searchParams.set("app_key", appKey);
    url.searchParams.set("results_per_page", "50");
    url.searchParams.set("what", keywords);
    url.searchParams.set("where", "India");
    url.searchParams.set("max_days_old", "7");
    url.searchParams.set("sort_by", "date");
    url.searchParams.set("content-type", "application/json");
    const payload: unknown = await fetchJson(url, { headers: { Accept: "application/json" } });
    if (!isRecord(payload) || !Array.isArray(payload.results)) {
      throw new Error("Adzuna returned an unexpected job-search response.");
    }
    postings.push(...toPostings("adzuna", payload.results, (row) => {
      const location = isRecord(row.location) ? row.location : {};
      const company = isRecord(row.company) ? row.company : {};
      return {
        id: row.id,
        title: row.title,
        description: row.description,
        location: { name: isRecord(row.location) ? location.display_name : "" },
        postedAt: row.created,
        updatedAt: null,
        employmentType: row.contract_type,
        originalUrl: row.redirect_url,
        applicationUrl: row.redirect_url,
        companyName: company.display_name,
        companyDomain: "",
      };
    }));
  }
  return postings;
}

async function fetchJooble(): Promise<NormalizedJobPosting[]> {
  const apiKey = process.env.JOOBLE_API_KEY?.trim();
  if (!apiKey) throw new Error("Set JOOBLE_API_KEY on the server.");

  const postings: NormalizedJobPosting[] = [];
  for (const keywords of [
    "software engineer fresher entry level",
    "junior data engineer 0-2 years",
    "AI machine learning engineer",
  ]) {
    const payload: unknown = await fetchJson(
      new URL(`https://jooble.org/api/${encodeURIComponent(apiKey)}`),
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ keywords, location: "India", page: "1", ResultOnPage: "50" }),
      },
    );
    if (!isRecord(payload) || !Array.isArray(payload.jobs)) {
      throw new Error("Jooble returned an unexpected job-search response.");
    }
    postings.push(...toPostings("jooble", payload.jobs, (row) => ({
      id: row.id,
      title: row.title,
      description: row.snippet,
      location: { name: row.location },
      postedAt: null,
      updatedAt: row.updated,
      employmentType: row.type,
      originalUrl: row.link,
      applicationUrl: row.link,
      companyName: row.company,
      companyDomain: "",
    })));
  }
  return postings;
}

async function fetchJSearch(): Promise<NormalizedJobPosting[]> {
  const apiKey = process.env.RAPIDAPI_KEY?.trim();
  if (!apiKey) throw new Error("Set RAPIDAPI_KEY on the server to use JSearch.");
  const apiHost = "jsearch.p.rapidapi.com";

  const postings: NormalizedJobPosting[] = [];
  for (const query of [
    "Software Development Engineer fresher 0-2 years India",
    "Junior Data Engineer 0-2 years India",
    "AI Machine Learning Engineer India",
  ]) {
    const url = new URL(`https://${apiHost}/search`);
    url.searchParams.set("query", query);
    url.searchParams.set("page", "1");
    url.searchParams.set("num_pages", "1");
    url.searchParams.set("date_posted", "week");
    url.searchParams.set("country", "IN");
    url.searchParams.set("language", "en");
    const payload: unknown = await fetchJson(url, {
      headers: {
        "x-rapidapi-key": apiKey,
        "x-rapidapi-host": apiHost,
        Accept: "application/json",
      },
    });
    if (!isRecord(payload) || !Array.isArray(payload.data)) {
      throw new Error("JSearch returned an unexpected job-search response.");
    }
    postings.push(...toPostings("jsearch", payload.data, (row) => ({
      id: row.job_id,
      title: row.job_title,
      description: row.job_description,
      location: {
        city: row.job_city,
        region: row.job_state,
        country: row.job_country,
        name: [row.job_city, row.job_state, row.job_country].filter((part) => typeof part === "string").join(", "),
      },
      postedAt: row.job_posted_at_datetime_utc || row.job_posted_at_timestamp,
      updatedAt: null,
      employmentType: row.job_employment_type,
      originalUrl: row.job_google_link || row.job_apply_link,
      applicationUrl: row.job_apply_link || row.job_google_link,
      workMode: row.job_is_remote === true ? "remote" : "",
      companyName: row.employer_name,
      companyDomain: row.employer_website,
    })));
  }
  return postings;
}

async function fetchRemoteOk(): Promise<NormalizedJobPosting[]> {
  const payload: unknown = await fetchJson(new URL("https://remoteok.com/api"), {
    headers: {
      Accept: "application/json",
      "User-Agent": "SmartMailJobDiscovery/1.0 (job listing attribution enabled)",
    },
  });
  if (!Array.isArray(payload)) throw new Error("Remote OK returned an unexpected job feed.");
  const rows = payload.filter((row): row is Record<string, unknown> => isRecord(row) && typeof row.position === "string");
  const indiaOrGlobalRows = rows.filter((row) => {
    const location = typeof row.location === "string" ? row.location : "";
    const tags = Array.isArray(row.tags) ? row.tags.filter((tag): tag is string => typeof tag === "string").join(" ") : "";
    return /\b(india|worldwide|anywhere|global)\b/i.test(`${location} ${tags}`);
  });
  return toPostings("remoteok", indiaOrGlobalRows, (row) => ({
    id: row.id,
    title: row.position,
    description: row.description,
    location: { name: row.location },
    postedAt: row.date || row.epoch,
    updatedAt: row.last_updated ? new Date(Number(row.last_updated) * 1000).toISOString() : null,
    employmentType: row.type,
    originalUrl: row.url,
    applicationUrl: row.apply_url || row.url,
    workMode: "remote",
    companyName: row.company,
    companyDomain: row.company_url,
  }));
}

export function getSearchProviderAvailability(): ProviderAvailability[] {
  return [
    {
      id: "adzuna",
      label: "Adzuna",
      configured: Boolean(process.env.ADZUNA_APP_ID?.trim() && process.env.ADZUNA_APP_KEY?.trim()),
      note: "Set ADZUNA_APP_ID and ADZUNA_APP_KEY in the server environment.",
    },
    {
      id: "jooble",
      label: "Jooble",
      configured: Boolean(process.env.JOOBLE_API_KEY?.trim()),
      note: "Set JOOBLE_API_KEY in the server environment.",
    },
    {
      id: "jsearch",
      label: "JSearch",
      configured: Boolean(process.env.RAPIDAPI_KEY?.trim()),
      note: "Set RAPIDAPI_KEY in the server environment. JSearch uses its fixed RapidAPI host.",
    },
    { id: "remoteok", label: "Remote OK", configured: true, note: "Public feed; source attribution and original links are included." },
    { id: "foundit", label: "Foundit", configured: false, note: "Official partner API documentation is required before integration." },
    { id: "remotive", label: "Remotive", configured: false, note: "The public feed is delayed 24 hours and disallows third-party job-board display; private API authorization is required." },
  ];
}

export async function fetchSearchProvider(provider: JobSearchProvider): Promise<NormalizedJobPosting[]> {
  if (provider === "adzuna") return fetchAdzuna();
  if (provider === "jooble") return fetchJooble();
  if (provider === "jsearch") return fetchJSearch();
  return fetchRemoteOk();
}

export function getConfiguredSearchProviders(): JobSearchProvider[] {
  return getSearchProviderAvailability()
    .filter((provider): provider is ProviderAvailability & { id: JobSearchProvider } =>
      provider.configured && provider.id !== "foundit" && provider.id !== "remotive",
    )
    .map((provider) => provider.id);
}
