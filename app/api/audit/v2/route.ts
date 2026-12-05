import { check as usageCheck, meteredFor, record as recordUsage } from "@/lib/usage"
import { NextResponse } from "next/server"
import { can, toPlan } from "@/lib/plan"
import { createClient, createServiceClient } from "@/lib/supabase/server"
import { isDashboardRole } from "@/lib/company-context"
import { fetchAuditData } from "@/lib/audit/data"
import { GoogleGenerativeAI } from "@google/generative-ai"
import { checkRateLimit } from "@/lib/rate-limit"
import { resolveGeofenceRadius } from "@/lib/geofence-server"
import { createPackRecord } from "@/lib/audit/pack"
import { createHash } from "crypto"

type AnyRow = Record<string, any>

const SIGNED_URL_TTL = 60 * 60 * 24 // 24h

interface DeliverableItem {
  id: string
  label: string
  state: string | null
  submittedBy: string | null
  submittedAt: string | null
  photoUrl: string | null
  videoUrl: string | null
  videoAiSummary: string | null
  signedOffBy: string | null
  signedOffAt: string | null
  notes: string | null
}

interface Deliverable {
  id: string
  name: string
  totalItems: number
  completedItems: number
  approvedItems: number
  status: "not_started" | "in_progress" | "completed"
  items: DeliverableItem[]
  aiNarrative?: string | null
}

export async function POST(request: Request) {
  // audit-guard-2026-05-19 - security hardening pass
  {
    const _ip = (request.headers.get("x-forwarded-for") || "unknown").split(",")[0].trim()
    const _ok = await checkRateLimit(`audit-v2:ip:${_ip}`, 10, 3600)
    if (!_ok) {
      return NextResponse.json({ error: "Too many requests. Slow down." }, { status: 429 })
    }
  }

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })

  const service = await createServiceClient()
  const { data: appUser } = await service.from("users").select("id, company_id, role").eq("auth_user_id", user.id).single()
  if (!appUser) return NextResponse.json({ error: "User not found" }, { status: 403 })
  // The internal audit view carries every worker's sign-ins, GPS, diary and the
  // admin log, and spends AI credit. Dashboard roles only.
  if (!isDashboardRole(appUser.role)) return NextResponse.json({ error: "Forbidden" }, { status: 403 })
  const companyId = appUser.company_id

  const body = await request.json()
  const { jobId, from, to } = body
  if (!jobId) return NextResponse.json({ error: "jobId required" }, { status: 400 })

  // Walk & Talks: client/external show approved only, internal shows anything
  // that finished processing so an admin can approve from the audit screen.
  const view = (body && body.view) || "internal"

  const data = await fetchAuditData(service, companyId, jobId, from, to, {
    signedUrlTtl: SIGNED_URL_TTL,
    includeWalkthroughs: true,
    walkthroughView: view,
    includeAdminLog: true,
  })
  if (!data) return NextResponse.json({ error: "Job not found" }, { status: 404 })

  const { job, company, signins, qa: qaRows, diary, defects, walkthroughs } = data
  // Audit AI is what Suite is, rather than a separately purchasable flag.
  const aiAuditActive = can(toPlan(company?.plan), 'aiAudit')

  // The radius sign-ins on this job were actually measured against — per-job
  // override, else company default, else 150m, widened for remote sites. The
  // Compliance statement prints this rather than asserting a hardcoded 150m.
  const geofenceRadiusMetres = await resolveGeofenceRadius(job, company)

  // Final sign-off (job completion)
  let finalSignoff: any = null
  if (job.status === "completed" && job.completed_at) {
    let completedByName: string | null = null
    if (job.completed_by) {
      const { data: u } = await service.from("users").select("name").eq("id", job.completed_by).single()
      completedByName = u?.name || null
    }
    finalSignoff = { by: completedByName, at: job.completed_at }
  }

  // Build deliverables grouped by checklist template. The shared data layer
  // has already resolved item labels, template names and reviewer names, and
  // signed the media URLs.
  const templateIds = Array.from(new Set(qaRows.map((q: AnyRow) => q.template_id).filter(Boolean)))

  const deliverablesMap: Record<string, Deliverable> = {}
  for (const tplId of templateIds as string[]) {
    const named = qaRows.find((q: AnyRow) => q.template_id === tplId)
    deliverablesMap[tplId] = {
      id: tplId,
      name: named?.checklist_templates?.name || "Unnamed checklist",
      totalItems: 0,
      completedItems: 0,
      approvedItems: 0,
      status: "not_started",
      items: []
    }
  }

  for (const q of qaRows) {
    if (!q.template_id || !deliverablesMap[q.template_id]) continue
    deliverablesMap[q.template_id].items.push({
      id: q.id,
      label: q.checklist_items?.label || "(item)",
      state: q.state,
      submittedBy: (q.users as any)?.name || null,
      submittedAt: q.submitted_at || q.created_at,
      photoUrl: q.photo_url,
      videoUrl: q.video_url,
      videoAiSummary: q.video_ai_summary || null,
      signedOffBy: q.reviewed_by_name || null,
      signedOffAt: q.reviewed_at || null,
      notes: q.notes || null
    })
  }

  // Compute deliverable stats + status
  for (const dlv of Object.values(deliverablesMap)) {
    dlv.totalItems = dlv.items.length
    dlv.completedItems = dlv.items.filter(i => i.state === "approved" || i.state === "submitted" || i.state === "pass" || i.state === "fail" || i.state === "na").length
    dlv.approvedItems = dlv.items.filter(i => i.state === "approved").length
    if (dlv.approvedItems === dlv.totalItems && dlv.totalItems > 0) dlv.status = "completed"
    else if (dlv.completedItems > 0) dlv.status = "in_progress"
    else dlv.status = "not_started"
  }

  const deliverables = Object.values(deliverablesMap).sort((a, b) => a.name.localeCompare(b.name))

  // Sign-offs (progressive QA approvals)
  const progressiveSignoffs = qaRows.filter((q: AnyRow) => q.state === "approved" && q.reviewed_by).map((q: AnyRow) => ({
    type: "qa_approval",
    deliverable: q.checklist_templates?.name || "Unknown",
    item: q.checklist_items?.label || "(item)",
    by: q.reviewed_by_name || "Unknown",
    at: q.reviewed_at || q.submitted_at
  })).sort((a: any, b: any) => (b.at || "").localeCompare(a.at || ""))

  // On-site stats
  const installerCount = new Set(signins.map((s: AnyRow) => s.users?.id).filter(Boolean)).size
  const totalHours = signins.reduce((sum: number, s: AnyRow) => sum + (s.hours_worked || 0), 0)
  const inRange = signins.filter((s: AnyRow) => s.within_range).length
  const geofenceCompliance = signins.length > 0 ? Math.round((inRange / signins.length) * 100) : 100

  // Toolbox talks — the compliance line.
  //
  // A pack that lists the talks but not the gap is the version of this feature
  // that is worth nothing: the question is never "was a briefing given", it is
  // "did everyone on site receive it". `unsignedCount` is what an assessor
  // reads first, so it is computed here rather than left to the renderer.
  const toolboxTalks = data.toolboxTalks || []
  const toolboxUnsigned = toolboxTalks.reduce((n: number, t: AnyRow) => n + (t.outstanding?.length || 0), 0)
  const toolboxSigned = toolboxTalks.reduce((n: number, t: AnyRow) => n + (t.signatures?.length || 0), 0)
  const toolboxExpected = toolboxSigned + toolboxUnsigned
  const toolbox = {
    talkCount: toolboxTalks.length,
    signatureCount: toolboxSigned,
    unsignedCount: toolboxUnsigned,
    // 100% when no talks were given: nothing was outstanding. The talkCount of
    // zero next to it is what says a pack has no briefings in it, and that is a
    // different statement from "briefings were ignored".
    compliance: toolboxExpected > 0 ? Math.round((toolboxSigned / toolboxExpected) * 100) : 100,
    talks: toolboxTalks,
  }

  // RAMS — the method statement in force and who has signed it.
  //
  // `noRams` is reported as its own state rather than folded into 0% compliance:
  // a job with no method statement uploaded and a job where nobody signed one
  // are different findings, and an assessor treats them differently.
  const ramsData = data.rams || { current: null, versions: [], signatures: [], outstanding: [], crewSize: 0 }
  const ramsSigned = ramsData.signatures.length
  const ramsOutstanding = ramsData.outstanding.length
  const ramsExpected = ramsSigned + ramsOutstanding
  // Shifts that started while the gate was failing open. Counted separately
  // from unsigned crew, because they are a different failure: nobody skipped a
  // signature, the check itself did not run. Silence here is not the same as
  // zero -- a null rams_check is a shift from before the column existed, and is
  // reported as unknown rather than folded into "fine".
  const ramsSkipped = signins.filter((sn: AnyRow) => sn.rams_check === "skipped_error")
  const ramsUnrecorded = signins.filter((sn: AnyRow) => sn.rams_check == null).length

  const rams = {
    present: !!ramsData.current,
    gateSkippedCount: ramsSkipped.length,
    gateUnrecordedCount: ramsUnrecorded,
    gateSkipped: ramsSkipped.map((sn: AnyRow) => ({
      id: sn.id,
      name: sn.users?.name || "Unknown",
      signedInAt: sn.signed_in_at,
    })),
    current: ramsData.current,
    versionCount: ramsData.versions.length,
    versions: ramsData.versions,
    signatures: ramsData.signatures,
    outstanding: ramsData.outstanding,
    crewSize: ramsData.crewSize,
    signedCount: ramsSigned,
    unsignedCount: ramsOutstanding,
    compliance: ramsExpected > 0 ? Math.round((ramsSigned / ramsExpected) * 100) : null,
  }

  // Incidents. `openCount` is the finding: a near miss reported and closed is
  // a safety system working, and one still open at the end of the reporting
  // period is not.
  const incidentRows = data.incidents || []
  const incidents = {
    total: incidentRows.length,
    byKind: {
      near_miss: incidentRows.filter((i: AnyRow) => i.kind === "near_miss").length,
      injury: incidentRows.filter((i: AnyRow) => i.kind === "injury").length,
      hazard: incidentRows.filter((i: AnyRow) => i.kind === "hazard").length,
    },
    openCount: incidentRows.filter((i: AnyRow) => i.status !== "closed").length,
    closedCount: incidentRows.filter((i: AnyRow) => i.status === "closed").length,
    items: incidentRows,
  }

  // Issues — diary entries flagged + open defects
  const blockers = diary.filter(d => d.ai_alert_type === "blocker")
  const issues = diary.filter(d => d.ai_alert_type === "issue")
  const openDefects = defects.filter(d => d.status !== "resolved")

  // ===== AI PATH (Path B) =====
  let execSummary: string | null = null
  let redFlags: any[] = []

  // ===== AI CACHE (skip Gemini when the job data has not changed) =====
  const regenerate = !!body.regenerate
  const _maxTs = (arr: any[] | null, f: string) => (arr || []).reduce((m: string, x: any) => (x && x[f] && x[f] > m ? x[f] : m), "")
  const fingerprint = createHash("sha256").update(JSON.stringify({
    status: job.status,
    dlv: deliverables.map(d => [d.id, d.totalItems, d.completedItems, d.approvedItems, d.status]),
    counts: [ qaRows.length, diary.length, defects.length, signins.length ],
    flags: [ blockers.length, issues.length, openDefects.length, progressiveSignoffs.length ],
    toolbox: [ toolbox.talkCount, toolbox.signatureCount, toolbox.unsignedCount ],
    rams: [ rams.versionCount, rams.signedCount, rams.unsignedCount, rams.gateSkippedCount ],
    incidents: [ incidents.total, incidents.openCount, incidents.byKind.injury ],
    finalSignoff: finalSignoff ? finalSignoff.at : null,
    last: [ _maxTs(qaRows, "created_at"), _maxTs(diary, "created_at"), _maxTs(defects, "created_at"), _maxTs(signins, "signed_in_at") ],
  })).digest("hex")
  const cacheKey = `${jobId}:${from || ""}:${to || ""}:${view}`

  let cacheHit = false
  if (aiAuditActive && !regenerate) {
    try {
      const { data: cached } = await service.from("audit_ai_cache")
        .select("fingerprint, exec_summary, red_flags, deliverable_narratives")
        .eq("job_id", jobId).eq("cache_key", cacheKey).maybeSingle()
      if (cached && cached.fingerprint === fingerprint) {
        execSummary = cached.exec_summary || null
        redFlags = cached.red_flags || []
        const narr = cached.deliverable_narratives || {}
        for (const dlv of deliverables) { if (narr[dlv.id]) dlv.aiNarrative = narr[dlv.id] }
        cacheHit = true
        console.log("[audit/v2] AI cache HIT - skipped Gemini")
      }
    } catch (e: any) {
      console.error("[audit/v2] cache read failed (will regenerate):", e?.message)
    }
  }

  // Fair use (lib/usage.ts): 50 AI summaries a month on Suite. Counted when one
  // is actually written, not on a cache hit. At the limit the pack is still
  // built, complete, with the standard summary instead of the AI one.
  let aiWithinUse = true
  let aiLimitMessage: string | null = null
  if (aiAuditActive && process.env.GEMINI_API_KEY && !cacheHit && company) {
    const metered = { id: companyId, slug: (company as any).slug, plan: company.plan }
    if (meteredFor(metered)) {
      const allowed = await usageCheck(service, metered, 'audit_narratives', 1)
      if (!allowed.ok) { aiWithinUse = false; aiLimitMessage = allowed.message }
      else await recordUsage(service, metered, 'audit_narratives', 1)
    }
  }
  if (aiAuditActive && aiWithinUse && process.env.GEMINI_API_KEY && !cacheHit) {
    // Logs THAT the key is configured, not anything about it. The length was
    // going to the log before, which is not a leak in any practical sense --
    // but it is a line that answers a question about a credential, and the
    // edit that turns it into something worse is a one-word edit.
    console.log("[audit/v2] Starting AI generation, key configured: true")
    try {
      const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY)
      const model = genAI.getGenerativeModel({ model: "gemini-2.5-flash" })

      // Build context
      const context = {
        job: { name: job.name, address: job.address, status: job.status, contractor: job.contractor },
        period: { from, to },
        onSite: { installerCount, totalHours: Math.round(totalHours * 10) / 10, geofenceCompliance },
        deliverables: deliverables.map(d => ({ name: d.name, status: d.status, progress: `${d.approvedItems}/${d.totalItems} approved` })),
        signoffs: progressiveSignoffs.length,
        incidents: { total: incidents.total, open: incidents.openCount, injuries: incidents.byKind.injury, nearMisses: incidents.byKind.near_miss },
        toolboxTalks: { given: toolbox.talkCount, signatures: toolbox.signatureCount, unsigned: toolbox.unsignedCount },
        rams: rams.present
          ? { version: rams.current?.version, signed: rams.signedCount, unsigned: rams.unsignedCount, revisions: rams.versionCount, shiftsStartedWithoutCheck: rams.gateSkippedCount }
          : "none uploaded for this job",
        finalSignoff: finalSignoff ? `Job marked complete by ${finalSignoff.by}` : null,
        blockers: blockers.map(b => ({ summary: b.ai_summary, text: b.entry_text?.slice(0, 200) })),
        issues: issues.map(i => ({ summary: i.ai_summary, text: i.entry_text?.slice(0, 200) })),
        openDefects: openDefects.map(d => ({ severity: d.severity, description: d.description?.slice(0, 200) }))
      }

      // Exec summary prompt
      const execPrompt = `You are summarising a construction job audit report for a UK trades business owner. Be direct, factual, no fluff.

Data:
${JSON.stringify(context, null, 2)}

Return ONLY a JSON object with this exact shape:
{
  "summary": "4-5 sentence executive briefing covering: what was delivered this period, who signed it off, any blockers or risks, what's next. UK English.",
  "redFlags": [
    { "severity": "high" | "medium" | "low", "item": "short title", "action": "one-line recommended action" }
  ]
}

Only flag things that are genuinely actionable. If nothing's wrong, return redFlags: []. No prose outside the JSON.`

      const execResult = await model.generateContent(execPrompt)
      const execText = execResult.response.text()
      const cleanJson = execText.replace(/^```json\n?/, "").replace(/\n?```$/, "").trim()
      const parsed = JSON.parse(cleanJson)
      execSummary = parsed.summary || null
      redFlags = parsed.redFlags || []

      // Per-deliverable narratives (parallel)
      const narrativeResults = await Promise.all(deliverables.map(async (dlv) => {
        if (dlv.totalItems === 0) return { id: dlv.id, narrative: null }
        const dlvPrompt = `Write ONE sentence describing the status of this deliverable for a construction audit report. UK English, factual, no fluff.

Deliverable: ${dlv.name}
Items: ${dlv.totalItems} total, ${dlv.approvedItems} approved
Status: ${dlv.status}
Sample items: ${dlv.items.slice(0, 5).map(i => `${i.label} (${i.state})`).join("; ")}
Video summaries: ${dlv.items.map(i => i.videoAiSummary).filter(Boolean).slice(0, 3).join(" | ") || "none"}

Return only the sentence, no JSON, no quotes, no preamble.`
        try {
          const r = await model.generateContent(dlvPrompt)
          return { id: dlv.id, narrative: r.response.text().trim() }
        } catch {
          return { id: dlv.id, narrative: null }
        }
      }))

      for (const nr of narrativeResults) {
        const dlv = deliverables.find(d => d.id === nr.id)
        if (dlv) dlv.aiNarrative = nr.narrative
      }

      // Save to cache so re-opening / re-actioning an unchanged job costs nothing
      try {
        const narrToSave: Record<string, any> = {}
        for (const dlv of deliverables) { if (dlv.aiNarrative) narrToSave[dlv.id] = dlv.aiNarrative }
        await service.from("audit_ai_cache").upsert({
          job_id: jobId,
          company_id: companyId,
          cache_key: cacheKey,
          fingerprint,
          exec_summary: execSummary,
          red_flags: redFlags,
          deliverable_narratives: narrToSave,
          generated_at: new Date().toISOString(),
        }, { onConflict: "job_id,cache_key" })
      } catch (e: any) {
        console.error("[audit/v2] cache write failed (non-fatal):", e?.message)
      }
    } catch (err: any) {
      console.error("[audit/v2] AI generation failed:", err?.message, err?.stack)
      // Surface error in response so frontend can debug
      ;(globalThis as any).__lastAiError = err?.message || String(err)
    }
  }
  
  // Add ai error to response if present
  const aiError = (globalThis as any).__lastAiError || null

  // ===== HEALTH CHECK =====
  const totalActionsNeeded =
    deliverables.filter(d => d.items.some(i => i.state === "submitted")).length +
    openDefects.length +
    blockers.length +
    (job.status === "active" && deliverables.length > 0 && deliverables.every(d => d.status === "completed") ? 1 : 0)

  let healthStatus: "healthy" | "at_risk" | "in_trouble" = "healthy"
  let healthMessage = "Job is on track. No action required."

  if (blockers.length >= 3 || openDefects.filter(d => d.severity === "high" || d.severity === "critical").length > 0) {
    healthStatus = "in_trouble"
    healthMessage = `${job.name || "Job"} is in trouble — ${blockers.length} blocker${blockers.length === 1 ? "" : "s"} reported${openDefects.length ? ", " + openDefects.length + " open defect" + (openDefects.length === 1 ? "" : "s") : ""}.`
  } else if (totalActionsNeeded > 0 || blockers.length > 0 || issues.length > 0 || openDefects.length > 0) {
    healthStatus = "at_risk"
    const parts: string[] = []
    if (blockers.length) parts.push(`${blockers.length} blocker${blockers.length === 1 ? "" : "s"}`)
    if (issues.length) parts.push(`${issues.length} issue${issues.length === 1 ? "" : "s"}`)
    if (openDefects.length) parts.push(`${openDefects.length} open defect${openDefects.length === 1 ? "" : "s"}`)
    if (totalActionsNeeded - blockers.length - openDefects.length > 0) parts.push(`${totalActionsNeeded - blockers.length - openDefects.length} pending approval${totalActionsNeeded - blockers.length - openDefects.length === 1 ? "" : "s"}`)
    healthMessage = `${job.name || "Job"} is at risk — ${parts.join(", ")}.`
  }

  const health = {
    status: healthStatus,
    message: healthMessage,
    metrics: {
      hoursThisPeriod: Math.round(totalHours * 10) / 10,
      signoffsDone: progressiveSignoffs.length,
      signoffsNeeded: deliverables.reduce((sum, d) => sum + d.items.filter(i => i.state === "submitted").length, 0),
      openIssues: blockers.length + issues.length + openDefects.length
    }
  }

  // ===== ACTIONS NEEDED =====
  const actionsNeeded: any[] = []

  // Pending QA approvals per deliverable
  for (const d of deliverables) {
    const pending = d.items.filter(i => i.state === "submitted")
    if (pending.length > 0) {
      actionsNeeded.push({
        type: "approve_qa",
        priority: "high",
        title: `${pending.length} QA item${pending.length === 1 ? "" : "s"} awaiting approval`,
        subtitle: d.name,
        deliverableId: d.id,
        deliverableName: d.name,
        itemIds: pending.map(i => i.id),
        actionLabel: "Review now"
      })
    }
  }

  // Open critical/high defects
  const criticalDefects = openDefects.filter(d => d.severity === "high" || d.severity === "critical")
  if (criticalDefects.length > 0) {
    actionsNeeded.push({
      type: "resolve_defect",
      priority: "high",
      title: `${criticalDefects.length} critical defect${criticalDefects.length === 1 ? "" : "s"} unresolved`,
      subtitle: criticalDefects.slice(0, 2).map(d => d.description?.slice(0, 60) || "Unnamed").join("; "),
      defectIds: criticalDefects.map(d => d.id),
      actionLabel: "Open defects"
    })
  }

  // Blockers from diary
  if (blockers.length > 0) {
    actionsNeeded.push({
      type: "review_blocker",
      priority: "medium",
      title: `${blockers.length} blocker${blockers.length === 1 ? "" : "s"} reported`,
      subtitle: blockers[0].ai_summary || blockers[0].entry_text?.slice(0, 80) || "Diary blocker",
      blockerIds: blockers.map((b: any) => b.id),
      actionLabel: "Review blockers"
    })
  }

  // Mark complete suggestion
  if (job.status === "active" && deliverables.length > 0 && deliverables.every(d => d.status === "completed")) {
    actionsNeeded.push({
      type: "mark_complete",
      priority: "medium",
      title: "All deliverables signed off — ready to mark complete",
      subtitle: "Final job sign-off pending",
      jobId: job.id,
      actionLabel: "Mark complete"
    })
  }

  // ===== TIMELINE (last 14 days) =====
  const timelineDays: any[] = []
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  for (let i = 13; i >= 0; i--) {
    const d = new Date(today)
    d.setDate(d.getDate() - i)
    const dayStart = d.toISOString()
    const next = new Date(d); next.setDate(next.getDate() + 1)
    const dayEnd = next.toISOString()

    const signinsThisDay = signins.filter((s: any) => s.signed_in_at >= dayStart && s.signed_in_at < dayEnd)
    const diaryThisDay = diary.filter((e: any) => e.created_at >= dayStart && e.created_at < dayEnd)
    const qaThisDay = qaRows.filter((q: any) => (q.submitted_at || q.created_at) >= dayStart && (q.submitted_at || q.created_at) < dayEnd)
    const defectsThisDay = defects.filter((df: any) => df.created_at >= dayStart && df.created_at < dayEnd)
    const walkthroughsThisDay = walkthroughs.filter((w: any) => w.created_at >= dayStart && w.created_at < dayEnd)
    const blockersThisDay = diaryThisDay.filter((e: any) => e.ai_alert_type === "blocker")
    const photosThisDay = diaryThisDay.reduce((sum: number, e: any) => sum + ((e.photo_urls?.length) || 0), 0) +
      qaThisDay.filter((q: any) => q.photo_url).length

    timelineDays.push({
      date: d.toISOString().slice(0, 10),
      signins: signinsThisDay.length,
      diary: diaryThisDay.length,
      qa: qaThisDay.length,
      defects: defectsThisDay.length,
      blockers: blockersThisDay.length,
      photos: photosThisDay,
      walkthroughs: walkthroughsThisDay,

    }
  )
  }

  // Phase 1.2. Register this pack: manifest over the capture-time hashes of
  // exactly the rows the shared data layer returned, Merkle root, Ed25519
  // signature, stored in audit_packs under a quotable reference. Never throws —
  // an integrity record that fails still returns an object carrying the reason,
  // and §6 prints that instead of an integrity block that means nothing.
  const integrity = await createPackRecord({
    service,
    data,
    companyId,
    jobId,
    viewType: view,
    generatedBy: appUser.id || null,
  })

  return NextResponse.json({
    job,
    period: { from, to },
    integrity,
    status: job.status,
    finalSignoff,
    health,
    actionsNeeded,
    timeline: timelineDays,
    deliverables,
    signoffs: progressiveSignoffs,
    onSite: { installerCount, totalHours: Math.round(totalHours * 10) / 10, geofenceCompliance, geofenceRadiusMetres, fullLog: signins },
    toolbox,
    rams,
    incidents,
    issues: { blockers, issues, openDefects, allDefects: defects },
    fullEvidence: { qa: qaRows, diary, defects, walkthroughs, signins },
    // Phase 1.4: the human half of the chain of custody.
    adminLog: data.adminLog,
    aiAuditActive,
    aiLimitMessage,
    execSummary,
    redFlags,
    aiError,
    generated: new Date().toISOString()
  })
}
