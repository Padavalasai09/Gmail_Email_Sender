import { NextRequest, NextResponse } from "next/server";
import { oauth2_v2 } from "googleapis/build/src/apis/oauth2";
import { createOAuthClient } from "@/lib/google";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function getGoogleAccountEmail(request: NextRequest): Promise<{ email: string } | { response: NextResponse }> {
  const rawSession = request.cookies.get("gmail_session")?.value;
  if (!rawSession) {
    return { response: NextResponse.json({ error: "Connect Gmail before searching." }, { status: 401 }) };
  }

  let session: unknown;
  try {
    session = JSON.parse(Buffer.from(rawSession, "base64").toString("utf8"));
  } catch {
    return { response: NextResponse.json({ error: "Your Gmail session is invalid. Please reconnect." }, { status: 401 }) };
  }
  if (!isRecord(session)) {
    return { response: NextResponse.json({ error: "Your Gmail session is invalid. Please reconnect." }, { status: 401 }) };
  }

  const accessToken = typeof session.access_token === "string" ? session.access_token : undefined;
  const refreshToken = typeof session.refresh_token === "string" ? session.refresh_token : undefined;
  if (!accessToken && !refreshToken) {
    return { response: NextResponse.json({ error: "Connect Gmail before searching." }, { status: 401 }) };
  }

  try {
    const oauth2 = createOAuthClient();
    oauth2.setCredentials({
      access_token: accessToken,
      refresh_token: refreshToken,
      expiry_date: typeof session.expiry_date === "number" ? session.expiry_date : undefined,
    });
    const identity = await new oauth2_v2.Oauth2({ auth: oauth2 }).userinfo.get();
    const email = identity.data.email?.trim().toLowerCase();
    if (email) return { email };
  } catch {
    return {
      response: NextResponse.json({ error: "Could not verify your Gmail session. Please reconnect and try again." }, { status: 401 }),
    };
  }

  return {
    response: NextResponse.json({ error: "Google did not return an account email. Please reconnect Gmail." }, { status: 401 }),
  };
}
