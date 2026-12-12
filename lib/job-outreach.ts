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
