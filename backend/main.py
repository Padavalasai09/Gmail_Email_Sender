from __future__ import annotations

import asyncio
import hmac
import json
import os
import sys
import uuid
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal, Optional

if sys.platform == "win32":
    asyncio.set_event_loop_policy(asyncio.WindowsProactorEventLoopPolicy())

from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response, StreamingResponse

from models import (
    CandidateProfile,
    ContactResult,
    ExternalApplicationRecord,
    ExternalApplyStartRequest,
    ExternalFieldAudit,
    FreshJobResult,
    FreshJobRunDetail,
    FreshJobRunSummary,
    FreshJobSearchRequest,
    FreshJobSourceInfo,
    FreshJobSourceStat,
    HiringPostResult,
    JobActionResponse,
    JobScrapeRequest,
    LogEntry,
    LoginActionResponse,
    MatchedJobResult,
    NaukriApplicationRecord,
    NaukriJobItem,
    NaukriProfileRefreshRequest,
    NaukriRunDetail,
    NaukriRunSummary,
    NaukriSearchRequest,
    NaukriSessionStatus,
    PostScrapeRequest,
    QAEntry,
    RunDetail,
    RunSummary,
    SavedHiringPost,
    SavedMatchedJob,
    ScrapeRequest,
    SessionStatus,
    StartScrapeResponse,
    VisitedLinkRequest,
    WorkdayAppUpdateRequest,
    WorkdayApplicationDetail,
    WorkdayApplicationSummary,
    WorkdayStartRequest,
)
from scraper import BrowserManager, run_linkedin_job_scrape, run_linkedin_post_scrape, run_linkedin_scrape
from workday_automator import WorkdayBrowserManager, is_workday_url, run_workday_autofill
from naukri_automator import (
    COMMON_NAUKRI_QUESTIONS,
    NaukriBrowserManager,
    refresh_naukri_profile,
    run_naukri_scrape_and_apply,
)
from external_applier import (
    ExternalBrowserManager,
    detect_ats_platform,
    run_external_application,
)
from instahyre_automator import InstahyreBrowserManager, run_instahyre_scrape_and_apply
from fresh_jobs_scraper import list_fresh_job_sources, run_fresh_jobs_scan
from storage import (
    append_log,
    create_external_app,
    create_fresh_job_run,
    create_naukri_run,
    create_run,
    create_workday_app,
    delete_external_app,
    delete_fresh_job_run,
    delete_naukri_application,
    delete_naukri_run,
    delete_qa_entry,
    delete_run,
    delete_saved_job,
    delete_saved_post,
    delete_workday_app,
    export_fresh_job_run_csv,
    export_fresh_job_run_json,
    export_run_csv,
    export_run_json,
    export_saved_jobs_csv,
    export_saved_jobs_json,
    export_saved_posts_csv,
    export_saved_posts_json,
    find_existing_workday_app,
    get_candidate_profile,
    get_external_app,
    get_fresh_job_run,
    get_naukri_run,
    get_run,
    get_workday_app,
    init_db,
    list_applied_naukri_job_ids,
    list_candidate_profiles,
    list_external_apps,
    list_fresh_job_runs,
    list_naukri_applications,
    list_naukri_runs,
    list_qa_memory,
    list_runs,
    list_saved_jobs,
    list_saved_posts,
    list_visited_links,
    list_workday_apps,
    mark_link_visited,
    update_external_app,
    update_fresh_job_run,
    update_naukri_run,
    update_run,
    update_workday_app,
    upsert_candidate_profile,
    upsert_contact,
    upsert_fresh_job_result,
    upsert_job_result,
    upsert_naukri_application,
    upsert_naukri_job,
    upsert_post_result,
    upsert_qa_entry,
    utc_now_iso,
)


@dataclass
class ActiveJob:
    job_id: str
    request: ScrapeRequest | PostScrapeRequest | JobScrapeRequest
    mode: Literal["people", "posts", "jobs"] = "people"
    status: Literal["running", "paused_login", "completed", "stopped", "error"] = "running"
    stop_event: asyncio.Event = field(default_factory=asyncio.Event)
    resume_event: asyncio.Event = field(default_factory=asyncio.Event)
    subscribers: list[asyncio.Queue[Optional[dict[str, Any]]]] = field(default_factory=list)
    history: list[dict[str, Any]] = field(default_factory=list)
    task: Optional[asyncio.Task[None]] = None
    finished: bool = False

    def publish(self, event_name: str, data: dict[str, Any]) -> None:
        envelope = {"event": event_name, "data": data}
        self.history.append(envelope)
        for queue in list(self.subscribers):
            try:
                queue.put_nowait(envelope)
            except asyncio.QueueFull:
                pass

    def close_streams(self) -> None:
        self.finished = True
        for queue in list(self.subscribers):
            try:
                queue.put_nowait(None)
            except asyncio.QueueFull:
                pass


browser_manager = BrowserManager()
workday_browser_manager = WorkdayBrowserManager()
naukri_browser_manager = NaukriBrowserManager()
external_browser_manager = ExternalBrowserManager()
instahyre_browser_manager = InstahyreBrowserManager()
active_jobs: dict[str, ActiveJob] = {}
current_job_id: Optional[str] = None
active_workday_jobs: dict[str, "ActiveWorkdayJob"] = {}
active_naukri_runs: dict[str, "ActiveNaukriRun"] = {}
active_external_jobs: dict[str, "ActiveExternalJob"] = {}


@dataclass
class ActiveWorkdayJob:
    app_id: str
    request: WorkdayStartRequest
    status: str = "running"
    stop_event: asyncio.Event = field(default_factory=asyncio.Event)
    resume_event: asyncio.Event = field(default_factory=asyncio.Event)
    subscribers: list[asyncio.Queue[Optional[dict[str, Any]]]] = field(default_factory=list)
    history: list[dict[str, Any]] = field(default_factory=list)
    logs: list[LogEntry] = field(default_factory=list)
    task: Optional[asyncio.Task[None]] = None
    finished: bool = False

    def publish(self, event_name: str, data: dict[str, Any]) -> None:
        envelope = {"event": event_name, "data": data}
        self.history.append(envelope)
        for q in list(self.subscribers):
            try:
                q.put_nowait(envelope)
            except asyncio.QueueFull:
                pass

    def close_streams(self) -> None:
        self.finished = True
        for q in list(self.subscribers):
            try:
                q.put_nowait(None)
            except asyncio.QueueFull:
                pass


def _format_sse(event_name: str, data: dict[str, Any]) -> str:
    payload = json.dumps(data, ensure_ascii=False)
    return f"event: {event_name}\ndata: {payload}\n\n"


def _get_running_job() -> Optional[ActiveJob]:
    if current_job_id is None:
        return None
    job = active_jobs.get(current_job_id)
    if job and not job.finished and job.status in ("running", "paused_login"):
        return job
    return None


@asynccontextmanager
async def lifespan(_app: FastAPI):
    init_db()
    try:
        yield
    finally:
        running = _get_running_job()
        if running:
            running.stop_event.set()
            running.resume_event.set()
            if running.task and not running.task.done():
                running.task.cancel()
        await browser_manager.shutdown()
        await workday_browser_manager.shutdown()
        await naukri_browser_manager.shutdown()
        await external_browser_manager.shutdown()
        await instahyre_browser_manager.shutdown()


app = FastAPI(
    title="LinkedIn Public Contact Extractor API",
    version="1.0.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://localhost:3000",
        "http://127.0.0.1:3000",
        "http://localhost:5173",
        "http://127.0.0.1:5173",
        "http://localhost:4173",
        "http://127.0.0.1:4173",
    ],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["Content-Disposition"],
)


def _read_scraper_secret() -> str:
    val = os.environ.get("SCRAPER_API_SECRET", "").strip()
    if val:
        return val
    env_local = Path(__file__).resolve().parent.parent / ".env.local"
    if env_local.exists():
        try:
            for line in env_local.read_text(encoding="utf-8", errors="ignore").splitlines():
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, raw = line.split("=", 1)
                if k.strip() == "SCRAPER_API_SECRET":
                    return raw.strip().strip('"').strip("'")
        except OSError:
            pass
    return ""


@app.middleware("http")
async def require_scraper_token(request: Request, call_next):
    expected = _read_scraper_secret()
    if expected and request.method != "OPTIONS" and request.url.path != "/api/health":
        provided = request.headers.get("X-Scraper-Token", "").strip()
        if not provided or not hmac.compare_digest(provided, expected):
            return JSONResponse(
                status_code=401,
                content={"detail": "Unauthorized: invalid or missing X-Scraper-Token header."},
            )
    return await call_next(request)


@app.get("/api/health")
async def health() -> dict[str, Any]:
    return {"status": "ok", "auth_enabled": bool(_read_scraper_secret())}


@app.get("/api/session/status", response_model=SessionStatus)
async def session_status() -> SessionStatus:
    return await browser_manager.get_status()


@app.post("/api/session/login", response_model=LoginActionResponse)
async def session_login() -> LoginActionResponse:
    try:
        status = await browser_manager.open_login_window()
        return LoginActionResponse(
            opened=True,
            status=status,
            message=(
                "LinkedIn login browser opened. Sign in manually; your session is saved automatically."
                if not status.logged_in
                else "LinkedIn browser opened and active session is connected."
            ),
        )
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Failed to open persistent browser: {exc}") from exc


async def _execute_job(job: ActiveJob) -> None:
    global current_job_id
    job_id = job.job_id

    async def on_log(level: str, message: str) -> None:
        ts = utc_now_iso()
        append_log(job_id, level, message, ts)
        job.publish("log", {"level": level, "message": message, "timestamp": ts})

    async def on_progress(
        checked_count: int,
        found_count: int,
        total_collected: int,
        max_profiles: int,
        phase: str,
    ) -> None:
        update_run(
            job_id,
            status=job.status,
            checked_count=checked_count,
            found_count=found_count,
            total_collected=total_collected,
        )
        job.publish(
            "progress",
            {
                "checked_count": checked_count,
                "found_count": found_count,
                "total_collected": total_collected,
                "max_profiles": max_profiles,
                "phase": phase,
                "status": job.status,
            },
        )

    async def on_result(contact: ContactResult) -> None:
        upsert_contact(job_id, contact)
        job.publish("result", contact.model_dump())

    async def on_login_required(reason: str) -> None:
        job.status = "paused_login"
        update_run(job_id, status="paused_login")
        job.publish(
            "login_required",
            {
                "job_id": job_id,
                "status": "paused_login",
                "reason": reason,
                "timestamp": utc_now_iso(),
            },
        )

    try:
        summary = await run_linkedin_scrape(
            browser_manager=browser_manager,
            query=job.request.query,
            max_profiles=job.request.max_profiles,
            min_delay=job.request.min_delay,
            max_delay=job.request.max_delay,
            stop_event=job.stop_event,
            resume_event=job.resume_event,
            on_log=on_log,
            on_progress=on_progress,
            on_result=on_result,
            on_login_required=on_login_required,
        )
        final_status = summary["status"]
        job.status = final_status
        finished_at = utc_now_iso()
        update_run(
            job_id,
            status=final_status,
            checked_count=summary["checked_count"],
            found_count=summary["found_count"],
            total_collected=summary["total_collected"],
            finished_at=finished_at,
        )
        final_msg = (
            f"Job stopped safely. Checked {summary['checked_count']} profile(s), found {summary['found_count']} with public contact info."
            if final_status == "stopped"
            else f"Run complete! Checked {summary['checked_count']} profile(s), found {summary['found_count']} with public contact info."
        )
        await on_log("warn" if final_status == "stopped" else "success", final_msg)
        job.publish(
            "done",
            {
                "job_id": job_id,
                "status": final_status,
                "checked_count": summary["checked_count"],
                "found_count": summary["found_count"],
                "total_collected": summary["total_collected"],
                "finished_at": finished_at,
                "message": final_msg,
            },
        )
    except asyncio.CancelledError:
        finished_at = utc_now_iso()
        job.status = "stopped"
        update_run(job_id, status="stopped", finished_at=finished_at)
        job.publish(
            "done",
            {
                "job_id": job_id,
                "status": "stopped",
                "finished_at": finished_at,
                "message": "Job cancelled.",
            },
        )
    except Exception as exc:
        finished_at = utc_now_iso()
        err_msg = str(exc)
        job.status = "error"
        update_run(job_id, status="error", finished_at=finished_at, error_message=err_msg)
        await on_log("error", f"Unexpected job error: {err_msg}")
        job.publish(
            "done",
            {
                "job_id": job_id,
                "status": "error",
                "finished_at": finished_at,
                "error_message": err_msg,
                "message": f"Job failed: {err_msg}",
            },
        )
    finally:
        job.close_streams()
        if current_job_id == job_id:
            current_job_id = None


@app.post("/api/scrape/start", response_model=StartScrapeResponse)
async def start_scrape(payload: ScrapeRequest) -> StartScrapeResponse:
    global current_job_id
    running = _get_running_job()
    if running:
        raise HTTPException(
            status_code=409,
            detail=f"Another job ({running.job_id[:8]}) is currently active. Stop it before starting a new search.",
        )

    job_id = uuid.uuid4().hex
    started_at = utc_now_iso()
    create_run(
        job_id=job_id,
        query=payload.query,
        max_profiles=payload.max_profiles,
        min_delay=payload.min_delay,
        max_delay=payload.max_delay,
        started_at=started_at,
    )

    job = ActiveJob(job_id=job_id, request=payload)
    active_jobs[job_id] = job
    current_job_id = job_id
    job.task = asyncio.create_task(_execute_job(job))

    return StartScrapeResponse(
        job_id=job_id,
        mode="people",
        status="running",
        query=payload.query,
        max_profiles=payload.max_profiles,
        min_delay=payload.min_delay,
        max_delay=payload.max_delay,
        started_at=started_at,
    )


async def _execute_post_job(job: ActiveJob) -> None:
    global current_job_id
    job_id = job.job_id
    req = job.request
    assert isinstance(req, PostScrapeRequest)

    async def on_log(level: str, message: str) -> None:
        ts = utc_now_iso()
        append_log(job_id, level, message, ts)
        job.publish("log", {"level": level, "message": message, "timestamp": ts})

    async def on_progress(
        checked_count: int,
        found_count: int,
        total_collected: int,
        max_posts: int,
        phase: str,
    ) -> None:
        update_run(
            job_id,
            status=job.status,
            checked_count=checked_count,
            found_count=found_count,
            total_collected=total_collected,
        )
        job.publish(
            "progress",
            {
                "checked_count": checked_count,
                "found_count": found_count,
                "total_collected": total_collected,
                "max_profiles": max_posts,
                "phase": phase,
                "status": job.status,
            },
        )

    async def on_post_result(post: HiringPostResult) -> None:
        upsert_post_result(job_id, post)
        job.publish("post_result", post.model_dump())

    async def on_login_required(reason: str) -> None:
        job.status = "paused_login"
        update_run(job_id, status="paused_login")
        job.publish(
            "login_required",
            {
                "job_id": job_id,
                "status": "paused_login",
                "reason": reason,
                "timestamp": utc_now_iso(),
            },
        )

    try:
        summary = await run_linkedin_post_scrape(
            browser_manager=browser_manager,
            query=req.query,
            max_posts=req.max_posts,
            date_posted=req.date_posted,
            sort_by=req.sort_by,
            include_hiring_keyword=req.include_hiring_keyword,
            only_hiring=req.only_hiring,
            min_delay=req.min_delay,
            max_delay=req.max_delay,
            stop_event=job.stop_event,
            resume_event=job.resume_event,
            on_log=on_log,
            on_progress=on_progress,
            on_post_result=on_post_result,
            on_login_required=on_login_required,
        )
        final_status = summary["status"]
        job.status = final_status
        finished_at = utc_now_iso()
        update_run(
            job_id,
            status=final_status,
            checked_count=summary["checked_count"],
            found_count=summary["found_count"],
            total_collected=summary["total_collected"],
            finished_at=finished_at,
        )
        final_msg = (
            f"Post search stopped. Scanned {summary['checked_count']} post(s), kept {summary['total_collected']} ({summary['found_count']} with email/apply link)."
            if final_status == "stopped"
            else f"Post search complete! Scanned {summary['checked_count']} post(s), kept {summary['total_collected']} ({summary['found_count']} with email/apply link)."
        )
        await on_log("warn" if final_status == "stopped" else "success", final_msg)
        job.publish(
            "done",
            {
                "job_id": job_id,
                "mode": "posts",
                "status": final_status,
                "checked_count": summary["checked_count"],
                "found_count": summary["found_count"],
                "total_collected": summary["total_collected"],
                "finished_at": finished_at,
                "message": final_msg,
            },
        )
    except asyncio.CancelledError:
        finished_at = utc_now_iso()
        job.status = "stopped"
        update_run(job_id, status="stopped", finished_at=finished_at)
        job.publish(
            "done",
            {
                "job_id": job_id,
                "mode": "posts",
                "status": "stopped",
                "finished_at": finished_at,
                "message": "Post search cancelled.",
            },
        )
    except Exception as exc:
        finished_at = utc_now_iso()
        err_msg = str(exc)
        job.status = "error"
        update_run(job_id, status="error", finished_at=finished_at, error_message=err_msg)
        await on_log("error", f"Unexpected post search error: {err_msg}")
        job.publish(
            "done",
            {
                "job_id": job_id,
                "mode": "posts",
                "status": "error",
                "finished_at": finished_at,
                "error_message": err_msg,
                "message": f"Post search failed: {err_msg}",
            },
        )
    finally:
        job.close_streams()
        if current_job_id == job_id:
            current_job_id = None


@app.post("/api/scrape/posts/start", response_model=StartScrapeResponse)
async def start_post_scrape(payload: PostScrapeRequest) -> StartScrapeResponse:
    global current_job_id
    running = _get_running_job()
    if running:
        raise HTTPException(
            status_code=409,
            detail=f"Another job ({running.job_id[:8]}) is currently active. Stop it before starting a new search.",
        )

    job_id = uuid.uuid4().hex
    started_at = utc_now_iso()
    create_run(
        job_id=job_id,
        mode="posts",
        query=payload.query,
        max_profiles=payload.max_posts,
        min_delay=payload.min_delay,
        max_delay=payload.max_delay,
        started_at=started_at,
    )

    job = ActiveJob(job_id=job_id, request=payload, mode="posts")
    active_jobs[job_id] = job
    current_job_id = job_id
    job.task = asyncio.create_task(_execute_post_job(job))

    return StartScrapeResponse(
        job_id=job_id,
        mode="posts",
        status="running",
        query=payload.query,
        max_profiles=payload.max_posts,
        min_delay=payload.min_delay,
        max_delay=payload.max_delay,
        started_at=started_at,
    )


async def _execute_job_scan_task(job: ActiveJob) -> None:
    global current_job_id
    job_id = job.job_id
    req = job.request
    assert isinstance(req, JobScrapeRequest)

    async def on_log(level: str, message: str) -> None:
        ts = utc_now_iso()
        append_log(job_id, level, message, ts)
        job.publish("log", {"level": level, "message": message, "timestamp": ts})

    async def on_progress(
        checked_count: int,
        found_count: int,
        total_collected: int,
        max_jobs: int,
        phase: str,
    ) -> None:
        update_run(
            job_id,
            status=job.status,
            checked_count=checked_count,
            found_count=found_count,
            total_collected=total_collected,
        )
        job.publish(
            "progress",
            {
                "checked_count": checked_count,
                "found_count": found_count,
                "total_collected": total_collected,
                "max_profiles": max_jobs,
                "phase": phase,
                "status": job.status,
            },
        )

    async def on_job_result(matched_job: MatchedJobResult) -> None:
        upsert_job_result(job_id, matched_job)
        job.publish("job_result", matched_job.model_dump())

    async def on_login_required(reason: str) -> None:
        job.status = "paused_login"
        update_run(job_id, status="paused_login")
        job.publish(
            "login_required",
            {
                "job_id": job_id,
                "status": "paused_login",
                "reason": reason,
                "timestamp": utc_now_iso(),
            },
        )

    try:
        summary = await run_linkedin_job_scrape(
            browser_manager=browser_manager,
            query=req.query,
            max_jobs=req.max_jobs,
            location=req.location,
            company=req.company,
            date_posted=req.date_posted,
            experience_levels=req.experience_levels,
            job_types=req.job_types,
            workplace_types=req.workplace_types,
            easy_apply_only=req.easy_apply_only,
            under_10_applicants=req.under_10_applicants,
            sort_by=req.sort_by,
            candidate_years=req.candidate_years,
            candidate_skills=req.candidate_skills,
            resume_text=req.resume_text,
            experience_filter_mode=req.experience_filter_mode,
            strict_title_match=req.strict_title_match,
            small_orgs_priority=req.small_orgs_priority,
            small_orgs_only=req.small_orgs_only,
            min_match_score=req.min_match_score,
            min_delay=req.min_delay,
            max_delay=req.max_delay,
            stop_event=job.stop_event,
            resume_event=job.resume_event,
            on_log=on_log,
            on_progress=on_progress,
            on_job_result=on_job_result,
            on_login_required=on_login_required,
        )
        final_status = summary["status"]
        job.status = final_status
        finished_at = utc_now_iso()
        update_run(
            job_id,
            status=final_status,
            checked_count=summary["checked_count"],
            found_count=summary["found_count"],
            total_collected=summary["total_collected"],
            finished_at=finished_at,
        )
        final_msg = (
            f"Job scan stopped. Checked {summary['checked_count']} job(s), matched {summary['total_collected']} ({summary['found_count']} with hiring team/email)."
            if final_status == "stopped"
            else f"Job scan complete! Checked {summary['checked_count']} job(s), matched {summary['total_collected']} ({summary['found_count']} with hiring team/email)."
        )
        await on_log("warn" if final_status == "stopped" else "success", final_msg)
        job.publish(
            "done",
            {
                "job_id": job_id,
                "mode": "jobs",
                "status": final_status,
                "checked_count": summary["checked_count"],
                "found_count": summary["found_count"],
                "total_collected": summary["total_collected"],
                "finished_at": finished_at,
                "message": final_msg,
            },
        )
    except asyncio.CancelledError:
        finished_at = utc_now_iso()
        job.status = "stopped"
        update_run(job_id, status="stopped", finished_at=finished_at)
        job.publish(
            "done",
            {
                "job_id": job_id,
                "mode": "jobs",
                "status": "stopped",
                "finished_at": finished_at,
                "message": "Job scan cancelled.",
            },
        )
    except Exception as exc:
        finished_at = utc_now_iso()
        err_msg = str(exc)
        job.status = "error"
        update_run(job_id, status="error", finished_at=finished_at, error_message=err_msg)
        await on_log("error", f"Unexpected job scanner error: {err_msg}")
        job.publish(
            "done",
            {
                "job_id": job_id,
                "mode": "jobs",
                "status": "error",
                "finished_at": finished_at,
                "error_message": err_msg,
                "message": f"Job scan failed: {err_msg}",
            },
        )
    finally:
        job.close_streams()
        if current_job_id == job_id:
            current_job_id = None


@app.post("/api/scrape/jobs/start", response_model=StartScrapeResponse)
async def start_job_scrape(payload: JobScrapeRequest) -> StartScrapeResponse:
    global current_job_id
    running = _get_running_job()
    if running:
        raise HTTPException(
            status_code=409,
            detail=f"Another job ({running.job_id[:8]}) is currently active. Stop it before starting a new search.",
        )

    job_id = uuid.uuid4().hex
    started_at = utc_now_iso()
    create_run(
        job_id=job_id,
        mode="jobs",
        query=payload.query,
        max_profiles=payload.max_jobs,
        min_delay=payload.min_delay,
        max_delay=payload.max_delay,
        started_at=started_at,
    )

    job = ActiveJob(job_id=job_id, request=payload, mode="jobs")
    active_jobs[job_id] = job
    current_job_id = job_id
    job.task = asyncio.create_task(_execute_job_scan_task(job))

    return StartScrapeResponse(
        job_id=job_id,
        mode="jobs",
        status="running",
        query=payload.query,
        max_profiles=payload.max_jobs,
        min_delay=payload.min_delay,
        max_delay=payload.max_delay,
        started_at=started_at,
    )


@app.post("/api/scrape/stop/{job_id}", response_model=JobActionResponse)
async def stop_scrape(job_id: str) -> JobActionResponse:
    job = active_jobs.get(job_id)
    if not job or job.finished:
        existing = get_run(job_id)
        if not existing:
            raise HTTPException(status_code=404, detail="Job not found.")
        return JobActionResponse(job_id=job_id, status=existing.status, message="Job is already finished.")

    job.stop_event.set()
    job.resume_event.set()
    ts = utc_now_iso()
    append_log(job_id, "warn", "Stop requested — finishing cleanly and preserving collected contacts...", ts)
    job.publish(
        "log",
        {
            "level": "warn",
            "message": "Stop requested — finishing cleanly and preserving collected contacts...",
            "timestamp": ts,
        },
    )
    return JobActionResponse(job_id=job_id, status="stopping", message="Stop signal sent.")


@app.post("/api/scrape/resume/{job_id}", response_model=JobActionResponse)
async def resume_scrape(job_id: str) -> JobActionResponse:
    job = active_jobs.get(job_id)
    if not job or job.finished:
        raise HTTPException(status_code=404, detail="Active job not found.")
    if job.status != "paused_login":
        return JobActionResponse(job_id=job_id, status=job.status, message="Job is not paused for login.")

    job.status = "running"
    update_run(job_id, status="running")
    job.resume_event.set()
    return JobActionResponse(job_id=job_id, status="running", message="Resuming scraping job.")


@app.get("/api/scrape/stream/{job_id}")
async def stream_scrape(job_id: str):
    job = active_jobs.get(job_id)
    if not job:
        # Fallback for historical runs after server restart.
        run = get_run(job_id)
        if not run:
            raise HTTPException(status_code=404, detail="Job not found.")

        async def replay_stored():
            for log in run.logs:
                yield _format_sse("log", log.model_dump())
            if run.mode == "jobs":
                for j in run.job_results:
                    yield _format_sse("job_result", j.model_dump())
            elif run.mode == "posts":
                for p in run.post_results:
                    yield _format_sse("post_result", p.model_dump())
            else:
                for r in run.results:
                    yield _format_sse("result", r.model_dump())
            yield _format_sse(
                "progress",
                {
                    "checked_count": run.checked_count,
                    "found_count": run.found_count,
                    "total_collected": run.total_collected,
                    "max_profiles": run.max_profiles,
                    "phase": run.status,
                    "status": run.status,
                },
            )
            yield _format_sse(
                "done",
                {
                    "job_id": run.job_id,
                    "mode": run.mode,
                    "status": run.status,
                    "checked_count": run.checked_count,
                    "found_count": run.found_count,
                    "total_collected": run.total_collected,
                    "finished_at": run.finished_at,
                    "message": "Loaded completed run from history.",
                },
            )

        return StreamingResponse(
            replay_stored(),
            media_type="text/event-stream",
            headers={
                "Cache-Control": "no-cache",
                "Connection": "keep-alive",
                "X-Accel-Buffering": "no",
            },
        )

    queue: asyncio.Queue[Optional[dict[str, Any]]] = asyncio.Queue(maxsize=500)
    history_snapshot = list(job.history)
    is_finished = job.finished
    if not is_finished:
        job.subscribers.append(queue)

    async def event_generator():
        try:
            for item in history_snapshot:
                yield _format_sse(item["event"], item["data"])
            if is_finished:
                return
            while True:
                try:
                    item = await asyncio.wait_for(queue.get(), timeout=15.0)
                except asyncio.TimeoutError:
                    yield ": keepalive\n\n"
                    continue
                if item is None:
                    break
                yield _format_sse(item["event"], item["data"])
        finally:
            if queue in job.subscribers:
                job.subscribers.remove(queue)

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@app.get("/api/posts/visited")
async def get_visited_links() -> list[dict[str, str]]:
    return list_visited_links()


@app.post("/api/posts/visited")
async def add_visited_link(payload: VisitedLinkRequest) -> dict[str, str]:
    return mark_link_visited(payload.url, payload.kind)


@app.get("/api/posts/saved", response_model=list[SavedHiringPost])
async def get_saved_posts(limit: int = Query(default=500, ge=1, le=5000)) -> list[SavedHiringPost]:
    return list_saved_posts(limit=limit)


@app.delete("/api/posts/saved/{post_key}")
async def remove_saved_post(post_key: str) -> dict[str, Any]:
    deleted = delete_saved_post(post_key)
    if not deleted:
        raise HTTPException(status_code=404, detail="Saved post not found.")
    return {"deleted": True, "post_key": post_key}


@app.get("/api/posts/saved/export")
async def export_saved_posts(
    format: Literal["csv", "json"] = Query(default="csv"),
    only_contact: bool = Query(default=False),
):
    if format == "csv":
        filename, content = export_saved_posts_csv(only_with_contact=only_contact)
        return Response(
            content=content,
            media_type="text/csv; charset=utf-8",
            headers={"Content-Disposition": f'attachment; filename="{filename}"'},
        )
    filename, content = export_saved_posts_json(only_with_contact=only_contact)
    return Response(
        content=content,
        media_type="application/json; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@app.get("/api/jobs/saved", response_model=list[SavedMatchedJob])
async def get_saved_jobs(limit: int = Query(default=500, ge=1, le=5000)) -> list[SavedMatchedJob]:
    return list_saved_jobs(limit=limit)


@app.delete("/api/jobs/saved/{job_key}")
async def remove_saved_job(job_key: str) -> dict[str, Any]:
    deleted = delete_saved_job(job_key)
    if not deleted:
        raise HTTPException(status_code=404, detail="Saved job not found.")
    return {"deleted": True, "job_key": job_key}


@app.get("/api/jobs/saved/export")
async def export_saved_jobs(
    format: Literal["csv", "json"] = Query(default="csv"),
    only_contact: bool = Query(default=False),
):
    if format == "csv":
        filename, content = export_saved_jobs_csv(only_with_contact=only_contact)
        return Response(
            content=content,
            media_type="text/csv; charset=utf-8",
            headers={"Content-Disposition": f'attachment; filename="{filename}"'},
        )
    filename, content = export_saved_jobs_json(only_with_contact=only_contact)
    return Response(
        content=content,
        media_type="application/json; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@app.get("/api/runs", response_model=list[RunSummary])
async def get_runs() -> list[RunSummary]:
    return list_runs()


@app.get("/api/runs/{job_id}", response_model=RunDetail)
async def get_run_detail(job_id: str) -> RunDetail:
    run = get_run(job_id)
    if not run:
        raise HTTPException(status_code=404, detail="Run not found.")
    return run


@app.delete("/api/runs/{job_id}")
async def remove_run(job_id: str) -> dict[str, Any]:
    job = active_jobs.get(job_id)
    if job and not job.finished:
        raise HTTPException(status_code=409, detail="Stop the active job before deleting it.")
    deleted = delete_run(job_id)
    if not deleted:
        raise HTTPException(status_code=404, detail="Run not found.")
    active_jobs.pop(job_id, None)
    return {"deleted": True, "job_id": job_id}


@app.get("/api/runs/{job_id}/export")
async def export_run(
    job_id: str,
    format: Literal["csv", "json"] = Query(default="csv"),
    only_contact: bool = Query(default=True),
):
    if format == "csv":
        exported = export_run_csv(job_id, only_with_contact=only_contact)
        if not exported:
            raise HTTPException(status_code=404, detail="Run not found.")
        filename, content = exported
        return Response(
            content=content,
            media_type="text/csv; charset=utf-8",
            headers={"Content-Disposition": f'attachment; filename="{filename}"'},
        )

    exported = export_run_json(job_id, only_with_contact=only_contact)
    if not exported:
        raise HTTPException(status_code=404, detail="Run not found.")
    filename, content = exported
    return Response(
        content=content,
        media_type="application/json; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


# ---------------------------------------------------------------------------
# Workday Auto-Fill Endpoints
# ---------------------------------------------------------------------------

@app.get("/api/workday/profiles", response_model=list[CandidateProfile])
async def get_workday_profiles() -> list[CandidateProfile]:
    return list_candidate_profiles()


@app.put("/api/workday/profiles/{role}", response_model=CandidateProfile)
async def save_workday_profile(role: Literal["data-engineer", "sde1", "ai-ml"], payload: CandidateProfile) -> CandidateProfile:
    if payload.role != role:
        payload = payload.model_copy(update={"role": role})
    return upsert_candidate_profile(payload)


@app.get("/api/workday/qa", response_model=list[QAEntry])
async def get_workday_qa(role: Optional[str] = Query(default=None)) -> list[QAEntry]:
    return list_qa_memory(role=role)


@app.post("/api/workday/qa", response_model=QAEntry)
async def save_workday_qa(payload: QAEntry) -> QAEntry:
    return upsert_qa_entry(payload)


@app.delete("/api/workday/qa/{entry_id}")
async def remove_workday_qa(entry_id: int) -> dict[str, Any]:
    deleted = delete_qa_entry(entry_id)
    if not deleted:
        raise HTTPException(status_code=404, detail="Q&A entry not found.")
    return {"deleted": True, "id": entry_id}


async def _execute_workday_task(job: ActiveWorkdayJob, profile: CandidateProfile) -> None:
    app_id = job.app_id
    req = job.request

    async def on_log(level: str, message: str) -> None:
        ts = utc_now_iso()
        entry = LogEntry(level=level if level in ("info", "success", "warn", "error", "skip", "auth") else "info", message=message, timestamp=ts)
        job.logs.append(entry)
        update_workday_app(app_id, logs=job.logs)
        job.publish("log", entry.model_dump())

    async def on_state(state: dict[str, Any]) -> None:
        job.status = state["status"]
        filled = state["filled_fields"]
        review = state["needs_review_fields"]
        unknown = state["unknown_questions"]
        warnings = state["warnings"]
        shot = state.get("screenshot_base64")
        update_workday_app(
            app_id,
            status=job.status,
            current_step=state["current_step"],
            filled_fields=filled,
            needs_review_fields=review,
            unknown_questions=unknown,
            warnings=warnings,
            screenshot_base64=shot,
        )
        job.publish(
            "state",
            {
                "app_id": app_id,
                "status": job.status,
                "current_step": state["current_step"],
                "filled_fields": [f.model_dump() for f in filled],
                "needs_review_fields": [f.model_dump() for f in review],
                "unknown_questions": [f.model_dump() for f in unknown],
                "warnings": warnings,
                "screenshot_base64": shot,
            },
        )

    try:
        summary = await run_workday_autofill(
            browser_manager=workday_browser_manager,
            job_url=req.job_url,
            profile=profile,
            company=req.company,
            job_title=req.job_title,
            resume_path=req.resume_path,
            resume_file_name=req.resume_file_name,
            use_ai_drafting=req.use_ai_drafting,
            stop_event=job.stop_event,
            resume_event=job.resume_event,
            on_log=on_log,
            on_state=on_state,
        )
        final_status = summary["status"]
        job.status = final_status
        finished_at = utc_now_iso()
        update_workday_app(
            app_id,
            status=final_status,
            current_step=summary["current_step"],
            finished_at=finished_at,
            error_message=summary.get("error_message"),
        )
        job.publish("done", {"app_id": app_id, "status": final_status, "current_step": summary["current_step"], "finished_at": finished_at})
    except Exception as exc:
        finished_at = utc_now_iso()
        job.status = "error"
        update_workday_app(app_id, status="error", error_message=str(exc), finished_at=finished_at)
        await on_log("error", f"Workday automation failed: {exc}")
        job.publish("done", {"app_id": app_id, "status": "error", "error_message": str(exc), "finished_at": finished_at})
    finally:
        job.close_streams()


@app.post("/api/workday/apply/start", response_model=WorkdayApplicationSummary)
async def start_workday_apply(payload: WorkdayStartRequest) -> WorkdayApplicationSummary:
    if not is_workday_url(payload.job_url, allow_local_test=payload.allow_local_test):
        raise HTTPException(
            status_code=400,
            detail="Enter a valid Workday portal URL (e.g., https://company.myworkdayjobs.com/...).",
        )
    if not payload.allow_duplicate:
        existing = find_existing_workday_app(payload.job_url)
        if existing:
            raise HTTPException(
                status_code=409,
                detail=f"You already have a '{existing.status}' application for this URL ({existing.app_id[:8]}). Enable 'Allow duplicate' to re-run.",
            )
    profile = get_candidate_profile(payload.role)
    if not profile:
        raise HTTPException(status_code=404, detail=f"No candidate profile found for role '{payload.role}'.")

    app_id = uuid.uuid4().hex
    summary = create_workday_app(
        app_id=app_id,
        job_url=payload.job_url,
        company=payload.company,
        job_title=payload.job_title,
        role=payload.role,
        resume_file_name=payload.resume_file_name,
    )
    job = ActiveWorkdayJob(app_id=app_id, request=payload)
    active_workday_jobs[app_id] = job
    job.task = asyncio.create_task(_execute_workday_task(job, profile))
    return summary


@app.post("/api/workday/apply/stop/{app_id}")
async def stop_workday_apply(app_id: str) -> dict[str, str]:
    job = active_workday_jobs.get(app_id)
    if not job or job.finished:
        existing = get_workday_app(app_id)
        if not existing:
            raise HTTPException(status_code=404, detail="Workday run not found.")
        return {"app_id": app_id, "status": existing.status}
    job.stop_event.set()
    job.resume_event.set()
    return {"app_id": app_id, "status": "stopping"}


@app.post("/api/workday/apply/resume/{app_id}")
async def resume_workday_apply(app_id: str) -> dict[str, str]:
    job = active_workday_jobs.get(app_id)
    if not job or job.finished:
        raise HTTPException(status_code=404, detail="Active Workday run not found.")
    job.resume_event.set()
    job.status = "running"
    update_workday_app(app_id, status="running")
    return {"app_id": app_id, "status": "running"}


@app.get("/api/workday/apply/stream/{app_id}")
async def stream_workday_apply(app_id: str):
    job = active_workday_jobs.get(app_id)
    if not job:
        app_detail = get_workday_app(app_id)
        if not app_detail:
            raise HTTPException(status_code=404, detail="Workday run not found.")

        async def replay():
            for log in app_detail.logs:
                yield _format_sse("log", log.model_dump())
            yield _format_sse("state", app_detail.model_dump())
            yield _format_sse("done", {"app_id": app_detail.app_id, "status": app_detail.status, "current_step": app_detail.current_step})

        return StreamingResponse(replay(), media_type="text/event-stream", headers={"Cache-Control": "no-cache", "Connection": "keep-alive", "X-Accel-Buffering": "no"})

    queue: asyncio.Queue[Optional[dict[str, Any]]] = asyncio.Queue(maxsize=300)
    history_snapshot = list(job.history)
    is_finished = job.finished
    if not is_finished:
        job.subscribers.append(queue)

    async def gen():
        try:
            for item in history_snapshot:
                yield _format_sse(item["event"], item["data"])
            if is_finished:
                return
            while True:
                try:
                    item = await asyncio.wait_for(queue.get(), timeout=15.0)
                except asyncio.TimeoutError:
                    yield ": keepalive\n\n"
                    continue
                if item is None:
                    break
                yield _format_sse(item["event"], item["data"])
        finally:
            if queue in job.subscribers:
                job.subscribers.remove(queue)

    return StreamingResponse(gen(), media_type="text/event-stream", headers={"Cache-Control": "no-cache", "Connection": "keep-alive", "X-Accel-Buffering": "no"})


@app.get("/api/workday/applications", response_model=list[WorkdayApplicationSummary])
async def get_workday_applications() -> list[WorkdayApplicationSummary]:
    return list_workday_apps()


@app.get("/api/workday/applications/{app_id}", response_model=WorkdayApplicationDetail)
async def get_workday_application_detail(app_id: str) -> WorkdayApplicationDetail:
    detail = get_workday_app(app_id)
    if not detail:
        raise HTTPException(status_code=404, detail="Workday application not found.")
    return detail


@app.patch("/api/workday/applications/{app_id}", response_model=WorkdayApplicationDetail)
async def patch_workday_application(app_id: str, payload: WorkdayAppUpdateRequest) -> WorkdayApplicationDetail:
    detail = get_workday_app(app_id)
    if not detail:
        raise HTTPException(status_code=404, detail="Workday application not found.")
    review = detail.needs_review_fields
    if payload.approved_field_label:
        review = [
            f.model_copy(update={"approved": True}) if f.field_label == payload.approved_field_label else f
            for f in review
        ]
    update_workday_app(
        app_id,
        status=payload.status,
        needs_review_fields=review if payload.approved_field_label else None,
        finished_at=utc_now_iso() if payload.status == "submitted" else None,
    )
    updated = get_workday_app(app_id)
    assert updated is not None
    return updated


@app.delete("/api/workday/applications/{app_id}")
async def remove_workday_application(app_id: str) -> dict[str, Any]:
    job = active_workday_jobs.get(app_id)
    if job and not job.finished:
        raise HTTPException(status_code=409, detail="Stop the active run before deleting it.")
    deleted = delete_workday_app(app_id)
    if not deleted:
        raise HTTPException(status_code=404, detail="Workday application not found.")
    return {"deleted": True, "app_id": app_id}


# ---------------------------------------------------------------------------
# Past 24 Hours Matching Jobs Endpoints
# ---------------------------------------------------------------------------

@dataclass
class ActiveFreshJobScan:
    run_id: str
    request: FreshJobSearchRequest
    status: str = "running"
    stop_event: asyncio.Event = field(default_factory=asyncio.Event)
    subscribers: list[asyncio.Queue[Optional[dict[str, Any]]]] = field(default_factory=list)
    history: list[dict[str, Any]] = field(default_factory=list)
    logs: list[LogEntry] = field(default_factory=list)
    source_stats: dict[str, FreshJobSourceStat] = field(default_factory=dict)
    task: Optional[asyncio.Task[None]] = None
    finished: bool = False

    def publish(self, event_name: str, data: dict[str, Any]) -> None:
        envelope = {"event": event_name, "data": data}
        self.history.append(envelope)
        for q in list(self.subscribers):
            try:
                q.put_nowait(envelope)
            except asyncio.QueueFull:
                pass

    def close_streams(self) -> None:
        self.finished = True
        for q in list(self.subscribers):
            try:
                q.put_nowait(None)
            except asyncio.QueueFull:
                pass


active_fresh_scans: dict[str, ActiveFreshJobScan] = {}


async def _execute_fresh_scan_task(scan: ActiveFreshJobScan) -> None:
    run_id = scan.run_id
    req = scan.request

    async def on_log(level: str, message: str) -> None:
        ts = utc_now_iso()
        lvl = level if level in ("info", "success", "warn", "error", "skip", "auth") else "info"
        entry = LogEntry(level=lvl, message=message, timestamp=ts)  # type: ignore[arg-type]
        scan.logs.append(entry)
        update_fresh_job_run(run_id, logs=scan.logs)
        scan.publish("log", entry.model_dump())

    async def on_source_stat(stat: FreshJobSourceStat) -> None:
        scan.source_stats[stat.source] = stat
        update_fresh_job_run(run_id, source_stats=list(scan.source_stats.values()))
        scan.publish("source_stat", stat.model_dump())

    async def on_result(item: FreshJobResult) -> None:
        upsert_fresh_job_result(run_id, item)
        scan.publish("result", item.model_dump())

    try:
        summary = await run_fresh_jobs_scan(
            role=req.role,
            min_experience=req.min_experience,
            max_experience=req.max_experience,
            hours=req.hours,
            location=req.location,
            include_remote_global=req.include_remote_global,
            strict_title_match=req.strict_title_match,
            exp_mode=req.exp_mode,
            small_orgs_only=req.small_orgs_only,
            sources=req.sources,
            skills=req.skills,
            stop_event=scan.stop_event,
            on_log=on_log,
            on_source_stat=on_source_stat,
            on_result=on_result,
        )
        final_status = summary["status"]
        scan.status = final_status
        finished_at = utc_now_iso()
        update_fresh_job_run(
            run_id,
            status=final_status,
            total_fetched=summary["total_fetched"],
            within_hours_count=summary["within_hours_count"],
            matched_count=summary["matched_count"],
            small_org_count=summary["small_org_count"],
            source_stats=summary["source_stats"],
            finished_at=finished_at,
        )
        scan.publish(
            "done",
            {
                "run_id": run_id,
                "status": final_status,
                "total_fetched": summary["total_fetched"],
                "within_hours_count": summary["within_hours_count"],
                "matched_count": summary["matched_count"],
                "small_org_count": summary["small_org_count"],
                "finished_at": finished_at,
            },
        )
    except Exception as exc:
        finished_at = utc_now_iso()
        scan.status = "error"
        update_fresh_job_run(run_id, status="error", error_message=str(exc), finished_at=finished_at)
        await on_log("error", f"Fresh jobs scan failed: {exc}")
        scan.publish("done", {"run_id": run_id, "status": "error", "error_message": str(exc), "finished_at": finished_at})
    finally:
        scan.close_streams()


@app.get("/api/fresh-jobs/sources", response_model=list[FreshJobSourceInfo])
async def get_fresh_job_sources() -> list[FreshJobSourceInfo]:
    return list_fresh_job_sources()


@app.post("/api/fresh-jobs/start", response_model=FreshJobRunSummary)
async def start_fresh_jobs_scan(payload: FreshJobSearchRequest) -> FreshJobRunSummary:
    run_id = uuid.uuid4().hex
    summary = create_fresh_job_run(
        run_id=run_id,
        role=payload.role,
        min_experience=payload.min_experience,
        max_experience=payload.max_experience,
        hours=payload.hours,
        location=payload.location,
        strict_title_match=payload.strict_title_match,
        exp_mode=payload.exp_mode,
        small_orgs_only=payload.small_orgs_only,
    )
    scan = ActiveFreshJobScan(run_id=run_id, request=payload)
    active_fresh_scans[run_id] = scan
    scan.task = asyncio.create_task(_execute_fresh_scan_task(scan))
    return summary


@app.post("/api/fresh-jobs/stop/{run_id}")
async def stop_fresh_jobs_scan(run_id: str) -> dict[str, str]:
    scan = active_fresh_scans.get(run_id)
    if not scan or scan.finished:
        existing = get_fresh_job_run(run_id)
        if not existing:
            raise HTTPException(status_code=404, detail="Scan run not found.")
        return {"run_id": run_id, "status": existing.status}
    scan.stop_event.set()
    return {"run_id": run_id, "status": "stopping"}


@app.get("/api/fresh-jobs/stream/{run_id}")
async def stream_fresh_jobs_scan(run_id: str):
    scan = active_fresh_scans.get(run_id)
    if not scan:
        run = get_fresh_job_run(run_id)
        if not run:
            raise HTTPException(status_code=404, detail="Scan run not found.")

        async def replay():
            for log in run.logs:
                yield _format_sse("log", log.model_dump())
            for st in run.source_stats:
                yield _format_sse("source_stat", st.model_dump())
            for res in run.results:
                yield _format_sse("result", res.model_dump())
            yield _format_sse(
                "done",
                {
                    "run_id": run.run_id,
                    "status": run.status,
                    "total_fetched": run.total_fetched,
                    "within_hours_count": run.within_hours_count,
                    "matched_count": run.matched_count,
                    "small_org_count": run.small_org_count,
                    "finished_at": run.finished_at,
                },
            )

        return StreamingResponse(
            replay(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "Connection": "keep-alive", "X-Accel-Buffering": "no"},
        )

    queue: asyncio.Queue[Optional[dict[str, Any]]] = asyncio.Queue(maxsize=500)
    history_snapshot = list(scan.history)
    is_finished = scan.finished
    if not is_finished:
        scan.subscribers.append(queue)

    async def gen():
        try:
            for item in history_snapshot:
                yield _format_sse(item["event"], item["data"])
            if is_finished:
                return
            while True:
                try:
                    item = await asyncio.wait_for(queue.get(), timeout=15.0)
                except asyncio.TimeoutError:
                    yield ": keepalive\n\n"
                    continue
                if item is None:
                    break
                yield _format_sse(item["event"], item["data"])
        finally:
            if queue in scan.subscribers:
                scan.subscribers.remove(queue)

    return StreamingResponse(
        gen(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "Connection": "keep-alive", "X-Accel-Buffering": "no"},
    )


@app.get("/api/fresh-jobs/runs", response_model=list[FreshJobRunSummary])
async def get_fresh_job_runs() -> list[FreshJobRunSummary]:
    return list_fresh_job_runs()


@app.get("/api/fresh-jobs/runs/{run_id}", response_model=FreshJobRunDetail)
async def get_fresh_job_run_detail(run_id: str) -> FreshJobRunDetail:
    detail = get_fresh_job_run(run_id)
    if not detail:
        raise HTTPException(status_code=404, detail="Fresh jobs run not found.")
    return detail


@app.delete("/api/fresh-jobs/runs/{run_id}")
async def remove_fresh_job_run(run_id: str) -> dict[str, Any]:
    scan = active_fresh_scans.get(run_id)
    if scan and not scan.finished:
        raise HTTPException(status_code=409, detail="Stop the active scan before deleting it.")
    deleted = delete_fresh_job_run(run_id)
    if not deleted:
        raise HTTPException(status_code=404, detail="Fresh jobs run not found.")
    active_fresh_scans.pop(run_id, None)
    return {"deleted": True, "run_id": run_id}


@app.get("/api/fresh-jobs/runs/{run_id}/export")
async def export_fresh_job_run(
    run_id: str,
    format: Literal["csv", "json"] = Query(default="csv"),
):
    if format == "csv":
        exported = export_fresh_job_run_csv(run_id)
        if not exported:
            raise HTTPException(status_code=404, detail="Fresh jobs run not found.")
        filename, content = exported
        return Response(
            content=content,
            media_type="text/csv; charset=utf-8",
            headers={"Content-Disposition": f'attachment; filename="{filename}"'},
        )
    exported = export_fresh_job_run_json(run_id)
    if not exported:
        raise HTTPException(status_code=404, detail="Fresh jobs run not found.")
    filename, content = exported
    return Response(
        content=content,
        media_type="application/json; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


# ---------------------------------------------------------------------------
# Naukri Scraper & Safe Auto-Apply Endpoints
# ---------------------------------------------------------------------------


@dataclass
class ActiveNaukriRun:
    run_id: str
    request: NaukriSearchRequest
    status: str = "running"
    stop_event: asyncio.Event = field(default_factory=asyncio.Event)
    resume_event: asyncio.Event = field(default_factory=asyncio.Event)
    subscribers: list[asyncio.Queue[Optional[dict[str, Any]]]] = field(default_factory=list)
    history: list[dict[str, Any]] = field(default_factory=list)
    task: Optional[asyncio.Task[None]] = None
    finished: bool = False

    def publish(self, event_name: str, data: dict[str, Any]) -> None:
        envelope = {"event": event_name, "data": data}
        self.history.append(envelope)
        for q in list(self.subscribers):
            try:
                q.put_nowait(envelope)
            except asyncio.QueueFull:
                pass

    def close_streams(self) -> None:
        self.finished = True
        for q in list(self.subscribers):
            try:
                q.put_nowait(None)
            except asyncio.QueueFull:
                pass


async def _execute_naukri_task(run: ActiveNaukriRun) -> None:
    run_id = run.run_id
    req = run.request

    async def on_log(level: str, message: str) -> None:
        entry = LogEntry(level=level, message=message, timestamp=utc_now_iso())
        update_naukri_run(run_id, log_entry=entry)
        run.publish("log", entry.model_dump())

    async def on_job(item: NaukriJobItem) -> None:
        upsert_naukri_job(run_id, item)
        if item.status in ("applied", "ready_review", "external_saved", "failed"):
            upsert_naukri_application(item)
        run.publish("job", item.model_dump())

    async def on_screenshot(b64: str) -> None:
        update_naukri_run(run_id, latest_screenshot_b64=b64)
        run.publish("screenshot", {"image_b64": b64})

    async def on_status(new_status: str) -> None:
        run.status = new_status
        update_naukri_run(run_id, status=new_status)
        run.publish("status", {"run_id": run_id, "status": new_status})

    try:
        already_applied = list_applied_naukri_job_ids()
        counts = await run_naukri_scrape_and_apply(
            manager=naukri_browser_manager,
            req=req,
            already_applied_ids=already_applied,
            stop_event=run.stop_event,
            resume_event=run.resume_event,
            on_log=on_log,
            on_job=on_job,
            on_screenshot=on_screenshot,
            on_status=on_status,
        )
        final_status = "stopped" if run.stop_event.is_set() else "completed"
        finished_at = utc_now_iso()
        run.status = final_status
        update_naukri_run(
            run_id,
            status=final_status,
            scraped_count=counts["scraped"],
            matched_count=counts["matched"],
            applied_count=counts["applied"],
            review_count=counts["review"],
            external_count=counts["external"],
            skipped_count=counts["skipped"],
            failed_count=counts["failed"],
            finished_at=finished_at,
        )
        run.publish(
            "done",
            {
                "run_id": run_id,
                "status": final_status,
                "scraped_count": counts["scraped"],
                "matched_count": counts["matched"],
                "applied_count": counts["applied"],
                "review_count": counts["review"],
                "external_count": counts["external"],
                "skipped_count": counts["skipped"],
                "failed_count": counts["failed"],
                "finished_at": finished_at,
            },
        )
    except Exception as exc:
        finished_at = utc_now_iso()
        run.status = "error"
        update_naukri_run(run_id, status="error", error_message=str(exc), finished_at=finished_at)
        await on_log("error", f"Naukri run failed: {exc}")
        run.publish("done", {"run_id": run_id, "status": "error", "error_message": str(exc), "finished_at": finished_at})
    finally:
        run.close_streams()


@app.get("/api/naukri/session", response_model=NaukriSessionStatus)
async def get_naukri_session() -> NaukriSessionStatus:
    return naukri_browser_manager.get_status()


@app.post("/api/naukri/login", response_model=NaukriSessionStatus)
async def open_naukri_login() -> NaukriSessionStatus:
    return await naukri_browser_manager.open_login()


@app.post("/api/naukri/profile/refresh")
async def trigger_naukri_profile_refresh(payload: NaukriProfileRefreshRequest) -> dict[str, Any]:
    return await refresh_naukri_profile(
        manager=naukri_browser_manager,
        resume_path=payload.resume_path,
        toggle_headline_period=payload.toggle_headline_period,
    )


@app.post("/api/naukri/start", response_model=NaukriRunSummary)
async def start_naukri_run(payload: NaukriSearchRequest) -> NaukriRunSummary:
    for active in active_naukri_runs.values():
        if not active.finished and active.status in ("running", "paused_login", "paused_review"):
            raise HTTPException(
                status_code=409,
                detail="A Naukri run is already active. Stop it before starting a new one.",
            )
    run_id = uuid.uuid4().hex
    summary = create_naukri_run(
        run_id=run_id,
        role=payload.role,
        location=payload.location,
        min_experience=payload.min_experience,
        max_experience=payload.max_experience,
        freshness_days=payload.freshness_days,
        mode=payload.mode,
        filters=payload.model_dump(),
    )
    active = ActiveNaukriRun(run_id=run_id, request=payload)
    active_naukri_runs[run_id] = active
    active.task = asyncio.create_task(_execute_naukri_task(active))
    return summary


@app.post("/api/naukri/stop/{run_id}")
async def stop_naukri_run(run_id: str) -> dict[str, str]:
    run = active_naukri_runs.get(run_id)
    if not run or run.finished:
        existing = get_naukri_run(run_id)
        if not existing:
            raise HTTPException(status_code=404, detail="Naukri run not found.")
        return {"run_id": run_id, "status": existing.status}
    run.stop_event.set()
    run.resume_event.set()
    return {"run_id": run_id, "status": "stopping"}


@app.post("/api/naukri/resume/{run_id}")
async def resume_naukri_run(run_id: str) -> dict[str, str]:
    run = active_naukri_runs.get(run_id)
    if not run or run.finished:
        raise HTTPException(status_code=404, detail="Active Naukri run not found.")
    run.resume_event.set()
    return {"run_id": run_id, "status": "resuming"}


@app.get("/api/naukri/stream/{run_id}")
async def stream_naukri_run(run_id: str):
    run = active_naukri_runs.get(run_id)
    if not run:
        detail = get_naukri_run(run_id)
        if not detail:
            raise HTTPException(status_code=404, detail="Naukri run not found.")

        async def replay():
            for log in detail.logs:
                yield _format_sse("log", log.model_dump())
            for job in detail.jobs:
                yield _format_sse("job", job.model_dump())
            if detail.latest_screenshot_b64:
                yield _format_sse("screenshot", {"image_b64": detail.latest_screenshot_b64})
            yield _format_sse(
                "done",
                {
                    "run_id": detail.run_id,
                    "status": detail.status,
                    "scraped_count": detail.scraped_count,
                    "matched_count": detail.matched_count,
                    "applied_count": detail.applied_count,
                    "review_count": detail.review_count,
                    "external_count": detail.external_count,
                    "skipped_count": detail.skipped_count,
                    "failed_count": detail.failed_count,
                    "finished_at": detail.finished_at,
                },
            )

        return StreamingResponse(
            replay(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "Connection": "keep-alive", "X-Accel-Buffering": "no"},
        )

    queue: asyncio.Queue[Optional[dict[str, Any]]] = asyncio.Queue(maxsize=500)
    history_snapshot = list(run.history)
    is_finished = run.finished
    if not is_finished:
        run.subscribers.append(queue)

    async def gen():
        try:
            for item in history_snapshot:
                yield _format_sse(item["event"], item["data"])
            if is_finished:
                return
            while True:
                try:
                    item = await asyncio.wait_for(queue.get(), timeout=15.0)
                except asyncio.TimeoutError:
                    yield ": keepalive\n\n"
                    continue
                if item is None:
                    break
                yield _format_sse(item["event"], item["data"])
        finally:
            if queue in run.subscribers:
                run.subscribers.remove(queue)

    return StreamingResponse(
        gen(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "Connection": "keep-alive", "X-Accel-Buffering": "no"},
    )


@app.get("/api/naukri/runs", response_model=list[NaukriRunSummary])
async def get_naukri_runs() -> list[NaukriRunSummary]:
    return list_naukri_runs()


@app.get("/api/naukri/runs/{run_id}", response_model=NaukriRunDetail)
async def get_naukri_run_detail(run_id: str) -> NaukriRunDetail:
    detail = get_naukri_run(run_id)
    if not detail:
        raise HTTPException(status_code=404, detail="Naukri run not found.")
    return detail


@app.delete("/api/naukri/runs/{run_id}")
async def remove_naukri_run(run_id: str) -> dict[str, Any]:
    run = active_naukri_runs.get(run_id)
    if run and not run.finished:
        raise HTTPException(status_code=409, detail="Stop the active Naukri run before deleting it.")
    deleted = delete_naukri_run(run_id)
    if not deleted:
        raise HTTPException(status_code=404, detail="Naukri run not found.")
    active_naukri_runs.pop(run_id, None)
    return {"deleted": True, "run_id": run_id}


@app.get("/api/naukri/applications", response_model=list[NaukriApplicationRecord])
async def get_naukri_applications() -> list[NaukriApplicationRecord]:
    return list_naukri_applications()


@app.delete("/api/naukri/applications/{naukri_job_id}")
async def remove_naukri_application(naukri_job_id: str) -> dict[str, Any]:
    deleted = delete_naukri_application(naukri_job_id)
    if not deleted:
        raise HTTPException(status_code=404, detail="Naukri application not found.")
    return {"deleted": True, "naukri_job_id": naukri_job_id}


@app.get("/api/naukri/qa/common")
async def get_common_naukri_qa(role: str = Query(default="data-engineer")) -> list[dict[str, Any]]:
    saved = list_qa_memory(role=role)
    saved_map: dict[str, Any] = {}
    for entry in saved:
        key = " ".join(entry.question.lower().split())
        if key not in saved_map:
            saved_map[key] = entry
    out: list[dict[str, Any]] = []
    for item in COMMON_NAUKRI_QUESTIONS:
        q = item["question"]
        key = " ".join(q.lower().split())
        match = saved_map.get(key)
        out.append({
            "category": item["category"],
            "question": q,
            "placeholder": item["placeholder"],
            "saved_id": match.id if match else None,
            "answer": match.answer if match else "",
        })
    return out


# ---------------------------------------------------------------------------
# Universal External Auto-Apply Endpoints
# ---------------------------------------------------------------------------


@dataclass
class ActiveExternalJob:
    app_id: str
    request: ExternalApplyStartRequest
    status: str = "running"
    stop_event: asyncio.Event = field(default_factory=asyncio.Event)
    resume_event: asyncio.Event = field(default_factory=asyncio.Event)
    subscribers: list[asyncio.Queue[Optional[dict[str, Any]]]] = field(default_factory=list)
    history: list[dict[str, Any]] = field(default_factory=list)
    fields: list[ExternalFieldAudit] = field(default_factory=list)
    task: Optional[asyncio.Task[None]] = None
    finished: bool = False

    def publish(self, event_name: str, data: dict[str, Any]) -> None:
        envelope = {"event": event_name, "data": data}
        self.history.append(envelope)
        for q in list(self.subscribers):
            try:
                q.put_nowait(envelope)
            except asyncio.QueueFull:
                pass

    def close_streams(self) -> None:
        self.finished = True
        for q in list(self.subscribers):
            try:
                q.put_nowait(None)
            except asyncio.QueueFull:
                pass


async def _execute_external_task(job: ActiveExternalJob) -> None:
    app_id = job.app_id
    req = job.request

    async def on_log(level: str, message: str) -> None:
        entry = LogEntry(level=level, message=message, timestamp=utc_now_iso())
        update_external_app(app_id, log_entry=entry)
        job.publish("log", entry.model_dump())

    async def on_field(audit: ExternalFieldAudit) -> None:
        job.fields.append(audit)
        update_external_app(app_id, fields=job.fields)
        job.publish("field", audit.model_dump())

    async def on_screenshot(b64: str) -> None:
        update_external_app(app_id, latest_screenshot_b64=b64)
        job.publish("screenshot", {"image_b64": b64})

    async def on_status(new_status: str) -> None:
        job.status = new_status
        update_external_app(app_id, status=new_status)
        job.publish("status", {"app_id": app_id, "status": new_status})

    try:
        result = await run_external_application(
            manager=external_browser_manager,
            job_url=req.job_url,
            role=req.role,
            company=req.company,
            job_title=req.job_title,
            resume_path=req.resume_path,
            resume_b64=req.resume_b64,
            resume_file_name=req.resume_file_name,
            auto_submit=req.auto_submit,
            use_ai=req.use_ai,
            stop_event=job.stop_event,
            resume_event=job.resume_event,
            on_log=on_log,
            on_field=on_field,
            on_screenshot=on_screenshot,
            on_status=on_status,
        )
        final_status = result.get("status", "ready_review")
        finished_at = utc_now_iso()
        job.status = final_status
        update_external_app(
            app_id,
            status=final_status,
            platform=result.get("platform"),
            error_message=result.get("error_message"),
            finished_at=finished_at,
        )
        job.publish(
            "done",
            {
                "app_id": app_id,
                "status": final_status,
                "platform": result.get("platform"),
                "error_message": result.get("error_message"),
                "finished_at": finished_at,
            },
        )
    except Exception as exc:
        finished_at = utc_now_iso()
        job.status = "error"
        update_external_app(app_id, status="error", error_message=str(exc), finished_at=finished_at)
        await on_log("error", f"External apply failed: {exc}")
        job.publish("done", {"app_id": app_id, "status": "error", "error_message": str(exc), "finished_at": finished_at})
    finally:
        job.close_streams()


@app.post("/api/external/apply/start", response_model=ExternalApplicationRecord)
async def start_external_apply(payload: ExternalApplyStartRequest) -> ExternalApplicationRecord:
    platform = detect_ats_platform(payload.job_url)
    app_id = uuid.uuid4().hex
    rec = create_external_app(
        app_id=app_id,
        job_url=payload.job_url.strip(),
        platform=platform,
        company=payload.company.strip(),
        job_title=payload.job_title.strip(),
        role=payload.role,
    )
    job = ActiveExternalJob(app_id=app_id, request=payload)
    active_external_jobs[app_id] = job
    job.task = asyncio.create_task(_execute_external_task(job))
    return rec


@app.post("/api/external/apply/stop/{app_id}")
async def stop_external_apply(app_id: str) -> dict[str, str]:
    job = active_external_jobs.get(app_id)
    if not job or job.finished:
        existing = get_external_app(app_id)
        if not existing:
            raise HTTPException(status_code=404, detail="External application not found.")
        return {"app_id": app_id, "status": existing.status}
    job.stop_event.set()
    job.resume_event.set()
    return {"app_id": app_id, "status": "stopping"}


@app.post("/api/external/apply/resume/{app_id}")
async def resume_external_apply(app_id: str) -> dict[str, str]:
    job = active_external_jobs.get(app_id)
    if not job or job.finished:
        raise HTTPException(status_code=404, detail="Active external application not found.")
    job.resume_event.set()
    return {"app_id": app_id, "status": "resuming"}


@app.get("/api/external/apply/stream/{app_id}")
async def stream_external_apply(app_id: str):
    job = active_external_jobs.get(app_id)
    if not job:
        rec = get_external_app(app_id)
        if not rec:
            raise HTTPException(status_code=404, detail="External application not found.")

        async def replay():
            for log in rec.logs:
                yield _format_sse("log", log.model_dump())
            for fld in rec.fields:
                yield _format_sse("field", fld.model_dump())
            if rec.latest_screenshot_b64:
                yield _format_sse("screenshot", {"image_b64": rec.latest_screenshot_b64})
            yield _format_sse(
                "done",
                {"app_id": rec.app_id, "status": rec.status, "platform": rec.platform, "finished_at": rec.finished_at},
            )

        return StreamingResponse(
            replay(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "Connection": "keep-alive", "X-Accel-Buffering": "no"},
        )

    queue: asyncio.Queue[Optional[dict[str, Any]]] = asyncio.Queue(maxsize=400)
    snapshot = list(job.history)
    is_finished = job.finished
    if not is_finished:
        job.subscribers.append(queue)

    async def gen():
        try:
            for item in snapshot:
                yield _format_sse(item["event"], item["data"])
            if is_finished:
                return
            while True:
                try:
                    item = await asyncio.wait_for(queue.get(), timeout=15.0)
                except asyncio.TimeoutError:
                    yield ": keepalive\n\n"
                    continue
                if item is None:
                    break
                yield _format_sse(item["event"], item["data"])
        finally:
            if queue in job.subscribers:
                job.subscribers.remove(queue)

    return StreamingResponse(
        gen(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "Connection": "keep-alive", "X-Accel-Buffering": "no"},
    )


@app.get("/api/external/applications", response_model=list[ExternalApplicationRecord])
async def get_external_applications() -> list[ExternalApplicationRecord]:
    return list_external_apps()


@app.delete("/api/external/applications/{app_id}")
async def remove_external_application(app_id: str) -> dict[str, Any]:
    job = active_external_jobs.get(app_id)
    if job and not job.finished:
        raise HTTPException(status_code=409, detail="Stop the active external application before deleting it.")
    deleted = delete_external_app(app_id)
    if not deleted:
        raise HTTPException(status_code=404, detail="External application not found.")
    active_external_jobs.pop(app_id, None)
    return {"deleted": True, "app_id": app_id}


# ---------------------------------------------------------------------------
# Manual Daily Autopilot Trigger Endpoints
# ---------------------------------------------------------------------------

_autopilot_proc: Optional[Any] = None


@app.get("/api/autopilot/status")
async def get_autopilot_status() -> dict[str, Any]:
    global _autopilot_proc
    running = _autopilot_proc is not None and _autopilot_proc.poll() is None
    last_run: Optional[dict[str, Any]] = None
    try:
        import sqlite3
        db_file = Path(__file__).resolve().parent / "data" / "runs.db"
        if db_file.exists():
            with sqlite3.connect(db_file, timeout=10.0) as conn:
                conn.row_factory = sqlite3.Row
                row = conn.execute(
                    "SELECT run_id, slot, started_at, finished_at, dry_run, summary_json FROM autopilot_runs ORDER BY started_at DESC LIMIT 1"
                ).fetchone()
                if row:
                    summary = json.loads(row["summary_json"] or "{}")
                    last_run = {
                        "run_id": row["run_id"],
                        "slot": row["slot"],
                        "finished_at_ist": summary.get("finished_at_ist") or row["finished_at"],
                        "naukri_applied": len(summary.get("naukri_applied") or []),
                        "hiring_managers_emailed": len(summary.get("hiring_managers_emailed") or []),
                        "external_links": len(summary.get("external_links") or []),
                        "warnings": summary.get("warnings") or [],
                    }
    except Exception:
        pass
    return {"running": running, "last_run": last_run}


@app.post("/api/autopilot/run")
async def trigger_autopilot_run() -> dict[str, Any]:
    import subprocess
    global _autopilot_proc
    if _autopilot_proc is not None and _autopilot_proc.poll() is None:
        return {"started": False, "running": True, "message": "Autopilot is already running."}
    script_path = Path(__file__).resolve().parent / "daily_autopilot.py"
    _autopilot_proc = subprocess.Popen(
        [sys.executable, str(script_path), "--slot", "manual-ui"],
        cwd=str(Path(__file__).resolve().parent.parent),
    )
    return {
        "started": True,
        "running": True,
        "pid": _autopilot_proc.pid,
        "message": "Daily Autopilot started! Report email will be sent to padavalasai851@gmail.com when complete.",
    }


_digest_proc: Optional[Any] = None


@app.get("/api/autopilot/digest/status")
async def get_digest_status() -> dict[str, Any]:
    global _digest_proc
    running = _digest_proc is not None and _digest_proc.poll() is None
    last_digest: Optional[dict[str, Any]] = None
    try:
        import sqlite3
        db_file = Path(__file__).resolve().parent / "data" / "runs.db"
        if db_file.exists():
            with sqlite3.connect(db_file, timeout=10.0) as conn:
                row = conn.execute(
                    "SELECT payload_json FROM digest_runs ORDER BY created_at DESC LIMIT 1"
                ).fetchone()
                if row:
                    last_digest = json.loads(row[0] or "{}")
    except Exception:
        pass
    return {"running": running, "last_digest": last_digest}


@app.post("/api/autopilot/digest")
async def trigger_digest_run(request: Request) -> dict[str, Any]:
    import subprocess
    global _digest_proc
    if _digest_proc is not None and _digest_proc.poll() is None:
        return {"started": False, "running": True, "message": "Digest scan is already running."}
    try:
        body = await request.json()
    except Exception:
        body = {}
    hours = max(1, min(720, int(body.get("hours") or 24)))
    min_managers = max(10, min(30, int(body.get("min_managers") or 10)))
    role = str(body.get("role") or "Data Engineer").strip() or "Data Engineer"
    script_path = Path(__file__).resolve().parent / "job_hm_digest.py"
    _digest_proc = subprocess.Popen(
        [
            sys.executable,
            str(script_path),
            "--role", role,
            "--hours", str(hours),
            "--min-managers", str(min_managers),
        ],
        cwd=str(Path(__file__).resolve().parent.parent),
    )
    return {
        "started": True,
        "running": True,
        "pid": _digest_proc.pid,
        "message": f"Scanning past {hours}h for '{role}' + all discovered hiring managers (min {min_managers}, no cap). Email will arrive at padavalasai851@gmail.com shortly!",
    }


# ---------------------------------------------------------------------------
# Instahyre Session, Login & Manual Run Endpoints
# ---------------------------------------------------------------------------

@app.get("/api/instahyre/session")
async def get_instahyre_session() -> dict[str, Any]:
    return instahyre_browser_manager.get_status()


@app.post("/api/instahyre/login")
async def open_instahyre_login() -> dict[str, Any]:
    try:
        status = await instahyre_browser_manager.open_login()
        return {
            "opened": True,
            "status": status,
            "message": (
                "Instahyre browser opened. Sign in manually once; your session is saved automatically."
                if not status.get("logged_in")
                else "Instahyre session is already connected."
            ),
        }
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Failed to open Instahyre browser: {exc}") from exc


@app.post("/api/instahyre/run")
async def run_instahyre_now(request: Request) -> dict[str, Any]:
    try:
        body = await request.json()
    except Exception:
        body = {}
    role = str(body.get("role") or "Data Engineer").strip() or "Data Engineer"
    max_apply = max(1, min(30, int(body.get("max_apply") or 12)))
    min_salary_lpa = float(body.get("min_salary_lpa") if body.get("min_salary_lpa") is not None else 10.0)
    dry_run = bool(body.get("dry_run", False))
    try:
        # Shutdown idle login browser so persistent session lock isn't held by two contexts
        await instahyre_browser_manager.shutdown()
        result = await run_instahyre_scrape_and_apply(
            role=role,
            max_apply=max_apply,
            min_salary_lpa=min_salary_lpa,
            dry_run=dry_run,
        )
        return result
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Instahyre run failed: {exc}") from exc


if __name__ == "__main__":
    import uvicorn

    uvicorn.run("main:app", host="127.0.0.1", port=8000, reload=False)
