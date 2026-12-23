import "./limiter-test-env"
import { test, expect } from "@playwright/test"
import fs from "fs"
import path from "path"
import * as installerAuth from "../../app/api/installer/auth/route"
import * as setupPin from "../../app/api/installer/setup-pin/route"
import * as resetPin from "../../app/api/installer/reset-pin/route"
import * as resetPinConfirm from "../../app/api/installer/reset-pin/confirm/route"
import * as emailLink from "../../app/api/auth/email-link/route"
import * as signup from "../../app/api/signup/initiate/route"
import * as join from "../../app/api/join/route"
import * as client from "../../app/api/client/route"
import { checkRateLimit, limitCredentialRoute, rateLimit, redactKey } from "../../lib/rate-limit"
import { installerGate } from "../../lib/installer-rate-limit"

/**
 * Login, PIN and set-up routes refuse when the rate limiter cannot answer.
 *
 * On 10 Dec 2026 the limiter timed out under load on live and let requests
 * through. That is right for a site diary and wrong for a four-digit PIN.
 *
 * These call the real route handlers with the network replaced, so nothing
 * leaves the machine. The stub records every request, which is how "refused
 * BEFORE any account was looked up" is proved rather than assumed.
 */

// One process-wide fetch is being replaced.
test.describe.configure({ mode: "serial" })

const SUPABASE = "http://limiter-test.invalid"
const ENV: Record<string, string> = {
  NEXT_PUBLIC_SUPABASE_URL: SUPABASE,
  NEXT_PUBLIC_SUPABASE_ANON_KEY: "anon-test",
  SUPABASE_SERVICE_ROLE_KEY: "service-test",
}
const savedEnv: Record<string, string | undefined> = {}
const realFetch = globalThis.fetch
const realError = console.error
const realWarn = console.warn

let calls: string[] = []
let logged: string[] = []

type Limiter = () => Promise<Response>
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })

const BROKEN: Record<string, Limiter> = {
  "times out": async () => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError") },
  "gets a database error": async () => json({ message: "too many connections" }, 500),
  "gets an answer it cannot read": async () => json([{ nonsense: true }]),
}
const BLOCKED: Limiter = async () => json([{ allowed: false, hits: 99, retry_after_seconds: 30 }])
const ALLOWED: Limiter = async () => json([{ allowed: true, hits: 1, retry_after_seconds: 0 }])

function stub(limiter: Limiter) {
  calls = []
  globalThis.fetch = (async (input: any) => {
    const url = String(input?.url ?? input)
    calls.push(url)
    if (url.includes("/rpc/check_rate_limit")) return limiter()
    // Everything past the limiter: no such row.
    return json([])
  }) as typeof fetch
}

const pastLimiter = () => calls.filter(u => !u.includes("/rpc/check_rate_limit"))

test.beforeAll(() => {
  for (const [k, v] of Object.entries(ENV)) { savedEnv[k] = process.env[k]; process.env[k] = v }
})
test.beforeEach(() => {
  logged = []
  console.error = (...a: unknown[]) => { logged.push(JSON.stringify(a)) }
  console.warn = (...a: unknown[]) => { logged.push(JSON.stringify(a)) }
})
test.afterEach(() => {
  globalThis.fetch = realFetch
  console.error = realError
  console.warn = realWarn
})
test.afterAll(() => {
  for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
})

const EMAIL = "marcus.holt@example.com"

type Case = {
  name: string
  route: { POST: (r: Request) => Promise<Response> }
  body: Record<string, unknown>
  /** What an over-the-limit caller is told. 200 where the route stays silent on purpose. */
  blocked: number
}

const CASES: Case[] = [
  { name: "installer/auth", route: installerAuth, body: { email: EMAIL, pin: "1234" }, blocked: 429 },
  { name: "installer/setup-pin", route: setupPin, body: { email: EMAIL, code: "123456", pin: "1234" }, blocked: 429 },
  { name: "installer/reset-pin", route: resetPin, body: { email: EMAIL }, blocked: 200 },
  { name: "installer/reset-pin/confirm", route: resetPinConfirm, body: { token: "t", pin: "1234" }, blocked: 429 },
  { name: "auth/email-link", route: emailLink, body: { email: EMAIL }, blocked: 200 },
  { name: "signup/initiate", route: signup, body: { email: EMAIL, plan: "free", acceptedTerms: true }, blocked: 429 },
  { name: "join", route: join, body: { token: "t", name: "Marcus Holt" }, blocked: 429 },
  { name: "client (login)", route: client, body: { action: "login", email: EMAIL, password: "x" }, blocked: 429 },
  { name: "client (set password)", route: client, body: { action: "set_password", token: "t", password: "x" }, blocked: 429 },
]

const post = (c: Case) =>
  new Request("https://app.getvantro.com/api/" + c.name.split(" ")[0], {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-forwarded-for": "203.0.113.9" },
    body: JSON.stringify(c.body),
  })

for (const c of CASES) {
  test.describe(c.name, () => {
    for (const [how, limiter] of Object.entries(BROKEN)) {
      test(`refuses when the limiter ${how}`, async () => {
        const { POST } = c.route
        stub(limiter)
        const res = await POST(post(c))
        expect(res.status).toBe(503)
        expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0)
        const body = await res.json()
        expect(body.error, "nothing for the screen to show").toBeTruthy()
        expect(body.success, "told the person it worked").toBeUndefined()
        expect(calls.length, "never asked the limiter").toBeGreaterThan(0)
        expect(pastLimiter(), "went on to touch accounts").toEqual([])
      })
    }

    test("refuses when the limiter is not configured", async () => {
      const { POST } = c.route
      stub(ALLOWED)
      delete process.env.SUPABASE_SERVICE_ROLE_KEY
      try {
        const res = await POST(post(c))
        expect(res.status).toBe(503)
        expect(pastLimiter()).toEqual([])
      } finally {
        process.env.SUPABASE_SERVICE_ROLE_KEY = ENV.SUPABASE_SERVICE_ROLE_KEY
      }
    })

    test("still gives its usual answer to somebody over the limit", async () => {
      const { POST } = c.route
      stub(BLOCKED)
      const res = await POST(post(c))
      expect(res.status).toBe(c.blocked)
      expect(pastLimiter()).toEqual([])
    })
  })
}

/** installer/auth, setup-pin and client login have a second, per-address limit. */
test("the per-address limit fails closed too, not only the per-IP one", async () => {
  for (const c of CASES.filter(c => ["installer/auth", "installer/setup-pin", "client (login)"].includes(c.name))) {
    const { POST } = c.route
    let n = 0
    stub(async () => (++n === 1 ? ALLOWED() : BROKEN["times out"]()))
    const res = await POST(post(c))
    expect(n, `${c.name} made one check`).toBe(2)
    expect(res.status, c.name).toBe(503)
    expect(pastLimiter().filter(u => u.includes("/rest/v1/")), c.name).toEqual([])
  }
})

test("a working limiter lets people through (guard against refusing everybody)", async () => {
  stub(ALLOWED)
  const res = await limitCredentialRoute([{ key: "t:ip:1", max: 1, windowSeconds: 1 }], () => new Response("no", { status: 429 }))
  expect(res).toBeNull()
})

test("everything else still fails open, so a database blip does not stop a site working", async () => {
  for (const limiter of Object.values(BROKEN)) {
    stub(limiter)
    expect(await checkRateLimit("diary-post:ip:1.2.3.4", 20, 60)).toBe(true)
    expect(await rateLimit("upload:ip:1.2.3.4", 20, 60)).toMatchObject({ allowed: true, degraded: true })
    expect(await installerGate(new Request("https://x/api/installer/jobs", { headers: { authorization: "Bearer a.b.c" } }))).toBeNull()
  }
})

test("no credential route uses a limiter that fails open", () => {
  // Includes security/recovery, which needs a live session and so is not
  // driven above.
  const root = path.join(__dirname, "..", "..", "app", "api")
  for (const r of ["installer/auth", "installer/setup-pin", "installer/reset-pin", "installer/reset-pin/confirm",
    "auth/email-link", "security/recovery", "signup/initiate", "join", "client"]) {
    const src = fs.readFileSync(path.join(root, r, "route.ts"), "utf8")
    expect(src, r).toContain("await limitCredentialRoute(")
    expect(src, r).not.toMatch(/\b(checkRateLimit|rateLimit)\(/)
    // Every refusal is acted on, not just computed.
    const asked = src.match(/= await limitCredentialRoute\(/g)!.length
    const obeyed = src.match(/if \((\w*[rR]efusal)\) return \1/g)?.length ?? 0
    expect(obeyed, `${r} ignores a refusal`).toBe(asked)
  }
})

test.describe("no email address reaches Sentry or the log", () => {
  test("when the check fails, in any way", async () => {
    for (const limiter of [...Object.values(BROKEN), BLOCKED]) {
      for (const kind of ["email", "code"]) {
        logged = []
        stub(limiter)
        await rateLimit(`setup-pin:${kind}:${EMAIL}`, 5, 60)
        const out = logged.join("\n")
        // Sentry is not initialised here, so report() either logs or hands the
        // same payload to a client that drops it. The masking is checked below.
        expect(out).not.toContain("marcus")
      }
    }
  })

  test("the key is masked whatever the bucket calls it", async () => {
    expect(redactKey(`setup-pin:code:${EMAIL}`)).toBe("setup-pin:code:***@example.com")
    expect(redactKey(`installer-auth:email:${EMAIL}`)).toBe("installer-auth:email:***@example.com")
    expect(redactKey(`client-portal:email:${EMAIL}`)).not.toContain("marcus")
    expect(redactKey("mfa-recovery:0f0e0d0c-1111-2222-3333-444455556666")).toBe("mfa-recovery:0f0e0d0c…")
    expect(redactKey("signup:ip:203.0.113.9")).toBe("signup:ip:203.0.113.9")
  })

  test("the limiter never reports an unmasked key", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "..", "lib", "rate-limit.ts"), "utf8")
    const reports = src.match(/await report\([\s\S]*?\n?\s*\}\)/g) || []
    expect(reports.length).toBeGreaterThanOrEqual(5)
    for (const r of reports) {
      expect(r).toContain("safeKey")
      expect(r).not.toMatch(/\{\s*key\s*[,}]/)
    }
  })
})

test("CI never runs two security suites against live at once", () => {
  const yml = fs.readFileSync(path.join(__dirname, "..", "..", ".github", "workflows", "security.yml"), "utf8")
  const job = yml.slice(yml.indexOf("name: security suite"))
  expect(job).toMatch(/concurrency:\s+group: security-suite-live\s+cancel-in-progress: false/)
})
