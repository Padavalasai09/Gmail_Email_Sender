from __future__ import annotations

import asyncio
import hashlib
import html
import json
import os
import re
import ssl
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from pathlib import Path
from typing import Any, Awaitable, Callable, Optional

from job_matcher import (
    extract_tech_skills,
    parse_job_experience,
    title_matches_query,
)
from models import (
    FreshJobExpMode,
    FreshJobResult,
    FreshJobSourceId,
    FreshJobSourceInfo,
    FreshJobSourceStat,
    OrgSizeCategory,
)

BASE_DIR = Path(__file__).resolve().parent
ROOT_ENV_LOCAL = BASE_DIR.parent / ".env.local"
USER_AGENT = "SmartMailFreshJobs/1.0 (+local job discovery assistant)"
SSL_CONTEXT = ssl.create_default_context()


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


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _strip_html(raw: str) -> str:
    if not raw:
        return ""
    text = html.unescape(raw)
    text = re.sub(r"<(?:br|p|/p|div|/div|li|/li|h[1-6]|/h[1-6])\b[^>]*>", "\n", text, flags=re.IGNORECASE)
    text = re.sub(r"<[^>]+>", " ", text)
    text = re.sub(r"[ \t\r\f\v]+", " ", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def _extract_emails(text: str) -> list[str]:
    if not text:
        return []
    # Normalize common startup/HN obfuscations like "jane [at] acme [dot] com"
    normalized = re.sub(r"\s*(?:\[|\(|<)\s*at\s*(?:\]|\)|>)\s*", "@", text, flags=re.IGNORECASE)
    normalized = re.sub(r"\s*(?:\[|\(|<)\s*dot\s*(?:\]|\)|>)\s*", ".", normalized, flags=re.IGNORECASE)
    found: list[str] = []
    seen: set[str] = set()
    for m in re.finditer(r"\b[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}\b", normalized):
        email = m.group(0).strip().rstrip(".,;:)")
        low = email.lower()
        if low.endswith((".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp")):
            continue
        if any(x in low for x in (
            "noreply", "no-reply", "example.com", "sentry.io", "wixpress",
            "accommodations@", "accommodation@", "accessibility@", "ada@",
            "privacy@", "security@", "legal@", "dpo@", "gdpr@", "compliance@",
            "abuse@", "press@", "media@", "webmaster@", "postmaster@",
            "unsubscribe@", "candidate.support@", "helpdesk@", "support@",
        )):
            continue
        if low not in seen:
            seen.add(low)
            found.append(email)
    return found[:6]


def _extract_first_url(text: str) -> Optional[str]:
    if not text:
        return None
    for m in re.finditer(r"https?://[^\s<>\"')\]]+", text):
        url = m.group(0).rstrip(".,;:)")
        if len(url) >= 12:
            return url
    return None


def _parse_timestamp(value: Any) -> Optional[datetime]:
    if value is None or value == "":
        return None
    if isinstance(value, (int, float)):
        ts = float(value)
        if ts > 1e12:
            ts /= 1000.0
        try:
            return datetime.fromtimestamp(ts, tz=timezone.utc)
        except (OSError, OverflowError, ValueError):
            return None
    s = str(value).strip()
    if not s:
        return None
    if re.fullmatch(r"\d{10,13}", s):
        return _parse_timestamp(float(s))
    # ISO-8601
    try:
        iso = s.replace("Z", "+00:00")
        dt = datetime.fromisoformat(iso)
        return dt.replace(tzinfo=timezone.utc) if dt.tzinfo is None else dt.astimezone(timezone.utc)
    except ValueError:
        pass
    # RFC-2822 (RSS pubDate)
    try:
        dt = parsedate_to_datetime(s)
        return dt.replace(tzinfo=timezone.utc) if dt.tzinfo is None else dt.astimezone(timezone.utc)
    except (TypeError, ValueError):
        pass
    # Relative like "3 hours ago", "today", "yesterday"
    low = s.lower()
    now = _utc_now()
    if "just now" in low or "today" in low:
        return now
    m = re.search(r"(\d+)\s*(minute|min|hour|hr|day|week)", low)
    if m:
        qty = int(m.group(1))
        unit = m.group(2)
        if unit.startswith("min"):
            return now - timedelta(minutes=qty)
        if unit.startswith("h"):
            return now - timedelta(hours=qty)
        if unit.startswith("d"):
            return now - timedelta(days=qty)
        if unit.startswith("w"):
            return now - timedelta(weeks=qty)
    return None


# Known large MNCs / FAANG / IT-service giants / huge enterprises to separate from small-scale orgs.
_ENTERPRISE_PATTERNS = re.compile(
    r"\b("
    r"tcs|tata consultancy|infosys|wipro|accenture|cognizant|capgemini|hcl(?:\s+tech)?|tech mahindra|"
    r"ltimindtree|lti|mindtree|mphasis|persistent systems|hexaware|birlasoft|cyient|zensar|"
    r"amazon|aws|google|alphabet|microsoft|meta|facebook|apple|netflix|nvidia|intel|amd|qualcomm|"
    r"ibm|oracle|sap|salesforce|adobe|cisco|vmware|broadcom|dell|hp\b|hewlett packard|red hat|"
    r"deloitte|ey\b|ernst\s*&?\s*young|pwc|pricewaterhouse|kpmg|mckinsey|bcg|bain|accenture|"
    r"walmart|target|jpmorgan|jp morgan|goldman sachs|morgan stanley|barclays|hsbc|citi\b|citibank|"
    r"wells fargo|american express|amex|visa|mastercard|paypal|stripe|uber|airbnb|linkedin|"
    r"flipkart|myntra|meesho|ola\b|swiggy|zomato|paytm|phonepe|razorpay|cred\b|nykaa|byju|"
    r"reliance|jio\b|airtel|bharti|vodafone|siemens|bosch|philips|ge\b|general electric|"
    r"honeywell|lockheed|boeing|samsung|sony|lg\b|huawei|shopify|atlassian|snowflake|databricks|"
    r"servicenow|workday|intuit|autodesk|palantir|uber|doordash|spotify|tiktok|bytedance|snap\b|"
    r"samsung|sony|ericsson|nokia|publicis|genpact|concentrix|teleperformance|sutherland|dxc|"
    r"ntt data|fujitsu|cgi\b|epamt?|globant|thoughtworks|epam|nagarro|optum|unitedhealth|anthem|"
    r"anthem|cvs\b|pfizer|johnson\s*&\s*johnson|abbott|novartis|roche|astra\s*zeneca"
    r")\b",
    re.IGNORECASE,
)

_SMALL_SCALE_TEXT_SIGNALS = re.compile(
    r"\b("
    r"startup|early[- ]stage|seed[- ]stage|pre[- ]seed|series\s+[ab]\b|series\s+a|yc\b|y\s+combinator|"
    r"founding\s+engineer|founding\s+team|small\s+team|lean\s+team|tight[- ]knit|"
    r"bootstrapped|profitable\s+startup|boutique|stealth\s+startup|"
    r"team\s+of\s+(?:[2-9]|[1-9]\d|1[0-4]\d)\b|"
    r"(?:[2-9]|[1-9]\d|1[0-4]\d)\s*(?:\+?\s*)?(?:employees|people|team\s+members|engineers)|"
    r"fast[- ]growing\s+startup|growing\s+startup|0\s+to\s+1"
    r")\b",
    re.IGNORECASE,
)

_MID_SIZE_TEXT_SIGNALS = re.compile(
    r"\b(series\s+[c-f]\b|publicly\s+traded|fortune\s+500|nasdaq:|nyse:|multinational|global\s+leader|thousands\s+of\s+employees)\b",
    re.IGNORECASE,
)


def classify_org_size(
    company: str,
    description: str,
    source: FreshJobSourceId,
    company_type: str = "",
) -> tuple[OrgSizeCategory, str]:
    comp_low = (company or "").strip().lower()
    if comp_low and _ENTERPRISE_PATTERNS.search(comp_low):
        return "enterprise", "Recognized large enterprise / MNC"

    combined = f"{company} {company_type} {description[:2500]}"
    if _MID_SIZE_TEXT_SIGNALS.search(combined):
        return "mid-size", "Mentions late-stage / public / large scale"

    # Explicit employee count detection
    emp_match = re.search(
        r"\b(\d{1,3}(?:,\d{3})?)\s*(?:-|to|\+)?\s*(?:(\d{1,3}(?:,\d{3})?)\s+)?(?:employees|team\s+members|people)\b",
        combined,
        re.IGNORECASE,
    )
    if emp_match:
        low_num = int(emp_match.group(1).replace(",", ""))
        high_num = int(emp_match.group(2).replace(",", "")) if emp_match.group(2) else low_num
        max_emp = max(low_num, high_num)
        if max_emp <= 100:
            return "small-scale", f"Small team (~{emp_match.group(0).strip()})"
        if max_emp <= 350:
            return "startup", f"Growing org (~{emp_match.group(0).strip()})"
        if max_emp <= 2000:
            return "mid-size", f"Mid-size org (~{emp_match.group(0).strip()})"
        return "enterprise", f"Large org (~{emp_match.group(0).strip()})"

    if _SMALL_SCALE_TEXT_SIGNALS.search(combined):
        return "startup", "Startup / small-team signal in listing"

    if source in ("startup_ats", "hn_search", "hackernews", "remotive", "remoteok", "himalayas", "weworkremotely", "workingnomads", "jobicy", "arbeitnow"):
        return "small-scale", f"Startup-focused source ({source})"

    return "unknown", "Company size not specified"


_INDIA_LOCATIONS = re.compile(
    r"\b(india|bengaluru|bangalore|hyderabad|pune|mumbai|chennai|delhi|ncr|noida|gurgaon|gurugram|"
    r"kolkata|ahmedabad|jaipur|kochi|cochin|trivandrum|thiruvananthapuram|indore|chandigarh|"
    r"coimbatore|nagpur|bhubaneswar|visakhapatnam|vizag|mysore|mysuru|surat|vadodara|lucknow)\b",
    re.IGNORECASE,
)

_GLOBAL_REMOTE_LOCATIONS = re.compile(
    r"\b(remote|homeoffice|home\s*office|wfh|work\s+from\s+home|work\s+from\s+anywhere|"
    r"telecommute|virtual|worldwide|anywhere|global|all\s+countries|apac|asia|distributed|international)\b",
    re.IGNORECASE,
)


def _location_matches(job_location: str, workplace_type: str, target_location: str, include_remote_global: bool) -> bool:
    raw_target = (target_location or "").strip().lower()
    targets = [t.strip() for t in raw_target.split(",") if t.strip()]
    if not targets or any(t in ("any", "all", "worldwide", "global") for t in targets):
        return True
    loc_text = f"{job_location or ''} {workplace_type or ''}".strip()
    if not loc_text:
        return include_remote_global
    loc_low = loc_text.lower()
    is_remote = (workplace_type or "").strip().lower() == "remote" or bool(_GLOBAL_REMOTE_LOCATIONS.search(loc_low))

    if include_remote_global and is_remote:
        return True
    for t in targets:
        if t in loc_low:
            return True
        if t == "india" and _INDIA_LOCATIONS.search(loc_low):
            return True
        if t == "remote" and is_remote:
            return True
    return False


def _evaluate_experience(
    parsed_exp: dict[str, Any],
    min_exp: float,
    max_exp: float,
    exp_mode: FreshJobExpMode,
) -> tuple[bool, str]:
    job_min: Optional[float] = parsed_exp.get("min_years")
    job_max: Optional[float] = parsed_exp.get("max_years")

    if job_min is None:
        if exp_mode == "include-unspecified":
            return True, "unspecified"
        return False, "unspecified"

    if exp_mode == "strict":
        # Exact match: job's lower bound >= min_exp AND upper bound <= max_exp.
        # For open-ended "X+ years" (job_max is None), require min_exp <= X <= max_exp.
        if job_max is not None:
            if job_min >= min_exp and job_max <= max_exp:
                return True, "exact"
            return False, "outside"
        if min_exp <= job_min <= max_exp:
            return True, "exact"
        return False, "outside"

    # overlap / include-unspecified: accept if ranges intersect cleanly.
    if job_max is not None:
        if job_min >= min_exp and job_max <= max_exp:
            return True, "exact"
        if job_min <= max_exp and job_max >= min_exp:
            return True, "overlap"
        return False, "outside"
    if job_min <= max_exp:
        return True, "exact" if job_min >= min_exp else "overlap"
    return False, "outside"


def _http_get_text(url: str, headers: Optional[dict[str, str]] = None, timeout: int = 18) -> str:
    req = urllib.request.Request(
        url,
        headers={"User-Agent": USER_AGENT, "Accept": "application/json,application/xml,text/xml,*/*", **(headers or {})},
    )
    with urllib.request.urlopen(req, timeout=timeout, context=SSL_CONTEXT) as resp:
        return resp.read().decode("utf-8", errors="replace")


def _http_post_json(url: str, body: dict[str, Any], headers: Optional[dict[str, str]] = None, timeout: int = 18) -> Any:
    data = json.dumps(body).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=data,
        method="POST",
        headers={"User-Agent": USER_AGENT, "Content-Type": "application/json", "Accept": "application/json", **(headers or {})},
    )
    with urllib.request.urlopen(req, timeout=timeout, context=SSL_CONTEXT) as resp:
        return json.loads(resp.read().decode("utf-8", errors="replace"))


def _make_job_key(source: str, apply_url: str, title: str, company: str) -> str:
    raw = f"{source}|{(apply_url or '').strip().lower()}|{(title or '').strip().lower()}|{(company or '').strip().lower()}"
    return hashlib.sha1(raw.encode("utf-8", errors="ignore")).hexdigest()[:24]


SOURCE_CATALOG: list[tuple[FreshJobSourceId, str, str, bool, str]] = [
    ("startup_ats", "Startup ATS Boards (30+)", "public", True, "Direct official Ashby, Lever & Greenhouse boards for India, Data & AI startups."),
    ("hn_search", "HN Hiring Search", "public", True, "Live Algolia search across Hacker News stories & comments for direct founder emails."),
    ("hackernews", "HN Who is Hiring", "public", True, "Ask HN: Who is hiring? thread posts with direct founder/hiring emails."),
    ("remotive", "Remotive", "public", True, "Role-targeted public feed of remote startups & small tech teams."),
    ("remoteok", "Remote OK", "public", True, "Live remote & startup tech jobs with direct apply links."),
    ("himalayas", "Himalayas", "public", True, "Role-targeted search + fresh feed of startup-friendly remote companies."),
    ("arbeitnow", "Arbeitnow", "public", True, "Scaled 5-page feed of startup & remote tech roles with unix timestamps."),
    ("jobicy", "Jobicy", "public", True, "Curated remote tech startup postings."),
    ("weworkremotely", "We Work Remotely", "public", True, "RSS feeds for data, backend, full-stack & remote-first companies."),
    ("workingnomads", "Working Nomads", "public", True, "Remote startup & boutique tech roles."),
    ("jsearch", "JSearch (Google Jobs)", "api_key", False, "Aggregates LinkedIn, Indeed, Naukri, Wellfound, Cutshort & company portals."),
    ("adzuna", "Adzuna India", "api_key", False, "Multi-query scaled Indian listings including regional & small/mid employers."),
    ("jooble", "Jooble India", "api_key", False, "Multi-query scaled Indian regional & startup listings."),
]


def _is_source_configured(source_id: FreshJobSourceId) -> bool:
    if source_id == "jsearch":
        return bool(_read_env_value("RAPIDAPI_KEY"))
    if source_id == "adzuna":
        return bool(_read_env_value("ADZUNA_APP_ID") and _read_env_value("ADZUNA_APP_KEY"))
    if source_id == "jooble":
        return bool(_read_env_value("JOOBLE_API_KEY"))
    return True


def list_fresh_job_sources() -> list[FreshJobSourceInfo]:
    out: list[FreshJobSourceInfo] = []
    for sid, label, kind, small_focus, desc in SOURCE_CATALOG:
        out.append(
            FreshJobSourceInfo(
                id=sid,
                label=label,
                kind=kind,  # type: ignore[arg-type]
                configured=_is_source_configured(sid),
                small_org_focus=small_focus,
                description=desc,
            )
        )
    return out


# ---------------------------------------------------------------------------
# Individual source fetchers -> list of raw normalized dicts
# ---------------------------------------------------------------------------

def _fetch_remoteok(role: str, hours: int, location: str) -> list[dict[str, Any]]:
    payload = json.loads(_http_get_text("https://remoteok.com/api"))
    if not isinstance(payload, list):
        return []
    out: list[dict[str, Any]] = []
    for row in payload:
        if not isinstance(row, dict) or not row.get("position"):
            continue
        desc = _strip_html(str(row.get("description") or ""))
        tags = " ".join(str(t) for t in (row.get("tags") or []) if isinstance(t, str))
        salary = ""
        if row.get("salary_min") or row.get("salary_max"):
            salary = f"${row.get('salary_min') or '?'} - ${row.get('salary_max') or '?'}"
        out.append({
            "title": str(row.get("position") or "").strip(),
            "company": str(row.get("company") or "Unknown").strip(),
            "location": str(row.get("location") or "Remote").strip() or "Remote",
            "workplace_type": "Remote",
            "description": f"{tags}\n{desc}".strip(),
            "posted_at": _parse_timestamp(row.get("date") or row.get("epoch")),
            "apply_url": str(row.get("apply_url") or row.get("url") or "").strip(),
            "original_url": str(row.get("url") or "").strip(),
            "salary": salary,
        })
    return out


def _fetch_himalayas(role: str, hours: int, location: str) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    seen_urls: set[str] = set()

    def _append_rows(jobs: list[Any]) -> None:
        for row in jobs:
            if not isinstance(row, dict):
                continue
            apply_url = str(row.get("applicationLink") or row.get("guid") or "").strip()
            if not apply_url or apply_url in seen_urls:
                continue
            seen_urls.add(apply_url)
            locs = row.get("locationRestrictions") or []
            loc_str = ", ".join(str(x) for x in locs[:6] if isinstance(x, str)) if isinstance(locs, list) and locs else "Worldwide"
            seniority = row.get("seniority")
            sen_str = " ".join(seniority) if isinstance(seniority, list) else str(seniority or "")
            desc = _strip_html(str(row.get("description") or row.get("excerpt") or ""))
            salary = ""
            if row.get("minSalary") or row.get("maxSalary"):
                cur = row.get("currency") or ""
                salary = f"{cur} {row.get('minSalary') or '?'} - {row.get('maxSalary') or '?'}".strip()
            out.append({
                "title": str(row.get("title") or "").strip(),
                "company": str(row.get("companyName") or "Unknown").strip(),
                "location": loc_str,
                "workplace_type": "Remote",
                "description": f"{sen_str}\n{desc}".strip(),
                "posted_at": _parse_timestamp(row.get("pubDate")),
                "apply_url": apply_url,
                "original_url": str(row.get("guid") or apply_url).strip(),
                "salary": salary,
            })

    # 1. Role-targeted Himalayas search API (high recall for exact role!).
    try:
        q = urllib.parse.quote_plus(role.strip())
        search_payload = json.loads(_http_get_text(f"https://himalayas.app/jobs/api/search?q={q}&limit=50"))
        if isinstance(search_payload, dict) and isinstance(search_payload.get("jobs"), list):
            _append_rows(search_payload["jobs"])
    except Exception:
        pass

    # 2. General newest feed (4 pages x 50).
    offset = 0
    for _ in range(4):
        try:
            url = f"https://himalayas.app/jobs/api?limit=50&offset={offset}"
            payload = json.loads(_http_get_text(url))
            jobs = payload.get("jobs") if isinstance(payload, dict) else None
            if not isinstance(jobs, list) or not jobs:
                break
            _append_rows(jobs)
        except Exception:
            break
        offset += 50
    return out


def _fetch_arbeitnow(role: str, hours: int, location: str) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for page in range(1, 6):
        try:
            payload = json.loads(_http_get_text(f"https://www.arbeitnow.com/api/job-board-api?page={page}"))
        except Exception:
            break
        data = payload.get("data") if isinstance(payload, dict) else None
        if not isinstance(data, list) or not data:
            break
        for row in data:
            if not isinstance(row, dict):
                continue
            is_remote = bool(row.get("remote"))
            loc = str(row.get("location") or "").strip()
            if is_remote and "remote" not in loc.lower():
                loc = f"{loc} (Remote)".strip()
            out.append({
                "title": str(row.get("title") or "").strip(),
                "company": str(row.get("company_name") or "Unknown").strip(),
                "location": loc or ("Remote" if is_remote else ""),
                "workplace_type": "Remote" if is_remote else "On-site",
                "description": _strip_html(str(row.get("description") or "")),
                "posted_at": _parse_timestamp(row.get("created_at")),
                "apply_url": str(row.get("url") or "").strip(),
                "original_url": str(row.get("url") or "").strip(),
                "salary": "",
            })
    return out


def _fetch_jobicy(role: str, hours: int, location: str) -> list[dict[str, Any]]:
    payload = json.loads(_http_get_text("https://jobicy.com/api/v2/remote-jobs?count=100"))
    jobs = payload.get("jobs") if isinstance(payload, dict) else None
    if not isinstance(jobs, list):
        return []
    out: list[dict[str, Any]] = []
    for row in jobs:
        if not isinstance(row, dict):
            continue
        desc = _strip_html(str(row.get("jobDescription") or row.get("jobExcerpt") or ""))
        level = str(row.get("jobLevel") or "")
        salary = ""
        if row.get("salaryMin") or row.get("salaryMax"):
            cur = row.get("salaryCurrency") or ""
            salary = f"{cur} {row.get('salaryMin') or '?'} - {row.get('salaryMax') or '?'}".strip()
        out.append({
            "title": str(row.get("jobTitle") or "").strip(),
            "company": str(row.get("companyName") or "Unknown").strip(),
            "location": str(row.get("jobGeo") or "Remote").strip() or "Remote",
            "workplace_type": "Remote",
            "description": f"{level}\n{desc}".strip(),
            "posted_at": _parse_timestamp(row.get("pubDate")),
            "apply_url": str(row.get("url") or "").strip(),
            "original_url": str(row.get("url") or "").strip(),
            "salary": salary,
        })
    return out


def _fetch_weworkremotely(role: str, hours: int, location: str) -> list[dict[str, Any]]:
    feeds = [
        "https://weworkremotely.com/remote-jobs.rss",
        "https://weworkremotely.com/categories/remote-back-end-programming-jobs.rss",
        "https://weworkremotely.com/categories/remote-full-stack-programming-jobs.rss",
        "https://weworkremotely.com/categories/remote-devops-sysadmin-jobs.rss",
        "https://weworkremotely.com/categories/remote-programming-jobs.rss",
    ]
    out: list[dict[str, Any]] = []
    seen_links: set[str] = set()
    for feed_url in feeds:
        try:
            xml_text = _http_get_text(feed_url, timeout=15)
            root = ET.fromstring(xml_text)
        except Exception:
            continue
        for item in root.findall(".//item"):
            link = (item.findtext("link") or item.findtext("guid") or "").strip()
            if not link or link in seen_links:
                continue
            seen_links.add(link)
            raw_title = (item.findtext("title") or "").strip()
            company = "Unknown"
            title = raw_title
            if ": " in raw_title:
                company, title = raw_title.split(": ", 1)
            region = (item.findtext("region") or "Remote / Worldwide").strip()
            skills_tag = (item.findtext("skills") or "").strip()
            desc = _strip_html(item.findtext("description") or "")
            out.append({
                "title": title.strip(),
                "company": company.strip() or "Unknown",
                "location": region,
                "workplace_type": "Remote",
                "description": f"{skills_tag}\n{desc}".strip(),
                "posted_at": _parse_timestamp(item.findtext("pubDate")),
                "apply_url": link,
                "original_url": link,
                "salary": "",
            })
    return out


def _fetch_workingnomads(role: str, hours: int, location: str) -> list[dict[str, Any]]:
    payload = json.loads(_http_get_text("https://www.workingnomads.com/api/exposed_jobs/"))
    if not isinstance(payload, list):
        return []
    out: list[dict[str, Any]] = []
    for row in payload:
        if not isinstance(row, dict):
            continue
        tags = str(row.get("tags") or "")
        desc = _strip_html(str(row.get("description") or ""))
        out.append({
            "title": str(row.get("title") or "").strip(),
            "company": str(row.get("company_name") or "Unknown").strip(),
            "location": str(row.get("location") or "Remote").strip() or "Remote",
            "workplace_type": "Remote",
            "description": f"{tags}\n{desc}".strip(),
            "posted_at": _parse_timestamp(row.get("pub_date")),
            "apply_url": str(row.get("url") or "").strip(),
            "original_url": str(row.get("url") or "").strip(),
            "salary": "",
        })
    return out


def _fetch_hackernews(role: str, hours: int, location: str) -> list[dict[str, Any]]:
    # Find latest "Ask HN: Who is hiring?" story IDs via Algolia.
    search_url = "https://hn.algolia.com/api/v1/search_by_date?query=%22Who%20is%20hiring%22&tags=ask_hn&hitsPerPage=3"
    story_data = json.loads(_http_get_text(search_url))
    hits = story_data.get("hits") if isinstance(story_data, dict) else []
    story_ids = [str(h.get("objectID")) for h in hits if isinstance(h, dict) and h.get("objectID") and "who is hiring" in str(h.get("title", "")).lower()]
    if not story_ids:
        return []

    cutoff_ts = int((_utc_now() - timedelta(hours=max(hours, 24))).timestamp())
    out: list[dict[str, Any]] = []
    for story_id in story_ids[:2]:
        comments_url = (
            f"https://hn.algolia.com/api/v1/search_by_date"
            f"?tags=comment,story_{story_id}&numericFilters=created_at_i>={cutoff_ts}&hitsPerPage=100"
        )
        cdata = json.loads(_http_get_text(comments_url))
        for hit in (cdata.get("hits") or []):
            if not isinstance(hit, dict):
                continue
            raw_html = str(hit.get("comment_text") or "")
            plain = _strip_html(raw_html)
            if not plain or len(plain) < 40:
                continue
            # First line on HN is usually "Company | Role | Location | Remote | Salary"
            first_line = plain.splitlines()[0].strip()
            parts = [p.strip() for p in first_line.split("|") if p.strip()]
            company = parts[0][:80] if parts else "HN Startup"
            title = parts[1][:140] if len(parts) >= 2 else first_line[:140]
            loc = parts[2][:100] if len(parts) >= 3 else ("Remote" if "remote" in plain.lower() else "")
            workplace = "Remote" if "remote" in first_line.lower() else ("Hybrid" if "hybrid" in first_line.lower() else "Unknown")
            hn_url = f"https://news.ycombinator.com/item?id={hit.get('objectID')}"
            first_link = _extract_first_url(plain)
            emails = _extract_emails(plain)
            out.append({
                "title": title,
                "company": company,
                "location": loc,
                "workplace_type": workplace,
                "description": plain,
                "posted_at": _parse_timestamp(hit.get("created_at_i") or hit.get("created_at")),
                "apply_url": first_link or hn_url,
                "original_url": hn_url,
                "emails": emails,
                "salary": "",
                "company_type": "startup",
            })
    return out


def _fetch_jsearch(role: str, hours: int, location: str) -> list[dict[str, Any]]:
    api_key = _read_env_value("RAPIDAPI_KEY")
    if not api_key:
        return []
    date_posted = "today" if hours <= 24 else ("3days" if hours <= 72 else "week")
    loc_q = location.strip() if location.strip() else "India"
    query_str = f"{role} in {loc_q}"
    params = urllib.parse.urlencode({
        "query": query_str,
        "page": "1",
        "num_pages": "2",
        "date_posted": date_posted,
        "country": "IN" if "india" in loc_q.lower() else "US",
        "language": "en",
    })
    url = f"https://jsearch.p.rapidapi.com/search?{params}"
    payload = json.loads(_http_get_text(url, headers={
        "x-rapidapi-key": api_key,
        "x-rapidapi-host": "jsearch.p.rapidapi.com",
    }, timeout=22))
    rows = payload.get("data") if isinstance(payload, dict) else []
    if not isinstance(rows, list):
        return []
    out: list[dict[str, Any]] = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        loc = ", ".join(str(x).strip() for x in [row.get("job_city"), row.get("job_state"), row.get("job_country")] if x)
        is_remote = row.get("job_is_remote") is True
        salary = ""
        if row.get("job_min_salary") or row.get("job_max_salary"):
            cur = row.get("job_salary_currency") or ""
            salary = f"{cur} {row.get('job_min_salary') or '?'} - {row.get('job_max_salary') or '?'}".strip()
        exp_req = row.get("job_required_experience") or {}
        exp_hint = ""
        if isinstance(exp_req, dict) and exp_req.get("required_experience_in_months"):
            yrs = round(float(exp_req["required_experience_in_months"]) / 12.0, 1)
            exp_hint = f"\nRequired experience: {yrs} years of experience."
        out.append({
            "title": str(row.get("job_title") or "").strip(),
            "company": str(row.get("employer_name") or "Unknown").strip(),
            "company_type": str(row.get("employer_company_type") or "").strip(),
            "location": loc or ("Remote" if is_remote else ""),
            "workplace_type": "Remote" if is_remote else "On-site",
            "description": f"{_strip_html(str(row.get('job_description') or ''))}{exp_hint}",
            "posted_at": _parse_timestamp(row.get("job_posted_at_datetime_utc") or row.get("job_posted_at_timestamp")),
            "apply_url": str(row.get("job_apply_link") or row.get("job_google_link") or "").strip(),
            "original_url": str(row.get("job_google_link") or row.get("job_apply_link") or "").strip(),
            "salary": salary,
        })
    return out


def _fetch_adzuna(role: str, hours: int, location: str) -> list[dict[str, Any]]:
    app_id = _read_env_value("ADZUNA_APP_ID")
    app_key = _read_env_value("ADZUNA_APP_KEY")
    if not app_id or not app_key:
        return []
    max_days = max(1, (hours + 23) // 24)
    loc_val = location.split(",")[0].strip() if location.strip() else "India"
    queries = [role.strip(), f"Junior {role.strip()}", f"{role.strip()} remote"]
    out: list[dict[str, Any]] = []
    seen_urls: set[str] = set()
    for q in queries:
        for page in (1, 2):
            params = urllib.parse.urlencode({
                "app_id": app_id,
                "app_key": app_key,
                "results_per_page": "50",
                "what": q,
                "where": loc_val,
                "max_days_old": str(max_days),
                "sort_by": "date",
                "content-type": "application/json",
            })
            url = f"https://api.adzuna.com/v1/api/jobs/in/search/{page}?{params}"
            try:
                payload = json.loads(_http_get_text(url, timeout=18))
            except Exception:
                continue
            rows = payload.get("results") if isinstance(payload, dict) else []
            if not isinstance(rows, list) or not rows:
                break
            for row in rows:
                if not isinstance(row, dict):
                    continue
                apply_url = str(row.get("redirect_url") or "").strip()
                if not apply_url or apply_url in seen_urls:
                    continue
                seen_urls.add(apply_url)
                loc = row.get("location") or {}
                comp = row.get("company") or {}
                salary = ""
                if row.get("salary_min") or row.get("salary_max"):
                    salary = f"₹{row.get('salary_min') or '?'} - ₹{row.get('salary_max') or '?'}"
                desc = _strip_html(str(row.get("description") or ""))
                out.append({
                    "title": str(row.get("title") or "").strip(),
                    "company": str(comp.get("display_name") if isinstance(comp, dict) else "Unknown").strip() or "Unknown",
                    "location": str(loc.get("display_name") if isinstance(loc, dict) else "").strip(),
                    "workplace_type": "Remote" if "remote" in f"{row.get('title','')} {desc}".lower() else "Unknown",
                    "description": desc,
                    "posted_at": _parse_timestamp(row.get("created")),
                    "apply_url": apply_url,
                    "original_url": apply_url,
                    "salary": salary,
                })
    return out


def _fetch_jooble(role: str, hours: int, location: str) -> list[dict[str, Any]]:
    api_key = _read_env_value("JOOBLE_API_KEY")
    if not api_key:
        return []
    url = f"https://jooble.org/api/{urllib.parse.quote(api_key, safe='')}"
    loc_val = location.split(",")[0].strip() if location.strip() else "India"
    queries = [role.strip(), f"Junior {role.strip()}", f"{role.strip()} remote"]
    out: list[dict[str, Any]] = []
    seen_urls: set[str] = set()
    for q in queries:
        for page in ("1", "2"):
            try:
                payload = _http_post_json(url, {
                    "keywords": q,
                    "location": loc_val,
                    "page": page,
                    "ResultOnPage": "50",
                }, timeout=18)
            except Exception:
                continue
            rows = payload.get("jobs") if isinstance(payload, dict) else []
            if not isinstance(rows, list) or not rows:
                break
            for row in rows:
                if not isinstance(row, dict):
                    continue
                apply_url = str(row.get("link") or "").strip()
                if not apply_url or apply_url in seen_urls:
                    continue
                seen_urls.add(apply_url)
                loc_str = str(row.get("location") or "").strip()
                snippet = _strip_html(str(row.get("snippet") or ""))
                out.append({
                    "title": str(row.get("title") or "").strip(),
                    "company": str(row.get("company") or "Unknown").strip() or "Unknown",
                    "location": loc_str,
                    "workplace_type": "Remote" if "remote" in f"{loc_str} {row.get('title','')} {snippet}".lower() else "Unknown",
                    "description": snippet,
                    "posted_at": _parse_timestamp(row.get("updated")),
                    "apply_url": apply_url,
                    "original_url": apply_url,
                    "salary": str(row.get("salary") or "").strip(),
                })
    return out


_STARTUP_ATS_BOARDS: list[tuple[str, str, str]] = [
    # India & global small-scale / data / AI startups (verified live HTTP 200)
    ("lever", "hevodata", "Hevo Data"),
    ("ashby", "atlan", "Atlan"),
    ("ashby", "sarvam", "Sarvam AI"),
    ("ashby", "composio", "Composio"),
    ("lever", "fampay", "FamPay"),
    ("lever", "pocketfm", "Pocket FM"),
    ("gh", "groww", "Groww"),
    ("lever", "cred", "CRED"),
    ("lever", "meesho", "Meesho"),
    ("gh", "inmobi", "InMobi"),
    ("gh", "razorpaysoftwareprivatelimited", "Razorpay"),
    ("lever", "paytm", "Paytm"),
    ("ashby", "motherduck", "MotherDuck"),
    ("ashby", "airbyte", "Airbyte"),
    ("ashby", "posthog", "PostHog"),
    ("ashby", "resend", "Resend"),
    ("ashby", "railway", "Railway"),
    ("ashby", "neon", "Neon"),
    ("ashby", "llamaindex", "LlamaIndex"),
    ("ashby", "langchain", "LangChain"),
    ("ashby", "linear", "Linear"),
    ("ashby", "supabase", "Supabase"),
    ("ashby", "modal", "Modal"),
    ("ashby", "clickhouse", "ClickHouse"),
    ("ashby", "elevenlabs", "ElevenLabs"),
    ("ashby", "perplexity", "Perplexity"),
    ("ashby", "cohere", "Cohere"),
    ("gh", "fivetran", "Fivetran"),
    ("gh", "starburst", "Starburst"),
    ("gh", "cockroachlabs", "Cockroach Labs"),
    ("gh", "planetscale", "PlanetScale"),
    ("gh", "chainguard", "Chainguard"),
]


def _fetch_one_ats_board(board: tuple[str, str, str]) -> list[dict[str, Any]]:
    kind, slug, company_label = board
    out: list[dict[str, Any]] = []
    try:
        if kind == "ashby":
            data = json.loads(_http_get_text(f"https://api.ashbyhq.com/posting-api/job-board/{slug}", timeout=10))
            for row in (data.get("jobs") or []):
                if not isinstance(row, dict):
                    continue
                is_remote = bool(row.get("isRemote")) or "remote" in str(row.get("workplaceType") or "").lower()
                loc = str(row.get("location") or "").strip()
                desc = _strip_html(str(row.get("descriptionPlain") or row.get("descriptionHtml") or ""))
                out.append({
                    "title": str(row.get("title") or "").strip(),
                    "company": company_label,
                    "location": loc or ("Remote" if is_remote else ""),
                    "workplace_type": "Remote" if is_remote else (str(row.get("workplaceType") or "Unknown")),
                    "description": desc,
                    "posted_at": _parse_timestamp(row.get("publishedAt") or row.get("updatedAt")),
                    "apply_url": str(row.get("jobUrl") or row.get("applyUrl") or "").strip(),
                    "original_url": str(row.get("jobUrl") or "").strip(),
                    "salary": "",
                    "company_type": "startup",
                })
        elif kind == "lever":
            rows = json.loads(_http_get_text(f"https://api.lever.co/v0/postings/{slug}?mode=json", timeout=10))
            if not isinstance(rows, list):
                return []
            for row in rows:
                if not isinstance(row, dict):
                    continue
                cats = row.get("categories") or {}
                loc = str(cats.get("location") or "") if isinstance(cats, dict) else ""
                wp = str(row.get("workplaceType") or "")
                is_remote = "remote" in f"{loc} {wp}".lower()
                desc = _strip_html(str(row.get("descriptionPlain") or row.get("description") or ""))
                out.append({
                    "title": str(row.get("text") or "").strip(),
                    "company": company_label,
                    "location": loc or ("Remote" if is_remote else ""),
                    "workplace_type": "Remote" if is_remote else (wp.title() if wp else "Unknown"),
                    "description": desc,
                    "posted_at": _parse_timestamp(row.get("createdAt")),
                    "apply_url": str(row.get("applyUrl") or row.get("hostedUrl") or "").strip(),
                    "original_url": str(row.get("hostedUrl") or "").strip(),
                    "salary": "",
                    "company_type": "startup",
                })
        elif kind == "gh":
            data = json.loads(_http_get_text(f"https://boards-api.greenhouse.io/v1/boards/{slug}/jobs?content=true", timeout=12))
            for row in (data.get("jobs") or []):
                if not isinstance(row, dict):
                    continue
                loc_obj = row.get("location") or {}
                loc = str(loc_obj.get("name") or "") if isinstance(loc_obj, dict) else ""
                is_remote = "remote" in loc.lower()
                desc = _strip_html(str(row.get("content") or ""))
                out.append({
                    "title": str(row.get("title") or "").strip(),
                    "company": company_label,
                    "location": loc or ("Remote" if is_remote else ""),
                    "workplace_type": "Remote" if is_remote else "Unknown",
                    "description": desc,
                    "posted_at": _parse_timestamp(row.get("updated_at") or row.get("first_published")),
                    "apply_url": str(row.get("absolute_url") or "").strip(),
                    "original_url": str(row.get("absolute_url") or "").strip(),
                    "salary": "",
                    "company_type": "startup",
                })
    except Exception:
        return []
    return out


def _fetch_startup_ats(role: str, hours: int, location: str) -> list[dict[str, Any]]:
    from concurrent.futures import ThreadPoolExecutor
    out: list[dict[str, Any]] = []
    with ThreadPoolExecutor(max_workers=10) as pool:
        for chunk in pool.map(_fetch_one_ats_board, _STARTUP_ATS_BOARDS):
            out.extend(chunk)
    return out


def _fetch_remotive(role: str, hours: int, location: str) -> list[dict[str, Any]]:
    q = urllib.parse.quote_plus(role.strip())
    payload = json.loads(_http_get_text(f"https://remotive.com/api/remote-jobs?search={q}", timeout=16))
    rows = payload.get("jobs") if isinstance(payload, dict) else []
    if not isinstance(rows, list):
        return []
    out: list[dict[str, Any]] = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        desc = _strip_html(str(row.get("description") or ""))
        out.append({
            "title": str(row.get("title") or "").strip(),
            "company": str(row.get("company_name") or "Unknown").strip(),
            "location": str(row.get("candidate_required_location") or "Worldwide").strip(),
            "workplace_type": "Remote",
            "description": desc,
            "posted_at": _parse_timestamp(row.get("publication_date")),
            "apply_url": str(row.get("url") or "").strip(),
            "original_url": str(row.get("url") or "").strip(),
            "salary": str(row.get("salary") or "").strip(),
            "company_type": "startup",
        })
    return out


def _fetch_hn_search(role: str, hours: int, location: str) -> list[dict[str, Any]]:
    cutoff_ts = int((_utc_now() - timedelta(hours=max(hours, 24))).timestamp())
    q = urllib.parse.quote_plus(f"{role.strip()} hiring")
    url = (
        f"https://hn.algolia.com/api/v1/search_by_date"
        f"?query={q}&tags=(story,comment)&numericFilters=created_at_i>={cutoff_ts}&hitsPerPage=60"
    )
    payload = json.loads(_http_get_text(url, timeout=16))
    hits = payload.get("hits") if isinstance(payload, dict) else []
    if not isinstance(hits, list):
        return []
    out: list[dict[str, Any]] = []
    for hit in hits:
        if not isinstance(hit, dict):
            continue
        raw_text = str(hit.get("comment_text") or hit.get("story_text") or "")
        plain = _strip_html(raw_text)
        story_title = str(hit.get("title") or hit.get("story_title") or "").strip()
        if not plain and not story_title:
            continue
        first_line = plain.splitlines()[0].strip() if plain else story_title
        parts = [p.strip() for p in first_line.split("|") if p.strip()]
        company = parts[0][:80] if len(parts) >= 2 else "HN Startup"
        title = parts[1][:140] if len(parts) >= 2 else (story_title[:140] or first_line[:140])
        loc = parts[2][:100] if len(parts) >= 3 else ("Remote" if "remote" in f"{first_line} {plain}".lower() else "")
        workplace = "Remote" if "remote" in f"{first_line} {plain}".lower() else "Unknown"
        hn_url = f"https://news.ycombinator.com/item?id={hit.get('objectID')}"
        first_link = _extract_first_url(plain) or str(hit.get("url") or "").strip()
        emails = _extract_emails(plain)
        out.append({
            "title": title,
            "company": company,
            "location": loc,
            "workplace_type": workplace,
            "description": plain or story_title,
            "posted_at": _parse_timestamp(hit.get("created_at_i") or hit.get("created_at")),
            "apply_url": first_link or hn_url,
            "original_url": hn_url,
            "emails": emails,
            "salary": "",
            "company_type": "startup",
        })
    return out


_SOURCE_FETCHERS: dict[FreshJobSourceId, Callable[[str, int, str], list[dict[str, Any]]]] = {
    "startup_ats": _fetch_startup_ats,
    "hn_search": _fetch_hn_search,
    "hackernews": _fetch_hackernews,
    "remotive": _fetch_remotive,
    "remoteok": _fetch_remoteok,
    "himalayas": _fetch_himalayas,
    "arbeitnow": _fetch_arbeitnow,
    "jobicy": _fetch_jobicy,
    "weworkremotely": _fetch_weworkremotely,
    "workingnomads": _fetch_workingnomads,
    "jsearch": _fetch_jsearch,
    "adzuna": _fetch_adzuna,
    "jooble": _fetch_jooble,
}

_SOURCE_LABELS: dict[FreshJobSourceId, str] = {s[0]: s[1] for s in SOURCE_CATALOG}


async def run_fresh_jobs_scan(
    *,
    role: str,
    min_experience: float,
    max_experience: float,
    hours: int,
    location: str,
    include_remote_global: bool,
    strict_title_match: bool,
    exp_mode: FreshJobExpMode,
    small_orgs_only: bool,
    sources: list[FreshJobSourceId],
    skills: list[str],
    stop_event: asyncio.Event,
    on_log: Callable[[str, str], Awaitable[None]],
    on_source_stat: Callable[[FreshJobSourceStat], Awaitable[None]],
    on_result: Callable[[FreshJobResult], Awaitable[None]],
) -> dict[str, Any]:
    now = _utc_now()
    selected: list[FreshJobSourceId] = sources if sources else [s[0] for s in SOURCE_CATALOG]
    seen_keys: set[str] = set()
    seen_apply_urls: set[str] = set()
    stats: dict[FreshJobSourceId, FreshJobSourceStat] = {}
    matched_results: list[FreshJobResult] = []
    profile_skills_lower = {s.strip().lower() for s in skills if s.strip()}

    total_fetched = 0
    within_hours_total = 0
    unmatched_emitted = 0
    max_unmatched_total = 500
    unmatched_lock = asyncio.Lock()

    for sid in selected:
        label = _SOURCE_LABELS.get(sid, sid)
        stat = FreshJobSourceStat(source=sid, label=label, status="pending")
        stats[sid] = stat
        await on_source_stat(stat)

    await on_log(
        "info",
        f"Starting past-{hours}h scan for '{role}' (exp {min_experience:g}–{max_experience:g} yrs, mode={exp_mode}, small_orgs_only={small_orgs_only}) across {len(selected)} source(s)...",
    )

    sem = asyncio.Semaphore(4)

    async def _run_one(sid: FreshJobSourceId) -> None:
        nonlocal total_fetched, within_hours_total, unmatched_emitted
        stat = stats[sid]
        if stop_event.is_set():
            stat.status = "skipped"
            stat.message = "Stopped by user"
            await on_source_stat(stat)
            return
        if not _is_source_configured(sid):
            stat.status = "skipped"
            stat.message = "API key not configured in .env.local"
            await on_source_stat(stat)
            await on_log("skip", f"[{stat.label}] Skipped — API key not configured.")
            return

        async with sem:
            if stop_event.is_set():
                return
            stat.status = "running"
            stat.message = "Fetching..."
            await on_source_stat(stat)
            fetcher = _SOURCE_FETCHERS[sid]
            try:
                raw_items = await asyncio.to_thread(fetcher, role, hours, location)
            except Exception as exc:
                stat.status = "error"
                stat.message = str(exc)[:140]
                await on_source_stat(stat)
                await on_log("warn", f"[{stat.label}] Error: {str(exc)[:140]}")
                return

            stat.fetched_count = len(raw_items)
            total_fetched += len(raw_items)
            source_unmatched_count = 0

            for item in raw_items:
                if stop_event.is_set():
                    break
                title = (item.get("title") or "").strip()
                company = (item.get("company") or "Unknown").strip()
                apply_url = (item.get("apply_url") or "").strip()
                desc = (item.get("description") or "").strip()
                if not title or not apply_url:
                    continue

                # 1. Freshness check (strictly within lookback `hours`).
                posted_dt: Optional[datetime] = item.get("posted_at")
                if posted_dt is None:
                    continue
                age_hours = max(0.0, (now - posted_dt).total_seconds() / 3600.0)
                if age_hours > float(hours):
                    continue
                stat.within_hours_count += 1
                within_hours_total += 1

                # 2. Role title match check — ALWAYS drop unrelated roles completely
                # (never include Sales/Marketing/Manager/unrelated roles even in "All" view).
                if strict_title_match:
                    if not title_matches_query(title, role):
                        continue
                else:
                    q_tokens = [t for t in re.findall(r"[a-z0-9+#.]{2,}", role.lower()) if t not in {"and", "or", "the", "for"}]
                    if q_tokens and not any(t in title.lower() for t in q_tokens):
                        continue

                # Collect secondary filter mismatch reasons (exp / location / org size)
                # ONLY for roles that already matched the requested job title.
                reasons: list[str] = []

                # 3. Location check (India + optional worldwide/remote).
                job_loc = (item.get("location") or "").strip()
                workplace = (item.get("workplace_type") or "Unknown").strip()
                if not _location_matches(job_loc, workplace, location, include_remote_global):
                    reasons.append(f"Location mismatch ({job_loc or 'unknown'})")

                # 4. Experience range check.
                parsed_exp = parse_job_experience(f"{title}\n{desc}")
                exp_ok, exp_status = _evaluate_experience(parsed_exp, min_experience, max_experience, exp_mode)
                if not exp_ok:
                    exp_label = parsed_exp.get("text") or "unspecified"
                    reasons.append(f"Exp mismatch ({exp_label})")

                # 5. Org size classification (prioritize small-scale & startups).
                org_size, org_reason = classify_org_size(
                    company=company,
                    description=desc,
                    source=sid,
                    company_type=str(item.get("company_type") or ""),
                )
                if small_orgs_only and org_size in ("enterprise", "mid-size"):
                    reasons.append(f"Org size ({org_size})")

                is_matched = len(reasons) == 0

                # 6. Deduplicate across runs/sources by apply URL + key.
                norm_url = apply_url.split("?")[0].rstrip("/").lower()
                key = _make_job_key(sid, apply_url, title, company)
                if key in seen_keys or (norm_url and norm_url in seen_apply_urls):
                    continue

                # Cap unmatched rows so the "All" view stays snappy and useful.
                if not is_matched:
                    if source_unmatched_count >= 120:
                        continue
                    async with unmatched_lock:
                        if unmatched_emitted >= max_unmatched_total:
                            continue
                        unmatched_emitted += 1
                    source_unmatched_count += 1

                seen_keys.add(key)
                if norm_url:
                    seen_apply_urls.add(norm_url)

                # 7. Skills & match score (small-scale boost!).
                req_skills = extract_tech_skills(f"{title}\n{desc}")
                matching_skills = [s for s in req_skills if s.lower() in profile_skills_lower] if profile_skills_lower else req_skills[:6]
                skill_pct = (
                    round((len(matching_skills) / max(1, len(req_skills))) * 100)
                    if profile_skills_lower and req_skills
                    else 70
                )
                exp_score = 100 if exp_status == "exact" else (80 if exp_status == "overlap" else (50 if exp_status == "unspecified" else 15))
                org_bonus = 12 if org_size in ("small-scale", "startup") else 0
                remote_bonus = 5 if workplace.lower() == "remote" or _GLOBAL_REMOTE_LOCATIONS.search(job_loc or "") else 0
                freshness_bonus = 8 if age_hours <= 12 else (4 if age_hours <= 24 else 0)
                score = max(0, min(100, round(skill_pct * 0.45 + exp_score * 0.40 + org_bonus + remote_bonus + freshness_bonus)))
                if not is_matched:
                    score = min(score, max(5, 65 - len(reasons) * 15))

                emails = item.get("emails") if isinstance(item.get("emails"), list) else _extract_emails(desc)
                snippet = re.sub(r"\s+", " ", desc).strip()[:280]
                result = FreshJobResult(
                    job_key=key,
                    title=title,
                    company=company,
                    org_size=org_size,
                    org_size_reason=org_reason,
                    location=job_loc or workplace,
                    workplace_type=workplace,
                    experience_required=parsed_exp.get("text") or ("Not specified" if exp_status == "unspecified" else f"{min_experience:g}–{max_experience:g} yrs"),
                    experience_min=parsed_exp.get("min_years"),
                    experience_max=parsed_exp.get("max_years"),
                    experience_match_status="unspecified" if exp_status == "outside" else exp_status,  # type: ignore[arg-type]
                    required_skills=req_skills[:12],
                    matching_skills=matching_skills[:10],
                    match_score=score,
                    source=sid,
                    source_label=stat.label,
                    posted_at=posted_dt.isoformat(),
                    age_hours=round(age_hours, 1),
                    apply_url=apply_url,
                    original_url=(item.get("original_url") or apply_url).strip(),
                    emails=emails,
                    snippet=snippet,
                    salary=str(item.get("salary") or "").strip(),
                    is_matched=is_matched,
                    unmatched_reasons=reasons,
                    checked_at=now.isoformat(),
                )
                if is_matched:
                    matched_results.append(result)
                    stat.matched_count += 1
                await on_result(result)

            stat.status = "ok"
            stat.message = f"{stat.fetched_count} fetched · {stat.within_hours_count} in {hours}h · {stat.matched_count} matched"
            await on_source_stat(stat)
            await on_log("success" if stat.matched_count > 0 else "info", f"[{stat.label}] {stat.message}")

    await asyncio.gather(*(_run_one(sid) for sid in selected))

    small_org_count = sum(1 for r in matched_results if r.org_size in ("small-scale", "startup"))
    final_status = "stopped" if stop_event.is_set() else "completed"
    await on_log(
        "success" if matched_results else "warn",
        f"Scan {final_status}: {total_fetched} fetched, {within_hours_total} within past {hours}h, {len(matched_results)} exact matches ({small_org_count} small-scale/startup).",
    )
    return {
        "status": final_status,
        "total_fetched": total_fetched,
        "within_hours_count": within_hours_total,
        "matched_count": len(matched_results),
        "small_org_count": small_org_count,
        "source_stats": list(stats.values()),
    }
