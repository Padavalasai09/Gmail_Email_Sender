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

from playwright.async_api import BrowserContext, Page, Playwright, Response, async_playwright

from job_matcher import extract_tech_skills, parse_job_experience, title_matches_query
from models import (
    CandidateProfile,
    NaukriAnswerAudit,
    NaukriApplyType,
    NaukriJobItem,
    NaukriSearchRequest,
    NaukriSessionStatus,
    QAEntry,
)
from storage import find_best_qa_answer, get_candidate_profile, upsert_qa_entry, utc_now_iso
from workday_automator import is_workday_url

BASE_DIR = Path(__file__).resolve().parent
NAUKRI_SESSION_DIR = BASE_DIR / "naukri_session"
NAUKRI_META_PATH = NAUKRI_SESSION_DIR / "session_meta.json"
ROOT_ENV_LOCAL = BASE_DIR.parent / ".env.local"

NAUKRI_HOME_URL = "https://www.naukri.com/mnjuser/homepage"
NAUKRI_LOGIN_URL = "https://www.naukri.com/nlogin/login"
NAUKRI_PROFILE_URL = "https://www.naukri.com/mnjuser/profile"

LogCallback = Callable[[str, str], Awaitable[None]]
JobCallback = Callable[[NaukriJobItem], Awaitable[None]]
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


def _slugify(value: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", value.lower().strip()).strip("-")


def build_naukri_search_url(req: NaukriSearchRequest, page_num: int = 1) -> str:
    role_slug = _slugify(req.role) or "jobs"
    loc_clean = req.location.strip()
    is_pan_india = not loc_clean or loc_clean.lower() in ("india", "anywhere", "all india", "remote")

    if is_pan_india:
        base_path = f"/{role_slug}-jobs"
    else:
        first_loc = _slugify(loc_clean.split(",")[0])
        base_path = f"/{role_slug}-jobs-in-{first_loc}" if first_loc else f"/{role_slug}-jobs"

    if page_num > 1:
        base_path = f"{base_path}-{page_num}"

    params: list[tuple[str, str]] = [("k", req.role.strip())]
    if not is_pan_india:
        params.append(("l", loc_clean))
    # Only pass experience= when min_experience >= 1. On Naukri, experience=0
    # hijacks results with generic fresher roles across unrelated categories.
    if req.min_experience >= 1:
        params.append(("experience", str(req.min_experience)))
    if req.freshness_days in (1, 3, 7, 15, 30):
        params.append(("jobAge", str(req.freshness_days)))
    elif req.freshness_days < 3:
        params.append(("jobAge", "1"))
    elif req.freshness_days < 7:
        params.append(("jobAge", "3"))
    elif req.freshness_days < 15:
        params.append(("jobAge", "7"))
    elif req.freshness_days < 30:
        params.append(("jobAge", "15"))
    else:
        params.append(("jobAge", "30"))

    # NOTE: Do NOT send `sort=date` — Naukri's React SRP rejects it and shows
    # "Oops! Something went wrong". Freshness is enforced by `jobAge` above, and
    # local results are sorted cleanly by match score & freshness.

    wfh_map = {"wfo": "0", "remote": "2", "hybrid": "3"}
    for wp in req.workplace_types:
        code = wfh_map.get(wp)
        if code:
            params.append(("wfhType", code))

    query = urllib.parse.urlencode(params, quote_via=urllib.parse.quote)
    return f"https://www.naukri.com{base_path}?{query}"


def _infer_workplace(text: str) -> str:
    low = text.lower()
    if any(k in low for k in ("work from home", "wfh", "remote", "telecommute")):
        return "Remote"
    if "hybrid" in low:
        return "Hybrid"
    if any(k in low for k in ("work from office", "wfo", "on-site", "onsite", "in-office")):
        return "On-site"
    return "Unknown"


def _evaluate_naukri_exp(
    exp_text: str,
    min_exp: Optional[float],
    max_exp: Optional[float],
    req_min: int,
    req_max: int,
    mode: str,
) -> tuple[bool, str]:
    if min_exp is None and max_exp is None:
        if mode == "strict":
            return False, "Experience not specified (strict filter)"
        return True, ""
    j_min = min_exp if min_exp is not None else 0.0
    j_max = max_exp if max_exp is not None else j_min
    if mode == "strict":
        if j_min <= req_max and j_max >= req_min and j_min >= max(0, req_min - 0.5):
            return True, ""
        return False, f"Exp {exp_text or f'{j_min}-{j_max} yrs'} outside {req_min}-{req_max} yrs"
    # exclude-over & include-unspecified: skip roles whose MINIMUM exceeds user's max by > 0.5 yr
    if j_min > req_max + 0.5:
        return False, f"Requires {exp_text or f'{j_min}+ yrs'} (> {req_max} yrs)"
    if j_max < req_min - 1.0:
        return False, f"Below target range ({exp_text})"
    return True, ""


def parse_naukri_salary_lpa(salary_text: str) -> tuple[Optional[float], Optional[float]]:
    """Parses Naukri salary strings into (min_lpa, max_lpa) in Indian Lakhs per annum."""
    raw = (salary_text or "").strip()
    if not raw:
        return None, None
    low = raw.lower().replace(",", "")
    if any(k in low for k in ("not disclosed", "unpaid", "confidential", "negotiable", "as per industry", "best in industry", "tbd")):
        return None, None
    # Ignore foreign-currency or hourly rates rather than mis-scoring them in INR Lakhs.
    if any(k in low for k in ("usd", "$", "eur", "€", "gbp", "£", "/hr", "per hour", "hourly")):
        return None, None

    is_monthly = any(k in low for k in ("/month", "/ month", "per month", "monthly", "a month", "p.m.", "pm"))
    is_crore = any(k in low for k in ("cr", "crore"))
    is_lakh = any(k in low for k in ("lac", "lakh", "lpa"))

    nums = [float(x) for x in re.findall(r"\d+(?:\.\d+)?", low)]
    if not nums:
        return None, None
    nums = nums[:2]

    if is_crore:
        vals = [n * 100.0 for n in nums]
    elif is_lakh:
        vals = nums
    elif is_monthly:
        vals = [(n * 12.0) / 100_000.0 if n >= 1000 else (n * 12.0) / 100.0 for n in nums]
    elif max(nums) >= 100_000:
        # e.g. "1200000 - 1800000 PA"
        vals = [n / 100_000.0 for n in nums]
    elif max(nums) <= 200 and any(k in low for k in ("pa", "p.a", "annum", "year")):
        vals = nums
    else:
        return None, None

    return (round(min(vals), 2), round(max(vals), 2))


def _evaluate_naukri_salary(
    salary_text: str,
    min_salary_lpa: float,
    include_unspecified: bool,
) -> tuple[bool, str]:
    if min_salary_lpa <= 0:
        return True, ""
    sal_min, sal_max = parse_naukri_salary_lpa(salary_text)
    if sal_min is None and sal_max is None:
        if include_unspecified:
            return True, ""
        return False, "Salary not disclosed"
    upper = sal_max if sal_max is not None else (sal_min or 0.0)
    if upper < min_salary_lpa:
        return False, f"Salary {salary_text} (< {min_salary_lpa:g} LPA)"
    return True, ""


def _parse_api_job_item(raw: dict[str, Any]) -> Optional[dict[str, Any]]:
    job_id = str(raw.get("jobId") or raw.get("id") or "").strip()
    title = str(raw.get("title") or "").strip()
    if not job_id or not title:
        return None
    jd_url = str(raw.get("jdURL") or raw.get("staticUrl") or "").strip()
    if jd_url and jd_url.startswith("/"):
        jd_url = f"https://www.naukri.com{jd_url}"
    if not jd_url:
        jd_url = f"https://www.naukri.com/job-listings-{job_id}"

    placeholders = raw.get("placeholders") or []
    exp_text = ""
    salary_text = ""
    location_text = ""
    for p in placeholders:
        if not isinstance(p, dict):
            continue
        p_type = str(p.get("type") or "").lower()
        p_label = str(p.get("label") or "").strip()
        if p_type == "experience":
            exp_text = p_label
        elif p_type == "salary":
            salary_text = p_label
        elif p_type == "location":
            location_text = p_label

    tags_raw = raw.get("tagsAndSkills") or ""
    if isinstance(tags_raw, list):
        tags = [str(t).strip() for t in tags_raw if str(t).strip()]
    else:
        tags = [t.strip() for t in str(tags_raw).split(",") if t.strip()]

    desc = re.sub(r"<[^>]+>", " ", str(raw.get("jobDescription") or "")).strip()
    company = str(raw.get("companyName") or "Unknown").strip()
    posted_text = str(raw.get("footerPlaceholderLabel") or raw.get("createdDate") or "").strip()
    workplace_raw = f"{title} {location_text} {desc} {json.dumps(raw.get('wfhLabel') or '')}"

    return {
        "naukri_job_id": job_id,
        "title": title,
        "company": company,
        "location": location_text,
        "workplace_type": _infer_workplace(workplace_raw),
        "experience_text": exp_text,
        "salary_text": salary_text,
        "posted_text": posted_text,
        "skills": tags,
        "description": desc,
        "jd_url": jd_url,
        "is_company_site": bool(raw.get("isCompanySite")) or "apply on company" in desc.lower(),
    }


COMMON_NAUKRI_QUESTIONS: list[dict[str, str]] = [
    {"category": "General", "question": "What is your total years of experience?", "placeholder": "e.g., 1.5"},
    {"category": "Compensation", "question": "What is your current CTC (in LPA)?", "placeholder": "e.g., 6"},
    {"category": "Compensation", "question": "What is your expected CTC (in LPA)?", "placeholder": "e.g., 12"},
    {"category": "Availability", "question": "What is your notice period?", "placeholder": "e.g., 30 days / Immediate"},
    {"category": "Availability", "question": "Are you currently serving notice period?", "placeholder": "Yes / No"},
    {"category": "Availability", "question": "Are you an immediate joiner?", "placeholder": "Yes / No"},
    {"category": "Availability", "question": "Do you have any active job offers in hand?", "placeholder": "Yes / No"},
    {"category": "Location", "question": "What is your current location / city?", "placeholder": "e.g., Bengaluru"},
    {"category": "Location", "question": "Are you willing to relocate?", "placeholder": "Yes / No"},
    {"category": "Location", "question": "Are you comfortable working from office / hybrid?", "placeholder": "Yes / No"},
    {"category": "Location", "question": "What are your preferred job locations?", "placeholder": "e.g., Bengaluru, Hyderabad, Remote"},
    {"category": "Education", "question": "What is your highest qualification and graduation year?", "placeholder": "e.g., B.Tech CSE, 2024"},
    {"category": "Skills", "question": "How many years of experience do you have in Python?", "placeholder": "e.g., 1.5"},
    {"category": "Skills", "question": "How many years of experience do you have in SQL?", "placeholder": "e.g., 1.5"},
    {"category": "Skills", "question": "How many years of experience do you have in PySpark / Apache Spark?", "placeholder": "e.g., 1.5"},
    {"category": "Skills", "question": "How many years of experience do you have in Databricks?", "placeholder": "e.g., 1"},
    {"category": "Skills", "question": "How many years of experience do you have in ETL / Data Pipelines?", "placeholder": "e.g., 1.5"},
    {"category": "Skills", "question": "How many years of experience do you have in AWS / Azure / GCP?", "placeholder": "e.g., 1"},
    {"category": "Skills", "question": "How many years of experience do you have in Airflow / dbt / Snowflake?", "placeholder": "e.g., 0.5"},
    {"category": "Skills", "question": "How many years of experience do you have in Kafka / Streaming?", "placeholder": "e.g., 0"},
    {"category": "Work Auth", "question": "Are you legally authorized to work in India?", "placeholder": "Yes"},
]

_GENERIC_EXP_TERMS = (
    "total experience",
    "overall experience",
    "total years",
    "total relevant experience",
    "overall years",
)


def _is_skill_specific_exp_question(ql: str) -> bool:
    if any(g in ql for g in _GENERIC_EXP_TERMS):
        return False
    return bool(
        re.search(
            r"(?:years?|exp(?:erience)?)\s+(?:of|in|with|on|using)\s+[a-z0-9+#./-]+",
            ql,
        )
        or re.search(
            r"\b(?:python|sql|pyspark|spark|databricks|azure|aws|gcp|kafka|airflow|snowflake|dbt|java|react|node|docker|kubernetes|etl|tableau|power\s*bi|pytorch|tensorflow|llm|genai|scala|hadoop|hive|redshift|bigquery|postgres|mysql|mongodb|git|ci/cd)\b",
            ql,
        )
    )


def _draft_answer_with_gemini(
    question: str,
    profile: Optional[CandidateProfile],
    job_title: str,
    company: str,
    options: Optional[list[str]] = None,
) -> Optional[str]:
    api_key = _read_env_value("GEMINI_API_KEY")
    if not api_key:
        return None
    model = _read_env_value("GEMINI_MODEL") or "gemini-2.5-flash"
    profile_summary = ""
    if profile:
        profile_summary = (
            f"Candidate: {profile.full_name}, Title: {profile.current_title}, "
            f"Company: {profile.current_company}, Total exp: {profile.total_years_experience} yrs, "
            f"City: {profile.city}, Notice period: {profile.notice_period}, "
            f"Current CTC: {profile.current_ctc}, Expected CTC: {profile.expected_ctc}, "
            f"Willing to relocate: {profile.willing_to_relocate}, "
            f"Skills: {', '.join(profile.skills[:25])}, Summary: {profile.summary[:350]}"
        )
    opt_line = f"Available choices (return EXACTLY one choice if applicable): {', '.join(options[:8])}\n" if options else ""
    prompt = (
        f"You are answering a short Naukri job application screening question for {job_title} at {company}.\n"
        f"{profile_summary}\n"
        f"{opt_line}"
        f"Question: {question}\n"
        "Return ONLY a concise, honest, direct answer (under 20 words; if asking years of experience for a skill listed above, give a realistic numeric value <= total exp; if numeric not listed in skills, reply 0; if clearly unknown, reply UNKNOWN)."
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
        with urllib.request.urlopen(req, timeout=12) as resp:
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
        return text.replace("\n", " ").strip()[:240]
    except (urllib.error.URLError, TimeoutError, ValueError, KeyError, IndexError):
        return None


def _resolve_screening_answer(
    question: str,
    profile: Optional[CandidateProfile],
    role: str,
    job_title: str,
    company: str,
    use_ai: bool,
    options: Optional[list[str]] = None,
    auto_save_ai: bool = True,
) -> tuple[Optional[str], str, bool]:
    """Returns (answer, source, needs_review)."""
    ql = question.lower().strip()

    # 1. Saved Q&A memory first (user-approved or previously Gemini-saved answers)
    qa = find_best_qa_answer(question, role)
    if qa and qa.answer.strip():
        return qa.answer.strip(), "qa_memory", False

    # 2. High-confidence deterministic profile mappings
    is_skill_exp = _is_skill_specific_exp_question(ql)
    if profile:
        if any(k in ql for k in ("current ctc", "present ctc", "current salary", "present salary", "current compensation")):
            if profile.current_ctc.strip():
                return profile.current_ctc.strip(), "profile", False
        if any(k in ql for k in ("expected ctc", "expected salary", "expected compensation", "salary expectation")):
            if profile.expected_ctc.strip():
                return profile.expected_ctc.strip(), "profile", False
        if "notice period" in ql or "how soon can you join" in ql or "joining time" in ql or "serving notice" in ql:
            if profile.notice_period.strip():
                return profile.notice_period.strip(), "profile", False
        if (not is_skill_exp) and any(k in ql for k in ("total experience", "overall experience", "years of experience", "how many years")):
            if profile.total_years_experience > 0:
                yrs = int(profile.total_years_experience) if float(profile.total_years_experience).is_integer() else profile.total_years_experience
                return str(yrs), "profile", False
        if any(k in ql for k in ("current location", "which city", "currently located", "living in", "based in")):
            if profile.city.strip():
                return profile.city.strip(), "profile", False
        if any(k in ql for k in ("relocate", "comfortable working from", "work from office", "hybrid")):
            if profile.willing_to_relocate.strip():
                return profile.willing_to_relocate.strip(), "profile", False
        if "authorized to work" in ql or "legally eligible" in ql or "work permit" in ql:
            if profile.work_authorized.strip():
                return profile.work_authorized.strip(), "profile", False
        if "email" in ql and profile.email.strip():
            return profile.email.strip(), "profile", False
        if ("phone" in ql or "mobile" in ql or "contact number" in ql) and profile.phone.strip():
            return profile.phone.strip(), "profile", False

    # 3. Optional Gemini draft — auto-saved to Q&A memory & applied immediately
    #    so the user can review/edit it anytime in Q&A Memory for future runs.
    if use_ai:
        draft = _draft_answer_with_gemini(question, profile, job_title, company, options=options)
        if draft:
            if auto_save_ai:
                with suppress(Exception):
                    upsert_qa_entry(
                        QAEntry(
                            question=question.strip()[:900],
                            answer=draft[:3900],
                            field_type="radio" if options else "text",
                            role=role or "*",
                        )
                    )
            return draft, "ai_draft", False

    return None, "manual", True


class NaukriBrowserManager:
    """Dedicated persistent Chromium session for Naukri.com (isolated from LinkedIn/Workday)."""

    def __init__(self, session_dir: Path = NAUKRI_SESSION_DIR) -> None:
        self.session_dir = session_dir
        self._lock = asyncio.Lock()
        self._playwright: Optional[Playwright] = None
        self._context: Optional[BrowserContext] = None
        self._last_logged_in: bool = False
        self._last_checked: Optional[str] = None

    def is_open(self) -> bool:
        if self._context is None:
            return False
        try:
            _ = self._context.pages
            return True
        except Exception:
            self._context = None
            return False

    def _save_meta(self, logged_in: bool) -> None:
        self.session_dir.mkdir(parents=True, exist_ok=True)
        self._last_logged_in = logged_in
        self._last_checked = utc_now_iso()
        with suppress(OSError):
            NAUKRI_META_PATH.write_text(
                json.dumps({"logged_in": logged_in, "last_checked": self._last_checked}, indent=2),
                encoding="utf-8",
            )

    def _load_meta(self) -> tuple[bool, Optional[str]]:
        if self._last_checked:
            return self._last_logged_in, self._last_checked
        if NAUKRI_META_PATH.exists():
            try:
                data = json.loads(NAUKRI_META_PATH.read_text(encoding="utf-8"))
                return bool(data.get("logged_in")), data.get("last_checked")
            except (OSError, ValueError):
                pass
        return False, None

    def get_status(self) -> NaukriSessionStatus:
        exists = self.session_dir.exists() and any(self.session_dir.iterdir())
        logged_in, checked = self._load_meta()
        browser_open = self.is_open()
        if browser_open and logged_in:
            status = "connected"
            msg = "Connected to Naukri in active browser session."
        elif browser_open:
            status = "browser_open"
            msg = "Naukri browser is open — complete login if prompted."
        elif exists and logged_in:
            status = "connected"
            msg = "Saved Naukri session ready."
        else:
            status = "not_logged_in"
            msg = "Not logged in yet — click 'Open Naukri Login' to sign in once."
        return NaukriSessionStatus(
            session_exists=exists,
            logged_in=logged_in,
            status=status,
            session_dir=str(self.session_dir),
            browser_open=browser_open,
            last_checked=checked,
            message=msg,
        )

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
                args=[
                    "--disable-blink-features=AutomationControlled",
                    "--no-sandbox",
                ],
            )
            self._context.on("close", lambda _ctx=None: setattr(self, "_context", None))
            return self._context

    async def get_page(self) -> Page:
        ctx = await self.get_context()
        pages = ctx.pages
        return pages[0] if pages else await ctx.new_page()

    async def check_logged_in(self, page: Page) -> bool:
        try:
            url = (page.url or "").lower()
            if "nlogin" in url:
                return False
            cookies = await page.context.cookies("https://www.naukri.com")
            cookie_names = {c.get("name", "").lower() for c in cookies}
            has_auth_cookie = any(n in cookie_names for n in ("nauk_at", "nkparam", "nauk_rt", "myna_session"))
            if "mnjuser" in url:
                self._save_meta(True)
                return True
            is_in = await page.evaluate(
                """() => {
                    const txt = (document.body?.innerText || '').slice(0, 2000).toLowerCase();
                    const hasProfile = !!document.querySelector('.nI-gNb-drawer__icon, .nI-gNb-info__heading, a[href*="/mnjuser/profile"], [class*="view-profile"]');
                    const hasLoginBtn = !!document.querySelector('a#login_Layer, a[href*="/nlogin/login"]');
                    if (hasProfile && !hasLoginBtn) return true;
                    if (txt.includes('complete profile') || txt.includes('recommended jobs')) return true;
                    return false;
                }"""
            )
            logged = bool(is_in or (has_auth_cookie and "nlogin" not in url))
            if logged:
                self._save_meta(True)
            return logged
        except Exception:
            return False

    async def open_login(self) -> NaukriSessionStatus:
        page = await self.get_page()
        with suppress(Exception):
            await page.goto(NAUKRI_LOGIN_URL, wait_until="domcontentloaded", timeout=35000)
        await asyncio.sleep(2.0)
        logged = await self.check_logged_in(page)
        if not logged:
            self._save_meta(False)
        return self.get_status()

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


async def _capture_screenshot_b64(page: Page) -> Optional[str]:
    try:
        raw = await page.screenshot(type="jpeg", quality=60, full_page=False, timeout=8000)
        return base64.b64encode(raw).decode("ascii")
    except Exception:
        return None


async def _detect_captcha_or_login(page: Page) -> Optional[str]:
    try:
        url = (page.url or "").lower()
        if "nlogin" in url:
            return "login"
        result = await page.evaluate(
            """() => {
                const body = (document.body?.innerText || '').toLowerCase();
                if (document.querySelector('iframe[src*="recaptcha"], iframe[src*="captcha"], .g-recaptcha')) return 'captcha';
                if (body.includes('verify you are human') || body.includes('enter otp') || body.includes('one time password')) return 'captcha';
                const loginModal = document.querySelector('.login-layer, .drawer-wrapper form[name="login-form"]');
                if (loginModal && loginModal.offsetParent !== null) return 'login';
                return null;
            }"""
        )
        return str(result) if result else None
    except Exception:
        return None


async def _extract_dom_job_cards(page: Page) -> list[dict[str, Any]]:
    try:
        return await page.evaluate(
            """() => {
                const out = [];
                const cards = document.querySelectorAll('.srp-jobtuple-wrapper, article.jobTuple, div[data-job-id]');
                for (const card of cards) {
                    const jobId = card.getAttribute('data-job-id') || '';
                    const titleEl = card.querySelector('a.title, .title a, a[class*="title"]');
                    const companyEl = card.querySelector('a.comp-name, .subTitle a, a[class*="comp-name"]');
                    const expEl = card.querySelector('.expwdth, .experience span, [class*="exp"]');
                    const salEl = card.querySelector('.sal-wrap span, .salary span, [class*="sal"]');
                    const locEl = card.querySelector('.locWdth, .location span, [class*="loc"]');
                    const ageEl = card.querySelector('.job-post-day, .type span, [class*="post-day"]');
                    const descEl = card.querySelector('.job-desc, .job-description');
                    const tags = Array.from(card.querySelectorAll('ul.tags-gt li, .tags li')).map(el => (el.textContent || '').trim()).filter(Boolean);
                    const title = (titleEl?.textContent || '').trim();
                    const href = titleEl?.getAttribute('href') || '';
                    if (!title || !href) continue;
                    const idMatch = href.match(/-(\d{6,})(?:\?|$)/);
                    const finalId = jobId || (idMatch ? idMatch[1] : href.slice(-24));
                    out.push({
                        naukri_job_id: finalId,
                        title,
                        company: (companyEl?.textContent || 'Unknown').trim(),
                        location: (locEl?.textContent || '').trim(),
                        workplace_type: 'Unknown',
                        experience_text: (expEl?.textContent || '').trim(),
                        salary_text: (salEl?.textContent || '').trim(),
                        posted_text: (ageEl?.textContent || '').trim(),
                        skills: tags,
                        description: (descEl?.textContent || '').trim(),
                        jd_url: href.startsWith('http') ? href : `https://www.naukri.com${href}`,
                        is_company_site: (card.innerText || '').toLowerCase().includes('company site'),
                    });
                }
                return out;
            }"""
        )
    except Exception:
        return []


async def _handle_chatbot_drawer(
    page: Page,
    profile: Optional[CandidateProfile],
    role: str,
    job_title: str,
    company: str,
    use_ai: bool,
    auto_submit: bool,
    on_log: LogCallback,
) -> tuple[bool, list[NaukriAnswerAudit], bool]:
    """
    Fills Naukri's screening chatbot drawer when it appears after clicking Apply.
    Returns (submitted_or_completed, answers_audit, needs_human_review).
    """
    answers: list[NaukriAnswerAudit] = []
    needs_review = False
    submitted = False

    for step in range(8):
        await asyncio.sleep(1.2)
        state = await page.evaluate(
            """() => {
                const body = (document.body?.innerText || '').toLowerCase();
                if (body.includes('successfully applied') || body.includes('you have already applied') || body.includes('applied to this job')) {
                    return { done: true, drawerOpen: false };
                }
                const drawer = document.querySelector('.chatbot_Drawer, [class*="chatbot_Drawer"], [id*="chatBot"], .apply-message');
                if (!drawer || drawer.offsetParent === null) {
                    return { done: false, drawerOpen: false };
                }
                const msgs = Array.from(drawer.querySelectorAll('.botMsg, [class*="botMsg"], .chatbot_MessageContainer li'))
                    .map(el => (el.innerText || '').trim())
                    .filter(Boolean);
                const lastQ = msgs.length ? msgs[msgs.length - 1] : '';
                const textInput = drawer.querySelector('div[contenteditable="true"], input[type="text"], textarea');
                const chips = Array.from(drawer.querySelectorAll('.ssrc__radio-btn-container label, .singleselect-radiobutton-container label, button.chip, [class*="option"] label'))
                    .map(el => (el.innerText || '').trim())
                    .filter(Boolean);
                const saveBtn = drawer.querySelector('button.sendMsg, div.sendMsg, button[type="submit"], button[class*="send"]');
                return {
                    done: false,
                    drawerOpen: true,
                    lastQ,
                    hasText: !!textInput,
                    chips,
                    hasSaveBtn: !!saveBtn,
                };
            }"""
        )

        if state.get("done"):
            submitted = True
            break
        if not state.get("drawerOpen"):
            break

        question = str(state.get("lastQ") or "").strip()
        if not question:
            await asyncio.sleep(1.0)
            continue

        # Avoid answering the same question infinitely
        if any(a.question == question for a in answers):
            break

        chips = state.get("chips") or []
        ans, src, q_needs_review = _resolve_screening_answer(
            question,
            profile,
            role,
            job_title,
            company,
            use_ai,
            options=chips if chips else None,
            auto_save_ai=True,
        )
        if q_needs_review:
            needs_review = True

        if not ans:
            answers.append(NaukriAnswerAudit(question=question, answer="", source="manual", needs_review=True))
            await on_log("warn", f"Unknown screening question (paused for review): \"{question[:90]}\"")
            break

        flag_review = src == "ai_draft" or q_needs_review
        answers.append(NaukriAnswerAudit(question=question, answer=ans, source=src, needs_review=flag_review))
        if src == "ai_draft":
            await on_log("info", f"Gemini saved to Q&A & applying: \"{question[:60]}\" → \"{ans[:45]}\" (review/edit in Q&A tab later)")
        else:
            await on_log("info", f"Screening Q ({src}): \"{question[:65]}\" → \"{ans[:45]}\"")

        # Only pause when manual answer needed (Gemini drafts auto-save & apply in auto_direct mode).
        if q_needs_review:
            break
        if chips:
            ans_low = ans.lower()
            matched_chip = next((c for c in chips if ans_low in c.lower() or c.lower() in ans_low), None)
            if matched_chip:
                with suppress(Exception):
                    await page.locator(".chatbot_Drawer label, [class*='chatbot_Drawer'] label, [id*='chatBot'] label").filter(has_text=matched_chip).first.click(timeout=3000)
            else:
                needs_review = True
                await on_log("warn", f"Could not match option chip for \"{ans}\" — options: {chips[:4]}")
                break
        elif state.get("hasText"):
            inp = page.locator('.chatbot_Drawer div[contenteditable="true"], .chatbot_Drawer input[type="text"], .chatbot_Drawer textarea, [id*="chatBot"] div[contenteditable="true"], [id*="chatBot"] input[type="text"]').first
            with suppress(Exception):
                await inp.click(timeout=3000)
                await inp.fill("")
            with suppress(Exception):
                await page.keyboard.type(ans, delay=25)
        else:
            break

        if auto_submit and not needs_review:
            save_btn = page.locator('.chatbot_Drawer .sendMsg, [class*="chatbot_Drawer"] .sendMsg, [id*="chatBot"] .sendMsg, .chatbot_Drawer button:has-text("Save"), .chatbot_Drawer button:has-text("Submit")').first
            with suppress(Exception):
                await save_btn.click(timeout=3000)
            await asyncio.sleep(1.2)
        else:
            break

    return submitted, answers, needs_review


async def run_naukri_scrape_and_apply(
    *,
    manager: NaukriBrowserManager,
    req: NaukriSearchRequest,
    already_applied_ids: set[str],
    stop_event: asyncio.Event,
    resume_event: asyncio.Event,
    on_log: LogCallback,
    on_job: JobCallback,
    on_screenshot: ScreenshotCallback,
    on_status: StatusCallback,
) -> dict[str, int]:
    counts = {
        "scraped": 0,
        "matched": 0,
        "applied": 0,
        "review": 0,
        "external": 0,
        "skipped": 0,
        "failed": 0,
    }

    profile = get_candidate_profile(req.candidate_role)
    candidate_skills_lower = {
        s.lower().strip()
        for s in (req.candidate_skills or (profile.skills if profile else []))
        if s.strip()
    }
    exclude_lower = [k.lower().strip() for k in req.exclude_keywords if k.strip()]

    page = await manager.get_page()
    await on_log("info", f"Starting Naukri {req.mode} run for \"{req.role}\" ({req.min_experience}–{req.max_experience} yrs, past {req.freshness_days}d)...")

    # Check login session if applying
    if req.mode != "scrape_only":
        with suppress(Exception):
            await page.goto(NAUKRI_HOME_URL, wait_until="domcontentloaded", timeout=35000)
        await asyncio.sleep(2.0)
        if not await manager.check_logged_in(page):
            await on_status("paused_login")
            await on_log("warn", "Please log in to Naukri inside the open Chromium window, then click Resume.")
            shot = await _capture_screenshot_b64(page)
            if shot:
                await on_screenshot(shot)
            resume_event.clear()
            while not resume_event.is_set() and not stop_event.is_set():
                await asyncio.sleep(1.0)
                if await manager.check_logged_in(page):
                    await on_log("success", "Naukri login detected! Continuing...")
                    break
            if stop_event.is_set():
                return counts
            await on_status("running")

    # Passive JSON capture for Naukri search API
    captured_raw: list[dict[str, Any]] = []
    seen_ids: set[str] = set()

    async def _handle_response(resp: Response) -> None:
        if "jobapi/v3/search" in resp.url or "/search?" in resp.url:
            if "json" not in (resp.headers.get("content-type") or "").lower():
                return
            try:
                data = await resp.json()
                details = data.get("jobDetails") or []
                if isinstance(details, list):
                    for item in details:
                        if isinstance(item, dict):
                            parsed = _parse_api_job_item(item)
                            if parsed and parsed["naukri_job_id"] not in seen_ids:
                                captured_raw.append(parsed)
            except Exception:
                pass

    page.on("response", _handle_response)

    collected_raw: list[dict[str, Any]] = []
    try:
        for page_num in range(1, req.max_pages + 1):
            if stop_event.is_set() or len(collected_raw) >= req.max_jobs_to_scrape:
                break
            search_url = build_naukri_search_url(req, page_num=page_num)
            captured_raw.clear()
            used_next_click = False

            if page_num > 1:
                try:
                    next_btn = page.locator('a:has-text("Next"), button:has-text("Next")').last
                    if await next_btn.is_visible(timeout=2000):
                        await on_log("info", f"Navigating to page {page_num} via Next button...")
                        await next_btn.click(timeout=5000)
                        used_next_click = True
                except Exception:
                    used_next_click = False

            if not used_next_click:
                await on_log("info", f"Scanning page {page_num}: {search_url}")
                try:
                    await page.goto(search_url, wait_until="domcontentloaded", timeout=35000)
                except Exception as exc:
                    await on_log("warn", f"Page {page_num} load warning: {exc}")
                    continue

            await asyncio.sleep(random.uniform(2.5, 4.0))

            # Auto-recover if Naukri shows "Oops! Something went wrong"
            try:
                body_err = (await page.locator("body").inner_text(timeout=3000)).lower()
            except Exception:
                body_err = ""
            if "oops! something went wrong" in body_err or "error loading the page" in body_err:
                await on_log("warn", f"Naukri showed an error page on page {page_num}; retrying cleanly...")
                captured_raw.clear()
                fallback_slug = _slugify(req.role) or "jobs"
                fallback_url = f"https://www.naukri.com/{fallback_slug}-jobs?k={urllib.parse.quote(req.role.strip())}"
                with suppress(Exception):
                    await page.goto(fallback_url, wait_until="domcontentloaded", timeout=35000)
                await asyncio.sleep(3.0)
                if page_num > 1:
                    await on_log("info", "Recovered on page 1; stopping further pagination for this run.")
                    break

            # Pause if CAPTCHA/verification pops up
            gate = await _detect_captcha_or_login(page)
            if gate:
                await on_status("paused_login")
                await on_log("warn", f"Naukri showed a {gate} check — complete it in Chromium, then click Resume.")
                shot = await _capture_screenshot_b64(page)
                if shot:
                    await on_screenshot(shot)
                resume_event.clear()
                while not resume_event.is_set() and not stop_event.is_set():
                    await asyncio.sleep(1.0)
                if stop_event.is_set():
                    return counts
                await on_status("running")

            # Gentle scroll to ensure lazy cards render
            for frac in (0.35, 0.7, 1.0):
                with suppress(Exception):
                    await page.evaluate(f"window.scrollTo(0, document.body.scrollHeight * {frac})")
                await asyncio.sleep(0.5)

            page_items = list(captured_raw)
            if not page_items:
                page_items = await _extract_dom_job_cards(page)
                await on_log("info", f"Page {page_num} DOM fallback found {len(page_items)} cards.")
            else:
                await on_log("info", f"Page {page_num} API capture found {len(page_items)} jobs.")

            added_this_page = 0
            for raw in page_items:
                jid = raw["naukri_job_id"]
                if jid in seen_ids:
                    continue
                seen_ids.add(jid)
                collected_raw.append(raw)
                added_this_page += 1
                if len(collected_raw) >= req.max_jobs_to_scrape:
                    break

            if page_num == 1:
                shot = await _capture_screenshot_b64(page)
                if shot:
                    await on_screenshot(shot)

            if added_this_page == 0:
                await on_log("info", f"No new listings on page {page_num}; stopping pagination.")
                break

            await asyncio.sleep(random.uniform(1.8, 3.2))
    finally:
        with suppress(Exception):
            page.remove_listener("response", _handle_response)

    # Filter & score scraped jobs
    matched_queue: list[NaukriJobItem] = []
    for raw in collected_raw:
        counts["scraped"] += 1
        title = raw["title"]
        company = raw["company"]
        loc = raw["location"]
        exp_text = raw["experience_text"]
        desc = raw["description"]
        tags = raw["skills"]
        full_text = f"{title} {company} {loc} {exp_text} {' '.join(tags)} {desc}"
        full_lower = full_text.lower()

        exp_info = parse_job_experience(exp_text or full_text)
        min_exp = exp_info.get("min_years")
        max_exp = exp_info.get("max_years")
        if min_exp is None and re.search(r"^\s*0\s*(?:yrs?|years?)\s*$", exp_text.strip(), re.I):
            min_exp = 0.0
            max_exp = 0.0

        workplace = raw["workplace_type"]
        if workplace == "Unknown":
            workplace = _infer_workplace(full_text)

        detected_skills = list(dict.fromkeys(tags + extract_tech_skills(full_text)))[:16]
        matching_skills = [
            s for s in detected_skills
            if s.lower() in candidate_skills_lower or any(cs in s.lower() for cs in candidate_skills_lower)
        ]

        reasons: list[str] = []
        if req.strict_title_match and not title_matches_query(title, req.role):
            reasons.append("Role title mismatch")
        if exclude_lower:
            title_co_lower = f"{title} {company}".lower()
            hit_kw = next(
                (k for k in exclude_lower if re.search(rf"\b{re.escape(k)}\b", title_co_lower)),
                None,
            )
            if hit_kw:
                reasons.append(f"Excluded keyword: {hit_kw}")
        exp_ok, exp_reason = _evaluate_naukri_exp(
            exp_text, min_exp, max_exp, req.min_experience, req.max_experience, req.exp_filter_mode
        )
        if not exp_ok:
            reasons.append(exp_reason)
        sal_ok, sal_reason = _evaluate_naukri_salary(
            raw["salary_text"], req.min_salary_lpa, req.include_unspecified_salary
        )
        if not sal_ok:
            reasons.append(sal_reason)
        if req.workplace_types:
            wp_low = workplace.lower()
            wanted = set(req.workplace_types)
            wp_ok = (
                ("remote" in wanted and "remote" in wp_low)
                or ("hybrid" in wanted and "hybrid" in wp_low)
                or ("wfo" in wanted and ("site" in wp_low or "office" in wp_low))
            )
            if not wp_ok and workplace != "Unknown":
                reasons.append(f"Workplace mismatch ({workplace})")

        apply_type: NaukriApplyType = "external" if raw["is_company_site"] else "direct"
        if req.direct_apply_only and apply_type == "external":
            reasons.append("Company site redirect (direct only)")

        score = 50
        if title_matches_query(title, req.role):
            score += 20
        if exp_ok and min_exp is not None:
            score += 15
        if matching_skills:
            score += min(15, len(matching_skills) * 4)
        if workplace == "Remote":
            score += 5
        score = min(100, score)

        already = raw["naukri_job_id"] in already_applied_ids
        if already:
            reasons.append("Already applied previously")

        status = "matched" if not reasons else "skipped"
        item = NaukriJobItem(
            naukri_job_id=raw["naukri_job_id"],
            title=title,
            company=company,
            location=loc,
            workplace_type=workplace,
            experience_text=exp_text,
            experience_min=min_exp,
            experience_max=max_exp,
            salary_text=raw["salary_text"],
            posted_text=raw["posted_text"],
            skills=detected_skills,
            matching_skills=matching_skills,
            match_score=score,
            jd_url=raw["jd_url"],
            apply_type=apply_type,
            status=status,
            skip_reason="; ".join(reasons),
            checked_at=utc_now_iso(),
        )
        await on_job(item)
        if reasons:
            counts["skipped"] += 1
        else:
            counts["matched"] += 1
            matched_queue.append(item)

    matched_queue.sort(key=lambda j: -j.match_score)
    await on_log("success", f"Scraped {counts['scraped']} jobs → {counts['matched']} strict matches ({counts['skipped']} filtered out).")

    if req.mode == "scrape_only" or not matched_queue:
        return counts

    # Apply loop — apply cap counts ONLY real direct apply attempts (not external redirects or already-applied).
    applied_or_attempted = 0
    for idx, item in enumerate(matched_queue, start=1):
        if stop_event.is_set():
            break
        if applied_or_attempted >= req.max_apply:
            await on_log("info", f"Reached per-run apply cap ({req.max_apply} direct applications). Stopping cleanly.")
            break

        await on_log("info", f"[{idx}/{len(matched_queue)} • applied {applied_or_attempted}/{req.max_apply}] Checking: {item.title} @ {item.company}")

        try:
            await page.goto(item.jd_url, wait_until="domcontentloaded", timeout=35000)
            await asyncio.sleep(random.uniform(2.0, 3.5))

            gate = await _detect_captcha_or_login(page)
            if gate:
                await on_status("paused_login")
                await on_log("warn", f"Paused for {gate} check on {item.company}. Complete in Chromium, then click Resume.")
                shot = await _capture_screenshot_b64(page)
                if shot:
                    await on_screenshot(shot)
                resume_event.clear()
                while not resume_event.is_set() and not stop_event.is_set():
                    await asyncio.sleep(1.0)
                if stop_event.is_set():
                    break
                await on_status("running")

            # Inspect apply buttons on the JD page
            btn_info = await page.evaluate(
                """() => {
                    const body = (document.body?.innerText || '').toLowerCase();
                    if (body.includes('you have already applied') || document.querySelector('#already-applied, .already-applied')) {
                        return { kind: 'already_applied' };
                    }
                    const direct = document.querySelector('#apply-button, button[class*="apply-button"]:not([disabled]), button:has(span)');
                    const allBtns = Array.from(document.querySelectorAll('button, a'));
                    for (const el of allBtns) {
                        const t = (el.textContent || '').trim().toLowerCase();
                        if (t === 'apply' || t === 'quick apply') return { kind: 'direct', text: el.textContent.trim() };
                        if (t.includes('apply on company site')) return { kind: 'external', href: el.getAttribute('href') || '' };
                    }
                    if (direct && (direct.textContent || '').toLowerCase().includes('apply')) {
                        return { kind: 'direct', text: direct.textContent.trim() };
                    }
                    return { kind: 'missing' };
                }"""
            )

            kind = btn_info.get("kind")
            if kind == "already_applied":
                item.status = "applied"
                item.skip_reason = "Already applied on Naukri"
                item.checked_at = utc_now_iso()
                await on_job(item)
                await on_log("info", f"Already applied to {item.title} @ {item.company}.")
                continue

            if kind == "external":
                ext_href = str(btn_info.get("href") or "").strip()
                item.external_url = ext_href or None
                item.apply_type = "workday" if (ext_href and is_workday_url(ext_href)) else "external"
                item.status = "external_saved"
                item.checked_at = utc_now_iso()
                counts["external"] += 1
                await on_job(item)
                label = "Workday link saved (handoff ready!)" if item.apply_type == "workday" else "External company site link saved"
                await on_log("info", f"{label}: {item.company}")
                continue

            if kind != "direct":
                item.status = "failed"
                item.error_message = "Apply button not found on JD page."
                item.checked_at = utc_now_iso()
                counts["failed"] += 1
                await on_job(item)
                continue

            item.apply_type = "direct"
            applied_or_attempted += 1
            if req.mode == "review":
                # In review mode, stop after opening & capturing JD preview so user approves submit
                shot = await _capture_screenshot_b64(page)
                if shot:
                    await on_screenshot(shot)
                item.status = "ready_review"
                item.checked_at = utc_now_iso()
                counts["review"] += 1
                await on_job(item)
                await on_log("info", f"Ready for review: {item.title} @ {item.company} (mode=review)")
            else:
                # Click direct Apply button
                apply_btn = page.locator(
                    '#apply-button, button[id*="apply-button"], button:has-text("Apply"):not(:has-text("company"))'
                ).first
                await apply_btn.click(timeout=8000)

                # Wait briefly for external tab, chatbot drawer, or Naukri confirmation page/banner.
                submitted = False
                for _wait in range(4):
                    await asyncio.sleep(1.2)
                    if len(page.context.pages) > 1:
                        break
                    cur_url = (page.url or "").lower()
                    if "saveapply" in cur_url or "applied=true" in cur_url or "myapply" in cur_url:
                        submitted = True
                        break
                    has_drawer = await page.evaluate(
                        """() => {
                            const d = document.querySelector('.chatbot_Drawer, [class*="chatbot_Drawer"], [id*="chatBot"]');
                            return !!(d && d.offsetParent !== null);
                        }"""
                    )
                    if has_drawer:
                        break
                    has_applied = await page.evaluate(
                        """() => {
                            const body = (document.body?.innerText || '').toLowerCase();
                            if (
                                body.includes('successfully applied') ||
                                body.includes('you have already applied') ||
                                body.includes('applied to this job') ||
                                body.includes('applied to ') ||
                                body.includes('application submitted') ||
                                body.includes('thank you for applying')
                            ) return true;
                            if (document.querySelector('#already-applied, .already-applied')) return true;
                            const btn = document.querySelector('#apply-button, button[id*="apply-button"]');
                            if (btn && (btn.textContent || '').trim().toLowerCase() === 'applied') return true;
                            return false;
                        }"""
                    )
                    if has_applied:
                        submitted = True
                        break

                # Check if external tab opened
                if len(page.context.pages) > 1:
                    ext_page = page.context.pages[-1]
                    ext_url = ext_page.url or ""
                    if ext_url and "naukri.com" not in ext_url.lower():
                        item.external_url = ext_url
                        item.apply_type = "workday" if is_workday_url(ext_url) else "external"
                        item.status = "external_saved"
                        counts["external"] += 1
                        applied_or_attempted = max(0, applied_or_attempted - 1)
                        with suppress(Exception):
                            await ext_page.close()
                        item.checked_at = utc_now_iso()
                        await on_job(item)
                        await on_log("info", f"Opened external portal ({item.apply_type}): {ext_url[:80]}")
                        continue

                ans_list: list[NaukriAnswerAudit] = []
                needs_review = False
                if not submitted:
                    submitted, ans_list, needs_review = await _handle_chatbot_drawer(
                        page=page,
                        profile=profile,
                        role=req.candidate_role,
                        job_title=item.title,
                        company=item.company,
                        use_ai=req.use_ai_for_unknown,
                        auto_submit=True,
                        on_log=on_log,
                    )
                item.answers = ans_list

                if not submitted and not needs_review:
                    with suppress(Exception):
                        cur_url = (page.url or "").lower()
                        body_low = (await page.locator("body").inner_text(timeout=3000)).lower()
                        if (
                            "saveapply" in cur_url
                            or "successfully applied" in body_low
                            or "already applied" in body_low
                            or "applied to this job" in body_low
                            or "application submitted" in body_low
                            or "thank you for applying" in body_low
                        ):
                            submitted = True

                shot = await _capture_screenshot_b64(page)
                if shot:
                    await on_screenshot(shot)

                if submitted:
                    item.status = "applied"
                    counts["applied"] += 1
                    await on_log("success", f"Applied to {item.title} @ {item.company}!")
                else:
                    item.status = "ready_review"
                    counts["review"] += 1
                    await on_log("warn", f"Needs your click/review to finish: {item.title} @ {item.company}")
                item.checked_at = utc_now_iso()
                await on_job(item)

        except Exception as exc:
            item.status = "failed"
            item.error_message = str(exc)[:300]
            item.checked_at = utc_now_iso()
            counts["failed"] += 1
            await on_job(item)
            await on_log("error", f"Failed on {item.company}: {exc}")

        if applied_or_attempted < min(len(matched_queue), req.max_apply) and not stop_event.is_set():
            delay = random.uniform(req.min_delay, req.max_delay)
            await on_log("info", f"Waiting {delay:.1f}s before next job (safe pacing)...")
            await asyncio.sleep(delay)

    return counts


async def refresh_naukri_profile(
    manager: NaukriBrowserManager,
    resume_path: Optional[str] = None,
    toggle_headline_period: bool = True,
) -> dict[str, Any]:
    """Updates Naukri profile freshness by toggling resume headline punctuation and/or re-uploading resume."""
    page = await manager.get_page()
    await page.goto(NAUKRI_PROFILE_URL, wait_until="domcontentloaded", timeout=35000)
    await asyncio.sleep(2.5)

    if not await manager.check_logged_in(page):
        return {"ok": False, "message": "Not logged in to Naukri. Click 'Open Naukri Login' first."}

    actions: list[str] = []

    if toggle_headline_period:
        try:
            edit_btn = page.locator('.resumeHeadline .edit, span.edit.icon:near(:text("Resume headline")), [class*="resumeHeadline"] .edit').first
            await edit_btn.click(timeout=6000)
            await asyncio.sleep(1.0)
            ta = page.locator('#resumeHeadlineTxt, textarea[id*="resumeHeadline"]').first
            current = (await ta.input_value(timeout=5000)).strip()
            updated = current[:-1].strip() if current.endswith(".") else f"{current}."
            await ta.fill(updated)
            save_btn = page.locator(
                'form[name="resumeHeadlineForm"] button[type="submit"]:visible, '
                'button:text-is("Save"):visible'
            ).first
            await save_btn.click(timeout=6000)
            await asyncio.sleep(1.5)
            actions.append("Updated Resume Headline timestamp")
        except Exception as exc:
            actions.append(f"Headline toggle skipped ({exc})")

    if resume_path and Path(resume_path).exists():
        try:
            file_input = page.locator('input#attachCV, input[type="file"][accept*="pdf"], input[type="file"]').first
            await file_input.set_input_files(resume_path)
            await asyncio.sleep(3.0)
            actions.append(f"Re-uploaded resume ({Path(resume_path).name})")
        except Exception as exc:
            actions.append(f"Resume upload skipped ({exc})")

    shot = await _capture_screenshot_b64(page)
    return {
        "ok": any("Updated" in a or "Re-uploaded" in a for a in actions),
        "message": " • ".join(actions) or "Profile opened.",
        "screenshot_b64": shot,
        "checked_at": utc_now_iso(),
    }
