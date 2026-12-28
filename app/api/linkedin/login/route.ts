import { proxyJsonToScraper } from "@/lib/linkedin-scraper";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST() {
  return proxyJsonToScraper("/api/session/login", { method: "POST" });
}
