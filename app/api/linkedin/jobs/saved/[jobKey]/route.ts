import { NextRequest, NextResponse } from "next/server";
import { isValidJobId, proxyJsonToScraper } from "@/lib/linkedin-scraper";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function DELETE(
  _request: NextRequest,
  context: { params: { jobKey: string } },
) {
  const { jobKey } = context.params;
  if (!isValidJobId(jobKey)) {
    return NextResponse.json({ error: "Invalid job key." }, { status: 400 });
  }
  return proxyJsonToScraper(`/api/jobs/saved/${encodeURIComponent(jobKey)}`, {
    method: "DELETE",
  });
}
