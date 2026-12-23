import { NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase/server'
import { getClientIp, limitCredentialRoute } from '@/lib/rate-limit'
import crypto from 'crypto'
import { escapeLikePattern } from '@/lib/sql-escape'
import { mayHoldPin } from '@/lib/roles'

export async function POST(request: Request) {
  const { email } = await request.json()
  if (!email) return NextResponse.json({ error: 'Email required' }, { status: 400 })

  // Rate limit: per-IP and per-email
  const ip = getClientIp(request)
  const refusal = await limitCredentialRoute(
    [
      { key: `reset-pin:ip:${ip}`, max: 10, windowSeconds: 3600 },
      { key: `reset-pin:email:${email.trim().toLowerCase()}`, max: 3, windowSeconds: 3600 },
    ],
    () => NextResponse.json({ success: true }), // silent rate-limit
  )
  if (refusal) return refusal

  const service = await createServiceClient()
  const { data: user } = await service.from('users').select('id, name, email, role, works_on_site').ilike('email', escapeLikePattern(email.trim())).single()
  if (!user) return NextResponse.json({ success: true }) // silent fail for security

  // THE SAME ALLOWLIST setup-pin ENFORCES, because this route reached the same
  // end by a longer road. setup-pin refuses to put a PIN on an office account:
  // an admin signs in with a password, has no reason to hold a PIN, and a PIN
  // on their row mints a field token in their name. Forgot-PIN asked only
  // whether the address existed, so anybody who knew an admin's email could
  // have a reset link sent to that admin's inbox and, if they could read it,
  // set a four-digit PIN on an administrator account.
  //
  // The refusal is SILENT and identical to the unknown-address answer above.
  // Saying "that account cannot have a PIN" would turn this route into the
  // account oracle the rest of the PIN paths were hardened to close: ask it
  // about an address and it would tell you whether that person runs the
  // company. Nothing is written and no email goes.
  if (!mayHoldPin(user)) {
    console.warn('[reset-pin] refused for a non-field role')
    return NextResponse.json({ success: true })
  }

  const token = crypto.randomBytes(32).toString('hex')
  const expires = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString() // 7 days

  await service.from('users').update({ pin_reset_token: token, pin_reset_expires: expires }).eq('id', user.id)

  const resetUrl = `https://app.getvantro.com/installer/reset-pin?token=${token}`

  if (process.env.RESEND_API_KEY) {
    await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: 'Vantro <noreply@getvantro.com>',
        to: email.trim(),
        subject: 'Reset your Vantro PIN',
        html: `<div style="font-family:Arial,sans-serif;max-width:480px;margin:40px auto">
          <div style="text-align:center;margin-bottom:24px">
            <div style="width:48px;height:48px;background:#00d4a0;border-radius:12px;display:inline-flex;align-items:center;justify-content:center;font-weight:700;font-size:22px;color:#0f1923">V</div>
          </div>
          <h2 style="color:#0f1923;text-align:center">Reset your PIN</h2>
          <p style="color:#444">Hi ${user.name},</p>
          <p style="color:#444">Click the button below to set a new PIN for your Vantro account. This link expires in 7 days.</p>
          <div style="text-align:center;margin:24px 0">
            <a href="${resetUrl}" style="background:#00d4a0;color:#0f1923;font-weight:700;padding:12px 28px;border-radius:10px;text-decoration:none;display:inline-block">Set new PIN →</a>
          </div>
          <p style="color:#888;font-size:12px">If you did not request this, ignore this email. Your PIN will not change.</p>
        </div>`
      })
    }).catch(() => {})
  }

  return NextResponse.json({ success: true })
}