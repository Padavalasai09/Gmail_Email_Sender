import { proxyJsonToScraper } from "@/lib/linkedin-scraper";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  return proxyJsonToScraper("/api/autopilot/digest/status", { method: "GET" });
}
