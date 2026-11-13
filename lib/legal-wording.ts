// lib/legal-wording.ts
//
// Every sentence Vantro prints that has legal meaning lives here, and nowhere
// else. A clause is DRAFT until a solicitor has approved its EXACT current text:
// the approval stores the SHA-256 of the text it approved, so changing a single
// word puts the clause back to DRAFT automatically.
//
// Approvals live in public.legal_wording_approvals (platform level, not per
// company). Nothing is approved on day one, so everything prints as DRAFT.
//
// Placeholders are {name}. The hash is over the TEMPLATE, not the filled-in
// text: a solicitor approves the wording, not each letter's figures.
//
// The Pre-Action Protocol for Debt Claims annexes an official Information
// Sheet, Reply Form and Financial Statement. They are NOT reproduced here. The
// reply form below is Vantro's own draft, and the individual letter says the
// protocol's forms are enclosed; a solicitor approving the letter should swap
// in the official forms.

import crypto from "crypto"

export const CLAUSES = {
  // --- Debt Pack ------------------------------------------------------------
  "pack.purpose":
    "This pack sets out the sums {creditor} says are due from {debtor} under the contract for {job}, with the invoices, payments and notices relied on. Figures for interest and compensation are shown as claimable: whether they are owed is a matter for the parties and, if it comes to it, the court.",
  "pack.notified_sum.payable":
    "No pay less notice was received by {deadline}, the latest date for one under the contract or the Scheme for Construction Contracts. The notified sum of {amount} is therefore payable by the final date for payment, {final_date}, under section 111 of the Housing Grants, Construction and Regeneration Act 1996.",
  "pack.notified_sum.payable_late_pay_less":
    "A pay less notice was received on {received_on}, after the deadline of {deadline}. A late pay less notice does not reduce the notified sum. The notified sum of {amount} is therefore payable under section 111 of the Housing Grants, Construction and Regeneration Act 1996.",
  "pack.notified_sum.from_application":
    "No payment notice was received from the payer by {deadline}. The payee's application of {applied_on} is relied on as the notice of the sum due, under section 110B of the Act.",
  "pack.notified_sum.needs_solicitor":
    "A pay less notice was received on {received_on}, by the deadline of {deadline}. Whether it is valid depends on whether it states the sum considered due and how that sum was calculated. That has not been confirmed, and should be reviewed by a solicitor before the notified sum is relied on.",
  "pack.interest.basis":
    "Interest is claimable under the Late Payment of Commercial Debts (Interest) Act 1998 at 8% above the Bank of England base rate in force on the reference date ({reference_date}), simple and daily, from the day after the due date. Fixed compensation is claimable under section 5A of the Act for each invoice.",
  "pack.interest.default_due":
    "Where no due date was agreed (shown as not agreed in the schedule), the invoice is treated as due 30 days after its date under section 4 of the Act.",
  "pack.interest.not_consumer":
    "The debtor is a homeowner occupier. The Late Payment of Commercial Debts (Interest) Act 1998 applies only between businesses, so no statutory interest or compensation is shown.",
  "pack.interest.not_contract_remedy":
    "The contract provides its own remedy for late payment, so statutory interest under the Late Payment of Commercial Debts (Interest) Act 1998 is not shown. Any contractual interest should be calculated under the contract.",

  // --- Letter of claim: companies and LLPs (14 days) -------------------------
  "letter.company.body":
    "We write about the sum of {amount} due to us from {debtor} for work carried out at {job} under our contract dated {contract_date}. The invoices, payments and amount outstanding are set out in the enclosed schedule. Despite the due dates passing, the sum remains unpaid.",
  "letter.company.interest":
    "In addition, we may claim statutory interest and fixed compensation under the Late Payment of Commercial Debts (Interest) Act 1998. As at the date of this letter these amount to {interest} in interest and {compensation} in compensation, as set out in the enclosed schedule. Interest continues to accrue at {daily} a day.",
  "letter.company.demand":
    "Please pay the outstanding sum of {amount} within 14 days of the date of this letter, by {pay_by}, to the account below, or contact us within that time if you dispute any part of the sum, giving your reasons. If we receive neither payment nor a response, we may issue court proceedings without further notice, and will ask the court to order you to pay our costs.",
  "letter.notified_sum":
    "The sum of {notified} is the notified sum for payment application {application}. No valid pay less notice was received by the deadline, and that sum fell due for payment on {final_date} under section 111 of the Housing Grants, Construction and Regeneration Act 1996.",

  // --- Letter of claim: sole traders, partnerships, homeowners (30 days) ------
  "letter.individual.body":
    "We write about the sum of {amount} we say you owe for work carried out at {job} under our agreement dated {contract_date}. The invoices, payments and amount outstanding are set out in the enclosed schedule.",
  "letter.individual.protocol":
    "This letter is sent under the Pre-Action Protocol for Debt Claims. Please read the enclosed Information Sheet, then complete and return the Reply Form within 30 days of the date of this letter, by {reply_by}. If you need more time, or wish to dispute the debt, please say so on the Reply Form. If you are unable to pay in full, the Financial Statement will help you set out what you can afford. You may wish to get free independent advice, for example from Citizens Advice or StepChange Debt Charity.",
  "letter.individual.consequence":
    "If you do not reply within 30 days, we may start court proceedings against you without further notice, which could lead to a county court judgment and to you having to pay our costs.",
  "letter.individual.enclosures":
    "Enclosed: schedule of invoices and payments; Information Sheet, Reply Form and Financial Statement in the forms annexed to the Pre-Action Protocol for Debt Claims.",

  // --- Reply form (Vantro's own draft; see the header note) -------------------
  "reply.intro":
    "Please complete this form and return it to {creditor} by {reply_by}. Tick the boxes that apply.",
  "reply.options":
    "[ ] I agree I owe the full amount of {amount}.\n[ ] I agree I owe part of the amount. The amount I agree is: £________\n[ ] I do not agree I owe the amount, for the reasons below.\n[ ] I need more time to respond. I am getting advice from: ____________________\n[ ] I would like copies of the documents the claim is based on.\n[ ] I wish to pay by instalments of £________ every ________, starting __________.",
}

export type ClauseId = keyof typeof CLAUSES

export type Approval = {
  clause_id: string
  text_sha256: string
  solicitor_name: string
  firm: string
  sra_number: string | null
  approved_at: string
}

export function clauseHash(id: ClauseId): string {
  return crypto.createHash("sha256").update(CLAUSES[id], "utf8").digest("hex")
}

export type RenderedClause = {
  id: ClauseId
  text: string
  draft: boolean
  approval: Approval | null
}

/** Fill a clause. Any {placeholder} left unfilled throws: a letter with "{amount}" in it must never go out. */
export function renderClause(id: ClauseId, vars: Record<string, string>, approvals: Approval[] = []): RenderedClause {
  const text = CLAUSES[id].replace(/\{([a-z_]+)\}/g, (_m, k: string) => {
    if (!(k in vars)) throw new Error(`clause ${id}: missing value for {${k}}`)
    return vars[k]
  })
  const hash = clauseHash(id)
  const approval = approvals.find(a => a.clause_id === id && a.text_sha256 === hash) || null
  return { id, text, draft: !approval, approval }
}

export const DRAFT_BANNER = "DRAFT: legal wording not yet approved by a solicitor"
