import { NextRequest, NextResponse } from "next/server";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const raw = request.cookies.get("gmail_session")?.value;
  if (!raw) {
    return NextResponse.json({ connected: false, email: null });
  }

  try {
    const session = JSON.parse(Buffer.from(raw, "base64").toString("utf8"));
    return NextResponse.json({ connected: Boolean(session.refresh_token || session.access_token), email: session.email || null });
  } catch {
    return NextResponse.json({ connected: false, email: null });
  }
}
