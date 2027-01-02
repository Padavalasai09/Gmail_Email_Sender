import { NextRequest, NextResponse } from "next/server";
import { isValidJobId, proxyJsonToScraper } from "@/lib/linkedin-scraper";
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
  return proxyJsonToScraper(`/api/runs/${encodeURIComponent(jobId)}`);
}

export async function DELETE(
  request: NextRequest,
  context: { params: { jobId: string } },
) {
  const owner = await requireOwner(request);
  if ("response" in owner) return owner.response;
  const { jobId } = context.params;
  if (!isValidJobId(jobId)) {
    return NextResponse.json({ error: "Invalid job ID." }, { status: 400 });
  }
  return proxyJsonToScraper(`/api/runs/${encodeURIComponent(jobId)}`, {
    method: "DELETE",
  });
}
