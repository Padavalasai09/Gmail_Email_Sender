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

  const baseUrl = getLinkedInScraperBaseUrl();
  try {
    const upstream = await fetch(
      `${baseUrl}/api/fresh-jobs/stream/${encodeURIComponent(runId)}`,
      {
        cache: "no-store",
        headers: { Accept: "text/event-stream", ...getScraperAuthHeaders() },
        signal: request.signal,
      },
    );
    if (!upstream.ok || !upstream.body) {
      return NextResponse.json(
        { error: `Could not open fresh-jobs stream (${upstream.status}).` },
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
      { error: "Local automation backend stream is unavailable." },
      { status: 503 },
    );
  }
}
