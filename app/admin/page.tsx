import { redirect } from 'next/navigation'
import { toPlan } from '@/lib/plan'
import { schemeFeatureEnabled } from '@/lib/schemes/driver'
import { createClient, createServiceClient } from '@/lib/supabase/server'
import AdminDashboard from '@/components/admin/AdminDashboard'
import SupportBanner from '@/components/support/SupportBanner'
import AccessGate from '@/components/billing/AccessGate'
import { accessFor, deletionDate } from '@/lib/access'
import { bannerText, meteredFor, usageSummary } from '@/lib/usage'
import { getCallerContext } from '@/lib/company-context'
import { getSupportContacts } from '@/lib/support'
import { assuranceLevelFromToken, hasVerifiedFactor, mfaOutcome } from '@/lib/mfa'

export const dynamic = 'force-dynamic'
export const revalidate = 0

const DASHBOARD_ROLES = ['admin', 'foreman', 'superadmin', 'support']

export default async function AdminPage({ searchParams }: { searchParams: Promise<{ tab?: string; from?: string }> }) {
  const params = await searchParams
  const supabase = await createClient()
  const service = await createServiceClient()
  const ctx = await getCallerContext()
  if (!ctx) redirect('/login')
  if (!DASHBOARD_ROLES.includes(ctx.role)) redirect('/onboarding')

  // The mandatory half of the two-factor policy.
  //
  // The step-up check ("has a factor, has not used it") lives in middleware,
  // because it needs nothing but the token and therefore covers every API route
  // for free. THIS half needs the role, which the middleware would have to query
  // on every request to learn, so it is enforced here where ctx.role is already
  // in hand. See lib/mfa.ts for the policy and lib/supabase/middleware.ts for
  // why it is split.
  //
  // Only "must_enrol" is acted on here; the other outcomes are already handled
  // upstream by the time a request reaches this page.
  if (mfaOutcome(ctx.role, {
    currentLevel: assuranceLevelFromToken((await supabase.auth.getSession()).data.session?.access_token),
    hasVerifiedFactor: hasVerifiedFactor((await supabase.auth.getUser()).data.user),
  }) === 'must_enrol') {
    redirect('/security/enrol?next=/admin')
  }

  // Support users must pick a company first (their effective company comes from
  // the switcher cookie, not their own row).
  if (ctx.isSupport && !ctx.companyId) redirect('/support')
  if (!ctx.companyId) redirect('/onboarding')

  const user = { id: ctx.authUserId }
  const userData = { id: ctx.userId, company_id: ctx.companyId, name: ctx.name, role: ctx.role }
  const companyId = ctx.companyId

  // PERF: fetch the company alongside the dashboard data in one parallel batch
  // (previously company was a separate sequential round-trip before this batch).
  const today = new Date(); today.setHours(0,0,0,0)
  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString()

  const [
    companyResult,
    jobsResult,
    signinsResult,
    alertsResult,
    resolvedAlertsResult,
    pendingQAResult,
    teamMembersResult,
    jobAssignmentsResult,
    checklistTemplatesResult,
    diaryEntriesResult,
    schedulesResult,
  ] = await Promise.all([
    // Read the company with the service client, scoped to ctx.companyId.
    // There is no SELECT policy on public.companies for the authenticated
    // role, so the RLS-scoped client returned no row and .single() left
    // `company` null -- which silently disabled every company-derived gate
    // (ai_audit_enabled read as undefined, so the Audit tab showed the £79
    // paywall to a company that has it enabled, and trialExpiredAndUnpaid
    // could never become true). companyId comes from the caller's own users
    // row via getCallerContext, so scoping to it grants no new access.
    service.from('companies').select('*').eq('id', companyId).single(),
    supabase
      .from('jobs')
      .select('*, job_checklists(template_id)')
      .eq('company_id', companyId)
      .order('created_at', { ascending: false }),
    supabase
      .from('signins')
      .select('*, users(name, initials)')
      .eq('company_id', companyId)
      .gte('signed_in_at', today.toISOString())
      .is('signed_out_at', null),
    supabase
      .from('alerts')
      .select('*, jobs(name), users(name, initials), diary_entries(photo_urls, video_url)')
      .eq('company_id', companyId)
      .eq('is_read', false)
      .order('created_at', { ascending: false })
      .limit(200),
    supabase
      .from('alerts')
      .select('*, jobs(name), users(name), diary_entries(photo_urls, video_url)')
      .eq('company_id', companyId)
      .eq('status', 'resolved')
      .gte('resolved_at', sevenDaysAgo)
      .order('resolved_at', { ascending: false })
      .limit(50),
    supabase
      .from('qa_approvals')
      .select('*, jobs(name, address), users(name, initials)')
      .eq('company_id', companyId)
      .eq('status', 'pending')
      .order('submitted_at', { ascending: false }),
    supabase
      .from('users')
      .select('*')
      .eq('company_id', companyId)
      .neq('role', 'support'),
    supabase
      .from('job_assignments')
      .select('*')
      .eq('company_id', companyId),
    supabase
      .from('checklist_templates')
      .select('*, checklist_items(*)')
      .eq('company_id', companyId)
      .order('created_at', { ascending: false }),
    supabase
      .from('diary_entries')
      .select('*, jobs(name), users!diary_entries_user_id_fkey(name, initials, id)')
      .eq('company_id', companyId)
      .order('created_at', { ascending: false })
      .limit(200),
    // Whether anybody has working hours. Setup no longer demands them, so the
    // dashboard asks for them instead -- as a line on Today, not a locked door.
    service.from('user_shifts').select('id', { count: 'exact', head: true }).eq('company_id', companyId)
  ])

  const company = companyResult.data


  // Setup wizard redirect: if onboarding not completed, send to setup
  // EXCEPT when admin came from the wizard intending to use a tab (Jobs, Team).
  // Support users skip this — they're viewing an existing company, not onboarding.
  if (!ctx.isSupport && company && !company.onboarding_completed_at && params.from !== 'setup') {
    redirect('/admin/setup')
  }

  // Trial/subscription check
  // paywall_overlay_v1
  let trialExpiredAndUnpaid = false
  // Paid-only companies (lib/access.ts) get AccessGate instead of the trial
  // paywall: there is no trial to have expired.
  const access = accessFor(company)
  // Fair use (lib/usage.ts): a line on the dashboard at 80% and 100%. Only for
  // metered companies, so nobody else pays for the lookup.
  const usageBanner = company && !ctx.isSupport && meteredFor(company)
    ? bannerText(await usageSummary(service, company))
    : null
  const deleteOn = deletionDate(company)
  if (access === 'legacy' && company && !ctx.isSupport && toPlan(company.plan) !== 'free') {
    // Free is free indefinitely, so it can never be behind this paywall.
    //
    // Without that guard it would be. The paywall fires on an expired
    // trial_ends_at plus a status of null/trial/cancelled/past_due, and that is
    // exactly the set the plan migration mapped to 'free': every company
    // carrying a stale 30-day trial date from the old model would have been
    // locked out of a plan that costs nothing, with no way to pay their way out
    // because free has no Stripe price.
    const now = new Date()
    const trialEnds = company.trial_ends_at ? new Date(company.trial_ends_at) : null
    const status = company.subscription_status
    const trialExpired = trialEnds && now > trialEnds
    const notActive = !status || status === 'trial' || status === 'cancelled' || status === 'past_due'
    trialExpiredAndUnpaid = !!(trialExpired && notActive)
  }

  return (
    <>
      {ctx.isSupport && <SupportBanner companyName={company?.name || 'this company'} />}
      {!ctx.isSupport && (
        <AccessGate
          access={access}
          isOwner={ctx.role === 'admin' || ctx.role === 'superadmin'}
          companyName={company?.name}
          deleteOn={deleteOn ? deleteOn.toISOString() : null}
        />
      )}
      {usageBanner && (
        <div role="status" className={`w-full border-b px-4 py-3 text-sm text-gray-900 ${usageBanner.level === 'full' ? 'bg-red-50 border-red-200' : 'bg-amber-50 border-amber-200'}`}>
          <div className="max-w-6xl mx-auto">{usageBanner.text}</div>
        </div>
      )}
      <AdminDashboard
        user={user}
        userData={userData}
        company={company}
        trialExpiredAndUnpaid={trialExpiredAndUnpaid}
        jobs={jobsResult.data || []}
        signins={signinsResult.data || []}
        alerts={alertsResult.data || []} resolvedAlerts={resolvedAlertsResult.data || []}
        pendingQA={pendingQAResult.data || []}
        teamMembers={teamMembersResult.data || []}
        jobAssignments={jobAssignmentsResult.data || []}
        checklistTemplates={checklistTemplatesResult.data || []}
        diaryEntries={diaryEntriesResult.data || []}
        support={getSupportContacts()}
        // Stamped once, on the server, so the first client render agrees with
        // the HTML it is hydrating. See components/ui/useNow.
        serverNow={Date.now()}
        defaultTab={params.tab || "overview"}
        schedulesCount={schedulesResult.count || 0}
        schemesEnabled={schemeFeatureEnabled(companyId)}
      />
    </>
  )
}
