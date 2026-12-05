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

const PILOT_SLUGS: Record<PilotFeature, readonly string[]> = {
  variationRegisterSignature: [DEMO_SLUG],
  walkthroughBeforeWork: [DEMO_SLUG],
  clientStageSignoff: [DEMO_SLUG],
}

/** True if this company has the pilot feature. A company with no slug never does. */
export function pilotOn(feature: PilotFeature, company: { slug?: string | null } | null | undefined): boolean {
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
