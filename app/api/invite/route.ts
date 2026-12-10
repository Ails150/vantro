import { authLink } from '@/lib/magic-link'
import { NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase/server'
import { LIMITS, rateLimit, rateLimitedResponse } from '@/lib/rate-limit'
import { getCallerContext, OWNER_ROLES } from '@/lib/company-context'
import { escapeLikePattern } from '@/lib/sql-escape'
import { newSetupToken, setupCode, setupLink } from '@/lib/pin-setup'
import { FIELD_ROLE, LEGACY_FIELD_ROLE } from '@/lib/roles'

function escapeHtml(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

// Roles an owner may send an invite for. 'admin' is added only for a superadmin
// caller, matching the role picker in AdminDashboard. A missing role (the
// "resend invite" button sends none) means a field worker, as it always has.
const INVITABLE_ROLES = [FIELD_ROLE, LEGACY_FIELD_ROLE, 'foreman', 'subcontractor']

export async function POST(request: Request) {
  // Owners only. This sends Vantro-branded mail to a caller-chosen address and,
  // for dashboard roles, mints a Supabase invite link. A field or foreman
  // session has no business doing either. Callers: AdminDashboard (add member,
  // CSV import, resend), onboarding, and the subcontractor crew routes, which
  // forward the admin's cookie server to server.
  const ctx = await getCallerContext()
  if (!ctx) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!(OWNER_ROLES as readonly string[]).includes(ctx.role)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }
  const user = { id: ctx.authUserId }

  // Limited even though it needs a session.
  //
  // This route sends email to an address chosen by the caller. That makes a
  // compromised or careless admin account into a way to send Vantro-branded
  // mail to anybody, at any volume -- which costs us a sending reputation that
  // takes months to rebuild and cannot be bought back. Ten an hour is far more
  // than onboarding a gang and far less than useful to anyone abusing it.
  const limit = await rateLimit(`invite:user:${user.id}`, LIMITS.invite.max, LIMITS.invite.windowSeconds)
  if (!limit.allowed) {
    return rateLimitedResponse(limit, LIMITS.invite.max, 'Too many invites sent. Try again shortly.')
  }

  const service = await createServiceClient()
  const body = await request.json().catch(() => null)
  if (!body || typeof body !== 'object') return NextResponse.json({ error: 'Invalid body' }, { status: 400 })
  const email = typeof body.email === 'string' ? body.email.trim() : ''
  const rawName = typeof body.name === 'string' ? body.name : ''
  const role = (typeof body.role === 'string' && body.role.trim()) ? body.role.trim().toLowerCase() : FIELD_ROLE
  if (!email) return NextResponse.json({ error: 'Email required' }, { status: 400 })
  const allowed = ctx.role === 'superadmin' ? [...INVITABLE_ROLES, 'admin'] : INVITABLE_ROLES
  if (!allowed.includes(role)) {
    return NextResponse.json({ error: 'You cannot invite that role' }, { status: 403 })
  }
  const name = escapeHtml(rawName)

  // Dashboard users (admin + foreman) get the set-password invite flow.
  // Installers get the app-download email instead.
  const isDashboardUser = role === 'foreman' || role === 'admin'
  const isAdmin = role === 'admin'
  const roleLabel = isAdmin ? 'Admin' : 'Supervisor'
  const roleArticle = isAdmin ? 'an' : 'a'
  const roleBlurb = isAdmin
    ? 'Your manager has added you as an <strong style="color:#0A1A14">Admin</strong> on Vantro. You have full access to the dashboard - jobs, team, diary alerts, QA, payroll and company settings.'
    : 'Your manager has added you as a <strong style="color:#0A1A14">Supervisor</strong> on Vantro. You have full access to the dashboard - jobs, team, diary alerts, QA and payroll.'
  // Field role shown in the installer-style (app + PIN) email.
  const fieldLabel = role === 'subcontractor' ? 'Subcontractor' : 'Installer'

  if (isDashboardUser) {
    const { data, error } = await service.auth.admin.generateLink({
      type: 'invite',
      email,
      options: { redirectTo: 'https://app.getvantro.com/auth/callback?next=/set-password' }
    })
    if (error) return NextResponse.json({ error: error.message }, { status: 400 })
    const inviteUrl = data?.properties?.hashed_token ? authLink('https://app.getvantro.com', data.properties.hashed_token, 'invite', '/set-password') : null
    if (!inviteUrl) return NextResponse.json({ error: 'Could not generate invite link' }, { status: 400 })

    await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + process.env.RESEND_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: 'Vantro <noreply@getvantro.com>',
        to: email,
        subject: `You have been added to Vantro as ${roleArticle} ${roleLabel}`,
        html: `<div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:32px">
          <div style="background:#00C896;width:40px;height:40px;border-radius:8px;display:flex;align-items:center;justify-content:center;margin-bottom:24px">
            <span style="color:#07100D;font-weight:800;font-size:1rem">V</span>
          </div>
          <h2 style="color:#0A1A14;font-size:1.4rem;margin-bottom:12px">Welcome to Vantro</h2>
          <p style="color:#4A6158;line-height:1.6;margin-bottom:8px">Hi ${name || 'there'},</p>
          <p style="color:#4A6158;line-height:1.6;margin-bottom:24px">${roleBlurb}</p>
          <ol style="color:#4A6158;line-height:2;margin-bottom:24px">
            <li>Click the button below to accept your invite</li>
            <li>Set your password</li>
            <li>Sign in at app.getvantro.com/login</li>
          </ol>
          <a href="${inviteUrl}" style="display:inline-block;background:#00C896;color:#07100D;padding:14px 28px;border-radius:8px;text-decoration:none;font-weight:700;font-size:0.95rem">Accept invite and set password</a>
          <p style="color:#888;font-size:12px;margin-top:24px">Link expires in 24 hours. Ask your manager to resend if expired.</p>

          <div style="margin-top:32px;padding-top:24px;border-top:1px solid #DCE5E0">
            <p style="color:#0A1A14;font-weight:700;margin-bottom:8px">Before you roll out to your team</p>
            <p style="color:#4A6158;line-height:1.6;margin-bottom:12px">Send the Installer How-To Guide to every installer before they start. All docs are inside Vantro at <strong style="color:#0A1A14">gear icon then Compliance</strong>:</p>
            <p style="line-height:2;margin-bottom:0">
              <a href="https://app.getvantro.com/legal/Vantro_Installer_HowTo_Guide.pdf" style="color:#0F6E56;text-decoration:none;font-weight:600">Installer How-To Guide</a><br>
              <a href="https://app.getvantro.com/legal/Vantro_Privacy_Policy.pdf" style="color:#0F6E56;text-decoration:none;font-weight:600">Privacy Policy</a><br>
              <a href="https://app.getvantro.com/legal/Vantro_Data_Processing_Agreement.pdf" style="color:#0F6E56;text-decoration:none;font-weight:600">Data Processing Agreement</a>
            </p>
          </div>

          <p style="color:#888;font-size:12px;margin-top:24px">Vantro - app.getvantro.com</p>
        </div>`
      })
    })
    return NextResponse.json({ success: true })
  }

  // Installer - plain email, no Supabase auth needed.
  //
  // The first PIN needs a one-time code from this email (lib/pin-setup.ts).
  // Sending the invite again issues a new one and retires the old. A worker
  // who already has a PIN keeps it: this only sets up the code.
  const { data: worker } = await service
    .from('users')
    .select('id, pin_hash')
    .eq('company_id', ctx.companyId)
    .ilike('email', escapeLikePattern(email))
    .maybeSingle()
  let setupBlock = `<p style="color:#4A6158;line-height:1.6;margin-top:16px;margin-bottom:4px">Your manager will send you a code to set your PIN.</p>`
  if (worker && !worker.pin_hash) {
    const { token, expires } = newSetupToken()
    const { error: tokErr } = await service.from('users').update({ pin_reset_token: token, pin_reset_expires: expires }).eq('id', worker.id)
    if (tokErr) {
      console.error('[invite] could not store the setup code:', tokErr.message)
      return NextResponse.json({ error: 'Could not create the setup code. Nothing was sent; try again.' }, { status: 500 })
    }
    const code = setupCode(token)
    setupBlock = `
        <p style="color:#4A6158;line-height:1.6;margin-top:16px;margin-bottom:12px">Tap the button on your phone and choose a 4-digit PIN:</p>
        <a href="${setupLink(token)}" style="display:inline-block;background:#00C896;color:#07100D;padding:14px 28px;border-radius:8px;text-decoration:none;font-weight:700;font-size:0.95rem">Set your PIN</a>
        <p style="color:#4A6158;line-height:1.6;margin-top:16px;margin-bottom:4px">Or in the app: tap <strong style="color:#0A1A14">New installer? Tap here to set up</strong>, enter this email address and this code:</p>
        <p style="font-size:28px;font-weight:800;letter-spacing:6px;color:#0A1A14;margin:8px 0 4px">${code}</p>
        <p style="color:#888;font-size:12px;margin-top:4px">The button and the code work once, for 7 days. Then open the app and sign in with this email address and your PIN.</p>`
  } else if (worker?.pin_hash) {
    setupBlock = `<p style="color:#4A6158;line-height:1.6;margin-top:16px;margin-bottom:4px">You already have a PIN. Open the app and sign in with this email address and your PIN. Forgotten it? Tap <strong style="color:#0A1A14">Forgot PIN</strong> in the app.</p>`
  }

  await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'Authorization': 'Bearer ' + process.env.RESEND_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: 'Vantro <noreply@getvantro.com>',
      to: email,
      subject: "You've been added to Vantro - download the app",
      html: `<div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:32px">
        <div style="background:#00C896;width:40px;height:40px;border-radius:8px;display:flex;align-items:center;justify-content:center;margin-bottom:24px">
          <span style="color:#07100D;font-weight:800;font-size:1rem">V</span>
        </div>
        <h2 style="color:#0A1A14;font-size:1.4rem;margin-bottom:12px">Welcome to Vantro</h2>
        <p style="color:#4A6158;line-height:1.6;margin-bottom:8px">Hi ${name || 'there'},</p>
        <p style="color:#4A6158;line-height:1.6;margin-bottom:24px">Your manager has added you as ${fieldLabel === 'Subcontractor' ? 'a' : 'an'} <strong style="color:#0A1A14">${fieldLabel}</strong> on Vantro. Use the app to sign in to jobs, log your diary and complete QA checklists on site.</p>

        <p style="color:#0A1A14;font-weight:700;margin-bottom:12px">Step 1 - Download the app</p>
        <a href="https://apps.apple.com/app/vantro/id6762612407" style="display:inline-block;background:#0A1A14;color:#FFFFFF;padding:14px 24px;border-radius:8px;text-decoration:none;font-weight:700;font-size:0.95rem;margin-right:8px;margin-bottom:8px">Download on App Store</a>
        <a href="https://play.google.com/store/apps/details?id=com.getvantro.app" style="display:inline-block;background:#0A1A14;color:#FFFFFF;padding:14px 24px;border-radius:8px;text-decoration:none;font-weight:700;font-size:0.95rem;margin-bottom:8px">Get it on Google Play</a>
        <p style="color:#4A6158;line-height:1.6;margin-top:16px;margin-bottom:4px">Tap the button for your phone - iPhone users use the App Store, Android users use Google Play.</p>

        <p style="color:#0A1A14;font-weight:700;margin-top:24px;margin-bottom:8px">Step 2 - Set up your PIN</p>
        ${setupBlock}

        <p style="color:#0A1A14;font-weight:700;margin-top:24px;margin-bottom:8px">Step 3 - Read this before you start</p>
        <p style="color:#4A6158;line-height:1.6;margin-bottom:12px">Vantro records when you sign in and sign out of your shifts so your hours are logged accurately. The short guide below explains how to use the app on site - please take 5 minutes to read it before you start:</p>
        <p style="line-height:2;margin-bottom:12px">
          <a href="https://app.getvantro.com/legal/Vantro_Installer_HowTo_Guide.pdf" style="color:#0F6E56;text-decoration:none;font-weight:700">Installer How-To Guide (PDF)</a>
        </p>
        <p style="color:#4A6158;line-height:1.6;font-size:13px;margin-bottom:16px">If anything in the guide is not clear, ask your manager.</p>

        <p style="color:#888;font-size:12px;margin-top:24px">Need help? Contact your manager.</p>
        <p style="color:#888;font-size:12px">Vantro - getvantro.com</p>
      </div>`
    })
  })

  return NextResponse.json({ success: true })
}
