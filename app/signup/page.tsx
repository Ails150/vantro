// Sign-up. Which form depends on the paid-only switch (lib/pilot.ts):
// there is no company yet to ask, so it is the environment that decides.

import SignupForm from './SignupForm'
import { pilotOnEverywhere } from '@/lib/pilot'

export const dynamic = 'force-dynamic'

export default async function SignupPage({ searchParams }: { searchParams: Promise<{ cancelled?: string }> }) {
  const params = await searchParams
  return <SignupForm paidOnly={pilotOnEverywhere('paidOnlyBilling')} cancelled={params.cancelled === 'true'} />
}
