// app/api/admin/debt/company/route.ts
//
// PATCH { remittanceDetails }  Where the letter of claim tells a debtor to pay.
// Company-wide. Owners only.

import { OWNER_ROLES } from "@/lib/company-context"
import { NextResponse } from "next/server"
import { bad, dbError, debtCaller, jsonBody, text } from "@/lib/debt/http"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function PATCH(request: Request) {
  const c = await debtCaller(OWNER_ROLES)
  if ("error" in c) return c.error
  const { service, companyId } = c

  const body = await jsonBody(request)
  if (!body || !("remittanceDetails" in body)) return bad("remittanceDetails is required.")
  const t = text(body.remittanceDetails, 1000)
  if (!t.ok) return bad("Payment details must be text of at most 1000 characters.")

  const { error } = await service.from("companies").update({ remittance_details: t.value }).eq("id", companyId)
  if (error) return dbError(error, "Could not save the payment details.")
  return NextResponse.json({ ok: true })
}
