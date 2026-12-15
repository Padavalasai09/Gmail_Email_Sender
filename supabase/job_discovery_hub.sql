create table if not exists public.job_discovery_companies (
  id uuid primary key default gen_random_uuid(),
  user_email text not null,
  name text not null,
  domain text not null,
  category text not null check (category in ('product', 'saas', 'technology-mnc', 'fintech', 'cloud-ai', 'startup', 'other')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_email, domain)
);

create table if not exists public.job_discovery_sources (
  id uuid primary key default gen_random_uuid(),
  user_email text not null,
  company_id uuid not null references public.job_discovery_companies(id) on delete cascade,
  connector text not null check (connector in ('greenhouse', 'lever', 'ashby', 'smartrecruiters')),
  board_key text not null,
  active boolean not null default true,
  last_synced_at timestamptz,
  created_at timestamptz not null default now(),
  unique (user_email, connector, board_key)
);

alter table public.job_discovery_sources
  drop constraint if exists job_discovery_sources_connector_check;
alter table public.job_discovery_sources
  add constraint job_discovery_sources_connector_check
  check (connector in ('greenhouse', 'lever', 'ashby', 'smartrecruiters', 'amazon', 'phonepe'));

create table if not exists public.job_discovered_postings (
  id uuid primary key default gen_random_uuid(),
  user_email text not null,
  source_id uuid references public.job_discovery_sources(id) on delete cascade,
  company_id uuid references public.job_discovery_companies(id) on delete cascade,
  company_name text not null,
  company_domain text,
  company_category text,
  external_job_id text not null default '',
  title text not null,
  description text not null default '',
  required_skills jsonb not null default '[]'::jsonb,
  preferred_skills jsonb not null default '[]'::jsonb,
  experience_text text not null default '',
  experience_min numeric,
  experience_max numeric,
  experience_status text not null check (experience_status in ('within-range', 'over-two-years', 'unspecified')),
  employment_type text not null default '',
  city text not null default '',
  state text not null default '',
  country text not null default '',
  work_mode text not null default 'unknown' check (work_mode in ('remote', 'hybrid', 'on-site', 'unknown')),
  posted_at timestamptz,
  first_discovered_at timestamptz not null default now(),
  last_updated_at timestamptz,
  source_platform text not null,
  original_url text not null,
  application_url text not null,
  status text not null default 'open' check (status in ('open', 'closed')),
  applied_at timestamptz,
  job_category text check (job_category in ('sde1', 'data-engineer', 'ai-ml', 'other')),
  resume_recommendation text not null default '',
  match_score integer not null default 0 check (match_score between 0 and 100),
  matching_skills jsonb not null default '[]'::jsonb,
  missing_skills jsonb not null default '[]'::jsonb,
  synced_at timestamptz not null default now(),
  unique (user_email, original_url)
);

alter table public.job_discovered_postings alter column source_id drop not null;
alter table public.job_discovered_postings alter column company_id drop not null;
alter table public.job_discovered_postings alter column company_domain drop not null;
alter table public.job_discovered_postings alter column company_category drop not null;
alter table public.job_discovered_postings add column if not exists applied_at timestamptz;
alter table public.job_discovered_postings
  drop constraint if exists job_discovered_postings_job_category_check;
alter table public.job_discovered_postings
  add constraint job_discovered_postings_job_category_check
  check (job_category is null or job_category in ('sde1', 'data-engineer', 'ai-ml', 'other'));

create index if not exists job_discovery_companies_user_idx
  on public.job_discovery_companies (user_email, name);
create index if not exists job_discovery_sources_user_idx
  on public.job_discovery_sources (user_email, active);
create index if not exists job_discovered_postings_user_posted_idx
  on public.job_discovered_postings (user_email, posted_at desc);
create index if not exists job_discovered_postings_user_discovered_idx
  on public.job_discovered_postings (user_email, first_discovered_at desc);

alter table public.job_discovery_companies enable row level security;
alter table public.job_discovery_sources enable row level security;
alter table public.job_discovered_postings enable row level security;
revoke all on public.job_discovery_companies from anon, authenticated;
revoke all on public.job_discovery_sources from anon, authenticated;
revoke all on public.job_discovered_postings from anon, authenticated;
grant all on public.job_discovery_companies to service_role;
grant all on public.job_discovery_sources to service_role;
grant all on public.job_discovered_postings to service_role;
