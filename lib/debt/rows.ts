// lib/debt/rows.ts
//
// Database rows -> the camelCase shapes lib/debt/model.ts takes. Pure: no
// database, no network, so the conversion is unit tested on its own
// (tests/unit/debt-server.spec.ts) and the loader only fetches.
//
// MONEY. Everything in the debt tables is integer pence (bigint). The one
// exception is jobs.contract_value, which predates them and is NUMERIC POUNDS
// (the retention tracker reads it as pounds). It is converted here, at the
// boundary, and nowhere else.

import type { Approval } from "../legal-wording"
import { londonToday } from "./dates"
import { isDebtorType } from "./interest"
import type { DebtModelInput, DebtorDetails, VariationLine } from "./model"
import type { Payment } from "./money"

type Row = Record<string, any>

/** jobs.contract_value (numeric pounds; PostgREST may send a string) -> integer pence. */
export function poundsToPence(pounds: unknown): number | null {
  if (pounds === null || pounds === undefined || pounds === "") return null
  const n = Number(pounds)
  if (!Number.isFinite(n)) return null
  return Math.round(n * 100)
}

/** Integer pence -> the pounds value stored in jobs.contract_value. */
export function penceToPounds(pence: number): number {
  return Math.round(pence) / 100
}

/** bigint columns arrive as JSON numbers; be strict about it anyway. */
export function pence(value: unknown): number {
  const n = Number(value)
  if (!Number.isFinite(n)) throw new Error(`not a pence value: ${String(value)}`)
  return Math.round(n)
}

function penceOrNull(value: unknown): number | null {
  return value === null || value === undefined ? null : pence(value)
}

function textOrNull(v: unknown): string | null {
  if (typeof v !== "string") return null
  const t = v.trim()
  return t ? t : null
}

/** A timestamp -> the London calendar day it fell on. Dates pass through. */
export function dayOf(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value
  const d = new Date(value)
  return Number.isNaN(d.getTime()) ? null : londonToday(d)
}

export function debtorFromJob(job: Row): DebtorDetails {
  return {
    type: isDebtorType(job.debtor_type) ? job.debtor_type : null,
    companyName: textOrNull(job.debtor_company_name),
    companyNumber: textOrNull(job.debtor_company_number),
    address: textOrNull(job.debtor_address),
    contactName: textOrNull(job.debtor_contact_name),
    email: textOrNull(job.debtor_email),
    phone: textOrNull(job.debtor_phone),
  }
}

/** The name the pack and letter address: the company, else the person. */
export function debtorName(d: Pick<DebtorDetails, "companyName" | "contactName">): string | null {
  return d.companyName || d.contactName || null
}

export function contractFromJob(job: Row): DebtModelInput["contract"] {
  return {
    valuePence: poundsToPence(job.contract_value),
    date: job.contract_date ?? null,
    fileSha256: job.contract_file_sha256 ?? null,
    hasOwnInterestClause: !!job.contract_has_interest_clause,
  }
}

export function invoiceFromRow(r: Row): DebtModelInput["invoices"][number] {
  return {
    id: r.id,
    number: r.number,
    issuedOn: r.issued_on,
    dueOn: r.due_on ?? null,
    amountPence: pence(r.amount_pence),
    voided: !!r.voided_at,
    fileSha256: r.file_sha256 ?? null,
  }
}

export function paymentFromRow(r: Row): Payment {
  return { id: r.id, invoiceId: r.invoice_id, paidOn: r.paid_on, amountPence: pence(r.amount_pence) }
}

/** Notices in the order they arrived. */
function byReceived(a: Row, b: Row): number {
  return String(a.received_on).localeCompare(String(b.received_on)) || String(a.created_at).localeCompare(String(b.created_at))
}

export function noticeFromRow(r: Row): DebtModelInput["applications"][number]["notices"][number] {
  return {
    kind: r.kind === "pay_less" ? "pay_less" : "payment",
    // A row exists only for a notice that arrived.
    received: true,
    receivedOn: r.received_on ?? null,
    amountPence: penceOrNull(r.amount_pence),
    statesSumAndBasis: !!r.states_sum_and_basis,
    fileSha256: r.file_sha256 ?? null,
  }
}

/** Only valued applications (applied_on set) are converted; the caller filters. */
export function applicationFromRow(r: Row, notices: Row[]): DebtModelInput["applications"][number] {
  return {
    id: r.id,
    number: Number(r.number),
    appliedOn: r.applied_on,
    amountPence: pence(r.amount_pence),
    basis: r.basis ?? "",
    dueDate: r.due_date,
    finalDate: r.final_date,
    payLessDeadline: r.pay_less_deadline,
    paymentNoticeDeadline: r.payment_notice_deadline,
    datesSource: r.dates_source && typeof r.dates_source === "object" ? r.dates_source : null,
    notices: notices
      .filter(n => n.application_id === r.id)
      .sort(byReceived)
      .map(noticeFromRow),
  }
}

/** "VO-003", "DW-012": the same rule as lib/variations.ts variationReference. */
function reference(kind: string, number: unknown): string {
  const prefix = kind === "daywork" ? "DW" : "VO"
  const n = Number(number)
  return Number.isFinite(n) && n > 0 ? `${prefix}-${String(n).padStart(3, "0")}` : `${prefix}-?`
}

/**
 * A signed or invoiced variation. The agreed figure is the one on the main
 * contractor's signature; the admin's approved_value (numeric pounds) only
 * when there is no signature row.
 */
export function variationFromRow(v: Row, signature: Row | null): VariationLine {
  return {
    reference: reference(v.kind, v.number),
    kind: v.kind === "daywork" ? "daywork" : "variation",
    description: String(v.description ?? ""),
    agreedPence: signature?.agreed_pence != null ? pence(signature.agreed_pence) : poundsToPence(v.approved_value),
    status: String(v.status ?? ""),
    signedBy: signature?.signer_name ?? null,
    signedAt: dayOf(v.signed_at) ?? dayOf(signature?.decided_at),
  }
}

export function approvalFromRow(r: Row): Approval {
  return {
    clause_id: r.clause_id,
    text_sha256: r.text_sha256,
    solicitor_name: r.solicitor_name,
    firm: r.firm,
    sra_number: r.sra_number ?? null,
    approved_at: r.approved_at,
  }
}

export function creditorFromCompany(company: Row | null): DebtModelInput["creditor"] {
  return {
    name: String(company?.name ?? ""),
    // companies has no address column in any migration in this repo; read it
    // if a future one adds it, otherwise null (the renderers print nothing).
    address: textOrNull(company?.address),
    remittance: textOrNull(company?.remittance_details),
  }
}

/** Why a Debt Pack or letter cannot be issued from this input, or null. */
export function missingForIssue(input: DebtModelInput): string | null {
  if (!input.creditor.name) return "Your company has no name recorded."
  if (!input.debtor.type) return "Record what kind of debtor this is (limited company, sole trader, homeowner and so on) first."
  if (!debtorName(input.debtor)) return "Record the debtor's company name or contact name first."
  if (!input.invoices.some(i => !i.voided)) return "Record at least one invoice on this job first."
  return null
}

// ---------------------------------------------------------------------------
// What the admin screen gets (GET /api/admin/debt and the write routes)
// ---------------------------------------------------------------------------

export function paymentView(p: Row) {
  return { id: p.id as string, paidOn: p.paid_on as string, amountPence: pence(p.amount_pence) }
}

export function invoiceView(r: Row, payments: Row[]) {
  return {
    id: r.id as string,
    number: r.number as string,
    issuedOn: r.issued_on as string,
    dueOn: (r.due_on ?? null) as string | null,
    amountPence: pence(r.amount_pence),
    voidedAt: (r.voided_at ?? null) as string | null,
    voidReason: (r.void_reason ?? null) as string | null,
    filePath: (r.file_path ?? null) as string | null,
    payments: payments.filter(p => p.invoice_id === r.id).map(paymentView),
  }
}

export function noticeView(n: Row) {
  return {
    id: n.id as string,
    kind: n.kind as "payment" | "pay_less",
    receivedOn: n.received_on as string,
    amountPence: penceOrNull(n.amount_pence),
    statesSumAndBasis: !!n.states_sum_and_basis,
    filePath: (n.file_path ?? null) as string | null,
  }
}

export function applicationView(a: Row, notices: Row[]) {
  return {
    id: a.id as string,
    number: Number(a.number),
    appliedOn: a.applied_on as string,
    amountPence: pence(a.amount_pence),
    basis: (a.basis ?? "") as string,
    dueDate: a.due_date as string,
    finalDate: a.final_date as string,
    payLessDeadline: a.pay_less_deadline as string,
    paymentNoticeDeadline: a.payment_notice_deadline as string,
    datesSource: (a.dates_source ?? null) as Record<string, string> | null,
    notices: notices.filter(n => n.application_id === a.id).sort(byReceived).map(noticeView),
  }
}

export function jobView(job: Row) {
  return {
    id: job.id as string,
    name: String(job.name ?? ""),
    address: (job.address || null) as string | null,
    contractValuePence: poundsToPence(job.contract_value),
    debtorType: isDebtorType(job.debtor_type) ? job.debtor_type : null,
    debtorCompanyName: (job.debtor_company_name ?? null) as string | null,
    debtorCompanyNumber: (job.debtor_company_number ?? null) as string | null,
    debtorAddress: (job.debtor_address ?? null) as string | null,
    debtorContactName: (job.debtor_contact_name ?? null) as string | null,
    debtorEmail: (job.debtor_email ?? null) as string | null,
    debtorPhone: (job.debtor_phone ?? null) as string | null,
    contractDate: (job.contract_date ?? null) as string | null,
    contractFilePath: (job.contract_file_path ?? null) as string | null,
    contractFileSha256: (job.contract_file_sha256 ?? null) as string | null,
    contractHasInterestClause: !!job.contract_has_interest_clause,
    payDueDays: (job.pay_due_days ?? null) as number | null,
    payFinalDays: (job.pay_final_days ?? null) as number | null,
    payLessDays: (job.pay_less_days ?? null) as number | null,
  }
}

/** Who the job's client is, to prefill the debtor form. Null when nothing is known. */
export function clientPrefill(job: Row, client: Row | null) {
  if (client) {
    return {
      name: (client.name ?? null) as string | null,
      email: (client.email ?? null) as string | null,
      phone: (client.phone ?? null) as string | null,
      address: (client.address ?? null) as string | null,
    }
  }
  const contractor = textOrNull(job.contractor)
  return contractor ? { name: contractor, email: null, phone: null, address: null } : null
}
