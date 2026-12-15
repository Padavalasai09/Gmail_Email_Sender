import { randomBytes } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { gmail_v1 } from "googleapis/build/src/apis/gmail";
import { getAttachmentMimeType, MAX_ATTACHMENT_BYTES } from "@/lib/attachments";
import { createOAuthClient } from "@/lib/google";
import { encodeMimeHeader } from "@/lib/mime-headers";
import {
  getOutreachContactsUrl,
  getOutreachContactsTableUrl,
  getOutreachHistoryUrl,
  getOutreachTableUrl,
  getSupabaseConfig,
  getSupabaseHeaders,
} from "@/lib/supabase-rest";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getSafeFilename(name: string) {
  const basename = name.replace(/\\/g, "/").split("/").pop() ?? "";
  return basename.replace(/[\r\n"]/g, "_").replace(/[^\x20-\x7E]/g, "_") || "attachment";
}

function wrapBase64(value: string) {
  return value.match(/.{1,76}/g)?.join("\r\n") ?? "";
}

export async function POST(request: NextRequest) {
  const raw = request.cookies.get("gmail_session")?.value;
  if (!raw) {
    return NextResponse.json({ error: "Please connect your Gmail account." }, { status: 401 });
  }

  let session: { refresh_token?: string; access_token?: string; expiry_date?: number; email?: string };
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, "base64").toString("utf8"));
    if (!isRecord(parsed)) {
      return NextResponse.json({ error: "Your Gmail session is invalid. Please reconnect." }, { status: 401 });
    }
    session = {
      refresh_token: typeof parsed.refresh_token === "string" ? parsed.refresh_token : undefined,
      access_token: typeof parsed.access_token === "string" ? parsed.access_token : undefined,
      expiry_date: typeof parsed.expiry_date === "number" ? parsed.expiry_date : undefined,
      email: typeof parsed.email === "string" ? parsed.email : undefined,
    };
  } catch {
    return NextResponse.json({ error: "Your Gmail session is invalid. Please reconnect." }, { status: 401 });
  }

  let payload: unknown;
  let uploadedFiles: File[] = [];
  try {
    if (request.headers.get("content-type")?.includes("multipart/form-data")) {
      const formData = await request.formData();
      const recipientField = formData.get("recipients");
      const formRecipients = typeof recipientField === "string" ? JSON.parse(recipientField) : undefined;
      payload = {
        recipients: formRecipients,
        role: formData.get("role"),
        resumeRole: formData.get("resumeRole"),
        allowPreviouslySent: formData.get("allowPreviouslySent") === "true",
        subject: formData.get("subject"),
        body: formData.get("body"),
      };

      const fileFields = formData.getAll("attachments");
      if (fileFields.some((value) => !(value instanceof File))) {
        return NextResponse.json({ error: "Invalid attachment upload." }, { status: 400 });
      }
      uploadedFiles = fileFields.filter((value): value is File => value instanceof File && value.name.length > 0);
    } else {
      payload = await request.json();
    }
  } catch {
    return NextResponse.json({ error: "The request body is invalid." }, { status: 400 });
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

  const role = payload.role;
  if (role !== "sde1" && role !== "data-engineer" && role !== "ai-ml") {
    return NextResponse.json({ error: "Choose an outreach role before sending." }, { status: 400 });
  }
  if (payload.resumeRole !== undefined && payload.resumeRole !== null && payload.resumeRole !== role) {
    return NextResponse.json({ error: "The selected resume role must match the outreach role." }, { status: 400 });
  }
  if (payload.allowPreviouslySent !== undefined && typeof payload.allowPreviouslySent !== "boolean") {
    return NextResponse.json({ error: "Invalid previously contacted recipient option." }, { status: 400 });
  }
  const allowPreviouslySent = payload.allowPreviouslySent === true;
  const email = typeof session.email === "string" ? session.email.trim().toLowerCase() : "";
  if (!email) {
    return NextResponse.json({ error: "Your Gmail session is missing an account. Please reconnect." }, { status: 401 });
  }
  const supabase = getSupabaseConfig();
  if (!supabase) {
    return NextResponse.json(
      { error: "Send history is not configured. Add SUPABASE_URL and SUPABASE_SECRET_KEY to the server environment." },
      { status: 503 },
    );
  }

  const historyUrl = getOutreachContactsUrl(supabase, email);
  historyUrl.searchParams.set("select", "recipient_email");
  const recipientKeys = Array.from(new Set(recipients.map((recipient) => recipient.toLowerCase())));
  historyUrl.searchParams.set(
    "recipient_email",
    `in.(${recipientKeys.map((recipient) => `"${recipient.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`).join(",")})`,
  );
  let historyResponse: Response;
  try {
    historyResponse = await fetch(historyUrl, {
      headers: getSupabaseHeaders(supabase),
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return NextResponse.json({ error: "Could not check previous sends. Please try again." }, { status: 502 });
  }
  if (!historyResponse.ok) {
    console.error("[outreach-history] lookup_failed", { status: historyResponse.status });
    if (historyResponse.status === 404) {
      return NextResponse.json(
        { error: "Supabase is missing the outreach tables. Run supabase/outreach_features.sql in the Supabase SQL Editor, then try again." },
        { status: 503 },
      );
    }
    return NextResponse.json({ error: "Could not read send history. Verify the outreach SQL setup." }, { status: 502 });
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
  const alreadySent = Array.from(new Set(
    historyRows.flatMap((row) =>
      isRecord(row) && typeof row.recipient_email === "string" ? [row.recipient_email.toLowerCase()] : [],
    ),
  ));
  if (alreadySent.length > 0 && !allowPreviouslySent) {
    return NextResponse.json({ alreadySent }, { status: 409 });
  }

  const subject = payload.subject;
  const body = payload.body;
  if (typeof subject !== "string" || !subject.trim() || /[\r\n]/.test(subject)) {
    return NextResponse.json({ error: "Add a subject on a single line." }, { status: 400 });
  }
  if (typeof body !== "string" || !body.trim()) {
    return NextResponse.json({ error: "Add a message before sending." }, { status: 400 });
  }
  if (/\{\{(?:job_title|company_name|job_id|job_url)\}\}/.test(body)) {
    return NextResponse.json({ error: "Replace all job-template placeholders before sending." }, { status: 400 });
  }

  const totalAttachmentBytes = uploadedFiles.reduce((total, file) => total + file.size, 0);
  if (totalAttachmentBytes > MAX_ATTACHMENT_BYTES) {
    return NextResponse.json({ error: "Attachments must total 4 MB or less." }, { status: 413 });
  }

  const attachments = [];
  for (const file of uploadedFiles) {
    const mimeType = getAttachmentMimeType(file.name);
    if (!mimeType) {
      return NextResponse.json({ error: "Use PDF, DOC, DOCX, RTF, or TXT files for attachments." }, { status: 400 });
    }
    attachments.push({ file, mimeType, filename: getSafeFilename(file.name) });
  }

  if (typeof payload.resumeRole === "string" && payload.resumeRole === role) {
    const resumeUrl = new URL(`${supabase.url}/rest/v1/outreach_resumes`);
    resumeUrl.searchParams.set("user_email", `eq.${email}`);
    resumeUrl.searchParams.set("role", `eq.${role}`);
    resumeUrl.searchParams.set("select", "storage_path,file_name,mime_type");
    let resumeLookup: Response;
    try {
      resumeLookup = await fetch(resumeUrl, {
        headers: getSupabaseHeaders(supabase),
        cache: "no-store",
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      return NextResponse.json({ error: "Could not load the matching resume." }, { status: 502 });
    }
    if (!resumeLookup.ok) {
      console.error("[resume] metadata_lookup_failed", { status: resumeLookup.status });
      return NextResponse.json({ error: "Could not load the matching resume. Verify the resume storage setup." }, { status: 502 });
    }

    let resumeRows: unknown;
    try { resumeRows = await resumeLookup.json(); } catch {
      return NextResponse.json({ error: "Resume storage returned unreadable metadata." }, { status: 502 });
    }
    const resumeRecord = Array.isArray(resumeRows) ? resumeRows[0] : null;
    if (!isRecord(resumeRecord)
      || typeof resumeRecord.storage_path !== "string"
      || typeof resumeRecord.file_name !== "string") {
      return NextResponse.json({ error: "No saved resume was found for the selected outreach role." }, { status: 422 });
    }

    const storagePath = resumeRecord.storage_path;
    const fileName = resumeRecord.file_name;
    const objectUrl = new URL(
      `${supabase.url}/storage/v1/object/outreach-resumes/${encodeURIComponent(storagePath).replace(/%2F/g, "/")}`,
    );
    let objectResponse: Response;
    try {
      objectResponse = await fetch(objectUrl, {
        headers: getSupabaseHeaders(supabase),
        cache: "no-store",
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      return NextResponse.json({ error: "Could not download the matching resume from storage." }, { status: 502 });
    }
    if (!objectResponse.ok) {
      return NextResponse.json({ error: "Could not access the matching resume. Verify private Supabase storage access." }, { status: 502 });
    }

    const mimeType = typeof resumeRecord.mime_type === "string"
      ? resumeRecord.mime_type
      : getAttachmentMimeType(fileName);
    if (!mimeType) {
      return NextResponse.json({ error: "The saved resume has an unsupported file type. Replace it on the Resumes page." }, { status: 422 });
    }
    const bytes = await objectResponse.arrayBuffer();
    const resumeFile = new File([bytes], fileName, { type: mimeType });
    attachments.push({
      file: resumeFile,
      mimeType,
      filename: getSafeFilename(fileName),
    });
  }

  const totalAttachmentsBytes = attachments.reduce((total, attachment) => total + attachment.file.size, 0);
  if (totalAttachmentsBytes > MAX_ATTACHMENT_BYTES) {
    return NextResponse.json({ error: "Attachments must total 4 MB or less, including the selected resume." }, { status: 413 });
  }

  let sentCount = 0;
  try {
    const oauth2 = createOAuthClient();
    oauth2.setCredentials({
      refresh_token: session.refresh_token,
      access_token: session.access_token,
      expiry_date: session.expiry_date,
    });

    const gmail = new gmail_v1.Gmail({ auth: oauth2 });
    const encodedAttachments = await Promise.all(
      attachments.map(async (attachment) => ({
        ...attachment,
        content: wrapBase64(Buffer.from(await attachment.file.arrayBuffer()).toString("base64")),
      })),
    );
    const boundary = `gmail-${randomBytes(18).toString("hex")}`;

    for (const recipient of recipients) {
      const headers = [
        `To: ${recipient}`,
        `Subject: ${encodeMimeHeader(subject)}`,
        "MIME-Version: 1.0",
      ];
      let message: string;

      if (encodedAttachments.length === 0) {
        message = [...headers, "Content-Type: text/plain; charset=UTF-8", "", body].join("\r\n");
      } else {
        const chunks: Buffer[] = [
          Buffer.from(
            [...headers, `Content-Type: multipart/mixed; boundary="${boundary}"`, "", `--${boundary}`, "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: 8bit", "", body, ""].join("\r\n"),
            "utf8",
          ),
        ];

        for (const attachment of encodedAttachments) {
          chunks.push(Buffer.from([
            `--${boundary}`,
            `Content-Type: ${attachment.mimeType}; name="${attachment.filename}"`,
            `Content-Disposition: attachment; filename="${attachment.filename}"`,
            "Content-Transfer-Encoding: base64",
            "",
            attachment.content,
            "",
          ].join("\r\n"), "utf8"));
        }
        chunks.push(Buffer.from(`--${boundary}--\r\n`, "utf8"));
        message = Buffer.concat(chunks).toString("utf8");
      }

      const rawMessage = Buffer.from(message)
        .toString("base64")
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "");

      const sent = await gmail.users.messages.send({
        userId: "me",
        requestBody: { raw: rawMessage },
      });
      sentCount += 1;
      if (!sent.data.id || !sent.data.threadId) {
        throw new Error("Gmail sent the message but did not return identifiers required to save its send history.");
      }

      const saveResponse = await fetch(getOutreachTableUrl(supabase), {
        method: "POST",
        headers: getSupabaseHeaders(supabase, {
          "Content-Type": "application/json",
          Prefer: "return=minimal",
        }),
        body: JSON.stringify({
          user_email: email,
          gmail_message_id: sent.data.id,
          gmail_thread_id: sent.data.threadId,
          recipient_email: recipient.toLowerCase(),
          role,
          subject: subject.trim(),
        }),
        cache: "no-store",
        signal: AbortSignal.timeout(10_000),
      });
      if (!saveResponse.ok) {
        console.error("[outreach-history] save_failed", { status: saveResponse.status, sentCount });
        throw new Error("Gmail sent a message, but its send history could not be saved.");
      }

      const contactHistoryUrl = getOutreachContactsTableUrl(supabase);
      contactHistoryUrl.searchParams.set("on_conflict", "user_email,recipient_email");
      const contactSaveResponse = await fetch(contactHistoryUrl, {
        method: "POST",
        headers: getSupabaseHeaders(supabase, {
          "Content-Type": "application/json",
          Prefer: "resolution=merge-duplicates,return=minimal",
        }),
        body: JSON.stringify({
          user_email: email,
          recipient_email: recipient.toLowerCase(),
          role,
          last_sent_at: new Date().toISOString(),
        }),
        cache: "no-store",
        signal: AbortSignal.timeout(10_000),
      });
      if (!contactSaveResponse.ok) {
        console.error("[outreach-history] contact_save_failed", { status: contactSaveResponse.status, sentCount });
        throw new Error("Gmail sent a message, but the repeat-send protection could not be updated.");
      }
    }

    return NextResponse.json({ sentCount });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not send email.";
    const detail = sentCount > 0
      ? `Sent separately to ${sentCount} of ${recipients.length} recipients before an error: ${message}`
      : message;
    return NextResponse.json({ error: detail, sentCount }, { status: 500 });
  }
}
