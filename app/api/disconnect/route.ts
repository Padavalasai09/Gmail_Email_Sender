import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

export async function POST() {
  const response = NextResponse.json({ ok: true });
  response.cookies.delete("gmail_session");
  response.cookies.delete("gmail_oauth_state");
  return response;
}
