// POST /api/auth/email-link   { email }
//
// "Forgot password?" on the sign-in page. Emails a one-tap sign-in link that
// lands on /reset-password, where the person can choose a password, through
// Resend like every other email. It used Supabase's own mailer, which did not
// deliver (live signup test, 10 Dec 2026), so a new admin who had lost the
// first link had no way in.
//
// Same answer whether or not the address exists, and nothing for field
// workers, who use Forgot PIN.
import { NextResponse } from "next/server"
import { createServiceClient } from "@/lib/supabase/server"
import { getClientIp, limitCredentialRoute } from "@/lib/rate-limit"
import { escapeLikePattern } from "@/lib/sql-escape"
import { isFieldRole } from "@/lib/roles"
import { sendMagicLink } from "@/lib/magic-link"

export async function POST(request: Request) {
  const body = await request.json().catch(() => null)
  const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : ""
  const done = NextResponse.json({ success: true })
  if (!email || !email.includes("@")) return NextResponse.json({ error: "Enter your email address." }, { status: 400 })
  const ip = getClientIp(request)
  const refusal = await limitCredentialRoute(
    [
      { key: `email-link:ip:${ip}`, max: 10, windowSeconds: 3600 },
      { key: `email-link:email:${email}`, max: 3, windowSeconds: 3600 },
    ],
    () => done, // silent rate-limit
  )
  if (refusal) return refusal
  const service = await createServiceClient()
  const { data: user } = await service.from("users").select("id, role, auth_user_id").ilike("email", escapeLikePattern(email)).maybeSingle()
  if (!user || !user.auth_user_id || isFieldRole(user.role)) return done
  const appUrl = process.env.NEXT_PUBLIC_APP_URL || "https://app.getvantro.com"
  const r = await sendMagicLink(service, email, appUrl, "/reset-password")
  if (!r.ok) console.error("[email-link] not sent:", r.detail)
  return done
}
