import { NextRequest } from "next/server";
import { proxyJsonToScraper } from "@/lib/linkedin-scraper";
import { requireOwner } from "@/lib/require-owner";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  const owner = await requireOwner(request);
  if ("response" in owner) return owner.response;
  return proxyJsonToScraper("/api/session/login", { method: "POST" });
}
