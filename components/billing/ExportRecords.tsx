'use client'
// components/billing/ExportRecords.tsx
// "Download all records" (lib/export-job.ts): start, watch it build, download.
// A background job builds it every two minutes; this page only shows progress,
// and the admins are emailed when it is ready.

import * as React from 'react'

type Exp = { id: string; state: 'building' | 'ready' | 'failed'; filesDone: number; filesTotal: number; url?: string; expiresOn?: string; readyAt?: string | null }

export default function ExportRecords({ tone = 'light' }: { tone?: 'light' | 'banner' }) {
  const [exp, setExp] = React.useState<Exp | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  React.useEffect(() => {
    fetch('/api/admin/company-export').then(r => (r.ok ? r.json() : null)).then(d => d && setExp(d.export)).catch(() => {})
  }, [])

  // Show progress while it builds. Reading only: the build runs elsewhere.
  React.useEffect(() => {
    if (exp?.state !== 'building') return
    let stop = false
    const tick = async () => {
      const r = await fetch('/api/admin/company-export').catch(() => null)
      const d = r && r.ok ? await r.json().catch(() => null) : null
      if (!stop && d?.export) setExp(d.export)
    }
    const t = setTimeout(tick, 10000)
    return () => { stop = true; clearTimeout(t) }
  }, [exp])

  async function start() {
    setBusy(true); setError(null)
    const r = await fetch('/api/admin/company-export', { method: 'POST' }).catch(() => null)
    const d = r ? await r.json().catch(() => ({})) : {}
    if (d?.export) setExp(d.export)
    else setError(d?.error || 'The download could not be started. Nothing has changed. Try again in a minute.')
    setBusy(false)
  }

  const btn = tone === 'banner'
    ? 'rounded-lg border border-gray-900 text-gray-900 text-sm font-semibold px-4 py-2 disabled:opacity-50'
    : 'rounded-lg border border-line px-3 py-2 text-sm font-semibold disabled:opacity-50'
  const pct = exp && exp.filesTotal ? Math.floor((exp.filesDone / exp.filesTotal) * 100) : 0

  return (
    <div className={tone === 'banner' ? 'flex flex-col gap-1' : 'mt-2'}>
      {exp?.state === 'ready' && exp.url ? (
        <div className="flex flex-wrap items-center gap-2">
          <a href={exp.url} className={btn}>Download all records</a>
          <button onClick={start} disabled={busy} className="text-xs underline text-gray-600">Make a fresh one</button>
        </div>
      ) : exp?.state === 'building' ? (
        <p className="text-sm text-gray-700" role="status">
          {exp.filesTotal
            ? <>Preparing your download: {exp.filesDone} of {exp.filesTotal} files ({pct}%).</>
            : <>Preparing your download. It starts within two minutes.</>}
          {' '}You can leave this page; we will email you when it is ready.
        </p>
      ) : (
        <button onClick={start} disabled={busy} className={btn}>{busy ? 'Starting…' : 'Download all records'}</button>
      )}
      {exp?.state === 'ready' && exp.expiresOn && tone !== 'banner' && (
        <p className="text-xs text-gray-500">Ready. The file is kept until {new Date(exp.expiresOn).toLocaleDateString('en-GB', { day: 'numeric', month: 'long' })}.</p>
      )}
      {error && <p className="text-sm text-red-600" role="alert">{error}</p>}
    </div>
  )
}
