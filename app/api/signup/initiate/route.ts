import { vatCheckoutFields, vatLineRates } from '@/lib/vat'
import { NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase/server'
import { getClientIp, limitCredentialRoute } from '@/lib/rate-limit'
import Stripe from 'stripe'
import { PLANS } from '@/lib/billing'
import type { Plan } from '@/lib/plan'
import { generateSlug, getInitials, defaultSchedule as makeDefaultSchedule, companyNameFromEmail } from '@/lib/provisioning'
import { acceptanceColumns } from '@/lib/legal'
import { sendMagicLink } from '@/lib/magic-link'
import { pilotOnEverywhere } from '@/lib/pilot'

function getStripe(): Stripe {
  const key = process.env.STRIPE_SECRET_KEY
  if (!key) throw new Error('STRIPE_SECRET_KEY is not configured')
  return new Stripe(key)
}

/**
 * POST /api/signup/initiate
 *
 * Creates Supabase auth user (unconfirmed) + returns Stripe Checkout URL.
 * Company + admin user record in our DB are NOT created yet — that happens
 * via the Stripe webhook on checkout.session.completed.
 *
 * This means: if the user abandons checkout, no orphan company exists in our DB.
 *
 * Body (free):  { email, companyName, plan: 'free' }
 * Body (paid):  { email, password, companyName, yourName, teamSize, plan }
 *
 * Free asks for two fields and no password: there is nothing to set, because
 * signing in is a magic link. Everything else is derived -- the admin's name
 * comes off the email local part until they change it, and headcount stopped
 * picking a price when the plans changed.
 */
export async function POST(request: Request) {
  // Rate limit: 3 signups per IP per hour, prevents Stripe/Supabase pollution
  const ip = getClientIp(request)
  const refusal = await limitCredentialRoute(
    [{ key: `signup:ip:${ip}`, max: 3, windowSeconds: 3600 }],
    () => NextResponse.json({ error: 'Too many signup attempts. Try again later.' }, { status: 429 }),
  )
  if (refusal) return refusal

  let body: any
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  const { email, password, companyName, yourName, teamSize, plan, acceptedTerms } = body
  const isFree = (plan as Plan) === 'free'

  // Paid only (lib/pilot.ts paidOnlyBilling, switched on for everyone by
  // VANTRO_PAID_ONLY=1): no Free plan, no trial, the card is charged at
  // checkout. Sign-in is still a magic link, so there is no password, and
  // there is no headcount because there is no worker limit.
  const paidOnly = pilotOnEverywhere('paidOnlyBilling')
  if (paidOnly) {
    if (isFree || !PLANS[plan as Plan]) {
      return NextResponse.json({ error: 'Choose Payroll or Suite to sign up' }, { status: 400 })
    }
    if (acceptedTerms !== true) {
      return NextResponse.json({ error: 'Please accept the Terms of Service and the Data Processing Agreement' }, { status: 400 })
    }
    if (!email?.trim() || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(email).trim())) {
      return NextResponse.json({ error: 'Enter a valid work email' }, { status: 400 })
    }
    if (!companyName?.trim()) {
      return NextResponse.json({ error: 'Company name is required' }, { status: 400 })
    }
    return paidOnlySignup(String(email).trim().toLowerCase(), String(companyName).trim(), plan as Plan, String(yourName || '').trim())
  }

  // Checked here, not only in the browser.
  //
  // The checkbox on the signup page is how a person agrees. This is what makes
  // the agreement a fact: a disabled submit button is a courtesy to somebody
  // filling in a form, and anybody posting to this route directly has bypassed
  // it without trying. If the acceptance record is going to be the evidence
  // that a company agreed to the terms and the DPA, then the one place it must
  // be impossible to create a company without one is the server.
  //
  // Strict true. A truthy "false" string, or a 1, means something built this
  // request rather than somebody ticking a box.
  if (acceptedTerms !== true) {
    return NextResponse.json({
      error: 'Please accept the Terms of Service and the Data Processing Agreement',
    }, { status: 400 })
  }

  // Validation. Free is the two-field path, so only the two fields are
  // required; the paid path still needs everything Stripe and the webhook
  // depend on.
  if (!email?.trim()) {
    return NextResponse.json({ error: 'Email is required' }, { status: 400 })
  }
  // NOT REQUIRED ANY MORE on the free path. A company name is four keystrokes
  // between somebody and the product, for a field they can correct in Settings
  // in less time than it takes to type. It is derived from the address instead
  // and the dashboard asks them to confirm it. The paid path still collects it
  // because Stripe puts it on an invoice.
  if (!isFree && !companyName?.trim()) {
    return NextResponse.json({ error: 'Company name is required' }, { status: 400 })
  }
  if (!PLANS[plan as Plan]) {
    return NextResponse.json({ error: 'Invalid plan' }, { status: 400 })
  }
  if (!isFree) {
    if (!password) {
      return NextResponse.json({ error: 'Email and password are required' }, { status: 400 })
    }
    if (password.length < 8) {
      return NextResponse.json({ error: 'Password must be at least 8 characters' }, { status: 400 })
    }
    if (!yourName?.trim()) {
      return NextResponse.json({ error: 'Your name is required' }, { status: 400 })
    }
    if (!teamSize || teamSize < 1 || teamSize > 100) {
      return NextResponse.json({ error: 'Team size must be between 1 and 100' }, { status: 400 })
    }
  }

  // "john.smith@" -> "John Smith". A placeholder they can correct in Account,
  // not a guess we hide: it is better than an empty name on every alert email.
  const derivedName = String(email).split('@')[0]
    .replace(/[._-]+/g, ' ')
    .replace(/\b\w/g, (c: string) => c.toUpperCase())
    .trim() || 'Admin'
  const adminDisplayName = (String(yourName || '').trim().slice(0, 120) || derivedName)
  // What the company is called until somebody says otherwise.
  const effectiveCompanyName = String(companyName || '').trim().slice(0, 120) || companyNameFromEmail(String(email))

  const tier = PLANS[plan as Plan]
  const service = await createServiceClient()
  const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://app.getvantro.com'

  // Step 1: Create Supabase auth user (or detect existing)
  // Using admin API so we can auto-confirm and skip the email loop
  // (Email confirmation can happen post-Stripe if you want — for now we keep things simple)
  const { data: authData, error: authError } = await service.auth.admin.createUser({
    email,
    // Free accounts have no password at all. Generating a throwaway one would
    // leave an unknown credential on the account that nobody can rotate.
    ...(isFree ? {} : { password }),
    email_confirm: true, // Auto-confirm; we'll trust Stripe's verification of the email
    user_metadata: {
      full_name: adminDisplayName,
      company_name: effectiveCompanyName,
      pending_plan: plan,
      ...(isFree ? {} : { pending_team_size: teamSize }),
    },
  })

  if (authError) {
    // Common case: email already exists
    if (authError.message?.toLowerCase().includes('already')) {
      return NextResponse.json({
        error: 'An account with this email already exists',
        detail: 'Please sign in or use a different email',
      }, { status: 409 })
    }
    console.error('[signup/initiate] auth user creation failed:', authError)
    return NextResponse.json({
      error: 'Could not create account',
      detail: authError.message,
    }, { status: 500 })
  }

  const authUserId = authData.user.id

  // Free signs up without Stripe. The paid path relies on the checkout webhook
  // to provision the company, and there is no checkout here, so the rows are
  // created directly. Everything else about the company is identical, which is
  // what lets an upgrade later be a plan change rather than a migration.
  if ((plan as Plan) === 'free') {
    const slug = generateSlug(effectiveCompanyName)
    const defaultSchedule = makeDefaultSchedule()

    const { data: company, error: compErr } = await service
      .from('companies')
      .insert({
        name: effectiveCompanyName,
        slug,
        plan: 'free',
        subscription_status: 'free',
        default_schedule: defaultSchedule,
        // Stamped in the same insert as the company, not in a follow-up
        // update. An update can fail and leave a company that exists with no
        // record of having agreed to anything -- which is the one outcome this
        // whole feature is for.
        //
        // The admin's user row does not exist yet, so dpa_accepted_by_user_id
        // is filled in below once it does. The name and the timestamp are here,
        // and those are what the record has to carry.
        ...acceptanceColumns(adminDisplayName),
      })
      .select('id')
      .single()

    if (compErr || !company) {
      console.error('[signup] free company insert failed:', compErr)
      return NextResponse.json({ error: 'Could not create your company' }, { status: 500 })
    }

    const adminName = adminDisplayName
    const { data: adminUser, error: userErr } = await service.from('users').insert({
      company_id: company.id,
      auth_user_id: authUserId,
      email: email.toLowerCase().trim(),
      name: adminName,
      initials: getInitials(adminName),
      role: 'admin',
      is_active: true,
    }).select('id').single()

    if (userErr) {
      // Roll the company back rather than leave one nobody can sign in to.
      await service.from('companies').delete().eq('id', company.id)
      console.error('[signup] free user insert failed:', userErr)
      return NextResponse.json({ error: 'Could not create your account' }, { status: 500 })
    }

    // Now that the admin has a row, point the acceptance at it. Deliberately
    // not fatal: the name and the timestamp are already on the company and are
    // what the record is made of. Losing the foreign key costs a join; failing
    // the signup over it would throw away a working account for a link that can
    // be repaired.
    if (adminUser?.id) {
      const { error: linkErr } = await service
        .from('companies')
        .update({ dpa_accepted_by_user_id: adminUser.id })
        .eq('id', company.id)
      if (linkErr) console.error('[signup] acceptance user link failed:', linkErr)
    }

    // There is no password and no checkout, so the only way in is the link.
    // A failure to send is fatal to the signup from the user's point of view,
    // so it is reported rather than logged and swallowed.
    const sent = await sendMagicLink(service, email.toLowerCase().trim(), appUrl)
    if (!sent.ok) {
      console.error('[signup] magic link failed:', sent.detail)
      return NextResponse.json({
        error: 'Your account is ready but we could not send the sign-in link',
        detail: 'Try signing in from the login page, which will send a fresh one.',
      }, { status: 502 })
    }

    return NextResponse.json({ ok: true, plan: 'free', companyId: company.id, emailSent: true })
  }

  // Step 2: Create Stripe customer immediately so we can attach metadata
  const customer = await getStripe().customers.create({
    email: email.toLowerCase().trim(),
    name: effectiveCompanyName,
    metadata: {
      auth_user_id: authUserId,
      company_name: effectiveCompanyName,
      admin_name: adminDisplayName,
      plan,
      team_size: String(teamSize),
    },
  })

  // Step 3: Create Stripe Checkout session with 30-day trial
  try {
    const session = await getStripe().checkout.sessions.create({
      mode: 'subscription',
      payment_method_types: ['card'],
      customer: customer.id,
      line_items: [{ price: tier.priceId as string, quantity: 1 }],
      subscription_data: {
        trial_period_days: 30,
        trial_settings: {
          end_behavior: {
            missing_payment_method: 'cancel',
          },
        },
        metadata: {
          auth_user_id: authUserId,
          company_name: effectiveCompanyName,
          admin_name: adminDisplayName,
          admin_email: email.toLowerCase().trim(),
          plan,
          team_size: String(teamSize),
        },
      },
      payment_method_collection: 'always', // force card even on trial
      success_url: `${appUrl}/signup/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${appUrl}/signup?cancelled=true`,
      metadata: {
        auth_user_id: authUserId,
        company_name: effectiveCompanyName,
        plan,
        // The paid company is created by the checkout webhook, minutes later
        // and in a different process. The acceptance happened HERE, when the
        // person ticked the box, so the moment it happened travels with the
        // session rather than being invented at provisioning time -- a
        // timestamp written when Stripe got round to calling us is not a record
        // of when anybody agreed to anything.
        accepted_terms_at: new Date().toISOString(),
        accepted_terms_by: adminDisplayName,
      },
    })

    return NextResponse.json({
      checkoutUrl: session.url,
      sessionId: session.id,
    })
  } catch (err: any) {
    // If checkout fails, roll back auth user so they can retry cleanly
    await service.auth.admin.deleteUser(authUserId).catch(() => {})
    console.error('[signup/initiate] Stripe checkout failed:', err)
    return NextResponse.json({
      error: 'Could not start payment',
      detail: err?.message || String(err),
    }, { status: 500 })
  }
}


/**
 * Paid-only sign-up: an auth user with no password, then a Stripe Checkout
 * that charges today. The company is created by the webhook once the payment
 * succeeds (checkout.session.completed with paid_only=1), and the webhook sends
 * the sign-in link. Abandon the checkout and nothing but an unused auth user
 * exists, which is deleted here if checkout cannot even start.
 */
async function paidOnlySignup(email: string, companyName: string, plan: Plan, yourName = '') {
  const tier = PLANS[plan]
  if (!tier.priceId) {
    console.error('[signup] paid-only: no Stripe price for', plan)
    return NextResponse.json({ error: `${tier.name} cannot be bought yet. Nothing has been charged. Please try again later.` }, { status: 503 })
  }
  const service = await createServiceClient()
  const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://app.getvantro.com'
  const adminName = yourName.slice(0, 120) || email.split('@')[0].replace(/[._-]+/g, ' ').replace(/\b\w/g, (c: string) => c.toUpperCase()).trim() || 'Admin'

  const { data: authData, error: authError } = await service.auth.admin.createUser({
    email,
    email_confirm: true,
    user_metadata: { full_name: adminName, company_name: companyName, pending_plan: plan },
  })
  if (authError || !authData?.user) {
    if (authError?.message?.toLowerCase().includes('already')) {
      return NextResponse.json({ error: 'An account with this email already exists', detail: 'Sign in instead, or use a different email' }, { status: 409 })
    }
    console.error('[signup] paid-only auth user failed:', authError?.message)
    return NextResponse.json({ error: 'Could not create your account. Nothing has been charged. Please try again.' }, { status: 500 })
  }
  const authUserId = authData.user.id

  try {
    const meta = {
      auth_user_id: authUserId,
      company_name: companyName,
      admin_name: adminName,
      plan,
      paid_only: '1',
      accepted_terms_at: new Date().toISOString(),
      accepted_terms_by: adminName,
    }
    const session = await getStripe().checkout.sessions.create({
      mode: 'subscription',
      payment_method_types: ['card'],
      customer_email: email,
      line_items: [{ price: tier.priceId, quantity: 1, ...vatLineRates() }],
      ...vatCheckoutFields(false),
      subscription_data: { metadata: { auth_user_id: authUserId, company_name: companyName, plan, paid_only: '1' } },
      success_url: `${appUrl}/signup/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${appUrl}/signup?cancelled=true`,
      metadata: meta,
    })
    return NextResponse.json({ checkoutUrl: session.url, sessionId: session.id })
  } catch (err: any) {
    await service.auth.admin.deleteUser(authUserId).catch(() => {})
    console.error('[signup] paid-only checkout failed:', err?.message || err)
    return NextResponse.json({ error: 'Payment could not be started. Nothing has been charged. Please try again.' }, { status: 500 })
  }
}
