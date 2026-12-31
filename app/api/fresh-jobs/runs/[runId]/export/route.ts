import { NextRequest, NextResponse } from "next/server";
import { getLinkedInScraperBaseUrl, getScraperAuthHeaders, isValidJobId } from "@/lib/linkedin-scraper";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  request: NextRequest,
  context: { params: { runId: string } },
) {
  const { runId } = context.params;
  if (!isValidJobId(runId)) {
    return NextResponse.json({ error: "Invalid run ID." }, { status: 400 });
  }
  const format = request.nextUrl.searchParams.get("format") === "json" ? "json" : "csv";
  const baseUrl = getLinkedInScraperBaseUrl();
  try {
    const upstream = await fetch(
      `${baseUrl}/api/fresh-jobs/runs/${encodeURIComponent(runId)}/export?format=${format}`,
      { cache: "no-store", headers: getScraperAuthHeaders() },
    );
    if (!upstream.ok) {
      return NextResponse.json({ error: "Could not export run." }, { status: upstream.status });
    }
    const content = await upstream.text();
    const contentType = upstream.headers.get("content-type") || (format === "json" ? "application/json" : "text/csv");
    const disposition = upstream.headers.get("content-disposition") || `attachment; filename="fresh_jobs.${format}"`;
    return new Response(content, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Content-Disposition": disposition,
      },
    });
  } catch {
    return NextResponse.json({ error: "Local backend offline." }, { status: 503 });
  }
}
