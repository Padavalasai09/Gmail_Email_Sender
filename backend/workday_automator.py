from __future__ import annotations

import asyncio
import base64
import json
import os
import re
import urllib.error
import urllib.request
from contextlib import suppress
from pathlib import Path
from typing import Any, Awaitable, Callable, Optional
from urllib.parse import urlparse

from playwright.async_api import BrowserContext, Page, Playwright, async_playwright

from models import CandidateProfile, WorkdayFieldAudit
from storage import find_best_qa_answer

BASE_DIR = Path(__file__).resolve().parent
WORKDAY_SESSION_DIR = BASE_DIR / "workday_session"
ROOT_ENV_LOCAL = BASE_DIR.parent / ".env.local"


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
                key, raw = line.split("=", 1)
                if key.strip() == name:
                    return raw.strip().strip('"').strip("'")
        except OSError:
            pass
    return ""


def is_workday_url(url: str, *, allow_local_test: bool = False) -> bool:
    try:
        parsed = urlparse(url.strip())
    except ValueError:
        return False
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        return False
    host = parsed.hostname.lower() if parsed.hostname else ""
    if allow_local_test and host in ("localhost", "127.0.0.1"):
        return True
    return (
        host.endswith(".myworkdayjobs.com")
        or host.endswith(".myworkdaysite.com")
        or host.endswith(".workday.com")
        or "workday" in host
    )


class WorkdayBrowserManager:
    """Dedicated persistent Chromium session for Workday portals (isolated from LinkedIn)."""

    def __init__(self, session_dir: Path = WORKDAY_SESSION_DIR) -> None:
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

    def _on_close(self) -> None:
        self._context = None

    async def ensure_context(self, headless: bool = False) -> BrowserContext:
        async with self._lock:
            if self._context is not None:
                try:
                    _ = self._context.pages
                    return self._context
                except Exception:
                    self._context = None
            self.session_dir.mkdir(parents=True, exist_ok=True)
            if self._playwright is None:
                self._playwright = await async_playwright().start()
            context = await self._playwright.chromium.launch_persistent_context(
                user_data_dir=str(self.session_dir),
                headless=headless,
                viewport={"width": 1360, "height": 900},
                args=["--disable-dev-shm-usage"],
            )
            context.on("close", self._on_close)
            self._context = context
            return context

    async def get_page(self, headless: bool = False) -> Page:
        context = await self.ensure_context(headless=headless)
        pages = [p for p in context.pages if not p.is_closed()]
        if pages:
            return pages[0]
        return await context.new_page()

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


async def draft_answer_with_gemini(
    question: str,
    profile: CandidateProfile,
    job_title: str,
    company: str,
    options: Optional[list[str]] = None,
) -> Optional[str]:
    """Generate a concise, strictly profile-grounded draft answer using Gemini REST API."""
    api_key = _read_env_value("GEMINI_API_KEY")
    if not api_key:
        return None
    model = _read_env_value("GEMINI_MODEL") or "gemini-2.5-flash"

    profile_summary = {
        "full_name": profile.full_name,
        "current_title": profile.current_title,
        "current_company": profile.current_company,
        "total_years_experience": profile.total_years_experience,
        "skills": profile.skills,
        "summary": profile.summary,
        "city": profile.city,
        "country": profile.country,
        "notice_period": profile.notice_period,
        "work_authorized": profile.work_authorized,
        "requires_sponsorship": profile.requires_sponsorship,
        "willing_to_relocate": profile.willing_to_relocate,
    }
    options_clause = (
        f"\nChoose the single best option verbatim from: {json.dumps(options)}"
        if options
        else ""
    )
    prompt = (
        "You are drafting an honest, concise job application answer for a human candidate to review BEFORE submitting.\n"
        f"Target role: {job_title or profile.role} at {company or 'the company'}.\n"
        "Strict rules:\n"
        "- Use ONLY facts present in the candidate profile JSON below.\n"
        "- Never invent degrees, certifications, employers, dates, or numerical achievements.\n"
        "- Keep open-ended answers to 2-4 crisp, professional sentences.\n"
        "- If the question cannot be truthfully answered from the profile (e.g., SSN, exact DOB, private legal history), reply exactly with: UNKNOWN.\n"
        "- Return ONLY the answer text (no quotes, no explanation)."
        f"{options_clause}\n\n"
        f"Candidate profile JSON:\n{json.dumps(profile_summary, ensure_ascii=False)}\n\n"
        f"Application question:\n{question}"
    )

    def _call() -> Optional[str]:
        url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
        body = json.dumps({
            "contents": [{"parts": [{"text": prompt}]}],
            "generationConfig": {"temperature": 0.25, "maxOutputTokens": 350},
        }).encode("utf-8")
        req = urllib.request.Request(
            url,
            data=body,
            headers={"Content-Type": "application/json", "x-goog-api-key": api_key},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=25) as resp:
                data = json.loads(resp.read().decode("utf-8"))
        except (urllib.error.URLError, TimeoutError, json.JSONDecodeError):
            return None
        candidates = data.get("candidates") or []
        if not candidates:
            return None
        parts = (candidates[0].get("content") or {}).get("parts") or []
        text = "".join(str(p.get("text", "")) for p in parts if isinstance(p, dict)).strip()
        if not text or text.upper() == "UNKNOWN" or text.upper().startswith("UNKNOWN."):
            return None
        return text

    return await asyncio.to_thread(_call)


def resolve_field_value(
    label: str,
    profile: CandidateProfile,
    automation_id: str = "",
    options: Optional[list[str]] = None,
) -> Optional[tuple[str, str]]:
    """
    Deterministically resolve a Workday field value from:
    1) Saved Q&A Memory (SQLite workday_qa_memory)
    2) Explicit Candidate Profile attributes / EEO defaults
    Returns (value, source) or None if unknown.
    """
    low = f"{label} {automation_id}".lower()

    # 1. Exact/fuzzy saved Q&A Memory (highest priority so user overrides stick!)
    qa_hit = find_best_qa_answer(label, profile.role) if label.strip() else None
    if qa_hit and qa_hit.answer.strip():
        return qa_hit.answer.strip(), "qa_memory"

    # 2. Identity & Contact
    if "firstname" in automation_id.lower() or re.search(r"\bfirst\s*name\b", low):
        return (profile.first_name, "profile") if profile.first_name else None
    if "lastname" in automation_id.lower() or re.search(r"\blast\s*name\b|\bsurname\b|\bfamily\s*name\b", low):
        return (profile.last_name, "profile") if profile.last_name else None
    if re.search(r"\bfull\s*name\b|\blegal\s*name\b", low) and "first" not in low and "last" not in low:
        return (profile.full_name, "profile") if profile.full_name else None
    if "email" in low and "confirm" not in low or "emailaddress" in automation_id.lower():
        return (profile.email, "profile") if profile.email else None
    if "phone" in low and "code" not in low and "type" not in low and "device" not in low and "extension" not in low:
        return (profile.phone, "profile") if profile.phone else None
    if "phonenumber" in automation_id.lower():
        return (profile.phone, "profile") if profile.phone else None
    if "addressline1" in automation_id.lower() or re.search(r"\baddress\s*line\s*1\b|\bstreet\s*address\b", low):
        return (profile.address_line1, "profile") if profile.address_line1 else None
    if "city" in low and "citizenship" not in low:
        return (profile.city, "profile") if profile.city else None
    if "postal" in low or "zip" in low or "pincode" in low:
        return (profile.postal_code, "profile") if profile.postal_code else None
    if re.search(r"\bstate\b|\bprovince\b|\bregion\b", low) and "statement" not in low and "united" not in low:
        return (profile.state, "profile") if profile.state else None
    if re.search(r"\bcountry\b", low) and "code" not in low and "phone" not in low:
        return (profile.country, "profile") if profile.country else None

    # 3. Links
    if "linkedin" in low:
        return (profile.linkedin_url, "profile") if profile.linkedin_url else None
    if "github" in low:
        return (profile.github_url, "profile") if profile.github_url else None
    if "portfolio" in low or "personal website" in low or ("website" in low and "source" not in low):
        val = profile.portfolio_url or profile.github_url or profile.linkedin_url
        return (val, "profile") if val else None

    # 4. Workday standard meta / logistics questions
    if re.search(r"how did you hear|referral source|source\b", low) and "open source" not in low:
        return (profile.referral_source or "LinkedIn", "default")
    if re.search(r"previously\s+(?:worked|employed)|former\s+employee|previous\s+worker", low):
        return (profile.previously_worked or "No", "default")
    if re.search(r"authorized\s+to\s+work|legally\s+authorized|eligible\s+to\s+work|right\s+to\s+work", low):
        return (profile.work_authorized or "Yes", "profile")
    if re.search(r"sponsor(?:ship)?|visa\s+sponsorship", low):
        return (profile.requires_sponsorship or "No", "profile")
    if re.search(r"willing\s+to\s+relocate|open\s+to\s+relocat", low):
        return (profile.willing_to_relocate or "Yes", "profile")
    if re.search(r"notice\s+period|when\s+can\s+you\s+start|availability|joining\s+time", low):
        return (profile.notice_period, "profile") if profile.notice_period else None
    if re.search(r"current\s+(?:ctc|salary|compensation)", low):
        return (profile.current_ctc, "profile") if profile.current_ctc else None
    if re.search(r"expected\s+(?:ctc|salary|compensation)|desired\s+salary|salary\s+expectation", low):
        return (profile.expected_ctc, "profile") if profile.expected_ctc else None
    if re.search(r"years?\s+of\s+experience|total\s+experience|relevant\s+experience", low):
        yrs = profile.total_years_experience
        yrs_str = str(int(yrs)) if float(yrs).is_integer() else str(yrs)
        return (yrs_str, "profile")
    if re.search(r"current\s+(?:company|employer|organization)", low):
        return (profile.current_company, "profile") if profile.current_company else None
    if re.search(r"current\s+(?:title|role|designation|job\s+title)", low):
        return (profile.current_title, "profile") if profile.current_title else None

    # 5. Voluntary / EEO disclosures -> default safely to Decline to answer / Prefer not to say
    if re.search(r"\b(gender|race|ethnicity|veteran|disability|hispanic|latino|lgbtq|sexual\s+orientation|pronouns|self[- ]identify)\b", low):
        return (profile.eeo_default or "Decline to answer", "default")

    # 6. Terms / acknowledgment checkboxes
    if re.search(r"agree|acknowledge|certify|consent|privacy\s+policy|terms", low):
        return ("Yes", "default")

    return None


def _pick_best_option(desired: str, options: list[str]) -> Optional[str]:
    if not desired or not options:
        return None
    d = desired.strip().lower()
    # Exact match
    for opt in options:
        if opt.strip().lower() == d:
            return opt
    # Decline/prefer not to say equivalence
    if any(k in d for k in ("decline", "prefer not", "choose not", "wish not")):
        for opt in options:
            ol = opt.lower()
            if any(k in ol for k in ("decline", "prefer not", "choose not", "wish not", "do not wish")):
                return opt
    # Substring match
    for opt in options:
        ol = opt.strip().lower()
        if d in ol or ol in d:
            return opt
    return None


DETECT_AUTH_OR_CHALLENGE_JS = r"""
() => {
  const url = (window.location.href || '').toLowerCase();
  const text = ((document.body && document.body.innerText) || '').toLowerCase();
  if (url.includes('/login') || url.includes('/signin') || url.includes('/register')) {
    return { blocked: true, reason: 'Workday login / account creation required.' };
  }
  if (document.querySelector('input[type="password"]')) {
    return { blocked: true, reason: 'Workday sign-in password screen detected.' };
  }
  if (
    document.querySelector('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="turnstile"]') ||
    /verify you are human|complete the captcha|security verification/.test(text)
  ) {
    return { blocked: true, reason: 'Verification / CAPTCHA detected — complete it manually in Chromium.' };
  }
  if (/check your email|verify your email address|verification code/.test(text) && text.length < 2500) {
    return { blocked: true, reason: 'Email verification required — complete it manually, then click Resume.' };
  }
  return { blocked: false, reason: '' };
}
"""


DETECT_STEP_NAME_JS = r"""
() => {
  const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const activeStep = document.querySelector(
    '[data-automation-id="progressBarActiveStep"], [aria-current="step"], li.css-1q2dra3'
  );
  if (activeStep && activeStep.innerText) {
    const txt = clean(activeStep.innerText);
    if (txt && txt.length <= 100) return txt;
  }
  const h2 = document.querySelector('h2[data-automation-id="pageHeaderTitle"], main h2, main h1, h1');
  if (h2 && h2.innerText) return clean(h2.innerText).slice(0, 80);
  return 'Application Form';
}
"""


DETECT_PAGE_STATE_JS = r"""
() => {
  const isVisible = (el) => {
    if (!el) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    const r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1;
  };
  const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const url = (window.location.href || '').toLowerCase();
  const bodyText = ((document.body && document.body.innerText) || '').toLowerCase();

  const hasAuth = (
    url.includes('/login') ||
    url.includes('/signin') ||
    url.includes('/register') ||
    Array.from(document.querySelectorAll('input[type="password"]')).some(isVisible) ||
    Array.from(document.querySelectorAll('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="turnstile"]')).some(isVisible) ||
    /verify you are human|complete the captcha|security verification/.test(bodyText)
  );

  // Active loading spinners / skeleton shimmers / busy states
  const loadingSelectors = [
    '[data-automation-id="loadingSpinner"]',
    '[data-automation-id="spinner"]',
    '[data-automation-id="skeleton"]',
    '[data-automation-id="loading-indicator"]',
    '[data-automation-id="wd-LoadingPanel"]',
    '[role="progressbar"]',
    '[aria-busy="true"]',
    '.loading-spinner',
    '.skeleton',
    '[class*="shimmer"]',
    '[class*="skeleton"]',
    '[class*="loadingSpinner"]',
  ];
  let loading = false;
  for (const sel of loadingSelectors) {
    for (const el of document.querySelectorAll(sel)) {
      if (isVisible(el)) {
        // Ignore progress bar steppers (e.g., Step 1 of 5) which sometimes use role="progressbar"
        const autoId = (el.getAttribute('data-automation-id') || '').toLowerCase();
        const role = (el.getAttribute('role') || '').toLowerCase();
        if (autoId.includes('progress') && !autoId.includes('upload') && !autoId.includes('loading')) continue;
        if (role === 'progressbar' && el.getAttribute('aria-valuemax') && el.closest('[data-automation-id="progressBar"]')) continue;
        loading = true;
        break;
      }
    }
    if (loading) break;
  }

  // Also detect Workday's unlabeled gray shimmer placeholder blocks directly under the progress bar
  const mainEl = document.querySelector('[data-automation-id="applyFlowPage"], [data-automation-id="applyFlowAutoFillPage"], main, [role="main"]');
  const hasFileInput = document.querySelector('input[data-automation-id="file-upload-input-ref"], input[type="file"]') !== null;
  const hasDropzone = Array.from(document.querySelectorAll('[data-automation-id="file-upload-drop-zone"], [data-automation-id="select-files"]')).some(isVisible);

  const visibleInputs = Array.from(document.querySelectorAll(
    'input:not([type="hidden"]):not([type="file"]):not([type="submit"]):not([type="button"]), textarea, select, button[aria-haspopup="listbox"]'
  )).filter((el) => isVisible(el) && !el.closest('header, nav, [data-automation-id="cookieBanner"], [id*="cookie" i]'));

  const controlCount = visibleInputs.length + (hasFileInput ? 1 : 0) + (hasDropzone ? 1 : 0);

  const nextBtnSelectors = [
    'button[data-automation-id="pageFooterNextButton"]',
    'button[data-automation-id="bottom-navigation-next-button"]',
    'button[data-automation-id="submit-button"]',
  ];
  let hasNextBtn = nextBtnSelectors.some((sel) => Array.from(document.querySelectorAll(sel)).some(isVisible));
  if (!hasNextBtn) {
    for (const btn of document.querySelectorAll('button, [role="button"]')) {
      if (!isVisible(btn)) continue;
      if (btn.closest('header, nav, footer, [data-automation-id="cookieBanner"], [id*="cookie" i], [class*="cookie" i]')) continue;
      const t = clean(btn.innerText || btn.textContent || '');
      if (/^(save and continue|continue|next|submit|submit application)$/i.test(t)) {
        hasNextBtn = true;
        break;
      }
    }
  }

  let hasApplyEntry = false;
  for (const el of document.querySelectorAll('a[data-automation-id="adventureButton"], button[data-automation-id="adventureButton"], a[data-automation-id="autofillWithResume"], button[data-automation-id="autofillWithResume"], a[data-automation-id="applyManually"], button[data-automation-id="applyManually"]')) {
    if (isVisible(el)) {
      hasApplyEntry = true;
      break;
    }
  }

  const activeStep = document.querySelector('[data-automation-id="progressBarActiveStep"], [aria-current="step"], li.css-1q2dra3');
  const h2 = document.querySelector('h2[data-automation-id="pageHeaderTitle"], main h2, main h1, h1');
  const stepName = (activeStep && clean(activeStep.innerText).slice(0, 100)) || (h2 && clean(h2.innerText).slice(0, 80)) || 'Application Form';

  const hasUploadInProgress = Array.from(document.querySelectorAll(
    '[data-automation-id*="uploadProgress"], [data-automation-id="file-upload-item"] [role="progressbar"], [data-automation-id*="loading"]'
  )).some(isVisible);

  // Sample labels/placeholders for change detection between steps
  const sigLabels = visibleInputs.slice(0, 6).map((el) => clean(el.getAttribute('aria-label') || el.getAttribute('name') || el.getAttribute('data-automation-id') || el.id || el.tagName)).join('|');

  return {
    loading,
    hasAuth,
    hasControls: controlCount > 0,
    controlCount,
    hasFileInput,
    hasDropzone,
    hasNextBtn,
    hasApplyEntry,
    hasUploadInProgress,
    stepName,
    urlPath: window.location.pathname || '',
    sigLabels,
    hasMain: !!mainEl,
  };
}
"""


LOCATE_NEXT_BUTTON_JS = r"""
() => {
  // Clear previous marker
  for (const old of document.querySelectorAll('[data-wd-next]')) {
    old.removeAttribute('data-wd-next');
  }
  const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const isVisible = (el) => {
    if (!el) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    const r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1;
  };
  const isExcluded = (el) => {
    if (el.closest('header, nav, [data-automation-id="cookieBanner"], [id*="cookie" i], [class*="cookie" i]')) return true;
    const t = clean(el.innerText || el.textContent || '').toLowerCase();
    if (/^(back|previous|cancel|decline|accept cookies|accept all|sign out|settings|close|dismiss|save for later)$/.test(t)) return true;
    return false;
  };
  const isDisabled = (el) => Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true');

  const exactCandidates = [
    'button[data-automation-id="pageFooterNextButton"]',
    'button[data-automation-id="bottom-navigation-next-button"]',
    'button[data-automation-id="submit-button"]',
  ];
  for (const sel of exactCandidates) {
    for (const el of document.querySelectorAll(sel)) {
      if (isVisible(el) && !isExcluded(el)) {
        el.setAttribute('data-wd-next', '1');
        return {
          found: true,
          label: clean(el.innerText || el.textContent || el.getAttribute('aria-label') || ''),
          disabled: isDisabled(el),
          automationId: el.getAttribute('data-automation-id') || '',
        };
      }
    }
  }

  const textPriority = [
    /^save\s+and\s+continue$/i,
    /^submit\s+application$/i,
    /^submit$/i,
    /^continue$/i,
    /^next$/i,
    /^review$/i,
  ];
  const allBtns = Array.from(document.querySelectorAll('button, [role="button"]')).filter((el) => isVisible(el) && !isExcluded(el));
  for (const pat of textPriority) {
    const match = allBtns.find((el) => pat.test(clean(el.innerText || el.textContent || '')));
    if (match) {
      match.setAttribute('data-wd-next', '1');
      return {
        found: true,
        label: clean(match.innerText || match.textContent || ''),
        disabled: isDisabled(match),
        automationId: match.getAttribute('data-automation-id') || '',
      };
    }
  }

  return { found: false, label: '', disabled: false, automationId: '' };
}
"""


COLLECT_FORM_CONTROLS_JS = r"""
() => {
  const clean = (s) => (s || '').replace(/\s+/g, ' ').replace(/\*+$/g, '').trim();
  const isVisible = (el) => {
    if (!el) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const getLabel = (el) => {
    if (el.id) {
      const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (lbl) return clean(lbl.innerText || lbl.textContent);
    }
    const ariaLabel = el.getAttribute('aria-label');
    if (ariaLabel) return clean(ariaLabel);
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const parts = labelledBy.split(/\s+/).map((id) => {
        const ref = document.getElementById(id);
        return ref ? clean(ref.innerText || ref.textContent) : '';
      }).filter(Boolean);
      if (parts.length) return parts.join(' ');
    }
    const fs = el.closest('fieldset');
    if (fs) {
      const legend = fs.querySelector('legend');
      if (legend) return clean(legend.innerText || legend.textContent);
    }
    const fg = el.closest('[data-automation-id^="formField-"], .form-field, [role="group"]');
    if (fg) {
      const lbl = fg.querySelector('label, legend, [data-automation-id="formLabel"]');
      if (lbl) return clean(lbl.innerText || lbl.textContent);
    }
    return clean(el.getAttribute('placeholder') || el.getAttribute('name') || el.getAttribute('data-automation-id') || '');
  };

  const fields = [];
  let idx = 0;

  // Text / email / tel / url / number / textarea inputs
  for (const el of document.querySelectorAll('input:not([type="hidden"]):not([type="file"]):not([type="submit"]):not([type="button"]):not([type="radio"]):not([type="checkbox"]), textarea')) {
    if (!isVisible(el) || el.disabled || el.readOnly) continue;
    const autoId = el.getAttribute('data-automation-id') || '';
    const label = getLabel(el);
    if (!label && !autoId) continue;
    el.setAttribute('data-wd-idx', String(idx));
    fields.push({
      idx,
      tag: el.tagName.toLowerCase(),
      type: el.tagName === 'TEXTAREA' ? 'textarea' : (el.getAttribute('type') || 'text'),
      label,
      automation_id: autoId,
      value: (el.value || '').trim(),
      required: el.required || el.getAttribute('aria-required') === 'true',
      options: [],
    });
    idx += 1;
  }

  // Native <select> elements
  for (const el of document.querySelectorAll('select')) {
    if (!isVisible(el) || el.disabled) continue;
    const autoId = el.getAttribute('data-automation-id') || '';
    const label = getLabel(el);
    const options = Array.from(el.options).map((o) => clean(o.text)).filter((t) => t && !/^select\b|^--/i.test(t));
    el.setAttribute('data-wd-idx', String(idx));
    fields.push({
      idx,
      tag: 'select',
      type: 'select',
      label,
      automation_id: autoId,
      value: el.value && el.selectedIndex >= 0 ? clean(el.options[el.selectedIndex].text) : '',
      required: el.required || el.getAttribute('aria-required') === 'true',
      options,
    });
    idx += 1;
  }

  // Workday custom listbox dropdown buttons
  for (const btn of document.querySelectorAll('button[aria-haspopup="listbox"]')) {
    if (!isVisible(btn) || btn.disabled) continue;
    const autoId = btn.getAttribute('data-automation-id') || '';
    const label = getLabel(btn);
    if (!label && !autoId) continue;
    const currentText = clean(btn.innerText || btn.textContent || '');
    const isUnset = !currentText || /^select\s*one$/i.test(currentText);
    btn.setAttribute('data-wd-idx', String(idx));
    fields.push({
      idx,
      tag: 'listbox',
      type: 'select',
      label,
      automation_id: autoId,
      value: isUnset ? '' : currentText,
      required: btn.getAttribute('aria-required') === 'true',
      options: [],
    });
    idx += 1;
  }

  // Fieldset radio groups
  for (const fs of document.querySelectorAll('fieldset')) {
    if (!isVisible(fs)) continue;
    const radios = Array.from(fs.querySelectorAll('input[type="radio"]'));
    if (radios.length === 0) continue;
    const legend = fs.querySelector('legend');
    const label = legend ? clean(legend.innerText || legend.textContent) : '';
    if (!label) continue;
    const checked = radios.find((r) => r.checked);
    const opts = radios.map((r) => {
      const lbl = r.id ? document.querySelector(`label[for="${CSS.escape(r.id)}"]`) : r.closest('label');
      return clean(lbl ? (lbl.innerText || lbl.textContent) : (r.value || ''));
    }).filter(Boolean);
    fs.setAttribute('data-wd-idx', String(idx));
    fields.push({
      idx,
      tag: 'radio_group',
      type: 'radio',
      label,
      automation_id: fs.getAttribute('data-automation-id') || '',
      value: checked ? 'checked' : '',
      required: radios.some((r) => r.required || r.getAttribute('aria-required') === 'true'),
      options: opts,
    });
    idx += 1;
  }

  // Standalone checkboxes (e.g. consent / terms)
  for (const cb of document.querySelectorAll('input[type="checkbox"]')) {
    if (!isVisible(cb) || cb.disabled) continue;
    const label = getLabel(cb);
    if (!label) continue;
    cb.setAttribute('data-wd-idx', String(idx));
    fields.push({
      idx,
      tag: 'checkbox',
      type: 'checkbox',
      label,
      automation_id: cb.getAttribute('data-automation-id') || '',
      value: cb.checked ? 'checked' : '',
      required: cb.required || cb.getAttribute('aria-required') === 'true',
      options: [],
    });
    idx += 1;
  }

  return fields;
}
"""


async def _capture_screenshot_b64(page: Page) -> Optional[str]:
    try:
        png = await page.screenshot(type="png", full_page=False, timeout=10000)
        return f"data:image/png;base64,{base64.b64encode(png).decode('ascii')}"
    except Exception:
        return None


async def _wait_for_workday_ready(
    page: Page,
    stop_event: asyncio.Event,
    timeout_s: float = 30.0,
    on_log: Optional[Callable[[str, str], Awaitable[None]]] = None,
) -> dict[str, Any]:
    """
    Poll until Workday's SPA loading spinners/skeletons disappear AND interactive
    controls / navigation buttons / apply entry / auth screen finish rendering.
    """
    loop = asyncio.get_running_loop()
    start = loop.time()
    deadline = start + timeout_s
    consecutive_ready = 0
    logged_waiting = False
    last_state: dict[str, Any] = {}

    while loop.time() < deadline and not stop_event.is_set():
        try:
            state = await page.evaluate(DETECT_PAGE_STATE_JS)
        except Exception:
            await asyncio.sleep(0.5)
            continue
        last_state = state

        if state.get("hasAuth"):
            return state

        has_content = bool(state.get("hasControls") or state.get("hasNextBtn") or state.get("hasApplyEntry"))
        is_loading = bool(state.get("loading"))
        elapsed = loop.time() - start

        # Ready once loading clears and real controls/buttons are visible (stable for 2 polls).
        if has_content and not is_loading:
            consecutive_ready += 1
            if consecutive_ready >= 2:
                return state
        # Fallback: if a benign background aria-busy/spinner persists >10s while form IS rendered, proceed.
        elif has_content and elapsed >= 10.0:
            if on_log and not logged_waiting:
                await on_log("info", "Form controls are visible; proceeding despite background loading indicator.")
            return state
        else:
            consecutive_ready = 0
            if on_log and not logged_waiting and elapsed >= 2.5:
                logged_waiting = True
                await on_log("info", "Waiting for Workday page content to finish loading...")

        await asyncio.sleep(0.5)

    return last_state


async def _wait_for_resume_parse(
    page: Page,
    stop_event: asyncio.Event,
    timeout_s: float = 20.0,
) -> None:
    """Wait for Workday to finish uploading/parsing an attached resume before clicking Continue."""
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout_s
    await asyncio.sleep(1.0)
    while loop.time() < deadline and not stop_event.is_set():
        try:
            state = await page.evaluate(DETECT_PAGE_STATE_JS)
            btn_info = await page.evaluate(LOCATE_NEXT_BUTTON_JS)
        except Exception:
            await asyncio.sleep(0.5)
            continue
        if not state.get("loading") and not state.get("hasUploadInProgress"):
            if btn_info.get("found") and not btn_info.get("disabled"):
                return
            if not btn_info.get("found"):
                return
        await asyncio.sleep(0.6)


async def _wait_for_step_transition(
    page: Page,
    prev_sig: tuple[str, str, str],
    stop_event: asyncio.Event,
    timeout_s: float = 10.0,
) -> tuple[bool, dict[str, Any]]:
    """Poll after clicking Next/Continue until the URL, step name, or form fields change."""
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout_s
    last_state: dict[str, Any] = {}
    while loop.time() < deadline and not stop_event.is_set():
        await asyncio.sleep(0.6)
        try:
            state = await page.evaluate(DETECT_PAGE_STATE_JS)
        except Exception:
            continue
        last_state = state
        cur_sig = (state.get("urlPath", ""), state.get("stepName", ""), state.get("sigLabels", ""))
        if state.get("hasAuth"):
            return True, state
        if cur_sig != prev_sig and not state.get("loading"):
            return True, state
        # If there's an immediate validation error banner, return early so we can pause for the user.
        if not state.get("loading"):
            try:
                err_count = await page.locator(
                    '[data-automation-id="errorBanner"], [data-automation-id="errorMessage"], [role="alert"]'
                ).count()
                if err_count > 0 and (loop.time() > deadline - timeout_s + 2.0):
                    return False, state
            except Exception:
                pass
    return False, last_state


async def run_workday_autofill(
    *,
    browser_manager: WorkdayBrowserManager,
    job_url: str,
    profile: CandidateProfile,
    company: str,
    job_title: str,
    resume_path: str,
    resume_file_name: str,
    use_ai_drafting: bool,
    stop_event: asyncio.Event,
    resume_event: asyncio.Event,
    on_log: Callable[[str, str], Awaitable[None]],
    on_state: Callable[[dict[str, Any]], Awaitable[None]],
    headless: bool = False,
) -> dict[str, Any]:
    """
    Walk a Workday job application, wait for SPA loading/skeletons, upload resume,
    fill known fields + saved Q&A + optional Gemini AI drafts (always flagged Needs Review),
    pause for human click/fix whenever a control is missing or blocked, and keep continuing
    through every step until reaching the final Review/Submit screen (HARD-STOP before Submit).
    """
    filled_fields: list[WorkdayFieldAudit] = []
    needs_review_fields: list[WorkdayFieldAudit] = []
    unknown_questions: list[WorkdayFieldAudit] = []
    warnings: list[str] = []
    filled_keys: set[tuple[str, str]] = set()
    review_keys: set[str] = set()
    unknown_keys: set[str] = set()
    resume_uploaded = False
    current_step = "Opening Workday portal"
    paused_manual_needed = False

    async def sync_state(status: str = "running", screenshot: Optional[str] = None) -> None:
        await on_state({
            "status": status,
            "current_step": current_step,
            "filled_fields": filled_fields,
            "needs_review_fields": needs_review_fields,
            "unknown_questions": unknown_questions,
            "warnings": warnings,
            "screenshot_base64": screenshot,
        })

    async def pause_for_user(page_ref: Page, reason: str) -> bool:
        nonlocal paused_manual_needed
        paused_manual_needed = True
        resume_event.clear()
        await on_log("auth", f"Paused: {reason} Do this in Chromium, then click 'Resume Auto-Fill' to continue.")
        with suppress(Exception):
            await page_ref.bring_to_front()
        shot = await _capture_screenshot_b64(page_ref)
        await sync_state(status="paused_auth", screenshot=shot)
        while not resume_event.is_set() and not stop_event.is_set():
            await asyncio.sleep(0.35)
        if stop_event.is_set():
            return False
        resume_event.clear()
        paused_manual_needed = False
        await sync_state(status="running")
        await on_log("info", "Resuming Workday auto-fill — checking current page state...")
        return True

    await on_log("info", f"Opening Workday portal: {job_url}")
    page = await browser_manager.get_page(headless=headless)
    with suppress(Exception):
        await page.bring_to_front()

    try:
        await page.goto(job_url, wait_until="domcontentloaded", timeout=45000)
    except Exception as exc:
        await on_log("error", f"Could not open portal URL: {exc}")
        return {
            "status": "error",
            "current_step": current_step,
            "filled_fields": filled_fields,
            "needs_review_fields": needs_review_fields,
            "unknown_questions": unknown_questions,
            "warnings": warnings,
            "error_message": str(exc),
        }

    # Wait for initial SPA shell / skeleton to finish rendering.
    ready_state = await _wait_for_workday_ready(page, stop_event, timeout_s=30.0, on_log=on_log)
    if stop_event.is_set():
        return {"status": "stopped", "current_step": current_step, "filled_fields": filled_fields, "needs_review_fields": needs_review_fields, "unknown_questions": unknown_questions, "warnings": warnings}

    # Initial auth/CAPTCHA check.
    auth_check = await page.evaluate(DETECT_AUTH_OR_CHALLENGE_JS)
    if auth_check.get("blocked"):
        ok = await pause_for_user(page, auth_check.get("reason") or "Sign in required.")
        if not ok:
            return {"status": "stopped", "current_step": current_step, "filled_fields": filled_fields, "needs_review_fields": needs_review_fields, "unknown_questions": unknown_questions, "warnings": warnings}
        await _wait_for_workday_ready(page, stop_event, timeout_s=25.0, on_log=on_log)

    # Click Apply -> Autofill with Resume / Apply Manually if on the job landing page.
    is_already_in_apply_flow = bool(re.search(r"/apply(/|$|\?)", page.url, re.IGNORECASE))
    if not is_already_in_apply_flow:
        for _ in range(2):
            if stop_event.is_set():
                break
            apply_btn = page.locator(
                'a[data-automation-id="adventureButton"], button[data-automation-id="adventureButton"]'
            ).first
            if await apply_btn.count() > 0 and await apply_btn.is_visible():
                label_text = ((await apply_btn.inner_text()) or "").strip()
                if re.fullmatch(r"apply(?:\s+now)?", label_text, re.IGNORECASE):
                    await on_log("info", f"Clicking '{label_text}'...")
                    with suppress(Exception):
                        await apply_btn.click(timeout=5000)
                        await _wait_for_workday_ready(page, stop_event, timeout_s=20.0, on_log=on_log)
            autofill_btn = page.locator(
                'a[data-automation-id="autofillWithResume"], button[data-automation-id="autofillWithResume"], a:has-text("Autofill with Resume"), button:has-text("Autofill with Resume")'
            ).first
            if await autofill_btn.count() > 0 and await autofill_btn.is_visible():
                await on_log("info", "Selecting 'Autofill with Resume'...")
                with suppress(Exception):
                    await autofill_btn.click(timeout=5000)
                    await _wait_for_workday_ready(page, stop_event, timeout_s=25.0, on_log=on_log)
                    break
            manual_btn = page.locator(
                'a[data-automation-id="applyManually"], button[data-automation-id="applyManually"], a:has-text("Apply Manually"), button:has-text("Apply Manually")'
            ).first
            if await manual_btn.count() > 0 and await manual_btn.is_visible():
                await on_log("info", "Selecting 'Apply Manually'...")
                with suppress(Exception):
                    await manual_btn.click(timeout=5000)
                    await _wait_for_workday_ready(page, stop_event, timeout_s=25.0, on_log=on_log)
                    break

    # Multi-step form loop — continues until reaching the final Review/Submit step or Stop.
    step_num = 0
    last_logged_step = ""
    reached_end = False

    for _iteration in range(25):
        if stop_event.is_set():
            break

        # Wait until this step's loading skeleton / spinner clears and real controls appear.
        page_state = await _wait_for_workday_ready(page, stop_event, timeout_s=30.0, on_log=on_log)
        if stop_event.is_set():
            break

        auth_check = await page.evaluate(DETECT_AUTH_OR_CHALLENGE_JS)
        if auth_check.get("blocked"):
            ok = await pause_for_user(page, auth_check.get("reason") or "Sign in required.")
            if not ok:
                break
            continue

        # If the page timed out with NO controls and NO Next button, pause for human instead of quitting!
        if not page_state.get("hasControls") and not page_state.get("hasNextBtn"):
            current_step = page_state.get("stepName") or current_step
            msg = f"Step '{current_step}' did not finish loading any form controls or buttons."
            warnings.append(msg)
            ok = await pause_for_user(
                page,
                f"{msg} Wait for it to finish loading or click the needed button in Chromium.",
            )
            if not ok:
                break
            continue

        current_step = await page.evaluate(DETECT_STEP_NAME_JS)
        if current_step != last_logged_step:
            step_num += 1
            last_logged_step = current_step
            await on_log("info", f"Step {step_num}: {current_step}")
        else:
            await on_log("info", f"Re-checking step: {current_step}")
        await sync_state(status="running")

        # Locate the Next / Save and Continue / Submit button with broad Workday selectors.
        next_info = await page.evaluate(LOCATE_NEXT_BUTTON_JS)
        next_label = (next_info.get("label") or "").strip() if next_info.get("found") else ""

        # Hard-stop detection: ONLY stop when we genuinely reached the Review step or Submit button!
        is_review_step = (
            bool(re.search(r"\breview\b", current_step, re.IGNORECASE))
            or bool(re.search(r"\bsubmit\b", next_label, re.IGNORECASE))
        )
        if is_review_step:
            reached_end = True
            await on_log(
                "success",
                f"Reached final review step ('{current_step}'). STOPPING BEFORE SUBMIT for your manual approval.",
            )
            break

        # Upload resume if a file input is present on this step and not yet uploaded.
        is_autofill_step = bool(re.search(r"autofill|resume|upload", current_step, re.IGNORECASE))
        if resume_path and Path(resume_path).exists() and not resume_uploaded:
            file_input = page.locator('input[data-automation-id="file-upload-input-ref"], input[type="file"]').first
            if await file_input.count() > 0:
                try:
                    await file_input.set_input_files(resume_path)
                    resume_uploaded = True
                    rkey = ("resume", "upload")
                    if rkey not in filled_keys:
                        filled_keys.add(rkey)
                        filled_fields.append(WorkdayFieldAudit(
                            field_label="Resume Upload",
                            value=resume_file_name or Path(resume_path).name,
                            source="profile",
                            step=current_step,
                            field_type="file",
                        ))
                    await on_log("success", f"Uploaded resume: {resume_file_name or Path(resume_path).name} — waiting for Workday to process...")
                    await _wait_for_resume_parse(page, stop_event, timeout_s=20.0)
                except Exception as exc:
                    warnings.append(f"Resume upload failed: {exc}")
                    await on_log("warn", f"Could not upload resume automatically: {exc}")
                    if is_autofill_step:
                        ok = await pause_for_user(
                            page,
                            "Automatic resume upload failed. Please upload your resume in Chromium.",
                        )
                        if not ok:
                            break
                        continue
            elif is_autofill_step and not page_state.get("hasNextBtn"):
                ok = await pause_for_user(
                    page,
                    "Resume upload field was not found on the Autofill with Resume step. Please upload it or click Continue in Chromium.",
                )
                if not ok:
                    break
                continue

        # Inspect and fill visible form controls on this step.
        controls = await page.evaluate(COLLECT_FORM_CONTROLS_JS)
        for ctrl in controls:
            if stop_event.is_set():
                break
            idx = ctrl["idx"]
            tag = ctrl["tag"]
            ftype = ctrl["type"]
            label = (ctrl.get("label") or "").strip()
            auto_id = (ctrl.get("automation_id") or "").strip()
            current_val = (ctrl.get("value") or "").strip()
            options: list[str] = ctrl.get("options") or []

            # Do not overwrite already populated values (e.g., from Workday's resume parser).
            if current_val:
                continue

            resolved = resolve_field_value(label, profile, auto_id, options)
            used_ai = False
            needs_review = False

            if resolved is None and use_ai_drafting and tag in ("input", "textarea") and ftype in ("text", "textarea") and len(label) >= 12:
                ai_draft = await draft_answer_with_gemini(
                    question=label,
                    profile=profile,
                    job_title=job_title,
                    company=company,
                    options=options or None,
                )
                if ai_draft:
                    resolved = (ai_draft, "ai_draft")
                    used_ai = True
                    needs_review = True

            if resolved is None:
                # Record unanswered screening questions so user can answer & save to Q&A memory!
                qkey = label.lower()
                if label and (ctrl.get("required") or len(label) >= 8) and qkey not in unknown_keys:
                    unknown_keys.add(qkey)
                    unknown_questions.append(WorkdayFieldAudit(
                        field_label=label,
                        value="",
                        source="unfilled",
                        step=current_step,
                        needs_review=True,
                        field_type=ftype,
                        options=options,
                        automation_id=auto_id,
                    ))
                    await on_log("warn", f"[UNKNOWN] {label} — saved to review queue")
                continue

            desired_value, source = resolved
            loc = page.locator(f'[data-wd-idx="{idx}"]').first
            try:
                if tag in ("input", "textarea"):
                    await loc.fill(desired_value, timeout=5000)
                elif tag == "select":
                    chosen = _pick_best_option(desired_value, options) or desired_value
                    await loc.select_option(label=chosen, timeout=5000)
                    desired_value = chosen
                elif tag == "listbox":
                    await loc.click(timeout=5000)
                    await asyncio.sleep(0.4)
                    opt_loc = page.locator('[data-automation-id="promptOption"], [role="option"]')
                    opt_texts = [t.strip() for t in await opt_loc.all_inner_texts() if t.strip()]
                    chosen = _pick_best_option(desired_value, opt_texts)
                    if chosen:
                        await opt_loc.filter(has_text=chosen).first.click(timeout=4000)
                        desired_value = chosen
                    else:
                        await page.keyboard.press("Escape")
                        qkey = label.lower()
                        if qkey not in unknown_keys:
                            unknown_keys.add(qkey)
                            unknown_questions.append(WorkdayFieldAudit(
                                field_label=label,
                                value="",
                                source="unfilled",
                                step=current_step,
                                needs_review=True,
                                field_type="select",
                                options=opt_texts[:20],
                                automation_id=auto_id,
                            ))
                        await on_log("warn", f"[UNKNOWN OPTION] {label} — wanted '{desired_value}'")
                        continue
                elif tag == "radio_group":
                    chosen = _pick_best_option(desired_value, options)
                    if chosen:
                        radio_lbl = loc.locator(f'label:has-text("{chosen}")').first
                        if await radio_lbl.count() > 0:
                            await radio_lbl.click(timeout=4000)
                        desired_value = chosen
                    else:
                        qkey = label.lower()
                        if qkey not in unknown_keys:
                            unknown_keys.add(qkey)
                            unknown_questions.append(WorkdayFieldAudit(
                                field_label=label,
                                value="",
                                source="unfilled",
                                step=current_step,
                                needs_review=True,
                                field_type="radio",
                                options=options,
                                automation_id=auto_id,
                            ))
                        continue
                elif tag == "checkbox":
                    if desired_value.lower() in ("yes", "true", "checked", "agree"):
                        await loc.check(timeout=4000)

                audit = WorkdayFieldAudit(
                    field_label=label or auto_id,
                    value=desired_value,
                    source="ai_draft" if used_ai else source,  # type: ignore[arg-type]
                    step=current_step,
                    needs_review=needs_review,
                    approved=not needs_review,
                    field_type=ftype,
                    options=options,
                    automation_id=auto_id,
                )
                if needs_review:
                    rkey = (label or auto_id).lower()
                    if rkey not in review_keys:
                        review_keys.add(rkey)
                        needs_review_fields.append(audit)
                    await on_log("auth", f"[AI DRAFT — NEEDS REVIEW] {label}")
                else:
                    fkey = (current_step.lower(), (label or auto_id).lower())
                    if fkey not in filled_keys:
                        filled_keys.add(fkey)
                        filled_fields.append(audit)
                    await on_log("success", f"[FILLED:{source}] {label} = {desired_value[:60]}")
            except Exception as exc:
                warnings.append(f"Failed filling '{label}': {str(exc)[:120]}")
                await on_log("warn", f"[ERROR] {label}: {str(exc)[:120]}")

        await sync_state(status="running")
        if stop_event.is_set():
            break

        # Re-locate Next / Continue / Save and Continue button after filling the step.
        next_info = await page.evaluate(LOCATE_NEXT_BUTTON_JS)
        next_label = (next_info.get("label") or "").strip() if next_info.get("found") else ""

        if not next_info.get("found"):
            warnings.append(f"No 'Next / Continue' button found on '{current_step}' — paused for you to click it.")
            ok = await pause_for_user(
                page,
                f"Could not find a 'Next / Continue / Save and Continue' button on '{current_step}'. Please click it in Chromium.",
            )
            if not ok:
                break
            continue

        if re.search(r"\bsubmit\b", next_label, re.IGNORECASE):
            reached_end = True
            await on_log("success", f"Next button is '{next_label}' — HARD STOP for your manual approval.")
            break

        if next_info.get("disabled"):
            warnings.append(f"'{next_label}' button is disabled on '{current_step}' — paused for manual completion.")
            ok = await pause_for_user(
                page,
                f"The '{next_label}' button is currently disabled on '{current_step}' (likely missing a required field or upload). Complete it and click '{next_label}' in Chromium.",
            )
            if not ok:
                break
            continue

        # Capture step signature before clicking Next so we can verify real advancement.
        before_state = await page.evaluate(DETECT_PAGE_STATE_JS)
        prev_sig = (before_state.get("urlPath", ""), before_state.get("stepName", ""), before_state.get("sigLabels", ""))

        await on_log("info", f"Advancing via '{next_label}'...")
        next_btn = page.locator('[data-wd-next="1"]').first
        try:
            await next_btn.scroll_into_view_if_needed(timeout=4000)
            await next_btn.click(timeout=6000)
        except Exception as exc:
            warnings.append(f"Could not click '{next_label}' on '{current_step}': {str(exc)[:120]}")
            ok = await pause_for_user(
                page,
                f"Could not click '{next_label}' automatically on '{current_step}'. Please click it manually in Chromium.",
            )
            if not ok:
                break
            continue

        # Wait for Workday SPA to transition to the next step (instead of checking too early).
        moved, _after_state = await _wait_for_step_transition(page, prev_sig, stop_event, timeout_s=10.0)
        if stop_event.is_set():
            break

        if not moved:
            err_els = page.locator('[data-automation-id="errorBanner"], [data-automation-id="errorMessage"], [role="alert"], .error-message')
            err_texts = []
            with suppress(Exception):
                err_texts = [t.strip() for t in await err_els.all_inner_texts() if t.strip()]
            detail_msg = err_texts[0][:160] if err_texts else "Page stayed on the same step."
            warnings.append(f"Paused on '{current_step}': {detail_msg}")
            ok = await pause_for_user(
                page,
                f"Still on '{current_step}' after clicking '{next_label}' ({detail_msg}). Please fix/click in Chromium.",
            )
            if not ok:
                break
            continue

    screenshot = await _capture_screenshot_b64(page)
    if stop_event.is_set():
        final_status = "stopped"
    elif reached_end:
        final_status = "ready_review"
    else:
        final_status = "ready_review"
        warnings.append("Reached step iteration safety cap before seeing the final Review/Submit screen.")
    await sync_state(status=final_status, screenshot=screenshot)
    return {
        "status": final_status,
        "current_step": current_step,
        "filled_fields": filled_fields,
        "needs_review_fields": needs_review_fields,
        "unknown_questions": unknown_questions,
        "warnings": warnings,
        "screenshot_base64": screenshot,
    }
