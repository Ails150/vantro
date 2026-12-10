-- 20261113120000_debt_pack.sql  -  Vantro
--
-- The Debt Pack: one document a debt collector or solicitor can accept as proof
-- of debt. This migration holds the facts it is built from.
--
-- OUTSTANDING IS NEVER STORED. Invoices and payments are stored; what is owed
-- is worked out from them (lib/debt/money.ts) every time it is shown, so the
-- number cannot drift from the records it summarises.
--
-- EVIDENCE, NOT SETTINGS. Invoices, payments and notices received are what a
-- claim rests on, so each row is hashed at capture by the same trigger as site
-- evidence, and none can be edited afterwards. An invoice raised in error is
-- VOIDED, once, with a reason; a payment or notice recorded in error stays on
-- the record and a correction is a new row. A Debt Pack cites these hashes in a
-- signed manifest, so a pack issued last month still verifies today.
--
-- The debtor and contract fields live on jobs and are NOT hashed there: they
-- are what the contract says and may be corrected. The Debt Pack signs a
-- snapshot of them at the moment it is issued, which is what makes them
-- evidential.

begin;

-- ---------------------------------------------------------------------------
-- 1. Debtor and contract, on the job
-- ---------------------------------------------------------------------------
alter table public.jobs
  add column if not exists debtor_type                  text,
  add column if not exists debtor_company_name          text,
  add column if not exists debtor_company_number        text,
  add column if not exists debtor_address               text,
  add column if not exists debtor_contact_name          text,
  add column if not exists debtor_email                 text,
  add column if not exists debtor_phone                 text,
  add column if not exists contract_date                date,
  add column if not exists contract_file_path           text,
  add column if not exists contract_file_sha256         text,
  -- The 1998 Act does not apply where the contract has its own substantial
  -- remedy for late payment. Defaults to false: most small contracts have none.
  add column if not exists contract_has_interest_clause boolean not null default false,
  -- Construction Act terms. Null means the Scheme default applies, and the
  -- pack says so date by date.
  add column if not exists pay_due_days                 integer,
  add column if not exists pay_final_days               integer,
  add column if not exists pay_less_days                integer;

alter table public.jobs drop constraint if exists jobs_debtor_type_valid;
alter table public.jobs add constraint jobs_debtor_type_valid check (
  debtor_type is null or debtor_type in ('limited_company', 'llp', 'partnership', 'sole_trader', 'homeowner_occupier')
);
alter table public.jobs drop constraint if exists jobs_pay_terms_range;
alter table public.jobs add constraint jobs_pay_terms_range check (
  (pay_due_days is null or pay_due_days between 0 and 120)
  and (pay_final_days is null or pay_final_days between 0 and 120)
  and (pay_less_days is null or pay_less_days between 0 and 120)
);
alter table public.jobs drop constraint if exists jobs_contract_file_hash;
alter table public.jobs add constraint jobs_contract_file_hash check (
  contract_file_path is null or contract_file_sha256 ~ '^[0-9a-f]{64}$'
);

-- Where the letter of claim tells the debtor to pay. Company-wide.
alter table public.companies add column if not exists remittance_details text;

-- ---------------------------------------------------------------------------
-- 2. Invoices
-- ---------------------------------------------------------------------------
create table if not exists public.job_invoices (
  id            uuid primary key default gen_random_uuid(),
  company_id    uuid not null references public.companies(id) on delete cascade,
  -- restrict: a job with invoices on it must not vanish with them.
  job_id        uuid not null references public.jobs(id) on delete restrict,
  number        text not null check (char_length(trim(number)) between 1 and 60),
  issued_on     date not null,
  -- Null when no due date was agreed; the 30-day default is applied in code.
  due_on        date check (due_on is null or due_on >= issued_on),
  amount_pence  bigint not null check (amount_pence > 0),
  file_path     text,
  file_sha256   text check (file_sha256 is null or file_sha256 ~ '^[0-9a-f]{64}$'),
  created_by    uuid references public.users(id) on delete set null,
  created_at    timestamptz not null default now(),
  voided_at     timestamptz,
  voided_by     uuid references public.users(id) on delete set null,
  void_reason   text,
  constraint job_invoices_file_hashed check (file_path is null or file_sha256 is not null),
  constraint job_invoices_void_complete check (
    voided_at is null or (voided_by is not null and char_length(trim(coalesce(void_reason, ''))) > 0)
  )
);

-- One live invoice per number per company. A voided number can be reissued.
create unique index if not exists job_invoices_number_live
  on public.job_invoices (company_id, lower(number)) where voided_at is null;
create index if not exists job_invoices_job on public.job_invoices (job_id);
create index if not exists job_invoices_company_due on public.job_invoices (company_id, due_on) where voided_at is null;

drop trigger if exists job_invoices_evidence_hash on public.job_invoices;
create trigger job_invoices_evidence_hash
  after insert on public.job_invoices
  for each row execute function public.record_evidence_hash('created', '1', 'created_by');

-- Never deleted; the only change ever allowed is voiding, once.
create or replace function public.job_invoice_guard()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $fn$
begin
  if tg_op = 'DELETE' then
    if current_setting('vantro.debt_purge', true) = 'on' then return old; end if;
    raise exception 'invoices are never deleted; void it instead' using errcode = 'restrict_violation';
  end if;
  if old.voided_at is not null then
    raise exception 'invoice % is void and cannot change', old.id using errcode = 'restrict_violation';
  end if;
  if (to_jsonb(new) - array['voided_at','voided_by','void_reason'])
     is distinct from (to_jsonb(old) - array['voided_at','voided_by','void_reason']) then
    raise exception 'invoices are not edited; void it and raise a new one' using errcode = 'restrict_violation';
  end if;
  return new;
end;
$fn$;

drop trigger if exists job_invoices_guard on public.job_invoices;
create trigger job_invoices_guard
  before update or delete on public.job_invoices
  for each row execute function public.job_invoice_guard();

-- ---------------------------------------------------------------------------
-- 3. Payments against invoices
-- ---------------------------------------------------------------------------
create table if not exists public.job_invoice_payments (
  id            uuid primary key default gen_random_uuid(),
  company_id    uuid not null references public.companies(id) on delete cascade,
  invoice_id    uuid not null references public.job_invoices(id) on delete restrict,
  paid_on       date not null,
  amount_pence  bigint not null check (amount_pence > 0),
  created_by    uuid references public.users(id) on delete set null,
  created_at    timestamptz not null default now()
);
create index if not exists job_invoice_payments_invoice on public.job_invoice_payments (invoice_id);

drop trigger if exists job_invoice_payments_evidence_hash on public.job_invoice_payments;
create trigger job_invoice_payments_evidence_hash
  after insert on public.job_invoice_payments
  for each row execute function public.record_evidence_hash('created', '1', 'created_by');

-- A payment belongs to a live invoice of the same company, and payments never
-- exceed the invoice. Serialised per invoice so two at once cannot both pass.
create or replace function public.job_invoice_payment_check()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $fn$
declare
  inv public.job_invoices%rowtype;
  paid bigint;
begin
  if tg_op = 'DELETE' and current_setting('vantro.debt_purge', true) = 'on' then return old; end if;
  if tg_op <> 'INSERT' then
    raise exception 'payments are not edited or deleted; record a correction' using errcode = 'restrict_violation';
  end if;
  select * into inv from public.job_invoices where id = new.invoice_id for update;
  if inv.id is null or inv.company_id <> new.company_id then
    raise exception 'invoice not found' using errcode = 'foreign_key_violation';
  end if;
  if inv.voided_at is not null then
    raise exception 'invoice % is void', inv.number using errcode = 'check_violation';
  end if;
  select coalesce(sum(amount_pence), 0) into paid from public.job_invoice_payments where invoice_id = new.invoice_id;
  if paid + new.amount_pence > inv.amount_pence then
    raise exception 'that would pay % pence on an invoice of % pence', paid + new.amount_pence, inv.amount_pence
      using errcode = 'check_violation';
  end if;
  return new;
end;
$fn$;

drop trigger if exists job_invoice_payments_check on public.job_invoice_payments;
create trigger job_invoice_payments_check
  before insert or update or delete on public.job_invoice_payments
  for each row execute function public.job_invoice_payment_check();

-- An invoice with payments cannot be voided: void the mistake, not the money.
create or replace function public.job_invoice_void_check()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $fn$
begin
  if new.voided_at is not null and old.voided_at is null
     and exists (select 1 from public.job_invoice_payments where invoice_id = old.id) then
    raise exception 'invoice % has payments recorded against it and cannot be voided', old.number
      using errcode = 'restrict_violation';
  end if;
  return new;
end;
$fn$;

drop trigger if exists job_invoices_void_check on public.job_invoices;
create trigger job_invoices_void_check
  before update on public.job_invoices
  for each row execute function public.job_invoice_void_check();

-- ---------------------------------------------------------------------------
-- 4. Construction Act: applications and notices received
-- ---------------------------------------------------------------------------
alter table public.payment_applications
  add column if not exists applied_on              date,
  add column if not exists amount_pence            bigint check (amount_pence is null or amount_pence >= 0),
  add column if not exists basis                   text,
  add column if not exists due_date                date,
  add column if not exists final_date              date,
  add column if not exists pay_less_deadline       date,
  add column if not exists payment_notice_deadline date,
  -- {"due":"contract|scheme","final":...,"payLess":...}
  add column if not exists dates_source            jsonb;

alter table public.payment_applications drop constraint if exists payment_applications_valued_complete;
alter table public.payment_applications add constraint payment_applications_valued_complete check (
  applied_on is null or (
    amount_pence is not null and char_length(trim(coalesce(basis, ''))) > 0
    and due_date is not null and final_date is not null and pay_less_deadline is not null
    and payment_notice_deadline is not null
  )
);

create table if not exists public.payment_notices_received (
  id                    uuid primary key default gen_random_uuid(),
  company_id            uuid not null references public.companies(id) on delete cascade,
  application_id        uuid not null references public.payment_applications(id) on delete restrict,
  kind                  text not null check (kind in ('payment', 'pay_less')),
  received_on           date not null,
  amount_pence          bigint check (amount_pence is null or amount_pence >= 0),
  -- A person's confirmation that the notice states the sum and how it was
  -- calculated. The system cannot judge that, so it is never inferred.
  states_sum_and_basis  boolean not null default false,
  file_path             text,
  file_sha256           text check (file_sha256 is null or file_sha256 ~ '^[0-9a-f]{64}$'),
  created_by            uuid references public.users(id) on delete set null,
  created_at            timestamptz not null default now(),
  constraint payment_notices_file_hashed check (file_path is null or file_sha256 is not null)
);
create index if not exists payment_notices_application on public.payment_notices_received (application_id);

drop trigger if exists payment_notices_evidence_hash on public.payment_notices_received;
create trigger payment_notices_evidence_hash
  after insert on public.payment_notices_received
  for each row execute function public.record_evidence_hash('created', '1', 'created_by');

create or replace function public.payment_notice_guard()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $fn$
begin
  if tg_op = 'DELETE' and current_setting('vantro.debt_purge', true) = 'on' then return old; end if;
  raise exception 'notices received are not edited or deleted; record a correction' using errcode = 'restrict_violation';
end;
$fn$;

drop trigger if exists payment_notices_guard on public.payment_notices_received;
create trigger payment_notices_guard
  before update or delete on public.payment_notices_received
  for each row execute function public.payment_notice_guard();

-- ---------------------------------------------------------------------------
-- 5. Legal wording: the company's own versions, and letter reviews
-- ---------------------------------------------------------------------------
-- lib/legal-wording.ts holds Vantro's default template. It is not legal
-- advice and no solicitor approves it; each customer's solicitor decides.
--
-- company_legal_wording: a company's own text for a clause. Append-only, so
-- every previous version is kept with who saved it and when; the newest row
-- per clause is the one printed. Restoring the default is a row with
-- is_default = true (text then holds the default as it stood).
create table if not exists public.company_legal_wording (
  id             uuid primary key default gen_random_uuid(),
  company_id     uuid not null references public.companies(id) on delete cascade,
  clause_id      text not null check (clause_id ~ '^[a-z_]+(\.[a-z_]+)+$'),
  text           text not null check (char_length(text) between 1 and 4000),
  text_sha256    text not null check (text_sha256 ~ '^[0-9a-f]{64}$'),
  is_default     boolean not null default false,
  saved_by       uuid references public.users(id) on delete set null,
  saved_by_name  text,
  saved_at       timestamptz not null default now()
);
create index if not exists company_legal_wording_company_clause
  on public.company_legal_wording (company_id, clause_id, saved_at desc);

-- letter_wording_reviews: before a company's first letter of claim, and again
-- whenever its letter wording changes, an owner ticks "I have reviewed this
-- wording". wording_sha256 is lib/legal-wording.ts letterWordingHash(): the
-- exact letter and reply-form wording reviewed.
create table if not exists public.letter_wording_reviews (
  id                uuid primary key default gen_random_uuid(),
  company_id        uuid not null references public.companies(id) on delete cascade,
  wording_sha256    text not null check (wording_sha256 ~ '^[0-9a-f]{64}$'),
  statement         text not null,
  reviewed_by       uuid references public.users(id) on delete set null,
  reviewed_by_name  text not null check (char_length(trim(reviewed_by_name)) > 0),
  reviewed_at       timestamptz not null default now()
);
create index if not exists letter_wording_reviews_company
  on public.letter_wording_reviews (company_id, wording_sha256, reviewed_at desc);

-- History is kept: neither table is edited, and rows go only when the
-- company's account is deleted (purge_company_debt sets the flag) or the
-- company row itself is removed (cascade, which the flag also covers).
create or replace function public.legal_wording_guard()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $fn$
begin
  if tg_op = 'DELETE' and current_setting('vantro.debt_purge', true) = 'on' then return old; end if;
  if tg_op = 'DELETE' and not exists (select 1 from public.companies c where c.id = old.company_id) then return old; end if;
  -- saved_by / reviewed_by may be cleared when a user is deleted (on delete set null).
  if tg_op = 'UPDATE' and tg_table_name = 'company_legal_wording'
     and (to_jsonb(new) - 'saved_by') = (to_jsonb(old) - 'saved_by') and new.saved_by is null then return new; end if;
  if tg_op = 'UPDATE' and tg_table_name = 'letter_wording_reviews'
     and (to_jsonb(new) - 'reviewed_by') = (to_jsonb(old) - 'reviewed_by') and new.reviewed_by is null then return new; end if;
  raise exception 'wording history is not edited or deleted; save a new version' using errcode = 'restrict_violation';
end;
$fn$;

drop trigger if exists company_legal_wording_guard on public.company_legal_wording;
create trigger company_legal_wording_guard
  before update or delete on public.company_legal_wording
  for each row execute function public.legal_wording_guard();

drop trigger if exists letter_wording_reviews_guard on public.letter_wording_reviews;
create trigger letter_wording_reviews_guard
  before update or delete on public.letter_wording_reviews
  for each row execute function public.legal_wording_guard();

-- ---------------------------------------------------------------------------
-- 6. The issued document, on the pack record
-- ---------------------------------------------------------------------------
alter table public.audit_packs
  add column if not exists document_sha256 text check (document_sha256 is null or document_sha256 ~ '^[0-9a-f]{64}$'),
  add column if not exists document_path   text;

comment on column public.audit_packs.document_sha256 is
  'SHA-256 of the issued PDF bytes, for packs issued as a document (view_type debt_pack). The PDF is archived at document_path.';

-- ---------------------------------------------------------------------------
-- 7. Access: server only
-- ---------------------------------------------------------------------------
-- All reads and writes go through server routes holding the service role,
-- which check the company and the plan. No policies, so the anon and
-- authenticated keys reach none of it.
alter table public.job_invoices enable row level security;
alter table public.job_invoice_payments enable row level security;
alter table public.payment_notices_received enable row level security;
alter table public.company_legal_wording enable row level security;
alter table public.letter_wording_reviews enable row level security;
revoke all on public.job_invoices, public.job_invoice_payments,
  public.payment_notices_received, public.company_legal_wording,
  public.letter_wording_reviews
  from anon, authenticated;

-- ---------------------------------------------------------------------------
-- 8. Integrity the routes also check, held by the database as well
-- ---------------------------------------------------------------------------
-- The routes check every id against the caller's company. These make the same
-- promise for any other writer (an import, a script, a future route).
create or replace function public.debt_same_company()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $fn$
begin
  if tg_table_name = 'job_invoices' then
    if not exists (select 1 from public.jobs j where j.id = new.job_id and j.company_id = new.company_id) then
      raise exception 'job not found' using errcode = 'foreign_key_violation';
    end if;
  elsif tg_table_name = 'payment_notices_received' then
    if not exists (select 1 from public.payment_applications a
                    where a.id = new.application_id and a.company_id = new.company_id and a.applied_on is not null) then
      raise exception 'application not found' using errcode = 'foreign_key_violation';
    end if;
  end if;
  return new;
end;
$fn$;

drop trigger if exists job_invoices_same_company on public.job_invoices;
create trigger job_invoices_same_company
  before insert on public.job_invoices
  for each row execute function public.debt_same_company();
drop trigger if exists payment_notices_same_company on public.payment_notices_received;
create trigger payment_notices_same_company
  before insert on public.payment_notices_received
  for each row execute function public.debt_same_company();

-- A void is a change to evidence: it gets its own hash, event 'amended'.
drop trigger if exists job_invoices_void_hash on public.job_invoices;
create trigger job_invoices_void_hash
  after update on public.job_invoices
  for each row
  when (old.voided_at is null and new.voided_at is not null)
  execute function public.record_evidence_hash('amended', '1', 'voided_by');

-- A valued application (the Construction Act tracker) is evidence too: hashed
-- when recorded, and its figures and dates fixed from then on.
drop trigger if exists payment_applications_valued_hash on public.payment_applications;
create trigger payment_applications_valued_hash
  after insert on public.payment_applications
  for each row
  when (new.applied_on is not null)
  execute function public.record_evidence_hash('created', '1', 'submitted_by');

create or replace function public.payment_application_valued_guard()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $fn$
begin
  if old.applied_on is not null and (
       new.applied_on is distinct from old.applied_on
    or new.amount_pence is distinct from old.amount_pence
    or new.basis is distinct from old.basis
    or new.due_date is distinct from old.due_date
    or new.final_date is distinct from old.final_date
    or new.pay_less_deadline is distinct from old.pay_less_deadline
    or new.payment_notice_deadline is distinct from old.payment_notice_deadline
    or new.dates_source is distinct from old.dates_source
  ) then
    raise exception 'application % has been recorded; its figures and dates are fixed', old.number
      using errcode = 'restrict_violation';
  end if;
  return new;
end;
$fn$;

drop trigger if exists payment_applications_valued_guard on public.payment_applications;
create trigger payment_applications_valued_guard
  before update on public.payment_applications
  for each row execute function public.payment_application_valued_guard();

-- The existing line guard refuses to delete a submitted application's lines,
-- which also blocked deleting a whole company that had one. Same purge flag.
create or replace function public.payment_application_line_guard()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $fn$
begin
  if tg_op = 'DELETE' and current_setting('vantro.debt_purge', true) = 'on' then return old; end if;
  if tg_op = 'UPDATE' then
    raise exception 'payment application lines are not edited; remove and re-add while the application is a draft'
      using errcode = 'restrict_violation';
  end if;
  if exists (select 1 from public.payment_applications a
              where a.id = old.application_id and a.status = 'submitted') then
    raise exception 'payment application % has been submitted; its lines are fixed', old.application_id
      using errcode = 'restrict_violation';
  end if;
  return old;
end;
$fn$;

commit;

notify pgrst, 'reload schema';
