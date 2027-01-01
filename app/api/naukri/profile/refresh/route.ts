import { NextRequest } from "next/server";
import { proxyJsonToScraper } from "@/lib/linkedin-scraper";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  const body = await request.text();
  return proxyJsonToScraper("/api/naukri/profile/refresh", {
    method: "POST",
    body: body || "{}",
  });
}
