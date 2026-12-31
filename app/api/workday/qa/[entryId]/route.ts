import { NextRequest, NextResponse } from "next/server";
import { proxyJsonToScraper } from "@/lib/linkedin-scraper";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function DELETE(
  _request: NextRequest,
  context: { params: { entryId: string } },
) {
  const { entryId } = context.params;
  if (!/^\d+$/.test(entryId)) {
    return NextResponse.json({ error: "Invalid entry ID." }, { status: 400 });
  }
  return proxyJsonToScraper(`/api/workday/qa/${encodeURIComponent(entryId)}`, {
    method: "DELETE",
  });
}
