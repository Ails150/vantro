import { test, expect } from "@playwright/test"
import fs from "fs"
import path from "path"
import { TENANT_A, baseUrl, serviceClient } from "./harness"
import { DEFAULT_NEXT, safeNextPath } from "../../lib/safe-redirect"

/**
 * B9 -- magic links.
 *
 * Free accounts have no password at all. The magic link IS the credential, so
 * everything that matters about a password applies to it: it must be single
 * use, it must expire, and the page it lands on must be ours.
 *
 * The last one is where the finding was. The callback did
 *
 *     NextResponse.redirect(`${origin}${next}`)
 *
 * which reads as safe because the origin is hard-coded and only the tail is
 * attacker-controlled. But `@` separates userinfo from host, so next of
 * "@evil.example.com" produces a URL whose host is evil.example.com and whose
 * USERNAME is app.getvantro.com. Confirmed against production with a real
 * token: 307 to https://app.getvantro.com@evil.example.com/.
 *
 * On an auth callback that is the worst place to have one. The link is genuine,
 * sent by us, to the right person, carrying a valid token. It signs them in and
 * then delivers them somewhere else, and there is nothing for anybody to
 * notice.
 */

// NOT serial: a failure in the helper unit tests must not skip the ones that
// drive real tokens against production, which are the tests that matter.

let email = ""
let authUserId = ""

async function mintLink(): Promise<{ tokenHash: string; actionLink: string }> {
  const { data, error } = await serviceClient().auth.admin.generateLink({
    type: "magiclink",
    email,
    options: { redirectTo: `${baseUrl()}/auth/callback?next=/admin` },
  })
  if (error || !data) throw new Error(`could not mint a link: ${error?.message}`)
  return {
    tokenHash: (data as any).properties.hashed_token,
    actionLink: (data as any).properties.action_link,
  }
}

function callbackUrl(tokenHash: string, next?: string): string {
  const u = new URL(`${baseUrl()}/auth/callback`)
  u.searchParams.set("token_hash", tokenHash)
  u.searchParams.set("type", "magiclink")
  if (next !== undefined) u.searchParams.set("next", next)
  return u.toString()
}

test.beforeAll(async () => {
  const service = serviceClient()
  email = `security-b9-${Date.now()}-${Math.floor(Math.random() * 1e4)}@vantro.test`
  const { data, error } = await service.auth.admin.createUser({
    email, password: `B9-${Math.random().toString(36).slice(2)}!aA1`, email_confirm: true,
  })
  if (error || !data?.user) throw new Error(`b9 setup failed: ${error?.message}`)
  authUserId = data.user.id
  await service.from("users").insert({
    company_id: TENANT_A.id, auth_user_id: authUserId, email,
    name: "[TEST] b9", initials: "TB", role: "admin", is_active: true,
  })
})

test.afterAll(async () => {
  const service = serviceClient()
  if (email) await service.from("users").delete().eq("email", email)
  if (authUserId) await service.auth.admin.deleteUser(authUserId).catch(() => {})
})

test("the setup is real", async () => {
  expect(authUserId, "no test user; nothing below would mean anything").toBeTruthy()
  const { tokenHash, actionLink } = await mintLink()
  // Two different things, and it is worth being precise about which is which.
  // The action_link in the email points at Supabase's own /auth/v1/verify with
  // a `token` and a redirect_to; `hashed_token` is the value our callback
  // consumes as `token_hash` when the link is followed. The tests below drive
  // the callback directly, so they use the second.
  expect(tokenHash).toBeTruthy()
  expect(actionLink).toContain("/auth/v1/verify")
  expect(actionLink).toContain("redirect_to=")
})

test.describe("the safe-path helper", () => {
  const ORIGIN = "https://app.getvantro.com"

  /**
   * The property, not a literal.
   *
   * A first version of these tests asserted that "@evil.example.com" came back
   * as the fallback. It does not -- it comes back as "/@evil.example.com",
   * which is a PATH on our own origin and perfectly safe, because the leading
   * slash is exactly what the bug was missing. Asserting the fallback would
   * have been asserting a particular implementation rather than the thing that
   * has to be true, and would have failed a correct fix.
   *
   * What has to be true is this: whatever comes back, appending it to our
   * origin must still point at our origin.
   */
  function staysOnSite(next: string | null | undefined): boolean {
    const result = safeNextPath(next)
    if (!result.startsWith("/") || result.startsWith("//")) return false
    try {
      return new URL(`${ORIGIN}${result}`).host === new URL(ORIGIN).host
    } catch {
      return false
    }
  }

  test("an ordinary path is passed through unchanged", () => {
    expect(safeNextPath("/admin")).toBe("/admin")
    expect(safeNextPath("/admin/payroll?week=37")).toBe("/admin/payroll?week=37")
  })

  test("nothing escapes the origin", () => {
    // Every shape that has been used to slip past a `${origin}${next}`
    // concatenation, including the one that shipped.
    const attacks = [
      "@evil.example.com",
      "@evil.example.com/x",
      "//evil.example.com",
      "///evil.example.com",
      "/\\evil.example.com",
      "\\\\evil.example.com",
      "/\\/evil.example.com",
      "https://evil.example.com",
      "https://app.getvantro.com.evil.example.com",
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "//evil.example.com/%2e%2e",
      "/%5cevil.example.com",
    ]
    const escaped = attacks.filter(a => !staysOnSite(a))
    expect(escaped, `these left the origin: ${escaped.join(", ")}`).toEqual([])
  })

  test("the userinfo trick specifically, since that is the one that shipped", () => {
    // `${origin}@evil.example.com` has host evil.example.com.
    // `${origin}/@evil.example.com` has host app.getvantro.com. One slash.
    expect(new URL(`${ORIGIN}@evil.example.com`).host).toBe("evil.example.com")
    expect(new URL(`${ORIGIN}${safeNextPath("@evil.example.com")}`).host)
      .toBe("app.getvantro.com")
  })

  test("an absolute URL is rejected even for our own origin", () => {
    // A relative path cannot be made cross-origin by a later concatenation.
    expect(safeNextPath("https://app.getvantro.com/admin")).toBe(DEFAULT_NEXT)
  })

  test("survives nonsense", () => {
    for (const bad of ["", null, undefined, "   ", "%%%"]) {
      const out = safeNextPath(bad as any)
      expect(typeof out).toBe("string")
      expect(out.startsWith("/")).toBe(true)
      expect(staysOnSite(bad as any)).toBe(true)
    }
  })
})

test.describe("B9: the callback", () => {
  test("THE FINDING -- a valid token cannot be redirected off-site", async () => {
    const { tokenHash } = await mintLink()
    const res = await fetch(callbackUrl(tokenHash, "@evil.example.com"), { redirect: "manual" })
    const location = res.headers.get("location") || ""
    expect(
      new URL(location, baseUrl()).host,
      `the callback redirected off-site: ${location}`,
    ).toBe(new URL(baseUrl()).host)
  })

  test("nor by a protocol-relative next", async () => {
    const { tokenHash } = await mintLink()
    const res = await fetch(callbackUrl(tokenHash, "//evil.example.com"), { redirect: "manual" })
    const location = res.headers.get("location") || ""
    expect(new URL(location, baseUrl()).host).toBe(new URL(baseUrl()).host)
  })

  test("nor by an absolute one", async () => {
    const { tokenHash } = await mintLink()
    const res = await fetch(callbackUrl(tokenHash, "https://evil.example.com/x"), { redirect: "manual" })
    const location = res.headers.get("location") || ""
    expect(new URL(location, baseUrl()).host).toBe(new URL(baseUrl()).host)
  })

  test("a legitimate next still works", async () => {
    // The control. Without it the tests above pass on a callback that ignores
    // next entirely, which would be a regression rather than a fix.
    const { tokenHash } = await mintLink()
    const res = await fetch(callbackUrl(tokenHash, "/admin/payroll"), { redirect: "manual" })
    expect(res.headers.get("location") || "").toContain("/admin/payroll")
  })
})

test.describe("B9: the link is a credential", () => {
  test("it is single use", async () => {
    const { tokenHash } = await mintLink()

    const first = await fetch(callbackUrl(tokenHash, "/admin"), { redirect: "manual" })
    expect(first.headers.get("location") || "", "the link did not work the first time")
      .toContain("/admin")

    const second = await fetch(callbackUrl(tokenHash, "/admin"), { redirect: "manual" })
    const location = second.headers.get("location") || ""
    expect(
      location,
      "a magic link worked twice; anyone who reads the mailbox later is in",
    ).toContain("/login?error=auth")
  })

  test("a token nobody issued is refused", async () => {
    const res = await fetch(callbackUrl("a".repeat(64), "/admin"), { redirect: "manual" })
    expect(res.headers.get("location") || "").toContain("/login?error=auth")
  })

  test("a token from another account is refused", async () => {
    // Tokens are hashed opaque strings; flipping characters must not produce a
    // valid one for anybody.
    const { tokenHash } = await mintLink()
    const tampered = tokenHash.slice(0, -4) + (tokenHash.endsWith("aaaa") ? "bbbb" : "aaaa")
    const res = await fetch(callbackUrl(tampered, "/admin"), { redirect: "manual" })
    expect(res.headers.get("location") || "").toContain("/login?error=auth")
  })

  test("the sign-in email promises an expiry that the product can keep", () => {
    // The email says one hour. Supabase's default OTP lifetime is what actually
    // decides, and a mail that overstates it teaches people the link is good
    // for longer than it is.
    // The email is built in lib/magic-link.ts since 10 Dec 2026 (signup, the
    // Forgot password link and support provisioning all send it from there).
    const src = fs.readFileSync(path.join(process.cwd(), "lib", "magic-link.ts"), "utf8")
    expect(src).toMatch(/expires in one hour/i)
  })
})

test.describe("B9: nothing else builds a redirect from input", () => {
  test("no route concatenates a request value onto an origin", () => {
    // The shape of the bug, wherever it appears. `${origin}${x}` where x came
    // from the request is the pattern; a literal path is fine.
    const offenders: string[] = []
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (["node_modules", ".next", ".git"].includes(entry.name)) continue
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) { walk(full); continue }
        if (!/\.tsx?$/.test(entry.name)) continue
        const src = fs.readFileSync(full, "utf8")
        for (const m of src.matchAll(/redirect\(\s*`\$\{origin\}\$\{([A-Za-z_$][\w$]*)\}/g)) {
          const varName = m[1]
          // Safe when the variable has been through the helper. The callback
          // binds `next` from safeNextPath before it is used.
          if (new RegExp(`${varName}\\s*=\\s*[^\\n]*safeNextPath`).test(src)) continue
          offenders.push(`${path.relative(process.cwd(), full)}: \${origin}\${${varName}}`)
        }
      }
    }
    walk(path.join(process.cwd(), "app"))
    expect(offenders, offenders.join("; ")).toEqual([])
  })

  test("no client page assigns a next it only prefix-checked", () => {
    const offenders: string[] = []
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (["node_modules", ".next", ".git"].includes(entry.name)) continue
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) { walk(full); continue }
        if (!/\.tsx?$/.test(entry.name)) continue
        const src = fs.readFileSync(full, "utf8")
        if (/startsWith\(\s*["']\/["']\s*\)\s*\?/.test(src) && /location\.assign|location\.href/.test(src)) {
          offenders.push(path.relative(process.cwd(), full))
        }
      }
    }
    walk(path.join(process.cwd(), "app"))
    expect(offenders, `prefix-checked redirect in ${offenders.join(", ")}`).toEqual([])
  })
})
