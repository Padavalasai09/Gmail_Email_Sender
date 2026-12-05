import { NextRequest, NextResponse } from "next/server";
import { gmail_v1 } from "googleapis/build/src/apis/gmail";
import { createOAuthClient } from "@/lib/google";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function POST(request: NextRequest) {
  const raw = request.cookies.get("gmail_session")?.value;
  if (!raw) {
    return NextResponse.json({ error: "Please connect your Gmail account." }, { status: 401 });
  }

  let session: { refresh_token?: string; access_token?: string; expiry_date?: number; email?: string };
  try {
    session = JSON.parse(Buffer.from(raw, "base64").toString("utf8"));
  } catch {
    return NextResponse.json({ error: "Your Gmail session is invalid. Please reconnect." }, { status: 401 });
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return NextResponse.json({ error: "The request body must be valid JSON." }, { status: 400 });
  }
  if (!isRecord(payload)) {
    return NextResponse.json({ error: "The request body must be a JSON object." }, { status: 400 });
  }

  const rawRecipients = Array.isArray(payload.recipients)
    ? payload.recipients
    : typeof payload.recipient === "string"
      ? payload.recipient.split(/[,\s;]+/)
      : [];
  const emailPattern = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;
  const recipients: string[] = [];
  for (const value of rawRecipients) {
    if (typeof value !== "string" || !emailPattern.test(value.trim())) {
      return NextResponse.json({ error: "Add one or more valid recipient email addresses." }, { status: 400 });
    }
    recipients.push(value.trim());
  }
  if (recipients.length === 0) {
    return NextResponse.json({ error: "Add one or more valid recipient email addresses." }, { status: 400 });
  }

  const subject = payload.subject;
  const body = payload.body;
  if (typeof subject !== "string" || !subject.trim() || /[\r\n]/.test(subject)) {
    return NextResponse.json({ error: "Add a subject on a single line." }, { status: 400 });
  }
  if (typeof body !== "string" || !body.trim()) {
    return NextResponse.json({ error: "Add a message before sending." }, { status: 400 });
  }

  try {
    const oauth2 = createOAuthClient();
    oauth2.setCredentials({
      refresh_token: session.refresh_token,
      access_token: session.access_token,
      expiry_date: session.expiry_date,
    });

    const gmail = new gmail_v1.Gmail({ auth: oauth2 });
    const message = [
      `To: ${recipients.join(", ")}`,
      `Subject: ${subject.trim()}`,
      "Content-Type: text/plain; charset=UTF-8",
      "",
      body,
    ].join("\r\n");
    const rawMessage = Buffer.from(message)
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");

    const result = await gmail.users.messages.send({
      userId: "me",
      requestBody: { raw: rawMessage },
    });
    return NextResponse.json({ id: result.data.id });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not send email.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
