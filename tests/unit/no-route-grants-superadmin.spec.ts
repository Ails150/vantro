// Superadmin is Vantro's own role. /api/onboarding used to give it to anybody
// who created a company. Only the two guarded routes below may write it, so a
// new route that does has to be added here on purpose.

import { test, expect } from "@playwright/test"
import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"

const ALLOWED = [
  "support/provision/route.ts", // needs SUPPORT_BOOTSTRAP_SECRET
  "team/transfer-superadmin/route.ts", // needs the current superadmin
]

test("no other API route creates or promotes a superadmin or support user", () => {
  const root = join(process.cwd(), "app", "api")
  const files = (readdirSync(root, { recursive: true }) as string[]).filter((f) => f.endsWith("route.ts"))
  expect(files.length).toBeGreaterThan(100)
  const bad = files.filter((f) =>
    /\brole:\s*['"`](superadmin|support)['"`]|\bis_superadmin:\s*true/.test(readFileSync(join(root, f), "utf8")))
    .map((f) => f.replace(/\\/g, "/")).sort()
  expect(bad).toEqual(ALLOWED)
})
