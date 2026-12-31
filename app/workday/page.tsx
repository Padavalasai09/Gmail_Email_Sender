"use client";

import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import WorkspaceNav from "@/app/components/workspace-nav";

type Role = "data-engineer" | "sde1" | "ai-ml";
type Tab = "runner" | "profiles" | "memory";

type WorkdayFieldAudit = {
  field_label: string;
  value: string;
  source: string;
  step: string;
  needs_review: boolean;
  approved: boolean;
  field_type: string;
  options: string[];
  automation_id: string;
};

type LogEntry = {
  level: string;
  message: string;
  timestamp: string;
};

type CandidateProfile = {
  role: Role;
  full_name: string;
  first_name: string;
  last_name: string;
  email: string;
  phone_country_code: string;
  phone: string;
  address_line1: string;
  city: string;
  state: string;
  postal_code: string;
  country: string;
  linkedin_url: string;
  github_url: string;
  portfolio_url: string;
  total_years_experience: number;
  current_company: string;
  current_title: string;
  skills: string[];
  summary: string;
  work_authorized: string;
  requires_sponsorship: string;
  notice_period: string;
  current_ctc: string;
  expected_ctc: string;
  willing_to_relocate: string;
  preferred_locations: string;
  referral_source: string;
  eeo_default: string;
  previously_worked: string;
  updated_at?: string | null;
};

type QAEntry = {
  id?: number;
  question: string;
  answer: string;
  field_type: "text" | "textarea" | "select" | "radio" | "checkbox";
  role: string;
  times_used: number;
  updated_at?: string | null;
};

type WorkdayAppSummary = {
  app_id: string;
  job_url: string;
  company: string;
  job_title: string;
  role: string;
  resume_file_name: string;
  status: "running" | "paused_auth" | "ready_review" | "submitted" | "stopped" | "error";
  current_step: string;
  filled_count: number;
  review_count: number;
  unknown_count: number;
  error_message?: string | null;
  started_at: string;
  updated_at: string;
};

type WorkdayAppDetail = WorkdayAppSummary & {
  filled_fields: WorkdayFieldAudit[];
  needs_review_fields: WorkdayFieldAudit[];
  unknown_questions: WorkdayFieldAudit[];
  warnings: string[];
  logs: LogEntry[];
  screenshot_base64?: string | null;
};

const ROLE_LABELS: Record<Role, string> = {
  "data-engineer": "Data Engineer",
  sde1: "SDE-1",
  "ai-ml": "AI/ML Engineer",
};

function inferRoleClient(title: string): Role {
  const low = title.toLowerCase();
  if (/\b(ai|ml|machine learning|deep learning|nlp|llm|computer vision)\b/.test(low)) return "ai-ml";
  if (/\b(data engineer|pyspark|databricks|etl|elt|analytics engineer)\b/.test(low)) return "data-engineer";
  return "sde1";
}

function formatTime(iso: string) {
  try {
    return new Date(iso).toLocaleTimeString([], { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
  } catch {
    return "--:--:--";
  }
}

export default function WorkdayPage() {
  const [tab, setTab] = useState<Tab>("runner");
  const [notice, setNotice] = useState<{ type: "success" | "error"; text: string } | null>(null);

  // Runner form state
  const [jobUrl, setJobUrl] = useState("");
  const [company, setCompany] = useState("");
  const [jobTitle, setJobTitle] = useState("");
  const [role, setRole] = useState<Role>("data-engineer");
  const [resumePath, setResumePath] = useState("");
  const [useAiDrafting, setUseAiDrafting] = useState(true);
  const [allowDuplicate, setAllowDuplicate] = useState(false);

  // Active run state
  const [activeAppId, setActiveAppId] = useState<string | null>(null);
  const [appStatus, setAppStatus] = useState<WorkdayAppSummary["status"] | "idle">("idle");
  const [currentStep, setCurrentStep] = useState("");
  const [filledFields, setFilledFields] = useState<WorkdayFieldAudit[]>([]);
  const [reviewFields, setReviewFields] = useState<WorkdayFieldAudit[]>([]);
  const [unknownQuestions, setUnknownQuestions] = useState<WorkdayFieldAudit[]>([]);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [screenshot, setScreenshot] = useState<string | null>(null);
  const [isStarting, setIsStarting] = useState(false);

  // Inline Q&A answer draft inputs keyed by question label
  const [draftAnswers, setDraftAnswers] = useState<Record<string, string>>({});

  // Profiles, Q&A Memory, History
  const [profiles, setProfiles] = useState<CandidateProfile[]>([]);
  const [editingRole, setEditingRole] = useState<Role>("data-engineer");
  const [profileDraft, setProfileDraft] = useState<CandidateProfile | null>(null);
  const [savingProfile, setSavingProfile] = useState(false);

  const [qaList, setQaList] = useState<QAEntry[]>([]);
  const [qaSearch, setQaSearch] = useState("");
  const [newQa, setNewQa] = useState({ question: "", answer: "", role: "*", field_type: "text" as QAEntry["field_type"] });
  const [apps, setApps] = useState<WorkdayAppSummary[]>([]);
  const [backendOffline, setBackendOffline] = useState(false);

  const eventSourceRef = useRef<EventSource | null>(null);
  const logBoxRef = useRef<HTMLDivElement | null>(null);

  const closeStream = useCallback(() => {
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }
  }, []);

  const loadAllData = useCallback(async () => {
    try {
      const [pRes, qRes, aRes] = await Promise.all([
        fetch("/api/workday/profiles", { cache: "no-store" }),
        fetch("/api/workday/qa", { cache: "no-store" }),
        fetch("/api/workday/applications", { cache: "no-store" }),
      ]);
      if (pRes.status === 503 || qRes.status === 503 || aRes.status === 503) {
        setBackendOffline(true);
        return;
      }
      setBackendOffline(false);
      if (pRes.ok) {
        const list = (await pRes.json()) as CandidateProfile[];
        setProfiles(list);
        const match = list.find((p) => p.role === editingRole) || list[0];
        if (match) setProfileDraft((prev) => prev || match);
      }
      if (qRes.ok) {
        const list = (await qRes.json()) as QAEntry[];
        setQaList(Array.isArray(list) ? list : []);
      }
      if (aRes.ok) {
        const list = (await aRes.json()) as WorkdayAppSummary[];
        setApps(Array.isArray(list) ? list : []);
      }
    } catch {
      setBackendOffline(true);
    }
  }, [editingRole]);

  useEffect(() => {
    const params = new URL(window.location.href).searchParams;
    const url = params.get("url");
    const title = params.get("title");
    const comp = params.get("company");
    const r = params.get("role");
    if (url) setJobUrl(url);
    if (title) {
      setJobTitle(title);
      if (!r) setRole(inferRoleClient(title));
    }
    if (comp) setCompany(comp);
    if (r === "data-engineer" || r === "sde1" || r === "ai-ml") setRole(r);
    void loadAllData();
    return () => closeStream();
  }, [closeStream, loadAllData]);

  useEffect(() => {
    if (logBoxRef.current) logBoxRef.current.scrollTop = logBoxRef.current.scrollHeight;
  }, [logs]);

  useEffect(() => {
    const found = profiles.find((p) => p.role === editingRole);
    if (found) setProfileDraft({ ...found });
  }, [editingRole, profiles]);

  const attachStream = useCallback((appId: string) => {
    closeStream();
    const es = new EventSource(`/api/workday/apply/stream/${encodeURIComponent(appId)}`);
    eventSourceRef.current = es;

    es.addEventListener("log", (ev) => {
      try {
        const entry = JSON.parse((ev as MessageEvent).data) as LogEntry;
        setLogs((prev) => [...prev, entry]);
      } catch {}
    });
    es.addEventListener("state", (ev) => {
      try {
        const s = JSON.parse((ev as MessageEvent).data) as Partial<WorkdayAppDetail>;
        if (s.status) setAppStatus(s.status);
        if (s.current_step) setCurrentStep(s.current_step);
        if (Array.isArray(s.filled_fields)) setFilledFields(s.filled_fields);
        if (Array.isArray(s.needs_review_fields)) setReviewFields(s.needs_review_fields);
        if (Array.isArray(s.unknown_questions)) setUnknownQuestions(s.unknown_questions);
        if (Array.isArray(s.warnings)) setWarnings(s.warnings);
        if (s.screenshot_base64) setScreenshot(s.screenshot_base64);
      } catch {}
    });
    es.addEventListener("done", (ev) => {
      try {
        const d = JSON.parse((ev as MessageEvent).data) as { status?: WorkdayAppSummary["status"]; current_step?: string };
        if (d.status) setAppStatus(d.status);
        if (d.current_step) setCurrentStep(d.current_step);
        void loadAllData();
      } catch {}
      es.close();
      if (eventSourceRef.current === es) eventSourceRef.current = null;
    });
  }, [closeStream, loadAllData]);

  async function handleStart(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!jobUrl.trim()) return;
    setIsStarting(true);
    setNotice(null);
    setLogs([]);
    setFilledFields([]);
    setReviewFields([]);
    setUnknownQuestions([]);
    setWarnings([]);
    setScreenshot(null);
    try {
      const res = await fetch("/api/workday/apply/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          job_url: jobUrl.trim(),
          role,
          company: company.trim(),
          job_title: jobTitle.trim(),
          resume_path: resumePath.trim(),
          use_ai_drafting: useAiDrafting,
          allow_duplicate: allowDuplicate,
        }),
      });
      const data = (await res.json()) as WorkdayAppSummary & { detail?: string; error?: string };
      if (!res.ok || !data.app_id) {
        throw new Error(data.error || data.detail || "Could not start Workday auto-fill.");
      }
      setActiveAppId(data.app_id);
      setAppStatus("running");
      setCurrentStep(data.current_step);
      attachStream(data.app_id);
      setNotice({ type: "success", text: `Started Workday auto-fill (${data.resume_file_name || "no resume file attached"}). It will stop before Submit for your approval.` });
      void loadAllData();
    } catch (err) {
      setNotice({ type: "error", text: err instanceof Error ? err.message : "Failed to start auto-fill." });
    } finally {
      setIsStarting(false);
    }
  }

  async function handleResume() {
    if (!activeAppId) return;
    await fetch(`/api/workday/apply/resume/${encodeURIComponent(activeAppId)}`, { method: "POST" });
    setAppStatus("running");
  }

  async function handleStop() {
    if (!activeAppId) return;
    await fetch(`/api/workday/apply/stop/${encodeURIComponent(activeAppId)}`, { method: "POST" });
  }

  async function handleMarkSubmitted(appId: string) {
    const res = await fetch(`/api/workday/applications/${encodeURIComponent(appId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "submitted" }),
    });
    if (res.ok) {
      if (activeAppId === appId) setAppStatus("submitted");
      setNotice({ type: "success", text: "Application marked as submitted." });
      void loadAllData();
    }
  }

  async function handleApproveField(fieldLabel: string) {
    if (!activeAppId) return;
    const res = await fetch(`/api/workday/applications/${encodeURIComponent(activeAppId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ approved_field_label: fieldLabel }),
    });
    if (res.ok) {
      setReviewFields((cur) => cur.map((f) => (f.field_label === fieldLabel ? { ...f, approved: true } : f)));
      setNotice({ type: "success", text: `Approved "${fieldLabel}".` });
    }
  }

  async function saveAnswerToMemory(question: string, answer: string, fieldType = "text", targetRole = "*") {
    if (!question.trim() || !answer.trim()) return;
    const res = await fetch("/api/workday/qa", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question: question.trim(), answer: answer.trim(), field_type: fieldType, role: targetRole }),
    });
    if (res.ok) {
      setNotice({ type: "success", text: `Saved answer for "${question.slice(0, 60)}" — will auto-fill next time!` });
      void loadAllData();
    } else {
      setNotice({ type: "error", text: "Could not save Q&A memory entry." });
    }
  }

  async function handleSaveProfile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!profileDraft) return;
    setSavingProfile(true);
    try {
      const res = await fetch(`/api/workday/profiles/${encodeURIComponent(profileDraft.role)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(profileDraft),
      });
      if (!res.ok) throw new Error("Failed to save profile.");
      setNotice({ type: "success", text: `${ROLE_LABELS[profileDraft.role]} profile saved to local SQLite.` });
      await loadAllData();
    } catch (err) {
      setNotice({ type: "error", text: err instanceof Error ? err.message : "Could not save profile." });
    } finally {
      setSavingProfile(false);
    }
  }

  async function handleLoadApp(appId: string) {
    closeStream();
    const res = await fetch(`/api/workday/applications/${encodeURIComponent(appId)}`, { cache: "no-store" });
    if (!res.ok) return;
    const d = (await res.json()) as WorkdayAppDetail;
    setActiveAppId(d.app_id);
    setAppStatus(d.status);
    setCurrentStep(d.current_step);
    setFilledFields(d.filled_fields || []);
    setReviewFields(d.needs_review_fields || []);
    setUnknownQuestions(d.unknown_questions || []);
    setWarnings(d.warnings || []);
    setLogs(d.logs || []);
    setScreenshot(d.screenshot_base64 || null);
    setJobUrl(d.job_url);
    setCompany(d.company);
    setJobTitle(d.job_title);
    setTab("runner");
  }

  async function handleDeleteApp(appId: string) {
    const res = await fetch(`/api/workday/applications/${encodeURIComponent(appId)}`, { method: "DELETE" });
    if (res.ok) {
      setApps((cur) => cur.filter((x) => x.app_id !== appId));
      if (activeAppId === appId) {
        setActiveAppId(null);
        setAppStatus("idle");
        setCurrentStep("");
        setFilledFields([]);
        setReviewFields([]);
        setUnknownQuestions([]);
        setWarnings([]);
        setLogs([]);
        setScreenshot(null);
      }
      setNotice({ type: "success", text: "Deleted application run from local history." });
    } else {
      const err = (await res.json().catch(() => ({}))) as { detail?: string; error?: string };
      setNotice({ type: "error", text: err.error || err.detail || "Could not delete application run." });
    }
  }

  async function handleDeleteQa(id: number | undefined) {
    if (id === undefined) return;
    const res = await fetch(`/api/workday/qa/${id}`, { method: "DELETE" });
    if (res.ok) {
      setQaList((cur) => cur.filter((x) => x.id !== id));
    }
  }

  const filteredQa = useMemo(() => {
    const q = qaSearch.trim().toLowerCase();
    if (!q) return qaList;
    return qaList.filter((e) => e.question.toLowerCase().includes(q) || e.answer.toLowerCase().includes(q));
  }, [qaList, qaSearch]);

  const unapprovedAiCount = reviewFields.filter((f) => !f.approved).length;
  const isActive = appStatus === "running" || appStatus === "paused_auth";
  const latestPauseReason = useMemo(() => {
    for (let i = logs.length - 1; i >= 0; i -= 1) {
      if (logs[i].level === "auth" && logs[i].message.startsWith("Paused:")) {
        return logs[i].message.replace(/^Paused:\s*/, "");
      }
    }
    return "Sign in, resolve verification, or click the required button / fix validation inside the opened Chromium window, then click Resume Auto-Fill to continue through the remaining steps.";
  }, [logs]);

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

        <section className="feature-hero">
          <p className="eyebrow"><span className="eyebrow-mark" /> WORKDAY AUTO-FILL</p>
          <h1>Fill Workday applications<br /><span>with your approval before Submit.</span></h1>
          <p>
            Automatically uploads your matching role resume, fills known profile fields &amp; saved Q&amp;A answers, optionally drafts unknown open-ended questions with Gemini (always marked <strong>Needs Review</strong>), and stops at the final Review step.
          </p>
        </section>

        {backendOffline && (
          <div className="li-banner li-banner-offline" role="alert">
            <div>
              <strong>Local automation backend is offline</strong>
              Restart <code>backend\main.py</code> (<code>cd backend; .\.venv\Scripts\python.exe main.py</code>) and click refresh.
            </div>
            <button type="button" className="export-button" onClick={() => void loadAllData()}>Check again</button>
          </div>
        )}

        {notice && (
          <p className={`notice ${notice.type}`} style={{ marginTop: 14 }} role="status">
            <span className="notice-icon">{notice.type === "success" ? "✓" : "!"}</span>
            <span>{notice.text}</span>
          </p>
        )}

        <div className="li-mode-tabs" style={{ marginTop: 16 }}>
          <button type="button" className={tab === "runner" ? "is-active" : ""} onClick={() => setTab("runner")}>Auto-Fill Runner</button>
          <button type="button" className={tab === "profiles" ? "is-active" : ""} onClick={() => setTab("profiles")}>Candidate Profiles</button>
          <button type="button" className={tab === "memory" ? "is-active" : ""} onClick={() => setTab("memory")}>Q&amp;A Memory ({qaList.length}) &amp; History ({apps.length})</button>
        </div>

        {tab === "runner" && (
          <>
            {appStatus === "paused_auth" && (
              <div className="li-banner li-banner-warning" role="alert" style={{ marginBottom: 14 }}>
                <div>
                  <strong>Action Required in Chromium</strong>
                  {latestPauseReason}
                </div>
                <div className="li-banner-actions">
                  <button type="button" className="li-stop-button" onClick={() => void handleStop()}>Stop</button>
                  <button type="button" className="primary-button" onClick={() => void handleResume()}>Resume Auto-Fill</button>
                </div>
              </div>
            )}

            <section className="feature-card">
              <div className="feature-heading">
                <div><p className="eyebrow">START APPLICATION</p><h2>Workday Portal URL</h2></div>
                <span className="li-badge-found">Stops before Submit</span>
              </div>
              <form onSubmit={handleStart}>
                <div className="li-search-grid" style={{ gridTemplateColumns: "1.8fr 0.8fr" }}>
                  <label className="form-field">
                    <span className="field-heading"><span>Workday Job URL</span></span>
                    <input
                      type="url"
                      required
                      disabled={isActive}
                      value={jobUrl}
                      onChange={(e) => setJobUrl(e.target.value)}
                      placeholder="https://company.wd5.myworkdayjobs.com/en-US/Careers/job/..."
                    />
                  </label>
                  <label className="form-field">
                    <span className="field-heading"><span>Profile &amp; Resume Role</span></span>
                    <select value={role} disabled={isActive} onChange={(e) => setRole(e.target.value as Role)}>
                      <option value="data-engineer">Data Engineer</option>
                      <option value="sde1">SDE-1</option>
                      <option value="ai-ml">AI/ML Engineer</option>
                    </select>
                  </label>
                </div>

                <div className="li-search-grid" style={{ marginTop: 10 }}>
                  <label className="form-field">
                    <span className="field-heading"><span>Company (optional)</span></span>
                    <input type="text" value={company} disabled={isActive} onChange={(e) => setCompany(e.target.value)} placeholder="e.g., Target, Salesforce" />
                  </label>
                  <label className="form-field">
                    <span className="field-heading"><span>Job Title (optional)</span></span>
                    <input type="text" value={jobTitle} disabled={isActive} onChange={(e) => { setJobTitle(e.target.value); }} placeholder="e.g., Data Engineer" />
                  </label>
                  <label className="form-field">
                    <span className="field-heading"><span>Local Resume Override (optional)</span></span>
                    <input type="text" value={resumePath} disabled={isActive} onChange={(e) => setResumePath(e.target.value)} placeholder="Leave blank to auto-use /resumes" />
                  </label>
                </div>

                <div className="li-post-options" style={{ marginTop: 12 }}>
                  <label className="hunter-dedupe-toggle" style={{ marginTop: 0 }}>
                    <input type="checkbox" checked={useAiDrafting} disabled={isActive} onChange={(e) => setUseAiDrafting(e.target.checked)} />
                    <span>Enable Gemini AI drafting for unknown open-ended questions (always <strong>Needs Review</strong>)</span>
                  </label>
                  <label className="hunter-dedupe-toggle" style={{ marginTop: 0 }}>
                    <input type="checkbox" checked={allowDuplicate} disabled={isActive} onChange={(e) => setAllowDuplicate(e.target.checked)} />
                    <span>Allow re-running an already tracked URL</span>
                  </label>
                </div>

                <div className="li-form-footer">
                  <span className="recipient-summary">Uses isolated persistent session (<code>backend/workday_session/</code>)</span>
                  <div className="li-banner-actions">
                    {isActive && <button type="button" className="li-stop-button" onClick={() => void handleStop()}>Stop</button>}
                    <button type="submit" className="primary-button" disabled={isActive || isStarting || backendOffline}>
                      {isStarting ? "Launching..." : "Start Workday Auto-Fill"}
                    </button>
                  </div>
                </div>
              </form>
            </section>

            {(appStatus !== "idle" || logs.length > 0) && (
              <section className="feature-card" style={{ marginTop: 16 }}>
                <div className="li-progress-row">
                  <div className="li-filter-group">
                    <span className={`li-status-badge ${appStatus === "ready_review" || appStatus === "submitted" ? "completed" : appStatus === "paused_auth" ? "paused_login" : appStatus}`}>
                      {appStatus === "ready_review" ? "Ready for Review" : appStatus === "paused_auth" ? "Paused — Action Needed" : appStatus}
                    </span>
                    <span className="field-caption" style={{ color: "#3d506d", fontWeight: 700 }}>{currentStep}</span>
                  </div>
                  {activeAppId && appStatus === "ready_review" && (
                    <button
                      type="button"
                      className="primary-button"
                      disabled={unapprovedAiCount > 0}
                      title={unapprovedAiCount > 0 ? "Approve all AI-drafted answers first" : "Mark this application submitted after submitting in Chromium"}
                      onClick={() => void handleMarkSubmitted(activeAppId)}
                    >
                      {unapprovedAiCount > 0 ? `Approve ${unapprovedAiCount} AI Answer(s) First` : "Mark as Submitted"}
                    </button>
                  )}
                </div>

                <div className="li-post-kpi-strip" style={{ marginTop: 12 }}>
                  <div className="li-post-kpi is-email"><span>Filled</span><strong>{filledFields.length}</strong></div>
                  <div className="li-post-kpi is-exp"><span>AI Drafts (Review)</span><strong>{reviewFields.length}</strong></div>
                  <div className="li-post-kpi"><span>Unknown Questions</span><strong>{unknownQuestions.length}</strong></div>
                  <div className="li-post-kpi is-apply"><span>Warnings</span><strong>{warnings.length}</strong></div>
                </div>

                {reviewFields.length > 0 && (
                  <div className="wd-section">
                    <h3 className="wd-section-title is-review">AI-Generated Answers — Needs Review &amp; Approval</h3>
                    {reviewFields.map((f) => {
                      const editedVal = draftAnswers[f.field_label] ?? f.value;
                      return (
                        <div className={`wd-audit-card ${f.approved ? "is-approved" : "is-review"}`} key={f.field_label}>
                          <div className="wd-audit-head">
                            <strong>{f.field_label}</strong>
                            <span className={f.approved ? "li-badge-found" : "li-badge-contacted"}>
                              {f.approved ? "Approved" : "Needs Review (AI Draft)"}
                            </span>
                          </div>
                          <textarea
                            className="li-resume-textarea"
                            rows={2}
                            value={editedVal}
                            onChange={(e) => setDraftAnswers((cur) => ({ ...cur, [f.field_label]: e.target.value }))}
                          />
                          <div className="li-banner-actions" style={{ marginTop: 6 }}>
                            {!f.approved && (
                              <button type="button" className="add-lead-button" onClick={() => void handleApproveField(f.field_label)}>
                                Approve Answer
                              </button>
                            )}
                            <button
                              type="button"
                              className="li-icon-btn is-add"
                              onClick={() => void saveAnswerToMemory(f.field_label, editedVal, f.field_type || "textarea", role)}
                            >
                              Save to Q&amp;A Memory
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                {unknownQuestions.length > 0 && (
                  <div className="wd-section">
                    <h3 className="wd-section-title is-unknown">Unknown Questions — Answer Once to Save for Next Time</h3>
                    {unknownQuestions.map((f) => {
                      const val = draftAnswers[f.field_label] ?? "";
                      return (
                        <div className="wd-audit-card" key={f.field_label}>
                          <div className="wd-audit-head">
                            <strong>{f.field_label}</strong>
                            <span className="li-badge-skip">{f.step}</span>
                          </div>
                          {f.options && f.options.length > 0 && (
                            <p className="field-caption">Options: {f.options.slice(0, 8).join(", ")}</p>
                          )}
                          <div className="wd-inline-save">
                            <input
                              type="text"
                              value={val}
                              onChange={(e) => setDraftAnswers((cur) => ({ ...cur, [f.field_label]: e.target.value }))}
                              placeholder="Type your answer to store & reuse on future Workday applications..."
                            />
                            <button
                              type="button"
                              className="primary-button"
                              disabled={!val.trim()}
                              onClick={() => void saveAnswerToMemory(f.field_label, val, f.field_type || "text", "*")}
                            >
                              Save for Next Time
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                {warnings.length > 0 && (
                  <div className="wd-section">
                    <h3 className="wd-section-title">Warnings</h3>
                    <ul className="wd-warning-list">
                      {warnings.map((w, i) => <li key={i}>{w}</li>)}
                    </ul>
                  </div>
                )}

                {filledFields.length > 0 && (
                  <div className="wd-section">
                    <h3 className="wd-section-title">Auto-Filled Fields ({filledFields.length})</h3>
                    <div className="li-clean-table-wrap">
                      <table className="li-clean-table">
                        <thead><tr><th>Field</th><th>Value</th><th>Source</th><th>Step</th></tr></thead>
                        <tbody>
                          {filledFields.map((f, i) => (
                            <tr key={`${f.field_label}-${i}`}>
                              <td><strong>{f.field_label}</strong></td>
                              <td>{f.value.slice(0, 90)}</td>
                              <td><span className="li-badge-found">{f.source}</span></td>
                              <td>{f.step}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

                {screenshot && (
                  <div className="wd-section">
                    <h3 className="wd-section-title">Final Page Preview (Chromium)</h3>
                    <img src={screenshot} alt="Workday application review preview" className="wd-screenshot" />
                  </div>
                )}

                <div ref={logBoxRef} className="li-log-console" style={{ marginTop: 14 }}>
                  {logs.map((entry, idx) => (
                    <div className="li-log-line" key={`${entry.timestamp}-${idx}`}>
                      <span className="li-log-time">{formatTime(entry.timestamp)}</span>
                      <span className={`li-log-msg ${entry.level}`}>{entry.message}</span>
                    </div>
                  ))}
                </div>
              </section>
            )}
          </>
        )}

        {tab === "profiles" && (
          <section className="feature-card">
            <div className="feature-heading">
              <div><p className="eyebrow">LOCAL SQLITE PROFILES</p><h2>Candidate Profile ({ROLE_LABELS[editingRole]})</h2></div>
              <div className="li-chip-row">
                {(["data-engineer", "sde1", "ai-ml"] as Role[]).map((r) => (
                  <button key={r} type="button" className={`li-toggle-chip ${editingRole === r ? "is-active" : ""}`} onClick={() => setEditingRole(r)}>
                    {ROLE_LABELS[r]}
                  </button>
                ))}
              </div>
            </div>

            {profileDraft && (
              <form onSubmit={handleSaveProfile} className="wd-profile-form">
                <div className="li-search-grid">
                  <label className="form-field"><span className="field-heading"><span>First name</span></span><input value={profileDraft.first_name} onChange={(e) => setProfileDraft({ ...profileDraft, first_name: e.target.value })} /></label>
                  <label className="form-field"><span className="field-heading"><span>Last name</span></span><input value={profileDraft.last_name} onChange={(e) => setProfileDraft({ ...profileDraft, last_name: e.target.value })} /></label>
                  <label className="form-field"><span className="field-heading"><span>Email</span></span><input type="email" value={profileDraft.email} onChange={(e) => setProfileDraft({ ...profileDraft, email: e.target.value })} /></label>
                  <label className="form-field"><span className="field-heading"><span>Phone</span></span><input value={profileDraft.phone} onChange={(e) => setProfileDraft({ ...profileDraft, phone: e.target.value })} /></label>
                  <label className="form-field"><span className="field-heading"><span>City</span></span><input value={profileDraft.city} onChange={(e) => setProfileDraft({ ...profileDraft, city: e.target.value })} /></label>
                  <label className="form-field"><span className="field-heading"><span>State</span></span><input value={profileDraft.state} onChange={(e) => setProfileDraft({ ...profileDraft, state: e.target.value })} /></label>
                  <label className="form-field"><span className="field-heading"><span>Postal code</span></span><input value={profileDraft.postal_code} onChange={(e) => setProfileDraft({ ...profileDraft, postal_code: e.target.value })} /></label>
                  <label className="form-field"><span className="field-heading"><span>Country</span></span><input value={profileDraft.country} onChange={(e) => setProfileDraft({ ...profileDraft, country: e.target.value })} /></label>
                  <label className="form-field"><span className="field-heading"><span>Years of exp</span></span><input type="number" step={0.5} value={profileDraft.total_years_experience} onChange={(e) => setProfileDraft({ ...profileDraft, total_years_experience: Number(e.target.value) })} /></label>
                  <label className="form-field"><span className="field-heading"><span>LinkedIn URL</span></span><input value={profileDraft.linkedin_url} onChange={(e) => setProfileDraft({ ...profileDraft, linkedin_url: e.target.value })} /></label>
                  <label className="form-field"><span className="field-heading"><span>GitHub URL</span></span><input value={profileDraft.github_url} onChange={(e) => setProfileDraft({ ...profileDraft, github_url: e.target.value })} /></label>
                  <label className="form-field"><span className="field-heading"><span>Notice period</span></span><input value={profileDraft.notice_period} onChange={(e) => setProfileDraft({ ...profileDraft, notice_period: e.target.value })} /></label>
                  <label className="form-field"><span className="field-heading"><span>Work authorized</span></span><select value={profileDraft.work_authorized} onChange={(e) => setProfileDraft({ ...profileDraft, work_authorized: e.target.value })}><option>Yes</option><option>No</option></select></label>
                  <label className="form-field"><span className="field-heading"><span>Needs sponsorship</span></span><select value={profileDraft.requires_sponsorship} onChange={(e) => setProfileDraft({ ...profileDraft, requires_sponsorship: e.target.value })}><option>No</option><option>Yes</option></select></label>
                  <label className="form-field"><span className="field-heading"><span>Willing to relocate</span></span><select value={profileDraft.willing_to_relocate} onChange={(e) => setProfileDraft({ ...profileDraft, willing_to_relocate: e.target.value })}><option>Yes</option><option>No</option></select></label>
                  <label className="form-field"><span className="field-heading"><span>Current CTC</span></span><input value={profileDraft.current_ctc} onChange={(e) => setProfileDraft({ ...profileDraft, current_ctc: e.target.value })} /></label>
                  <label className="form-field"><span className="field-heading"><span>Expected CTC</span></span><input value={profileDraft.expected_ctc} onChange={(e) => setProfileDraft({ ...profileDraft, expected_ctc: e.target.value })} /></label>
                  <label className="form-field"><span className="field-heading"><span>EEO default</span></span><input value={profileDraft.eeo_default} onChange={(e) => setProfileDraft({ ...profileDraft, eeo_default: e.target.value })} /></label>
                </div>
                <label className="form-field" style={{ marginTop: 10 }}>
                  <span className="field-heading"><span>Summary (used by Gemini for grounded Q&amp;A drafts)</span></span>
                  <textarea className="li-resume-textarea" rows={3} value={profileDraft.summary} onChange={(e) => setProfileDraft({ ...profileDraft, summary: e.target.value })} />
                </label>
                <button type="submit" className="primary-button" style={{ marginTop: 12 }} disabled={savingProfile}>
                  {savingProfile ? "Saving..." : `Save ${ROLE_LABELS[editingRole]} Profile`}
                </button>
              </form>
            )}
          </section>
        )}

        {tab === "memory" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
            <section className="feature-card">
              <div className="feature-heading">
                <div><p className="eyebrow">REUSABLE ANSWERS</p><h2>Saved Q&amp;A Memory</h2></div>
                <input type="text" className="li-filter-input" value={qaSearch} onChange={(e) => setQaSearch(e.target.value)} placeholder="Search saved Q&A..." />
              </div>
              <form
                className="wd-inline-save"
                style={{ marginBottom: 12, flexWrap: "wrap" }}
                onSubmit={(e) => {
                  e.preventDefault();
                  void saveAnswerToMemory(newQa.question, newQa.answer, newQa.field_type, newQa.role).then(() => setNewQa({ question: "", answer: "", role: "*", field_type: "text" }));
                }}
              >
                <input type="text" placeholder="Question (e.g. What is your notice period?)" value={newQa.question} onChange={(e) => setNewQa({ ...newQa, question: e.target.value })} required />
                <input type="text" placeholder="Answer to reuse automatically" value={newQa.answer} onChange={(e) => setNewQa({ ...newQa, answer: e.target.value })} required />
                <button type="submit" className="primary-button">Add Q&amp;A</button>
              </form>

              {filteredQa.length === 0 ? (
                <div className="jobs-empty"><strong>No saved Q&amp;A entries yet</strong><span>Whenever Workday asks an unknown question, save it here once and it will auto-fill next time.</span></div>
              ) : (
                <div className="li-clean-table-wrap">
                  <table className="li-clean-table">
                    <thead><tr><th>Question</th><th>Saved Answer</th><th>Used</th><th></th></tr></thead>
                    <tbody>
                      {filteredQa.map((item) => (
                        <tr key={item.id}>
                          <td><strong>{item.question}</strong></td>
                          <td>{item.answer}</td>
                          <td><span className="li-run-stat">{item.times_used}×</span></td>
                          <td><button type="button" className="li-delete-btn" onClick={() => void handleDeleteQa(item.id)}>Delete</button></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            <section className="feature-card">
              <div className="feature-heading">
                <div><p className="eyebrow">APPLICATION AUDIT LOG</p><h2>Workday Applications History</h2></div>
              </div>
              {apps.length === 0 ? (
                <div className="jobs-empty"><strong>No Workday applications yet</strong><span>Start one from the Auto-Fill Runner tab or via any Workday link in Job Scanner.</span></div>
              ) : (
                <div className="li-clean-table-wrap">
                  <table className="li-clean-table">
                    <thead><tr><th>Job</th><th>Role</th><th>Status</th><th>Filled / Review / Unknown</th><th>Action</th></tr></thead>
                    <tbody>
                      {apps.map((a) => (
                        <tr key={a.app_id}>
                          <td><strong>{a.job_title || "Untitled"}</strong><div className="field-caption">{a.company || a.job_url}</div></td>
                          <td>{a.role}</td>
                          <td><span className={`li-badge-${a.status === "submitted" ? "found" : a.status === "ready_review" ? "contacted" : "skip"}`}>{a.status}</span></td>
                          <td>{a.filled_count} / {a.review_count} / {a.unknown_count}</td>
                          <td>
                            <div className="li-banner-actions">
                              <button type="button" className="add-lead-button" onClick={() => void handleLoadApp(a.app_id)}>Open</button>
                              <button type="button" className="li-delete-btn" onClick={() => void handleDeleteApp(a.app_id)}>Delete</button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </div>
        )}
      </div>
    </main>
  );
}
