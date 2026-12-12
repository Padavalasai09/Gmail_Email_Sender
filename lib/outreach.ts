export type OutreachRole = "sde1" | "data-engineer" | "ai-ml";

export type SavedJobPost = {
  id: string;
  role: OutreachRole;
  title: string;
  company: string;
  url: string;
  emails: string[];
  notes: string;
  createdAt: string;
};

const JOB_POSTS_KEY = "smart-mail-job-posts-v1";
const RECIPIENTS_KEY = "smart-mail-recipients-v1";
const LEGACY_RECIPIENTS_KEY = "smart-mail-role-recipients-v1";

export const OUTREACH_ROLES: { id: OutreachRole; label: string }[] = [
  { id: "sde1", label: "SDE-1" },
  { id: "data-engineer", label: "Data Engineer" },
  { id: "ai-ml", label: "AI/ML Engineer" },
];

export function extractEmails(value: string) {
  const matches = value.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) ?? [];
  return Array.from(new Map(matches.map((email) => [email.toLowerCase(), email])).values());
}

export function loadJobPosts(): SavedJobPost[] {
  try {
    const stored = localStorage.getItem(JOB_POSTS_KEY);
    const value: unknown = stored ? JSON.parse(stored) : [];
    return Array.isArray(value) ? value.filter(isSavedJobPost) : [];
  } catch {
    return [];
  }
}

export function saveJobPosts(posts: SavedJobPost[]) {
  localStorage.setItem(JOB_POSTS_KEY, JSON.stringify(posts));
}

export function loadRecipients(): string[] {
  try {
    const stored = localStorage.getItem(RECIPIENTS_KEY);
    if (stored !== null) return normalizeEmails(JSON.parse(stored));

    const legacy = localStorage.getItem(LEGACY_RECIPIENTS_KEY);
    const value: unknown = legacy ? JSON.parse(legacy) : null;
    const recipients = isRecord(value)
      ? normalizeEmails([...normalizeEmails(value.sde1), ...normalizeEmails(value["data-engineer"])])
      : [];
    saveRecipients(recipients);
    return recipients;
  } catch {
    return [];
  }
}

export function saveRecipients(recipients: string[]) {
  localStorage.setItem(RECIPIENTS_KEY, JSON.stringify(recipients));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeEmails(value: unknown) {
  if (!Array.isArray(value)) return [];
  return Array.from(new Map(
    value.filter((email): email is string => typeof email === "string")
      .map((email) => [email.toLowerCase(), email]),
  ).values());
}

function isSavedJobPost(value: unknown): value is SavedJobPost {
  if (!isRecord(value)) return false;
  return typeof value.id === "string"
    && (value.role === "sde1" || value.role === "data-engineer" || value.role === "ai-ml")
    && typeof value.title === "string"
    && typeof value.company === "string"
    && typeof value.url === "string"
    && Array.isArray(value.emails)
    && value.emails.every((email) => typeof email === "string")
    && typeof value.notes === "string"
    && typeof value.createdAt === "string";
}
