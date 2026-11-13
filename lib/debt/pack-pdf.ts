// lib/debt/pack-pdf.ts
//
// The Debt Pack as a PDF. This file LAYS OUT a DebtModel and nothing else:
// every figure, date and interest number comes from the model, and every
// sentence with legal meaning comes from the model's rendered clauses. What is
// written here is headings, table labels and factual captions.
//
// DRAFT MARKING. A clause still awaiting a solicitor prints with a "DRAFT" tag
// beside it, and every page carrying at least one such clause gets
// DRAFT_BANNER across the top. Banners are drawn last, once it is known which
// pages carry a draft line, in space every page reserves for them.
//
// The Layout class below is shared with lib/debt/letter-pdf.ts, so the pack
// and the letter mark drafts the same way and cannot drift apart.

import { PDFDocument, rgb, type PDFFont, type PDFPage, type RGB } from "pdf-lib"
import { embedPdfFonts } from "../pdf-fonts"
import { textSafety, wrapText } from "../pdf-text"
import { DRAFT_BANNER, type RenderedClause } from "../legal-wording"
import { longDate } from "./dates"
import { STATUTORY_MARGIN } from "./interest"
import { formatPenceExact } from "./money"
import type { DebtModel } from "./model"

export type PackIssue = {
  reference: string
  issuedAt: string /*ISO*/
  snapshotSha256: string
  merkleRoot: string
  signed: boolean
  evidenceCount: number
  verifyUrl: string
}
export type Appendix = { title: string; contentType: string; bytes: Uint8Array; sha256: string }

// ─── Page geometry and colour ───────────────────────────────────────────────

export const PAGE_W = 595.28 // A4 portrait, points
export const PAGE_H = 841.89
export const INK = rgb(0.043, 0.059, 0.078)
export const MUTED = rgb(0.357, 0.4, 0.451)
export const LINE = rgb(0.85, 0.86, 0.88)
export const DRAFT_RED = rgb(0.75, 0.07, 0.07)
const WHITE = rgb(1, 1, 1)
const PANEL = rgb(0.96, 0.965, 0.975)

/** Space for the DRAFT banner is reserved at the top of every page. */
const BANNER_H = 24
const FOOTER_Y = 30
const BOTTOM_Y = 62

const money = formatPenceExact
const NR = "Not recorded"
/** A 64-character hex hash fits on one line at this size. */
const HASH = { size: 8 }

export type Cell = {
  text: string
  w: number
  align?: "left" | "right"
  bold?: boolean
  color?: RGB
}

type PageInfo = { page: PDFPage; draft: boolean; foreign: boolean }

/**
 * A flowing A4 layout: a cursor that moves down the page and starts a new page
 * when the next thing would not fit. Every draw goes through here so page
 * breaks, draft marking and Unicode safety are handled in one place.
 */
export class Layout {
  readonly pages: PageInfo[] = []
  page!: PDFPage
  y = 0
  readonly bodyW: number
  readonly topY: number

  private constructor(
    readonly doc: PDFDocument,
    readonly regular: PDFFont,
    readonly bold: PDFFont,
    readonly safe: (s: string) => string,
    readonly margin: number,
  ) {
    this.bodyW = PAGE_W - margin * 2
    this.topY = PAGE_H - Math.max(margin, 40) - BANNER_H - 6
  }

  static async create(margin = 56, doc?: PDFDocument): Promise<Layout> {
    const d = doc ?? (await PDFDocument.create())
    const fonts = await embedPdfFonts(d)
    return new Layout(d, fonts.regular, fonts.bold, textSafety(fonts.unicode).text, margin)
  }

  get x0() { return this.margin }

  newPage() {
    this.page = this.doc.addPage([PAGE_W, PAGE_H])
    this.pages.push({ page: this.page, draft: false, foreign: false })
    this.y = this.topY
  }

  /** Register a page that was copied in (an appendix), so the footer numbers it. */
  addForeign(page: PDFPage) {
    this.pages.push({ page, draft: false, foreign: true })
  }

  ensure(h: number) {
    if (!this.page || this.y - h < BOTTOM_Y) this.newPage()
  }

  gap(n: number) { this.y -= n }

  private current(): PageInfo { return this.pages[this.pages.length - 1] }
  markDraft() { this.current().draft = true }

  width(s: string, size: number, bold = false) {
    return (bold ? this.bold : this.regular).widthOfTextAtSize(this.safe(s), size)
  }

  wrap(s: string, size: number, width: number, bold = false): string[] {
    const out: string[] = []
    for (const part of String(s ?? "").split("\n")) {
      const lines = wrapText(part, bold ? this.bold : this.regular, size, width, this.safe)
      out.push(...(lines.length ? lines : [""]))
    }
    return out
  }

  /** Truncate to fit a width, measuring the real font. */
  fit(s: string, size: number, width: number, bold = false): string {
    const t = this.safe(s)
    if (this.width(t, size, bold) <= width) return t
    let cut = t
    while (cut.length > 1 && this.width(cut + "...", size, bold) > width) cut = cut.slice(0, -1)
    return cut + "..."
  }

  draw(s: string, x: number, y: number, size: number, opts: { bold?: boolean; color?: RGB } = {}) {
    this.page.drawText(this.safe(s), {
      x, y, size, font: opts.bold ? this.bold : this.regular, color: opts.color ?? INK,
    })
  }

  rule(indent = 0, color: RGB = LINE, thickness = 0.8) {
    this.page.drawRectangle({ x: this.x0 + indent, y: this.y, width: this.bodyW - indent, height: thickness, color })
  }

  /** Wrapped prose. */
  para(s: string, opts: { size?: number; bold?: boolean; color?: RGB; indent?: number; after?: number } = {}) {
    const size = opts.size ?? 10
    const indent = opts.indent ?? 0
    const lh = size * 1.45
    for (const line of this.wrap(s, size, this.bodyW - indent, opts.bold)) {
      this.ensure(lh)
      this.draw(line, this.x0 + indent, this.y - size, size, { bold: opts.bold, color: opts.color })
      this.y -= lh
    }
    this.y -= opts.after ?? 4
  }

  /** A section heading with a rule under it. Starts a new page if requested. */
  heading(s: string, opts: { size?: number; newPage?: boolean } = {}) {
    const size = opts.size ?? 14
    if (opts.newPage) this.newPage()
    else this.ensure(size + 60) // never strand a heading at the foot of a page
    this.draw(s, this.x0, this.y - size, size, { bold: true })
    this.y -= size + 7
    this.rule()
    this.y -= 12
  }

  subheading(s: string, size = 11) {
    this.ensure(size + 40)
    this.draw(s, this.x0, this.y - size, size, { bold: true })
    this.y -= size + 8
  }

  /** Label on the left, wrapped value on the right. */
  kv(label: string, value: string, opts: { labelW?: number; size?: number; bold?: boolean; color?: RGB; indent?: number } = {}) {
    const size = opts.size ?? 9.5
    const labelW = opts.labelW ?? 160
    const indent = opts.indent ?? 0
    const lh = size * 1.45
    const lines = this.wrap(value, size, this.bodyW - indent - labelW, opts.bold)
    this.ensure(Math.min(lines.length, 3) * lh)
    const ls = Math.max(size, 9)
    this.draw(this.fit(label, ls, labelW - 8), this.x0 + indent, this.y - size, ls, { color: MUTED })
    for (const line of lines) {
      this.ensure(lh)
      this.draw(line, this.x0 + indent + labelW, this.y - size, size, { bold: opts.bold, color: opts.color })
      this.y -= lh
    }
    this.y -= 2
  }

  /**
   * One table row. Each cell wraps inside its own width (and honours "\n");
   * the row is as tall as its tallest cell.
   */
  row(cells: Cell[], opts: { size?: number; indent?: number; strike?: boolean; shade?: boolean } = {}) {
    const size = opts.size ?? 8.5
    const lh = size * 1.4
    const pad = 3
    const wrapped = cells.map(c => this.wrap(c.text, size, c.w - pad * 2, c.bold))
    const n = Math.max(1, ...wrapped.map(w => w.length))
    const h = n * lh + 4
    this.ensure(h)
    if (opts.shade) {
      const w = cells.reduce((a, c) => a + c.w, 0)
      this.page.drawRectangle({ x: this.x0 + (opts.indent ?? 0), y: this.y - h, width: w, height: h, color: PANEL })
    }
    let x = this.x0 + (opts.indent ?? 0)
    cells.forEach((c, i) => {
      wrapped[i].forEach((line, j) => {
        const lx = c.align === "right" ? x + c.w - pad - this.width(line, size, c.bold) : x + pad
        this.draw(line, lx, this.y - 2 - size - j * lh, size, { bold: c.bold, color: c.color })
      })
      x += c.w
    })
    if (opts.strike) {
      const w = cells.reduce((a, c) => a + c.w, 0)
      this.page.drawRectangle({ x: this.x0 + (opts.indent ?? 0), y: this.y - 2 - size * 0.65, width: w, height: 0.8, color: INK })
    }
    this.y -= h
  }

  private draftTag(y: number) {
    const w = 42
    const x = this.x0 + this.bodyW - w
    this.page.drawRectangle({ x, y: y - 3, width: w, height: 13, borderColor: DRAFT_RED, borderWidth: 1, color: WHITE })
    const tw = this.bold.widthOfTextAtSize("DRAFT", 7.5)
    this.page.drawText("DRAFT", { x: x + (w - tw) / 2, y: y, size: 7.5, font: this.bold, color: DRAFT_RED })
  }

  /**
   * A rendered legal clause, printed verbatim. Draft clauses get a DRAFT tag
   * beside them (again on each page they continue onto) and mark their pages.
   * Approved clauses carry a small note of who approved them.
   */
  clause(rc: RenderedClause, opts: { size?: number; lineGap?: number; after?: number } = {}) {
    const size = opts.size ?? 10
    const lh = size * (opts.lineGap ?? 1.45)
    const width = this.bodyW - (rc.draft ? 52 : 0)
    const lines = this.wrap(rc.text, size, width)
    // A short clause is never split across a page break.
    if (lines.length <= 5) this.ensure(lines.length * lh)
    let taggedPage: PDFPage | null = null
    for (const line of lines) {
      this.ensure(lh)
      if (rc.draft) {
        this.markDraft()
        if (taggedPage !== this.page) {
          this.draftTag(this.y - size)
          taggedPage = this.page
        }
      }
      if (line) this.draw(line, this.x0, this.y - size, size)
      this.y -= lh
    }
    if (!rc.draft && rc.approval) {
      this.ensure(12)
      this.draw(`Approved by ${rc.approval.solicitor_name}, ${rc.approval.firm}`, this.x0, this.y - 7.5, 7.5, { color: MUTED })
      this.y -= 12
    }
    this.y -= opts.after ?? 6
  }

  /** Draw banners on draft pages and the footer on every page, then save. */
  async finish(footer: (n: number, of: number) => string): Promise<Uint8Array> {
    const total = this.pages.length
    this.pages.forEach((p, i) => {
      const { width, height } = p.page.getSize()
      if (p.draft) {
        const by = height - Math.max(this.margin, 40) - BANNER_H + 6
        p.page.drawRectangle({ x: this.x0, y: by, width: width - this.x0 * 2, height: BANNER_H, color: DRAFT_RED })
        const t = this.fit(DRAFT_BANNER, 10.5, width - this.x0 * 2 - 16, true)
        const tw = this.width(t, 10.5, true)
        this.page = p.page
        this.draw(t, (width - tw) / 2, by + 8, 10.5, { bold: true, color: WHITE })
      }
      const text = this.safe(footer(i + 1, total))
      const tw = this.regular.widthOfTextAtSize(text, 8)
      if (p.foreign) {
        // A copied-in page has its own content to the edge; give the footer a
        // white ground so it stays legible.
        p.page.drawRectangle({ x: 12, y: 8, width: Math.min(width - 24, tw + 16), height: 16, color: WHITE, opacity: 0.9 })
        p.page.drawText(text, { x: 20, y: 13, size: 8, font: this.regular, color: MUTED })
      } else {
        p.page.drawRectangle({ x: this.x0, y: FOOTER_Y + 12, width: width - this.x0 * 2, height: 0.6, color: LINE })
        p.page.drawText(text, { x: this.x0, y: FOOTER_Y, size: 8, font: this.regular, color: MUTED })
      }
    })
    return this.doc.save()
  }
}

// ─── Shared pieces (also used by the letter) ────────────────────────────────

/** A, B, ... Z, AA, AB ... */
export function appendixLetter(i: number): string {
  let s = ""
  let n = i
  do {
    s = String.fromCharCode(65 + (n % 26)) + s
    n = Math.floor(n / 26) - 1
  } while (n >= 0)
  return s
}

// Invoice schedule columns; they add up to the A4 body width at a 56pt margin.
const INV_COLS = { num: 62, issued: 80, due: 98, amount: 62, paid: 62, out: 68, days: 51 }

/** The invoice schedule: every invoice, the payments under it, and the totals. */
export function drawInvoiceSchedule(L: Layout, model: DebtModel, appendixFor?: (sha: string | null) => string | null) {
  const c = INV_COLS
  const scale = L.bodyW / Object.values(c).reduce((a, b) => a + b, 0)
  const w = (n: number) => n * scale
  const hdr = (text: string, width: number, right = false): Cell => ({ text, w: w(width), align: right ? "right" : "left", bold: true, color: MUTED })
  L.row([
    hdr("Invoice", c.num), hdr("Issued", c.issued), hdr("Due", c.due), hdr("Amount", c.amount, true),
    hdr("Paid", c.paid, true), hdr("Outstanding", c.out, true), hdr("Days\noverdue", c.days, true),
  ], { shade: true })

  for (const s of model.invoiceStates) {
    const due = longDate(s.effectiveDueOn) + (s.dueAgreed ? "" : "\n(30 days, not agreed)")
    L.row([
      { text: s.voided ? `${s.number}\nVOID` : s.number, w: w(c.num), bold: true, color: s.voided ? DRAFT_RED : INK },
      { text: longDate(s.issuedOn), w: w(c.issued) },
      { text: due, w: w(c.due) },
      { text: money(s.amountPence), w: w(c.amount), align: "right" },
      { text: money(s.paidPence), w: w(c.paid), align: "right" },
      { text: money(s.outstandingPence), w: w(c.out), align: "right", bold: true },
      { text: String(s.daysOverdue), w: w(c.days), align: "right" },
    ], { strike: !!s.voided })
    for (const p of s.payments) {
      L.row([
        { text: "", w: w(c.num) },
        { text: "Payment", w: w(c.issued), color: MUTED },
        { text: longDate(p.paidOn), w: w(c.due), color: MUTED },
        { text: "", w: w(c.amount) },
        { text: money(p.amountPence), w: w(c.paid), align: "right", color: MUTED },
        { text: "", w: w(c.out) },
        { text: "", w: w(c.days) },
      ], { size: 8 })
    }
    if (appendixFor) {
      const sha = model.input.invoices.find(i => i.id === s.id)?.fileSha256 ?? null
      const letter = appendixFor(sha)
      const where = sha ? `File SHA-256 ${sha}${letter ? ` · Appendix ${letter}` : " · not attached"}` : "No invoice file recorded"
      L.para(where, { size: 7, color: MUTED, indent: 3, after: 0 })
    }
    L.gap(2)
    L.rule()
    L.gap(2)
  }

  const t = model.totals
  L.gap(2)
  L.row([
    { text: "Totals (void invoices excluded)", w: w(c.num + c.issued + c.due), bold: true },
    { text: money(t.invoicedPence), w: w(c.amount), align: "right", bold: true },
    { text: money(t.paidPence), w: w(c.paid), align: "right", bold: true },
    { text: money(t.outstandingPence), w: w(c.out), align: "right", bold: true },
    { text: "", w: w(c.days) },
  ], { shade: true, size: 9 })
  L.gap(4)
  L.kv("Invoiced", money(t.invoicedPence))
  L.kv("Paid", money(t.paidPence))
  L.kv("Outstanding", money(t.outstandingPence), { bold: true })
}

/** Rate as printed: "3.75%". */
function pct(n: number): string {
  return `${Number(n.toFixed(4))}%`
}

/** The claimable interest per invoice, as a short summary table (used by the letter's schedule). */
export function drawInterestSummary(L: Layout, model: DebtModel) {
  const cols = [L.bodyW * 0.4, L.bodyW * 0.3, L.bodyW * 0.3]
  L.row([
    { text: "Invoice", w: cols[0], bold: true, color: MUTED },
    { text: "Interest claimable", w: cols[1], bold: true, color: MUTED, align: "right" },
    { text: "Compensation claimable", w: cols[2], bold: true, color: MUTED, align: "right" },
  ], { shade: true })
  for (const l of model.interest.lines) {
    if (l.status !== "claimable") continue
    L.row([
      { text: `${l.invoiceNumber} (rate ${pct(l.rate)})`, w: cols[0] },
      { text: money(l.interestPence), w: cols[1], align: "right" },
      { text: money(l.compensationPence), w: cols[2], align: "right" },
    ])
  }
  L.row([
    { text: "Totals", w: cols[0], bold: true },
    { text: money(model.interest.interestPence), w: cols[1], align: "right", bold: true },
    { text: money(model.interest.compensationPence), w: cols[2], align: "right", bold: true },
  ], { shade: true })
  rateUnknownNote(L, model)
}

function rateUnknownNote(L: Layout, model: DebtModel) {
  if (!model.interest.rateUnknown) return
  const nums = model.interest.lines.filter(l => l.status === "rate_unknown").map(l => l.invoiceNumber)
  L.gap(4)
  L.para(
    `Interest could not be calculated for ${nums.join(", ")}, because the Bank Rate on the reference date is not yet recorded.`,
    { size: 9.5, bold: true },
  )
}

// ─── The pack ───────────────────────────────────────────────────────────────

export async function renderDebtPackPdf(model: DebtModel, issue: PackIssue, appendices: Appendix[]): Promise<Uint8Array> {
  const L = await Layout.create(56)
  const inp = model.input
  const applies = model.interest.basis.applies

  const appendixFor = (sha: string | null): string | null => {
    if (!sha) return null
    const i = appendices.findIndex(a => a.sha256 === sha)
    return i >= 0 ? appendixLetter(i) : null
  }

  // a) Cover ─────────────────────────────────────────────────────────────────
  L.newPage()
  L.draw("Debt Pack", L.x0, L.y - 26, 26, { bold: true })
  L.y -= 40
  L.kv("Reference", issue.reference, { bold: true })
  L.kv("Issued", longDate(inp.asOf))
  L.gap(10)

  L.subheading("Creditor")
  L.kv("Name", inp.creditor.name)
  L.kv("Address", inp.creditor.address || NR)
  L.gap(8)

  const d = inp.debtor
  L.subheading("Debtor")
  L.kv("Type", model.debtorTypeLabel)
  L.kv("Company name", d.companyName || NR)
  L.kv("Company number", d.companyNumber || NR)
  L.kv("Address", d.address || NR)
  L.kv("Contact", d.contactName || NR)
  L.kv("Email", d.email || NR)
  L.kv("Phone", d.phone || NR)
  L.gap(8)

  L.subheading("Job")
  L.kv("Name", inp.job.name)
  L.kv("Address", inp.job.address || NR)
  L.gap(12)

  // The figures the pack is about, in a panel.
  const rows: Array<[string, string, boolean]> = [
    ["Amount outstanding", money(model.totals.outstandingPence), false],
    ["Interest (claimable)", applies ? money(model.interest.interestPence) : "Not shown", false],
    ["Compensation (claimable)", applies ? money(model.interest.compensationPence) : "Not shown", false],
    ["Total claimable", money(model.claimableTotalPence), true],
  ]
  const panelH = rows.length * 22 + 14
  L.ensure(panelH + 10)
  L.page.drawRectangle({ x: L.x0, y: L.y - panelH, width: L.bodyW, height: panelH, color: PANEL })
  L.y -= 12
  for (const [label, value, strong] of rows) {
    const size = strong ? 13 : 10.5
    L.draw(label, L.x0 + 12, L.y - size, size, { bold: strong, color: strong ? INK : MUTED })
    const vw = L.width(value, size, true)
    L.draw(value, L.x0 + L.bodyW - 12 - vw, L.y - size, size, { bold: true })
    L.y -= 22
  }
  L.y -= 18

  for (const w of model.wording.filter(w => w.id === "pack.purpose")) L.clause(w)

  // b) Contract ──────────────────────────────────────────────────────────────
  L.heading("Contract", { newPage: true })
  L.kv("Contract value", inp.contract.valuePence != null ? money(inp.contract.valuePence) : NR)
  L.kv("Contract date", inp.contract.date ? longDate(inp.contract.date) : NR)
  L.kv("Contract document SHA-256", inp.contract.fileSha256 || "No contract file recorded", HASH)
  if (inp.contract.fileSha256) {
    const a = appendixFor(inp.contract.fileSha256)
    L.kv("Held in", a ? `Appendix ${a}` : "Not attached to this pack")
  }
  L.gap(14)

  // c) Invoice schedule ──────────────────────────────────────────────────────
  L.heading("Invoice schedule")
  drawInvoiceSchedule(L, model, appendixFor)

  // d) Interest and compensation ─────────────────────────────────────────────
  L.heading("Interest and compensation", { newPage: true })
  const interestClauses = model.wording.filter(w => w.id.startsWith("pack.interest.") && w.id !== "pack.interest.default_due")
  const defaultDue = model.wording.filter(w => w.id === "pack.interest.default_due")
  if (applies) {
    for (const w of interestClauses) L.clause(w)
    L.gap(6)
    for (const l of model.interest.lines) {
      if (l.status === "not_overdue") {
        L.subheading(l.invoiceNumber, 10.5)
        L.para("Not overdue as at the date of this pack: no interest or compensation claimable.", { size: 9, color: MUTED, after: 8 })
        continue
      }
      if (l.status !== "claimable") {
        L.subheading(l.invoiceNumber, 10.5)
        L.para(
          `Interest could not be calculated for this invoice, because the Bank Rate on the reference date${l.referenceDate ? ` (${longDate(l.referenceDate)})` : ""} is not yet recorded.`,
          { size: 9.5, bold: true, after: 8 },
        )
        continue
      }
      // Keep one invoice's working together on a page.
      L.ensure(200 + l.segments.length * 16)
      L.subheading(l.invoiceNumber, 10.5)
      L.kv("Due date", longDate(l.dueOn) + (l.dueAgreed ? "" : " (30 days, not agreed)"))
      L.kv("Reference date", longDate(l.referenceDate))
      L.kv("Bank Rate on reference date", pct(l.baseRate))
      L.kv("Rate", `${pct(l.rate)} (${STATUTORY_MARGIN}% + ${pct(l.baseRate)} Bank Rate)`)
      L.kv("Unpaid when overdue", money(l.overduePrincipalPence))
      L.gap(2)
      const sc = [95, 95, 83, 50]
      L.row([
        { text: "From", w: sc[0], bold: true, color: MUTED },
        { text: "To", w: sc[1], bold: true, color: MUTED },
        { text: "Balance", w: sc[2], bold: true, color: MUTED, align: "right" },
        { text: "Days", w: sc[3], bold: true, color: MUTED, align: "right" },
      ], { indent: 160, shade: true })
      for (const s of l.segments) {
        L.row([
          { text: longDate(s.from), w: sc[0] },
          { text: longDate(s.to), w: sc[1] },
          { text: money(s.principalPence), w: sc[2], align: "right" },
          { text: String(s.days), w: sc[3], align: "right" },
        ], { indent: 160 })
      }
      L.gap(4)
      L.kv("Working", l.formula)
      L.kv("Interest (claimable)", money(l.interestPence), { bold: true })
      L.kv("Compensation (claimable)", money(l.compensationPence), { bold: true })
      // The "no agreed due date" clause speaks of "this invoice", so it is
      // printed under each invoice it applies to.
      if (!l.dueAgreed) {
        L.gap(4)
        for (const w of defaultDue) L.clause(w, { size: 9.5 })
      }
      L.gap(4)
      L.rule()
      L.gap(10)
    }
    L.subheading("Totals")
    L.kv("Interest (claimable)", money(model.interest.interestPence), { bold: true })
    L.kv("Compensation (claimable)", money(model.interest.compensationPence), { bold: true })
    L.kv("Total claimable", money(model.claimableTotalPence), { bold: true })
    L.kv("Bank Rate source", model.interest.source, { size: 8.5 })
  } else {
    if (interestClauses.length) for (const w of interestClauses) L.clause(w)
    else L.para("The debtor type is not recorded, so interest and compensation have not been calculated.", { size: 10 })
  }

  // e) Construction Act ──────────────────────────────────────────────────────
  if (model.constructionAct !== null) {
    L.heading("Payment applications (Construction Act)", { newPage: true })
    if (!model.constructionAct.length) L.para("No payment applications are recorded for this job.", { size: 10 })
    for (const ca of model.constructionAct) {
      const a = ca.application
      const src = (key: string) => {
        if (!a.datesSource) return ""
        const v = a.datesSource[key] ?? (key === "paymentNotice" ? "scheme" : undefined)
        return v === "contract" ? " (contract)" : v === "scheme" ? " (Scheme)" : ""
      }
      L.subheading(`Application ${a.number}`)
      L.kv("Applied on", longDate(a.appliedOn))
      L.kv("Amount", money(a.amountPence))
      L.kv("Basis", a.basis || NR)
      L.kv("Due date", longDate(a.dueDate) + src("due"))
      L.kv("Final date for payment", longDate(a.finalDate) + src("final"))
      L.kv("Pay less deadline", longDate(a.payLessDeadline) + src("payLess"))
      L.kv("Payment notice deadline", longDate(a.paymentNoticeDeadline) + src("paymentNotice"))
      L.gap(4)
      if (!a.notices.length) {
        L.kv("Notices received", "None recorded")
      } else {
        const nc = [70, 92, 72, 70, L.bodyW - 304]
        L.row([
          { text: "Notice", w: nc[0], bold: true, color: MUTED },
          { text: "Received", w: nc[1], bold: true, color: MUTED },
          { text: "Amount", w: nc[2], bold: true, color: MUTED, align: "right" },
          { text: "States sum and basis", w: nc[3], bold: true, color: MUTED },
          { text: "File SHA-256", w: nc[4], bold: true, color: MUTED },
        ], { shade: true })
        for (const n of a.notices) {
          L.row([
            { text: n.kind === "pay_less" ? "Pay less" : "Payment", w: nc[0] },
            { text: n.received ? (n.receivedOn ? longDate(n.receivedOn) : "Date not recorded") : "Not received", w: nc[1] },
            { text: n.amountPence != null ? money(n.amountPence) : "-", w: nc[2], align: "right" },
            { text: n.statesSumAndBasis ? "Yes" : "No", w: nc[3] },
            { text: n.fileSha256 || "No file recorded", w: nc[4] },
          ], { size: 7.5 })
        }
      }
      L.gap(8)
      const r = ca.result
      if (r.outcome === "notified_sum_payable") {
        L.ensure(70)
        const h = 46
        L.page.drawRectangle({ x: L.x0, y: L.y - h, width: L.bodyW, height: h, color: PANEL, borderColor: INK, borderWidth: 1 })
        L.draw("Notified sum payable", L.x0 + 12, L.y - 26, 15, { bold: true })
        const amt = money(r.notifiedSumPence)
        L.draw(amt, L.x0 + L.bodyW - 12 - L.width(amt, 17, true), L.y - 28, 17, { bold: true })
        L.y -= h + 10
      } else if (r.outcome === "pay_less_applies") {
        L.kv("Outcome", `Pay less notice received in time: ${money(r.payLessPence)} (notified sum ${money(r.notifiedSumPence)})`, { bold: true })
      } else if (r.outcome === "needs_solicitor") {
        L.kv("Outcome", "Needs a solicitor's review", { bold: true })
        L.kv("Why", r.reason)
      } else {
        L.kv("Outcome", `Not yet due: the pay less deadline is ${longDate(r.payLessDeadline)} (notified sum ${money(r.notifiedSumPence)})`, { bold: true })
      }
      for (const w of ca.wording) L.clause(w)
      L.gap(4)
      L.rule()
      L.gap(12)
    }
  }

  // f) Variations and dayworks ───────────────────────────────────────────────
  L.heading("Variations and dayworks", { newPage: true })
  if (!inp.variations.length) {
    L.para("No variations or dayworks are recorded for this job.", { size: 10 })
  } else {
    const vc = [44, 48, 150, 62, 50, 66, L.bodyW - 420]
    L.row([
      { text: "Ref", w: vc[0], bold: true, color: MUTED },
      { text: "Kind", w: vc[1], bold: true, color: MUTED },
      { text: "Description", w: vc[2], bold: true, color: MUTED },
      { text: "Agreed value", w: vc[3], bold: true, color: MUTED, align: "right" },
      { text: "Status", w: vc[4], bold: true, color: MUTED },
      { text: "Signed by", w: vc[5], bold: true, color: MUTED },
      { text: "Signed on", w: vc[6], bold: true, color: MUTED },
    ], { shade: true })
    for (const v of inp.variations) {
      L.row([
        { text: v.reference, w: vc[0], bold: true },
        { text: v.kind === "daywork" ? "Daywork" : "Variation", w: vc[1] },
        { text: v.description, w: vc[2] },
        { text: v.agreedPence != null ? money(v.agreedPence) : "Not agreed", w: vc[3], align: "right" },
        { text: v.status, w: vc[4] },
        { text: v.signedBy || "Not signed", w: vc[5] },
        { text: v.signedAt ? longDate(v.signedAt.slice(0, 10)) : "-", w: vc[6] },
      ])
      L.rule()
    }
  }
  L.gap(16)

  // g) Audit Pack ────────────────────────────────────────────────────────────
  L.heading("Audit Pack")
  const ap = inp.auditPack
  if (!ap) {
    L.para("No Audit Pack is attached.", { size: 10 })
  } else {
    if (ap.createdNow) L.para("Issued with this Debt Pack because the job had none.", { size: 9.5, bold: true })
    L.kv("Reference", ap.reference, { bold: true })
    L.kv("Generated", longDate(ap.generatedAt.slice(0, 10)))
    L.kv("Merkle root", ap.merkleRoot, HASH)
    L.kv("Evidence records", String(ap.evidenceCount))
    const c = ap.coverage
    L.kv("Coverage", `Created ${c.created} · Signed out ${c.signedOut} · Amended ${c.amended} · Backfill ${c.backfill} · Other ${c.other}`)
    L.kv("Signed", ap.signed ? "Yes" : "No")
    L.kv("Verify at", ap.verifyUrl)
  }
  L.gap(16)

  // h) Integrity ─────────────────────────────────────────────────────────────
  L.heading("Integrity of this Debt Pack")
  L.kv("Reference", issue.reference, { bold: true })
  L.kv("Issued at", issue.issuedAt)
  L.kv("SHA-256 of the signed figures", issue.snapshotSha256, HASH)
  L.kv("Merkle root", issue.merkleRoot, HASH)
  L.kv("Evidence records", String(issue.evidenceCount))
  L.kv("Signed", issue.signed ? "Yes" : "No")
  L.kv("Verify at", issue.verifyUrl)
  L.gap(6)
  L.para("The figures in this pack are signed. Changing any of them changes the hash above.", { size: 10, bold: true })

  // i) Appendices ────────────────────────────────────────────────────────────
  for (let i = 0; i < appendices.length; i++) {
    const a = appendices[i]
    L.newPage()
    L.y -= 140
    L.draw(`Appendix ${appendixLetter(i)}`, L.x0, L.y - 28, 28, { bold: true })
    L.y -= 46
    L.para(a.title, { size: 14, bold: true, after: 10 })
    L.kv("Content type", a.contentType)
    L.kv("SHA-256", a.sha256, HASH)
    L.gap(10)
    const ok = await includeAppendix(L, a)
    if (!ok) {
      L.para("This file could not be included in this document. Its SHA-256 above identifies it.", { size: 10, bold: true })
    }
  }

  return L.finish((n, of) => `Debt Pack ${issue.reference} · page ${n} of ${of}`)
}

/** Copy or embed one appendix after its divider page. False if it could not be included. */
async function includeAppendix(L: Layout, a: Appendix): Promise<boolean> {
  const type = a.contentType.toLowerCase().split(";")[0].trim()
  try {
    if (type === "application/pdf") {
      const src = await PDFDocument.load(a.bytes)
      const pages = await L.doc.copyPages(src, src.getPageIndices())
      if (!pages.length) return false
      for (const p of pages) L.addForeign(L.doc.addPage(p))
      return true
    }
    if (type === "image/jpeg" || type === "image/jpg" || type === "image/png") {
      const img = type === "image/png" ? await L.doc.embedPng(a.bytes) : await L.doc.embedJpg(a.bytes)
      const page = L.doc.addPage([PAGE_W, PAGE_H])
      const maxW = PAGE_W - 2 * 40
      const maxH = PAGE_H - 2 * 50
      const s = Math.min(maxW / img.width, maxH / img.height, 1)
      const w = img.width * s
      const h = img.height * s
      page.drawImage(img, { x: (PAGE_W - w) / 2, y: (PAGE_H - h) / 2 + 10, width: w, height: h })
      L.addForeign(page)
      return true
    }
  } catch {
    // Encrypted, corrupt or not what its content type says. The divider page
    // and its hash stay; one bad file never costs the whole pack.
  }
  return false
}
