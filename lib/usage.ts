// lib/usage.ts
// Fair use: what a company has used this month, against what its plan allows.
//
// Limits approved by the owner on 5 Dec 2026. Workers are unlimited on every
// plan; these limits are what keeps one heavy company from costing more than it
// pays. Reaching one never loses anything: whatever is already stored stays, an
// upload that has started finishes, and only NEW uploads of that kind wait for
// the 1st of the month or an add-on.
//
// Behind the paidOnlyBilling pilot. For any other company every check returns
// "allowed" and nothing is recorded, so their behaviour does not change.
//
// Where the numbers come from:
//   video     Cloudflare Stream itself. Every Stream upload is tagged with the
//             company id (creator), and Stream reports each video's real
//             duration, so the total is what Stream bills, not our estimate.
//   storage   Our ledger (company_usage, period 'total'), added to by every
//             route that writes a file to R2.
//   AI        Our ledger, one per month per kind.

import { pilotOn } from "@/lib/pilot"
import { toPlan, type Plan } from "@/lib/plan"

export type Metric =
  | "video_seconds"     // Stream minutes recorded this month (walkthroughs, diary and QA video)
  | "storage_bytes"     // everything in R2, kept for good
  | "receipt_scans"     // AI receipt reading
  | "audit_narratives"  // AI written audit pack summaries
  | "ai_diary"          // AI diary classification, when it exists

export type Limits = Record<Metric, number> & {
  /** Longest single clip, seconds. */
  clipMaxSeconds: number
}

const GB = 1_000_000_000

/** Per company, per month unless the metric accumulates (storage). 0 = not on this plan. */
export const PLAN_LIMITS: Record<Plan, Limits> = {
  // There is no Free plan for paid-only companies; listed so a stray legacy
  // row resolves to "nothing" rather than to Suite.
  free: { video_seconds: 0, storage_bytes: 0, receipt_scans: 0, audit_narratives: 0, ai_diary: 0, clipMaxSeconds: 0 },
  // Payroll: receipt photos and AI receipt reading, nothing else. The storage
  // allowance exists only so receipts can be kept; they are small.
  payroll: { video_seconds: 0, storage_bytes: 100 * GB, receipt_scans: 200, audit_narratives: 0, ai_diary: 0, clipMaxSeconds: 0 },
  suite: { video_seconds: 600 * 60, storage_bytes: 100 * GB, receipt_scans: 500, audit_narratives: 50, ai_diary: 3000, clipMaxSeconds: 180 },
}

/** What each add-on adds. Built, switched off until the owner says yes (ADDONS_ON). */
export const ADDONS = {
  video_500: { metric: "video_seconds" as Metric, adds: 500 * 60, pricePence: 1000, label: "500 more video minutes this month", perMonth: true },
  storage_100: { metric: "storage_bytes" as Metric, adds: 100 * GB, pricePence: 500, label: "100 GB more storage", perMonth: false },
} as const
export type AddonKind = keyof typeof ADDONS

/** Add-ons can be bought. Off until the owner says yes. */
export function addonsOn(): boolean {
  return process.env.VANTRO_ADDONS_ON === "1"
}

const ACCUMULATES: Record<Metric, boolean> = {
  video_seconds: false,
  storage_bytes: true,
  receipt_scans: false,
  audit_narratives: false,
  ai_diary: false,
}

export function currentPeriod(now = new Date()): string {
  return now.toISOString().slice(0, 7)
}

export function periodFor(metric: Metric, now = new Date()): string {
  return ACCUMULATES[metric] ? "total" : currentPeriod(now)
}

/** The first of next month, for "resets on ...". */
export function resetsOn(now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1))
}

type CompanyLike = { id: string; slug?: string | null; plan?: string | null }

export function meteredFor(company: CompanyLike | null | undefined): boolean {
  return !!company && pilotOn("paidOnlyBilling", company)
}

// ---------------------------------------------------------------- reading

const streamCache = new Map<string, { seconds: number; at: number }>()

/** Seconds of video this company recorded to Stream since the 1st. Null if Stream could not be asked. */
export async function streamSecondsThisMonth(companyId: string, now = new Date()): Promise<number | null> {
  const key = `${companyId}:${currentPeriod(now)}`
  const hit = streamCache.get(key)
  if (hit && Date.now() - hit.at < 120_000) return hit.seconds
  const account = process.env.CLOUDFLARE_ACCOUNT_ID
  const token = process.env.CLOUDFLARE_STREAM_TOKEN
  if (!account || !token) return null
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString()
  try {
    const res = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${account}/stream?creator=${encodeURIComponent(companyId)}&start=${encodeURIComponent(start)}&limit=1000`,
      { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" },
    )
    const data = await res.json()
    if (!data?.success || !Array.isArray(data.result)) return null
    // A video still processing has duration -1; count it as the longest a clip
    // may be, so a burst of uploads cannot slip past the limit while Stream
    // catches up. It corrects itself within minutes.
    const seconds = data.result.reduce((n: number, v: any) => n + (typeof v.duration === "number" && v.duration >= 0 ? v.duration : PLAN_LIMITS.suite.clipMaxSeconds), 0)
    streamCache.set(key, { seconds: Math.round(seconds), at: Date.now() })
    return Math.round(seconds)
  } catch {
    return null
  }
}

async function ledger(service: any, companyId: string, metric: Metric, now = new Date()): Promise<number> {
  const { data } = await service
    .from("company_usage")
    .select("amount")
    .eq("company_id", companyId)
    .eq("period", periodFor(metric, now))
    .eq("metric", metric)
    .maybeSingle()
  return Number(data?.amount || 0)
}

async function addonAllowance(service: any, companyId: string, metric: Metric, now = new Date()): Promise<number> {
  const kinds = (Object.keys(ADDONS) as AddonKind[]).filter(k => ADDONS[k].metric === metric)
  if (kinds.length === 0) return 0
  const { data } = await service
    .from("company_addons")
    .select("kind, period, quantity")
    .eq("company_id", companyId)
    .in("kind", kinds)
    .in("period", ["total", currentPeriod(now)])
  return (data || []).reduce((n: number, a: any) => {
    const def = ADDONS[a.kind as AddonKind]
    if (!def) return n
    if (def.perMonth && a.period !== currentPeriod(now)) return n
    return n + def.adds * (a.quantity || 1)
  }, 0)
}

export type Allowance = {
  metric: Metric
  used: number
  limit: number
  /** 0-100+, rounded down. */
  percent: number
}

export async function allowance(service: any, company: CompanyLike, metric: Metric, now = new Date()): Promise<Allowance> {
  const base = PLAN_LIMITS[toPlan(company.plan)][metric]
  const extra = base > 0 ? await addonAllowance(service, company.id, metric, now) : 0
  const limit = base + extra
  let used: number
  if (metric === "video_seconds") {
    const fromStream = await streamSecondsThisMonth(company.id, now)
    used = fromStream ?? (await ledger(service, company.id, metric, now))
  } else {
    used = await ledger(service, company.id, metric, now)
  }
  return { metric, used, limit, percent: limit > 0 ? Math.floor((used / limit) * 100) : 100 }
}

// ---------------------------------------------------------------- deciding

export type Check =
  | { ok: true; remaining: number | null }
  | { ok: false; status: 402 | 403; code: "limit_reached" | "not_on_plan"; message: string }

const NAMES: Record<Metric, { what: string; unit: (n: number) => string }> = {
  video_seconds: { what: "video", unit: n => `${Math.floor(n / 60)} minutes` },
  storage_bytes: { what: "storage", unit: n => `${(n / GB).toFixed(n < 10 * GB ? 1 : 0)} GB` },
  receipt_scans: { what: "AI receipt reading", unit: n => `${n} receipts` },
  audit_narratives: { what: "AI audit summaries", unit: n => `${n} summaries` },
  ai_diary: { what: "AI diary", unit: n => `${n} entries` },
}

/** The message a worker or admin sees when a limit is reached. Plain words, a next step, nothing lost. */
export function limitMessage(metric: Metric, a: Allowance, now = new Date()): string {
  const name = NAMES[metric]
  const reset = resetsOn(now).toLocaleDateString("en-GB", { day: "numeric", month: "long" })
  const kept = "Everything already recorded is kept."
  const addon = addonsOn() ? " An admin can add more under Settings > Billing." : ""
  if (metric === "storage_bytes") {
    return `Your company has used its ${name.unit(a.limit)} of storage. ${kept} New photos and files are held until there is room.${addon}`
  }
  return `Your company has used this month's ${name.what} (${name.unit(a.limit)}). ${kept} It resets on ${reset}.${addon}`
}

/**
 * May this company use `amount` more of `metric`? Call before the upload or the
 * AI call, never after: refusing a file that has already been sent loses it.
 */
export async function check(service: any, company: CompanyLike, metric: Metric, amount = 1, now = new Date()): Promise<Check> {
  if (!meteredFor(company)) return { ok: true, remaining: null }
  const base = PLAN_LIMITS[toPlan(company.plan)][metric]
  if (base === 0) {
    return {
      ok: false,
      status: 403,
      code: "not_on_plan",
      message: `${NAMES[metric].what[0].toUpperCase()}${NAMES[metric].what.slice(1)} is part of Full Suite. An admin can change plan under Settings > Billing.`,
    }
  }
  const a = await allowance(service, company, metric, now)
  if (a.used + amount > a.limit) {
    return { ok: false, status: 402, code: "limit_reached", message: limitMessage(metric, a, now) }
  }
  return { ok: true, remaining: a.limit - a.used }
}

/** Add to the ledger once the thing has happened. Never throws: a failed count must not fail an upload. */
export async function record(service: any, company: CompanyLike, metric: Metric, amount: number, now = new Date()): Promise<void> {
  if (!meteredFor(company) || !(amount > 0)) return
  const { error } = await service.rpc("add_company_usage", {
    p_company_id: company.id,
    p_period: periodFor(metric, now),
    p_metric: metric,
    p_delta: Math.round(amount),
  })
  if (error) console.error(`[usage] record ${metric} failed for ${company.id}:`, error.message)
}

/** The company row fields every check needs, looked up by id. */
export async function meteredCompany(service: any, companyId: string): Promise<(CompanyLike & { name?: string }) | null> {
  const { data } = await service.from("companies").select("id, slug, plan, name").eq("id", companyId).maybeSingle()
  return data || null
}

// ---------------------------------------------------------------- telling

/** The metrics that matter for a plan: the ones it has any allowance for. */
export function metricsFor(plan: Plan): Metric[] {
  const l = PLAN_LIMITS[plan]
  return (["video_seconds", "storage_bytes", "receipt_scans", "audit_narratives"] as Metric[]).filter(m => l[m] > 0)
}

export type UsageLine = Allowance & { label: string; usedText: string; limitText: string }

/** Everything the Billing tab and the dashboard banner show. Empty for an unmetered company. */
export async function usageSummary(service: any, company: CompanyLike, now = new Date()): Promise<UsageLine[]> {
  if (!meteredFor(company)) return []
  const out: UsageLine[] = []
  for (const metric of metricsFor(toPlan(company.plan))) {
    const a = await allowance(service, company, metric, now)
    const n = NAMES[metric]
    out.push({ ...a, label: n.what[0].toUpperCase() + n.what.slice(1), usedText: n.unit(a.used), limitText: n.unit(a.limit) })
  }
  return out
}

/** One line for the dashboard banner at 80% or more, or null. */
export function bannerText(lines: UsageLine[], now = new Date()): { level: "warn" | "full"; text: string } | null {
  const full = lines.filter(l => l.percent >= 100)
  const near = lines.filter(l => l.percent >= 80 && l.percent < 100)
  const reset = resetsOn(now).toLocaleDateString("en-GB", { day: "numeric", month: "long" })
  if (full.length) {
    const what = full.map(l => l.label.toLowerCase()).join(" and ")
    return {
      level: "full",
      text: `Your company has used this month's ${what}. Everything already recorded is kept. ${full.some(l => l.metric === "storage_bytes") ? "New photos wait until there is room." : `It resets on ${reset}.`}${addonsOn() ? " You can add more under Settings > Billing." : ""}`,
    }
  }
  if (near.length) {
    const l = near[0]
    return { level: "warn", text: `You have used ${l.usedText} of ${l.limitText} of ${l.label.toLowerCase()}${l.metric === "storage_bytes" ? "" : " this month"}. ${l.metric === "storage_bytes" ? "" : `It resets on ${reset}.`}`.trim() }
  }
  return null
}

/**
 * Has this notice already gone out this period? Marks it sent if not. A notice
 * is a ledger row with amount 1, so each admin gets each warning once.
 */
export async function claimNotice(service: any, companyId: string, metric: Metric, level: 80 | 100, now = new Date()): Promise<boolean> {
  const key = `notice:${metric}:${level}`
  const { data } = await service.rpc("add_company_usage", {
    p_company_id: companyId,
    p_period: currentPeriod(now),
    p_metric: key,
    p_delta: 1,
  })
  return Number(data) === 1
}
