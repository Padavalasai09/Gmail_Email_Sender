import { NextRequest, NextResponse } from "next/server";
import { getGoogleAccountEmail } from "@/lib/google-session";
import { proxyJsonToScraper } from "@/lib/linkedin-scraper";
import { getSupabaseConfig, getSupabaseHeaders } from "@/lib/supabase-rest";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function POST(request: NextRequest) {
  let payload: Record<string, unknown>;
  try {
    const parsed: unknown = await request.json();
    if (!isRecord(parsed)) throw new Error("Invalid object");
    payload = parsed;
  } catch {
    return NextResponse.json({ error: "Invalid request payload." }, { status: 400 });
  }

  const role =
    payload.role === "sde1" || payload.role === "ai-ml" || payload.role === "data-engineer"
      ? payload.role
      : "data-engineer";

  let resumeB64 = typeof payload.resume_b64 === "string" ? payload.resume_b64 : "";
  let resumeFileName =
    typeof payload.resume_file_name === "string" ? payload.resume_file_name.trim() : "";

  // Auto-fetch saved role resume from Supabase private storage and pass as base64 so
  // local Playwright behind ngrok can upload the PDF even when triggered from Vercel.
  if (!resumeB64) {
    const supabase = getSupabaseConfig();
    if (supabase) {
      const account = await getGoogleAccountEmail(request);
      if (!("response" in account)) {
        try {
          const tableUrl = new URL(`${supabase.url}/rest/v1/outreach_resumes`);
          tableUrl.searchParams.set("user_email", `eq.${account.email}`);
          tableUrl.searchParams.set("role", `eq.${role}`);
          tableUrl.searchParams.set("select", "storage_path,file_name");
          const metaRes = await fetch(tableUrl, {
            headers: getSupabaseHeaders(supabase),
            cache: "no-store",
            signal: AbortSignal.timeout(10_000),
          });
          if (metaRes.ok) {
            const rows: unknown = await metaRes.json();
            const record = Array.isArray(rows) && isRecord(rows[0]) ? rows[0] : null;
            if (
              record &&
              typeof record.storage_path === "string" &&
              typeof record.file_name === "string"
            ) {
              const objUrl = new URL(
                `${supabase.url}/storage/v1/object/outreach-resumes/${encodeURIComponent(record.storage_path).replace(/%2F/g, "/")}`,
              );
              const objRes = await fetch(objUrl, {
                headers: getSupabaseHeaders(supabase),
                cache: "no-store",
                signal: AbortSignal.timeout(20_000),
              });
              if (objRes.ok) {
                const buf = Buffer.from(await objRes.arrayBuffer());
                if (buf.length <= 5 * 1024 * 1024) {
                  resumeB64 = buf.toString("base64");
                  resumeFileName = record.file_name;
                }
              }
            }
          }
        } catch {
          // Continue without resume if Supabase fetch fails
        }
      }
    }
  }

  return proxyJsonToScraper("/api/external/apply/start", {
    method: "POST",
    body: JSON.stringify({
      ...payload,
      role,
      resume_b64: resumeB64 || undefined,
      resume_file_name: resumeFileName || undefined,
    }),
  });
}
