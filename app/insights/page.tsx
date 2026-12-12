"use client";

import { FormEvent, useCallback, useEffect, useMemo, useState } from "react";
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

export default function InsightsPage() {
  const [insights, setInsights] = useState<GmailInsight[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [connected, setConnected] = useState<boolean | null>(null);
  const [storageWarning, setStorageWarning] = useState("");
  const [roleFilter, setRoleFilter] = useState<OutreachRole | "all">("all");
  const [statusFilter, setStatusFilter] = useState<"all" | "replied" | "awaiting" | "referral">("all");
  const [outcomeFilter, setOutcomeFilter] = useState<"all" | ReplyStatus>("all");
  const [replyThreadId, setReplyThreadId] = useState("");
  const [replyMessages, setReplyMessages] = useState<ThreadMessage[]>([]);
  const [replyRecipient, setReplyRecipient] = useState("");
  const [replyDraft, setReplyDraft] = useState("");
  const [replySending, setReplySending] = useState(false);
  const [suggestionLoading, setSuggestionLoading] = useState(false);
  const [suggestionError, setSuggestionError] = useState("");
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
    () => roleFilter === "all" ? insights : insights.filter((item) => item.role === roleFilter),
    [insights, roleFilter],
  );
  const filteredInsights = useMemo(
    () => roleInsights.filter((item) => {
      if (statusFilter === "replied" && !item.replied) return false;
      if (statusFilter === "awaiting" && item.replied) return false;
      if (statusFilter === "referral" && item.replyStatus !== "Referral") return false;
      return outcomeFilter === "all" || item.replyStatus === outcomeFilter;
    }),
    [outcomeFilter, roleInsights, statusFilter],
  );
  const replyCount = roleInsights.filter((item) => item.replied).length;
  const positiveCount = roleInsights.filter((item) => item.replyStatus === "Positive").length;
  const referralCount = roleInsights.filter((item) => item.replyStatus === "Referral").length;
  const responseRate = roleInsights.length ? Math.round((replyCount / roleInsights.length) * 100) : 0;
  const previousMessage = [...replyMessages].reverse().find((message) => !message.isMine);

  async function getReplySuggestion(threadId: string) {
    setSuggestionLoading(true);
    setSuggestionError("");
    try {
      const response = await fetch("/api/insights/suggest-reply", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ threadId }),
      });
      const data: { suggestion?: string; messages?: ThreadMessage[]; replyTo?: string; error?: string } = await response.json();
      if (Array.isArray(data.messages)) setReplyMessages(data.messages);
      if (typeof data.replyTo === "string") setReplyRecipient(data.replyTo);
      if (!response.ok || !data.suggestion) {
        throw new Error(data.error || "Could not generate a reply suggestion.");
      }
      setReplyDraft(data.suggestion);
    } catch (reason) {
      setSuggestionError(reason instanceof Error ? reason.message : "Could not generate a reply suggestion.");
    } finally {
      setSuggestionLoading(false);
    }
  }

  function openReply(threadId: string) {
    setReplyThreadId(threadId);
    setReplyMessages([]);
    setReplyRecipient("");
    setReplyDraft("");
    setReplyError("");
    setReplyNotice("");
    void getReplySuggestion(threadId);
  }

  async function sendReply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!replyThreadId || !replyDraft.trim()) return;

    setReplySending(true);
    setReplyError("");
    setReplyNotice("");
    try {
      const response = await fetch("/api/insights/reply", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ threadId: replyThreadId, body: replyDraft }),
      });
      const data: { error?: string } = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not send this reply.");

      setReplyNotice("Reply sent in the existing Gmail conversation.");
      setReplyDraft("");
      setReplyThreadId("");
      setReplyMessages([]);
      setReplyRecipient("");
      setInsights((current) => current.map((item) =>
        item.threadId === replyThreadId ? { ...item, canReply: false } : item,
      ));
    } catch (reason) {
      setReplyError(reason instanceof Error ? reason.message : "Could not send this reply.");
    } finally {
      setReplySending(false);
    }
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

        <section className="feature-hero insights-hero">
          <p className="eyebrow"><span className="eyebrow-mark" /> OUTREACH ANALYSIS</p>
          <h1>Know what happens<br /><span>after you send.</span></h1>
          <p>Review replies to messages sent through Smart Mail. Filter conversations by the outreach role recorded for each message.</p>
          <div className="manual-source-note">
            We check up to 50 recent conversation threads sent through this app. Replies you send here stay in the Gmail conversation. Reply labels are keyword-based hints, not a definitive interpretation.
          </div>
        </section>

        <section className="feature-card insights-card">
          <div className="feature-heading insights-heading">
            <div><p className="eyebrow">GMAIL THREADS</p><h2>Reply overview</h2></div>
            <div className="insights-controls">
              <select aria-label="Filter insights by role" value={roleFilter} onChange={(event) => setRoleFilter(event.target.value as OutreachRole | "all")}>
                <option value="all">All roles</option>
                {OUTREACH_ROLES.map((role) => <option value={role.id} key={role.id}>{role.label}</option>)}
              </select>
              <select aria-label="Filter by response status" value={statusFilter} onChange={(event) => setStatusFilter(event.target.value as typeof statusFilter)}>
                <option value="all">All conversations</option>
                <option value="replied">Replies received</option>
                <option value="awaiting">Awaiting reply</option>
                <option value="referral">Referral replies</option>
              </select>
              <select aria-label="Filter by reply type" value={outcomeFilter} onChange={(event) => setOutcomeFilter(event.target.value as typeof outcomeFilter)}>
                <option value="all">All reply types</option>
                <option value="Referral">Referral</option>
                <option value="Positive">Positive</option>
                <option value="Not a fit">Not a fit</option>
                <option value="Needs review">Needs review</option>
              </select>
              <button className="export-button" type="button" onClick={() => void loadInsights()} disabled={loading}>
                {loading ? "Refreshing..." : "Refresh"}
              </button>
            </div>
          </div>

          {replyNotice && <p className="reply-global-notice" role="status">{replyNotice}</p>}
          {replyError && <p className="reply-global-error" role="alert">{replyError}</p>}
          {storageWarning && <p className="insights-storage-warning" role="status">{storageWarning}</p>}

          {error && (
            <div className="insights-error" role="alert">
              <p>{error}</p>
              {connected === false && error.toLowerCase().includes("connect gmail") && (
                <a className="primary-button" href="/api/auth">Connect Gmail</a>
              )}
              {error.toLowerCase().includes("reconnect") && <a className="primary-button" href="/api/auth">Reconnect Gmail</a>}
            </div>
          )}

          {!error && (
            <>
              <div className="insights-stats">
                <div><span>Tracked sends</span><strong>{roleInsights.length}</strong></div>
                <div><span>Replies found</span><strong>{replyCount}</strong></div>
                <div><span>Positive responses</span><strong>{positiveCount}</strong></div>
                <div><span>Reply rate</span><strong>{responseRate}%</strong></div>
                <div><span>Referral replies</span><strong>{referralCount}</strong></div>
              </div>

              {loading ? (
                <div className="jobs-empty"><span className="loading-spinner" /><span>Checking recent outreach threads...</span></div>
              ) : filteredInsights.length === 0 ? (
                <div className="jobs-empty">
                  <strong>{insights.length === 0 ? "No tracked outreach yet" : "No conversations match these filters"}</strong>
                  <span>{insights.length === 0
                    ? "Messages sent from the Outreach page will appear here once send history is saved."
                    : "Change the role or reply filters to see more conversations."}</span>
                </div>
              ) : (
                <div className="insight-list">
                  {filteredInsights.map((item, index) => (
                    <article className="insight-entry" key={`${item.recipient}-${item.sentAt}-${index}`}>
                      <div className="insight-entry-heading">
                        <div>
                          <span className={`role-pill ${item.role}`}>{OUTREACH_ROLES.find((role) => role.id === item.role)?.label}</span>
                          <h3>{item.recipient}</h3>
                          <p>{item.subject}</p>
                        </div>
                        <span className={`reply-status ${item.replied ? "has-reply" : "no-reply"}`}>
                          {item.replyStatus || "Awaiting reply"}
                        </span>
                      </div>
                      <div className="insight-entry-meta">
                        <span>Sent {new Date(item.sentAt).toLocaleDateString()}</span>
                        {item.replyAt && <span>Reply {new Date(item.replyAt).toLocaleDateString()}</span>}
                      </div>
                      {item.replied && (
                        <div className="reply-preview">
                          <div className="reply-preview-heading">
                            <strong>{item.replyFrom || "Reply received"}</strong>
                            {item.canReply ? (
                              <button
                                className="reply-action-button"
                                type="button"
                                onClick={() => {
                                  if (replyThreadId === item.threadId) {
                                    setReplyThreadId("");
                                    setReplyMessages([]);
                                    setReplyRecipient("");
                                    setSuggestionError("");
                                  } else {
                                    openReply(item.threadId);
                                  }
                                }}
                                disabled={suggestionLoading}
                              >
                                {replyThreadId === item.threadId ? "Close" : "Reply"}
                              </button>
                            ) : <span className="reply-waiting-label">Waiting for their next reply</span>}
                          </div>
                          {replyThreadId !== item.threadId && (
                            <p className="reply-snippet">{item.replySnippet || "Gmail found a reply in this conversation. Open Gmail to read the full message."}</p>
                          )}
                          {replyThreadId === item.threadId && (
                            <>
                              <div className="reply-target-card">
                                <span className="reply-target-label">TO</span>
                                <div className="reply-target-copy">
                                  <strong>{replyRecipient || (suggestionLoading ? item.recipient : "Reply address unavailable")}</strong>
                                  <span>Replying in this Gmail thread</span>
                                </div>
                                <span className="reply-target-thread">Existing thread</span>
                              </div>
                              <article className="reply-previous-message" aria-label="Latest message received">
                                <div className="reply-previous-message-heading">
                                  <span>PREVIOUS MESSAGE</span>
                                  {previousMessage?.date && (
                                    <time dateTime={previousMessage.date}>
                                      {new Date(previousMessage.date).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}
                                    </time>
                                  )}
                                </div>
                                <p className="reply-previous-message-from">
                                  From <strong>{previousMessage?.from || item.replyFrom || "Message sender"}</strong>
                                </p>
                                <p className="reply-previous-message-body">
                                  {previousMessage?.text || (suggestionLoading ? "Loading the latest message..." : "The latest message could not be loaded.")}
                                </p>
                              </article>
                              <form className="inline-reply-form" onSubmit={sendReply}>
                                <div className="reply-composer-heading">
                                  <label htmlFor={`reply-${item.threadId}`}>Your reply</label>
                                  <span>EDIT BEFORE SENDING</span>
                                </div>
                                <p className="reply-ai-note">Gemini uses this conversation to suggest a draft. Review and edit it before sending.</p>
                                {suggestionLoading && <p className="reply-suggestion-loading" role="status">Preparing a reply suggestion...</p>}
                                {suggestionError && (
                                  <div className="reply-suggestion-error" role="alert">
                                    <span>{suggestionError}</span>
                                    <button
                                      type="button"
                                      onClick={() => void getReplySuggestion(item.threadId)}
                                      disabled={suggestionLoading}
                                    >
                                      Try again
                                    </button>
                                  </div>
                                )}
                                <textarea
                                  id={`reply-${item.threadId}`}
                                  value={replyDraft}
                                  onChange={(event) => setReplyDraft(event.target.value)}
                                  placeholder={suggestionLoading ? "Waiting for Gemini..." : "Edit the suggestion or write your reply..."}
                                  maxLength={10_000}
                                  required
                                />
                                <div className="inline-reply-actions">
                                  <span>Sent in this Gmail thread</span>
                                  <button className="primary-button" type="submit" disabled={replySending || suggestionLoading || !replyDraft.trim()}>
                                    {replySending ? "Sending..." : "Send reply"}
                                  </button>
                                </div>
                              </form>
                            </>
                          )}
                        </div>
                      )}
                    </article>
                  ))}
                </div>
              )}
            </>
          )}
        </section>
      </div>
    </main>
  );
}
