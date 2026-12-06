import { randomBytes } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { gmail_v1 } from "googleapis/build/src/apis/gmail";
import { getAttachmentMimeType, MAX_ATTACHMENT_BYTES } from "@/lib/attachments";
import { createOAuthClient } from "@/lib/google";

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
    session = JSON.parse(Buffer.from(raw, "base64").toString("utf8"));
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

  const subject = payload.subject;
  const body = payload.body;
  if (typeof subject !== "string" || !subject.trim() || /[\r\n]/.test(subject)) {
    return NextResponse.json({ error: "Add a subject on a single line." }, { status: 400 });
  }
  if (typeof body !== "string" || !body.trim()) {
    return NextResponse.json({ error: "Add a message before sending." }, { status: 400 });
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
        `Subject: ${subject.trim()}`,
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

      await gmail.users.messages.send({
        userId: "me",
        requestBody: { raw: rawMessage },
      });
      sentCount += 1;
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
