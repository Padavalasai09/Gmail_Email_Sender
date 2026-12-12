export type JobDiscoveryConnector = "greenhouse" | "lever" | "ashby" | "smartrecruiters";
export type JobSearchProvider = "adzuna" | "jooble" | "jsearch" | "remoteok";
export type JobSourcePlatform = JobDiscoveryConnector | JobSearchProvider;
export type JobCompanyCategory =
  | "product"
  | "saas"
  | "technology-mnc"
  | "fintech"
  | "cloud-ai"
  | "startup"
  | "other";
export type DiscoveredJobCategory = "sde1" | "data-engineer";
export type ExperienceStatus = "within-range" | "over-two-years" | "unspecified";

export type JobDiscoveryCompany = {
  id: string;
  name: string;
  domain: string | null;
  category: JobCompanyCategory;
};

export type JobDiscoverySource = {
  id: string;
  company_id: string;
  connector: JobDiscoveryConnector;
  board_key: string;
  active: boolean;
  last_synced_at?: string | null;
  created_at?: string;
  company?: JobDiscoveryCompany;
};

export type NormalizedJobPosting = {
  externalJobId: string;
  title: string;
  description: string;
  requiredSkills: string[];
  preferredSkills: string[];
  experienceText: string;
  experienceMin: number | null;
  experienceMax: number | null;
  experienceStatus: ExperienceStatus;
  employmentType: string;
  city: string;
  state: string;
  country: string;
  workMode: "remote" | "hybrid" | "on-site" | "unknown";
  postedAt: string | null;
  lastUpdatedAt: string | null;
  companyName: string;
  companyDomain: string;
  sourcePlatform: JobSourcePlatform;
  originalUrl: string;
  applicationUrl: string;
  status: "open";
  jobCategory: DiscoveredJobCategory | null;
  resumeRecommendation: string;
  matchScore: number;
  matchingSkills: string[];
  missingSkills: string[];
};

export type ConnectorResult = {
  postings: NormalizedJobPosting[];
  complete: boolean;
};

export const JOB_COMPANY_CATEGORIES: { id: JobCompanyCategory; label: string }[] = [
  { id: "product", label: "Product-based" },
  { id: "saas", label: "SaaS" },
  { id: "technology-mnc", label: "Technology MNC" },
  { id: "fintech", label: "FinTech" },
  { id: "cloud-ai", label: "Cloud and AI" },
  { id: "startup", label: "Startup" },
  { id: "other", label: "Other" },
];

export const JOB_DISCOVERY_CONNECTORS: { id: JobDiscoveryConnector; label: string; keyLabel: string }[] = [
  { id: "greenhouse", label: "Greenhouse", keyLabel: "Board token" },
  { id: "lever", label: "Lever", keyLabel: "Company site slug" },
  { id: "ashby", label: "Ashby", keyLabel: "Job board name" },
  { id: "smartrecruiters", label: "SmartRecruiters", keyLabel: "Company identifier" },
];

export const RESUME_SKILL_PROFILES: Record<DiscoveredJobCategory, { label: string; skills: string[] }> = {
  sde1: {
    label: "SDE Resume",
    skills: [
      "Python", "Java", "JavaScript", "TypeScript", "Node.js", "REST APIs",
      "SQL", "Data Structures and Algorithms", "Problem Solving", "Backend Development",
    ],
  },
  "data-engineer": {
    label: "Data Engineer Resume",
    skills: [
      "Python", "SQL", "PySpark", "Databricks", "Azure Data Factory", "Apache Spark",
      "Kafka", "Snowflake", "dbt", "ETL/ELT", "Data Pipelines",
    ],
  },
};

export function isJobCompanyCategory(value: unknown): value is JobCompanyCategory {
  return JOB_COMPANY_CATEGORIES.some((item) => item.id === value);
}

export function isJobDiscoveryConnector(value: unknown): value is JobDiscoveryConnector {
  return JOB_DISCOVERY_CONNECTORS.some((item) => item.id === value);
}

const SKILL_ALIASES: Record<string, string[]> = {
  "Data Structures and Algorithms": ["data structures", "algorithms", "dsa"],
  "Problem Solving": ["problem solving", "problem-solving"],
  "Backend Development": ["backend", "back-end", "server-side"],
  "REST APIs": ["rest api", "restful api", "restful service"],
  "Azure Data Factory": ["azure data factory", "adf"],
  "Apache Spark": ["apache spark", "spark"],
  "Data Pipelines": ["data pipeline", "data pipelines", "pipeline development"],
  "ETL/ELT": ["etl", "elt", "etl/elt"],
  "Node.js": ["node.js", "nodejs"],
  PySpark: ["pyspark"],
  dbt: ["dbt", "data build tool"],
  SQL: ["sql", "structured query language"],
};

const SDE_TITLE_SIGNALS = [
  "software engineer", "software developer", "software development engineer", "sde",
  "backend developer", "backend engineer", "back-end developer", "full stack",
  "frontend developer", "front-end developer", "graduate engineer trainee",
  "associate software", "junior software", "application developer",
];
const DATA_TITLE_SIGNALS = [
  "data engineer", "etl developer", "big data engineer", "azure data engineer",
  "analytics engineer", "data pipeline engineer",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function asIdentifier(value: unknown): string {
  if (typeof value === "string") return value.trim();
  return typeof value === "number" && Number.isSafeInteger(value) ? String(value) : "";
}

function asDate(value: unknown): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const date = new Date(typeof value === "number" && value > 0 && value < 1_000_000_000_000 ? value * 1000 : value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function stripHtml(value: string): string {
  return value
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|li|div|h[1-6])\s*>/gi, "\n")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function categoryFromTitle(title: string): DiscoveredJobCategory | null {
  const normalized = title.toLowerCase();
  if (DATA_TITLE_SIGNALS.some((signal) => normalized.includes(signal))) return "data-engineer";
  if (SDE_TITLE_SIGNALS.some((signal) => normalized.includes(signal))) return "sde1";
  return null;
}

function parseExperience(text: string): {
  experienceText: string;
  experienceMin: number | null;
  experienceMax: number | null;
  experienceStatus: ExperienceStatus;
} {
  const normalized = text.replace(/[–—]/g, "-");
  const rangeMatches = Array.from(normalized.matchAll(/(\d+(?:\.\d+)?)\s*(?:-|to)\s*(\d+(?:\.\d+)?)\s*\+?\s*(?:years?|yrs?)(?:\s+of\s+experience)?/gi));
  const numbers = rangeMatches.flatMap((match) => [Number(match[1]), Number(match[2])]);
  const plusMatches = Array.from(normalized.matchAll(/(\d+(?:\.\d+)?)\s*\+\s*(?:years?|yrs?)(?:\s+of\s+experience)?/gi));
  numbers.push(...plusMatches.map((match) => Number(match[1])));
  const exactMatches = Array.from(normalized.matchAll(/(?:at least|minimum of|min\.?)\s*(\d+(?:\.\d+)?)\s*(?:years?|yrs?)/gi));
  numbers.push(...exactMatches.map((match) => Number(match[1])));

  if (/\b(fresher|fresh graduate|new grad|entry[- ]level|graduate trainee|no experience required)\b/i.test(normalized)) {
    numbers.push(0, 2);
  }

  if (numbers.length === 0) {
    return { experienceText: "", experienceMin: null, experienceMax: null, experienceStatus: "unspecified" };
  }

  const experienceMin = Math.min(...numbers);
  const experienceMax = Math.max(...numbers);
  const matchedText = [
    ...rangeMatches.map((match) => match[0]),
    ...plusMatches.map((match) => match[0]),
    ...exactMatches.map((match) => match[0]),
  ];
  const experienceText = matchedText.length > 0
    ? Array.from(new Set(matchedText)).join("; ")
    : /\b(fresher|fresh graduate|new grad|entry[- ]level|graduate trainee|no experience required)\b/i.test(normalized)
      ? "Fresher / entry-level"
      : "";
  const experienceStatus = experienceMax > 2 ? "over-two-years" : "within-range";
  return { experienceText, experienceMin, experienceMax, experienceStatus };
}

function extractSkills(description: string, role: DiscoveredJobCategory | null): {
  requiredSkills: string[];
  preferredSkills: string[];
} {
  const lower = description.toLowerCase();
  const skills = role ? RESUME_SKILL_PROFILES[role].skills : [];
  const matched = skills.filter((skill) => {
    const aliases = SKILL_ALIASES[skill] || [skill.toLowerCase()];
    return aliases.some((alias) => lower.includes(alias.toLowerCase()));
  });
  const preferredIndex = lower.search(/preferred|nice to have|good to have|bonus|advantageous/i);
  if (preferredIndex < 0) return { requiredSkills: matched, preferredSkills: [] };
  const requiredSection = lower.slice(0, preferredIndex);
  return {
    requiredSkills: matched.filter((skill) => {
      const aliases = SKILL_ALIASES[skill] || [skill.toLowerCase()];
      return aliases.some((alias) => requiredSection.includes(alias.toLowerCase()));
    }),
    preferredSkills: matched.filter((skill) => {
      const aliases = SKILL_ALIASES[skill] || [skill.toLowerCase()];
      return aliases.some((alias) => lower.slice(preferredIndex).includes(alias.toLowerCase()));
    }),
  };
}

function getMatch(role: DiscoveredJobCategory | null, description: string) {
  if (!role) return { resumeRecommendation: "", matchScore: 0, matchingSkills: [], missingSkills: [] };
  const profile = RESUME_SKILL_PROFILES[role];
  const lower = description.toLowerCase();
  const matchingSkills = profile.skills.filter((skill) => {
    const aliases = SKILL_ALIASES[skill] || [skill.toLowerCase()];
    return aliases.some((alias) => lower.includes(alias.toLowerCase()));
  });
  const missingSkills = profile.skills.filter((skill) => !matchingSkills.includes(skill));
  const matchScore = Math.round((matchingSkills.length / profile.skills.length) * 100);
  return { resumeRecommendation: profile.label, matchScore, matchingSkills, missingSkills };
}

function getLocation(value: unknown): { city: string; state: string; country: string } {
  if (!isRecord(value)) return { city: "", state: "", country: "" };
  const raw = [value.name, value.city, value.region, value.country]
    .map(asText)
    .filter(Boolean);
  if (raw.length === 0) return { city: "", state: "", country: "" };
  const parts = raw[0].split(",").map((part) => part.trim()).filter(Boolean);
  return {
    city: asText(value.city) || parts[0] || "",
    state: asText(value.region) || parts[1] || "",
    country: asText(value.country) || parts[2] || "",
  };
}

function getWorkMode(text: string): NormalizedJobPosting["workMode"] {
  if (/\b(remote|work from home|distributed)\b/i.test(text)) return "remote";
  if (/\b(hybrid)\b/i.test(text)) return "hybrid";
  if (/\b(on[- ]site|in[- ]office|office based)\b/i.test(text)) return "on-site";
  return "unknown";
}

function normalizePosting(
  sourcePlatform: JobSourcePlatform,
  fields: {
    id: unknown;
    title: unknown;
    description: unknown;
    location: unknown;
    postedAt: unknown;
    updatedAt: unknown;
    employmentType: unknown;
    originalUrl: unknown;
    applicationUrl: unknown;
    workMode?: unknown;
    companyName?: unknown;
    companyDomain?: unknown;
  },
): NormalizedJobPosting | null {
  const title = asText(fields.title);
  const originalUrl = asText(fields.originalUrl);
  if (!title || !originalUrl) return null;
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(originalUrl);
  } catch {
    return null;
  }
  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") return null;

  const description = stripHtml(asText(fields.description)).slice(0, 30_000);
  const role = categoryFromTitle(title);
  if (!role) return null;
  const experience = parseExperience(`${title}\n${description}`);
  const jobText = `${title}\n${description}`;
  const location = getLocation(fields.location);
  const locationText = [
    location.city,
    location.state,
    location.country,
    asText(fields.location),
    asText(fields.workMode),
    jobText,
  ].join(" ");
  const mode = getWorkMode(locationText);
  const skills = extractSkills(description, role);
  const matching = getMatch(role, description);
  const applicationUrl = asText(fields.applicationUrl);
  let parsedApplicationUrl: URL | null = null;
  try {
    parsedApplicationUrl = applicationUrl ? new URL(applicationUrl) : null;
  } catch {
    parsedApplicationUrl = null;
  }
  if (parsedApplicationUrl && parsedApplicationUrl.protocol !== "https:" && parsedApplicationUrl.protocol !== "http:") {
    parsedApplicationUrl = null;
  }
  return {
    externalJobId: asIdentifier(fields.id),
    title,
    description,
    requiredSkills: skills.requiredSkills,
    preferredSkills: skills.preferredSkills,
    experienceText: experience.experienceText,
    experienceMin: experience.experienceMin,
    experienceMax: experience.experienceMax,
    experienceStatus: experience.experienceStatus,
    employmentType: asText(fields.employmentType),
    ...location,
    workMode: mode,
    postedAt: asDate(fields.postedAt),
    lastUpdatedAt: asDate(fields.updatedAt),
    companyName: asText(fields.companyName),
    companyDomain: asText(fields.companyDomain),
    sourcePlatform,
    originalUrl: parsedUrl.toString(),
    applicationUrl: parsedApplicationUrl?.toString() || parsedUrl.toString(),
    status: "open",
    jobCategory: role,
    ...matching,
  };
}

export function normalizeSearchProviderPosting(
  provider: JobSearchProvider,
  fields: Parameters<typeof normalizePosting>[1],
): NormalizedJobPosting | null {
  return normalizePosting(provider, fields);
}

export async function fetchConnectorPostings(source: JobDiscoverySource): Promise<ConnectorResult> {
  const key = encodeURIComponent(source.board_key);
  const signal = AbortSignal.timeout(20_000);
  let rawJobs: Record<string, unknown>[] = [];
  let complete = true;

  if (source.connector === "greenhouse") {
    const response = await fetch(`https://boards-api.greenhouse.io/v1/boards/${key}/jobs?content=true`, { cache: "no-store", signal });
    if (!response.ok) throw new Error(`Greenhouse returned HTTP ${response.status}.`);
    const payload: unknown = await response.json();
    if (!isRecord(payload) || !Array.isArray(payload.jobs)) throw new Error("Greenhouse returned an unexpected board response.");
    rawJobs = payload.jobs.filter(isRecord);
  } else if (source.connector === "lever") {
    const response = await fetch(`https://api.lever.co/v0/postings/${key}?mode=json`, { cache: "no-store", signal });
    if (!response.ok) throw new Error(`Lever returned HTTP ${response.status}.`);
    const payload: unknown = await response.json();
    if (!Array.isArray(payload)) throw new Error("Lever returned an unexpected postings response.");
    rawJobs = payload.filter(isRecord);
  } else if (source.connector === "ashby") {
    const response = await fetch(`https://api.ashbyhq.com/posting-api/job-board/${key}?includeCompensation=false`, { cache: "no-store", signal });
    if (!response.ok) throw new Error(`Ashby returned HTTP ${response.status}.`);
    const payload: unknown = await response.json();
    if (!isRecord(payload) || !Array.isArray(payload.jobs)) throw new Error("Ashby returned an unexpected job-board response.");
    rawJobs = payload.jobs.filter(isRecord);
  } else {
    const pageSize = 100;
    for (let offset = 0; offset < 5000; offset += pageSize) {
      const endpoint = new URL(`https://api.smartrecruiters.com/v1/companies/${key}/postings`);
      endpoint.searchParams.set("limit", String(pageSize));
      endpoint.searchParams.set("offset", String(offset));
      const response = await fetch(endpoint, { cache: "no-store", signal });
      if (!response.ok) throw new Error(`SmartRecruiters returned HTTP ${response.status}.`);
      const payload: unknown = await response.json();
      if (!isRecord(payload) || !Array.isArray(payload.content)) throw new Error("SmartRecruiters returned an unexpected postings response.");
      const page = payload.content.filter(isRecord);
      rawJobs.push(...page);
      const totalFound = typeof payload.totalFound === "number" ? payload.totalFound : null;
      if (page.length < pageSize || (totalFound !== null && rawJobs.length >= totalFound)) break;
      if (offset + pageSize >= 5000) complete = false;
    }
  }

  const postings = rawJobs.flatMap((raw) => {
    if (source.connector === "greenhouse") {
      const location = raw.location;
      return [normalizePosting(source.connector, {
        id: raw.id,
        title: raw.title,
        description: raw.content,
        location,
        postedAt: null,
        updatedAt: raw.updated_at,
        employmentType: raw.employment_type,
        originalUrl: raw.absolute_url,
        applicationUrl: raw.absolute_url,
      })].filter((posting): posting is NormalizedJobPosting => posting !== null);
    }
    if (source.connector === "lever") {
      const categories = isRecord(raw.categories) ? raw.categories : {};
      const createdAt = typeof raw.createdAt === "number" ? raw.createdAt : raw.createdAt;
      const workplaceType = asText(raw.workplaceType);
      return [normalizePosting(source.connector, {
        id: raw.id,
        title: raw.text,
        description: raw.descriptionPlain || raw.description,
        location: { name: categories.location },
        postedAt: createdAt,
        updatedAt: raw.updatedAt,
        employmentType: categories.commitment,
        originalUrl: raw.hostedUrl,
        applicationUrl: raw.applyUrl || raw.hostedUrl,
        workMode: workplaceType,
      })].filter((posting): posting is NormalizedJobPosting => posting !== null);
    }
    if (source.connector === "ashby") {
      return [normalizePosting(source.connector, {
        id: raw.id || raw.jobUrl,
        title: raw.title,
        description: raw.descriptionPlain || raw.descriptionHtml,
        location: { name: raw.location },
        postedAt: raw.publishedAt,
        updatedAt: raw.updatedAt,
        employmentType: raw.employmentType,
        originalUrl: raw.jobUrl,
        applicationUrl: raw.applyUrl || raw.jobUrl,
        workMode: raw.isRemote === true ? "remote" : raw.workplaceType,
      })].filter((posting): posting is NormalizedJobPosting => posting !== null);
    }
    const location = isRecord(raw.location) ? raw.location : {};
    return [normalizePosting(source.connector, {
      id: raw.id,
      title: raw.name,
      description: raw.jobAd || raw.shortDescription,
      location,
      postedAt: raw.releasedDate,
      updatedAt: raw.updatedDate,
      employmentType: raw.typeOfEmployment,
      originalUrl: raw.ref,
      applicationUrl: raw.applyUrl || raw.ref,
      workMode: raw.workplace,
    })].filter((posting): posting is NormalizedJobPosting => posting !== null);
  });

  return { postings, complete };
}
