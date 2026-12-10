// lib/debt/letter-pdf.ts
//
// The letter of claim as a PDF. Like the pack, it only LAYS OUT the model:
// figures come from the DebtModel, and every sentence of the body comes from a
// letter./reply. clause in lib/legal-wording.ts, rendered here with the
// model's figures and the company's wording (its own, else Vantro's template). Laid out as correspondence
// (sender, date, addressee, subject, body, sign-off) in the manner of
// lib/retention-letter.ts.
//
// Two routes:
//   company     limited companies and LLPs: 14 days to pay.
//   individual  sole traders, partnerships and homeowner occupiers (and an
//               unrecorded type, the cautious default): the Pre-Action
//               Protocol for Debt Claims, 30 days to reply, and a Reply Form.

import { renderClause, type ClauseId, type RenderedClause } from "../legal-wording"
import { addDays, longDate } from "./dates"
import type { DebtorType } from "./interest"
import { formatPenceExact } from "./money"
import type { DebtModel } from "./model"
import { INK, Layout, MUTED, drawInterestSummary, drawInvoiceSchedule } from "./pack-pdf"

export type LetterIssue = { date: string /*YYYY-MM-DD*/; debtPackReference: string | null; verifyUrl: string | null }

export function letterRoute(type: DebtorType | null): "company" | "individual" {
  return type === "limited_company" || type === "llp" ? "company" : "individual"
}

const money = formatPenceExact
const MARGIN = 64

export async function renderLetterOfClaimPdf(model: DebtModel, issue: LetterIssue): Promise<Uint8Array> {
  const L = await Layout.create(MARGIN)
  const inp = model.input
  const route = letterRoute(inp.debtor.type)
  const clause = (id: ClauseId, vars: Record<string, string>): RenderedClause => renderClause(id, vars, inp.companyWording)

  const amount = money(model.totals.outstandingPence)
  const debtorName = inp.debtor.companyName || inp.debtor.contactName || "the debtor"
  // The clauses need a contract date; when none is recorded the gap is shown
  // rather than invented.
  const contractDate = inp.contract.date ? longDate(inp.contract.date) : "[contract date not recorded]"
  const payBy = longDate(addDays(issue.date, 14))
  const replyBy = longDate(addDays(issue.date, 30))

  // ─── Sender, date, addressee, subject ────────────────────────────────────
  L.newPage()
  L.draw(inp.creditor.name, L.x0, L.y - 15, 15, { bold: true })
  L.y -= 21
  if (inp.creditor.address) L.para(inp.creditor.address, { size: 9.5, color: MUTED, after: 0 })
  L.gap(6)
  L.para(longDate(issue.date), { size: 10, color: MUTED, after: 14 })

  const addressee = [inp.debtor.contactName, inp.debtor.companyName].filter((s): s is string => !!s)
  if (!addressee.length) addressee.push("The Accounts Department")
  addressee.forEach((s, i) => L.para(s, { size: 11, bold: i === 0, after: 0 }))
  if (inp.debtor.address) L.para(inp.debtor.address, { size: 10, after: 0 })
  L.gap(16)

  L.para(`Letter of claim: ${inp.job.name}`, { size: 12, bold: true, after: 2 })
  L.rule()
  L.gap(14)

  // ─── Body ────────────────────────────────────────────────────────────────
  const body: RenderedClause[] = []
  body.push(
    route === "company"
      ? clause("letter.company.body", { amount, debtor: debtorName, job: inp.job.name, contract_date: contractDate })
      : clause("letter.individual.body", { amount, job: inp.job.name, contract_date: contractDate }),
  )
  if (model.interest.basis.applies) {
    body.push(clause("letter.company.interest", {
      interest: money(model.interest.interestPence),
      compensation: money(model.interest.compensationPence),
      daily: money(model.interest.dailyPence),
    }))
  }
  for (const ca of model.constructionAct ?? []) {
    if (ca.result.outcome !== "notified_sum_payable") continue
    body.push(clause("letter.notified_sum", {
      notified: money(ca.result.notifiedSumPence),
      application: String(ca.application.number),
      final_date: longDate(ca.application.finalDate),
    }))
  }
  if (route === "company") {
    body.push(clause("letter.company.demand", { amount, pay_by: payBy }))
  } else {
    body.push(clause("letter.individual.protocol", { reply_by: replyBy }))
    body.push(clause("letter.individual.consequence", {}))
  }
  for (const c of body) L.clause(c, { size: 10, after: 8 })

  // ─── Payment details and the Debt Pack ───────────────────────────────────
  L.gap(4)
  if (inp.creditor.remittance) {
    L.subheading("Payment details", 10.5)
    L.para(inp.creditor.remittance, { size: 10, after: 10 })
  }
  if (issue.debtPackReference) {
    L.subheading("Debt Pack", 10.5)
    L.kv("Reference", issue.debtPackReference, { labelW: 90, size: 10, bold: true })
    if (issue.verifyUrl) L.kv("Verify at", issue.verifyUrl, { labelW: 90, size: 10 })
    L.gap(8)
  }
  // The sign-off never stands alone on a page: it takes the enclosures line
  // (or the last few lines) with it.
  if (route === "individual") {
    L.ensure(120)
    L.clause(clause("letter.individual.enclosures", {}), { size: 9.5, after: 10 })
  }

  L.ensure(80)
  L.gap(10)
  L.para("Yours faithfully", { size: 10.5, after: 28 })
  L.para(inp.creditor.name, { size: 10.5, bold: true })

  // ─── Schedule ────────────────────────────────────────────────────────────
  // The letter's margin is wider than the pack's; the schedule table scales
  // its columns to the body width.
  L.heading("Schedule of invoices and payments", { newPage: true })
  L.para(`${inp.job.name}. Figures as at ${longDate(inp.asOf)}.`, { size: 9.5, color: MUTED, after: 10 })
  drawInvoiceSchedule(L, model)
  if (model.interest.basis.applies) {
    L.gap(14)
    L.subheading("Interest and compensation (claimable)")
    drawInterestSummary(L, model)
    L.gap(6)
    L.kv("Total claimable", money(model.claimableTotalPence), { bold: true })
  }

  // ─── Reply Form (individual route) ───────────────────────────────────────
  if (route === "individual") {
    L.heading("Reply Form", { newPage: true })
    L.clause(clause("reply.intro", { creditor: inp.creditor.name, reply_by: replyBy }), { size: 10.5, after: 14 })
    L.clause(clause("reply.options", { amount }), { size: 10.5, lineGap: 2.4, after: 14 })
    // Room for reasons, then the signature block.
    L.para("Reasons or comments", { size: 9.5, color: MUTED, after: 4 })
    for (let i = 0; i < 6; i++) {
      L.ensure(24)
      L.y -= 22
      L.rule(0, MUTED, 0.5)
    }
    L.gap(30)
    L.ensure(90)
    for (const label of ["Name", "Signed", "Date"]) {
      L.draw(label, L.x0, L.y - 10, 10, { color: INK })
      L.page.drawRectangle({ x: L.x0 + 60, y: L.y - 12, width: 240, height: 0.5, color: MUTED })
      L.y -= 34
    }
  }

  return L.finish((n, of) => `Letter of claim · ${inp.job.name} · page ${n} of ${of}`)
}
