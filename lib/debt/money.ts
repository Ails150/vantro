// lib/debt/money.ts
//
// Invoices, payments and what is outstanding. Outstanding is always worked out
// from the invoices and the payments against them -- it is never stored and
// never typed -- so it cannot drift from the records it summarises.
//
// Money is integer pence throughout. A pound figure only exists when printed.

import { addDays, daysBetween } from "./dates"

export type Invoice = {
  id: string
  number: string
  issuedOn: string
  /** Null when no due date was agreed; see statutoryDueDate(). */
  dueOn: string | null
  amountPence: number
  voided?: boolean
}

export type Payment = { id: string; invoiceId: string; paidOn: string; amountPence: number }

export type InvoiceState = Invoice & {
  paidPence: number
  outstandingPence: number
  /** The date the debt counts as due: the agreed date, or 30 days after issue. */
  effectiveDueOn: string
  dueAgreed: boolean
  /** Days past effectiveDueOn as at `asOf`; 0 when not yet due or fully paid. */
  daysOverdue: number
  payments: Payment[]
}

/** With no agreed date, the 1998 Act's default period is 30 days. */
export const STATUTORY_DEFAULT_DAYS = 30

export function statutoryDueDate(inv: Pick<Invoice, "issuedOn" | "dueOn">): string {
  return inv.dueOn ?? addDays(inv.issuedOn, STATUTORY_DEFAULT_DAYS)
}

export function invoiceState(inv: Invoice, payments: Payment[], asOf: string): InvoiceState {
  const mine = payments
    .filter(p => p.invoiceId === inv.id && p.paidOn <= asOf)
    .sort((a, b) => (a.paidOn < b.paidOn ? -1 : a.paidOn > b.paidOn ? 1 : 0))
  const paidPence = mine.reduce((a, p) => a + p.amountPence, 0)
  const outstandingPence = inv.voided ? 0 : Math.max(0, inv.amountPence - paidPence)
  const effectiveDueOn = statutoryDueDate(inv)
  const daysOverdue = outstandingPence > 0 && asOf > effectiveDueOn ? daysBetween(effectiveDueOn, asOf) : 0
  return { ...inv, paidPence, outstandingPence, effectiveDueOn, dueAgreed: !!inv.dueOn, daysOverdue, payments: mine }
}

export type DebtTotals = {
  invoicedPence: number
  paidPence: number
  outstandingPence: number
  overdueCount: number
  overduePence: number
  oldestDaysOverdue: number
}

export function totals(states: InvoiceState[]): DebtTotals {
  const live = states.filter(s => !s.voided)
  const overdue = live.filter(s => s.daysOverdue > 0)
  return {
    invoicedPence: live.reduce((a, s) => a + s.amountPence, 0),
    paidPence: live.reduce((a, s) => a + s.paidPence, 0),
    outstandingPence: live.reduce((a, s) => a + s.outstandingPence, 0),
    overdueCount: overdue.length,
    overduePence: overdue.reduce((a, s) => a + s.outstandingPence, 0),
    oldestDaysOverdue: overdue.reduce((a, s) => Math.max(a, s.daysOverdue), 0),
  }
}

/** "£12,400" or "£12,400.50". */
export function formatPence(pence: number): string {
  const pounds = pence / 100
  const whole = Number.isInteger(pounds)
  return "£" + pounds.toLocaleString("en-GB", { minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: 2 })
}

/** Always two decimals, for schedules: "£12,400.00". */
export function formatPenceExact(pence: number): string {
  return "£" + (pence / 100).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

/** The TODAY line: "3 invoices overdue, £12,400, oldest 47 days". Null when nothing is overdue. */
export function overdueSentence(t: Pick<DebtTotals, "overdueCount" | "overduePence" | "oldestDaysOverdue">): string | null {
  if (t.overdueCount === 0) return null
  const n = t.overdueCount === 1 ? "1 invoice overdue" : `${t.overdueCount} invoices overdue`
  const days = t.oldestDaysOverdue === 1 ? "1 day" : `${t.oldestDaysOverdue} days`
  return `${n}, ${formatPence(t.overduePence)}, oldest ${days}`
}
