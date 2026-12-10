// lib/magic-link.ts
// A one-tap sign-in link, sent through Resend like every other email.

/**
 * Email a one-tap sign-in link.
 *
 * generateLink only mints the URL -- Supabase does not send it when called
 * through the admin API -- so it goes out through Resend like every other
 * email the product sends, and looks like one.
 */
/** A link /auth/callback can verify on the server. */
export function authLink(appUrl: string, hashedToken: string, type: 'magiclink' | 'invite' | 'recovery', next: string): string {
  return `${appUrl}/auth/callback?token_hash=${encodeURIComponent(hashedToken)}&type=${type}&next=${encodeURIComponent(next)}`
}

export async function sendMagicLink(
  service: any,
  email: string,
  appUrl: string,
  next = '/admin',
): Promise<{ ok: boolean; detail?: string }> {
  const { data, error } = await service.auth.admin.generateLink({ type: 'magiclink', email })
  const hashed = data?.properties?.hashed_token
  if (error || !hashed) return { ok: false, detail: error?.message || 'no token' }
  // NOT action_link. That goes through Supabase's /verify, which hands the
  // session back in the URL #fragment; /auth/callback runs on the server,
  // never sees a fragment, and sent every new customer to /login?error=auth
  // asking for a password they were told they would not need (found in the
  // live signup test, 10 Dec 2026). token_hash is verified by the callback.
  const link = authLink(appUrl, hashed, 'magiclink', next)
  // Forgot password lands on /reset-password. Its email must not say "there is
  // no password to set" to somebody who asked to set one (owner, 10 Dec 2026).
  const reset = next === '/reset-password'
  const subject = reset ? 'Reset your Vantro password' : 'Your Vantro sign-in link'
  const heading = reset ? 'Reset your password' : 'Your account is ready'
  const body = reset
    ? 'Tap the button to sign in, then choose a new password. If you did not ask for this, ignore this email: nothing has changed.'
    : 'Tap the button to sign in. There is no password to set.'
  const button = reset ? 'Choose a new password' : 'Sign in to Vantro'

  const key = process.env.RESEND_API_KEY
  if (!key) return { ok: false, detail: 'RESEND_API_KEY is not set' }

  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: 'Vantro <noreply@getvantro.com>',
        to: email,
        subject,
        html: `<div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:32px">
          <div style="background:#00C896;width:40px;height:40px;border-radius:8px;text-align:center;line-height:40px;margin-bottom:24px">
            <span style="color:#07100D;font-weight:800;font-size:1rem">V</span>
          </div>
          <h2 style="color:#0A1A14;font-size:1.4rem;margin-bottom:12px">${heading}</h2>
          <p style="color:#4A6158;line-height:1.6;margin-bottom:24px">${body}</p>
          <a href="${link}" style="display:inline-block;background:#00C896;color:#07100D;padding:14px 28px;border-radius:8px;text-decoration:none;font-weight:700">${button}</a>
          <p style="color:#888;font-size:12px;margin-top:24px">This link expires in one hour. Request a new one from the sign-in page at any time.</p>
        </div>`,
      }),
    })
    if (!res.ok) return { ok: false, detail: `resend ${res.status}` }
    return { ok: true }
  } catch (err: any) {
    return { ok: false, detail: err?.message || String(err) }
  }
}

