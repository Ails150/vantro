import { vatCheckoutFields, vatLineRates } from '@/lib/vat'
import { NextResponse } from 'next/server'
import { createClient, createServiceClient } from '@/lib/supabase/server'
import Stripe from 'stripe'
import { purchasable, PLANS } from '@/lib/billing'
import { pilotOn } from '@/lib/pilot'
import type { Plan } from '@/lib/plan'

function getStripe(): Stripe {
  const key = process.env.STRIPE_SECRET_KEY
  if (!key) throw new Error("STRIPE_SECRET_KEY is not configured")
  return new Stripe(key)
}

export async function POST(request: Request) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorised' }, { status: 401 })

  const { newPlan } = await request.json() as { newPlan: Plan }
  const service = await createServiceClient()

  const { data: userData } = await service
    .from('users')
    .select('company_id, role')
    .eq('auth_user_id', user.id)
    .single()
  if (!userData) return NextResponse.json({ error: 'User not found' }, { status: 404 })
  // Changing the plan spends the company's money. Owners only; support is
  // excluded on purpose, a platform user should not bill a customer.
  if (!['admin', 'superadmin'].includes(userData.role)) {
    return NextResponse.json({ error: 'Only an admin can change the plan.' }, { status: 403 })
  }

  // After the role check, so a caller who may not change the plan learns
  // nothing about which plans are configured.
  const buyable = purchasable(newPlan)
  if (!buyable.ok) {
    // 503, not 400, when the plan is real but unconfigured: it is our
    // fault, not the caller's, and a 400 hides it in the noise.
    if (buyable.reason === 'not_configured') {
      console.error('[billing] plan not purchasable:', buyable.detail)
      return NextResponse.json({ error: 'That plan is temporarily unavailable. Please contact support.' }, { status: 503 })
    }
    return NextResponse.json({ error: 'Invalid plan', detail: buyable.detail }, { status: 400 })
  }


  const { data: company } = await service
    .from('companies')
    .select('id, slug, plan, stripe_subscription_id, stripe_customer_id, subscription_status')
    .eq('id', userData.company_id)
    .single()
  if (!company) return NextResponse.json({ error: 'Company not found' }, { status: 404 })

  // A company whose card failed already HAS a subscription. Opening a new
  // Checkout here started a second one, and two charges once the card was
  // fixed. The answer is to fix the card on the subscription that exists.
  if (
    pilotOn('paidOnlyBilling', company) &&
    company.stripe_subscription_id &&
    ['past_due', 'unpaid', 'incomplete'].includes(String(company.subscription_status))
  ) {
    return NextResponse.json(
      { error: 'Your last payment did not go through. Update your card to carry on; you will not be charged twice.', updateCard: true },
      { status: 409 },
    )
  }

  const newTier = PLANS[newPlan]
  const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://app.getvantro.com'

  if (company.stripe_subscription_id && company.subscription_status === 'active') {
    const subscription = await getStripe().subscriptions.retrieve(company.stripe_subscription_id)
    const subscriptionItemId = subscription.items.data[0].id

    await getStripe().subscriptions.update(company.stripe_subscription_id, {
      items: [{ id: subscriptionItemId, price: newTier.priceId as string }],
      proration_behavior: 'always_invoice',
      metadata: { plan: newPlan }
    })

    await service.from('companies').update({
      plan: newPlan,
    }).eq('id', company.id)

    return NextResponse.json({ success: true, message: `Upgraded to ${newTier.name}` })
  }

  // NO PLAN WRITE HERE. This used to set companies.plan = newPlan before the
  // checkout session was even created, so posting { newPlan: "suite" } and
  // closing the Stripe tab gave any signed-in user every paid feature for
  // nothing. The plan is now set by the webhook, from the price on the paid
  // subscription (customer.subscription.created / updated).

  // checkout_email_fix_v1: Stripe needs customer or customer_email when creating
  // a Checkout session. If no stripe_customer_id yet, fall back to the auth user email.
  const checkoutPayload: any = {
    mode: 'subscription',
    payment_method_types: ['card'],
    line_items: [{ price: newTier.priceId as string, quantity: 1 }],
    subscription_data: {
      metadata: { company_id: company.id, plan: newPlan }
    },
    success_url: `${appUrl}/admin?billing=upgraded`,
    cancel_url: `${appUrl}/admin?billing=cancelled`,
    metadata: { company_id: company.id }
  }
  if (company.stripe_customer_id) {
    checkoutPayload.customer = company.stripe_customer_id
  } else if (user.email) {
    checkoutPayload.customer_email = user.email
  } else {
    return NextResponse.json({ error: 'Cannot create checkout: no customer email available' }, { status: 400 })
  }

  // VAT on top for paid-only companies, once STRIPE_VAT_RATE_ID is set (lib/vat.ts).
  if (pilotOn('paidOnlyBilling', company)) {
    Object.assign(checkoutPayload.line_items[0], vatLineRates())
    Object.assign(checkoutPayload, vatCheckoutFields(!!checkoutPayload.customer))
  }

  try {
    const session = await getStripe().checkout.sessions.create(checkoutPayload)
    return NextResponse.json({ url: session.url })
  } catch (err: any) {
    console.error('Stripe Checkout creation failed:', err?.message || err)
    return NextResponse.json(
      { error: 'Could not create checkout session', detail: err?.message || String(err) },
      { status: 500 }
    )
  }
}