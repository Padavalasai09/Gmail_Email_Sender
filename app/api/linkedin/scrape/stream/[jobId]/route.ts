import { NextRequest, NextResponse } from "next/server";
import { getLinkedInScraperBaseUrl, getScraperAuthHeaders, isValidJobId } from "@/lib/linkedin-scraper";
import { requireOwner } from "@/lib/require-owner";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  request: NextRequest,
  context: { params: { jobId: string } },
) {
  const owner = await requireOwner(request);
  if ("response" in owner) return owner.response;
  const { jobId } = context.params;
  if (!isValidJobId(jobId)) {
    return NextResponse.json({ error: "Invalid job ID." }, { status: 400 });
  }

  const baseUrl = getLinkedInScraperBaseUrl();
  try {
    const upstream = await fetch(
      `${baseUrl}/api/scrape/stream/${encodeURIComponent(jobId)}`,
      {
        cache: "no-store",
        headers: { Accept: "text/event-stream", ...getScraperAuthHeaders() },
        signal: request.signal,
      },
    );

    if (!upstream.ok || !upstream.body) {
      return NextResponse.json(
        { error: `Could not open event stream (${upstream.status}).` },
        { status: upstream.status || 502 },
      );
    }

    return new Response(upstream.body, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      },
    });
  } catch {
    return NextResponse.json(
      { error: "Local LinkedIn scraper stream is unavailable." },
      { status: 503 },
    );
  }
}
