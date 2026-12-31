import { NextRequest, NextResponse } from "next/server";
import { isValidJobId, proxyJsonToScraper } from "@/lib/linkedin-scraper";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  _request: NextRequest,
  context: { params: { appId: string } },
) {
  const { appId } = context.params;
  if (!isValidJobId(appId)) {
    return NextResponse.json({ error: "Invalid application ID." }, { status: 400 });
  }
  return proxyJsonToScraper(`/api/workday/applications/${encodeURIComponent(appId)}`);
}

export async function PATCH(
  request: NextRequest,
  context: { params: { appId: string } },
) {
  const { appId } = context.params;
  if (!isValidJobId(appId)) {
    return NextResponse.json({ error: "Invalid application ID." }, { status: 400 });
  }
  let body: string;
  try {
    body = JSON.stringify(await request.json());
  } catch {
    return NextResponse.json({ error: "Invalid request payload." }, { status: 400 });
  }
  return proxyJsonToScraper(`/api/workday/applications/${encodeURIComponent(appId)}`, {
    method: "PATCH",
    body,
  });
}

export async function DELETE(
  _request: NextRequest,
  context: { params: { appId: string } },
) {
  const { appId } = context.params;
  if (!isValidJobId(appId)) {
    return NextResponse.json({ error: "Invalid application ID." }, { status: 400 });
  }
  return proxyJsonToScraper(`/api/workday/applications/${encodeURIComponent(appId)}`, {
    method: "DELETE",
  });
}
