from __future__ import annotations

from typing import Literal, Optional

from pydantic import BaseModel, Field, field_validator, model_validator


class ScrapeRequest(BaseModel):
    query: str = Field(..., min_length=1, max_length=200, description="LinkedIn People search keyword")
    max_profiles: int = Field(default=15, ge=1, le=200, description="Maximum profiles to inspect")
    min_delay: float = Field(default=5.0, ge=1.0, le=120.0, description="Minimum delay in seconds between profile visits")
    max_delay: float = Field(default=10.0, ge=1.0, le=120.0, description="Maximum delay in seconds between profile visits")

    @field_validator("query")
    @classmethod
    def strip_query(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("Search query cannot be empty.")
        return cleaned

    @model_validator(mode="after")
    def validate_delays(self) -> "ScrapeRequest":
        if self.max_delay < self.min_delay:
            raise ValueError("max_delay must be greater than or equal to min_delay.")
        return self


ContactStatus = Literal["found", "skipped", "error"]
RunStatus = Literal["running", "paused_login", "completed", "stopped", "error"]


class ContactResult(BaseModel):
    name: str
    headline: str = ""
    location: str = ""
    linkedin_url: str
    email: Optional[str] = None
    phone: Optional[str] = None
    website: Optional[str] = None
    twitter: Optional[str] = None
    has_contact_info: bool = False
    status: ContactStatus = "skipped"
    error_message: Optional[str] = None
    checked_at: str


class LogEntry(BaseModel):
    level: Literal["info", "success", "warn", "error", "skip", "auth"] = "info"
    message: str
    timestamp: str


class RunSummary(BaseModel):
    job_id: str
    query: str
    max_profiles: int
    min_delay: float
    max_delay: float
    status: RunStatus
    checked_count: int = 0
    found_count: int = 0
    total_collected: int = 0
    started_at: str
    finished_at: Optional[str] = None
    error_message: Optional[str] = None


class RunDetail(RunSummary):
    results: list[ContactResult] = Field(default_factory=list)
    logs: list[LogEntry] = Field(default_factory=list)


class StartScrapeResponse(BaseModel):
    job_id: str
    status: RunStatus
    query: str
    max_profiles: int
    min_delay: float
    max_delay: float
    started_at: str


class JobActionResponse(BaseModel):
    job_id: str
    status: str
    message: str


class SessionStatus(BaseModel):
    session_exists: bool
    logged_in: bool
    status: Literal["connected", "not_logged_in", "unknown"]
    session_dir: str
    browser_open: bool = False
    last_checked: Optional[str] = None
    message: str


class LoginActionResponse(BaseModel):
    opened: bool
    status: SessionStatus
    message: str
