"use client";

import { FormEvent, useEffect, useState } from "react";
import WorkspaceNav from "@/app/components/workspace-nav";
import { OutreachRole } from "@/lib/outreach";

type Resume = {
  role: OutreachRole;
  file_name: string;
  mime_type: string;
  file_size: number;
  uploaded_at: string;
};

type OutreachTemplate = {
  role: OutreachRole;
  subject: string;
  body: string;
  updated_at: string | null;
};

const ROLE_LABELS = {
  sde1: "SDE-1",
  "data-engineer": "Data Engineer",
  "ai-ml": "AI/ML Engineer",
};

export default function ResumesPage() {
  const [resumes, setResumes] = useState<Resume[]>([]);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [uploading, setUploading] = useState<OutreachRole | null>(null);
  const [templates, setTemplates] = useState<OutreachTemplate[]>([]);
  const [templatesLoading, setTemplatesLoading] = useState(true);
  const [templateError, setTemplateError] = useState("");
  const [savingTemplate, setSavingTemplate] = useState<OutreachRole | null>(null);

  async function loadResumes() {
    setLoading(true);
    setError("");
    try {
      const response = await fetch("/api/resumes", { cache: "no-store" });
      const data: { resumes?: Resume[]; error?: string } = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not load resumes.");
      setResumes(data.resumes || []);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not load resumes.");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { void loadResumes(); }, []);
  useEffect(() => {
    void loadTemplates();
  }, []);

  async function loadTemplates() {
    setTemplatesLoading(true);
    setTemplateError("");
    try {
      const response = await fetch("/api/outreach/templates", { cache: "no-store" });
      const data: { templates?: OutreachTemplate[]; error?: string } = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not load outreach templates.");
      setTemplates(data.templates || []);
    } catch (reason) {
      setTemplateError(reason instanceof Error ? reason.message : "Could not load outreach templates.");
    } finally {
      setTemplatesLoading(false);
    }
  }

  async function uploadResume(event: FormEvent<HTMLFormElement>, role: OutreachRole) {
    event.preventDefault();
    const form = event.currentTarget;
    const fileInput = form.elements.namedItem("resume") as HTMLInputElement | null;
    if (!fileInput?.files?.[0]) return;
    setUploading(role);
    setNotice("");
    setError("");
    const formData = new FormData();
    formData.set("role", role);
    formData.set("resume", fileInput.files[0]);
    try {
      const response = await fetch("/api/resumes", { method: "POST", body: formData });
      const data: { error?: string } = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not upload resume.");
      setNotice(`${ROLE_LABELS[role]} resume uploaded.`);
      form.reset();
      await loadResumes();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not upload resume.");
    } finally {
      setUploading(null);
    }
  }

  async function deleteResume(role: OutreachRole) {
    if (!window.confirm(`Remove the ${ROLE_LABELS[role]} resume?`)) return;
    setError("");
    setNotice("");
    const response = await fetch(`/api/resumes/${role}`, { method: "DELETE" });
    const data: { error?: string } = await response.json();
    if (!response.ok) {
      setError(data.error || "Could not remove resume.");
      return;
    }
    setNotice(`${ROLE_LABELS[role]} resume removed.`);
    await loadResumes();
  }

  function updateTemplate(role: OutreachRole, field: "subject" | "body", value: string) {
    setTemplates((current) => current.map((template) =>
      template.role === role ? { ...template, [field]: value } : template,
    ));
  }

  async function saveTemplate(event: FormEvent<HTMLFormElement>, template: OutreachTemplate) {
    event.preventDefault();
    setSavingTemplate(template.role);
    setTemplateError("");
    setNotice("");
    try {
      const response = await fetch("/api/outreach/templates", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(template),
      });
      const data: { template?: OutreachTemplate; error?: string } = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not save this outreach template.");
      if (!data.template) throw new Error("The template was saved but could not be reloaded.");
      const savedTemplate = data.template;
      setTemplates((current) => current.map((item) =>
        item.role === savedTemplate.role ? savedTemplate : item,
      ));
      setNotice(`${ROLE_LABELS[template.role]} extension template saved to your account.`);
    } catch (reason) {
      setTemplateError(reason instanceof Error ? reason.message : "Could not save this outreach template.");
    } finally {
      setSavingTemplate(null);
    }
  }

  function resumeFor(role: OutreachRole) {
    return resumes.find((resume) => resume.role === role);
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
          <p className="eyebrow"><span className="eyebrow-mark" /> RESUME LIBRARY</p>
          <h1>Keep the right resume<br /><span>ready for every role.</span></h1>
          <p>Store role-specific resumes and customize the subject, tags, and message used by extension-based outreach.</p>
        </section>
        <section className="feature-grid">
          {(["sde1", "data-engineer", "ai-ml"] as const).map((role) => {
            const resume = resumeFor(role);
            return (
              <article className="feature-card" key={role}>
                <div className="feature-heading">
                  <div><p className="eyebrow">{role === "sde1" ? "SOFTWARE" : role === "ai-ml" ? "AI / ML" : "DATA"}</p><h2>{ROLE_LABELS[role]} resume</h2></div>
                  {resume && <span className="feature-count">Configured</span>}
                </div>
                {resume ? (
                  <div className="resume-summary">
                    <strong>{resume.file_name}</strong>
                    <span>{Math.max(1, Math.round(resume.file_size / 1024))} KB · Uploaded {new Date(resume.uploaded_at).toLocaleDateString()}</span>
                    <button className="text-button" type="button" onClick={() => void deleteResume(role)}>Remove resume</button>
                  </div>
                ) : (
                  <p className="job-no-email">{loading ? "Checking saved resumes..." : "No resume uploaded yet."}</p>
                )}
                <form onSubmit={(event) => void uploadResume(event, role)}>
                  <label className="form-field" htmlFor={`resume-${role}`}>
                    <span className="field-heading"><span>{resume ? "Replace resume" : "Upload resume"}</span><span className="field-caption">PDF, DOC, or DOCX · 4 MB max</span></span>
                    <input id={`resume-${role}`} name="resume" type="file" accept=".pdf,.doc,.docx,application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document" required />
                  </label>
                  <button className="primary-button" type="submit" disabled={uploading === role}>
                    {uploading === role ? "Uploading..." : resume ? "Replace resume" : "Upload resume"}
                  </button>
                </form>
              </article>
            );
          })}
        </section>
        <section className="feature-card outreach-template-section" aria-label="Extension outreach templates">
          <div className="feature-heading">
            <div><p className="eyebrow">EXTENSION OUTREACH</p><h2>Role-specific email templates</h2></div>
            <span className="feature-count">Saved per account</span>
          </div>
          <p className="field-help">These templates are used when you start outreach from the Chrome extension. The Home composer keeps its existing templates.</p>
          <div className="template-tags">
            <strong>Supported dynamic tags</strong>
            <div className="template-tag-list">
              <code>{"{{company_name}}"}</code>
              <code>{"{{job_title}}"}</code>
              <code>{"{{job_id}}"}</code>
              <code>{"{{job_url}}"}</code>
            </div>
          </div>
          {templateError && <p className="reply-global-error" role="alert">{templateError}</p>}
          {templatesLoading ? (
            <p className="job-no-email">Loading your saved templates...</p>
          ) : templates.length === 0 ? (
            <p className="job-no-email">No role templates were returned.</p>
          ) : (
            <div className="template-editor-grid">
              {templates.map((template) => (
                <form className="template-editor-card" key={template.role} onSubmit={(event) => void saveTemplate(event, template)}>
                  <div className="feature-heading">
                    <div><p className="eyebrow">{template.role === "sde1" ? "SOFTWARE" : template.role === "ai-ml" ? "AI / ML" : "DATA"}</p><h3>{ROLE_LABELS[template.role]}</h3></div>
                  </div>
                  <label className="form-field">
                    <span className="field-heading"><span>Subject</span></span>
                    <input
                      value={template.subject}
                      maxLength={500}
                      required
                      onChange={(event) => updateTemplate(template.role, "subject", event.target.value)}
                    />
                  </label>
                  <label className="form-field">
                    <span className="field-heading"><span>Message content</span></span>
                    <textarea
                      className="template-body-input"
                      value={template.body}
                      maxLength={20_000}
                      required
                      onChange={(event) => updateTemplate(template.role, "body", event.target.value)}
                    />
                  </label>
                  {template.updated_at && <small className="template-updated">Last saved {new Date(template.updated_at).toLocaleString()}</small>}
                  <button className="primary-button" type="submit" disabled={savingTemplate !== null}>
                    {savingTemplate === template.role ? "Saving..." : "Save template"}
                  </button>
                </form>
              ))}
            </div>
          )}
        </section>
        {notice && <p className="reply-global-notice" role="status">{notice}</p>}
        {error && <p className="reply-global-error" role="alert">{error}</p>}
      </div>
    </main>
  );
}
