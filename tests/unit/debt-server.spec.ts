// The Debt Pack's server-side conversions: database rows to the model input,
// contract_value pounds <-> pence, the refusal reasons for issuing, and the
// property the signed manifest depends on (the snapshot survives a JSON / jsonb
// round trip byte for byte under canonicalJson).

import { test, expect } from "@playwright/test"
import { canonicalJson } from "../../lib/audit/manifest"
import { FIXTURE_48K } from "../../lib/debt/fixture-48k"
import { buildDebtModel, snapshot, snapshotSha256, type DebtModelInput } from "../../lib/debt/model"
import {
  applicationFromRow, applicationView, clientPrefill, contractFromJob, creditorFromCompany, dayOf,
  debtorFromJob, debtorName, invoiceFromRow, invoiceView, jobView, missingForIssue, paymentFromRow,
  penceToPounds, poundsToPence, variationFromRow,
} from "../../lib/debt/rows"
import crypto from "crypto"

test.describe("contract_value is numeric pounds", () => {
  test("pounds to pence, from numbers and PostgREST strings", () => {
    expect(poundsToPence(48000)).toBe(4_800_000)
    expect(poundsToPence("48000.00")).toBe(4_800_000)
    expect(poundsToPence("12400.5")).toBe(1_240_050)
    // Float pounds that are not exact in binary still land on the right penny.
    expect(poundsToPence(0.29)).toBe(29)
    expect(poundsToPence(null)).toBeNull()
    expect(poundsToPence("")).toBeNull()
    expect(poundsToPence("abc")).toBeNull()
  })

  test("pence to pounds round-trips", () => {
    for (const p of [0, 1, 29, 99, 4_800_000, 1_240_050, 123_456_789]) {
      expect(poundsToPence(penceToPounds(p))).toBe(p)
    }
    expect(penceToPounds(4_800_000)).toBe(48000)
  })
})

// The fixture, as the database would hold it.
const JOB_ROW = {
  id: FIXTURE_48K.job.id, company_id: "c1", name: FIXTURE_48K.job.name, address: FIXTURE_48K.job.address,
  contract_value: "48000.00", contractor: "Sample Build Contractors", client_id: null,
  debtor_type: "limited_company", debtor_company_name: "Sample Build Contractors Ltd", debtor_company_number: "00000001",
  debtor_address: "1 Sample Street, Bradford BD1 1AA", debtor_contact_name: "Pat Example",
  debtor_email: "accounts@example.invalid", debtor_phone: "0113 000 0000",
  contract_date: "2026-06-12", contract_file_path: "u/c1/202606/debt/x.pdf", contract_file_sha256: "a".repeat(64),
  contract_has_interest_clause: false, pay_due_days: null, pay_final_days: null, pay_less_days: null,
}
const INVOICE_ROWS = FIXTURE_48K.invoices.map(i => ({
  id: i.id, job_id: JOB_ROW.id, number: i.number, issued_on: i.issuedOn, due_on: i.dueOn,
  amount_pence: i.amountPence, file_path: null, file_sha256: i.fileSha256, voided_at: null, void_reason: null,
}))
const PAYMENT_ROWS = FIXTURE_48K.payments.map(p => ({ id: p.id, invoice_id: p.invoiceId, paid_on: p.paidOn, amount_pence: p.amountPence }))
const a = FIXTURE_48K.applications[0]
const APP_ROWS = [{
  id: a.id, job_id: JOB_ROW.id, number: a.number, status: "submitted", applied_on: a.appliedOn, amount_pence: a.amountPence,
  basis: a.basis, due_date: a.dueDate, final_date: a.finalDate, pay_less_deadline: a.payLessDeadline,
  payment_notice_deadline: a.paymentNoticeDeadline, dates_source: a.datesSource,
}]

test.describe("rows to DebtModelInput", () => {
  test("the fixture rebuilt from rows gives the same model", () => {
    const input: DebtModelInput = {
      asOf: FIXTURE_48K.asOf,
      creditor: creditorFromCompany({ name: FIXTURE_48K.creditor.name, address: FIXTURE_48K.creditor.address, remittance_details: FIXTURE_48K.creditor.remittance }),
      job: { id: JOB_ROW.id, name: JOB_ROW.name, address: JOB_ROW.address },
      debtor: debtorFromJob(JOB_ROW),
      contract: contractFromJob(JOB_ROW),
      invoices: INVOICE_ROWS.map(invoiceFromRow),
      payments: PAYMENT_ROWS.map(paymentFromRow),
      applications: APP_ROWS.map(r => applicationFromRow(r, [])),
      variations: FIXTURE_48K.variations,
      auditPack: FIXTURE_48K.auditPack,
      companyWording: [],
    }
    expect(input.debtor).toEqual(FIXTURE_48K.debtor)
    expect(input.contract).toEqual(FIXTURE_48K.contract)
    expect(input.creditor).toEqual(FIXTURE_48K.creditor)
    expect(input.invoices).toEqual(FIXTURE_48K.invoices.map(i => ({ ...i, voided: false })))
    expect(input.payments).toEqual(FIXTURE_48K.payments)
    // The fixture spreads paymentDates() into its application, so it carries a
    // stray `source` key a database row never has; the model does not read it.
    expect(input.applications).toEqual(FIXTURE_48K.applications.map(({ source: _s, ...rest }: any) => rest))

    // Same figures, same signed snapshot (voided:false vs absent is the only
    // difference in the input, and snapshot() normalises it).
    expect(snapshotSha256(buildDebtModel(input))).toBe(snapshotSha256(buildDebtModel(FIXTURE_48K)))
  })

  test("an unknown debtor type is null, blanks are null", () => {
    const d = debtorFromJob({ debtor_type: "charity", debtor_company_name: "  ", debtor_contact_name: " Sam " })
    expect(d.type).toBeNull()
    expect(d.companyName).toBeNull()
    expect(d.contactName).toBe("Sam")
    expect(debtorName(d)).toBe("Sam")
  })

  test("a voided invoice is voided; bigint strings are numbers", () => {
    const inv = invoiceFromRow({ ...INVOICE_ROWS[0], amount_pence: "2000000", voided_at: "2026-11-01T10:00:00Z" })
    expect(inv.voided).toBe(true)
    expect(inv.amountPence).toBe(2_000_000)
  })

  test("notices belong to their application, in date order, and count as received", () => {
    const notices = [
      { id: "n2", application_id: "a3", kind: "pay_less", received_on: "2026-10-01", amount_pence: 500_000, states_sum_and_basis: true, file_sha256: null, created_at: "2" },
      { id: "n1", application_id: "a3", kind: "payment", received_on: "2026-09-20", amount_pence: null, states_sum_and_basis: false, file_sha256: "b".repeat(64), created_at: "1" },
      { id: "nx", application_id: "other", kind: "payment", received_on: "2026-09-19", amount_pence: 1, states_sum_and_basis: false, file_sha256: null, created_at: "0" },
    ]
    const app = applicationFromRow(APP_ROWS[0], notices)
    expect(app.notices).toEqual([
      { kind: "payment", received: true, receivedOn: "2026-09-20", amountPence: null, statesSumAndBasis: false, fileSha256: "b".repeat(64) },
      { kind: "pay_less", received: true, receivedOn: "2026-10-01", amountPence: 500_000, statesSumAndBasis: true, fileSha256: null },
    ])
    expect(applicationView(APP_ROWS[0], notices).notices.map(n => n.id)).toEqual(["n1", "n2"])
  })

  test("variations: the signature's figure wins over approved_value", () => {
    const v = { id: "v1", kind: "variation", number: 1, description: "Two bays", approved_value: "2500.00", status: "invoiced", signed_at: "2026-09-28T09:15:00Z" }
    expect(variationFromRow(v, { signer_name: "Pat Example", agreed_pence: 240_000, decided_at: "2026-09-28T09:15:00Z" }))
      .toEqual({ reference: "VO-001", kind: "variation", description: "Two bays", agreedPence: 240_000, status: "invoiced", signedBy: "Pat Example", signedAt: "2026-09-28" })
    const d = variationFromRow({ ...v, kind: "daywork", number: 12, signed_at: null }, null)
    expect(d.reference).toBe("DW-012")
    expect(d.agreedPence).toBe(250_000)
    expect(d.signedBy).toBeNull()
    expect(d.signedAt).toBeNull()
  })

  test("a timestamp becomes the London calendar day", () => {
    // 23:30 UTC on 30 June is 00:30 on 1 July in London (BST).
    expect(dayOf("2026-06-30T23:30:00Z")).toBe("2026-07-01")
    expect(dayOf("2026-12-31T23:30:00Z")).toBe("2026-12-31")
    expect(dayOf("2026-09-28")).toBe("2026-09-28")
    expect(dayOf(null)).toBeNull()
  })
})

test.describe("views for the admin screen", () => {
  test("job: contract value in pence, debtor fields camelCase", () => {
    const j = jobView(JOB_ROW)
    expect(j.contractValuePence).toBe(4_800_000)
    expect(j.debtorType).toBe("limited_company")
    expect(j.debtorCompanyName).toBe("Sample Build Contractors Ltd")
    expect(j.contractHasInterestClause).toBe(false)
    expect(j.payDueDays).toBeNull()
  })

  test("invoice view carries only its own payments", () => {
    const v = invoiceView(INVOICE_ROWS[1], PAYMENT_ROWS)
    expect(v.payments).toEqual([{ id: "p2", paidOn: "2026-09-15", amountPence: 600_000 }])
  })

  test("client prefill: the client row, else the contractor name, else nothing", () => {
    expect(clientPrefill(JOB_ROW, { name: "Acme", email: "a@b.c", phone: null, address: "1 Road" }))
      .toEqual({ name: "Acme", email: "a@b.c", phone: null, address: "1 Road" })
    expect(clientPrefill(JOB_ROW, null)).toEqual({ name: "Sample Build Contractors", email: null, phone: null, address: null })
    expect(clientPrefill({ ...JOB_ROW, contractor: " " }, null)).toBeNull()
  })
})

test.describe("issuing", () => {
  test("refused without a debtor type, a debtor name or a live invoice", () => {
    expect(missingForIssue(FIXTURE_48K)).toBeNull()
    expect(missingForIssue({ ...FIXTURE_48K, debtor: { ...FIXTURE_48K.debtor, type: null } })).toMatch(/kind of debtor/)
    expect(missingForIssue({ ...FIXTURE_48K, debtor: { ...FIXTURE_48K.debtor, companyName: null, contactName: null } })).toMatch(/name/)
    expect(missingForIssue({ ...FIXTURE_48K, invoices: FIXTURE_48K.invoices.map(i => ({ ...i, voided: true })) })).toMatch(/invoice/)
    expect(missingForIssue({ ...FIXTURE_48K, creditor: { ...FIXTURE_48K.creditor, name: "" } })).toMatch(/company/)
  })

  test("the snapshot survives a JSON round trip unchanged, so the signature over the stored manifest holds", () => {
    const s = snapshot(buildDebtModel(FIXTURE_48K))
    const stored = JSON.parse(JSON.stringify(s))
    expect(canonicalJson(stored)).toBe(canonicalJson(s))
    const sha = crypto.createHash("sha256").update(canonicalJson(stored), "utf8").digest("hex")
    expect(sha).toBe(snapshotSha256(buildDebtModel(FIXTURE_48K)))
  })
})
