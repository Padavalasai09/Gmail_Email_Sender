import { NextRequest, NextResponse } from "next/server";
import { proxyJsonToScraper } from "@/lib/linkedin-scraper";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  return proxyJsonToScraper("/api/posts/visited");
}

export async function POST(request: NextRequest) {
  let body: string;
  try {
    const parsed: unknown = await request.json();
    body = JSON.stringify(parsed);
  } catch {
    return NextResponse.json({ error: "Invalid request payload." }, { status: 400 });
  }

  return proxyJsonToScraper("/api/posts/visited", {
    method: "POST",
    body,
  });
}
