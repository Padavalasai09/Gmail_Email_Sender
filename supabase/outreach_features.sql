create table if not exists public.outreach_sent_emails (
  user_email text not null,
  gmail_message_id text not null,
  gmail_thread_id text not null,
  recipient_email text not null,
  role text not null check (role in ('sde1', 'data-engineer', 'ai-ml')),
  subject text not null,
  sent_at timestamptz not null default now(),
  primary key (user_email, gmail_message_id)
);

create index if not exists outreach_sent_emails_recipient_idx
  on public.outreach_sent_emails (user_email, recipient_email);

create index if not exists outreach_sent_emails_thread_idx
  on public.outreach_sent_emails (user_email, gmail_thread_id);

create table if not exists public.outreach_positive_replies (
  user_email text not null,
  gmail_message_id text not null,
  gmail_thread_id text not null,
  reply_from_email text not null,
  recipient_email text not null,
  role text not null check (role in ('sde1', 'data-engineer', 'ai-ml')),
  reply_at timestamptz not null,
  sent_at timestamptz not null,
  primary key (user_email, gmail_message_id)
);

create index if not exists outreach_positive_replies_contact_idx
  on public.outreach_positive_replies (user_email, reply_from_email);

create table if not exists public.outreach_contact_history (
  user_email text not null,
  recipient_email text not null,
  role text not null check (role in ('sde1', 'data-engineer', 'ai-ml')),
  last_sent_at timestamptz not null default now(),
  primary key (user_email, recipient_email)
);

alter table public.outreach_sent_emails enable row level security;
revoke all on public.outreach_sent_emails from anon, authenticated;
grant all on public.outreach_sent_emails to service_role;

alter table public.outreach_positive_replies enable row level security;
revoke all on public.outreach_positive_replies from anon, authenticated;
grant all on public.outreach_positive_replies to service_role;

alter table public.outreach_contact_history enable row level security;
revoke all on public.outreach_contact_history from anon, authenticated;
grant all on public.outreach_contact_history to service_role;
