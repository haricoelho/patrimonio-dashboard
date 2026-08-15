-- Run this once in the Supabase Dashboard: SQL Editor → New query → paste → Run.
-- Dedup table for the news-pipeline Edge Function: tracks which article links have
-- already been fetched/classified for a user, so re-runs don't reclassify (and
-- re-pay for) the same articles every time. Nothing in the browser ever reads or
-- writes this table — RLS is enabled with no policies at all, so only the
-- service_role key (used internally by the Edge Function) can touch it.

create table if not exists public.news_seen (
  user_id uuid not null,
  link text not null,
  seen_at timestamptz not null default now(),
  primary key (user_id, link)
);

alter table public.news_seen enable row level security;
