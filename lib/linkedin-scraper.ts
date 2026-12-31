import { NextResponse } from "next/server";

const DEFAULT_SCRAPER_URL = "http://127.0.0.1:8000";

export function getLinkedInScraperBaseUrl(): string {
  const raw = process.env.LINKEDIN_SCRAPER_URL?.trim().replace(/\/+$/, "");
  if (!raw) return DEFAULT_SCRAPER_URL;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return raw;
    }
  } catch {
    // fall back to default local URL
  }
  return DEFAULT_SCRAPER_URL;
}

export function getScraperAuthHeaders(): Record<string, string> {
  const secret = process.env.SCRAPER_API_SECRET?.trim();
  const headers: Record<string, string> = {
    "ngrok-skip-browser-warning": "true",
  };
  if (secret) headers["X-Scraper-Token"] = secret;
  return headers;
}

export async function proxyJsonToScraper(
  path: string,
  init?: RequestInit,
): Promise<NextResponse> {
  const baseUrl = getLinkedInScraperBaseUrl();
  try {
    const response = await fetch(`${baseUrl}${path}`, {
      cache: "no-store",
      ...init,
      headers: {
        ...getScraperAuthHeaders(),
        ...(init?.body ? { "Content-Type": "application/json" } : {}),
        ...(init?.headers ?? {}),
      },
    });

    const contentType = response.headers.get("content-type") || "";
    if (contentType.includes("application/json")) {
      const data: unknown = await response.json();
      return NextResponse.json(data, { status: response.status });
    }

    const text = await response.text();
    return NextResponse.json(
      { detail: text || `Scraper responded with status ${response.status}.` },
      { status: response.status },
    );
  } catch {
    return NextResponse.json(
      {
        error: `Local LinkedIn scraper is offline. Start it at ${baseUrl} (cd backend && .\\.venv\\Scripts\\python.exe main.py).`,
        offline: true,
      },
      { status: 503 },
    );
  }
}

export function isValidJobId(jobId: string): boolean {
  return /^[a-zA-Z0-9_-]{4,80}$/.test(jobId);
}
