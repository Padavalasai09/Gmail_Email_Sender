import { NextRequest, NextResponse } from "next/server";
import { gmail_v1 } from "googleapis/build/src/apis/gmail";
import { createOAuthClient } from "@/lib/google";
import { getOutreachHistoryUrl, getSupabaseConfig, getSupabaseHeaders } from "@/lib/supabase-rest";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type SentRecord = {
  gmail_thread_id: string;
  recipient_email: string;
  role: "sde1" | "data-engineer";
  subject: string;
  sent_at: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function classifyReply(text: string) {
  if (/\b(referr?al|refer(?:red|ring)? you|send(?:ing)? (?:your )?resume)\b/i.test(text)) {
    return "Referral";
  }
  if (/\b(not hiring|no openings|not available|unable to|declin(?:e|ed)|reject(?:ed)?)\b/i.test(text)) {
    return "Not a fit";
  }
  if (/\b(interested|schedule|available|interview|let'?s talk|happy to|share your resume)\b/i.test(text)) {
    return "Positive";
  }
  return "Needs review";
}

export async function GET(request: NextRequest) {
  const rawSession = request.cookies.get("gmail_session")?.value;
  if (!rawSession) {
    return NextResponse.json({ error: "Connect Gmail to view outreach replies." }, { status: 401 });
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

  const supabase = getSupabaseConfig();
  if (!supabase) {
    return NextResponse.json(
      { error: "Send history is not configured. Add SUPABASE_URL and SUPABASE_SECRET_KEY to the server environment." },
      { status: 503 },
    );
  }
  const historyUrl = getOutreachHistoryUrl(supabase, session.email.trim().toLowerCase());
  historyUrl.searchParams.set("select", "gmail_thread_id,recipient_email,role,subject,sent_at");
  historyUrl.searchParams.set("order", "sent_at.desc");
  historyUrl.searchParams.set("limit", "50");

  let historyResponse: Response;
  try {
    historyResponse = await fetch(historyUrl, {
      headers: getSupabaseHeaders(supabase),
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return NextResponse.json({ error: "Could not reach the send-history database." }, { status: 502 });
  }
  if (!historyResponse.ok) {
    console.error("[gmail-insights] history_lookup_failed", { status: historyResponse.status });
    if (historyResponse.status === 404) {
      return NextResponse.json(
        { error: "Supabase is missing the outreach tables. Run supabase/outreach_features.sql in the Supabase SQL Editor, then try again." },
        { status: 503 },
      );
    }
    return NextResponse.json({ error: "Could not read send history. Verify the outreach SQL setup." }, { status: 502 });
  }

  let rows: unknown;
  try {
    rows = await historyResponse.json();
  } catch {
    return NextResponse.json({ error: "The send-history database returned unreadable data." }, { status: 502 });
  }
  if (!Array.isArray(rows)) {
    return NextResponse.json({ error: "The send-history database returned an unexpected response." }, { status: 502 });
  }

  const records = rows.filter((row): row is SentRecord =>
    isRecord(row)
    && typeof row.gmail_thread_id === "string"
    && typeof row.recipient_email === "string"
    && (row.role === "sde1" || row.role === "data-engineer")
    && typeof row.subject === "string"
    && typeof row.sent_at === "string",
  );
  const latestByThread = new Map<string, SentRecord>();
  for (const record of records) {
    if (!latestByThread.has(record.gmail_thread_id)) latestByThread.set(record.gmail_thread_id, record);
  }

  const oauth2 = createOAuthClient();
  oauth2.setCredentials({
    access_token: typeof session.access_token === "string" ? session.access_token : undefined,
    refresh_token: typeof session.refresh_token === "string" ? session.refresh_token : undefined,
    expiry_date: typeof session.expiry_date === "number" ? session.expiry_date : undefined,
  });
  const gmail = new gmail_v1.Gmail({ auth: oauth2 });
  const accountEmail = session.email.toLowerCase();
  const threads = Array.from(latestByThread.values()).slice(0, 50);

  try {
    const insights = await Promise.all(threads.map(async (record) => {
      const thread = await gmail.users.threads.get({
        userId: "me",
        id: record.gmail_thread_id,
        format: "full",
      });
      const sentAt = Date.parse(record.sent_at);
      const replies = (thread.data.messages ?? [])
        .filter((message) => {
          const sender = message.payload?.headers?.find((header) => header.name?.toLowerCase() === "from")?.value ?? "";
          const messageDate = Number(message.internalDate);
          return sender.toLowerCase().indexOf(accountEmail) === -1
            && Number.isFinite(messageDate)
            && messageDate > sentAt;
        })
        .sort((left, right) => Number(right.internalDate) - Number(left.internalDate));
      const reply = replies[0];
      const latestMessage = [...(thread.data.messages ?? [])].sort(
        (left, right) => Number(right.internalDate) - Number(left.internalDate),
      )[0];
      const latestSender = latestMessage
        ? latestMessage.payload?.headers?.find((header) => header.name?.toLowerCase() === "from")?.value ?? ""
        : "";
      const sender = reply?.payload?.headers?.find((header) => header.name?.toLowerCase() === "from")?.value ?? "";
      const replyDate = reply?.internalDate ? new Date(Number(reply.internalDate)).toISOString() : null;
      const snippet = reply?.snippet?.trim() ?? "";

      return {
        threadId: record.gmail_thread_id,
        recipient: record.recipient_email,
        role: record.role,
        subject: record.subject,
        sentAt: record.sent_at,
        replied: Boolean(reply),
        canReply: Boolean(reply && latestSender && latestSender.toLowerCase().indexOf(accountEmail) === -1),
        replyFrom: reply ? sender : null,
        replyAt: replyDate,
        replySnippet: reply ? snippet : null,
        replyStatus: reply ? classifyReply(`${sender} ${snippet}`) : null,
      };
    }));

    return NextResponse.json({ insights });
  } catch (error) {
    const status = isRecord(error) && typeof error.code === "number" ? error.code : null;
    console.error("[gmail-insights] thread_read_failed", { status });
    return NextResponse.json(
      {
        error: status === 403
          ? "Gmail read access is not enabled yet. Reconnect Gmail and approve the read-only permission."
          : "Could not read Gmail outreach threads. Please reconnect and try again.",
      },
      { status: status === 403 ? 403 : 502 },
    );
  }
}
