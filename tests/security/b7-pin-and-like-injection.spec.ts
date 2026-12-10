import { test, expect } from "@playwright/test"
import bcrypt from "bcryptjs"
import { TENANT_A, assertOnlyTestTenants, baseUrl, serviceClient } from "./harness"
import { escapeLikePattern, looksLikePattern } from "../../lib/sql-escape"
import { newSetupToken } from "../../lib/pin-setup"

/**
 * B7 -- PIN lockout, and the thing found while testing it.
 *
 * The PIN route is carefully built: a per-IP limit, a per-account limit so
 * rotating addresses buys no extra guesses, a lockout after five wrong PINs,
 * one error message whatever went wrong, and a bcrypt comparison against a
 * dummy hash on the unknown-email path so the response time does not answer
 * "does this person have an account".
 *
 * All of that was defeated by one character.
 *
 * `.ilike("email", input)` sends the input as a LIKE PATTERN, not as a value.
 * PostgREST parameterises everything, so no quote ever escapes and this is not
 * SQL injection -- which is why it survived a read-through. But in a LIKE
 * pattern `%` means "anything". A sign-in carrying the email
 *
 *     security-b7-probe-%@vantro.test
 *
 * came back 200 from production with a working ninety-day field token for an
 * account whose address the caller never knew. The email was never a filter;
 * it was a search.
 *
 * Five routes took request input into ilike(): sign-in, the check-only branch,
 * setup-pin, reset-pin, and the admin password reset. setup-pin is the worst of
 * them -- it sets a PIN on any account that does not yet have one, so a pattern
 * narrowing to one PIN-less installer is a complete account takeover without
 * ever knowing who they are.
 */

// SERIAL, and not for tidiness. These tests share one account, one per-address
// rate limit and one per-IP rate limit, and the file is a sequence of
// deliberate failures. Run in parallel they exhaust each other's budgets and
// report the product broken -- which is exactly what happened: "the correct PIN
// does not work" from a route that was working perfectly.
test.describe.configure({ mode: "serial" })

const PIN = "1234"
const WRONG = "9999"
let email = ""
let userId = ""
let prefix = ""

test.beforeAll(async () => {
  assertOnlyTestTenants(TENANT_A.id)

  prefix = `security-b7-${Date.now()}-${Math.floor(Math.random() * 1e4)}`
  email = `${prefix}@vantro.test`
  const service = serviceClient()
  const { data, error } = await service
    .from("users")
    .insert({
      company_id: TENANT_A.id,
      email,
      name: "[TEST] b7",
      initials: "TB",
      role: "installer",
      is_active: true,
      pin_hash: await bcrypt.hash(PIN, 10),
    })
    .select("id")
    .single()
  if (error || !data) throw new Error(`b7 setup failed: ${error?.message}`)
  userId = (data as any).id
})

test.afterAll(async () => {
  if (email) await serviceClient().from("users").delete().eq("email", email)
})

/**
 * Reset the account between tests so each starts from a known state.
 *
 * Clears BOTH RATE LIMITS as well as the lockout, and that is not tidiness.
 * Three different controls on this route all answer "no", and a test that
 * cannot tell them apart proves none of them:
 *
 *   - The first version of the lockout test burned its five attempts, got a 429
 *     from the per-address limiter on the sixth, and reported that the lockout
 *     did nothing.
 *   - The second version cleared the address key and still failed, because a
 *     spec that makes forty sign-in attempts exhausts the PER-IP limit -- 20 in
 *     ten minutes -- and after that every request is a 429 whatever it carries.
 *
 * Both limiters are proved properly in f23-rate-limits.spec.ts. Here they have
 * to be out of the way, or this spec is measuring the wrong control.
 */
async function unlock() {
  const service = serviceClient()
  await service
    .from("users")
    .update({ pin_attempts: 0, pin_locked_until: null })
    .eq("id", userId)
  await service.from("rate_limit_hits").delete().like("key", `installer-auth:%${email}`)

  // The per-IP bucket, found by RECENCY rather than by address.
  //
  // Asking api.ipify.org what our address is does not reliably give the address
  // the server saw: the two connections can take different families, and an
  // IPv6 request to Vercel with an IPv4 answer from ipify leaves the real
  // bucket untouched. That produced a 429 the spec read as the route refusing a
  // malformed PIN for the wrong reason.
  //
  // Every installer-auth IP hit in the last two minutes is this run's, give or
  // take a real installer signing in at that exact moment -- whose counter
  // simply resets, which costs them nothing.
  const since = new Date(Date.now() - 120_000).toISOString()
  await service
    .from("rate_limit_hits")
    .delete()
    .like("key", "installer-auth:ip:%")
    .gte("hit_at", since)
}

async function signIn(body: Record<string, unknown>) {
  const res = await fetch(`${baseUrl()}/api/installer/auth`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
  return { status: res.status, body: await res.json().catch(() => ({})) }
}

test("the setup is real", async () => {
  expect(userId, "no test installer; every assertion below would be vacuous").toBeTruthy()
  await unlock()
  const ok = await signIn({ email, pin: PIN })
  expect(ok.status, "the correct PIN does not work, so nothing below means anything").toBe(200)
  expect(ok.body.token).toBeTruthy()
})

test.describe("the escaper itself", () => {
  test("neutralises every LIKE metacharacter", () => {
    expect(escapeLikePattern("a%b")).toBe("a\\%b")
    expect(escapeLikePattern("a_b")).toBe("a\\_b")
    // The backslash has to go first, or escaping the wildcards double-escapes
    // anything that already contained one.
    expect(escapeLikePattern("a\\b")).toBe("a\\\\b")
    expect(escapeLikePattern("a\\%b")).toBe("a\\\\\\%b")
  })

  test("leaves a real address alone", () => {
    // If it mangled ordinary addresses, every installer would be locked out and
    // the fix would be worse than the bug.
    for (const addr of ["marcus@holts.co.uk", "a.b-c+d@sub.example.com", "O'Brien@x.com"]) {
      expect(escapeLikePattern(addr)).toBe(addr)
    }
  })

  test("survives null and undefined", () => {
    expect(escapeLikePattern(undefined as any)).toBe("")
    expect(escapeLikePattern(null as any)).toBe("")
  })

  test("looksLikePattern spots the probe", () => {
    expect(looksLikePattern("%@holts.co.uk")).toBe(true)
    expect(looksLikePattern("marcus@holts.co.uk")).toBe(false)
  })
})

test.describe("B7: a wildcard is not an email address", () => {
  // Each of these was a working attack before the fix. They are written as
  // patterns that single out THIS test's own account, so nothing here can touch
  // a real user even if the fix were reverted.

  test("sign-in refuses a pattern that would match a real account", async () => {
    await unlock()
    const attack = await signIn({ email: `${prefix.slice(0, -4)}%@vantro.test`, pin: PIN })
    expect(
      attack.status,
      `a LIKE pattern authenticated: ${JSON.stringify(attack.body).slice(0, 160)}`,
    ).not.toBe(200)
    expect(attack.body.token, "a token was issued to a pattern").toBeUndefined()
  })

  test("a bare % authenticates nobody", async () => {
    await unlock()
    const attack = await signIn({ email: "%", pin: PIN })
    expect(attack.status).not.toBe(200)
    expect(attack.body.token).toBeUndefined()
  })

  test("an underscore is not a single-character wildcard either", async () => {
    await unlock()
    // `_` matches exactly one character, so this is the same attack with a
    // narrower net -- and the one people forget when they only escape `%`.
    const attack = await signIn({ email: email.replace("@", "_"), pin: PIN })
    expect(attack.status).not.toBe(200)
  })

  test("check-only answers nothing at all any more", async () => {
    // It used to look the address up. It is a constant now -- see the route --
    // so a pattern cannot learn anything from it because neither can a real
    // address. Covered properly in the block below.
    const attack = await signIn({ checkOnly: true, email: `${prefix.slice(0, -4)}%@vantro.test` })
    const real = await signIn({ checkOnly: true, email })
    expect(JSON.stringify(attack.body)).toBe(JSON.stringify(real.body))
  })

  test("setup-pin refuses a pattern", async () => {
    // The worst of the five. It sets a PIN on any account without one, so a
    // pattern narrowing to a single PIN-less installer is a takeover.
    const res = await fetch(`${baseUrl()}/api/installer/setup-pin`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: `${prefix.slice(0, -4)}%@vantro.test`, pin: "4321" }),
    })
    expect(res.status, "a pattern reached setup-pin").not.toBe(200)
  })

  test("reset-pin refuses a pattern", async () => {
    const res = await fetch(`${baseUrl()}/api/installer/reset-pin`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: `${prefix.slice(0, -4)}%@vantro.test` }),
    })
    const body = await res.json().catch(() => ({}))
    // These routes answer uniformly by design, so the assertion is that no
    // reset email was actually sent for a pattern -- visible as the PIN reset
    // token NOT being set on the account.
    expect(body.token).toBeUndefined()
    const { data } = await serviceClient()
      .from("users").select("pin_reset_token").eq("id", userId).maybeSingle()
    expect(
      (data as any)?.pin_reset_token,
      "a pattern triggered a PIN reset on a real account",
    ).toBeFalsy()
  })

  test("no route puts raw request input into ilike any more", () => {
    // The durable half. A sixth route added next month with .ilike('email',
    // body.email) re-opens all of this, and nothing else would notice.
    const fs = require("fs") as typeof import("fs")
    const path = require("path") as typeof import("path")
    const offenders: string[] = []
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (["node_modules", ".next", ".git"].includes(entry.name)) continue
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) { walk(full); continue }
        if (!/\.tsx?$/.test(entry.name)) continue
        // The escaper's own documentation quotes the vulnerable call in order
        // to explain it. A scanner that flags the fix for describing the bug is
        // a scanner somebody switches off.
        if (full.endsWith(path.join("lib", "sql-escape.ts"))) continue
        const src = fs.readFileSync(full, "utf8")
        for (const m of src.matchAll(/\.i?like\(\s*['"][^'"]+['"]\s*,\s*([^)]+)\)/g)) {
          const arg = m[1].trim()
          if (arg.includes("escapeLikePattern")) continue
          // A literal pattern written by us is fine; input is not.
          if (/^['"`]/.test(arg)) continue
          offenders.push(`${path.relative(process.cwd(), full)}: .ilike(..., ${arg.slice(0, 60)})`)
        }
      }
    }
    for (const root of ["app", "lib"]) walk(path.join(process.cwd(), root))
    expect(offenders, offenders.join("; ")).toEqual([])
  })
})

test.describe("B7: the lockout", () => {
  test("five wrong PINs lock the account", async () => {
    await unlock()
    for (let i = 0; i < 5; i++) {
      const r = await signIn({ email, pin: WRONG })
      expect(r.status, `attempt ${i + 1} should be refused`).toBe(401)
    }

    // Clear the LIMITER but not the lockout, so the refusal below can only be
    // the lockout. Without this the sixth request is a 429 and the test cannot
    // tell a working lockout from a working rate limiter.
    const svc = serviceClient()
    await svc.from("rate_limit_hits").delete().like("key", `installer-auth:%${email}`)
    await svc.from("rate_limit_hits").delete()
      .like("key", "installer-auth:ip:%")
      .gte("hit_at", new Date(Date.now() - 120_000).toISOString())

    // The proof: the CORRECT PIN is now refused too. Without this the test only
    // shows that wrong PINs are rejected, which they would be anyway.
    const correct = await signIn({ email, pin: PIN })
    expect(
      correct.status,
      "the correct PIN still worked after five failures; the lockout does nothing",
    ).toBe(401)

    const { data } = await serviceClient()
      .from("users").select("pin_locked_until").eq("id", userId).maybeSingle()
    expect((data as any)?.pin_locked_until, "no lockout was recorded").toBeTruthy()
    const until = Date.parse((data as any).pin_locked_until)
    expect(until).toBeGreaterThan(Date.now())
    // Fifteen minutes in the product. Long enough to make 10,000 guesses take
    // years, short enough that a worker who fat-fingered it is not stranded.
    expect((until - Date.now()) / 60000).toBeLessThanOrEqual(16)
  })

  test("the lockout clears, and a good PIN works again", async () => {
    await unlock()
    const ok = await signIn({ email, pin: PIN })
    expect(ok.status, "clearing the lockout did not restore access").toBe(200)
  })

  test("a successful sign-in resets the counter", async () => {
    await unlock()
    await signIn({ email, pin: WRONG })
    await signIn({ email, pin: WRONG })
    await signIn({ email, pin: PIN })
    const { data } = await serviceClient()
      .from("users").select("pin_attempts, pin_locked_until").eq("id", userId).maybeSingle()
    // Otherwise three more mistakes over the following weeks lock somebody out
    // for reasons they cannot possibly connect.
    expect((data as any)?.pin_attempts).toBe(0)
    expect((data as any)?.pin_locked_until).toBeNull()
  })
})

test.describe("B7: what a failure discloses", () => {
  test("an unknown address and a wrong PIN are indistinguishable", async () => {
    await unlock()
    const unknown = await signIn({ email: `nobody-${Date.now()}@vantro.test`, pin: PIN })
    const wrong = await signIn({ email, pin: WRONG })
    expect(unknown.status).toBe(wrong.status)
    expect(JSON.stringify(unknown.body)).toBe(JSON.stringify(wrong.body))
  })

  test("a short PIN is refused before anything is looked up", async () => {
    await unlock()
    const r = await signIn({ email, pin: "12" })
    expect(r.status).toBe(400)
  })

  test("THE ORACLE IS CLOSED: check-only cannot distinguish any two addresses", async () => {
    // It used to answer "does this address have an account, and does it have a
    // PIN" -- the exact question every other line of this route works to avoid
    // answering. Rate limiting it only made the answer slower to collect.
    //
    // It is a constant now. The app stopped sending it at version 1.5.0; the
    // branch survives purely so that builds already on people's phones are not
    // broken, and it performs no lookup.
    await unlock()
    const real = await signIn({ checkOnly: true, email })
    const unknown = await signIn({ checkOnly: true, email: `nobody-${Date.now()}@vantro.test` })
    const nonsense = await signIn({ checkOnly: true, email: "%" })

    expect(real.status).toBe(unknown.status)
    expect(JSON.stringify(real.body), "a real address answers differently from an unknown one")
      .toBe(JSON.stringify(unknown.body))
    expect(JSON.stringify(nonsense.body)).toBe(JSON.stringify(real.body))
    // And it says nothing about a PIN either, which was the second half of the
    // disclosure: "this person has an account but has not set one up yet".
    expect(real.body.exists).toBe(true)
    expect(real.body.hasPin).toBe(true)
  })

  test("the constant sends an old build to the PIN pad, not into a lockout", async () => {
    // Why it is a constant rather than a deletion. An old build sends
    // { email, pin: "0000", checkOnly: true } on its email screen. If the
    // branch were gone that would fall through to the sign-in path as a real
    // attempt with PIN 0000 -- five taps of Continue and the worker is locked
    // out of their own account by a screen asking for their email address.
    await unlock()
    const before = await serviceClient()
      .from("users").select("pin_attempts").eq("id", userId).maybeSingle()
    for (let i = 0; i < 6; i++) {
      await signIn({ email, pin: "0000", checkOnly: true })
    }
    const after = await serviceClient()
      .from("users").select("pin_attempts, pin_locked_until").eq("id", userId).maybeSingle()
    expect((after.data as any)?.pin_attempts).toBe((before.data as any)?.pin_attempts ?? 0)
    expect((after.data as any)?.pin_locked_until).toBeNull()
  })

  test("setup-pin refuses to give an ADMIN a PIN", async () => {
    // Found by a probe against production, not by reading. It sent this route
    // an admin's address with four digits and got 200 -- a PIN set on an
    // administrator's account, with no credential and no invite token.
    //
    // An admin signs in with a password and has no reason to hold a PIN, which
    // means they permanently satisfy the route's "no PIN yet" condition. Every
    // admin account was standing open to anybody who knew the address, and the
    // PIN would mint a field token in their name.
    const service = serviceClient()
    const adminEmail = `security-b7-admin-${Date.now()}@vantro.test`
    const { data: made } = await service
      .from("users")
      .insert({
        company_id: TENANT_A.id, email: adminEmail, name: "[TEST] b7 admin",
        initials: "TA", role: "admin", is_active: true,
      })
      .select("id")
      .single()
    expect(made, "could not create the admin probe").toBeTruthy()

    try {
      const res = await fetch(`${baseUrl()}/api/installer/setup-pin`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: adminEmail, pin: "4321" }),
      })
      expect(res.status, "an admin account was given a PIN by an anonymous request")
        .not.toBe(200)

      const { data: after } = await service
        .from("users").select("pin_hash").eq("id", (made as any).id).single()
      expect((after as any)?.pin_hash, "a PIN was actually written to an admin account")
        .toBeFalsy()
    } finally {
      await service.from("users").delete().eq("email", adminEmail)
    }
  })

  test("and it still works for an installer, which is what it is for", async () => {
    // The control. Refusing everybody would "fix" the test above and break
    // onboarding for every new worker.
    const service = serviceClient()
    const newbie = `security-b7-newbie-${Date.now()}@vantro.test`
    const { data: made } = await service
      .from("users")
      .insert({
        company_id: TENANT_A.id, email: newbie, name: "[TEST] b7 newbie",
        initials: "TN", role: "installer", is_active: true,
      })
      .select("id")
      .single()
    expect(made).toBeTruthy()

    try {
      // A first PIN needs the invite's token since 10 Dec 2026 (lib/pin-setup).
      const invite = newSetupToken()
      await service.from("users").update({ pin_reset_token: invite.token, pin_reset_expires: invite.expires }).eq("id", (made as any).id)
      const res = await fetch(`${baseUrl()}/api/installer/setup-pin`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: invite.token, pin: "4321" }),
      })
      expect(res.status, "a new installer can no longer set their PIN").toBe(200)
    } finally {
      await service.from("users").delete().eq("email", newbie)
    }
  })

  test("setup-pin gives one answer whether the address is unknown or already set", async () => {
    // The oracle moved here when it left the sign-in route, and moving it is
    // not removing it. setup-pin used to answer 401 "invite expired" for an
    // unknown address and 400 "a PIN is already set" for a known one, which is
    // the same question answered by a different route.
    const known = await fetch(`${baseUrl()}/api/installer/setup-pin`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, pin: "4321" }),
    })
    const unknown = await fetch(`${baseUrl()}/api/installer/setup-pin`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: `nobody-${Date.now()}@vantro.test`, pin: "4321" }),
    })
    expect(known.status, "a known address answers differently from an unknown one")
      .toBe(unknown.status)
    expect(await known.text()).toBe(await unknown.text())

    // And the one message it does give names both of the things the person can
    // actually do next, or it is a dead end.
    const body = await (await fetch(`${baseUrl()}/api/installer/setup-pin`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, pin: "4321" }),
    })).json()
    expect(String(body.error)).toMatch(/forgot pin/i)
    expect(String(body.error)).toMatch(/manager/i)
  })
})
