import { NextResponse } from "next/server";
import { createOAuthClient, createState, getGoogleConfig } from "@/lib/google";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const config = getGoogleConfig();
  const oauth2 = createOAuthClient(config);
  const state = createState();
  const url = oauth2.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: true,
    scope: [
      "openid",
      "email",
      "profile",
      "https://www.googleapis.com/auth/gmail.send",
      "https://www.googleapis.com/auth/gmail.readonly",
    ],
    state,
  });

  const requestUrl = new URL(request.url);
  const redirectUrl = new URL(config.redirectUri);
  const secure = requestUrl.protocol === "https:";
  const response = NextResponse.redirect(url);
  response.cookies.set("gmail_oauth_state", state, {
    httpOnly: true,
    secure,
    sameSite: "lax",
    path: "/",
    maxAge: 600,
  });
  console.info("[oauth] authorization_started", {
    appHost: requestUrl.host,
    callbackHost: redirectUrl.host,
    callbackPath: redirectUrl.pathname,
    stateCookieSecure: secure,
  });
  return response;
}
