"use client"
import { useCallback, useEffect, useState, type ChangeEvent } from "react"
import { PageTransition, PageHeader } from "@/components/ui/Page"
import { Button } from "@/components/ui/Button"
import { Card } from "@/components/ui/Card"
import { formatPence, formatPenceExact } from "@/lib/debt/money"
import { DEBTOR_TYPES, type DebtorType } from "@/lib/debt/interest"
import { longDate } from "@/lib/debt/dates"
import { REVIEW_STATEMENT, TEMPLATE_NOTICE } from "@/lib/legal-notice"

/**
 * Debt recovery: what is overdue, and for one job, everything a solicitor or
 * a court would ask for -- who owes it, on what contract, which invoices, what
 * was paid, and what the Construction Act notices say.
 *
 * Every figure here comes from the server's model. Outstanding, days overdue,
 * interest and the notified sum are never worked out in the browser: a second
 * copy of that arithmetic is how a screen ends up disagreeing with the pack it
 * prints.
 */

// ---------------------------------------------------------------- types

type OverdueInvoice = {
  invoiceId: string
  number: string
  jobId: string
  jobName: string
  debtorName: string | null
  dueOn: string
  dueAgreed: boolean
  daysOverdue: number
  outstandingPence: number
}

type DebtJobSummary = {
  id: string
  name: string
  address: string | null
  debtorType: DebtorType | null
  debtorName: string | null
  outstandingPence: number
  overdueCount: number
}

type Job = {
  id: string
  name: string
  address: string | null
  contractValuePence: number | null
  debtorType: DebtorType | null
  debtorCompanyName: string | null
  debtorCompanyNumber: string | null
  debtorAddress: string | null
  debtorContactName: string | null
  debtorEmail: string | null
  debtorPhone: string | null
  contractDate: string | null
  contractFilePath: string | null
  contractFileSha256: string | null
  contractHasInterestClause: boolean
  payDueDays: number | null
  payFinalDays: number | null
  payLessDays: number | null
}

type InvoiceRow = {
  id: string
  number: string
  issuedOn: string
  dueOn: string | null
  amountPence: number
  voidedAt: string | null
  voidReason: string | null
  filePath: string | null
  payments: Array<{ id: string; paidOn: string; amountPence: number }>
}

type Notice = {
  id: string
  kind: "payment" | "pay_less"
  receivedOn: string | null
  amountPence: number | null
  statesSumAndBasis: boolean
  filePath: string | null
}

type ApplicationRow = {
  id: string
  number: number
  appliedOn: string
  amountPence: number
  basis: string
  dueDate: string
  finalDate: string
  payLessDeadline: string
  paymentNoticeDeadline: string
  datesSource: { due: "contract" | "scheme"; final: "contract" | "scheme"; payLess: "contract" | "scheme" }
  notices: Notice[]
}

type InvoiceState = {
  id: string
  outstandingPence: number
  paidPence: number
  effectiveDueOn: string
  dueAgreed: boolean
  daysOverdue: number
  voided: boolean
}

type ActResult =
  | { outcome: "notified_sum_payable"; notifiedSumPence: number; from: string; payLess?: "none_received" | "received_late" }
  | { outcome: "pay_less_applies"; notifiedSumPence: number; from: string; payLessPence: number }
  | { outcome: "needs_solicitor"; notifiedSumPence: number; from: string; reason: string }
  | { outcome: "not_yet_due"; notifiedSumPence: number; from: string; payLessDeadline: string }

type DebtDetail = {
  job: Job
  clientPrefill: { name: string | null; email: string | null; phone: string | null; address: string | null } | null
  invoices: InvoiceRow[]
  applications: ApplicationRow[]
  trackerApplies: boolean
  model: {
    totals: {
      invoicedPence: number
      paidPence: number
      outstandingPence: number
      overdueCount: number
      overduePence: number
      oldestDaysOverdue: number
    }
    invoiceStates: InvoiceState[]
    interest: {
      basis: { applies: boolean; reason?: string }
      interestPence: number
      compensationPence: number
      rateUnknown: boolean
      lines: unknown[]
    }
    constructionAct: Array<{ applicationId: string; result: ActResult }> | null
    usesCompanyWording: boolean
    claimableTotalPence: number
  }
  letterWording: { wordingSha256: string; reviewed: { byName: string; at: string } | null }
  packs: Array<{ reference: string; generatedAt: string; documentSha256: string }>
}

// ---------------------------------------------------------------- helpers

const input = "mt-1 block w-full rounded-md border border-line-strong bg-canvas px-2 py-1.5 text-sm text-ink"
const label = "block text-xs text-ink-subtle"

type Result<T> = { ok: true; data: T } | { ok: false; error: string }

async function api<T = any>(url: string, method: string, body?: unknown): Promise<Result<T>> {
  try {
    const res = await fetch(url, {
      method,
      headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) return { ok: false, error: data?.error || `Failed (${res.status})` }
    return { ok: true, data: data as T }
  } catch (e: any) {
    return { ok: false, error: e?.message || "Failed" }
  }
}

async function upload(file: File, kind: "contract" | "invoice" | "notice"): Promise<Result<{ path: string; sha256: string }>> {
  try {
    const form = new FormData()
    form.append("file", file)
    form.append("kind", kind)
    const res = await fetch("/api/admin/debt/upload", { method: "POST", body: form })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) return { ok: false, error: data?.error || `Upload failed (${res.status})` }
    return { ok: true, data }
  } catch (e: any) {
    return { ok: false, error: e?.message || "Upload failed" }
  }
}

/** POST, then save the PDF that comes back. Errors arrive as JSON. */
async function downloadPdf(url: string, body: unknown, fallbackName: string): Promise<Result<{ reference: string | null }>> {
  try {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
    if (!res.ok) {
      const data = await res.json().catch(() => ({}))
      return { ok: false, error: data?.error || `Failed (${res.status})` }
    }
    const reference = res.headers.get("X-Debt-Pack-Reference")
    const disposition = res.headers.get("Content-Disposition") || ""
    const named = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition)?.[1]
    const name = named ? decodeURIComponent(named) : reference ? `${reference}.pdf` : fallbackName
    const blob = await res.blob()
    const href = URL.createObjectURL(blob)
    const a = document.createElement("a")
    a.href = href
    a.download = name
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(href), 10_000)
    return { ok: true, data: { reference } }
  } catch (e: any) {
    return { ok: false, error: e?.message || "Failed" }
  }
}

/** "1,234.50" or "£1234.5" to pence, without floating point. Null when not a sum. */
function parsePounds(s: string): number | null {
  const t = s.replace(/[£,\s]/g, "")
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(t)
  if (!m) return null
  return Number(m[1]) * 100 + Number((m[2] || "").padEnd(2, "0"))
}

function poundsField(pence: number | null): string {
  return pence == null ? "" : (pence / 100).toFixed(2)
}

function intOrNull(s: string): number | null {
  const t = s.trim()
  if (!t) return null
  return /^\d+$/.test(t) ? Number(t) : NaN
}

function shortSha(sha: string | null | undefined): string {
  return sha ? `${sha.slice(0, 12)}…` : ""
}

function dateOrDash(d: string | null | undefined): string {
  return d ? longDate(d) : "—"
}

function days(n: number): string {
  return n === 1 ? "1 day" : `${n} days`
}

// ---------------------------------------------------------------- tab

export default function DebtTab() {
  const [jobId, setJobId] = useState<string | null>(null)
  const [wording, setWording] = useState(false)

  return (
    <PageTransition>
      <PageHeader
        title="Debt recovery"
        description="What is overdue, and for each job the record a solicitor will ask for: the debtor, the contract, every invoice and payment, and the notices."
      />
      <TemplateNotice />
      {wording ? (
        <WordingView onBack={() => setWording(false)} />
      ) : jobId ? (
        <JobView jobId={jobId} onBack={() => setJobId(null)} />
      ) : (
        <Overview onOpen={setJobId} onWording={() => setWording(true)} />
      )}
    </PageTransition>
  )
}

function TemplateNotice() {
  return (
    <p className="mb-4 rounded-md border border-line bg-surface px-3 py-2 text-sm text-ink-muted">
      {TEMPLATE_NOTICE}
    </p>
  )
}

// ---------------------------------------------------------------- overview

function Overview({ onOpen, onWording }: { onOpen: (jobId: string) => void; onWording: () => void }) {
  const [overdue, setOverdue] = useState<OverdueInvoice[]>([])
  const [sentence, setSentence] = useState<string | null>(null)
  const [jobs, setJobs] = useState<DebtJobSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      const [o, j] = await Promise.all([
        api<{ sentence: string | null; invoices: OverdueInvoice[] }>("/api/admin/debt/overdue", "GET"),
        api<{ jobs: DebtJobSummary[] }>("/api/admin/debt/jobs", "GET"),
      ])
      if (cancelled) return
      if (!o.ok) setError(o.error)
      else {
        setSentence(o.data.sentence ?? null)
        setOverdue([...(o.data.invoices || [])].sort((a, b) => b.daysOverdue - a.daysOverdue))
      }
      if (j.ok) setJobs(j.data.jobs || [])
      else if (o.ok) setError(j.error)
      setLoading(false)
    })()
    return () => { cancelled = true }
  }, [])

  if (loading) return <div className="py-12 text-center text-ink-subtle">Loading…</div>

  return (
    <div className="space-y-6">
      {error && <p className="text-sm text-danger">{error}</p>}

      <div className="flex flex-wrap items-center gap-3">
        <Button variant="secondary" size="sm" onClick={onWording}>Letter and pack wording</Button>
        <span className="text-xs text-ink-subtle">Vantro&apos;s template, or your own words for any clause.</span>
      </div>

      <Card title="Open a job">
        {jobs.length === 0 ? (
          <p className="text-sm text-ink-subtle">No jobs yet.</p>
        ) : (
          <label className={label}>
            Job
            <select
              className={input}
              value=""
              onChange={e => { if (e.target.value) onOpen(e.target.value) }}
            >
              <option value="">Choose a job…</option>
              {jobs.map(j => (
                <option key={j.id} value={j.id}>
                  {j.name}
                  {j.debtorName ? ` · ${j.debtorName}` : ""}
                  {j.outstandingPence > 0 ? ` · ${formatPence(j.outstandingPence)} outstanding` : ""}
                  {j.overdueCount > 0 ? ` (${j.overdueCount} overdue)` : ""}
                </option>
              ))}
            </select>
          </label>
        )}
      </Card>

      <Card title="Overdue invoices" padded={false}>
        {sentence && <p className="px-4 pb-3 text-sm text-ink">{sentence}</p>}
        {overdue.length === 0 ? (
          <p className="px-4 pb-4 text-sm text-ink-subtle">
            Nothing overdue. Invoices you add on a job appear here once their due date passes.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[640px] text-sm">
              <thead>
                <tr className="border-t border-line text-left text-xs uppercase tracking-wide text-ink-subtle">
                  <th className="px-4 py-2 font-medium">Invoice</th>
                  <th className="px-2 py-2 font-medium">Job</th>
                  <th className="px-2 py-2 font-medium">Debtor</th>
                  <th className="px-2 py-2 font-medium">Due</th>
                  <th className="px-2 py-2 text-right font-medium">Overdue</th>
                  <th className="px-4 py-2 text-right font-medium">Outstanding</th>
                </tr>
              </thead>
              <tbody>
                {overdue.map(r => (
                  <tr
                    key={r.invoiceId}
                    onClick={() => onOpen(r.jobId)}
                    onKeyDown={e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onOpen(r.jobId) } }}
                    tabIndex={0}
                    className="cursor-pointer border-t border-line hover:bg-surface-hover focus-visible:bg-surface-hover focus-visible:outline-none"
                  >
                    <td className="px-4 py-2 font-medium text-ink">{r.number}</td>
                    <td className="px-2 py-2 text-ink">{r.jobName}</td>
                    <td className="px-2 py-2 text-ink-muted">{r.debtorName || "—"}</td>
                    <td className="px-2 py-2 text-ink">
                      {longDate(r.dueOn)}
                      {!r.dueAgreed && <span className="block text-xs text-ink-subtle">not agreed, 30 days</span>}
                    </td>
                    <td className="num px-2 py-2 text-right text-warn">{days(r.daysOverdue)}</td>
                    <td className="num px-4 py-2 text-right font-semibold text-ink">{formatPence(r.outstandingPence)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  )
}

// ---------------------------------------------------------------- job view

function JobView({ jobId, onBack }: { jobId: string; onBack: () => void }) {
  const [detail, setDetail] = useState<DebtDetail | null>(null)
  const [error, setError] = useState<string | null>(null)
  // Bumped on every reload so the forms below re-seed from the saved record.
  const [version, setVersion] = useState(0)

  const load = useCallback(async () => {
    const r = await api<DebtDetail>(`/api/admin/debt?jobId=${encodeURIComponent(jobId)}`, "GET")
    if (!r.ok) { setError(r.error); return }
    setError(null)
    setDetail(r.data)
    setVersion(v => v + 1)
  }, [jobId])

  useEffect(() => { load() }, [load])

  const back = (
    <button onClick={onBack} className="mb-4 text-sm text-ink-muted underline hover:text-ink">
      ← Overdue list
    </button>
  )

  if (!detail) {
    return (
      <div>
        {back}
        {error ? <p className="text-sm text-danger">{error}</p> : <div className="py-12 text-center text-ink-subtle">Loading…</div>}
      </div>
    )
  }

  const { job, model } = detail
  const isHomeowner = job.debtorType === "homeowner_occupier"

  return (
    <div className="space-y-6">
      <div>
        {back}
        <h2 className="text-lg font-semibold text-ink">{job.name}</h2>
        {job.address && <p className="text-sm text-ink-subtle">{job.address}</p>}
        {error && <p className="mt-2 text-sm text-danger">{error}</p>}
      </div>

      <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
        <Figure label="Invoiced" value={formatPence(model.totals.invoicedPence)} />
        <Figure label="Paid" value={formatPence(model.totals.paidPence)} />
        <Figure label="Outstanding" value={formatPence(model.totals.outstandingPence)} tone={model.totals.outstandingPence > 0 ? "warning" : undefined} />
        <Figure
          label="Overdue"
          value={formatPence(model.totals.overduePence)}
          sub={model.totals.overdueCount ? `${model.totals.overdueCount} invoice${model.totals.overdueCount === 1 ? "" : "s"}, oldest ${days(model.totals.oldestDaysOverdue)}` : undefined}
          tone={model.totals.overdueCount > 0 ? "warning" : undefined}
        />
      </div>

      <DebtorSection key={`d${version}`} detail={detail} onSaved={load} />
      <ContractSection key={`c${version}`} job={job} hideTerms={isHomeowner} onSaved={load} />
      <InvoicesSection detail={detail} onChanged={load} />
      <InterestSection detail={detail} />
      {detail.trackerApplies && <ConstructionActSection detail={detail} onChanged={load} />}
      <DocumentsSection detail={detail} onChanged={load} />
    </div>
  )
}

// ---------------------------------------------------------------- a) debtor

function DebtorSection({ detail, onSaved }: { detail: DebtDetail; onSaved: () => void }) {
  const { job, clientPrefill } = detail
  const empty =
    !job.debtorCompanyName && !job.debtorAddress && !job.debtorContactName && !job.debtorEmail && !job.debtorPhone
  const prefilled = empty && !!clientPrefill
  const [f, setF] = useState(() => ({
    debtorType: (job.debtorType || "") as DebtorType | "",
    debtorCompanyName: job.debtorCompanyName || (prefilled ? clientPrefill?.name || "" : ""),
    debtorCompanyNumber: job.debtorCompanyNumber || "",
    debtorAddress: job.debtorAddress || (prefilled ? clientPrefill?.address || "" : ""),
    debtorContactName: job.debtorContactName || "",
    debtorEmail: job.debtorEmail || (prefilled ? clientPrefill?.email || "" : ""),
    debtorPhone: job.debtorPhone || (prefilled ? clientPrefill?.phone || "" : ""),
  }))
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)

  const set = (k: keyof typeof f) => (e: ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => {
    setSaved(false)
    setF(prev => ({ ...prev, [k]: e.target.value }))
  }
  const corporate = f.debtorType === "limited_company" || f.debtorType === "llp"
  const nameLabel = corporate || f.debtorType === "partnership" ? "Company name" : f.debtorType === "homeowner_occupier" ? "Name" : "Name or trading name"

  async function save() {
    setBusy(true)
    setErr(null)
    const blank = (s: string) => (s.trim() ? s.trim() : null)
    const r = await api("/api/admin/debt/job", "PATCH", {
      jobId: job.id,
      debtorType: f.debtorType || null,
      debtorCompanyName: blank(f.debtorCompanyName),
      debtorCompanyNumber: blank(f.debtorCompanyNumber),
      debtorAddress: blank(f.debtorAddress),
      debtorContactName: blank(f.debtorContactName),
      debtorEmail: blank(f.debtorEmail),
      debtorPhone: blank(f.debtorPhone),
    })
    setBusy(false)
    if (!r.ok) { setErr(r.error); return }
    setSaved(true)
    onSaved()
  }

  return (
    <Card title="Debtor">
      {prefilled && (
        <p className="mb-3 rounded-md bg-warn-wash px-3 py-2 text-xs text-warn">
          Filled in from the client record — check before saving.
        </p>
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        <label className={label}>
          Type
          <select className={input} value={f.debtorType} onChange={set("debtorType")}>
            <option value="">Choose…</option>
            {(Object.keys(DEBTOR_TYPES) as DebtorType[]).map(t => (
              <option key={t} value={t}>{DEBTOR_TYPES[t]}</option>
            ))}
          </select>
        </label>
        <label className={label}>
          {nameLabel}
          <input className={input} value={f.debtorCompanyName} onChange={set("debtorCompanyName")} />
        </label>
        <label className={label}>
          Company number{corporate ? " *" : " (limited company or LLP only)"}
          <input
            className={`${input} ${corporate && !f.debtorCompanyNumber.trim() ? "border-warn" : ""}`}
            value={f.debtorCompanyNumber}
            onChange={set("debtorCompanyNumber")}
            placeholder={corporate ? "e.g. 01234567" : ""}
          />
        </label>
        <label className={label}>
          Contact name
          <input className={input} value={f.debtorContactName} onChange={set("debtorContactName")} />
        </label>
        <label className={`${label} sm:col-span-2`}>
          Address{corporate ? " (registered office)" : ""}
          <textarea className={input} rows={3} value={f.debtorAddress} onChange={set("debtorAddress")} />
        </label>
        <label className={label}>
          Email
          <input className={input} type="email" value={f.debtorEmail} onChange={set("debtorEmail")} />
        </label>
        <label className={label}>
          Phone
          <input className={input} type="tel" value={f.debtorPhone} onChange={set("debtorPhone")} />
        </label>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <Button variant="primary" size="sm" disabled={busy} onClick={save}>Save debtor</Button>
        {saved && !err && <span className="text-xs text-ok">Saved</span>}
        {err && <span className="text-sm text-danger">{err}</span>}
      </div>
    </Card>
  )
}

// ---------------------------------------------------------------- b) contract

function ContractSection({ job, hideTerms, onSaved }: { job: Job; hideTerms: boolean; onSaved: () => void }) {
  const [value, setValue] = useState(poundsField(job.contractValuePence))
  const [date, setDate] = useState(job.contractDate || "")
  const [clause, setClause] = useState(!!job.contractHasInterestClause)
  const [dueDays, setDueDays] = useState(job.payDueDays != null ? String(job.payDueDays) : "")
  const [finalDays, setFinalDays] = useState(job.payFinalDays != null ? String(job.payFinalDays) : "")
  const [lessDays, setLessDays] = useState(job.payLessDays != null ? String(job.payLessDays) : "")
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const [fileErr, setFileErr] = useState<string | null>(null)
  const [uploading, setUploading] = useState(false)

  async function save() {
    setErr(null)
    setSaved(false)
    const pence = value.trim() ? parsePounds(value) : null
    if (value.trim() && pence == null) { setErr("Agreed value must be a sum in pounds, like 48000 or 48,000.00"); return }
    const terms = hideTerms ? {} : {
      payDueDays: intOrNull(dueDays),
      payFinalDays: intOrNull(finalDays),
      payLessDays: intOrNull(lessDays),
    }
    if (Object.values(terms).some(v => Number.isNaN(v))) { setErr("Days must be whole numbers"); return }
    setBusy(true)
    const r = await api("/api/admin/debt/job", "PATCH", {
      jobId: job.id,
      contractValuePence: pence,
      contractDate: date || null,
      contractHasInterestClause: clause,
      ...terms,
    })
    setBusy(false)
    if (!r.ok) { setErr(r.error); return }
    setSaved(true)
    onSaved()
  }

  async function onFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    e.target.value = ""
    if (!file) return
    setFileErr(null)
    setUploading(true)
    const up = await upload(file, "contract")
    if (!up.ok) { setUploading(false); setFileErr(up.error); return }
    const r = await api("/api/admin/debt/job", "PATCH", {
      jobId: job.id,
      contractFilePath: up.data.path,
      contractFileSha256: up.data.sha256,
    })
    setUploading(false)
    if (!r.ok) { setFileErr(r.error); return }
    onSaved()
  }

  return (
    <Card title="Contract">
      <div className="grid gap-3 sm:grid-cols-2">
        <label className={label}>
          Agreed value (£)
          <input className={input} inputMode="decimal" value={value} onChange={e => { setSaved(false); setValue(e.target.value) }} placeholder="48,000.00" />
        </label>
        <label className={label}>
          Contract date
          <input className={input} type="date" value={date} onChange={e => { setSaved(false); setDate(e.target.value) }} />
        </label>
      </div>

      <div className="mt-3 text-sm">
        <p className={label}>Signed quote or contract</p>
        {job.contractFilePath ? (
          <p className="mt-1 text-ink">
            Uploaded{" "}
            <span className="font-mono text-xs text-ink-subtle" title={job.contractFileSha256 || undefined}>
              SHA-256 {shortSha(job.contractFileSha256)}
            </span>
          </p>
        ) : (
          <p className="mt-1 text-ink-subtle">Not uploaded yet.</p>
        )}
        <label className="mt-2 inline-flex cursor-pointer items-center gap-2 text-xs text-ink-muted underline hover:text-ink">
          {uploading ? "Uploading…" : job.contractFilePath ? "Replace file" : "Upload PDF or photo"}
          <input type="file" accept="application/pdf,image/jpeg,image/png" className="sr-only" disabled={uploading} onChange={onFile} />
        </label>
        {fileErr && <p className="mt-1 text-sm text-danger">{fileErr}</p>}
      </div>

      <label className="mt-3 flex items-start gap-2 text-sm text-ink">
        <input type="checkbox" className="mt-1" checked={clause} onChange={e => { setSaved(false); setClause(e.target.checked) }} />
        <span>Contract has its own late payment interest clause</span>
      </label>

      {!hideTerms && (
        <div className="mt-4 border-t border-line pt-3">
          <p className="text-sm font-medium text-ink">Construction Act payment terms</p>
          <p className="mt-0.5 text-xs text-ink-subtle">
            Leave blank where the contract says nothing; the Scheme defaults then apply.
          </p>
          <div className="mt-2 grid grid-cols-3 gap-3">
            <label className={label}>
              Days to due date
              <input className={input} inputMode="numeric" value={dueDays} onChange={e => { setSaved(false); setDueDays(e.target.value) }} placeholder="7 (Scheme)" />
            </label>
            <label className={label}>
              Days to final date
              <input className={input} inputMode="numeric" value={finalDays} onChange={e => { setSaved(false); setFinalDays(e.target.value) }} placeholder="17 (Scheme)" />
            </label>
            <label className={label}>
              Pay less days
              <input className={input} inputMode="numeric" value={lessDays} onChange={e => { setSaved(false); setLessDays(e.target.value) }} placeholder="7 (Scheme)" />
            </label>
          </div>
        </div>
      )}

      <div className="mt-3 flex flex-wrap items-center gap-3">
        <Button variant="primary" size="sm" disabled={busy} onClick={save}>Save contract</Button>
        {saved && !err && <span className="text-xs text-ok">Saved</span>}
        {err && <span className="text-sm text-danger">{err}</span>}
      </div>
    </Card>
  )
}

// ---------------------------------------------------------------- c) invoices

function InvoicesSection({ detail, onChanged }: { detail: DebtDetail; onChanged: () => void }) {
  const states = new Map(detail.model.invoiceStates.map(s => [s.id, s]))
  const t = detail.model.totals

  return (
    <Card title="Invoices" padded={false}>
      {detail.invoices.length === 0 ? (
        <p className="px-4 pb-4 text-sm text-ink-subtle">No invoices yet. Add each one you sent, with the PDF.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[680px] text-sm">
            <thead>
              <tr className="border-t border-line text-left text-xs uppercase tracking-wide text-ink-subtle">
                <th className="px-4 py-2 font-medium">Invoice</th>
                <th className="px-2 py-2 font-medium">Issued</th>
                <th className="px-2 py-2 font-medium">Due</th>
                <th className="px-2 py-2 text-right font-medium">Amount</th>
                <th className="px-2 py-2 text-right font-medium">Paid</th>
                <th className="px-2 py-2 text-right font-medium">Outstanding</th>
                <th className="px-4 py-2 text-right font-medium">Overdue</th>
              </tr>
            </thead>
            <tbody>
              {detail.invoices.map(inv => (
                <InvoiceRows key={inv.id} inv={inv} state={states.get(inv.id)} onChanged={onChanged} />
              ))}
              <tr className="border-t border-line-strong font-semibold text-ink">
                <td className="px-4 py-2" colSpan={3}>Total</td>
                <td className="num px-2 py-2 text-right">{formatPence(t.invoicedPence)}</td>
                <td className="num px-2 py-2 text-right">{formatPence(t.paidPence)}</td>
                <td className="num px-2 py-2 text-right">{formatPence(t.outstandingPence)}</td>
                <td className="px-4 py-2" />
              </tr>
            </tbody>
          </table>
        </div>
      )}
      <div className="border-t border-line px-4 py-4">
        <AddInvoiceForm jobId={detail.job.id} onAdded={onChanged} />
      </div>
    </Card>
  )
}

function InvoiceRows({ inv, state, onChanged }: { inv: InvoiceRow; state: InvoiceState | undefined; onChanged: () => void }) {
  const voided = !!inv.voidedAt || !!state?.voided
  const [mode, setMode] = useState<null | "pay" | "void">(null)
  const [paidOn, setPaidOn] = useState("")
  const [amount, setAmount] = useState("")
  const [reason, setReason] = useState("")
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  async function pay() {
    setErr(null)
    const pence = parsePounds(amount)
    if (!paidOn) { setErr("Enter the date it was paid"); return }
    if (pence == null || pence <= 0) { setErr("Enter the amount paid in pounds"); return }
    setBusy(true)
    const r = await api("/api/admin/debt/payments", "POST", { invoiceId: inv.id, paidOn, amountPence: pence })
    setBusy(false)
    if (!r.ok) { setErr(r.error); return }
    setMode(null); setPaidOn(""); setAmount("")
    onChanged()
  }

  async function voidIt() {
    setErr(null)
    if (!reason.trim()) { setErr("Say why it is void"); return }
    setBusy(true)
    const r = await api("/api/admin/debt/invoices/void", "POST", { invoiceId: inv.id, reason: reason.trim() })
    setBusy(false)
    if (!r.ok) { setErr(r.error); return }
    setMode(null); setReason("")
    onChanged()
  }

  const muted = voided ? "text-ink-subtle line-through" : "text-ink"
  return (
    <>
      <tr className={`border-t border-line ${voided ? "opacity-60" : ""}`}>
        <td className={`px-4 py-2 font-medium ${muted}`}>
          {inv.number}
          {inv.filePath && <span className="ml-1 text-xs font-normal text-ink-subtle no-underline">(PDF)</span>}
        </td>
        <td className="px-2 py-2 text-ink">{longDate(inv.issuedOn)}</td>
        <td className="px-2 py-2 text-ink">
          {state ? longDate(state.effectiveDueOn) : dateOrDash(inv.dueOn)}
          {state && !state.dueAgreed && <span className="block text-xs text-ink-subtle">not agreed, 30 days</span>}
        </td>
        <td className={`num px-2 py-2 text-right ${muted}`}>{formatPence(inv.amountPence)}</td>
        <td className="num px-2 py-2 text-right text-ink">{state ? formatPence(state.paidPence) : "—"}</td>
        <td className="num px-2 py-2 text-right font-semibold text-ink">{state ? formatPence(state.outstandingPence) : "—"}</td>
        <td className={`num px-4 py-2 text-right ${state && state.daysOverdue > 0 ? "text-warn" : "text-ink-subtle"}`}>
          {state && state.daysOverdue > 0 ? days(state.daysOverdue) : "—"}
        </td>
      </tr>
      <tr className={voided ? "opacity-60" : ""}>
        <td colSpan={7} className="px-4 pb-3 pt-0 text-xs text-ink-muted">
          {voided && <p className="text-ink-subtle">Void{inv.voidReason ? `: ${inv.voidReason}` : ""}</p>}
          {inv.payments.length > 0 && (
            <ul className="space-y-0.5">
              {inv.payments.map(p => (
                <li key={p.id}>Paid {formatPenceExact(p.amountPence)} on {longDate(p.paidOn)}</li>
              ))}
            </ul>
          )}
          {!voided && (
            <div className="mt-1 flex flex-wrap gap-3">
              <button className="underline hover:text-ink" onClick={() => { setErr(null); setMode(mode === "pay" ? null : "pay") }}>
                Record payment
              </button>
              {inv.payments.length === 0 && (
                <button className="underline hover:text-danger" onClick={() => { setErr(null); setMode(mode === "void" ? null : "void") }}>
                  Void
                </button>
              )}
            </div>
          )}
          {mode === "pay" && (
            <div className="mt-2 flex flex-wrap items-end gap-2">
              <label className={label}>
                Date paid
                <input className={`${input} w-40`} type="date" value={paidOn} onChange={e => setPaidOn(e.target.value)} />
              </label>
              <label className={label}>
                Amount (£)
                <input className={`${input} w-32`} inputMode="decimal" value={amount} onChange={e => setAmount(e.target.value)} />
              </label>
              <Button variant="primary" size="sm" disabled={busy} onClick={pay}>Save payment</Button>
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => setMode(null)}>Cancel</Button>
            </div>
          )}
          {mode === "void" && (
            <div className="mt-2 flex flex-wrap items-end gap-2">
              <label className={`${label} min-w-[14rem] flex-1`}>
                Why is it void? (required)
                <input className={input} value={reason} onChange={e => setReason(e.target.value)} placeholder="e.g. Replaced by INV-104" />
              </label>
              <Button tone="danger" variant="primary" size="sm" disabled={busy || !reason.trim()} onClick={voidIt}>Void invoice</Button>
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => setMode(null)}>Cancel</Button>
            </div>
          )}
          {err && <p className="mt-1 text-sm text-danger">{err}</p>}
        </td>
      </tr>
    </>
  )
}

function AddInvoiceForm({ jobId, onAdded }: { jobId: string; onAdded: () => void }) {
  const [open, setOpen] = useState(false)
  const [number, setNumber] = useState("")
  const [issuedOn, setIssuedOn] = useState("")
  const [dueOn, setDueOn] = useState("")
  const [amount, setAmount] = useState("")
  const [file, setFile] = useState<File | null>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  if (!open) {
    return <Button variant="secondary" size="sm" onClick={() => setOpen(true)}>Add invoice</Button>
  }

  async function add() {
    setErr(null)
    const pence = parsePounds(amount)
    if (!number.trim()) { setErr("Enter the invoice number"); return }
    if (!issuedOn) { setErr("Enter the invoice date"); return }
    if (pence == null || pence <= 0) { setErr("Enter the amount in pounds"); return }
    setBusy(true)
    let fileFields: { filePath?: string; fileSha256?: string } = {}
    if (file) {
      const up = await upload(file, "invoice")
      if (!up.ok) { setBusy(false); setErr(up.error); return }
      fileFields = { filePath: up.data.path, fileSha256: up.data.sha256 }
    }
    const r = await api("/api/admin/debt/invoices", "POST", {
      jobId, number: number.trim(), issuedOn, dueOn: dueOn || null, amountPence: pence, ...fileFields,
    })
    setBusy(false)
    if (!r.ok) { setErr(r.error); return }
    setNumber(""); setIssuedOn(""); setDueOn(""); setAmount(""); setFile(null); setOpen(false)
    onAdded()
  }

  return (
    <div>
      <p className="mb-2 text-sm font-medium text-ink">Add invoice</p>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className={label}>
          Invoice number
          <input className={input} value={number} onChange={e => setNumber(e.target.value)} />
        </label>
        <label className={label}>
          Amount (£)
          <input className={input} inputMode="decimal" value={amount} onChange={e => setAmount(e.target.value)} />
        </label>
        <label className={label}>
          Invoice date
          <input className={input} type="date" value={issuedOn} onChange={e => setIssuedOn(e.target.value)} />
        </label>
        <label className={label}>
          Due date (optional)
          <input className={input} type="date" value={dueOn} onChange={e => setDueOn(e.target.value)} />
          <span className="mt-1 block text-[11px] text-ink-subtle">
            Leave blank if no due date was agreed — the law then treats it as due after 30 days.
          </span>
        </label>
        <label className={`${label} sm:col-span-2`}>
          Invoice file (PDF, JPEG or PNG)
          <input
            type="file"
            accept="application/pdf,image/jpeg,image/png"
            className="mt-1 block w-full text-sm text-ink"
            onChange={e => setFile(e.target.files?.[0] || null)}
          />
        </label>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button variant="primary" size="sm" disabled={busy} onClick={add}>{busy ? "Saving…" : "Save invoice"}</Button>
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => { setOpen(false); setErr(null) }}>Cancel</Button>
        {err && <span className="text-sm text-danger">{err}</span>}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------- d) interest

const NO_INTEREST_REASON: Record<string, string> = {
  consumer_debtor: "Not calculated: the debtor is a homeowner, and the Late Payment Act applies only between businesses.",
  contract_remedy: "Not calculated: the contract has its own late payment interest clause, so that is the remedy rather than the Act.",
  debtor_type_missing: "Not calculated yet: set the debtor type above. The Act applies only between businesses.",
}

function InterestSection({ detail }: { detail: DebtDetail }) {
  const { interest, claimableTotalPence, totals } = detail.model
  return (
    <Card title="Interest and compensation">
      {interest.basis.applies ? (
        <>
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
            <Figure label="Outstanding" value={formatPence(totals.outstandingPence)} />
            <Figure label="Interest claimable" value={formatPence(interest.interestPence)} />
            <Figure label="Compensation claimable" value={formatPence(interest.compensationPence)} />
            <Figure label="Total claimable" value={formatPence(claimableTotalPence)} />
          </div>
          <p className="mt-3 text-xs text-ink-subtle">
            Statutory interest at 8% over Bank Rate under the Late Payment of Commercial Debts (Interest) Act 1998, with fixed
            compensation per invoice. These are claimable figures; whether they are owed is for your solicitor and the court.
          </p>
          {interest.rateUnknown && (
            <p className="mt-2 text-sm text-warn">
              The Bank Rate for at least one invoice's reference date is not on record yet, so its interest is not included above.
            </p>
          )}
        </>
      ) : (
        <p className="text-sm text-ink-muted">
          {NO_INTEREST_REASON[interest.basis.reason || ""] || "Interest is not calculated for this job."}
        </p>
      )}
    </Card>
  )
}

// ---------------------------------------------------------------- e) Construction Act

function ConstructionActSection({ detail, onChanged }: { detail: DebtDetail; onChanged: () => void }) {
  const results = new Map((detail.model.constructionAct || []).map(r => [r.applicationId, r.result]))
  return (
    <Card title="Construction Act">
      <p className="mb-3 text-xs text-ink-subtle">
        Each payment application, the dates that follow from it, and the notices you received. A date tagged “Scheme” comes from
        the Scheme for Construction Contracts because the contract did not set it.
      </p>
      {detail.applications.length === 0 ? (
        <p className="text-sm text-ink-subtle">No applications recorded yet.</p>
      ) : (
        <div className="space-y-4">
          {detail.applications.map(a => (
            <ApplicationCard key={a.id} app={a} result={results.get(a.id)} onChanged={onChanged} />
          ))}
        </div>
      )}
      <div className="mt-4 border-t border-line pt-4">
        <AddApplicationForm jobId={detail.job.id} onAdded={onChanged} />
      </div>
    </Card>
  )
}

function SourceTag({ source }: { source: "contract" | "scheme" | undefined }) {
  if (!source) return null
  return (
    <span className={`ml-1 rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase ${source === "contract" ? "bg-accent-wash text-accent-ink" : "bg-surface-hover text-ink-subtle"}`}>
      {source === "contract" ? "contract" : "Scheme"}
    </span>
  )
}

function Outcome({ result }: { result: ActResult | undefined }) {
  if (!result) return null
  const from = result.from === "payment_notice" ? "from the payment notice" : "from the application, as no valid payment notice was given"
  switch (result.outcome) {
    case "notified_sum_payable":
      return (
        <div className="rounded-md border border-ok/40 bg-ok-wash px-3 py-2">
          <p className="num text-base font-bold text-ok">Notified sum payable: {formatPence(result.notifiedSumPence)}</p>
          <p className="text-xs text-ink-muted">
            Taken {from}.{" "}
            {result.payLess === "received_late" ? "A pay less notice arrived, but after the deadline." : "No pay less notice was received."}
          </p>
        </div>
      )
    case "pay_less_applies":
      return (
        <div className="rounded-md border border-line bg-surface-hover px-3 py-2">
          <p className="text-sm font-semibold text-ink">Pay less notice applies: {formatPence(result.payLessPence)}</p>
          <p className="text-xs text-ink-muted">A valid pay less notice reduced the notified sum of {formatPence(result.notifiedSumPence)}.</p>
        </div>
      )
    case "needs_solicitor":
      return (
        <div className="rounded-md border border-warn/50 bg-warn-wash px-3 py-2">
          <p className="text-sm font-semibold text-warn">Needs a solicitor</p>
          <p className="text-xs text-ink-muted">{result.reason}</p>
        </div>
      )
    case "not_yet_due":
      return (
        <div className="rounded-md border border-line px-3 py-2">
          <p className="text-sm font-semibold text-ink">Not yet due</p>
          <p className="text-xs text-ink-muted">
            The debtor can still serve a pay less notice until {longDate(result.payLessDeadline)}. Notified sum so far:{" "}
            {formatPence(result.notifiedSumPence)}.
          </p>
        </div>
      )
    default:
      return null
  }
}

function ApplicationCard({ app, result, onChanged }: { app: ApplicationRow; result: ActResult | undefined; onChanged: () => void }) {
  return (
    <div className="rounded-lg border border-line bg-surface p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <h3 className="font-semibold text-ink">
          Application {app.number} <span className="font-normal text-ink-subtle">· {longDate(app.appliedOn)}</span>
        </h3>
        <span className="num font-semibold text-ink">{formatPence(app.amountPence)}</span>
      </div>
      <p className="mt-1 whitespace-pre-wrap text-sm text-ink-muted">{app.basis}</p>

      <dl className="mt-3 grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
        <DateFact label="Due date" date={app.dueDate} source={app.datesSource?.due} />
        <DateFact label="Payment notice by" date={app.paymentNoticeDeadline} source={app.datesSource?.due} />
        <DateFact label="Pay less notice by" date={app.payLessDeadline} source={app.datesSource?.payLess} />
        <DateFact label="Final date for payment" date={app.finalDate} source={app.datesSource?.final} />
      </dl>

      <div className="mt-3">
        <p className="text-xs uppercase tracking-wide text-ink-subtle">Notices received</p>
        {app.notices.length === 0 ? (
          <p className="mt-1 text-sm text-ink-subtle">None recorded.</p>
        ) : (
          <ul className="mt-1 space-y-1 text-sm text-ink">
            {app.notices.map(n => (
              <li key={n.id}>
                {n.kind === "payment" ? "Payment notice" : "Pay less notice"}
                {n.receivedOn ? `, received ${longDate(n.receivedOn)}` : ", date not recorded"}
                {n.amountPence != null ? `, ${formatPence(n.amountPence)}` : ""}
                <span className="text-xs text-ink-subtle">
                  {n.statesSumAndBasis ? " · states the sum and how it was calculated" : " · not confirmed to state the sum and basis"}
                  {n.filePath ? " · file attached" : ""}
                </span>
              </li>
            ))}
          </ul>
        )}
        <RecordNoticeForm applicationId={app.id} onAdded={onChanged} />
      </div>

      <div className="mt-3">
        <Outcome result={result} />
      </div>
    </div>
  )
}

function DateFact({ label: l, date, source }: { label: string; date: string; source?: "contract" | "scheme" }) {
  return (
    <div>
      <dt className="text-xs text-ink-subtle">{l}</dt>
      <dd className="text-ink">{dateOrDash(date)}<SourceTag source={source} /></dd>
    </div>
  )
}

function RecordNoticeForm({ applicationId, onAdded }: { applicationId: string; onAdded: () => void }) {
  const [open, setOpen] = useState(false)
  const [kind, setKind] = useState<"payment" | "pay_less">("payment")
  const [receivedOn, setReceivedOn] = useState("")
  const [amount, setAmount] = useState("")
  const [states, setStates] = useState(false)
  const [file, setFile] = useState<File | null>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  if (!open) {
    return (
      <button className="mt-2 text-xs text-ink-muted underline hover:text-ink" onClick={() => setOpen(true)}>
        Record notice
      </button>
    )
  }

  async function add() {
    setErr(null)
    if (!receivedOn) { setErr("Enter the date it was received"); return }
    const pence = amount.trim() ? parsePounds(amount) : null
    if (amount.trim() && pence == null) { setErr("Amount must be in pounds, or left blank if the notice gives none"); return }
    setBusy(true)
    let fileFields: { filePath?: string; fileSha256?: string } = {}
    if (file) {
      const up = await upload(file, "notice")
      if (!up.ok) { setBusy(false); setErr(up.error); return }
      fileFields = { filePath: up.data.path, fileSha256: up.data.sha256 }
    }
    const r = await api("/api/admin/debt/notices", "POST", {
      applicationId, kind, receivedOn, amountPence: pence, statesSumAndBasis: states, ...fileFields,
    })
    setBusy(false)
    if (!r.ok) { setErr(r.error); return }
    setReceivedOn(""); setAmount(""); setStates(false); setFile(null); setOpen(false)
    onAdded()
  }

  return (
    <div className="mt-3 rounded-md border border-line p-3">
      <div className="grid gap-3 sm:grid-cols-3">
        <label className={label}>
          Kind
          <select className={input} value={kind} onChange={e => setKind(e.target.value as "payment" | "pay_less")}>
            <option value="payment">Payment notice</option>
            <option value="pay_less">Pay less notice</option>
          </select>
        </label>
        <label className={label}>
          Date received
          <input className={input} type="date" value={receivedOn} onChange={e => setReceivedOn(e.target.value)} />
        </label>
        <label className={label}>
          Amount (£)
          <input className={input} inputMode="decimal" value={amount} onChange={e => setAmount(e.target.value)} placeholder="Blank if none stated" />
        </label>
      </div>
      <label className="mt-3 flex items-start gap-2 text-sm text-ink">
        <input type="checkbox" className="mt-1" checked={states} onChange={e => setStates(e.target.checked)} />
        <span>
          States the sum and how it was calculated
          <span className="block text-xs text-ink-subtle">Tick only if the notice says both — if unsure, leave it unticked.</span>
        </span>
      </label>
      <label className={`${label} mt-3`}>
        Notice file (PDF, JPEG or PNG)
        <input type="file" accept="application/pdf,image/jpeg,image/png" className="mt-1 block w-full text-sm text-ink" onChange={e => setFile(e.target.files?.[0] || null)} />
      </label>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button variant="primary" size="sm" disabled={busy} onClick={add}>{busy ? "Saving…" : "Save notice"}</Button>
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => { setOpen(false); setErr(null) }}>Cancel</Button>
        {err && <span className="text-sm text-danger">{err}</span>}
      </div>
    </div>
  )
}

function AddApplicationForm({ jobId, onAdded }: { jobId: string; onAdded: () => void }) {
  const [open, setOpen] = useState(false)
  const [appliedOn, setAppliedOn] = useState("")
  const [amount, setAmount] = useState("")
  const [basis, setBasis] = useState("")
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  if (!open) {
    return <Button variant="secondary" size="sm" onClick={() => setOpen(true)}>Add application</Button>
  }

  async function add() {
    setErr(null)
    const pence = parsePounds(amount)
    if (!appliedOn) { setErr("Enter the date you applied"); return }
    if (pence == null || pence <= 0) { setErr("Enter the amount applied for in pounds"); return }
    if (!basis.trim()) { setErr("Say how the sum was calculated"); return }
    setBusy(true)
    const r = await api("/api/admin/debt/applications", "POST", { jobId, appliedOn, amountPence: pence, basis: basis.trim() })
    setBusy(false)
    if (!r.ok) { setErr(r.error); return }
    setAppliedOn(""); setAmount(""); setBasis(""); setOpen(false)
    onAdded()
  }

  return (
    <div>
      <p className="mb-2 text-sm font-medium text-ink">Add application</p>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className={label}>
          Date applied
          <input className={input} type="date" value={appliedOn} onChange={e => setAppliedOn(e.target.value)} />
        </label>
        <label className={label}>
          Amount (£)
          <input className={input} inputMode="decimal" value={amount} onChange={e => setAmount(e.target.value)} />
        </label>
        <label className={`${label} sm:col-span-2`}>
          How it was calculated (required)
          <textarea className={input} rows={3} value={basis} onChange={e => setBasis(e.target.value)} placeholder="e.g. 60% of first fix complete per the agreed schedule, less retention at 5%" />
        </label>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button variant="primary" size="sm" disabled={busy} onClick={add}>{busy ? "Saving…" : "Save application"}</Button>
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => { setOpen(false); setErr(null) }}>Cancel</Button>
        {err && <span className="text-sm text-danger">{err}</span>}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------- f) documents

function DocumentsSection({ detail, onChanged }: { detail: DebtDetail; onChanged: () => void }) {
  const [busy, setBusy] = useState<null | "pack" | "letter">(null)
  const [packErr, setPackErr] = useState<string | null>(null)
  const [letterErr, setLetterErr] = useState<string | null>(null)
  const [reviewOpen, setReviewOpen] = useState(false)
  const [ticked, setTicked] = useState(false)
  const hasPack = detail.packs.length > 0
  const reviewed = detail.letterWording.reviewed

  async function issuePack() {
    setBusy("pack")
    setPackErr(null)
    const r = await downloadPdf("/api/admin/debt/pack", { jobId: detail.job.id }, "debt-pack.pdf")
    setBusy(null)
    if (!r.ok) { setPackErr(r.error); return }
    onChanged()
  }

  async function letter() {
    // Always show the notice first; before the first letter, and whenever the
    // wording has changed since the last review, the tick is required too.
    if (!reviewOpen) { setReviewOpen(true); setTicked(false); return }
    setBusy("letter")
    setLetterErr(null)
    if (!reviewed) {
      const rv = await api("/api/admin/debt/wording/review", "POST", { reviewed: true, wordingSha256: detail.letterWording.wordingSha256 })
      if (!rv.ok) { setBusy(null); setLetterErr(rv.error); onChanged(); return }
    }
    const r = await downloadPdf("/api/admin/debt/letter", { jobId: detail.job.id }, "letter-of-claim.pdf")
    setBusy(null)
    if (!r.ok) { setLetterErr(r.error); onChanged(); return }
    setReviewOpen(false)
    onChanged()
  }

  return (
    <Card title="Documents">
      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-3">
          <Button variant="primary" size="sm" disabled={busy !== null} onClick={issuePack}>
            {busy === "pack" ? "Issuing…" : "Issue Debt Pack"}
          </Button>
          <span className="text-xs text-ink-subtle">A PDF of everything above, with a reference and a SHA-256 fingerprint.</span>
        </div>
        {packErr && <p className="text-sm text-danger">{packErr}</p>}
        <div className="flex flex-wrap items-center gap-3">
          <Button variant="secondary" size="sm" disabled={busy !== null || !hasPack} onClick={letter}>
            {busy === "letter" ? "Preparing…" : "Letter of claim"}
          </Button>
          {!hasPack && <span className="text-xs text-ink-subtle">Issue a Debt Pack first; the letter refers to it.</span>}
        </div>
        {reviewOpen && (
          <div className="space-y-2 rounded-md border border-line bg-surface px-3 py-3 text-sm">
            <p className="font-medium text-ink">{TEMPLATE_NOTICE}</p>
            <p className="text-ink-muted">
              The figures, interest and dates come from the record and cannot be edited in the letter. The wording is
              {detail.model.usesCompanyWording ? " your company's" : " Vantro's template"}; change it under Letter and pack wording.
            </p>
            {reviewed ? (
              <p className="text-xs text-ink-subtle">Wording reviewed by {reviewed.byName}, {packDate(reviewed.at)}.</p>
            ) : (
              <label className="flex items-center gap-2 text-ink">
                <input type="checkbox" checked={ticked} onChange={e => setTicked(e.target.checked)} />
                {REVIEW_STATEMENT}
              </label>
            )}
            <div className="flex flex-wrap gap-2">
              <Button variant="primary" size="sm" disabled={busy !== null || (!reviewed && !ticked)} onClick={letter}>
                {busy === "letter" ? "Preparing…" : "Produce letter"}
              </Button>
              <Button variant="ghost" size="sm" disabled={busy !== null} onClick={() => setReviewOpen(false)}>Cancel</Button>
            </div>
          </div>
        )}
        {letterErr && <p className="text-sm text-danger">{letterErr}</p>}
      </div>

      {hasPack && (
        <div className="mt-4 border-t border-line pt-3">
          <p className="text-xs uppercase tracking-wide text-ink-subtle">Packs issued</p>
          <ul className="mt-1 space-y-1 text-sm">
            {detail.packs.map(p => (
              <li key={p.reference} className="flex flex-wrap gap-x-3 text-ink">
                <span className="font-medium">{p.reference}</span>
                <span className="text-ink-muted">{packDate(p.generatedAt)}</span>
                <span className="font-mono text-xs text-ink-subtle" title={p.documentSha256}>SHA-256 {shortSha(p.documentSha256)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Card>
  )
}

// ---------------------------------------------------------------- wording

type ClauseView = {
  id: string
  inLetter: boolean
  defaultText: string
  placeholders: string[]
  text: string
  source: "vantro" | "company"
  savedByName: string | null
  savedAt: string | null
  history: Array<{ id: string; text: string; savedByName: string | null; savedAt: string }>
}

const CLAUSE_GROUPS: Array<{ title: string; prefix: string }> = [
  { title: "Debt Pack", prefix: "pack." },
  { title: "Letter of claim", prefix: "letter." },
  { title: "Reply form", prefix: "reply." },
]

function WordingView({ onBack }: { onBack: () => void }) {
  const [clauses, setClauses] = useState<ClauseView[] | null>(null)
  const [review, setReview] = useState<{ byName: string; at: string } | null>(null)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    const r = await api<{ clauses: ClauseView[]; letterReview: { reviewed: { byName: string; at: string } | null } }>("/api/admin/debt/wording", "GET")
    if (!r.ok) { setError(r.error); return }
    setClauses(r.data.clauses)
    setReview(r.data.letterReview.reviewed)
  }, [])
  useEffect(() => { load() }, [load])

  return (
    <div className="space-y-6">
      <Button variant="ghost" size="sm" onClick={onBack}>← Back</Button>
      <Card title="Letter and pack wording">
        <p className="text-sm text-ink-muted">
          Vantro&apos;s wording is a starting template. Change any clause to your own words; every version is kept with who
          saved it and when. Words in curly brackets, such as {"{amount}"}, are filled in from the record and must stay.
        </p>
        <p className="mt-2 text-sm text-ink-muted">
          {review
            ? `Letter wording last reviewed by ${review.byName}, ${packDate(review.at)}. Changing any letter clause asks for a new review.`
            : "The letter wording has not been reviewed as it stands. You will be asked to confirm before the next letter."}
        </p>
      </Card>
      {error && <p className="text-sm text-danger">{error}</p>}
      {!clauses && !error && <div className="py-12 text-center text-ink-subtle">Loading…</div>}
      {clauses && CLAUSE_GROUPS.map(g => (
        <Card key={g.prefix} title={g.title}>
          <div className="space-y-5">
            {clauses.filter(c => c.id.startsWith(g.prefix)).map(c => <ClauseEditor key={c.id} clause={c} onSaved={load} />)}
          </div>
        </Card>
      ))}
    </div>
  )
}

function ClauseEditor({ clause, onSaved }: { clause: ClauseView; onSaved: () => void }) {
  const [editing, setEditing] = useState(false)
  const [draftText, setDraftText] = useState(clause.text)
  const [showHistory, setShowHistory] = useState(false)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  async function save(body: Record<string, unknown>) {
    setBusy(true)
    setErr(null)
    const r = await api("/api/admin/debt/wording", "PUT", { clauseId: clause.id, ...body })
    setBusy(false)
    if (!r.ok) { setErr(r.error); return }
    setEditing(false)
    onSaved()
  }

  return (
    <div className="border-b border-line pb-4 last:border-0 last:pb-0">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-xs text-ink-subtle">{clause.id}</span>
        <span className={`rounded px-1.5 py-0.5 text-xs ${clause.source === "company" ? "bg-canvas text-ink" : "text-ink-subtle"}`}>
          {clause.source === "company"
            ? `Your version${clause.savedByName ? `, ${clause.savedByName}` : ""}${clause.savedAt ? `, ${packDate(clause.savedAt)}` : ""}`
            : "Vantro template"}
        </span>
      </div>
      {editing ? (
        <div className="mt-2 space-y-2">
          <textarea className={`${input} min-h-[8rem]`} value={draftText} onChange={e => setDraftText(e.target.value)} />
          <p className="text-xs text-ink-subtle">
            Must keep: {clause.placeholders.length ? clause.placeholders.map(p => `{${p}}`).join(", ") : "no placeholders"}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" size="sm" disabled={busy} onClick={() => save({ text: draftText })}>{busy ? "Saving…" : "Save"}</Button>
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => { setEditing(false); setDraftText(clause.text); setErr(null) }}>Cancel</Button>
          </div>
        </div>
      ) : (
        <p className="mt-1 whitespace-pre-wrap text-sm text-ink">{clause.text}</p>
      )}
      {!editing && (
        <div className="mt-2 flex flex-wrap gap-2">
          <Button variant="secondary" size="sm" onClick={() => { setDraftText(clause.text); setEditing(true) }}>Edit</Button>
          {clause.source === "company" && (
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => save({ restoreDefault: true })}>Restore Vantro template</Button>
          )}
          {clause.history.length > 0 && (
            <Button variant="ghost" size="sm" onClick={() => setShowHistory(h => !h)}>
              {showHistory ? "Hide history" : `History (${clause.history.length})`}
            </Button>
          )}
        </div>
      )}
      {err && <p className="mt-1 text-sm text-danger">{err}</p>}
      {showHistory && (
        <ol className="mt-2 space-y-2 border-l border-line pl-3">
          {clause.history.map(h => (
            <li key={h.id} className="text-xs">
              <p className="text-ink-subtle">{h.savedByName || "Unknown"}, {packDate(h.savedAt)}</p>
              <p className="whitespace-pre-wrap text-ink-muted">{h.text}</p>
            </li>
          ))}
        </ol>
      )}
    </div>
  )
}

function packDate(value: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return longDate(value)
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return value
  return d.toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" })
}

// ---------------------------------------------------------------- bits

function Figure({ label: l, value, sub, tone }: { label: string; value: string; sub?: string; tone?: "warning" }) {
  return (
    <div className="rounded-lg border border-line bg-surface p-4">
      <p className="text-xs uppercase tracking-wide text-ink-subtle">{l}</p>
      <p className={`num mt-1 text-xl font-bold sm:text-2xl ${tone === "warning" ? "text-warn" : "text-ink"}`}>{value}</p>
      {sub && <p className="mt-0.5 text-xs text-ink-subtle">{sub}</p>}
    </div>
  )
}
