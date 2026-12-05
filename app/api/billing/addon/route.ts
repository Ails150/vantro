// POST /api/billing/addon  { kind: "video_500" | "storage_100" }
// Buy extra fair-use allowance (lib/usage.ts ADDONS). A one-off Stripe
// payment; the webhook records it in company_addons once it is paid.
//
// SWITCHED OFF until the owner says yes: refuses unless VANTRO_ADDONS_ON=1.
// The price is set here rather than in the Stripe dashboard, so the product
// is created by Stripe on first purchase with exactly this name and amount.

import { NextResponse } from "next/server"
import Stripe from "stripe"
import { getCallerContext } from "@/lib/company-context"
import { createServiceClient } from "@/lib/supabase/server"
import { ADDONS, addonsOn, currentPeriod, meteredFor, type AddonKind } from "@/lib/usage"
import { toPlan } from "@/lib/plan"
import { vatCheckoutFields, vatLineRates } from "@/lib/vat"

export const dynamic = "force-dynamic"

export async function POST(request: Request) {
  if (!addonsOn()) {
    return NextResponse.json({ error: "Add-ons are not available yet. Your allowance resets on the 1st of the month." }, { status: 403 })
  }
  const ctx = await getCallerContext()
  if (!ctx || !ctx.companyId) return NextResponse.json({ error: "Unauthorised" }, { status: 401 })
  if (!["admin", "superadmin"].includes(ctx.role)) {
    return NextResponse.json({ error: "Only an admin can buy add-ons." }, { status: 403 })
  }
  const body = await request.json().catch(() => ({}))
  const kind = body?.kind as AddonKind
  const def = ADDONS[kind]
  if (!def) return NextResponse.json({ error: "Unknown add-on" }, { status: 400 })

  const service = await createServiceClient()
  const { data: company } = await service
    .from("companies")
    .select("id, slug, name, plan, stripe_customer_id, subscription_status")
    .eq("id", ctx.companyId)
    .maybeSingle()
  if (!company || !meteredFor(company)) return NextResponse.json({ error: "Add-ons are not available for this company yet." }, { status: 403 })
  if (toPlan(company.plan) !== "suite" || company.subscription_status !== "active") {
    return NextResponse.json({ error: "Add-ons are for companies on an active Full Suite plan." }, { status: 403 })
  }
  const key = process.env.STRIPE_SECRET_KEY
  if (!key) return NextResponse.json({ error: "Payment is not available right now. Nothing has been charged." }, { status: 503 })

  const appUrl = process.env.NEXT_PUBLIC_APP_URL || "https://app.getvantro.com"
  const period = def.perMonth ? currentPeriod() : "total"
  const session = await new Stripe(key).checkout.sessions.create({
    mode: "payment",
    ...(company.stripe_customer_id ? { customer: company.stripe_customer_id } : { customer_email: ctx.email || undefined }),
    ...vatCheckoutFields(!!company.stripe_customer_id),
    line_items: [{
      ...vatLineRates(),
      quantity: 1,
      price_data: {
        currency: "gbp",
        unit_amount: def.pricePence,
        product_data: { name: `Vantro add-on: ${def.label}` },
      },
    }],
    metadata: { company_id: company.id, addon_kind: kind, addon_period: period },
    success_url: `${appUrl}/admin?tab=billing&addon=bought`,
    cancel_url: `${appUrl}/admin?tab=billing`,
  })
  return NextResponse.json({ url: session.url })
}
