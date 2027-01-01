"use client";

import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import WorkspaceNav from "@/app/components/workspace-nav";

type NaukriApplyMode = "scrape_only" | "review" | "auto_direct";
type WorkplaceType = "remote" | "hybrid" | "wfo";
type ExpFilterMode = "exclude-over" | "strict" | "include-unspecified";
type JobTab = "matched" | "applied" | "review" | "external" | "skipped" | "history" | "qa" | "ext_runner";

type ExternalFieldAudit = {
  field_label: string;
  value: string;
  source: string;
  field_type: string;
  needs_review: boolean;
};

type ExternalAppRecord = {
  app_id: string;
  job_url: string;
  platform: string;
  company: string;
  job_title: string;
  role: string;
  status: string;
  fields: ExternalFieldAudit[];
  logs: LogEntry[];
  latest_screenshot_b64: string | null;
  error_message: string | null;
  started_at: string;
  finished_at: string | null;
};

type QaEntry = {
  id: number;
  question: string;
  answer: string;
  field_type: string;
  role: string;
  times_used: number;
  updated_at?: string | null;
};

type CommonQaQuestion = {
  category: string;
  question: string;
  placeholder: string;
  saved_id: number | null;
  answer: string;
};

type SessionStatus = {
  reachable: boolean;
  session_exists: boolean;
  logged_in: boolean;
  status: string;
  browser_open: boolean;
  last_checked: string | null;
  message: string;
};

type AnswerAudit = {
  question: string;
  answer: string;
  source: string;
  needs_review: boolean;
};

type NaukriJobItem = {
  naukri_job_id: string;
  title: string;
  company: string;
  location: string;
  workplace_type: string;
  experience_text: string;
  experience_min: number | null;
  experience_max: number | null;
  salary_text: string;
  posted_text: string;
  skills: string[];
  matching_skills: string[];
  match_score: number;
  jd_url: string;
  external_url: string | null;
  apply_type: "direct" | "external" | "workday" | "unknown";
  status: "discovered" | "matched" | "skipped" | "applied" | "ready_review" | "external_saved" | "failed";
  skip_reason: string;
  answers: AnswerAudit[];
  error_message: string | null;
  checked_at: string;
};

type NaukriRunSummary = {
  run_id: string;
  role: string;
  location: string;
  min_experience: number;
  max_experience: number;
  freshness_days: number;
  mode: NaukriApplyMode;
  status: string;
  scraped_count: number;
  matched_count: number;
  applied_count: number;
  review_count: number;
  external_count: number;
  skipped_count: number;
  failed_count: number;
  error_message: string | null;
  latest_screenshot_b64: string | null;
  started_at: string;
  finished_at: string | null;
};

type NaukriAppRecord = {
  naukri_job_id: string;
  title: string;
  company: string;
  location: string;
  jd_url: string;
  external_url: string | null;
  apply_type: string;
  status: string;
  answers: AnswerAudit[];
  notes: string;
  error_message: string | null;
  updated_at: string;
};

type LogEntry = { level: string; message: string; timestamp: string };

const PRESET_ROLES = ["Data Engineer", "SDE-1", "AI ML Engineer", "Backend Engineer"];
const ROLE_PROFILES: { id: string; label: string; skills: string }[] = [
  {
    id: "data-engineer",
    label: "Data Engineer",
    skills: "Python, SQL, PySpark, Databricks, Azure Data Factory, ETL/ELT, Data Pipelines, Airflow, Snowflake",
  },
  {
    id: "sde1",
    label: "SDE-1",
    skills: "Python, Java, TypeScript, Node.js, React, REST APIs, SQL, PostgreSQL, Docker, AWS",
  },
  {
    id: "ai-ml",
    label: "AI/ML Engineer",
    skills: "Python, PyTorch, Machine Learning, LLMs, Generative AI, RAG, Transformers, FastAPI, SQL",
  },
];

function formatTime(iso: string | null | undefined) {
  if (!iso) return "";
  try {
    return new Date(iso).toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
  } catch {
    return iso;
  }
}

export default function NaukriPage() {
  const [session, setSession] = useState<SessionStatus | null>(null);
  const [isOpeningLogin, setIsOpeningLogin] = useState(false);
  const [isRefreshingProfile, setIsRefreshingProfile] = useState(false);

  // Filters
  const [role, setRole] = useState("Data Engineer");
  const [location, setLocation] = useState("India");
  const [minExp, setMinExp] = useState(0);
  const [maxExp, setMaxExp] = useState(2);
  const [freshnessDays, setFreshnessDays] = useState(3);
  const [workplaceTypes, setWorkplaceTypes] = useState<WorkplaceType[]>([]);
  const [sortBy, setSortBy] = useState<"date" | "relevance">("date");
  const [strictTitleMatch, setStrictTitleMatch] = useState(true);
  const [expFilterMode, setExpFilterMode] = useState<ExpFilterMode>("exclude-over");
  const [minSalaryLpa, setMinSalaryLpa] = useState(10);
  const [includeUnspecifiedSalary, setIncludeUnspecifiedSalary] = useState(true);
  const [directApplyOnly, setDirectApplyOnly] = useState(true);
  const [excludeKeywordsText, setExcludeKeywordsText] = useState("walk-in, intern");
  const [candidateRole, setCandidateRole] = useState("data-engineer");
  const [skillsText, setSkillsText] = useState(ROLE_PROFILES[0].skills);
  const [mode, setMode] = useState<NaukriApplyMode>("auto_direct");
  const [maxJobsToScrape, setMaxJobsToScrape] = useState(60);
  const [maxPages, setMaxPages] = useState(4);
  const [maxApply, setMaxApply] = useState(10);
  const [minDelay, setMinDelay] = useState(4);
  const [maxDelay, setMaxDelay] = useState(8);
  const [useAiForUnknown, setUseAiForUnknown] = useState(true);

  // Run state
  const [runs, setRuns] = useState<NaukriRunSummary[]>([]);
  const [applications, setApplications] = useState<NaukriAppRecord[]>([]);
  const [qaEntries, setQaEntries] = useState<QaEntry[]>([]);
  const [commonQuestions, setCommonQuestions] = useState<CommonQaQuestion[]>([]);
  const [commonDrafts, setCommonDrafts] = useState<Record<string, string>>({});
  const [editingQaId, setEditingQaId] = useState<number | null>(null);
  const [editingQaAnswer, setEditingQaAnswer] = useState("");
  const [newQaQ, setNewQaQ] = useState("");
  const [newQaA, setNewQaA] = useState("");
  const [savingQaKey, setSavingQaKey] = useState<string | null>(null);
  const [extUrl, setExtUrl] = useState("");
  const [extCompany, setExtCompany] = useState("");
  const [extTitle, setExtTitle] = useState("");
  const [extAutoSubmit, setExtAutoSubmit] = useState(true);
  const [extApps, setExtApps] = useState<ExternalAppRecord[]>([]);
  const [activeExtId, setActiveExtId] = useState<string | null>(null);
  const [extStatus, setExtStatus] = useState("idle");
  const [extFields, setExtFields] = useState<ExternalFieldAudit[]>([]);
  const [extLogs, setExtLogs] = useState<LogEntry[]>([]);
  const [extShot, setExtShot] = useState<string | null>(null);
  const [isStartingExt, setIsStartingExt] = useState(false);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const extEsRef = useRef<EventSource | null>(null);
  const [runStatus, setRunStatus] = useState<string>("idle");
  const [jobs, setJobs] = useState<NaukriJobItem[]>([]);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [screenshot, setScreenshot] = useState<string | null>(null);
  const [isStarting, setIsStarting] = useState(false);
  const [activeTab, setActiveTab] = useState<JobTab>("matched");
  const [notice, setNotice] = useState<{ type: "success" | "error" | "info"; text: string } | null>(null);

  const esRef = useRef<EventSource | null>(null);
  const logBoxRef = useRef<HTMLDivElement | null>(null);

  const closeStream = useCallback(() => {
    if (esRef.current) {
      esRef.current.close();
      esRef.current = null;
    }
  }, []);

  const fetchSession = useCallback(async () => {
    try {
      const res = await fetch("/api/naukri/session", { cache: "no-store" });
      if (res.ok) setSession((await res.json()) as SessionStatus);
    } catch {
      setSession({
        reachable: false,
        session_exists: false,
        logged_in: false,
        status: "offline",
        browser_open: false,
        last_checked: null,
        message: "Local automation backend is offline.",
      });
    }
  }, []);

  const fetchQa = useCallback(async (roleId?: string) => {
    const targetRole = roleId || candidateRole;
    try {
      const [qRes, cRes] = await Promise.all([
        fetch(`/api/workday/qa?role=${encodeURIComponent(targetRole)}`, { cache: "no-store" }),
        fetch(`/api/naukri/qa/common?role=${encodeURIComponent(targetRole)}`, { cache: "no-store" }),
      ]);
      if (qRes.ok) {
        const list = (await qRes.json()) as QaEntry[];
        if (Array.isArray(list)) setQaEntries(list);
      }
      if (cRes.ok) {
        const commons = (await cRes.json()) as CommonQaQuestion[];
        if (Array.isArray(commons)) {
          setCommonQuestions(commons);
          setCommonDrafts((prev) => {
            const next = { ...prev };
            commons.forEach((c) => {
              if (next[c.question] === undefined) next[c.question] = c.answer || "";
            });
            return next;
          });
        }
      }
    } catch {}
  }, [candidateRole]);

  const fetchExternalApps = useCallback(async () => {
    try {
      const res = await fetch("/api/external/applications", { cache: "no-store" });
      if (res.ok) {
        const list = (await res.json()) as ExternalAppRecord[];
        if (Array.isArray(list)) setExtApps(list);
      }
    } catch {}
  }, []);

  const fetchHistory = useCallback(async () => {
    try {
      const [rRes, aRes] = await Promise.all([
        fetch("/api/naukri/runs", { cache: "no-store" }),
        fetch("/api/naukri/applications", { cache: "no-store" }),
      ]);
      if (rRes.ok) {
        const list = (await rRes.json()) as NaukriRunSummary[];
        if (Array.isArray(list)) setRuns(list);
      }
      if (aRes.ok) {
        const apps = (await aRes.json()) as NaukriAppRecord[];
        if (Array.isArray(apps)) setApplications(apps);
      }
    } catch {}
  }, []);

  useEffect(() => {
    void fetchSession();
    void fetchHistory();
    void fetchQa();
    void fetchExternalApps();
    const timer = window.setInterval(() => {
      void fetchSession();
    }, 15_000);
    return () => {
      window.clearInterval(timer);
      closeStream();
      extEsRef.current?.close();
    };
  }, [closeStream, fetchExternalApps, fetchHistory, fetchQa, fetchSession]);

  useEffect(() => {
    if (logBoxRef.current) logBoxRef.current.scrollTop = logBoxRef.current.scrollHeight;
  }, [logs]);

  const attachStream = useCallback(
    (runId: string) => {
      closeStream();
      const es = new EventSource(`/api/naukri/stream/${encodeURIComponent(runId)}`);
      esRef.current = es;

      es.addEventListener("log", (ev) => {
        try {
          const entry = JSON.parse((ev as MessageEvent).data) as LogEntry;
          setLogs((prev) => [...prev.slice(-250), entry]);
        } catch {}
      });
      es.addEventListener("status", (ev) => {
        try {
          const d = JSON.parse((ev as MessageEvent).data) as { status?: string };
          if (d.status) setRunStatus(d.status);
        } catch {}
      });
      es.addEventListener("screenshot", (ev) => {
        try {
          const d = JSON.parse((ev as MessageEvent).data) as { image_b64?: string };
          if (d.image_b64) setScreenshot(d.image_b64);
        } catch {}
      });
      es.addEventListener("job", (ev) => {
        try {
          const item = JSON.parse((ev as MessageEvent).data) as NaukriJobItem;
          setJobs((prev) => {
            const idx = prev.findIndex((x) => x.naukri_job_id === item.naukri_job_id);
            if (idx >= 0) {
              const next = [...prev];
              next[idx] = item;
              return next;
            }
            return [item, ...prev];
          });
        } catch {}
      });
      es.addEventListener("done", (ev) => {
        try {
          const d = JSON.parse((ev as MessageEvent).data) as { status?: string; error_message?: string };
          if (d.status) setRunStatus(d.status);
          if (d.error_message) setNotice({ type: "error", text: d.error_message });
        } catch {}
        void fetchHistory();
        void fetchQa();
        void fetchSession();
        es.close();
        if (esRef.current === es) esRef.current = null;
      });
    },
    [closeStream, fetchHistory, fetchQa, fetchSession],
  );

  async function handleOpenLogin() {
    setIsOpeningLogin(true);
    setNotice(null);
    try {
      const res = await fetch("/api/naukri/login", { method: "POST" });
      const data = (await res.json()) as SessionStatus & { detail?: string; error?: string };
      if (!res.ok) throw new Error(data.error || data.detail || "Could not open Naukri login.");
      setNotice({
        type: "info",
        text: data.logged_in
          ? "Naukri session is already logged in!"
          : "Chromium opened to Naukri login. Sign in (and complete OTP if asked), then come back here.",
      });
      void fetchSession();
    } catch (err) {
      setNotice({ type: "error", text: err instanceof Error ? err.message : "Login failed." });
    } finally {
      setIsOpeningLogin(false);
    }
  }

  async function handleRefreshProfile() {
    setIsRefreshingProfile(true);
    setNotice(null);
    try {
      const res = await fetch("/api/naukri/profile/refresh", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ toggle_headline_period: true }),
      });
      const data = (await res.json()) as { ok?: boolean; message?: string; screenshot_b64?: string; detail?: string; error?: string };
      if (!res.ok) throw new Error(data.error || data.detail || "Profile refresh failed.");
      if (data.screenshot_b64) setScreenshot(data.screenshot_b64);
      setNotice({
        type: data.ok ? "success" : "info",
        text: data.message || "Profile freshness checked.",
      });
    } catch (err) {
      setNotice({ type: "error", text: err instanceof Error ? err.message : "Could not refresh profile." });
    } finally {
      setIsRefreshingProfile(false);
    }
  }

  async function handleStart(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!role.trim()) {
      setNotice({ type: "error", text: "Enter a target role title." });
      return;
    }
    if (maxExp < minExp) {
      setNotice({ type: "error", text: "Maximum experience must be >= minimum experience." });
      return;
    }
    setIsStarting(true);
    setNotice(null);
    setJobs([]);
    setLogs([]);
    setScreenshot(null);
    try {
      const res = await fetch("/api/naukri/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          role: role.trim(),
          location: location.trim() || "India",
          min_experience: minExp,
          max_experience: maxExp,
          freshness_days: freshnessDays,
          workplace_types: workplaceTypes,
          sort_by: sortBy,
          strict_title_match: strictTitleMatch,
          exp_filter_mode: expFilterMode,
          min_salary_lpa: minSalaryLpa,
          include_unspecified_salary: includeUnspecifiedSalary,
          direct_apply_only: directApplyOnly,
          exclude_keywords: excludeKeywordsText.split(",").map((s) => s.trim()).filter(Boolean),
          candidate_role: candidateRole,
          candidate_skills: skillsText.split(",").map((s) => s.trim()).filter(Boolean),
          mode,
          max_jobs_to_scrape: maxJobsToScrape,
          max_pages: maxPages,
          max_apply: maxApply,
          min_delay: minDelay,
          max_delay: Math.max(minDelay, maxDelay),
          use_ai_for_unknown: useAiForUnknown,
        }),
      });
      const data = (await res.json()) as NaukriRunSummary & { detail?: string; error?: string };
      if (!res.ok || !data.run_id) {
        throw new Error(data.error || data.detail || "Could not start Naukri run.");
      }
      setActiveRunId(data.run_id);
      setRunStatus("running");
      setActiveTab("matched");
      attachStream(data.run_id);
      setNotice({
        type: "success",
        text: `Started Naukri ${mode.replace("_", " ")} run for "${role.trim()}" (${minExp}–${maxExp} yrs, past ${freshnessDays}d).`,
      });
      void fetchHistory();
    } catch (err) {
      setNotice({ type: "error", text: err instanceof Error ? err.message : "Failed to start Naukri run." });
    } finally {
      setIsStarting(false);
    }
  }

  async function handleStop() {
    if (!activeRunId) return;
    await fetch(`/api/naukri/stop/${encodeURIComponent(activeRunId)}`, { method: "POST" });
  }

  async function handleResume() {
    if (!activeRunId) return;
    await fetch(`/api/naukri/resume/${encodeURIComponent(activeRunId)}`, { method: "POST" });
  }

  async function handleLoadRun(runId: string) {
    closeStream();
    const res = await fetch(`/api/naukri/runs/${encodeURIComponent(runId)}`, { cache: "no-store" });
    if (!res.ok) return;
    const d = (await res.json()) as NaukriRunSummary & { jobs?: NaukriJobItem[]; logs?: LogEntry[] };
    setActiveRunId(d.run_id);
    setRunStatus(d.status);
    setJobs(d.jobs || []);
    setLogs(d.logs || []);
    setScreenshot(d.latest_screenshot_b64 || null);
    setActiveTab("matched");
    if (["running", "paused_login", "paused_review"].includes(d.status)) {
      attachStream(d.run_id);
    }
  }

  async function handleDeleteRun(runId: string) {
    const res = await fetch(`/api/naukri/runs/${encodeURIComponent(runId)}`, { method: "DELETE" });
    if (res.ok) {
      setRuns((prev) => prev.filter((r) => r.run_id !== runId));
      if (activeRunId === runId) {
        setActiveRunId(null);
        setRunStatus("idle");
        setJobs([]);
        setLogs([]);
        setScreenshot(null);
      }
    }
  }

  async function handleDeleteApp(jobId: string) {
    const res = await fetch(`/api/naukri/applications/${encodeURIComponent(jobId)}`, { method: "DELETE" });
    if (res.ok) {
      setApplications((prev) => prev.filter((a) => a.naukri_job_id !== jobId));
    }
  }

  async function saveQaAnswer(question: string, answer: string, id?: number | null) {
    const cleanQ = question.trim();
    const cleanA = answer.trim();
    if (!cleanQ || !cleanA) return;
    setSavingQaKey(id ? `id:${id}` : cleanQ);
    try {
      const payload: Record<string, unknown> = {
        question: cleanQ,
        answer: cleanA,
        field_type: "text",
        role: "*",
      };
      if (id) payload.id = id;
      const res = await fetch("/api/workday/qa", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error("Failed to save Q&A answer.");
      setEditingQaId(null);
      setEditingQaAnswer("");
      setNewQaQ("");
      setNewQaA("");
      setNotice({ type: "success", text: `Saved Q&A answer for "${cleanQ.slice(0, 60)}" (shared with Naukri & Workday).` });
      await fetchQa();
    } catch (err) {
      setNotice({ type: "error", text: err instanceof Error ? err.message : "Could not save Q&A." });
    } finally {
      setSavingQaKey(null);
    }
  }

  async function handleDeleteQa(entryId: number) {
    const res = await fetch(`/api/workday/qa/${entryId}`, { method: "DELETE" });
    if (res.ok) {
      setQaEntries((prev) => prev.filter((x) => x.id !== entryId));
      await fetchQa();
    }
  }

  function attachExtStream(appId: string) {
    extEsRef.current?.close();
    const es = new EventSource(`/api/external/apply/stream/${encodeURIComponent(appId)}`);
    extEsRef.current = es;
    es.addEventListener("log", (ev) => {
      try {
        const entry = JSON.parse((ev as MessageEvent).data) as LogEntry;
        setExtLogs((prev) => [...prev.slice(-200), entry]);
      } catch {}
    });
    es.addEventListener("field", (ev) => {
      try {
        const fld = JSON.parse((ev as MessageEvent).data) as ExternalFieldAudit;
        setExtFields((prev) => [...prev, fld]);
      } catch {}
    });
    es.addEventListener("screenshot", (ev) => {
      try {
        const d = JSON.parse((ev as MessageEvent).data) as { image_b64?: string };
        if (d.image_b64) setExtShot(d.image_b64);
      } catch {}
    });
    es.addEventListener("status", (ev) => {
      try {
        const d = JSON.parse((ev as MessageEvent).data) as { status?: string };
        if (d.status) setExtStatus(d.status);
      } catch {}
    });
    es.addEventListener("done", (ev) => {
      try {
        const d = JSON.parse((ev as MessageEvent).data) as { status?: string; error_message?: string };
        if (d.status) setExtStatus(d.status);
        if (d.error_message) setNotice({ type: "error", text: d.error_message });
      } catch {}
      void fetchExternalApps();
      void fetchQa();
      es.close();
      if (extEsRef.current === es) extEsRef.current = null;
    });
  }

  async function startExternalApply(url: string, company = "", title = "") {
    const cleanUrl = url.trim();
    if (!cleanUrl) {
      setNotice({ type: "error", text: "Paste a valid external job URL." });
      return;
    }
    setActiveTab("ext_runner");
    setExtUrl(cleanUrl);
    setExtCompany(company);
    setExtTitle(title);
    setIsStartingExt(true);
    setExtFields([]);
    setExtLogs([]);
    setExtShot(null);
    setNotice(null);
    try {
      const res = await fetch("/api/external/apply/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          job_url: cleanUrl,
          company,
          job_title: title,
          role: candidateRole,
          auto_submit: extAutoSubmit,
          use_ai: useAiForUnknown,
        }),
      });
      const data = (await res.json()) as ExternalAppRecord & { error?: string; detail?: string };
      if (!res.ok || !data.app_id) {
        throw new Error(data.error || data.detail || "Could not start external auto-apply.");
      }
      setActiveExtId(data.app_id);
      setExtStatus("running");
      attachExtStream(data.app_id);
      setNotice({ type: "info", text: `Started external auto-apply on ${data.platform.toUpperCase()} portal (shared Q&A + Gemini auto-save active).` });
      void fetchExternalApps();
    } catch (err) {
      setNotice({ type: "error", text: err instanceof Error ? err.message : "External apply failed." });
    } finally {
      setIsStartingExt(false);
    }
  }

  async function handleStopExt() {
    if (!activeExtId) return;
    await fetch(`/api/external/apply/stop/${encodeURIComponent(activeExtId)}`, { method: "POST" });
  }

  async function handleResumeExt() {
    if (!activeExtId) return;
    await fetch(`/api/external/apply/resume/${encodeURIComponent(activeExtId)}`, { method: "POST" });
  }

  async function handleDeleteExt(appId: string) {
    const res = await fetch(`/api/external/applications/${encodeURIComponent(appId)}`, { method: "DELETE" });
    if (res.ok) setExtApps((prev) => prev.filter((x) => x.app_id !== appId));
  }

  function toggleWorkplace(wp: WorkplaceType) {
    setWorkplaceTypes((prev) => (prev.includes(wp) ? prev.filter((x) => x !== wp) : [...prev, wp]));
  }

  const counts = useMemo(() => {
    const matched = jobs.filter((j) => j.status === "matched" || j.status === "applied" || j.status === "ready_review" || j.status === "external_saved").length;
    const applied = jobs.filter((j) => j.status === "applied").length;
    const review = jobs.filter((j) => j.status === "ready_review").length;
    const external = jobs.filter((j) => j.status === "external_saved").length;
    const skipped = jobs.filter((j) => j.status === "skipped").length;
    return { matched, applied, review, external, skipped };
  }, [jobs]);

  const visibleJobs = useMemo(() => {
    if (activeTab === "applied") return jobs.filter((j) => j.status === "applied");
    if (activeTab === "review") return jobs.filter((j) => j.status === "ready_review");
    if (activeTab === "external") return jobs.filter((j) => j.status === "external_saved");
    if (activeTab === "skipped") return jobs.filter((j) => j.status === "skipped" || j.status === "failed");
    return jobs.filter((j) => j.status !== "skipped");
  }, [activeTab, jobs]);

  const isRunning = runStatus === "running" || runStatus === "paused_login" || runStatus === "paused_review";
  const isPaused = runStatus === "paused_login" || runStatus === "paused_review";
  const isOffline = session ? !session.reachable : false;

  return (
    <main className="app-shell">
      <div className="wx-aurora" aria-hidden="true" />
      <div className="workspace-container">
        <header className="workspace-header">
          <div className="workspace-brand">
            <span className="brand-mark" aria-hidden="true">N</span>
            <div>
              <h1 className="workspace-title">Smart Mail Workspace</h1>
              <p className="workspace-subtitle">Naukri Scraper &amp; Safe Auto-Apply</p>
            </div>
          </div>
          <WorkspaceNav />
        </header>

        <section className="nk-hero">
          <div>
            <div className="nk-kicker">
              <span className={`nk-dot ${session?.logged_in ? "is-on" : isOffline ? "is-off" : "is-warn"}`} />
              {isOffline
                ? "Local bridge offline"
                : session?.logged_in
                  ? "Naukri session connected"
                  : "Sign in once to Naukri"}
            </div>
            <h2 className="nk-title">Scrape &amp; Apply on Naukri with Strict Filters</h2>
            <p className="nk-subtitle">
              Captures real Naukri listings via your authenticated Chromium session, filters strictly by role &amp; experience,
              reuses your Workday profile &amp; Q&amp;A memory, pauses for any OTP/CAPTCHA or unknown question, and saves Workday redirects.
            </p>
          </div>
          <div className="nk-hero-actions">
            <button
              type="button"
              className="nk-btn-secondary"
              disabled={isOpeningLogin || isOffline}
              onClick={handleOpenLogin}
            >
              {isOpeningLogin ? "Opening..." : session?.logged_in ? "Check Naukri Login" : "Open Naukri Login"}
            </button>
            <button
              type="button"
              className="nk-btn-glow"
              disabled={isRefreshingProfile || isOffline}
              onClick={handleRefreshProfile}
              title="Updates your Resume Headline timestamp so recruiters see your profile as freshly active"
            >
              {isRefreshingProfile ? "Refreshing..." : "Refresh Profile Freshness"}
            </button>
          </div>
        </section>

        {isOffline && (
          <div className="nk-banner is-error">
            Local automation backend is offline. Start your permanent bridge in PowerShell: <code>.\start_production_bridge.ps1</code>
          </div>
        )}
        {notice && <div className={`nk-banner is-${notice.type}`}>{notice.text}</div>}

        <div className="nk-grid">
          <form className="nk-card" onSubmit={handleStart}>
            <div className="nk-card-head">
              <div>
                <span className="nk-eyebrow">Search &amp; Apply Controls</span>
                <h3>Naukri Automation Run</h3>
              </div>
              <span className={`nk-status-pill is-${runStatus}`}>
                {runStatus === "idle" ? "Ready" : runStatus.replace("_", " ")}
              </span>
            </div>

            <div className="nk-field">
              <label>Role / Title</label>
              <input value={role} onChange={(e) => setRole(e.target.value)} placeholder="e.g., Data Engineer" />
              <div className="nk-chips">
                {PRESET_ROLES.map((p) => (
                  <button key={p} type="button" className={`nk-chip ${role === p ? "is-active" : ""}`} onClick={() => setRole(p)}>
                    {p}
                  </button>
                ))}
              </div>
            </div>

            <div className="nk-row-2">
              <div className="nk-field">
                <label>Location</label>
                <input value={location} onChange={(e) => setLocation(e.target.value)} placeholder="India, Bengaluru, Hyderabad..." />
              </div>
              <div className="nk-field">
                <label>Freshness</label>
                <select value={freshnessDays} onChange={(e) => setFreshnessDays(Number(e.target.value))}>
                  <option value={1}>Past 24 hours</option>
                  <option value={3}>Past 3 days</option>
                  <option value={7}>Past 7 days</option>
                  <option value={15}>Past 15 days</option>
                  <option value={30}>Past 30 days</option>
                </select>
              </div>
            </div>

            <div className="nk-row-3">
              <div className="nk-field">
                <label>Min exp (yrs)</label>
                <input type="number" min={0} max={30} step={1} value={minExp} onChange={(e) => setMinExp(Number(e.target.value))} />
              </div>
              <div className="nk-field">
                <label>Max exp (yrs)</label>
                <input type="number" min={0} max={30} step={1} value={maxExp} onChange={(e) => setMaxExp(Number(e.target.value))} />
              </div>
              <div className="nk-field">
                <label>Sort by</label>
                <select value={sortBy} onChange={(e) => setSortBy(e.target.value as "date" | "relevance")}>
                  <option value="date">Latest first</option>
                  <option value="relevance">Relevance</option>
                </select>
              </div>
            </div>

            <div className="nk-field">
              <label>Workplace filter (optional)</label>
              <div className="nk-chips">
                {(["remote", "hybrid", "wfo"] as WorkplaceType[]).map((wp) => (
                  <button
                    key={wp}
                    type="button"
                    className={`nk-chip ${workplaceTypes.includes(wp) ? "is-active" : ""}`}
                    onClick={() => toggleWorkplace(wp)}
                  >
                    {wp === "wfo" ? "On-site / WFO" : wp === "remote" ? "Remote / WFH" : "Hybrid"}
                  </button>
                ))}
              </div>
            </div>

            <div className="nk-field">
              <label>Run Mode</label>
              <div className="nk-mode-grid">
                {[
                  { id: "scrape_only", label: "Scrape Only", sub: "Filter & preview matches" },
                  { id: "review", label: "Review Fill", sub: "Open & queue before submit" },
                  { id: "auto_direct", label: "Auto-Apply Direct", sub: "1-click apply + Q&A memory" },
                ].map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    className={`nk-mode-card ${mode === m.id ? "is-active" : ""}`}
                    onClick={() => setMode(m.id as NaukriApplyMode)}
                  >
                    <strong>{m.label}</strong>
                    <span>{m.sub}</span>
                  </button>
                ))}
              </div>
            </div>

            <div className="nk-row-2">
              <div className="nk-field">
                <label>Candidate Profile (Q&amp;A source)</label>
                <select
                  value={candidateRole}
                  onChange={(e) => {
                    const next = e.target.value;
                    setCandidateRole(next);
                    const found = ROLE_PROFILES.find((r) => r.id === next);
                    if (found) setSkillsText(found.skills);
                  }}
                >
                  {ROLE_PROFILES.map((r) => (
                    <option key={r.id} value={r.id}>{r.label}</option>
                  ))}
                </select>
              </div>
              <div className="nk-field">
                <label>Experience filter</label>
                <select value={expFilterMode} onChange={(e) => setExpFilterMode(e.target.value as ExpFilterMode)}>
                  <option value="exclude-over">Skip above max exp</option>
                  <option value="strict">Strict range only</option>
                  <option value="include-unspecified">Include unspecified</option>
                </select>
              </div>
            </div>

            <div className="nk-row-2">
              <div className="nk-field">
                <label>Min annual salary (LPA)</label>
                <input
                  type="number"
                  min={0}
                  max={200}
                  step={1}
                  value={minSalaryLpa}
                  onChange={(e) => setMinSalaryLpa(Math.max(0, Number(e.target.value) || 0))}
                  placeholder="10"
                />
              </div>
              <div className="nk-field">
                <label>Salary not disclosed</label>
                <select
                  value={includeUnspecifiedSalary ? "include" : "skip"}
                  onChange={(e) => setIncludeUnspecifiedSalary(e.target.value === "include")}
                >
                  <option value="include">Include unlisted salary</option>
                  <option value="skip">Skip unlisted salary</option>
                </select>
              </div>
            </div>

            <div className="nk-field">
              <label>Skills for match scoring</label>
              <input value={skillsText} onChange={(e) => setSkillsText(e.target.value)} />
            </div>

            <div className="nk-field">
              <label>Exclude keywords (comma-separated)</label>
              <input value={excludeKeywordsText} onChange={(e) => setExcludeKeywordsText(e.target.value)} placeholder="walk-in, intern, senior" />
            </div>

            <div className="nk-row-4">
              <div className="nk-field">
                <label>Scrape max</label>
                <input type="number" min={5} max={100} value={maxJobsToScrape} onChange={(e) => setMaxJobsToScrape(Number(e.target.value))} />
              </div>
              <div className="nk-field">
                <label>Pages</label>
                <input type="number" min={1} max={10} value={maxPages} onChange={(e) => setMaxPages(Number(e.target.value))} />
              </div>
              <div className="nk-field">
                <label>Apply cap</label>
                <input type="number" min={1} max={25} value={maxApply} onChange={(e) => setMaxApply(Number(e.target.value))} />
              </div>
              <div className="nk-field">
                <label>Delay (s)</label>
                <input type="number" min={2} max={30} value={minDelay} onChange={(e) => { const v = Number(e.target.value); setMinDelay(v); if (maxDelay < v) setMaxDelay(v + 3); }} />
              </div>
            </div>

            <div className="nk-checks">
              <label><input type="checkbox" checked={strictTitleMatch} onChange={(e) => setStrictTitleMatch(e.target.checked)} /> Strict role title match</label>
              <label><input type="checkbox" checked={directApplyOnly} onChange={(e) => setDirectApplyOnly(e.target.checked)} /> Direct Naukri Apply only</label>
              <label><input type="checkbox" checked={useAiForUnknown} onChange={(e) => setUseAiForUnknown(e.target.checked)} /> Gemini AI drafts (auto-save to Q&amp;A &amp; apply)</label>
            </div>

            <div className="nk-actions">
              <button type="submit" className="nk-btn-primary" disabled={isRunning || isStarting || isOffline}>
                {isStarting ? "Starting..." : mode === "scrape_only" ? "Start Naukri Scrape" : "Scrape & Apply"}
              </button>
              {isPaused && (
                <button type="button" className="nk-btn-glow" onClick={handleResume}>
                  Resume Run
                </button>
              )}
              {isRunning && (
                <button type="button" className="nk-btn-danger" onClick={handleStop}>
                  Stop
                </button>
              )}
            </div>
          </form>

          <aside className="nk-side">
            <div className="nk-card">
              <div className="nk-card-head">
                <div>
                  <span className="nk-eyebrow">Live Preview</span>
                  <h3>Chromium &amp; Activity Log</h3>
                </div>
              </div>
              {screenshot ? (
                <img src={`data:image/jpeg;base64,${screenshot}`} alt="Naukri Chromium preview" className="nk-shot" />
              ) : (
                <div className="nk-shot-empty">Screenshot appears here when scraping or applying runs.</div>
              )}
              <div className="nk-logbox" ref={logBoxRef}>
                {logs.length === 0 ? (
                  <p className="nk-log-muted">Waiting for run output...</p>
                ) : (
                  logs.map((l, i) => (
                    <div key={`${l.timestamp}-${i}`} className={`nk-log is-${l.level}`}>
                      <span>[{l.timestamp.slice(11, 19)}]</span> {l.message}
                    </div>
                  ))
                )}
              </div>
            </div>

            <div className="nk-card">
              <div className="nk-card-head">
                <div>
                  <span className="nk-eyebrow">Local SQLite</span>
                  <h3>Run History ({runs.length})</h3>
                </div>
              </div>
              <div className="nk-history">
                {runs.length === 0 ? (
                  <p className="nk-log-muted">No Naukri runs yet.</p>
                ) : (
                  runs.slice(0, 8).map((r) => (
                    <div key={r.run_id} className={`nk-run-item ${activeRunId === r.run_id ? "is-active" : ""}`}>
                      <button type="button" className="nk-run-main" onClick={() => handleLoadRun(r.run_id)}>
                        <strong>{r.role}</strong>
                        <span>{formatTime(r.started_at)} • {r.matched_count} matched • {r.applied_count} applied</span>
                      </button>
                      <button type="button" className="nk-del" onClick={() => handleDeleteRun(r.run_id)} title="Delete run">
                        Delete
                      </button>
                    </div>
                  ))
                )}
              </div>
            </div>
          </aside>
        </div>

        <section className="nk-card nk-results">
          <div className="nk-tabs">
            <button type="button" className={activeTab === "matched" ? "is-active" : ""} onClick={() => setActiveTab("matched")}>
              All Matched ({counts.matched})
            </button>
            <button type="button" className={activeTab === "applied" ? "is-active" : ""} onClick={() => setActiveTab("applied")}>
              Applied ({counts.applied})
            </button>
            <button type="button" className={activeTab === "review" ? "is-active" : ""} onClick={() => setActiveTab("review")}>
              Needs Review ({counts.review})
            </button>
            <button type="button" className={activeTab === "external" ? "is-active" : ""} onClick={() => setActiveTab("external")}>
              External / Workday ({counts.external})
            </button>
            <button type="button" className={activeTab === "skipped" ? "is-active" : ""} onClick={() => setActiveTab("skipped")}>
              Filtered Out ({counts.skipped})
            </button>
            <button type="button" className={activeTab === "history" ? "is-active" : ""} onClick={() => setActiveTab("history")}>
              Applied Ledger ({applications.length})
            </button>
            <button type="button" className={activeTab === "qa" ? "is-active" : ""} onClick={() => { setActiveTab("qa"); void fetchQa(); }}>
              Q&amp;A Memory ({qaEntries.length})
            </button>
            <button type="button" className={activeTab === "ext_runner" ? "is-active" : ""} onClick={() => { setActiveTab("ext_runner"); void fetchExternalApps(); }}>
              External Auto-Apply ({extApps.length})
            </button>
          </div>

          {activeTab === "ext_runner" ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              <div>
                <h4 style={{ margin: "0 0 6px", fontSize: 15, fontWeight: 800, color: "#0f172a" }}>
                  Universal External Career Site Auto-Apply
                </h4>
                <p className="nk-sub" style={{ marginBottom: 12 }}>
                  Paste ANY external job link (Greenhouse, Lever, Ashby, SmartRecruiters, Workable, or company careers site). It auto-uploads your saved role resume, fills from <strong>Q&amp;A Memory → Profile → Gemini</strong> (auto-saving new Gemini drafts into Q&amp;A Memory), and pauses cleanly for any OTP/CAPTCHA/login.
                </p>
                <div className="nk-row-3" style={{ marginBottom: 10 }}>
                  <div className="nk-field" style={{ gridColumn: "span 2", marginBottom: 0 }}>
                    <label>External Job Application URL</label>
                    <input value={extUrl} onChange={(e) => setExtUrl(e.target.value)} placeholder="https://boards.greenhouse.io/... or https://jobs.lever.co/..." />
                  </div>
                  <div className="nk-field" style={{ marginBottom: 0 }}>
                    <label>Company (optional)</label>
                    <input value={extCompany} onChange={(e) => setExtCompany(e.target.value)} placeholder="e.g., Razorpay" />
                  </div>
                </div>
                <div style={{ display: "flex", gap: 14, flexWrap: "wrap", alignItems: "center", marginBottom: 12 }}>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12.5, fontWeight: 600 }}>
                    <input type="checkbox" checked={extAutoSubmit} onChange={(e) => setExtAutoSubmit(e.target.checked)} />
                    Auto-Submit (pauses only on CAPTCHA/login or missing required field)
                  </label>
                  <button
                    type="button"
                    className="nk-btn-primary"
                    disabled={isStartingExt || extStatus === "running" || extStatus === "paused_auth" || isOffline}
                    onClick={() => void startExternalApply(extUrl, extCompany, extTitle)}
                  >
                    {isStartingExt ? "Launching..." : "Auto-Apply External URL"}
                  </button>
                  {extStatus === "paused_auth" && (
                    <button type="button" className="nk-btn-glow" onClick={() => void handleResumeExt()}>Resume</button>
                  )}
                  {(extStatus === "running" || extStatus === "paused_auth") && (
                    <button type="button" className="nk-btn-danger" onClick={() => void handleStopExt()}>Stop</button>
                  )}
                  <span className={`nk-status-pill is-${extStatus}`}>
                    {extStatus === "idle" ? "Ready" : extStatus.replace("_", " ")}
                  </span>
                </div>

                {(extShot || extLogs.length > 0 || extFields.length > 0) && (
                  <div className="nk-grid" style={{ marginBottom: 12 }}>
                    <div className="nk-table-wrap" style={{ border: "1px solid #e2e8f0", borderRadius: 12, padding: 10 }}>
                      <strong style={{ display: "block", fontSize: 12, marginBottom: 6 }}>Filled Fields Audit ({extFields.length})</strong>
                      <table className="nk-table">
                        <thead><tr><th>Field</th><th>Value</th><th>Source</th></tr></thead>
                        <tbody>
                          {extFields.length === 0 ? (
                            <tr><td colSpan={3} className="nk-empty-cell">Scanning form fields...</td></tr>
                          ) : (
                            extFields.map((f, i) => (
                              <tr key={`${f.field_label}-${i}`}>
                                <td><strong>{f.field_label}</strong></td>
                                <td>{f.value || <em style={{ color: "#94a3b8" }}>skipped</em>}</td>
                                <td><span className={`nk-ans-chip ${f.needs_review ? "is-review" : ""}`}>{f.source}</span></td>
                              </tr>
                            ))
                          )}
                        </tbody>
                      </table>
                    </div>
                    <div>
                      {extShot && <img src={`data:image/jpeg;base64,${extShot}`} alt="External portal preview" className="nk-shot" />}
                      <div className="nk-logbox" style={{ height: 150 }}>
                        {extLogs.map((l, i) => (
                          <div key={`${l.timestamp}-${i}`} className={`nk-log is-${l.level}`}>
                            <span>[{l.timestamp.slice(11, 19)}]</span> {l.message}
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                )}

                <h4 style={{ margin: "12px 0 8px", fontSize: 14, fontWeight: 800, color: "#0f172a" }}>
                  External Application History ({extApps.length})
                </h4>
                <div className="nk-table-wrap">
                  <table className="nk-table">
                    <thead><tr><th>Platform</th><th>Company / Role</th><th>Status</th><th>Fields</th><th>Actions</th></tr></thead>
                    <tbody>
                      {extApps.length === 0 ? (
                        <tr><td colSpan={5} className="nk-empty-cell">No external auto-apply runs yet. Click &quot;Auto-Apply External&quot; on any saved job or paste a URL above.</td></tr>
                      ) : (
                        extApps.map((e) => (
                          <tr key={e.app_id}>
                            <td><span className="nk-skill">{e.platform}</span></td>
                            <td>
                              <strong>{e.job_title || e.company || "External Role"}</strong>
                              <div className="nk-sub">{e.company} • {formatTime(e.started_at)}</div>
                            </td>
                            <td><span className={`nk-badge is-${e.status}`}>{e.status.replace("_", " ")}</span></td>
                            <td>{e.fields.length}</td>
                            <td className="nk-cell-actions">
                              <a href={e.job_url} target="_blank" rel="noreferrer" className="nk-link">Open Link</a>
                              <button type="button" className="nk-del" onClick={() => void handleDeleteExt(e.app_id)}>Delete</button>
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          ) : activeTab === "qa" ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
              <div>
                <h4 style={{ margin: "0 0 6px", fontSize: 15, fontWeight: 800, color: "#0f172a" }}>
                  Saved &amp; Gemini-Auto-Saved Q&amp;A ({qaEntries.length})
                </h4>
                <p className="nk-sub" style={{ marginBottom: 10 }}>
                  Whenever Gemini answers a new Naukri question, it auto-saves here and applies. Review or edit any answer below — future Naukri &amp; Workday runs reuse your updated answer automatically.
                </p>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 12 }}>
                  <input
                    className="nk-qa-input"
                    style={{ flex: "1 1 260px", height: 36, padding: "0 11px", borderRadius: 9, border: "1px solid #cbd5e1" }}
                    placeholder="Add custom question..."
                    value={newQaQ}
                    onChange={(e) => setNewQaQ(e.target.value)}
                  />
                  <input
                    className="nk-qa-input"
                    style={{ flex: "1 1 200px", height: 36, padding: "0 11px", borderRadius: 9, border: "1px solid #cbd5e1" }}
                    placeholder="Answer"
                    value={newQaA}
                    onChange={(e) => setNewQaA(e.target.value)}
                  />
                  <button
                    type="button"
                    className="nk-btn-primary"
                    style={{ height: 36 }}
                    disabled={!newQaQ.trim() || !newQaA.trim() || savingQaKey === newQaQ.trim()}
                    onClick={() => void saveQaAnswer(newQaQ, newQaA)}
                  >
                    Add Q&amp;A
                  </button>
                </div>
                <div className="nk-table-wrap">
                  <table className="nk-table">
                    <thead>
                      <tr>
                        <th>Question</th>
                        <th>Saved Answer</th>
                        <th>Used</th>
                        <th>Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {qaEntries.length === 0 ? (
                        <tr><td colSpan={4} className="nk-empty-cell">No saved Q&amp;A entries yet. Answer the common questions below or let Gemini auto-populate them during runs.</td></tr>
                      ) : (
                        qaEntries.map((item) => (
                          <tr key={item.id}>
                            <td><strong>{item.question}</strong></td>
                            <td>
                              {editingQaId === item.id ? (
                                <input
                                  style={{ width: "100%", height: 32, padding: "0 8px", borderRadius: 7, border: "1px solid #6366f1" }}
                                  value={editingQaAnswer}
                                  onChange={(e) => setEditingQaAnswer(e.target.value)}
                                />
                              ) : (
                                item.answer
                              )}
                            </td>
                            <td>{item.times_used}×</td>
                            <td className="nk-cell-actions">
                              {editingQaId === item.id ? (
                                <button
                                  type="button"
                                  className="nk-link-accent"
                                  style={{ background: "none", border: 0, padding: 0, cursor: "pointer" }}
                                  onClick={() => void saveQaAnswer(item.question, editingQaAnswer, item.id)}
                                >
                                  Save
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  className="nk-link"
                                  style={{ background: "none", border: 0, padding: 0, cursor: "pointer" }}
                                  onClick={() => { setEditingQaId(item.id); setEditingQaAnswer(item.answer); }}
                                >
                                  Edit
                                </button>
                              )}
                              <button type="button" className="nk-del" onClick={() => void handleDeleteQa(item.id)}>Delete</button>
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              <div>
                <h4 style={{ margin: "0 0 6px", fontSize: 15, fontWeight: 800, color: "#0f172a" }}>
                  Mostly Asked Screening Questions ({commonQuestions.filter((c) => c.saved_id).length}/{commonQuestions.length} answered)
                </h4>
                <p className="nk-sub" style={{ marginBottom: 10 }}>
                  Pre-fill these once so Naukri Auto-Apply answers accurately without needing Gemini.
                </p>
                <div className="nk-table-wrap">
                  <table className="nk-table">
                    <thead>
                      <tr>
                        <th>Category</th>
                        <th>Question</th>
                        <th>Your Answer</th>
                        <th></th>
                      </tr>
                    </thead>
                    <tbody>
                      {commonQuestions.map((c) => {
                        const draft = commonDrafts[c.question] ?? c.answer ?? "";
                        const isSaved = Boolean(c.saved_id);
                        return (
                          <tr key={c.question}>
                            <td><span className="nk-skill">{c.category}</span></td>
                            <td>
                              <strong>{c.question}</strong>
                              {isSaved && <div className="nk-sub" style={{ color: "#059669", fontWeight: 700 }}>Saved in Q&amp;A Memory</div>}
                            </td>
                            <td>
                              <input
                                style={{ width: "100%", minWidth: 180, height: 32, padding: "0 9px", borderRadius: 7, border: "1px solid #cbd5e1" }}
                                placeholder={c.placeholder}
                                value={draft}
                                onChange={(e) => setCommonDrafts((prev) => ({ ...prev, [c.question]: e.target.value }))}
                              />
                            </td>
                            <td>
                              <button
                                type="button"
                                className="nk-btn-primary"
                                style={{ height: 32, padding: "0 12px", fontSize: 12 }}
                                disabled={!draft.trim() || savingQaKey === c.question}
                                onClick={() => void saveQaAnswer(c.question, draft, c.saved_id)}
                              >
                                {savingQaKey === c.question ? "Saving..." : isSaved ? "Update" : "Save"}
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          ) : activeTab === "history" ? (
            <div className="nk-table-wrap">
              <table className="nk-table">
                <thead>
                  <tr>
                    <th>Role &amp; Company</th>
                    <th>Status</th>
                    <th>Type</th>
                    <th>Updated</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {applications.length === 0 ? (
                    <tr><td colSpan={5} className="nk-empty-cell">No recorded Naukri applications yet.</td></tr>
                  ) : (
                    applications.map((a) => (
                      <tr key={a.naukri_job_id}>
                        <td>
                          <strong>{a.title}</strong>
                          <div className="nk-sub">{a.company} {a.location ? `• ${a.location}` : ""}</div>
                        </td>
                        <td><span className={`nk-badge is-${a.status}`}>{a.status.replace("_", " ")}</span></td>
                        <td>{a.apply_type}</td>
                        <td>{formatTime(a.updated_at)}</td>
                        <td className="nk-cell-actions">
                          <a href={a.jd_url} target="_blank" rel="noreferrer" className="nk-link">Open JD</a>
                          {a.apply_type === "workday" && a.external_url && (
                            <Link href={`/workday?url=${encodeURIComponent(a.external_url)}`} className="nk-link-accent">
                              Workday Auto-Fill
                            </Link>
                          )}
                          {a.apply_type === "external" && a.external_url && (
                            <button
                              type="button"
                              className="nk-link-accent"
                              style={{ background: "none", border: 0, padding: 0, cursor: "pointer" }}
                              onClick={() => void startExternalApply(a.external_url || "", a.company, a.title)}
                            >
                              Auto-Apply External
                            </button>
                          )}
                          <button type="button" className="nk-del" onClick={() => handleDeleteApp(a.naukri_job_id)}>Remove</button>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="nk-table-wrap">
              <table className="nk-table">
                <thead>
                  <tr>
                    <th>Score</th>
                    <th>Role &amp; Company</th>
                    <th>Exp / Pay / Loc</th>
                    <th>Skills</th>
                    <th>Status</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleJobs.length === 0 ? (
                    <tr><td colSpan={6} className="nk-empty-cell">No jobs in this tab yet. Start a Naukri scrape to populate results.</td></tr>
                  ) : (
                    visibleJobs.map((j) => (
                      <tr key={j.naukri_job_id}>
                        <td><span className="nk-score">{j.match_score}%</span></td>
                        <td>
                          <strong>{j.title}</strong>
                          <div className="nk-sub">{j.company} {j.posted_text ? `• ${j.posted_text}` : ""}</div>
                          {j.skip_reason && <div className="nk-reason">{j.skip_reason}</div>}
                          {j.answers.length > 0 && (
                            <div className="nk-answers">
                              {j.answers.map((a, idx) => (
                                <span key={idx} className={`nk-ans-chip ${a.needs_review ? "is-review" : ""}`}>
                                  {a.source}: {a.answer || "manual needed"}
                                </span>
                              ))}
                            </div>
                          )}
                        </td>
                        <td>
                          <div>{j.experience_text || "Not specified"}</div>
                          <div className="nk-sub">{j.salary_text || "Pay unlisted"} • {j.location || j.workplace_type}</div>
                        </td>
                        <td>
                          <div className="nk-skill-list">
                            {j.skills.slice(0, 5).map((s) => (
                              <span key={s} className={`nk-skill ${j.matching_skills.includes(s) ? "is-hit" : ""}`}>{s}</span>
                            ))}
                          </div>
                        </td>
                        <td><span className={`nk-badge is-${j.status}`}>{j.status.replace("_", " ")}</span></td>
                        <td className="nk-cell-actions">
                          <a href={j.jd_url} target="_blank" rel="noreferrer" className="nk-link">Open JD</a>
                          {j.external_url && j.apply_type === "workday" && (
                            <Link href={`/workday?url=${encodeURIComponent(j.external_url)}`} className="nk-link-accent">
                              Send to Workday
                            </Link>
                          )}
                          {j.external_url && j.apply_type !== "workday" && (
                            <>
                              <button
                                type="button"
                                className="nk-link-accent"
                                style={{ background: "none", border: 0, padding: 0, cursor: "pointer" }}
                                onClick={() => void startExternalApply(j.external_url || "", j.company, j.title)}
                              >
                                Auto-Apply External
                              </button>
                              <a href={j.external_url} target="_blank" rel="noreferrer" className="nk-link">Open Link</a>
                            </>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </main>
  );
}
