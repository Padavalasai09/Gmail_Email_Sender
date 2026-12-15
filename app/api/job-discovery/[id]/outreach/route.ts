import { NextRequest, NextResponse } from "next/server";
import { getGoogleAccountEmail } from "@/lib/google-session";
import { getSupabaseConfig, getSupabaseHeaders } from "@/lib/supabase-rest";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function POST(request: NextRequest, context: { params: { id: string } }) {
  const account = await getGoogleAccountEmail(request);
  if ("response" in account) return account.response;
  const supabase = getSupabaseConfig();
  if (!supabase) return NextResponse.json({ error: "Job Discovery storage is not configured." }, { status: 503 });

  const jobUrl = new URL(`${supabase.url}/rest/v1/job_discovered_postings`);
  jobUrl.searchParams.set("id", `eq.${context.params.id}`);
  jobUrl.searchParams.set("user_email", `eq.${account.email}`);
  jobUrl.searchParams.set("status", "eq.open");
  jobUrl.searchParams.set("select", "source_platform,title,company_name,company_domain,city,state,country,description,original_url,application_url,external_job_id,job_category");
  const jobResponse = await fetch(jobUrl, {
    headers: getSupabaseHeaders(supabase),
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
  if (!jobResponse.ok) return NextResponse.json({ error: "Could not load this job for outreach." }, { status: 502 });
  const rows: unknown = await jobResponse.json();
  if (!Array.isArray(rows) || !isRecord(rows[0])) return NextResponse.json({ error: "This job is no longer available." }, { status: 404 });
  const job = rows[0];
  if (typeof job.original_url !== "string" || typeof job.company_name !== "string" || typeof job.title !== "string") {
    return NextResponse.json({ error: "This posting is missing the details required for referral outreach." }, { status: 422 });
  }
  const role = job.job_category === "data-engineer"
    ? "data-engineer"
    : job.job_category === "ai-ml"
      ? "ai-ml"
      : job.job_category === "sde1"
        ? "sde1"
        : null;
  if (!role) {
    return NextResponse.json({ error: "Referral outreach is not configured for this job category." }, { status: 422 });
  }
  const captureUrl = new URL(`${supabase.url}/rest/v1/outreach_captured_jobs`);
  captureUrl.searchParams.set("on_conflict", "user_email,job_url");
  let captureResponse: Response;
  try {
    captureResponse = await fetch(captureUrl, {
      method: "POST",
      headers: getSupabaseHeaders(supabase, {
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates,return=representation",
      }),
      body: JSON.stringify({
        user_email: account.email,
        portal: typeof job.source_platform === "string" ? job.source_platform : "Job Discovery Hub",
        title: job.title,
        company: job.company_name,
        company_domain: typeof job.company_domain === "string" ? job.company_domain : "",
        location: [job.city, job.state, job.country].filter((part) => typeof part === "string" && part).join(", "),
        description: typeof job.description === "string" ? job.description : "",
        job_url: job.original_url,
        external_job_id: typeof job.external_job_id === "string" ? job.external_job_id : "",
        role,
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return NextResponse.json({ error: "Could not prepare this captured job for outreach." }, { status: 502 });
  }
  if (!captureResponse.ok) {
    console.error("[job-discovery] outreach_capture_failed", { status: captureResponse.status });
    return NextResponse.json({ error: "Could not save this job for outreach. Verify the extension feature SQL migration." }, { status: 502 });
  }
  const capturedRows: unknown = await captureResponse.json();
  if (!Array.isArray(capturedRows) || !isRecord(capturedRows[0]) || typeof capturedRows[0].id !== "string") {
    return NextResponse.json({ error: "The job was saved but the outreach review could not be opened." }, { status: 502 });
  }
  return NextResponse.json({ jobId: capturedRows[0].id });
}
