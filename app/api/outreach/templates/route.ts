import { NextRequest, NextResponse } from "next/server";
import { getGoogleAccountEmail } from "@/lib/google-session";
import { EXTENSION_MESSAGE_TEMPLATES } from "@/lib/outreach-templates";
import type { OutreachRole } from "@/lib/outreach";
import { getSupabaseConfig, getSupabaseHeaders } from "@/lib/supabase-rest";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const SUPPORTED_TAGS = new Set(["company_name", "job_title", "job_id", "job_url"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOutreachRole(value: unknown): value is OutreachRole {
  return value === "sde1" || value === "data-engineer" || value === "ai-ml";
}

function templateTableUrl(baseUrl: string, userEmail: string, role?: OutreachRole) {
  const url = new URL(`${baseUrl}/rest/v1/outreach_email_templates`);
  url.searchParams.set("user_email", `eq.${userEmail}`);
  if (role) url.searchParams.set("role", `eq.${role}`);
  return url;
}

export async function GET(request: NextRequest) {
  const account = await getGoogleAccountEmail(request);
  if ("response" in account) return account.response;
  const supabase = getSupabaseConfig();
  if (!supabase) return NextResponse.json({ error: "Template storage is not configured." }, { status: 503 });

  let response: Response;
  try {
    response = await fetch(templateTableUrl(supabase.url, account.email), {
      headers: getSupabaseHeaders(supabase),
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return NextResponse.json({ error: "Could not reach template storage." }, { status: 502 });
  }
  if (!response.ok) {
    console.error("[outreach-templates] load_failed", { status: response.status });
    return NextResponse.json({ error: "Could not load templates. Run the updated outreach extension SQL migration." }, { status: 502 });
  }

  const rows: unknown = await response.json();
  if (!Array.isArray(rows)) {
    return NextResponse.json({ error: "Template storage returned an unexpected response." }, { status: 502 });
  }
  const savedByRole = new Map<string, Record<string, unknown>>();
  for (const row of rows) {
    if (isRecord(row) && isOutreachRole(row.role)) savedByRole.set(row.role, row);
  }

  const templates = EXTENSION_MESSAGE_TEMPLATES.map((template) => {
    const saved = savedByRole.get(template.role);
    return {
      role: template.role,
      subject: typeof saved?.subject === "string" ? saved.subject : template.subjects[0],
      body: typeof saved?.body === "string" ? saved.body : template.body,
      updated_at: typeof saved?.updated_at === "string" ? saved.updated_at : null,
    };
  });
  return NextResponse.json({ templates });
}

export async function PUT(request: NextRequest) {
  const account = await getGoogleAccountEmail(request);
  if ("response" in account) return account.response;
  const supabase = getSupabaseConfig();
  if (!supabase) return NextResponse.json({ error: "Template storage is not configured." }, { status: 503 });

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return NextResponse.json({ error: "The template details are invalid." }, { status: 400 });
  }
  if (!isRecord(payload) || !isOutreachRole(payload.role)
    || typeof payload.subject !== "string" || typeof payload.body !== "string") {
    return NextResponse.json({ error: "Provide a role, subject, and message body." }, { status: 400 });
  }

  const subject = payload.subject.trim();
  const body = payload.body.trim();
  if (!subject || subject.length > 500 || !body || body.length > 20_000) {
    return NextResponse.json({ error: "The subject must be 1–500 characters and the message 1–20,000 characters." }, { status: 400 });
  }

  const tags = Array.from(`${subject}\n${body}`.matchAll(/\{\{\s*([^{}]+?)\s*\}\}/g))
    .map((match) => match[1].trim());
  const unsupportedTags = Array.from(new Set(tags.filter((tag) => !SUPPORTED_TAGS.has(tag))));
  if (unsupportedTags.length > 0) {
    return NextResponse.json({
      error: `Unsupported template tag${unsupportedTags.length === 1 ? "" : "s"}: ${unsupportedTags.map((tag) => `{{${tag}}}`).join(", ")}.`,
    }, { status: 400 });
  }

  const savedAt = new Date().toISOString();
  const saveUrl = templateTableUrl(supabase.url, account.email);
  saveUrl.searchParams.set("on_conflict", "user_email,role");
  let response: Response;
  try {
    response = await fetch(saveUrl, {
      method: "POST",
      headers: getSupabaseHeaders(supabase, {
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates,return=representation",
      }),
      body: JSON.stringify({
        user_email: account.email,
        role: payload.role,
        subject,
        body,
        updated_at: savedAt,
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return NextResponse.json({ error: "Could not save the outreach template." }, { status: 502 });
  }
  if (!response.ok) {
    console.error("[outreach-templates] save_failed", { status: response.status });
    return NextResponse.json({ error: "Could not save the template. Run the updated outreach extension SQL migration." }, { status: 502 });
  }

  const rows: unknown = await response.json();
  if (!Array.isArray(rows) || !isRecord(rows[0])) {
    return NextResponse.json({ error: "The template was saved but could not be reloaded." }, { status: 502 });
  }
  return NextResponse.json({
    template: {
      role: payload.role,
      subject: rows[0].subject,
      body: rows[0].body,
      updated_at: rows[0].updated_at,
    },
  });
}
