-- 20261205100000_paid_only_and_fair_use.sql  -  Vantro
--
-- Step A of the no-human-support work (Dec 2026): paid plans only, and fair
-- use limits on Suite. Additive only: one new column, two new tables, one
-- function. Nothing existing is changed or dropped, so every company that is
-- not in the paidOnlyBilling pilot (lib/pilot.ts) behaves exactly as before.
--
-- companies.cancelled_at
--   When a paid-only company's subscription ended. The company becomes
--   read-only from then (lib/access.ts); the retention period that will one day
--   schedule deletion counts from here. Null for everyone else.
--
-- company_usage
--   A running total per company, per period ('2026-12', or 'total' for things
--   that accumulate, like storage), per metric. What lib/usage.ts reads to say
--   "480 of 600 minutes" and to refuse the 601st. Also remembers which 80% and
--   100% notices were already sent, so an admin gets one email, not fifty.
--
-- company_addons
--   Extra allowance a company has bought (+500 video minutes, +100 GB). Built,
--   switched off until the owner says yes; the table exists so the webhook has
--   somewhere to write the day it is switched on.
--
-- Both tables are service-role only: RLS on, no policies. Every read and write
-- goes through server routes that have already resolved the caller's company.
-- Both cascade with the company, so account deletion needs no new step.

begin;

alter table public.companies add column if not exists cancelled_at timestamptz;
comment on column public.companies.cancelled_at is
  'When a paid-only subscription ended (lib/access.ts). Read-only from then; deletion, once a retention period is set, counts from here.';

create table if not exists public.company_usage (
  company_id uuid not null references public.companies(id) on delete cascade,
  period     text not null check (period = 'total' or period ~ '^[0-9]{4}-[0-9]{2}$'),
  metric     text not null check (char_length(metric) between 1 and 64),
  amount     bigint not null default 0,
  updated_at timestamptz not null default now(),
  primary key (company_id, period, metric)
);
alter table public.company_usage enable row level security;
comment on table public.company_usage is
  'Fair use totals per company, period and metric (lib/usage.ts). Service role only.';

-- Atomic add, so two uploads finishing together cannot both read 599 and both
-- write 600. Returns the new total.
create or replace function public.add_company_usage(p_company_id uuid, p_period text, p_metric text, p_delta bigint)
returns bigint
language sql
security definer
set search_path = public, pg_temp
as $fn$
  insert into public.company_usage as u (company_id, period, metric, amount, updated_at)
  values (p_company_id, p_period, p_metric, greatest(p_delta, 0), now())
  on conflict (company_id, period, metric)
  do update set amount = greatest(u.amount + p_delta, 0), updated_at = now()
  returning amount;
$fn$;
revoke all on function public.add_company_usage(uuid, text, text, bigint) from public, anon, authenticated;
grant execute on function public.add_company_usage(uuid, text, text, bigint) to service_role;

create table if not exists public.company_addons (
  id          uuid primary key default gen_random_uuid(),
  company_id  uuid not null references public.companies(id) on delete cascade,
  kind        text not null check (kind in ('video_500', 'storage_100')),
  -- Video minutes are bought for a month; storage is bought once and kept.
  period      text not null check (period = 'total' or period ~ '^[0-9]{4}-[0-9]{2}$'),
  quantity    integer not null default 1 check (quantity between 1 and 100),
  stripe_checkout_session_id text unique,
  created_at  timestamptz not null default now()
);
create index if not exists company_addons_company_period on public.company_addons (company_id, period);
alter table public.company_addons enable row level security;
comment on table public.company_addons is
  'Extra fair-use allowance bought through Stripe (lib/usage.ts). Off until the owner switches add-ons on.';

commit;
