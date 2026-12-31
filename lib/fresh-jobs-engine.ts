import crypto from "crypto";

export type FreshJobSourceId =
  | "startup_ats"
  | "hn_search"
  | "hackernews"
  | "remotive"
  | "remoteok"
  | "himalayas"
  | "arbeitnow"
  | "jobicy"
  | "weworkremotely"
  | "workingnomads"
  | "jsearch"
  | "adzuna"
  | "jooble";

export type OrgSizeCategory = "small-scale" | "startup" | "mid-size" | "enterprise" | "unknown";
export type FreshJobExpMode = "strict" | "overlap" | "include-unspecified";

export type FreshJobSourceInfo = {
  id: FreshJobSourceId;
  label: string;
  kind: "public" | "api_key";
  configured: boolean;
  small_org_focus: boolean;
  description: string;
};

export type FreshJobSourceStat = {
  source: FreshJobSourceId;
  label: string;
  status: "pending" | "running" | "ok" | "skipped" | "error";
  fetched_count: number;
  within_hours_count: number;
  matched_count: number;
  message: string;
};

export type FreshJobResult = {
  job_key: string;
  title: string;
  company: string;
  org_size: OrgSizeCategory;
  org_size_reason: string;
  location: string;
  workplace_type: string;
  experience_required: string;
  experience_min: number | null;
  experience_max: number | null;
  experience_match_status: "exact" | "overlap" | "unspecified";
  required_skills: string[];
  matching_skills: string[];
  match_score: number;
  source: FreshJobSourceId;
  source_label: string;
  posted_at: string;
  age_hours: number;
  apply_url: string;
  original_url: string;
  emails: string[];
  snippet: string;
  salary: string;
  is_matched: boolean;
  unmatched_reasons: string[];
  checked_at: string;
};

export type FreshJobLogEntry = {
  level: "info" | "success" | "warn" | "error" | "skip";
  message: string;
  timestamp: string;
};

export type FreshJobScanInput = {
  role: string;
  min_experience: number;
  max_experience: number;
  hours: number;
  location: string;
  include_remote_global: boolean;
  strict_title_match: boolean;
  exp_mode: FreshJobExpMode;
  small_orgs_only: boolean;
  sources: FreshJobSourceId[];
  skills: string[];
};

type RawJobItem = {
  title: string;
  company: string;
  location: string;
  workplace_type: string;
  description: string;
  posted_at: Date | null;
  apply_url: string;
  original_url: string;
  salary?: string;
  company_type?: string;
  emails?: string[];
};

const USER_AGENT = "SmartMailFreshJobs/2.0 (Vercel serverless job discovery)";

const SOURCE_CATALOG: Array<{
  id: FreshJobSourceId;
  label: string;
  kind: "public" | "api_key";
  small_org_focus: boolean;
  description: string;
}> = [
  { id: "startup_ats", label: "Startup ATS Boards (30+)", kind: "public", small_org_focus: true, description: "Direct official Ashby, Lever & Greenhouse boards for India, Data & AI startups." },
  { id: "hn_search", label: "HN Hiring Search", kind: "public", small_org_focus: true, description: "Live Algolia search across Hacker News stories & comments for direct founder emails." },
  { id: "hackernews", label: "HN Who is Hiring", kind: "public", small_org_focus: true, description: "Ask HN: Who is hiring? thread posts with direct founder/hiring emails." },
  { id: "remotive", label: "Remotive", kind: "public", small_org_focus: true, description: "Role-targeted public feed of remote startups & small tech teams." },
  { id: "remoteok", label: "Remote OK", kind: "public", small_org_focus: true, description: "Live remote & startup tech jobs with direct apply links." },
  { id: "himalayas", label: "Himalayas", kind: "public", small_org_focus: true, description: "Role-targeted search + fresh feed of startup-friendly remote companies." },
  { id: "arbeitnow", label: "Arbeitnow", kind: "public", small_org_focus: true, description: "Scaled feed of startup & remote tech roles with exact timestamps." },
  { id: "jobicy", label: "Jobicy", kind: "public", small_org_focus: true, description: "Curated remote tech startup postings." },
  { id: "weworkremotely", label: "We Work Remotely", kind: "public", small_org_focus: true, description: "RSS feeds for backend, full-stack, devops & remote-first companies." },
  { id: "workingnomads", label: "Working Nomads", kind: "public", small_org_focus: true, description: "Remote startup & boutique tech roles." },
  { id: "jsearch", label: "JSearch (Google Jobs)", kind: "api_key", small_org_focus: false, description: "Aggregates LinkedIn, Indeed, Naukri, Wellfound, Cutshort & company portals." },
  { id: "adzuna", label: "Adzuna India", kind: "api_key", small_org_focus: false, description: "Multi-query scaled Indian listings including regional & small/mid employers." },
  { id: "jooble", label: "Jooble India", kind: "api_key", small_org_focus: false, description: "Multi-query scaled Indian regional & startup listings." },
];

const SOURCE_LABELS = Object.fromEntries(SOURCE_CATALOG.map((s) => [s.id, s.label])) as Record<FreshJobSourceId, string>;

export function isSourceConfigured(id: FreshJobSourceId): boolean {
  if (id === "jsearch") return Boolean(process.env.RAPIDAPI_KEY?.trim());
  if (id === "adzuna") return Boolean(process.env.ADZUNA_APP_ID?.trim() && process.env.ADZUNA_APP_KEY?.trim());
  if (id === "jooble") return Boolean(process.env.JOOBLE_API_KEY?.trim());
  return true;
}

export function listFreshJobSources(): FreshJobSourceInfo[] {
  return SOURCE_CATALOG.map((s) => ({
    ...s,
    configured: isSourceConfigured(s.id),
  }));
}

function stripHtml(raw: string): string {
  if (!raw) return "";
  return raw
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&#x27;/gi, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
    .replace(/<(?:br|p|\/p|div|\/div|li|\/li|h[1-6]|\/h[1-6])\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/[ \t\r\f\v]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function extractEmails(text: string): string[] {
  if (!text) return [];
  const normalized = text
    .replace(/\s*(?:\[|\(|<)\s*at\s*(?:\]|\)|>)\s*/gi, "@")
    .replace(/\s*(?:\[|\(|<)\s*dot\s*(?:\]|\)|>)\s*/gi, ".");
  const seen = new Set<string>();
  const out: string[] = [];
  const blocked = [
    "noreply", "no-reply", "example.com", "sentry.io", "wixpress",
    "accommodations@", "accommodation@", "accessibility@", "ada@",
    "privacy@", "security@", "legal@", "dpo@", "gdpr@", "compliance@",
    "abuse@", "press@", "media@", "webmaster@", "postmaster@",
    "unsubscribe@", "candidate.support@", "helpdesk@", "support@",
  ];
  const re = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(normalized)) !== null) {
    const email = m[0].trim().replace(/[.,;:)]+$/, "");
    const low = email.toLowerCase();
    if (/\.(png|jpg|jpeg|gif|svg|webp)$/.test(low)) continue;
    if (blocked.some((b) => low.includes(b))) continue;
    if (!seen.has(low)) {
      seen.add(low);
      out.push(email);
      if (out.length >= 6) break;
    }
  }
  return out;
}

function extractFirstUrl(text: string): string | null {
  const m = text.match(/https?:\/\/[^\s<>"')\]]+/);
  if (!m) return null;
  const u = m[0].replace(/[.,;:)]+$/, "");
  return u.length >= 12 ? u : null;
}

function parseTimestamp(value: unknown): Date | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") {
    const ms = value > 1e12 ? value : value * 1000;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const s = String(value).trim();
  if (!s) return null;
  if (/^\d{10,13}$/.test(s)) return parseTimestamp(Number(s));
  const parsed = Date.parse(s);
  if (Number.isFinite(parsed)) return new Date(parsed);

  const low = s.toLowerCase();
  const now = Date.now();
  if (low.includes("just now") || low.includes("today")) return new Date(now);
  const rel = low.match(/(\d+)\s*(minute|min|hour|hr|day|week)/);
  if (rel) {
    const qty = Number(rel[1]);
    const unit = rel[2];
    if (unit.startsWith("min")) return new Date(now - qty * 60_000);
    if (unit.startsWith("h")) return new Date(now - qty * 3_600_000);
    if (unit.startsWith("d")) return new Date(now - qty * 86_400_000);
    if (unit.startsWith("w")) return new Date(now - qty * 604_800_000);
  }
  return null;
}

const ENTERPRISE_RE = /\b(tcs|tata consultancy|infosys|wipro|accenture|cognizant|capgemini|hcl(?:\s+tech)?|tech mahindra|ltimindtree|lti|mindtree|mphasis|persistent systems|hexaware|birlasoft|cyient|zensar|amazon|aws|google|alphabet|microsoft|meta|facebook|apple|netflix|nvidia|intel|amd|qualcomm|ibm|oracle|sap|salesforce|adobe|cisco|vmware|broadcom|dell|hp\b|hewlett packard|red hat|deloitte|ey\b|ernst\s*&?\s*young|pwc|pricewaterhouse|kpmg|mckinsey|bcg|bain|walmart|target|jpmorgan|jp morgan|goldman sachs|morgan stanley|barclays|hsbc|citi\b|citibank|wells fargo|american express|amex|visa|mastercard|paypal|stripe|uber|airbnb|linkedin|flipkart|myntra|meesho|ola\b|swiggy|zomato|paytm|phonepe|razorpay|cred\b|nykaa|byju|reliance|jio\b|airtel|bharti|vodafone|siemens|bosch|philips|ge\b|general electric|honeywell|lockheed|boeing|samsung|sony|lg\b|huawei|shopify|atlassian|snowflake|databricks|servicenow|workday|intuit|autodesk|palantir|doordash|spotify|tiktok|bytedance|snap\b|ericsson|nokia|publicis|genpact|concentrix|teleperformance|sutherland|dxc|ntt data|fujitsu|cgi\b|globant|thoughtworks|epam|nagarro|optum|unitedhealth|anthem|cvs\b|pfizer|johnson\s*&\s*johnson|abbott|novartis|roche|astra\s*zeneca)\b/i;

const SMALL_SCALE_RE = /\b(startup|early[- ]stage|seed[- ]stage|pre[- ]seed|series\s+[ab]\b|yc\b|y\s+combinator|founding\s+engineer|founding\s+team|small\s+team|lean\s+team|tight[- ]knit|bootstrapped|profitable\s+startup|boutique|stealth\s+startup|team\s+of\s+(?:[2-9]|[1-9]\d|1[0-4]\d)\b|(?:[2-9]|[1-9]\d|1[0-4]\d)\s*(?:\+?\s*)?(?:employees|people|team\s+members|engineers)|fast[- ]growing\s+startup|growing\s+startup|0\s+to\s+1)\b/i;

const MID_SIZE_RE = /\b(series\s+[c-f]\b|publicly\s+traded|fortune\s+500|nasdaq:|nyse:|multinational|global\s+leader|thousands\s+of\s+employees)\b/i;

function classifyOrgSize(company: string, description: string, source: FreshJobSourceId, companyType = ""): [OrgSizeCategory, string] {
  const compLow = (company || "").trim().toLowerCase();
  if (compLow && ENTERPRISE_RE.test(compLow)) return ["enterprise", "Recognized large enterprise / MNC"];
  const combined = `${company} ${companyType} ${description.slice(0, 2500)}`;
  if (MID_SIZE_RE.test(combined)) return ["mid-size", "Mentions late-stage / public / large scale"];
  const emp = combined.match(/\b(\d{1,3}(?:,\d{3})?)\s*(?:-|to|\+)?\s*(?:(\d{1,3}(?:,\d{3})?)\s+)?(?:employees|team\s+members|people)\b/i);
  if (emp) {
    const lo = Number(emp[1].replace(/,/g, ""));
    const hi = emp[2] ? Number(emp[2].replace(/,/g, "")) : lo;
    const maxEmp = Math.max(lo, hi);
    if (maxEmp <= 100) return ["small-scale", `Small team (~${emp[0].trim()})`];
    if (maxEmp <= 350) return ["startup", `Growing org (~${emp[0].trim()})`];
    if (maxEmp <= 2000) return ["mid-size", `Mid-size org (~${emp[0].trim()})`];
    return ["enterprise", `Large org (~${emp[0].trim()})`];
  }
  if (SMALL_SCALE_RE.test(combined)) return ["startup", "Startup / small-team signal in listing"];
  if (source !== "jsearch" && source !== "adzuna" && source !== "jooble") {
    return ["small-scale", `Startup-focused source (${source})`];
  }
  return ["unknown", "Company size not specified"];
}

const INDIA_LOC_RE = /\b(india|bengaluru|bangalore|hyderabad|pune|mumbai|chennai|delhi|ncr|noida|gurgaon|gurugram|kolkata|ahmedabad|jaipur|kochi|cochin|trivandrum|thiruvananthapuram|indore|chandigarh|coimbatore|nagpur|bhubaneswar|visakhapatnam|vizag|mysore|mysuru|surat|vadodara|lucknow)\b/i;
const REMOTE_LOC_RE = /\b(remote|homeoffice|home\s*office|wfh|work\s+from\s+home|work\s+from\s+anywhere|telecommute|virtual|worldwide|anywhere|global|all\s+countries|apac|asia|distributed|international)\b/i;

function locationMatches(jobLoc: string, workplace: string, targetRaw: string, includeRemote: boolean): boolean {
  const targets = (targetRaw || "").toLowerCase().split(",").map((s) => s.trim()).filter(Boolean);
  if (targets.length === 0 || targets.some((t) => ["any", "all", "worldwide", "global"].includes(t))) return true;
  const locText = `${jobLoc} ${workplace}`.trim();
  if (!locText) return includeRemote;
  const low = locText.toLowerCase();
  const isRemote = workplace.trim().toLowerCase() === "remote" || REMOTE_LOC_RE.test(low);
  if (includeRemote && isRemote) return true;
  for (const t of targets) {
    if (low.includes(t)) return true;
    if (t === "india" && INDIA_LOC_RE.test(low)) return true;
    if (t === "remote" && isRemote) return true;
  }
  return false;
}

const TITLE_FILLER = new Set(["and", "or", "the", "for", "with", "of", "in", "at", "to", "a", "an", "job", "jobs", "role", "roles", "opening", "openings", "position", "positions", "hiring", "india", "remote", "hybrid", "onsite", "fresher", "freshers", "entry", "level", "junior", "jr", "senior", "sr", "lead", "staff", "associate"]);
const ROLE_GROUPS: string[][] = [
  ["software development engineer", "software engineer", "sde"],
  ["machine learning engineer", "ml engineer"],
  ["ai ml engineer", "ai engineer", "machine learning engineer", "ml engineer"],
  ["full stack developer", "full stack engineer", "fullstack developer", "fullstack engineer"],
  ["backend developer", "backend engineer", "back end developer", "back end engineer"],
  ["frontend developer", "frontend engineer", "front end developer", "front end engineer"],
];

function normTitle(s: string): string {
  return (s || "").toLowerCase().replace(/[–—\-/]/g, " ").replace(/\bsde\s+(?:i|1|one)\b/g, "sde").replace(/\s+/g, " ").trim();
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function titleMatchesQuery(title: string, query: string): boolean {
  const nt = normTitle(title);
  const nq = normTitle(query).replace(/["'()]/g, " ").replace(/\s+/g, " ").trim();
  if (!nt || !nq) return true;
  const tokens = (nq.match(/[a-z0-9+#.]+/g) || []).filter((t) => !TITLE_FILLER.has(t) && t.length >= 2);
  if (tokens.length === 0) return true;
  const phrase = tokens.join(" ");
  if (new RegExp(`(?<![a-z0-9])${escapeRe(phrase)}(?![a-z0-9])`).test(nt)) return true;
  for (const grp of ROLE_GROUPS) {
    if (grp.some((g) => phrase === g || phrase.includes(g))) {
      if (grp.some((g) => new RegExp(`(?<![a-z0-9])${escapeRe(g)}(?![a-z0-9])`).test(nt))) return true;
    }
  }
  return tokens.every((tok) => new RegExp(`(?<![a-z0-9])${escapeRe(tok)}(?:s|ing)?(?![a-z0-9])`).test(nt));
}

function parseExperience(text: string): { text: string; min_years: number | null; max_years: number | null } {
  if (!text) return { text: "", min_years: null, max_years: null };
  const norm = text.replace(/[–—]/g, "-");
  const values: number[] = [];
  const snippets: string[] = [];
  const add = (s: string) => {
    const clean = s.replace(/\s+/g, " ").replace(/^[ .,;:-]+|[ .,;:-]+$/g, "");
    if (clean && !snippets.some((x) => x.toLowerCase() === clean.toLowerCase())) snippets.push(clean);
  };

  const rangeRe = /\b(\d{1,2}(?:\.\d)?)\s*(?:-|to)\s*(\d{1,2}(?:\.\d)?)\s*\+?\s*(?:years?|yrs?|yoe)(?:\s+of\s+(?:relevant\s+|professional\s+|industry\s+|work\s+)?experience)?\b/gi;
  let m: RegExpExecArray | null;
  while ((m = rangeRe.exec(norm)) !== null) {
    const lo = Number(m[1]);
    const hi = Number(m[2]);
    if (lo >= 0 && lo <= hi && hi <= 25) {
      values.push(lo, hi);
      add(m[0]);
    }
  }

  const singleRe = /\b(?:(?:min(?:imum)?(?:\s+of)?|at\s+least)\s+)?(\d{1,2}(?:\.\d)?)\s*(\+)?\s*(?:years?|yrs?|yoe)(?:\s+of\s+(?:relevant\s+|professional\s+|hands[- ]on\s+|industry\s+|work\s+)?experience)?\b/gi;
  while ((m = singleRe.exec(norm)) !== null) {
    const num = Number(m[1]);
    const hasPlus = Boolean(m[2]);
    const snip = m[0].trim();
    if (num > 25) continue;
    if (!hasPlus && !/experience|yoe/i.test(snip)) {
      const ctx = norm.slice(Math.max(0, m.index - 32), m.index).toLowerCase();
      if (!/(exp(?:erience)?|min(?:imum)?|at\s+least|require[sd]?|with)\b/.test(ctx)) continue;
    }
    if (snippets.some((s) => s.toLowerCase().includes(snip.toLowerCase()))) continue;
    values.push(num);
    add(snip);
  }

  if (/\b(freshers?|fresh\s+graduates?|new\s+grads?|entry[- ]level|graduate\s+trainee|0\s+experience|no\s+prior\s+experience)\b/i.test(norm)) {
    if (values.length === 0) values.push(0, 2);
    else values.push(0);
    if (!snippets.some((s) => /entry|fresher/i.test(s))) add("Entry-level / Fresher");
  }

  if (values.length === 0) return { text: "", min_years: null, max_years: null };
  const minY = Math.min(...values);
  let maxY: number | null = Math.max(...values);
  if (snippets.length === 1 && snippets[0].includes("+") && !snippets[0].includes("-") && !/\bto\b/i.test(snippets[0])) {
    maxY = null;
  }
  return { text: snippets.slice(0, 2).join("; "), min_years: minY, max_years: maxY };
}

function evaluateExperience(
  exp: { min_years: number | null; max_years: number | null },
  minExp: number,
  maxExp: number,
  mode: FreshJobExpMode,
): [boolean, "exact" | "overlap" | "unspecified" | "outside"] {
  if (exp.min_years === null) {
    return mode === "include-unspecified" ? [true, "unspecified"] : [false, "unspecified"];
  }
  if (mode === "strict") {
    if (exp.max_years !== null) {
      return exp.min_years >= minExp && exp.max_years <= maxExp ? [true, "exact"] : [false, "outside"];
    }
    return exp.min_years >= minExp && exp.min_years <= maxExp ? [true, "exact"] : [false, "outside"];
  }
  if (exp.max_years !== null) {
    if (exp.min_years >= minExp && exp.max_years <= maxExp) return [true, "exact"];
    if (exp.min_years <= maxExp && exp.max_years >= minExp) return [true, "overlap"];
    return [false, "outside"];
  }
  if (exp.min_years <= maxExp) return [true, exp.min_years >= minExp ? "exact" : "overlap"];
  return [false, "outside"];
}

const TECH_SKILLS: Array<[string, string[]]> = [
  ["Python", ["python"]], ["Java", ["java"]], ["JavaScript", ["javascript", "js"]],
  ["TypeScript", ["typescript", "ts"]], ["Go", ["golang"]], ["C++", ["c++", "cpp"]],
  ["Scala", ["scala"]], ["SQL", ["sql"]], ["Node.js", ["node.js", "nodejs"]],
  ["React", ["react", "reactjs"]], ["Next.js", ["next.js", "nextjs"]],
  ["FastAPI", ["fastapi"]], ["Django", ["django"]], ["Flask", ["flask"]],
  ["Spring Boot", ["spring boot"]], ["REST APIs", ["rest api", "restful"]],
  ["GraphQL", ["graphql"]], ["Microservices", ["microservices"]],
  ["PySpark", ["pyspark"]], ["Apache Spark", ["apache spark", "spark"]],
  ["Databricks", ["databricks", "delta lake"]], ["Azure Data Factory", ["azure data factory", "adf"]],
  ["Airflow", ["airflow", "apache airflow"]], ["Kafka", ["kafka"]],
  ["Snowflake", ["snowflake"]], ["BigQuery", ["bigquery"]], ["Redshift", ["redshift"]],
  ["dbt", ["dbt"]], ["ETL/ELT", ["etl", "elt", "data pipeline", "data pipelines"]],
  ["Data Warehousing", ["data warehouse", "lakehouse"]], ["PostgreSQL", ["postgresql", "postgres"]],
  ["MySQL", ["mysql"]], ["MongoDB", ["mongodb"]], ["Redis", ["redis"]],
  ["PyTorch", ["pytorch"]], ["TensorFlow", ["tensorflow"]], ["Machine Learning", ["machine learning"]],
  ["Deep Learning", ["deep learning"]], ["NLP", ["nlp", "natural language processing"]],
  ["LLMs", ["llm", "llms", "large language model"]], ["RAG", ["rag", "retrieval augmented"]],
  ["LangChain", ["langchain", "langgraph"]], ["MLOps", ["mlops", "mlflow", "sagemaker"]],
  ["AWS", ["aws", "amazon web services"]], ["Azure", ["azure"]], ["GCP", ["gcp", "google cloud"]],
  ["Docker", ["docker"]], ["Kubernetes", ["kubernetes", "k8s"]], ["Terraform", ["terraform"]],
  ["CI/CD", ["ci/cd", "github actions", "jenkins"]], ["Git", ["git", "github"]],
  ["Linux", ["linux"]], ["Power BI", ["power bi"]], ["Tableau", ["tableau"]],
];

function extractTechSkills(text: string): string[] {
  const low = ` ${(text || "").toLowerCase()} `;
  const out: string[] = [];
  for (const [name, aliases] of TECH_SKILLS) {
    if (aliases.some((a) => new RegExp(`(?<![a-z0-9])${escapeRe(a)}(?![a-z0-9])`).test(low))) {
      out.push(name);
    }
  }
  return out;
}

async function fetchJson(url: string, init?: RequestInit, timeoutMs = 10_000): Promise<unknown> {
  const res = await fetch(url, {
    ...init,
    cache: "no-store",
    signal: AbortSignal.timeout(timeoutMs),
    headers: { "User-Agent": USER_AGENT, Accept: "application/json,*/*", ...(init?.headers ?? {}) },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function fetchText(url: string, timeoutMs = 10_000): Promise<string> {
  const res = await fetch(url, {
    cache: "no-store",
    signal: AbortSignal.timeout(timeoutMs),
    headers: { "User-Agent": USER_AGENT, Accept: "application/xml,text/xml,*/*" },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

const STARTUP_ATS_BOARDS: Array<["ashby" | "lever" | "gh", string, string]> = [
  ["lever", "hevodata", "Hevo Data"], ["ashby", "atlan", "Atlan"], ["ashby", "sarvam", "Sarvam AI"],
  ["ashby", "composio", "Composio"], ["lever", "fampay", "FamPay"], ["lever", "pocketfm", "Pocket FM"],
  ["gh", "groww", "Groww"], ["lever", "cred", "CRED"], ["lever", "meesho", "Meesho"],
  ["gh", "inmobi", "InMobi"], ["gh", "razorpaysoftwareprivatelimited", "Razorpay"],
  ["ashby", "motherduck", "MotherDuck"], ["ashby", "airbyte", "Airbyte"], ["ashby", "posthog", "PostHog"],
  ["ashby", "resend", "Resend"], ["ashby", "railway", "Railway"], ["ashby", "neon", "Neon"],
  ["ashby", "llamaindex", "LlamaIndex"], ["ashby", "langchain", "LangChain"], ["ashby", "linear", "Linear"],
  ["ashby", "supabase", "Supabase"], ["ashby", "modal", "Modal"], ["ashby", "clickhouse", "ClickHouse"],
  ["ashby", "elevenlabs", "ElevenLabs"], ["ashby", "perplexity", "Perplexity"], ["ashby", "cohere", "Cohere"],
  ["gh", "fivetran", "Fivetran"], ["gh", "starburst", "Starburst"], ["gh", "cockroachlabs", "Cockroach Labs"],
  ["gh", "planetscale", "PlanetScale"], ["gh", "chainguard", "Chainguard"],
];

async function fetchStartupAts(): Promise<RawJobItem[]> {
  const settled = await Promise.allSettled(
    STARTUP_ATS_BOARDS.map(async ([kind, slug, company]) => {
      const items: RawJobItem[] = [];
      if (kind === "ashby") {
        const data = (await fetchJson(`https://api.ashbyhq.com/posting-api/job-board/${slug}`, undefined, 8_000)) as { jobs?: Array<Record<string, unknown>> };
        for (const r of data.jobs || []) {
          const isRemote = Boolean(r.isRemote) || /remote/i.test(String(r.workplaceType || ""));
          items.push({
            title: String(r.title || "").trim(),
            company,
            location: String(r.location || (isRemote ? "Remote" : "")).trim(),
            workplace_type: isRemote ? "Remote" : String(r.workplaceType || "Unknown"),
            description: stripHtml(String(r.descriptionPlain || r.descriptionHtml || "")),
            posted_at: parseTimestamp(r.publishedAt || r.updatedAt),
            apply_url: String(r.jobUrl || r.applyUrl || "").trim(),
            original_url: String(r.jobUrl || "").trim(),
            company_type: "startup",
          });
        }
      } else if (kind === "lever") {
        const rows = (await fetchJson(`https://api.lever.co/v0/postings/${slug}?mode=json`, undefined, 8_000)) as Array<Record<string, unknown>>;
        for (const r of Array.isArray(rows) ? rows : []) {
          const cats = (r.categories || {}) as Record<string, unknown>;
          const loc = String(cats.location || "");
          const wp = String(r.workplaceType || "");
          const isRemote = /remote/i.test(`${loc} ${wp}`);
          items.push({
            title: String(r.text || "").trim(),
            company,
            location: loc || (isRemote ? "Remote" : ""),
            workplace_type: isRemote ? "Remote" : (wp || "Unknown"),
            description: stripHtml(String(r.descriptionPlain || r.description || "")),
            posted_at: parseTimestamp(r.createdAt),
            apply_url: String(r.applyUrl || r.hostedUrl || "").trim(),
            original_url: String(r.hostedUrl || "").trim(),
            company_type: "startup",
          });
        }
      } else {
        const data = (await fetchJson(`https://boards-api.greenhouse.io/v1/boards/${slug}/jobs?content=true`, undefined, 9_000)) as { jobs?: Array<Record<string, unknown>> };
        for (const r of data.jobs || []) {
          const locObj = (r.location || {}) as Record<string, unknown>;
          const loc = String(locObj.name || "");
          const isRemote = /remote/i.test(loc);
          items.push({
            title: String(r.title || "").trim(),
            company,
            location: loc || (isRemote ? "Remote" : ""),
            workplace_type: isRemote ? "Remote" : "Unknown",
            description: stripHtml(String(r.content || "")),
            posted_at: parseTimestamp(r.updated_at || r.first_published),
            apply_url: String(r.absolute_url || "").trim(),
            original_url: String(r.absolute_url || "").trim(),
            company_type: "startup",
          });
        }
      }
      return items;
    }),
  );
  return settled.flatMap((s) => (s.status === "fulfilled" ? s.value : []));
}

async function fetchRemoteOk(): Promise<RawJobItem[]> {
  const rows = (await fetchJson("https://remoteok.com/api")) as Array<Record<string, unknown>>;
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r) => typeof r.position === "string")
    .map((r) => ({
      title: String(r.position || "").trim(),
      company: String(r.company || "Unknown").trim(),
      location: String(r.location || "Remote").trim() || "Remote",
      workplace_type: "Remote",
      description: `${Array.isArray(r.tags) ? r.tags.join(" ") : ""}\n${stripHtml(String(r.description || ""))}`.trim(),
      posted_at: parseTimestamp(r.date || r.epoch),
      apply_url: String(r.apply_url || r.url || "").trim(),
      original_url: String(r.url || "").trim(),
      salary: r.salary_min || r.salary_max ? `$${r.salary_min || "?"} - $${r.salary_max || "?"}` : "",
    }));
}

async function fetchHimalayas(role: string): Promise<RawJobItem[]> {
  const seen = new Set<string>();
  const out: RawJobItem[] = [];
  const push = (jobs: Array<Record<string, unknown>>) => {
    for (const r of jobs) {
      const url = String(r.applicationLink || r.guid || "").trim();
      if (!url || seen.has(url)) continue;
      seen.add(url);
      const locs = Array.isArray(r.locationRestrictions) && r.locationRestrictions.length
        ? r.locationRestrictions.slice(0, 6).join(", ")
        : "Worldwide";
      out.push({
        title: String(r.title || "").trim(),
        company: String(r.companyName || "Unknown").trim(),
        location: locs,
        workplace_type: "Remote",
        description: `${Array.isArray(r.seniority) ? r.seniority.join(" ") : ""}\n${stripHtml(String(r.description || r.excerpt || ""))}`.trim(),
        posted_at: parseTimestamp(r.pubDate),
        apply_url: url,
        original_url: String(r.guid || url).trim(),
        salary: r.minSalary || r.maxSalary ? `${r.currency || ""} ${r.minSalary || "?"} - ${r.maxSalary || "?"}`.trim() : "",
      });
    }
  };
  const reqs = [
    fetchJson(`https://himalayas.app/jobs/api/search?q=${encodeURIComponent(role)}&limit=50`),
    fetchJson("https://himalayas.app/jobs/api?limit=50&offset=0"),
    fetchJson("https://himalayas.app/jobs/api?limit=50&offset=50"),
    fetchJson("https://himalayas.app/jobs/api?limit=50&offset=100"),
  ];
  const settled = await Promise.allSettled(reqs);
  for (const s of settled) {
    if (s.status === "fulfilled") {
      const d = s.value as { jobs?: Array<Record<string, unknown>> };
      if (Array.isArray(d.jobs)) push(d.jobs);
    }
  }
  return out;
}

async function fetchArbeitnow(): Promise<RawJobItem[]> {
  const settled = await Promise.allSettled([1, 2, 3, 4].map((p) => fetchJson(`https://www.arbeitnow.com/api/job-board-api?page=${p}`)));
  const out: RawJobItem[] = [];
  for (const s of settled) {
    if (s.status !== "fulfilled") continue;
    const d = s.value as { data?: Array<Record<string, unknown>> };
    for (const r of d.data || []) {
      const isRemote = Boolean(r.remote);
      let loc = String(r.location || "").trim();
      if (isRemote && !/remote/i.test(loc)) loc = `${loc} (Remote)`.trim();
      out.push({
        title: String(r.title || "").trim(),
        company: String(r.company_name || "Unknown").trim(),
        location: loc || (isRemote ? "Remote" : ""),
        workplace_type: isRemote ? "Remote" : "On-site",
        description: stripHtml(String(r.description || "")),
        posted_at: parseTimestamp(r.created_at),
        apply_url: String(r.url || "").trim(),
        original_url: String(r.url || "").trim(),
      });
    }
  }
  return out;
}

async function fetchJobicy(): Promise<RawJobItem[]> {
  const d = (await fetchJson("https://jobicy.com/api/v2/remote-jobs?count=100")) as { jobs?: Array<Record<string, unknown>> };
  return (d.jobs || []).map((r) => ({
    title: String(r.jobTitle || "").trim(),
    company: String(r.companyName || "Unknown").trim(),
    location: String(r.jobGeo || "Remote").trim() || "Remote",
    workplace_type: "Remote",
    description: `${String(r.jobLevel || "")}\n${stripHtml(String(r.jobDescription || r.jobExcerpt || ""))}`.trim(),
    posted_at: parseTimestamp(r.pubDate),
    apply_url: String(r.url || "").trim(),
    original_url: String(r.url || "").trim(),
    salary: r.salaryMin || r.salaryMax ? `${r.salaryCurrency || ""} ${r.salaryMin || "?"} - ${r.salaryMax || "?"}`.trim() : "",
  }));
}

function xmlTag(block: string, tag: string): string {
  const m = block.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "i"));
  if (!m) return "";
  return m[1].replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, "$1").trim();
}

async function fetchWeWorkRemotely(): Promise<RawJobItem[]> {
  const feeds = [
    "https://weworkremotely.com/remote-jobs.rss",
    "https://weworkremotely.com/categories/remote-back-end-programming-jobs.rss",
    "https://weworkremotely.com/categories/remote-full-stack-programming-jobs.rss",
    "https://weworkremotely.com/categories/remote-devops-sysadmin-jobs.rss",
  ];
  const seen = new Set<string>();
  const out: RawJobItem[] = [];
  const settled = await Promise.allSettled(feeds.map((u) => fetchText(u, 9_000)));
  for (const s of settled) {
    if (s.status !== "fulfilled") continue;
    const itemRe = /<item>([\s\S]*?)<\/item>/gi;
    let m: RegExpExecArray | null;
    while ((m = itemRe.exec(s.value)) !== null) {
      const b = m[1];
      const link = xmlTag(b, "link") || xmlTag(b, "guid");
      if (!link || seen.has(link)) continue;
      seen.add(link);
      const rawTitle = stripHtml(xmlTag(b, "title"));
      const sep = rawTitle.indexOf(": ");
      const company = sep > 0 ? rawTitle.slice(0, sep).trim() : "Unknown";
      const title = sep > 0 ? rawTitle.slice(sep + 2).trim() : rawTitle;
      out.push({
        title,
        company,
        location: stripHtml(xmlTag(b, "region")) || "Remote / Worldwide",
        workplace_type: "Remote",
        description: `${stripHtml(xmlTag(b, "skills"))}\n${stripHtml(xmlTag(b, "description"))}`.trim(),
        posted_at: parseTimestamp(xmlTag(b, "pubDate")),
        apply_url: link,
        original_url: link,
      });
    }
  }
  return out;
}

async function fetchWorkingNomads(): Promise<RawJobItem[]> {
  const rows = (await fetchJson("https://www.workingnomads.com/api/exposed_jobs/")) as Array<Record<string, unknown>>;
  if (!Array.isArray(rows)) return [];
  return rows.map((r) => ({
    title: String(r.title || "").trim(),
    company: String(r.company_name || "Unknown").trim(),
    location: String(r.location || "Remote").trim() || "Remote",
    workplace_type: "Remote",
    description: `${String(r.tags || "")}\n${stripHtml(String(r.description || ""))}`.trim(),
    posted_at: parseTimestamp(r.pub_date),
    apply_url: String(r.url || "").trim(),
    original_url: String(r.url || "").trim(),
  }));
}

async function fetchRemotive(role: string): Promise<RawJobItem[]> {
  const d = (await fetchJson(`https://remotive.com/api/remote-jobs?search=${encodeURIComponent(role)}`)) as { jobs?: Array<Record<string, unknown>> };
  return (d.jobs || []).map((r) => ({
    title: String(r.title || "").trim(),
    company: String(r.company_name || "Unknown").trim(),
    location: String(r.candidate_required_location || "Worldwide").trim(),
    workplace_type: "Remote",
    description: stripHtml(String(r.description || "")),
    posted_at: parseTimestamp(r.publication_date),
    apply_url: String(r.url || "").trim(),
    original_url: String(r.url || "").trim(),
    salary: String(r.salary || "").trim(),
    company_type: "startup",
  }));
}

async function fetchHackerNews(hours: number): Promise<RawJobItem[]> {
  const sd = (await fetchJson('https://hn.algolia.com/api/v1/search_by_date?query="Who%20is%20hiring"&tags=ask_hn&hitsPerPage=3')) as { hits?: Array<Record<string, unknown>> };
  const ids = (sd.hits || []).filter((h) => /who is hiring/i.test(String(h.title || "")) && h.objectID).map((h) => String(h.objectID)).slice(0, 2);
  if (ids.length === 0) return [];
  const cutoff = Math.floor((Date.now() - Math.max(hours, 24) * 3_600_000) / 1000);
  const out: RawJobItem[] = [];
  for (const id of ids) {
    const cd = (await fetchJson(`https://hn.algolia.com/api/v1/search_by_date?tags=comment,story_${id}&numericFilters=created_at_i>=${cutoff}&hitsPerPage=100`)) as { hits?: Array<Record<string, unknown>> };
    for (const hit of cd.hits || []) {
      const plain = stripHtml(String(hit.comment_text || ""));
      if (plain.length < 40) continue;
      const firstLine = plain.split("\n")[0].trim();
      const parts = firstLine.split("|").map((p) => p.trim()).filter(Boolean);
      const hnUrl = `https://news.ycombinator.com/item?id=${hit.objectID}`;
      out.push({
        title: (parts[1] || firstLine).slice(0, 140),
        company: (parts[0] || "HN Startup").slice(0, 80),
        location: (parts[2] || (/remote/i.test(plain) ? "Remote" : "")).slice(0, 100),
        workplace_type: /remote/i.test(firstLine) ? "Remote" : "Unknown",
        description: plain,
        posted_at: parseTimestamp(hit.created_at_i || hit.created_at),
        apply_url: extractFirstUrl(plain) || hnUrl,
        original_url: hnUrl,
        emails: extractEmails(plain),
        company_type: "startup",
      });
    }
  }
  return out;
}

async function fetchHnSearch(role: string, hours: number): Promise<RawJobItem[]> {
  const cutoff = Math.floor((Date.now() - Math.max(hours, 24) * 3_600_000) / 1000);
  const q = encodeURIComponent(`${role} hiring`);
  const d = (await fetchJson(`https://hn.algolia.com/api/v1/search_by_date?query=${q}&tags=(story,comment)&numericFilters=created_at_i>=${cutoff}&hitsPerPage=60`)) as { hits?: Array<Record<string, unknown>> };
  return (d.hits || []).map((hit) => {
    const plain = stripHtml(String(hit.comment_text || hit.story_text || ""));
    const storyTitle = String(hit.title || hit.story_title || "").trim();
    const firstLine = plain ? plain.split("\n")[0].trim() : storyTitle;
    const parts = firstLine.split("|").map((p) => p.trim()).filter(Boolean);
    const hnUrl = `https://news.ycombinator.com/item?id=${hit.objectID}`;
    return {
      title: (parts.length >= 2 ? parts[1] : storyTitle || firstLine).slice(0, 140),
      company: (parts.length >= 2 ? parts[0] : "HN Startup").slice(0, 80),
      location: (parts[2] || (/remote/i.test(`${firstLine} ${plain}`) ? "Remote" : "")).slice(0, 100),
      workplace_type: /remote/i.test(`${firstLine} ${plain}`) ? "Remote" : "Unknown",
      description: plain || storyTitle,
      posted_at: parseTimestamp(hit.created_at_i || hit.created_at),
      apply_url: extractFirstUrl(plain) || String(hit.url || "").trim() || hnUrl,
      original_url: hnUrl,
      emails: extractEmails(plain),
      company_type: "startup",
    };
  }).filter((x) => Boolean(x.title));
}

async function fetchAdzuna(role: string, hours: number, location: string): Promise<RawJobItem[]> {
  const appId = process.env.ADZUNA_APP_ID?.trim();
  const appKey = process.env.ADZUNA_APP_KEY?.trim();
  if (!appId || !appKey) return [];
  const maxDays = Math.max(1, Math.ceil(hours / 24));
  const locVal = location.split(",")[0].trim() || "India";
  const queries = [role.trim(), `Junior ${role.trim()}`, `${role.trim()} remote`];
  const seen = new Set<string>();
  const out: RawJobItem[] = [];
  const settled = await Promise.allSettled(
    queries.flatMap((q) =>
      [1, 2].map(async (page) => {
        const u = new URL(`https://api.adzuna.com/v1/api/jobs/in/search/${page}`);
        u.searchParams.set("app_id", appId);
        u.searchParams.set("app_key", appKey);
        u.searchParams.set("results_per_page", "50");
        u.searchParams.set("what", q);
        u.searchParams.set("where", locVal);
        u.searchParams.set("max_days_old", String(maxDays));
        u.searchParams.set("sort_by", "date");
        u.searchParams.set("content-type", "application/json");
        return fetchJson(u.toString());
      }),
    ),
  );
  for (const s of settled) {
    if (s.status !== "fulfilled") continue;
    const d = s.value as { results?: Array<Record<string, unknown>> };
    for (const r of d.results || []) {
      const url = String(r.redirect_url || "").trim();
      if (!url || seen.has(url)) continue;
      seen.add(url);
      const loc = (r.location || {}) as Record<string, unknown>;
      const comp = (r.company || {}) as Record<string, unknown>;
      const desc = stripHtml(String(r.description || ""));
      out.push({
        title: String(r.title || "").trim(),
        company: String(comp.display_name || "Unknown").trim() || "Unknown",
        location: String(loc.display_name || "").trim(),
        workplace_type: /remote/i.test(`${r.title || ""} ${desc}`) ? "Remote" : "Unknown",
        description: desc,
        posted_at: parseTimestamp(r.created),
        apply_url: url,
        original_url: url,
        salary: r.salary_min || r.salary_max ? `₹${r.salary_min || "?"} - ₹${r.salary_max || "?"}` : "",
      });
    }
  }
  return out;
}

async function fetchJooble(role: string, location: string): Promise<RawJobItem[]> {
  const key = process.env.JOOBLE_API_KEY?.trim();
  if (!key) return [];
  const locVal = location.split(",")[0].trim() || "India";
  const queries = [role.trim(), `Junior ${role.trim()}`, `${role.trim()} remote`];
  const seen = new Set<string>();
  const out: RawJobItem[] = [];
  const settled = await Promise.allSettled(
    queries.flatMap((keywords) =>
      ["1", "2"].map((page) =>
        fetchJson(`https://jooble.org/api/${encodeURIComponent(key)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ keywords, location: locVal, page, ResultOnPage: "50" }),
        }),
      ),
    ),
  );
  for (const s of settled) {
    if (s.status !== "fulfilled") continue;
    const d = s.value as { jobs?: Array<Record<string, unknown>> };
    for (const r of d.jobs || []) {
      const url = String(r.link || "").trim();
      if (!url || seen.has(url)) continue;
      seen.add(url);
      const loc = String(r.location || "").trim();
      const snippet = stripHtml(String(r.snippet || ""));
      out.push({
        title: String(r.title || "").trim(),
        company: String(r.company || "Unknown").trim() || "Unknown",
        location: loc,
        workplace_type: /remote/i.test(`${loc} ${r.title || ""} ${snippet}`) ? "Remote" : "Unknown",
        description: snippet,
        posted_at: parseTimestamp(r.updated),
        apply_url: url,
        original_url: url,
        salary: String(r.salary || "").trim(),
      });
    }
  }
  return out;
}

async function fetchJSearch(role: string, hours: number, location: string): Promise<RawJobItem[]> {
  const key = process.env.RAPIDAPI_KEY?.trim();
  if (!key) return [];
  const datePosted = hours <= 24 ? "today" : hours <= 72 ? "3days" : "week";
  const locQ = location.trim() || "India";
  const u = new URL("https://jsearch.p.rapidapi.com/search");
  u.searchParams.set("query", `${role} in ${locQ}`);
  u.searchParams.set("page", "1");
  u.searchParams.set("num_pages", "2");
  u.searchParams.set("date_posted", datePosted);
  u.searchParams.set("country", /india/i.test(locQ) ? "IN" : "US");
  u.searchParams.set("language", "en");
  const d = (await fetchJson(u.toString(), {
    headers: { "x-rapidapi-key": key, "x-rapidapi-host": "jsearch.p.rapidapi.com" },
  })) as { data?: Array<Record<string, unknown>> };
  return (d.data || []).map((r) => {
    const loc = [r.job_city, r.job_state, r.job_country].filter((x) => typeof x === "string" && x.trim()).join(", ");
    const isRemote = r.job_is_remote === true;
    const expObj = (r.job_required_experience || {}) as Record<string, unknown>;
    const expHint = typeof expObj.required_experience_in_months === "number"
      ? `\nRequired experience: ${(expObj.required_experience_in_months / 12).toFixed(1)} years of experience.`
      : "";
    return {
      title: String(r.job_title || "").trim(),
      company: String(r.employer_name || "Unknown").trim(),
      company_type: String(r.employer_company_type || ""),
      location: loc || (isRemote ? "Remote" : ""),
      workplace_type: isRemote ? "Remote" : "On-site",
      description: `${stripHtml(String(r.job_description || ""))}${expHint}`,
      posted_at: parseTimestamp(r.job_posted_at_datetime_utc || r.job_posted_at_timestamp),
      apply_url: String(r.job_apply_link || r.job_google_link || "").trim(),
      original_url: String(r.job_google_link || r.job_apply_link || "").trim(),
      salary: r.job_min_salary || r.job_max_salary ? `${r.job_salary_currency || ""} ${r.job_min_salary || "?"} - ${r.job_max_salary || "?"}`.trim() : "",
    };
  });
}

async function runSource(id: FreshJobSourceId, role: string, hours: number, location: string): Promise<RawJobItem[]> {
  if (id === "startup_ats") return fetchStartupAts();
  if (id === "hn_search") return fetchHnSearch(role, hours);
  if (id === "hackernews") return fetchHackerNews(hours);
  if (id === "remotive") return fetchRemotive(role);
  if (id === "remoteok") return fetchRemoteOk();
  if (id === "himalayas") return fetchHimalayas(role);
  if (id === "arbeitnow") return fetchArbeitnow();
  if (id === "jobicy") return fetchJobicy();
  if (id === "weworkremotely") return fetchWeWorkRemotely();
  if (id === "workingnomads") return fetchWorkingNomads();
  if (id === "jsearch") return fetchJSearch(role, hours, location);
  if (id === "adzuna") return fetchAdzuna(role, hours, location);
  return fetchJooble(role, location);
}

export async function runFreshJobsScanCloud(input: FreshJobScanInput) {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const runId = crypto.randomBytes(12).toString("hex");
  const selected: FreshJobSourceId[] = input.sources.length > 0
    ? input.sources.filter((s) => s in SOURCE_LABELS)
    : SOURCE_CATALOG.map((s) => s.id);
  const profileSkillsLower = new Set(input.skills.map((s) => s.trim().toLowerCase()).filter(Boolean));
  const logs: FreshJobLogEntry[] = [
    {
      level: "info",
      message: `Cloud scan started for "${input.role}" (${input.min_experience}–${input.max_experience} yrs, past ${input.hours}h, mode=${input.exp_mode}) across ${selected.length} source(s).`,
      timestamp: nowIso,
    },
  ];

  const statsMap = new Map<FreshJobSourceId, FreshJobSourceStat>();
  const seenKeys = new Set<string>();
  const seenUrls = new Set<string>();
  const results: FreshJobResult[] = [];
  let totalFetched = 0;
  let withinHoursTotal = 0;
  let unmatchedCount = 0;
  const maxUnmatched = 350;

  await Promise.allSettled(
    selected.map(async (sid) => {
      const label = SOURCE_LABELS[sid];
      const stat: FreshJobSourceStat = { source: sid, label, status: "pending", fetched_count: 0, within_hours_count: 0, matched_count: 0, message: "" };
      statsMap.set(sid, stat);
      if (!isSourceConfigured(sid)) {
        stat.status = "skipped";
        stat.message = "API key not configured";
        logs.push({ level: "skip", message: `[${label}] Skipped — API key not configured.`, timestamp: new Date().toISOString() });
        return;
      }
      let rawItems: RawJobItem[] = [];
      try {
        rawItems = await runSource(sid, input.role, input.hours, input.location);
      } catch (err) {
        stat.status = "error";
        stat.message = err instanceof Error ? err.message.slice(0, 120) : "Request failed";
        logs.push({ level: "warn", message: `[${label}] Error: ${stat.message}`, timestamp: new Date().toISOString() });
        return;
      }

      stat.fetched_count = rawItems.length;
      totalFetched += rawItems.length;
      let sourceUnmatched = 0;

      for (const item of rawItems) {
        if (!item.title || !item.apply_url || !item.posted_at) continue;
        const ageHours = Math.max(0, (nowMs - item.posted_at.getTime()) / 3_600_000);
        if (ageHours > input.hours) continue;
        stat.within_hours_count += 1;
        withinHoursTotal += 1;

        // ALWAYS drop unrelated roles first.
        if (input.strict_title_match) {
          if (!titleMatchesQuery(item.title, input.role)) continue;
        } else {
          const toks = (input.role.toLowerCase().match(/[a-z0-9+#.]{2,}/g) || []).filter((t) => !["and", "or", "the", "for"].includes(t));
          if (toks.length > 0 && !toks.some((t) => item.title.toLowerCase().includes(t))) continue;
        }

        const reasons: string[] = [];
        if (!locationMatches(item.location, item.workplace_type, input.location, input.include_remote_global)) {
          reasons.push(`Location mismatch (${item.location || "unknown"})`);
        }
        const exp = parseExperience(`${item.title}\n${item.description}`);
        const [expOk, expStatus] = evaluateExperience(exp, input.min_experience, input.max_experience, input.exp_mode);
        if (!expOk) reasons.push(`Exp mismatch (${exp.text || "unspecified"})`);

        const [orgSize, orgReason] = classifyOrgSize(item.company, item.description, sid, item.company_type);
        if (input.small_orgs_only && (orgSize === "enterprise" || orgSize === "mid-size")) {
          reasons.push(`Org size (${orgSize})`);
        }

        const isMatched = reasons.length === 0;
        const normUrl = item.apply_url.split("?")[0].replace(/\/+$/, "").toLowerCase();
        const jobKey = crypto.createHash("sha1").update(`${sid}|${item.apply_url}|${item.title}|${item.company}`).digest("hex").slice(0, 24);
        if (seenKeys.has(jobKey) || (normUrl && seenUrls.has(normUrl))) continue;
        if (!isMatched) {
          if (sourceUnmatched >= 100 || unmatchedCount >= maxUnmatched) continue;
          sourceUnmatched += 1;
          unmatchedCount += 1;
        }
        seenKeys.add(jobKey);
        if (normUrl) seenUrls.add(normUrl);

        const reqSkills = extractTechSkills(`${item.title}\n${item.description}`);
        const matchingSkills = profileSkillsLower.size > 0
          ? reqSkills.filter((sk) => profileSkillsLower.has(sk.toLowerCase()))
          : reqSkills.slice(0, 6);
        const skillPct = profileSkillsLower.size > 0 && reqSkills.length > 0
          ? Math.round((matchingSkills.length / reqSkills.length) * 100)
          : 70;
        const expScore = expStatus === "exact" ? 100 : expStatus === "overlap" ? 80 : expStatus === "unspecified" ? 50 : 15;
        const orgBonus = orgSize === "small-scale" || orgSize === "startup" ? 12 : 0;
        const remoteBonus = item.workplace_type.toLowerCase() === "remote" || REMOTE_LOC_RE.test(item.location) ? 5 : 0;
        const freshBonus = ageHours <= 12 ? 8 : ageHours <= 24 ? 4 : 0;
        let score = Math.max(0, Math.min(100, Math.round(skillPct * 0.45 + expScore * 0.4 + orgBonus + remoteBonus + freshBonus)));
        if (!isMatched) score = Math.min(score, Math.max(5, 65 - reasons.length * 15));

        const emails = item.emails && item.emails.length > 0 ? item.emails : extractEmails(item.description);
        results.push({
          job_key: jobKey,
          title: item.title,
          company: item.company,
          org_size: orgSize,
          org_size_reason: orgReason,
          location: item.location || item.workplace_type,
          workplace_type: item.workplace_type,
          experience_required: exp.text || (expStatus === "unspecified" ? "Not specified" : `${input.min_experience}–${input.max_experience} yrs`),
          experience_min: exp.min_years,
          experience_max: exp.max_years,
          experience_match_status: expStatus === "outside" ? "unspecified" : expStatus,
          required_skills: reqSkills.slice(0, 12),
          matching_skills: matchingSkills.slice(0, 10),
          match_score: score,
          source: sid,
          source_label: label,
          posted_at: item.posted_at.toISOString(),
          age_hours: Math.round(ageHours * 10) / 10,
          apply_url: item.apply_url,
          original_url: item.original_url || item.apply_url,
          emails,
          snippet: item.description.replace(/\s+/g, " ").trim().slice(0, 280),
          salary: item.salary || "",
          is_matched: isMatched,
          unmatched_reasons: reasons,
          checked_at: nowIso,
        });
        if (isMatched) stat.matched_count += 1;
      }

      stat.status = "ok";
      stat.message = `${stat.fetched_count} fetched · ${stat.within_hours_count} in ${input.hours}h · ${stat.matched_count} matched`;
      logs.push({ level: stat.matched_count > 0 ? "success" : "info", message: `[${label}] ${stat.message}`, timestamp: new Date().toISOString() });
    }),
  );

  results.sort((a, b) => {
    if (a.is_matched !== b.is_matched) return a.is_matched ? -1 : 1;
    return b.match_score - a.match_score || a.age_hours - b.age_hours;
  });

  const matchedCount = results.filter((r) => r.is_matched).length;
  const smallOrgCount = results.filter((r) => r.is_matched && (r.org_size === "small-scale" || r.org_size === "startup")).length;
  const finishedAt = new Date().toISOString();

  logs.push({
    level: matchedCount > 0 ? "success" : "warn",
    message: `Cloud scan complete: ${totalFetched} fetched, ${withinHoursTotal} within ${input.hours}h, ${matchedCount} exact matches (${smallOrgCount} small-scale/startup).`,
    timestamp: finishedAt,
  });

  return {
    run_id: runId,
    role: input.role,
    min_experience: input.min_experience,
    max_experience: input.max_experience,
    hours: input.hours,
    location: input.location,
    strict_title_match: input.strict_title_match,
    exp_mode: input.exp_mode,
    small_orgs_only: input.small_orgs_only,
    status: "completed" as const,
    total_fetched: totalFetched,
    within_hours_count: withinHoursTotal,
    matched_count: matchedCount,
    small_org_count: smallOrgCount,
    source_stats: selected.map((sid) => statsMap.get(sid)!).filter(Boolean),
    results,
    logs,
    started_at: nowIso,
    finished_at: finishedAt,
  };
}
