// lib/billing-gate.ts
// Refuses new writes from a company that is not paying. Never refuses a read.
//
// Runs in middleware, once, in front of every mutating /api request -- the only
// place that covers every route at once. Guarding each of ~150 handlers would
// hold until somebody adds one and forgets, and the forgetting is silent.
//
// Who the caller is comes from what the request already carries: a Supabase
// session (dashboard) or a field token (the mobile app). The field token is
// verified here with Web Crypto so a forged token cannot claim another
// company's standing; the route handler still verifies it again for itself.
//
// FAILS OPEN. Every error path lets the request through to the handler, which
// does its own authentication. A broken lookup must never stop every site in
// the country from signing in; the worst case of failing open is that a locked
// company writes one more row, which it still cannot see past the lock.

import { accessFor, canWrite, refusalMessage, writeAlwaysAllowed, type CompanyBilling } from "@/lib/access"

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"])

type Cached = { company: (CompanyBilling & { id: string }) | null; role: string | null; at: number }
const byAuthUser = new Map<string, Cached>()
const byCompany = new Map<string, { company: (CompanyBilling & { id: string }) | null; at: number }>()
const TTL_MS = 60_000

function rest(path: string): Promise<any> | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) return null
  return fetch(`${url}/rest/v1/${path}`, {
    headers: { apikey: key, Authorization: `Bearer ${key}` },
    cache: "no-store",
  }).then(async r => {
    if (r.ok) return r.json()
    // Failing open is deliberate; failing open without a word is how a broken
    // lookup went unnoticed until a browser test (Dec 2026).
    console.error(`[billing-gate] lookup ${r.status}: ${(await r.text()).slice(0, 200)}`)
    return null
  })
}

const COMPANY_COLS = "id,slug,subscription_status,stripe_subscription_id"

async function companyForAuthUser(authUserId: string): Promise<Cached | null> {
  const hit = byAuthUser.get(authUserId)
  if (hit && Date.now() - hit.at < TTL_MS) return hit
  const rows = await rest(
    `users?select=role,company_id,companies!users_company_id_fkey(${COMPANY_COLS})&auth_user_id=eq.${encodeURIComponent(authUserId)}&order=created_at.asc&limit=1`,
  )
  if (!Array.isArray(rows)) return null
  const u = rows[0]
  const entry: Cached = { company: u?.companies || null, role: u?.role || null, at: Date.now() }
  byAuthUser.set(authUserId, entry)
  return entry
}

async function companyById(companyId: string) {
  const hit = byCompany.get(companyId)
  if (hit && Date.now() - hit.at < TTL_MS) return hit.company
  const rows = await rest(`companies?select=${COMPANY_COLS}&id=eq.${encodeURIComponent(companyId)}&limit=1`)
  if (!Array.isArray(rows)) return undefined
  const company = rows[0] || null
  byCompany.set(companyId, { company, at: Date.now() })
  return company
}

function b64urlToBytes(s: string): Uint8Array {
  const pad = s.length % 4 === 2 ? "==" : s.length % 4 === 3 ? "=" : ""
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

/** The company id in a field token, if the token is genuine and unexpired. HS256 only. */
export async function fieldTokenCompany(token: string, secret = process.env.JWT_SECRET): Promise<string | null> {
  if (!secret) return null
  const parts = token.split(".")
  if (parts.length !== 3) return null
  try {
    const header = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[0])))
    if (header?.alg !== "HS256") return null
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"])
    const ok = await crypto.subtle.verify("HMAC", key, b64urlToBytes(parts[2]) as BufferSource, new TextEncoder().encode(`${parts[0]}.${parts[1]}`))
    if (!ok) return null
    const payload = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[1])))
    if (typeof payload?.exp === "number" && payload.exp * 1000 < Date.now()) return null
    return typeof payload?.companyId === "string" ? payload.companyId : null
  } catch {
    return null
  }
}

function refuse(company: CompanyBilling) {
  const access = accessFor(company)
  if (canWrite(access)) return null
  return new Response(
    JSON.stringify({
      error: refusalMessage(access),
      code: access === "cancelled" ? "company_read_only" : "subscription_required",
    }),
    { status: 402, headers: { "content-type": "application/json" } },
  )
}

/** Should this request be looked at at all? Cheap, synchronous, no I/O. */
export function gateApplies(method: string, pathname: string): boolean {
  if (READ_METHODS.has(method.toUpperCase())) return false
  if (!pathname.startsWith("/api/")) return false
  return !writeAlwaysAllowed(pathname)
}

/** For a dashboard request with a signed-in Supabase user. */
export async function billingGateForUser(request: Request, pathname: string, authUserId: string): Promise<Response | null> {
  if (!gateApplies(request.method, pathname)) return null
  try {
    const who = await companyForAuthUser(authUserId)
    if (!who?.company) return null
    // Staff viewing a company are not that company writing.
    if (who.role === "support") return null
    return refuse(who.company)
  } catch (err: any) {
    console.error("[billing-gate] user lookup failed, allowing:", err?.message || err)
    return null
  }
}

/** For a field-app request carrying a bearer token. */
export async function billingGateForFieldToken(request: Request, pathname: string, token: string | null): Promise<Response | null> {
  if (!token || !gateApplies(request.method, pathname)) return null
  try {
    const companyId = await fieldTokenCompany(token)
    if (!companyId) return null
    const company = await companyById(companyId)
    if (!company) return null
    return refuse(company)
  } catch (err: any) {
    console.error("[billing-gate] field lookup failed, allowing:", err?.message || err)
    return null
  }
}
