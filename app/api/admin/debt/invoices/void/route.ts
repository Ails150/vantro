// app/api/admin/debt/invoices/void/route.ts
//
// POST { invoiceId, reason } -> { ok }
//
// Voiding is the only change an invoice can ever take, once, with a reason.
// The database refuses to void one with payments against it (409 with its
// message): void the mistake, not the money.

import { OWNER_ROLES } from "@/lib/company-context"
import { NextResponse } from "next/server"
import { ownedId } from "@/lib/ownership"
import { bad, dbError, debtCaller, jsonBody, notFound } from "@/lib/debt/http"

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

  const reason = typeof body.reason === "string" ? body.reason.trim() : ""
  if (reason.length < 1 || reason.length > 500) return bad("Give a reason for voiding (500 characters at most).")

  const { data, error } = await service.from("job_invoices")
    .update({ voided_at: new Date().toISOString(), voided_by: ctx.userId, void_reason: reason })
    .eq("id", invoiceId).eq("company_id", companyId).is("voided_at", null)
    .select("id")
  if (error) return dbError(error, "Could not void the invoice.")
  if (!data || data.length === 0) return bad("That invoice is already void.", 409)
  return NextResponse.json({ ok: true })
}
