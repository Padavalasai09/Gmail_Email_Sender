from __future__ import annotations

import html
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

# User's priority job portals (from Smart Job Search Playbook + priority table).
# Ranked higher than generic aggregators like Adzuna India.
PRIORITY_PORTALS: list[dict[str, Any]] = [
    {
        "id": "linkedin",
        "label": "LinkedIn Jobs",
        "domain": "linkedin.com/jobs",
        "priority": 5,
        "search_url": "https://www.linkedin.com/jobs/search/?keywords=Data%20Engineer&location=India&f_TPR=r86400&f_E=2%2C3",
    },
    {
        "id": "naukri",
        "label": "Naukri",
        "domain": "naukri.com",
        "priority": 5,
        "search_url": "https://www.naukri.com/data-engineer-jobs?k=Data%20Engineer&jobAge=1",
    },
    {
        "id": "instahyre",
        "label": "Instahyre",
        "domain": "instahyre.com",
        "priority": 5,
        "job_url_hint": "/job-",
        "search_url": "https://www.instahyre.com/data-engineer-jobs/",
    },
    {
        "id": "cutshort",
        "label": "Cutshort",
        "domain": "cutshort.io",
        "priority": 4,
        "job_url_hint": "/job/",
        "search_url": "https://cutshort.io/jobs/data-engineering-jobs",
    },
    {
        "id": "wellfound",
        "label": "Wellfound",
        "domain": "wellfound.com",
        "priority": 4,
        "job_url_hint": "/jobs/",
        "search_url": "https://wellfound.com/role/data-engineer",
    },
    {
        "id": "hirist",
        "label": "Hirist",
        "domain": "hirist.tech",
        "priority": 4,
        "job_url_hint": "/j/",
        "search_url": "https://www.hirist.tech/k/data-engineer-jobs",
    },
    {
        "id": "indeed",
        "label": "Indeed India",
        "domain": "in.indeed.com",
        "priority": 4,
        "job_url_hint": "jk=",
        "search_url": "https://in.indeed.com/jobs?q=Data+Engineer&l=India&fromage=1",
    },
    {
        "id": "foundit",
        "label": "Foundit",
        "domain": "foundit.in",
        "priority": 3,
        "job_url_hint": "/job/",
        "search_url": "https://www.foundit.in/srp/results?query=Data+Engineer&locations=India&experienceRanges=0~2&postedDays=1",
    },
    {
        "id": "weekday",
        "label": "Weekday",
        "domain": "jobs.weekday.works",
        "priority": 3,
        "job_url_hint": "/",
        "search_url": "https://jobs.weekday.works/",
    },
]

_DATA_RE = re.compile(
    r"\b(data\s+engineer|junior\s+data|associate\s+data|analytics\s+engineer|etl\s+developer|"
    r"etl\s+engineer|sql\s+developer|data\s+platform|databricks|pyspark|big\s+data|lakehouse)\b",
    re.IGNORECASE,
)

_SENIOR_RE = re.compile(
    r"\b(senior|sr\.?|staff|principal|lead\b|manager|director|architect|vp|head\s+of|iii|iv|engineer\s+[345])\b",
    re.IGNORECASE,
)

_BAD_PATH_RE = re.compile(
    r"(/blog/|/resources/|/articles/|/courses/|/salary|/interview-questions|/how-to|/roadmap|/about|/login|/signup)",
    re.IGNORECASE,
)

_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36"


def _strip_tags(raw: str) -> str:
    txt = html.unescape(raw or "")
    txt = re.sub(r"<[^>]+>", " ", txt)
    return re.sub(r"\s+", " ", txt).strip()


def _unwrap_ddg_url(href: str) -> str:
    h = html.unescape(href or "")
    if h.startswith("//"):
        h = f"https:{h}"
    parsed = urllib.parse.urlparse(h)
    qs = urllib.parse.parse_qs(parsed.query)
    if "uddg" in qs and qs["uddg"]:
        return qs["uddg"][0]
    return h


def _clean_search_title(raw_title: str, label: str) -> tuple[str, str]:
    t = _strip_tags(raw_title)
    t = re.sub(rf"\s*[-|–—]\s*{re.escape(label.split()[0])}.*$", "", t, flags=re.I).strip()
    for sep in (" | ", " – ", " — "):
        if sep in t:
            parts = [p.strip() for p in t.split(sep) if p.strip()]
            if parts and label.split()[0].lower() in parts[-1].lower():
                parts = parts[:-1]
            t = " - ".join(parts)
            break
    t = re.sub(r"\s+job$", "", t, flags=re.I).strip()
    company = ""
    title = t
    if " at " in t:
        left, right = t.rsplit(" at ", 1)
        left_clean = re.sub(r"\s+job$", "", left.strip(), flags=re.I).strip()
        if 2 <= len(right.strip()) <= 60:
            title, company = left_clean, right.strip()
    elif " - " in t:
        parts = [p.strip() for p in t.split(" - ") if p.strip()]
        if len(parts) >= 2:
            title = parts[0]
            company = parts[1] if len(parts[1]) <= 60 else ""
    return title.strip(), company.strip()


def _fetch_ddg_query(query: str, portal_lookup: list[dict[str, Any]]) -> list[dict[str, Any]]:
    url = f"https://html.duckduckgo.com/html/?q={urllib.parse.quote(query)}"
    req = urllib.request.Request(url, headers={"User-Agent": _UA})
    try:
        with urllib.request.urlopen(req, timeout=12) as resp:
            body = resp.read().decode("utf-8", errors="ignore")
    except (urllib.error.URLError, TimeoutError, ValueError):
        return []

    links = re.findall(r'class="result__a"[^>]*href="([^"]+)"[^>]*>(.*?)</a>', body)
    snippets = re.findall(r'class="result__snippet"[^>]*>(.*?)</(?:a|div)>', body, re.S)
    out: list[dict[str, Any]] = []

    for i, (raw_href, raw_title) in enumerate(links[:15]):
        real_url = _unwrap_ddg_url(raw_href)
        if _BAD_PATH_RE.search(real_url):
            continue
        low_url = real_url.lower()
        portal = next((p for p in portal_lookup if p["domain"].split("/")[0] in low_url), None)
        if not portal:
            continue
        label = portal["label"]
        title_clean, company = _clean_search_title(raw_title, label)
        if not title_clean or _SENIOR_RE.search(title_clean):
            continue
        if re.match(r"^apply to \d+", title_clean, re.I):
            continue
        snippet = _strip_tags(snippets[i]) if i < len(snippets) else ""
        if not _DATA_RE.search(f"{title_clean} {snippet}"):
            continue

        out.append({
            "title": title_clean,
            "company": company,
            "url": real_url,
            "source": label,
            "portal_id": portal["id"],
            "priority": int(portal["priority"]),
            "description": snippet or title_clean,
            "exp": "Check full JD via AI",
            "salary": "",
        })
    return out


def scrape_priority_portals(
    roles: tuple[str, ...] = ("data engineer",),
) -> tuple[list[dict[str, Any]], dict[str, int]]:
    """
    Discovers real job listings from the user's top-priority Indian/product portals:
    Instahyre, Cutshort, Wellfound, Hirist, Indeed India, Foundit, Weekday.
    Groups domains into 3 polite DuckDuckGo queries to avoid rate limits.
    """
    portals = [p for p in PRIORITY_PORTALS if p["id"] not in ("linkedin", "naukri")]
    groups = [
        ("site:instahyre.com data engineer job", [p for p in portals if p["id"] == "instahyre"]),
        ("site:cutshort.io OR site:wellfound.com OR site:hirist.tech data engineer", [p for p in portals if p["id"] in ("cutshort", "wellfound", "hirist")]),
        ("site:in.indeed.com OR site:foundit.in OR site:jobs.weekday.works data engineer", [p for p in portals if p["id"] in ("indeed", "foundit", "weekday")]),
    ]
    results: list[dict[str, Any]] = []
    seen_urls: set[str] = set()
    counts: dict[str, int] = {p["label"]: 0 for p in portals}

    for q, plookup in groups:
        batch = _fetch_ddg_query(q, plookup)
        for item in batch:
            u = (item.get("url") or "").strip()
            if not u or u in seen_urls:
                continue
            seen_urls.add(u)
            results.append(item)
            src = item.get("source") or "Other"
            counts[src] = counts.get(src, 0) + 1
        time.sleep(1.5)

    results.sort(key=lambda x: -int(x.get("priority") or 0))
    return results, counts
