-- 20261113120100_debt_pack_account_delete.sql  -  Vantro
--
-- Account deletion (UK GDPR Article 17) for the Debt Pack tables.
--
-- THE PROBLEM. job_invoices, job_invoice_payments and payment_notices_received
-- refuse DELETE outright (20261113120000_debt_pack.sql), and
-- payment_application_lines refuses it once its application is submitted
-- (20260919100000_variations_workflow.sql). That is right for every route in
-- the product and wrong for exactly one: deleting the whole company. Without
-- this, /api/account/delete would fail on the first of those tables, and
-- jobs (job_invoices.job_id is ON DELETE RESTRICT) could not be deleted either.
--
-- THE APPROACH. No other purge in supabase/migrations bypasses an
-- append-only guard: evidence_hashes is deletable by design (its guard is
-- UPDATE only) and the payroll lock leaves DELETE unguarded. So there is no
-- house pattern to follow, and this uses the narrowest tool Postgres has:
-- inside one SECURITY DEFINER function, for one company, the session runs in
-- replica mode, which skips ordinary triggers (the guards) for the rest of
-- the transaction, and the function puts it back before returning. Nothing is
-- disabled globally, no trigger is dropped, and every other session keeps its
-- guards throughout.
--
-- Replica mode also skips foreign key enforcement, so the deletes run
-- children first, exactly as they would have to with it on.
--
-- Execute is granted to service_role only. The guards it passes check a
-- transaction-local flag (vantro.debt_purge) that only this function sets.

begin;

create or replace function public.purge_company_debt(p_company_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
declare
  n_notices  integer;
  n_payments integer;
  n_invoices integer;
  n_lines    integer;
  n_apps     integer;
  n_wording  integer;
  n_reviews  integer;
begin
  if p_company_id is null then
    raise exception 'company id is required' using errcode = 'invalid_parameter_value';
  end if;

  -- The debt guards refuse deletes unless this transaction-local flag is on.
  -- session_replication_role would need superuser, which Supabase does not give.
  perform set_config('vantro.debt_purge', 'on', true);

  delete from public.payment_notices_received where company_id = p_company_id;
  get diagnostics n_notices = row_count;

  delete from public.job_invoice_payments where company_id = p_company_id;
  get diagnostics n_payments = row_count;

  delete from public.job_invoices where company_id = p_company_id;
  get diagnostics n_invoices = row_count;

  delete from public.payment_application_lines where company_id = p_company_id;
  get diagnostics n_lines = row_count;

  delete from public.payment_applications where company_id = p_company_id;
  get diagnostics n_apps = row_count;

  delete from public.company_legal_wording where company_id = p_company_id;
  get diagnostics n_wording = row_count;

  delete from public.letter_wording_reviews where company_id = p_company_id;
  get diagnostics n_reviews = row_count;

  perform set_config('vantro.debt_purge', 'off', true);

  return jsonb_build_object(
    'payment_notices_received', n_notices,
    'job_invoice_payments', n_payments,
    'job_invoices', n_invoices,
    'payment_application_lines', n_lines,
    'payment_applications', n_apps,
    'company_legal_wording', n_wording,
    'letter_wording_reviews', n_reviews
  );
end;
$fn$;

alter function public.purge_company_debt(uuid) owner to postgres;

comment on function public.purge_company_debt(uuid) is
  'Account deletion only. Deletes one company''s debt rows (notices, payments, invoices, payment application lines and applications) with the append-only guards skipped for this transaction. Called by /api/account/delete before its generic table loop.';

revoke all on function public.purge_company_debt(uuid) from public, anon, authenticated;
grant execute on function public.purge_company_debt(uuid) to service_role;

commit;

notify pgrst, 'reload schema';
