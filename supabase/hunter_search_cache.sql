create table if not exists public.hunter_search_cache (
  user_email text not null,
  cache_key text not null,
  domain text not null,
  job_title text not null default '',
  verification_status text not null default '',
  organization text not null default '',
  results jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_email, cache_key)
);

alter table public.hunter_search_cache
  add column if not exists next_offset integer not null default 0;

update public.hunter_search_cache
set next_offset = case
  when jsonb_typeof(results) = 'array' then jsonb_array_length(results)
  else 0
end
where next_offset = 0;

create table if not exists public.hunter_seen_emails (
  user_email text not null,
  email text not null,
  first_seen_at timestamptz not null default now(),
  primary key (user_email, email)
);

insert into public.hunter_seen_emails (user_email, email)
select distinct
  search_cache.user_email,
  lower(btrim(cached_result.result->>'email'))
from public.hunter_search_cache as search_cache
cross join lateral jsonb_array_elements(
  case
    when jsonb_typeof(search_cache.results) = 'array' then search_cache.results
    else '[]'::jsonb
  end
) as cached_result(result)
where jsonb_typeof(cached_result.result) = 'object'
  and nullif(btrim(cached_result.result->>'email'), '') is not null
on conflict (user_email, email) do nothing;

alter table public.hunter_search_cache enable row level security;
revoke all on public.hunter_search_cache from anon, authenticated;
grant all on public.hunter_search_cache to service_role;

alter table public.hunter_seen_emails enable row level security;
revoke all on public.hunter_seen_emails from anon, authenticated;
grant all on public.hunter_seen_emails to service_role;
