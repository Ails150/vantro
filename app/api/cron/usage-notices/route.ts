// app/api/cron/usage-notices/route.ts
// Daily: tell a company's admins, once per month per limit, when it reaches
// 80% and 100% of a fair-use allowance (lib/usage.ts). Only companies in the
// paidOnlyBilling pilot are metered, so for everyone else this does nothing.

import { NextResponse } from "next/server"
import { createServiceClient } from "@/lib/supabase/server"
import { authoriseCron } from "@/lib/cron-auth"
import { claimNotice, meteredFor, resetsOn, usageSummary, addonsOn } from "@/lib/usage"
import { sendBillingEmail, usageNoticeEmail } from "@/lib/billing-email"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 60

export async function GET(request: Request) {
  const cron = authoriseCron(request)
  if (!cron.ok) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })

  const service = await createServiceClient()
  const { data: companies } = await service
    .from("companies")
    .select("id, slug, name, plan")
    .in("plan", ["payroll", "suite"])
  const now = new Date()
  let sent = 0
  for (const c of (companies || []).filter(meteredFor)) {
    const lines = await usageSummary(service, c, now)
    for (const l of lines) {
      const level: 80 | 100 | null = l.percent >= 100 ? 100 : l.percent >= 80 ? 80 : null
      if (!level) continue
      if (!(await claimNotice(service, c.id, l.metric, level, now))) continue
      const mail = usageNoticeEmail(c.name, l, level, resetsOn(now), addonsOn())
      const r = await sendBillingEmail(service, c.id, mail)
      if (r.ok) sent++
    }
  }
  return NextResponse.json({ ok: true, sent })
}
