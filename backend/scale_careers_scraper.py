from __future__ import annotations

import html
import json
import re
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from typing import Any, Optional

# Curated scale, product, and data-platform organizations with public ATS JSON APIs.
# Any slug that returns 404 or changes ATS is silently skipped without failing the run.
GREENHOUSE_ORGS: tuple[str, ...] = (
    "databricks", "stripe", "airbnb", "coinbase", "robinhood", "figma", "twilio",
    "elastic", "mongodb", "gitlab", "pinterest", "instacart", "doordash", "discord",
    "scaleai", "anthropic", "brex", "plaid", "airtable", "postman", "browserstack",
    "chargebee", "clevertap", "razorpay", "phonepe", "swiggy", "meesho", "datadog",
    "cloudflare", "dropbox", "reddit", "lyft", "rubrik", "nutanix", "confluent",
    "snowflake", "astronomer", "celonis", "thoughtspot", "samsara", "gusto", "chime",
    "affirm", "roku", "snap", "squarespace", "duolingo", "coursera", "udemy",
)

LEVER_ORGS: tuple[str, ...] = (
    "cred", "groww", "zepto", "atlan", "hevo", "hasura", "slice", "mpl", "palantir",
    "spotify", "wealthfront", "ro", "shieldai", "outreach", "lever", "metabase",
    "highspot", "benchling", "zoox", "appliedintuition",
)

ASHBY_ORGS: tuple[str, ...] = (
    "linear", "notion", "ramp", "retool", "supabase", "vercel", "perplexity", "openai",
    "modal", "dbt-labs", "prefect", "airbyte", "motherduck", "clickhouse", "fivetran",
    "montecarlo", "posthog", "langfuse", "replit", "cursor", "anthropic", "clay",
    "hex", "census", "hightouch", "materialize", "dagster", "temporal", "pinecone",
)

_DATA_TITLE_RE = re.compile(
    r"\b(data\s+engineer|analytics\s+engineer|etl\s+engineer|etl\s+developer|"
    r"bi\s+engineer|big\s+data\s+engineer|data\s+platform\s+engineer|"
    r"databricks|pyspark|spark\s+engineer|lakehouse|pipeline\s+engineer)\b",
    re.IGNORECASE,
)

_EXCLUDE_SENIOR_RE = re.compile(
    r"\b(staff|principal|director|vp|vice\s+president|head\s+of|architect|distinguished|"
    r"manager|engineering\s+manager|lead\b|sr\.?|senior|iii|iv|l5|l6|l7|level\s*[345]|"
    r"engineer\s+[345])\b",
    re.IGNORECASE,
)

_EMAIL_RE = re.compile(r"[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}")


def _strip_html(raw: str) -> str:
    txt = html.unescape(raw or "")
    txt = re.sub(r"<(script|style)[^>]*>.*?</\1>", " ", txt, flags=re.S | re.I)
    txt = re.sub(r"<[^>]+>", " ", txt)
    return re.sub(r"\s+", " ", txt).strip()


def _fetch_json(url: str, timeout: int = 10) -> Any:
    req = urllib.request.Request(
        url,
        headers={"User-Agent": "Mozilla/5.0 (compatible; SmartMailJobFinder/1.0)"},
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8", errors="ignore"))


def _location_ok(location: str) -> bool:
    if not location:
        return True
    low = location.lower()
    good = (
        "india", "bengaluru", "bangalore", "hyderabad", "pune", "mumbai", "chennai",
        "gurgaon", "gurugram", "noida", "delhi", "kolkata", "remote", "anywhere",
        "global", "apac", "worldwide", "distributed", "hybrid",
    )
    if any(g in low for g in good):
        return True
    # Skip US/EU-only onsite roles when no India/Remote hint is present
    us_eu_only = (
        "united states", "san francisco", "new york", "seattle", "austin", "boston",
        "chicago", "london", "berlin", "dublin", "amsterdam", "paris", "tokyo", "canada",
        "toronto", "singapore", "australia", "sydney",
    )
    if any(x in low for x in us_eu_only):
        return False
    return True


def _title_candidate_ok(title: str) -> bool:
    if not title or not _DATA_TITLE_RE.search(title):
        return False
    if _EXCLUDE_SENIOR_RE.search(title):
        return False
    return True


def _extract_emails(text: str) -> list[str]:
    found = _EMAIL_RE.findall(text or "")
    out: list[str] = []
    seen: set[str] = set()
    for em in found:
        low = em.lower()
        if low in seen:
            continue
        if any(b in low for b in ("noreply", "no-reply", "example.com", "sentry.io", "privacy", "legal", "support@")):
            continue
        seen.add(low)
        out.append(low)
    return out[:4]


def _age_hours_from_iso(raw: str) -> float:
    if not raw:
        return 0.0
    try:
        dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return max(0.0, (datetime.now(timezone.utc) - dt).total_seconds() / 3600.0)
    except Exception:
        return 0.0


def _scrape_greenhouse(slug: str, max_age_hours: int) -> list[dict[str, Any]]:
    try:
        data = _fetch_json(f"https://boards-api.greenhouse.io/v1/boards/{slug}/jobs?content=true")
    except (urllib.error.URLError, TimeoutError, ValueError):
        return []
    out: list[dict[str, Any]] = []
    for j in (data.get("jobs") or []):
        title = str(j.get("title") or "").strip()
        if not _title_candidate_ok(title):
            continue
        loc = str((j.get("location") or {}).get("name") or "")
        if not _location_ok(loc):
            continue
        updated = str(j.get("updated_at") or j.get("first_published") or "")
        age_h = _age_hours_from_iso(updated)
        if age_h > max_age_hours and updated:
            continue
        desc = _strip_html(str(j.get("content") or ""))
        out.append({
            "title": title,
            "company": slug.replace("-", " ").title(),
            "location": loc,
            "url": str(j.get("absolute_url") or ""),
            "job_id": str(j.get("id") or ""),
            "source": f"Greenhouse ({slug})",
            "description": desc[:5000],
            "emails": _extract_emails(desc),
            "age_hours": round(age_h, 1),
        })
    return out


def _scrape_lever(slug: str, max_age_hours: int) -> list[dict[str, Any]]:
    try:
        data = _fetch_json(f"https://api.lever.co/v0/postings/{slug}?mode=json")
    except (urllib.error.URLError, TimeoutError, ValueError):
        return []
    if not isinstance(data, list):
        return []
    out: list[dict[str, Any]] = []
    for j in data:
        title = str(j.get("text") or "").strip()
        if not _title_candidate_ok(title):
            continue
        cats = j.get("categories") or {}
        loc = str(cats.get("location") or j.get("workplaceType") or "")
        if not _location_ok(loc):
            continue
        created_ms = j.get("createdAt")
        age_h = 0.0
        if isinstance(created_ms, (int, float)) and created_ms > 0:
            age_h = max(0.0, (datetime.now(timezone.utc).timestamp() * 1000 - created_ms) / 3_600_000)
            if age_h > max_age_hours:
                continue
        desc_parts = [str(j.get("descriptionPlain") or "")]
        for lst in (j.get("lists") or []):
            desc_parts.append(str(lst.get("text") or ""))
            desc_parts.append(_strip_html(str(lst.get("content") or "")))
        desc = re.sub(r"\s+", " ", " ".join(desc_parts)).strip()
        out.append({
            "title": title,
            "company": slug.replace("-", " ").title(),
            "location": loc,
            "url": str(j.get("hostedUrl") or j.get("applyUrl") or ""),
            "job_id": str(j.get("id") or ""),
            "source": f"Lever ({slug})",
            "description": desc[:5000],
            "emails": _extract_emails(desc),
            "age_hours": round(age_h, 1),
        })
    return out


def _scrape_ashby(slug: str, max_age_hours: int) -> list[dict[str, Any]]:
    try:
        data = _fetch_json(f"https://api.ashbyhq.com/posting-api/job-board/{slug}")
    except (urllib.error.URLError, TimeoutError, ValueError):
        return []
    out: list[dict[str, Any]] = []
    for j in (data.get("jobs") or []):
        title = str(j.get("title") or "").strip()
        if not _title_candidate_ok(title):
            continue
        loc = str(j.get("location") or ("Remote" if j.get("isRemote") else ""))
        if not _location_ok(loc):
            continue
        published = str(j.get("publishedAt") or "")
        age_h = _age_hours_from_iso(published)
        if age_h > max_age_hours and published:
            continue
        desc = _strip_html(str(j.get("descriptionHtml") or j.get("descriptionPlain") or ""))
        out.append({
            "title": title,
            "company": slug.replace("-", " ").title(),
            "location": loc,
            "url": str(j.get("jobUrl") or j.get("applyUrl") or ""),
            "job_id": str(j.get("id") or ""),
            "source": f"Ashby ({slug})",
            "description": desc[:5000],
            "emails": _extract_emails(desc),
            "age_hours": round(age_h, 1),
        })
    return out


def scrape_scale_org_careers(max_age_hours: int = 168, max_workers: int = 16) -> tuple[list[dict[str, Any]], int]:
    """
    Scrapes 95+ scale, product, and data-platform companies' public Greenhouse, Lever, and Ashby
    career APIs concurrently. Returns (jobs_list, orgs_scanned_count).
    """
    tasks: list[tuple[str, str]] = (
        [("gh", s) for s in GREENHOUSE_ORGS]
        + [("lv", s) for s in LEVER_ORGS]
        + [("ab", s) for s in ASHBY_ORGS]
    )
    results: list[dict[str, Any]] = []
    seen_urls: set[str] = set()

    with ThreadPoolExecutor(max_workers=max_workers) as pool:
        futs = {}
        for kind, slug in tasks:
            fn = _scrape_greenhouse if kind == "gh" else (_scrape_lever if kind == "lv" else _scrape_ashby)
            futs[pool.submit(fn, slug, max_age_hours)] = (kind, slug)
        for fut in as_completed(futs):
            try:
                items = fut.result()
            except Exception:
                continue
            for item in items:
                u = item.get("url") or ""
                if not u or u in seen_urls:
                    continue
                seen_urls.add(u)
                results.append(item)

    results.sort(key=lambda x: x.get("age_hours", 999))
    return results, len(tasks)
