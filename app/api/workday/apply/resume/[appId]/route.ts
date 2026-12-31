import { NextRequest, NextResponse } from "next/server";
import { isValidJobId, proxyJsonToScraper } from "@/lib/linkedin-scraper";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  _request: NextRequest,
  context: { params: { appId: string } },
) {
  const { appId } = context.params;
  if (!isValidJobId(appId)) {
    return NextResponse.json({ error: "Invalid application ID." }, { status: 400 });
  }
  return proxyJsonToScraper(`/api/workday/apply/resume/${encodeURIComponent(appId)}`, {
    method: "POST",
  });
}
