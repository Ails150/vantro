// lib/pilot.ts
// Features that are built and deployed but switched on for named companies only.
//
// A pilot feature is live code that every other company skips. It exists so a
// change can be proved end to end on the demo tenant in production -- real
// database, real storage, real email -- without anything changing for a paying
// company until the owner says so. Turning one on for another company is a
// one-line change here, made deliberately, never by a setting a user can reach.
//
// This is not entitlement. What a plan includes is lib/plan.ts; a pilot gate
// sits on top of it and is removed once the feature is on for everyone.

// The demo tenant built by scripts/seed-demo.ts. Spelled out rather than
// imported: seed-demo imports the audit code that imports this file. A unit
// test holds the two equal.
const DEMO_SLUG = "northbridge-glazing-demo"

export type PilotFeature =
  /** Audit Pack Variations Register prints the drawn signature and the variation's own photos. */
  | "variationRegisterSignature"
  /** Walkthroughs can be recorded as "Before work started" and the pack labels them. */
  | "walkthroughBeforeWork"
  /** A finished checklist can be sent to the client to sign off on their phone. */
  | "clientStageSignoff"
  /**
   * Paid plans only: no Free plan, no trial. A company without a live
   * subscription must subscribe; a failed card gets an email and an "update
   * card" button; a cancelled company is read-only with export until deletion.
   */
  | "paidOnlyBilling"

const PILOT_SLUGS: Record<PilotFeature, readonly string[]> = {
  variationRegisterSignature: [DEMO_SLUG],
  walkthroughBeforeWork: [DEMO_SLUG],
  clientStageSignoff: [DEMO_SLUG],
  paidOnlyBilling: [DEMO_SLUG],
}

/**
 * Features that also have a switch for everyone at once, used where there is
 * no company yet to ask (sign-up) and for turning a pilot on everywhere on
 * launch day. Off unless the environment says otherwise; production does not
 * set these until the owner says yes.
 */
const GLOBAL_SWITCH: Partial<Record<PilotFeature, string>> = {
  paidOnlyBilling: "VANTRO_PAID_ONLY",
}

/** True if the feature is switched on for everyone in this environment. */
export function pilotOnEverywhere(feature: PilotFeature): boolean {
  // Spelled out for the browser: Next inlines NEXT_PUBLIC_ variables only where
  // they are written literally, so a dynamic process.env[name] reads nothing in
  // client components. Launch day sets both names.
  const name = GLOBAL_SWITCH[feature]
  const on = (feature === "paidOnlyBilling" && process.env.NEXT_PUBLIC_VANTRO_PAID_ONLY === "1") || (!!name && process.env[name] === "1")
  if (!on) return false
  if (feature === "paidOnlyBilling" && typeof window === "undefined") {
    // THE SWITCH CANNOT LOCK ANYBODY OUT. Paid-only makes every company without
    // a subscription read-only; if the plans cannot be bought, that is a
    // lock-out with no way back. So on the server it counts as on only with
    // both Stripe prices and the go-live date (lib/access paidOnlySince, which
    // gives anyone already cancelled a fresh 30 days). Missing any: off, said loudly.
    const missing = ["STRIPE_PRICE_PAYROLL", "STRIPE_PRICE_SUITE", "VANTRO_PAID_ONLY_SINCE"].filter(k => !process.env[k])
    if (missing.length) {
      if (!warned) { warned = true; console.error(`[pilot] paid-only switch is set but ${missing.join(", ")} missing: staying OFF`) }
      return false
    }
  }
  return true
}
let warned = false

/** True if this company has the pilot feature. A company with no slug never does. */
export function pilotOn(feature: PilotFeature, company: { slug?: string | null } | null | undefined): boolean {
  if (pilotOnEverywhere(feature)) return true
  const slug = company?.slug
  if (!slug) return false
  return PILOT_SLUGS[feature].includes(slug)
}

/** Look the company's slug up and answer pilotOn. For routes that only hold a company id. */
export async function pilotOnForCompany(service: any, feature: PilotFeature, companyId: string | null | undefined): Promise<boolean> {
  if (!companyId) return false
  const { data } = await service.from("companies").select("slug").eq("id", companyId).maybeSingle()
  return pilotOn(feature, data)
}
