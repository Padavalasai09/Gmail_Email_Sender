from __future__ import annotations

import argparse
import asyncio
import json
import random
import re
import sqlite3
import sys
from contextlib import suppress
from pathlib import Path
from typing import Any

if sys.platform == "win32":
    asyncio.set_event_loop_policy(asyncio.WindowsProactorEventLoopPolicy())

BASE_DIR = Path(__file__).resolve().parent
DB_PATH = BASE_DIR / "data" / "runs.db"
SESSION_DIR = BASE_DIR / "linkedin_session"

sys.path.insert(0, str(BASE_DIR))
from scraper import BrowserManager  # noqa: E402
from storage import utc_now_iso  # noqa: E402


def _ensure_table() -> None:
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    with sqlite3.connect(DB_PATH, timeout=15.0) as conn:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS linkedin_followed (
                profile_url TEXT PRIMARY KEY,
                name TEXT NOT NULL DEFAULT '',
                source TEXT NOT NULL DEFAULT 'post_author',
                status TEXT NOT NULL DEFAULT 'followed',
                followed_at TEXT NOT NULL
            )
            """
        )
        conn.commit()


def _normalize_profile_url(url: str) -> str:
    clean = (url or "").strip().split("?")[0].split("#")[0].rstrip("/")
    m = re.match(r"^(https?://(?:www\.)?linkedin\.com/in/[A-Za-z0-9._%\-]+)", clean, re.I)
    return m.group(1).lower() if m else ""


def _load_already_followed() -> set[str]:
    with sqlite3.connect(DB_PATH, timeout=15.0) as conn:
        rows = conn.execute("SELECT profile_url FROM linkedin_followed").fetchall()
    return {str(r[0]).lower() for r in rows}


def _record_follow(profile_url: str, name: str, source: str, status: str) -> None:
    with sqlite3.connect(DB_PATH, timeout=15.0) as conn:
        conn.execute(
            """
            INSERT INTO linkedin_followed (profile_url, name, source, status, followed_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(profile_url) DO UPDATE SET
                name = CASE WHEN excluded.name != '' THEN excluded.name ELSE linkedin_followed.name END,
                status = excluded.status,
                followed_at = excluded.followed_at
            """,
            (profile_url, name, source, status, utc_now_iso()),
        )
        conn.commit()


_LARGE_SERVICE_RE = re.compile(
    r"\b(tcs|tata consultancy|infosys|wipro|accenture|cognizant|capgemini|hcl|"
    r"tech mahindra|ltimindtree|lti|dxc|ibm|deloitte|pwc|kpmg|ey|ernst|genpact|"
    r"mphasis|hexaware|virtusa|persistent|mindtree|ntt data|ust global|sopra steria)\b",
    re.I,
)

_SMALL_ORG_RE = re.compile(
    r"\b(startup|start-up|seed|series\s*[ab]|pre-seed|early[- ]stage|founding|"
    r"y\s*combinator|yc\s+[wsf]\d{2}|stealth|bootstrapped|fast[- ]growing|"
    r"product company|small team|0\s*to\s*1|remote[- ]first|ai startup|fintech|saas)\b",
    re.I,
)


def _startup_priority_rank(text: str) -> int:
    """Lower rank = higher follow priority (startups/small orgs first, mega IT services last)."""
    if _SMALL_ORG_RE.search(text or ""):
        return 0
    if _LARGE_SERVICE_RE.search(text or ""):
        return 2
    return 1


def _collect_targets_from_db(already: set[str]) -> list[dict[str, str]]:
    targets: list[dict[str, str]] = []
    seen: set[str] = set(already)

    with sqlite3.connect(DB_PATH, timeout=15.0) as conn:
        conn.row_factory = sqlite3.Row
        # 1. Hiring team members from scraped LinkedIn jobs (highest priority!)
        for row in conn.execute(
            "SELECT hiring_team_json, company, description FROM job_results WHERE hiring_team_json IS NOT NULL AND hiring_team_json != '[]'"
        ).fetchall():
            try:
                members = json.loads(row["hiring_team_json"] or "[]")
            except Exception:
                continue
            ctx_blob = f"{row['company'] or ''} {row['description'] or ''}"
            rank = _startup_priority_rank(ctx_blob)
            for m in members:
                if not isinstance(m, dict):
                    continue
                u = _normalize_profile_url(str(m.get("linkedin_url") or ""))
                if u and u not in seen:
                    seen.add(u)
                    label = "startup_hm" if rank == 0 else "hiring_manager"
                    targets.append({"url": u, "name": str(m.get("name") or ""), "source": label, "rank": rank})

        # 2. Authors of Data Engineer hiring posts (startups/small orgs FIRST, then newest!)
        for row in conn.execute(
            """
            SELECT author_name, author_headline, author_url, role_title, post_text
            FROM post_results
            WHERE author_url LIKE '%linkedin.com/in/%' AND is_hiring = 1
            ORDER BY checked_at DESC
            """
        ).fetchall():
            combined = f"{row['author_headline'] or ''} {row['role_title'] or ''} {row['post_text'] or ''}"
            low = combined.lower()
            if not any(k in low for k in ("data engineer", "analytics engineer", "etl", "databricks", "pyspark", "data platform")):
                continue
            u = _normalize_profile_url(str(row["author_url"] or ""))
            if u and u not in seen:
                seen.add(u)
                name = str(row["author_name"] or "")
                if name.lower() == "unknown author":
                    name = ""
                rank = _startup_priority_rank(combined)
                src_label = "startup_de_poster" if rank == 0 else "de_hiring_post"
                targets.append({"url": u, "name": name, "source": src_label, "rank": rank})

    # Sort small-scale/startup orgs FIRST so your LinkedIn feed trains on high-reply teams!
    targets.sort(key=lambda t: int(t.get("rank", 1)))
    return targets


async def _follow_profile(page: Any) -> tuple[str, str]:
    """
    Follows the currently opened LinkedIn profile WITHOUT ever clicking Connect.
    Returns (status, profile_display_name).
    status: followed | already_following | no_follow_button | login_required
    """
    url_low = (page.url or "").lower()
    if any(k in url_low for k in ("/login", "/checkpoint", "/authwall", "/challenge")):
        return "login_required", ""

    name = ""
    with suppress(Exception):
        h1 = page.locator("h1").first
        if await h1.is_visible(timeout=2000):
            name = (await h1.inner_text(timeout=2000)).strip()

    # Check if already following right in the top profile actions card
    state = await page.evaluate(
        """() => {
            const main = document.querySelector('main') || document.body;
            const topBtns = Array.from(main.querySelectorAll('section button, .pv-top-card button, div.ph5 button'));
            for (const b of topBtns) {
                const t = (b.innerText || '').trim().toLowerCase();
                const al = (b.getAttribute('aria-label') || '').toLowerCase();
                if (t === 'following' || al.startsWith('following ') || al.startsWith('unfollow ')) {
                    return 'already_following';
                }
            }
            for (const b of topBtns) {
                const t = (b.innerText || '').trim().toLowerCase();
                const al = (b.getAttribute('aria-label') || '').toLowerCase();
                if (t === 'follow' || (al.startsWith('follow ') && !al.includes('unfollow'))) {
                    b.setAttribute('data-ai-follow-btn', '1');
                    return 'direct_follow';
                }
            }
            for (const b of topBtns) {
                const t = (b.innerText || '').trim().toLowerCase();
                const al = (b.getAttribute('aria-label') || '').toLowerCase();
                if (t === 'more' || al.includes('more actions')) {
                    b.setAttribute('data-ai-more-btn', '1');
                    return 'check_more';
                }
            }
            return 'none';
        }"""
    )

    if state == "already_following":
        return "already_following", name

    if state == "direct_follow":
        try:
            await page.locator('[data-ai-follow-btn="1"]').first.click(timeout=5000)
            await asyncio.sleep(1.2)
            return "followed", name
        except Exception:
            return "no_follow_button", name

    if state == "check_more":
        try:
            await page.locator('[data-ai-more-btn="1"]').first.click(timeout=4000)
            await asyncio.sleep(0.9)
            clicked = await page.evaluate(
                """() => {
                    const items = Array.from(document.querySelectorAll('div[role="menu"] div[role="button"], div.artdeco-dropdown__content li, div.artdeco-dropdown__content button, div[role="menuitem"]'));
                    for (const el of items) {
                        const t = (el.innerText || '').trim().toLowerCase();
                        if (t === 'following' || t.startsWith('unfollow')) return 'already_following';
                        if (t === 'follow' || t === '+ follow') {
                            el.click();
                            return 'followed';
                        }
                    }
                    return 'none';
                }"""
            )
            await page.keyboard.press("Escape")
            if clicked == "already_following":
                return "already_following", name
            if clicked == "followed":
                await asyncio.sleep(1.0)
                return "followed", name
        except Exception:
            with suppress(Exception):
                await page.keyboard.press("Escape")

    return "no_follow_button", name


async def _run_follow_batch(max_follows: int, min_delay: float, max_delay: float) -> dict[str, Any]:
    _ensure_table()
    already = _load_already_followed()
    targets = _collect_targets_from_db(already)
    print(f"[Follow] Found {len(targets)} un-followed DE hiring post authors & hiring managers in DB (already processed: {len(already)}).")

    if not targets:
        return {"followed": 0, "already_following": 0, "no_button": 0, "stopped_reason": "no_targets"}

    mgr = BrowserManager()
    followed = 0
    already_f = 0
    no_btn = 0
    stopped_reason = "completed"
    followed_list: list[str] = []

    try:
        # Grab a persistent authenticated LinkedIn page
        ctx = await mgr.ensure_context()
        page = ctx.pages[0] if ctx.pages else await ctx.new_page()

        from linkedin_safety import get_linkedin_cooldown_reason, trigger_linkedin_cooldown

        cd = get_linkedin_cooldown_reason()
        if cd:
            print(f"[Follow] Skipping: {cd}")
            return {"followed": 0, "already_following": 0, "no_button": 0, "stopped_reason": "cooldown"}

        max_attempts = max(1, max_follows * 2)
        for i, tgt in enumerate(targets, start=1):
            if followed >= max_follows:
                stopped_reason = f"reached_safe_cap_{max_follows}"
                break
            if i > max_attempts:
                stopped_reason = f"reached_max_attempts_{max_attempts}"
                break
            url = tgt["url"]
            src = tgt["source"]
            try:
                await page.goto(url, wait_until="domcontentloaded", timeout=30000)
                await asyncio.sleep(random.uniform(3.5, 5.5))
                status, name = await _follow_profile(page)
                final_name = name or tgt["name"]
                if status == "login_required":
                    trigger_linkedin_cooldown("Login/checkpoint detected during auto-follow", hours=12.0)
                    print(f"[Follow] LinkedIn login/checkpoint detected on {url} — activating 12h cooldown & stopping.")
                    stopped_reason = "login_or_checkpoint"
                    break
                _record_follow(url, final_name, src, status)
                if status == "followed":
                    followed += 1
                    followed_list.append(f"{final_name or url} ({src})")
                    print(f"[{followed}/{max_follows}] FOLLOWED: {final_name or 'Profile'} [{src}] — {url}")
                elif status == "already_following":
                    already_f += 1
                    print(f"[skip] Already following: {final_name or url}")
                else:
                    no_btn += 1
                    print(f"[skip] No Follow option (Connect-only): {final_name or url}")
            except Exception as exc:
                print(f"[warn] Error on {url}: {exc}")

            if followed < max_follows and i < len(targets):
                delay = random.uniform(min_delay, max_delay)
                await asyncio.sleep(delay)
    finally:
        await mgr.shutdown()

    summary = {
        "followed": followed,
        "already_following": already_f,
        "no_button": no_btn,
        "stopped_reason": stopped_reason,
        "followed_list": followed_list,
    }
    print("[Follow] DONE:", json.dumps(summary, ensure_ascii=False))
    return summary


def main() -> None:
    parser = argparse.ArgumentParser(description="Safe LinkedIn Auto-Follow for Data Engineer hiring posters & hiring managers")
    parser.add_argument("--max-follows", type=int, default=5)
    parser.add_argument("--min-delay", type=float, default=12.0)
    parser.add_argument("--max-delay", type=float, default=18.0)
    args = parser.parse_args()
    asyncio.run(_run_follow_batch(args.max_follows, args.min_delay, args.max_delay))


if __name__ == "__main__":
    main()
