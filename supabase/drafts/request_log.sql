-- DRAFT FOR REVIEW. NOT APPLIED ANYWHERE.
--
-- It is in supabase/drafts, not supabase/migrations, so that nothing which
-- applies migrations can pick it up. Once approved it moves there with a
-- timestamped name.
--
-- WHY. On 14 Dec 2026 two test-looking companies raised support tickets and we
-- could not answer "which routes did they call, and did they try to reach
-- anybody else's data?". Rows they wrote were visible; reads and refused
-- attempts were not recorded anywhere we could still get at.
--
-- WHAT IT HOLDS. Who, which company, which route, the outcome and when. Never:
-- request or response bodies, query strings, headers, tokens, IP address,
-- location. Query strings are left out because sign-in and share tokens travel
-- in them.
--
-- NOT INCLUDED: the code that writes to this table. Next.js middleware runs
-- before a route and cannot see its status, so the writer has to wrap the route
-- handlers, with a test that fails if a route is added without it.

begin;

create table public.request_log (
  id            bigint generated always as identity primary key,
  at            timestamptz not null default now(),

  -- No foreign keys, on purpose. This is evidence about what an account did,
  -- and with a cascade, deleting the account would delete the evidence. The
  -- ids mean nothing once the rows they point at have gone, and every row here
  -- is gone within 31 days regardless.
  user_id       uuid,          -- public.users.id; null when nobody was signed in
  company_id    uuid,          -- the CALLER's company, never the one asked for

  method        text not null,
  -- The route as written in the code: /api/admin/subcontractors/[id]
  route         text not null,
  -- The ids that filled the [brackets], and only if they are uuids. Together
  -- with a 403 or 404 this is what shows somebody trying another company's
  -- ids. uuid[], not text, so a token in a path cannot be stored by mistake.
  target_ids    uuid[] not null default '{}',
  status        smallint not null,

  constraint request_log_method_known
    check (method in ('GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS')),
  -- The database refuses a query string even if the code forgets to remove it.
  constraint request_log_route_is_a_path
    check (route like '/%' and route !~ '[?#]' and length(route) <= 200),
  constraint request_log_status_is_http
    check (status between 100 and 599)
);

comment on table public.request_log is
  'Who called which route, and the outcome. Kept 30 days. No bodies, query strings, IPs or tokens.';

-- "Everything this company did", "everything this person did", and the prune.
create index request_log_company_at on public.request_log (company_id, at desc);
create index request_log_user_at    on public.request_log (user_id, at desc);
create index request_log_at         on public.request_log (at);

-- Server only. RLS with no policies refuses every browser and phone, and the
-- grants are removed as well so that one mistake is not enough to open it. A
-- customer's admin must not see it: it would be a log of their workers'
-- activity that nobody has told those workers about.
alter table public.request_log enable row level security;
revoke all on public.request_log from public, anon, authenticated;
-- Add and read, never change: a log that can be edited is not evidence.
revoke all on public.request_log from service_role;
grant select, insert on public.request_log to service_role;

-- The only way a row leaves. The age is fixed here rather than passed in, so
-- no caller can use it to wipe recent history.
create function public.prune_request_log()
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_deleted integer;
begin
  delete from public.request_log where at < now() - interval '30 days';
  get diagnostics v_deleted = row_count;
  return v_deleted;
end;
$$;

revoke all on function public.prune_request_log() from public, anon, authenticated;
grant execute on function public.prune_request_log() to service_role;

commit;

-- TO UNDO:
--   drop function public.prune_request_log();
--   drop table public.request_log;
