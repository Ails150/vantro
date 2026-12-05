import { test, expect } from "@playwright/test"
import { readFileSync } from "fs"
import { join } from "path"
import { pilotOn } from "../../lib/pilot"
import { isDrawnSignature, strokesToSvg } from "../../lib/variation-document"

const DEMO = { slug: "northbridge-glazing-demo" }

test.describe("pilot gate", () => {
  test("on for the demo tenant", () => {
    expect(pilotOn("variationRegisterSignature", DEMO)).toBe(true)
    expect(pilotOn("walkthroughBeforeWork", DEMO)).toBe(true)
    expect(pilotOn("clientStageSignoff", DEMO)).toBe(true)
  })

  test("off for every other company, and for none", () => {
    for (const c of [{ slug: "apexify" }, { slug: "" }, { slug: null }, {}, null, undefined]) {
      expect(pilotOn("variationRegisterSignature", c as any)).toBe(false)
      expect(pilotOn("walkthroughBeforeWork", c as any)).toBe(false)
      expect(pilotOn("clientStageSignoff", c as any)).toBe(false)
    }
  })

  test("the slug is the one seed-demo builds", () => {
    // Read, not imported: seed-demo pulls in the whole audit stack.
    const src = readFileSync(join(__dirname, "../../scripts/seed-demo.ts"), "utf8")
    expect(src).toContain(`export const DEMO_SLUG = "${DEMO.slug}"`)
  })
})

test.describe("drawn signature check", () => {
  const stroke = Array.from({ length: 10 }, (_, i) => [10 + i * 5, 20 + i])

  test("accepts what strokesToSvg draws", () => {
    const svg = strokesToSvg([stroke])
    expect(svg).not.toBeNull()
    expect(isDrawnSignature(svg)).toBe(true)
  })

  test("refuses anything else", () => {
    for (const v of [
      null,
      "",
      "https://example.com/sig.svg",
      "data:image/png;base64,AAAA",
      'data:image/svg+xml;base64,AAAA" onerror="alert(1)',
      "data:image/svg+xml,<svg onload=alert(1)>",
      "javascript:alert(1)",
    ]) {
      expect(isDrawnSignature(v)).toBe(false)
    }
  })
})
