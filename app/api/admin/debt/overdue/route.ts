// app/api/admin/debt/overdue/route.ts
//
// GET  Every overdue invoice across the company, most overdue first, and the
// one-line summary the TODAY screen prints ("3 invoices overdue, £12,400,
// oldest 47 days"). Worked out from invoices and payments as at today, London.

import { OWNER_ROLES } from "@/lib/company-context"
import { NextResponse } from "next/server"
import { londonToday } from "@/lib/debt/dates"
import { allRows, debtCaller, thrown } from "@/lib/debt/http"
import { invoiceState, overdueSentence, totals } from "@/lib/debt/money"
import { debtorFromJob, debtorName, invoiceFromRow, paymentFromRow } from "@/lib/debt/rows"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET() {
  const c = await debtCaller(OWNER_ROLES)
  if ("error" in c) return c.error
  const { service, companyId } = c

  try {
    const invoices = await allRows((from, to) => service
      .from("job_invoices").select("id, job_id, number, issued_on, due_on, amount_pence, voided_at, file_sha256")
      .eq("company_id", companyId).is("voided_at", null).order("id").range(from, to))
    const payments = await allRows((from, to) => service
      .from("job_invoice_payments").select("id, invoice_id, paid_on, amount_pence")
      .eq("company_id", companyId).order("id").range(from, to))

    const asOf = londonToday()
    const pays = payments.map(paymentFromRow)
    const states = invoices.map((i: any) => ({ jobId: i.job_id as string, state: invoiceState(invoiceFromRow(i), pays, asOf) }))
    const overdue = states.filter(s => s.state.daysOverdue > 0)
    const t = totals(states.map(s => s.state))

    const jobIds = [...new Set(overdue.map(o => o.jobId))]
    const jobs = new Map<string, any>()
    if (jobIds.length) {
      const { data, error: jobErr } = await service
        .from("jobs").select("*").eq("company_id", companyId).in("id", jobIds)
      if (jobErr) throw new Error(jobErr.message)
      for (const j of data || []) jobs.set(j.id, j)
    }

    return NextResponse.json({
      sentence: overdueSentence(t),
      totals: t,
      invoices: overdue
        .sort((a, b) => b.state.daysOverdue - a.state.daysOverdue || b.state.outstandingPence - a.state.outstandingPence)
        .map(({ jobId, state }) => {
          const j = jobs.get(jobId)
          return {
            invoiceId: state.id,
            number: state.number,
            jobId,
            jobName: j?.name ?? null,
            debtorName: j ? debtorName(debtorFromJob(j)) : null,
            dueOn: state.effectiveDueOn,
            dueAgreed: state.dueAgreed,
            daysOverdue: state.daysOverdue,
            outstandingPence: state.outstandingPence,
          }
        }),
    })
  } catch (e) {
    return thrown(e)
  }
}
