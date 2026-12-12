"use client";

import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import WorkspaceNav from "@/app/components/workspace-nav";
import {
  DiscoveredJobCategory,
  JOB_COMPANY_CATEGORIES,
  JOB_DISCOVERY_CONNECTORS,
  JobCompanyCategory,
  JobDiscoveryConnector,
  JobDiscoverySource,
  RESUME_SKILL_PROFILES,
} from "@/lib/job-discovery";
import type { OutreachRole } from "@/lib/outreach";

type DiscoveredJob = {
  id: string;
  source_id: string | null;
  company_name: string;
  company_domain: string | null;
  company_category: JobCompanyCategory | null;
  external_job_id: string;
  title: string;
  description: string;
  required_skills: string[];
  preferred_skills: string[];
  experience_text: string;
  experience_min: number | null;
  experience_max: number | null;
  experience_status: "within-range" | "over-two-years" | "unspecified";
  employment_type: string;
  city: string;
  state: string;
  country: string;
  work_mode: "remote" | "hybrid" | "on-site" | "unknown";
  posted_at: string | null;
  first_discovered_at: string;
  last_updated_at: string | null;
  source_platform: string;
  original_url: string;
  application_url: string;
  job_category: DiscoveredJobCategory;
  resume_recommendation: string;
  match_score: number;
  matching_skills: string[];
  missing_skills: string[];
};

type Resume = { role: OutreachRole; file_name: string };
type ProviderAvailability = { id: string; label: string; configured: boolean; note?: string };
type DateFilter = "24h" | "3d" | "7d" | "30d";
type SyncResult = {
  syncedAt: string;
  newCount: number;
  successfulSources: number;
  failedSources: number;
  results: { company: string; connector: string; fetched: number; newCount: number; closedCount: number; warning?: string }[];
};

const LOCATIONS = ["Hyderabad", "Bengaluru", "Chennai", "Pune", "Mumbai", "Delhi NCR", "Noida", "Gurgaon", "Remote - India"];
const DATE_FILTERS: { id: DateFilter; label: string; hours: number }[] = [
  { id: "24h", label: "Last 24 hours", hours: 24 },
  { id: "3d", label: "Last 3 days", hours: 72 },
  { id: "7d", label: "Last 7 days", hours: 168 },
  { id: "30d", label: "Last 30 days", hours: 720 },
];

function isWithinRange(date: string | null, hours: number) {
  if (!date) return false;
  const timestamp = new Date(date).getTime();
  return Number.isFinite(timestamp) && timestamp >= Date.now() - hours * 60 * 60 * 1000;
}

function timeSince(date: string | null) {
  if (!date) return "Posting date unknown";
  const ageMs = Date.now() - new Date(date).getTime();
  if (!Number.isFinite(ageMs) || ageMs < 0) return "Posting date unknown";
  const hours = Math.floor(ageMs / (60 * 60 * 1000));
  if (hours < 1) return "Posted less than an hour ago";
  if (hours < 24) return `Posted ${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `Posted ${days}d ago`;
}

function experienceLabel(job: DiscoveredJob) {
  if (job.experience_status === "over-two-years") return `Over 2 years${job.experience_text ? ` · ${job.experience_text}` : ""}`;
  if (job.experience_status === "unspecified") return "Experience not specified";
  return job.experience_text || "Fresher / 0–2 years";
}

function matchesLocation(job: DiscoveredJob, selected: string[]) {
  if (selected.length === 0) return true;
  return selected.some((location) => {
    if (location === "Remote - India") {
      return job.work_mode === "remote" && /india/i.test(`${job.city} ${job.state} ${job.country}`);
    }
    if (location === "Delhi NCR") {
      return /delhi|gurgaon|gurugram|noida|faridabad/i.test(`${job.city} ${job.state}`);
    }
    if (location === "Bengaluru") {
      return /bengaluru|bangalore/i.test(`${job.city} ${job.state}`);
    }
    return `${job.city} ${job.state} ${job.country}`.toLowerCase().includes(location.toLowerCase());
  });
}

export default function JobDiscoveryPage() {
  const [jobs, setJobs] = useState<DiscoveredJob[]>([]);
  const [sources, setSources] = useState<JobDiscoverySource[]>([]);
  const [providers, setProviders] = useState<ProviderAvailability[]>([]);
  const [resumes, setResumes] = useState<Resume[]>([]);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [savingSource, setSavingSource] = useState(false);
  const [sourceError, setSourceError] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [syncResult, setSyncResult] = useState<SyncResult | null>(null);
  const [dateFilter, setDateFilter] = useState<DateFilter>("24h");
  const [selectedLocations, setSelectedLocations] = useState<string[]>(["Hyderabad", "Bengaluru", "Chennai", "Remote - India"]);
  const [companyCategoryFilter, setCompanyCategoryFilter] = useState<JobCompanyCategory | "all">("all");
  const [roleFilter, setRoleFilter] = useState<DiscoveredJobCategory | "all">("all");
  const [includeUnknownDates, setIncludeUnknownDates] = useState(true);
  const [includeUnspecifiedExperience, setIncludeUnspecifiedExperience] = useState(true);
  const [includeOverTwoYears, setIncludeOverTwoYears] = useState(false);
  const [outreachJobId, setOutreachJobId] = useState("");
  const autoSyncStarted = useRef(false);
  const [form, setForm] = useState({
    companyName: "",
    companyDomain: "",
    category: "other" as JobCompanyCategory,
    connector: "greenhouse" as JobDiscoveryConnector,
    boardKey: "",
  });

  const loadData = useCallback(async (showLoading: boolean) => {
    if (showLoading) setLoading(true);
    setError("");
    try {
      const [sourcesResponse, jobsResponse, resumesResponse] = await Promise.all([
        fetch("/api/job-discovery/sources", { cache: "no-store" }),
        fetch("/api/job-discovery/jobs", { cache: "no-store" }),
        fetch("/api/resumes", { cache: "no-store" }),
      ]);
      const [sourceData, jobsData, resumeData] = await Promise.all([
        sourcesResponse.json(),
        jobsResponse.json(),
        resumesResponse.json(),
      ]);
      if (!sourcesResponse.ok) throw new Error(sourceData.error || "Could not load discovery sources.");
      if (!jobsResponse.ok) throw new Error(jobsData.error || "Could not load discovered jobs.");
      if (!resumesResponse.ok) throw new Error(resumeData.error || "Could not load your saved resumes.");
      setSources(sourceData.sources || []);
      setProviders(sourceData.providers || []);
      setJobs(jobsData.jobs || []);
      setResumes(resumeData.resumes || []);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not load Job Discovery Hub.");
    } finally {
      if (showLoading) setLoading(false);
    }
  }, []);

  const syncSources = useCallback(async (configuredSources = sources) => {
    if (configuredSources.length === 0 && !providers.some((provider) => provider.configured)) {
      setNotice("Configure a supported job-search provider or add a public ATS board to start.");
      return;
    }
    setSyncing(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch("/api/job-discovery/sync", { method: "POST" });
      const data: SyncResult & { error?: string } = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not sync job boards.");
      setSyncResult(data);
      setNotice(`Checked ${data.successfulSources} of ${data.results.length} sources and found ${data.newCount} newly discovered job${data.newCount === 1 ? "" : "s"}.`);
      await loadData(false);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not sync job boards.");
    } finally {
      setSyncing(false);
    }
  }, [loadData, providers, sources]);

  useEffect(() => {
    void loadData(true).then(() => undefined);
  }, [loadData]);

  useEffect(() => {
    if (!loading && (sources.length > 0 || providers.some((provider) => provider.configured)) && !autoSyncStarted.current) {
      autoSyncStarted.current = true;
      void syncSources();
    }
  }, [loading, sources.length, providers, syncSources]);

  const selectedDateFilter = DATE_FILTERS.find((item) => item.id === dateFilter) || DATE_FILTERS[0];
  const recentJobs = jobs.filter((job) => isWithinRange(job.posted_at, 24));
  const jobsWithinDate = jobs.filter((job) =>
    isWithinRange(job.posted_at, selectedDateFilter.hours) || (!job.posted_at && includeUnknownDates),
  );
  const filteredJobs = useMemo(() => jobsWithinDate
    .filter((job) => includeOverTwoYears || job.experience_status !== "over-two-years")
    .filter((job) => includeUnspecifiedExperience || job.experience_status !== "unspecified")
    .filter((job) => roleFilter === "all" || job.job_category === roleFilter)
    .filter((job) => companyCategoryFilter === "all" || job.company_category === companyCategoryFilter)
    .filter((job) => matchesLocation(job, selectedLocations))
    .sort((left, right) => right.match_score - left.match_score
      || (right.posted_at ? new Date(right.posted_at).getTime() : 0) - (left.posted_at ? new Date(left.posted_at).getTime() : 0)),
  [jobsWithinDate, includeOverTwoYears, includeUnspecifiedExperience, roleFilter, companyCategoryFilter, selectedLocations]);

  const summary = [
    { label: "Open jobs", value: jobs.length },
    { label: "Posted in 24 hours", value: recentJobs.length },
    { label: "Fresher / entry-level", value: jobs.filter((job) => job.experience_min === 0).length },
    { label: "SDE-1", value: jobs.filter((job) => job.job_category === "sde1").length },
    { label: "Data Engineer", value: jobs.filter((job) => job.job_category === "data-engineer").length },
    { label: "Product-based", value: jobs.filter((job) => job.company_category === "product").length },
    { label: "High match (70%+)", value: jobs.filter((job) => job.match_score >= 70).length },
  ];

  async function addSource(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSavingSource(true);
    setSourceError("");
    setNotice("");
    try {
      const response = await fetch("/api/job-discovery/sources", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(form),
      });
      const data: { error?: string; source?: JobDiscoverySource } = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not save this source.");
      if (!data.source) throw new Error("The source was saved but could not be loaded.");
      setForm((current) => ({ ...current, boardKey: "" }));
      setNotice("Company board saved. Starting a sync now.");
      autoSyncStarted.current = true;
      await loadData(false);
      const updatedSources = [
        ...sources.filter((source) => source.id !== data.source?.id),
        data.source,
      ];
      await syncSources(updatedSources);
    } catch (reason) {
      setSourceError(reason instanceof Error ? reason.message : "Could not save this source.");
    } finally {
      setSavingSource(false);
    }
  }

  async function removeSource(id: string) {
    setSourceError("");
    const response = await fetch(`/api/job-discovery/sources?id=${encodeURIComponent(id)}`, { method: "DELETE" });
    const data: { error?: string } = await response.json();
    if (!response.ok) {
      setSourceError(data.error || "Could not remove this source.");
      return;
    }
    setNotice("Source and its cached postings removed.");
    setSyncResult(null);
    await loadData(false);
  }

  async function startOutreach(job: DiscoveredJob) {
    setOutreachJobId(job.id);
    setError("");
    try {
      const response = await fetch(`/api/job-discovery/${encodeURIComponent(job.id)}/outreach`, { method: "POST" });
      const data: { error?: string; jobId?: string } = await response.json();
      if (!response.ok || !data.jobId) throw new Error(data.error || "Could not prepare this job for outreach.");
      window.location.assign(`/outreach/prepare?jobId=${encodeURIComponent(data.jobId)}&autoSearch=1`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not start referral outreach.");
      setOutreachJobId("");
    }
  }

  function toggleLocation(location: string) {
    setSelectedLocations((current) =>
      current.includes(location) ? current.filter((value) => value !== location) : [...current, location],
    );
  }

  const resumeRole: Record<DiscoveredJobCategory, OutreachRole> = {
    sde1: "sde1",
    "data-engineer": "data-engineer",
  };

  if (loading) {
    return <main className="app-shell"><div className="workspace"><p className="loading-label">Loading Job Discovery Hub...</p></div></main>;
  }

  return (
    <main className="app-shell">
      <div className="background-glow background-glow-one" aria-hidden="true" />
      <div className="background-glow background-glow-two" aria-hidden="true" />
      <div className="workspace">
        <header className="topbar">
          <a className="brand-lockup" href="/" aria-label="Smart Gmail Sender home">
            <span className="brand-mark" aria-hidden="true">M</span>
            <span className="brand-copy"><strong>Smart Mail</strong><span>GMAIL WORKSPACE</span></span>
          </a>
          <WorkspaceNav />
        </header>

        <section className="feature-hero">
          <p className="eyebrow"><span className="eyebrow-mark" /> CENTRALIZED JOB DISCOVERY</p>
          <h1>Find the right role,<br /><span>then reach the right team.</span></h1>
          <p>Discover active entry-level SDE and Data Engineering roles from public ATS boards. Original posting dates stay unknown when a source does not provide them.</p>
          <div className="manual-source-note">
            Connect Adzuna, Jooble, JSearch, or public Remote OK alongside Greenhouse, Lever, Ashby, and SmartRecruiters company boards. It does not scrape LinkedIn, Naukri, Indeed, Wellfound, or Foundit, or bypass portal restrictions.
          </div>
        </section>

        {error && <p className="reply-global-error" role="alert">{error}</p>}
        {notice && <p className="reply-global-notice" role="status">{notice}</p>}

        <section className="discovery-summary" aria-label="Job discovery summary">
          {summary.map((card) => (
            <article className="discovery-stat" key={card.label}>
              <span>{card.label}</span>
              <strong>{card.value}</strong>
            </article>
          ))}
        </section>

        <section className="feature-grid discovery-setup">
          <form className="feature-card" onSubmit={(event) => void addSource(event)}>
            <div className="feature-heading">
              <div><p className="eyebrow">PUBLIC JOB BOARDS</p><h2>Configure a company source</h2></div>
              <span className="feature-count">{sources.length} active</span>
            </div>
            <div className="discovery-form-grid">
              <label className="form-field">
                <span className="field-heading"><span>Company name</span></span>
                <input value={form.companyName} onChange={(event) => setForm((current) => ({ ...current, companyName: event.target.value }))} maxLength={160} required />
              </label>
              <label className="form-field">
                <span className="field-heading"><span>Company domain</span></span>
                <input value={form.companyDomain} onChange={(event) => setForm((current) => ({ ...current, companyDomain: event.target.value }))} placeholder="example.com" required />
              </label>
              <label className="form-field">
                <span className="field-heading"><span>Company category</span><span className="field-caption">Set separately from job text</span></span>
                <select value={form.category} onChange={(event) => setForm((current) => ({ ...current, category: event.target.value as JobCompanyCategory }))}>
                  {JOB_COMPANY_CATEGORIES.map((category) => <option value={category.id} key={category.id}>{category.label}</option>)}
                </select>
              </label>
              <label className="form-field">
                <span className="field-heading"><span>ATS platform</span></span>
                <select value={form.connector} onChange={(event) => setForm((current) => ({ ...current, connector: event.target.value as JobDiscoveryConnector }))}>
                  {JOB_DISCOVERY_CONNECTORS.map((connector) => <option value={connector.id} key={connector.id}>{connector.label}</option>)}
                </select>
              </label>
              <label className="form-field discovery-board-key">
                <span className="field-heading"><span>{JOB_DISCOVERY_CONNECTORS.find((item) => item.id === form.connector)?.keyLabel}</span><span className="field-caption">Public board identifier</span></span>
                <input value={form.boardKey} onChange={(event) => setForm((current) => ({ ...current, boardKey: event.target.value }))} placeholder="Company ATS board ID" required />
              </label>
            </div>
            {sourceError && <p className="reply-global-error" role="alert">{sourceError}</p>}
            <button className="primary-button" type="submit" disabled={savingSource || syncing}>{savingSource ? "Saving source..." : "Add company board"}</button>
            <p className="field-help">Add a public board identifier from the company career site's ATS URL. Sources and company categories are private to your connected account.</p>
          </form>

          <section className="feature-card" aria-label="Configured company sources">
            <div className="feature-heading">
              <div><p className="eyebrow">CONFIGURED SOURCES</p><h2>Company boards</h2></div>
              <button className="add-lead-button" type="button" onClick={() => void syncSources()} disabled={syncing || (sources.length === 0 && !providers.some((provider) => provider.configured))}>
                {syncing ? "Refreshing..." : "Refresh jobs"}
              </button>
            </div>
            {sources.length === 0 ? (
              <div className="jobs-empty"><strong>No company boards configured</strong><span>API search providers can still discover jobs below.</span></div>
            ) : (
              <div className="job-list">
                {sources.map((source) => (
                  <article className="job-entry" key={source.id}>
                    <div className="job-entry-top">
                      <strong>{source.company?.name || "Company"}</strong>
                      <button className="text-button" type="button" onClick={() => void removeSource(source.id)}>Remove</button>
                    </div>
                    <span>{JOB_DISCOVERY_CONNECTORS.find((item) => item.id === source.connector)?.label} · {source.company?.category ? JOB_COMPANY_CATEGORIES.find((item) => item.id === source.company?.category)?.label : "Uncategorized"}</span>
                    <small>{source.company?.domain} · Last checked {source.last_synced_at ? new Date(source.last_synced_at).toLocaleString() : "not yet"}</small>
                  </article>
                ))}
              </div>
            )}
            <div className="job-list">
              <strong>Search providers</strong>
              {providers.map((provider) => (
                <article className="job-entry" key={provider.id}>
                  <div className="job-entry-top">
                    <strong>{provider.label}</strong>
                    <span className={provider.configured ? "discovery-new-badge" : "discovery-unknown-badge"}>
                      {provider.configured ? "Available" : "Needs setup"}
                    </span>
                  </div>
                  <small>{provider.note || (provider.configured ? "Credentials are configured on the server." : "Add the provider credentials to server environment variables.")}</small>
                </article>
              ))}
            </div>
            {syncResult?.results.map((result) => (
              <p className={result.warning ? "reply-global-error" : "field-help"} key={`${result.company}-${result.connector}`}>
                {result.company}: {result.warning || `${result.fetched} active jobs, ${result.newCount} new${result.closedCount ? `, ${result.closedCount} closed` : ""}`}
              </p>
            ))}
          </section>
        </section>

        <section className="feature-card discovery-filters" aria-label="Filter discovered jobs">
          <div className="feature-heading">
            <div><p className="eyebrow">FILTERS</p><h2>Refine your results</h2></div>
            <span className="feature-count">{filteredJobs.length} jobs</span>
          </div>
          <div className="discovery-form-grid">
            <label className="form-field">
              <span className="field-heading"><span>Posting date</span></span>
              <select value={dateFilter} onChange={(event) => setDateFilter(event.target.value as DateFilter)}>
                {DATE_FILTERS.map((item) => <option value={item.id} key={item.id}>{item.label}</option>)}
              </select>
            </label>
            <label className="form-field">
              <span className="field-heading"><span>Job category</span></span>
              <select value={roleFilter} onChange={(event) => setRoleFilter(event.target.value as DiscoveredJobCategory | "all")}>
                <option value="all">SDE and Data Engineering</option>
                <option value="sde1">SDE / Software Engineer</option>
                <option value="data-engineer">Data Engineer</option>
              </select>
            </label>
            <label className="form-field">
              <span className="field-heading"><span>Company category</span></span>
              <select value={companyCategoryFilter} onChange={(event) => setCompanyCategoryFilter(event.target.value as JobCompanyCategory | "all")}>
                <option value="all">All company categories</option>
                {JOB_COMPANY_CATEGORIES.map((category) => <option value={category.id} key={category.id}>{category.label}</option>)}
              </select>
            </label>
          </div>
          <div className="discovery-locations">
            <strong>Locations</strong>
            <div className="discovery-location-options">
              {LOCATIONS.map((location) => (
                <label key={location}>
                  <input type="checkbox" checked={selectedLocations.includes(location)} onChange={() => toggleLocation(location)} />
                  {location}
                </label>
              ))}
            </div>
          </div>
          <div className="discovery-locations">
            <div className="discovery-location-options">
              <label><input type="checkbox" checked={includeUnknownDates} onChange={(event) => setIncludeUnknownDates(event.target.checked)} /> Include unknown posting dates (shown as unknown)</label>
              <label><input type="checkbox" checked={includeUnspecifiedExperience} onChange={(event) => setIncludeUnspecifiedExperience(event.target.checked)} /> Include experience not specified</label>
              <label><input type="checkbox" checked={includeOverTwoYears} onChange={(event) => setIncludeOverTwoYears(event.target.checked)} /> Include jobs explicitly requiring over 2 years</label>
            </div>
          </div>
        </section>

        <section className="feature-card discovery-results">
          <div className="feature-heading">
            <div><p className="eyebrow">MATCHED OPPORTUNITIES</p><h2>Open jobs</h2></div>
            <span className="feature-count">Sorted by skill match</span>
          </div>
          <p className="field-help">
            Match scores compare descriptions with the role skill profiles from your requirements. Confirm the skills against your uploaded resumes; the private resume files themselves are not parsed. Your saved role resume is attached during outreach.
          </p>
          {filteredJobs.length === 0 ? (
            <div className="jobs-empty">
              <strong>{jobs.length === 0 ? "No jobs discovered yet" : "No jobs match these filters"}</strong>
              <span>{jobs.length === 0 ? "Configure provider credentials or a public ATS board, then refresh jobs." : "Try a wider date range, more locations, or include unknown posting dates."}</span>
            </div>
          ) : (
            <div className="job-list discovery-job-list">
              {filteredJobs.map((job) => {
                const resumeRoleId = resumeRole[job.job_category];
                const resume = resumes.find((item) => item.role === resumeRoleId);
                const newlyDiscovered = isWithinRange(job.first_discovered_at, 24);
                const companyCategory = JOB_COMPANY_CATEGORIES.find((item) => item.id === job.company_category)?.label || "Unclassified";
                const sourceLabel = providers.find((provider) => provider.id === job.source_platform)?.label || job.source_platform;
                return (
                  <article className="job-entry discovery-job" key={job.id}>
                    <div className="job-entry-top">
                      <div className="discovery-badges">
                        <span className={`role-pill ${job.job_category}`}>{job.job_category === "sde1" ? "SDE / Software" : "Data Engineering"}</span>
                        {newlyDiscovered && <span className="discovery-new-badge">Newly discovered</span>}
                        {!job.posted_at && <span className="discovery-unknown-badge">Posting date unknown</span>}
                      </div>
                      <strong className="discovery-score">{job.match_score}% match</strong>
                    </div>
                    <h3>{job.title}</h3>
                    <p className="job-company">{job.company_name} · {companyCategory}</p>
                    <div className="discovery-job-meta">
                      <span>{[job.city, job.state, job.country].filter(Boolean).join(", ") || "Location not specified"}</span>
                      <span>{job.work_mode === "unknown" ? "Work mode not specified" : job.work_mode}</span>
                      <span>{experienceLabel(job)}</span>
                      <span>{timeSince(job.posted_at)}</span>
                      {job.last_updated_at && <span>Updated {new Date(job.last_updated_at).toLocaleDateString()}</span>}
                    </div>
                    {job.external_job_id && <p className="field-help">Requisition ID: {job.external_job_id}</p>}
                    {job.employment_type && <p className="field-help">Employment: {job.employment_type}</p>}
                    <p className="field-help">Source: {sourceLabel} · First discovered {new Date(job.first_discovered_at).toLocaleString()}</p>
                    <div className="discovery-skills">
                      <div><strong>Matching skills</strong><span>{job.matching_skills.length ? job.matching_skills.join(", ") : "No configured skills found in description."}</span></div>
                      <div><strong>Skills not found</strong><span>{job.missing_skills.join(", ") || "All listed profile skills found."}</span></div>
                    </div>
                    <p className="field-help">Recommended resume: {job.resume_recommendation || "No role profile"}</p>
                    <details className="job-post-text">
                      <summary>View job description</summary>
                      <p>{job.description || "No description provided by the source."}</p>
                    </details>
                    <div className="discovery-job-actions">
                      <a className="add-lead-button" href={job.original_url} target="_blank" rel="noreferrer">Original posting</a>
                      <a className="add-lead-button" href={job.application_url} target="_blank" rel="noreferrer">Apply</a>
                      <button
                        className="primary-button"
                        type="button"
                        disabled={!resume || outreachJobId === job.id}
                        title={!resume ? "Upload the matching role resume before starting outreach." : undefined}
                        onClick={() => void startOutreach(job)}
                      >
                        {outreachJobId === job.id ? "Preparing..." : "Find referral contacts"}
                      </button>
                      {!resume && <span className="field-help">Upload the {RESUME_SKILL_PROFILES[job.job_category].label} to start outreach.</span>}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </main>
  );
}
