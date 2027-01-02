from __future__ import annotations

import argparse
import asyncio
import html
import json
import random
import re
import sqlite3
import sys
import urllib.parse
import urllib.request
from contextlib import suppress
from datetime import datetime
from pathlib import Path
from typing import Any

if sys.platform == "win32":
    asyncio.set_event_loop_policy(asyncio.WindowsProactorEventLoopPolicy())

BASE_DIR = Path(__file__).resolve().parent
DB_PATH = BASE_DIR / "data" / "runs.db"
REPORTS_DIR = BASE_DIR / "data" / "reports"
sys.path.insert(0, str(BASE_DIR))

from daily_autopilot import (  # noqa: E402
    CLOUD_SCAN_URL,
    USER_EMAIL,
    _ai_verify_job_match,
    _clean_company,
    _is_strictly_relevant,
    _load_env_local,
    _send_gmail_smtp,
    _source_priority,
)
from priority_portals_scraper import scrape_priority_portals  # noqa: E402
from scale_careers_scraper import scrape_scale_org_careers  # noqa: E402
from scraper import BrowserManager, run_linkedin_job_scrape  # noqa: E402
from storage import utc_now_iso  # noqa: E402


def _normalize_in_url(url: str) -> str:
    clean = (url or "").strip().split("?")[0].split("#")[0].rstrip("/")
    m = re.match(r"^(https?://(?:www\.)?linkedin\.com/in/[A-Za-z0-9._%\-]+)", clean, re.I)
    return m.group(1) if m else ""


def _fetch_cloud_jobs(role: str, hours: int) -> list[dict[str, Any]]:
    payload = json.dumps({
        "role": role,
        "min_experience": 0,
        "max_experience": 1.5,
        "hours": max(1, min(720, int(hours))),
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
            data = json.loads(resp.read().decode("utf-8", errors="ignore"))
        return list(data.get("results") or [])
    except Exception:
        return []


def _date_posted_bucket(hours: int) -> str:
    if hours <= 24:
        return "past-24h"
    if hours <= 168:
        return "past-week"
    return "past-month"


_SMALL_ORG_RE = re.compile(
    r"\b(startup|start-up|seed|series\s*[ab]|pre-seed|early[- ]stage|founding|"
    r"y\s*combinator|yc|stealth|bootstrapped|fast[- ]growing|small team|0\s*to\s*1|"
    r"remote[- ]first|ai startup|fintech|saas|wellfound|cutshort|instahyre|ashby)\b",
    re.I,
)
_MEGA_SERVICES_RE = re.compile(
    r"\b(tcs|tata consultancy|infosys|wipro|accenture|cognizant|capgemini|hcl|"
    r"tech mahindra|ltimindtree|dxc|ibm|deloitte|pwc|kpmg|ey|genpact|mphasis|ntt data)\b",
    re.I,
)


def _small_org_bonus(text: str, source: str = "") -> int:
    blob = f"{source} {text}".lower()
    if _SMALL_ORG_RE.search(blob):
        return 2
    if _MEGA_SERVICES_RE.search(blob):
        return 0
    return 1


async def _scan_linkedin_feed_posts(
    *,
    mgr: BrowserManager,
    role: str,
    hours: int,
) -> tuple[list[dict[str, Any]], list[dict[str, str]], list[str]]:
    """
    Scrolls the user's own LinkedIn Home Feed (sorted by Recent) to capture fresh
    Data Engineer hiring posts from people they follow!
    Returns (feed_job_candidates, feed_posters_as_managers, warnings).
    """
    warnings: list[str] = []
    job_cands: list[dict[str, Any]] = []
    posters: list[dict[str, str]] = []
    seen_texts: set[str] = set()

    role_tokens = [t for t in role.lower().split() if len(t) > 1]
    hiring_re = re.compile(
        r"\b(hiring|we['’]?re\s+hiring|looking\s+for|opening|openings|opportunity|"
        r"apply\s+now|share\s+your\s+resume|send\s+(?:your\s+)?(?:resume|cv)|referral|"
        r"dm\s+me|reach\s+out|interested\s+candidates)\b",
        re.I,
    )
    email_re = re.compile(r"[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}")
    age_limit_h = max(2, int(hours))

    def _post_within_hours(age_label: str) -> bool:
        s = (age_label or "").strip().lower()
        if not s:
            return True
        m_min = re.search(r"\b(\d+)\s*m\b", s)
        if m_min:
            return True
        m_hr = re.search(r"\b(\d+)\s*h\b", s)
        if m_hr:
            return int(m_hr.group(1)) <= age_limit_h
        m_d = re.search(r"\b(\d+)\s*d\b", s)
        if m_d:
            return int(m_d.group(1)) * 24 <= max(age_limit_h, 24)
        m_w = re.search(r"\b(\d+)\s*w\b", s)
        if m_w:
            return int(m_w.group(1)) * 168 <= age_limit_h
        return True

    try:
        ctx = await mgr.ensure_context()
        page = ctx.pages[0] if ctx.pages else await ctx.new_page()
        print("[Digest] Opening your LinkedIn Home Feed (sorted by Recent)...")
        await page.goto("https://www.linkedin.com/feed/", wait_until="domcontentloaded", timeout=35000)
        await asyncio.sleep(random.uniform(2.5, 4.0))

        cur = (page.url or "").lower()
        if any(k in cur for k in ("/login", "/checkpoint", "/authwall")):
            warnings.append("LinkedIn login/checkpoint required to read your home feed.")
            return job_cands, posters, warnings

        # Switch feed sort from "Top" to "Recent" when available
        with suppress(Exception):
            sort_btn = page.locator('button:has-text("Sort by"), button:has-text("Top")').first
            if await sort_btn.is_visible(timeout=2000):
                await sort_btn.click(timeout=3000)
                await asyncio.sleep(0.8)
                recent_opt = page.locator('div[role="button"]:has-text("Recent"), li:has-text("Recent"), button:has-text("Recent")').first
                if await recent_opt.is_visible(timeout=2000):
                    await recent_opt.click(timeout=3000)
                    await asyncio.sleep(2.0)

        for scroll_idx in range(10):
            # Expand "...more" inside visible posts so emails & apply links aren't hidden
            with suppress(Exception):
                more_btns = page.locator('button.feed-shared-inline-show-more-text__see-more-less-toggle, button:has-text("…more"), button:has-text("...more")')
                cnt = await more_btns.count()
                for bi in range(min(cnt, 8)):
                    with suppress(Exception):
                        await more_btns.nth(bi).click(timeout=400)

            raw_posts = await page.evaluate(
                """() => {
                    const out = [];
                    const cards = document.querySelectorAll('div.feed-shared-update-v2, div[data-urn*="activity"]');
                    for (const c of cards) {
                        const text = (c.innerText || '').trim();
                        if (text.length < 40) continue;
                        const authorLink = c.querySelector('a.update-components-actor__meta-link, a.update-components-actor__image, a[href*="/in/"]');
                        const authorHref = (authorLink?.getAttribute('href') || '').split('?')[0];
                        const authorNameEl = c.querySelector('.update-components-actor__name span[aria-hidden="true"], .update-components-actor__name');
                        const authorName = (authorNameEl?.innerText || '').trim().split('\\n')[0].slice(0, 70);
                        const ageEl = c.querySelector('.update-components-actor__sub-description span[aria-hidden="true"], .update-components-actor__sub-description');
                        const ageText = (ageEl?.innerText || '').trim().split('•')[0].trim().slice(0, 20);
                        const extLinks = Array.from(c.querySelectorAll('a[href^="http"]'))
                            .map(a => a.getAttribute('href') || '')
                            .filter(h => h && !h.includes('linkedin.com/in/') && !h.includes('linkedin.com/company/') && !h.includes('linkedin.com/hashtag/') && !h.includes('linkedin.com/feed/'));
                        const postUrn = c.getAttribute('data-urn') || '';
                        const postUrl = postUrn.includes('activity') ? `https://www.linkedin.com/feed/update/${postUrn}/` : '';
                        out.push({ text: text.slice(0, 2500), authorName, authorHref, ageText, extLinks: extLinks.slice(0, 4), postUrl });
                    }
                    return out;
                }"""
            )

            for p in (raw_posts or []):
                txt = str(p.get("text") or "")
                sig = txt[:160]
                if sig in seen_texts:
                    continue
                seen_texts.add(sig)
                if not _post_within_hours(str(p.get("ageText") or "")):
                    continue
                tl = txt.lower()
                if not hiring_re.search(txt):
                    continue
                has_role = all(tok in tl for tok in role_tokens) or any(
                    k in tl for k in ("data engineer", "analytics engineer", "etl developer", "databricks", "pyspark", "data platform")
                )
                if not has_role:
                    continue

                author_href = _normalize_in_url(str(p.get("authorHref") or ""))
                author_name = str(p.get("authorName") or "").strip() or "LinkedIn Connection"
                emails = [
                    em.lower() for em in email_re.findall(txt)
                    if not any(b in em.lower() for b in ("noreply", "example.com", "linkedin.com"))
                ]
                ext_links = [str(u) for u in (p.get("extLinks") or []) if u]
                best_url = ext_links[0] if ext_links else str(p.get("postUrl") or author_href)
                email_note = f" | Email: {', '.join(dict.fromkeys(emails)[:2])}" if emails else ""

                if best_url:
                    job_cands.append({
                        "title": f"{role} (Feed Post by {author_name})",
                        "company": author_name,
                        "exp": "Check full JD via AI",
                        "salary": "",
                        "description": f"{txt}{email_note}",
                        "source": "LinkedIn Feed",
                        "url": best_url,
                    })
                if author_href:
                    posters.append({
                        "name": author_name,
                        "headline": (txt.replace("\n", " ")[:120] + email_note),
                        "linkedin_url": author_href,
                        "tag": "Followed Feed Post",
                    })

            await page.evaluate("window.scrollTo(0, document.body.scrollHeight)")
            await asyncio.sleep(random.uniform(1.8, 2.8))

        print(f"[Digest] LinkedIn Home Feed scan found {len(job_cands)} matching hiring post(s) from followed people.")
    except Exception as exc:
        warnings.append(f"LinkedIn Feed scan note: {exc}")

    return job_cands, posters, warnings


async def _find_hiring_managers_on_linkedin(
    *,
    role: str,
    target_companies: list[str],
    min_managers: int,
    seed_managers: list[dict[str, str]],
) -> tuple[list[dict[str, str]], list[str]]:
    """
    Finds >= min_managers relevant Hiring Managers / Recruiters LinkedIn profile URLs.
    READ-ONLY — NEVER clicks Connect or Follow!
    """
    warnings: list[str] = []
    found: list[dict[str, str]] = []
    seen_urls: set[str] = set()

    def _add(url: str, name: str, headline: str, tag: str) -> None:
        norm = _normalize_in_url(url)
        if not norm:
            return
        low = norm.lower()
        if low in seen_urls:
            return
        seen_urls.add(low)
        found.append({
            "name": (name or "LinkedIn Profile").strip(),
            "headline": (headline or "").strip()[:160],
            "tag": tag,
            "linkedin_url": norm,
        })

    # Seed from matched LinkedIn jobs' hiring teams
    for m in seed_managers:
        _add(m.get("linkedin_url", ""), m.get("name", ""), m.get("headline", ""), m.get("tag", "Job Hiring Team"))

    if len(found) < min_managers:
        queries: list[tuple[str, str]] = []
        for co in target_companies[:5]:
            c = _clean_company(co)
            if c:
                queries.append((f"{c} {role} hiring manager", f"{c} Hiring Mgr"))
                queries.append((f"{c} technical recruiter", f"{c} Recruiter"))
        queries.extend([
            (f"startup {role} hiring India", "Startup Hiring Mgr"),
            (f"founding {role} hiring India", "Startup Leader"),
            (f"{role} hiring manager startup India", "Small-Org Hiring Mgr"),
            (f"data engineering lead startup India", "Small-Org Tech Lead"),
            (f"{role} hiring manager India", "Hiring Manager"),
            (f"{role} technical recruiter India", "Tech Recruiter"),
            (f"talent acquisition {role} India", "Talent Acquisition"),
        ])

        mgr = BrowserManager()
        try:
            ctx = await mgr.ensure_context()
            page = ctx.pages[0] if ctx.pages else await ctx.new_page()

            for q, tag in queries:
                if len(found) >= max(min_managers, 12):
                    break
                search_url = f"https://www.linkedin.com/search/results/people/?keywords={urllib.parse.quote(q)}&origin=GLOBAL_SEARCH_HEADER"
                try:
                    await page.goto(search_url, wait_until="domcontentloaded", timeout=30000)
                    await asyncio.sleep(random.uniform(2.5, 4.0))
                except Exception:
                    continue

                cur = (page.url or "").lower()
                if any(k in cur for k in ("/login", "/checkpoint", "/authwall")):
                    warnings.append("LinkedIn login/checkpoint required during Hiring Manager search — supplemented from saved DB profiles.")
                    break

                with suppress(Exception):
                    await page.evaluate("window.scrollTo(0, document.body.scrollHeight * 0.65)")
                    await asyncio.sleep(1.0)

                cards = await page.evaluate(
                    """() => {
                        const out = [];
                        const links = Array.from(document.querySelectorAll('a[href*="/in/"]'));
                        const seen = new Set();
                        for (const a of links) {
                            const href = (a.getAttribute('href') || '').split('?')[0];
                            if (!href.includes('/in/') || seen.has(href)) continue;
                            const card = a.closest('li, div.entity-result, div[data-chameleon-result-urn]');
                            if (!card) continue;
                            const rawText = (card.innerText || '').trim().split('\\n').map(s => s.trim()).filter(Boolean);
                            if (rawText.length === 0) continue;
                            const name = rawText[0].replace(/\\s*•.*$/, '').slice(0, 70);
                            if (!name || name.toLowerCase().includes('linkedin member')) continue;
                            const headline = rawText.find((line, idx) => idx > 0 && line.length > 10 && !/^\\d/.test(line) && !line.toLowerCase().includes('mutual connection')) || '';
                            seen.add(href);
                            out.push({ url: href.startsWith('http') ? href : 'https://www.linkedin.com' + href, name, headline });
                            if (out.length >= 10) break;
                        }
                        return out;
                    }"""
                )
                for c in (cards or []):
                    hl = str(c.get("headline") or "")
                    # Favor genuine hiring managers / recruiters / data leaders
                    _add(str(c.get("url") or ""), str(c.get("name") or ""), hl, tag)
        except Exception as exc:
            warnings.append(f"LinkedIn manager search note: {exc}")
        finally:
            await mgr.shutdown()

    # Guarantee >= min_managers from saved DB hiring team / DE hiring posters if live search came up short
    if len(found) < min_managers and DB_PATH.exists():
        with sqlite3.connect(DB_PATH, timeout=15.0) as conn:
            conn.row_factory = sqlite3.Row
            for row in conn.execute(
                "SELECT hiring_team_json FROM job_results WHERE hiring_team_json IS NOT NULL AND hiring_team_json != '[]'"
            ).fetchall():
                try:
                    for m in json.loads(row["hiring_team_json"] or "[]"):
                        if isinstance(m, dict):
                            _add(str(m.get("linkedin_url") or ""), str(m.get("name") or ""), str(m.get("title") or ""), "Saved Hiring Team")
                except Exception:
                    continue
            for row in conn.execute(
                """
                SELECT author_name, author_url, role_title, post_text
                FROM post_results
                WHERE author_url LIKE '%linkedin.com/in/%' AND is_hiring = 1
                ORDER BY checked_at DESC LIMIT 80
                """
            ).fetchall():
                if len(found) >= min_managers:
                    break
                blob = f"{row['role_title'] or ''} {row['post_text'] or ''}".lower()
                if "data" in blob or "etl" in blob or "pyspark" in blob:
                    n = str(row["author_name"] or "")
                    if n.lower() == "unknown author":
                        n = ""
                    _add(str(row["author_url"] or ""), n, str(row["role_title"] or "Data Engineer Hiring Post"), "Recent DE Hiring Poster")

    return found[:max(min_managers, 15)], warnings


def _build_digest_html(
    *,
    role: str,
    hours: int,
    jobs: list[dict[str, Any]],
    managers: list[dict[str, str]],
    warnings: list[str],
) -> tuple[str, str]:
    now_ist = datetime.now().strftime("%d %b %Y, %I:%M %p")
    job_rows = "".join(
        f"<tr><td style='padding:9px 10px;border-bottom:1px solid #e2e8f0;'>"
        f"<span style='display:inline-block;background:#eef2ff;color:#3730a3;font-size:11px;font-weight:800;padding:1px 6px;border-radius:6px;margin-right:6px;'>{j.get('score', 0)}%</span>"
        f"<strong>{html.escape(j['title'])}</strong><br/>"
        f"<span style='color:#64748b;font-size:12px;'>{html.escape(j['company'])} &middot; {html.escape(j['exp'])} &middot; {html.escape(j['source'])}</span>"
        + (f"<br/><span style='color:#059669;font-size:11.5px;'>AI check: {html.escape(j.get('reason',''))}</span>" if j.get("reason") else "")
        + f"</td><td style='padding:9px 10px;border-bottom:1px solid #e2e8f0;white-space:nowrap;'>"
        f"<a href='{html.escape(j['url'])}' style='color:#4f46e5;font-weight:700;text-decoration:none;'>Apply &rarr;</a></td></tr>"
        for j in jobs
    ) or "<tr><td style='padding:12px;color:#64748b;'>No strictly matched jobs found inside this time window. Try a wider window (e.g., 24h or 72h).</td></tr>"

    mgr_rows = "".join(
        f"<tr><td style='padding:9px 10px;border-bottom:1px solid #e2e8f0;'>"
        f"<strong>{html.escape(m['name'])}</strong> "
        f"<span style='display:inline-block;background:#ecfdf5;color:#065f46;font-size:10.5px;font-weight:700;padding:1px 6px;border-radius:999px;margin-left:4px;'>{html.escape(m['tag'])}</span><br/>"
        f"<span style='color:#64748b;font-size:12px;'>{html.escape(m['headline'])}</span></td>"
        f"<td style='padding:9px 10px;border-bottom:1px solid #e2e8f0;white-space:nowrap;'>"
        f"<a href='{html.escape(m['linkedin_url'])}' style='color:#0284c7;font-weight:700;text-decoration:none;'>Open LinkedIn &rarr;</a></td></tr>"
        for m in managers
    ) or "<tr><td style='padding:12px;color:#64748b;'>No hiring managers found.</td></tr>"

    warn_html = ""
    if warnings:
        warn_html = (
            "<div style='background:#fffbeb;border:1px solid #fde68a;border-radius:10px;padding:10px 14px;margin-top:14px;color:#92400e;font-size:12.5px;'>"
            "<strong>Notes:</strong><ul>" + "".join(f"<li>{html.escape(w)}</li>" for w in warnings) + "</ul></div>"
        )

    html_out = f"""
    <div style='font-family:Inter,Arial,sans-serif;max-width:740px;margin:0 auto;background:#f8fafc;padding:20px;border-radius:14px;color:#0f172a;'>
      <div style='background:linear-gradient(135deg,#0f172a,#4f46e5,#0284c7);color:#fff;padding:20px 24px;border-radius:12px;'>
        <div style='font-size:11px;letter-spacing:0.1em;text-transform:uppercase;opacity:0.85;'>On-Demand Job &amp; Hiring Manager Digest &middot; Past {hours}h</div>
        <h2 style='margin:6px 0 4px;'>{html.escape(role)} (0&ndash;1.5 yrs, &ge;10 LPA or unlisted)</h2>
        <div style='font-size:13px;opacity:0.9;'>{len(jobs)} matched jobs &middot; {len(managers)} LinkedIn hiring managers to connect manually &middot; {html.escape(now_ist)} IST</div>
      </div>

      <div style='background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:14px 16px;margin-top:16px;'>
        <h3 style='margin:0 0 8px;font-size:15px;'>1. Strictly Matched Jobs to Apply ({len(jobs)})</h3>
        <table style='width:100%;border-collapse:collapse;'>{job_rows}</table>
      </div>

      <div style='background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:14px 16px;margin-top:14px;'>
        <h3 style='margin:0 0 4px;font-size:15px;'>2. Relevant Hiring Managers &amp; Recruiters to Connect ({len(managers)})</h3>
        <p style='margin:0 0 8px;font-size:12px;color:#64748b;'>No auto-connect was sent — click any profile below to connect personally with a short note.</p>
        <table style='width:100%;border-collapse:collapse;'>{mgr_rows}</table>
      </div>

      {warn_html}
    </div>
    """

    plain = (
        f"Job & Hiring Manager Digest — {role} (Past {hours}h)\n"
        f"Matched Jobs: {len(jobs)} | Hiring Managers to Connect: {len(managers)}\n\n"
        "JOBS:\n" + "\n".join(f"- [{j.get('score',0)}%] {j['title']} @ {j['company']} ({j['exp']}): {j['url']}" for j in jobs)
        + "\n\nHIRING MANAGERS:\n" + "\n".join(f"- {m['name']} ({m['tag']}): {m['linkedin_url']}" for m in managers)
    )
    return html_out, plain


async def run_digest(role: str = "Data Engineer", hours: int = 24, min_managers: int = 10) -> dict[str, Any]:
    env = _load_env_local()
    warnings: list[str] = []
    candidates: list[dict[str, Any]] = []
    seed_managers: list[dict[str, str]] = []

    print(f"[Digest] Scanning jobs for '{role}' posted in past {hours}h (min {min_managers} hiring managers)...")

    # 1. Cloud Job Discovery (exact hours)
    for j in _fetch_cloud_jobs(role, hours):
        if not j.get("is_matched", True):
            continue
        ok, exp_lbl = _is_strictly_relevant(str(j.get("title") or ""), str(j.get("experience_required") or ""), str(j.get("snippet") or ""))
        if not ok:
            continue
        u = str(j.get("apply_url") or "")
        if u:
            candidates.append({
                "title": str(j.get("title") or ""),
                "company": str(j.get("company") or ""),
                "exp": exp_lbl,
                "salary": str(j.get("salary") or ""),
                "description": str(j.get("snippet") or ""),
                "source": str(j.get("source_label") or j.get("source") or "Cloud"),
                "url": u,
            })

    # 2. Scale Org Career Boards (Greenhouse / Lever / Ashby)
    try:
        scale_jobs, _ = scrape_scale_org_careers(max_age_hours=max(hours, 24))
        for sj in scale_jobs:
            candidates.append({
                "title": str(sj.get("title") or ""),
                "company": str(sj.get("company") or ""),
                "exp": "Check full JD via AI",
                "salary": "",
                "description": str(sj.get("description") or ""),
                "source": str(sj.get("source") or "Scale Careers"),
                "url": str(sj.get("url") or ""),
            })
    except Exception as exc:
        warnings.append(f"Scale careers note: {exc}")

    # 3. Priority Portals (Instahyre, Cutshort, Wellfound, Hirist, Indeed, Foundit, Weekday)
    try:
        pp_jobs, _ = scrape_priority_portals((role.lower(),))
        for pj in pp_jobs:
            candidates.append({
                "title": str(pj.get("title") or ""),
                "company": str(pj.get("company") or ""),
                "exp": "Check full JD via AI",
                "salary": "",
                "description": str(pj.get("description") or ""),
                "source": str(pj.get("source") or "Priority Portal"),
                "url": str(pj.get("url") or ""),
            })
    except Exception as exc:
        warnings.append(f"Priority portals note: {exc}")

    # 4. LinkedIn Home Feed (people you follow!) + LinkedIn Jobs (live Playwright!)
    li_mgr = BrowserManager()
    try:
        feed_jobs, feed_posters, feed_warnings = await _scan_linkedin_feed_posts(
            mgr=li_mgr, role=role, hours=hours
        )
        candidates.extend(feed_jobs)
        seed_managers.extend(feed_posters)
        warnings.extend(feed_warnings)

        stop_ev = asyncio.Event()
        resume_ev = asyncio.Event()

        async def _noop(*_args: Any) -> None:
            return None

        async def _on_login(msg: str) -> None:
            warnings.append(f"LinkedIn Jobs login needed: {msg}")
            stop_ev.set()

        async def _on_job(job: Any) -> None:
            u = str(getattr(job, "apply_url", "") or getattr(job, "linkedin_job_url", "") or "")
            if u:
                candidates.append({
                    "title": str(getattr(job, "title", "") or ""),
                    "company": str(getattr(job, "company", "") or ""),
                    "exp": str(getattr(job, "experience_required", "") or ""),
                    "salary": "",
                    "description": str(getattr(job, "description", "") or ""),
                    "source": "LinkedIn Jobs",
                    "url": u,
                })
            for tm in (getattr(job, "hiring_team", []) or []):
                seed_managers.append({
                    "name": str(getattr(tm, "name", "") or ""),
                    "headline": str(getattr(tm, "title", "") or ""),
                    "linkedin_url": str(getattr(tm, "linkedin_url", "") or ""),
                    "tag": f"{getattr(job, 'company', '')} Hiring Team".strip(),
                })

        await run_linkedin_job_scrape(
            browser_manager=li_mgr,
            query=role,
            max_jobs=12,
            location="India",
            company="",
            date_posted=_date_posted_bucket(hours),
            experience_levels=["entry-level", "associate"],
            job_types=["full-time"],
            workplace_types=[],
            easy_apply_only=False,
            under_10_applicants=False,
            sort_by="DD",
            candidate_years=1.5,
            candidate_skills=["Python", "SQL", "PySpark", "Databricks", "Azure Data Factory", "ETL/ELT"],
            resume_text="",
            experience_filter_mode="exclude-over",
            strict_title_match=True,
            small_orgs_priority=True,
            small_orgs_only=False,
            min_match_score=0,
            min_delay=3.0,
            max_delay=5.0,
            stop_event=stop_ev,
            resume_event=resume_ev,
            on_log=_noop,
            on_progress=_noop,
            on_job_result=_on_job,
            on_login_required=_on_login,
        )
    except Exception as exc:
        warnings.append(f"LinkedIn Jobs note: {exc}")
    finally:
        await li_mgr.shutdown()

    # Deduplicate + prioritize top portals before AI full-JD screening
    seen_u: set[str] = set()
    unique_cands: list[dict[str, Any]] = []
    for c in candidates:
        u = c.get("url", "").strip()
        if not u or u in seen_u:
            continue
        seen_u.add(u)
        unique_cands.append(c)
    unique_cands.sort(key=lambda x: -_source_priority(str(x.get("source") or "")))

    verified_jobs: list[dict[str, Any]] = []
    for c in unique_cands[:40]:
        verdict = _ai_verify_job_match(
            env=env,
            title=c["title"],
            company=c["company"],
            description=c["description"],
            salary_text=c["salary"],
            exp_text=c["exp"],
        )
        if not verdict["is_match"]:
            continue
        verified_jobs.append({
            "title": c["title"],
            "company": _clean_company(c["company"]) or c["company"],
            "exp": verdict["exp_required"],
            "source": c["source"],
            "url": c["url"],
            "score": verdict["match_score"],
            "reason": verdict["reason"],
        })
    # Prioritize small-scale / startup orgs FIRST (highest reply rate!), then portal priority & AI score!
    verified_jobs.sort(
        key=lambda x: (
            -_small_org_bonus(f"{x.get('company','')} {x.get('title','')} {x.get('reason','')}", str(x.get("source") or "")),
            -_source_priority(str(x.get("source") or "")),
            -int(x.get("score") or 0),
        )
    )

    # Collect >= min_managers relevant LinkedIn profiles (NO connecting!)
    target_companies = list(dict.fromkeys([_clean_company(j["company"]) for j in verified_jobs if _clean_company(j["company"])]))
    managers, mgr_warnings = await _find_hiring_managers_on_linkedin(
        role=role,
        target_companies=target_companies,
        min_managers=min_managers,
        seed_managers=seed_managers,
    )
    warnings.extend(mgr_warnings)

    html_body, plain_body = _build_digest_html(
        role=role,
        hours=hours,
        jobs=verified_jobs,
        managers=managers,
        warnings=warnings,
    )
    REPORTS_DIR.mkdir(parents=True, exist_ok=True)
    report_path = REPORTS_DIR / f"digest_{datetime.now().strftime('%Y%m%d_%H%M')}_{hours}h.html"
    report_path.write_text(html_body, encoding="utf-8")

    subject = f"[{role} Digest • Past {hours}h] {len(verified_jobs)} Jobs + {len(managers)} Hiring Managers to Connect"
    ok, msg = _send_gmail_smtp(
        env=env,
        to_email=USER_EMAIL,
        subject=subject,
        html_body=html_body,
        plain_body=plain_body,
    )
    print(f"[Digest] Email sent to {USER_EMAIL}: ok={ok} ({msg}) | jobs={len(verified_jobs)} | managers={len(managers)}")

    result = {
        "finished_at": utc_now_iso(),
        "role": role,
        "hours": hours,
        "jobs_count": len(verified_jobs),
        "managers_count": len(managers),
        "email_sent": ok,
        "warnings": warnings,
        "report_path": str(report_path),
    }
    # Save latest digest status into DB for UI badge
    with sqlite3.connect(DB_PATH, timeout=15.0) as conn:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS digest_runs (
                run_id TEXT PRIMARY KEY,
                payload_json TEXT NOT NULL,
                created_at TEXT NOT NULL
            )
            """
        )
        conn.execute(
            "INSERT INTO digest_runs (run_id, payload_json, created_at) VALUES (?, ?, ?)",
            (datetime.now().strftime("%Y%m%d%H%M%S"), json.dumps(result, ensure_ascii=False), utc_now_iso()),
        )
        conn.commit()
    return result


def main() -> None:
    parser = argparse.ArgumentParser(description="Find matching jobs in a custom time window + 10+ hiring managers LinkedIn URLs and email report")
    parser.add_argument("--role", default="Data Engineer")
    parser.add_argument("--hours", type=int, default=24)
    parser.add_argument("--min-managers", type=int, default=10)
    args = parser.parse_args()
    asyncio.run(run_digest(role=args.role, hours=args.hours, min_managers=args.min_managers))


if __name__ == "__main__":
    main()
