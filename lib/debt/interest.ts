// lib/debt/interest.ts
//
// Statutory interest and fixed compensation under the Late Payment of
// Commercial Debts (Interest) Act 1998, as CLAIMABLE figures. Nothing here says
// a sum is owed; whether it is, is for the creditor's solicitor and the court.
//
// THE RULES APPLIED (all printed as DRAFT wording until a solicitor approves):
//   - Business to business only. A homeowner occupier is a consumer, and the
//     Act does not apply, so nothing is calculated.
//   - Not where the contract has its own substantial remedy for late payment;
//     the job records that, and the pack says why nothing is shown.
//   - Rate: 8% plus Bank Rate on the reference date -- 31 December for debts
//     falling overdue 1 Jan to 30 Jun, 30 June for 1 Jul to 31 Dec. The rate is
//     fixed for the life of the debt.
//   - Simple interest, daily, on a 365-day year, from the day after the due
//     date. With no agreed due date, the debt is treated as due 30 days after
//     the invoice date (money.ts statutoryDueDate).
//   - Part payments after the due date reduce the balance interest runs on from
//     the day they were paid. An invoice paid in full but late still carries
//     interest for the days it was late.
//   - Fixed compensation per invoice on the sum unpaid when it fell overdue:
//     £40 under £1,000, £70 from £1,000 to £9,999.99, £100 from £10,000.

import { bankRateOn, referenceDateFor } from "./boe-base-rate"
import { addDays, daysBetween } from "./dates"
import type { InvoiceState, Payment } from "./money"

export const STATUTORY_MARGIN = 8

export type DebtorType = "limited_company" | "llp" | "partnership" | "sole_trader" | "homeowner_occupier"

export const DEBTOR_TYPES: Record<DebtorType, string> = {
  limited_company: "Limited company",
  llp: "Limited liability partnership",
  partnership: "Partnership",
  sole_trader: "Sole trader",
  homeowner_occupier: "Homeowner occupier",
}

export function isDebtorType(v: unknown): v is DebtorType {
  return typeof v === "string" && v in DEBTOR_TYPES
}

/** The Act applies between businesses. Every type but a homeowner is a business debtor. */
export function isBusinessDebtor(t: DebtorType | null | undefined): boolean {
  return !!t && t !== "homeowner_occupier"
}

export type InterestSegment = { from: string; to: string; principalPence: number; days: number }

export type InvoiceInterest =
  | {
      status: "claimable"
      invoiceId: string
      invoiceNumber: string
      dueOn: string
      dueAgreed: boolean
      overdueFrom: string
      until: string
      referenceDate: string
      baseRate: number
      rate: number
      /** Unpaid when it fell overdue; sets the compensation band. */
      overduePrincipalPence: number
      segments: InterestSegment[]
      interestPence: number
      compensationPence: number
      /** The arithmetic, written out with the real figures. */
      formula: string
    }
  | { status: "not_overdue" | "rate_unknown"; invoiceId: string; invoiceNumber: string; referenceDate?: string }

export type InterestBasis =
  | { applies: true }
  | { applies: false; reason: "consumer_debtor" | "contract_remedy" | "debtor_type_missing" }

export function interestBasis(debtorType: DebtorType | null | undefined, contractHasOwnRemedy: boolean): InterestBasis {
  if (!debtorType) return { applies: false, reason: "debtor_type_missing" }
  if (!isBusinessDebtor(debtorType)) return { applies: false, reason: "consumer_debtor" }
  if (contractHasOwnRemedy) return { applies: false, reason: "contract_remedy" }
  return { applies: true }
}

export function compensationFor(principalPence: number): number {
  if (principalPence <= 0) return 0
  if (principalPence < 100_000) return 4_000
  if (principalPence < 1_000_000) return 7_000
  return 10_000
}

const pounds = (p: number) => "£" + (p / 100).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })

/** Interest and compensation for one invoice as at `asOf` (YYYY-MM-DD). */
export function invoiceInterest(inv: InvoiceState, allPayments: Payment[], asOf: string): InvoiceInterest {
  const base = { invoiceId: inv.id, invoiceNumber: inv.number }
  if (inv.voided) return { status: "not_overdue", ...base }
  const due = inv.effectiveDueOn
  const overdueFrom = addDays(due, 1)
  if (asOf < overdueFrom) return { status: "not_overdue", ...base }

  const pays = allPayments
    .filter(p => p.invoiceId === inv.id && p.paidOn <= asOf)
    .sort((a, b) => (a.paidOn < b.paidOn ? -1 : a.paidOn > b.paidOn ? 1 : 0))

  const paidByDue = pays.filter(p => p.paidOn <= due).reduce((a, p) => a + p.amountPence, 0)
  const overduePrincipalPence = Math.max(0, inv.amountPence - paidByDue)
  if (overduePrincipalPence === 0) return { status: "not_overdue", ...base }

  const referenceDate = referenceDateFor(overdueFrom)
  const baseRate = bankRateOn(referenceDate)
  if (baseRate == null) return { status: "rate_unknown", ...base, referenceDate }
  const rate = STATUTORY_MARGIN + baseRate

  // Running balance: each late payment ends one segment and starts the next.
  const segments: InterestSegment[] = []
  let principal = overduePrincipalPence
  let cursor = due
  for (const p of pays.filter(p => p.paidOn > due)) {
    if (principal <= 0) break
    const days = daysBetween(cursor, p.paidOn)
    if (days > 0) segments.push({ from: addDays(cursor, 1), to: p.paidOn, principalPence: principal, days })
    principal = Math.max(0, principal - p.amountPence)
    cursor = p.paidOn
  }
  if (principal > 0 && asOf > cursor) {
    segments.push({ from: addDays(cursor, 1), to: asOf, principalPence: principal, days: daysBetween(cursor, asOf) })
  }
  const until = segments.length ? segments[segments.length - 1].to : due

  const exact = segments.reduce((a, s) => a + (s.principalPence * rate * s.days) / (100 * 365), 0)
  const interestPence = Math.round(exact)
  const compensationPence = compensationFor(overduePrincipalPence)

  const lines = segments.map(s => `${pounds(s.principalPence)} x ${rate.toFixed(2)}% x ${s.days}/365`)
  const formula = `${lines.join(" + ")} = ${pounds(interestPence)}`

  return {
    status: "claimable", ...base,
    dueOn: due, dueAgreed: inv.dueAgreed, overdueFrom, until,
    referenceDate, baseRate, rate,
    overduePrincipalPence, segments, interestPence, compensationPence, formula,
  }
}
