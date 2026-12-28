from __future__ import annotations

import csv
import io
import json
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator, Optional

from models import ContactResult, LogEntry, RunDetail, RunSummary

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
DB_PATH = DATA_DIR / "runs.db"


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


@contextmanager
def _connect() -> Iterator[sqlite3.Connection]:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_PATH, timeout=15.0)
    conn.row_factory = sqlite3.Row
    try:
        conn.execute("PRAGMA foreign_keys = ON;")
        conn.execute("PRAGMA journal_mode = WAL;")
        yield conn
    finally:
        conn.close()


def init_db() -> None:
    with _connect() as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS runs (
                job_id TEXT PRIMARY KEY,
                query TEXT NOT NULL,
                max_profiles INTEGER NOT NULL,
                min_delay REAL NOT NULL,
                max_delay REAL NOT NULL,
                status TEXT NOT NULL,
                checked_count INTEGER NOT NULL DEFAULT 0,
                found_count INTEGER NOT NULL DEFAULT 0,
                total_collected INTEGER NOT NULL DEFAULT 0,
                started_at TEXT NOT NULL,
                finished_at TEXT,
                error_message TEXT
            );

            CREATE TABLE IF NOT EXISTS contacts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                job_id TEXT NOT NULL,
                name TEXT NOT NULL,
                headline TEXT NOT NULL DEFAULT '',
                location TEXT NOT NULL DEFAULT '',
                linkedin_url TEXT NOT NULL,
                email TEXT,
                phone TEXT,
                website TEXT,
                twitter TEXT,
                has_contact_info INTEGER NOT NULL DEFAULT 0,
                status TEXT NOT NULL DEFAULT 'skipped',
                error_message TEXT,
                checked_at TEXT NOT NULL,
                UNIQUE(job_id, linkedin_url),
                FOREIGN KEY(job_id) REFERENCES runs(job_id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                job_id TEXT NOT NULL,
                level TEXT NOT NULL,
                message TEXT NOT NULL,
                timestamp TEXT NOT NULL,
                FOREIGN KEY(job_id) REFERENCES runs(job_id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_contacts_job_id ON contacts(job_id);
            CREATE INDEX IF NOT EXISTS idx_logs_job_id ON logs(job_id);
            """
        )
        # If the server restarted mid-run, mark stale active runs as stopped.
        conn.execute(
            """
            UPDATE runs
            SET status = 'stopped',
                finished_at = COALESCE(finished_at, ?),
                error_message = COALESCE(error_message, 'Server restarted before job completed.')
            WHERE status IN ('running', 'paused_login')
            """,
            (utc_now_iso(),),
        )
        conn.commit()


def create_run(
    job_id: str,
    query: str,
    max_profiles: int,
    min_delay: float,
    max_delay: float,
    started_at: Optional[str] = None,
) -> RunSummary:
    ts = started_at or utc_now_iso()
    with _connect() as conn:
        conn.execute(
            """
            INSERT INTO runs (job_id, query, max_profiles, min_delay, max_delay, status, started_at)
            VALUES (?, ?, ?, ?, ?, 'running', ?)
            """,
            (job_id, query, max_profiles, min_delay, max_delay, ts),
        )
        conn.commit()
    return RunSummary(
        job_id=job_id,
        query=query,
        max_profiles=max_profiles,
        min_delay=min_delay,
        max_delay=max_delay,
        status="running",
        checked_count=0,
        found_count=0,
        total_collected=0,
        started_at=ts,
    )


def update_run(
    job_id: str,
    *,
    status: Optional[str] = None,
    checked_count: Optional[int] = None,
    found_count: Optional[int] = None,
    total_collected: Optional[int] = None,
    finished_at: Optional[str] = None,
    error_message: Optional[str] = None,
) -> None:
    fields: list[str] = []
    values: list[Any] = []
    if status is not None:
        fields.append("status = ?")
        values.append(status)
    if checked_count is not None:
        fields.append("checked_count = ?")
        values.append(checked_count)
    if found_count is not None:
        fields.append("found_count = ?")
        values.append(found_count)
    if total_collected is not None:
        fields.append("total_collected = ?")
        values.append(total_collected)
    if finished_at is not None:
        fields.append("finished_at = ?")
        values.append(finished_at)
    if error_message is not None:
        fields.append("error_message = ?")
        values.append(error_message)
    if not fields:
        return
    values.append(job_id)
    with _connect() as conn:
        conn.execute(f"UPDATE runs SET {', '.join(fields)} WHERE job_id = ?", values)
        conn.commit()


def upsert_contact(job_id: str, contact: ContactResult) -> None:
    with _connect() as conn:
        conn.execute(
            """
            INSERT INTO contacts (
                job_id, name, headline, location, linkedin_url,
                email, phone, website, twitter,
                has_contact_info, status, error_message, checked_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(job_id, linkedin_url) DO UPDATE SET
                name = excluded.name,
                headline = excluded.headline,
                location = excluded.location,
                email = excluded.email,
                phone = excluded.phone,
                website = excluded.website,
                twitter = excluded.twitter,
                has_contact_info = excluded.has_contact_info,
                status = excluded.status,
                error_message = excluded.error_message,
                checked_at = excluded.checked_at
            """,
            (
                job_id,
                contact.name,
                contact.headline,
                contact.location,
                contact.linkedin_url,
                contact.email,
                contact.phone,
                contact.website,
                contact.twitter,
                1 if contact.has_contact_info else 0,
                contact.status,
                contact.error_message,
                contact.checked_at,
            ),
        )
        conn.commit()


def append_log(job_id: str, level: str, message: str, timestamp: str) -> None:
    with _connect() as conn:
        conn.execute(
            "INSERT INTO logs (job_id, level, message, timestamp) VALUES (?, ?, ?, ?)",
            (job_id, level, message, timestamp),
        )
        conn.commit()


def _row_to_run_summary(row: sqlite3.Row) -> RunSummary:
    return RunSummary(
        job_id=row["job_id"],
        query=row["query"],
        max_profiles=row["max_profiles"],
        min_delay=row["min_delay"],
        max_delay=row["max_delay"],
        status=row["status"],
        checked_count=row["checked_count"],
        found_count=row["found_count"],
        total_collected=row["total_collected"],
        started_at=row["started_at"],
        finished_at=row["finished_at"],
        error_message=row["error_message"],
    )


def _row_to_contact(row: sqlite3.Row) -> ContactResult:
    return ContactResult(
        name=row["name"],
        headline=row["headline"] or "",
        location=row["location"] or "",
        linkedin_url=row["linkedin_url"],
        email=row["email"],
        phone=row["phone"],
        website=row["website"],
        twitter=row["twitter"],
        has_contact_info=bool(row["has_contact_info"]),
        status=row["status"],
        error_message=row["error_message"],
        checked_at=row["checked_at"],
    )


def list_runs(limit: int = 100) -> list[RunSummary]:
    with _connect() as conn:
        rows = conn.execute(
            "SELECT * FROM runs ORDER BY started_at DESC LIMIT ?",
            (limit,),
        ).fetchall()
    return [_row_to_run_summary(r) for r in rows]


def get_run(job_id: str) -> Optional[RunDetail]:
    with _connect() as conn:
        run_row = conn.execute("SELECT * FROM runs WHERE job_id = ?", (job_id,)).fetchone()
        if not run_row:
            return None
        contact_rows = conn.execute(
            "SELECT * FROM contacts WHERE job_id = ? ORDER BY id ASC",
            (job_id,),
        ).fetchall()
        log_rows = conn.execute(
            "SELECT level, message, timestamp FROM logs WHERE job_id = ? ORDER BY id ASC",
            (job_id,),
        ).fetchall()

    summary = _row_to_run_summary(run_row)
    return RunDetail(
        **summary.model_dump(),
        results=[_row_to_contact(r) for r in contact_rows],
        logs=[LogEntry(level=r["level"], message=r["message"], timestamp=r["timestamp"]) for r in log_rows],
    )


def delete_run(job_id: str) -> bool:
    with _connect() as conn:
        cursor = conn.execute("DELETE FROM runs WHERE job_id = ?", (job_id,))
        conn.commit()
        return cursor.rowcount > 0


def export_run_csv(job_id: str, only_with_contact: bool = False) -> Optional[tuple[str, str]]:
    run = get_run(job_id)
    if not run:
        return None

    rows = [r for r in run.results if r.has_contact_info] if only_with_contact else run.results
    output = io.StringIO()
    fieldnames = [
        "Name",
        "Role / Headline",
        "Location",
        "Email",
        "Phone",
        "Website",
        "Twitter",
        "LinkedIn URL",
        "Has Contact Info",
        "Status",
        "Checked At",
    ]
    writer = csv.DictWriter(output, fieldnames=fieldnames)
    writer.writeheader()
    for r in rows:
        writer.writerow(
            {
                "Name": r.name,
                "Role / Headline": r.headline,
                "Location": r.location,
                "Email": r.email or "",
                "Phone": r.phone or "",
                "Website": r.website or "",
                "Twitter": r.twitter or "",
                "LinkedIn URL": r.linkedin_url,
                "Has Contact Info": "Yes" if r.has_contact_info else "No",
                "Status": r.status,
                "Checked At": r.checked_at,
            }
        )
    safe_slug = "".join(c if c.isalnum() or c in ("-", "_") else "_" for c in run.query.lower()).strip("_")[:40]
    suffix = "contacts" if only_with_contact else "all_checked"
    filename = f"linkedin_{safe_slug or 'run'}_{suffix}_{job_id[:8]}.csv"
    # Include UTF-8 BOM so Excel opens international characters properly.
    return filename, "\ufeff" + output.getvalue()


def export_run_json(job_id: str, only_with_contact: bool = False) -> Optional[tuple[str, str]]:
    run = get_run(job_id)
    if not run:
        return None

    rows = [r.model_dump() for r in run.results if (r.has_contact_info if only_with_contact else True)]
    payload = {
        "job_id": run.job_id,
        "query": run.query,
        "status": run.status,
        "started_at": run.started_at,
        "finished_at": run.finished_at,
        "only_with_contact": only_with_contact,
        "checked_count": run.checked_count,
        "found_count": run.found_count,
        "results": rows,
    }
    safe_slug = "".join(c if c.isalnum() or c in ("-", "_") else "_" for c in run.query.lower()).strip("_")[:40]
    suffix = "contacts" if only_with_contact else "all_checked"
    filename = f"linkedin_{safe_slug or 'run'}_{suffix}_{job_id[:8]}.json"
    return filename, json.dumps(payload, indent=2, ensure_ascii=False)
