import { NextRequest, NextResponse } from "next/server";
import { gmail_v1 } from "googleapis/build/src/apis/gmail";
import { createOAuthClient } from "@/lib/google";
import type { OutreachRole } from "@/lib/outreach";
import {
  getOutreachHistoryUrl,
  getPositiveRepliesTableUrl,
  getSupabaseConfig,
  getSupabaseHeaders,
} from "@/lib/supabase-rest";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type SentRecord = {
  gmail_thread_id: string;
  recipient_email: string;
  role: OutreachRole;
  subject: string;
  sent_at: string;
};

type PositiveReplyRecord = {
  user_email: string;
  gmail_message_id: string;
  gmail_thread_id: string;
  reply_from_email: string;
  recipient_email: string;
  role: OutreachRole;
  reply_at: string;
  sent_at: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getMessageHeader(message: gmail_v1.Schema$Message, name: string) {
  return message.payload?.headers?.find((header) => header.name?.toLowerCase() === name.toLowerCase())?.value ?? "";
}

function getEmailAddress(value: string) {
  return value.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i)?.[0].toLowerCase() ?? null;
}

function isAutomatedMessage(message: gmail_v1.Schema$Message) {
  const headers = message.payload?.headers ?? [];
  const values = (name: string) => headers
    .filter((header) => header.name?.toLowerCase() === name)
    .map((header) => header.value?.trim().toLowerCase() ?? "");
  const autoSubmitted = values("auto-submitted");
  if (autoSubmitted.some((value) => value !== "" && value !== "no")) return true;
  if (values("precedence").some((value) => /\b(bulk|list|junk)\b/.test(value))) return true;
  if (["x-autoreply", "x-autorespond"].some((name) => values(name).some(Boolean))) return true;
  if (values("x-auto-response-suppress").some((value) => /\b(all|oof|autoreply)\b/.test(value))) return true;

  const senderEmail = getEmailAddress(getMessageHeader(message, "from"));
  const senderName = senderEmail?.split("@")[0] ?? "";
  if (/^(?:no[-_.]?reply|do[-_.]?not[-_.]?reply|mailer[-_.]?daemon|postmaster|automated?)(?:$|[+._-])/.test(senderName)) {
    return true;
  }

  const subject = getMessageHeader(message, "subject");
  const text = `${subject} ${message.snippet ?? ""}`;
  return /\b(?:automatic reply|auto(?:matic)? response|out of (?:the )?office|delivery status notification|undeliverable|message not delivered)\b/i.test(text);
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

async function withGmailRateLimitRetry<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      const { status, reason } = getGoogleApiFailure(error);
      const retryable = status === 429
        || status === 500
        || status === 503
        || reason === "rateLimitExceeded"
        || reason === "userRateLimitExceeded"
        || reason === "backendError";
      if (!retryable || attempt >= 5) throw error;
      const backoffMs = Math.min(30_000, 1_000 * (2 ** attempt));
      await new Promise((resolve) => setTimeout(resolve, backoffMs + Math.floor(Math.random() * 250)));
    }
  }
}

function getGoogleApiFailure(error: unknown) {
  const errorRecord = isRecord(error) ? error : null;
  const response = errorRecord && isRecord(errorRecord.response) ? errorRecord.response : null;
  const data = response && isRecord(response.data) ? response.data : null;
  const googleError = data && isRecord(data.error) ? data.error : data;
  const details = googleError && Array.isArray(googleError.errors)
    ? googleError.errors.find(isRecord)
    : null;
  const statusValue = response?.status ?? errorRecord?.status ?? errorRecord?.code;
  const status = typeof statusValue === "number"
    ? statusValue
    : typeof statusValue === "string" && /^\d+$/.test(statusValue)
      ? Number(statusValue)
      : null;
  const reason = details && typeof details.reason === "string"
    ? details.reason
    : googleError && typeof googleError.status === "string"
      ? googleError.status
      : null;
  return { status, reason };
}

function getGmailReadError(reason: string | null, status: number | null) {
  if (status === 429 || reason === "rateLimitExceeded" || reason === "userRateLimitExceeded") {
    return "Gmail continued rate-limiting thread checks after several retries. Wait a minute before refreshing. If it happens repeatedly, check Gmail API quota and usage in Google Cloud Console.";
  }
  if (reason === "dailyLimitExceeded" || reason === "quotaExceeded") {
    return "The Gmail API project has reached its daily quota. Check quota usage in Google Cloud Console and retry after the quota resets.";
  }
  if (reason === "insufficientPermissions") {
    return "Google says this Gmail session lacks read permission. In your Google Account, remove Smart Mail's access under Security > Third-party apps, then reconnect and approve Gmail read access.";
  }
  if (reason === "accessNotConfigured" || reason === "SERVICE_DISABLED") {
    return "The Gmail API is disabled for the Google Cloud project used by this app. Enable Gmail API under APIs & Services, then reconnect Gmail.";
  }
  if (reason === "domainPolicy") {
    return "Your Google Workspace administrator is blocking Gmail read access for this app. Ask the administrator to allow the Gmail read-only scope.";
  }
  return `Google returned a Gmail access error${reason ? ` (${reason})` : ""}. The app requests gmail.readonly; check that the Gmail API is enabled and that your account or Workspace policy allows this scope.`;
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
    && (row.role === "sde1" || row.role === "data-engineer" || row.role === "ai-ml")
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
    const replyThreadIds = new Set<string>();
    if (threads.length > 0) {
      const earliestSentAt = Math.min(...threads.map((record) => Date.parse(record.sent_at)).filter(Number.isFinite));
      const afterDate = new Date(earliestSentAt - 24 * 60 * 60 * 1_000);
      const after = `${afterDate.getUTCFullYear()}/${String(afterDate.getUTCMonth() + 1).padStart(2, "0")}/${String(afterDate.getUTCDate()).padStart(2, "0")}`;
      const trackedThreadIds = new Set(threads.map((record) => record.gmail_thread_id));
      let pageToken: string | undefined;

      for (let page = 0; page < 5; page += 1) {
        const response = await withGmailRateLimitRetry(() => gmail.users.threads.list({
          userId: "me",
          q: `after:${after} -from:${accountEmail}`,
          maxResults: 100,
          pageToken,
        }));
        for (const candidate of response.data.threads ?? []) {
          if (candidate.id && trackedThreadIds.has(candidate.id)) replyThreadIds.add(candidate.id);
        }
        if (replyThreadIds.size === trackedThreadIds.size || !response.data.nextPageToken) break;
        pageToken = response.data.nextPageToken;
      }
    }

    const replyRecords = threads.filter((record) => replyThreadIds.has(record.gmail_thread_id));
    const results = [];
    for (const record of replyRecords) {
      const thread = await withGmailRateLimitRetry(() => gmail.users.threads.get({
        userId: "me",
        id: record.gmail_thread_id,
        format: "full",
      }));
      const sentAt = Date.parse(record.sent_at);
      const messages = thread.data.messages ?? [];
      const replies = messages
        .filter((message) => {
          const sender = getMessageHeader(message, "from");
          const senderEmail = getEmailAddress(sender);
          const messageDate = Number(message.internalDate);
          return senderEmail !== null
            && senderEmail !== accountEmail
            && Number.isFinite(messageDate)
            && messageDate > sentAt
            && !isAutomatedMessage(message);
        })
        .sort((left, right) => Number(right.internalDate) - Number(left.internalDate));
      const reply = replies[0];
      const latestMessage = [...messages].sort(
        (left, right) => Number(right.internalDate) - Number(left.internalDate),
      )[0];
      const sender = reply ? getMessageHeader(reply, "from") : "";
      const replyDate = reply?.internalDate ? new Date(Number(reply.internalDate)).toISOString() : null;
      const snippet = reply?.snippet?.trim() ?? "";
      const positiveReplies: PositiveReplyRecord[] = replies.flatMap((message) => {
        const messageId = message.id;
        const replyFrom = getEmailAddress(getMessageHeader(message, "from"));
        const replyAt = message.internalDate ? new Date(Number(message.internalDate)).toISOString() : null;
        if (
          !messageId
          || !replyFrom
          || !replyAt
          || classifyReply(`${getMessageHeader(message, "from")} ${message.snippet ?? ""}`) !== "Positive"
        ) {
          return [];
        }
        return [{
          user_email: accountEmail,
          gmail_message_id: messageId,
          gmail_thread_id: record.gmail_thread_id,
          reply_from_email: replyFrom,
          recipient_email: record.recipient_email,
          role: record.role,
          reply_at: replyAt,
          sent_at: record.sent_at,
        }];
      });

      results.push({
        insight: {
          threadId: record.gmail_thread_id,
          recipient: record.recipient_email,
          role: record.role,
          subject: record.subject,
          sentAt: record.sent_at,
          replied: Boolean(reply),
          canReply: Boolean(reply && latestMessage === reply),
          replyFrom: reply ? sender : null,
          replyAt: replyDate,
          replySnippet: reply ? snippet : null,
          replyStatus: reply ? classifyReply(`${sender} ${snippet}`) : null,
        },
        positiveReplies,
      });
    }
    const resultsByThread = new Map(results.map((result) => [result.insight.threadId, result]));
    const insights = threads.map((record) => resultsByThread.get(record.gmail_thread_id)?.insight ?? {
      threadId: record.gmail_thread_id,
      recipient: record.recipient_email,
      role: record.role,
      subject: record.subject,
      sentAt: record.sent_at,
      replied: false,
      canReply: false,
      replyFrom: null,
      replyAt: null,
      replySnippet: null,
      replyStatus: null,
    });

    const positiveReplies = results.flatMap((result) => result.positiveReplies);
    let storageWarning: string | null = null;
    if (positiveReplies.length > 0) {
      const positiveRepliesUrl = getPositiveRepliesTableUrl(supabase);
      positiveRepliesUrl.searchParams.set("on_conflict", "user_email,gmail_message_id");
      try {
        const saveResponse = await fetch(positiveRepliesUrl, {
          method: "POST",
          headers: getSupabaseHeaders(supabase, {
            "Content-Type": "application/json",
            Prefer: "resolution=merge-duplicates,return=minimal",
          }),
          body: JSON.stringify(positiveReplies),
          cache: "no-store",
          signal: AbortSignal.timeout(10_000),
        });
        if (!saveResponse.ok) {
          console.error("[gmail-insights] positive_reply_store_failed", { status: saveResponse.status });
          storageWarning = "Positive replies were found but could not be saved. Run the updated supabase/outreach_features.sql in Supabase, then refresh.";
        }
      } catch {
        storageWarning = "Positive replies were found but could not be saved because the database could not be reached. Check the Supabase connection, then refresh.";
      }
    }

    return NextResponse.json({ insights, storageWarning });
  } catch (error) {
    const { status, reason } = getGoogleApiFailure(error);
    console.error("[gmail-insights] thread_read_failed", { status, reason });
    const isRateLimited = status === 429
      || reason === "rateLimitExceeded"
      || reason === "userRateLimitExceeded";
    return NextResponse.json(
      {
        error: status === 403
          ? getGmailReadError(reason, status)
          : isRateLimited
            ? getGmailReadError(reason, status)
          : "Could not read Gmail outreach threads. Please reconnect and try again.",
      },
      { status: status === 403 && !isRateLimited ? 403 : isRateLimited ? 429 : 502 },
    );
  }
}
