import { NextRequest, NextResponse } from "next/server";
import { getGoogleAccountEmail } from "@/lib/google-session";
import { isOwnerEmail } from "@/lib/owner-access";

export async function requireOwner(
  request: NextRequest,
): Promise<{ email: string } | { response: NextResponse }> {
  const account = await getGoogleAccountEmail(request);
  if ("response" in account) return account;
  if (!isOwnerEmail(account.email)) {
    return {
      response: NextResponse.json({ error: "Owner access required." }, { status: 403 }),
    };
  }
  return { email: account.email };
}
