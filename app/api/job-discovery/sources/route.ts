import { NextRequest, NextResponse } from "next/server";
import { getGoogleAccountEmail } from "@/lib/google-session";
import {
  JOB_COMPANY_CATEGORIES,
  isJobCompanyCategory,
  isJobDiscoveryConnector,
} from "@/lib/job-discovery";
import { getSearchProviderAvailability } from "@/lib/job-discovery-search-providers";
import { normalizeCompanyDomain } from "@/lib/job-outreach";
import { getSupabaseConfig, getSupabaseHeaders } from "@/lib/supabase-rest";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function getAccountAndSupabase(request: NextRequest) {
  const account = await getGoogleAccountEmail(request);
  if ("response" in account) return { response: account.response } as const;
  const supabase = getSupabaseConfig();
  if (!supabase) {
    return { response: NextResponse.json({ error: "Job Discovery storage is not configured." }, { status: 503 }) } as const;
  }
  return { account, supabase } as const;
}

export async function GET(request: NextRequest) {
  const context = await getAccountAndSupabase(request);
  if ("response" in context) return context.response;
  const { account, supabase } = context;
  const sourcesUrl = new URL(`${supabase.url}/rest/v1/job_discovery_sources`);
  sourcesUrl.searchParams.set("user_email", `eq.${account.email}`);
  sourcesUrl.searchParams.set("select", "id,company_id,connector,board_key,active,last_synced_at,created_at");
  sourcesUrl.searchParams.set("order", "created_at.desc");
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
    return NextResponse.json({ error: "Could not reach Job Discovery storage." }, { status: 502 });
  }
  if (!sourcesResponse.ok || !companiesResponse.ok) {
    return NextResponse.json({ error: "Could not load discovery sources. Run the Job Discovery Hub SQL migration." }, { status: 502 });
  }
  const [sourceRows, companyRows]: unknown[] = await Promise.all([
    sourcesResponse.json(),
    companiesResponse.json(),
  ]);
  if (!Array.isArray(sourceRows) || !Array.isArray(companyRows)) {
    return NextResponse.json({ error: "Discovery storage returned an unexpected response." }, { status: 502 });
  }
  const companies = new Map(
    companyRows.filter(isRecord).flatMap((company) =>
      typeof company.id === "string" ? [[company.id, company]] : [],
    ),
  );
  const sources = sourceRows.filter(isRecord).map((source) => ({
    ...source,
    company: typeof source.company_id === "string" ? companies.get(source.company_id) || null : null,
  }));
  return NextResponse.json({ sources, companies, providers: getSearchProviderAvailability() });
}

export async function POST(request: NextRequest) {
  const context = await getAccountAndSupabase(request);
  if ("response" in context) return context.response;
  const { account, supabase } = context;
  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return NextResponse.json({ error: "The source details are invalid." }, { status: 400 });
  }
  if (!isRecord(payload)) return NextResponse.json({ error: "The source details must be an object." }, { status: 400 });

  const name = typeof payload.companyName === "string" ? payload.companyName.trim().slice(0, 160) : "";
  const domain = typeof payload.companyDomain === "string" ? normalizeCompanyDomain(payload.companyDomain) : "";
  const connector = payload.connector;
  const boardKey = typeof payload.boardKey === "string" ? payload.boardKey.trim() : "";
  const category = payload.category;
  if (!name || !domain) {
    return NextResponse.json({ error: "Enter the company name and a valid company domain." }, { status: 400 });
  }
  if (!isJobDiscoveryConnector(connector)) {
    return NextResponse.json({ error: "Choose a supported public ATS connector." }, { status: 400 });
  }
  if (!isJobCompanyCategory(category)) {
    return NextResponse.json({ error: "Choose a company category." }, { status: 400 });
  }
  if (!/^[a-zA-Z0-9_-]{1,120}$/.test(boardKey)) {
    return NextResponse.json({ error: "The ATS board identifier may contain only letters, numbers, hyphens, and underscores." }, { status: 400 });
  }
  if (connector === "amazon" && boardKey.toLowerCase() !== "india") {
    return NextResponse.json({ error: "The Amazon Jobs connector currently supports the India feed only." }, { status: 400 });
  }
  if (connector === "phonepe" && boardKey.toLowerCase() !== "phonepe") {
    return NextResponse.json({ error: "The PhonePe Careers connector uses the official PhonePe job feed." }, { status: 400 });
  }
  const storedBoardKey = connector === "amazon" || connector === "phonepe" ? boardKey.toLowerCase() : boardKey;

  const companyUrl = new URL(`${supabase.url}/rest/v1/job_discovery_companies`);
  companyUrl.searchParams.set("on_conflict", "user_email,domain");
  const companyResponse = await fetch(companyUrl, {
    method: "POST",
    headers: getSupabaseHeaders(supabase, {
      "Content-Type": "application/json",
      Prefer: "resolution=merge-duplicates,return=representation",
    }),
    body: JSON.stringify({
      user_email: account.email,
      name,
      domain,
      category,
      updated_at: new Date().toISOString(),
    }),
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
  if (!companyResponse.ok) {
    console.error("[job-discovery] company_save_failed", { status: companyResponse.status });
    return NextResponse.json({ error: "Could not save company details. Verify the Job Discovery Hub SQL migration." }, { status: 502 });
  }
  const companyRows: unknown = await companyResponse.json();
  if (!Array.isArray(companyRows) || !isRecord(companyRows[0]) || typeof companyRows[0].id !== "string") {
    return NextResponse.json({ error: "Company details were saved but no company ID was returned." }, { status: 502 });
  }

  const sourceUrl = new URL(`${supabase.url}/rest/v1/job_discovery_sources`);
  sourceUrl.searchParams.set("on_conflict", "user_email,connector,board_key");
  const sourceResponse = await fetch(sourceUrl, {
    method: "POST",
    headers: getSupabaseHeaders(supabase, {
      "Content-Type": "application/json",
      Prefer: "resolution=merge-duplicates,return=representation",
    }),
    body: JSON.stringify({
      user_email: account.email,
      company_id: companyRows[0].id,
      connector,
      board_key: storedBoardKey,
      active: true,
    }),
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
  if (!sourceResponse.ok) {
    console.error("[job-discovery] source_save_failed", { status: sourceResponse.status });
    return NextResponse.json({ error: "Company saved, but its ATS source could not be saved." }, { status: 502 });
  }
  const sourceRows: unknown = await sourceResponse.json();
  if (!Array.isArray(sourceRows) || !isRecord(sourceRows[0])) {
    return NextResponse.json({ error: "The source was saved but no source record was returned." }, { status: 502 });
  }
  return NextResponse.json({ source: { ...sourceRows[0], company: companyRows[0] } }, { status: 201 });
}

export async function DELETE(request: NextRequest) {
  const context = await getAccountAndSupabase(request);
  if ("response" in context) return context.response;
  const { account, supabase } = context;
  const sourceId = request.nextUrl.searchParams.get("id") || "";
  if (!/^[0-9a-f-]{36}$/i.test(sourceId)) {
    return NextResponse.json({ error: "A valid source ID is required." }, { status: 400 });
  }
  const sourceUrl = new URL(`${supabase.url}/rest/v1/job_discovery_sources`);
  sourceUrl.searchParams.set("id", `eq.${sourceId}`);
  sourceUrl.searchParams.set("user_email", `eq.${account.email}`);
  const response = await fetch(sourceUrl, {
    method: "DELETE",
    headers: getSupabaseHeaders(supabase),
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) return NextResponse.json({ error: "Could not remove the discovery source." }, { status: 502 });
  return NextResponse.json({ removed: true });
}
