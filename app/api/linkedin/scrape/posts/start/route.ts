import { NextRequest, NextResponse } from "next/server";
import { proxyJsonToScraper } from "@/lib/linkedin-scraper";
import { requireOwner } from "@/lib/require-owner";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  const owner = await requireOwner(request);
  if ("response" in owner) return owner.response;
  let body: string;
  try {
    const parsed: unknown = await request.json();
    body = JSON.stringify(parsed);
  } catch {
    return NextResponse.json({ error: "Invalid request payload." }, { status: 400 });
  }

  return proxyJsonToScraper("/api/scrape/posts/start", {
    method: "POST",
    body,
  });
}
