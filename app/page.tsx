"use client";

import { FormEvent, KeyboardEvent, useEffect, useState } from "react";
import { ATTACHMENT_EXTENSIONS, getAttachmentMimeType, MAX_ATTACHMENT_BYTES } from "@/lib/attachments";

type Status = {
  connected: boolean;
  email: string | null;
};

type Notice = {
  type: "success" | "error";
  text: string;
};

type ParsedRecipients = {
  valid: string[];
  invalid: string[];
};

type HunterLead = {
  name: string;
  position: string;
  email: string;
  type: string;
  verificationStatus: string;
  confidence: number | null;
  provenance: string;
};

type HunterSearchResponse = {
  domain?: string;
  organization?: string;
  results?: HunterLead[];
  error?: string;
  cacheSaved?: boolean;
  pagesScanned?: number;
  skippedExisting?: number;
  exhausted?: boolean;
  excludePreviouslyShown?: boolean;
  warning?: string | null;
};

type HunterApiKeyOption = {
  id: string;
  label: string;
  configured?: boolean;
};

const HUNTER_API_KEY_OPTIONS: HunterApiKeyOption[] = [
  { id: "jawahar", label: "Jawahar Hunter key" },
  { id: "sai", label: "Sai Hunter key" },
];

const EMAIL_PATTERN = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

const MESSAGE_TEMPLATES = [
  {
    id: "data-engineer",
    label: "Data Engineer - 1.5 years",
    subjects: [
      "Application for Data Engineer Opportunities",
      "Referral Request: Data Engineer Opportunities",
      "Data Engineer | 1.5 Years of Experience",
    ],
    body: `Hello,

I hope you are doing well.

I am reaching out to explore potential Data Engineer opportunities at your organization. I have nearly 1.5 years of experience in Data Engineering and am currently working at Infosys as a Digital Specialist Programmer.

I have hands-on experience with Python, SQL, PySpark, Databricks, Azure Data Factory, and building ETL/ELT pipelines.

I would be grateful if you could let me know about any suitable openings or consider referring me for relevant opportunities. I have attached my updated resume for your reference.

Thank you for your time and support. I really appreciate your consideration.

Best regards,
Padavala Sai
Data Engineer
Phone: 8519960659
LinkedIn: https://www.linkedin.com/in/padavala-sai/`,
  },
  {
    id: "sde",
    label: "Software Development Engineer (SDE-1) - 1.5 years",
    subjects: [
      "Application for SDE-1 Opportunities",
      "Referral Request: SDE-1 Opportunities",
      "Software Development Engineer (SDE-1) | 1.5 Years of Experience",
    ],
    body: `Hello,

I hope you are doing well.

I am reaching out to explore potential Software Development Engineer (SDE-1) opportunities at your organization. I have nearly 1.5 years of experience and am currently working at Infosys as a Digital Specialist Programmer.

I have hands-on experience with Python, JavaScript, TypeScript, Node.js, REST APIs, SQL, and database management. I also have a strong foundation in Data Structures and Algorithms, problem-solving, and software engineering concepts.

I would be grateful if you could let me know about any suitable openings or consider referring me for relevant opportunities. I have attached my updated resume for your reference.

Thank you for your time and support. I really appreciate your consideration.

Best regards,
Padavala Sai
Software Engineer
Phone: 8519960659
LinkedIn: https://www.linkedin.com/in/padavala-sai/`,
  },
  {
    id: "ai-ml",
    label: "AI/ML Engineer - 1.5+ years",
    subjects: [
      "Referral Request – AI/ML Engineer Opportunities | Immediate Joiner",
      "Application for AI/ML Engineer Opportunities",
      "AI/ML Engineer | 1.5+ Years of Experience",
    ],
    body: `Hi,

I hope you are doing well.

I am reaching out to explore potential AI/ML Engineer opportunities at your organization.

I have 1.5+ years of experience in Machine Learning and Computer Vision and am currently working as a Machine Learning Engineer at Track3D.

My technical expertise includes Python, PyTorch, Machine Learning, Deep Learning, Computer Vision, NLP, Transformers, Generative AI, Large Language Models (LLMs), RAG, Embedding Models, Vector Databases, LoRA Fine-tuning, FastAPI, and Docker.

I have hands-on experience in developing, fine-tuning, evaluating, and deploying AI/ML models and building end-to-end solutions for real-world applications.

I am actively seeking new opportunities and am available to join immediately.

I would be grateful if you could consider my profile for any relevant AI Engineer, Machine Learning Engineer, Generative AI Engineer, or Computer Vision Engineer openings at your organization.

I have attached my resume for your reference.

Thank you for your time and consideration. I look forward to hearing from you.

Best regards,
Jawahar Naidu Korada
AI/ML Engineer
+91-7989842980
jawaharnaidukorada2004@gmail.com
LinkedIn: https://www.linkedin.com/in/jawaharnaidu8/`,
  },
] as const;

type MessageTemplateId = (typeof MESSAGE_TEMPLATES)[number]["id"];

function parseRecipients(value: string): ParsedRecipients {
  const addresses = value.split(/[,\s;]+/).filter(Boolean);
  return {
    valid: addresses.filter((address) => EMAIL_PATTERN.test(address)),
    invalid: addresses.filter((address) => !EMAIL_PATTERN.test(address)),
  };
}

function mergeRecipients(existing: string[], additions: string[]) {
  const recipients = new Map<string, string>();
  for (const address of [...existing, ...additions]) {
    recipients.set(address.toLowerCase(), address);
  }
  return Array.from(recipients.values());
}

function formatFileSize(size: number) {
  if (size === 0) return "0 B";
  if (size < 1024 * 1024) return `${Math.max(1, Math.round(size / 1024))} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function csvCell(value: string | number | null) {
  const text = String(value ?? "");
  const safeText = /^[\t\r\n ]*[=+\-@]/.test(text) ? `'${text}` : text;
  return `"${safeText.replace(/"/g, '""')}"`;
}

export default function Home() {
  const [status, setStatus] = useState<Status | null>(null);
  const [recipients, setRecipients] = useState<string[]>([]);
  const [recipientInput, setRecipientInput] = useState("");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [selectedTemplateId, setSelectedTemplateId] = useState<MessageTemplateId | "">("");
  const [attachments, setAttachments] = useState<File[]>([]);
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [hunterDomain, setHunterDomain] = useState("");
  const [hunterJobTitle, setHunterJobTitle] = useState("");
  const [hunterVerificationStatus, setHunterVerificationStatus] = useState("");
  const [hunterApiKeys, setHunterApiKeys] = useState<HunterApiKeyOption[]>(HUNTER_API_KEY_OPTIONS);
  const [hunterKeyId, setHunterKeyId] = useState("jawahar");
  const [hunterExcludePreviouslyShown, setHunterExcludePreviouslyShown] = useState(true);
  const [hunterOrganization, setHunterOrganization] = useState("");
  const [hunterResults, setHunterResults] = useState<HunterLead[]>([]);
  const [hunterSearching, setHunterSearching] = useState(false);
  const [hunterSearched, setHunterSearched] = useState(false);
  const [hunterError, setHunterError] = useState("");
  const [hunterMessage, setHunterMessage] = useState("");
  const [hunterRecipientMessage, setHunterRecipientMessage] = useState("");
  const [hunterClearing, setHunterClearing] = useState(false);

  useEffect(() => {
    fetch("/api/status")
      .then((response) => response.json())
      .then(setStatus)
      .catch(() => setStatus({ connected: false, email: null }));
  }, []);

  useEffect(() => {
    fetch("/api/hunter/search")
      .then(async (response) => {
        const data: { keys?: HunterApiKeyOption[]; defaultKeyId?: string; error?: string } = await response.json();
        if (!response.ok) throw new Error(data.error || "Could not load Hunter API key options.");
        const keys = Array.isArray(data.keys) ? data.keys : [];
        setHunterApiKeys(keys);
        setHunterKeyId((current) => keys.some((key) => key.id === current)
          ? current
          : data.defaultKeyId || "jawahar");
      })
      .catch((error: unknown) => {
        setHunterError(error instanceof Error ? error.message : "Could not load Hunter API key options.");
      });
  }, []);

  function addRecipients(value: string) {
    const parsed = parseRecipients(value);
    if (parsed.valid.length > 0) {
      setRecipients((current) => mergeRecipients(current, parsed.valid));
    }
    setRecipientInput(parsed.invalid.join(", "));
    setNotice(
      parsed.invalid.length > 0
        ? { type: "error", text: `Check these email addresses: ${parsed.invalid.join(", ")}` }
        : null,
    );
  }

  function handleRecipientKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Enter" || event.key === "," || event.key === ";") {
      event.preventDefault();
      addRecipients(recipientInput);
    } else if (event.key === "Backspace" && recipientInput.length === 0 && recipients.length > 0) {
      setRecipients((current) => current.slice(0, -1));
    }
  }

  function applyTemplate(templateId: MessageTemplateId | "") {
    setSelectedTemplateId(templateId);
    const template = MESSAGE_TEMPLATES.find((item) => item.id === templateId);
    if (template) {
      setSubject(template.subjects[0]);
      setBody(template.body);
    }
  }

  function addAttachments(files: FileList | null, input: HTMLInputElement) {
    const selected = Array.from(files ?? []);
    input.value = "";
    if (selected.length === 0) return;

    const supported = selected.filter((file) => getAttachmentMimeType(file.name) !== null);
    const unsupported = selected.length - supported.length;
    const nextAttachments = [...attachments, ...supported];
    const totalBytes = nextAttachments.reduce((total, file) => total + file.size, 0);

    if (totalBytes > MAX_ATTACHMENT_BYTES) {
      setNotice({ type: "error", text: "Attachments must total 4 MB or less." });
      return;
    }

    setAttachments(nextAttachments);
    setNotice(
      unsupported > 0
        ? { type: "error", text: "Use PDF, DOC, DOCX, RTF, or TXT files for attachments." }
        : null,
    );
  }

  async function sendEmail(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    const pending = parseRecipients(recipientInput);
    const allRecipients = mergeRecipients(recipients, pending.valid);
    if (pending.valid.length > 0) {
      setRecipients(allRecipients);
    }
    if (pending.invalid.length > 0) {
      setRecipientInput(pending.invalid.join(", "));
      setNotice({ type: "error", text: `Check these email addresses: ${pending.invalid.join(", ")}` });
      return;
    }
    if (allRecipients.length === 0) {
      setNotice({ type: "error", text: "Add at least one valid recipient email address." });
      return;
    }
    if (!subject.trim() || !body.trim()) {
      setNotice({ type: "error", text: "Add a subject and message before sending." });
      return;
    }

    setRecipients(allRecipients);
    setRecipientInput("");
    setSending(true);
    setNotice(null);

    try {
      const formData = new FormData();
      formData.append("recipients", JSON.stringify(allRecipients));
      formData.append("subject", subject);
      formData.append("body", body);
      for (const file of attachments) {
        formData.append("attachments", file, file.name);
      }

      const response = await fetch("/api/send", {
        method: "POST",
        body: formData,
      });
      const data: { error?: string; sentCount?: number } = await response.json();

      if (!response.ok) {
        if (typeof data.sentCount === "number" && data.sentCount > 0) {
          setRecipients(allRecipients.slice(Math.min(data.sentCount, allRecipients.length)));
        }
        setNotice({ type: "error", text: data.error || "Could not send email." });
      } else {
        setNotice({
          type: "success",
          text: `Sent separately to ${allRecipients.length} recipient${allRecipients.length === 1 ? "" : "s"}${attachments.length > 0 ? ` with ${attachments.length} attachment${attachments.length === 1 ? "" : "s"}` : ""}.`,
        });
        setRecipients([]);
        setSubject("");
        setBody("");
        setSelectedTemplateId("");
        setAttachments([]);
      }
    } catch {
      setNotice({ type: "error", text: "Could not reach the server. Please try again." });
    } finally {
      setSending(false);
    }
  }

  async function disconnect() {
    await fetch("/api/disconnect", { method: "POST" });
    setStatus({ connected: false, email: null });
    setRecipients([]);
    setRecipientInput("");
    setAttachments([]);
    setNotice(null);
    setHunterResults([]);
    setHunterOrganization("");
    setHunterSearched(false);
    setHunterMessage("");
    setHunterRecipientMessage("");
    setHunterError("");
  }

  async function loadHunterSearch() {
    setHunterSearching(true);
    setHunterError("");
    setHunterMessage("");
    setHunterRecipientMessage("");
    setHunterSearched(false);
    setHunterOrganization("");
    setHunterResults([]);

    try {
      const response = await fetch("/api/hunter/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          domain: hunterDomain,
          jobTitle: hunterJobTitle,
          verificationStatus: hunterVerificationStatus,
          hunterKeyId,
          excludePreviouslyShown: hunterExcludePreviouslyShown,
        }),
      });
      const data: HunterSearchResponse = await response.json();

      if (!response.ok) {
        throw new Error(data.error || "Hunter search failed.");
      }

      setHunterOrganization(data.organization || data.domain || hunterDomain);
      setHunterResults(data.results || []);
      setHunterSearched(true);
      const resultCount = data.results?.length || 0;
      const pagesScanned = data.pagesScanned || 0;
      const skippedExisting = data.skippedExisting || 0;
      const summary = resultCount > 0
        ? `Found ${resultCount} ${hunterExcludePreviouslyShown ? "new email" : "email"}${resultCount === 1 ? "" : "s"}.`
        : data.exhausted
          ? hunterExcludePreviouslyShown
            ? "No new emails remain for this search."
            : "No matching emails remain for this search."
          : "No new emails were found.";
      const details = hunterExcludePreviouslyShown
        ? `Scanned ${pagesScanned} Hunter page${pagesScanned === 1 ? "" : "s"} and skipped ${skippedExisting} previously shown email${skippedExisting === 1 ? "" : "s"}.`
        : `Scanned ${pagesScanned} Hunter page${pagesScanned === 1 ? "" : "s"}; previously shown emails were allowed.`;
      setHunterMessage([summary, details, data.warning].filter(Boolean).join(" "));
    } catch (error) {
      setHunterError(error instanceof Error ? error.message : "Could not complete the Hunter search.");
    } finally {
      setHunterSearching(false);
    }
  }

  async function searchHunter(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    await loadHunterSearch();
  }

  function refreshHunterSearch() {
    if (window.confirm("Search Hunter for more results? This may scan multiple pages and use additional credits.")) {
      void loadHunterSearch();
    }
  }

  async function clearHunterCache() {
    if (!window.confirm("Clear search positions and previously shown emails for your connected Google account? Old emails may appear again.")) return;

    setHunterClearing(true);
    setHunterError("");
    setHunterMessage("");
    setHunterRecipientMessage("");
    try {
      const response = await fetch("/api/hunter/search", { method: "DELETE" });
      const data: { error?: string } = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not clear saved searches.");

      setHunterResults([]);
      setHunterSearched(false);
      setHunterOrganization("");
      setHunterMessage("Search positions and previously shown emails cleared for your Google account.");
    } catch (error) {
      setHunterError(error instanceof Error ? error.message : "Could not clear saved searches.");
    } finally {
      setHunterClearing(false);
    }
  }

  function addHunterLeadToRecipients(email: string) {
    if (!EMAIL_PATTERN.test(email)) return;
    if (recipients.some((recipient) => recipient.toLowerCase() === email.toLowerCase())) {
      setHunterRecipientMessage(`${email} is already in the recipient list.`);
      return;
    }
    setRecipients((current) => mergeRecipients(current, [email]));
    setHunterRecipientMessage(`Added ${email} to the recipient list.`);
  }

  function addAllHunterLeadsToRecipients() {
    const emails = Array.from(new Set(
      hunterResults.map((lead) => lead.email).filter((email) => EMAIL_PATTERN.test(email)),
    ));
    const existing = new Set(recipients.map((email) => email.toLowerCase()));
    const addedCount = emails.filter((email) => !existing.has(email.toLowerCase())).length;

    setRecipients((current) => mergeRecipients(current, emails));
    setHunterRecipientMessage(
      addedCount > 0
        ? `Added ${addedCount} new email${addedCount === 1 ? "" : "s"} to the recipient list.`
        : "All search results are already in the recipient list.",
    );
  }

  function isHunterLeadAdded(email: string) {
    return recipients.some((recipient) => recipient.toLowerCase() === email.toLowerCase());
  }

  function downloadHunterCsv() {
    const headers = ["Name", "Job title", "Email", "Type", "Verification status", "Confidence", "Provenance"];
    const rows = hunterResults.map((lead) => [
      lead.name,
      lead.position,
      lead.email,
      lead.type,
      lead.verificationStatus,
      lead.confidence,
      lead.provenance,
    ]);
    const csv = `\uFEFF${[headers, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n")}`;
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    const fileDomain = hunterDomain.trim().toLowerCase().replace(/[^a-z0-9.-]+/g, "-") || "company";

    link.href = url;
    link.download = `hunter-${fileDomain}-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const selectedTemplate = MESSAGE_TEMPLATES.find((template) => template.id === selectedTemplateId);

  return (
    <main className="app-shell">
      <div className="background-glow background-glow-one" aria-hidden="true" />
      <div className="background-glow background-glow-two" aria-hidden="true" />

      <div className="workspace">
        <header className="topbar">
          <a className="brand-lockup" href="/" aria-label="Smart Gmail Sender home">
            <span className="brand-mark" aria-hidden="true">
              <svg viewBox="0 0 24 24">
                <path d="M3 6.5A2.5 2.5 0 0 1 5.5 4h13A2.5 2.5 0 0 1 21 6.5v11a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5v-11Zm2 .15v.1l7 5.25 7-5.25v-.1a.5.5 0 0 0-.5-.5h-13a.5.5 0 0 0-.5.5ZM19 9.25l-6.4 4.8a1 1 0 0 1-1.2 0L5 9.25v8.25a.5.5 0 0 0 .5.5h13a.5.5 0 0 0 .5-.5V9.25Z" />
              </svg>
            </span>
            <span className="brand-copy">
              <strong>Smart Mail</strong>
              <span>GMAIL WORKSPACE</span>
            </span>
          </a>

          <div className="topbar-status">
            <span className={`status-dot ${status?.connected ? "is-connected" : ""}`} />
            <span>
              {status === null
                ? "Checking connection"
                : status.connected
                  ? `Connected${status.email ? ` - ${status.email}` : ""}`
                  : "Gmail not connected"}
            </span>
          </div>
        </header>

        <section className="hero-panel">
          <div className="hero-copy">
            <p className="eyebrow"><span className="eyebrow-mark" /> YOUR CALM CORNER FOR EMAIL</p>
            <h1>Good email starts<br /><span>with a clear note.</span></h1>
            <p className="hero-description">
              Write once, reach everyone. A simpler way to send thoughtful messages from your Gmail.
            </p>
            <div className="privacy-note">
              <svg viewBox="0 0 20 20" aria-hidden="true">
                <path d="M10 1.8 3.2 4.4v4.7c0 4.2 2.9 7.8 6.8 9.1 3.9-1.3 6.8-4.9 6.8-9.1V4.4L10 1.8Zm0 2.1 4.7 1.8v3.4c0 3.2-2 6-4.7 7.2-2.7-1.2-4.7-4-4.7-7.2V5.7L10 3.9Zm-1 7.5L7.3 9.7l-1.2 1.2L9 13.8l4.9-4.9-1.2-1.2L9 11.4Z" />
              </svg>
              <span>Sent securely through your connected Gmail account</span>
            </div>
          </div>

          <div className="hero-art" aria-hidden="true">
            <span className="art-orbit orbit-one" />
            <span className="art-orbit orbit-two" />
            <div className="art-card">
              <div className="art-card-top"><span /><span /><span /></div>
              <div className="art-envelope">
                <svg viewBox="0 0 100 74">
                  <path className="envelope-back" d="M8 16a8 8 0 0 1 8-8h68a8 8 0 0 1 8 8v42a8 8 0 0 1-8 8H16a8 8 0 0 1-8-8V16Z" />
                  <path className="envelope-front" d="m8 18 37 28a8 8 0 0 0 10 0l37-28v40a8 8 0 0 1-8 8H16a8 8 0 0 1-8-8V18Z" />
                  <path className="envelope-flap" d="m8 16 37 29a8 8 0 0 0 10 0l37-29" />
                </svg>
              </div>
              <span className="art-sparkle sparkle-one">*</span>
              <span className="art-sparkle sparkle-two">*</span>
            </div>
            <div className="art-floating-label"><span className="floating-check">OK</span> Ready to send</div>
          </div>
        </section>

        <section className="content-grid">
          <div className="composer-card">
            <div className="composer-heading">
              <div className="compose-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24">
                  <path d="M4 5.5A2.5 2.5 0 0 1 6.5 3h11A2.5 2.5 0 0 1 20 5.5v6.2a6.6 6.6 0 0 0-2-.7V8l-6 4.5L6 8v9.5c0 .3.2.5.5.5h5.2c.2.7.5 1.4 1 2H6.5A2.5 2.5 0 0 1 4 17.5v-12ZM6.5 5a.5.5 0 0 0-.5.5v.1l6 4.5 6-4.5v-.1a.5.5 0 0 0-.5-.5h-11Zm14.1 9.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9Zm-.8 2h1.6v1.7h1.7v1.6h-1.7v1.7h-1.6v-1.7h-1.7v-1.6h1.7v-1.7Z" />
                </svg>
              </div>
              <div>
                <p className="eyebrow">MESSAGE COMPOSER</p>
                <h2>New message</h2>
              </div>
              <span className="draft-badge">NEW</span>
            </div>

            {status === null ? (
              <div className="loading-panel">
                <span className="loading-spinner" />
                <span>Checking your Gmail connection...</span>
              </div>
            ) : !status.connected ? (
              <div className="connect-panel">
                <div className="connect-icon" aria-hidden="true">G</div>
                <h3>Connect your Gmail</h3>
                <p>Authorize Smart Mail to send messages from your account. You can disconnect at any time.</p>
                <a className="primary-button connect-button" href="/api/auth">
                  <span>Connect with Google</span>
                  <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4 10h11m-4-4 4 4-4 4" /></svg>
                </a>
              </div>
            ) : (
              <>
                <div className="connected-banner">
                  <span className="connected-avatar" aria-hidden="true">
                    {(status.email || "G").charAt(0).toUpperCase()}
                  </span>
                  <span className="connected-copy">
                    <span>Sending from</span>
                    <strong>{status.email || "Connected Gmail account"}</strong>
                  </span>
                  <button className="text-button" type="button" onClick={disconnect}>Disconnect</button>
                </div>

                <form className="compose-form" onSubmit={sendEmail}>
                  <div className="form-field">
                    <div className="field-heading">
                      <label htmlFor="recipients">To</label>
                      <span className="field-caption">Sent separately; recipients cannot see each other</span>
                    </div>
                    <div className="recipient-box">
                      <div className="recipient-chips" aria-label="Selected recipients">
                        {recipients.map((address) => (
                          <span className="recipient-chip" key={address.toLowerCase()}>
                            <span>{address}</span>
                            <button
                              type="button"
                              aria-label={`Remove ${address}`}
                              onClick={() => setRecipients((current) => current.filter((item) => item.toLowerCase() !== address.toLowerCase()))}
                            >
                              x
                            </button>
                          </span>
                        ))}
                        <input
                          id="recipients"
                          type="text"
                          value={recipientInput}
                          onChange={(event) => setRecipientInput(event.target.value)}
                          onKeyDown={handleRecipientKeyDown}
                          placeholder={recipients.length > 0 ? "Add another email..." : "name@example.com"}
                          autoComplete="off"
                          inputMode="email"
                          aria-describedby="recipient-help"
                        />
                      </div>
                      <button
                        className="add-recipient-button"
                        type="button"
                        onClick={() => addRecipients(recipientInput)}
                        disabled={!recipientInput.trim()}
                      >
                        Add
                      </button>
                    </div>
                    <p className="field-help" id="recipient-help">
                      Press Enter, comma, or semicolon to add. You can also paste a list.
                    </p>
                  </div>

                  <div className="form-field">
                    <div className="field-heading">
                      <label htmlFor="role-template">Role template</label>
                      <span className="field-caption">Fills the subject and message</span>
                    </div>
                    <select
                      id="role-template"
                      value={selectedTemplateId}
                      onChange={(event) => {
                        const selected = MESSAGE_TEMPLATES.find((template) => template.id === event.target.value);
                        applyTemplate(selected?.id ?? "");
                      }}
                    >
                      <option value="">Choose a role template...</option>
                      {MESSAGE_TEMPLATES.map((template) => (
                        <option key={template.id} value={template.id}>{template.label}</option>
                      ))}
                    </select>
                    {selectedTemplate && (
                      <div className="subject-suggestions">
                        <span className="suggestion-label">Subject suggestions</span>
                        <div className="subject-suggestion-list">
                          {selectedTemplate.subjects.map((suggestion) => (
                            <button
                              className="subject-suggestion"
                              key={suggestion}
                              type="button"
                              aria-pressed={subject === suggestion}
                              onClick={() => setSubject(suggestion)}
                            >
                              {suggestion}
                            </button>
                          ))}
                        </div>
                        <p className="field-help">Choose a subject, then edit the message to fit the recipient.</p>
                      </div>
                    )}
                  </div>

                  <label className="form-field" htmlFor="subject">
                    <span className="field-heading"><span>Subject</span></span>
                    <input
                      id="subject"
                      type="text"
                      value={subject}
                      onChange={(event) => setSubject(event.target.value)}
                      placeholder="What would you like to share?"
                      required
                    />
                  </label>

                  <label className="form-field" htmlFor="message">
                    <span className="field-heading">
                      <span>Message</span>
                      <span className="field-caption">Plain text</span>
                    </span>
                    <textarea
                      id="message"
                      value={body}
                      onChange={(event) => setBody(event.target.value)}
                      placeholder="Write something thoughtful..."
                      required
                    />
                  </label>

                  <div className="form-field attachment-field">
                    <div className="field-heading">
                      <label htmlFor="attachments">Attachments</label>
                      <span className="field-caption">{formatFileSize(attachments.reduce((total, file) => total + file.size, 0))} / 4 MB</span>
                    </div>
                    <label className="attachment-picker" htmlFor="attachments">
                      <span className="attachment-icon" aria-hidden="true">
                        <svg viewBox="0 0 24 24">
                          <path d="M12.5 6.5 7 12a3.5 3.5 0 0 0 5 5l7-7a5 5 0 0 0-7.1-7.1l-7.4 7.4a6.5 6.5 0 0 0 9.2 9.2l6-6-1.4-1.4-6 6a4.5 4.5 0 0 1-6.4-6.4l7.4-7.4a3 3 0 0 1 4.2 4.2l-7 7a1.5 1.5 0 0 1-2.1-2.1l5.5-5.5-1.4-1.4Z" />
                        </svg>
                      </span>
                      <span className="attachment-picker-copy">
                        <strong>Add resume or files</strong>
                        <span>PDF, DOC, DOCX, RTF, or TXT - 4 MB total max</span>
                      </span>
                      <span className="attachment-browse">Browse</span>
                    </label>
                    <input
                      id="attachments"
                      className="visually-hidden"
                      type="file"
                      multiple
                      accept={ATTACHMENT_EXTENSIONS.join(",")}
                      onChange={(event) => addAttachments(event.currentTarget.files, event.currentTarget)}
                    />
                    {attachments.length > 0 && (
                      <ul className="attachment-list" aria-label="Selected attachments">
                        {attachments.map((file, index) => (
                          <li className="attachment-item" key={`${file.name}-${file.lastModified}-${index}`}>
                            <span className="file-type-icon" aria-hidden="true">FILE</span>
                            <span className="attachment-details">
                              <strong>{file.name}</strong>
                              <span>{formatFileSize(file.size)}</span>
                            </span>
                            <button
                              className="remove-attachment"
                              type="button"
                              aria-label={`Remove ${file.name}`}
                              onClick={() => setAttachments((current) => current.filter((_, itemIndex) => itemIndex !== index))}
                            >
                              x
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>

                  {notice && (
                    <div className={`notice ${notice.type}`} role={notice.type === "error" ? "alert" : "status"}>
                      <span className="notice-icon" aria-hidden="true">{notice.type === "success" ? "OK" : "!"}</span>
                      <span>{notice.text}</span>
                    </div>
                  )}

                  <div className="form-footer">
                    <span className="recipient-summary">
                      {recipients.length > 0
                        ? `${recipients.length} recipient${recipients.length === 1 ? "" : "s"} added`
                        : "Your message will be sent securely"}
                    </span>
                    <button className="primary-button send-button" type="submit" disabled={sending}>
                      {sending ? (
                        <><span className="button-spinner" /> Sending...</>
                      ) : (
                        <>
                          <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m2 3 16 7-16 7 2.2-6.1L11 10l-6.8-.9L2 3Z" /></svg>
                          Send message
                        </>
                      )}
                    </button>
                  </div>
                </form>
              </>
            )}
          </div>

          <aside className="side-card">
            <div className="side-card-illustration" aria-hidden="true">
              <span className="side-illustration-circle" />
              <svg viewBox="0 0 48 48">
                <path d="M10 12.5A3.5 3.5 0 0 1 13.5 9h21a3.5 3.5 0 0 1 3.5 3.5v20a3.5 3.5 0 0 1-3.5 3.5h-21a3.5 3.5 0 0 1-3.5-3.5v-20Zm3 1v.2l11 8.1 11-8.1v-.2a.5.5 0 0 0-.5-.5h-21a.5.5 0 0 0-.5.5Zm22 4-9.2 6.8a3 3 0 0 1-3.6 0L13 17.5v15a.5.5 0 0 0 .5.5h21a.5.5 0 0 0 .5-.5v-15Z" />
              </svg>
              <span className="side-sparkle">*</span>
            </div>
            <p className="eyebrow">A LITTLE TIP</p>
            <h3>Make it personal.</h3>
            <p className="side-description">
              Add one address at a time, or paste several separated by commas. Each recipient appears as a chip you can remove.
            </p>
            <div className="tip-divider" />
            <div className="tip-footer">
              <span className="tip-check">OK</span>
              <span>Only you control when a message is sent.</span>
            </div>
          </aside>
        </section>

        <section className="hunter-card" aria-labelledby="hunter-title">
          <div className="hunter-heading">
            <div>
              <p className="eyebrow">HUNTER.IO DOMAIN SEARCH</p>
              <h2 id="hunter-title">Find professional emails</h2>
              <p className="hunter-description">
                Search a company domain and role, optionally skip emails already shown for your Google account, and add contacts to the composer.
              </p>
            </div>
            <div className="hunter-header-actions">
              {status?.connected && (
                <button className="clear-cache-button" type="button" onClick={clearHunterCache} disabled={hunterClearing || hunterSearching}>
                  {hunterClearing ? "Clearing..." : "Clear shown email history"}
                </button>
              )}
              {hunterResults.length > 0 && (
                <button className="export-button" type="button" onClick={downloadHunterCsv}>
                  Download Excel-compatible CSV
                </button>
              )}
            </div>
          </div>

          <form className="hunter-search-form" onSubmit={searchHunter}>
            <label className="form-field" htmlFor="hunter-domain">
              <span className="field-heading"><span>Company domain</span></span>
              <input
                id="hunter-domain"
                type="text"
                value={hunterDomain}
                onChange={(event) => setHunterDomain(event.target.value)}
                placeholder="example.com"
                autoComplete="url"
                required
              />
            </label>
            <label className="form-field" htmlFor="hunter-job-title">
              <span className="field-heading"><span>Job title (optional)</span></span>
              <input
                id="hunter-job-title"
                type="text"
                value={hunterJobTitle}
                onChange={(event) => setHunterJobTitle(event.target.value)}
                placeholder="Data Engineer"
                maxLength={100}
              />
            </label>
            <label className="form-field" htmlFor="hunter-verification">
              <span className="field-heading"><span>Verification status</span></span>
              <select
                id="hunter-verification"
                value={hunterVerificationStatus}
                onChange={(event) => setHunterVerificationStatus(event.target.value)}
              >
                <option value="">Any status</option>
                <option value="valid">Valid</option>
                <option value="accept_all">Accept-all</option>
                <option value="unknown">Unknown</option>
              </select>
            </label>
            <label className="form-field" htmlFor="hunter-api-key">
              <span className="field-heading"><span>Hunter account</span></span>
              <select
                id="hunter-api-key"
                value={hunterKeyId}
                onChange={(event) => setHunterKeyId(event.target.value)}
                required
              >
                {hunterApiKeys.map((key) => (
                  <option key={key.id} value={key.id}>
                    {key.label}{key.configured === false ? " (not configured)" : ""}
                  </option>
                ))}
              </select>
            </label>
            <button className="primary-button hunter-search-button" type="submit" disabled={hunterSearching || hunterClearing || !status?.connected || !hunterKeyId}>
              {hunterSearching ? "Searching..." : "Search Hunter"}
            </button>
          </form>

          <label className="hunter-dedupe-toggle">
            <input
              type="checkbox"
              checked={hunterExcludePreviouslyShown}
              disabled={hunterSearching || hunterClearing}
              onChange={(event) => setHunterExcludePreviouslyShown(event.target.checked)}
            />
            <span>Exclude previously shown emails</span>
          </label>

          <p className="hunter-usage-note">
            {status?.connected
              ? hunterExcludePreviouslyShown
                ? "Up to 10 new results per search. Hunter pages through results until 10 unseen emails are found or the list is exhausted; this may use credits."
                : "Up to 10 results per search. Previously shown emails may appear again. Hunter may scan multiple pages and use credits."
              : "Connect Gmail above before searching. Previously shown emails are tracked per Google account."}
          </p>

          {hunterError && <p className="hunter-error" role="alert">{hunterError}</p>}
          {hunterMessage && <p className="hunter-cache-message" role="status">{hunterMessage}</p>}

          {hunterSearched && hunterResults.length === 0 && (
            <p className="hunter-empty-state">
              {hunterExcludePreviouslyShown
                ? "No new email addresses were found. Previously shown emails are filtered out."
                : "No matching email addresses were found for this search."}
            </p>
          )}

          {hunterResults.length > 0 && (
            <div className="hunter-results">
              <div className="hunter-results-heading">
                <strong>{hunterResults.length} result{hunterResults.length === 1 ? "" : "s"}</strong>
                <span>{hunterOrganization || hunterDomain}</span>
              </div>
              <div className="hunter-result-actions">
                <button
                  className="add-all-button"
                  type="button"
                  onClick={addAllHunterLeadsToRecipients}
                  disabled={hunterResults.every((lead) => isHunterLeadAdded(lead.email))}
                >
                  Add all to recipients
                </button>
                <button
                  className="refresh-search-button"
                  type="button"
                  onClick={refreshHunterSearch}
                  disabled={hunterSearching}
                >
                  {hunterSearching
                    ? "Searching..."
                    : hunterExcludePreviouslyShown ? "Find more new results" : "Find more results"}
                </button>
              </div>
              {hunterRecipientMessage && <p className="hunter-recipient-message" role="status">{hunterRecipientMessage}</p>}
              <div className="hunter-table-wrap">
                <table className="hunter-table">
                  <thead>
                    <tr>
                      <th scope="col">Name</th>
                      <th scope="col">Job title</th>
                      <th scope="col">Email</th>
                      <th scope="col">Type</th>
                      <th scope="col">Verification</th>
                      <th scope="col">Confidence</th>
                      <th scope="col">Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {hunterResults.map((lead) => (
                      <tr key={lead.email}>
                        <td>{lead.name}</td>
                        <td>{lead.position || "Not listed"}</td>
                        <td><a href={`mailto:${lead.email}`}>{lead.email}</a></td>
                        <td>{lead.type}</td>
                        <td><span className="verification-pill">{lead.verificationStatus.replace(/_/g, " ")}</span></td>
                        <td>{lead.confidence === null ? "—" : `${lead.confidence}%`}</td>
                        <td>
                          <button
                            className="add-lead-button"
                            type="button"
                            onClick={() => addHunterLeadToRecipients(lead.email)}
                            disabled={isHunterLeadAdded(lead.email)}
                            aria-label={`Add ${lead.email} to recipients`}
                          >
                            {isHunterLeadAdded(lead.email) ? "Added" : "Add"}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </section>

        <footer className="page-footer">
          <span>SMART MAIL</span>
          <span>Thoughtful email, made simple.</span>
        </footer>
      </div>
    </main>
  );
}
