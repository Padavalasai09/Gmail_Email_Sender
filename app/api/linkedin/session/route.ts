import { NextResponse } from "next/server";
import { getLinkedInScraperBaseUrl, getScraperAuthHeaders } from "@/lib/linkedin-scraper";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const baseUrl = getLinkedInScraperBaseUrl();
  try {
    const response = await fetch(`${baseUrl}/api/session/status`, {
      cache: "no-store",
      headers: getScraperAuthHeaders(),
    });
    if (!response.ok) {
      return NextResponse.json({
        reachable: false,
        session_exists: false,
        logged_in: false,
        status: "offline",
        session_dir: "",
        browser_open: false,
        last_checked: null,
        message: `Scraper returned HTTP ${response.status}.`,
        scraper_url: baseUrl,
      });
    }
    const data = (await response.json()) as Record<string, unknown>;
    return NextResponse.json({
      ...data,
      reachable: true,
      scraper_url: baseUrl,
    });
  } catch {
    return NextResponse.json({
      reachable: false,
      session_exists: false,
      logged_in: false,
      status: "offline",
      session_dir: "",
      browser_open: false,
      last_checked: null,
      message: "Local LinkedIn scraper backend is not running.",
      scraper_url: baseUrl,
    });
  }
}
