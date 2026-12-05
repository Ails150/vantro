// lib/debt/load.ts
//
// Everything the Debt Pack model is built from, for one job, read with the
// service role and filtered by company on every query. The caller has already
// checked the job id against the caller's company (lib/ownership.ts); the
// company filters here are the second lock, not the first.
//
// The rows go back to the caller as well as the model input, because the
// admin screen needs ids, file paths and void reasons the model has no use for.

import { createPackRecord } from "../audit/pack"
import { fetchAuditData } from "../audit/data"
import type { PackManifest } from "../audit/manifest"
import type { CompanyClause } from "../legal-wording"
import type { AuditPackRef, DebtModelInput } from "./model"
import {
  applicationFromRow, companyClauseFromRow, contractFromJob, creditorFromCompany, debtorFromJob,
  invoiceFromRow, paymentFromRow, variationFromRow,
} from "./rows"

type Row = Record<string, any>

export type DebtRows = {
  job: Row
  company: Row | null
  client: Row | null
  invoices: Row[]
  payments: Row[]
  /** Valued applications only (applied_on set), by number. */
  applications: Row[]
  notices: Row[]
  /** Debt Packs already issued for this job, newest first. */
  debtPacks: Array<{ reference: string; generated_at: string; document_sha256: string | null }>
}

/** The full audit pack view type; a job with no pack gets this one. */
export const FULL_PACK_VIEW_TYPE = "compliance"

export function appUrl(): string {
  return (process.env.NEXT_PUBLIC_APP_URL || "https://app.getvantro.com").replace(/\/$/, "")
}

export function verifyUrlFor(reference: string): string {
  return `${appUrl()}/verify?ref=${encodeURIComponent(reference)}`
}

function check<T>(res: { data: T; error: any }, what: string): T {
  if (res.error) throw new Error(`${what}: ${res.error.message}`)
  return res.data
}

/** The company's saved clause versions, newest first. */
export async function loadCompanyWording(service: any, companyId: string): Promise<CompanyClause[]> {
  const rows = (check(
    await service.from("company_legal_wording")
      .select("id, clause_id, text, saved_by_name, saved_at")
      .eq("company_id", companyId)
      .order("saved_at", { ascending: false }),
    "company legal wording",
  ) || []) as Row[]
  return rows.map(companyClauseFromRow)
}

/** The latest letter wording review whose hash matches the wording as it stands, if any. */
export async function currentLetterReview(service: any, companyId: string, wordingSha256: string) {
  return check(
    await service.from("letter_wording_reviews")
      .select("id, reviewed_by_name, reviewed_at, wording_sha256")
      .eq("company_id", companyId).eq("wording_sha256", wordingSha256)
      .order("reviewed_at", { ascending: false }).limit(1).maybeSingle(),
    "letter wording review",
  ) as { id: string; reviewed_by_name: string; reviewed_at: string; wording_sha256: string } | null
}

export async function loadDebtInput(
  service: any,
  companyId: string,
  jobId: string,
  asOf: string,
  opts: { ensureAuditPack?: boolean; generatedBy?: string | null } = {},
): Promise<{ input: DebtModelInput; rows: DebtRows } | null> {
  // select("*") for the reason lib/audit/data.ts gives: one unknown column in an
  // explicit list fails the whole read.
  const job = check(
    await service.from("jobs").select("*").eq("id", jobId).eq("company_id", companyId).maybeSingle(),
    "job",
  ) as Row | null
  if (!job) return null

  const company = check(
    await service.from("companies").select("*").eq("id", companyId).maybeSingle(),
    "company",
  ) as Row | null

  let client: Row | null = null
  if (job.client_id) {
    client = check(
      await service.from("clients").select("id, name, email, phone, address")
        .eq("id", job.client_id).eq("company_id", companyId).maybeSingle(),
      "client",
    ) as Row | null
  }

  const invoices = (check(
    await service.from("job_invoices").select("*")
      .eq("company_id", companyId).eq("job_id", jobId)
      .order("issued_on", { ascending: true }).order("created_at", { ascending: true }),
    "invoices",
  ) || []) as Row[]
  const invoiceIds = invoices.map(i => i.id)

  const payments = invoiceIds.length
    ? ((check(
        await service.from("job_invoice_payments").select("*")
          .eq("company_id", companyId).in("invoice_id", invoiceIds)
          .order("paid_on", { ascending: true }).order("created_at", { ascending: true }),
        "payments",
      ) || []) as Row[])
    : []

  const applications = (check(
    await service.from("payment_applications").select("*")
      .eq("company_id", companyId).eq("job_id", jobId)
      .not("applied_on", "is", null)
      .order("number", { ascending: true }),
    "applications",
  ) || []) as Row[]
  const applicationIds = applications.map(a => a.id)

  const notices = applicationIds.length
    ? ((check(
        await service.from("payment_notices_received").select("*")
          .eq("company_id", companyId).in("application_id", applicationIds)
          .order("received_on", { ascending: true }),
        "notices",
      ) || []) as Row[])
    : []

  const variations = (check(
    await service.from("variations")
      .select("id, kind, number, description, approved_value, status, signed_at")
      .eq("company_id", companyId).eq("job_id", jobId)
      .in("status", ["signed", "invoiced"])
      .order("kind", { ascending: false }).order("number", { ascending: true }),
    "variations",
  ) || []) as Row[]
  const signatures = variations.length
    ? ((check(
        await service.from("variation_signatures")
          .select("variation_id, signer_name, agreed_pence, decided_at")
          .eq("company_id", companyId).eq("decision", "signed")
          .in("variation_id", variations.map(v => v.id)),
        "variation signatures",
      ) || []) as Row[])
    : []

  // The company's own wording, newest first; lib/legal-wording.ts uses the
  // latest version of each clause and Vantro's default for the rest.
  const companyWording = await loadCompanyWording(service, companyId)

  const debtPacks = (check(
    await service.from("audit_packs").select("reference, generated_at, document_sha256")
      .eq("company_id", companyId).eq("job_id", jobId).eq("view_type", "debt_pack")
      .not("reference", "is", null)
      .order("generated_at", { ascending: false }),
    "debt packs",
  ) || []) as DebtRows["debtPacks"]

  const auditPack = await latestAuditPack(service, companyId, jobId, opts)

  const input: DebtModelInput = {
    asOf,
    creditor: creditorFromCompany(company),
    job: { id: job.id, name: String(job.name ?? ""), address: job.address ? String(job.address) : null },
    debtor: debtorFromJob(job),
    contract: contractFromJob(job),
    invoices: invoices.map(invoiceFromRow),
    payments: payments.map(paymentFromRow),
    applications: applications.map(a => applicationFromRow(a, notices)),
    variations: variations.map(v => variationFromRow(v, signatures.find(s => s.variation_id === v.id) ?? null)),
    auditPack,
    companyWording,
  }

  return { input, rows: { job, company, client, invoices, payments, applications, notices, debtPacks } }
}

/**
 * The job's evidence pack: the latest registered audit pack that is not itself
 * a Debt Pack. With ensureAuditPack and none on file, one is created for the
 * whole job, exactly as the compliance report would create it.
 */
async function latestAuditPack(
  service: any,
  companyId: string,
  jobId: string,
  opts: { ensureAuditPack?: boolean; generatedBy?: string | null },
): Promise<AuditPackRef | null> {
  // `or`, not neq: view_type is nullable on older rows, and `view_type <> 'x'`
  // is null (so false) for them in SQL.
  const { data: packs, error } = await service
    .from("audit_packs")
    .select("reference, generated_at, merkle_root, signature, evidence_count, manifest")
    .eq("company_id", companyId).eq("job_id", jobId)
    .not("reference", "is", null)
    .or("view_type.is.null,view_type.neq.debt_pack")
    .order("generated_at", { ascending: false })
    .limit(1)
  if (error) throw new Error(`audit packs: ${error.message}`)

  const p = (packs || [])[0]
  if (p?.reference) {
    const m = p.manifest as PackManifest | null
    return {
      reference: p.reference,
      generatedAt: p.generated_at,
      merkleRoot: p.merkle_root || m?.merkleRoot || "",
      evidenceCount: p.evidence_count ?? m?.evidence?.count ?? 0,
      signed: !!p.signature,
      coverage: m?.coverage ?? { created: 0, signedOut: 0, amended: 0, backfill: 0, other: 0 },
      verifyUrl: verifyUrlFor(p.reference),
      createdNow: false,
    }
  }

  if (!opts.ensureAuditPack) return null

  const data = await fetchAuditData(service, companyId, jobId, null, null)
  if (!data) return null
  const integrity = await createPackRecord({
    service, data, companyId, jobId,
    viewType: FULL_PACK_VIEW_TYPE,
    generatedBy: opts.generatedBy ?? null,
  })
  // createPackRecord never throws; a pack it could not register carries an
  // error and its reference will not resolve at /verify. Citing that would put
  // a dead reference in a document meant for a court, so refuse instead.
  if (!integrity || integrity.error) {
    throw new Error(`The job's evidence pack could not be registered: ${integrity?.error || "unknown error"}`)
  }
  return {
    reference: integrity.reference,
    generatedAt: integrity.generatedAt,
    merkleRoot: integrity.merkleRoot,
    evidenceCount: integrity.evidenceCount,
    signed: integrity.signed,
    coverage: integrity.coverage,
    verifyUrl: verifyUrlFor(integrity.reference),
    createdNow: true,
  }
}
