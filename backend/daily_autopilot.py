from __future__ import annotations

import argparse
import asyncio
import html
import json
import os
import random
import re
import smtplib
import sqlite3
import sys
import urllib.error
import urllib.parse
import urllib.request
from contextlib import suppress
from datetime import datetime, timezone
from email import encoders
from email.mime.base import MIMEBase
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from pathlib import Path
from typing import Any, Optional

if sys.platform == "win32":
    asyncio.set_event_loop_policy(asyncio.WindowsProactorEventLoopPolicy())

BASE_DIR = Path(__file__).resolve().parent
ROOT_DIR = BASE_DIR.parent
ENV_LOCAL = ROOT_DIR / ".env.local"
DB_PATH = BASE_DIR / "data" / "runs.db"
REPORTS_DIR = BASE_DIR / "data" / "reports"
RESUME_FALLBACK_DIR = BASE_DIR / "data" / "tmp_resumes"

sys.path.insert(0, str(BASE_DIR))

from job_matcher import parse_job_experience, title_matches_query  # noqa: E402
from models import NaukriSearchRequest  # noqa: E402
from naukri_automator import (  # noqa: E402
    NaukriBrowserManager,
    _evaluate_naukri_salary,
    refresh_naukri_profile,
    run_naukri_scrape_and_apply,
)
from scale_careers_scraper import scrape_scale_org_careers  # noqa: E402
from priority_portals_scraper import PRIORITY_PORTALS, scrape_priority_portals  # noqa: E402
from linkedin_safety import get_linkedin_cooldown_reason, trigger_linkedin_cooldown  # noqa: E402
from instahyre_automator import (  # noqa: E402
    _load_pending_instahyre_recruiters,
    run_instahyre_scrape_and_apply,
)
from scraper import BrowserManager  # noqa: E402
from storage import (  # noqa: E402
    init_db,
    list_applied_naukri_job_ids,
    upsert_naukri_application,
    utc_now_iso,
)

# ---------------------------------------------------------------------------
# Candidate & Target Defaults (Padavala Sai — Data Engineer, 0–1.5 yrs)
# ---------------------------------------------------------------------------

TARGET_ROLE = "Data Engineer"
USER_NAME = "Padavala Sai"
USER_EMAIL = "padavalasai851@gmail.com"           # Receives daily autopilot reports
OUTREACH_EMAIL = "sainaidua09@gmail.com"          # Sends outreach emails to hiring managers
USER_PHONE = "+91 8519960659"
MAX_EXP_MIN_ALLOWED = 1.5   # Reject roles whose MINIMUM experience > 1.5 yrs (e.g. 2+, 3-5, 5-8)
MAX_HIRING_EMAILS_PER_RUN = 10
MAX_NAUKRI_APPLY_PER_RUN = 10
MAX_LINKEDIN_HIRING_PEOPLE_PER_RUN = 25   # Hard cap: never collect >25 hiring people from LinkedIn per run
CLOUD_SCAN_URL = "https://gmail-email-sender-six.vercel.app/api/fresh-jobs/scan"


def _load_env_local() -> dict[str, str]:
    vals: dict[str, str] = {}
    if ENV_LOCAL.exists():
        for line in ENV_LOCAL.read_text(encoding="utf-8", errors="ignore").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            vals[k.strip()] = v.strip().strip('"').strip("'")
    return vals


def _find_resume_pdf() -> Optional[Path]:
    direct = RESUME_FALLBACK_DIR / "Padavala_Sai_Data_Engineer.pdf"
    if direct.exists():
        return direct
    if RESUME_FALLBACK_DIR.exists():
        matches = sorted(RESUME_FALLBACK_DIR.glob("*Data_Engineer*.pdf"))
        if matches:
            return matches[0]
        pdfs = sorted(RESUME_FALLBACK_DIR.glob("*.pdf"))
        if pdfs:
            return pdfs[0]
    return None


def _ensure_autopilot_tables() -> None:
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    with sqlite3.connect(DB_PATH, timeout=15.0) as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS autopilot_sent_emails (
                email TEXT PRIMARY KEY,
                company TEXT NOT NULL DEFAULT '',
                role_title TEXT NOT NULL DEFAULT '',
                source TEXT NOT NULL DEFAULT '',
                post_url TEXT NOT NULL DEFAULT '',
                sent_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS autopilot_sent_external (
                apply_url TEXT PRIMARY KEY,
                company TEXT NOT NULL DEFAULT '',
                title TEXT NOT NULL DEFAULT '',
                experience_text TEXT NOT NULL DEFAULT '',
                source TEXT NOT NULL DEFAULT '',
                sent_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS autopilot_runs (
                run_id TEXT PRIMARY KEY,
                started_at TEXT NOT NULL,
                finished_at TEXT,
                slot TEXT NOT NULL DEFAULT 'manual',
                dry_run INTEGER NOT NULL DEFAULT 0,
                summary_json TEXT NOT NULL DEFAULT '{}',
                report_path TEXT NOT NULL DEFAULT ''
            );
            """
        )
        conn.commit()


def _already_emailed(email: str) -> bool:
    with sqlite3.connect(DB_PATH, timeout=15.0) as conn:
        row = conn.execute(
            "SELECT 1 FROM autopilot_sent_emails WHERE LOWER(email) = LOWER(?)", (email.strip(),)
        ).fetchone()
    return row is not None


def _mark_emailed(email: str, company: str, role_title: str, source: str, post_url: str) -> None:
    with sqlite3.connect(DB_PATH, timeout=15.0) as conn:
        conn.execute(
            """
            INSERT OR IGNORE INTO autopilot_sent_emails (email, company, role_title, source, post_url, sent_at)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (email.strip().lower(), company, role_title, source, post_url, utc_now_iso()),
        )
        conn.commit()


def _already_reported_external(url: str) -> bool:
    with sqlite3.connect(DB_PATH, timeout=15.0) as conn:
        row = conn.execute(
            "SELECT 1 FROM autopilot_sent_external WHERE apply_url = ?", (url.strip(),)
        ).fetchone()
    return row is not None


def _mark_reported_external(url: str, company: str, title: str, exp_text: str, source: str) -> None:
    with sqlite3.connect(DB_PATH, timeout=15.0) as conn:
        conn.execute(
            """
            INSERT OR IGNORE INTO autopilot_sent_external (apply_url, company, title, experience_text, source, sent_at)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (url.strip(), company, title, exp_text, source, utc_now_iso()),
        )
        conn.commit()


def _is_strictly_relevant(title: str, exp_text: str, full_text: str) -> tuple[bool, str]:
    """Strict Data Engineer + 0–1.5 yrs check (rejects 2+, 3-5, 5-8, unrelated roles)."""
    if not title_matches_query(title or "", TARGET_ROLE):
        # For LinkedIn posts where title might be empty, check post body for Data Engineer
        if not title and "data engineer" not in (full_text or "").lower():
            return False, "Role not Data Engineer"
        if title:
            return False, f"Title mismatch ({title[:40]})"

    exp_info = parse_job_experience(f"{exp_text} {full_text}")
    j_min = exp_info.get("min_years")
    j_max = exp_info.get("max_years")
    if j_min is not None and j_min > MAX_EXP_MIN_ALLOWED:
        return False, f"Exp too high ({exp_info.get('text') or f'{j_min}+ yrs'})"
    if j_max is not None and j_max < 0:
        return False, "Invalid experience"
    return True, exp_info.get("text") or "Unspecified (0–1.5 yrs ok)"


def _is_bad_email(email: str) -> bool:
    low = email.strip().lower()
    if not re.match(r"^[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}$", low):
        return True
    bad_local = (
        "noreply", "no-reply", "donotreply", "example", "test", "support",
        "info@", "sales@", "billing", "privacy", "legal",
        "accessible", "accommodation", "disability", "security@", "abuse@",
    )
    if any(b in low for b in bad_local):
        return True
    bad_dom = ("sentry.io", "wixpress.com", "schema.org", "example.com", "naukri.com", "linkedin.com", "indeed.com")
    if any(low.endswith(d) for d in bad_dom):
        return True
    return False


def _send_gmail_smtp(
    *,
    env: dict[str, str],
    to_email: str,
    subject: str,
    html_body: str,
    plain_body: str,
    attachment_path: Optional[Path] = None,
    sender_override: Optional[str] = None,
    password_env_key: str = "GMAIL_APP_PASSWORD",
    sender_env_key: str = "GMAIL_SENDER_EMAIL",
) -> tuple[bool, str]:
    app_pw = (env.get(password_env_key) or os.environ.get(password_env_key) or "").replace(" ", "").strip()
    sender = (
        sender_override
        or env.get(sender_env_key)
        or os.environ.get(sender_env_key)
        or USER_EMAIL
    ).strip()
    if not app_pw:
        return False, f"{password_env_key} not set in .env.local for {sender} (skipped sending)."

    msg = MIMEMultipart("mixed")
    msg["From"] = f"{USER_NAME} <{sender}>"
    msg["Reply-To"] = sender
    msg["To"] = to_email
    msg["Subject"] = subject

    alt = MIMEMultipart("alternative")
    alt.attach(MIMEText(plain_body, "plain", "utf-8"))
    alt.attach(MIMEText(html_body, "html", "utf-8"))
    msg.attach(alt)

    if attachment_path and attachment_path.exists():
        part = MIMEBase("application", "pdf")
        part.set_payload(attachment_path.read_bytes())
        encoders.encode_base64(part)
        part.add_header("Content-Disposition", f'attachment; filename="{attachment_path.name}"')
        msg.attach(part)

    try:
        with smtplib.SMTP_SSL("smtp.gmail.com", 465, timeout=25) as srv:
            srv.login(sender, app_pw)
            srv.sendmail(sender, [to_email], msg.as_string())
        return True, "sent"
    except Exception as exc:
        return False, str(exc)[:220]


USER_LINKEDIN = "https://www.linkedin.com/in/padavala-sai-707969259/"


_PLACEHOLDER_COMPANIES = {
    "unknown", "unknown author", "hiring team", "linkedin post", "n/a", "na",
    "none", "null", "tbd", "confidential", "anonymous", "not specified", "company",
}

_PLACEHOLDER_JOB_IDS = {
    "required", "request", "recruiter", "remote", "none", "null", "unknown",
    "apply", "hiring", "na", "tbd", "optional", "experience", "resume",
}


def _clean_company(company: str) -> str:
    val = (company or "").strip()
    if not val or val.lower() in _PLACEHOLDER_COMPANIES:
        return ""
    if "unknown author" in val.lower() or "@naukri.com" in val.lower():
        return ""
    return val


def _clean_job_id(job_id: str) -> str:
    val = (job_id or "").strip().strip(":#-.")
    if not val or val.lower() in _PLACEHOLDER_JOB_IDS:
        return ""
    # Real job IDs contain at least one digit (prevents words like "REQUIRED" leaking in).
    if not re.search(r"\d", val):
        return ""
    if len(val) < 4 or len(val) > 28:
        return ""
    return val


def _extract_job_id(text: str, url: str) -> str:
    combined = f"{url} {text}"
    for m in re.finditer(r"(?:job[\s_-]?id|req(?:uisition)?[\s_-]?id|jk|jobid)\s*[:=#]\s*([A-Z0-9-]{4,24})", combined, re.I):
        cleaned = _clean_job_id(m.group(1))
        if cleaned:
            return cleaned
    for m2 in re.finditer(r"\b((?:JR|REQ|R-|JOB)[A-Z0-9-]{3,18})\b", combined):
        cleaned = _clean_job_id(m2.group(1))
        if cleaned:
            return cleaned
    m3 = re.search(r"jobs?/(\d{6,14})\b", url or "")
    if m3:
        return _clean_job_id(m3.group(1))
    return ""


def _compose_hiring_manager_email(
    role_title: str,
    company: str,
    contact_email: str = OUTREACH_EMAIL,
    job_id: str = "",
    job_url: str = "",
    template_mode: str = "auto",  # auto | job | general
) -> tuple[str, str, str]:
    co = _clean_company(company)
    rl = (role_title or "").strip() or "Data Engineer"
    jid = _clean_job_id(job_id)
    jurl = (job_url or "").strip()
    if jurl and "linkedin.com/feed" in jurl.lower():
        jurl = ""

    # Clean, consistent subject line requested by user
    subject = "Referral Request: Data Engineer Opportunities"

    use_job_template = (
        template_mode == "job"
        or (template_mode == "auto" and bool(co or jid or jurl))
    )

    if use_job_template:
        details_lines = []
        if co:
            details_lines.append(f"- Company: {co}")
        details_lines.append(f"- Position: {rl}")
        if jid:
            details_lines.append(f"- Job ID: {jid}")
        if jurl:
            details_lines.append(f"- Job URL: {jurl}")
        details_plain = "\n".join(details_lines)
        details_html = "".join(f"<li>{html.escape(line[2:])}</li>" for line in details_lines)
        company_phrase = f" at {co}" if co else ""
        company_phrase_html = f" at <strong>{html.escape(co)}</strong>" if co else ""

        plain = (
            "Hello,\n\n"
            "I hope you are doing well.\n\n"
            f"I came across an opportunity for the {rl} position{company_phrase} and wanted to reach out regarding this opening.\n\n"
            "I have nearly 1.5 years of experience in Data Engineering and am currently working at Infosys as a Digital Specialist Programmer. "
            "My technical experience includes Python, SQL, PySpark, Databricks, Azure Data Factory, and building scalable ETL/ELT pipelines.\n\n"
            f"Job Details:\n{details_plain}\n\n"
            "I would be grateful if you could consider referring me for this opportunity. I have attached my updated resume for your reference.\n\n"
            "Thank you for your valuable time and support. I really appreciate your consideration.\n\n"
            "Best regards,\n"
            "Padavala Sai\n"
            "Data Engineer\n"
            "Phone: 8519960659\n"
            f"LinkedIn: {USER_LINKEDIN}\n"
        )
        html_body = (
            "<div style='font-family:Inter,Arial,sans-serif;font-size:14px;line-height:1.6;color:#1e293b;'>"
            "<p>Hello,</p>"
            "<p>I hope you are doing well.</p>"
            f"<p>I came across an opportunity for the <strong>{html.escape(rl)}</strong> position{company_phrase_html} and wanted to reach out regarding this opening.</p>"
            "<p>I have nearly 1.5 years of experience in Data Engineering and am currently working at Infosys as a Digital Specialist Programmer. "
            "My technical experience includes Python, SQL, PySpark, Databricks, Azure Data Factory, and building scalable ETL/ELT pipelines.</p>"
            f"<p><strong>Job Details:</strong></p><ul style='margin-top:4px;'>{details_html}</ul>"
            "<p>I would be grateful if you could consider referring me for this opportunity. I have attached my updated resume for your reference.</p>"
            "<p>Thank you for your valuable time and support. I really appreciate your consideration.</p>"
            f"<p>Best regards,<br/><strong>Padavala Sai</strong><br/>Data Engineer<br/>Phone: 8519960659<br/>"
            f"LinkedIn: <a href='{USER_LINKEDIN}'>{USER_LINKEDIN}</a></p>"
            "</div>"
        )
        return subject, plain, html_body

    # General Data Engineer template (matches MESSAGE_TEMPLATES["data-engineer"] verbatim)
    plain = (
        "Hello,\n\n"
        "I hope you are doing well.\n\n"
        "I am reaching out to explore potential Data Engineer opportunities at your organization. "
        "I have nearly 1.5 years of experience in Data Engineering and am currently working at Infosys as a Digital Specialist Programmer.\n\n"
        "I have hands-on experience with Python, SQL, PySpark, Databricks, Azure Data Factory, and building ETL/ELT pipelines.\n\n"
        "I would be grateful if you could let me know about any suitable openings or consider referring me for relevant opportunities. "
        "I have attached my updated resume for your reference.\n\n"
        "Thank you for your time and support. I really appreciate your consideration.\n\n"
        "Best regards,\n"
        "Padavala Sai\n"
        "Data Engineer\n"
        "Phone: 8519960659\n"
        f"LinkedIn: {USER_LINKEDIN}\n"
    )
    html_body = (
        "<div style='font-family:Inter,Arial,sans-serif;font-size:14px;line-height:1.6;color:#1e293b;'>"
        "<p>Hello,</p>"
        "<p>I hope you are doing well.</p>"
        "<p>I am reaching out to explore potential Data Engineer opportunities at your organization. "
        "I have nearly 1.5 years of experience in Data Engineering and am currently working at Infosys as a Digital Specialist Programmer.</p>"
        "<p>I have hands-on experience with Python, SQL, PySpark, Databricks, Azure Data Factory, and building ETL/ELT pipelines.</p>"
        "<p>I would be grateful if you could let me know about any suitable openings or consider referring me for relevant opportunities. "
        "I have attached my updated resume for your reference.</p>"
        "<p>Thank you for your time and support. I really appreciate your consideration.</p>"
        f"<p>Best regards,<br/><strong>Padavala Sai</strong><br/>Data Engineer<br/>Phone: 8519960659<br/>"
        f"LinkedIn: <a href='{USER_LINKEDIN}'>{USER_LINKEDIN}</a></p>"
        "</div>"
    )
    return subject, plain, html_body


def _run_cloud_job_discovery() -> dict[str, Any]:
    payload = json.dumps({
        "role": TARGET_ROLE,
        "min_experience": 0,
        "max_experience": 1.5,
        "hours": 24,
        "location": "India",
        "include_remote_global": True,
        "strict_title_match": True,
        "exp_mode": "include-unspecified",
        "small_orgs_only": False,
    }).encode("utf-8")
    req = urllib.request.Request(
        CLOUD_SCAN_URL,
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=55) as resp:
            return json.loads(resp.read().decode("utf-8", errors="ignore"))
    except Exception as exc:
        return {"error": str(exc), "results": []}


def _ai_verify_job_match(
    *,
    env: dict[str, str],
    title: str,
    company: str,
    description: str,
    salary_text: str,
    exp_text: str,
) -> dict[str, Any]:
    """
    Uses Gemini AI to read the FULL job description and strictly verify:
    - Is this genuinely a Data Engineer / Analytics / ETL / Data Platform role?
    - Does experience fit 0–1.5 yrs (rejects 2+, 3+, 4+, 5+, senior, lead, staff, III, IV)?
    - Is annual salary >= 10 LPA (or unspecified)?
    """
    # Fast deterministic salary check first
    if salary_text:
        sal_ok, sal_reason = _evaluate_naukri_salary(salary_text, 10.0, True)
        if not sal_ok:
            return {"is_match": False, "exp_required": exp_text or "unknown", "match_score": 0, "reason": sal_reason}

    # Fast deterministic title rejection for obviously senior/numbered roles
    if re.search(r"\b(senior|sr\.?|staff|principal|lead|manager|director|architect|engineer\s*[345]|iii|iv|security\s+project|data\s+cent(?:re|er))\b", title, re.I):
        return {"is_match": False, "exp_required": exp_text or "unknown", "match_score": 0, "reason": f"Senior/unrelated title: {title}"}

    api_key = (env.get("GEMINI_API_KEY") or os.environ.get("GEMINI_API_KEY") or "").strip()
    if not api_key:
        ok, exp_lbl = _is_strictly_relevant(title, exp_text, description)
        return {"is_match": ok, "exp_required": exp_lbl, "match_score": 65 if ok else 0, "reason": "Rule-based check (no Gemini key)"}

    model = (env.get("GEMINI_MODEL") or os.environ.get("GEMINI_MODEL") or "gemini-2.5-flash").strip()
    prompt = (
        "You are a strict job-matching screener for this candidate:\n"
        "- Target Role: Data Engineer (also accepts Analytics Engineer, ETL Developer, Junior/Associate Data Engineer, Data Platform Engineer)\n"
        "- Candidate Experience: 0 to 1.5 years (currently Infosys, Digital Specialist Programmer)\n"
        "- Skills: Python, SQL, PySpark, Databricks, Azure Data Factory, ETL/ELT, Data Pipelines\n"
        "- Salary Rule: MUST be >= 10 LPA if INR salary is mentioned. If salary is NOT disclosed/unspecified, ACCEPT it.\n"
        "- Experience Rule: ACCEPT ONLY if the role accepts 0, 1, or 1.5 years (e.g., 0-1, 0-2, 1-2, 1-3, fresher, entry-level, OR experience not specified). "
        "STRICTLY REJECT if minimum required experience is 2+ years, 3+ years, 4+ years, 5+ years, senior, lead, staff, or Data Engineer II/III/IV requiring 2+ yrs.\n"
        "- Role Rule: STRICTLY REJECT unrelated roles (data center facilities/security, pure frontend/backend/QA/sales/support, Data Scientist PhD, ML Manager).\n\n"
        f"Job Title: {title}\n"
        f"Company: {company}\n"
        f"Salary Text: {salary_text or 'Not specified'}\n"
        f"Experience Text: {exp_text or 'Not specified'}\n"
        f"Full Job Description:\n{(description or '')[:3800]}\n\n"
        "Respond with STRICT JSON ONLY (no markdown):\n"
        '{"is_match":true/false,"exp_required":"e.g. 0-2 yrs or Unspecified","salary_ok":true/false,"match_score":0-100,"reason":"max 14 words"}'
    )
    url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent?key={urllib.parse.quote(api_key)}"
    payload = json.dumps({"contents": [{"parts": [{"text": prompt}]}]}).encode("utf-8")
    req = urllib.request.Request(
        url, data=payload, headers={"Content-Type": "application/json"}, method="POST"
    )
    try:
        with urllib.request.urlopen(req, timeout=14) as resp:
            data = json.loads(resp.read().decode("utf-8", errors="ignore"))
        raw = (
            data.get("candidates", [{}])[0]
            .get("content", {})
            .get("parts", [{}])[0]
            .get("text", "")
            .strip()
        )
        m = re.search(r"\{[\s\S]*\}", raw)
        if not m:
            ok, exp_lbl = _is_strictly_relevant(title, exp_text, description)
            return {"is_match": ok, "exp_required": exp_lbl, "match_score": 55 if ok else 0, "reason": "Fallback rule check"}
        parsed = json.loads(m.group(0))
        is_ok = bool(parsed.get("is_match")) and parsed.get("salary_ok", True) is not False
        return {
            "is_match": is_ok,
            "exp_required": str(parsed.get("exp_required") or exp_text or "Unspecified"),
            "match_score": int(parsed.get("match_score") or (70 if is_ok else 0)),
            "reason": str(parsed.get("reason") or "")[:120],
        }
    except Exception:
        ok, exp_lbl = _is_strictly_relevant(title, exp_text, description)
        return {"is_match": ok, "exp_required": exp_lbl, "match_score": 55 if ok else 0, "reason": "Fallback rule check"}


def _source_priority(source_name: str) -> int:
    s = (source_name or "").lower()
    if "<10 applicants" in s:
        return 6  # Highest interview probability — always shown first!
    if any(k in s for k in ("linkedin", "naukri", "instahyre")):
        return 5
    if any(k in s for k in ("cutshort", "wellfound", "hirist", "indeed", "greenhouse", "lever", "ashby")):
        return 4
    if any(k in s for k in ("foundit", "weekday", "jobicy", "himalayas", "arbeitnow", "remotive", "remote ok")):
        return 3
    if "jooble" in s:
        return 2
    if "adzuna" in s:
        return 1  # Backup only — never crowds out priority portals
    return 2


def _build_report_html(report: dict[str, Any]) -> tuple[str, str]:
    now_ist = report["finished_at_ist"]
    slot = report["slot"]
    naukri_refresh = report["naukri_refresh"]
    naukri_applied = report["naukri_applied"]
    instahyre_applied = report.get("instahyre_applied") or []
    instahyre_recruiters = report.get("instahyre_recruiters") or []
    hm_emailed = report["hiring_managers_emailed"]
    ext_links = report["external_links"]
    warnings = report["warnings"]

    def _rows(items: list[str]) -> str:
        if not items:
            return "<tr><td style='padding:10px;color:#64748b;'>None this run.</td></tr>"
        return "".join(items)

    naukri_rows = [
        f"<tr><td style='padding:8px 10px;border-bottom:1px solid #e2e8f0;'><strong>{html.escape(j['title'])}</strong><br/>"
        f"<span style='color:#64748b;font-size:12px;'>{html.escape(j['company'])} &middot; {html.escape(j.get('exp',''))}</span></td>"
        f"<td style='padding:8px 10px;border-bottom:1px solid #e2e8f0;'><a href='{html.escape(j['url'])}'>Open JD</a></td></tr>"
        for j in naukri_applied
    ]
    instahyre_rows = [
        f"<tr><td style='padding:8px 10px;border-bottom:1px solid #e2e8f0;'><strong>{html.escape(j['title'])}</strong><br/>"
        f"<span style='color:#64748b;font-size:12px;'>{html.escape(j.get('company',''))} &middot; {html.escape(j.get('experience_text',''))} &middot; {html.escape(j.get('salary_text','Not disclosed'))}"
        + (f" &middot; Recruiter: {html.escape(j['recruiter_name'])}" if j.get("recruiter_name") else "")
        + f"</span></td>"
        f"<td style='padding:8px 10px;border-bottom:1px solid #e2e8f0;white-space:nowrap;'><a href='{html.escape(j.get('job_url','https://www.instahyre.com/candidate/opportunities/'))}'>Open JD</a></td></tr>"
        for j in instahyre_applied
    ]
    instahyre_rec_rows = []
    for r in instahyre_recruiters:
        r_name = str(r.get("name") or "Recruiter")
        r_comp = str(r.get("company") or "")
        r_title = str(r.get("title") or "Recruiter / Hiring Team")
        r_li = str(r.get("linkedin_url") or "").strip()
        if r_li:
            link_html = f"<a href='{html.escape(r_li)}' style='color:#0284c7;font-weight:700;'>Open LinkedIn &rarr;</a>"
        else:
            q = urllib.parse.quote(f"{r_name} {r_comp}".strip())
            link_html = f"<a href='https://www.linkedin.com/search/results/people/?keywords={q}' style='color:#4f46e5;font-weight:700;'>Search LinkedIn &rarr;</a>"
        instahyre_rec_rows.append(
            f"<tr><td style='padding:8px 10px;border-bottom:1px solid #e2e8f0;'><strong>{html.escape(r_name)}</strong>"
            + (f" <span style='color:#64748b;font-size:12px;'>({html.escape(r_comp)})</span>" if r_comp else "")
            + f"<br/><span style='color:#64748b;font-size:12px;'>{html.escape(r_title)}</span></td>"
            f"<td style='padding:8px 10px;border-bottom:1px solid #e2e8f0;white-space:nowrap;'>{link_html}</td></tr>"
        )
    hm_rows = [
        f"<tr><td style='padding:8px 10px;border-bottom:1px solid #e2e8f0;'><strong>{html.escape(h['email'])}</strong><br/>"
        f"<span style='color:#64748b;font-size:12px;'>{html.escape(h['company'])} &middot; {html.escape(h['role'])} ({html.escape(h['exp'])})</span></td>"
        f"<td style='padding:8px 10px;border-bottom:1px solid #e2e8f0;font-size:12px;'>{html.escape(h['status'])}</td></tr>"
        for h in hm_emailed
    ]
    ext_rows = [
        f"<tr><td style='padding:8px 10px;border-bottom:1px solid #e2e8f0;'>"
        f"<span style='display:inline-block;background:#eef2ff;color:#3730a3;font-size:11px;font-weight:800;padding:1px 6px;border-radius:6px;margin-right:6px;'>{e.get('score', 0)}%</span>"
        f"<strong>{html.escape(e['title'])}</strong><br/>"
        f"<span style='color:#64748b;font-size:12px;'>{html.escape(e['company'])} &middot; {html.escape(e['exp'])} &middot; {html.escape(e['source'])}</span>"
        + (f"<br/><span style='color:#059669;font-size:11.5px;'>AI check: {html.escape(e.get('reason',''))}</span>" if e.get("reason") else "")
        + f"</td>"
        f"<td style='padding:8px 10px;border-bottom:1px solid #e2e8f0;'><a href='{html.escape(e['url'])}' style='color:#4f46e5;font-weight:700;'>Apply &rarr;</a></td></tr>"
        for e in ext_links
    ]
    warn_html = ""
    if warnings:
        warn_html = (
            "<div style='background:#fffbeb;border:1px solid #fde68a;border-radius:10px;padding:12px;margin-top:16px;color:#92400e;'>"
            "<strong>Warnings / Action Needed:</strong><ul>"
            + "".join(f"<li>{html.escape(w)}</li>" for w in warnings)
            + "</ul></div>"
        )

    html_out = f"""
    <div style='font-family:Inter,Arial,sans-serif;max-width:720px;margin:0 auto;color:#0f172a;background:#f8fafc;padding:20px;border-radius:14px;'>
      <div style='background:linear-gradient(135deg,#0f172a,#312e81);color:#fff;padding:20px 24px;border-radius:12px;'>
        <div style='font-size:11px;letter-spacing:0.1em;text-transform:uppercase;opacity:0.8;'>Daily Job Autopilot &middot; {html.escape(slot)}</div>
        <h2 style='margin:6px 0 4px;'>Data Engineer (0&ndash;1.5 yrs) Report</h2>
        <div style='font-size:13px;opacity:0.9;'>Completed at {html.escape(now_ist)} IST</div>
      </div>

      <table style='width:100%;margin:16px 0;border-collapse:separate;border-spacing:8px 0;'>
        <tr>
          <td style='background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:12px;text-align:center;'>
            <div style='font-size:22px;font-weight:800;color:#4f46e5;'>{len(naukri_applied)}</div>
            <div style='font-size:11px;color:#64748b;'>Naukri Applied</div>
          </td>
          <td style='background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:12px;text-align:center;'>
            <div style='font-size:22px;font-weight:800;color:#7c3aed;'>{len(instahyre_applied)}</div>
            <div style='font-size:11px;color:#64748b;'>Instahyre Applied</div>
          </td>
          <td style='background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:12px;text-align:center;'>
            <div style='font-size:22px;font-weight:800;color:#059669;'>{len(hm_emailed)}</div>
            <div style='font-size:11px;color:#64748b;'>Hiring Mgrs Emailed</div>
          </td>
          <td style='background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:12px;text-align:center;'>
            <div style='font-size:22px;font-weight:800;color:#0284c7;'>{len(ext_links)}</div>
            <div style='font-size:11px;color:#64748b;'>External Links (0&ndash;1.5y)</div>
          </td>
        </tr>
      </table>

      <div style='background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:14px 16px;margin-bottom:14px;'>
        <strong>Naukri Resume Re-Upload &amp; Freshness:</strong> {html.escape(naukri_refresh)}
        <br/><strong>LinkedIn Hiring Managers/Posters Followed:</strong> {int(report.get('linkedin_followed_count', 0))}
        <br/><strong>Instahyre Recruiter LinkedIn Profiles Found:</strong> {len(instahyre_recruiters)}
      </div>

      <div style='background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:14px 16px;margin-bottom:14px;'>
        <h3 style='margin:0 0 8px;font-size:15px;'>1. Naukri Direct Jobs Applied ({len(naukri_applied)})</h3>
        <table style='width:100%;border-collapse:collapse;'>{_rows(naukri_rows)}</table>
      </div>

      <div style='background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:14px 16px;margin-bottom:14px;'>
        <h3 style='margin:0 0 8px;font-size:15px;'>2. Instahyre Jobs Applied ({len(instahyre_applied)})</h3>
        <table style='width:100%;border-collapse:collapse;'>{_rows(instahyre_rows)}</table>
      </div>

      <div style='background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:14px 16px;margin-bottom:14px;'>
        <h3 style='margin:0 0 8px;font-size:15px;'>3. Hiring Managers &amp; Recruiters LinkedIn Profiles ({len(instahyre_recruiters)} / max 25)</h3>
        <p style='margin:0 0 8px;font-size:11.5px;color:#64748b;'>Collected from LinkedIn ONLY for jobs found on Instahyre &amp; other portals (no LinkedIn job scraping, safe 9&ndash;15s delays).</p>
        <table style='width:100%;border-collapse:collapse;'>{_rows(instahyre_rec_rows)}</table>
      </div>

      <div style='background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:14px 16px;margin-bottom:14px;'>
        <h3 style='margin:0 0 8px;font-size:15px;'>4. Hiring Managers Reached Out ({len(hm_emailed)})</h3>
        <table style='width:100%;border-collapse:collapse;'>{_rows(hm_rows)}</table>
      </div>

      <div style='background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:14px 16px;margin-bottom:14px;'>
        <h3 style='margin:0 0 8px;font-size:15px;'>5. Strictly Matched Jobs &amp; External Links ({len(ext_links)})</h3>
        <table style='width:100%;border-collapse:collapse;'>{_rows(ext_rows)}</table>
      </div>

      <div style='background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:14px 16px;'>
        <h3 style='margin:0 0 8px;font-size:14px;'>Quick-Open Priority Portals (Fresh Data Engineer Searches)</h3>
        <div style='line-height:2.1;'>
          {"".join(f"<a href='{html.escape(p['search_url'])}' style='display:inline-block;margin:0 6px 6px 0;padding:4px 10px;border-radius:999px;background:#eef2ff;color:#3730a3;font-size:12px;font-weight:700;text-decoration:none;'>{'★' * int(p['priority'])} {html.escape(p['label'])}</a>" for p in PRIORITY_PORTALS)}
        </div>
      </div>

      {warn_html}
    </div>
    """

    plain = (
        f"Daily Job Autopilot Report ({slot}) — {now_ist} IST\n"
        f"Naukri Refresh: {naukri_refresh}\n"
        f"Naukri Applied: {len(naukri_applied)}\n"
        f"Instahyre Applied: {len(instahyre_applied)}\n"
        f"Instahyre Recruiter LinkedIn Profiles: {len(instahyre_recruiters)}\n"
        f"Hiring Managers Emailed: {len(hm_emailed)}\n"
        f"External Links (0-1.5 yrs Data Engineer): {len(ext_links)}\n\n"
        + ("Instahyre Recruiters:\n" + "\n".join(f"- {r.get('name','')} ({r.get('company','')}): {r.get('linkedin_url','')}" for r in instahyre_recruiters) + "\n\n" if instahyre_recruiters else "")
        + "External Links:\n"
        + "\n".join(f"- {e['title']} @ {e['company']} ({e['exp']}): {e['url']}" for e in ext_links)
    )
    return html_out, plain


async def _run_autopilot(slot: str, dry_run: bool, skip_browser: bool) -> dict[str, Any]:
    init_db()
    _ensure_autopilot_tables()
    env = _load_env_local()
    resume_pdf = _find_resume_pdf()
    warnings: list[str] = []
    naukri_applied: list[dict[str, str]] = []
    instahyre_applied: list[dict[str, Any]] = []
    instahyre_recruiters: list[dict[str, str]] = []
    hm_emailed: list[dict[str, str]] = []
    external_links: list[dict[str, str]] = []
    linkedin_followed_count = 0
    naukri_refresh_msg = "Skipped (morning-only resume refresh — runs only at 08:00 AM IST)."

    if not resume_pdf:
        warnings.append("Resume PDF not found in backend/data/tmp_resumes/ — outreach emails will send without attachment.")

    # ------------------------------------------------------------------
    # 1. Cloud Job Discovery Scan (12+ live API/ATS sources — always works!)
    # ------------------------------------------------------------------
    print("[Autopilot] Running Cloud Job Discovery scan (24h, Data Engineer, 0-1.5 yrs)...")
    cloud = _run_cloud_job_discovery()
    if cloud.get("error"):
        warnings.append(f"Cloud Job Discovery error: {cloud['error']}")
    cloud_results = cloud.get("results") or []
    print(f"[Autopilot] Cloud scan returned {len(cloud_results)} candidate jobs.")

    candidate_hm_emails: list[dict[str, str]] = []
    for j in cloud_results:
        if not j.get("is_matched", True):
            continue
        title = str(j.get("title") or "")
        company = str(j.get("company") or "Unknown")
        exp_txt = str(j.get("experience_required") or "")
        snippet = str(j.get("snippet") or "")
        ok, exp_label = _is_strictly_relevant(title, exp_txt, snippet)
        if not ok:
            continue
        apply_url = str(j.get("apply_url") or "")
        if apply_url and not _already_reported_external(apply_url):
            external_links.append({
                "title": title,
                "company": company,
                "exp": exp_label,
                "salary": str(j.get("salary") or ""),
                "description": snippet,
                "source": str(j.get("source_label") or j.get("source") or "Cloud"),
                "url": apply_url,
            })
        for em in (j.get("emails") or []):
            if not _is_bad_email(em) and not _already_emailed(em):
                candidate_hm_emails.append({
                    "email": em.strip().lower(),
                    "company": company,
                    "role": title,
                    "exp": exp_label,
                    "source": str(j.get("source_label") or "Job Discovery"),
                    "url": apply_url,
                    "job_id": _extract_job_id(snippet, apply_url),
                })

    # ------------------------------------------------------------------
    # 1A. Top-Priority Indian/Product Portals (Instahyre, Cutshort, Wellfound, Hirist, Indeed, Foundit, Weekday)
    # ------------------------------------------------------------------
    print("[Autopilot] Checking priority portals (Instahyre, Cutshort, Wellfound, Hirist, Indeed, Foundit, Weekday)...")
    try:
        pp_items, pp_counts = scrape_priority_portals(("data engineer",))
        print(f"[Autopilot] Priority portals found {len(pp_items)} listings: {pp_counts}")
        for pj in pp_items:
            u = str(pj.get("url") or "")
            if not u or _already_reported_external(u):
                continue
            external_links.append({
                "title": str(pj.get("title") or ""),
                "company": str(pj.get("company") or ""),
                "exp": str(pj.get("exp") or "Check full JD via AI"),
                "salary": "",
                "description": str(pj.get("description") or ""),
                "source": str(pj.get("source") or "Priority Portal"),
                "url": u,
            })
    except Exception as exc:
        warnings.append(f"Priority portals scan warning: {exc}")

    # ------------------------------------------------------------------
    # 1B. Scale & High-Growth Organizations Direct Career Pages (98 orgs)
    # ------------------------------------------------------------------
    print("[Autopilot] Scraping 95+ scale organizations' Greenhouse/Lever/Ashby career boards...")
    try:
        scale_jobs, orgs_scanned = scrape_scale_org_careers(max_age_hours=336)
        print(f"[Autopilot] Scale careers scan: {orgs_scanned} orgs checked → {len(scale_jobs)} candidate DE roles.")
        for sj in scale_jobs:
            u = str(sj.get("url") or "")
            if not u or _already_reported_external(u):
                continue
            external_links.append({
                "title": str(sj.get("title") or ""),
                "company": str(sj.get("company") or ""),
                "exp": "Check full JD via AI",
                "salary": "",
                "description": str(sj.get("description") or ""),
                "source": str(sj.get("source") or "Scale Careers"),
                "url": u,
            })
            for em in (sj.get("emails") or []):
                if not _is_bad_email(em) and not _already_emailed(em):
                    candidate_hm_emails.append({
                        "email": em,
                        "company": str(sj.get("company") or ""),
                        "role": str(sj.get("title") or "Data Engineer"),
                        "exp": "AI verifying",
                        "source": str(sj.get("source") or "Scale Careers"),
                        "url": u,
                        "job_id": str(sj.get("job_id") or ""),
                    })
    except Exception as exc:
        warnings.append(f"Scale careers scraper warning: {exc}")

    # ------------------------------------------------------------------
    # 2. Naukri Resume Re-upload + Direct Auto-Apply (0–1 yrs, >=10 LPA or unlisted)
    # ------------------------------------------------------------------
    if not skip_browser:
        naukri_mgr = NaukriBrowserManager()
        try:
            is_morning_slot = slot.startswith("morning") or slot == "manual"
            if dry_run:
                naukri_refresh_msg = (
                    f"Dry-run: would re-upload {resume_pdf.name if resume_pdf else 'resume'} & refresh headline."
                    if is_morning_slot
                    else "Skipped (morning-only resume refresh — runs only at 08:00 AM IST)."
                )
            elif is_morning_slot:
                print("[Autopilot] Morning slot: refreshing Naukri profile & re-uploading resume...")
                ref = await refresh_naukri_profile(
                    manager=naukri_mgr,
                    resume_path=str(resume_pdf) if resume_pdf else None,
                    toggle_headline_period=True,
                )
                naukri_refresh_msg = ref.get("message") or ("Refreshed" if ref.get("ok") else "Could not refresh")
                if not ref.get("ok"):
                    warnings.append(f"Naukri refresh: {naukri_refresh_msg}")
            else:
                naukri_refresh_msg = "Skipped (morning-only resume refresh — runs only at 08:00 AM IST)."
                print(f"[Autopilot] {naukri_refresh_msg}")

            if not dry_run:
                print("[Autopilot] Scraping & auto-applying on Naukri (Data Engineer, 0-1 yrs, >=10 LPA or unlisted)...")
                nreq = NaukriSearchRequest(
                    role=TARGET_ROLE,
                    location="India",
                    min_experience=0,
                    max_experience=1,
                    freshness_days=1,
                    strict_title_match=True,
                    exp_filter_mode="exclude-over",
                    min_salary_lpa=10.0,
                    include_unspecified_salary=True,
                    direct_apply_only=False,
                    mode="auto_direct",
                    max_jobs_to_scrape=60,
                    max_pages=4,
                    max_apply=MAX_NAUKRI_APPLY_PER_RUN,
                    min_delay=4.0,
                    max_delay=8.0,
                    use_ai_for_unknown=True,
                )
                stop_ev = asyncio.Event()
                resume_ev = asyncio.Event()

                async def _n_log(lvl: str, msg: str) -> None:
                    print(f"[Naukri:{lvl}] {msg}")
                    if lvl == "warn" and ("login" in msg.lower() or "captcha" in msg.lower() or "otp" in msg.lower()):
                        warnings.append(f"Naukri: {msg}")
                        stop_ev.set()

                async def _n_job(item: Any) -> None:
                    if item.status in ("applied", "ready_review", "external_saved", "failed"):
                        upsert_naukri_application(item)
                    if item.status == "applied":
                        naukri_applied.append({
                            "title": item.title,
                            "company": item.company,
                            "exp": item.experience_text,
                            "url": item.jd_url,
                        })
                    elif item.status == "external_saved" and item.external_url:
                        if not _already_reported_external(item.external_url):
                            external_links.append({
                                "title": item.title,
                                "company": item.company,
                                "exp": item.experience_text or "0-1 yrs",
                                "source": "Naukri External",
                                "url": item.external_url,
                            })

                async def _noop(*_args: Any) -> None:
                    return None

                await run_naukri_scrape_and_apply(
                    manager=naukri_mgr,
                    req=nreq,
                    already_applied_ids=list_applied_naukri_job_ids(),
                    stop_event=stop_ev,
                    resume_event=resume_ev,
                    on_log=_n_log,
                    on_job=_n_job,
                    on_screenshot=_noop,
                    on_status=_noop,
                )
        except Exception as exc:
            warnings.append(f"Naukri step error: {exc}")
        finally:
            await naukri_mgr.shutdown()

        # ------------------------------------------------------------------
        # 2B. Instahyre Auto-Apply (LinkedIn lookup happens ONCE in unified Step 3!)
        # ------------------------------------------------------------------
        try:
            print("[Autopilot] Scanning & auto-applying on Instahyre (Data Engineer, 0-1.5 yrs, >=10 LPA or unlisted)...")
            ih = await run_instahyre_scrape_and_apply(
                role=TARGET_ROLE,
                max_apply=12,
                min_salary_lpa=10.0,
                dry_run=dry_run,
                lookup_linkedin=False,
            )
            warnings.extend(ih.get("warnings") or [])
            instahyre_applied = list(ih.get("applied") or [])
            instahyre_recruiters = list(ih.get("recruiters") or [])
            for im in (ih.get("matched") or []):
                u = str(im.get("job_url") or "")
                if u and not _already_reported_external(u):
                    external_links.append({
                        "title": str(im.get("title") or ""),
                        "company": str(im.get("company") or ""),
                        "exp": str(im.get("experience_text") or "0-1.5 yrs"),
                        "salary": str(im.get("salary_text") or ""),
                        "description": "",
                        "source": "Instahyre",
                        "url": u,
                    })
        except Exception as exc:
            warnings.append(f"Instahyre step error: {exc}")

        # ------------------------------------------------------------------
        # 3. LinkedIn — STRICTLY HIRING MANAGERS / RECRUITERS ONLY!
        #    (NO LinkedIn job scraping, NO posts scan, NO auto-follow!)
        #    Covers Instahyre recruiters + hiring managers for non-LinkedIn jobs.
        #    Hard cap: MAX 25 hiring people per run, careful 9-15s human delay.
        # ------------------------------------------------------------------
        if not dry_run:
            li_cooldown = get_linkedin_cooldown_reason()
            if li_cooldown:
                print(f"[Autopilot] Skipping LinkedIn hiring-manager lookup: {li_cooldown}")
                warnings.append(li_cooldown)
            else:
                collected_li: list[dict[str, str]] = []
                seen_li_urls: set[str] = set()
                # Skip previously sent managers so every LinkedIn slot finds NEW people
                with suppress(Exception):
                    with sqlite3.connect(DB_PATH, timeout=10.0) as _conn:
                        for _row in _conn.execute("SELECT linkedin_url FROM digest_sent_managers").fetchall():
                            seen_li_urls.add(str(_row[0]).strip().lower().rstrip("/"))

                # Priority 1: Instahyre recruiters (current run + pending DB rows)
                pending_ih = _load_pending_instahyre_recruiters()
                ih_lookup_targets: list[dict[str, str]] = []
                seen_ih_key: set[str] = set()
                for r in [*instahyre_recruiters, *pending_ih]:
                    nm = str(r.get("name") or "").strip()
                    co = _clean_company(str(r.get("company") or ""))
                    if not nm or "recruiter" in nm.lower():
                        continue
                    if r.get("linkedin_url"):
                        u_norm = str(r["linkedin_url"]).strip().lower().rstrip("/")
                        if u_norm not in seen_li_urls:
                            seen_li_urls.add(u_norm)
                            collected_li.append({
                                "name": nm,
                                "company": co,
                                "title": str(r.get("title") or "Instahyre Recruiter"),
                                "linkedin_url": str(r["linkedin_url"]).strip(),
                            })
                        continue
                    rk = f"{nm.lower()}|{co.lower()}"
                    if rk not in seen_ih_key:
                        seen_ih_key.add(rk)
                        ih_lookup_targets.append({
                            "query": f"{nm} {co}".strip(),
                            "tag": "Instahyre Recruiter",
                            "fallback_name": nm,
                            "company": co,
                            "job_key": str(r.get("job_key") or ""),
                        })

                # Priority 2: Hiring managers / recruiters for matched jobs from OTHER platforms
                company_targets: list[dict[str, str]] = []
                seen_cos: set[str] = set()
                for job_item in [*naukri_applied, *instahyre_applied, *external_links]:
                    co = _clean_company(str(job_item.get("company") or ""))
                    src = str(job_item.get("source") or "Job Portal")
                    if not co or "linkedin" in src.lower():
                        continue
                    ck = co.lower()
                    if ck in seen_cos:
                        continue
                    seen_cos.add(ck)
                    company_targets.append({
                        "query": f"{co} technical recruiter data",
                        "tag": f"{src} Hiring Team",
                        "fallback_name": "",
                        "company": co,
                        "job_key": "",
                    })

                search_plan = [*ih_lookup_targets, *company_targets]
                li_mgr = BrowserManager()
                try:
                    ctx = await li_mgr.ensure_context()
                    page = ctx.pages[0] if ctx.pages else await ctx.new_page()
                    print(
                        f"[Autopilot] LinkedIn HIRING-MANAGERS-ONLY pass "
                        f"(NO job scraping; cap {MAX_LINKEDIN_HIRING_PEOPLE_PER_RUN} people; 9-15s human delay; "
                        f"{len(ih_lookup_targets)} Instahyre + {len(company_targets)} company targets)..."
                    )
                    for idx, tgt in enumerate(search_plan):
                        if len(collected_li) >= MAX_LINKEDIN_HIRING_PEOPLE_PER_RUN:
                            break
                        q = tgt["query"]
                        try:
                            await page.goto(
                                f"https://www.linkedin.com/search/results/people/?keywords={urllib.parse.quote(q)}",
                                wait_until="domcontentloaded",
                                timeout=28000,
                            )
                            await asyncio.sleep(random.uniform(3.5, 5.5))
                            cur = (page.url or "").lower()
                            if any(k in cur for k in ("/login", "/checkpoint", "/authwall")):
                                trigger_linkedin_cooldown("Login/checkpoint hit during hiring-manager lookup", hours=12.0)
                                warnings.append("LinkedIn login/checkpoint hit — activating 12h safety cooldown & stopping.")
                                break
                            max_from_page = 1 if tgt["job_key"] or tgt["fallback_name"] else 2
                            found_cards = await page.evaluate(
                                """(limit) => {
                                    const out = [];
                                    const links = Array.from(document.querySelectorAll('main a[href*="/in/"]'));
                                    const seen = new Set();
                                    for (const a of links) {
                                        const href = (a.getAttribute('href') || '').split('?')[0].replace(/\\/$/, '');
                                        if (!href.includes('/in/') || seen.has(href)) continue;
                                        const card = a.closest('li, div.entity-result, div[data-chameleon-result-urn]');
                                        const lines = card ? (card.innerText || '').split('\\n').map(s => s.trim()).filter(Boolean) : [];
                                        const name = (lines[0] || '').replace(/\\s*•.*$/, '').slice(0, 70);
                                        if (name && name.toLowerCase().includes('linkedin member')) continue;
                                        const hl = lines.find((ln, i) => i > 0 && ln.length > 8 && !/^\\d/.test(ln) && !ln.toLowerCase().includes('mutual connection')) || '';
                                        seen.add(href);
                                        out.push({
                                            url: href.startsWith('http') ? href : 'https://www.linkedin.com' + href,
                                            name,
                                            headline: hl.slice(0, 140),
                                        });
                                        if (out.length >= limit) break;
                                    }
                                    return out;
                                }""",
                                max_from_page,
                            )
                            for fc in (found_cards or []):
                                if len(collected_li) >= MAX_LINKEDIN_HIRING_PEOPLE_PER_RUN:
                                    break
                                u_raw = str(fc.get("url") or "").strip().rstrip("/")
                                u_low = u_raw.lower()
                                if not u_raw or u_low in seen_li_urls:
                                    continue
                                seen_li_urls.add(u_low)
                                person_name = str(fc.get("name") or tgt["fallback_name"] or "LinkedIn Profile").strip()
                                person_title = str(fc.get("headline") or tgt["tag"]).strip()
                                collected_li.append({
                                    "name": person_name,
                                    "company": tgt["company"],
                                    "title": f"{person_title} [{tgt['tag']}]",
                                    "linkedin_url": u_raw,
                                })
                                # Save resolved Instahyre recruiter LinkedIn URL back to SQLite!
                                if tgt["job_key"]:
                                    with suppress(Exception):
                                        with sqlite3.connect(DB_PATH, timeout=10.0) as _conn:
                                            _conn.execute(
                                                "UPDATE instahyre_applications SET recruiter_linkedin = ? WHERE job_key = ?",
                                                (u_raw, tgt["job_key"]),
                                            )
                                            _conn.commit()
                                for ir in instahyre_recruiters:
                                    if tgt["fallback_name"] and ir.get("name", "").lower() == tgt["fallback_name"].lower():
                                        ir["linkedin_url"] = u_raw
                        except Exception:
                            continue

                        if len(collected_li) < MAX_LINKEDIN_HIRING_PEOPLE_PER_RUN and idx < len(search_plan) - 1:
                            await asyncio.sleep(random.uniform(9.0, 15.0))
                except Exception as exc:
                    warnings.append(f"LinkedIn hiring-manager lookup error: {exc}")
                finally:
                    await li_mgr.shutdown()

                # Keep collected hiring managers (strictly capped at 25!) plus any unresolved Instahyre names for manual search
                final_people: list[dict[str, str]] = list(collected_li[:MAX_LINKEDIN_HIRING_PEOPLE_PER_RUN])
                existing_names = {p.get("name", "").lower() for p in final_people}
                for ir in instahyre_recruiters:
                    if len(final_people) >= MAX_LINKEDIN_HIRING_PEOPLE_PER_RUN:
                        break
                    nm = str(ir.get("name") or "").strip()
                    if nm and nm.lower() not in existing_names:
                        final_people.append(ir)
                        existing_names.add(nm.lower())
                instahyre_recruiters = final_people[:MAX_LINKEDIN_HIRING_PEOPLE_PER_RUN]
                print(f"[Autopilot] Collected {len(instahyre_recruiters)} hiring manager/recruiter profile(s) (cap {MAX_LINKEDIN_HIRING_PEOPLE_PER_RUN}).")

    # ------------------------------------------------------------------
    # 4. Email Relevant Hiring Managers (deduped + capped)
    # ------------------------------------------------------------------
    seen_batch: set[str] = set()
    for hm in candidate_hm_emails:
        if len(hm_emailed) >= MAX_HIRING_EMAILS_PER_RUN:
            break
        em = hm["email"]
        if em in seen_batch:
            continue
        seen_batch.add(em)
        outreach_sender = (env.get("GMAIL_OUTREACH_EMAIL") or OUTREACH_EMAIL).strip()
        subject, plain, body_html = _compose_hiring_manager_email(
            hm["role"],
            hm["company"],
            contact_email=outreach_sender,
            job_id=hm.get("job_id", ""),
            job_url=hm.get("url", ""),
        )
        if dry_run:
            hm_emailed.append({**hm, "status": "dry-run"})
            continue
        ok, status_msg = _send_gmail_smtp(
            env=env,
            to_email=em,
            subject=subject,
            html_body=body_html,
            plain_body=plain,
            attachment_path=resume_pdf,
            sender_override=outreach_sender,
            password_env_key="GMAIL_OUTREACH_APP_PASSWORD",
            sender_env_key="GMAIL_OUTREACH_EMAIL",
        )
        if ok:
            _mark_emailed(em, hm["company"], hm["role"], hm["source"], hm["url"])
            hm_emailed.append({**hm, "status": f"emailed from {outreach_sender}"})
        else:
            hm_emailed.append({**hm, "status": f"not sent: {status_msg[:70]}"})
            if "GMAIL_OUTREACH_APP_PASSWORD" in status_msg and not any("GMAIL_OUTREACH_APP_PASSWORD" in w for w in warnings):
                warnings.append(f"Add GMAIL_OUTREACH_APP_PASSWORD for {outreach_sender} in .env.local to send hiring-manager outreach emails.")

    # ------------------------------------------------------------------
    # 4B. Full AI Description Screening for External Links (0–1.5 yrs, >=10 LPA or unlisted)
    # ------------------------------------------------------------------
    dedup_raw_ext: list[dict[str, Any]] = []
    seen_ext: set[str] = set()
    for e in external_links:
        u = e["url"].strip()
        if not u or u in seen_ext:
            continue
        seen_ext.add(u)
        dedup_raw_ext.append(e)

    # Sort priority portals FIRST (5★ LinkedIn/Naukri/Instahyre → 4★ Cutshort/Wellfound/Hirist/Indeed/Scale → 1★ Adzuna last!)
    dedup_raw_ext.sort(key=lambda x: -_source_priority(str(x.get("source") or "")))

    print(f"[Autopilot] AI-reading full descriptions of {min(len(dedup_raw_ext), 55)} candidate jobs (priority portals first)...")
    verified_ext: list[dict[str, Any]] = []
    for e in dedup_raw_ext[:55]:
        verdict = _ai_verify_job_match(
            env=env,
            title=e.get("title", ""),
            company=e.get("company", ""),
            description=e.get("description", ""),
            salary_text=e.get("salary", ""),
            exp_text=e.get("exp", ""),
        )
        if not verdict["is_match"]:
            print(f"  [AI DROP] {e.get('title')} @ {e.get('company')} — {verdict['reason']}")
            continue
        print(f"  [AI KEEP {verdict['match_score']}%] {e.get('title')} @ {e.get('company')} ({verdict['exp_required']}) — {verdict['reason']}")
        verified_ext.append({
            "title": e["title"],
            "company": e["company"],
            "exp": verdict["exp_required"],
            "source": e["source"],
            "url": e["url"],
            "score": verdict["match_score"],
            "reason": verdict["reason"],
        })
        if not dry_run:
            _mark_reported_external(e["url"], e["company"], e["title"], verdict["exp_required"], e["source"])

    # Final sort: priority portals first, then highest AI match score
    verified_ext.sort(key=lambda x: (-_source_priority(str(x.get("source") or "")), -int(x.get("score") or 0)))
    dedup_ext = verified_ext

    # ------------------------------------------------------------------
    # 5. Build, Save & Email Complete Run Report to Padavala Sai
    # ------------------------------------------------------------------
    now_ist = datetime.now().strftime("%d %b %Y, %I:%M %p")
    report = {
        "slot": slot,
        "finished_at_ist": now_ist,
        "naukri_refresh": naukri_refresh_msg,
        "naukri_applied": naukri_applied,
        "instahyre_applied": instahyre_applied,
        "instahyre_recruiters": instahyre_recruiters,
        "hiring_managers_emailed": hm_emailed,
        "linkedin_followed_count": linkedin_followed_count,
        "external_links": dedup_ext[:40],
        "warnings": warnings,
    }
    html_report, plain_report = _build_report_html(report)
    REPORTS_DIR.mkdir(parents=True, exist_ok=True)
    report_file = REPORTS_DIR / f"autopilot_{datetime.now().strftime('%Y%m%d_%H%M')}_{slot}.html"
    report_file.write_text(html_report, encoding="utf-8")

    subject = (
        f"[Job Autopilot {slot}] {len(naukri_applied)} Naukri + {len(instahyre_applied)} Instahyre Applied | "
        f"{len(instahyre_recruiters)} Recruiters | {len(hm_emailed)} HMs | {len(dedup_ext)} External Links — {now_ist}"
    )
    if not dry_run:
        ok, msg = _send_gmail_smtp(
            env=env,
            to_email=USER_EMAIL,
            subject=subject,
            html_body=html_report,
            plain_body=plain_report,
        )
        print(f"[Autopilot] Report email to {USER_EMAIL}: ok={ok} ({msg})")
    else:
        print(f"[Autopilot] Dry-run complete. Report saved: {report_file}")

    with sqlite3.connect(DB_PATH, timeout=15.0) as conn:
        conn.execute(
            """
            INSERT INTO autopilot_runs (run_id, started_at, finished_at, slot, dry_run, summary_json, report_path)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (
                datetime.now().strftime("%Y%m%d%H%M%S"),
                utc_now_iso(),
                utc_now_iso(),
                slot,
                1 if dry_run else 0,
                json.dumps(report, ensure_ascii=False),
                str(report_file),
            ),
        )
        conn.commit()
    return report


def main() -> None:
    parser = argparse.ArgumentParser(description="Daily Data Engineer Job Autopilot")
    parser.add_argument("--slot", default="manual", help="morning-0800 | afternoon-1400 | evening-1700 | manual")
    parser.add_argument("--dry-run", action="store_true", help="Do not apply or send emails; save preview report")
    parser.add_argument("--skip-browser", action="store_true", help="Skip Playwright steps (cloud discovery only)")
    args = parser.parse_args()
    asyncio.run(_run_autopilot(args.slot, args.dry_run, args.skip_browser))


if __name__ == "__main__":
    main()
