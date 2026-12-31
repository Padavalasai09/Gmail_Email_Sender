"use client";

import { FormEvent, KeyboardEvent, useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import WorkspaceNav from "@/app/components/workspace-nav";
import { OUTREACH_ROLES, OutreachRole } from "@/lib/outreach";

type ReplyStatus = "Referral" | "Positive" | "Not a fit" | "Needs review";

type GmailInsight = {
  threadId: string;
  recipient: string;
  role: OutreachRole;
  subject: string;
  sentAt: string;
  replied: boolean;
  canReply: boolean;
  replyFrom: string | null;
  replyAt: string | null;
  replySnippet: string | null;
  replyStatus: ReplyStatus | null;
};

type ThreadMessage = {
  from: string;
  date: string;
  text: string;
  isMine: boolean;
};

type InsightsResponse = {
  insights?: GmailInsight[];
  error?: string;
  storageWarning?: string | null;
};

const OUTCOME_COLORS: Record<string, string> = {
  Referral: "#a21caf",
  Positive: "#059669",
  "Needs review": "#d97706",
  "Not a fit": "#e11d48",
  Awaiting: "#cbd5e1",
};

const ROLE_COLORS: Record<OutreachRole, string> = {
  "data-engineer": "#06b6d4",
  sde1: "#6366f1",
  "ai-ml": "#a855f7",
};

type AiTone = "professional" | "warm" | "concise" | "referral" | "schedule";
const AI_TONES: { id: AiTone; label: string }[] = [
  { id: "professional", label: "Professional" },
  { id: "warm", label: "Warm" },
  { id: "concise", label: "Concise" },
  { id: "referral", label: "Referral" },
  { id: "schedule", label: "Schedule Call" },
];

const QUICK_REPLIES = [
  {
    label: "Send thanks & resume",
    body: "Hi,\n\nThank you so much for getting back to me! I've attached/linked my latest resume and would be glad to share any additional details about my recent projects.\n\nLooking forward to hearing from you.\n\nBest regards,",
  },
  {
    label: "Schedule a call",
    body: "Hi,\n\nThanks for your response! I'd love to connect for a brief call at your convenience. Please let me know a couple of time slots that work well for you this week.\n\nBest regards,",
  },
  {
    label: "Follow up on referral",
    body: "Hi,\n\nThank you for offering to help with a referral! Please let me know if you need any specific job ID or details from my side to submit it.\n\nReally appreciate your time.\n\nBest regards,",
  },
  {
    label: "Graceful thank you",
    body: "Hi,\n\nThank you for letting me know and for taking the time to reply. I completely understand and would love to stay connected for future openings that might be a good match.\n\nBest regards,",
  },
];

function outcomeClass(status: ReplyStatus | null) {
  if (status === "Referral") return "is-referral";
  if (status === "Positive") return "is-positive";
  if (status === "Needs review") return "is-review";
  if (status === "Not a fit") return "is-not-fit";
  return "is-awaiting";
}

function initialsFrom(value: string) {
  const clean = value.replace(/<.*?>/g, "").replace(/["']/g, "").trim();
  const parts = clean.split(/[\s.@_-]+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  return (clean.slice(0, 2) || "GM").toUpperCase();
}

function formatShortDate(iso: string) {
  try {
    return new Date(iso).toLocaleDateString([], { month: "short", day: "numeric" });
  } catch {
    return "";
  }
}

function formatMsgTime(iso: string) {
  try {
    return new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

function formatAvgSpeed(hours: number | null) {
  if (hours === null || !Number.isFinite(hours)) return "—";
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))}m`;
  if (hours < 48) return `${hours.toFixed(1)}h`;
  return `${(hours / 24).toFixed(1)}d`;
}

export default function InsightsPage() {
  const [insights, setInsights] = useState<GmailInsight[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [connected, setConnected] = useState<boolean | null>(null);
  const [storageWarning, setStorageWarning] = useState("");

  // Filters
  const [roleFilter, setRoleFilter] = useState<OutreachRole | "all">("all");
  const [statusFilter, setStatusFilter] = useState<"all" | "needs_reply" | "replied" | "awaiting">("all");
  const [outcomeFilter, setOutcomeFilter] = useState<"all" | ReplyStatus>("all");
  const [searchText, setSearchText] = useState("");
  const [hoveredDay, setHoveredDay] = useState<string | null>(null);

  // Split-pane Reply Studio state
  const [selectedThreadId, setSelectedThreadId] = useState("");
  const [replyMessages, setReplyMessages] = useState<ThreadMessage[]>([]);
  const [replyRecipient, setReplyRecipient] = useState("");
  const [replyDraft, setReplyDraft] = useState("");
  const [replySending, setReplySending] = useState(false);
  const [suggestionLoading, setSuggestionLoading] = useState(false);
  const [suggestionError, setSuggestionError] = useState("");
  const [aiTone, setAiTone] = useState<AiTone>("professional");
  const [aiInstruction, setAiInstruction] = useState("");
  const [replyError, setReplyError] = useState("");
  const [replyNotice, setReplyNotice] = useState("");

  const loadInsights = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const response = await fetch("/api/insights", { cache: "no-store" });
      const data: InsightsResponse = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not load Gmail insights.");
      setInsights(data.insights || []);
      setStorageWarning(data.storageWarning || "");
      setConnected(true);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not load Gmail insights.");
      setStorageWarning("");
      setConnected(false);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void loadInsights(); }, [loadInsights]);

  const roleInsights = useMemo(
    () => (roleFilter === "all" ? insights : insights.filter((item) => item.role === roleFilter)),
    [insights, roleFilter],
  );

  // Core KPI metrics
  const metrics = useMemo(() => {
    const total = roleInsights.length;
    const replied = roleInsights.filter((i) => i.replied).length;
    const canReply = roleInsights.filter((i) => i.canReply).length;
    const referrals = roleInsights.filter((i) => i.replyStatus === "Referral").length;
    const positives = roleInsights.filter((i) => i.replyStatus === "Positive").length;
    const needsReview = roleInsights.filter((i) => i.replyStatus === "Needs review").length;
    const notFit = roleInsights.filter((i) => i.replyStatus === "Not a fit").length;
    const awaiting = Math.max(0, total - replied);
    const rate = total ? Math.round((replied / total) * 100) : 0;

    const deltas = roleInsights
      .filter((i) => i.replied && i.replyAt && i.sentAt)
      .map((i) => (Date.parse(i.replyAt!) - Date.parse(i.sentAt)) / 3_600_000)
      .filter((h) => Number.isFinite(h) && h >= 0);
    const avgHours = deltas.length ? deltas.reduce((a, b) => a + b, 0) / deltas.length : null;

    return { total, replied, canReply, referrals, positives, needsReview, notFit, awaiting, rate, avgHours };
  }, [roleInsights]);

  // Daily Timeline data (up to 12 most recent days)
  const timelineData = useMemo(() => {
    const map = new Map<string, { day: string; label: string; sent: number; replied: number }>();
    for (const item of roleInsights) {
      const sKey = item.sentAt.slice(0, 10);
      if (sKey) {
        const cur = map.get(sKey) ?? { day: sKey, label: formatShortDate(item.sentAt), sent: 0, replied: 0 };
        cur.sent += 1;
        map.set(sKey, cur);
      }
      if (item.replied && item.replyAt) {
        const rKey = item.replyAt.slice(0, 10);
        const cur = map.get(rKey) ?? { day: rKey, label: formatShortDate(item.replyAt), sent: 0, replied: 0 };
        cur.replied += 1;
        map.set(rKey, cur);
      }
    }
    return Array.from(map.values()).sort((a, b) => a.day.localeCompare(b.day)).slice(-12);
  }, [roleInsights]);

  // Donut segments
  const donutSegments = useMemo(() => {
    const rows: { key: "all" | ReplyStatus | "Awaiting"; label: string; count: number; color: string }[] = [
      { key: "Referral", label: "Referral", count: metrics.referrals, color: OUTCOME_COLORS.Referral },
      { key: "Positive", label: "Positive", count: metrics.positives, color: OUTCOME_COLORS.Positive },
      { key: "Needs review", label: "Needs review", count: metrics.needsReview, color: OUTCOME_COLORS["Needs review"] },
      { key: "Not a fit", label: "Not a fit", count: metrics.notFit, color: OUTCOME_COLORS["Not a fit"] },
      { key: "Awaiting", label: "Awaiting", count: metrics.awaiting, color: OUTCOME_COLORS.Awaiting },
    ];
    const total = Math.max(1, metrics.total);
    const radius = 64;
    const circumference = 2 * Math.PI * radius;
    let offset = 0;
    return rows.map((r) => {
      const frac = r.count / total;
      const len = frac * circumference;
      const seg = { ...r, len, offset, pct: Math.round(frac * 100) };
      offset += len;
      return seg;
    });
  }, [metrics]);

  // Role performance breakdown
  const roleStats = useMemo(() => {
    return OUTREACH_ROLES.map((r) => {
      const list = insights.filter((i) => i.role === r.id);
      const rep = list.filter((i) => i.replied).length;
      const win = list.filter((i) => i.replyStatus === "Positive" || i.replyStatus === "Referral").length;
      return {
        id: r.id,
        label: r.label,
        total: list.length,
        replied: rep,
        win,
        rate: list.length ? Math.round((rep / list.length) * 100) : 0,
        color: ROLE_COLORS[r.id],
      };
    });
  }, [insights]);

  // Smart sorted & filtered queue
  const filteredInsights = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    return roleInsights
      .filter((item) => {
        if (statusFilter === "needs_reply" && !item.canReply) return false;
        if (statusFilter === "replied" && !item.replied) return false;
        if (statusFilter === "awaiting" && item.replied) return false;
        if (outcomeFilter !== "all" && item.replyStatus !== outcomeFilter) return false;
        if (q) {
          const hay = `${item.recipient} ${item.subject} ${item.replyFrom || ""} ${item.replySnippet || ""} ${item.replyStatus || ""}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) => {
        // Threads waiting for my reply float to the top, then replied threads, then most recent.
        if (a.canReply !== b.canReply) return a.canReply ? -1 : 1;
        if (a.replied !== b.replied) return a.replied ? -1 : 1;
        const at = Date.parse(a.replyAt || a.sentAt) || 0;
        const bt = Date.parse(b.replyAt || b.sentAt) || 0;
        return bt - at;
      });
  }, [roleInsights, statusFilter, outcomeFilter, searchText]);

  const selectedThread = useMemo(
    () => insights.find((i) => i.threadId === selectedThreadId) || null,
    [insights, selectedThreadId],
  );

  // Auto-select first thread needing reply on load (once).
  useEffect(() => {
    if (selectedThreadId || loading || insights.length === 0) return;
    const firstActionable = insights.find((i) => i.canReply) || insights.find((i) => i.replied) || insights[0];
    if (firstActionable) {
      setSelectedThreadId(firstActionable.threadId);
      setReplyRecipient(firstActionable.replyFrom || firstActionable.recipient);
    }
  }, [insights, loading, selectedThreadId]);

  const fetchThreadContext = useCallback(async (
    threadId: string,
    applySuggestion: boolean,
    opts?: { tone?: AiTone; instruction?: string; polishDraft?: string },
  ) => {
    setSuggestionLoading(true);
    setSuggestionError("");
    try {
      const response = await fetch("/api/insights/suggest-reply", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          threadId,
          tone: opts?.tone ?? aiTone,
          instruction: opts?.instruction ?? "",
          draft: opts?.polishDraft ?? "",
        }),
      });
      const data: { suggestion?: string; messages?: ThreadMessage[]; replyTo?: string; error?: string } = await response.json();
      if (Array.isArray(data.messages)) setReplyMessages(data.messages);
      if (typeof data.replyTo === "string" && data.replyTo) setReplyRecipient(data.replyTo);
      if (!response.ok) {
        throw new Error(data.error || "Could not generate a Gemini draft.");
      }
      if (applySuggestion && data.suggestion) setReplyDraft(data.suggestion);
    } catch (reason) {
      setSuggestionError(reason instanceof Error ? reason.message : "Could not load thread suggestion.");
    } finally {
      setSuggestionLoading(false);
    }
  }, [aiTone]);

  function selectThread(item: GmailInsight) {
    setSelectedThreadId(item.threadId);
    setReplyMessages([]);
    setReplyRecipient(item.replyFrom || item.recipient);
    setReplyDraft("");
    setSuggestionError("");
    setReplyError("");
    setReplyNotice("");
    if (item.canReply) {
      void fetchThreadContext(item.threadId, true);
    }
  }

  async function sendReplyNow() {
    if (!selectedThread || !selectedThread.canReply || !replyDraft.trim() || replySending) return;
    setReplySending(true);
    setReplyError("");
    setReplyNotice("");
    try {
      const response = await fetch("/api/insights/reply", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ threadId: selectedThread.threadId, body: replyDraft }),
      });
      const data: { error?: string } = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not send this reply.");

      const sentText = replyDraft.trim();
      setReplyMessages((cur) => [...cur, { from: "You", date: new Date().toISOString(), text: sentText, isMine: true }]);
      setReplyDraft("");
      setReplyNotice(`Reply sent to ${replyRecipient || selectedThread.recipient} in Gmail.`);
      setInsights((cur) => cur.map((item) =>
        item.threadId === selectedThread.threadId ? { ...item, canReply: false } : item,
      ));
    } catch (reason) {
      setReplyError(reason instanceof Error ? reason.message : "Could not send this reply.");
    } finally {
      setReplySending(false);
    }
  }

  function handleSubmitReply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void sendReplyNow();
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
      event.preventDefault();
      void sendReplyNow();
    }
  }

  function jumpToNextActionable() {
    const next = insights.find((i) => i.canReply && i.threadId !== selectedThreadId);
    if (next) selectThread(next);
  }

  // SVG Area Chart math
  const chartWidth = 560;
  const chartHeight = 180;
  const padL = 28;
  const padR = 14;
  const padT = 16;
  const padB = 26;
  const innerW = chartWidth - padL - padR;
  const innerH = chartHeight - padT - padB;
  const maxVal = Math.max(2, ...timelineData.map((d) => Math.max(d.sent, d.replied)));

  const makeCoords = (key: "sent" | "replied") => {
    if (timelineData.length === 0) return [];
    return timelineData.map((d, idx) => {
      const x = timelineData.length === 1 ? padL + innerW / 2 : padL + (idx / (timelineData.length - 1)) * innerW;
      const y = padT + innerH - (d[key] / maxVal) * innerH;
      return { x, y, val: d[key], label: d.label, day: d.day };
    });
  };
  const sentPts = makeCoords("sent");
  const repliedPts = makeCoords("replied");
  const toLine = (pts: { x: number; y: number }[]) => pts.map((p, i) => `${i === 0 ? "M" : "L"} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" ");
  const toArea = (pts: { x: number; y: number }[]) => {
    if (pts.length === 0) return "";
    const base = padT + innerH;
    return `${toLine(pts)} L ${pts[pts.length - 1].x.toFixed(1)} ${base} L ${pts[0].x.toFixed(1)} ${base} Z`;
  };
  const activeHoverPoint = timelineData.find((d) => d.day === hoveredDay) || null;
  const ringCircumference = 2 * Math.PI * 20;
  const ringOffset = ringCircumference * (1 - metrics.rate / 100);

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

        {/* Hero Bar */}
        <section className="jdh-hero">
          <div className="feature-hero jdh-hero-copy" style={{ marginBottom: 0 }}>
            <p className="eyebrow"><span className="eyebrow-mark" /> GMAIL ANALYTICS &amp; REPLY STUDIO</p>
            <h1>Track every reply.<br /><span>Respond in one click.</span></h1>
            <p>
              Visual outreach analytics paired with a split-pane reply studio — AI drafts, instant quick replies, keyboard sending, and full Gmail thread context.
            </p>
          </div>
          <div className="jdh-hero-actions">
            <span className={`jdh-live-pill ${connected === false ? "is-offline" : ""}`}>
              <span className="jdh-live-dot" aria-hidden="true" />
              {connected === false ? "Gmail Not Connected" : `${metrics.canReply} Waiting for Reply`}
            </span>
            <select
              aria-label="Filter analytics by role"
              className="jdh-filter-select"
              value={roleFilter}
              onChange={(e) => setRoleFilter(e.target.value as OutreachRole | "all")}
            >
              <option value="all">All roles ({insights.length})</option>
              {OUTREACH_ROLES.map((r) => (
                <option value={r.id} key={r.id}>{r.label}</option>
              ))}
            </select>
            <button className="jdh-btn-primary" type="button" onClick={() => void loadInsights()} disabled={loading}>
              {loading ? "Syncing..." : "Refresh Gmail"}
            </button>
          </div>
        </section>

        {replyNotice && <p className="notice success" style={{ marginBottom: 14 }} role="status"><span className="notice-icon">✓</span><span>{replyNotice}</span></p>}
        {replyError && <p className="notice error" style={{ marginBottom: 14 }} role="alert"><span className="notice-icon">!</span><span>{replyError}</span></p>}
        {storageWarning && <p className="insights-storage-warning" role="status">{storageWarning}</p>}

        {error && (
          <div className="jdh-card" style={{ marginBottom: 18 }}>
            <div className="insights-error" role="alert">
              <p>{error}</p>
              {(error.toLowerCase().includes("connect gmail") || error.toLowerCase().includes("reconnect")) && (
                <a className="jdh-btn-primary" href="/api/auth">Connect Gmail</a>
              )}
            </div>
          </div>
        )}

        {!error && (
          <>
            {/* 5 Animated KPI Cards */}
            <section className="ins-kpi-grid" aria-label="Outreach KPIs">
              <div className="ins-kpi-card">
                <div>
                  <div className="ins-kpi-label">Tracked Sends</div>
                  <div className="ins-kpi-num">{metrics.total}</div>
                  <div className="ins-kpi-sub">Recent threads</div>
                </div>
              </div>
              <div className="ins-kpi-card is-indigo">
                <div>
                  <div className="ins-kpi-label">Replies Found</div>
                  <div className="ins-kpi-num">{metrics.replied}</div>
                  <div className="ins-kpi-sub">{metrics.canReply} ready to reply</div>
                </div>
              </div>
              <div className="ins-kpi-card is-blue">
                <div>
                  <div className="ins-kpi-label">Reply Rate</div>
                  <div className="ins-kpi-num">{metrics.rate}%</div>
                  <div className="ins-kpi-sub">{metrics.awaiting} awaiting</div>
                </div>
                <svg className="ins-ring-svg" viewBox="0 0 52 52" aria-hidden="true">
                  <circle className="ins-ring-track" cx="26" cy="26" r="20" />
                  <circle
                    className="ins-ring-fill"
                    cx="26"
                    cy="26"
                    r="20"
                    strokeDasharray={ringCircumference}
                    strokeDashoffset={ringOffset}
                  />
                </svg>
              </div>
              <div className="ins-kpi-card is-emerald">
                <div>
                  <div className="ins-kpi-label">Positive &amp; Referral</div>
                  <div className="ins-kpi-num">{metrics.positives + metrics.referrals}</div>
                  <div className="ins-kpi-sub">{metrics.referrals} referral · {metrics.positives} positive</div>
                </div>
              </div>
              <div className="ins-kpi-card is-amber">
                <div>
                  <div className="ins-kpi-label">Avg Reply Time</div>
                  <div className="ins-kpi-num">{formatAvgSpeed(metrics.avgHours)}</div>
                  <div className="ins-kpi-sub">Sent to first reply</div>
                </div>
              </div>
            </section>

            {/* Row 1 Charts: Activity Timeline + Outcome Donut */}
            <section className="ins-charts-grid">
              <div className="ins-chart-card">
                <div className="ins-chart-head">
                  <div>
                    <h3>Outreach &amp; Reply Timeline</h3>
                    <span className="ins-chart-sub">
                      {activeHoverPoint
                        ? `${activeHoverPoint.label}: ${activeHoverPoint.sent} sent · ${activeHoverPoint.replied} replied`
                        : "Hover a day to inspect sends vs replies"}
                    </span>
                  </div>
                  <div className="ins-legend">
                    <span className="ins-legend-dot"><i style={{ background: "#4f46e5" }} /> Sent</span>
                    <span className="ins-legend-dot"><i style={{ background: "#10b981" }} /> Replied</span>
                  </div>
                </div>
                {timelineData.length === 0 ? (
                  <div className="jobs-empty" style={{ minHeight: 190 }}><span>No timeline data yet</span></div>
                ) : (
                  <svg className="ins-area-svg" viewBox={`0 0 ${chartWidth} ${chartHeight}`} role="img" aria-label="Sends and replies timeline">
                    <defs>
                      <linearGradient id="insSentGrad" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stopColor="#6366f1" stopOpacity="0.34" />
                        <stop offset="100%" stopColor="#6366f1" stopOpacity="0.02" />
                      </linearGradient>
                      <linearGradient id="insRepGrad" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stopColor="#06b6d4" stopOpacity="0.34" />
                        <stop offset="100%" stopColor="#10b981" stopOpacity="0.02" />
                      </linearGradient>
                    </defs>
                    {[0, 0.5, 1].map((t) => {
                      const y = padT + innerH - t * innerH;
                      const label = Math.round(t * maxVal);
                      return (
                        <g key={t}>
                          <line x1={padL} y1={y} x2={chartWidth - padR} y2={y} stroke="#e2e8f0" strokeDasharray="4 4" />
                          <text x={padL - 8} y={y + 4} textAnchor="end" fontSize="10" fill="#64748b">{label}</text>
                        </g>
                      );
                    })}
                    <path d={toArea(sentPts)} fill="url(#insSentGrad)" />
                    <path d={toLine(sentPts)} fill="none" stroke="#6366f1" strokeWidth="2.8" strokeLinecap="round" strokeLinejoin="round" />
                    <path d={toArea(repliedPts)} fill="url(#insRepGrad)" />
                    <path d={toLine(repliedPts)} fill="none" stroke="#059669" strokeWidth="2.8" strokeLinecap="round" strokeLinejoin="round" />
                    {sentPts.map((pt, idx) => (
                      <g
                        key={pt.day}
                        onMouseEnter={() => setHoveredDay(pt.day)}
                        onMouseLeave={() => setHoveredDay(null)}
                        style={{ cursor: "pointer" }}
                      >
                        <rect x={pt.x - 14} y={padT} width="28" height={innerH} fill="transparent" />
                        <circle cx={pt.x} cy={pt.y} r={hoveredDay === pt.day ? 5.5 : 3.5} fill="#6366f1" stroke="#fff" strokeWidth="2" />
                        {repliedPts[idx] && (
                          <circle cx={repliedPts[idx].x} cy={repliedPts[idx].y} r={hoveredDay === pt.day ? 5.5 : 3.5} fill="#059669" stroke="#fff" strokeWidth="2" />
                        )}
                        <text x={pt.x} y={chartHeight - 6} textAnchor="middle" fontSize="10" fill="#64748b">{pt.label}</text>
                      </g>
                    ))}
                  </svg>
                )}
              </div>

              <div className="ins-chart-card">
                <div className="ins-chart-head">
                  <div>
                    <h3>Outcome Breakdown</h3>
                    <span className="ins-chart-sub">Click any segment to filter threads</span>
                  </div>
                </div>
                <div className="ins-donut-wrap">
                  <svg className="ins-donut-svg" viewBox="0 0 168 168" role="img" aria-label="Reply outcome donut chart">
                    <circle cx="84" cy="84" r="64" fill="none" stroke="#f1f5f9" strokeWidth="22" />
                    {donutSegments.filter((s) => s.count > 0).map((seg) => (
                      <circle
                        key={seg.key}
                        cx="84"
                        cy="84"
                        r="64"
                        fill="none"
                        stroke={seg.color}
                        strokeWidth={outcomeFilter === seg.key ? "25" : "22"}
                        strokeDasharray={`${seg.len} ${2 * Math.PI * 64}`}
                        strokeDashoffset={-seg.offset}
                        transform="rotate(-90 84 84)"
                        style={{ cursor: "pointer", transition: "stroke-dasharray 0.6s ease, stroke-width 0.2s ease" }}
                        onClick={() => {
                          if (seg.key === "Awaiting") {
                            setStatusFilter("awaiting");
                            setOutcomeFilter("all");
                          } else if (seg.key !== "all") {
                            setStatusFilter("replied");
                            setOutcomeFilter(outcomeFilter === seg.key ? "all" : seg.key);
                          }
                        }}
                      />
                    ))}
                    <text x="84" y="80" textAnchor="middle" fontSize="26" fontWeight="800" fill="#0f172a" fontFamily="var(--font-display)">
                      {metrics.rate}%
                    </text>
                    <text x="84" y="99" textAnchor="middle" fontSize="10.5" fontWeight="700" fill="#64748b">
                      REPLY RATE
                    </text>
                  </svg>
                  <div className="ins-donut-legend">
                    {donutSegments.map((seg) => (
                      <button
                        key={seg.key}
                        type="button"
                        className={`ins-donut-row ${outcomeFilter === seg.key || (seg.key === "Awaiting" && statusFilter === "awaiting") ? "is-active" : ""}`}
                        onClick={() => {
                          if (seg.key === "Awaiting") {
                            setStatusFilter(statusFilter === "awaiting" ? "all" : "awaiting");
                            setOutcomeFilter("all");
                          } else if (seg.key !== "all") {
                            setStatusFilter("replied");
                            setOutcomeFilter(outcomeFilter === seg.key ? "all" : seg.key);
                          }
                        }}
                      >
                        <span className="ins-legend-dot"><i style={{ background: seg.color }} /> {seg.label}</span>
                        <strong>{seg.count} <span style={{ color: "#64748b", fontWeight: 500 }}>({seg.pct}%)</span></strong>
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </section>

            {/* Row 2 Charts: Role Performance + Conversion Funnel */}
            <section className="ins-charts-grid-even">
              <div className="ins-chart-card">
                <div className="ins-chart-head">
                  <div>
                    <h3>Response Rate by Role</h3>
                    <span className="ins-chart-sub">Compare outreach performance across target roles</span>
                  </div>
                </div>
                <div className="ins-role-bars">
                  {roleStats.map((r) => (
                    <div className="ins-role-bar-item" key={r.id}>
                      <div className="ins-role-bar-top">
                        <strong>{r.label}</strong>
                        <span><strong>{r.rate}%</strong> · {r.replied}/{r.total} replied ({r.win} positive/ref)</span>
                      </div>
                      <div className="ins-bar-track">
                        <div className="ins-bar-fill" style={{ width: `${Math.max(r.total > 0 ? 4 : 0, r.rate)}%`, background: r.color }} />
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              <div className="ins-chart-card">
                <div className="ins-chart-head">
                  <div>
                    <h3>Outreach Conversion Funnel</h3>
                    <span className="ins-chart-sub">From initial email to high-intent leads</span>
                  </div>
                </div>
                <div className="ins-funnel">
                  {([
                    { label: "Total Sent", count: metrics.total, color: "linear-gradient(90deg, #4f46e5, #7c3aed)" },
                    { label: "Replied", count: metrics.replied, color: "linear-gradient(90deg, #7c3aed, #a855f7)" },
                    { label: "Waiting on You", count: metrics.canReply, color: "linear-gradient(90deg, #0ea5e9, #06b6d4)" },
                    { label: "Positive / Referral", count: metrics.positives + metrics.referrals, color: "linear-gradient(90deg, #059669, #10b981)" },
                  ]).map((step) => {
                    const pct = metrics.total ? Math.round((step.count / metrics.total) * 100) : 0;
                    return (
                      <div className="ins-funnel-row" key={step.label}>
                        <span style={{ fontWeight: 700, color: "#334155" }}>{step.label}</span>
                        <div className="ins-funnel-track">
                          <div className="ins-funnel-bar" style={{ width: `${Math.max(step.count > 0 ? 12 : 0, pct)}%`, background: step.color }}>
                            {step.count > 0 ? step.count : ""}
                          </div>
                        </div>
                        <span style={{ textAlign: "right", fontWeight: 800, color: "#0f172a", fontVariantNumeric: "tabular-nums" }}>{pct}%</span>
                      </div>
                    );
                  })}
                </div>
              </div>
            </section>

            {/* Split-Pane Reply Studio */}
            <section className="jdh-card">
              <div className="jdh-card-head" style={{ marginBottom: 12 }}>
                <div>
                  <p className="jdh-card-eyebrow">High-Feasibility Reply Studio</p>
                  <h2>Conversations &amp; Instant Reply</h2>
                </div>
                <div className="jdh-hero-actions">
                  {metrics.canReply > 0 && (
                    <button type="button" className="jdh-btn-success" onClick={jumpToNextActionable}>
                      Next Needing Reply ({metrics.canReply}) →
                    </button>
                  )}
                </div>
              </div>

              <div className="jdh-filter-bar" style={{ marginTop: 0 }}>
                <input
                  type="text"
                  className="jdh-filter-search"
                  value={searchText}
                  onChange={(e) => setSearchText(e.target.value)}
                  placeholder="Search sender, subject, reply snippet..."
                />
                <div className="jdh-segmented">
                  {([
                    ["all", "All"],
                    ["needs_reply", `Needs Reply (${metrics.canReply})`],
                    ["replied", "Replied"],
                    ["awaiting", "Awaiting"],
                  ] as const).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      className={`jdh-seg-btn ${statusFilter === id ? "is-active" : ""}`}
                      onClick={() => setStatusFilter(id)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <select
                  aria-label="Filter by outcome"
                  className="jdh-filter-select"
                  value={outcomeFilter}
                  onChange={(e) => setOutcomeFilter(e.target.value as typeof outcomeFilter)}
                >
                  <option value="all">All outcomes</option>
                  <option value="Referral">Referral</option>
                  <option value="Positive">Positive</option>
                  <option value="Needs review">Needs review</option>
                  <option value="Not a fit">Not a fit</option>
                </select>
              </div>

              {loading ? (
                <div className="jobs-empty" style={{ marginTop: 16 }}>
                  <span className="loading-spinner" />
                  <span>Syncing recent Gmail outreach threads...</span>
                </div>
              ) : filteredInsights.length === 0 ? (
                <div className="jobs-empty" style={{ marginTop: 16, padding: "32px 20px" }}>
                  <strong>{insights.length === 0 ? "No tracked outreach yet" : "No conversations match these filters"}</strong>
                  <span>
                    {insights.length === 0
                      ? "Send outreach from Smart Mail to start tracking replies and analytics here."
                      : "Reset filters to view all conversations."}
                  </span>
                </div>
              ) : (
                <div className="ins-studio">
                  {/* Left: Thread Queue */}
                  <div className="ins-queue" role="list">
                    {filteredInsights.map((item) => {
                      const isSelected = item.threadId === selectedThreadId;
                      return (
                        <button
                          key={item.threadId}
                          type="button"
                          className={`ins-thread-card ${isSelected ? "is-selected" : ""}`}
                          onClick={() => selectThread(item)}
                        >
                          <div className="ins-thread-top">
                            <span className="ins-thread-sender">{item.replyFrom || item.recipient}</span>
                            <span className={`ins-outcome-pill ${outcomeClass(item.replyStatus)}`}>
                              {item.replyStatus || "Awaiting"}
                            </span>
                          </div>
                          <div className="ins-thread-subject">{item.subject}</div>
                          {item.replySnippet && <div className="ins-thread-snippet">{item.replySnippet}</div>}
                          <div className="ins-thread-foot">
                            <span>
                              {OUTREACH_ROLES.find((r) => r.id === item.role)?.label} · {formatShortDate(item.replyAt || item.sentAt)}
                            </span>
                            {item.canReply && <span className="ins-needs-reply-dot">Reply ready</span>}
                          </div>
                        </button>
                      );
                    })}
                  </div>

                  {/* Right: Sticky Reply Studio */}
                  <div className="ins-composer-pane">
                    {!selectedThread ? (
                      <div className="jobs-empty" style={{ padding: "50px 24px" }}>
                        <strong>Select a conversation to inspect &amp; reply</strong>
                        <span>Click any thread on the left to read messages, apply a quick template, or generate a Gemini AI draft.</span>
                      </div>
                    ) : (
                      <>
                        <div className="ins-composer-head">
                          <div style={{ display: "flex", alignItems: "center", gap: 12, minWidth: 0 }}>
                            <div className="ins-avatar">{initialsFrom(selectedThread.replyFrom || selectedThread.recipient)}</div>
                            <div style={{ minWidth: 0 }}>
                              <strong style={{ display: "block", fontSize: 14, color: "#0f172a", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                {replyRecipient || selectedThread.replyFrom || selectedThread.recipient}
                              </strong>
                              <span style={{ display: "block", fontSize: 12, color: "#64748b", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                {selectedThread.subject}
                              </span>
                            </div>
                          </div>
                          <div className="jdh-action-row">
                            <span className={`ins-outcome-pill ${outcomeClass(selectedThread.replyStatus)}`}>
                              {selectedThread.replyStatus || "Awaiting"}
                            </span>
                            <a
                              href={`https://mail.google.com/mail/u/0/#inbox/${encodeURIComponent(selectedThread.threadId)}`}
                              target="_blank"
                              rel="noreferrer"
                              className="jdh-btn-ghost"
                              style={{ height: 30, padding: "0 10px", fontSize: 11.5 }}
                            >
                              Gmail ↗
                            </a>
                          </div>
                        </div>

                        {/* Chat Thread Feed */}
                        <div className="ins-chat-feed">
                          {replyMessages.length > 0 ? (
                            replyMessages.map((msg, i) => (
                              <div key={`${msg.date}-${i}`} className={`ins-bubble ${msg.isMine ? "is-me" : "is-them"}`}>
                                <div className="ins-bubble-meta">
                                  <span>{msg.isMine ? "You" : msg.from.replace(/<.*?>/g, "").trim() || "Sender"}</span>
                                  {msg.date && <span>{formatMsgTime(msg.date)}</span>}
                                </div>
                                <div>{msg.text}</div>
                              </div>
                            ))
                          ) : (
                            <div className="ins-bubble is-them">
                              <div className="ins-bubble-meta">
                                <span>{selectedThread.replied ? (selectedThread.replyFrom || "Sender") : "Sent Message"}</span>
                                <span>{formatMsgTime(selectedThread.replyAt || selectedThread.sentAt)}</span>
                              </div>
                              <div>
                                {selectedThread.replied
                                  ? (suggestionLoading ? "Loading full conversation from Gmail..." : (selectedThread.replySnippet || "Click 'Draft with Gemini' below to load full thread context."))
                                  : "Awaiting a reply in this Gmail thread."}
                              </div>
                            </div>
                          )}
                        </div>

                        {/* Reply Composer */}
                        {selectedThread.canReply ? (
                          <form className="ins-reply-box" onSubmit={handleSubmitReply}>
                            <div className="ins-ai-panel">
                              <div className="jdh-action-row" style={{ justifyContent: "space-between", width: "100%" }}>
                                <span className="ins-ai-title">✦ Gemini AI Reply Assistant</span>
                                <div className="jdh-action-row">
                                  {replyDraft.trim() && (
                                    <button
                                      type="button"
                                      className="jdh-btn-ghost"
                                      style={{ height: 28, padding: "0 10px", fontSize: 11 }}
                                      disabled={suggestionLoading}
                                      onClick={() => void fetchThreadContext(selectedThread.threadId, true, { tone: aiTone, instruction: aiInstruction, polishDraft: replyDraft })}
                                    >
                                      Polish Draft
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    className="ins-ai-btn"
                                    disabled={suggestionLoading}
                                    onClick={() => void fetchThreadContext(selectedThread.threadId, true, { tone: aiTone, instruction: aiInstruction })}
                                  >
                                    {suggestionLoading ? "Thinking..." : replyDraft ? "↻ Regenerate AI" : "✦ Generate AI Reply"}
                                  </button>
                                </div>
                              </div>
                              <div className="ins-quick-row">
                                {AI_TONES.map((t) => (
                                  <button
                                    key={t.id}
                                    type="button"
                                    className={`ins-tone-chip ${aiTone === t.id ? "is-active" : ""}`}
                                    disabled={suggestionLoading}
                                    onClick={() => {
                                      setAiTone(t.id);
                                      void fetchThreadContext(selectedThread.threadId, true, { tone: t.id, instruction: aiInstruction });
                                    }}
                                  >
                                    {t.label}
                                  </button>
                                ))}
                              </div>
                              <input
                                type="text"
                                className="ins-ai-input"
                                value={aiInstruction}
                                onChange={(e) => setAiInstruction(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter") {
                                    e.preventDefault();
                                    void fetchThreadContext(selectedThread.threadId, true, { tone: aiTone, instruction: aiInstruction });
                                  }
                                }}
                                placeholder="Optional instruction for AI (e.g. mention available tomorrow at 3 PM IST)..."
                              />
                            </div>

                            <div className="jdh-preset-caption" style={{ marginTop: 2 }}>1-Click Quick Templates</div>
                            <div className="ins-quick-row">
                              {QUICK_REPLIES.map((tpl) => (
                                <button
                                  key={tpl.label}
                                  type="button"
                                  className="fj-chip-btn"
                                  onClick={() => setReplyDraft(tpl.body)}
                                >
                                  {tpl.label}
                                </button>
                              ))}
                            </div>

                            {suggestionError && (
                              <div className="reply-suggestion-error" role="alert">
                                <span>{suggestionError}</span>
                                <button type="button" onClick={() => void fetchThreadContext(selectedThread.threadId, true)} disabled={suggestionLoading}>
                                  Retry
                                </button>
                              </div>
                            )}

                            <textarea
                              className="ins-reply-textarea"
                              value={replyDraft}
                              onChange={(e) => setReplyDraft(e.target.value)}
                              onKeyDown={handleKeyDown}
                              placeholder={suggestionLoading ? "Loading thread & generating AI draft..." : "Write your reply or click a quick template above... (Ctrl + Enter to send)"}
                              maxLength={10_000}
                              required
                            />

                            <div className="ins-reply-foot">
                              <span className="field-caption">
                                {replyDraft.length} / 10,000 chars · Press <strong>Ctrl + Enter</strong> to send
                              </span>
                              <div className="jdh-action-row">
                                {replyDraft && (
                                  <button type="button" className="jdh-btn-ghost" style={{ height: 34 }} onClick={() => setReplyDraft("")}>
                                    Clear
                                  </button>
                                )}
                                <button type="submit" className="jdh-btn-primary" style={{ height: 38 }} disabled={replySending || !replyDraft.trim()}>
                                  {replySending ? "Sending..." : "Send Reply in Thread"}
                                </button>
                              </div>
                            </div>
                          </form>
                        ) : (
                          <div className="ins-reply-box">
                            <span className="field-caption" style={{ textAlign: "center", padding: "10px 0" }}>
                              {selectedThread.replied
                                ? "You've already replied to the latest message — waiting for their next response."
                                : "No reply yet in this thread. Check back after they respond."}
                            </span>
                          </div>
                        )}
                      </>
                    )}
                  </div>
                </div>
              )}
            </section>
          </>
        )}
      </div>
    </main>
  );
}
