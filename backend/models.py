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


RunMode = Literal["people", "posts", "jobs"]
DatePostedFilter = Literal["any", "past-24h", "past-week", "past-month"]
PostSortBy = Literal["date_posted", "relevance"]
JobExperienceLevel = Literal["internship", "entry-level", "associate", "mid-senior", "director", "executive"]
JobTypeFilter = Literal["full-time", "part-time", "contract", "temporary", "internship"]
WorkplaceTypeFilter = Literal["on-site", "remote", "hybrid"]
JobExperienceFilterMode = Literal["all", "exclude-over", "strict-range"]
JobSortBy = Literal["DD", "R"]


class JobScrapeRequest(BaseModel):
    query: str = Field(..., min_length=1, max_length=200, description="Job title or search keywords")
    max_jobs: int = Field(default=15, ge=1, le=100, description="Maximum matching job postings to return")
    location: str = Field(default="India", max_length=120)
    company: str = Field(default="", max_length=120)
    date_posted: DatePostedFilter = Field(default="past-week")
    experience_levels: list[JobExperienceLevel] = Field(default_factory=list)
    job_types: list[JobTypeFilter] = Field(default_factory=list)
    workplace_types: list[WorkplaceTypeFilter] = Field(default_factory=list)
    easy_apply_only: bool = Field(default=False)
    under_10_applicants: bool = Field(default=False)
    sort_by: JobSortBy = Field(default="DD", description="DD = Most recent, R = Most relevant")
    candidate_role: str = Field(default="data-engineer", max_length=40)
    candidate_years: float = Field(default=1.5, ge=0.0, le=30.0)
    candidate_skills: list[str] = Field(default_factory=list)
    resume_text: str = Field(default="", max_length=25000)
    experience_filter_mode: JobExperienceFilterMode = Field(default="exclude-over")
    strict_title_match: bool = Field(default=True)
    small_orgs_priority: bool = Field(default=True)
    small_orgs_only: bool = Field(default=False)
    min_match_score: int = Field(default=0, ge=0, le=100)
    min_delay: float = Field(default=3.0, ge=1.0, le=60.0)
    max_delay: float = Field(default=6.0, ge=1.0, le=60.0)

    @field_validator("query")
    @classmethod
    def strip_job_query(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("Job search query cannot be empty.")
        return cleaned

    @model_validator(mode="after")
    def validate_job_delays(self) -> "JobScrapeRequest":
        if self.max_delay < self.min_delay:
            raise ValueError("max_delay must be greater than or equal to min_delay.")
        return self


class PostScrapeRequest(BaseModel):
    query: str = Field(..., min_length=1, max_length=200, description="Role or title to search in LinkedIn posts")
    max_posts: int = Field(default=20, ge=1, le=100, description="Maximum posts to scan")
    date_posted: DatePostedFilter = Field(default="past-week", description="LinkedIn post date filter")
    sort_by: PostSortBy = Field(default="date_posted", description="Sort order for LinkedIn posts")
    include_hiring_keyword: bool = Field(default=True, description="Append 'hiring' to the search query when absent")
    only_hiring: bool = Field(default=True, description="Only keep posts classified as hiring posts")
    min_delay: float = Field(default=3.0, ge=1.0, le=60.0, description="Minimum delay in seconds between scroll batches")
    max_delay: float = Field(default=6.0, ge=1.0, le=60.0, description="Maximum delay in seconds between scroll batches")

    @field_validator("query")
    @classmethod
    def strip_query(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("Search title cannot be empty.")
        return cleaned

    @model_validator(mode="after")
    def validate_delays(self) -> "PostScrapeRequest":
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


class HiringPostResult(BaseModel):
    post_key: str
    author_name: str = "Unknown Author"
    author_headline: str = ""
    author_url: Optional[str] = None
    post_url: Optional[str] = None
    posted_text: str = ""
    role_title: Optional[str] = None
    experience: Optional[str] = None
    email: Optional[str] = None
    emails: list[str] = Field(default_factory=list)
    apply_link: Optional[str] = None
    all_links: list[str] = Field(default_factory=list)
    is_hiring: bool = True
    post_text: str = ""
    has_contact_info: bool = False
    status: ContactStatus = "skipped"
    checked_at: str


class SavedHiringPost(HiringPostResult):
    job_id: str
    source_query: str = ""
    first_seen_at: str
    last_seen_at: str
    seen_count: int = 1


class VisitedLinkRequest(BaseModel):
    url: str = Field(..., min_length=4, max_length=2000)
    kind: Literal["apply", "post"] = "apply"


# ---------------------------------------------------------------------------
# Workday Auto-Fill Models
# ---------------------------------------------------------------------------

WorkdayAppStatus = Literal[
    "running",
    "paused_auth",
    "ready_review",
    "submitted",
    "stopped",
    "error",
]
WorkdayFieldSource = Literal["profile", "qa_memory", "default", "ai_draft", "resume_parser", "unfilled"]


class WorkExperienceEntry(BaseModel):
    company: str = ""
    title: str = ""
    location: str = ""
    start_date: str = ""
    end_date: str = ""
    current: bool = False
    description: str = ""


class EducationEntry(BaseModel):
    school: str = ""
    degree: str = ""
    field_of_study: str = ""
    graduation_year: str = ""
    gpa: str = ""


class CandidateProfile(BaseModel):
    role: Literal["data-engineer", "sde1", "ai-ml"]
    full_name: str = ""
    first_name: str = ""
    last_name: str = ""
    email: str = ""
    phone_country_code: str = "+91"
    phone: str = ""
    address_line1: str = ""
    city: str = ""
    state: str = ""
    postal_code: str = ""
    country: str = "India"
    linkedin_url: str = ""
    github_url: str = ""
    portfolio_url: str = ""
    total_years_experience: float = 1.5
    current_company: str = ""
    current_title: str = ""
    skills: list[str] = Field(default_factory=list)
    summary: str = ""
    work_authorized: str = "Yes"
    requires_sponsorship: str = "No"
    notice_period: str = "30 days"
    current_ctc: str = ""
    expected_ctc: str = ""
    willing_to_relocate: str = "Yes"
    preferred_locations: str = ""
    referral_source: str = "LinkedIn"
    eeo_default: str = "Decline to answer"
    previously_worked: str = "No"
    work_experience: list[WorkExperienceEntry] = Field(default_factory=list)
    education: list[EducationEntry] = Field(default_factory=list)
    updated_at: Optional[str] = None


class QAEntry(BaseModel):
    id: Optional[int] = None
    question: str = Field(..., min_length=2, max_length=1000)
    answer: str = Field(..., min_length=1, max_length=4000)
    field_type: Literal["text", "textarea", "select", "radio", "checkbox"] = "text"
    role: str = "*"
    times_used: int = 0
    created_at: Optional[str] = None
    updated_at: Optional[str] = None


class WorkdayFieldAudit(BaseModel):
    field_label: str
    value: str = ""
    source: WorkdayFieldSource = "profile"
    step: str = ""
    needs_review: bool = False
    approved: bool = False
    field_type: str = "text"
    options: list[str] = Field(default_factory=list)
    automation_id: str = ""


class WorkdayStartRequest(BaseModel):
    job_url: str = Field(..., min_length=8, max_length=2000)
    role: Literal["data-engineer", "sde1", "ai-ml"] = "data-engineer"
    company: str = Field(default="", max_length=200)
    job_title: str = Field(default="", max_length=200)
    resume_path: str = Field(default="", max_length=1000)
    resume_file_name: str = Field(default="", max_length=300)
    use_ai_drafting: bool = Field(default=True)
    allow_duplicate: bool = Field(default=False)
    allow_local_test: bool = Field(default=False)


class WorkdayApplicationSummary(BaseModel):
    app_id: str
    job_url: str
    company: str = ""
    job_title: str = ""
    role: str = "data-engineer"
    resume_file_name: str = ""
    status: WorkdayAppStatus = "running"
    current_step: str = "Opening portal"
    filled_count: int = 0
    review_count: int = 0
    unknown_count: int = 0
    error_message: Optional[str] = None
    started_at: str
    updated_at: str
    finished_at: Optional[str] = None


class WorkdayApplicationDetail(WorkdayApplicationSummary):
    filled_fields: list[WorkdayFieldAudit] = Field(default_factory=list)
    needs_review_fields: list[WorkdayFieldAudit] = Field(default_factory=list)
    unknown_questions: list[WorkdayFieldAudit] = Field(default_factory=list)
    warnings: list[str] = Field(default_factory=list)
    logs: list[LogEntry] = Field(default_factory=list)
    screenshot_base64: Optional[str] = None


class WorkdayAppUpdateRequest(BaseModel):
    status: Optional[WorkdayAppStatus] = None
    approved_field_label: Optional[str] = None


class HiringTeamMember(BaseModel):
    name: str
    title: str = ""
    linkedin_url: Optional[str] = None


class MatchedJobResult(BaseModel):
    job_key: str
    linkedin_job_id: str = ""
    title: str
    company: str = ""
    company_url: Optional[str] = None
    org_size: str = "unknown"
    org_size_reason: str = ""
    location: str = ""
    workplace_type: str = "Unknown"
    employment_type: str = ""
    posted_text: str = ""
    experience_required: str = ""
    experience_min: Optional[float] = None
    experience_max: Optional[float] = None
    experience_fit: str = "unspecified"
    required_skills: list[str] = Field(default_factory=list)
    matching_skills: list[str] = Field(default_factory=list)
    missing_skills: list[str] = Field(default_factory=list)
    skill_match_pct: int = 0
    experience_match_pct: int = 0
    match_score: int = 0
    description: str = ""
    linkedin_job_url: str
    apply_url: Optional[str] = None
    is_easy_apply: bool = False
    hiring_manager_name: Optional[str] = None
    hiring_manager_title: Optional[str] = None
    hiring_manager_url: Optional[str] = None
    hiring_team: list[HiringTeamMember] = Field(default_factory=list)
    emails: list[str] = Field(default_factory=list)
    applicant_count_text: str = ""
    has_contact_info: bool = False
    checked_at: str


class SavedMatchedJob(MatchedJobResult):
    job_id: str
    source_query: str = ""
    first_seen_at: str
    last_seen_at: str
    seen_count: int = 1


class RunSummary(BaseModel):
    job_id: str
    mode: RunMode = "people"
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
    post_results: list[HiringPostResult] = Field(default_factory=list)
    job_results: list[MatchedJobResult] = Field(default_factory=list)
    logs: list[LogEntry] = Field(default_factory=list)


class StartScrapeResponse(BaseModel):
    job_id: str
    mode: RunMode = "people"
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


# ---------------------------------------------------------------------------
# Past 24 Hours Matching Jobs (Small-Scale / Multi-Source) Models
# ---------------------------------------------------------------------------

FreshJobSourceId = Literal[
    "startup_ats",
    "hn_search",
    "hackernews",
    "remotive",
    "remoteok",
    "himalayas",
    "arbeitnow",
    "jobicy",
    "weworkremotely",
    "workingnomads",
    "jsearch",
    "adzuna",
    "jooble",
]
OrgSizeCategory = Literal["small-scale", "startup", "mid-size", "enterprise", "unknown"]
FreshJobExpMode = Literal["strict", "overlap", "include-unspecified"]
FreshJobRunStatus = Literal["running", "completed", "stopped", "error"]


class FreshJobSourceInfo(BaseModel):
    id: FreshJobSourceId
    label: str
    kind: Literal["public", "api_key"]
    configured: bool
    small_org_focus: bool = True
    description: str = ""


class FreshJobSearchRequest(BaseModel):
    role: str = Field(..., min_length=1, max_length=200, description="Exact target role title")
    min_experience: float = Field(default=0.0, ge=0.0, le=30.0)
    max_experience: float = Field(default=2.0, ge=0.0, le=30.0)
    hours: int = Field(default=24, ge=1, le=720, description="Lookback window in hours")
    location: str = Field(default="India", max_length=120)
    include_remote_global: bool = Field(default=True)
    strict_title_match: bool = Field(default=True)
    exp_mode: FreshJobExpMode = Field(default="strict")
    small_orgs_only: bool = Field(default=True)
    sources: list[FreshJobSourceId] = Field(default_factory=list)
    skills: list[str] = Field(default_factory=list)

    @field_validator("role")
    @classmethod
    def strip_role(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("Role cannot be empty.")
        return cleaned

    @model_validator(mode="after")
    def validate_experience_range(self) -> "FreshJobSearchRequest":
        if self.max_experience < self.min_experience:
            raise ValueError("max_experience must be greater than or equal to min_experience.")
        return self


class FreshJobSourceStat(BaseModel):
    source: FreshJobSourceId
    label: str
    status: Literal["pending", "running", "ok", "skipped", "error"] = "pending"
    fetched_count: int = 0
    within_hours_count: int = 0
    matched_count: int = 0
    message: str = ""


class FreshJobResult(BaseModel):
    job_key: str
    title: str
    company: str = "Unknown"
    org_size: OrgSizeCategory = "unknown"
    org_size_reason: str = ""
    location: str = ""
    workplace_type: str = "Unknown"
    experience_required: str = ""
    experience_min: Optional[float] = None
    experience_max: Optional[float] = None
    experience_match_status: Literal["exact", "overlap", "unspecified"] = "unspecified"
    required_skills: list[str] = Field(default_factory=list)
    matching_skills: list[str] = Field(default_factory=list)
    match_score: int = 0
    source: FreshJobSourceId
    source_label: str = ""
    posted_at: str = ""
    age_hours: float = 0.0
    apply_url: str
    original_url: str = ""
    emails: list[str] = Field(default_factory=list)
    snippet: str = ""
    salary: str = ""
    is_matched: bool = True
    unmatched_reasons: list[str] = Field(default_factory=list)
    checked_at: str


class FreshJobRunSummary(BaseModel):
    run_id: str
    role: str
    min_experience: float
    max_experience: float
    hours: int
    location: str = ""
    strict_title_match: bool = True
    exp_mode: FreshJobExpMode = "strict"
    small_orgs_only: bool = True
    status: FreshJobRunStatus = "running"
    total_fetched: int = 0
    within_hours_count: int = 0
    matched_count: int = 0
    small_org_count: int = 0
    error_message: Optional[str] = None
    started_at: str
    finished_at: Optional[str] = None


class FreshJobRunDetail(FreshJobRunSummary):
    source_stats: list[FreshJobSourceStat] = Field(default_factory=list)
    results: list[FreshJobResult] = Field(default_factory=list)
    logs: list[LogEntry] = Field(default_factory=list)


# ---------------------------------------------------------------------------
# Naukri Scraper & Safe Auto-Apply Models
# ---------------------------------------------------------------------------

NaukriApplyMode = Literal["scrape_only", "review", "auto_direct"]
NaukriWorkplaceFilter = Literal["remote", "hybrid", "wfo"]
NaukriApplyType = Literal["direct", "external", "workday", "unknown"]
NaukriExpFilterMode = Literal["exclude-over", "strict", "include-unspecified"]
NaukriJobStatus = Literal[
    "discovered",
    "matched",
    "skipped",
    "applied",
    "ready_review",
    "external_saved",
    "failed",
]
NaukriRunStatus = Literal["running", "paused_login", "paused_review", "completed", "stopped", "error"]


class NaukriSessionStatus(BaseModel):
    session_exists: bool
    logged_in: bool
    status: Literal["connected", "not_logged_in", "browser_open"]
    session_dir: str
    browser_open: bool
    last_checked: Optional[str] = None
    message: str


class NaukriSearchRequest(BaseModel):
    role: str = Field(..., min_length=1, max_length=150, description="Target job title")
    location: str = Field(default="India", max_length=150)
    min_experience: int = Field(default=0, ge=0, le=30)
    max_experience: int = Field(default=3, ge=0, le=30)
    freshness_days: int = Field(default=7, ge=1, le=30)
    workplace_types: list[NaukriWorkplaceFilter] = Field(default_factory=list)
    sort_by: Literal["date", "relevance"] = Field(default="date")
    strict_title_match: bool = Field(default=True)
    exp_filter_mode: NaukriExpFilterMode = Field(default="exclude-over")
    min_salary_lpa: float = Field(default=10.0, ge=0.0, le=200.0, description="Minimum annual salary in Lakhs (0 = no filter)")
    include_unspecified_salary: bool = Field(default=True, description="Keep jobs whose salary is not disclosed")
    direct_apply_only: bool = Field(default=True)
    exclude_keywords: list[str] = Field(default_factory=list)
    candidate_role: str = Field(default="data-engineer", max_length=40)
    candidate_skills: list[str] = Field(default_factory=list)
    mode: NaukriApplyMode = Field(default="auto_direct")
    max_jobs_to_scrape: int = Field(default=30, ge=5, le=100)
    max_pages: int = Field(default=4, ge=1, le=10)
    max_apply: int = Field(default=10, ge=1, le=25)
    min_delay: float = Field(default=4.0, ge=2.0, le=30.0)
    max_delay: float = Field(default=8.0, ge=2.0, le=45.0)
    use_ai_for_unknown: bool = Field(default=True)

    @field_validator("role")
    @classmethod
    def strip_naukri_role(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("Role is required.")
        return cleaned

    @model_validator(mode="after")
    def validate_naukri_ranges(self) -> "NaukriSearchRequest":
        if self.max_experience < self.min_experience:
            raise ValueError("max_experience must be >= min_experience.")
        if self.max_delay < self.min_delay:
            raise ValueError("max_delay must be >= min_delay.")
        return self


class NaukriAnswerAudit(BaseModel):
    question: str
    answer: str
    source: str = "profile"  # profile | qa_memory | ai_draft | manual
    needs_review: bool = False


class NaukriJobItem(BaseModel):
    naukri_job_id: str
    title: str
    company: str = "Unknown"
    location: str = ""
    workplace_type: str = "Unknown"
    experience_text: str = ""
    experience_min: Optional[float] = None
    experience_max: Optional[float] = None
    salary_text: str = ""
    posted_text: str = ""
    skills: list[str] = Field(default_factory=list)
    matching_skills: list[str] = Field(default_factory=list)
    match_score: int = 0
    jd_url: str
    external_url: Optional[str] = None
    apply_type: NaukriApplyType = "unknown"
    status: NaukriJobStatus = "discovered"
    skip_reason: str = ""
    answers: list[NaukriAnswerAudit] = Field(default_factory=list)
    error_message: Optional[str] = None
    checked_at: str


class NaukriRunSummary(BaseModel):
    run_id: str
    role: str
    location: str = ""
    min_experience: int = 0
    max_experience: int = 3
    freshness_days: int = 7
    mode: NaukriApplyMode = "review"
    status: NaukriRunStatus = "running"
    scraped_count: int = 0
    matched_count: int = 0
    applied_count: int = 0
    review_count: int = 0
    external_count: int = 0
    skipped_count: int = 0
    failed_count: int = 0
    error_message: Optional[str] = None
    latest_screenshot_b64: Optional[str] = None
    started_at: str
    finished_at: Optional[str] = None


class NaukriRunDetail(NaukriRunSummary):
    filters: dict[str, Any] = Field(default_factory=dict)
    jobs: list[NaukriJobItem] = Field(default_factory=list)
    logs: list[LogEntry] = Field(default_factory=list)


class NaukriApplicationRecord(BaseModel):
    naukri_job_id: str
    title: str
    company: str = ""
    location: str = ""
    jd_url: str
    external_url: Optional[str] = None
    apply_type: NaukriApplyType = "direct"
    status: NaukriJobStatus = "applied"
    answers: list[NaukriAnswerAudit] = Field(default_factory=list)
    notes: str = ""
    error_message: Optional[str] = None
    updated_at: str


class NaukriProfileRefreshRequest(BaseModel):
    resume_path: Optional[str] = None
    toggle_headline_period: bool = True


# ---------------------------------------------------------------------------
# Universal External Auto-Apply Models
# ---------------------------------------------------------------------------

class ExternalFieldAudit(BaseModel):
    field_label: str
    value: str = ""
    source: str = "profile"  # profile | qa_memory | ai_draft | resume | manual
    field_type: str = "text"
    needs_review: bool = False


class ExternalApplyStartRequest(BaseModel):
    job_url: str = Field(..., min_length=8, max_length=2000)
    company: str = Field(default="", max_length=200)
    job_title: str = Field(default="", max_length=200)
    role: str = Field(default="data-engineer", max_length=40)
    resume_path: Optional[str] = None
    resume_b64: Optional[str] = None
    resume_file_name: Optional[str] = None
    auto_submit: bool = Field(default=True)
    use_ai: bool = Field(default=True)


class ExternalApplicationRecord(BaseModel):
    app_id: str
    job_url: str
    platform: str = "generic"
    company: str = ""
    job_title: str = ""
    role: str = "data-engineer"
    status: str = "running"  # running | paused_auth | ready_review | submitted | handoff_workday | stopped | error
    fields: list[ExternalFieldAudit] = Field(default_factory=list)
    logs: list[LogEntry] = Field(default_factory=list)
    latest_screenshot_b64: Optional[str] = None
    error_message: Optional[str] = None
    started_at: str
    finished_at: Optional[str] = None
