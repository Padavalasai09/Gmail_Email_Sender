"use client";

import { FormEvent, useMemo, useState } from "react";

export type HiringTeamMember = {
  name: string;
  title: string;
  linkedin_url: string | null;
};

export type MatchedJobResult = {
  job_key: string;
  linkedin_job_id: string;
  title: string;
  company: string;
  company_url: string | null;
  org_size?: string;
  org_size_reason?: string;
  location: string;
  workplace_type: string;
  employment_type: string;
  posted_text: string;
  experience_required: string;
  experience_min: number | null;
  experience_max: number | null;
  experience_fit: string;
  required_skills: string[];
  matching_skills: string[];
  missing_skills: string[];
  skill_match_pct: number;
  experience_match_pct: number;
  match_score: number;
  description: string;
  linkedin_job_url: string;
  apply_url: string | null;
  is_easy_apply: boolean;
  hiring_manager_name: string | null;
  hiring_manager_title: string | null;
  hiring_manager_url: string | null;
  hiring_team: HiringTeamMember[];
  emails: string[];
  applicant_count_text: string;
  has_contact_info: boolean;
  checked_at: string;
  job_id?: string;
  source_query?: string;
  first_seen_at?: string;
  last_seen_at?: string;
  seen_count?: number;
};

export type JobRunMeta = {
  job_id: string;
  query: string;
  started_at: string;
};

export type JobScanPayload = {
  query: string;
  max_jobs: number;
  location: string;
  company: string;
  date_posted: "past-24h" | "past-week" | "past-month" | "any";
  experience_levels: string[];
  job_types: string[];
  workplace_types: string[];
  easy_apply_only: boolean;
  under_10_applicants: boolean;
  sort_by: "DD" | "R";
  candidate_role: string;
  candidate_years: number;
  candidate_skills: string[];
  resume_text: string;
  experience_filter_mode: "all" | "exclude-over" | "strict-range";
  strict_title_match: boolean;
  small_orgs_priority: boolean;
  small_orgs_only: boolean;
  min_match_score: number;
  min_delay: number;
  max_delay: number;
};

const ROLE_PRESETS: Record<string, { label: string; query: string; years: number; skills: string[] }> = {
  "data-engineer": {
    label: "Data Engineer",
    query: "Data Engineer",
    years: 1,
    skills: ["Python", "SQL", "PySpark", "Databricks", "Azure Data Factory", "Azure", "ETL/ELT", "Data Pipelines", "Apache Spark", "Data Warehousing"],
  },
  sde1: {
    label: "SDE-1",
    query: "Software Development Engineer",
    years: 1,
    skills: ["Python", "JavaScript", "TypeScript", "Node.js", "REST APIs", "SQL", "DSA", "React", "PostgreSQL", "Git"],
  },
  "ai-ml": {
    label: "AI/ML Engineer",
    query: "Machine Learning Engineer",
    years: 1,
    skills: ["Python", "PyTorch", "Machine Learning", "Deep Learning", "Computer Vision", "NLP", "Transformers", "LLMs", "Generative AI", "RAG", "Vector Databases", "FastAPI", "Docker"],
  },
  custom: {
    label: "Custom",
    query: "",
    years: 1,
    skills: [],
  },
};

const EXP_LEVEL_OPTIONS = [
  { id: "internship", label: "Internship" },
  { id: "entry-level", label: "Entry Level" },
  { id: "associate", label: "Associate" },
  { id: "mid-senior", label: "Mid-Senior" },
  { id: "director", label: "Director" },
  { id: "executive", label: "Executive" },
];

const JOB_TYPE_OPTIONS = [
  { id: "full-time", label: "Full-time" },
  { id: "part-time", label: "Part-time" },
  { id: "contract", label: "Contract" },
  { id: "temporary", label: "Temporary" },
  { id: "internship", label: "Internship" },
];

const WORKPLACE_OPTIONS = [
  { id: "on-site", label: "On-site" },
  { id: "hybrid", label: "Hybrid" },
  { id: "remote", label: "Remote" },
];

function toggleValue(list: string[], id: string): string[] {
  return list.includes(id) ? list.filter((x) => x !== id) : [...list, id];
}

function shortUrlLabel(rawUrl: string) {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./, "");
  } catch {
    return "Apply link";
  }
}

function fitLabel(fit: string) {
  if (fit === "good") return "Good Fit";
  if (fit === "stretch") return "Stretch";
  if (fit === "overqualified") return "Overqualified";
  if (fit === "too-senior") return "Over Range";
  return "Unspecified";
}

function orgSizeLabel(size?: string) {
  if (size === "small-scale") return "Small-Scale";
  if (size === "startup") return "Startup";
  if (size === "mid-size") return "Mid-Size";
  if (size === "enterprise") return "Enterprise";
  return "Unknown Size";
}

function scoreTone(score: number) {
  if (score >= 75) return "is-high";
  if (score >= 50) return "is-mid";
  return "is-low";
}

function formatRunDate(iso: string) {
  try {
    return new Date(iso).toLocaleString([], {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return iso;
  }
}

export function JobScannerForm({
  isActive,
  isStarting,
  isStopping,
  scraperOffline,
  formError,
  onClearError,
  onStart,
  onStop,
}: {
  isActive: boolean;
  isStarting: boolean;
  isStopping: boolean;
  scraperOffline: boolean;
  formError: string;
  onClearError: () => void;
  onStart: (payload: JobScanPayload) => Promise<void>;
  onStop: () => Promise<void>;
}) {
  const [rolePreset, setRolePreset] = useState("data-engineer");
  const [query, setQuery] = useState("Data Engineer");
  const [location, setLocation] = useState("India");
  const [company, setCompany] = useState("");
  const [maxJobs, setMaxJobs] = useState(15);
  const [datePosted, setDatePosted] = useState<JobScanPayload["date_posted"]>("past-week");
  const [sortBy, setSortBy] = useState<JobScanPayload["sort_by"]>("DD");
  const [expLevels, setExpLevels] = useState<string[]>(["entry-level", "associate"]);
  const [jobTypes, setJobTypes] = useState<string[]>(["full-time"]);
  const [workplaceTypes, setWorkplaceTypes] = useState<string[]>(["remote"]);
  const [easyApplyOnly, setEasyApplyOnly] = useState(false);
  const [under10, setUnder10] = useState(false);
  const [candidateYears, setCandidateYears] = useState(2);
  const [skillsText, setSkillsText] = useState(ROLE_PRESETS["data-engineer"].skills.join(", "));
  const [resumeText, setResumeText] = useState("");
  const [expFilterMode, setExpFilterMode] = useState<JobScanPayload["experience_filter_mode"]>("exclude-over");
  const [strictTitleMatch, setStrictTitleMatch] = useState(true);
  const [smallOrgsPriority, setSmallOrgsPriority] = useState(true);
  const [smallOrgsOnly, setSmallOrgsOnly] = useState(false);
  const [minScore, setMinScore] = useState(0);
  const [minDelay, setMinDelay] = useState(3);
  const [maxDelay, setMaxDelay] = useState(6);
  const [localError, setLocalError] = useState("");

  function selectPreset(presetKey: string) {
    setRolePreset(presetKey);
    const preset = ROLE_PRESETS[presetKey];
    if (!preset) return;
    if (preset.query) setQuery(preset.query);
    setCandidateYears(preset.years);
    if (preset.skills.length > 0) setSkillsText(preset.skills.join(", "));
    onClearError();
    setLocalError("");
  }

  function handleResumeFile(file: File | undefined) {
    if (!file) return;
    if (!file.name.toLowerCase().endsWith(".txt") && !file.name.toLowerCase().endsWith(".md")) {
      setLocalError("For file upload here, use a .txt or .md resume — or paste your resume text directly below.");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        setResumeText(reader.result.slice(0, 20000));
        setLocalError("");
      }
    };
    reader.readAsText(file);
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!query.trim()) {
      setLocalError("Enter a job title or search keywords.");
      return;
    }
    if (Number.isNaN(maxJobs) || maxJobs < 1 || maxJobs > 100) {
      setLocalError("Number of jobs must be between 1 and 100.");
      return;
    }
    if (Number.isNaN(minDelay) || minDelay < 1 || Number.isNaN(maxDelay) || maxDelay < minDelay) {
      setLocalError("Ensure Min delay >= 1s and Max delay >= Min delay.");
      return;
    }
    setLocalError("");
    const skills = skillsText
      .split(/[,;\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    void onStart({
      query: query.trim(),
      max_jobs: Math.floor(maxJobs),
      location: location.trim(),
      company: company.trim(),
      date_posted: datePosted,
      experience_levels: expLevels,
      job_types: jobTypes,
      workplace_types: workplaceTypes,
      easy_apply_only: easyApplyOnly,
      under_10_applicants: under10,
      sort_by: sortBy,
      candidate_role: rolePreset,
      candidate_years: candidateYears,
      candidate_skills: skills,
      resume_text: resumeText.trim(),
      experience_filter_mode: expFilterMode,
      strict_title_match: strictTitleMatch,
      small_orgs_priority: smallOrgsPriority,
      small_orgs_only: smallOrgsOnly,
      min_match_score: minScore,
      min_delay: minDelay,
      max_delay: maxDelay,
    });
  }

  const displayError = localError || formError;

  return (
    <form className="ljs-form" onSubmit={handleSubmit}>
      {/* Row 1 */}
      <div className="ljs-grid-3">
        <label className="jdh-field">
          <span className="jdh-field-label">Job Title / Keywords</span>
          <input
            type="text"
            className="jdh-input"
            value={query}
            disabled={isActive}
            onChange={(e) => { setQuery(e.target.value); setLocalError(""); onClearError(); }}
            placeholder="e.g., Data Engineer, SDE-1, AI/ML Engineer"
          />
        </label>
        <label className="jdh-field">
          <span className="jdh-field-label">Location</span>
          <input
            type="text"
            className="jdh-input"
            value={location}
            disabled={isActive}
            onChange={(e) => setLocation(e.target.value)}
            placeholder="India, Bengaluru, Remote..."
          />
        </label>
        <label className="jdh-field">
          <span className="jdh-field-label">Max Jobs</span>
          <input
            type="number"
            className="jdh-input"
            min={1}
            max={100}
            value={maxJobs}
            disabled={isActive}
            onChange={(e) => setMaxJobs(Number(e.target.value))}
          />
        </label>
      </div>

      {/* Row 2 */}
      <div className="ljs-grid-even-3">
        <label className="jdh-field">
          <span className="jdh-field-label">Company (optional)</span>
          <input
            type="text"
            className="jdh-input"
            value={company}
            disabled={isActive}
            onChange={(e) => setCompany(e.target.value)}
            placeholder="Leave blank for startups"
          />
        </label>
        <label className="jdh-field">
          <span className="jdh-field-label">Date Posted</span>
          <select className="jdh-select" value={datePosted} disabled={isActive} onChange={(e) => setDatePosted(e.target.value as JobScanPayload["date_posted"])}>
            <option value="past-24h">Past 24 hours</option>
            <option value="past-week">Past week</option>
            <option value="past-month">Past month</option>
            <option value="any">Any time</option>
          </select>
        </label>
        <label className="jdh-field">
          <span className="jdh-field-label">Sort By</span>
          <select className="jdh-select" value={sortBy} disabled={isActive} onChange={(e) => setSortBy(e.target.value as JobScanPayload["sort_by"])}>
            <option value="DD">Most recent</option>
            <option value="R">Most relevant</option>
          </select>
        </label>
      </div>

      {/* Chip Selectors */}
      <div className="ljs-chip-section">
        <span className="jdh-preset-caption">Experience level</span>
        <div className="jdh-sources-chips">
          {EXP_LEVEL_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              disabled={isActive}
              className={`jdh-src-chip ${expLevels.includes(opt.id) ? "is-active" : ""}`}
              onClick={() => setExpLevels((cur) => toggleValue(cur, opt.id))}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      <div className="ljs-chip-section">
        <span className="jdh-preset-caption">Job type</span>
        <div className="jdh-sources-chips">
          {JOB_TYPE_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              disabled={isActive}
              className={`jdh-src-chip ${jobTypes.includes(opt.id) ? "is-active" : ""}`}
              onClick={() => setJobTypes((cur) => toggleValue(cur, opt.id))}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      <div className="ljs-chip-section">
        <span className="jdh-preset-caption">Workplace preference</span>
        <div className="jdh-sources-chips">
          {WORKPLACE_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              disabled={isActive}
              className={`jdh-src-chip ${workplaceTypes.includes(opt.id) ? "is-active" : ""}`}
              onClick={() => setWorkplaceTypes((cur) => toggleValue(cur, opt.id))}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {/* Priority Toggle Pills */}
      <div className="jdh-prefs-row" style={{ marginTop: 2 }}>
        <label className={`jdh-pref-pill ${smallOrgsPriority ? "is-checked" : ""}`}>
          <input type="checkbox" checked={smallOrgsPriority} disabled={isActive} onChange={(e) => setSmallOrgsPriority(e.target.checked)} />
          <span>Small-scale orgs first</span>
        </label>
        <label className={`jdh-pref-pill ${smallOrgsOnly ? "is-checked" : ""}`}>
          <input type="checkbox" checked={smallOrgsOnly} disabled={isActive} onChange={(e) => setSmallOrgsOnly(e.target.checked)} />
          <span>Skip large MNCs</span>
        </label>
        <label className={`jdh-pref-pill ${strictTitleMatch ? "is-checked" : ""}`}>
          <input type="checkbox" checked={strictTitleMatch} disabled={isActive} onChange={(e) => setStrictTitleMatch(e.target.checked)} />
          <span>Exact role title only</span>
        </label>
        <label className={`jdh-pref-pill ${easyApplyOnly ? "is-checked" : ""}`}>
          <input type="checkbox" checked={easyApplyOnly} disabled={isActive} onChange={(e) => setEasyApplyOnly(e.target.checked)} />
          <span>Easy Apply only</span>
        </label>
        <label className={`jdh-pref-pill ${under10 ? "is-checked" : ""}`}>
          <input type="checkbox" checked={under10} disabled={isActive} onChange={(e) => setUnder10(e.target.checked)} />
          <span>Under 10 applicants</span>
        </label>
      </div>

      {/* Profile Matching Box */}
      <div className="ljs-profile-card">
        <div className="ljs-profile-head">
          <strong>Profile &amp; Experience Matching</strong>
          <div className="jdh-segmented">
            {Object.entries(ROLE_PRESETS).map(([key, preset]) => (
              <button
                key={key}
                type="button"
                disabled={isActive}
                className={`jdh-seg-btn ${rolePreset === key ? "is-active" : ""}`}
                onClick={() => selectPreset(key)}
              >
                {preset.label}
              </button>
            ))}
          </div>
        </div>

        <div className="ljs-grid-even-3">
          <label className="jdh-field">
            <span className="jdh-field-label">Your Experience (yrs)</span>
            <input
              type="number"
              className="jdh-input"
              min={0}
              max={30}
              step={1}
              value={candidateYears}
              disabled={isActive}
              onChange={(e) => setCandidateYears(Number(e.target.value))}
            />
          </label>
          <label className="jdh-field">
            <span className="jdh-field-label">Experience Filter</span>
            <select className="jdh-select" value={expFilterMode} disabled={isActive} onChange={(e) => setExpFilterMode(e.target.value as JobScanPayload["experience_filter_mode"])}>
              <option value="exclude-over">Skip above my exp</option>
              <option value="strict-range">Strict match only</option>
              <option value="all">Keep all &amp; rank %</option>
            </select>
          </label>
          <label className="jdh-field">
            <span className="jdh-field-label">Min Match %</span>
            <input
              type="number"
              className="jdh-input"
              min={0}
              max={100}
              step={1}
              value={minScore}
              disabled={isActive}
              onChange={(e) => setMinScore(Number(e.target.value))}
            />
          </label>
        </div>

        <label className="jdh-field" style={{ marginTop: 10 }}>
          <span className="jdh-field-label">Your Technical Skills (comma-separated)</span>
          <input
            type="text"
            className="jdh-input"
            value={skillsText}
            disabled={isActive}
            onChange={(e) => setSkillsText(e.target.value)}
            placeholder="Python, SQL, PySpark, Databricks..."
          />
        </label>

        <details className="li-post-details" style={{ marginTop: 10 }}>
          <summary>Optional: attach or paste resume text for deeper skill matching</summary>
          <div style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 6 }}>
            <input
              type="file"
              accept=".txt,.md"
              disabled={isActive}
              onChange={(e) => handleResumeFile(e.target.files?.[0])}
              style={{ fontSize: 12 }}
            />
            <textarea
              value={resumeText}
              disabled={isActive}
              onChange={(e) => setResumeText(e.target.value)}
              placeholder="Paste resume text here so additional skills are auto-detected during scoring..."
              rows={4}
              className="li-resume-textarea"
            />
          </div>
        </details>
      </div>

      {/* Delays */}
      <div className="ljs-grid-2">
        <label className="jdh-field">
          <span className="jdh-field-label">Min Delay Between Jobs (s)</span>
          <input type="number" className="jdh-input" min={1} max={60} step={0.5} value={minDelay} disabled={isActive} onChange={(e) => setMinDelay(Number(e.target.value))} />
        </label>
        <label className="jdh-field">
          <span className="jdh-field-label">Max Delay Between Jobs (s)</span>
          <input type="number" className="jdh-input" min={1} max={60} step={0.5} value={maxDelay} disabled={isActive} onChange={(e) => setMaxDelay(Number(e.target.value))} />
        </label>
      </div>

      {displayError && <p className="ai-inline-error">{displayError}</p>}

      <div className="jdh-form-footer" style={{ marginTop: 4 }}>
        <div className="jdh-criteria-summary">
          <span className="jdh-summary-tag">{query || "—"}</span>
          <span className="jdh-summary-tag">{candidateYears}y max exp</span>
          {smallOrgsPriority && <span className="jdh-summary-tag">Small-scale first</span>}
        </div>
        <div className="jdh-cta-group">
          {isActive && (
            <button type="button" className="li-stop-button" style={{ height: 42 }} disabled={isStopping} onClick={() => void onStop()}>
              {isStopping ? "Stopping..." : "Stop"}
            </button>
          )}
          <button type="submit" className="jdh-btn-primary" disabled={isActive || isStarting || scraperOffline}>
            {isStarting ? "Starting..." : isActive ? "Scanning Jobs..." : "Scan Matching Jobs"}
          </button>
        </div>
      </div>
    </form>
  );
}

export function JobScannerResults({
  currentJobs,
  savedJobs,
  runs,
  viewingJobId,
  viewSource,
  loadingSaved,
  visitedLinks,
  recipientSet,
  contactedSet,
  copiedKey,
  onChangeViewSource,
  onRefreshSaved,
  onMarkVisited,
  onCopy,
  onAddEmails,
}: {
  currentJobs: MatchedJobResult[];
  savedJobs: MatchedJobResult[];
  runs: JobRunMeta[];
  viewingJobId: string | null;
  viewSource: "current" | "saved";
  loadingSaved: boolean;
  visitedLinks: Set<string>;
  recipientSet: Set<string>;
  contactedSet: Set<string>;
  copiedKey: string;
  onChangeViewSource: (src: "current" | "saved") => void;
  onRefreshSaved: () => void;
  onMarkVisited: (url: string, kind: "apply" | "post") => void;
  onCopy: (key: string, value: string, label: string) => void;
  onAddEmails: (emails: string[], label: string) => void;
}) {
  const [subFilter, setSubFilter] = useState<"all" | "small" | "high" | "team" | "external" | "easy">("all");
  const [sortOrder, setSortOrder] = useState<"match" | "exp" | "recent">("match");
  const [searchText, setSearchText] = useState("");
  const [collapsedRuns, setCollapsedRuns] = useState<Set<string>>(new Set());

  const activeList = viewSource === "saved" ? savedJobs : currentJobs;

  const stats = useMemo(() => ({
    total: activeList.length,
    highMatch: activeList.filter((j) => j.match_score >= 70).length,
    smallScale: activeList.filter((j) => j.org_size === "small-scale" || j.org_size === "startup").length,
    withTeam: activeList.filter((j) => Boolean(j.hiring_manager_url || j.hiring_manager_name || j.hiring_team?.length)).length,
  }), [activeList]);

  const filteredJobs = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    const filtered = activeList.filter((j) => {
      if (subFilter === "small" && j.org_size !== "small-scale" && j.org_size !== "startup") return false;
      if (subFilter === "high" && j.match_score < 70) return false;
      if (subFilter === "team" && !j.hiring_manager_url && !j.hiring_manager_name && !(j.hiring_team?.length)) return false;
      if (subFilter === "external" && (!j.apply_url || j.apply_url.includes("linkedin.com/jobs/view/"))) return false;
      if (subFilter === "easy" && !j.is_easy_apply) return false;
      if (!q) return true;
      return [
        j.title,
        j.company,
        j.location,
        j.workplace_type,
        j.experience_required,
        j.hiring_manager_name,
        j.source_query,
        ...(j.required_skills || []),
        ...(j.emails || []),
      ]
        .filter(Boolean)
        .some((v) => String(v).toLowerCase().includes(q));
    });

    return [...filtered].sort((a, b) => {
      if (sortOrder === "recent") return new Date(b.checked_at).getTime() - new Date(a.checked_at).getTime();
      if (sortOrder === "exp") return b.experience_match_pct - a.experience_match_pct || b.match_score - a.match_score;
      return b.match_score - a.match_score || b.experience_match_pct - a.experience_match_pct;
    });
  }, [activeList, searchText, sortOrder, subFilter]);

  const groupedSavedRuns = useMemo(() => {
    if (viewSource !== "saved") return [];
    const runMetaById = new Map(runs.map((r) => [r.job_id, r]));
    const groups = new Map<string, { jobId: string; query: string; startedAt: string; jobs: MatchedJobResult[] }>();
    for (const job of filteredJobs) {
      const jid = job.job_id || "unknown";
      const meta = runMetaById.get(jid);
      const existing = groups.get(jid);
      if (existing) existing.jobs.push(job);
      else groups.set(jid, { jobId: jid, query: meta?.query || job.source_query || "Job scan run", startedAt: meta?.started_at || job.last_seen_at || job.checked_at, jobs: [job] });
    }
    return Array.from(groups.values()).sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime());
  }, [filteredJobs, runs, viewSource]);

  function toggleCollapse(jobId: string) {
    setCollapsedRuns((prev) => {
      const next = new Set(prev);
      if (next.has(jobId)) next.delete(jobId);
      else next.add(jobId);
      return next;
    });
  }

  function renderJobCards(list: MatchedJobResult[]) {
    return (
      <div className="ljs-job-list">
        {list.map((job) => {
          const applyUrl = job.apply_url;
          const isExternalApply = Boolean(applyUrl && !applyUrl.includes("linkedin.com/jobs/view/"));
          const applyVisited = Boolean(applyUrl && visitedLinks.has(applyUrl));
          const jobVisited = visitedLinks.has(job.linkedin_job_url);
          const orgKey = job.org_size || "unknown";
          const team = job.hiring_team && job.hiring_team.length > 0
            ? job.hiring_team
            : job.hiring_manager_name
              ? [{ name: job.hiring_manager_name, title: job.hiring_manager_title || "Hiring Team", linkedin_url: job.hiring_manager_url }]
              : [];

          return (
            <article className={`ljs-job-card ${applyVisited ? "is-visited" : ""}`} key={`${job.job_id || "cur"}:${job.job_key}`}>
              <div className="ljs-card-top">
                <div style={{ minWidth: 0 }}>
                  <h3 className="ljs-card-title">{job.title}</h3>
                  <div className="ljs-card-meta">
                    {job.company_url ? (
                      <a href={job.company_url} target="_blank" rel="noreferrer"><strong>{job.company || "Company"}</strong></a>
                    ) : (
                      <strong style={{ color: "#0f172a" }}>{job.company || "Company"}</strong>
                    )}
                    <span className={`fj-size-badge is-${orgKey}`} title={job.org_size_reason || ""}>
                      {orgSizeLabel(orgKey)}
                    </span>
                    {job.location && <span>· {job.location}</span>}
                    {job.workplace_type && job.workplace_type !== "Unknown" && (
                      <span className="jdh-source-pill">{job.workplace_type}</span>
                    )}
                    {job.employment_type && <span className="jdh-source-pill">{job.employment_type}</span>}
                    {job.posted_text && <span>· {job.posted_text}</span>}
                    {job.applicant_count_text && <span>· {job.applicant_count_text}</span>}
                  </div>
                </div>

                <div className={`ljs-score-box ${scoreTone(job.match_score)}`}>
                  <strong>{job.match_score}%</strong>
                  <span>Match</span>
                  <small>Exp {job.experience_match_pct}% · Skill {job.skill_match_pct}%</small>
                </div>
              </div>

              <div className="ljs-details-grid">
                <div>
                  <span className="ljs-detail-label">Experience Required</span>
                  <div className="jdh-action-row">
                    <span className={`fj-exp-badge is-${job.experience_fit === "good" ? "exact" : job.experience_fit === "stretch" ? "overlap" : "unspecified"}`}>
                      {job.experience_required || "Not specified"}
                    </span>
                    <span className="jdh-source-pill">{fitLabel(job.experience_fit)}</span>
                  </div>
                </div>

                <div>
                  <span className="ljs-detail-label">Hiring Team / Recruiter</span>
                  {team.length > 0 ? (
                    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                      {team.map((member, idx) => (
                        <div className="jdh-action-row" key={`${member.name}-${idx}`}>
                          {member.linkedin_url ? (
                            <a className="li-hm-pill" href={member.linkedin_url} target="_blank" rel="noreferrer" title={member.title || member.name}>
                              <strong>{member.name}</strong>
                              {member.title && <span>· {member.title}</span>}
                              <span aria-hidden="true">↗</span>
                            </a>
                          ) : (
                            <span className="li-hm-pill is-static">
                              <strong>{member.name}</strong>
                              {member.title && <span>· {member.title}</span>}
                            </span>
                          )}
                          {member.linkedin_url && (
                            <button
                              type="button"
                              className="jdh-recip-btn"
                              onClick={() => onCopy(`hm:${job.job_key}:${idx}`, member.linkedin_url!, "profile URL")}
                            >
                              {copiedKey === `hm:${job.job_key}:${idx}` ? "✓" : "Copy"}
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  ) : (
                    <span className="field-caption">Not listed on posting</span>
                  )}
                </div>
              </div>

              {(job.matching_skills.length > 0 || job.missing_skills.length > 0) && (
                <div className="ljs-skills-bar">
                  {job.matching_skills.map((skill) => (
                    <span className="li-skill-pill is-match" key={`m-${skill}`}>✓ {skill}</span>
                  ))}
                  {job.missing_skills.slice(0, 8).map((skill) => (
                    <span className="li-skill-pill is-miss" key={`x-${skill}`}>{skill}</span>
                  ))}
                </div>
              )}

              {job.emails && job.emails.length > 0 && (
                <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 12 }}>
                  {job.emails.map((em) => {
                    const isAdded = recipientSet.has(em.toLowerCase());
                    const isContacted = contactedSet.has(em.toLowerCase());
                    return (
                      <div key={em} className="jdh-email-card" style={{ width: "auto" }}>
                        {isContacted && <span className="li-dot-amber" />}
                        <a href={`mailto:${em}?subject=${encodeURIComponent(`Application for ${job.title}`)}`} className="jdh-email-link">
                          {em}
                        </a>
                        <button
                          type="button"
                          className={`jdh-recip-btn ${isAdded ? "is-added" : ""}`}
                          disabled={isAdded}
                          onClick={() => onAddEmails([em], em)}
                        >
                          {isAdded ? "Added ✓" : "+ Recipient"}
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}

              <div className="ljs-card-footer">
                <div className="jdh-action-row">
                  <a
                    className={`jdh-btn-ghost ${jobVisited ? "is-active" : ""}`}
                    style={{ height: 32 }}
                    href={job.linkedin_job_url}
                    target="_blank"
                    rel="noreferrer"
                    onClick={() => onMarkVisited(job.linkedin_job_url, "post")}
                    onAuxClick={(e) => { if (e.button === 1) onMarkVisited(job.linkedin_job_url, "post"); }}
                  >
                    {jobVisited ? "Visited LinkedIn ✓" : "LinkedIn Job ↗"}
                  </a>
                  {applyUrl && (
                    <a
                      className={`jdh-apply-btn ${applyVisited ? "is-visited" : ""}`}
                      style={{ height: 32 }}
                      href={applyUrl}
                      target="_blank"
                      rel="noreferrer"
                      title={applyUrl}
                      onClick={() => onMarkVisited(applyUrl, "apply")}
                      onAuxClick={(e) => { if (e.button === 1) onMarkVisited(applyUrl, "apply"); }}
                    >
                      {isExternalApply ? `Apply on ${shortUrlLabel(applyUrl)}` : "Easy Apply"} {applyVisited ? "✓" : "↗"}
                    </a>
                  )}
                  {applyUrl && (
                    <button
                      type="button"
                      className="jdh-btn-ghost"
                      style={{ height: 32 }}
                      onClick={() => onCopy(`ja:${job.job_key}`, applyUrl, "apply URL")}
                    >
                      {copiedKey === `ja:${job.job_key}` ? "Copied ✓" : "Copy Apply"}
                    </button>
                  )}
                  {applyUrl && /myworkdayjobs\.com|myworkdaysite\.com|workday\.com/i.test(applyUrl) && (
                    <a
                      className="jdh-btn-success"
                      style={{ height: 32 }}
                      href={`/workday?url=${encodeURIComponent(applyUrl)}&title=${encodeURIComponent(job.title)}&company=${encodeURIComponent(job.company)}`}
                    >
                      Auto-fill Workday
                    </a>
                  )}
                </div>

                {job.description && (
                  <details className="li-post-details" style={{ marginTop: 0 }}>
                    <summary>Full description</summary>
                    <p>{job.description}</p>
                  </details>
                )}
              </div>
            </article>
          );
        })}
      </div>
    );
  }

  return (
    <section className="jdh-card" style={{ marginTop: 18 }}>
      <div className="jdh-card-head">
        <div>
          <p className="jdh-card-eyebrow">{viewSource === "saved" ? "Local SQLite Database" : "Matched & Ranked Jobs"}</p>
          <h2>{viewSource === "saved" ? "Previously Scanned Jobs" : "LinkedIn Job Matches"}</h2>
        </div>
        <div className="jdh-hero-actions">
          <a
            className="jdh-btn-ghost"
            style={{
              pointerEvents: (viewSource === "saved" ? savedJobs.length === 0 : !viewingJobId || currentJobs.length === 0) ? "none" : "auto",
              opacity: (viewSource === "saved" ? savedJobs.length === 0 : !viewingJobId || currentJobs.length === 0) ? 0.5 : 1,
            }}
            href={
              viewSource === "saved"
                ? "/api/linkedin/jobs/saved/export?format=csv"
                : viewingJobId
                  ? `/api/linkedin/runs/${encodeURIComponent(viewingJobId)}/export?format=csv&only_contact=false`
                  : "#"
            }
          >
            Export CSV
          </a>
          <a
            className="jdh-btn-ghost"
            style={{
              pointerEvents: (viewSource === "saved" ? savedJobs.length === 0 : !viewingJobId || currentJobs.length === 0) ? "none" : "auto",
              opacity: (viewSource === "saved" ? savedJobs.length === 0 : !viewingJobId || currentJobs.length === 0) ? 0.5 : 1,
            }}
            href={
              viewSource === "saved"
                ? "/api/linkedin/jobs/saved/export?format=json"
                : viewingJobId
                  ? `/api/linkedin/runs/${encodeURIComponent(viewingJobId)}/export?format=json&only_contact=false`
                  : "#"
            }
          >
            Export JSON
          </a>
        </div>
      </div>

      {/* KPI Row */}
      <div className="jdh-kpi-grid">
        <div className="jdh-kpi">
          <div className="jdh-kpi-label">Matched Jobs</div>
          <div className="jdh-kpi-value">{stats.total}</div>
        </div>
        <div className="jdh-kpi is-green">
          <div className="jdh-kpi-label">Small-Scale / Startup</div>
          <div className="jdh-kpi-value">{stats.smallScale}</div>
        </div>
        <div className="jdh-kpi is-blue">
          <div className="jdh-kpi-label">70%+ Match</div>
          <div className="jdh-kpi-value">{stats.highMatch}</div>
        </div>
        <div className="jdh-kpi is-indigo">
          <div className="jdh-kpi-label">With Hiring Team</div>
          <div className="jdh-kpi-value">{stats.withTeam}</div>
        </div>
      </div>

      {/* View Tabs */}
      <div className="jdh-toolbar">
        <div className="jdh-view-tabs" role="tablist">
          <button type="button" className={`jdh-view-tab ${viewSource === "current" ? "is-active" : ""}`} onClick={() => onChangeViewSource("current")}>
            Current Run
            <span className="jdh-tab-count">{currentJobs.length}</span>
          </button>
          <button type="button" className={`jdh-view-tab ${viewSource === "saved" ? "is-active" : ""}`} onClick={() => { onChangeViewSource("saved"); onRefreshSaved(); }}>
            Previously Collected
            <span className="jdh-tab-count">{savedJobs.length}</span>
          </button>
        </div>
        {viewSource === "saved" && (
          <button type="button" className="jdh-btn-ghost" onClick={onRefreshSaved} disabled={loadingSaved}>
            {loadingSaved ? "Refreshing..." : "Refresh DB"}
          </button>
        )}
      </div>

      {/* Filter Strip */}
      <div className="jdh-filter-bar">
        <input
          type="text"
          className="jdh-filter-search"
          value={searchText}
          onChange={(e) => setSearchText(e.target.value)}
          placeholder="Search title, company, skill, hiring manager..."
        />
        <select className="jdh-filter-select" value={sortOrder} onChange={(e) => setSortOrder(e.target.value as typeof sortOrder)}>
          <option value="match">Sort: Best Match</option>
          <option value="exp">Sort: Experience Fit</option>
          <option value="recent">Sort: Most Recent</option>
        </select>
        <div className="jdh-segmented">
          {([
            ["all", "All"],
            ["small", "Small-Scale"],
            ["high", "70%+"],
            ["team", "Team"],
            ["external", "Direct"],
            ["easy", "Easy"],
          ] as const).map(([id, label]) => (
            <button key={id} type="button" className={`jdh-seg-btn ${subFilter === id ? "is-active" : ""}`} onClick={() => setSubFilter(id)}>
              {label}
            </button>
          ))}
        </div>
      </div>

      {filteredJobs.length === 0 ? (
        <div className="jobs-empty" style={{ marginTop: 16, padding: "32px 20px" }}>
          <strong>{activeList.length === 0 ? "No matched jobs yet" : "No jobs match the active filter"}</strong>
          <span>
            {activeList.length === 0
              ? "Configure your filters above and click Scan Matching Jobs — small-scale organizations are prioritized first."
              : "Try clearing the search or switching filter pills."}
          </span>
        </div>
      ) : viewSource === "saved" ? (
        <div className="li-run-groups" style={{ marginTop: 14 }}>
          {groupedSavedRuns.map((group) => {
            const isCollapsed = collapsedRuns.has(group.jobId);
            const teamCount = group.jobs.filter((j) => Boolean(j.hiring_manager_url || j.hiring_manager_name)).length;
            const visitedCount = group.jobs.filter((j) => Boolean(j.apply_url && visitedLinks.has(j.apply_url))).length;
            return (
              <div className="li-run-group" key={group.jobId}>
                <div
                  className="li-run-group-header"
                  role="button"
                  tabIndex={0}
                  onClick={() => toggleCollapse(group.jobId)}
                  onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggleCollapse(group.jobId); } }}
                >
                  <div className="li-run-group-title">
                    <span className="li-run-chevron">{isCollapsed ? "▸" : "▾"}</span>
                    <div>
                      <strong>{group.query}</strong>
                      <span className="li-run-date">{formatRunDate(group.startedAt)}</span>
                    </div>
                  </div>
                  <div className="li-run-group-meta" onClick={(e) => e.stopPropagation()}>
                    <span className="li-run-stat">{group.jobs.length} jobs</span>
                    <span className="li-run-stat is-email">{teamCount} team</span>
                    {visitedCount > 0 && <span className="li-run-stat is-visited">{visitedCount} visited</span>}
                    {group.jobId !== "unknown" && (
                      <>
                        <a className="jdh-btn-ghost" style={{ height: 28, padding: "0 10px", fontSize: 11 }} href={`/api/linkedin/runs/${encodeURIComponent(group.jobId)}/export?format=csv&only_contact=false`}>CSV</a>
                        <a className="jdh-btn-ghost" style={{ height: 28, padding: "0 10px", fontSize: 11 }} href={`/api/linkedin/runs/${encodeURIComponent(group.jobId)}/export?format=json&only_contact=false`}>JSON</a>
                      </>
                    )}
                  </div>
                </div>
                {!isCollapsed && <div style={{ padding: 14 }}>{renderJobCards(group.jobs)}</div>}
              </div>
            );
          })}
        </div>
      ) : (
        renderJobCards(filteredJobs)
      )}
    </section>
  );
}
