// app/api/admin/debt/applications/route.ts
//
// POST { jobId, appliedOn, amountPence, basis } -> { application }
//
// A valued payment application under the Construction Act. Its due date,
// final date and notice deadlines are worked out once, here, from the job's
// contract terms or the Scheme defaults (lib/debt/construction-act.ts), and
// stored with which of the two each came from.
//
// It is inserted as SUBMITTED: it records an application already made, so it
// is never the job's draft (the variations workflow owns that, and an existing
// draft is left exactly as it is). It takes the next number on the job.
//
// Refused for a homeowner occupier: the Act's payment provisions do not apply
// to a contract with a residential occupier.

import { OWNER_ROLES } from "@/lib/company-context"
import { NextResponse } from "next/server"
import { ownedId } from "@/lib/ownership"
import { paymentDates } from "@/lib/debt/construction-act"
import { bad, dbError, debtCaller, isDate, isPence, jsonBody, notFound } from "@/lib/debt/http"
import { applicationView } from "@/lib/debt/rows"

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

  if (!isDate(body.appliedOn)) return bad("Application date must be a date (YYYY-MM-DD).")
  if (!isPence(body.amountPence)) return bad("Amount must be a whole number of pence.")
  const basis = typeof body.basis === "string" ? body.basis.trim() : ""
  if (basis.length < 1 || basis.length > 4000) return bad("Say how the sum was calculated (4000 characters at most).")

  const { data: job, error: jobErr } = await service.from("jobs").select("*")
    .eq("id", jobId).eq("company_id", companyId).maybeSingle()
  if (jobErr) return dbError(jobErr, "Could not read the job.")
  if (!job) return notFound()
  if (job.debtor_type === "homeowner_occupier") {
    return bad("Payment applications under the Construction Act do not apply to a homeowner occupier.", 409)
  }

  const dates = paymentDates(body.appliedOn, {
    dueDays: job.pay_due_days, finalDays: job.pay_final_days, payLessDays: job.pay_less_days,
  })

  // Next number on the job. The variations workflow numbers under an advisory
  // lock this route cannot take, so a collision on unique(job_id, number) is
  // retried with the next number rather than prevented.
  for (let attempt = 0; attempt < 5; attempt++) {
    const { data: last, error: lastErr } = await service.from("payment_applications")
      .select("number").eq("job_id", jobId).order("number", { ascending: false }).limit(1)
    if (lastErr) return dbError(lastErr, "Could not number the application.")
    const number = Number(last?.[0]?.number || 0) + 1
    const now = new Date().toISOString()

    const { data, error } = await service.from("payment_applications").insert({
      company_id: companyId,
      job_id: jobId,
      number,
      status: "submitted",
      created_by: ctx.userId,
      submitted_at: now,
      submitted_by: ctx.userId,
      applied_on: body.appliedOn,
      amount_pence: body.amountPence,
      basis,
      due_date: dates.dueDate,
      final_date: dates.finalDate,
      pay_less_deadline: dates.payLessDeadline,
      payment_notice_deadline: dates.paymentNoticeDeadline,
      dates_source: dates.source,
    }).select("*").single()

    if (!error) return NextResponse.json({ application: applicationView(data, []) })
    if (error.code !== "23505") return dbError(error, "Could not record the application.")
  }
  return bad("Another application was being numbered at the same time. Try again.", 409)
}
