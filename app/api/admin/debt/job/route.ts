// app/api/admin/debt/job/route.ts
//
// PATCH { jobId, ...fields }  The debtor and contract terms on a job. Only the
// keys sent change; null clears a field. Owners only.
//
// These are not hashed on the job (they are what the contract says and may be
// corrected); a Debt Pack signs a snapshot of them when it is issued.
//
// contract_value is NUMERIC POUNDS on jobs (the retention tracker reads it);
// it arrives here as integer pence and is stored back as pounds.

import { OWNER_ROLES } from "@/lib/company-context"
import { NextResponse } from "next/server"
import { ownedId } from "@/lib/ownership"
import { isDebtorType } from "@/lib/debt/interest"
import { bad, dbError, debtCaller, filePair, isDate, isPence, jsonBody, notFound, text } from "@/lib/debt/http"
import { penceToPounds } from "@/lib/debt/rows"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const TEXT_FIELDS: Array<[key: string, column: string, max: number, label: string]> = [
  ["debtorCompanyName", "debtor_company_name", 200, "Debtor company name"],
  ["debtorCompanyNumber", "debtor_company_number", 20, "Company number"],
  ["debtorAddress", "debtor_address", 500, "Debtor address"],
  ["debtorContactName", "debtor_contact_name", 200, "Contact name"],
  ["debtorEmail", "debtor_email", 320, "Email"],
  ["debtorPhone", "debtor_phone", 50, "Phone"],
]

const DAY_FIELDS: Array<[key: string, column: string, label: string]> = [
  ["payDueDays", "pay_due_days", "Days to the due date"],
  ["payFinalDays", "pay_final_days", "Days to the final date"],
  ["payLessDays", "pay_less_days", "Pay less notice days"],
]

export async function PATCH(request: Request) {
  const c = await debtCaller(OWNER_ROLES)
  if ("error" in c) return c.error
  const { service, companyId } = c

  const body = await jsonBody(request)
  if (!body) return bad("Expected a JSON body.")
  const jobId = await ownedId(service, "jobs", body.jobId, companyId)
  if (!jobId) return notFound()

  const has = (k: string) => Object.prototype.hasOwnProperty.call(body, k) && body[k] !== undefined
  const update: Record<string, unknown> = {}

  if (has("debtorType")) {
    if (body.debtorType !== null && !isDebtorType(body.debtorType)) return bad("Debtor type is not one of the choices.")
    update.debtor_type = body.debtorType
  }
  for (const [key, column, max, label] of TEXT_FIELDS) {
    if (!has(key)) continue
    const t = text(body[key], max)
    if (!t.ok) return bad(`${label} must be text of at most ${max} characters.`)
    update[column] = t.value
  }
  if (has("contractValuePence")) {
    if (body.contractValuePence !== null && !isPence(body.contractValuePence)) {
      return bad("Contract value must be a whole number of pence.")
    }
    update.contract_value = body.contractValuePence === null ? null : penceToPounds(body.contractValuePence)
  }
  if (has("contractDate")) {
    if (body.contractDate !== null && !isDate(body.contractDate)) return bad("Contract date must be a date (YYYY-MM-DD).")
    update.contract_date = body.contractDate
  }
  if (has("contractFilePath") || has("contractFileSha256")) {
    const f = await filePair(service, companyId, body.contractFilePath, body.contractFileSha256)
    if (!f.ok) return bad(f.error)
    update.contract_file_path = f.path
    update.contract_file_sha256 = f.sha256
  }
  if (has("contractHasInterestClause")) {
    if (typeof body.contractHasInterestClause !== "boolean") return bad("contractHasInterestClause must be true or false.")
    update.contract_has_interest_clause = body.contractHasInterestClause
  }
  for (const [key, column, label] of DAY_FIELDS) {
    if (!has(key)) continue
    const v = body[key]
    if (v !== null && !(Number.isInteger(v) && v >= 0 && v <= 120)) return bad(`${label} must be a whole number from 0 to 120.`)
    update[column] = v
  }

  if (Object.keys(update).length === 0) return bad("Nothing to change.")

  const { error } = await service.from("jobs").update(update).eq("id", jobId).eq("company_id", companyId)
  if (error) return dbError(error, "Could not save the job.")
  return NextResponse.json({ ok: true })
}
