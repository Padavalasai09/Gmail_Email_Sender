import type { SupabaseConfig } from "@/lib/supabase-rest";

export function getEmailSearchCacheUrl(config: SupabaseConfig, userEmail: string, cacheKey?: string) {
  const url = new URL(`${config.url}/rest/v1/hunter_search_cache`);
  url.searchParams.set("user_email", `eq.${userEmail}`);
  if (cacheKey) url.searchParams.set("cache_key", `eq.${cacheKey}`);
  return url;
}

export function getEmailSearchSeenEmailsUrl(config: SupabaseConfig, userEmail: string, emails?: string[]) {
  const url = new URL(`${config.url}/rest/v1/hunter_seen_emails`);
  url.searchParams.set("user_email", `eq.${userEmail}`);
  if (emails) {
    url.searchParams.set("select", "email");
    const values = emails.map((email) => `"${email.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`);
    url.searchParams.set("email", `in.(${values.join(",")})`);
  }
  return url;
}
