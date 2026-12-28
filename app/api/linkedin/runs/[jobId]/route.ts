import { NextRequest, NextResponse } from "next/server";
import { isValidJobId, proxyJsonToScraper } from "@/lib/linkedin-scraper";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  _request: NextRequest,
  context: { params: { jobId: string } },
) {
  const { jobId } = context.params;
  if (!isValidJobId(jobId)) {
    return NextResponse.json({ error: "Invalid job ID." }, { status: 400 });
  }
  return proxyJsonToScraper(`/api/runs/${encodeURIComponent(jobId)}`);
}

export async function DELETE(
  _request: NextRequest,
  context: { params: { jobId: string } },
) {
  const { jobId } = context.params;
  if (!isValidJobId(jobId)) {
    return NextResponse.json({ error: "Invalid job ID." }, { status: 400 });
  }
  return proxyJsonToScraper(`/api/runs/${encodeURIComponent(jobId)}`, {
    method: "DELETE",
  });
}
