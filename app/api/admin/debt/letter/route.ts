// app/api/admin/debt/letter/route.ts
//
// POST { jobId } -> the letter of claim PDF (attachment). Owners only.
//
// The letter cites the job's latest Debt Pack by reference, so a Debt Pack
// must have been issued first (409 otherwise): the letter's figures are the
// model's as at today, and the pack is the evidence behind them. Every letter
// produced is written to audit_log with the reference it cites, which route
// it took (company: 14 days; individual: Pre-Action Protocol, 30 days) and the
// SHA-256 of the PDF.
//
// The wording is the company's (its own version of each clause, else Vantro's
// template). Before the company's first letter, and again whenever its letter
// wording changes, an admin must confirm "I have reviewed this wording"
// (POST /api/admin/debt/wording/review); without a review of the wording as it
// stands, 409 REVIEW_REQUIRED with the hash to review. Figures are never
// editable: they are the model's, filled into the wording's placeholders.

import { OWNER_ROLES } from "@/lib/company-context"
import { ownedId } from "@/lib/ownership"
import { londonToday } from "@/lib/debt/dates"
import { DebtPackError } from "@/lib/debt/errors"
import { bad, debtCaller, jsonBody, notFound, pdfResponse, slug, thrown } from "@/lib/debt/http"
import { letterRoute, renderLetterOfClaimPdf } from "@/lib/debt/letter-pdf"
import { currentLetterReview, loadDebtInput, verifyUrlFor } from "@/lib/debt/load"
import { letterWordingHash, TEMPLATE_NOTICE } from "@/lib/legal-wording"
import { NextResponse } from "next/server"
import { buildDebtModel } from "@/lib/debt/model"
import { missingForIssue } from "@/lib/debt/rows"
import crypto from "crypto"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 60

export async function POST(request: Request) {
  const c = await debtCaller(OWNER_ROLES)
  if ("error" in c) return c.error
  const { service, companyId, ctx } = c

  const body = await jsonBody(request)
  if (!body) return bad("Expected a JSON body.")
  const jobId = await ownedId(service, "jobs", body.jobId, companyId)
  if (!jobId) return notFound()

  try {
    const today = londonToday()
    const loaded = await loadDebtInput(service, companyId, jobId, today)
    if (!loaded) return notFound()
    const { input, rows } = loaded

    const reference = rows.debtPacks[0]?.reference ?? null
    if (!reference) throw new DebtPackError(409, "Issue a Debt Pack first. The letter of claim cites it.")
    const missing = missingForIssue(input)
    if (missing) throw new DebtPackError(409, missing)

    const wordingSha256 = letterWordingHash(input.companyWording)
    const review = await currentLetterReview(service, companyId, wordingSha256)
    if (!review) {
      return NextResponse.json({
        error: `Review the letter wording first. ${TEMPLATE_NOTICE}`,
        code: "REVIEW_REQUIRED",
        wordingSha256,
      }, { status: 409 })
    }

    const model = buildDebtModel(input)
    const route = letterRoute(input.debtor.type!)
    const pdf = await renderLetterOfClaimPdf(model, { date: today, debtPackReference: reference, verifyUrl: verifyUrlFor(reference) })
    const sha256 = crypto.createHash("sha256").update(pdf).digest("hex")

    const { error: logErr } = await service.from("audit_log").insert({
      company_id: companyId,
      user_id: ctx.userId,
      auth_user_id: ctx.authUserId,
      action: "letter_of_claim_issued",
      entity_type: "jobs",
      entity_id: jobId,
      details: {
        debtPackReference: reference, route, sha256, date: today, claimableTotalPence: model.claimableTotalPence,
        wordingSha256, wordingReviewId: review.id, wordingReviewedBy: review.reviewed_by_name,
      },
    })
    // A letter with no record of having been produced is the thing the log is
    // for; refuse rather than hand one over unrecorded.
    if (logErr) {
      console.error("[debt] letter not logged", jobId, logErr.message)
      throw new DebtPackError(503, "The letter could not be recorded, so it has not been produced. Try again.")
    }

    return pdfResponse(pdf, `letter-of-claim-${slug(input.job.name)}-${today}.pdf`, {
      "X-Debt-Pack-Reference": reference,
    })
  } catch (e) {
    return thrown(e)
  }
}
