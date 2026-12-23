import { NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase/server'
import { getClientIp, limitCredentialRoute } from '@/lib/rate-limit'
import bcrypt from 'bcryptjs'
import { escapeLikePattern } from '@/lib/sql-escape'
import { mayHoldPin } from '@/lib/roles'
import { CODE_REQUIRED, codeMatches } from '@/lib/pin-setup'

const CODE_WRONG =
  'That email and code do not match, or the code has expired. Check your invite email, ' +
  'or ask your manager to resend it.'

const INVITE_EXPIRED = 'Your invite link has expired. Please ask your manager to resend your invite.'

// A worker's first PIN. Two ways in, both needing the invite email:
//   { email, code, pin }  the 6-digit code printed in the invite (new app)
//   { token, pin }        the link's token (also reset links)
// { email, pin } alone is refused since 10 Dec 2026 (lib/pin-setup.ts).
export async function POST(request: Request) {
  const { pin, token, email, code } = await request.json()
  if (!pin || pin.length !== 4 || !/^\d{4}$/.test(pin)) {
    return NextResponse.json({ error: 'PIN must be 4 digits' }, { status: 400 })
  }

  const ip = getClientIp(request)
  const ipRefusal = await limitCredentialRoute(
    [{ key: `setup-pin:ip:${ip}`, max: 20, windowSeconds: 600 }],
    () => NextResponse.json({ error: 'Too many attempts. Try again in a few minutes.' }, { status: 429 }),
  )
  if (ipRefusal) return ipRefusal

  const service = await createServiceClient()
  let userId: string | null = null

  if (token) {
    // Token path (e.g. a reset/invite link that carries a token).
    const { data: user } = await service
      .from('users')
      .select('id, role, works_on_site, pin_reset_expires')
      .eq('pin_reset_token', token)
      .single()
    if (!user || !user.pin_reset_expires || new Date(user.pin_reset_expires) < new Date()) {
      return NextResponse.json({ error: INVITE_EXPIRED }, { status: 401 })
    }
    // The same allowlist as the email path below. It was missing here, so a
    // token issued for an office account would have set a PIN on it -- the
    // hole the email path was hardened against, reachable one route over.
    if (!mayHoldPin(user)) {
      return NextResponse.json({ error: INVITE_EXPIRED }, { status: 401 })
    }
    userId = user.id
  } else if (email && code) {
    // THE FIRST PIN NEEDS THE EMAILED CODE (owner's decision, 10 Dec 2026).
    // It used to need only the address, which let anybody who knew an invited
    // worker's address choose their PIN for them. lib/pin-setup.ts has the
    // reasoning. One answer for every failure, so this cannot be used to learn
    // who works where.
    const addr = String(email).trim().toLowerCase()
    const emailRefusal = await limitCredentialRoute(
      [{ key: `setup-pin:code:${addr}`, max: 5, windowSeconds: 3600 }],
      () => NextResponse.json({ error: 'Too many attempts. Try again in an hour, or tap Set your PIN in your invite email.' }, { status: 429 }),
    )
    if (emailRefusal) return emailRefusal
    const { data: user } = await service
      .from('users')
      .select('id, pin_hash, role, works_on_site, pin_reset_token, pin_reset_expires')
      .ilike('email', escapeLikePattern(addr))
      .maybeSingle()
    const fresh = !!user?.pin_reset_expires && new Date(user.pin_reset_expires) > new Date()
    if (!user || user.pin_hash || !mayHoldPin(user) || !fresh || !codeMatches(user.pin_reset_token, String(code).trim())) {
      return NextResponse.json({ error: CODE_WRONG }, { status: 401 })
    }
    userId = user.id
  } else if (email) {
    // An app that sends only the address: today's store build (1.2.3) never
    // gets here (its first screen sends it to the PIN pad), and 1.5.0 was
    // never released. Told how to do it instead.
    return NextResponse.json({ error: CODE_REQUIRED, codeRequired: true }, { status: 401 })
  } else {
    return NextResponse.json({ error: INVITE_EXPIRED }, { status: 400 })
  }

  const pin_hash = await bcrypt.hash(pin, 10)
  const { error } = await service.from('users').update({
    pin_hash,
    pin_reset_token: null,
    pin_reset_expires: null,
  }).eq('id', userId)
  if (error) return NextResponse.json({ error: error.message }, { status: 400 })

  return NextResponse.json({ success: true })
}
