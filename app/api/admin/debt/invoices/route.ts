// app/api/admin/debt/invoices/route.ts
//
// POST { jobId, number, issuedOn, dueOn | null, amountPence, filePath?, fileSha256? } -> { invoice }
//
// An invoice is evidence: hashed on insert by the database and never edited.
// A mistake is voided (POST /api/admin/debt/invoices/void) and reissued.

import { OWNER_ROLES } from "@/lib/company-context"
import { NextResponse } from "next/server"
import { ownedId } from "@/lib/ownership"
import { bad, dbError, debtCaller, filePair, isDate, isPence, jsonBody, notFound } from "@/lib/debt/http"
import { invoiceView } from "@/lib/debt/rows"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST(request: Request) {
  const c = await debtCaller(OWNER_ROLES)
  if ("error" in c) return c.error
  const { service, companyId, ctx } = c

  const body = await jsonBody(request)
  if (!body) return bad("Expected a JSON body.")
  const jobId = await ownedId(service, "jobs", body.jobId, companyId)
  if (!jobId) return notFound()

  const number = typeof body.number === "string" ? body.number.trim() : ""
  if (number.length < 1 || number.length > 60) return bad("Invoice number is required (60 characters at most).")
  if (!isDate(body.issuedOn)) return bad("Invoice date must be a date (YYYY-MM-DD).")
  const dueOn = body.dueOn ?? null
  if (dueOn !== null && !isDate(dueOn)) return bad("Due date must be a date (YYYY-MM-DD), or left empty.")
  if (dueOn !== null && dueOn < body.issuedOn) return bad("The due date cannot be before the invoice date.")
  if (!isPence(body.amountPence, { min: 1 })) return bad("Amount must be a whole number of pence, more than zero.")

  const f = await filePair(service, companyId, body.filePath, body.fileSha256)
  if (!f.ok) return bad(f.error)

  const { data, error } = await service.from("job_invoices").insert({
    company_id: companyId,
    job_id: jobId,
    number,
    issued_on: body.issuedOn,
    due_on: dueOn,
    amount_pence: body.amountPence,
    file_path: f.path,
    file_sha256: f.sha256,
    created_by: ctx.userId,
  }).select("*").single()

  if (error) {
    if (error.code === "23505") return bad(`An invoice numbered ${number} is already recorded.`, 409)
    return dbError(error, "Could not record the invoice.")
  }
  return NextResponse.json({ invoice: invoiceView(data, []) })
}
