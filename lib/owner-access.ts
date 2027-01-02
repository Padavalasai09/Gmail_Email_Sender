const DEFAULT_OWNER_EMAILS = ["padavalasai851@gmail.com", "sainaidua09@gmail.com"];

export function getOwnerEmails(): Set<string> {
  const envRaw = process.env.AUTOPILOT_OWNER_EMAILS?.trim();
  const list = envRaw
    ? envRaw.split(",").map((e) => e.trim().toLowerCase()).filter(Boolean)
    : DEFAULT_OWNER_EMAILS;
  return new Set(list);
}

export function isOwnerEmail(email: string | null | undefined): boolean {
  if (!email) return false;
  return getOwnerEmails().has(email.trim().toLowerCase());
}
