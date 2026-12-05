'use client'
// components/billing/AccessGate.tsx
// What a company that is not paying sees, under the paid-only model
// (lib/access.ts). Replaces the old trial paywall for pilot companies.
//
//   needs_subscription  a plan picker that cannot be dismissed: there is no Free plan
//   payment_failed      a banner with "Update card"; everything still works
//   cancelled           a banner: read-only, everything kept, resubscribe
//
// Every message ends in something the reader can do. None says "contact us".

import { useState } from 'react'
import { PLANS, VAT_NOTE, formatPrice, type PaidPlan } from '@/lib/billing'
import type { Access } from '@/lib/access'

type Props = {
  access: Access
  isOwner: boolean
  companyName?: string
  /** ISO date the data will be deleted, when a retention period is set. */
  deleteOn?: string | null
}

async function postJson(url: string, body?: unknown) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: res.status, data: await res.json().catch(() => ({})) }
}

export default function AccessGate({ access, isOwner, companyName, deleteOn }: Props) {
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  if (access === 'active' || access === 'legacy') return null

  async function subscribe(tier: PaidPlan) {
    setBusy(tier); setError(null)
    const { data } = await postJson('/api/billing/upgrade', { newPlan: tier })
    if (data?.url) { window.location.href = data.url; return }
    if (data?.success) { window.location.reload(); return }
    if (data?.updateCard) { await updateCard(); return }
    setError(data?.error || 'Payment could not be started. Nothing has been charged. Please try again in a minute.')
    setBusy(null)
  }

  async function updateCard() {
    setBusy('card'); setError(null)
    const { data } = await postJson('/api/billing/portal')
    if (data?.url) { window.location.href = data.url; return }
    setError(data?.error || 'The card page could not be opened. Nothing has changed. Please try again in a minute.')
    setBusy(null)
  }

  const plans = (['payroll', 'suite'] as PaidPlan[]).map(key => (
    <button
      key={key}
      onClick={() => subscribe(key)}
      disabled={busy !== null}
      className="text-left p-5 rounded-xl border-2 border-gray-200 bg-white hover:border-teal-400 transition-all disabled:opacity-50 disabled:cursor-not-allowed"
    >
      <div className="font-semibold text-lg text-gray-900">{PLANS[key].name}</div>
      <div className="text-2xl font-bold text-gray-900 mt-1">
        {formatPrice(PLANS[key].price)}<span className="text-sm font-normal text-gray-500">/month {VAT_NOTE}</span>
      </div>
      <div className="text-sm text-gray-500 mt-2">{PLANS[key].blurb}</div>
      <div className="text-xs text-teal-600 font-semibold mt-3">{busy === key ? 'Opening payment…' : 'Choose ' + PLANS[key].name + ' →'}</div>
    </button>
  ))

  if (access === 'needs_subscription') {
    return (
      <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm" role="dialog" aria-modal="true" aria-labelledby="access-title">
        <div className="bg-white rounded-3xl max-w-2xl w-full p-8 shadow-2xl">
          <h1 id="access-title" className="text-2xl font-bold text-gray-900 mb-2 text-center">Choose a plan to start using Vantro</h1>
          <p className="text-gray-600 text-center mb-6">
            {companyName ? `${companyName} does` : 'Your company does'} not have a subscription yet. Pay monthly, cancel any time.
            {' '}Anything already recorded is kept.
          </p>
          {isOwner ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mb-4">{plans}</div>
          ) : (
            <p className="text-center text-gray-700 mb-4">An admin of your company can choose a plan when they sign in.</p>
          )}
          {error && <p className="text-sm text-red-600 text-center" role="alert">{error}</p>}
        </div>
      </div>
    )
  }

  const deleteLine = deleteOn
    ? ` Unless you resubscribe, it will be deleted on ${new Date(deleteOn).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })}.`
    : ''

  return (
    <div
      className={`w-full border-b px-4 py-3 ${access === 'payment_failed' ? 'bg-amber-50 border-amber-200' : 'bg-red-50 border-red-200'}`}
      role="status"
    >
      <div className="max-w-6xl mx-auto flex flex-col sm:flex-row sm:items-center gap-3">
        <div className="flex-1 text-sm text-gray-900">
          {access === 'payment_failed' ? (
            <><strong>Your last payment did not go through.</strong> Everything still works. Update the card so your subscription carries on.</>
          ) : (
            <><strong>Your subscription has ended, so Vantro is read-only.</strong> Every record is kept and can be opened and downloaded.{deleteLine} Resubscribe to carry on recording.</>
          )}
          {error && <span className="block text-red-600 mt-1" role="alert">{error}</span>}
        </div>
        {isOwner ? (
          access === 'payment_failed' ? (
            <button onClick={updateCard} disabled={busy !== null} className="shrink-0 rounded-lg bg-gray-900 text-white text-sm font-semibold px-4 py-2 disabled:opacity-50">
              {busy === 'card' ? 'Opening…' : 'Update card'}
            </button>
          ) : (
            <div className="flex flex-wrap gap-2 shrink-0">
              <a href="/api/admin/company-export" download className="rounded-lg border border-gray-900 text-gray-900 text-sm font-semibold px-4 py-2">Download all records</a>
              {(['payroll', 'suite'] as PaidPlan[]).map(key => (
                <button key={key} onClick={() => subscribe(key)} disabled={busy !== null} className="rounded-lg bg-gray-900 text-white text-sm font-semibold px-4 py-2 disabled:opacity-50">
                  {busy === key ? 'Opening…' : `Resubscribe: ${PLANS[key].name} ${formatPrice(PLANS[key].price)}/mo ${VAT_NOTE}`}
                </button>
              ))}
            </div>
          )
        ) : (
          <span className="text-sm text-gray-600 shrink-0">An admin can fix this under Settings &gt; Billing.</span>
        )}
      </div>
    </div>
  )
}
