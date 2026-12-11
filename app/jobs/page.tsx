"use client";

import { FormEvent, useEffect, useMemo, useState } from "react";
import WorkspaceNav from "@/app/components/workspace-nav";
import {
  extractEmails,
  loadJobPosts,
  loadRecipients,
  OUTREACH_ROLES,
  OutreachRole,
  SavedJobPost,
  saveJobPosts,
  saveRecipients,
} from "@/lib/outreach";

export default function JobsPage() {
  const [posts, setPosts] = useState<SavedJobPost[]>([]);
  const [role, setRole] = useState<OutreachRole>("sde1");
  const [title, setTitle] = useState("");
  const [company, setCompany] = useState("");
  const [url, setUrl] = useState("");
  const [notes, setNotes] = useState("");
  const [filter, setFilter] = useState<OutreachRole | "all">("all");
  const [notice, setNotice] = useState("");

  useEffect(() => setPosts(loadJobPosts()), []);

  const filteredPosts = useMemo(
    () => filter === "all" ? posts : posts.filter((post) => post.role === filter),
    [filter, posts],
  );
  const extractedEmails = extractEmails(notes);

  function addPost(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url.trim());
    } catch {
      setNotice("Enter a complete post URL starting with https://.");
      return;
    }
    if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
      setNotice("Post links must use http or https.");
      return;
    }

    const post: SavedJobPost = {
      id: crypto.randomUUID(),
      role,
      title: title.trim(),
      company: company.trim(),
      url: parsedUrl.toString(),
      emails: extractedEmails,
      notes: notes.trim(),
      createdAt: new Date().toISOString(),
    };
    const updated = [post, ...posts];
    setPosts(updated);
    saveJobPosts(updated);
    setTitle("");
    setCompany("");
    setUrl("");
    setNotes("");
    setNotice(`Saved post${post.emails.length ? ` and found ${post.emails.length} email${post.emails.length === 1 ? "" : "s"}` : ""}.`);
  }

  function addEmailsToRecipients(post: SavedJobPost) {
    if (post.emails.length === 0) return;
    const recipients = loadRecipients();
    const known = new Set(recipients.map((email) => email.toLowerCase()));
    const additions = post.emails.filter((email) => !known.has(email.toLowerCase()));
    saveRecipients([...recipients, ...additions]);
    setNotice(
      additions.length > 0
        ? `Added ${additions.length} email${additions.length === 1 ? "" : "s"} to the recipient list.`
        : "Those email addresses are already in the recipient list.",
    );
  }

  function deletePost(id: string) {
    const updated = posts.filter((post) => post.id !== id);
    setPosts(updated);
    saveJobPosts(updated);
    setNotice("Post removed.");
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
          <p className="eyebrow"><span className="eyebrow-mark" /> JOB LEADS</p>
          <h1>Keep promising roles<br /><span>in one place.</span></h1>
          <p>Save SDE-1 and Data Engineer post links, keep the post text, and collect any email addresses explicitly listed there.</p>
          <div className="manual-source-note">
            LinkedIn posts are added manually: paste the public URL and post text. This workspace does not automatically scrape LinkedIn.
          </div>
        </section>

        <section className="feature-grid">
          <form className="feature-card job-form" onSubmit={addPost}>
            <div className="feature-heading">
              <div><p className="eyebrow">MANUAL IMPORT</p><h2>Save a job post</h2></div>
              <span className="feature-count">{posts.length} saved</span>
            </div>
            <label className="form-field" htmlFor="job-role">
              <span className="field-heading"><span>Job role</span></span>
              <select id="job-role" value={role} onChange={(event) => setRole(event.target.value as OutreachRole)}>
                {OUTREACH_ROLES.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
              </select>
            </label>
            <label className="form-field" htmlFor="job-title">
              <span className="field-heading"><span>Job title</span></span>
              <input id="job-title" value={title} onChange={(event) => setTitle(event.target.value)} placeholder="Software Engineer I" required maxLength={120} />
            </label>
            <label className="form-field" htmlFor="job-company">
              <span className="field-heading"><span>Company</span></span>
              <input id="job-company" value={company} onChange={(event) => setCompany(event.target.value)} placeholder="Company name" required maxLength={120} />
            </label>
            <label className="form-field" htmlFor="job-url">
              <span className="field-heading"><span>Post URL</span><span className="field-caption">LinkedIn or other job source</span></span>
              <input id="job-url" type="url" value={url} onChange={(event) => setUrl(event.target.value)} placeholder="https://www.linkedin.com/..." required />
            </label>
            <label className="form-field" htmlFor="job-notes">
              <span className="field-heading"><span>Post text / notes</span><span className="field-caption">Emails are detected from this text</span></span>
              <textarea id="job-notes" value={notes} onChange={(event) => setNotes(event.target.value)} placeholder="Paste the post text here..." />
            </label>
            <p className="extracted-email-note">
              {extractedEmails.length ? `Detected: ${extractedEmails.join(", ")}` : "No email address detected yet."}
            </p>
            <button className="primary-button" type="submit">Save job post</button>
            {notice && <p className="feature-notice" role="status">{notice}</p>}
          </form>

          <section className="feature-card saved-jobs" aria-labelledby="saved-jobs-title">
            <div className="feature-heading">
              <div><p className="eyebrow">YOUR COLLECTION</p><h2 id="saved-jobs-title">Saved posts</h2></div>
              <select aria-label="Filter saved posts" value={filter} onChange={(event) => setFilter(event.target.value as OutreachRole | "all")}>
                <option value="all">All roles</option>
                {OUTREACH_ROLES.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
              </select>
            </div>
            {filteredPosts.length === 0 ? (
              <div className="jobs-empty">
                <strong>No saved posts yet</strong>
                <span>Paste a post URL and its text to start your collection.</span>
              </div>
            ) : (
              <div className="job-list">
                {filteredPosts.map((post) => (
                  <article className="job-entry" key={post.id}>
                    <div className="job-entry-top">
                      <span className={`role-pill ${post.role}`}>{OUTREACH_ROLES.find((item) => item.id === post.role)?.label}</span>
                      <button className="text-button" type="button" onClick={() => deletePost(post.id)}>Remove</button>
                    </div>
                    <h3>{post.title}</h3>
                    <p className="job-company">{post.company}</p>
                    <a className="job-post-link" href={post.url} target="_blank" rel="noreferrer">Open original post</a>
                    {post.emails.length > 0 ? (
                      <div className="job-emails">
                        <strong>Emails in post</strong>
                        {post.emails.map((email) => <a href={`mailto:${email}`} key={email}>{email}</a>)}
                        <button className="add-lead-button" type="button" onClick={() => addEmailsToRecipients(post)}>Add to recipients</button>
                      </div>
                    ) : <p className="job-no-email">No email address was listed in the pasted text.</p>}
                    {post.notes && <details className="job-post-text"><summary>View saved post text</summary><p>{post.notes}</p></details>}
                    <time dateTime={post.createdAt}>{new Date(post.createdAt).toLocaleDateString()}</time>
                  </article>
                ))}
              </div>
            )}
          </section>
        </section>
      </div>
    </main>
  );
}
