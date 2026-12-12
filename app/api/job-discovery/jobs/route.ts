import { NextRequest, NextResponse } from "next/server";
import { getGoogleAccountEmail } from "@/lib/google-session";
import { getSupabaseConfig, getSupabaseHeaders } from "@/lib/supabase-rest";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const account = await getGoogleAccountEmail(request);
  if ("response" in account) return account.response;
  const supabase = getSupabaseConfig();
  if (!supabase) return NextResponse.json({ error: "Job Discovery storage is not configured." }, { status: 503 });

  const jobsUrl = new URL(`${supabase.url}/rest/v1/job_discovered_postings`);
  jobsUrl.searchParams.set("user_email", `eq.${account.email}`);
  jobsUrl.searchParams.set("status", "eq.open");
  jobsUrl.searchParams.set("select", "*");
  jobsUrl.searchParams.set("order", "posted_at.desc.nullslast,first_discovered_at.desc");
  jobsUrl.searchParams.set("limit", "1000");
  let response: Response;
  try {
    response = await fetch(jobsUrl, {
      headers: getSupabaseHeaders(supabase),
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return NextResponse.json({ error: "Could not reach Job Discovery storage." }, { status: 502 });
  }
  if (!response.ok) {
    console.error("[job-discovery] jobs_load_failed", { status: response.status });
    return NextResponse.json({ error: "Could not load discovered jobs. Run the Job Discovery Hub SQL migration." }, { status: 502 });
  }
  const jobs: unknown = await response.json();
  if (!Array.isArray(jobs)) return NextResponse.json({ error: "Job Discovery storage returned an unexpected response." }, { status: 502 });
  return NextResponse.json({ jobs });
}
