"use client"

import * as React from "react"
import { motion } from "framer-motion"
import { LifeBuoy, Mail, MessageCircle } from "lucide-react"
import { PLANS, PLAN_ORDER, VAT_NOTE, formatPrice } from "@/lib/billing"
import { toPlan, atLeast, historyDays, type Plan } from "@/lib/plan"
import { hasHumanSupport, type SupportContacts } from "@/lib/support"
import { formatIn } from "@/lib/format-time"
import { pilotOn } from "@/lib/pilot"
import UsagePanel from "@/components/billing/UsagePanel"
import { isFieldRole } from "@/lib/roles"
import { PageTransition, PageHeader, Section, Stat } from "@/components/ui/Page"
import { Button } from "@/components/ui/Button"
import { listVariants, itemVariants } from "@/components/ui/motion"

// Billing had no home. The Stripe portal handler had no call site and
// BillingComponents.tsx was imported nowhere at all; the only live surface was
// the trial-expiry PaywallOverlay, which appears when it is already too late.
//
// PaywallOverlay is deliberately NOT opened from here. It takes no onClose, so
// a button that showed it would leave an admin with no way back out. It stays
// the automatic gate the dashboard raises on expiry.

type Props = {
  company: any
  teamMembers: any[]
  /** Read from env on the server. See lib/support.ts. */
  support: SupportContacts
  /** Opens the in-app Support tab, the fallback when no help centre URL is set. */
  onOpenSupportTab: () => void
  onOpenPortal: () => void
}

/**
 * What /api/billing/status says. Absent until it answers, and absent for good
 * if it fails -- every read of it below degrades to saying nothing rather than
 * to guessing.
 */
type BillingStatus = {
  /** 'trialing' | 'active' | 'past_due' | 'cancelled' | ... straight from us. */
  status: string | null
  trialDaysRemaining: number | null
  cancelAtPeriodEnd: boolean
  /** Unix seconds. Renewal day, or the day access stops once cancelling. */
  periodEnd: number | null
}

/** What each plan gets, in the customer's words rather than feature flags. */
const INCLUDES: Record<Plan, string[]> = {
  free: [
    "Geofenced sign in, so hours are verified",
    "Today's board",
    "Invite your team",
    "5 days of history",
  ],
  payroll: [
    "Everything in Free",
    "QR site and worker codes",
    "Manual sign in, for when GPS will not fix",
    "Payroll export, expenses and the scheduler",
    "History kept for good",
  ],
  suite: [
    "Everything in Payroll",
    "Signed compliance audit packs",
    "Defects, QA reviews and sign-off",
    "Site diary with photos, video and issue flags",
    "Subcontractor records",
  ],
}

/** Paid-only: there is no Free plan to point at, so Payroll lists what Free gave. */
const PAID_ONLY_PAYROLL = [
  "Geofenced sign in, so hours are verified",
  "QR site and worker codes, and manual sign in",
  "Payroll export, expenses and the scheduler",
  "Receipt photos read by AI (200 a month)",
  "Unlimited workers, history kept for good",
]

export default function BillingTab({
  company,
  teamMembers,
  support,
  onOpenSupportTab,
  onOpenPortal,
}: Props) {
  const [working, setWorking] = React.useState<Plan | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [billing, setBilling] = React.useState<BillingStatus | null>(null)
  const [confirmingCancel, setConfirmingCancel] = React.useState(false)
  const [cancelBusy, setCancelBusy] = React.useState(false)

  const plan = toPlan(company?.plan)
  const retention = historyDays(plan)
  // Paid only (lib/access.ts): no Free plan to offer or fall back to, no
  // worker limit, and cancelling makes the company read-only, not Free.
  const paidOnly = pilotOn("paidOnlyBilling", company)
  const planOrder = paidOnly ? PLAN_ORDER.filter((p) => p !== "free") : PLAN_ORDER

  // Subscription state lives in Stripe, not in our companies row, so it is read
  // rather than assumed. A failure leaves `billing` null and every line below
  // that depends on it simply does not render.
  React.useEffect(() => {
    if (plan === "free") return
    let alive = true
    ;(async () => {
      try {
        const res = await fetch("/api/billing/status")
        if (!res.ok) return
        const data = await res.json()
        if (!alive) return
        const stripe = data?.subscription?.stripe
        setBilling({
          status: data?.subscription?.status ?? null,
          trialDaysRemaining: data?.subscription?.trialDaysRemaining ?? null,
          cancelAtPeriodEnd: !!stripe?.cancel_at_period_end,
          periodEnd: stripe?.cancel_at ?? stripe?.current_period_end ?? null,
        })
      } catch {}
    })()
    return () => { alive = false }
  }, [plan])

  async function setCancellation(action: "cancel" | "undo") {
    setCancelBusy(true)
    setError(null)
    try {
      const res = await fetch("/api/billing/cancel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        setError(data?.error || "Could not change your cancellation. Try the billing portal.")
        return
      }
      setBilling((prev) => ({
        status: prev?.status ?? null,
        trialDaysRemaining: prev?.trialDaysRemaining ?? null,
        cancelAtPeriodEnd: !!data.cancel_at_period_end,
        periodEnd: data.cancel_at ?? prev?.periodEnd ?? null,
      }))
      setConfirmingCancel(false)
    } catch {
      setError("Could not reach billing. Check your connection and try again.")
    } finally {
      setCancelBusy(false)
    }
  }

  // Counted the same way the limit is enforced on add, so the figure here and
  // the refusal there cannot disagree.
  const activeWorkers = (teamMembers || []).filter(
    (m: any) => (isFieldRole(m.role) || m.role === "foreman") && m.is_active !== false
  ).length

  const installerLimit: number | null = paidOnly ? null : (company?.installer_limit ?? null)
  const overLimit = installerLimit != null && activeWorkers > installerLimit

  // Trial days, renewal date and payment trouble all used to live on
  // /admin/settings. They are one sentence, not a second page.
  const subscriptionLine = (() => {
    if (plan === "free") return null
    if (!billing) return null
    if (billing.cancelAtPeriodEnd) {
      return `Cancelled. Access ends ${formatEndDate(billing.periodEnd)}.`
    }
    if (billing.status === "trial" || billing.status === "trialing") {
      return billing.trialDaysRemaining != null
        ? `Trial, ${billing.trialDaysRemaining} ${billing.trialDaysRemaining === 1 ? "day" : "days"} left.`
        : "On trial."
    }
    if (billing.status === "past_due") {
      return "Payment failed. Update your card in the billing portal to avoid losing access."
    }
    if (billing.periodEnd) return `Renews ${formatEndDate(billing.periodEnd)}.`
    return null
  })()

  async function choose(next: Plan) {
    if (next === plan) return
    setWorking(next)
    setError(null)
    try {
      const res = await fetch("/api/billing/upgrade", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ newPlan: next }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        setError(data?.error || "Could not change plan. Try again, or use the billing portal.")
        return
      }
      if (data?.url) {
        window.location.href = data.url
        return
      }
      window.location.reload()
    } catch {
      setError("Could not reach billing. Check your connection and try again.")
    } finally {
      setWorking(null)
    }
  }

  return (
    <PageTransition>
      <PageHeader
        title="Billing"
        description="Your plan, what it covers, and where the invoices live."
        actions={
          plan === "free" ? null : (
            <Button variant="secondary" size="sm" onClick={onOpenPortal}>
              Manage billing
            </Button>
          )
        }
      />

      {paidOnly && <UsagePanel canBuy={plan === "suite"} canExport />}

      <div className="grid grid-cols-2 gap-6 border-t border-line pt-6 md:grid-cols-3">
        <Stat
          label="Plan"
          value={PLANS[plan].name}
          hint={plan === "free" ? "No card on file" : `${formatPrice(PLANS[plan].price)}/month${paidOnly ? ` ${VAT_NOTE}` : ""}`}
        />
        <Stat
          label="Workers"
          value={installerLimit ? `${activeWorkers} / ${installerLimit}` : activeWorkers}
          hint={
            overLimit
              ? "Over your plan limit"
              : installerLimit
                ? "Active, against your limit"
                : "Active on the app"
          }
        />
        <Stat
          label="History"
          value={retention === null ? "Kept" : `${retention} days`}
          hint={retention === null ? "No time limit" : "Older shifts are deleted nightly"}
        />
      </div>

      {/* One line for the state of the subscription: what it is doing, and the
          next date that matters. This and the plan cards below are the only
          place either is stated -- /admin/settings used to say it all a second
          time, in a second style, reading a tier shape the plan migration had
          already made obsolete. */}
      {subscriptionLine && <p className="mt-4 text-sm text-ink-muted">{subscriptionLine}</p>}

      {plan === "free" && (
        <div className="mt-6 rounded-md border border-warn/30 bg-warn-wash p-4">
          <p className="text-sm text-ink">Shifts older than {retention} days are deleted.</p>
          <p className="mt-1 text-xs text-ink-muted">
            Sign in is already checked against the site boundary on Free. What a paid plan
            adds is keeping the record: nothing is deleted, and the hours go out as payroll.
          </p>
        </div>
      )}

      <Section title="Plans" className="mt-8">
        {/* Said next to the prices, because this is the objection the prices
            raise. It is also true: cancelling is one button below, it takes
            effect at the end of the period already paid for, and nothing is
            deleted when it does. */}
        <p className="-mt-2 mb-4 text-sm text-ink-muted">
          Cancel any time. No contract. No notice period.
        </p>
        {error && <p className="mb-3 text-sm text-danger">{error}</p>}
        <motion.ul
          initial="hidden"
          animate="visible"
          variants={listVariants}
          className={"grid gap-4 " + (planOrder.length === 2 ? "md:grid-cols-2" : "md:grid-cols-3")}
        >
          {planOrder.map((key) => {
            const tier = PLANS[key]
            const isCurrent = key === plan
            // A move down is a real decision with data loss behind it (free
            // deletes history), so it goes through the portal rather than a
            // one-tap button on a card.
            const isDowngrade = !atLeast(key, plan) && !isCurrent
            return (
              <motion.li
                key={key}
                variants={itemVariants}
                className={
                  "rounded-md border p-4 transition-colors duration-fast ease-out " +
                  (isCurrent ? "border-accent bg-accent-wash" : "border-line hover:bg-surface-hover")
                }
              >
                <div className="flex items-baseline justify-between gap-2">
                  <p className="text-sm font-medium text-ink">{tier.name}</p>
                  {isCurrent && (
                    <span className="text-[11px] font-medium text-accent-ink">Current</span>
                  )}
                </div>
                <p className="num mt-2 text-2xl text-ink">{formatPrice(tier.price)}</p>
                <p className="mt-0.5 text-xs text-ink-muted">
                  {tier.price === 0 ? "no card needed" : paidOnly ? `per month ${VAT_NOTE}` : "per month"}
                </p>

                <ul className="mt-3 space-y-1.5">
                  {(paidOnly && key === "payroll" ? PAID_ONLY_PAYROLL : INCLUDES[key]).map((line) => (
                    <li key={line} className="flex gap-2 text-xs text-ink-muted">
                      <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-ink-subtle" />
                      <span>{line}</span>
                    </li>
                  ))}
                </ul>

                <div className="mt-4">
                  {isCurrent ? (
                    <Button variant="ghost" size="sm" disabled className="w-full">
                      On this plan
                    </Button>
                  ) : isDowngrade ? (
                    <Button variant="ghost" size="sm" className="w-full" onClick={onOpenPortal}>
                      Change in portal
                    </Button>
                  ) : (
                    <Button
                      variant="primary"
                      size="sm"
                      className="w-full"
                      disabled={!!working}
                      onClick={() => choose(key)}
                    >
                      {working === key ? "Opening…" : `Upgrade to ${tier.name}`}
                    </Button>
                  )}
                </div>
              </motion.li>
            )
          })}
        </motion.ul>
      </Section>

      <Section title="Support" className="mt-8">
        {hasHumanSupport(plan) ? (
          <div className="space-y-3">
            <p className="text-sm text-ink">
              You are on {PLANS[plan].name}, so you get a person rather than a form.
            </p>
            <div className="flex flex-wrap items-center gap-2">
              {support.whatsappUrl ? (
                <a
                  href={support.whatsappUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex h-8 items-center gap-2 rounded-md border border-line-strong bg-canvas px-3 text-[13px] font-medium text-ink transition-colors duration-fast ease-out hover:bg-surface-hover"
                >
                  <MessageCircle size={14} className="text-accent-ink" />
                  Support: WhatsApp {support.whatsappName}
                </a>
              ) : null}
              <a
                href={"mailto:" + support.email}
                className="inline-flex h-8 items-center gap-2 rounded-md border border-line-strong bg-canvas px-3 text-[13px] font-medium text-ink transition-colors duration-fast ease-out hover:bg-surface-hover"
              >
                <Mail size={14} className="text-ink-subtle" />
                {support.email}
              </a>
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            <p className="text-sm text-ink-muted">
              Free plans use the help centre. Payroll and Suite get WhatsApp and email
              straight to a person.
            </p>
            <div>
              {support.helpUrl ? (
                <a
                  href={support.helpUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex h-8 items-center gap-2 rounded-md border border-line-strong bg-canvas px-3 text-[13px] font-medium text-ink transition-colors duration-fast ease-out hover:bg-surface-hover"
                >
                  <LifeBuoy size={14} className="text-ink-subtle" />
                  Help centre
                </a>
              ) : (
                <Button variant="secondary" size="sm" onClick={onOpenSupportTab}>
                  Help centre
                </Button>
              )}
            </div>
          </div>
        )}
      </Section>

      {plan !== "free" && (
        <Section title="Invoices and payment method" className="mt-8">
          <p className="text-sm text-ink-muted">
            Card details, invoices and receipts are held by Stripe.
          </p>
          <div className="mt-3">
            <Button variant="secondary" size="sm" onClick={onOpenPortal}>
              Open billing portal
            </Button>
          </div>
        </Section>
      )}

      {/* Cancelling is last, and it is a plain button rather than a buried
          portal link. One confirmation, and it says exactly what happens:
          nothing stops today, nothing is deleted, and it can be undone. */}
      {plan !== "free" && (
        <Section title="Cancel" className="mt-8">
          {billing?.cancelAtPeriodEnd ? (
            <div className="space-y-3">
              <p className="text-sm text-ink">
                Cancelled. {PLANS[plan].name} runs until{" "}
                <span className="num">{formatEndDate(billing.periodEnd)}</span>, then{" "}
                {paidOnly
                  ? "Vantro becomes read-only for this company. Every record is kept and can be downloaded, and resubscribing brings everything back."
                  : "this company moves to Free. Your jobs, people and history stay where they are."}
              </p>
              <Button
                variant="secondary"
                size="sm"
                disabled={cancelBusy}
                onClick={() => setCancellation("undo")}
              >
                {cancelBusy ? "Working…" : "Keep my plan"}
              </Button>
            </div>
          ) : confirmingCancel ? (
            <div className="rounded-md border border-line-strong bg-surface p-4">
              <p className="text-sm font-medium text-ink">Cancel {PLANS[plan].name}?</p>
              <ul className="mt-2 space-y-1.5">
                {[
                  "You keep " + PLANS[plan].name + " until " + formatEndDate(billing?.periodEnd) + ", the period you have already paid for.",
                  "There is no notice period and no cancellation fee.",
                  paidOnly
                    ? "After that Vantro is read-only for this company: nothing new can be recorded, every record can still be opened and downloaded."
                    : "After that this company moves to Free. Nothing is deleted.",
                  "You can undo this at any point before then.",
                ].map((line) => (
                  <li key={line} className="flex gap-2 text-xs text-ink-muted">
                    <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-ink-subtle" />
                    <span>{line}</span>
                  </li>
                ))}
              </ul>
              <div className="mt-4 flex flex-wrap gap-2">
                <Button
                  variant="primary"
                  tone="danger"
                  size="sm"
                  disabled={cancelBusy}
                  onClick={() => setCancellation("cancel")}
                >
                  {cancelBusy ? "Cancelling…" : "Yes, cancel at period end"}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={cancelBusy}
                  onClick={() => setConfirmingCancel(false)}
                >
                  Keep my plan
                </Button>
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              <p className="text-sm text-ink-muted">
                Cancel any time. No contract, no notice period. You keep{" "}
                {PLANS[plan].name} until the end of the period you have paid for, then{" "}
                {paidOnly
                  ? "Vantro becomes read-only for this company, with every record kept and downloadable."
                  : "this company moves to Free with all of its data intact."}
              </p>
              <Button variant="secondary" size="sm" onClick={() => setConfirmingCancel(true)}>
                Cancel plan
              </Button>
            </div>
          )}
        </Section>
      )}
    </PageTransition>
  )
}

/** Stripe gives unix seconds. An unknown date must not print "Invalid Date". */
function formatEndDate(unixSeconds: number | null | undefined): string {
  if (!unixSeconds) return "the end of your billing period"
  return formatIn(unixSeconds * 1000, { day: "numeric", month: "long", year: "numeric" })
}
