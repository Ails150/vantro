// A16. The Debt Pack routes against another company's jobs, invoices and
// payment applications.
//
// Every route under /api/admin/debt takes ids from the request and runs with
// the service role, so each id is checked against the caller's company before
// anything is read or written (lib/ownership.ts). A tenant A admin aims every
// write route, the read, the pack and the letter at tenant B's rows: each must
// be a 404, and tenant B's rows must be exactly as they were. A tenant A
// foreman is refused every write (403). The control shows the legitimate path
// working: an invoice and a part payment on tenant A's own job, and the
// outstanding figure GET works out from them.
//
// REQUIRES supabase/migrations/20261113120000_debt_pack.sql and
// 20261113120100_debt_pack_account_delete.sql to be applied.
//
// CLEAN-UP. job_invoices, job_invoice_payments and payment_notices_received
// refuse DELETE by trigger (they are evidence), and job_invoices.job_id is ON
// DELETE RESTRICT, so the usual "delete what we made" cannot run. afterAll
// calls public.purge_company_debt() -- the account-deletion function -- for
// both test tenants, which removes EVERY debt row in those two tenants, not
// only this spec's. They are test tenants (assertOnlyTestTenants), so that is
// acceptable; never point this at a real company.

import { test, expect } from "@playwright/test"
import {
  assertOnlyTestTenants, baseUrl, createProbe, destroyProbe, serviceClient,
  TENANT_A, TENANT_B, type Probe,
} from "./harness"

assertOnlyTestTenants(TENANT_A.id, TENANT_B.id)

const stamp = () => `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
const probes: Probe[] = []
const jobs: Array<{ id: string; company: string }> = []
let originalPlanA: string | null = null

let adminA: Probe
let foremanA: Probe
let bJob = "", bInvoice = "", bPayment = "", bApplication = ""
const bDebtorName = `[TEST] a16 debtor ${stamp()}`
const bInvoiceNumber = `A16-${stamp()}`

async function probe(company: string, role: string, label: string) {
  const p = await createProbe(company, role, label)
  expect(p, `could not create ${role} probe ${label}`).not.toBeNull()
  probes.push(p!)
  return p!
}

async function insert(table: string, row: Record<string, any>) {
  const { data, error } = await serviceClient().from(table).insert(row).select("id").single()
  if (error) throw new Error(`${table}: ${error.message}`)
  return (data as any).id as string
}

async function job(company: string, extra: Record<string, any> = {}) {
  const id = await insert("jobs", {
    company_id: company, name: `[TEST] a16 job ${stamp()}`, address: "", status: "active", required_trades: [], ...extra,
  })
  jobs.push({ id, company })
  return id
}

function send(request: any, method: "post" | "patch" | "get", path: string, p: Probe, data?: any) {
  const url = `${baseUrl()}${path}`
  const headers: Record<string, string> = { Cookie: p.cookie }
  if (method === "get") return request.get(url, { headers })
  headers["Content-Type"] = "application/json"
  return request[method](url, { headers, data })
}

test.describe.configure({ mode: "serial" })

test.beforeAll(async () => {
  const s = serviceClient()
  // The routes are plan gated (Suite). Tenant A must be on it, or every call
  // would be a 402 and prove nothing about ownership.
  const { data: co } = await s.from("companies").select("plan").eq("id", TENANT_A.id).single()
  originalPlanA = (co as any)?.plan ?? null
  await s.from("companies").update({ plan: "suite" }).eq("id", TENANT_A.id)

  adminA = await probe(TENANT_A.id, "admin", "a16-admin")
  foremanA = await probe(TENANT_A.id, "foreman", "a16-foreman")

  bJob = await job(TENANT_B.id, { debtor_type: "limited_company", debtor_company_name: bDebtorName, contract_value: 10000 })
  bInvoice = await insert("job_invoices", {
    company_id: TENANT_B.id, job_id: bJob, number: bInvoiceNumber, issued_on: "2026-01-01", due_on: "2026-01-31", amount_pence: 500_000,
  })
  bPayment = await insert("job_invoice_payments", {
    company_id: TENANT_B.id, invoice_id: bInvoice, paid_on: "2026-02-01", amount_pence: 100_000,
  })
  // A draft, not submitted: submitted rows need submitted_by, which would tie
  // the row to a user the probe clean-up deletes.
  bApplication = await insert("payment_applications", {
    company_id: TENANT_B.id, job_id: bJob, number: 1, status: "draft",
    applied_on: "2026-01-01", amount_pence: 500_000, basis: "[TEST] a16 valuation",
    due_date: "2026-01-08", final_date: "2026-01-25", pay_less_deadline: "2026-01-18", payment_notice_deadline: "2026-01-13",
    dates_source: { due: "scheme", final: "scheme", payLess: "scheme" },
  })
})

test.afterAll(async () => {
  const s = serviceClient()
  for (const company of [TENANT_A.id, TENANT_B.id]) {
    const { error } = await s.rpc("purge_company_debt", { p_company_id: company })
    if (error) console.error(`[a16] purge_company_debt(${company}) failed: ${error.message}`)
  }
  for (const j of jobs.reverse()) {
    await s.from("audit_packs").delete().eq("job_id", j.id).eq("company_id", j.company)
    await s.from("jobs").delete().eq("id", j.id).eq("company_id", j.company)
  }
  for (const p of probes) await destroyProbe(p)
  if (originalPlanA !== null) await s.from("companies").update({ plan: originalPlanA }).eq("id", TENANT_A.id)
})

test("a tenant A admin gets 404 from every debt route aimed at tenant B, and B is unchanged", async ({ request }) => {
  const s = serviceClient()
  const attacks: Array<{ method: "post" | "patch" | "get"; path: string; data?: any }> = [
    { method: "get", path: `/api/admin/debt?jobId=${bJob}` },
    { method: "patch", path: "/api/admin/debt/job", data: { jobId: bJob, debtorCompanyName: "pwned", contractValuePence: 1 } },
    { method: "post", path: "/api/admin/debt/invoices", data: { jobId: bJob, number: `PWN-${stamp()}`, issuedOn: "2026-02-01", dueOn: null, amountPence: 100 } },
    { method: "post", path: "/api/admin/debt/invoices/void", data: { invoiceId: bInvoice, reason: "pwned" } },
    { method: "post", path: "/api/admin/debt/payments", data: { invoiceId: bInvoice, paidOn: "2026-02-02", amountPence: 1 } },
    { method: "post", path: "/api/admin/debt/applications", data: { jobId: bJob, appliedOn: "2026-02-01", amountPence: 1, basis: "pwned" } },
    { method: "post", path: "/api/admin/debt/notices", data: { applicationId: bApplication, kind: "pay_less", receivedOn: "2026-01-10", amountPence: 0, statesSumAndBasis: true } },
    { method: "post", path: "/api/admin/debt/pack", data: { jobId: bJob } },
    { method: "post", path: "/api/admin/debt/letter", data: { jobId: bJob } },
  ]
  for (const a of attacks) {
    const res = await send(request, a.method, a.path, adminA, a.data)
    expect(res.status(), `${a.method.toUpperCase()} ${a.path}: ${await res.text()}`).toBe(404)
  }

  const { data: j } = await s.from("jobs").select("debtor_company_name, contract_value").eq("id", bJob).single()
  expect((j as any).debtor_company_name, "tenant B's debtor was rewritten").toBe(bDebtorName)
  expect(Number((j as any).contract_value), "tenant B's contract value was rewritten").toBe(10000)

  const { data: invs } = await s.from("job_invoices").select("id, voided_at").eq("job_id", bJob)
  expect(invs?.length, "an invoice was added to tenant B's job").toBe(1)
  expect((invs as any)[0].voided_at, "tenant B's invoice was voided").toBeNull()

  const { data: pays } = await s.from("job_invoice_payments").select("id").eq("invoice_id", bInvoice)
  expect((pays || []).map((p: any) => p.id), "a payment was recorded on tenant B's invoice").toEqual([bPayment])

  const { count: apps } = await s.from("payment_applications").select("id", { count: "exact", head: true }).eq("job_id", bJob)
  expect(apps, "an application was added to tenant B's job").toBe(1)

  const { count: notices } = await s.from("payment_notices_received").select("id", { count: "exact", head: true }).eq("application_id", bApplication)
  expect(notices, "a notice was recorded on tenant B's application").toBe(0)

  const { count: packs } = await s.from("audit_packs").select("id", { count: "exact", head: true }).eq("job_id", bJob)
  expect(packs, "a pack was issued for tenant B's job").toBe(0)

  const { count: letters } = await s.from("audit_log").select("id", { count: "exact", head: true })
    .eq("action", "letter_of_claim_issued").eq("entity_id", bJob)
  expect(letters, "a letter of claim was produced for tenant B's job").toBe(0)
})

test("a tenant A foreman is refused every write, and every read", async ({ request }) => {
  const own = await job(TENANT_A.id)
  const writes: Array<{ method: "post" | "patch"; path: string; data: any }> = [
    { method: "patch", path: "/api/admin/debt/job", data: { jobId: own, debtorCompanyName: "[TEST] foreman" } },
    { method: "patch", path: "/api/admin/debt/company", data: { remittanceDetails: "[TEST] foreman" } },
    { method: "post", path: "/api/admin/debt/invoices", data: { jobId: own, number: `F-${stamp()}`, issuedOn: "2026-02-01", dueOn: null, amountPence: 100 } },
    { method: "post", path: "/api/admin/debt/invoices/void", data: { invoiceId: bInvoice, reason: "x" } },
    { method: "post", path: "/api/admin/debt/payments", data: { invoiceId: bInvoice, paidOn: "2026-02-02", amountPence: 1 } },
    { method: "post", path: "/api/admin/debt/applications", data: { jobId: own, appliedOn: "2026-02-01", amountPence: 1, basis: "x" } },
    { method: "post", path: "/api/admin/debt/notices", data: { applicationId: bApplication, kind: "payment", receivedOn: "2026-01-10", amountPence: null, statesSumAndBasis: false } },
    { method: "post", path: "/api/admin/debt/pack", data: { jobId: own } },
    { method: "post", path: "/api/admin/debt/letter", data: { jobId: own } },
  ]
  for (const w of writes) {
    const res = await send(request, w.method, w.path, foremanA, w.data)
    expect(res.status(), `${w.method.toUpperCase()} ${w.path}: ${await res.text()}`).toBe(403)
  }
  const upload = await request.post(`${baseUrl()}/api/admin/debt/upload`, {
    headers: { Cookie: foremanA.cookie },
    multipart: { kind: "contract", file: { name: "a16.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4\n%a16\n") } },
  })
  expect(upload.status(), await upload.text()).toBe(403)

  const { count } = await serviceClient().from("job_invoices").select("id", { count: "exact", head: true }).eq("job_id", own)
  expect(count, "the foreman's invoice was recorded").toBe(0)

  // Owner's decision, 10 Dec 2026: the Debt Pack is admin only, foremen
  // included, for reading as well as writing. It is money owed and chased.
  const read = await send(request, "get", `/api/admin/debt?jobId=${own}`, foremanA)
  expect(read.status(), await read.text()).toBe(403)
})

test("control: an admin records an invoice and a part payment on their own job, and GET works out what is outstanding", async ({ request }) => {
  const own = await job(TENANT_A.id)

  const patch = await send(request, "patch", "/api/admin/debt/job", adminA, {
    jobId: own, debtorType: "limited_company", debtorCompanyName: "[TEST] a16 own debtor", contractValuePence: 1_234_550,
  })
  expect(patch.status(), await patch.text()).toBe(200)

  const inv = await send(request, "post", "/api/admin/debt/invoices", adminA, {
    jobId: own, number: `OWN-${stamp()}`, issuedOn: "2026-01-01", dueOn: "2026-01-31", amountPence: 100_000,
  })
  expect(inv.status(), await inv.text()).toBe(200)
  const invoiceId = (await inv.json()).invoice.id as string

  const pay = await send(request, "post", "/api/admin/debt/payments", adminA, { invoiceId, paidOn: "2026-02-01", amountPence: 40_000 })
  expect(pay.status(), await pay.text()).toBe(200)

  // The database's own guards come back as 409 with their message.
  const over = await send(request, "post", "/api/admin/debt/payments", adminA, { invoiceId, paidOn: "2026-02-02", amountPence: 70_000 })
  expect(over.status(), await over.text()).toBe(409)
  const voidPaid = await send(request, "post", "/api/admin/debt/invoices/void", adminA, { invoiceId, reason: "[TEST] has payments" })
  expect(voidPaid.status(), await voidPaid.text()).toBe(409)

  const res = await send(request, "get", `/api/admin/debt?jobId=${own}`, adminA)
  expect(res.status(), await res.text()).toBe(200)
  const body = await res.json()
  expect(body.job.contractValuePence).toBe(1_234_550)
  expect(body.job.debtorCompanyName).toBe("[TEST] a16 own debtor")
  expect(body.invoices).toHaveLength(1)
  expect(body.invoices[0].payments).toEqual([expect.objectContaining({ paidOn: "2026-02-01", amountPence: 40_000 })])
  expect(body.model.totals.invoicedPence).toBe(100_000)
  expect(body.model.totals.paidPence).toBe(40_000)
  expect(body.model.totals.outstandingPence).toBe(60_000)
  expect(body.model.totals.overdueCount).toBe(1)
  expect(body.trackerApplies).toBe(true)
})
