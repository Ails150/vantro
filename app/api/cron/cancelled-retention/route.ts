// app/api/cron/cancelled-retention/route.ts
//
// Daily. For companies whose paid-only subscription has ended (lib/access.ts):
//   day 23 and day 29 after cancelled_at  -> remind the admins, once each
//   day 30 onwards                         -> delete the company's records
//
// Owner's decision, 5 Dec 2026: cancelled data is kept for 30 days, then
// deleted. Only paidOnlyBilling pilot companies have a cancelled_at, so for
// everyone else this does nothing. Resubscribing clears cancelled_at (webhook)
// and stops the clock.
//
// WHAT IS KEPT. Audit packs and evidence records keep their existing rule, the
// one /api/cron/retention-purge already follows: audit_packs, evidence_hashes
// and the archived pack copies under audit-archive/ are never touched here. A
// pack given to a client must stay verifiable for as long as they hold it.
// The company row, its admins' logins and any job an issued pack was made
// for stay too, so an admin can still sign in, open those packs, or resubscribe.
//
// WHAT GOES. Every record table below, all rows regardless of age; the
// photos, receipts, videos and documents those rows point at; walkthrough
// clips; every other job; and every worker, anonymised the way
// /api/admin/team/erase does it, with their login removed. Children first.
//
// Proved on a throwaway company on 5 Dec 2026 with real emails and a real
// deletion (scripts/local/retention-real-run.ts, not committed).
// One table failing does not stop the rest; a partial run is recorded as one,
// and tomorrow's run tries again.
//
// ?dryRun=1 reports what would go and sends nothing.

import { NextResponse } from "next/server"
import { createServiceClient } from "@/lib/supabase/server"
import { authoriseCron } from "@/lib/cron-auth"
import { CANCELLED_REMINDER_DAYS, CANCELLED_RETENTION_DAYS, deletionDate, paidOnlySince, retentionStart } from "@/lib/access"
import { meteredFor } from "@/lib/usage"
import { collectCompanyKeys, purgeKeys } from "@/lib/r2-purge"
import { deletionReminderEmail, sendBillingEmail, subscriptionEndedEmail } from "@/lib/billing-email"
import { pilotOnEverywhere } from "@/lib/pilot"
import { companyStreamVideos, deleteFromStream, issuedPackText, streamDeletionAllowed } from "@/lib/stream-videos"
import { buildingExport } from "@/lib/export-job"
import { anonymisePatch, tablesToDelete } from "@/lib/gdpr"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 300

const DAY = 86_400_000

/** Deleted on day 30, in this order. Never audit_packs or evidence_hashes. */
const CANCELLED_PURGE_TABLES = [
  "location_logs",
  "walkthroughs",
  "qa_approvals",
  "qa_submissions",
  "diary_entries",
  "defects",
  "incidents",
  "variations",
  "toolbox_talk_signatures",
  "toolbox_talks",
  "rams_signatures",
  "rams_documents",
  "alerts",
  "notification_log",
  "expenses",
  "time_off_entries",
  "leave_allowances",
  "pay_bonuses",
  "signins",
  "payroll_exports",
  "payroll_runs",
  "audit_log",
] as const

/** Records each reminder once per cancellation, in the usage ledger. */
async function claimOnce(service: any, companyId: string, key: string): Promise<boolean> {
  const { data } = await service.rpc("add_company_usage", { p_company_id: companyId, p_period: "total", p_metric: key, p_delta: 1 })
  return Number(data) === 1
}

export async function GET(request: Request) {
  if (!authoriseCron(request).ok) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  if (CANCELLED_RETENTION_DAYS == null) return NextResponse.json({ ok: true, skipped: "no retention period set" })
  const dryRun = new URL(request.url).searchParams.get("dryRun") === "1"

  const service = await createServiceClient()
  const now = new Date()

  // ALREADY CANCELLED BEFORE GO-LIVE. Before paid-only, ending a subscription
  // dropped the company to Free and recorded no date. Once paid-only is on for
  // everyone they are read-only like anyone else, and get the same notice: the
  // 30 days start at go-live (owner, 10 Dec 2026), with the same emails.
  if (pilotOnEverywhere("paidOnlyBilling") && !dryRun) {
    const since = paidOnlySince()!
    const { data: earlier } = await service
      .from("companies")
      .select("id, name")
      .is("cancelled_at", null)
      .in("subscription_status", ["cancelled", "canceled", "unpaid"])
    for (const e of earlier || []) {
      const { error: se } = await service.from("companies").update({ cancelled_at: since.toISOString() }).eq("id", e.id).is("cancelled_at", null)
      if (se) { console.error(`[cancelled-retention] could not date ${e.id}: ${se.message}`); continue }
      if (await claimOnce(service, e.id, `cancel:${since.toISOString().slice(0, 10)}:ended`)) {
        await sendBillingEmail(service, e.id, subscriptionEndedEmail(e.name, deletionDate({ cancelled_at: since.toISOString() })))
      }
      console.warn(`[cancelled-retention] dated an earlier cancellation from go-live: ${e.id}`)
    }
  }

  const { data: companies, error } = await service
    .from("companies")
    .select("id, slug, name, plan, subscription_status, cancelled_at")
    .not("cancelled_at", "is", null)
    .in("subscription_status", ["cancelled", "canceled", "unpaid"])
  if (error) {
    console.error("[cancelled-retention] could not list companies:", error.message)
    return NextResponse.json({ error: "Could not list companies" }, { status: 500 })
  }

  const report: any[] = []
  for (const c of (companies || []).filter(meteredFor)) {
    const deleteOn = deletionDate(c)!
    const start = retentionStart(c)!
    const day = Math.floor((now.getTime() - start.getTime()) / DAY)
    const stamp = start.toISOString().slice(0, 10)

    if (day < CANCELLED_RETENTION_DAYS) {
      // Only the latest reminder that is due, so a missed run never sends two at once.
      const due = [...CANCELLED_REMINDER_DAYS].filter(d => day >= d).pop()
      if (due != null) {
        const key = `cancel:${stamp}:d${due}`
        const daysLeft = Math.max(1, Math.ceil((deleteOn.getTime() - now.getTime()) / DAY))
        if (dryRun) report.push({ company: c.name, day, wouldRemind: due })
        else if (await claimOnce(service, c.id, key)) {
          const r = await sendBillingEmail(service, c.id, deletionReminderEmail(c.name, deleteOn, daysLeft))
          report.push({ company: c.name, day, reminded: due, sent: r.ok })
        }
      }
      continue
    }

    // A download still being built must finish first: deleting under it would
    // leave the company with half its records. Tomorrow's run tries again.
    if (await buildingExport(c.id)) {
      report.push({ company: c.name, day, waiting: "a download of all records is still being built" })
      continue
    }

    // Day 30 or later: delete. Files first, while the rows that name them exist.
    const deleted: Record<string, number> = {}
    const failures: string[] = []
    let files = { deleted: 0, failed: 0 }
    // Audit pack copies are never deleted here; nor is the archived copy of a
    // video kept for an issued pack.
    const { data: keptVideos } = await service.from("video_archives").select("r2_key").eq("company_id", c.id).eq("kept_on_stream", true)
    const keptKeys = new Set((keptVideos || []).map((r: any) => r.r2_key))
    const keys = (await collectCompanyKeys(service, c.id)).filter(k => !k.startsWith("audit-archive/") && !keptKeys.has(k))
    if (dryRun) {
      for (const table of CANCELLED_PURGE_TABLES) {
        const { count } = await service.from(table).select("*", { count: "exact", head: true }).eq("company_id", c.id)
        if (count) deleted[table] = count
      }
      report.push({ company: c.name, day, wouldDelete: deleted, wouldDeleteFiles: keys.length })
      continue
    }
    if (keys.length) {
      const r = await purgeKeys(keys)
      files = { deleted: r.deleted, failed: r.failed.length }
    }
    // Videos still on Cloudflare Stream go too, except any in an Audit Pack
    // already issued: those stay, as the archive keeps them (video-archive).
    // Not before the archive proof has passed (streamDeletionAllowed).
    let streamDeleted = 0
    if (streamDeletionAllowed()) {
      const packs = await issuedPackText(service, c.id)
      for (const v of await companyStreamVideos(service, c.id)) {
        if (packs.includes(v.entityId)) continue
        if (await deleteFromStream(v.uid)) streamDeleted++
      }
    }
    await service.from("video_archives").delete().eq("company_id", c.id).eq("kept_on_stream", false)

    // Walkthrough clips carry no company id, so they go through their walkthroughs.
    {
      const { data: walks } = await service.from("walkthroughs").select("id").eq("company_id", c.id)
      const ids = (walks || []).map((w: any) => w.id)
      for (let i = 0; i < ids.length; i += 200) {
        const { count, error: e } = await service.from("walkthrough_clips").delete({ count: "exact" }).in("walkthrough_id", ids.slice(i, i + 200))
        if (e) failures.push("walkthrough_clips")
        else if (count) deleted.walkthrough_clips = (deleted.walkthrough_clips || 0) + count
      }
    }
    let total = 0
    for (const table of CANCELLED_PURGE_TABLES) {
      const { count, error: delErr } = await service.from(table).delete({ count: "exact" }).eq("company_id", c.id)
      if (delErr) { console.error(`[cancelled-retention] ${c.id}/${table}: ${delErr.message}`); failures.push(table); continue }
      if (count) { deleted[table] = count; total += count }
    }
    // Jobs go too, except a job an issued Audit Pack was made for: the pack
    // names the job and its address, and must still open.
    {
      const { data: packs } = await service.from("audit_packs").select("job_id").eq("company_id", c.id)
      const keep = new Set((packs || []).map((p: any) => p.job_id).filter(Boolean))
      const { data: jobs } = await service.from("jobs").select("id").eq("company_id", c.id)
      const gone = (jobs || []).map((j: any) => j.id).filter((id: string) => !keep.has(id))
      for (let i = 0; i < gone.length; i += 200) {
        const { count, error: e } = await service.from("jobs").delete({ count: "exact" }).in("id", gone.slice(i, i + 200))
        if (e) { console.error(`[cancelled-retention] ${c.id}/jobs: ${e.message}`); failures.push("jobs") }
        else if (count) { deleted.jobs = (deleted.jobs || 0) + count; total += count }
      }
      if (keep.size) deleted._jobs_kept_for_packs = keep.size
    }

    // Workers are erased the way /api/admin/team/erase erases one: the
    // identity anonymised (which unlinks the login), their operational rows
    // removed, then the login itself. Admins stay, so somebody can still sign
    // in to download the Audit Packs or resubscribe.
    {
      const { data: people } = await service
        .from("users")
        .select("id, role, auth_user_id")
        .eq("company_id", c.id)
        .is("anonymised_at", null)
        .not("role", "in", "(admin,superadmin)")
      let erased = 0
      for (const u of people || []) {
        const { error: pe } = await service.from("users").update(anonymisePatch(u.id, null)).eq("id", u.id).eq("company_id", c.id)
        if (pe) { console.error(`[cancelled-retention] ${c.id}/anonymise ${u.id}: ${pe.message}`); failures.push("workers"); continue }
        for (const t of tablesToDelete()) await service.from(t.table).delete().eq(t.column, u.id)
        if (u.auth_user_id) await service.auth.admin.deleteUser(u.auth_user_id).catch(() => {})
        erased++
      }
      if (erased) deleted.workers_anonymised = erased
    }

    if (total > 0 || files.deleted > 0 || streamDeleted > 0) {
      const { error: logErr } = await service.from("retention_purges").insert({
        company_id: c.id,
        retention_days: CANCELLED_RETENTION_DAYS,
        cutoff: now.toISOString(),
        deleted: { ...deleted, _files: files, _stream_videos: streamDeleted, _reason: "subscription ended", ...(failures.length ? { _failed: failures } : {}) },
        total_deleted: total,
      })
      if (logErr) console.error(`[cancelled-retention] could not log purge for ${c.id}:`, logErr.message)
    }
    console.log(`[cancelled-retention] company=${c.id} day=${day} rows=${total} files=${files.deleted}${failures.length ? ` failed=${failures.join(",")}` : ""}`)
    report.push({ company: c.name, day, deleted, files, streamVideosDeleted: streamDeleted, failures: failures.length ? failures : undefined })
  }
  return NextResponse.json({ ok: true, dryRun, report })
}
