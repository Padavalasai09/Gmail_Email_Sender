import { NextRequest, NextResponse } from "next/server";
import { getGoogleAccountEmail } from "@/lib/google-session";
import {
  fetchConnectorPostings,
  isJobCompanyCategory,
  isJobDiscoveryConnector,
  JobDiscoveryCompany,
  JobDiscoverySource,
  NormalizedJobPosting,
} from "@/lib/job-discovery";
import {
  fetchSearchProvider,
  getConfiguredSearchProviders,
} from "@/lib/job-discovery-search-providers";
import { normalizeCompanyDomain } from "@/lib/job-outreach";
import { getSupabaseConfig, getSupabaseHeaders } from "@/lib/supabase-rest";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function chunks<T>(values: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < values.length; index += size) result.push(values.slice(index, index + size));
  return result;
}

function toDatabasePosting(
  posting: NormalizedJobPosting,
  sourceId: string | null,
  company: JobDiscoveryCompany | null,
  userEmail: string,
  existing: Record<string, unknown> | undefined,
  syncedAt: string,
) {
  return {
    user_email: userEmail,
    source_id: sourceId || existing?.source_id || null,
    company_id: company?.id || existing?.company_id || null,
    company_name: company?.name || posting.companyName || existing?.company_name || "",
    company_domain: company?.domain || normalizeCompanyDomain(posting.companyDomain) || existing?.company_domain || null,
    company_category: company?.category || existing?.company_category || null,
    external_job_id: posting.externalJobId,
    title: posting.title,
    description: posting.description,
    required_skills: posting.requiredSkills,
    preferred_skills: posting.preferredSkills,
    experience_text: posting.experienceText,
    experience_min: posting.experienceMin,
    experience_max: posting.experienceMax,
    experience_status: posting.experienceStatus,
    employment_type: posting.employmentType,
    city: posting.city,
    state: posting.state,
    country: posting.country,
    work_mode: posting.workMode,
    posted_at: posting.postedAt || existing?.posted_at || null,
    first_discovered_at: existing?.first_discovered_at || syncedAt,
    last_updated_at: posting.lastUpdatedAt || existing?.last_updated_at || null,
    source_platform: posting.sourcePlatform,
    original_url: posting.originalUrl,
    application_url: posting.applicationUrl,
    status: posting.status,
    job_category: posting.jobCategory,
    resume_recommendation: posting.resumeRecommendation,
    match_score: posting.matchScore,
    matching_skills: posting.matchingSkills,
    missing_skills: posting.missingSkills,
    synced_at: syncedAt,
  };
}

export async function POST(request: NextRequest) {
  const account = await getGoogleAccountEmail(request);
  if ("response" in account) return account.response;
  const supabase = getSupabaseConfig();
  if (!supabase) return NextResponse.json({ error: "Job Discovery storage is not configured." }, { status: 503 });

  const sourcesUrl = new URL(`${supabase.url}/rest/v1/job_discovery_sources`);
  sourcesUrl.searchParams.set("user_email", `eq.${account.email}`);
  sourcesUrl.searchParams.set("active", "eq.true");
  sourcesUrl.searchParams.set("select", "id,company_id,connector,board_key,active");
  const companiesUrl = new URL(`${supabase.url}/rest/v1/job_discovery_companies`);
  companiesUrl.searchParams.set("user_email", `eq.${account.email}`);
  companiesUrl.searchParams.set("select", "id,name,domain,category");
  let sourcesResponse: Response;
  let companiesResponse: Response;
  try {
    [sourcesResponse, companiesResponse] = await Promise.all([
      fetch(sourcesUrl, { headers: getSupabaseHeaders(supabase), cache: "no-store", signal: AbortSignal.timeout(10_000) }),
      fetch(companiesUrl, { headers: getSupabaseHeaders(supabase), cache: "no-store", signal: AbortSignal.timeout(10_000) }),
    ]);
  } catch {
    return NextResponse.json({ error: "Could not load configured discovery sources." }, { status: 502 });
  }
  if (!sourcesResponse.ok || !companiesResponse.ok) {
    return NextResponse.json({ error: "Could not load discovery sources. Run the Job Discovery Hub SQL migration." }, { status: 502 });
  }
  const [sourceRows, companyRows]: unknown[] = await Promise.all([sourcesResponse.json(), companiesResponse.json()]);
  if (!Array.isArray(sourceRows) || !Array.isArray(companyRows)) {
    return NextResponse.json({ error: "Discovery storage returned an unexpected source list." }, { status: 502 });
  }
  const companies = new Map<string, JobDiscoveryCompany>();
  const companiesByDomain = new Map<string, JobDiscoveryCompany>();
  const companiesByName = new Map<string, JobDiscoveryCompany>();
  for (const row of companyRows) {
    if (!isRecord(row) || typeof row.id !== "string" || typeof row.name !== "string"
      || typeof row.domain !== "string" || !isJobCompanyCategory(row.category)) continue;
    const company = {
      id: row.id,
      name: row.name,
      domain: row.domain,
      category: row.category,
    };
    companies.set(row.id, company);
    companiesByDomain.set(normalizeCompanyDomain(row.domain), company);
    companiesByName.set(row.name.trim().toLowerCase(), company);
  }
  const sources: JobDiscoverySource[] = sourceRows.flatMap((row) => {
    if (!isRecord(row) || typeof row.id !== "string" || typeof row.company_id !== "string"
      || typeof row.connector !== "string" || typeof row.board_key !== "string"
      || typeof row.active !== "boolean") return [];
    if (!isJobDiscoveryConnector(row.connector)) return [];
    return [{
      id: row.id,
      company_id: row.company_id,
      connector: row.connector,
      board_key: row.board_key,
      active: row.active,
    }];
  });
  const syncedAt = new Date().toISOString();
  const results: {
    sourceId: string;
    company: string;
    connector: string;
    fetched: number;
    newCount: number;
    closedCount: number;
    warning?: string;
  }[] = [];

  for (const source of sources) {
    const company = companies.get(source.company_id);
    if (!company) {
      results.push({
        sourceId: source.id,
        company: "Unknown company",
        connector: source.connector,
        fetched: 0,
        newCount: 0,
        closedCount: 0,
        warning: "This source is not linked to a configured company.",
      });
      continue;
    }

    try {
      const { postings, complete } = await fetchConnectorPostings(source);
      const existingUrl = new URL(`${supabase.url}/rest/v1/job_discovered_postings`);
      existingUrl.searchParams.set("user_email", `eq.${account.email}`);
      existingUrl.searchParams.set("source_id", `eq.${source.id}`);
      existingUrl.searchParams.set("select", "id,original_url,posted_at,first_discovered_at,last_updated_at");
      const existingResponse = await fetch(existingUrl, {
        headers: getSupabaseHeaders(supabase),
        cache: "no-store",
        signal: AbortSignal.timeout(15_000),
      });
      if (!existingResponse.ok) throw new Error("Could not read existing jobs to deduplicate this source.");
      const existingRows: unknown = await existingResponse.json();
      if (!Array.isArray(existingRows)) throw new Error("Existing job history returned an unexpected response.");
      const existingByUrl = new Map<string, Record<string, unknown>>();
      for (const row of existingRows) {
        if (isRecord(row) && typeof row.original_url === "string") existingByUrl.set(row.original_url, row);
      }

      const currentUrls = new Set(postings.map((posting) => posting.originalUrl));
      let newCount = 0;
      const rows = postings.map((posting) => {
        const existing = existingByUrl.get(posting.originalUrl);
        if (!existing) newCount += 1;
        return toDatabasePosting(posting, source.id, company, account.email, existing, syncedAt);
      });

      for (const batch of chunks(rows, 10)) {
        const upsertUrl = new URL(`${supabase.url}/rest/v1/job_discovered_postings`);
        upsertUrl.searchParams.set("on_conflict", "user_email,original_url");
        const upsertResponse = await fetch(upsertUrl, {
          method: "POST",
          headers: getSupabaseHeaders(supabase, {
            "Content-Type": "application/json",
            Prefer: "resolution=merge-duplicates,return=minimal",
          }),
          body: JSON.stringify(batch),
          cache: "no-store",
          signal: AbortSignal.timeout(30_000),
        });
        if (!upsertResponse.ok) throw new Error(`Could not save this source's jobs (HTTP ${upsertResponse.status}).`);
      }

      const staleIds = complete
        ? Array.from(existingByUrl.values())
          .filter((row) => typeof row.original_url === "string" && !currentUrls.has(row.original_url))
          .flatMap((row) => typeof row.id === "string" ? [row.id] : [])
        : [];
      for (const idBatch of chunks(staleIds, 100)) {
        const closeUrl = new URL(`${supabase.url}/rest/v1/job_discovered_postings`);
        closeUrl.searchParams.set("user_email", `eq.${account.email}`);
        closeUrl.searchParams.set("id", `in.(${idBatch.join(",")})`);
        const closeResponse = await fetch(closeUrl, {
          method: "PATCH",
          headers: getSupabaseHeaders(supabase, { "Content-Type": "application/json" }),
          body: JSON.stringify({ status: "closed", synced_at: syncedAt }),
          cache: "no-store",
          signal: AbortSignal.timeout(15_000),
        });
        if (!closeResponse.ok) throw new Error("Jobs were synced, but removed postings could not be marked closed.");
      }

      const sourceUpdateUrl = new URL(`${supabase.url}/rest/v1/job_discovery_sources`);
      sourceUpdateUrl.searchParams.set("id", `eq.${source.id}`);
      sourceUpdateUrl.searchParams.set("user_email", `eq.${account.email}`);
      const sourceUpdateResponse = await fetch(sourceUpdateUrl, {
        method: "PATCH",
        headers: getSupabaseHeaders(supabase, { "Content-Type": "application/json" }),
        body: JSON.stringify({ last_synced_at: syncedAt }),
        cache: "no-store",
        signal: AbortSignal.timeout(10_000),
      });
      if (!sourceUpdateResponse.ok) throw new Error("Jobs were synced, but the source sync time could not be saved.");

      results.push({
        sourceId: source.id,
        company: company.name,
        connector: source.connector,
        fetched: postings.length,
        newCount,
        closedCount: staleIds.length,
        ...(complete ? {} : { warning: "The public feed exceeded the pagination safety limit; older jobs were not marked closed." }),
      });
    } catch (error) {
      results.push({
        sourceId: source.id,
        company: company.name,
        connector: source.connector,
        fetched: 0,
        newCount: 0,
        closedCount: 0,
        warning: error instanceof Error ? error.message : "The source could not be synced.",
      });
    }
  }

  for (const provider of getConfiguredSearchProviders()) {
    try {
      const fetchedPostings = (await fetchSearchProvider(provider)).filter((posting) => posting.companyName.trim());
      const postings = Array.from(
        new Map(fetchedPostings.map((posting) => [posting.originalUrl, posting])).values(),
      );
      const existingUrl = new URL(`${supabase.url}/rest/v1/job_discovered_postings`);
      existingUrl.searchParams.set("user_email", `eq.${account.email}`);
      existingUrl.searchParams.set("select", "id,original_url,posted_at,first_discovered_at,last_updated_at,source_id,company_id,company_name,company_domain,company_category");
      existingUrl.searchParams.set("limit", "5000");
      const existingResponse = await fetch(existingUrl, {
        headers: getSupabaseHeaders(supabase),
        cache: "no-store",
        signal: AbortSignal.timeout(15_000),
      });
      if (!existingResponse.ok) throw new Error("Could not read existing jobs to deduplicate this provider.");
      const existingRows: unknown = await existingResponse.json();
      if (!Array.isArray(existingRows)) throw new Error("Existing job history returned an unexpected response.");
      const existingByUrl = new Map<string, Record<string, unknown>>();
      for (const row of existingRows) {
        if (isRecord(row) && typeof row.original_url === "string") existingByUrl.set(row.original_url, row);
      }

      let newCount = 0;
      const rows = postings.map((posting) => {
        const domain = normalizeCompanyDomain(posting.companyDomain);
        const company = (domain && companiesByDomain.get(domain))
          || companiesByName.get(posting.companyName.trim().toLowerCase())
          || null;
        const existing = existingByUrl.get(posting.originalUrl);
        if (!existing) newCount += 1;
        return toDatabasePosting(posting, null, company, account.email, existing, syncedAt);
      });
      for (const batch of chunks(rows, 10)) {
        const upsertUrl = new URL(`${supabase.url}/rest/v1/job_discovered_postings`);
        upsertUrl.searchParams.set("on_conflict", "user_email,original_url");
        const upsertResponse = await fetch(upsertUrl, {
          method: "POST",
          headers: getSupabaseHeaders(supabase, {
            "Content-Type": "application/json",
            Prefer: "resolution=merge-duplicates,return=minimal",
          }),
          body: JSON.stringify(batch),
          cache: "no-store",
          signal: AbortSignal.timeout(30_000),
        });
        if (!upsertResponse.ok) throw new Error(`Could not save this provider's jobs (HTTP ${upsertResponse.status}).`);
      }
      results.push({
        sourceId: provider,
        company: provider,
        connector: provider,
        fetched: postings.length,
        newCount,
        closedCount: 0,
      });
    } catch (error) {
      results.push({
        sourceId: provider,
        company: provider,
        connector: provider,
        fetched: 0,
        newCount: 0,
        closedCount: 0,
        warning: error instanceof Error ? error.message : "The provider could not be synced.",
      });
    }
  }

  const newCount = results.reduce((total, result) => total + result.newCount, 0);
  const successfulSources = results.filter((result) => !result.warning).length;
  return NextResponse.json({
    syncedAt,
    newCount,
    successfulSources,
    failedSources: results.length - successfulSources,
    results,
  });
}
