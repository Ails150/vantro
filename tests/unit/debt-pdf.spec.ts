import { test, expect } from "@playwright/test"
import { PDFDocument } from "pdf-lib"
import { FIXTURE_48K } from "../../lib/debt/fixture-48k"
import { buildDebtModel, snapshotSha256 } from "../../lib/debt/model"
import { renderDebtPackPdf } from "../../lib/debt/pack-pdf"
import { letterRoute, renderLetterOfClaimPdf } from "../../lib/debt/letter-pdf"
import type { DebtorType } from "../../lib/debt/interest"
import { EXAMPLE_LETTER_ISSUE, exampleAppendices, examplePackIssue, withDebtorType } from "../../scripts/debt-example"

const pages = async (bytes: Uint8Array) => (await PDFDocument.load(bytes)).getPageCount()

test.describe("Debt Pack PDF", () => {
  test("renders the worked example with every appendix page in it", async () => {
    const model = buildDebtModel(FIXTURE_48K)
    const appendices = await exampleAppendices(FIXTURE_48K)
    expect(appendices).toHaveLength(5) // contract + 4 invoices
    const withApp = await pages(await renderDebtPackPdf(model, examplePackIssue(snapshotSha256(model)), appendices))
    const without = await pages(await renderDebtPackPdf(model, examplePackIssue(snapshotSha256(model)), []))
    // Each one-page appendix adds a divider plus its page.
    expect(withApp - without).toBe(appendices.length * 2)
    expect(without).toBeGreaterThanOrEqual(5)
    expect(without).toBeLessThan(20)
  })

  test("a garbage or unsupported appendix keeps its divider and does not throw", async () => {
    const model = buildDebtModel(FIXTURE_48K)
    const junk = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])
    const base = await pages(await renderDebtPackPdf(model, examplePackIssue("x".repeat(64)), []))
    const bytes = await renderDebtPackPdf(model, examplePackIssue("x".repeat(64)), [
      { title: "Corrupt PDF", contentType: "application/pdf", bytes: junk, sha256: "1".repeat(64) },
      { title: "Corrupt JPEG", contentType: "image/jpeg", bytes: junk, sha256: "2".repeat(64) },
      { title: "Corrupt PNG", contentType: "image/png", bytes: junk, sha256: "3".repeat(64) },
      { title: "Spreadsheet", contentType: "application/vnd.ms-excel", bytes: junk, sha256: "4".repeat(64) },
    ])
    expect(await pages(bytes)).toBe(base + 4)
  })

  test("homeowner pack: no interest lines and no Construction Act section", async () => {
    const home = buildDebtModel(withDebtorType("homeowner_occupier"))
    expect(home.interest.basis.applies).toBe(false)
    expect(home.interest.lines).toHaveLength(0)
    expect(home.constructionAct).toBeNull()
    expect(home.wording.map(w => w.id)).toContain("pack.interest.not_consumer")
    const company = buildDebtModel(FIXTURE_48K)
    const h = await pages(await renderDebtPackPdf(home, examplePackIssue(snapshotSha256(home)), []))
    const c = await pages(await renderDebtPackPdf(company, examplePackIssue(snapshotSha256(company)), []))
    // The Construction Act section (its own page) is gone.
    expect(h).toBeLessThan(c)
  })
})

test.describe("letter of claim PDF", () => {
  test("company, individual and homeowner letters render", async () => {
    const company = await pages(await renderLetterOfClaimPdf(buildDebtModel(FIXTURE_48K), EXAMPLE_LETTER_ISSUE))
    const sole = await pages(await renderLetterOfClaimPdf(buildDebtModel(withDebtorType("sole_trader")), EXAMPLE_LETTER_ISSUE))
    const home = await pages(await renderLetterOfClaimPdf(buildDebtModel(withDebtorType("homeowner_occupier")), EXAMPLE_LETTER_ISSUE))
    expect(company).toBeGreaterThanOrEqual(2) // letter + schedule
    expect(sole).toBeGreaterThan(company - 1) // + reply form
    expect(sole).toBeGreaterThanOrEqual(3)
    expect(home).toBeGreaterThanOrEqual(3)
  })

  test("renders with no debt pack reference and no contract date", async () => {
    const input = { ...FIXTURE_48K, contract: { ...FIXTURE_48K.contract, date: null } }
    const bytes = await renderLetterOfClaimPdf(buildDebtModel(input), { date: "2026-11-13", debtPackReference: null, verifyUrl: null })
    expect(await pages(bytes)).toBeGreaterThanOrEqual(2)
  })

  test("letterRoute maps every debtor type", () => {
    const expected: Record<DebtorType, "company" | "individual"> = {
      limited_company: "company",
      llp: "company",
      sole_trader: "individual",
      partnership: "individual",
      homeowner_occupier: "individual",
    }
    for (const [t, r] of Object.entries(expected)) expect(letterRoute(t as DebtorType), t).toBe(r)
    expect(letterRoute(null)).toBe("individual")
  })
})
