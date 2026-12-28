"use client";

import Link from "next/link";
import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import WorkspaceNav from "@/app/components/workspace-nav";
import { loadRecipients, saveRecipients } from "@/lib/outreach";

type RunStatus = "idle" | "running" | "paused_login" | "completed" | "stopped" | "error";
type LogLevel = "info" | "success" | "warn" | "error" | "skip" | "auth";
type ContactSubFilter = "any" | "email" | "phone";

type ContactResult = {
  name: string;
  headline: string;
  location: string;
  linkedin_url: string;
  email: string | null;
  phone: string | null;
  website: string | null;
  twitter: string | null;
  has_contact_info: boolean;
  status: "found" | "skipped" | "error";
  error_message: string | null;
  checked_at: string;
};

type LogEntry = {
  level: LogLevel;
  message: string;
  timestamp: string;
};

type RunSummary = {
  job_id: string;
  query: string;
  max_profiles: number;
  min_delay: number;
  max_delay: number;
  status: Exclude<RunStatus, "idle">;
  checked_count: number;
  found_count: number;
  total_collected: number;
  started_at: string;
  finished_at: string | null;
  error_message: string | null;
};

type RunDetail = RunSummary & {
  results: ContactResult[];
  logs: LogEntry[];
};

type SessionStatus = {
  reachable: boolean;
  session_exists: boolean;
  logged_in: boolean;
  status: "connected" | "not_logged_in" | "unknown" | "offline";
  session_dir: string;
  browser_open: boolean;
  last_checked: string | null;
  message: string;
  scraper_url?: string;
};

const EXAMPLE_QUERIES = [
  "Swiggy Talent Acquisition",
  "Razorpay Engineering Manager",
  "Zepto Product Manager",
];

function formatTime(iso: string) {
  try {
    return new Date(iso).toLocaleTimeString([], {
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return "--:--:--";
  }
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

function linkedInSlug(url: string) {
  const m = url.match(/\/in\/([^/?#]+)/);
  return m ? `/in/${m[1]}` : url;
}

export default function LinkedInContactsPage() {
  const [session, setSession] = useState<SessionStatus | null>(null);
  const [openingLogin, setOpeningLogin] = useState(false);

  const [query, setQuery] = useState("");
  const [maxProfilesInput, setMaxProfilesInput] = useState(15);
  const [minDelay, setMinDelay] = useState(5);
  const [maxDelay, setMaxDelay] = useState(10);
  const [formError, setFormError] = useState("");

  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [viewingJobId, setViewingJobId] = useState<string | null>(null);
  const [viewingQuery, setViewingQuery] = useState("");
  const [jobStatus, setJobStatus] = useState<RunStatus>("idle");
  const [phase, setPhase] = useState("");
  const [checkedCount, setCheckedCount] = useState(0);
  const [foundCount, setFoundCount] = useState(0);
  const [totalCollected, setTotalCollected] = useState(0);
  const [runMaxProfiles, setRunMaxProfiles] = useState(15);
  const [loginReason, setLoginReason] = useState("");

  const [isStarting, setIsStarting] = useState(false);
  const [isStopping, setIsStopping] = useState(false);
  const [isResuming, setIsResuming] = useState(false);

  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [logsExpanded, setLogsExpanded] = useState(true);
  const [results, setResults] = useState<ContactResult[]>([]);

  const [onlyWithContact, setOnlyWithContact] = useState(true);
  const [subFilter, setSubFilter] = useState<ContactSubFilter>("any");
  const [tableFilter, setTableFilter] = useState("");
  const [copiedKey, setCopiedKey] = useState("");

  const [notice, setNotice] = useState<{ type: "success" | "error"; text: string } | null>(null);
  const [recipientSet, setRecipientSet] = useState<Set<string>>(new Set());
  const [contactedSet, setContactedSet] = useState<Set<string>>(new Set());
  const [addedToOutreachCount, setAddedToOutreachCount] = useState(0);

  const eventSourceRef = useRef<EventSource | null>(null);
  const logBoxRef = useRef<HTMLDivElement | null>(null);
  const checkedEmailsRef = useRef<Set<string>>(new Set());

  const showNotice = useCallback((text: string, type: "success" | "error" = "success") => {
    setNotice({ type, text });
  }, []);

  const syncRecipientSet = useCallback(() => {
    const existing = loadRecipients();
    setRecipientSet(new Set(existing.map((e) => e.toLowerCase())));
  }, []);

  const checkContactedEmails = useCallback(async (emails: string[]) => {
    const unchecked = emails
      .map((e) => e.trim().toLowerCase())
      .filter((e) => e && !checkedEmailsRef.current.has(e));
    if (unchecked.length === 0) return;
    unchecked.forEach((e) => checkedEmailsRef.current.add(e));

    try {
      const res = await fetch("/api/linkedin/check-contacted", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ emails: unchecked }),
      });
      if (!res.ok) return;
      const data = (await res.json()) as { contacted?: string[] };
      if (Array.isArray(data.contacted) && data.contacted.length > 0) {
        setContactedSet((prev) => {
          const next = new Set(prev);
          data.contacted?.forEach((e) => next.add(e.toLowerCase()));
          return next;
        });
      }
    } catch {
      // Optional check; ignore errors
    }
  }, []);

  const refreshSession = useCallback(async () => {
    try {
      const res = await fetch("/api/linkedin/session", { cache: "no-store" });
      const data = (await res.json()) as SessionStatus;
      setSession(data);
    } catch {
      setSession({
        reachable: false,
        session_exists: false,
        logged_in: false,
        status: "offline",
        session_dir: "",
        browser_open: false,
        last_checked: null,
        message: "Could not reach /api/linkedin/session.",
      });
    }
  }, []);

  const refreshRuns = useCallback(async () => {
    try {
      const res = await fetch("/api/linkedin/runs", { cache: "no-store" });
      if (!res.ok) return;
      const list = (await res.json()) as RunSummary[];
      if (Array.isArray(list)) setRuns(list);
    } catch {
      // scraper may be offline
    }
  }, []);

  const closeStream = useCallback(() => {
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }
  }, []);

  const attachStream = useCallback(
    (jobId: string) => {
      closeStream();
      const es = new EventSource(`/api/linkedin/scrape/stream/${encodeURIComponent(jobId)}`);
      eventSourceRef.current = es;

      es.addEventListener("log", (event) => {
        try {
          const entry = JSON.parse((event as MessageEvent).data) as LogEntry;
          setLogs((prev) => [...prev, entry]);
        } catch {
          // ignore
        }
      });

      es.addEventListener("progress", (event) => {
        try {
          const p = JSON.parse((event as MessageEvent).data) as {
            checked_count: number;
            found_count: number;
            total_collected: number;
            max_profiles: number;
            phase: string;
            status: Exclude<RunStatus, "idle">;
          };
          setCheckedCount(p.checked_count);
          setFoundCount(p.found_count);
          setTotalCollected(p.total_collected);
          setRunMaxProfiles(p.max_profiles);
          setPhase(p.phase);
          if (p.status) setJobStatus(p.status);
        } catch {
          // ignore
        }
      });

      es.addEventListener("result", (event) => {
        try {
          const item = JSON.parse((event as MessageEvent).data) as ContactResult;
          setResults((prev) => {
            const idx = prev.findIndex((r) => r.linkedin_url === item.linkedin_url);
            if (idx >= 0) {
              const next = [...prev];
              next[idx] = item;
              return next;
            }
            return [...prev, item];
          });
          if (item.email) {
            void checkContactedEmails([item.email]);
          }
        } catch {
          // ignore
        }
      });

      es.addEventListener("login_required", (event) => {
        try {
          const payload = JSON.parse((event as MessageEvent).data) as { reason?: string };
          setJobStatus("paused_login");
          setLoginReason(payload.reason || "LinkedIn login or verification required.");
          showNotice("LinkedIn login required — sign in inside the Chromium window, then resume.", "error");
          void refreshSession();
        } catch {
          // ignore
        }
      });

      es.addEventListener("done", (event) => {
        try {
          const d = JSON.parse((event as MessageEvent).data) as {
            status: Exclude<RunStatus, "idle">;
            checked_count?: number;
            found_count?: number;
            total_collected?: number;
            message?: string;
          };
          setJobStatus(d.status);
          if (typeof d.checked_count === "number") setCheckedCount(d.checked_count);
          if (typeof d.found_count === "number") setFoundCount(d.found_count);
          if (typeof d.total_collected === "number") setTotalCollected(d.total_collected);
          setLoginReason("");
          setIsStopping(false);
          setActiveJobId(null);
          showNotice(d.message || `Run finished (${d.status}).`, d.status === "error" ? "error" : "success");
          void refreshRuns();
          void refreshSession();
        } catch {
          // ignore
        } finally {
          es.close();
          if (eventSourceRef.current === es) {
            eventSourceRef.current = null;
          }
        }
      });
    },
    [checkContactedEmails, closeStream, refreshRuns, refreshSession, showNotice],
  );

  useEffect(() => {
    syncRecipientSet();
    void refreshSession();
    void refreshRuns();
    return () => closeStream();
  }, [closeStream, refreshRuns, refreshSession, syncRecipientSet]);

  useEffect(() => {
    if (!session?.browser_open && jobStatus !== "paused_login") return;
    const timer = window.setInterval(() => {
      void refreshSession();
    }, 3000);
    return () => window.clearInterval(timer);
  }, [jobStatus, refreshSession, session?.browser_open]);

  useEffect(() => {
    if (logsExpanded && logBoxRef.current) {
      logBoxRef.current.scrollTop = logBoxRef.current.scrollHeight;
    }
  }, [logs, logsExpanded]);

  async function handleOpenLogin() {
    setOpeningLogin(true);
    setNotice(null);
    try {
      const res = await fetch("/api/linkedin/login", { method: "POST" });
      const data = (await res.json()) as {
        status?: SessionStatus;
        message?: string;
        error?: string;
        detail?: string;
      };
      if (!res.ok) throw new Error(data.error || data.detail || "Could not open LinkedIn browser.");
      if (data.status) setSession({ ...data.status, reachable: true });
      showNotice(data.message || "LinkedIn browser opened. Sign in manually once.", "success");
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "Could not open LinkedIn browser.", "error");
      void refreshSession();
    } finally {
      setOpeningLogin(false);
    }
  }

  async function handleStart(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = query.trim();
    if (!trimmed) {
      setFormError("Enter a LinkedIn People search keyword.");
      return;
    }
    if (Number.isNaN(maxProfilesInput) || maxProfilesInput < 1 || maxProfilesInput > 200) {
      setFormError("Max profiles must be between 1 and 200.");
      return;
    }
    if (Number.isNaN(minDelay) || minDelay < 1 || Number.isNaN(maxDelay) || maxDelay < minDelay) {
      setFormError("Ensure Min Delay >= 1s and Max Delay >= Min Delay.");
      return;
    }

    setFormError("");
    setNotice(null);
    setIsStarting(true);
    setIsStopping(false);
    setLoginReason("");

    try {
      const res = await fetch("/api/linkedin/scrape/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          query: trimmed,
          max_profiles: Math.floor(maxProfilesInput),
          min_delay: minDelay,
          max_delay: maxDelay,
        }),
      });
      const data = (await res.json()) as {
        job_id?: string;
        query?: string;
        max_profiles?: number;
        error?: string;
        detail?: string;
      };
      if (!res.ok || !data.job_id) {
        throw new Error(data.error || data.detail || "Failed to start search.");
      }

      setActiveJobId(data.job_id);
      setViewingJobId(data.job_id);
      setViewingQuery(data.query || trimmed);
      setJobStatus("running");
      setPhase("searching");
      setCheckedCount(0);
      setFoundCount(0);
      setTotalCollected(0);
      setRunMaxProfiles(data.max_profiles || maxProfilesInput);
      setLogs([]);
      setResults([]);
      attachStream(data.job_id);
      void refreshRuns();
      showNotice(`Started searching LinkedIn for "${trimmed}".`, "success");
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "Failed to start scraping job.", "error");
    } finally {
      setIsStarting(false);
    }
  }

  async function handleStop() {
    if (!activeJobId) return;
    setIsStopping(true);
    try {
      const res = await fetch(`/api/linkedin/scrape/stop/${encodeURIComponent(activeJobId)}`, {
        method: "POST",
      });
      if (!res.ok) {
        const data = (await res.json()) as { detail?: string; error?: string };
        throw new Error(data.error || data.detail || "Failed to stop job.");
      }
      showNotice("Stop signal sent — keeping all contacts found so far.", "success");
    } catch (err) {
      setIsStopping(false);
      showNotice(err instanceof Error ? err.message : "Failed to stop job.", "error");
    }
  }

  async function handleResume() {
    if (!activeJobId) return;
    setIsResuming(true);
    try {
      const res = await fetch(`/api/linkedin/scrape/resume/${encodeURIComponent(activeJobId)}`, {
        method: "POST",
      });
      if (!res.ok) {
        const data = (await res.json()) as { detail?: string; error?: string };
        throw new Error(data.error || data.detail || "Failed to resume job.");
      }
      setJobStatus("running");
      setLoginReason("");
      showNotice("Resuming search...", "success");
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "Failed to resume job.", "error");
    } finally {
      setIsResuming(false);
    }
  }

  async function handleSelectRun(jobId: string) {
    if (activeJobId && jobId !== activeJobId) {
      showNotice("Stop the active job before loading a past run.", "error");
      return;
    }
    if (activeJobId === jobId) {
      setViewingJobId(jobId);
      return;
    }
    closeStream();
    try {
      const res = await fetch(`/api/linkedin/runs/${encodeURIComponent(jobId)}`, {
        cache: "no-store",
      });
      if (!res.ok) throw new Error("Could not load run details.");
      const detail = (await res.json()) as RunDetail;
      setViewingJobId(detail.job_id);
      setViewingQuery(detail.query);
      setJobStatus(detail.status);
      setPhase(detail.status);
      setCheckedCount(detail.checked_count);
      setFoundCount(detail.found_count);
      setTotalCollected(detail.total_collected);
      setRunMaxProfiles(detail.max_profiles);
      setLogs(detail.logs || []);
      setResults(detail.results || []);
      setLoginReason("");
      const emails = (detail.results || [])
        .map((r) => r.email)
        .filter((e): e is string => Boolean(e));
      if (emails.length > 0) void checkContactedEmails(emails);
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "Could not load run.", "error");
    }
  }

  async function handleDeleteRun(jobId: string) {
    try {
      const res = await fetch(`/api/linkedin/runs/${encodeURIComponent(jobId)}`, {
        method: "DELETE",
      });
      if (!res.ok) throw new Error("Could not delete run.");
      setRuns((prev) => prev.filter((r) => r.job_id !== jobId));
      if (viewingJobId === jobId) {
        setViewingJobId(null);
        setViewingQuery("");
        setJobStatus("idle");
        setCheckedCount(0);
        setFoundCount(0);
        setTotalCollected(0);
        setLogs([]);
        setResults([]);
      }
      showNotice("Deleted run from local history.", "success");
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "Failed to delete run.", "error");
    }
  }

  async function copyValue(key: string, value: string, label: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      showNotice(`Copied ${label}.`, "success");
      window.setTimeout(() => setCopiedKey((cur) => (cur === key ? "" : cur)), 1500);
    } catch {
      showNotice("Clipboard access denied.", "error");
    }
  }

  function addEmailsToOutreach(emails: string[], label: string) {
    const clean = Array.from(
      new Map(emails.map((e) => e.trim()).filter(Boolean).map((e) => [e.toLowerCase(), e])).values(),
    );
    if (clean.length === 0) {
      showNotice("No emails available to add.", "error");
      return;
    }
    const existing = loadRecipients();
    const known = new Set(existing.map((e) => e.toLowerCase()));
    const additions = clean.filter((e) => !known.has(e.toLowerCase()));
    if (additions.length === 0) {
      showNotice(`${label} already in Outreach recipients.`, "success");
      return;
    }
    const merged = [...existing, ...additions];
    saveRecipients(merged);
    setRecipientSet(new Set(merged.map((e) => e.toLowerCase())));
    setAddedToOutreachCount((prev) => prev + additions.length);
    showNotice(`Added ${additions.length} email${additions.length === 1 ? "" : "s"} to Outreach recipients.`, "success");
  }

  const stats = useMemo(() => {
    const withContact = results.filter((r) => r.has_contact_info).length;
    const withEmail = results.filter((r) => Boolean(r.email)).length;
    const withPhone = results.filter((r) => Boolean(r.phone)).length;
    return {
      total: results.length,
      withContact,
      skipped: results.length - withContact,
      withEmail,
      withPhone,
    };
  }, [results]);

  const filteredResults = useMemo(() => {
    const q = tableFilter.trim().toLowerCase();
    return results.filter((r) => {
      if (onlyWithContact && !r.has_contact_info) return false;
      if (subFilter === "email" && !r.email) return false;
      if (subFilter === "phone" && !r.phone) return false;
      if (!q) return true;
      return [r.name, r.headline, r.location, r.email, r.phone, r.website, r.twitter, r.linkedin_url]
        .filter(Boolean)
        .some((v) => String(v).toLowerCase().includes(q));
    });
  }, [onlyWithContact, results, subFilter, tableFilter]);

  const newEmailsInView = useMemo(
    () =>
      filteredResults
        .map((r) => r.email)
        .filter((e): e is string => Boolean(e))
        .filter((e) => !contactedSet.has(e.toLowerCase())),
    [contactedSet, filteredResults],
  );

  const isActive = activeJobId !== null && (jobStatus === "running" || jobStatus === "paused_login");
  const denom = totalCollected > 0 ? Math.max(totalCollected, checkedCount, 1) : Math.max(runMaxProfiles, 1);
  const progressPct =
    jobStatus === "idle"
      ? 0
      : Math.min(100, Math.round((checkedCount / denom) * 100));

  const sessionDotClass = !session?.reachable
    ? "is-offline"
    : session.logged_in
      ? "is-connected"
      : "is-warning";
  const sessionLabel = !session
    ? "Checking scraper..."
    : !session.reachable
      ? "Scraper Offline"
      : session.logged_in
        ? "LinkedIn Connected"
        : session.status === "unknown"
          ? "Session Found"
          : "Not Logged In";

  return (
    <main className="app-shell">
      <div className="background-glow background-glow-one" aria-hidden="true" />
      <div className="background-glow background-glow-two" aria-hidden="true" />
      <div className="workspace">
        <header className="topbar">
          <Link className="brand-lockup" href="/" aria-label="Smart Gmail Sender home">
            <span className="brand-mark" aria-hidden="true">M</span>
            <span className="brand-copy">
              <strong>Smart Mail</strong>
              <span>GMAIL WORKSPACE</span>
            </span>
          </Link>
          <WorkspaceNav />
        </header>

        <section className="feature-hero">
          <div className="li-hero-row">
            <div>
              <p className="eyebrow"><span className="eyebrow-mark" /> LINKEDIN FINDER</p>
              <h1>Find public contacts<br /><span>send directly via Gmail.</span></h1>
              <p>
                Search LinkedIn People using your local persistent browser session, inspect public Contact Info modals, and add verified emails straight into your Outreach composer.
              </p>
            </div>
            <div className="li-hero-actions">
              <span className="li-session-pill">
                <span className={`li-session-dot ${sessionDotClass}`} />
                {sessionLabel}
              </span>
              <button
                type="button"
                className="li-hero-button"
                onClick={() => {
                  void refreshSession();
                  void refreshRuns();
                }}
              >
                Refresh
              </button>
              <button
                type="button"
                className="li-hero-button"
                onClick={() => void handleOpenLogin()}
                disabled={openingLogin || session?.reachable === false}
              >
                {openingLogin ? "Opening..." : "Open LinkedIn Login"}
              </button>
            </div>
          </div>
          <div className="manual-source-note">
            Runs strictly through your local Python Playwright backend (<code>backend/main.py</code>) on your own IP and browser session. Keep runs modest (&le; 40 profiles) with randomized delays.
          </div>
        </section>

        {/* Offline warning */}
        {session && !session.reachable && (
          <div className="li-banner li-banner-offline" role="alert">
            <div>
              <strong>Local LinkedIn scraper backend is offline</strong>
              Start it in a separate terminal inside <code>Gmail_Email_Sender</code>:
              <br />
              <code>cd backend; .\.venv\Scripts\python.exe main.py</code>
            </div>
            <div className="li-banner-actions">
              <button
                type="button"
                className="export-button"
                onClick={() => {
                  void refreshSession();
                  void refreshRuns();
                }}
              >
                Check again
              </button>
            </div>
          </div>
        )}

        {/* LOGIN_REQUIRED pause banner */}
        {jobStatus === "paused_login" && (
          <div className="li-banner li-banner-warning" role="alert">
            <div>
              <strong>LOGIN_REQUIRED — Action needed in browser</strong>
              {loginReason || "LinkedIn requested login or a security checkpoint."} Complete it in the opened Chromium window, then click Resume.
            </div>
            <div className="li-banner-actions">
              <button type="button" className="export-button" onClick={() => void handleOpenLogin()}>
                Focus Browser
              </button>
              <button
                type="button"
                className="primary-button"
                disabled={isResuming}
                onClick={() => void handleResume()}
              >
                {isResuming ? "Resuming..." : "I've Logged In — Resume"}
              </button>
            </div>
          </div>
        )}

        {notice && (
          <p className={`notice ${notice.type}`} style={{ marginTop: 16 }} role="status">
            <span className="notice-icon">{notice.type === "success" ? "✓" : "!"}</span>
            <span>{notice.text}</span>
          </p>
        )}

        {/* Search Controls + Run History */}
        <section className="li-top-grid">
          <form className="feature-card" onSubmit={handleStart}>
            <div className="feature-heading">
              <div>
                <p className="eyebrow">SEARCH CONTROL</p>
                <h2>Search LinkedIn People</h2>
              </div>
              {addedToOutreachCount > 0 && (
                <Link className="li-outreach-link" href="/">
                  Go to Outreach ({addedToOutreachCount} added) &rarr;
                </Link>
              )}
            </div>

            <label className="form-field" htmlFor="li-query">
              <span className="field-heading">
                <span>Search keyword</span>
                <span className="field-caption">Company + role</span>
              </span>
              <input
                id="li-query"
                type="text"
                value={query}
                disabled={isActive}
                onChange={(e) => {
                  setQuery(e.target.value);
                  if (formError) setFormError("");
                }}
                placeholder="e.g., Swiggy Talent Acquisition"
              />
            </label>

            <div className="li-sample-chips">
              <span>Try:</span>
              {EXAMPLE_QUERIES.map((sample) => (
                <button
                  key={sample}
                  type="button"
                  disabled={isActive}
                  onClick={() => {
                    setQuery(sample);
                    setFormError("");
                  }}
                >
                  {sample}
                </button>
              ))}
            </div>

            <div className="li-search-grid">
              <label className="form-field" htmlFor="li-max">
                <span className="field-heading"><span>Max profiles</span></span>
                <input
                  id="li-max"
                  type="number"
                  min={1}
                  max={200}
                  disabled={isActive}
                  value={maxProfilesInput}
                  onChange={(e) => setMaxProfilesInput(Number(e.target.value))}
                />
              </label>
              <label className="form-field" htmlFor="li-min-delay">
                <span className="field-heading"><span>Min delay (s)</span></span>
                <input
                  id="li-min-delay"
                  type="number"
                  min={1}
                  max={120}
                  step={0.5}
                  disabled={isActive}
                  value={minDelay}
                  onChange={(e) => setMinDelay(Number(e.target.value))}
                />
              </label>
              <label className="form-field" htmlFor="li-max-delay">
                <span className="field-heading"><span>Max delay (s)</span></span>
                <input
                  id="li-max-delay"
                  type="number"
                  min={1}
                  max={120}
                  step={0.5}
                  disabled={isActive}
                  value={maxDelay}
                  onChange={(e) => setMaxDelay(Number(e.target.value))}
                />
              </label>
            </div>

            {maxProfilesInput > 40 && (
              <p className="li-safety-warning">
                <strong>Account safety warning:</strong> Checking more than 40 profiles in one run increases the chance of LinkedIn rate limits or temporary restrictions.
              </p>
            )}

            {formError && <p className="ai-inline-error" style={{ marginTop: 10 }}>{formError}</p>}

            <div className="li-form-footer">
              <span className="recipient-summary">
                Randomized delay: {minDelay}s–{maxDelay}s per profile
              </span>
              <div className="li-banner-actions">
                {isActive && (
                  <button
                    type="button"
                    className="li-stop-button"
                    disabled={isStopping}
                    onClick={() => void handleStop()}
                  >
                    {isStopping ? "Stopping..." : "Stop"}
                  </button>
                )}
                <button
                  type="submit"
                  className="primary-button"
                  disabled={isActive || isStarting || session?.reachable === false}
                >
                  {isStarting ? "Starting..." : "Start Search"}
                </button>
              </div>
            </div>
          </form>

          <section className="feature-card">
            <div className="feature-heading">
              <div>
                <p className="eyebrow">LOCAL SQLITE</p>
                <h2>Run History</h2>
              </div>
              <span className="feature-count">{runs.length} runs</span>
            </div>

            {runs.length === 0 ? (
              <div className="jobs-empty" style={{ minHeight: 190 }}>
                <strong>No saved runs yet</strong>
                <span>Completed searches appear here for viewing or re-export.</span>
              </div>
            ) : (
              <div className="li-history-list">
                {runs.map((run) => (
                  <div
                    key={run.job_id}
                    className={`li-history-item ${viewingJobId === run.job_id ? "is-selected" : ""}`}
                    onClick={() => void handleSelectRun(run.job_id)}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        void handleSelectRun(run.job_id);
                      }
                    }}
                  >
                    <div className="li-history-top">
                      <div className="li-history-query">
                        <span
                          className={`li-session-dot ${
                            run.status === "completed"
                              ? "is-connected"
                              : run.status === "paused_login"
                                ? "is-warning"
                                : "is-offline"
                          }`}
                        />
                        <span>{run.query}</span>
                      </div>
                    </div>
                    <div className="li-history-meta">
                      <span>{formatRunDate(run.started_at)}</span>
                      <span>
                        <strong>{run.found_count}</strong>/{run.checked_count} found
                      </span>
                    </div>
                    <div className="li-history-actions" onClick={(e) => e.stopPropagation()}>
                      <div>
                        <a href={`/api/linkedin/runs/${encodeURIComponent(run.job_id)}/export?format=csv&only_contact=true`}>
                          CSV
                        </a>
                        <a href={`/api/linkedin/runs/${encodeURIComponent(run.job_id)}/export?format=json&only_contact=true`}>
                          JSON
                        </a>
                      </div>
                      {activeJobId !== run.job_id && (
                        <button
                          type="button"
                          className="li-delete-btn"
                          onClick={() => void handleDeleteRun(run.job_id)}
                        >
                          Delete
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </section>

        {/* Progress & Collapsible Logs */}
        <section className="feature-card li-progress-card">
          <div className="li-progress-head">
            <div className="li-progress-row">
              <div className="li-filter-group">
                <span className={`li-status-badge ${jobStatus}`}>
                  {jobStatus === "paused_login"
                    ? "Paused — Login Required"
                    : jobStatus === "idle"
                      ? "Ready"
                      : jobStatus}
                </span>
                {viewingQuery && (
                  <span className="field-caption" style={{ color: "#4a5b74", fontWeight: 650 }}>
                    &ldquo;{viewingQuery}&rdquo;
                    {phase === "searching" && jobStatus === "running"
                      ? ` — collecting (${totalCollected}/${runMaxProfiles})`
                      : ""}
                  </span>
                )}
              </div>
              <span className="field-caption" style={{ color: "#4a5b74", fontWeight: 650 }}>
                Checked {checkedCount} / {totalCollected > 0 ? totalCollected : runMaxProfiles} profiles &bull; {foundCount} Public Contacts Found
              </span>
            </div>

            <div className="li-progress-track">
              <div
                className={`li-progress-fill ${jobStatus}`}
                style={{ width: `${progressPct}%` }}
              />
            </div>

            <div className="li-log-bar">
              <button
                type="button"
                className="li-log-toggle"
                onClick={() => setLogsExpanded((v) => !v)}
              >
                {logsExpanded ? "▾" : "▸"} Live Activity Logs ({logs.length})
              </button>
              {logs.length > 0 && logsExpanded && (
                <div className="li-banner-actions">
                  <button
                    type="button"
                    className="add-lead-button"
                    onClick={() =>
                      void copyValue(
                        "logs",
                        logs.map((l) => `[${formatTime(l.timestamp)}] ${l.message}`).join("\n"),
                        "logs",
                      )
                    }
                  >
                    {copiedKey === "logs" ? "Copied" : "Copy logs"}
                  </button>
                  {!isActive && (
                    <button
                      type="button"
                      className="clear-cache-button"
                      style={{ minHeight: 26 }}
                      onClick={() => setLogs([])}
                    >
                      Clear
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>

          {logsExpanded && (
            <div ref={logBoxRef} className="li-log-console">
              {logs.length === 0 ? (
                <div style={{ color: "#64748b" }}>
                  Waiting to start. Enter a keyword above and click &ldquo;Start Search&rdquo;.
                </div>
              ) : (
                logs.map((entry, idx) => (
                  <div className="li-log-line" key={`${entry.timestamp}-${idx}`}>
                    <span className="li-log-time">{formatTime(entry.timestamp)}</span>
                    <span className={`li-log-msg ${entry.level}`}>{entry.message}</span>
                  </div>
                ))
              )}
            </div>
          )}
        </section>

        {/* Extracted Profiles Table */}
        <section className="feature-card li-results-card">
          <div className="feature-heading">
            <div>
              <p className="eyebrow">EXTRACTED CONTACTS</p>
              <h2>Public contact results</h2>
            </div>
            <div className="li-banner-actions">
              <button
                type="button"
                className="add-all-button"
                disabled={newEmailsInView.length === 0}
                onClick={() => addEmailsToOutreach(newEmailsInView, "All uncontacted emails")}
              >
                Add {newEmailsInView.length} to Outreach
              </button>
              <button
                type="button"
                className="add-all-button"
                disabled={stats.withEmail === 0}
                onClick={() =>
                  void copyValue(
                    "all-emails",
                    Array.from(
                      new Set(
                        filteredResults
                          .map((r) => r.email)
                          .filter((e): e is string => Boolean(e)),
                      ),
                    ).join(", "),
                    "emails",
                  )
                }
              >
                {copiedKey === "all-emails" ? "Copied!" : `Copy all emails (${stats.withEmail})`}
              </button>
              <a
                className="export-button"
                style={{ display: "inline-flex", alignItems: "center", minHeight: 31, textDecoration: "none", pointerEvents: !viewingJobId || results.length === 0 ? "none" : "auto", opacity: !viewingJobId || results.length === 0 ? 0.5 : 1 }}
                href={viewingJobId ? `/api/linkedin/runs/${encodeURIComponent(viewingJobId)}/export?format=csv&only_contact=${onlyWithContact}` : "#"}
              >
                Export CSV
              </a>
              <a
                className="export-button"
                style={{ display: "inline-flex", alignItems: "center", minHeight: 31, textDecoration: "none", pointerEvents: !viewingJobId || results.length === 0 ? "none" : "auto", opacity: !viewingJobId || results.length === 0 ? 0.5 : 1 }}
                href={viewingJobId ? `/api/linkedin/runs/${encodeURIComponent(viewingJobId)}/export?format=json&only_contact=${onlyWithContact}` : "#"}
              >
                Export JSON
              </a>
            </div>
          </div>

          <div className="li-results-toolbar">
            <div className="li-filter-group">
              <label className="hunter-dedupe-toggle" style={{ marginTop: 0 }}>
                <input
                  type="checkbox"
                  checked={onlyWithContact}
                  onChange={(e) => setOnlyWithContact(e.target.checked)}
                />
                <span>Only with Contact Info ({stats.withContact} found / {stats.total} checked)</span>
              </label>
              <div className="li-subtabs" role="tablist">
                <button
                  type="button"
                  className={subFilter === "any" ? "is-active" : ""}
                  onClick={() => setSubFilter("any")}
                >
                  All
                </button>
                <button
                  type="button"
                  className={subFilter === "email" ? "is-active" : ""}
                  onClick={() => setSubFilter("email")}
                >
                  Email ({stats.withEmail})
                </button>
                <button
                  type="button"
                  className={subFilter === "phone" ? "is-active" : ""}
                  onClick={() => setSubFilter("phone")}
                >
                  Phone ({stats.withPhone})
                </button>
              </div>
            </div>

            <input
              type="text"
              className="li-filter-input"
              value={tableFilter}
              onChange={(e) => setTableFilter(e.target.value)}
              placeholder="Filter name, role, email..."
            />
          </div>

          {filteredResults.length === 0 ? (
            <div className="jobs-empty">
              {results.length === 0 ? (
                <>
                  <strong>No profiles extracted yet</strong>
                  <span>Start a search above to inspect public LinkedIn contact info modals.</span>
                </>
              ) : onlyWithContact && stats.skipped > 0 && subFilter === "any" && !tableFilter ? (
                <>
                  <strong>No public contacts found yet ({stats.skipped} skipped)</strong>
                  <button
                    type="button"
                    className="add-lead-button"
                    onClick={() => setOnlyWithContact(false)}
                  >
                    Show {stats.skipped} skipped profile{stats.skipped === 1 ? "" : "s"}
                  </button>
                </>
              ) : (
                <span>No results match the active filter.</span>
              )}
            </div>
          ) : (
            <div className="hunter-table-wrap">
              <table className="hunter-table">
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Role / Headline</th>
                    <th>Location</th>
                    <th>Email</th>
                    <th>Phone</th>
                    <th>LinkedIn Profile</th>
                    <th>Outreach</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredResults.map((row) => {
                    const emailLow = row.email?.toLowerCase() ?? "";
                    const alreadyAdded = Boolean(emailLow && recipientSet.has(emailLow));
                    const alreadyContacted = Boolean(emailLow && contactedSet.has(emailLow));
                    return (
                      <tr
                        key={row.linkedin_url}
                        className={!row.has_contact_info ? "li-row-skipped" : ""}
                      >
                        <td>
                          <div>{row.name}</div>
                          {row.has_contact_info ? (
                            <span className="li-badge-found">Found</span>
                          ) : (
                            <span className="li-badge-skip">
                              {row.status === "error" ? "Error" : "No Public Contact"}
                            </span>
                          )}
                          {alreadyContacted && (
                            <span className="li-badge-contacted">Already contacted</span>
                          )}
                        </td>
                        <td className="li-headline-cell">{row.headline || "—"}</td>
                        <td>{row.location || "—"}</td>
                        <td>
                          {row.email ? (
                            <div className="li-contact-cell">
                              <span title={row.email}>{row.email}</span>
                              <button
                                type="button"
                                className="li-copy-btn"
                                onClick={() => void copyValue(`e:${row.linkedin_url}`, row.email!, row.email!)}
                              >
                                {copiedKey === `e:${row.linkedin_url}` ? "✓" : "Copy"}
                              </button>
                            </div>
                          ) : (
                            "—"
                          )}
                        </td>
                        <td>
                          {row.phone ? (
                            <div className="li-contact-cell">
                              <span>{row.phone}</span>
                              <button
                                type="button"
                                className="li-copy-btn"
                                onClick={() => void copyValue(`p:${row.linkedin_url}`, row.phone!, row.phone!)}
                              >
                                {copiedKey === `p:${row.linkedin_url}` ? "✓" : "Copy"}
                              </button>
                            </div>
                          ) : (
                            "—"
                          )}
                        </td>
                        <td>
                          <a href={row.linkedin_url} target="_blank" rel="noreferrer">
                            {linkedInSlug(row.linkedin_url)}
                          </a>
                          {row.website && (
                            <div style={{ marginTop: 3 }}>
                              <a href={row.website.split(",")[0].trim()} target="_blank" rel="noreferrer">
                                Website
                              </a>
                            </div>
                          )}
                        </td>
                        <td>
                          {row.email ? (
                            <button
                              type="button"
                              className="add-lead-button"
                              disabled={alreadyAdded}
                              onClick={() => addEmailsToOutreach([row.email!], row.email!)}
                            >
                              {alreadyAdded ? "Added" : "Add to recipients"}
                            </button>
                          ) : (
                            "—"
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <footer className="page-footer">
          <span>SMART MAIL</span>
          <span>Local LinkedIn Finder &bull; Public contact info only</span>
        </footer>
      </div>
    </main>
  );
}
