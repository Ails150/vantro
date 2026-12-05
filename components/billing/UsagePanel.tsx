'use client'
// components/billing/UsagePanel.tsx
// This month's fair-use figures (lib/usage.ts) on the Billing tab. Shows
// nothing for a company that is not metered. Add-on buttons appear only
// when add-ons are switched on (VANTRO_ADDONS_ON).

import * as React from 'react'

type Line = { metric: string; label: string; used: string; limit: string; percent: number }
type Usage = { lines: Line[]; resetsOn: string; addonsOn: boolean }

export default function UsagePanel({ canBuy, canExport }: { canBuy: boolean; canExport: boolean }) {
  const [usage, setUsage] = React.useState<Usage | null>(null)
  const [busy, setBusy] = React.useState<string | null>(null)
  const [error, setError] = React.useState<string | null>(null)

  React.useEffect(() => {
    fetch('/api/admin/usage').then(r => (r.ok ? r.json() : null)).then(setUsage).catch(() => {})
  }, [])

  if (!usage || usage.lines.length === 0) return null

  async function buy(kind: string) {
    setBusy(kind); setError(null)
    const res = await fetch('/api/billing/addon', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind }) })
    const data = await res.json().catch(() => ({}))
    if (data?.url) { window.location.href = data.url; return }
    setError(data?.error || 'Payment could not be started. Nothing has been charged.')
    setBusy(null)
  }

  const reset = new Date(usage.resetsOn).toLocaleDateString('en-GB', { day: 'numeric', month: 'long' })
  return (
    <section className="mt-8 border-t border-line pt-6" aria-labelledby="usage-title">
      <h2 id="usage-title" className="text-base font-semibold text-ink">This month&apos;s usage</h2>
      <p className="mt-1 text-sm text-ink-muted">Workers are unlimited. These limits reset on {reset}; storage is kept for good. Reaching one never deletes anything.</p>
      <ul className="mt-4 space-y-3">
        {usage.lines.map(l => (
          <li key={l.metric}>
            <div className="flex justify-between text-sm"><span>{l.label}</span><span className="tabular-nums">{l.used} of {l.limit}</span></div>
            <div className="mt-1 h-2 rounded bg-gray-100" role="progressbar" aria-valuenow={Math.min(l.percent, 100)} aria-valuemin={0} aria-valuemax={100} aria-label={l.label}>
              <div className={`h-2 rounded ${l.percent >= 100 ? 'bg-red-500' : l.percent >= 80 ? 'bg-amber-500' : 'bg-teal-500'}`} style={{ width: `${Math.min(l.percent, 100)}%` }} />
            </div>
          </li>
        ))}
      </ul>
      {usage.addonsOn && canBuy && (
        <div className="mt-4 flex flex-wrap gap-2">
          <button onClick={() => buy('video_500')} disabled={busy !== null} className="rounded-lg border border-line px-3 py-2 text-sm font-semibold disabled:opacity-50">{busy === 'video_500' ? 'Opening…' : '+500 video minutes this month, £10'}</button>
          <button onClick={() => buy('storage_100')} disabled={busy !== null} className="rounded-lg border border-line px-3 py-2 text-sm font-semibold disabled:opacity-50">{busy === 'storage_100' ? 'Opening…' : '+100 GB storage, £5'}</button>
        </div>
      )}
      {error && <p className="mt-2 text-sm text-red-600" role="alert">{error}</p>}
      {canExport && (
        <div className="mt-6">
          <h3 className="text-sm font-semibold text-ink">Your records</h3>
          <p className="mt-1 text-sm text-ink-muted">One file with your timesheets, payroll weeks and exports, expenses, leave, workers, jobs, diary, QA, defects, variations and incidents. It opens in Excel.</p>
          <a href="/api/admin/company-export" className="mt-2 inline-block rounded-lg border border-line px-3 py-2 text-sm font-semibold" download>Download all records</a>
        </div>
      )}
    </section>
  )
}
