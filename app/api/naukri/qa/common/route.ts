import { NextRequest } from "next/server";
import { proxyJsonToScraper } from "@/lib/linkedin-scraper";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const role = request.nextUrl.searchParams.get("role") || "data-engineer";
  return proxyJsonToScraper(`/api/naukri/qa/common?role=${encodeURIComponent(role)}`, {
    method: "GET",
  });
}
