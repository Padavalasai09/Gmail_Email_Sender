import { NextResponse } from "next/server";
import { proxyJsonToScraper } from "@/lib/linkedin-scraper";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function DELETE(
  _req: Request,
  context: { params: { jobId: string } },
) {
  const jobId = (context.params.jobId || "").trim();
  if (!jobId || jobId.length > 100) {
    return NextResponse.json({ error: "Invalid job ID." }, { status: 400 });
  }
  return proxyJsonToScraper(`/api/naukri/applications/${encodeURIComponent(jobId)}`, {
    method: "DELETE",
  });
}
