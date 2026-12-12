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
          <p>Store separate resumes for SDE-1 and Data Engineer outreach. The job workflow will attach the matching resume automatically.</p>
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
        {notice && <p className="reply-global-notice" role="status">{notice}</p>}
        {error && <p className="reply-global-error" role="alert">{error}</p>}
      </div>
    </main>
  );
}
