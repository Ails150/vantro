// app/api/admin/debt/wording/review/route.ts
//
// POST { wordingSha256, reviewed: true }
//
// "I have reviewed this wording." Needed before a company's first letter of
// claim, and again whenever any letter or reply-form clause changes: the
// review stores the SHA-256 of the exact wording reviewed (letterWordingHash),
// and the letter route looks for a review with the hash of the wording as it
// stands. The hash sent must match the wording now, so a review can never
// cover text the reviewer was not shown.
//
// The company's own admins only: Vantro support may edit wording on a
// customer's behalf, but may not tick the box for them.

import { OWNER_ROLES } from "@/lib/company-context"
import { NextResponse } from "next/server"
import { bad, dbError, debtCaller, jsonBody, SHA256_RE } from "@/lib/debt/http"
import { loadCompanyWording } from "@/lib/debt/load"
import { letterWordingHash, REVIEW_STATEMENT } from "@/lib/legal-wording"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const REVIEWER_ROLES = ["admin", "superadmin"]

export async function POST(request: Request) {
  const c = await debtCaller(OWNER_ROLES)
  if ("error" in c) return c.error
  const { service, companyId, ctx } = c
  if (!REVIEWER_ROLES.includes(ctx.role)) return bad("Only the company's own admins can confirm they have reviewed the wording.", 403)

  const body = await jsonBody(request)
  if (!body || body.reviewed !== true || typeof body.wordingSha256 !== "string" || !SHA256_RE.test(body.wordingSha256)) {
    return bad("Tick \"I have reviewed this wording\" to continue.")
  }

  const wordingDigest = letterWordingHash(await loadCompanyWording(service, companyId))
  if (wordingDigest !== body.wordingSha256) {
    return NextResponse.json(
      { error: "The wording has changed since you opened it. Read it again, then confirm.", code: "WORDING_CHANGED", wordingSha256: wordingDigest },
      { status: 409 },
    )
  }

  const name = ctx.name || ctx.email || "Unknown"
  const { data, error } = await service.from("letter_wording_reviews").insert({
    company_id: companyId,
    wording_sha256: wordingDigest,
    statement: REVIEW_STATEMENT,
    reviewed_by: ctx.userId,
    reviewed_by_name: name,
  }).select("id, reviewed_at").single()
  if (error) return dbError(error, "Could not record the review.")

  await service.from("audit_log").insert({
    company_id: companyId,
    user_id: ctx.userId,
    auth_user_id: ctx.authUserId,
    action: "letter_wording_reviewed",
    entity_type: "letter_wording_reviews",
    entity_id: data.id,
    details: { wordingSha256: wordingDigest },
  })

  return NextResponse.json({ ok: true, reviewed: { byName: name, at: data.reviewed_at }, wordingSha256: wordingDigest })
}
