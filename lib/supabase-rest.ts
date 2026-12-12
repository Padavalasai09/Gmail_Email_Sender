export type SupabaseConfig = {
  url: string;
  apiKey: string;
  legacyServiceRoleKey?: string;
};

export function getSupabaseConfig(): SupabaseConfig | null {
  const url = process.env.SUPABASE_URL?.trim().replace(/\/+$/, "");
  const secretKey = process.env.SUPABASE_SECRET_KEY?.trim();
  const legacyServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  const apiKey = secretKey || legacyServiceRoleKey;
  if (!url || !apiKey) return null;

  try {
    const parsedUrl = new URL(url);
    if (parsedUrl.protocol !== "https:" && parsedUrl.hostname !== "localhost") return null;
  } catch {
    return null;
  }

  return { url, apiKey, ...(secretKey ? {} : { legacyServiceRoleKey }) };
}

export function getSupabaseHeaders(config: SupabaseConfig, extraHeaders: Record<string, string> = {}) {
  return {
    Accept: "application/json",
    apikey: config.apiKey,
    Authorization: `Bearer ${config.legacyServiceRoleKey || config.apiKey}`,
    ...(config.legacyServiceRoleKey
      ? { Authorization: `Bearer ${config.legacyServiceRoleKey}` }
      : {}),
    ...extraHeaders,
  };
}

export function getOutreachHistoryUrl(config: SupabaseConfig, userEmail: string) {
  const url = getOutreachTableUrl(config);
  url.searchParams.set("user_email", `eq.${userEmail}`);
  return url;
}

export function getOutreachTableUrl(config: SupabaseConfig) {
  return new URL(`${config.url}/rest/v1/outreach_sent_emails`);
}

export function getOutreachContactsUrl(config: SupabaseConfig, userEmail: string) {
  const url = getOutreachContactsTableUrl(config);
  url.searchParams.set("user_email", `eq.${userEmail}`);
  return url;
}

export function getOutreachContactsTableUrl(config: SupabaseConfig) {
  return new URL(`${config.url}/rest/v1/outreach_contact_history`);
}

export function getPositiveRepliesTableUrl(config: SupabaseConfig) {
  return new URL(`${config.url}/rest/v1/outreach_positive_replies`);
}
