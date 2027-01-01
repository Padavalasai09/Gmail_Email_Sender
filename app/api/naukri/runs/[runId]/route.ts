import { NextResponse } from "next/server";
import { isValidJobId, proxyJsonToScraper } from "@/lib/linkedin-scraper";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  _req: Request,
  context: { params: { runId: string } },
) {
  const { runId } = context.params;
  if (!isValidJobId(runId)) {
    return NextResponse.json({ error: "Invalid run ID." }, { status: 400 });
  }
  return proxyJsonToScraper(`/api/naukri/runs/${encodeURIComponent(runId)}`, { method: "GET" });
}

export async function DELETE(
  _req: Request,
  context: { params: { runId: string } },
) {
  const { runId } = context.params;
  if (!isValidJobId(runId)) {
    return NextResponse.json({ error: "Invalid run ID." }, { status: 400 });
  }
  return proxyJsonToScraper(`/api/naukri/runs/${encodeURIComponent(runId)}`, { method: "DELETE" });
}
