import { NextRequest, NextResponse } from "next/server";
import { oauth2_v2 } from "googleapis/build/src/apis/oauth2";
import { createOAuthClient, getGoogleConfig } from "@/lib/google";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const code = request.nextUrl.searchParams.get("code");
  const state = request.nextUrl.searchParams.get("state");
  const error = request.nextUrl.searchParams.get("error");
  const expectedState = request.cookies.get("gmail_oauth_state")?.value;
  const callbackHost = request.nextUrl.host;
  const stateMatches = Boolean(state && expectedState && state === expectedState);

  console.info("[oauth] callback_received", {
    callbackHost,
    hasCode: Boolean(code),
    hasState: Boolean(state),
    hasStateCookie: Boolean(expectedState),
    stateMatches,
    providerError: error,
  });

  if (error) {
    console.warn("[oauth] provider_returned_error", { callbackHost, providerError: error });
    return NextResponse.redirect(new URL("/", request.url));
  }
  if (!code || !state || !expectedState || !stateMatches) {
    let reason = "state_mismatch";
    if (!code) reason = "missing_code";
    else if (!state) reason = "missing_state";
    else if (!expectedState) reason = "missing_state_cookie";
    console.warn("[oauth] callback_rejected", {
      callbackHost,
      reason,
      hasState: Boolean(state),
      hasStateCookie: Boolean(expectedState),
    });
    return NextResponse.redirect(new URL("/?error=invalid_oauth_state", request.url));
  }

  console.info("[oauth] state_validated", { callbackHost });
  const oauth2 = createOAuthClient();
  console.info("[oauth] token_exchange_started", { callbackHost });
  const { tokens } = await oauth2.getToken(code);
  oauth2.setCredentials(tokens);
  console.info("[oauth] token_exchange_completed", {
    hasAccessToken: Boolean(tokens.access_token),
    hasRefreshToken: Boolean(tokens.refresh_token),
  });

  console.info("[oauth] identity_lookup_started", { callbackHost });
  const oauth2Api = new oauth2_v2.Oauth2({ auth: oauth2 });
  const identity = await oauth2Api.userinfo.get();
  const email = identity.data.email;
  console.info("[oauth] identity_lookup_completed", { emailPresent: Boolean(email) });
  if (!email) {
    console.warn("[oauth] callback_rejected", { callbackHost, reason: "missing_email" });
    return NextResponse.redirect(new URL("/?error=missing_email", request.url));
  }

  const secure = request.nextUrl.protocol === "https:";
  const response = NextResponse.redirect(new URL("/", request.url));
  const session = Buffer.from(JSON.stringify({
    refresh_token: tokens.refresh_token,
    access_token: tokens.access_token,
    expiry_date: tokens.expiry_date,
    email,
  })).toString("base64");

  response.cookies.set("gmail_session", session, {
    httpOnly: true,
    secure,
    sameSite: secure ? "none" : "lax",
    path: "/",
    maxAge: 60 * 60 * 24 * 30,
  });
  response.cookies.delete("gmail_oauth_state");
  console.info("[oauth] session_cookie_set", { callbackHost });
  return response;
}
