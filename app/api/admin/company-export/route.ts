// GET /api/admin/company-export
// Everything a company recorded, as one ZIP of spreadsheets (CSV): timesheets,
// payroll weeks and exports, pay bonuses, expenses, leave, workers, jobs, the
// site diary, QA, defects, variations, incidents. Admins only.
//
// Works whatever the subscription state -- a read, so the billing gate never
// refuses it -- because a cancelled company is told to come here before its
// records are deleted (lib/access.ts, 30 days). Photos and videos are linked
// by address in the files rather than copied in; the Audit Pack is the place
// for the evidence itself.

import { NextResponse } from "next/server"
import { getCallerContext } from "@/lib/company-context"
import { createServiceClient } from "@/lib/supabase/server"
import { checkRateLimit } from "@/lib/rate-limit"
import { toCsv, zip } from "@/lib/zip"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 60

/** file name, table, columns. "*" where the whole row is the company's own record. */
const SHEETS: Array<[string, string, string]> = [
  ["timesheets.csv", "signins", "*"],
  ["payroll-weeks.csv", "payroll_runs", "*"],
  ["payroll-exports.csv", "payroll_exports", "*"],
  ["pay-bonuses.csv", "pay_bonuses", "*"],
  ["expenses.csv", "expenses", "*"],
  ["leave.csv", "time_off_entries", "*"],
  ["leave-allowances.csv", "leave_allowances", "*"],
  ["workers.csv", "users", "id, name, email, role, is_active, created_at"],
  ["subcontractors.csv", "subcontractors", "*"],
  ["sites.csv", "sites", "*"],
  ["jobs.csv", "jobs", "*"],
  ["diary.csv", "diary_entries", "*"],
  ["qa-checks.csv", "qa_submissions", "*"],
  ["defects.csv", "defects", "*"],
  ["variations.csv", "variations", "*"],
  ["incidents.csv", "incidents", "*"],
  ["toolbox-talks.csv", "toolbox_talks", "*"],
]

/** Never exported, whichever table they turn up in. */
const SECRET = /(hash|token|secret|password|^pin$|pin_)/i

async function allRows(service: any, table: string, cols: string, companyId: string) {
  const out: any[] = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await service.from(table).select(cols).eq("company_id", companyId).range(from, from + 999)
    if (error) throw new Error(error.message)
    out.push(...(data || []))
    if (!data || data.length < 1000) break
  }
  return out.map(r => Object.fromEntries(Object.entries(r).filter(([k]) => !SECRET.test(k))))
}

export async function GET() {
  const ctx = await getCallerContext()
  if (!ctx || !ctx.companyId) return NextResponse.json({ error: "Unauthorised" }, { status: 401 })
  if (!["admin", "superadmin"].includes(ctx.role)) {
    return NextResponse.json({ error: "Only an admin can download the company's records." }, { status: 403 })
  }
  if (!(await checkRateLimit(`company-export:${ctx.companyId}`, 10, 3600))) {
    return NextResponse.json({ error: "That download was made a lot in the last hour. Try again in an hour." }, { status: 429 })
  }

  const service = await createServiceClient()
  const { data: company } = await service.from("companies").select("name").eq("id", ctx.companyId).maybeSingle()
  const files: Array<{ name: string; data: string }> = []
  const notes: string[] = []
  for (const [name, table, cols] of SHEETS) {
    try {
      const rows = await allRows(service, table, cols, ctx.companyId)
      files.push({ name, data: toCsv(rows) })
      notes.push(`${name}: ${rows.length} rows`)
    } catch (e: any) {
      console.error(`[company-export] ${table} failed:`, e?.message)
      notes.push(`${name}: could not be read this time (${table}). Download again; nothing has been changed.`)
    }
  }
  const now = new Date()
  files.unshift({
    name: "README.txt",
    data: [
      `Records for ${company?.name || "your company"}, downloaded from Vantro on ${now.toUTCString()}.`,
      "",
      "Each .csv file opens in Excel, Numbers or Google Sheets. Times are UTC.",
      "Photos and videos are listed by their web address in the files.",
      "Audit Packs are downloaded separately, from each job's Audit tab.",
      "",
      ...notes,
      "",
    ].join("\r\n"),
  })
  const body = zip(files, now)
  const slug = (company?.name || "company").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").toLowerCase()
  return new NextResponse(new Uint8Array(body), {
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="vantro-${slug}-${now.toISOString().slice(0, 10)}.zip"`,
      "Cache-Control": "no-store",
    },
  })
}
