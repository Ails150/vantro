// app/api/admin/debt/wording/route.ts
//
// The company's legal wording for the Debt Pack and the letter of claim.
// Vantro's default template lives in lib/legal-wording.ts; a company may save
// its own version of any clause. Every version is kept (company_legal_wording
// is append-only) with who saved it and when, and the newest is the one printed.
//
// GET                              every clause: Vantro's default, the
//                                  company's current text, its history, and
//                                  whether the letter wording has been reviewed.
// PUT { clauseId, text }           save the company's own version.
// PUT { clauseId, restoreDefault } go back to Vantro's template (also a version).
//
// Owners only. Figures stay the record's: lib/legal-wording.ts
// clauseTextProblem() refuses text that drops or adds a placeholder or types
// a £ amount.

import { OWNER_ROLES } from "@/lib/company-context"
import { NextResponse } from "next/server"
import { bad, dbError, debtCaller, jsonBody } from "@/lib/debt/http"
import { currentLetterReview, loadCompanyWording } from "@/lib/debt/load"
import {
  CLAUSE_IDS, CLAUSES, LETTER_CLAUSE_IDS, REVIEW_STATEMENT, TEMPLATE_NOTICE,
  clauseTextProblem, effectiveClause, isClauseId, letterWordingHash, placeholders, sha256,
} from "@/lib/legal-wording"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET() {
  const c = await debtCaller(OWNER_ROLES)
  if ("error" in c) return c.error
  const { service, companyId } = c

  try {
    const wording = await loadCompanyWording(service, companyId)
    const hash = letterWordingHash(wording)
    const review = await currentLetterReview(service, companyId, hash)
    return NextResponse.json({
      notice: TEMPLATE_NOTICE,
      clauses: CLAUSE_IDS.map(id => {
        const eff = effectiveClause(id, wording)
        return {
          id,
          inLetter: LETTER_CLAUSE_IDS.includes(id),
          defaultText: CLAUSES[id],
          placeholders: placeholders(CLAUSES[id]),
          text: eff.text,
          source: eff.source,
          savedByName: eff.version?.saved_by_name ?? null,
          savedAt: eff.version?.saved_at ?? null,
          history: wording.filter(w => w.clause_id === id).map(w => ({
            id: w.version_id, text: w.text, savedByName: w.saved_by_name, savedAt: w.saved_at,
          })),
        }
      }),
      letterReview: {
        statement: REVIEW_STATEMENT,
        wordingSha256: hash,
        reviewed: review ? { byName: review.reviewed_by_name, at: review.reviewed_at } : null,
      },
    })
  } catch (e: any) {
    console.error("[debt/wording] load failed", e?.message)
    return bad("Could not load the wording.", 503)
  }
}

export async function PUT(request: Request) {
  const c = await debtCaller(OWNER_ROLES)
  if ("error" in c) return c.error
  const { service, companyId, ctx } = c

  const body = await jsonBody(request)
  if (!body) return bad("Expected a JSON body.")
  if (!isClauseId(body.clauseId)) return bad("Unknown clause.")
  const id = body.clauseId

  let text: string
  let isDefault = false
  if (body.restoreDefault === true) {
    text = CLAUSES[id]
    isDefault = true
  } else {
    const problem = clauseTextProblem(id, body.text)
    if (problem) return bad(problem, 422)
    text = String(body.text).split(String.fromCharCode(13)).join("").trim()
  }

  // Saving what is already printed makes no new version.
  const current = effectiveClause(id, await loadCompanyWording(service, companyId).catch(() => []))
  if (current.text === text && (current.source === "company") === !isDefault) {
    return NextResponse.json({ ok: true, unchanged: true })
  }

  const { data, error } = await service.from("company_legal_wording").insert({
    company_id: companyId,
    clause_id: id,
    text,
    text_sha256: sha256(text),
    is_default: isDefault,
    saved_by: ctx.userId,
    saved_by_name: ctx.name || ctx.email || null,
  }).select("id, saved_at").single()
  if (error) return dbError(error, "Could not save the wording.")

  await service.from("audit_log").insert({
    company_id: companyId,
    user_id: ctx.userId,
    auth_user_id: ctx.authUserId,
    action: isDefault ? "legal_wording_restored" : "legal_wording_saved",
    entity_type: "company_legal_wording",
    entity_id: data.id,
    details: { clauseId: id, textSha256: sha256(text) },
  })

  return NextResponse.json({ ok: true, versionId: data.id, savedAt: data.saved_at })
}
