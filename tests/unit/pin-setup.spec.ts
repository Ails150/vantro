import { test, expect } from "@playwright/test"
import { readFileSync } from "fs"
import { join } from "path"
import { codeMatches, newSetupToken, setupCode, setupLink } from "../../lib/pin-setup"

const KEY = "unit-test-key"
const src = (p: string) => readFileSync(join(__dirname, "../..", p), "utf8")

test.describe("first PIN needs the emailed code", () => {
  test("a code is six digits, stable for its token, different across tokens", () => {
    const a = newSetupToken().token, b = newSetupToken().token
    expect(setupCode(a, KEY)).toMatch(/^\d{6}$/)
    expect(setupCode(a, KEY)).toBe(setupCode(a, KEY))
    expect(setupCode(a, KEY)).not.toBe(setupCode(b, KEY))
  })
  test("the right code matches; wrong, empty, malformed or tokenless do not", () => {
    const { token } = newSetupToken()
    const c = setupCode(token, KEY)
    expect(codeMatches(token, c, KEY)).toBe(true)
    expect(codeMatches(token, String((Number(c) + 1) % 1e6).padStart(6, "0"), KEY)).toBe(false)
    expect(codeMatches(token, "", KEY)).toBe(false)
    expect(codeMatches(token, "12345a", KEY)).toBe(false)
    expect(codeMatches(null, c, KEY)).toBe(false)
  })
  test("tokens expire in 7 days and the link marks a first PIN", () => {
    const { token, expires } = newSetupToken()
    const days = (new Date(expires).getTime() - Date.now()) / 86_400_000
    expect(days).toBeGreaterThan(6.9); expect(days).toBeLessThanOrEqual(7)
    expect(setupLink(token)).toBe(`https://app.getvantro.com/installer/reset-pin?token=${token}&setup=1`)
  })
  test("setup-pin refuses an address with no code, and checks the code against the address", () => {
    const r = src("app/api/installer/setup-pin/route.ts")
    expect(r).toMatch(/else if \(email && code\)/)
    expect(r).toMatch(/codeRequired: true/)
    expect(r).toMatch(/codeMatches\(user\.pin_reset_token/)
    expect(r).toMatch(/setup-pin:code:/)
  })
  test("the invite stores a setup token and prints the code and the link", () => {
    const r = src("app/api/invite/route.ts")
    expect(r).toMatch(/newSetupToken\(\)/)
    expect(r).toMatch(/setupCode\(token\)/)
    expect(r).toMatch(/setupLink\(token\)/)
    expect(r).not.toMatch(/aileen@applyscale8\.com/)
  })
  test("old store apps still sign in: checkOnly still answers without a lookup", () => {
    const r = src("app/api/installer/auth/route.ts")
    expect(r).toMatch(/return NextResponse\.json\(\{ exists: true, hasPin: true \}\)/)
  })
})
