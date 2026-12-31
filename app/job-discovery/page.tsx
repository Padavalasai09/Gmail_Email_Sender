"use client";

import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import WorkspaceNav from "@/app/components/workspace-nav";
import { loadRecipients, saveRecipients } from "@/lib/outreach";

type SourceInfo = {
  id: string;
  label: string;
  kind: "public" | "api_key";
  configured: boolean;
  small_org_focus: boolean;
  description: string;
};

type SourceStat = {
  source: string;
  label: string;
  status: "pending" | "running" | "ok" | "skipped" | "error";
  fetched_count: number;
  within_hours_count: number;
  matched_count: number;
  message: string;
};

type FreshJobResult = {
  job_key: string;
  title: string;
  company: string;
  org_size: "small-scale" | "startup" | "mid-size" | "enterprise" | "unknown";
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
  source: string;
  source_label: string;
  posted_at: string;
  age_hours: number;
  apply_url: string;
  original_url: string;
  emails: string[];
  snippet: string;
  salary: string;
  is_matched?: boolean;
  unmatched_reasons?: string[];
  checked_at: string;
};

type FreshJobRunSummary = {
  run_id: string;
  role: string;
  min_experience: number;
  max_experience: number;
  hours: number;
  location: string;
  strict_title_match: boolean;
  exp_mode: "strict" | "overlap" | "include-unspecified";
  small_orgs_only: boolean;
  status: "running" | "completed" | "stopped" | "error";
  total_fetched: number;
  within_hours_count: number;
  matched_count: number;
  small_org_count: number;
  error_message?: string | null;
  started_at: string;
  finished_at?: string | null;
};

type FreshJobRunDetail = FreshJobRunSummary & {
  source_stats: SourceStat[];
  results: FreshJobResult[];
  logs: LogEntry[];
};

type LogEntry = {
  level: string;
  message: string;
  timestamp: string;
};

const ROLE_PRESETS = ["Data Engineer", "SDE-1", "Backend Engineer", "AI/ML Engineer", "Full Stack Developer"];
const HOUR_PRESETS = [6, 12, 24, 48, 72];
const VISITED_STORAGE_KEY = "fresh_jobs_visited_urls_v1";

function formatTime(iso: string) {
  try {
    return new Date(iso).toLocaleTimeString([], { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
  } catch {
    return "--:--:--";
  }
}

function formatDateShort(iso: string) {
  try {
    return new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

function formatAge(ageHours: number) {
  if (ageHours < 1) return `${Math.max(1, Math.round(ageHours * 60))}m ago`;
  if (ageHours < 24) return `${ageHours.toFixed(ageHours < 10 ? 1 : 0)}h ago`;
  return `${(ageHours / 24).toFixed(1)}d ago`;
}

function isWorkdayLink(url: string) {
  return /myworkdayjobs\.com|myworkdaysite\.com|workday\.com/i.test(url);
}

function orgSizeLabel(size: FreshJobResult["org_size"]) {
  if (size === "small-scale") return "Small-Scale";
  if (size === "startup") return "Startup";
  if (size === "mid-size") return "Mid-Size";
  if (size === "enterprise") return "Enterprise";
  return "Unknown";
}

function scoreTier(score: number) {
  if (score >= 75) return "is-high";
  if (score >= 45) return "is-mid";
  return "is-low";
}

export default function JobDiscoveryHubPage() {
  const [notice, setNotice] = useState<{ type: "success" | "error"; text: string } | null>(null);
  const [backendOffline, setBackendOffline] = useState(false);

  // Search form inputs
  const [role, setRole] = useState("Data Engineer");
  const [minExp, setMinExp] = useState(0);
  const [maxExp, setMaxExp] = useState(2);
  const [hours, setHours] = useState(24);
  const [location, setLocation] = useState("India");
  const [includeRemoteGlobal, setIncludeRemoteGlobal] = useState(true);
  const [strictTitleMatch, setStrictTitleMatch] = useState(true);
  const [expMode, setExpMode] = useState<"strict" | "overlap" | "include-unspecified">("include-unspecified");
  const [smallOrgsOnly, setSmallOrgsOnly] = useState(true);
  const [skillsText, setSkillsText] = useState("Python, SQL, PySpark, Databricks, Airflow, AWS, Azure, ETL");

  // Sources & runs
  const [sources, setSources] = useState<SourceInfo[]>([]);
  const [selectedSources, setSelectedSources] = useState<string[]>([]);
  const [runs, setRuns] = useState<FreshJobRunSummary[]>([]);

  // Active / loaded run state
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [runStatus, setRunStatus] = useState<FreshJobRunSummary["status"] | "idle">("idle");
  const [activeRunHours, setActiveRunHours] = useState(24);
  const [totalFetched, setTotalFetched] = useState(0);
  const [withinHoursCount, setWithinHoursCount] = useState(0);
  const [sourceStats, setSourceStats] = useState<Record<string, SourceStat>>({});
  const [results, setResults] = useState<FreshJobResult[]>([]);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [isStarting, setIsStarting] = useState(false);

  // UI toggles
  const [showTelemetry, setShowTelemetry] = useState(true);
  const [showLogs, setShowLogs] = useState(false);

  // Client table filters & state
  const [viewMode, setViewMode] = useState<"matched" | "all">("matched");
  const [filterQuery, setFilterQuery] = useState("");
  const [filterSource, setFilterSource] = useState("all");
  const [filterSize, setFilterSize] = useState("all");
  const [filterEmailOnly, setFilterEmailOnly] = useState(false);
  const [filterRemoteOnly, setFilterRemoteOnly] = useState(false);
  const [visitedUrls, setVisitedUrls] = useState<Set<string>>(new Set());
  const [recipientSet, setRecipientSet] = useState<Set<string>>(new Set());
  const [addedToOutreachCount, setAddedToOutreachCount] = useState(0);

  const esRef = useRef<EventSource | null>(null);
  const logBoxRef = useRef<HTMLDivElement | null>(null);

  const closeStream = useCallback(() => {
    if (esRef.current) {
      esRef.current.close();
      esRef.current = null;
    }
  }, []);

  const loadBootstrap = useCallback(async () => {
    try {
      const [sRes, rRes] = await Promise.all([
        fetch("/api/fresh-jobs/sources", { cache: "no-store" }),
        fetch("/api/fresh-jobs/runs", { cache: "no-store" }),
      ]);
      if (sRes.status === 503 || rRes.status === 503) {
        setBackendOffline(true);
        return;
      }
      setBackendOffline(false);
      if (sRes.ok) {
        const list = (await sRes.json()) as SourceInfo[];
        setSources(list);
        setSelectedSources((prev) => (prev.length > 0 ? prev : list.filter((s) => s.configured).map((s) => s.id)));
      }
      if (rRes.ok) {
        const list = (await rRes.json()) as FreshJobRunSummary[];
        setRuns(Array.isArray(list) ? list : []);
      }
    } catch {
      setBackendOffline(true);
    }
  }, []);

  useEffect(() => {
    try {
      const existing = loadRecipients();
      setRecipientSet(new Set(existing.map((e) => e.toLowerCase())));
    } catch {}
    try {
      const raw = localStorage.getItem(VISITED_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as string[];
        if (Array.isArray(parsed)) setVisitedUrls(new Set(parsed));
      }
    } catch {}
    void fetch("/api/linkedin/posts/visited", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : []))
      .then((rows: { url?: string }[]) => {
        if (!Array.isArray(rows)) return;
        setVisitedUrls((prev) => {
          const next = new Set(prev);
          rows.forEach((row) => { if (row?.url) next.add(row.url); });
          return next;
        });
      })
      .catch(() => {});

    void loadBootstrap();
    return () => closeStream();
  }, [closeStream, loadBootstrap]);

  useEffect(() => {
    if (logBoxRef.current) logBoxRef.current.scrollTop = logBoxRef.current.scrollHeight;
  }, [logs, showLogs]);

  const markVisited = useCallback((url: string) => {
    setVisitedUrls((prev) => {
      const next = new Set(prev);
      next.add(url);
      try {
        localStorage.setItem(VISITED_STORAGE_KEY, JSON.stringify(Array.from(next).slice(-500)));
      } catch {}
      return next;
    });
    void fetch("/api/linkedin/posts/visited", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url, kind: "apply" }),
    }).catch(() => {});
  }, []);

  const attachStream = useCallback((runId: string) => {
    closeStream();
    const es = new EventSource(`/api/fresh-jobs/stream/${encodeURIComponent(runId)}`);
    esRef.current = es;

    es.addEventListener("log", (ev) => {
      try {
        const entry = JSON.parse((ev as MessageEvent).data) as LogEntry;
        setLogs((prev) => [...prev, entry]);
      } catch {}
    });
    es.addEventListener("source_stat", (ev) => {
      try {
        const stat = JSON.parse((ev as MessageEvent).data) as SourceStat;
        setSourceStats((prev) => ({ ...prev, [stat.source]: stat }));
      } catch {}
    });
    es.addEventListener("result", (ev) => {
      try {
        const item = JSON.parse((ev as MessageEvent).data) as FreshJobResult;
        setResults((prev) => {
          if (prev.some((x) => x.job_key === item.job_key)) return prev;
          return [...prev, item].sort((a, b) => {
            const am = a.is_matched !== false ? 0 : 1;
            const bm = b.is_matched !== false ? 0 : 1;
            if (am !== bm) return am - bm;
            return b.match_score - a.match_score || a.age_hours - b.age_hours;
          });
        });
      } catch {}
    });
    es.addEventListener("done", (ev) => {
      try {
        const d = JSON.parse((ev as MessageEvent).data) as Partial<FreshJobRunSummary>;
        if (d.status) setRunStatus(d.status);
        if (typeof d.total_fetched === "number") setTotalFetched(d.total_fetched);
        if (typeof d.within_hours_count === "number") setWithinHoursCount(d.within_hours_count);
      } catch {}
      void loadBootstrap();
      es.close();
      if (esRef.current === es) esRef.current = null;
    });
  }, [closeStream, loadBootstrap]);

  async function handleStart(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!role.trim()) return;
    if (maxExp < minExp) {
      setNotice({ type: "error", text: "Maximum experience must be greater than or equal to minimum experience." });
      return;
    }
    setIsStarting(true);
    setNotice(null);
    setResults([]);
    setLogs([]);
    setSourceStats({});
    setTotalFetched(0);
    setWithinHoursCount(0);
    setViewMode("matched");
    setFilterEmailOnly(false);
    setFilterRemoteOnly(false);
    setShowTelemetry(true);
    setActiveRunHours(hours);
    try {
      const skills = skillsText.split(",").map((s) => s.trim()).filter(Boolean);
      const res = await fetch("/api/fresh-jobs/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          role: role.trim(),
          min_experience: Number(minExp),
          max_experience: Number(maxExp),
          hours: Math.max(1, Math.round(Number(hours))),
          location: location.trim(),
          include_remote_global: includeRemoteGlobal,
          strict_title_match: strictTitleMatch,
          exp_mode: expMode,
          small_orgs_only: smallOrgsOnly,
          sources: selectedSources,
          skills,
        }),
      });
      const data = (await res.json()) as FreshJobRunSummary & { detail?: string; error?: string };
      if (!res.ok || !data.run_id) {
        throw new Error(data.error || data.detail || "Could not start job discovery scan.");
      }
      setActiveRunId(data.run_id);
      setRunStatus("running");
      attachStream(data.run_id);
      setNotice({
        type: "success",
        text: `Scanning ${selectedSources.length || sources.length} source(s) for "${role.trim()}" (${minExp}–${maxExp} yrs, past ${hours}h).`,
      });
      void loadBootstrap();
    } catch (err) {
      setNotice({ type: "error", text: err instanceof Error ? err.message : "Failed to start scan." });
    } finally {
      setIsStarting(false);
    }
  }

  async function handleStop() {
    if (!activeRunId) return;
    await fetch(`/api/fresh-jobs/stop/${encodeURIComponent(activeRunId)}`, { method: "POST" });
  }

  async function handleLoadRun(runId: string) {
    closeStream();
    const res = await fetch(`/api/fresh-jobs/runs/${encodeURIComponent(runId)}`, { cache: "no-store" });
    if (!res.ok) return;
    const d = (await res.json()) as FreshJobRunDetail;
    setActiveRunId(d.run_id);
    setRunStatus(d.status);
    setActiveRunHours(d.hours);
    setTotalFetched(d.total_fetched);
    setWithinHoursCount(d.within_hours_count);
    setResults(d.results || []);
    setViewMode("matched");
    setFilterEmailOnly(false);
    setFilterRemoteOnly(false);
    setLogs(d.logs || []);
    const map: Record<string, SourceStat> = {};
    (d.source_stats || []).forEach((s) => { map[s.source] = s; });
    setSourceStats(map);
    if (d.status === "running") attachStream(d.run_id);
  }

  async function handleDeleteRun(runId: string) {
    const res = await fetch(`/api/fresh-jobs/runs/${encodeURIComponent(runId)}`, { method: "DELETE" });
    if (res.ok) {
      setRuns((cur) => cur.filter((r) => r.run_id !== runId));
      if (activeRunId === runId) {
        setActiveRunId(null);
        setRunStatus("idle");
        setResults([]);
        setLogs([]);
        setSourceStats({});
      }
      setNotice({ type: "success", text: "Deleted run from local history." });
    } else {
      const err = (await res.json().catch(() => ({}))) as { detail?: string; error?: string };
      setNotice({ type: "error", text: err.error || err.detail || "Could not delete run." });
    }
  }

  function toggleSource(id: string) {
    setSelectedSources((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));
  }

  const statList = useMemo(() => Object.values(sourceStats), [sourceStats]);
  const liveFetched = statList.reduce((acc, s) => acc + s.fetched_count, 0) || totalFetched;
  const liveWithin = statList.reduce((acc, s) => acc + s.within_hours_count, 0) || withinHoursCount;
  const matchedResults = useMemo(() => results.filter((r) => r.is_matched !== false), [results]);
  const smallOrgCount = useMemo(
    () => matchedResults.filter((r) => r.org_size === "small-scale" || r.org_size === "startup").length,
    [matchedResults],
  );
  const allEmailCount = useMemo(() => results.filter((r) => r.emails && r.emails.length > 0).length, [results]);
  const matchedEmailCount = useMemo(() => matchedResults.filter((r) => r.emails && r.emails.length > 0).length, [matchedResults]);
  const emailCount = viewMode === "matched" ? matchedEmailCount : allEmailCount;
  const configuredCount = useMemo(() => sources.filter((s) => s.configured).length, [sources]);

  const filteredResults = useMemo(() => {
    const q = filterQuery.trim().toLowerCase();
    return results.filter((r) => {
      if (viewMode === "matched" && r.is_matched === false) return false;
      if (filterEmailOnly && (!r.emails || r.emails.length === 0)) return false;
      if (filterRemoteOnly && !/remote|homeoffice|wfh|worldwide|anywhere/i.test(`${r.workplace_type} ${r.location}`)) return false;
      if (filterSource !== "all" && r.source !== filterSource) return false;
      if (filterSize === "small" && r.org_size !== "small-scale" && r.org_size !== "startup") return false;
      if (filterSize !== "all" && filterSize !== "small" && r.org_size !== filterSize) return false;
      if (q) {
        const hay = `${r.title} ${r.company} ${r.location} ${r.required_skills.join(" ")} ${r.emails.join(" ")} ${(r.unmatched_reasons || []).join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [results, viewMode, filterEmailOnly, filterRemoteOnly, filterQuery, filterSource, filterSize]);

  const visibleUniqueEmails = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const job of filteredResults) {
      for (const e of job.emails || []) {
        const low = e.toLowerCase();
        if (!seen.has(low)) {
          seen.add(low);
          list.push(e);
        }
      }
    }
    return list;
  }, [filteredResults]);

  const handleCopyEmails = useCallback(async (emails: string[]) => {
    if (emails.length === 0) return;
    try {
      await navigator.clipboard.writeText(emails.join(", "));
      setNotice({ type: "success", text: `Copied ${emails.length} unique email(s) to clipboard.` });
    } catch {
      setNotice({ type: "error", text: "Could not access clipboard." });
    }
  }, []);

  const handleAddEmailsToRecipients = useCallback((emails: string[], label: string) => {
    const clean = Array.from(
      new Map(emails.map((e) => e.trim()).filter(Boolean).map((e) => [e.toLowerCase(), e])).values(),
    );
    if (clean.length === 0) {
      setNotice({ type: "error", text: "No emails available to add." });
      return;
    }
    const existing = loadRecipients();
    const known = new Set(existing.map((e) => e.toLowerCase()));
    const additions = clean.filter((e) => !known.has(e.toLowerCase()));
    if (additions.length === 0) {
      setNotice({ type: "success", text: `${label} already in Outreach recipients.` });
      return;
    }
    const merged = [...existing, ...additions];
    saveRecipients(merged);
    setRecipientSet(new Set(merged.map((e) => e.toLowerCase())));
    setAddedToOutreachCount((prev) => prev + additions.length);
    setNotice({
      type: "success",
      text: `Added ${additions.length} email${additions.length === 1 ? "" : "s"} to Outreach recipients.`,
    });
  }, []);

  const isRunning = runStatus === "running";

  return (
    <main className="app-shell">
      <div className="background-glow background-glow-one" aria-hidden="true" />
      <div className="background-glow background-glow-two" aria-hidden="true" />
      <div className="workspace">
        <header className="topbar">
          <Link className="brand-lockup" href="/" aria-label="Smart Gmail Sender home">
            <span className="brand-mark" aria-hidden="true">M</span>
            <span className="brand-copy"><strong>Smart Mail</strong><span>GMAIL WORKSPACE</span></span>
          </Link>
          <WorkspaceNav />
        </header>

        {/* Refined Hero */}
        <section className="jdh-hero">
          <div className="feature-hero jdh-hero-copy" style={{ marginBottom: 0 }}>
            <p className="eyebrow"><span className="eyebrow-mark" /> JOB DISCOVERY HUB</p>
            <h1>Fresh roles from small-scale<br /><span>orgs &amp; startups.</span></h1>
            <p>
              Scans 13 sources including 32 Ashby, Lever &amp; Greenhouse startup boards, Hacker News founder posts, remote feeds, and multi-query India aggregators.
            </p>
          </div>
          <div className="jdh-hero-actions">
            <span className={`jdh-live-pill ${backendOffline ? "is-offline" : isRunning ? "is-scanning" : ""}`}>
              <span className="jdh-live-dot" aria-hidden="true" />
              {backendOffline
                ? "Backend Offline"
                : isRunning
                  ? `Scanning ${statList.filter((s) => s.status === "ok").length}/${statList.length || selectedSources.length} sources...`
                  : `${configuredCount || 12} Sources Ready`}
            </span>
            {addedToOutreachCount > 0 && (
              <Link href="/" className="jdh-btn-success">
                Open Outreach ({addedToOutreachCount} added) →
              </Link>
            )}
          </div>
        </section>

        {backendOffline && (
          <div className="li-banner li-banner-offline" role="alert" style={{ marginBottom: 16 }}>
            <div>
              <strong>Local automation backend is offline</strong>
              Restart <code>backend\main.py</code> (<code>cd backend; .\.venv\Scripts\python.exe main.py</code>) and click refresh.
            </div>
            <button type="button" className="jdh-btn-ghost" onClick={() => void loadBootstrap()}>Check again</button>
          </div>
        )}

        {notice && (
          <p className={`notice ${notice.type}`} style={{ marginBottom: 16 }} role="status">
            <span className="notice-icon">{notice.type === "success" ? "✓" : "!"}</span>
            <span>{notice.text}</span>
          </p>
        )}

        {/* Full-Width Balanced Search Command Card */}
        <section className="jdh-card">
          <div className="jdh-card-head">
            <div>
              <p className="jdh-card-eyebrow">Multi-Source Scanner</p>
              <h2>Configure Search &amp; Filters</h2>
            </div>
            <span className="li-badge-found">Small-Scale + Remote Priority</span>
          </div>

          <form onSubmit={handleStart}>
            {/* Row 1: Role + Experience + Hours */}
            <div className="jdh-form-row-top">
              <label className="jdh-field">
                <span className="jdh-field-label">Target Role / Job Title</span>
                <input
                  type="text"
                  required
                  className="jdh-input"
                  disabled={isRunning}
                  value={role}
                  onChange={(e) => setRole(e.target.value)}
                  placeholder="e.g., Data Engineer, Backend Engineer"
                />
              </label>
              <label className="jdh-field">
                <span className="jdh-field-label">Min Exp (yrs)</span>
                <input
                  type="number"
                  min={0}
                  max={30}
                  step={0.5}
                  className="jdh-input"
                  disabled={isRunning}
                  value={minExp}
                  onChange={(e) => setMinExp(Number(e.target.value))}
                />
              </label>
              <label className="jdh-field">
                <span className="jdh-field-label">Max Exp (yrs)</span>
                <input
                  type="number"
                  min={0}
                  max={30}
                  step={0.5}
                  className="jdh-input"
                  disabled={isRunning}
                  value={maxExp}
                  onChange={(e) => setMaxExp(Number(e.target.value))}
                />
              </label>
              <label className="jdh-field">
                <span className="jdh-field-label">Lookback Hours</span>
                <input
                  type="number"
                  min={1}
                  max={720}
                  step={1}
                  className="jdh-input"
                  disabled={isRunning}
                  value={hours}
                  onChange={(e) => setHours(Number(e.target.value))}
                />
              </label>
            </div>

            {/* Quick Presets Row */}
            <div className="jdh-presets-bar">
              <div className="jdh-preset-group">
                <span className="jdh-preset-caption">Quick roles</span>
                {ROLE_PRESETS.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    className={`fj-chip-btn ${role.toLowerCase() === preset.toLowerCase() ? "is-active" : ""}`}
                    disabled={isRunning}
                    onClick={() => setRole(preset)}
                  >
                    {preset}
                  </button>
                ))}
              </div>
              <div className="jdh-segmented" role="group" aria-label="Lookback window presets">
                {HOUR_PRESETS.map((h) => (
                  <button
                    key={h}
                    type="button"
                    className={`jdh-seg-btn ${hours === h ? "is-active" : ""}`}
                    disabled={isRunning}
                    onClick={() => setHours(h)}
                  >
                    {h === 24 ? "24h" : `${h}h`}
                  </button>
                ))}
              </div>
            </div>

            {/* Row 2: Location + Exp Mode + Skills */}
            <div className="jdh-form-row-mid">
              <label className="jdh-field">
                <span className="jdh-field-label">Location (blank = global)</span>
                <input
                  type="text"
                  className="jdh-input"
                  disabled={isRunning}
                  value={location}
                  onChange={(e) => setLocation(e.target.value)}
                  placeholder="India, Remote, Bengaluru..."
                />
              </label>
              <label className="jdh-field">
                <span className="jdh-field-label">Experience Match Mode</span>
                <select
                  className="jdh-select"
                  value={expMode}
                  disabled={isRunning}
                  onChange={(e) => setExpMode(e.target.value as typeof expMode)}
                >
                  <option value="include-unspecified">Strict + unspecified exp (recommended)</option>
                  <option value="overlap">Overlaps min–max range</option>
                  <option value="strict">Strict stated range only</option>
                </select>
              </label>
              <label className="jdh-field">
                <span className="jdh-field-label">Skills for Scoring (comma-separated)</span>
                <input
                  type="text"
                  className="jdh-input"
                  disabled={isRunning}
                  value={skillsText}
                  onChange={(e) => setSkillsText(e.target.value)}
                  placeholder="Python, SQL, PySpark, Databricks..."
                />
              </label>
            </div>

            {/* Row 3: Preference Pills */}
            <div className="jdh-prefs-row">
              <label className={`jdh-pref-pill ${strictTitleMatch ? "is-checked" : ""}`}>
                <input type="checkbox" checked={strictTitleMatch} disabled={isRunning} onChange={(e) => setStrictTitleMatch(e.target.checked)} />
                <span>Exact role title only</span>
              </label>
              <label className={`jdh-pref-pill ${smallOrgsOnly ? "is-checked" : ""}`}>
                <input type="checkbox" checked={smallOrgsOnly} disabled={isRunning} onChange={(e) => setSmallOrgsOnly(e.target.checked)} />
                <span>Small-scale &amp; startups only</span>
              </label>
              <label className={`jdh-pref-pill ${includeRemoteGlobal ? "is-checked" : ""}`}>
                <input type="checkbox" checked={includeRemoteGlobal} disabled={isRunning} onChange={(e) => setIncludeRemoteGlobal(e.target.checked)} />
                <span>Include Remote / WFH (preferred)</span>
              </label>
            </div>

            {/* Row 4: Source Selector Tray */}
            <div className="jdh-sources-panel">
              <div className="jdh-sources-head">
                <strong>Active Sources ({selectedSources.length} / {configuredCount || sources.length} selected)</strong>
                <div className="jdh-preset-group">
                  <button
                    type="button"
                    className="fj-chip-btn"
                    disabled={isRunning}
                    onClick={() => setSelectedSources(sources.filter((s) => s.configured).map((s) => s.id))}
                  >
                    Select all ready
                  </button>
                  <button
                    type="button"
                    className="fj-chip-btn"
                    disabled={isRunning}
                    onClick={() => setSelectedSources(sources.filter((s) => s.configured && s.kind === "public").map((s) => s.id))}
                  >
                    Public startup only
                  </button>
                </div>
              </div>
              <div className="jdh-sources-chips">
                {sources.map((src) => {
                  const active = selectedSources.includes(src.id);
                  const chipClass = !src.configured
                    ? "jdh-src-chip is-disabled"
                    : src.kind === "api_key"
                      ? `jdh-src-chip is-api ${active ? "is-active" : ""}`
                      : `jdh-src-chip ${active ? "is-active" : ""}`;
                  return (
                    <button
                      key={src.id}
                      type="button"
                      disabled={isRunning || !src.configured}
                      title={src.configured ? src.description : "API key not configured in .env.local"}
                      className={chipClass}
                      onClick={() => toggleSource(src.id)}
                    >
                      <span className="jdh-src-dot" aria-hidden="true" />
                      <span>{src.label}</span>
                      {!src.configured && <span style={{ fontSize: 10 }}>(no key)</span>}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Footer CTA Bar */}
            <div className="jdh-form-footer">
              <div className="jdh-criteria-summary">
                <span>Searching:</span>
                <span className="jdh-summary-tag">{role || "—"}</span>
                <span className="jdh-summary-tag">{minExp}–{maxExp} yrs</span>
                <span className="jdh-summary-tag">Past {hours}h</span>
                <span className="jdh-summary-tag">{location.trim() || "Global"}{includeRemoteGlobal ? " + Remote" : ""}</span>
              </div>
              <div className="jdh-cta-group">
                {isRunning && (
                  <button type="button" className="li-stop-button" style={{ height: 42 }} onClick={() => void handleStop()}>
                    Stop Scan
                  </button>
                )}
                <button type="submit" className="jdh-btn-primary" disabled={isRunning || isStarting || backendOffline}>
                  {isStarting ? "Launching..." : isRunning ? "Scanning Sources..." : `Find Past ${hours}h Matches`}
                </button>
              </div>
            </div>
          </form>
        </section>

        {/* Results & Telemetry Card */}
        {(runStatus !== "idle" || statList.length > 0 || results.length > 0) && (
          <section className="jdh-card">
            <div className="jdh-card-head">
              <div>
                <p className="jdh-card-eyebrow">Live Results · Past {activeRunHours}h</p>
                <h2>
                  {isRunning ? "Scanning job boards..." : `${matchedResults.length} exact match${matchedResults.length === 1 ? "" : "es"} found`}
                </h2>
              </div>
              <div className="jdh-hero-actions">
                <span className={`li-status-badge ${runStatus === "completed" ? "completed" : runStatus}`}>{runStatus}</span>
                {activeRunId && (
                  <>
                    <a href={`/api/fresh-jobs/runs/${activeRunId}/export?format=csv`} className="jdh-btn-ghost">Export CSV</a>
                    <a href={`/api/fresh-jobs/runs/${activeRunId}/export?format=json`} className="jdh-btn-ghost">Export JSON</a>
                  </>
                )}
              </div>
            </div>

            {/* 4 Balanced KPI Cards */}
            <div className="jdh-kpi-grid">
              <div className="jdh-kpi">
                <div className="jdh-kpi-label">Total Fetched</div>
                <div className="jdh-kpi-value">{liveFetched.toLocaleString()}</div>
                <div className="jdh-kpi-sub">Across {statList.length || selectedSources.length} sources</div>
              </div>
              <div className="jdh-kpi is-indigo">
                <div className="jdh-kpi-label">In Past {activeRunHours}h</div>
                <div className="jdh-kpi-value">{liveWithin.toLocaleString()}</div>
                <div className="jdh-kpi-sub">Freshly posted listings</div>
              </div>
              <div className="jdh-kpi is-blue">
                <div className="jdh-kpi-label">Exact Matches</div>
                <div className="jdh-kpi-value">{matchedResults.length}</div>
                <div className="jdh-kpi-sub">{results.length} total role matches</div>
              </div>
              <div className="jdh-kpi is-green">
                <div className="jdh-kpi-label">Small-Scale / Startups</div>
                <div className="jdh-kpi-value">{smallOrgCount}</div>
                <div className="jdh-kpi-sub">{allEmailCount} listing{allEmailCount === 1 ? "" : "s"} with email</div>
              </div>
            </div>

            {/* Collapsible Source Telemetry */}
            {statList.length > 0 && (
              <div>
                <div className="jdh-telemetry-toggle">
                  <span className="jdh-preset-caption">Source Telemetry ({statList.filter((s) => s.status === "ok").length}/{statList.length} completed)</span>
                  <div className="jdh-preset-group">
                    <button type="button" className="fj-chip-btn" onClick={() => setShowTelemetry((v) => !v)}>
                      {showTelemetry ? "Hide sources" : "Show sources"}
                    </button>
                    {logs.length > 0 && (
                      <button type="button" className="fj-chip-btn" onClick={() => setShowLogs((v) => !v)}>
                        {showLogs ? "Hide logs" : `Show logs (${logs.length})`}
                      </button>
                    )}
                  </div>
                </div>
                {showTelemetry && (
                  <div className="jdh-telemetry-grid">
                    {statList.map((st) => (
                      <div key={st.source} className={`jdh-tel-card is-${st.status}`}>
                        <div className="jdh-tel-top">
                          <strong>{st.label}</strong>
                          <span className="jdh-tel-count">
                            {st.status === "running" ? "..." : st.status === "error" ? "err" : `${st.matched_count} match`}
                          </span>
                        </div>
                        <div className="jdh-tel-meta" title={st.message}>{st.message || st.status}</div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Segmented Tabs Toolbar */}
            <div className="jdh-toolbar">
              <div className="jdh-view-tabs" role="tablist" aria-label="Result view">
                <button
                  type="button"
                  role="tab"
                  aria-selected={viewMode === "matched"}
                  className={`jdh-view-tab ${viewMode === "matched" ? "is-active" : ""}`}
                  onClick={() => setViewMode("matched")}
                >
                  Exact Matches
                  <span className="jdh-tab-count">{matchedResults.length}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={viewMode === "all"}
                  className={`jdh-view-tab ${viewMode === "all" ? "is-active" : ""}`}
                  onClick={() => setViewMode("all")}
                >
                  All Role Matches
                  <span className="jdh-tab-count">{results.length}</span>
                </button>
              </div>

              <div className="jdh-hero-actions">
                {visibleUniqueEmails.length > 0 && (
                  <>
                    <button type="button" className="jdh-btn-ghost" onClick={() => void handleCopyEmails(visibleUniqueEmails)}>
                      Copy {visibleUniqueEmails.length} email{visibleUniqueEmails.length === 1 ? "" : "s"}
                    </button>
                    <button
                      type="button"
                      className="jdh-btn-success"
                      onClick={() => handleAddEmailsToRecipients(visibleUniqueEmails, "All visible emails")}
                    >
                      + Add {visibleUniqueEmails.length} to Recipients
                    </button>
                  </>
                )}
              </div>
            </div>

            {/* Aligned Filter Bar */}
            <div className="jdh-filter-bar">
              <input
                type="text"
                className="jdh-filter-search"
                value={filterQuery}
                onChange={(e) => setFilterQuery(e.target.value)}
                placeholder="Search by role, company, location, skill, or email..."
              />
              <select value={filterSource} onChange={(e) => setFilterSource(e.target.value)} className="jdh-filter-select">
                <option value="all">All sources</option>
                {sources.map((s) => (
                  <option key={s.id} value={s.id}>{s.label}</option>
                ))}
              </select>
              <select value={filterSize} onChange={(e) => setFilterSize(e.target.value)} className="jdh-filter-select">
                <option value="all">All org sizes</option>
                <option value="small">Small-scale / Startup ({smallOrgCount})</option>
                <option value="unknown">Size unspecified</option>
                <option value="mid-size">Mid-size</option>
                <option value="enterprise">Enterprise</option>
              </select>
              <button
                type="button"
                className={`jdh-btn-ghost ${filterRemoteOnly ? "is-active" : ""}`}
                onClick={() => setFilterRemoteOnly((v) => !v)}
              >
                Remote only
              </button>
              {allEmailCount > 0 && (
                <button
                  type="button"
                  className={`jdh-btn-ghost ${filterEmailOnly ? "is-active" : ""}`}
                  onClick={() => {
                    const next = !filterEmailOnly;
                    setFilterEmailOnly(next);
                    if (next && viewMode === "matched" && matchedEmailCount === 0) setViewMode("all");
                  }}
                >
                  {emailCount > 0 ? `With email (${emailCount})` : `With email (${allEmailCount} in All)`}
                </button>
              )}
            </div>

            {/* Results Table */}
            {filteredResults.length === 0 ? (
              <div className="jobs-empty" style={{ marginTop: 16, padding: "36px 20px" }}>
                <strong>
                  {isRunning
                    ? "Scanning live sources for matching roles..."
                    : viewMode === "matched" && results.length > 0
                      ? `0 exact matches — ${results.length} matching role${results.length === 1 ? "" : "s"} found in window`
                      : "No matching roles found"}
                </strong>
                <span>
                  {isRunning
                    ? "Matches appear live as each API and startup board responds."
                    : viewMode === "matched" && results.length > 0
                      ? "Switch to All Role Matches to inspect roles filtered by experience, location, or org size."
                      : "Try increasing Lookback Hours, clearing Location, or selecting more sources."}
                </span>
                {!isRunning && viewMode === "matched" && results.length > 0 && (
                  <button type="button" className="jdh-btn-ghost" style={{ marginTop: 10 }} onClick={() => setViewMode("all")}>
                    View All {results.length} Role Matches
                  </button>
                )}
              </div>
            ) : (
              <div className="jdh-table-wrap">
                <table className="jdh-table">
                  <thead>
                    <tr>
                      <th style={{ width: "31%" }}>Role &amp; Skills</th>
                      <th style={{ width: "16%" }}>Company</th>
                      <th style={{ width: "13%" }}>Experience</th>
                      <th style={{ width: "14%" }}>Location &amp; Age</th>
                      <th style={{ width: "10%" }}>Source</th>
                      <th style={{ width: "16%" }}>Apply / Contact</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredResults.map((job) => {
                      const visited = visitedUrls.has(job.apply_url);
                      const wdLink = isWorkdayLink(job.apply_url);
                      const isMatched = job.is_matched !== false;
                      return (
                        <tr key={job.job_key} className={!isMatched ? "is-excluded" : undefined}>
                          <td>
                            <div className="jdh-role-title">{job.title}</div>
                            <div className="jdh-role-meta">
                              <span className={`jdh-score-pill ${scoreTier(job.match_score)}`}>{job.match_score}% match</span>
                              {job.salary && <span>{job.salary}</span>}
                              {viewMode === "all" && (
                                <span className={isMatched ? "li-badge-found" : "li-badge-skip"}>
                                  {isMatched ? "Matched" : "Filtered Out"}
                                </span>
                              )}
                            </div>
                            {!isMatched && job.unmatched_reasons && job.unmatched_reasons.length > 0 && (
                              <div className="jdh-reason-strip">{job.unmatched_reasons.join(" · ")}</div>
                            )}
                            {job.matching_skills.length > 0 && (
                              <div className="fj-skill-row" style={{ marginTop: 6 }}>
                                {job.matching_skills.slice(0, 5).map((sk) => (
                                  <span className="fj-skill-tag" key={sk}>{sk}</span>
                                ))}
                                {job.matching_skills.length > 5 && (
                                  <span className="fj-skill-tag" style={{ background: "#f1f5f9", color: "#475569" }}>
                                    +{job.matching_skills.length - 5}
                                  </span>
                                )}
                              </div>
                            )}
                          </td>
                          <td>
                            <div style={{ fontWeight: 700, color: "#0f172a", marginBottom: 5 }}>{job.company}</div>
                            <span className={`fj-size-badge is-${job.org_size}`} title={job.org_size_reason}>
                              {orgSizeLabel(job.org_size)}
                            </span>
                          </td>
                          <td>
                            <span className={`fj-exp-badge is-${job.experience_match_status}`}>
                              {job.experience_required}
                            </span>
                            <div className="field-caption" style={{ marginTop: 4, textTransform: "capitalize" }}>
                              {job.experience_match_status}
                            </div>
                          </td>
                          <td>
                            <div style={{ fontWeight: 600, color: "#1e293b" }}>{job.location || job.workplace_type}</div>
                            <div className="field-caption" style={{ marginTop: 4 }}>
                              {job.workplace_type} · {formatAge(job.age_hours)}
                            </div>
                          </td>
                          <td>
                            <span className="jdh-source-pill">{job.source_label || job.source}</span>
                          </td>
                          <td>
                            <div className="jdh-actions-cell">
                              <div className="jdh-action-row">
                                <a
                                  href={job.apply_url}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className={`jdh-apply-btn ${visited ? "is-visited" : ""}`}
                                  onClick={() => markVisited(job.apply_url)}
                                >
                                  {visited ? "Visited ↗" : "Apply ↗"}
                                </a>
                                {wdLink && (
                                  <Link
                                    href={`/workday?url=${encodeURIComponent(job.apply_url)}&title=${encodeURIComponent(job.title)}&company=${encodeURIComponent(job.company)}`}
                                    className="jdh-btn-ghost"
                                    style={{ height: 30, padding: "0 9px", fontSize: 11 }}
                                  >
                                    Workday
                                  </Link>
                                )}
                              </div>
                              {job.emails && job.emails.length > 0 && job.emails.map((email) => {
                                const isAdded = recipientSet.has(email.toLowerCase());
                                return (
                                  <div key={email} className="jdh-email-card">
                                    <a
                                      href={`mailto:${email}?subject=${encodeURIComponent(`Application for ${job.title}`)}`}
                                      className="jdh-email-link"
                                    >
                                      {email}
                                    </a>
                                    <button
                                      type="button"
                                      className={`jdh-recip-btn ${isAdded ? "is-added" : ""}`}
                                      onClick={() => handleAddEmailsToRecipients([email], email)}
                                    >
                                      {isAdded ? "Added ✓" : "+ Add"}
                                    </button>
                                  </div>
                                );
                              })}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {/* Collapsible Log Console */}
            {showLogs && logs.length > 0 && (
              <div ref={logBoxRef} className="li-log-console" style={{ marginTop: 14 }}>
                {logs.map((entry, idx) => (
                  <div className="li-log-line" key={`${entry.timestamp}-${idx}`}>
                    <span className="li-log-time">{formatTime(entry.timestamp)}</span>
                    <span className={`li-log-msg ${entry.level}`}>{entry.message}</span>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}

        {/* Balanced Horizontal Scan History Card */}
        <section className="jdh-card">
          <div className="jdh-card-head" style={{ marginBottom: runs.length ? 14 : 0 }}>
            <div>
              <p className="jdh-card-eyebrow">Local SQLite Storage</p>
              <h2>Scan History</h2>
            </div>
            <span className="jdh-summary-tag">{runs.length} saved run{runs.length === 1 ? "" : "s"}</span>
          </div>
          {runs.length === 0 ? (
            <div className="jobs-empty" style={{ marginTop: 10 }}>
              <strong>No saved scans yet</strong>
              <span>Run your first scan above — every result is stored locally so you can revisit or export anytime.</span>
            </div>
          ) : (
            <div className="jdh-history-grid">
              {runs.map((r) => (
                <div
                  key={r.run_id}
                  className={`jdh-history-card ${activeRunId === r.run_id ? "is-selected" : ""}`}
                  onClick={() => void handleLoadRun(r.run_id)}
                >
                  <div>
                    <div className="jdh-history-top">
                      <strong>{r.role}</strong>
                      <span className="jdh-score-pill is-mid">{r.matched_count} matched</span>
                    </div>
                    <div className="jdh-history-meta" style={{ marginTop: 4 }}>
                      {r.min_experience}–{r.max_experience} yrs · Past {r.hours}h · {r.small_orgs_only ? "Small-scale" : "All sizes"}
                    </div>
                    <div className="jdh-history-meta">{formatDateShort(r.started_at)}</div>
                  </div>
                  <div className="jdh-history-actions" onClick={(e) => e.stopPropagation()}>
                    <div className="jdh-preset-group">
                      <a href={`/api/fresh-jobs/runs/${r.run_id}/export?format=csv`} className="li-export-link">CSV</a>
                      <a href={`/api/fresh-jobs/runs/${r.run_id}/export?format=json`} className="li-export-link">JSON</a>
                    </div>
                    <button type="button" className="li-delete-btn" onClick={() => void handleDeleteRun(r.run_id)}>Delete</button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </main>
  );
}
