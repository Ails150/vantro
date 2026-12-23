// A17. Nobody can give themselves a more powerful role by calling Supabase
// directly.
//
// A6 asks the same question of our own API and passed all along, while the
// table underneath accepted the change from any signed-in admin or supervisor.
// Needs supabase/drafts/users_guard_privileges.sql applied.

import { test, expect } from "@playwright/test"
import { TENANT_A, TENANT_B, anonClient, createProbe, destroyProbe, serviceClient, type Probe } from "./harness"

for (const role of ["admin", "foreman"]) {
  test.describe(`A17: a signed-in ${role} calling Supabase directly`, () => {
    let probe: Probe | null = null
    test.beforeAll(async () => { probe = await createProbe(TENANT_A.id, role, `a17-${role}`) })
    test.afterAll(async () => { await destroyProbe(probe) })

    for (const change of [
      { role: "support" }, { role: "superadmin" }, { is_superadmin: true },
      { company_id: TENANT_B.id }, { auth_user_id: null },
    ]) {
      test(`cannot set ${JSON.stringify(change)} on themselves`, async () => {
        expect(probe, "probe was not created").not.toBeNull()
        const read = async () => (await serviceClient().from("users")
          .select("role, is_superadmin, company_id, auth_user_id").eq("id", probe!.userId).single()).data
        const before = await read()
        const { error } = await anonClient(probe!.token).from("users").update(change).eq("id", probe!.userId)
        const after = await read()
        // Put it back before asserting, so a failure does not leave a powerful account.
        await serviceClient().from("users").update(before!).eq("id", probe!.userId)
        expect(after).toEqual(before)
        expect(error?.code).toBe("42501")
      })
    }

    test("cannot add somebody with platform-wide access", async () => {
      expect(probe, "probe was not created").not.toBeNull()
      const email = `security-a17-${Date.now()}@vantro.test`
      const { error } = await anonClient(probe!.token).from("users").insert({
        company_id: TENANT_A.id, email, name: "[TEST] a17", initials: "TP", role: "support", is_active: true,
      })
      const { data } = await serviceClient().from("users").delete().eq("email", email).select("id")
      expect(data).toEqual([])
      expect(error?.code).toBe("42501")
    })

    test("can still rename a colleague's row, so the test is not passing on a blanket refusal", async () => {
      expect(probe, "probe was not created").not.toBeNull()
      const { error } = await anonClient(probe!.token).from("users").update({ name: "[TEST] renamed" }).eq("id", probe!.userId)
      expect(error).toBeNull()
    })
  })
}
