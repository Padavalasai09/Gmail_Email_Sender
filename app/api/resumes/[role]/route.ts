import { NextRequest, NextResponse } from "next/server";
import { getGoogleAccountEmail } from "@/lib/google-session";
import { getSupabaseConfig, getSupabaseHeaders } from "@/lib/supabase-rest";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function DELETE(request: NextRequest, context: { params: { role: string } }) {
  const role = context.params.role;
  if (role !== "sde1" && role !== "data-engineer" && role !== "ai-ml") {
    return NextResponse.json({ error: "Unknown resume role." }, { status: 400 });
  }
  const account = await getGoogleAccountEmail(request);
  if ("response" in account) return account.response;
  const supabase = getSupabaseConfig();
  if (!supabase) return NextResponse.json({ error: "Resume storage is not configured." }, { status: 503 });

  const tableUrl = new URL(`${supabase.url}/rest/v1/outreach_resumes`);
  tableUrl.searchParams.set("user_email", `eq.${account.email}`);
  tableUrl.searchParams.set("role", `eq.${role}`);
  tableUrl.searchParams.set("select", "storage_path");
  const lookup = await fetch(tableUrl, {
    headers: getSupabaseHeaders(supabase),
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
  if (!lookup.ok) return NextResponse.json({ error: "Could not find the resume." }, { status: 502 });
  const rows: unknown = await lookup.json();
  if (!Array.isArray(rows) || !isRecord(rows[0]) || typeof rows[0].storage_path !== "string") {
    return NextResponse.json({ ok: true });
  }

  const storagePath = rows[0].storage_path as string;
  await fetch(
    new URL(`${supabase.url}/storage/v1/object/outreach-resumes/${encodeURIComponent(storagePath).replace(/%2F/g, "/")}`),
    {
      method: "DELETE",
      headers: getSupabaseHeaders(supabase),
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    },
  );
  await fetch(tableUrl, {
    method: "DELETE",
    headers: getSupabaseHeaders(supabase, { Prefer: "return=minimal" }),
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
  return NextResponse.json({ ok: true });
}
