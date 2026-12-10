// app/api/admin/debt/notices/route.ts
//
// POST { applicationId, kind, receivedOn, amountPence | null, statesSumAndBasis, filePath?, fileSha256? } -> { notice }
//
// A payment notice or pay less notice RECEIVED from the payer against one of
// the job's valued applications. Never edited or deleted; a mistake is
// corrected with a new row. statesSumAndBasis is a person's confirmation and
// is never inferred.

import { OWNER_ROLES } from "@/lib/company-context"
import { NextResponse } from "next/server"
import { ownedId } from "@/lib/ownership"
import { bad, dbError, debtCaller, filePair, isDate, isPence, jsonBody, notFound } from "@/lib/debt/http"
import { noticeView } from "@/lib/debt/rows"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST(request: Request) {
  const c = await debtCaller(OWNER_ROLES)
  if ("error" in c) return c.error
  const { service, companyId, ctx } = c

  const body = await jsonBody(request)
  if (!body) return bad("Expected a JSON body.")
  const applicationId = await ownedId(service, "payment_applications", body.applicationId, companyId)
  if (!applicationId) return notFound()

  if (body.kind !== "payment" && body.kind !== "pay_less") return bad("kind must be payment or pay_less.")
  if (!isDate(body.receivedOn)) return bad("Date received must be a date (YYYY-MM-DD).")
  const amount = body.amountPence ?? null
  if (amount !== null && !isPence(amount)) return bad("Amount must be a whole number of pence, or left empty.")
  if (typeof body.statesSumAndBasis !== "boolean") return bad("statesSumAndBasis must be true or false.")

  const { data: app, error: appErr } = await service.from("payment_applications").select("id, applied_on")
    .eq("id", applicationId).eq("company_id", companyId).maybeSingle()
  if (appErr) return dbError(appErr, "Could not read the application.")
  if (!app) return notFound()
  if (!app.applied_on) return bad("Notices are recorded against a valued application. Record the application first.", 409)

  const f = await filePair(service, companyId, body.filePath, body.fileSha256)
  if (!f.ok) return bad(f.error)

  const { data, error } = await service.from("payment_notices_received").insert({
    company_id: companyId,
    application_id: applicationId,
    kind: body.kind,
    received_on: body.receivedOn,
    amount_pence: amount,
    states_sum_and_basis: body.statesSumAndBasis,
    file_path: f.path,
    file_sha256: f.sha256,
    created_by: ctx.userId,
  }).select("*").single()

  if (error) return dbError(error, "Could not record the notice.")
  return NextResponse.json({ notice: noticeView(data) })
}
