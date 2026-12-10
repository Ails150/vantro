// lib/debt/fixture-48k.ts
//
// The worked example: a £48,000 contract with a limited company debtor, as at
// 13 November 2026. Every figure is worked by hand in
// tests/unit/debt-interest.spec.ts. All names are invented.
//
// Used by the unit tests, by scripts/debt-example.ts (which renders the example
// PDFs), and as the seed for the [TEST] tenant live check. Not imported by any
// route.

import type { DebtModelInput } from "./model"
import { paymentDates } from "./construction-act"

const app3 = paymentDates("2026-09-15")

export const FIXTURE_48K: DebtModelInput = {
  asOf: "2026-11-13",
  creditor: {
    name: "Example Glazing Ltd",
    address: "Unit 4, Example Park, Leeds LS1 1AA",
    remittance: "Example Glazing Ltd, sort code 00-00-00, account 00000000, reference: your invoice number",
  },
  job: { id: "00000000-0000-4000-8000-00000000j048", name: "Hartley Road, 24 windows and 3 doors", address: "12 Hartley Road, Leeds LS6 2AB" },
  debtor: {
    type: "limited_company",
    companyName: "Sample Build Contractors Ltd",
    companyNumber: "00000001",
    address: "1 Sample Street, Bradford BD1 1AA",
    contactName: "Pat Example",
    email: "accounts@example.invalid",
    phone: "0113 000 0000",
  },
  contract: { valuePence: 4_800_000, date: "2026-06-12", fileSha256: "a".repeat(64), hasOwnInterestClause: false },
  invoices: [
    { id: "i1", number: "INV-1001", issuedOn: "2026-07-01", dueOn: "2026-07-31", amountPence: 2_000_000, fileSha256: "b".repeat(64) },
    { id: "i2", number: "INV-1002", issuedOn: "2026-08-01", dueOn: "2026-08-31", amountPence: 1_600_000, fileSha256: "c".repeat(64) },
    { id: "i3", number: "INV-1003", issuedOn: "2026-09-15", dueOn: null, amountPence: 1_200_000, fileSha256: "d".repeat(64) },
    { id: "i4", number: "INV-1004", issuedOn: "2026-10-20", dueOn: "2026-11-03", amountPence: 325_000, fileSha256: "e".repeat(64) },
  ],
  payments: [
    { id: "p1", invoiceId: "i1", paidOn: "2026-08-20", amountPence: 2_000_000 },
    { id: "p2", invoiceId: "i2", paidOn: "2026-09-15", amountPence: 600_000 },
  ],
  applications: [
    {
      id: "a3", number: 3, appliedOn: "2026-09-15", amountPence: 1_200_000,
      basis: "Stage 3 of 4: frames fitted to rear elevation, 8 of 24 windows, valued at 25% of the contract sum.",
      ...app3, datesSource: app3.source, notices: [],
    },
  ],
  variations: [
    { reference: "V-001", kind: "variation", description: "Two additional bay window units to the front elevation", agreedPence: 240_000, status: "invoiced", signedBy: "Pat Example", signedAt: "2026-09-28" },
    { reference: "D-002", kind: "daywork", description: "Making good a rotten lintel found on removal, 2 operatives x 1 day", agreedPence: 85_000, status: "invoiced", signedBy: "Pat Example", signedAt: "2026-10-06" },
  ],
  auditPack: {
    reference: "VTR-20261113-EXAMPLE0",
    generatedAt: "2026-11-13T09:00:00.000Z",
    merkleRoot: "f".repeat(64),
    evidenceCount: 142,
    signed: true,
    coverage: { created: 128, signedOut: 14, amended: 0, backfill: 0, other: 0 },
    verifyUrl: "https://app.getvantro.com/verify?ref=VTR-20261113-EXAMPLE0",
    createdNow: true,
  },
  companyWording: [],
}
