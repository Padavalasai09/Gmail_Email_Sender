import { NextResponse } from "next/server";
import { getLinkedInScraperBaseUrl, getScraperAuthHeaders } from "@/lib/linkedin-scraper";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const baseUrl = getLinkedInScraperBaseUrl();
  try {
    const upstream = await fetch(`${baseUrl}/api/naukri/session`, {
      cache: "no-store",
      headers: getScraperAuthHeaders(),
      signal: AbortSignal.timeout(8_000),
    });
    if (!upstream.ok) {
      return NextResponse.json(
        {
          reachable: false,
          session_exists: false,
          logged_in: false,
          status: "offline",
          session_dir: "",
          browser_open: false,
          last_checked: null,
          message: `Naukri automation backend returned ${upstream.status}.`,
        },
        { status: 200 },
      );
    }
    const data = await upstream.json();
    return NextResponse.json({ ...data, reachable: true, scraper_url: baseUrl });
  } catch {
    return NextResponse.json(
      {
        reachable: false,
        session_exists: false,
        logged_in: false,
        status: "offline",
        session_dir: "",
        browser_open: false,
        last_checked: null,
        message: "Local automation backend is offline. Run .\\start_production_bridge.ps1 to connect.",
        scraper_url: baseUrl,
      },
      { status: 200 },
    );
  }
}
