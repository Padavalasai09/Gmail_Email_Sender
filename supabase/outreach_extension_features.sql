create table if not exists public.outreach_captured_jobs (
  id uuid primary key default gen_random_uuid(),
  user_email text not null,
  portal text not null,
  title text not null,
  company text not null,
  company_domain text not null default '',
  location text not null default '',
  description text not null default '',
  job_url text not null,
  external_job_id text not null default '',
  role text not null check (role in ('sde1', 'data-engineer', 'ai-ml')),
  status text not null default 'captured',
  captured_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_email, job_url)
);

create index if not exists outreach_captured_jobs_user_idx
  on public.outreach_captured_jobs (user_email, captured_at desc);

create table if not exists public.outreach_resumes (
  user_email text not null,
  role text not null check (role in ('sde1', 'data-engineer', 'ai-ml')),
  storage_path text not null,
  file_name text not null,
  mime_type text not null,
  file_size bigint not null,
  uploaded_at timestamptz not null default now(),
  primary key (user_email, role)
);

create table if not exists public.outreach_email_templates (
  user_email text not null,
  role text not null check (role in ('sde1', 'data-engineer', 'ai-ml')),
  subject text not null,
  body text not null,
  updated_at timestamptz not null default now(),
  primary key (user_email, role)
);

insert into storage.buckets (id, name, public)
values ('outreach-resumes', 'outreach-resumes', false)
on conflict (id) do update set public = false;

alter table public.outreach_captured_jobs enable row level security;
alter table public.outreach_resumes enable row level security;
alter table public.outreach_email_templates enable row level security;
revoke all on public.outreach_captured_jobs from anon, authenticated;
revoke all on public.outreach_resumes from anon, authenticated;
revoke all on public.outreach_email_templates from anon, authenticated;
grant all on public.outreach_captured_jobs to service_role;
grant all on public.outreach_resumes to service_role;
grant all on public.outreach_email_templates to service_role;
