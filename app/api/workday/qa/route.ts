import { NextRequest, NextResponse } from "next/server";
import { proxyJsonToScraper } from "@/lib/linkedin-scraper";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const role = request.nextUrl.searchParams.get("role");
  const qs = role ? `?role=${encodeURIComponent(role)}` : "";
  return proxyJsonToScraper(`/api/workday/qa${qs}`);
}

export async function POST(request: NextRequest) {
  let body: string;
  try {
    body = JSON.stringify(await request.json());
  } catch {
    return NextResponse.json({ error: "Invalid request payload." }, { status: 400 });
  }
  return proxyJsonToScraper("/api/workday/qa", {
    method: "POST",
    body,
  });
}
