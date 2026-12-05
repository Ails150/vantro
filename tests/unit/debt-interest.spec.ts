import { test, expect } from "@playwright/test"
import { bankRateOn, referenceDateFor, KNOWN_UNTIL } from "../../lib/debt/boe-base-rate"
import { invoiceState, totals, overdueSentence, type Invoice, type Payment } from "../../lib/debt/money"
import { compensationFor, interestBasis, invoiceInterest } from "../../lib/debt/interest"
import { notifiedSum, paymentDates, trackerApplies } from "../../lib/debt/construction-act"
import {
  CLAUSES, LETTER_CLAUSE_IDS, TEMPLATE_NOTICE, clauseTextProblem, letterWordingHash, renderClause, sha256,
  type ClauseId, type CompanyClause,
} from "../../lib/legal-wording"

// ---------------------------------------------------------------------------
// THE £48,000 FIXTURE (the worked example). As at 13 Nov 2026.
//   Contract £48,000 = INV-1001 £20,000 + INV-1002 £16,000 + INV-1003 £12,000,
//   plus INV-1004 £3,250 for a signed variation (£2,400) and a daywork (£850).
// Debts overdue 1 Jul - 31 Dec 2026 use the 30 June 2026 reference date:
//   Bank Rate 3.75%, so 8% + 3.75% = 11.75%.
// ---------------------------------------------------------------------------
const AS_OF = "2026-11-13"
const invoices: Invoice[] = [
  { id: "i1", number: "INV-1001", issuedOn: "2026-07-01", dueOn: "2026-07-31", amountPence: 2_000_000 },
  { id: "i2", number: "INV-1002", issuedOn: "2026-08-01", dueOn: "2026-08-31", amountPence: 1_600_000 },
  { id: "i3", number: "INV-1003", issuedOn: "2026-09-15", dueOn: null, amountPence: 1_200_000 },
  { id: "i4", number: "INV-1004", issuedOn: "2026-10-20", dueOn: "2026-11-03", amountPence: 325_000 },
]
const payments: Payment[] = [
  { id: "p1", invoiceId: "i1", paidOn: "2026-08-20", amountPence: 2_000_000 }, // paid in full, 20 days late
  { id: "p2", invoiceId: "i2", paidOn: "2026-09-15", amountPence: 600_000 },   // part, 15 days late
]
const states = invoices.map(i => invoiceState(i, payments, AS_OF))

test.describe("Bank Rate table", () => {
  test("reference-date rates match the downloaded daily series", () => {
    // Close-of-business values from IUDBEDR, downloaded 13 Nov 2026.
    const expected: Record<string, number> = {
      "2022-06-30": 1.25, "2022-12-31": 3.5, "2023-06-30": 5, "2023-12-31": 5.25,
      "2024-06-30": 5.25, "2024-12-31": 4.75, "2025-06-30": 4.25, "2025-12-31": 3.75, "2026-06-30": 3.75,
    }
    for (const [d, r] of Object.entries(expected)) expect(bankRateOn(d), d).toBe(r)
  })
  test("the change on 5 Nov 2026 is in, and the day before is not", () => {
    expect(bankRateOn("2026-11-04")).toBe(3.75)
    expect(bankRateOn("2026-11-05")).toBe(4)
  })
  test("refuses dates outside the downloaded series rather than guessing", () => {
    expect(bankRateOn("2017-06-30")).toBeNull()
    expect(bankRateOn("2026-12-31")).toBeNull()
    expect(KNOWN_UNTIL).toBe("2026-11-12")
  })
  test("reference date: 31 Dec before for Jan-Jun, 30 Jun for Jul-Dec", () => {
    expect(referenceDateFor("2026-01-01")).toBe("2025-12-31")
    expect(referenceDateFor("2026-06-30")).toBe("2025-12-31")
    expect(referenceDateFor("2026-07-01")).toBe("2026-06-30")
    expect(referenceDateFor("2026-12-31")).toBe("2026-06-30")
  })
})

test.describe("outstanding is worked out, never typed", () => {
  test("per invoice", () => {
    expect(states.map(s => s.outstandingPence)).toEqual([0, 1_000_000, 1_200_000, 325_000])
    expect(states[2].effectiveDueOn).toBe("2026-10-15") // no agreed date: issue + 30
    expect(states[2].dueAgreed).toBe(false)
    expect(states.map(s => s.daysOverdue)).toEqual([0, 74, 29, 10])
  })
  test("totals and the TODAY line", () => {
    const t = totals(states)
    expect(t).toEqual({
      invoicedPence: 5_125_000, paidPence: 2_600_000, outstandingPence: 2_525_000,
      overdueCount: 3, overduePence: 2_525_000, oldestDaysOverdue: 74,
    })
    expect(overdueSentence(t)).toBe("3 invoices overdue, £25,250, oldest 74 days")
    expect(overdueSentence({ overdueCount: 1, overduePence: 4_000, oldestDaysOverdue: 1 })).toBe("1 invoice overdue, £40, oldest 1 day")
    expect(overdueSentence({ overdueCount: 0, overduePence: 0, oldestDaysOverdue: 0 })).toBeNull()
  })
  test("a voided invoice counts for nothing", () => {
    const v = invoiceState({ ...invoices[3], voided: true }, payments, AS_OF)
    expect(v.outstandingPence).toBe(0)
    expect(v.daysOverdue).toBe(0)
  })
})

test.describe("statutory interest and compensation", () => {
  const calc = (i: number) => invoiceInterest(states[i], payments, AS_OF) as any

  test("INV-1001, paid in full 20 days late: interest for the late days", () => {
    // £20,000 x 11.75% x 20/365 = £128.767 -> £128.77; compensation £100 (>= £10,000)
    const r = calc(0)
    expect(r.status).toBe("claimable")
    expect(r.referenceDate).toBe("2026-06-30")
    expect(r.baseRate).toBe(3.75)
    expect(r.rate).toBe(11.75)
    expect(r.segments).toEqual([{ from: "2026-08-01", to: "2026-08-20", principalPence: 2_000_000, days: 20 }])
    expect(r.interestPence).toBe(12_877)
    expect(r.compensationPence).toBe(10_000)
  })

  test("INV-1002, part paid late: interest on the running balance", () => {
    // £16,000 x 11.75% x 15/365 = £77.260 (1 Sep - 15 Sep)
    // £10,000 x 11.75% x 59/365 = £189.932 (16 Sep - 13 Nov)
    // total £267.192 -> £267.19; compensation £100 (£16,000 unpaid at due date)
    const r = calc(1)
    expect(r.segments).toEqual([
      { from: "2026-09-01", to: "2026-09-15", principalPence: 1_600_000, days: 15 },
      { from: "2026-09-16", to: "2026-11-13", principalPence: 1_000_000, days: 59 },
    ])
    expect(r.interestPence).toBe(26_719)
    expect(r.compensationPence).toBe(10_000)
    expect(r.formula).toBe("£16,000.00 x 11.75% x 15/365 + £10,000.00 x 11.75% x 59/365 = £267.19")
  })

  test("INV-1003, no agreed due date: 30 days after issue", () => {
    // due 15 Oct; £12,000 x 11.75% x 29/365 = £112.027 -> £112.03; compensation £100
    const r = calc(2)
    expect(r.dueOn).toBe("2026-10-15")
    expect(r.dueAgreed).toBe(false)
    expect(r.interestPence).toBe(11_203)
  })

  test("INV-1004, the variations invoice: £70 band", () => {
    // £3,250 x 11.75% x 10/365 = £10.462 -> £10.46; compensation £70 (£1,000 - £9,999.99)
    const r = calc(3)
    expect(r.interestPence).toBe(1_046)
    expect(r.compensationPence).toBe(7_000)
  })

  test("fixture totals: £518.45 interest, £370 compensation", () => {
    const all = states.map(s => invoiceInterest(s, payments, AS_OF)).filter((r: any) => r.status === "claimable") as any[]
    expect(all.reduce((a, r) => a + r.interestPence, 0)).toBe(51_845)
    expect(all.reduce((a, r) => a + r.compensationPence, 0)).toBe(37_000)
  })

  test("compensation bands at the edges", () => {
    expect(compensationFor(99_999)).toBe(4_000)
    expect(compensationFor(100_000)).toBe(7_000)
    expect(compensationFor(999_999)).toBe(7_000)
    expect(compensationFor(1_000_000)).toBe(10_000)
  })

  test("a debt overdue past the rate table is refused, not guessed", () => {
    const late = invoiceState({ id: "x", number: "X", issuedOn: "2027-01-01", dueOn: "2027-01-31", amountPence: 100_000 }, [], "2027-03-01")
    expect(invoiceInterest(late, [], "2027-03-01").status).toBe("rate_unknown")
  })

  test("business to business only, and not over a contract's own remedy", () => {
    expect(interestBasis("limited_company", false)).toEqual({ applies: true })
    expect(interestBasis("sole_trader", false)).toEqual({ applies: true })
    expect(interestBasis("homeowner_occupier", false)).toEqual({ applies: false, reason: "consumer_debtor" })
    expect(interestBasis("llp", true)).toEqual({ applies: false, reason: "contract_remedy" })
    expect(interestBasis(null, false)).toEqual({ applies: false, reason: "debtor_type_missing" })
  })
})

test.describe("Construction Act tracker", () => {
  // Application 3 for INV-1003's stage, 15 Sep 2026, Scheme defaults.
  const d = paymentDates("2026-09-15")
  const app = { id: "a3", number: 3, appliedOn: "2026-09-15", amountPence: 1_200_000, basis: "Stage 3", ...d }

  test("Scheme default dates", () => {
    expect(d).toEqual({
      dueDate: "2026-09-22", finalDate: "2026-10-09", payLessDeadline: "2026-10-02",
      paymentNoticeDeadline: "2026-09-27", source: { due: "scheme", final: "scheme", payLess: "scheme" },
    })
  })
  test("contract terms override, and say so", () => {
    const c = paymentDates("2026-09-15", { dueDays: 14, finalDays: 28, payLessDays: 5 })
    expect(c.dueDate).toBe("2026-09-29")
    expect(c.finalDate).toBe("2026-10-27")
    expect(c.payLessDeadline).toBe("2026-10-22")
    expect(c.source).toEqual({ due: "contract", final: "contract", payLess: "contract" })
  })
  test("no notices at all: the application amount is the notified sum, payable", () => {
    expect(notifiedSum(app, [], AS_OF)).toEqual({
      outcome: "notified_sum_payable", notifiedSumPence: 1_200_000, from: "application", payLess: "none_received", payable: true,
    })
  })
  test("a late pay less notice does not displace it", () => {
    const r = notifiedSum(app, [{ kind: "pay_less", received: true, receivedOn: "2026-10-05", amountPence: 500_000, statesSumAndBasis: true }], AS_OF)
    expect(r).toMatchObject({ outcome: "notified_sum_payable", payLess: "received_late" })
  })
  test("an on-time pay less notice nobody has checked needs a solicitor", () => {
    const r = notifiedSum(app, [{ kind: "pay_less", received: true, receivedOn: "2026-10-01", amountPence: 500_000, statesSumAndBasis: false }], AS_OF)
    expect(r.outcome).toBe("needs_solicitor")
  })
  test("an on-time, confirmed pay less notice applies", () => {
    const r = notifiedSum(app, [{ kind: "pay_less", received: true, receivedOn: "2026-10-02", amountPence: 500_000, statesSumAndBasis: true }], AS_OF)
    expect(r).toMatchObject({ outcome: "pay_less_applies", payLessPence: 500_000 })
  })
  test("an on-time payment notice sets the notified sum", () => {
    const r = notifiedSum(app, [{ kind: "payment", received: true, receivedOn: "2026-09-25", amountPence: 900_000, statesSumAndBasis: true }], AS_OF)
    expect(r).toMatchObject({ outcome: "notified_sum_payable", notifiedSumPence: 900_000, from: "payment_notice" })
  })
  test("before the pay less deadline nothing is payable yet", () => {
    expect(notifiedSum(app, [], "2026-10-01").outcome).toBe("not_yet_due")
  })
  test("not offered for homeowner occupiers", () => {
    expect(trackerApplies("homeowner_occupier")).toBe(false)
    expect(trackerApplies("partnership")).toBe(true)
  })
})

test.describe("legal wording", () => {
  const v = (clause_id: string, text: string, saved_at: string, version_id = saved_at): CompanyClause =>
    ({ clause_id, text, version_id, saved_by_name: "Owner", saved_at })

  test("Vantro's template is used until the company saves its own; the newest version wins", () => {
    const id: ClauseId = "letter.company.demand"
    const vars = { amount: "£25,250.00", pay_by: "27 November 2026" }
    const def = renderClause(id, vars)
    expect(def.source).toBe("vantro")
    expect(def.versionId).toBeNull()
    expect(def.templateSha256).toBe(sha256(CLAUSES[id]))
    const mine = [
      v(id, "Pay {amount} by {pay_by}, please.", "2026-11-13T10:00:00Z", "old"),
      v(id, "Kindly pay {amount} by {pay_by}.", "2026-11-13T11:00:00Z", "new"),
    ]
    const r = renderClause(id, vars, mine)
    expect(r.source).toBe("company")
    expect(r.versionId).toBe("new")
    expect(r.text).toBe("Kindly pay £25,250.00 by 27 November 2026.")
    // Another clause is untouched.
    expect(renderClause("letter.individual.consequence", {}, mine).source).toBe("vantro")
  })

  test("nothing printed says DRAFT, and the default wording passes its own checks", () => {
    for (const id of Object.keys(CLAUSES) as ClauseId[]) {
      expect(CLAUSES[id]).not.toMatch(/draft/i)
      expect(clauseTextProblem(id, CLAUSES[id])).toBeNull()
    }
    expect(TEMPLATE_NOTICE).toBe("Template only. Vantro does not give legal advice. Have your solicitor check the wording before you send it.")
  })

  test("figures stay the record's: placeholders kept, none added, no typed amounts", () => {
    const id: ClauseId = "letter.company.demand"
    expect(clauseTextProblem(id, "Please pay within 14 days, by {pay_by}.")).toMatch(/Keep \{amount\}/)
    expect(clauseTextProblem(id, "Pay {amount} by {pay_by} plus {interest}.")).toMatch(/\{interest\} is not available/)
    expect(clauseTextProblem(id, "Pay £25,000 ({amount}) by {pay_by}.")).toMatch(/Do not type amounts/)
    expect(clauseTextProblem(id, "Pay {amount} by {pay_by} {")).toMatch(/Curly brackets/)
    expect(clauseTextProblem(id, "   ")).toMatch(/cannot be empty/)
    expect(clauseTextProblem(id, "x".repeat(4001) + "{amount}{pay_by}")).toMatch(/at most/)
    expect(clauseTextProblem(id, "Our terms: pay {amount} by {pay_by}.")).toBeNull()
  })

  test("the letter review hash changes when, and only when, letter wording changes", () => {
    const base = letterWordingHash([])
    expect(base).toMatch(/^[0-9a-f]{64}$/)
    // A pack clause is not letter wording.
    expect(letterWordingHash([v("pack.purpose", "Our pack for {job}, {creditor} v {debtor}.", "2026-11-13T10:00:00Z")])).toBe(base)
    // Any letter or reply clause is.
    for (const id of LETTER_CLAUSE_IDS) {
      expect(letterWordingHash([v(id, CLAUSES[id] + " ", "2026-11-13T10:00:00Z")])).not.toBe(base)
    }
    // Restoring the default text gives the original hash back.
    const id: ClauseId = "letter.individual.consequence"
    expect(letterWordingHash([
      v(id, "Changed.", "2026-11-13T10:00:00Z"),
      v(id, CLAUSES[id], "2026-11-13T11:00:00Z"),
    ])).toBe(base)
  })
  test("a missing value throws rather than printing a placeholder", () => {
    expect(() => renderClause("letter.company.demand", { amount: "£1" })).toThrow(/missing value/)
  })
  test("every clause fills cleanly when given its placeholders", () => {
    for (const id of Object.keys(CLAUSES) as ClauseId[]) {
      const vars: Record<string, string> = {}
      for (const m of CLAUSES[id].matchAll(/\{([a-z_]+)\}/g)) vars[m[1]] = "x"
      expect(renderClause(id, vars).text).not.toMatch(/\{[a-z_]+\}/)
    }
  })
})
