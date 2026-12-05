// lib/legal-wording.ts
//
// Vantro's DEFAULT wording for every sentence with legal meaning in the Debt
// Pack and the letter of claim. It is a template, not legal advice: no
// solicitor approves Vantro's wording, each customer's own solicitor decides.
//
// A company may replace any clause with its own text (company_legal_wording,
// append-only: every version is kept with who saved it and when). The pack and
// the letter print the company's latest version where one exists, otherwise
// the default below. Nothing printed says DRAFT.
//
// Figures stay calculated and locked. A company's text must keep every
// {placeholder} the default has (amounts, interest, dates are filled in from
// the record, never typed) and may not add any other, nor type a £ amount.
//
// Before a company's first letter of claim, and again whenever its letter
// wording changes, an owner ticks "I have reviewed this wording". The review
// stores the SHA-256 of the exact letter wording reviewed (letterWordingHash).
//
// The Pre-Action Protocol for Debt Claims annexes an official Information
// Sheet, Reply Form and Financial Statement. They are NOT reproduced here; the
// reply form below is Vantro's own template.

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

  // --- Reply form (Vantro's own template; see the header note) ----------------
  "reply.intro":
    "Please complete this form and return it to {creditor} by {reply_by}. Tick the boxes that apply.",
  "reply.options":
    "[ ] I agree I owe the full amount of {amount}.\n[ ] I agree I owe part of the amount. The amount I agree is: £________\n[ ] I do not agree I owe the amount, for the reasons below.\n[ ] I need more time to respond. I am getting advice from: ____________________\n[ ] I would like copies of the documents the claim is based on.\n[ ] I wish to pay by instalments of £________ every ________, starting __________.",
}

export type ClauseId = keyof typeof CLAUSES
export const CLAUSE_IDS = Object.keys(CLAUSES) as ClauseId[]
export function isClauseId(v: unknown): v is ClauseId {
  return typeof v === "string" && Object.prototype.hasOwnProperty.call(CLAUSES, v)
}

/** Clauses that can appear in a letter of claim (either route) or its reply form. */
export const LETTER_CLAUSE_IDS = CLAUSE_IDS.filter(id => id.startsWith("letter.") || id.startsWith("reply."))

export { REVIEW_STATEMENT, TEMPLATE_NOTICE } from "./legal-notice"

/** A company's saved version of one clause (the latest per clause is the one used). */
export type CompanyClause = {
  clause_id: string
  text: string
  version_id: string
  saved_by_name: string | null
  saved_at: string
}

export function sha256(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex")
}

export function placeholders(text: string): string[] {
  return [...new Set([...text.matchAll(/\{([a-z_]+)\}/g)].map(m => m[1]))].sort()
}

/** The text a company prints for a clause: its own latest version, else Vantro's default. */
export function effectiveClause(id: ClauseId, company: CompanyClause[] = []): { text: string; source: "vantro" | "company"; version: CompanyClause | null } {
  // Callers pass versions newest first; be safe and pick the newest anyway.
  const mine = company.filter(c => c.clause_id === id).sort((a, b) => (a.saved_at < b.saved_at ? 1 : -1))[0]
  return mine ? { text: mine.text, source: "company", version: mine } : { text: CLAUSES[id], source: "vantro", version: null }
}

export type RenderedClause = {
  id: ClauseId
  text: string
  source: "vantro" | "company"
  /** company_legal_wording.id of the version printed, or null for the default. */
  versionId: string | null
  /** SHA-256 of the template text printed (before figures were filled in). */
  templateSha256: string
}

/** Fill a clause. Any {placeholder} left unfilled throws: a letter with "{amount}" in it must never go out. */
export function renderClause(id: ClauseId, vars: Record<string, string>, company: CompanyClause[] = []): RenderedClause {
  const eff = effectiveClause(id, company)
  const text = eff.text.replace(/\{([a-z_]+)\}/g, (_m, k: string) => {
    if (!(k in vars)) throw new Error(`clause ${id}: missing value for {${k}}`)
    return vars[k]
  })
  return { id, text, source: eff.source, versionId: eff.version?.version_id ?? null, templateSha256: sha256(eff.text) }
}

export const MAX_CLAUSE_LENGTH = 4000

/**
 * Check a company's proposed text for a clause. Returns the problem in plain
 * words, or null when it can be saved. The figures stay the record's: every
 * placeholder of the default must stay, no new one may appear, and no £ amount
 * may be typed in.
 */
export function clauseTextProblem(id: ClauseId, text: unknown): string | null {
  if (typeof text !== "string") return "The wording must be text."
  const t = text.split(String.fromCharCode(13)).join("")
  if (!t.trim()) return "The wording cannot be empty. Use Restore default to go back to Vantro's template."
  if (t.length > MAX_CLAUSE_LENGTH) return `The wording must be at most ${MAX_CLAUSE_LENGTH} characters.`
  const want = placeholders(CLAUSES[id])
  const got = placeholders(t)
  const missing = want.filter(p => !got.includes(p))
  const extra = got.filter(p => !want.includes(p))
  if (missing.length) return `Keep ${missing.map(p => "{" + p + "}").join(", ")}: figures and dates are filled in from the record.`
  if (extra.length) return `${extra.map(p => "{" + p + "}").join(", ")} is not available in this clause. Available: ${want.length ? want.map(p => "{" + p + "}").join(", ") : "none"}.`
  if (/[{}]/.test(t.replace(/\{[a-z_]+\}/g, ""))) return "Curly brackets are only for the placeholders listed."
  if (/£\s*\d/.test(t)) return "Do not type amounts. Use the placeholders, so the figures come from the record."
  return null
}

/**
 * The hash a letter review is tied to: every letter and reply-form clause as
 * this company would print it today. Any change to any of them changes it, so
 * the owner is asked to review again.
 */
export function letterWordingHash(company: CompanyClause[] = []): string {
  const canon = LETTER_CLAUSE_IDS.map(id => [id, effectiveClause(id, company).text])
  return sha256(JSON.stringify(canon))
}
