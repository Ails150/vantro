// lib/debt/http.ts
//
// What every /api/admin/debt route does the same way: who may call it, how a
// request is validated, and how a database refusal becomes a status.

import { NextResponse } from "next/server"
import { createServiceClient } from "@/lib/supabase/server"
import { DASHBOARD_ROLES, getCallerContext, OWNER_ROLES } from "@/lib/company-context"
import { can, requiredPlan, toPlan } from "@/lib/plan"
import { suiteCaller, type SuiteCaller } from "@/lib/suite-caller"
import { isCompanyKey } from "@/lib/upload-key"
import { isDate } from "./dates"
import { isDebtPackError } from "./errors"

/**
 * Who may call a debt route, named in the route itself so the role list is
 * visible where it is used (tests/security/a7 sweeps route sources for it).
 *
 *   OWNER_ROLES      writes and issuing: exactly suiteCaller("debtPack"),
 *                    i.e. owners only, then the plan.
 *   DASHBOARD_ROLES  reads: the same plan check, but a foreman may see what is
 *                    owed on a job. suiteCaller is owners-only, so this path
 *                    repeats its checks with the wider list.
 */
export async function debtCaller(roles: typeof OWNER_ROLES | typeof DASHBOARD_ROLES): Promise<SuiteCaller> {
  if (roles === OWNER_ROLES) return suiteCaller("debtPack")

  const ctx = await getCallerContext()
  if (!ctx) return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) }
  if (!(roles as readonly string[]).includes(ctx.role)) {
    return { error: NextResponse.json({ error: "Forbidden" }, { status: 403 }) }
  }
  if (!ctx.companyId) return { error: NextResponse.json({ error: "No company selected" }, { status: 400 }) }

  const service = await createServiceClient()
  const { data: company } = (await service
    .from("companies").select("id, name, plan").eq("id", ctx.companyId).single()) as { data: any }
  if (!company || !can(toPlan(company.plan), "debtPack")) {
    return {
      error: NextResponse.json(
        { error: "This is on the Suite plan", requiredPlan: requiredPlan("debtPack") },
        { status: 402 },
      ),
    }
  }
  return { ctx, service, companyId: ctx.companyId, company }
}

export function bad(message: string, status = 400) {
  return NextResponse.json({ error: message }, { status })
}

export const notFound = () => bad("Not found", 404)

export async function jsonBody(request: Request): Promise<Record<string, any> | null> {
  const body = await request.json().catch(() => null)
  return body && typeof body === "object" && !Array.isArray(body) ? body : null
}

/** A whole number of pence, in range. */
export function isPence(v: unknown, opts: { min?: number } = {}): v is number {
  const min = opts.min ?? 0
  return typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= 100_000_000_000
}

export { isDate }

/** A trimmed string within limits; "" and null mean null when allowed. */
export function text(v: unknown, max: number): { ok: true; value: string | null } | { ok: false } {
  if (v === null) return { ok: true, value: null }
  if (typeof v !== "string") return { ok: false }
  const t = v.trim()
  if (t.length > max) return { ok: false }
  return { ok: true, value: t || null }
}

export const SHA256_RE = /^[0-9a-f]{64}$/

/**
 * Postgres refusals that are the user's to fix, not ours: the guards on the
 * debt tables (restrict_violation, e.g. voiding an invoice with payments),
 * check constraints and the overpayment check (check_violation), duplicates
 * (unique_violation) and a vanished parent (foreign_key_violation). 409 with
 * the database's own message; anything else is a 500.
 */
const CONFLICT_CODES = new Set(["23001", "23514", "23505", "23503"])

export function dbError(error: { code?: string; message?: string } | null | undefined, fallback = "Something went wrong") {
  if (error?.code && CONFLICT_CODES.has(error.code)) {
    return NextResponse.json({ error: error.message || fallback }, { status: 409 })
  }
  console.error("[debt] database error", error?.code, error?.message)
  return NextResponse.json({ error: fallback }, { status: 500 })
}

export function thrown(e: unknown) {
  if (isDebtPackError(e)) return NextResponse.json({ error: e.message }, { status: e.status })
  console.error("[debt] failed", (e as any)?.message)
  return NextResponse.json({ error: "Something went wrong" }, { status: 500 })
}

/**
 * A stored file reference from a request: the key must be one this company was
 * issued by uploadKey(), and its upload must have recorded exactly this hash.
 * Without the second check a row could cite a file under a hash it never had.
 */
export async function fileIsOurs(service: any, companyId: string, path: string, sha256: string): Promise<boolean> {
  const { data, error } = await service
    .from("evidence_hashes")
    .select("id")
    .eq("company_id", companyId)
    .eq("entity_type", "file")
    .eq("storage_path", path)
    .eq("sha256", sha256)
    .limit(1)
  return !error && Array.isArray(data) && data.length > 0
}

/**
 * An optional { filePath, fileSha256 } pair from a request body. Both or
 * neither; a path must be this company's upload with that recorded hash.
 * Returns the pair (nulls when absent) or a message for a 400.
 */
export async function filePair(
  service: any,
  companyId: string,
  path: unknown,
  sha: unknown,
): Promise<{ ok: true; path: string | null; sha256: string | null } | { ok: false; error: string }> {
  const none = (v: unknown) => v === undefined || v === null || v === ""
  if (none(path) && none(sha)) return { ok: true, path: null, sha256: null }
  if (none(path) || none(sha)) return { ok: false, error: "A file needs both its path and its SHA-256." }
  if (typeof sha !== "string" || !SHA256_RE.test(sha)) return { ok: false, error: "The file's SHA-256 is not valid." }
  if (!isCompanyKey(path, companyId) || !(await fileIsOurs(service, companyId, path, sha))) {
    return { ok: false, error: "That file was not uploaded here. Upload it again." }
  }
  return { ok: true, path, sha256: sha }
}

export function pdfResponse(pdf: Uint8Array, filename: string, extra: Record<string, string> = {}) {
  return new NextResponse(Buffer.from(pdf), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "no-store",
      ...extra,
    },
  })
}

export function slug(s: string): string {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "")
    .replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, "").toLowerCase().slice(0, 40) || "job"
}

/**
 * Every row of a company-wide read. PostgREST caps a response at its max-rows
 * setting (1000 on Supabase) whatever limit() asks for, so a silent cap would
 * make an outstanding total quietly wrong. Pages until a short page.
 */
export async function allRows(build: (from: number, to: number) => PromiseLike<{ data: any[] | null; error: any }>): Promise<any[]> {
  const PAGE = 1000
  const out: any[] = []
  for (let from = 0; from < 1_000_000; from += PAGE) {
    const { data, error } = await build(from, from + PAGE - 1)
    if (error) throw new Error(error.message)
    out.push(...(data || []))
    if (!data || data.length < PAGE) break
  }
  return out
}
