// app/api/cron/export-worker/route.ts
// Every two minutes: carries on any "Download all records" still being built
// (lib/export-job.ts), so an admin can close the page and get an email when it
// is ready. Also removes finished downloads after 7 days; each can be large.

import { NextResponse } from "next/server"
import { createServiceClient } from "@/lib/supabase/server"
import { authoriseCron } from "@/lib/cron-auth"
import { listPrefix } from "@/lib/r2-purge"
import { advanceExport, loadExport, removeExport } from "@/lib/export-job"
import { exportReadyEmail, sendBillingEmail } from "@/lib/billing-email"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 300

const KEEP_MS = 7 * 86_400_000

export async function GET(request: Request) {
  if (!authoriseCron(request).ok) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  const service = await createServiceClient()
  const started = Date.now()
  const report: any[] = []
  for (const key of (await listPrefix("exports/")).filter(k => k.endsWith("/status.json"))) {
    const [, companyId, id] = key.split("/")
    const s = await loadExport(companyId, id)
    if (!s) continue
    if (s.state === "ready" && Date.now() - new Date(s.readyAt || s.updatedAt).getTime() > KEEP_MS) {
      await removeExport(companyId, id)
      report.push({ id, removed: true })
      continue
    }
    if (s.state !== "building") continue
    const left = 240_000 - (Date.now() - started)
    if (left < 20_000) break
    const after = await advanceExport(service, companyId, id, left - 15_000, async done => {
      await sendBillingEmail(service, done.companyId, exportReadyEmail(done.companyName))
    })
    report.push({ id, state: after?.state, done: after?.filesDone, total: after?.filesTotal })
  }
  return NextResponse.json({ ok: true, report })
}
