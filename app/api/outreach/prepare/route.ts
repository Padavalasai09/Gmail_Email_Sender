import { NextRequest, NextResponse } from "next/server";
import { getGoogleAccountEmail } from "@/lib/google-session";
import { generateWithGemini, GeminiError } from "@/lib/gemini";
import { getRelevantRelatedTitles, normalizeCompanyDomain } from "@/lib/job-outreach";
import { getTemplateForRole } from "@/lib/outreach-templates";
import type { OutreachRole } from "@/lib/outreach";
import { getSupabaseConfig, getSupabaseHeaders } from "@/lib/supabase-rest";
import { isExtensionRequest, withExtensionCors } from "@/lib/extension-request";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Lead = {
  name: string;
  position: string;
  email: string;
  type: string;
  verificationStatus: string;
  confidence: number | null;
  provenance: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionsForSearch(request: NextRequest, body: Record<string, unknown>) {
  return {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: request.headers.get("cookie") || "",
    },
    body: JSON.stringify(body),
    cache: "no-store" as RequestCache,
    signal: AbortSignal.timeout(45_000),
  };
}

function getHunterCredential() {
  const jawaharKey = process.env.HUNTER_API_KEY_JAWAHAR?.trim() || process.env.HUNTER_API_KEY?.trim();
  if (jawaharKey) return { key: jawaharKey, keyId: "jawahar" };
  const saiKey = process.env.HUNTER_API_KEY_SAI?.trim() || process.env.HUNTER_API_KEY_2?.trim();
  return saiKey ? { key: saiKey, keyId: "sai" } : null;
}

function normalizeCompanyName(value: string) {
  return value.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function getShareableJobUrl(value: unknown, portal: unknown) {
  if (typeof value !== "string") return "";
  const url = new URL(value);
  const keepParams = typeof portal === "string" && portal.toLowerCase() === "indeed"
    ? ["jk", "vjk"]
    : ["jobId", "job_id", "id"];
  const retained = keepParams.flatMap((name) => {
    const values = url.searchParams.getAll(name);
    return values.map((entry) => [name, entry] as const);
  });
  url.search = "";
  url.hash = "";
  for (const [name, entry] of retained) url.searchParams.append(name, entry);
  return url.toString();
}

async function discoverCompanyDomain(company: string) {
  const credential = getHunterCredential();
  if (!credential) return { domain: "", keyId: "", error: "No Hunter key is configured to automatically identify the company's domain." };

  let response: Response;
  try {
    response = await fetch("https://api.hunter.io/v2/discover", {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "X-API-KEY": credential.key,
      },
      body: JSON.stringify({ organization: { name: [company] }, limit: 10 }),
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return { domain: "", keyId: "", error: "Could not reach Hunter's company-domain discovery service." };
  }

  let data: unknown;
  try { data = await response.json(); } catch {
    return { domain: "", keyId: "", error: "Hunter returned an unreadable company-domain response." };
  }
  if (!response.ok || !isRecord(data) || !Array.isArray(data.data)) {
    return { domain: "", keyId: "", error: "Hunter could not identify the employer's website from its company name." };
  }

  const exactMatches = data.data.flatMap((item) => {
    if (!isRecord(item) || typeof item.domain !== "string" || typeof item.organization !== "string") return [];
    if (normalizeCompanyName(item.organization) !== normalizeCompanyName(company)) return [];
    const domain = normalizeCompanyDomain(item.domain);
    return domain ? [{ domain }] : [];
  });
  const distinctDomains = Array.from(new Set(exactMatches.map((item) => item.domain)));
  if (distinctDomains.length !== 1) {
    return {
      domain: "",
      keyId: "",
      error: distinctDomains.length === 0
        ? `Hunter could not uniquely match "${company}" to an official company domain.`
        : `Hunter returned multiple possible domains for "${company}", so no company was selected.`,
    };
  }
  return { domain: distinctDomains[0], keyId: credential.keyId, error: "" };
}

export function OPTIONS(request: NextRequest) {
  return withExtensionCors(new NextResponse(null, { status: 204 }), request);
}

export async function POST(request: NextRequest) {
  const account = await getGoogleAccountEmail(request);
  if ("response" in account) return withExtensionCors(account.response, request);
  const accountEmail = account.email;

  let payload: unknown;
  try { payload = await request.json(); } catch {
    return withExtensionCors(NextResponse.json({ error: "The preparation request is invalid." }, { status: 400 }), request);
  }
  if (!isRecord(payload) || payload.confirmed !== true) {
    return withExtensionCors(NextResponse.json({ error: "Confirm the potentially billable contact search before preparing outreach." }, { status: 400 }), request);
  }

  const jobId = typeof payload.jobId === "string" ? payload.jobId.trim() : "";
  const supabaseConfig = getSupabaseConfig();
  if (!supabaseConfig) {
    return withExtensionCors(NextResponse.json({ error: "Supabase is not configured." }, { status: 503 }), request);
  }
  const supabase = supabaseConfig;
  if (!jobId) {
    return withExtensionCors(NextResponse.json({ error: "A captured job ID is required." }, { status: 400 }), request);
  }

  const capturedJobQueryUrl = new URL(`${supabase.url}/rest/v1/outreach_captured_jobs`);
  capturedJobQueryUrl.searchParams.set("id", `eq.${jobId}`);
  capturedJobQueryUrl.searchParams.set("user_email", `eq.${accountEmail}`);
  capturedJobQueryUrl.searchParams.set("select", "id,portal,title,company,company_domain,location,description,job_url,external_job_id,role");
  const jobResponse = await fetch(capturedJobQueryUrl, {
    headers: getSupabaseHeaders(supabase),
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
  if (!jobResponse.ok) {
    return withExtensionCors(NextResponse.json({ error: "Could not load the captured job." }, { status: 502 }), request);
  }
  const jobRows: unknown = await jobResponse.json();
  if (!Array.isArray(jobRows) || !isRecord(jobRows[0])) {
    return withExtensionCors(NextResponse.json({ error: "The captured job was not found." }, { status: 404 }), request);
  }
  const job = jobRows[0];
  const role: OutreachRole = job.role === "data-engineer" || job.role === "ai-ml"
    ? job.role
    : "sde1";
  const defaultTemplate = getTemplateForRole(role);
  const templateUrl = new URL(`${supabase.url}/rest/v1/outreach_email_templates`);
  templateUrl.searchParams.set("user_email", `eq.${accountEmail}`);
  templateUrl.searchParams.set("role", `eq.${role}`);
  templateUrl.searchParams.set("select", "subject,body");
  let templateResponse: Response;
  try {
    templateResponse = await fetch(templateUrl, {
      headers: getSupabaseHeaders(supabase),
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return withExtensionCors(NextResponse.json({ error: "Could not load the saved outreach template." }, { status: 502 }), request);
  }
  if (!templateResponse.ok) {
    console.error("[outreach-templates] prepare_load_failed", { status: templateResponse.status });
    return withExtensionCors(NextResponse.json({ error: "Could not load outreach templates. Run the updated outreach extension SQL migration." }, { status: 502 }), request);
  }
  const templateRows: unknown = await templateResponse.json();
  if (!Array.isArray(templateRows)) {
    return withExtensionCors(NextResponse.json({ error: "Template storage returned an unexpected response." }, { status: 502 }), request);
  }
  const savedTemplate = isRecord(templateRows[0]) ? templateRows[0] : null;
  const templateSubject = typeof savedTemplate?.subject === "string" ? savedTemplate.subject : defaultTemplate.subjects[0];
  const templateBody = typeof savedTemplate?.body === "string" ? savedTemplate.body : defaultTemplate.body;
  let domain = typeof job.company_domain === "string" ? job.company_domain.trim() : "";
  const company = typeof job.company === "string" ? job.company : "";
  let hunterKeyId = getHunterCredential()?.keyId || "jawahar";
  if (!domain) {
    const discovery = await discoverCompanyDomain(company);
    if (!discovery.domain) {
      return withExtensionCors(NextResponse.json({
        error: `${discovery.error} If needed, capture the job again and enter the company domain in the optional popup field.`,
      }, { status: 422 }), request);
    }
    domain = discovery.domain;
    hunterKeyId = discovery.keyId;

    const updateUrl = new URL(`${supabase.url}/rest/v1/outreach_captured_jobs`);
    updateUrl.searchParams.set("id", `eq.${jobId}`);
    updateUrl.searchParams.set("user_email", `eq.${accountEmail}`);
    let updateResponse: Response;
    try {
      updateResponse = await fetch(updateUrl, {
        method: "PATCH",
        headers: getSupabaseHeaders(supabase, {
          "Content-Type": "application/json",
          Prefer: "return=minimal",
        }),
        body: JSON.stringify({ company_domain: domain, updated_at: new Date().toISOString() }),
        cache: "no-store",
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      return withExtensionCors(NextResponse.json({ error: "The domain was identified, but could not be saved to the captured job." }, { status: 502 }), request);
    }
    if (!updateResponse.ok) {
      console.error("[job-capture] domain_save_failed", { status: updateResponse.status });
      return withExtensionCors(NextResponse.json({ error: "The domain was identified, but could not be saved to the captured job." }, { status: 502 }), request);
    }
    job.company_domain = domain;
  }
  const title = typeof job.title === "string" ? job.title : "";
  const description = typeof job.description === "string" ? job.description : "";
  const origin = new URL(request.url).origin;
  const providers = [
    { name: "hunter", path: "/api/hunter/search", body: (jobTitles: string[]) => ({ domain, jobTitles, verificationStatus: "", hunterKeyId, excludePreviouslyShown: true }) },
    { name: "getprospect", path: "/api/email-search/getprospect", body: (jobTitles: string[]) => ({ domain, jobTitles, excludePreviouslyShown: true }) },
    { name: "prospeo", path: "/api/email-search/prospeo", body: (jobTitles: string[]) => ({ domain, jobTitles, excludePreviouslyShown: true }) },
  ];
  const talentTitles = [
    "Talent Acquisition Partner",
    "Talent Acquisition Manager",
    "Technical Recruiter",
    "Recruiter",
  ];
  const priorityTitles: Record<OutreachRole, string[]> = {
    "data-engineer": [
      "Data Engineering Manager",
      "Data Manager",
      "Data Platform Manager",
      "Director of Data",
      ...talentTitles,
    ],
    "ai-ml": [
      "AI/ML Manager",
      "Machine Learning Manager",
      "Head of AI",
      "Director of Machine Learning",
      ...talentTitles,
    ],
    sde1: [
      "Software Engineering Manager",
      "Engineering Manager",
      "Software Development Manager",
      "Director of Engineering",
      ...talentTitles,
    ],
  };
  const fallbackTitles: Record<OutreachRole, string[]> = {
    "data-engineer": ["Senior Data Engineer", "Lead Data Engineer", "Staff Data Engineer", "Data Engineer"],
    "ai-ml": ["Senior Machine Learning Engineer", "Machine Learning Engineer", "AI Engineer", "Computer Vision Engineer"],
    sde1: ["Senior Software Engineer", "Staff Software Engineer", "Senior SDE", "Software Engineer", "Tech Lead"],
  };
  const providerErrors: string[] = [];
  const searchedEmails = new Set<string>();

  async function searchContacts(jobTitles: string[]) {
    if (jobTitles.length === 0) return [];
    const found: Lead[] = [];
    for (const provider of providers) {
      try {
        const response = await fetch(
          `${origin}${provider.path}`,
          optionsForSearch(request, provider.body(jobTitles)),
        );
        const data: unknown = await response.json();
        if (!response.ok) {
          providerErrors.push(isRecord(data) && typeof data.error === "string"
            ? `${provider.name}: ${data.error}`
            : `${provider.name}: search failed`);
          continue;
        }
        if (!isRecord(data) || !Array.isArray(data.results)) continue;
        for (const item of data.results) {
          if (!isRecord(item) || typeof item.email !== "string") continue;
          const email = item.email.trim();
          const normalizedEmail = email.toLowerCase();
          if (!email || searchedEmails.has(normalizedEmail)) continue;
          searchedEmails.add(normalizedEmail);
          found.push({
            name: typeof item.name === "string" ? item.name : "Name unavailable",
            position: typeof item.position === "string" ? item.position : "",
            email,
            type: typeof item.type === "string" ? item.type : "unknown",
            verificationStatus: typeof item.verificationStatus === "string" ? item.verificationStatus : "unknown",
            confidence: typeof item.confidence === "number" ? item.confidence : null,
            provenance: provider.name,
          });
        }
      } catch {
        providerErrors.push(`${provider.name}: search request failed`);
      }
    }
    return found;
  }

  async function excludePreviouslyContacted(candidates: Lead[]) {
    if (candidates.length === 0) return [];
    const contactUrl = new URL(`${supabase.url}/rest/v1/outreach_contact_history`);
    contactUrl.searchParams.set("user_email", `eq.${accountEmail}`);
    const contactValues = candidates.map((lead) =>
      `"${lead.email.toLowerCase().replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`,
    );
    contactUrl.searchParams.set("recipient_email", `in.(${contactValues.join(",")})`);
    contactUrl.searchParams.set("select", "recipient_email");

    let response: Response;
    try {
      response = await fetch(contactUrl, {
        headers: getSupabaseHeaders(supabase),
        cache: "no-store",
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new Error("Could not check previous recipients before preparing outreach.");
    }
    if (!response.ok) {
      throw new Error("Could not read previous recipient history. Verify the outreach SQL setup.");
    }
    let rows: unknown;
    try { rows = await response.json(); } catch {
      throw new Error("Previous recipient history returned unreadable data.");
    }
    if (!Array.isArray(rows)) throw new Error("Previous recipient history returned an unexpected response.");
    const previouslyContacted = new Set(rows.flatMap((row) =>
      isRecord(row) && typeof row.recipient_email === "string"
        ? [row.recipient_email.toLowerCase()]
        : [],
    ));
    return candidates.filter((lead) => !previouslyContacted.has(lead.email.toLowerCase()));
  }

  let candidates: Lead[] = [];
  let leads: Lead[] = [];
  let excludedPreviouslyContacted = 0;
  let searchStage: "manager-and-talent" | "engineering-fallback" | "related-role-fallback" = "manager-and-talent";
  let relatedTitlesSearched: string[] = [];
  try {
    candidates = await searchContacts(priorityTitles[role]);
    leads = await excludePreviouslyContacted(candidates);
    excludedPreviouslyContacted += candidates.length - leads.length;
    if (leads.length === 0) {
      candidates = await searchContacts(fallbackTitles[role]);
      leads = await excludePreviouslyContacted(candidates);
      excludedPreviouslyContacted += candidates.length - leads.length;
      searchStage = "engineering-fallback";
    }
    if (leads.length === 0) {
      const alreadySearched = new Set([...priorityTitles[role], ...fallbackTitles[role]].map((item) => item.toLowerCase()));
      relatedTitlesSearched = getRelevantRelatedTitles(role, title, description)
        .filter((item) => !alreadySearched.has(item.toLowerCase()));
      candidates = await searchContacts(relatedTitlesSearched);
      leads = await excludePreviouslyContacted(candidates);
      excludedPreviouslyContacted += candidates.length - leads.length;
      searchStage = "related-role-fallback";
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not check previous recipients.";
    return withExtensionCors(NextResponse.json({ error: message }, { status: 502 }), request);
  }

  if (leads.length === 0) {
    return withExtensionCors(NextResponse.json({
      error: "No new contacts were found after searching managers, talent teams, direct role engineers, and related job-description roles.",
      providerErrors,
      job,
      searchStage,
      relatedTitlesSearched,
    }, { status: 404 }), request);
  }

  const resumeUrl = new URL(`${supabase.url}/rest/v1/outreach_resumes`);
  resumeUrl.searchParams.set("user_email", `eq.${accountEmail}`);
  resumeUrl.searchParams.set("role", `eq.${role}`);
  resumeUrl.searchParams.set("select", "role,file_name,mime_type,file_size,uploaded_at");
  const resumeResponse = await fetch(resumeUrl, {
    headers: getSupabaseHeaders(supabase),
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
  let resume: Record<string, unknown> | null = null;
  if (resumeResponse.ok) {
    const resumeRows: unknown = await resumeResponse.json();
    if (Array.isArray(resumeRows) && isRecord(resumeRows[0])) resume = resumeRows[0];
  }

  const roleLabel = role === "data-engineer" ? "Data Engineer" : role === "ai-ml" ? "AI/ML Engineer" : "SDE-1";
  const jobCompany = typeof job.company === "string" ? job.company : "your organization";
  const shareableJobUrl = getShareableJobUrl(job.job_url, job.portal);
  const externalJobId = typeof job.external_job_id === "string" ? job.external_job_id.trim() : "";
  const resolvedJobTitle = title || "Data Engineer";
  const jobDetailsValues: Record<string, string> = {
    company_name: jobCompany,
    job_title: resolvedJobTitle,
    job_id: externalJobId || "Not provided",
    job_url: shareableJobUrl || "Not provided",
  };
  const replaceTemplateTags = (value: string) => value.replace(
    /\{\{\s*(company_name|job_title|job_id|job_url)\s*\}\}/g,
    (_match, field: string) => jobDetailsValues[field] ?? "",
  );
  const subject = replaceTemplateTags(templateSubject);
  const usesJobDetailTemplate = /\{\{\s*job_title\s*\}\}/.test(templateBody);
  let draft = replaceTemplateTags(templateBody);
  if (!usesJobDetailTemplate) {
    const postingDetails = [
      shareableJobUrl ? `Job posting: ${shareableJobUrl}` : "",
      externalJobId ? `Job ID: ${externalJobId}` : "",
    ].filter(Boolean);
    if (postingDetails.length > 0) draft = `${draft.trim()}\n\n${postingDetails.join("\n")}`;
  }
  const jobDetails = [
    "Job Details:",
    `- Company: ${jobCompany}`,
    `- Position: ${resolvedJobTitle}`,
    `- Job ID: ${externalJobId || "Not provided"}`,
    `- Job URL: ${shareableJobUrl || "Not provided"}`,
  ];

  if (process.env.GEMINI_API_KEY) {
    const prompt = [
      `Lightly personalize the existing outreach template for the job below. Preserve the candidate's factual claims, name, experience, skills, contact details, and signature. Do not invent qualifications or recipient details. ${usesJobDetailTemplate ? "Preserve the exact Company, Position, Job ID, and Job URL lines in the Job Details section." : "Keep the job posting URL and ID exactly as written."} Return only the complete email body, with no subject line or explanation.`,
      `Target role: ${roleLabel}`,
      `Job title: ${title}`,
      `Company: ${jobCompany}`,
      `Location: ${typeof job.location === "string" ? job.location : ""}`,
      `Job description: ${typeof job.description === "string" ? job.description.slice(0, 6_000) : ""}`,
      "",
      "Existing role template with job details:",
      draft,
    ].join("\n");
    try {
      const personalized = await generateWithGemini(prompt);
      if (personalized.trim()) {
        draft = personalized.trim();
      } else {
        providerErrors.push("gemini: personalization returned an empty draft; the existing template was kept");
      }
    } catch (error) {
      if (error instanceof GeminiError) providerErrors.push(`gemini: ${error.message}`);
    }
  }

  if (usesJobDetailTemplate) {
    const missingJobDetails = jobDetails.filter((detail) => !draft.includes(detail));
    if (missingJobDetails.length > 0) {
      draft = `${draft.trim()}\n\n${missingJobDetails.join("\n")}`;
    }
  } else {
    if (shareableJobUrl && !draft.includes(shareableJobUrl)) draft = `${draft.trim()}\n\nJob posting: ${shareableJobUrl}`;
    if (externalJobId && !draft.includes(externalJobId)) draft = `${draft.trim()}\nJob ID: ${externalJobId}`;
  }

  return withExtensionCors(NextResponse.json({
    job,
    role,
    leads,
    excludedPreviouslyContacted,
    searchStage,
    relatedTitlesSearched,
    subject,
    draft,
    resume,
    providerErrors,
  }), request);
}
