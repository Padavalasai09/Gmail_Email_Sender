import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { getGoogleAccountEmail } from "@/lib/google-session";
import { getSupabaseConfig, getSupabaseHeaders } from "@/lib/supabase-rest";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getRole(value: string | null) {
  return value === "sde1" || value === "data-engineer" || value === "ai-ml" ? value : null;
}

export async function GET(request: NextRequest) {
  const account = await getGoogleAccountEmail(request);
  if ("response" in account) return account.response;
  const supabase = getSupabaseConfig();
  if (!supabase) return NextResponse.json({ error: "Resume storage is not configured." }, { status: 503 });

  const tableUrl = new URL(`${supabase.url}/rest/v1/outreach_resumes`);
  tableUrl.searchParams.set("user_email", `eq.${account.email}`);
  tableUrl.searchParams.set("select", "role,file_name,mime_type,file_size,uploaded_at");
  tableUrl.searchParams.set("order", "uploaded_at.desc");
  const response = await fetch(tableUrl, {
    headers: getSupabaseHeaders(supabase),
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) return NextResponse.json({ error: "Could not load saved resumes." }, { status: 502 });
  const rows: unknown = await response.json();
  if (!Array.isArray(rows)) return NextResponse.json({ error: "Resume storage returned an unexpected response." }, { status: 502 });
  return NextResponse.json({ resumes: rows.filter(isRecord) });
}

export async function POST(request: NextRequest) {
  const account = await getGoogleAccountEmail(request);
  if ("response" in account) return account.response;
  const supabase = getSupabaseConfig();
  if (!supabase) return NextResponse.json({ error: "Resume storage is not configured." }, { status: 503 });

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return NextResponse.json({ error: "The resume upload is invalid." }, { status: 400 });
  }
  const role = getRole(typeof form.get("role") === "string" ? String(form.get("role")) : null);
  const file = form.get("resume");
  if (!role) return NextResponse.json({ error: "Choose SDE-1 or Data Engineer." }, { status: 400 });
  if (!(file instanceof File) || file.size === 0) return NextResponse.json({ error: "Choose a resume file." }, { status: 400 });
  if (file.size > 4 * 1024 * 1024) return NextResponse.json({ error: "Resume files must be 4 MB or smaller." }, { status: 413 });

  const supportedTypes = new Set([
    "application/pdf",
    "application/msword",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ]);
  if (!supportedTypes.has(file.type)) {
    return NextResponse.json({ error: "Upload a PDF, DOC, or DOCX resume." }, { status: 400 });
  }

  const safeName = file.name.replace(/[^a-zA-Z0-9_. -]/g, "_").replace(/[\r\n]/g, "_");
  const storagePath = `${account.email}/${role}/${randomUUID()}-${safeName}`;
  const uploadUrl = new URL(`${supabase.url}/storage/v1/object/outreach-resumes/${encodeURIComponent(storagePath).replace(/%2F/g, "/")}`);
  let uploadResponse: Response;
  try {
    uploadResponse = await fetch(uploadUrl, {
      method: "POST",
      headers: getSupabaseHeaders(supabase, {
        "Content-Type": file.type,
        "x-upsert": "true",
      }),
      body: await file.arrayBuffer(),
      cache: "no-store",
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    return NextResponse.json({ error: "Could not upload the resume to storage." }, { status: 502 });
  }
  if (!uploadResponse.ok) {
    console.error("[resume] upload_failed", { status: uploadResponse.status });
    return NextResponse.json({ error: "Could not upload the resume. Verify the private Supabase storage bucket." }, { status: 502 });
  }

  const tableUrl = new URL(`${supabase.url}/rest/v1/outreach_resumes`);
  tableUrl.searchParams.set("on_conflict", "user_email,role");
  const metadataResponse = await fetch(tableUrl, {
    method: "POST",
    headers: getSupabaseHeaders(supabase, {
      "Content-Type": "application/json",
      Prefer: "resolution=merge-duplicates,return=minimal",
    }),
    body: JSON.stringify({
      user_email: account.email,
      role,
      storage_path: storagePath,
      file_name: safeName,
      mime_type: file.type,
      file_size: file.size,
    }),
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
  if (!metadataResponse.ok) {
    console.error("[resume] metadata_save_failed", { status: metadataResponse.status });
    return NextResponse.json({ error: "The resume uploaded but its metadata could not be saved." }, { status: 502 });
  }

  return NextResponse.json({
    resume: {
      role,
      fileName: safeName,
      mimeType: file.type,
      fileSize: file.size,
    },
  });
}
