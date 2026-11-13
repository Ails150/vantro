// app/api/admin/debt/jobs/route.ts
//
// GET  The company's live (non-archived) jobs with what is outstanding and
// overdue on each, worked out from invoices and payments as at today.

import { OWNER_ROLES } from "@/lib/company-context"
import { NextResponse } from "next/server"
import { londonToday } from "@/lib/debt/dates"
import { allRows, debtCaller, thrown } from "@/lib/debt/http"
import { invoiceState, totals } from "@/lib/debt/money"
import { debtorFromJob, debtorName, invoiceFromRow, paymentFromRow } from "@/lib/debt/rows"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET() {
  const c = await debtCaller(OWNER_ROLES)
  if ("error" in c) return c.error
  const { service, companyId } = c

  try {
    const jobs = await allRows((from, to) => service
      .from("jobs").select("*")
      .eq("company_id", companyId).is("archived_at", null)
      .order("created_at", { ascending: false }).order("id")
      .range(from, to))

    const invoices = await allRows((from, to) => service
      .from("job_invoices").select("id, job_id, number, issued_on, due_on, amount_pence, voided_at, file_sha256")
      .eq("company_id", companyId).order("id").range(from, to))
    const payments = await allRows((from, to) => service
      .from("job_invoice_payments").select("id, invoice_id, paid_on, amount_pence")
      .eq("company_id", companyId).order("id").range(from, to))

    const asOf = londonToday()
    const pays = payments.map(paymentFromRow)

    return NextResponse.json({
      jobs: jobs.map((j: any) => {
        const states = invoices
          .filter((i: any) => i.job_id === j.id)
          .map((i: any) => invoiceState(invoiceFromRow(i), pays, asOf))
        const t = totals(states)
        const debtor = debtorFromJob(j)
        return {
          id: j.id,
          name: j.name,
          address: j.address || null,
          debtorType: debtor.type,
          debtorName: debtorName(debtor),
          outstandingPence: t.outstandingPence,
          overdueCount: t.overdueCount,
        }
      }),
    })
  } catch (e) {
    return thrown(e)
  }
}
