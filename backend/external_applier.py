from __future__ import annotations

import asyncio
import base64
import json
import os
import random
import re
import urllib.error
import urllib.parse
import urllib.request
from contextlib import suppress
from pathlib import Path
from typing import Any, Awaitable, Callable, Optional
from urllib.parse import urlparse

from playwright.async_api import BrowserContext, Page, Playwright, async_playwright

from models import CandidateProfile, ExternalFieldAudit, QAEntry
from storage import find_best_qa_answer, get_candidate_profile, upsert_qa_entry, utc_now_iso
from workday_automator import is_workday_url

BASE_DIR = Path(__file__).resolve().parent
EXTERNAL_SESSION_DIR = BASE_DIR / "external_session"
TMP_RESUME_DIR = BASE_DIR / "data" / "tmp_resumes"
ROOT_ENV_LOCAL = BASE_DIR.parent / ".env.local"

LogCallback = Callable[[str, str], Awaitable[None]]
FieldCallback = Callable[[ExternalFieldAudit], Awaitable[None]]
ScreenshotCallback = Callable[[str], Awaitable[None]]
StatusCallback = Callable[[str], Awaitable[None]]


def _read_env_value(name: str) -> str:
    val = os.environ.get(name, "").strip()
    if val:
        return val
    if ROOT_ENV_LOCAL.exists():
        try:
            for line in ROOT_ENV_LOCAL.read_text(encoding="utf-8", errors="ignore").splitlines():
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, raw = line.split("=", 1)
                if k.strip() == name:
                    return raw.strip().strip('"').strip("'")
        except OSError:
            pass
    return ""


def detect_ats_platform(url: str) -> str:
    """Identifies the external ATS platform from a job application URL."""
    if is_workday_url(url):
        return "workday"
    try:
        host = (urlparse(url.strip()).hostname or "").lower()
    except ValueError:
        return "generic"
    if "greenhouse.io" in host:
        return "greenhouse"
    if "lever.co" in host:
        return "lever"
    if "ashbyhq.com" in host:
        return "ashby"
    if "smartrecruiters.com" in host:
        return "smartrecruiters"
    if "workable.com" in host:
        return "workable"
    if "icims.com" in host:
        return "icims"
    if "successfactors" in host or "jobs2web" in host:
        return "successfactors"
    if "zohorecruit" in host:
        return "zoho"
    if "taleo.net" in host:
        return "taleo"
    if "darwinbox" in host:
        return "darwinbox"
    return "generic"


def _is_skill_exp_q(ql: str) -> bool:
    if any(g in ql for g in ("total experience", "overall experience", "total years")):
        return False
    return bool(
        re.search(r"(?:years?|exp(?:erience)?)\s+(?:of|in|with|on|using)\s+[a-z0-9+#./-]+", ql)
        or re.search(
            r"\b(?:python|sql|pyspark|spark|databricks|azure|aws|gcp|kafka|airflow|snowflake|dbt|java|react|node|docker|kubernetes|etl|tableau|power\s*bi|pytorch|tensorflow|llm|genai|scala|hadoop|hive|redshift|bigquery|postgres|mysql|mongodb)\b",
            ql,
        )
    )


def _draft_external_answer_gemini(
    *,
    question: str,
    field_type: str,
    options: list[str],
    profile: Optional[CandidateProfile],
    company: str,
    job_title: str,
) -> Optional[str]:
    api_key = _read_env_value("GEMINI_API_KEY")
    if not api_key:
        return None
    model = _read_env_value("GEMINI_MODEL") or "gemini-2.5-flash"

    p_txt = ""
    if profile:
        p_txt = (
            f"Candidate: {profile.full_name} ({profile.first_name} {profile.last_name}), "
            f"Email: {profile.email}, Phone: {profile.phone_country_code} {profile.phone}, "
            f"City/State/Country: {profile.city}, {profile.state}, {profile.country}, "
            f"LinkedIn: {profile.linkedin_url}, GitHub: {profile.github_url}, Portfolio: {profile.portfolio_url}, "
            f"Current Title: {profile.current_title} at {profile.current_company}, "
            f"Total Experience: {profile.total_years_experience} years, "
            f"Notice Period: {profile.notice_period}, Current CTC: {profile.current_ctc}, Expected CTC: {profile.expected_ctc}, "
            f"Willing to relocate: {profile.willing_to_relocate}, Authorized to work: {profile.work_authorized}, "
            f"Needs sponsorship: {profile.requires_sponsorship}, "
            f"Skills: {', '.join(profile.skills[:25])}, Summary: {profile.summary[:450]}"
        )

    opt_line = f"Choices (return EXACTLY one choice verbatim): {', '.join(options[:12])}\n" if options else ""
    max_words = "1 sentence (under 40 words)" if field_type == "textarea" else "short direct value (under 15 words)"
    prompt = (
        f"You are filling an external job application form for '{job_title or 'this role'}' at '{company or 'the company'}'.\n"
        f"{p_txt}\n"
        f"Field Label / Question: {question}\n"
        f"Field Type: {field_type}\n"
        f"{opt_line}"
        f"Return ONLY a {max_words} — no markdown, no quotes, no preamble. "
        "For skill-years questions on skills listed above, give a realistic number <= total experience; if not listed, reply 0. "
        "For sensitive legal/disability/criminal/background questions NOT specified in the profile above, reply UNKNOWN."
    )
    url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent?key={urllib.parse.quote(api_key)}"
    payload = json.dumps({"contents": [{"parts": [{"text": prompt}]}]}).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=14) as resp:
            data = json.loads(resp.read().decode("utf-8", errors="ignore"))
        text = (
            data.get("candidates", [{}])[0]
            .get("content", {})
            .get("parts", [{}])[0]
            .get("text", "")
            .strip()
        )
        if not text or text.upper() == "UNKNOWN":
            return None
        return text.replace("\n", " ").strip()[:800]
    except (urllib.error.URLError, TimeoutError, ValueError, KeyError, IndexError):
        return None


def _resolve_external_field(
    *,
    label: str,
    field_type: str,
    options: list[str],
    profile: Optional[CandidateProfile],
    role: str,
    company: str,
    job_title: str,
    use_ai: bool,
) -> tuple[Optional[str], str, bool]:
    """Returns (value, source, needs_review). Auto-saves Gemini answers to shared Q&A memory."""
    ql = label.lower().strip()
    if not ql:
        return None, "manual", False

    # 1. Shared Q&A Memory (user-approved or previously Gemini-saved)
    qa = find_best_qa_answer(label, role)
    if qa and qa.answer.strip():
        return qa.answer.strip(), "qa_memory", False

    # 2. Deterministic Candidate Profile mappings
    if profile:
        if re.search(r"\b(first\s*name|given\s*name)\b", ql):
            v = profile.first_name.strip() or (profile.full_name.split()[0] if profile.full_name.strip() else "")
            if v:
                return v, "profile", False
        if re.search(r"\b(last\s*name|surname|family\s*name)\b", ql):
            parts = profile.full_name.split()
            v = profile.last_name.strip() or (parts[-1] if len(parts) > 1 else "")
            if v:
                return v, "profile", False
        if re.search(r"\b(full\s*name|your\s*name|candidate\s*name|^name$)\b", ql):
            if profile.full_name.strip():
                return profile.full_name.strip(), "profile", False
        if "email" in ql and profile.email.strip():
            return profile.email.strip(), "profile", False
        if any(k in ql for k in ("phone", "mobile", "contact number", "whatsapp")) and profile.phone.strip():
            if "country code" in ql:
                return profile.phone_country_code.strip() or "+91", "profile", False
            return profile.phone.strip(), "profile", False
        if "linkedin" in ql and profile.linkedin_url.strip():
            return profile.linkedin_url.strip(), "profile", False
        if "github" in ql and profile.github_url.strip():
            return profile.github_url.strip(), "profile", False
        if any(k in ql for k in ("portfolio", "website", "personal site")) and profile.portfolio_url.strip():
            return profile.portfolio_url.strip(), "profile", False
        if any(k in ql for k in ("current company", "current employer", "present company", "organization")) and profile.current_company.strip():
            return profile.current_company.strip(), "profile", False
        if any(k in ql for k in ("current title", "current role", "current designation")) and profile.current_title.strip():
            return profile.current_title.strip(), "profile", False
        if any(k in ql for k in ("current city", "city", "current location", "location", "residing")) and "relocate" not in ql and "preferred" not in ql:
            if profile.city.strip():
                loc_val = f"{profile.city}, {profile.country}" if (options or "location" in ql) and profile.country else profile.city
                return loc_val.strip(), "profile", False
        if "postal" in ql or "zip" in ql or "pin code" in ql or "pincode" in ql:
            if profile.postal_code.strip():
                return profile.postal_code.strip(), "profile", False
        if "state" in ql and "united states" not in ql and profile.state.strip():
            return profile.state.strip(), "profile", False
        if "country" in ql and profile.country.strip():
            return profile.country.strip(), "profile", False
        if "address" in ql and profile.address_line1.strip():
            return profile.address_line1.strip(), "profile", False
        if any(k in ql for k in ("current ctc", "current salary", "present ctc", "present salary")) and profile.current_ctc.strip():
            return profile.current_ctc.strip(), "profile", False
        if any(k in ql for k in ("expected ctc", "expected salary", "salary expectation", "desired compensation")) and profile.expected_ctc.strip():
            return profile.expected_ctc.strip(), "profile", False
        if "notice period" in ql or "how soon can you join" in ql or "joining" in ql:
            if profile.notice_period.strip():
                return profile.notice_period.strip(), "profile", False
        if "relocate" in ql and profile.willing_to_relocate.strip():
            return profile.willing_to_relocate.strip(), "profile", False
        if ("sponsor" in ql or "visa" in ql) and profile.requires_sponsorship.strip():
            return profile.requires_sponsorship.strip(), "profile", False
        if any(k in ql for k in ("authorized to work", "legally eligible", "work permit")) and profile.work_authorized.strip():
            return profile.work_authorized.strip(), "profile", False
        if (not _is_skill_exp_q(ql)) and any(k in ql for k in ("total experience", "overall experience", "years of experience", "how many years")):
            if profile.total_years_experience > 0:
                yrs = int(profile.total_years_experience) if float(profile.total_years_experience).is_integer() else profile.total_years_experience
                return str(yrs), "profile", False

    # 3. Skip ultra-sensitive legal/EEO fields unless explicitly answered in Q&A memory
    if any(k in ql for k in ("ssn", "aadhaar", "pan card", "passport number", "bank account", "password", "otp", "captcha", "verification code")):
        return None, "manual", True

    # 4. Gemini AI Draft — auto-save immediately to shared Q&A memory!
    if use_ai:
        draft = _draft_external_answer_gemini(
            question=label,
            field_type=field_type,
            options=options,
            profile=profile,
            company=company,
            job_title=job_title,
        )
        if draft:
            with suppress(Exception):
                upsert_qa_entry(
                    QAEntry(
                        question=label.strip()[:900],
                        answer=draft[:3900],
                        field_type="select" if field_type == "select" else ("radio" if field_type == "radio" else ("textarea" if field_type == "textarea" else "text")),
                        role=role or "*",
                    )
                )
            return draft, "ai_draft", False

    return None, "manual", True


class ExternalBrowserManager:
    """Dedicated persistent Chromium session for external career portals."""

    def __init__(self, session_dir: Path = EXTERNAL_SESSION_DIR) -> None:
        self.session_dir = session_dir
        self._lock = asyncio.Lock()
        self._playwright: Optional[Playwright] = None
        self._context: Optional[BrowserContext] = None

    def is_open(self) -> bool:
        if self._context is None:
            return False
        try:
            _ = self._context.pages
            return True
        except Exception:
            self._context = None
            return False

    async def get_context(self) -> BrowserContext:
        async with self._lock:
            if self.is_open() and self._context is not None:
                return self._context
            self.session_dir.mkdir(parents=True, exist_ok=True)
            if self._playwright is None:
                self._playwright = await async_playwright().start()
            self._context = await self._playwright.chromium.launch_persistent_context(
                user_data_dir=str(self.session_dir),
                headless=False,
                viewport={"width": 1366, "height": 860},
                args=["--disable-blink-features=AutomationControlled", "--no-sandbox"],
            )
            self._context.on("close", lambda _ctx=None: setattr(self, "_context", None))
            return self._context

    async def get_page(self) -> Page:
        ctx = await self.get_context()
        return ctx.pages[0] if ctx.pages else await ctx.new_page()

    async def shutdown(self) -> None:
        async with self._lock:
            if self._context is not None:
                with suppress(Exception):
                    await self._context.close()
                self._context = None
            if self._playwright is not None:
                with suppress(Exception):
                    await self._playwright.stop()
                self._playwright = None


async def _screenshot_b64(page: Page) -> Optional[str]:
    try:
        raw = await page.screenshot(type="jpeg", quality=60, full_page=False, timeout=8000)
        return base64.b64encode(raw).decode("ascii")
    except Exception:
        return None


def _materialize_resume(
    resume_path: Optional[str],
    resume_b64: Optional[str],
    resume_file_name: Optional[str],
) -> Optional[str]:
    if resume_path and Path(resume_path).exists():
        return resume_path
    if resume_b64:
        try:
            TMP_RESUME_DIR.mkdir(parents=True, exist_ok=True)
            safe = re.sub(r"[^a-zA-Z0-9._ -]", "_", (resume_file_name or "resume.pdf").strip()) or "resume.pdf"
            target = TMP_RESUME_DIR / safe
            target.write_bytes(base64.b64decode(resume_b64))
            return str(target)
        except Exception:
            return None
    return None


async def _detect_auth_or_captcha(page: Page) -> Optional[str]:
    try:
        result = await page.evaluate(
            """() => {
                const body = (document.body?.innerText || '').toLowerCase();
                if (document.querySelector('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="turnstile"], .g-recaptcha, .h-captcha')) {
                    return 'captcha';
                }
                if (body.includes('verify you are human') || body.includes('security check') || body.includes('enter otp') || body.includes('verification code')) {
                    return 'captcha';
                }
                const pwInput = document.querySelector('input[type="password"]');
                if (pwInput && pwInput.offsetParent !== null && !document.querySelector('input[type="file"]')) {
                    return 'login';
                }
                return null;
            }"""
        )
        return str(result) if result else None
    except Exception:
        return None


SCAN_FORM_JS = """() => {
    const out = [];
    const seen = new Set();

    function getLabel(el) {
        if (el.id) {
            const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
            if (lbl && lbl.innerText.trim()) return lbl.innerText.trim();
        }
        const aria = el.getAttribute('aria-label');
        if (aria && aria.trim()) return aria.trim();
        const ariaBy = el.getAttribute('aria-labelledby');
        if (ariaBy) {
            const ref = document.getElementById(ariaBy.split(' ')[0]);
            if (ref && ref.innerText.trim()) return ref.innerText.trim();
        }
        const wrapping = el.closest('label');
        if (wrapping && wrapping.innerText.trim()) return wrapping.innerText.trim();
        const container = el.closest('.application-question, .field, .form-group, [class*="field"], [class*="question"], [class*="input-wrapper"]');
        if (container) {
            const lbl = container.querySelector('label, .label, legend, [class*="label"], h3, h4');
            if (lbl && lbl.innerText.trim()) return lbl.innerText.trim();
        }
        return (el.getAttribute('placeholder') || el.getAttribute('name') || '').trim();
    }

    function isVisible(el) {
        if (!el || el.disabled) return false;
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
    }

    let idx = 0;
    const els = document.querySelectorAll('input, textarea, select');
    for (const el of els) {
        const tag = el.tagName.toLowerCase();
        const type = (el.getAttribute('type') || (tag === 'textarea' ? 'textarea' : tag === 'select' ? 'select' : 'text')).toLowerCase();
        if (['hidden', 'submit', 'button', 'reset', 'image', 'password', 'search'].includes(type)) continue;
        if (type === 'file') continue;
        if (!isVisible(el)) continue;

        const label = getLabel(el).replace(/\\s+/g, ' ').replace(/\\*+$/g, '').trim().slice(0, 220);
        if (!label) continue;

        if (type === 'radio') {
            const grp = el.getAttribute('name') || label;
            if (seen.has('radio:' + grp)) continue;
            seen.add('radio:' + grp);
            const radios = Array.from(document.querySelectorAll(`input[type="radio"][name="${CSS.escape(el.name || '')}"]`));
            const opts = radios.map(r => getLabel(r) || r.value).filter(Boolean);
            const fs = el.closest('fieldset, .application-question, .field, [class*="question"]');
            const qLabel = fs?.querySelector('legend, .label, label, h4')?.innerText?.trim() || label;
            el.setAttribute('data-ext-idx', String(idx));
            out.push({ idx, tag, type: 'radio', name: el.name || '', label: qLabel.slice(0, 220), value: '', options: opts, required: el.required });
            idx++;
            continue;
        }

        if (type === 'checkbox') {
            continue;
        }

        const currentVal = (el.value || '').trim();
        let options = [];
        if (tag === 'select') {
            options = Array.from(el.options).map(o => (o.text || '').trim()).filter(t => t && !/^select/i.test(t));
        }
        el.setAttribute('data-ext-idx', String(idx));
        out.push({
            idx,
            tag,
            type,
            name: el.name || '',
            label,
            value: currentVal,
            options: options.slice(0, 20),
            required: el.required || el.getAttribute('aria-required') === 'true',
        });
        idx++;
    }
    return out;
}"""


async def _upload_resume_if_present(page: Page, resume_path: Optional[str], on_log: LogCallback) -> bool:
    if not resume_path or not Path(resume_path).exists():
        return False
    try:
        file_inputs = page.locator('input[type="file"]')
        count = await file_inputs.count()
        for i in range(count):
            inp = file_inputs.nth(i)
            meta = await inp.evaluate(
                """el => ((el.name || '') + ' ' + (el.id || '') + ' ' + (el.getAttribute('accept') || '') + ' ' + (el.closest('div,label')?.innerText || '')).toLowerCase()"""
            )
            if any(k in meta for k in ("resume", "cv", "pdf", "doc", "attach", "upload")) or count == 1:
                await inp.set_input_files(resume_path)
                await on_log("success", f"Uploaded resume: {Path(resume_path).name}")
                await asyncio.sleep(2.0)
                return True
    except Exception as exc:
        await on_log("warn", f"Resume upload skipped: {exc}")
    return False


async def _click_apply_entry_if_needed(page: Page, on_log: LogCallback) -> None:
    """If the URL opened a job description page without form inputs, clicks the Apply button."""
    try:
        has_inputs = await page.evaluate(
            """() => document.querySelectorAll('input[type="text"], input[type="email"], input[type="file"], textarea').length >= 2"""
        )
        if has_inputs:
            return
        candidates = page.locator(
            'a:has-text("Apply for this job"), button:has-text("Apply for this job"), '
            'a:has-text("Apply Now"), button:has-text("Apply Now"), '
            'a:has-text("Apply"), button:has-text("Apply")'
        )
        cnt = await candidates.count()
        for i in range(min(cnt, 6)):
            el = candidates.nth(i)
            if not await el.is_visible(timeout=500):
                continue
            txt = (await el.inner_text(timeout=500)).strip().lower()
            if "sign in" in txt or "linkedin" in txt:
                continue
            await on_log("info", f"Clicking '{txt[:40]}' to open application form...")
            await el.click(timeout=5000)
            await asyncio.sleep(2.5)
            return
    except Exception:
        pass


async def _check_submitted_confirmation(page: Page) -> bool:
    try:
        body = (await page.locator("body").inner_text(timeout=3000)).lower()
        return any(
            phrase in body
            for phrase in (
                "application submitted",
                "thank you for applying",
                "thanks for applying",
                "we received your application",
                "application has been received",
                "successfully applied",
                "application complete",
            )
        )
    except Exception:
        return False


async def run_external_application(
    *,
    manager: ExternalBrowserManager,
    job_url: str,
    role: str,
    company: str = "",
    job_title: str = "",
    resume_path: Optional[str] = None,
    resume_b64: Optional[str] = None,
    resume_file_name: Optional[str] = None,
    auto_submit: bool = True,
    use_ai: bool = True,
    stop_event: asyncio.Event,
    resume_event: asyncio.Event,
    on_log: LogCallback,
    on_field: FieldCallback,
    on_screenshot: ScreenshotCallback,
    on_status: StatusCallback,
) -> dict[str, Any]:
    platform = detect_ats_platform(job_url)
    profile = get_candidate_profile(role)
    resolved_resume = _materialize_resume(resume_path, resume_b64, resume_file_name)
    fields_audit: list[ExternalFieldAudit] = []

    if platform == "workday":
        return {
            "status": "handoff_workday",
            "platform": "workday",
            "fields": [],
            "error_message": "Workday portal detected — use Workday Auto-Fill for best results.",
        }

    page = await manager.get_page()
    await on_log("info", f"Opening {platform.upper()} portal: {job_url}")
    await page.goto(job_url, wait_until="domcontentloaded", timeout=40000)
    await asyncio.sleep(random.uniform(2.0, 3.5))

    await _click_apply_entry_if_needed(page, on_log)

    # Check if clicking Apply opened a new tab
    if len(page.context.pages) > 1:
        newest = page.context.pages[-1]
        if newest.url and newest.url != "about:blank":
            page = newest
            await asyncio.sleep(1.5)

    for step in range(1, 7):
        if stop_event.is_set():
            return {"status": "stopped", "platform": platform, "fields": [f.model_dump() for f in fields_audit]}

        # Pause on login / OTP / CAPTCHA
        gate = await _detect_auth_or_captcha(page)
        if gate:
            await on_status("paused_auth")
            await on_log("warn", f"Paused for {gate} check on {platform.upper()} — complete it in Chromium, then click Resume.")
            shot = await _screenshot_b64(page)
            if shot:
                await on_screenshot(shot)
            resume_event.clear()
            while not resume_event.is_set() and not stop_event.is_set():
                await asyncio.sleep(1.0)
            if stop_event.is_set():
                return {"status": "stopped", "platform": platform, "fields": [f.model_dump() for f in fields_audit]}
            await on_status("running")

        if step == 1:
            uploaded = await _upload_resume_if_present(page, resolved_resume, on_log)
            if uploaded:
                audit = ExternalFieldAudit(
                    field_label="Resume / CV Upload",
                    value=Path(resolved_resume or "resume.pdf").name,
                    source="resume",
                    field_type="file",
                    needs_review=False,
                )
                fields_audit.append(audit)
                await on_field(audit)

        raw_fields = await page.evaluate(SCAN_FORM_JS)
        if not raw_fields and step == 1:
            await _click_apply_entry_if_needed(page, on_log)
            raw_fields = await page.evaluate(SCAN_FORM_JS)

        await on_log("info", f"Step {step}: found {len(raw_fields)} visible form field(s) on {platform.upper()}.")

        had_unanswered_required = False
        for f in raw_fields:
            if stop_event.is_set():
                break
            f_idx = f["idx"]
            f_label = f["label"]
            f_type = f["type"]
            f_options = f.get("options") or []
            existing_val = (f.get("value") or "").strip()

            # Skip already pre-filled text fields
            if f_type in ("text", "email", "tel", "url", "number", "textarea") and existing_val:
                continue

            val, src, needs_review = _resolve_external_field(
                label=f_label,
                field_type=f_type,
                options=f_options,
                profile=profile,
                role=role,
                company=company,
                job_title=job_title,
                use_ai=use_ai,
            )

            audit = ExternalFieldAudit(
                field_label=f_label,
                value=val or "",
                source=src,
                field_type=f_type,
                needs_review=needs_review or (src == "ai_draft"),
            )
            fields_audit.append(audit)
            await on_field(audit)

            if not val:
                if f.get("required"):
                    had_unanswered_required = True
                await on_log("warn", f"Skipped unknown field: '{f_label[:70]}'")
                continue

            if src == "ai_draft":
                await on_log("info", f"Gemini saved to Q&A & filled: '{f_label[:55]}' → '{val[:45]}'")
            else:
                await on_log("info", f"Filled ({src}): '{f_label[:55]}' → '{val[:45]}'")

            loc = page.locator(f'[data-ext-idx="{f_idx}"]').first
            try:
                if f_type == "select":
                    val_low = val.lower()
                    matched_opt = next((o for o in f_options if val_low == o.lower() or val_low in o.lower() or o.lower() in val_low), None)
                    if matched_opt:
                        await loc.select_option(label=matched_opt, timeout=4000)
                elif f_type == "radio":
                    r_name = f.get("name") or ""
                    if r_name:
                        radios = page.locator(f'input[type="radio"][name="{r_name}"]')
                        r_cnt = await radios.count()
                        val_low = val.lower()
                        for ri in range(r_cnt):
                            r_el = radios.nth(ri)
                            r_lbl = await r_el.evaluate(
                                """el => {
                                    const l = el.id ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`) : el.closest('label');
                                    return (l?.innerText || el.value || '').trim();
                                }"""
                            )
                            if val_low in r_lbl.lower() or r_lbl.lower() in val_low:
                                await r_el.check(timeout=3000)
                                break
                else:
                    await loc.fill(val, timeout=4000)
            except Exception as exc:
                await on_log("warn", f"Could not fill '{f_label[:50]}': {exc}")

        shot = await _screenshot_b64(page)
        if shot:
            await on_screenshot(shot)

        # Check for Next/Continue vs Submit button
        nav_btn = await page.evaluate(
            """() => {
                const btns = Array.from(document.querySelectorAll('button, input[type="submit"]'));
                let submitInfo = null;
                let nextInfo = null;
                for (const b of btns) {
                    if (b.disabled) continue;
                    const r = b.getBoundingClientRect();
                    if (r.width === 0 || r.height === 0) continue;
                    const t = (b.innerText || b.value || '').trim().toLowerCase();
                    if (t === 'submit' || t.includes('submit application') || t.includes('send application')) {
                        submitInfo = { kind: 'submit', text: (b.innerText || b.value || '').trim() };
                    } else if (t === 'next' || t === 'continue' || t.includes('save and continue') || t.includes('save & continue')) {
                        nextInfo = { kind: 'next', text: (b.innerText || b.value || '').trim() };
                    }
                }
                return nextInfo || submitInfo;
            }"""
        )

        if not nav_btn:
            await on_log("info", "No Next or Submit button detected; stopping for manual review.")
            return {
                "status": "ready_review",
                "platform": platform,
                "fields": [f.model_dump() for f in fields_audit],
            }

        if nav_btn["kind"] == "next":
            await on_log("info", f"Advancing step via '{nav_btn['text']}'...")
            with suppress(Exception):
                await page.locator(f'button:has-text("{nav_btn["text"]}"), input[value="{nav_btn["text"]}"]').first.click(timeout=6000)
            await asyncio.sleep(random.uniform(2.0, 3.0))
            continue

        # Final Submit step
        if not auto_submit or had_unanswered_required:
            reason = "unanswered required field(s)" if had_unanswered_required else "auto-submit is OFF"
            await on_log("warn", f"Paused right before Submit ({reason}). Review in Chromium and click Submit when ready.")
            return {
                "status": "ready_review",
                "platform": platform,
                "fields": [f.model_dump() for f in fields_audit],
            }

        # Re-check CAPTCHA before submitting
        gate = await _detect_auth_or_captcha(page)
        if gate:
            await on_status("paused_auth")
            await on_log("warn", f"CAPTCHA/verification detected before Submit — complete it in Chromium, then submit.")
            return {
                "status": "ready_review",
                "platform": platform,
                "fields": [f.model_dump() for f in fields_audit],
            }

        await on_log("info", f"Clicking final '{nav_btn['text']}'...")
        try:
            await page.locator(f'button:has-text("{nav_btn["text"]}"), input[value="{nav_btn["text"]}"]').first.click(timeout=8000)
        except Exception as exc:
            await on_log("error", f"Could not click Submit: {exc}")
            return {
                "status": "ready_review",
                "platform": platform,
                "fields": [f.model_dump() for f in fields_audit],
                "error_message": str(exc)[:300],
            }

        await asyncio.sleep(3.5)
        shot = await _screenshot_b64(page)
        if shot:
            await on_screenshot(shot)

        if await _check_submitted_confirmation(page):
            await on_log("success", f"Successfully submitted application on {platform.upper()}!")
            return {
                "status": "submitted",
                "platform": platform,
                "fields": [f.model_dump() for f in fields_audit],
            }

        await on_log("warn", f"Clicked Submit on {platform.upper()} — verify confirmation in Chromium.")
        return {
            "status": "ready_review",
            "platform": platform,
            "fields": [f.model_dump() for f in fields_audit],
        }

    return {
        "status": "ready_review",
        "platform": platform,
        "fields": [f.model_dump() for f in fields_audit],
    }
