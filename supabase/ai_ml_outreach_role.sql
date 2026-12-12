alter table public.outreach_sent_emails
  drop constraint if exists outreach_sent_emails_role_check;
alter table public.outreach_sent_emails
  add constraint outreach_sent_emails_role_check
  check (role in ('sde1', 'data-engineer', 'ai-ml'));

alter table public.outreach_positive_replies
  drop constraint if exists outreach_positive_replies_role_check;
alter table public.outreach_positive_replies
  add constraint outreach_positive_replies_role_check
  check (role in ('sde1', 'data-engineer', 'ai-ml'));

alter table public.outreach_contact_history
  drop constraint if exists outreach_contact_history_role_check;
alter table public.outreach_contact_history
  add constraint outreach_contact_history_role_check
  check (role in ('sde1', 'data-engineer', 'ai-ml'));

alter table public.outreach_captured_jobs
  drop constraint if exists outreach_captured_jobs_role_check;
alter table public.outreach_captured_jobs
  add constraint outreach_captured_jobs_role_check
  check (role in ('sde1', 'data-engineer', 'ai-ml'));

alter table public.outreach_resumes
  drop constraint if exists outreach_resumes_role_check;
alter table public.outreach_resumes
  add constraint outreach_resumes_role_check
  check (role in ('sde1', 'data-engineer', 'ai-ml'));
