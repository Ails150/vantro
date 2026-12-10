import { test, expect } from "@playwright/test"
import { createHmac } from "crypto"
import { accessFor, canWrite, deletionDate, writeAlwaysAllowed, CANCELLED_RETENTION_DAYS, CANCELLED_REMINDER_DAYS } from "../../lib/access"
import { deletionReminderEmail, subscriptionEndedEmail, usageNoticeEmail } from "../../lib/billing-email"
import { zip, toCsv, crc32, crcStart, crcUpdate, crcEnd, centralDirectory, localHeader } from "../../lib/zip"
import { fieldTokenCompany, gateApplies } from "../../lib/billing-gate"
import { check, PLAN_LIMITS, periodFor, resetsOn, bannerText } from "../../lib/usage"

const DEMO = "northbridge-glazing-demo"
const co = (o: any) => ({ id: "c1", slug: DEMO, ...o })

test.describe("access", () => {
  test("pilot company: status decides access", () => {
    expect(accessFor(co({ subscription_status: "active" }))).toBe("active")
    expect(accessFor(co({ subscription_status: "past_due" }))).toBe("payment_failed")
    expect(accessFor(co({ subscription_status: "cancelled" }))).toBe("cancelled")
    expect(accessFor(co({ subscription_status: "unpaid" }))).toBe("cancelled")
    expect(accessFor(co({ subscription_status: "pending_card" }))).toBe("needs_subscription")
    expect(accessFor(co({ subscription_status: "trialing" }))).toBe("needs_subscription")
  })
  test("every other company is untouched", () => {
    for (const s of ["active", "cancelled", "trialing", null]) {
      expect(accessFor({ id: "x", slug: "apexify", subscription_status: s } as any)).toBe("legacy")
    }
  })
  test("only cancelled and unsubscribed are refused writes; a failed card still works", () => {
    expect(canWrite("active")).toBe(true)
    expect(canWrite("payment_failed")).toBe(true)
    expect(canWrite("legacy")).toBe(true)
    expect(canWrite("cancelled")).toBe(false)
    expect(canWrite("needs_subscription")).toBe(false)
  })
  test("cancelled data is deleted 30 days after the subscription ends", () => {
    expect(CANCELLED_RETENTION_DAYS).toBe(30)
    expect([...CANCELLED_REMINDER_DAYS]).toEqual([23, 29])
    const d = deletionDate(co({ subscription_status: "cancelled", cancelled_at: "2026-12-01T00:00:00Z" }))
    expect(d?.toISOString().slice(0, 10)).toBe("2026-12-31")
    expect(deletionDate(co({ subscription_status: "cancelled", cancelled_at: null }))).toBeNull()
  })
  test("a locked company can still pay, export, sign in and erase", () => {
    for (const p of ["/api/billing/upgrade", "/api/billing/portal", "/api/admin/team/export", "/api/installer/auth", "/api/account/delete"]) {
      expect(writeAlwaysAllowed(p)).toBe(true)
    }
    for (const p of ["/api/signin", "/api/diary", "/api/upload", "/api/admin/jobs"]) {
      expect(writeAlwaysAllowed(p)).toBe(false)
    }
  })
})

test.describe("billing gate", () => {
  test("reads are never gated", () => {
    expect(gateApplies("GET", "/api/diary")).toBe(false)
    expect(gateApplies("HEAD", "/api/diary")).toBe(false)
    expect(gateApplies("POST", "/api/diary")).toBe(true)
    expect(gateApplies("POST", "/admin")).toBe(false)
    expect(gateApplies("POST", "/api/billing/portal")).toBe(false)
  })
  const b64 = (o: any) => Buffer.from(JSON.stringify(o)).toString("base64url")
  const sign = (payload: any, secret: string, alg = "HS256") => {
    const head = b64({ alg, typ: "JWT" }), body = b64(payload)
    return `${head}.${body}.${createHmac("sha256", secret).update(`${head}.${body}`).digest("base64url")}`
  }
  test("a genuine field token gives its company", async () => {
    expect(await fieldTokenCompany(sign({ companyId: "c9", exp: Date.now() / 1000 + 60 }, "s3cret"), "s3cret")).toBe("c9")
  })
  test("forged, expired or other-algorithm tokens give nothing", async () => {
    expect(await fieldTokenCompany(sign({ companyId: "c9" }, "wrong"), "s3cret")).toBeNull()
    expect(await fieldTokenCompany(sign({ companyId: "c9", exp: 1 }, "s3cret"), "s3cret")).toBeNull()
    expect(await fieldTokenCompany(sign({ companyId: "c9" }, "s3cret", "none"), "s3cret")).toBeNull()
    expect(await fieldTokenCompany("not.a.token", "s3cret")).toBeNull()
  })
})

/** Enough of the Supabase client for lib/usage.ts: one ledger value, no add-ons. */
function fakeService(amount: number) {
  const chain: any = {
    select: () => chain, eq: () => chain, in: () => chain,
    maybeSingle: async () => ({ data: { amount } }),
    then: (r: any) => r({ data: [] }),
  }
  return { from: () => chain, rpc: async () => ({ data: 1 }) }
}

test.describe("fair use", () => {
  const NOW = new Date("2026-12-15T12:00:00Z")
  test("the approved numbers", () => {
    expect(PLAN_LIMITS.suite.video_seconds).toBe(600 * 60)
    expect(PLAN_LIMITS.suite.clipMaxSeconds).toBe(180)
    expect(PLAN_LIMITS.suite.storage_bytes).toBe(100e9)
    expect(PLAN_LIMITS.suite.receipt_scans).toBe(500)
    expect(PLAN_LIMITS.suite.audit_narratives).toBe(50)
    expect("ai_diary" in PLAN_LIMITS.suite).toBe(false) // no AI diary exists, so no allowance for one
    expect(PLAN_LIMITS.payroll.receipt_scans).toBe(200)
    expect(PLAN_LIMITS.payroll.video_seconds).toBe(0)
    expect(PLAN_LIMITS.payroll.audit_narratives).toBe(0)
  })
  test("monthly metrics reset; storage does not", () => {
    expect(periodFor("receipt_scans", NOW)).toBe("2026-12")
    expect(periodFor("storage_bytes", NOW)).toBe("total")
    expect(resetsOn(NOW).toISOString().slice(0, 10)).toBe("2027-01-01")
  })
  test("under the limit is allowed, at it is refused with a plain message", async () => {
    const ok = await check(fakeService(499), co({ plan: "suite" }), "receipt_scans", 1, NOW)
    expect(ok.ok).toBe(true)
    const no = await check(fakeService(500), co({ plan: "suite" }), "receipt_scans", 1, NOW)
    expect(no.ok).toBe(false)
    if (!no.ok) {
      expect(no.status).toBe(402)
      expect(no.message).toContain("Everything already recorded is kept")
      expect(no.message).toContain("1 January")
      expect(no.message.toLowerCase()).not.toContain("contact")
    }
  })
  test("Payroll has no video or AI summaries", async () => {
    const r = await check(fakeService(0), co({ plan: "payroll" }), "audit_narratives", 1, NOW)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.code).toBe("not_on_plan")
  })
  test("companies outside the pilot are never limited", async () => {
    const r = await check(fakeService(1e12), { id: "x", slug: "apexify", plan: "suite" }, "storage_bytes", 1, NOW)
    expect(r.ok).toBe(true)
  })
  test("banner at 80% and at 100%", () => {
    const line = (percent: number) => ({ metric: "receipt_scans" as const, used: 0, limit: 500, percent, label: "AI receipt reading", usedText: "400 receipts", limitText: "500 receipts" })
    expect(bannerText([line(79)], NOW)).toBeNull()
    expect(bannerText([line(80)], NOW)?.level).toBe("warn")
    expect(bannerText([line(100)], NOW)?.level).toBe("full")
  })
})

test.describe("cancellation emails", () => {
  const del = new Date("2026-12-31T00:00:00Z")
  test("every one says to export, names timesheets and payroll, and never says contact us", () => {
    for (const m of [subscriptionEndedEmail("Acme Ltd", del), deletionReminderEmail("Acme Ltd", del, 7), deletionReminderEmail("Acme Ltd", del, 1)]) {
      expect(m.html).toContain("Download all records")
      expect(m.html).toContain("timesheets")
      expect(m.html).toContain("payroll")
      expect(m.html).toContain("31 December 2026")
      expect(m.html.toLowerCase()).not.toContain("contact")
    }
    expect(deletionReminderEmail("Acme Ltd", del, 1).subject).toMatch(/^Tomorrow/)
    expect(deletionReminderEmail("Acme Ltd", del, 7).subject).toMatch(/^In 7 days/)
  })
  test("usage email keeps AI in capitals and reads as a sentence", () => {
    const m = usageNoticeEmail("Acme Ltd", { label: "AI receipt reading", usedText: "410 receipts", limitText: "500 receipts", metric: "receipt_scans" }, 80, del, false)
    expect(m.html).toContain("410 receipts of its 500 receipts AI receipt reading allowance this month")
  })
})

test.describe("records zip", () => {
  test("a valid stored zip that round-trips", () => {
    const buf = zip([{ name: "a.csv", data: "x,y\n1,2\n" }, { name: "README.txt", data: "hello" }])
    expect(buf.readUInt32LE(0)).toBe(0x04034b50)
    expect(buf.readUInt32LE(buf.length - 22)).toBe(0x06054b50)
    expect(buf.readUInt16LE(buf.length - 12)).toBe(2)
    expect(crc32(Buffer.from("hello"))).toBe(0x3610a686)
  })
  test("CSV cells cannot run as spreadsheet formulas", () => {
    const csv = toCsv([{ note: "=HYPERLINK(1)", n: 1, o: { a: 1 } }])
    expect(csv).toContain("'=HYPERLINK(1)")
    expect(csv).toContain('"{""a"":1}"')
  })
})

test.describe("records zip, large-file form", () => {
  test("Python's zipfile opens what we write, byte for byte", () => {
    const { execFileSync } = require("child_process")
    const fs = require("fs"), os = require("os"), path = require("path")
    const files = [{ name: "spreadsheets/a.csv", data: "x,y\n1,2\n" }, { name: "files/photos/ph£oto.jpg", data: new Uint8Array([255, 216, 0, 1, 2, 255, 217]) }]
    const p = path.join(os.tmpdir(), `vz-${Date.now()}.zip`)
    fs.writeFileSync(p, zip(files))
    const out = execFileSync("python", ["-I", "-X", "utf8", "-c", "import sys,zipfile;z=zipfile.ZipFile(sys.argv[1]);assert z.testzip() is None;print([(i.filename,i.file_size) for i in z.infolist()])", p]).toString()
    fs.unlinkSync(p)
    expect(out).toContain("('spreadsheets/a.csv', 8)")
    expect(out).toContain("('files/photos/ph£oto.jpg', 7)")
  })
  test("past 4 GB the end records switch to ZIP64", () => {
    const cd = centralDirectory([{ name: "big.mp4", crc: 1, size: 5_000_000_000, offset: 4_500_000_000 }], 9_500_000_100)
    expect(cd.includes(Buffer.from([0x50, 0x4b, 0x06, 0x06]))).toBe(true) // ZIP64 end record
    expect(cd.includes(Buffer.from([0x50, 0x4b, 0x06, 0x07]))).toBe(true) // its locator
    const small = centralDirectory([{ name: "a", crc: 1, size: 10, offset: 0 }], 40)
    expect(small.includes(Buffer.from([0x50, 0x4b, 0x06, 0x06]))).toBe(false)
    expect(localHeader("big.mp4", 1, 5_000_000_000).readUInt32LE(18)).toBe(0xffffffff)
  })
  test("a running CRC matches the one-shot CRC", () => {
    const a = Buffer.from("hello "), b = Buffer.from("world")
    expect(crcEnd(crcUpdate(crcUpdate(crcStart(), a), b))).toBe(crc32(Buffer.from("hello world")))
  })
})

test("a locked company can still build its download", () => {
  expect(writeAlwaysAllowed("/api/admin/company-export")).toBe(true)
})

test.describe("Terms 1.1", () => {
  const fs = require("fs"), path = require("path")
  const page = fs.readFileSync(path.join(__dirname, "../../app/legal/terms/page.tsx"), "utf8")
  test("1.0 stays current until paid-only is switched on for everyone", async () => {
    const { TERMS_VERSION } = await import("../../lib/legal")
    expect(TERMS_VERSION).toBe(process.env.NEXT_PUBLIC_VANTRO_PAID_ONLY === "1" ? "1.1" : "1.0")
  })
  test("the 1.1 text: no free plan or trial, no VAT charged, 30-day deletion", () => {
    const v11 = page.slice(page.indexOf("{PAID_ONLY ? ("), page.indexOf(") : ("))
    expect(v11).toContain("£39.99 per month")
    expect(v11).toContain("£99 per month")
    expect(v11).toContain("CNNCTD Ltd is not registered for VAT, so no VAT is charged")
    expect(v11).toMatch(/VAT will be added at the\s+UK rate from the date we register/)
    expect(v11).not.toMatch(/\+ VAT|£47\.99|£118\.80/)
    expect(v11).toContain("There is no free plan and no free trial.")
    expect(v11).toContain("30 days after your subscription ends, your records are deleted.")
    expect(v11).not.toMatch(/£0|30-day trial|Free is free/)
  })
  test("no AI classification claim", () => {
    expect(page).not.toMatch(/classify/)
  })
})

test.describe("video archive is copy-only until the proof passes", () => {
  test("nothing deletes a Stream copy unless VIDEO_ARCHIVE_DELETE_FROM_STREAM=1", async () => {
    const { streamDeletionAllowed } = await import("../../lib/stream-videos")
    const was = process.env.VIDEO_ARCHIVE_DELETE_FROM_STREAM
    delete process.env.VIDEO_ARCHIVE_DELETE_FROM_STREAM
    expect(streamDeletionAllowed()).toBe(false)
    process.env.VIDEO_ARCHIVE_DELETE_FROM_STREAM = "1"
    expect(streamDeletionAllowed()).toBe(true)
    if (was === undefined) delete process.env.VIDEO_ARCHIVE_DELETE_FROM_STREAM; else process.env.VIDEO_ARCHIVE_DELETE_FROM_STREAM = was
    const fs = require("fs"), path = require("path")
    const arch = fs.readFileSync(path.join(__dirname, "../../app/api/cron/video-archive/route.ts"), "utf8")
    const ret = fs.readFileSync(path.join(__dirname, "../../app/api/cron/cancelled-retention/route.ts"), "utf8")
    expect(arch).toContain("const COPY_ONLY = !streamDeletionAllowed()")
    expect(ret).toContain("if (streamDeletionAllowed()) {")
  })
})

test.describe("go-live safety", () => {
  const keys = ["NEXT_PUBLIC_VANTRO_PAID_ONLY", "STRIPE_PRICE_PAYROLL", "STRIPE_PRICE_SUITE", "VANTRO_PAID_ONLY_SINCE"] as const
  const save = () => Object.fromEntries(keys.map(k => [k, process.env[k]]))
  const restore = (s: any) => keys.forEach(k => (s[k] === undefined ? delete process.env[k] : (process.env[k] = s[k])))
  test("the switch stays off on the server until both prices and the go-live date are set", async () => {
    const { pilotOnEverywhere, pilotOn } = await import("../../lib/pilot")
    const s = save()
    try {
      keys.forEach(k => delete process.env[k])
      process.env.NEXT_PUBLIC_VANTRO_PAID_ONLY = "1"
      expect(pilotOnEverywhere("paidOnlyBilling")).toBe(false)
      expect(pilotOn("paidOnlyBilling", { slug: "apexifyagency_4e4h" })).toBe(false)
      expect(pilotOn("paidOnlyBilling", { slug: "northbridge-glazing-demo" })).toBe(true)
      process.env.STRIPE_PRICE_PAYROLL = "price_a"; process.env.STRIPE_PRICE_SUITE = "price_b"
      expect(pilotOnEverywhere("paidOnlyBilling")).toBe(false)
      process.env.VANTRO_PAID_ONLY_SINCE = "2027-01-04T00:00:00Z"
      expect(pilotOnEverywhere("paidOnlyBilling")).toBe(true)
    } finally { restore(s) }
  })
  test("anyone cancelled before go-live gets 30 days from go-live", async () => {
    const { deletionDate, retentionStart } = await import("../../lib/access")
    const s = save()
    try {
      process.env.VANTRO_PAID_ONLY_SINCE = "2027-01-04T00:00:00Z"
      const early = { cancelled_at: "2026-11-01T09:00:00Z" }
      expect(retentionStart(early)!.toISOString()).toBe("2027-01-04T00:00:00.000Z")
      expect(deletionDate(early)!.toISOString()).toBe("2027-02-03T00:00:00.000Z")
      const later = { cancelled_at: "2027-01-10T09:00:00Z" }
      expect(retentionStart(later)!.toISOString()).toBe("2027-01-10T09:00:00.000Z")
      delete process.env.VANTRO_PAID_ONLY_SINCE
      expect(deletionDate(early)!.toISOString()).toBe("2026-12-01T09:00:00.000Z")
    } finally { restore(s) }
  })
})
