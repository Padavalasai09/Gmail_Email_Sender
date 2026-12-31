import { NextRequest, NextResponse } from "next/server";
import { isValidJobId, proxyJsonToScraper } from "@/lib/linkedin-scraper";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function DELETE(
  _request: NextRequest,
  context: { params: { postKey: string } },
) {
  const { postKey } = context.params;
  if (!isValidJobId(postKey)) {
    return NextResponse.json({ error: "Invalid post key." }, { status: 400 });
  }
  return proxyJsonToScraper(`/api/posts/saved/${encodeURIComponent(postKey)}`, {
    method: "DELETE",
  });
}
