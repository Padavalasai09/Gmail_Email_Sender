"use client";

import { FormEvent, KeyboardEvent, useEffect, useState } from "react";
import { ATTACHMENT_EXTENSIONS, getAttachmentMimeType, MAX_ATTACHMENT_BYTES } from "@/lib/attachments";
import WorkspaceNav from "@/app/components/workspace-nav";
import { loadRecipients, OutreachRole, saveRecipients } from "@/lib/outreach";
import { isOwnerEmail } from "@/lib/owner-access";
import { MESSAGE_TEMPLATES, type MessageTemplateId } from "@/lib/outreach-templates";

type Status = {
  connected: boolean;
  email: string | null;
};

type Notice = {
  type: "success" | "error";
  text: string;
};

type RepeatSendPrompt = {
  previouslySent: string[];
  newRecipients: string[];
  resendRecipients: string[];
};

type ParsedRecipients = {
  valid: string[];
  invalid: string[];
};

type EmailSearchProvider = "hunter" | "getprospect" | "prospeo";
type ExternalEmailSearchProvider = Exclude<EmailSearchProvider, "hunter">;

type EmailSearchLead = {
  name: string;
  position: string;
  email: string;
  type: string;
  verificationStatus: string;
  confidence: number | null;
  provenance: string;
};

type EmailSearchResponse = {
  domain?: string;
  organization?: string;
  results?: EmailSearchLead[];
  error?: string;
  cacheSaved?: boolean;
  pagesScanned?: number;
  skippedExisting?: number;
  exhausted?: boolean;
  excludePreviouslyShown?: boolean;
  creditsConsumed?: number | null;
  profilesSearched?: number;
  profilesProcessed?: number;
  pendingProfiles?: number;
  retryAfterSeconds?: number | null;
  rateLimit?: {
    minuteRequestsLeft: number | null;
    dailyRequestsLeft: number | null;
    minuteResetSeconds: number | null;
    dailyResetSeconds: number | null;
  } | null;
  warning?: string | null;
};

type HunterApiKeyOption = {
  id: string;
  label: string;
  configured?: boolean;
};

type SavedResume = {
  role: OutreachRole;
  file_name: string;
  file_size: number;
};

const HUNTER_API_KEY_OPTIONS: HunterApiKeyOption[] = [
  { id: "jawahar", label: "Jawahar Hunter key" },
  { id: "sai", label: "Sai Hunter key" },
];

const EMAIL_PATTERN = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;
const CONFETTI_COLORS = ["#6b9ce7", "#70cdb4", "#f0bb62", "#e98791", "#a58be3"];
const EMAIL_SEARCH_PROVIDER_LABELS: Record<EmailSearchProvider, string> = {
  hunter: "Hunter.io",
  getprospect: "GetProspect",
  prospeo: "Prospeo",
};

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

function formatWaitDuration(totalSeconds: number) {
  const days = Math.floor(totalSeconds / 86_400);
  const hours = Math.floor((totalSeconds % 86_400) / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

export default function Home() {
  const [status, setStatus] = useState<Status | null>(null);
  const [roleId, setRoleId] = useState<OutreachRole>("data-engineer");
  const [recipients, setRecipients] = useState<string[]>([]);
  const [recipientsLoaded, setRecipientsLoaded] = useState(false);
  const [recipientInput, setRecipientInput] = useState("");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [selectedTemplateId, setSelectedTemplateId] = useState<MessageTemplateId | "">("");
  const [jobTemplateFields, setJobTemplateFields] = useState({
    company_name: "",
    job_title: "",
    job_id: "",
    job_url: "",
  });
  const [attachments, setAttachments] = useState<File[]>([]);
  const [savedResumes, setSavedResumes] = useState<Partial<Record<OutreachRole, SavedResume>>>({});
  const [resumesLoaded, setResumesLoaded] = useState(false);
  const [resumeError, setResumeError] = useState("");
  const [attachSavedResume, setAttachSavedResume] = useState(true);
  const [sending, setSending] = useState(false);
  const [aiRephrasing, setAiRephrasing] = useState(false);
  const [aiError, setAiError] = useState("");
  const [celebrationCount, setCelebrationCount] = useState<number | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [repeatSendPrompt, setRepeatSendPrompt] = useState<RepeatSendPrompt | null>(null);
  const [emailSearchProvider, setEmailSearchProvider] = useState<EmailSearchProvider>("hunter");
  const [providerConfigured, setProviderConfigured] = useState<Record<ExternalEmailSearchProvider, boolean | null>>({
    getprospect: null,
    prospeo: null,
  });
  const [providerConfigError, setProviderConfigError] = useState<Record<ExternalEmailSearchProvider, string>>({
    getprospect: "",
    prospeo: "",
  });
  const [prospeoWaitUntil, setProspeoWaitUntil] = useState(0);
  const [prospeoWaitSeconds, setProspeoWaitSeconds] = useState(0);
  const [hunterDomain, setHunterDomain] = useState("");
  const [hunterJobTitle, setHunterJobTitle] = useState("");
  const [hunterVerificationStatus, setHunterVerificationStatus] = useState("");
  const [hunterApiKeys, setHunterApiKeys] = useState<HunterApiKeyOption[]>(HUNTER_API_KEY_OPTIONS);
  const [hunterKeyId, setHunterKeyId] = useState("jawahar");
  const [hunterExcludePreviouslyShown, setHunterExcludePreviouslyShown] = useState(true);
  const [hunterOrganization, setHunterOrganization] = useState("");
  const [hunterResults, setHunterResults] = useState<EmailSearchLead[]>([]);
  const [hunterResultsSearchKey, setHunterResultsSearchKey] = useState("");
  const [hunterSearching, setHunterSearching] = useState(false);
  const [hunterSearched, setHunterSearched] = useState(false);
  const [hunterExhausted, setHunterExhausted] = useState(false);
  const [hunterError, setHunterError] = useState("");
  const [hunterMessage, setHunterMessage] = useState("");
  const [hunterRecipientMessage, setHunterRecipientMessage] = useState("");
  const [hunterClearing, setHunterClearing] = useState(false);
  const [autopilotRunning, setAutopilotRunning] = useState(false);
  const [autopilotStarting, setAutopilotStarting] = useState(false);
  const [autopilotLastRun, setAutopilotLastRun] = useState<{
    finished_at_ist?: string;
    naukri_applied?: number;
    hiring_managers_emailed?: number;
    external_links?: number;
  } | null>(null);
  const [autopilotMsg, setAutopilotMsg] = useState("");
  const [digestHours, setDigestHours] = useState(24);
  const [digestRole, setDigestRole] = useState("Data Engineer");
  const [digestMinManagers, setDigestMinManagers] = useState(10);
  const [digestRunning, setDigestRunning] = useState(false);
  const [digestStarting, setDigestStarting] = useState(false);
  const [digestMsg, setDigestMsg] = useState("");
  const [digestLast, setDigestLast] = useState<{
    hours?: number;
    jobs_count?: number;
    managers_count?: number;
  } | null>(null);

  useEffect(() => {
    setRecipients(loadRecipients());
    setRecipientsLoaded(true);
  }, []);

  const isOwner = Boolean(status?.connected && isOwnerEmail(status.email));

  useEffect(() => {
    if (!isOwner) return;
    let active = true;
    async function pollAutopilot() {
      try {
        const [res, dRes] = await Promise.all([
          fetch("/api/autopilot/status", { cache: "no-store" }),
          fetch("/api/autopilot/digest/status", { cache: "no-store" }),
        ]);
        if (res.ok && active) {
          const data = (await res.json()) as {
            running?: boolean;
            last_run?: {
              finished_at_ist?: string;
              naukri_applied?: number;
              hiring_managers_emailed?: number;
              external_links?: number;
            } | null;
          };
          setAutopilotRunning(Boolean(data.running));
          if (data.last_run) setAutopilotLastRun(data.last_run);
        }
        if (dRes.ok && active) {
          const dData = (await dRes.json()) as {
            running?: boolean;
            last_digest?: {
              hours?: number;
              jobs_count?: number;
              managers_count?: number;
            } | null;
          };
          setDigestRunning(Boolean(dData.running));
          if (dData.last_digest) setDigestLast(dData.last_digest);
        }
      } catch {}
    }
    void pollAutopilot();
    const t = window.setInterval(() => { void pollAutopilot(); }, 15_000);
    return () => {
      active = false;
      window.clearInterval(t);
    };
  }, [isOwner]);

  async function handleRunDigest() {
    setDigestStarting(true);
    setDigestMsg("");
    try {
      const res = await fetch("/api/autopilot/digest", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          hours: Math.max(1, Math.min(720, Number(digestHours) || 24)),
          role: digestRole.trim() || "Data Engineer",
          min_managers: Math.max(10, Math.min(30, Number(digestMinManagers) || 10)),
        }),
      });
      const data = (await res.json()) as { started?: boolean; running?: boolean; message?: string; error?: string };
      if (!res.ok) throw new Error(data.error || data.message || "Could not start digest scan.");
      setDigestRunning(Boolean(data.running));
      setDigestMsg(data.message || "Digest scan started!");
    } catch (err) {
      setDigestMsg(err instanceof Error ? err.message : "Could not trigger digest scan.");
    } finally {
      setDigestStarting(false);
    }
  }

  async function handleRunAutopilot() {
    setAutopilotStarting(true);
    setAutopilotMsg("");
    try {
      const res = await fetch("/api/autopilot/run", { method: "POST" });
      const data = (await res.json()) as { started?: boolean; running?: boolean; message?: string; error?: string };
      if (!res.ok) throw new Error(data.error || data.message || "Could not start autopilot (is local bridge running?).");
      setAutopilotRunning(Boolean(data.running));
      setAutopilotMsg(data.message || "Autopilot started!");
    } catch (err) {
      setAutopilotMsg(err instanceof Error ? err.message : "Could not trigger autopilot.");
    } finally {
      setAutopilotStarting(false);
    }
  }

  useEffect(() => {
    if (recipientsLoaded) saveRecipients(recipients);
  }, [recipientsLoaded, recipients]);

  useEffect(() => {
    if (celebrationCount === null) return;
    const timer = window.setTimeout(() => setCelebrationCount(null), 2800);
    return () => window.clearTimeout(timer);
  }, [celebrationCount]);

  useEffect(() => {
    if (prospeoWaitUntil <= 0) {
      setProspeoWaitSeconds(0);
      return;
    }

    const updateRemaining = () => {
      const remaining = Math.max(0, Math.ceil((prospeoWaitUntil - Date.now()) / 1000));
      setProspeoWaitSeconds(remaining);
      if (remaining === 0) setProspeoWaitUntil(0);
    };
    updateRemaining();
    const timer = window.setInterval(updateRemaining, 1000);
    return () => window.clearInterval(timer);
  }, [prospeoWaitUntil]);

  useEffect(() => {
    fetch("/api/status")
      .then((response) => response.json())
      .then(setStatus)
      .catch(() => setStatus({ connected: false, email: null }));
  }, []);

  useEffect(() => {
    if (!status?.connected) {
      setSavedResumes({});
      setResumesLoaded(false);
      setResumeError("");
      return;
    }
    setSavedResumes({});
    setResumesLoaded(false);
    setResumeError("");
    fetch("/api/resumes", { cache: "no-store" })
      .then(async (response) => {
        const data: { resumes?: SavedResume[]; error?: string } = await response.json();
        if (!response.ok) throw new Error(data.error || "Could not load saved resumes.");
        const byRole: Partial<Record<OutreachRole, SavedResume>> = {};
        for (const resume of data.resumes || []) {
          if (resume.role === "sde1" || resume.role === "data-engineer" || resume.role === "ai-ml") byRole[resume.role] = resume;
        }
        setSavedResumes(byRole);
      })
      .catch((error: unknown) => {
        setResumeError(error instanceof Error ? error.message : "Could not load saved resumes.");
      })
      .finally(() => setResumesLoaded(true));
  }, [status?.connected]);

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

  useEffect(() => {
    const providers: ExternalEmailSearchProvider[] = ["getprospect", "prospeo"];
    providers.forEach((provider) => {
      fetch(`/api/email-search/${provider}`)
        .then(async (response) => {
          const data: { configured?: boolean; error?: string } = await response.json();
          if (!response.ok) throw new Error(data.error || `Could not check ${EMAIL_SEARCH_PROVIDER_LABELS[provider]} configuration.`);
          setProviderConfigured((current) => ({ ...current, [provider]: data.configured === true }));
        })
        .catch((error: unknown) => {
          setProviderConfigError((current) => ({
            ...current,
            [provider]: error instanceof Error ? error.message : `Could not check ${EMAIL_SEARCH_PROVIDER_LABELS[provider]} configuration.`,
          }));
        });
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
    setJobTemplateFields({ company_name: "", job_title: "", job_id: "", job_url: "" });
    const template = MESSAGE_TEMPLATES.find((item) => item.id === templateId);
    if (template) {
      setRoleId(template.role);
      setSubject(template.subjects[0]);
      setBody(template.body);
    }
  }

  function fillJobTemplateFields() {
    const values: Record<string, string> = {
      company_name: jobTemplateFields.company_name.trim(),
      job_title: jobTemplateFields.job_title.trim(),
      job_id: jobTemplateFields.job_id.trim(),
      job_url: jobTemplateFields.job_url.trim(),
    };
    const missingFields = Object.entries(values)
      .filter(([, value]) => !value)
      .map(([key]) => key.replace("_", " "));
    if (missingFields.length > 0) {
      setNotice({ type: "error", text: `Enter ${missingFields.join(", ")} before filling the template.` });
      return;
    }

    try {
      const url = new URL(values.job_url);
      if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("invalid protocol");
    } catch {
      setNotice({ type: "error", text: "Enter a valid HTTP or HTTPS job URL." });
      return;
    }

    setBody((current) => current.replace(
      /\{\{(job_title|company_name|job_id|job_url)\}\}/g,
      (_match, field: string) => values[field] ?? "",
    ));
    setNotice(null);
  }

  function addAttachments(files: FileList | null, input: HTMLInputElement) {
    const selected = Array.from(files ?? []);
    input.value = "";
    if (selected.length === 0) return;

    const supported = selected.filter((file) => getAttachmentMimeType(file.name) !== null);
    const unsupported = selected.length - supported.length;
    const nextAttachments = [...attachments, ...supported];
    const savedResumeBytes = attachSavedResume ? (savedResumes[roleId]?.file_size ?? 0) : 0;
    const totalBytes = nextAttachments.reduce((total, file) => total + file.size, savedResumeBytes);

    if (totalBytes > MAX_ATTACHMENT_BYTES) {
      setNotice({ type: "error", text: "Attachments, including the saved resume, must total 4 MB or less." });
      return;
    }

    setAttachments(nextAttachments);
    setNotice(
      unsupported > 0
        ? { type: "error", text: "Use PDF, DOC, DOCX, RTF, or TXT files for attachments." }
        : null,
    );
  }

  async function rephraseDraft() {
    if (!body.trim() || aiRephrasing) return;
    setAiRephrasing(true);
    setAiError("");
    try {
      const response = await fetch("/api/ai/rephrase", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: body, role: roleId }),
      });
      const data: { text?: string; error?: string } = await response.json();
      if (!response.ok || !data.text) throw new Error(data.error || "Could not rephrase this email.");
      setBody(data.text);
      setNotice({ type: "success", text: "Draft rephrased with Gemini. Review it before sending." });
    } catch (error) {
      setAiError(error instanceof Error ? error.message : "Could not rephrase this email.");
    } finally {
      setAiRephrasing(false);
    }
  }

  async function sendEmail(allowPreviouslySent = false, recipientOverride?: string[], skippedCount = 0) {
    const pending = recipientOverride ? { valid: [], invalid: [] } : parseRecipients(recipientInput);
    const allRecipients = recipientOverride ?? mergeRecipients(recipients, pending.valid);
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
    if (/\{\{(?:job_title|company_name|job_id|job_url)\}\}/.test(body)) {
      setNotice({ type: "error", text: "Replace all job-template placeholders before sending." });
      return;
    }

    setRecipients(allRecipients);
    setRecipientInput("");
    if (!recipientOverride) setRepeatSendPrompt(null);
    setSending(true);
    setNotice(null);

    try {
      const formData = new FormData();
      formData.append("recipients", JSON.stringify(allRecipients));
      formData.append("role", roleId);
      if (attachSavedResume && activeResume) formData.append("resumeRole", roleId);
      formData.append("allowPreviouslySent", String(allowPreviouslySent));
      formData.append("subject", subject);
      formData.append("body", body);
      for (const file of attachments) {
        formData.append("attachments", file, file.name);
      }

      const response = await fetch("/api/send", {
        method: "POST",
        body: formData,
      });
      const data: { error?: string; sentCount?: number; alreadySent?: string[] } = await response.json();

      if (response.status === 409 && Array.isArray(data.alreadySent) && data.alreadySent.length > 0) {
        const previouslySent = new Set(data.alreadySent.map((address) => address.toLowerCase()));
        setRepeatSendPrompt({
          previouslySent: data.alreadySent,
          newRecipients: allRecipients.filter((address) => !previouslySent.has(address.toLowerCase())),
          resendRecipients: data.alreadySent,
        });
        return false;
      }

      if (!response.ok) {
        if (typeof data.sentCount === "number" && data.sentCount > 0) {
          setRecipients(allRecipients.slice(Math.min(data.sentCount, allRecipients.length)));
        }

        setNotice({ type: "error", text: data.error || "Could not send email." });
        return false;
      } else {
        const totalAttachmentCount = attachments.length + (attachSavedResume && activeResume ? 1 : 0);
        setNotice({
          type: "success",
          text: `Sent separately to ${allRecipients.length} recipient${allRecipients.length === 1 ? "" : "s"}${skippedCount > 0 ? `; skipped ${skippedCount} previously contacted` : ""}${totalAttachmentCount > 0 ? ` with ${totalAttachmentCount} attachment${totalAttachmentCount === 1 ? "" : "s"}` : ""}.`,
        });
        setRecipients([]);
        setSubject("");
        setBody("");
        setSelectedTemplateId("");
        setJobTemplateFields({ company_name: "", job_title: "", job_id: "", job_url: "" });
        setAttachments([]);
        setRepeatSendPrompt(null);
        setCelebrationCount(allRecipients.length);
        return true;
      }
    } catch {
      setNotice({ type: "error", text: "Could not reach the server. Please try again." });
      return false;
    } finally {
      setSending(false);
    }
  }

  async function chooseRepeatSendAction(action: "skip" | "send-anyway") {
    if (!repeatSendPrompt || sending) return;
    if (action === "skip" && repeatSendPrompt.newRecipients.length === 0) {
      setRecipients([]);
      setRepeatSendPrompt(null);
      setNotice({
        type: "success",
        text: `Skipped ${repeatSendPrompt.previouslySent.length} previously contacted recipient${repeatSendPrompt.previouslySent.length === 1 ? "" : "s"}. Nothing new was sent.`,
      });
      return;
    }

    const recipientsToSend = action === "send-anyway"
      ? mergeRecipients(repeatSendPrompt.newRecipients, repeatSendPrompt.resendRecipients)
      : repeatSendPrompt.newRecipients;
    const skippedCount = action === "send-anyway"
      ? repeatSendPrompt.previouslySent.length - repeatSendPrompt.resendRecipients.length
      : repeatSendPrompt.previouslySent.length;
    await sendEmail(
      action === "send-anyway",
      recipientsToSend,
      skippedCount,
    );
  }

  function toggleRepeatRecipient(email: string) {
    setRepeatSendPrompt((current) => {
      if (!current) return current;
      const selected = current.resendRecipients.some((address) => address.toLowerCase() === email.toLowerCase());
      return {
        ...current,
        resendRecipients: selected
          ? current.resendRecipients.filter((address) => address.toLowerCase() !== email.toLowerCase())
          : [...current.resendRecipients, email],
      };
    });
  }

  function handleSendEmail(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void sendEmail();
  }

  async function disconnect() {
    await fetch("/api/disconnect", { method: "POST" });
    setStatus({ connected: false, email: null });
    setRecipients([]);
    setRecipientInput("");
    setAttachments([]);
    setNotice(null);
    setHunterResults([]);
    setHunterResultsSearchKey("");
    setHunterOrganization("");
    setHunterSearched(false);
    setHunterExhausted(false);
    setHunterMessage("");
    setHunterRecipientMessage("");
    setHunterError("");
  }

  function changeEmailSearchProvider(value: string) {
    if (value !== "hunter" && value !== "getprospect" && value !== "prospeo") return;
    setEmailSearchProvider(value);
    setHunterResults([]);
    setHunterResultsSearchKey("");
    setHunterOrganization("");
    setHunterSearched(false);
    setHunterExhausted(false);
    setHunterError("");
    setHunterMessage("");
    setHunterRecipientMessage("");
  }

  function getHunterSearchKey() {
    return JSON.stringify([
      emailSearchProvider,
      hunterDomain.trim().toLowerCase(),
      hunterJobTitle.trim().replace(/\s+/g, " ").toLowerCase(),
      emailSearchProvider === "hunter" ? hunterVerificationStatus : "",
      emailSearchProvider === "hunter" ? hunterKeyId : "",
      hunterExcludePreviouslyShown,
    ]);
  }

  function applyProspeoWait(seconds: number | null | undefined) {
    if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return false;
    setProspeoWaitUntil(Date.now() + Math.ceil(seconds) * 1000);
    return true;
  }

  function applyProspeoRateLimit(rateLimit: EmailSearchResponse["rateLimit"]) {
    if (!rateLimit) return false;
    if (rateLimit.dailyRequestsLeft === 0) {
      applyProspeoWait(rateLimit.dailyResetSeconds ?? 60);
      return true;
    }
    if (rateLimit.minuteRequestsLeft === 0) {
      applyProspeoWait(rateLimit.minuteResetSeconds ?? 60);
      return true;
    }
    return false;
  }

  async function loadHunterSearch(appendResults = false) {
    const searchKey = getHunterSearchKey();
    const shouldAppend = appendResults && hunterSearched && hunterResultsSearchKey === searchKey;
    setHunterSearching(true);
    setHunterError("");
    setHunterMessage("");
    setHunterRecipientMessage("");
    if (!shouldAppend) {
      setHunterSearched(false);
      setHunterExhausted(false);
      setHunterOrganization("");
      setHunterResults([]);
    }

    const pageResults: EmailSearchLead[] = [];
    let totalPagesScanned = 0;
    let totalSkipped = 0;
    let totalCredits = 0;
    let hasReportedCredits = false;
    let profilesProcessed = 0;
    let pendingProfiles = 0;
    let exhausted = false;
    let organization = hunterDomain;
    let warning = "";
    let requestError = "";
    let rateLimit: EmailSearchResponse["rateLimit"] = null;
    let requestCount = 0;
    let lastProspeoRequestAt = 0;

    try {
      const searchPath = emailSearchProvider === "hunter"
        ? "/api/hunter/search"
        : `/api/email-search/${emailSearchProvider}`;
      const requestLimit = emailSearchProvider === "prospeo" ? 20 : 1;
      for (let index = 0; index < requestLimit; index += 1) {
        if (emailSearchProvider === "prospeo" && lastProspeoRequestAt > 0) {
          const delay = 1100 - (Date.now() - lastProspeoRequestAt);
          if (delay > 0) await new Promise((resolve) => window.setTimeout(resolve, delay));
        }

        lastProspeoRequestAt = emailSearchProvider === "prospeo" ? Date.now() : 0;
        const response = await fetch(searchPath, {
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
        const data: EmailSearchResponse = await response.json();
        requestCount += 1;

        if (!response.ok) {
          const errorMessage = data.error || `${EMAIL_SEARCH_PROVIDER_LABELS[emailSearchProvider]} search failed.`;
          const queuedMessage = emailSearchProvider === "prospeo" && typeof data.pendingProfiles === "number"
            ? ` ${data.pendingProfiles} contacts remain queued.`
            : "";
          if (emailSearchProvider === "prospeo" && requestCount > 1) {
            requestError = `${errorMessage}${queuedMessage}`;
            if (response.status === 429) applyProspeoWait(data.retryAfterSeconds ?? 60);
            break;
          }
          if (emailSearchProvider === "prospeo" && response.status === 429) {
            applyProspeoWait(data.retryAfterSeconds ?? 60);
          }
          throw new Error(`${errorMessage}${queuedMessage}`);
        }

        pageResults.push(...(data.results || []));
        totalPagesScanned += data.pagesScanned || 0;
        totalSkipped += data.skippedExisting || 0;
        profilesProcessed += data.profilesProcessed || 0;
        pendingProfiles = data.pendingProfiles || 0;
        exhausted = Boolean(data.exhausted);
        organization = data.organization || data.domain || organization;
        warning = data.warning || warning;
        rateLimit = data.rateLimit || rateLimit;
        if (typeof data.creditsConsumed === "number") {
          totalCredits += data.creditsConsumed;
          hasReportedCredits = true;
        }

        const limitReached = emailSearchProvider === "prospeo" && applyProspeoRateLimit(data.rateLimit);
        if (emailSearchProvider !== "prospeo" || pendingProfiles === 0 || exhausted || limitReached) break;
        if (requestCount === requestLimit && pendingProfiles > 0 && rateLimit?.minuteRequestsLeft == null) {
          applyProspeoWait(rateLimit?.minuteResetSeconds ?? 60);
        }
        setHunterMessage(`Prospeo is processing contact ${profilesProcessed} of up to 20; ${pendingProfiles} remain queued.`);
      }

      if (emailSearchProvider === "prospeo" && lastProspeoRequestAt > 0) {
        const delay = 1100 - (Date.now() - lastProspeoRequestAt);
        if (delay > 0) await new Promise((resolve) => window.setTimeout(resolve, delay));
      }

      if (requestCount === 0) return;
      setHunterOrganization(organization);
      setHunterResults((current) => {
        const merged = shouldAppend ? [...current] : [];
        const knownEmails = new Set(merged.map((lead) => lead.email.toLowerCase()));
        for (const lead of pageResults) {
          const emailKey = lead.email.toLowerCase();
          if (knownEmails.has(emailKey)) continue;
          knownEmails.add(emailKey);
          merged.push(lead);
        }
        return merged;
      });
      setHunterResultsSearchKey(searchKey);
      setHunterExhausted(exhausted);
      setHunterSearched(true);
      const resultCount = pageResults.length;
      const providerLabel = EMAIL_SEARCH_PROVIDER_LABELS[emailSearchProvider];
      const summary = resultCount > 0
        ? `${shouldAppend ? "Loaded" : "Found"} ${resultCount} ${hunterExcludePreviouslyShown ? "new email" : "email"}${resultCount === 1 ? "" : "s"}.`
        : emailSearchProvider === "prospeo" && profilesProcessed > 0
          ? `Processed ${profilesProcessed} Prospeo profiles; no new verified emails were found.`
          : exhausted
            ? hunterExcludePreviouslyShown
              ? "No new emails remain for this search."
              : "No matching emails remain for this search."
            : "No new emails were found.";
      const details = emailSearchProvider === "prospeo"
        ? `${pendingProfiles} Prospeo contact${pendingProfiles === 1 ? "" : "s"} remain queued${totalSkipped > 0
          ? `; skipped ${totalSkipped} previously shown email${totalSkipped === 1 ? "" : "s"}`
          : ""}.`
        : hunterExcludePreviouslyShown
          ? `Scanned ${totalPagesScanned} ${providerLabel} page${totalPagesScanned === 1 ? "" : "s"} and skipped ${totalSkipped} previously shown email${totalSkipped === 1 ? "" : "s"}.`
          : `Scanned ${totalPagesScanned} ${providerLabel} page${totalPagesScanned === 1 ? "" : "s"}; previously shown emails were allowed.`;
      const creditDetails = hasReportedCredits
        ? `${providerLabel} reported ${totalCredits} credit${totalCredits === 1 ? "" : "s"} used.`
        : "";
      const rateDetails = emailSearchProvider === "prospeo" && rateLimit?.minuteRequestsLeft === 0
        ? "The minute enrichment quota is exhausted; queued contacts will be available after the reset."
        : emailSearchProvider === "prospeo" && rateLimit?.dailyRequestsLeft === 0
          ? "The daily enrichment quota is exhausted; queued contacts will be available after the reset."
          : "";
      setHunterMessage([summary, details, creditDetails, rateDetails, warning].filter(Boolean).join(" "));
      if (requestError) setHunterError(requestError);
    } catch (error) {
      setHunterError(error instanceof Error ? error.message : `Could not complete the ${EMAIL_SEARCH_PROVIDER_LABELS[emailSearchProvider]} search.`);
    } finally {
      if (emailSearchProvider === "prospeo" && lastProspeoRequestAt > 0) {
        const delay = 1100 - (Date.now() - lastProspeoRequestAt);
        if (delay > 0) await new Promise((resolve) => window.setTimeout(resolve, delay));
      }
      setHunterSearching(false);
    }
  }

  async function searchHunter(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const appendResults = hunterSearched && hunterResultsSearchKey === getHunterSearchKey();
    if (appendResults && hunterExhausted) {
      setHunterMessage("No more results remain for this search.");
      return;
    }
    if (emailSearchProvider === "hunter" && appendResults && !window.confirm(getSearchConfirmation(appendResults))) {
      return;
    }
    await loadHunterSearch(appendResults);
  }

  function getSearchConfirmation(appendResults: boolean) {
    return appendResults
      ? "Fetch up to 20 more results for this search? This may scan multiple pages and use Hunter credits."
      : "Search Hunter with the current filters? This may scan multiple pages and use credits.";
  }

  function refreshHunterSearch() {
    const appendResults = hunterSearched && hunterResultsSearchKey === getHunterSearchKey();
    if (appendResults && hunterExhausted) return;
    if (window.confirm(getSearchConfirmation(appendResults))) {
      void loadHunterSearch(appendResults);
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
      setHunterResultsSearchKey("");
      setHunterSearched(false);
      setHunterExhausted(false);
      setHunterResultsSearchKey("");
      setHunterExhausted(false);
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
    link.download = `${emailSearchProvider}-${fileDomain}-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const providerName = EMAIL_SEARCH_PROVIDER_LABELS[emailSearchProvider];
  const providerBatchSize = emailSearchProvider === "getprospect" ? 25 : 20;
  const selectedProviderConfigured = emailSearchProvider === "hunter"
    ? hunterApiKeys.find((key) => key.id === hunterKeyId)?.configured !== false
    : providerConfigured[emailSearchProvider] === true;
  const selectedTemplate = MESSAGE_TEMPLATES.find((template) => template.id === selectedTemplateId);
  const activeResume = savedResumes[roleId];
  const attachedBytes = attachments.reduce((total, file) => total + file.size, 0)
    + (attachSavedResume ? activeResume?.file_size ?? 0 : 0);

  return (
    <>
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

          <WorkspaceNav />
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

            {isOwner && (
              <>
            <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10, marginTop: 14 }}>
              <button
                type="button"
                onClick={() => void handleRunAutopilot()}
                disabled={autopilotStarting || autopilotRunning}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 8,
                  height: 40,
                  padding: "0 18px",
                  borderRadius: 12,
                  border: 0,
                  cursor: autopilotStarting || autopilotRunning ? "not-allowed" : "pointer",
                  fontWeight: 700,
                  fontSize: 13.5,
                  color: "#ffffff",
                  background: autopilotRunning
                    ? "linear-gradient(135deg,#0ea5e9,#6366f1)"
                    : "linear-gradient(135deg,#4f46e5,#059669)",
                  boxShadow: "0 10px 24px rgba(79,70,229,0.28)",
                  opacity: autopilotStarting ? 0.7 : 1,
                }}
              >
                <span style={{ fontSize: 14 }}>{autopilotRunning ? "⏳" : "⚡"}</span>
                <span>
                  {autopilotRunning
                    ? "Autopilot Running..."
                    : autopilotStarting
                      ? "Starting Autopilot..."
                      : "Run Daily Autopilot Now"}
                </span>
              </button>
              {autopilotLastRun && (
                <span
                  style={{
                    fontSize: 12,
                    fontWeight: 600,
                    color: "#334155",
                    background: "rgba(255,255,255,0.78)",
                    border: "1px solid rgba(148,163,184,0.35)",
                    padding: "6px 11px",
                    borderRadius: 999,
                  }}
                >
                  Last run: {autopilotLastRun.finished_at_ist || "—"} &middot; {autopilotLastRun.naukri_applied ?? 0} Naukri &middot; {autopilotLastRun.hiring_managers_emailed ?? 0} HMs &middot; {autopilotLastRun.external_links ?? 0} Links
                </span>
              )}
            </div>
            {autopilotMsg && (
              <p style={{ margin: "8px 0 0", fontSize: 12, fontWeight: 600, color: "#3730a3" }}>
                {autopilotMsg}
              </p>
            )}

            <div
              style={{
                marginTop: 14,
                padding: "12px 14px",
                borderRadius: 14,
                background: "rgba(255,255,255,0.78)",
                border: "1px solid rgba(99,102,241,0.22)",
                display: "flex",
                flexDirection: "column",
                gap: 8,
                maxWidth: 620,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 6 }}>
                <strong style={{ fontSize: 12.5, color: "#1e1b4b" }}>
                  Custom Check: Jobs + 10+ Hiring Managers (Email Only — No Auto-Connect)
                </strong>
                {digestLast && (
                  <span style={{ fontSize: 11, fontWeight: 600, color: "#475569" }}>
                    Last ({digestLast.hours}h): {digestLast.jobs_count ?? 0} jobs &middot; {digestLast.managers_count ?? 0} managers
                  </span>
                )}
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
                <input
                  type="text"
                  value={digestRole}
                  onChange={(e) => setDigestRole(e.target.value)}
                  placeholder="Role (e.g., Data Engineer)"
                  style={{ height: 34, width: 155, padding: "0 10px", borderRadius: 9, border: "1px solid #cbd5e1", fontSize: 12.5, background: "#fff", color: "#0f172a" }}
                />
                <label style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12, fontWeight: 600, color: "#334155" }}>
                  Past
                  <input
                    type="number"
                    min={1}
                    max={720}
                    value={digestHours}
                    onChange={(e) => setDigestHours(Math.max(1, Number(e.target.value) || 24))}
                    style={{ height: 34, width: 64, padding: "0 8px", borderRadius: 9, border: "1px solid #cbd5e1", fontSize: 12.5, background: "#fff", color: "#0f172a" }}
                  />
                  hrs
                </label>
                <label style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12, fontWeight: 600, color: "#334155" }}>
                  Min HMs
                  <input
                    type="number"
                    min={10}
                    max={30}
                    value={digestMinManagers}
                    onChange={(e) => setDigestMinManagers(Math.max(10, Number(e.target.value) || 10))}
                    style={{ height: 34, width: 58, padding: "0 8px", borderRadius: 9, border: "1px solid #cbd5e1", fontSize: 12.5, background: "#fff", color: "#0f172a" }}
                  />
                </label>
                <button
                  type="button"
                  onClick={() => void handleRunDigest()}
                  disabled={digestStarting || digestRunning}
                  style={{
                    height: 34,
                    padding: "0 14px",
                    borderRadius: 9,
                    border: 0,
                    cursor: digestStarting || digestRunning ? "not-allowed" : "pointer",
                    fontSize: 12.5,
                    fontWeight: 700,
                    color: "#fff",
                    background: "linear-gradient(135deg,#0284c7,#4f46e5)",
                  }}
                >
                  {digestRunning ? "Scanning & Emailing..." : digestStarting ? "Starting..." : "Check & Email Links + HMs"}
                </button>
              </div>
              <div style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>
                {[
                  { label: "2h", val: 2 },
                  { label: "6h", val: 6 },
                  { label: "12h", val: 12 },
                  { label: "24h", val: 24 },
                  { label: "3d", val: 72 },
                  { label: "7d", val: 168 },
                ].map((opt) => (
                  <button
                    key={opt.val}
                    type="button"
                    onClick={() => setDigestHours(opt.val)}
                    style={{
                      height: 24,
                      padding: "0 9px",
                      borderRadius: 999,
                      border: digestHours === opt.val ? "1px solid #4f46e5" : "1px solid #cbd5e1",
                      background: digestHours === opt.val ? "#eef2ff" : "#fff",
                      color: digestHours === opt.val ? "#3730a3" : "#475569",
                      fontSize: 11,
                      fontWeight: 700,
                      cursor: "pointer",
                    }}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
              {digestMsg && (
                <p style={{ margin: 0, fontSize: 12, fontWeight: 600, color: "#0369a1" }}>
                  {digestMsg}
                </p>
              )}
            </div>
              </>
            )}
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
                <p>Authorize Smart Mail to send messages and check replies to outreach sent here. You can disconnect at any time.</p>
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

                <form className="compose-form" onSubmit={handleSendEmail}>
                  <div className="form-field">
                    <div className="field-heading">
                      <label htmlFor="recipients">To</label>
                      <span className="field-caption">{recipients.length} saved · Sent separately; recipients cannot see each other</span>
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

                  {selectedTemplate && selectedTemplate.role !== "ai-ml"
                    && /\{\{(?:job_title|company_name|job_id|job_url)\}\}/.test(body) && (
                    <div className="form-field">
                      <div className="field-heading">
                        <span>Job details</span>
                        <span className="field-caption">Fill the template placeholders</span>
                      </div>
                      <label className="form-field" htmlFor="job-template-company">
                        <span className="field-heading"><span>Company name</span></span>
                        <input
                          id="job-template-company"
                          value={jobTemplateFields.company_name}
                          onChange={(event) => setJobTemplateFields((current) => ({ ...current, company_name: event.target.value }))}
                        />
                      </label>
                      <label className="form-field" htmlFor="job-template-title">
                        <span className="field-heading"><span>Job title</span></span>
                        <input
                          id="job-template-title"
                          value={jobTemplateFields.job_title}
                          onChange={(event) => setJobTemplateFields((current) => ({ ...current, job_title: event.target.value }))}
                        />
                      </label>
                      <label className="form-field" htmlFor="job-template-id">
                        <span className="field-heading"><span>Job ID</span></span>
                        <input
                          id="job-template-id"
                          value={jobTemplateFields.job_id}
                          onChange={(event) => setJobTemplateFields((current) => ({ ...current, job_id: event.target.value }))}
                          placeholder="Enter Not provided if unavailable"
                        />
                      </label>
                      <label className="form-field" htmlFor="job-template-url">
                        <span className="field-heading"><span>Job URL</span></span>
                        <input
                          id="job-template-url"
                          type="url"
                          value={jobTemplateFields.job_url}
                          onChange={(event) => setJobTemplateFields((current) => ({ ...current, job_url: event.target.value }))}
                          placeholder="https://..."
                        />
                      </label>
                      <button className="ai-rephrase-button" type="button" onClick={fillJobTemplateFields}>
                        Fill template details
                      </button>
                    </div>
                  )}

                  <div className="form-field">
                    <span className="field-heading">
                      <label htmlFor="message">Message</label>
                      <span className="field-caption">Plain text</span>
                    </span>
                    <textarea
                      id="message"
                      value={body}
                      onChange={(event) => setBody(event.target.value)}
                      placeholder="Write something thoughtful..."
                      required
                    />
                    {/\{\{(?:job_title|company_name|job_id|job_url)\}\}/.test(body) && (
                      <p className="field-caption">Fill in the job title, company, job ID, and job URL before sending.</p>
                    )}
                    <div className="ai-draft-tools">
                      <span>Your draft is sent to Google Gemini to generate a rephrased version.</span>
                      <button
                        className="ai-rephrase-button"
                        type="button"
                        onClick={() => void rephraseDraft()}
                        disabled={aiRephrasing || sending || !body.trim()}
                      >
                        {aiRephrasing ? "Rephrasing with Gemini..." : "Rephrase with AI"}
                      </button>
                    </div>
                    {aiError && <p className="ai-inline-error" role="alert">{aiError}</p>}
                  </div>

                  <div className="form-field attachment-field">
                    <div className="field-heading">
                      <label htmlFor="attachments">Attachments</label>
                      <span className="field-caption">{formatFileSize(attachedBytes)} / 4 MB</span>
                    </div>
                    <div className="saved-resume-attachment">
                      {activeResume ? (
                        <>
                          <span className="file-type-icon" aria-hidden="true">CV</span>
                          <span className="attachment-details">
                            <strong>{activeResume.file_name}</strong>
                            <span>{roleId === "sde1" ? "SDE-1" : roleId === "ai-ml" ? "AI/ML Engineer" : "Data Engineer"} saved resume · {formatFileSize(activeResume.file_size)}</span>
                          </span>
                          <label className="resume-attach-toggle" htmlFor="attach-saved-resume">
                            <input
                              id="attach-saved-resume"
                              type="checkbox"
                              checked={attachSavedResume}
                              onChange={(event) => {
                                if (event.target.checked) {
                                  const manualBytes = attachments.reduce((total, file) => total + file.size, 0);
                                  if (manualBytes + activeResume.file_size > MAX_ATTACHMENT_BYTES) {
                                    setNotice({ type: "error", text: "Attachments, including the saved resume, must total 4 MB or less." });
                                    return;
                                  }
                                }
                                setAttachSavedResume(event.target.checked);
                                setNotice(null);
                              }}
                            />
                            Attach
                          </label>
                        </>
                      ) : (
                        <span className="resume-status">
                          {resumeError || (resumesLoaded
                            ? <>No saved {roleId === "sde1" ? "SDE-1" : roleId === "ai-ml" ? "AI/ML Engineer" : "Data Engineer"} resume. <a href="/resumes">Upload one</a>.</>
                            : "Loading your saved resume...")}
                        </span>
                      )}
                    </div>
                    {resumeError && activeResume && <p className="resume-status resume-error" role="alert">{resumeError}</p>}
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
                        ? `${recipients.length} recipient${recipients.length === 1 ? "" : "s"} selected`
                        : "Your message will be sent securely"}
                    </span>
                    <button className="primary-button send-button" type="submit" disabled={sending} aria-busy={sending}>
                      {sending && <span className="button-spinner" aria-hidden="true" />}
                      <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m2 3 16 7-16 7 2.2-6.1L11 10l-6.8-.9L2 3Z" /></svg>
                      Send message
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

        {repeatSendPrompt && (
          <div className="repeat-send-backdrop">
            <section
              className="repeat-send-dialog"
              role="dialog"
              aria-modal="true"
              aria-labelledby="repeat-send-title"
              aria-describedby="repeat-send-description"
            >
              <div className="repeat-send-heading">
                <div>
                  <p className="eyebrow">SEND HISTORY</p>
                  <h2 id="repeat-send-title">These people were contacted before</h2>
                </div>
                <button
                  className="repeat-send-close"
                  type="button"
                  aria-label="Close resend options"
                  onClick={() => setRepeatSendPrompt(null)}
                  disabled={sending}
                >
                  x
                </button>
              </div>
              <p className="repeat-send-description" id="repeat-send-description">
                Previously contacted addresses are skipped unless you choose to send again. Remove any address you do not want to resend to.
              </p>
              <div className="repeat-send-list" aria-label="Previously contacted recipients">
                {repeatSendPrompt.previouslySent.map((email) => {
                  const willResend = repeatSendPrompt.resendRecipients.some(
                    (address) => address.toLowerCase() === email.toLowerCase(),
                  );
                  return (
                    <div className={`repeat-send-recipient ${willResend ? "" : "is-skipped"}`} key={email.toLowerCase()}>
                      <span className="repeat-recipient-email">{email}</span>
                      <span className="repeat-recipient-state">{willResend ? "Ready to resend" : "Will be skipped"}</span>
                      <button
                        className="repeat-recipient-toggle"
                        type="button"
                        onClick={() => toggleRepeatRecipient(email)}
                        disabled={sending}
                        aria-label={willResend ? `Skip resend to ${email}` : `Include ${email} in resend`}
                      >
                        {willResend ? "Remove" : "Include"}
                      </button>
                    </div>
                  );
                })}
              </div>
              <p className="repeat-send-new-count">
                {repeatSendPrompt.newRecipients.length > 0
                  ? `${repeatSendPrompt.newRecipients.length} new recipient${repeatSendPrompt.newRecipients.length === 1 ? "" : "s"} will be sent in either option.`
                  : "There are no new recipients in this batch."}
              </p>
              <div className="repeat-send-actions">
                <button
                  className="repeat-send-skip"
                  type="button"
                  onClick={() => void chooseRepeatSendAction("skip")}
                  disabled={sending}
                >
                  {sending
                    ? "Sending..."
                    : repeatSendPrompt.newRecipients.length > 0
                      ? `Skip previous and send ${repeatSendPrompt.newRecipients.length} new`
                      : "Skip previous emails"}
                </button>
                <button
                  className="primary-button"
                  type="button"
                  onClick={() => void chooseRepeatSendAction("send-anyway")}
                  disabled={sending || repeatSendPrompt.resendRecipients.length === 0}
                >
                  {sending ? "Sending..." : `Send anyway (${repeatSendPrompt.resendRecipients.length})`}
                </button>
              </div>
            </section>
          </div>
        )}

        <section className="hunter-card" aria-labelledby="hunter-title">
          <div className="hunter-heading">
            <div>
              <p className="eyebrow">EMAIL SEARCH · {providerName.toUpperCase()}</p>
              <h2 id="hunter-title">Find professional emails</h2>
              <p className="hunter-description">
                Search a company domain and job title, skip previously shown emails, and add contacts to the composer.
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
            <label className="form-field" htmlFor="email-search-provider">
              <span className="field-heading"><span>Provider</span></span>
              <select
                id="email-search-provider"
                value={emailSearchProvider}
                disabled={hunterSearching || hunterClearing}
                onChange={(event) => changeEmailSearchProvider(event.target.value)}
              >
                <option value="hunter">Hunter.io</option>
                <option value="getprospect">GetProspect</option>
                <option value="prospeo">Prospeo</option>
              </select>
            </label>
            <label className="form-field" htmlFor="hunter-domain">
              <span className="field-heading"><span>Company domain</span></span>
              <input
                id="hunter-domain"
                type="text"
                value={hunterDomain}
                disabled={hunterSearching || hunterClearing}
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
                disabled={hunterSearching || hunterClearing}
                onChange={(event) => setHunterJobTitle(event.target.value)}
                placeholder="Data Engineer"
                maxLength={100}
              />
            </label>
            {emailSearchProvider === "hunter" && (
              <>
                <label className="form-field" htmlFor="hunter-verification">
                  <span className="field-heading"><span>Verification status</span></span>
                  <select
                    id="hunter-verification"
                    value={hunterVerificationStatus}
                    disabled={hunterSearching || hunterClearing}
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
                    disabled={hunterSearching || hunterClearing}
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
              </>
            )}
            <button
              className="primary-button hunter-search-button"
              type="submit"
              disabled={
                hunterSearching
                || hunterClearing
                || !status?.connected
                || (emailSearchProvider === "hunter" && !hunterKeyId)
                || !selectedProviderConfigured
                || (emailSearchProvider === "prospeo" && prospeoWaitSeconds > 0)
                || (hunterSearched && hunterResultsSearchKey === getHunterSearchKey() && hunterExhausted)
              }
            >
              {prospeoWaitSeconds > 0 && emailSearchProvider === "prospeo"
                ? `Prospeo ready in ${formatWaitDuration(prospeoWaitSeconds)}`
                : hunterSearching
                ? "Searching..."
                : hunterSearched && hunterResultsSearchKey === getHunterSearchKey()
                  ? hunterExhausted
                    ? "No more results"
                    : `Find next ${providerBatchSize} results`
                  : `Search ${providerName}`}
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
              ? emailSearchProvider === "prospeo" && prospeoWaitSeconds > 0
                ? `Prospeo has reached a request limit. Try again in about ${formatWaitDuration(prospeoWaitSeconds)}; queued contacts are saved.`
                : emailSearchProvider === "hunter"
                ? hunterExcludePreviouslyShown
                  ? "Up to 20 new results per batch, fetched in 10-result pages. Finding more appends the next results; your Hunter plan and credits determine what is available."
                  : "Up to 20 results per batch, fetched in 10-result pages. Finding more appends the next results and may use Hunter credits."
                : emailSearchProvider === "getprospect"
                  ? providerConfigured.getprospect
                    ? "Up to 25 contacts per page. GetProspect may use one email credit for each newly revealed work address; only valid work emails are shown."
                    : providerConfigError.getprospect || (providerConfigured.getprospect === null
                      ? "Checking GetProspect configuration..."
                      : "Set GETPROSPECT_API_KEY in the server environment and restart the app to enable GetProspect.")
                  : providerConfigured.prospeo
                    ? "Prospeo enriches one person per request, paced at least one second apart. Each search page has up to 25 people; remaining contacts stay queued. Search may cost 1 credit per page plus 1 per verified email revealed. No phone numbers are requested."
                    : providerConfigError.prospeo || (providerConfigured.prospeo === null
                      ? "Checking Prospeo configuration..."
                      : "Set PROSPEO_API_KEY in the server environment and restart the app to enable Prospeo.")
              : "Connect Gmail above before searching. Previously shown emails are tracked per Google account."}
          </p>

          {hunterError && <p className="hunter-error" role="alert">{hunterError}</p>}
          {hunterMessage && <p className="hunter-cache-message" role="status">{hunterMessage}</p>}

          {hunterSearched && hunterResults.length === 0 && (
            <div className="hunter-empty-state">
              <span>{hunterExcludePreviouslyShown
                ? "No new email addresses were found. Previously shown emails are filtered out."
                : "No matching email addresses were found for this search."}</span>
              {!hunterExhausted && (
                <button className="refresh-search-button" type="button" onClick={refreshHunterSearch} disabled={hunterSearching || (emailSearchProvider === "prospeo" && prospeoWaitSeconds > 0)}>
                  {hunterSearching ? "Searching..." : `Find next batch (up to ${providerBatchSize})`}
                </button>
              )}
            </div>
          )}

          {hunterResults.length > 0 && (
            <div className="hunter-results">
              <div className="hunter-results-heading">
                <strong>{hunterResults.length} result{hunterResults.length === 1 ? "" : "s"} loaded</strong>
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
                  disabled={hunterSearching || (emailSearchProvider === "prospeo" && prospeoWaitSeconds > 0) || (hunterResultsSearchKey === getHunterSearchKey() && hunterExhausted)}
                >
                  {prospeoWaitSeconds > 0 && emailSearchProvider === "prospeo"
                    ? `Prospeo ready in ${formatWaitDuration(prospeoWaitSeconds)}`
                    : hunterSearching
                    ? "Searching..."
                    : hunterResultsSearchKey === getHunterSearchKey()
                      ? hunterExcludePreviouslyShown ? `Find next ${providerBatchSize} new` : `Find next ${providerBatchSize}`
                      : "Search current filters"}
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
      {celebrationCount !== null && (
        <div className="send-celebration" role="status" aria-live="polite">
          <div className="celebration-confetti" aria-hidden="true">
            {Array.from({ length: 56 }, (_, index) => (
              <span
                className="celebration-piece"
                key={index}
                style={{
                  left: `${(index * 41) % 100}%`,
                  backgroundColor: CONFETTI_COLORS[index % CONFETTI_COLORS.length],
                  animationDelay: `${(index % 9) * 45}ms`,
                  animationDuration: `${1.8 + (index % 6) * 0.12}s`,
                }}
              />
            ))}
          </div>
          <div className="celebration-card">
            <span className="celebration-check" aria-hidden="true">OK</span>
            <p className="eyebrow">MESSAGE DELIVERED</p>
            <h2>Batch sent!</h2>
            <p>{celebrationCount} email{celebrationCount === 1 ? "" : "s"} sent successfully.</p>
          </div>
        </div>
      )}
    </>
  );
}
