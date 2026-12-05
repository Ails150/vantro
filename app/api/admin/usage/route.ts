// GET /api/admin/usage
// This month's fair-use figures for the caller's company (lib/usage.ts), for
// the Billing tab. Empty for a company that is not metered.

import { NextResponse } from "next/server"
import { getCallerContext, isDashboardRole } from "@/lib/company-context"
import { createServiceClient } from "@/lib/supabase/server"
import { addonsOn, resetsOn, usageSummary } from "@/lib/usage"

export const dynamic = "force-dynamic"

export async function GET() {
  const ctx = await getCallerContext()
  if (!ctx || !ctx.companyId) return NextResponse.json({ error: "Unauthorised" }, { status: 401 })
  if (!isDashboardRole(ctx.role)) return NextResponse.json({ error: "Forbidden" }, { status: 403 })
  const service = await createServiceClient()
  const { data: company } = await service.from("companies").select("id, slug, plan").eq("id", ctx.companyId).maybeSingle()
  if (!company) return NextResponse.json({ error: "Company not found" }, { status: 404 })
  const lines = await usageSummary(service, company)
  return NextResponse.json({
    lines: lines.map(l => ({ metric: l.metric, label: l.label, used: l.usedText, limit: l.limitText, percent: l.percent })),
    resetsOn: resetsOn().toISOString(),
    addonsOn: addonsOn(),
  })
}
