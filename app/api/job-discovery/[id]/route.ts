import { NextRequest, NextResponse } from "next/server";
import { getGoogleAccountEmail } from "@/lib/google-session";
import { getSupabaseConfig, getSupabaseHeaders } from "@/lib/supabase-rest";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: { id: string } },
) {
  const account = await getGoogleAccountEmail(request);
  if ("response" in account) return account.response;
  const supabase = getSupabaseConfig();
  if (!supabase) return NextResponse.json({ error: "Job Discovery storage is not configured." }, { status: 503 });
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(params.id)) {
    return NextResponse.json({ error: "A valid discovered job ID is required." }, { status: 400 });
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return NextResponse.json({ error: "The applied status is invalid." }, { status: 400 });
  }
  if (!isRecord(payload) || typeof payload.applied !== "boolean") {
    return NextResponse.json({ error: "The applied status must be true or false." }, { status: 400 });
  }

  const jobUrl = new URL(`${supabase.url}/rest/v1/job_discovered_postings`);
  jobUrl.searchParams.set("id", `eq.${params.id}`);
  jobUrl.searchParams.set("user_email", `eq.${account.email}`);
  jobUrl.searchParams.set("select", "id,applied_at");
  let response: Response;
  try {
    response = await fetch(jobUrl, {
      method: "PATCH",
      headers: getSupabaseHeaders(supabase, {
        "Content-Type": "application/json",
        Prefer: "return=representation",
      }),
      body: JSON.stringify({ applied_at: payload.applied ? new Date().toISOString() : null }),
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return NextResponse.json({ error: "Could not reach Job Discovery storage." }, { status: 502 });
  }
  if (!response.ok) {
    console.error("[job-discovery] applied_status_update_failed", { status: response.status });
    return NextResponse.json({ error: "Could not update applied status. Run the latest Job Discovery Hub SQL migration." }, { status: 502 });
  }

  const rows: unknown = await response.json();
  if (!Array.isArray(rows) || !isRecord(rows[0])) {
    return NextResponse.json({ error: "The job was not found in your discovery list." }, { status: 404 });
  }
  return NextResponse.json({ applied_at: rows[0].applied_at });
}
