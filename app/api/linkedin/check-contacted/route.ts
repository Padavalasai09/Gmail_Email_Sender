import { NextRequest, NextResponse } from "next/server";
import { getGoogleAccountEmail } from "@/lib/google-session";
import { isOwnerEmail } from "@/lib/owner-access";
import {
  getOutreachContactsUrl,
  getSupabaseConfig,
  getSupabaseHeaders,
} from "@/lib/supabase-rest";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  const account = await getGoogleAccountEmail(request);
  if ("response" in account) return account.response;
  if (!isOwnerEmail(account.email)) {
    return NextResponse.json({ error: "Owner access required." }, { status: 403 });
  }

  const supabase = getSupabaseConfig();
  if (!supabase) {
    return NextResponse.json({ checked: false, contacted: [] });
  }

  let emails: string[] = [];
  try {
    const body = (await request.json()) as { emails?: unknown };
    if (Array.isArray(body.emails)) {
      emails = Array.from(
        new Set(
          body.emails
            .filter((e): e is string => typeof e === "string")
            .map((e) => e.trim().toLowerCase())
            .filter((e) => e.includes("@") && e.length <= 254),
        ),
      ).slice(0, 200);
    }
  } catch {
    return NextResponse.json({ checked: false, contacted: [] });
  }

  if (emails.length === 0) {
    return NextResponse.json({ checked: true, contacted: [] });
  }

  try {
    const url = getOutreachContactsUrl(supabase, account.email);
    url.searchParams.set("select", "recipient_email");
    const quoted = emails.map(
      (email) => `"${email.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`,
    );
    url.searchParams.set("recipient_email", `in.(${quoted.join(",")})`);

    const res = await fetch(url, {
      headers: getSupabaseHeaders(supabase),
      cache: "no-store",
    });
    if (!res.ok) {
      return NextResponse.json({ checked: false, contacted: [] });
    }
    const rows = (await res.json()) as Array<{ recipient_email?: string }>;
    const contacted = rows
      .map((r) => r.recipient_email?.trim().toLowerCase())
      .filter((e): e is string => Boolean(e));

    return NextResponse.json({ checked: true, contacted });
  } catch {
    return NextResponse.json({ checked: false, contacted: [] });
  }
}
