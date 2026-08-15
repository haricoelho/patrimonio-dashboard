-- Run this once in the Supabase Dashboard: SQL Editor → New query → paste → Run.
-- Creates the table the stock_news_monitor pipeline writes high-impact alerts into,
-- and that the dashboard's Market tab reads from.

create table if not exists public.news_alerts (
  id bigint generated always as identity primary key,
  user_id uuid not null,
  ticker text not null,
  company text,
  title text not null,
  link text not null,
  published text,
  summary text,
  sentiment text,
  impact_level text,
  impact_score integer,
  reasoning text,
  fetched_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  unique (user_id, link)
);

create index if not exists idx_news_alerts_user_fetched
  on public.news_alerts (user_id, fetched_at desc);

alter table public.news_alerts enable row level security;

-- The dashboard (browser, anon key + logged-in session) can only ever read its own rows.
create policy "Users can read their own news alerts"
  on public.news_alerts
  for select
  using (auth.uid() = user_id);

-- Deliberately no insert/update/delete policy: nothing with the anon key can write here.
-- Writes only happen from pipeline.py, using the service_role key (which bypasses RLS
-- entirely) — that key must never be placed in patrimonio.html or any browser-side file.
