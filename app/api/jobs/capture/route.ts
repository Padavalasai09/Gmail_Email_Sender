import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { getGoogleAccountEmail } from "@/lib/google-session";
import { inferOutreachRole, normalizeCompanyDomain } from "@/lib/job-outreach";
import { getSupabaseConfig, getSupabaseHeaders } from "@/lib/supabase-rest";
import { isExtensionRequest, withExtensionCors } from "@/lib/extension-request";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function OPTIONS(request: NextRequest) {
  return withExtensionCors(new NextResponse(null, { status: 204 }), request);
}

export async function POST(request: NextRequest) {
  if (!isExtensionRequest(request)) {
    return NextResponse.json({ error: "This endpoint is only available to the Smart Mail Chrome extension." }, { status: 403 });
  }

  const account = await getGoogleAccountEmail(request);
  if ("response" in account) return withExtensionCors(account.response, request);

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return withExtensionCors(NextResponse.json({ error: "The captured job data is invalid." }, { status: 400 }), request);
  }
  if (!isRecord(payload)) {
    return withExtensionCors(NextResponse.json({ error: "The captured job data must be an object." }, { status: 400 }), request);
  }

  const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
  const title = text(payload.title).slice(0, 200);
  const company = text(payload.company).slice(0, 200);
  const url = text(payload.url);
  const description = text(payload.description).slice(0, 20_000);
  if (!title || !company || !url) {
    return withExtensionCors(NextResponse.json({ error: "The job title, company, and URL are required." }, { status: 400 }), request);
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    return withExtensionCors(NextResponse.json({ error: "The captured job URL is invalid." }, { status: 400 }), request);
  }
  if (!["http:", "https:"].includes(parsedUrl.protocol)) {
    return withExtensionCors(NextResponse.json({ error: "The captured job URL must use HTTP or HTTPS." }, { status: 400 }), request);
  }

  const role = inferOutreachRole(title, description);
  const companyDomain = normalizeCompanyDomain(text(payload.companyDomain) || text(payload.companyWebsite));
  const job = {
    id: randomUUID(),
    portal: text(payload.portal).slice(0, 50) || parsedUrl.hostname,
    title,
    company,
    company_domain: companyDomain,
    location: text(payload.location).slice(0, 200),
    description,
    job_url: parsedUrl.toString(),
    external_job_id: text(payload.externalJobId).slice(0, 200),
    role,
  };

  const supabase = getSupabaseConfig();
  if (!supabase) {
    return withExtensionCors(NextResponse.json({ error: "Supabase is not configured for job capture." }, { status: 503 }), request);
  }

  const urlRest = new URL(`${supabase.url}/rest/v1/outreach_captured_jobs`);
  urlRest.searchParams.set("on_conflict", "user_email,job_url");
  const response = await fetch(urlRest, {
    method: "POST",
    headers: getSupabaseHeaders(supabase, {
      "Content-Type": "application/json",
      Prefer: "resolution=merge-duplicates,return=representation",
    }),
    body: JSON.stringify({ ...job, user_email: account.email }),
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    console.error("[job-capture] save_failed", { status: response.status });
    return withExtensionCors(NextResponse.json({ error: "The job could not be saved. Run the outreach extension SQL migration." }, { status: 502 }), request);
  }
  let savedRows: unknown = [];
  try { savedRows = await response.json(); } catch {}
  const saved = Array.isArray(savedRows) && isRecord(savedRows[0]) ? savedRows[0] : job;
  const savedId = typeof saved.id === "string" ? saved.id : job.id;

  return withExtensionCors(NextResponse.json({
    job: {
      id: savedId,
      portal: job.portal,
      title: job.title,
      company: job.company,
      companyDomain: job.company_domain,
      location: job.location,
      description: job.description,
      url: job.job_url,
      externalJobId: job.external_job_id,
      role: job.role,
      userEmail: account.email,
    },
  }), request);
}
