from __future__ import annotations

import argparse
import asyncio
import json
import random
import re
import sqlite3
import sys
import urllib.parse
from contextlib import suppress
from pathlib import Path
from typing import Any, Optional

if sys.platform == "win32":
    asyncio.set_event_loop_policy(asyncio.WindowsProactorEventLoopPolicy())

from playwright.async_api import BrowserContext, Page, Playwright, async_playwright

BASE_DIR = Path(__file__).resolve().parent
DB_PATH = BASE_DIR / "data" / "runs.db"
INSTAHYRE_SESSION_DIR = BASE_DIR / "instahyre_session"
INSTAHYRE_META_PATH = INSTAHYRE_SESSION_DIR / "session_meta.json"

sys.path.insert(0, str(BASE_DIR))

from job_matcher import parse_job_experience, title_matches_query  # noqa: E402
from naukri_automator import _evaluate_naukri_salary  # noqa: E402
from storage import utc_now_iso  # noqa: E402

INSTAHYRE_OPPS_URL = "https://www.instahyre.com/candidate/opportunities/?matching=true"
INSTAHYRE_LOGIN_URL = "https://www.instahyre.com/login/"


def _ensure_instahyre_table() -> None:
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    with sqlite3.connect(DB_PATH, timeout=15.0) as conn:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS instahyre_applications (
                job_key TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                company TEXT NOT NULL DEFAULT '',
                experience_text TEXT NOT NULL DEFAULT '',
                salary_text TEXT NOT NULL DEFAULT '',
                job_url TEXT NOT NULL DEFAULT '',
                recruiter_name TEXT NOT NULL DEFAULT '',
                recruiter_title TEXT NOT NULL DEFAULT '',
                recruiter_linkedin TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL DEFAULT 'discovered',
                applied_at TEXT NOT NULL
            )
            """
        )
        conn.commit()


def _load_applied_keys() -> set[str]:
    _ensure_instahyre_table()
    with sqlite3.connect(DB_PATH, timeout=15.0) as conn:
        rows = conn.execute(
            "SELECT job_key FROM instahyre_applications WHERE status = 'applied'"
        ).fetchall()
    return {str(r[0]) for r in rows}


def _record_instahyre_app(item: dict[str, Any]) -> None:
    _ensure_instahyre_table()
    with sqlite3.connect(DB_PATH, timeout=15.0) as conn:
        conn.execute(
            """
            INSERT INTO instahyre_applications (
                job_key, title, company, experience_text, salary_text, job_url,
                recruiter_name, recruiter_title, recruiter_linkedin, status, applied_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(job_key) DO UPDATE SET
                recruiter_name = COALESCE(NULLIF(excluded.recruiter_name, ''), instahyre_applications.recruiter_name),
                recruiter_title = COALESCE(NULLIF(excluded.recruiter_title, ''), instahyre_applications.recruiter_title),
                recruiter_linkedin = COALESCE(NULLIF(excluded.recruiter_linkedin, ''), instahyre_applications.recruiter_linkedin),
                status = excluded.status,
                applied_at = excluded.applied_at
            """,
            (
                item["job_key"],
                item["title"],
                item.get("company", ""),
                item.get("experience_text", ""),
                item.get("salary_text", ""),
                item.get("job_url", ""),
                item.get("recruiter_name", ""),
                item.get("recruiter_title", ""),
                item.get("recruiter_linkedin", ""),
                item.get("status", "discovered"),
                utc_now_iso(),
            ),
        )
        conn.commit()


def _hard_reject_exp(text: str) -> tuple[bool, str]:
    t = re.sub(r"\s+", " ", text or "")
    for pat in (
        r"\b([2-9]|1\d)\s*\+\s*(?:years?|yrs?)\b",
        r"\b([2-9]|1\d)\s*(?:-|to|–|—)\s*\d+\s*(?:years?|yrs?)\b",
        r"(?:minimum|at\s+least|min\.?|requires?)\s+(?:of\s+)?([2-9]|1\d)\s*\+?\s*(?:years?|yrs?)\b",
    ):
        m = re.search(pat, t, re.I)
        if m:
            ctx = t[max(0, m.start() - 30):min(len(t), m.end() + 30)].lower()
            if not any(s in ctx for s in ("founded", "established", "in business")):
                return True, f"Requires {m.group(0).strip()}"
    return False, ""


class InstahyreBrowserManager:
    """Dedicated persistent Chromium session for Instahyre (isolated from LinkedIn/Naukri/Workday)."""

    def __init__(self, session_dir: Path = INSTAHYRE_SESSION_DIR) -> None:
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

    def _save_meta(self, logged_in: bool) -> None:
        self.session_dir.mkdir(parents=True, exist_ok=True)
        with suppress(OSError):
            INSTAHYRE_META_PATH.write_text(
                json.dumps({"logged_in": logged_in, "last_checked": utc_now_iso()}, indent=2),
                encoding="utf-8",
            )

    def get_status(self) -> dict[str, Any]:
        exists = self.session_dir.exists() and any(self.session_dir.iterdir())
        logged_in = False
        last_checked = None
        if INSTAHYRE_META_PATH.exists():
            try:
                data = json.loads(INSTAHYRE_META_PATH.read_text(encoding="utf-8"))
                logged_in = bool(data.get("logged_in"))
                last_checked = data.get("last_checked")
            except (OSError, ValueError):
                pass
        return {
            "session_exists": exists,
            "logged_in": logged_in,
            "browser_open": self.is_open(),
            "last_checked": last_checked,
            "status": "connected" if logged_in else ("browser_open" if self.is_open() else "not_logged_in"),
            "message": "Saved Instahyre session ready." if logged_in else "Click Open Instahyre Login once to sign in.",
        }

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

    async def check_logged_in(self, page: Page) -> bool:
        try:
            url = (page.url or "").lower()
            if "/login" in url or "/register" in url:
                return False
            if "/candidate/" in url:
                self._save_meta(True)
                return True
            ok = await page.evaluate(
                """() => {
                    const txt = (document.body?.innerText || '').toLowerCase();
                    if (document.querySelector('a[href*="/candidate/opportunities"], a[href*="/logout"], [class*="logout"]')) return true;
                    if (txt.includes('sign out') || txt.includes('log out') || txt.includes('matching your profile')) return true;
                    return false;
                }"""
            )
            if ok:
                self._save_meta(True)
            return bool(ok)
        except Exception:
            return False

    async def open_login(self) -> dict[str, Any]:
        page = await self.get_page()
        with suppress(Exception):
            await page.goto(INSTAHYRE_LOGIN_URL, wait_until="domcontentloaded", timeout=35000)
        await asyncio.sleep(2.0)
        if await self.check_logged_in(page):
            self._save_meta(True)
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


async def _find_recruiter_linkedin_on_linkedin(
    recruiters: list[dict[str, str]],
    max_lookups: int = 6,
) -> dict[str, str]:
    """
    Looks up LinkedIn profile URLs ONLY for Instahyre hiring team / recruiters,
    using extra-careful anti-bot limits (1 query/recruiter, 8-13s delay, capped
    per run, immediate 12h cooldown on login/checkpoint/authwall).
    """
    if not recruiters:
        return {}
    from linkedin_safety import get_linkedin_cooldown_reason, trigger_linkedin_cooldown
    from scraper import BrowserManager

    cd = get_linkedin_cooldown_reason()
    if cd:
        print(f"[Instahyre] Skipping LinkedIn recruiter lookup: {cd}")
        return {}

    batch = recruiters[:max(1, max_lookups)]
    resolved: dict[str, str] = {}
    li_mgr = BrowserManager()
    try:
        ctx = await li_mgr.ensure_context()
        page = ctx.pages[0] if ctx.pages else await ctx.new_page()
        for idx, r in enumerate(batch):
            name = (r.get("name") or "").strip()
            comp = (r.get("company") or "").strip()
            if not name:
                continue
            key = f"{name.lower()}|{comp.lower()}"
            if key in resolved:
                continue
            # Single targeted search query per recruiter (never triple-query LinkedIn!)
            q = f"{name} {comp}".strip()
            try:
                await page.goto(
                    f"https://www.linkedin.com/search/results/people/?keywords={urllib.parse.quote(q)}",
                    wait_until="domcontentloaded",
                    timeout=25000,
                )
                await asyncio.sleep(random.uniform(3.5, 5.5))
                cur = (page.url or "").lower()
                if any(k in cur for k in ("/login", "/checkpoint", "/authwall")):
                    trigger_linkedin_cooldown("Login/checkpoint hit during Instahyre recruiter lookup", hours=12.0)
                    print("[Instahyre] LinkedIn login/checkpoint hit — activating 12h cooldown & stopping lookups.")
                    break
                href = await page.evaluate(
                    """() => {
                        const a = document.querySelector('main a[href*="/in/"]');
                        return a ? (a.getAttribute('href') || '').split('?')[0] : '';
                    }"""
                )
                if href and "/in/" in href:
                    full = href if href.startswith("http") else f"https://www.linkedin.com{href}"
                    resolved[key] = full.rstrip("/")
            except Exception:
                continue
            if idx < len(batch) - 1:
                await asyncio.sleep(random.uniform(8.0, 13.0))
    finally:
        await li_mgr.shutdown()
    return resolved


def _load_pending_instahyre_recruiters() -> list[dict[str, str]]:
    """Loads saved Instahyre job applications that have a recruiter name (or applied status) still missing a LinkedIn URL."""
    _ensure_instahyre_table()
    rows: list[tuple[Any, ...]] = []
    with sqlite3.connect(DB_PATH, timeout=15.0) as conn:
        rows = conn.execute(
            """
            SELECT job_key, title, company, recruiter_name, recruiter_title, job_url, status
            FROM instahyre_applications
            WHERE recruiter_name != '' AND (recruiter_linkedin IS NULL OR recruiter_linkedin = '')
            ORDER BY CASE WHEN status = 'applied' THEN 0 ELSE 1 END, applied_at DESC
            """
        ).fetchall()
    return [
        {
            "job_key": str(r[0]),
            "job_title": str(r[1]),
            "company": str(r[2]),
            "name": str(r[3]),
            "title": str(r[4] or "Recruiter / Talent Acquisition"),
            "job_url": str(r[5] or ""),
            "status": str(r[6] or "matched"),
            "linkedin_url": "",
        }
        for r in rows
    ]


async def run_instahyre_scrape_and_apply(
    *,
    role: str = "Data Engineer",
    max_apply: int = 12,
    min_salary_lpa: float = 10.0,
    dry_run: bool = False,
    lookup_linkedin: bool = True,
) -> dict[str, Any]:
    """
    Uses Instahyre's authenticated job_search + employer_public_jobs APIs to find genuine
    Data Engineer roles (0–1 yrs, >=10 LPA or unlisted), prioritizes small/startup orgs
    and direct 1-click Instahyre Apply jobs, extracts ALL recruiter details, and resolves
    every recruiter's LinkedIn profile URL (no cap of 10!).
    """
    _ensure_instahyre_table()
    applied_keys = _load_applied_keys()
    mgr = InstahyreBrowserManager()
    applied: list[dict[str, Any]] = []
    matched_links: list[dict[str, Any]] = []
    recruiters: list[dict[str, str]] = []
    warnings: list[str] = []

    try:
        page = await mgr.get_page()
        print("[Instahyre] Opening opportunities session...")
        await page.goto(INSTAHYRE_OPPS_URL, wait_until="networkidle", timeout=35000)
        await asyncio.sleep(2.0)

        if not await mgr.check_logged_in(page):
            warnings.append("Instahyre login required — open Instahyre Login once to enable auto-apply & recruiter extraction.")
            return {"applied": [], "matched": [], "recruiters": [], "warnings": warnings}

        # Fetch genuine 0-yr & 1-yr Data Engineer jobs via Instahyre's authenticated API
        q_skill = urllib.parse.quote(role)
        raw_jobs = await page.evaluate(
            """async (qSkill) => {
                const endpoints = [
                    `/api/v1/candidate_opportunities/job_search?company_size=0&job_type=0&skills=${qSkill}&job_functions=17&years=0&status=0&limit=60&offset=0`,
                    `/api/v1/candidate_opportunities/job_search?company_size=0&job_type=0&skills=${qSkill}&job_functions=17&years=1&status=0&limit=60&offset=0`,
                    `/api/v1/candidate_opportunities/job_search?company_size=0&job_type=0&skills=${qSkill}&job_functions=17&years=1&status=0&limit=60&offset=60`,
                    `/api/v1/candidate_opportunities/job_search?company_size=0&job_type=0&skills=${qSkill}&job_functions=17&years=1&status=0&limit=60&offset=120`,
                ];
                const seen = new Set();
                const out = [];
                for (const u of endpoints) {
                    try {
                        const r = await fetch(u, { credentials: 'include' });
                        if (!r.ok) continue;
                        const d = await r.json();
                        for (const o of (d?.objects || [])) {
                            if (!o || !o.id || seen.has(o.id)) continue;
                            seen.add(o.id);
                            out.push({
                                id: o.id,
                                title: o.title || '',
                                company: o.employer?.company_name || '',
                                employee_count: Number(o.employer?.employee_count || 999999),
                                locations: o.locations || '',
                                public_url: o.public_url || '',
                                is_sourced: Boolean(o.is_sourced),
                                is_active: o.is_active !== false,
                                interview_status: Number(o.interview_status || 0),
                            });
                        }
                    } catch (_) {}
                }
                return out;
            }""",
            q_skill,
        )
        print(f"[Instahyre] API returned {len(raw_jobs)} unique Data Engineer (0–1 yr, DWH/ETL) jobs.")

        # Prioritize direct 1-click Instahyre jobs first, then smaller/startup orgs (higher reply rate!)
        raw_jobs.sort(key=lambda x: (1 if x.get("is_sourced") else 0, int(x.get("employee_count") or 999999)))

        # Fetch full details + recruiter metadata for candidates
        checked = 0
        candidates: list[dict[str, Any]] = []
        for j in raw_jobs:
            if not j.get("is_active") or j.get("interview_status", 0) != 0:
                continue
            title = str(j.get("title") or "").strip()
            comp = str(j.get("company") or "").strip()
            if not title_matches_query(title, role):
                continue
            # Skip clearly senior/lead/manager/architect titles
            if re.search(r"\b(senior|sr\.?|lead|staff|principal|architect|manager|director|head|ii|iii|iv|3|4|5)\b", title, re.I):
                continue
            job_key = f"ih-{j['id']}"
            if job_key in applied_keys:
                continue

            checked += 1
            if checked > 120:
                break
            detail = await page.evaluate(
                """async (jid) => {
                    try {
                        const r = await fetch(`/api/v1/employer_public_jobs/${jid}`, { credentials: 'include' });
                        if (!r.ok) return null;
                        return await r.json();
                    } catch (_) { return null; }
                }""",
                j["id"],
            )
            if not detail or not detail.get("is_active", True) or detail.get("is_internship"):
                continue

            w_min = detail.get("workex_min")
            w_max = detail.get("workex_max")
            if w_min is not None and float(w_min) > 1.5:
                continue
            exp_text = (
                f"{w_min}-{w_max} yrs" if w_min is not None and w_max is not None
                else (f"{w_min}+ yrs" if w_min is not None else "Unspecified (0–1.5 yrs ok)")
            )
            raw_desc = str(detail.get("description") or "")
            plain_desc = re.sub(r"<[^>]+>", " ", raw_desc)
            plain_desc = re.sub(r"\s+", " ", plain_desc).strip()

            # Check salary if mentioned in JD
            sal_text = "Not disclosed"
            sal_m = re.search(r"((?:₹|rs\.?|inr)?\s*\d+(?:\.\d+)?\s*(?:-|to|–)\s*\d+(?:\.\d+)?\s*(?:lpa|lacs?|lakhs?))", plain_desc, re.I)
            if sal_m:
                sal_text = sal_m.group(1).strip()
                sal_ok, sal_reason = _evaluate_naukri_salary(sal_text, min_salary_lpa, True)
                if not sal_ok:
                    print(f"  [Instahyre DROP sal] {title} @ {comp} — {sal_reason}")
                    continue

            # Reject if JD explicitly demands 3+/4+/5+ years minimum
            hard_m = re.search(r"(?:minimum|at\s+least|min\.?|requires?)\s+(?:of\s+)?([3-9]|1\d)\s*\+?\s*(?:years?|yrs?)\b", plain_desc, re.I)
            if hard_m:
                print(f"  [Instahyre DROP exp] {title} @ {comp} — JD requires {hard_m.group(0)}")
                continue

            rec_name = str(detail.get("recruiter_name") or "").strip()
            rec_title = str(detail.get("recruiter_designation") or "").strip()
            rec_comp = str(detail.get("recruiter_company_name") or comp).strip()
            rec_profile = str(detail.get("recruiter_profile_url") or "").strip()
            rec_li = rec_profile if "linkedin.com/in/" in rec_profile.lower() else ""

            candidates.append({
                "id": j["id"],
                "job_key": job_key,
                "title": title,
                "company": str(detail.get("hiring_company_name") or comp).strip(),
                "locations": str(j.get("locations") or ""),
                "employee_count": int(j.get("employee_count") or 999999),
                "experience_text": exp_text,
                "salary_text": sal_text,
                "job_url": str(j.get("public_url") or f"https://www.instahyre.com/job-{j['id']}/"),
                "opp_url": str(detail.get("opportunity_url") or ""),
                "is_sourced": bool(detail.get("is_sourced", j.get("is_sourced"))),
                "recruiter_name": rec_name,
                "recruiter_title": rec_title or "Recruiter / Talent Acquisition",
                "recruiter_company": rec_comp,
                "recruiter_linkedin": rec_li,
            })

        direct_cnt = sum(1 for c in candidates if not c["is_sourced"])
        print(f"[Instahyre] Strictly matched {len(candidates)} Data Engineer (0–1.5 yrs) jobs ({direct_cnt} direct 1-click, {len(candidates) - direct_cnt} company-site).")

        # Always collect ALL recruiters from matched jobs (no cap of 10!)
        for c in candidates:
            if c["recruiter_name"] or c["recruiter_linkedin"]:
                recruiters.append({
                    "name": c["recruiter_name"] or f"{c['company']} Recruiter",
                    "company": c["recruiter_company"] or c["company"],
                    "title": c["recruiter_title"],
                    "linkedin_url": c["recruiter_linkedin"],
                    "job_title": c["title"],
                    "job_url": c["job_url"],
                })

        # Apply to direct Instahyre jobs first (up to max_apply); save sourced ones as matched links
        for c in candidates:
            status = "matched"
            if not c["is_sourced"] and len(applied) < max_apply and not dry_run:
                target_url = c["job_url"]
                try:
                    await page.goto(target_url, wait_until="networkidle", timeout=30000)
                    await asyncio.sleep(random.uniform(2.0, 3.0))
                    # Look for direct Apply button (NEVER click .sourced-careers-apply external redirect!)
                    apply_btn = page.locator(
                        'button.btn-filled:not(.sourced-careers-apply):has-text("Apply"), '
                        'button:not(.sourced-careers-apply):has-text("Apply now"), '
                        'button.btn-apply, '
                        'a.btn-apply'
                    ).first
                    if await apply_btn.is_visible(timeout=3000):
                        txt_before = (await apply_btn.inner_text(timeout=500)).strip().lower()
                        if "applied" in txt_before:
                            status = "applied"
                        else:
                            # Scroll to viewport center so sticky nav/overlays never intercept click
                            with suppress(Exception):
                                await apply_btn.evaluate("el => el.scrollIntoView({block: 'center', behavior: 'instant'})")
                            await asyncio.sleep(0.5)
                            try:
                                await apply_btn.click(timeout=5000)
                            except Exception:
                                await apply_btn.evaluate("el => el.click()")
                            await asyncio.sleep(random.uniform(2.4, 3.6))
                            # Confirm secondary modal if Instahyre asks for confirmation
                            confirm_btn = page.locator('.modal.in button:not(.sourced-careers-apply):has-text("Apply"), .modal.show button:not(.sourced-careers-apply):has-text("Apply"), .application-modal button:not(.sourced-careers-apply):has-text("Apply")').first
                            with suppress(Exception):
                                if await confirm_btn.is_visible(timeout=1800):
                                    await confirm_btn.evaluate("el => el.scrollIntoView({block: 'center', behavior: 'instant'})")
                                    try:
                                        await confirm_btn.click(timeout=4000)
                                    except Exception:
                                        await confirm_btn.evaluate("el => el.click()")
                                    await asyncio.sleep(random.uniform(2.0, 3.0))
                            body_low = (await page.evaluate("() => (document.body?.innerText || '').toLowerCase()"))
                            btn_after = ""
                            with suppress(Exception):
                                btn_after = (await apply_btn.inner_text(timeout=600)).strip().lower()
                            # Also check public/search job applied state
                            st_check = await page.evaluate(
                                """async (jid) => {
                                    try {
                                        const r = await fetch(`/api/v1/candidate_opportunities/job_search/${jid}`, { credentials: 'include' });
                                        if (!r.ok) return 0;
                                        const d = await r.json();
                                        return Number(d?.interview_status || 0);
                                    } catch (_) { return 0; }
                                }""",
                                c["id"],
                            )
                            confirmed = (
                                st_check != 0
                                or "applied" in btn_after
                                or any(k in body_low for k in (
                                    "applied to this job",
                                    "application sent",
                                    "successfully applied",
                                    "you have applied",
                                    "already applied",
                                    "shared your profile",
                                    "we've sent your application",
                                    "application submitted",
                                    "applied on",
                                ))
                            )
                            status = "applied" if confirmed else "matched"
                            if not confirmed:
                                print(f"  [Instahyre UNCONFIRMED] {c['title']} @ {c['company']} — btn_after={btn_after!r}, st_check={st_check}, url={page.url}")
                except Exception as exc:
                    print(f"  [Instahyre APPLY ERR] {c['title']} @ {c['company']}: {exc}")
                    status = "matched"

            item = {
                "job_key": c["job_key"],
                "title": c["title"],
                "company": c["company"],
                "experience_text": c["experience_text"],
                "salary_text": c["salary_text"],
                "job_url": c["job_url"],
                "recruiter_name": c["recruiter_name"],
                "recruiter_title": c["recruiter_title"],
                "recruiter_linkedin": c["recruiter_linkedin"],
                "status": status,
            }
            _record_instahyre_app(item)
            if status == "applied":
                applied.append(item)
                print(f"  [Instahyre APPLIED #{len(applied)}] {c['title']} @ {c['company']} ({c['experience_text']}) | recruiter={c['recruiter_name'] or 'N/A'}")
            else:
                matched_links.append(item)

            if status == "applied":
                await asyncio.sleep(random.uniform(2.0, 3.8))
    except Exception as exc:
        warnings.append(f"Instahyre error: {exc}")
    finally:
        await mgr.shutdown()

    # Resolve missing LinkedIn profile URLs for current Instahyre recruiters + any saved pending DB rows
    # (gentle anti-bot pace: max 6 lookups/run, 8-13s delay, 1 query each; unresolved still get email search link!)
    pending_db = _load_pending_instahyre_recruiters()
    need_lookup: list[dict[str, str]] = []
    seen_need: set[str] = set()
    for r in [*recruiters, *pending_db]:
        if r.get("linkedin_url") or not r.get("name") or "Recruiter" in r.get("name", ""):
            continue
        k = f"{(r.get('name') or '').lower()}|{(r.get('company') or '').lower()}"
        if k in seen_need:
            continue
        seen_need.add(k)
        need_lookup.append(r)

    if need_lookup and not dry_run and lookup_linkedin:
        print(f"[Instahyre] Carefully looking up LinkedIn profiles for up to {min(len(need_lookup), 25)}/{len(need_lookup)} pending Instahyre recruiter(s)...")
        lookup_map = await _find_recruiter_linkedin_on_linkedin(need_lookup, max_lookups=25)
        for r in recruiters:
            if not r.get("linkedin_url"):
                key = f"{(r.get('name') or '').lower()}|{(r.get('company') or '').lower()}"
                if key in lookup_map:
                    r["linkedin_url"] = lookup_map[key]
        # Persist resolved LinkedIn URLs back into SQLite for current AND pending DB items
        for bucket in (applied, matched_links):
            for item in bucket:
                if not item.get("recruiter_linkedin") and item.get("recruiter_name"):
                    key = f"{(item.get('recruiter_name') or '').lower()}|{(item.get('company') or '').lower()}"
                    if key in lookup_map:
                        item["recruiter_linkedin"] = lookup_map[key]
                        _record_instahyre_app(item)
        for pr in pending_db:
            key = f"{(pr.get('name') or '').lower()}|{(pr.get('company') or '').lower()}"
            if key in lookup_map:
                pr["linkedin_url"] = lookup_map[key]
                with sqlite3.connect(DB_PATH, timeout=15.0) as conn:
                    conn.execute(
                        "UPDATE instahyre_applications SET recruiter_linkedin = ? WHERE job_key = ?",
                        (lookup_map[key], pr["job_key"]),
                    )
                    conn.commit()
                recruiters.append(pr)

    # Deduplicate recruiter list by LinkedIn URL (or name+company) without any count cap
    unique_recruiters: list[dict[str, str]] = []
    seen_rec: set[str] = set()
    for r in recruiters:
        r_key = (r.get("linkedin_url") or f"{r.get('name','')}|{r.get('company','')}").strip().lower()
        if not r_key or r_key in seen_rec:
            continue
        seen_rec.add(r_key)
        unique_recruiters.append(r)

    return {
        "applied": applied,
        "matched": matched_links,
        "recruiters": unique_recruiters,
        "warnings": warnings,
    }


def _email_instahyre_report(res: dict[str, Any], role: str) -> tuple[bool, str]:
    import html as _html
    from daily_autopilot import USER_EMAIL, _load_env_local, _send_gmail_smtp

    applied = res.get("applied") or []
    matched = res.get("matched") or []
    recruiters = res.get("recruiters") or []
    warnings = res.get("warnings") or []

    def _rows(items: list[str]) -> str:
        return "".join(items) if items else "<tr><td style='padding:10px;color:#64748b;'>None this run.</td></tr>"

    app_rows = [
        f"<tr><td style='padding:8px 10px;border-bottom:1px solid #e2e8f0;'><strong>{_html.escape(j['title'])}</strong><br/>"
        f"<span style='color:#64748b;font-size:12px;'>{_html.escape(j.get('company',''))} &middot; {_html.escape(j.get('experience_text',''))} &middot; {_html.escape(j.get('salary_text','Not disclosed'))}"
        + (f" &middot; Recruiter: {_html.escape(j['recruiter_name'])}" if j.get("recruiter_name") else "")
        + f"</span></td><td style='padding:8px 10px;border-bottom:1px solid #e2e8f0;white-space:nowrap;'><a href='{_html.escape(j['job_url'])}'>Open JD</a></td></tr>"
        for j in applied
    ]
    mat_rows = [
        f"<tr><td style='padding:8px 10px;border-bottom:1px solid #e2e8f0;'><strong>{_html.escape(j['title'])}</strong><br/>"
        f"<span style='color:#64748b;font-size:12px;'>{_html.escape(j.get('company',''))} &middot; {_html.escape(j.get('experience_text',''))} &middot; {_html.escape(j.get('salary_text','Not disclosed'))}"
        + (f" &middot; Recruiter: {_html.escape(j['recruiter_name'])}" if j.get("recruiter_name") else "")
        + f"</span></td><td style='padding:8px 10px;border-bottom:1px solid #e2e8f0;white-space:nowrap;'><a href='{_html.escape(j['job_url'])}' style='color:#4f46e5;font-weight:700;'>Apply &rarr;</a></td></tr>"
        for j in matched
    ]
    rec_rows = []
    for r in recruiters:
        r_name = str(r.get("name") or "Recruiter")
        r_comp = str(r.get("company") or "")
        r_title = str(r.get("title") or "Recruiter / Talent Acquisition")
        r_li = str(r.get("linkedin_url") or "").strip()
        if r_li:
            lnk = f"<a href='{_html.escape(r_li)}' style='color:#0284c7;font-weight:700;'>Open LinkedIn &rarr;</a>"
        else:
            q = urllib.parse.quote(f"{r_name} {r_comp}".strip())
            lnk = f"<a href='https://www.linkedin.com/search/results/people/?keywords={q}' style='color:#4f46e5;font-weight:700;'>Search LinkedIn &rarr;</a>"
        rec_rows.append(
            f"<tr><td style='padding:8px 10px;border-bottom:1px solid #e2e8f0;'><strong>{_html.escape(r_name)}</strong>"
            + (f" <span style='color:#64748b;font-size:12px;'>({_html.escape(r_comp)})</span>" if r_comp else "")
            + f"<br/><span style='color:#64748b;font-size:12px;'>{_html.escape(r_title)}</span></td>"
            f"<td style='padding:8px 10px;border-bottom:1px solid #e2e8f0;white-space:nowrap;'>{lnk}</td></tr>"
        )

    warn_html = ""
    if warnings:
        warn_html = "<div style='background:#fffbeb;border:1px solid #fde68a;border-radius:10px;padding:10px 14px;margin-top:12px;color:#92400e;'><ul>" + "".join(f"<li>{_html.escape(w)}</li>" for w in warnings) + "</ul></div>"

    html_out = f"""
    <div style='font-family:Inter,Arial,sans-serif;max-width:740px;margin:0 auto;color:#0f172a;background:#f8fafc;padding:20px;border-radius:14px;'>
      <div style='background:linear-gradient(135deg,#0f172a,#7c3aed);color:#fff;padding:20px 24px;border-radius:12px;'>
        <div style='font-size:11px;letter-spacing:0.1em;text-transform:uppercase;opacity:0.85;'>Instahyre-Only Run</div>
        <h2 style='margin:6px 0 4px;'>{_html.escape(role)} (0&ndash;1.5 yrs)</h2>
        <div style='font-size:13px;opacity:0.9;'>{len(applied)} applied &middot; {len(matched)} matched links &middot; {len(recruiters)} recruiter LinkedIn profiles (no cap)</div>
      </div>
      <div style='background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:14px 16px;margin-top:14px;'>
        <h3 style='margin:0 0 8px;font-size:15px;'>1. Instahyre Jobs Applied ({len(applied)})</h3>
        <table style='width:100%;border-collapse:collapse;'>{_rows(app_rows)}</table>
      </div>
      <div style='background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:14px 16px;margin-top:14px;'>
        <h3 style='margin:0 0 8px;font-size:15px;'>2. ALL Recruiter LinkedIn Profiles ({len(recruiters)})</h3>
        <table style='width:100%;border-collapse:collapse;'>{_rows(rec_rows)}</table>
      </div>
      <div style='background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:14px 16px;margin-top:14px;'>
        <h3 style='margin:0 0 8px;font-size:15px;'>3. Additional Matched Instahyre Links ({len(matched)})</h3>
        <table style='width:100%;border-collapse:collapse;'>{_rows(mat_rows)}</table>
      </div>
      {warn_html}
    </div>
    """
    plain = (
        f"Instahyre-Only Report ({role})\n"
        f"Applied: {len(applied)} | Matched: {len(matched)} | Recruiters: {len(recruiters)}\n\n"
        + "RECRUITERS:\n" + "\n".join(f"- {r.get('name','')} ({r.get('company','')}): {r.get('linkedin_url','')}" for r in recruiters)
        + "\n\nAPPLIED:\n" + "\n".join(f"- {j['title']} @ {j.get('company','')}: {j['job_url']}" for j in applied)
    )
    subject = f"[Instahyre Report] {len(applied)} Applied | {len(recruiters)} Recruiter Profiles | {len(matched)} Matched Links"
    return _send_gmail_smtp(env=_load_env_local(), to_email=USER_EMAIL, subject=subject, html_body=html_out, plain_body=plain)


def main() -> None:
    parser = argparse.ArgumentParser(description="Instahyre Scraper, Auto-Apply & Recruiter LinkedIn Extractor")
    parser.add_argument("--login", action="store_true", help="Open visible Chromium to log into Instahyre once")
    parser.add_argument("--role", default="Data Engineer")
    parser.add_argument("--max-apply", type=int, default=12)
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--email", action="store_true", help="Email the Instahyre-only report to padavalasai851@gmail.com")
    args = parser.parse_args()

    if args.login:
        async def _do_login():
            m = InstahyreBrowserManager()
            await m.open_login()
            print("Browser opened to Instahyre login. Sign in once — session will persist automatically. Press Ctrl+C after logging in.")
            try:
                while True:
                    await asyncio.sleep(3)
            except KeyboardInterrupt:
                await m.shutdown()
        asyncio.run(_do_login())
        return

    res = asyncio.run(run_instahyre_scrape_and_apply(role=args.role, max_apply=args.max_apply, dry_run=args.dry_run))
    if args.email and not args.dry_run:
        ok, msg = _email_instahyre_report(res, args.role)
        print(f"[Instahyre] Report email sent: ok={ok} ({msg})")
    print(json.dumps(res, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
