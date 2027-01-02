import { NextRequest, NextResponse } from "next/server";
import { getGoogleAccountEmail } from "@/lib/google-session";
import { proxyJsonToScraper } from "@/lib/linkedin-scraper";
import { isOwnerEmail } from "@/lib/owner-access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  const account = await getGoogleAccountEmail(request);
  if ("response" in account) return account.response;
  if (!isOwnerEmail(account.email)) {
    return NextResponse.json({ error: "Owner access required." }, { status: 403 });
  }
  let body = "{}";
  try {
    body = JSON.stringify(await request.json());
  } catch {
    body = "{}";
  }
  return proxyJsonToScraper("/api/instahyre/run", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
}
