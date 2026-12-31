import { NextRequest, NextResponse } from "next/server";
import { isValidJobId, proxyJsonToScraper } from "@/lib/linkedin-scraper";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  _request: NextRequest,
  context: { params: { runId: string } },
) {
  const { runId } = context.params;
  if (!isValidJobId(runId)) {
    return NextResponse.json({ error: "Invalid run ID." }, { status: 400 });
  }
  return proxyJsonToScraper(`/api/fresh-jobs/runs/${encodeURIComponent(runId)}`);
}

export async function DELETE(
  _request: NextRequest,
  context: { params: { runId: string } },
) {
  const { runId } = context.params;
  if (!isValidJobId(runId)) {
    return NextResponse.json({ error: "Invalid run ID." }, { status: 400 });
  }
  return proxyJsonToScraper(`/api/fresh-jobs/runs/${encodeURIComponent(runId)}`, {
    method: "DELETE",
  });
}
