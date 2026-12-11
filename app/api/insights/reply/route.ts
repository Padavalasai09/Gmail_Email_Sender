import { NextRequest, NextResponse } from "next/server";
import { gmail_v1 } from "googleapis/build/src/apis/gmail";
import { createOAuthClient } from "@/lib/google";
import { getOutreachHistoryUrl, getSupabaseConfig, getSupabaseHeaders } from "@/lib/supabase-rest";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const EMAIL_PATTERN = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getHeader(message: gmail_v1.Schema$Message, name: string) {
  return message.payload?.headers?.find((header) => header.name?.toLowerCase() === name.toLowerCase())?.value ?? "";
}

function getErrorCode(error: unknown) {
  return isRecord(error) && typeof error.code === "number" ? error.code : null;
}

export async function POST(request: NextRequest) {
  const rawSession = request.cookies.get("gmail_session")?.value;
  if (!rawSession) {
    return NextResponse.json({ error: "Connect Gmail to reply to messages." }, { status: 401 });
  }

  let session: unknown;
  try {
    session = JSON.parse(Buffer.from(rawSession, "base64").toString("utf8"));
  } catch {
    return NextResponse.json({ error: "Your Gmail session is invalid. Please reconnect." }, { status: 401 });
  }
  if (!isRecord(session) || typeof session.email !== "string") {
    return NextResponse.json({ error: "Your Gmail session is invalid. Please reconnect." }, { status: 401 });
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return NextResponse.json({ error: "The reply request is invalid." }, { status: 400 });
  }
  if (!isRecord(payload) || typeof payload.threadId !== "string" || typeof payload.body !== "string") {
    return NextResponse.json({ error: "Choose a conversation and enter a reply." }, { status: 400 });
  }
  const threadId = payload.threadId.trim();
  const body = payload.body.trim();
  if (!threadId || threadId.length > 300 || !body || body.length > 10_000) {
    return NextResponse.json({ error: "Reply text must be between 1 and 10,000 characters." }, { status: 400 });
  }

  const supabase = getSupabaseConfig();
  if (!supabase) {
    return NextResponse.json(
      { error: "Send history is not configured. Add SUPABASE_URL and SUPABASE_SECRET_KEY to the server environment." },
      { status: 503 },
    );
  }
  const historyUrl = getOutreachHistoryUrl(supabase, session.email.trim().toLowerCase());
  historyUrl.searchParams.set("gmail_thread_id", `eq.${threadId}`);
  historyUrl.searchParams.set("select", "gmail_thread_id");
  historyUrl.searchParams.set("limit", "1");

  let historyResponse: Response;
  try {
    historyResponse = await fetch(historyUrl, {
      headers: getSupabaseHeaders(supabase),
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return NextResponse.json({ error: "Could not verify this conversation in send history." }, { status: 502 });
  }
  if (historyResponse.status === 404) {
    return NextResponse.json(
      { error: "Supabase is missing the outreach tables. Run supabase/outreach_features.sql in the Supabase SQL Editor." },
      { status: 503 },
    );
  }
  if (!historyResponse.ok) {
    console.error("[gmail-insights] reply_history_lookup_failed", { status: historyResponse.status });
    return NextResponse.json({ error: "Could not verify this conversation in send history." }, { status: 502 });
  }

  let historyRows: unknown;
  try {
    historyRows = await historyResponse.json();
  } catch {
    return NextResponse.json({ error: "The send-history database returned unreadable data." }, { status: 502 });
  }
  if (!Array.isArray(historyRows)) {
    return NextResponse.json({ error: "The send-history database returned an unexpected response." }, { status: 502 });
  }
  if (historyRows.length === 0) {
    return NextResponse.json({ error: "This conversation was not sent from this app." }, { status: 404 });
  }

  const oauth2 = createOAuthClient();
  oauth2.setCredentials({
    access_token: typeof session.access_token === "string" ? session.access_token : undefined,
    refresh_token: typeof session.refresh_token === "string" ? session.refresh_token : undefined,
    expiry_date: typeof session.expiry_date === "number" ? session.expiry_date : undefined,
  });
  const gmail = new gmail_v1.Gmail({ auth: oauth2 });
  const accountEmail = session.email.toLowerCase();

  try {
    const thread = await gmail.users.threads.get({ userId: "me", id: threadId, format: "full" });
    const messages = [...(thread.data.messages ?? [])].sort(
      (left, right) => Number(right.internalDate) - Number(left.internalDate),
    );
    const latestMessage = messages[0];
    if (!latestMessage) {
      return NextResponse.json({ error: "This conversation has no messages to reply to." }, { status: 409 });
    }

    const from = getHeader(latestMessage, "From");
    if (from.toLowerCase().includes(accountEmail)) {
      return NextResponse.json({ error: "There is no new reply from the other person in this conversation." }, { status: 409 });
    }
    const recipient = from.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i)?.[0];
    if (!recipient || !EMAIL_PATTERN.test(recipient)) {
      return NextResponse.json({ error: "Could not determine the reply address from the latest message." }, { status: 422 });
    }

    const messageId = getHeader(latestMessage, "Message-ID").replace(/[\r\n]/g, "").trim();
    if (!messageId) {
      return NextResponse.json({ error: "Gmail did not provide a message identifier for this reply." }, { status: 502 });
    }
    const existingReferences = getHeader(latestMessage, "References").replace(/[\r\n]/g, " ").trim();
    const references = [existingReferences, messageId].filter(Boolean).join(" ");
    const subject = getHeader(latestMessage, "Subject").replace(/[\r\n]/g, " ").trim();
    const replySubject = /^re\s*:/i.test(subject) ? subject : `Re: ${subject}`;
    const raw = Buffer.from([
      `To: ${recipient}`,
      `Subject: ${replySubject}`,
      `In-Reply-To: ${messageId}`,
      `References: ${references}`,
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=UTF-8",
      "Content-Transfer-Encoding: 8bit",
      "",
      body,
    ].join("\r\n"), "utf8")
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");

    await gmail.users.messages.send({
      userId: "me",
      requestBody: { raw, threadId },
    });
    return NextResponse.json({ sent: true });
  } catch (error) {
    const status = getErrorCode(error);
    console.error("[gmail-insights] reply_send_failed", { status });
    return NextResponse.json(
      {
        error: status === 403
          ? "Gmail could not send this reply. Reconnect Gmail and approve sending access."
          : "Could not send this Gmail reply. Please try again.",
      },
      { status: status === 403 ? 403 : 502 },
    );
  }
}
