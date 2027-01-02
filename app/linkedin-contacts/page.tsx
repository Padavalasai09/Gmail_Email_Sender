"use client";

import Link from "next/link";
import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import WorkspaceNav from "@/app/components/workspace-nav";
import {
  JobScannerForm,
  JobScannerResults,
  type JobScanPayload,
  type MatchedJobResult,
} from "@/app/linkedin-contacts/job-scanner-panel";
import { loadRecipients, saveRecipients } from "@/lib/outreach";
import { isOwnerEmail } from "@/lib/owner-access";

type RunMode = "people" | "posts" | "jobs";
type RunStatus = "idle" | "running" | "paused_login" | "completed" | "stopped" | "error";
type LogLevel = "info" | "success" | "warn" | "error" | "skip" | "auth";
type ContactSubFilter = "any" | "email" | "phone";
type PostSubFilter = "any" | "email" | "apply" | "experience";
type DatePostedFilter = "past-24h" | "past-week" | "past-month" | "any";
type PostSortBy = "date_posted" | "relevance";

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

type HiringPostResult = {
  post_key: string;
  author_name: string;
  author_headline: string;
  author_url: string | null;
  post_url: string | null;
  posted_text: string;
  role_title: string | null;
  experience: string | null;
  email: string | null;
  emails: string[];
  apply_link: string | null;
  all_links: string[];
  is_hiring: boolean;
  post_text: string;
  has_contact_info: boolean;
  status: "found" | "skipped" | "error";
  checked_at: string;
  job_id?: string;
  source_query?: string;
  first_seen_at?: string;
  last_seen_at?: string;
  seen_count?: number;
};

const VISITED_LINKS_KEY = "smart-mail-visited-apply-links-v1";

function loadVisitedLinksLocal(): string[] {
  try {
    const raw = localStorage.getItem(VISITED_LINKS_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed)
      ? parsed.filter((u): u is string => typeof u === "string" && u.length > 0)
      : [];
  } catch {
    return [];
  }
}

function saveVisitedLinksLocal(urls: Set<string>) {
  try {
    localStorage.setItem(VISITED_LINKS_KEY, JSON.stringify(Array.from(urls)));
  } catch {
    // ignore storage quota errors
  }
}

type LogEntry = {
  level: LogLevel;
  message: string;
  timestamp: string;
};

type RunSummary = {
  job_id: string;
  mode?: RunMode;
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
  post_results?: HiringPostResult[];
  job_results?: MatchedJobResult[];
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

const EXAMPLE_POST_QUERIES = [
  "Data Engineer",
  "SDE-1",
  "AI ML Engineer",
  "Backend Engineer",
];

function shortUrlLabel(rawUrl: string) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.replace(/^www\./, "");
    const path = u.pathname && u.pathname !== "/" ? u.pathname.slice(0, 22) : "";
    return `${host}${path}${u.pathname.length > 22 ? "…" : ""}`;
  } catch {
    return rawUrl.slice(0, 28);
  }
}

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
  const [ownerState, setOwnerState] = useState<"checking" | "owner" | "denied">("checking");
  const [session, setSession] = useState<SessionStatus | null>(null);
  const [openingLogin, setOpeningLogin] = useState(false);

  const [searchMode, setSearchMode] = useState<RunMode>("people");
  const [viewingMode, setViewingMode] = useState<RunMode>("people");

  const [query, setQuery] = useState("");
  const [maxProfilesInput, setMaxProfilesInput] = useState(15);
  const [minDelay, setMinDelay] = useState(5);
  const [maxDelay, setMaxDelay] = useState(10);
  const [formError, setFormError] = useState("");

  // Hiring Posts search inputs
  const [postQuery, setPostQuery] = useState("");
  const [maxPostsInput, setMaxPostsInput] = useState(20);
  const [datePosted, setDatePosted] = useState<DatePostedFilter>("past-week");
  const [postSortBy, setPostSortBy] = useState<PostSortBy>("date_posted");
  const [includeHiringKeyword, setIncludeHiringKeyword] = useState(true);
  const [onlyHiringPosts, setOnlyHiringPosts] = useState(true);
  const [postMinDelay, setPostMinDelay] = useState(3);
  const [postMaxDelay, setPostMaxDelay] = useState(6);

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
  const [postResults, setPostResults] = useState<HiringPostResult[]>([]);
  const [jobResults, setJobResults] = useState<MatchedJobResult[]>([]);
  const [jobViewSource, setJobViewSource] = useState<"current" | "saved">("current");
  const [savedJobs, setSavedJobs] = useState<MatchedJobResult[]>([]);
  const [loadingSavedJobs, setLoadingSavedJobs] = useState(false);

  const [onlyWithContact, setOnlyWithContact] = useState(true);
  const [subFilter, setSubFilter] = useState<ContactSubFilter>("any");
  const [onlyPostWithContact, setOnlyPostWithContact] = useState(false);
  const [postSubFilter, setPostSubFilter] = useState<PostSubFilter>("any");
  const [postViewSource, setPostViewSource] = useState<"current" | "saved">("current");
  const [savedPosts, setSavedPosts] = useState<HiringPostResult[]>([]);
  const [loadingSavedPosts, setLoadingSavedPosts] = useState(false);
  const [visitedLinks, setVisitedLinks] = useState<Set<string>>(new Set());
  const [collapsedRuns, setCollapsedRuns] = useState<Set<string>>(new Set());
  const [tableFilter, setTableFilter] = useState("");
  const [copiedKey, setCopiedKey] = useState("");

  const [notice, setNotice] = useState<{ type: "success" | "error"; text: string } | null>(null);
  const [recipientSet, setRecipientSet] = useState<Set<string>>(new Set());
  const [contactedSet, setContactedSet] = useState<Set<string>>(new Set());
  const [addedToOutreachCount, setAddedToOutreachCount] = useState(0);

  const eventSourceRef = useRef<EventSource | null>(null);
  const logBoxRef = useRef<HTMLDivElement | null>(null);
  const checkedEmailsRef = useRef<Set<string>>(new Set());
  const activeJobIdRef = useRef<string | null>(null);
  const attachStreamRef = useRef<((jobId: string) => void) | null>(null);

  useEffect(() => {
    activeJobIdRef.current = activeJobId;
  }, [activeJobId]);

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

  const refreshRuns = useCallback(async (recoverActive = false) => {
    try {
      const res = await fetch("/api/linkedin/runs", { cache: "no-store" });
      if (!res.ok) return;
      const list = (await res.json()) as RunSummary[];
      if (!Array.isArray(list)) return;
      setRuns(list);

      if (recoverActive && !activeJobIdRef.current) {
        const liveRun = list.find(
          (r) => r.status === "running" || r.status === "paused_login",
        );
        if (liveRun) {
          const liveMode: RunMode = liveRun.mode === "jobs" ? "jobs" : liveRun.mode === "posts" ? "posts" : "people";
          activeJobIdRef.current = liveRun.job_id;
          setActiveJobId(liveRun.job_id);
          setViewingJobId(liveRun.job_id);
          setViewingMode(liveMode);
          setSearchMode(liveMode);
          setViewingQuery(liveRun.query);
          setJobStatus(liveRun.status);
          setPhase(liveRun.status);
          setCheckedCount(liveRun.checked_count);
          setFoundCount(liveRun.found_count);
          setTotalCollected(liveRun.total_collected);
          setRunMaxProfiles(liveRun.max_profiles);
          setLogs([]);
          setResults([]);
          setPostResults([]);
          setJobResults([]);
          if (liveRun.status === "paused_login") {
            setLoginReason("LinkedIn login or verification required.");
          }
          attachStreamRef.current?.(liveRun.job_id);
        }
      }
    } catch {
      // scraper may be offline
    }
  }, []);

  const refreshSavedPosts = useCallback(async () => {
    setLoadingSavedPosts(true);
    try {
      const res = await fetch("/api/linkedin/posts/saved", { cache: "no-store" });
      if (!res.ok) return;
      const list = (await res.json()) as HiringPostResult[];
      if (Array.isArray(list)) {
        setSavedPosts(list);
        const emails = list.flatMap((p) => p.emails || (p.email ? [p.email] : []));
        if (emails.length > 0) void checkContactedEmails(emails);
      }
    } catch {
      // scraper may be offline
    } finally {
      setLoadingSavedPosts(false);
    }
  }, [checkContactedEmails]);

  const refreshSavedJobs = useCallback(async () => {
    setLoadingSavedJobs(true);
    try {
      const res = await fetch("/api/linkedin/jobs/saved", { cache: "no-store" });
      if (!res.ok) return;
      const list = (await res.json()) as MatchedJobResult[];
      if (Array.isArray(list)) {
        setSavedJobs(list);
        const emails = list.flatMap((j) => j.emails || []);
        if (emails.length > 0) void checkContactedEmails(emails);
      }
    } catch {
      // scraper may be offline
    } finally {
      setLoadingSavedJobs(false);
    }
  }, [checkContactedEmails]);

  const refreshVisitedLinks = useCallback(async () => {
    const localUrls = loadVisitedLinksLocal();
    try {
      const res = await fetch("/api/linkedin/posts/visited", { cache: "no-store" });
      if (res.ok) {
        const rows = (await res.json()) as Array<{ url?: string }>;
        const merged = new Set([
          ...localUrls,
          ...rows.map((r) => r.url).filter((u): u is string => Boolean(u)),
        ]);
        setVisitedLinks(merged);
        saveVisitedLinksLocal(merged);
        return;
      }
    } catch {
      // fall back to local cache if backend offline or older version
    }
    setVisitedLinks(new Set(localUrls));
  }, []);

  const markLinkVisited = useCallback((url: string, kind: "apply" | "post") => {
    if (!url) return;
    setVisitedLinks((prev) => {
      if (prev.has(url)) return prev;
      const next = new Set(prev);
      next.add(url);
      saveVisitedLinksLocal(next);
      return next;
    });
    void fetch("/api/linkedin/posts/visited", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url, kind }),
    }).catch(() => {
      // local state + localStorage already saved
    });
  }, []);

  const toggleRunCollapsed = useCallback((jobId: string) => {
    setCollapsedRuns((prev) => {
      const next = new Set(prev);
      if (next.has(jobId)) next.delete(jobId);
      else next.add(jobId);
      return next;
    });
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

      es.addEventListener("post_result", (event) => {
        try {
          const item = JSON.parse((event as MessageEvent).data) as HiringPostResult;
          setViewingMode("posts");
          setPostResults((prev) => {
            const idx = prev.findIndex((r) => r.post_key === item.post_key);
            if (idx >= 0) {
              const next = [...prev];
              next[idx] = item;
              return next;
            }
            return [...prev, item];
          });
          if (item.emails && item.emails.length > 0) {
            void checkContactedEmails(item.emails);
          }
        } catch {
          // ignore
        }
      });

      es.addEventListener("job_result", (event) => {
        try {
          const item = JSON.parse((event as MessageEvent).data) as MatchedJobResult;
          setViewingMode("jobs");
          setJobResults((prev) => {
            const idx = prev.findIndex((r) => r.job_key === item.job_key);
            if (idx >= 0) {
              const next = [...prev];
              next[idx] = item;
              return next;
            }
            return [...prev, item];
          });
          if (item.emails && item.emails.length > 0) {
            void checkContactedEmails(item.emails);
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
          activeJobIdRef.current = null;
          setActiveJobId(null);
          showNotice(d.message || `Run finished (${d.status}).`, d.status === "error" ? "error" : "success");
          void refreshRuns(false);
          void refreshSavedPosts();
          void refreshSavedJobs();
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
    [checkContactedEmails, closeStream, refreshRuns, refreshSavedJobs, refreshSavedPosts, refreshSession, showNotice],
  );

  useEffect(() => {
    attachStreamRef.current = attachStream;
  }, [attachStream]);

  useEffect(() => {
    let active = true;
    fetch("/api/status", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { connected?: boolean; email?: string } | null) => {
        if (!active) return;
        setOwnerState(d?.connected && isOwnerEmail(d.email) ? "owner" : "denied");
      })
      .catch(() => {
        if (active) setOwnerState("denied");
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (ownerState !== "owner") return;
    syncRecipientSet();
    void refreshSession();
    void refreshRuns(true);
    void refreshSavedPosts();
    void refreshSavedJobs();
    void refreshVisitedLinks();
    return () => closeStream();
  }, [closeStream, ownerState, refreshRuns, refreshSavedJobs, refreshSavedPosts, refreshSession, refreshVisitedLinks, syncRecipientSet]);

  useEffect(() => {
    if (ownerState !== "owner") return;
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

      activeJobIdRef.current = data.job_id;
      setActiveJobId(data.job_id);
      setViewingJobId(data.job_id);
      setViewingMode("people");
      setViewingQuery(data.query || trimmed);
      setJobStatus("running");
      setPhase("searching");
      setCheckedCount(0);
      setFoundCount(0);
      setTotalCollected(0);
      setRunMaxProfiles(data.max_profiles || maxProfilesInput);
      setLogs([]);
      setResults([]);
      setPostResults([]);
      attachStream(data.job_id);
      void refreshRuns(false);
      showNotice(`Started searching LinkedIn for "${trimmed}".`, "success");
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "Failed to start scraping job.", "error");
    } finally {
      setIsStarting(false);
    }
  }

  async function handleStartPosts(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = postQuery.trim();
    if (!trimmed) {
      setFormError("Enter a role title to search in LinkedIn posts.");
      return;
    }
    if (Number.isNaN(maxPostsInput) || maxPostsInput < 1 || maxPostsInput > 100) {
      setFormError("Max posts must be between 1 and 100.");
      return;
    }
    if (Number.isNaN(postMinDelay) || postMinDelay < 1 || Number.isNaN(postMaxDelay) || postMaxDelay < postMinDelay) {
      setFormError("Ensure Min Delay >= 1s and Max Delay >= Min Delay.");
      return;
    }

    setFormError("");
    setNotice(null);
    setIsStarting(true);
    setIsStopping(false);
    setLoginReason("");

    try {
      const res = await fetch("/api/linkedin/scrape/posts/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          query: trimmed,
          max_posts: Math.floor(maxPostsInput),
          date_posted: datePosted,
          sort_by: postSortBy,
          include_hiring_keyword: includeHiringKeyword,
          only_hiring: onlyHiringPosts,
          min_delay: postMinDelay,
          max_delay: postMaxDelay,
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
        throw new Error(data.error || data.detail || "Failed to start post search.");
      }

      activeJobIdRef.current = data.job_id;
      setActiveJobId(data.job_id);
      setViewingJobId(data.job_id);
      setViewingMode("posts");
      setPostViewSource("current");
      setViewingQuery(data.query || trimmed);
      setJobStatus("running");
      setPhase("scanning_posts");
      setCheckedCount(0);
      setFoundCount(0);
      setTotalCollected(0);
      setRunMaxProfiles(data.max_profiles || maxPostsInput);
      setLogs([]);
      setResults([]);
      setPostResults([]);
      setJobResults([]);
      attachStream(data.job_id);
      void refreshRuns(false);
      showNotice(`Started scanning LinkedIn hiring posts for "${trimmed}".`, "success");
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "Failed to start post search.", "error");
    } finally {
      setIsStarting(false);
    }
  }

  async function handleStartJobs(payload: JobScanPayload) {
    setFormError("");
    setNotice(null);
    setIsStarting(true);
    setIsStopping(false);
    setLoginReason("");

    try {
      const res = await fetch("/api/linkedin/scrape/jobs/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = (await res.json()) as {
        job_id?: string;
        query?: string;
        max_profiles?: number;
        error?: string;
        detail?: string;
      };
      if (!res.ok || !data.job_id) {
        throw new Error(data.error || data.detail || "Failed to start job scan.");
      }

      activeJobIdRef.current = data.job_id;
      setActiveJobId(data.job_id);
      setViewingJobId(data.job_id);
      setViewingMode("jobs");
      setJobViewSource("current");
      setViewingQuery(data.query || payload.query);
      setJobStatus("running");
      setPhase("searching_jobs");
      setCheckedCount(0);
      setFoundCount(0);
      setTotalCollected(0);
      setRunMaxProfiles(data.max_profiles || payload.max_jobs);
      setLogs([]);
      setResults([]);
      setPostResults([]);
      setJobResults([]);
      attachStream(data.job_id);
      void refreshRuns(false);
      showNotice(`Started LinkedIn Job Scanner for "${payload.query}".`, "success");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to start job scan.";
      setFormError(msg);
      showNotice(msg, "error");
    } finally {
      setIsStarting(false);
    }
  }

  async function handleStop(jobIdOverride?: string) {
    const targetJobId = jobIdOverride || activeJobId;
    if (!targetJobId) return;
    setIsStopping(true);
    try {
      const res = await fetch(`/api/linkedin/scrape/stop/${encodeURIComponent(targetJobId)}`, {
        method: "POST",
      });
      const data = (await res.json()) as { detail?: string; error?: string; status?: string };
      if (!res.ok) {
        throw new Error(data.error || data.detail || "Failed to stop job.");
      }
      if (data.status && data.status !== "stopping") {
        // Already finished on backend; sync UI state immediately.
        setIsStopping(false);
        activeJobIdRef.current = null;
        setActiveJobId(null);
        setJobStatus(
          data.status === "completed" || data.status === "stopped" || data.status === "error"
            ? data.status
            : "stopped",
        );
        setLoginReason("");
      }
      showNotice("Stop signal sent — keeping all contacts found so far.", "success");
      void refreshRuns(false);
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
      const runMode: RunMode = detail.mode === "jobs" ? "jobs" : detail.mode === "posts" ? "posts" : "people";
      setViewingJobId(detail.job_id);
      setViewingMode(runMode);
      setSearchMode(runMode);
      if (runMode === "posts") setPostViewSource("current");
      if (runMode === "jobs") setJobViewSource("current");
      setViewingQuery(detail.query);
      setJobStatus(detail.status);
      setPhase(detail.status);
      setCheckedCount(detail.checked_count);
      setFoundCount(detail.found_count);
      setTotalCollected(detail.total_collected);
      setRunMaxProfiles(detail.max_profiles);
      setLogs(detail.logs || []);
      setResults(detail.results || []);
      setPostResults(detail.post_results || []);
      setJobResults(detail.job_results || []);
      if (detail.status === "running" || detail.status === "paused_login") {
        activeJobIdRef.current = detail.job_id;
        setActiveJobId(detail.job_id);
        setLoginReason(detail.status === "paused_login" ? "LinkedIn login or verification required." : "");
        setLogs([]);
        setResults([]);
        setPostResults([]);
        setJobResults([]);
        attachStream(detail.job_id);
      } else {
        setLoginReason("");
        const emails = runMode === "jobs"
          ? (detail.job_results || []).flatMap((j) => j.emails || [])
          : runMode === "posts"
            ? (detail.post_results || []).flatMap((p) => p.emails || [])
            : (detail.results || [])
                .map((r) => r.email)
                .filter((e): e is string => Boolean(e));
        if (emails.length > 0) void checkContactedEmails(emails);
      }
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "Could not load run.", "error");
    }
  }

  async function handleDeleteRun(jobId: string) {
    try {
      const res = await fetch(`/api/linkedin/runs/${encodeURIComponent(jobId)}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { detail?: string; error?: string };
        throw new Error(data.error || data.detail || "Could not delete run.");
      }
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
        setPostResults([]);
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

  const activePostList = postViewSource === "saved" ? savedPosts : postResults;

  const postStats = useMemo(() => {
    const withContact = activePostList.filter((p) => p.has_contact_info).length;
    const withEmail = activePostList.filter((p) => (p.emails?.length ?? 0) > 0 || Boolean(p.email)).length;
    const withApply = activePostList.filter((p) => Boolean(p.apply_link)).length;
    const withExp = activePostList.filter((p) => Boolean(p.experience)).length;
    const uniqueEmailCount = new Set(
      activePostList.flatMap((p) => (p.emails || (p.email ? [p.email] : [])).map((e) => e.toLowerCase())),
    ).size;
    return {
      total: activePostList.length,
      withContact,
      withEmail,
      withApply,
      withExp,
      uniqueEmailCount,
    };
  }, [activePostList]);

  const filteredPostResults = useMemo(() => {
    const q = tableFilter.trim().toLowerCase();
    return activePostList.filter((p) => {
      const pEmails = p.emails && p.emails.length > 0 ? p.emails : p.email ? [p.email] : [];
      if (onlyPostWithContact && !p.has_contact_info) return false;
      if (postSubFilter === "email" && pEmails.length === 0) return false;
      if (postSubFilter === "apply" && !p.apply_link) return false;
      if (postSubFilter === "experience" && !p.experience) return false;
      if (!q) return true;
      return [
        p.experience,
        p.apply_link,
        p.post_url,
        p.source_query,
        ...pEmails,
      ]
        .filter(Boolean)
        .some((v) => String(v).toLowerCase().includes(q));
    });
  }, [activePostList, onlyPostWithContact, postSubFilter, tableFilter]);

  const groupedSavedRuns = useMemo(() => {
    if (postViewSource !== "saved") return [];
    const runMetaById = new Map(runs.map((r) => [r.job_id, r]));
    const groups = new Map<
      string,
      {
        jobId: string;
        query: string;
        startedAt: string;
        posts: HiringPostResult[];
      }
    >();

    for (const post of filteredPostResults) {
      const jobId = post.job_id || "unknown";
      const runMeta = runMetaById.get(jobId);
      const existing = groups.get(jobId);
      if (existing) {
        existing.posts.push(post);
      } else {
        groups.set(jobId, {
          jobId,
          query: runMeta?.query || post.source_query || "Hiring posts run",
          startedAt: runMeta?.started_at || post.last_seen_at || post.checked_at,
          posts: [post],
        });
      }
    }

    return Array.from(groups.values()).sort(
      (a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime(),
    );
  }, [filteredPostResults, postViewSource, runs]);

  const allPostEmailsInView = useMemo(
    () =>
      Array.from(
        new Map(
          filteredPostResults
            .flatMap((p) => p.emails || [])
            .map((e) => [e.toLowerCase(), e]),
        ).values(),
      ),
    [filteredPostResults],
  );

  const newPostEmailsInView = useMemo(
    () => allPostEmailsInView.filter((e) => !contactedSet.has(e.toLowerCase())),
    [allPostEmailsInView, contactedSet],
  );

  const isActive = activeJobId !== null && (jobStatus === "running" || jobStatus === "paused_login");
  const progressValue = viewingMode === "posts" || viewingMode === "jobs" ? totalCollected : checkedCount;
  const denom = viewingMode === "posts" || viewingMode === "jobs"
    ? Math.max(runMaxProfiles, totalCollected, 1)
    : totalCollected > 0
      ? Math.max(totalCollected, checkedCount, 1)
      : Math.max(runMaxProfiles, 1);
  const progressPct =
    jobStatus === "idle"
      ? 0
      : Math.min(100, Math.round((progressValue / denom) * 100));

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

  if (ownerState !== "owner") {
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
          <section
            style={{
              maxWidth: 540,
              margin: "64px auto",
              padding: "28px 32px",
              borderRadius: 18,
              background: "rgba(255,255,255,0.88)",
              border: "1px solid rgba(148,163,184,0.35)",
              textAlign: "center",
            }}
          >
            <h1 style={{ fontSize: 20, margin: "0 0 8px", color: "#0f172a" }}>
              {ownerState === "checking" ? "Checking access..." : "Private Owner Tool"}
            </h1>
            <p style={{ fontSize: 13.5, color: "#475569", margin: "0 0 18px" }}>
              {ownerState === "checking"
                ? "Verifying your signed-in Gmail account."
                : "LinkedIn Finder is visible only to the workspace owner. Sign in with the owner Gmail account to access this page."}
            </p>
            <Link
              href="/"
              style={{
                display: "inline-flex",
                alignItems: "center",
                height: 38,
                padding: "0 18px",
                borderRadius: 10,
                background: "linear-gradient(135deg,#4f46e5,#0284c7)",
                color: "#fff",
                fontWeight: 700,
                fontSize: 13,
                textDecoration: "none",
              }}
            >
              Back to Outreach
            </Link>
          </section>
        </div>
      </main>
    );
  }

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
                  void refreshRuns(true);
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
                  void refreshRuns(true);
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
                className="li-stop-button"
                disabled={isStopping}
                onClick={() => void handleStop(activeJobId || viewingJobId || undefined)}
              >
                {isStopping ? "Stopping..." : "Stop Run"}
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
          <div className="feature-card">
            <div className="feature-heading">
              <div>
                <p className="eyebrow">SEARCH CONTROL</p>
                <h2>
                  {searchMode === "jobs"
                    ? "Intelligent Job Scanner"
                    : searchMode === "posts"
                      ? "Search Hiring Posts"
                      : "Search LinkedIn People"}
                </h2>
              </div>
              {addedToOutreachCount > 0 && (
                <Link className="li-outreach-link" href="/">
                  Go to Outreach ({addedToOutreachCount} added) &rarr;
                </Link>
              )}
            </div>

            <div className="li-mode-tabs" role="tablist" aria-label="LinkedIn search mode">
              <button
                type="button"
                role="tab"
                aria-selected={searchMode === "people"}
                className={searchMode === "people" ? "is-active" : ""}
                onClick={() => {
                  setSearchMode("people");
                  if (!isActive) setViewingMode("people");
                  setFormError("");
                }}
              >
                People Search
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={searchMode === "posts"}
                className={searchMode === "posts" ? "is-active" : ""}
                onClick={() => {
                  setSearchMode("posts");
                  if (!isActive) {
                    setViewingMode("posts");
                    if (postResults.length === 0 && savedPosts.length > 0) {
                      setPostViewSource("saved");
                    }
                  }
                  setFormError("");
                }}
              >
                Hiring Posts
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={searchMode === "jobs"}
                className={searchMode === "jobs" ? "is-active" : ""}
                onClick={() => {
                  setSearchMode("jobs");
                  if (!isActive) {
                    setViewingMode("jobs");
                    if (jobResults.length === 0 && savedJobs.length > 0) {
                      setJobViewSource("saved");
                    }
                  }
                  setFormError("");
                }}
              >
                Job Scanner
              </button>
            </div>

            {searchMode === "jobs" ? (
              <JobScannerForm
                isActive={isActive}
                isStarting={isStarting}
                isStopping={isStopping}
                scraperOffline={session?.reachable === false}
                formError={formError}
                onClearError={() => setFormError("")}
                onStart={handleStartJobs}
                onStop={async () => { await handleStop(); }}
              />
            ) : (
            <form onSubmit={searchMode === "posts" ? handleStartPosts : handleStart}>

            {searchMode === "people" ? (
              <>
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
              </>
            ) : (
              <>
                <label className="form-field" htmlFor="li-post-query">
                  <span className="field-heading">
                    <span>Role / title</span>
                    <span className="field-caption">Extracts email, role, exp &amp; apply link</span>
                  </span>
                  <input
                    id="li-post-query"
                    type="text"
                    value={postQuery}
                    disabled={isActive}
                    onChange={(e) => {
                      setPostQuery(e.target.value);
                      if (formError) setFormError("");
                    }}
                    placeholder="e.g., Data Engineer, SDE-1, ML Engineer"
                  />
                </label>

                <div className="li-sample-chips">
                  <span>Try:</span>
                  {EXAMPLE_POST_QUERIES.map((sample) => (
                    <button
                      key={sample}
                      type="button"
                      disabled={isActive}
                      onClick={() => {
                        setPostQuery(sample);
                        setFormError("");
                      }}
                    >
                      {sample}
                    </button>
                  ))}
                </div>

                <div className="li-search-grid">
                  <label className="form-field" htmlFor="li-post-max">
                    <span className="field-heading"><span>Max posts</span></span>
                    <input
                      id="li-post-max"
                      type="number"
                      min={1}
                      max={100}
                      disabled={isActive}
                      value={maxPostsInput}
                      onChange={(e) => setMaxPostsInput(Number(e.target.value))}
                    />
                  </label>
                  <label className="form-field" htmlFor="li-post-date">
                    <span className="field-heading"><span>Date posted</span></span>
                    <select
                      id="li-post-date"
                      value={datePosted}
                      disabled={isActive}
                      onChange={(e) => setDatePosted(e.target.value as DatePostedFilter)}
                    >
                      <option value="past-24h">Past 24 hours</option>
                      <option value="past-week">Past week</option>
                      <option value="past-month">Past month</option>
                      <option value="any">Any time</option>
                    </select>
                  </label>
                  <label className="form-field" htmlFor="li-post-sort">
                    <span className="field-heading"><span>Sort by</span></span>
                    <select
                      id="li-post-sort"
                      value={postSortBy}
                      disabled={isActive}
                      onChange={(e) => setPostSortBy(e.target.value as PostSortBy)}
                    >
                      <option value="date_posted">Latest first</option>
                      <option value="relevance">Most relevant</option>
                    </select>
                  </label>
                </div>

                <div className="li-search-grid" style={{ marginTop: 10 }}>
                  <label className="form-field" htmlFor="li-post-min-delay">
                    <span className="field-heading"><span>Min delay (s)</span></span>
                    <input
                      id="li-post-min-delay"
                      type="number"
                      min={1}
                      max={60}
                      step={0.5}
                      disabled={isActive}
                      value={postMinDelay}
                      onChange={(e) => setPostMinDelay(Number(e.target.value))}
                    />
                  </label>
                  <label className="form-field" htmlFor="li-post-max-delay">
                    <span className="field-heading"><span>Max delay (s)</span></span>
                    <input
                      id="li-post-max-delay"
                      type="number"
                      min={1}
                      max={60}
                      step={0.5}
                      disabled={isActive}
                      value={postMaxDelay}
                      onChange={(e) => setPostMaxDelay(Number(e.target.value))}
                    />
                  </label>
                </div>

                <div className="li-post-options">
                  <label className="hunter-dedupe-toggle" style={{ marginTop: 0 }}>
                    <input
                      type="checkbox"
                      checked={includeHiringKeyword}
                      disabled={isActive}
                      onChange={(e) => setIncludeHiringKeyword(e.target.checked)}
                    />
                    <span>Append &ldquo;hiring&rdquo; to search query</span>
                  </label>
                  <label className="hunter-dedupe-toggle" style={{ marginTop: 0 }}>
                    <input
                      type="checkbox"
                      checked={onlyHiringPosts}
                      disabled={isActive}
                      onChange={(e) => setOnlyHiringPosts(e.target.checked)}
                    />
                    <span>Only keep hiring posts (skip job-seeker posts)</span>
                  </label>
                </div>

                {formError && <p className="ai-inline-error" style={{ marginTop: 10 }}>{formError}</p>}

                <div className="li-form-footer">
                  <span className="recipient-summary">
                    Expands &ldquo;…more&rdquo; to uncover hidden emails &amp; apply links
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
                      {isStarting ? "Starting..." : "Search Hiring Posts"}
                    </button>
                  </div>
                </div>
              </>
            )}
            </form>
            )}
          </div>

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
                      <span>
                        <span className={`li-mode-badge ${run.mode === "jobs" ? "is-jobs" : run.mode === "posts" ? "is-posts" : ""}`}>
                          {run.mode === "jobs" ? "Jobs" : run.mode === "posts" ? "Posts" : "People"}
                        </span>{" "}
                        {formatRunDate(run.started_at)}
                      </span>
                      <span>
                        <strong>{run.found_count}</strong>/{run.mode === "posts" || run.mode === "jobs" ? run.total_collected : run.checked_count} found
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
                      {run.status === "running" || run.status === "paused_login" ? (
                        <button
                          type="button"
                          className="li-delete-btn"
                          disabled={isStopping}
                          onClick={() => void handleStop(run.job_id)}
                        >
                          {isStopping ? "Stopping..." : "Stop"}
                        </button>
                      ) : activeJobId !== run.job_id ? (
                        <button
                          type="button"
                          className="li-delete-btn"
                          onClick={() => void handleDeleteRun(run.job_id)}
                        >
                          Delete
                        </button>
                      ) : null}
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
                {viewingMode === "jobs"
                  ? `Analyzed ${checkedCount} job(s) • Matched ${totalCollected}/${runMaxProfiles} • ${foundCount} with Hiring Team / Email`
                  : viewingMode === "posts"
                    ? `Scanned ${checkedCount} post(s) • Kept ${totalCollected}/${runMaxProfiles} • ${foundCount} with Email / Apply Link`
                    : `Checked ${checkedCount} / ${totalCollected > 0 ? totalCollected : runMaxProfiles} profiles • ${foundCount} Public Contacts Found`}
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

        {/* Extracted Results (Jobs, Hiring Posts, or People) */}
        {viewingMode === "jobs" ? (
          <JobScannerResults
            currentJobs={jobResults}
            savedJobs={savedJobs}
            runs={runs.filter((r) => r.mode === "jobs")}
            viewingJobId={viewingJobId}
            viewSource={jobViewSource}
            loadingSaved={loadingSavedJobs}
            visitedLinks={visitedLinks}
            recipientSet={recipientSet}
            contactedSet={contactedSet}
            copiedKey={copiedKey}
            onChangeViewSource={setJobViewSource}
            onRefreshSaved={() => void refreshSavedJobs()}
            onMarkVisited={markLinkVisited}
            onCopy={(key, val, label) => void copyValue(key, val, label)}
            onAddEmails={addEmailsToOutreach}
          />
        ) : viewingMode === "posts" ? (
          <section className="feature-card li-results-card li-posts-showcase">
            <div className="feature-heading">
              <div>
                <p className="eyebrow">
                  {postViewSource === "saved" ? "SAVED IN DATABASE (SQLITE)" : "HIRING POSTS"}
                </p>
                <h2>
                  {postViewSource === "saved" ? "Previously collected hiring posts" : "Hiring posts"}
                </h2>
              </div>
              <div className="li-banner-actions">
                <button
                  type="button"
                  className="add-all-button"
                  disabled={newPostEmailsInView.length === 0}
                  onClick={() => addEmailsToOutreach(newPostEmailsInView, "All uncontacted post emails")}
                >
                  Add {newPostEmailsInView.length} to Outreach
                </button>
                <button
                  type="button"
                  className="add-all-button"
                  disabled={allPostEmailsInView.length === 0}
                  onClick={() =>
                    void copyValue("all-post-emails", allPostEmailsInView.join(", "), "emails")
                  }
                >
                  {copiedKey === "all-post-emails"
                    ? "Copied!"
                    : `Copy emails (${allPostEmailsInView.length})`}
                </button>
                <a
                  className="export-button"
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    minHeight: 31,
                    textDecoration: "none",
                    pointerEvents:
                      (postViewSource === "saved" ? savedPosts.length === 0 : !viewingJobId || postResults.length === 0)
                        ? "none"
                        : "auto",
                    opacity:
                      (postViewSource === "saved" ? savedPosts.length === 0 : !viewingJobId || postResults.length === 0)
                        ? 0.5
                        : 1,
                  }}
                  href={
                    postViewSource === "saved"
                      ? `/api/linkedin/posts/saved/export?format=csv&only_contact=${onlyPostWithContact}`
                      : viewingJobId
                        ? `/api/linkedin/runs/${encodeURIComponent(viewingJobId)}/export?format=csv&only_contact=${onlyPostWithContact}`
                        : "#"
                  }
                >
                  Export CSV
                </a>
                <a
                  className="export-button"
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    minHeight: 31,
                    textDecoration: "none",
                    pointerEvents:
                      (postViewSource === "saved" ? savedPosts.length === 0 : !viewingJobId || postResults.length === 0)
                        ? "none"
                        : "auto",
                    opacity:
                      (postViewSource === "saved" ? savedPosts.length === 0 : !viewingJobId || postResults.length === 0)
                        ? 0.5
                        : 1,
                  }}
                  href={
                    postViewSource === "saved"
                      ? `/api/linkedin/posts/saved/export?format=json&only_contact=${onlyPostWithContact}`
                      : viewingJobId
                        ? `/api/linkedin/runs/${encodeURIComponent(viewingJobId)}/export?format=json&only_contact=${onlyPostWithContact}`
                        : "#"
                  }
                >
                  Export JSON
                </a>
              </div>
            </div>

            <div className="li-post-source-row">
              <div className="li-mode-tabs" role="tablist" aria-label="Post result source" style={{ marginBottom: 0 }}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={postViewSource === "current"}
                  className={postViewSource === "current" ? "is-active" : ""}
                  onClick={() => setPostViewSource("current")}
                >
                  Current Run ({postResults.length})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={postViewSource === "saved"}
                  className={postViewSource === "saved" ? "is-active" : ""}
                  onClick={() => {
                    setPostViewSource("saved");
                    void refreshSavedPosts();
                  }}
                >
                  Previously Collected ({savedPosts.length})
                </button>
              </div>
              {postViewSource === "saved" && (
                <button
                  type="button"
                  className="li-copy-btn"
                  style={{ minHeight: 28, padding: "0 10px" }}
                  onClick={() => void refreshSavedPosts()}
                  disabled={loadingSavedPosts}
                >
                  {loadingSavedPosts ? "Refreshing..." : "Refresh DB"}
                </button>
              )}
            </div>

            <div className="li-post-kpi-strip">
              <div className="li-post-kpi">
                <span>Collected</span>
                <strong>{postStats.total}</strong>
              </div>
              <div className="li-post-kpi is-email">
                <span>With Email</span>
                <strong>{postStats.withEmail}</strong>
              </div>
              <div className="li-post-kpi is-apply">
                <span>With Apply Link</span>
                <strong>{postStats.withApply}</strong>
              </div>
              <div className="li-post-kpi is-exp">
                <span>With Experience</span>
                <strong>{postStats.withExp}</strong>
              </div>
            </div>

            <div className="li-results-toolbar">
              <div className="li-filter-group">
                <label className="hunter-dedupe-toggle" style={{ marginTop: 0 }}>
                  <input
                    type="checkbox"
                    checked={onlyPostWithContact}
                    onChange={(e) => setOnlyPostWithContact(e.target.checked)}
                  />
                  <span>Has Email or Apply Link</span>
                </label>
                <div className="li-subtabs" role="tablist">
                  <button
                    type="button"
                    className={postSubFilter === "any" ? "is-active" : ""}
                    onClick={() => setPostSubFilter("any")}
                  >
                    All
                  </button>
                  <button
                    type="button"
                    className={postSubFilter === "email" ? "is-active" : ""}
                    onClick={() => setPostSubFilter("email")}
                  >
                    Email
                  </button>
                  <button
                    type="button"
                    className={postSubFilter === "apply" ? "is-active" : ""}
                    onClick={() => setPostSubFilter("apply")}
                  >
                    Apply Link
                  </button>
                  <button
                    type="button"
                    className={postSubFilter === "experience" ? "is-active" : ""}
                    onClick={() => setPostSubFilter("experience")}
                  >
                    Experience
                  </button>
                </div>
              </div>

              <input
                type="text"
                className="li-filter-input"
                value={tableFilter}
                onChange={(e) => setTableFilter(e.target.value)}
                placeholder="Search experience, email, link..."
              />
            </div>

            {filteredPostResults.length === 0 ? (
              <div className="jobs-empty">
                {activePostList.length === 0 ? (
                  <>
                    <strong>
                      {postViewSource === "saved"
                        ? "No saved hiring posts in the database yet"
                        : "No hiring posts collected yet"}
                    </strong>
                    <span>
                      {postViewSource === "saved"
                        ? "Run a Hiring Posts search above—every result is saved automatically."
                        : "Enter a role title above and click “Search Hiring Posts”."}
                    </span>
                  </>
                ) : (
                  <span>No posts match the active filter.</span>
                )}
              </div>
            ) : postViewSource === "saved" ? (
              <div className="li-run-groups">
                {groupedSavedRuns.map((group) => {
                  const isCollapsed = collapsedRuns.has(group.jobId);
                  const emailCount = group.posts.filter((p) => (p.emails?.length ?? 0) > 0 || Boolean(p.email)).length;
                  const applyCount = group.posts.filter((p) => Boolean(p.apply_link)).length;
                  const visitedCount = group.posts.filter((p) => Boolean(p.apply_link && visitedLinks.has(p.apply_link))).length;
                  return (
                    <div className="li-run-group" key={group.jobId}>
                      <div
                        className="li-run-group-header"
                        role="button"
                        tabIndex={0}
                        onClick={() => toggleRunCollapsed(group.jobId)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            toggleRunCollapsed(group.jobId);
                          }
                        }}
                      >
                        <div className="li-run-group-title">
                          <span className="li-run-chevron" aria-hidden="true">
                            {isCollapsed ? "▸" : "▾"}
                          </span>
                          <div>
                            <strong>{group.query}</strong>
                            <span className="li-run-date">{formatRunDate(group.startedAt)}</span>
                          </div>
                        </div>
                        <div className="li-run-group-meta" onClick={(e) => e.stopPropagation()}>
                          <span className="li-run-stat">{group.posts.length} posts</span>
                          <span className="li-run-stat is-email">{emailCount} email</span>
                          <span className="li-run-stat is-apply">{applyCount} apply</span>
                          {visitedCount > 0 && (
                            <span className="li-run-stat is-visited">{visitedCount} visited</span>
                          )}
                          {group.jobId !== "unknown" && (
                            <>
                              <a
                                className="li-icon-btn"
                                style={{ textDecoration: "none" }}
                                href={`/api/linkedin/runs/${encodeURIComponent(group.jobId)}/export?format=csv&only_contact=${onlyPostWithContact}`}
                              >
                                CSV
                              </a>
                              <a
                                className="li-icon-btn"
                                style={{ textDecoration: "none" }}
                                href={`/api/linkedin/runs/${encodeURIComponent(group.jobId)}/export?format=json&only_contact=${onlyPostWithContact}`}
                              >
                                JSON
                              </a>
                            </>
                          )}
                        </div>
                      </div>

                      {!isCollapsed && (
                        <div className="li-clean-table-wrap li-run-group-table">
                          <table className="li-clean-table">
                            <thead>
                              <tr>
                                <th>Experience</th>
                                <th>Apply Link</th>
                                <th>Email</th>
                                <th>Post URL</th>
                              </tr>
                            </thead>
                            <tbody>
                              {group.posts.map((post) => {
                                const postEmails = post.emails && post.emails.length > 0
                                  ? post.emails
                                  : post.email ? [post.email] : [];
                                const applyVisited = Boolean(post.apply_link && visitedLinks.has(post.apply_link));
                                const postVisited = Boolean(post.post_url && visitedLinks.has(post.post_url));
                                return (
                                  <tr key={`${group.jobId}:${post.post_key}`} className={applyVisited ? "li-row-visited" : ""}>
                                    <td>
                                      {post.experience ? (
                                        <span className="li-exp-pill">{post.experience}</span>
                                      ) : (
                                        <span className="li-muted-dash">—</span>
                                      )}
                                    </td>
                                    <td>
                                      {post.apply_link ? (
                                        <div className="li-pill-actions">
                                          <a
                                            className={`li-apply-pill ${applyVisited ? "is-visited" : ""}`}
                                            href={post.apply_link}
                                            target="_blank"
                                            rel="noreferrer"
                                            title={applyVisited ? `Visited: ${post.apply_link}` : post.apply_link}
                                            onClick={() => markLinkVisited(post.apply_link!, "apply")}
                                            onAuxClick={(e) => { if (e.button === 1) markLinkVisited(post.apply_link!, "apply"); }}
                                          >
                                            <span>{shortUrlLabel(post.apply_link)}</span>
                                            <span aria-hidden="true">{applyVisited ? "✓" : "↗"}</span>
                                          </a>
                                          <button
                                            type="button"
                                            className="li-icon-btn"
                                            title="Copy apply link"
                                            onClick={() => void copyValue(`al:${post.post_key}`, post.apply_link!, "apply link")}
                                          >
                                            {copiedKey === `al:${post.post_key}` ? "✓" : "Copy"}
                                          </button>
                                        </div>
                                      ) : (
                                        <span className="li-muted-dash">—</span>
                                      )}
                                    </td>
                                    <td>
                                      {postEmails.length > 0 ? (
                                        <div className="li-email-stack">
                                          {postEmails.map((em) => {
                                            const isAdded = recipientSet.has(em.toLowerCase());
                                            const isContacted = contactedSet.has(em.toLowerCase());
                                            return (
                                              <div className="li-pill-actions" key={em}>
                                                <span
                                                  className={`li-email-pill ${isContacted ? "is-contacted" : ""}`}
                                                  title={isContacted ? `${em} (already contacted)` : em}
                                                >
                                                  {isContacted && <span className="li-dot-amber" />}
                                                  <span>{em}</span>
                                                </span>
                                                <button
                                                  type="button"
                                                  className="li-icon-btn"
                                                  title="Copy email"
                                                  onClick={() => void copyValue(`pe:${post.post_key}:${em}`, em, em)}
                                                >
                                                  {copiedKey === `pe:${post.post_key}:${em}` ? "✓" : "Copy"}
                                                </button>
                                                <button
                                                  type="button"
                                                  className={`li-icon-btn ${isAdded ? "is-done" : "is-add"}`}
                                                  disabled={isAdded}
                                                  title={isAdded ? "Already in Outreach recipients" : "Add to Outreach recipients"}
                                                  onClick={() => addEmailsToOutreach([em], em)}
                                                >
                                                  {isAdded ? "Added" : "+ Add"}
                                                </button>
                                              </div>
                                            );
                                          })}
                                        </div>
                                      ) : (
                                        <span className="li-muted-dash">—</span>
                                      )}
                                    </td>
                                    <td>
                                      {post.post_url ? (
                                        <div className="li-pill-actions">
                                          <a
                                            className={`li-post-pill ${postVisited ? "is-visited" : ""}`}
                                            href={post.post_url}
                                            target="_blank"
                                            rel="noreferrer"
                                            title={postVisited ? `Visited: ${post.post_url}` : post.post_url}
                                            onClick={() => markLinkVisited(post.post_url!, "post")}
                                            onAuxClick={(e) => { if (e.button === 1) markLinkVisited(post.post_url!, "post"); }}
                                          >
                                            <span>{postVisited ? "Visited post" : "Open post"}</span>
                                            <span aria-hidden="true">{postVisited ? "✓" : "↗"}</span>
                                          </a>
                                          <button
                                            type="button"
                                            className="li-icon-btn"
                                            title="Copy post URL"
                                            onClick={() => void copyValue(`pu:${post.post_key}`, post.post_url!, "post URL")}
                                          >
                                            {copiedKey === `pu:${post.post_key}` ? "✓" : "Copy"}
                                          </button>
                                        </div>
                                      ) : (
                                        <span className="li-muted-dash">—</span>
                                      )}
                                    </td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="li-clean-table-wrap">
                <table className="li-clean-table">
                  <thead>
                    <tr>
                      <th>Experience</th>
                      <th>Apply Link</th>
                      <th>Email</th>
                      <th>Post URL</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredPostResults.map((post) => {
                      const postEmails = post.emails && post.emails.length > 0
                        ? post.emails
                        : post.email ? [post.email] : [];
                      const applyVisited = Boolean(post.apply_link && visitedLinks.has(post.apply_link));
                      const postVisited = Boolean(post.post_url && visitedLinks.has(post.post_url));
                      return (
                        <tr key={post.post_key} className={applyVisited ? "li-row-visited" : ""}>
                          <td>
                            {post.experience ? (
                              <span className="li-exp-pill">{post.experience}</span>
                            ) : (
                              <span className="li-muted-dash">—</span>
                            )}
                          </td>
                          <td>
                            {post.apply_link ? (
                              <div className="li-pill-actions">
                                <a
                                  className={`li-apply-pill ${applyVisited ? "is-visited" : ""}`}
                                  href={post.apply_link}
                                  target="_blank"
                                  rel="noreferrer"
                                  title={applyVisited ? `Visited: ${post.apply_link}` : post.apply_link}
                                  onClick={() => markLinkVisited(post.apply_link!, "apply")}
                                  onAuxClick={(e) => { if (e.button === 1) markLinkVisited(post.apply_link!, "apply"); }}
                                >
                                  <span>{shortUrlLabel(post.apply_link)}</span>
                                  <span aria-hidden="true">{applyVisited ? "✓" : "↗"}</span>
                                </a>
                                <button
                                  type="button"
                                  className="li-icon-btn"
                                  title="Copy apply link"
                                  onClick={() => void copyValue(`al:${post.post_key}`, post.apply_link!, "apply link")}
                                >
                                  {copiedKey === `al:${post.post_key}` ? "✓" : "Copy"}
                                </button>
                              </div>
                            ) : (
                              <span className="li-muted-dash">—</span>
                            )}
                          </td>
                          <td>
                            {postEmails.length > 0 ? (
                              <div className="li-email-stack">
                                {postEmails.map((em) => {
                                  const isAdded = recipientSet.has(em.toLowerCase());
                                  const isContacted = contactedSet.has(em.toLowerCase());
                                  return (
                                    <div className="li-pill-actions" key={em}>
                                      <span
                                        className={`li-email-pill ${isContacted ? "is-contacted" : ""}`}
                                        title={isContacted ? `${em} (already contacted)` : em}
                                      >
                                        {isContacted && <span className="li-dot-amber" />}
                                        <span>{em}</span>
                                      </span>
                                      <button
                                        type="button"
                                        className="li-icon-btn"
                                        title="Copy email"
                                        onClick={() => void copyValue(`pe:${post.post_key}:${em}`, em, em)}
                                      >
                                        {copiedKey === `pe:${post.post_key}:${em}` ? "✓" : "Copy"}
                                      </button>
                                      <button
                                        type="button"
                                        className={`li-icon-btn ${isAdded ? "is-done" : "is-add"}`}
                                        disabled={isAdded}
                                        title={isAdded ? "Already in Outreach recipients" : "Add to Outreach recipients"}
                                        onClick={() => addEmailsToOutreach([em], em)}
                                      >
                                        {isAdded ? "Added" : "+ Add"}
                                      </button>
                                    </div>
                                  );
                                })}
                              </div>
                            ) : (
                              <span className="li-muted-dash">—</span>
                            )}
                          </td>
                          <td>
                            {post.post_url ? (
                              <div className="li-pill-actions">
                                <a
                                  className={`li-post-pill ${postVisited ? "is-visited" : ""}`}
                                  href={post.post_url}
                                  target="_blank"
                                  rel="noreferrer"
                                  title={postVisited ? `Visited: ${post.post_url}` : post.post_url}
                                  onClick={() => markLinkVisited(post.post_url!, "post")}
                                  onAuxClick={(e) => { if (e.button === 1) markLinkVisited(post.post_url!, "post"); }}
                                >
                                  <span>{postVisited ? "Visited post" : "Open post"}</span>
                                  <span aria-hidden="true">{postVisited ? "✓" : "↗"}</span>
                                </a>
                                <button
                                  type="button"
                                  className="li-icon-btn"
                                  title="Copy post URL"
                                  onClick={() => void copyValue(`pu:${post.post_key}`, post.post_url!, "post URL")}
                                >
                                  {copiedKey === `pu:${post.post_key}` ? "✓" : "Copy"}
                                </button>
                              </div>
                            ) : (
                              <span className="li-muted-dash">—</span>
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
        ) : (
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
        )}

        <footer className="page-footer">
          <span>SMART MAIL</span>
          <span>Local LinkedIn Finder &bull; Public contact info only</span>
        </footer>
      </div>
    </main>
  );
}
