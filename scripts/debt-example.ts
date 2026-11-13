// scripts/debt-example.ts
//
// Renders the worked example (lib/debt/fixture-48k.ts) as PDFs, so the layout
// can be looked at without a database:
//
//   npx tsx scripts/debt-example.ts <output-dir>
//
// Run from the repo root: the PDF fonts are read from ./assets/fonts.
//
// Writes debt-pack-48k.pdf, letter-company-48k.pdf, letter-individual-48k.pdf,
// letter-homeowner-48k.pdf and debt-pack-homeowner-48k.pdf.
//
// The appendices are stand-ins generated here, each clearly titled SAMPLE. They
// are given the fixture's file hashes so the schedule can name the appendix
// that holds each document; the stand-in bytes do not, of course, hash to them.

import fs from "fs"
import path from "path"
import { PDFDocument, StandardFonts, rgb } from "pdf-lib"
import { FIXTURE_48K } from "../lib/debt/fixture-48k"
import { buildDebtModel, snapshotSha256, type DebtModelInput } from "../lib/debt/model"
import { renderDebtPackPdf, type Appendix, type PackIssue } from "../lib/debt/pack-pdf"
import { renderLetterOfClaimPdf, type LetterIssue } from "../lib/debt/letter-pdf"

const REF = "VTR-20261113-DEBTEX01"

export async function samplePdf(title: string): Promise<Uint8Array> {
  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.HelveticaBold)
  const page = doc.addPage([595.28, 841.89])
  page.drawRectangle({ x: 40, y: 40, width: 515.28, height: 761.89, borderColor: rgb(0.6, 0.6, 0.6), borderWidth: 2 })
  page.drawText(title, { x: 60, y: 600, size: 16, font, color: rgb(0.4, 0.4, 0.4) })
  return doc.save()
}

export async function exampleAppendices(input: DebtModelInput): Promise<Appendix[]> {
  const out: Appendix[] = []
  if (input.contract.fileSha256) {
    out.push({
      title: "SAMPLE — stands in for the signed contract",
      contentType: "application/pdf",
      bytes: await samplePdf("SAMPLE - stands in for the signed contract"),
      sha256: input.contract.fileSha256,
    })
  }
  for (const inv of input.invoices) {
    if (!inv.fileSha256) continue
    out.push({
      title: `SAMPLE — stands in for invoice ${inv.number}`,
      contentType: "application/pdf",
      bytes: await samplePdf(`SAMPLE - stands in for invoice ${inv.number}`),
      sha256: inv.fileSha256,
    })
  }
  return out
}

export function examplePackIssue(sha: string): PackIssue {
  return {
    reference: REF,
    issuedAt: `${FIXTURE_48K.asOf}T09:00:00.000Z`,
    snapshotSha256: sha,
    merkleRoot: "0".repeat(64),
    signed: false,
    evidenceCount: 0,
    verifyUrl: `https://app.getvantro.com/verify?ref=${REF}`,
  }
}

export const EXAMPLE_LETTER_ISSUE: LetterIssue = {
  date: FIXTURE_48K.asOf,
  debtPackReference: REF,
  verifyUrl: `https://app.getvantro.com/verify?ref=${REF}`,
}

export function withDebtorType(type: DebtModelInput["debtor"]["type"]): DebtModelInput {
  return { ...FIXTURE_48K, debtor: { ...FIXTURE_48K.debtor, type } }
}

async function main() {
  const dir = process.argv[2]
  if (!dir) {
    console.error("usage: npx tsx scripts/debt-example.ts <output-dir>")
    process.exit(2)
  }
  fs.mkdirSync(dir, { recursive: true })
  const write = (name: string, bytes: Uint8Array) => {
    fs.writeFileSync(path.join(dir, name), bytes)
    console.log(`wrote ${path.join(dir, name)} (${bytes.length} bytes)`)
  }

  const model = buildDebtModel(FIXTURE_48K)
  const appendices = await exampleAppendices(FIXTURE_48K)
  write("debt-pack-48k.pdf", await renderDebtPackPdf(model, examplePackIssue(snapshotSha256(model)), appendices))
  write("letter-company-48k.pdf", await renderLetterOfClaimPdf(model, EXAMPLE_LETTER_ISSUE))

  const sole = buildDebtModel(withDebtorType("sole_trader"))
  write("letter-individual-48k.pdf", await renderLetterOfClaimPdf(sole, EXAMPLE_LETTER_ISSUE))

  const home = buildDebtModel(withDebtorType("homeowner_occupier"))
  write("letter-homeowner-48k.pdf", await renderLetterOfClaimPdf(home, EXAMPLE_LETTER_ISSUE))
  write("debt-pack-homeowner-48k.pdf", await renderDebtPackPdf(home, examplePackIssue(snapshotSha256(home)), appendices))
}

// Only when run directly, so the test can import the helpers above.
if (process.argv[1] && /debt-example\.ts$/.test(process.argv[1])) {
  main().catch(err => {
    console.error(err)
    process.exit(1)
  })
}
