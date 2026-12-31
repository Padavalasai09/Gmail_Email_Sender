import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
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

  let resumePath = typeof payload.resume_path === "string" ? payload.resume_path.trim() : "";
  let resumeFileName =
    typeof payload.resume_file_name === "string" ? payload.resume_file_name.trim() : "";

  // Auto-fetch saved role resume from Supabase private storage when no manual local path is provided.
  if (!resumePath) {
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
                signal: AbortSignal.timeout(25_000),
              });
              if (objRes.ok) {
                const buf = Buffer.from(await objRes.arrayBuffer());
                const tmpDir = path.join(process.cwd(), "backend", "data", "tmp_resumes");
                fs.mkdirSync(tmpDir, { recursive: true });
                const safeName = record.file_name.replace(/[^a-zA-Z0-9._ -]/g, "_");
                const targetPath = path.join(tmpDir, `${randomUUID().slice(0, 8)}-${safeName}`);
                fs.writeFileSync(targetPath, buf);
                resumePath = targetPath;
                resumeFileName = record.file_name;
              }
            }
          }
        } catch {
          // Continue without resume if Supabase fetch fails; UI surfaces audit warning.
        }
      }
    }
  }

  return proxyJsonToScraper("/api/workday/apply/start", {
    method: "POST",
    body: JSON.stringify({
      ...payload,
      role,
      resume_path: resumePath,
      resume_file_name: resumeFileName,
    }),
  });
}
