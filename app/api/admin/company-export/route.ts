// /api/admin/company-export
// "Download all records": everything a company has, as one ZIP -- spreadsheets
// of every record and every photo, receipt, document and video. Built in steps
// in the background (lib/export-job.ts). Admins only. A read as far as the
// billing gate is concerned (/api/admin/company-export is always allowed), so
// it works while a company is read-only after cancelling.
//
//   GET                  the latest download: progress, or a link once ready
//   POST                 start one (or carry on the one already running)
//   POST ?job=<id>       carry it on; the Billing page calls this while open

import { NextResponse } from "next/server"
import { getCallerContext } from "@/lib/company-context"
import { createServiceClient } from "@/lib/supabase/server"
import { advanceExport, downloadUrl, exportFileName, listExports, startExport, type ExportStatus } from "@/lib/export-job"
import { exportReadyEmail, sendBillingEmail } from "@/lib/billing-email"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 120

const STEP_MS = 60_000
const KEEP_DAYS = 7

async function caller() {
  const ctx = await getCallerContext()
  if (!ctx || !ctx.companyId) return { error: NextResponse.json({ error: "Unauthorised" }, { status: 401 }) }
  if (!["admin", "superadmin"].includes(ctx.role)) {
    return { error: NextResponse.json({ error: "Only an admin can download the company's records." }, { status: 403 }) }
  }
  return { companyId: ctx.companyId as string }
}

async function view(s: ExportStatus | null) {
  if (!s) return { export: null }
  const out: any = {
    id: s.id, state: s.state, createdAt: s.createdAt, readyAt: s.readyAt || null,
    filesDone: s.filesDone, filesTotal: s.filesTotal,
  }
  if (s.state === "ready") {
    out.url = await downloadUrl(s.companyId, s.id, exportFileName(s.companyName, s.readyAt || s.createdAt))
    out.expiresOn = new Date(new Date(s.readyAt || s.createdAt).getTime() + KEEP_DAYS * 86400000).toISOString()
  }
  return { export: out }
}

export async function GET() {
  const who = await caller()
  if ("error" in who) return who.error
  return NextResponse.json(await view((await listExports(who.companyId))[0] || null))
}

export async function POST(request: Request) {
  const who = await caller()
  if ("error" in who) return who.error
  const service = await createServiceClient()
  const jobId = new URL(request.url).searchParams.get("job")
  let s: ExportStatus | null
  if (jobId) {
    s = (await listExports(who.companyId)).find(e => e.id === jobId) || null
    if (!s) return NextResponse.json({ error: "That download is no longer there. Start a new one." }, { status: 404 })
  } else {
    const { data: company } = await service.from("companies").select("name").eq("id", who.companyId).maybeSingle()
    s = await startExport(service, who.companyId, company?.name || "Your company")
  }
  s = await advanceExport(service, who.companyId, s.id, STEP_MS, async done => {
    await sendBillingEmail(service, done.companyId, exportReadyEmail(done.companyName))
  })
  return NextResponse.json(await view(s))
}
