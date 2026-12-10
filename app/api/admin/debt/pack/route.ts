// app/api/admin/debt/pack/route.ts
//
// POST { jobId } -> the Debt Pack PDF (attachment), with its reference in
// X-Debt-Pack-Reference. Owners only.
//
// Issuing is a write: it registers a signed pack in audit_packs (and, when the
// job has no evidence pack yet, one of those too). See lib/debt/issue.ts. A
// pack that would carry a placeholder is refused with 409 and the reason.

import { OWNER_ROLES } from "@/lib/company-context"
import { ownedId } from "@/lib/ownership"
import { londonToday } from "@/lib/debt/dates"
import { bad, debtCaller, jsonBody, notFound, pdfResponse, slug, thrown } from "@/lib/debt/http"
import { issueDebtPack } from "@/lib/debt/issue"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 60

export async function POST(request: Request) {
  const c = await debtCaller(OWNER_ROLES)
  if ("error" in c) return c.error
  const { service, companyId, ctx } = c

  const body = await jsonBody(request)
  if (!body) return bad("Expected a JSON body.")
  const jobId = await ownedId(service, "jobs", body.jobId, companyId)
  if (!jobId) return notFound()

  try {
    const asOf = londonToday()
    const { reference, pdf, sha256 } = await issueDebtPack(service, { companyId, jobId, userId: ctx.userId, asOf })
    console.log(`[debt] pack issued ref=${reference} job=${jobId} company=${companyId} sha256=${sha256}`)
    return pdfResponse(pdf, `debt-pack-${slug(reference)}.pdf`, {
      "X-Debt-Pack-Reference": reference,
      "X-Debt-Pack-SHA256": sha256,
    })
  } catch (e) {
    return thrown(e)
  }
}
