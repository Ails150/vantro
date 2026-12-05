// app/api/admin/debt/route.ts
//
// GET ?jobId=  Everything the Debt tab shows for one job: the debtor and
// contract terms, invoices with their payments, valued payment applications
// with the notices received, the model's figures as at today (London), and the
// Debt Packs already issued.
//
// Read only. The model is built WITHOUT creating an audit pack; only issuing a
// Debt Pack (POST /api/admin/debt/pack) does that.

import { OWNER_ROLES } from "@/lib/company-context"
import { NextResponse } from "next/server"
import { ownedId } from "@/lib/ownership"
import { trackerApplies } from "@/lib/debt/construction-act"
import { londonToday } from "@/lib/debt/dates"
import { debtCaller, notFound, thrown } from "@/lib/debt/http"
import { currentLetterReview, loadDebtInput } from "@/lib/debt/load"
import { letterWordingHash } from "@/lib/legal-wording"
import { buildDebtModel } from "@/lib/debt/model"
import { applicationView, clientPrefill, invoiceView, jobView } from "@/lib/debt/rows"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(request: Request) {
  const c = await debtCaller(OWNER_ROLES)
  if ("error" in c) return c.error
  const { service, companyId } = c

  const jobId = await ownedId(service, "jobs", new URL(request.url).searchParams.get("jobId"), companyId)
  if (!jobId) return notFound()

  try {
    const loaded = await loadDebtInput(service, companyId, jobId, londonToday())
    if (!loaded) return notFound()
    const { input, rows } = loaded
    const model = buildDebtModel(input)
    const letterHash = letterWordingHash(input.companyWording)
    const letterReview = await currentLetterReview(service, companyId, letterHash)

    return NextResponse.json({
      job: jobView(rows.job),
      clientPrefill: clientPrefill(rows.job, rows.client),
      invoices: rows.invoices.map(i => invoiceView(i, rows.payments)),
      applications: rows.applications.map(a => applicationView(a, rows.notices)),
      trackerApplies: trackerApplies(input.debtor.type),
      model: {
        totals: model.totals,
        invoiceStates: model.invoiceStates,
        interest: {
          basis: model.interest.basis,
          lines: model.interest.lines,
          interestPence: model.interest.interestPence,
          compensationPence: model.interest.compensationPence,
          rateUnknown: model.interest.rateUnknown,
        },
        constructionAct: model.constructionAct
          ? model.constructionAct.map(x => ({ applicationId: x.application.id, result: x.result }))
          : null,
        usesCompanyWording: model.usesCompanyWording,
        claimableTotalPence: model.claimableTotalPence,
      },
      letterWording: { wordingSha256: letterHash, reviewed: letterReview ? { byName: letterReview.reviewed_by_name, at: letterReview.reviewed_at } : null },
      packs: rows.debtPacks.map(p => ({
        reference: p.reference,
        generatedAt: p.generated_at,
        documentSha256: p.document_sha256 ?? null,
      })),
    })
  } catch (e) {
    return thrown(e)
  }
}
