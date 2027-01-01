import { NextResponse } from "next/server";
import { isValidJobId, proxyJsonToScraper } from "@/lib/linkedin-scraper";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function DELETE(
  _req: Request,
  context: { params: { appId: string } },
) {
  const { appId } = context.params;
  if (!isValidJobId(appId)) {
    return NextResponse.json({ error: "Invalid application ID." }, { status: 400 });
  }
  return proxyJsonToScraper(`/api/external/applications/${encodeURIComponent(appId)}`, {
    method: "DELETE",
  });
}
