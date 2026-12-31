from __future__ import annotations

import re
from typing import Any, Optional

# Curated technical skill taxonomy mapped to canonical display names and lowercase aliases.
TECH_SKILL_ALIASES: dict[str, tuple[str, ...]] = {
    # Languages
    "Python": ("python",),
    "Java": ("java",),
    "JavaScript": ("javascript", "js"),
    "TypeScript": ("typescript", "ts"),
    "Go": ("golang", "go lang"),
    "C++": ("c++", "cpp"),
    "C#": ("c#", "csharp", ".net"),
    "Scala": ("scala",),
    "SQL": ("sql", "structured query language"),
    "R": (" r ", "r programming", "rstudio"),
    "Shell / Bash": ("bash", "shell scripting", "shell script"),
    # Web / Backend
    "Node.js": ("node.js", "nodejs", "node js"),
    "React": ("react", "reactjs", "react.js"),
    "Next.js": ("next.js", "nextjs"),
    "Angular": ("angular",),
    "Vue.js": ("vue.js", "vuejs"),
    "FastAPI": ("fastapi", "fast api"),
    "Django": ("django",),
    "Flask": ("flask",),
    "Spring Boot": ("spring boot", "springboot"),
    "Express.js": ("express.js", "expressjs"),
    "REST APIs": ("rest api", "rest apis", "restful", "restful api"),
    "GraphQL": ("graphql",),
    "Microservices": ("microservices", "microservice"),
    "System Design": ("system design", "distributed systems"),
    "DSA": ("data structures", "algorithms", "dsa"),
    # Data Engineering
    "PySpark": ("pyspark",),
    "Apache Spark": ("apache spark", "spark sql", "spark"),
    "Databricks": ("databricks", "delta lake"),
    "Azure Data Factory": ("azure data factory", "adf"),
    "Airflow": ("airflow", "apache airflow"),
    "Kafka": ("kafka", "apache kafka"),
    "Snowflake": ("snowflake",),
    "BigQuery": ("bigquery", "big query"),
    "Redshift": ("redshift",),
    "dbt": ("dbt", "data build tool"),
    "ETL/ELT": ("etl", "elt", "etl/elt", "data pipeline", "data pipelines"),
    "Data Warehousing": ("data warehouse", "data warehousing", "lakehouse"),
    "Data Modeling": ("data modeling", "data modelling"),
    "Hive": ("hive", "apache hive"),
    "Hadoop": ("hadoop",),
    "Flink": ("apache flink", "flink"),
    "Synapse": ("synapse", "azure synapse"),
    "Power BI": ("power bi", "powerbi"),
    "Tableau": ("tableau",),
    "Looker": ("looker",),
    # Databases
    "PostgreSQL": ("postgresql", "postgres"),
    "MySQL": ("mysql",),
    "MongoDB": ("mongodb", "mongo db"),
    "Redis": ("redis",),
    "DynamoDB": ("dynamodb",),
    "Cassandra": ("cassandra",),
    "Elasticsearch": ("elasticsearch", "elastic search"),
    "SQL Server": ("sql server", "mssql", "t-sql"),
    # AI / ML / GenAI
    "PyTorch": ("pytorch",),
    "TensorFlow": ("tensorflow",),
    "Scikit-learn": ("scikit-learn", "sklearn"),
    "Machine Learning": ("machine learning", "ml models", "supervised learning"),
    "Deep Learning": ("deep learning", "neural networks"),
    "Computer Vision": ("computer vision", "opencv", "object detection", "image processing"),
    "NLP": ("nlp", "natural language processing"),
    "Transformers": ("transformers", "huggingface", "hugging face"),
    "LLMs": ("llm", "llms", "large language model", "large language models"),
    "Generative AI": ("generative ai", "genai", "gen ai"),
    "RAG": ("rag", "retrieval augmented generation", "retrieval-augmented"),
    "Vector Databases": ("vector database", "vector db", "pinecone", "milvus", "weaviate", "chroma", "faiss", "qdrant"),
    "LangChain": ("langchain", "langgraph"),
    "LoRA / Fine-tuning": ("lora", "peft", "fine-tuning", "fine tuning", "qlora"),
    "MLOps": ("mlops", "mlflow", "kubeflow", "sagemaker", "model serving", "model deployment"),
    "ONNX / TensorRT": ("onnx", "tensorrt", "triton"),
    "CUDA": ("cuda",),
    "Pandas": ("pandas",),
    "NumPy": ("numpy",),
    "OpenAI API": ("openai", "gpt-4", "gemini api"),
    # Cloud & DevOps
    "AWS": ("aws", "amazon web services", "ec2", "s3", "lambda", "glue", "emr"),
    "Azure": ("azure", "microsoft azure", "adls"),
    "GCP": ("gcp", "google cloud", "cloud platform"),
    "Docker": ("docker", "containers"),
    "Kubernetes": ("kubernetes", "k8s"),
    "Terraform": ("terraform",),
    "CI/CD": ("ci/cd", "github actions", "jenkins", "gitlab ci", "azure devops"),
    "Git": ("git", "github", "gitlab"),
    "Linux": ("linux", "unix"),
    "Playwright": ("playwright",),
    "Selenium": ("selenium",),
    "Testing / Pytest": ("pytest", "unit testing", "jest", "junit"),
}


def _alias_matches(text_lower: str, alias: str) -> bool:
    escaped = re.escape(alias.strip())
    if not escaped:
        return False
    # Use word-boundary-safe matching for short alphanumeric tokens.
    if len(alias.strip()) <= 3 and alias.strip().isalpha():
        return bool(re.search(rf"(?<![a-z0-9]){escaped}(?![a-z0-9])", text_lower))
    return bool(re.search(rf"(?<![a-z0-9]){escaped}(?![a-z0-9])", text_lower))


def extract_tech_skills(text: str) -> list[str]:
    """Extract canonical technical skills mentioned in a job description or resume."""
    if not text:
        return []
    lower = f" {text.lower()} "
    matched: list[str] = []
    for canonical, aliases in TECH_SKILL_ALIASES.items():
        if any(_alias_matches(lower, alias) for alias in aliases):
            matched.append(canonical)
    return matched


def extract_years_from_resume_text(text: str) -> Optional[float]:
    """Best-effort extraction of candidate total years of experience from resume text."""
    if not text:
        return None
    normalized = text.replace("–", "-").replace("—", "-")
    matches = [
        float(m.group(1))
        for m in re.finditer(
            r"\b(\d{1,2}(?:\.\d)?)\s*\+?\s*(?:years?|yrs?)(?:\s+of)?(?:\s+hands[- ]on)?\s+experience\b",
            normalized,
            re.IGNORECASE,
        )
    ]
    if matches:
        return max(matches)
    return None


def parse_job_experience(text: str) -> dict[str, Any]:
    """Parse required experience years and summary label from a LinkedIn job description."""
    if not text:
        return {"text": "", "min_years": None, "max_years": None, "status": "unspecified"}

    normalized = text.replace("–", "-").replace("—", "-")
    values: list[float] = []
    matched_snippets: list[str] = []

    def _add_snippet(s: str) -> None:
        cleaned = re.sub(r"\s+", " ", s).strip(" .,;:-")
        if cleaned and cleaned.lower() not in {x.lower() for x in matched_snippets}:
            matched_snippets.append(cleaned)

    # Ranges: "1-3 years", "0 to 2+ yrs", "2-5 YOE"
    for m in re.finditer(
        r"\b(\d{1,2}(?:\.\d)?)\s*(?:-|to)\s*(\d{1,2}(?:\.\d)?)\s*\+?\s*(?:years?|yrs?|yoe)(?:\s+of\s+(?:relevant\s+|professional\s+|industry\s+|work\s+)?experience)?\b",
        normalized,
        re.IGNORECASE,
    ):
        lo, hi = float(m.group(1)), float(m.group(2))
        if 0 <= lo <= hi <= 25:
            values.extend([lo, hi])
            _add_snippet(m.group(0))

    # Minimum / plus: "3+ years of experience", "minimum 2 yrs", "at least 1 year"
    for m in re.finditer(
        r"\b(?:(?:min(?:imum)?(?:\s+of)?|at\s+least)\s+)?(\d{1,2}(?:\.\d)?)\s*(\+)?\s*(?:years?|yrs?|yoe)(?:\s+of\s+(?:relevant\s+|professional\s+|hands[- ]on\s+|industry\s+|work\s+)?experience)?\b",
        normalized,
        re.IGNORECASE,
    ):
        num = float(m.group(1))
        has_plus = bool(m.group(2))
        snippet = m.group(0).strip()
        if num > 25:
            continue
        # Ignore bare "5 years" without exp/plus/min/least context (e.g. "5 years ago").
        if not has_plus and "experience" not in snippet.lower() and "yoe" not in snippet.lower():
            start = max(0, m.start() - 32)
            ctx = normalized[start:m.start()].lower()
            if not re.search(r"(exp(?:erience)?|min(?:imum)?|at\s+least|require[sd]?|with)\b", ctx):
                continue
        # Skip if already captured inside a range snippet.
        if any(snippet.lower() in existing.lower() for existing in matched_snippets):
            continue
        # Also skip company-age phrases like "over 10 years of experience serving customers".
        tail = normalized[m.end():m.end() + 28].lower()
        if re.search(r"^\s*(?:of\s+)?(?:in\s+business|serving|leading\s+the\s+market|helping|delivering\s+excellence)", tail):
            continue
        values.append(num)
        _add_snippet(snippet)

    has_entry_signal = bool(
        re.search(
            r"\b(freshers?|fresh\s+graduates?|new\s+grads?|entry[- ]level|graduate\s+trainee|0\s+experience|no\s+prior\s+experience)\b",
            normalized,
            re.IGNORECASE,
        )
    )
    if has_entry_signal and not values:
        values.extend([0.0, 2.0])
        _add_snippet("Entry-level / Fresher")
    elif has_entry_signal:
        values.append(0.0)
        if not any("entry" in s.lower() or "fresher" in s.lower() for s in matched_snippets):
            _add_snippet("Entry-level")

    if not values:
        return {"text": "", "min_years": None, "max_years": None, "status": "unspecified"}

    min_y = min(values)
    max_y = max(values)
    # Single "X+" requirement means min is X and upper bound is open-ended.
    if len(matched_snippets) == 1 and "+" in matched_snippets[0] and "-" not in matched_snippets[0] and "to" not in matched_snippets[0].lower():
        max_y = None

    summary = "; ".join(matched_snippets[:2])
    if max_y is not None and max_y <= 2:
        status = "within-range"
    elif min_y > 2:
        status = "over-range"
    else:
        status = "mixed"

    return {
        "text": summary,
        "min_years": round(min_y, 1),
        "max_years": round(max_y, 1) if max_y is not None else None,
        "status": status,
    }


def _normalize_candidate_skills(skills: list[str]) -> list[str]:
    seen: set[str] = set()
    cleaned: list[str] = []
    for raw in skills:
        s = raw.strip()
        if not s:
            continue
        key = s.lower()
        if key not in seen:
            seen.add(key)
            cleaned.append(s)
    return cleaned


_TITLE_FILLER_TOKENS = {
    "and", "or", "the", "for", "with", "of", "in", "at", "to", "a", "an",
    "job", "jobs", "role", "roles", "opening", "openings", "position", "positions",
    "hiring", "india", "remote", "hybrid", "onsite", "fresher", "freshers",
    "entry", "level", "junior", "jr", "senior", "sr", "lead", "staff", "associate",
}

_ROLE_EQUIVALENT_PHRASES: tuple[tuple[str, ...], ...] = (
    ("software development engineer", "software engineer", "sde"),
    ("machine learning engineer", "ml engineer"),
    ("ai/ml engineer", "ai ml engineer", "ai engineer", "machine learning engineer", "ml engineer"),
    ("full stack developer", "full stack engineer", "fullstack developer", "fullstack engineer"),
    ("backend developer", "backend engineer", "back end developer", "back end engineer"),
    ("frontend developer", "frontend engineer", "front end developer", "front end engineer"),
)


def _normalize_title_text(value: str) -> str:
    s = (value or "").lower()
    s = s.replace("–", " ").replace("—", " ").replace("-", " ").replace("/", " ")
    s = re.sub(r"\bsde\s+(?:i|1|one)\b", "sde", s)
    s = re.sub(r"\s+", " ", s).strip()
    return s


def title_matches_query(title: str, query: str) -> bool:
    """
    Strictly check whether a job posting title matches the requested role title.
    Example: query='Data Engineer' accepts 'Senior Data Engineer', 'Azure Data Engineer',
    'Data Engineer - PySpark', 'Data Platform Engineer', and rejects 'Data Analyst',
    'Data Scientist', 'Software Engineer', 'DevOps Engineer', etc.
    """
    norm_title = _normalize_title_text(title)
    norm_query = _normalize_title_text(query)
    if not norm_title or not norm_query:
        return True

    # Strip quoted boolean noise like `"Data Engineer" AND "Hiring"`
    cleaned_query = re.sub(r'["\'()]', " ", norm_query)
    cleaned_query = re.sub(r"\s+", " ", cleaned_query).strip()

    # Check meaningful core tokens (preserving exact domain + role nouns).
    core_tokens = [
        tok for tok in re.findall(r"[a-z0-9+#.]+", cleaned_query)
        if tok not in _TITLE_FILLER_TOKENS and len(tok) >= 2
    ]
    if not core_tokens:
        return True

    core_phrase = " ".join(core_tokens)

    # 1. Exact phrase match on title (word-boundary safe).
    if re.search(rf"(?<![a-z0-9]){re.escape(core_phrase)}(?![a-z0-9])", norm_title):
        return True

    # 2. Known exact-role equivalence groups (e.g. SDE <-> Software Engineer, ML Engineer <-> Machine Learning Engineer).
    for group in _ROLE_EQUIVALENT_PHRASES:
        norm_group = [_normalize_title_text(g) for g in group]
        if any(core_phrase == g or core_phrase in g for g in norm_group):
            if any(re.search(rf"(?<![a-z0-9]){re.escape(g)}(?![a-z0-9])", norm_title) for g in norm_group):
                return True

    # 3. Require ALL core tokens to appear in the title as whole words
    # (allows "Data Platform Engineer" for "Data Engineer", rejects "Data Scientist" & "Software Engineer").
    return all(
        re.search(rf"(?<![a-z0-9]){re.escape(tok)}(?:s|ing)?(?![a-z0-9])", norm_title)
        for tok in core_tokens
    )


def _skill_in_text(skill: str, text_lower: str) -> bool:
    aliases = TECH_SKILL_ALIASES.get(skill)
    if aliases:
        return any(_alias_matches(text_lower, alias) for alias in aliases)
    return _alias_matches(text_lower, skill.lower())


def score_job_against_profile(
    *,
    title: str,
    description: str,
    query: str,
    candidate_years: float,
    candidate_skills: list[str],
    resume_text: str = "",
) -> dict[str, Any]:
    """
    Evaluate a LinkedIn job posting against the candidate's experience & skills.
    Returns match score (0-100), breakdown percentages, skill lists, and experience fit.
    """
    full_text = f"{title}\n{description}"
    full_lower = f" {full_text.lower()} "

    # 1. Experience parsing & fit
    exp = parse_job_experience(full_text)
    min_y: Optional[float] = exp["min_years"]
    max_y: Optional[float] = exp["max_years"]

    if min_y is None:
        exp_fit = "unspecified"
        exp_pct = 55
    elif min_y <= candidate_years and (max_y is None or candidate_years <= max_y + 1.5):
        exp_fit = "good"
        exp_pct = 100
    elif min_y <= candidate_years + 0.5 and (max_y is None or candidate_years <= max_y + 1.5):
        exp_fit = "stretch"
        exp_pct = 75
    elif max_y is not None and candidate_years > max_y + 1.5:
        exp_fit = "overqualified"
        exp_pct = 55
    else:
        exp_fit = "too-senior"
        gap = max(0.0, min_y - candidate_years)
        exp_pct = max(5, round(40 - gap * 9))

    # 2. Skills extraction & match
    required_skills = extract_tech_skills(full_text)
    profile_skills = _normalize_candidate_skills(
        list(candidate_skills) + extract_tech_skills(resume_text)
    )
    profile_lower_map = {s.lower(): s for s in profile_skills}

    if required_skills:
        matching_skills = [
            s for s in required_skills
            if s.lower() in profile_lower_map or _skill_in_text(s, f" {' '.join(profile_skills).lower()} ")
        ]
        missing_skills = [s for s in required_skills if s not in matching_skills]
        skill_pct = round((len(matching_skills) / len(required_skills)) * 100)
    elif profile_skills:
        matching_skills = [s for s in profile_skills if _skill_in_text(s, full_lower)]
        missing_skills = [s for s in profile_skills if s not in matching_skills]
        skill_pct = round((len(matching_skills) / len(profile_skills)) * 100)
    else:
        matching_skills = []
        missing_skills = []
        skill_pct = 50

    # 3. Title / query relevance
    query_tokens = [
        tok for tok in re.findall(r"[a-z0-9+#.]{2,}", query.lower())
        if tok not in {"and", "or", "the", "for", "with", "jobs", "job", "india", "remote", "hiring"}
    ]
    title_lower = title.lower()
    if query_tokens:
        title_hits = sum(1 for tok in query_tokens if tok in title_lower)
        body_hits = sum(1 for tok in query_tokens if tok in full_lower)
        title_pct = min(100, round(((title_hits * 0.75 + body_hits * 0.25) / len(query_tokens)) * 100))
    else:
        title_pct = 70

    # Weighted overall score: Skills 45% + Experience 35% + Title relevance 20%
    match_score = max(0, min(100, round(skill_pct * 0.45 + exp_pct * 0.35 + title_pct * 0.20)))

    return {
        "experience_required": exp["text"],
        "experience_min": min_y,
        "experience_max": max_y,
        "experience_fit": exp_fit,
        "required_skills": required_skills,
        "matching_skills": matching_skills,
        "missing_skills": missing_skills,
        "skill_match_pct": skill_pct,
        "experience_match_pct": exp_pct,
        "match_score": match_score,
    }
