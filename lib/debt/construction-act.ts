// lib/debt/construction-act.ts
//
// Housing Grants, Construction and Regeneration Act 1996 (as amended by the
// Local Democracy, Economic Development and Construction Act 2009) and the
// Scheme for Construction Contracts: payment dates, notices and the notified sum.
//
// NOT FOR HOMEOWNER OCCUPIERS. A contract with a residential occupier is
// excluded from the Act's payment provisions, so the tracker is not offered.
//
// DATES. Each application's dates come from the job's contract terms when they
// are recorded, otherwise from the Scheme defaults below, and the pack prints
// which. The defaults are a simplification of the Scheme for interim payments
// (the due date there is the later of 7 days after the end of the relevant
// period or the making of the claim; the claim date is used here). That is one
// of the points the DRAFT marking exists for.
//
// THE NOTIFIED SUM. What the payer must pay by the final date unless a valid
// pay less notice says otherwise:
//   - the sum in the payer's payment notice, if one arrived in time;
//   - otherwise the sum in the payee's application. That relies on the
//     application counting as the payment notice in default (s110B). The
//     owner chose to rely on it; it prints as DRAFT for the solicitor.
// A pay less notice only displaces the notified sum if it arrived by the pay
// less deadline AND states the sum considered due and how it was calculated.
// The system can judge the first; the second is a person's tick, and until
// someone ticks it the answer is "needs a solicitor", not a guess.

import { addDays } from "./dates"
import type { DebtorType } from "./interest"

export const SCHEME_DEFAULTS = {
  /** Application to due date. */
  dueDays: 7,
  /** Due date to final date for payment. */
  finalDays: 17,
  /** Pay less notice: no later than this many days before the final date. */
  payLessDays: 7,
  /** Payer's payment notice: no later than this many days after the due date (s110A). */
  paymentNoticeDays: 5,
} as const

export type ContractTerms = {
  dueDays?: number | null
  finalDays?: number | null
  payLessDays?: number | null
}

export function trackerApplies(debtorType: DebtorType | null | undefined): boolean {
  return debtorType !== "homeowner_occupier"
}

export type PaymentDates = {
  dueDate: string
  finalDate: string
  payLessDeadline: string
  paymentNoticeDeadline: string
  source: { due: "contract" | "scheme"; final: "contract" | "scheme"; payLess: "contract" | "scheme" }
}

export function paymentDates(appliedOn: string, terms: ContractTerms = {}): PaymentDates {
  const pick = (v: number | null | undefined, d: number) =>
    typeof v === "number" && Number.isInteger(v) && v >= 0 ? { n: v, s: "contract" as const } : { n: d, s: "scheme" as const }
  const due = pick(terms.dueDays, SCHEME_DEFAULTS.dueDays)
  const fin = pick(terms.finalDays, SCHEME_DEFAULTS.finalDays)
  const pl = pick(terms.payLessDays, SCHEME_DEFAULTS.payLessDays)
  const dueDate = addDays(appliedOn, due.n)
  const finalDate = addDays(dueDate, fin.n)
  return {
    dueDate,
    finalDate,
    payLessDeadline: addDays(finalDate, -pl.n),
    paymentNoticeDeadline: addDays(dueDate, SCHEME_DEFAULTS.paymentNoticeDays),
    source: { due: due.s, final: fin.s, payLess: pl.s },
  }
}

export type Notice = {
  kind: "payment" | "pay_less"
  received: boolean
  receivedOn: string | null
  amountPence: number | null
  /** A person has confirmed the notice states the sum and how it was calculated. */
  statesSumAndBasis: boolean
}

export type Application = {
  id: string
  number: number
  appliedOn: string
  amountPence: number
  basis: string
  dueDate: string
  finalDate: string
  payLessDeadline: string
  paymentNoticeDeadline: string
}

export type NotifiedSum =
  | {
      outcome: "notified_sum_payable"
      notifiedSumPence: number
      from: "payment_notice" | "application"
      /** Why the pay less route does not displace it. */
      payLess: "none_received" | "received_late"
      payable: boolean
    }
  | { outcome: "pay_less_applies"; notifiedSumPence: number; from: "payment_notice" | "application"; payLessPence: number }
  | { outcome: "needs_solicitor"; notifiedSumPence: number; from: "payment_notice" | "application"; reason: string }
  | { outcome: "not_yet_due"; notifiedSumPence: number; from: "payment_notice" | "application"; payLessDeadline: string }

/**
 * The notified sum for one application, as at `asOf`.
 * "Payable" is shown only once the pay less deadline has passed.
 */
export function notifiedSum(app: Application, notices: Notice[], asOf: string): NotifiedSum {
  const onTime = (n: Notice, deadline: string) => n.received && !!n.receivedOn && n.receivedOn <= deadline

  const pn = notices.find(n => n.kind === "payment" && onTime(n, app.paymentNoticeDeadline) && n.amountPence != null)
  const notifiedSumPence = pn ? (pn.amountPence as number) : app.amountPence
  const from = pn ? "payment_notice" as const : "application" as const

  const pl = notices.filter(n => n.kind === "pay_less" && n.received)
  const plOnTime = pl.find(n => onTime(n, app.payLessDeadline))

  if (plOnTime) {
    if (!plOnTime.statesSumAndBasis || plOnTime.amountPence == null) {
      return {
        outcome: "needs_solicitor", notifiedSumPence, from,
        reason: "A pay less notice arrived by the deadline. Whether it states the sum considered due and how it was calculated has not been confirmed.",
      }
    }
    return { outcome: "pay_less_applies", notifiedSumPence, from, payLessPence: plOnTime.amountPence }
  }

  if (asOf <= app.payLessDeadline) {
    return { outcome: "not_yet_due", notifiedSumPence, from, payLessDeadline: app.payLessDeadline }
  }

  return {
    outcome: "notified_sum_payable",
    notifiedSumPence, from,
    payLess: pl.length ? "received_late" : "none_received",
    payable: true,
  }
}
