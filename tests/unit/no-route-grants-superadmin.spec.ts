// Superadmin is Vantro's own role. /api/onboarding used to give it to anybody
// who created a company. No API route may write it.

import { test, expect } from "@playwright/test"
import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"

test("no API route creates or promotes a superadmin or support user", () => {
  const root = join(process.cwd(), "app", "api")
  const files = (readdirSync(root, { recursive: true }) as string[]).filter((f) => f.endsWith("route.ts"))
  expect(files.length).toBeGreaterThan(100)
  const bad = files.filter((f) =>
    /\brole:\s*['"`](superadmin|support)['"`]|\bis_superadmin:\s*true/.test(readFileSync(join(root, f), "utf8")))
  expect(bad).toEqual([])
})
