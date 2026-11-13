// app/api/admin/debt/payments/route.ts
//
// POST { invoiceId, paidOn, amountPence } -> { payment }
//
// A payment received against an invoice. Never edited or deleted; a mistake
// is corrected with a new row. The database refuses a payment on a void
// invoice or one that would take the total paid past the invoice (409).

import { OWNER_ROLES } from "@/lib/company-context"
import { NextResponse } from "next/server"
import { ownedId } from "@/lib/ownership"
import { londonToday } from "@/lib/debt/dates"
import { bad, dbError, debtCaller, isDate, isPence, jsonBody, notFound } from "@/lib/debt/http"
import { paymentView } from "@/lib/debt/rows"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST(request: Request) {
  const c = await debtCaller(OWNER_ROLES)
  if ("error" in c) return c.error
  const { service, companyId, ctx } = c

  const body = await jsonBody(request)
  if (!body) return bad("Expected a JSON body.")
  const invoiceId = await ownedId(service, "job_invoices", body.invoiceId, companyId)
  if (!invoiceId) return notFound()

  if (!isDate(body.paidOn)) return bad("Payment date must be a date (YYYY-MM-DD).")
  if (body.paidOn > londonToday()) return bad("A payment date cannot be in the future.")
  if (!isPence(body.amountPence, { min: 1 })) return bad("Amount must be a whole number of pence, more than zero.")

  const { data, error } = await service.from("job_invoice_payments").insert({
    company_id: companyId,
    invoice_id: invoiceId,
    paid_on: body.paidOn,
    amount_pence: body.amountPence,
    created_by: ctx.userId,
  }).select("*").single()

  if (error) return dbError(error, "Could not record the payment.")
  return NextResponse.json({ payment: paymentView(data) })
}
