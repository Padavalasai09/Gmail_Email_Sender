import type { OutreachRole } from "@/lib/outreach";

export type { OutreachRole } from "@/lib/outreach";

export type CapturedJob = {
  id: string;
  portal: string;
  title: string;
  company: string;
  companyDomain: string;
  location: string;
  description: string;
  url: string;
  externalJobId: string;
};

type RelatedRoleTitle = {
  title: string;
  signals: string[];
};

const RELATED_ROLE_TITLES: Record<OutreachRole, RelatedRoleTitle[]> = {
  "data-engineer": [
    { title: "Data Platform Engineer", signals: ["data platform", "lakehouse", "databricks", "spark", "data infrastructure"] },
    { title: "Analytics Engineer", signals: ["analytics", "data modeling", "dbt", "business intelligence", "metrics"] },
    { title: "ETL Developer", signals: ["etl", "elt", "data pipeline", "azure data factory", "data ingestion"] },
    { title: "Data Warehouse Engineer", signals: ["data warehouse", "snowflake", "redshift", "bigquery", "warehouse"] },
    { title: "BI Engineer", signals: ["business intelligence", "power bi", "tableau", "looker", "reporting"] },
    { title: "Database Engineer", signals: ["database", "postgresql", "mysql", "sql server", "query optimization"] },
  ],
  "ai-ml": [
    { title: "MLOps Engineer", signals: ["mlops", "model deployment", "model serving", "inference", "production ml"] },
    { title: "NLP Engineer", signals: ["nlp", "natural language", "text classification", "language model"] },
    { title: "Computer Vision Engineer", signals: ["computer vision", "image processing", "object detection", "video analytics"] },
    { title: "Applied Scientist", signals: ["applied science", "experimentation", "statistics", "hypothesis", "modeling"] },
    { title: "Data Scientist", signals: ["data science", "predictive modeling", "statistical modeling", "machine learning", "analytics"] },
    { title: "AI Research Scientist", signals: ["research scientist", "research", "generative ai", "deep learning", "foundation model"] },
  ],
  sde1: [
    { title: "Backend Engineer", signals: ["backend", "rest api", "microservice", "node.js", "java", "service"] },
    { title: "Full Stack Engineer", signals: ["full stack", "frontend", "react", "angular", "typescript", "web application"] },
    { title: "Platform Engineer", signals: ["platform", "infrastructure", "kubernetes", "docker", "cloud", "ci/cd"] },
    { title: "Application Engineer", signals: ["application development", "software engineering", "application support"] },
    { title: "Mobile Engineer", signals: ["android", "ios", "react native", "mobile app"] },
    { title: "QA Automation Engineer", signals: ["test automation", "automated testing", "selenium", "quality assurance", "playwright"] },
  ],
};

export function getRelevantRelatedTitles(role: OutreachRole, title: string, description: string): string[] {
  const titleText = title.toLowerCase();
  const descriptionText = description.toLowerCase();
  return RELATED_ROLE_TITLES[role]
    .map((candidate, index) => ({
      ...candidate,
      index,
      score: candidate.signals.reduce((score, signal) =>
        score + (titleText.includes(signal) ? 3 : 0) + (descriptionText.includes(signal) ? 1 : 0), 0),
    }))
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .slice(0, 5)
    .map((candidate) => candidate.title);
}

export function inferOutreachRole(title: string, description: string): OutreachRole {
  const titleText = title.toLowerCase();
  const text = `${titleText} ${description}`.toLowerCase();
  const aiMlSignals = [
    "artificial intelligence",
    "machine learning",
    "deep learning",
    "computer vision",
    "generative ai",
    "large language model",
    "llm",
    "nlp",
    "natural language processing",
    "mlops",
    "ai/ml",
    "pytorch",
    "tensorflow",
    "transformer",
    "rag ",
  ];
  const dataSignals = [
    "data engineer",
    "data engineering",
    "etl",
    "elt",
    "pyspark",
    "databricks",
    "data pipeline",
    "analytics engineer",
  ];
  const explicitAiTitle = aiMlSignals.some((signal) => titleText.includes(signal))
    || /\b(ai|ml)\b/.test(titleText);
  if (explicitAiTitle) return "ai-ml";
  const explicitDataTitle = dataSignals.some((signal) => titleText.includes(signal));
  if (explicitDataTitle) return "data-engineer";

  const aiDescriptionMatches = aiMlSignals.filter((signal) => text.includes(signal)).length
    + (/\bai\b/.test(text) ? 1 : 0);
  const dataDescriptionMatches = dataSignals.filter((signal) => text.includes(signal)).length;
  if (aiDescriptionMatches > dataDescriptionMatches && aiDescriptionMatches > 0) return "ai-ml";
  return dataDescriptionMatches > 0 ? "data-engineer" : "sde1";
}

export function normalizeCompanyDomain(value: string): string {
  const input = value.trim().replace(/^@/, "");
  if (!input) return "";
  try {
    const url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(input) ? input : `https://${input}`);
    if (url.username || url.password || url.port || url.search || url.hash) return "";
    const domain = url.hostname.toLowerCase().replace(/^www\./, "");
    return /^[a-z\d.-]+\.[a-z]{2,}$/i.test(domain) ? domain : "";
  } catch {
    return "";
  }
}
