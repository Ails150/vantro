// lib/magic-link.ts
// A one-tap sign-in link, sent through Resend like every other email.

/**
 * Email a one-tap sign-in link.
 *
 * generateLink only mints the URL -- Supabase does not send it when called
 * through the admin API -- so it goes out through Resend like every other
 * email the product sends, and looks like one.
 */
export async function sendMagicLink(
  service: any,
  email: string,
  appUrl: string,
): Promise<{ ok: boolean; detail?: string }> {
  const { data, error } = await service.auth.admin.generateLink({
    type: 'magiclink',
    email,
    options: { redirectTo: `${appUrl}/auth/callback?next=/admin` },
  })
  const link = data?.properties?.action_link
  if (error || !link) return { ok: false, detail: error?.message || 'no action link' }

  const key = process.env.RESEND_API_KEY
  if (!key) return { ok: false, detail: 'RESEND_API_KEY is not set' }

  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: 'Vantro <noreply@getvantro.com>',
        to: email,
        subject: 'Your Vantro sign-in link',
        html: `<div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:32px">
          <div style="background:#00C896;width:40px;height:40px;border-radius:8px;text-align:center;line-height:40px;margin-bottom:24px">
            <span style="color:#07100D;font-weight:800;font-size:1rem">V</span>
          </div>
          <h2 style="color:#0A1A14;font-size:1.4rem;margin-bottom:12px">Your account is ready</h2>
          <p style="color:#4A6158;line-height:1.6;margin-bottom:24px">Tap the button to sign in. There is no password to set.</p>
          <a href="${link}" style="display:inline-block;background:#00C896;color:#07100D;padding:14px 28px;border-radius:8px;text-decoration:none;font-weight:700">Sign in to Vantro</a>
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

