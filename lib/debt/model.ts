// lib/debt/model.ts
//
// The Debt Pack model: every figure and every sentence of legal wording the
// pack and the letter of claim print, decided in one pure function from the
// stored rows. The PDFs only lay this out. Nothing that renders the model may
// compute a sum or write a legal sentence of its own.
//
// The model, minus presentation, is also what the pack signs (snapshot()).

import crypto from "crypto"
import { canonicalJson } from "../audit/manifest"
import { renderClause, type CompanyClause, type RenderedClause } from "../legal-wording"
import { BOE_SOURCE } from "./boe-base-rate"
import { notifiedSum, trackerApplies, type Application, type Notice, type NotifiedSum } from "./construction-act"
import { longDate } from "./dates"
import { DEBTOR_TYPES, interestBasis, invoiceInterest, type DebtorType, type InvoiceInterest } from "./interest"
import { formatPenceExact, invoiceState, totals, type DebtTotals, type Invoice, type InvoiceState, type Payment } from "./money"

export type DebtorDetails = {
  type: DebtorType | null
  companyName: string | null
  companyNumber: string | null
  address: string | null
  contactName: string | null
  email: string | null
  phone: string | null
}

export type VariationLine = {
  reference: string
  kind: "variation" | "daywork"
  description: string
  agreedPence: number | null
  status: string
  signedBy: string | null
  signedAt: string | null
}

export type AuditPackRef = {
  reference: string
  generatedAt: string
  merkleRoot: string
  evidenceCount: number
  signed: boolean
  coverage: { created: number; signedOut: number; amended: number; backfill: number; other: number }
  verifyUrl: string
  /** True when it was created for this Debt Pack because the job had none. */
  createdNow: boolean
}

export type DebtModelInput = {
  asOf: string
  creditor: { name: string; address: string | null; remittance: string | null }
  job: { id: string; name: string; address: string | null }
  debtor: DebtorDetails
  contract: { valuePence: number | null; date: string | null; fileSha256: string | null; hasOwnInterestClause: boolean }
  invoices: Array<Invoice & { fileSha256: string | null }>
  payments: Payment[]
  applications: Array<Application & { datesSource: Record<string, string> | null; notices: Array<Notice & { fileSha256: string | null }> }>
  variations: VariationLine[]
  auditPack: AuditPackRef | null
  /** The company's own clause versions (newest first); defaults fill the rest. */
  companyWording: CompanyClause[]
}

export type DebtModel = {
  input: DebtModelInput
  debtorTypeLabel: string
  invoiceStates: InvoiceState[]
  totals: DebtTotals
  interest: {
    basis: ReturnType<typeof interestBasis>
    lines: InvoiceInterest[]
    interestPence: number
    compensationPence: number
    /** Daily accrual on what is outstanding today, for the letter. */
    dailyPence: number
    rateUnknown: boolean
    source: string
  }
  constructionAct: null | Array<{ application: DebtModelInput["applications"][number]; result: NotifiedSum; wording: RenderedClause[] }>
  wording: RenderedClause[]
  /** Any clause printed in the company's own words rather than Vantro's template. */
  usesCompanyWording: boolean
  claimableTotalPence: number
}

const money = formatPenceExact

export function buildDebtModel(input: DebtModelInput): DebtModel {
  const { asOf } = input
  const cw = input.companyWording
  const states = input.invoices.map(i => invoiceState(i, input.payments, asOf))
  const t = totals(states)

  const basis = interestBasis(input.debtor.type, input.contract.hasOwnInterestClause)
  const lines = basis.applies ? states.map(s => invoiceInterest(s, input.payments, asOf)) : []
  const claimable = lines.filter((l): l is Extract<InvoiceInterest, { status: "claimable" }> => l.status === "claimable")
  const interestPence = claimable.reduce((a, l) => a + l.interestPence, 0)
  const compensationPence = claimable.reduce((a, l) => a + l.compensationPence, 0)
  // Still accruing: only invoices with something outstanding today.
  const dailyPence = Math.round(
    claimable.filter(l => states.find(s => s.id === l.invoiceId)!.outstandingPence > 0)
      .reduce((a, l) => a + (states.find(s => s.id === l.invoiceId)!.outstandingPence * l.rate) / (100 * 365), 0),
  )

  const wording: RenderedClause[] = []
  const debtorName = input.debtor.companyName || input.debtor.contactName || "the debtor"
  wording.push(renderClause("pack.purpose", { creditor: input.creditor.name, debtor: debtorName, job: input.job.name }, cw))
  if (basis.applies) {
    const ref = claimable[0]?.referenceDate
    if (ref) wording.push(renderClause("pack.interest.basis", { reference_date: longDate(ref) }, cw))
    if (claimable.some(l => !l.dueAgreed)) wording.push(renderClause("pack.interest.default_due", {}, cw))
  } else if (basis.reason === "consumer_debtor") {
    wording.push(renderClause("pack.interest.not_consumer", {}, cw))
  } else if (basis.reason === "contract_remedy") {
    wording.push(renderClause("pack.interest.not_contract_remedy", {}, cw))
  }

  let constructionAct: DebtModel["constructionAct"] = null
  if (trackerApplies(input.debtor.type)) {
    constructionAct = input.applications.map(application => {
      const result = notifiedSum(application, application.notices, asOf)
      const w: RenderedClause[] = []
      const pl = application.notices.find(n => n.kind === "pay_less" && n.received)
      if (result.from === "application" && result.outcome !== "not_yet_due") {
        w.push(renderClause("pack.notified_sum.from_application", {
          deadline: longDate(application.paymentNoticeDeadline), applied_on: longDate(application.appliedOn),
        }, cw))
      }
      if (result.outcome === "notified_sum_payable") {
        if (result.payLess === "received_late" && pl?.receivedOn) {
          w.push(renderClause("pack.notified_sum.payable_late_pay_less", {
            received_on: longDate(pl.receivedOn), deadline: longDate(application.payLessDeadline), amount: money(result.notifiedSumPence),
          }, cw))
        } else {
          w.push(renderClause("pack.notified_sum.payable", {
            deadline: longDate(application.payLessDeadline), amount: money(result.notifiedSumPence), final_date: longDate(application.finalDate),
          }, cw))
        }
      } else if (result.outcome === "needs_solicitor" && pl?.receivedOn) {
        w.push(renderClause("pack.notified_sum.needs_solicitor", {
          received_on: longDate(pl.receivedOn), deadline: longDate(application.payLessDeadline),
        }, cw))
      }
      return { application, result, wording: w }
    })
  }

  const all = [...wording, ...(constructionAct || []).flatMap(c => c.wording)]
  return {
    input,
    debtorTypeLabel: input.debtor.type ? DEBTOR_TYPES[input.debtor.type] : "Not recorded",
    invoiceStates: states,
    totals: t,
    interest: {
      basis, lines, interestPence, compensationPence, dailyPence,
      rateUnknown: lines.some(l => l.status === "rate_unknown"),
      source: BOE_SOURCE,
    },
    constructionAct,
    wording,
    usesCompanyWording: all.some(w => w.source === "company"),
    claimableTotalPence: t.outstandingPence + interestPence + compensationPence,
  }
}

/**
 * What the pack signs: every figure and every fact the pack states, with no
 * presentation. Canonical JSON, so the same facts always hash the same.
 */
export function snapshot(model: DebtModel) {
  const i = model.input
  return {
    v: 2,
    asOf: i.asOf,
    creditor: i.creditor,
    job: i.job,
    debtor: i.debtor,
    contract: i.contract,
    invoices: model.invoiceStates.map(s => ({
      id: s.id, number: s.number, issuedOn: s.issuedOn, dueOn: s.dueOn, effectiveDueOn: s.effectiveDueOn,
      amountPence: s.amountPence, paidPence: s.paidPence, outstandingPence: s.outstandingPence,
      voided: !!s.voided, fileSha256: i.invoices.find(x => x.id === s.id)?.fileSha256 ?? null,
      payments: s.payments.map(p => ({ id: p.id, paidOn: p.paidOn, amountPence: p.amountPence })),
    })),
    totals: model.totals,
    interest: {
      basis: model.interest.basis,
      lines: model.interest.lines,
      interestPence: model.interest.interestPence,
      compensationPence: model.interest.compensationPence,
    },
    constructionAct: model.constructionAct?.map(c => ({
      applicationId: c.application.id, number: c.application.number, appliedOn: c.application.appliedOn,
      amountPence: c.application.amountPence, basis: c.application.basis,
      dueDate: c.application.dueDate, finalDate: c.application.finalDate,
      payLessDeadline: c.application.payLessDeadline, paymentNoticeDeadline: c.application.paymentNoticeDeadline,
      datesSource: c.application.datesSource,
      notices: c.application.notices, result: c.result,
    })) ?? null,
    variations: i.variations,
    auditPack: i.auditPack ? { reference: i.auditPack.reference, merkleRoot: i.auditPack.merkleRoot } : null,
    wording: [...model.wording, ...(model.constructionAct || []).flatMap(c => c.wording)]
      .map(w => ({ id: w.id, source: w.source, versionId: w.versionId, templateSha256: w.templateSha256 })),
    claimableTotalPence: model.claimableTotalPence,
  }
}

export function snapshotSha256(model: DebtModel): string {
  return crypto.createHash("sha256").update(canonicalJson(snapshot(model)), "utf8").digest("hex")
}
