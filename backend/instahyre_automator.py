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


async def _find_recruiter_linkedin_on_linkedin(recruiters: list[dict[str, str]]) -> dict[str, str]:
    """Looks up LinkedIn profile URLs for Instahyre recruiters using the saved LinkedIn session."""
    if not recruiters:
        return {}
    from scraper import BrowserManager

    resolved: dict[str, str] = {}
    li_mgr = BrowserManager()
    try:
        ctx = await li_mgr.ensure_context()
        page = ctx.pages[0] if ctx.pages else await ctx.new_page()
        for r in recruiters:
            name = (r.get("name") or "").strip()
            comp = (r.get("company") or "").strip()
            if not name:
                continue
            key = f"{name.lower()}|{comp.lower()}"
            if key in resolved:
                continue
            q = f"{name} {comp}".strip()
            try:
                await page.goto(
                    f"https://www.linkedin.com/search/results/people/?keywords={urllib.parse.quote(q)}",
                    wait_until="domcontentloaded",
                    timeout=25000,
                )
                await asyncio.sleep(random.uniform(2.0, 3.2))
                cur = (page.url or "").lower()
                if any(k in cur for k in ("/login", "/checkpoint", "/authwall")):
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
    finally:
        await li_mgr.shutdown()
    return resolved


async def run_instahyre_scrape_and_apply(
    *,
    role: str = "Data Engineer",
    max_apply: int = 12,
    min_salary_lpa: float = 10.0,
    dry_run: bool = False,
) -> dict[str, Any]:
    """
    Opens Instahyre Opportunities, filters strictly for Data Engineer (0–1.5 yrs, >=10 LPA or unlisted),
    1-click applies, extracts recruiter details, and resolves recruiter LinkedIn profile URLs.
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
        print("[Instahyre] Opening matched opportunities page...")
        await page.goto(INSTAHYRE_OPPS_URL, wait_until="domcontentloaded", timeout=35000)
        await asyncio.sleep(3.0)

        if not await mgr.check_logged_in(page):
            warnings.append("Instahyre login required — open Instahyre Login once to enable auto-apply & recruiter extraction.")
            return {"applied": [], "matched": [], "recruiters": [], "warnings": warnings}

        # Scroll opportunities to load more cards
        for _ in range(4):
            with suppress(Exception):
                await page.evaluate("window.scrollTo(0, document.body.scrollHeight)")
            await asyncio.sleep(1.2)

        cards = await page.evaluate(
            """() => {
                const out = [];
                const els = document.querySelectorAll('.employer-block, [ng-repeat*="opportunity"], div.opportunity-card, div[class*="employer-row"]');
                els.forEach((el, idx) => {
                    const txt = (el.innerText || '').trim();
                    if (txt.length < 30) return;
                    const titleEl = el.querySelector('.company-name, h4, h3, .employer-job-name, [class*="job-name"]');
                    const linkEl = el.querySelector('a[href*="/job-"], a[href*="/opportunity"]');
                    const lines = txt.split('\\n').map(s => s.trim()).filter(Boolean);
                    el.setAttribute('data-ih-idx', String(idx));
                    const recEl = el.querySelector('.recruiter-name, [class*="recruiter"]');
                    const liLink = el.querySelector('a[href*="linkedin.com/in/"]');
                    out.push({
                        idx,
                        rawText: txt.slice(0, 1800),
                        header: (titleEl?.innerText || lines[0] || '').trim(),
                        company: lines[0] || '',
                        jobUrl: linkEl ? (linkEl.href || '') : '',
                        recruiterText: (recEl?.innerText || '').trim(),
                        recruiterLinkedin: liLink ? (liLink.getAttribute('href') || '').split('?')[0] : '',
                        lines: lines.slice(0, 10),
                    });
                });
                return out;
            }"""
        )
        print(f"[Instahyre] Found {len(cards)} opportunity card(s) on your matched feed.")

        for c in cards:
            if len(applied) >= max_apply:
                break
            raw_text = str(c.get("rawText") or "")
            lines = c.get("lines") or []
            title_line = str(c.get("header") or "")
            comp = str(c.get("company") or "")
            # Split "Company - Role" format common on Instahyre
            if " - " in title_line:
                parts = [p.strip() for p in title_line.split(" - ", 1)]
                comp, title = parts[0], parts[1]
            else:
                title = next((ln for ln in lines if "engineer" in ln.lower() or "developer" in ln.lower() or "analyst" in ln.lower()), title_line)

            if not title_matches_query(title, role):
                continue

            # Click "View" / card to inspect full JD & recruiter block when available
            idx = c["idx"]
            job_url = str(c.get("jobUrl") or "")
            rec_name = ""
            rec_title = ""
            rec_li = str(c.get("recruiterLinkedin") or "")
            full_desc = raw_text
            exp_text = ""
            sal_text = ""

            card_loc = page.locator(f'[data-ih-idx="{idx}"]').first
            with suppress(Exception):
                view_btn = card_loc.locator('button:has-text("View"), a:has-text("View"), .view-job-btn').first
                if await view_btn.is_visible(timeout=800):
                    await view_btn.click(timeout=4000)
                    await asyncio.sleep(1.8)
                    modal_info = await page.evaluate(
                        """() => {
                            const modal = document.querySelector('.modal.in, .modal.show, .job-details-modal, .opportunity-detail, [role="dialog"]');
                            if (!modal) return null;
                            const txt = (modal.innerText || '').trim();
                            const rec = modal.querySelector('.recruiter-info, [class*="recruiter"], [class*="posted-by"]');
                            const li = modal.querySelector('a[href*="linkedin.com/in/"]');
                            return {
                                text: txt.slice(0, 4500),
                                recText: (rec?.innerText || '').trim(),
                                recLinkedin: li ? (li.getAttribute('href') || '').split('?')[0] : '',
                                url: window.location.href,
                            };
                        }"""
                    )
                    if modal_info:
                        full_desc = modal_info["text"] or raw_text
                        rec_li = modal_info.get("recLinkedin") or rec_li
                        rec_block = modal_info.get("recText") or ""
                        if rec_block:
                            r_lines = [ln.strip() for ln in rec_block.splitlines() if ln.strip() and "posted by" not in ln.lower() and "active" not in ln.lower()]
                            if r_lines:
                                rec_name = r_lines[0][:80]
                                rec_title = r_lines[1][:100] if len(r_lines) > 1 else "Recruiter"

            if not rec_name and c.get("recruiterText"):
                r_lines = [ln.strip() for ln in str(c["recruiterText"]).splitlines() if ln.strip()]
                if r_lines:
                    rec_name = r_lines[0][:80]
                    rec_title = r_lines[1][:100] if len(r_lines) > 1 else "Recruiter"

            # Extract experience & salary strictly
            exp_info = parse_job_experience(full_desc)
            exp_text = exp_info.get("text") or ""
            hard_drop, hard_reason = _hard_reject_exp(full_desc)
            if hard_drop:
                print(f"  [Instahyre DROP exp] {title} @ {comp} — {hard_reason}")
                with suppress(Exception):
                    await page.keyboard.press("Escape")
                continue

            sal_m = re.search(r"((?:₹|rs\.?|inr)?\s*\d+(?:\.\d+)?\s*(?:-|to|–)\s*\d+(?:\.\d+)?\s*(?:lpa|lacs?|lakhs?))", full_desc, re.I)
            if sal_m:
                sal_text = sal_m.group(1).strip()
                sal_ok, sal_reason = _evaluate_naukri_salary(sal_text, min_salary_lpa, True)
                if not sal_ok:
                    print(f"  [Instahyre DROP sal] {title} @ {comp} — {sal_reason}")
                    with suppress(Exception):
                        await page.keyboard.press("Escape")
                    continue

            job_key = re.sub(r"[^a-z0-9]+", "-", f"{comp}-{title}".lower()).strip("-")[:90]
            if not job_key or job_key in applied_keys:
                with suppress(Exception):
                    await page.keyboard.press("Escape")
                continue

            if rec_name or rec_li:
                recruiters.append({
                    "name": rec_name or f"{comp} Recruiter",
                    "company": comp,
                    "title": rec_title or "Recruiter / Hiring Team",
                    "linkedin_url": rec_li,
                })

            status = "discovered"
            if not dry_run:
                # 1-click Apply inside modal or card!
                applied_ok = False
                for scope in (
                    page.locator('.modal.in button:has-text("Apply"), .modal.show button:has-text("Apply"), [role="dialog"] button:has-text("Apply")').first,
                    card_loc.locator('button:has-text("Apply")').first,
                ):
                    try:
                        if await scope.is_visible(timeout=1000):
                            btn_t = (await scope.inner_text(timeout=500)).strip().lower()
                            if "applied" in btn_t:
                                applied_ok = True
                                break
                            await scope.click(timeout=5000)
                            await asyncio.sleep(random.uniform(2.0, 3.5))
                            applied_ok = True
                            break
                    except Exception:
                        continue
                status = "applied" if applied_ok else "matched"

            item = {
                "job_key": job_key,
                "title": title,
                "company": comp,
                "experience_text": exp_text or "Unspecified (0–1.5 yrs ok)",
                "salary_text": sal_text or "Not disclosed",
                "job_url": job_url or INSTAHYRE_OPPS_URL,
                "recruiter_name": rec_name,
                "recruiter_title": rec_title,
                "recruiter_linkedin": rec_li,
                "status": status,
            }
            _record_instahyre_app(item)
            if status == "applied":
                applied.append(item)
                print(f"  [Instahyre APPLIED] {title} @ {comp} | recruiter={rec_name or 'N/A'}")
            else:
                matched_links.append(item)

            with suppress(Exception):
                await page.keyboard.press("Escape")
            await asyncio.sleep(random.uniform(2.5, 4.5))
    except Exception as exc:
        warnings.append(f"Instahyre error: {exc}")
    finally:
        await mgr.shutdown()

    # Resolve missing LinkedIn profile URLs for ALL discovered Instahyre recruiters (no cap!)
    need_lookup = [r for r in recruiters if not r.get("linkedin_url") and r.get("name")]
    if need_lookup and not dry_run:
        lookup_map = await _find_recruiter_linkedin_on_linkedin(need_lookup)
        for r in recruiters:
            if not r.get("linkedin_url"):
                key = f"{(r.get('name') or '').lower()}|{(r.get('company') or '').lower()}"
                if key in lookup_map:
                    r["linkedin_url"] = lookup_map[key]
        # Persist resolved LinkedIn URLs back into SQLite & returned applied/matched items
        for bucket in (applied, matched_links):
            for item in bucket:
                if not item.get("recruiter_linkedin") and item.get("recruiter_name"):
                    key = f"{(item.get('recruiter_name') or '').lower()}|{(item.get('company') or '').lower()}"
                    if key in lookup_map:
                        item["recruiter_linkedin"] = lookup_map[key]
                        _record_instahyre_app(item)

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


def main() -> None:
    parser = argparse.ArgumentParser(description="Instahyre Scraper, Auto-Apply & Recruiter LinkedIn Extractor")
    parser.add_argument("--login", action="store_true", help="Open visible Chromium to log into Instahyre once")
    parser.add_argument("--role", default="Data Engineer")
    parser.add_argument("--max-apply", type=int, default=12)
    parser.add_argument("--dry-run", action="store_true")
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
    print(json.dumps(res, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
