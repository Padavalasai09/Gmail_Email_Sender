import { NextRequest, NextResponse } from "next/server";
import { proxyJsonToScraper } from "@/lib/linkedin-scraper";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function PUT(
  request: NextRequest,
  context: { params: { role: string } },
) {
  const { role } = context.params;
  if (role !== "data-engineer" && role !== "sde1" && role !== "ai-ml") {
    return NextResponse.json({ error: "Invalid profile role." }, { status: 400 });
  }
  let body: string;
  try {
    body = JSON.stringify(await request.json());
  } catch {
    return NextResponse.json({ error: "Invalid request payload." }, { status: 400 });
  }
  return proxyJsonToScraper(`/api/workday/profiles/${encodeURIComponent(role)}`, {
    method: "PUT",
    body,
  });
}
