from __future__ import annotations

import asyncio
import json
import sys
import uuid
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from typing import Any, Literal, Optional

if sys.platform == "win32":
    asyncio.set_event_loop_policy(asyncio.WindowsProactorEventLoopPolicy())

from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response, StreamingResponse

from models import (
    ContactResult,
    JobActionResponse,
    LoginActionResponse,
    RunDetail,
    RunSummary,
    ScrapeRequest,
    SessionStatus,
    StartScrapeResponse,
)
from scraper import BrowserManager, run_linkedin_scrape
from storage import (
    append_log,
    create_run,
    delete_run,
    export_run_csv,
    export_run_json,
    get_run,
    init_db,
    list_runs,
    update_run,
    upsert_contact,
    utc_now_iso,
)


@dataclass
class ActiveJob:
    job_id: str
    request: ScrapeRequest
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
active_jobs: dict[str, ActiveJob] = {}
current_job_id: Optional[str] = None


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


@app.get("/api/health")
async def health() -> dict[str, str]:
    return {"status": "ok"}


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
        status="running",
        query=payload.query,
        max_profiles=payload.max_profiles,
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


if __name__ == "__main__":
    import uvicorn

    uvicorn.run("main:app", host="127.0.0.1", port=8000, reload=False)
