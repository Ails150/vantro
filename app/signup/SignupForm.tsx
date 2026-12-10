'use client'

/**
 * Signup. Company name, your name, work email.
 *
 * It used to ask for five (company, your name, email, password, headcount) and
 * then two (email and, on the paid path, company), with the names worked out
 * from the email address. The worked-out names were wrong often enough to show
 * on every email and invoice ("Applyscale8", "Aileen+E2e Admin"), so since
 * 10 Dec 2026 it asks for both. Still no password: signing in is a link.
 */

import { useState } from 'react'
import Link from 'next/link'
import { PLANS, SIGNUP_PLAN, VAT_NOTE, formatPrice, type PaidPlan } from '@/lib/billing'
import { DPA_URL, PRIVACY_URL, TERMS_URL } from '@/lib/legal'

export default function SignupForm({ paidOnly = false, cancelled = false }: { paidOnly?: boolean; cancelled?: boolean }) {
  const [email, setEmail] = useState('')
  // Paid only: which plan. The company name is also what Stripe prints on the invoice.
  const [plan, setPlan] = useState<PaidPlan>('suite')
  const [companyName, setCompanyName] = useState('')
  const [yourName, setYourName] = useState('')
  // Unticked, and it stays unticked until somebody ticks it. A pre-ticked box
  // is not agreement: UK GDPR recital 32 and the Consumer Rights Act both say
  // so, and a signup that pre-ticks it has produced a worthless record at the
  // one moment it was trying to produce a valuable one.
  const [accepted, setAccepted] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [sentTo, setSentTo] = useState<string | null>(null)

  const tier = PLANS[SIGNUP_PLAN]

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    setLoading(true)
    setError('')

    try {
      const res = await fetch('/api/signup/initiate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: email.trim(),
          plan: paidOnly ? plan : SIGNUP_PLAN,
          companyName: companyName.trim(),
          yourName: yourName.trim(),
          // The server checks this again and refuses without it. The checkbox
          // is how a person agrees; this field is only how that fact travels,
          // and anything that can be turned off in a browser cannot be the
          // record that a contract was accepted.
          acceptedTerms: accepted,
        }),
      })
      const data = await res.json()

      if (!res.ok) {
        setError(data.detail ? `${data.error}: ${data.detail}` : data.error)
        setLoading(false)
        return
      }

      // Free signup has no card step and no password, so there is nowhere to
      // send them except their inbox. A paid path would return a checkoutUrl.
      if (data.checkoutUrl) {
        window.location.href = data.checkoutUrl
        return
      }
      setSentTo(email.trim())
    } catch (err: any) {
      setError(err?.message || 'Network error. Please try again.')
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="min-h-screen bg-[#0f1923] flex items-center justify-center px-4 py-12">
      <div className="w-full max-w-sm">
        <div className="text-center mb-8">
          <Link href="/" className="inline-flex items-center gap-2">
            <div className="w-8 h-8 rounded-lg bg-[#00d4a0] flex items-center justify-center">
              <svg width="14" height="14" viewBox="0 0 20 20" fill="none">
                <rect x="2" y="2" width="7" height="7" rx="1.5" fill="#0f1923"/>
                <rect x="11" y="2" width="7" height="7" rx="1.5" fill="#0f1923" opacity="0.7"/>
                <rect x="2" y="11" width="7" height="7" rx="1.5" fill="#0f1923" opacity="0.7"/>
                <rect x="11" y="11" width="7" height="7" rx="1.5" fill="#0f1923" opacity="0.4"/>
              </svg>
            </div>
            <span className="text-xl font-semibold text-white">Van<span className="text-[#00d4a0]">tro</span></span>
          </Link>
          <p className="text-[#4d6478] text-sm mt-2">{paidOnly ? 'Pay monthly. Cancel any time. No contract.' : 'Free. No card. No contract.'}</p>
        </div>

        {sentTo ? (
          <div className="bg-[#1a2635] border border-white/5 rounded-2xl p-8 text-center">
            <div className="w-12 h-12 rounded-full bg-[#00d4a0]/10 flex items-center justify-center mx-auto mb-4">
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#00d4a0" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 7-10 5L2 7"/>
              </svg>
            </div>
            <h1 className="text-lg font-semibold text-white mb-2">Check your email</h1>
            <p className="text-sm text-[#8fa3b8] leading-relaxed">
              We have sent a sign-in link to <span className="text-white">{sentTo}</span>.
              Tap it and you are in — there is no password to set.
            </p>
            <p className="text-xs text-[#4d6478] mt-4">
              Nothing after a minute or two? Check your spam folder, or{' '}
              <button
                onClick={() => { setSentTo(null); setError('') }}
                className="text-[#00d4a0] hover:text-[#00a87e] underline"
              >
                try a different address
              </button>.
            </p>
          </div>
        ) : (
          <div className="bg-[#1a2635] border border-white/5 rounded-2xl p-8">
            <h1 className="text-xl font-semibold text-white mb-6">Create your account</h1>
            {cancelled && paidOnly && (
              <p className="text-sm text-[#8fa3b8] bg-white/5 rounded-lg px-4 py-3 mb-4">Payment was not completed, so nothing has been charged. You can try again below.</p>
            )}
            <form onSubmit={handleSubmit} className="space-y-4">

              <div>
                <label className="block text-sm font-medium text-[#8fa3b8] mb-2">Company name</label>
                <input
                  type="text"
                  value={companyName}
                  onChange={(e) => setCompanyName(e.target.value)}
                  placeholder="Smith Glazing Ltd"
                  autoComplete="organization"
                  required
                  disabled={loading}
                  data-testid="signup-company"
                  className="w-full bg-[#243040] border border-white/5 rounded-xl px-4 py-3 text-white placeholder-[#4d6478] focus:outline-none focus:border-[#00d4a0]/40 text-sm disabled:opacity-60"
                />
              </div>
              <div>
                <label className="block text-sm font-medium text-[#8fa3b8] mb-2">Your name</label>
                <input
                  type="text"
                  value={yourName}
                  onChange={(e) => setYourName(e.target.value)}
                  placeholder="John Smith"
                  autoComplete="name"
                  required
                  disabled={loading}
                  data-testid="signup-name"
                  className="w-full bg-[#243040] border border-white/5 rounded-xl px-4 py-3 text-white placeholder-[#4d6478] focus:outline-none focus:border-[#00d4a0]/40 text-sm disabled:opacity-60"
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-[#8fa3b8] mb-2">Work email</label>
                <input
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="john@smithglazing.com"
                  required
                  disabled={loading}
                  data-testid="signup-email"
                  className="w-full bg-[#243040] border border-white/5 rounded-xl px-4 py-3 text-white placeholder-[#4d6478] focus:outline-none focus:border-[#00d4a0]/40 text-sm disabled:opacity-60"
                />
              </div>


              {paidOnly ? (
                <fieldset className="space-y-2">
                  <legend className="text-xs text-[#4d6478] uppercase tracking-wide mb-1">Your plan</legend>
                  {(['payroll', 'suite'] as PaidPlan[]).map(key => (
                    <label key={key} className={`block rounded-xl p-4 border cursor-pointer ${plan === key ? 'border-[#00d4a0] bg-[#243040]' : 'border-white/5 bg-[#243040]/50'}`}>
                      <input type="radio" name="plan" value={key} checked={plan === key} onChange={() => setPlan(key)} className="sr-only" data-testid={`signup-plan-${key}`} />
                      <span className="flex items-baseline justify-between">
                        <span className="text-white font-semibold">{PLANS[key].name}</span>
                        <span className="text-lg font-bold text-white">{formatPrice(PLANS[key].price)}<span className="text-xs font-normal text-[#8fa3b8]">/month {VAT_NOTE}</span></span>
                      </span>
                      <span className="block text-xs text-[#8fa3b8] mt-1">{PLANS[key].blurb}</span>
                    </label>
                  ))}
                  <p className="text-xs text-[#8fa3b8]">Prices are plus VAT. You pay today by card, then monthly. No free trial. Unlimited workers on both plans. Cancel any time: your records stay downloadable for 30 days after the subscription ends.</p>
                </fieldset>
              ) : (
              <div className="bg-[#243040]/50 border border-[#00d4a0]/20 rounded-xl p-4">
                <p className="text-xs text-[#4d6478] uppercase tracking-wide mb-1">Your plan</p>
                <div className="flex items-baseline justify-between">
                  <span className="text-white font-semibold">{tier.name}</span>
                  <span className="text-2xl font-bold text-white">£0</span>
                </div>
                <p className="text-xs text-[#8fa3b8] mt-1">
                  {tier.blurb} No card needed. Shifts are kept for 5 days on Free.
                  Upgrade from the Billing tab when you want payroll export, QR codes or
                  compliance packs. Cancel any time. No contract. No notice period.
                </p>
              </div>
              )}

              <label className="flex items-start gap-3 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={accepted}
                  onChange={(e) => setAccepted(e.target.checked)}
                  disabled={loading}
                  required
                  data-testid="signup-accept-terms"
                  className="mt-0.5 h-4 w-4 shrink-0 rounded border-white/20 bg-[#243040] text-[#00d4a0] accent-[#00d4a0] focus:outline-none focus:ring-1 focus:ring-[#00d4a0]/40 disabled:opacity-60"
                />
                <span className="text-xs text-[#8fa3b8] leading-relaxed">
                  I have read and accept the{' '}
                  <a href={TERMS_URL} target="_blank" rel="noopener noreferrer" className="text-[#00d4a0] hover:text-[#00a87e] underline">Terms of Service</a>
                  {' '}and the{' '}
                  <a href={DPA_URL} target="_blank" rel="noopener noreferrer" className="text-[#00d4a0] hover:text-[#00a87e] underline">Data Processing Agreement</a>,
                  {' '}and I am authorised to accept them for this company.
                  {' '}
                  <a href={PRIVACY_URL} target="_blank" rel="noopener noreferrer" className="text-[#4d6478] hover:text-[#8fa3b8] underline">Privacy policy</a>.
                </span>
              </label>

              {error && (
                <p className="text-sm text-red-400 bg-red-400/10 border border-red-400/20 rounded-lg px-4 py-3">
                  {error}
                </p>
              )}

              <button
                type="submit"
                // Disabled rather than hidden, and the label above is the only
                // thing that enables it. Somebody who has not ticked it can see
                // exactly what is stopping them.
                disabled={loading || !accepted}
                data-testid="signup-submit"
                className="w-full bg-[#00d4a0] hover:bg-[#00a87e] disabled:opacity-50 disabled:cursor-not-allowed text-[#0f1923] font-semibold rounded-xl py-3 text-sm transition-colors"
              >
                {loading ? (paidOnly ? 'Opening payment…' : 'Setting up…') : (paidOnly ? 'Continue to payment' : 'Create account')}
              </button>

              <p className="text-xs text-[#4d6478] text-center leading-relaxed">
                {paidOnly
                  ? 'No password to invent. Once you have paid, we email you a link that signs you in.'
                  : 'No password to invent. We email you a link that signs you in.'}
              </p>
            </form>
          </div>
        )}

        <p className="text-center text-sm text-[#4d6478] mt-6">
          Already have an account? <Link href="/login" className="text-[#00d4a0] hover:text-[#00a87e]">Sign in</Link>
        </p>
      </div>
    </div>
  )
}
