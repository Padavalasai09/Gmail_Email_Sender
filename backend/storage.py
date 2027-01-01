from __future__ import annotations

import csv
import io
import json
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator, Optional

import re
from models import (
    CandidateProfile,
    ContactResult,
    EducationEntry,
    ExternalApplicationRecord,
    ExternalFieldAudit,
    FreshJobResult,
    FreshJobRunDetail,
    FreshJobRunSummary,
    FreshJobSourceStat,
    HiringPostResult,
    HiringTeamMember,
    LogEntry,
    MatchedJobResult,
    NaukriAnswerAudit,
    NaukriApplicationRecord,
    NaukriJobItem,
    NaukriRunDetail,
    NaukriRunSummary,
    QAEntry,
    RunDetail,
    RunSummary,
    SavedHiringPost,
    SavedMatchedJob,
    WorkdayApplicationDetail,
    WorkdayApplicationSummary,
    WorkdayFieldAudit,
    WorkExperienceEntry,
)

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
                mode TEXT NOT NULL DEFAULT 'people',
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

            CREATE TABLE IF NOT EXISTS post_results (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                job_id TEXT NOT NULL,
                post_key TEXT NOT NULL,
                author_name TEXT NOT NULL DEFAULT 'Unknown Author',
                author_headline TEXT NOT NULL DEFAULT '',
                author_url TEXT,
                post_url TEXT,
                posted_text TEXT NOT NULL DEFAULT '',
                role_title TEXT,
                experience TEXT,
                email TEXT,
                emails_json TEXT NOT NULL DEFAULT '[]',
                apply_link TEXT,
                all_links_json TEXT NOT NULL DEFAULT '[]',
                is_hiring INTEGER NOT NULL DEFAULT 1,
                post_text TEXT NOT NULL DEFAULT '',
                has_contact_info INTEGER NOT NULL DEFAULT 0,
                status TEXT NOT NULL DEFAULT 'skipped',
                checked_at TEXT NOT NULL,
                UNIQUE(job_id, post_key),
                FOREIGN KEY(job_id) REFERENCES runs(job_id) ON DELETE CASCADE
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

            CREATE TABLE IF NOT EXISTS visited_links (
                url TEXT PRIMARY KEY,
                kind TEXT NOT NULL DEFAULT 'apply',
                clicked_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS job_results (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                job_id TEXT NOT NULL,
                job_key TEXT NOT NULL,
                linkedin_job_id TEXT NOT NULL DEFAULT '',
                title TEXT NOT NULL,
                company TEXT NOT NULL DEFAULT '',
                company_url TEXT,
                location TEXT NOT NULL DEFAULT '',
                workplace_type TEXT NOT NULL DEFAULT 'Unknown',
                employment_type TEXT NOT NULL DEFAULT '',
                posted_text TEXT NOT NULL DEFAULT '',
                experience_required TEXT NOT NULL DEFAULT '',
                experience_min REAL,
                experience_max REAL,
                experience_fit TEXT NOT NULL DEFAULT 'unspecified',
                required_skills_json TEXT NOT NULL DEFAULT '[]',
                matching_skills_json TEXT NOT NULL DEFAULT '[]',
                missing_skills_json TEXT NOT NULL DEFAULT '[]',
                skill_match_pct INTEGER NOT NULL DEFAULT 0,
                experience_match_pct INTEGER NOT NULL DEFAULT 0,
                match_score INTEGER NOT NULL DEFAULT 0,
                description TEXT NOT NULL DEFAULT '',
                linkedin_job_url TEXT NOT NULL,
                apply_url TEXT,
                is_easy_apply INTEGER NOT NULL DEFAULT 0,
                hiring_manager_name TEXT,
                hiring_manager_title TEXT,
                hiring_manager_url TEXT,
                hiring_team_json TEXT NOT NULL DEFAULT '[]',
                emails_json TEXT NOT NULL DEFAULT '[]',
                applicant_count_text TEXT NOT NULL DEFAULT '',
                has_contact_info INTEGER NOT NULL DEFAULT 0,
                checked_at TEXT NOT NULL,
                UNIQUE(job_id, job_key),
                FOREIGN KEY(job_id) REFERENCES runs(job_id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS candidate_profiles (
                role TEXT PRIMARY KEY,
                profile_json TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS workday_qa_memory (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                question_norm TEXT NOT NULL,
                question TEXT NOT NULL,
                answer TEXT NOT NULL,
                field_type TEXT NOT NULL DEFAULT 'text',
                role TEXT NOT NULL DEFAULT '*',
                times_used INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                UNIQUE(question_norm, role)
            );

            CREATE TABLE IF NOT EXISTS workday_applications (
                app_id TEXT PRIMARY KEY,
                job_url TEXT NOT NULL,
                company TEXT NOT NULL DEFAULT '',
                job_title TEXT NOT NULL DEFAULT '',
                role TEXT NOT NULL DEFAULT 'data-engineer',
                resume_file_name TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL DEFAULT 'running',
                current_step TEXT NOT NULL DEFAULT 'Opening portal',
                filled_fields_json TEXT NOT NULL DEFAULT '[]',
                needs_review_json TEXT NOT NULL DEFAULT '[]',
                unknown_questions_json TEXT NOT NULL DEFAULT '[]',
                warnings_json TEXT NOT NULL DEFAULT '[]',
                logs_json TEXT NOT NULL DEFAULT '[]',
                screenshot_base64 TEXT,
                error_message TEXT,
                started_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                finished_at TEXT
            );

            CREATE TABLE IF NOT EXISTS fresh_job_runs (
                run_id TEXT PRIMARY KEY,
                role TEXT NOT NULL,
                min_experience REAL NOT NULL DEFAULT 0,
                max_experience REAL NOT NULL DEFAULT 2,
                hours INTEGER NOT NULL DEFAULT 24,
                location TEXT NOT NULL DEFAULT 'India',
                strict_title_match INTEGER NOT NULL DEFAULT 1,
                exp_mode TEXT NOT NULL DEFAULT 'strict',
                small_orgs_only INTEGER NOT NULL DEFAULT 1,
                status TEXT NOT NULL DEFAULT 'running',
                total_fetched INTEGER NOT NULL DEFAULT 0,
                within_hours_count INTEGER NOT NULL DEFAULT 0,
                matched_count INTEGER NOT NULL DEFAULT 0,
                small_org_count INTEGER NOT NULL DEFAULT 0,
                source_stats_json TEXT NOT NULL DEFAULT '[]',
                logs_json TEXT NOT NULL DEFAULT '[]',
                error_message TEXT,
                started_at TEXT NOT NULL,
                finished_at TEXT
            );

            CREATE TABLE IF NOT EXISTS fresh_job_results (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                run_id TEXT NOT NULL,
                job_key TEXT NOT NULL,
                payload_json TEXT NOT NULL,
                match_score INTEGER NOT NULL DEFAULT 0,
                age_hours REAL NOT NULL DEFAULT 0,
                UNIQUE(run_id, job_key),
                FOREIGN KEY (run_id) REFERENCES fresh_job_runs(run_id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS naukri_runs (
                run_id TEXT PRIMARY KEY,
                role TEXT NOT NULL,
                location TEXT NOT NULL DEFAULT '',
                min_experience INTEGER NOT NULL DEFAULT 0,
                max_experience INTEGER NOT NULL DEFAULT 3,
                freshness_days INTEGER NOT NULL DEFAULT 7,
                mode TEXT NOT NULL DEFAULT 'review',
                status TEXT NOT NULL DEFAULT 'running',
                filters_json TEXT NOT NULL DEFAULT '{}',
                scraped_count INTEGER NOT NULL DEFAULT 0,
                matched_count INTEGER NOT NULL DEFAULT 0,
                applied_count INTEGER NOT NULL DEFAULT 0,
                review_count INTEGER NOT NULL DEFAULT 0,
                external_count INTEGER NOT NULL DEFAULT 0,
                skipped_count INTEGER NOT NULL DEFAULT 0,
                failed_count INTEGER NOT NULL DEFAULT 0,
                logs_json TEXT NOT NULL DEFAULT '[]',
                error_message TEXT,
                latest_screenshot_b64 TEXT,
                started_at TEXT NOT NULL,
                finished_at TEXT
            );

            CREATE TABLE IF NOT EXISTS naukri_jobs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                run_id TEXT NOT NULL,
                naukri_job_id TEXT NOT NULL,
                payload_json TEXT NOT NULL,
                match_score INTEGER NOT NULL DEFAULT 0,
                status TEXT NOT NULL DEFAULT 'discovered',
                UNIQUE(run_id, naukri_job_id),
                FOREIGN KEY (run_id) REFERENCES naukri_runs(run_id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS naukri_applications (
                naukri_job_id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                company TEXT NOT NULL DEFAULT '',
                location TEXT NOT NULL DEFAULT '',
                jd_url TEXT NOT NULL,
                external_url TEXT,
                apply_type TEXT NOT NULL DEFAULT 'direct',
                status TEXT NOT NULL DEFAULT 'applied',
                answers_json TEXT NOT NULL DEFAULT '[]',
                notes TEXT NOT NULL DEFAULT '',
                error_message TEXT,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS external_applications (
                app_id TEXT PRIMARY KEY,
                job_url TEXT NOT NULL,
                platform TEXT NOT NULL DEFAULT 'generic',
                company TEXT NOT NULL DEFAULT '',
                job_title TEXT NOT NULL DEFAULT '',
                role TEXT NOT NULL DEFAULT 'data-engineer',
                status TEXT NOT NULL DEFAULT 'running',
                fields_json TEXT NOT NULL DEFAULT '[]',
                logs_json TEXT NOT NULL DEFAULT '[]',
                latest_screenshot_b64 TEXT,
                error_message TEXT,
                started_at TEXT NOT NULL,
                finished_at TEXT
            );

            CREATE INDEX IF NOT EXISTS idx_contacts_job_id ON contacts(job_id);
            CREATE INDEX IF NOT EXISTS idx_post_results_job_id ON post_results(job_id);
            CREATE INDEX IF NOT EXISTS idx_job_results_job_id ON job_results(job_id);
            CREATE INDEX IF NOT EXISTS idx_workday_apps_url ON workday_applications(job_url);
            CREATE INDEX IF NOT EXISTS idx_fresh_job_results_run_id ON fresh_job_results(run_id);
            CREATE INDEX IF NOT EXISTS idx_naukri_jobs_run_id ON naukri_jobs(run_id);
            CREATE INDEX IF NOT EXISTS idx_logs_job_id ON logs(job_id);
            """
        )
        # Safe migration for existing runs.db without the mode column.
        run_columns = {row["name"] for row in conn.execute("PRAGMA table_info(runs)").fetchall()}
        if "mode" not in run_columns:
            conn.execute("ALTER TABLE runs ADD COLUMN mode TEXT NOT NULL DEFAULT 'people';")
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
        conn.execute(
            """
            UPDATE workday_applications
            SET status = 'stopped',
                finished_at = COALESCE(finished_at, ?),
                error_message = COALESCE(error_message, 'Server restarted before auto-fill finished.')
            WHERE status IN ('running', 'paused_auth')
            """,
            (utc_now_iso(),),
        )
        conn.execute(
            """
            UPDATE fresh_job_runs
            SET status = 'stopped',
                finished_at = COALESCE(finished_at, ?),
                error_message = COALESCE(error_message, 'Server restarted before scan finished.')
            WHERE status = 'running'
            """,
            (utc_now_iso(),),
        )
        conn.execute(
            """
            UPDATE naukri_runs
            SET status = 'stopped',
                finished_at = COALESCE(finished_at, ?),
                error_message = COALESCE(error_message, 'Server restarted before Naukri run finished.')
            WHERE status IN ('running', 'paused_login', 'paused_review')
            """,
            (utc_now_iso(),),
        )
        conn.execute(
            """
            UPDATE external_applications
            SET status = 'stopped',
                finished_at = COALESCE(finished_at, ?),
                error_message = COALESCE(error_message, 'Server restarted before external apply finished.')
            WHERE status IN ('running', 'paused_auth')
            """,
            (utc_now_iso(),),
        )
        conn.commit()
    _seed_default_profiles()


def _default_profiles() -> list[CandidateProfile]:
    return [
        CandidateProfile(
            role="data-engineer",
            full_name="Padavala Sai",
            first_name="Padavala",
            last_name="Sai",
            email="",
            phone_country_code="+91",
            phone="8519960659",
            country="India",
            linkedin_url="https://www.linkedin.com/in/padavala-sai-707969259/",
            total_years_experience=1.5,
            current_company="Infosys",
            current_title="Digital Specialist Programmer",
            skills=["Python", "SQL", "PySpark", "Databricks", "Azure Data Factory", "ETL/ELT", "Data Pipelines"],
            summary="Data Engineer with nearly 1.5 years of experience at Infosys working with Python, SQL, PySpark, Databricks, Azure Data Factory, and scalable ETL/ELT pipelines.",
            work_authorized="Yes",
            requires_sponsorship="No",
            notice_period="30 days",
            willing_to_relocate="Yes",
            referral_source="LinkedIn",
            eeo_default="Decline to answer",
            previously_worked="No",
            work_experience=[
                WorkExperienceEntry(
                    company="Infosys",
                    title="Digital Specialist Programmer",
                    current=True,
                    description="Built and maintained scalable ETL/ELT pipelines using Python, SQL, PySpark, Databricks, and Azure Data Factory.",
                )
            ],
        ),
        CandidateProfile(
            role="sde1",
            full_name="Padavala Sai",
            first_name="Padavala",
            last_name="Sai",
            email="",
            phone_country_code="+91",
            phone="8519960659",
            country="India",
            linkedin_url="https://www.linkedin.com/in/padavala-sai/",
            total_years_experience=1.5,
            current_company="Infosys",
            current_title="Digital Specialist Programmer",
            skills=["Python", "JavaScript", "TypeScript", "Node.js", "REST APIs", "SQL", "DSA"],
            summary="Software Engineer with nearly 1.5 years of experience at Infosys working with Python, JavaScript, TypeScript, Node.js, REST APIs, SQL, and Data Structures & Algorithms.",
            work_authorized="Yes",
            requires_sponsorship="No",
            notice_period="30 days",
            willing_to_relocate="Yes",
            referral_source="LinkedIn",
            eeo_default="Decline to answer",
            previously_worked="No",
            work_experience=[
                WorkExperienceEntry(
                    company="Infosys",
                    title="Digital Specialist Programmer",
                    current=True,
                    description="Developed software services and REST APIs using Python, JavaScript, TypeScript, Node.js, and SQL.",
                )
            ],
        ),
        CandidateProfile(
            role="ai-ml",
            full_name="Jawahar Naidu Korada",
            first_name="Jawahar Naidu",
            last_name="Korada",
            email="jawaharnaidukorada2004@gmail.com",
            phone_country_code="+91",
            phone="7989842980",
            country="India",
            linkedin_url="https://www.linkedin.com/in/jawaharnaidu8/",
            total_years_experience=1.5,
            current_company="Track3D",
            current_title="Machine Learning Engineer",
            skills=[
                "Python", "PyTorch", "Machine Learning", "Deep Learning", "Computer Vision",
                "NLP", "Transformers", "Generative AI", "LLMs", "RAG", "Vector Databases",
                "LoRA Fine-tuning", "FastAPI", "Docker",
            ],
            summary="AI/ML Engineer with 1.5+ years of experience at Track3D in Machine Learning, Computer Vision, NLP, LLMs, RAG, fine-tuning, and deploying end-to-end AI solutions.",
            work_authorized="Yes",
            requires_sponsorship="No",
            notice_period="Immediate",
            willing_to_relocate="Yes",
            referral_source="LinkedIn",
            eeo_default="Decline to answer",
            previously_worked="No",
            work_experience=[
                WorkExperienceEntry(
                    company="Track3D",
                    title="Machine Learning Engineer",
                    current=True,
                    description="Developed, fine-tuned, evaluated, and deployed ML, Computer Vision, NLP, and LLM/RAG solutions.",
                )
            ],
        ),
    ]


def _seed_default_profiles() -> None:
    ts = utc_now_iso()
    with _connect() as conn:
        for profile in _default_profiles():
            existing = conn.execute(
                "SELECT role FROM candidate_profiles WHERE role = ?",
                (profile.role,),
            ).fetchone()
            if not existing:
                data = profile.model_dump()
                data["updated_at"] = ts
                conn.execute(
                    "INSERT INTO candidate_profiles (role, profile_json, updated_at) VALUES (?, ?, ?)",
                    (profile.role, json.dumps(data, ensure_ascii=False), ts),
                )
        conn.commit()


def list_candidate_profiles() -> list[CandidateProfile]:
    with _connect() as conn:
        rows = conn.execute("SELECT profile_json, updated_at FROM candidate_profiles ORDER BY role ASC").fetchall()
    profiles: list[CandidateProfile] = []
    for row in rows:
        try:
            data = json.loads(row["profile_json"])
            data["updated_at"] = row["updated_at"]
            profiles.append(CandidateProfile(**data))
        except Exception:
            continue
    return profiles


def get_candidate_profile(role: str) -> Optional[CandidateProfile]:
    with _connect() as conn:
        row = conn.execute(
            "SELECT profile_json, updated_at FROM candidate_profiles WHERE role = ?",
            (role,),
        ).fetchone()
    if not row:
        return None
    data = json.loads(row["profile_json"])
    data["updated_at"] = row["updated_at"]
    return CandidateProfile(**data)


def upsert_candidate_profile(profile: CandidateProfile) -> CandidateProfile:
    ts = utc_now_iso()
    data = profile.model_dump()
    data["updated_at"] = ts
    with _connect() as conn:
        conn.execute(
            """
            INSERT INTO candidate_profiles (role, profile_json, updated_at)
            VALUES (?, ?, ?)
            ON CONFLICT(role) DO UPDATE SET
                profile_json = excluded.profile_json,
                updated_at = excluded.updated_at
            """,
            (profile.role, json.dumps(data, ensure_ascii=False), ts),
        )
        conn.commit()
    return CandidateProfile(**data)


# ---------------------------------------------------------------------------
# Workday Q&A Memory (Self-learning reusable answers)
# ---------------------------------------------------------------------------

def _normalize_question(text: str) -> str:
    cleaned = re.sub(r"[^a-z0-9\s]", " ", (text or "").lower())
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return cleaned


_QA_STOPWORDS = {
    "the", "is", "are", "was", "were", "a", "an", "of", "to", "in", "for", "on",
    "with", "by", "at", "from", "as", "or", "and", "your", "you", "this", "that",
    "have", "has", "do", "does", "did", "can", "will", "would", "please", "what",
    "if", "be", "my", "our", "it", "any",
}


def _question_tokens(text: str) -> set[str]:
    return {t for t in _normalize_question(text).split() if len(t) >= 2 and t not in _QA_STOPWORDS}


def list_qa_memory(role: Optional[str] = None) -> list[QAEntry]:
    with _connect() as conn:
        if role:
            rows = conn.execute(
                "SELECT * FROM workday_qa_memory WHERE role IN ('*', ?) ORDER BY times_used DESC, updated_at DESC",
                (role,),
            ).fetchall()
        else:
            rows = conn.execute(
                "SELECT * FROM workday_qa_memory ORDER BY times_used DESC, updated_at DESC",
            ).fetchall()
    return [
        QAEntry(
            id=row["id"],
            question=row["question"],
            answer=row["answer"],
            field_type=row["field_type"],
            role=row["role"],
            times_used=row["times_used"],
            created_at=row["created_at"],
            updated_at=row["updated_at"],
        )
        for row in rows
    ]


def upsert_qa_entry(entry: QAEntry) -> QAEntry:
    q_norm = _normalize_question(entry.question)
    ts = utc_now_iso()
    role = (entry.role or "*").strip() or "*"
    with _connect() as conn:
        if entry.id is not None:
            conn.execute(
                """
                UPDATE workday_qa_memory
                SET question_norm = ?, question = ?, answer = ?, field_type = ?, role = ?, updated_at = ?
                WHERE id = ?
                """,
                (q_norm, entry.question.strip(), entry.answer.strip(), entry.field_type, role, ts, entry.id),
            )
            row = conn.execute("SELECT * FROM workday_qa_memory WHERE id = ?", (entry.id,)).fetchone()
        else:
            conn.execute(
                """
                INSERT INTO workday_qa_memory (question_norm, question, answer, field_type, role, times_used, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, 0, ?, ?)
                ON CONFLICT(question_norm, role) DO UPDATE SET
                    question = excluded.question,
                    answer = excluded.answer,
                    field_type = excluded.field_type,
                    updated_at = excluded.updated_at
                """,
                (q_norm, entry.question.strip(), entry.answer.strip(), entry.field_type, role, ts, ts),
            )
            row = conn.execute(
                "SELECT * FROM workday_qa_memory WHERE question_norm = ? AND role = ?",
                (q_norm, role),
            ).fetchone()
        conn.commit()
    return QAEntry(
        id=row["id"],
        question=row["question"],
        answer=row["answer"],
        field_type=row["field_type"],
        role=row["role"],
        times_used=row["times_used"],
        created_at=row["created_at"],
        updated_at=row["updated_at"],
    )


def delete_qa_entry(entry_id: int) -> bool:
    with _connect() as conn:
        cursor = conn.execute("DELETE FROM workday_qa_memory WHERE id = ?", (entry_id,))
        conn.commit()
        return cursor.rowcount > 0


def find_best_qa_answer(question: str, role: str) -> Optional[QAEntry]:
    """Match a Workday screening question against saved Q&A memory (role-specific preferred)."""
    q_norm = _normalize_question(question)
    if not q_norm:
        return None
    q_tokens = _question_tokens(question)
    entries = list_qa_memory(role=role)

    exact = [e for e in entries if _normalize_question(e.question) == q_norm]
    if exact:
        exact.sort(key=lambda e: 0 if e.role == role else 1)
        chosen = exact[0]
        _increment_qa_usage(chosen.id)
        return chosen

    best_entry: Optional[QAEntry] = None
    best_score = 0.0
    if len(q_tokens) >= 2:
        for e in entries:
            e_tokens = _question_tokens(e.question)
            if len(e_tokens) < 2:
                continue
            overlap = len(q_tokens & e_tokens)
            union = len(q_tokens | e_tokens)
            score = overlap / union if union else 0.0
            if e.role == role:
                score += 0.05
            if score >= 0.65 and score > best_score:
                best_score = score
                best_entry = e

    if best_entry:
        _increment_qa_usage(best_entry.id)
        return best_entry
    return None


def _increment_qa_usage(entry_id: Optional[int]) -> None:
    if entry_id is None:
        return
    with _connect() as conn:
        conn.execute(
            "UPDATE workday_qa_memory SET times_used = times_used + 1 WHERE id = ?",
            (entry_id,),
        )
        conn.commit()


# ---------------------------------------------------------------------------
# Workday Applications Audit History
# ---------------------------------------------------------------------------

def create_workday_app(
    app_id: str,
    job_url: str,
    company: str,
    job_title: str,
    role: str,
    resume_file_name: str,
) -> WorkdayApplicationSummary:
    ts = utc_now_iso()
    with _connect() as conn:
        conn.execute(
            """
            INSERT INTO workday_applications (
                app_id, job_url, company, job_title, role, resume_file_name,
                status, current_step, started_at, updated_at
            )
            VALUES (?, ?, ?, ?, ?, ?, 'running', 'Opening Workday portal', ?, ?)
            """,
            (app_id, job_url, company, job_title, role, resume_file_name, ts, ts),
        )
        conn.commit()
    return WorkdayApplicationSummary(
        app_id=app_id,
        job_url=job_url,
        company=company,
        job_title=job_title,
        role=role,
        resume_file_name=resume_file_name,
        status="running",
        current_step="Opening Workday portal",
        started_at=ts,
        updated_at=ts,
    )


def update_workday_app(
    app_id: str,
    *,
    company: Optional[str] = None,
    job_title: Optional[str] = None,
    status: Optional[str] = None,
    current_step: Optional[str] = None,
    filled_fields: Optional[list[WorkdayFieldAudit]] = None,
    needs_review_fields: Optional[list[WorkdayFieldAudit]] = None,
    unknown_questions: Optional[list[WorkdayFieldAudit]] = None,
    warnings: Optional[list[str]] = None,
    logs: Optional[list[LogEntry]] = None,
    screenshot_base64: Optional[str] = None,
    error_message: Optional[str] = None,
    finished_at: Optional[str] = None,
) -> None:
    fields: list[str] = ["updated_at = ?"]
    values: list[Any] = [utc_now_iso()]
    if company is not None:
        fields.append("company = ?")
        values.append(company)
    if job_title is not None:
        fields.append("job_title = ?")
        values.append(job_title)
    if status is not None:
        fields.append("status = ?")
        values.append(status)
    if current_step is not None:
        fields.append("current_step = ?")
        values.append(current_step)
    if filled_fields is not None:
        fields.append("filled_fields_json = ?")
        values.append(json.dumps([f.model_dump() for f in filled_fields], ensure_ascii=False))
    if needs_review_fields is not None:
        fields.append("needs_review_json = ?")
        values.append(json.dumps([f.model_dump() for f in needs_review_fields], ensure_ascii=False))
    if unknown_questions is not None:
        fields.append("unknown_questions_json = ?")
        values.append(json.dumps([f.model_dump() for f in unknown_questions], ensure_ascii=False))
    if warnings is not None:
        fields.append("warnings_json = ?")
        values.append(json.dumps(warnings, ensure_ascii=False))
    if logs is not None:
        fields.append("logs_json = ?")
        values.append(json.dumps([l.model_dump() for l in logs], ensure_ascii=False))
    if screenshot_base64 is not None:
        fields.append("screenshot_base64 = ?")
        values.append(screenshot_base64)
    if error_message is not None:
        fields.append("error_message = ?")
        values.append(error_message)
    if finished_at is not None:
        fields.append("finished_at = ?")
        values.append(finished_at)
    values.append(app_id)
    with _connect() as conn:
        conn.execute(f"UPDATE workday_applications SET {', '.join(fields)} WHERE app_id = ?", values)
        conn.commit()


def _row_to_workday_summary(row: sqlite3.Row) -> WorkdayApplicationSummary:
    filled = _safe_json_list(row["filled_fields_json"])
    review = _safe_json_list(row["needs_review_json"])
    unknown = _safe_json_list(row["unknown_questions_json"])
    return WorkdayApplicationSummary(
        app_id=row["app_id"],
        job_url=row["job_url"],
        company=row["company"] or "",
        job_title=row["job_title"] or "",
        role=row["role"] or "data-engineer",
        resume_file_name=row["resume_file_name"] or "",
        status=row["status"],
        current_step=row["current_step"] or "",
        filled_count=len(filled),
        review_count=len(review),
        unknown_count=len(unknown),
        error_message=row["error_message"],
        started_at=row["started_at"],
        updated_at=row["updated_at"],
        finished_at=row["finished_at"],
    )


def list_workday_apps(limit: int = 100) -> list[WorkdayApplicationSummary]:
    with _connect() as conn:
        rows = conn.execute(
            "SELECT * FROM workday_applications ORDER BY started_at DESC LIMIT ?",
            (limit,),
        ).fetchall()
    return [_row_to_workday_summary(r) for r in rows]


def get_workday_app(app_id: str) -> Optional[WorkdayApplicationDetail]:
    with _connect() as conn:
        row = conn.execute("SELECT * FROM workday_applications WHERE app_id = ?", (app_id,)).fetchone()
    if not row:
        return None
    summary = _row_to_workday_summary(row)
    return WorkdayApplicationDetail(
        **summary.model_dump(),
        filled_fields=[WorkdayFieldAudit(**x) for x in _safe_json_list(row["filled_fields_json"]) if isinstance(x, dict)],
        needs_review_fields=[WorkdayFieldAudit(**x) for x in _safe_json_list(row["needs_review_json"]) if isinstance(x, dict)],
        unknown_questions=[WorkdayFieldAudit(**x) for x in _safe_json_list(row["unknown_questions_json"]) if isinstance(x, dict)],
        warnings=[str(w) for w in _safe_json_list(row["warnings_json"])],
        logs=[LogEntry(**l) for l in _safe_json_list(row["logs_json"]) if isinstance(l, dict)],
        screenshot_base64=row["screenshot_base64"],
    )


def find_existing_workday_app(job_url: str) -> Optional[WorkdayApplicationSummary]:
    with _connect() as conn:
        row = conn.execute(
            "SELECT * FROM workday_applications WHERE lower(job_url) = lower(?) AND status = 'submitted' ORDER BY started_at DESC LIMIT 1",
            (job_url.strip(),),
        ).fetchone()
    return _row_to_workday_summary(row) if row else None


def delete_workday_app(app_id: str) -> bool:
    with _connect() as conn:
        cursor = conn.execute("DELETE FROM workday_applications WHERE app_id = ?", (app_id,))
        conn.commit()
        return cursor.rowcount > 0


def create_run(
    job_id: str,
    query: str,
    max_profiles: int,
    min_delay: float,
    max_delay: float,
    started_at: Optional[str] = None,
    mode: str = "people",
) -> RunSummary:
    ts = started_at or utc_now_iso()
    with _connect() as conn:
        conn.execute(
            """
            INSERT INTO runs (job_id, mode, query, max_profiles, min_delay, max_delay, status, started_at)
            VALUES (?, ?, ?, ?, ?, ?, 'running', ?)
            """,
            (job_id, mode, query, max_profiles, min_delay, max_delay, ts),
        )
        conn.commit()
    return RunSummary(
        job_id=job_id,
        mode=mode if mode in ("people", "posts", "jobs") else "people",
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


def upsert_post_result(job_id: str, post: HiringPostResult) -> None:
    with _connect() as conn:
        conn.execute(
            """
            INSERT INTO post_results (
                job_id, post_key, author_name, author_headline, author_url,
                post_url, posted_text, role_title, experience,
                email, emails_json, apply_link, all_links_json,
                is_hiring, post_text, has_contact_info, status, checked_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(job_id, post_key) DO UPDATE SET
                author_name = excluded.author_name,
                author_headline = excluded.author_headline,
                author_url = excluded.author_url,
                post_url = excluded.post_url,
                posted_text = excluded.posted_text,
                role_title = excluded.role_title,
                experience = excluded.experience,
                email = excluded.email,
                emails_json = excluded.emails_json,
                apply_link = excluded.apply_link,
                all_links_json = excluded.all_links_json,
                is_hiring = excluded.is_hiring,
                post_text = excluded.post_text,
                has_contact_info = excluded.has_contact_info,
                status = excluded.status,
                checked_at = excluded.checked_at
            """,
            (
                job_id,
                post.post_key,
                post.author_name,
                post.author_headline,
                post.author_url,
                post.post_url,
                post.posted_text,
                post.role_title,
                post.experience,
                post.email,
                json.dumps(post.emails, ensure_ascii=False),
                post.apply_link,
                json.dumps(post.all_links, ensure_ascii=False),
                1 if post.is_hiring else 0,
                post.post_text,
                1 if post.has_contact_info else 0,
                post.status,
                post.checked_at,
            ),
        )
        conn.commit()


def upsert_job_result(job_id: str, job: MatchedJobResult) -> None:
    with _connect() as conn:
        conn.execute(
            """
            INSERT INTO job_results (
                job_id, job_key, linkedin_job_id, title, company, company_url,
                location, workplace_type, employment_type, posted_text,
                experience_required, experience_min, experience_max, experience_fit,
                required_skills_json, matching_skills_json, missing_skills_json,
                skill_match_pct, experience_match_pct, match_score,
                description, linkedin_job_url, apply_url, is_easy_apply,
                hiring_manager_name, hiring_manager_title, hiring_manager_url,
                hiring_team_json, emails_json, applicant_count_text,
                has_contact_info, checked_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(job_id, job_key) DO UPDATE SET
                linkedin_job_id = excluded.linkedin_job_id,
                title = excluded.title,
                company = excluded.company,
                company_url = excluded.company_url,
                location = excluded.location,
                workplace_type = excluded.workplace_type,
                employment_type = excluded.employment_type,
                posted_text = excluded.posted_text,
                experience_required = excluded.experience_required,
                experience_min = excluded.experience_min,
                experience_max = excluded.experience_max,
                experience_fit = excluded.experience_fit,
                required_skills_json = excluded.required_skills_json,
                matching_skills_json = excluded.matching_skills_json,
                missing_skills_json = excluded.missing_skills_json,
                skill_match_pct = excluded.skill_match_pct,
                experience_match_pct = excluded.experience_match_pct,
                match_score = excluded.match_score,
                description = excluded.description,
                linkedin_job_url = excluded.linkedin_job_url,
                apply_url = excluded.apply_url,
                is_easy_apply = excluded.is_easy_apply,
                hiring_manager_name = excluded.hiring_manager_name,
                hiring_manager_title = excluded.hiring_manager_title,
                hiring_manager_url = excluded.hiring_manager_url,
                hiring_team_json = excluded.hiring_team_json,
                emails_json = excluded.emails_json,
                applicant_count_text = excluded.applicant_count_text,
                has_contact_info = excluded.has_contact_info,
                checked_at = excluded.checked_at
            """,
            (
                job_id,
                job.job_key,
                job.linkedin_job_id,
                job.title,
                job.company,
                job.company_url,
                job.location,
                job.workplace_type,
                job.employment_type,
                job.posted_text,
                job.experience_required,
                job.experience_min,
                job.experience_max,
                job.experience_fit,
                json.dumps(job.required_skills, ensure_ascii=False),
                json.dumps(job.matching_skills, ensure_ascii=False),
                json.dumps(job.missing_skills, ensure_ascii=False),
                job.skill_match_pct,
                job.experience_match_pct,
                job.match_score,
                job.description,
                job.linkedin_job_url,
                job.apply_url,
                1 if job.is_easy_apply else 0,
                job.hiring_manager_name,
                job.hiring_manager_title,
                job.hiring_manager_url,
                json.dumps([m.model_dump() for m in job.hiring_team], ensure_ascii=False),
                json.dumps(job.emails, ensure_ascii=False),
                job.applicant_count_text,
                1 if job.has_contact_info else 0,
                job.checked_at,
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
    row_keys = row.keys()
    mode_raw = row["mode"] if "mode" in row_keys else "people"
    mode = mode_raw if mode_raw in ("people", "posts", "jobs") else "people"
    return RunSummary(
        job_id=row["job_id"],
        mode=mode,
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


def _row_to_post_result(row: sqlite3.Row) -> HiringPostResult:
    try:
        emails = json.loads(row["emails_json"] or "[]")
        if not isinstance(emails, list):
            emails = []
    except json.JSONDecodeError:
        emails = []
    try:
        all_links = json.loads(row["all_links_json"] or "[]")
        if not isinstance(all_links, list):
            all_links = []
    except json.JSONDecodeError:
        all_links = []

    return HiringPostResult(
        post_key=row["post_key"],
        author_name=row["author_name"] or "Unknown Author",
        author_headline=row["author_headline"] or "",
        author_url=row["author_url"],
        post_url=row["post_url"],
        posted_text=row["posted_text"] or "",
        role_title=row["role_title"],
        experience=row["experience"],
        email=row["email"],
        emails=[str(e) for e in emails if e],
        apply_link=row["apply_link"],
        all_links=[str(u) for u in all_links if u],
        is_hiring=bool(row["is_hiring"]),
        post_text=row["post_text"] or "",
        has_contact_info=bool(row["has_contact_info"]),
        status=row["status"],
        checked_at=row["checked_at"],
    )


def _safe_json_list(raw: Any) -> list[Any]:
    try:
        parsed = json.loads(raw or "[]")
        return parsed if isinstance(parsed, list) else []
    except (json.JSONDecodeError, TypeError):
        return []


def _row_to_job_result(row: sqlite3.Row) -> MatchedJobResult:
    team_raw = _safe_json_list(row["hiring_team_json"])
    hiring_team: list[HiringTeamMember] = []
    for item in team_raw:
        if isinstance(item, dict) and item.get("name"):
            hiring_team.append(
                HiringTeamMember(
                    name=str(item.get("name", "")),
                    title=str(item.get("title", "") or ""),
                    linkedin_url=item.get("linkedin_url") or None,
                )
            )
    return MatchedJobResult(
        job_key=row["job_key"],
        linkedin_job_id=row["linkedin_job_id"] or "",
        title=row["title"] or "",
        company=row["company"] or "",
        company_url=row["company_url"],
        location=row["location"] or "",
        workplace_type=row["workplace_type"] or "Unknown",
        employment_type=row["employment_type"] or "",
        posted_text=row["posted_text"] or "",
        experience_required=row["experience_required"] or "",
        experience_min=row["experience_min"],
        experience_max=row["experience_max"],
        experience_fit=row["experience_fit"] or "unspecified",
        required_skills=[str(s) for s in _safe_json_list(row["required_skills_json"]) if s],
        matching_skills=[str(s) for s in _safe_json_list(row["matching_skills_json"]) if s],
        missing_skills=[str(s) for s in _safe_json_list(row["missing_skills_json"]) if s],
        skill_match_pct=int(row["skill_match_pct"] or 0),
        experience_match_pct=int(row["experience_match_pct"] or 0),
        match_score=int(row["match_score"] or 0),
        description=row["description"] or "",
        linkedin_job_url=row["linkedin_job_url"] or "",
        apply_url=row["apply_url"],
        is_easy_apply=bool(row["is_easy_apply"]),
        hiring_manager_name=row["hiring_manager_name"],
        hiring_manager_title=row["hiring_manager_title"],
        hiring_manager_url=row["hiring_manager_url"],
        hiring_team=hiring_team,
        emails=[str(e) for e in _safe_json_list(row["emails_json"]) if e],
        applicant_count_text=row["applicant_count_text"] or "",
        has_contact_info=bool(row["has_contact_info"]),
        checked_at=row["checked_at"],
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
        post_rows = conn.execute(
            "SELECT * FROM post_results WHERE job_id = ? ORDER BY id ASC",
            (job_id,),
        ).fetchall()
        job_rows = conn.execute(
            "SELECT * FROM job_results WHERE job_id = ? ORDER BY match_score DESC, id ASC",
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
        post_results=[_row_to_post_result(r) for r in post_rows],
        job_results=[_row_to_job_result(r) for r in job_rows],
        logs=[LogEntry(level=r["level"], message=r["message"], timestamp=r["timestamp"]) for r in log_rows],
    )


def delete_run(job_id: str) -> bool:
    with _connect() as conn:
        cursor = conn.execute("DELETE FROM runs WHERE job_id = ?", (job_id,))
        conn.commit()
        return cursor.rowcount > 0


def list_saved_posts(limit: int = 500) -> list[SavedHiringPost]:
    """Return deduplicated hiring posts collected across all past runs, newest first."""
    with _connect() as conn:
        rows = conn.execute(
            """
            SELECT p.*, COALESCE(r.query, '') AS source_query
            FROM post_results p
            LEFT JOIN runs r ON r.job_id = p.job_id
            ORDER BY p.checked_at DESC, p.id DESC
            """,
        ).fetchall()

    grouped: dict[str, dict[str, Any]] = {}
    for row in rows:
        key = row["post_key"]
        checked_at = row["checked_at"]
        if key not in grouped:
            base = _row_to_post_result(row)
            grouped[key] = {
                "post": base,
                "job_id": row["job_id"],
                "source_query": row["source_query"] or "",
                "first_seen_at": checked_at,
                "last_seen_at": checked_at,
                "seen_count": 1,
            }
        else:
            entry = grouped[key]
            entry["seen_count"] += 1
            if checked_at and checked_at < entry["first_seen_at"]:
                entry["first_seen_at"] = checked_at
            # Backfill missing fields from older snapshots if newer run missed them.
            existing: HiringPostResult = entry["post"]
            candidate = _row_to_post_result(row)
            if not existing.post_url and candidate.post_url:
                existing.post_url = candidate.post_url
            if not existing.apply_link and candidate.apply_link:
                existing.apply_link = candidate.apply_link
            if not existing.experience and candidate.experience:
                existing.experience = candidate.experience
            if not existing.email and candidate.email:
                existing.email = candidate.email
                existing.emails = candidate.emails

    items = [
        SavedHiringPost(
            **entry["post"].model_dump(),
            job_id=entry["job_id"],
            source_query=entry["source_query"],
            first_seen_at=entry["first_seen_at"],
            last_seen_at=entry["last_seen_at"],
            seen_count=entry["seen_count"],
        )
        for entry in grouped.values()
    ]
    return items[:limit]


def delete_saved_post(post_key: str) -> bool:
    with _connect() as conn:
        cursor = conn.execute("DELETE FROM post_results WHERE post_key = ?", (post_key,))
        conn.commit()
        return cursor.rowcount > 0


def list_visited_links() -> list[dict[str, str]]:
    with _connect() as conn:
        rows = conn.execute(
            "SELECT url, kind, clicked_at FROM visited_links ORDER BY clicked_at DESC",
        ).fetchall()
    return [
        {"url": row["url"], "kind": row["kind"], "clicked_at": row["clicked_at"]}
        for row in rows
    ]


def mark_link_visited(url: str, kind: str = "apply") -> dict[str, str]:
    cleaned_url = url.strip()
    cleaned_kind = "post" if kind == "post" else "apply"
    ts = utc_now_iso()
    with _connect() as conn:
        conn.execute(
            """
            INSERT INTO visited_links (url, kind, clicked_at)
            VALUES (?, ?, ?)
            ON CONFLICT(url) DO UPDATE SET
                kind = excluded.kind,
                clicked_at = excluded.clicked_at
            """,
            (cleaned_url, cleaned_kind, ts),
        )
        conn.commit()
    return {"url": cleaned_url, "kind": cleaned_kind, "clicked_at": ts}


def export_saved_posts_csv(only_with_contact: bool = False) -> tuple[str, str]:
    posts = list_saved_posts(limit=5000)
    rows = [p for p in posts if p.has_contact_info] if only_with_contact else posts
    output = io.StringIO()
    fieldnames = [
        "Experience",
        "Apply Link",
        "Email",
        "All Emails",
        "Post URL",
        "Role Title",
        "Source Query",
        "Seen Count",
        "First Seen At",
        "Last Seen At",
    ]
    writer = csv.DictWriter(output, fieldnames=fieldnames)
    writer.writeheader()
    for p in rows:
        writer.writerow(
            {
                "Experience": p.experience or "",
                "Apply Link": p.apply_link or "",
                "Email": p.email or "",
                "All Emails": ", ".join(p.emails),
                "Post URL": p.post_url or "",
                "Role Title": p.role_title or "",
                "Source Query": p.source_query,
                "Seen Count": p.seen_count,
                "First Seen At": p.first_seen_at,
                "Last Seen At": p.last_seen_at,
            }
        )
    suffix = "contacts" if only_with_contact else "all"
    filename = f"linkedin_saved_hiring_posts_{suffix}.csv"
    return filename, "\ufeff" + output.getvalue()


def export_saved_posts_json(only_with_contact: bool = False) -> tuple[str, str]:
    posts = list_saved_posts(limit=5000)
    rows = [p.model_dump() for p in posts if (p.has_contact_info if only_with_contact else True)]
    payload = {
        "total": len(rows),
        "only_with_contact": only_with_contact,
        "posts": rows,
    }
    suffix = "contacts" if only_with_contact else "all"
    filename = f"linkedin_saved_hiring_posts_{suffix}.json"
    return filename, json.dumps(payload, indent=2, ensure_ascii=False)


def list_saved_jobs(limit: int = 500) -> list[SavedMatchedJob]:
    """Return deduplicated matched jobs across all past job-scan runs, sorted by recency then match score."""
    with _connect() as conn:
        rows = conn.execute(
            """
            SELECT j.*, COALESCE(r.query, '') AS source_query
            FROM job_results j
            LEFT JOIN runs r ON r.job_id = j.job_id
            ORDER BY j.checked_at DESC, j.match_score DESC, j.id DESC
            """,
        ).fetchall()

    grouped: dict[str, dict[str, Any]] = {}
    for row in rows:
        key = row["job_key"]
        checked_at = row["checked_at"]
        if key not in grouped:
            grouped[key] = {
                "job": _row_to_job_result(row),
                "job_id": row["job_id"],
                "source_query": row["source_query"] or "",
                "first_seen_at": checked_at,
                "last_seen_at": checked_at,
                "seen_count": 1,
            }
        else:
            entry = grouped[key]
            entry["seen_count"] += 1
            if checked_at and checked_at < entry["first_seen_at"]:
                entry["first_seen_at"] = checked_at
            existing: MatchedJobResult = entry["job"]
            candidate = _row_to_job_result(row)
            if not existing.hiring_manager_url and candidate.hiring_manager_url:
                existing.hiring_manager_name = candidate.hiring_manager_name
                existing.hiring_manager_title = candidate.hiring_manager_title
                existing.hiring_manager_url = candidate.hiring_manager_url
                existing.hiring_team = candidate.hiring_team
            if not existing.apply_url and candidate.apply_url:
                existing.apply_url = candidate.apply_url
            if not existing.emails and candidate.emails:
                existing.emails = candidate.emails

    items = [
        SavedMatchedJob(
            **entry["job"].model_dump(),
            job_id=entry["job_id"],
            source_query=entry["source_query"],
            first_seen_at=entry["first_seen_at"],
            last_seen_at=entry["last_seen_at"],
            seen_count=entry["seen_count"],
        )
        for entry in grouped.values()
    ]
    return items[:limit]


def delete_saved_job(job_key: str) -> bool:
    with _connect() as conn:
        cursor = conn.execute("DELETE FROM job_results WHERE job_key = ?", (job_key,))
        conn.commit()
        return cursor.rowcount > 0


def _write_jobs_csv(jobs: list[MatchedJobResult]) -> str:
    output = io.StringIO()
    fieldnames = [
        "Match %",
        "Skill Match %",
        "Experience Match %",
        "Experience Fit",
        "Job Title",
        "Company",
        "Location",
        "Workplace Type",
        "Posted Date",
        "Experience Required",
        "Matching Skills",
        "Missing Skills",
        "All Required Skills",
        "Hiring Manager / Recruiter",
        "Hiring Manager Role",
        "Hiring Manager LinkedIn",
        "Emails",
        "Easy Apply",
        "Direct Apply URL",
        "LinkedIn Job URL",
        "Job Description",
        "Checked At",
    ]
    writer = csv.DictWriter(output, fieldnames=fieldnames)
    writer.writeheader()
    for j in jobs:
        writer.writerow(
            {
                "Match %": j.match_score,
                "Skill Match %": j.skill_match_pct,
                "Experience Match %": j.experience_match_pct,
                "Experience Fit": j.experience_fit,
                "Job Title": j.title,
                "Company": j.company,
                "Location": j.location,
                "Workplace Type": j.workplace_type,
                "Posted Date": j.posted_text,
                "Experience Required": j.experience_required,
                "Matching Skills": ", ".join(j.matching_skills),
                "Missing Skills": ", ".join(j.missing_skills),
                "All Required Skills": ", ".join(j.required_skills),
                "Hiring Manager / Recruiter": j.hiring_manager_name or "",
                "Hiring Manager Role": j.hiring_manager_title or "",
                "Hiring Manager LinkedIn": j.hiring_manager_url or "",
                "Emails": ", ".join(j.emails),
                "Easy Apply": "Yes" if j.is_easy_apply else "No",
                "Direct Apply URL": j.apply_url or "",
                "LinkedIn Job URL": j.linkedin_job_url,
                "Job Description": j.description[:4000],
                "Checked At": j.checked_at,
            }
        )
    return "\ufeff" + output.getvalue()


def export_saved_jobs_csv(only_with_contact: bool = False) -> tuple[str, str]:
    jobs = list_saved_jobs(limit=5000)
    rows = [j for j in jobs if j.has_contact_info] if only_with_contact else jobs
    suffix = "hiring_team" if only_with_contact else "all"
    return f"linkedin_saved_matched_jobs_{suffix}.csv", _write_jobs_csv(rows)


def export_saved_jobs_json(only_with_contact: bool = False) -> tuple[str, str]:
    jobs = list_saved_jobs(limit=5000)
    rows = [j.model_dump() for j in jobs if (j.has_contact_info if only_with_contact else True)]
    payload = {"total": len(rows), "only_with_contact": only_with_contact, "jobs": rows}
    suffix = "hiring_team" if only_with_contact else "all"
    return f"linkedin_saved_matched_jobs_{suffix}.json", json.dumps(payload, indent=2, ensure_ascii=False)


def export_run_csv(job_id: str, only_with_contact: bool = False) -> Optional[tuple[str, str]]:
    run = get_run(job_id)
    if not run:
        return None

    output = io.StringIO()
    safe_slug = "".join(c if c.isalnum() or c in ("-", "_") else "_" for c in run.query.lower()).strip("_")[:40]

    if run.mode == "jobs":
        rows = [j for j in run.job_results if j.has_contact_info] if only_with_contact else run.job_results
        suffix = "matched_jobs_hiring_team" if only_with_contact else "matched_jobs_all"
        filename = f"linkedin_jobs_{safe_slug or 'run'}_{suffix}_{job_id[:8]}.csv"
        return filename, _write_jobs_csv(rows)

    if run.mode == "posts":
        rows = [r for r in run.post_results if r.has_contact_info] if only_with_contact else run.post_results
        fieldnames = [
            "Role Title",
            "Experience",
            "Email",
            "All Emails",
            "Apply Link",
            "Author",
            "Author Headline",
            "Posted",
            "Is Hiring",
            "Post URL",
            "Post Text",
            "Checked At",
        ]
        writer = csv.DictWriter(output, fieldnames=fieldnames)
        writer.writeheader()
        for r in rows:
            writer.writerow(
                {
                    "Role Title": r.role_title or "",
                    "Experience": r.experience or "",
                    "Email": r.email or "",
                    "All Emails": ", ".join(r.emails),
                    "Apply Link": r.apply_link or "",
                    "Author": r.author_name,
                    "Author Headline": r.author_headline,
                    "Posted": r.posted_text,
                    "Is Hiring": "Yes" if r.is_hiring else "No",
                    "Post URL": r.post_url or "",
                    "Post Text": r.post_text,
                    "Checked At": r.checked_at,
                }
            )
        suffix = "hiring_posts_contacts" if only_with_contact else "hiring_posts_all"
        filename = f"linkedin_posts_{safe_slug or 'run'}_{suffix}_{job_id[:8]}.csv"
        return filename, "\ufeff" + output.getvalue()

    rows = [r for r in run.results if r.has_contact_info] if only_with_contact else run.results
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
    suffix = "contacts" if only_with_contact else "all_checked"
    filename = f"linkedin_{safe_slug or 'run'}_{suffix}_{job_id[:8]}.csv"
    # Include UTF-8 BOM so Excel opens international characters properly.
    return filename, "\ufeff" + output.getvalue()


def export_run_json(job_id: str, only_with_contact: bool = False) -> Optional[tuple[str, str]]:
    run = get_run(job_id)
    if not run:
        return None

    safe_slug = "".join(c if c.isalnum() or c in ("-", "_") else "_" for c in run.query.lower()).strip("_")[:40]
    if run.mode == "jobs":
        rows = [j.model_dump() for j in run.job_results if (j.has_contact_info if only_with_contact else True)]
        payload = {
            "job_id": run.job_id,
            "mode": run.mode,
            "query": run.query,
            "status": run.status,
            "started_at": run.started_at,
            "finished_at": run.finished_at,
            "only_with_contact": only_with_contact,
            "checked_count": run.checked_count,
            "found_count": run.found_count,
            "job_results": rows,
        }
        suffix = "matched_jobs_hiring_team" if only_with_contact else "matched_jobs_all"
        filename = f"linkedin_jobs_{safe_slug or 'run'}_{suffix}_{job_id[:8]}.json"
        return filename, json.dumps(payload, indent=2, ensure_ascii=False)

    if run.mode == "posts":
        rows = [r.model_dump() for r in run.post_results if (r.has_contact_info if only_with_contact else True)]
        payload = {
            "job_id": run.job_id,
            "mode": run.mode,
            "query": run.query,
            "status": run.status,
            "started_at": run.started_at,
            "finished_at": run.finished_at,
            "only_with_contact": only_with_contact,
            "checked_count": run.checked_count,
            "found_count": run.found_count,
            "post_results": rows,
        }
        suffix = "hiring_posts_contacts" if only_with_contact else "hiring_posts_all"
        filename = f"linkedin_posts_{safe_slug or 'run'}_{suffix}_{job_id[:8]}.json"
        return filename, json.dumps(payload, indent=2, ensure_ascii=False)

    rows = [r.model_dump() for r in run.results if (r.has_contact_info if only_with_contact else True)]
    payload = {
        "job_id": run.job_id,
        "mode": run.mode,
        "query": run.query,
        "status": run.status,
        "started_at": run.started_at,
        "finished_at": run.finished_at,
        "only_with_contact": only_with_contact,
        "checked_count": run.checked_count,
        "found_count": run.found_count,
        "results": rows,
    }
    suffix = "contacts" if only_with_contact else "all_checked"
    filename = f"linkedin_{safe_slug or 'run'}_{suffix}_{job_id[:8]}.json"
    return filename, json.dumps(payload, indent=2, ensure_ascii=False)


# ---------------------------------------------------------------------------
# Past 24 Hours Matching Jobs Storage Helpers
# ---------------------------------------------------------------------------

def _row_to_fresh_job_summary(row: sqlite3.Row) -> FreshJobRunSummary:
    return FreshJobRunSummary(
        run_id=row["run_id"],
        role=row["role"],
        min_experience=float(row["min_experience"]),
        max_experience=float(row["max_experience"]),
        hours=int(row["hours"]),
        location=row["location"],
        strict_title_match=bool(row["strict_title_match"]),
        exp_mode=row["exp_mode"],
        small_orgs_only=bool(row["small_orgs_only"]),
        status=row["status"],
        total_fetched=int(row["total_fetched"]),
        within_hours_count=int(row["within_hours_count"]),
        matched_count=int(row["matched_count"]),
        small_org_count=int(row["small_org_count"]),
        error_message=row["error_message"],
        started_at=row["started_at"],
        finished_at=row["finished_at"],
    )


def create_fresh_job_run(
    *,
    run_id: str,
    role: str,
    min_experience: float,
    max_experience: float,
    hours: int,
    location: str,
    strict_title_match: bool,
    exp_mode: str,
    small_orgs_only: bool,
) -> FreshJobRunSummary:
    now = utc_now_iso()
    with _connect() as conn:
        conn.execute(
            """
            INSERT INTO fresh_job_runs (
                run_id, role, min_experience, max_experience, hours, location,
                strict_title_match, exp_mode, small_orgs_only, status, started_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?)
            """,
            (
                run_id, role, min_experience, max_experience, hours, location,
                1 if strict_title_match else 0, exp_mode, 1 if small_orgs_only else 0, now,
            ),
        )
        conn.commit()
    return FreshJobRunSummary(
        run_id=run_id,
        role=role,
        min_experience=min_experience,
        max_experience=max_experience,
        hours=hours,
        location=location,
        strict_title_match=strict_title_match,
        exp_mode=exp_mode,  # type: ignore[arg-type]
        small_orgs_only=small_orgs_only,
        status="running",
        started_at=now,
    )


def update_fresh_job_run(
    run_id: str,
    *,
    status: Optional[str] = None,
    total_fetched: Optional[int] = None,
    within_hours_count: Optional[int] = None,
    matched_count: Optional[int] = None,
    small_org_count: Optional[int] = None,
    source_stats: Optional[list[FreshJobSourceStat]] = None,
    logs: Optional[list[LogEntry]] = None,
    error_message: Optional[str] = None,
    finished_at: Optional[str] = None,
) -> None:
    fields: list[str] = []
    values: list[Any] = []
    if status is not None:
        fields.append("status = ?")
        values.append(status)
    if total_fetched is not None:
        fields.append("total_fetched = ?")
        values.append(total_fetched)
    if within_hours_count is not None:
        fields.append("within_hours_count = ?")
        values.append(within_hours_count)
    if matched_count is not None:
        fields.append("matched_count = ?")
        values.append(matched_count)
    if small_org_count is not None:
        fields.append("small_org_count = ?")
        values.append(small_org_count)
    if source_stats is not None:
        fields.append("source_stats_json = ?")
        values.append(json.dumps([s.model_dump() for s in source_stats], ensure_ascii=False))
    if logs is not None:
        fields.append("logs_json = ?")
        values.append(json.dumps([l.model_dump() for l in logs], ensure_ascii=False))
    if error_message is not None:
        fields.append("error_message = ?")
        values.append(error_message)
    if finished_at is not None:
        fields.append("finished_at = ?")
        values.append(finished_at)
    if not fields:
        return
    values.append(run_id)
    with _connect() as conn:
        conn.execute(f"UPDATE fresh_job_runs SET {', '.join(fields)} WHERE run_id = ?", values)
        conn.commit()


def upsert_fresh_job_result(run_id: str, item: FreshJobResult) -> None:
    with _connect() as conn:
        conn.execute(
            """
            INSERT INTO fresh_job_results (run_id, job_key, payload_json, match_score, age_hours)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(run_id, job_key) DO UPDATE SET
                payload_json = excluded.payload_json,
                match_score = excluded.match_score,
                age_hours = excluded.age_hours
            """,
            (run_id, item.job_key, json.dumps(item.model_dump(), ensure_ascii=False), item.match_score, item.age_hours),
        )
        conn.commit()


def list_fresh_job_runs(limit: int = 50) -> list[FreshJobRunSummary]:
    with _connect() as conn:
        rows = conn.execute(
            "SELECT * FROM fresh_job_runs ORDER BY started_at DESC LIMIT ?",
            (limit,),
        ).fetchall()
    return [_row_to_fresh_job_summary(r) for r in rows]


def get_fresh_job_run(run_id: str) -> Optional[FreshJobRunDetail]:
    with _connect() as conn:
        row = conn.execute("SELECT * FROM fresh_job_runs WHERE run_id = ?", (run_id,)).fetchone()
        if not row:
            return None
        res_rows = conn.execute(
            "SELECT payload_json FROM fresh_job_results WHERE run_id = ? ORDER BY match_score DESC, age_hours ASC",
            (run_id,),
        ).fetchall()
    summary = _row_to_fresh_job_summary(row)
    results = [FreshJobResult(**json.loads(r["payload_json"])) for r in res_rows]
    results.sort(key=lambda x: (not x.is_matched, -x.match_score, x.age_hours))
    stats = [FreshJobSourceStat(**x) for x in _safe_json_list(row["source_stats_json"]) if isinstance(x, dict)]
    logs = [LogEntry(**x) for x in _safe_json_list(row["logs_json"]) if isinstance(x, dict)]
    return FreshJobRunDetail(**summary.model_dump(), source_stats=stats, results=results, logs=logs)


def delete_fresh_job_run(run_id: str) -> bool:
    with _connect() as conn:
        cursor = conn.execute("DELETE FROM fresh_job_runs WHERE run_id = ?", (run_id,))
        conn.commit()
        return cursor.rowcount > 0


def export_fresh_job_run_csv(run_id: str) -> Optional[tuple[str, str]]:
    run = get_fresh_job_run(run_id)
    if not run:
        return None
    output = io.StringIO()
    writer = csv.writer(output)
    writer.writerow([
        "Matched", "Filter Reasons", "Title", "Company", "Org Size", "Org Signal", "Experience Required", "Exp Status",
        "Match Score", "Location", "Workplace", "Source", "Age (hrs)", "Posted At",
        "Salary", "Emails", "Matching Skills", "Apply URL", "Original URL",
    ])
    for j in run.results:
        writer.writerow([
            "Yes" if j.is_matched else "No", "; ".join(j.unmatched_reasons),
            j.title, j.company, j.org_size, j.org_size_reason, j.experience_required,
            j.experience_match_status, j.match_score, j.location, j.workplace_type,
            j.source_label or j.source, j.age_hours, j.posted_at, j.salary,
            "; ".join(j.emails), "; ".join(j.matching_skills), j.apply_url, j.original_url,
        ])
    slug = "".join(c if c.isalnum() or c in ("-", "_") else "_" for c in run.role.lower()).strip("_")[:40]
    filename = f"fresh_jobs_{slug or 'run'}_{run.hours}h_{run.run_id[:8]}.csv"
    return filename, "\ufeff" + output.getvalue()


def export_fresh_job_run_json(run_id: str) -> Optional[tuple[str, str]]:
    run = get_fresh_job_run(run_id)
    if not run:
        return None
    slug = "".join(c if c.isalnum() or c in ("-", "_") else "_" for c in run.role.lower()).strip("_")[:40]
    filename = f"fresh_jobs_{slug or 'run'}_{run.hours}h_{run.run_id[:8]}.json"
    return filename, json.dumps(run.model_dump(), indent=2, ensure_ascii=False)


# ---------------------------------------------------------------------------
# Naukri Scraper & Auto-Apply Storage
# ---------------------------------------------------------------------------

def _row_to_naukri_summary(row: sqlite3.Row) -> NaukriRunSummary:
    return NaukriRunSummary(
        run_id=row["run_id"],
        role=row["role"],
        location=row["location"],
        min_experience=int(row["min_experience"]),
        max_experience=int(row["max_experience"]),
        freshness_days=int(row["freshness_days"]),
        mode=row["mode"],
        status=row["status"],
        scraped_count=int(row["scraped_count"]),
        matched_count=int(row["matched_count"]),
        applied_count=int(row["applied_count"]),
        review_count=int(row["review_count"]),
        external_count=int(row["external_count"]),
        skipped_count=int(row["skipped_count"]),
        failed_count=int(row["failed_count"]),
        error_message=row["error_message"],
        latest_screenshot_b64=row["latest_screenshot_b64"],
        started_at=row["started_at"],
        finished_at=row["finished_at"],
    )


def create_naukri_run(
    *,
    run_id: str,
    role: str,
    location: str,
    min_experience: int,
    max_experience: int,
    freshness_days: int,
    mode: str,
    filters: dict[str, Any],
) -> NaukriRunSummary:
    started_at = utc_now_iso()
    with _connect() as conn:
        conn.execute(
            """
            INSERT INTO naukri_runs (
                run_id, role, location, min_experience, max_experience, freshness_days,
                mode, status, filters_json, started_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?, ?)
            """,
            (
                run_id, role, location, min_experience, max_experience, freshness_days,
                mode, json.dumps(filters, ensure_ascii=False), started_at,
            ),
        )
        conn.commit()
        row = conn.execute("SELECT * FROM naukri_runs WHERE run_id = ?", (run_id,)).fetchone()
    return _row_to_naukri_summary(row)


def update_naukri_run(
    run_id: str,
    *,
    status: Optional[str] = None,
    scraped_count: Optional[int] = None,
    matched_count: Optional[int] = None,
    applied_count: Optional[int] = None,
    review_count: Optional[int] = None,
    external_count: Optional[int] = None,
    skipped_count: Optional[int] = None,
    failed_count: Optional[int] = None,
    error_message: Optional[str] = None,
    latest_screenshot_b64: Optional[str] = None,
    log_entry: Optional[LogEntry] = None,
    finished_at: Optional[str] = None,
) -> None:
    with _connect() as conn:
        sets: list[str] = []
        vals: list[Any] = []
        for col, val in (
            ("status", status),
            ("scraped_count", scraped_count),
            ("matched_count", matched_count),
            ("applied_count", applied_count),
            ("review_count", review_count),
            ("external_count", external_count),
            ("skipped_count", skipped_count),
            ("failed_count", failed_count),
            ("error_message", error_message),
            ("latest_screenshot_b64", latest_screenshot_b64),
            ("finished_at", finished_at),
        ):
            if val is not None:
                sets.append(f"{col} = ?")
                vals.append(val)
        if log_entry is not None:
            row = conn.execute("SELECT logs_json FROM naukri_runs WHERE run_id = ?", (run_id,)).fetchone()
            logs = _safe_json_list(row["logs_json"]) if row else []
            logs.append(log_entry.model_dump())
            if len(logs) > 400:
                logs = logs[-400:]
            sets.append("logs_json = ?")
            vals.append(json.dumps(logs, ensure_ascii=False))
        if not sets:
            return
        vals.append(run_id)
        conn.execute(f"UPDATE naukri_runs SET {', '.join(sets)} WHERE run_id = ?", tuple(vals))
        conn.commit()


def upsert_naukri_job(run_id: str, item: NaukriJobItem) -> None:
    with _connect() as conn:
        conn.execute(
            """
            INSERT INTO naukri_jobs (run_id, naukri_job_id, payload_json, match_score, status)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(run_id, naukri_job_id) DO UPDATE SET
                payload_json = excluded.payload_json,
                match_score = excluded.match_score,
                status = excluded.status
            """,
            (run_id, item.naukri_job_id, json.dumps(item.model_dump(), ensure_ascii=False), item.match_score, item.status),
        )
        conn.commit()


def upsert_naukri_application(item: NaukriJobItem, notes: str = "") -> None:
    with _connect() as conn:
        conn.execute(
            """
            INSERT INTO naukri_applications (
                naukri_job_id, title, company, location, jd_url, external_url,
                apply_type, status, answers_json, notes, error_message, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(naukri_job_id) DO UPDATE SET
                title = excluded.title,
                company = excluded.company,
                location = excluded.location,
                jd_url = excluded.jd_url,
                external_url = COALESCE(excluded.external_url, naukri_applications.external_url),
                apply_type = excluded.apply_type,
                status = excluded.status,
                answers_json = excluded.answers_json,
                notes = excluded.notes,
                error_message = excluded.error_message,
                updated_at = excluded.updated_at
            """,
            (
                item.naukri_job_id,
                item.title,
                item.company,
                item.location,
                item.jd_url,
                item.external_url,
                item.apply_type,
                item.status,
                json.dumps([a.model_dump() for a in item.answers], ensure_ascii=False),
                notes,
                item.error_message,
                item.checked_at or utc_now_iso(),
            ),
        )
        conn.commit()


def list_applied_naukri_job_ids() -> set[str]:
    with _connect() as conn:
        rows = conn.execute(
            "SELECT naukri_job_id FROM naukri_applications WHERE status IN ('applied')"
        ).fetchall()
    return {str(r["naukri_job_id"]) for r in rows}


def list_naukri_applications(limit: int = 200) -> list[NaukriApplicationRecord]:
    with _connect() as conn:
        rows = conn.execute(
            "SELECT * FROM naukri_applications ORDER BY updated_at DESC LIMIT ?",
            (limit,),
        ).fetchall()
    out: list[NaukriApplicationRecord] = []
    for r in rows:
        ans = [NaukriAnswerAudit(**a) for a in _safe_json_list(r["answers_json"]) if isinstance(a, dict)]
        out.append(
            NaukriApplicationRecord(
                naukri_job_id=r["naukri_job_id"],
                title=r["title"],
                company=r["company"],
                location=r["location"],
                jd_url=r["jd_url"],
                external_url=r["external_url"],
                apply_type=r["apply_type"],
                status=r["status"],
                answers=ans,
                notes=r["notes"],
                error_message=r["error_message"],
                updated_at=r["updated_at"],
            )
        )
    return out


def delete_naukri_application(naukri_job_id: str) -> bool:
    with _connect() as conn:
        cursor = conn.execute("DELETE FROM naukri_applications WHERE naukri_job_id = ?", (naukri_job_id,))
        conn.commit()
        return cursor.rowcount > 0


def list_naukri_runs(limit: int = 40) -> list[NaukriRunSummary]:
    with _connect() as conn:
        rows = conn.execute(
            "SELECT * FROM naukri_runs ORDER BY started_at DESC LIMIT ?",
            (limit,),
        ).fetchall()
    return [_row_to_naukri_summary(r) for r in rows]


def get_naukri_run(run_id: str) -> Optional[NaukriRunDetail]:
    with _connect() as conn:
        row = conn.execute("SELECT * FROM naukri_runs WHERE run_id = ?", (run_id,)).fetchone()
        if not row:
            return None
        jrows = conn.execute(
            "SELECT payload_json FROM naukri_jobs WHERE run_id = ? ORDER BY match_score DESC",
            (run_id,),
        ).fetchall()
    summary = _row_to_naukri_summary(row)
    jobs = [NaukriJobItem(**json.loads(r["payload_json"])) for r in jrows]
    order = {"applied": 0, "ready_review": 1, "external_saved": 2, "matched": 3, "failed": 4, "discovered": 5, "skipped": 6}
    jobs.sort(key=lambda j: (order.get(j.status, 9), -j.match_score))
    filters = json.loads(row["filters_json"] or "{}") if row["filters_json"] else {}
    logs = [LogEntry(**x) for x in _safe_json_list(row["logs_json"]) if isinstance(x, dict)]
    return NaukriRunDetail(**summary.model_dump(), filters=filters, jobs=jobs, logs=logs)


def delete_naukri_run(run_id: str) -> bool:
    with _connect() as conn:
        cursor = conn.execute("DELETE FROM naukri_runs WHERE run_id = ?", (run_id,))
        conn.commit()
        return cursor.rowcount > 0


# ---------------------------------------------------------------------------
# Universal External Auto-Apply Storage
# ---------------------------------------------------------------------------

def _row_to_external_app(row: sqlite3.Row) -> ExternalApplicationRecord:
    fields = [ExternalFieldAudit(**x) for x in _safe_json_list(row["fields_json"]) if isinstance(x, dict)]
    logs = [LogEntry(**x) for x in _safe_json_list(row["logs_json"]) if isinstance(x, dict)]
    return ExternalApplicationRecord(
        app_id=row["app_id"],
        job_url=row["job_url"],
        platform=row["platform"],
        company=row["company"],
        job_title=row["job_title"],
        role=row["role"],
        status=row["status"],
        fields=fields,
        logs=logs,
        latest_screenshot_b64=row["latest_screenshot_b64"],
        error_message=row["error_message"],
        started_at=row["started_at"],
        finished_at=row["finished_at"],
    )


def create_external_app(
    *,
    app_id: str,
    job_url: str,
    platform: str,
    company: str,
    job_title: str,
    role: str,
) -> ExternalApplicationRecord:
    started_at = utc_now_iso()
    with _connect() as conn:
        conn.execute(
            """
            INSERT INTO external_applications (app_id, job_url, platform, company, job_title, role, status, started_at)
            VALUES (?, ?, ?, ?, ?, ?, 'running', ?)
            """,
            (app_id, job_url, platform, company, job_title, role, started_at),
        )
        conn.commit()
        row = conn.execute("SELECT * FROM external_applications WHERE app_id = ?", (app_id,)).fetchone()
    return _row_to_external_app(row)


def update_external_app(
    app_id: str,
    *,
    status: Optional[str] = None,
    platform: Optional[str] = None,
    fields: Optional[list[ExternalFieldAudit]] = None,
    log_entry: Optional[LogEntry] = None,
    latest_screenshot_b64: Optional[str] = None,
    error_message: Optional[str] = None,
    finished_at: Optional[str] = None,
) -> None:
    with _connect() as conn:
        sets: list[str] = []
        vals: list[Any] = []
        for col, val in (
            ("status", status),
            ("platform", platform),
            ("latest_screenshot_b64", latest_screenshot_b64),
            ("error_message", error_message),
            ("finished_at", finished_at),
        ):
            if val is not None:
                sets.append(f"{col} = ?")
                vals.append(val)
        if fields is not None:
            sets.append("fields_json = ?")
            vals.append(json.dumps([f.model_dump() for f in fields], ensure_ascii=False))
        if log_entry is not None:
            row = conn.execute("SELECT logs_json FROM external_applications WHERE app_id = ?", (app_id,)).fetchone()
            logs = _safe_json_list(row["logs_json"]) if row else []
            logs.append(log_entry.model_dump())
            if len(logs) > 300:
                logs = logs[-300:]
            sets.append("logs_json = ?")
            vals.append(json.dumps(logs, ensure_ascii=False))
        if not sets:
            return
        vals.append(app_id)
        conn.execute(f"UPDATE external_applications SET {', '.join(sets)} WHERE app_id = ?", tuple(vals))
        conn.commit()


def list_external_apps(limit: int = 50) -> list[ExternalApplicationRecord]:
    with _connect() as conn:
        rows = conn.execute(
            "SELECT * FROM external_applications ORDER BY started_at DESC LIMIT ?",
            (limit,),
        ).fetchall()
    return [_row_to_external_app(r) for r in rows]


def get_external_app(app_id: str) -> Optional[ExternalApplicationRecord]:
    with _connect() as conn:
        row = conn.execute("SELECT * FROM external_applications WHERE app_id = ?", (app_id,)).fetchone()
    return _row_to_external_app(row) if row else None


def delete_external_app(app_id: str) -> bool:
    with _connect() as conn:
        cursor = conn.execute("DELETE FROM external_applications WHERE app_id = ?", (app_id,))
        conn.commit()
        return cursor.rowcount > 0
