// lib/access.ts
// What a company may do right now, given what it pays for.
//
// Vantro has no Free plan and no trial (decided 4-5 Dec 2026). A company is
// either paying, or it is not; what changes is what we say to it and what it
// may still do. Nothing here ever deletes anything: a company that stops
// paying keeps every record, read-only, and can download all of it.
//
// Pure. The same answer on the server (to refuse a write), in the dashboard
// (to show the right banner) and in tests. Behind the paidOnlyBilling pilot:
// for a company without it this returns "legacy" and every caller keeps the
// behaviour it had before.

import { pilotOn } from "@/lib/pilot"

export type Access =
  /** Paying. Everything works. */
  | "active"
  /**
   * The last payment failed and Stripe is retrying. Everything still works:
   * locking someone out for a card that expired last night, while they can
   * still fix it, punishes the wrong thing. They see a banner and get an email.
   */
  | "payment_failed"
  /** Never subscribed, or the subscription never completed. Must subscribe. */
  | "needs_subscription"
  /**
   * The subscription has ended. Read-only: every record can be opened and
   * downloaded, nothing new can be written. Resubscribing unlocks it.
   */
  | "cancelled"
  /** Not in the pilot. Callers keep their old behaviour. */
  | "legacy"

export type CompanyBilling = {
  slug?: string | null
  subscription_status?: string | null
  stripe_subscription_id?: string | null
  cancelled_at?: string | null
}

/**
 * How long a cancelled company's data is kept before it is deleted: 30 days,
 * decided by the owner on 5 Dec 2026. Admins are emailed when it ends, on day
 * 23 and on day 29 (app/api/cron/cancelled-retention). Audit packs and evidence
 * records keep their own retention rule regardless (lib/retention-policy.ts).
 */
export const CANCELLED_RETENTION_DAYS: number | null = 30

/** The days after cancellation on which admins are reminded. */
export const CANCELLED_REMINDER_DAYS = [23, 29] as const

export function accessFor(company: CompanyBilling | null | undefined): Access {
  if (!company || !pilotOn("paidOnlyBilling", company)) return "legacy"
  const status = (company.subscription_status || "").toLowerCase()
  if (status === "active") return "active"
  if (status === "past_due") return "payment_failed"
  if (status === "cancelled" || status === "canceled") return "cancelled"
  // "unpaid" is Stripe giving up on retries without cancelling. Treated as
  // ended: the customer has stopped paying and Stripe has stopped asking.
  if (status === "unpaid") return "cancelled"
  // free, pending_card, trial, trialing, incomplete, incomplete_expired, null:
  // there is no paid subscription behind this company.
  return "needs_subscription"
}

/** May this company write new records? Reads and exports are never refused. */
export function canWrite(access: Access): boolean {
  return access === "active" || access === "payment_failed" || access === "legacy"
}

/** The date a cancelled company's data will be deleted, or null if none is set. */
export function deletionDate(company: CompanyBilling | null | undefined, days = CANCELLED_RETENTION_DAYS): Date | null {
  if (days == null) return null
  const at = retentionStart(company)
  return at ? new Date(at.getTime() + days * 86400000) : null
}

/**
 * When paid-only billing went live for everyone (VANTRO_PAID_ONLY_SINCE, an
 * ISO date set on launch day). Nobody's 30 days start before it: a company
 * that cancelled earlier gets a fresh 30 days from go-live (owner, 10 Dec 2026).
 */
export function paidOnlySince(): Date | null {
  const v = process.env.VANTRO_PAID_ONLY_SINCE
  if (!v) return null
  const d = new Date(v)
  return Number.isNaN(d.getTime()) ? null : d
}

/** The day the 30 days count from: the later of cancelling and go-live. */
export function retentionStart(company: CompanyBilling | null | undefined, since = paidOnlySince()): Date | null {
  if (!company?.cancelled_at) return null
  const at = new Date(company.cancelled_at)
  if (Number.isNaN(at.getTime())) return null
  return since && since > at ? since : at
}

/**
 * Requests a locked company may still make. Everything needed to read, export,
 * pay, sign in, recover access or delete the account; nothing that creates
 * work. Matched as path prefixes against mutating API requests only -- a GET
 * is never refused by the billing gate.
 */
export const ALWAYS_ALLOWED_WRITE_PREFIXES = [
  "/api/billing/",        // subscribe, update card, cancel, resubscribe
  "/api/account/",        // delete the account
  "/api/security/",       // two-step login and recovery
  "/api/admin/reset-password",
  "/api/installer/auth",  // worker sign in
  "/api/installer/reset-pin",
  "/api/installer/setup-pin",
  "/api/admin/team/export", // a worker's data, which is theirs to have
  "/api/admin/company-export", // everything the company has, before it is deleted
  "/api/admin/team/erase",  // erasure is a legal duty, paying or not
  "/api/installer/my-data",
  "/api/audit/",          // generating a pack is reading
  "/api/variations/sign", // a client answering a link is not the company writing
  "/api/cron/",
  "/api/support/",
  "/api/signup/",
  "/api/join",
  "/api/verify",          // anyone checking a pack is genuine
  "/api/client/",         // the company's client reading their portal
]

export function writeAlwaysAllowed(pathname: string): boolean {
  return ALWAYS_ALLOWED_WRITE_PREFIXES.some(p => pathname === p.replace(/\/$/, "") || pathname.startsWith(p))
}

/** What to tell a caller whose write was refused. Plain words, a next step, no "contact support". */
export function refusalMessage(access: Access): string {
  if (access === "cancelled") {
    return "This company's subscription has ended, so Vantro is read-only. Everything you have recorded is kept and can be downloaded. An admin can resubscribe under Settings > Billing to carry on."
  }
  return "This company does not have an active subscription yet. An admin can choose Payroll or Suite under Settings > Billing to start recording."
}
