"use client";

import { FormEvent, useCallback, useEffect, useRef, useState } from "react";
import WorkspaceNav from "@/app/components/workspace-nav";
import { OutreachRole } from "@/lib/outreach";

type Lead = {
  name: string;
  position: string;
  email: string;
  provenance: string;
  verificationStatus: string;
};

type PrepareResponse = {
  error?: string;
  providerErrors?: string[];
  job?: Record<string, unknown>;
  role?: OutreachRole;
  leads?: Lead[];
  subject?: string;
  draft?: string;
  resume?: Record<string, unknown> | null;
  excludedPreviouslyContacted?: number;
  searchStage?: "manager-and-talent" | "engineering-fallback" | "related-role-fallback";
  relatedTitlesSearched?: string[];
};

export default function PrepareOutreachPage() {
  const [loading, setLoading] = useState(true);
  const [preparing, setPreparing] = useState(false);
  const [searchAttempted, setSearchAttempted] = useState(false);
  const [error, setError] = useState("");
  const [providerErrors, setProviderErrors] = useState<string[]>([]);
  const [jobId, setJobId] = useState("");
  const autoSearchStarted = useRef(false);
  const [job, setJob] = useState<Record<string, unknown> | null>(null);
  const [role, setRole] = useState<OutreachRole | null>(null);
  const [leads, setLeads] = useState<Lead[]>([]);
  const [subject, setSubject] = useState("");
  const [draft, setDraft] = useState("");
  const [resume, setResume] = useState<Record<string, unknown> | null>(null);
  const [searchStage, setSearchStage] = useState<PrepareResponse["searchStage"]>();
  const [relatedTitlesSearched, setRelatedTitlesSearched] = useState<string[]>([]);
  const [selectedEmails, setSelectedEmails] = useState<string[]>([]);
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  const [notice, setNotice] = useState("");

  const prepare = useCallback(async (confirmed: boolean, requestedJobId = jobId) => {
    if (!requestedJobId) {
      setError("No captured job was provided.");
      return;
    }
    setPreparing(true);
    setSearchAttempted(true);
    setSent(false);
    setError("");
    setProviderErrors([]);
    setRelatedTitlesSearched([]);
    try {
      const response = await fetch("/api/outreach/prepare", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ jobId: requestedJobId, confirmed }),
      });
      const data: PrepareResponse = await response.json();
      setProviderErrors(data.providerErrors || []);
      setRelatedTitlesSearched(data.relatedTitlesSearched || []);
      setSearchStage(data.searchStage);
      if (!response.ok) throw new Error(data.error || "Could not prepare outreach.");
      setJob(data.job || null);
      setRole(data.role || null);
      setLeads(data.leads || []);
      setSubject(data.subject || "");
      setDraft(data.draft || "");
      setResume(data.resume || null);
      setSelectedEmails((data.leads || []).map((lead) => lead.email));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not prepare outreach.");
    } finally {
      setPreparing(false);
    }
  }, [jobId]);

  useEffect(() => {
    const searchParams = new URL(window.location.href).searchParams;
    const id = searchParams.get("jobId") || "";
    const shouldAutoSearch = searchParams.get("autoSearch") === "1";
    setJobId(id);
    setLoading(false);
    if (shouldAutoSearch && id && !autoSearchStarted.current) {
      autoSearchStarted.current = true;
      void prepare(true, id);
    }
  }, [prepare]);

  function toggleLead(email: string) {
    setSent(false);
    setSelectedEmails((current) =>
      current.includes(email) ? current.filter((item) => item !== email) : [...current, email],
    );
  }

  async function submitSend(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!role || selectedEmails.length === 0 || !subject.trim() || !draft.trim()) return;
    setSending(true);
    setSent(false);
    setError("");
    setNotice("");
    try {
      const form = new FormData();
      form.set("recipients", JSON.stringify(selectedEmails));
      form.set("role", role);
      form.set("resumeRole", role);
      form.set("allowPreviouslySent", "false");
      form.set("subject", subject);
      form.set("body", draft);
      const response = await fetch("/api/send", { method: "POST", body: form, credentials: "include" });
      const data: { sentCount?: number; error?: string } = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not send outreach.");
      setSent(true);
      setNotice(`Sent ${data.sentCount || 0} referral email${data.sentCount === 1 ? "" : "s"}.`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not send outreach.");
    } finally {
      setSending(false);
    }
  }

  if (loading) return null;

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
          <p className="eyebrow"><span className="eyebrow-mark" /> EXTENSION OUTREACH</p>
          <h1>Review captured contacts<br /><span>before outreach.</span></h1>
          <p>Provider credits may be used. The workflow searches managers and talent teams, then direct and description-matched related roles if no new contacts are available.</p>
        </section>
        {error && <p className="reply-global-error" role="alert">{error}</p>}
        {error && relatedTitlesSearched.length > 0 && (
          <p className="feature-notice" role="status">Related titles searched: {relatedTitlesSearched.join(", ")}</p>
        )}
        {leads.length === 0 ? (
          <section className="feature-card">
            <div className="feature-heading"><div><p className="eyebrow">CONTACT SEARCH</p><h2>Prepare outreach</h2></div></div>
            <button className="primary-button" type="button" disabled={preparing} onClick={() => void prepare(true)}>
              {preparing ? "Searching providers..." : searchAttempted ? "Search again" : "Confirm search and continue"}
            </button>
          </section>
        ) : (
          <section className="feature-grid">
            <article className="feature-card">
              <div className="feature-heading">
                <div><p className="eyebrow">CAPTURED JOB</p><h2>{String(job?.title || "")}</h2></div>
                <span className="feature-count">{role === "ai-ml" ? "AI/ML Engineer" : role === "data-engineer" ? "Data Engineer" : "SDE-1"}</span>
              </div>
              <p><strong>{String(job?.company || "")}</strong> · {String(job?.location || "")}</p>
              <p className="extracted-email-note">Company domain: {String(job?.company_domain || "not resolved")}</p>
              <p className="extracted-email-note">
                {searchStage === "related-role-fallback"
                  ? `No new manager, talent, or direct-engineer contacts were available. Related titles from the job description: ${relatedTitlesSearched.join(", ")}.`
                  : searchStage === "engineering-fallback"
                  ? "No new manager or talent-team contacts were available, so these are role-specific engineering contacts."
                  : "Contacts were found through the manager and talent-team search."}
              </p>
              {resume ? (
                <p className="extracted-email-note">Resume attached: {String(resume.file_name || "Saved resume")}</p>
              ) : (
                <p className="extracted-email-note">No matching resume is configured. <a href="/resumes">Upload one</a> before sending.</p>
              )}
              <div className="job-list">
                {leads.map((lead) => (
                  <label className="job-entry" key={lead.email}>
                    <input type="checkbox" checked={selectedEmails.includes(lead.email)} onChange={() => toggleLead(lead.email)} />
                    <strong>{lead.name}</strong>
                    <span>{lead.position || lead.email}</span>
                    <a href={`mailto:${lead.email}`} onClick={(event) => event.stopPropagation()}>{lead.email}</a>
                    <small>{lead.provenance} · {lead.verificationStatus}</small>
                  </label>
                ))}
              </div>
            </article>
            <form className="feature-card" onSubmit={submitSend}>
              <div className="feature-heading"><div><p className="eyebrow">FINAL REVIEW</p><h2>Email draft</h2></div></div>
              <label className="form-field">
                <span className="field-heading"><span>Subject</span></span>
                <input value={subject} onChange={(event) => setSubject(event.target.value)} required />
              </label>
              <label className="form-field">
                <span className="field-heading"><span>Message</span></span>
                <textarea value={draft} onChange={(event) => setDraft(event.target.value)} required />
              </label>
              <button className="primary-button" type="submit" disabled={sending || sent || selectedEmails.length === 0}>
                {sending ? "Sending..." : sent ? "Sent successfully" : `Send to ${selectedEmails.length} selected contact${selectedEmails.length === 1 ? "" : "s"}`}
              </button>
            </form>
          </section>
        )}
        {providerErrors.length > 0 && (
          <p className="feature-notice" role="status">{providerErrors.join(" · ")}</p>
        )}
        {notice && <p className="reply-global-notice" role="status">{notice}</p>}
      </div>
    </main>
  );
}
